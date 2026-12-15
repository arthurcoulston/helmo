import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { env as cleanEnv, fixture, ROOT } from './installation.mjs';

test('the installed watcher gives the lead one assignment per delivery gap', { timeout: 90_000 }, async (t) => {
  const cwd = fixture(t);
  const home = join(cwd, 'runtime');
  const actor = { name: 'Fixture principal', kind: 'human' };
  const controller = { name: 'runtime-watch', kind: 'orchestrator', model: 'none', version: 'fixture' };
  const lead = { name: 'lead', kind: 'agent', model: 'fixture', version: '1', session: 'rev:lead' };
  const env = cleanEnv({
    REV_HOME: home, HELMO_DB: join(cwd, 'work.db'), ROADMAP_DB: join(cwd, 'roadmap.db'),
    HELMO_ACTOR: JSON.stringify(actor),
  });
  const entry = join(ROOT, 'packages/cli/bin/helmo.js');
  const command = (identity, ...args) => execFileSync(process.execPath, [entry, ...args], {
    cwd, env: { ...env, HELMO_ACTOR: JSON.stringify(identity) }, encoding: 'utf8',
  });
  const run = (...args) => command(actor, ...args);
  const work = (...args) => JSON.parse(run('work', ...args));
  const asLead = (...args) => JSON.parse(command(lead, 'work', ...args));
  const watch = () => run('run', 'watch').split('\n').filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line)).filter((event) => event.reason === 'delivery-gap');
  const leadQueue = () => asLead('list', '--ready', '--assignee', 'lead').tickets;
  const currentGap = () => leadQueue().filter((ticket) => ticket.title === 'Find the next approved work for lane assembly');
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry, 'mcp'], cwd, env, stderr: 'pipe' });
  const client = new Client({ name: 'lane-gap-test', version: '1' });
  await client.connect(transport);
  t.after(() => client.close());
  const call = async (name, args) => {
    const response = await client.callTool({ name, arguments: args });
    assert(!response.isError, JSON.stringify(response.content));
    return JSON.parse(response.content[0].text).result;
  };
  const approved = async (title, lane) => {
    const { id } = await call('roadmap_add_project', { title, actor });
    const { readiness_revision } = await call('roadmap_get_project', { project_id: id });
    await call('roadmap_record_readiness_verdict', { project_id: id, reviewed_revision: readiness_revision,
      verdict: 'pass', note: 'The scope and acceptance are clear.', actor: { name: 'Reviewer', kind: 'human' } });
    await call('roadmap_set_ship_next', { project_id: id, decided_by: actor.name, reason: 'Prepare the fixture.', ...(lane ? { lane } : {}), actor });
    return id;
  };
  const dispatch = () => JSON.parse(command(controller, 'work', 'dispatch-roadmap-ready', '--lane', 'assembly', '--worker', 'rev:assembly',
    '--seat', 'delivery', '--workstream', 'team', '--lead', 'lead', '--lead-stream', 'team')).dispatched;
  const create = (title, ...args) => work('create', '--title', title, '--body', 'Fixture work.', '--type', 'build',
    '--workstream', 'team', ...args).id;
  const cancel = (id) => work('update', '--ticket', id, '--status', 'cancelled', '--note', 'Fixture work cleared.');

  // The current test process stands in for live workers. The real watcher CLI
  // reads their liveness and controls, then calls Work and Roadmap normally.
  for (const name of ['supervisor', 'assembly', 'packing', 'lead']) {
    const state = join(home, 'state', name);
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'RUNNING'), String(process.pid));
    mkdirSync(join(cwd, name));
    if (name === 'assembly' || name === 'packing') execFileSync('git', ['init', '--quiet', join(cwd, name)]);
  }
  writeFileSync(join(home, 'roster.toml'), `[global]
helmo_cli = ${JSON.stringify(join(ROOT, 'packages/work/dist/cli.js'))}
helmo_mcp_server = ${JSON.stringify(join(ROOT, "packages/work/dist/unified-server.js"))}
helmo_db = ${JSON.stringify(env.HELMO_DB)}
lead_seat = "lead"
escalation_workstream = "team"
[loops.lead]
workstream = "*"
cwd = ${JSON.stringify(cwd)}
runtime = "mock"
mock_cmd = "true"
[loops.assembly]
seat = "delivery"
lane = "assembly"
workstream = "team"
cwd = ${JSON.stringify(join(cwd, "assembly"))}
runtime = "mock"
mock_cmd = "true"
[loops.packing]
seat = "delivery"
lane = "packing"
workstream = "team"
cwd = ${JSON.stringify(join(cwd, "packing"))}
runtime = "mock"
mock_cmd = "true"
`);
  const packing = await approved('Prepare the packing list');
  create('Work in the other lane', '--project', packing, '--lane', 'packing', '--status', 'in_progress');
  work('delivery-scope', '--roadmap-db', env.ROADMAP_DB);
  const waiting = () => ['--project', packing, '--lane', 'assembly'];
  const principal = create('Waiting for a sitting', ...waiting(), '--needs-human', 'Two minutes to review the fixture.');
  const dependency = create('Waiting for the sitting ticket', ...waiting(), '--dep', principal, '--dep-type', 'depends_on');
  const dated = create('Waiting for next year', ...waiting(), '--not-before', '2099-01-01');
  const obstacle = create('Waiting for access', ...waiting());
  work('update', '--ticket', obstacle, '--note', 'Access is pending.',
    '--obstacle', JSON.stringify({ reason: 'Access is pending.', resume_when: 'Access arrives.' }));
  create('Reserved to another seat', ...waiting(), '--assignee', 'other');
  const cursor = work('wake-check', '--since-seq', '0').max_seq;
  const [first] = watch();
  assert.equal(first.lane, 'assembly');
  assert.equal(first.lead, 'lead');
  assert.deepEqual(currentGap().map(({ id }) => id), [first.ticket]);
  const read = work('get', '--ticket', first.ticket);
  assert.match(read.body, /already covered.*bring the next initiative.*decision to wait/);
  assert.deepEqual(asLead('wake-check', '--since-seq', String(cursor)).roadmap_dispatch_to, ['lead']);
  assert.deepEqual(watch(), []);

  assert.equal(work('get', '--ticket', principal).needs_human, true);
  assert.deepEqual(work('get', '--ticket', dependency).depends_on, [principal]);
  assert.match(work('get', '--ticket', dated).not_before, /^2099-01-01/);
  assert.equal(work('get', '--ticket', obstacle).obstacle.reason, 'Access is pending.');

  // With nothing in Ship Next, the lead can still handle the coordination.
  await call('roadmap_update_project', { project_id: packing, status: 'Canceled', note: 'Fixture only.', actor });
  const ordinary = create('Ordinary ticket outside Ship Next', '--assignee', 'lead');
  assert(!leadQueue().some(({ id }) => id === ordinary));
  asLead('update', '--ticket', first.ticket, '--status', 'in_progress', '--note', 'Checking direction.');
  cancel(first.ticket);
  assert.deepEqual(watch().filter((event) => event.lane === 'assembly'), []);

  const assembly = await approved('Prepare the assembly list', 'assembly');
  assert.deepEqual(watch().filter((event) => event.lane === 'assembly'), []);
  const dispatched = dispatch();
  assert.equal(dispatched.project, assembly);
  assert(leadQueue().some(({ id }) => id === dispatched.ticket));
  assert.deepEqual(watch().filter((event) => event.lane === 'assembly'), []);

  const build = create('Assemble the list', '--project', assembly, '--lane', 'assembly');
  await call('roadmap_update_project', { project_id: assembly, status: 'Active', note: 'Build work filed.', actor });
  cancel(dispatched.ticket);
  assert.deepEqual(watch().filter((event) => event.lane === 'assembly'), []);
  cancel(build);
  create('Still waiting after the approved work clears', '--project', assembly, '--lane', 'assembly',
    '--not-before', '2099-01-01');
  const [next] = watch().filter((event) => event.lane === 'assembly');
  assert(next);
  assert.notEqual(next.ticket, first.ticket);
  assert.deepEqual(currentGap().map(({ id }) => id), [next.ticket]);
  assert.deepEqual(watch().filter((event) => event.lane === 'assembly'), []);
  t.diagnostic(`Lead queue readback: ${first.ticket} then ${next.ticket}; normal dispatch: ${dispatched.ticket}`);
});
