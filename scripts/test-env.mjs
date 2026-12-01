#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PRODUCT_ENV = /^(HELMO|ROADMAP|REV|INSTALLATION)_/;

export function testEnv(sourceEnv, { home } = {}) {
  if (!home) throw new Error('testEnv needs a scratch home: an unset REV_HOME resolves to the live ~/.rev installation');
  const env = { ...sourceEnv };
  for (const key of Object.keys(env)) {
    if (PRODUCT_ENV.test(key)) delete env[key];
  }
  env.REV_HOME = home;
  return env;
}

/**
 * The same scrub, applied to a live environment rather than to a copy handed
 * to a child. A suite is launched by more doors than the root `npm test` —
 * one workspace's `npm test`, one file under `npx vitest run` — and the rule
 * belongs to the suite rather than to the door it came in by, so
 * `scripts/vitest-setup.mjs` runs this before any test file (H-2975).
 * Returns the scratch home, for the caller to remove when the suite is done.
 */
export function scrubInPlace(env = process.env, home = mkdtempSync(join(tmpdir(), 'helmo-test-home-'))) {
  const scrubbed = testEnv(env, { home });
  for (const key of Object.keys(env)) if (!(key in scrubbed)) delete env[key];
  Object.assign(env, scrubbed);
  return home;
}

/**
 * Where a run's TMPDIR is made. tsx listens on `$TMPDIR/tsx-<uid>/<pid>.pipe`,
 * and a Unix socket path is capped near 104 bytes. Nested under the scratch
 * home inside `adopt-runtime prepare`'s own TMPDIR, that path reached 130 and
 * every tsx spawn failed `listen EINVAL` (H-2505). So the run's directory
 * sits directly under /tmp, whatever TMPDIR the caller had.
 */
export function runTmpBase(platform = process.platform) {
  return platform === 'win32' ? tmpdir() : '/tmp';
}

/**
 * Signal every process in group `pgid`; false once the group is empty.
 *
 * The run's group holds only processes this user started, so EPERM cannot
 * mean a live member we may not touch. macOS returns it for kill(-pgid) while
 * the group's last members are exiting or not yet reaped. That is a group with
 * nothing left to signal, so it counts as empty. Throwing there turned a
 * finished run's red exit into an uncaught exit 1 (GP H-3008).
 */
export function signalGroup(pgid, signal, kill = process.kill.bind(process)) {
  try {
    kill(-pgid, signal);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH' || error.code === 'EPERM') return false;
    throw error;
  }
}

/**
 * End what is left of a finished run's process group: SIGTERM, a grace for
 * cases' own cleanup, then SIGKILL. A process that made a group or session of
 * its own is outside this reach and remains its case's to stop.
 */
export async function endGroup(pgid, { graceMs = 5000, pollMs = 100 } = {}) {
  const gone = async (ms) => {
    for (const until = Date.now() + ms; Date.now() < until;) {
      if (!signalGroup(pgid, 0)) return true;
      await new Promise((r) => setTimeout(r, pollMs));
    }
    return !signalGroup(pgid, 0);
  };
  if (!signalGroup(pgid, 'SIGTERM')) return;
  if (await gone(graceMs)) return;
  signalGroup(pgid, 'SIGKILL');
  await gone(2000);
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const separator = process.argv.indexOf('--');
  const [command, ...args] = separator === -1 ? [] : process.argv.slice(separator + 1);
  if (!command) {
    console.error('usage: node scripts/test-env.mjs -- <command> [args...]');
    process.exit(2);
  }

  const home = mkdtempSync(join(tmpdir(), 'helmo-test-home-'));
  // Every fixture the suite makes lands in the run's own temporary directory,
  // so removing it below removes them too, red run or green. The suites
  // mkdtemp under os.tmpdir() and few remove what they made: the shared tmpdir
  // on the company box held 543,725 leftover entries when this was written
  // (H-2505).
  const tmp = mkdtempSync(join(runTmpBase(), 'helmo-run-'));
  // The run gets a process group of its own, and the group is ended before its
  // directories are removed. A case that times out leaves its spawned loop
  // running past vitest, and those orphans went on writing fixtures after the
  // directory was gone (H-2505's forced-timeout control). Stdin is not passed:
  // a detached group reading the terminal would be stopped, and no suite
  // reads it.
  const child = spawn(command, args, {
    env: { ...testEnv(process.env, { home }), TMPDIR: tmp, TMP: tmp, TEMP: tmp },
    stdio: ['ignore', 'inherit', 'inherit'],
    detached: true,
  });
  const forward = (signal) => child.pid && signalGroup(child.pid, signal);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, forward);
  process.exitCode = await new Promise((resolve) => {
    child.on('error', (error) => { console.error(`test-env: ${error.message}`); resolve(1); });
    child.on('exit', (status) => resolve(status ?? 1));
  });
  if (child.pid) await endGroup(child.pid);
  rmSync(tmp, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}
