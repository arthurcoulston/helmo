// Exact-launch requests are consumed by the runner that owns the child handle.
// No request contains a PID and no control caller sends an OS signal.
import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { launchGroupFile, readLaunch } from './launch-journal.js';
import { sGet, sSet } from './sentinels.js';

export interface InterruptTarget { worker: string; launch: string; }
interface Active extends InterruptTarget { nonce: string; state: 'running' | 'ended'; }
interface Request extends InterruptTarget { nonce: string; expires: number; }
export interface InterruptReceipt extends InterruptTarget {
  state: 'interrupted' | 'failed';
  group_absent: boolean;
  at: string;
  note: string;
}
const file = (t: InterruptTarget, suffix: string) => `${launchGroupFile(t.worker, t.launch)}.${suffix}`;
function read<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}
function write(path: string, value: unknown): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value) + '\n', { mode: 0o600 });
  renameSync(temp, path);
}

/** The nonce fences a request read concurrently with session close/replacement.
 * The immutable launch journal fences stale IDs before any control is written. */
export function requestInterrupt(t: InterruptTarget): void {
  const entry = readLaunch(t.worker, t.launch);
  const active = read<Active>(file(t, 'active'));
  if (entry?.phase !== 'dispatching' || !active || active.state !== 'running'
      || active.worker !== t.worker || active.launch !== t.launch || !active.nonce) {
    throw new Error('Interrupt refused: exact launch is not active in this worker.');
  }
  if (read<InterruptReceipt>(file(t, 'interrupt-result'))) return;
  const request: Request = { ...t, nonce: active.nonce, expires: Date.now() + 8000 };
  const temp = file(t, `request-${randomUUID()}.tmp`);
  writeFileSync(temp, JSON.stringify(request) + '\n', { mode: 0o600 });
  try { linkSync(temp, file(t, 'interrupt-request')); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  finally { unlinkSync(temp); }
}
export function interruptReceipt(t: InterruptTarget): InterruptReceipt | null {
  const receipt = read<InterruptReceipt>(file(t, 'interrupt-result'));
  if (receipt && (receipt.worker !== t.worker || receipt.launch !== t.launch)) throw new Error('Interrupt receipt identity mismatch.');
  return receipt;
}
export async function waitInterrupt(t: InterruptTarget): Promise<InterruptReceipt> {
  for (const until = Date.now() + 10_000; Date.now() < until;) {
    const receipt = interruptReceipt(t);
    if (receipt) return receipt;
    await new Promise((r) => setTimeout(r, 50));
  }
  return { ...t, state: 'failed', group_absent: false, at: new Date().toISOString(),
    note: 'No interruption confirmation before timeout; inspect this launch and STOP. Do not assume it stopped.' };
}

/** Called only by spawnSession, with its own still-live child. */
export function ownInterrupt(t: InterruptTarget) {
  const active: Active = { ...t, nonce: randomUUID(), state: 'running' };
  write(file(t, 'active'), active);
  let accepted = false;
  return {
    poll(): boolean {
      if (accepted) return false;
      const request = read<Request>(file(t, 'interrupt-request'));
      if (!request || request.worker !== t.worker || request.launch !== t.launch
          || request.nonce !== active.nonce || !Number.isFinite(request.expires) || request.expires < Date.now()) return false;
      // Stop comes before the signal; supervisor restarts still see this halt.
      // A foreign STOP is already sufficient and must retain its ownership.
      if (sGet(t.worker, 'STOP') === null) sSet(t.worker, 'STOP', JSON.stringify({ owner: 'prime', at: new Date().toISOString(), interrupt_launch: t.launch }) + '\n');
      accepted = true;
      return true;
    },
    finish(absent: boolean): void {
      write(file(t, 'active'), { ...active, state: 'ended' });
      if (accepted) write(file(t, 'interrupt-result'), {
        ...t, state: absent ? 'interrupted' : 'failed', group_absent: absent, at: new Date().toISOString(),
        note: absent ? 'Session group absent; STOP retained. Prior external effects and escaped independent processes cannot be undone or certified by this receipt.'
          : 'Session group absence unproved; STOP retained. Inspect this exact launch before recovery.',
      } satisfies InterruptReceipt);
    },
  };
}

/** Prime recovery may clear an interrupt STOP only after a positive receipt and
 * loop settlement. A timeout or failed receipt needs diagnosis, not a resume. */
export function interruptResumeAllowed(worker: string, stop: { interrupt_launch?: unknown }): boolean {
  if (stop.interrupt_launch === undefined) return true;
  if (typeof stop.interrupt_launch !== 'string') return false;
  try {
    const t = { worker, launch: stop.interrupt_launch };
    const receipt = interruptReceipt(t);
    const entry = readLaunch(worker, t.launch);
    return receipt?.state === 'interrupted' && receipt.group_absent === true
      && !!entry && ['complete', 'quarantined'].includes(entry.phase);
  } catch { return false; }
}
