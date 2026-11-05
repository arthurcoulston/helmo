/* One history, three surfaces (R-58, H-3897).
 *
 * The MCP tool, the CLI and the API each used to answer "what is this
 * ticket's history" by serving the whole log themselves. Three independent
 * answers is how one of them ends up wrong, and it is the reason the ticket
 * asks for the human view and the agent-facing output to read the SAME
 * contract. These cases hold them to it on a replay of the record that found
 * the defect.
 *
 * The replay is H-3582's measured profile: 132 events, 12,020,662 bytes in
 * total, and one `updated` event of 476,798 bytes. Served whole on 2026-10-30
 * that came back as a failed tool call — no preview to recover from — which is
 * why the assertions are about bytes and about what the reading SAYS, not
 * about the page being pleasant to read.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EVENT_PAGE_BYTES, STATE_BYTES } from '../src/presentation.js';
import { Store } from '../src/store.js';
import { buildServer } from '../src/tools.js';
import { Actor } from '../src/types.js';
import { serveRecord } from './support/served-record.js';
import { CLI_ENTRY } from './support/cli.js';

const mason: Actor = { name: 'mason', kind: 'agent', model: 'claude-opus-5', version: '0.7', session: 'rev:mason' };

/** The smallest result the host replaced rather than served inline was 53,702
 *  bytes, and the largest it served was 46,695 (H-3897). The true limit sits
 *  in that gap and is token-based, so no number here is a host promise — this
 *  is the measured inline figure, used as the ceiling a page must clear. */
const OBSERVED_INLINE_CEILING = 46_695;

const root = mkdtempSync(join(tmpdir(), 'helmo-history-surfaces-'));
const db = join(root, 'helmo.db');
let ticketId = '';

/** H-3582's shape, not its text: enough events, one of them past every
 *  budget, so each surface is asked the question that used to fail. */
beforeAll(() => {
  const store = new Store(db);
  const t = store.createTicket(mason, {
    title: 'Deliver the maintained agent evaluation system',
    body: 'Goal: the long-lived ticket whose history outgrew its response.',
    workstream: 'estate-ui',
    type: 'build',
  });
  ticketId = t.id;
  for (let i = 0; i < 131; i++) {
    // Most increments are an ordinary note; a handful rewrite the body, which
    // is what put 476,798 bytes into one event on the real record.
    if (i % 20 === 19) store.updateTicket(mason, { ticket_id: t.id, note: `increment ${i} rewrote the brief`, body: `revision ${i}\n${'b'.repeat(90_000)}` });
    else store.updateTicket(mason, { ticket_id: t.id, note: `increment ${i}: ${'n'.repeat(600)}` });
  }
  store.close();
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The CLI as a child process, because what this asserts is the contract the
 *  CLI SERVES and an in-process call would not exercise its flag handling.
 *  INSTALLATION_RELEASE is dropped deliberately: when it is set, every verb
 *  from a tree that is not the pinned release is refused, and this suite runs
 *  from the tree under test. */
function cliEnv() {
  const env = { ...process.env, HELMO_DB: db, HELMO_ACTOR: JSON.stringify(mason) };
  delete env.INSTALLATION_RELEASE;
  return env;
}

function run(...args: string[]) {
  return spawnSync(process.execPath, [...CLI_ENTRY, ...args], {
    cwd: new URL('..', import.meta.url).pathname,
    env: cliEnv(),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function cli(...args: string[]) {
  const done = run(...args);
  if (done.status !== 0) throw new Error(`helmo-cli ${args.join(' ')} failed (${done.status}): ${done.stderr}`);
  return done;
}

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
  return { text, result: JSON.parse(text).result as { events: { seq: number }[]; history_reading: Record<string, unknown> } };
}

describe('replaying the ticket whose history could not be served', () => {
  it('serves the 12 MB log as a page inside the event budget, and says what it is a page of', async () => {
    const { result } = await mcp({ ticket_id: ticketId, format: 'history' });
    expect(Buffer.byteLength(JSON.stringify(result.events))).toBeLessThanOrEqual(EVENT_PAGE_BYTES);
    expect(result.history_reading['bytes']).toBeLessThanOrEqual(EVENT_PAGE_BYTES);
    expect(result.history_reading['events_total']).toBe(132);
    // And it says so, rather than looking like the whole log.
    expect(result.history_reading['complete']).toBe(false);
    expect(result.history_reading['next_cursor']).not.toBeNull();
  });

  it('walks the whole 132-event log to the end, every page inside the event budget', async () => {
    const seen = new Set<number>();
    let cursor: unknown = 0;
    let pages = 0;
    while (cursor !== null && pages < 200) {
      const { result } = await mcp({ ticket_id: ticketId, format: 'history', cursor });
      expect(Buffer.byteLength(JSON.stringify(result.events))).toBeLessThanOrEqual(EVENT_PAGE_BYTES);
      result.events.forEach((e) => seen.add(e.seq));
      cursor = result.history_reading['next_cursor'];
      pages++;
    }
    expect(cursor).toBeNull();
    expect(seen.size).toBe(132);
  });

  /* This case held the remaining half of the remedy open while only the log
   * was bounded: it asserted that a `history` read of this ticket was STILL
   * over the host's inline ceiling, because the response also carried the
   * ticket's unbounded `body` — cause A in H-3897's findings, 145 of the 162
   * observed spills and 75.2% of their bytes.
   *
   * Increment 2 bounds the state, so the same measurement now reads the other
   * way, and this is the case that says the WHOLE response fits: both halves
   * of one read, state and log together, inside the one ceiling that was ever
   * observed to serve. */
  it('serves the whole oversized read — state and log together — inside the observed ceiling', async () => {
    const { text, result } = await mcp({ ticket_id: ticketId, format: 'history' });
    expect(Buffer.byteLength(text)).toBeLessThan(OBSERVED_INLINE_CEILING);
    // Each half inside its own budget, so neither can grow into the other's.
    expect(result.history_reading['bytes']).toBeLessThanOrEqual(EVENT_PAGE_BYTES);
    expect(result.state_reading['bytes']).toBeLessThanOrEqual(STATE_BYTES);
    const state = await mcp({ ticket_id: ticketId });
    expect(Buffer.byteLength(state.text)).toBeLessThan(OBSERVED_INLINE_CEILING);
    // And it says what it is a part of, rather than looking like the whole.
    expect(state.result.state_reading['complete']).toBe(false);
    // The fixture's body is larger than the whole state budget, so it can
    // only have arrived as a page — which is the thing being asserted.
    expect(state.result.state_reading['body']['total_bytes']).toBeGreaterThan(STATE_BYTES);
    expect(state.result.state_reading['body']['next_cursor']).not.toBeNull();
  });

  it('leaves a state read free of the history fields, so an old client reading it is unaffected', async () => {
    const { result } = await mcp({ ticket_id: ticketId });
    expect(result).not.toHaveProperty('events');
    expect(result).not.toHaveProperty('history_reading');
  });
});

describe('the three surfaces agree about what the history is', () => {
  it('serves the same page through the MCP tool and the CLI', async () => {
    const tool = await mcp({ ticket_id: ticketId, format: 'history' });
    const out = JSON.parse(cli('get', '--ticket', ticketId, '--history').stdout) as {
      events: { seq: number }[]; history_reading: Record<string, unknown>;
    };
    expect(out.events.map((e) => e.seq)).toEqual(tool.result.events.map((e) => e.seq));
    expect(out.history_reading).toEqual(tool.result.history_reading);
  });

  it('continues from the same cursor on the CLI as in the tool', async () => {
    const first = JSON.parse(cli('get', '--ticket', ticketId, '--history').stdout) as { history_reading: { next_cursor: number } };
    const second = JSON.parse(cli('get', '--ticket', ticketId, '--history', '--cursor', String(first.history_reading.next_cursor)).stdout) as { events: { seq: number }[] };
    const tool = await mcp({ ticket_id: ticketId, format: 'history', cursor: first.history_reading.next_cursor });
    expect(second.events.map((e) => e.seq)).toEqual(tool.result.events.map((e) => e.seq));
  });

  it('prints an elided value whole on stdout, where no response budget applies', async () => {
    const { result } = await mcp({ ticket_id: ticketId, format: 'history' });
    const elided = (result.history_reading['elided'] as { path: string; bytes: number; sha256: string }[]).at(0);
    expect(elided).toBeDefined();
    const seq = result.events.find((e) => {
      const payload = (e as unknown as { payload: Record<string, unknown> }).payload;
      return JSON.stringify(payload).includes('"elided":true');
    })!.seq;
    const printed = cli('get', '--ticket', ticketId, '--event', String(seq), '--field', elided!.path).stdout;
    expect(Buffer.byteLength(printed)).toBe(elided!.bytes);
    // Raw on stdout, not wrapped in the JSON envelope every other command
    // uses: the point of this route is a value too big to put in a response.
    expect(printed.startsWith('{')).toBe(false);
  });

  it('serves the same page on the API route the dashboard reads', async () => {
    const { view, origin } = await serveRecord(db);
    try {
      const page = await (await fetch(`${origin}/api/v1/work/tickets/${ticketId}`)).json() as {
        data: { events: { seq: number }[]; history_reading: { next_cursor: number; events_total: number } };
      };
      const tool = await mcp({ ticket_id: ticketId, format: 'history' });
      expect(page.data.events.map((e) => e.seq)).toEqual(tool.result.events.map((e) => e.seq));
      expect(page.data.history_reading.events_total).toBe(132);
      // The dashboard's continuation is the same cursor, on the same query
      // parameter the archive already uses.
      const older = await (await fetch(`${origin}/api/v1/work/tickets/${ticketId}?cursor=${page.data.history_reading.next_cursor}`)).json() as {
        data: { events: { seq: number }[] };
      };
      const toolOlder = await mcp({ ticket_id: ticketId, format: 'history', cursor: page.data.history_reading.next_cursor });
      expect(older.data.events.map((e) => e.seq)).toEqual(toolOlder.result.events.map((e) => e.seq));
    } finally {
      view.kill();
    }
  }, 60_000);

  it('refuses half of the --event/--field pair rather than guessing', () => {
    const half = run('get', '--ticket', ticketId, '--event', '3');
    expect(half.status).not.toBe(0);
    expect(half.stderr + half.stdout).toContain('read together');
  });
});
