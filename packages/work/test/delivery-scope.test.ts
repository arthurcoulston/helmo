import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { Store as RoadmapStore } from '../../roadmap/src/store.js';
import { Store } from '../src/store.js';
import { buildServer } from '../src/tools.js';
import { Actor } from '../src/types.js';
import { CLI_ENTRY } from './support/cli.js';

// H-2070. One item in Ship Next should mean only tickets connected to it get
// worked. The roster's project filter was a per-worker list someone
// had to edit; the roadmap already says what is being shipped. A store that
// names its roadmap admits autonomous work only on tickets whose project is in
// Ship Next, on every entry path, and reads that list each time it is asked.

const orch: Actor = { name: 'helmo-orchestrator', kind: 'orchestrator', model: 'claude-fable-5', version: '0.1' };
const operator: Actor = { name: 'operator', kind: 'human' };
const pool: Actor = { name: 'builder', kind: 'agent', model: 'claude-opus-5', version: '1.0', session: 'rev:builder' };
const single: Actor = { name: 'reviewer', kind: 'agent', model: 'claude-opus-5', version: '1.0', session: 'rev:reviewer' };
const attended: Actor = { name: 'builder', kind: 'agent', model: 'claude-opus-5', version: '1.0' };
const mason = { name: 'mason', kind: 'agent' as const, model: 'm', version: '1' };
const bosun = { name: 'bosun', kind: 'agent' as const, model: 'm', version: '1' };

let dir: string;
let roadmapPath: string;
let roadmap: RoadmapStore;
let s: Store;
let alpha: string;
let beta: string;

function initiative(title: string): string {
  const p = roadmap.createProject(mason, { title, status: 'shaping' });
  roadmap.updateProject(bosun, { project_id: p.id, note: 'ready', status: 'ready' });
  return p.id;
}
const shipNext = (id: string) => roadmap.setShipNext(mason, { project_id: id, decided_by: 'operator', reason: 'go' });
const shipOut = (id: string) => roadmap.updateProject(mason, { project_id: id, note: 'out of the work phase', status: 'shipped_watching' });

function file(over: Record<string, unknown> = {}) {
  return s.createTicket(orch, {
    title: 'Build the thing', body: 'Goal: build it. State: not started.', workstream: 'product', type: 'build', assignee: 'builder', ...over,
  });
}
const claim = (id: string, project?: string) => s.launchClaim(pool, 'product', 'builder', id, project);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'helmo-delivery-'));
  roadmapPath = join(dir, 'roadmap.db');
  roadmap = new RoadmapStore(roadmapPath);
  alpha = initiative('Alpha');
  beta = initiative('Beta');
  s = new Store(':memory:');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('Ship Next bounds autonomous work (H-2070)', () => {
  it('admits only the selected initiative, follows Ship Next without a roster edit, and runs nothing when it is empty', () => {
    const a = file({ project: alpha, priority: 2 });
    const b = file({ project: beta, priority: 1 });
    const loose = file({ priority: 0 });
    shipNext(alpha);
    expect(s.setDeliveryScope(orch, roadmapPath)).toEqual({ roadmap_db: roadmapPath, projects: [alpha] });

    // Higher-priority Beta and unlinked work stay queued; Alpha runs.
    expect(claim('l-1')).toMatchObject({ claimed: true, ticket_id: a.id });
    s.updateTicket({ ...pool, generation: 'l-1' }, { ticket_id: a.id, note: 'built', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'other', ref: 'x' }] });
    expect(claim('l-2')).toEqual({ admitted: false, launch_id: 'l-2', delivery_scope: { roadmap_db: roadmapPath, projects: [alpha] } });

    // Changing Ship Next changes the next selection; the call is the same.
    shipNext(beta);
    expect(claim('l-3')).toMatchObject({ claimed: true, ticket_id: b.id });
    s.updateTicket({ ...pool, generation: 'l-3' }, { ticket_id: b.id, note: 'built', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'other', ref: 'x' }] });

    shipOut(alpha);
    shipOut(beta);
    const late = file({ project: alpha });
    expect(claim('l-4')).toMatchObject({ admitted: false, delivery_scope: { projects: [] } });
    expect(s.getTicket(loose.id).status).toBe('open');
    expect(s.getTicket(late.id).status).toBe('open');
  });

  it('lets a newly linked ticket in on the next ask and keeps human holds and blockers', () => {
    shipNext(alpha);
    s.setDeliveryScope(orch, roadmapPath);
    const research = file({ project: alpha, type: 'research', needs_human: 'Sit with the operator on the findings', priority: 0 });
    const blocker = file({ priority: 3, assignee: 'someone-else' });
    const blocked = file({ project: alpha, priority: 0, deps: [{ to: blocker.id, type: 'blocks' }] });
    const t = file({ priority: 1 });
    expect(claim('n-1')).toMatchObject({ admitted: false });
    s.updateTicket(orch, { ticket_id: t.id, note: 'linked to Alpha', project: alpha });
    expect(claim('n-2')).toMatchObject({ claimed: true, ticket_id: t.id });
    expect(s.getTicket(research.id).status).toBe('open');
    expect(s.getTicket(blocked.id).status).toBe('open');
  });

  it('puts a held claim down at the next launch when its initiative leaves Ship Next, and resumes it on return', () => {
    shipNext(alpha);
    shipNext(beta);
    s.setDeliveryScope(orch, roadmapPath);
    const a = file({ project: alpha, priority: 0 });
    const b = file({ project: beta, priority: 1 });
    expect(claim('r-1')).toMatchObject({ claimed: true, ticket_id: a.id });
    shipOut(alpha);
    // Next launch: the Alpha claim is released (still reserved, work kept)
    // and the worker draws Beta instead of resuming out-of-scope work.
    const next = claim('r-2') as { claimed?: boolean; ticket_id?: string; resumed?: boolean };
    expect(next).toMatchObject({ claimed: true, ticket_id: b.id });
    expect(next.resumed).toBeFalsy();
    const put = s.getTicket(a.id);
    expect(put).toMatchObject({ status: 'open', assignee: 'builder' });
    expect(() => s.updateTicket({ ...pool, generation: 'r-1' }, { ticket_id: a.id, note: 'still here?' })).toThrow(/retired|ended/i);
  });

  it('holds a seat launched without a claim (launch-admit) to the same scope', () => {
    shipNext(alpha);
    s.setDeliveryScope(orch, roadmapPath);
    const inScope = file({ project: alpha, assignee: 'reviewer', priority: 1 });
    const outScope = file({ project: beta, assignee: 'reviewer', priority: 0 });
    expect(s.launchAdmission('product', 'reviewer', 'a-1')).toMatchObject({ admitted: true, ticket_id: inScope.id });
    // A single-seat session claims for itself: out-of-scope is refused.
    expect(() => s.updateTicket(single, { ticket_id: outScope.id, note: 'start', status: 'in_progress' })).toThrow(/delivery_scope_refused/);
    s.updateTicket(single, { ticket_id: inScope.id, note: 'start', status: 'in_progress' });
    // Its project leaves Ship Next: the next launch puts the claim down.
    shipOut(alpha);
    expect(s.launchAdmission('product', 'reviewer', 'a-2')).toMatchObject({ admitted: false, released: [inScope.id] });
    expect(s.getTicket(inScope.id)).toMatchObject({ status: 'open', assignee: 'reviewer' });
  });

  it('wakes an idle seat when its project enters Ship Next, with no Work write (H-2102)', async () => {
    shipNext(alpha);
    s.setDeliveryScope(orch, roadmapPath);
    const a = file({ project: alpha });
    const b = file({ project: beta });
    const idle = s.wakeCheck(0, 'product', 'builder');
    expect(idle.ready_ids).toEqual([a.id]);
    // The seat worked what it had and went idle at this cursor.
    const cursor = s.wakeCheck(idle.max_seq, 'product', 'builder');
    expect(cursor.newly_ready_ids).toEqual([]);

    await new Promise((r) => setTimeout(r, 5));
    shipNext(beta);
    const after = s.wakeCheck(cursor.max_seq, 'product', 'builder');
    expect(after.max_seq).toBe(cursor.max_seq);
    expect(after.ready_ids).toEqual([a.id, b.id]);
    // Only the ticket that came into scope wakes it, not the one already there.
    expect(after.newly_ready_ids).toEqual([b.id]);

    // Once the seat writes past the change, the entry is old news.
    s.updateTicket(pool, { ticket_id: a.id, note: 'looked at it' });
    expect(s.wakeCheck(s.maxSeq(), 'product', 'builder').newly_ready_ids).toEqual([]);

    // Leaving Ship Next stays H-2070's: no wake, the ticket just drops out.
    await new Promise((r) => setTimeout(r, 5));
    const before = s.maxSeq();
    shipOut(beta);
    const out = s.wakeCheck(before, 'product', 'builder');
    expect(out.ready_ids).toEqual([a.id]);
    expect(out.newly_ready_ids).toEqual([]);
  });

  it('wakes an idle seat when a reserved ticket is tagged into a Ship Next project (H-2124)', () => {
    shipNext(alpha);
    s.setDeliveryScope(orch, roadmapPath);
    // Rev's intake assignment arrived untagged: reserved, P0, and out of scope.
    const t = file();
    const idle = s.wakeCheck(s.maxSeq(), 'product', 'builder');
    expect(idle.ready_ids).toEqual([]);

    s.updateTicket(orch, { ticket_id: t.id, note: 'placed under the entry item', project: alpha });
    const after = s.wakeCheck(idle.max_seq, 'product', 'builder');
    expect(after.ready_ids).toEqual([t.id]);
    expect(after.newly_ready_ids).toEqual([t.id]);
  });

  it('gives no Ship Next edge when the roadmap cannot be read', () => {
    shipNext(alpha);
    s.setDeliveryScope(orch, roadmapPath);
    file({ project: alpha });
    const seq = s.maxSeq();
    rmSync(roadmapPath);
    const w = s.wakeCheck(seq, 'product', 'builder');
    expect(w.ready_ids).toEqual([]);
    expect(w.newly_ready_ids).toEqual([]);
  });

  it('scopes the wake, the ready list and in-progress filings for supervised workers only', async () => {
    shipNext(alpha);
    s.setDeliveryScope(orch, roadmapPath);
    const a = file({ project: alpha });
    const loose = file();
    const w = s.wakeCheck(0, 'product', 'builder');
    expect(w.ready_ids).toEqual([a.id]);
    expect(w.delivery_scope).toEqual({ roadmap_db: roadmapPath, projects: [alpha] });
    // A store-wide loop still sees the whole queue to coordinate it.
    expect(s.wakeCheck(0).delivery_scope).toBeUndefined();
    expect(() => s.createTicket(pool, { title: 'New', body: 'Goal: x. State: y.', workstream: 'product', type: 'build', status: 'in_progress' }))
      .toThrow(/delivery_scope_refused/);
    s.createTicket(pool, { title: 'New', body: 'Goal: x. State: y.', workstream: 'product', type: 'build', status: 'in_progress', project: alpha });

    // Attended sessions and humans keep explicit work possible.
    s.updateTicket(attended, { ticket_id: loose.id, note: 'the operator asked for this in the sitting', status: 'in_progress' });
    expect(s.getTicket(loose.id).status).toBe('in_progress');

    const [ct, st] = InMemoryTransport.createLinkedPair();
    await buildServer(s, pool).connect(st);
    const client = new Client({ name: 't', version: '1' });
    await client.connect(ct);
    const res = await client.callTool({ name: 'helmo_list_tickets', arguments: { ready: true } });
    const body = JSON.parse((res.content as { text: string }[])[0]!.text).result;
    expect(res.isError, (res.content as { text: string }[])[0]!.text).toBeFalsy();
    expect(body.tickets.map((t: { id: string }) => t.id)).toEqual([a.id]);
    expect(body.delivery_scope.ship_next).toEqual([alpha]);
  });

  it('fails closed when the roadmap cannot be read, and only an attended actor can lift the bound', () => {
    shipNext(alpha);
    s.setDeliveryScope(orch, roadmapPath);
    file({ project: alpha });
    roadmap.close();
    writeFileSync(roadmapPath, 'not a database');
    const r = claim('f-1');
    expect(r).toMatchObject({ admitted: false, delivery_scope: { projects: [] } });
    expect((r as { delivery_scope: { error?: string } }).delivery_scope.error).toBeTruthy();
    expect(() => s.setDeliveryScope(orch, join(dir, 'missing.db'))).toThrow();
    expect(() => s.setDeliveryScope(pool, null)).toThrow(/delivery_scope_refused/);
    expect(s.setDeliveryScope(operator, null)).toBeNull();
    expect(claim('f-2')).toMatchObject({ claimed: true });
  });

  it('lets a loop bound an unbounded store but never repoint the bound, and gates a takeover like a claim (review H-2070)', () => {
    shipNext(alpha);
    const other = join(dir, 'other.db');
    new RoadmapStore(other).close();
    expect(s.setDeliveryScope(pool, roadmapPath)).toMatchObject({ projects: [alpha] });
    expect(s.setDeliveryScope(pool, roadmapPath)).toMatchObject({ projects: [alpha] });
    expect(() => s.setDeliveryScope(pool, other)).toThrow(/delivery_scope_refused.*repoint/);
    expect(s.setDeliveryScope(attended, other)).toMatchObject({ projects: [] });
    s.setDeliveryScope(operator, roadmapPath);

    // Out-of-scope work someone else holds cannot be taken over by a loop.
    const held = file({ project: beta, assignee: 'reviewer' });
    s.updateTicket({ ...attended, name: 'reviewer' }, { ticket_id: held.id, note: 'start', status: 'in_progress' });
    expect(() => s.updateTicket(pool, { ticket_id: held.id, note: 'taking over', status: 'in_progress', takeover: true })).toThrow(/delivery_scope_refused/);
  });

  it('leaves a non-loop supervised claim alone at launch-admit', () => {
    shipNext(alpha);
    s.setDeliveryScope(orch, roadmapPath);
    const meeting: Actor = { ...single, session: 'meeting:m-1' };
    const t = file({ project: beta, assignee: 'reviewer' });
    s.setDeliveryScope(operator, null);
    s.updateTicket(meeting, { ticket_id: t.id, note: 'start', status: 'in_progress' });
    s.setDeliveryScope(operator, roadmapPath);
    expect(s.launchAdmission('product', 'reviewer', 'm-1')).not.toHaveProperty('released');
    expect(s.getTicket(t.id).status).toBe('in_progress');
  });

  it('gives recurring instances their template\'s project, so scheduled work under Ship Next runs', () => {
    shipNext(alpha);
    s.setDeliveryScope(orch, roadmapPath);
    const tpl = s.createTicket(orch, { title: 'Weekly check', body: 'Goal: check. State: standing.', workstream: 'product', type: 'ops', assignee: 'builder', project: alpha, schedule: 'every 1d' });
    const spawned = s.materializeDue(new Date(Date.now() + 2 * 86_400_000));
    expect(spawned.length).toBeGreaterThan(0);
    expect(s.getTicket(spawned[0]!).project).toBe(alpha);
    expect(claim('s-1')).toMatchObject({ claimed: true });
    expect(tpl.status).toBe('open');
  });

  it('gives support work the project of the in-flight ticket it serves, never overriding one already set', () => {
    shipNext(alpha);
    s.setDeliveryScope(orch, roadmapPath);
    const inflight = file({ project: alpha, assignee: 'someone-else' });

    // A subtask filed with a parent link inherits at the door.
    const sub = file({ deps: [{ to: inflight.id, type: 'parent' }] });
    expect(s.getTicket(sub.id).project).toBe(alpha);
    // A ticket in-flight work comes to wait on inherits when the link lands.
    const unblock = file();
    s.linkTickets(orch, inflight.id, unblock.id, 'blocks', 'add');
    expect(s.getTicket(unblock.id).project).toBe(alpha);
    expect(s.getEvents(unblock.id).at(-1)).toMatchObject({ event_type: 'updated', payload: { diffs: { project: { from: null, to: alpha } } } });
    // A later parent link inherits too.
    const later = file();
    s.linkTickets(orch, later.id, inflight.id, 'parent', 'add');
    expect(s.getTicket(later.id).project).toBe(alpha);

    // Support work under Ship Next is runnable; lineage-only and related
    // work, and work with its own project, keep their own standing.
    const found = file({ deps: [{ to: inflight.id, type: 'discovered_from' }] });
    const related = file();
    s.linkTickets(orch, related.id, inflight.id, 'relates', 'add');
    const own = file({ project: beta });
    s.linkTickets(orch, inflight.id, own.id, 'blocks', 'add');
    const explicit = file({ project: beta, deps: [{ to: inflight.id, type: 'parent' }] });
    expect([found, related].map((t) => s.getTicket(t.id).project)).toEqual([null, null]);
    expect([own, explicit].map((t) => s.getTicket(t.id).project)).toEqual([beta, beta]);

    const ready = [...s.wakeCheck(0, 'product', 'builder').ready_ids].sort();
    expect(ready).toEqual([sub.id, unblock.id, later.id].sort());

    // Derived state is still the event log's.
    const before = [sub, unblock, later].map((t) => s.getTicket(t.id).project);
    s.rebuild();
    expect([sub, unblock, later].map((t) => s.getTicket(t.id).project)).toEqual(before);
  });

  it('reads the roadmap\'s whole work phase: Planned and Active are in, Paused is out (R-46 statuses)', () => {
    shipNext(alpha);
    s.setDeliveryScope(orch, roadmapPath);
    expect(roadmap.getProject(alpha).status).toBe('Planned');
    const a = file({ project: alpha });
    expect(s.deliveryScope()?.projects).toEqual([alpha]);
    roadmap.updateProject(mason, { project_id: alpha, note: 'work underway', status: 'Active' });
    expect(s.deliveryScope()?.projects).toEqual([alpha]);
    expect(s.wakeCheck(0, 'product', 'builder').ready_ids).toEqual([a.id]);
    roadmap.updateProject(mason, { project_id: alpha, note: 'on hold', status: 'Paused' });
    expect(s.deliveryScope()?.projects).toEqual([]);
    expect(s.wakeCheck(0, 'product', 'builder').ready_ids).toEqual([]);
  });

  it('does not wake a seat for a held claim outside Ship Next', async () => {
    shipNext(alpha);
    shipNext(beta);
    s.setDeliveryScope(orch, roadmapPath);
    const blocker = file({ assignee: 'someone-else' });
    const a = file({ project: alpha, priority: 0 });
    expect(claim('h-1')).toMatchObject({ claimed: true, ticket_id: a.id });
    s.linkTickets(orch, a.id, blocker.id, 'blocks', 'add');
    const cursor = s.maxSeq();
    // The blocker closes: the held claim's gate opens, which wakes its seat
    // only while its project is in Ship Next.
    roadmap.updateProject(mason, { project_id: alpha, note: 'on hold', status: 'Paused', unpark_condition: 'resumed' });
    s.updateTicket(orch, { ticket_id: blocker.id, note: 'no longer needed', status: 'cancelled' });
    expect(s.wakeCheck(cursor, 'product', 'builder').newly_ready_ids).toEqual([]);
    // Resuming the delivery is an entry into Ship Next, so it wakes the seat.
    await new Promise((r) => setTimeout(r, 5));
    roadmap.updateProject(mason, { project_id: alpha, note: 'resumed', status: 'Active' });
    expect(s.wakeCheck(s.maxSeq(), 'product', 'builder').newly_ready_ids).toEqual([a.id]);
  });

  it('leaves a store that names no roadmap exactly as before', () => {
    const loose = file();
    expect(s.deliveryScope()).toBeNull();
    expect(claim('o-1')).toMatchObject({ claimed: true, ticket_id: loose.id });
  });

  it('is set and read through the CLI', () => {
    shipNext(alpha);
    const db = join(dir, 'helmo.db');
    new Store(db).close();
    const run = (...args: string[]) => spawnSync(process.execPath, [...CLI_ENTRY, ...args], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, HELMO_DB: db, HELMO_ACTOR: JSON.stringify(operator) }, encoding: 'utf8',
    });
    const set = run('delivery-scope', '--roadmap-db', roadmapPath);
    expect(set.status, set.stderr).toBe(0);
    expect(JSON.parse(set.stdout).delivery_scope).toEqual({ roadmap_db: roadmapPath, projects: [alpha] });
    expect(JSON.parse(run('delivery-scope').stdout).delivery_scope.projects).toEqual([alpha]);
    expect(JSON.parse(run('delivery-scope', '--off').stdout).delivery_scope).toBeNull();
  });
});

it('recovers a lost dispatch receipt and wakes only the assigned lead after dispatch', () => {
  const runtime: Actor = { name: 'runtime-watch', kind: 'orchestrator', model: 'none', version: 'test' };
  s.setDeliveryScope(operator, roadmapPath);
  roadmap.setShipNext(operator, { project_id: alpha, decided_by: 'operator', reason: 'Queue it', lane: 'build' });
  const before = s.maxSeq();
  const compose = (project: string, go: number) => s.composeReadyProject(runtime, {
    project, go, lane: 'build', worker: 'rev:builder', seat: 'builder', workstream: 'product',
    lead: 'reviewer', leadStream: 'product',
  });
  let filed: string | null = null;
  expect(() => roadmap.dispatchReady('build', 'reviewer', null, (project, go) => {
    filed = compose(project, go);
    throw new Error('Lost the receipt before committing Roadmap.');
  })).toThrow(/Lost the receipt/);
  expect(filed).toBeTruthy();
  expect(roadmap.getProject(alpha).status).toBe('Ready');
  expect(s.wakeCheck(before).roadmap_dispatch_to).toBeUndefined();
  expect(roadmap.dispatchReady('build', 'reviewer', null, compose)).toEqual({ project: alpha, ticket: filed });
  expect(s.listTickets({ assignee: 'reviewer' }).map((t) => t.id)).toEqual([filed]);
  expect(s.wakeCheck(before).roadmap_dispatch_to).toEqual(['reviewer']);
  expect(s.wakeCheck(s.maxSeq()).roadmap_dispatch_to).toBeUndefined();
});
