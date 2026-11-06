// The estate supplies the allocator; Runtime carries structured ownership and
// only its six environment keys. It never imports an estate's storage policy.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { parseWorkspaceRunner, revHome } from './config.js';
import type { LoopConfig } from './types.js';

export interface TicketWorkspace {
  workspace: string;
  base: string;
  session: string;
  env: Record<string, string>;
}

// Composed by the loop BEFORE the startup-context receipt is written. The
// shim must not silently change a prompt after its supplied bytes are recorded.
export const TICKET_WORKSPACE_PROMPT = 'The harness supplies GP_WORKSPACE for this ticket and TMPDIR/TMP/TEMP for its scratch. Read those environment values and use that copy for authorized ticket source work. The persistent lane cwd and its access and instruction boundaries still apply. The harness owns the reservation; no manual registration or cleanup is needed. ';

const KEYS = ['TMPDIR', 'TMP', 'TEMP', 'GP_TICKET', 'GP_WORKSPACE', 'GP_WORKSPACE_BASE'];

function invoke(l: LoopConfig, ticket: string, session: string, operation: string[], env: NodeJS.ProcessEnv): unknown {
  const [command, ...args] = parseWorkspaceRunner(l.workspace_runner);
  // The allocator must positively inspect the whole workspace's host writers
  // BEFORE either reacquiring or completing it. A stopped process group alone
  // misses escaped children. Unsupported adapters refuse this flag, safely.
  // Bound all adapter work; failure leaves whatever reservation was written
  // protected. Do not echo a child error's captured output into model context.
  return JSON.parse(execFileSync(command!, [...args, '--ticket', ticket, '--role', l.seat ?? l.name,
    '--session', session, '--verify-writers', ...operation], {
    cwd: l.cwd, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
}

export function beginTicketWorkspace(l: LoopConfig, ticket: string, env: NodeJS.ProcessEnv): TicketWorkspace {
  if (!/^H-\d+$/.test(ticket)) throw new Error('workspace requires an exact claimed ticket');
  // The generation changes on every resume. This ticket-owned identity does
  // not; the allocator retains its immutable base even as lane HEAD advances.
  const session = 'rev-workspace:' + createHash('sha256')
    .update(JSON.stringify([resolve(revHome()), l.name, ticket])).digest('hex');
  const value = invoke(l, ticket, session, ['--begin'], env) as TicketWorkspace;
  if (!value || value.session !== session || typeof value.workspace !== 'string' || !isAbsolute(value.workspace) ||
      typeof value.base !== 'string' || !/^[a-f0-9]{40}$/.test(value.base) || !value.env ||
      Object.keys(value.env).length !== KEYS.length || KEYS.some((key) => typeof value.env[key] !== 'string') ||
      value.env.GP_TICKET !== ticket || value.env.GP_WORKSPACE !== value.workspace || value.env.GP_WORKSPACE_BASE !== value.base ||
      !isAbsolute(value.env.TMPDIR!) || value.env.TMP !== value.env.TMPDIR || value.env.TEMP !== value.env.TMPDIR) {
    throw new Error('invalid workspace allocation receipt; reservation retained');
  }
  return value;
}

export function completeTicketWorkspace(l: LoopConfig, ticket: string, allocation: TicketWorkspace, env: NodeJS.ProcessEnv): void {
  const value = invoke(l, ticket, allocation.session, ['--revision', allocation.base, '--end', 'complete'], env) as { workspace?: string; state?: string };
  if (value?.workspace !== allocation.workspace || value.state !== 'complete') throw new Error('invalid workspace completion receipt');
}
