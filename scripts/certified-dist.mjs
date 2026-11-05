// Whether a package's built `dist` is the compiled form of the source a test
// run is about to exercise, so a spawned CLI can load it instead of paying the
// tsx loader on every start (H-2505).
//
// Most of a Rev e2e case is spent starting helmo-cli: a case runs dozens of
// them, and under `node --import tsx` each one routes its whole module graph
// through the loader hooks. The compiled entry starts in about 60% of the time
// on this box, and it is the code an installation actually runs.
//
// The rule is narrow on purpose. `dist` stands in for `src` only when its
// stamp names the commit checked out now, was taken on a clean tree, and the
// tree is still clean: then there is no edit `tsc` has not seen. A developer
// mid-change, a missing stamp or any git failure falls back to the source
// under tsx, so a stale build can never be what a test passes on.
//
// Decide once per test file, not per spawn: the two git reads cost more than
// a spawn saves. The caller hands the answer to its children in the
// environment (see packages/runtime/test/helmo.ts).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Set this to `1` to keep every spawn on the source, as before H-2505. */
export const OPT_OUT = 'TEST_SOURCE_ONLY';

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/**
 * The built file standing for `entry` (a path under `dist/`, e.g. `cli.js`)
 * in `packageRoot`, or null when the source must run instead.
 */
export function certifiedDist(packageRoot, entry, { env = process.env, run = git } = {}) {
  if (env[OPT_OUT] === '1') return null;
  const built = join(packageRoot, 'dist', entry);
  const stampPath = join(packageRoot, 'dist', 'BUILD.json');
  if (!existsSync(built) || !existsSync(stampPath)) return null;
  try {
    const stamp = JSON.parse(readFileSync(stampPath, 'utf8'));
    if (stamp.dirty !== false || typeof stamp.commit !== 'string') return null;
    if (run(packageRoot, ['rev-parse', 'HEAD']) !== stamp.commit) return null;
    if (run(packageRoot, ['status', '--porcelain']) !== '') return null;
  } catch {
    return null;
  }
  return built;
}
