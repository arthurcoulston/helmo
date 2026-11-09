// The recent-work survey (GP H-2710): selection by time before grouping,
// tie order and continuation, the outcome/title fallback, unattached work, and
// counts that say truthfully what a page leaves out — read through the real
// MCP tool, because that response is what a loop actually receives.
import Database from 'better-sqlite3';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Store } from '../src/store.js';
import { buildServer } from '../src/tools.js';
import { installation } from '../src/install.js';
import { Actor } from '../src/types.js';

const planner: Actor = { name: 'planner', kind: 'orchestrator', model: 'fixture', version: '1' };
const worker: Actor = { name: 'builder', kind: 'agent', model: 'fixture', version: '1', session: 'rev:builder' };
const clients: Client[] = [];
const stores: Store[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fresh() {
  const root = mkdtempSync(join(tmpdir(), 'helmo-survey-')); roots.push(root);
  const target = installation({ HELMO_HOME: root, HELMO_DB: join(root, 'helmo.db'), HELMO_INSTALLATION: 'test.survey' });
  const store = new Store(target.db, target); stores.push(store);
  return { store, root, db: target.db };
}

async function connect(store: Store, actor: Actor = worker) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'survey-test', version: '1' }); clients.push(client);
  await Promise.all([buildServer(store, actor).connect(serverSide), client.connect(clientSide)]);
  return client;
}

async function survey(client: Client, args: Record<string, unknown> = {}) {
  const reply = await client.callTool({ name: 'helmo_recent_work', arguments: args });
  const data = JSON.parse((reply.content as { text: string }[])[0].text);
  if (reply.isError) throw new Error(data.error);
  expect(data.installation).toBe('test.survey');
  return data.result;
}

/** Set the stored facts a selection reads, at exact instants. The store
 *  stamps these from its own clock, so the boundary cases are set directly. */
function stamp(dbPath: string, id: string, fields: Record<string, unknown>) {
  const db = new Database(dbPath);
  try {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE tickets SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
      .run(...keys.map((k) => (k === 'completion_account' && fields[k] ? JSON.stringify(fields[k]) : fields[k])), id);
  } finally {
    db.close();
  }
}

const account = (summary: string) => ({ category: 'feature', summary, author: 'builder', recorded_at: '2026-11-01T00:00:00.000Z' });

function file(store: Store, title: string) {
  return store.createTicket(planner, { title, body: 'A long body the survey must never carry. '.repeat(40), workstream: 'test', type: 'build' }).id;
}

function done(dbPath: string, id: string, at: string, project: string | null, summary: string | null) {
  stamp(dbPath, id, { status: 'done', closed_at: at, updated_at: at, project, completion_account: summary ? account(summary) : null });
}

it('selects the newest closes by time before grouping, keeps unattached work and falls back to the title explicitly', async () => {
  const { store, db } = fresh();
  // A high-priority ticket closed long ago must not outrank recent work.
  const old = file(store, 'Old urgent work'); stamp(db, old, { priority: 0 });
  done(db, old, '2026-09-01T00:00:00.000Z', 'R-1', 'Old outcome.');
  const a = file(store, 'Recent attached'); done(db, a, '2026-11-08T03:00:00.000Z', 'R-2', 'The page now takes a deposit.');
  const b = file(store, 'Recent unattached without an account'); done(db, b, '2026-11-08T02:00:00.000Z', null, null);
  const c = file(store, 'Another in R-2'); done(db, c, '2026-11-08T01:00:00.000Z', 'R-2', 'The reply names the project.');
  const live = file(store, 'Still open');

  const result = await survey(await connect(store), { limit: 3 });
  expect(result.mode).toBe('completed');
  expect(result.matched).toBe(4);
  expect(result.returned).toBe(3);
  expect(result.omitted_older).toBe(1);
  // Groups follow their newest ticket; the old R-1 close is outside the page.
  expect(result.groups.map((g: any) => g.project)).toEqual(['R-2', 'unattached']);
  expect(result.groups[0].lines).toEqual([`${a} The page now takes a deposit.`, `${c} The reply names the project.`]);
  expect(result.groups[1].lines).toEqual([`${b} title: Recent unattached without an account`]);
  expect(result.window).toEqual({ since: null, newest: '2026-11-08T03:00:00.000Z', oldest: '2026-11-08T01:00:00.000Z' });
  expect(JSON.stringify(result)).not.toContain('A long body');
  expect(JSON.stringify(result)).not.toContain(live);
});

it('breaks ties on the instant by ticket number and continues without repeats or gaps', async () => {
  const { store, db } = fresh();
  const at = '2026-11-08T00:00:00.000Z';
  const ids = Array.from({ length: 5 }, (_, i) => file(store, `Same instant ${i}`));
  for (const id of ids) done(db, id, at, 'R-9', null);
  const client = await connect(store);
  const seen: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await survey(client, { limit: 2, ...(cursor ? { cursor } : {}) });
    expect(page.matched).toBe(5);
    seen.push(...page.groups.flatMap((g: any) => g.lines.map((l: string) => l.split(' ')[0])));
    expect(page.omitted_older).toBe(5 - seen.length);
    cursor = page.next_cursor ?? undefined;
    pages += 1;
  } while (cursor);
  expect(pages).toBe(3);
  expect(seen).toEqual([...ids].reverse());
});

it('reports a page that holds everything as complete, and bounds since and limit truthfully', async () => {
  const { store, db } = fresh();
  const a = file(store, 'Before the window'); done(db, a, '2026-11-01T00:00:00.000Z', null, null);
  const b = file(store, 'Inside the window'); done(db, b, '2026-11-05T00:00:00.000Z', null, 'Inside.');
  const client = await connect(store);
  const result = await survey(client, { since: '2026-11-02T00:00:00Z', limit: 100 });
  expect(result.window.since).toBe('2026-11-02T00:00:00.000Z');
  expect(result).toMatchObject({ matched: 1, returned: 1, omitted_older: 0, next_cursor: null, limit: 100 });
  await expect(survey(client, { limit: 101 })).rejects.toThrow();
  await expect(survey(client, { since: 'yesterday' })).rejects.toThrow(/not an instant/);
  await expect(survey(client, { cursor: 'nonsense' })).rejects.toThrow(/not a survey cursor/);
});

it('surveys changes of any status with their state, and never treats a cancellation as a completion', async () => {
  const { store, db } = fresh();
  const working = file(store, 'Being built');
  store.updateTicket(worker, { ticket_id: working, status: 'in_progress', note: 'Claimed.' });
  stamp(db, working, { updated_at: '2026-11-08T05:00:00.000Z' });
  const dropped = file(store, 'Dropped'); stamp(db, dropped, { status: 'cancelled', closed_at: '2026-11-08T04:00:00.000Z', updated_at: '2026-11-08T04:00:00.000Z' });
  const closed = file(store, 'Closed'); done(db, closed, '2026-11-08T03:00:00.000Z', null, 'It works.');
  const client = await connect(store);

  const changed = await survey(client, { mode: 'changed', since: '2026-11-08T00:00:00Z' });
  expect(changed.groups[0].lines).toEqual([
    `${working} [in_progress builder] title: Being built`,
    `${dropped} [cancelled] title: Dropped`,
    `${closed} [done] It works.`,
  ]);
  const completed = await survey(client, {});
  expect(completed.groups.flatMap((g: any) => g.lines)).toEqual([`${closed} It works.`]);
});

it('names roadmap projects once per group from the scoped roadmap, and reports an unreadable roadmap without failing', async () => {
  const { store, db, root } = fresh();
  const roadmapPath = join(root, 'roadmap.db');
  const roadmap = new Database(roadmapPath);
  roadmap.exec("CREATE TABLE projects (id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL); INSERT INTO projects VALUES ('R-2', 'Take deposits', 'Active');");
  roadmap.close();
  store.setDeliveryScope(planner, roadmapPath);
  const a = file(store, 'One'); done(db, a, '2026-11-08T03:00:00.000Z', 'R-2', null);
  const b = file(store, 'Two'); done(db, b, '2026-11-08T02:00:00.000Z', 'R-404', null);
  const client = await connect(store);
  const result = await survey(client);
  expect(result.groups.map((g: any) => ({ project: g.project, title: g.title, status: g.status, count: g.count }))).toEqual([
    { project: 'R-2', title: 'Take deposits', status: 'Active', count: 1 },
    { project: 'R-404', title: undefined, status: undefined, count: 1 },
  ]);
  rmSync(roadmapPath);
  const unread = await survey(client);
  expect(unread.roadmap_unread).toBeTruthy();
  expect(unread.returned).toBe(2);
});

it('keeps every line short, marks each cut and counts the cuts once for the page', async () => {
  const { store, db } = fresh();
  const long = 'The booking page now takes a deposit, emails a receipt, and records the payment against the project with its invoice number. '.repeat(2).trim();
  const a = file(store, 'Long outcome'); done(db, a, '2026-11-08T03:00:00.000Z', null, long);
  const b = file(store, `A title\nwith a break ${'x'.repeat(200)}`); done(db, b, '2026-11-08T02:00:00.000Z', null, null);
  const c = file(store, 'Short'); done(db, c, '2026-11-08T01:00:00.000Z', null, 'Short.');
  const result = await survey(await connect(store));
  const [la, lb, lc] = result.groups[0].lines;
  expect(la).toBe(`${a} ${long.slice(0, 139)}…`);
  expect(lb.startsWith(`${b} title: A title with a break x`)).toBe(true);
  expect(lb.endsWith('…')).toBe(true);
  expect(lc).toBe(`${c} Short.`);
  expect(result.lines).toContain('(2 on this page)');
});
