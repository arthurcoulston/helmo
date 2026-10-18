// Good Plumb's refinement preparation executor adapter (H-2129, company-only carry). Each published directive
// version records a refinement preparation job, and the product's own executor
// script (booking/scripts/execute-refinement-preparation.mjs) does one job per
// run: claim, pull, build, commit to main, publish the voice agent, report the
// binding. This pass only schedules it: a dedicated worktree of the product
// checkout, detached at fresh origin/main with booking/ dependencies installed,
// and one script run at a time. Mechanical by design, like the commit pass, so
// no session is spent per version. The shared checkout's working tree is never
// touched.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicJson } from './intake-preparation.js';

const SCRIPT = 'booking/scripts/execute-refinement-preparation.mjs';
const LOCKFILE = 'booking/package-lock.json';
const RESULTS = new Set(['idle', 'bound', 'failed', 'superseded']);
/** After an idle claim, the next one waits this long; any other outcome is followed at once. */
export const IDLE_INTERVAL_MS = 120_000;

export interface RefinementPreparationOptions {
  origin: string; checkout: string;
  /** The dedicated worktree, created on first use. */
  worktree: string;
  /** Holds the installed lockfile hash and the last pass's time, so a restart keeps both. */
  stateFile: string;
  /** Overwritten after every pass with its time, pid and outcome, so an idle pass is still visible (H-1087). */
  lastRunFile?: string;
  timeoutMs?: number;
  now?: () => number;
}

export type PreparationPassResult = 'idle' | 'bound' | 'failed' | 'superseded' | 'skipped';

interface State { lockSha256?: string; nextAt?: number }

function run(cmd: string, args: string[], cwd: string, timeout: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      });
  });
}

async function must(cmd: string, args: string[], cwd: string, timeout: number, what: string): Promise<string> {
  const out = await run(cmd, args, cwd, timeout);
  // stderr is the tool's own words (git, npm); the executor's stdout is never logged.
  if (out.code !== 0) throw new Error(`${what} failed: ${out.stderr.replace(/\s+/g, ' ').trim().slice(0, 160)}`);
  return out.stdout.trim();
}

function readState(file: string): State {
  try { return JSON.parse(readFileSync(file, 'utf8')) as State; } catch { return {}; }
}

/** The worktree at fresh origin/main, clean, with booking/ installed for its lockfile. */
async function ready(options: RefinementPreparationOptions, state: State): Promise<State> {
  const { checkout, worktree } = options;
  const gitTimeout = 120_000;
  await must('git', ['-C', checkout, 'fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main'], checkout, gitTimeout, 'git fetch');
  if (!existsSync(join(worktree, '.git'))) {
    await must('git', ['-C', checkout, 'worktree', 'prune'], checkout, gitTimeout, 'git worktree prune');
    await must('git', ['-C', checkout, 'worktree', 'add', '--detach', worktree, 'refs/remotes/origin/main'], checkout, gitTimeout, 'git worktree add');
    state = { ...state, lockSha256: undefined };
  }
  // The worktree is this pass's alone: a crashed run's files are discarded, never committed.
  await must('git', ['-C', worktree, 'checkout', '--quiet', '--force', '--detach', 'refs/remotes/origin/main'], worktree, gitTimeout, 'git checkout');
  await must('git', ['-C', worktree, 'clean', '--quiet', '-fd'], worktree, gitTimeout, 'git clean');
  const lockSha256 = createHash('sha256').update(readFileSync(join(worktree, LOCKFILE))).digest('hex');
  if (lockSha256 !== state.lockSha256 || !existsSync(join(worktree, 'booking', 'node_modules'))) {
    const npm = join(dirname(process.execPath), 'npm');
    await must(existsSync(npm) ? npm : 'npm', ['ci', '--no-audit', '--no-fund', '--silent'], join(worktree, 'booking'), 900_000, 'npm ci');
    state = { ...state, lockSha256 };
    atomicJson(options.stateFile, state);
  }
  return state;
}

/** The script's one stdout line, or null when it is anything else. */
export function parseLine(stdout: string): { result: string; [key: string]: unknown } | null {
  const lines = stdout.trim().split('\n');
  if (lines.length !== 1) return null;
  try {
    const value = JSON.parse(lines[0]!) as { result?: unknown };
    return typeof value?.result === 'string' && RESULTS.has(value.result) ? value as { result: string } : null;
  } catch { return null; }
}

/** Identifiers from the line, for the event log; never its diagnostic text or anything else. */
export function eventDetail(line: Record<string, unknown>): string {
  const keep = ['identity', 'orgSlug', 'projectSlug', 'meetingId'];
  return keep.filter((key) => typeof line[key] === 'string' && /^[A-Za-z0-9_.:@-]{1,256}$/.test(line[key] as string))
    .map((key) => `${key}=${line[key]}`).join(' ');
}

let running: Promise<{ result: PreparationPassResult; line?: Record<string, unknown> }> | null = null;

/** One bounded pass: at most one job, one run at a time. Rejects only when the worktree or script cannot run. */
export function refinementPreparationPass(options: RefinementPreparationOptions): Promise<{ result: PreparationPassResult; line?: Record<string, unknown> }> {
  if (running) return Promise.resolve({ result: 'skipped' });
  const now = options.now ?? Date.now;
  const record = (outcome: object) => {
    try {
      if (options.lastRunFile) atomicJson(options.lastRunFile, { at: new Date(now()).toISOString(), pid: process.pid, ...outcome });
    } catch { /* the next pass tries again */ }
  };
  running = (async () => {
    let state = readState(options.stateFile);
    if (state.nextAt && now() < state.nextAt) return { result: 'skipped' as const };
    state = await ready(options, state);
    const out = await run(process.execPath, [SCRIPT, '--origin', options.origin], options.worktree, options.timeoutMs ?? 900_000);
    const line = out.code === 0 ? parseLine(out.stdout) : null;
    // A crash or an unreadable line retries on a later pass; the lease is still the executor's.
    const result = (line?.result ?? 'failed') as PreparationPassResult;
    atomicJson(options.stateFile, { ...state, nextAt: result === 'idle' || !line ? now() + IDLE_INTERVAL_MS : undefined });
    if (!line) throw new Error(`refinement preparation script exited ${out.code}: ${out.stderr.replace(/\s+/g, ' ').trim().slice(0, 160)}`);
    return { result, line };
  })().then(
    (outcome) => { if (outcome.result !== 'skipped') record({ result: outcome.result, ...(outcome.line ? { detail: eventDetail(outcome.line) } : {}) }); return outcome; },
    (error: unknown) => { record({ error: String(error).replace(/\s+/g, ' ').slice(0, 200) }); throw error; },
  ).finally(() => { running = null; });
  return running;
}
