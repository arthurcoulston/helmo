import { describe, it, expect } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { Store } from '../src/store.js';
import { buildServer } from '../src/tools.js';
import { Actor } from '../src/types.js';
import { questionFingerprint } from '../src/presentation.js';

// What the tool surface offers IS the guidance agents act on, so retiring a
// mechanism means retiring its tool and its response field, not just its docs
// (H-1126: the standing notice; H-1186: the workstream goal).
const orch: Actor = { name: 'helmo-orchestrator', kind: 'orchestrator', model: 'claude-fable-5', version: '0.1' };

async function connect(store: Store) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = buildServer(store, orch);
  const client = new Client({ name: 'test-agent', version: '0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
}

describe('the MCP tool surface after the standing notice was retired (H-1126)', () => {
  it('offers no notice tool', async () => {
    const store = new Store(':memory:');
    const client = await connect(store);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('helmo_set_workstream');
    expect(names).not.toContain('helmo_set_notice');
    await client.close();
    store.close();
  });

  it('carries no notice on a queue read', async () => {
    const store = new Store(':memory:');
    store.createTicket(orch, { title: 'Build the importer', body: 'Goal: import CSVs. Current state: not started.', workstream: 'helmo-dev', type: 'build' });
    const client = await connect(store);
    const res = await client.callTool({ name: 'helmo_list_tickets', arguments: {} });
    const text = (res.content as { text: string }[])[0]!.text;
    expect(JSON.parse(text).result).not.toHaveProperty('notice');
    expect(text).toContain('helmo-dev');
    await client.close();
    store.close();
  });
});

describe('the explicit test-result input (H-3216)', () => {
  it('records only a named measured run with evidence', async () => {
    const store = new Store(':memory:');
    const client = await connect(store);
    const bad = await client.callTool({ name: 'helmo_record_test_result', arguments: { suite: 'work', failed: 3, total: 2, ref: 'run:bad' } });
    expect(bad.isError).toBe(true);
    const good = await client.callTool({ name: 'helmo_record_test_result', arguments: { suite: 'work', failed: 1, total: 689, ref: 'run:work-689' } });
    expect(good.isError).not.toBe(true);
    expect(JSON.parse((good.content as { text: string }[])[0]!.text).result.result).toMatchObject({ suite: 'work', failed: 1, total: 689, ref: 'run:work-689', actor: orch.name });
    const [event] = store.db.prepare("SELECT event_type, payload FROM events WHERE event_type = 'test_result_recorded'").all() as { event_type: string; payload: string }[];
    expect({ event_type: event!.event_type, ...JSON.parse(event!.payload) }).toEqual({ event_type: 'test_result_recorded', suite: 'work', failed: 1, total: 689, ref: 'run:work-689' });
    await client.close();
    store.close();
  });
});

describe('project actuals on the ticket list (H-3419)', () => {
  it('returns the exact whole-project cost independently of pagination', async () => {
    const store = new Store(':memory:');
    const first = store.createTicket(orch, { title: 'First delivery', body: 'Delivered.', workstream: 'delivery', project: 'R-27', type: 'build' });
    const second = store.createTicket(orch, { title: 'Second delivery', body: 'Delivered.', workstream: 'delivery', project: 'R-27', type: 'build' });
    const other = store.createTicket(orch, { title: 'Other project', body: 'Separate.', workstream: 'delivery', project: 'R-28', type: 'build' });
    store.recordSpend(orch, first.id, { cost_usd: 1.25, note: 'measured' });
    store.recordSpend(orch, second.id, { cost_usd: 2.5, note: 'measured' });
    store.recordSpend(orch, other.id, { cost_usd: 100, note: 'measured' });
    const client = await connect(store);

    const res = await client.callTool({ name: 'helmo_list_tickets', arguments: { project: 'R-27', limit: 1 } });
    const result = JSON.parse((res.content as { text: string }[])[0]!.text).result;
    expect(result.tickets).toHaveLength(1);
    expect(result.project_actual).toEqual({ project: 'R-27', tickets: 2, cost_usd_total: 3.75 });

    await client.close();
    store.close();
  });
});

describe('mistaken human returns through the MCP boundary (H-391)', () => {
  it.each([
    ['question', (store: Store, id: string) => store.returnToHuman(orch, id, {
      situation: 'The brief is drafted.', question: 'Send the brief?', recommendation: 'Send it.', why_not_act: 'This decision requires operator approval.',
    })],
    ['action', (store: Store, id: string) => store.requestAction(orch, id, {
      situation: 'The account is ready.', action: 'Sign the provider form, about two minutes.', why_human: 'The provider accepts only the account holder signature.',
    })],
  ] as const)('get_ticket gives the fingerprint that withdraws a pending %s (H-2900)', async (_kind, request) => {
    const store = new Store(':memory:');
    const { id } = store.createTicket(orch, {
      title: 'Prepare the client brief', body: 'The team must finish preparation before escalating.', workstream: 'helmo-dev', type: 'build',
    });
    const client = await connect(store);
    const read = async (format: 'state' | 'history') => JSON.parse(((await client.callTool({
      name: 'helmo_get_ticket', arguments: { ticket_id: id, format },
    })).content as { text: string }[])[0]!.text).result;
    expect(await read('state')).not.toHaveProperty('question_fingerprint');

    request(store, id);
    const { question_fingerprint } = await read('state');
    expect((await read('history')).question_fingerprint).toBe(question_fingerprint);
    const withdrawn = await client.callTool({
      name: 'helmo_withdraw_human_return',
      arguments: { ticket_id: id, question_fingerprint, recovery_owner: orch.name, reason: 'The request was mistaken.' },
    });
    expect(withdrawn.isError).not.toBe(true);
    expect(store.getTicket(id).status).toBe('open');
    expect(await read('state')).not.toHaveProperty('question_fingerprint');
    await client.close();
    store.close();
  });

  it('pins the contract and records a non-consent correction only for the inspected ask with an owner', async () => {
    const store = new Store(':memory:');
    const ticket = store.createTicket(orch, {
      title: 'Prepare the client brief', body: 'The team must finish preparation before escalating.', workstream: 'helmo-dev', type: 'build',
    });
    const asked = store.returnToHuman(orch, ticket.id, {
      situation: 'Preparation was mistakenly treated as complete.', question: 'Approve the incomplete brief?', recommendation: 'Wait for preparation.', why_not_act: 'This decision requires operator approval.',
    });
    const fingerprint = questionFingerprint(asked.question!);
    const client = await connect(store);
    const returnTool = (await client.listTools()).tools.find((t) => t.name === 'helmo_return_to_human')!;
    expect(returnTool.description).toContain("A tool refusing to operate on a resource proves that tool's scope, not that only the principal can produce the outcome.");
    expect(returnTool.description).toContain('This never widens contribution authority into main-branch merge or publication, writes outside your authority, or a scanner exception.');
    const tool = (await client.listTools()).tools.find((t) => t.name === 'helmo_withdraw_human_return')!;
    expect(Object.keys(tool.inputSchema['properties'] as object).sort()).toEqual([
      'actor', 'question_fingerprint', 'reason', 'recovery_owner', 'ticket_id',
    ]);

    const ownerless = await client.callTool({
      name: tool.name,
      arguments: { ticket_id: ticket.id, question_fingerprint: fingerprint, recovery_owner: '', reason: 'Preparation remains team-owned.' },
    });
    expect(ownerless.isError).toBe(true);
    expect(JSON.stringify(ownerless)).toContain('recovery_owner is required');

    const stale = await client.callTool({
      name: tool.name,
      arguments: { ticket_id: ticket.id, question_fingerprint: 'stale-question', recovery_owner: orch.name, reason: 'Preparation remains team-owned.' },
    });
    expect(stale.isError).toBe(true);
    expect(JSON.stringify(stale)).toContain('no longer asking the expected question');

    const unavailable = await client.callTool({
      name: tool.name,
      arguments: { ticket_id: ticket.id, question_fingerprint: fingerprint, recovery_owner: 'nonexistent-seat', reason: 'Preparation remains team-owned.' },
    });
    expect(unavailable.isError).toBe(true);
    expect(JSON.stringify(unavailable)).toContain('not an available agent or orchestrator');

    const corrected = await client.callTool({
      name: tool.name,
      arguments: { ticket_id: ticket.id, question_fingerprint: fingerprint, recovery_owner: orch.name, reason: 'Preparation remains team-owned.' },
    });
    expect(corrected.isError).not.toBe(true);
    expect(JSON.parse((corrected.content as { text: string }[])[0]!.text).result).toMatchObject({
      correction: 'return_withdrawn', human_answer_recorded: false,
      ticket: { id: ticket.id, status: 'open', assignee: orch.name },
    });
    expect(store.lastAnswer(ticket.id)).toBeNull();
    expect(store.getEvents(ticket.id).filter((e) => e.event_type === 'return_withdrawn')).toHaveLength(1);
    await client.close();
    store.close();
  });
});

describe('the human-return description teaches reserved asks only', () => {
  it('frames the ask as reserved, uses a reserved example, and names team-owned recovery as no question', async () => {
    const client = await connect(new Store(':memory:'));
    const description = (await client.listTools()).tools.find((t) => t.name === 'helmo_return_to_human')!.description!;
    expect(description).toContain('it is reserved for what only the principal can supply');
    // The standing-alone example is a client price commitment nothing on the record authorizes.
    expect(description).toContain('question: "Send the renewal at $520?"');
    // The team's own lint rule now sits under the no-question heading, with the recovery spelled out.
    expect(description).toMatch(/NOT A QUESTION: the staging deploy is red because of a lint rule the team added last week\. That method is the team's own — fix or remove the rule/);
    expect(description).toContain('Repeated passes with no progress are likewise a routing problem for the team, not a decision for the principal.');
  });
});

describe('trusted workflow decision door (H-430)', () => {
  it('uses the runtime actor and rejects a caller-supplied identity before writing', async () => {
    const reviewer: Actor = { name: 'reviewer-loop', kind: 'agent', model: 'gpt-6-codex', version: '2.1', session: 'rev:reviewer-loop' };
    const builder: Actor = { name: 'builder-loop', kind: 'agent', model: 'claude-sonnet-5', version: '1.0' };
    const store = new Store(':memory:', undefined, reviewer);
    store.addWorkflowDefinition({ workflow_id: 'release', revision: 'v1', stages: [{ id: 'review' }] });
    store.addWorkflowRun({ id: 'run-1', workflow_id: 'release', definition_revision: 'v1' });
    store.addWorkflowAttempt({ id: 'attempt-1', run_id: 'run-1', stage_id: 'review', ordinal: 1 });
    store.addWorkflowManifest({ id: 'manifest-a', attempt_id: 'attempt-1', kind: 'output', subjects: ['helmo@0123456789012345678901234567890123456789'], creators: [{ name: builder.name, kind: builder.kind }] });
    store.addWorkflowRequirement({ id: 'technical', workflow_id: 'release', definition_revision: 'v1', scope: 'technical', subject_manifest_id: 'manifest-a', allowed_verdicts: ['pass'], authorities: [{ name: reviewer.name, kind: reviewer.kind }], independence: 'different_from_manifest_creators' });
    const client = await connect(store);
    const forged = await client.callTool({ name: 'helmo_record_workflow_decision', arguments: {
      id: 'forged', requirement_id: 'technical', manifest_id: 'manifest-a', verdict: 'pass', source: 'review:forged', actor: builder,
    } });
    expect(forged.isError).toBe(true);
    expect((forged.content as { text: string }[])[0]!.text).toContain('actor');
    const recorded = await client.callTool({ name: 'helmo_record_workflow_decision', arguments: {
      id: 'trusted', requirement_id: 'technical', manifest_id: 'manifest-a', verdict: 'pass', source: 'review:event-1',
    } });
    expect(recorded.isError).not.toBe(true);
    expect(JSON.parse((recorded.content as { text: string }[])[0]!.text).result.actor).toEqual(reviewer);
    await client.close();
    store.close();
  });
});

describe('explicit human request doors (R-42 I11/I13)', () => {
  it('does not expose the release-handoff writer through generic MCP tools', async () => {
    const store = new Store(':memory:');
    const client = await connect(store);
    const tools = (await client.listTools()).tools;
    expect(tools.map((tool) => tool.name)).not.toContain('helmo_record_release_handoff');
    const update = tools.find((tool) => tool.name === 'helmo_update_ticket')!;
    expect(update.inputSchema['properties']).not.toHaveProperty('release_handoff');
    await client.close();
    store.close();
  });

  it('creates and reports an action without turning it into a decision', async () => {
    const store = new Store(':memory:');
    store.setWorkstream(orch, { name: 'estate-ui', seat: 'mason' });
    const t = store.createTicket(orch, { title: 'Bind the domain', body: 'The preview is ready.', workstream: 'estate-ui', type: 'ops' });
    const client = await connect(store);

    const requested = await client.callTool({ name: 'helmo_request_action', arguments: {
      ticket_id: t.id,
      situation: 'The preview is verified and only the registrar binding remains.',
      action: 'Five minutes in the registrar: bind example.test to the supplied nameservers.',
      why_human: 'The registrar account belongs to Operator and agents have no credential.',
      if_unanswered: 'The preview stays on its temporary hostname.',
    } });
    expect(requested.isError).not.toBe(true);
    expect(store.getTicket(t.id)).toMatchObject({ status: 'awaiting_human', question: null, action: { kind: 'action' } });

    const answered = await client.callTool({ name: 'helmo_answer_ticket', arguments: { ticket_id: t.id, answer: 'yes' } });
    expect(answered.isError).toBe(true);
    expect(store.getTicket(t.id).action).not.toBeNull();

    const reported = await client.callTool({ name: 'helmo_report_action', arguments: {
      ticket_id: t.id,
      did: 'I bound example.test to the supplied nameservers.',
    } });
    expect(reported.isError).not.toBe(true);
    expect(store.getTicket(t.id)).toMatchObject({ status: 'open', assignee: 'mason', question: null, action: null });
    await client.close();
    store.close();
  });

  it('exposes the named sitting and routes an unsuitable decision to it', async () => {
    const store = new Store(':memory:');
    const t = store.createTicket(orch, { title: 'Shape the migration', body: 'The tradeoff needs discussion.', workstream: 'estate-ui', type: 'planning' });
    const client = await connect(store);
    const tools = (await client.listTools()).tools;
    const decision = tools.find((tool) => tool.name === 'helmo_return_to_human')!;
    expect(decision.description).toContain('needs_human and sitting_with');
    expect(decision.inputSchema.required).toContain('why_not_act');
    for (const reason of [{}, { why_not_act: ' \t ' }]) {
      const denied = await client.callTool({ name: decision.name, arguments: {
        ticket_id: t.id, situation: 'Two paths are ready.', question: 'Which path?', recommendation: 'Use the shorter path.',
        ...reason,
      } });
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied.content)).toMatch(/why you did not act on your recommendation/);
    }
    expect(store.getTicket(t.id).status).toBe('open');

    const update = tools.find((tool) => tool.name === 'helmo_update_ticket')!;
    expect(update.inputSchema['properties']).toHaveProperty('sitting_with');

    const marked = await client.callTool({ name: 'helmo_update_ticket', arguments: {
      ticket_id: t.id,
      note: 'This needs interpretation rather than an asynchronous choice.',
      needs_human: 'Twenty minutes comparing the migration paths and agreeing which risk to carry.',
      sitting_with: 'mason',
    } });
    expect(marked.isError).not.toBe(true);
    expect(store.getTicket(t.id)).toMatchObject({ needs_human: true, sitting_with: 'mason' });
    await client.close();
    store.close();
  });
});

describe('truth-preserving record edits (R-39 Q3/Q4)', () => {
  async function call(store: Store, args: Record<string, unknown>) {
    const client = await connect(store);
    const res = await client.callTool({ name: 'helmo_update_ticket', arguments: args });
    await client.close();
    return { text: (res.content as { text: string }[])[0]!.text, isError: res.isError === true };
  }

  it('publishes safe append and anchored patch inputs', async () => {
    const store = new Store(':memory:');
    const client = await connect(store);
    const tool = (await client.listTools()).tools.find((t) => t.name === 'helmo_update_ticket')!;
    const properties = tool.inputSchema['properties'] as Record<string, unknown>;
    expect(properties).toHaveProperty('body_append');
    expect(properties).toHaveProperty('body_patch');
    await client.close();
    store.close();
  });

  it('refuses a stale MCP body anchor before recording its note', async () => {
    const store = new Store(':memory:');
    const t = store.createTicket(orch, { title: 'Ship it', body: 'Current body.', workstream: 'helmo-dev', type: 'build' });
    const seq = store.maxSeq();
    const res = await call(store, { ticket_id: t.id, note: 'stale attempt', body_patch: { old: 'Earlier body.', new: 'New body.' } });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('stale');
    expect(store.maxSeq()).toBe(seq);
    expect(store.getTicket(t.id).body).toBe('Current body.');
    store.close();
  });

  it('appends evidence through MCP after done but refuses state changes', async () => {
    const store = new Store(':memory:');
    const t = store.createTicket(orch, { title: 'Ship it', body: 'Current body.', workstream: 'helmo-dev', type: 'build' });
    store.updateTicket(orch, { ticket_id: t.id, note: 'done', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' } });
    const evidence = await call(store, { ticket_id: t.id, note: 'late proof', evidence: [{ kind: 'url', ref: 'https://example.test/proof' }] });
    expect(evidence.isError).toBe(false);
    expect(store.getTicket(t.id).evidence).toHaveLength(1);
    const seq = store.maxSeq();
    const rewrite = await call(store, { ticket_id: t.id, note: 'change title', title: 'Different' });
    expect(rewrite.isError).toBe(true);
    expect(store.maxSeq()).toBe(seq);
    expect(store.getTicket(t.id).title).toBe('Ship it');
    store.close();
  });

  it('carries an evidence role through MCP, and refuses one the contract does not define (R-42 I5)', async () => {
    const store = new Store(':memory:');
    const t = store.createTicket(orch, { title: 'Ship it', body: 'Current body.', workstream: 'helmo-dev', type: 'build' });
    const roled = await call(store, {
      ticket_id: t.id, note: 'the commit is the result',
      evidence: [{ kind: 'commit', ref: 'helmo@' + 'a'.repeat(40), note: 'what changed', role: 'result' }],
    });
    expect(roled.isError).toBe(false);
    expect(store.getTicket(t.id).evidence[0]).toMatchObject({ role: 'result' });

    // An MCP refusal arrives as content with isError, not as a throw; and the
    // enum here is the outer gate only — the store refuses it too, for callers
    // that never pass through this schema.
    const seq = store.maxSeq();
    const bad = await call(store, { ticket_id: t.id, note: 'a role of my own', evidence: [{ kind: 'url', ref: 'https://example.test/p', role: 'primary' }] });
    expect(bad.isError).toBe(true);
    expect(store.maxSeq()).toBe(seq);

    // An existing call that omits the field is unchanged: no key appears.
    const plain = await call(store, { ticket_id: t.id, note: 'unstated', evidence: [{ kind: 'url', ref: 'https://example.test/q' }] });
    expect(plain.isError).toBe(false);
    expect(store.getTicket(t.id).evidence.at(-1)).toEqual({ kind: 'url', ref: 'https://example.test/q' });
    store.close();
  });
});

// Steering fields carry numbers and names only. A prose field here would be
// standing instruction every agent reads on every queue pass, outside caps
// and review — so the shapes are pinned, and a new string field fails here
// before it reaches a prompt (H-1186).
const STEERING_KEYS = ['budget_usd', 'spent_usd', 'remaining_usd'];
const WORKSTREAM_ROW_KEYS = ['name', 'seat', ...STEERING_KEYS];

describe('the steering surface after the workstream goal was retired (H-1186)', () => {
  it('offers no goal input on helmo_set_workstream', async () => {
    const store = new Store(':memory:');
    const client = await connect(store);
    const tool = (await client.listTools()).tools.find((t) => t.name === 'helmo_set_workstream')!;
    expect(Object.keys(tool.inputSchema['properties'] as object).sort()).toEqual(['actor', 'budget_usd', 'name', 'seat']);
    await client.close();
    store.close();
  });

  it('workstream rows on a queue read carry only names and numbers', async () => {
    const store = new Store(':memory:');
    store.createTicket(orch, { title: 'Build the importer', body: 'Goal: import CSVs. Current state: not started.', workstream: 'helmo-dev', type: 'build' });
    store.setWorkstream(orch, { name: 'helmo-dev', budget_usd: 40, seat: 'mason' });
    const client = await connect(store);
    const res = await client.callTool({ name: 'helmo_list_tickets', arguments: {} });
    const rows = JSON.parse((res.content as { text: string }[])[0]!.text).result.workstreams as Record<string, unknown>[];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      for (const key of Object.keys(row)) expect(WORKSTREAM_ROW_KEYS, `unexpected field '${key}' on a workstream row`).toContain(key);
      for (const key of STEERING_KEYS) if (key in row) expect(typeof row[key]).toBe('number');
    }
    await client.close();
    store.close();
  });

  it('a ticket read carries only the budget numbers as steering', async () => {
    const store = new Store(':memory:');
    const t = store.createTicket(orch, { title: 'Build the importer', body: 'Goal: import CSVs. Current state: not started.', workstream: 'helmo-dev', type: 'build' });
    store.setWorkstream(orch, { name: 'helmo-dev', budget_usd: 40 });
    const client = await connect(store);
    const res = await client.callTool({ name: 'helmo_get_ticket', arguments: { ticket_id: t.id } });
    const steering = JSON.parse((res.content as { text: string }[])[0]!.text).result.workstream_steering as Record<string, unknown>;
    expect(Object.keys(steering).sort()).toEqual([...STEERING_KEYS].sort());
    for (const key of STEERING_KEYS) expect(typeof steering[key]).toBe('number');
    await client.close();
    store.close();
  });

  it('distinguishes missing, measured zero, known sources, and mixed historical usage', async () => {
    const store = new Store(':memory:');
    const t = store.createTicket(orch, { title: 'Check usage', body: 'No measured usage yet.', workstream: 'helmo-dev', type: 'review' });
    const client = await connect(store);
    const read = async () => JSON.parse((await client.callTool({ name: 'helmo_get_ticket', arguments: { ticket_id: t.id } }).then((res) => (res.content as { text: string }[])[0]!.text))).result.usage_disclosure;
    let usage = await read();
    expect(usage.dollars).toMatchObject({ value: null, basis: 'not_recorded' });
    expect(usage.tokens.coverage).toContain('unmetered work is excluded');
    store.recordSpend(orch, t.id, { cost_usd: 0, cost_basis: 'provider_reported_metered', note: 'measured zero' });
    usage = await read();
    expect(usage.dollars).toMatchObject({ value: 0, basis: 'provider_reported_metered' });
    store.recordSpend(orch, t.id, { cost_usd: 2, cost_basis: 'api_equivalent_estimate', note: 'subscription usage at API prices' });
    usage = await read();
    expect(usage.dollars).toMatchObject({ value: 2, basis: 'mixed' });
    expect(usage.dollars.coverage).toContain('unmetered work are excluded');
    const legacy = store.createTicket(orch, { title: 'Legacy usage', body: 'Recorded before basis capture.', workstream: 'helmo-dev', type: 'review' });
    store.recordSpend(orch, legacy.id, { cost_usd: 3, note: 'historical writer without a basis' });
    expect(store.usageDisclosure(legacy.id).dollars).toMatchObject({ value: 3, basis: 'legacy_mixed_unknown' });
    await client.close();
    store.close();
  });

  it('exposes zero as uncapped without a negative remainder (H-267)', async () => {
    const store = new Store(':memory:');
    const t = store.createTicket(orch, { title: 'Build the importer', body: 'Goal: import CSVs. Current state: not started.', workstream: 'helmo-dev', type: 'build' });
    store.setWorkstream(orch, { name: 'helmo-dev', budget_usd: 0 });
    store.recordSpend(orch, t.id, { cost_usd: 12, note: 'metered' });
    const client = await connect(store);
    const queue = await client.callTool({ name: 'helmo_list_tickets', arguments: {} });
    const row = JSON.parse((queue.content as { text: string }[])[0]!.text).result.workstreams.find((w: { name: string }) => w.name === 'helmo-dev');
    expect(row).toMatchObject({ budget_usd: 0, spent_usd: 12, remaining_usd: null });
    const ticket = await client.callTool({ name: 'helmo_get_ticket', arguments: { ticket_id: t.id } });
    expect(JSON.parse((ticket.content as { text: string }[])[0]!.text).result.workstream_steering).toMatchObject({ budget_usd: 0, spent_usd: 12, remaining_usd: null });
    await client.close();
    store.close();
  });
});

// R-39 Q9. Handed a raw shape the SDK wraps it in a plain object, which strips
// an undeclared key: `capacity_hold` on a create, or a misspelled `projekt`,
// returned a new ticket ID with the field quietly unset. helmo-cli enforces the
// same rule over its flags; these hold the MCP door to it.
describe('a key the tool does not declare (R-39 Q9)', () => {
  async function call(store: Store, name: string, args: Record<string, unknown>) {
    const client = await connect(store);
    const res = await client.callTool({ name, arguments: args });
    await client.close();
    return { text: (res.content as { text: string }[])[0]!.text, isError: res.isError === true };
  }

  const NEW_TICKET = { title: 'Ship the release gate', body: 'Goal: gate the release. Current state: not started.', workstream: 'helmo-dev', type: 'build' };

  it('refuses the undeclared keys by name and creates nothing', async () => {
    const store = new Store(':memory:');
    const before = JSON.stringify({ state: store.dumpState(), seq: store.maxSeq() });

    const r = await call(store, 'helmo_create_ticket', { ...NEW_TICKET, projekt: 'R-41', capacity_hold: { reason: 'held' } });

    expect(r.isError).toBe(true);
    expect(r.text).toContain('projekt');
    expect(r.text).toContain('capacity_hold');
    expect(JSON.stringify({ state: store.dumpState(), seq: store.maxSeq() })).toBe(before);
    store.close();
  });

  it('refuses a misspelled key on an update without writing the note', async () => {
    const store = new Store(':memory:');
    const t = store.createTicket(orch, NEW_TICKET);

    const r = await call(store, 'helmo_update_ticket', { ticket_id: t.id, note: 'handing this on', assinee: 'mason' });

    expect(r.isError).toBe(true);
    expect(r.text).toContain('assinee');
    expect(store.getTicket(t.id).assignee).toBeNull();
    store.close();
  });

  it('refuses an unknown filter on a read, so a filter that does not exist cannot read as no filter', async () => {
    const store = new Store(':memory:');
    store.createTicket(orch, NEW_TICKET);

    const r = await call(store, 'helmo_list_tickets', { labels: ['acct:estate'] });

    expect(r.isError).toBe(true);
    expect(r.text).toContain('labels');
    store.close();
  });

  it('still accepts every key it declares', async () => {
    const store = new Store(':memory:');
    const r = await call(store, 'helmo_create_ticket', {
      ...NEW_TICKET, project: 'R-41', labels: ['acct:estate'], priority: 1, status: 'open',
      assignee: 'mason', not_before: '2026-12-01', needs_human: 'Two clicks in a dashboard', actor: orch,
    });

    expect(r.isError).toBe(false);
    const t = store.getTicket(JSON.parse(r.text).result.id as string);
    expect(t).toMatchObject({ project: 'R-41', labels: ['acct:estate'], priority: 1, assignee: 'mason' });
    store.close();
  });

  it('declares the arguments of every tool strictly, so no door is left on the old rule', async () => {
    const store = new Store(':memory:');
    const client = await connect(store);
    const loose = (await client.listTools()).tools.filter((t) => (t.inputSchema as { additionalProperties?: unknown }).additionalProperties !== false);
    expect(loose.map((t) => t.name)).toEqual([]);
    await client.close();
    store.close();
  });
});

// Assignee reads must disclose why routed work cannot start.
describe('a blocked row on the first queue read every loop makes (H-621)', () => {
  const cyber: Actor = { name: 'cyber', kind: 'agent', model: 'gpt-5.6-luna', version: '0.1' };

  async function rows(store: Store, args: Record<string, unknown>) {
    const client = await connect(store);
    const res = await client.callTool({ name: 'helmo_list_tickets', arguments: args });
    await client.close();
    return JSON.parse((res.content as { text: string }[])[0]!.text).result as {
      tickets: Record<string, unknown>[];
    };
  }

  function seed(store: Store, over: Record<string, unknown> = {}) {
    const blocker = store.createTicket(orch, { title: 'Land the pending fix', body: 'Goal: unblock dependent work. Current state: open.', workstream: 'helmo-dev', type: 'build' });
    const waiting = store.createTicket(orch, {
      title: 'Approve the live command',
      body: 'Goal: approve once the fix lands. Current state: waiting.',
      workstream: 'helmo-dev',
      type: 'review',
      assignee: 'cyber',
      priority: 0,
      deps: [{ to: blocker.id, type: 'blocks' as const }],
      ...over,
    });
    return { blocker, waiting };
  }

  it('names what is blocking it, as ids, not as a boolean', async () => {
    const store = new Store(':memory:');
    const { blocker, waiting } = seed(store);
    const result = await rows(store, { assignee: 'cyber', actor: cyber });
    const row = result.tickets.find((t) => t['id'] === waiting.id)!;
    expect(row).toBeDefined();
    expect(row['blocked_by']).toEqual([blocker.id]);
    expect(row).not.toHaveProperty('blocked');
    store.close();
  });

  it('still shows the work routed to the agent rather than hiding it', async () => {
    const store = new Store(':memory:');
    const { waiting } = seed(store);
    expect((await rows(store, { assignee: 'cyber', actor: cyber })).tickets.map((t) => t['id'])).toContain(waiting.id);
    expect((await rows(store, { ready: true, actor: cyber })).tickets.map((t) => t['id'])).not.toContain(waiting.id);
    store.close();
  });

  // Both of these assert an ABSENCE, so each carries the matching presence in
  // the same read: a field that was never emitted at all would satisfy the
  // absence on its own and say nothing.
  it('leaves an unblocked row exactly as it was', async () => {
    const store = new Store(':memory:');
    const { waiting } = seed(store);
    const free = store.createTicket(orch, { title: 'Build the importer', body: 'Goal: import CSVs. Current state: not started.', workstream: 'helmo-dev', type: 'build', assignee: 'cyber' });
    const read = (await rows(store, { assignee: 'cyber', actor: cyber })).tickets;
    expect(read.find((t) => t['id'] === waiting.id)).toHaveProperty('blocked_by');
    expect(read.find((t) => t['id'] === free.id)).not.toHaveProperty('blocked_by');
    store.close();
  });

  it('drops the marker when the blocker closes, so the row says it is startable', async () => {
    const store = new Store(':memory:');
    const { blocker, waiting } = seed(store);
    const before = (await rows(store, { assignee: 'cyber', actor: cyber })).tickets.find((t) => t['id'] === waiting.id)!;
    expect(before['blocked_by']).toEqual([blocker.id]);
    store.updateTicket(orch, { ticket_id: blocker.id, status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, note: 'landed', evidence: [{ kind: 'commit', ref: 'helmo@abc1234' }] });
    const after = (await rows(store, { assignee: 'cyber', actor: cyber })).tickets.find((t) => t['id'] === waiting.id)!;
    expect(after).not.toHaveProperty('blocked_by');
    store.close();
  });

  it('says so in the tool description, where an agent reads it before calling', async () => {
    const store = new Store(':memory:');
    const client = await connect(store);
    const tool = (await client.listTools()).tools.find((t) => t.name === 'helmo_list_tickets')!;
    expect(tool.description).toContain("'blocked_by'");
    await client.close();
    store.close();
  });
});

// H-3012. The gate asked by commit instead of by ticket. It is on this surface
// as well as the CLI because the agents who have to answer "is anything of
// mine still held?" before a push reach the store through here, and the only
// alternative was to guess which tickets to check.
describe('the acceptance gate asked by commit (H-3012)', () => {
  const builder: Actor = { name: 'mason', kind: 'agent', model: 'claude-opus-5', version: 'claude-code-2.1.221' };
  const ref = `helmo@${'a'.repeat(40)}`;

  async function held(store: Store, args: Record<string, unknown>) {
    const client = await connect(store);
    const res = await client.callTool({ name: 'helmo_acceptance_holds', arguments: args });
    const text = (res.content as { text: string }[])[0]!.text;
    await client.close();
    return { isError: res.isError === true, body: JSON.parse(text) as { result?: { holds: unknown[] }; error?: string } };
  }

  it('names the ticket holding a verdict on a repo, and answers an exact manifest', async () => {
    const store = new Store(':memory:');
    const t = store.createTicket(builder, { title: 'Ship the read', body: 'Goal: answer by commit. Current state: landed.', workstream: 'helmo-dev', type: 'build' });
    store.recordProductCompletion(builder, { ticket_id: t.id, artifacts: [{ ref, author: 'mason' }], note: 'Ready for the independent read.' });

    expect((await held(store, { repo: 'helmo' })).body.result!.holds).toMatchObject([{ ticket_id: t.id, state: 'pending', refs: [ref] }]);
    expect((await held(store, { refs: [ref] })).body.result!.holds).toHaveLength(1);
    expect((await held(store, { repo: 'crew' })).body.result!.holds).toEqual([]);
    store.close();
  });

  it('refuses the ambiguous question rather than answering one reading of it', async () => {
    const store = new Store(':memory:');
    const both = await held(store, { repo: 'helmo', refs: [ref] });

    expect(both.isError).toBe(true);
    expect(both.body.error).toContain('not both');
    store.close();
  });
});

// H-3031. The same surface, asked the question the holds read cannot answer:
// who has CLEARED these commits. An agent about to publish has to be able to
// see "one reviewer passed it and nobody asked the second" as different from
// "cleared", and through the holds read those are the same empty list.
describe('acceptance coverage on the agent surface (H-3031)', () => {
  const builder: Actor = { name: 'mason', kind: 'agent', model: 'claude-opus-5', version: 'claude-code-2.1.221' };
  const proof: Actor = { name: 'proof', kind: 'agent', model: 'gpt-6-astra', version: 'rev 0.4' };
  const reviewed = `helmo@${'a'.repeat(40)}`;
  const unoffered = `helmo@${'b'.repeat(40)}`;

  async function coverage(store: Store, args: Record<string, unknown>) {
    const client = await connect(store);
    const res = await client.callTool({ name: 'helmo_acceptance_coverage', arguments: args });
    const text = (res.content as { text: string }[])[0]!.text;
    await client.close();
    return { isError: res.isError === true, body: JSON.parse(text) as { result?: { coverage: unknown[] }; error?: string } };
  }

  it('names each reviewer who judged the commit, and reports silence as an empty list', async () => {
    const store = new Store(':memory:');
    const t = store.createTicket(builder, { title: 'Ship the read', body: 'Goal: answer who cleared it. Current state: landed.', workstream: 'helmo-dev', type: 'build' });
    store.recordProductCompletion(builder, { ticket_id: t.id, artifacts: [{ ref: reviewed, author: 'someone-else' }], note: 'Ready for the technical read.' });
    store.recordAcceptanceVerdict(proof, { ticket_id: t.id, refs: [reviewed], verdict: 'pass', note: 'Suite green; read the diff.' });

    const answer = await coverage(store, { refs: [reviewed, unoffered] });
    expect(answer.body.result!.coverage).toMatchObject([
      { ref: reviewed, completions: [{ ticket_id: t.id, state: 'accepted', reviewers: [{ name: 'proof', verdict: 'pass' }] }] },
      { ref: unoffered, completions: [] },
    ]);
    store.close();
  });

  it('says in its own description that it does not judge sufficiency, where an agent reads it before calling', async () => {
    const store = new Store(':memory:');
    const client = await connect(store);
    const tool = (await client.listTools()).tools.find((t) => t.name === 'helmo_acceptance_coverage')!;
    expect(tool.description).toContain('SUFFICIENT');
    await client.close();
    store.close();
  });
});

// H-3216. An agent cannot advance an incident through a store method it has no
// tool for, so the lifecycle the Incidents view renders was unreachable from
// the surface agents actually use.
describe('the incident tool agents record through', () => {
  async function call(client: Awaited<ReturnType<typeof connect>>, name: string, args: Record<string, unknown>) {
    const res = await client.callTool({ name, arguments: args });
    return JSON.parse((res.content as { text: string }[])[0]!.text) as { result?: Record<string, unknown>; error?: string };
  }

  it('refuses an incident on a ticket that is not one, and refuses mitigation with nothing containing it', async () => {
    const store = new Store(':memory:');
    const plain = store.createTicket(orch, { title: 'Ordinary build', body: 'Goal: build. Current state: open.', workstream: 'helmo-dev', type: 'build' }).id;
    const incident = store.createTicket(orch, { title: 'The dashboard stopped serving', body: 'Goal: restore it. Current state: investigating.', workstream: 'helmo-dev', type: 'incident' }).id;
    const client = await connect(store);

    expect((await call(client, 'helmo_record_incident', { ticket_id: plain, stage: 'investigating' })).error).toMatch(/type incident/);
    expect((await call(client, 'helmo_record_incident', { ticket_id: incident, stage: 'investigating', detection: { by: 'human' }, affected: 'the dashboard' })).error).toBeUndefined();

    // A human report is visibly unacknowledged until acknowledgement is its
    // own recorded act.
    expect(store.incident(incident)!.human_report_acknowledgement).toEqual({ state: 'unknown', reason: 'not_recorded' });
    expect((await call(client, 'helmo_record_incident', { ticket_id: incident, stage: 'mitigated' })).error).toMatch(/containment/);
    await call(client, 'helmo_record_incident', { ticket_id: incident, acknowledge: true });
    expect(store.incident(incident)!.human_report_acknowledgement.state).toBe('known');

    await client.close();
    store.close();
  });

  // The notice is the operator's half of this tool (H-3216): recording is what
  // tells him, so the writer is handed what he was told, and no ticket is
  // withheld from the agents to say it.
  it('hands back the notice each recording raised, and never parks the incident to raise one', async () => {
    const store = new Store(':memory:');
    const incident = store.createTicket(orch, { title: 'The dashboard stopped serving', body: 'Goal: restore it. Current state: investigating.', workstream: 'helmo-dev', type: 'incident' }).id;
    const client = await connect(store);

    const opened = await call(client, 'helmo_record_incident', { ticket_id: incident, stage: 'investigating', detection: { by: 'human' }, affected: 'the dashboard', happening_now: true });
    expect(opened.result!['notified']).toMatchObject({ ticket_id: incident, moment: 'identified', happening_now: true });

    const contained = await call(client, 'helmo_record_incident', { ticket_id: incident, stage: 'mitigated', containment: 'serving from the last good build', happening_now: false });
    expect(contained.result!['notified']).toMatchObject({ moment: 'material_change', changed: ['stage', 'happening_now', 'containment'] });

    const board = store.incidentNotices();
    expect(board.unresolved).toEqual([incident]);
    expect(store.getTicket(incident).needs_human).toBe(false);
    expect(store.listTickets({ ready: true }).some((row) => row.id === incident)).toBe(true);

    await client.close();
    store.close();
  });
});
