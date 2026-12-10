#!/usr/bin/env node
/* Vendors an installation's reach table into src/estate-reach.generated.ts
   (R-11 H-832).

   Third vendored artifact, same seam as scripts/vendor-estate-{tokens,avatars}
   and for the same reason: rev is published standalone and holds no import of
   a sibling repo, so what it needs from the estate it copies in.

   WHAT IS COPIED. A composed surface has two true addresses — `url`, the
   product on its own port, and the same-origin path the estate shell composes
   it at. A desk-only surface has one loopback address, repeated in both fields
   so the browser rewrite is a no-op. The registry decides both cases and no
   service hand-keeps an address of its own (services.json, "_reach").

   The copy is derived, not verbatim — a registry entry carries a plist path, a
   log path and an expectation rev has no business holding. What it must not do
   is invent: the path comes from the registry's own rule, `reach` + id, and a
   registry that stopped declaring a prefix refuses to vendor rather than
   emitting a table of localhost addresses that look fine on this Mac.

   Usage:
     node scripts/vendor-estate-reach.mjs           # refresh the copy
     node scripts/vendor-estate-reach.mjs --check   # exit 1 on drift

   Set ESTATE_REGISTRY to the installation registry to refresh or check the copy.
   --check with no source present exits 2 and says so — a check that
   goes quiet when its input is missing is the one shape that can never go red.
   The test that wraps it (test/estate-reach.test.ts) is the thing allowed to
   skip, and it skips aloud.
*/

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const SOURCE = process.env.ESTATE_REGISTRY;
export const VENDORED = join(ROOT, 'src', 'estate-reach.generated.ts');

/** The reach table for a parsed registry: every navigable surface's two
 *  addresses, keyed by id. A desk-only surface has one true loopback address,
 *  so both fields carry it and the browser rewrite is a no-op.
 *
 *  The path rule is the registry's, restated in the registry's own terms: the
 *  declared prefix plus the id, unless the service states a `reach` of its own
 *  — the shell does, because it is the origin the others are reached THROUGH.
 *  The prefix comes from the supplied file rather than a local default. */
export function table(reg) {
  const prefix = reg?.reach;
  if (typeof prefix !== 'string' || !prefix.startsWith('/') || !prefix.endsWith('/'))
    throw new Error(
      'the estate registry declares no `reach` prefix (a leading and trailing slash) — ' +
        'see "_reach" in services.json; without it every link here would be a localhost ' +
        'address, which is exactly the defect this file exists to end',
    );
  const surfaces = (reg.services ?? []).filter((s) => (s.nav || s.desk_only) && s.url);
  // An empty table compiles, renders, and links nowhere — the silent shape.
  if (!surfaces.length)
    throw new Error('the estate registry has no navigable surface or desk-only surface with a `url` — nothing to vendor');
  return Object.fromEntries(
    surfaces.map((s) => [s.id, { url: s.url, path: s.desk_only ? s.url : s.reach ?? `${prefix}${s.id}/` }]),
  );
}

/** The vendored module's exact contents for a given registry file. */
export function render(json) {
  const entries = Object.entries(table(JSON.parse(json)));
  return [
    '// VENDORED — do not edit. Source: the supplied installation registry',
    '// Refresh: node scripts/vendor-estate-reach.mjs',
    '// Drift is a test failure: npm test (skipped, loudly, without an explicit registry)',
    '//',
    '// Where each estate surface is reached: composed surfaces carry a desk',
    '// `url` and shell `path`; desk-only surfaces repeat their loopback URL.',
    '// Which address a link should use is decided in the browser — see',
    '// src/reach.ts.',
    '',
    'export const ESTATE_REACH: Record<string, { url: string; path: string }> = {',
    ...entries.map(([id, r]) => `  ${JSON.stringify(id)}: { url: ${JSON.stringify(r.url)}, path: ${JSON.stringify(r.path)} },`),
    '};',
    '',
  ].join('\n');
}

function run() {
  const check = process.argv.includes('--check');
  if (!SOURCE) {
    console.error('set ESTATE_REGISTRY to the installation registry file');
    process.exit(2);
  }
  let json;
  try {
    json = readFileSync(SOURCE, 'utf8');
  } catch {
    console.error(`no estate registry at ${SOURCE} — set ESTATE_REGISTRY`);
    process.exit(2);
  }
  const want = render(json);
  if (!check) {
    writeFileSync(VENDORED, want);
    console.log(`wrote src/estate-reach.generated.ts from ${SOURCE}`);
    return;
  }
  let have = null;
  try {
    have = readFileSync(VENDORED, 'utf8');
  } catch {
    /* missing counts as drift */
  }
  if (have === want) {
    console.log('ok    src/estate-reach.generated.ts');
    return;
  }
  console.error(
    `DRIFT src/estate-reach.generated.ts — ${have === null ? 'missing' : 'stale'}; ` +
      `run node scripts/vendor-estate-reach.mjs`,
  );
  process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) run();
