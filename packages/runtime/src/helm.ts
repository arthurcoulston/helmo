// Rev's only knowledge of Helm: the helm-cli subprocess contract.
// Deliberately a subprocess, not a library import — the CLI is Helm's public
// programmatic surface, and consuming it keeps that contract honest.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { loadRoster } from './config.js';
import { processObservation, sGet, sHas } from './sentinels.js';
import { GlobalConfig, LoopConfig } from './types.js';
import type { LaunchReceipt } from './launch-journal.js';
import { HELMO_VERSION } from '@helmo/core';
import { runCommand } from './command-name.js';

export interface WakeCheck {
  initiative_review_ready?: boolean;
  max_seq: number;
  ready_count: number;
  /** in_progress tickets in the loop's own hands — absent from a helmo that
   *  predates it, and absent for store-wide loops (no assignee in scope). */
  held_count?: number;
  changed_since: boolean;
  newly_ready_count?: number;
  newly_ready_ids?: string[];
  ready_ids?: string[];
  roadmap_dispatch_to?: string[];
  meeting_ready?: boolean;
  retryable_claims?: { ticket_id: string; session: string }[];
}

/** A wake-check with the tickets another live session holds in this seat's
 *  name taken out of its held work. Held wakes ride newly_ready_ids, so a
 *  verdict or answer on a sitting's ticket would otherwise wake this loop for
 *  news that is the sitting's, on a ticket the loop may not act on. */
export function withoutHolds(w: WakeCheck, ids: string[]): WakeCheck {
  if (!ids.length) return w;
  const newly = w.newly_ready_ids?.filter((id) => !ids.includes(id));
  return {
    ...w,
    ...(w.held_count === undefined ? {} : { held_count: Math.max(0, w.held_count - ids.length) }),
    ...(newly ? { newly_ready_ids: newly, newly_ready_count: newly.length } : {}),
  };
}

export function readyTicketIds(g: GlobalConfig, l: LoopConfig): string[] {
  if (l.workstream === '*') return [];
  const list = (args: string[]) => (run(g, ['list', '--ready', ...args, '--limit', '100'], loopActor(l)) as { tickets: { id: string; lane?: string | null }[] }).tickets;
  // Another lane's work is not this worker's to decline: counting it
  // would quarantine a sibling's ready ticket as a silent decline.
  const ours = (t: { lane?: string | null }) => !(l.lane || l.lane_null) || (t.lane ?? null) === (l.lane ?? null);
  return [...new Set([
    ...list(['--workstream', l.workstream]),
    ...list(['--assignee', seatName(l)]),
  ].filter(ours).map((t) => t.id))];
}

/** The next launchable candidate in this worker's actual route, not the
 * event cursor or a second implementation of Work's prerequisites. */
export function watchedCandidate(g: GlobalConfig, l: LoopConfig): { id: string; project: string | null } | null {
  const args = ['list', '--ready', '--launchable', '--limit', '1'];
  if (l.workstream !== '*') args.push('--workstream', l.workstream);
  if (poolWorker(l)) {
    args.push(...(l.lane ? ['--lane', l.lane] : ['--no-lane']));
    if (l.project) args.push('--project', l.project);
    if (l.tickets?.length) args.push('--tickets', l.tickets.join(','));
    if (l.exclude_tickets?.length) args.push('--exclude-tickets', l.exclude_tickets.join(','));
  }
  const { tickets } = run(g, args, loopActor(l), true, 15_000) as { tickets: { id: string; project: string | null }[] };
  return tickets[0] ?? null;
}

/** Ordinary local Work motion wakes the lead, without a provider or remote
 * notification route. Recover an already-recorded wake if its receipt was lost. */
export function fileWatchWake(g: GlobalConfig, lead: LoopConfig, title: string, reason: string, project?: string): string {
  const actor = { name: 'runtime-watch', kind: 'orchestrator', model: 'none', version: HELMO_VERSION };
  const { tickets } = run(g, ['list', '--assignee', seatName(lead), '--limit', '200'], actor, true, 15_000) as
    { tickets: { id: string; title: string }[] };
  const existing = tickets.find((t) => t.title === title);
  if (existing) return existing.id;
  const scope = (run(g, ['delivery-scope'], actor, true, 15_000) as { delivery_scope: { projects: string[] } | null }).delivery_scope;
  const inScope = project && (!scope || scope.projects.includes(project)) ? project : scope?.projects[0];
  const { id } = run(g, ['create', '--title', title, '--body', reason,
    '--workstream', lead.workstream === '*' ? g.escalation_workstream : lead.workstream,
    '--assignee', seatName(lead), '--type', 'ops', '--priority', '0',
    ...(inScope ? ['--project', inScope] : []),
  ], actor, true, 15_000) as { id: string };
  if (!id) throw new Error('Work returned no watchdog ticket receipt');
  return id;
}

/** The watcher reuses dispatch's definition of a worker that can take newly composed work. */
export function servesDeliveryLane(g: GlobalConfig, l: LoopConfig): boolean {
  return Boolean(g.lead_seat && l.lane && l.workstream !== '*' &&
    g.lead_seat !== seatName(l) && !l.project && !l.tickets?.length && !l.exclude_tickets?.length);
}

export function observeLaneGap(g: GlobalConfig, lead: LoopConfig, lane: string, workers: LoopConfig[], busy: boolean): string | null {
  const actor = { name: 'runtime-watch', kind: 'orchestrator', model: 'none', version: HELMO_VERSION };
  const routes = workers.map((worker) => ({ seat: seatName(worker), workstream: worker.workstream }));
  const result = run(g, ['observe-lane-gap', '--lane', lane, '--routes', JSON.stringify(routes), '--lead', seatName(lead),
    '--lead-stream', lead.workstream === '*' ? g.escalation_workstream : lead.workstream,
    ...(lead.lane ? ['--lead-lane', lead.lane] : []), ...(busy ? ['--busy'] : []),
  ], actor, true, 5000) as { ticket: string | null };
  return result.ticket;
}

/** Deliver a lane's recorded go through Work, which rechecks the current
 * claim and ready slice before it files anything. No separate scheduler. */
export function dispatchRoadmapReady(g: GlobalConfig, l: LoopConfig, slot?: string, generation?: string):
  { project: string; ticket: string } | null {
  const lead = Object.values(loadRoster().loops).find((loop) => seatName(loop) === g.lead_seat);
  if (!lead || seatName(lead) === seatName(l) || !l.lane) return null;
  if ((['STOP', 'HOLD', 'BLOCKED', 'WEDGED'] as const).some((sentinel) => sHas(lead.name, sentinel)) || sHas(lead.name, 'PARKED')) return null;
  const actor = { name: 'runtime-watch', kind: 'orchestrator', model: 'none', version: HELMO_VERSION };
  const result = run(g, ['dispatch-roadmap-ready', '--lane', l.lane, '--worker', seatId(l),
    '--seat', seatName(l), '--workstream', l.workstream, '--lead', seatName(lead),
    '--lead-stream', lead.workstream === '*' ? g.escalation_workstream : lead.workstream,
    ...(lead.lane ? ['--lead-lane', lead.lane] : []),
    ...(slot ? ['--slot', slot] : []), ...(generation ? ['--generation', generation] : []),
  ], actor, true, 5000) as { dispatched: { project: string; ticket: string } | null };
  return result.dispatched;
}

/** Work reserved to a seat but withheld from that same seat because it filed
 * the ticket and nobody else has judged it yet. This is not launchable work:
 * the supported recovery is another seat's recorded triage. */
export function selfTriageWork(g: GlobalConfig, loops: LoopConfig[]):
  { ticket: string; seat: string; reason: string; action: string }[] {
  const out = new Map<string, { ticket: string; seat: string; reason: string; action: string }>();
  for (const seat of [...new Set(loops.map(seatName))]) {
    const worker = loops.find((loop) => seatName(loop) === seat)!;
    const result = run(g, ['list', '--ready', '--assignee', seat, '--limit', '200'], loopActor(worker)) as {
      awaiting_triage?: { id: string }[];
    };
    for (const ticket of result.awaiting_triage ?? []) out.set(ticket.id, {
      ticket: ticket.id,
      seat,
      reason: `${ticket.id} was filed by ${seat} and is withheld from that same seat pending second eyes`,
      action: `another seat must record its triage judgment or hand the ticket to an eligible owner`,
    });
  }
  return [...out.values()];
}

export interface WorkstreamInfo {
  name: string;
  budget_usd: number | null;
  spent_usd: number;
  remaining_usd: number | null;
}

// `quiet` captures the child's stderr instead of letting it through to ours.
// execFileSync does both by default, which is right for a surprise and wrong
// for a refusal the caller expects and handles: the launch gate below asks on
// every iteration, and on a store without the command that forwarded Helmo's
// whole usage text into the loop's log once per pass.
function run(g: GlobalConfig, args: string[], actor?: object, quiet = false, timeout?: number): unknown {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (g.helmo_db) env['HELMO_DB'] = g.helmo_db;
  if (actor) env['HELMO_ACTOR'] = JSON.stringify(actor);
  const out = execFileSync('node', [g.helmo_cli, ...args], quiet
    ? { env, timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024 }
    : { env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  return JSON.parse(out);
}

/** A bounded local write after a session ends. Only outcome codes cross the
 * boundary, including when the observed launch has already retired. */
export function recordRuntimeFriction(g: GlobalConfig, l: LoopConfig, model: string, launch: string, outcomes: string[]): void {
  run(g, ['runtime-friction', '--launch', launch, '--outcomes', JSON.stringify(outcomes)],
    { name: seatName(l), kind: 'orchestrator', version: HELMO_VERSION, model }, true, 3000);
}

export function ticketHistory(g: GlobalConfig, ticket: string): Record<string, unknown> {
  return run(g, ['get', '--ticket', ticket, '--trace'], undefined, true) as Record<string, unknown>;
}

// The seat stamp (H-558): every write a loop session makes carries this in the
// actor's session field, so a claim's provenance says WHICH live instance of a
// crew name holds it — the loop's own iterations, or a desk/subagent sharing
// the name. seatDecide compares against it.
export function seatId(l: LoopConfig): string {
  return `rev:${l.name}`;
}

/** Accountable role identity. The fallback keeps programmatic LoopConfig
 * callers compatible with the pre-worker-pool shape. */
export function seatName(l: LoopConfig): string {
  return l.seat ?? l.name;
}

// The actor's model field is the model actually running the session — a probe
// iteration on the small tier must not sign the record as the working model.
// A session override is for a consumer that is NOT the loop: a meeting room
// runs the seat's composed session but must not sign as `rev:<seat>`, or the
// seat guard above reads a meeting's write as the loop's own hold (H-1152).
// A pool worker's launch also names its generation, which is the launch id
// (H-574): Helmo binds the claim to that one attempt, so every write the
// session makes must carry it, and a retired generation writes nothing.
export function loopActor(l: LoopConfig, model?: string, session?: string, generation?: string): object {
  return { name: seatName(l), kind: 'agent', model: model ?? l.model, version: l.version, session: session ?? seatId(l), ...(generation ? { generation } : {}) };
}

export interface SeatHold {
  ticket_id: string;
  claim_actor: { session?: string } | null;
  claimed_at: string | null;
}

export function seatHolds(g: GlobalConfig, l: LoopConfig): SeatHold[] {
  return (run(g, ['seat-check', '--assignee', seatName(l)]) as { holds: SeatHold[] }).holds;
}

export function revActor(): object {
  return { name: 'rev', kind: 'agent', model: 'rev-harness', version: HELMO_VERSION };
}

/** The project a client-facing assignment is filed under. A store with a
 *  Ship Next scope refuses a supervised claim on a ticket outside it, and a
 *  waiting client's invite sat behind that refusal (H-2124). The roster's
 *  intake_preparation_project was a hand-set roadmap id that went stale each
 *  time Ship Next moved, stranding client work with no error (H-2219). So the
 *  scope is read when the ticket is filed: the configured project while it is
 *  in Ship Next, otherwise the first Ship Next project. With no scope, or an
 *  empty or unreadable one, the configured project (if any) is all there is
 *  to say. */
export function clientWorkProject(g: GlobalConfig): string | undefined {
  let projects: string[] = [];
  try {
    const scope = (run(g, ['delivery-scope'], undefined, true) as { delivery_scope?: { projects?: unknown } | null }).delivery_scope;
    if (scope && Array.isArray(scope.projects)) projects = scope.projects.filter((p): p is string => typeof p === 'string' && p !== '');
  } catch {
    // An older CLI without delivery-scope has no scope to follow.
  }
  if (g.intake_preparation_project && (projects.length === 0 || projects.includes(g.intake_preparation_project))) return g.intake_preparation_project;
  return projects[0] ?? g.intake_preparation_project;
}

/** One visible Builder assignment for an owned intake-preparation attempt,
 *  filed under the live client-work project above. */
export function createIntakeAssignment(g: GlobalConfig, body: string): string {
  const project = clientWorkProject(g);
  return (run(g, [
    'create', '--title', 'Prepare the claimed meeting intake', '--body', body,
    '--workstream', 'goodplumb', '--type', 'build', '--priority', '0',
    '--assignee', 'builder',
    ...(project ? ['--project', project] : []),
  ], revActor()) as { id: string }).id;
}

/** One Builder assignment for a client's request for building help
 *  filed like the intake assignment above and
 *  returned installation-qualified, as the product keeps it. */
export function createBuildingRequestAssignment(g: GlobalConfig, body: string): string {
  const project = clientWorkProject(g);
  const created = run(g, [
    'create', '--title', 'Respond to a client\'s request for building help', '--body', body,
    '--workstream', 'goodplumb', '--type', 'ops', '--priority', '1',
    '--assignee', 'builder',
    ...(project ? ['--project', project] : []),
  ], revActor()) as { id: string; installation?: { label?: string } };
  return created.installation?.label ? `${created.id}@${created.installation.label}` : created.id;
}

/** The seat client research handoffs file to (H-2178, H-2184), or null when
 *  this installation has not named one. There is no default seat: an unset
 *  `research_handoff_assignee` leaves both handoff passes off. */
export function researchHandoffSeat(g: GlobalConfig): string | null {
  const seat = g.research_handoff_assignee;
  if (seat === undefined || seat === '') return null;
  if (typeof seat !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(seat)) {
    throw new Error('research_handoff_assignee must be a seat name (lowercase letters, digits, ".", "_" or "-")');
  }
  return seat;
}

/** Files one research ticket for the configured seat, under the live
 *  client-work project so the seat's ready queue holds it (H-2445), and
 *  returns the installation-qualified ref the product keeps. */
function createResearchTicket(g: GlobalConfig, title: string, priority: string, body: string): string {
  const seat = researchHandoffSeat(g);
  if (!seat) throw new Error('no research_handoff_assignee is configured');
  const project = clientWorkProject(g);
  const created = run(g, [
    'create', '--title', title, '--body', body,
    '--workstream', g.research_handoff_workstream || 'goodplumb', '--type', 'research', '--priority', priority,
    '--assignee', seat,
    ...(project ? ['--project', project] : []),
  ], revActor()) as { id: string; installation?: { label?: string } };
  return created.installation?.label ? `${created.id}@${created.installation.label}` : created.id;
}

/** One research assignment for a client's approved project start (H-2178). */
export function createResearchAssignment(g: GlobalConfig, body: string): string {
  return createResearchTicket(g, 'Begin research on a client\'s approved directive', '0', body);
}

/** One research assignment for a batch of a client's new research remarks (H-2184). */
export function createFeedbackAssignment(g: GlobalConfig, body: string): string {
  return createResearchTicket(g, 'Respond to a client\'s research feedback', '1', body);
}

/** Why a helmo-cli call failed, in the store's own words. execFileSync's
 *  message is the command line and nothing else, so a caller that logs
 *  String(e) records what it ran and never what Helm said back — which is how
 *  a refusal on a closed ticket read for a day as a missing actor (H-1118).
 *  The CLI prints {"error": ...} to stderr and exits 1; that is the reason. */
export function cliError(e: unknown): string {
  // `?? {}` because every caller is a catch block, and a thrown null or
  // undefined would otherwise make the reason-reader itself the crash.
  const err = (e ?? {}) as { stderr?: string | Buffer; message?: string };
  const raw = String(err.stderr ?? '').trim();
  try {
    return String((JSON.parse(raw) as { error?: unknown }).error ?? raw);
  } catch {
    return raw || String(err.message ?? e);
  }
}

/** The release set moved out from under this process (H-3530). Helmo's
 *  coherence check refuses every command, reads included, from a tree that is
 *  not the installed release — correctly, and for a Rev process that read its
 *  `helmo_cli` before an activation replaced the selection, unavoidably. Only
 *  the "running from A, not B" refusal counts: the check's other failures
 *  (a selection that names no directory, a component that does not match) are
 *  a broken installation, not a tree that moved.
 *
 *  This says nothing about whether the condition is benign. That is the call
 *  site's to make — a loop on its way out versus one mid-iteration — and what
 *  it buys is a report that names both releases instead of one that reads as a
 *  fault in whichever feature happened to ask. */
export function releaseSetMoved(e: unknown): { product: string; running: string; selected: string } | null {
  const m = /incoherent release set: ([\w-]+): \S+ is running from (.+), not (.+)$/.exec(cliError(e).split('\n')[0]!.trim());
  return m ? { product: m[1]!, running: m[2]!, selected: m[3]! } : null;
}

/** Workflow launch admission (H-2561, helmo H-471). Asked immediately before a
 *  session is spent: may this seat launch at all? A ready candidate bound to a
 *  workflow attempt may be started only once its requirements have passed, and
 *  only Helmo can read those decisions, record the admission and move the
 *  attempt in one transaction — so Rev asks rather than deciding, and keeps no
 *  verdict. The question is put again on every pass, which is what keeps a
 *  restart from walking through a denial it never saw.
 *
 *  Three of Helmo's four answers are a launch, and only one of them is a yes:
 *  `admitted: true` admits a candidate; `admitted: false` means there was
 *  nothing READY to gate, which is not a refusal — a seat still has its own
 *  held work and its probe pass, and whether to spend an iteration on them is
 *  Rev's decision, not Helmo's; and a store with no launch-admit command (an
 *  installation that predates the protocol) answers with usage text, which a
 *  gate must not read as a refusal or it stops every loop in the estate. Only
 *  a thrown `workflow_admission_denied` holds a launch back. */
export interface LaunchAdmission {
  act: 'launch' | 'deny';
  how: 'admitted' | 'nothing_gated' | 'denied' | 'unsupported' | 'unavailable';
  reason: string;
  ticketId: string | null;
  workflowAttemptId?: string;
  admissionId?: string;
  /** The launch the admission was granted to: Helmo checks authority by this
   *  pair. A resumed pool claim keeps its first launch's (H-687). */
  launchId?: string;
}

interface LaunchCandidate {
  id: string;
  workflowAttemptId: string | null;
}

function launchCandidate(g: GlobalConfig, l: LoopConfig): LaunchCandidate | null {
  const res = run(g, ['list', '--ready', '--workstream', l.workstream, '--limit', '1'], loopActor(l)) as
    { tickets?: { id?: string; workflow_attempt_id?: string | null }[] };
  const ticket = res.tickets?.[0];
  if (!ticket?.id) return null;
  return { id: ticket.id, workflowAttemptId: ticket.workflow_attempt_id ?? null };
}

/** Names one launch attempt. Helmo records it with the admission and admits a
 *  retry carrying the same name, so one launch cannot become two admissions. */
export function launchId(l: LoopConfig, attempt: number): string {
  return `${seatId(l)}:${process.pid}:${attempt}:${Date.now()}`;
}

/** One workflow attempt has one launch identity across process restarts. */
export function workflowLaunchId(l: LoopConfig, candidate: { id: string; workflowAttemptId: string }): string {
  const identity = `${seatId(l)}\n${candidate.id}\n${candidate.workflowAttemptId}`;
  return `${seatId(l)}:workflow:${createHash('sha256').update(identity).digest('hex')}`;
}

function deniedReason(body: Record<string, unknown>, ticketId: string | null): string {
  const named = (['missing', 'stale', 'failed'] as const)
    .map((key) => [key, Array.isArray(body[key]) ? (body[key] as unknown[]).map(String) : []] as const)
    .filter(([, items]) => items.length > 0)
    .map(([key, items]) => `${key} ${items.join(', ')}`);
  const detail = named.length > 0 ? named.join('; ') : String(body['error'] ?? 'no detail given');
  return `Helmo refused this launch${ticketId ? ` for ${ticketId}` : ''}: ${detail}`;
}

export function launchAdmit(
  g: GlobalConfig, l: LoopConfig, id: string,
  onWorkflowIntent?: (candidate: { ticketId: string; workflowAttemptId: string }, launchId: string) => void,
): LaunchAdmission {
  // This is the same ordered query Helmo performs inside launch-admit. It does
  // not grant permission; it tells Rev whether a broken/old gate affects the
  // candidate, so ordinary work can retain its pre-gate behaviour while a
  // workflow-bound launch fails closed.
  let candidate: LaunchCandidate | null;
  try {
    candidate = launchCandidate(g, l);
  } catch (e) {
    return { act: 'deny', how: 'unavailable', reason: `launch candidate could not be identified: ${cliError(e).split('\n')[0]!.slice(0, 160)}`, ticketId: null };
  }
  const admittedLaunchId = candidate?.workflowAttemptId
    ? workflowLaunchId(l, { id: candidate.id, workflowAttemptId: candidate.workflowAttemptId })
    : id;
  try {
    if (candidate?.workflowAttemptId) onWorkflowIntent?.(
      { ticketId: candidate.id, workflowAttemptId: candidate.workflowAttemptId }, admittedLaunchId,
    );
    // The echoed launch_id is deliberately not compared with the one sent: the
    // answer is Helmo's record of a decision, not a token Rev validates.
    const res = run(g, ['launch-admit', '--workstream', l.workstream, '--assignee', seatName(l), '--launch-id', admittedLaunchId], revActor(), true) as
      { admitted?: boolean; ticket_id?: string; workflow_attempt_id?: string | null; admission_id?: string | null };
    const ticketId = res.ticket_id ?? null;
    const exactCandidate = candidate
      ? res.admitted === true && ticketId === candidate.id
        && (candidate.workflowAttemptId
          ? res.workflow_attempt_id === candidate.workflowAttemptId && Boolean(res.admission_id)
          : res.workflow_attempt_id == null && res.admission_id == null)
      : res.admitted !== true;
    if (!exactCandidate) {
      return { act: 'deny', how: 'unavailable', reason: `Helmo's launch answer did not match the selected candidate${candidate ? ` ${candidate.id}` : ''}`, ticketId: candidate?.id ?? ticketId };
    }
    if (res.admitted !== true) return { act: 'launch', how: 'nothing_gated', reason: 'nothing ready to admit', ticketId };
    const attempt = res.workflow_attempt_id ? ` for attempt ${res.workflow_attempt_id}` : '';
    return {
      act: 'launch', how: 'admitted', ticketId,
      launchId: admittedLaunchId,
      workflowAttemptId: res.workflow_attempt_id ?? undefined,
      admissionId: res.admission_id ?? undefined,
      reason: `admitted${res.admission_id ? ` as ${res.admission_id}` : ''}${attempt}`,
    };
  } catch (e) {
    const raw = String((e as { stderr?: string | Buffer }).stderr ?? '').trim();
    if (raw.includes('workflow_admission_denied')) {
      // Two shapes carry the same refusal: the protocol's own JSON body, and a
      // store error whose message is the keyword followed by that body.
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(raw) as Record<string, unknown>; } catch { /* keep the lists empty; the message is the detail */ }
      const ticketId = typeof body['ticket_id'] === 'string' ? body['ticket_id'] : null;
      return { act: 'deny', how: 'denied', reason: deniedReason(body, ticketId), ticketId };
    }
    // An absent command is the store's usage text, and nothing else looks like
    // it. A locked store or crash is 'unavailable'; either condition blocks a
    // workflow candidate but leaves ordinary work compatible.
    const detail = cliError(e).split('\n')[0]!.slice(0, 160);
    const affected = Boolean(candidate?.workflowAttemptId);
    return raw.startsWith('usage:')
      ? { act: affected ? 'deny' : 'launch', how: 'unsupported', reason: `this store has no launch-admit command: ${detail}`, ticketId: candidate?.id ?? null }
      : { act: affected ? 'deny' : 'launch', how: 'unavailable', reason: `launch admission could not be asked: ${detail}`, ticketId: candidate?.id ?? null };
  }
}

export function launchReceipt(g: GlobalConfig, admissionId: string, launchId: string): LaunchReceipt {
  return run(g, ['launch-receipt', '--admission-id', admissionId, '--launch-id', launchId], revActor(), true) as LaunchReceipt;
}

export function launchRevalidate(g: GlobalConfig, admissionId: string, launchId: string): void {
  run(g, ['launch-revalidate', '--admission-id', admissionId, '--launch-id', launchId], revActor(), true);
}

export function launchQuarantine(g: GlobalConfig, admissionId: string, launchId: string, reason: string): void {
  run(g, ['launch-quarantine', '--admission-id', admissionId, '--launch-id', launchId, '--reason', reason], revActor(), true);
}

/** A loop is a pool worker when another roster loop shares its seat. Such a
 *  worker never lets its model session choose work: two sessions reading the
 *  same ready queue would both start the first ticket. It launches only on a
 *  ticket Helmo has already claimed for it. */
export function poolWorker(l: LoopConfig): boolean {
  return (l.peer_sessions?.length ?? 0) > 1;
}

/** Helmo's answer to one pool worker's launch-claim (H-574). Selection,
 *  workflow admission and the exclusive claim commit in one transaction, so a
 *  sibling worker asking at the same instant gets the next ticket or none.
 *  Unlike launch-admit, every failure here holds the launch: without the
 *  claim a pool worker has no safe way to pick work, so an older store that
 *  lacks the command must stop the pool rather than let it race. */
export interface LaunchClaim {
  act: 'launch' | 'idle' | 'deny';
  how: 'claimed' | 'nothing_ready' | 'denied' | 'unsupported' | 'unavailable' | 'stale' | 'mismatch' | 'held_out_of_scope';
  reason: string;
  ticketId: string | null;
  workflowAttemptId?: string;
  admissionId?: string;
  /** The worker already held this ticket from an earlier launch, and Helmo
   *  handed it forward to this one, retiring the earlier generation. */
  resumed?: boolean;
  meetingHandoff?: string;
  /** For a resumed workflow claim, the earlier launch its admission belongs
   *  to, which Helmo names so this launch can revalidate it (H-687). */
  admissionLaunchId?: string;
}

export function launchClaimArgs(l: LoopConfig, id: string): string[] {
  return ['launch-claim', '--workstream', l.workstream, '--assignee', seatName(l), '--launch-id', id,
    ...(l.project ? ['--project', l.project] : []), ...(l.tickets ? ['--tickets', l.tickets.join(',')] : []),
    ...(l.exclude_tickets ? ['--exclude-tickets', l.exclude_tickets.join(',')] : []), ...(l.lane ? ['--lane', l.lane] : [])];
}

export function launchClaim(g: GlobalConfig, l: LoopConfig, id: string): LaunchClaim {
  // Written as the worker itself, never as the harness: Helmo records the
  // claim against this session, which is what the seat guard and the replay
  // fence both read.
  try {
    const res = run(g, launchClaimArgs(l, id), loopActor(l, undefined, undefined, id), true) as {
      admitted?: boolean; claimed?: boolean; resumed?: boolean; ticket_id?: string; workflow_attempt_id?: string | null; admission_id?: string | null;
      meeting_handoff?: string; launch_id?: string; admission_launch_id?: string | null; scope?: { session?: string; assignee?: string; workstream?: string; project?: string | null; tickets?: string[]; exclude_tickets?: string[]; lane?: string };
    };
    if (res.admitted === false && res.claimed === undefined) return { act: 'idle', how: 'nothing_ready', reason: 'nothing ready to claim', ticketId: null };
    // The receipt must name THIS worker's exact scope: a replayed id answered
    // with someone else's claim would put this session on their ticket.
    const exact = res.claimed === true && typeof res.ticket_id === 'string' && res.launch_id === id
      && res.scope?.session === seatId(l) && res.scope.assignee === seatName(l)
      && res.scope.workstream === l.workstream && (res.scope.project ?? undefined) === l.project
      // A store that ignored the allowlist would hand back any project ticket.
      && JSON.stringify(res.scope.tickets) === JSON.stringify(l.tickets && [...l.tickets].sort())
      && (!l.tickets || l.tickets.includes(res.ticket_id))
      && JSON.stringify(res.scope.exclude_tickets) === JSON.stringify(l.exclude_tickets && [...l.exclude_tickets].sort())
      && !l.exclude_tickets?.includes(res.ticket_id)
      // A store that ignored --lane would answer with no lane in its scope.
      && (res.scope.lane ?? undefined) === l.lane
      && Boolean(res.workflow_attempt_id) === Boolean(res.admission_id);
    if (!exact) {
      // An answer, not a lost reply (H-671): asking again under the same id
      // replays the same receipt forever. A claim granted to THIS launch is
      // put down so the ticket is not stranded; anyone else's is not ours to
      // move, and Helmo's fence would refuse it anyway.
      const ours = res.claimed === true && typeof res.ticket_id === 'string' && res.launch_id === id && res.scope?.session === seatId(l);
      let released = false;
      if (ours) { try { released = releaseClaim(g, l, res.ticket_id!, id, `Helmo's receipt did not match this worker's scope`); } catch { /* left for the principal; the launch is still denied */ } }
      return { act: 'deny', how: 'mismatch', reason: `Helmo's claim receipt for ${id} did not match this worker${ours ? (released ? `; released ${res.ticket_id}` : `; ${res.ticket_id} could not be released`) : ''}`, ticketId: res.ticket_id ?? null };
    }
    return {
      act: 'launch', how: 'claimed', ticketId: res.ticket_id!,
      workflowAttemptId: res.workflow_attempt_id ?? undefined,
      admissionId: res.admission_id ?? undefined,
      resumed: res.resumed === true,
      meetingHandoff: typeof res.meeting_handoff === 'string' ? res.meeting_handoff : undefined,
      // A store from before H-687 does not name it; the loop then trusts the
      // revalidation Helmo did at resume, as it did before.
      admissionLaunchId: res.resumed === true && typeof res.admission_launch_id === 'string' ? res.admission_launch_id : undefined,
      reason: `${res.resumed === true ? 'resumed' : 'claimed'} ${res.ticket_id}${res.admission_id ? ` admitted as ${res.admission_id}` : ''}`,
    };
  } catch (e) {
    const raw = String((e as { stderr?: string | Buffer }).stderr ?? '').trim();
    if (raw.includes('workflow_admission_denied')) {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(raw) as Record<string, unknown>; } catch { /* the message is the detail */ }
      const ticketId = typeof body['ticket_id'] === 'string' ? body['ticket_id'] : null;
      return { act: 'deny', how: 'denied', reason: deniedReason(body, ticketId), ticketId };
    }
    const detail = cliError(e).split('\n')[0]!.slice(0, 160);
    // Helmo answered, and the answer is that this id can never claim again:
    // its claim has since ended or moved on, or its generation was retired.
    // Distinct from unavailable, where no answer arrived and asking again
    // under the same id is how the uncertainty is reconciled (H-686).
    if (/launch_claim_stale|stale_generation|was replayed with different scope/.test(raw)) {
      return { act: 'deny', how: 'stale', reason: `launch ${id} can no longer claim: ${detail}`, ticketId: null };
    }
    // This worker holds a ticket its current config does not cover: its
    // scope was changed while it held work. The work is still this
    // worker's, so no session runs it in the wrong scope and nothing
    // releases it. Restoring the config it was claimed under resumes it.
    if (raw.includes('launch_claim_scope_conflict')) {
      let body: { held_ticket_id?: string; lane?: string | null; project?: string | null; ship_next?: string[] } = {};
      try {
        const error = String((JSON.parse(raw) as { error?: string }).error ?? '');
        body = JSON.parse(error.slice(error.indexOf('{'))) as typeof body;
      } catch { /* named below as unknown */ }
      // Ship Next moved under workflow-bound work (H-2070): the roadmap, not
      // this worker's config, is what has to change for it to resume.
      if (body.ship_next) return {
        act: 'deny', how: 'held_out_of_scope', ticketId: body.held_ticket_id ?? null,
        reason: `holds workflow-bound ${body.held_ticket_id ?? 'a ticket'} in ${body.project ?? 'no project'}, which is not in Ship Next (${body.ship_next.join(', ') || 'empty'}); it resumes when that project is back in Ship Next or the attempt is ended`,
      };
      return {
        act: 'deny', how: 'held_out_of_scope', ticketId: body.held_ticket_id ?? null,
        reason: `holds ${body.held_ticket_id ?? 'a ticket'} (lane ${body.lane ?? 'none'}) outside this worker's scope (lane ${l.lane ?? 'none'}); restore the config it was claimed under to resume it`,
      };
    }
    return raw.startsWith('usage:') || /unknown (command|flag)/i.test(raw)
      ? { act: 'deny', how: 'unsupported', reason: `this store has no launch-claim command, so pool worker '${l.name}' cannot run: ${detail}`, ticketId: null }
      : { act: 'deny', how: 'unavailable', reason: `launch claim could not be asked: ${detail}`, ticketId: null };
  }
}

/** Put down a claim this worker's launch took but never got to work — the
 *  session did not start, or the launch was refused before dispatch — so the
 *  ticket returns to the seat's ready queue for the next worker. A timed-out
 *  session may also be put down after its process group is confirmed absent.
 *  Written as the launch's own generation, which is
 *  the only identity Helmo lets move the claim, and which leaving in_progress
 *  retires. Only a ticket still in progress under this seat is touched.
 *  Releasing keeps the reservation (Helmo H-954), so the ticket stays the
 *  seat's. Returns whether it released. */
export function releaseClaim(g: GlobalConfig, l: LoopConfig, ticketId: string, generation: string, why: string): boolean {
  const t = run(g, ['get', ticketId]) as { status?: string; assignee?: string | null };
  if (t.status !== 'in_progress' || t.assignee !== seatName(l)) return false;
  run(g, ['update', '--ticket', ticketId, '--status', 'open', '--note', `Rev released ${seatId(l)}'s launch claim: ${why}`], loopActor(l, undefined, undefined, generation), true);
  return true;
}

/** A ticket's current status. A read, so no actor is needed. */
export function ticketStatus(g: GlobalConfig, ticketId: string): string {
  return (run(g, ['get', ticketId]) as { status: string }).status;
}

/** The parts of a ticket that change what a seat can do with it, hashed.
 *  Rev records this when it routes a ticket to team coordination and lifts its
 *  resync suppression once it differs: a coordinator supplying
 *  the missing next step changes the body, a reassignment the owner. Notes,
 *  spend and the actor chain are left out, so the routing note and a seat's
 *  own unproductive passes keep the ticket contained. A bare claim and release
 *  ends where it started, so it reads the same too. Links count: adding a
 *  blocker or a subtask changes what the seat can do. */
type Dep = { from_id: string; to_id: string; type: string };
const materialFields = ['title', 'body', 'workstream', 'project', 'type', 'labels', 'status', 'priority', 'assignee', 'evidence', 'confidence', 'uncertainty_note', 'blast_radius', 'question', 'schedule', 'not_before', 'needs_human', 'sitting', 'sitting_with', 'capacity_hold', 'obstacle', 'workflow_attempt_id', 'action', 'last_answer', 'product_acceptance'] as const;

export function ticketState(g: GlobalConfig, ticketId: string): string {
  const t = run(g, ['get', ticketId]) as Record<string, unknown>;
  const material: unknown[] = materialFields.map((f) => [f, t[f] ?? null]);
  // A link is a change of prerequisite or ownership. Edges are read as
  // from|type|to and sorted, so store row order cannot move the digest.
  const deps = t.deps as { outgoing?: Dep[]; incoming?: Dep[] } | undefined;
  material.push(['deps', [...(deps?.outgoing ?? []), ...(deps?.incoming ?? [])].map((d) => `${d.from_id}|${d.type}|${d.to_id}`).sort()]);
  return createHash('sha256').update(JSON.stringify(material)).digest('hex').slice(0, 16);
}

/** Human-readable scope for logs and escalations: '*' loops watch the whole store. */
export function scopeLabel(l: LoopConfig): string {
  return l.workstream === '*' ? 'all workstreams' : `workstream '${l.workstream}'`;
}

/** Project review is a local assigned ticket like the other lead wakes. */
export function wakeInitiativeReviews(g: GlobalConfig, lead: LoopConfig): { project: string; ticket: string }[] {
  const actor = { name: 'runtime-watch', kind: 'orchestrator', model: 'none', version: HELMO_VERSION };
  const result = run(g, ['wake-initiative-reviews', '--lead', seatName(lead),
    '--lead-stream', lead.workstream === '*' ? g.escalation_workstream : lead.workstream,
    ...(lead.lane ? ['--lead-lane', lead.lane] : []),
  ], actor, true, 5000) as { dispatched: { project: string; ticket: string }[] };
  return result.dispatched;
}

export function wakeCheck(g: GlobalConfig, l: LoopConfig, sinceSeq: number): WakeCheck {
  // workstream '*' (store-wide loops, H-92): no scope filter — any event wakes.
  // The assignee must drop with it: Helm ORs the scope clauses, so keeping it
  // narrows the whole store back down to tickets already assigned, and fresh
  // filings — the wake signal these loops exist for — never land (H-138).
  const scope =
    l.workstream === '*' ? [] : ['--workstream', l.workstream, '--assignee', seatName(l)];
  // The wake matches the claim. Neither flag goes out until a lane is
  // configured, so a roster without lanes runs against a store without them.
  const lane = l.lane ? ['--lane', l.lane] : l.lane_null ? ['--no-lane'] : [];
  const review = g.lead_seat === seatName(l) ? ['--initiative-review-lead', seatName(l)] : [];
  return run(g, ['wake-check', ...scope, ...lane, ...review, '--since-seq', String(sinceSeq)], loopActor(l)) as WakeCheck;
}

// Steering disclosure (helmo H-55): the remaining budget goes into every
// iteration prompt. Failure here must never stop the loop — steering
// is guidance, and a loop that halts because guidance was unreadable has
// inverted the priority.
export function workstreamInfo(g: GlobalConfig, name: string): WorkstreamInfo | null {
  try {
    return run(g, ['workstream', '--name', name]) as WorkstreamInfo;
  } catch {
    return null;
  }
}

// "Did the agent advance anything?" — not "did it write anything" (H-412).
// --advancing drops note-only updates, so a session whose whole output was
// "still blocked, nothing to do" scores unproductive and the loop idles at the
// cursor instead of buying itself another iteration. Ward's cheapest passes
// were exactly that shape.
// Which workstreams this seat actually has work in: its claims and the work
// reserved to it, which is not the same as the stream it watches (H-954).
// Steering read only the watched stream, so a seat holding work routed in from
// elsewhere was told a goal that did not describe it — "if the goal is already
// met, closing out is the right move" and all. Failure returns nothing for the
// same reason workstreamInfo's does: guidance must never stop the loop.
export function seatStreams(g: GlobalConfig, l: LoopConfig): string[] {
  try {
    const rows = ['in_progress', 'open'].flatMap(
      (status) =>
        (run(g, ['list', '--assignee', seatName(l), '--status', status, '--limit', '100']) as {
          tickets: { workstream: string }[];
        }).tickets,
    );
    return [...new Set(rows.map((t) => t.workstream))];
  } catch {
    return [];
  }
}

export function actorActivity(g: GlobalConfig, l: LoopConfig, sinceSeq: number): number {
  return (run(g, ['actor-activity', '--name', seatName(l), '--session', seatId(l), '--since-seq', String(sinceSeq), '--advancing']) as { events: number }).events;
}

/** The window groups the seat's Work events by their row id, and a recorded
 *  test result's row id is the suite's own name — not a ticket. Those rows are
 *  no attribution: journaled they make a sound launch look corrupt to a
 *  reader, and ordered first they would carry a whole session's spend
 *  (H-3574). */
export function actorTickets(g: GlobalConfig, l: LoopConfig, sinceSeq: number): { id: string; events: number }[] {
  return (run(g, ['actor-tickets', '--name', seatName(l), '--session', seatId(l), '--since-seq', String(sinceSeq)]) as { tickets: { id: string; events: number }[] })
    .tickets.filter((t) => /^H-\d+$/.test(t.id));
}

export interface SelfSpend {
  tokens: number;
  cost_usd: number;
  /** The same figures split by the ticket that carries each guess (H-187). */
  by_ticket: { id: string; tokens: number; cost_usd: number }[];
}

export function actorSelfSpend(g: GlobalConfig, l: LoopConfig, sinceSeq: number): SelfSpend {
  const r = run(g, ['actor-spend', '--name', seatName(l), '--session', seatId(l), '--since-seq', String(sinceSeq)]) as SelfSpend;
  return { ...r, by_ticket: r.by_ticket ?? [] };
}

// Spend is written by Rev (the meter), not the loop's agent — the agent
// never saw its own usage, and the provenance should say who measured.
export function recordSpend(g: GlobalConfig, ticketId: string, tokens: number | undefined, cost: number | undefined, costBasis: 'provider_reported_metered' | 'api_equivalent_estimate' | 'legacy_mixed_unknown', note: string): void {
  const args = ['record-spend', '--ticket', ticketId, '--note', note];
  if (tokens) args.push('--tokens', String(tokens));
  if (cost !== undefined) args.push('--cost-usd', String(cost), '--cost-basis', costBasis);
  run(g, args, revActor());
}

// The standing escalation for a loop, if one exists. Re-escalating while the
// first is unanswered files duplicate summonses — three loops × repeated
// resumes produced six open tickets for two underlying events (H-401).
export function openEscalation(g: GlobalConfig, l: LoopConfig): string | null {
  const scopes = new Set([g.escalation_workstream, restoreWorkstream(g, configuredRestoreLead(g, l))]);
  const titles = new Set([escalationTitle(l), restoreTitle(l)]);
  for (const workstream of scopes) {
    for (const status of ['awaiting_human', 'open', 'in_progress']) {
      const res = run(g, ['list', '--workstream', workstream, '--status', status, '--limit', '100']) as {
        tickets: { id: string; title: string }[];
      };
      const hit = res.tickets.find((t) => titles.has(t.title));
      if (hit) return hit.id;
    }
  }
  return null;
}

/** Whether this loop would ever start a ticket reserved to its seat in this
 *  scope (H-676). A one-worker seat draws its seat's work in any stream; a pool
 *  worker launches only on Helmo's claim, which is scoped to its exact
 *  workstream and project lane, and to its exact ticket allowlist where it has
 *  one (H-671), so work outside them would sit reserved to a live role that
 *  never picks it up. A ticket not yet filed is in no allowlist. */
export function drawsScope(l: LoopConfig, workstream: string, project: string | null = null, ticketId: string | null = null, lane: string | null = null): boolean {
  if (!poolWorker(l)) return true;
  return l.workstream === workstream && (l.project === undefined || l.project === project)
    && (l.lane ?? null) === lane
    && (l.tickets === undefined || (ticketId !== null && l.tickets.includes(ticketId)))
    && !(ticketId !== null && l.exclude_tickets?.includes(ticketId));
}

/** Ready lane work no live worker will claim. Helmo cannot see the
 *  roster, so a mistyped lane, a lane whose worker is stopped, or a lane
 *  nobody serves would otherwise hold its ticket in silence. Lane work never
 *  falls back to another worker, so this list is how the gap stays visible.
 *  `live` says whether a loop is drawing work now. */
export function unservedLaneWork(g: GlobalConfig, loops: LoopConfig[], live: (name: string) => string | null):
  { ticket: string; seat: string; lane: string; reason: string }[] {
  const out: { ticket: string; seat: string; lane: string; reason: string }[] = [];
  for (const seat of [...new Set(loops.filter(poolWorker).map(seatName))]) {
    const workers = loops.filter((l) => poolWorker(l) && seatName(l) === seat);
    // The seat draws work reserved to it anywhere, and unreserved work in its
    // workers' streams — the same two reads as readyTicketIds.
    const streams = [...new Set(workers.map((l) => l.workstream))];
    const list = (args: string[]) => (run(g, ['list', '--ready', ...args, '--limit', '200'], loopActor(workers[0]!)) as
      { tickets: { id: string; assignee: string | null; workstream: string; lane?: string | null }[] }).tickets;
    const rows = [...list(['--assignee', seat]), ...streams.flatMap((ws) => list(['--workstream', ws]))]
      .filter((t, i, all) => all.findIndex((u) => u.id === t.id) === i);
    for (const t of rows) {
      if (!t.lane || !(t.assignee === seat || (t.assignee === null && streams.includes(t.workstream)))) continue;
      const worker = workers.find((l) => l.lane === t.lane);
      const down = worker ? live(worker.name) : null;
      if (worker && !down) continue;
      out.push({ ticket: t.id, seat, lane: t.lane, reason: worker ? `${worker.name} is ${down}` : `no ${seat} worker serves lane '${t.lane}'` });
    }
  }
  return out;
}

/** Ready work reserved to a roster seat that none of that seat's workers can
 * draw now. This is observation only: STOP/HOLD/capacity remain authority,
 * and a failed Work read is reported by the caller as unknown rather than an
 * empty healthy backlog. */
export function unavailableSeatWork(g: GlobalConfig, loops: LoopConfig[], live: (name: string) => string | null):
  { ticket: string; seat: string; reason: string; action: string }[] {
  const out: { ticket: string; seat: string; reason: string; action: string }[] = [];
  const rosterSeats = [...new Set(loops.map(seatName))];
  const allReady = (run(g, ['list', '--ready', '--all-assignees', '--limit', '200'], revActor()) as
    { tickets: { id: string; assignee: string | null }[] }).tickets;
  for (const ticket of allReady) {
    if (!ticket.assignee || rosterSeats.includes(ticket.assignee)) continue;
    out.push({
      ticket: ticket.id,
      seat: ticket.assignee,
      reason: `${ticket.assignee} has no configured worker`,
      action: `coordinator must configure the ${ticket.assignee} seat or reroute the ticket`,
    });
  }
  for (const seat of rosterSeats) {
    const workers = loops.filter((l) => seatName(l) === seat);
    const rows = (run(g, ['list', '--ready', '--assignee', seat, '--limit', '200'], loopActor(workers[0]!)) as
      { tickets: { id: string; workstream: string; project?: string | null; lane?: string | null }[] }).tickets;
    for (const ticket of rows) {
      const eligible = workers.filter((l) => drawsScope(l, ticket.workstream, ticket.project ?? null, ticket.id, ticket.lane ?? null));
      const states = eligible.map((l) => ({ loop: l.name, state: live(l.name) }));
      if (states.some(({ state }) => state === null)) continue;
      if (states.length && states.every(({ state }) => ['STOP', 'HOLD', 'PARKED', 'SEAT_HELD'].includes(state!))) continue;
      const observed = eligible.length
        ? states.map(({ loop, state }) => `${loop} is ${state}`).join(', ')
        : `no ${seat} worker is configured for its scope`;
      const unknown = states.some(({ state }) => state === 'UNKNOWN');
      out.push({
        ticket: ticket.id,
        seat,
        reason: observed,
        action: unknown
          ? `coordinator must verify the ${seat} worker state before any recovery`
          : eligible.length
            ? `coordinator must restore an eligible ${seat} worker or reroute the ticket`
            : `coordinator must repair the ${seat} routing or reroute the ticket`,
      });
    }
  }
  return out;
}

/** Complete ready work an available worker can draw. This is the independent
 * side of the wake comparison: a missed incremental edge cannot hide a ticket
 * that remains in Work's current ready backlog. A launch/claim removes the
 * ticket from that backlog, which is the authoritative progress signal. */
export function eligibleSeatBacklog(
  g: GlobalConfig, loops: LoopConfig[], live: (name: string) => string | null,
  bound: (name: string) => boolean = () => false,
): { ticket: string; seat: string; reason: string; action: string }[] {
  const observations = new Map<string, { ticket: string; seat: string; workers: string[] }>();
  for (const loop of loops) {
    if (live(loop.name) !== null) continue;
    // A worker carrying another launch is not free to draw: its seat's next
    // ticket is queued behind it, not stalled, and the wake path is healthy
    // (H-2905). A free sibling still makes the same ticket a stall.
    if (bound(loop.name)) continue;
    for (const ticket of readyTicketIds(g, loop)) {
      const key = `${seatName(loop)}:${ticket}`;
      const observation = observations.get(key) ?? { ticket, seat: seatName(loop), workers: [] };
      observation.workers.push(loop.name);
      observations.set(key, observation);
    }
  }
  return [...observations.values()].map(({ ticket, seat, workers }) => ({
    ticket,
    seat,
    reason: `${ticket} remains in the complete ready backlog while ${workers.join(', ')} ${workers.length === 1 ? 'is' : 'are'} eligible`,
    action: `${seat} must launch the ticket or its coordinator must repair the wake path`,
  }));
}

export function investigatorFor(g: GlobalConfig, stopped: LoopConfig): LoopConfig | null {
  for (const loop of Object.values(loadRoster().loops)) {
    if (seatName(loop) === seatName(stopped) || processObservation(loop.name).state !== 'alive') continue;
    if (!drawsScope(loop, g.escalation_workstream)) continue;
    if ((['BLOCKED', 'STOP', 'HOLD', 'PARKED'] as const).some((s) => sHas(loop.name, s))) continue;
    return loop;
  }
  return null;
}

interface EscalationState {
  id: string;
  title: string;
  status: string;
  last_answer: { resolution: string; chosen_option?: string } | null;
  evidence?: { kind: string; ref: string }[];
}

export function agentFalseAlarmDisposition(g: GlobalConfig, ticketId: string, reason: string): number {
  const ticket = run(g, ['get', ticketId]) as EscalationState;
  if (!['open', 'in_progress'].includes(ticket.status)) return 0;
  return (ticket.evidence ?? []).filter(
    (e) => e.kind === 'other' && e.ref === `rev:false_alarm:${encodeURIComponent(reason)}`,
  ).length;
}

/** An answered resume is process-control input, not work for the halted seat.
 *  `resolution: resume` only reopens the ticket: investigate and hold use the
 *  same lifecycle transition. The recorded choice is the authority to clear
 *  BLOCKED. Dashboard ratification records the recommendation text, so accept
 *  either the option label or that label followed by its rationale. */
export function answeredResumeEscalation(g: GlobalConfig, l: LoopConfig): string | null {
  // A failed legacy restart consumes that authorization. Its next retry
  // belongs to the restore owner, not to the same answer on every poll.
  if (sGet(l.name, 'BLOCKED')?.startsWith('automatic resume failed:')) return null;
  const id = openEscalation(g, l);
  if (!id) return null;
  const ticket = run(g, ['get', id]) as EscalationState;
  const choice = ticket.last_answer?.chosen_option?.trim().toLowerCase();
  return ticket.title === escalationTitle(l) && ticket.status === 'open' && ticket.last_answer?.resolution === 'resume' &&
    !!choice && /^(resume|yes)\b/.test(choice) ? id : null;
}

/** Closes the escalation once the resumed loop has stayed up. Returns false
 *  when someone already closed it — an agent reading the answer can beat the
 *  min-uptime check, and Helmo refuses every write to a terminal ticket, so
 *  retrying would fail every poll forever (H-2164). */
export function completeAnsweredResume(g: GlobalConfig, ticketId: string, runningPath: string, agent = false): boolean {
  const status = ticketStatus(g, ticketId);
  if (status === 'done' || status === 'cancelled') return false;
  run(g, [
    'update', '--ticket', ticketId,
    '--note', agent
      ? 'Rev applied the peer investigator disposition; the supervisor restarted the loop and confirmed it stayed running.'
      : 'Rev applied the principal’s answer to resume; the supervisor restarted the loop and confirmed it stayed running.',
    '--status', 'done', '--confidence', 'routine',
    // Closing ordinary work states what it produced (R-44). Rev's own words,
    // not a template: what this close actually achieved is that a loop which
    // had downed tools is turning again, and that is what the principal reads
    // in the day's results.
    '--completion-category', 'operations',
    '--completion-summary', agent
      ? 'The blocked loop is running again: Rev applied the peer investigator disposition, restarted the worker, and confirmed it stayed up past the minimum uptime.'
      : 'The blocked loop is running again: Rev applied the resume answer, restarted the worker, and confirmed it stayed up past the minimum uptime.',
    '--evidence-kind', 'file', '--evidence-ref', runningPath,
  ], revActor());
  return true;
}

export function failAnsweredResume(g: GlobalConfig, l: LoopConfig, ticketId: string, detail: string): void {
  run(g, [
    'update', '--ticket', ticketId,
    '--note', `Rev applied the earlier resume answer once to '${l.name}', but the worker did not stay up: ${detail}. Inspect the new failure before another restart.`,
  ], revActor());
}

function restoreTitle(l: LoopConfig): string {
  return `Restore halted worker '${l.name}'`;
}

function escalationTitle(l: LoopConfig): string {
  return `Loop '${l.name}' is blocked: needs a decision`;
}

/** The landing note for a redeploy the crew decided on its own (H-1046). The
 *  evidence is the supervisor's events.log, because that file is where the
 *  drain and the fleet-start that answered it both live. */
export function redeployLanded(
  g: GlobalConfig, ticketId: string, r: { by: string; reason: string }, pid: number, eventsPath: string,
  actor?: Record<string, unknown>,
): void {
  run(g, [
    'update', '--ticket', ticketId,
    '--note',
    `Rev redeployed the fleet to activate this work: the supervisor drained, the service manager started it again on the new code, and it is running as pid ${pid}. Asked for by ${r.by} — ${r.reason}.`,
    '--evidence-kind', 'file', '--evidence-ref', eventsPath,
  ], actor ?? revActor());
}

/** A redeploy that never came back is a total outage, and the loops that would
 *  have noticed are exactly what is missing. Always a FRESH ticket: the
 *  requesting one may be closed, and returning a live one would release a claim
 *  its holder still has work in. */
export function redeployFailed(g: GlobalConfig, r: { by: string; reason: string; ticket?: string }, detail: string): void {
  const created = run(g, [
    'create',
    '--title', 'The fleet drained to redeploy and no supervisor came back',
    '--body',
    `Rev drained the fleet to activate a fix, and no supervisor returned: ${detail}.\n\n` +
      `Asked for by ${r.by}${r.ticket ? ` while working ${r.ticket}` : ''} — ${r.reason}.\n\n` +
      `Nothing is drawing work until a supervisor is running. Check: ${runCommand} status, then the supervisor's events.log ` +
      `and the service log; start the machine with '${runCommand} service start' (or '${runCommand} run').`,
    '--workstream', g.escalation_workstream,
    '--type', 'ops',
    '--priority', '0',
  ], revActor()) as { id: string };
  run(g, [
    'return', '--ticket', created.id,
    '--situation', `The fleet drained to redeploy${r.ticket ? ` for ${r.ticket}` : ''} and no supervisor came back: ${detail}. Every loop is down.`,
    '--question', 'Start the machine by hand, or is the new build broken?',
    '--recommendation', `start it — '${runCommand} service start' brings the supervisor back; if it exits again, the build that was deployed is the suspect`,
    '--why-not-act', 'The unattended recovery window ended without a running supervisor, so I escalated startup to the operator.',
    '--if-unanswered', 'No loop draws any work until a supervisor is running.',
  ], revActor());
}

function configuredRestoreLead(g: GlobalConfig, stopped: LoopConfig): LoopConfig | undefined {
  if (!g.lead_seat || g.lead_seat === seatName(stopped)) return undefined;
  return Object.values(loadRoster().loops).find((worker) => seatName(worker) === g.lead_seat);
}

function restoreWorkstream(g: GlobalConfig, lead?: LoopConfig): string {
  return lead && lead.workstream !== '*' ? lead.workstream : g.escalation_workstream;
}

// The lead owns diagnosis and recovery, not just notification. A provider
// exit code establishes no exclusive human capability. If the lead itself
// halted, use an independent peer; never reserve work to the halted seat.
export function escalateBlocked(g: GlobalConfig, l: LoopConfig, reason: string, stateDir: string, kind?: 'anomaly' | 'capacity' | 'burn', forTicket?: string | null, workspaceFailure = false): string {
  const lead = configuredRestoreLead(g, l);
  const owner = lead ?? investigatorFor(g, l);
  const scope = (run(g, ['delivery-scope'], revActor(), true) as { delivery_scope: { projects: string[] } | null }).delivery_scope;
  const source = forTicket ? (run(g, ['get', forTicket], revActor(), true) as { project: string | null }).project : null;
  const project = lead?.project ?? (source && (!scope || scope.projects.includes(source)) ? source : scope?.projects[0] ?? source);
  const recovery = kind
    ? `Inspect the trace. If the safety stop was a false alarm, record evidence kind 'other' with this exact ref and leave the ticket in progress while Runtime verifies one restart. Do not manually clear the safety stop:\nrev:false_alarm:${encodeURIComponent(reason)}`
    : (workspaceFailure ? 'Verify the retained workspace reservation has no writers before attempting recovery. ' : '') +
      `After correcting the cause, use \`${runCommand} resume ${l.name} --worker --restore\` only if no independent STOP or HOLD is present. Verify the worker stays up and can draw work before closing.`;
  const { id } = run(g, [
    'create', '--title', restoreTitle(l),
    '--body', `Runtime halted worker '${l.name}' (${scopeLabel(l)}). Cause: ${reason}.\n\nInspect ${stateDir}/events.log and the local session trace. ${recovery}\n\n` +
      (owner ? `${seatName(owner)} owns the restore. ` : 'No independent restore seat is available. The next eligible coordinator owns routing and restoring this worker. ') +
      'Keep this work in the team while it can act. If diagnosis identifies a concrete action or decision only the principal can supply, name that input and why, and request it on this ticket with resume_to_owner enabled. Own the next step on every response, including investigating further or keeping the worker down deliberately.',
    '--workstream', restoreWorkstream(g, lead), '--type', 'ops', '--priority', '0',
    ...(owner ? ['--assignee', seatName(owner)] : []),
    ...(lead?.lane ? ['--lane', lead.lane] : []),
    ...(project ? ['--project', project] : []),
    ...(forTicket ? ['--dep', forTicket, '--dep-type', 'parent'] : []),
  ], revActor()) as { id: string };
  return id;
}

export function recordRelapse(g: GlobalConfig, l: LoopConfig, ticketId: string, reason: string): void {
  run(g, ['update', '--ticket', ticketId,
    '--note', `Rev kept loop '${l.name}' blocked after it tripped again: ${reason}. The earlier false-alarm disposition authorized one restart only; a fresh matching disposition from the assigned investigator is required before another attempt.`,
  ], revActor());
}

export function recordAgentResumeFailure(g: GlobalConfig, l: LoopConfig, ticketId: string, reason: string, detail: string): void {
  run(g, ['update', '--ticket', ticketId,
    '--note', `Rev kept loop '${l.name}' blocked with its peer investigator after the authorized restart failed before becoming healthy: ${detail}. New cause: ${reason}. A fresh matching false-alarm disposition is required before another attempt.`,
  ], revActor());
}

const silentDeclineTitle = (l: LoopConfig) => `Loop '${l.name}' silently declined ready work three times`;

/** Repeated unchanged work is a team routing problem, not a question for the principal.
 *  Rev records one coordination ticket per loop in the escalation workstream,
 *  where the coordinating seat draws it, and notes the routing on each source
 *  ticket. It never returns, marks needs_human or
 *  alerts the principal here: a loop declining a ticket establishes nothing a
 *  human alone can supply. Only the coordinator's inspection may find a
 *  genuinely reserved decision, and it asks through the ordinary tools then.
 *  Containment is Rev's own: routed tickets stop buying resync passes
 *  (`routedDeclines`), so the queue stays honest without a false marker. */
export function escalateSilentDeclines(g: GlobalConfig, l: LoopConfig, ids: string[]): string {
  let standing: string | null = null;
  for (const status of ['awaiting_human', 'open', 'in_progress']) {
    const rows = run(g, ['list', '--workstream', g.escalation_workstream, '--status', status, '--limit', '100']) as { tickets: { id: string; title: string }[] };
    standing = rows.tickets.find((t) => t.title === silentDeclineTitle(l))?.id ?? null;
    if (standing) break;
  }
  const brief = `Classify each blocker, preserve any real dependency or hold, and route each ticket to an executable team owner: link the real prerequisite and its owner, hand it to the seat that can act, set a start date tied to a real event, or cancel it with reason. Do not create a question for the principal unless that inspection establishes a decision or act reserved to the principal that is not already decided.`;
  if (!standing) {
    standing = (run(g, ['create', '--title', silentDeclineTitle(l), '--body', `Rev observed three consecutive passes in which loop '${l.name}' left these ready tickets unchanged: ${ids.join(', ')}. ${brief} The seat continues running and Rev no longer spends idle resync passes on these tickets until they change.`, '--workstream', g.escalation_workstream, '--type', 'ops', '--priority', '1'], revActor()) as { id: string }).id;
  } else {
    run(g, ['update', '--ticket', standing, '--note', `Loop '${l.name}' has now also left ${ids.join(', ')} ready and unchanged for three consecutive passes; route these the same way.`], revActor());
  }
  for (const id of ids) run(g, ['update', '--ticket', id, '--note', `Rev routed disposition of this unchanged ticket through team coordination after three passes by loop '${l.name}'; coordination ${standing}. No dependency on the principal was inferred.`], revActor());
  return standing;
}

/** Read-only Work eligibility for the exact pre-fix checkpoint strand (H-1646). */
export function inspectMissingClaim(g: GlobalConfig, ticket: string, session: string, generation: string, installation: string): unknown {
  return run(g, ['missing-claim-inspect', '--ticket', ticket, '--session', session, '--generation', generation, '--installation', installation], undefined, true);
}
export function reconcileMissingClaim(g: GlobalConfig, ticket: string, record: object, installation: string): unknown {
  return run(g, ['missing-claim-reconcile', '--ticket', ticket, '--record', JSON.stringify(record), '--installation', installation], revActor(), true);
}

/** STOP-obstacle ended-generation repair, through Work's public CLI boundary. */
export function reconcileEndedClaim(g: GlobalConfig, ticket: string, record: object, installation: string): unknown {
  return run(g, ['ended-claim-reconcile', '--ticket', ticket, '--record', JSON.stringify(record), '--installation', installation], revActor(), true);
}
