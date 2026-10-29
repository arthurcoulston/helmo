// The fleet supervisor: one child process per roster loop, respawns decided by
// the ladder's respawn policy, graceful drain on SIGTERM/SIGINT. Each loop
// explicitly defers signals past its in-flight async session and close-out,
// so the SIGTERM cascade here IS the drain: agents finish their
// close-out, then exit. That deferral is a courtesy the cascade extends, never
// a guarantee the session can rely on: what actually keeps an agent's turn
// intact is its own process group (shim.ts, H-467), because the signals that
// broke it came from outside this file — launchd and systemd stopping the
// job, a hangup on a shell-started fleet. The supervisor owns processes, never judgment: a halt
// sentinel (STOP/HOLD/BLOCKED) is a decision made below or beside it, honored
// until an operator clears it — the poll picks the loop back up within
// poll_seconds of `rev resume`.
import { spawn, ChildProcess } from 'node:child_process';
import { ancestryBroken, ancestryStamp } from './ancestry.js';
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadRoster, revHome, stateDir, validateRefinementPreparationConfig } from './config.js';
import { respawnDecide } from './ladder.js';
import { pollUsage } from './usage.js';
import { rotateOpenFd } from './logretention.js';
import { pruneRetainedContent } from './startup-context.js';
import { logEvent, occupiedPid, pidAlive, runningStamp, sClear, sGet, sHas, sSet, streakReset } from './sentinels.js';
import { endSessionGroup, sessionGroupsOf } from './shim.js';
import { REDEPLOY_EXIT, RedeployRequest, armRedeployWatch, readRedeploy, reportRedeployLanded } from './redeploy.js';
import { agentFalseAlarmDisposition, answeredResumeEscalation, completeAnsweredResume, createBuildingRequestAssignment, createFeedbackAssignment, createIntakeAssignment, createResearchAssignment, failAnsweredResume, recordAgentResumeFailure, recordRelapse, researchHandoffSeat, releaseSetMoved, cliError, ticketStatus } from './helm.js';
import { GlobalConfig, LoopConfig } from './types.js';
import { completeActivation, deploymentFile, recordRestart, refuseStart } from './deployment.js';
import { readSelection, releasePinProblems, selectionFile } from './release.js';
import { target } from './install.js';
import { intakePreparationPass } from './intake-preparation.js';
import { projectStartPass } from './project-start.js';
import { researchFeedbackPass } from './research-feedback.js';
import { commandName } from './command-name.js';
import { refinementCommitPass } from './refinement-commit.js';
import { refinementPreparationPass } from './refinement-preparation.js';
import { isolatedRefinementCallbacks } from './refinement-artifact.js';
import { eventDetail, refinementPreparationPass as gpRefinementExecutorPass } from './gp-refinement-executor.js';
import { consumeRuntimeRecovery } from './runtime-recovery.js';
import { buildingRequestPass } from './gp-building-request.js';

const SUP = 'supervisor';

interface Slot {
  cfg: LoopConfig;
  child: ChildProcess | null;
  fd: number | null; // console.log append handle while the child lives
  startedAt: number;
  restartStreak: number; // consecutive unhealthy exits
  respawnAt: number | null; // backoff expiry (ms epoch); null = waiting on sentinels/foreign pid
  resumeTicket: string | null; // answered block ticket awaiting a healthy restart
  resumeOrigin: 'agent' | 'answer' | null;
  resumeDetail: { kind: 'anomaly' | 'capacity' | 'burn'; reason: string; ticket: string; attempts: number; dispositions: number } | null;
  reloading: boolean; // a RELOAD asked this child to exit; its exit is not a failure (H-891)
}

function halted(name: string): boolean {
  return sHas(name, 'STOP') || sHas(name, 'HOLD') || sHas(name, 'BLOCKED') || scheduledResumeAt(name) !== null;
}

function scheduledResumeAt(name: string): number | null {
  const raw = sGet(name, 'LIMIT');
  const value = raw?.split('\n').find((line) => line.startsWith('resume_at='))?.slice('resume_at='.length);
  if (!value) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}

function agentResume(g: GlobalConfig, l: LoopConfig): { ticket: string; kind: 'anomaly' | 'capacity' | 'burn'; reason: string; attempts: number; dispositions: number } | null {
  try {
    const detail = JSON.parse(readFileSync(join(stateDir(l.name), 'BLOCKED.json'), 'utf8')) as { kind?: string; reason?: string; investigation_ticket?: string };
    if (!['anomaly', 'capacity', 'burn'].includes(detail.kind ?? '') || !detail.reason || !detail.investigation_ticket) return null;
    const historyPath = join(stateDir(l.name), '.auto_release.json');
    let previous: { ticket?: string; reason?: string; at?: string; relapse_recorded?: boolean; attempts?: number; dispositions?: number } = {};
    try { previous = JSON.parse(readFileSync(historyPath, 'utf8')) as typeof previous; } catch { /* first release */ }
    const sameIncident = previous.ticket === detail.investigation_ticket;
    const dispositions = agentFalseAlarmDisposition(g, detail.investigation_ticket, detail.reason);
    if (!dispositions) {
      if (sameIncident && previous.reason === detail.reason && !previous.relapse_recorded) {
        recordRelapse(g, l, detail.investigation_ticket, detail.reason);
        writeFileSync(historyPath, `${JSON.stringify({ ...previous, relapse_recorded: true })}\n`);
      }
      return null;
    }
    if (sameIncident && previous.reason === detail.reason) {
      if (dispositions <= (previous.dispositions ?? 0)) {
        if (!previous.relapse_recorded) {
          recordRelapse(g, l, detail.investigation_ticket, detail.reason);
          writeFileSync(historyPath, `${JSON.stringify({ ...previous, relapse_recorded: true })}\n`);
        }
        return null;
      }
      if (Date.now() - Date.parse(previous.at ?? '') < g.relapse_window_seconds * 1000) return null;
    }
    const attempts = sameIncident && previous.reason === detail.reason ? (previous.attempts ?? 0) + 1 : 1;
    writeFileSync(historyPath, `${JSON.stringify({ ticket: detail.investigation_ticket, reason: detail.reason, at: new Date().toISOString(), attempts, dispositions })}\n`);
    return { ticket: detail.investigation_ticket, kind: detail.kind as 'anomaly' | 'capacity' | 'burn', reason: detail.reason, attempts, dispositions };
  } catch {
    return null;
  }
}

/** Resolves with the process exit code: 0 for a drain that should stay down,
 *  REDEPLOY_EXIT for one the service manager must bring back (H-1046). */
export function runFleet(g: GlobalConfig, loops: Record<string, LoopConfig>): Promise<number> {
  validateRefinementPreparationConfig(g);
  const existing = occupiedPid(SUP);
  if (existing) {
    throw new Error(`A supervisor is already running (PID ${existing}). Check: ${commandName} status`);
  }
  if (sHas(SUP, 'RUNNING')) {
    // A previous supervisor died without cleanup (crash, power loss). Say so:
    // this line is the diagnosis H-154 spent a night without.
    const stale = sGet(SUP, 'RUNNING')?.split('\n')[0] ?? '?';
    logEvent(SUP, 'stale-marker', `pid=${stale} cleared`);
    console.log(`rev: previous supervisor (pid ${stale}) left a stale marker — clearing it and starting.`);
  }
  sSet(SUP, 'RUNNING', runningStamp());
  const selected = selectionFile();
  if (selected) {
    const selection = readSelection(selected);
    // Before anything is reported running: do the Helmo entry points these
    // loops will actually use name the release that was selected? The
    // supervisor is the one process a release change restarts, which makes it
    // the only one placed to refuse on behalf of the ones it does not — and
    // the loops it would otherwise start are not merely degraded, they cannot
    // read Helmo at all (H-3103). Only the two roster globals are judged here:
    // they are the paths this process reads itself. The wider hand-written
    // consumer set — launchd argv, desk and seat MCP configs, the operator's
    // shell alias — is instance data outside any release's reach, and
    // crew:tools/estate/release-pins.mjs is what sweeps it.
    const stranded = selection ? releasePinProblems(selection, { helmo_cli: g.helmo_cli, helmo_mcp_server: g.helmo_mcp_server }) : [];
    if (selection && stranded.length) {
      const detail = `roster.toml [global] disagrees with the selected release ${selection.release}: ${stranded.join('; ')}`;
      refuseStart(deploymentFile(selected), selection, detail);
      // The redeploy that brought this supervisor back DID land, so discharge
      // its sentinel exactly as an ordinary startup does below. Left standing
      // it refuses the very `release activate` this refusal tells the operator
      // to run once the paths are repaired — a refusal that cannot be recovered
      // from is worse than the strand it replaced. No landing note is attempted:
      // it would go through the Helmo CLI this refusal just called unreachable.
      if (readRedeploy()) sClear(SUP, 'REDEPLOY');
      logEvent(SUP, 'fleet-refused', detail);
      console.error(
        `rev: refusing to start the fleet — ${detail}\n`
        + '  Every loop would launch and then fail every Helmo read as an incoherent release set.\n'
        + `  Point those paths inside ${selection.directory} in ${join(revHome(), 'roster.toml')}, then: ${commandName} service start`,
      );
      sClear(SUP, 'RUNNING');
      // Exit 0 on purpose: that is the exit the service manager leaves down.
      // A refusal the manager restarts is a crash loop that buries its reason.
      return Promise.resolve(0);
    }
    // Finishing an activation and coming back from an ordinary restart are
    // different records: the first completes a pending attempt, the second
    // corrects live evidence the service manager has just made stale (H-2985).
    if (selection && !completeActivation(deploymentFile(selected), selection, target().label)) {
      recordRestart(deploymentFile(selected), selection, target().label);
    }
  }
  process.on('exit', () => sClear(SUP, 'RUNNING'));
  // A REDEPLOY found at startup is the record of the restart that just
  // happened, not an ask. Clearing it here, before any poll can read it, is
  // what keeps a redeploy from looping forever (H-1046).
  const landed = readRedeploy();
  if (landed) sClear(SUP, 'REDEPLOY');

  const slots = new Map<string, Slot>();
  let shuttingDown = false;
  let preparationPending: Promise<unknown> | null = null;
  let finished = false;
  let drainAt = 0;
  let redeploying: RedeployRequest | null = null;
  const lineage = ancestryStamp();

  // A supervisor outlives its release only inside an activation: the two roster
  // globals it read at startup still name the outgoing tree, and from the
  // moment the selection moves Helmo refuses every call it makes. Reported as
  // whichever check happened to ask, that reads as a fault in that check —
  // `answer-resume-check-failed` on the one loop unlucky enough to need a
  // resume in that window cost an agent an iteration to re-diagnose, and
  // events.log is not where anyone looks for an outage (H-3530). True once, so
  // said once, and said on the console because it is a far larger statement
  // than any single check's: this process can no longer read Helmo at all.
  // A false answer leaves the caller's own line to its own failure.
  let announcedRelease = false;
  const reportReleaseMove = (loop: string, at: string, e: unknown): boolean => {
    const moved = releaseSetMoved(e);
    if (!moved) return false;
    logEvent(loop, 'release-set-moved', `at=${at} running=${moved.running} selected=${moved.selected}`);
    if (announcedRelease) return true;
    announcedRelease = true;
    console.error(
      `rev: the release set moved under this supervisor — it reads Helmo at ${moved.running}, and ${moved.selected} is now selected.\n`
      + '  Every Helmo call it makes is refused from here, so no loop resume or completion can be recorded until it restarts on the selected release.\n'
      + `  An activation in flight restarts the fleet itself; if none is: ${commandName} redeploy`,
    );
    return true;
  };

  return new Promise<number>((resolve) => {
    const finishIfDrained = () => {
      if (!shuttingDown || finished) return;
      if (preparationPending) return;
      for (const s of slots.values()) if (s.child) return;
      finished = true;
      clearInterval(timer);
      if (usageTimer) clearInterval(usageTimer);
      if (intakeTimer) clearInterval(intakeTimer);
      if (redeploying) {
        // Exit unsuccessfully on purpose: that is the exit launchd and systemd
        // restart, and the supervisor that returns is the new code.
        armRedeployWatch(g);
        logEvent(SUP, 'fleet-stop', `drained for redeploy (exit ${REDEPLOY_EXIT})`);
        console.log('rev: fleet drained to redeploy — exiting for the service manager to start the new code.');
        resolve(REDEPLOY_EXIT);
        return;
      }
      logEvent(SUP, 'fleet-stop', 'drained');
      console.log('rev: fleet drained — supervisor exiting.');
      resolve(0);
    };

    const launch = (s: Slot) => {
      const name = s.cfg.name;
      sClear(name, 'BACKOFF');
      // Re-invoke this same entry (dist/cli.js, or the .ts under tsx in dev) so
      // the child is exactly the v0 single-loop driver.
      const fd = openSync(join(stateDir(name), 'console.log'), 'a');
      const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, 'run', name], {
        stdio: ['ignore', fd, fd],
      });
      s.child = child;
      s.fd = fd;
      s.startedAt = Date.now();
      s.respawnAt = null;
      logEvent(SUP, 'spawn', `loop=${name} pid=${child.pid}`);
      console.log(`rev: spawned loop '${name}' (pid ${child.pid}) — console: ${join(stateDir(name), 'console.log')}`);

      const onGone = (code: number | null) => {
        if (s.fd !== null) closeSync(s.fd);
        s.child = null;
        s.fd = null;
        if (shuttingDown) {
          logEvent(SUP, 'exit', `loop=${name} code=${code} (drain)`);
          finishIfDrained();
          return;
        }
        // A requested reload (H-891): the exit is ours, so it neither fails a
        // pending resume nor counts toward the backoff streak. The halt check
        // is read here, at the exit, so a STOP/HOLD/BLOCKED that arrived at any
        // point during the reload keeps the loop down. Nothing here clears one.
        if (s.reloading) {
          s.reloading = false;
          s.restartStreak = 0;
          try { s.cfg = loadRoster().loops[name] ?? s.cfg; } catch { /* the child reports a bad roster itself */ }
          if (halted(name)) {
            logEvent(SUP, 'exit', `loop=${name} code=${code} action=await_clearance (reload)`);
            console.log(`rev: loop '${name}' exited for reload but a halt sentinel is present — will respawn when cleared.`);
          } else {
            logEvent(SUP, 'exit', `loop=${name} code=${code} action=respawn wait=0s (reload)`);
            launch(s);
          }
          return;
        }
        if (s.resumeTicket) {
          const ticket = s.resumeTicket;
          const origin = s.resumeOrigin;
          const released = s.resumeDetail;
          s.resumeTicket = null;
          s.resumeOrigin = null;
          s.resumeDetail = null;
          const detail = `process exited with code ${code ?? 'unknown'} after ${Math.round((Date.now() - s.startedAt) / 1000)}s`;
          const structured = origin === 'agent' && released ? (() => {
            const dir = stateDir(name);
            let reason = released.reason;
            try {
              const current = sGet(name, 'BLOCKED')?.split('\n').find((line) => line.startsWith('reason='))?.slice('reason='.length);
              if (current) reason = current;
            } catch { /* preserve the release cause */ }
            writeFileSync(join(dir, 'BLOCKED.json'), `${JSON.stringify({ kind: released.kind, reason, at: new Date().toISOString(), investigation_ticket: ticket }, null, 2)}\n`);
            writeFileSync(join(dir, '.auto_release.json'), `${JSON.stringify({ ticket, reason, at: new Date().toISOString(), attempts: released.attempts, dispositions: reason === released.reason ? released.dispositions : 0, relapse_recorded: true })}\n`);
            return { kind: released.kind, reason };
          })() : null;
          sSet(name, 'BLOCKED', structured
            ? `kind=${structured.kind}\nreason=${structured.reason}\nautomatic_resume_failed=${detail}\nat=${new Date().toISOString()}\n`
            : `automatic resume failed: ${detail}\nat=${new Date().toISOString()}\n`);
          try {
            if (origin === 'answer') failAnsweredResume(g, s.cfg, ticket, detail);
            if (origin === 'agent' && structured) recordAgentResumeFailure(g, s.cfg, ticket, structured.reason, detail);
            logEvent(name, origin === 'agent' ? 'agent-resume-failed' : 'resume-failed', `ticket=${ticket} ${detail}`);
          } catch (e) {
            logEvent(name, 'resume-failure-alarm-failed', `ticket=${ticket} ${String(e).slice(0, 200)}`);
          }
        }
        const uptime = Math.round((Date.now() - s.startedAt) / 1000);
        const healthy = code === 0 && uptime >= g.min_uptime_seconds;
        s.restartStreak = healthy ? 0 : s.restartStreak + 1;
        const action = respawnDecide({
          halted: halted(name),
          exitCode: code,
          uptimeSeconds: uptime,
          restartStreak: s.restartStreak,
          backoffBase: g.respawn_backoff_seconds,
          backoffCap: g.respawn_backoff_cap_seconds,
          minUptime: g.min_uptime_seconds,
        });
        logEvent(SUP, 'exit', `loop=${name} code=${code} uptime=${uptime}s action=${action.act}${action.act === 'respawn' ? ` wait=${action.waitSeconds}s` : ''}`);
        if (action.act === 'await_clearance') {
          console.log(`rev: loop '${name}' halted itself (sentinel present) — will respawn when cleared.`);
        } else if (action.waitSeconds === 0) {
          launch(s);
        } else {
          s.respawnAt = Date.now() + action.waitSeconds * 1000;
          sSet(name, 'BACKOFF', `attempt=${s.restartStreak}\nretry_at=${new Date(s.respawnAt).toISOString()}\n`);
          console.log(`rev: loop '${name}' exited unhealthily (code ${code}, up ${uptime}s) — respawn in ${action.waitSeconds}s (streak ${s.restartStreak}).`);
        }
      };
      child.on('exit', onGone);
      child.on('error', (e) => {
        logEvent(SUP, 'spawn-error', `loop=${name} ${String(e).slice(0, 200)}`);
        onGone(null);
      });
    };

    const poll = () => {
      // Orphan watchdog (H-281): a launchd supervisor has an empty lineage
      // that can never break; a shell- or wrapper-started one whose recorded
      // ancestor chain breaks has lost its operator. Drain rather than run
      // unattended — the 2026-08-28 swarm was ~28 such trees, some driving
      // duplicate fleets against the live store for six days.
      // A redeploy asked for by a loop that shipped a fix to rev's own code
      // (H-1046). An ordinary drain, so in-flight iterations still finish.
      if (!shuttingDown && sHas(SUP, 'REDEPLOY')) {
        redeploying = readRedeploy();
        drain('redeploy');
      }
      if (!shuttingDown && ancestryBroken(lineage)) {
        logEvent(SUP, 'orphaned', `lineage [${lineage.join(' < ')}] broken`);
        drain('orphaned');
      }
      // Drain escalation (H-281): past the grace a straggler is wedged, and a
      // drain that never ends gets an operator kill -9 and leaves orphans.
      if (shuttingDown && drainAt && g.drain_grace_seconds > 0 && Date.now() - drainAt > g.drain_grace_seconds * 1000) {
        for (const s of slots.values()) {
          if (s.child) {
            // The loop's agent CLI runs in its own detached group (shim.ts,
            // H-467), so SIGKILLing the loop alone is not enough: the CLI
            // reparents to init and keeps working, and the fleet that comes
            // back a second later spawns a SECOND session for the same seat —
            // same ready queue, same Helmo actor, same working trees (H-1089).
            // Enumerate before the kill: once the loop is gone its children
            // are init's and no longer findable from here.
            const sessions = sessionGroupsOf(s.child.pid);
            logEvent(SUP, 'drain-kill', `loop=${s.cfg.name} pid=${s.child.pid}`);
            s.child.kill('SIGKILL');
            for (const group of sessions) {
              logEvent(SUP, 'drain-kill-session', `loop=${s.cfg.name} group=${group}`);
              endSessionGroup(group);
            }
          }
        }
        drainAt = 0; // once; exit events finish the drain
      }
      // The startup receipts' retention pass. Self-throttled to once a day,
      // so this is a timestamp read on every other tick. Here because the
      // 90-day horizon is the control that made retaining a second copy of
      // each launch's context acceptable, and until this call existed nothing
      // enforced it but an operator typing `--prune --apply` (H-3637, H-3642).
      // Logged whenever it RUNS and not only when it drops something: a
      // retention pass nobody can see run is halfway back to a horizon
      // nothing enforces. Once a day, so it costs one line.
      const pruned = pruneRetainedContent();
      if (pruned.ran) logEvent(SUP, 'startup-context-pruned', `dropped=${pruned.dropped} bytes=${pruned.bytes}`);
      for (const s of slots.values()) {
        // Rotate the live console.log in place — a long-running loop never
        // reopens its fd, so unbounded growth is only caught here, not at
        // spawn (H-434).
        if (s.child && s.fd !== null) rotateOpenFd(join(stateDir(s.cfg.name), 'console.log'), s.fd);
        if (s.child && s.resumeTicket && Date.now() - s.startedAt >= g.min_uptime_seconds * 1000) {
          const ticket = s.resumeTicket;
          try {
            const closed = completeAnsweredResume(g, ticket, join(stateDir(s.cfg.name), 'RUNNING'), s.resumeOrigin === 'agent');
            if (s.resumeOrigin === 'agent') {
              for (const record of ['BLOCKED.json', '.auto_release.json']) {
                try { unlinkSync(join(stateDir(s.cfg.name), record)); } catch { /* absent */ }
              }
            }
            s.resumeTicket = null;
            s.resumeOrigin = null;
            s.resumeDetail = null;
            logEvent(s.cfg.name, 'resume-complete', `ticket=${ticket}${closed ? '' : ' already closed by someone else'}`);
          } catch (e) {
            if (!reportReleaseMove(s.cfg.name, 'resume-completion', e)) {
              logEvent(s.cfg.name, 'resume-completion-failed', `ticket=${ticket} ${cliError(e).slice(0, 200)}`);
            }
          }
        }
        if (!shuttingDown && sHas(s.cfg.name, 'RELOAD')) {
          sClear(s.cfg.name, 'RELOAD');
          if (s.child && !s.reloading) {
            // SIGTERM is the loop's graceful stop: it lands at the iteration
            // boundary (loop.ts), so an agent mid-turn finishes. No drain
            // grace applies, so nothing is killed.
            s.reloading = true;
            logEvent(SUP, 'reload', `loop=${s.cfg.name} pid=${s.child.pid}`);
            s.child.kill('SIGTERM');
          } else if (!s.child) {
            // Down (halted, backing off or foreign): its next start reads the
            // roster anyway, and a reload never starts a halted loop.
            logEvent(SUP, 'reload-noop', `loop=${s.cfg.name} not running under this supervisor`);
          }
        }
        if (s.child || shuttingDown) continue;
        const name = s.cfg.name;
        try { consumeRuntimeRecovery(name); } catch (e) {
          logEvent(name, 'runtime-recovery-check-failed', String(e).slice(0, 200));
        }
        const resumeAt = scheduledResumeAt(name);
        if (resumeAt !== null) {
          if (Date.now() < resumeAt) continue;
          sClear(name, 'LIMIT');
          logEvent(name, 'capacity-resume', `scheduled=${new Date(resumeAt).toISOString()}`);
        }
        if (sHas(name, 'BLOCKED')) {
          try {
            const agent = agentResume(g, s.cfg);
            const ticket = agent?.ticket ?? answeredResumeEscalation(g, s.cfg);
            if (ticket) {
              s.resumeTicket = ticket;
              s.resumeOrigin = agent ? 'agent' : 'answer';
              s.resumeDetail = agent;
              sClear(name, 'BLOCKED');
              streakReset(name, 'fail', 'limit');
              logEvent(name, agent ? 'agent-resume' : 'answer-resume', `ticket=${ticket} BLOCKED cleared${agent ? ` reason=${agent.reason}` : ''}`);
            }
          } catch (e) {
            if (!reportReleaseMove(name, 'answer-resume-check', e)) {
              logEvent(name, 'answer-resume-check-failed', String(e).slice(0, 200));
            }
          }
        }
        if (s.respawnAt !== null) {
          if (Date.now() < s.respawnAt) continue;
          if (halted(name)) {
            // Operator halted the loop during its backoff; the halt wins.
            s.respawnAt = null;
            sClear(name, 'BACKOFF');
            logEvent(SUP, 'backoff-halted', `loop=${name}`);
            continue;
          }
          launch(s);
        } else if (!halted(name) && !occupiedPid(name)) {
          // Sentinels cleared (rev resume), or a foreign process died: take it.
          s.restartStreak = 0;
          launch(s);
        }
      }
      finishIfDrained();
    };
    const timer = setInterval(poll, g.poll_seconds * 1000);

    // Max-plan usage (H-278). Guidance, never a gate: pollUsage never throws,
    // and nothing above waits on it.
    const usageTimer =
      g.usage_poll_seconds > 0 ? setInterval(() => void pollUsage(), g.usage_poll_seconds * 1000) : null;
    if (usageTimer) void pollUsage();

    // The existing supervisor poll is the scheduler: no inbound listener and
    // no second daemon. The origin and checkout opt in; the capability itself
    // is read by the adapter from Mac Keychain on every signed pass.
    const intake = () => {
      if (shuttingDown || slots.size === 0 || !g.intake_preparation_origin || !g.intake_preparation_checkout) return;
      const dir = stateDir(SUP);
      void intakePreparationPass({
        origin: g.intake_preparation_origin,
        checkout: g.intake_preparation_checkout,
        stateFile: join(dir, 'intake-preparation.json'),
        resultFile: join(dir, 'intake-preparation-result.json'),
        assign: (body) => createIntakeAssignment(g, body),
        assignmentStatus: (ticketId) => ticketStatus(g, ticketId),
      }).then((result) => {
        if (result !== 'idle' && result !== 'heartbeat') logEvent(SUP, 'intake-preparation', `result=${result}`);
      }).catch((error) => logEvent(SUP, 'intake-preparation-error', String(error).replace(/\s+/g, ' ').slice(0, 200)));
      // The client research handoffs ride the same opt-in, and run only for an
      // installation that names the seat they file to: an approved project
      // start (H-2178) and each batch of a client's new research remarks
      // (H-2184) each become one assignment, with nobody filing it.
      let researchSeat: string | null = null;
      try {
        researchSeat = researchHandoffSeat(g);
      } catch (error) {
        logEvent(SUP, 'research-handoff-error', String(error).replace(/\s+/g, ' ').slice(0, 200));
      }
      if (researchSeat) {
        void projectStartPass({
          origin: g.intake_preparation_origin,
          stateFile: join(dir, 'project-start.json'),
          lastRunFile: join(dir, 'project-start-last.json'),
          assign: (body) => createResearchAssignment(g, body),
        }).then((result) => {
          if (result !== 'idle') logEvent(SUP, 'project-start', `result=${result}`);
        }).catch((error) => logEvent(SUP, 'project-start-error', String(error).replace(/\s+/g, ' ').slice(0, 200)));
        void researchFeedbackPass({
          origin: g.intake_preparation_origin,
          stateFile: join(dir, 'research-feedback.json'),
          lastRunFile: join(dir, 'research-feedback-last.json'),
          assign: (body) => createFeedbackAssignment(g, body),
        }).then((result) => {
          if (result !== 'idle') logEvent(SUP, 'research-feedback', `result=${result}`);
        }).catch((error) => logEvent(SUP, 'research-feedback-error', String(error).replace(/\s+/g, ' ').slice(0, 200)));
      }
      // A client's request for building help (H-2343, company-only carry)
      // rides the same opt-in and files to Builder, the accountable first
      // recipient, as the intake assignment does.
      void buildingRequestPass({
        origin: g.intake_preparation_origin,
        stateFile: join(dir, 'building-request.json'),
        lastRunFile: join(dir, 'building-request-last.json'),
        assign: (body) => createBuildingRequestAssignment(g, body),
      }).then((result) => {
        if (result !== 'idle') logEvent(SUP, 'building-request', `result=${result}`);
      }).catch((error) => logEvent(SUP, 'building-request-error', String(error).replace(/\s+/g, ' ').slice(0, 200)));
      // The same opt-in carries the refinement commit pull: mechanical,
      // so it runs here rather than as a Builder assignment.
      void refinementCommitPass({
        origin: g.intake_preparation_origin,
        checkout: g.intake_preparation_checkout,
        stateFile: join(dir, 'refinement-commit.json'),
        lastRunFile: join(dir, 'refinement-commit-last.json'),
      }).then((result) => {
        if (result !== 'idle') logEvent(SUP, 'refinement-commit', `result=${result}`);
      }).catch((error) => logEvent(SUP, 'refinement-commit-error', String(error).replace(/\s+/g, ' ').slice(0, 200)));
      if (g.refinement_preparation_enabled === true && !preparationPending) {
        const callbacks = isolatedRefinementCallbacks({
          source: g.refinement_preparation_source!, baseRef: g.refinement_preparation_base_ref!,
          workRoot: g.refinement_preparation_work_root!, syncScript: g.refinement_preparation_sync_script!,
          scanScript: g.refinement_preparation_scan_script!, origin: g.intake_preparation_origin,
        });
        preparationPending = refinementPreparationPass({
          ...callbacks, origin: g.intake_preparation_origin,
          stateFile: join(dir, 'refinement-preparation.json'),
          lastRunFile: join(dir, 'refinement-preparation-last.json'),
          shouldContinue: () => !shuttingDown,
        }).then(result => {
          if (result !== 'idle') logEvent(SUP, 'refinement-preparation', `result=${result}`);
        }).catch(() => logEvent(SUP, 'refinement-preparation-error', 'unavailable; Builder owns retained attempt inspection'))
          .finally(() => { preparationPending = null; finishIfDrained(); });
      }
      // Good Plumb's company adapter (H-2129): the product's own one-job
      // executor script, run in a worktree kept at fresh origin/main. It and
      // the generic pass above are exclusive, so they never share state files.
      if (g.refinement_preparation_enabled !== true) {
        void gpRefinementExecutorPass({
          origin: g.intake_preparation_origin,
          checkout: g.intake_preparation_checkout,
          worktree: join(dir, 'refinement-preparation-worktree'),
          stateFile: join(dir, 'refinement-preparation.json'),
          lastRunFile: join(dir, 'refinement-preparation-last.json'),
        }).then(({ result, line }) => {
          if (result !== 'idle' && result !== 'skipped') logEvent(SUP, 'refinement-preparation', `result=${result} ${line ? eventDetail(line) : ''}`.trim());
        }).catch((error) => logEvent(SUP, 'refinement-preparation-error', String(error).replace(/\s+/g, ' ').slice(0, 200)));
      }
    };
    const intakeTimer = g.intake_preparation_origin && g.intake_preparation_checkout
      ? setInterval(intake, g.poll_seconds * 1000) : null;
    // Start after the roster slots exist; an empty roster starts no adapter.

    const drain = (sig: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      if (intakeTimer) clearInterval(intakeTimer);
      drainAt = Date.now();
      logEvent(SUP, 'drain', `signal=${sig}`);
      console.log(`rev: ${sig} — draining the fleet (in-flight iterations finish their close-out).`);
      for (const s of slots.values()) s.child?.kill('SIGTERM');
      finishIfDrained();
    };
    process.on('SIGTERM', () => drain('SIGTERM'));
    process.on('SIGINT', () => drain('SIGINT'));

    logEvent(SUP, 'fleet-start', `pid=${process.pid} loops=${Object.keys(loops).join(',')}`);
    console.log(`rev: supervisor pid ${process.pid} — ${Object.keys(loops).length} loop(s) in the roster. Stop the machine: ${commandName} stop`);
    if (landed) reportRedeployLanded(g, landed, process.pid);
    for (const cfg of Object.values(loops)) {
      const slot: Slot = { cfg, child: null, fd: null, startedAt: 0, restartStreak: 0, respawnAt: null, resumeTicket: null, resumeOrigin: null, resumeDetail: null, reloading: false };
      slots.set(cfg.name, slot);
      // A fresh supervisor reads the current roster, so a reload asked of the
      // previous one is already satisfied.
      sClear(cfg.name, 'RELOAD');
      const foreign = occupiedPid(cfg.name);
      if (foreign) {
        console.log(`rev: loop '${cfg.name}' already running outside the supervisor (pid ${foreign}) — leaving it alone; will adopt if it exits.`);
        logEvent(SUP, 'foreign', `loop=${cfg.name} pid=${foreign}`);
      } else if (halted(cfg.name)) {
        console.log(`rev: loop '${cfg.name}' has a halt sentinel — will respawn when cleared (${commandName} resume ${cfg.name}).`);
      } else {
        launch(slot);
      }
    }
    if (intakeTimer) intake();
    if (slots.size === 0) {
      console.log('rev: roster has no loops — nothing to supervise.');
      clearInterval(timer);
      if (usageTimer) clearInterval(usageTimer);
      if (intakeTimer) clearInterval(intakeTimer);
      resolve(0);
    }
  });
}
