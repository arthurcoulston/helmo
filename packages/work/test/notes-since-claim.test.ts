import { describe, expect, it } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { Store } from '../src/store.js';
import { buildServer } from '../src/tools.js';
import type { Actor } from '../src/types.js';

// H-2946: a claimant learns, on its own next write, what others noted on its
// held ticket after it claimed — H-2932's missed scope correction.
const holder: Actor = { name: 'builder', kind: 'agent', model: 'm', version: '1', session: 'rev:builder-product' };
const sibling: Actor = { ...holder, session: 'rev:builder' };
const planner: Actor = { name: 'prime', kind: 'agent', model: 'm', version: '1', session: 'rev:prime' };
const rev: Actor = { name: 'rev', kind: 'agent', model: 'rev-harness', version: '4' };
const task = { title: 'Ship the wording', body: 'Original scope.', workstream: 'test', type: 'build', assignee: 'builder' };

async function connect(store: Store, env: Actor) {
  const server = buildServer(store, env);
  const client = new Client({ name: 'notes-since-claim-test', version: '1' });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s), client.connect(c)]);
  return {
    update: async (args: Record<string, unknown>) => {
      const res = await client.callTool({ name: 'helmo_update_ticket', arguments: args });
      const text = (res.content as { text: string }[])[0]!.text;
      return { isError: res.isError, text, body: JSON.parse(text) as { result: Record<string, unknown> } };
    },
    close: async () => { await client.close(); await server.close(); },
  };
}

const done = {
  status: 'done', evidence: [{ kind: 'url', ref: 'https://example.test', role: 'result' }],
  completion_account: { category: 'feature', summary: 'The wording shipped.' },
};

describe('notes_since_claim on helmo_update_ticket', () => {
  it('shows a foreign note on the next write and on the done call, never own notes or metering', async () => {
    const store = new Store(':memory:');
    const a = await connect(store, holder);
    const b = await connect(store, planner);
    try {
      const t = store.createTicket(planner, task);
      expect((await a.update({ ticket_id: t.id, status: 'in_progress', note: 'Claimed.' })).body.result).not.toHaveProperty('notes_since_claim');
      await a.update({ ticket_id: t.id, note: 'Own checkpoint.' });
      store.recordSpend(rev, t.id, { tokens: 10, cost_usd: 0.1, note: 'Metered by Rev.' });
      const relayed = await b.update({ ticket_id: t.id, note: 'Operator: use the shorter wording instead.' });
      expect(relayed.isError).toBeFalsy();
      expect(relayed.body.result).not.toHaveProperty('notes_since_claim');

      const next = await a.update({ ticket_id: t.id, note: 'Second checkpoint.' });
      const seen = next.body.result['notes_since_claim'] as { notes: { event_id: number; note: string; actor: { name: string } }[]; omitted: number };
      expect(seen.notes).toHaveLength(1);
      expect(seen.notes[0]!.note).toBe('Operator: use the shorter wording instead.');
      expect(seen.notes[0]!.actor.name).toBe('prime');
      expect(Number.isInteger(seen.notes[0]!.event_id)).toBe(true);
      expect(seen.omitted).toBe(0);

      const closed = await a.update({ ticket_id: t.id, note: 'Shipped the shorter wording.', ...done });
      expect(closed.isError).toBeFalsy();
      const atClose = closed.body.result['notes_since_claim'] as { notes: { event_id: number }[] };
      expect(atClose.notes.map((n) => n.event_id)).toEqual([seen.notes[0]!.event_id]);
    } finally { await a.close(); await b.close(); }
  });

  it('leaves the response unchanged when no one else has noted the ticket', async () => {
    const store = new Store(':memory:');
    const a = await connect(store, holder);
    try {
      const t = store.createTicket(planner, task);
      await a.update({ ticket_id: t.id, status: 'in_progress', note: 'Claimed.' });
      const plain = await a.update({ ticket_id: t.id, note: 'Checkpoint.' });
      expect(plain.body.result).not.toHaveProperty('notes_since_claim');
      expect((await a.update({ ticket_id: t.id, note: 'Done.', ...done })).body.result).not.toHaveProperty('notes_since_claim');
    } finally { await a.close(); }
  });

  it('counts a same-name seat in another session as someone else, and ignores notes before the claim', async () => {
    const store = new Store(':memory:');
    const a = await connect(store, holder);
    const s = await connect(store, sibling);
    try {
      const t = store.createTicket(planner, task);
      await s.update({ ticket_id: t.id, note: 'Before the claim.' });
      await a.update({ ticket_id: t.id, status: 'in_progress', note: 'Claimed.' });
      await s.update({ ticket_id: t.id, note: 'Other lane: this touches my file.' });
      const r = (await a.update({ ticket_id: t.id, note: 'Checkpoint.' })).body.result['notes_since_claim'] as { notes: { note: string }[] };
      expect(r.notes.map((n) => n.note)).toEqual(['Other lane: this touches my file.']);
    } finally { await a.close(); await s.close(); }
  });

  it('bounds the list to the newest five and truncates a long note', async () => {
    const store = new Store(':memory:');
    const a = await connect(store, holder);
    try {
      const t = store.createTicket(planner, task);
      await a.update({ ticket_id: t.id, status: 'in_progress', note: 'Claimed.' });
      for (let i = 1; i <= 6; i++) store.updateTicket(planner, { ticket_id: t.id, note: `relay ${i}` });
      store.updateTicket(planner, { ticket_id: t.id, note: 'x'.repeat(2000) });
      const r = (await a.update({ ticket_id: t.id, note: 'Checkpoint.' })).body.result['notes_since_claim'] as { notes: { note: string; truncated?: boolean }[]; omitted: number };
      expect(r.notes).toHaveLength(5);
      expect(r.omitted).toBe(2);
      expect(r.notes[0]!.note).toBe('relay 3');
      expect(r.notes[4]!.truncated).toBe(true);
      expect(r.notes[4]!.note.length).toBe(1201);
    } finally { await a.close(); }
  });
});
