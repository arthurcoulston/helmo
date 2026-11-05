/* The live floor: the JSON documents the application polls, read off a
 * deployed service (H-202; rebuilt for the served JSON in H-1400).
 *
 *   npm run live-floor -- http://localhost:4450
 *
 * `test/api-floor.test.ts` proves the same byte budgets on a seeded record at
 * capacity with 1,000 and 10,000 closed tickets behind it. This proves them,
 * and a read-time ceiling, on the record the operator is actually being
 * served — the only reading that can say a budget was appropriate to the
 * thing it protected. Numbers and judgment are `src/floor.ts`'s
 * (`LIVE_ROUTES`, `LIVE_FLOOR`, `overLiveFloor`); `test/live-floor.test.ts`
 * runs this file against stub services that carry the store and that read
 * slowly, and both go red.
 *
 * What it replaced: this file read the server-rendered HTML dashboard —
 * bytes and rows on `/`, `/?whole=1` and `/?section=awaiting`, link and
 * markup checks, and five viewport widths — and took the time from a
 * `helmo-render` Server-Timing header. That view was deleted in H-2939, the
 * header with it, and from then on this file threw in `renderMs` before it
 * measured anything, while `/` served an application shell whose bytes say
 * nothing about the record and the record went on the wire as JSON. The
 * shell's geometry is `packages/shell/scripts/verify-ui.mjs`'s to check.
 *
 * It only reads: one warming GET and three timed GETs per route. Nothing
 * here writes to a store or restarts anything. On the compatibility surface
 * (the standalone Work view, :4420) Overview is not served; that route is
 * reported and skipped there, and a Work route that does not answer fails.
 */

import { LIVE_FLOOR, LIVE_ROUTES, overLiveFloor } from '../src/floor.js';

const origin = (process.argv[2] ?? 'http://localhost:4450').replace(/\/$/, '');
const READS = 3;
const failures = [];

for (const route of LIVE_ROUTES) {
  // The first read pays for a process that has usually been idle; a budget
  // that absorbed it could not fail for the regression it names.
  const warm = await fetch(`${origin}${route}`, { headers: { accept: 'application/json' } });
  await warm.text();
  if (warm.status === 404 && route === '/api/v1/overview') {
    console.log(route, JSON.stringify({ served: false, note: 'not served on this origin; skipped' }));
    continue;
  }
  const ms = [];
  let status = 0;
  let text = '';
  for (let i = 0; i < READS; i++) {
    const started = performance.now();
    const response = await fetch(`${origin}${route}`, { headers: { accept: 'application/json' } });
    text = await response.text();
    ms.push(performance.now() - started);
    status = response.status;
  }
  const found = overLiveFloor({ route, status, text, ms });
  failures.push(...found);
  const sorted = [...ms].sort((a, b) => a - b);
  console.log(route, JSON.stringify({ status, bytes: Buffer.byteLength(text), medianMs: Math.round(sorted[READS >> 1]), ms: ms.map(Math.round), budgetMs: LIVE_FLOOR.READ_MS, failures: found.length }));
}

if (failures.length) {
  console.error(`\nLIVE FLOOR FAILED on ${origin}:\n${failures.map((f) => `  - ${f}`).join('\n')}`);
  process.exit(1);
}
console.log(`\nLIVE FLOOR OK on ${origin}`);
