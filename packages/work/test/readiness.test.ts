import { legacyHoldUpdate } from '../../../scripts/test-legacy-hold.mjs';
import { afterEach, describe, expect, it } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/store.js';
import { buildServer } from '../src/tools.js';
import { installation } from '../src/install.js';
import { Actor } from '../src/types.js';
import { CLI_ENTRY } from './support/cli.js';

const worker: Actor = { name: 'builder', kind: 'agent', model: 'fixture', version: '1' };
const planner: Actor = { name: 'planner', kind: 'orchestrator', model: 'fixture', version: '1' };
const clients: Client[] = [];
const stores: Store[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fresh() {
  const root = mkdtempSync(join(tmpdir(), 'helmo-advance-')); roots.push(root);
  const target = installation({ HELMO_HOME: root, HELMO_DB: join(root, 'helmo.db'), HELMO_INSTALLATION: 'test.advance' });
  const store = new Store(target.db, target); stores.push(store);
  return { store, target };
}
async function connect(store: Store, actor = worker) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = buildServer(store, actor);
  const client = new Client({ name: 'readiness-test', version: '1' }); clients.push(client);
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
}
async function call(client: Client, name: string, args: Record<string, unknown>) {
  const reply = await client.callTool({ name, arguments: args });
  const data = JSON.parse((reply.content as { text: string }[])[0].text);
  if (reply.isError) throw new Error(data.error);
  expect(data.installation).toBe('test.advance');
  return data.result;
}
function file(store: Store, title = 'Do the next job') {
  return store.createTicket(planner, { title, body: 'Synthetic test work.', workstream: 'test', type: 'ops', assignee: worker.name });
}
const obstacle = { reason: 'The issued test credential is expired.', resume_when: 'The provider issues a replacement credential.' };
const hold = { kind: 'pause' as const, reason: 'The operator paused this work.', provenance: 'Synthetic direction', reconsider_when: 'The operator resumes it.' };

it('sequences through actual MCP entry points, records an upstream obstacle once, resolves it and completes the prerequisite', async () => {
  const { store } = fresh();
  const old = await connect(store); const modern = await connect(store);
  const a = file(store, 'Prepare the resource');
  const b = await call(modern, 'helmo_create_ticket', { title: 'Use the resource', body: 'Synthetic dependent.', workstream: 'test', type: 'ops', assignee: worker.name, depends_on: [a.id] });
  // Another actor touches the self-filed dependent, preserving the installation's triage rule.
  store.updateTicket(planner, { ticket_id: b.id, note: 'Approved synthetic sequence.' });
  const legacyRead = await call(old, 'helmo_get_ticket', { ticket_id: b.id });
  expect(legacyRead.deps.outgoing).toContainEqual({ from_id: b.id, to_id: a.id, type: 'blocks' });
  expect(legacyRead.depends_on).toEqual([a.id]);
  expect((await call(modern, 'helmo_list_tickets', { ready: true })).tickets.map((t: any) => t.id)).toContain(a.id);
  await call(modern, 'helmo_update_ticket', { ticket_id: a.id, note: 'Provider access prevents the next action.', obstacle });
  let explanation = await call(modern, 'helmo_explain_readiness', { ticket_id: b.id });
  expect(explanation.nodes.find((n: any) => n.id === a.id)).toMatchObject({ owner: worker.name, queue_ready: false, conditions: [{ kind: 'obstacle', ...obstacle, owner: worker.name }] });
  expect(explanation.actionable_ends).toEqual([a.id]);
  expect(store.getTicket(b.id).obstacle).toBeNull();
  expect((await call(modern, 'helmo_list_tickets', { ready: true })).tickets).toHaveLength(0);
  await expect(call(modern, 'helmo_update_ticket', { ticket_id: a.id, status: 'in_progress', note: 'Try blocked access.' })).rejects.toThrow(/obstacle/);
  await call(modern, 'helmo_update_ticket', { ticket_id: a.id, note: 'Replacement access verified.', obstacle: null });
  explanation = await call(modern, 'helmo_explain_readiness', { ticket_id: b.id });
  expect(explanation.nodes.find((n: any) => n.id === a.id).queue_ready).toBe(true);
  await call(modern, 'helmo_update_ticket', { ticket_id: a.id, status: 'in_progress', note: 'Prepare resource.' });
  explanation = await call(modern, 'helmo_explain_readiness', { ticket_id: b.id });
  expect(explanation.nodes.find((n: any) => n.id === a.id)).toMatchObject({ status: 'in_progress', owner: worker.name });
  await call(modern, 'helmo_update_ticket', { ticket_id: a.id, status: 'done', note: 'Resource prepared.', completion_account: { category: 'operations', summary: 'The synthetic resource is ready.' }, evidence: [{ kind: 'other', ref: 'synthetic:resource' }] });
  expect((await call(modern, 'helmo_list_tickets', { ready: true })).tickets.map((t: any) => t.id)).toContain(b.id);
  await call(old, 'helmo_link_tickets', { from_id: b.id, to_id: a.id, type: 'blocks', action: 'remove' });
  expect((await call(modern, 'helmo_get_ticket', { ticket_id: b.id })).depends_on).toEqual([]);
  await call(modern, 'helmo_link_tickets', { from_id: b.id, to_id: a.id, type: 'depends_on' });
  await call(old, 'helmo_link_tickets', { from_id: b.id, to_id: a.id, type: 'blocks' });
  expect(store.getDeps(b.id).outgoing).toHaveLength(1);
  await call(modern, 'helmo_link_tickets', { from_id: b.id, to_id: a.id, type: 'depends_on', action: 'remove' });
  expect((await call(old, 'helmo_get_ticket', { ticket_id: b.id })).deps.outgoing).toEqual([]);
  const before = store.dumpState(); store.rebuild(); expect(store.dumpState()).toEqual(before);
});

it('composes pause, date, human sitting, dependency and obstacle without clearing another cause', () => {
  const { store } = fresh(); const a = file(store); const b = file(store);
  store.linkTickets(planner, b.id, a.id, 'depends_on', 'add');
  legacyHoldUpdate(store, planner, { ticket_id: b.id, note: 'Independent conditions.', capacity_hold: hold, obstacle, not_before: '2099-01-01', needs_human: 'Choose the delivery window.' });
  store.updateTicket(planner, { ticket_id: b.id, note: 'Urgent; causes are unchanged.', priority: 0 });
  let node = store.explainReadiness(b.id, worker).nodes[0];
  expect(node.conditions?.map(c => c.kind)).toEqual(expect.arrayContaining(['pause', 'obstacle', 'human_sitting', 'not_before', 'dependencies']));
  store.updateTicket(planner, { ticket_id: b.id, note: 'Resume the intentional pause.', capacity_hold: null });
  expect(store.getTicket(b.id).obstacle).toEqual(obstacle);
  store.updateTicket(planner, { ticket_id: b.id, note: 'Access restored.', obstacle: null });
  expect(store.explainReadiness(b.id, worker).nodes[0].conditions?.map(c => c.kind)).toEqual(expect.arrayContaining(['human_sitting', 'not_before', 'dependencies']));
  expect(store.listTickets({ ready: true, caller: worker.name }).map(t => t.id)).not.toContain(b.id);
});

it('keeps legacy holds unclassified and unchanged, with unknown owners explicit', () => {
  const { store } = fresh(); const a = file(store);
  const legacy = { reason: 'Cannot proceed; reason from the original record.', provenance: 'Old record', reconsider_when: 'Recorded condition changes.' };
  legacyHoldUpdate(store, planner, { ticket_id: a.id, note: 'Old hold.', capacity_hold: legacy, handoff_to: '' });
  const seq = store.maxSeq(); const before = store.dumpState();
  expect(store.explainReadiness(a.id, worker).nodes[0].conditions).toContainEqual({ kind: 'unclassified_hold', ...legacy, owner: null });
  expect(store.maxSeq()).toBe(seq); expect(store.dumpState()).toEqual(before);
  store.updateTicket(planner, { ticket_id: a.id, note: 'Priority alone is not a release.', priority: 0 });
  expect(store.getTicket(a.id).capacity_hold).toEqual(legacy);
});

it('deduplicates shared prerequisites, reports historical cycles and bounds deep or wide graphs', () => {
  const { store } = fresh(); const root = file(store); const left = file(store); const right = file(store); const shared = file(store);
  for (const [from, to] of [[root.id, left.id], [root.id, right.id], [left.id, shared.id], [right.id, shared.id]]) store.linkTickets(planner, from, to, 'depends_on', 'add');
  let reading = store.explainReadiness(root.id, worker);
  expect(reading.nodes).toHaveLength(4); expect(reading.actionable_ends).toEqual([shared.id]); expect(reading.cycles).toEqual([]);
  const short = store.explainReadiness(root.id, worker, {}, 2);
  expect(short.complete).toBe(false); expect(short.next_reads.length).toBeGreaterThan(0);
  // Historical corruption is a fixture only. Supported writes still refuse cycles.
  expect(() => store.linkTickets(planner, shared.id, root.id, 'depends_on', 'add')).toThrow(/cycle/);
  store['db'].prepare("INSERT INTO deps (from_id, to_id, type) VALUES (?, ?, 'blocks')").run(shared.id, root.id);
  reading = store.explainReadiness(root.id, worker);
  expect(reading.cycles[0][0]).toBe(root.id); expect(reading.cycles[0].at(-1)).toBe(root.id);
  // An absent historical prerequisite must not become ready through an inner join.
  store['db'].pragma('foreign_keys = OFF');
  store['db'].prepare("INSERT INTO deps (from_id, to_id, type) VALUES (?, 'H-9999', 'blocks')").run(root.id);
  reading = store.explainReadiness(root.id, worker);
  expect(reading.nodes.find(n => n.id === 'H-9999')?.information).toMatch(/missing/);
  expect(reading.nodes[0].queue_ready).toBe(false);
});

it('uses the same ready query with caller routing, lane, allowlists and self-triage', () => {
  const { store } = fresh(); const a = file(store);
  store.updateTicket(planner, { ticket_id: a.id, note: 'Route to another lane.', lane: 'harness' });
  expect(store.explainReadiness(a.id, worker, { lane: null }).nodes[0].queue_ready).toBe(false);
  expect(store.explainReadiness(a.id, worker, { lane: 'harness', workstream: 'another-stream' }).nodes[0].queue_ready).toBe(true);
  expect(store.explainReadiness(a.id, worker, { lane: 'harness', exclude_ids: [a.id] }).nodes[0].queue_ready).toBe(false);
  const self = store.createTicket(worker, { title: 'Discovery', body: 'Needs triage.', workstream: 'test', type: 'ops' });
  expect(store.explainReadiness(self.id, worker).nodes[0].conditions?.map(c => c.kind)).toContain('self_triage');
  expect(store.explainReadiness(self.id, { ...worker, name: 'another' }).nodes[0].queue_ready).toBe(true);
});

it('keeps large legacy reasons on the original record and admits no partial explanation as complete', () => {
  const { store } = fresh(); const a = file(store);
  legacyHoldUpdate(store, planner, { ticket_id: a.id, note: 'Legacy long record.', capacity_hold: { reason: 'r'.repeat(20000), provenance: 'Old record', reconsider_when: 'Owner classifies it.' } });
  const reading = store.explainReadiness(a.id, worker);
  expect(reading.complete).toBe(false); expect(reading.nodes[0].information).toMatch(/byte bound/);
  expect(Buffer.byteLength(JSON.stringify(reading))).toBeLessThan(15000);
});

it('supports alias creation and removal, obstacle updates and explanation through the real CLI', () => {
  const { store, target } = fresh(); const a = file(store);
  const cli = (...args: string[]) => {
    const result = spawnSync(process.execPath, [...CLI_ENTRY, ...args], { cwd: new URL('..', import.meta.url).pathname, env: { ...process.env, HELMO_HOME: target.home, HELMO_DB: target.db, HELMO_INSTALLATION: target.label, HELMO_ACTOR: JSON.stringify(worker) }, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  };
  const b = cli('create', '--title', 'Dependent', '--body', 'Synthetic work', '--workstream', 'test', '--type', 'ops', '--dep', a.id, '--dep-type', 'depends_on').id;
  expect(cli('get', '--ticket', b).depends_on).toEqual([a.id]);
  cli('update', '--ticket', a.id, '--note', 'Expired access.', '--obstacle', JSON.stringify(obstacle));
  expect(cli('explain', '--ticket', b).nodes.find((n: any) => n.id === a.id).conditions[0].kind).toBe('obstacle');
  cli('link', '--from', b, '--to', a.id, '--type', 'blocks', '--remove');
  expect(cli('get', '--ticket', b).depends_on).toEqual([]);
});

it('continues wide prerequisite lists instead of repeating an unpageable bound', () => {
  const { store } = fresh(); const root = file(store);
  for (let i = 0; i < 105; i++) store.linkTickets(planner, root.id, file(store).id, 'depends_on', 'add');
  const first = store.explainReadiness(root.id, worker);
  expect(first.nodes[0].prerequisites).toHaveLength(100);
  expect(first.prerequisite_pages).toContainEqual({ ticket_id: root.id, prerequisite_cursor: 100 });
  const second = store.explainReadiness(root.id, worker, {}, 20, 100);
  expect(second.nodes[0].prerequisites).toHaveLength(5);
  expect(second.nodes[0].next_prerequisite_cursor).toBeNull();
  expect(second.nodes[0].conditions?.map(c => c.kind)).toContain('unknown_dependencies');
  expect(new Set([...(first.nodes[0].prerequisites ?? []), ...(second.nodes[0].prerequisites ?? [])]).size).toBe(105);
});

it('uses the ordinary exclusive launch path and resumes only after an obstacle clears', () => {
  const { store } = fresh(); const a = file(store); const other = file(store);
  const launcher = { ...worker, session: 'rev:builder' };
  store.updateTicket(planner, { ticket_id: a.id, note: 'Access unavailable.', obstacle });
  const first = store.launchClaim(launcher, 'test', worker.name, 'launch-one');
  expect(first.ticket_id).toBe(other.id);
  const generation = { ...launcher, generation: 'launch-one' };
  store.updateTicket(generation, { ticket_id: other.id, note: 'Access expired during work.', obstacle });
  expect(store.launchClaim(launcher, 'test', worker.name, 'launch-two').admitted).toBe(false);
  expect(store.getTicket(other.id).status).toBe('open');
  store.updateTicket(planner, { ticket_id: a.id, note: 'Replacement access verified.', obstacle: null });
  expect(store.launchClaim(launcher, 'test', worker.name, 'launch-three').ticket_id).toBe(a.id);
});

it('refuses invalid obstacle records through the store and simultaneous starts with an obstacle', () => {
  const { store } = fresh(); const a = file(store);
  for (const invalid of [false, [], {}, { ...obstacle, owner: '' }, { ...obstacle, invented: true }]) {
    expect(() => store.updateTicket(planner, { ticket_id: a.id, note: 'Bad input.', obstacle: invalid as any })).toThrow();
    expect(store.getTicket(a.id).obstacle).toBeNull();
  }
  expect(() => store.updateTicket(worker, { ticket_id: a.id, note: 'Cannot start access work yet.', status: 'in_progress', obstacle })).toThrow(/obstacle/);
  expect(store.getTicket(a.id).status).toBe('open');
});
