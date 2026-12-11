import { interruptReceipt, ownInterrupt, type InterruptTarget } from './worker-interrupt.js';
// Runtime shim — the single point where Rev binds to concrete agent CLIs.
// Contract: run one non-interactive session in the loop's cwd; return the exit
// code classified per the ladder (0 clean / 75 transient / 78 apparatus),
// token accounting when the runtime reports it, and the output tail.
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beginTicketWorkspace, completeTicketWorkspace, WorkspaceFailure, workspaceFailureDiagnostic, type TicketWorkspace } from './ticket-workspace.js';
import { DEFAULT_SESSION_INACTIVITY_SECONDS, revHome, tokenLogPath } from './config.js';
import { sessionActivity, wireObject } from './session-activity.js';
import { claudeApiConfig, claudeApiSettings, usesClaudeApi } from './claude-api.js';
import { reserveApiRun, settleApiRun } from './api-allocation.js';
import { recordCodexUsage } from './usage.js';
import { seatMemoryContext } from './seat-memory.js';
import { loopActor, seatName } from './helm.js';
import { authorshipEnv, authorshipPolicy, memoryEnv, memoryPolicy } from './execution-policy.js';
import { instructionDeliveryReport } from './required-context.js';
import { GlobalConfig, LoopConfig, ModelPrice, RunChoice, Runtime, SessionResult, ToolFriction } from './types.js';

// Loop sessions get a clean environment: ambient agent-session variables
// (a parent Claude/Codex session's proxy URLs, session ids, auth-refresh
// hints) must never leak into a spawned runtime — a child inheriting a
// parent session's ANTHROPIC_BASE_URL without its auth reads as logged-out.
export const AMBIENT_SESSION_ENV = /^(CLAUDE|ANTHROPIC|AI_AGENT$|BAGGAGE$|CODEX)/;

/** What joins the seat's composed instructions to the iteration prompt on the
 *  codex path, where both go down one stdin and arrive as ONE message item.
 *  Exported because a reader of the host record has to take that item apart
 *  again: this installation writes the seam, so it is the one legible place to
 *  cut, and a separator spelled twice would drift (R-56, H-3818). On the
 *  claude path there is no seam to write — the prompt goes in on `-p` and the
 *  host keeps it as its own content block. */
export const ITERATION_PROMPT_SEAM = '\n\n--- Iteration prompt ---\n\n';

export function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (AMBIENT_SESSION_ENV.test(k)) continue;
    env[k] = v;
  }
  return env;
}

// Every session commits as its seat (H-787). Author is the machine's own git
// identity at the seat's real cwd — the operator stays responsible for the work —
// and the harness's own model trailer is left alone, because it is true and it
// is the vendors' channel for tool provenance. Committer is git's own field
// for "who made this commit", so `git log --committer=mason` answers that in
// any repo without depending on an agent having read an instruction.
// Both fields are PINNED, and the author one had to become a pin rather than
// a default (H-3898): `GIT_COMMITTER_*` outranks `git -c user.name=`, so that
// command lands on the author instead and replaces the operator in the one field
// nothing queries — 70 such commits across nine repos went unremarked, and
// the memory file written to stop it saw the rate go up. `execution-policy.ts`
// owns the resolution and its states; this is a projection of that record.
// REV_LOOP and REV_CLI travel with every session, not just the mock's: a
// session that has to reach the harness — asking for a redeploy of the fix it
// just landed (H-1046) — needs to name itself and to find the CLI whether or
// not `rev` is on its PATH.
// The claude host offers every session a memory directory of its own and names
// it in the system prompt, derived from the session's REPO ROOT while the
// project setting that closes it is read from the session's own CWD — so a
// seat home under a repo is offered a destination the estate governing that
// repo may deny writes to, and the switch sitting at the root never applies
// (H-3899: 65 days, every crew seat session). The launcher is the one place
// that sees every session of every installation regardless of cwd, so the
// suppression belongs here; the per-cwd settings file is its pair and covers
// the entrypoints no launcher starts (a desk session, a summon). Set for every
// runtime rather than the claude path alone: a claude-named variable is inert
// in a codex session, and a seat whose choices rotate between runtimes would
// otherwise be covered or not depending on which route woke it.
// `execution-policy.ts` owns the resolution and its states — including the
// cwd's own project setting, which is what governs the routes no launcher
// starts — and this is a projection of that record, as the authorship pin is.
export function sessionEnvOverrides(l: LoopConfig): Record<string, string> {
  return {
    ...authorshipEnv(authorshipPolicy(l)),
    ...memoryEnv(memoryPolicy(l)),
    REV_LOOP: l.name,
    REV_CLI: process.argv[1] ?? '',
    ...installationEnv(),
  };
}

export function sessionEnv(l: LoopConfig): NodeJS.ProcessEnv {
  return { ...cleanEnv(), ...sessionEnvOverrides(l) };
}

// `generation` is a pool worker's launch id (H-574): the session's Helmo
// identity carries it, so its writes bind to the claim this launch holds.
export async function runSession(g: GlobalConfig, l: LoopConfig, iterationPrompt: string, model = l.model, choice?: RunChoice, generation?: string, groupFile?: string, claimedTicket?: string, launchId = generation): Promise<SessionResult> {
  // A caller that omits the choice still gets the roster's API limits: an
  // API provider must never launch without its credential and session bounds.
  if (!choice && l.choices?.[0] && usesClaudeApi(l.choices[0])) choice = l.choices[0];
  const runtime = choice?.runtime ?? l.runtime;
  // Apparatus pre-flight, fail closed: never launch a half-instructed agent.
  if (runtime !== 'mock') {
    if (!l.constitution || !existsSync(l.constitution) || statSync(l.constitution).size === 0) {
      return { rc: 78, cls: 'apparatus', outputTail: `constitution missing or empty: ${l.constitution}` };
    }
    for (const s of l.skills ?? []) {
      if (!existsSync(s) || statSync(s).size === 0) return { rc: 78, cls: 'apparatus', outputTail: `skill missing or empty: ${s}` };
    }
    // The files existing is not the question (H-3896): the question is whether
    // what the constitution says the session starts with is in what gets
    // composed. For every launch before 2026-10-31 it was not, and nothing
    // refused — the requirement was prose in the profile and the delivery was
    // a roster field, so a missing body read exactly like a seat that needed
    // nothing. Derived from the constitution the launcher already reads, so a
    // profile's own wording is what binds.
    // On the roster route, deliberately: every launch reaching here is one the
    // supervisor drives from a `[loops.<seat>]` entry, so the declaration
    // exists and an omission in it is a defect to refuse. session-spec is the
    // caller that also describes sessions ad hoc, and it passes that route
    // (H-3912).
    const delivery = instructionDeliveryReport(l, undefined, 'roster');
    // A directive nobody can classify is reported, never silently obeyed and
    // never launched over: the profile has to say which form it is, and the installation's
    // delivery check fails red on it at rest.
    delivery.advisories.forEach((a) => console.error(`rev: required-instruction advisory (H-3896) ${a}`));
    if (delivery.failures.length) {
      return { rc: 78, cls: 'apparatus', outputTail: `required instructions not delivered (H-3896):\n${delivery.failures.join('\n')}` };
    }
  }
  const startedAt = Date.now();
  const execution: SessionExecution = { env: sessionEnv(l), stopped: false, toolFriction: new Set(),
    inactivity: { runtime, seconds: g.session_inactivity_seconds ?? DEFAULT_SESSION_INACTIVITY_SECONDS },
    ...(groupFile && launchId ? { interrupt: { worker: l.name, launch: launchId } } : {}) };
  let workspace: TicketWorkspace | undefined;
  if (l.workspace_runner) {
    // This route is only for preclaimed, journaled work. The loop has already
    // fenced orphan sessions before dispatch; no ticket is inferred from prose.
    if (!claimedTicket || !generation || !groupFile) return { rc: 78, cls: 'apparatus', outputTail: 'workspace runner requires a journaled claimed ticket' };
    try { workspace = beginTicketWorkspace(l, claimedTicket, execution.env); }
    catch (error) {
      return { rc: 78, cls: 'apparatus',
        workspace_failure: error instanceof WorkspaceFailure ? error.kind : 'configuration',
        workspace_refusal: error instanceof WorkspaceFailure ? error.reason : undefined,
        outputTail: workspaceFailureDiagnostic(error, l.name, launchId ?? generation, claimedTicket) };
    }
    execution.env = { ...execution.env, ...workspace.env };
  }
  const dispatch = async (): Promise<SessionResult> => {
    switch (runtime) {
      case 'claude': return runClaude(g, l, iterationPrompt, model, choice, generation, groupFile, startedAt, execution);
      case 'codex': return runCodex(g, l, iterationPrompt, model, choice, generation, groupFile, startedAt, execution);
      case 'mock': return runMock(l, iterationPrompt, model, generation, groupFile, startedAt, execution);
      default: return { rc: 78, cls: 'apparatus', outputTail: `unsupported runtime '${runtime as string}' — add a shim branch` };
    }
  };
  // Exceptions and nonclean returns leave ownership running/protected. A group
  // receipt is cooperative writer proof, not a claim about escaped processes;
  // the collector still applies its independent host/borrower/source checks.
  const dispatched = await dispatch();
  const interruption = execution.interrupt && interruptReceipt(execution.interrupt);
  const result: SessionResult = {
    ...dispatched, ...(execution.toolFriction.size ? { tool_friction: [...execution.toolFriction] } : {}),
    ...(interruption ? { rc: 1, cls: 'failure' as const,
      outputTail: `${dispatched.outputTail}\nExplicit interruption: ${interruption.state}; ${interruption.note}` } : {}),
  };
  if (result.inactivity?.group_absent === false || (workspace && !execution.stopped && !result.inactivity)) {
    return { ...result, workspace_group_pending: true,
      ...(result.cls === 'ok' ? { rc: 1, cls: 'failure' as const } : {}),
      outputTail: result.outputTail + `\n${workspace ? 'Workspace' : 'Launch'} retained: session group absence is unproved.` };
  }
  if (workspace && result.cls === 'ok') {
    try { completeTicketWorkspace(l, claimedTicket!, workspace, sessionEnv(l)); }
    catch { return { ...result, rc: 1, cls: 'failure', outputTail: result.outputTail + '\nWorkspace completion was not confirmed; inspect ownership before retrying.' }; }
  }
  return result;
}

interface InactivityPolicy { runtime: Runtime; seconds: number; }
interface SessionExecution {
  toolFriction: Set<ToolFriction>;
  env: NodeJS.ProcessEnv;
  stopped: boolean;
  interrupt?: InterruptTarget;
  inactivity: InactivityPolicy;
}

const SESSION_OUTPUT_CAP = 128 * 1024 * 1024;

interface ChildOutput {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: NodeJS.ErrnoException;
  overflow?: 'stdout' | 'stderr';
  pid?: number;
  timedOut?: boolean;
  inactive?: boolean;
  groupStopped?: boolean;
}

/** Stream a session so Node never applies spawnSync's fixed pipe buffer. The
 * retained wire response is still bounded: crossing the cap terminates the
 * session and is reported as resource exhaustion, never as ENOENT and never
 * retried (a partially executed agent session is not replayable). */
export function spawnSession(
  command: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; input?: string; timeoutMs?: number; interrupt?: InterruptTarget; inactivity?: InactivityPolicy; toolFriction?: SessionExecution['toolFriction'] },
): Promise<ChildOutput> {
  return new Promise((resolve) => {
    const owner = opts.interrupt ? ownInterrupt(opts.interrupt) : undefined;
    const child = spawn(command, args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'], ...SESSION_GROUP });
    let interruptError: string | undefined;
    let exited = false;
    child.once('exit', () => { exited = true; });
    let termination: 'interrupt' | 'deadline' | 'inactivity' | 'overflow' | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const signalGroup = (signal: NodeJS.Signals) => {
      if (child.pid) { try { process.kill(-child.pid, signal); } catch { /* close and group probe establish outcome */ } }
    };
    const terminate = (why: NonNullable<typeof termination>, grace = 1000) => {
      if (termination || !child.pid) return;
      termination = why;
      clearTimeout(idleTimer);
      signalGroup('SIGTERM');
      killTimer = setTimeout(() => {
        signalGroup('SIGKILL');
        // A descendant that escaped the process group may still hold a pipe.
        // Do not let it prevent close after our own child is reaped.
        child.stdout.destroy();
        child.stderr.destroy();
      }, grace);
    };
    const interruptPoll = owner ? setInterval(() => {
      if (exited || !child.pid || interruptError || termination) return;
      try {
        if (owner.poll()) terminate('interrupt', 250);
      } catch (e) { interruptError = String(e); }
    }, 50) : undefined;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    // The API's absolute deadline cannot be extended by activity.
    const timer = opts.timeoutMs === undefined ? undefined : setTimeout(() => terminate('deadline'), opts.timeoutMs);
    const inactivity = opts.inactivity;
    if (inactivity) idleTimer = setTimeout(() => terminate('inactivity'), inactivity.seconds * 1000);
    const activity = inactivity && sessionActivity(inactivity.runtime, () => {
      if (!termination) idleTimer?.refresh();
    }, opts.toolFriction && ((cause) => opts.toolFriction!.add(cause)));
    let outBytes = 0;
    let errBytes = 0;
    let overflow: ChildOutput['overflow'];
    let launchError: NodeJS.ErrnoException | undefined;
    const retain = (which: 'stdout' | 'stderr', chunk: Buffer) => {
      if (overflow || termination === 'inactivity') return;
      const next = (which === 'stdout' ? outBytes : errBytes) + chunk.length;
      if (next > SESSION_OUTPUT_CAP) {
        overflow = which;
        terminate('overflow');
        return;
      }
      if (which === 'stdout') { outBytes = next; out.push(chunk); activity?.(chunk); } else { errBytes = next; err.push(chunk); }
    };
    child.stdout.on('data', (b: Buffer) => retain('stdout', b));
    child.stderr.on('data', (b: Buffer) => retain('stderr', b));
    child.on('error', (e: NodeJS.ErrnoException) => { launchError = e; });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearTimeout(idleTimer);
      clearInterval(interruptPoll);
      const groupStopped = owner || termination === 'inactivity' ? endSessionGroup(child.pid) : undefined;
      if (owner) {
        try { owner.finish(groupStopped === true && !interruptError); }
        catch { /* no receipt is an honest timeout, never confirmation */ }
      }
      resolve({
        status, signal, overflow, timedOut: termination === 'deadline', inactive: termination === 'inactivity',
        error: launchError, pid: child.pid, groupStopped,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
    child.stdin.on('error', () => { /* child exit is reported by close */ });
    child.stdin.end(opts.input);
  });
}

function inactivityResult(execution: SessionExecution, groupAbsent: boolean, extra: Partial<SessionResult> = {}): SessionResult {
  const limit_seconds = execution.inactivity.seconds;
  return {
    rc: 1, cls: 'failure',
    outputTail: `No model or tool event for ${limit_seconds}s. Session process group ${groupAbsent ? 'terminated' : 'absence unproved'}.`,
    ...extra,
    inactivity: { limit_seconds, group_absent: groupAbsent },
  };
}

// Sessions get exactly the roster's MCP surface: Helm (with this loop's actor
// identity) plus any extra servers the loop declares. Each adapter serializes
// this one record its CLI's way and keeps ambient user-scope servers out.
export function mcpServers(g: GlobalConfig, l: LoopConfig, model: string, session?: string, generation?: string): Record<string, Record<string, unknown>> {
  const helmEnv: Record<string, string> = { ...installationEnv(), HELMO_ACTOR: JSON.stringify(loopActor(l, model, session, generation)) };
  if (g.helmo_db) helmEnv['HELMO_DB'] = g.helmo_db;
  const servers: Record<string, Record<string, unknown>> = {
    helmo: { command: 'node', args: [g.helmo_mcp_server], env: helmEnv },
  };
  if (l.mcp_extra && existsSync(l.mcp_extra)) {
    Object.assign(servers, (JSON.parse(readFileSync(l.mcp_extra, 'utf8')) as { mcpServers?: Record<string, Record<string, unknown>> }).mcpServers ?? {});
  }
  return servers;
}

function installationEnv(): Record<string, string> {
  const keys = ['HELMO_BINDING', 'HELMO_REQUIRE_BINDING', 'HELMO_INSTALLATION', 'HELMO_HOME', 'HELMO_DB', 'ROADMAP_HOME', 'ROADMAP_DB', 'REV_HOME', 'INSTALLATION_RELEASE'] as const;
  return Object.fromEntries(keys.flatMap((key) => process.env[key] ? [[key, process.env[key]!]] : []));
}

function writeMcpConfig(g: GlobalConfig, l: LoopConfig, dir: string, model: string, generation?: string): string {
  const path = join(dir, 'mcp.json');
  writeFileSync(path, JSON.stringify({ mcpServers: mcpServers(g, l, model, undefined, generation) }));
  return path;
}

// TOML basic-string escaping for the codex `-c` override. Values reaching this
// carry JSON (the Helmo actor), so quotes and backslashes are the normal case.
export function tomlString(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t').replace(/[\u0000-\u0008\u000b-\u001f]/g, '')}"`;
}

function tomlValue(v: unknown): string {
  if (typeof v === 'string') return tomlString(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return `[${v.map(tomlValue).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.entries(v as Record<string, unknown>).map(([k, val]) => `${k}=${tomlValue(val)}`).join(',')}}`;
  }
  return '""';
}

/** The whole-table `mcp_servers={...}` override: codex's equivalent of
 *  --strict-mcp-config, since replacing the table drops ambient user-scope
 *  servers. Every server gets tools auto-approved — a headless session runs
 *  under `approval_policy = never`, where an unapproved MCP call hard-fails
 *  instead of prompting (verified against codex 0.150.1, H-479). */
export function codexMcpArg(servers: Record<string, Record<string, unknown>>): string {
  const withApproval = Object.fromEntries(
    Object.entries(servers).map(([name, s]) => [name, { default_tools_approval_mode: 'auto', ...s }]),
  );
  return `mcp_servers=${tomlValue(withApproval)}`;
}

function logTokens(l: LoopConfig, model: string, tokens?: number, cost?: number, runtime = l.runtime, startedAt = Date.now()): void {
  try {
    const duration = Math.max(1, Date.now() - startedAt);
    appendFileSync(
      tokenLogPath(),
      `${new Date().toISOString()} loop=${l.name} runtime=${runtime} model=${model} tokens=${tokens ?? '?'} cost_usd=${cost ?? '?'} duration_ms=${duration}\n`,
    );
  } catch {
    /* metering must never affect the run */
  }
}

// Every session runs in its OWN process group (H-467). Without this the agent
// CLI shares the group of the loop and the supervisor above it, and a
// group-directed signal — launchd stopping the job, systemd killing the
// cgroup, a Ctrl-C or hangup on a shell-started fleet — lands on the agent
// mid-turn. The loop's careful signal deferral protects nothing then: the
// session dies rc=143 after its file writes and before its Helmo close, and
// the next iteration finds artifacts nobody's ticket accounts for. Detached,
// the signal reaches only the loop process, which defers past the in-flight
// session exactly as the drain is documented to. The cost is deliberate: a
// SIGKILLed loop leaves its session running to completion as an orphan —
// one session's tokens, spent finishing and closing its own work. The one
// place that cost is NOT paid is the supervisor's drain escalation, which
// ends the group itself: past the grace the session has had its finishing
// time, and letting it run means a second session for the same seat when the
// fleet comes back (H-1089).
const SESSION_GROUP = { detached: true } as const;

/** Process-group leaders among a pid's direct children — the detached session
 *  groups this shim started, and nothing else. A child that shares its parent's
 *  group is deliberately skipped: signalling THAT group would reach the loop and
 *  the supervisor above it, which is the broadcast H-467 exists to prevent. The
 *  supervisor reads this to end a session with the loop it belongs to (H-1089). */
export function sessionGroupsOf(pid: number | undefined): number[] {
  if (!pid || process.platform === 'win32') return [];
  const groups: number[] = [];
  try {
    for (const line of execFileSync('ps', ['-eo', 'pid=,ppid=,pgid='], { encoding: 'utf8' }).split('\n')) {
      const [p, pp, pg] = line.trim().split(/\s+/).map(Number);
      if (p && pp === pid && p === pg) groups.push(p);
    }
  } catch {
    /* ps unavailable: no group is better than a wrong one */
  }
  return groups;
}

// End one detached session group: TERM for a short grace, then KILL to bound it.
// Two callers, both narrow. Here, after a CLI has returned, to sweep background
// children it left behind — if the loop dies while awaiting the session this
// code never runs, and H-467's close-out protection stays intact. And from the
// supervisor's drain escalation, where the loop is being SIGKILLed anyway and
// the session must not outlive it.
export function endSessionGroup(pid: number | undefined, io: {
  platform: NodeJS.Platform;
  kill: (group: number, signal: NodeJS.Signals | 0) => unknown;
  pause: (ms: number) => unknown;
} = {
  platform: process.platform,
  kill: (group: number, signal: NodeJS.Signals | 0) => process.kill(group, signal),
  pause: (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
}): boolean {
  // This receipt may authorize a workspace reservation's completion. Only
  // ESRCH establishes absence; a denied probe is unknown and cannot authorize
  // either release or signals. Sending KILL is not proof that it has landed.
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || io.platform === 'win32') return false;
  const group = -pid;
  const probe = (): 'present' | 'absent' | 'unknown' => {
    try { io.kill(group, 0); return 'present'; }
    catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH' ? 'absent' : 'unknown'; }
  };
  const signal = (value: NodeJS.Signals): boolean => {
    try { io.kill(group, value); return true; }
    catch { return false; }
  };
  const wait = (): boolean => {
    for (let waited = 0; waited <= 1000; waited += 25) {
      const state = probe();
      if (state !== 'present') return state === 'absent';
      if (waited < 1000) io.pause(25);
    }
    return false;
  };
  const state = probe();
  if (state !== 'present') return state === 'absent';
  if (!signal('SIGTERM')) return probe() === 'absent';
  if (wait()) return true;
  // Recheck before escalation: an EPERM during the grace is still unknown.
  const afterGrace = probe();
  if (afterGrace !== 'present') return afterGrace === 'absent';
  if (!signal('SIGKILL')) return probe() === 'absent';
  return wait();
}

// A journaled launch's session writes its own group id before it becomes the
// CLI (H-685). A loop SIGKILLed mid-session cannot finish its journal; the next
// process reads this file to tell whether that session is still running before
// it launches a replacement in the same workspace. Detached, so the shell leads the group
// and exec keeps its pid. A CLI exec cannot find exits 126/127 here instead of
// surfacing as a spawn error, so callers read those as apparatus too.
function sessionArgv(cmd: string, args: string[], groupFile?: string): [string, string[]] {
  return groupFile ? ['/bin/sh', ['-c', 'echo $$ > "$0" && exec "$@"', groupFile, cmd, ...args]] : [cmd, args];
}
/** The signal that ended a session, whether it reached the CLI directly or a
 *  wrapping shell reported it as 128+n (143 SIGTERM, 137 SIGKILL). */
export const interruptedBy = (res: { signal: NodeJS.Signals | null; status: number | null }): string | null =>
  res.signal ?? (res.status === 143 ? 'SIGTERM' : res.status === 137 ? 'SIGKILL' : null);
const unrunnable = (res: { error?: Error; status: number | null; stderr?: string | null }, groupFile?: string): string | null =>
  res.error ? res.error.message : groupFile && (res.status === 126 || res.status === 127) ? (res.stderr ?? '').trim().slice(0, 300) : null;

/** The framing written before each appended skill — real bytes in the prompt
 *  that belong to no file. Exported because the Team page measures the prompt
 *  `systemPrompt` composes and used to count only the files, so its "byte for
 *  byte" total was short by every header (H-3009). A lookalike string there
 *  would be the same omission with a number on it, so there is one. */
export const skillHeader = (path: string): string => `\n\n--- Skill: ${path} ---\n\n`;

// The system prompt a session carries: the constitution, then each roster
// skill whole, then the seat's bounded memory index. The rest of the corpus
// stays on disk for the session to look up when relevant.
export function systemPrompt(l: LoopConfig): string {
  const parts = [readFileSync(l.constitution, 'utf8')];
  for (const s of l.skills ?? []) parts.push(`${skillHeader(s)}${readFileSync(s, 'utf8')}`);
  const memory = sessionMemory(l);
  if (memory) parts.push(memory.framing, memory.index ?? '');
  return parts.join('');
}

export function sessionMemory(l: LoopConfig) {
  return seatMemoryContext(l.memory_dir, revHome(), seatName(l));
}

/** Everything Rev decides about a session before a CLI is invoked, as data.
 *  `runClaude` below spends this on a spawn; a second consumer — the Meetings
 *  room, where the operator types instead of the queue (H-1152) — spends it on an
 *  Agent SDK session. One composition, so a seat's meeting and its loop cannot
 *  drift apart: same cwd, same skills, same Helm identity, same clean env. */
export interface SessionSpec {
  seat: string;
  in_roster: boolean;         // false when the caller supplied cwd/constitution for a seat with no loop
  runtime: Runtime;
  model: string;
  cwd: string;
  constitution: string;
  skills: string[];
  system_prompt: string;      // the same bytes runClaude writes to --append-system-prompt-file
  mcp_servers: Record<string, Record<string, unknown>>;
  actor: object;              // the Helm identity inside mcp_servers.helmo, spelled out for the caller
  // Only what Rev SETS. The caller's own environment is deliberately absent:
  // sessionEnv() copies this process's variables, and a spec is printed to
  // stdout. The rule for the rest is env_strip — drop every name matching it,
  // then apply these.
  env: Record<string, string>;
  env_strip: string;
  flags: { strict_mcp_config: boolean; dangerously_skip_permissions: boolean };
}

export function sessionSpec(
  g: GlobalConfig, l: LoopConfig, opts: { model?: string; session?: string; in_roster?: boolean; choice?: RunChoice } = {},
): SessionSpec {
  const choice = opts.choice ?? l.choices?.[0];
  if (choice && usesClaudeApi(choice)) throw new Error('Claude API providers require the Rev launcher; session-spec consumers do not enforce their credential and session limits.');
  const model = opts.model ?? l.model;
  return {
    seat: l.name,
    in_roster: opts.in_roster ?? true,
    runtime: l.runtime,
    model,
    cwd: l.cwd,
    constitution: l.constitution,
    skills: l.skills ?? [],
    system_prompt: systemPrompt(l),
    mcp_servers: mcpServers(g, l, model, opts.session),
    actor: loopActor(l, model, opts.session),
    env: sessionEnvOverrides(l),
    env_strip: AMBIENT_SESSION_ENV.source,
    flags: { strict_mcp_config: true, dangerously_skip_permissions: true },
  };
}

async function runClaude(g: GlobalConfig, l: LoopConfig, prompt: string, model: string, choice: RunChoice | undefined, generation: string | undefined, groupFile: string | undefined, startedAt: number, execution: SessionExecution): Promise<SessionResult> {
  const scratch = mkdtempSync(join(tmpdir(), 'rev-'));
  try {
    // Opt-in Claude API billing: only a provider whose config names an
    // api_key_helper takes this path; every other claude choice is unchanged.
    let api;
    try { api = claudeApiConfig(choice ?? { runtime: 'claude' }); }
    catch (e) { return { rc: 78, cls: 'apparatus', outputTail: String(e) }; }
    let key = '';
    let deadline: number | undefined;
    const extraArgs: string[] = [];
    if (api) {
      deadline = Math.min(startedAt + api.timeout_seconds * 1000, api.stop_at ? Date.parse(api.stop_at) : Infinity);
      if (deadline <= Date.now()) return { rc: 78, cls: 'apparatus', outputTail: 'Claude API session deadline has passed' };
      // Resolve once before launch: a failed/empty helper must never fall back
      // to a logged-in subscription. Never expose helper stdout or stderr.
      try {
        key = execFileSync('/bin/sh', ['-c', api.api_key_helper], {
          cwd: l.cwd, env: execution.env, encoding: 'utf8',
          timeout: Math.min(5000, deadline - Date.now()), maxBuffer: 16384, stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
        if (!key || /\s/.test(key)) throw new Error('invalid key');
      } catch { return { rc: 78, cls: 'apparatus', outputTail: 'Claude API credential helper failed or returned an invalid key; no session launched' }; }
      extraArgs.push('--settings', JSON.stringify(claudeApiSettings(api)), '--max-budget-usd', String(api.max_budget_usd), '--max-turns', String(api.max_turns));
    }
    const redact = (s: string): string => (key ? s.split(key).join('[REDACTED]') : s).replace(/sk-ant-[A-Za-z0-9_-]+/g, '[REDACTED]');
    const mcpConfig = writeMcpConfig(g, l, scratch, model, generation);
    let systemFile = l.constitution;
    if (l.skills?.length || l.memory_dir) {
      systemFile = join(scratch, 'system.md');
      writeFileSync(systemFile, systemPrompt(l));
    }
    const [command, args] = sessionArgv('claude', [
        '-p', prompt,
        '--model', model,
        '--append-system-prompt-file', systemFile,
        '--strict-mcp-config', '--mcp-config', mcpConfig,
        '--dangerously-skip-permissions',
        '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
        ...extraArgs,
      ], groupFile);
    if (deadline !== undefined && deadline <= Date.now()) return { rc: 78, cls: 'apparatus', outputTail: 'Claude API session deadline has passed' };
    let admission;
    if (api?.allocation_file) {
      try { admission = reserveApiRun(api.allocation_file, l.name, choice!.provider, api); }
      catch { return { rc: 78, cls: 'apparatus', outputTail: 'Claude API allocation admission refused; inspect allocation receipts before resuming' }; }
    }
    // Receipt validation may take time; never dispatch past the absolute window.
    if (deadline !== undefined && deadline <= Date.now()) return { rc: 78, cls: 'apparatus', outputTail: 'Claude API session deadline has passed; any reservation remains held' };
    const res = await spawnSession(command, args, { cwd: l.cwd, env: execution.env, interrupt: execution.interrupt, inactivity: execution.inactivity, toolFriction: execution.toolFriction, timeoutMs: deadline === undefined ? undefined : deadline - Date.now() });
    const groupStopped = res.groupStopped ?? endSessionGroup(res.pid);
    execution.stopped = groupStopped && !res.signal && !res.timedOut && !res.overflow;
    res.stdout = redact(res.stdout);
    res.stderr = redact(res.stderr);
    const { result: final, sessionId } = parseClaudeEvents(res.stdout);
    if (res.inactive) {
      logTokens(l, model, undefined, undefined, 'claude', startedAt);
      const failure = inactivityResult(execution, groupStopped, { provider_session_id: sessionId });
      return admission ? { ...failure, rc: 78, cls: 'apparatus',
        outputTail: failure.outputTail + ' Claude API usage is unknown and the reservation is held for reconciliation.' } : failure;
    }
    if (res.timedOut) {
      logTokens(l, model, undefined, undefined, 'claude', startedAt);
      const interrupted = interruptedBy(res);
      const ending = interrupted ? ` (${interrupted})` : '';
      // A session the deadline killed did start and may have done work, so it
      // is not an apparatus fault: it retries under the failure cap and keeps
      // its claim. A held allocation reservation still fails closed, because
      // no further run is admitted until that usage is reconciled.
      if (admission) return { rc: 78, cls: 'apparatus', outputTail: `Claude API session deadline reached${ending}; usage is unknown and the reservation is held for reconciliation` };
      return { rc: 1, cls: 'failure', outputTail: `Claude API session deadline reached after ${api!.timeout_seconds}s${ending}; usage is unknown and requires reconciliation` };
    }
    const claudeUnrunnable = unrunnable(res, groupFile);
    if (claudeUnrunnable !== null) return {
      rc: 78,
      cls: 'apparatus',
      outputTail: res.error
        ? `claude CLI launch ${res.error.code ?? 'failed'}: ${claudeUnrunnable}`
        : `claude CLI not runnable: ${claudeUnrunnable}`,
    };
    if (res.overflow) return { rc: 78, cls: 'apparatus', outputTail: `claude output resource limit: ${res.overflow} exceeded ${SESSION_OUTPUT_CAP} bytes` };
    if (admission) {
      try {
        const receipt = final;
        if (res.signal || typeof receipt?.total_cost_usd !== 'number' || !Number.isFinite(receipt.total_cost_usd) || receipt.total_cost_usd < 0) throw new Error('unknown usage');
        settleApiRun(admission, receipt.total_cost_usd);
      } catch {
        return { rc: 78, cls: 'apparatus', outputTail: 'Claude API usage receipt missing, invalid or not durably settled; reservation retained for reconciliation' };
      }
    }
    let tokens: number | undefined, cost: number | undefined, tail = '';
    const providerSessionId = final?.session_id ?? sessionId;
    if (final) {
      const j = final;
      // Transient-API detection: a 429 (usage window exhausted) or 529
      // (overloaded) is a park-and-retry condition, never a failure.
      if (j.api_error_status === 429 || j.api_error_status === 529) {
        // Keep what the response said. Reducing this to "API 429" threw away
        // the one thing that distinguishes a rate limit from an exhausted
        // quota — and which quota, and when it resets. On 2026-08-26 that gap
        // cost three loops 34-42 hours of silence (H-402).
        const message = String(j.result ?? '').slice(0, 2000);
        return {
          rc: 75,
          cls: 'transient',
          limit: { status: j.api_error_status, message },
          outputTail: `API ${j.api_error_status}${message ? `: ${message}` : ''}`,
        };
      }
      tokens = (j.usage?.input_tokens ?? 0) + (j.usage?.output_tokens ?? 0);
      cost = j.total_cost_usd;
      tail = j.result ?? (Array.isArray(j.errors) ? j.errors.filter((e) => typeof e === 'string').join('\n') : '');
      // claude can exit 0 with is_error:true (e.g. auth failure) — never let
      // that pass as a clean iteration.
      if (j.is_error && res.status === 0) {
        logTokens(l, model, tokens, cost, 'claude', startedAt);
        return { rc: 1, cls: 'failure', tokens, cost_usd: cost, outputTail: tail.slice(-4000), provider_session_id: providerSessionId };
      }
    } else {
      logTokens(l, model, undefined, undefined, 'claude', startedAt);
      // A session interrupted mid-turn may have streamed activity but no
      // final result. It started and may have done work, so like
      // the deadline kill (H-1773) it is a failure under the retry cap, never
      // an apparatus fault that blocks the loop and says it never started (H-2071).
      const interrupted = interruptedBy(res);
      if (interrupted) return { rc: 1, cls: 'failure', provider_session_id: providerSessionId, outputTail: `claude session interrupted by ${interrupted} before its final result; it may already have done work\n${res.stderr.slice(-3500)}` };
      return { rc: 78, cls: 'apparatus', provider_session_id: providerSessionId, outputTail: `claude returned no valid final stream result\n${res.stderr.slice(-3500)}` };
    }
    logTokens(l, model, tokens, cost, 'claude', startedAt);
    const rc = res.status ?? 1;
    return { rc, cls: rc === 0 ? 'ok' : 'failure', tokens, cost_usd: cost, outputTail: `${tail}\n${res.stderr ?? ''}`.slice(-4000), provider_session_id: providerSessionId };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

interface ClaudeResult {
  session_id?: string;
  api_error_status?: number;
  usage?: { input_tokens?: number; output_tokens?: number };
  total_cost_usd?: number;
  result?: string;
  is_error?: boolean;
  errors?: string[];
}

export function parseClaudeEvents(stdout: string): { result?: ClaudeResult; sessionId?: string } {
  let result: ClaudeResult | undefined;
  let sessionId: string | undefined;
  for (const line of stdout.split('\n')) {
    const event = wireObject(line);
    if (event?.type === 'system' && event.subtype === 'init' && typeof event.session_id === 'string') sessionId = event.session_id;
    if (event?.type === 'result') result = event as ClaudeResult;
  }
  return { result, sessionId };
}

// What one codex exec --json run said, reduced to what rev needs. Pure, so the
// wire format is tested without a CLI or tokens.
export interface CodexRun {
  threadId?: string;                  // keys the rollout file that carries rate_limits
  tail: string;                       // last agent message
  usage?: { input: number; cached: number; output: number };
  turnCompleted: boolean;             // codex can exit 0 without finishing a turn — never trust rc alone
  failure?: string;                   // turn.failed / error message, when one arrived
  malformedEvents: number;            // JSON-looking lines that were truncated or invalid
}

export function parseCodexEvents(stdout: string): CodexRun {
  const run: CodexRun = { tail: '', turnCompleted: false, malformedEvents: 0 };
  for (const line of stdout.split('\n')) {
    const e = wireObject(line);
    if (!e) {
      if (line.trimStart().startsWith('{')) run.malformedEvents++;
      continue;
    }
    const type = String(e['type'] ?? '');
    if (type === 'thread.started') run.threadId = String(e['thread_id'] ?? '') || undefined;
    if (type === 'item.completed') {
      const item = e['item'] as { type?: string; text?: string } | undefined;
      if (item?.type === 'agent_message' && item.text) run.tail = item.text;
    }
    if (type === 'turn.completed') {
      run.turnCompleted = true;
      const u = (e['usage'] ?? {}) as Record<string, number>;
      run.usage = {
        input: u['input_tokens'] ?? 0,
        cached: u['cached_input_tokens'] ?? 0,
        output: (u['output_tokens'] ?? 0) + (u['reasoning_output_tokens'] ?? 0),
      };
    }
    if (type === 'turn.failed' || type === 'error') {
      run.failure = String((e['error'] as { message?: string } | undefined)?.message ?? e['message'] ?? 'unknown error');
    }
  }
  return run;
}

// A plan-auth CLI reports no dollar cost, but the burn breaker and spend
// write-back are calibrated in USD — so codex spend is priced notionally from
// the roster's per-model prices. Cached input gets the standard 90% discount
// unless the roster prices it explicitly.
export function notionalCost(usage: { input: number; cached: number; output: number }, price?: ModelPrice): number | undefined {
  if (!price) return undefined;
  const cachedRate = price.cached_input ?? price.input / 10;
  const usd = ((usage.input - usage.cached) * price.input + usage.cached * cachedRate + usage.output * price.output) / 1_000_000;
  return Math.round(usd * 1e6) / 1e6;
}

const CODEX_LIMIT = /rate.?limit|too many requests|quota|usage.?limit|\b429\b|\boverloaded\b/i;

/** The full argv for one codex run. Pure, so the flag set is tested without a
 *  CLI. `--ignore-user-config` is the hermetic fleet home (H-520): fleet
 *  behavior must not change when the operator tweaks the desk config — the
 *  reasoning-effort, notify, and plugin settings in ~/.codex/config.toml all
 *  stay out, while auth.json and session rollouts are unaffected (verified on
 *  codex-cli 0.150.1; an earlier belief that this flag broke -c MCP servers
 *  was a misread — that failure was a malformed HELMO_ACTOR). Repository hooks
 *  are still loaded; unattended fleet runs explicitly trust their reviewed
 *  definitions instead of waiting on an interactive trust prompt. Everything a
 *  fleet run needs arrives as explicit -c overrides: the MCP table, then the
 *  provider's [providers.<name>.config] entries — reasoning effort today,
 *  custom endpoints (model_providers) when a provider needs one. */
export function codexArgs(model: string, mcpArg: string, config?: Record<string, unknown>): string[] {
  return [
    'exec', '--json', '--skip-git-repo-check', '--ignore-user-config',
    '--dangerously-bypass-hook-trust',
    '--dangerously-bypass-approvals-and-sandbox',
    '--model', model,
    '-c', mcpArg,
    ...Object.entries(config ?? {}).flatMap(([k, v]) => ['-c', `${k}=${tomlValue(v)}`]),
    '-',
  ];
}

/** Why Rev failed a codex run, in one line: the exit status, whether the turn
 *  completed, and codex's own error event when there was one. */
export function codexFailureLine(status: number | null, run: CodexRun): string {
  return `rev: codex failed — exit ${status ?? 'none'}, turn ${run.turnCompleted ? 'completed' : 'not completed'}` +
    (run.failure ? `, error event: ${run.failure.slice(0, 500)}` : '') +
    (run.malformedEvents ? `, malformed/truncated events: ${run.malformedEvents}` : '') + '\n';
}

async function runCodex(g: GlobalConfig, l: LoopConfig, prompt: string, model: string, choice: RunChoice | undefined, generation: string | undefined, groupFile: string | undefined, startedAt: number, execution: SessionExecution): Promise<SessionResult> {
  // Same contract as runClaude, codex's way: prompt via stdin (a constitution
  // in argv is world-readable via ps and bumps into argv limits), MCP via the
  // whole-table -c override, results from the --json event stream. Approvals
  // and sandbox off matches the claude posture — one permission story per
  // fleet, whichever CLI runs the iteration.
  const [command, args] = sessionArgv('codex', codexArgs(model, codexMcpArg(mcpServers(g, l, model, undefined, generation)), choice?.config), groupFile);
  const res = await spawnSession(
    command,
    args,
    {
      cwd: l.cwd,
      env: execution.env,
      interrupt: execution.interrupt,
      inactivity: execution.inactivity,
      toolFriction: execution.toolFriction,
      input: `${systemPrompt(l)}${ITERATION_PROMPT_SEAM}${prompt}`,
    },
  );
  const groupStopped = res.groupStopped ?? endSessionGroup(res.pid);
  execution.stopped = groupStopped && !res.signal && !res.timedOut && !res.overflow;
  const codexUnrunnable = unrunnable(res, groupFile);
  if (codexUnrunnable !== null) return {
    rc: 78,
    cls: 'apparatus',
    outputTail: res.error
      ? `codex CLI launch ${res.error.code ?? 'failed'}: ${codexUnrunnable}`
      : `codex CLI not runnable: ${codexUnrunnable}`,
  };
  if (res.overflow) return { rc: 78, cls: 'apparatus', outputTail: `codex output resource limit: ${res.overflow} exceeded ${SESSION_OUTPUT_CAP} bytes` };
  const run = parseCodexEvents(res.stdout ?? '');
  const tokens = run.usage ? run.usage.input + run.usage.output : undefined;
  const cost = run.usage ? notionalCost(run.usage, choice?.prices?.[model]) : undefined;
  logTokens(l, model, tokens, cost, 'codex', startedAt);
  recordCodexUsage(run.threadId); // freshest cap standing, straight off this run's rollout
  if (res.inactive) return inactivityResult(execution, groupStopped, { tokens, cost_usd: cost, provider_session_id: run.threadId });

  // Transient detection: codex reports limits as failure text, not a status
  // field — keep the message whole for limitDecide (the H-402 rule).
  const limitText = run.failure && CODEX_LIMIT.test(run.failure) ? run.failure : res.status !== 0 && CODEX_LIMIT.test(res.stderr ?? '') ? (res.stderr ?? '') : null;
  if (limitText) {
    const message = limitText.slice(0, 2000);
    return { rc: 75, cls: 'transient', limit: { status: 429, message }, tokens, cost_usd: cost, outputTail: `API limit: ${message}`, provider_session_id: run.threadId };
  }

  // rc 0 without a completed turn is a documented codex wart (openai/codex
  // #19309): treat it as the failure it is.
  const rc = res.status === 0 && (!run.turnCompleted || run.failure) ? 1 : (res.status ?? 1);
  // A failing run that still sent an agent message used to show only that
  // message, so the reason Rev failed it was unrecoverable (H-2164).
  const why = rc === 0 ? '' : codexFailureLine(res.status, run);
  const tail = `${run.tail || run.failure || ''}\n${why}${res.stderr ?? ''}`.slice(-4000);
  return { rc, cls: rc === 0 ? 'ok' : 'failure', tokens, cost_usd: cost, outputTail: tail, provider_session_id: run.threadId };
}

// Mock runtime: runs a shell command with the loop's identity in env. Exists so
// the harness itself is testable (and installs verifiable) without an agent CLI
// or tokens. The command's exit code flows through the ladder unchanged, so
// tests can exercise every failure class.
async function runMock(l: LoopConfig, prompt: string, model: string, generation: string | undefined, groupFile: string | undefined, startedAt: number, execution: SessionExecution): Promise<SessionResult> {
  if (!l.mock_cmd) return { rc: 78, cls: 'apparatus', outputTail: "mock runtime requires 'mock_cmd' in the roster" };
  // Exercise the same async lifetime as real CLIs: a synchronous mock hides
  // signals delivered while the runner is awaiting its session.
  const res = await spawnSession(...sessionArgv('bash', ['-c', l.mock_cmd], groupFile), {
    cwd: l.cwd,
    interrupt: execution.interrupt,
    inactivity: execution.inactivity,
    env: { ...execution.env, REV_PROMPT: prompt, REV_MODEL: model, HELMO_ACTOR: JSON.stringify(loopActor(l, model, undefined, generation)) },
  });
  const groupStopped = res.groupStopped ?? endSessionGroup(res.pid);
  execution.stopped = groupStopped && !res.signal && !res.timedOut && !res.overflow;
  if (res.inactive) return inactivityResult(execution, groupStopped);
  const rc = res.status ?? 1;
  const cls = rc === 0 ? 'ok' : rc === 75 ? 'transient' : rc === 78 ? 'apparatus' : 'failure';
  // Mock sessions can report usage the way real runtimes do, so the metering
  // and spend write-back paths are testable without an agent CLI:
  //   echo "rev-mock-usage tokens=1200 cost_usd=0.25"
  const usage = /rev-mock-usage tokens=(\d+)(?: cost_usd=([\d.]+))?/.exec(res.stdout ?? '');
  const tokens = usage ? Number(usage[1]) : undefined;
  const cost = usage?.[2] ? Number(usage[2]) : undefined;
  if (usage) logTokens(l, model, tokens, cost, l.runtime, startedAt);
  return { rc, cls, tokens, cost_usd: cost, outputTail: `${res.stdout ?? ''}${res.stderr ?? ''}`.slice(-4000) };
}
