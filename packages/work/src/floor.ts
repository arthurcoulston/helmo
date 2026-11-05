/* The release floor: the numbers, and the reading of one served document
 * against them. It ships rather than sitting in the test folder because two
 * things run it — `test/view-release-floor.test.ts` against a seeded record
 * at declared capacity, and `scripts/live-floor.mjs` against a deployed
 * service holding a real one (H-202).
 *
 * A budget measured on a record smaller than the real one is not a budget. The
 * first version of these checks asserted 300,000 bytes on an 80-row seed of
 * one-line tickets while the record it shipped against served 2,718,021 bytes
 * — nine times the ceiling, and the ship passed. Every number below is
 * measured, and the measurement it came from is written beside it.
 */

/** The deployed Good Plumb record, measured 2026-09-29 on the service at
 *  localhost:4420 and in a `.backup` copy of its store. This is the thing the
 *  budget has to be appropriate to. */
export const REAL_RECORD = {
  measured: '2026-09-29',
  tickets: 207,
  /** Rows the current record draws: live work plus the closed tail. */
  currentRows: 79,
  /** title + body + evidence JSON over every ticket in the store. */
  storedTextBytes: 1_256_513,
  averageBodyBytes: 3_958,
  longestBodyBytes: 37_308,
  mostEvidenceItems: 118,
  /** The longest run of non-space characters the page draws: a workspace
   *  path. */
  longestUnbrokenToken: 128,
  /** The longest run with no break opportunity in it at all — a 64-character
   *  digest, and there are 220 runs over 30 characters on the record. This is
   *  the number that matters and the one easy to get wrong: a browser breaks
   *  a long path after its slashes whatever the CSS says, so a fixture full
   *  of paths lays out fine with `overflow-wrap: anywhere` deleted. A digest
   *  has nowhere to break, needs about 450px to draw, and is given a 290px
   *  card on a phone. */
  longestUnbreakableRun: 64,
  /** Bytes on the wire, warm: `/`, `/?whole=1`, `/?section=awaiting`. */
  documentBytes: { current: 838_498, whole: 2_718_020, section: 136_548 },
  /** Bytes per row drawn, the scale-invariant reading of the same fetch. */
  bytesPerRow: { current: 10_613, whole: 13_130 },
} as const;

/** An evidence item may now state what it is for (R-42: `Evidence.role`), and
 *  nothing is back-filled — so no live store carries one and the measurement
 *  above cannot show what the field costs. This is the arithmetic instead: one
 *  short string per item, `,"role":"supporting"` at its longest, on the
 *  heaviest evidence list the real record holds. It is declared rather than
 *  derived at the call site so the seed and the document budget grow by the
 *  same number, and so a reader can see which part of the floor is measured
 *  and which part is an allowance for a field the stores have not used yet. */
export const EVIDENCE_ROLE_BYTES = 20;
export const ROLED_EVIDENCE_ALLOWANCE = REAL_RECORD.mostEvidenceItems * EVIDENCE_ROLE_BYTES;

/** What the page is built to hold. The seed in `served-record.ts` is built to
 *  this profile and asserts it exceeds REAL_RECORD before anything is timed,
 *  so the budget is measured above the record it protects, never below it.
 *
 *  Standing gap, noted here rather than left for the next reader to discover:
 *  the two tests that ran that seed went with the old server-rendered view in
 *  H-2939 (helmo@218e5fc), so nothing calls `seedCapacityRecord` today and
 *  everything below is declared rather than checked. `live-floor.mjs` still
 *  measures FLOOR against a deployed origin; the capacity measurement has no
 *  runner, and reviving it belongs with the surface that replaced the view. */
export const CAPACITY = {
  rows: 240,
  /** What `seedCapacityRecord` has to return to be heavy enough to measure
   *  against. The seed writes a role on every item, which is the heavier of
   *  the two shapes the store can hold, so this carries the allowance. */
  minimumStoredTextBytes: REAL_RECORD.storedTextBytes + ROLED_EVIDENCE_ALLOWANCE,
} as const;

export const FLOOR = {
  /* Measured as warm render CPU time, three runs, on the capacity seed: current record
     1,706,985 bytes / 146 rows / 100ms, whole record 3,836,822 / 246 / 137ms,
     embedded section 53,698 / 4 / 25ms. The deployed record, measured
     2026-09-29: 838,498 / 79 / 85ms, 2,718,020 / 207 / 128ms, 136,548 / 2 /
     15ms. Five consecutive isolated capacity runs on 2026-10-01 bounded the
     current view at 91–100ms and the whole record at 133–137ms; a release run
     on the same candidate saw a single 485ms current-view sample under host
     contention.

     The time budget is four times the slowest of those. It is not tighter
     because a laptop under load is several times slower than an idle one and
     a flaky floor check is worse than none; it is not looser because the
     regression worth catching has to fail it, and one extra store-wide query
     per row — the shape a render turns quadratic in — takes the whole record
     to roughly 3s. The byte budgets are deterministic and sit 20% above the
     capacity measurement. */
  RENDER_MS: 600,

  /* Per served document, at declared capacity. The whole record at 244 rows
     of real-sized bodies and evidence is the largest document Helmo draws. */
  DOCUMENT_BYTES: 4_200_000,

  /* The scale-invariant half of the same budget, and the one that still means
     something when the record grows past capacity: what one row costs on a
     document long enough for the fixed chrome (sprite, tokens, stylesheet,
     script) to stop dominating. Under this, the ceiling above is mostly
     arithmetic; over it, the row renderer has started drawing something it
     did not draw before. */
  BYTES_PER_ROW: 18_000,
  /** Below this many rows a document is mostly chrome and per-row says nothing. */
  BYTES_PER_ROW_MIN_ROWS: 40,
} as const;

// ---------- the served JSON, which is what the application reads ----------

/* The budget above protects an HTML document the product no longer serves. The
 * application reads JSON and polls it every fifteen seconds, and that surface
 * shipped with no enforcement at all: on the dev.rev store, 3,513 tickets,
 * 2026-10-24, `/api/v1/work` served 15,210,873 bytes against the 4,200,000
 * ceiling above — 3.62× it — and `/api/v1/overview` another 14,983,358, of
 * which 98.4% and 99.9% were a copy of the whole ticket store that nothing in
 * the browser drew (H-3512 M1, issue #32).
 *
 * The numbers below are measured on the capacity seed with an archive behind
 * it — `seedCapacityRecord` plus `seedClosedHistory` at 1,000 and 10,000
 * closed tickets, 2026-10-24, this file's own fixtures — and sit 20% above
 * that measurement, the same way the byte budgets above do:
 *
 *   default /api/v1/work      3,231,174 bytes / 146 rows / 22,131 per row
 *   archive /api/v1/work?whole=1  7,294,694 bytes / 326 rows / 22,376 per row
 *
 * Fixture rows are about four times the weight of the deployed record's
 * (22 KB against a 5,194-byte median), which is what makes a ceiling measured
 * on them a ceiling rather than a trap: the same two documents on the live
 * store read 249,205 and 21,281 bytes once the store came off the wire.
 */
export const API_FLOOR = {
  WORK_DOCUMENT_BYTES: 3_900_000,
  ARCHIVE_DOCUMENT_BYTES: 8_800_000,
  BYTES_PER_ROW: 27_000,
  /** Below this many rows a document is mostly envelope and per-row says
   *  nothing, exactly as for the HTML budget. */
  BYTES_PER_ROW_MIN_ROWS: 40,

  /* The load-bearing case, and the only one that would have caught what
     shipped. An absolute ceiling says a document is big; this says it is big
     FOR A REASON OTHER THAN the rows it drew. The two fixtures differ only in
     how much closed history sits behind the same live rows and the same
     archive page, so a document whose cost tracks the store fails here while
     passing every ceiling on a small installation. Measured at 0.00003
     (100 bytes over a store ten times the size) after the projection change;
     before it, the same comparison would have been roughly 10×. */
  STORE_GROWTH: 0.1,
} as const;

/** What one served JSON document is allowed, given the route and what it
 *  drew. The route decides the ceiling because the archive is deliberately
 *  the heavier document: a reader who asks for a page of closed history is
 *  asking for 200 extra rows. */
export function overApiBudget(
  doc: { route: string; bytes: number; rows: number },
  floor: typeof API_FLOOR = API_FLOOR,
): string[] {
  const failures: string[] = [];
  const archive = doc.route.includes('whole=1');
  const ceiling = archive ? floor.ARCHIVE_DOCUMENT_BYTES : floor.WORK_DOCUMENT_BYTES;
  if (doc.bytes >= ceiling) failures.push(`${doc.route} is ${doc.bytes} bytes, budget ${ceiling}`);
  if (doc.rows >= floor.BYTES_PER_ROW_MIN_ROWS) {
    const perRow = doc.bytes / doc.rows;
    if (perRow >= floor.BYTES_PER_ROW)
      failures.push(`${doc.route} costs ${perRow.toFixed(0)} bytes per row over ${doc.rows} rows, budget ${floor.BYTES_PER_ROW}`);
  }
  return failures;
}

// ---------- the same documents, read off a deployed service ----------

/* `scripts/live-floor.mjs` reads these routes from a running service and
 * judges each one with `overLiveFloor` (H-1400). They are what the
 * application polls every fifteen seconds — Work by default and on the
 * archive page it pages, Overview on the landing page — so they are what a
 * reader pays for, four times a minute per open tab. */
export const LIVE_ROUTES = ['/api/v1/work', '/api/v1/work?whole=1', '/api/v1/overview'] as const;

export const LIVE_FLOOR = {
  /* Warm end-to-end median of three reads, measured on the GP record (2,508
     tickets, 40,750 events, 505 MB of event payload) under a Rev fleet at
     load 7.5–9.6, 2026-11-04, after H-1400's read changes: Work 576ms,
     Overview 692ms, archive page 755ms. Before them, on the same copy at
     the same load: 650, 1,520 and 940ms.

     Four times the slowest, the same headroom `FLOOR.RENDER_MS` took. It is
     not tighter because this is wall-clock through the host, which a loaded
     laptop slows several-fold, and a live check that flakes is ignored. It
     is therefore NOT the check that would have caught the 1.5s Overview
     H-1400 fixed — the byte budgets and the comparisons in that ticket are.
     It is the check for the shape a read goes quadratic in: one whole-store
     read per drawn row costs ~170ms × 77 rows, thirteen seconds. */
  READ_MS: 3_000,
  /** Overview's `records` are its four area cards. More than this is a
   *  list of something else, and the thing that was there before was every
   *  ticket in the store (H-3512 M1, issue #32). */
  OVERVIEW_CARDS: 8,
} as const;

/** What a deployed service's reading of one route got wrong. `status` and
 *  `ms` are the reader's; `text` is the body as it arrived. */
export function overLiveFloor(
  doc: { route: string; status: number; text: string; ms: number[] },
  floor: typeof LIVE_FLOOR = LIVE_FLOOR,
  api: typeof API_FLOOR = API_FLOOR,
): string[] {
  if (doc.status !== 200) return [`${doc.route} answered ${doc.status}`];
  let document_: { api?: unknown; area?: unknown; data?: Record<string, any> };
  try { document_ = JSON.parse(doc.text); } catch { return [`${doc.route} is not JSON`]; }
  const data = document_.data;
  if (document_.api !== 'helmo/v1' || !data) return [`${doc.route} is not a helmo/v1 document`];
  const failures: string[] = [];
  const bytes = Buffer.byteLength(doc.text);
  const sorted = [...doc.ms].sort((a, b) => a - b);
  const median = sorted[sorted.length >> 1] ?? Infinity;
  if (median >= floor.READ_MS) failures.push(`${doc.route} took ${median.toFixed(0)}ms (warm median), budget ${floor.READ_MS}ms`);
  if (document_.area === 'work') {
    // The array that was 98.4% of this document. A ceiling alone would let a
    // small installation carry its store forever.
    if (data.records !== undefined) failures.push(`${doc.route} carries the ticket store: ${Array.isArray(data.records) ? data.records.length : '?'} records beside the rows it draws`);
    const rows = Array.isArray(data.record?.rows) ? data.record.rows.length : NaN;
    if (!Number.isFinite(rows)) failures.push(`${doc.route} draws no record.rows`);
    else failures.push(...overApiBudget({ route: doc.route, bytes, rows }, api));
  } else if (document_.area === 'overview') {
    const cards = Array.isArray(data.records) ? data.records.length : 0;
    if (cards > floor.OVERVIEW_CARDS) failures.push(`${doc.route} carries ${cards} records where it draws ${floor.OVERVIEW_CARDS} area cards at most`);
    if (bytes >= api.WORK_DOCUMENT_BYTES) failures.push(`${doc.route} is ${bytes} bytes, budget ${api.WORK_DOCUMENT_BYTES}`);
  } else failures.push(`${doc.route} answered for area ${JSON.stringify(document_.area)}`);
  return failures;
}

/** Rows the document actually drew. Every row shape — question card, sitting,
 *  work in motion, closed row — carries the ticket id as the element id, and
 *  the floor's own uniqueness check is what keeps that countable. */
export function rowsDrawn(html: string): number {
  return new Set([...html.matchAll(/\bid="(H-\d+)"/g)].map((m) => m[1]!)).size;
}

/** The ceiling one document is allowed, given what it drew. Used by the test
 *  at capacity and by `scripts/live-floor.mjs` against the deployed record. */
export function overBudget(doc: { bytes: number; ms: number; rows: number }, floor: typeof FLOOR = FLOOR): string[] {
  const failures: string[] = [];
  if (doc.ms >= floor.RENDER_MS) failures.push(`took ${doc.ms.toFixed(0)}ms, budget ${floor.RENDER_MS}ms`);
  if (doc.bytes >= floor.DOCUMENT_BYTES) failures.push(`is ${doc.bytes} bytes, budget ${floor.DOCUMENT_BYTES}`);
  if (doc.rows >= floor.BYTES_PER_ROW_MIN_ROWS) {
    const perRow = doc.bytes / doc.rows;
    if (perRow >= floor.BYTES_PER_ROW)
      failures.push(`costs ${perRow.toFixed(0)} bytes per row over ${doc.rows} rows, budget ${floor.BYTES_PER_ROW}`);
  }
  return failures;
}

/** CPU time spent rendering, reported by the view process through the
 * standard Server-Timing header. Timing the parent process's fetch instead
 * makes unrelated host contention look like render work when the child is
 * descheduled between accepting the request and sending its response. */
export function renderMs(headers: { get(name: string): string | null }): number {
  const timing = headers.get('server-timing') ?? '';
  const match = timing.match(/(?:^|,)\s*helmo-render;dur=([0-9]+(?:\.[0-9]+)?)(?:\s*(?:,|$))/);
  const ms = Number(match?.[1]);
  if (!Number.isFinite(ms)) throw new Error('response carries no valid helmo-render Server-Timing value');
  return ms;
}

// ---------- reading the served document ----------

export type Element = { name: string; attrs: Record<string, string>; end: number };

/** Script and style bodies are cut before anything is scanned: both are
 *  program text, and a `<` inside either is not markup. */
export function markupOf(html: string): string {
  return html
    .replace(/(<script\b[^>]*>)[\s\S]*?(<\/script>)/gi, '$1$2')
    .replace(/(<style\b[^>]*>)[\s\S]*?(<\/style>)/gi, '$1$2')
    .replace(/<!--[\s\S]*?-->/g, '');
}

export function elements(markup: string): Element[] {
  const found: Element[] = [];
  const tag = /<([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>])*)>/g;
  for (let m = tag.exec(markup); m; m = tag.exec(markup)) {
    const attrs: Record<string, string> = {};
    const attr = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?/g;
    for (let a = attr.exec(m[2] ?? ''); a; a = attr.exec(m[2] ?? '')) {
      attrs[a[1]!.toLowerCase()] = (a[2] ?? '').replace(/^["']|["']$/g, '');
    }
    found.push({ name: m[1]!.toLowerCase(), attrs, end: m.index + m[0].length });
  }
  return found;
}

export const decode = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');

/** The text a reader — or a screen reader with no better label — gets from an
 *  element. Anchors, buttons and summaries do not nest inside themselves, so
 *  the first matching close tag is the right one. */
export function textOf(markup: string, el: Element): string {
  const close = markup.indexOf(`</${el.name}>`, el.end);
  const inner = close === -1 ? '' : markup.slice(el.end, close);
  return decode(inner.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

export const styleOf = (html: string) => /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';
