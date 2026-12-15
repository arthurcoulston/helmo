import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { testEnv } from '../../../scripts/test-env.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const helmo = join(root, 'packages/cli/bin/helmo.js');
const workCli = join(root, 'packages/work/dist/cli.js');
const mcp = join(root, 'packages/work/dist/unified-server.js');

test('the installed supervisor wakes the lead once per closing edge, without gating Roadmap', { timeout: 60_000 }, async () => {
  const temp = mkdtempSync(join(tmpdir(), 'initiative-review-'));
  const home = join(temp, 'runtime');
  const actor = { name: 'Fixture principal', kind: 'human' };
  const env = {
    ...testEnv(process.env, { home }), HELMO_DB: join(temp, 'work.db'),
    ROADMAP_DB: join(temp, 'roadmap.db'), HELMO_ACTOR: JSON.stringify(actor),
  };
  const run = (...args) => execFileSync(process.execPath, [helmo, ...args], { cwd: temp, env, encoding: 'utf8' });
  const work = (...args) => JSON.parse(run('work', ...args));
  const watch = () => work('wake-initiative-reviews', '--lead', 'lead', '--lead-stream', 'team',
    '--actor', JSON.stringify({ name: 'runtime-watch', kind: 'orchestrator', model: 'none', version: 'fixture' })).dispatched;
  const state = join(home, 'state', 'lead');
  const client = new Client({ name: 'initiative-review-test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [helmo, 'mcp'], cwd: temp, env, stderr: 'pipe',
  });
  const call = async (name, args) => {
    const reply = await client.callTool({ name, arguments: args });
    assert.equal(reply.isError, undefined, JSON.stringify(reply.content));
    return JSON.parse(reply.content[0].text).result;
  };
  const project = async (title, status = 'Active') => {
    const { id } = await call('roadmap_add_project', { title, actor });
    if (status === 'Active') await move(id, status);
    return id;
  };
  const move = (project_id, status) => call('roadmap_update_project', { project_id, status, note: 'Fixture status.', actor });
  const read = (project_id) => call('roadmap_get_project', { project_id });
  const steer = (project_id, understanding) => call('roadmap_record_direction', { project_id, understanding, note: 'The relief crew gets one glance.', actor });
  const create = (id, title, flags = []) => work('create', '--project', id, '--workstream', 'team', '--title', title, '--body', 'Synthetic work.', '--type', 'build', ...flags).id;
  const close = (id) => work('update', '--ticket', id, '--status', 'done', '--note', 'Fixture complete.', '--completion-category', 'feature',
    '--completion-summary', 'The fixture command is ready to try.', '--evidence-kind', 'other', '--evidence-ref', 'fixture');
  const tickets = (id) => work('list', '--limit', '100').tickets.filter((ticket) => ticket.project === id);
  const reviews = (id) => tickets(id).filter(({ title }) => title === `Review the delivered outcome for ${id}`);
  const until = async (predicate) => {
    for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail(`Timed out waiting for the lead.\n${log}`);
  };
  let child;
  let log = '';
  try {
    mkdirSync(state, { recursive: true });
    writeFileSync(join(home, 'roster.toml'), `[global]
helmo_cli = ${JSON.stringify(workCli)}
helmo_mcp_server = ${JSON.stringify(mcp)}
helmo_db = ${JSON.stringify(env.HELMO_DB)}
lead_seat = "lead"
poll_seconds = 0.25
usage_poll_seconds = 0
escalation_workstream = "team"
[loops.lead]
workstream = "*"
idle_floor_s = 300
cwd = ${JSON.stringify(temp)}
runtime = "mock"
mock_cmd = "node lead.mjs"
`);
    await client.connect(transport);
    work('delivery-scope', '--roadmap-db', env.ROADMAP_DB);
    const held = await project('Not quiet while human input is pending');
    close(create(held, 'Finished work'));
    create(held, 'Waiting for the principal', ['--not-before', '2099-01-01']);
    const outside = await project('Outside Active', 'Proposed');
    close(create(outside, 'Work closed outside Active'));
    assert.deepEqual(watch(), []);
    assert.equal(reviews(held).length, 0);
    assert.equal(reviews(outside).length, 0);
    // No gate: both status changes work without an automatic review, even with
    // gated work. Entering Active does not turn an old closure into new work.
    await move(held, 'Monitoring');
    await move(outside, 'Active');
    assert.equal((await read(held)).status, 'Monitoring');
    assert.deepEqual(watch(), []);
    assert.equal(reviews(outside).length, 0);

    const abandoned = await project('An already handled review');
    close(create(abandoned, 'Work that triggered a review'));
    assert.equal(watch().length, 1);
    assert.deepEqual(watch(), []);
    const [obsolete] = reviews(abandoned);
    work('update', '--ticket', obsolete.id, '--status', 'cancelled', '--note', 'No review needed in this fixture.');
    assert.deepEqual(watch(), []);
    assert.equal(reviews(abandoned).length, 1);

    const id = await project('Relief crew handover');
    await steer(id, 'Show the relief crew two numbered entries.');
    const first = create(id, 'Prepare the handover command');
    const last = create(id, 'Put the command in use');
    close(first);
    assert.deepEqual(watch(), []);
    const cursor = work('wake-check', '--since-seq', '0').max_seq;
    writeFileSync(join(state, 'IDLE'), `${cursor}\nwaiting for Work motion\n`);
    writeFileSync(join(state, 'IDLE_AT'), String(Date.now()));
    writeFileSync(join(temp, 'handover.mjs'), 'console.log("W-12 Return key\\nW-16 File slips");\n');
    const clientModule = import.meta.resolve('@modelcontextprotocol/client');
    const transportModule = import.meta.resolve('@modelcontextprotocol/client/stdio');
    writeFileSync(join(temp, 'lead.mjs'), `
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { Client } from ${JSON.stringify(clientModule)};
import { StdioClientTransport } from ${JSON.stringify(transportModule)};
const entry = ${JSON.stringify(helmo)};
const work = (...args) => JSON.parse(execFileSync(process.execPath, [entry, 'work', ...args], { encoding: 'utf8' }));
const picks = work('list', '--ready', '--assignee', 'lead').tickets;
if (!picks.length) process.exit(0);
assert.equal(picks.length, 1);
const item = work('get', '--ticket', picks[0].id);
assert.match(item.body, /roadmap_get_project.*current direction_understanding/);
assert.match(item.body, /file one concrete ticket/);
assert.match(item.body, /Completed only if the principal's standing maintenance decision/);
work('update', '--ticket', item.id, '--status', 'in_progress', '--note', 'Reviewing the handover.');
const client = new Client({ name: 'lead-fixture', version: '1' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, 'mcp'], env: process.env }));
try {
  const call = async (name, args) => {
    const response = await client.callTool({ name, arguments: args });
    assert(!response.isError, JSON.stringify(response.content));
    return JSON.parse(response.content[0].text).result;
  };
  const project = await call('roadmap_get_project', { project_id: item.project });
  assert.equal(project.status, 'Active');
  assert.equal(project.direction_understanding, 'Show the relief crew the outstanding chilled-stock move W-41 at a glance.');
  const seen = execFileSync(process.execPath, ['handover.mjs'], { encoding: 'utf8' });
  const passed = seen.startsWith('W-41 ');
  const note = passed
    ? 'Ran handover.mjs as the relief crew. W-41 appears first, so they see the outstanding chilled-stock move at a glance.'
    : 'Ran handover.mjs as the relief crew. W-41 is missing, so they cannot see the outstanding chilled-stock move.';
  let result = note;
  if (passed) {
    await call('roadmap_update_project', { project_id: project.id, status: 'Monitoring', if_revision: project.revision, note });
  } else {
    const followup = work('create', '--project', project.id, '--workstream', 'team', '--type', 'build',
      '--title', 'Put the outstanding chilled-stock move W-41 first', '--body', note);
    result += ' Remaining work is ' + followup.id;
  }
  work('update', '--ticket', item.id, '--status', 'done', '--note', 'Fixture complete.', '--completion-category', 'review',
    '--completion-summary', result, '--evidence-kind', 'other', '--evidence-ref', 'handover.mjs stdout');
  writeFileSync('review-' + item.id + '.json', JSON.stringify({ direction: project.direction_understanding, seen, passed, launch: process.env.HELMO_ACTOR }));
} finally {
  await client.close();
}
`);
    child = spawn(process.execPath, [helmo, 'run', 'run'], { cwd: temp, env });
    child.stdout.on('data', (data) => { log += data; });
    child.stderr.on('data', (data) => { log += data; });
    await until(() => existsSync(join(state, 'RUNNING')) && existsSync(join(state, 'IDLE')));
    // “The relief crew gets one glance” revised what matters, before the
    // final build ticket closed. Both commands have two numbered entries.
    await steer(id, 'Show the relief crew the outstanding chilled-stock move W-41 at a glance.');
    assert.match(execFileSync(process.execPath, [join(temp, 'handover.mjs')], { encoding: 'utf8' }), /^W-\d+ .+\nW-\d+ .+/);
    close(last);
    await until(() => reviews(id).length === 1);
    const [missing] = reviews(id);
    await until(() => existsSync(join(temp, `review-${missing.id}.json`)));
    await until(() => existsSync(join(state, 'IDLE')));
    assert.equal(reviews(id).length, 1);
    assert.equal((await read(id)).status, 'Active');
    assert.match(work('get', '--ticket', missing.id).completion_account.summary, /W-41 is missing/);
    const remaining = tickets(id).filter(({ status }) => status === 'open');
    assert.equal(remaining.length, 1);
    assert.match(remaining[0].title, /W-41 first/);
    assert.deepEqual(watch(), []);
    writeFileSync(join(temp, 'handover.mjs'), 'console.log("W-41 Move chilled stock\\nW-12 Return key");\n');
    close(remaining[0].id);
    await until(() => reviews(id).length === 2);
    const delivered = reviews(id).find(({ id }) => id !== missing.id);
    assert(delivered);
    await until(() => existsSync(join(temp, `review-${delivered.id}.json`)));
    const outcome = await read(id);
    assert.equal(outcome.status, 'Monitoring');
    assert(outcome.events.some(({ actor, payload }) => actor.name === 'lead' && /W-41 appears first/.test(payload.note)));
    assert.deepEqual(watch(), []);
    assert.equal(reviews(id).length, 2);
    const before = JSON.parse(readFileSync(join(temp, `review-${missing.id}.json`), 'utf8'));
    const after = JSON.parse(readFileSync(join(temp, `review-${delivered.id}.json`), 'utf8'));
    assert.equal(before.direction, after.direction);
    assert.equal(before.passed, false);
    assert.equal(after.passed, true);
    const launches = readFileSync(join(state, 'events.log'), 'utf8');
    // The initial scan and the idle watcher can both admit a review. The
    // 300-second idle floor and bounded waits above prove timely pickup.
    // Count the actual admissions so the test is independent of which path won.
    const admissions = [...launches.matchAll(/\blaunch-admitted admitted \((H-\d+)\)/g)].map((match) => match[1]);
    assert.deepEqual(admissions, [missing.id, delivered.id], launches);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
    await client.close();
    rmSync(temp, { recursive: true, force: true });
  }
});
