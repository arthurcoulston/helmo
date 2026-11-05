/* The live floor's failing controls (H-1400).
 *
 * `scripts/live-floor.mjs` is run against a deployed service, where a green
 * reading proves nothing about whether it could have gone red. So it runs
 * here, end to end, against stub services that serve each defect it exists
 * for: the ticket store on the wire (issue #32, the 15 MB Work poll), the
 * same on Overview, a read slower than the ceiling, and a Work route that
 * does not answer — and against a healthy one and the compatibility surface
 * without Overview, which must stay green.
 */

import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { LIVE_FLOOR } from '../src/floor.js';

type Route = { status?: number; body?: unknown; delayMs?: number };
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

const ticket = (n: number, bodyBytes = 1_500) => ({ id: `H-${n}`, title: `Ticket ${n}`, status: 'done', body: 'x'.repeat(bodyBytes), evidence: [] });
const work = (extra: Record<string, unknown> = {}, rows = 50) => ({
  api: 'helmo/v1',
  area: 'work',
  data: { record: { total: 2_508, rows: Array.from({ length: rows }, (_, i) => ticket(i + 1, 400)), archive: null }, ...extra },
});
const overview = (records: unknown[] = ['work', 'roadmap', 'team', 'runtime'].map((id) => ({ id, title: id }))) => ({ api: 'helmo/v1', area: 'overview', data: { records, results: {} } });
const healthy = (): Record<string, Route> => ({
  '/api/v1/work': { body: work() },
  '/api/v1/work?whole=1': { body: work({}, 250) },
  '/api/v1/overview': { body: overview() },
});

async function service(routes: Record<string, Route>): Promise<string> {
  const server = createServer((req, res) => {
    const route = routes[req.url ?? ''];
    const answer = () => {
      if (!route) { res.writeHead(404); res.end('{}'); return; }
      res.writeHead(route.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(route.body ?? {}));
    };
    if (route?.delayMs) setTimeout(answer, route.delayMs);
    else answer();
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function liveFloor(origin: string): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/live-floor.mjs', origin], {
      cwd: new URL('..', import.meta.url).pathname,
      env: process.env,
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (status) => resolve({ status, out }));
  });
}

describe('the live floor', () => {
  it('passes a service that serves the rows it draws', { timeout: 30_000 }, async () => {
    const { status, out } = await liveFloor(await service(healthy()));
    expect(status, out).toBe(0);
    expect(out).toContain('LIVE FLOOR OK');
  });

  it('skips Overview on the compatibility surface, which does not serve it', { timeout: 30_000 }, async () => {
    const routes = healthy();
    delete routes['/api/v1/overview'];
    const { status, out } = await liveFloor(await service(routes));
    expect(status, out).toBe(0);
    expect(out).toContain('not served on this origin');
  });

  it('fails a Work document that carries the ticket store', { timeout: 30_000 }, async () => {
    const routes = healthy();
    // The pre-v2 shape: every ticket in the store beside the rows drawn.
    routes['/api/v1/work'] = { body: work({ records: Array.from({ length: 2_508 }, (_, i) => ticket(i + 1)) }) };
    const { status, out } = await liveFloor(await service(routes));
    expect(status, out).toBe(1);
    expect(out).toContain('/api/v1/work carries the ticket store: 2508 records');
    expect(out).toMatch(/\/api\/v1\/work is \d+ bytes, budget 3900000/);
  });

  it('fails an Overview that lists the store instead of its area cards', { timeout: 30_000 }, async () => {
    const routes = healthy();
    routes['/api/v1/overview'] = { body: overview(Array.from({ length: 2_508 }, (_, i) => ({ id: `H-${i + 1}` }))) };
    const { status, out } = await liveFloor(await service(routes));
    expect(status, out).toBe(1);
    expect(out).toContain('/api/v1/overview carries 2508 records');
  });

  it('fails a read slower than the ceiling', { timeout: 60_000 }, async () => {
    const routes = healthy();
    routes['/api/v1/work?whole=1'] = { ...routes['/api/v1/work?whole=1']!, delayMs: LIVE_FLOOR.READ_MS + 100 };
    const { status, out } = await liveFloor(await service(routes));
    expect(status, out).toBe(1);
    expect(out).toMatch(new RegExp(`/api/v1/work\\?whole=1 took \\d+ms \\(warm median\\), budget ${LIVE_FLOOR.READ_MS}ms`));
  });

  it('fails a Work route that does not answer', { timeout: 30_000 }, async () => {
    const routes = healthy();
    routes['/api/v1/work'] = { status: 500, body: { error: 'boom' } };
    const { status, out } = await liveFloor(await service(routes));
    expect(status, out).toBe(1);
    expect(out).toContain('/api/v1/work answered 500');
  });
});
