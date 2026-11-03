/* A ticket's history, bounded and continuable (R-58, H-3897).
 *
 * The defect these cover is not "the response was long". It is that above a
 * host-owned ceiling the oversized result arrived as a FAILED TOOL CALL — no
 * preview, nothing to recover — so a reader resuming work got no history at
 * all and fell back to shell excerpts. These tests therefore assert bytes and
 * continuation, not tidiness: a page that fits, a walk that visits every
 * event exactly once, and a withheld value that says so and can be fetched.
 *
 * The sizes are the measured ones from ~/.helmo on 2026-11-03 (31,870 events;
 * H-3582 at 132 events and 12,020,662 bytes; largest single event 476,971),
 * because a budget proved on a seed smaller than the record it protects is
 * not a budget — the lesson already written into src/floor.ts.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { EVENT_PAGE, EVENT_PAGE_BYTES, EVENT_VALUE_BYTES, boundEvent, eventPage, valueAtPath } from '../src/presentation.js';
import { Store } from '../src/store.js';
import { Actor, HelmoError, HelmoEvent } from '../src/types.js';

const builder: Actor = { name: 'mason', kind: 'agent', model: 'claude-opus-5', version: '0.7', session: 'rev:mason' };

function create(s: Store) {
  return s.createTicket(builder, { title: 'Deliver bounded history', body: 'Goal: bound it.', workstream: 'estate-ui', type: 'build' });
}

/** A ticket carrying `n` recorded notes, so the log under test is one a real
 *  session could have written rather than hand-built rows. */
function withNotes(s: Store, n: number, note = (i: number) => `increment ${i}`) {
  const t = create(s);
  for (let i = 0; i < n; i++) s.updateTicket(builder, { ticket_id: t.id, note: note(i) });
  return t;
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

describe('a page of a ticket history', () => {
  it('serves the NEWEST events, which is what a truncating reader used to lose', () => {
    const s = new Store(':memory:');
    const t = withNotes(s, 40);
    const page = s.getEventPage(t.id);
    expect(page.reading.order).toBe('newest_first');
    // The last note written is the first one read. Oldest-first with no limit
    // was the original defect: the reader kept the opening of the log and
    // lost the obligations recorded since.
    expect(page.events[0]!.payload['note']).toBe('increment 39');
    expect(page.reading.events_total).toBe(41); // 40 updates and the creation
    expect(page.reading.complete).toBe(false);
    s.close();
  });

  it('walks to the end visiting every event exactly once', () => {
    const s = new Store(':memory:');
    const t = withNotes(s, 97);
    const seen: number[] = [];
    let cursor: number | null = 0;
    let pages = 0;
    while (cursor !== null) {
      const page = s.getEventPage(t.id, { cursor });
      seen.push(...page.events.map((e) => e.seq));
      cursor = page.reading.next_cursor;
      pages++;
      expect(pages).toBeLessThan(50); // a walk that cannot end is the worst failure here
    }
    const all = s.getEvents(t.id).map((e) => e.seq);
    expect(seen).toHaveLength(all.length);
    expect(new Set(seen).size).toBe(all.length); // no duplicates
    expect([...seen].sort((a, b) => a - b)).toEqual([...all].sort((a, b) => a - b)); // no omissions
    expect(seen).toEqual([...all].reverse()); // and in one consistent order
    s.close();
  });

  it('says there is no more by sending null, never by coming back short', () => {
    const s = new Store(':memory:');
    const t = withNotes(s, 3);
    const page = s.getEventPage(t.id);
    expect(page.reading.returned).toBe(4);
    expect(page.reading.next_cursor).toBeNull();
    expect(page.reading.complete).toBe(true);
    // A cursor past the end is an empty page that still ends, not an error:
    // a reader re-reading its own last cursor must not be refused.
    const past = s.getEventPage(t.id, { cursor: 99 });
    expect(past.events).toEqual([]);
    expect(past.reading.next_cursor).toBeNull();
    s.close();
  });

  it('keeps a page inside its byte budget even when the events are the real sizes', () => {
    const s = new Store(':memory:');
    // p95 of the measured record is 9,201 bytes an event. Twenty of those is
    // 184,000 — four times what the host served inline — so the count limit
    // alone would not have fixed anything.
    const t = withNotes(s, 30, () => 'x'.repeat(9_000));
    const page = s.getEventPage(t.id);
    expect(page.reading.bytes).toBeLessThanOrEqual(EVENT_PAGE_BYTES);
    expect(bytes(page.events)).toBeLessThanOrEqual(EVENT_PAGE_BYTES);
    // The reading's own figure IS what the page serializes to, brackets and
    // commas included — not an estimate of it.
    expect(page.reading.bytes).toBe(bytes(page.events));
    expect(page.reading.returned).toBeLessThan(EVENT_PAGE); // the budget bit, not the count
    expect(page.reading.next_cursor).not.toBeNull();
    s.close();
  });

  it('never exceeds the count cap, whatever a caller asks for', () => {
    const s = new Store(':memory:');
    const t = withNotes(s, 60);
    expect(s.getEventPage(t.id, { limit: 500 }).reading.limit).toBe(EVENT_PAGE);
    expect(s.getEventPage(t.id, { limit: 0 }).reading.limit).toBe(1);
    expect(s.getEventPage(t.id, { limit: -4 }).reading.limit).toBe(1);
    expect(s.getEventPage(t.id, { cursor: -9 }).reading.cursor).toBe(0);
    s.close();
  });

  it('advances past a single event bigger than the whole budget instead of stalling', () => {
    const s = new Store(':memory:');
    const t = create(s);
    // The measured worst case: one `updated` event of 476,798 bytes, on its
    // own larger than any page. Refusing it would leave the reader unable to
    // reach the events behind it — a walk that cannot finish.
    s.updateTicket(builder, { ticket_id: t.id, note: 'before' });
    s.updateTicket(builder, { ticket_id: t.id, note: 'g'.repeat(480_000) });
    s.updateTicket(builder, { ticket_id: t.id, note: 'after' });
    const first = s.getEventPage(t.id, { limit: 1 });
    expect(first.reading.returned).toBe(1);
    expect(first.reading.next_cursor).toBe(1);
    const whole = s.getEventPage(t.id);
    expect(bytes(whole.events)).toBeLessThan(EVENT_PAGE_BYTES);
    expect(whole.reading.returned).toBe(4);
    expect(whole.reading.elided).toHaveLength(1);
    expect(whole.reading.elided[0]!.bytes).toBe(480_000);
    // Every event is reachable: the big one did not swallow its neighbours.
    expect(whole.events.map((e) => e.payload['note'])).toContain('after');
    expect(whole.events.map((e) => e.payload['note'])).toContain('before');
    s.close();
  });

  it('is not complete when it withheld something, even if it returned every event', () => {
    const s = new Store(':memory:');
    const t = create(s);
    s.updateTicket(builder, { ticket_id: t.id, note: 'h'.repeat(EVENT_VALUE_BYTES + 1) });
    const page = s.getEventPage(t.id);
    expect(page.reading.returned).toBe(page.reading.events_total);
    expect(page.reading.next_cursor).toBeNull();
    expect(page.reading.complete).toBe(false); // the thing that must not read as whole
    s.close();
  });

  it('leaves every note the real record holds untouched', () => {
    const s = new Store(':memory:');
    // 20,929 notes measured, p95 1,075 bytes, longest 8,284. The cap sits
    // above the longest, so elision never touches the field a reader came for.
    const t = withNotes(s, 3, () => 'n'.repeat(8_284));
    const page = s.getEventPage(t.id);
    expect(page.reading.elided).toEqual([]);
    expect(page.events[0]!.payload['note']).toHaveLength(8_284);
    s.close();
  });
});

/** The node at a dotted path inside a payload, so a case can read the marker
 *  that was left in place rather than a copy of it. */
const valueOf = (payload: Record<string, unknown>, path: string): unknown =>
  path.split('.').flatMap((part) => part.split(/\[(\d+)\]/).filter(Boolean))
    .reduce<unknown>((node, step) => (node as Record<string, unknown>)?.[step], payload);

describe('a value a page withheld', () => {
  const event: HelmoEvent = {
    seq: 7, ts: '2026-11-03T00:00:00.000Z', ticket_id: 'H-1', event_type: 'updated', actor: builder,
    payload: { note: 'short', diffs: { body: { from: 'a'.repeat(50_000), to: 'b' } }, refs: ['c'.repeat(40_000)] },
  };

  it('replaces only the oversized string and leaves the structure legible', () => {
    const { event: trimmed, elided } = boundEvent(event);
    expect(trimmed.payload['note']).toBe('short');
    // Which fields an `updated` event changed is exactly as readable as
    // before. Only the changed text is gone.
    const diffs = trimmed.payload['diffs'] as { body: { from: unknown; to: unknown } };
    expect(diffs.body.to).toBe('b');
    expect(diffs.body.from).toMatchObject({ elided: true, bytes: 50_000, path: 'diffs.body.from' });
    expect((trimmed.payload['refs'] as unknown[])[0]).toMatchObject({ elided: true, path: 'refs[0]' });
    expect(elided.map((e) => e.path)).toEqual(['diffs.body.from', 'refs[0]']);
  });

  it('carries a digest of the real string, so a reader can prove what it fetched', () => {
    const { elided } = boundEvent(event);
    const marker = elided.find((e) => e.path === 'diffs.body.from')!;
    expect(marker.sha256).toBe(createHash('sha256').update('a'.repeat(50_000)).digest('hex'));
    expect(marker.head).toHaveLength(400);
    expect(marker.read).toContain('--ticket H-1 --event 7 --field diffs.body.from');
  });

  it('can be read back whole through the path on its own marker', () => {
    const s = new Store(':memory:');
    const t = create(s);
    const body = 'y'.repeat(60_000);
    s.updateTicket(builder, { ticket_id: t.id, note: 'grew the body', body });
    const page = s.getEventPage(t.id);
    // The reading is an INDEX — path, bytes and which event. The marker with
    // the digest and the read route is in place where the value was, which is
    // the only copy of it in the response (R-58).
    const entry = page.reading.elided[0]!;
    const marker = valueOf(page.events.find((e) => e.seq === entry.seq)!.payload, entry.path) as { sha256: string; bytes: number; read: string };
    expect(marker.bytes).toBe(entry.bytes);
    const back = s.getEventValue(t.id, entry.seq!, entry.path);
    expect(Buffer.byteLength(back)).toBe(entry.bytes);
    expect(createHash('sha256').update(back).digest('hex')).toBe(marker.sha256);
    s.close();
  });

  it('refuses a path or a seq that names nothing, rather than returning empty', () => {
    const s = new Store(':memory:');
    const t = withNotes(s, 1);
    expect(() => s.getEventValue(t.id, 99_999, 'note')).toThrow(HelmoError);
    expect(() => s.getEventValue(t.id, s.getEvents(t.id)[0]!.seq, 'nothing.here')).toThrow(HelmoError);
    s.close();
  });

  it('resolves a path to the text it was withheld as, and nothing to a path that names nothing', () => {
    expect(valueAtPath({ a: { b: 'x' } }, 'a.b')).toBe('x');
    expect(valueAtPath({ a: ['x'] }, 'a[0]')).toBe('x');
    // A withheld subtree comes back as its JSON — the same text the marker's
    // digest was taken over, so a reader can check what it fetched.
    expect(valueAtPath({ a: { b: 'x' } }, 'a')).toBe('{"b":"x"}');
    expect(valueAtPath({ a: null }, 'a.b')).toBeUndefined();
    expect(valueAtPath({ a: 'x' }, 'nothing')).toBeUndefined();
  });

  it('withholds a large collection of individually small values, which a string cap cannot see', () => {
    // Measured through the first version of this: event 31472 of H-3582 came
    // back at 63,518 bytes because its `diffs.evidence` was 61,068 bytes of
    // items each well under the string cap. Largest-subtree-first is what
    // closes that.
    const event: HelmoEvent = {
      seq: 31_472, ts: '2026-11-03T00:00:00.000Z', ticket_id: 'H-3582', event_type: 'updated', actor: builder,
      payload: {
        note: 'recorded the increment',
        diffs: { status: { from: 'open', to: 'in_progress' }, evidence: { to: Array.from({ length: 120 }, (_, i) => ({ kind: 'file', ref: `/a/path/number/${i}`, note: 'n'.repeat(400) })) } },
      },
    };
    expect(bytes(event)).toBeGreaterThan(EVENT_PAGE_BYTES);
    const bound = boundEvent(event);
    expect(bound.fits).toBe(true);
    expect(bytes(bound.event)).toBeLessThanOrEqual(EVENT_PAGE_BYTES);
    expect(bound.elided.map((e) => e.path)).toEqual(['diffs.evidence.to']);
    expect(bound.elided[0]!.items).toBe(120);
    // The reader still sees what else the increment changed, and its note.
    expect(bound.event.payload['note']).toBe('recorded the increment');
    expect((bound.event.payload['diffs'] as { status: unknown }).status).toEqual({ from: 'open', to: 'in_progress' });
  });

  it('says which event it could not fit rather than reporting a page that fits', () => {
    const s = new Store(':memory:');
    const t = create(s);
    // Weight spread over values each too small to be worth withholding: a
    // marker costs more than it saves below ~700 bytes, so this is the case
    // where elision genuinely runs out of room. It must be stated, not hidden.
    const spread = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`k${i}`, 'v'.repeat(60)]));
    const page = eventPage([{ seq: 1, ts: '2026-11-03T00:00:00.000Z', ticket_id: t.id, event_type: 'updated', actor: builder, payload: spread }]);
    expect(page.reading.over_budget).toEqual([1]);
    expect(page.reading.returned).toBe(1); // still advances; a stalled walk is worse
    expect(page.reading.next_cursor).toBeNull();
    s.close();
  });
});

describe('history under concurrent growth', () => {
  it('shows new events at the cursor a reader has not reached, and never drops an old one', () => {
    const s = new Store(':memory:');
    const t = withNotes(s, 30);
    const first = s.getEventPage(t.id, { limit: 10 });
    const before = s.getEvents(t.id).map((e) => e.seq);
    // Work continues while the reader is mid-walk. Offset paging on a log
    // that grows at the NEWEST end shifts what each cursor points at — the
    // same trade the ticket list already accepts (ARCHIVE_PAGE), and the
    // reason the reading states events_total so a reader can see it moved.
    for (let i = 0; i < 5; i++) s.updateTicket(builder, { ticket_id: t.id, note: `while reading ${i}` });
    const second = s.getEventPage(t.id, { cursor: first.reading.next_cursor!, limit: 10 });
    expect(second.reading.events_total).toBe(first.reading.events_total + 5);
    // Nothing recorded before the walk began has been destroyed or reordered:
    // the walk may repeat an event, which is recoverable, and the log itself
    // is append-only, which is the guarantee that matters.
    expect(s.getEvents(t.id).map((e) => e.seq).slice(0, before.length)).toEqual(before);
    // And the walk still terminates on the grown log.
    let cursor: number | null = 0, pages = 0;
    const seen = new Set<number>();
    while (cursor !== null && pages < 60) {
      const page = s.getEventPage(t.id, { cursor });
      page.events.forEach((e) => seen.add(e.seq));
      cursor = page.reading.next_cursor; pages++;
    }
    expect(cursor).toBeNull();
    expect(seen.size).toBe(s.getEvents(t.id).length);
    s.close();
  });
});
