import { legacyHoldUpdate } from '../../../scripts/test-legacy-hold.mjs';
import { describe, it, expect, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { Store } from '../src/store.js';
import { buildServer } from '../src/tools.js';
import { Actor, writingActor } from '../src/types.js';
import { CLI_ENTRY } from './support/cli.js';

// The seat stamp (H-687). Rev stamps a loop server's HELMO_ACTOR with the seat
// id; the agent inside cannot know it, but the tool guidance asks it to send a
// full explicit actor on every write. Before the fix that override replaced the
// env actor whole, so the stamp vanished — and rev's same-seat guard (H-558)
// read the loop's own finished claim as a foreign live session and stood the
// seat down for the full 24h staleness window.
const seat: Actor = { name: 'builder-loop', kind: 'agent', model: 'gpt-5.6-luna', version: '0.1', session: 'rev:builder-loop' };
const stated: Actor = { name: 'builder-loop', kind: 'agent', model: 'claude-opus-5', version: 'claude-code-2.1.221' };
const orch: Actor = { name: 'helmo-orchestrator', kind: 'orchestrator', model: 'claude-fable-5', version: '0.1' };

function ticketToClaim(s: Store): string {
  const t = s.createTicket(orch, {
    title: 'Build the importer',
    body: 'Goal: import CSVs from ./data. Current state: not started.',
    workstream: 'helmo-dev',
    type: 'build',
    assignee: 'builder-loop',
  });
  return t.id;
}

describe('writingActor', () => {
  it('takes identity from the caller and the session stamp from the environment', () => {
    expect(writingActor(stated, seat)).toEqual({ ...stated, session: 'rev:builder-loop' });
  });
  it('refuses a caller session that conflicts with the environment', () => {
    const own = { ...stated, session: 'desk-summon' };
    expect(() => writingActor(own, seat)).toThrow(/session_identity_conflict/);
    expect(() => writingActor(own, stated)).toThrow(/session_identity_conflict/);
    expect(() => writingActor(own, null)).toThrow(/session_identity_conflict/);
    expect(writingActor({ ...stated, session: seat.session }, seat)).toEqual({ ...stated, session: seat.session });
  });
  it('adds nothing when the environment carries no stamp', () => {
    expect(writingActor(stated, { name: 'placeholder', kind: 'agent' })).toEqual(stated);
  });
  it('falls back to the environment actor whole when the caller states none', () => {
    expect(writingActor(undefined, seat)).toEqual(seat);
  });
  it('does not invent an identity when there is neither', () => {
    expect(writingActor(undefined, null)).toEqual({});
  });
});

describe('the seat stamp survives an explicit actor (H-687)', () => {
  it('through the MCP tools: the claim event carries the seat, not null', async () => {
    const store = new Store(':memory:');
    const id = ticketToClaim(store);

    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = buildServer(store, seat);
    const client = new Client({ name: 'test-agent', version: '0' });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

    await client.callTool({
      name: 'helmo_update_ticket',
      arguments: { ticket_id: id, note: 'claiming to build it', status: 'in_progress', actor: stated },
    });
    await client.close();

    const [hold] = store.seatHolds('builder-loop');
    expect(hold?.claim_actor?.session).toBe('rev:builder-loop');
    // and the identity the agent stated is what got recorded, not the env's
    expect(hold?.claim_actor?.model).toBe('claude-opus-5');
    store.close();
  });

  it('through the CLI: --actor over a stamped environment keeps the stamp', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helmo-seat-'));
    const dbPath = join(dir, 'helmo.db');
    const store = new Store(dbPath);
    const id = ticketToClaim(store);
    store.close();

    const r = spawnSync(
      process.execPath,
      [...CLI_ENTRY, 'update', '--ticket', id, '--note', 'claiming to build it', '--status', 'in_progress', '--actor', JSON.stringify(stated)],
      { cwd: new URL('..', import.meta.url).pathname, env: { ...process.env, HELMO_DB: dbPath, HELMO_ACTOR: JSON.stringify(seat) }, encoding: 'utf8' },
    );
    expect(r.status, r.stderr).toBe(0);

    const reopened = new Store(dbPath);
    expect(reopened.seatHolds('builder-loop')[0]?.claim_actor?.session).toBe('rev:builder-loop');
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('hygiene through the MCP surface (H-758)', () => {
  it('lists findings and records a terminal-ticket disposition with the caller identity', async () => {
    const store = new Store(':memory:');
    const ticket = store.createTicket(orch, {
      title: 'Conversational deliverable', body: 'The answer was given live.', workstream: 'helmo-dev', type: 'writing',
    });
    store.updateTicket(orch, { ticket_id: ticket.id, note: 'finished in the meeting', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' } });

    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = buildServer(store, seat);
    const client = new Client({ name: 'test-agent', version: '0' });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

    const scan = await client.callTool({ name: 'helmo_hygiene', arguments: {} });
    expect(JSON.stringify(scan)).toContain('done_without_evidence');
    const disposed = await client.callTool({
      name: 'helmo_dispose_hygiene_finding',
      arguments: { check: 'done_without_evidence', ticket_id: ticket.id, reason: 'accepted live', actor: stated },
    });
    expect(JSON.stringify(disposed)).toContain(`done_without_evidence on ${ticket.id}`);
    expect(store.hygiene()).toEqual([]);
    expect(store.getEvents(ticket.id).at(-1)?.actor).toEqual({ ...stated, session: 'rev:builder-loop' });

    await client.close();
    store.close();
  });
});

// A supervised parallel worker's environment binds role, worker and launch
// generation (H-574). Its siblings share the role name, so a caller must not
// be able to restate its session or generation to write as a sibling.
describe('a supervised worker cannot shed or borrow its binding (H-574)', () => {
  const boundA: Actor = { ...seat, session: 'rev:builder-a', generation: 'launch-a' };
  const boundB: Actor = { ...seat, session: 'rev:builder-b', generation: 'launch-b' };

  it('refuses conflicting identity fields and inherits omitted ones', () => {
    expect(() => writingActor({ ...stated, session: 'rev:builder-a' }, boundB)).toThrow(/supervised_identity_conflict/);
    expect(() => writingActor({ ...stated, session: 'rev:builder-b', generation: 'launch-a' }, boundB)).toThrow(/supervised_identity_conflict/);
    expect(() => writingActor({ ...stated, name: 'reviewer-loop' }, boundB)).toThrow(/supervised_identity_conflict/);
    expect(writingActor(stated, boundB)).toEqual({ ...boundB, model: stated.model, version: stated.version });
    expect(writingActor(undefined, boundB)).toEqual(boundB);
  });

  it('refuses a generation stated outside a supervised environment', () => {
    expect(() => writingActor({ ...stated, generation: 'launch-a' }, seat)).toThrow(/generation is bound/);
  });

  it('through the MCP tools: B cannot close, complete or impersonate A, and A can', async () => {
    const store = new Store(':memory:');
    const id = ticketToClaim(store);
    store.launchClaim({ ...boundA, generation: undefined }, 'helmo-dev', 'builder-loop', 'launch-a');
    const connect = async (env: Actor) => {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'test-agent', version: '0' });
      await Promise.all([buildServer(store, env).connect(serverSide), client.connect(clientSide)]);
      return client;
    };
    const b = await connect(boundB);
    const before = store.getEvents(id).length;
    const attempts: [string, Record<string, unknown>][] = [
      ['helmo_update_ticket', { ticket_id: id, note: 'closing', status: 'done' }],
      ['helmo_update_ticket', { ticket_id: id, note: 'closing', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, actor: stated }],
      ['helmo_update_ticket', { ticket_id: id, note: 'closing', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, actor: { ...stated, session: 'rev:builder-a' } }],
      ['helmo_update_ticket', { ticket_id: id, note: 'closing', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, actor: { ...stated, session: 'rev:builder-a', generation: 'launch-a' } }],
      ['helmo_update_ticket', { ticket_id: id, note: 'passing it on', handoff_to: 'reviewer-loop' }],
      ['helmo_record_product_completion', { ticket_id: id, note: 'ready', artifacts: [{ ref: `helmo@${'a'.repeat(40)}`, author: 'builder-loop' }] }],
    ];
    for (const [name, args] of attempts) {
      const r = await b.callTool({ name, arguments: args });
      expect(r.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(JSON.stringify(r)).toMatch(/execution_claim_held|supervised_identity_conflict/);
    }
    expect(store.getEvents(id)).toHaveLength(before);
    expect(store.getTicket(id).status).toBe('in_progress');

    const a = await connect(boundA);
    const done = await a.callTool({ name: 'helmo_update_ticket', arguments: { ticket_id: id, note: 'built', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'other', ref: 'x' }], actor: stated } });
    expect(done.isError).toBeFalsy();
    expect(store.getEvents(id).at(-1)?.actor).toEqual({ ...boundA, model: stated.model, version: stated.version });
    const late = await a.callTool({ name: 'helmo_update_ticket', arguments: { ticket_id: id, note: 'one more thing' } });
    expect(JSON.stringify(late)).toMatch(/stale_generation/);
    await a.close(); await b.close();
    store.close();
  });

  // H-667: the claim check guarded only tickets someone already held, so a
  // bound session could take a still-open ticket outside its allowlist.
  it('through the MCP tools: a launch stays on the one ticket it claimed', async () => {
    const store = new Store(':memory:');
    const [own, open, sibling] = [ticketToClaim(store), ticketToClaim(store), ticketToClaim(store)];
    store.launchClaim({ ...boundA, generation: undefined }, 'helmo-dev', 'builder-loop', 'launch-a', undefined, [own]);
    store.launchClaim({ ...boundB, generation: undefined }, 'helmo-dev', 'builder-loop', 'launch-b', undefined, [sibling]);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const a = new Client({ name: 'test-agent', version: '0' });
    await Promise.all([buildServer(store, boundA).connect(serverSide), a.connect(clientSide)]);
    const call = (name: string, args: Record<string, unknown>) => a.callTool({ name, arguments: args });

    expect((await call('helmo_update_ticket', { ticket_id: own, note: 'progress', body_append: 'Halfway.' })).isError).toBeFalsy();
    const openBefore = store.getEvents(open).length;
    const refusals: [string, Record<string, unknown>, RegExp][] = [
      ['helmo_update_ticket', { ticket_id: open, note: 'taking it', status: 'in_progress' }, /launch_assignment_conflict/],
      ['helmo_update_ticket', { ticket_id: open, note: 'taking it', status: 'in_progress', actor: stated }, /launch_assignment_conflict/],
      ['helmo_update_ticket', { ticket_id: open, note: 'editing', priority: 0 }, /launch_assignment_conflict/],
      ['helmo_update_ticket', { ticket_id: open, note: 'passing it on', handoff_to: 'reviewer-loop' }, /launch_assignment_conflict/],
      ['helmo_record_product_completion', { ticket_id: open, note: 'ready', artifacts: [{ ref: `helmo@${'a'.repeat(40)}`, author: 'builder-loop' }] }, /launch_assignment_conflict/],
      ['helmo_update_ticket', { ticket_id: sibling, note: 'closing', status: 'done' }, /execution_claim_held/],
    ];
    for (const [name, args, refusal] of refusals) {
      const r = await call(name, args);
      expect(r.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(JSON.stringify(r)).toMatch(refusal);
    }
    expect(store.getEvents(open)).toHaveLength(openBefore);
    expect(store.getTicket(open).status).toBe('open');
    expect(store.getTicket(sibling).status).toBe('in_progress');

    const started = await call('helmo_create_ticket', { title: 'Side work', body: 'Found while building.', workstream: 'helmo-dev', type: 'build', status: 'in_progress' });
    expect(JSON.stringify(started)).toMatch(/launch_assignment_conflict/);
    expect(store.listTickets({ status: 'in_progress' }).map((t) => t.id).sort()).toEqual([own, sibling].sort());
    // Coordination stays open: a note elsewhere, and an open child for the pool.
    expect((await call('helmo_update_ticket', { ticket_id: open, note: 'A saw this needs the schema first' })).isError).toBeFalsy();
    const child = await call('helmo_create_ticket', { title: 'Side work', body: 'Found while building.', workstream: 'helmo-dev', type: 'build' });
    expect(child.isError).toBeFalsy();

    // GP H-2642: the assignment may require changing a related record,
    // such as releasing a hold whose capability this launch just proved.
    // A link permits record maintenance, never a second execution claim.
    store.linkTickets(orch, own, open, 'relates', 'add');
    store.linkTickets(orch, sibling, own, 'relates', 'add');
    legacyHoldUpdate(store, orch, { ticket_id: open, capacity_hold: { reason: 'Missing capability', provenance: 'fixture', reconsider_when: 'Capability proved' }, note: 'Hold pending proof.' });
    const related = await call('helmo_update_ticket', { ticket_id: open, note: 'Capability proved in this assignment.', capacity_hold: null, body_append: '\nProof recorded.', evidence: [{ kind: 'other', ref: 'fixture-proof', role: 'supporting' }] });
    expect(related.isError).toBeFalsy();
    expect(store.getTicket(open)).toMatchObject({ status: 'open', capacity_hold: null });
    expect(store.getTicket(open).body).toContain('Proof recorded.');
    for (const args of [
      { status: 'in_progress' }, { status: 'done' }, { status: 'cancelled' },
      { handoff_to: 'reviewer-loop' }, { takeover: true },
    ]) {
      const denied = await call('helmo_update_ticket', { ticket_id: open, note: 'Cannot take over related work.', ...args });
      expect(JSON.stringify(denied)).toMatch(/launch_assignment_conflict/);
    }
    const held = await call('helmo_update_ticket', { ticket_id: sibling, note: 'Linked still belongs to its worker.', capacity_hold: null });
    expect(JSON.stringify(held)).toMatch(/execution_claim_held/);
    // Reverse links and terminal evidence updates work too.
    const finished = ticketToClaim(store);
    store.updateTicket(orch, { ticket_id: finished, status: 'done', note: 'Earlier work.', completion_account: { category: 'maintenance', summary: 'Earlier work.' } });
    store.linkTickets(orch, finished, own, 'discovered_from', 'add');
    expect((await call('helmo_update_ticket', { ticket_id: finished, note: 'Add related proof.', evidence: [{ kind: 'other', ref: 'fixture-proof' }], completion_account: { category: 'maintenance', summary: 'Corrected outcome of earlier work.' } })).isError).toBeFalsy();

    // Model a claim arriving between the initial record read and the write
    // transaction. The linked-record exception must use locked live state.
    const raced = ticketToClaim(store);
    store.linkTickets(orch, own, raced, 'relates', 'add');
    const getTicket = store.getTicket.bind(store);
    const read = vi.spyOn(store, 'getTicket').mockImplementationOnce(id => {
      const before = getTicket(id);
      store.updateTicket(orch, { ticket_id: raced, status: 'in_progress', takeover: true, note: 'Another owner claimed meanwhile.' });
      return before;
    });
    try {
      expect(() => store.updateTicket(boundA, { ticket_id: raced, body_append: 'Must not land.', note: 'Stale related edit.' })).toThrow(/launch_assignment_conflict/);
    } finally { read.mockRestore(); }
    expect(store.getTicket(raced)).toMatchObject({ status: 'in_progress', assignee: orch.name });
    expect(store.getTicket(raced).body).not.toContain('Must not land.');

    // Ending and resuming keeps the fence: the successor is bound to the same
    // ticket, and the old generation cannot write at all.
    store.launchClaim({ ...boundA, generation: undefined }, 'helmo-dev', 'builder-loop', 'launch-a2', undefined, [own]);
    const old = await call('helmo_update_ticket', { ticket_id: own, note: 'late', body_append: 'Late.' });
    expect(JSON.stringify(old)).toMatch(/stale_generation/);
    expect(JSON.stringify(await call('helmo_update_ticket', { ticket_id: open, note: 'Late related update.', capacity_hold: null }))).toMatch(/stale_generation/);
    const resumed: Actor = { ...boundA, generation: 'launch-a2' };
    expect(store.updateTicket(resumed, { ticket_id: open, note: 'Continue related record maintenance.', body_append: '\nResumed proof.' }).ticket.body).toContain('Resumed proof.');
    expect(() => store.updateTicket(resumed, { ticket_id: open, note: 'taking it', status: 'in_progress' })).toThrow(/launch_assignment_conflict/);
    expect(store.updateTicket(resumed, { ticket_id: own, note: 'built', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'other', ref: 'x' }] }).ticket.status).toBe('done');
    await a.close();
    store.close();
  });

  it('through the CLI: a bound environment refuses a borrowed session', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helmo-bound-'));
    const dbPath = join(dir, 'helmo.db');
    const store = new Store(dbPath);
    const id = ticketToClaim(store);
    store.launchClaim({ ...boundA, generation: undefined }, 'helmo-dev', 'builder-loop', 'launch-a');
    store.close();
    const cli = (env: Actor, ...extra: string[]) => spawnSync(
      process.execPath,
      [...CLI_ENTRY, 'update', '--ticket', id, '--note', 'closing', '--status', 'done', '--completion-category', 'maintenance', '--completion-summary', 'Closed by a test fixture.', ...extra],
      { cwd: new URL('..', import.meta.url).pathname, env: { ...process.env, HELMO_DB: dbPath, HELMO_ACTOR: JSON.stringify(env) }, encoding: 'utf8' },
    );
    const spoof = cli(boundB, '--actor', JSON.stringify({ ...stated, session: 'rev:builder-a', generation: 'launch-a' }));
    expect(spoof.status).toBe(1);
    expect(spoof.stderr).toMatch(/supervised_identity_conflict/);
    const sibling = cli(boundB);
    expect(sibling.status).toBe(1);
    expect(sibling.stderr).toMatch(/execution_claim_held/);
    const owner = cli(boundA);
    expect(owner.status, owner.stderr).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  });
});
