import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ANSWER_HEADER } from '../src/answer.js';
import { seenRequest } from '../src/seen.js';
import { Store } from '../src/store.js';
import { buildServer } from '../src/tools.js';
import { Actor } from '../src/types.js';
import { NOTICE_PER_LAUNCH } from '../src/notices.js';

// Operator notices (R-71, H-2526): a fact for Arthur, pinned to a ticket,
// visible until he says he has seen it, and touching nothing else.
const orch: Actor = { name: 'prime', kind: 'orchestrator', model: 'gpt-6', version: '0.1' };
const seat: Actor = { name: 'builder', kind: 'agent', model: 'claude-opus-5-5', version: '0.1' };
const loop: Actor = { ...seat, session: 'rev:builder', generation: 'launch-1' };
const desk: Actor = { ...seat, session: 'desk:builder' };
const arthur: Actor = { name: 'arthur', kind: 'human' };
const relay = { acknowledged_by: 'arthur', where: 'attended Prime chat 2026-11-05' };

function seeded(path = ':memory:') {
  const store = new Store(path);
  const t = store.createTicket(orch, { title: 'Move the DNS', body: 'Goal: move DNS.', workstream: 'gp', type: 'ops', assignee: 'builder' });
  return { store, id: t.id };
}

const snapshot = (store: Store, id: string) => ({
  ticket: store.getTicket(id),
  events: store.db.prepare('SELECT COUNT(*) AS c FROM events').get(),
  wake: store.wakeCheck(0, 'gp', 'builder'),
  ready: store.listTickets({ ready: true, assignee: 'builder' }),
});

describe('raising and acknowledging a notice', () => {
  it('changes no claim, readiness, wake cursor or ticket state either way', () => {
    const { store, id } = seeded();
    store.updateTicket(seat, { ticket_id: id, status: 'in_progress', note: 'claimed' });
    const before = snapshot(store, id);
    const raised = store.raiseNotice(loop, { ticket_id: id, text: 'The old DNS host bills again on the 30th.' });
    expect(snapshot(store, id)).toEqual(before);
    store.acknowledgeNotice(arthur, { notice_id: raised.notice.id });
    expect(snapshot(store, id)).toEqual(before);
  });

  it('stays visible after the ticket closes, and through acknowledgment keeps its history', () => {
    const { store, id } = seeded();
    const { notice } = store.raiseNotice(loop, { ticket_id: id, text: 'The registrar changed its renewal price.' });
    store.updateTicket(seat, { ticket_id: id, status: 'in_progress', note: 'claimed' });
    store.updateTicket(seat, {
      ticket_id: id, status: 'done', note: 'moved', evidence: [{ kind: 'url', ref: 'https://example.test', role: 'result' }],
      completion_account: { category: 'operations', summary: 'DNS moved.' },
    });
    const open = store.operatorNotices();
    expect(open.counts).toEqual({ open: 1, total: 1 });
    expect(open.notices[0]).toMatchObject({ id: notice.id, ticket_id: id, acknowledged: null, ticket: { status: 'done', title: 'Move the DNS' } });
    expect(open.notices[0]!.raised_by).toMatchObject({ name: 'builder', kind: 'agent', session: 'rev:builder' });
    expect(open.notices[0]!.launch).toEqual({ state: 'known', value: 'launch-1', source: 'server_bound' });

    const acked = store.acknowledgeNotice(arthur, { notice_id: notice.id });
    expect(acked.notice.acknowledged).toMatchObject({ acknowledged_by: 'arthur', relay: null, relayed_by_agent: false });
    expect(store.operatorNotices().counts).toEqual({ open: 0, total: 1 });
    expect(store.operatorNotices().notices).toEqual([]);
    expect(store.operatorNotices({ all: true }).notices[0]).toMatchObject({ id: notice.id, acknowledged: { acknowledged_by: 'arthur' } });
    expect(store.operatorNotices({ ticket_id: id, all: true }).notices).toHaveLength(1);
  });

  it('replays a retried raise and a repeated acknowledgment instead of writing twice', () => {
    const { store, id } = seeded();
    const a = store.raiseNotice(loop, { ticket_id: id, text: 'Same words.' });
    expect(store.raiseNotice(loop, { ticket_id: id, text: 'Same words.' })).toMatchObject({ replayed: true, notice: { id: a.notice.id } });
    const k = store.raiseNotice(seat, { ticket_id: id, text: 'Keyed.', idempotency_key: 'k1' });
    expect(store.raiseNotice(seat, { ticket_id: id, text: 'Keyed.', idempotency_key: 'k1' })).toMatchObject({ replayed: true, notice: { id: k.notice.id } });
    expect(() => store.raiseNotice(seat, { ticket_id: id, text: 'Different.', idempotency_key: 'k1' })).toThrow(/notice_conflict/);
    const first = store.acknowledgeNotice(arthur, { notice_id: a.notice.id });
    const again = store.acknowledgeNotice({ name: 'someone-else', kind: 'human' }, { notice_id: a.notice.id });
    expect(again).toMatchObject({ replayed: true, notice: { acknowledged: { acknowledged_by: 'arthur', at: first.notice.acknowledged!.at } } });
    expect(store.operatorNotices({ all: true }).counts.total).toBe(2);
  });

  it('refuses clearing by a Rev loop or an agent on its own account, and writes nothing', () => {
    const { store, id } = seeded();
    const { notice } = store.raiseNotice(seat, { ticket_id: id, text: 'Heads up.' });
    expect(() => store.acknowledgeNotice(loop, { notice_id: notice.id })).toThrow(/notice_ack_refused: an unattended Rev loop/);
    // Claiming to be human does not shed the server-bound loop stamp.
    expect(() => store.acknowledgeNotice({ ...loop, kind: 'human' }, { notice_id: notice.id, relay })).toThrow(/notice_ack_refused/);
    expect(() => store.acknowledgeNotice(desk, { notice_id: notice.id })).toThrow(/cannot acknowledge a notice on its own account/);
    expect(() => store.acknowledgeNotice(orch, { notice_id: notice.id, relay: { acknowledged_by: 'arthur', where: ' ' } })).toThrow(/notice_ack_refused/);
    expect(() => store.acknowledgeNotice(arthur, { notice_id: notice.id, relay })).toThrow(/acknowledges as himself/);
    expect(store.operatorNotices().counts.open).toBe(1);
    expect(store.db.prepare('SELECT COUNT(*) AS c FROM operator_notice_acks').get()).toEqual({ c: 0 });
  });

  it('accepts an attended relay that names who saw it and where, and discloses it as a relay', () => {
    const { store, id } = seeded();
    const { notice } = store.raiseNotice(seat, { ticket_id: id, text: 'Heads up.' });
    const r = store.acknowledgeNotice(desk, { notice_id: notice.id, relay });
    expect(r.notice.acknowledged).toMatchObject({
      acknowledged_by: 'arthur', relay, relayed_by_agent: true, actor: { name: 'builder', kind: 'agent', session: 'desk:builder' },
    });
  });

  it('keeps raises and acknowledgments append-only at the table', () => {
    const { store, id } = seeded();
    const { notice } = store.raiseNotice(seat, { ticket_id: id, text: 'Heads up.' });
    store.acknowledgeNotice(arthur, { notice_id: notice.id });
    expect(() => store.db.prepare('DELETE FROM operator_notice_acks').run()).toThrow(/append-only/);
    expect(() => store.db.prepare("UPDATE operator_notices SET text = 'x'").run()).toThrow(/append-only/);
    expect(() => store.db.prepare('DELETE FROM operator_notices').run()).toThrow(/append-only/);
  });

  it('refuses malformed raises and bounds one launch', () => {
    const { store, id } = seeded();
    expect(() => store.raiseNotice(seat, { ticket_id: id, text: ' ' })).toThrow(/text is required/);
    expect(() => store.raiseNotice(seat, { ticket_id: id, text: 'x'.repeat(601) })).toThrow(/limit is 600/);
    expect(() => store.raiseNotice(seat, { ticket_id: 'H-999', text: 'x' })).toThrow();
    expect(() => store.acknowledgeNotice(arthur, { notice_id: 'H-1' })).toThrow(/not a notice id/);
    expect(() => store.acknowledgeNotice(arthur, { notice_id: 'N-42' })).toThrow(/No notice N-42/);
    for (let i = 0; i < NOTICE_PER_LAUNCH; i++) store.raiseNotice(loop, { ticket_id: id, text: `fact ${i}` });
    expect(() => store.raiseNotice(loop, { ticket_id: id, text: 'one more' })).toThrow(/limit for one launch/);
  });

  it('survives closing and reopening the store, and a rebuild from events', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helmo-notices-'));
    try {
      const path = join(dir, 'helmo.db');
      const { store, id } = seeded(path);
      const kept = store.raiseNotice(seat, { ticket_id: id, text: 'Still here after restart.' });
      const seen = store.raiseNotice(seat, { ticket_id: id, text: 'Seen before restart.' });
      store.acknowledgeNotice(arthur, { notice_id: seen.notice.id });
      store.rebuild();
      store.close();
      const reopened = new Store(path);
      expect(reopened.operatorNotices().notices.map((n) => n.id)).toEqual([kept.notice.id]);
      expect(reopened.operatorNotices({ all: true }).counts).toEqual({ open: 1, total: 2 });
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const parse = (res: { content: unknown }) => JSON.parse((res.content as { text: string }[])[0]!.text);

async function connect(store: Store, env: Actor) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-agent', version: '0' });
  await Promise.all([buildServer(store, env).connect(serverSide), client.connect(clientSide)]);
  return client;
}

describe('the notice tools over MCP', () => {
  it('lets a loop raise and read but does not offer it acknowledgment', async () => {
    const { store, id } = seeded();
    const client = await connect(store, loop);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['helmo_raise_notice', 'helmo_notices']));
    expect(names).not.toContain('helmo_acknowledge_notice');
    const raised = parse(await client.callTool({ name: 'helmo_raise_notice', arguments: { ticket_id: id, text: 'The vendor emailed a new contract.' } }));
    expect(raised.result).toMatchObject({ id: 'N-1', replayed: false, acknowledged: null });
    const read = parse(await client.callTool({ name: 'helmo_notices', arguments: {} }));
    expect(read.result.counts).toEqual({ open: 1, total: 1 });
    await client.close();
  });

  it('acknowledges for an attended relay and refuses an unattributed one', async () => {
    const { store, id } = seeded();
    store.raiseNotice(seat, { ticket_id: id, text: 'Heads up.' });
    const client = await connect(store, desk);
    const bare = await client.callTool({ name: 'helmo_acknowledge_notice', arguments: { notice_id: 'N-1' } });
    expect(bare.isError).toBe(true);
    expect(JSON.stringify(bare.content)).toContain('notice_ack_refused');
    const relayed = parse(await client.callTool({ name: 'helmo_acknowledge_notice', arguments: { notice_id: 'N-1', relay } }));
    expect(relayed.result.notice.acknowledged).toMatchObject({ acknowledged_by: 'arthur', relayed_by_agent: true });
    await client.close();
  });
});

describe('POST /seen', () => {
  const ctx = (store: Store) => ({ operator: 'arthur', nonce: 'n0nce', sameOrigin: new Set(['http://127.0.0.1:4420']), store });
  const headers = (over: Record<string, string> = {}) => ({ 'content-type': 'application/json', [ANSWER_HEADER]: 'n0nce', ...over });

  it('records the operator having seen it, as himself from the dashboard, and nothing else', () => {
    const { store, id } = seeded();
    const { notice } = store.raiseNotice(seat, { ticket_id: id, text: 'Heads up.' });
    const before = snapshot(store, id);
    const out = seenRequest(headers(), JSON.stringify({ notice_id: notice.id, seen: true }), ctx(store));
    expect(out).toMatchObject({ code: 200, body: { ok: true, id: notice.id, replayed: false } });
    expect(store.operatorNotice(1)!.acknowledged).toMatchObject({ acknowledged_by: 'arthur', actor: { kind: 'human', session: 'dashboard' }, relayed_by_agent: false });
    expect(snapshot(store, id)).toEqual(before);
  });

  it('refuses a missing token, a cross-site post, extra fields and no operator', () => {
    const { store, id } = seeded();
    const { notice } = store.raiseNotice(seat, { ticket_id: id, text: 'Heads up.' });
    const body = JSON.stringify({ notice_id: notice.id, seen: true });
    expect(seenRequest(headers({ [ANSWER_HEADER]: 'stale' }), body, ctx(store)).code).toBe(403);
    expect(seenRequest(headers({ origin: 'https://evil.test' }), body, ctx(store)).code).toBe(403);
    expect(seenRequest(headers(), body, { ...ctx(store), operator: null }).code).toBe(403);
    expect(seenRequest(headers(), JSON.stringify({ notice_id: notice.id, seen: true, ticket_id: id }), ctx(store)).code).toBe(400);
    expect(seenRequest(headers(), JSON.stringify({ notice_id: notice.id, seen: 'yes' }), ctx(store)).code).toBe(400);
    expect(store.operatorNotices().counts.open).toBe(1);
  });
});
