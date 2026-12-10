import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Store, type WorkflowAdminRequest } from '../src/store.js';
import { Actor } from '../src/types.js';
import { CLI_ENTRY } from './support/cli.js';

// H-2521 / R-70: the supported, authority-checked writer for workflow objects.
// The rule and its security review are WORKFLOW-ADMIN.md.

const admin: Actor = { name: 'install-admin', kind: 'human' };
const worker: Actor = { name: 'builder-loop', kind: 'agent', model: 'claude-opus-5', version: '1.0', session: 'rev:builder-loop' };
const orch: Actor = { name: 'helmo-orchestrator', kind: 'orchestrator', model: 'claude-fable-5', version: '0.1' };
const creator = { name: 'builder-loop', kind: 'agent' as const };

const v1 = { workflow_id: 'release', revision: 'v1', stages: [{ id: 'build' }, { id: 'publish', after: ['build'] }] };
const v2 = { workflow_id: 'release', revision: 'v2', stages: [{ id: 'build' }, { id: 'verify', after: ['build'] }, { id: 'publish', after: ['verify'] }] };

let dir: string;
let dbPath: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'helmo-wfadmin-')); dbPath = join(dir, 'helmo.db'); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function bound(s: Store, attemptId: string): string {
  const id = s.createTicket(orch, { title: `Run ${attemptId}`, body: 'Workflow-bound fixture.', workstream: 'helmo-dev', type: 'build', assignee: worker.name, workflow_attempt_id: attemptId }).id;
  return id;
}

function counts(): Record<string, number> {
  const db = new Database(dbPath, { readonly: true });
  const tables = ['workflow_definitions', 'workflow_runs', 'workflow_attempts', 'workflow_manifests', 'workflow_outcomes', 'workflow_invalidations', 'workflow_retries', 'workflow_admin_actions', 'workflow_admissions'];
  const result = Object.fromEntries(tables.map((table) => [table, (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n]));
  db.close();
  return result;
}

describe('workflow administration authority', () => {
  it('refuses agents, supervised sessions and loop iterations, writing nothing', () => {
    const s = new Store(dbPath);
    const before = counts();
    for (const actor of [
      worker,
      { name: 'mason-desk', kind: 'agent', model: 'claude-opus-5', version: '0.7' },
      { ...orch, session: 'rev:prime' },
      { name: 'operator', kind: 'human', session: 'desk', generation: 'g1' },
    ] as Actor[]) {
      expect(() => s.administerWorkflow(actor, { op: 'install', definition: v1 })).toThrow(/workflow_admin_unauthorized/);
    }
    expect(counts()).toEqual(before);
    expect(s.administerWorkflow(orch, { op: 'install', definition: v1 })).toMatchObject({ revision: 'v1', replayed: false });
    s.close();
  });
});

describe('workflow administration journey', () => {
  it('installs, versions, starts, fails, retries, cancels and recovers with truthful history across restart', () => {
    let s = new Store(dbPath);
    const requests: WorkflowAdminRequest[] = [];
    const run = (request: WorkflowAdminRequest) => { requests.push(request); return s.administerWorkflow(admin, request); };

    // Install, replay, and a changed definition under the same revision.
    expect(run({ op: 'install', definition: v1 })).toMatchObject({ revision: 'v1', after: null, replayed: false });
    expect(s.administerWorkflow(admin, { op: 'install', definition: { stages: v1.stages, revision: 'v1', workflow_id: 'release' } })).toMatchObject({ replayed: true });
    expect(() => s.administerWorkflow(admin, { op: 'install', definition: { ...v1, stages: [{ id: 'build' }] } })).toThrow(/workflow_admin_conflict/);

    // Versioning is a compare-and-set on the current revision, and a stale one writes nothing.
    const before = counts();
    expect(() => s.administerWorkflow(admin, { op: 'install', definition: v2 })).toThrow(/current revision of release is v1/);
    expect(() => s.administerWorkflow(admin, { op: 'install', definition: v2, after: 'v0' })).toThrow(/workflow_admin_stale/);
    expect(counts()).toEqual(before);
    run({ op: 'run_start', run_id: 'run-1', workflow_id: 'release', revision: 'v1' });
    expect(run({ op: 'install', definition: v2, after: 'v1' })).toMatchObject({ revision: 'v2', after: 'v1' });
    run({ op: 'run_start', run_id: 'run-2', workflow_id: 'release', revision: 'v2' });
    expect(s.workflowState({ workflow_id: 'release' })).toMatchObject({ current_revision: 'v2', revisions: [{ revision: 'v1', installed_by: 'human:install-admin' }, { revision: 'v2' }] });

    // An attempt on run-1 stays pinned to v1 after v2 installs.
    run({ op: 'attempt_create', attempt_id: 'build-1', run_id: 'run-1', stage_id: 'build' });
    expect(() => s.administerWorkflow(admin, { op: 'attempt_create', attempt_id: 'build-x', run_id: 'run-1', stage_id: 'build' })).toThrow(/only from workflow-retry/);
    expect(() => s.administerWorkflow(admin, { op: 'attempt_create', attempt_id: 'verify-1', run_id: 'run-1', stage_id: 'verify' })).toThrow(/not in release@v1/);

    // A failed attempt: admitted once, rejected, and never admitted again.
    const first = bound(s, 'build-1');
    expect(s.launchAdmission('helmo-dev', worker.name, 'launch-1')).toMatchObject({ admitted: true, ticket_id: first });
    run({ op: 'outcome', attempt_id: 'build-1', outcome: 'rejected' });
    expect(() => s.updateTicket(worker, { ticket_id: first, note: 'run it again', status: 'in_progress' })).toThrow(/"stale":\["outcome"\]/);
    s.updateTicket(orch, { ticket_id: first, note: 'attempt rejected', status: 'cancelled' });

    // Retry with diagnosis and change evidence; the successor is ordinal 2 on v1.
    run({ op: 'manifest_add', manifest: { id: 'diag-1', attempt_id: 'build-1', kind: 'diagnosis', subjects: ['failure:flaky-fixture'], creators: [creator] } });
    run({ op: 'manifest_add', manifest: { id: 'change-1', attempt_id: 'build-1', kind: 'change', subjects: ['repo@fix1'], creators: [creator] } });
    expect(run({ op: 'retry', attempt_id: 'build-2', from_attempt_id: 'build-1', diagnosis_manifest_id: 'diag-1', change_manifest_id: 'change-1' })).toMatchObject({ ordinal: 2, run_id: 'run-1' });
    expect(() => s.administerWorkflow(admin, { op: 'retry', attempt_id: 'build-2b', from_attempt_id: 'build-1', diagnosis_manifest_id: 'diag-1', change_manifest_id: 'change-1' })).toThrow(/already exists/);

    // Cancel while a launch holds it: revalidation fails, the ticket can still close.
    const second = bound(s, 'build-2');
    const launch = s.launchAdmission('helmo-dev', worker.name, 'launch-2') as { admission_id: string };
    expect(s.revalidateLaunch(launch.admission_id, 'launch-2')).toMatchObject({ valid: true });
    expect(run({ op: 'cancel_attempt', attempt_id: 'build-2', reason: 'wrong branch' })).toMatchObject({ from_state: 'running', outcome: 'aborted_quarantined', bound_ticket: { id: second } });
    expect(() => s.revalidateLaunch(launch.admission_id, 'launch-2')).toThrow(/invalidation/);
    expect(() => s.administerWorkflow(admin, { op: 'outcome', attempt_id: 'build-2', outcome: 'advanced' })).toThrow(/mutually exclusive/);
    expect(() => s.administerWorkflow(admin, { op: 'cancel_attempt', attempt_id: 'build-2', reason: 'again, differently' })).toThrow(/workflow_admin_conflict/);
    expect(s.updateTicket(orch, { ticket_id: second, note: 'cancelled with its attempt', status: 'cancelled' }).ticket.status).toBe('cancelled');

    // Recovery from the cancellation is a retry; then the run is cancelled whole.
    run({ op: 'manifest_add', manifest: { id: 'diag-2', attempt_id: 'build-2', kind: 'diagnosis', subjects: ['cancelled:wrong-branch'], creators: [creator] } });
    run({ op: 'manifest_add', manifest: { id: 'change-2', attempt_id: 'build-2', kind: 'change', subjects: ['repo@fix2'], creators: [creator] } });
    expect(run({ op: 'retry', attempt_id: 'build-3', from_attempt_id: 'build-2', diagnosis_manifest_id: 'diag-2', change_manifest_id: 'change-2' })).toMatchObject({ ordinal: 3 });
    expect(run({ op: 'cancel_run', run_id: 'run-1', reason: 'release withdrawn' })).toMatchObject({ cancelled_attempts: [{ attempt_id: 'build-3', from_state: 'created' }] });
    expect(() => s.administerWorkflow(admin, { op: 'attempt_create', attempt_id: 'publish-1', run_id: 'run-1', stage_id: 'publish' })).toThrow(/cancelled/);
    const third = bound(s, 'build-3');
    expect(() => s.updateTicket(worker, { ticket_id: third, note: 'start', status: 'in_progress' })).toThrow(/workflow_admission_denied/);

    // run-2 on v2 is untouched by run-1's cancellation.
    run({ op: 'attempt_create', attempt_id: 'v2-build-1', run_id: 'run-2', stage_id: 'build' });
    expect(s.workflowState({ run_id: 'run-2' })).toMatchObject({ definition_revision: 'v2', state: 'created' });

    // Restart: a new process sees the same record, and replaying every request writes nothing.
    s.close();
    s = new Store(dbPath);
    const settled = counts();
    for (const request of requests) expect(s.administerWorkflow(admin, request)).toMatchObject({ replayed: true });
    expect(counts()).toEqual(settled);
    const state = s.workflowState({ run_id: 'run-1' }) as { state: string; attempts: { id: string; ordinal: number; outcome: string; retry_of: string | null }[]; history: { operation: string }[] };
    expect(state.state).toBe('cancelled');
    expect(state.attempts.map((a) => [a.id, a.ordinal, a.outcome, a.retry_of])).toEqual([
      ['build-1', 1, 'rejected', null],
      ['build-2', 2, 'aborted_quarantined', 'build-1'],
      ['build-3', 3, 'aborted_quarantined', 'build-2'],
    ]);
    expect(state.history.map((h) => h.operation)).toEqual(['run_start', 'attempt_create', 'outcome', 'manifest_add', 'manifest_add', 'retry', 'cancel_attempt', 'manifest_add', 'manifest_add', 'retry', 'cancel_run']);
    s.close();
  });
});

describe('workflow administration CLI', () => {
  function cli(env: Record<string, string | undefined>, ...argv: string[]) {
    const base = { ...process.env };
    delete base.REV_LOOP; delete base.HELMO_ACTOR; delete base.HELMO_HOME;
    const r = spawnSync(process.execPath, [...CLI_ENTRY, ...argv], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...base, HELMO_DB: dbPath, ...env } as NodeJS.ProcessEnv,
      encoding: 'utf8',
    });
    return { status: r.status, out: r.stdout ? JSON.parse(r.stdout) : null, err: r.stderr };
  }

  it('administers only from an environment-bound administrator outside Rev, and reads without one', () => {
    const file = join(dir, 'release-v1.json');
    writeFileSync(file, JSON.stringify(v1));
    const human = JSON.stringify(admin);
    expect(cli({ HELMO_ACTOR: human, REV_LOOP: 'builder' }, 'workflow-install', '--file', file).err).toMatch(/inside Rev session/);
    expect(cli({ HELMO_ACTOR: JSON.stringify(worker) }, 'workflow-install', '--file', file).err).toMatch(/not an installation administrator/);
    expect(cli({ HELMO_ACTOR: JSON.stringify(worker) }, 'workflow-install', '--file', file, '--actor', human).err).toMatch(/--actor is refused/);
    expect(cli({}, 'workflow-install', '--file', file).err).toMatch(/no HELMO_ACTOR/);
    expect(counts().workflow_definitions).toBe(0);

    expect(cli({ HELMO_ACTOR: human }, 'workflow-install', '--file', file).out).toMatchObject({ key: 'install:release@v1', replayed: false });
    expect(cli({ HELMO_ACTOR: human }, 'workflow-install', '--file', file).out).toMatchObject({ replayed: true });
    expect(cli({ HELMO_ACTOR: human }, 'workflow-run-start', '--run', 'r1', '--workflow', 'release', '--revision', 'v1').status).toBe(0);
    expect(cli({ HELMO_ACTOR: human }, 'workflow-attempt-create', '--attempt', 'a1', '--run', 'r1', '--stage', 'build').status).toBe(0);
    expect(cli({ HELMO_ACTOR: human }, 'workflow-cancel', '--attempt', 'a1', '--reason', 'test').out).toMatchObject({ outcome: 'aborted_quarantined' });
    expect(cli({}, 'workflow-show', '--run', 'r1').out).toMatchObject({ run_id: 'r1', attempts: [{ id: 'a1', outcome: 'aborted_quarantined' }] });
    expect(cli({}, 'workflow-show', '--workflow', 'release').out).toMatchObject({ current_revision: 'v1', revisions: [{ installed_by: 'human:install-admin' }] });
  });

  it('refuses to administer a store that belongs to another installation', () => {
    new Store(dbPath).close();
    const db = new Database(dbPath);
    db.prepare("INSERT INTO meta (key, value) VALUES ('installation_name', 'dev.helmo.elsewhere')").run();
    db.close();
    const file = join(dir, 'release-v1.json');
    writeFileSync(file, JSON.stringify(v1));
    expect(cli({ HELMO_ACTOR: JSON.stringify(admin) }, 'workflow-install', '--file', file).err).toMatch(/Installation target UNCLEAR/);
    expect(counts().workflow_definitions).toBe(0);
  });
});
