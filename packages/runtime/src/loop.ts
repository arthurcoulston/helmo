// The single-loop driver: wake on the Helm cursor, spawn one session, classify
// the outcome through the ladder, idle or halt. v0 runs one loop in the
// foreground; the multi-loop supervisor is the next milestone.
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir, tokenLogPath } from './config.js';
import { LaunchAdmission, LaunchClaim, WakeCheck, WorkstreamInfo, actorActivity, actorSelfSpend, actorTickets, dispatchRoadmapReady, escalateBlocked, escalateSilentDeclines, launchAdmit, launchClaim, launchId, launchQuarantine, launchReceipt, launchRevalidate, openEscalation, poolWorker, readyTicketIds, recordRuntimeFriction, recordSpend, releaseClaim, releaseSetMoved, scopeLabel, seatHolds, seatId, seatName, seatStreams, ticketState, ticketStatus, wakeCheck, withoutHolds, workstreamInfo } from './helm.js';
import { burnWindow, markBurnFloor, recentCosts } from './burn.js';
import { exhaustedLimit, pollUsage, readCodexUsage, readingMaxAgeMs, readUsage, refreshCodexUsage, refreshFor, usageForModel } from './usage.js';
import { anomalyDecide, capacityDecide, planPointsConsumed } from './capacity.js';
import { choiceExhausted, selectRun } from './routing.js';
import { usesClaudeApi } from './claude-api.js';
import { raiseWedgeAlarm, recordInactivity, wedgeDecide, type InactivityClaim } from './health.js';
import { breakerDecide, declineDecide, ladderDecide, routedDeclines, limitDecide, probeDecide, rollingMean, foreignHolds, foreignHoldsReason, velocityToPause, wakeDecide, type ForeignHold } from './ladder.js';
import { logEvent, occupiedPid, paceAutoRelease, pidAlive, runningStamp, sClear, sGet, sHas, sOwner, sReleaseOwned, sSet, sSetOwned, sValue, streak, streakMap, streakMapSet, streakReset } from './sentinels.js';
import { ancestryBroken, ancestryStamp } from './ancestry.js';
import { SEAT_MEMORY_WORK_PROMPT } from './seat-memory.js';
import { TICKET_WORKSPACE_PROMPT } from './ticket-workspace.js';
import { runSession } from './shim.js';
import { GlobalConfig, LoopConfig, RunChoice } from './types.js';
import { checkOnSettle } from './context-coverage.js';
import { attachSettlement, launchAssociation, recordStartupContext } from './startup-context.js';
import { workingTreeInstructions } from './team.js';
import { ITERATION_PROMPT_OPENING } from './summon-trace.js';
import { launchGroupFile, launchSessionRunning, readLaunch, recordLaunchAdmission, recordLaunchClaim, recordLaunchDispatch, recordLaunchIntent, recordLaunchSession, recordLaunchTouched, settleLaunch, unsettledLaunches } from './launch-journal.js';
import { commandName } from './command-name.js';
import { claimedWorkPrompt } from './claimed-work-prompt.js';

const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
const HALTS = ['STOP', 'HOLD', 'BLOCKED'] as const;
const WORKSPACE_RETRY_MS = 30_000;

// A retained claim can be waiting on a local process nobody writes to Work
// about. Persist the retry with the idle cursor (first two lines unchanged).
// No readiness signal is needed from the local process, but Work must still
// confirm exact ownership and executable state before the timer can wake it.
const CLAIM_RETRY_SECONDS = [120, 240, 480, 960, 1920, 3600] as const;
type ClaimRetry = { ticket: string; step: number; due: number };

function idleClaimRetry(idle: string): ClaimRetry | undefined {
  const match = /^claim-retry (H-\d+) (\d+) (\d+)$/.exec(idle.split('\n')[2] ?? '');
  if (!match) return;
  const step = Number(match[2]);
  const due = Number(match[3]);
  if (step < CLAIM_RETRY_SECONDS.length && Number.isSafeInteger(due)) return { ticket: match[1]!, step, due };
}

function writeBlockedDetail(
  dir: string,
  detail: { kind: 'anomaly' | 'capacity'; reason: string; observed: unknown; measured_against: unknown; at: string; investigation_ticket: string | null },
): void {
  writeFileSync(join(dir, 'BLOCKED.json'), `${JSON.stringify(detail, null, 2)}\n`);
}

/** Keep the material state of each routed ticket as it stood when routed, so
 *  the resync can tell a changed ticket from the one Rev routed. A
 *  ticket gets its state once, at routing or the first pass after; tickets
 *  that left the routed set drop theirs. */
function keepRoutedState(g: GlobalConfig, l: LoopConfig, streaks: Record<string, number>): void {
  const previous = streakMap<string>(l.name, 'routed_state');
  const states: Record<string, string> = {};
  for (const id of routedDeclines(streaks)) states[id] = previous[id] ?? ticketState(g, id);
  streakMapSet(l.name, 'routed_state', states);
}

/** Helm is reachable across a subprocess boundary, so a poll can fail for
 *  reasons that have nothing to do with the work: a locked store, a moment's
 *  contention. That is a transient condition — the state rev already models —
 *  never grounds to kill the loop, which is what an uncaught throw here used to
 *  do (H-134). Failure reads as "no news": the next poll decides. */
function tryWakeCheck(g: GlobalConfig, l: LoopConfig, sinceSeq: number): WakeCheck | null {
  try {
    const w = wakeCheck(g, l, sinceSeq);
    // Reached Helm: any wedge is over, and a later one may alarm again.
    streakReset(l.name, 'wakefail');
    sClear(l.name, 'WEDGED');
    return w;
  } catch (e) {
    logEvent(l.name, 'wake-check-failed', String(e).slice(0, 200));
    console.error(`rev: wake-check failed for '${l.name}' — retrying next poll. ${String(e).slice(0, 200)}`);
    // "No news, try next poll" is right for contention and wrong for anything
    // permanent. Past the cap this stops being a retry and becomes an outage
    // nobody was told about (H-448).
    const decision = wedgeDecide(streak(l.name, 'wakefail', true), g.wedge_cap);
    if (decision.act === 'wedge') raiseWedgeAlarm(l.name, decision.reason);
    return null;
  }
}

/** Did this session advance work? The same subprocess boundary as the wake
 *  check, at the iteration's other end, and until H-3530 the one Helmo read in
 *  an iteration that could still kill the loop with an uncaught throw — which
 *  is the defect H-134 closed above, restated.
 *
 *  Unreachable reads as not produced, which only idles the loop at its cursor:
 *  nothing is charged against the agent, because the decline check downstream
 *  reaches Helmo through this same path and declines nothing when it cannot.
 *  The release set moving under a loop is the expected cause — the wake check
 *  minutes earlier succeeded, so the tree moved mid-iteration — and it gets one
 *  line that names both releases instead of a stack trace at the head of the
 *  log that reads exactly like a fleet running stale code. Anything else keeps
 *  the full error. */
function tryActorActivity(g: GlobalConfig, l: LoopConfig, sinceSeq: number): number {
  try {
    return actorActivity(g, l, sinceSeq);
  } catch (e) {
    const moved = releaseSetMoved(e);
    if (moved) {
      logEvent(l.name, 'release-set-moved', `at=actor-activity running=${moved.running} selected=${moved.selected}`);
      console.error(
        `rev: the release set moved while '${l.name}' was running — it reads Helmo at ${moved.running}, and ${moved.selected} is now selected.`
        + ' This iteration counts as no production; the fleet restart that follows an activation brings this loop back on the selected release.',
      );
    } else {
      logEvent(l.name, 'activity-check-failed', String(e).slice(0, 200));
      console.error(`rev: could not read what '${l.name}' produced this iteration — counting it as none. ${String(e).slice(0, 200)}`);
    }
    return 0;
  }
}

/** The tickets another live session — an attended sitting, a subagent —
 *  holds in this loop's name. Best-effort: Helmo's session fence is
 *  what protects them, so a failed read (null) is taken as none by launches
 *  and wakes; only the marker keeps what it last knew (H-2900). */
function readForeignHolds(g: GlobalConfig, l: LoopConfig): ForeignHold[] | null {
  try {
    const holds = seatHolds(g, l).map((h) => ({
      ticketId: h.ticket_id,
      claimSession: h.claim_actor?.session ?? null,
      ageSeconds: h.claimed_at && Number.isFinite(Date.parse(h.claimed_at)) ? Math.max(0, (Date.now() - Date.parse(h.claimed_at)) / 1000) : null,
    }));
    return foreignHolds({ holds, sessions: l.peer_sessions ?? [seatId(l)], staleSeconds: g.seat_stale_seconds });
  } catch (e) {
    logEvent(l.name, 'seat-check-failed', String(e).slice(0, 200));
    return null;
  }
}

/** Held-work wake signals name only the seat's own claims once another
 *  session's are taken out; the read is skipped when there are none. */
function ownHeldWork(g: GlobalConfig, l: LoopConfig, w: WakeCheck, restart: boolean): WakeCheck {
  const signals = (w.newly_ready_ids?.length ?? 0) + (restart && (w.held_count ?? 0) > 0 ? 1 : 0);
  return signals ? withoutHolds(w, (readForeignHolds(g, l) ?? []).map((h) => h.ticketId)) : w;
}

// Steering is numbers in fixed wording (H-1186): the budget figures from the
// store and nothing else. A stream's goal used to ride here as prose —
// standing instruction in every prompt, from a store field no cap or review
// covered — and the roster's `prompt` tail was the same channel one level up.
// Several budgeted streams are each named, because one stream's close-out cue
// says nothing about another (H-954); streams without a budget add nothing
// and stay out of the preamble (H-1127).
export function steeringText(streams: WorkstreamInfo[]): string {
  const budgets = streams.filter((w) => w.budget_usd !== null);
  if (budgets.length === 0) return '';
  const uncapped = budgets.filter((w) => w.budget_usd === 0);
  const finite = budgets.filter((w) => (w.budget_usd ?? 0) > 0);
  const uncappedText = uncapped
    .map((w) => `Spending cap for '${w.name}': none (budget_usd 0 sentinel); $${w.spent_usd.toFixed(2)} measured spend disclosed. Runnable work remains runnable. `)
    .join('');
  const money = (w: WorkstreamInfo) =>
    `$${w.spent_usd.toFixed(2)} of $${(w.budget_usd ?? 0).toFixed(2)} spent, $${(w.remaining_usd ?? 0).toFixed(2)} remains`;
  if (finite.length === 0) return uncappedText;
  if (finite.length === 1) {
    const w = finite[0]!;
    return uncappedText + `Budget for '${w.name}': ${money(w)}. The budget is the plan — take the highest-value work first; if it is exhausted, close out honestly with residuals documented rather than starting more. `;
  }
  return (
    uncappedText +
    `You hold finite-budget work in more than one workstream (${finite.map((w) => `'${w.name}'`).join(', ')}). ` +
    finite.map((w) => `Budget for '${w.name}': ${money(w)}. `).join('') +
    `A budget is the plan — take the highest-value work first; where one is exhausted, close out that stream honestly with residuals documented rather than starting more. `
  );
}

export interface RunOptions {
  count?: number; // bounded run for troubleshooting; 0/undefined = unbounded to the ceiling
}

export async function runLoop(g: GlobalConfig, l: LoopConfig, opts: RunOptions = {}): Promise<void> {
  const dir = stateDir(l.name);

  const existing = occupiedPid(l.name);
  if (existing) {
    throw new Error(`A '${l.name}' loop is already running (PID ${existing}). Check: ${commandName} status`);
  }
  sSet(l.name, 'RUNNING', runningStamp());
  sClear(l.name, 'SEAT_HELD');
  if (!sHas(l.name, 'PACE') && l.pace < 1) sSetOwned(l.name, 'PACE', { value: String(l.pace), by: 'rev', at: new Date().toISOString(), pid: process.pid, reason: 'configured loop pace', expires_at: 'never' });
  // Burn-breaker window floor: this process's start (H-412).
  const allChoices = [...l.choices, ...l.fallbacks, ...(g.probe ? [g.probe] : [])];
  markBurnFloor(l.name, allChoices.some((c) => (c.billing ?? 'metered') === 'metered') ? 'metered' : 'subscription');
  const cleanup = () => {
    // Clear only our own marker (H-3023): a second process that started over
    // a misread marker must not, on exit, erase the live one's, leaving the
    // seat reported halted with its loop still running.
    if (parseInt(sGet(l.name, 'RUNNING') ?? '', 10) === process.pid) sClear(l.name, 'RUNNING');
    sClear(l.name, 'PARKED', 'SEAT_HELD');
    if (!sGet(l.name, 'LIMIT')?.split('\n').some((line) => line.startsWith('resume_at='))) sClear(l.name, 'LIMIT');
  };
  process.on('exit', cleanup);

  const cycle = l.choices.map((c) => `${c.provider}/${c.model}`).join(' ⇄ ');
  console.log(`rev: loop '${l.name}' | ${scopeLabel(l)} | ${cycle} | cwd ${l.cwd}`);
  console.log(`rev: state ${dir} — stop it with: ${commandName} stop ${l.name}`);
  logEvent(l.name, 'loop-start', `pid=${process.pid} count=${opts.count ?? 0}`);

  // A prior process that died after admission left an ambiguous boundary.
  // Quarantine only that workflow attempt; ordinary work and sibling branches
  // remain runnable. Failed quarantine stays journaled for the next restart.
  // A pool worker's claim is NOT put back (H-574): unfinished work stays with
  // the worker that holds it. Its journal entry settles here, and this
  // worker's next launch-claim resumes the ticket under a new generation,
  // which Helmo retires the dead launch's generation for in the same
  // transaction — so a child that outlived its loop can write nothing more.
  // That fence covers the record, not the workspace (H-685): a session whose
  // group is still running holds its entry unsettled, and this worker
  // launches nothing until it has gone. It is never killed here; its
  // generation is still current, so what it finishes is valid work.
  // A claim asked but never answered is not settled here either (H-686): the
  // claim block asks Helmo again under that same launch id before any other.
  // A kept claim's workflow admission is not quarantined either (H-687): the
  // resume revalidates it, and a quarantine would refuse the very resume
  // that keeps the work with this worker, leaving it held by nobody.
  const recoveryHolds = new Set<string>();
  const recoverLaunches = (only?: Set<string>): void => {
    for (const recovered of unsettledLaunches(l.name)) {
      if (recovered.phase === 'intent') continue;
      if (only && !only.has(recovered.launch_id)) continue;
      const session = launchSessionRunning(l.name, recovered);
      if (session.running) {
        if (!recoveryHolds.has(recovered.launch_id)) logEvent(l.name, 'launch-session-running', `${recovered.launch_id} ${session.why}; launches held until it ends`);
        recoveryHolds.add(recovered.launch_id);
        continue;
      }
      // The dead process is only half the recovery boundary. Keep the hold
      // until its measured Work window and settled journal are both durable;
      // otherwise a transient Helmo failure lets the replacement widen that
      // same window with its own events.
      recoveryHolds.add(recovered.launch_id);
      try {
        if (!recovered.admission_id && !recovered.claim && recovered.event_seq_floor !== undefined) {
          recordLaunchTouched(l.name, recovered.launch_id, actorTickets(g, l, recovered.event_seq_floor));
        }
        if (recovered.admission_id && !recovered.claim) {
          launchQuarantine(g, recovered.admission_id, recovered.launch_id, `Rev recovered an unsettled ${recovered.phase} launch after process restart.`);
        }
        if (recovered.claim) {
          logEvent(l.name, 'claim-kept', `${recovered.ticket_id ?? 'unanswered claim'} recovered ${recovered.phase}; the next launch resumes it`);
        }
        settleLaunch(l.name, recovered.launch_id, 'quarantined');
        recoveryHolds.delete(recovered.launch_id);
        logEvent(l.name, 'launch-quarantined', `${recovered.launch_id} recovered ${recovered.phase}`);
      } catch (e) {
        logEvent(l.name, 'launch-quarantine-failed', `${recovered.launch_id} ${String(e).split('\n')[0]!.slice(0, 160)}`);
      }
    }
    // A held launch can leave the unsettled set without passing through the
    // loop above: the live process that owned it settled it itself (H-3023 —
    // a second loop held launches eight hours on a launch its sibling had
    // completed). Once settled and its session gone, the hold has nothing left
    // to wait for. A settled entry whose group still runs keeps its hold.
    if (!only) return;
    const pending = new Set(unsettledLaunches(l.name).map((entry) => entry.launch_id));
    for (const id of only) {
      if (pending.has(id) || !recoveryHolds.has(id)) continue;
      const entry = readLaunch(l.name, id);
      // Probe the group whatever the settled phase says: a dispatched launch
      // settles before its workspace-group hold is taken (H-685).
      if (entry && launchSessionRunning(l.name, { ...entry, phase: 'dispatching' }).running) continue;
      recoveryHolds.delete(id);
      logEvent(l.name, 'launch-hold-released', `${id} settled ${entry?.phase ?? 'missing'}; nothing left to wait for`);
    }
  };
  recoverLaunches();

  let i = 0;
  let durWindow: number[] = [];
  let tAvg = 0;
  let firstPoll = true; // restart pickup: see the wake gate below (H-426)
  let priorClaimRetry: ClaimRetry | undefined;
  // This worker alone skips a busy copy. Restart can safely re-observe it.
  const workspaceDeferred = new Map<string, number>();
  // Which tickets another live session holds in this name, as last logged;
  // null until read when an earlier process left a marker (H-2900).
  let sharedWith: string | null = sHas(l.name, 'SEAT_SHARED') ? null : '';
  let sessionHeld = false; // dead launch's session still running: same, per hold (H-685)
  let claimUnanswered = false; // a claim awaiting Helmo's answer: same, per wait (H-686)
  const lineage = ancestryStamp();

  const refreshShared = (): ForeignHold[] => {
    const shared = readForeignHolds(g, l);
    if (!shared) return [];
    // Logged once per change in who holds what, not per poll; the age ticks.
    const sharedKey = shared.map((h) => `${h.ticketId}:${h.claimSession ?? ''}`).join(',');
    if (sharedKey !== sharedWith) {
      const reason = foreignHoldsReason(shared);
      if (reason) {
        sSet(l.name, 'SEAT_SHARED', reason);
        logEvent(l.name, 'seat-shared', reason);
        console.log(`rev: '${l.name}' working on beside another live session in this name — ${reason}.`);
      } else {
        sClear(l.name, 'SEAT_SHARED');
        logEvent(l.name, 'seat-clear');
      }
      sharedWith = sharedKey;
    }
    return shared;
  };
  if (sharedWith === null) refreshShared(); // an idle or parked loop may not reach the launch gate for days

  // Bounded runs and the iteration ceiling. A helper because an iteration can
  // now end before a session is ever spent: the launch gate below refuses one.
  const countReached = (): boolean => {
    if (opts.count && i >= opts.count) {
      console.log(`rev: requested run count (${opts.count}) reached — halting '${l.name}'.`);
      logEvent(l.name, 'loop-stop', `reason=count runs=${i}`);
      return true;
    }
    if (i >= g.iteration_ceiling) {
      console.log(`rev: iteration ceiling (${g.iteration_ceiling}) reached — halting '${l.name}'.`);
      logEvent(l.name, 'loop-stop', `reason=ceiling runs=${i}`);
      return true;
    }
    return false;
  };

  // Sessions stream asynchronously: signals can arrive while a child
  // is running, or during its close-out. Keep the runner alive until both are
  // finished. The supervisor still bounds this courtesy with its drain grace.
  let iterationInFlight = false;
  let pendingStop: { code: number; reason: string } | undefined;
  // Narrow lanes whose worker can draw any project provide a real slot.
  // Project- or ticket-pinned workers do not promise capacity to newly
  // composed work. A failed observation never interrupts existing work.
  const canDispatch = Boolean(g.lead_seat && l.lane && l.workstream !== '*' &&
    g.lead_seat !== seatName(l) && !l.project && !l.tickets?.length && !l.exclude_tickets?.length);
  let nextIdleDispatch = 0;
  const tryDispatch = (slot?: string, generation?: string): boolean => {
    if (!canDispatch || pendingStop || HALTS.some((halt) => sHas(l.name, halt)) ||
      sValue(l.name, 'PACE') === 'park' || sHas(l.name, 'WEDGED')) return false;
    if (!slot) {
      if (Date.now() < nextIdleDispatch) return false;
      nextIdleDispatch = Date.now() + 15_000;
    }
    try {
      const wake = dispatchRoadmapReady(g, l, slot, generation);
      if (!wake) return false;
      logEvent(l.name, 'roadmap-ready-dispatched', `project=${wake.project} compose=${wake.ticket} slot=${slot ?? 'idle'}`);
      return true;
    } catch {
      logEvent(l.name, 'roadmap-dispatch-unavailable', 'Work or Roadmap did not confirm dispatch; normal work continues.');
      return false;
    }
  };
  const finishIteration = () => {
    iterationInFlight = false;
    if (pendingStop) {
      logEvent(l.name, 'loop-stop', `reason=${pendingStop.reason} runs=${i}`);
      process.exit(pendingStop.code);
    }
  };
  const stopOnSignal = (code: number, reason: string) => () => {
    pendingStop ??= { code, reason };
    if (!iterationInFlight) finishIteration();
  };
  process.on('SIGINT', stopOnSignal(130, 'SIGINT'));
  process.on('SIGTERM', stopOnSignal(143, 'drain'));

  while (true) {
    // Give queued signals a turn before another iteration (H-1109), including
    // paths whose awaits resolve synchronously without turning libuv.
    await new Promise((r) => setImmediate(r));
    // Orphan watchdog (H-281): a broken ancestor chain is the one unforgeable
    // sign nobody who started this loop is still watching it — a SIGKILLed
    // supervisor, or a dead shell above a surviving tsx wrapper (the
    // 2026-08-28 swarm: ~28 such trees iterating on old code for days, every
    // ppid link inside them intact). Checked between iterations, so an
    // in-flight session always finishes its close-out first (H-467).
    if (ancestryBroken(lineage)) {
      logEvent(l.name, 'orphaned', `lineage [${lineage.join(' < ')}] broken runs=${i}`);
      console.log(`rev: lineage broken (an ancestor died) — loop '${l.name}' exiting.`);
      return;
    }
    // Halt sentinels, checked at the top so an operator signal between
    // iterations always wins.
    for (const s of HALTS) {
      if (sHas(l.name, s)) {
        logEvent(l.name, 'loop-stop', `reason=${s} runs=${i}`);
        console.log(`rev: ${s} present — halting '${l.name}' after ${i} run(s).`);
        return;
      }
    }

    // Live park (command != state: PARKED is the ack a coordinator waits for).
    const paceOwner = sOwner(l.name, 'PACE');
    if (paceOwner?.value === 'park') {
      const event = paceAutoRelease(paceOwner);
      if (event) {
        if (sReleaseOwned(l.name, 'PACE', paceOwner)) logEvent(l.name, event, `by=${paceOwner.by} at=${paceOwner.at} pid=${paceOwner.pid}`);
        else logEvent(l.name, 'pace-superseded', `by=${paceOwner.by} at=${paceOwner.at} pid=${paceOwner.pid}`);
      }
    }
    if (sValue(l.name, 'PACE') === 'park') {
      if (!sHas(l.name, 'PARKED')) {
        sSet(l.name, 'PARKED', new Date().toISOString());
        logEvent(l.name, 'park');
        console.log(`rev: parked '${l.name}' (PACE=park); clear PACE to resume.`);
      }
      await sleep(g.poll_seconds);
      continue;
    } else if (sHas(l.name, 'PARKED')) {
      sClear(l.name, 'PARKED');
      logEvent(l.name, 'resume');
    }

    // Idle: poll the Helm cursor; zero tokens until there is real work.
    const idle = sGet(l.name, 'IDLE');
    if (idle !== null) {
      const since = parseInt(idle, 10) || 0;
      const polled = tryWakeCheck(g, l, since);
      if (!polled) {
        await sleep(g.poll_seconds);
        continue;
      }
      if (sharedWith !== '') refreshShared(); // holds can end while the loop idles
      const w = ownHeldWork(g, l, polled, firstPoll && poolWorker(l));
      // held_count is seat-wide; a sibling can be working while this lane
      // has room. Work rechecks lane occupancy and meetings in its transaction.
      if (!w.ready_count) tryDispatch();
      // All loops wake on motion only (H-426; store-wide since H-92): ready_count
      // is a standing property, not motion, so a loop that declines a ticket and
      // idles would be re-woken by that same ticket every poll, forever. The one
      // exception is the first successful poll after process start — standing
      // ready work counts once there, so a loop that went down with work queued
      // picks it up on restart instead of waiting for something else to move.
      const restartPoll = firstPoll;
      // The hourly resync re-offers standing ready work. Work this seat has
      // already routed to team coordination is excluded until it changes, or
      // one declined ticket buys a full-price pass every hour. Changed
      // means its material state differs from when it was routed: a coordinator
      // supplying the next step must wake the seat. One routed without
      // a recorded state is offered, and the pass records it.
      let resyncDue = Date.now() - (parseInt(sGet(l.name, 'IDLE_AT') ?? '', 10) || Date.now()) >= 3_600_000;
      const streaks = l.workstream === '*' ? {} : streakMap(l.name, 'silent_decline');
      const routed = routedDeclines(streaks);
      if (resyncDue && routed.length && !w.newly_ready_count) {
        try {
          const states = streakMap<string>(l.name, 'routed_state');
          const live = readyTicketIds(g, l).filter((id) => !routed.includes(id) || states[id] !== ticketState(g, id));
          const changed = live.filter((id) => states[id] !== undefined);
          if (changed.length) {
            // Changed work is fresh work: it may be routed again, from one.
            for (const id of changed) { delete streaks[id]; delete states[id]; }
            streakMapSet(l.name, 'silent_decline', streaks);
            streakMapSet(l.name, 'routed_state', states);
            logEvent(l.name, 'routed-changed', `tickets=${changed.join(',')}`);
          }
          resyncDue = live.length > 0;
          // Restart the hour, so the suppressed resync is asked again hourly, not every poll.
          if (!resyncDue) sSet(l.name, 'IDLE_AT', String(Date.now()));
        }
        catch (e) { logEvent(l.name, 'decline-check-failed', `resync ${String(e).slice(0, 160)}`); }
      }
      const retry = idleClaimRetry(idle);
      const claimRetryDue = retry !== undefined && poolWorker(l) && Date.now() >= retry.due
        && w.retryable_claims?.some((claim) => claim.ticket_id === retry.ticket && claim.session === seatId(l));
      const wake = wakeDecide({
        changedSince: w.changed_since,
        firstPoll: restartPoll,
        workstream: l.workstream,
        readyCount: w.ready_count,
        heldOnRestart: poolWorker(l) && (w.held_count ?? 0) > 0,
        newlyReadyCount: w.newly_ready_count,
        resyncDue,
      });
      firstPoll = false;
      // Idle floor (H-336/H-545): an unproductive pass costs the same whatever
      // it finds, and both burn incidents were wakes minutes apart from a live
      // desk session or the loop's own exhaust. Motion accumulates while held —
      // nothing is lost; the wake fires once the floor has elapsed. A fresh
      // process bypasses the old process's floor on its restart-pickup poll.
      const roadmapWake = l.workstream === '*' && g.lead_seat === seatName(l)
        && Boolean(w.roadmap_dispatch_to?.includes(seatName(l)));
      const idleAt = parseInt(sGet(l.name, 'IDLE_AT') ?? '', 10) || 0;
      const workspaceRetryDue = [...workspaceDeferred.values()].some((due) => performance.now() >= due);
      const immediateWake = w.initiative_review_ready || roadmapWake || w.meeting_ready;
      const ordinaryWake = (wake || claimRetryDue || workspaceRetryDue)
        && (l.workstream !== '*' || restartPoll || l.idle_floor_s <= 0 || Date.now() - idleAt >= l.idle_floor_s * 1000);
      if (immediateWake || ordinaryWake) {
        // Work polls can take time. A halt written during the poll wins
        // without clearing the cursor or consuming the retry.
        if (HALTS.some((s) => sHas(l.name, s)) || sValue(l.name, 'PACE') === 'park') continue;
        priorClaimRetry = claimRetryDue ? retry : undefined;
        if (claimRetryDue && !wake) logEvent(l.name, 'claim-retry', `${retry.ticket} step=${retry.step + 1}`);
        sClear(l.name, 'IDLE');
        sClear(l.name, 'IDLE_AT');
        logEvent(l.name, 'wake', `since=${since} ready=${w.ready_count}${roadmapWake ? ' reason=roadmap-dispatch' : w.initiative_review_ready ? ' reason=initiative-review' : ''}`);
      } else {
        await sleep(g.poll_seconds);
        continue;
      }
    }

    // A dead launch's recovery hold (H-685): like the seat guard, this waits
    // on the process and then on durable attribution, not on the queue, so it
    // neither idles at a cursor nor spends an iteration. recoverLaunches
    // settles each entry before the next pass launches.
    if (recoveryHolds.size) recoverLaunches(new Set(recoveryHolds));
    if (recoveryHolds.size) {
      if (!sessionHeld) {
        sessionHeld = true;
        console.log(`rev: '${l.name}' holding launches — recovery of dead launch ${[...recoveryHolds].join(', ')} is incomplete. Polling until it settles.`);
      }
      await sleep(g.poll_seconds);
      continue;
    }
    if (sessionHeld) {
      sessionHeld = false;
      logEvent(l.name, 'launch-session-ended', 'the dead launch\'s session has ended; launching resumes');
    }
    const polled = tryWakeCheck(g, l, 0);
    if (!polled) {
      await sleep(g.poll_seconds);
      continue;
    }
    // Same-seat holds (H-558): before spending a session, ask who
    // else holds in_progress work in this name — a desk sitting or subagent
    // sharing the crew name. Working over their tickets is how H-542 and H-560
    // were trampled, and standing the whole loop down for them idled every
    // worker of a role while its operator sat with it. So the loop works on
    // and leaves exactly those tickets alone: Helmo refuses its writes to
    // them, its prompt names them, and they are not its held work.
    const shared = refreshShared();
    const before = withoutHolds(polled, shared.map((h) => h.ticketId));
    // A SEAT_HELD left by an older process stands no one down now.
    sClear(l.name, 'SEAT_HELD');
    // Workflow launch admission (H-2561): the last gate before a session is
    // spent. A ticket bound to a workflow attempt may only be started once its
    // requirements have passed, and the check, the admission record and the
    // attempt's own state have to move together or not at all — which only
    // Helmo can do. So Rev asks, and keeps no verdict: a denied seat re-idles
    // at the cursor it read and asks again on the next motion or the hourly
    // resync, and a fresh process asks again on its restart pickup rather than
    // walking through a denial it never saw. Even an old store is asked every
    // pass so an ordinary candidate cannot confer a later workflow bypass.
    const thisLaunchId = launchId(l, i + 1);
    let journaledLaunchId: string | null = null;
    let admission: LaunchAdmission;
    try {
      // A pool worker is admitted by its claim, taken just before dispatch.
      admission = poolWorker(l)
        ? { act: 'launch', how: 'nothing_gated', reason: 'pool worker claims at dispatch', ticketId: null }
        : launchAdmit(g, l, thisLaunchId, (candidate, stableLaunchId) => recordLaunchIntent(l.name, stableLaunchId, candidate));
      if (admission.how === 'admitted' && admission.admissionId && admission.workflowAttemptId && admission.launchId) {
        recordLaunchAdmission(l.name, launchReceipt(g, admission.admissionId, admission.launchId));
        journaledLaunchId = admission.launchId;
      }
    } catch (e) {
      admission = { act: 'deny' as const, how: 'unavailable' as const, ticketId: null, reason: `launch identity could not be persisted: ${String(e).split('\n')[0]!.slice(0, 160)}` };
    }
    if (admission?.act === 'deny') {
      i += 1;
      firstPoll = false;
      logEvent(l.name, 'launch-denied', admission.reason);
      console.log(`rev: '${l.name}' was not admitted to launch — ${admission.reason}`);
      sSet(l.name, 'IDLE', `${before.max_seq}\n${admission.reason}\n`);
      sSet(l.name, 'IDLE_AT', String(Date.now()));
      if (countReached()) return;
      await sleep(g.poll_seconds);
      continue;
    } else if (admission?.how === 'unsupported') {
      // This branch is reachable only for an ordinary candidate;
      // workflow-bound work takes the deny branch above. Ask on every pass so
      // a later workflow candidate cannot inherit an ordinary ticket's bypass.
      logEvent(l.name, 'launch-admit-unsupported', admission.reason);
    } else if (admission?.how === 'unavailable') {
      logEvent(l.name, 'launch-admit-failed', admission.reason);
    } else if (admission?.how === 'admitted') {
      logEvent(l.name, 'launch-admitted', `${admission.reason}${admission.ticketId ? ` (${admission.ticketId})` : ''}`);
    }
    i += 1;
    firstPoll = false; // an iteration IS the restart pickup — see the wake gate
    const started = Date.now();
    // Include desk meetings in Codex's shared allowance, without a model call.
    if ([...l.choices, ...l.fallbacks, ...(g.probe ? [g.probe] : [])].some((c) => c.runtime === 'codex')) refreshCodexUsage();
    const providerUsage = () => ({ claude: readUsage(), codex: readCodexUsage(), mock: null });
    const exhaustedChoice = (c: RunChoice) =>
      choiceExhausted(c, providerUsage(), g.limit_exhausted_percent);
    const sel = selectRun(l, providerUsage(), i, g.limit_exhausted_percent);
    let choice = sel.choice;
    if (sel.switched) {
      logEvent(l.name, 'provider-switch', `iter=${i} ${sel.switched}`);
      console.log(`rev: ${sel.switched}`);
    }
    if ((choice.billing ?? 'metered') === 'subscription') {
      const capacityThresholds = {
        exhaustedPercent: g.limit_exhausted_percent,
        sharedReservePercent: g.shared_reserve_percent,
        blockHorizonSeconds: g.limit_block_horizon_seconds,
        exhaustionCeilingSeconds: g.exhaustion_ceiling_seconds,
        staleGraceIterations: g.stale_grace_iterations,
        staleWaitSeconds: g.limit_wait_seconds,
      };
      const capacityChoices = () => {
        const ordered = [choice, ...l.choices, ...l.fallbacks].filter((c, n, a) =>
          a.findIndex((x) => x.provider === c.provider && x.model === c.model) === n,
        );
        return ordered.map((c) => ({
          choice: c,
          snapshot: c.runtime === 'mock' ? null : usageForModel(providerUsage()[c.runtime], c.model, Date.now(), readingMaxAgeMs(c.runtime)),
          refreshed: false,
          maxAgeMs: readingMaxAgeMs(c.runtime),
        }));
      };
      let capacities = capacityChoices();
      let capacity = capacityDecide({
        choices: capacities,
        isLoopRun: true,
        staleIterations: streak(l.name, 'capacity_stale', false),
        thresholds: capacityThresholds,
      });
      if (capacity.act === 'refresh') {
        await Promise.all(capacity.providers.map((provider) =>
          refreshFor(capacities.find((c) => c.choice.provider === provider)?.choice.runtime ?? provider),
        ));
        const refreshed = new Set(capacity.providers);
        capacities = capacityChoices().map((c) => ({ ...c, refreshed: refreshed.has(c.choice.provider) }));
        capacity = capacityDecide({
          choices: capacities,
          isLoopRun: true,
          staleIterations: streak(l.name, 'capacity_stale', false),
          thresholds: capacityThresholds,
        });
      }
      if (capacity.act === 'switch') {
        choice = capacity.on;
        streakReset(l.name, 'capacity_stale');
        logEvent(l.name, 'capacity-switch', capacity.reason);
        console.log(`rev: ${capacity.reason}`);
      } else if (capacity.act === 'continue_stale') {
        choice = capacity.on;
        streak(l.name, 'capacity_stale', true);
        logEvent(l.name, 'capacity-stale', capacity.reason);
      } else if (capacity.act === 'continue') {
        choice = capacity.on;
        streakReset(l.name, 'capacity_stale');
      } else if (capacity.act === 'wait') {
        sSet(l.name, 'LIMIT', `kind=capacity\nretry_s=${capacity.seconds}\nreason=${capacity.reason}\n`);
        logEvent(l.name, 'capacity-wait', `seconds=${capacity.seconds} reason=${capacity.reason}`);
        await sleep(capacity.seconds);
        sClear(l.name, 'LIMIT');
        continue;
      } else if (capacity.act === 'scheduled_resume') {
        sSet(l.name, 'LIMIT', `kind=capacity\nresume_at=${capacity.resumeAt}\nreason=${capacity.reason}\n`);
        logEvent(l.name, 'capacity-scheduled', `resume_at=${capacity.resumeAt} reason=${capacity.reason}`);
        console.log(`rev: '${l.name}' has no plan capacity — scheduled to resume at ${capacity.resumeAt}.`);
        return;
      } else if (capacity.act === 'blocked') {
        const at = new Date().toISOString();
        sSet(l.name, 'BLOCKED', `kind=capacity\nreason=${capacity.reason}\nat=${at}\n`);
        logEvent(l.name, 'blocked', `kind=capacity reason=${capacity.reason}`);
        let investigationTicket: string | null = null;
        try {
          investigationTicket = escalateBlocked(g, l, capacity.reason, dir, 'capacity');
          console.log(`rev: '${l.name}' BLOCKED — escalated as Helm ticket ${investigationTicket}.`);
        } catch (e) {
          console.error(`rev: '${l.name}' BLOCKED — escalation failed (${String(e).slice(0, 200)}).`);
        }
        writeBlockedDetail(dir, {
          kind: 'capacity', reason: capacity.reason,
          observed: capacities.map(({ choice: c, snapshot }) => ({
            provider: c.provider, model: c.model,
            limits: snapshot?.limits.map(({ label, percent, resets_at }) => ({ label, percent, resets_at })) ?? null,
          })),
          measured_against: {
            exhausted_percent: g.limit_exhausted_percent - g.shared_reserve_percent,
            exhaustion_ceiling_seconds: g.exhaustion_ceiling_seconds,
          },
          at, investigation_ticket: investigationTicket,
        });
        return;
      }
    }
    // Pool workers (H-574): the claim is taken here, after every capacity exit
    // above and before a run is logged or anything spent, so no early return
    // can strand it.
    // Helmo selects, admits and claims in one transaction; the session is then
    // told the ticket rather than choosing one, because a sibling worker on
    // the same seat is reading the same queue.
    let claimedTicket: string | null = null;
    let meetingHandoff: string | undefined;
    let resumedClaim = false;
    if (poolWorker(l)) {
      let claim: LaunchClaim | null = null;
      // A claim whose reply was lost (H-686) — a timeout, a dropped pipe, a
      // process that died before reading it — may have committed. It is
      // reconciled by its own identity: Helmo answers the same id with the
      // receipt it granted while that claim still stands, claims afresh under
      // it if the first ask never landed, and refuses it as stale once the
      // claim has ended or moved on, which alone lets this launch take a new
      // id. Until Helmo answers, every iteration asks under the old id.
      let claimLaunchId = thisLaunchId;
      try {
        const unanswered = unsettledLaunches(l.name)
          .filter((j) => j.claim && j.phase === 'intent')
          .sort((a, b) => a.intent_at.localeCompare(b.intent_at))[0];
        if (unanswered) claimLaunchId = unanswered.launch_id;
        for (const [id, due] of workspaceDeferred) {
          if (performance.now() >= due) workspaceDeferred.delete(id);
        }
        const deferred = [...workspaceDeferred.keys()];
        const ask = (id: string, skip: string[] = []): LaunchClaim => {
          // Narrow the configured scope, never substitute for it. An
          // unanswered claim reuses the same local exclusions on replay.
          const tickets = l.tickets?.filter((ticket) => !skip.includes(ticket));
          if (tickets?.length === 0) {
            return { act: 'idle', how: 'nothing_ready', reason: 'allowed workspaces are busy', ticketId: null };
          }
          recordLaunchIntent(l.name, id, { claim: true, ...(skip.length ? { deferred_workspaces: skip } : {}) });
          const scope = !skip.length ? l : {
            ...l, ...(tickets ? { tickets } : { exclude_tickets: [...new Set([...(l.exclude_tickets ?? []), ...skip])] }),
          };
          return launchClaim(g, scope, id);
        };
        claim = ask(claimLaunchId, unanswered ? unanswered.deferred_workspaces : deferred);
        if (claim.how === 'held_out_of_scope') sSet(l.name, 'OUT_OF_SCOPE', `${claim.reason}\n`);
        else if (claim.how !== 'unavailable') sClear(l.name, 'OUT_OF_SCOPE');
        if (unanswered) logEvent(l.name, 'claim-reconciled', `${claimLaunchId} ${claim.how === 'stale' ? claim.reason : `answered ${claim.reason}`}`);
        if (claim.how === 'stale' && unanswered) {
          settleLaunch(l.name, claimLaunchId, 'quarantined');
          claimLaunchId = thisLaunchId;
          claim = ask(claimLaunchId, deferred);
        }
        if (claim.how === 'claimed') {
          // A resumed workflow claim carries the admission its FIRST launch
          // consumed; its receipt belongs to that earlier launch id, so this
          // launch journals the claim only, and checks authority by the pair
          // Helmo names (H-687). A store that names none revalidated at
          // resume, and that is the check this launch relies on.
          const admissionId = claim.resumed ? (claim.admissionLaunchId ? claim.admissionId : undefined) : claim.admissionId;
          if (admissionId && !claim.resumed) recordLaunchAdmission(l.name, launchReceipt(g, admissionId, claimLaunchId));
          else recordLaunchClaim(l.name, claimLaunchId, claim.ticketId!);
          journaledLaunchId = claimLaunchId;
          claimedTicket = claim.ticketId;
          meetingHandoff = claim.meetingHandoff;
          resumedClaim = claim.resumed === true;
          admission = { ...admission, act: 'launch', how: 'admitted', reason: claim.reason, ticketId: claim.ticketId, admissionId, workflowAttemptId: claim.workflowAttemptId, launchId: claim.admissionLaunchId ?? claimLaunchId };
          logEvent(l.name, 'launch-claimed', claim.reason);
        } else if (claim.how !== 'unavailable' && readLaunch(l.name, claimLaunchId)) {
          // Nothing was claimed, so there is nothing for a restart to resolve.
          settleLaunch(l.name, claimLaunchId, 'complete');
        }
      } catch (e) {
        if (claim?.how === 'claimed' && claim.ticketId) {
          try { releaseClaim(g, l, claim.ticketId, claimLaunchId, `its launch could not be journaled`); } catch { /* the intent stays journaled for restart recovery */ }
        }
        claim = { act: 'deny', how: 'unavailable', ticketId: null, reason: `launch claim could not be persisted: ${String(e).split('\n')[0]!.slice(0, 160)}` };
      }
      // A claim still unanswered waits on Helmo, not on the queue: the claim
      // may hold a ticket no sibling can take, and this worker's own write is
      // not motion that would wake it. So it neither idles at a cursor nor
      // spends an iteration; it asks again under the same id next poll.
      let unanswered = false;
      if (!claimedTicket && claim.how === 'unavailable') {
        try { unanswered = readLaunch(l.name, claimLaunchId)?.phase === 'intent'; } catch { /* unreadable: idle as before */ }
      }
      if (unanswered) {
        if (!claimUnanswered) logEvent(l.name, 'launch-denied', `${claim.reason}; asking again as ${claimLaunchId}`);
        claimUnanswered = true;
        i -= 1;
        await sleep(g.poll_seconds);
        continue;
      }
      claimUnanswered = false;
      if (!claimedTicket) {
        if (claim.how === 'nothing_ready') tryDispatch();
        logEvent(l.name, claim.act === 'idle' ? 'launch-idle' : 'launch-denied', claim.reason);
        if (claim.act !== 'idle') console.log(`rev: pool worker '${l.name}' was not admitted to launch — ${claim.reason}`);
        sSet(l.name, 'IDLE', `${before.max_seq}\n${claim.reason}\n`);
        sSet(l.name, 'IDLE_AT', String(Date.now()));
        if (countReached()) return;
        await sleep(g.poll_seconds);
        continue;
      }
    }
    // The probe tier (H-412): nothing ready and nothing in hand means this
    // iteration can only read the queue and stop, so it runs on the cheap
    // model. Decided per iteration from the fresh wake-check, never sticky.
    // A [global] probe pin (H-625) routes the probe to its own provider while
    // that cap stands; otherwise it probes on the provider chosen above.
    const probe = probeDecide({
      probeModel: choice.probe_model,
      workstream: l.workstream,
      // A claimed ticket is work in hand, whatever the earlier read saw.
      readyCount: claimedTicket ? Math.max(1, before.ready_count) : before.ready_count,
      heldCount: before.held_count,
      pinned: g.probe,
      pinnedExhausted: g.probe ? exhaustedChoice(g.probe) : undefined,
      mock: choice.runtime === 'mock',
    });
    const run = probe?.on ?? choice;
    const model = probe?.model ?? choice.model;
    logEvent(l.name, 'run-start', `iter=${i} seq=${before.max_seq} provider=${run.provider}${probe ? ` probe=${model}` : ''}`);
    console.log(`=== ${l.name} run ${i} started ${new Date().toISOString()} (${run.provider}/${model}${probe ? ', probe' : ''}) ===`);

    // Steering disclosure up front (helmo H-55): a budget known before
    // planning changes what gets worked first; discovered at the end, it is
    // only a verdict. The streams are the seat's own — the one it watches, plus
    // every stream a ticket in its hands belongs to (H-954). Store-wide loops
    // still have no single stream to steer by, and their prompt does not carry
    // the close-out framing steering is written for, so they fetch nothing.
    const streams = l.workstream === '*' ? [] : [...new Set([l.workstream, ...seatStreams(g, l)])];
    const steering = steeringText(
      streams.map((n) => workstreamInfo(g, n)).filter((w): w is WorkstreamInfo => w !== null),
    );
    // Load the tools BEFORE the work, not when the need appears (H-448). An
    // agent picks its tool set from a guess about the session ahead, and
    // "I might need to file a ticket" is exactly what you discover halfway
    // through. Across the fleet, 13% of sessions since 2026-08-20 started
    // without create_ticket — and one of them, finding no tool for the job,
    // reasoned its way into writing to Helmo's SQLite file by hand and wedged
    // every loop in the estate for forty minutes.
    const toolset =
      (run.runtime === 'claude'
        ? `Load your full Helmo tool set before you start — create_ticket and return_to_human included, ` +
          `because you will not know you need them until you do (ToolSearch 'select:mcp__helmo__helmo_create_ticket'). `
        : `Your Helmo tools (helmo_*) are already loaded — create_ticket and return_to_human included; use them for all work tracking. `) +
      `A tool you did not load is never a reason to reach past Helmo: its store is guarded, and going around it once took the whole fleet down. `;
    // Both draws must teach the idle contract, because the ladder scores every
    // seat against it (H-740). Only the store-wide branch used to, and a scoped
    // seat cannot guess: every profile and doctrine tells an agent to record
    // what it found, so a blocked queue produced an honest "still blocked, base
    // still green" update — a real diff, so it clears helmo's advancing filter
    // and buys another full-price pass. H-412 closed that door for note-only
    // updates; evidence walked through the next one. The instruction is the fix,
    // not a narrower filter: the commit proving a build green is exactly the
    // evidence a ticket should carry when work HAS advanced.
    // A workflow-bound claim is never put back (H-687): its attempt has spent
    // its one launch admission, so an open ticket would be refused to every
    // worker that drew it. It stays held, and the next launch resumes it.
    const putDown = (why: string): InactivityClaim => {
      if (!claimedTicket || !journaledLaunchId) return 'no_pool_claim';
      if (admission.admissionId || admission.workflowAttemptId) {
        logEvent(l.name, 'claim-kept', `${claimedTicket} ${why}; workflow-bound, so the next launch resumes it`);
        return 'workflow_kept';
      }
      try {
        if (!releaseClaim(g, l, claimedTicket, journaledLaunchId, why)) return 'not_held';
        logEvent(l.name, 'claim-released', `${claimedTicket} ${why}`);
        return 'released';
      } catch (e) {
        logEvent(l.name, 'claim-release-failed', `${claimedTicket} ${String(e).split('\n')[0]!.slice(0, 160)}`);
        return 'release_failed';
      }
    };
    const draw = claimedTicket
      ? claimedWorkPrompt({ ticket: claimedTicket, worker: seatId(l), seat: seatName(l), cwd: l.cwd,
          resumed: resumedClaim, workflowBound: !!(admission.admissionId || admission.workflowAttemptId) })
          + (meetingHandoff ? 'Recorded attended-meeting handoff for this assignment: ' + JSON.stringify(meetingHandoff) + '\n' : '')
      : l.workstream === '*'
        // A bounded, time-ordered survey replaces
        // the open-ended "survey fresh activity", which list_tickets could only
        // answer by priority and age.
        ? `Use your Helmo tools to read your open and in-progress assignments, then ready and live work across all workstreams. Use helmo_recent_work, the compact survey, to scan a bounded set of recent completions (mode "completed") and changes (mode "changed"), grouped by roadmap initiative, including unattached work. Open a ticket's brief, evidence or history with helmo_get_ticket when its result, exception or relevance to a company outcome warrants it. Identify the outcome, accountable owner and next useful action. If nothing has materially changed and nothing is workable, end the session WITHOUT filing a ticket or writing a note: producing nothing is the idle signal this loop reads, and a no-change sweep record is itself fresh motion that wakes you again. Otherwise work within your remit to a natural stopping point, `
        : `Use your Helm tools: first list tickets assigned to you, then ready work in workstream '${l.workstream}'. A ticket reserved for you is yours to work whatever its workstream. If nothing in EITHER list is workable — both are empty, or every ticket is blocked, time-gated, or already sitting with the principal — end the session WITHOUT filing a ticket or writing a note: producing nothing is the idle signal this loop reads, and recording the no-change finding re-certifies you as busy and buys another full-price pass, evidence attached or not. The one exception is a question only the principal can answer that is not already pending — return that once, then stop. Otherwise work ONE ticket to a natural stopping point, `;
    // Outcome ownership spans iterations: a split is for
    // independently useful deliverables, and a parent closed as a plan dropped
    // the delivery it was opened for.
    const split =
      `Split a ticket only into independently useful deliverables, never to fit an iteration: each child carries its own outcome, and the parent stays open with its owner until its scope is delivered or deliberately changed. `;
    const disposition =
      `Never leave ready work as found: act on it — link its real blocker and that blocker's owner, hand it to the seat that can act, set a start date tied to a real event, or cancel with reason. Ask the principal only for a decision or act reserved to them that is not already decided. ` +
      (l.workstream === '*'
        ? `For this store-wide sweep, a note that changes nothing on the ticket is not a disposition. `
        : `For a scoped seat, prevent that unchanged ticket waking it again. `);
    // Deploying a fix the crew has already committed and tested is the crew's
    // call, not a question for the principal — and the bar the
    // draw sets for returning to the principal is exactly where a loop decides to
    // ask. One clause, at the point of the decision (doctrine agent-context §9).
    // $REV_CLI is the only form named: it is this supervisor's own CLI and
    // home. A `rev` on PATH can be another installation's alias carrying its
    // own REV_HOME, so offering it first redeployed the wrong fleet (H-646).
    const deploy =
      `A change you land that needs the Rev fleet restarted to take effect is yours to deploy, never a question for the principal: run 'node $REV_CLI redeploy --ticket <id> --reason "<why>"' and it lands after your iteration ends. Never a bare 'rev': on a shared machine it may be another installation's fleet. `;
    const prompt =
      // The opening clause is a constant because summon-trace.ts reads it back
      // out of the host record to tell a launched run from a summon (H-3724).
      `${ITERATION_PROMPT_OPENING} AGENTS.md's summon clause does not apply; the queue is the work. ` +
      `Loop iteration ${i} for agent '${l.name}'. Working directory: ${l.cwd}. ` +
      toolset +
      steering +
      // A seat that draws its own work sees the sitting's ticket in its
      // assigned list; naming it saves a refused write.
      (!claimedTicket && shared.length
        ? `Another live session in your name — an attended sitting or a subagent — holds ${shared.map((h) => h.ticketId).join(', ')}. That work is theirs, not yours: do not claim, change or complete it, and Helmo refuses if you try; a note is the most you may add. `
        : '') +
      draw +
      (l.memory_dir ? SEAT_MEMORY_WORK_PROMPT : '') +
      split +
      (claimedTicket ? '' : disposition) +
      `record progress honestly, then end the session. ` +
      (l.workspace_runner ? TICKET_WORKSPACE_PROMPT : '') +
      deploy;
    let readyBefore: string[] | null = null;
    // A claim-bound launch was never offered any of the ready successors.
    if (l.workstream !== '*' && !claimedTicket) {
      try { readyBefore = readyTicketIds(g, l); } catch (e) { logEvent(l.name, 'decline-check-failed', `before ${String(e).slice(0, 160)}`); }
    }
    const costBaseline = recentCosts(l.name, 5, undefined, run.runtime);
    const usageBefore = (run.billing ?? 'metered') === 'subscription'
      ? usageForModel(providerUsage()[run.runtime], model)
      : null;
    // Helmo checks authority by the launch the admission was granted to,
    // which a resumed pool claim does not share with its journal entry.
    const authorityLaunchId = admission.launchId ?? journaledLaunchId;
    if (journaledLaunchId && authorityLaunchId && admission.admissionId) {
      try {
        launchRevalidate(g, admission.admissionId, authorityLaunchId);
      } catch (e) {
        try {
          launchQuarantine(g, admission.admissionId, authorityLaunchId, `Authority failed revalidation before dispatch: ${String(e).split('\n')[0]!.slice(0, 120)}`);
          settleLaunch(l.name, journaledLaunchId, 'quarantined');
        } catch { /* retain the unsettled journal for restart recovery */ }
        putDown('its workflow authority failed revalidation before dispatch');
        logEvent(l.name, 'launch-denied', `${journaledLaunchId} failed pre-dispatch revalidation`);
        sSet(l.name, 'IDLE', `${before.max_seq}\nworkflow launch ${journaledLaunchId} failed revalidation\n`);
        sSet(l.name, 'IDLE_AT', String(Date.now()));
        if (countReached()) return;
        await sleep(g.poll_seconds);
        continue;
      }
    }
    if (!journaledLaunchId) {
      recordLaunchIntent(l.name, thisLaunchId, undefined, undefined, before.max_seq);
      journaledLaunchId = thisLaunchId;
    }
    if (!recordLaunchDispatch(l.name, journaledLaunchId)) {
      logEvent(l.name, 'launch-replay', `${journaledLaunchId} already reached dispatch`);
      putDown('its launch had already reached dispatch');
      console.error(`rev: suppressed replay of launch '${journaledLaunchId}' before model dispatch.`);
      sSet(l.name, 'IDLE', `${before.max_seq}\nworkflow launch ${journaledLaunchId} already reached dispatch\n`);
      sSet(l.name, 'IDLE_AT', String(Date.now()));
      if (countReached()) return;
      await sleep(g.poll_seconds);
      continue;
    }
    // What this launch is about to receive, recorded before the model process
    // starts (R-55, H-3573). Here and not after the session, because a receipt
    // reconstructed later from live files is an account of the files, not of
    // the launch. Never throws, and a failure writes a receipt saying so, so a
    // launch with no receipt means only that nothing could be written at all.
    if (journaledLaunchId) {
      const startup = recordStartupContext(g, l, {
        launchId: journaledLaunchId,
        runtime: run.runtime, provider: run.provider, model,
        iterationPrompt: prompt,
        association: launchAssociation({
          ...(admission.admissionId ? { admissionId: admission.admissionId } : {}),
          ...(admission.ticketId ? { ticketId: admission.ticketId } : {}),
          ...(admission.workflowAttemptId ? { workflowAttemptId: admission.workflowAttemptId } : {}),
          claimedTicket, scoped: l.workstream !== '*',
        }),
        discovered: workingTreeInstructions(l.cwd, run.runtime),
      });
      logEvent(l.name, `startup-context-${startup.state}`, startup.line);
    }
    const sessionStartedAt = new Date().toISOString();
    // Only preclaimed pool work is fenced to a launch generation. Scoped
    // seats claim inside the session and may carry that claim across the next
    // iteration; changing their generation would fence the same seat out.
    iterationInFlight = true;
    // File while the last ticket is still in flight, not after the worker
    // idles. Work checks the generation again on every attempt.
    const slot = claimedTicket ?? (!poolWorker(l) && before.ready_count === 1 && !before.held_count
      ? before.ready_ids?.[0] : undefined);
    const dispatched = slot && before.ready_count <= 1 && tryDispatch(slot, claimedTicket ? journaledLaunchId ?? undefined : undefined);
    const dispatchPulse = canDispatch && claimedTicket && journaledLaunchId && !dispatched
      ? setInterval(() => {
          if (tryDispatch(claimedTicket!, journaledLaunchId!)) clearInterval(dispatchPulse!);
        }, 15_000) : undefined;
    const running = runSession(g, l, prompt, model, run, claimedTicket ? journaledLaunchId ?? undefined : undefined, journaledLaunchId ? launchGroupFile(l.name, journaledLaunchId) : undefined, claimedTicket ?? undefined, journaledLaunchId ?? undefined);
    const res = await running.finally(() => clearInterval(dispatchPulse));

    if (journaledLaunchId) {
      try {
        recordLaunchSession(l.name, journaledLaunchId, {
          provider: run.provider, runtime: run.runtime, model,
          ...(res.provider_session_id ? { provider_session_id: res.provider_session_id } : {}),
          provider_session_id_state: res.provider_session_id ? 'observed' : 'unsupported',
          started_at: sessionStartedAt, ended_at: new Date().toISOString(), outcome: res.cls,
          ...(res.tokens !== undefined ? { tokens: res.tokens } : {}),
          ...(res.cost_usd !== undefined ? { cost_usd: res.cost_usd } : {}),
        });
        if (!admission.admissionId && !claimedTicket && !res.workspace_group_pending) settleLaunch(l.name, journaledLaunchId, res.cls === 'ok' ? 'complete' : 'quarantined');
      } catch (e) {
        logEvent(l.name, 'session-trace-failed', `${journaledLaunchId} ${String(e).split('\n')[0]!.slice(0, 160)}`);
      }
      // A scoped seat's Work events carry no launch generation to join on, so
      // the journal records which tickets this launch's session actually wrote
      // to — the same measured window the meter charges below (H-2901). Its own
      // block, after settling, so a failure here never leaves the entry
      // unsettled and never affects the run.
      try { recordLaunchTouched(l.name, journaledLaunchId, actorTickets(g, l, before.max_seq)); }
      catch (e) { logEvent(l.name, 'launch-touched-failed', `${journaledLaunchId} ${String(e).split('\n')[0]!.slice(0, 160)}`); }
      // Is the installation's account of what this seat loads still true? The
      // settle is the moment the evidence exists: the session id has just been
      // journaled and the host's record of the prompt is on disk (R-45,
      // H-3581). Cheap by construction — no tokenizer, one bounded read of the
      // host record — and in its own block after settling, so a check that
      // fails cannot affect the run that produced it.
      const coverage = checkOnSettle(l, run.runtime, journaledLaunchId);
      if (coverage) logEvent(l.name, `context-coverage-${coverage.state}`, coverage.line);
      // The other half of this launch's startup receipt: the host CLI's own
      // record now exists, and it is what turns "this installation recorded
      // these bytes" into "the model was given them" (R-55). Its own block
      // after settling, so neither half can affect the run that produced it.
      try {
        const entry = readLaunch(l.name, journaledLaunchId);
        if (entry?.session) {
          const receipt = attachSettlement(l, journaledLaunchId, entry.session);
          if (receipt?.settled) {
            logEvent(l.name, `startup-context-${receipt.settled.supplied_confirmed === true ? 'confirmed' : receipt.settled.supplied_confirmed === false ? 'contradicted' : 'unconfirmed'}`,
              `${journaledLaunchId} ${receipt.composed.sha256 ?? 'no-composition'}`);
          }
        }
      } catch (e) {
        logEvent(l.name, 'startup-context-settle-failed', `${journaledLaunchId} ${String(e).split('\n')[0]!.slice(0, 160)}`);
      }
    }
    if (journaledLaunchId && res.workspace_group_pending) {
      recoveryHolds.add(journaledLaunchId);
      logEvent(l.name, 'workspace-group-held', `${journaledLaunchId} writer absence unproved; retaining dispatch and reservation`);
    }
    let launchTrusted = true;

    // A session that ended short of ok on a pool claim is not quarantined
    // (H-687): the claim is kept, and the worker's next launch resumes it
    // from its record under a fenced generation. Quarantine would refuse
    // that resume. Authority that fails revalidation is quarantined either
    // way, and Helmo then returns the held ticket to the principal.
    if (journaledLaunchId && authorityLaunchId && admission.admissionId && !res.workspace_group_pending) {
      try {
        launchRevalidate(g, admission.admissionId, authorityLaunchId);
        if (res.cls === 'ok') settleLaunch(l.name, journaledLaunchId, 'complete');
        else if (claimedTicket) settleLaunch(l.name, journaledLaunchId, 'quarantined');
        else {
          launchQuarantine(g, admission.admissionId, authorityLaunchId, `Model session ended ${res.cls} before a trusted advance boundary.`);
          settleLaunch(l.name, journaledLaunchId, 'quarantined');
          logEvent(l.name, 'launch-quarantined', `${journaledLaunchId} session ${res.cls}`);
        }
      } catch (e) {
        launchTrusted = false;
        try {
          launchQuarantine(g, admission.admissionId, authorityLaunchId, `Authority failed revalidation after model output: ${String(e).split('\n')[0]!.slice(0, 120)}`);
          settleLaunch(l.name, journaledLaunchId, 'quarantined');
        } catch { /* recovery retries this exact launch; a kept claim is rechecked at resume */ }
        logEvent(l.name, 'launch-quarantined', `${journaledLaunchId} post-session revalidation failed`);
      }
    }
    // A claim the session left in progress stays with this worker: its next
    // launch resumes it. The two exceptions are an apparatus fault and
    // verified termination by the inactivity watchdog. Release never changes
    // the reservation, and only the still-current launch can write it.
    if (res.inactivity && journaledLaunchId) {
      const claim = res.inactivity.group_absent
        ? putDown(`its session was terminated after ${res.inactivity.limit_seconds}s without a model or tool event`)
        : 'group_unproved';
      recordInactivity(l.name, { at: new Date().toISOString(), launch_id: journaledLaunchId,
        ticket_id: claimedTicket ?? null, ...res.inactivity, claim });
    }
    if (journaledLaunchId && (res.inactivity || res.tool_friction?.length)) {
      try {
        recordRuntimeFriction(g, l, model, journaledLaunchId,
          [...(res.tool_friction ?? []), ...(res.inactivity ? ['session_stalled'] : [])]);
      } catch {
        logEvent(l.name, 'friction-record-failed', 'Work did not confirm automatic friction recording.');
      }
    }
    let claimKept = false;
    let claimReleased = false;
    let claimSettled = false;
    if (claimedTicket && journaledLaunchId) {
      if (!res.inactivity && res.cls === 'apparatus' && !res.workspace_group_pending) {
        claimReleased = putDown('its session never started') === 'released';
      }
      else if (!res.inactivity) {
        try {
          claimKept = ticketStatus(g, claimedTicket) === 'in_progress';
          if (claimKept) logEvent(l.name, 'claim-kept', `${claimedTicket} session ended ${res.cls}; the next launch resumes it`);
        } catch { /* a failed read changes nothing: the claim stays where Helmo has it */ }
      }
      if (!admission.admissionId && !res.workspace_group_pending) {
        try {
          settleLaunch(l.name, journaledLaunchId, res.cls === 'ok' ? 'complete' : 'quarantined');
          claimSettled = true;
        }
        catch (e) { logEvent(l.name, 'launch-settle-failed', `${journaledLaunchId} ${String(e).split('\n')[0]!.slice(0, 160)}`); }
      }
    }

    const durSec = Math.round((Date.now() - started) / 1000);
    ({ window: durWindow, mean: tAvg } = rollingMean(durWindow, durSec));
    console.log(res.outputTail.slice(-2000));
    console.log(`=== ${l.name} run ${i} ended (rc=${res.rc} class=${res.cls} ${durSec}s) ===`);

    // Production means work advanced, not bytes written (H-412): a note-only
    // update does not count, so an agent that reports "nothing to do" idles
    // instead of re-certifying itself busy.
    const produced = res.cls === 'ok' && launchTrusted ? tryActorActivity(g, l, before.max_seq) > 0 : false;
    const failStreak = res.cls === 'failure' ? streak(l.name, 'fail', true) : 0;
    const limitStreak = res.cls === 'transient' ? streak(l.name, 'limit', true) : 0;
    if (res.cls !== 'transient') streakReset(l.name, 'limit');
    if (res.cls !== 'failure') streakReset(l.name, 'fail');
    let action = ladderDecide(res.cls, {
      produced,
      failStreak,
      limitStreak,
      failCap: g.fail_cap,
      limitCap: g.limit_cap,
      limitWait: g.limit_wait_seconds,
      storeWide: l.workstream === '*',
    });
    if (action.act === 'blocked' && res.workspace_failure) {
      if (claimedTicket && claimReleased && claimSettled && res.workspace_refusal === 'writer_present') {
        // This launch never started. Neither a workflow claim nor an
        // unconfirmed release/settlement can take this path.
        workspaceDeferred.set(claimedTicket, performance.now() + WORKSPACE_RETRY_MS);
        logEvent(l.name, 'workspace-deferred', `${claimedTicket} writer_present; reservation retained; retry in ${WORKSPACE_RETRY_MS / 1000}s`);
        action = { act: 'continue' };
      } else {
        action = { act: 'blocked', reason: `ticket workspace allocation failed (${res.workspace_failure}) — reservation retained, fail closed` };
      }
    }
    logEvent(l.name, 'run-end', `iter=${i} rc=${res.rc} class=${res.cls} produced=${produced} dur=${durSec}s action=${action.act}`);

    if (l.workstream !== '*' && res.cls === 'ok') {
      try {
        if (produced) {
          const kept = declineDecide(streakMap(l.name, 'silent_decline'), [], true).streaks;
          streakMapSet(l.name, 'silent_decline', kept);
          keepRoutedState(g, l, kept);
        } else if (readyBefore !== null) {
          const afterIds = readyTicketIds(g, l);
          const unchanged = readyBefore.filter((id) => afterIds.includes(id));
          const decline = declineDecide(streakMap(l.name, 'silent_decline'), unchanged, false);
          if (unchanged.length) {
            logEvent(l.name, 'silent-decline', `tickets=${unchanged.join(',')} streaks=${unchanged.map((id) => `${id}:${decline.streaks[id]}`).join(',')}`);
            console.log(`rev: '${l.name}' left ready work unchanged: ${unchanged.join(', ')}.`);
          }
          if (decline.escalate.length) {
            const id = escalateSilentDeclines(g, l, decline.escalate);
            logEvent(l.name, 'silent-decline-escalated', `ticket=${id} work=${decline.escalate.join(',')}`);
          }
          // A routed count suppresses retries and resyncs. Commit it only
          // after the coordination write succeeds, so a transient failure retries.
          streakMapSet(l.name, 'silent_decline', decline.streaks);
          keepRoutedState(g, l, decline.streaks);
        }
      } catch (e) {
        logEvent(l.name, 'decline-check-failed', `after ${String(e).slice(0, 160)}`);
      }
    }

    // Write metered spend back to the ticket(s) this iteration touched (H-19).
    // Whole session charged to one ticket — finer attribution would be
    // pretend precision; the note names any others. A pool worker was
    // launched on the ticket Helmo claimed (or resumed) for it, so that ticket
    // carries the session even when the worker touched a ticket it filed more;
    // a free-roaming loop's best guess is its most-touched ticket.
    // Runs after close (record-spend accepts terminal tickets) and must never
    // affect the run.
    if (res.tokens || res.cost_usd) {
      try {
        const actorTouched = actorTickets(g, l, before.max_seq);
        const touched = claimedTicket
          ? [{ id: claimedTicket, events: 0 }, ...actorTouched.filter((t) => t.id !== claimedTicket)]
          : actorTouched;
        if (touched.length) {
          const [primary, ...rest] = touched;
          // Net out anything the agent self-reported this session: the meter
          // is authoritative, and a session must land in the totals exactly
          // once (H-57). Each guess is cancelled on the ticket that carries it
          // — a session-wide correction on the primary once left it at −62k
          // while a side ticket kept the +80k guess (H-187).
          const self = actorSelfSpend(g, l, before.max_seq);
          const guess = new Map(self.by_ticket.map((t) => [t.id, t]));
          const primaryGuess = guess.get(primary!.id);
          const tokens = (res.tokens ?? 0) - (primaryGuess?.tokens ?? 0);
          const cost = (res.cost_usd ?? 0) - (primaryGuess?.cost_usd ?? 0);
          if (tokens || cost) {
            const note =
              `Metered by Rev: loop '${l.name}' iteration ${i} (${run.provider}/${model}), whole session charged to this ticket` +
              (rest.length ? `; session also touched ${rest.map((t) => t.id).join(', ')}` : '') +
              (primaryGuess
                ? `; net of ${primaryGuess.tokens} tokens / $${primaryGuess.cost_usd.toFixed(2)} the agent self-reported here (the meter is authoritative)`
                : '') + '.';
            recordSpend(g, primary!.id, tokens, cost, (run.billing ?? 'metered') === 'subscription' ? 'api_equivalent_estimate' : 'provider_reported_metered', note);
            logEvent(l.name, 'spend', `iter=${i} ticket=${primary!.id} tokens=${tokens} cost=${cost}`);
          }
          for (const t of self.by_ticket) {
            if (t.id === primary!.id) continue;
            recordSpend(
              g, t.id, -t.tokens, -t.cost_usd, 'legacy_mixed_unknown',
              `Reconciled by Rev: loop '${l.name}' iteration ${i} self-reported ${t.tokens} tokens / $${t.cost_usd.toFixed(2)} here; cancelled — the metered session is charged to ${primary!.id}.`,
            );
            logEvent(l.name, 'spend', `iter=${i} ticket=${t.id} tokens=${-t.tokens} cost=${-t.cost_usd}`);
          }
        }
      } catch (e) {
        logEvent(l.name, 'spend-failed', `iter=${i} ${String(e).slice(0, 200)}`);
      }
    }

    // A flat-plan account is bounded by its plan bars, not cumulative notional
    // dollars, but a sudden change in either slope is still a real containment
    // signal. Compare against the baseline captured before this run, so the
    // iteration under judgment never dilutes its own rolling mean.
    if (res.cls === 'ok' && (run.billing ?? 'metered') === 'subscription') {
      const usageAfter = usageForModel(await refreshFor(run.runtime), model);
      const meanUsd = costBaseline.length
        ? costBaseline.reduce((sum, cost) => sum + cost, 0) / costBaseline.length
        : 0;
      const planPointsUsed = planPointsConsumed(usageBefore, usageAfter);
      const anomaly = anomalyDecide({
        observedUsd: res.cost_usd,
        meanUsd,
        windowSize: costBaseline.length,
        planPointsUsed,
        thresholds: {
          rateMultiple: g.anomaly_rate_multiple,
          minUsd: g.anomaly_min_usd,
          absPercent: g.anomaly_abs_percent,
        },
      });
      if (anomaly.act === 'trip') {
        const at = new Date().toISOString();
        logEvent(l.name, 'anomaly', anomaly.reason.replace(/^anomaly:\s*/, ''));
        sSet(l.name, 'BLOCKED', `kind=anomaly\nreason=${anomaly.reason}\nat=${at}\n`);
        let investigationTicket: string | null = null;
        try {
          investigationTicket = escalateBlocked(g, l, anomaly.reason, dir, 'anomaly', claimedTicket);
          logEvent(l.name, 'escalated', `ticket=${investigationTicket}`);
        } catch (e) {
          logEvent(l.name, 'escalate-failed', String(e).slice(0, 200));
        }
        writeBlockedDetail(dir, {
          kind: 'anomaly', reason: anomaly.reason,
          observed: { cost_usd: res.cost_usd ?? null, plan_points: planPointsUsed ?? null },
          measured_against: { mean_cost_usd: meanUsd, window: costBaseline.length, rate_multiple: g.anomaly_rate_multiple, absolute_plan_points: g.anomaly_abs_percent },
          at, investigation_ticket: investigationTicket,
        });
        console.log(`rev: ${anomaly.reason} — halting '${l.name}'.`);
        finishIteration();
        return;
      }
    }

    // A transient condition is the one moment the usage poller earns its keep
    // beyond a dashboard line (H-402). Poll it now — which cap is out, and when
    // it comes back, decides whether this is a wait or a decision. Before this,
    // every 429 got the same twenty blind fifteen-minute retries, which is how
    // 2026-08-26 became 34-42 hours of silence.
    if (res.cls === 'transient') {
      const snap =
        usesClaudeApi(run) ? null : run.runtime === 'codex' ? readCodexUsage() : g.usage_poll_seconds > 0 ? await pollUsage() : readUsage();
      const ex = exhaustedLimit(usageForModel(snap, model), g.limit_exhausted_percent);
      if (ex) logEvent(l.name, 'limit-identified', `cap="${ex.label}" percent=${ex.percent} resets=${ex.resets_at ?? '-'}`);
      action = limitDecide({
        limitStreak,
        limitCap: g.limit_cap,
        limitWait: g.limit_wait_seconds,
        blockHorizonSeconds: g.limit_block_horizon_seconds,
        exhausted: ex ? { label: ex.label, percent: ex.percent, resets_at: ex.resets_at } : null,
        message: res.limit?.message,
      });
      // An identified cap with another provider still standing is a switch,
      // not a wait and not a block (H-479): the next iteration's choiceDecide
      // skips the exhausted provider because the same snapshot that named the
      // cap here is the one it reads. An unidentified transient (a 529, an
      // outage) keeps the ladder — switching providers over a network blip
      // would turn every wobble into a migration.
      if (ex && action.act !== 'continue') {
        const alt = selectRun(l, providerUsage(), i + 1, g.limit_exhausted_percent);
        if (alt.choice.provider !== run.provider && !exhaustedChoice(alt.choice)) {
          logEvent(l.name, 'limit-switch', `cap="${ex.label}" — continuing on ${alt.choice.provider}/${alt.choice.model}`);
          console.log(`rev: cap "${ex.label}" is out — continuing on ${alt.choice.provider}/${alt.choice.model}.`);
          streakReset(l.name, 'limit');
          action = { act: 'continue' };
        }
      }
    }

    // Burn breaker (H-412). The ladder judges how the iteration ended; this
    // judges what the loop has cost. Only 'continue' is checked — every other
    // action is already stopping. Evaluated after the spend write above so the
    // window includes the iteration that just ran.
    if (action.act === 'continue') {
      const continueStreak = streak(l.name, 'continue', true);
      const w = burnWindow(l.name);
      const trip = breakerDecide(
        { hourUsd: w.hourUsd, dayUsd: w.dayUsd, continueStreak },
        {
          usdPerHour: l.burn_usd_per_hour ?? g.burn_usd_per_hour,
          usdPerDay: l.burn_usd_per_day ?? g.burn_usd_per_day,
          continueCap: l.continue_cap ?? g.continue_cap,
        },
        run.billing ?? 'metered',
      );
      if (trip.act === 'trip') {
        logEvent(l.name, 'breaker', trip.reason);
        console.log(`rev: ${trip.reason} — halting '${l.name}'.`);
        streakReset(l.name, 'continue');
        action = { act: 'blocked', reason: trip.reason };
      }
    } else {
      streakReset(l.name, 'continue');
    }

    switch (action.act) {
      case 'blocked': {
        const trippedKind = action.reason.startsWith('burn breaker:') ? 'burn' : undefined;
        const at = new Date().toISOString();
        // Best-effort check only: a duplicate escalation beats a silent block.
        let standing: string | null = null;
        try {
          standing = openEscalation(g, l);
        } catch { /* fall through to escalate */ }
        let prior: { kind?: string; reason?: string; investigation_ticket?: string } = {};
        let release: { ticket?: string; reason?: string; attempts?: number; dispositions?: number } = {};
        try { prior = JSON.parse(readFileSync(join(dir, 'BLOCKED.json'), 'utf8')) as typeof prior; } catch { /* no structured predecessor */ }
        try { release = JSON.parse(readFileSync(join(dir, '.auto_release.json'), 'utf8')) as typeof release; } catch { /* no released predecessor */ }
        const preservedKind = !trippedKind && standing === prior.investigation_ticket && ['anomaly', 'capacity', 'burn'].includes(prior.kind ?? '')
          ? prior.kind as 'anomaly' | 'capacity' | 'burn'
          : undefined;
        const kind = trippedKind ?? preservedKind;
        sSet(l.name, 'BLOCKED', `${kind ? `kind=${kind}\n` : ''}reason=${action.reason}\nat=${at}\n`);
        if (!kind) {
          for (const stale of ['BLOCKED.json', '.auto_release.json']) {
            try { unlinkSync(join(dir, stale)); } catch { /* absent */ }
          }
        }
        logEvent(l.name, 'blocked', `reason=${action.reason}`);
        if (standing) {
          if (kind) {
            writeFileSync(join(dir, 'BLOCKED.json'), `${JSON.stringify({ kind, reason: action.reason, at, investigation_ticket: standing }, null, 2)}\n`);
            if (preservedKind) {
              writeFileSync(join(dir, '.auto_release.json'), `${JSON.stringify({
                reason: action.reason,
                ticket: standing,
                at,
                attempts: release.attempts ?? 1,
                dispositions: release.ticket === standing && release.reason === action.reason ? release.dispositions ?? 0 : 0,
                relapse_recorded: false,
              })}\n`);
            }
          }
          console.log(`rev: '${l.name}' BLOCKED — escalation ${standing} already open; not filing another.`);
          logEvent(l.name, 'escalation-standing', `ticket=${standing}`);
          finishIteration();
          return;
        }
        try {
          const id = escalateBlocked(g, l, action.reason, dir, kind, claimedTicket, res.workspace_failure !== undefined);
          if (kind) writeFileSync(join(dir, 'BLOCKED.json'), `${JSON.stringify({ kind, reason: action.reason, at, investigation_ticket: id }, null, 2)}\n`);
          console.log(`rev: '${l.name}' BLOCKED — escalated as Helm ticket ${id}.`);
          logEvent(l.name, 'escalated', `ticket=${id}`);
        } catch (e) {
          console.error(`rev: '${l.name}' BLOCKED — AND the escalation to Helm failed (${String(e).slice(0, 200)}). The principal must find this in the dashboard/status.`);
          logEvent(l.name, 'escalate-failed', String(e).slice(0, 200));
        }
        finishIteration();
        return;
      }
      case 'limit_wait': {
        const retryAt = Date.now() + action.waitSeconds * 1000;
        sSet(l.name, 'LIMIT', `attempt=${action.attempt}\nretry_s=${action.waitSeconds}\n`);
        logEvent(l.name, 'limit-wait', `attempt=${action.attempt} retry_s=${action.waitSeconds}`);
        console.log(`rev: transient condition — parking '${l.name}' ${action.waitSeconds}s (attempt ${action.attempt}/${g.limit_cap}).`);
        finishIteration();
        while (Date.now() < retryAt && !sHas(l.name, 'STOP') && !sHas(l.name, 'BLOCKED')) {
          await sleep(Math.max(0, Math.min(1, (retryAt - Date.now()) / 1000)));
        }
        sClear(l.name, 'LIMIT');
        continue;
      }
      case 'idle': {
        streakReset(l.name, 'fail', 'limit');
        // If the cursor read fails, idle at the seq we entered on rather than
        // guessing forward: too low costs one redundant wake, too high skips
        // motion silently.
        const polledAfter = tryWakeCheck(g, l, 0);
        const after = polledAfter && ownHeldWork(g, l, polledAfter, false);
        if (after && !after.ready_count) tryDispatch();
        // A store-wide session may make its final queue read before it exits.
        // Advancing to a snapshot taken after that exit would acknowledge any
        // event in between without ever showing it to the session. Retain the
        // pre-session cursor for store-wide passes: motion during the pass is
        // delivered at least once on the next wake. Scoped passes retain it
        // only when Work reports a readiness edge during the pass: that work
        // is offered on the next poll, while a ticket the session already saw
        // and declined still advances and cannot wake forever.
        const cursor = l.workstream === '*' || (after?.newly_ready_count ?? 0) > 0
          ? before.max_seq
          : (after?.max_seq ?? before.max_seq);
        const ready = after?.ready_count ?? before.ready_count;
        const held = after?.held_count ?? before.held_count ?? 0;
        const retryClaim = claimedTicket && !admission.workflowAttemptId && launchTrusted && !res.workspace_group_pending
          && (claimKept || after?.retryable_claims?.some((claim) => claim.ticket_id === claimedTicket && claim.session === seatId(l)))
          ? claimedTicket : undefined;
        const reason = retryClaim
          ? `retained ${retryClaim}; waiting for a Work event or a paced claim retry`
          : produced
          ? 'store-wide pass complete; waiting for motion from someone else'
          : ready > 0
          ? `${ready} executable ticket${ready === 1 ? '' : 's'} remained after an iteration made no advancing change`
          : held > 0
            ? `${held} ticket${held === 1 ? ' remains' : 's remain'} in this seat's hands, but none is executable`
            : 'no executable work is owned by this seat or ready in its watched scope';
        // First line stays the cursor for compatibility with older readers;
        // the second makes an idle seat's wait legible without writing motion
        // back into Helmo and waking the same seat again (H-954).
        const step = retryClaim && priorClaimRetry?.ticket === retryClaim
          ? Math.min(priorClaimRetry.step + 1, CLAIM_RETRY_SECONDS.length - 1) : 0;
        const retryLine = retryClaim
          ? `claim-retry ${retryClaim} ${step} ${Date.now() + CLAIM_RETRY_SECONDS[step]! * 1000}\n` : '';
        sSet(l.name, 'IDLE', `${cursor}\n${reason}\n${retryLine}`);
        sSet(l.name, 'IDLE_AT', String(Date.now()));
        console.log(`rev: ${produced ? 'pass complete' : 'no production this iteration'} — IDLE at seq ${cursor}: ${reason}.`);
        break;
      }
      case 'continue':
        if (res.cls === 'ok') streakReset(l.name, 'fail', 'limit');
        break;
    }

    priorClaimRetry = undefined;
    // Close-out is complete: count exits and inter-iteration waits must honor
    // a pending drain too, without waiting for a throttle or the next poll.
    finishIteration();
    if (countReached()) return;

    // Inter-iteration velocity throttle, honoring live sentinel changes.
    const pace = parseFloat(sValue(l.name, 'PACE') ?? '') || 1;
    let throttle = velocityToPause(pace, tAvg);
    while (throttle > 0 && !sHas(l.name, 'STOP') && !sHas(l.name, 'BLOCKED') && sValue(l.name, 'PACE') !== 'park') {
      const step = Math.min(g.poll_seconds, throttle);
      await sleep(step);
      throttle -= step;
    }
  }
}
