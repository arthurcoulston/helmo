import { legacyHoldUpdate } from '../../../scripts/test-legacy-hold.mjs';
import { afterAll, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Actor } from '../src/types.js';

const actor: Actor = { name: 'builder', kind: 'agent', model: 'test', version: '1' };
const dir = mkdtempSync(join(tmpdir(), 'helmo-scheduled-'));
const db = join(dir, 'work.db');
const before = '2030-06-01T11:59:59.999Z';
const opens = '2030-06-01T12:00:00.000Z';
const original = process.env.HELMO_DB;
afterAll(() => {
  vi.useRealTimers();
  if (original === undefined) delete process.env.HELMO_DB;
  else process.env.HELMO_DB = original;
  rmSync(dir, { recursive: true, force: true });
});

it('separates date-only waits, orders openings, and reclassifies at the exact instant without changing records', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(before);
  const seed = new Store(db);
  const make = (title: string, extra = {}) => seed.createTicket(actor, {
    title, body: 'Wait for the recorded provider window.', workstream: 'test', type: 'build', ...extra,
  });
  // Reverse creation order deliberately: priority is not the opening order.
  const later = make('Renew later', { not_before: '2030-07-01', priority: 0 });
  const dated = make('Provider window', { not_before: opens, priority: 3 });
  const sitting = make('Sitting after window', { not_before: opens, needs_human: 'Confirm at the keyboard.' });
  const held = make('Held and dated', { not_before: opens });
  legacyHoldUpdate(seed, actor, { ticket_id: held.id, note: 'Independent access hold.', capacity_hold: {
    reason: 'Access is unavailable.', provenance: 'test', reconsider_when: 'Access restored.',
  } });
  const prerequisite = make('Prerequisite');
  const finished = make('Finished prerequisite');
  seed.updateTicket(actor, { ticket_id: finished.id, status: 'cancelled', note: 'No longer needed.' });
  const dependent = make('Dependency and date', { not_before: opens, deps: [{ to: prerequisite.id, type: 'depends_on' }, { to: finished.id, type: 'blocks' }] });
  const standing = make('Recurring template', { not_before: opens, schedule: '0 9 * * *' });
  const remote = make('Remote run', { not_before: opens, labels: ['cloud-run:run-1'] });
  const vague = make('Later when the provider responds');
  process.env.HELMO_DB = db;
  const { workSnapshot } = await import('../src/view.js');
  const snapshot = () => workSnapshot();
  const row = (data: ReturnType<typeof snapshot>, id: string) => data.record.rows.find((r) => r.id === id)!;
  const initial = snapshot();
  expect(initial.record.rows.filter((r) => r.display.group === 'scheduled').map((r) => r.id))
    .toEqual([dated.id, sitting.id, dependent.id, later.id]);
  for (const t of [held]) expect(row(initial, t.id).display).toMatchObject({ group: 'blocked', gated: true });
  expect(row(initial, held.id).capacity_hold?.reason).toBe('Access is unavailable.');
  expect(row(initial, dependent.id).display.waits_on).toEqual([prerequisite.id]);
  expect(row(initial, dependent.id).display.prerequisites).toEqual(expect.arrayContaining([
    { id: prerequisite.id, status: 'open' }, { id: finished.id, status: 'cancelled' },
  ]));
  expect(row(initial, dated.id).body).toContain('recorded provider window');
  expect(row(initial, standing.id).display.group).toBe('standing');
  expect(row(initial, remote.id).display.group).toBe('motion');
  expect(row(initial, vague.id).display.group).toBe('ready');
  expect(initial.awaiting.sittings).toHaveLength(0);
  const eligibleBefore = seed.listTickets({ ready: true, limit: -1 }).map((t) => t.id);
  expect(eligibleBefore).not.toContain(dated.id);
  const recordBefore = seed.getTicket(dated.id);
  vi.setSystemTime(opens);
  const after = snapshot();
  expect(row(after, dated.id).display).toMatchObject({ group: 'ready', gated: false });
  expect(after.awaiting.sittings.map((r) => r.id)).toContain(sitting.id);
  expect(row(after, sitting.id).display.group).toBe('awaiting');
  expect(row(after, dependent.id).display).toMatchObject({ group: 'ready', gated: false });
  for (const t of [held]) expect(row(after, t.id).display).toMatchObject({ group: 'blocked', gated: false });
  expect(after.record.rows.filter((r) => r.display.group === 'scheduled').map((r) => r.id)).toEqual([later.id]);
  // SQLite's ready query uses its own real clock; the fake clock controls
  // only the view. The ticket and its date remain untouched by that read.
  expect(seed.getTicket(dated.id)).toEqual(recordBefore);
  seed.close();
});
