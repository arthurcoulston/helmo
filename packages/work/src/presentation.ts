import { createHash } from 'node:crypto';
import { AVATAR_MARKS } from './estate-avatars.generated.js';
import { ActionRequest, ActivityEvents, ActorKind, CompletionCategory, Evidence, HelmoEvent, HumanRequest, Question, Ticket } from './types.js';

const MARKS = new Set<string>(AVATAR_MARKS);

export function markFor(name: string, kind: ActorKind | undefined): string | null {
  if (MARKS.has(name)) return name;
  return kind === 'human' && MARKS.has('person') ? 'person' : null;
}

export const CLOSED_TAIL = 20;

const TERMINAL = new Set(['done', 'cancelled']);

export const letterFor = (i: number): string => String.fromCharCode(97 + i);

/** Bind a dashboard ratification to the exact question that was drawn. */
export function questionFingerprint(q: Question): string {
  const canonical = JSON.stringify([
    q.situation,
    q.question,
    q.recommendation,
    q.if_unanswered ?? '',
    (q.options ?? []).map((o) => [o.label, o.consequence]),
  ]);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

/** The same binding for an action request. Kept separate from
 *  `questionFingerprint` rather than generalised into it, because that
 *  function's output IS the consent token on every card currently drawn
 *  (H-1053) and a shared canonical form would change it for decisions. */
export function actionFingerprint(a: ActionRequest): string {
  const canonical = JSON.stringify(['action', a.situation, a.action, a.why_human, a.if_unanswered ?? '']);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

/** The fingerprint of whichever kind of request is pending. A decision's is
 *  byte-identical to what `questionFingerprint` has always returned. */
export function requestFingerprint(r: HumanRequest): string {
  return r.kind === 'action' ? actionFingerprint(r) : questionFingerprint(r);
}

export interface PresentedAsk {
  fingerprint: string;
  situation: string;
  question: string;
  recommendation: string;
  options?: { letter: string; label: string; consequence: string }[];
  if_unanswered?: string;
}

export function ask(q: Question): PresentedAsk {
  return {
    fingerprint: questionFingerprint(q),
    situation: q.situation,
    question: q.question,
    recommendation: q.recommendation,
    ...(q.options?.length
      ? { options: q.options.map((o, i) => ({ letter: letterFor(i), label: o.label, consequence: o.consequence })) }
      : {}),
    ...(q.if_unanswered ? { if_unanswered: q.if_unanswered } : {}),
  };
}

const when = (t: Ticket) => t.closed_at ?? t.updated_at;
const seq = (t: Ticket) => Number.parseInt(t.id.replace(/^\D+/, ''), 10) || 0;

/** One page of closed history, newest first. The archive used to be the whole
 *  terminal record in one response — 3,513 tickets and 17.5 MB of rows on the
 *  store that found it — which is a document that grows without limit as the
 *  installation ages (H-3512 M1, issue #32). Paged with the store's own
 *  limit/cursor shape rather than a dated window, because `ListFilter` already
 *  pages that way and one mechanism is easier to reason about than two.
 *
 *  Offset paging can skip or repeat a row if work closes mid-walk. That is the
 *  same trade the ticket-list tool already accepts, and the alternative — a
 *  keyset cursor on (`closed_at`, id) — buys exactness nobody reading the
 *  archive has asked for. */
export const ARCHIVE_PAGE = 200;

export interface ArchivePage {
  cursor?: number;
  limit?: number;
}

const closedNewestFirst = (all: Ticket[]): Ticket[] =>
  all.filter((t) => TERMINAL.has(t.status)).sort((a, b) => when(b).localeCompare(when(a)) || seq(b) - seq(a));

/** The bounded default record for the application; `whole` is the explicit
 *  escape hatch for terminal history, itself bounded to one `ARCHIVE_PAGE`. */
export function recordTickets(all: Ticket[], whole = false, archive: ArchivePage = {}): Ticket[] {
  const live = all.filter((t) => !TERMINAL.has(t.status));
  const closed = closedNewestFirst(all);
  if (!whole) return [...live, ...closed.slice(0, CLOSED_TAIL)];
  const cursor = Math.max(0, archive.cursor ?? 0);
  const limit = Math.max(1, archive.limit ?? ARCHIVE_PAGE);
  return [...live, ...closed.slice(cursor, cursor + limit)];
}

/** Where that page sat and whether another follows, so a reader can walk the
 *  archive to its end without guessing. `next_cursor` is null at the end:
 *  absence says "no more", which a reader must not have to infer from a page
 *  that came back short. */
export function archiveReading(all: Ticket[], archive: ArchivePage = {}) {
  const closed_total = all.filter((t) => TERMINAL.has(t.status)).length;
  const cursor = Math.max(0, archive.cursor ?? 0);
  const limit = Math.max(1, archive.limit ?? ARCHIVE_PAGE);
  const returned = Math.max(0, Math.min(limit, closed_total - cursor));
  return { cursor, limit, returned, closed_total, next_cursor: cursor + returned < closed_total ? cursor + returned : null };
}

// ---------- one page of a ticket's event log (R-58 / H-3897) ----------

/* The event log was served whole, oldest first, with no limit — and on the
 * record that found it that is a document with no ceiling. Measured in
 * ~/.helmo on 2026-11-03: 31,870 events; H-3582 alone holds 132 of them
 * totalling 12,020,662 bytes, and one single `updated` event is 476,798
 * bytes. A `history` read of that ticket is two orders of magnitude past
 * anything a tool response carries.
 *
 * Two separate defects, both fixed here:
 *
 * 1. ORDER. Oldest first means a reader that truncates keeps the oldest
 *    events and loses the current ones — the opposite of what a reader
 *    resuming work needs. Pages run newest first.
 *
 * 2. SIZE. A count limit does not bound bytes, because one event can be
 *    larger than any page budget: p50 is 511 bytes, p95 9,201, p99 40,637,
 *    max 476,971. So a page is bounded by BOTH a count and a byte budget,
 *    and anything too large for the budget is elided to a marker naming its
 *    size, its digest and the command that prints it — never silently cut,
 *    and never able to stall the walk.
 *
 * The weight is not always in one big string, and a first pass that only
 * capped strings was measured letting a 63,518-byte event through: its
 * `diffs.evidence` was 61,068 bytes of items each individually small. So
 * there are two passes, and the second one is the one that holds the budget:
 * the standing per-string cap, then — only if the event is still over on its
 * own — the largest remaining subtree, whatever shape it is, until it fits.
 */

/** Events per page. Twenty at the measured p50 of 511 bytes is ~10 KB, so
 *  the count governs ordinary history and the byte budget governs the tail. */
export const EVENT_PAGE = 20;

/** Bytes a page of events may serialize to. Half of the 46,695-byte largest
 *  result observed served inline (H-3897), because the rest of a `history`
 *  response is the ticket's own state and that half is bounded separately. */
export const EVENT_PAGE_BYTES = 24_000;

/** Bytes a single string value inside a payload may carry before it is
 *  elided. Above every note the record holds — 20,929 notes, p95 1,075
 *  bytes, longest 8,284 — so this never touches the field a reader came for,
 *  and only the body diffs that made the log unservable.  */
export const EVENT_VALUE_BYTES = 10_000;

/** A value withheld from a page because it did not fit, with everything a
 *  reader needs to decide whether to go and get it, and the exact command
 *  that prints it. `path` is the dotted route to it inside `payload`, and
 *  `items` counts the members of a withheld list or object so a reader can
 *  tell "one long string" from "forty evidence items" without fetching it. */
export interface ElidedValue {
  elided: true;
  path: string;
  bytes: number;
  sha256: string;
  head: string;
  read: string;
  items?: number;
}

/** What a response withheld, as an INDEX rather than a second copy: one line
 *  per value, so a reader sees at a glance what is missing and how much it
 *  weighs. The full marker — digest, opening, and the command that prints the
 *  value — sits in place inside the payload where the field was, which is
 *  where a reader actually meets it.
 *
 *  It was whole markers here at first, and that was measured wrong: on the
 *  heaviest ticket of the record the duplication was 10,712 bytes, 17 copies
 *  of markers already in the same response, and it alone put a `history` read
 *  5,249 bytes OVER the ceiling both halves had been budgeted to fit inside.
 *  A budget that leaves out the reading is not a budget. */
export interface ElidedIndex {
  path: string;
  bytes: number;
  /** Which event, when the index is over a page of them. */
  seq?: number;
}

const indexOf = (elided: ElidedValue[], seq?: number): ElidedIndex[] =>
  elided.map((e) => ({ ...(seq === undefined ? {} : { seq }), path: e.path, bytes: e.bytes }));

const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? 'null');

const isMarker = (node: unknown): node is ElidedValue =>
  !!node && typeof node === 'object' && (node as { elided?: unknown }).elided === true;

/** The text a value is withheld AS, which is what the digest covers and what
 *  the `read` route prints: a string is itself, anything else is its JSON. */
const textOf = (node: unknown): string => (typeof node === 'string' ? node : JSON.stringify(node));

/** How a caller gets a withheld value back, given its path. Passed in rather
 *  than built here: an event's value and a ticket field's value are withheld
 *  under the same contract but fetched by different commands, and a marker
 *  whose `read` line does not actually work is worse than no marker. */
type ReadRoute = (path: string) => string;

function marker(path: string, node: unknown, read: ReadRoute): ElidedValue {
  const text = textOf(node);
  return {
    elided: true,
    path,
    bytes: Buffer.byteLength(text),
    sha256: createHash('sha256').update(text).digest('hex'),
    head: text.slice(0, 400),
    read: read(path),
    ...(typeof node === 'object' && node !== null
      ? { items: Array.isArray(node) ? node.length : Object.keys(node).length }
      : {}),
  };
}

/** Replace a value at a dotted path with its marker, returning a new payload.
 *  Written as a copy rather than a mutation so a served page can never share
 *  structure with what the store holds. */
function replaceAt(payload: Record<string, unknown>, path: string, made: ElidedValue): Record<string, unknown> {
  const walk = (node: unknown, here: string): unknown => {
    if (here === path) return made;
    if (!path.startsWith(here) || isMarker(node)) return node;
    if (Array.isArray(node)) return node.map((item, i) => walk(item, `${here}[${i}]`));
    if (node && typeof node === 'object') {
      return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, walk(v, here ? `${here}.${k}` : k)]));
    }
    return node;
  };
  return walk(payload, '') as Record<string, unknown>;
}

/** Every value inside a payload that could be withheld, with its path and the
 *  bytes withholding it would save. A marker and the inside of a marker are
 *  not candidates: eliding an elision saves nothing. `keep` names top-level
 *  fields that must survive whatever the budget says. */
function candidates(payload: Record<string, unknown>, keep: Set<string> = new Set()): { path: string; node: unknown; bytes: number }[] {
  const found: { path: string; node: unknown; bytes: number }[] = [];
  const walk = (node: unknown, path: string): void => {
    if (isMarker(node) || node === null || typeof node === 'number' || typeof node === 'boolean') return;
    if (path !== '') found.push({ path, node, bytes: bytesOf(node) });
    if (Array.isArray(node)) node.forEach((item, i) => walk(item, `${path}[${i}]`));
    else if (typeof node === 'object') Object.entries(node as Record<string, unknown>).forEach(([k, v]) => walk(v, path ? `${path}.${k}` : k));
  };
  for (const [key, value] of Object.entries(payload)) {
    if (keep.has(key)) continue;
    walk(value, key);
  }
  return found;
}

export interface BoundOptions {
  budget: number;
  cap: number;
  /** How a caller fetches a value this withheld. */
  read: ReadRoute;
  /** Top-level fields never withheld, however large. */
  keep?: Set<string>;
  /** Bytes the enclosing object costs on top of this payload — an event's own
   *  seq, ts, actor and type — so the budget is measured on what is actually
   *  served rather than on the payload alone. */
  sizeOf?: (payload: Record<string, unknown>) => number;
}

/** One object, bounded to `budget` bytes, with everything withheld named and
 *  retrievable. The rule itself, shared by every surface that has a response
 *  size: an event's payload and a ticket's state are bounded by this one
 *  function, so there is one contract for "withheld but retrievable" rather
 *  than two that drift.
 *
 *  Two passes, and they answer different questions. The first is the standing
 *  per-string cap: a 230 KB body diff is withheld whether or not this
 *  particular response had room, so responses stay the size a reader expects.
 *  The second runs only when the object is STILL over budget by itself, and
 *  takes the smallest remaining subtree that is enough — a 61 KB evidence
 *  array of individually small items is invisible to a string cap and is
 *  exactly what got measured through the first version of this.
 *
 *  Keys are never touched, so which fields an `updated` event changed, or
 *  which fields a ticket has, stays as legible as it ever was — only the
 *  content is left behind, and `fits` says whether even that was enough. */
export function boundPayload(
  payload: Record<string, unknown>,
  options: BoundOptions,
): { payload: Record<string, unknown>; elided: ElidedValue[]; fits: boolean } {
  const { budget, cap, read, keep } = options;
  const sizeOf = options.sizeOf ?? bytesOf;
  const raised: ElidedValue[] = [];
  let bounded = payload;

  for (const { path, node } of candidates(bounded, keep)) {
    if (typeof node !== 'string' || Buffer.byteLength(node) <= cap) continue;
    const made = marker(path, node, read);
    bounded = replaceAt(bounded, path, made);
    raised.push(made);
  }

  // A marker costs around 600 bytes of its own, so withholding a value much
  // smaller than that makes the object bigger. Below this there is nothing
  // left worth taking, which is also what stops the loop.
  const WORTH_TAKING = 700;
  while (sizeOf(bounded) > budget) {
    // Smallest value that is ENOUGH, not biggest — ascending, so the first
    // one that brings the object inside the budget is also the deepest, and
    // the reader keeps everything beside it. Withholding the whole `diffs`
    // when its `evidence` alone was the weight loses which fields changed,
    // for nothing.
    const sorted = candidates(bounded, keep).filter((c) => c.bytes >= WORTH_TAKING).sort((a, b) => a.bytes - b.bytes);
    let taken: Record<string, unknown> | null = null;
    let made: ElidedValue | null = null;
    for (const candidate of sorted) {
      made = marker(candidate.path, candidate.node, read);
      const next = replaceAt(bounded, candidate.path, made);
      if (bytesOf(next) >= bytesOf(bounded)) continue; // a path that did not resolve, or a marker costing more than it saved
      taken = next;
      if (sizeOf(next) <= budget) break;
    }
    // Nothing left worth withholding: the weight is the object's own frame,
    // a kept field, or many tiny values. Say so rather than spin.
    if (!taken || !made) break;
    bounded = taken;
    raised.push(made);
  }

  return { payload: bounded, elided: raised, fits: sizeOf(bounded) <= budget };
}

/** One event, bounded to `budget` bytes. The rule is `boundPayload`'s; what
 *  this adds is the event's own frame — seq, ts, actor, event_type — in the
 *  measurement, so an event is bounded by what it costs on the wire rather
 *  than by its payload alone, and the route back to a value it withheld. */
export function boundEvent(
  event: HelmoEvent,
  budget = EVENT_PAGE_BYTES,
  cap = EVENT_VALUE_BYTES,
): { event: HelmoEvent; elided: ElidedValue[]; fits: boolean } {
  const bound = boundPayload(event.payload, {
    budget,
    cap,
    read: (path) => `helmo-cli get --ticket ${event.ticket_id} --event ${event.seq} --field ${path}`,
    sizeOf: (payload) => bytesOf({ ...event, payload }),
  });
  return { event: { ...event, payload: bound.payload }, elided: bound.elided, fits: bound.fits };
}

export interface EventPageRequest {
  cursor?: number;
  limit?: number;
}

export interface EventPageReading {
  order: 'newest_first';
  cursor: number;
  limit: number;
  returned: number;
  events_total: number;
  next_cursor: number | null;
  complete: boolean;
  bytes: number;
  byte_budget: number;
  elided: ElidedIndex[];
  /** Events returned despite not fitting the budget even with everything
   *  elidable withheld. Normally empty; never silent when it is not. */
  over_budget: number[];
}

/** One page of a ticket's history, newest first and bounded in both count and
 *  bytes.
 *
 *  `oldestFirst` is the log as the store holds it, so every existing caller
 *  keeps the order it was written against and this function owns the
 *  reversal.
 *
 *  The budget stops the page BEFORE the event that would breach it, so what
 *  comes back fits. The one event that is admitted regardless is the first of
 *  a page: refusing it would leave a reader unable to advance past it, and a
 *  walk that cannot finish is a worse failure than a page that is honest
 *  about being over. `boundEvent` has taken what it can out of it by then,
 *  and `over_budget` names it if that was not enough. */
export function eventPage(
  oldestFirst: HelmoEvent[],
  request: EventPageRequest = {},
  budget = EVENT_PAGE_BYTES,
): { events: HelmoEvent[]; reading: EventPageReading } {
  const events_total = oldestFirst.length;
  const cursor = Math.max(0, Math.trunc(request.cursor ?? 0));
  const limit = Math.min(EVENT_PAGE, Math.max(1, Math.trunc(request.limit ?? EVENT_PAGE)));
  const newestFirst = [...oldestFirst].reverse();
  const page: HelmoEvent[] = [];
  const elided: ElidedIndex[] = [];
  const over_budget: number[] = [];
  // The array's own brackets and commas are bytes on the wire too. Counting
  // only the events let five pages of the real record out at up to 9 bytes
  // over, which is harmless in itself and a reading that does not match what
  // `JSON.stringify` returns, which is not: `bytes` is asserted against that.
  const framed = (total: number, count: number) => (count === 0 ? 2 : 2 + total + (count - 1));
  let sum = 0;
  for (const raw of newestFirst.slice(cursor, cursor + limit)) {
    // Bounded against the whole budget less its framing, not against what
    // this page has left: an event must read the same wherever in the walk
    // it falls. One that does not fit the remainder is left for the next
    // page, where it gets the room rather than being elided down to nothing.
    const bound = boundEvent(raw, budget - 2);
    const size = bytesOf(bound.event);
    if (page.length > 0 && framed(sum + size, page.length + 1) > budget) break;
    page.push(bound.event);
    elided.push(...indexOf(bound.elided, bound.event.seq));
    if (!bound.fits) over_budget.push(bound.event.seq);
    sum += size;
  }
  const bytes = framed(sum, page.length);
  const next = cursor + page.length;
  return {
    events: page,
    reading: {
      order: 'newest_first',
      cursor,
      limit,
      returned: page.length,
      events_total,
      next_cursor: next < events_total ? next : null,
      // Complete means this response carries the whole log with nothing
      // withheld — not that the page is as long as it was asked for.
      complete: cursor === 0 && next >= events_total && elided.length === 0,
      bytes,
      byte_budget: budget,
      elided,
      over_budget,
    },
  };
}

/** The value one `ElidedValue.path` names, as the text it was withheld as —
 *  a string is itself, anything else is its JSON — so the `sha256` on the
 *  marker covers exactly what this returns and a reader can prove it got the
 *  thing the page withheld.
 *
 *  Returns undefined rather than throwing: a hand-edited path is a bad
 *  question, and the caller turns that into its own refusal. */
export function valueAtPath(payload: Record<string, unknown>, path: string): string | undefined {
  let node: unknown = payload;
  for (const step of path.split('.').flatMap((s) => s.split(/\[(\d+)\]/).filter((p) => p !== ''))) {
    if (node === null || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[step];
  }
  if (node === undefined) return undefined;
  return textOf(node);
}

// ---------- a ticket's current state, bounded (R-58 / H-3897) ----------

/* The other half of H-3897, and the larger one: 145 of the 162 observed
 * spills and 75.2% of their bytes were the ticket's own state, not its log.
 * Measured over a copy of the record on 2026-11-03: 3,945 tickets, state
 * p50 4,338 bytes, p95 14,491, p99 32,629, max 272,387 — and of the 19 MB
 * that is, 11.4 MB is `body`, 3.3 MB `evidence` and 2.1 MB
 * `product_acceptance`.
 *
 * The body is PAGED and the rest is ELIDED, and the difference is deliberate.
 * A body is one authored document read in order, so a page plus a cursor
 * loses nothing: walk it and you have all of it. A 37 KB evidence array or an
 * 8 KB acceptance note is a field a reader either wants whole or does not
 * want at all, so it is withheld as a marker naming its size, its digest and
 * the command that prints it.
 *
 * What neither of those answers is WHICH END of a 236 KB body is the truth.
 * Nothing here decides that, because it is not a presentation question: the
 * first page is a commission that may be a year stale, the last is a progress
 * note with none of the obligations it was written under, and picking either
 * makes an excerpt into authority by accident. That is what `brief` is for —
 * an authored current record, capped on write so it always fits, served whole
 * and never bounded. A ticket without one says so: `authority: "body"` and
 * `brief: "unrecorded"`, and then a reader that needs the whole truth has to
 * page the whole body, which is at least a thing it can do and be told about.
 */

/** Bytes of the body one page carries. Measured against a non-body state of
 *  p95 8,114 bytes, so an ordinary ticket's whole state fits in STATE_BYTES
 *  with its body intact and nothing is withheld from 95% of reads. */
export const BODY_PAGE_BYTES = 12_000;

/** Bytes a bounded state may serialize to, when the state is the whole of
 *  what a response carries. */
export const STATE_BYTES = 20_000;

/** Bytes the BUDGETED parts of a response may serialize to — the state with
 *  its own reading, plus the page of events. A response carrying both halves
 *  divides this between them (`eventBudget`) rather than adding two
 *  independent numbers and hoping.
 *
 *  Two corrections got it here, both from measuring the real record rather
 *  than reasoning about the constants. 20,000 state plus 24,000 log is
 *  44,000, under the 46,695 observed served — and two of the seven heaviest
 *  tickets still came back over, because the two READINGS and the response
 *  ENVELOPE are bytes neither budget counted. Dividing one budget fixed the
 *  readings' duplication but not the arithmetic: at 44,000 the worst real
 *  response was 47,128, so the log's own reading and the envelope cost up to
 *  3,128 bytes on top of whatever is budgeted here.
 *
 *  So the figure is not reasoned about at all any more: `getTicketReading`
 *  MEASURES what it is about to return, log reading included, and trims the
 *  page until it is under this. 40,000 leaves 6,695 bytes under the observed
 *  ceiling for the one thing the store cannot see — the surface's own
 *  envelope — which is a few hundred bytes on every surface that has one.
 *
 *  `eventBudget` remains the first estimate, because starting from a good
 *  guess means the trim usually never runs. */
export const RESPONSE_BYTES = 40_000;

/** The least a log page is ever given, however heavy the state beside it. A
 *  page smaller than this stops being history; below it the right answer is a
 *  shorter page, which `eventPage` already produces, not a refusal. */
export const EVENT_PAGE_FLOOR_BYTES = 8_000;

/** The log's share of a response that also carries the state. */
export const eventBudget = (stateBytes: number): number =>
  Math.max(EVENT_PAGE_FLOOR_BYTES, Math.min(EVENT_PAGE_BYTES, RESPONSE_BYTES - stateBytes));

/** Bytes a single string in a state may carry before it is elided. Above the
 *  longest the record holds — 193,550 strings, p99 335 bytes, longest 8,316
 *  (`product_acceptance.completion.note`) — so the cap never touches a field
 *  a reader came for, only the arrays that made the response unservable. */
export const STATE_VALUE_BYTES = 10_000;

export interface BodyPageRequest {
  /** Byte offset into the body. Adjusted forward to a character boundary if
   *  it lands inside one, and the adjusted value is what comes back. */
  body_cursor?: number;
  body_limit?: number;
}

export interface BodyReading {
  cursor: number;
  bytes: number;
  total_bytes: number;
  next_cursor: number | null;
  /** Where the LAST page of this body starts, for a reader that wants where
   *  the work stands rather than how it was commissioned. A convenience, and
   *  not a substitute for the brief: a tail page is still an excerpt. */
  tail_cursor: number;
  /** True only when this page carries the whole body from its first byte. */
  complete: boolean;
  /** The command that prints the body whole on stdout, where no response
   *  budget applies. */
  read: string;
}

const CONTINUATION = (byte: number | undefined): boolean => byte !== undefined && (byte & 0xc0) === 0x80;

/** One page of a ticket's body, in document order, bounded in bytes.
 *
 *  Cursors are byte offsets, because the budget is bytes and an offset a
 *  reader can compare against `total_bytes` is one it can reason about. Two
 *  adjustments keep that honest: a cut never lands inside a UTF-8 character,
 *  and where a line break sits near the end of the window the page ends
 *  there instead, so pages break where the document does. Both adjustments
 *  move the offset that is REPORTED, so a walk over `next_cursor` visits
 *  every byte exactly once whatever they do. */
export function bodyPage(ticketId: string, body: string, request: BodyPageRequest = {}): { text: string; reading: BodyReading } {
  const buf = Buffer.from(body, 'utf8');
  const total = buf.length;
  const limit = Math.min(BODY_PAGE_BYTES, Math.max(1, Math.trunc(request.body_limit ?? BODY_PAGE_BYTES)));
  let cursor = Math.min(total, Math.max(0, Math.trunc(request.body_cursor ?? 0)));
  while (cursor < total && CONTINUATION(buf[cursor])) cursor += 1;

  let end = Math.min(total, cursor + limit);
  if (end < total) {
    while (end > cursor && CONTINUATION(buf[end])) end -= 1;
    // A line boundary in the last sixth of the window is worth the few bytes
    // it costs: a page that ends mid-sentence reads as damage, and one that
    // ends at a paragraph reads as a page.
    const floor = cursor + Math.floor((end - cursor) * 0.84);
    const nl = buf.lastIndexOf(0x0a, end - 1);
    if (nl >= floor && nl + 1 > cursor) end = nl + 1;
    // A limit smaller than the character at the cursor would otherwise return
    // an empty page and a cursor that never advances. Overrun by the few bytes
    // of one character instead: a walk that cannot finish is the worse failure.
    if (end <= cursor) {
      end = cursor + 1;
      while (end < total && CONTINUATION(buf[end])) end += 1;
    }
  }

  const text = buf.subarray(cursor, end).toString('utf8');
  const bytes = end - cursor;
  // The last page's offset, found the same way a forward walk would find its
  // end: back off a window from the end, onto a character boundary.
  let tail = Math.max(0, total - limit);
  while (tail < total && CONTINUATION(buf[tail])) tail += 1;
  return {
    text,
    reading: {
      cursor,
      bytes,
      total_bytes: total,
      next_cursor: end < total ? end : null,
      tail_cursor: tail,
      complete: cursor === 0 && end >= total,
      read: `helmo-cli get --ticket ${ticketId} --body`,
    },
  };
}

export interface StateReading {
  /** Exactly what the bounded state serializes to, asserted against
   *  `JSON.stringify` in the suite — the same contract as
   *  `EventPageReading.bytes`. */
  bytes: number;
  byte_budget: number;
  /** The record state this was read at: the ticket's latest event seq. A
   *  reader paging a long body compares it between pages to know whether the
   *  document moved under it. */
  revision: number;
  /** Where the authoritative current record is. `brief` when one was written;
   *  `body` when it was not, which means no single field of this response is
   *  the authority and the whole body is. */
  authority: 'brief' | 'body';
  brief: 'recorded' | 'unrecorded';
  /** False when the ticket has been written to since its brief was last
   *  recorded, so the current record may not account for the latest work.
   *  Stated rather than left to the reader's date arithmetic, because
   *  trusting a stale brief is the one failure an authored current record
   *  introduces. Null when there is no brief to reconcile. */
  brief_reconciled: boolean | null;
  body: BodyReading;
  elided: ElidedIndex[];
  /** True only when this response carries the whole state with nothing paged
   *  away and nothing withheld. */
  complete: boolean;
  /** Over budget even with everything elidable withheld. Normally false;
   *  never silent when it is not. */
  over_budget: boolean;
}

/** Fields a state response never withholds, however large.
 *
 *  `body` is paged rather than elided and must not be elided on top of that.
 *  `brief` is the authority and is capped on write so it always fits — a
 *  withheld brief would leave a reader with no authoritative record at all,
 *  which is the defect, not the remedy. The rest are what a reader needs to
 *  know WHICH ticket it is holding and whether it may act. */
const STATE_KEEP = new Set(['body', 'brief', 'id', 'ref', 'title', 'status', 'assignee', 'workstream', 'blocked', 'needs_human']);

/** A ticket's state as a surface serves it: the body paged, everything else
 *  bounded, and a reading that says what is missing and how to get it.
 *
 *  `extras` is whatever that surface assembles alongside the ticket — deps,
 *  the agent chain, product acceptance, a usage disclosure — bounded under
 *  the same budget, because a reader's response size is the whole of what
 *  arrives and not the ticket's share of it. */
export function ticketState(
  ticket: Ticket,
  revision: number,
  extras: Record<string, unknown> = {},
  request: BodyPageRequest = {},
): { state: Record<string, unknown>; reading: StateReading } {
  const page = bodyPage(ticket.id, ticket.body, request);
  const read: ReadRoute = (path) => `helmo-cli get --ticket ${ticket.id} --state-field ${path}`;
  const assembled = { ...ticket, body: page.text, ...extras };
  const bound = boundPayload(assembled, { budget: STATE_BYTES, cap: STATE_VALUE_BYTES, read, keep: STATE_KEEP });
  return {
    state: bound.payload,
    reading: {
      bytes: bytesOf(bound.payload),
      byte_budget: STATE_BYTES,
      revision,
      authority: ticket.brief ? 'brief' : 'body',
      brief: ticket.brief ? 'recorded' : 'unrecorded',
      brief_reconciled: ticket.brief ? ticket.brief.recorded_at >= ticket.updated_at : null,
      body: page.reading,
      elided: indexOf(bound.elided),
      complete: page.reading.complete && bound.elided.length === 0,
      over_budget: !bound.fits,
    },
  };
}

// ---------- what the work produced (R-42 / H-2969) ----------

/** The three roles an evidence item may state. A set, not a union switch:
 *  `kind` already taught this file that a JSON column outlives the enum
 *  guarding it — the personal store holds a `kind: "test"` written around the
 *  tool boundary (H-884) — and `role` is written into that same column. An
 *  exhaustive switch would throw, or worse default, on the first one. */
const ROLES = new Set(['result', 'supporting', 'review']);

/** One evidence item's place in the result display, as an index into the
 *  ticket's own `evidence` array.
 *
 *  The item is deliberately NOT copied. The heaviest evidence list the real
 *  record holds is 118 items (`floor.ts`), the whole-record document already
 *  sits at 2.7MB against a 4.2MB ceiling, and the client reading this has the
 *  array in the same row. A second copy of every item would buy nothing and
 *  spend the document budget on it. */
export interface ResultRole {
  at: number;
  /** The frozen fallback placed this item, because no purpose was recorded for
   *  it (contract §2.4). The display says so; it never presents a guess as a
   *  record. */
  inferred?: true;
  /** A later append restated this ref's role (contract §2.3). */
  corrected?: true;
}

/** What one ticket's evidence says it produced. Reachability is absent on
 *  purpose: whether a ref opens is a property of the device doing the looking,
 *  so the client decides it (contract §2.5) and this projection stays the same
 *  answer for every reader. */
export interface ResultDisplay {
  /** The result the surface offers as the action, or null when none is
   *  recorded and none can be inferred. */
  primary: ResultRole | null;
  /** Every other result, in append order. Never hidden: when a ticket records
   *  two results the surface says so and shows both. */
  others: ResultRole[];
  supporting: ResultRole[];
  review: ResultRole[];
  /** Items whose purpose is not recorded and which the fallback cannot place.
   *  These are the 2,153 closed personal-estate tickets that read as having
   *  produced nothing: they have evidence, and nobody wrote down what it was
   *  for. */
  unstated: ResultRole[];
}

/** Read a ticket's evidence as a result display, per
 *  `crew:projects/r39/RESULT-ROLE-CONTRACT.md`.
 *
 *  The defect this replaces decided what the result WAS from how the ref was
 *  SPELLED: `Results()` promoted every `kind: "url"` item to the result and
 *  demoted a commit or a file to review evidence. On the personal store that
 *  described 2,153 closed tickets as having produced nothing. Purpose is now
 *  read from `role` where an agent recorded it, and only guessed — labelled —
 *  where nobody did. */
export function resultDisplay(evidence: Evidence[]): ResultDisplay {
  // Pass one: the recorded roles, deduped by exact ref. Evidence is
  // append-only, so a mis-stated role is corrected by appending the same ref
  // with the intended role; the latest explicitly-roled item for a ref decides
  // that ref's role and is the one shown. "Corrected" means an earlier item
  // stated a DIFFERENT role for this ref — re-appending the same role corrects
  // nothing and is not labelled as though it had.
  const stated = new Map<string, ResultRole & { role: string }>();
  const statedItems = new Set<number>();
  evidence.forEach((item, at) => {
    if (item.role === undefined) return;
    statedItems.add(at);
    const previous = stated.get(item.ref);
    const corrected = previous ? previous.corrected ?? previous.role !== item.role : false;
    stated.set(item.ref, { at, role: item.role, ...(corrected ? { corrected: true as const } : {}) });
  });

  const recorded: ResultRole[] = [];
  const supporting: ResultRole[] = [];
  const review: ResultRole[] = [];
  const unstated: ResultRole[] = [];
  const bucket = (role: string) =>
    role === 'result' ? recorded : role === 'supporting' ? supporting : role === 'review' ? review : unstated;
  for (const { role, ...place } of stated.values()) bucket(ROLES.has(role) ? role : 'unknown').push(place);

  // Pass two: the frozen fallback for items that predate the field — the same
  // `kind === "url"` guess the UI used to apply to everything, kept only so
  // that no existing record's display regresses on the day `role` ships. It is
  // never applied to an item that carries a role, and never to a ref another
  // item has already stated a role for: a guess must not shadow a record.
  const inferred: ResultRole[] = [];
  evidence.forEach((item, at) => {
    if (statedItems.has(at) || stated.has(item.ref)) return;
    if (item.kind === 'url') inferred.push({ at, inferred: true });
    else unstated.push({ at });
  });

  // The action goes to the latest-appended result, and a recorded result
  // outranks an inferred one however late the guess arrived. This is not the
  // `.at(-1)` the verdict-set contract removed: nothing is erased from view —
  // every result stays on screen under `others`, and there is no severity
  // order among results for a quiet overwrite to defeat.
  const sort = (items: ResultRole[]) => items.sort((a, b) => a.at - b.at);
  const primary = (recorded.length ? sort(recorded) : inferred).at(-1) ?? null;
  const others = sort([...recorded, ...inferred]).filter((item) => item !== primary);
  return { primary, others, supporting: sort(supporting), review: sort(review), unstated: sort(unstated) };
}

// ---------- what got done in the past 24 hours (R-44) ----------

/** The only types that supply a category for a ticket closed before the
 *  account existed, per `crew:projects/r39/RECENT-RESULTS-CONTRACT.md`. The
 *  map is deliberately partial: `build` is absent because a build is Feature,
 *  Improvement or Bug fix depending on what it did, and only its author knows
 *  which. Guessing one of the three would put words in their mouth on 2,000+
 *  closed records at once. */
const COMPATIBILITY_CATEGORY: Record<string, CompletionCategory> = {
  research: 'research',
  planning: 'planning_design',
  writing: 'documentation_content',
  ops: 'operations',
  review: 'review',
};

/** How many rows the card draws. The rest are counted and linked, never
 *  dropped silently. */
export const RECENT_RESULTS_LIMIT = 6;

const DAY_MS = 24 * 60 * 60 * 1000;

/** One completed ticket as the results reading presents it. Everything a
 *  reader needs to judge whether the work landed, and nothing invented:
 *  a null `summary` or `category` is the record saying nobody wrote one. */
export interface ResultRow {
  id: string;
  title: string;
  workstream: string;
  project: string | null;
  closed_at: string;
  /** The author's own one paragraph, or null when no account was recorded. */
  summary: string | null;
  category: CompletionCategory | null;
  /** Where the category came from: `recorded` is the author's choice, `type`
   *  is the frozen compatibility map above, and null is Uncategorised. The
   *  display says which, so a mapped category is never read as a judgment
   *  someone made. */
  category_source: 'recorded' | 'type' | null;
  author: string | null;
  recorded_at: string | null;
  /** Every explicitly recorded result, the primary first, then any others in
   *  append order. Nothing is hidden: a ticket that records two results says
   *  so and shows both.
   *
   *  Copies rather than the places `ResultDisplay` carries, and that is the
   *  opposite call to the one the whole-record document makes — deliberately.
   *  There, the client already has the row's `evidence` array and a second
   *  copy would buy nothing. Here the rows are a separate bounded section, and
   *  carrying each one's whole array to reach two items would put the heaviest
   *  evidence list the real record holds (118 items) into a six-row card. The
   *  non-result roles are absent for the same reason: this card never draws
   *  them, and an index into an array it does not carry is a trap. */
  results: ResultItem[];
  acceptance: { state: string; reason: string };
  blast_radius: string;
}

/** One recorded result, as the card draws it. `inferred` and `corrected` carry
 *  the same meaning they do in `ResultDisplay`: the purpose was guessed by the
 *  frozen legacy fallback, and a later append restated this ref's role. */
export interface ResultItem {
  kind: string;
  ref: string;
  note?: string;
  inferred?: true;
  corrected?: true;
}

export interface RecentResults {
  /** The instant the server windowed on. The browser must not use its own
   *  clock: two readers on different machines would otherwise disagree about
   *  what "the past 24 hours" contained. */
  as_of: string;
  window_started_at: string;
  /** Every eligible record, not just the ones drawn. */
  total: number;
  limit: number;
  rows: ResultRow[];
}

/** What each agent is holding right now, keyed by assignee.
 *
 *  A claim is the only thing in this record that says an agent is working on
 *  something: `in_progress` with their name on it. Nothing else counts — a
 *  reserved ticket is work handed to them that they have not started, and an
 *  open one in their workstream is work they MIGHT take next. Reading either as
 *  current work is how a condensed roster starts saying an idle agent is busy
 *  (H-3091).
 *
 *  Title and id only: this is the link out of a glance view, and the Work
 *  record is where the rest of a ticket lives. The map is prototype-free, so a
 *  seat named `constructor` cannot answer for one that does not exist
 *  (H-3004). */
export function seatWork(tickets: Ticket[]): Record<string, { id: string; title: string }[]> {
  const held: Record<string, { id: string; title: string }[]> = Object.create(null);
  for (const t of tickets) {
    if (t.status !== 'in_progress' || !t.assignee) continue;
    (held[t.assignee] ??= []).push({ id: t.id, title: t.title });
  }
  return held;
}

/** A reader-chosen check-in instant, resolved against the reading's own
 *  `as_of`. The rule lives HERE, beside the projection that applies it, so a
 *  route answering a reader and the window selecting rows cannot disagree: a
 *  bound the route accepted and the projection would have rejected becomes a
 *  silent fallback to the day window, which answers a different question than
 *  the one asked (H-3206 §7.8).
 *
 *  A refusal carries the sentence the route repeats, because the reader has to
 *  learn WHICH bound was refused and what it was compared against. An
 *  unparseable `as_of` is not a refusal but a throw: that instant is the
 *  server's own, so a caller who cannot supply one has a fault rather than bad
 *  input. */
export type CheckInBound =
  | { ok: true; since: string; since_ms: number; chosen: boolean }
  | { ok: false; refusal: string };

export function checkInBound(asOf: string, since?: string | null): CheckInBound {
  const asOfMs = new Date(asOf).getTime();
  if (Number.isNaN(asOfMs)) throw new Error(`checkInBound needs an instant for as_of; got "${asOf}".`);
  const defaulted = asOfMs - DAY_MS;
  // No bound supplied is not a refusal: the day window is what every caller
  // before the check-in reading asked for, and it stays the default so the
  // existing call site reads exactly as it did.
  if (since === undefined || since === null || since === '') {
    return { ok: true, since: new Date(defaulted).toISOString(), since_ms: defaulted, chosen: false };
  }
  const sinceMs = new Date(since).getTime();
  if (Number.isNaN(sinceMs)) {
    return { ok: false, refusal: `since="${since}" is not an instant this reading can parse; supply an ISO instant, as in since=${new Date(defaulted).toISOString()}.` };
  }
  if (sinceMs > asOfMs) {
    return { ok: false, refusal: `since="${since}" is later than the as_of of the records being read (${asOf}); a check-in cannot be in their future.` };
  }
  // Echoed exactly as supplied. A reader's instant is their own note of when
  // they last looked, and no record here says a visit happened.
  return { ok: true, since, since_ms: sinceMs, chosen: true };
}

/** Completed work closed after a check-in instant and up to `as_of`,
 *  defaulting to the rolling 24 hours that every caller before the check-in
 *  reading asked for.
 *
 *  Only a ticket's CURRENT state is read: a reopened ticket is absent while it
 *  is open and returns at its later close, and a verdict or a late evidence
 *  append changes a selected row's decorations without ever moving a record
 *  into the window. The window is half-open at the bottom — a ticket closed
 *  exactly 24 hours ago has already been read — and closed at the top, so the
 *  instant the reading was taken is included.
 *
 *  `acceptance` is passed in rather than read here, because this file has no
 *  store: the projection is the same answer for every caller, and who supplies
 *  the verdict state is the caller's business. */
export function recentResults(
  tickets: Ticket[],
  asOf: string,
  acceptance: (id: string) => { state: string; reason: string },
  options: { since?: string | null } = {},
): RecentResults {
  const asOfMs = new Date(asOf).getTime();
  if (Number.isNaN(asOfMs)) throw new Error(`recentResults needs an instant for as_of; got "${asOf}".`);
  const bound = checkInBound(asOf, options.since);
  // A caller reaching here with a refused bound skipped the validation it was
  // given: the route's job is to turn this into a 400 the reader can act on,
  // and swallowing it would select rows against a window nobody asked for.
  if (!bound.ok) throw new Error(`recentResults was handed a bound its own validation refuses: ${bound.refusal}`);
  const startedMs = bound.since_ms;
  // Compared as instants, not strings: `closed_at` is written by
  // `toISOString()` today, but the column is text and an imported record can
  // carry another spelling of the same moment, which a lexicographic compare
  // would place in the wrong window.
  const eligible = tickets.filter((t) => {
    if (t.status !== 'done' || !t.closed_at) return false;
    const closed = new Date(t.closed_at).getTime();
    return !Number.isNaN(closed) && closed > startedMs && closed <= asOfMs;
  });
  const ordered = eligible.sort(
    (a, b) => new Date(b.closed_at!).getTime() - new Date(a.closed_at!).getTime() || seq(b) - seq(a),
  );
  return {
    as_of: asOf,
    window_started_at: new Date(startedMs).toISOString(),
    total: ordered.length,
    limit: RECENT_RESULTS_LIMIT,
    rows: ordered.slice(0, RECENT_RESULTS_LIMIT).map((t) => {
      const account = t.completion_account;
      const mapped = account ? null : COMPATIBILITY_CATEGORY[t.type] ?? null;
      const display = resultDisplay(t.evidence);
      return {
        id: t.id,
        title: t.title,
        workstream: t.workstream,
        project: t.project ?? null,
        closed_at: t.closed_at!,
        summary: account?.summary ?? null,
        category: account?.category ?? mapped,
        category_source: account ? ('recorded' as const) : mapped ? ('type' as const) : null,
        author: account?.author ?? null,
        recorded_at: account?.recorded_at ?? null,
        results: [...(display.primary ? [display.primary] : []), ...display.others].flatMap((place) => {
          const item = t.evidence[place.at];
          // A place the ticket's own array cannot answer is dropped rather
          // than drawn empty: it only happens if the projection disagrees
          // with the array it indexes, and one item short beats a blank line.
          if (!item) return [];
          return [{
            kind: item.kind, ref: item.ref,
            ...(item.note ? { note: item.note } : {}),
            ...(place.inferred ? { inferred: true as const } : {}),
            ...(place.corrected ? { corrected: true as const } : {}),
          }];
        }),
        acceptance: acceptance(t.id),
        blast_radius: t.blast_radius,
      };
    }),
  };
}

// ---------- what the team did over the day and the week (R-44 H-3090) ----------

/** One bucket on the time axis, as a local clock reads it.
 *
 *  Both instants travel with it. The label is the server's, because a browser
 *  relabelling these against its own clock is the same defect `as_of` exists to
 *  prevent — and the instants are what make the label checkable. */
export interface ActivityBucket {
  starts_at: string;
  ends_at: string;
  /** The local clock's own words for this bucket: an hour, or a weekday. */
  label: string;
  /** How long the bucket really is. An hour is an hour, but a local DAY is 23
   *  or 25 hours across a daylight-saving change, and the newest bucket of
   *  either kind is cut short at `as_of`. A reader comparing two bars is
   *  entitled to know one of them covers less time. */
  length_ms: number;
  /** Cut short at `as_of`: it is still filling. */
  partial?: true;
  /** The whole bucket precedes the first event this store holds, so its zero
   *  is an absence of RECORDING rather than an absence of work. Drawn as a gap,
   *  never as a bar of height zero. */
  before_record?: true;
  tokens: number;
  completions: number;
  requests: number;
}

export type ActivitySeriesKey = 'tokens' | 'completions' | 'requests';

/** One series over one range: what it counts, what it is counted in, and the
 *  two numbers that make a relatively-scaled bar readable — the period total
 *  and the peak bucket the scale is set by. */
export interface ActivitySeries {
  key: ActivitySeriesKey;
  label: string;
  unit: string;
  /** What instant each item is counted AT, in the operator's words. */
  basis: string;
  /** What the count does not include. */
  coverage: string;
  total: number;
  /** The largest bucket in absolute terms — the scale's own ceiling. Zero when
   *  nothing was counted, which the card draws as a flat line rather than
   *  dividing by it. */
  peak: number;
  /** The lowest bucket, which is below zero only for tokens, and only when a
   *  metered correction landed in it (see `basis`). */
  floor: number;
}

export interface ActivityRange {
  unit: 'hour' | 'day';
  window_started_at: string;
  buckets: ActivityBucket[];
  series: ActivitySeries[];
}

export interface TeamActivity {
  /** The instant both ranges were windowed on, fixed once by the server. */
  as_of: string;
  /** The zone whose clock the buckets are cut on, named so the reader knows
   *  whose midnight they are looking at. */
  time_zone: string;
  recording_began_at: string | null;
  day: ActivityRange;
  week: ActivityRange;
}

/** How each series is accounted for. Frozen prose rather than a sentence the
 *  card writes, because every one of these lines is a statement about the
 *  record's limits and none of them is the component's to soften. */
const SERIES: Record<ActivitySeriesKey, Omit<ActivitySeries, 'total' | 'peak' | 'floor' | 'key'>> = {
  tokens: {
    label: 'Tokens reported',
    unit: 'tokens',
    basis: 'counted when the figure was REPORTED, not when the work ran: nothing in the record says that',
    coverage: 'reported or harness-metered events only; unmetered work is excluded, and a metered correction nets out where it was reported',
  },
  completions: {
    label: 'Tickets completed',
    unit: 'tickets',
    basis: 'counted once per ticket, at the completion that currently stands',
    coverage: 'cancelled work is not a completion; a reopened ticket leaves the chart until it closes again',
  },
  requests: {
    label: 'New requests for you',
    unit: 'requests',
    basis: 'counted once when a decision, an action or a sitting was issued',
    coverage: 'a request still pending is not recounted in later buckets, and your own answers are not counted at all',
  },
};

const HOUR_MS = 3_600_000;

interface WallClock { y: number; m: number; d: number; h: number; min: number; s: number }

/** An instant's local parts, in one zone. `formatToParts` rather than a
 *  locale-formatted string, so nothing here depends on how a locale happens to
 *  order or punctuate a date. */
function wallClock(ms: number, timeZone: string): WallClock {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms));
  const field: Record<string, number> = {};
  for (const part of parts) if (part.type !== 'literal') field[part.type] = Number(part.value);
  return { y: field['year']!, m: field['month']!, d: field['day']!, h: field['hour']!, min: field['minute']!, s: field['second']! };
}

const asIfUTC = (w: WallClock): number => Date.UTC(w.y, w.m - 1, w.d, w.h, w.min, w.s);
const offsetAt = (ms: number, timeZone: string): number => asIfUTC(wallClock(ms, timeZone)) - ms;
const DAY_PROBE = 86_400_000;

/** Every instant a local wall-clock time names, in order.
 *
 *  Usually exactly one. Twice a year it is two or none, and both cases are real
 *  bucket boundaries rather than edge cases to wave at: the hour a clock
 *  repeats names two instants, and the hour a clock skips names none. The
 *  candidates come from the offsets in force a day either side of the target
 *  and at the target itself; each is kept only if it really reads back as the
 *  wall clock asked for, which is what rejects a skipped hour.
 *
 *  Out-of-range fields are deliberately allowed: `Date.UTC` rolls hour 24 into
 *  the next day and day 32 into the next month, which is how the following
 *  boundary is named without any calendar arithmetic of our own. */
function instantsOf(w: WallClock, timeZone: string): number[] {
  const target = asIfUTC(w);
  const candidates = [target - DAY_PROBE, target, target + DAY_PROBE].map((probe) => target - offsetAt(probe, timeZone));
  return [...new Set(candidates)]
    .filter((candidate) => asIfUTC(wallClock(candidate, timeZone)) === target)
    .sort((a, b) => a - b);
}

/** The start of the local hour or day that `ms` falls in.
 *
 *  The LAST instant naming that boundary which is not after `ms` — not the
 *  first, and not a wall-clock inversion taken on trust. On the night a clock
 *  falls back, "01:00" names two instants an hour apart: both are real hour
 *  buckets, and an instant in the second of them belongs to the second. Taking
 *  the earlier one would merge the two into one two-hour bucket, and taking
 *  whichever a single-pass inversion happened to answer with made the backward
 *  walk below stall on the transition and repeat a boundary. */
function alignedStart(ms: number, timeZone: string, unit: 'hour' | 'day'): number {
  const w = wallClock(ms, timeZone);
  const boundary = unit === 'hour' ? { ...w, min: 0, s: 0 } : { ...w, h: 0, min: 0, s: 0 };
  const options = instantsOf(boundary, timeZone).filter((instant) => instant <= ms);
  // An instant always falls inside some local hour and some local day, so the
  // only way this is empty is a zone whose data disagrees with itself; the
  // offset in force at `ms` is then the best answer available.
  return options.at(-1) ?? asIfUTC(boundary) - offsetAt(ms, timeZone);
}

/** The boundary the local clock puts after a bucket that starts at `ms`. */
function naturalEnd(ms: number, timeZone: string, unit: 'hour' | 'day'): number {
  const w = wallClock(ms, timeZone);
  const next = unit === 'hour' ? { ...w, h: w.h + 1, min: 0, s: 0 } : { ...w, d: w.d + 1, h: 0, min: 0, s: 0 };
  const options = instantsOf(next, timeZone);
  // A boundary the clock SKIPPED names no instant: the bucket ends when the
  // clock jumped, which is where the pre-transition offset puts it.
  return options[0] ?? asIfUTC(next) - offsetAt(asIfUTC(next) - DAY_PROBE, timeZone);
}

function labelOf(ms: number, timeZone: string, unit: 'hour' | 'day'): string {
  return unit === 'hour'
    ? new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).format(new Date(ms))
    : new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', day: 'numeric' }).format(new Date(ms));
}

/** The bucket boundaries of one range, oldest first.
 *
 *  Each older boundary is found by aligning the millisecond BEFORE the newer
 *  one, which is the only step that cannot drift: whatever an offset change did
 *  in between, the local unit immediately preceding a boundary is the unit that
 *  millisecond falls in. Stepping back by a fixed 3,600,000 ms would walk off
 *  the local clock in any zone whose offset moves by half an hour. */
function boundaries(asOfMs: number, timeZone: string, unit: 'hour' | 'day', count: number): number[] {
  const starts = [alignedStart(asOfMs, timeZone, unit)];
  while (starts.length < count) starts.push(alignedStart(starts[starts.length - 1]! - 1, timeZone, unit));
  return starts.reverse();
}

/** The two ranges Arthur asked for: a day in hours, a week in days. Named here
 *  because the store read has to be bounded by the same arithmetic the buckets
 *  are cut by, and a second copy of "24" is a second thing to keep true. */
export const ACTIVITY_RANGES = { day: { unit: 'hour', count: 24 }, week: { unit: 'day', count: 7 } } as const;

/** The oldest instant either range can reach, so a caller can bound its read
 *  of the record without guessing. Not a fixed 7×86,400,000 ms: the oldest
 *  bucket starts at a local midnight, which is up to an hour further back than
 *  arithmetic on the clock would suggest, and a read bounded by the arithmetic
 *  would leave the first bucket short of the events it should hold. */
export function activityWindowStart(asOf: string, timeZone: string): string {
  const asOfMs = Date.parse(asOf);
  if (Number.isNaN(asOfMs)) throw new Error(`activityWindowStart needs an instant for as_of; got "${asOf}".`);
  const earliest = Object.values(ACTIVITY_RANGES)
    .map((r) => boundaries(asOfMs, timeZone, r.unit, r.count)[0]!)
    .reduce((oldest, start) => Math.min(oldest, start));
  return new Date(earliest).toISOString();
}

/** Both ranges of the activity reading, from the raw timestamped record.
 *
 *  Buckets are cut on the local clock of `timeZone` — Arthur asked for a day
 *  and a week, and a day is a thing a clock says, not 86,400,000 ms counted
 *  back from now. The newest bucket of each range is therefore partial, and the
 *  window starts at the start of the oldest bucket rather than exactly 24 hours
 *  or 7 days back; `window_started_at` says where it really starts.
 *
 *  Each series keeps its own units and its own scale. Nothing here normalizes:
 *  the raw counts travel with the peak and the total, and a bar's height is the
 *  reading's own business, so no invented number can be mistaken for a measured
 *  one. Three series that cannot share an axis must not share one. */
export function teamActivity(events: ActivityEvents, asOf: string, timeZone: string): TeamActivity {
  const asOfMs = Date.parse(asOf);
  if (Number.isNaN(asOfMs)) throw new Error(`teamActivity needs an instant for as_of; got "${asOf}".`);
  const began = events.recording_began_at ? Date.parse(events.recording_began_at) : NaN;

  const range = (unit: 'hour' | 'day', count: number): ActivityRange => {
    const starts = boundaries(asOfMs, timeZone, unit, count);
    const buckets: ActivityBucket[] = starts.map((start, i) => {
      const next = starts[i + 1];
      const natural = naturalEnd(start, timeZone, unit);
      const end = next ?? Math.min(natural, asOfMs);
      const bucket: ActivityBucket = {
        starts_at: new Date(start).toISOString(),
        ends_at: new Date(end).toISOString(),
        label: labelOf(start, timeZone, unit),
        length_ms: end - start,
        tokens: 0, completions: 0, requests: 0,
      };
      if (!next && end < natural) bucket.partial = true;
      return bucket;
    });

    // One pass per source over the buckets it belongs in. A bucket is
    // half-open — [starts_at, ends_at) — so an instant exactly on a boundary
    // is counted once, in the bucket it opens, and the newest bucket's closed
    // top is `as_of` itself, which the store's own window already included.
    const place = (at: string): ActivityBucket | undefined => {
      const ms = Date.parse(at);
      if (Number.isNaN(ms)) return undefined;
      for (let i = buckets.length - 1; i >= 0; i -= 1) {
        const bucket = buckets[i]!;
        if (ms >= Date.parse(bucket.starts_at) && (ms < Date.parse(bucket.ends_at) || (i === buckets.length - 1 && ms <= asOfMs))) {
          return bucket;
        }
      }
      return undefined;
    };
    for (const item of events.tokens) { const b = place(item.at); if (b) b.tokens += item.tokens; }
    for (const item of events.completions) { const b = place(item.at); if (b) b.completions += 1; }
    for (const item of events.requests) { const b = place(item.at); if (b) b.requests += 1; }

    // Marked after the counting, not before, and only on a bucket that is
    // EMPTY: a bucket ending at or before the first event this store holds
    // cannot be speaking for anything, but the newest bucket's top is `as_of`
    // itself — and on an installation minutes old that is the same instant as
    // its first event, which flagged a bucket with real counts in it as
    // unrecorded. The invariant is the readable one: a bucket drawn as unknown
    // holds nothing.
    for (const bucket of buckets) {
      if (Number.isNaN(began) || bucket.tokens || bucket.completions || bucket.requests) continue;
      if (Date.parse(bucket.ends_at) <= began) bucket.before_record = true;
    }

    const series = (Object.keys(SERIES) as ActivitySeriesKey[]).map((key) => {
      const values = buckets.filter((b) => !b.before_record).map((b) => b[key]);
      return {
        key, ...SERIES[key],
        total: values.reduce((sum, v) => sum + v, 0),
        peak: values.reduce((most, v) => Math.max(most, Math.abs(v)), 0),
        floor: values.reduce((least, v) => Math.min(least, v), 0),
      };
    });
    return { unit, window_started_at: buckets[0]!.starts_at, buckets, series };
  };

  return {
    as_of: asOf,
    time_zone: timeZone,
    recording_began_at: events.recording_began_at,
    day: range(ACTIVITY_RANGES.day.unit, ACTIVITY_RANGES.day.count),
    week: range(ACTIVITY_RANGES.week.unit, ACTIVITY_RANGES.week.count),
  };
}
