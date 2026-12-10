import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const root = join(import.meta.dirname, '../../..');
const cli = join(root, 'packages/cli/bin/helmo.js');
const work = join(root, 'packages/work/dist/cli.js');
const unified = join(root, 'packages/work/dist/unified-server.js');
const roadmap = join(root, 'packages/roadmap/dist/server.js');
const runtime = join(root, 'packages/runtime/dist/cli.js');
const principal = { name: 'principal', kind: 'human' };
const desk = { name: 'builder', kind: 'agent', model: 'test', version: '1', session: 'meeting:desk' };
const loop = { ...desk, session: 'rev:worker' };

it('installed seat works around a marked initiative, wakes with the handoff, and draws abandoned work after expiry', async () => {
  const home = mkdtempSync(join(tmpdir(), 'helmo-meeting-'));
  const wd = join(home, 'worker');
  mkdirSync(wd);
  const sibling = join(home, 'sibling');
  mkdirSync(sibling);
  // Test scratch may live under a checkout. Give each worker its own index
  // rather than letting both resolve to the enclosing repository.
  for (const cwd of [wd, sibling]) execFileSync('git', ['init', '--quiet'], { cwd });
  const decision = 'Start with one checklist that a new operator can follow.';
  const handoff = 'Principal: "' + decision + '" Builder: prepare the checklist.';
  const db = join(home, 'work.db');
  const env = { ...process.env, HELMO_DB: db, ROADMAP_DB: join(home, 'roadmap.db'), REV_HOME: home };
  const shell = (target: string, args: string[], who = principal) =>
    JSON.parse(execFileSync(process.execPath, [target, ...args], {
      env: { ...env, HELMO_ACTOR: JSON.stringify(who) }, encoding: 'utf8',
    }));
  const seed = (title: string, project: string, priority: string) =>
    shell(work, ['create', '--title', title, '--body', title, '--workstream', 'test',
      '--type', 'ops', '--project', project, '--priority', priority]).id as string;
  const readTicket = (id: string) => shell(work, ['get', '--ticket', id]);
  const connect = async (target: string, actor: typeof principal) => {
    const client = new Client({ name: 'meeting-fixture', version: '1' });
    clients.push(client);
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [target],
      env: { HELMO_DB: db, ROADMAP_DB: env.ROADMAP_DB, REV_HOME: home, HELMO_ACTOR: JSON.stringify(actor) },
      stderr: 'pipe' }));
    return client;
  };
  const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return JSON.parse((result.content as { text: string }[])[0]!.text);
  };
  const log = join(home, 'state', 'worker', 'events.log');
  const lines = () => existsSync(log) ? readFileSync(log, 'utf8') : '';
  const idle = () => existsSync(join(home, 'state', 'worker', 'IDLE'));
  const wait = async (fn: () => boolean) => {
    const until = Date.now() + 12_000;
    while (Date.now() < until) {
      if (fn()) return;
      if (child?.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('Loop did not reach the expected state.\n' + output + '\n' + lines());
  };
  const clients: Client[] = [];
  let child: ChildProcess | undefined;
  let output = '';
  try {
    writeFileSync(join(home, 'roster.toml'), `[global]
helmo_cli = "${work}"
helmo_mcp_server = "${unified}"
helmo_db = "${db}"
poll_seconds = 0.1
usage_poll_seconds = 0
[loops.worker]
seat = "builder"
workstream = "test"
cwd = "${wd}"
runtime = "mock"
idle_floor_s = 0
mock_cmd = '''
T=$(printf '%s' "$REV_PROMPT" | grep -oE '(claimed|resumed) ticket H-[0-9]+' | grep -oE 'H-[0-9]+')
printf '%s' "$REV_PROMPT" > "$REV_HOME/prompt-$T"
if [ "$T" = "$(cat "$REV_HOME/handoff-ticket")" ]; then
  grep -F -- "${decision}" "$REV_HOME/prompt-$T" >/dev/null || exit 2
fi
node "${work}" update --ticket "$T" --note "Fixture did the work" --status done --completion-category maintenance --completion-summary "Fixture finished" --evidence-kind other --evidence-ref fixture
'''
[loops.sibling]
seat = "builder"
workstream = "test"
cwd = "${sibling}"
runtime = "mock"
mock_cmd = "true"
`);
    const planning = await connect(unified, desk);
    const agent = await connect(unified, loop);
    const standalone = await connect(roadmap, loop);
    const first = (await call(planning, 'roadmap_add_project', { title: 'Marked initiative' })).result.project.id;
    const unrelated = (await call(planning, 'roadmap_add_project', { title: 'Unrelated initiative' })).result.project.id;
    const abandoned = (await call(planning, 'roadmap_add_project', { title: 'Abandoned meeting initiative' })).result.project.id;
    const held = seed('Decide this first', first, '0');
    writeFileSync(join(home, 'handoff-ticket'), held);
    const free = seed('Keep moving', unrelated, '1');
    const firstMark = (await call(planning, 'helmo_meeting_start', { projects: [first] })).result;
    expect(firstMark.seat).toBe('builder');
    const before = (await call(planning, 'roadmap_get_project', { project_id: first })).result;
    const mutation = { project_id: first, title: 'Should not land', note: 'Unattended edit' };
    expect((await call(agent, 'roadmap_update_project', mutation)).error).toMatch(/meeting_scope_held/);
    expect((await call(standalone, 'roadmap_update_project', mutation)).error).toMatch(/meeting_scope_held/);
    expect((await call(agent, 'roadmap_update_project', { ...mutation, project_id: unrelated })).result.title).toBe('Should not land');
    expect((await call(agent, 'helmo_list_tickets', { ready: true })).result.tickets.map((t: { id: string }) => t.id)).toEqual([free]);
    child = spawn(process.execPath, [runtime, 'run', 'worker'], { env, cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.on('data', (d) => { output += String(d); });
    child.stderr?.on('data', (d) => { output += String(d); });
    await wait(() => readTicket(free).status === 'done' && idle());
    expect(readTicket(held).status).toBe('open');
    expect(existsSync(join(home, 'state', 'worker', 'SEAT_HELD'))).toBe(false);
    expect((await call(planning, 'roadmap_get_project', { project_id: first })).result).toEqual(before);
    console.log('Open meeting: unrelated ticket finished; marked ticket and Roadmap revision unchanged.');

    // The meeting saves the decision and routes the work before releasing it.
    expect((await call(planning, 'helmo_update_ticket', {
      ticket_id: held, handoff_to: desk.name, body_append: handoff, note: 'Record the meeting decision and owner',
    })).error).toBeUndefined();
    expect(readTicket(held)).toMatchObject({ assignee: desk.name, status: 'open' });
    expect(readTicket(held).body).toContain(handoff);
    expect((await call(planning, 'helmo_meeting_close', { meeting_id: firstMark.id, handoff })).result.handoff).toBe(handoff);
    await wait(() => readTicket(held).status === 'done' && idle());
    expect(readFileSync(join(home, 'prompt-' + held), 'utf8')).toContain(JSON.stringify(handoff));
    expect((await call(agent, 'roadmap_update_project', mutation)).result.title).toBe('Should not land');
    console.log('Closed meeting: same idle loop woke, used the handoff in its assignment, and finished the released ticket.');

    const second = shell(cli, ['work', 'meeting-start', '--projects', abandoned, '--seconds', '4'], desk);
    const expires = seed('Resume when the meeting times out', abandoned, '0');
    expect(Date.now()).toBeLessThan(Date.parse(second.expires_at));
    expect(shell(work, ['meeting-check', '--seat', desk.name, '--project', abandoned]).held).toBe(true);
    expect(readTicket(expires).status).toBe('open');
    await wait(() => readTicket(expires).status === 'done');
    expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(second.expires_at));
    expect(shell(work, ['meeting-check', '--seat', desk.name, '--project', abandoned]).held).toBe(false);
    expect(readFileSync(join(home, 'prompt-' + expires), 'utf8')).not.toContain('Recorded attended-meeting handoff');
    expect(lines()).toMatch(/wake\s+since=\d+ ready=1/);
    console.log('Abandoned meeting: the running loop drew the ticket after expiration without a fabricated handoff.');
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child!.once('exit', () => resolve()));
      child.kill('SIGTERM');
      await exited;
    }
    await Promise.allSettled(clients.map((client) => client.close()));
    rmSync(home, { recursive: true, force: true });
  }
}, 40_000);
