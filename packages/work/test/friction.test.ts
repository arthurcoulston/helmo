import { describe, it, expect } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { Store } from '../src/store.js';
import { buildServer } from '../src/tools.js';
import { Actor } from '../src/types.js';
import { FRICTION_OBSERVATION_BYTES, FRICTION_PER_LAUNCH } from '../src/friction.js';

// Harness friction: one optional report, an owner's inbox, and
// dispositions that never touch the work the reporter was doing.
const orch: Actor = { name: 'sample-triager', kind: 'orchestrator', model: 'gpt-6', version: '0.1' };
const seat: Actor = { name: 'builder', kind: 'agent', model: 'fixture-model', version: '0.1' };
const bound: Actor = { ...seat, session: 'rev:builder', generation: 'launch-1' };

function seeded() {
  const store = new Store(':memory:');
  const t = store.createTicket(orch, { title: 'Build the importer', body: 'Goal: import CSVs.', workstream: 'sample-workstream', type: 'build', assignee: 'builder' });
  return { store, id: t.id };
}

async function connect(store: Store, env: Actor) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-agent', version: '0' });
  await Promise.all([buildServer(store, env).connect(serverSide), client.connect(clientSide)]);
  return client;
}

const parse = (res: { content: unknown }) => JSON.parse((res.content as { text: string }[])[0]!.text);
const report = { kind: 'permission' as const, summary: 'sample tool refused a write', observation: 'The sample tool returned EPERM.', subject: 'tools/example.mjs' };

describe('reporting friction', () => {
  it('appends no event and leaves the claim, readiness and wake cursor as they were', () => {
    const { store, id } = seeded();
    store.launchClaim({ ...bound, generation: undefined }, 'sample-workstream', 'builder', 'launch-1');
    const before = { ticket: store.getTicket(id), wake: store.wakeCheck(0, 'sample-workstream', 'builder'), events: store.db.prepare('SELECT COUNT(*) AS c FROM events').get() };
    const r = store.reportFriction(bound, { ...report, ticket_id: id });
    expect(r.replayed).toBe(false);
    expect(store.db.prepare('SELECT COUNT(*) AS c FROM events').get()).toEqual(before.events);
    expect(store.getTicket(id)).toEqual(before.ticket);
    expect(store.wakeCheck(0, 'sample-workstream', 'builder')).toEqual(before.wake);
    // Identity: the launch is the server-bound generation, and the launch's
    // own claim names the ticket independently of what the reporter said.
    expect(r.report.launch).toEqual({ state: 'known', value: 'launch-1', source: 'server_bound' });
    expect(r.report.launch_ticket).toEqual({ state: 'known', value: id, source: 'launch_claim' });
    expect(r.report.ticket).toEqual({ state: 'known', value: id, source: 'reported' });
    expect(r.report.reporter).toMatchObject({ name: 'builder', session: 'rev:builder', model: 'fixture-model' });
  });

  it('leaves missing metadata unknown rather than guessing it', () => {
    const { store } = seeded();
    const r = store.reportFriction(seat, report);
    expect(r.report.launch).toEqual({ state: 'unknown' });
    expect(r.report.ticket).toEqual({ state: 'unknown' });
    expect(r.report.launch_ticket).toEqual({ state: 'unknown' });
  });

  it('treats a retry as the same report, by derived identity or by the caller key', () => {
    const { store } = seeded();
    const a = store.reportFriction(bound, report);
    const b = store.reportFriction(bound, report);
    expect(b).toMatchObject({ replayed: true, report: { id: a.report.id } });
    const k1 = store.reportFriction(bound, { ...report, observation: 'second time', idempotency_key: 'k' });
    expect(store.reportFriction(bound, { ...report, observation: 'second time', idempotency_key: 'k' })).toMatchObject({ replayed: true, report: { id: k1.report.id } });
    expect(() => store.reportFriction(bound, { ...report, observation: 'different', idempotency_key: 'k' })).toThrow(/friction_conflict/);
    expect(store.frictionInbox().groups[0]).toMatchObject({ reports: 2 });
  });

  it('keeps the head of an oversized observation with the original size and hash', () => {
    const { store } = seeded();
    const big = 'é'.repeat(FRICTION_OBSERVATION_BYTES); // two bytes each
    const r = store.reportFriction(seat, { ...report, observation: big });
    expect(r.report.observation).toMatchObject({ truncated: true, bytes: FRICTION_OBSERVATION_BYTES * 2 });
    expect(Buffer.byteLength(r.report.observation.text)).toBeLessThanOrEqual(FRICTION_OBSERVATION_BYTES);
    expect(r.report.observation.text).not.toContain('�');
    expect(r.report.observation.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses malformed reports before writing anything', () => {
    const { store } = seeded();
    expect(() => store.reportFriction(seat, { ...report, summary: ' ' })).toThrow(/summary is required/);
    expect(() => store.reportFriction(seat, { ...report, summary: 'x'.repeat(201) })).toThrow(/limit is 200/);
    expect(() => store.reportFriction(seat, { ...report, evidence: Array(11).fill('a') })).toThrow(/limit is 10/);
    expect(() => store.reportFriction(seat, { ...report, ticket_id: 'H-999' })).toThrow();
    expect(store.db.prepare('SELECT COUNT(*) AS c FROM friction_reports').get()).toEqual({ c: 0 });
  });

  it('bounds one launch, and an ended launch writes nothing', () => {
    const { store } = seeded();
    for (let i = 0; i < FRICTION_PER_LAUNCH; i++) store.reportFriction(bound, { ...report, observation: `n${i}` });
    expect(() => store.reportFriction(bound, { ...report, observation: 'one more' })).toThrow(/limit for one launch/);
    store.db.prepare("INSERT INTO retired_generations (generation, ticket_id, reason, retired_at) VALUES ('launch-2', NULL, 'ended', '2000-01-01')").run();
    expect(() => store.reportFriction({ ...bound, generation: 'launch-2' }, report)).toThrow(/stale_generation/);
  });
});

describe('the friction inbox and its dispositions', () => {
  it('groups repeats by kind and subject while keeping every original', () => {
    const { store } = seeded();
    store.reportFriction(seat, report);
    store.reportFriction({ ...bound, generation: 'launch-9' }, { ...report, summary: 'write refused again', observation: 'Same EPERM.', subject: '  TOOLS/example.mjs ' });
    store.reportFriction(seat, { kind: 'context', summary: 'sample guide never loaded', observation: 'The route said to load it.' });
    const inbox = store.frictionInbox();
    expect(inbox.counts).toEqual({ groups: 2, needs_triage: 2 });
    const push = inbox.groups.find((g) => g.kind === 'permission')!;
    expect(push).toMatchObject({ reports: 2, launches: 1, summary: report.summary, needs_triage: true });
    const detail = store.frictionInbox({ group_key: push.group_key });
    expect(detail.reports.map((r) => r.summary)).toEqual(['write refused again', report.summary]);
  });

  it('dismisses with a reason, and a dismissed group returns when reported again', async () => {
    const { store } = seeded();
    const { report: r } = store.reportFriction(seat, report);
    const d = store.disposeFriction(orch, { group_key: r.group_key, action: 'dismiss', reason: 'Sandbox is configured that way on purpose.' });
    expect(d.group).toMatchObject({ needs_triage: false, disposition: { action: 'dismiss', actor: 'sample-triager' } });
    expect(store.disposeFriction(orch, { group_key: r.group_key, action: 'dismiss', reason: 'Sandbox is configured that way on purpose.' }).replayed).toBe(true);
    expect(store.frictionInbox().groups).toEqual([]);
    await new Promise((res) => setTimeout(res, 5));
    store.reportFriction(seat, { ...report, observation: 'Again, after the dismissal.' });
    expect(store.frictionInbox().groups[0]).toMatchObject({ needs_triage: true, reports_since_disposition: 1 });
  });

  it('links to an existing ticket without touching that ticket', () => {
    const { store, id } = seeded();
    const { report: r } = store.reportFriction(seat, report);
    const before = store.getTicket(id);
    const d = store.disposeFriction(orch, { group_key: r.group_key, action: 'link', ticket_id: id, reason: 'Already owned there.' });
    expect(d.disposition).toMatchObject({ action: 'link', ticket_id: id });
    expect(store.getTicket(id)).toEqual(before);
    expect(() => store.disposeFriction(orch, { group_key: r.group_key, action: 'link', reason: 'no ticket' })).toThrow(/needs ticket_id/);
  });

  it('promotes once: a retried promotion returns the ticket it already filed', async () => {
    const { store } = seeded();
    const { report: r } = store.reportFriction(bound, report);
    const promote = { title: 'Fix the sample tool permission', workstream: 'sample-workstream', lane: 'harness' };
    const client = await connect(store, orch);
    const call = (args: Record<string, unknown>) => client.callTool({ name: 'helmo_triage_friction', arguments: args });
    const first = parse(await call({ group_key: r.group_key, dispose: { action: 'promote', reason: 'Recurring and blocking delivery.', promote } }));
    const again = parse(await call({ group_key: r.group_key, dispose: { action: 'promote', reason: 'Recurring and blocking delivery.', promote } }));
    expect(first.result).toMatchObject({ replayed: false, ticket: { title: promote.title, lane: 'harness' } });
    expect(again.result).toMatchObject({ replayed: true, ticket: { id: first.result.ticket.id } });
    expect(store.listTickets({}).filter((t) => t.title === promote.title)).toHaveLength(1);
    const body = store.getTicket(first.result.ticket.id).body;
    expect(body).toContain(r.group_key);
    expect(body).toContain('launch launch-1');
    await client.close();
  });
});

describe('the friction tools over MCP', () => {
  it('reports for a bound loop and answers a retry without a second row', async () => {
    const { store, id } = seeded();
    const client = await connect(store, bound);
    const args = { ...report, ticket_id: id };
    const a = parse(await client.callTool({ name: 'helmo_report_friction', arguments: args }));
    const b = parse(await client.callTool({ name: 'helmo_report_friction', arguments: args }));
    expect(a.result).toMatchObject({ replayed: false, group_reports: 1 });
    expect(b.result).toMatchObject({ replayed: true, id: a.result.id });
    const inbox = parse(await client.callTool({ name: 'helmo_triage_friction', arguments: {} }));
    expect(inbox.result.groups).toHaveLength(1);
    await client.close();
  });

  it('a failing store is a refusal the reporter can carry on past, not a crash', async () => {
    const { store } = seeded();
    const client = await connect(store, seat);
    store.close();
    const res = await client.callTool({ name: 'helmo_report_friction', arguments: report });
    expect(res.isError).toBe(true);
    expect(parse(res).error).toBeTruthy();
    await client.close();
  });
});

describe('friction storage and query stay bounded', () => {
  it('pages a large inbox quickly', () => {
    const { store } = seeded();
    const insert = store.db.transaction(() => {
      for (let i = 0; i < 2000; i++) {
        store.reportFriction({ ...bound, generation: `launch-${i % 200}` }, { kind: 'tool', summary: `s${i % 100}`, subject: `tool-${i % 100}`, observation: `obs ${i} ${'x'.repeat(500)}` });
      }
    });
    insert();
    const t0 = performance.now();
    const page = store.frictionInbox({ limit: 10 });
    const group = store.frictionInbox({ group_key: page.groups[0]!.group_key, limit: 5 });
    const ms = performance.now() - t0;
    expect(page.counts.groups).toBe(100);
    expect(page.page).toMatchObject({ returned: 10, total: 100, next_cursor: 10 });
    expect(group.page).toMatchObject({ returned: 5, total: 20, next_cursor: 5 });
    expect(store.frictionInbox({ limit: 500 }).page.limit).toBe(50);
    expect(ms).toBeLessThan(250);
  });
});


describe('local friction issue draft', () => {
  it('prints every selected report, marks individual lines and omits record metadata', () => {
    const { store } = seeded();
    const subject = ['host', 'desk.internal'].join(' ');
    const home = ['', 'Users', 'sample', 'report.txt'].join('/');
    const first = store.reportFriction(seat, {
      ...report, summary: 'First report', subject,
      observation: 'A clear line\r\nFound ' + home + '\r\n```\nNext line',
      evidence: ['private-evidence-omitted'],
    });
    for (let i = 0; i < 55; i++) {
      store.reportFriction(seat, { ...report, subject, observation: 'Repeated report ' + i });
    }
    for (let i = 0; i < 55; i++) {
      store.reportFriction(seat, { kind: 'other', summary: 'Other group ' + i, observation: 'Separate result.' });
    }
    const old = store.reportFriction(seat, { kind: 'context', summary: 'Already tracked', observation: 'Old report' });
    store.disposeFriction(orch, { group_key: old.group.group_key, action: 'dismiss', reason: 'fixture disposition' });
    const before = store.maxSeq();

    const draft = store.frictionIssueDraft({});
    expect(draft).toContain('GitHub issues are public');
    expect(draft).toContain('    A clear line\n    [REVIEW PRIVATE] Found ' + home);
    expect(draft).toContain('    [REVIEW PRIVATE] Subject: host desk.internal');
    expect(draft).toContain('    Repeated report 54');
    expect(draft).toContain('    Repeated report 0');
    expect(draft).toContain('    Summary: Other group 0');
    expect(draft).toContain('    Summary: Other group 54');
    expect(draft).not.toMatch(/Already tracked|private-evidence-omitted|fixture disposition|fixture-model/);
    expect(store.frictionIssueDraft({ all: true })).toContain('Already tracked');
    expect(store.frictionIssueDraft({ group_key: old.group.group_key })).toContain('Already tracked');
    expect(store.frictionIssueDraft({ group_key: first.group.group_key })).not.toContain('Other group');
    expect(() => store.frictionIssueDraft({ group_key: 'missing' })).toThrow('No friction group');
    expect(store.maxSeq()).toBe(before);
    expect(store.frictionInbox({ group_key: first.group.group_key }).page.total).toBe(56);
  });

  it('describes empty drafts and keeps terminal controls inert', () => {
    const { store } = seeded();
    expect(store.frictionIssueDraft({})).toContain('No friction reports');
    store.reportFriction(seat, { ...report, observation: 'ESC \x1b[2J\nHost 192.168.1.2\nPublic github.com' });
    const draft = store.frictionIssueDraft({});
    expect(draft).toContain('    ESC \\u001b[2J');
    expect(draft).toContain('    [REVIEW PRIVATE] Host 192.168.1.2');
    expect(draft).toContain('    Public github.com');
    expect(draft).not.toContain('\x1b');
  });
});

it('records bounded supervisor observations after retirement without weakening the reporter fence', () => {
  const { store, id } = seeded();
  store.launchClaim({ ...bound, generation: undefined }, 'gp', 'builder', 'launch-1');
  store.db.prepare("INSERT INTO retired_generations (generation, ticket_id, reason, retired_at) VALUES ('launch-1', ?, 'ended', '2026-01-01')").run(id);
  const before = store.maxSeq();
  expect(() => store.reportFriction(bound, report)).toThrow(/stale_generation/);
  expect(() => store.recordRuntimeFriction(bound, 'launch-1', ['session_stalled'])).toThrow(/supervisor/);
  expect(() => store.recordRuntimeFriction(orch, 'launch-1', ['tool_failed', { observation: 'private payload' }])).toThrow(/outcomes/);
  expect(store.frictionInbox().groups).toEqual([]);
  store.recordRuntimeFriction(orch, 'launch-1', ['session_stalled', 'session_stalled']);
  store.recordRuntimeFriction(orch, 'launch-1', ['session_stalled']);
  const [group] = store.frictionInbox().groups;
  expect(group).toMatchObject({ reports: 1, launches: 1 });
  expect(store.frictionInbox({ group_key: group!.group_key }).reports?.[0]).toMatchObject({
    launch: { source: 'runtime_journal', value: 'launch-1' },
    launch_ticket: { source: 'launch_claim', value: id },
  });
  expect(store.maxSeq()).toBe(before);
});
