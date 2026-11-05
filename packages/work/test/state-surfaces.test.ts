/* One current record, four surfaces (R-58, H-3897 cause A).
 *
 * The larger half of the oversized-response incident was never the event log:
 * 145 of the 162 observed spills and 75.2% of their bytes were the ticket's
 * own state, and the weight in it is `body`. Measured over a copy of the
 * record on 2026-11-03: 3,945 tickets, state p50 4,338 bytes, p95 14,491,
 * p99 32,629, max 272,387 — and of the 19 MB that is, 11.4 MB is body, 3.3 MB
 * evidence and 2.1 MB product_acceptance.
 *
 * What these cases hold is the contract that follows, and the part of it that
 * is a JUDGMENT rather than a budget: a body is PAGED, because a document read
 * in order loses nothing to a cursor; any other oversized field is ELIDED to a
 * marker that names it and says how to fetch it; and neither of those decides
 * which end of a 236 KB body is the truth, because that is `brief`'s job — an
 * authored current record, capped on write so it always arrives whole.
 *
 * The negative control matters as much as the budget here. A ticket with no
 * brief must not read as though its first page were authority: the cases below
 * assert that it says `authority: "body"`, `brief: "unrecorded"` and
 * `complete: false`, which is the difference between a page and a silent
 * truncation.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BODY_PAGE_BYTES, bodyPage, eventBudget, EVENT_PAGE_BYTES, EVENT_PAGE_FLOOR_BYTES, RESPONSE_BYTES, STATE_BYTES, STATE_VALUE_BYTES } from '../src/presentation.js';
import { Store } from '../src/store.js';
import { buildServer } from '../src/tools.js';
import { Actor, BRIEF_BYTES, BRIEF_FIELD_MAX, BRIEF_ITEM_MAX, BRIEF_ITEMS_MAX } from '../src/types.js';
import { serveRecord } from './support/served-record.js';
import { CLI_ENTRY } from './support/cli.js';

const mason: Actor = { name: 'mason', kind: 'agent', model: 'claude-opus-5', version: '0.7', session: 'rev:mason' };

/** The measured inline figure from H-3897, used as the ceiling a whole
 *  response must clear. Not a host promise: the true limit sits in the gap
 *  between this and the 53,702-byte smallest result the host replaced. */
const OBSERVED_INLINE_CEILING = 46_695;

const root = mkdtempSync(join(tmpdir(), 'helmo-state-surfaces-'));
const db = join(root, 'helmo.db');
/** The long-bodied ticket, with no brief: the unmigrated case, which is every
 *  ticket on the record this was measured against. */
let longId = '';
/** The same shape with a brief recorded: the migrated case. */
let briefedId = '';
/** An ordinary ticket whose whole state fits, which is 95% of the record. */
let smallId = '';
/** A body with multi-byte characters at the page boundary. */
let unicodeId = '';

/** 236,295 bytes of body is what the real H-3582 carries. The fixture uses
 *  paragraphs rather than one run of filler, because where a page BREAKS is
 *  part of the contract and a body with no line breaks would not test it. */
const paragraph = (n: number) => `Increment ${n}. ${'the account of what was done and why '.repeat(30)}\n\n`;
const longBody = `Objective: the commission, written once and a year stale.\n\n${Array.from({ length: 400 }, (_, i) => paragraph(i)).join('')}Latest: where the work actually stands today.`;

beforeAll(() => {
  const store = new Store(db);
  const long = store.createTicket(mason, {
    title: 'The long-lived ticket whose description outgrew its response',
    body: longBody,
    workstream: 'estate-ui',
    type: 'build',
  });
  longId = long.id;
  // Evidence heavy enough to need eliding on top of a paged body: the real
  // H-3582 carries 31,241 bytes of it, H-952 34,835.
  store.updateTicket(mason, {
    ticket_id: long.id,
    note: 'the evidence a long delivery accumulates',
    evidence: Array.from({ length: 60 }, (_, i) => ({
      kind: 'file' as const,
      // Invented, not copied: this file ships publicly, so the path is a
      // synthetic one of the same length and shape as the real evidence paths
      // it stands for (the same rule test/support/served-record.ts follows).
      ref: `/Users/operator/projects/helmo/packages/work/src/artifact-${i}.ts`,
      note: `what this one demonstrates, at the length these notes actually run to: ${'measured, not guessed. '.repeat(20)}`,
    })),
  });

  const briefed = store.createTicket(mason, {
    title: 'The same work, with its current record written',
    body: longBody,
    workstream: 'estate-ui',
    type: 'build',
  });
  briefedId = briefed.id;
  store.updateTicket(mason, {
    ticket_id: briefed.id,
    note: 'recording the authoritative current record',
    brief: {
      objective: 'Deliver bounded current work context with complete retrievable history.',
      obligations: ['Sole Mason execution; no subagents.', 'No LLM summary may become authority.'],
      acceptance: ['Replay the observed large tickets.', 'Bounded returned bytes.'],
      state: 'Increment 1 landed the bounded history page; increment 2 is the state half.',
      blockers: [],
    },
  });

  smallId = store.createTicket(mason, {
    title: 'An ordinary ticket',
    body: 'Two sentences of description. Nothing here is near any budget.',
    workstream: 'estate-ui',
    type: 'build',
  }).id;

  // Four-byte characters straddling the page boundary, so a cut that split one
  // would corrupt the page rather than merely shorten it.
  unicodeId = store.createTicket(mason, {
    title: 'A body of multi-byte characters',
    body: '🧱'.repeat(BODY_PAGE_BYTES), // 4 bytes each: four pages' worth
    workstream: 'estate-ui',
    type: 'build',
  }).id;
  store.close();
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

function cliEnv() {
  const env = { ...process.env, HELMO_DB: db, HELMO_ACTOR: JSON.stringify(mason) };
  delete env.INSTALLATION_RELEASE;
  return env;
}

function cli(...args: string[]) {
  const done = spawnSync(process.execPath, [...CLI_ENTRY, ...args], {
    cwd: new URL('..', import.meta.url).pathname,
    env: cliEnv(),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (done.status !== 0) throw new Error(`helmo-cli ${args.join(' ')} failed (${done.status}): ${done.stderr}`);
  return done;
}

type Reading = {
  bytes: number; byte_budget: number; revision: number;
  authority: string; brief: string; brief_reconciled: boolean | null; complete: boolean; over_budget: boolean;
  body: { cursor: number; bytes: number; total_bytes: number; next_cursor: number | null; tail_cursor: number; complete: boolean; read: string };
  elided: { path: string; bytes: number; seq?: number }[];
};

async function mcp(args: Record<string, unknown>) {
  const store = new Store(db);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = buildServer(store, mason);
  const client = new Client({ name: 'test-agent', version: '0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const res = await client.callTool({ name: 'helmo_get_ticket', arguments: args });
  const text = (res.content as { text: string }[])[0]!.text;
  await client.close();
  store.close();
  const result = JSON.parse(text).result as Record<string, unknown> & { state_reading: Reading };
  return { text, result };
}

describe('a state response is bounded, and says what it is', () => {
  it('serves a long body as a page inside the budget, with the whole response under the observed ceiling', async () => {
    const { text, result } = await mcp({ ticket_id: longId });
    expect(result.state_reading.bytes).toBeLessThanOrEqual(STATE_BYTES);
    expect(Buffer.byteLength(text)).toBeLessThan(OBSERVED_INLINE_CEILING);
    expect(result.state_reading.body.total_bytes).toBe(Buffer.byteLength(longBody));
    expect(result.state_reading.body.bytes).toBeLessThanOrEqual(BODY_PAGE_BYTES);
    // And it says it is a part, which is the whole difference between a page
    // and a silent truncation.
    expect(result.state_reading.complete).toBe(false);
    expect(result.state_reading.body.complete).toBe(false);
    expect(result.state_reading.body.next_cursor).toBe(result.state_reading.body.bytes);
  });

  it("reports bytes that are exactly what the state serializes to, not an estimate of them", async () => {
    const { result } = await mcp({ ticket_id: longId });
    const { state_reading, ...state } = result;
    expect(state_reading.bytes).toBe(Buffer.byteLength(JSON.stringify(state)));
  });

  it('leaves an ordinary ticket whole, because 95% of the record already fits', async () => {
    const { result } = await mcp({ ticket_id: smallId });
    expect(result.state_reading.complete).toBe(true);
    expect(result.state_reading.body.complete).toBe(true);
    expect(result.state_reading.body.next_cursor).toBeNull();
    expect(result.state_reading.elided).toEqual([]);
    expect(result['body']).toBe('Two sentences of description. Nothing here is near any budget.');
  });

  it('never reports over_budget on the record it was measured against', async () => {
    for (const id of [longId, briefedId, smallId, unicodeId]) {
      const { result } = await mcp({ ticket_id: id });
      expect(result.state_reading.over_budget, id).toBe(false);
    }
  });
});

describe('walking a body loses nothing', () => {
  it('reassembles the whole body byte for byte, with no omissions or duplicates', async () => {
    const pages: string[] = [];
    let cursor: number | null = 0;
    let walked = 0;
    while (cursor !== null && walked < 200) {
      const { result } = await mcp({ ticket_id: longId, body_cursor: cursor });
      // Every page starts exactly where the last one ended: contiguous, so
      // concatenation IS the document and nothing is inferred.
      expect(result.state_reading.body.cursor).toBe(cursor);
      pages.push(result['body'] as string);
      cursor = result.state_reading.body.next_cursor;
      walked++;
    }
    expect(cursor).toBeNull();
    expect(pages.join('')).toBe(longBody);
  });

  it('never splits a multi-byte character, however the page falls', () => {
    const body = '🧱'.repeat(BODY_PAGE_BYTES);
    const pages: string[] = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page = bodyPage('H-1', body, { body_cursor: cursor });
      // A replacement character is what a split four-byte character becomes,
      // and a page that contains one has lost data a cursor cannot recover.
      expect(page.text).not.toContain('�');
      pages.push(page.text);
      cursor = page.reading.next_cursor;
    }
    expect(pages.join('')).toBe(body);
  });

  it('adjusts a cursor that lands inside a character, and says the offset it used', () => {
    const body = '🧱🧱🧱';
    // Byte 1 is inside the first brick.
    const page = bodyPage('H-1', body, { body_cursor: 1 });
    expect(page.reading.cursor).toBe(4);
    expect(page.text).toBe('🧱🧱');
  });

  it('breaks a page at a line boundary where one is near the end of the window', () => {
    const body = `${'a'.repeat(11_000)}\n${'b'.repeat(5_000)}`;
    const page = bodyPage('H-1', body, {});
    expect(page.text.endsWith('\n')).toBe(true);
    expect(page.reading.bytes).toBe(11_001);
    expect(page.reading.next_cursor).toBe(11_001);
  });

  it('terminates even when the limit is smaller than one character', () => {
    const page = bodyPage('H-1', '🧱🧱', { body_limit: 1 });
    expect(page.reading.bytes).toBe(4);
    expect(page.reading.next_cursor).toBe(4);
  });

  it('answers a cursor past the end with an empty terminating page, not a refusal', () => {
    const page = bodyPage('H-1', 'short', { body_cursor: 9_999 });
    expect(page.text).toBe('');
    expect(page.reading.next_cursor).toBeNull();
    expect(page.reading.cursor).toBe(5);
  });

  it('offers a tail cursor that lands on the last page of a long body', async () => {
    const { result } = await mcp({ ticket_id: longId });
    const tail = await mcp({ ticket_id: longId, body_cursor: result.state_reading.body.tail_cursor });
    expect(tail.result.state_reading.body.next_cursor).toBeNull();
    expect(tail.result['body'] as string).toContain('where the work actually stands today');
  });
});

describe('where the authority is', () => {
  it('says the body is the authority, and that no current record was written, when there is none', async () => {
    const { result } = await mcp({ ticket_id: longId });
    expect(result['brief']).toBeNull();
    expect(result.state_reading.authority).toBe('body');
    expect(result.state_reading.brief).toBe('unrecorded');
    expect(result.state_reading.brief_reconciled).toBeNull();
    // Together with complete:false, this is what stops a first page becoming
    // authority by accident — the response states that it is not the whole
    // authority and gives the cursor that is.
    expect(result.state_reading.complete).toBe(false);
  });

  it('serves a recorded brief whole, inside the response, alongside a paged body', async () => {
    const { result } = await mcp({ ticket_id: briefedId });
    const brief = result['brief'] as Record<string, unknown>;
    expect(result.state_reading.authority).toBe('brief');
    expect(result.state_reading.brief).toBe('recorded');
    expect(brief['author']).toBe('mason');
    expect(brief['obligations']).toEqual(['Sole Mason execution; no subagents.', 'No LLM summary may become authority.']);
    // The body of this ticket is identical to the unbriefed one, so the brief
    // is what the reader gained — and it arrived complete while the body did
    // not.
    expect(result.state_reading.body.complete).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(brief))).toBeLessThanOrEqual(BRIEF_BYTES);
  });

  it('is never derived from a body: no ticket gains a brief by being read', async () => {
    const before = await mcp({ ticket_id: longId });
    expect(before.result['brief']).toBeNull();
    const again = await mcp({ ticket_id: longId, body_cursor: 0 });
    expect(again.result['brief']).toBeNull();
  });

  it('says the brief is unreconciled once the ticket is written to without it', async () => {
    const store = new Store(db);
    const fresh = store.createTicket(mason, { title: 'reconciliation', body: 'short', workstream: 'estate-ui', type: 'build' });
    store.updateTicket(mason, {
      ticket_id: fresh.id, note: 'the current record',
      brief: { objective: 'o', state: 's' },
    });
    store.close();
    const recorded = await mcp({ ticket_id: fresh.id });
    expect(recorded.result.state_reading.brief_reconciled).toBe(true);

    const after = new Store(db);
    after.updateTicket(mason, { ticket_id: fresh.id, note: 'work happened and the brief was not touched' });
    after.close();
    const stale = await mcp({ ticket_id: fresh.id });
    expect(stale.result.state_reading.brief_reconciled).toBe(false);
    // Still the authority — it is the only authored current record there is —
    // but the reader is told it may not account for the latest work.
    expect(stale.result.state_reading.authority).toBe('brief');
  });

  it('refuses a brief that would not fit a response, rather than storing a truncated one', () => {
    const store = new Store(db);
    const t = store.createTicket(mason, { title: 'ceilings', body: 'x', workstream: 'estate-ui', type: 'build' });
    const call = (brief: Record<string, unknown>) =>
      () => store.updateTicket(mason, { ticket_id: t.id, note: 'n', brief: brief as never });
    expect(call({ objective: 'o', state: 'a'.repeat(BRIEF_FIELD_MAX + 1) })).toThrow(/ceiling is 1200/);
    expect(call({ objective: 'o', state: 's', obligations: ['a'.repeat(BRIEF_ITEM_MAX + 1)] })).toThrow(/ceiling is 400/);
    expect(call({ objective: 'o', state: 's', acceptance: Array.from({ length: BRIEF_ITEMS_MAX + 1 }, () => 'x') })).toThrow(/ceiling is 20/);
    expect(call({ objective: '', state: 's' })).toThrow(/brief.objective is required/);
    expect(call({ objective: 'o', state: '' })).toThrow(/brief.state is required/);
    expect(call({ objective: 'o', state: 's', author: 'someone else' })).toThrow(/Helmo's to record/);
    // The binding one: twenty maximum-length obligations and two maximum
    // paragraphs multiply well past the whole-brief ceiling.
    expect(call({
      objective: 'o'.repeat(BRIEF_FIELD_MAX), state: 's'.repeat(BRIEF_FIELD_MAX),
      obligations: Array.from({ length: BRIEF_ITEMS_MAX }, () => 'g'.repeat(BRIEF_ITEM_MAX)),
      acceptance: Array.from({ length: BRIEF_ITEMS_MAX }, () => 'a'.repeat(BRIEF_ITEM_MAX)),
    })).toThrow(/bytes; the ceiling is 8000/);
    expect(store.getTicket(t.id).brief).toBeNull();
    store.close();
  });

  it('keeps the brief it replaced in the history, so the discharged version is auditable', () => {
    const store = new Store(db);
    const t = store.createTicket(mason, { title: 'replacement', body: 'x', workstream: 'estate-ui', type: 'build' });
    store.updateTicket(mason, { ticket_id: t.id, note: 'first', brief: { objective: 'first objective', state: 'starting', obligations: ['hold this'] } });
    store.updateTicket(mason, { ticket_id: t.id, note: 'second', brief: { objective: 'first objective', state: 'moved on', obligations: [] } });
    expect(store.getTicket(t.id).brief?.state).toBe('moved on');
    expect(store.getTicket(t.id).brief?.obligations).toEqual([]);
    const diffs = store.getEvents(t.id).map((e) => (e.payload as { diffs?: Record<string, { from: unknown; to: unknown }> }).diffs?.['brief']).filter(Boolean);
    expect(diffs).toHaveLength(2);
    // The discharged obligation is in the log even though it is gone from the
    // current record, which is the whole trade the brief makes.
    expect(JSON.stringify(diffs[1]!.from)).toContain('hold this');
    store.close();
  });

  it('refuses a brief on a closed ticket: a terminal ticket has no live obligations', () => {
    const store = new Store(db);
    const t = store.createTicket(mason, { title: 'terminal', body: 'x', workstream: 'estate-ui', type: 'build' });
    store.updateTicket(mason, {
      ticket_id: t.id, note: 'done', status: 'done',
      evidence: [{ kind: 'file', ref: '/tmp/x' }],
      completion_account: { category: 'maintenance', summary: 'closed it' },
    });
    expect(() => store.updateTicket(mason, { ticket_id: t.id, note: 'n', brief: { objective: 'o', state: 's' } })).toThrow();
    store.close();
  });
});

describe('a field too large to serve is withheld, named, and fetchable', () => {
  it('elides a heavy evidence array rather than dropping the budget on the floor', async () => {
    const { result } = await mcp({ ticket_id: longId });
    expect(result.state_reading.elided.length).toBeGreaterThan(0);
    const withheld = result.state_reading.elided[0]!;
    expect(withheld.path).toMatch(/^evidence/);
    expect(withheld.bytes).toBeGreaterThan(0);
    // Keys are never touched, so a reader still knows the ticket HAS evidence.
    expect(result).toHaveProperty('evidence');
  });

  it('prints a withheld value whole through the command on its own marker', async () => {
    const { result } = await mcp({ ticket_id: longId });
    // The marker in place, which is the one carrying the digest and the route.
    const marker = result['evidence'] as { path: string; sha256: string; read: string };
    // Run as it is written, less the program name the test supplies itself.
    const printed = cli(...marker.read.split(' ').slice(1)).stdout;
    expect(printed.length).toBeGreaterThan(0);
    const { createHash } = await import('node:crypto');
    expect(createHash('sha256').update(printed).digest('hex')).toBe(marker.sha256);
  });

  it('prints a long body whole on stdout, where no response budget applies', async () => {
    const { result } = await mcp({ ticket_id: longId });
    const argv = result.state_reading.body.read.split(' ').slice(1);
    expect(cli(...argv).stdout).toBe(longBody);
  });

  it('refuses a hand-spelled state path rather than answering a different question', () => {
    expect(() => cli('get', '--ticket', longId, '--state-field', 'evidenec')).toThrow(/nothing at state path/);
  });

  it('never elides the brief, the body, or what says which ticket this is', async () => {
    const { result } = await mcp({ ticket_id: briefedId });
    for (const path of result.state_reading.elided) {
      expect(path.path).not.toMatch(/^(brief|body|id|ref|title|status)\b/);
    }
    expect(typeof result['body']).toBe('string');
    expect((result['brief'] as Record<string, unknown>)['objective']).toBe('Deliver bounded current work context with complete retrievable history.');
  });

  it('leaves every value under the cap alone, which is every note the record holds', async () => {
    const { result } = await mcp({ ticket_id: smallId });
    expect(result.state_reading.elided).toEqual([]);
    // 193,550 strings measured across the record: p99 335 bytes, longest
    // 8,316. The cap sits above all of them on purpose.
    expect(STATE_VALUE_BYTES).toBeGreaterThan(8_316);
  });
});

describe('the four surfaces agree about what the state is', () => {
  it('serves the same page and the same reading through the MCP tool and the CLI', async () => {
    const tool = await mcp({ ticket_id: longId });
    const out = JSON.parse(cli('get', '--ticket', longId).stdout) as { body: string; state_reading: Reading };
    expect(out.body).toBe(tool.result['body']);
    expect(out.state_reading.body.total_bytes).toBe(tool.result.state_reading.body.total_bytes);
    expect(out.state_reading.body.next_cursor).toBe(tool.result.state_reading.body.next_cursor);
    expect(out.state_reading.authority).toBe(tool.result.state_reading.authority);
  });

  it('continues at the same offsets through the CLI as through the tool', async () => {
    const first = await mcp({ ticket_id: longId });
    const cursor = first.result.state_reading.body.next_cursor!;
    const second = await mcp({ ticket_id: longId, body_cursor: cursor });
    const out = JSON.parse(cli('get', '--ticket', longId, '--body-cursor', String(cursor)).stdout) as { body: string };
    expect(out.body).toBe(second.result['body']);
  });

  it('serves the same page and reading through the API the dashboard reads', async () => {
    const tool = await mcp({ ticket_id: longId });
    const served = await serveRecord(db);
    try {
      const res = await fetch(`${served.origin}/api/v1/work/tickets/${longId}`);
      const { data } = (await res.json()) as { data: { ticket: { body: string; brief: unknown }; state_reading: Reading } };
      expect(data.ticket.body).toBe(tool.result['body']);
      expect(data.state_reading.body.total_bytes).toBe(tool.result.state_reading.body.total_bytes);
      expect(data.state_reading.authority).toBe('body');
      expect(data.ticket.brief).toBeNull();
      // And the API continues on the same cursor the dashboard sends.
      const more = await fetch(`${served.origin}/api/v1/work/tickets/${longId}?body_cursor=${data.state_reading.body.next_cursor}`);
      const { data: next } = (await more.json()) as { data: { ticket: { body: string }; state_reading: Reading } };
      expect(next.state_reading.body.cursor).toBe(data.state_reading.body.next_cursor);
      expect(data.ticket.body + next.ticket.body).toBe(longBody.slice(0, Buffer.byteLength(data.ticket.body + next.ticket.body)));
    } finally {
      served.view.kill();
    }
  });

  it('serves the brief through the API, so the human view reads the same current record', async () => {
    const served = await serveRecord(db);
    try {
      const res = await fetch(`${served.origin}/api/v1/work/tickets/${briefedId}`);
      const { data } = (await res.json()) as { data: { ticket: { brief: { objective: string; author: string } }; state_reading: Reading } };
      expect(data.state_reading.authority).toBe('brief');
      expect(data.ticket.brief.author).toBe('mason');
      expect(data.ticket.brief.objective).toBe('Deliver bounded current work context with complete retrievable history.');
    } finally {
      served.view.kill();
    }
  });
});

describe('the whole response, not each half of it', () => {
  /* The failure this case exists for was measured on the real record and NOT
   * caught by either budget: 20,000 state plus 24,000 log is 44,000, under the
   * 46,695 observed served — and the two READINGS were outside both figures.
   * On the heaviest ticket `history_reading.elided` alone was 10,712 bytes,
   * 17 whole copies of markers already in place in the same response, and six
   * of the seven heaviest tickets came back over the ceiling.
   *
   * So the fixture is a page where EVERY event is elidable: twenty markers in
   * one page is the worst case the contract can produce, and if the readings
   * are an index rather than a second copy, even that fits. */
  it('fits a history read whose every event was elided, which is what the budgets alone missed', async () => {
    const store = new Store(db);
    const t = store.createTicket(mason, { title: 'every event elidable', body: longBody, workstream: 'estate-ui', type: 'build' });
    for (let i = 0; i < 25; i++) {
      // A body rewrite is the event shape that produces a marker, because the
      // diff carries the whole old and new body.
      store.updateTicket(mason, { ticket_id: t.id, note: `rewrite ${i}`, body: `revision ${i}\n${'b'.repeat(40_000)}` });
    }
    store.close();

    const { text, result } = await mcp({ ticket_id: t.id, format: 'history' });
    const history = result['history_reading'] as { elided: { path: string; bytes: number; seq?: number }[]; bytes: number; byte_budget: number };
    expect(history.elided.length).toBeGreaterThanOrEqual(20);
    expect(Buffer.byteLength(text)).toBeLessThan(OBSERVED_INLINE_CEILING);
    // The log's budget is what the state left it, clamped to a full page:
    // state plus log plus BOTH readings never exceeds the whole-response
    // ceiling, which is the invariant two independent budgets could not state.
    const spent = Buffer.byteLength(JSON.stringify({
      ...Object.fromEntries(Object.entries(result).filter(([k]) => !['events', 'history_reading'].includes(k))),
    }));
    // `eventBudget` is the first estimate and the most the log can be given;
    // the trim only ever lowers it, so this is the relation that holds whether
    // or not the trim ran.
    expect(history.byte_budget).toBeLessThanOrEqual(eventBudget(spent));
    expect(history.byte_budget).toBeGreaterThanOrEqual(EVENT_PAGE_FLOOR_BYTES);
    expect(spent + history.bytes).toBeLessThanOrEqual(RESPONSE_BYTES);
    // The index names what is missing and where, and nothing more: the marker
    // with the digest and the read command is in place inside the event.
    for (const entry of history.elided) {
      expect(Object.keys(entry).sort()).toEqual(['bytes', 'path', 'seq']);
    }
    // A reading that cost as much as the page it describes is the defect.
    expect(Buffer.byteLength(JSON.stringify(history.elided))).toBeLessThan(history.bytes / 4);
  });

  /* The third thing that got this wrong, and the one no budget inside the
   * store could have caught: the MCP envelope serializes with
   * `JSON.stringify(body, null, 1)`. On the heaviest real response that
   * indentation was 8,881 bytes — so the store measured a response inside its
   * budget and the host received one 2,186 bytes over the ceiling. The
   * surface now measures its OWN text and lowers the store's ceiling by what
   * it finds. This case is what stops that regressing. */
  it('accounts for its own pretty-printing, which no compact measurement can see', async () => {
    const store = new Store(db);
    const t = store.createTicket(mason, { title: 'inflation', body: longBody, workstream: 'estate-ui', type: 'build' });
    // Deep, wide structure is where indentation costs most: one line and one
    // indent per element, which is what an evidence list of sixty is.
    for (let i = 0; i < 25; i++) {
      store.updateTicket(mason, {
        ticket_id: t.id,
        note: `rewrite ${i}`,
        body: `revision ${i}\n${'b'.repeat(40_000)}`,
        evidence: Array.from({ length: 12 }, (_, n) => ({ kind: 'file' as const, ref: `/some/path/artifact-${i}-${n}.ts`, note: 'what this one demonstrates, at the length these notes run to.' })),
      });
    }
    store.close();

    const { text, result } = await mcp({ ticket_id: t.id, format: 'history' });
    const served = Buffer.byteLength(text);
    const compact = Buffer.byteLength(JSON.stringify(result));
    // The inflation is real and large: if it were not, this case would be
    // asserting nothing.
    expect(served - compact).toBeGreaterThan(2_000);
    // And the thing that arrives is what fits, which is the only invariant
    // that was ever worth stating.
    expect(served).toBeLessThan(OBSERVED_INLINE_CEILING);
  });

  it('divides one budget between the halves rather than adding two', () => {
    // A light state leaves the log its whole page; a heavy one takes from it;
    // and neither can starve the log below the floor.
    expect(eventBudget(2_000)).toBe(EVENT_PAGE_BYTES);
    expect(eventBudget(25_000)).toBe(RESPONSE_BYTES - 25_000);
    expect(eventBudget(RESPONSE_BYTES)).toBe(EVENT_PAGE_FLOOR_BYTES);
  });

  it('indexes a withheld state field without copying its marker', async () => {
    const { result } = await mcp({ ticket_id: longId });
    for (const entry of result.state_reading.elided) {
      expect(Object.keys(entry).sort()).toEqual(['bytes', 'path']);
    }
    // And the marker itself, whole, is where the field was.
    const evidence = result['evidence'] as { elided?: boolean; read?: string; sha256?: string };
    expect(evidence.elided).toBe(true);
    expect(evidence.read).toContain('--state-field evidence');
    expect(typeof evidence.sha256).toBe('string');
  });
});

describe('a record that moves under a reader', () => {
  it('reports the revision, so a reader paging a long body can tell that it moved', async () => {
    const store = new Store(db);
    const t = store.createTicket(mason, { title: 'moving', body: longBody, workstream: 'estate-ui', type: 'build' });
    store.close();
    const first = await mcp({ ticket_id: t.id });
    const before = first.result.state_reading.revision;

    const writer = new Store(db);
    writer.updateTicket(mason, { ticket_id: t.id, note: 'the body grew mid-walk', body: `${longBody}\n\nand more` });
    writer.close();

    const second = await mcp({ ticket_id: t.id, body_cursor: first.result.state_reading.body.next_cursor });
    expect(second.result.state_reading.revision).toBeGreaterThan(before);
    // The reading's own total moves with it rather than reporting the length
    // the walk started on, so a reader comparing the two sees the growth.
    expect(second.result.state_reading.body.total_bytes).toBeGreaterThan(first.result.state_reading.body.total_bytes);
  });
});
