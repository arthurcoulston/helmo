#!/usr/bin/env node
// The Helmo view: agent-written, human-read (H-2). One file, zero
// dependencies, no build step beyond tsc. The constitutional line, restated
// with the operator in H-90: the page carries NO record data-entry — agents write
// the record — but ANSWERING an awaiting_human question is operator steering,
// and it is the one mutation this page may perform. The answer surface only
// exists when HELMO_OPERATOR names the human (deliberate config); every other
// element remains disclosure toggles and evidence hyperlinks.
import { directionCorrections } from './direction-corrections.js';
import { randomBytes } from 'node:crypto';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { apiJson, isEntrypoint, JSON_HEADERS, uiRequest } from '@helmo/core';
import { actedRequest } from './acted.js';
import { answerRequest } from './answer.js';
import { NOTICE_PAGE_MAX } from './notices.js';
import { seenRequest } from './seen.js';
import { loaded, running } from './build.js';
import { installationLine, requestedInstallation, requireInstallation } from './install.js';
import { history, type HistoryPeriod } from './history.js';
import { actionFingerprint, activityWindowStart, archiveReading, ask, checkInBound, CLOSED_TAIL, recentResults, recordTickets, resultDisplay, teamActivity } from './presentation.js';
import { ContinuationGap, quietAccount } from './quiet.js';
import { DURATION_WINDOW_DAYS, runway, SeatReading } from './runway.js';
import { Store } from './store.js';
import { Ticket } from './types.js';

const install = requireInstallation(process.env, undefined, requestedInstallation(process.argv.slice(2)));
// Take the reading of what this process loaded NOW, before it serves anything:
// a first reading taken at the first request would describe whatever had
// replaced this code by then and call that running (H-2490).
loaded();
const dbPath = install.db;
const port = Number(process.env['HELMO_VIEW_PORT'] ?? 4400);
const host = process.env['HELMO_VIEW_HOST'] ?? '127.0.0.1';
const operator = process.env['HELMO_OPERATOR']?.trim() || null;
// Per-boot nonce the page carries and POST /answer must echo (H-145). NOT a
// wall against local agents — any same-user process can GET the page and read
// it. It turns a forged approval from one innocuous curl into a deliberate
// read-then-impersonate, which is the kind of act the constitution and
// injection defences catch. Friction, not a gate; keep the comment honest.
const answerNonce = randomBytes(16).toString('hex');
const sameOrigin = new Set<string>();
const store = new Store(dbPath, install);

/** True while the ticket's own date gate is still shut (H-732). */
function gated(t: Ticket, now: string): boolean {
  return !!t.not_before && t.not_before > now;
}

/** The run an open ticket is waiting on, from its `cloud-run:<id>` label.
 *  A worker that dispatched the ticket's work to a session running elsewhere
 *  (a cloud or other external runner) puts its claim down so the seat is not
 *  held, and labels the ticket so the wait reads as live work rather than
 *  backlog. The label comes off when the run is collected (H-2196). */
function cloudRun(t: Pick<Ticket, 'labels'>): string | null {
  const label = (t.labels ?? []).find((l) => /^cloud-run:\S+$/.test(l));
  return label ? label.slice('cloud-run:'.length) : null;
}

/** True while a deliberate capacity hold still forbids starting this work
 *  (H-2321). The store's queue and claim path read a hold exactly this way:
 *  only a bounded release that has not expired lifts it. Reading it any other
 *  way here put held work under Ready, and the operator read the gap between
 *  page and queue as a fleet ignoring its backlog. */
function held(t: Ticket, now: string): boolean {
  const hold = t.capacity_hold;
  if (!hold) return false;
  return !hold.release || hold.release.until <= now;
}

/** True while something stands in front of this work right now — a prerequisite
 *  that has not finished, a date that has not arrived, a hold that has not
 *  lifted. The operator reads this backlog to choose what he can usefully do
 *  now, so the current impediment is the primary status and anything the work
 *  needs from him AFTER it clears is secondary (H-202). Before that, a ticket
 *  blocked on another ticket still sat in "Awaiting you" on the strength of a
 *  sitting it could not reach, and he could not tell it from work he could
 *  actually pick up. */
function independentlyBlocked(t: Ticket, now: string): boolean {
  return store.isBlocked(t.id) || hasObstacle(t, now);
}

// Presentation only: prerequisite waits remain part of Ready, while actual
// obstacles and legacy holds keep their own Blocked section.
function hasObstacle(t: Ticket, now: string): boolean {
  return Boolean(t.obstacle) || held(t, now) || (t.release_handoff?.current === false && !t.needs_human);
}

function impeded(t: Ticket, now: string): boolean {
  return independentlyBlocked(t, now) || gated(t, now);
}

function actionableSitting(t: Ticket): boolean {
  return t.needs_human;
}

/** The awaiting-you family, split by what each row actually holds.
 *
 *  Factored out when the shadcn application started drawing these cards
 *  (H-2936): the split is the part that is easy to get subtly wrong — an
 *  action-pending ticket leaves `question` null on purpose, and a sitting is
 *  open work the operator cannot reach rather than work awaiting him — so one
 *  function feeds both renderings. Two copies would eventually disagree about
 *  which card a ticket is, and the control on the card is what differs. */
function awaitingFamily(all: Ticket[], now: string): { decisions: Ticket[]; actions: Ticket[]; sittings: Ticket[] } {
  const awaiting = all.filter((t) => t.status === 'awaiting_human');
  const live = all.filter((t) => t.status === 'open' && !t.schedule);
  return {
    actions: awaiting.filter((t) => t.action),
    decisions: awaiting.filter((t) => !t.action),
    sittings: live.filter((t) => actionableSitting(t) && !impeded(t, now) && !cloudRun(t)),
  };
}

function blockedBy(t: Ticket): string[] {
  return store
    .getDeps(t.id)
    .outgoing.filter((d) => d.type === 'blocks')
    .map((d) => d.to_id)
    .filter((id) => {
      try {
        const b = store.getTicket(id);
        return b.status !== 'done' && b.status !== 'cancelled';
      } catch {
        return false;
      }
    });
}

export function workHealth() {
  return { installation: store.installationIdentity(), store: dbPath };
}

export function issuesSnapshot() {
  return { ...store.issuesSnapshot(), source_revision: running().commit };
}

export function incidentsSnapshot() {
  // One instant for the whole document: the records and the notices derived
  // from the same events must not be read a microsecond apart and then
  // disagree about whether the latest one exists.
  const asOf = new Date().toISOString();
  return { ...store.incidentsSnapshot(asOf), notices: store.incidentNotices(asOf), source_revision: running().commit };
}

/** Overview's incident notices: identification, every material change and
 *  verified resolution, for the incidents that are still open plus the past
 *  day's (H-3216).
 *
 *  This is the human-attention surface for an incident. It reaches the
 *  dashboard without touching the ticket: marking a live incident
 *  `needs_human` would withhold it from every agent ready queue, which is the
 *  opposite of what a running incident needs. Nothing here is awaiting him —
 *  when a response IS needed, the incident's owner files a request and it
 *  appears under Awaiting you like any other. */
export function incidentNoticesSnapshot() {
  return { ...store.incidentNotices(), source_revision: running().commit };
}

export function incidentSnapshot(ticketId: string) {
  const record = store.incident(ticketId);
  return record ? { as_of: new Date().toISOString(), source_revision: running().commit, coverage: { state: 'available', source: 'work:event-log' }, record } : null;
}

export function historySnapshot(period: HistoryPeriod, actor?: string) {
  const asOf = new Date().toISOString();
  const input = store.historyInput(asOf);
  const actors = [...new Set([
    ...input.tokens, ...input.acceptance_failures, ...input.test_results, ...input.incidents,
  ].map((event) => event.actor).filter((value): value is string => Boolean(value)))].sort();
  return { as_of: asOf, period, actor: actor ?? null, actors, buckets: history(input, period, asOf, actor), source_revision: running().commit };
}

/** The awaiting-you family as JSON, for the application that draws these
 *  cards (H-2936).
 *
 *  The fields a reader could compute for itself are left to it; the three the
 *  browser must NOT compute are here:
 *
 *  - The FINGERPRINT. It is the consent token the write routes check inside
 *    their transaction (H-1053), and its canonical form lives in exactly one
 *    place. A browser that rebuilt it would be a second implementation of a
 *    security boundary, drifting silently until a stale question answered as
 *    a fresh one.
 *  - The LETTERS. the operator says "b" in a meeting and whoever relays it may be
 *    reading the phone queue rather than this page (H-939), so one function
 *    letters every surface.
 *  - WHICH KIND of card a row is, from `awaitingFamily`.
 *
 *  `token` is the per-boot answer nonce (H-145). Carrying it in this document
 *  rather than in the page is what the standard upstream application needs —
 *  its document is a built file with nothing of ours injected into it — and it
 *  costs the gate nothing: this server sends no access-control headers, so a
 *  cross-origin page can post the request but can never read the reply, and
 *  the nonce stays unreadable to exactly the callers it was keeping out. */
function awaitingDocument(complete: Ticket[], now: string) {
  const all = recordTickets(complete);
  const { decisions, actions, sittings } = awaitingFamily(all, now);
  const common = (t: Ticket) => ({
    id: t.id,
    title: t.title,
    workstream: t.workstream,
    project: t.project ?? null,
    priority: t.priority,
    blast_radius: t.blast_radius ?? null,
    updated_at: t.updated_at,
  });
  return {
    // Null says answering is off, which is the difference between a card with
    // controls and a card to read. The name is what the page says it answers
    // as, so a reader can see whose decision it is about to record.
    operator,
    token: answerNonce,
    decisions: decisions.map((t) => {
      const a = t.question ? ask(t.question) : null;
      // Awaiting with neither a decision nor an action: nothing legal writes
      // it, an imported row can carry it, and the page it is drawn nowhere on
      // is the one failure the operator cannot recover from (see
      // `unreadableCard`). Said out loud here too.
      if (!a) return { ...common(t), unreadable: true as const };
      return {
        ...common(t),
        fingerprint: a.fingerprint,
        question: a.question,
        recommendation: a.recommendation,
        ...(a.why_not_act ? { why_not_act: a.why_not_act } : {}),
        situation: a.situation,
        ...(a.options ? { options: a.options } : {}),
        ...(a.if_unanswered ? { if_unanswered: a.if_unanswered } : {}),
      };
    }),
    actions: actions.map((t) => {
      const r = t.action!;
      return {
        ...common(t),
        fingerprint: actionFingerprint(r),
        action: r.action,
        why_human: r.why_human,
        situation: r.situation,
        ...(r.if_unanswered ? { if_unanswered: r.if_unanswered } : {}),
      };
    }),
    // No fingerprint and no token use: a sitting carries no control, because
    // the response to a sitting happens in the sitting and a button here would
    // be a way to report one without having had it.
    sittings: sittings.map((t) => {
      const release = t.release_handoff?.current ? t.release_handoff : null;
      return {
        ...common(t),
        release: Boolean(release),
        sitting: release?.decision ?? t.sitting ?? null,
        sitting_with: release?.sitting_with ?? t.sitting_with ?? null,
        ...(release ? { why_human: release.why_human } : {}),
        waits_on: blockedBy(t),
      };
    }),
  };
}

/** What got done in the past 24 hours, windowed HERE so that every reader of
 *  this document — the Work page, the Overview card, a script — sees the same
 *  rolling window. `as_of` is taken once per read and travels with the rows,
 *  so a stale document labels the window it actually describes instead of
 *  being redrawn against the browser's clock (contract §1). */
function resultsDocument(complete: Ticket[]) {
  return recentResults(complete, new Date().toISOString(), (id) => {
    const acceptance = store.productAcceptance(id);
    return { state: acceptance.state, reason: acceptance.reason };
  });
}

/** The same window, for a reader that wants only this. Overview used to build
 *  a whole Work document — every drawn row, the awaiting family, hygiene — and
 *  keep one field of it (H-3512 M1). */
export function resultsSnapshot(tickets: Ticket[] = workTickets()) {
  return resultsDocument(tickets);
}

/** Overview's activity reading: tokens, completions and requests for the operator
 *  over the past day and the past week (R-44 H-3090).
 *
 *  Both the instant and the ZONE are the server's. `as_of` is fixed once, as
 *  every reading on this page is, so the day view and the week view agree about
 *  the hour they share. The zone is this process's own, because "a day" here is
 *  what a clock says and not 86,400,000 ms counted backwards: cutting local
 *  days in the browser would give two readers on two machines different
 *  buckets for the same events, and the labels travel with the instants so a
 *  reader can always see which midnight they are being shown.
 *
 *  Called from `serve.js` for Overview rather than folded into
 *  `workSnapshot`, the same way the forecast is: the Work page does not draw
 *  this, and the whole-record document is already the heaviest thing Helmo
 *  serves. */
export function activitySnapshot() {
  const asOf = new Date().toISOString();
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  return teamActivity(store.activityEvents(activityWindowStart(asOf, timeZone), asOf), asOf, timeZone);
}

/** Overview's forecast: what the team will do next and for roughly how long
 *  (H-3089). The seat readings come from the caller because the runtime record
 *  and this one may not import each other — the join lives in the process that
 *  already holds both, exactly as Team now's does (R-47 C1). `null` seats is an
 *  unreadable roster, not an empty fleet, and `runway` refuses the forecast. */
export function runwaySnapshot(seats: SeatReading[] | null, tickets: Ticket[] = workTickets()) {
  const asOf = new Date().toISOString();
  const since = new Date(Date.parse(asOf) - DURATION_WINDOW_DAYS * 86_400_000).toISOString();
  return runway({
    tickets,
    blockers: store.blockersFor(tickets.filter((t) => !['done', 'cancelled'].includes(t.status)).map((t) => t.id)),
    workstreams: store.listWorkstreamInfo(),
    durations: store.recordedDurations(since),
    seats,
    as_of: asOf,
  });
}

export interface CheckInInput {
  /** Current Runtime seat reading, composed by the unified server. */
  seats: SeatReading[] | null;
  /** Current ship-next projects with no open Work continuation. */
  continuations: ContinuationGap[];
}

/** The reader-chosen check-in projection.
 *
 * Roadmap and Runtime inputs arrive from the unified server, the existing
 * composition root. Work owns every retained read and fixes one `as_of` for
 * all of them, so a hold onset, a completion and an activity event are judged
 * against the same interval. */
export function checkInSnapshot(since: string, input: CheckInInput, tickets: Ticket[] = workTickets()) {
  const asOf = new Date().toISOString();
  const bound = checkInBound(asOf, since);
  if (!bound.ok) throw new Error(bound.refusal);

  const active = tickets.filter((ticket) => !['done', 'cancelled'].includes(ticket.status) && !ticket.schedule);
  const runwayDocument = runway({
    tickets,
    blockers: store.blockersFor(active.map((ticket) => ticket.id)),
    workstreams: store.listWorkstreamInfo(),
    durations: [],
    seats: input.seats,
    as_of: asOf,
  });
  const activity = store.activityEvents(bound.since, asOf);
  const results = recentResults(tickets, asOf, (id) => {
    const acceptance = store.productAcceptance(id);
    return { state: acceptance.state, reason: acceptance.reason };
  }, { since: bound.since });
  const quiet = quietAccount({
    tickets,
    exclusions: runwayDocument.excluded,
    activity,
    continuations: input.continuations,
    onsets: store.causeOnsets(runwayDocument.excluded.map((row) => row.id)),
    since: bound.since,
    as_of: asOf,
  });

  return {
    as_of: asOf,
    since: bound.since,
    source_revision: running().commit,
    results,
    quiet,
    coverage: {
      chosen_instant: {
        state: 'available',
        source: 'reader:request',
        limitation: 'A supplied instant is not a retained record that the reader visited.',
      },
      results: {
        state: 'available',
        source: 'work:current-ticket-state',
        limitation: 'Reopened work is absent until it closes again; later evidence and verdicts do not move a result into this window.',
      },
      activity: {
        state: activity.recording_began_at ? 'available' : 'missing',
        source: 'work:event-log',
        recording_began_at: activity.recording_began_at,
        limitation: 'Only recorded tokens, completions and operator-request paths are included.',
      },
      quiet: {
        state: runwayDocument.unavailable ? 'missing' : 'available',
        source: 'work:event-log+current-runway+roadmap-continuation',
        limitation: runwayDocument.unavailable ?? 'Seat state and finite limits are current-only; no retained seat history can establish lost work.',
      },
      issues_incidents: {
        state: 'partial',
        source: 'work:event-log',
        reason: 'Incident lifecycle events have a supported writer (helmo_record_incident); the separate issue-recording workflow was withdrawn (H-3218), so issue rows are whatever earlier sweeps left behind.',
      },
    },
  };
}

/** Every ticket in the store, for a caller in this process.
 *
 *  The composition root (`cli/bin/serve.js`) needs the full list in four
 *  places — continuation gaps, the roadmap join, seat work on two routes, and
 *  Overview's record count — and used to read it off `workSnapshot().records`,
 *  which is why that array was on the wire at all. 98.4% of the Work document and 99.9% of the Overview document
 *  were a store nothing in the browser drew (H-3512 M1, issue #32). The
 *  accessor is the supported way to ask; the document carries what a reader
 *  reads. */
export function workTickets(): Ticket[] {
  return store.listTickets({ limit: -1 });
}

export function workDirectionCorrections(events: Parameters<typeof directionCorrections>[0]) {
  return directionCorrections(events, store);
}

export function workSnapshot(options: { whole?: boolean; ticket?: string; cursor?: number; tickets?: Ticket[] } = {}) {
  // Materialize the record once per response. Reuse the caller's list if available.
  const now = new Date().toISOString();
  const complete = options.tickets ?? workTickets();
  const selected = recordTickets(complete, options.whole, { cursor: options.cursor });
  const pinned = options.ticket && complete.find((t) => t.id === options.ticket);
  if (pinned && !selected.some((t) => t.id === pinned.id)) selected.push(pinned);
  const progress = store.latestProgress(selected.filter((t) => !['done', 'cancelled'].includes(t.status)).map((t) => t.id));
  const group = (t: Ticket) => {
    if (t.status === 'awaiting_human') return 'awaiting';
    if (t.status === 'in_progress') return 'motion';
    if (t.status !== 'open') return t.status;
    if (t.schedule) return 'standing';
    // Released while its run goes on elsewhere, the ticket stays open and
    // usually gated, so the gate opening is what wakes a worker to collect.
    // It is still work in motion, so it is drawn there, not as backlog (H-2196).
    if (cloudRun(t)) return 'motion';
    if (hasObstacle(t, now) || (actionableSitting(t) && store.isBlocked(t.id))) return 'blocked';
    if (gated(t, now)) return 'scheduled';
    if (actionableSitting(t)) return 'awaiting';
    return 'ready';
  };
  const scheduled = selected.filter((t) => group(t) === 'scheduled')
    .sort((a, b) => a.not_before!.localeCompare(b.not_before!) || a.id.localeCompare(b.id));
  let nextScheduled = 0;
  const ordered = selected.map((t) => group(t) === 'scheduled' ? scheduled[nextScheduled++]! : t);
  return {
    installation: store.installationIdentity(),
    running: running(),
    awaiting: awaitingDocument(complete, now),
    // Beside `awaiting`, never inside it: nothing here waits on him (R-71).
    notices: store.operatorNotices({ limit: NOTICE_PAGE_MAX }),
    results: resultsDocument(complete),
    record: {
      whole: Boolean(options.whole),
      closed_tail: CLOSED_TAIL,
      total: complete.length,
      // Only on the archive read: the default record's bound is `closed_tail`,
      // and a null here says "this is not a paged document" rather than
      // leaving a reader to compare two fields to find out.
      archive: options.whole ? archiveReading(complete, { cursor: options.cursor }) : null,
      hygiene: store.hygiene(),
      rows: ordered.map((t) => {
        const acceptance = store.productAcceptance(t.id);
        return { ...t, usage_disclosure: store.usageDisclosure(t.id), display: {
          prerequisites: store.getDeps(t.id).outgoing.filter((dep) => dep.type === 'blocks' || dep.type === 'depends_on').map((dep) => {
            try { return { id: dep.to_id, status: store.getTicket(dep.to_id).status }; }
            catch { return { id: dep.to_id, status: null }; }
          }),
          group: group(t), cloud_run: t.status === 'open' && !t.schedule ? cloudRun(t) : null, waits_on: blockedBy(t), gated: gated(t, now), held: held(t, now),
          acceptance: { state: acceptance.state, reason: acceptance.reason },
          result: resultDisplay(t.evidence),
          progress: progress.get(t.id) ?? null,
          chain: ['done', 'cancelled'].includes(t.status) ? store.agentChain(t.id) : [],
        } };
      }),
    },
  };
}

/** The archive's offset, read from the query. A cursor that is not a
 *  non-negative integer reads as the first page rather than refusing: this is
 *  a navigation parameter on a read, and a reader who hand-edits it gets the
 *  archive's beginning, not an error page. */
export function archiveCursor(params: URLSearchParams): number {
  const raw = Number(params.get('cursor'));
  return Number.isSafeInteger(raw) && raw > 0 ? raw : 0;
}

export function workRequest(req: IncomingMessage, res: ServerResponse) {
  const apiUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  if (req.method === 'GET' && apiUrl.pathname === '/api/v1/functions') {
    const initiative = apiUrl.searchParams.get('initiative');
    const ticket = apiUrl.searchParams.get('ticket');
    const ids = store.listFunctions({ initiative: initiative ?? undefined, ticket: ticket ?? undefined });
    const functions = initiative !== null || ticket !== null ? ids : ids.map(({ id }) => store.readFunction(id));
    res.writeHead(200, JSON_HEADERS);
    res.end(apiJson('functions', { functions }));
    return;
  }
  if (apiUrl.pathname === '/api/v1/work') {
    res.writeHead(200, JSON_HEADERS);
    res.end(apiJson('work', workSnapshot({
      whole: apiUrl.searchParams.get('whole') === '1',
      ticket: apiUrl.searchParams.get('ticket') ?? undefined,
      cursor: archiveCursor(apiUrl.searchParams),
    })));
    return;
  }
  const detail = /^\/api\/v1\/work\/tickets\/(H-\d+)$/.exec(apiUrl.pathname);
  if (detail && req.method === 'GET') {
    try {
      const id = detail[1]!;
      // The same bounded newest-first page and the same bounded state the
      // agent surfaces read. The dashboard is not exempt from either: a 12 MB
      // event log or a 236 KB body is a worse experience in a browser than in
      // a tool response, and two different answers to "what is this ticket"
      // is the defect R-58 exists to close (H-3897).
      const bodyCursor = apiUrl.searchParams.get('body_cursor');
      // `deps` stays the sibling it has always been and outside the state
      // budget: one ticket's links are a handful of rows and do not grow the
      // way a body or an evidence array does, and duplicating them inside the
      // state to budget them would cost more bytes than it saved.
      const read = store.getTicketReading(id, {}, {
        body_cursor: bodyCursor === null ? undefined : Number(bodyCursor),
        cursor: archiveCursor(apiUrl.searchParams),
      });
      res.writeHead(200, JSON_HEADERS);
      res.end(apiJson('work', {
        ticket: read.state, state_reading: read.reading,
        deps: store.getDeps(id), events: read.events, history_reading: read.history,
      }));
    } catch {
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'Ticket not found' }));
    }
    return;
  }
  // Three write routes now, and they stay three. A decision is answered; an
  // action is reported done; a notice is marked seen (R-71). Collapsing them
  // into one endpoint that branches on its payload would put the free-text
  // capability Ward removed (H-1053) back within reach of whichever branch was
  // written less carefully.
  if (req.method === 'POST' && (req.url === '/answer' || req.url === '/acted' || req.url === '/seen')) {
    const route = req.url === '/acted' ? actedRequest : req.url === '/seen' ? seenRequest : answerRequest;
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const out = route(req.headers, body, { operator, nonce: answerNonce, sameOrigin, store });
      res.writeHead(out.code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.body));
    });
    return;
  }
  if (uiRequest(req, res, { areas: ['work', 'functions'], defaultArea: 'work' })) return;
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('Unknown Work route.');
}

export function workListening(boundPort: number) {
  sameOrigin.add(`http://127.0.0.1:${boundPort}`);
  sameOrigin.add(`http://localhost:${boundPort}`);
}

if (isEntrypoint(import.meta.url)) {
const server = createServer(workRequest);
server.listen(port, host, () => {
  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;
  sameOrigin.add(`http://127.0.0.1:${boundPort}`);
  sameOrigin.add(`http://localhost:${boundPort}`);
  process.send?.({ type: 'helmo-view-ready', port: boundPort });
  console.log(`Helmo view: http://localhost:${boundPort} — ${installationLine(install, store.installationIdentity())}${operator ? ` — answers enabled for ${operator}` : ' (read-only; set HELMO_OPERATOR to answer)'}`);
});
}
