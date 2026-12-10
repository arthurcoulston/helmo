import { legacyHoldUpdate } from '../../../scripts/test-legacy-hold.mjs';
import { afterAll, describe, expect, it } from 'vitest';
import { ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Actor } from '../src/types.js';

const builder: Actor = { name: 'mason', kind: 'agent', model: 'test', version: '1', session: 'rev:mason' };
const orch: Actor = { name: 'helmo-orchestrator', kind: 'orchestrator', model: 'test', version: '1' };

const hold = (reason: string, release?: { batch_id: string; until: string }) => ({
  reason,
  provenance: 'Operator in the capacity review',
  reconsider_when: 'Operator resumes the stream.',
  ...(release
    ? {
        release: {
          batch_id: release.batch_id,
          until: release.until,
          stop_conditions: 'Stop if the stream turns red.',
          shared_reserve: 'Operator keeps a third of the budget.',
        },
      }
    : {}),
});

// Ready includes dependency-only waits for planning; runtime pickup still
// requires their prerequisites to finish (GP H-2660).
describe('Ready displays dependency waits without changing the work queue', () => {
  const dir = mkdtempSync(join(tmpdir(), 'helmo-ready-'));
  const db = join(dir, 'helmo.db');
  let view: ChildProcess | null = null;

  afterAll(() => {
    view?.kill();
    rmSync(dir, { recursive: true, force: true });
  });

  it('separates obstacles, dates and requests while showing dependency-only waits', async () => {
    const seed = new Store(db);
    const make = (title: string, extra: Record<string, unknown> = {}) =>
      seed.createTicket(builder, { title, body: `${title}.`, workstream: 'helmo-dev', type: 'build', ...extra });

    const plain = make('Plain ready work');
    const indefinite = make('Parked indefinitely');
    legacyHoldUpdate(seed, orch, {
      ticket_id: indefinite.id,
      note: 'parking this until the other stream ships',
      capacity_hold: hold('The infrastructure project is parked.'),
    });
    const released = make('Held but released for this batch');
    legacyHoldUpdate(seed, orch, {
      ticket_id: released.id,
      note: 'releasing this one for the batch',
      capacity_hold: hold('Held with a live release.', { batch_id: 'batch-live', until: '2099-01-01T00:00:00Z' }),
    });
    const expired = make('Held, release has run out');
    legacyHoldUpdate(seed, orch, {
      ticket_id: expired.id,
      note: 'the batch release has expired',
      capacity_hold: hold('Held with an expired release.', { batch_id: 'batch-gone', until: '2020-01-01T00:00:00Z' }),
    });
    const dated = make('Cannot start until next year', { not_before: '2099-01-01' });
    const blocker = make('The prerequisite');
    const waiting = make('Waits on the prerequisite', { deps: [{ to: blocker.id, type: 'blocks' as const }] });
    const sitting = make('Needs Operator at a keyboard', {
      needs_human: 'Two minutes in the dashboard to flip one switch.',
    });
    const chained = make('Waits on the waiting work', { deps: [{ to: waiting.id, type: 'depends_on' as const }] });
    const obstacle = make('Provider access unavailable');
    seed.updateTicket(orch, { ticket_id: obstacle.id, note: 'Provider unavailable.', obstacle: { reason: 'Access unavailable.', resume_when: 'Access restored.' } });
    const eligible = seed.listTickets({ ready: true, limit: 100 }).map(t => t.id);
    expect(eligible).toContain(blocker.id);
    for (const t of [waiting, chained, obstacle]) expect(eligible).not.toContain(t.id);
    seed.close();

    view = spawn(process.execPath, ['--import', 'tsx', 'src/view.ts'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, HELMO_DB: db, HELMO_VIEW_PORT: '0', HELMO_VIEW_HOST: '127.0.0.1' },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });

    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the view never reported ready')), 15_000);
      view!.once('error', reject);
      view!.once('exit', (code) => reject(new Error(`the view exited before ready (${code})`)));
      view!.on('message', (message) => {
        if (!message || typeof message !== 'object' || !('type' in message) || message.type !== 'helmo-view-ready') return;
        clearTimeout(timer);
        resolve((message as { port: number }).port);
      });
    });

    const data = (await (await fetch(`http://127.0.0.1:${port}/api/v1/work`)).json()).data;
    const group = (id: string) => data.record.rows.find((row: { id: string }) => row.id === id)?.display.group;
    for (const t of [plain, blocker, released, waiting, chained]) expect(group(t.id)).toBe('ready');
    for (const t of [indefinite, expired, obstacle]) expect(group(t.id)).toBe('blocked');
    expect(data.record.rows.filter((row: { display: { group: string } }) => row.display.group === 'ready')).toHaveLength(5);
    expect(data.record.rows.filter((row: { display: { group: string } }) => row.display.group === 'blocked')).toHaveLength(3);
    expect(group(dated.id)).toBe('scheduled');
    expect(data.awaiting.sittings.some((row: { id: string }) => row.id === sitting.id)).toBe(true);
    expect(data.record.rows.find((row: { id: string }) => row.id === indefinite.id).capacity_hold.reason).toBe('The infrastructure project is parked.');
  });
});
