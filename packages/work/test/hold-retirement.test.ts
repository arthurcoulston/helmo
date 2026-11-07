import { afterEach, expect, it } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/store.js';
import { buildServer } from '../src/tools.js';
import { installation } from '../src/install.js';
import type { Actor } from '../src/types.js';
import { CLI_ENTRY } from './support/cli.js';
import { legacyHoldUpdate } from '../../../scripts/test-legacy-hold.mjs';

const planner: Actor = { name: 'planner', kind: 'agent', model: 'fixture', version: '1' };
const hold = { reason: 'Historical stop direction', provenance: 'Old operator record', reconsider_when: 'Explicit resume' };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
it('refuses new, replacement and bounded-release holds from every actor without changing historical state', () => {
  const s = new Store(':memory:');
  try {
    const t = s.createTicket(planner, { title: 'Old work', body: 'Old record', workstream: 'test', type: 'ops' });
    legacyHoldUpdate(s, planner, { ticket_id: t.id, capacity_hold: hold, note: 'Old hold' });
    const before = s.dumpState(), seq = s.maxSeq();
    for (const kind of ['agent', 'orchestrator', 'human'] as const) {
      const actor: Actor = { ...planner, kind };
      for (const value of [hold, { ...hold, reason: 'New reason' }, { ...hold, release: { batch_id: 'legacy', until: '2099-01-01', stop_conditions: 'stop', shared_reserve: 'reserve' } }, false, '', 0, []]) {
        expect(() => s.updateTicket(actor, { ticket_id: t.id, note: 'Legacy client', capacity_hold: value as any })).toThrow(/Ticket Hold is retired/);
      }
      expect(() => s.createTicket(actor, { title: 'New work', body: 'x', workstream: 'test', type: 'ops', capacity_hold: hold } as any)).toThrow(/Ticket Hold is retired/);
    }
    expect(s.maxSeq()).toBe(seq); expect(s.dumpState()).toEqual(before);
    s.rebuild(); expect(s.dumpState()).toEqual(before);
    s.updateTicket(planner, { ticket_id: t.id, note: 'Urgency alone does not revoke the old stop.', priority: 0 });
    expect(s.getTicket(t.id).capacity_hold).toEqual(hold);
    s.updateTicket(planner, { ticket_id: t.id, note: 'Operator explicitly resumed; retain a separate real obstacle.', capacity_hold: null, obstacle: { reason: 'Provider missing', resume_when: 'Provider returns' }, not_before: '2099-01-01' });
    expect(s.getTicket(t.id)).toMatchObject({ capacity_hold: null, obstacle: { reason: 'Provider missing', resume_when: 'Provider returns' } });
    expect(s.getEvents(t.id).some(e => JSON.stringify(e).includes('Historical stop direction'))).toBe(true);
  } finally { s.close(); }
});
it('refuses legacy MCP and CLI hold writes, allows explicit null disposition, and never strips them silently', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hold-retirement-')); roots.push(root);
  const target = installation({ HELMO_HOME: root, HELMO_DB: join(root, 'work.db'), HELMO_INSTALLATION: 'test.retired' });
  const s = new Store(target.db, target);
  const server = buildServer(s, planner);
  const [c, t] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'legacy-client', version: '1' });
  try {
    const ticket = s.createTicket(planner, { title: 'Disposable', body: 'Synthetic', workstream: 'test', type: 'ops' });
    await Promise.all([server.connect(t), client.connect(c)]);
    for (const value of [hold, false, 0, 'old client']) {
      const before = s.maxSeq();
      const reply = await client.callTool({ name: 'helmo_update_ticket', arguments: { ticket_id: ticket.id, note: 'Legacy write', capacity_hold: value } });
      expect(reply.isError).toBe(true); expect(JSON.stringify(reply.content)).toContain('Ticket Hold is retired'); expect(s.maxSeq()).toBe(before);
    }
    const env = { ...process.env, HELMO_HOME: root, HELMO_DB: target.db, HELMO_INSTALLATION: 'test.retired', HELMO_ACTOR: JSON.stringify(planner) };
    const denied = spawnSync(process.execPath, [...CLI_ENTRY, 'update', '--ticket', ticket.id, '--note', 'Legacy CLI write', '--capacity-hold', JSON.stringify(hold)], { env, cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8' });
    expect(denied.status).not.toBe(0); expect(denied.stdout + denied.stderr).toContain('Ticket Hold is retired');
    legacyHoldUpdate(s, planner, { ticket_id: ticket.id, capacity_hold: hold, note: 'Old hold' });
    const cleared = await client.callTool({ name: 'helmo_update_ticket', arguments: { ticket_id: ticket.id, note: 'Recorded disposition permits clearing', capacity_hold: null } });
    expect(cleared.isError).not.toBe(true); expect(s.getTicket(ticket.id).capacity_hold).toBeNull();
  } finally { await client.close(); s.close(); }
});
