import { legacyHoldUpdate } from '../../../scripts/test-legacy-hold.mjs';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { actionFingerprint, questionFingerprint } from '../src/presentation.js';
import { LAST_DUE_SQL, SILENT_ASSIGNEE_SQL, Store } from '../src/store.js';
import { Actor, ActorKind, HelmoError } from '../src/types.js';
import { CLI_ENTRY } from './support/cli.js';

const builder: Actor = { name: 'builder-loop', kind: 'agent', model: 'claude-sonnet-5', version: '1.0', session: 'rev:builder-loop' };
const reviewer: Actor = { name: 'reviewer-loop', kind: 'agent', model: 'gpt-6-codex', version: '2.1', session: 'rev:reviewer-loop' };
const orch: Actor = { name: 'helmo-orchestrator', kind: 'orchestrator', model: 'claude-fable-5', version: '0.1' };
const relayedHuman: Actor = { name: 'builder-loop', kind: 'orchestrator', model: 'claude-fable-5', version: '0.1' };
/** An agent with a person sitting in it: no session stamp (H-1382), so it is
 *  not a supervised worker and may still carry Operator's words (H-3591). */
const attended: Actor = { name: 'mason-desk', kind: 'agent', model: 'claude-opus-5', version: '0.7' };

function freshStore(): Store {
  return new Store(':memory:');
}

function create(s: Store, over: Record<string, unknown> = {}) {
  return s.createTicket(builder, {
    title: 'Build the importer',
    body: 'Goal: import CSVs from ./data. Constraint: keep memory under 1GB. Current state: not started.',
    workstream: 'helmo-dev',
    type: 'build',
    ...over,
  });
}

/** The meeting touch that releases the triage rule (H-56) so the filer may claim. */
function triage(s: Store, id: string) {
  s.updateTicket(orch, { ticket_id: id, note: 'triaged in meeting: yes, worth doing' });
}

/** Closing properly: the filer may always close what it may not claim. */
function close(s: Store, id: string) {
  s.updateTicket(builder, {
    ticket_id: id,
    note: 'delivered',
    status: 'done',
    completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' },
    evidence: [{ kind: 'other', ref: 'x' }],
  });
}

describe('ids', () => {
  it('mints sequential H-n ids and never reuses them', () => {
    const s = freshStore();
    expect(create(s).id).toBe('H-1');
    const t2 = create(s);
    expect(t2.id).toBe('H-2');
    s.updateTicket(builder, { ticket_id: 'H-2', note: 'moot', status: 'cancelled' });
    expect(create(s).id).toBe('H-3');
  });
});

describe('durable workflow model (H-429)', () => {
  it('stores immutable acyclic definition revisions without changing ticket behavior', () => {
    const s = freshStore();
    const definition = { workflow_id: 'release', revision: 'v1', stages: [{ id: 'build' }, { id: 'review', after: ['build'] }] };
    s.addWorkflowDefinition(definition);
    expect(s.getWorkflowDefinition('release', 'v1')).toEqual(definition);
    expect(() => s.addWorkflowDefinition(definition)).toThrow(/immutable/);
    expect(create(s).id).toBe('H-1');
  });

  it('rejects missing stages, unknown prerequisites, and cycles', () => {
    const s = freshStore();
    expect(() => s.addWorkflowDefinition({ workflow_id: 'x', revision: '1', stages: [] })).toThrow(/at least one/);
    expect(() => s.addWorkflowDefinition({ workflow_id: 'x', revision: '1', stages: [{ id: 'a', after: { bad: true } }] } as never)).toThrow(HelmoError);
    expect(() => s.addWorkflowDefinition({ workflow_id: 'x', revision: '1', stages: [{ id: 'a', after: { bad: true } }] } as never)).toThrow(/after to be an array/);
    expect(() => s.addWorkflowDefinition({ workflow_id: 'x', revision: '1', stages: [{ id: ' a ' }] })).toThrow(HelmoError);
    expect(() => s.addWorkflowDefinition({ workflow_id: 'x', revision: '1', stages: [{ id: 'a', after: ['missing'] }] })).toThrow(/unknown/);
    expect(() => s.addWorkflowDefinition({ workflow_id: 'x', revision: '1', stages: [{ id: 'a', after: ['b'] }, { id: 'b', after: ['a'] }] })).toThrow(/cycle/);
    expect(() => s.addWorkflowDefinition({ workflow_id: 'x', revision: '2', stages: [{ id: 'a', exits: ['technical'] }] } as never)).toThrow(/closed schema/);
    expect(() => s.addWorkflowDefinition({ workflow_id: 'x', revision: '3', stages: [{ id: 'a' }], ignored: true } as never)).toThrow(/closed schema/);
  });

  it('enforces declared entry and exit scopes at their lifecycle boundaries', () => {
    const s = new Store(':memory:', undefined, reviewer);
    s.addWorkflowDefinition({ workflow_id: 'release', revision: 'v1', stages: [{ id: 'build', entry_scopes: ['technical'], exit_scopes: ['release'] }] });
    s.addWorkflowRun({ id: 'run-1', workflow_id: 'release', definition_revision: 'v1' });
    s.addWorkflowAttempt({ id: 'attempt-1', run_id: 'run-1', stage_id: 'build', ordinal: 1 });
    const ticket = create(s, { workflow_attempt_id: 'attempt-1' }); triage(s, ticket.id);
    expect(() => s.updateTicket(builder, { ticket_id: ticket.id, note: 'start', status: 'in_progress' })).toThrow(/scope:technical/);
    s.addWorkflowManifest({ id: 'candidate', attempt_id: 'attempt-1', kind: 'input', subjects: ['repo@candidate'], creators: [builder] });
    s.addWorkflowRequirement({ id: 'entry', workflow_id: 'release', definition_revision: 'v1', stage_id: 'build', scope: 'technical', subject_manifest_id: 'candidate', allowed_verdicts: ['pass'], authorities: [reviewer], independence: 'different_from_manifest_creators' });
    s.recordWorkflowDecision({ id: 'entry-pass', requirement_id: 'entry', manifest_id: 'candidate', verdict: 'pass', source: 'review:entry' });
    s.updateTicket(builder, { ticket_id: ticket.id, note: 'start', status: 'in_progress' });
    expect(() => s.recordWorkflowOutcome({ attempt_id: 'attempt-1', outcome: 'advanced' })).toThrow(/scope:release/);
  });

  it('migrates an existing file store and preserves definitions through backup and restore', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'helmo-workflow-'));
    const path = join(dir, 'helmo.db');
    const backupPath = join(dir, 'helmo.backup.db');
    try {
      const before = new Store(path);
      create(before);
      before.close();
      const migrated = new Store(path);
      migrated.addWorkflowDefinition({ workflow_id: 'release', revision: 'v1', stages: [{ id: 'review' }] });
      migrated.close();
      const source = new Database(path, { readonly: true });
      await source.backup(backupPath);
      source.close();
      const restored = new Store(backupPath);
      expect(restored.getWorkflowDefinition('release', 'v1')?.stages).toEqual([{ id: 'review' }]);
      expect(restored.getTicket('H-1').title).toBe('Build the importer');
      restored.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('trusted scoped workflow decisions (H-430)', () => {
  it('consumes exact standing test authority before returning a covered operation to the human', () => {
    const s = new Store(':memory:', undefined, reviewer);
    s.addWorkflowDefinition({ workflow_id: 'field-test', revision: 'v1', stages: [{ id: 'exercise' }] });
    s.addWorkflowRun({ id: 'run-test', workflow_id: 'field-test', definition_revision: 'v1' });
    s.addWorkflowAttempt({ id: 'attempt-test', run_id: 'run-test', stage_id: 'exercise', ordinal: 1 });
    const operation = { target: 'fictional-service', recipient: 'robot@example.test', tenant: 'sandbox-a', data_class: 'synthetic', visibility: 'private', cost: 'none', effect: 'non_destructive', is_test: true, recipient_in_registry: true } as const;
    s.addWorkflowManifest({ id: 'operation-a', attempt_id: 'attempt-test', kind: 'operation', subjects: ['fictional-service:sandbox-a'], creators: [builder], operation });
    s.addWorkflowRequirement({ id: 'test-role', workflow_id: 'field-test', definition_revision: 'v1', scope: 'test_authority', subject_manifest_id: 'operation-a', allowed_verdicts: ['pass', 'fail'], authorities: [reviewer], independence: 'different_from_manifest_creators' });
    s.recordWorkflowDecision({ id: 'authority-a', requirement_id: 'test-role', manifest_id: 'operation-a', verdict: 'pass', source: 'role:tester' });
    const t = create(s);
    const returned = s.returnToHuman(builder, t.id, { situation: 'The synthetic delivery is prepared.', question: 'Send it?', recommendation: 'yes', why_not_act: 'This decision requires operator approval.', operation_manifest_id: 'operation-a' });
    expect(returned).toMatchObject({ status: 'open', assignee: null, question: null });
    const changed = create(s);
    s.returnToHuman(builder, changed.id, { situation: 'The recipient changed.', question: 'Send it?', recommendation: 'yes', why_not_act: 'This decision requires operator approval.', operation_manifest_id: 'missing-changed-operation' });
    expect(s.getTicket(changed.id).status).toBe('awaiting_human');

    s.addWorkflowManifest({ id: 'operation-b', attempt_id: 'attempt-test', kind: 'operation', subjects: ['fictional-service:sandbox-b'], creators: [builder], operation: { ...operation, tenant: 'sandbox-b' }, supersedes_manifest_id: 'operation-a' });
    const stale = create(s);
    s.returnToHuman(builder, stale.id, { situation: 'The tenant evidence is stale.', question: 'Send it?', recommendation: 'no', why_not_act: 'This decision requires operator approval.', operation_manifest_id: 'operation-a' });
    expect(s.getTicket(stale.id).status).toBe('awaiting_human');

    s.recordWorkflowDecision({ id: 'revoke-a', requirement_id: 'test-role', manifest_id: 'operation-a', verdict: 'revocation', source: 'role:revoked', revokes_decision_id: 'authority-a' });
    const revoked = create(s);
    s.returnToHuman(builder, revoked.id, { situation: 'The authority was revoked.', question: 'Send it?', recommendation: 'no', why_not_act: 'This decision requires operator approval.', operation_manifest_id: 'operation-a' });
    expect(s.getTicket(revoked.id).status).toBe('awaiting_human');
  });

  it('requires every exact operation dimension and retains a failed acceptance gate', () => {
    const s = new Store(':memory:', undefined, reviewer);
    s.addWorkflowDefinition({ workflow_id: 'field-test', revision: 'v1', stages: [{ id: 'exercise' }] });
    s.addWorkflowRun({ id: 'run-test', workflow_id: 'field-test', definition_revision: 'v1' });
    s.addWorkflowAttempt({ id: 'attempt-test', run_id: 'run-test', stage_id: 'exercise', ordinal: 1 });
    expect(() => s.addWorkflowManifest({ id: 'partial', attempt_id: 'attempt-test', kind: 'operation', subjects: ['x'], creators: [builder], operation: { target: 'x' } as never })).toThrow(/recipient, tenant, data_class, visibility, cost, effect/);
    const base = { target: 'fictional-service', recipient: 'robot@example.test', tenant: 'sandbox-a', data_class: 'synthetic', visibility: 'private', cost: 'none', effect: 'non_destructive', is_test: true, recipient_in_registry: true } as const;
    const unsafe = [
      ['public-operation', { ...base, visibility: 'public' as const }],
      ['paid-operation', { ...base, cost: 'paid' as const }],
      ['client-data-operation', { ...base, data_class: 'client' as const }],
      ['destructive-operation', { ...base, effect: 'destructive' as const }],
      ['non-test-operation', { ...base, is_test: false }],
      ['unregistered-operation', { ...base, recipient_in_registry: false }],
    ] as const;
    for (const [id, operation] of unsafe) {
      s.addWorkflowManifest({ id, attempt_id: 'attempt-test', kind: 'operation', subjects: [id], creators: [builder], operation });
      s.addWorkflowRequirement({ id: `authority-${id}`, workflow_id: 'field-test', definition_revision: 'v1', scope: 'test_authority', subject_manifest_id: id, allowed_verdicts: ['pass', 'fail'], authorities: [reviewer], independence: 'different_from_manifest_creators' });
      s.recordWorkflowDecision({ id: `pass-${id}`, requirement_id: `authority-${id}`, manifest_id: id, verdict: 'pass', source: 'acceptance:passed' });
      const ticket = create(s);
      s.returnToHuman(builder, ticket.id, { situation: 'This operation is outside the synthetic test boundary.', question: 'Proceed?', recommendation: 'no', why_not_act: 'This decision requires operator approval.', operation_manifest_id: id });
      expect(s.getTicket(ticket.id).status).toBe('awaiting_human');
    }
    s.addWorkflowManifest({ id: 'failed-covered', attempt_id: 'attempt-test', kind: 'operation', subjects: ['failed-covered'], creators: [builder], operation: base });
    s.addWorkflowRequirement({ id: 'failed-check', workflow_id: 'field-test', definition_revision: 'v1', scope: 'test_authority', subject_manifest_id: 'failed-covered', allowed_verdicts: ['pass', 'fail'], authorities: [reviewer], independence: 'different_from_manifest_creators' });
    s.recordWorkflowDecision({ id: 'fail-covered', requirement_id: 'failed-check', manifest_id: 'failed-covered', verdict: 'fail', source: 'acceptance:failed' });
    const t = create(s);
    s.returnToHuman(builder, t.id, { situation: 'The synthetic test failed acceptance.', question: 'Proceed?', recommendation: 'no', why_not_act: 'This decision requires operator approval.', operation_manifest_id: 'failed-covered' });
    expect(s.getTicket(t.id).status).toBe('awaiting_human');
  });
  function decisionStore(actor: Actor = reviewer) {
    const s = new Store(':memory:', undefined, actor);
    s.addWorkflowDefinition({ workflow_id: 'release', revision: 'v1', stages: [{ id: 'review' }] });
    s.addWorkflowRun({ id: 'run-1', workflow_id: 'release', definition_revision: 'v1' });
    s.addWorkflowAttempt({ id: 'attempt-1', run_id: 'run-1', stage_id: 'review', ordinal: 1 });
    s.addWorkflowManifest({ id: 'manifest-a', attempt_id: 'attempt-1', kind: 'output', subjects: ['repo@0123456789012345678901234567890123456789'], creators: [{ name: builder.name, kind: builder.kind }] });
    s.addWorkflowManifest({ id: 'manifest-b', attempt_id: 'attempt-1', kind: 'output', subjects: ['repo@abcdefabcdefabcdefabcdefabcdefabcdefabcd'], creators: [{ name: builder.name, kind: builder.kind }] });
    s.addWorkflowRequirement({
      id: 'visual', workflow_id: 'release', definition_revision: 'v1', scope: 'visual', subject_manifest_id: 'manifest-a',
      allowed_verdicts: ['pass', 'fail'], authorities: [{ name: reviewer.name, kind: reviewer.kind }], independence: 'different_from_manifest_creators',
    });
    return s;
  }

  it('records an authorized independent decision and exact-scope revocation append-only', () => {
    const s = decisionStore();
    const pass = s.recordWorkflowDecision({ id: 'decision-1', requirement_id: 'visual', manifest_id: 'manifest-a', verdict: 'pass', source: 'review:event-1' });
    expect(pass.actor).toEqual(reviewer);
    expect(s.recordWorkflowDecision({ id: 'decision-2', requirement_id: 'visual', manifest_id: 'manifest-a', verdict: 'revocation', source: 'review:event-2', revokes_decision_id: 'decision-1' }).revokes_decision_id).toBe('decision-1');
    expect(() => s.recordWorkflowDecision({ id: 'decision-1', requirement_id: 'visual', manifest_id: 'manifest-a', verdict: 'fail', source: 'review:event-3' })).toThrow(/immutable/);
  });

  it('rejects stale manifests, self-review, aliases, unauthorized actors, and cross-scope revocation', () => {
    const s = decisionStore();
    expect(() => s.recordWorkflowDecision({ id: 'stale', requirement_id: 'visual', manifest_id: 'manifest-b', verdict: 'pass', source: 'review:stale' })).toThrow(/stale or outside/);
    expect(() => decisionStore(builder).recordWorkflowDecision({ id: 'self', requirement_id: 'visual', manifest_id: 'manifest-a', verdict: 'pass', source: 'review:self' })).toThrow(/not authorized/);
    expect(() => decisionStore({ ...reviewer, name: 'reviewer-loop-alias' }).recordWorkflowDecision({ id: 'alias', requirement_id: 'visual', manifest_id: 'manifest-a', verdict: 'pass', source: 'review:alias' })).toThrow(/not authorized/);
    expect(() => decisionStore(orch).recordWorkflowDecision({ id: 'unauthorized', requirement_id: 'visual', manifest_id: 'manifest-a', verdict: 'pass', source: 'review:orch' })).toThrow(/not authorized/);
    s.addWorkflowRequirement({ id: 'technical', workflow_id: 'release', definition_revision: 'v1', scope: 'technical', subject_manifest_id: 'manifest-a', allowed_verdicts: ['pass'], authorities: [{ name: reviewer.name, kind: reviewer.kind }], independence: 'different_from_manifest_creators' });
    s.recordWorkflowDecision({ id: 'technical-pass', requirement_id: 'technical', manifest_id: 'manifest-a', verdict: 'pass', source: 'review:technical' });
    expect(() => s.recordWorkflowDecision({ id: 'wrong-revoke', requirement_id: 'visual', manifest_id: 'manifest-a', verdict: 'revocation', source: 'review:wrong', revokes_decision_id: 'technical-pass' })).toThrow(/same requirement and manifest scope/);
  });

  it('enforces creator independence after exact authority resolution', () => {
    const s = new Store(':memory:', undefined, builder);
    s.addWorkflowDefinition({ workflow_id: 'release', revision: 'v1', stages: [{ id: 'review' }] });
    s.addWorkflowRun({ id: 'run-1', workflow_id: 'release', definition_revision: 'v1' });
    s.addWorkflowAttempt({ id: 'attempt-1', run_id: 'run-1', stage_id: 'review', ordinal: 1 });
    s.addWorkflowManifest({ id: 'manifest-a', attempt_id: 'attempt-1', kind: 'output', subjects: ['repo@0123456789012345678901234567890123456789'], creators: [{ name: builder.name, kind: builder.kind }] });
    s.addWorkflowRequirement({ id: 'builder-scope', workflow_id: 'release', definition_revision: 'v1', scope: 'builder-check', subject_manifest_id: 'manifest-a', allowed_verdicts: ['pass'], authorities: [{ name: builder.name, kind: builder.kind }], independence: 'different_from_manifest_creators' });
    expect(() => s.recordWorkflowDecision({ id: 'self-authorized', requirement_id: 'builder-scope', manifest_id: 'manifest-a', verdict: 'pass', source: 'review:self-authorized' })).toThrow(/created subject manifest/);
  });

  it('refuses decisions when no trusted runtime actor was bound', () => {
    const s = freshStore();
    expect(() => s.recordWorkflowDecision({ id: 'forged', requirement_id: 'visual', manifest_id: 'manifest-a', verdict: 'pass', source: 'review:forged' })).toThrow(/trusted runtime actor/);
  });
});

describe('atomic workflow admission (H-431)', () => {
  function admissionStore() {
    const s = new Store(':memory:', undefined, reviewer);
    s.addWorkflowDefinition({ workflow_id: 'release', revision: 'v1', stages: [{ id: 'build' }] });
    s.addWorkflowRun({ id: 'run-1', workflow_id: 'release', definition_revision: 'v1' });
    s.addWorkflowAttempt({ id: 'attempt-1', run_id: 'run-1', stage_id: 'build', ordinal: 1 });
    s.addWorkflowManifest({ id: 'manifest-a', attempt_id: 'attempt-1', kind: 'input', subjects: ['repo@0123456789012345678901234567890123456789'], creators: [{ name: builder.name, kind: builder.kind }] });
    s.addWorkflowRequirement({
      id: 'technical', workflow_id: 'release', definition_revision: 'v1', scope: 'technical', subject_manifest_id: 'manifest-a',
      allowed_verdicts: ['pass'], authorities: [{ name: reviewer.name, kind: reviewer.kind }], independence: 'different_from_manifest_creators',
    });
    return s;
  }

  it('rolls back create-in-progress and reports structured missing requirements', () => {
    const s = admissionStore();
    expect(() => create(s, { status: 'in_progress', workflow_attempt_id: 'attempt-1' })).toThrow(
      /workflow_admission_denied .*"missing":\["requirement:technical"\]/,
    );
    expect(create(s).id).toBe('H-1');
  });

  it('uses one gate for claim, handoff, and human-answer resume while ordinary tickets remain compatible', () => {
    const s = admissionStore();
    const gated = create(s, { workflow_attempt_id: 'attempt-1' });
    triage(s, gated.id);
    expect(() => s.updateTicket(builder, { ticket_id: gated.id, note: 'claiming', status: 'in_progress' })).toThrow(/requirement:technical/);
    expect(s.getTicket(gated.id)).toMatchObject({ status: 'open', workflow_attempt_id: 'attempt-1' });

    s.recordWorkflowDecision({ id: 'pass-1', requirement_id: 'technical', manifest_id: 'manifest-a', verdict: 'pass', source: 'review:event-1' });
    expect(s.updateTicket(builder, { ticket_id: gated.id, note: 'claiming after review', status: 'in_progress' }).ticket.status).toBe('in_progress');
    s.recordWorkflowDecision({ id: 'revoke-1', requirement_id: 'technical', manifest_id: 'manifest-a', verdict: 'revocation', source: 'review:event-2', revokes_decision_id: 'pass-1' });
    expect(() => s.updateTicket(builder, { ticket_id: gated.id, note: 'handoff after revocation', handoff_to: reviewer.name })).toThrow(/"stale":\["invalidation"\]/);
    expect(s.getTicket(gated.id)).toMatchObject({ status: 'in_progress', assignee: builder.name });

    s.returnToHuman(builder, gated.id, { situation: 'Review was revoked.', question: 'Resume?', recommendation: 'yes', why_not_act: 'This decision requires operator approval.' });
    expect(() => s.answerTicket({ name: 'Operator', kind: 'human' }, gated.id, { answer: 'Resume.', resolution: 'resume' })).toThrow(/workflow_admission_denied/);
    expect(s.getTicket(gated.id).status).toBe('awaiting_human');

    const ordinary = create(s);
    triage(s, ordinary.id);
    expect(s.updateTicket(builder, { ticket_id: ordinary.id, note: 'ordinary claim', status: 'in_progress' }).ticket.status).toBe('in_progress');
  });

  it('rolls back action-report resume when workflow approval is missing', () => {
    const s = admissionStore();
    const gated = create(s, { workflow_attempt_id: 'attempt-1' });
    s.requestAction(builder, gated.id, {
      situation: 'The release is waiting on a DNS record.',
      action: 'Add the release DNS record in the provider dashboard.',
      why_human: 'Only the operator owns the provider credentials.',
    });
    const before = s.getEvents(gated.id).length;

    expect(() => s.reportAction(relayedHuman, gated.id, { did: 'Added the DNS record.' })).toThrow(
      /workflow_admission_denied .*"missing":\["requirement:technical"\]/,
    );
    expect(s.getEvents(gated.id)).toHaveLength(before);
    expect(s.getTicket(gated.id)).toMatchObject({
      status: 'awaiting_human',
      assignee: null,
      workflow_attempt_id: 'attempt-1',
      action: { action: 'Add the release DNS record in the provider dashboard.' },
    });
  });

  it('admits ordinary launch candidates without inventing workflow state', () => {
    const s = freshStore();
    const ticket = create(s); triage(s, ticket.id);
    expect(s.launchAdmission('helmo-dev', builder.name, 'rev:builder-loop:1')).toEqual({
      admitted: true, ticket_id: ticket.id, workflow_attempt_id: null, admission_id: null, launch_id: 'rev:builder-loop:1',
    });
  });

  it('atomically gives parallel workers distinct claims and replays the exact receipt', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helmo-parallel-claims-'));
    const dbPath = join(dir, 'helmo.db');
    try {
      const first = new Store(dbPath);
      const a = create(first, { project: 'R-a' }); triage(first, a.id);
      const b = create(first, { project: 'R-b' }); triage(first, b.id);
      const second = new Store(dbPath);
      const workerA = { ...builder, session: 'rev:builder-a' };
      const workerB = { ...builder, session: 'rev:builder-b' };

      const claimA = first.launchClaim(workerA, 'helmo-dev', builder.name, 'launch-a');
      const claimB = second.launchClaim(workerB, 'helmo-dev', builder.name, 'launch-b');
      expect(claimA).toMatchObject({ claimed: true, ticket_id: a.id, launch_id: 'launch-a' });
      expect(claimB).toMatchObject({ claimed: true, ticket_id: b.id, launch_id: 'launch-b' });
      expect(first.launchClaim(workerA, 'helmo-dev', builder.name, 'launch-a')).toEqual(claimA);
      expect(() => first.launchClaim(workerB, 'helmo-dev', builder.name, 'launch-a')).toThrow(/different scope or worker/);
      expect(first.getTicket(a.id)).toMatchObject({ status: 'in_progress', assignee: builder.name });
      expect(first.getTicket(b.id)).toMatchObject({ status: 'in_progress', assignee: builder.name });
      second.close(); first.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('claims only inside the requested project scope', () => {
    const s = freshStore();
    const other = create(s, { project: 'R-other' }); triage(s, other.id);
    const wanted = create(s, { project: 'R-wanted' }); triage(s, wanted.id);
    expect(s.launchClaim(builder, 'helmo-dev', builder.name, 'launch-scoped', 'R-wanted')).toMatchObject({ ticket_id: wanted.id });
    expect(s.getTicket(other.id).status).toBe('open');
  });

  it('gives two workers in ONE project only the tickets each allowlist names (H-671)', () => {
    const s = freshStore();
    const product = create(s, { project: 'R-31', priority: 2 }); triage(s, product.id);
    const harness = create(s, { project: 'R-31', priority: 0 }); triage(s, harness.id);
    const productWorker = { ...builder, session: 'rev:builder-product' };
    const harnessWorker = { ...builder, session: 'rev:builder-harness' };
    // The higher-priority harness ticket is first in the project queue; the
    // product allowlist must still skip it.
    const p = s.launchClaim(productWorker, 'helmo-dev', builder.name, 'launch-p', 'R-31', [product.id]);
    expect(p).toMatchObject({ claimed: true, ticket_id: product.id, scope: { tickets: [product.id] } });
    expect(s.getTicket(harness.id).status).toBe('open');
    expect(s.launchClaim(harnessWorker, 'helmo-dev', builder.name, 'launch-h', 'R-31', [harness.id])).toMatchObject({ ticket_id: harness.id });
    // A replay must name the same allowlist; a widened one is a different scope.
    expect(s.launchClaim(productWorker, 'helmo-dev', builder.name, 'launch-p', 'R-31', [product.id])).toEqual(p);
    expect(() => s.launchClaim(productWorker, 'helmo-dev', builder.name, 'launch-p', 'R-31', [product.id, harness.id])).toThrow(/different scope/);
    // Resuming held work outside the allowlist refuses rather than dropping it.
    expect(() => s.launchClaim(productWorker, 'helmo-dev', builder.name, 'launch-p2', 'R-31', [harness.id])).toThrow(/launch_claim_scope_conflict/);
    expect(s.launchClaim(productWorker, 'helmo-dev', builder.name, 'launch-p2', 'R-31', [product.id])).toMatchObject({ resumed: true, ticket_id: product.id });
  });

  it('keeps a worker with no allowlist off the tickets its siblings\' allowlists own (H-671)', () => {
    const s = freshStore();
    const lane = create(s, { project: 'R-31', priority: 0 }); triage(s, lane.id);
    const general = create(s, { project: 'R-31', priority: 2 }); triage(s, general.id);
    const role = { ...builder, session: 'rev:builder' };
    const r = s.launchClaim(role, 'helmo-dev', builder.name, 'launch-r', undefined, undefined, [lane.id]);
    expect(r).toMatchObject({ ticket_id: general.id, scope: { exclude_tickets: [lane.id] } });
    expect(s.getTicket(lane.id).status).toBe('open');
    expect(() => s.launchClaim(role, 'helmo-dev', builder.name, 'launch-r2', undefined, undefined, [general.id])).toThrow(/launch_claim_scope_conflict/);
    expect(() => s.launchClaim(role, 'helmo-dev', builder.name, 'launch-x', undefined, [general.id], [lane.id])).toThrow(/not both/);
  });

  it('keeps every readiness gate inside an allowlist and refuses a malformed one', () => {
    const s = freshStore();
    const blocker = create(s); triage(s, blocker.id);
    const blocked = create(s, { deps: [{ to: blocker.id, type: 'blocks' }] }); triage(s, blocked.id);
    const dated = create(s, { not_before: '2999-01-01' }); triage(s, dated.id);
    const held = create(s); triage(s, held.id);
    legacyHoldUpdate(s, orch, { ticket_id: held.id, note: 'held', capacity_hold: { reason: 'r', provenance: 'p', reconsider_when: 'w' } });
    const untriaged = create(s);
    const gated = [blocked.id, dated.id, held.id, untriaged.id];
    expect(s.launchClaim(builder, 'helmo-dev', builder.name, 'launch-gated', undefined, gated)).toEqual({ admitted: false, launch_id: 'launch-gated' });
    for (const id of gated) expect(s.getTicket(id).status).toBe('open');
    // Positive control: the same call reaches a ready ticket once it is listed.
    expect(s.launchClaim(builder, 'helmo-dev', builder.name, 'launch-ready', undefined, [...gated, blocker.id])).toMatchObject({ ticket_id: blocker.id });
    for (const bad of [[], [''], [' H-1'], [blocker.id, blocker.id]]) {
      expect(() => s.launchClaim(builder, 'helmo-dev', builder.name, `launch-bad-${bad.length}`, undefined, bad)).toThrow(/distinct exact ticket ids/);
    }
  });

  describe('supervised execution ownership (H-574)', () => {
    const workerA: Actor = { ...builder, session: 'rev:builder-a' };
    const workerB: Actor = { ...builder, session: 'rev:builder-b' };
    const genA: Actor = { ...workerA, generation: 'launch-a' };
    const genB: Actor = { ...workerB, generation: 'launch-b' };

    function twoClaims(s: Store) {
      const a = create(s, { project: 'R-a' }); triage(s, a.id);
      const b = create(s, { project: 'R-b' }); triage(s, b.id);
      expect(s.launchClaim(workerA, 'helmo-dev', builder.name, 'launch-a')).toMatchObject({ ticket_id: a.id });
      expect(s.launchClaim(workerB, 'helmo-dev', builder.name, 'launch-b')).toMatchObject({ ticket_id: b.id });
      return { a, b };
    }

    it('refuses every execution write by a same-role sibling, and keeps the claim intact', () => {
      const s = freshStore();
      const { a } = twoClaims(s);
      const before = s.getEvents(a.id).length;
      for (const write of [
        () => s.updateTicket(genB, { ticket_id: a.id, note: 'closing it', status: 'done' }),
        () => s.updateTicket(genB, { ticket_id: a.id, note: 'passing it on', handoff_to: 'reviewer-loop' }),
        () => s.updateTicket(genB, { ticket_id: a.id, note: 'retitle', title: 'Mine now' }),
        () => s.updateTicket(genB, { ticket_id: a.id, note: 'taking it', status: 'in_progress', takeover: true }),
        () => s.updateTicket(genB, { ticket_id: a.id, note: 'evidence', evidence: [{ kind: 'other', ref: 'x' }] }),
        () => s.returnToHuman(genB, a.id, { situation: 's', question: 'q', recommendation: 'r', why_not_act: 'This decision requires operator approval.' }),
        () => s.recordProductCompletion(genB, { ticket_id: a.id, artifacts: [{ ref: `helmo@${'a'.repeat(40)}`, author: 'builder-loop' }], note: 'ready' }),
        // a legacy session that merely chose the role name, even A's session
        () => s.updateTicket(builder, { ticket_id: a.id, note: 'closing it', status: 'done' }),
        () => s.updateTicket(workerA, { ticket_id: a.id, note: 'closing it', status: 'done' }),
      ]) expect(write).toThrow(/execution_claim_held/);
      expect(s.getEvents(a.id)).toHaveLength(before);
      expect(s.getTicket(a.id)).toMatchObject({ status: 'in_progress', assignee: builder.name });

      // Coordination still works, and the owner's own close is the positive control.
      s.updateTicket(genB, { ticket_id: a.id, note: 'FYI the importer schema moved' });
      expect(s.updateTicket(genA, { ticket_id: a.id, note: 'built', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'other', ref: 'x' }] }).ticket.status).toBe('done');
    });

    it('fences an ended generation from every write and refuses its historical receipt', () => {
      const s = freshStore();
      const { a, b } = twoClaims(s);
      s.updateTicket(genA, { ticket_id: a.id, note: 'built', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'other', ref: 'x' }] });
      expect(() => s.updateTicket(genA, { ticket_id: a.id, note: 'one more thing' })).toThrow(/stale_generation/);
      expect(() => s.updateTicket(genA, { ticket_id: b.id, note: 'helping out' })).toThrow(/stale_generation/);
      expect(() => create(s, { title: 'late child' })).not.toThrow();
      expect(() => s.createTicket(genA, { title: 'late child', body: 'b', workstream: 'helmo-dev', type: 'build' })).toThrow(/stale_generation/);
      expect(() => s.launchClaim(workerA, 'helmo-dev', builder.name, 'launch-a')).toThrow(/launch_claim_stale/);
      // A fresh launch of the same worker is a new generation and works.
      expect(s.launchClaim(workerA, 'helmo-dev', builder.name, 'launch-a2')).toEqual({ admitted: false, launch_id: 'launch-a2' });
    });

    it('resumes unfinished work with the same worker and retires the orphaned generation', () => {
      const s = freshStore();
      const { a } = twoClaims(s);
      const other = create(s, { project: 'R-a' }); triage(s, other.id);
      const resumed = s.launchClaim(workerA, 'helmo-dev', builder.name, 'launch-a2');
      expect(resumed).toMatchObject({ claimed: true, resumed: true, ticket_id: a.id, launch_id: 'launch-a2' });
      expect(s.getTicket(other.id).status).toBe('open');
      // The previous child, still alive after its loop, is now fenced.
      expect(() => s.updateTicket(genA, { ticket_id: a.id, note: 'late write', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' } })).toThrow(/stale_generation/);
      expect(() => s.launchClaim(workerA, 'helmo-dev', builder.name, 'launch-a')).toThrow(/launch_claim_stale/);
      expect(s.launchClaim(workerA, 'helmo-dev', builder.name, 'launch-a2')).toEqual(resumed);
      const genA2 = { ...workerA, generation: 'launch-a2' };
      expect(s.updateTicket(genA2, { ticket_id: a.id, note: 'built', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'other', ref: 'x' }] }).ticket.status).toBe('done');
    });

    it('preserves live claims and generation fences across rebuild, pruning claims for non-event tickets', () => {
      const s = freshStore();
      const { a, b } = twoClaims(s);
      s.updateTicket(genB, { ticket_id: b.id, note: 'built', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'other', ref: 'x' }] });

      const db = (s as unknown as { db: Database.Database }).db;
      db.prepare("INSERT INTO tickets (id, title, body, workstream, type, status, priority, labels, evidence, blast_radius, created_at, updated_at, tokens_total, cost_usd_total) VALUES ('H-99','orphan','','w','ops','in_progress',2,'[]','[]','none','1787863040.0','1787863040.0',0,0)").run();
      db.prepare("INSERT INTO launch_claims (launch_id, ticket_id, claim, created_at) VALUES ('orphan-launch', 'H-99', '{}', '1787863040.0')").run();
      db.prepare("INSERT INTO execution_claims (ticket_id, session, generation, created_at) VALUES ('H-99', 'rev:orphan', 'orphan-launch', '1787863040.0')").run();

      s.rebuild();

      expect(() => s.updateTicket(genB, { ticket_id: a.id, note: 'stale sibling' })).toThrow(/stale_generation/);
      expect(() => s.updateTicket(genB, { ticket_id: b.id, note: 'late write' })).toThrow(/stale_generation/);
      expect(s.launchClaim(workerA, 'helmo-dev', builder.name, 'launch-a2')).toMatchObject({ resumed: true, ticket_id: a.id });
      expect(db.prepare("SELECT launch_id FROM launch_claims WHERE launch_id = 'orphan-launch'").get()).toBeUndefined();
      expect(db.prepare("SELECT ticket_id FROM execution_claims WHERE ticket_id = 'H-99'").get()).toBeUndefined();
    });

    it('refuses to resume held work outside the requested scope', () => {
      const s = freshStore();
      twoClaims(s);
      expect(() => s.launchClaim(workerA, 'helmo-dev', builder.name, 'launch-a2', 'R-b')).toThrow(/launch_claim_scope_conflict/);
    });

    it('releases a held claim that is date-gated instead of resuming it, and claims it once the gate opens (H-710)', () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2030-01-01T15:00:00.000Z'));
        const s = freshStore();
        const a = create(s); triage(s, a.id);
        expect(s.launchClaim(workerA, 'helmo-dev', builder.name, 'launch-a')).toMatchObject({ ticket_id: a.id });
        s.updateTicket(genA, { ticket_id: a.id, note: 'deploy waits for the window', not_before: '2030-01-01T17:30:00Z' });

        // Before the gate: no resume, the claim ends, and the ticket stays the worker's.
        vi.setSystemTime(new Date('2030-01-01T15:10:00.000Z'));
        expect(s.launchClaim(workerA, 'helmo-dev', builder.name, 'launch-a2')).toEqual({ admitted: false, launch_id: 'launch-a2' });
        expect(s.getTicket(a.id)).toMatchObject({ status: 'open', assignee: builder.name });
        expect(s.getEvents(a.id).at(-1)?.payload).toMatchObject({ note: expect.stringMatching(/gated until 2030-01-01T17:30:00/) });
        expect(() => s.updateTicket(genA, { ticket_id: a.id, note: 'late write' })).toThrow(/stale_generation/);
        const idleSeq = s.maxSeq();

        // Every later poll before the gate launches nothing and wakes nothing,
        // while other ready work is free to be drawn.
        vi.setSystemTime(new Date('2030-01-01T15:12:00.000Z'));
        expect(s.launchClaim(workerA, 'helmo-dev', builder.name, 'launch-a3')).toEqual({ admitted: false, launch_id: 'launch-a3' });
        expect(s.wakeCheck(idleSeq, 'helmo-dev', builder.name).newly_ready_ids).toEqual([]);
        const other = create(s); triage(s, other.id);
        expect(s.launchClaim(workerA, 'helmo-dev', builder.name, 'launch-a4')).toMatchObject({ claimed: true, ticket_id: other.id });
        s.updateTicket({ ...workerA, generation: 'launch-a4' }, { ticket_id: other.id, note: 'built', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'other', ref: 'x' }] });
        expect(s.getTicket(a.id).status).toBe('open');

        // The gate opening is the wake, and the ordinary claim takes it once.
        vi.setSystemTime(new Date('2030-01-01T17:31:00.000Z'));
        expect(s.wakeCheck(idleSeq, 'helmo-dev', builder.name).newly_ready_ids).toEqual([a.id]);
        expect(s.launchClaim(workerA, 'helmo-dev', builder.name, 'launch-a5')).toMatchObject({ claimed: true, ticket_id: a.id });
        expect(s.launchClaim(workerA, 'helmo-dev', builder.name, 'launch-a6')).toMatchObject({ resumed: true, ticket_id: a.id });
      } finally {
        vi.useRealTimers();
      }
    });

    it('lets the operator release claimed work, which ends the claim', () => {
      const s = freshStore();
      const { a } = twoClaims(s);
      s.updateTicket(orch, { ticket_id: a.id, note: 'putting this down for the morning', status: 'open' });
      expect(s.getTicket(a.id)).toMatchObject({ status: 'open', assignee: builder.name });
      expect(() => s.updateTicket(genA, { ticket_id: a.id, note: 'still mine?' })).toThrow(/stale_generation/);
    });

    it('records a launch whose worker states a different generation as a conflict', () => {
      const s = freshStore();
      const t = create(s); triage(s, t.id);
      expect(() => s.launchClaim(genB, 'helmo-dev', builder.name, 'launch-other')).toThrow(/supervised_identity_conflict/);
      expect(s.getTicket(t.id).status).toBe('open');
    });

    it('leaves desk claims without a generation on the old rules', () => {
      const s = freshStore();
      const t = create(s); triage(s, t.id);
      s.updateTicket(builder, { ticket_id: t.id, note: 'on it', status: 'in_progress' });
      expect(s.updateTicket(builder, { ticket_id: t.id, note: 'done', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'other', ref: 'x' }] }).ticket.status).toBe('done');
    });
  });

  it('rolls back the claim when workflow admission is denied', () => {
    const s = admissionStore();
    const ticket = create(s, { workflow_attempt_id: 'attempt-1' }); triage(s, ticket.id);
    expect(() => s.launchClaim(builder, 'helmo-dev', builder.name, 'launch-denied')).toThrow(/workflow_admission_denied/);
    expect(s.getTicket(ticket.id).status).toBe('open');
  });

  it('observes the launch gate without consuming a workflow admission', () => {
    const s = admissionStore();
    const ticket = create(s, { workflow_attempt_id: 'attempt-1' }); triage(s, ticket.id);
    const query = { ready: true, workstream: 'helmo-dev', caller: builder.name, limit: 1 };
    expect(s.listTickets(query).map((t) => t.id)).toEqual([ticket.id]);
    expect(s.listTickets({ ...query, launchable: true })).toEqual([]);
    s.recordWorkflowDecision({ id: 'pass-1', requirement_id: 'technical', manifest_id: 'manifest-a', verdict: 'pass', source: 'review:event-1' });
    const seq = s.maxSeq();
    expect(s.listTickets({ ...query, launchable: true }).map((t) => t.id)).toEqual([ticket.id]);
    expect(s.maxSeq()).toBe(seq);
    expect(s.launchClaim(builder, 'helmo-dev', builder.name, 'actual-launch')).toMatchObject({ claimed: true, ticket_id: ticket.id });
  });

  it('refuses a second launch admission on the claim path too', () => {
    // launch-claim admits through the same rule as launch-admit. Minting its
    // own would let a candidate released back to the queue draw a fresh
    // workflow permission per launch id.
    const s = admissionStore();
    const ticket = create(s, { workflow_attempt_id: 'attempt-1' }); triage(s, ticket.id);
    s.recordWorkflowDecision({ id: 'pass-1', requirement_id: 'technical', manifest_id: 'manifest-a', verdict: 'pass', source: 'review:event-1' });
    expect(s.launchClaim(builder, 'helmo-dev', builder.name, 'launch-one')).toMatchObject({ claimed: true, ticket_id: ticket.id });
    s.updateTicket({ ...builder, generation: 'launch-one' }, { ticket_id: ticket.id, note: 'released back to the queue', status: 'open' });
    expect(() => s.launchClaim(builder, 'helmo-dev', builder.name, 'launch-two')).toThrow(/"stale":\["launch"\]/);
    expect(s.getTicket(ticket.id).status).toBe('open');
  });

  describe('a workflow-bound claim across launches (H-687)', () => {
    const worker: Actor = { ...builder, session: 'rev:builder-a' };
    function heldWorkflowClaim() {
      const s = admissionStore();
      const ticket = create(s, { workflow_attempt_id: 'attempt-1' }); triage(s, ticket.id);
      s.recordWorkflowDecision({ id: 'pass-1', requirement_id: 'technical', manifest_id: 'manifest-a', verdict: 'pass', source: 'review:event-1' });
      const first = s.launchClaim(worker, 'helmo-dev', builder.name, 'launch-1');
      expect(first).toMatchObject({ claimed: true, ticket_id: ticket.id, launch_id: 'launch-1' });
      return { s, ticket, admissionId: first.admission_id as string };
    }

    it('names the launch its admission belongs to, so the resumed launch can revalidate it', () => {
      const { s, ticket, admissionId } = heldWorkflowClaim();
      const resumed = s.launchClaim(worker, 'helmo-dev', builder.name, 'launch-2');
      expect(resumed).toMatchObject({ resumed: true, ticket_id: ticket.id, launch_id: 'launch-2', admission_id: admissionId, admission_launch_id: 'launch-1' });
      expect(s.revalidateLaunch(admissionId, resumed.admission_launch_id as string)).toMatchObject({ valid: true });
      expect(() => s.revalidateLaunch(admissionId, 'launch-2')).toThrow(/does not match/);
    });

    it('keeps resuming a date-gated workflow claim, whose spent admission a release would strand (H-710)', () => {
      const { s, ticket } = heldWorkflowClaim();
      s.updateTicket({ ...worker, generation: 'launch-1' }, { ticket_id: ticket.id, note: 'later', not_before: '2999-01-01' });
      expect(s.launchClaim(worker, 'helmo-dev', builder.name, 'launch-2')).toMatchObject({ resumed: true, ticket_id: ticket.id });
    });

    it('returns a claim whose authority is gone to the human and frees the worker', () => {
      const { s, ticket, admissionId } = heldWorkflowClaim();
      s.quarantineLaunch(admissionId, 'launch-1', 'authority failed revalidation after model output');
      const next = create(s); triage(s, next.id);
      // The worker is not wedged on the held ticket: it draws the next one.
      expect(s.launchClaim(worker, 'helmo-dev', builder.name, 'launch-2')).toMatchObject({ claimed: true, ticket_id: next.id });
      expect(s.getTicket(ticket.id)).toMatchObject({ status: 'open', needs_human: true, assignee: builder.name });
      expect(s.getTicket(ticket.id).sitting).toMatch(/lost its launch authority/);
      // Withheld from every agent queue, and the old generation is fenced.
      expect(s.listTickets({ ready: true, workstream: 'helmo-dev', caller: builder.name }).map((t) => t.id)).not.toContain(ticket.id);
      expect(() => s.updateTicket({ ...worker, generation: 'launch-1' }, { ticket_id: ticket.id, note: 'late' })).toThrow(/stale_generation/);
    });
  });

  it('denies missing evidence, then issues one idempotent exact launch admission', () => {
    const s = admissionStore();
    const ticket = create(s, { workflow_attempt_id: 'attempt-1' }); triage(s, ticket.id);
    expect(() => s.launchAdmission('helmo-dev', builder.name, 'rev:builder-loop:1')).toThrow(/"missing":\["requirement:technical"\]/);
    s.recordWorkflowDecision({ id: 'pass-1', requirement_id: 'technical', manifest_id: 'manifest-a', verdict: 'pass', source: 'review:event-1' });
    const first = s.launchAdmission('helmo-dev', builder.name, 'rev:builder-loop:1');
    expect(first).toMatchObject({ admitted: true, ticket_id: ticket.id, workflow_attempt_id: 'attempt-1', launch_id: 'rev:builder-loop:1' });
    expect(s.launchAdmission('helmo-dev', builder.name, 'rev:builder-loop:1')).toEqual(first);
    expect(() => s.launchAdmission('helmo-dev', builder.name, 'rev:builder-loop:2')).toThrow(/"stale":\["launch"\]/);
  });

  it('shares an exact admission across separate store instances', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helmo-launch-instances-'));
    const dbPath = join(dir, 'helmo.db');
    const first = new Store(dbPath, undefined, reviewer);
    first.addWorkflowDefinition({ workflow_id: 'release', revision: 'v1', stages: [{ id: 'build' }] });
    first.addWorkflowRun({ id: 'run-1', workflow_id: 'release', definition_revision: 'v1' });
    first.addWorkflowAttempt({ id: 'attempt-1', run_id: 'run-1', stage_id: 'build', ordinal: 1 });
    const ticket = create(first, { workflow_attempt_id: 'attempt-1' }); triage(first, ticket.id);
    const admitted = first.launchAdmission('helmo-dev', builder.name, 'rev:builder-loop:1');
    const second = new Store(dbPath, undefined, reviewer);
    expect(second.launchAdmission('helmo-dev', builder.name, 'rev:builder-loop:1')).toEqual(admitted);
    expect(() => second.launchAdmission('helmo-dev', builder.name, 'rev:builder-loop:2')).toThrow(/"stale":\["launch"\]/);
    second.close(); first.close(); rmSync(dir, { recursive: true, force: true });
  });

  it('leaves no admission after denial and succeeds after the failure is repaired', () => {
    const s = admissionStore();
    const ticket = create(s, { workflow_attempt_id: 'attempt-1' }); triage(s, ticket.id);
    expect(() => s.launchAdmission('helmo-dev', builder.name, 'rev:builder-loop:1')).toThrow(/"missing":\["requirement:technical"\]/);
    s.recordWorkflowDecision({ id: 'pass-after-denial', requirement_id: 'technical', manifest_id: 'manifest-a', verdict: 'pass', source: 'review:recovered' });
    expect(s.launchAdmission('helmo-dev', builder.name, 'rev:builder-loop:1')).toMatchObject({ admitted: true, ticket_id: ticket.id });
  });

  it('reads and revalidates the exact captured launch evidence', () => {
    const s = admissionStore();
    const ticket = create(s, { workflow_attempt_id: 'attempt-1' }); triage(s, ticket.id);
    s.recordWorkflowDecision({ id: 'pass-1', requirement_id: 'technical', manifest_id: 'manifest-a', verdict: 'pass', source: 'review:event-1' });
    const admitted = s.launchAdmission('helmo-dev', builder.name, 'rev:builder-loop:1');
    const admissionId = admitted.admission_id as string;
    expect(s.launchReceipt(admissionId, 'rev:builder-loop:1')).toMatchObject({
      id: admissionId, launch_id: 'rev:builder-loop:1', workflow_id: 'release', definition_revision: 'v1',
      evidence: [{ requirement: { id: 'technical' }, manifest: { id: 'manifest-a' }, decision: { id: 'pass-1' } }],
    });
    expect(s.revalidateLaunch(admissionId, 'rev:builder-loop:1')).toEqual({ valid: true, admission_id: admissionId, launch_id: 'rev:builder-loop:1', attempt_id: 'attempt-1' });
    expect(() => s.launchReceipt(admissionId, 'rev:builder-loop:other')).toThrow(/does not match/);
  });

  it('fails closed when a same-revision requirement is added after launch admission', () => {
    const s = admissionStore();
    const ticket = create(s, { workflow_attempt_id: 'attempt-1' }); triage(s, ticket.id);
    s.recordWorkflowDecision({ id: 'pass-1', requirement_id: 'technical', manifest_id: 'manifest-a', verdict: 'pass', source: 'review:event-1' });
    const admitted = s.launchAdmission('helmo-dev', builder.name, 'rev:builder-loop:1');
    s.addWorkflowRequirement({
      id: 'later', workflow_id: 'release', definition_revision: 'v1', stage_id: 'build', scope: 'security', subject_manifest_id: 'manifest-a',
      allowed_verdicts: ['pass'], authorities: [{ name: reviewer.name, kind: reviewer.kind }], independence: 'different_from_manifest_creators',
    });

    expect(() => s.revalidateLaunch(admitted.admission_id as string, 'rev:builder-loop:1')).toThrow(
      /workflow_admission_denied .*"missing":\["requirement:later"\]/,
    );
  });

  it('fails closed after authority changes and quarantines an interrupted launch idempotently', () => {
    const s = admissionStore();
    const ticket = create(s, { workflow_attempt_id: 'attempt-1' }); triage(s, ticket.id);
    s.recordWorkflowDecision({ id: 'pass-1', requirement_id: 'technical', manifest_id: 'manifest-a', verdict: 'pass', source: 'review:event-1' });
    const admitted = s.launchAdmission('helmo-dev', builder.name, 'rev:builder-loop:1');
    const admissionId = admitted.admission_id as string;
    s.recordWorkflowDecision({ id: 'revoke-1', requirement_id: 'technical', manifest_id: 'manifest-a', verdict: 'revocation', source: 'review:event-2', revokes_decision_id: 'pass-1' });
    expect(() => s.revalidateLaunch(admissionId, 'rev:builder-loop:1')).toThrow(/invalidation/);
    const first = s.quarantineLaunch(admissionId, 'rev:builder-loop:1', 'worker exited before outcome');
    expect(s.quarantineLaunch(admissionId, 'rev:builder-loop:1', 'different replay wording')).toEqual(first);
    expect(() => s.quarantineLaunch(admissionId, 'rev:builder-loop:other', 'wrong launch')).toThrow(/does not match/);
  });

  it('shares recovery state between store instances without touching another run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helmo-launch-recovery-'));
    const dbPath = join(dir, 'helmo.db');
    try {
      const first = new Store(dbPath, undefined, reviewer);
      first.addWorkflowDefinition({ workflow_id: 'release', revision: 'v1', stages: [{ id: 'build' }] });
      for (const suffix of ['a', 'b']) {
        first.addWorkflowRun({ id: `run-${suffix}`, workflow_id: 'release', definition_revision: 'v1' });
        first.addWorkflowAttempt({ id: `attempt-${suffix}`, run_id: `run-${suffix}`, stage_id: 'build', ordinal: 1 });
      }
      const ticket = create(first, { workflow_attempt_id: 'attempt-a' }); triage(first, ticket.id);
      const other = create(first, { workflow_attempt_id: 'attempt-b' }); triage(first, other.id);
      const admitted = first.launchAdmission('helmo-dev', builder.name, 'rev:builder-loop:1');
      const admissionId = admitted.admission_id as string;
      const second = new Store(dbPath, undefined, reviewer);
      second.quarantineLaunch(admissionId, 'rev:builder-loop:1', 'crash boundary');
      expect(() => first.revalidateLaunch(admissionId, 'rev:builder-loop:1')).toThrow(/invalidation/);
      expect(first.updateTicket(builder, { ticket_id: other.id, note: 'other run remains usable', status: 'in_progress' }).ticket.status).toBe('in_progress');
      second.close(); first.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('workflow invalidation and quarantine (H-432)', () => {
  it('quarantines only the revoked branch and its descendants while preserving its history', () => {
    const s = new Store(':memory:', undefined, reviewer);
    s.addWorkflowDefinition({ workflow_id: 'branching', revision: 'v1', stages: [
      { id: 'left' }, { id: 'right' }, { id: 'publish', after: ['left', 'right'] },
    ] });
    s.addWorkflowRun({ id: 'run-1', workflow_id: 'branching', definition_revision: 'v1' });
    for (const stage of ['left', 'right', 'publish']) s.addWorkflowAttempt({ id: `attempt-${stage}`, run_id: 'run-1', stage_id: stage, ordinal: 1 });
    for (const stage of ['left', 'right']) {
      s.addWorkflowManifest({ id: `manifest-${stage}`, attempt_id: `attempt-${stage}`, kind: 'output', subjects: [`repo@${stage}`], creators: [builder] });
      s.addWorkflowRequirement({ id: `review-${stage}`, workflow_id: 'branching', definition_revision: 'v1', stage_id: stage, scope: 'technical', subject_manifest_id: `manifest-${stage}`, allowed_verdicts: ['pass'], authorities: [reviewer], independence: 'different_from_manifest_creators' });
      s.recordWorkflowDecision({ id: `pass-${stage}`, requirement_id: `review-${stage}`, manifest_id: `manifest-${stage}`, verdict: 'pass', source: `review:${stage}` });
    }
    const tickets = new Map(['left', 'right', 'publish'].map((stage) => [stage, create(s, { workflow_attempt_id: `attempt-${stage}` })]));
    for (const ticket of tickets.values()) triage(s, ticket.id);
    for (const stage of ['left', 'right']) s.updateTicket(builder, { ticket_id: tickets.get(stage)!.id, note: 'start', status: 'in_progress' });
    const db = (s as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db;
    for (const stage of ['left', 'right']) db.prepare('INSERT INTO workflow_outcomes (attempt_id, outcome, created_at) VALUES (?, ?, ?)').run(`attempt-${stage}`, JSON.stringify({ outcome: 'advanced' }), new Date().toISOString());
    s.updateTicket(builder, { ticket_id: tickets.get('publish')!.id, note: 'start', status: 'in_progress' });

    s.recordWorkflowDecision({ id: 'revoke-left', requirement_id: 'review-left', manifest_id: 'manifest-left', verdict: 'revocation', source: 'review:withdrawn', revokes_decision_id: 'pass-left' });
    expect(() => s.updateTicket(builder, { ticket_id: tickets.get('left')!.id, note: 'resume', handoff_to: reviewer.name })).toThrow(/"stale":\["invalidation"\]/);
    expect(() => s.updateTicket(builder, { ticket_id: tickets.get('publish')!.id, note: 'resume', handoff_to: reviewer.name })).toThrow(/"stale":\["invalidation"\]/);
    expect(s.updateTicket(builder, { ticket_id: tickets.get('right')!.id, note: 'handoff unaffected branch', handoff_to: reviewer.name }).ticket.assignee).toBe(reviewer.name);
  });

  it('superseding an exact manifest quarantines admissions that used the old bytes', () => {
    const s = new Store(':memory:', undefined, reviewer);
    s.addWorkflowDefinition({ workflow_id: 'release', revision: 'v1', stages: [{ id: 'review' }] });
    s.addWorkflowRun({ id: 'run-1', workflow_id: 'release', definition_revision: 'v1' });
    s.addWorkflowAttempt({ id: 'attempt-1', run_id: 'run-1', stage_id: 'review', ordinal: 1 });
    s.addWorkflowManifest({ id: 'old', attempt_id: 'attempt-1', kind: 'input', subjects: ['repo@old'], creators: [builder] });
    s.addWorkflowRequirement({ id: 'check', workflow_id: 'release', definition_revision: 'v1', scope: 'technical', subject_manifest_id: 'old', allowed_verdicts: ['pass'], authorities: [reviewer], independence: 'different_from_manifest_creators' });
    s.recordWorkflowDecision({ id: 'pass', requirement_id: 'check', manifest_id: 'old', verdict: 'pass', source: 'review:old' });
    const ticket = create(s, { workflow_attempt_id: 'attempt-1' }); triage(s, ticket.id);
    s.updateTicket(builder, { ticket_id: ticket.id, note: 'start', status: 'in_progress' });
    s.addWorkflowManifest({ id: 'new', attempt_id: 'attempt-1', kind: 'input', subjects: ['repo@new'], creators: [builder], supersedes_manifest_id: 'old' });
    expect(() => s.updateTicket(builder, { ticket_id: ticket.id, note: 'resume', handoff_to: reviewer.name })).toThrow(/invalidation/);
  });

  it('refuses every ticket mutation that could launder a quarantined attempt', () => {
    const s = new Store(':memory:', undefined, reviewer);
    s.addWorkflowDefinition({ workflow_id: 'release', revision: 'v1', stages: [{ id: 'review' }] });
    s.addWorkflowRun({ id: 'run-1', workflow_id: 'release', definition_revision: 'v1' });
    s.addWorkflowAttempt({ id: 'attempt-1', run_id: 'run-1', stage_id: 'review', ordinal: 1 });
    s.addWorkflowManifest({ id: 'old', attempt_id: 'attempt-1', kind: 'output', subjects: ['repo@old'], creators: [builder] });
    s.addWorkflowRequirement({ id: 'check', workflow_id: 'release', definition_revision: 'v1', scope: 'technical', subject_manifest_id: 'old', allowed_verdicts: ['pass'], authorities: [reviewer], independence: 'different_from_manifest_creators' });
    s.recordWorkflowDecision({ id: 'pass', requirement_id: 'check', manifest_id: 'old', verdict: 'pass', source: 'review:old' });
    const ticket = create(s, { workflow_attempt_id: 'attempt-1' });
    const parent = create(s);
    const replacementParent = create(s);
    s.linkTickets(builder, ticket.id, parent.id, 'parent', 'add');
    triage(s, ticket.id);
    s.updateTicket(builder, { ticket_id: ticket.id, note: 'start', status: 'in_progress' });
    s.addWorkflowManifest({ id: 'new', attempt_id: 'attempt-1', kind: 'output', subjects: ['repo@new'], creators: [builder], supersedes_manifest_id: 'old' });

    expect(() => s.updateTicket(builder, { ticket_id: ticket.id, note: 'finish stale output', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'commit', ref: 'helmo@stale' }] })).toThrow(/invalidation/);
    expect(() => s.updateTicket(builder, { ticket_id: ticket.id, note: 'cancel stale output', status: 'cancelled' })).toThrow(/invalidation/);
    expect(() => s.updateTicket(builder, { ticket_id: ticket.id, note: 'rename stale output', labels: ['accepted'] })).toThrow(/invalidation/);
    expect(() => s.linkTickets(builder, ticket.id, parent.id, 'parent', 'remove')).toThrow(/invalidation/);
    expect(() => s.linkTickets(builder, ticket.id, replacementParent.id, 'parent', 'add')).toThrow(/invalidation/);
    expect(() => create(s, { workflow_attempt_id: 'attempt-1' })).toThrow(/cannot be cloned/);
    expect(() => s.updateTicket(builder, { ticket_id: ticket.id, note: 'unbind stale output', workflow_attempt_id: undefined } as never)).toThrow(/immutable ticket binding/);
    expect(s.getTicket(ticket.id)).toMatchObject({ status: 'in_progress', labels: [], workflow_attempt_id: 'attempt-1' });

    s.rebuild();
    expect(s.getTicket(ticket.id)).toMatchObject({ status: 'in_progress', labels: [], workflow_attempt_id: 'attempt-1' });
  });

  it.each(['done', 'cancelled'] as const)('refuses awaiting-human resolution as %s after quarantine', (resolution) => {
    const s = new Store(':memory:', undefined, reviewer);
    s.addWorkflowDefinition({ workflow_id: 'release', revision: 'v1', stages: [{ id: 'review' }] });
    s.addWorkflowRun({ id: 'run-1', workflow_id: 'release', definition_revision: 'v1' });
    s.addWorkflowAttempt({ id: 'attempt-1', run_id: 'run-1', stage_id: 'review', ordinal: 1 });
    s.addWorkflowManifest({ id: 'old', attempt_id: 'attempt-1', kind: 'output', subjects: ['repo@old'], creators: [builder] });
    s.addWorkflowRequirement({ id: 'check', workflow_id: 'release', definition_revision: 'v1', scope: 'technical', subject_manifest_id: 'old', allowed_verdicts: ['pass'], authorities: [reviewer], independence: 'different_from_manifest_creators' });
    s.recordWorkflowDecision({ id: 'pass', requirement_id: 'check', manifest_id: 'old', verdict: 'pass', source: 'review:old' });
    const ticket = create(s, { workflow_attempt_id: 'attempt-1' });
    triage(s, ticket.id);
    s.updateTicket(builder, { ticket_id: ticket.id, note: 'start', status: 'in_progress' });
    s.returnToHuman(builder, ticket.id, { situation: 'The release is ready.', question: 'Close it?', recommendation: 'yes', why_not_act: 'This decision requires operator approval.' });
    s.addWorkflowManifest({ id: 'new', attempt_id: 'attempt-1', kind: 'output', subjects: ['repo@new'], creators: [builder], supersedes_manifest_id: 'old' });
    const before = s.getEvents(ticket.id).length;

    expect(() => s.answerTicket(relayedHuman, ticket.id, { answer: 'Close it.', resolution })).toThrow(/invalidation/);
    expect(s.getEvents(ticket.id)).toHaveLength(before);
    expect(s.getTicket(ticket.id)).toMatchObject({ status: 'awaiting_human', workflow_attempt_id: 'attempt-1' });
  });

  it('quarantines an admission when a later decision replaces the admitted verdict', () => {
    const s = new Store(':memory:', undefined, reviewer);
    s.addWorkflowDefinition({ workflow_id: 'release', revision: 'v1', stages: [{ id: 'review' }] });
    s.addWorkflowRun({ id: 'run-1', workflow_id: 'release', definition_revision: 'v1' });
    s.addWorkflowAttempt({ id: 'attempt-1', run_id: 'run-1', stage_id: 'review', ordinal: 1 });
    s.addWorkflowManifest({ id: 'output', attempt_id: 'attempt-1', kind: 'output', subjects: ['repo@candidate'], creators: [builder] });
    s.addWorkflowRequirement({ id: 'check', workflow_id: 'release', definition_revision: 'v1', scope: 'technical', subject_manifest_id: 'output', allowed_verdicts: ['pass', 'fail'], authorities: [reviewer], independence: 'different_from_manifest_creators' });
    s.recordWorkflowDecision({ id: 'pass', requirement_id: 'check', manifest_id: 'output', verdict: 'pass', source: 'review:pass' });
    const ticket = create(s, { workflow_attempt_id: 'attempt-1' }); triage(s, ticket.id);
    s.updateTicket(builder, { ticket_id: ticket.id, note: 'start', status: 'in_progress' });

    s.recordWorkflowDecision({ id: 'later-fail', requirement_id: 'check', manifest_id: 'output', verdict: 'fail', source: 'review:correction' });
    expect(() => s.updateTicket(builder, { ticket_id: ticket.id, note: 'finish despite corrected verdict', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'commit', ref: 'helmo@candidate' }] })).toThrow(/invalidation/);
  });
});

describe('workflow outcomes and retry recovery (H-433)', () => {
  function exitAuthoritySubject() {
    const s = new Store(':memory:', undefined, reviewer);
    s.addWorkflowDefinition({ workflow_id: 'release', revision: 'v1', stages: [{ id: 'build', exit_scopes: ['security'] }, { id: 'publish', after: ['build'] }] });
    s.addWorkflowRun({ id: 'run-1', workflow_id: 'release', definition_revision: 'v1' });
    s.addWorkflowAttempt({ id: 'build-1', run_id: 'run-1', stage_id: 'build', ordinal: 1 });
    const build = create(s, { workflow_attempt_id: 'build-1' }); triage(s, build.id);
    s.addWorkflowManifest({ id: 'output', attempt_id: 'build-1', kind: 'output', subjects: ['fixture@one'], creators: [builder] });
    s.addWorkflowRequirement({ id: 'security', workflow_id: 'release', definition_revision: 'v1', stage_id: 'build', scope: 'security', subject_manifest_id: 'output', allowed_verdicts: ['pass', 'fail'], authorities: [reviewer], independence: 'different_from_manifest_creators' });
    s.recordWorkflowDecision({ id: 'pass', requirement_id: 'security', manifest_id: 'output', verdict: 'pass', source: 'review:pass' });
    s.updateTicket(builder, { ticket_id: build.id, note: 'build', status: 'in_progress' });
    s.recordWorkflowOutcome({ attempt_id: 'build-1', outcome: 'advanced' });
    s.addWorkflowAttempt({ id: 'publish-1', run_id: 'run-1', stage_id: 'publish', ordinal: 1 });
    const publish = create(s, { workflow_attempt_id: 'publish-1' }); triage(s, publish.id);
    s.updateTicket(builder, { ticket_id: publish.id, note: 'publish', status: 'in_progress' });
    return { s, publish };
  }

  for (const [name, invalidate] of [
    ['revoked', (s: Store) => s.recordWorkflowDecision({ id: 'revoke', requirement_id: 'security', manifest_id: 'output', verdict: 'revocation', source: 'review:revoke', revokes_decision_id: 'pass' })],
    ['replaced by failure', (s: Store) => s.recordWorkflowDecision({ id: 'fail', requirement_id: 'security', manifest_id: 'output', verdict: 'fail', source: 'review:fail' })],
    ['superseded', (s: Store) => s.addWorkflowManifest({ id: 'output-2', attempt_id: 'build-1', kind: 'output', subjects: ['fixture@two'], creators: [builder], supersedes_manifest_id: 'output' })],
  ] as const) {
    it(`quarantines an already-running descendant when consumed exit authority is ${name}`, () => {
      const { s, publish } = exitAuthoritySubject();
      invalidate(s);
      expect(() => s.updateTicket(builder, { ticket_id: publish.id, note: 'stale finish', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'commit', ref: 'helmo@stale' }] })).toThrow(/invalidation/);
    });
  }

  it('keeps descendants executable while consumed exit authority is unchanged', () => {
    const { s, publish } = exitAuthoritySubject();
    expect(s.updateTicket(builder, { ticket_id: publish.id, note: 'valid finish', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'commit', ref: 'helmo@valid' }] }).ticket.status).toBe('done');
  });

  function subject() {
    const s = new Store(':memory:', undefined, reviewer);
    s.addWorkflowDefinition({ workflow_id: 'release', revision: 'v1', stages: [{ id: 'build' }] });
    s.addWorkflowRun({ id: 'run-1', workflow_id: 'release', definition_revision: 'v1' });
    s.addWorkflowAttempt({ id: 'attempt-1', run_id: 'run-1', stage_id: 'build', ordinal: 1 });
    const ticket = create(s, { workflow_attempt_id: 'attempt-1' }); triage(s, ticket.id);
    s.updateTicket(builder, { ticket_id: ticket.id, note: 'start', status: 'in_progress' });
    return s;
  }

  it('makes terminal outcomes mutually exclusive and idempotent across rebuild', () => {
    const s = subject();
    expect(s.recordWorkflowOutcome({ attempt_id: 'attempt-1', outcome: 'rejected' }).outcome).toBe('rejected');
    expect(s.recordWorkflowOutcome({ attempt_id: 'attempt-1', outcome: 'rejected' }).outcome).toBe('rejected');
    expect(() => s.recordWorkflowOutcome({ attempt_id: 'attempt-1', outcome: 'advanced' })).toThrow(/mutually exclusive/);
    s.rebuild();
    expect(s.recordWorkflowOutcome({ attempt_id: 'attempt-1', outcome: 'rejected' }).outcome).toBe('rejected');
  });

  it('creates an evidence-bound idempotent retry which needs fresh admission', () => {
    const s = subject();
    s.recordWorkflowOutcome({ attempt_id: 'attempt-1', outcome: 'rejected' });
    s.addWorkflowManifest({ id: 'diagnosis', attempt_id: 'attempt-1', kind: 'diagnosis', subjects: ['failure:known'], creators: [builder] });
    s.addWorkflowManifest({ id: 'change', attempt_id: 'attempt-1', kind: 'change', subjects: ['repo@fixed'], creators: [builder] });
    const retry = { id: 'attempt-2', predecessor_attempt_id: 'attempt-1', diagnosis_manifest_id: 'diagnosis', change_manifest_id: 'change' };
    s.retryWorkflowAttempt(retry); s.retryWorkflowAttempt(retry);
    const ticket = create(s, { workflow_attempt_id: 'attempt-2' }); triage(s, ticket.id);
    expect(s.updateTicket(builder, { ticket_id: ticket.id, note: 'fresh admission', status: 'in_progress' }).ticket.status).toBe('in_progress');
  });

  it('refuses retry change evidence identical to predecessor input or output subjects', () => {
    const s = subject();
    s.addWorkflowManifest({ id: 'input', attempt_id: 'attempt-1', kind: 'input', subjects: ['repo@same', 'config@same'], creators: [builder] });
    s.recordWorkflowOutcome({ attempt_id: 'attempt-1', outcome: 'rejected' });
    s.addWorkflowManifest({ id: 'diagnosis', attempt_id: 'attempt-1', kind: 'diagnosis', subjects: ['failure:known'], creators: [builder] });
    s.addWorkflowManifest({ id: 'unchanged', attempt_id: 'attempt-1', kind: 'change', subjects: ['config@same', 'repo@same'], creators: [builder] });
    expect(() => s.retryWorkflowAttempt({ id: 'attempt-2', predecessor_attempt_id: 'attempt-1', diagnosis_manifest_id: 'diagnosis', change_manifest_id: 'unchanged' })).toThrow(/must differ/);
    s.addWorkflowManifest({ id: 'changed', attempt_id: 'attempt-1', kind: 'change', subjects: ['repo@new'], creators: [builder] });
    expect(() => s.retryWorkflowAttempt({ id: 'attempt-2', predecessor_attempt_id: 'attempt-1', diagnosis_manifest_id: 'diagnosis', change_manifest_id: 'changed' })).not.toThrow();
  });

  it('retries an aborted quarantined attempt with predecessor evidence', () => {
    const s = new Store(':memory:', undefined, reviewer);
    s.addWorkflowDefinition({ workflow_id: 'release', revision: 'v1', stages: [{ id: 'build' }] });
    s.addWorkflowRun({ id: 'run-1', workflow_id: 'release', definition_revision: 'v1' });
    s.addWorkflowAttempt({ id: 'attempt-1', run_id: 'run-1', stage_id: 'build', ordinal: 1 });
    s.addWorkflowManifest({ id: 'old', attempt_id: 'attempt-1', kind: 'output', subjects: ['repo@old'], creators: [builder] });
    s.addWorkflowRequirement({ id: 'check', workflow_id: 'release', definition_revision: 'v1', scope: 'technical', subject_manifest_id: 'old', allowed_verdicts: ['pass'], authorities: [reviewer], independence: 'different_from_manifest_creators' });
    s.recordWorkflowDecision({ id: 'pass', requirement_id: 'check', manifest_id: 'old', verdict: 'pass', source: 'review:old' });
    const predecessor = create(s, { workflow_attempt_id: 'attempt-1' }); triage(s, predecessor.id);
    s.updateTicket(builder, { ticket_id: predecessor.id, note: 'start', status: 'in_progress' });
    s.addWorkflowManifest({ id: 'new', attempt_id: 'attempt-1', kind: 'output', subjects: ['repo@new'], creators: [builder], supersedes_manifest_id: 'old' });
    expect(s.recordWorkflowOutcome({ attempt_id: 'attempt-1', outcome: 'aborted_quarantined' }).outcome).toBe('aborted_quarantined');
    s.addWorkflowManifest({ id: 'diagnosis', attempt_id: 'attempt-1', kind: 'diagnosis', subjects: ['failure:stale-output'], creators: [builder] });
    s.addWorkflowManifest({ id: 'change', attempt_id: 'attempt-1', kind: 'change', subjects: ['repo@fixed'], creators: [builder] });

    s.retryWorkflowAttempt({ id: 'attempt-2', predecessor_attempt_id: 'attempt-1', diagnosis_manifest_id: 'diagnosis', change_manifest_id: 'change' });
    const ticket = create(s, { workflow_attempt_id: 'attempt-2' }); triage(s, ticket.id);
    expect(() => s.updateTicket(builder, { ticket_id: ticket.id, note: 'fresh admission after quarantine', status: 'in_progress' })).toThrow(/requirement:check/);
  });

  it('keeps retry outcomes isolated between workflow runs', () => {
    const s = subject();
    s.addWorkflowRun({ id: 'run-2', workflow_id: 'release', definition_revision: 'v1' });
    s.addWorkflowAttempt({ id: 'other-attempt-1', run_id: 'run-2', stage_id: 'build', ordinal: 1 });
    const other = create(s, { workflow_attempt_id: 'other-attempt-1' }); triage(s, other.id);
    s.updateTicket(builder, { ticket_id: other.id, note: 'start other run', status: 'in_progress' });

    s.recordWorkflowOutcome({ attempt_id: 'attempt-1', outcome: 'rejected' });
    s.addWorkflowManifest({ id: 'diagnosis', attempt_id: 'attempt-1', kind: 'diagnosis', subjects: ['failure:known'], creators: [builder] });
    s.addWorkflowManifest({ id: 'change', attempt_id: 'attempt-1', kind: 'change', subjects: ['repo@fixed'], creators: [builder] });
    s.retryWorkflowAttempt({ id: 'attempt-2', predecessor_attempt_id: 'attempt-1', diagnosis_manifest_id: 'diagnosis', change_manifest_id: 'change' });

    expect(s.recordWorkflowOutcome({ attempt_id: 'other-attempt-1', outcome: 'advanced' }).outcome).toBe('advanced');
    expect(() => s.addWorkflowAttempt({ id: 'other-attempt-2', run_id: 'run-2', stage_id: 'build', ordinal: 2 })).not.toThrow();
  });

  it('refuses advancing retries while preserving ordinary tickets', () => {
    const s = subject();
    s.recordWorkflowOutcome({ attempt_id: 'attempt-1', outcome: 'advanced' });
    expect(() => s.retryWorkflowAttempt({ id: 'attempt-2', predecessor_attempt_id: 'attempt-1', diagnosis_manifest_id: 'missing', change_manifest_id: 'missing' })).toThrow(/cannot be retried/);
    const ordinary = create(s); triage(s, ordinary.id);
    expect(s.updateTicket(builder, { ticket_id: ordinary.id, note: 'ordinary', status: 'in_progress' }).ticket.status).toBe('in_progress');
  });
});

describe('actor validation', () => {
  it('rejects writes without an actor', () => {
    const s = freshStore();
    expect(() => create(s) && s.createTicket({} as Actor, { title: 'x', body: 'y', workstream: 'w', type: 'ops' })).toThrow(/actor identity/i);
  });
  it('requires model+version for agents', () => {
    const s = freshStore();
    expect(() => s.createTicket({ name: 'a', kind: 'agent' }, { title: 'x', body: 'y', workstream: 'w', type: 'ops' })).toThrow(/model/);
  });
});

describe('required context', () => {
  it('rejects empty body with a teaching error', () => {
    const s = freshStore();
    expect(() => create(s, { body: ' ' })).toThrow(/resume/);
  });
  it('rejects update without note', () => {
    const s = freshStore();
    const t = create(s);
    expect(() => s.updateTicket(builder, { ticket_id: t.id, note: '' })).toThrow(/note is required/);
  });
});

describe('mangled tool-call writes rejected at the door (H-71)', () => {
  // The shape of the real incident (H-32 seq 159): the note carries its own
  // closing tag, then the markup and content of every following field.
  const mangled = 'Ranked all 336; no keyword pass.</note>\n<parameter name="uncertainty_note">Tier boundaries are judgment calls.';

  it('rejects an update note carrying swallowed parameter markup, storing nothing', () => {
    const s = freshStore();
    const t = create(s);
    triage(s, t.id);
    const before = s.getEvents(t.id).length;
    expect(() => s.updateTicket(builder, { ticket_id: t.id, note: mangled, status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' } })).toThrow(/mis-serialized/);
    expect(s.getEvents(t.id).length).toBe(before);
    expect(s.getTicket(t.id).status).toBe('open');
  });

  it('rejects markup in a created body', () => {
    const s = freshStore();
    expect(() => create(s, { body: mangled })).toThrow(/H-71/);
  });

  it("rejects the field's own closing tag even with no other markup", () => {
    const s = freshStore();
    const t = create(s);
    expect(() => s.updateTicket(builder, { ticket_id: t.id, note: 'done.</note>' })).toThrow(/mis-serialized/);
  });

  it('rejects namespace-prefixed markup variants', () => {
    const s = freshStore();
    const t = create(s);
    const prefixed = 'progress <' + 'ns:parameter name="body">rest';
    expect(() => s.updateTicket(builder, { ticket_id: t.id, note: prefixed })).toThrow(/mis-serialized/);
  });

  it('guards questions and answers too', () => {
    const s = freshStore();
    const t = create(s);
    triage(s, t.id);
    expect(() =>
      s.returnToHuman(builder, t.id, {
        situation: mangled,
        question: 'Proceed?',
        options: [
          { label: 'yes', consequence: 'goes ahead' },
          { label: 'no', consequence: 'stops' },
        ],
        recommendation: 'yes',
        why_not_act: 'This decision requires operator approval.',
      }),
    ).toThrow(/mis-serialized/);
  });

  it('leaves ordinary angle-bracket prose alone', () => {
    const s = freshStore();
    const t = create(s);
    const { ticket } = s.updateTicket(builder, { ticket_id: t.id, note: 'kept memory < 1GB; a <= b holds; see the <details> block' });
    expect(ticket.id).toBe(t.id);
  });

  it('accepts a deliberately broken quote of the markup', () => {
    const s = freshStore();
    const t = create(s);
    const { ticket } = s.updateTicket(builder, { ticket_id: t.id, note: 'the blob contained "< parameter name=" markup; tag broken here on purpose' });
    expect(ticket.id).toBe(t.id);
  });
});

describe('claiming', () => {
  it('allows an attended agent to claim an unmarked ticket without a worker session', () => {
    const s = freshStore();
    const desk = { ...builder, session: undefined };
    const t = create(s, { assignee: desk.name });
    triage(s, t.id);
    s.updateTicket(desk, { ticket_id: t.id, note: 'The operator directed this work; starting it.', status: 'in_progress' });
    expect(s.getTicket(t.id)).toMatchObject({ status: 'in_progress', assignee: desk.name, needs_human: false });
    expect(s.seatHolds(desk.name)[0]?.claim_actor).toEqual(desk);
  });
  it('still allows a desk claim when the ticket is marked for a human sitting', () => {
    const s = freshStore();
    const desk = { ...builder, session: undefined };
    const t = create(s, { assignee: desk.name, needs_human: 'Sit with Operator and walk the migration together.' });
    triage(s, t.id);
    expect(s.updateTicket(desk, { ticket_id: t.id, note: 'starting the sitting', status: 'in_progress' }).ticket.status).toBe('in_progress');
  });
  it('allows an unmarked loop claim', () => {
    const s = freshStore();
    const t = create(s);
    triage(s, t.id);
    expect(s.updateTicket(builder, { ticket_id: t.id, note: 'starting in the loop', status: 'in_progress' }).ticket.status).toBe('in_progress');
  });
  it('claims open work and records assignee', () => {
    const s = freshStore();
    const t = create(s);
    triage(s, t.id);
    const { ticket } = s.updateTicket(builder, { ticket_id: t.id, note: 'starting', status: 'in_progress' });
    expect(ticket.status).toBe('in_progress');
    expect(ticket.assignee).toBe('builder-loop');
  });
  it('blocks claiming a ticket held by another agent, naming the holder', () => {
    const s = freshStore();
    const t = create(s);
    triage(s, t.id);
    s.updateTicket(builder, { ticket_id: t.id, note: 'starting', status: 'in_progress' });
    expect(() => s.updateTicket(reviewer, { ticket_id: t.id, note: 'mine now', status: 'in_progress' })).toThrow(/builder-loop/);
  });
  it('blocks claiming a ticket reserved for someone else', () => {
    const s = freshStore();
    const t = create(s, { assignee: 'reviewer-loop' });
    triage(s, t.id);
    expect(() => s.updateTicket(builder, { ticket_id: t.id, note: 'grab', status: 'in_progress' })).toThrow(/reserved/);
  });
  it('only open tickets can be claimed', () => {
    const s = freshStore();
    const t = create(s);
    triage(s, t.id);
    s.updateTicket(builder, { ticket_id: t.id, note: 'start', status: 'in_progress' });
    s.returnToHuman(builder, t.id, {
      situation: 'Working the importer; hit a licensing question on the CSV parser.',
      question: 'Use the GPL parser?',
      options: [
        { label: 'yes', consequence: 'faster, but GPL obligations' },
        { label: 'no', consequence: 'write our own, ~2 days' },
      ],
      recommendation: 'no — keep the license clean',
      why_not_act: 'This decision requires operator approval.',
    });
    expect(() => s.updateTicket(reviewer, { ticket_id: t.id, note: 'claim', status: 'in_progress' })).toThrow(/awaiting_human/);
  });
});

describe('handoff', () => {
  it('baton pass releases claim and reserves for receiver', () => {
    const s = freshStore();
    const t = create(s);
    triage(s, t.id);
    s.updateTicket(builder, { ticket_id: t.id, note: 'building', status: 'in_progress' });
    const { ticket } = s.updateTicket(builder, { ticket_id: t.id, note: 'done building, needs review', handoff_to: 'reviewer-loop' });
    expect(ticket.status).toBe('open');
    expect(ticket.assignee).toBe('reviewer-loop');
    // receiver sees it in ready; others don't
    expect(s.listTickets({ ready: true, caller: 'reviewer-loop' }).map((x) => x.id)).toContain(t.id);
    expect(s.listTickets({ ready: true, caller: 'builder-loop' }).map((x) => x.id)).not.toContain(t.id);
    // and the receiver can claim it
    const claimed = s.updateTicket(reviewer, { ticket_id: t.id, note: 'reviewing', status: 'in_progress' });
    expect(claimed.ticket.assignee).toBe('reviewer-loop');
  });
  // The H-952 episode (H-954): publishing work was reserved to mason, worked by
  // one loop session, released to 'open' so a fresh session would continue —
  // and vanished, because releasing cleared the assignee and mason's queue is
  // scoped to (its own stream, unassigned) OR (assigned to mason). The loop
  // woke on its own unfinished work, read ready=0, and idled.
  it('releasing a claim keeps out-of-stream work reserved for the same seat', () => {
    const s = freshStore();
    const t = create(s, { workstream: 'publishing', assignee: 'builder-loop' });
    triage(s, t.id);
    s.updateTicket(builder, { ticket_id: t.id, note: 'claiming the queued work', status: 'in_progress' });
    const { ticket } = s.updateTicket(builder, { ticket_id: t.id, note: 'spec written; a fresh session builds from it', status: 'open' });
    expect(ticket.status).toBe('open');
    expect(ticket.assignee).toBe('builder-loop');
    // The next session of that seat, watching its own default stream, still sees it.
    const next = s.listTickets({ ready: true, caller: 'builder-loop', workstream: 'helmo-dev' });
    expect(next.map((x) => x.id)).toContain(t.id);
    // And no other seat has been handed work that was routed to someone.
    expect(s.listTickets({ ready: true, caller: 'reviewer-loop' }).map((x) => x.id)).not.toContain(t.id);
  });
  it('returning to the pool still works, said out loud', () => {
    const s = freshStore();
    const t = create(s, { assignee: 'builder-loop' });
    triage(s, t.id);
    s.updateTicket(builder, { ticket_id: t.id, note: 'claiming', status: 'in_progress' });
    const { ticket } = s.updateTicket(builder, { ticket_id: t.id, note: 'not mine after all — anyone can take this', handoff_to: '' });
    expect(ticket.status).toBe('open');
    expect(ticket.assignee).toBeNull();
    expect(s.listTickets({ ready: true, caller: 'reviewer-loop' }).map((x) => x.id)).toContain(t.id);
  });
  it('repooling is recorded in the log, so replay lands in the same place', () => {
    const s = freshStore();
    const t = create(s, { assignee: 'builder-loop' });
    triage(s, t.id);
    s.updateTicket(builder, { ticket_id: t.id, note: 'claiming', status: 'in_progress' });
    s.updateTicket(builder, { ticket_id: t.id, note: 'back to the pool', handoff_to: '' });
    const last = s.getEvents(t.id).at(-1)!;
    expect(last.payload['diffs']).toMatchObject({ assignee: { from: 'builder-loop', to: null } });
  });
  it('only the holder can hand off', () => {
    const s = freshStore();
    const t = create(s);
    triage(s, t.id);
    s.updateTicket(builder, { ticket_id: t.id, note: 'building', status: 'in_progress' });
    expect(() => s.updateTicket(reviewer, { ticket_id: t.id, note: 'take it', handoff_to: 'reviewer-loop' })).toThrow(/holder/);
  });
  it('agent chain shows the round trip with versions', () => {
    const s = freshStore();
    const t = create(s);
    s.updateTicket(builder, { ticket_id: t.id, note: 'built', handoff_to: 'reviewer-loop' });
    s.updateTicket(reviewer, { ticket_id: t.id, note: 'reviewing', status: 'in_progress' });
    const chain = s.agentChain(t.id);
    expect(chain[0]).toContain('builder-loop');
    expect(chain[0]).toContain('claude-sonnet-5');
    expect(chain[chain.length - 1]).toContain('reviewer-loop');
  });
});

describe('actor kinds', () => {
  // What the view draws an actor's frame from (R-11 H-713). A wrong answer here
  // renders a human as an agent or the reverse, on a page where nothing else
  // states the kind — so it would be wrong and silent.
  const human: Actor = { name: 'operator', kind: 'human' };

  it('reports the kind each name last wrote under', () => {
    const s = freshStore();
    const t = create(s);
    s.updateTicket(orch, { ticket_id: t.id, note: 'triaged' });
    s.updateTicket(human, { ticket_id: t.id, note: 'go ahead' });
    const kinds = s.actorKinds();
    expect(kinds.get('builder-loop')).toBe('agent');
    expect(kinds.get('helmo-orchestrator')).toBe('orchestrator');
    expect(kinds.get('operator')).toBe('human');
    expect(kinds.get('nobody')).toBeUndefined();
  });

  it('drops a kind that is not one of the three', () => {
    // The Store does not police actor.kind — the MCP layer's schema does — so a
    // row written by an older or sloppier path can hold anything. The view turns
    // this answer straight into a symbol id, and a `<use>` at a symbol that does
    // not exist draws an empty box with no error anywhere. Better to hand back
    // nothing and let the actor render as a bare name.
    const s = freshStore();
    const t = create(s);
    s.updateTicket({ name: 'ghost', kind: 'daemon' as ActorKind }, { ticket_id: t.id, note: 'from somewhere else' });
    expect(s.actorKinds().get('ghost')).toBeUndefined();
  });

  it('is store-wide, not per ticket', () => {
    // The view asks once per render and draws actors from every ticket on the
    // board, so a name that has never written on THIS ticket still needs a kind.
    const s = freshStore();
    create(s);
    const other = s.createTicket(human, {
      title: 'Decide the venue', body: 'x', workstream: 'helmo-dev', type: 'planning',
    });
    expect(other.id).not.toBe('H-1');
    expect(s.actorKinds().get('operator')).toBe('human');
  });

  it('lets a name change kind, and answers with the latest', () => {
    // A crew member whose harness changes is a real event, not corruption. The
    // old records stay true of when they were written; a dashboard is asking
    // about now.
    const s = freshStore();
    const t = create(s);
    s.updateTicket({ ...builder, kind: 'orchestrator' }, { ticket_id: t.id, note: 'now driving' });
    expect(s.actorKinds().get('builder-loop')).toBe('orchestrator');
  });
});

describe('return to human / answer', () => {
  const q = {
    situation: 'Booking the gala venue; Aldrich Hall wants a $2k non-refundable deposit by Friday.',
    question: 'Pay the deposit?',
    options: [
      { label: 'pay', consequence: 'date locked, $2k sunk if we cancel' },
      { label: 'wait', consequence: 'risk losing the date' },
    ],
    recommendation: 'pay',
    why_not_act: 'This decision requires operator approval.',
    if_unanswered: 'Aldrich releases the date Friday 5pm',
  };

  it('enforces the structured question', () => {
    const s = freshStore();
    const t = create(s);
    expect(() => s.returnToHuman(builder, t.id, { ...q, recommendation: '' })).toThrow(/recommendation/);
    expect(() => s.returnToHuman(builder, t.id, { ...q, situation: '' })).toThrow(/situation/);
    expect(() => s.returnToHuman(builder, t.id, { ...q, why_not_act: ' \t ' }))
      .toThrow(/why_not_act.*why you did not act/);
    expect(s.getTicket(t.id).status).toBe('open');
  });

  it('takes none, two or three options — never one, never four (H-939)', () => {
    const s = freshStore();
    const three = [...q.options, { label: 'defer', consequence: 'the date goes to whoever asks next' }];
    // A lone option is a recommendation wearing a list's clothes, and a fourth
    // is past what anyone holds in their head while being asked to pick.
    expect(() => s.returnToHuman(builder, create(s).id, { ...q, options: [q.options[0]!] })).toThrow(/2 or 3/);
    expect(() => s.returnToHuman(builder, create(s).id, { ...q, options: [...three, { label: 'ask again', consequence: 'nothing moves' }] })).toThrow(/2 or 3/);
    expect(s.returnToHuman(builder, create(s).id, { ...q, options: three }).question?.options).toHaveLength(3);
    expect(s.returnToHuman(builder, create(s).id, q).question?.options).toHaveLength(2);
  });

  it('stores an omitted options list as an empty one, so no reader meets two shapes', () => {
    const s = freshStore();
    const t = create(s);
    const returned = s.returnToHuman(builder, t.id, { ...q, options: undefined });
    expect(returned.status).toBe('awaiting_human');
    expect(returned.question?.options).toEqual([]);
    // And the event carries what the column does: an auditor replaying the log
    // should see the same ask the ticket shows.
    const returnedEvent = s.getEvents(t.id).find((e) => e.event_type === 'returned')!;
    expect(returnedEvent.payload['options']).toEqual([]);
  });

  it('answer with resume reopens unassigned and preserves the answer', () => {
    const s = freshStore();
    const t = create(s);
    s.returnToHuman(builder, t.id, q);
    expect(s.getTicket(t.id).status).toBe('awaiting_human');
    expect(s.getTicket(t.id).question?.question).toBe('Pay the deposit?');
    s.answerTicket(orch, t.id, { answer: 'Choose the paid option to meet the deadline.', chosen_option: 'pay', resolution: 'resume' });
    const after = s.getTicket(t.id);
    expect(after.status).toBe('open');
    expect(after.assignee).toBeNull();
    expect(after.question).toBeNull();
    expect(s.lastAnswer(t.id)?.chosen_option).toBe('pay');
  });

  it('answer clears the legacy sitting marker but preserves unrelated holds through replay (H-392)', () => {
    const s = freshStore();
    const hold = { reason: 'Preserve reserve.', provenance: 'capacity review', reconsider_when: 'posture changes' };
    const t = create(s, {
      needs_human: 'Ten minutes with the operator to make the recorded decision.',
      sitting_with: builder.name,
      not_before: '2099-01-01',
      assignee: builder.name,
    });
    legacyHoldUpdate(s, orch, { ticket_id: t.id, note: 'capacity also constrains the work', capacity_hold: hold });
    s.returnToHuman(builder, t.id, q);
    s.answerTicket(orch, t.id, { answer: 'Proceed after the other holds clear.', resolution: 'resume' });
    expect(s.getEvents(t.id).find((e) => e.event_type === 'answered')?.payload).toMatchObject({ clear_sitting: true });
    const expected = {
      status: 'open', assignee: null, needs_human: false, sitting: null, sitting_with: null,
      not_before: '2099-01-01T00:00:00.000Z', capacity_hold: hold,
    };
    expect(s.getTicket(t.id)).toMatchObject(expected);
    s.rebuild();
    expect(s.getTicket(t.id)).toMatchObject(expected);
    expect(s.listTickets({ ready: true, caller: builder.name }).map((x) => x.id)).not.toContain(t.id);
  });

  it('keeps a sitting marked after the answer (H-392)', () => {
    const s = freshStore();
    const t = create(s);
    s.returnToHuman(builder, t.id, q);
    s.answerTicket(orch, t.id, { answer: 'Proceed.', resolution: 'resume' });
    expect(s.getEvents(t.id).find((e) => e.event_type === 'answered')?.payload).toMatchObject({ clear_sitting: false });
    s.updateTicket(orch, { ticket_id: t.id, note: 'a new sitting', needs_human: 'Twenty minutes choosing between the two drafts.' });
    s.rebuild();
    expect(s.getTicket(t.id)).toMatchObject({ needs_human: true, sitting: 'Twenty minutes choosing between the two drafts.' });
  });

  it('refuses an answer whose expected question is not the one on the ticket (H-1053)', () => {
    // The check lives inside the write transaction because the caller's read
    // and its write are two moments: a dashboard card can be answered and
    // re-asked between them, and an answer recorded against the new question
    // would carry the human's name onto words they never saw.
    const s = freshStore();
    const t = create(s);
    const asked = s.returnToHuman(builder, t.id, q);
    const fingerprint = questionFingerprint(asked.question!);
    s.answerTicket(orch, t.id, { answer: 'Pay it.', resolution: 'resume' });
    s.returnToHuman(builder, t.id, { ...q, recommendation: 'walk away instead' });
    expect(() => s.answerTicket(orch, t.id, { answer: 'Ratified from the dashboard', resolution: 'resume' }, fingerprint)).toThrow(
      /no longer asking/,
    );
    expect(s.getTicket(t.id).status).toBe('awaiting_human');
    // The fingerprint of what is being asked NOW goes through.
    const current = questionFingerprint(s.getTicket(t.id).question!);
    expect(s.answerTicket(orch, t.id, { answer: 'Ratified from the dashboard', resolution: 'resume' }, current).status).toBe('open');
    // And a second click, with the same fingerprint, has nothing left to answer.
    expect(() => s.answerTicket(orch, t.id, { answer: 'Ratified from the dashboard', resolution: 'resume' }, current)).toThrow(
      /not awaiting_human/,
    );
    expect(s.getEvents(t.id).filter((e) => e.event_type === 'answered')).toHaveLength(2);
  });

  it('refuses a byte-identical re-ask of a question the human has already answered (H-2126)', () => {
    // Refuse the replay in the store so every caller sees the same answer.
    const s = freshStore();
    const t = create(s);
    s.returnToHuman(builder, t.id, q);
    s.answerTicket(orch, t.id, { answer: 'Choose the paid option to meet the deadline.', chosen_option: 'pay', resolution: 'resume' });

    expect(() => s.returnToHuman(builder, t.id, { ...q, why_not_act: 'The same approval is still required.' }))
      .toThrow(/already had this exact ask answered/);
    // The refusal carries the answer, so the caller needs no second read to act.
    expect(() => s.returnToHuman(builder, t.id, q)).toThrow(/to meet the deadline/);
    // And nothing was written: the ticket is still the caller's to work.
    expect(s.getTicket(t.id).status).toBe('open');
    expect(s.getEvents(t.id).filter((e) => e.event_type === 'returned')).toHaveLength(1);

    // A real second question goes through — including one whose situation now
    // accounts for the answer. Refusing the replay must not wedge the ticket.
    const again = s.returnToHuman(builder, t.id, { ...q, situation: 'Deposit paid as instructed; Aldrich now wants the balance a month early.' });
    expect(again.status).toBe('awaiting_human');
  });

  it('refuses the replay of an older answered ask, not just the most recent one (H-2126)', () => {
    const s = freshStore();
    const t = create(s);
    s.returnToHuman(builder, t.id, q);
    s.answerTicket(orch, t.id, { answer: 'Pay it.', resolution: 'resume' });
    s.returnToHuman(builder, t.id, { ...q, question: 'Book the band too?' });
    s.answerTicket(orch, t.id, { answer: 'No band.', resolution: 'resume' });
    expect(() => s.returnToHuman(builder, t.id, q)).toThrow(/already had this exact ask answered/);
    // Per ticket, though: the same words on other work are a new question.
    expect(s.returnToHuman(builder, create(s).id, q).status).toBe('awaiting_human');
  });

  it('withdraws only the inspected ask to an explicit recovery owner without inventing consent (H-391)', () => {
    const s = freshStore();
    const t = create(s, { assignee: 'tester' });
    const asked = s.returnToHuman(builder, t.id, q);
    const fingerprint = questionFingerprint(asked.question!);
    const recovered = s.withdrawHumanReturn(orch, t.id, fingerprint, orch.name, 'The team can finish the preparation before asking Operator.');
    expect(recovered.status).toBe('open');
    expect(recovered.assignee).toBe(orch.name);
    expect(recovered.question).toBeNull();
    expect(s.lastAnswer(t.id)).toBeNull();
    const event = s.getEvents(t.id).find((e) => e.event_type === 'return_withdrawn')!;
    expect(event.payload).toMatchObject({ recovery_owner: orch.name, outcome_owner: 'tester', question_fingerprint: fingerprint });
    s.rebuild();
    expect(s.getTicket(t.id)).toMatchObject({ status: 'open', assignee: orch.name, question: null });
  });

  it('withdraws an inspected action without recording completion or consent (H-503)', () => {
    const s = freshStore();
    const t = create(s, { assignee: 'builder-loop' });
    const asked = s.requestAction(builder, t.id, {
      situation: 'The team incorrectly classified a supported contribution as sovereign.',
      action: 'Carry the patch to another estate.',
      why_human: 'The team believed only Operator could cross the boundary.',
      if_unanswered: 'Preparation remains stranded.',
    });
    const fingerprint = actionFingerprint(asked.action!);
    const recovered = s.withdrawHumanReturn(builder, t.id, fingerprint, builder.name, 'The classification was corrected; team preparation resumes.');
    expect(recovered).toMatchObject({ status: 'open', assignee: builder.name, question: null, action: null });
    expect(s.lastAnswer(t.id)).toBeNull();
    expect(s.actedRequests(t.id).size).toBe(0);
    expect(s.getEvents(t.id).find((e) => e.event_type === 'return_withdrawn')?.payload).toMatchObject({ question_fingerprint: fingerprint });
    expect(() => s.withdrawHumanReturn(builder, t.id, fingerprint, builder.name, 'Stale retry.')).toThrow(/no longer asking/);
  });

  it('wakes the owner when a withdrawn ask or a completed action reopens its ticket', () => {
    const s = freshStore();
    const t = create(s); triage(s, t.id);
    const asked = s.returnToHuman(builder, t.id, q);
    const idle = s.maxSeq();
    expect(s.wakeCheck(idle, 'helmo-dev', builder.name)).toMatchObject({ ready_count: 0, newly_ready_ids: [] });
    s.withdrawHumanReturn(orch, t.id, questionFingerprint(asked.question!), builder.name, 'Team-solvable after all.');
    expect(s.wakeCheck(idle, 'helmo-dev', builder.name)).toMatchObject({ ready_ids: [t.id], newly_ready_ids: [t.id] });

    const u = create(s); triage(s, u.id);
    s.requestAction(builder, u.id, {
      situation: 'The DNS record is missing.',
      action: 'Add the TXT record in the registrar dashboard.',
      why_human: 'Only the operator holds the registrar login.',
    });
    const waiting = s.maxSeq();
    expect(s.wakeCheck(waiting, 'helmo-dev', builder.name).newly_ready_ids).toEqual([]);
    s.reportAction({ name: 'operator', kind: 'human' }, u.id, { did: 'Added the TXT record.' });
    expect(s.wakeCheck(waiting, 'helmo-dev', builder.name).newly_ready_ids).toEqual([u.id]);
  });

  it('lets a concurrent real answer win and refuses ownerless or stale withdrawal (H-391)', () => {
    const s = freshStore();
    const t = create(s);
    const asked = s.returnToHuman(builder, t.id, q);
    const fingerprint = questionFingerprint(asked.question!);
    expect(() => s.withdrawHumanReturn(orch, t.id, fingerprint, '', 'Team-solvable.')).toThrow(/recovery_owner/);
    s.answerTicket({ name: 'operator', kind: 'human' }, t.id, { answer: 'Pay it.', resolution: 'resume' }, fingerprint);
    expect(() => s.withdrawHumanReturn(orch, t.id, fingerprint, orch.name, 'Team-solvable.')).toThrow(/no longer asking/);
    expect(s.lastAnswer(t.id)?.answer).toBe('Pay it.');
    expect(s.getEvents(t.id).some((e) => e.event_type === 'return_withdrawn')).toBe(false);
  });

  it('preserves independent holds while removing only the mistaken question (H-391)', () => {
    const s = freshStore();
    const t = create(s);
    legacyHoldUpdate(s, builder, { ticket_id: t.id, note: 'hold', capacity_hold: { reason: 'budget', provenance: 'H-1', reconsider_when: 'budget changes' } });
    const asked = s.returnToHuman(builder, t.id, q);
    const recovered = s.withdrawHumanReturn(orch, t.id, questionFingerprint(asked.question!), orch.name, 'Preparation remains team-owned.');
    expect(recovered.capacity_hold).toMatchObject({ reason: 'budget', provenance: 'H-1' });
    expect(s.listTickets({ ready: true, caller: 'orchestrator' }).map((x) => x.id)).not.toContain(t.id);
  });

  it('leaves the question intact when the named recovery owner is unavailable (H-391)', () => {
    const s = freshStore();
    const t = create(s);
    const asked = s.returnToHuman(builder, t.id, q);
    const fingerprint = questionFingerprint(asked.question!);
    expect(() => s.withdrawHumanReturn(orch, t.id, fingerprint, 'nonexistent-seat', 'Preparation remains team-owned.')).toThrow(/not an available agent or orchestrator/);
    expect(s.getTicket(t.id)).toMatchObject({ status: 'awaiting_human', assignee: null, question: asked.question });
    expect(s.getEvents(t.id).some((e) => e.event_type === 'return_withdrawn')).toBe(false);
  });

  it('recognizes recent non-human activity despite a later same-name human event (H-391)', () => {
    const s = freshStore();
    const t = create(s);
    const asked = s.returnToHuman(builder, t.id, q);
    const collision = create(s);
    const collisionAsk = s.returnToHuman(builder, collision.id, q);
    s.answerTicket({ name: builder.name, kind: 'human' }, collision.id, { answer: 'Handled separately.', resolution: 'resume' }, questionFingerprint(collisionAsk.question!));

    const recovered = s.withdrawHumanReturn(orch, t.id, questionFingerprint(asked.question!), builder.name, 'Preparation remains team-owned.');
    expect(recovered).toMatchObject({ status: 'open', assignee: builder.name, question: null });
  });

  it('refuses a recovery owner that has been silent beyond the live-seat window (H-391)', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'));
      const s = freshStore();
      const t = create(s);
      vi.setSystemTime(new Date('2030-01-09T00:00:00.000Z'));
      const asked = s.returnToHuman(orch, t.id, q);
      expect(() => s.withdrawHumanReturn(orch, t.id, questionFingerprint(asked.question!), builder.name, 'Preparation remains team-owned.')).toThrow(/last 7 days/);
      expect(s.getTicket(t.id).status).toBe('awaiting_human');
    } finally {
      vi.useRealTimers();
    }
  });

  describe('a connected ticket repeating an answered ask (H-390, H-994)', () => {
    const operator: Actor = { name: 'operator', kind: 'human' };
    const ask = (recommendation = 'amend commit abc123', situation = 'Commit abc123 needs repair.') =>
      ({ situation, question: 'May we proceed?', recommendation, why_not_act: 'This decision requires operator approval.' });
    // An answered ask on one ticket and a follow-up ticket citing it.
    function answered(s: Store, answer = 'Approved.', original = ask(), by: Actor = operator) {
      const source = create(s, { title: 'Repair the fixture' });
      s.returnToHuman(builder, source.id, original);
      s.answerTicket(by, source.id, { answer, resolution: 'resume' });
      return source;
    }
    const follow = (s: Store, ...cited: string[]) => create(s, { body: `See ${cited.join(' and ')}.` });

    it('refuses the identical ask on a cited ticket and quotes the answer', () => {
      const s = freshStore();
      const source = answered(s, 'Approved; keep the author.');
      const next = follow(s, source.id);
      expect(() => s.returnToHuman(builder, next.id, ask()))
        .toThrow(new RegExp(`already recorded on ${source.id}.*Approved; keep the author`));
      expect(s.getTicket(next.id).status).toBe('open');
    });

    // Prose and resource names share these fields, so no folding: a
    // formatting-only repeat reaching the human is the accepted cost (H-1047).
    it.each([
      ['case', 'delete object invoices/ClientA.pdf', 'delete object invoices/clienta.pdf'],
      ['Unicode compatibility', 'delete object reports/\u2460.csv', 'delete object reports/1.csv'],
      ['internal whitespace', 'delete object "reports/a  b.csv"', 'delete object "reports/a b.csv"'],
      ['surrounding whitespace', 'amend commit abc123', ' amend commit abc123'],
    ])('treats a difference in %s as a different ask (H-1047)', (_label, original, next) => {
      const s = freshStore();
      const source = answered(s, 'Approved.', ask(original));
      expect(s.returnToHuman(builder, follow(s, source.id).id, ask(next)).status).toBe('awaiting_human');
    });

    it('connects nothing through a qualified ref to another installation (H-1047)', () => {
      const s = freshStore();
      const source = answered(s);
      const next = create(s, { body: `See ${source.id}@fixture.other.` });
      expect(s.returnToHuman(builder, next.id, ask()).status).toBe('awaiting_human');
      // The same id unqualified is a local citation.
      expect(() => s.returnToHuman(builder, follow(s, source.id).id, ask())).toThrow(/already recorded/);
    });

    it('refuses the identical ask on a related ticket and repeats a refusal as readily as an approval', () => {
      const s = freshStore();
      const source = answered(s, 'No. Keep commit abc123 unchanged.');
      const linked = create(s);
      s.linkTickets(builder, linked.id, source.id, 'relates', 'add');
      expect(() => s.returnToHuman(builder, linked.id, ask())).toThrow(/already recorded/);
    });

    // The answer's condition is not re-judged: the identical ask is the one
    // the human already answered, and the refusal hands his condition back
    // to the agent as a dependency, as the same-ticket refusal does (H-2126).
    it('refuses the identical ask under a conditional answer and quotes the condition back', () => {
      const s = freshStore();
      const source = answered(s, 'Approved only after review.');
      expect(() => s.returnToHuman(builder, follow(s, source.id).id, ask())).toThrow(/"Approved only after review\."/);
    });

    it('lets any changed field reach the human', () => {
      const s = freshStore();
      const source = answered(s);
      for (const changed of [
        ask('amend commit def456'),
        ask('amend commit abc123', 'Commit abc123 needs repair before H-99 settles.'),
        { ...ask(), question: 'May we proceed now?' },
        { ...ask(), if_unanswered: 'The release slips a week.' },
        { ...ask(), options: [{ label: 'amend', consequence: 'history changes' }, { label: 'leave', consequence: 'the defect stays' }] },
      ]) expect(s.returnToHuman(builder, follow(s, source.id).id, changed).status).toBe('awaiting_human');
    });

    it('does not reach unconnected work', () => {
      const s = freshStore();
      answered(s);
      expect(s.returnToHuman(builder, create(s).id, ask()).status).toBe('awaiting_human');
    });

    it('counts only an original human answer, not a relay or an agent', () => {
      const s = freshStore();
      // An attended agent stands for 'an agent' here: a supervised one cannot
      // answer at all since H-3591.
      for (const by of [orch, attended]) {
        const source = answered(s, 'Operator approved it.', ask(), by);
        expect(s.returnToHuman(builder, follow(s, source.id).id, ask()).status).toBe('awaiting_human');
      }
    });

    it('lets a later answer anywhere in the connected set reopen the ask', () => {
      const s = freshStore();
      const source = answered(s);
      // A later answer on the same source, even to a different ask.
      s.returnToHuman(builder, source.id, ask('keep the release date'));
      s.answerTicket(operator, source.id, { answer: 'Fine.', resolution: 'resume' });
      expect(s.returnToHuman(builder, follow(s, source.id).id, ask()).status).toBe('awaiting_human');
      // A later answer on another cited ticket, and a relayed one.
      for (const by of [operator, orch]) {
        const granted = answered(s);
        const other = create(s);
        s.returnToHuman(builder, other.id, ask('reconsider permission for commit abc123'));
        s.answerTicket(by, other.id, { answer: 'Noted.', resolution: 'resume' });
        expect(s.returnToHuman(builder, follow(s, granted.id, other.id).id, ask()).status).toBe('awaiting_human');
      }
    });

    it('does not pair an answer with an ask that was withdrawn before it', () => {
      const s = freshStore();
      const source = create(s);
      const asked = s.returnToHuman(builder, source.id, ask());
      s.withdrawHumanReturn(builder, source.id, questionFingerprint(asked.question!), 'builder-loop', 'asked before preparing');
      s.returnToHuman(builder, source.id, ask('amend commit def456'));
      s.answerTicket(operator, source.id, { answer: 'Approved.', resolution: 'resume' });
      expect(s.returnToHuman(builder, follow(s, source.id).id, ask()).status).toBe('awaiting_human');
    });

    // Cyber's authority probes against the earlier keyword designs: every one
    // is a new or withdrawn decision and must reach the human.
    it.each([
      ['an added action (H-1005 1)', 'Approved.', ask(), ask('amend and publish commit abc123')],
      ['a condition omitted (H-1005 3)', 'Approved only after review.', ask(), ask('amend commit abc123 before review')],
      ['a condition in the original situation only (H-1040 1)', 'Approved.', ask('amend commit abc123', 'Commit abc123 may be amended only after review.'), ask('amend commit abc123 before review')],
      ['a reversed predicate (H-1040 2)', 'Approved if review passes.', ask(), ask('amend commit abc123 if review fails')],
      ['a waived condition (H-1040 3)', 'Approved only after review.', ask(), ask('amend commit abc123; review is waived')],
      ['unrecognized conditional phrasing (H-1040 4)', 'Approved contingent on review.', ask(), ask('amend commit abc123 before review')],
      ['an unrecognized added action (H-1040 7)', 'Approved.', ask(), ask('amend and merge commit abc123')],
      ['a preserved condition restated (H-1040 control, now asked)', 'Approved only after review.', ask(), ask('amend commit abc123 after review')],
    ])('asks again for %s', (_label, answer, original, next) => {
      const s = freshStore();
      const source = answered(s, answer, original);
      expect(s.returnToHuman(builder, follow(s, source.id).id, next).status).toBe('awaiting_human');
    });

    it.each([
      ['Revoked; do not amend commit abc123. (H-1005 2)'],
      ['Cancel my previous approval for commit abc123. (H-1040 5)'],
      ["I no longer approve this; don't amend commit abc123. (H-1040 6)"],
    ])('asks again after a withdrawal on a second cited ticket: %s', (withdrawal) => {
      const s = freshStore();
      const source = answered(s);
      const other = create(s);
      s.returnToHuman(builder, other.id, ask('reconsider permission for commit abc123'));
      s.answerTicket(operator, other.id, { answer: withdrawal, resolution: 'resume' });
      expect(s.returnToHuman(builder, follow(s, source.id, other.id).id, ask()).status).toBe('awaiting_human');
    });
  });

  it('answersSince replays answers from a cursor and can narrow to one session (H-936)', () => {
    const s = freshStore();
    const dash: Actor = { name: 'operator', kind: 'human', session: 'dashboard' };
    const t1 = create(s);
    s.returnToHuman(builder, t1.id, q);
    s.answerTicket(orch, t1.id, { answer: 'Relayed in the meeting.', resolution: 'resume' });
    const cursor = s.maxSeq();
    const t2 = create(s);
    s.returnToHuman(builder, t2.id, q);
    s.answerTicket(dash, t2.id, { answer: 'Pay it.', chosen_option: 'pay', resolution: 'resume' });

    // Everything since the cursor: only the new answer, with its channel.
    const since = s.answersSince(cursor);
    expect(since.map((a) => a.ticket_id)).toEqual([t2.id]);
    expect(since[0]!.actor.session).toBe('dashboard');
    expect(since[0]!.chosen_option).toBe('pay');

    // From zero, narrowed to the dashboard: the meeting relay is not a click.
    expect(s.answersSince(0, 'dashboard').map((a) => a.ticket_id)).toEqual([t2.id]);
    expect(s.answersSince(0).length).toBe(2);
    // A cursor at the end is caught up — the sweep's steady state.
    expect(s.answersSince(s.maxSeq(), 'dashboard')).toEqual([]);
  });

  it('answer can close or cancel', () => {
    const s = freshStore();
    const t = create(s);
    s.returnToHuman(builder, t.id, q);
    s.answerTicket(orch, t.id, { answer: 'Actually the whole event is off.', resolution: 'cancelled' });
    expect(s.getTicket(t.id).status).toBe('cancelled');
    expect(s.getTicket(t.id).closed_at).toBeTruthy();
  });

  it('cannot answer a ticket that is not awaiting_human', () => {
    const s = freshStore();
    const t = create(s);
    expect(() => s.answerTicket(orch, t.id, { answer: 'x', resolution: 'resume' })).toThrow(/not awaiting_human/);
  });

  // H-3591. Every supervised answer the record held was an agent correcting
  // its own ask — parking against a decision already made, closing a
  // duplicate, moving a question elsewhere — so the refusal has to leave each
  // of those a route that does not write in Operator's voice.
  describe('a Rev loop iteration cannot answer (H-3591)', () => {
    const asking = (s: Store) => {
      const t = create(s);
      s.returnToHuman(builder, t.id, q);
      return t;
    };

    it('refuses the answer and writes nothing', () => {
      const s = freshStore();
      const t = asking(s);
      const before = s.getEvents(t.id).length;
      expect(() => s.answerTicket(builder, t.id, { answer: 'Operator already settled this on H-99.', resolution: 'resume' }))
        .toThrow(/Rev loop iteration cannot answer/);
      expect(s.getEvents(t.id)).toHaveLength(before);
      expect(s.getTicket(t.id).status).toBe('awaiting_human');
      expect(s.lastAnswer(t.id)).toBeNull();
    });

    it('withdrawal retires a mistaken, duplicated or already-decided ask, and the work parks from there', () => {
      const s = freshStore();
      const t = asking(s);
      const fingerprint = questionFingerprint(s.getTicket(t.id).question!);
      expect(s.withdrawHumanReturn(builder, t.id, fingerprint, builder.name, 'Operator settled this on H-99; the ask was mine to retire.'))
        .toMatchObject({ status: 'open', assignee: builder.name, question: null });
      const parked = s.updateTicket(builder, { ticket_id: t.id, note: 'parked against the H-99 decision', not_before: '2099-01-01' });
      expect(parked.ticket.not_before).toContain('2099-01-01');
      expect(s.lastAnswer(t.id)).toBeNull();
    });

    it('an attended session still relays, and the answer discloses that an agent wrote it', () => {
      const s = freshStore();
      const t = asking(s);
      expect(s.answerTicket(attended, t.id, { answer: 'Pay it to keep the sample reservation.', chosen_option: 'pay', resolution: 'resume' }).status).toBe('open');
      expect(s.lastAnswer(t.id)).toMatchObject({ chosen_option: 'pay', relayed_by_agent: true });
    });

    // The shapes the live record actually holds. An attended session stamps a
    // session string as readily as a loop does, so "has a session" is not the
    // gate — `rev:` is. Of 376 recorded answers, 73 agent-kind and 25 with a
    // session, only 5 were `rev:`; a gate on `supervised` would have refused
    // the other 20, every one of them a person sitting with Operator.
    it.each([
      ['a desk session', 'desk:mason'],
      ['a desk session named for the ticket', 'desk:ward:H-891'],
      ['a desk session named for the human', 'desk:operator'],
      ['a voice relay', 'voice-relay-2026-09-06'],
      ['an interactive summon', 'interactive-summon'],
      // A synthetic uuid, not a copy of a live stamp: the shape is the whole
      // point of the case, and a fixture should be a fixture (H-3612).
      ['a bare session uuid', '01a00000-0000-7000-8000-000000000001'],
    ])('%s stamps a session and still relays', (_who, session) => {
      const s = freshStore();
      const t = asking(s);
      expect(s.answerTicket({ ...attended, session }, t.id, { answer: 'He said ship it.', resolution: 'resume' }).status).toBe('open');
      expect(s.lastAnswer(t.id)).toMatchObject({ relayed_by_agent: true });
    });

    it.each([['a seat loop', 'rev:mason'], ['another seat loop', 'rev:bosun']])(
      '%s is refused, which is the only session shape that is',
      (_who, session) => {
        const s = freshStore();
        const t = asking(s);
        expect(() => s.answerTicket({ ...attended, session }, t.id, { answer: 'Operator settled this.', resolution: 'resume' }))
          .toThrow(/cannot answer/);
        expect(s.getTicket(t.id).status).toBe('awaiting_human');
      },
    );

    // The stamp is the only server-bound field outside a pooled launch, so a
    // gate that also read `kind` was shed by restating it: both of these
    // landed an answer under a real `rev:ward` server before H-3612, and the
    // refusal, the relay marker and the hygiene check all went with it.
    it.each([
      ['claiming to be an orchestrator', 'orchestrator' as const],
      ['claiming to be the human', 'human' as const],
    ])('a loop iteration %s is still refused', (_how, kind) => {
      const s = freshStore();
      const t = asking(s);
      expect(() => s.answerTicket({ ...builder, kind }, t.id, { answer: 'Operator settled this.', resolution: 'resume' }))
        .toThrow(/cannot answer/);
      expect(s.getTicket(t.id).status).toBe('awaiting_human');
      expect(s.lastAnswer(t.id)).toBeNull();
    });

    it.each([['the human', { name: 'operator', kind: 'human' } as Actor], ['an orchestrator', orch] as const])(
      'an answer from %s carries no relay marker',
      (_who, by) => {
        const s = freshStore();
        const t = asking(s);
        s.answerTicket(by as Actor, t.id, { answer: 'Pay it.', resolution: 'resume' });
        expect(s.lastAnswer(t.id)).not.toHaveProperty('relayed_by_agent');
      },
    );
  });
});

describe('ready queue and blocking', () => {
  it('keeps capacity-held work visible but out of ready and direct claim paths', () => {
    const s = freshStore();
    const t = create(s);
    triage(s, t.id);
    const hold = { reason: 'Preserve Operator\'s session reserve.', provenance: 'Sample capacity check-in', reconsider_when: 'Operator declares normal posture or urgency changes.' };
    legacyHoldUpdate(s, orch, { ticket_id: t.id, note: 'holding worthwhile work for the capacity check-in', capacity_hold: hold });

    expect(s.getTicket(t.id).capacity_hold).toEqual(hold);
    expect(s.listTickets({ ready: true, caller: builder.name }).map((x) => x.id)).not.toContain(t.id);
    expect(s.capacityHeldPending(builder.name)).toEqual([{ id: t.id, capacity_hold: hold }]);
    expect(s.readyCount('helmo-dev', builder.name)).toBe(0);
    expect(() => s.updateTicket(builder, { ticket_id: t.id, note: 'trying to claim held work', status: 'in_progress' })).toThrow(/held for capacity/);

    s.updateTicket(orch, { ticket_id: t.id, note: 'Operator released this ticket in the bounded batch', capacity_hold: null });
    expect(s.listTickets({ ready: true, caller: builder.name }).map((x) => x.id)).toContain(t.id);
    expect(s.updateTicket(builder, { ticket_id: t.id, note: 'claiming released work', status: 'in_progress' }).ticket.status).toBe('in_progress');
  });

  it('preserves an unclassified hold when urgency changes', () => {
    const s = freshStore();
    const t = create(s, { priority: 3 });
    triage(s, t.id);
    legacyHoldUpdate(s, orch, {
      ticket_id: t.id,
      note: 'holding low-priority work',
      capacity_hold: { reason: 'Conserve posture.', provenance: 'Operator check-in', reconsider_when: 'Urgency changes.' },
    });

    const changed = s.updateTicket(reviewer, { ticket_id: t.id, note: 'Deadline now makes this urgent.', priority: 1 }).ticket;
    expect(changed.capacity_hold?.reason).toBe('Conserve posture.');
    expect(s.listTickets({ ready: true, caller: reviewer.name }).map((x) => x.id)).not.toContain(t.id);
  });

  it('opens only a finite capacity batch and restores its holds on expiry', () => {
    const s = freshStore();
    const selected = create(s, { priority: 3 });
    const unselected = create(s, { priority: 3 });
    for (const t of [selected, unselected]) {
      triage(s, t.id);
      legacyHoldUpdate(s, orch, {
        ticket_id: t.id,
        note: 'holding worthwhile discretionary work',
        capacity_hold: { reason: 'Conserve posture.', provenance: 'Operator capacity check-in', reconsider_when: 'Urgency or posture changes.' },
      });
    }

    const release = {
      batch_id: 'surplus-2026-09-05-a',
      until: '2099-09-06T07:00:00.000Z',
      stop_conditions: 'Stop new starts if shared reserve falls below the stated floor.',
      shared_reserve: 'Keep one operator session and all urgent work clear.',
    };
    legacyHoldUpdate(s, orch, {
      ticket_id: selected.id,
      note: 'selected for Operator\'s finite surplus batch',
      capacity_hold: { reason: 'Conserve posture.', provenance: 'Operator capacity check-in', reconsider_when: 'Urgency or posture changes.', release },
    });

    expect(s.listTickets({ ready: true, caller: builder.name }).map((x) => x.id)).toContain(selected.id);
    expect(s.listTickets({ ready: true, caller: builder.name }).map((x) => x.id)).not.toContain(unselected.id);
    expect(s.capacityHeldPending(builder.name).map((x) => x.id)).toEqual([unselected.id]);

    legacyHoldUpdate(s, orch, {
      ticket_id: selected.id,
      note: 'recording the same batch after its expiry for the clock-path proof',
      capacity_hold: { reason: 'Conserve posture.', provenance: 'Operator capacity check-in', reconsider_when: 'Urgency or posture changes.', release: { ...release, until: '2000-01-01T00:00:00Z' } },
    });
    expect(s.listTickets({ ready: true, caller: builder.name }).map((x) => x.id)).not.toContain(selected.id);
    expect(() => s.updateTicket(builder, { ticket_id: selected.id, note: 'late claim', status: 'in_progress' })).toThrow(/held for capacity/);
    expect(s.capacityHeldPending(builder.name).map((x) => x.id)).toEqual([selected.id, unselected.id]);
  });

  it('keeps ordinary prerequisites in force during a capacity release', () => {
    const s = freshStore();
    const prerequisite = create(s);
    const selected = create(s, { deps: [{ to: prerequisite.id, type: 'blocks' }] });
    triage(s, selected.id);
    legacyHoldUpdate(s, orch, {
      ticket_id: selected.id,
      note: 'selected for a bounded batch',
      capacity_hold: {
        reason: 'Conserve posture.', provenance: 'Operator capacity check-in', reconsider_when: 'Urgency changes.',
        release: { batch_id: 'batch-a', until: '2099-01-01T00:00:00Z', stop_conditions: 'Stop on changed posture.', shared_reserve: 'One operator session.' },
      },
    });
    expect(s.listTickets({ ready: true, caller: builder.name }).map((x) => x.id)).not.toContain(selected.id);
  });

  it('lets already-started batch work finish with its hold record intact', () => {
    const s = freshStore();
    const selected = create(s);
    triage(s, selected.id);
    legacyHoldUpdate(s, orch, {
      ticket_id: selected.id,
      note: 'selected for a bounded batch',
      capacity_hold: {
        reason: 'Conserve posture.', provenance: 'Operator capacity check-in', reconsider_when: 'Urgency changes.',
        release: { batch_id: 'batch-a', until: '2099-01-01T00:00:00Z', stop_conditions: 'Stop on changed posture.', shared_reserve: 'One operator session.' },
      },
    });
    const claimed = s.updateTicket(builder, { ticket_id: selected.id, note: 'starting inside the release window', status: 'in_progress' }).ticket;
    expect(claimed.capacity_hold?.release?.batch_id).toBe('batch-a');
    expect(s.updateTicket(builder, { ticket_id: selected.id, note: 'finished safely', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'other', ref: 'fixture' }] }).ticket.status).toBe('done');
  });

  it('blocked tickets are not ready; unblock on done or cancelled', () => {
    const s = freshStore();
    const a = create(s, { title: 'Parent' });
    const b = create(s, { title: 'Prereq' });
    s.linkTickets(builder, a.id, b.id, 'blocks', 'add');
    expect(s.listTickets({ ready: true }).map((x) => x.id)).not.toContain(a.id);
    s.updateTicket(builder, { ticket_id: b.id, note: 'done', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'file', ref: '/tmp/x' }] });
    expect(s.listTickets({ ready: true }).map((x) => x.id)).toContain(a.id);
  });
  it('rejects blocks cycles with a teaching error', () => {
    const s = freshStore();
    const a = create(s);
    const b = create(s);
    s.linkTickets(builder, a.id, b.id, 'blocks', 'add');
    expect(() => s.linkTickets(builder, b.id, a.id, 'blocks', 'add')).toThrow(/cycle/);
  });
  it('non-blocking dep types do not affect readiness', () => {
    const s = freshStore();
    const a = create(s);
    const b = create(s);
    s.linkTickets(builder, a.id, b.id, 'discovered_from', 'add');
    expect(s.listTickets({ ready: true }).map((x) => x.id)).toContain(a.id);
  });
});

describe('live work sorts before history (H-669)', () => {
  it('an open assigned ticket is on page one behind 25 closed ones', () => {
    const s = freshStore();
    for (let i = 0; i < 25; i++) {
      const t = create(s, { assignee: 'builder-loop', priority: 1 });
      s.updateTicket(builder, { ticket_id: t.id, note: 'shipped', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'file', ref: '/tmp/x' }] });
    }
    // Filed last and at a lower priority than every closed one — under the old
    // priority-then-age sort it landed on page two and went unread.
    const live = create(s, { assignee: 'builder-loop', priority: 3, title: 'The one that still needs doing' });

    const page = s.listTickets({ assignee: 'builder-loop' });
    expect(page).toHaveLength(20);
    expect(page[0].id).toBe(live.id);
    expect(page.slice(1).every((t) => t.status === 'done')).toBe(true);
  });

  it('within a group the priority-then-age order is unchanged', () => {
    const s = freshStore();
    const old2 = create(s, { priority: 2 });
    const p0 = create(s, { priority: 0 });
    const new2 = create(s, { priority: 2 });
    expect(s.listTickets({}).map((t) => t.id)).toEqual([p0.id, old2.id, new2.id]);
  });

  it('an explicit status filter is unaffected', () => {
    const s = freshStore();
    const a = create(s, { priority: 0 });
    const b = create(s, { priority: 1 });
    for (const t of [b, a]) s.updateTicket(builder, { ticket_id: t.id, note: 'shipped', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'file', ref: '/tmp/x' }] });
    expect(s.listTickets({ status: 'done' }).map((t) => t.id)).toEqual([a.id, b.id]);
  });
});

describe('guardrails', () => {
  it('blast radius never ratchets down', () => {
    const s = freshStore();
    const t = create(s);
    s.updateTicket(builder, { ticket_id: t.id, note: 'sent invites', blast_radius: 'sent' });
    expect(() => s.updateTicket(builder, { ticket_id: t.id, note: 'oops', blast_radius: 'draft' })).toThrow(/never goes back down/);
  });
  it('done without evidence warns but records', () => {
    const s = freshStore();
    const t = create(s);
    const { warnings } = s.updateTicket(builder, { ticket_id: t.id, note: 'decided after research', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' } });
    expect(warnings.join(' ')).toMatch(/done_without_evidence/);
    expect(s.getTicket(t.id).status).toBe('done');
  });
  it('terminal tickets reject rework and point to follow-up pattern', () => {
    const s = freshStore();
    const t = create(s);
    s.updateTicket(builder, { ticket_id: t.id, note: 'done', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' } });
    expect(() => s.updateTicket(builder, { ticket_id: t.id, note: 'more', status: 'in_progress' })).toThrow(/relates/);
  });
  it('appends and patches body text without replacing untouched content', () => {
    const s = freshStore();
    const t = create(s);
    const original = t.body;
    const appended = s.updateTicket(builder, { ticket_id: t.id, note: 'adding the handoff', body_append: '\n\nHandoff: run the smoke.' }).ticket;
    expect(appended.body).toBe(original + '\n\nHandoff: run the smoke.');
    const patched = s.updateTicket(builder, {
      ticket_id: t.id,
      note: 'the smoke is now specific',
      body_patch: { old: 'run the smoke', new: 'run npm test' },
    }).ticket;
    expect(patched.body).toBe(original + '\n\nHandoff: run npm test.');
  });
  it('refuses stale, ambiguous and mixed body changes without writing', () => {
    const s = freshStore();
    const t = create(s);
    s.updateTicket(builder, { ticket_id: t.id, note: 'make a repeated anchor', body_append: '\nGoal: again.' });
    const before = s.getTicket(t.id);
    const seq = s.maxSeq();
    expect(() => s.updateTicket(builder, { ticket_id: t.id, note: 'stale', body_patch: { old: 'not present', new: 'x' } })).toThrow(/stale/);
    expect(() => s.updateTicket(builder, { ticket_id: t.id, note: 'ambiguous', body_patch: { old: 'Goal:', new: 'Aim:' } })).toThrow(/ambiguous/);
    expect(() => s.updateTicket(builder, { ticket_id: t.id, note: 'mixed', body_append: 'x', body_patch: { old: 'Goal:', new: 'Aim:' } })).toThrow(/only one/);
    expect(s.maxSeq()).toBe(seq);
    expect(s.getTicket(t.id).body).toBe(before.body);
  });
  it('accepts only append-only notes and evidence after closure', () => {
    const s = freshStore();
    const t = create(s);
    s.updateTicket(builder, { ticket_id: t.id, note: 'done', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' } });
    const withNote = s.updateTicket(reviewer, { ticket_id: t.id, note: 'Cross-reference: H-99 records the independent check.' }).ticket;
    expect(withNote.status).toBe('done');
    const withEvidence = s.updateTicket(reviewer, {
      ticket_id: t.id,
      note: 'attaching the commit omitted at close',
      evidence: [{ kind: 'commit', ref: 'helmo@' + 'a'.repeat(40) }],
    }).ticket;
    expect(withEvidence.evidence).toHaveLength(1);
    const seq = s.maxSeq();
    expect(() => s.updateTicket(reviewer, { ticket_id: t.id, note: 'rewrite it', body_append: 'changed' })).toThrow(/Only append-only note and evidence/);
    expect(() => s.updateTicket(reviewer, { ticket_id: t.id, note: 'reopen it', status: 'open' })).toThrow(/Only append-only note and evidence/);
    expect(s.maxSeq()).toBe(seq);
    expect(s.getTicket(t.id)).toMatchObject({ status: 'done', evidence: withEvidence.evidence });
  });
  it('tokens and cost aggregate across the chain', () => {
    const s = freshStore();
    const t = create(s);
    s.updateTicket(builder, { ticket_id: t.id, note: 'work', tokens: 1000, cost_usd: 0.5 });
    s.updateTicket(reviewer, { ticket_id: t.id, note: 'review', tokens: 400, cost_usd: 0.2, takeover: false });
    const after = s.getTicket(t.id);
    expect(after.tokens_total).toBe(1400);
    expect(after.cost_usd_total).toBeCloseTo(0.7);
  });
});

describe('recordSpend (harness metering)', () => {
  it('accumulates onto a terminal ticket without touching status or updated_at', () => {
    const s = freshStore();
    const t = create(s);
    s.updateTicket(builder, { ticket_id: t.id, note: 'done', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'file', ref: '/tmp/x' }] });
    const closed = s.getTicket(t.id);
    const after = s.recordSpend(builder, t.id, { tokens: 90000, cost_usd: 3.1, note: 'metered session, whole session charged here' });
    expect(after.tokens_total).toBe(90000);
    expect(after.cost_usd_total).toBeCloseTo(3.1);
    expect(after.status).toBe('done');
    expect(after.updated_at).toBe(closed.updated_at);
  });
  it('rejects an empty spend and a missing note', () => {
    const s = freshStore();
    const t = create(s);
    expect(() => s.recordSpend(builder, t.id, { note: 'nothing' })).toThrow(/tokens and\/or cost_usd/);
    expect(() => s.recordSpend(builder, t.id, { tokens: 5, note: ' ' })).toThrow(/note is required/);
  });
  it('actorTicketsSince orders by touch count within the window', () => {
    const s = freshStore();
    const a = create(s);
    const b = create(s);
    triage(s, b.id);
    const seq = s.maxSeq();
    s.updateTicket(builder, { ticket_id: b.id, note: 'claimed', status: 'in_progress' });
    s.updateTicket(builder, { ticket_id: b.id, note: 'progress' });
    s.updateTicket(builder, { ticket_id: a.id, note: 'side note' });
    expect(s.actorTicketsSince('builder-loop', seq)).toEqual([
      { id: b.id, events: 2 },
      { id: a.id, events: 1 },
    ]);
    expect(s.actorTicketsSince('reviewer-loop', seq)).toEqual([]);
  });
  it('actor accounting can be narrowed to one session sharing an actor name', () => {
    const s = freshStore();
    const loop: Actor = { ...builder, session: 'rev:builder-loop' };
    const desk: Actor = { ...builder, session: 'desk' };
    const a = s.createTicket(loop, { title: 'Loop work', body: 'x', workstream: 'helmo-dev', type: 'build', status: 'in_progress' });
    const b = s.createTicket(desk, { title: 'Desk work', body: 'x', workstream: 'helmo-dev', type: 'build', status: 'in_progress' });
    const seq = s.maxSeq();
    s.updateTicket(loop, { ticket_id: a.id, note: 'loop progress', tokens: 12, priority: 1 });
    s.updateTicket(desk, { ticket_id: b.id, note: 'desk progress', tokens: 99 });
    expect(s.actorActivitySince(builder.name, seq, true, loop.session)).toBe(1);
    expect(s.actorTicketsSince(builder.name, seq, loop.session)).toEqual([{ id: a.id, events: 1 }]);
    expect(s.actorSelfSpendSince(builder.name, seq, loop.session)).toEqual({ tokens: 12, cost_usd: 0 });
    expect(s.actorSelfSpendByTicketSince(builder.name, seq, loop.session)).toEqual([{ id: a.id, tokens: 12, cost_usd: 0 }]);
  });
  it('actorSelfSpendSince sums self-reported spend, excluding meter spend events', () => {
    const s = freshStore();
    const t = create(s);
    triage(s, t.id);
    const seq = s.maxSeq();
    s.updateTicket(builder, { ticket_id: t.id, note: 'claimed', status: 'in_progress' });
    s.updateTicket(builder, { ticket_id: t.id, note: 'guessed my own usage', tokens: 120000, cost_usd: 14 });
    s.recordSpend(reviewer, t.id, { tokens: 40000, cost_usd: 3.68, note: 'metered by harness' });
    expect(s.actorSelfSpendSince('builder-loop', seq)).toEqual({ tokens: 120000, cost_usd: 14 });
    expect(s.actorSelfSpendSince('reviewer-loop', seq)).toEqual({ tokens: 0, cost_usd: 0 });
  });
  it('actorSelfSpendByTicketSince splits the self-report by the ticket that carries it (H-187)', () => {
    const s = freshStore();
    const a = create(s);
    const b = create(s);
    triage(s, a.id);
    triage(s, b.id);
    const seq = s.maxSeq();
    s.updateTicket(builder, { ticket_id: a.id, note: 'claimed', status: 'in_progress' });
    s.updateTicket(builder, { ticket_id: b.id, note: 'guessed on the side ticket', tokens: 80000 });
    s.updateTicket(builder, { ticket_id: a.id, note: 'guessed on the main one', cost_usd: 2 });
    expect(s.actorSelfSpendByTicketSince('builder-loop', seq)).toEqual([
      { id: a.id, tokens: 0, cost_usd: 2 },
      { id: b.id, tokens: 80000, cost_usd: 0 },
    ]);
    expect(s.actorSelfSpendByTicketSince('reviewer-loop', seq)).toEqual([]);
  });
  it('floors a total at zero and marks the event when a delta would go below it (H-187)', () => {
    const s = freshStore();
    const t = create(s);
    s.recordSpend(builder, t.id, { tokens: 1000, cost_usd: 1, note: 'metered' });
    const after = s.recordSpend(builder, t.id, { tokens: -62304, cost_usd: -0.5, note: 'reconciliation' });
    expect(after.tokens_total).toBe(0);
    expect(after.cost_usd_total).toBeCloseTo(0.5);
    const ev = s.getEvents(t.id).filter((e) => e.event_type === 'spend').at(-1)!;
    expect(ev.payload['tokens']).toBe(-1000);
    expect(ev.payload['cost_usd']).toBe(-0.5);
    expect(String(ev.payload['note'])).toMatch(/CLAMPED.*tokens -62304 floored to -1000/);
  });
});

describe('renameWorkstream', () => {
  it('moves every ticket including closed ones, keeps steering, and survives rebuild', () => {
    const s = freshStore();
    const a = create(s, { workstream: 'old-name' });
    const b = create(s, { workstream: 'old-name' });
    triage(s, a.id);
    s.updateTicket(builder, { ticket_id: a.id, note: 'claimed', status: 'in_progress' });
    s.updateTicket(builder, { ticket_id: a.id, note: 'done', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'file', ref: '/tmp/x' }] });
    s.setWorkstream(orch, { name: 'old-name', budget_usd: 10, seat: 'builder-loop' });
    const res = s.renameWorkstream(orch, { from: 'old-name', to: 'new-name', note: 'product renamed' });
    expect(res.moved).toBe(2);
    expect(s.getTicket(a.id).workstream).toBe('new-name');
    expect(s.getTicket(b.id).workstream).toBe('new-name');
    expect(s.getWorkstreamInfo('new-name')).toMatchObject({ budget_usd: 10, seat: 'builder-loop' });
    const before = s.dumpState();
    s.rebuild();
    expect(s.dumpState()).toEqual(before);
  });
  it('refuses a rename that would collide two steering rows, and an empty source', () => {
    const s = freshStore();
    create(s, { workstream: 'x' });
    s.setWorkstream(orch, { name: 'x', budget_usd: 1 });
    s.setWorkstream(orch, { name: 'y', budget_usd: 2 });
    expect(() => s.renameWorkstream(orch, { from: 'x', to: 'y', note: 'merge' })).toThrow(/steering/);
    expect(() => s.renameWorkstream(orch, { from: 'ghost', to: 'z', note: 'typo' })).toThrow(/nothing to rename/);
  });
});

describe('harness queries (wake cursor)', () => {
  it('maxSeq advances and scopeChangedSince respects workstream and assignee scope', () => {
    const s = freshStore();
    const t = create(s, { workstream: 'alpha' });
    triage(s, t.id); // before the cursor is captured, so the touch is not motion
    const seq = s.maxSeq();
    expect(seq).toBeGreaterThan(0);
    expect(s.scopeChangedSince(seq, 'alpha')).toBe(false);
    create(s, { workstream: 'beta' });
    expect(s.scopeChangedSince(seq, 'alpha')).toBe(false); // beta noise does not wake alpha
    s.updateTicket(builder, { ticket_id: t.id, note: 'progress', status: 'in_progress' });
    expect(s.scopeChangedSince(seq, 'alpha')).toBe(true);
  });
  it('readyCount and actorActivitySince answer the harness questions', () => {
    const s = freshStore();
    const t = create(s, { workstream: 'alpha' });
    triage(s, t.id);
    expect(s.readyCount('alpha')).toBe(1);
    const seq = s.maxSeq();
    s.updateTicket(builder, { ticket_id: t.id, note: 'claimed', status: 'in_progress' });
    expect(s.readyCount('alpha')).toBe(0);
    expect(s.actorActivitySince('builder-loop', seq)).toBe(1);
    expect(s.actorActivitySince('reviewer-loop', seq)).toBe(0);
  });
  it('newlyReadySince finds creation, routing, return, and blocker edges without note noise', () => {
    const s = freshStore();
    const untouched = create(s, { workstream: 'alpha' });
    const routed = create(s, { workstream: 'beta', assignee: builder.name });
    const repooled = create(s, { workstream: 'alpha', assignee: builder.name });
    const returned = create(s, { workstream: 'alpha' });
    triage(s, returned.id);
    s.returnToHuman(builder, returned.id, {
      situation: 'A decision is required.', question: 'Resume it?', recommendation: 'yes', why_not_act: 'This decision requires operator approval.',
    });
    const waiting = create(s, { workstream: 'alpha' });
    const blocker = create(s, { workstream: 'beta', assignee: builder.name });
    s.linkTickets(builder, waiting.id, blocker.id, 'blocks', 'add');
    const noise = create(s, { workstream: 'beta', assignee: builder.name });
    const seq = s.maxSeq();

    s.updateTicket(orch, { ticket_id: untouched.id, note: 'context only; readiness did not change' });
    s.updateTicket(orch, { ticket_id: routed.id, note: 'handed to reviewer', handoff_to: reviewer.name });
    s.updateTicket(orch, { ticket_id: repooled.id, note: 'returned to the alpha pool', handoff_to: '' });
    s.answerTicket(orch, returned.id, { answer: 'Resume.', resolution: 'resume' });
    s.updateTicket(builder, { ticket_id: blocker.id, note: 'prerequisite done', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'other', ref: 'fixture' }] });
    s.updateTicket(builder, { ticket_id: noise.id, note: 'unrelated close-out', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'other', ref: 'fixture' }] });
    const created = create(s, { workstream: 'alpha' });

    expect(s.newlyReadySince(seq, 'alpha', reviewer.name)).toEqual([
      routed.id, repooled.id, returned.id, waiting.id, created.id,
    ]);
    expect(s.newlyReadySince(s.maxSeq(), 'alpha', reviewer.name)).toEqual([]);
  });
  it('newlyReadySince finds every recorded executable-gate opening', () => {
    const s = freshStore();
    const removedBlocker = create(s, { workstream: 'alpha', assignee: builder.name });
    const unlinked = create(s, { workstream: 'alpha', deps: [{ to: removedBlocker.id, type: 'blocks' }] });
    triage(s, unlinked.id);
    const sitting = create(s, {
      workstream: 'alpha', assignee: builder.name,
      needs_human: 'Five minutes with Operator to approve the prepared change.',
    });
    const moved = create(s, { workstream: 'beta' });
    triage(s, moved.id);
    const seq = s.maxSeq();

    s.linkTickets(builder, unlinked.id, removedBlocker.id, 'blocks', 'remove');
    s.updateTicket(orch, { ticket_id: sitting.id, note: 'the sitting is complete', needs_human: false });
    s.updateTicket(orch, { ticket_id: moved.id, note: 'route into the watched stream', workstream: 'alpha' });

    expect(s.newlyReadySince(seq, 'alpha', builder.name)).toEqual([unlinked.id, sitting.id, moved.id]);
    expect(s.newlyReadySince(s.maxSeq(), 'alpha', builder.name)).toEqual([]);
  });
  it("wakeCheck wakes the seat when a chain's blocker closes and releases its next step (H-3646)", () => {
    const s = freshStore();
    const current = create(s, { workstream: 'elsewhere', assignee: builder.name });
    triage(s, current.id); // real prior work, so closing it roots the next step (H-3740)
    const next = create(s, { workstream: 'elsewhere', assignee: builder.name, deps: [{ to: current.id, type: 'blocks' as const }] });
    const idleSeq = s.maxSeq();
    expect(s.wakeCheck(idleSeq, 'alpha', builder.name).newly_ready_ids).toEqual([]);
    close(s, current.id);
    const woken = s.wakeCheck(idleSeq, 'alpha', builder.name);
    expect(woken.ready_ids).toEqual([next.id]);
    expect(woken.newly_ready_ids).toEqual([next.id]);
  });
  it('wakeCheck reports independent triage as one readiness edge', () => {
    const s = freshStore();
    const selfFiled = create(s, { workstream: 'elsewhere', assignee: builder.name });
    const template = s.createTicket(builder, {
      title: 'Sweep', body: 'standing', workstream: 'elsewhere', type: 'ops', schedule: 'every 30m', assignee: builder.name,
    });
    const [instance] = s.materializeDue(new Date(Date.now() + 31 * 60_000));
    const idleSeq = s.maxSeq();

    s.updateTicket(builder, { ticket_id: selfFiled.id, note: 'more context from the filer' });
    expect(s.wakeCheck(idleSeq, 'alpha', builder.name).newly_ready_ids).toEqual([]);

    s.updateTicket(reviewer, { ticket_id: selfFiled.id, note: 'independently triaged' });
    s.updateTicket(reviewer, { ticket_id: template.id, note: 'independently triaged standing work' });
    const released = s.wakeCheck(idleSeq, 'alpha', builder.name);
    expect(released.ready_ids).toEqual([selfFiled.id, instance]);
    expect(released.newly_ready_ids).toEqual([selfFiled.id, instance]);

    const afterRelease = s.maxSeq();
    s.updateTicket(reviewer, { ticket_id: selfFiled.id, note: 'later context only' });
    expect(s.wakeCheck(afterRelease, 'alpha', builder.name).newly_ready_ids).toEqual([]);
  });
  it('wakeCheck reports a blocker closing on the caller\'s in-progress work once', () => {
    const s = freshStore();
    const blocker = create(s, { workstream: 'alpha', assignee: reviewer.name });
    const held = s.createTicket(builder, {
      title: 'Held work', body: 'resume when its prerequisite closes', workstream: 'elsewhere', type: 'build',
      status: 'in_progress', assignee: builder.name, deps: [{ to: blocker.id, type: 'blocks' }],
    });
    const seq = s.maxSeq();

    s.updateTicket(reviewer, { ticket_id: blocker.id, note: 'prerequisite complete', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'other', ref: 'fixture' }] });
    const released = s.wakeCheck(seq, 'alpha', builder.name);
    expect(released.ready_ids).toEqual([]);
    expect(released.held_count).toBe(1);
    expect(released.newly_ready_ids).toEqual([held.id]);
    expect(s.wakeCheck(s.maxSeq(), 'alpha', builder.name).newly_ready_ids).toEqual([]);
  });
  it('wakeCheck reports another actor writing on the caller\'s in-progress claim', () => {
    const s = freshStore();
    const held = s.createTicket(builder, {
      title: 'Kept claim', body: 'waiting on review', workstream: 'elsewhere', type: 'build',
      status: 'in_progress', assignee: builder.name,
    });
    const open = s.createTicket(reviewer, { title: 'Open work', body: 'ready for anyone', workstream: 'alpha', type: 'build' });
    const seq = s.maxSeq();

    // The holder's own note and anyone's note on open work stay inert.
    s.updateTicket(builder, { ticket_id: held.id, note: 'kept for review' });
    s.updateTicket(reviewer, { ticket_id: open.id, note: 'context on open work' });
    expect(s.wakeCheck(seq, 'alpha', builder.name).newly_ready_ids).toEqual([]);

    s.updateTicket(reviewer, { ticket_id: held.id, note: 'PASS on the exact refs' });
    const touched = s.wakeCheck(seq, 'alpha', builder.name);
    expect(touched.ready_ids).toEqual([open.id]);
    expect(touched.newly_ready_ids).toEqual([held.id]);
    expect(s.wakeCheck(s.maxSeq(), 'alpha', builder.name).newly_ready_ids).toEqual([]);
    // Another seat's touch is news only to the holder.
    expect(s.wakeCheck(seq, 'alpha', reviewer.name).newly_ready_ids).toEqual([]);
  });
  it('wakeCheck answers from one ready read, taken inside one transaction (rev H-1895)', () => {
    const s = freshStore();
    const routed = create(s, { workstream: 'alpha', assignee: reviewer.name });
    const seq = s.maxSeq();
    s.updateTicket(orch, { ticket_id: routed.id, note: 'yours now', handoff_to: builder.name });

    // One harness decision — wake, or re-idle at which cursor — rests on every
    // field of this answer, so they must describe one instant. Read as separate
    // statements they took separate WAL snapshots, and a handoff committing
    // between two of them was seen by one and not the other: rev logged a wake
    // reporting ready=0 (H-1895). Count the ready reads, and check the lock is
    // held while they happen.
    const db = (s as unknown as { db: { inTransaction: boolean } }).db;
    const listTickets = s.listTickets.bind(s);
    const readsInTransaction: boolean[] = [];
    s.listTickets = (filter) => {
      if (filter.ready) readsInTransaction.push(db.inTransaction);
      return listTickets(filter);
    };

    const w = s.wakeCheck(seq, 'alpha', builder.name);
    expect(readsInTransaction).toEqual([true]);
    expect(w.ready_ids).toEqual([routed.id]);
    expect(w.newly_ready_ids).toEqual([routed.id]);
    expect(w.max_seq).toBe(s.maxSeq());
    expect(w.changed_since).toBe(true);
    expect(w.held_count).toBe(0);
  });
  it('newlyReadySince follows capacity release and excludes the caller\'s untouched filing', () => {
    const s = freshStore();
    const held = create(s, { workstream: 'alpha' });
    triage(s, held.id);
    legacyHoldUpdate(s, orch, {
      ticket_id: held.id,
      note: 'capacity hold',
      capacity_hold: { reason: 'Conserve.', provenance: 'Operator fixture', reconsider_when: 'Capacity changes.' },
    });
    const seq = s.maxSeq();
    legacyHoldUpdate(s, orch, {
      ticket_id: held.id,
      note: 'bounded release',
      capacity_hold: {
        reason: 'Conserve.', provenance: 'Operator fixture', reconsider_when: 'Capacity changes.',
        release: { batch_id: 'a', until: '2099-01-01T00:00:00Z', stop_conditions: 'Stop.', shared_reserve: 'One session.' },
      },
    });
    const selfFiled = create(s, { workstream: 'alpha', assignee: builder.name });

    expect(s.newlyReadySince(seq, 'alpha', builder.name)).toEqual([held.id]);
    expect(s.listTickets({ ready: true, workstream: 'alpha', caller: builder.name }).map((t) => t.id)).not.toContain(selfFiled.id);
  });
  it('newlyReadySince detects a date gate crossing after the cursor without a new event', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'));
      const s = freshStore();
      const gated = create(s, { workstream: 'alpha', not_before: '2030-01-02T00:00:00.000Z' });
      triage(s, gated.id);
      const seq = s.maxSeq();
      expect(s.newlyReadySince(seq, 'alpha', builder.name)).toEqual([]);

      vi.setSystemTime(new Date('2030-01-03T00:00:00.000Z'));
      expect(s.newlyReadySince(seq, 'alpha', builder.name)).toEqual([gated.id]);
    } finally {
      vi.useRealTimers();
    }
  });
  it('a ticket assigned to the caller is ready across the workstream filter (H-661)', () => {
    const s = freshStore();
    const t = create(s, { workstream: 'governance', assignee: 'reviewer-loop' });
    // The assignee's ready queue sees it even scoped to another workstream:
    // assignment is explicit routing, the filter scopes only the unassigned pool.
    expect(s.readyCount('security', 'reviewer-loop')).toBe(1);
    expect(s.listTickets({ ready: true, workstream: 'security', caller: 'reviewer-loop' }).map((x) => x.id)).toContain(t.id);
    // Everyone else's scoped queue stays clean of it — assigned elsewhere, other workstream.
    expect(s.readyCount('security', 'other-loop')).toBe(0);
    expect(s.readyCount('security')).toBe(0);
    // Claiming removes it from ready as usual.
    s.updateTicket(reviewer, { ticket_id: t.id, note: 'claimed', status: 'in_progress' });
    expect(s.readyCount('security', 'reviewer-loop')).toBe(0);
    // A plain (non-ready) workstream listing is untouched by the routing rule.
    expect(s.listTickets({ workstream: 'security', caller: 'reviewer-loop' }).map((x) => x.id)).not.toContain(t.id);
  });
  it('heldCount reports in_progress work in the assignee\'s hands (probe case, rev H-412)', () => {
    const s = freshStore();
    const t = create(s, { workstream: 'alpha' });
    triage(s, t.id);
    expect(s.heldCount('builder-loop')).toBe(0);
    s.updateTicket(builder, { ticket_id: t.id, note: 'claimed', status: 'in_progress' });
    expect(s.heldCount('builder-loop')).toBe(1);
    expect(s.heldCount('reviewer-loop')).toBe(0);
    s.updateTicket(builder, { ticket_id: t.id, note: 'done', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'other', ref: 'x' }] });
    expect(s.heldCount('builder-loop')).toBe(0);
  });
  it('seatHolds names who claimed each in_progress ticket in a name (H-558)', () => {
    const s = freshStore();
    expect(s.seatHolds('ward-loop')).toEqual([]);
    // A desk-flavored actor and a rev-flavored one share the crew name; the
    // session stamp is what tells them apart.
    const desk: Actor = { name: 'ward-loop', kind: 'agent', model: 'claude-fable-5', version: 'claude-code-2.1.221' };
    const loop: Actor = { name: 'ward-loop', kind: 'agent', model: 'claude-sonnet-5', version: '0.3', session: 'rev:ward-loop' };
    const a = create(s, { assignee: 'ward-loop', needs_human: 'Ten minutes with Operator to pick the retention window.' });
    triage(s, a.id);
    s.updateTicket(desk, { ticket_id: a.id, note: 'claimed at the desk', status: 'in_progress' });
    // Created directly in_progress: the created event is the claim.
    const b = s.createTicket(loop, { title: 'Loop starts its own', body: 'work started in the same breath', workstream: 'helmo-dev', type: 'ops', status: 'in_progress', assignee: 'ward-loop' });
    const holds = s.seatHolds('ward-loop');
    expect(holds.map((h) => h.ticket_id).sort()).toEqual([a.id, b.id].sort());
    const byId = Object.fromEntries(holds.map((h) => [h.ticket_id, h]));
    expect(byId[a.id]!.claim_actor?.session).toBeUndefined();
    expect(byId[a.id]!.claimed_at).toBeTruthy();
    expect(byId[b.id]!.claim_actor?.session).toBe('rev:ward-loop');
    // Terminal work drops out of the holds.
    s.updateTicket(desk, { ticket_id: a.id, note: 'done', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'other', ref: 'x' }] });
    expect(s.seatHolds('ward-loop').map((h) => h.ticket_id)).toEqual([b.id]);
  });
  it('--advancing separates work that moved something from a note (H-412)', () => {
    const s = freshStore();
    const t = create(s, { workstream: 'alpha' });
    triage(s, t.id);
    const seq = s.maxSeq();

    // A note and nothing else: activity, but nothing moved.
    s.updateTicket(builder, { ticket_id: t.id, note: 'still blocked on the poller; nothing to do' });
    expect(s.actorActivitySince('builder-loop', seq)).toBe(1);
    expect(s.actorActivitySince('builder-loop', seq, true)).toBe(0);

    // A claim and its release are record motion, not advancement:
    // an unchanged claim/release cycle must not buy another full-price pass.
    s.updateTicket(builder, { ticket_id: t.id, note: 'claimed', status: 'in_progress' });
    expect(s.actorActivitySince('builder-loop', seq, true)).toBe(0);
    s.updateTicket(builder, { ticket_id: t.id, note: 'put back, still waiting', status: 'open' });
    expect(s.actorActivitySince('builder-loop', seq, true)).toBe(0);

    // A status change that moves the work is advancement, note or not.
    s.updateTicket(builder, { ticket_id: t.id, note: 'claimed again', status: 'in_progress' });
    s.updateTicket(builder, { ticket_id: t.id, note: 'shipped', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'other', ref: 'fixture' }] });
    expect(s.actorActivitySince('builder-loop', seq, true)).toBe(1);

    // So is filing a new ticket.
    create(s, { workstream: 'alpha' });
    expect(s.actorActivitySince('builder-loop', seq, true)).toBe(2);
  });

  it('claim motion is not advancement, but a handoff, date gate, link or recovery is', () => {
    const s = freshStore();
    const reviewer: Actor = { name: 'reviewer-loop', kind: 'agent', model: 'm', version: '1' };
    const waiting = create(s, { workstream: 'alpha' });
    const prerequisite = create(s, { workstream: 'alpha' });
    triage(s, waiting.id);
    triage(s, prerequisite.id);
    const count = (since: number) => s.actorActivitySince('builder-loop', since, true);

    // Unseen ticket, same cycle: claim and release with nothing else is motion only.
    let seq = s.maxSeq();
    for (let n = 0; n < 3; n += 1) {
      s.updateTicket(builder, { ticket_id: waiting.id, note: `pass ${n}: claimed`, status: 'in_progress' });
      s.updateTicket(builder, { ticket_id: waiting.id, note: `pass ${n}: still waiting`, status: 'open' });
    }
    expect(count(seq)).toBe(0);

    // Putting work down with a real start date is a disposition.
    seq = s.maxSeq();
    s.updateTicket(builder, { ticket_id: waiting.id, note: 'claimed', status: 'in_progress' });
    s.updateTicket(builder, { ticket_id: waiting.id, note: 'waits for Monday intake', status: 'open', not_before: '2099-01-05' });
    expect(count(seq)).toBe(1);

    // Linking the real prerequisite is genuine dependency recovery.
    seq = s.maxSeq();
    s.linkTickets(builder, waiting.id, prerequisite.id, 'blocks', 'add');
    expect(count(seq)).toBe(1);

    // Handing the work to the seat that can act is a disposition, not motion.
    seq = s.maxSeq();
    s.updateTicket(builder, { ticket_id: prerequisite.id, note: 'claimed', status: 'in_progress' });
    s.updateTicket(builder, { ticket_id: prerequisite.id, note: 'reviewer owns this', handoff_to: reviewer.name });
    expect(count(seq)).toBe(1);

    // Delivery counts.
    seq = s.maxSeq();
    s.updateTicket(reviewer, { ticket_id: prerequisite.id, note: 'claimed', status: 'in_progress' });
    s.updateTicket(reviewer, { ticket_id: prerequisite.id, note: 'delivered', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'other', ref: 'fixture' }] });
    expect(s.actorActivitySince('reviewer-loop', seq, true)).toBe(1);
  });
});

describe('recurring templates (lazy materialization)', () => {
  function template(s: Store, schedule = 'every 30m') {
    return s.createTicket(builder, {
      title: 'Nightly audit', body: 'Standing work: audit the thing.', workstream: 'helmo-dev', type: 'ops', schedule,
    });
  }
  it('rejects a bad schedule at creation', () => {
    const s = freshStore();
    expect(() => template(s, 'whenever')).toThrow(/neither/);
  });
  it('templates cannot be claimed or completed; cancellation retires them', () => {
    const s = freshStore();
    const t = template(s);
    expect(() => s.updateTicket(builder, { ticket_id: t.id, note: 'claiming', status: 'in_progress' })).toThrow(
      `${t.id} is a recurring template; templates retire only by cancelling`,
    );
    const [instance] = s.materializeDue(new Date(Date.now() + 31 * 60_000));
    expect(() => s.updateTicket(builder, { ticket_id: t.id, note: 'finished', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' } })).toThrow(
      `${t.id} is a recurring template — work its instance ${instance}; templates retire only by cancelling`,
    );
    expect(s.updateTicket(builder, { ticket_id: t.id, note: 'retiring', status: 'cancelled' }).ticket.status).toBe('cancelled');
  });
  it('templates never appear in the ready queue; due instances do', () => {
    const s = freshStore();
    const t = template(s);
    expect(s.listTickets({ ready: true }).map((x) => x.id)).toEqual([]);
    // nothing due yet (created just now, first slot is +30m) — a read spawns nothing
    expect(s.materializeDue(new Date(Date.now() + 1000)).length).toBe(0);
    // 31 minutes later a queue read spawns the instance, linked to its template
    const spawned = s.materializeDue(new Date(Date.now() + 31 * 60_000));
    expect(spawned.length).toBe(1);
    const inst = s.getTicket(spawned[0]!);
    expect(inst.title).toContain('Nightly audit —');
    expect(inst.schedule).toBeNull();
    expect(s.getDeps(inst.id).outgoing).toEqual([{ from_id: inst.id, to_id: t.id, type: 'parent' }]);
    const ready = s.listTickets({ ready: true }).map((x) => x.id);
    expect(ready).toContain(inst.id);
    expect(ready).not.toContain(t.id);
  });
  it('skip-if-in-motion: no second instance while one is in_progress; closing unblocks the next slot', () => {
    const s = freshStore();
    template(s);
    const later = (min: number) => new Date(Date.now() + min * 60_000);
    const [first] = s.materializeDue(later(31));
    s.updateTicket(reviewer, { ticket_id: first!, note: 'on it', status: 'in_progress' });
    expect(s.materializeDue(later(65)).length).toBe(0); // slot due, but first is in motion
    s.updateTicket(reviewer, { ticket_id: first!, note: 'done', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' } });
    expect(s.materializeDue(later(65)).length).toBe(1);
  });
  it('a stale unclaimed instance is superseded when the next slot comes due (H-618)', () => {
    const s = freshStore();
    template(s);
    const later = (min: number) => new Date(Date.now() + min * 60_000);
    const [first] = s.materializeDue(later(31));
    const [second] = s.materializeDue(later(65)); // first sat open and unclaimed
    expect(second).toBeDefined();
    expect(s.getTicket(first!).status).toBe('cancelled');
    expect(s.getTicket(second!).status).toBe('open');
  });
  it('an answered instance blocks the next slot instead of being superseded', () => {
    const s = freshStore();
    template(s);
    const later = (min: number) => new Date(Date.now() + min * 60_000);
    const [first] = s.materializeDue(later(31));
    s.returnToHuman(builder, first!, {
      situation: 'stuck', question: 'which way?',
      options: [{ label: 'a', consequence: 'x' }, { label: 'b', consequence: 'y' }],
      recommendation: 'a',
      why_not_act: 'This decision requires operator approval.',
    });
    s.answerTicket(orch, first!, { answer: 'a it is', resolution: 'resume' });
    expect(s.materializeDue(later(65)).length).toBe(0); // open again, but carries a human answer
    expect(s.getTicket(first!).status).toBe('open');
  });
  it('an explicit template assignee routes its instances (H-1034)', () => {
    const s = freshStore();
    const template = s.createTicket(builder, {
      title: 'Daily listen', body: 'standing', workstream: 'helmo-dev', type: 'ops', schedule: 'every 1d', assignee: 'reviewer-loop',
    });
    expect(s.listTickets({ assignee: 'reviewer-loop' }).map((ticket) => ticket.id)).not.toContain(template.id);
    const [inst] = s.materializeDue(new Date(Date.now() + 25 * 60 * 60_000));
    expect(s.getTicket(inst!).assignee).toBe('reviewer-loop');
    expect(s.listTickets({ assignee: 'reviewer-loop' }).map((ticket) => ticket.id)).toEqual([inst]);
  });
  it('after downtime only the latest missed slot spawns, and cancelling the template retires it', () => {
    const s = freshStore();
    const t = template(s);
    const spawned = s.materializeDue(new Date(Date.now() + 6 * 60 * 60_000)); // ~12 slots missed
    expect(spawned.length).toBe(1);
    s.updateTicket(builder, { ticket_id: spawned[0]!, note: 'done', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' } });
    s.updateTicket(builder, { ticket_id: t.id, note: 'retiring the standing work', status: 'cancelled' });
    expect(s.materializeDue(new Date(Date.now() + 24 * 60 * 60_000)).length).toBe(0);
    expect(s.recurrence(t.id).state).toBe('retired');
    expect(s.recurrence(t.id).next_due).toBeNull();
  });
});

describe('pausable templates and the recurrence readout (H-2744)', () => {
  const later = (min: number) => new Date(Date.now() + min * 60_000);
  function template(s: Store, over: Record<string, unknown> = {}) {
    return s.createTicket(builder, {
      title: 'Weekly stewardship', body: 'Standing work.', workstream: 'helmo-dev', type: 'ops', schedule: 'every 30m', ...over,
    });
  }
  const done = (s: Store, id: string, summary = 'no change: sampled two questions') =>
    s.updateTicket(reviewer, { ticket_id: id, note: 'done', status: 'done', completion_account: { category: 'review', summary } });

  it('a paused template spawns nothing past its slot and supersedes nothing', () => {
    const s = freshStore();
    const t = template(s);
    const [first] = s.materializeDue(later(31));
    s.updateTicket(builder, { ticket_id: t.id, note: 'pausing until tomorrow', not_before: later(24 * 60).toISOString() });
    expect(s.materializeDue(later(65))).toEqual([]);
    expect(s.materializeDue(later(200))).toEqual([]);
    expect(s.getTicket(first!).status).toBe('open'); // pause never cancels work
    const r = s.recurrence(t.id, later(200));
    expect(r.state).toBe('paused');
    expect(r.paused_until).toBe(s.getTicket(t.id).not_before);
    expect(r.pending_slot?.held_by).toBe('paused');
  });

  it('clearing the pause spawns exactly one catch-up', () => {
    const s = freshStore();
    const t = template(s);
    s.updateTicket(builder, { ticket_id: t.id, note: 'pausing', not_before: later(24 * 60).toISOString() });
    expect(s.materializeDue(later(300))).toEqual([]); // ~10 slots pass while paused
    s.updateTicket(builder, { ticket_id: t.id, note: 'resuming', not_before: '' });
    expect(s.materializeDue(later(300)).length).toBe(1);
    expect(s.materializeDue(later(300))).toEqual([]);
    expect(s.recurrence(t.id, later(300)).state).toBe('active');
  });

  it('the pause lifts by itself on its resume date', () => {
    const s = freshStore();
    const t = template(s);
    s.updateTicket(builder, { ticket_id: t.id, note: 'pausing two hours', not_before: later(120).toISOString() });
    expect(s.materializeDue(later(90))).toEqual([]);
    expect(s.materializeDue(later(125)).length).toBe(1);
  });

  it('concurrent readers on one store spawn one instance', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helmo-recur-'));
    const dbPath = join(dir, 'helmo.db');
    const a = new Store(dbPath);
    const b = new Store(dbPath);
    template(a);
    const at = later(31);
    expect([...a.materializeDue(at), ...b.materializeDue(at), ...a.materializeDue(at)].length).toBe(1);
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('a superseded instance counts as missed; a served one carries its completion and cost', () => {
    const s = freshStore();
    const t = template(s);
    const [first] = s.materializeDue(later(31));
    const [second] = s.materializeDue(later(65)); // first sat unclaimed
    s.updateTicket(reviewer, { ticket_id: second!, note: 'on it', status: 'in_progress', cost_usd: 1.25 });
    done(s, second!);
    const r = s.recurrence(t.id, later(70));
    expect(r.counts).toEqual({ instances: 2, served: 1, missed: 1, cancelled: 0, live: 0 });
    expect(r.cost_usd_total).toBeCloseTo(1.25);
    expect(r.recent.map((i) => [i.id, i.status, i.missed])).toEqual([[second, 'done', false], [first, 'cancelled', true]]);
    expect(r.recent[0]!.completion).toBe('no change: sampled two questions');
    expect(r.next_due! > later(70).toISOString()).toBe(true);
  });

  it('an instance cancelled by its owner is not counted as missed', () => {
    const s = freshStore();
    const t = template(s);
    const [first] = s.materializeDue(later(31));
    s.updateTicket(builder, { ticket_id: first!, note: 'pause covered it', status: 'cancelled' });
    expect(s.recurrence(t.id).counts).toMatchObject({ missed: 0, cancelled: 1 });
  });

  it('an obstacle marks the template degraded but it keeps spawning', () => {
    const s = freshStore();
    const t = template(s);
    s.updateTicket(builder, { ticket_id: t.id, note: 'two misses', obstacle: { reason: 'owner seat unavailable', resume_when: 'seat restored' } });
    expect(s.recurrence(t.id).state).toBe('degraded');
    expect(s.recurrence(t.id).obstacle?.reason).toBe('owner seat unavailable');
    expect(s.materializeDue(later(31)).length).toBe(1);
  });

  it('an assignee change routes the next instance', () => {
    const s = freshStore();
    const t = template(s, { assignee: 'reviewer-loop' });
    const [first] = s.materializeDue(later(31));
    expect(s.getTicket(first!).assignee).toBe('reviewer-loop');
    done(s, first!);
    s.updateTicket(orch, { ticket_id: t.id, note: 'new owner', handoff_to: 'builder-loop' });
    const [next] = s.materializeDue(later(65));
    expect(s.getTicket(next!).assignee).toBe('builder-loop');
  });

  it('a cancelled template spawns nothing', () => {
    const s = freshStore();
    const t = template(s);
    s.updateTicket(builder, { ticket_id: t.id, note: 'retired', status: 'cancelled' });
    expect(s.materializeDue(later(300))).toEqual([]);
  });

  it('the readout rides on the template state read and not on ordinary tickets', () => {
    const s = freshStore();
    const t = template(s);
    const plain = create(s);
    expect((s.getTicketState(t.id).state['recurrence'] as { state: string }).state).toBe('active');
    expect(s.getTicketState(plain.id).state).not.toHaveProperty('recurrence');
  });
});

describe('workstream steering (H-55)', () => {
  it('agents cannot set budgets; the human/orchestrator can', () => {
    const s = freshStore();
    // The UNSTAMPED agent, so this case still proves the rule it names: a
    // loop-stamped one is refused a step earlier, on its stamp (H-3933).
    expect(() => s.setWorkstream(attended, { name: 'alpha', budget_usd: 50 })).toThrow(/operator steering/);
    expect(() => s.setWorkstream(builder, { name: 'alpha', budget_usd: 50 })).toThrow(/cannot steer a workstream/);
    const w = s.setWorkstream(orch, { name: 'alpha', budget_usd: 50 });
    expect(w.budget_usd).toBe(50);
    expect(w.remaining_usd).toBe(50);
  });
  it('zero is an uncapped sentinel, not an exhausted finite budget (H-267)', () => {
    const s = freshStore();
    const t = create(s, { workstream: 'alpha' });
    s.setWorkstream(orch, { name: 'alpha', budget_usd: 0 });
    s.recordSpend(builder, t.id, { cost_usd: 12, note: 'metered' });
    expect(s.getWorkstreamInfo('alpha')).toMatchObject({ budget_usd: 0, spent_usd: 12, remaining_usd: null });
    expect(s.hygiene().filter((f) => f.check === 'budget_pressure')).toEqual([]);
  });
  it('a goal is refused for every actor kind, and never surfaces from the row (H-1186)', () => {
    // Standing prose in a store field is agent context outside caps and
    // review; the seat's profile or the project body says what done means.
    const s = freshStore();
    const human: Actor = { name: 'operator', kind: 'human' };
    for (const who of [builder, orch, human]) {
      expect(() => s.setWorkstream(who, { name: 'alpha', goal: 'ship it' } as never)).toThrow(/retired/);
    }
    s.setWorkstream(orch, { name: 'alpha', budget_usd: 5 });
    expect(s.getWorkstreamInfo('alpha')).not.toHaveProperty('goal');
    expect(s.listWorkstreamInfo().find((w) => w.name === 'alpha')).not.toHaveProperty('goal');
  });
  it('partial updates keep the other field; empty writes are rejected', () => {
    const s = freshStore();
    s.setWorkstream(orch, { name: 'alpha', seat: 'builder-loop', budget_usd: 50 });
    const w = s.setWorkstream(orch, { name: 'alpha', budget_usd: 80 });
    expect(w.seat).toBe('builder-loop');
    expect(w.budget_usd).toBe(80);
    expect(() => s.setWorkstream(orch, { name: 'alpha' })).toThrow(/noise/);
  });
  it('spend counts against the budget and surfaces as budget pressure past 80%', () => {
    const s = freshStore();
    const t = create(s, { workstream: 'alpha' });
    s.setWorkstream(orch, { name: 'alpha', budget_usd: 10 });
    s.recordSpend(builder, t.id, { cost_usd: 7.9, note: 'metered' });
    expect(s.hygiene().filter((f) => f.check === 'budget_pressure')).toEqual([]);
    s.recordSpend(builder, t.id, { cost_usd: 0.2, note: 'metered' });
    expect(s.hygiene()).toContainEqual(expect.objectContaining({ check: 'budget_pressure', workstream: 'alpha' }));
    s.recordSpend(builder, t.id, { cost_usd: 5, note: 'metered' });
    const f = s.hygiene().find((x) => x.check === 'budget_pressure');
    expect(f?.detail).toMatch(/exhausted/);
    expect(s.getWorkstreamInfo('alpha').remaining_usd).toBeCloseTo(-3.1);
  });
  it('listWorkstreamInfo covers streams with tickets and streams only steered', () => {
    const s = freshStore();
    create(s, { workstream: 'alpha' });
    s.setWorkstream(orch, { name: 'beta', budget_usd: 1 });
    const names = s.listWorkstreamInfo().map((w) => w.name);
    expect(names).toContain('alpha');
    expect(names).toContain('beta');
  });
});

describe('self-filed tickets need triage (H-55)', () => {
  it('a ticket is withheld from its filer\'s ready queue but visible to others', () => {
    const s = freshStore();
    const t = create(s); // filed by builder
    expect(s.listTickets({ ready: true, caller: 'builder-loop' }).map((x) => x.id)).not.toContain(t.id);
    expect(s.selfFiledPending('builder-loop')).toContain(t.id);
    expect(s.listTickets({ ready: true, caller: 'reviewer-loop' }).map((x) => x.id)).toContain(t.id);
    expect(s.listTickets({ ready: true }).map((x) => x.id)).toContain(t.id); // anonymous read (the view) sees all
  });
  it('any touch by another actor releases it', () => {
    const s = freshStore();
    const t = create(s);
    s.updateTicket(orch, { ticket_id: t.id, note: 'triaged in meeting: yes, worth doing' });
    expect(s.listTickets({ ready: true, caller: 'builder-loop' }).map((x) => x.id)).toContain(t.id);
    expect(s.selfFiledPending('builder-loop')).toEqual([]);
  });
  it('a human decision relayed by the filer releases it', () => {
    const s = freshStore();
    const t = create(s);
    s.updateTicket(relayedHuman, { ticket_id: t.id, note: 'Operator said to start this now' });
    expect(s.listTickets({ ready: true, caller: 'builder-loop' }).map((x) => x.id)).toContain(t.id);
    expect(s.selfFiledPending('builder-loop')).toEqual([]);
  });
  it('a metered spend event is bookkeeping, not a second pair of eyes (H-242)', () => {
    const s = freshStore();
    const t = create(s); // filed by builder
    const meter: Actor = { name: 'rev', kind: 'agent', model: 'rev-harness', version: '0.1.0' };
    s.recordSpend(meter, t.id, { tokens: 28316, cost_usd: 5.2, note: 'metered: loop builder-loop iteration 26' });
    expect(s.listTickets({ ready: true, caller: 'builder-loop' }).map((x) => x.id)).not.toContain(t.id);
    expect(s.selfFiledPending('builder-loop')).toContain(t.id);
    expect(() => s.updateTicket(builder, { ticket_id: t.id, note: 'claiming', status: 'in_progress' })).toThrow(/second pair of eyes/);
  });
  it('reserving your filing for another agent leaves their queue unaffected', () => {
    const s = freshStore();
    const t = create(s, { assignee: 'reviewer-loop' });
    expect(s.listTickets({ ready: true, caller: 'reviewer-loop' }).map((x) => x.id)).toContain(t.id);
  });
  it('instances of a self-made template are judged by the template', () => {
    const s = freshStore();
    s.createTicket(builder, { title: 'Sweep', body: 'standing', workstream: 'helmo-dev', type: 'ops', schedule: 'every 30m' });
    const [inst] = s.materializeDue(new Date(Date.now() + 31 * 60_000));
    expect(s.listTickets({ ready: true, caller: 'builder-loop' }).map((x) => x.id)).not.toContain(inst);
    expect(s.listTickets({ ready: true, caller: 'reviewer-loop' }).map((x) => x.id)).toContain(inst);
  });
  it('readyCount honors the rule, so a loop does not wake for its own filings', () => {
    const s = freshStore();
    create(s, { workstream: 'alpha' });
    expect(s.readyCount('alpha', 'builder-loop')).toBe(0);
    expect(s.readyCount('alpha', 'reviewer-loop')).toBe(1);
  });
});

describe('triage rule enforced on claims (H-56)', () => {
  it('rejects a direct claim by the filer with a teaching error', () => {
    const s = freshStore();
    const t = create(s); // filed by builder
    expect(() => s.updateTicket(builder, { ticket_id: t.id, note: 'claiming', status: 'in_progress' })).toThrow(/second pair of eyes/);
  });
  it('takeover does not bypass self-triage', () => {
    const s = freshStore();
    const t = create(s, { assignee: 'reviewer-loop' }); // builder files, reserves for reviewer
    expect(() => s.updateTicket(builder, { ticket_id: t.id, note: 'taking it back', status: 'in_progress', takeover: true })).toThrow(/not self-triage/);
  });
  it('any touch by another actor releases the claim path too', () => {
    const s = freshStore();
    const t = create(s);
    s.updateTicket(orch, { ticket_id: t.id, note: 'triaged in meeting: yes, worth doing' });
    expect(s.updateTicket(builder, { ticket_id: t.id, note: 'claiming', status: 'in_progress' }).ticket.status).toBe('in_progress');
  });
  it('a human decision relayed by the filer releases the claim path too', () => {
    const s = freshStore();
    const t = create(s);
    s.updateTicket(relayedHuman, { ticket_id: t.id, note: 'Operator said to start this now' });
    expect(s.updateTicket(builder, { ticket_id: t.id, note: 'claiming', status: 'in_progress' }).ticket.status).toBe('in_progress');
  });
  it('a loop may create with in_progress — the triage rule guards backlog, not work started in the same breath', () => {
    const s = freshStore();
    const t = create(s, { status: 'in_progress' });
    expect(t.status).toBe('in_progress');
    expect(t.assignee).toBe('builder-loop');
  });
  it("a chain's next step, filed behind its blocker, is released to its filer when that blocker closes (H-3646)", () => {
    const s = freshStore();
    const current = create(s, { title: 'Deliver R-55' });
    // An independent triage roots the blocker before closing it.
    triage(s, current.id);
    const next = create(s, { title: 'Deliver R-35', deps: [{ to: current.id, type: 'blocks' as const }] });
    expect(() => s.updateTicket(builder, { ticket_id: next.id, note: 'claiming', status: 'in_progress' })).toThrow(/second pair of eyes/);
    expect(s.listTickets({ ready: true, caller: builder.name }).map((t) => t.id)).not.toContain(next.id);
    close(s, current.id);
    expect(s.listTickets({ ready: true, caller: builder.name }).map((t) => t.id)).toContain(next.id);
    expect(s.selfFiledPending(builder.name)).not.toContain(next.id);
    expect(s.hygiene().some((f) => f.check === 'awaiting_second_eyes' && f.ticket_id === next.id)).toBe(false);
    expect(s.updateTicket(builder, { ticket_id: next.id, note: 'the chain continues', status: 'in_progress' }).ticket.status).toBe('in_progress');
  });
  it('a blocker the filer both files and closes releases nothing — the wake cannot be manufactured (H-3740)', () => {
    const s = freshStore();
    const disposable = create(s, { title: 'A blocker whose only purpose is to be closed' });
    const backlog = create(s, { title: 'Backlog I want to draw back', deps: [{ to: disposable.id, type: 'blocks' as const }] });
    close(s, disposable.id); // never gated: the filer may always close what it may not claim
    expect(s.listTickets({ ready: true, caller: builder.name }).map((t) => t.id)).not.toContain(backlog.id);
    expect(() => s.updateTicket(builder, { ticket_id: backlog.id, note: 'claiming', status: 'in_progress' })).toThrow(/second pair of eyes/);
    expect(s.selfFiledPending(builder.name)).toContain(backlog.id);
  });
  it('starting that disposable blocker yourself does not root the chain either (H-3740)', () => {
    const s = freshStore();
    const disposable = create(s, { status: 'in_progress' });
    const backlog = create(s, { deps: [{ to: disposable.id, type: 'blocks' as const }] });
    close(s, disposable.id);
    expect(() => s.updateTicket(builder, { ticket_id: backlog.id, note: 'claiming', status: 'in_progress' })).toThrow(/second pair of eyes/);
  });
  it("a blocker another seat filed roots the chain whoever closes it (H-3740)", () => {
    const s = freshStore();
    const theirs = s.createTicket(reviewer, { title: 'Their step', body: 'The prior step, owned elsewhere.', workstream: 'helmo-dev', type: 'build' });
    const mine = create(s, { deps: [{ to: theirs.id, type: 'blocks' as const }] });
    close(s, theirs.id); // the filer of `mine` closes it: who closes is not the question
    expect(s.updateTicket(builder, { ticket_id: mine.id, note: 'the chain continues', status: 'in_progress' }).ticket.status).toBe('in_progress');
  });
  it('once rooted, a chain keeps flowing step after step (H-3740)', () => {
    const s = freshStore();
    const first = create(s);
    triage(s, first.id);
    const second = create(s, { deps: [{ to: first.id, type: 'blocks' as const }] });
    close(s, first.id);
    expect(s.updateTicket(builder, { ticket_id: second.id, note: 'step two', status: 'in_progress' }).ticket.status).toBe('in_progress');
    // Nobody else touches `second`: it inherits the root's judgment through the
    // step it was filed behind, which is what makes a chain longer than two.
    const third = create(s, { deps: [{ to: second.id, type: 'blocks' as const }] });
    close(s, second.id);
    expect(s.updateTicket(builder, { ticket_id: third.id, note: 'step three', status: 'in_progress' }).ticket.status).toBe('in_progress');
  });
  it('every blocker declared at filing must clear, not just one', () => {
    const s = freshStore();
    const first = create(s);
    triage(s, first.id);
    const second = create(s);
    triage(s, second.id);
    const next = create(s, { deps: [{ to: first.id, type: 'blocks' as const }, { to: second.id, type: 'blocks' as const }] });
    close(s, first.id);
    expect(() => s.updateTicket(builder, { ticket_id: next.id, note: 'claiming', status: 'in_progress' })).toThrow(/second pair of eyes/);
    close(s, second.id);
    expect(s.updateTicket(builder, { ticket_id: next.id, note: 'claiming', status: 'in_progress' }).ticket.status).toBe('in_progress');
  });
  it('backlog linked to a blocker after filing is not released by closing it', () => {
    const s = freshStore();
    const blocker = create(s);
    const backlog = create(s); // filed as backlog: no dep declared
    s.linkTickets(builder, backlog.id, blocker.id, 'blocks', 'add');
    close(s, blocker.id);
    expect(() => s.updateTicket(builder, { ticket_id: backlog.id, note: 'claiming', status: 'in_progress' })).toThrow(/second pair of eyes/);
  });
  it('a dep on work that was already closed releases nothing — that filing could have started itself', () => {
    const s = freshStore();
    const finished = create(s);
    close(s, finished.id);
    const t = create(s, { deps: [{ to: finished.id, type: 'blocks' as const }] });
    expect(() => s.updateTicket(builder, { ticket_id: t.id, note: 'claiming', status: 'in_progress' })).toThrow(/second pair of eyes/);
  });
  it('a non-blocking dep declared at filing is not a wait', () => {
    const s = freshStore();
    const source = create(s);
    const found = create(s, { deps: [{ to: source.id, type: 'discovered_from' as const }] });
    close(s, source.id);
    expect(() => s.updateTicket(builder, { ticket_id: found.id, note: 'claiming', status: 'in_progress' })).toThrow(/second pair of eyes/);
  });
  it('an attended agent may file open work or start directed work immediately', () => {
    const s = freshStore();
    const desk = { ...builder, session: undefined };
    const open = s.createTicket(desk, { title: 'Desk design', body: 'A bounded handoff for the loop.', workstream: 'helmo-dev', type: 'build' });
    expect(open.status).toBe('open');
    const started = s.createTicket(desk, { title: 'Desk build', body: 'Operator-directed work started at the desk.', workstream: 'helmo-dev', type: 'build', status: 'in_progress' });
    expect(started).toMatchObject({ status: 'in_progress', assignee: desk.name, needs_human: false });
    expect(s.listTickets({ limit: 100 })).toHaveLength(2);
  });
  it('an orchestrator may claim its own filing — it is the second pair of eyes', () => {
    const s = freshStore();
    const t = s.createTicket(orch, { title: 'Meeting follow-up', body: 'from the meeting. Current state: not started.', workstream: 'helmo-dev', type: 'ops' });
    expect(s.updateTicket(orch, { ticket_id: t.id, note: 'doing it now', status: 'in_progress' }).ticket.status).toBe('in_progress');
  });
  it('instances of a self-made template are unclaimable by the template author too', () => {
    const s = freshStore();
    s.createTicket(builder, { title: 'Sweep', body: 'standing', workstream: 'helmo-dev', type: 'ops', schedule: 'every 30m' });
    const [inst] = s.materializeDue(new Date(Date.now() + 31 * 60_000));
    expect(() => s.updateTicket(builder, { ticket_id: inst!, note: 'claiming my sweep', status: 'in_progress' })).toThrow(/second pair of eyes/);
    expect(s.updateTicket(reviewer, { ticket_id: inst!, note: 'claiming', status: 'in_progress' }).ticket.status).toBe('in_progress');
  });
});

describe('hygiene checks (deterministic, read-only)', () => {
  const hrs = (h: number) => new Date(Date.now() + h * 3_600_000);
  it('surfaces self-filed work store-wide until another actor judges it', () => {
    const s = freshStore();
    const t = create(s, { assignee: 'builder-loop' });
    const finding = s.hygiene().find((f) => f.check === 'awaiting_second_eyes' && f.ticket_id === t.id);
    expect(finding?.detail).toMatch(/^filed by builder-loop, reserved to builder-loop; untouched by anyone else since /);
    s.updateTicket(reviewer, { ticket_id: t.id, note: 'independent intake: bounded and worth doing' });
    expect(s.hygiene().some((f) => f.check === 'awaiting_second_eyes' && f.ticket_id === t.id)).toBe(false);
  });
  it('does not ask for second eyes when a different assignee can already draw the ticket', () => {
    const s = freshStore();
    const t = create(s, { assignee: reviewer.name });
    expect(s.listTickets({ ready: true, caller: reviewer.name }).map((ticket) => ticket.id)).toContain(t.id);
    expect(s.hygiene().some((f) => f.check === 'awaiting_second_eyes' && f.ticket_id === t.id)).toBe(false);
  });
  it('excludes operator filings and work already withheld for a stronger reason', () => {
    const s = freshStore();
    const operatorFiled = s.createTicket(orch, { title: 'Meeting action', body: 'Operator directed this follow-up.', workstream: 'helmo-dev', type: 'ops', assignee: 'builder-loop' });
    const blocker = create(s, { assignee: 'reviewer-loop' });
    const blocked = create(s, { assignee: 'builder-loop', deps: [{ to: blocker.id, type: 'blocks' as const }] });
    const gated = create(s, { assignee: 'builder-loop', not_before: new Date(Date.now() + 86_400_000).toISOString() });
    const held = create(s, { assignee: 'builder-loop' });
    legacyHoldUpdate(s, orch, {
      ticket_id: held.id,
      note: 'holding discretionary starts',
      capacity_hold: { reason: 'budget pause', provenance: 'Operator in H-1', reconsider_when: 'budget changes' },
    });
    const ids = s.hygiene().filter((f) => f.check === 'awaiting_second_eyes').map((f) => f.ticket_id);
    expect(ids).not.toContain(operatorFiled.id);
    expect(ids).not.toContain(blocked.id);
    expect(ids).not.toContain(gated.id);
    expect(ids).not.toContain(held.id);
  });
  it('reports a scheduler instance against its template filer', () => {
    const s = freshStore();
    s.createTicket(builder, { title: 'Sweep', body: 'standing', workstream: 'helmo-dev', type: 'ops', schedule: 'every 30m', assignee: 'builder-loop' });
    const [instance] = s.materializeDue(new Date(Date.now() + 31 * 60_000));
    const finding = s.hygiene().find((f) => f.check === 'awaiting_second_eyes' && f.ticket_id === instance);
    expect(finding?.detail).toMatch(/^filed by builder-loop, reserved to builder-loop;/);
  });
  it('stale claims and aging questions surface after their thresholds', () => {
    const s = freshStore();
    const a = create(s);
    triage(s, a.id);
    s.updateTicket(builder, { ticket_id: a.id, note: 'claimed', status: 'in_progress' });
    const b = create(s);
    s.returnToHuman(builder, b.id, {
      situation: 'x', question: 'y?', options: [{ label: 'l', consequence: 'c' }, { label: 'l2', consequence: 'c2' }], recommendation: 'l', why_not_act: 'This decision requires operator approval.',
    });
    expect(s.hygiene()).toEqual([]); // nothing is stale yet
    const later = s.hygiene(hrs(49));
    expect(later).toContainEqual(expect.objectContaining({ check: 'stale_claim', ticket_id: a.id }));
    expect(later).toContainEqual(expect.objectContaining({ check: 'aging_question', ticket_id: b.id }));
  });
  it('done without evidence and phantom blocks', () => {
    const s = freshStore();
    const noEv = create(s);
    s.updateTicket(builder, { ticket_id: noEv.id, note: 'done, trust me', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' } });
    const target = create(s);
    const waiter = create(s, { deps: [{ to: target.id, type: 'blocks' as const }] });
    s.updateTicket(builder, { ticket_id: target.id, note: 'done', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'file', ref: '/tmp/x' }] });
    const f = s.hygiene();
    expect(f).toContainEqual(expect.objectContaining({ check: 'done_without_evidence', ticket_id: noEv.id }));
    expect(f).toContainEqual(expect.objectContaining({ check: 'phantom_block', ticket_id: waiter.id }));
    // touching the waiter clears the phantom flag
    s.updateTicket(builder, { ticket_id: waiter.id, note: 'seen it, picking this up soon' });
    expect(s.hygiene().filter((x) => x.check === 'phantom_block')).toEqual([]);
  });
  it('spend anomalies need a workstream norm; priority inversions need motion below a ready P1', () => {
    const s = freshStore();
    const t1 = create(s); const t2 = create(s); const t3 = create(s);
    s.recordSpend(builder, t1.id, { cost_usd: 1, note: 'metered' });
    s.recordSpend(builder, t2.id, { cost_usd: 1, note: 'metered' });
    expect(s.hygiene().filter((x) => x.check === 'spend_anomaly')).toEqual([]); // only 2 spent tickets: no norm
    s.recordSpend(builder, t3.id, { cost_usd: 20, note: 'metered' });
    expect(s.hygiene()).toContainEqual(expect.objectContaining({ check: 'spend_anomaly', ticket_id: t3.id }));
    const p1 = create(s, { priority: 1 });
    triage(s, t1.id);
    s.updateTicket(builder, { ticket_id: t1.id, note: 'working the P2 instead', status: 'in_progress' });
    expect(s.hygiene()).toContainEqual(expect.objectContaining({ check: 'priority_inversion', ticket_id: p1.id }));
  });
  it('recurring templates neither flag as spend anomalies nor distort the one-off norm', () => {
    const s = freshStore();
    const ordinary = [create(s), create(s), create(s)];
    for (const t of ordinary) s.recordSpend(builder, t.id, { cost_usd: 1, note: 'metered' });
    const template = create(s, { schedule: 'every 1d' });
    s.recordSpend(builder, template.id, { cost_usd: 100, note: 'metered across many runs' });
    expect(s.hygiene().filter((x) => x.check === 'spend_anomaly')).toEqual([]);
    s.recordSpend(builder, ordinary[2].id, { cost_usd: 19, note: 'one-off overrun' });
    expect(s.hygiene().filter((x) => x.check === 'spend_anomaly')).toEqual([
      expect.objectContaining({ ticket_id: ordinary[2].id }),
    ]);
  });
  it('silent assignees: never-written names flag while the store is live; quiet weeks flag nobody', () => {
    const s = freshStore();
    const typo = create(s, { assignee: 'mastr-at-arms' });
    // The creation event itself is other-actor activity: a name with no events anywhere flags at once.
    expect(s.hygiene()).toContainEqual(expect.objectContaining({ check: 'silent_assignee', ticket_id: typo.id }));
    const held = create(s, { assignee: 'reviewer-loop' });
    s.updateTicket(reviewer, { ticket_id: held.id, note: 'seen, will start after current work' });
    expect(s.hygiene().filter((x) => x.check === 'silent_assignee').map((x) => x.ticket_id)).toEqual([typo.id]);
    // 8 days on with the whole store quiet: the activity guard holds everything back (operator away, nothing is wrong).
    expect(s.hygiene(hrs(8 * 24)).filter((x) => x.check === 'silent_assignee')).toEqual([]);
    // Same 8 days but the store is live: event ts is wall-clock, so nudge one
    // builder event into the window; reviewer's 8d silence now flags too.
    (s as unknown as { db: { prepare(sql: string): { run(v: string): unknown } } }).db
      .prepare("UPDATE events SET ts = ? WHERE seq = (SELECT MAX(seq) FROM events WHERE json_extract(actor, '$.name') = 'builder-loop')")
      .run(hrs(8 * 24 - 1).toISOString());
    const f = s.hygiene(hrs(8 * 24)).filter((x) => x.check === 'silent_assignee');
    expect(f).toContainEqual(expect.objectContaining({ ticket_id: typo.id }));
    expect(f).toContainEqual(expect.objectContaining({ ticket_id: held.id, detail: expect.stringContaining('silent everywhere for 8d') }));
  });
  it('silent assignees ignore a live blocker, then flag when it closes', () => {
    const s = freshStore();
    const blocker = create(s);
    const held = create(s, { assignee: 'never-seen', deps: [{ to: blocker.id, type: 'blocks' }] });
    expect(s.hygiene().filter((x) => x.check === 'silent_assignee' && x.ticket_id === held.id)).toEqual([]);
    s.updateTicket(builder, {
      ticket_id: blocker.id,
      note: 'prerequisite landed',
      status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' },
      evidence: [{ kind: 'file', ref: '/tmp/prerequisite' }],
    });
    expect(s.hygiene()).toContainEqual(expect.objectContaining({ check: 'silent_assignee', ticket_id: held.id }));
  });
  it('a question ticket the human closed via answer is not done_without_evidence: the answer IS the closure record (H-81)', () => {
    const s = freshStore();
    const q = create(s);
    s.returnToHuman(builder, q.id, {
      situation: 'Choosing the CSV parser license.', question: 'GPL ok?',
      options: [{ label: 'yes', consequence: 'faster' }, { label: 'no', consequence: '2 days' }],
      recommendation: 'no',
      why_not_act: 'This decision requires operator approval.',
    });
    s.answerTicket(orch, q.id, { answer: 'No — keep the license clean. That settles the ticket.', chosen_option: 'no', resolution: 'done' });
    expect(s.hygiene().filter((x) => x.check === 'done_without_evidence')).toEqual([]);
    // an agent-closed done with no evidence still flags
    const bare = create(s);
    s.updateTicket(builder, { ticket_id: bare.id, note: 'done, trust me', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' } });
    expect(s.hygiene().filter((x) => x.check === 'done_without_evidence').map((x) => x.ticket_id)).toEqual([bare.id]);
  });
});

describe('agent-relayed answers reported and disposable (H-3591)', () => {
  const ask = {
    situation: 'The renewal quote is drafted and hosting costs rose.',
    question: 'Send it at the higher fee?',
    recommendation: 'yes — the contract allows one change a year',
    why_not_act: 'This decision requires operator approval.',
  };
  /** A question returned by one agent and answered by another, attended. */
  function relayed(s: Store, answerer: Actor = attended, returner: Actor = reviewer) {
    const t = s.createTicket(returner, { title: 'Send the renewal', body: 'Goal: send it.', workstream: 'helmo-dev', type: 'ops', project: 'R-1' });
    triage(s, t.id);
    s.updateTicket(returner, { ticket_id: t.id, note: 'claimed', status: 'in_progress' });
    s.returnToHuman(returner, t.id, ask);
    s.answerTicket(answerer, t.id, { answer: 'He said send it.', resolution: 'resume' });
    return t;
  }
  const relays = (s: Store) => s.hygiene().filter((f) => f.check === 'agent_relayed_answer');
  const hrs = (h: number) => new Date(Date.now() + h * 3_600_000);

  it('names the answerer, the actor who returned the question, and the session it came from', () => {
    const s = freshStore();
    const t = relayed(s);
    expect(relays(s)).toEqual([expect.objectContaining({ check: 'agent_relayed_answer', ticket_id: t.id })]);
    expect(relays(s)[0]!.detail).toMatch(/^an answer was written by an agent, not the human: mason-desk answered the ask reviewer-loop returned at .* from an attended session$/);
  });

  // The clause used to call every stamped session supervised, so a desk
  // sitting Operator was at read back to him as an unattended loop (H-3612).
  it('names a stamped session without calling a desk sitting a loop', () => {
    const s = freshStore();
    relayed(s, { ...attended, session: 'desk:ward:H-891' });
    expect(relays(s)[0]!.detail).toContain('from session desk:ward:H-891');
    expect(relays(s)[0]!.detail).not.toContain('supervised');
    expect(relays(s)[0]!.detail).not.toContain('loop iteration');
  });

  it('says when the answerer shaped the ask it answered — by filing it, or by writing the body it stood on', () => {
    const s = freshStore();
    const filed = relayed(s, attended, attended); // attended returned its own filing and answered it
    expect(relays(s).find((f) => f.ticket_id === filed.id)!.detail).toMatch(/mason-desk answered its own ask .* — mason-desk created the ticket/);

    const edited = relayed(s, attended, reviewer);
    // The clause above wins when both hold, so take the creator out of it: a
    // ticket filed by someone else, whose body the answerer last rewrote.
    expect(relays(s).find((f) => f.ticket_id === edited.id)!.detail).not.toMatch(/created the ticket/);
  });

  it('reports a body edit the answerer made before the return', () => {
    const s = freshStore();
    const t = s.createTicket(reviewer, { title: 'Send the renewal', body: 'Goal: send it.', workstream: 'helmo-dev', type: 'ops', project: 'R-1' });
    triage(s, t.id);
    s.updateTicket(attended, { ticket_id: t.id, note: 'restating the decision this turns on', body_append: '\n\nUpdate: the fee rise is the whole question.' });
    s.returnToHuman(reviewer, t.id, ask);
    s.answerTicket(attended, t.id, { answer: 'He said send it.', resolution: 'resume' });
    expect(relays(s)[0]!.detail).toMatch(/mason-desk wrote its last body edit before the return/);
  });

  it('does not report the human, an orchestrator, or an answer older than the window', () => {
    const s = freshStore();
    relayed(s, { name: 'operator', kind: 'human' });
    relayed(s, orch);
    expect(relays(s)).toEqual([]);
    const old = freshStore();
    relayed(old);
    expect(relays(old)).toHaveLength(1);
    expect(old.hygiene(hrs(169)).filter((f) => f.check === 'agent_relayed_answer')).toEqual([]);
  });

  it('groups several relays on one ticket into the finding a disposition is keyed to', () => {
    const s = freshStore();
    const t = relayed(s);
    s.returnToHuman(reviewer, t.id, { ...ask, question: 'And the one after it?' });
    s.answerTicket(attended, t.id, { answer: 'Same again.', resolution: 'resume' });
    expect(relays(s)).toHaveLength(1);
    expect(relays(s)[0]!.detail).toMatch(/^2 answers were written by an agent, not the human: .*; .*$/);
  });

  it('is disposable on live work, and a later relay is news again', () => {
    const s = freshStore();
    const t = relayed(s);
    expect(s.getTicket(t.id).status).toBe('open'); // live: the relay resumed it
    s.disposeHygieneFinding(reviewer, { check: 'agent_relayed_answer', ticket_id: t.id, reason: 'The sample session confirmed the answer.' });
    expect(relays(s)).toEqual([]);
    // A disposition answers for the relays it saw; it does not cover the next.
    expect(() => s.disposeHygieneFinding(reviewer, { check: 'agent_relayed_answer', ticket_id: t.id, reason: 'again' }))
      .toThrow(/already disposed .* no agent has answered it since/);
    s.returnToHuman(reviewer, t.id, { ...ask, question: 'And the one after it?' });
    s.answerTicket(attended, t.id, { answer: 'Same again.', resolution: 'resume' });
    expect(relays(s)).toHaveLength(1);
    s.disposeHygieneFinding(reviewer, { check: 'agent_relayed_answer', ticket_id: t.id, reason: 'that one too' });
    expect(relays(s)).toEqual([]);
  });

  it('is not acknowledged at a spend figure — the judgment answers for an instant, not a cost', () => {
    const s = freshStore();
    const t = relayed(s);
    s.disposeHygieneFinding(reviewer, { check: 'agent_relayed_answer', ticket_id: t.id, reason: 'recognised' });
    s.recordSpend(builder, t.id, { cost_usd: 500, note: 'metered' });
    expect(relays(s)).toEqual([]);
  });
});

describe('hygiene dispositions (H-81)', () => {
  function doneWithoutEvidence(s: Store) {
    const t = create(s);
    s.updateTicket(builder, { ticket_id: t.id, note: 'done, trust me', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' } });
    return t;
  }
  it('a disposed finding stops re-reporting; others on the same ticket are untouched', () => {
    const s = freshStore();
    s.setWorkstream(orch, { name: 'helmo-dev', seat: 'builder-loop' }); // seated: no unseated_pool finding in the mix (H-1026)
    const t = doneWithoutEvidence(s);
    s.recordSpend(builder, t.id, { cost_usd: 20, note: 'metered' });
    // Tagged: a project keeps unaccounted_work out of the mix (H-1126).
    const t2 = create(s, { project: 'R-1' }); const t3 = create(s, { project: 'R-1' });
    triage(s, t2.id); triage(s, t3.id);
    s.recordSpend(builder, t2.id, { cost_usd: 1, note: 'metered' });
    s.recordSpend(builder, t3.id, { cost_usd: 1, note: 'metered' });
    expect(s.hygiene().map((f) => f.check).sort()).toEqual(['done_without_evidence', 'spend_anomaly']);
    s.disposeHygieneFinding(reviewer, { check: 'done_without_evidence', ticket_id: t.id, reason: 'deliverable was conversational; accepted by the human in the 08-06 meeting' });
    expect(s.hygiene().map((f) => f.check)).toEqual(['spend_anomaly']);
  });
  it('a check that clears by acting on the ticket is terminal-only', () => {
    const s = freshStore();
    const t = create(s);
    expect(() => s.disposeHygieneFinding(reviewer, { check: 'stale_claim', ticket_id: t.id, reason: 'x' })).toThrow(
      /only 'spend_anomaly' and 'agent_relayed_answer' can be acknowledged/,
    );
  });
  it('rejects unknown checks, empty reasons, and double disposal', () => {
    const s = freshStore();
    const t = doneWithoutEvidence(s);
    expect(() => s.disposeHygieneFinding(reviewer, { check: 'imaginary_check', ticket_id: t.id, reason: 'x' })).toThrow(/Unknown hygiene check/);
    expect(() => s.disposeHygieneFinding(reviewer, { check: 'done_without_evidence', ticket_id: t.id, reason: '  ' })).toThrow(/reason is required/);
    s.disposeHygieneFinding(reviewer, { check: 'done_without_evidence', ticket_id: t.id, reason: 'accepted' });
    expect(() => s.disposeHygieneFinding(builder, { check: 'done_without_evidence', ticket_id: t.id, reason: 'again' })).toThrow(/already disposed/);
  });
  // A live spend anomaly, acknowledged at a figure (H-1715). Three spent
  // tickets make a norm; the fourth is the outlier that trips the check.
  function liveAnomaly(s: Store, cost = 20) {
    const t = create(s, { project: 'R-1' });
    for (const peer of [create(s, { project: 'R-1' }), create(s, { project: 'R-1' }), create(s, { project: 'R-1' })]) {
      s.recordSpend(builder, peer.id, { cost_usd: 1, note: 'metered' });
    }
    s.recordSpend(builder, t.id, { cost_usd: cost, note: 'metered' });
    expect(s.hygiene().some((f) => f.check === 'spend_anomaly' && f.ticket_id === t.id)).toBe(true);
    return t;
  }
  it('a live spend anomaly can be acknowledged, and the acknowledgement holds while the spend does', () => {
    const s = freshStore();
    const t = liveAnomaly(s);
    s.disposeHygieneFinding(reviewer, { check: 'spend_anomaly', ticket_id: t.id, reason: 'ratified scope; blocked on H-1572' });
    expect(s.hygiene().some((f) => f.check === 'spend_anomaly' && f.ticket_id === t.id)).toBe(false);
    s.recordSpend(builder, t.id, { cost_usd: 9, note: 'a little more' }); // $29 — under $30
    expect(s.hygiene().some((f) => f.check === 'spend_anomaly' && f.ticket_id === t.id)).toBe(false);
    expect(s.getTicket(t.id).status).toBe('open'); // bookkeeping, not motion
  });
  it('the finding returns once the ticket has cost half as much again, and can be acknowledged afresh', () => {
    const s = freshStore();
    const t = liveAnomaly(s);
    s.disposeHygieneFinding(reviewer, { check: 'spend_anomaly', ticket_id: t.id, reason: 'ratified scope' });
    s.recordSpend(builder, t.id, { cost_usd: 11, note: 'kept going' }); // $31 — past $30
    expect(s.hygiene().some((f) => f.check === 'spend_anomaly' && f.ticket_id === t.id)).toBe(true);
    s.disposeHygieneFinding(reviewer, { check: 'spend_anomaly', ticket_id: t.id, reason: 'still the same ratified scope, re-checked at $31' });
    expect(s.hygiene().some((f) => f.check === 'spend_anomaly' && f.ticket_id === t.id)).toBe(false);
  });
  it('re-acknowledging a spend anomaly the sweep is not reporting is refused, with the figure that would reopen it', () => {
    const s = freshStore();
    const t = liveAnomaly(s);
    s.disposeHygieneFinding(reviewer, { check: 'spend_anomaly', ticket_id: t.id, reason: 'ratified scope' });
    expect(() => s.disposeHygieneFinding(builder, { check: 'spend_anomaly', ticket_id: t.id, reason: 'saying it again' })).toThrow(
      /already acknowledged at \$20\.00.*returns above \$30\.00/s,
    );
  });
  it('disposal is bookkeeping, not motion: status and updated_at untouched', () => {
    const s = freshStore();
    const t = doneWithoutEvidence(s);
    const before = s.getTicket(t.id);
    s.disposeHygieneFinding(reviewer, { check: 'done_without_evidence', ticket_id: t.id, reason: 'accepted in meeting' });
    const after = s.getTicket(t.id);
    expect(after.status).toBe('done');
    expect(after.updated_at).toBe(before.updated_at);
  });
});

describe('THE INVARIANT: tickets are a materialized view of events', () => {
  it('rebuild() from events reproduces identical state after a full lifecycle', () => {
    const s = freshStore();
    const a = create(s, { title: 'Gala venue' });
    const b = create(s, { title: 'Deposit decision', deps: [{ to: a.id, type: 'discovered_from' as const }] });
    s.linkTickets(builder, a.id, b.id, 'blocks', 'add');
    triage(s, b.id);
    s.updateTicket(builder, { ticket_id: b.id, note: 'investigating', status: 'in_progress', tokens: 500 });
    s.returnToHuman(builder, b.id, {
      situation: 'Deposit needed by Friday.',
      question: 'Pay?',
      options: [
        { label: 'pay', consequence: '$2k sunk if cancelled' },
        { label: 'wait', consequence: 'lose the date' },
      ],
      recommendation: 'pay',
      why_not_act: 'This decision requires operator approval.',
    });
    s.answerTicket(orch, b.id, { answer: 'Pay.', chosen_option: 'pay', resolution: 'resume' });
    s.updateTicket(reviewer, { ticket_id: b.id, note: 'paid, receipt attached', status: 'in_progress' });
    s.updateTicket(reviewer, {
      ticket_id: b.id, note: 'confirmed', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' },
      // One roled item and one unstated one: `role` rides inside the evidence
      // JSON with no event-schema change, so the replay has to reproduce both
      // shapes — the field present and the field absent (R-42 §2.4).
      evidence: [{ kind: 'url', ref: 'https://example.com/receipt', role: 'result' }, { kind: 'file', ref: '/tmp/quote.pdf' }],
      confidence: 'spot_check', uncertainty_note: 'unclear if the deposit covers AV', blast_radius: 'records', cost_usd: 2000,
    });
    triage(s, a.id);
    s.updateTicket(builder, { ticket_id: a.id, note: 'venue booked, wrapping up', status: 'in_progress' });
    s.recordSpend(builder, b.id, { tokens: 12345, cost_usd: 1.25, note: 'metered post-close by the harness' });
    s.createTicket(builder, { title: 'Standing sweep', body: 'recurring', workstream: 'helmo-dev', type: 'ops', schedule: 'every 1h' });
    expect(s.materializeDue(new Date(Date.now() + 61 * 60_000)).length).toBe(1);
    s.setWorkstream(orch, { name: 'helmo-dev', budget_usd: 100 });
    s.setWorkstream(orch, { name: 'helmo-dev', budget_usd: 120 }); // partial update must replay identically
    s.disposeHygieneFinding(orch, { check: 'spend_anomaly', ticket_id: b.id, reason: 'whole-session metering; explained in the 08-06 meeting' });

    const before = s.dumpState();
    s.rebuild();
    const after = s.dumpState();
    expect(after).toEqual(before);
  });

  // H-2971: the lifecycle above links early and writes again afterwards, which
  // hides the gap. When a link is the LAST write a ticket sees, its row keeps
  // the link's stamp and the replay has to reproduce it — 38 of the 43
  // drifting rows across the two live stores were exactly this.
  it('rebuild() reproduces updated_at when a link is the last write (H-2971)', () => {
    // The whole suite runs inside a millisecond or two, which is the other
    // reason this went unseen: without a tick, the link's stamp and the write
    // before it are the same string and an unstamped replay looks correct.
    const tick = () => { const t = Date.now(); while (Date.now() === t) { /* spin one ms */ } };
    const s = freshStore();
    const a = create(s, { title: 'Gala venue' });
    const b = create(s, { title: 'Deposit decision' });
    s.updateTicket(builder, { ticket_id: a.id, note: 'some earlier write' });
    const beforeLink = s.getTicket(a.id).updated_at;
    tick();
    s.linkTickets(builder, a.id, b.id, 'blocks', 'add');
    expect(s.getTicket(a.id).updated_at).not.toBe(beforeLink);

    const linked = s.dumpState();
    s.rebuild();
    expect(s.dumpState()).toEqual(linked);

    // and again with the removal as the final write
    tick();
    s.linkTickets(builder, a.id, b.id, 'blocks', 'remove');
    expect(s.getTicket(a.id).updated_at).not.toBe(linked.tickets.find((t) => t.id === a.id)!.updated_at);
    const unlinked = s.dumpState();
    s.rebuild();
    expect(s.dumpState()).toEqual(unlinked);
  });
});

/** How long each holder below keeps the write lock after announcing it. The
 *  contending write blocks for the whole span, so this is dead time in the
 *  suite — but it is also the slack the test has to reach its write before the
 *  lock is released, and it must stay well under the store's 5s busy_timeout
 *  so the write waits rather than giving up. */
const HOLD_MS = 1200;

/** Resolves, with the moment it happened, when the holder subprocess announces
 *  it has the write lock.
 *
 *  Sleeping a fixed 150ms instead was the H-681 flake. Node's boot plus the
 *  native sqlite load is ~60ms on a quiet machine but unbounded under CI load,
 *  and a holder that lost that race left the contending write with no lock to
 *  contend for: it succeeded in 1ms and the assertion that it had blocked
 *  failed. The red said "the lock did not block" when what happened was that
 *  the test never tested the lock. Waiting for the holder's own word is not a
 *  longer sleep, it is a different kind of thing — it cannot go stale under
 *  load, because the signal is the event. */
function heldLock(holder: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    const giveUp = setTimeout(
      () => reject(new Error(`holder never took the lock within 10s; its stderr: ${err || '(silent)'}`)),
      10_000,
    );
    holder.stdout!.on('data', (d) => {
      out += d;
      if (out.includes('HELD')) {
        clearTimeout(giveUp);
        resolve(Date.now());
      }
    });
    holder.stderr!.on('data', (d) => {
      err += d;
    });
    // Fires on our own kill() too, but by then the promise has settled.
    holder.on('exit', (code) => {
      clearTimeout(giveUp);
      reject(new Error(`holder exited (${code}) before taking the lock; its stderr: ${err || '(silent)'}`));
    });
  });
}

const EVENT_INDEX_NAMES = [
  'idx_events_actor_name_ts', 'idx_events_spawned_due', 'idx_events_ticket', 'idx_events_ts',
  'idx_meetings_released', 'idx_meetings_started',
];

/** The event indexes as SQLite reports them, for one store file. */
function eventIndexes(dbPath: string): { names: string[]; plans: string[] } {
  const db = new Database(dbPath, { readonly: true });
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'events' AND sql IS NOT NULL ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  const plan = (sql: string, ...args: unknown[]) =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail).join('\n');
  const plans = [plan(SILENT_ASSIGNEE_SQL, '2026-01-01', '2026-01-01'), plan(LAST_DUE_SQL, 'H-1')];
  db.close();
  return { names, plans };
}

/** Every read of the events table in a plan goes through an index. The
 *  planner may prefer idx_events_ts for the MAX(ts) walk once statistics
 *  favour it, so the plan is held to "no table scan", not to one index name. */
function expectIndexed(plan: string): void {
  const reads = plan.split('\n').filter((l) => /\b(SCAN|SEARCH) (events|e)\b/.test(l));
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.filter((l) => !/USING (COVERING )?INDEX idx_events_/.test(l))).toEqual([]);
}

describe('event indexes under concurrent polling', () => {
  it('serves both event lookups from an index on a new store', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helmo-event-index-'));
    const dbPath = join(dir, 'helmo.db');
    new Store(dbPath).close();
    const { names, plans } = eventIndexes(dbPath);
    expect(names).toEqual(EVENT_INDEX_NAMES);
    expectIndexed(plans[0]);
    expect(plans[1]).toMatch(/SEARCH events USING INDEX idx_events_spawned_due/);
    rmSync(dir, { recursive: true, force: true });
  });

  it('migrates a store without them while eight pollers race', async () => {
    // A store built before the indexes, polled by a fleet that restarts at
    // once. Every poller opens the store (and so migrates) and then
    // materializes schedule instances under the write lock. All of them must
    // finish without SQLITE_BUSY, and the store must end with all the indexes.
    const dir = mkdtempSync(join(tmpdir(), 'helmo-event-index-race-'));
    const dbPath = join(dir, 'helmo.db');
    const s = new Store(dbPath);
    for (let i = 0; i < 8; i++) s.createTicket(builder, { title: `Sweep ${i}`, body: 'standing', workstream: 'helmo-dev', type: 'ops', schedule: 'every 1h' });
    for (let i = 0; i < 8; i++) {
      const t = create(s, { title: `Reserved ${i}` });
      s.updateTicket(orch, { ticket_id: t.id, note: 'routed', handoff_to: `seat-${i}` });
    }
    s.close();
    const raw = new Database(dbPath);
    for (const index of ['idx_events_actor_name_ts', 'idx_events_spawned_due', 'idx_meetings_released', 'idx_meetings_started']) {
      raw.exec(`DROP INDEX IF EXISTS ${index}`);
    }
    const old = new Date(Date.now() - 3 * 3600_000).toISOString();
    raw.prepare("UPDATE tickets SET created_at = ? WHERE schedule IS NOT NULL").run(old); // every template is due
    const add = raw.prepare('INSERT INTO events (ts, ticket_id, event_type, actor, payload) VALUES (?, ?, ?, ?, ?)');
    raw.transaction(() => {
      for (let i = 0; i < 5000; i++) add.run(old, 'H-1', 'updated', JSON.stringify({ name: `agent-${i % 40}`, kind: 'agent' }), JSON.stringify({ note: 'x'.repeat(200) }));
    })();
    raw.close();

    const cwd = new URL('..', import.meta.url).pathname;
    const polls = await Promise.all(Array.from({ length: 8 }, (_, i) => new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [...CLI_ENTRY, 'wake-check', '--workstream', 'helmo-dev', '--assignee', `seat-${i}`, '--since-seq', '0'], {
        cwd, env: { ...process.env, HELMO_DB: dbPath },
      });
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('close', (code) => resolve({ code, stderr }));
    })));

    expect(polls.filter((p) => p.code !== 0 || /locked|BUSY/i.test(p.stderr))).toEqual([]);
    const { names, plans } = eventIndexes(dbPath);
    expect(names).toEqual(EVENT_INDEX_NAMES);
    expectIndexed(plans[0]);
    expect(plans[1]).toMatch(/INDEX idx_events_spawned_due/);
    const after = new Store(dbPath);
    expect(after.listTickets({ workstream: 'helmo-dev', limit: 100 }).filter((t) => t.title.startsWith('Sweep') && t.schedule === null)).toHaveLength(8);
    after.close();
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);
});

describe('write contention', () => {
  it('waits for a racing revocation and denies the claim in the same transaction', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'helmo-admission-race-'));
    const dbPath = join(dir, 'helmo.db');
    const s = new Store(dbPath, undefined, reviewer);
    s.addWorkflowDefinition({ workflow_id: 'release', revision: 'v1', stages: [{ id: 'build' }] });
    s.addWorkflowRun({ id: 'run-race', workflow_id: 'release', definition_revision: 'v1' });
    s.addWorkflowAttempt({ id: 'attempt-race', run_id: 'run-race', stage_id: 'build', ordinal: 1 });
    s.addWorkflowManifest({ id: 'manifest-race', attempt_id: 'attempt-race', kind: 'input', subjects: ['repo@0123456789012345678901234567890123456789'], creators: [{ name: builder.name, kind: builder.kind }] });
    s.addWorkflowRequirement({ id: 'race-check', workflow_id: 'release', definition_revision: 'v1', scope: 'technical', subject_manifest_id: 'manifest-race', allowed_verdicts: ['pass'], authorities: [{ name: reviewer.name, kind: reviewer.kind }], independence: 'different_from_manifest_creators' });
    s.recordWorkflowDecision({ id: 'pass-race', requirement_id: 'race-check', manifest_id: 'manifest-race', verdict: 'pass', source: 'review:pass' });
    const t = create(s, { workflow_attempt_id: 'attempt-race' });
    triage(s, t.id);

    const holder = spawn(process.execPath, ['-e',
      `const D=require('better-sqlite3');const db=new D(process.argv[1]);db.pragma('journal_mode = WAL');db.prepare('BEGIN IMMEDIATE').run();` +
      `const d={id:'revoke-race',requirement_id:'race-check',manifest_id:'manifest-race',verdict:'revocation',source:'review:race',actor:${JSON.stringify(reviewer)},revokes_decision_id:'pass-race'};` +
      `db.prepare('INSERT INTO workflow_decisions (id,requirement_id,manifest_id,decision,created_at) VALUES (?,?,?,?,?)').run(d.id,d.requirement_id,d.manifest_id,JSON.stringify(d),new Date().toISOString());` +
      `console.log('HELD');setTimeout(()=>{db.prepare('COMMIT').run();db.close();},${HOLD_MS});`, dbPath,
    ], { cwd: new URL('..', import.meta.url).pathname });
    const heldAt = await heldLock(holder);
    const started = Date.now();
    expect(() => s.launchAdmission('helmo-dev', builder.name, 'rev:builder-loop:1')).toThrow(/"stale":\["requirement:race-check"\]/);
    expect(started - heldAt).toBeLessThan(HOLD_MS);
    expect(s.getTicket(t.id).status).toBe('open');
    holder.kill();
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('skip-if-open holds against a twin being committed by another process (H-169)', async () => {
    // The H-169 shape: another process has already spawned this slot's instance
    // but not yet committed when we run our check. The check must wait for the
    // lock (one IMMEDIATE transaction with the insert), then see the open twin.
    const dir = mkdtempSync(join(tmpdir(), 'helmo-twins-'));
    const dbPath = join(dir, 'helmo.db');
    const s = new Store(dbPath);
    const t = s.createTicket(builder, { title: 'Sweep', body: 'standing', workstream: 'helmo-dev', type: 'ops', schedule: 'every 1d' });
    const holder = spawn(process.execPath, [
      '-e',
      `const D=require('better-sqlite3');const db=new D(process.argv[1]);db.pragma('journal_mode = WAL');` +
        `db.prepare('BEGIN IMMEDIATE').run();` +
        `db.prepare("INSERT INTO tickets (id,title,workstream,type,created_at,updated_at) VALUES ('H-99','Sweep — twin','helmo-dev','ops','2026-01-01','2026-01-01')").run();` +
        `db.prepare("INSERT INTO deps (from_id,to_id,type) VALUES ('H-99',?,'parent')").run(process.argv[2]);` +
        `db.prepare("INSERT INTO events (ts, ticket_id, event_type, actor, payload) VALUES ('2026-01-01','H-99','created','{\\"name\\":\\"helmo-scheduler\\",\\"kind\\":\\"orchestrator\\"}',?)").run(JSON.stringify({spawned_from:process.argv[2],due:process.argv[3]}));` +
        `console.log('HELD');` + // inserted, not committed — the state this test needs
        `setTimeout(()=>{db.prepare('COMMIT').run();db.close();},${HOLD_MS});`,
      dbPath, t.id, new Date(new Date(t.created_at).getTime() + 24 * 3600_000).toISOString(),
    ], { cwd: new URL('..', import.meta.url).pathname });
    const heldAt = await heldLock(holder);

    const startedAt = Date.now();
    const spawned = s.materializeDue(new Date(Date.now() + 25 * 60 * 60_000));
    // If we arrived after the holder let go, the twin was already committed and
    // this proved nothing about waiting. Say so, rather than blaming the store.
    expect(startedAt - heldAt).toBeLessThan(HOLD_MS);
    expect(spawned).toEqual([]); // waited, then saw the twin
    holder.kill();
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  it('waits out a lock another process holds instead of failing instantly', async () => {
    // The contending writer has to be a real second process: better-sqlite3 is
    // synchronous, so an in-process holder could never commit while we blocked
    // waiting for it. Regression guard for H-134, where a loop died outright
    // because a busy store threw instead of waiting.
    const dir = mkdtempSync(join(tmpdir(), 'helmo-contention-'));
    const dbPath = join(dir, 'helmo.db');
    const s = new Store(dbPath); // migrate first, so we time a write and not the open

    const holder = spawn(process.execPath, [
      '-e',
      `const D=require('better-sqlite3');const db=new D(process.argv[1]);` +
        `db.pragma('journal_mode = WAL');db.prepare('BEGIN IMMEDIATE').run();` +
        `console.log('HELD');` +
        `setTimeout(()=>{db.prepare('COMMIT').run();db.close();},${HOLD_MS});`,
      dbPath,
    ], { cwd: new URL('..', import.meta.url).pathname });
    const heldAt = await heldLock(holder);

    const started = Date.now();
    const t = create(s);
    const waited = Date.now() - started;

    // Same guard as the twin test: a write that began after the lock was
    // released never contended, and its speed is not evidence about the store.
    expect(started - heldAt).toBeLessThan(HOLD_MS);
    expect(t.id).toMatch(/^H-\d+$/);
    expect(waited).toBeGreaterThan(100); // it really did block on the lock
    holder.kill();
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('the roadmap seam (H-172): the project tag', () => {
  it('tickets carry an optional project tag, filterable, clearable with empty string', () => {
    const s = freshStore();
    const tagged = create(s, { project: 'R-4' });
    const plain = create(s);
    expect(s.getTicket(tagged.id).project).toBe('R-4');
    expect(s.getTicket(plain.id).project).toBeNull();

    const hits = s.listTickets({ project: 'R-4' });
    expect(hits.map((t) => t.id)).toEqual([tagged.id]);

    s.updateTicket(reviewer, { ticket_id: plain.id, note: 'this is roadmap work', project: 'R-4' });
    expect(s.listTickets({ project: 'R-4' })).toHaveLength(2);

    s.updateTicket(reviewer, { ticket_id: tagged.id, note: 'mistagged', project: '' });
    expect(s.getTicket(tagged.id).project).toBeNull();
  });

  it('the standing notice is retired: no writer remains (H-1126)', () => {
    const s = freshStore();
    expect((s as unknown as Record<string, unknown>)['setNotice']).toBeUndefined();
  });

  it('a store whose log holds historical notice_set events still rebuilds', () => {
    // The writer is gone; the record is not. Reaching past the public surface
    // on purpose — this is the shape of a store written before H-1126.
    const s = freshStore();
    const t = create(s, { project: 'R-1' });
    s.updateTicket(reviewer, { ticket_id: t.id, note: 'retag', project: 'R-2' });
    (s as unknown as { db: { prepare(q: string): { run(...a: unknown[]): void } } }).db
      .prepare("INSERT INTO events (ts, ticket_id, event_type, actor, payload) VALUES (?, 'notice', 'notice_set', ?, ?)")
      .run('2026-08-24T00:00:00.000Z', JSON.stringify(orch), JSON.stringify({ text: 'ship R-2', provenance: 'operator, meeting' }));
    s.rebuild();
    expect(s.getNotice()?.text).toBe('ship R-2');
    expect(s.getTicket(t.id).project).toBe('R-2');
  });
});

describe('id collision recovery (H-448)', () => {
  // Reaching past the public surface on purpose: these tests reproduce a store
  // that was corrupted from OUTSIDE Helmo — a row written straight into the
  // table — which is exactly what no public method can produce.
  const raw = (s: Store) => (s as unknown as { db: { prepare(q: string): { run(...a: unknown[]): void } } }).db;

  it('recovers when the counter has fallen behind the table, instead of wedging forever', () => {
    const s = freshStore();
    const first = create(s);
    expect(first.id).toBe('H-1');

    // The 2026-08-27 shape: a row Helmo never minted, and a counter pointing
    // straight at it. Before this fix every subsequent write collided, the
    // transaction rolled the counter back, and the same id was minted forever
    // — taking every queue read in the estate down with it.
    raw(s).prepare("INSERT INTO tickets (id, title, body, workstream, type, status, priority, labels, evidence, blast_radius, created_at, updated_at, tokens_total, cost_usd_total) VALUES ('H-2','orphan','','w','ops','cancelled',2,'[]','[]','none','1787863040.0','1787863040.0',0,0)").run();
    raw(s).prepare("UPDATE meta SET value = '2' WHERE key = 'next_id'").run();

    const next = create(s);
    expect(next.id).toBe('H-3'); // advanced past the orphan in one step
    expect(create(s).id).toBe('H-4'); // and keeps going
  });

  it('never hands back an id that is already taken, however far the counter has drifted', () => {
    const s = freshStore();
    for (let i = 0; i < 3; i++) create(s);
    raw(s).prepare("UPDATE meta SET value = '1' WHERE key = 'next_id'").run();
    expect(create(s).id).toBe('H-4');
  });

  it('reports the orphan row rather than quietly routing around it', () => {
    const s = freshStore();
    create(s);
    raw(s).prepare("INSERT INTO tickets (id, title, body, workstream, type, status, priority, labels, evidence, blast_radius, created_at, updated_at, tokens_total, cost_usd_total) VALUES ('H-9','orphan','','w','ops','cancelled',2,'[]','[]','none','1787863040.0','1787863040.0',0,0)").run();
    const finding = s.hygiene().find((f) => f.check === 'orphan_ticket');
    expect(finding?.ticket_id).toBe('H-9');
    expect(finding?.detail).toContain('wrote to the table directly');
  });

  it('reports a partial orphan — a foreign row that later actors touched through the front door (H-463)', () => {
    // A malformed row can have update events even though it has no creation event.
    const s = freshStore();
    const real = create(s);
    raw(s).prepare("INSERT INTO tickets (id, title, body, workstream, type, status, priority, labels, evidence, blast_radius, created_at, updated_at, tokens_total, cost_usd_total) VALUES ('999999','orphan','','w','ops','open',2,'[]','[]','none','1787863032.0','1787863032.0',0,0)").run();
    s.updateTicket(builder, { ticket_id: '999999', note: 'touched through the front door', status: 'cancelled' });
    const orphans = s.hygiene().filter((f) => f.check === 'orphan_ticket');
    expect(orphans.map((f) => f.ticket_id)).toEqual(['999999']);
    expect(orphans[0]?.detail).toContain('no created event');
    expect(s.hygiene().some((f) => f.check === 'orphan_ticket' && f.ticket_id === real.id)).toBe(false);
  });

  it('purges an orphan row and returns what it removed', () => {
    const s = freshStore();
    create(s);
    raw(s).prepare("INSERT INTO tickets (id, title, body, workstream, type, status, priority, labels, evidence, blast_radius, created_at, updated_at, tokens_total, cost_usd_total) VALUES ('H-9','orphan','','w','ops','cancelled',2,'[]','[]','none','1787863040.0','1787863040.0',0,0)").run();
    const removed = s.purgeOrphan('H-9');
    expect(removed['id']).toBe('H-9');
    expect(removed['created_at']).toBe('1787863040.0'); // printed so it can be put back
    expect(s.hygiene().some((f) => f.check === 'orphan_ticket')).toBe(false);
  });

  it('REFUSES to purge a real ticket — history is never deleted here', () => {
    const s = freshStore();
    const t = create(s);
    expect(() => s.purgeOrphan(t.id)).toThrow(/event\(s\)/);
    expect(() => s.purgeOrphan(t.id)).toThrow(/Cancel it instead/);
  });

  it('refuses an id that does not exist', () => {
    expect(() => freshStore().purgeOrphan('H-999')).toThrow(/does not exist/);
  });

  it('finds no orphans in a store Helmo built itself', () => {
    const s = freshStore();
    create(s);
    create(s);
    expect(s.hygiene().some((f) => f.check === 'orphan_ticket')).toBe(false);
  });
});

describe('human sitting gate (H-1028)', () => {
  it('keeps marked open work out of ready queues and reports it once', () => {
    const s = freshStore();
    const t = create(s, { needs_human: 'Two clicks in the vendor dashboard to enable the rule.', assignee: 'builder-loop' });
    triage(s, t.id);
    expect(s.getTicket(t.id).status).toBe('open');
    expect(s.listTickets({ ready: true, caller: 'builder-loop' }).map((x) => x.id)).not.toContain(t.id);
    expect(s.withHumanPending('builder-loop')).toEqual([t.id]);
    expect(s.selfFiledPending('builder-loop')).not.toContain(t.id);
    expect(s.gatedPending('builder-loop').map((x) => x.id)).not.toContain(t.id);
  });

  it('can be cleared and survives event-log replay', () => {
    const s = freshStore();
    const t = create(s, { needs_human: 'Five minutes at the console to accept the terms.' });
    s.updateTicket(orch, { ticket_id: t.id, note: 'the sitting happened', needs_human: false });
    s.rebuild();
    expect(s.getTicket(t.id).needs_human).toBe(false);
    expect(s.listTickets({ ready: true }).map((x) => x.id)).toContain(t.id);
  });

  // H-1761: a marker with nothing to say drew a dashboard row that read like
  // backlog, and five sittings sat unnoticed. The line is the marker.
  it('refuses a marker that does not say what the sitting needs', () => {
    const s = freshStore();
    expect(() => create(s, { needs_human: true as unknown as string })).toThrow(/takes the one line the sitting needs/);
    expect(() => create(s, { needs_human: 'ask Operator' })).toThrow(/does not say what the sitting needs/);
    const t = create(s);
    expect(() => s.updateTicket(orch, { ticket_id: t.id, note: 'marking it', needs_human: true as unknown as string })).toThrow(
      /takes the one line the sitting needs/,
    );
    expect(s.getTicket(t.id).needs_human).toBe(false);
    expect(s.getTicket(t.id).sitting).toBeNull();
  });

  it('carries the line through replay and drops it when the marker clears', () => {
    const s = freshStore();
    const line = 'Two clicks in the Cloudflare dashboard: add an Email Routing rule.';
    const t = create(s, { needs_human: line });
    s.rebuild();
    expect(s.getTicket(t.id).sitting).toBe(line);

    const moved = 'Ten minutes at the WorkOS console to turn password sign-in off.';
    s.updateTicket(orch, { ticket_id: t.id, note: 'the sitting changed shape', needs_human: moved });
    s.rebuild();
    expect(s.getTicket(t.id).sitting).toBe(moved);

    s.updateTicket(orch, { ticket_id: t.id, note: 'the sitting happened', needs_human: false });
    s.rebuild();
    expect(s.getTicket(t.id).needs_human).toBe(false);
    expect(s.getTicket(t.id).sitting).toBeNull();
  });

  it('keeps capacity-held sittings out of the human queue until released', () => {
    const s = freshStore();
    const t = create(s, { needs_human: 'Half an hour with Operator to agree the shape.', assignee: 'builder-loop' });
    triage(s, t.id);
    const hold = { reason: 'Another workstream is active.', provenance: 'Sample planning review', reconsider_when: 'Operator resumes this stream.' };
    legacyHoldUpdate(s, orch, { ticket_id: t.id, note: 'parking the sitting with the rest of the stream', capacity_hold: hold });

    expect(s.getTicket(t.id).needs_human).toBe(true);
    expect(s.withHumanPending('builder-loop')).not.toContain(t.id);

    legacyHoldUpdate(s, orch, { ticket_id: t.id, note: 'opening a bounded working window', capacity_hold: { ...hold, release: { batch_id: 'resume-one', until: '2099-01-01T00:00:00Z', stop_conditions: 'Stop after this ticket.', shared_reserve: 'Keep the rest of the stream parked.' } } });
    expect(s.withHumanPending('builder-loop')).toEqual([t.id]);
  });
});

describe('date gate (H-732)', () => {
  const future = new Date(Date.now() + 7 * 86_400_000).toISOString();
  const past = new Date(Date.now() - 86_400_000).toISOString();

  it('withholds a ticket from the ready queue until its date, then offers it', () => {
    const s = freshStore();
    const t = create(s, { not_before: future });
    triage(s, t.id);
    expect(s.listTickets({ ready: true }).map((x) => x.id)).not.toContain(t.id);
    // Moving the gate into the past is the only difference — nothing else changes.
    s.updateTicket(orch, { ticket_id: t.id, note: 'the week of data is in', not_before: past });
    expect(s.listTickets({ ready: true }).map((x) => x.id)).toContain(t.id);
  });

  it('a gated ticket stays visible everywhere else — withheld, not hidden', () => {
    const s = freshStore();
    const t = create(s, { not_before: future, assignee: 'builder-loop' });
    expect(s.listTickets({}).map((x) => x.id)).toContain(t.id);
    expect(s.listTickets({ assignee: 'builder-loop' }).map((x) => x.id)).toContain(t.id);
    expect(s.getTicket(t.id).not_before).toBe(future);
  });

  it('reports the gate with its release date instead of costing a ticket read', () => {
    const s = freshStore();
    const t = create(s, { not_before: future });
    triage(s, t.id);
    expect(s.gatedPending('reviewer-loop')).toEqual([{ id: t.id, not_before: future }]);
    expect(s.readyCount(undefined, 'reviewer-loop')).toBe(0);
  });

  it('names one reason per withheld ticket: a gated self-filing is not also awaiting triage', () => {
    const s = freshStore();
    const t = create(s, { not_before: future }); // filed by builder, untouched by anyone else
    expect(s.selfFiledPending('builder-loop')).not.toContain(t.id);
    expect(s.gatedPending('builder-loop').map((g) => g.id)).toContain(t.id);
  });

  it('does not block the claim — a human or an agent with cause can still work it early', () => {
    const s = freshStore();
    const t = create(s, { not_before: future });
    triage(s, t.id);
    expect(s.updateTicket(reviewer, { ticket_id: t.id, note: 'starting early, deliberately' , status: 'in_progress' }).ticket.status).toBe('in_progress');
  });

  it('reads a bare date as 00:00 UTC that day, and rejects what is not a date', () => {
    const s = freshStore();
    expect(create(s, { not_before: '2099-09-10' }).not_before).toBe('2099-09-10T00:00:00.000Z');
    expect(() => create(s, { not_before: 'next tuesday' })).toThrow(/not a date/);
    // Unpadded, the host parser would read this as LOCAL midnight, not UTC.
    expect(() => create(s, { not_before: '2099-9-10' })).toThrow(/not a date/);
    const t = create(s, { not_before: future });
    expect(() => s.updateTicket(orch, { ticket_id: t.id, note: 'oops', not_before: 'every 14d' })).toThrow(/not a date/);
  });

  it("'' opens the gate now, and the change is on the record", () => {
    const s = freshStore();
    const t = create(s, { not_before: future });
    const { ticket } = s.updateTicket(orch, { ticket_id: t.id, note: 'gate lifted — the data landed early', not_before: '' });
    expect(ticket.not_before).toBeNull();
    expect(s.listTickets({ ready: true }).map((x) => x.id)).toContain(t.id);
    const diffs = s.getEvents(t.id).at(-1)!.payload['diffs'] as Record<string, { from: unknown; to: unknown }>;
    expect(diffs['not_before']).toEqual({ from: future, to: null });
  });

  it('survives replay from the event log', () => {
    const s = freshStore();
    const t = create(s, { not_before: future });
    s.updateTicket(orch, { ticket_id: t.id, note: 'slipping a day', not_before: '2099-01-02' });
    s.rebuild();
    expect(s.getTicket(t.id).not_before).toBe('2099-01-02T00:00:00.000Z');
  });
});

describe('date gate migration (H-732)', () => {
  it('a store written before the column gains it on open, ungated', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helmo-migrate-'));
    const path = join(dir, 'helmo.db');
    try {
      const before = new Store(path);
      const t = create(before);
      // Drop the column back off to reproduce a store written by older code.
      (before as unknown as { db: { exec(sql: string): void } }).db.exec('ALTER TABLE tickets DROP COLUMN not_before');
      before.close();

      const after = new Store(path);
      expect(after.getTicket(t.id).not_before).toBeNull();
      expect(after.listTickets({ ready: true }).map((x) => x.id)).toContain(t.id);
      after.updateTicket(orch, { ticket_id: t.id, note: 'gating it now', not_before: '2099-01-01' });
      expect(after.listTickets({ ready: true }).map((x) => x.id)).not.toContain(t.id);
      after.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('human sitting gate migration (H-1028)', () => {
  it('adds the column to an older store with tickets unmarked', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helmo-human-migrate-'));
    const path = join(dir, 'helmo.db');
    try {
      const before = new Store(path);
      const t = create(before);
      (before as unknown as { db: { exec(sql: string): void } }).db.exec('ALTER TABLE tickets DROP COLUMN needs_human');
      before.close();

      const after = new Store(path);
      expect(after.getTicket(t.id).needs_human).toBe(false);
      after.updateTicket(orch, { ticket_id: t.id, note: 'Operator needs to be present', needs_human: 'Operator has to be at the keyboard for this one.' });
      expect(after.withHumanPending('reviewer-loop')).toEqual([t.id]);
      after.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('answered sitting migration (H-392)', () => {
  const q = { situation: 'Two retention windows fit the stated need.', question: 'Which window?', recommendation: 'Keep thirty days.', why_not_act: 'This decision requires operator approval.' };
  it('clears a sitting an older answer left behind, and only that one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helmo-sitting-migrate-'));
    const path = join(dir, 'helmo.db');
    try {
      const before = new Store(path);
      const stale = create(before, { needs_human: 'Ten minutes with the operator to decide the retention window.', sitting_with: builder.name });
      before.returnToHuman(builder, stale.id, q);
      before.answerTicket(orch, stale.id, { answer: 'Keep thirty days.', resolution: 'resume' });
      const later = create(before);
      before.returnToHuman(builder, later.id, q);
      before.answerTicket(orch, later.id, { answer: 'Proceed.', resolution: 'resume' });
      before.updateTicket(orch, { ticket_id: later.id, note: 'a new sitting', needs_human: 'Twenty minutes choosing between the two drafts.' });
      // Reproduce what a release without the transition wrote: the sitting
      // survives the answer and the event carries no clear_sitting bit.
      const db = (before as unknown as { db: Database.Database }).db;
      db.prepare("UPDATE tickets SET needs_human = 1, sitting = 'Ten minutes with the operator to decide the retention window.', sitting_with = ? WHERE id = ?").run(builder.name, stale.id);
      db.prepare("UPDATE events SET payload = json_remove(payload, '$.clear_sitting') WHERE event_type = 'answered'").run();
      before.close();

      const after = new Store(path);
      expect(after.getTicket(stale.id)).toMatchObject({ status: 'open', needs_human: false, sitting: null, sitting_with: null });
      expect(after.getTicket(later.id)).toMatchObject({ needs_human: true, sitting: 'Twenty minutes choosing between the two drafts.' });
      const migrated = after.dumpState();
      after.rebuild();
      expect(after.dumpState()).toEqual(migrated);
      after.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // H-2971: the migration cleared only `status = 'open'` rows, so a ticket
  // answered and then closed kept a needs_human = 1 the log clears. Four live
  // personal tickets were in exactly this state.
  it('clears the stale marker on a ticket that was answered and then closed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helmo-sitting-migrate-closed-'));
    const path = join(dir, 'helmo.db');
    try {
      const before = new Store(path);
      const t = create(before, { needs_human: 'Ten minutes with the operator to decide the retention window.' });
      before.returnToHuman(builder, t.id, q);
      before.answerTicket(orch, t.id, { answer: 'Keep thirty days.', resolution: 'resume' });
      before.updateTicket(builder, { ticket_id: t.id, note: 'done', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'file', ref: '/tmp/x' }] });
      const db = (before as unknown as { db: Database.Database }).db;
      db.prepare('UPDATE tickets SET needs_human = 1 WHERE id = ?').run(t.id);
      db.prepare("UPDATE events SET payload = json_remove(payload, '$.clear_sitting') WHERE event_type = 'answered'").run();
      before.close();

      const after = new Store(path);
      expect(after.getTicket(t.id)).toMatchObject({ status: 'done', needs_human: false });
      const migrated = after.dumpState();
      after.rebuild();
      expect(after.dumpState()).toEqual(migrated);
      after.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // H-2971: one shared recency guard keyed on needs_human events let the
  // migration null a sitting that a LATER event had established — a separate
  // capacity change. The guards are per-field now, so this sitting has to survive.
  it('keeps a sitting established after the answer, even while clearing needs_human', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helmo-sitting-migrate-later-'));
    const path = join(dir, 'helmo.db');
    try {
      const before = new Store(path);
      const t = create(before, { needs_human: 'Ten minutes on the retention window.', sitting_with: builder.name });
      before.returnToHuman(builder, t.id, q);
      before.answerTicket(orch, t.id, { answer: 'Keep thirty days.', resolution: 'resume' });
      const db = (before as unknown as { db: Database.Database }).db;
      // What the pre-H-392 release left behind: the answer did not clear it.
      db.prepare("UPDATE tickets SET needs_human = 1, sitting = 'Ten minutes on the retention window.', sitting_with = ? WHERE id = ?").run(builder.name, t.id);
      db.prepare("UPDATE events SET payload = json_remove(payload, '$.clear_sitting') WHERE event_type = 'answered'").run();
      // needs_human is already set, so this moves the SITTING only — the shape
      // that the single needs_human-keyed guard could not see.
      before.updateTicket(orch, { ticket_id: t.id, note: 'the sitting moved on', needs_human: 'Twenty minutes choosing between the two drafts.' });
      expect(before.getEvents(t.id).at(-1)!.payload['diffs']).toMatchObject({ sitting: { to: 'Twenty minutes choosing between the two drafts.' } });
      expect(before.getEvents(t.id).at(-1)!.payload['diffs']).not.toHaveProperty('needs_human');
      before.close();

      const after = new Store(path);
      expect(after.getTicket(t.id).sitting).toBe('Twenty minutes choosing between the two drafts.');
      const migrated = after.dumpState();
      after.rebuild();
      expect(after.dumpState()).toEqual(migrated);
      after.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('workstream seats (H-1026)', () => {
  const park = {
    reason: 'The sample project is paused while higher-priority work is active.',
    provenance: "Sample planning decision",
    reconsider_when: 'Release when the sample project resumes.',
  };
  const pools = (s: Store) => s.hygiene().filter((f) => f.check === 'unseated_pool');
  it('an unassigned filing in a seated workstream is reserved to the seat at creation', () => {
    const s = freshStore();
    expect(() => s.setWorkstream(attended, { name: 'rev-dev', seat: 'builder-loop' })).toThrow(/operator steering/);
    // And a loop cannot route the stream to itself at all (H-3933).
    expect(() => s.setWorkstream(builder, { name: 'rev-dev', seat: 'builder-loop' })).toThrow(/cannot steer a workstream/);
    expect(s.setWorkstream(orch, { name: 'rev-dev', seat: 'builder-loop' }).seat).toBe('builder-loop');
    const t = create(s, { workstream: 'rev-dev' }); // filed by builder-loop
    expect(t.assignee).toBe('builder-loop');
    // Routing does not bypass self-triage: the filer's own ticket waits for a touch...
    expect(s.listTickets({ ready: true, workstream: 'estate-ui', caller: 'builder-loop' }).map((x) => x.id)).toEqual([]);
    triage(s, t.id);
    // ...then it is ready for the seat from a loop bound to ANY workstream (H-661 routing).
    expect(s.listTickets({ ready: true, workstream: 'estate-ui', caller: 'builder-loop' }).map((x) => x.id)).toEqual([t.id]);
    // An explicit assignee wins over the seat.
    expect(create(s, { workstream: 'rev-dev', assignee: 'reviewer-loop' }).assignee).toBe('reviewer-loop');
  });
  it('recurring instances take the seat unless the template names another assignee', () => {
    const s = freshStore();
    s.setWorkstream(orch, { name: 'ops', seat: 'reviewer-loop' });
    const t = create(s, { workstream: 'ops', type: 'ops', schedule: 'every 30m' });
    expect(t.assignee).toBeNull();
    const due = new Date(Date.now() + 31 * 60_000);
    const [inst] = s.materializeDue(due);
    expect(s.getTicket(inst!).assignee).toBe('reviewer-loop');
    expect(s.listTickets({ ready: true, workstream: 'elsewhere', caller: 'reviewer-loop' }).map((x) => x.id)).toEqual([inst]);
    s.rebuild();
    expect(s.getTicket(inst!).assignee).toBe('reviewer-loop');
    expect(s.materializeDue(due)).toEqual([]);

    const routed = create(s, { workstream: 'ops', type: 'ops', schedule: 'every 30m', assignee: 'builder-loop' });
    const [routedInst] = s.materializeDue(new Date(Date.now() + 31 * 60_000));
    expect(s.getTicket(routedInst!).assignee).toBe('builder-loop');
  });
  it('assignment clears return seated work to its owner, not to every caller', () => {
    const s = freshStore();
    s.setWorkstream(orch, { name: 'rev-dev', seat: 'builder-loop' });
    const t = create(s, { workstream: 'rev-dev', assignee: 'reviewer-loop' });
    const { ticket } = s.updateTicket(reviewer, { ticket_id: t.id, note: 'review complete; return this to its stream', handoff_to: '' });
    expect(ticket.assignee).toBe('builder-loop');
    expect(s.listTickets({ ready: true, workstream: 'rev-dev', caller: 'reviewer-loop' })).toEqual([]);
    expect(s.getEvents(t.id).at(-1)!.payload['diffs']).toMatchObject({ assignee: { from: 'reviewer-loop', to: 'builder-loop' } });
    s.rebuild();
    expect(s.getTicket(t.id).assignee).toBe('builder-loop');
  });
  it('a resumed human question returns to the stream seat and replays exactly', () => {
    const s = freshStore();
    s.setWorkstream(orch, { name: 'rev-dev', seat: 'builder-loop' });
    const t = create(s, { workstream: 'rev-dev', assignee: 'reviewer-loop' });
    s.returnToHuman(reviewer, t.id, {
      situation: 'The implementation choice needs operator direction.',
      question: 'Proceed with the narrow change?',
      recommendation: 'yes — it preserves the existing contract',
      why_not_act: 'This decision requires operator approval.',
    });
    expect(s.answerTicket(orch, t.id, { answer: 'Yes, keep it narrow.', resolution: 'resume' }).assignee).toBe('builder-loop');
    expect(s.getEvents(t.id).at(-1)!.payload['assignee']).toBe('builder-loop');
    s.rebuild();
    expect(s.getTicket(t.id)).toMatchObject({ status: 'open', assignee: 'builder-loop' });
  });
  it('moving unassigned work into a seated stream reserves it there', () => {
    const s = freshStore();
    s.setWorkstream(orch, { name: 'rev-dev', seat: 'builder-loop' });
    const t = create(s, { workstream: 'elsewhere' });
    expect(t.assignee).toBeNull();
    expect(s.updateTicket(orch, { ticket_id: t.id, note: 'corrected the stream', workstream: 'rev-dev' }).ticket.assignee).toBe('builder-loop');
    s.rebuild();
    expect(s.getTicket(t.id)).toMatchObject({ workstream: 'rev-dev', assignee: 'builder-loop' });
  });
  it("seat '' clears; the budget survives a seat write; replay reproduces it", () => {
    const s = freshStore();
    s.setWorkstream(orch, { name: 'rev-dev', budget_usd: 5 });
    s.setWorkstream(orch, { name: 'rev-dev', seat: 'builder-loop' });
    expect(s.getWorkstreamInfo('rev-dev')).toMatchObject({ budget_usd: 5, seat: 'builder-loop' });
    s.setWorkstream(orch, { name: 'rev-dev', seat: '' });
    expect(s.getWorkstreamInfo('rev-dev')).toMatchObject({ budget_usd: 5, seat: null });
    s.setWorkstream(orch, { name: 'rev-dev', seat: 'builder-loop' });
    s.rebuild();
    expect(s.getWorkstreamInfo('rev-dev').seat).toBe('builder-loop');
  });
  it('hygiene reports an unseated pool once per workstream, and a seat clears it', () => {
    const s = freshStore();
    create(s, { workstream: 'rev-dev' });
    create(s, { workstream: 'rev-dev' });
    create(s, { workstream: 'rev-dev', assignee: 'reviewer-loop' }); // reserved: not pool
    create(s, { workstream: 'rev-dev', type: 'ops', schedule: 'every 30m' }); // standing: not pool
    expect(pools(s)).toEqual([expect.objectContaining({ workstream: 'rev-dev', detail: expect.stringMatching(/^2 unassigned open tickets/) })]);
    s.setWorkstream(orch, { name: 'rev-dev', seat: 'builder-loop' });
    expect(pools(s)).toEqual([]);
  });

  // H-2556: a seat cannot make held work run, so asking for one is a decision
  // the human has already made arriving as a fresh demand — the sample project was parked
  // on 2026-09-23 and was asked a week later to seat 'voice' for its only
  // ticket. A stream is only unseated-and-stranded for work a loop could start.
  it('counts only work a seat could run: a held or date-gated pool is not stranded', () => {
    const s = freshStore();
    const held = create(s, { workstream: 'voice' });
    legacyHoldUpdate(s, orch, { ticket_id: held.id, note: 'pausing the dependent sample ticket', capacity_hold: park });
    create(s, { workstream: 'canon', not_before: new Date(Date.now() + 86_400_000).toISOString() });
    expect(pools(s)).toEqual([]);

    // Same unseated stream, one ticket nothing is withholding: the seat is
    // genuinely missing now, and the count names only that ticket.
    create(s, { workstream: 'voice' });
    expect(pools(s)).toEqual([expect.objectContaining({ workstream: 'voice', detail: expect.stringMatching(/^1 unassigned open ticket in 'voice'/) })]);
  });

  it('a live bounded release makes the held pool stranded again; expiry withdraws it', () => {
    const s = freshStore();
    const t = create(s, { workstream: 'voice' });
    legacyHoldUpdate(s, orch, { ticket_id: t.id, note: 'parking the white paper', capacity_hold: park });
    expect(pools(s)).toEqual([]);

    const release = { batch_id: 'voice-2026-09-30', until: '2099-01-01T00:00:00Z', stop_conditions: 'Stop new starts on a changed posture.', shared_reserve: 'One operator session clear.' };
    legacyHoldUpdate(s, orch, { ticket_id: t.id, note: 'opening a bounded window on the batch', capacity_hold: { ...park, release } });
    expect(pools(s)).toEqual([expect.objectContaining({ workstream: 'voice' })]);

    legacyHoldUpdate(s, orch, { ticket_id: t.id, note: 'recording the same batch past its expiry', capacity_hold: { ...park, release: { ...release, until: '2000-01-01T00:00:00Z' } } });
    expect(pools(s)).toEqual([]);
  });

  it('a date gate clears itself: the finding returns once the gate opens', () => {
    const s = freshStore();
    const gated = create(s, { workstream: 'voice', not_before: '2099-01-01T00:00:00Z' });
    expect(pools(s)).toEqual([]);
    s.updateTicket(orch, { ticket_id: gated.id, note: 'the data landed early', not_before: '' });
    expect(pools(s)).toEqual([expect.objectContaining({ workstream: 'voice' })]);
  });
});

describe('unaccounted work (H-1126): nothing on the ticket says what it is for', () => {
  const unaccounted = (s: Store) => s.hygiene().filter((f) => f.check === 'unaccounted_work').map((f) => f.ticket_id);

  it('reports startable work with no project tag and no objective label, naming stream and filer', () => {
    const s = freshStore();
    const t = create(s);
    expect(s.hygiene().find((f) => f.check === 'unaccounted_work' && f.ticket_id === t.id)?.detail)
      .toBe("'helmo-dev' work filed by builder-loop with no project tag, no obj: label and no acct: label — nothing on it says what it is for");
  });

  it('a project tag accounts for it, and clearing the tag brings it back', () => {
    const s = freshStore();
    const t = create(s, { project: 'R-4' });
    expect(unaccounted(s)).toEqual([]);
    s.updateTicket(reviewer, { ticket_id: t.id, note: 'mistagged', project: '' });
    expect(unaccounted(s)).toEqual([t.id]);
  });

  it('an obj: label accounts for charter-direct work; another label does not', () => {
    const s = freshStore();
    const charter = create(s, { labels: ['obj:OBJ-3'] });
    const decorated = create(s, { labels: ['urgent', 'objective'] });
    expect(unaccounted(s)).toEqual([decorated.id]);
    expect(unaccounted(s)).not.toContain(charter.id);
  });

  // H-1166: the third category — justified, but by nothing a tag or an
  // objective can carry. Before this the only way to say so was a body line,
  // which the check cannot read, so honestly-accounted work was permanent noise.
  it('an acct: label accounts for the third category, and removing it brings the ticket back', () => {
    const s = freshStore();
    const direction = create(s, { labels: ['acct:direction'] });
    const running = create(s, { labels: ['acct:estate'] });
    expect(unaccounted(s)).toEqual([]);
    s.updateTicket(reviewer, { ticket_id: direction.id, note: 'label was wrong', labels: [] });
    expect(unaccounted(s)).toEqual([direction.id]);
    expect(unaccounted(s)).not.toContain(running.id);
  });

  it('the acct: set is closed: an unrecognised category accounts for nothing', () => {
    const s = freshStore();
    const invented = create(s, { labels: ['acct:interesting'] });
    const cased = create(s, { labels: ['ACCT:Security'] }); // recognised: case and spacing are forgiven
    expect(unaccounted(s)).toEqual([invented.id]);
    expect(unaccounted(s)).not.toContain(cased.id);
  });

  it('keeping the estate safe accounts for itself: the security stream is never reported', () => {
    const s = freshStore();
    create(s, { workstream: 'security' });
    expect(unaccounted(s)).toEqual([]);
  });

  // Every ticket here is untagged and unlabelled; each is withheld from the
  // executable set for a stronger reason, so asking what accounts for it is
  // noise until it becomes startable again.
  it('work already withheld from the executable set is not reported', () => {
    const s = freshStore();
    const held = create(s);
    legacyHoldUpdate(s, orch, {
      ticket_id: held.id,
      note: 'holding discretionary starts',
      capacity_hold: { reason: 'budget pause', provenance: 'Operator in H-1', reconsider_when: 'budget changes' },
    });
    const returned = create(s);
    s.returnToHuman(builder, returned.id, { situation: 's', question: 'q?', recommendation: 'r', why_not_act: 'This decision requires operator approval.' });
    const gated = create(s, { not_before: new Date(Date.now() + 86_400_000).toISOString() });
    const blocker = create(s, { project: 'R-4' });
    const blocked = create(s, { deps: [{ to: blocker.id, type: 'blocks' as const }] });
    const forHuman = create(s, { needs_human: 'A sitting with Operator to choose the provider.' });
    expect([held.id, returned.id, gated.id, blocked.id, forHuman.id]).toHaveLength(5); // all five exist, none reported
    expect(unaccounted(s)).toEqual([]);
  });

  it('standing work accounts for itself: neither the template nor its instances are reported', () => {
    const s = freshStore();
    s.createTicket(builder, { title: 'Daily sweep', body: 'standing duty', workstream: 'helmo-dev', type: 'ops', schedule: 'every 30m' });
    const [instance] = s.materializeDue(new Date(Date.now() + 31 * 60_000));
    expect(instance).toBeDefined();
    expect(unaccounted(s)).toEqual([]);
  });
});

describe('actions for the human, told apart from decisions (R-42 I13)', () => {
  const act = {
    situation: 'The mail route is built and tested; the last step is a DNS record only the domain owner can add.',
    action: 'Two clicks in the Cloudflare dashboard: add the MX record for plumb.example.com. About five minutes.',
    why_human: 'The API token in the estate is read-only by design, so no agent here can write a DNS record.',
    if_unanswered: 'The route stays dark and the intake form bounces',
  };
  const q = {
    situation: 'Two vendors quoted and both are viable.',
    question: 'Which vendor?',
    recommendation: 'Take the cheaper one',
    why_not_act: 'This decision requires operator approval.',
  };

  it('a pending action waits in the same queue as a question but is never read as one', () => {
    const s = freshStore();
    const t = s.requestAction(builder, create(s).id, act);
    expect(t.status).toBe('awaiting_human');
    expect(t.assignee).toBeNull(); // the claim is released, same as a question
    expect(t.action?.action).toBe(act.action);
    // The point of the split: a reader that knows only about questions sees
    // nothing to ratify rather than an action wearing a decision's clothes.
    expect(t.question).toBeNull();
  });

  it('requires the reason the human\'s own hands are needed, which is what separates an action from a request for permission', () => {
    const s = freshStore();
    expect(() => s.requestAction(builder, create(s).id, { ...act, why_human: '' })).toThrow(/why_human is required/);
    // And the refusal says where such an ask belongs instead.
    expect(() => s.requestAction(builder, create(s).id, { ...act, why_human: '  ' })).toThrow(/this is a decision, not an action/);
    expect(() => s.requestAction(builder, create(s).id, { ...act, action: '' })).toThrow(/action is required/);
    expect(() => s.requestAction(builder, create(s).id, { ...act, situation: '' })).toThrow(/situation is required/);
  });

  it('reporting it done resumes the work and cannot be permission for anything', () => {
    const s = freshStore();
    expect(s.setWorkstream(orch, { name: 'estate-ui', seat: 'builder-loop' }).seat).toBe('builder-loop');
    const t = create(s, { workstream: 'estate-ui' });
    s.requestAction(builder, t.id, act);
    const after = s.reportAction(relayedHuman, t.id, { did: 'Added the MX record; it resolves.' });
    // Resumed to the seat, exactly as an answered question is.
    expect(after.status).toBe('open');
    expect(after.assignee).toBe('builder-loop');
    expect(after.action).toBeNull();
    // Recorded as its own kind of event, carrying what they actually did.
    const acted = s.getEvents(t.id).filter((e) => e.event_type === 'acted');
    expect(acted).toHaveLength(1);
    expect(acted[0]!.payload['did']).toBe('Added the MX record; it resolves.');
    // And NOT as an answer: nothing here can be read back as a decision the
    // human made or a choice they endorsed.
    expect(s.getEvents(t.id).filter((e) => e.event_type === 'answered')).toHaveLength(0);
    expect(s.lastAnswer(t.id)).toBeNull();
    expect(acted[0]!.payload['chosen_option']).toBeUndefined();
    expect(acted[0]!.payload['resolution']).toBeUndefined();
  });

  it('has no shape that could close a ticket — a completed action is not a finished ticket', () => {
    const s = freshStore();
    const t = create(s);
    s.requestAction(builder, t.id, act);
    // `reportAction` takes no resolution, so unlike an answer there is no
    // argument that ends the work. An extra key cannot smuggle one in.
    const sneaky = { did: 'Added the record.', resolution: 'done', chosen_option: 'yes' } as unknown as { did: string };
    const after = s.reportAction(relayedHuman, t.id, sneaky);
    expect(after.status).toBe('open');
    expect(after.closed_at).toBeNull();
    const acted = s.getEvents(t.id).find((e) => e.event_type === 'acted')!;
    expect(Object.keys(acted.payload).sort()).toEqual(['assignee', 'did']);
  });

  it('requires what they actually did, because "done" tells the next session nothing', () => {
    const s = freshStore();
    const t = create(s);
    s.requestAction(builder, t.id, act);
    expect(() => s.reportAction(relayedHuman, t.id, { did: '   ' })).toThrow(/did is required/);
    expect(s.getTicket(t.id).status).toBe('awaiting_human');
  });

  it('the two paths refuse each other rather than discarding the pending request', () => {
    const s = freshStore();
    const onAction = create(s);
    s.requestAction(builder, onAction.id, act);
    expect(() => s.answerTicket(orch, onAction.id, { answer: 'Go ahead', resolution: 'resume' })).toThrow(/asking the human to DO something/);
    // The refusal matters because answering used to be the only path: without
    // it the write would have set question = NULL and lost the action.
    expect(s.getTicket(onAction.id).action?.action).toBe(act.action);
    expect(s.getTicket(onAction.id).status).toBe('awaiting_human');

    const onQuestion = create(s);
    s.returnToHuman(builder, onQuestion.id, q);
    expect(() => s.reportAction(relayedHuman, onQuestion.id, { did: 'I did it' })).toThrow(/asking the human to DECIDE something/);
    expect(s.getTicket(onQuestion.id).question?.question).toBe('Which vendor?');
    expect(s.getTicket(onQuestion.id).status).toBe('awaiting_human');
  });

  it('binds a report to the exact request that was drawn (H-1053)', () => {
    const s = freshStore();
    const t = create(s);
    const asked = s.requestAction(builder, t.id, act);
    const stale = actionFingerprint(asked.action!);
    s.reportAction(relayedHuman, t.id, { did: 'Added it.' });
    s.requestAction(builder, t.id, { ...act, action: 'Now also add the TXT record for SPF. Two more minutes.' });
    expect(() => s.reportAction(relayedHuman, t.id, { did: 'Done' }, stale)).toThrow(/no longer asking for what was on screen/);
    expect(s.getTicket(t.id).status).toBe('awaiting_human');
    const current = actionFingerprint(s.getTicket(t.id).action!);
    expect(s.reportAction(relayedHuman, t.id, { did: 'Added the TXT record too.' }, current).status).toBe('open');
  });

  it('refuses re-asking for an action the human has already done (H-2126)', () => {
    const s = freshStore();
    const t = create(s);
    s.requestAction(builder, t.id, act);
    s.reportAction(relayedHuman, t.id, { did: 'Added the MX record at 09:12; dig confirms it.' });
    expect(() => s.requestAction(builder, t.id, act)).toThrow(/already had this exact action reported done/);
    // The refusal carries what they did, so the caller needs no second read.
    expect(() => s.requestAction(builder, t.id, act)).toThrow(/dig confirms it/);
    expect(s.getTicket(t.id).status).toBe('open');
    expect(s.getEvents(t.id).filter((e) => e.event_type === 'returned')).toHaveLength(1);
    // A genuinely different action goes through.
    expect(s.requestAction(builder, t.id, { ...act, action: 'Add the TXT record as well. Two minutes.' }).status).toBe('awaiting_human');
  });

  it('each re-ask guard reports only its own kind of request', () => {
    // Both kinds live in the one `returned` event stream, so each guard map
    // has to recognise its own. What this does NOT prove is the two maps'
    // clears for the other kind: those are unreachable behind the refusals
    // above, and the comments in the store say so rather than implying cover.
    const s = freshStore();
    const t = create(s);
    s.requestAction(builder, t.id, act);
    s.reportAction(relayedHuman, t.id, { did: 'Added it.' });
    s.returnToHuman(builder, t.id, q);
    s.answerTicket(orch, t.id, { answer: 'The cheaper one.', resolution: 'resume' });
    // Each guard sees its own kind, and only its own.
    expect([...s.actedRequests(t.id).keys()]).toEqual([actionFingerprint(act)]);
    expect([...s.answeredAsks(t.id).keys()]).toEqual([questionFingerprint({ ...q, options: [] })]);
    expect(() => s.requestAction(builder, t.id, act)).toThrow(/already had this exact action reported done/);
    expect(() => s.returnToHuman(builder, t.id, q)).toThrow(/already had this exact ask answered/);
  });

  it('an update refuses while an action is pending, and names the report as the way out', () => {
    const s = freshStore();
    const t = create(s);
    s.requestAction(builder, t.id, act);
    expect(() => s.updateTicket(builder, { ticket_id: t.id, note: 'picking this up', status: 'in_progress' })).toThrow(
      /asking the human to DO something/,
    );
    expect(() => s.updateTicket(builder, { ticket_id: t.id, note: 'picking this up', status: 'in_progress' })).toThrow(/helmo_report_action/);
    // Notes and evidence still land, as they do on a pending question.
    expect(s.updateTicket(builder, { ticket_id: t.id, note: 'waiting on the DNS record' }).ticket.status).toBe('awaiting_human');
  });

  it('a request rebuilds from the log with its kind intact', () => {
    const s = freshStore();
    const onAction = create(s);
    const onQuestion = create(s);
    s.requestAction(builder, onAction.id, act);
    s.returnToHuman(builder, onQuestion.id, q);
    const reported = create(s);
    s.requestAction(builder, reported.id, act);
    s.reportAction(relayedHuman, reported.id, { did: 'Added it.' });
    const before = s.dumpState();
    s.rebuild();
    expect(s.dumpState()).toEqual(before);
    expect(s.getTicket(onAction.id).action?.action).toBe(act.action);
    expect(s.getTicket(onAction.id).question).toBeNull();
    expect(s.getTicket(onQuestion.id).question?.question).toBe('Which vendor?');
    expect(s.getTicket(onQuestion.id).action).toBeNull();
    expect(s.getTicket(reported.id).status).toBe('open');
  });

  it('a request stored before kinds existed reads as the decision it was', () => {
    // R-42's migration rule: no new meaning is inferred from an old record.
    // Every question ever returned is kind-less on disk, and must keep coming
    // back through the question path rather than becoming an unanswerable
    // action.
    const dir = mkdtempSync(join(tmpdir(), 'helmo-reqkind-'));
    const path = join(dir, 'helmo.db');
    try {
      const s = new Store(path);
      const t = create(s);
      s.returnToHuman(builder, t.id, q);
      const db = (s as unknown as { db: { exec(sql: string): void } }).db;
      db.exec(`UPDATE tickets SET question = json_remove(question, '$.kind') WHERE id = '${t.id}'`);
      const legacy = s.getTicket(t.id);
      expect(legacy.question?.question).toBe('Which vendor?');
      expect(legacy.action).toBeNull();
      // And it is still answerable, which is the whole requirement.
      expect(s.answerTicket(orch, t.id, { answer: 'The cheaper one.', resolution: 'resume' }).status).toBe('open');
      s.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a sitting names the agent to sit with (R-42 I13)', () => {
  const line = 'Twenty minutes going through the three shortlisted vendors and picking one.';

  it('carries the agent alongside the line, and clears with the marker', () => {
    const s = freshStore();
    const t = create(s, { needs_human: line, sitting_with: 'builder-loop' });
    expect(t.needs_human).toBe(true);
    expect(t.sitting).toBe(line);
    expect(t.sitting_with).toBe('builder-loop');
    const cleared = s.updateTicket(orch, { ticket_id: t.id, note: 'no sitting needed after all', needs_human: false }).ticket;
    expect(cleared.needs_human).toBe(false);
    expect(cleared.sitting).toBeNull();
    expect(cleared.sitting_with).toBeNull();
  });

  it('clearing the marker wins over an agent named in the same breath', () => {
    const s = freshStore();
    const t = create(s, { needs_human: line, sitting_with: 'builder-loop' });
    const cleared = s.updateTicket(orch, { ticket_id: t.id, note: 'dropped', needs_human: false, sitting_with: 'reviewer-loop' }).ticket;
    expect(cleared.needs_human).toBe(false);
    expect(cleared.sitting_with).toBeNull();
  });

  it('refuses the agent without the sitting, because alone it says nothing', () => {
    const s = freshStore();
    const t = create(s);
    expect(() => s.updateTicket(orch, { ticket_id: t.id, note: 'who with?', sitting_with: 'builder-loop' })).toThrow(/alongside needs_human/);
    expect(s.getTicket(t.id).sitting_with).toBeNull();
  });

  it('leaves a sitting marked before the field existed with no agent, rather than guessing one', () => {
    // The three sittings open when this landed carry no line at all, let alone
    // an agent. A field that inferred one from prose would print a seat nobody
    // chose, confidently.
    const dir = mkdtempSync(join(tmpdir(), 'helmo-sitwith-'));
    const path = join(dir, 'helmo.db');
    try {
      const before = new Store(path);
      const t = create(before, { needs_human: line });
      (before as unknown as { db: { exec(sql: string): void } }).db.exec('ALTER TABLE tickets DROP COLUMN sitting_with');
      before.close();

      const after = new Store(path);
      expect(after.getTicket(t.id).needs_human).toBe(true);
      expect(after.getTicket(t.id).sitting).toBe(line);
      expect(after.getTicket(t.id).sitting_with).toBeNull();
      after.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('asks the sitting line for what the sitting is for, not for what the human does alone', () => {
    // H-2164 recorded a sitting line saying "no separate sitting is needed":
    // the field was the only way past the desk-claim gate, so an agent
    // asserted a request it was denying in the same breath. The guidance now
    // asks about the sitting; an action goes down its own path.
    const s = freshStore();
    expect(() => create(s, { needs_human: true as unknown as string })).toThrow(/what the sitting is for/);
    expect(() => create(s, { needs_human: 'do it' })).toThrow(/what the sitting needs/);
  });
});

describe('blocking disclosed to list callers (H-621)', () => {
  it('answers a whole page of ids with their open blockers, sorted, and omits unblocked ones', () => {
    const s = freshStore();
    const first = create(s);
    const second = create(s);
    const waiting = create(s, { deps: [{ to: second.id, type: 'blocks' as const }] });
    s.linkTickets(builder, waiting.id, first.id, 'blocks', 'add');
    const free = create(s);
    const blockers = s.blockersFor([waiting.id, free.id]);
    expect(blockers.get(waiting.id)).toEqual([first.id, second.id].sort());
    expect(blockers.has(free.id)).toBe(false);
  });

  it('stops naming a blocker once it closes, as the ready queue does', () => {
    const s = freshStore();
    const blocker = create(s);
    const waiting = create(s, { deps: [{ to: blocker.id, type: 'blocks' as const }] });
    expect(s.blockersFor([waiting.id]).get(waiting.id)).toEqual([blocker.id]);
    s.updateTicket(builder, { ticket_id: blocker.id, status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, note: 'landed', evidence: [{ kind: 'commit', ref: 'helmo@abc1234' }] });
    expect(s.blockersFor([waiting.id]).has(waiting.id)).toBe(false);
    expect(s.isBlocked(waiting.id)).toBe(false);
  });

  it('asks nothing of the database for an empty page', () => {
    const s = freshStore();
    expect(s.blockersFor([]).size).toBe(0);
  });

  it('keeps the ready queue withholding blocked work it now describes elsewhere', () => {
    const s = freshStore();
    const blocker = create(s, { assignee: 'reviewer-loop' });
    const waiting = create(s, { assignee: 'builder-loop', deps: [{ to: blocker.id, type: 'blocks' as const }] });
    triage(s, waiting.id);
    expect(s.listTickets({ ready: true, caller: 'builder-loop' }).map((t) => t.id)).not.toContain(waiting.id);
    expect(s.listTickets({ assignee: 'builder-loop' }).map((t) => t.id)).toContain(waiting.id);
  });
});

describe('an evidence item states what it is for (R-42 I5)', () => {
  it('stores a role, replays it, and leaves an item without one unstated', () => {
    const s = freshStore();
    const t = create(s);
    triage(s, t.id);
    s.updateTicket(builder, {
      ticket_id: t.id, note: 'built it', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' },
      evidence: [
        { kind: 'commit', ref: 'helmo@' + 'a'.repeat(40), role: 'result' },
        { kind: 'url', ref: 'https://example.test/run/1', role: 'supporting' },
        { kind: 'file', ref: '/tmp/ward-review.md', role: 'review' },
        { kind: 'other', ref: 'a reading nobody said the purpose of' },
      ],
    });
    const stored = s.getTicket(t.id)!.evidence;
    expect(stored.map((e) => e.role)).toEqual(['result', 'supporting', 'review', undefined]);
    // The column is JSON and `applyUpdated` writes the whole array, so an item
    // gains a field without touching the event schema — the proof is that the
    // rebuild reproduces both shapes exactly.
    const before = s.dumpState();
    s.rebuild();
    expect(s.dumpState()).toEqual(before);
  });

  it('refuses a role outside the contract and writes nothing', () => {
    const s = freshStore();
    const t = create(s);
    triage(s, t.id);
    expect(() =>
      s.updateTicket(builder, {
        ticket_id: t.id, note: 'built it',
        evidence: [{ kind: 'commit', ref: 'helmo@' + 'a'.repeat(40), role: 'primary' as never }],
      }),
    ).toThrow(/role "primary".*result, supporting, review/s);
    expect(s.getTicket(t.id)!.evidence).toEqual([]);
  });

  it('guards the role at the store, where the CLI and in-process callers arrive', () => {
    // `kind: "test"` reached the personal store (H-884) because the zod enum at
    // the tool boundary is not the only way in. A role must not go the same way:
    // the refusal above comes from the store, so every caller passes it.
    const s = freshStore();
    const t = create(s);
    triage(s, t.id);
    s.updateTicket(builder, { ticket_id: t.id, note: 'closing', status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, evidence: [{ kind: 'other', ref: 'x' }] });
    // Evidence is the one append-only field a terminal ticket still takes, so
    // the guard has to hold on that path too.
    expect(() =>
      s.updateTicket(reviewer, { ticket_id: t.id, note: 'late proof', evidence: [{ kind: 'url', ref: 'https://example.test/p', role: 'RESULT' as never }] }),
    ).toThrow(/not one of result, supporting, review/);
    expect(
      s.updateTicket(reviewer, { ticket_id: t.id, note: 'late proof', evidence: [{ kind: 'url', ref: 'https://example.test/p', role: 'review' }] })
        .ticket.evidence.at(-1),
    ).toEqual({ kind: 'url', ref: 'https://example.test/p', role: 'review' });
  });

  it('corrects a mis-stated role by appending the same ref, keeping both statements', () => {
    const s = freshStore();
    const t = create(s);
    triage(s, t.id);
    const ref = 'docs/SAMPLE-REVIEW.md';
    s.updateTicket(builder, { ticket_id: t.id, note: 'wrong role', evidence: [{ kind: 'file', ref, role: 'supporting' }] });
    s.updateTicket(builder, { ticket_id: t.id, note: 'that file IS the result', evidence: [{ kind: 'file', ref, role: 'result' }] });
    // §2.3: correction is an append. Nothing is rewritten, and which statement
    // governs the display is the read projection's job (H-2969), not the store's.
    expect(s.getTicket(t.id)!.evidence).toEqual([
      { kind: 'file', ref, role: 'supporting' },
      { kind: 'file', ref, role: 'result' },
    ]);
  });
});

describe('recorded durations', () => {
  const account = { category: 'feature' as const, summary: 'The importer reads CSVs from ./data and refuses files over 1GB; nothing remains open.' };

  /** Claim and close one ticket at controlled instants. Faking the clock is the
   *  only way to get a known elapsed time out of an append-only record. */
  function closeAfter(s: Store, hours: number, over: Record<string, unknown> = {}) {
    const t = create(s, over);
    triage(s, t.id);
    vi.setSystemTime(new Date('2026-10-01T00:00:00.000Z'));
    s.updateTicket(builder, { ticket_id: t.id, status: 'in_progress', note: 'claimed' });
    vi.setSystemTime(new Date(Date.parse('2026-10-01T00:00:00.000Z') + hours * 3_600_000));
    s.updateTicket(builder, { ticket_id: t.id, status: 'done', note: 'closed', completion_account: account, evidence: [{ kind: 'commit', ref: 'helmo@abc123' }] });
    vi.useRealTimers();
    return t.id;
  }

  it('measures claim to close, not creation to close', () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const s = freshStore();
    const id = closeAfter(s, 3);
    expect(s.recordedDurations('2026-09-01T00:00:00.000Z')).toEqual([{ id, type: 'build', hours: 3 }]);
  });

  it('leaves out work nobody ever claimed rather than measuring it from its filing', () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const s = freshStore();
    const t = create(s);
    triage(s, t.id);
    s.returnToHuman(builder, t.id, { situation: 'Two readings disagree about the window.', question: 'Which window is authoritative?', recommendation: 'Take the server reading.', why_not_act: 'This decision requires operator approval.' });
    s.answerTicket(orch, t.id, { answer: 'Server reading. It is the only one both machines share.', resolution: 'done' });
    vi.useRealTimers();
    expect(s.getTicket(t.id).status).toBe('done');
    expect(s.recordedDurations('2026-09-01T00:00:00.000Z')).toEqual([]);
  });

  it('reads the window and leaves cancelled work out', () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const s = freshStore();
    const inside = closeAfter(s, 2);
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const cancelled = create(s);
    triage(s, cancelled.id);
    s.updateTicket(builder, { ticket_id: cancelled.id, status: 'in_progress', note: 'claimed' });
    s.updateTicket(builder, { ticket_id: cancelled.id, status: 'cancelled', note: 'overtaken by H-1' });
    vi.useRealTimers();
    expect(s.recordedDurations('2026-09-01T00:00:00.000Z').map((d) => d.id)).toEqual([inside]);
    expect(s.recordedDurations('2026-10-02T00:00:00.000Z')).toEqual([]);
  });

  /* The reader remembers first claims between reads (H-1400), and another
     process keeps writing the log underneath it. Whatever it remembered, its
     reading must be the one a store opened afresh takes, which reads it all. */
  it('reads what a fresh store reads after another writer moves the log', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helmo-durations-'));
    const path = join(dir, 'work.db');
    try {
      const writer = new Store(path);
      const reader = new Store(path);
      const since = '2026-09-01T00:00:00.000Z';
      vi.useFakeTimers({ shouldAdvanceTime: false });
      const before = closeAfter(writer, 3);
      vi.useFakeTimers({ shouldAdvanceTime: false });
      // Claimed before the reader's first read, closed after it: its start is
      // an event the reader's cache never saw for a ticket it never cached.
      const straddling = create(writer);
      triage(writer, straddling.id);
      vi.setSystemTime(new Date('2026-09-30T00:00:00.000Z'));
      writer.updateTicket(builder, { ticket_id: straddling.id, status: 'in_progress', note: 'claimed' });
      vi.useRealTimers();
      expect(reader.recordedDurations(since).map((d) => d.id)).toEqual([before]);

      vi.useFakeTimers({ shouldAdvanceTime: false });
      vi.setSystemTime(new Date('2026-10-02T00:00:00.000Z'));
      writer.updateTicket(builder, { ticket_id: straddling.id, status: 'open', note: 'handed back' });
      writer.updateTicket(builder, { ticket_id: straddling.id, status: 'in_progress', note: 'claimed again' });
      vi.setSystemTime(new Date('2026-10-03T00:00:00.000Z'));
      writer.updateTicket(builder, { ticket_id: straddling.id, status: 'done', note: 'closed', completion_account: account, evidence: [{ kind: 'commit', ref: 'helmo@abc123' }] });
      const after = closeAfter(writer, 5);
      const cached = reader.recordedDurations(since);
      expect(cached).toEqual(new Store(path).recordedDurations(since));
      // Measured from the FIRST claim, which predates the reader's first read.
      expect(cached.find((d) => d.id === straddling.id)?.hours).toBe(72);
      expect(cached.map((d) => d.id).sort()).toEqual([before, straddling.id, after].sort());
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
