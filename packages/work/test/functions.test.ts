import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../src/store.js';
import { buildServer } from '../src/tools.js';
import type { Actor } from '../src/types.js';
import type { z } from 'zod';
import type { functionDefinition } from '../src/functions.js';

const human: Actor = { name: 'operator', kind: 'human' };
const owner: Actor = { name: 'steward', kind: 'agent', model: 'test', version: '1' };
const when = (value: string) => new Date(value);
const d: z.infer<typeof functionDefinition> = {
  id: 'F-synthetic-desk', name: 'Synthetic desk', description: 'A fixture, not an operating service.',
  owner: owner.name, scope: 'Verify a synthetic desk.', version: '0.1',
  status_mode: 'planned', status_definition: 'The latest due action was done.', stale_after_hours: 48,
  initiatives: ['R-21'], planned_work: [], exceptions: [],
  measures: [
    { id: 'items', name: 'Items', unit: 'items', goal: 'At least 4', stale_after_hours: 24 },
    { id: 'quality', name: 'Quality', unit: 'points', goal: null, stale_after_hours: 24 },
    { id: 'response', name: 'Response time', unit: 'hours', goal: null, stale_after_hours: 24 },
  ],
};
const ticket = { title: 'Synthetic pass', body: 'A simulated pass.', workstream: 'test', type: 'ops' };
const done = { status: 'done' as const, note: 'Checked the source.', completion_account: { category: 'operations' as const, summary: 'No change needed.' } };

afterEach(() => vi.useRealTimers());

describe('ongoing functions', () => {
  it('reconciles ten recent planned actions, cost event dates and real zero', () => {
    vi.useFakeTimers();
    vi.setSystemTime(when('2026-03-20T08:00:00Z'));
    const store = new Store(':memory:');
    const ids = Array.from({ length: 10 }, () => store.createTicket(human, ticket).id);
    for (const [i, id] of ids.entries()) {
      if (i !== 8) store.updateTicket(human, { ...done, ticket_id: id });
      else store.updateTicket(human, { ticket_id: id, status: 'cancelled', note: 'The check failed.' });
    }
    const outside = store.createTicket(human, ticket).id;
    store.recordSpend(owner, ids[0], { cost_usd: 1.25, cost_basis: 'provider_reported_metered', note: 'Metered fixture' });
    store.recordSpend(owner, ids[1], { cost_usd: 0, cost_basis: 'provider_reported_metered', note: 'Metered zero fixture' });
    store.recordSpend(owner, outside, { cost_usd: 97, note: 'Outside scope' });
    vi.setSystemTime(when('2026-04-01T00:00:00Z'));
    store.recordSpend(owner, ids[0], { cost_usd: 13, note: 'Current month, excluded' });
    store.configureFunction(human, {
      ...d, planned_work: ids.map((ticket_id, i) => ({ ticket_id, due_at: `2026-03-${22 + i}T12:00:00Z` })),
    }, 'Recorded fixture decision');
    const f = store.readFunction(d.id);
    expect(f.uptime).toMatchObject({ completed: 9, expected: 10, percent: 90 });
    expect(f.status).toMatchObject({ value: 'up', source: 'Helmo planned work' });
    expect(f.status_history.planned.slice(0, 2)).toMatchObject([
      { ticket_id: ids[9], value: 'up' }, { ticket_id: ids[8], value: 'down', outcome: 'cancelled' },
    ]);
    expect(f.last_month_cost).toMatchObject({
      from: '2026-03-01T00:00:00.000Z', to_exclusive: '2026-04-01T00:00:00.000Z', value: 1.25,
      entries: [{ ticket_id: ids[0], amount: 1.25 }, { ticket_id: ids[1], amount: 0 }],
    });
    for (const [name, exceptions, value] of [['empty', [], null], ['zero', [ids[1]], 0]] as const) {
      const id = `F-${name}`;
      store.configureFunction(human, { ...d, id, exceptions: [...exceptions] }, 'Fixture');
      expect(store.readFunction(id).last_month_cost.value).toBe(value);
      expect(store.readFunction(id).status.value).toBe('unknown');
    }
    expect(store.readFunction(d.id, 0, when('2026-04-04T00:00:00Z')).status).toMatchObject({ value: 'unknown', stale: true });
    store.close();
  });

  it('reads a missed recurring occurrence without changing the template or its queue', () => {
    vi.useFakeTimers();
    vi.setSystemTime(when('2026-03-28T12:00:00Z'));
    const store = new Store(':memory:');
    const t = store.createTicket(human, { ...ticket, schedule: '0 12 * * *', assignee: owner.name, project: 'R-8' });
    vi.setSystemTime(when('2026-03-29T14:00:00Z'));
    const [first] = store.materializeDue();
    store.updateTicket(human, { ...done, ticket_id: first });
    store.recordSpend(owner, first, { cost_usd: 2.5, note: 'Fixture meter' });
    vi.setSystemTime(when('2026-04-01T11:00:00Z'));
    const before = store.recurrence(t.id);
    store.configureFunction(human, { ...d, planned_work: [{ ticket_id: t.id }] }, 'Fixture');
    const f = store.readFunction(d.id);
    expect(f.status_history.planned).toMatchObject([
      { template_id: t.id, ticket_id: null, value: 'down', outcome: 'not spawned' },
      { template_id: t.id, ticket_id: null, value: 'down', outcome: 'not spawned' },
      { template_id: t.id, ticket_id: first, value: 'up' },
    ]);
    expect(f.last_month_cost.value).toBe(2.5);
    expect(f.status.value).toBe('down');
    expect(store.getTicket(t.id)).toEqual(t);
    expect(store.recurrence(t.id)).toEqual(before);
    expect(store.materializeDue()).toHaveLength(1);
    store.close();
  });

  it('gives MCP the same record, keeps provenance, and refuses unsupported judgments', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(when('2026-04-01T12:00:00Z'));
    const store = new Store(':memory:');
    const [agentSide, storeSide] = InMemoryTransport.createLinkedPair();
    const server = buildServer(store, owner);
    const client = new Client({ name: 'test', version: '1' });
    await Promise.all([server.connect(storeSide), client.connect(agentSide)]);
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    const configured = await call('helmo_configure_function', { definition: { ...d, status_mode: 'reported' }, creation_decision: 'Fixture' });
    expect(configured.isError).not.toBe(true);
    const report = (reading: Record<string, unknown>, actor?: Actor) =>
      call('helmo_report_function', { function_id: d.id, reading, ...(actor ? { actor } : {}) });
    const external = { kind: 'report', source: 'Fixture counter', observed_at: '2026-03-29T10:00:00-01:00' };
    expect((await report({ target: 'status', value: 'down', ...external })).isError).not.toBe(true);
    expect((await report({ target: 'status', value: 'up', ...external, observed_at: '2026-04-01T11:00:00Z' })).isError).not.toBe(true);
    expect((await report({ target: 'measure', measure_id: 'items', value: 0, ...external })).isError).not.toBe(true);
    const judgment = {
      target: 'measure', measure_id: 'quality', value: 4, kind: 'judgment', reason: 'Four criteria passed.',
      source: 'Fixture review', observed_at: '2026-04-01T10:00:00Z',
    };
    expect((await report(judgment, { ...owner, name: 'not-owner' })).isError).toBe(true);
    expect((await report({ ...judgment, reason: undefined })).isError).toBe(true);
    expect((await report(judgment)).isError).not.toBe(true);
    const result = await call('helmo_get_function', { function_id: d.id });
    const read = JSON.parse((result.content as { text: string }[])[0]!.text).result;
    expect(read).toEqual(store.readFunction(d.id));
    expect(read.status).toMatchObject({ value: 'up', stale: false });
    expect(read.status_history.reports[1]).toMatchObject({ value: 'down', source: 'Fixture counter', observed_at: '2026-03-29T11:00:00.000Z' });
    expect(read.measures).toMatchObject([
      { reading: { value: 0, source: 'Fixture counter' }, stale: true },
      { reading: { value: 4, reason: 'Four criteria passed.', actor: owner.name }, stale: false },
      { reading: null, stale: false },
    ]);
    expect(store.readFunction(d.id, 0, when('2026-04-04T00:00:00Z')).status).toMatchObject({ value: 'unknown', stale: true });
    await client.close();
    store.close();
  });
});
