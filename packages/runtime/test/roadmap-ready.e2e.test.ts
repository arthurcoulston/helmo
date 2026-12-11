import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { Store as Roadmap } from '../../roadmap/dist/store.js';
import { buildServer } from '../../roadmap/dist/tools.js';
import { Store as Work } from '../../work/dist/store.js';

const workspace = process.env.HELMO_READY_TEST_ROOT ?? join(import.meta.dirname, '../../..');
const workCli = join(workspace, 'packages/work/dist/cli.js');
const revCli = join(workspace, 'packages/runtime/dist/cli.js');
const roadmapStore = join(workspace, 'packages/roadmap/dist/store.js');
const operator = { name: 'operator', kind: 'human' as const };
const lead = { name: 'lead', kind: 'agent' as const, model: 'mock', version: 'test' };

it('wakes the lead on the final claimed ticket and leaves the second go queued', { timeout: 60_000 }, async () => {
  const temp = mkdtempSync(join(tmpdir(), 'roadmap-ready-'));
  const roadmapDb = join(temp, 'roadmap.db');
  const workDb = join(temp, 'work.db');
  const roadmap = new Roadmap(roadmapDb);
  const work = new Work(workDb);
  const client = new Client({ name: 'operator', version: 'test' });
  const server = buildServer(roadmap, operator);
  const [c, s] = InMemoryTransport.createLinkedPair();
  const env = { ...process.env, REV_HOME: temp, HELMO_DB: workDb, ROADMAP_DB: roadmapDb };
  const children: ChildProcess[] = [];
  let log = '';
  const start = (loop: string) => {
    const child = spawn(process.execPath, [revCli, 'run', loop], { cwd: temp, env });
    children.push(child);
    child.stdout.on('data', (data) => { log += String(data); });
    child.stderr.on('data', (data) => { log += String(data); });
  };
  const until = async (description: string, test: () => boolean) => {
    for (const deadline = Date.now() + 20_000; Date.now() < deadline;) {
      if (test()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Did not observe ${description}.\n${log}`);
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await client.callTool({ name, arguments: args });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    return JSON.parse((response.content as { text: string }[])[0]!.text).result;
  };
  const project = (title: string) => {
    const p = roadmap.createProject(lead, { title });
    roadmap.recordReadinessVerdict(operator, {
      project_id: p.id, verdict: 'pass', note: 'The result is clear.',
      reviewed_revision: roadmap.readinessRevision(p.id),
    });
    return p.id;
  };
  const go = (project_id: string, lane?: string) => call('roadmap_set_ship_next', {
    project_id, decided_by: operator.name, reason: 'Build this in the given order.', ...(lane ? { lane } : {}),
  });
  try {
    await Promise.all([client.connect(c), server.connect(s)]);
    const current = project('Work already underway');
    await go(current);
    roadmap.updateProject(operator, { project_id: current, status: 'Active', note: 'Started.' });
    work.setDeliveryScope(operator, roadmapDb);
    const later = project('Second initiative, created first');
    const next = project('First initiative, queued first');
    const ticket = (title: string) => work.createTicket(operator, {
      title, body: 'Fixture work.', workstream: 'team', type: 'build', lane: 'build', project: current,
    }).id;
    const first = ticket('First existing job');
    const last = ticket('Last existing job');
    writeFileSync(join(temp, 'fixture.mjs'), `
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from ${JSON.stringify(roadmapStore)};
const root = ${JSON.stringify(temp)};
const call = (...args) => JSON.parse(execFileSync(process.execPath, [${JSON.stringify(workCli)}, ...args], { encoding: 'utf8' }));
const complete = id => call('update', '--ticket', id, '--status', 'done', '--note', 'Fixture finished.', '--completion-category', 'maintenance', '--completion-summary', 'Fixture finished.', '--evidence-kind', 'other', '--evidence-ref', 'fixture');
if (process.argv[2] === 'lead') {
  const assignment = call('list', '--ready', '--assignee', 'lead', '--limit', '1').tickets[0];
  if (!assignment) process.exit(0);
  call('update', '--ticket', assignment.id, '--status', 'in_progress', '--note', 'Composing.');
  call('create', '--title', 'First composed build', '--body', 'Fixture build.', '--workstream', 'team', '--type', 'build', '--lane', 'build', '--project', assignment.project);
  const r = new Store(${JSON.stringify(roadmapDb)});
  r.updateProject(JSON.parse(process.env.HELMO_ACTOR), { project_id: assignment.project, status: 'Active', note: 'Build tickets are filed.' });
  r.close();
  complete(assignment.id);
} else {
  const held = call('list', '--status', 'in_progress', '--assignee', 'builder', '--lane', 'build').tickets[0];
  if (!held) throw new Error('Fixture expected an exact pool claim.');
  writeFileSync(join(root, 'started-' + held.id), '');
  if (held.project === ${JSON.stringify(current)}) {
    while (!existsSync(join(root, 'finish-' + held.id))) await new Promise(r => setTimeout(r, 40));
  }
  if (held.id === ${JSON.stringify(first)}) complete(held.id);
  else if (held.id === ${JSON.stringify(last)}) {
    complete(held.id);
    writeFileSync(join(root, 'last-done'), '');
  } else writeFileSync(join(root, 'compiled-started'), held.project);
}
`);
    mkdirSync(join(temp, 'builder'));
    mkdirSync(join(temp, 'sibling'));
    for (const worker of ['builder', 'sibling']) {
      execFileSync('git', ['init', '--quiet', join(temp, worker)]);
    }
    writeFileSync(join(temp, 'roster.toml'), `[global]
helmo_cli = "${workCli}"
helmo_mcp_server = "${join(workspace, 'packages/work/dist/server.js')}"
helmo_db = "${workDb}"
lead_seat = "lead"
poll_seconds = 0.1
usage_poll_seconds = 0
[loops.lead]
workstream = "*"
idle_floor_s = 300
cwd = "${temp}"
runtime = "mock"
mock_cmd = "node fixture.mjs lead"
[loops.builder]
workstream = "team"
seat = "builder"
lane = "build"
cwd = "${join(temp, 'builder')}"
runtime = "mock"
mock_cmd = "node ${join(temp, 'fixture.mjs')} builder"
[loops.sibling]
workstream = "team"
seat = "builder"
lane = "another"
cwd = "${join(temp, 'sibling')}"
runtime = "mock"
mock_cmd = "true"
`);
    mkdirSync(join(temp, 'state', 'lead'), { recursive: true });
    writeFileSync(join(temp, 'state', 'lead', 'IDLE'), `${work.maxSeq()}\nwaiting for a Work event\n`);
    start('lead');
    // Let the lead finish its startup poll, then give it real but unrelated
    // Work motion. That motion must not jump the configured five-minute floor.
    await until('the lead loop polling', () => existsSync(join(temp, 'state', 'lead', 'RUNNING')));
    writeFileSync(join(temp, 'state', 'lead', 'IDLE_AT'), String(Date.now()));
    await new Promise((resolve) => setTimeout(resolve, 500));
    start('builder');
    await until('the first job running with a successor', () => existsSync(join(temp, 'started-' + first)));
    expect(await go(next, 'build')).toMatchObject({ project: { status: 'Ready' }, ship_next_count: 1 });
    expect(await go(later, 'build')).not.toHaveProperty('note');
    const list = () => call('roadmap_list_projects', {});
    expect((await list()).ready_queue).toEqual([{ id: next, lane: 'build' }, { id: later, lane: 'build' }]);
    expect(work.listTickets({ assignee: 'lead' })).toHaveLength(0);
    writeFileSync(join(temp, 'finish-' + first), '');
    await until('the lead composing the first go during the last job', () =>
      existsSync(join(temp, 'started-' + last)) && roadmap.getProject(next).status === 'Active' &&
      work.listTickets({ assignee: 'lead', status: 'done' }).length === 1);
    expect(existsSync(join(temp, 'last-done'))).toBe(false);
    expect(work.getTicket(last).status).toBe('in_progress');
    const read = await list();
    expect(read.ready_queue).toEqual([{ id: later, lane: 'build' }]);
    expect(read.projects.find((row: { id: string }) => row.id === later).status).toBe('Ready');
    expect(read.ship_next).not.toContain(later);
    expect(roadmap.getEvents(next).filter((event) => event.event_type === 'ready_dispatched')).toHaveLength(1);
    expect(readFileSync(join(temp, 'state', 'lead', 'events.log'), 'utf8')).toMatch(/\bwake\b.*roadmap-dispatch/);
    writeFileSync(join(temp, 'finish-' + last), '');
    await until('the worker taking the newly composed work', () => existsSync(join(temp, 'compiled-started')));
    expect(readFileSync(join(temp, 'compiled-started'), 'utf8')).toBe(next);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill('SIGTERM');
    for (const name of ['H-1', 'H-2']) writeFileSync(join(temp, 'finish-' + name), '');
    await Promise.all(children.map((child) => child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve() : new Promise<void>((resolve) => {
          const stop = setTimeout(() => child.kill('SIGKILL'), 3_000);
          child.once('exit', () => { clearTimeout(stop); resolve(); });
        })));
    await client.close();
    work.close();
    roadmap.close();
    rmSync(temp, { recursive: true, force: true });
  }
});

it('dispatches from an idle lane while the same seat holds a sibling lane claim', { timeout: 30_000 }, async () => {
  const temp = mkdtempSync(join(tmpdir(), 'roadmap-sibling-'));
  const roadmapDb = join(temp, 'roadmap.db');
  const workDb = join(temp, 'work.db');
  const roadmap = new Roadmap(roadmapDb);
  const work = new Work(workDb);
  const env = { ...process.env, REV_HOME: temp, HELMO_DB: workDb, ROADMAP_DB: roadmapDb };
  let child: ChildProcess | undefined;
  let log = '';
  try {
    const queue = (title: string, lane?: string) => {
      const project = roadmap.createProject(lead, { title }).id;
      roadmap.recordReadinessVerdict(operator, {
        project_id: project, verdict: 'pass', note: 'Ready.', reviewed_revision: roadmap.readinessRevision(project),
      });
      roadmap.setShipNext(operator, { project_id: project, decided_by: operator.name, reason: 'Go.', lane });
      return project;
    };
    const current = queue('Current initiative');
    roadmap.updateProject(operator, { project_id: current, status: 'Active', note: 'Started.' });
    work.setDeliveryScope(operator, roadmapDb);
    const next = queue('Next initiative', 'build');
    const ticket = (lane: string) => work.createTicket(operator, {
      title: 'Work in ' + lane, body: 'Fixture.', type: 'build', workstream: 'team', project: current, lane,
    }).id;
    const builder = { ...lead, name: 'builder', session: 'rev:sibling', generation: 'rev:sibling:fixture' };
    const sibling = ticket('another');
    expect(work.launchClaim(builder, 'team', 'builder', builder.generation, undefined, undefined, undefined, 'another').ticket_id).toBe(sibling);
    expect(work.wakeCheck(work.maxSeq(), 'team', 'builder', 'build')).toMatchObject({ ready_count: 0, held_count: 1 });
    const claimBefore = work.seatHolds('builder').find(({ ticket_id }) => ticket_id === sibling);

    // Exercise the installed Work/Roadmap gates before starting Runtime. An
    // occupied target lane or a project meeting still vetoes no-slot dispatch.
    const occupied = ticket('build');
    const other = { ...builder, session: 'rev:other', generation: 'rev:other:fixture' };
    expect(work.launchClaim(other, 'team', 'builder', other.generation, undefined, undefined, undefined, 'build').ticket_id).toBe(occupied);
    const dispatch = () => JSON.parse(execFileSync(process.execPath, [workCli, 'dispatch-roadmap-ready',
      '--lane', 'build', '--worker', 'rev:builder', '--seat', 'builder', '--workstream', 'team',
      '--lead', 'lead', '--lead-stream', 'team'], {
      encoding: 'utf8', env: { ...env, HELMO_ACTOR: JSON.stringify({ name: 'runtime-watch', kind: 'orchestrator' }) },
    })).dispatched;
    expect(dispatch()).toBeNull();
    expect(roadmap.getProject(next).status).toBe('Ready');
    work.updateTicket(other, { ticket_id: occupied, status: 'done', note: 'Finished.',
      completion_account: { category: 'maintenance', summary: 'Finished fixture.' },
      evidence: [{ kind: 'other', ref: 'fixture', note: 'Finished.' }],
    });
    for (const attending of [lead, { ...lead, name: 'builder', session: 'meeting:fixture' }]) {
      const meeting = work.startMeeting(attending, { projects: [next] });
      expect(dispatch()).toBeNull();
      expect(roadmap.getProject(next).status).toBe('Ready');
      expect(work.listTickets({ project: next })).toHaveLength(0);
      work.closeMeeting(attending, meeting.id, 'Resume the queued go.');
    }

    for (const worker of ['builder', 'sibling']) {
      mkdirSync(join(temp, worker));
      execFileSync('git', ['init', '--quiet', join(temp, worker)]);
    }
    writeFileSync(join(temp, 'roster.toml'), `[global]
helmo_cli = "${workCli}"
helmo_mcp_server = "${join(workspace, 'packages/work/dist/server.js')}"
helmo_db = "${workDb}"
lead_seat = "lead"
poll_seconds = 0.1
usage_poll_seconds = 0
[loops.lead]
workstream = "*"
cwd = "${temp}"
runtime = "mock"
mock_cmd = "true"
[loops.builder]
workstream = "team"
seat = "builder"
lane = "build"
cwd = "${join(temp, 'builder')}"
runtime = "mock"
mock_cmd = "true"
[loops.sibling]
workstream = "team"
seat = "builder"
lane = "another"
cwd = "${join(temp, 'sibling')}"
runtime = "mock"
mock_cmd = "true"
`);
    mkdirSync(join(temp, 'state', 'builder'), { recursive: true });
    writeFileSync(join(temp, 'state', 'builder', 'IDLE'), `${work.maxSeq()}\nwaiting\n`);
    child = spawn(process.execPath, [revCli, 'run', 'builder'], { cwd: temp, env });
    child.stdout?.on('data', (data) => { log += String(data); });
    child.stderr?.on('data', (data) => { log += String(data); });
    const deadline = Date.now() + 10_000;
    while (roadmap.getProject(next).status === 'Ready' && Date.now() < deadline && child.exitCode === null) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(roadmap.getProject(next).status, log).toBe('Planned');
    const [assignment] = work.listTickets({ project: next });
    expect(work.listTickets({ project: next })).toHaveLength(1);
    expect(assignment).toMatchObject({ assignee: 'lead', status: 'open', type: 'planning' });
    expect(roadmap.getEvents(next).filter((event) => event.event_type === 'ready_dispatched')).toHaveLength(1);
    expect(dispatch()).toBeNull();
    expect(work.getTicket(sibling).status).toBe('in_progress');
    expect(work.seatHolds('builder').find(({ ticket_id }) => ticket_id === sibling)).toEqual(claimBefore);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const stop = setTimeout(() => child!.kill('SIGKILL'), 3_000);
        child!.once('exit', () => { clearTimeout(stop); resolve(); });
        child!.kill('SIGTERM');
      });
    }
    work.close();
    roadmap.close();
    rmSync(temp, { recursive: true, force: true });
  }
});
