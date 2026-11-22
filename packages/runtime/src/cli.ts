#!/usr/bin/env node
import { requestInterrupt, waitInterrupt } from './worker-interrupt.js';
import { contextActions } from './context-query.js';
// rev — run and control loops. Control verbs are sentinel writes; anything
// that reads state is safe from any context (the watch officer uses these).
import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { buildLine, compare, parseMarker, runningLine, snapshot } from './build.js';
import { controlTargets, loadRoster, resolveRef, stateDir } from './config.js';
import { sessionSpec } from './shim.js';
import { instructionDeliveryReport } from './required-context.js';
import { LoopConfig } from './types.js';
import { pollUsage, readCodexUsage, readUsage, refreshCodexUsage, usageLine, usagePath } from './usage.js';
import { selectRun } from './routing.js';
import { eligibleSeatBacklog, inspectMissingClaim, reconcileEndedClaim, reconcileMissingClaim, selfTriageWork, unavailableSeatWork, unservedLaneWork } from './helm.js';
import { missingClaimEvidence, type MissingClaimRequest } from './missing-claim.js';
import { runLoop } from './loop.js';
import { serviceFile, serviceInstall, serviceStart, serviceStatusLine, serviceUninstall, stalePinnedService } from './service.js';
import { assertInstallation, requireTarget, target, targetLine } from './install.js';
import { planLines, removalPlan, removeInstallation } from './remove.js';
import { ReleaseError, describe as describeRelease, migrationLine, readSelection, rollback, selectionFile, upgrade } from './release.js';
import { intentRefusal, isReleaseWriteVerb } from './release-intent.js';
import { beginActivation, deploymentFile } from './deployment.js';
import { readRedeploy, requestRedeploy, watchRedeploy } from './redeploy.js';
import { logEvent, NO_OWNER_PID, pidAlive, processObservation, sClear, sGet, sHas, sPendingPid, sSet, sSetOwned, sValue, streakReset } from './sentinels.js';
import { runFleet } from './supervisor.js';
import { teamResume, teamStop } from './team-control.js';
import { buildIntakeResult, recordIntakeResult } from './intake-preparation.js';
import { commandName, runCommand } from './command-name.js';
import { assertTicketIdentity, readTicketLaunches, sessionTrace, type LaunchEvidence } from './session-trace.js';
import { coverageReading } from './context-coverage.js';
import { contextInventory, renderInventory } from './context-inventory.js';
import { CompositionRefused, inspect as inspectComposition, renderChange, renderInspection, rollback as rollbackComposition, upgrade as upgradeComposition, readLock } from './composition.js';
import { contextTrace, recordForLaunch, sourceRevisionForLaunch } from './context-trace.js';
import { contextAt, contextEvolution, contextFind, renderContextAt, renderContextEvolution, renderContextFind, PREVIEW_CHARS } from './context-query.js';
import { contextReach, launchQuestions, renderContextReach } from './context-reached.js';
import { summonAssociations, renderSummonScan } from './summon-trace.js';
import { launchSessionRunning, readLaunch, unsettledLaunches } from './launch-journal.js';
import { latestSettledLaunch, pathProviders, pathRuntimes } from './context-coverage.js';
import { compareReceipts, pruneBlobs, readReceipt, startupReading } from './startup-context.js';
import { cliError, ticketHistory } from './helm.js';
import { recordStallEpisodes } from './stalled-work.js';
import { requestRuntimeRecovery, type RuntimeRecoveryRequest } from './runtime-recovery.js';
import { endedClaimEvidence, type EndedClaimRequest } from './ended-claim.js';

const [cmd, ...rest] = process.argv.slice(2);
const TRACE_REFUSAL = 'trace refused: diagnostic unavailable';
if (cmd === 'trace') {
  process.on('uncaughtException', () => {
    console.error(TRACE_REFUSAL);
    process.exit(1);
  });
}
// `--installation <name|home>` may follow any command: it asserts which
// installation the command is about, and a disagreement is a refusal rather
// than a redirect (H-2473, src/install.ts). Taken out of `rest` here so that
// no command's own positional arguments have to know it might be there.
const requestedInstall = takeInstallFlag(rest);
// `--ticket <id>` is taken out of `rest` here for the same reason: `release
// upgrade --ticket H-1 <dir>` must not hand '--ticket' to the verb as its
// release directory. It is read by the release-intent gate and by `redeploy`,
// and consuming it once is also what keeps there being one way to ask.
const requestedTicket = takeFlag(rest, 'ticket');
// Assert the name here, at the door, and nowhere else. It used to be an
// argument each handler passed to `requireTarget`, which meant it held only on
// the surfaces that write: the read surfaces — exactly where a script puts an
// assertion — took the flag and exited 0 (H-2526). One check before the switch
// is the same discipline as the exempt list below: a surface added later
// cannot forget it, because it never had the chance to remember.
//
// Before the pinned-release check, so that a wrong name is answered as a wrong
// name rather than masked by an unrelated incoherent-release error.
if (requestedInstall !== undefined) {
  assertInstallation(
    [commandName, cmd, rest[0]].filter(Boolean).join(' '),
    requestedInstall,
    cmd === 'trace' ? 'throw' : 'exit',
  );
}
// A bound caller is checked even on the two release-repair families below.
// `unchecked` keeps a broken selection repairable while still fencing name,
// control home and service identity before any control state is touched.
try {
  target('unchecked');
} catch (e) {
  console.error(cmd === 'trace' ? TRACE_REFUSAL : e instanceof Error ? e.message : String(e));
  process.exit(1);
}
// Validate a pinned release before even reading the roster. Every command,
// including read-only surfaces and the supervisor, enters through this file.
//
// Two families are deliberately exempt, and they have to be: they are the only
// two ways out of a broken selection, so gating them on it being sound would
// put the repair behind the fault (H-2493). `release` moves the selection;
// `install` — whose only verb is the removal — takes the installation away. The
// exemption has to live in THIS list and nowhere else: a handler that asks
// `requireTarget` to skip the check never reaches its own argument, which is
// how `install remove` shipped unreachable behind a gate its own comment said
// it was exempt from (H-2522).
const UNPINNED = ['release', 'install'];
if (!UNPINNED.includes(cmd ?? '')) {
  try {
    targetLine();
  } catch (e) {
    // A refusal that leaves the operator a `rm -rf` is the H-2431 shape. The
    // stack trace from inside the check named neither escape, so it said one.
    console.error(cmd === 'trace' ? TRACE_REFUSAL : (
      `${e instanceof Error ? e.message : String(e)}\n`
      + `Read what broke with: ${runCommand} release status  (then ${runCommand} release upgrade <release directory>)\n`
      + `Or take this installation's records away entirely with: ${runCommand} install remove`
    ));
    process.exit(1);
  }
}

/**
 * What the supervisor loaded, read from the RUNNING marker it wrote at startup.
 * A dead observation means the marker, if present, is a crashed process's — so
 * there is nothing running to describe, and the artifact line above is the only
 * honest statement about code (H-2489).
 */
function supervisorRunningLine(observation: ReturnType<typeof processObservation>): string {
  if (observation.state === 'dead') return runningLine('the supervisor', null);
  return runningLine('the supervisor', compare(parseMarker(sGet('supervisor', 'RUNNING')), snapshot()));
}

// Both spellings, because Helmo and the roadmap take both and a consumer
// writing `--installation=x` to Rev used to have it fall through as a
// positional — absorbed in silence by any command that ignores extra
// arguments, so the assertion was never made at all (H-2526).
function takeInstallFlag(args: string[]): string | undefined {
  return takeFlag(args, 'installation');
}

/**
 * Removes `--<name> <value>` or `--<name>=<value>` from `args` and returns the
 * value, so no command's own positional arguments have to know it might be
 * there. `undefined` means absent; `''` means present with nothing after it,
 * which callers refuse rather than guess at.
 */
function takeFlag(args: string[], name: string): string | undefined {
  const i = args.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (i === -1) return undefined;
  const joined = args[i]!.startsWith(`--${name}=`);
  // A flag given last has no value; the refusal says so rather than guessing.
  return joined ? args.splice(i, 1)[0]!.slice(name.length + 3) : args.splice(i, 2)[1] ?? '';
}

// Only gp-rev fixes the home it reads; every other name takes REV_HOME.
const rosterSource = commandName === 'gp-rev' ? '~/.rev-gp/roster.toml (fixed by gp-rev)' : '~/.rev/roster.toml (REV_HOME to override)';

function cliActor(): { label: string; human: boolean } {
  for (const key of ['REV_ACTOR', 'HELMO_ACTOR']) {
    const raw = process.env[key];
    if (!raw) continue;
    try {
      const actor = JSON.parse(raw) as { name?: string; kind?: string };
      if (actor.kind === 'human') return { label: 'human', human: true };
      if (actor.name) return { label: actor.name, human: false };
    } catch { return { label: raw, human: false }; }
  }
  return { label: `cli:${process.pid}:${cmd ?? 'unknown'}`, human: false };
}

const COMMAND_HELP: Record<string, string> = {
  run: `usage: ${commandName} run [<loop> [--count N]]`,
  stop: `usage: ${commandName} stop [<loop|role> [--worker]]`,
  resume: `usage: ${commandName} resume <loop|role> [--worker]`,
  'recover-runtime': `usage: ${commandName} recover-runtime <exact worker> --record <JSON file> --installation <name>`,
  'inspect-missing-claim': `usage: ${commandName} inspect-missing-claim --worker <exact worker> --record <JSON file> --installation <name>`,
  'reconcile-missing-claim': `usage: ${commandName} reconcile-missing-claim --worker <exact worker> --record <JSON file> --installation <name>`,
  'reconcile-ended-claim': `usage: ${commandName} reconcile-ended-claim --worker <exact worker> --record <JSON file> --installation <name>`,
  reload: `usage: ${commandName} reload <loop|role> [--worker]`,
  service: `usage: ${commandName} service <install|uninstall|start|status>`,
  install: `usage: ${commandName} install remove [--confirm]`,
  release: `usage: ${commandName} release <status | upgrade <release directory> | rollback | activate> [--ticket <id>]`,
  redeploy: `usage: ${commandName} redeploy [--ticket <id>] [--reason "<why>"]`,
  pace: `usage: ${commandName} pace <loop|role> <fraction (0,1] | park | clear> [--worker]`,
  usage: `usage: ${commandName} usage [--poll]`,
  routing: `usage: ${commandName} routing`,
  status: `usage: ${commandName} status [--json]`,
  tail: `usage: ${commandName} tail <loop>`,
  trace: `usage: ${commandName} trace <installation-qualified ticket>`,
  'context-coverage': `usage: ${commandName} context-coverage [seat] [--no-inventory]`,
  'context-inventory': `usage: ${commandName} context-inventory [seat] [--from <ISO>] [--to <ISO>] [--limit <n>] [--json]\n`
    + `       what each seat's runs in the window were actually given, and in how many of them\n`
    + `       the window defaults to the last 7 days intersected with the R-56 cohort start\n`
    + `       [--acquired]       also roll up what those runs FETCHED — every file, ticket, command and\n`
    + `                          query, by kind and by distinct source, per seat and over the cohort.\n`
    + `                          Reads every call of every record, so it costs more than the report above`,
  composition: `usage: ${commandName} composition inspect --lock <file> [--json]\n`
    + `       ${commandName} composition upgrade --lock <file> [--to <commit>] [--accept '<layer>:<## section>']... [--ticket <id>]\n`
    + `       ${commandName} composition rollback --lock <file>`,
  'context-trace': `usage: ${commandName} context-trace <seat> [--launch <id>] [--record <path>]\n`
    + `       the whole record's reading, per required category\n`
    + `   or: --at <call>      what was in that call's context, and where each part came from\n`
    + `   or: --changes        what entered, what was dropped, when instructions or tools moved, what a compaction replaced\n`
    + `                        [--notable] only the calls with something to report\n`
    + `   or: --find <text>    which part of which call's context held it, and when it entered\n`
    + `   or: --reached [--source <path>]...  whether each source the launch names (and each --source)\n`
    + `                        reached the session: whole or partial, which version, still there at the end\n`
    + `   or: --actions       recorded tool action ids without arguments or results\n`
    + `       --reached --before <action-id>  historical arrival and source availability at the issuing call\n`
    + `                        includes per-call availability, bounded loss intervals and recorded summaries\n`
    + `       [--chars <n>|--full|--json]\n`
    + `       [--verbatim]       with --json: every part's retained content blocks and every tool's whole\n`
    + `                          definition, as the host wrote them — the export an audit reads\n`
    + `       each part that is a tool result names where it was acquired from — the file, ticket,\n`
    + `       command or URL the request asked for — whatever the view`,
  summons: `usage: ${commandName} summons [--since <YYYY-MM-DD>] [--limit <n>] [--root <path>] [--json]`,
  'startup-context': `usage: ${commandName} startup-context [seat] [--launch <id>] [--ticket <id>] [--limit <n>]\n   or: ${commandName} startup-context --diff <launch> --b <launch> [--a-seat <seat>] [--b-seat <seat>]\n   or: ${commandName} startup-context --prune [--apply]`,
  'session-spec': `usage: ${commandName} session-spec <seat> --session <actor stamp> [--provider claude] [--tier high] [--model M] [--cwd P] [--constitution P] [--version V]`,
  team: `usage: ${commandName} team <stop|resume> <loop|role|all> [--worker]; team interrupt <exact worker> --launch <exact launch> --installation <name>`,
  intake: `usage: ${commandName} intake result goodplumb@<40-hex-commit>`,
};

if (cmd === '--help' || cmd === '-h') {
  console.log(`usage: ${commandName} <command>  (run ${commandName} <command> --help for command syntax)`);
  process.exit(0);
}
if (rest[0] === '--help' || rest[0] === '-h') {
  const usage = cmd ? COMMAND_HELP[cmd] : undefined;
  if (usage) {
    console.log(usage);
    process.exit(0);
  }
}

function loopArg(): string {
  const name = rest[0];
  if (!name) {
    console.error(`usage: ${commandName} ${cmd} <loop>`);
    process.exit(1);
  }
  return knownLoop(name);
}

// Same two spellings as `--installation`, for the same reason: a consumer who
// writes `--ticket=H-1` should not have it read as a loop name (H-2526). This
// one reads without consuming, because these flags sit among arguments their
// own command already knows how to skip.
function flag(name: string): string | undefined {
  const i = rest.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (i === -1) return undefined;
  return rest[i]!.startsWith(`--${name}=`) ? rest[i]!.slice(name.length + 3) : rest[i + 1];
}

const { global: g, loops, providers } = loadRoster();

function knownLoop(name: string): string {
  if (!loops[name]) {
    console.error(`Unknown loop '${name}'. Roster has: ${Object.keys(loops).join(', ') || '(none)'}`);
    process.exit(1);
  }
  return name;
}

// Control commands take a role as well as a loop (H-676): a seat shared by
// pool workers reaches every one of them, and `--worker` narrows it to the
// single loop of that name. See controlTargets in config.ts.
const worker = rest.includes('--worker');
const controlArgs = rest.filter((a) => a !== '--worker');

function controlTargetsOf(name: string): string[] {
  const names = controlTargets(loops, name, worker);
  if (!names.length) {
    console.error(`Unknown loop '${name}'. Roster has: ${Object.keys(loops).join(', ') || '(none)'}`);
    process.exit(1);
  }
  return names;
}

function controlArg(): string[] {
  const name = controlArgs[0];
  if (!name) {
    console.error(`usage: ${commandName} ${cmd} <loop|role>`);
    process.exit(1);
  }
  return controlTargetsOf(name);
}

const listed = (names: string[]) => names.map((n) => `'${n}'`).join(', ');

// These checks reconcile complete observations, including clearing episodes
// that disappeared. Unknown process state cannot establish either a new stall
// or its resolution, so preserve the prior record until observation succeeds.
function availabilityState(name: string): string | null {
  const s = state(name);
  if (s === 'UNKNOWN') throw new Error(`Process inspection unavailable for ${name}`);
  return s === 'RUNNING' || s === 'IDLE' ? null : s;
}

/** Lane work held because no live worker serves its lane, or null when Work
 *  or process observation is unavailable. Drawing work is RUNNING or IDLE. */
function laneGaps(): ReturnType<typeof unservedLaneWork> | null {
  try {
    return unservedLaneWork(g, Object.values(loops), availabilityState);
  } catch {
    return null;
  }
}

function unavailableSeats(): ReturnType<typeof unavailableSeatWork> | null {
  try {
    return unavailableSeatWork(g, Object.values(loops), availabilityState);
  } catch {
    return null;
  }
}

/** Whether a worker is carrying a launch, so is not free to draw (H-2905): its
 *  session is still running, or the live loop process is between taking the
 *  launch and that session's recorded end (workspace setup and completion
 *  included). An unanswered claim, an idle worker and residue from an ended
 *  session all read as free, so none of them can hide a stall. */
function boundToLaunch(name: string): boolean {
  // Reading the journal would create its directory; status only observes.
  if (!existsSync(join(stateDir(name), 'launches'))) return false;
  const thisProcess = `rev:${name}:${processObservation(name).pid}:`;
  return unsettledLaunches(name).some((entry) => entry.phase !== 'intent' && (
    launchSessionRunning(name, entry).running
    || (!entry.session && !sHas(name, 'IDLE') && entry.launch_id.startsWith(thisProcess))
  ));
}

function readyWithoutProgress(): ReturnType<typeof eligibleSeatBacklog> | null {
  try {
    return eligibleSeatBacklog(g, Object.values(loops), availabilityState, boundToLaunch);
  } catch {
    return null;
  }
}

function stalledWork(
  unavailable: NonNullable<ReturnType<typeof unavailableSeatWork>>,
  ready: NonNullable<ReturnType<typeof eligibleSeatBacklog>>,
  selfTriage: NonNullable<ReturnType<typeof selfTriageWork>>,
) {
  try {
    return recordStallEpisodes([
      ...unavailable.map((gap) => ({ case: 'unavailable_seat' as const, ...gap })),
      ...ready.map((gap) => ({ case: 'ready_without_progress' as const, ...gap })),
      ...selfTriage.map((gap) => ({ case: 'self_triage' as const, ...gap })),
    ]);
  } catch {
    return null;
  }
}

function state(name: string): string {
  const observation = processObservation(name);
  const pid = observation.pid;
  if (sHas(name, 'STOP')) return 'STOP';
  if (sHas(name, 'HOLD')) return 'HOLD';
  if (sHas(name, 'BLOCKED')) return 'BLOCKED';
  // Above LIMIT/IDLE/RUNNING: a wedged loop looks busy from the outside
  // (its process is alive, polling) while drawing no work at all (H-448).
  if (sHas(name, 'WEDGED')) return 'WEDGED';
  if (observation.state === 'unknown') return 'UNKNOWN';
  if (!pid && sHas(name, 'BACKOFF')) return 'BACKOFF';
  if (pid && sHas(name, 'LIMIT')) return 'LIMIT';
  if (pid && sHas(name, 'PARKED')) return 'PARKED';
  if (pid && sHas(name, 'SEAT_HELD')) return 'SEAT_HELD';
  if (pid && sHas(name, 'IDLE')) return 'IDLE';
  if (pid) return 'RUNNING';
  if (sHas(name, 'RUNNING')) return 'CRASHED';
  return 'halted';
}

switch (cmd) {
  case 'trace': {
    const ticketRef = rest[0];
    if (!ticketRef || !ticketRef.includes('@')) {
      console.error(`${COMMAND_HELP.trace}\nA qualified reference such as H-42@dev.rev is required; bare ids can collide between installations.`);
      process.exit(1);
    }
    try {
      const ticket = ticketHistory(g, ticketRef);
      assertTicketIdentity(ticket, ticketRef);
      const read = readTicketLaunches(Object.keys(loops), String(ticket['id']));
      // The launch journal carries neither the repository revision a session
      // started against nor an account of what it was served, so the trace
      // reported both `unsupported` — true of the journal, and false of the
      // estate: the codex rollout holds the revision, and this installation's
      // own startup receipt holds both the composition and the repos it read.
      // The lookup belongs here, where the seats and their working
      // directories are known, and the projection stays a pure reading of
      // what it is handed (H-3724).
      const evidence: Record<string, LaunchEvidence> = {};
      for (const launch of read.launches) {
        const seat = launch.launch_id.split(':')[1];
        const loop = seat === undefined ? undefined : loops[seat];
        if (seat === undefined || !loop) continue;
        // A receipt can refuse its own key (H-3637). That is a fault for
        // `startup-context` to diagnose, not for a projection to re-diagnose:
        // here it leaves the field exactly as unsupported as it was before.
        let receipt: ReturnType<typeof readReceipt> = null;
        try { receipt = readReceipt(seat, launch.launch_id); } catch { receipt = null; }
        const host = sourceRevisionForLaunch(launch, loop.cwd, providers);
        const repo = receipt?.repos.find((r) => r.dir === receipt?.cwd) ?? receipt?.repos[0];
        const revision = host.revision !== null ? { value: host.revision, source: host.why }
          : repo?.commit ? { value: repo.commit, source: `runtime:startup-receipt:repos:${repo.dir}` }
            : undefined;
        evidence[launch.launch_id] = {
          ...(revision === undefined ? {} : { source_revision: revision }),
          ...(receipt === null ? {} : {
            served_context: {
              value: {
                receipt: receipt.id,
                composed: { sha256: receipt.composed.sha256, bytes: receipt.composed.bytes, reconstructable: receipt.composed.reconstructable },
                supplied: receipt.sources.filter((r) => r.claim === 'supplied').length,
                discovered: receipt.sources.filter((r) => r.claim === 'discovered').length,
                recording: receipt.recording.state,
              },
              source: `runtime:startup-receipt:${receipt.id}`,
            },
          }),
        };
      }
      console.log(JSON.stringify(sessionTrace(ticket, read.launches, read.malformed, evidence), null, 2));
    } catch (e) {
      console.error(TRACE_REFUSAL);
      process.exit(1);
    }
    break;
  }
  // The coverage check for R-45: it reads the roster, the launch journal and
  // the host CLI's own record, and adds no collector. `--no-inventory` drops
  // the tokenized per-file measurement, which is what makes it cheap enough
  // to run from a settling loop.
  case 'context-coverage': {
    const seat = rest[0] && !rest[0].startsWith('--') ? knownLoop(rest[0]) : undefined;
    // `rest.includes`, not `flag`: a valueless flag reads as an absent one
    // through `flag`, which would silently keep the expensive path.
    const reading = await coverageReading({ global: g, loops, providers }, {
      inventory: !rest.includes('--no-inventory'),
      ...(seat ? { seats: [seat] } : {}),
    });
    console.log(JSON.stringify(reading, null, 2));
    // A path whose account can no longer be checked is the finding this
    // command exists for, so it leaves a non-zero status for whatever ran it.
    if (reading.summary.stale || reading.summary.error) process.exitCode = 1;
    break;
  }
  // Which host records are NAMED SUMMONS, and on what basis (R-55 H-3724
  // requirement 6). Every other trace here joins a record to a launch THIS
  // installation made; a summon has no launch, so the join comes from the
  // record itself — the operator's own opening words, and the canary the
  // summoned role reproduces in what it says back. Two claims about two
  // moments, kept apart, so a summon has to record nothing new and costs the
  // operator nothing at the moment he starts one.
  case 'summons': {
    const since = flag('since') ?? null;
    if (since !== null && Number.isNaN(Date.parse(since))) {
      console.error('--since takes a date this runtime can parse, e.g. 2026-10-01');
      process.exit(1);
    }
    const rootFlag = flag('root');
    const limit = Number(flag('limit') ?? 20);
    if (!Number.isFinite(limit) || limit < 1) {
      console.error('--limit takes a count of sittings to print');
      process.exit(1);
    }
    const scan = summonAssociations({ loops, since, ...(rootFlag === undefined ? {} : { roots: [rootFlag] }) });
    if (rest.includes('--json')) console.log(JSON.stringify(scan, null, 2));
    else console.log(renderSummonScan(scan, limit));
    break;
  }
  // What EVERY run in a window was given, and in how many of them (R-56
  // H-3802). context-trace answers for one session; this answers over a
  // population, which is a different question and a harder one: the
  // denominator is every launch the journal holds, so a run that could not be
  // joined or read widens a figure instead of quietly leaving it.
  case 'context-inventory': {
    const seat = rest[0] && !rest[0].startsWith('--') ? knownLoop(rest[0]) : undefined;
    const from = flag('from');
    const to = flag('to');
    const limit = Number(flag('limit') ?? 20);
    if (!Number.isFinite(limit) || limit < 1) {
      console.error('--limit takes the number of items to show per seat');
      process.exit(1);
    }
    // A bound this cannot read is refused by name, like `--limit` above it. The
    // check is inside `cohortRuns` so every caller gets it; what belongs here
    // is printing it as one line rather than as a stack trace (H-3817).
    let report: ReturnType<typeof contextInventory>;
    try {
      report = contextInventory({
        ...(seat ? { seats: [seat] } : {}),
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
        ...(rest.includes('--acquired') ? { acquired: true } : {}),
      });
    } catch (e) {
      console.error(cliError(e));
      process.exit(1);
    }
    if (rest.includes('--json')) console.log(JSON.stringify(report, null, 2));
    else console.log(renderInventory(report, limit));
    break;
  }
  // What one SESSION's context actually was, per model invocation (R-55
  // H-3724). context-coverage asks whether the configured account still
  // holds and startup-context records what a launch was handed; neither can
  // say what reached the model on the fortieth call. This reads the host CLI's
  // own per-request ledger and reports every required category's state with
  // its reason, so a category the host stopped retaining reads as partial
  // rather than as a figure that quietly stopped being true.
  // A seat's context as pinned layers with an upgrade and a rollback (GP
  // H-2520, R-66). The lock names the consumer, so inspection reads that
  // loop's roster paths and says whether the pinned release reaches it.
  case 'composition': {
    const verb = rest[0];
    const lockPath = flag('lock');
    if (!lockPath || !['inspect', 'upgrade', 'rollback'].includes(verb ?? '')) {
      console.error(COMMAND_HELP['composition']);
      process.exit(1);
    }
    try {
      if (verb === 'inspect') {
        const l = loops[readLock(lockPath).consumer];
        const report = inspectComposition(lockPath, l && { constitution: l.constitution, skills: l.skills });
        console.log(rest.includes('--json') ? JSON.stringify(report, null, 2) : renderInspection(report));
        if (report.state === 'broken') process.exitCode = 2;
      } else if (verb === 'upgrade') {
        const accept = rest.flatMap((a, i) => (a === '--accept' && rest[i + 1] !== undefined ? [rest[i + 1]!] : []));
        console.log(renderChange(upgradeComposition(lockPath, { to: flag('to'), accept, ticket: flag('ticket') }), 'upgrade'));
      } else {
        console.log(renderChange(rollbackComposition(lockPath), 'rollback'));
      }
    } catch (e) {
      console.error(e instanceof CompositionRefused ? e.message : cliError(e));
      process.exit(1);
    }
    break;
  }
  case 'context-trace': {
    const record = flag('record');
    if (flag('before') !== undefined && !rest.includes('--reached')) {
      console.error('--before requires --reached'); process.exit(1);
    }
    if ((rest.includes('--reached') || rest.includes('--actions')) && ['--at', '--changes', '--find'].some((f) => rest.includes(f))) {
      console.error('one question at a time: --actions, --reached, --at, --changes or --find'); process.exit(1);
    }
    let path: string;
    // Whether named sources reached the session, how much of each and which
    // version (GP H-2518). Asked of a launch, its receipt is read whatever the
    // host record's state, because a missing record is a finding about the
    // session and not a reason to withhold what the launch was handed.
    if (rest.includes('--reached') || rest.includes('--actions')) {
      const asked = rest.flatMap((a, i) => (a === '--source' && rest[i + 1] !== undefined ? [resolvePath(rest[i + 1]!)] : []));
      let receipt: ReturnType<typeof readReceipt> = null;
      let recordPath: string | null = record ?? null;
      let missing: string | undefined;
      let cwd: string | null = null;
      if (record === undefined) {
        const seat = rest[0] && !rest[0].startsWith('--') ? knownLoop(rest[0]) : undefined;
        const wanted = flag('launch');
        if (!seat || wanted === undefined) {
          console.error('--reached reads one named launch: context-trace <seat> --launch <id> --reached [--source <path>]..., or --record <path> with --source');
          process.exit(1);
        }
        const launch = readLaunch(seat, wanted);
        if (!launch) {
          console.error(`No launch ${wanted} in ${seat}'s journal. The id is the one in a launch record or a trace, exactly as written there.`);
          process.exit(1);
        }
        try { receipt = readReceipt(seat, wanted); } catch { receipt = null; }
        cwd = loops[seat]!.cwd;
        const found = recordForLaunch(launch, cwd, providers);
        if ('why' in found) missing = found.why; else recordPath = found.path;
      }
      const questions = launchQuestions(receipt);
      for (const p of asked) if (!questions.some((q) => q.path === p)) questions.push({ path: p, configured: ['asked'] });
      if (rest.includes('--actions')) {
        if (recordPath === null) { console.error(missing ?? 'no host record'); process.exit(1); }
        const result = contextActions(recordPath);
        if ('error' in result) { console.error(result.error); process.exit(1); }
        console.log(rest.includes('--json') ? JSON.stringify(result, null, 2) : result.actions.map((a) => `${a.id}  ${a.tool}  ${a.basis}  issuing call ${a.issued_call ?? 'unknown'}${a.target ? `  ${a.target}` : ''}`).join('\n'));
        break;
      }
      if (questions.length === 0) {
        console.error('nothing to ask about: this launch has no receipt naming its sources, so name them with --source <path>');
        process.exit(1);
      }
      const answer = contextReach(recordPath, questions, { receipt, cwd, recordMissing: missing, before: flag('before') });
      if ('error' in answer) {
        console.error(answer.error);
        process.exit(1);
      }
      // Full commands can carry secrets; keep reach output metadata-only.
      for (const source of answer.sources) for (const d of source.deliveries) d.request = null;
      console.log(rest.includes('--json') ? JSON.stringify(answer, null, 2) : renderContextReach(answer));
      break;
    }
    if (record !== undefined) {
      path = record;
    } else {
      const seat = rest[0] && !rest[0].startsWith('--') ? knownLoop(rest[0]) : undefined;
      if (!seat) {
        console.error(COMMAND_HELP['context-trace']);
        process.exit(1);
      }
      const l = loops[seat]!;
      const wanted = flag('launch');
      // Named, this reads that launch's own journal entry rather than
      // comparing against the newest. A seat on a rotation settles runs on
      // both providers, so the newest is only ever one of them — and tracing
      // the other is the ordinary ask, not an edge case.
      // Across every runtime this seat can launch under, not just its
      // primary: a seat on a rotation settles runs on both, and taking the
      // primary's providers alone returns a run from the other route's
      // yesterday while the newest one goes unmentioned. Same correction the
      // coverage inventory needed (CONTEXT-COVERAGE.md, correction 1).
      const launch = wanted === undefined
        ? latestSettledLaunch(seat, pathRuntimes(l).flatMap((r) => pathProviders(l, r)))
        : readLaunch(seat, wanted);
      if (!launch) {
        console.error(wanted === undefined
          ? `No settled launch for ${seat}. A dispatching launch carries no host session id, so a live run has no trace.`
          : `No launch ${wanted} in ${seat}'s journal. The id is the one in a launch record or a trace, exactly as written there.`);
        process.exit(1);
      }
      const found = recordForLaunch(launch, l.cwd, providers);
      if ('why' in found) {
        console.error(found.why);
        process.exit(1);
      }
      path = found.path;
    }
    // The three operator questions, over the same record and the same join the
    // reading above measures (H-3724 requirement 6). Without one of these
    // flags this stays the whole-record reading it has always been: that is
    // the inventory question, and it is not the one an operator asks.
    const at = flag('at');
    const find = flag('find');
    const changes = rest.includes('--changes');
    const asJson = rest.includes('--json');
    if (at !== undefined || find !== undefined || changes) {
      const chars = rest.includes('--full') ? Infinity : Number(flag('chars') ?? PREVIEW_CHARS);
      if (!Number.isFinite(chars) && chars !== Infinity) {
        console.error('--chars takes a number of characters per part; --full takes none and carries all of it');
        process.exit(1);
      }
      // The payload has no place in the rendered reading: a terminal view
      // shows a tool call as its name and its input, which is the point of
      // it. Asked for without `--json` the flag would be accepted and do
      // nothing, so it is refused and says where to put it (R-56, H-3818).
      const verbatim = rest.includes('--verbatim');
      if (verbatim && !rest.includes('--json')) {
        console.error('--verbatim carries the retained payload of every part, which only the JSON export can hold: add --json');
        process.exit(1);
      }
      if ([at !== undefined, find !== undefined, changes].filter(Boolean).length > 1) {
        console.error('one question at a time: --at, --changes or --find');
        process.exit(1);
      }
      // `--find` searches every part whole already and answers in excerpts
      // around the hit; there is no part to carry a payload for.
      if (verbatim && find !== undefined) {
        console.error('--verbatim is for --at and --changes: --find answers in excerpts around the hit, not in parts');
        process.exit(1);
      }
      const answer = at !== undefined
        ? contextAt(path, Number(at), { chars, verbatim })
        : changes
          ? contextEvolution(path, { chars, verbatim })
          : contextFind(path, find!, { chars });
      if ('error' in answer) {
        console.error(answer.error);
        process.exit(1);
      }
      if (asJson) console.log(JSON.stringify(answer, null, 2));
      else if (at !== undefined) console.log(renderContextAt(answer as Parameters<typeof renderContextAt>[0], chars));
      else if (changes) console.log(renderContextEvolution(answer as Parameters<typeof renderContextEvolution>[0], chars, rest.includes('--notable')));
      else console.log(renderContextFind(answer as Parameters<typeof renderContextFind>[0]));
      break;
    }
    const t = contextTrace(path);
    console.log(JSON.stringify(t, null, 2));
    // A record that cannot be read at all, and a category nothing could be
    // said about, are the findings this command exists for.
    if ('error' in t || t.coverage.some((c) => c.state === 'unavailable')) process.exitCode = 1;
    break;
  }
  // What a launch actually received, from this installation's own retained
  // record rather than from today's files (R-55). `--ticket` is the flag the
  // door already consumed, so there is one way to ask.
  case 'startup-context': {
    const seat = rest[0] && !rest[0].startsWith('--') ? knownLoop(rest[0]) : undefined;
    const diff = flag('diff');
    if (diff !== undefined) {
      const [seatA, launchA, seatB, launchB] = [flag('a-seat') ?? seat, diff, flag('b-seat') ?? flag('a-seat') ?? seat, flag('b')];
      if (!seatA || !seatB || !launchB) {
        console.error(COMMAND_HELP['startup-context']);
        process.exit(1);
      }
      // `readReceipt` THROWS on a receipt found under one launch's hash and
      // naming another — a store that cannot answer by key. That is the right
      // refusal and the wrong shape: uncaught it reached the operator as a
      // stack trace (H-3637). Name it like the refusals below it.
      let a: ReturnType<typeof readReceipt>;
      let b: ReturnType<typeof readReceipt>;
      try {
        a = readReceipt(knownLoop(seatA), launchA);
        b = readReceipt(knownLoop(seatB), launchB);
      } catch (e) {
        console.error(`rev: ${cliError(e)}`);
        process.exit(1);
      }
      if (!a || !b) {
        console.error(`No startup receipt for ${!a ? `${seatA} launch ${launchA}` : `${seatB} launch ${launchB}`}.`);
        process.exit(1);
      }
      console.log(JSON.stringify(compareReceipts(a, b), null, 2));
      break;
    }
    if (rest.includes('--prune')) {
      // Dry by default: the destructive half of a retention policy asks for
      // the word, so that reading the policy can never delete under it.
      console.log(JSON.stringify(pruneBlobs({ apply: rest.includes('--apply') }), null, 2));
      break;
    }
    const limit = flag('limit');
    const reading = startupReading({ global: g, loops, providers }, {
      ...(seat ? { seats: [seat] } : {}),
      ...(requestedTicket ? { ticket: requestedTicket } : {}),
      ...(flag('launch') ? { launch: flag('launch')! } : {}),
      limit: limit === undefined ? 20 : Number(limit),
    });
    // A selector that named one thing and matched nothing is a refusal, not
    // an empty reading: a script asking after a launch could not tell "no such
    // launch" from "nothing to say" (H-3637). A bare seat or installation read
    // keeps exiting 0 on an empty store, because zero receipts IS the right
    // answer while a fleet has not launched. Same shape as the `--diff`
    // refusals above.
    if (reading.receipts.length === 0 && (flag('launch') || requestedTicket)) {
      console.error(`No startup receipt ${flag('launch') ? `for launch ${flag('launch')}` : `naming ticket ${requestedTicket}`}${seat ? ` on seat ${seat}` : ''}.`);
      process.exit(1);
    }
    console.log(JSON.stringify(reading, null, 2));
    // Red on anything the reading calls short of `ok`: a receipt that could
    // not be written, retained content missing inside the horizon, or a
    // `partial` receipt. Partial counts because a store obstructed on every
    // launch records `partial` forever, and leaving that green is a health
    // probe that cannot see the failure it exists for (H-3637).
    if (reading.status !== 'ok') process.exitCode = 1;
    break;
  }
  case 'intake': {
    if (rest[0] !== 'result' || !rest[1] || !g.intake_preparation_checkout) {
      console.error(COMMAND_HELP.intake);
      process.exit(1);
    }
    const dir = stateDir('supervisor');
    const stateFile = join(dir, 'intake-preparation.json');
    const resultFile = join(dir, 'intake-preparation-result.json');
    recordIntakeResult(resultFile, buildIntakeResult(g.intake_preparation_checkout, stateFile, rest[1]));
    console.log('intake preparation result staged; the supervisor will sign and deliver it on its next poll, even if the ticket closes first.');
    break;
  }
  case 'team': {
    if (commandName !== 'gp-rev' || process.env['REV_LOOP'] !== 'prime') {
      console.error('team control is available only to Prime through gp-rev.');
      process.exit(1);
    }
    const verb = controlArgs[0];
    const target = controlArgs[1];
    if (verb === 'interrupt') {
      const launch = flag('launch');
      if (!target || !loops[target] || !launch || !requestedInstall || rest.length !== 4 || rest[2] !== '--launch') {
        console.error(COMMAND_HELP.team);
        process.exit(1);
      }
      console.log(targetLine(requireTarget(`${commandName} team interrupt`)));
      try {
        const exact = { worker: target, launch };
        requestInterrupt(exact);
        const receipt = await waitInterrupt(exact);
        console.log(JSON.stringify(receipt));
        logEvent(target, 'prime-interrupt', JSON.stringify(receipt));
        if (receipt.state !== 'interrupted') process.exitCode = 1;
      } catch (e) {
        console.error(e instanceof Error ? e.message : String(e));
        process.exitCode = 1;
      }
      break;
    }
    if (!['stop', 'resume'].includes(verb ?? '') || !target) {
      console.error(COMMAND_HELP.team);
      process.exit(1);
    }
    const names = target === 'all' ? Object.keys(loops) : controlTargetsOf(target);
    console.log(targetLine(requireTarget(`${commandName} team ${verb}`)));
    if (verb === 'stop') {
      const result = teamStop(names);
      for (const name of result.stopped) logEvent(name, 'prime-stop', 'provenance=prime');
      if (result.refused.length) {
        console.error(`Refused (foreign STOP remains): ${result.refused.join(', ')}`);
        process.exitCode = 1;
      }
      if (result.stopped.length) console.log(`Prime STOP set for: ${result.stopped.join(', ')}`);
    } else {
      const result = teamResume(names);
      for (const name of result.resumed) logEvent(name, 'prime-resume', 'own STOP cleared');
      if (result.refused.length) {
        console.error(`Refused (not Prime-owned STOP, HOLD/BLOCKED remains, or interruption is unconfirmed/unsettled): ${result.refused.join(', ')}`);
        process.exitCode = 1;
      }
      if (result.resumed.length) console.log(`Prime STOP cleared for: ${result.resumed.join(', ')}`);
    }
    break;
  }
  case 'run': {
    const name = rest[0];
    if (!name) {
      // The general start (the operator starts the machine, not a named
      // worker): supervise every roster loop.
      console.log(targetLine(requireTarget('start the machine')));
      const code = await runFleet(g, loops);
      if (code) process.exit(code);
      break;
    }
    const l = loops[knownLoop(name)]!;
    console.log(targetLine(requireTarget(`run '${name}'`)));
    const count = flag('count') ? Number(flag('count')) : undefined;
    await runLoop(g, l, { count });
    break;
  }
  // Activating a fix the crew has already committed and tested is the crew's
  // call, not the operator's (Arthur, H-1046). The ask is deferred on purpose:
  // the supervisor drains at its next poll, so the session that shipped the fix
  // finishes its close-out instead of being restarted out from under itself.
  case 'redeploy': {
    console.log(targetLine(requireTarget('request a redeploy')));
    const supervisor = processObservation('supervisor');
    if (supervisor.state === 'dead') {
      console.error(`No supervisor running — nothing to redeploy. The next \`${commandName} run\` starts on the current build anyway.`);
      process.exit(1);
    }
    // This command submits a mailbox request; it neither signals this pid nor
    // starts a replacement. The owning supervisor decides when to drain.
    if (supervisor.state === 'unknown') {
      console.log(`Supervisor inspection unavailable (marker pid ${supervisor.pid}); submitting a request without confirming liveness. No process will be started or signalled by this command.`);
    }
    const pending = readRedeploy();
    if (pending) {
      console.log(`A redeploy is already pending (asked by ${pending.by} at ${pending.requested_at}) — the supervisor drains within ${g.poll_seconds}s. Yours would be the same restart.`);
      break;
    }
    requestRedeploy({
      by: flag('by') ?? process.env['REV_LOOP'] ?? cliActor().label,
      reason: flag('reason') ?? 'activate committed changes',
      ticket: requestedTicket || undefined,
      actor: process.env['HELMO_ACTOR'] ? JSON.parse(process.env['HELMO_ACTOR']) as Record<string, unknown> : undefined,
      requested_at: new Date().toISOString(),
    });
    console.log(
      `Redeploy requested. ${supervisor.state === 'alive' ? `The supervisor (pid ${supervisor.pid}) drains` : 'If the marked supervisor is still running, it drains'} within ${g.poll_seconds}s — in-flight iterations finish their close-out — then exits for the service manager to start the new code.`,
    );
    if (!existsSync(serviceFile().file)) {
      console.log(
        `WARNING: no service is installed (${serviceFile().file}), so nothing will start the supervisor again: the fleet will drain and STAY DOWN until someone runs \`${commandName} run\`. Rev will file that as an outage if it happens.`,
      );
    }
    break;
  }
  // Armed by a redeploying supervisor just before it exits, so that something
  // outlives the fleet to say if it never comes back (H-1046).
  case 'redeploy-watch': {
    const deadline = flag('deadline') ? Number(flag('deadline')) : g.redeploy_deadline_seconds;
    const ok = await watchRedeploy(g, deadline);
    if (!ok) process.exit(1);
    break;
  }
  case 'status': {
    const supervisor = processObservation('supervisor');
    const sup = supervisor.pid;
    // The machine-readable table (H-676). With pool workers a role is several
    // loops, so a liveness check asking "can builder take this?" needs each
    // loop's seat and claim scope, which the human table does not print. The
    // table stays as it is: four estate tools parse its header exactly.
    const unavailable = unavailableSeats();
    const ready = readyWithoutProgress();
    let selfTriage: ReturnType<typeof selfTriageWork> | null;
    try { selfTriage = selfTriageWork(g, Object.values(loops)); } catch { selfTriage = null; }
    const observationIncomplete = unavailable === null || ready === null || selfTriage === null;
    const episodes = unavailable === null || ready === null || selfTriage === null ? null : stalledWork(unavailable, ready, selfTriage);
    if (rest.includes('--json')) {
      console.log(JSON.stringify({
        installation: target('unchecked').label, home: target('unchecked').home,
        supervisor: supervisor.state === 'unknown' ? 'unobservable' : sup ? 'running' : 'down',
        loops: Object.values(loops).map((l) => {
          const pending = sPendingPid(l.name);
          return {
            loop: l.name, seat: l.seat ?? l.name, pool: (l.peer_sessions?.length ?? 0) > 1,
            state: state(l.name), pid: pidAlive(l.name), pace: pending ? `pending:${pending}` : (sValue(l.name, 'PACE') ?? '1'),
            workstream: l.workstream, project: l.project ?? null, tickets: l.tickets ?? null, lane: l.lane ?? null,
            shared_with: pidAlive(l.name) && sHas(l.name, 'SEAT_SHARED') ? (sGet(l.name, 'SEAT_SHARED') ?? '').trim() : null,
          };
        }),
        unserved_lanes: laneGaps(),
        unavailable_seats: unavailable,
        ready_without_progress: ready,
        self_triage: selfTriage,
        stalled_work: episodes,
      }, null, 2));
      break;
    }
    console.log(targetLine());
    // Provenance of the artifact, then of the process — never the same claim
    // (H-2489). A rebuild under a live supervisor makes the first current and
    // the second stale, and reading only the first is how H-2432 reported a
    // commit nobody was executing.
    console.log(buildLine());
    console.log(supervisorRunningLine(supervisor));
    console.log(`supervisor: ${supervisor.state === 'unknown' ? `unobservable (recorded pid ${sup}; process inspection unavailable)` : sup ? `running (pid ${sup})` : `down — start the machine with: ${commandName} run`}`);
    console.log(usageLine(readUsage(), 'Claude'));
    console.log(`${usageLine(readCodexUsage(), 'Codex')}\n`);
    console.log('LOOP                     STATE      PID     PACE   WORKSTREAM');
    for (const name of Object.keys(loops)) {
      const pid = pidAlive(name) ?? '-';
      const pending = sPendingPid(name);
      const pace = pending ? `pending:${pending}` : (sValue(name, 'PACE') ?? '1');
      console.log(`${name.padEnd(24)} ${state(name).padEnd(10)} ${String(pid).padEnd(7)} ${pace.padEnd(6)} ${loops[name].workstream}`);
    }
    // Below the table, never in it: estate tools parse the table exactly.
    const lanes = Object.values(loops).filter((l) => l.lane);
    const gaps = Object.values(loops).some((l) => (l.peer_sessions?.length ?? 0) > 1) ? laneGaps() : [];
    const laneLines = [
      ...(lanes.length ? [`LANES: ${lanes.map((l) => `${l.lane}=${l.name}`).join('  ')}`] : []),
      ...Object.keys(loops).filter((name) => sHas(name, 'OUT_OF_SCOPE'))
        .map((name) => `HELD OUT OF SCOPE: ${name} ${(sGet(name, 'OUT_OF_SCOPE') ?? '').trim()}`),
      // Another live session holds tickets in the seat's name: the
      // loop works on, and only those tickets are out of its reach.
      ...Object.keys(loops).filter((name) => pidAlive(name) && sHas(name, 'SEAT_SHARED'))
        .map((name) => `SHARED SEAT: ${name} works on beside ${(sGet(name, 'SEAT_SHARED') ?? '').trim()}`),
      ...(gaps === null ? ['UNSERVED LANE WORK: unknown — Work or process observation unavailable']
        : gaps.map((gap) => `UNSERVED LANE WORK: ${gap.ticket} (${gap.seat}, lane ${gap.lane}) — ${gap.reason}`)),
      ...(unavailable === null ? ['UNAVAILABLE SEAT WORK: unknown — Work or process observation unavailable']
        : unavailable.map((gap) => `UNAVAILABLE SEAT WORK: ${gap.ticket} (${gap.seat}) — ${gap.reason}; ${gap.action}`)),
      ...(ready === null ? ['READY-PROGRESS CHECK: unknown — Work or process observation unavailable']
        : ready.map((gap) => `READY WITHOUT PROGRESS: ${gap.ticket} (${gap.seat}) — ${gap.reason}; ${gap.action}`)),
      ...(selfTriage === null ? ['SELF-TRIAGE CHECK: unreadable — Helmo did not answer']
        : selfTriage.map((gap) => `SELF-TRIAGE HOLD: ${gap.ticket} (${gap.seat}) — ${gap.reason}; ${gap.action}`)),
      ...(episodes === null ? [observationIncomplete
        ? 'STALL EPISODES: unknown — complete observation unavailable; prior state preserved'
        : 'STALL EPISODES: unreadable — prior observation state could not be reconciled']
        : episodes.map((episode) => `STALL EPISODE: ${episode.id} — observed ${episode.checks} time${episode.checks === 1 ? '' : 's'} since ${episode.first_observed_at}`)),
    ];
    if (laneLines.length) console.log(`\n${laneLines.join('\n')}`);
    console.log('\nSTATE: RUNNING=iteration in flight  IDLE=waiting on wake cursor  PARKED=held via PACE');
    console.log('       SEAT_HELD=standing down for another live session in this seat');
    console.log('       WEDGED=alive but cannot reach Helm — drawing no work; see the loop trace');
    console.log('       LIMIT=waiting out a transient condition  BLOCKED=needs a human (see Helm queue)');
    console.log('       BACKOFF=crashed, supervisor retrying  STOP/HOLD=deliberate halts');
    console.log('       UNKNOWN=process inspection unavailable; marker remains occupied, so no duplicate starts');
    console.log('       CRASHED=process gone, marker stale  halted=not started');
    break;
  }
  case 'stop': {
    const name = controlArgs[0];
    if (!name) {
      // Graceful stop-all: drain the supervisor. In-flight iterations finish
      // their close-out; no STOP sentinels are written, so the next `rev run`
      // starts the whole machine again.
      const sup = pidAlive('supervisor');
      if (!sup) {
        console.error(`No supervisor running. Stop a single loop with: ${commandName} stop <loop>`);
        process.exit(1);
      }
      console.log(targetLine(requireTarget('drain the machine')));
      process.kill(sup, 'SIGTERM');
      console.log(`Drain requested (SIGTERM to supervisor pid ${sup}) — in-flight iterations finish, then the machine stops. Watch: ${commandName} status`);
      break;
    }
    const names = controlTargetsOf(name);
    console.log(targetLine(requireTarget(`stop '${name}'`)));
    const actor = cliActor();
    for (const n of names) {
      sSetOwned(n, 'STOP', { value: '', by: actor.human ? 'human' : actor.label, at: new Date().toISOString(), pid: process.pid, reason: `${commandName} stop ${name}`, expires_at: 'never' });
      logEvent(n, actor.label, 'STOP set');
    }
    const sup = pidAlive('supervisor');
    console.log(
      `STOP set for ${listed(names)} — halts cleanly after any in-flight iteration.` +
        (sup ? ` The supervisor leaves it down until: ${commandName} resume ${name}` : ` Resume: ${commandName} resume ${name} (then ${commandName} run ${name}).`),
    );
    break;
  }
  case 'resume': {
    const names = controlArg();
    const name = controlArgs[0]!;
    console.log(targetLine(requireTarget(`resume '${name}'`)));
    for (const n of names) {
      sClear(n, 'STOP', 'HOLD', 'BLOCKED');
      for (const stale of ['BLOCKED.json', '.auto_release.json']) {
        try { unlinkSync(join(stateDir(n), stale)); } catch { /* absent */ }
      }
      // A resume is a statement the cause was looked at: the loop gets its full
      // retry budget back. Carrying the streak over made resume a single retry
      // that re-blocked in seconds and filed a duplicate escalation (H-401).
      streakReset(n, 'fail', 'limit');
      logEvent(n, cliActor().label, 'STOP/HOLD/BLOCKED cleared; fail/limit streaks reset');
    }
    const sup = pidAlive('supervisor');
    console.log(
      `Halt sentinels cleared for ${listed(names)}.` +
        (sup ? ` The supervisor picks it back up within ${g.poll_seconds}s.` : ` Start it with: ${commandName} run ${name}`),
    );
    break;
  }
  case 'recover-runtime': {
    const worker = rest[0];
    const record = flag('record');
    if (!worker || !loops[worker] || !record || !requestedInstall) {
      console.error(`usage: ${commandName} recover-runtime <exact worker> --record <JSON file> --installation <name>`);
      process.exit(1);
    }
    console.log(targetLine(requireTarget(`recover runtime '${worker}'`)));
    try {
      requestRuntimeRecovery(worker, JSON.parse(readFileSync(record, 'utf8')) as RuntimeRecoveryRequest, cliActor().label);
      console.log('Runtime recovery queued once; the supervisor validates and consumes it. Verify this worker\'s status and useful work.');
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    }
    break;
  }
  // Recover a ticket stranded by the pre-fix same-owner in_progress
  // checkpoint (H-1646). Runtime proves the historical session ended and the
  // worker is idle; Work alone checks eligibility and reopens it atomically.
  case 'inspect-missing-claim':
  case 'reconcile-missing-claim': {
    const allowed = new Set(['--worker', '--record']);
    if (rest.length !== 4 || rest.some((x, i) => i % 2 === 0 && !allowed.has(x)) || new Set([rest[0], rest[2]]).size !== 2) throw new Error(COMMAND_HELP[cmd]);
    if (!requestedInstall) throw new Error('An explicit installation is required for missing-claim repair.');
    const name = flag('worker'), file = flag('record');
    if (!name || !file || !loops[name]) throw new Error('Exact registered worker and record required.');
    const l = loops[name]!;
    if (l.peer_sessions.length <= 1) throw new Error('Missing-claim recovery requires a journaled pool worker.');
    const installation = requireTarget('missing claim repair').label;
    const request = JSON.parse(readFileSync(file, 'utf8')) as MissingClaimRequest;
    const first = missingClaimEvidence(name, request);
    const inspected = inspectMissingClaim(g, request.ticket_id, request.session, request.generation, installation) as MissingClaimRequest & { scope: { assignee: string; workstream: string; project: string | null; lane?: string; tickets?: string[]; exclude_tickets?: string[] } };
    if (inspected.scope.assignee !== l.seat || inspected.scope.workstream !== l.workstream
        || (inspected.scope.project ?? undefined) !== l.project || inspected.scope.lane !== l.lane
        || JSON.stringify(inspected.scope.tickets) !== JSON.stringify(l.tickets && [...l.tickets].sort())
        || JSON.stringify(inspected.scope.exclude_tickets) !== JSON.stringify(l.exclude_tickets && [...l.exclude_tickets].sort())) throw new Error('Worker scope changed; repair refused.');
    const second = missingClaimEvidence(name, request);
    if (first.snapshot !== second.snapshot) throw new Error('Worker evidence changed; repair refused.');
    if (cmd === 'inspect-missing-claim') console.log(JSON.stringify(inspected));
    else console.log(JSON.stringify(reconcileMissingClaim(g, request.ticket_id, { ...request, proof: { ...second.proof, snapshot: second.snapshot } }, installation)));
    break;
  }
  // The other strand: a worker that ended cleanly and is STOPped still holds
  // its claim. Runtime proves the worker is dead and the launch completed;
  // Work releases the claim into a deliberate hold. The two commands cannot be
  // crossed — this one requires STOP and a dead worker, that one a live idle
  // worker with no control hold.
  case 'reconcile-ended-claim': {
    const allowed = new Set(['--worker', '--record']);
    if (rest.length !== 4 || rest.some((x, i) => i % 2 === 0 && !allowed.has(x))) throw new Error(COMMAND_HELP[cmd]!);
    if (!requestedInstall) throw new Error('An explicit installation is required for ended-claim repair.');
    const name = flag('worker'), file = flag('record');
    if (!name || !file || !loops[name]) throw new Error('Exact registered worker and record file required.');
    const installation = requireTarget('reconcile ended claim').label;
    const request = JSON.parse(readFileSync(file, 'utf8')) as EndedClaimRequest;
    const first = endedClaimEvidence(name, request);
    const second = endedClaimEvidence(name, request);
    if (first.snapshot !== second.snapshot) throw new Error('Worker evidence changed; repair refused.');
    console.log(JSON.stringify(reconcileEndedClaim(g, request.ticket_id, { ...request, proof: second.proof }, installation)));
    break;
  }
  // Reload one worker's roster without a fleet drain and without touching a
  // halt (H-891). `resume` cannot do this safely: it clears STOP/HOLD/BLOCKED
  // unconditionally, so a hold that someone else set, even mid-operation,
  // would be wiped. This only asks the supervisor to respawn the loop after
  // its in-flight iteration. The supervisor re-reads the halt sentinels at
  // that exit, so any halt present then keeps the loop down.
  case 'reload': {
    const names = controlArg();
    const name = controlArgs[0]!;
    console.log(targetLine(requireTarget(`reload '${name}'`)));
    const sup = pidAlive('supervisor');
    if (!sup) {
      console.error(`No supervisor running, so there is nothing to reload. A loop started next reads the current roster anyway.`);
      process.exit(1);
    }
    const actor = cliActor();
    for (const n of names) {
      sSet(n, 'RELOAD', `by=${actor.human ? 'human' : actor.label}\nat=${new Date().toISOString()}\n`);
      logEvent(n, actor.label, 'RELOAD requested');
    }
    console.log(
      `Reload requested for ${listed(names)}. Within ${g.poll_seconds}s the supervisor asks each one to exit after its in-flight iteration, ` +
        `then respawns it on the current roster. A STOP/HOLD/BLOCKED present at that exit keeps it down.`,
    );
    break;
  }
  case 'service': {
    const verb = rest[0];
    // A refusal here is the ordinary answer, not a crash: it is how one
    // installation declines to operate another's service (H-2452). Print what
    // it said and the way out, without a stack trace over the top of it.
    const refusable = (act: () => void) => {
      try {
        act();
      } catch (e) {
        console.error(e instanceof Error ? e.message : String(e));
        process.exit(1);
      }
    };
    if (verb === 'status') {
      console.log(targetLine());
      console.log(buildLine());
      console.log(supervisorRunningLine(processObservation('supervisor')));
      console.log(serviceStatusLine());
      break;
    }
    const act = { install: serviceInstall, uninstall: serviceUninstall, start: serviceStart }[verb ?? ''];
    if (!act) {
      console.error(`usage: ${commandName} service <install|uninstall|start|status>  (stop the machine with: ${runCommand} stop)`);
      process.exit(1);
    }
    console.log(targetLine(requireTarget(`${commandName} service ${verb}`)));
    refusable(act);
    break;
  }
  // The only command that deletes an installation's records (H-2512). Its own
  // module carries why it is shaped the way it is; here it is two acts, because
  // a removal with no undo should not be one keystroke: the first prints what
  // would go, the second does it.
  case 'install': {
    if (rest[0] !== 'remove') {
      console.error(`${COMMAND_HELP['install']}  (to remove only the service and KEEP every record: ${commandName} service uninstall)`);
      process.exit(1);
    }
    // 'unchecked', for the same reason `release` is: a removal is one of the two
    // ways out of a broken selection, so gating it on the selection being sound
    // would leave an installation that cannot run and cannot be removed either.
    // This argument is only half of it — `UNPINNED` at the top of this file is
    // what lets the command reach it at all (H-2522).
    const t = requireTarget(`${commandName} install remove`, 'unchecked');
    console.log(targetLine(t));
    const plan = removalPlan(t.label, g);
    for (const line of planLines(plan)) console.log(line);
    if (plan.blocked) {
      console.error(`refusing to ${commandName} install remove: ${plan.blocked}`);
      process.exit(1);
    }
    if (!rest.includes('--confirm')) {
      console.log(
        `Nothing was removed. This is the one operation with no undo — no other ${commandName} command brings these back.\n`
        + `Confirm with: ${commandName} install remove --confirm`,
      );
      break;
    }
    for (const path of removeInstallation(plan)) console.log(`Removed: ${path}`);
    console.log(
      `Installation ${plan.label} is removed. Release directories were not touched: a release is shared between installations, `
      + `and ${commandName} release is what a version change goes through.`,
    );
    break;
  }
  // The one family that runs while the selection is broken, because it is what
  // repairs it. Every refusal below leaves the installation on the release it
  // is already running (H-2493, src/release.ts).
  case 'release': {
    const verb = rest[0] ?? 'status';
    const file = selectionFile();
    if (verb === 'status') {
      console.log(targetLine(target('unchecked')));
      for (const line of describeRelease(file)) console.log(line);
      break;
    }
    if (!isReleaseWriteVerb(verb) || (verb === 'upgrade' && !rest[1])) {
      console.error(COMMAND_HELP['release']);
      process.exit(1);
    }
    // Above the three-verb dispatch and above every read of the installation:
    // a run that cannot say what it is for is refused before it is told
    // anything about what it would have changed (H-3376, src/release-intent.ts).
    const refusal = intentRefusal({ verb, ticket: requestedTicket, tty: Boolean(process.stdin.isTTY), env: process.env });
    if (refusal) {
      console.error(refusal);
      process.exit(1);
    }
    if (!file) {
      console.error(
        `Cannot ${verb}: this installation is not pinned to a release, so there is no selection to change `
        + '(INSTALLATION_RELEASE is unset). Set it to the selection file this installation should use, then run this again.',
      );
      process.exit(1);
    }
    console.log(targetLine(requireTarget(`${commandName} release ${verb}`, 'unchecked')));
    // Printed, not merely accepted: the named intent belongs beside the change
    // in whatever read this command's output.
    if (requestedTicket) console.log(`intent: ${requestedTicket}`);
    try {
      if (verb === 'activate') {
        const selection = readSelection(file);
        if (!selection) throw new ReleaseError(`${file} names no selected release to activate`);
        if (!existsSync(serviceFile().file)) throw new ReleaseError(`no service is installed at ${serviceFile().file}; install the stable launcher before activation`);
        const stale = stalePinnedService();
        if (stale) throw new ReleaseError(`the installed service ${stale.file} names ${stale.program} inside a release; run '${runCommand} service install' once so activation can restart through the stable launcher`);
        const sup = pidAlive('supervisor');
        if (!sup) throw new ReleaseError(`no supervisor is running; use '${runCommand} service start' and verify it before activating a later selection`);
        if (readRedeploy()) throw new ReleaseError('a supervisor redeploy is already pending; wait for it to land before activating a release');
        const record = beginActivation(deploymentFile(file), selection, target('unchecked').label);
        requestRedeploy({
          by: cliActor().label,
          reason: `activate selected release ${selection.release}`,
          ...(requestedTicket ? { ticket: requestedTicket } : {}),
          requested_at: record.updated_at,
        });
        console.log(`activation ${record.attempt}: ${selection.release} is queued. The current fleet drains within the configured bound; replacement sessions start only after the supervisor exits.`);
        break;
      }
      const change = verb === 'upgrade' ? upgrade(file, rest[1]!) : rollback(file);
      if (change.unchanged) {
        console.log(`release: already ${change.to} (${change.directory}) — nothing written.`);
        break;
      }
      console.log(`release: ${change.from ?? '(none)'} -> ${change.to} (${change.directory})`);
      if (change.discarded) console.log(`The selection this replaced could not be read (${change.discarded}), so nothing is retained to roll back to.`);
      console.log(`data compatibility: ${migrationLine(change.migration)}`);
      console.log(
        'Nothing was restarted: a running process keeps the code it loaded. Complete this selection with '
        + `'${runCommand} release activate'; it records and verifies the bounded restart. Check with: ${runCommand} release status`,
      );
      // Activation still depends on the stable launcher. One installed before
      // H-2511 names a cli.js frozen inside the release just left, so even the
      // supported path would return through the outgoing build. Say so here,
      // where the operator can repair it before asking for activation.
      const stale = stalePinnedService();
      if (stale) {
        console.log(
          `WARNING: the installed service definition ${stale.file} names ${stale.program}, which is inside a release directory, `
          + `so a restart would bring back the release this installation has just left and refuse to run. `
          + `Run '${runCommand} service install' once to make restarts follow the selection.`,
        );
      }
    } catch (e) {
      // A release refusal is the ordinary answer, not a crash — the same shape
      // the `service` verbs use when one installation declines another's work.
      if (!(e instanceof ReleaseError)) throw e;
      console.error(e.message);
      process.exit(1);
    }
    break;
  }
  case 'pace': {
    const names = controlArg();
    const name = controlArgs[0]!;
    const v = controlArgs[1];
    if (!v) {
      console.error(`usage: ${commandName} pace <loop|role> <fraction (0,1] | park | clear>`);
      process.exit(1);
    }
    console.log(targetLine(requireTarget(`set the pace of '${name}'`)));
    const actor = cliActor();
    const expires = actor.human ? 'never' : new Date(Date.now() + 60 * 60 * 1000).toISOString();
    for (const n of names) {
      if (v === 'clear') sClear(n, 'PACE');
      else sSetOwned(n, 'PACE', { value: v, by: actor.human ? 'human' : actor.label, at: new Date().toISOString(), pid: NO_OWNER_PID, reason: `${commandName} pace`, expires_at: expires });
      logEvent(n, actor.label, `PACE=${v}`);
    }
    const held = v === 'clear' || expires === 'never' ? '' : ` Held until ${expires}.`;
    console.log(`PACE ${v === 'clear' ? 'cleared' : `set to ${v}`} for ${listed(names)} (picked up within one poll).${held}`);
    break;
  }
  case 'usage': {
    // Claude bars are polled (H-278; --poll forces a fresh read); codex bars
    // are written by each codex run from its own rollout, so they are as fresh
    // as the last iteration and need no credential.
    console.log(targetLine());
    const snap = rest.includes('--poll') ? await pollUsage() : readUsage();
    if (rest.includes('--poll')) refreshCodexUsage();
    for (const [label, s] of [['Claude', snap], ['Codex', readCodexUsage()]] as const) {
      console.log(usageLine(s, label));
      if (s?.limits.length) {
        for (const l of s.limits) {
          console.log(`  ${l.label.padEnd(26)} ${String(l.percent).padStart(3)}%  ${l.severity.padEnd(8)} ${l.active ? 'active' : ''}  resets ${l.resets_at ?? '-'}`);
        }
      }
      if (s?.stale) console.log(`  STALE — last read failed (${s.error ?? 'no reason recorded'}); these are the last good numbers.`);
    }
    if (!snap) console.log(`  Nothing at ${usagePath()} yet. The supervisor polls every 10 min; '${commandName} usage --poll' reads now.`);
    break;
  }
  case 'routing': {
    const usage = { claude: readUsage(), codex: readCodexUsage() };
    console.log(targetLine());
    console.log('Working-model preview from current usage; does not start or resume a loop.');
    for (const loop of Object.values(loops)) {
      const selected = selectRun(loop, usage, 1, g.limit_exhausted_percent);
      console.log(`${loop.name}: ${selected.choice.provider}/${selected.choice.model} (${loop.routing ?? 'rotation'})`);
      if (selected.switched) console.log(`  ${selected.switched}`);
    }
    break;
  }
  case 'tail': {
    const name = loopArg();
    console.log(`${stateDir(name)}/events.log`);
    break;
  }
  // The composed session as JSON, for a consumer that runs a seat's session
  // without being a loop — the Meetings room, where Arthur types instead of
  // the queue (H-1152). Read-only: it prints what a run WOULD carry and
  // touches no state. A seat with no roster loop is composable by supplying
  // the two facts only the caller knows, so Rev never learns crew paths.
  case 'session-spec': {
    const name = rest[0];
    if (!name || name.startsWith('--')) {
      console.error(COMMAND_HELP['session-spec']);
      process.exit(1);
    }
    // The seat stamp is required, never defaulted. Everyone asking for a spec
    // is by definition NOT the loop — the loop calls runSession directly — and
    // a consumer that silently signed as `rev:<seat>` would make its Helm
    // writes read as the loop's own seat hold (H-558). Ward's H-1151 condition:
    // a meeting signs `meeting:<thread id>`.
    const session = flag('session');
    if (!session) {
      console.error(
        'session-spec needs --session: the Helm actor stamp this consumer writes under, e.g. --session meeting:<thread id>. ' +
        "A `rev:<seat>` stamp is the loop's own and is refused here.",
      );
      process.exit(1);
    }
    // That used to be the whole protection, and it was prose: the command
    // warned against the one stamp it would then compose for anyone who
    // asked (H-3622). Nothing legitimate is lost by refusing it outright,
    // because a loop never asks for a spec — it calls runSession, which mints
    // the stamp there — so `rev:` arriving HERE can only be a consumer
    // borrowing a seat's hold (H-558) and shedding the answer gate keyed on
    // that prefix (`revLoopIteration`, work/store.ts; H-3591, H-3612). The
    // trim matches that gate's, so a padded value cannot be refused by one
    // and read as `rev:` by the other.
    if (/^rev:/.test(session.trim())) {
      console.error(
        `--session ${session}: \`rev:<seat>\` is the loop's own stamp and session-spec never composes one — a loop calls runSession directly. ` +
        'Sign as what this consumer is, e.g. --session meeting:<thread id>.',
      );
      process.exit(1);
    }
    const base = loops[name];
    const cwd = flag('cwd') ?? base?.cwd;
    const constitution = flag('constitution') ?? base?.constitution;
    if (!cwd || !constitution) {
      console.error(
        `'${name}' is not a roster loop (roster has: ${Object.keys(loops).join(', ') || 'none'}) — a seat with no loop needs --cwd and --constitution.`,
      );
      process.exit(1);
    }
    // Same fail-closed rule runSession applies: never describe a session that
    // would start half-instructed.
    if (!existsSync(constitution) || statSync(constitution).size === 0) {
      console.error(`constitution missing or empty: ${constitution}`);
      process.exit(1);
    }
    // A meeting asks for a tier, not the loop's own choice: mason's loop runs
    // codex/frontier, and the room wants claude/high (H-1152).
    const tier = flag('tier');
    const provider = flag('provider') ?? 'claude';
    let specChoice = base?.choices?.[0];
    let runtime = base?.runtime ?? 'claude';
    let model = flag('model') ?? base?.model;
    if (tier) {
      const choice = resolveRef(`${provider}:${tier}`, providers, {}, 'rev session-spec');
      specChoice = choice;
      runtime = choice.runtime;
      if (!flag('model')) model = choice.model;
    } else if (flag('provider')) {
      const p = providers[provider];
      if (!p) throw new Error(`Unknown provider '${provider}'`);
      runtime = p.runtime;
      specChoice = { provider, runtime, model: model ?? '', billing: p.billing, config: p.config };
    }
    if (!model) {
      console.error(`'${name}' has no roster model — name one with --model, or a --tier to resolve from [providers.${provider}.models].`);
      process.exit(1);
    }
    const l: LoopConfig = {
      ...(base ?? { name, workstream: '', pace: 1, idle_floor_s: 0, choices: [], fallbacks: [] }),
      name,
      cwd,
      constitution,
      runtime,
      model,
      version: flag('version') ?? base?.version ?? '0.1',
    } as LoopConfig;
    // And the same rule for what the constitution says it starts with (H-3896):
    // a spec that describes a composition missing a required body is a
    // description of a launch runSession would refuse, so it refuses here too
    // rather than handing a meeting a half-instructed session.
    //
    // Which it does depends on who described the session (H-3912). A roster
    // seat has a `[loops.<seat>]` entry that is the authority on what arrives,
    // so an omission there refuses and names the line that fixes it. A seat
    // with no roster loop was described HERE, from --cwd and --constitution,
    // and this command has no --skills: the roster remedy is uncreatable on
    // that route, so refusing made it unsatisfiable and the meetings room
    // could not compose herald or walker at all. The derivation resolved each
    // required body's absolute path from the constitution it was handed, and
    // there is no declaration to override, so compose them — the consumer
    // reads `skills` and `system_prompt`, which is the delivery itself.
    const delivery = instructionDeliveryReport(l, undefined, base ? 'roster' : 'ad_hoc');
    delivery.advisories.forEach((a) => console.error(`advisory (H-3896) ${a}`));
    if (delivery.failures.length) {
      delivery.failures.forEach((f) => console.error(f));
      process.exit(1);
    }
    const composed = delivery.compose.length ? { ...l, skills: [...(l.skills ?? []), ...delivery.compose] } : l;
    console.log(JSON.stringify(sessionSpec(g, composed, { model, session, in_roster: Boolean(base), choice: specChoice }), null, 2));
    break;
  }
  default:
    console.error(`usage: ${commandName} <command>
  run                      start the machine: supervise every roster loop (respawn, backoff, drain)
  run <loop> [--count N]   drive one loop in the foreground (debugging; --count 1 = assess early)
  stop                     graceful stop-all: drain the supervisor, iterations finish first
  stop <loop|role>         set STOP — clean halt after the in-flight iteration; a pooled
                           role reaches every worker of its seat, --worker only that loop
  resume <loop|role>       clear STOP/HOLD/BLOCKED; a running supervisor picks the loop back up
  recover-runtime <worker> queue one exact runtime-trip recovery for the supervisor; preserves independent controls
  inspect-missing-claim|reconcile-missing-claim --worker <exact worker> --record <JSON file> --installation <name>
                           reopen one ticket stranded by the pre-fix same-owner checkpoint (H-1646)
  reconcile-ended-claim --worker <exact worker> --record <JSON file> --installation <name>
                           release a STOPped, cleanly ended worker's claim into a deliberate hold
  reload <loop|role>       respawn after the in-flight iteration on the current roster; never
                           clears a halt (a STOP/HOLD/BLOCKED present then keeps it down)
  pace <loop|role> <v>     velocity: fraction (0,1], 'park', or 'clear'
  usage [--poll]           Max plan usage bars (session, weekly, per-model)
  routing                  preview working-model choices from current usage (no runs)
  status [--json]          supervisor + every loop's state at a glance; --json adds seat and claim scope
  session-spec <seat>      the composed session as JSON (model, cwd, skills, MCP, env) — reads nothing else
  service <verb>           install|uninstall|start|status — survive reboots (launchd/systemd)
  install remove           delete this installation's records, controls and selection (no undo; --confirm)
  release <verb>           status|upgrade <dir>|rollback|activate [--ticket <id>] — select, then activate with a bounded drain
  redeploy [--ticket <id>] [--reason "<why>"]
                           activate a committed fix: drain after in-flight iterations, come back on the new code
  tail <loop>              print the path of the loop's event trace
  trace <ticket@install>   join one ticket to content-off launch/session metadata and Work events
  context-coverage [seat]  is the account of what each seat loads still true? per path, with repairs
  composition <verb>       inspect|upgrade|rollback --lock <file> — a seat's context as pinned, explained layers
  context-trace <seat>     what one session's context was, per model invocation, from the host's own ledger
                           --at <call> | --changes | --find <text> read it as an operator: parts and their origins
  context-inventory [seat] what every run in a window was given, and in how many of them — with the runs
                           it could not read carried as bounds rather than dropped
  summons                  which host records are named summons, on what basis, and what cannot be seen
Any command also takes --installation <name|home> (or --installation=<name|home>): it asserts which
installation the command is about, and ANY command — reads included — refuses rather than redirects
if that disagrees with the environment.
${targetLine()}
Roster: ${Object.keys(loops).join(', ') || '(none)'} — from ${rosterSource}.`);
    process.exit(cmd ? 1 : 0);
}
