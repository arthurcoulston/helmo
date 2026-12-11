import { legacyHoldUpdate } from '../../../scripts/test-legacy-hold.mjs';
// Pool workers (H-574): several roster loops sharing one accountable seat,
// each launching only on a ticket Helmo claimed for it atomically. Real store,
// real helm-cli, mock runtime — the claim race, the binding of a session to
// its ticket, and every path that must put a claim back down.
import { describe, it, expect } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { HELMO_CLI as HELM_CLI, HELMO_SERVER, HELMO_STORE } from './helmo.js';
import { certifiedDist } from '../../../scripts/certified-dist.mjs';
import { loadRoster } from '../src/config.js';
import { launchClaim } from '../src/helm.js';
import { recordLaunchIntent } from '../src/launch-journal.js';
import { claimedWorkPrompt } from '../src/claimed-work-prompt.js';

const { Store } = await import(HELMO_STORE);

const REV_CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');

interface Env { home: string; db: string; env: NodeJS.ProcessEnv }

// The bound ticket is read back out of the prompt, which is the only place a
// real model session learns it.
const BOUND = `T=$(printf '%s' "$REV_PROMPT" | grep -oE '(claimed|resumed) ticket H-[0-9]+' | grep -oE 'H-[0-9]+'); echo "$REV_LOOP $T" >> $REV_HOME/bound`;
const FINISH = `node ${HELM_CLI} update --ticket $T --note "done by $REV_LOOP" --status done --completion-category maintenance --completion-summary "Closed by a test fixture." --evidence-kind other --evidence-ref pool`;

function worker(name: string, home: string, mock: string, extra = ''): string {
  return `[loops.${name}]
seat = "builder"
workstream = "rev-test"
cwd = "${join(home, name)}"
runtime = "mock"
mock_cmd = '''
${mock}
'''
${extra}`;
}

function setup(loops: (home: string) => string, cli = HELM_CLI): Env {
  const home = mkdtempSync(join(tmpdir(), 'rev-pool-'));
  const db = join(home, 'helm.db');
  for (const w of ['w1', 'w2', 'w3', 'w4']) mkdirSync(join(home, w), { recursive: true });
  writeFileSync(join(home, 'roster.toml'), `[global]
helmo_cli = "${cli}"
helmo_mcp_server = "${HELMO_SERVER}"
helmo_db = "${db}"
poll_seconds = 0.1
fail_cap = 1
wedge_cap = 3
usage_poll_seconds = 0
${loops(home)}`);
  return { home, db, env: { ...process.env, REV_HOME: home, HELMO_DB: db } };
}

function helm(e: Env, args: string[]): Record<string, unknown> {
  return JSON.parse(execFileSync('node', [HELM_CLI, ...args], {
    env: { ...e.env, HELMO_ACTOR: '{"name":"seeder","kind":"agent","model":"t","version":"0"}' }, encoding: 'utf8',
  })) as Record<string, unknown>;
}

// helm-cli has no --project flag on create, so a lane's ticket is filed
// through the store itself.
function seed(e: Env, title: string, project?: string, priority?: number): string {
  if (!project) return (helm(e, ['create', '--title', title, '--body', 'pool work', '--workstream', 'rev-test', '--type', 'ops']) as { id: string }).id;
  const store = new Store(e.db);
  try {
    return store.createTicket({ name: 'seeder', kind: 'agent', model: 't', version: '0' }, { title, body: 'pool work', workstream: 'rev-test', type: 'ops', project, priority }).id;
  } finally { store.close?.(); }
}

function ticket(e: Env, id: string): { status: string; assignee: string | null } {
  return helm(e, ['get', id]) as { status: string; assignee: string | null };
}

function runAsync(e: Env, loop: string): ChildProcess {
  return spawn(process.execPath, ['--import', 'tsx', REV_CLI, 'run', loop, '--count', '1'], { env: e.env, cwd: join(import.meta.dirname, '..'), stdio: 'ignore' });
}

const exited = (child: ChildProcess) => new Promise<void>((r) => (child.exitCode !== null ? r() : child.once('exit', () => r())));

function events(e: Env, loop: string): string {
  const f = join(e.home, 'state', loop, 'events.log');
  return existsSync(f) ? readFileSync(f, 'utf8') : '';
}

function journal(e: Env, loop: string): Record<string, unknown>[] {
  const dir = join(e.home, 'state', loop, 'launches');
  return readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(readFileSync(join(dir, n), 'utf8')) as Record<string, unknown>);
}

async function waitFor(check: () => boolean, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  if (!check()) throw new Error('condition never held');
}

// A workflow-bound ticket in the real store, admissible for one launch: its
// one requirement holds a standing pass from an independent reviewer.
const REVIEWER = { name: 'reviewer', kind: 'agent', model: 't', version: '0' };
function seedWorkflow(e: Env, title: string): string {
  const store = new Store(e.db, undefined, REVIEWER);
  try {
    store.addWorkflowDefinition({ workflow_id: 'release', revision: 'v1', stages: [{ id: 'build' }] });
    store.addWorkflowRun({ id: 'run-1', workflow_id: 'release', definition_revision: 'v1' });
    store.addWorkflowAttempt({ id: 'attempt-1', run_id: 'run-1', stage_id: 'build', ordinal: 1 });
    store.addWorkflowManifest({ id: 'manifest-a', attempt_id: 'attempt-1', kind: 'input', subjects: [`repo@${'0'.repeat(40)}`], creators: [{ name: 'builder', kind: 'agent' }] });
    store.addWorkflowRequirement({ id: 'technical', workflow_id: 'release', definition_revision: 'v1', scope: 'technical', subject_manifest_id: 'manifest-a', allowed_verdicts: ['pass'], authorities: [{ name: 'reviewer', kind: 'agent' }], independence: 'different_from_manifest_creators' });
    store.recordWorkflowDecision({ id: 'pass-1', requirement_id: 'technical', manifest_id: 'manifest-a', verdict: 'pass', source: 'review:1' });
    return store.createTicket({ name: 'seeder', kind: 'agent', model: 't', version: '0' }, { title, body: 'gated work', workstream: 'rev-test', type: 'ops', workflow_attempt_id: 'attempt-1' }).id;
  } finally { store.close?.(); }
}

function attemptState(e: Env): string {
  const store = new Store(e.db);
  try { return (store.db.prepare("SELECT state FROM workflow_attempts WHERE id = 'attempt-1'").get() as { state: string }).state; }
  finally { store.close?.(); }
}

describe('pool workers on one seat (H-574)', { timeout: 60000 }, () => {
  it('ordinary claimed launches resume a configured ticket workspace and complete it after the final clean run (GP H-2619)', () => {
    const e = setup(h => worker('w1', h, `
T=$GP_TICKET
printf '%s' "$REV_PROMPT" > "$REV_HOME/workspace-prompt"
echo kept >> "$GP_WORKSPACE/source.txt"
node ${HELM_CLI} update --ticket $T --note "workspace progress"
[ -f "$REV_HOME/second" ] || exit 1
${FINISH}
`, `workspace_runner = ["${process.execPath}", "${join(h, 'allocator.cjs')}"]\n`) + worker('w2', h, 'true'));
    const copy = join(e.home, 'copy'); mkdirSync(copy); mkdirSync(join(copy, '.scratch'));
    writeFileSync(join(e.home, 'allocator.cjs'), `const fs=require('node:fs'),p=require('node:path');
const home=${JSON.stringify(e.home)},workspace=${JSON.stringify(copy)},scratch=p.join(workspace,'.scratch');
const args=process.argv.slice(2),arg=k=>args[args.indexOf(k)+1],session=arg('--session'),ticket=arg('--ticket'),base='a'.repeat(40);
fs.appendFileSync(p.join(home,'allocations'),JSON.stringify(args)+'\\n');
console.log(JSON.stringify(args.includes('--end')?{workspace,state:'complete'}:{workspace,base,session,env:{TMPDIR:scratch,TMP:scratch,TEMP:scratch,GP_TICKET:ticket,GP_WORKSPACE:workspace,GP_WORKSPACE_BASE:base}}));
`);
    const id = seed(e, 'Workspace owned by ordinary claimed launch');
    const run = () => execFileSync(process.execPath, ['--import', 'tsx', REV_CLI, 'run', 'w1', '--count', '1'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..'), timeout: 25_000 });
    const firstOutput = run();
    expect(ticket(e, id).status, firstOutput + events(e, 'w1')).toBe('in_progress');
    writeFileSync(join(e.home, 'second'), '');
    run();
    expect(ticket(e, id).status).toBe('done');
    const calls: string[][] = readFileSync(join(e.home, 'allocations'), 'utf8').trim().split('\n').map(x => JSON.parse(x));
    expect(calls).toHaveLength(3); // failure retains ownership, second begin reuses it
    expect(new Set(calls.map(c => c[c.indexOf('--session') + 1])).size).toBe(1);
    expect(calls.every(c => c[c.indexOf('--ticket') + 1] === id)).toBe(true);
    expect(calls[2]).toContain('--end');
    expect(readFileSync(join(copy, 'source.txt'), 'utf8')).toBe('kept\nkept\n');
    expect(readFileSync(join(e.home, 'workspace-prompt'), 'utf8')).toContain('GP_WORKSPACE');
    expect(journal(e, 'w1')).toEqual(expect.arrayContaining([expect.objectContaining({ phase: 'complete', ticket_id: id })]));
  });

  it('blocks before dispatch and escalates unproved workspace observation with supervised worker recovery', () => {
    const e = setup(h => worker('w1', h, 'touch "$REV_HOME/dispatched"',
      `workspace_runner = ["${process.execPath}", "${join(h, 'allocator.cjs')}"]\n`) + worker('w2', h, 'true'));
    writeFileSync(join(e.home, 'allocator.cjs'), `
console.log(JSON.stringify({workspace_refusal:1,reason:'writer_observation_unproved'}));
process.exit(78);
`);
    const id = seed(e, 'Workspace refused by writer observation');
    const output = execFileSync(process.execPath, ['--import', 'tsx', REV_CLI, 'run', 'w1', '--count', '1'],
      { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..'), timeout: 25_000 });
    expect(output).toContain('writer_observation_unproved');
    expect(existsSync(join(e.home, 'dispatched'))).toBe(false);
    expect(ticket(e, id).status).toBe('open');
    const reason = 'ticket workspace allocation failed (safe_refusal)';
    expect(readFileSync(join(e.home, 'state', 'w1', 'BLOCKED'), 'utf8')).toContain(reason);
    const escalation = events(e, 'w1').match(/escalated +ticket=(H-\d+)/)?.[1];
    expect(escalation).toBeDefined();
    expect(helm(e, ['get', escalation!]).body).toEqual(expect.stringContaining(reason));
    expect(helm(e, ['get', escalation!]).body).toEqual(expect.stringContaining('resume w1 --worker'));
  });

  it('defers only the busy reservation, draws another ticket and retries without queue motion', async () => {
    const e = setup(h => worker('w1', h, `
T=$GP_TICKET
printf '%s %s %s\\n' "$REV_LOOP" "$T" "$GP_WORKSPACE" >> "$REV_HOME/draws"
if [ "$T" = "$ORIGINAL" ] && [ ! -f "$GP_WORKSPACE/kept" ]; then
  echo retained > "$GP_WORKSPACE/kept"
  touch "$REV_HOME/busy"
  exit 1
fi
${FINISH}
`, `workspace_runner = ["${process.execPath}", "${join(h, 'allocator.cjs')}"]\n`) + worker('w2', h, 'true'));
    writeFileSync(join(e.home, 'allocator.cjs'), `
const fs=require('node:fs'),p=require('node:path');
const home=${JSON.stringify(e.home)},args=process.argv.slice(2),arg=k=>args[args.indexOf(k)+1];
const ticket=arg('--ticket'),session=arg('--session'),base='a'.repeat(40);
const workspace=p.join(home,ticket),scratch=p.join(workspace,'.scratch');
if(ticket===process.env.ORIGINAL&&fs.existsSync(p.join(home,'busy'))){
  console.log(JSON.stringify({workspace_refusal:1,reason:'writer_present'}));
  process.exit(78);
}
fs.mkdirSync(scratch,{recursive:true});
console.log(JSON.stringify(args.includes('--end')?{workspace,state:'complete'}:{workspace,base,session,env:{TMPDIR:scratch,TMP:scratch,TEMP:scratch,GP_TICKET:ticket,GP_WORKSPACE:workspace,GP_WORKSPACE_BASE:base}}));
`);
    const original = seed(e, 'Retained original');
    const alternate = seed(e, 'Other eligible work');
    e.env.ORIGINAL = original;
    const cli = certifiedDist(join(import.meta.dirname, '..'), 'cli.js');
    const kid = spawn(process.execPath, [...(cli ? [cli] : ['--import', 'tsx', REV_CLI]), 'run', 'w1'], {
      env: e.env, cwd: join(import.meta.dirname, '..'), stdio: 'ignore',
    });
    try {
      await waitFor(() => events(e, 'w1').includes(`workspace-deferred ${original}`));
      await waitFor(() => events(e, 'w1').includes('launch-idle'));
      expect(ticket(e, original)).toMatchObject({ status: 'open', assignee: 'builder' });
      expect(ticket(e, alternate).status).toBe('done');
      expect(journal(e, 'w1')).toEqual(expect.arrayContaining([expect.objectContaining({
        ticket_id: alternate, deferred_workspaces: [original],
      })]));
      const draws = join(e.home, 'draws');
      const originalDraw = `w1 ${original} ${join(e.home, original)}`;
      expect(readFileSync(draws, 'utf8').trim().split('\n')).toEqual([originalDraw, `w1 ${alternate} ${join(e.home, alternate)}`]);
      rmSync(join(e.home, 'busy'));
      await waitFor(() => readFileSync(draws, 'utf8').trim().split('\n').length === 3, 35_000);
      expect(readFileSync(draws, 'utf8').trim().split('\n')[2]).toBe(originalDraw);
      expect(readFileSync(join(e.home, original, 'kept'), 'utf8')).toBe('retained\n');
      await waitFor(() => ticket(e, original).status === 'done');
      expect(existsSync(join(e.home, 'state', 'w1', 'BLOCKED'))).toBe(false);
    } finally {
      kid.kill('SIGTERM');
      await exited(kid);
    }
  }, 90_000);

  it('two workers launched together each claim, are told, and finish a different ticket', async () => {
    // The sessions overlap on purpose: each waits until both have started, so
    // a pass here is two live sessions on one seat, not two in a row.
    const both = `${BOUND}; touch $REV_HOME/started-$REV_LOOP; for i in $(seq 100); do [ -f $REV_HOME/started-w1 ] && [ -f $REV_HOME/started-w2 ] && break; sleep 0.1; done; [ -f $REV_HOME/started-w1 ] && [ -f $REV_HOME/started-w2 ] && echo overlapped >> $REV_HOME/overlap; ${FINISH}`;
    const e = setup((h) => worker('w1', h, both) + worker('w2', h, both));
    const a = seed(e, 'First pool ticket');
    const b = seed(e, 'Second pool ticket');

    const kids = [runAsync(e, 'w1'), runAsync(e, 'w2')];
    await Promise.all(kids.map(exited));

    const bound = readFileSync(join(e.home, 'bound'), 'utf8').trim().split('\n').map((l) => l.split(' '));
    expect(bound).toHaveLength(2);
    expect(new Set(bound.map(([, t]) => t))).toEqual(new Set([a, b]));
    expect(new Set(bound.map(([w]) => w))).toEqual(new Set(['w1', 'w2']));
    expect(readFileSync(join(e.home, 'overlap'), 'utf8').trim().split('\n')).toHaveLength(2);
    expect(ticket(e, a).status).toBe('done');
    expect(ticket(e, b).status).toBe('done');
    for (const w of ['w1', 'w2']) {
      expect(events(e, w)).toMatch(/launch-claimed\s+claimed H-\d+/);
      expect(journal(e, w)).toEqual([expect.objectContaining({ phase: 'complete', claim: true, ticket_id: expect.stringMatching(/^H-\d+$/) })]);
    }
    // Helmo recorded each claim against the worker that took it: each worker
    // session touched exactly the ticket it was told.
    for (const [w, t] of bound) {
      const touched = (helm(e, ['actor-tickets', '--name', 'builder', '--session', `rev:${w}`, '--since-seq', '0']) as { tickets: { id: string }[] }).tickets;
      expect(touched.map((x) => x.id)).toEqual([t]);
    }
  });

  it('workers keep drawing ready work while an attended sitting holds a ticket in the seat\'s name', async () => {
    // The worker also tries to close the sitting's ticket, as a session that
    // read it from the seat's list might; Helmo's answer is recorded.
    const mock = `${BOUND}; node ${HELM_CLI} update --ticket "$SITTING" --note "closing" --status done --completion-category maintenance --completion-summary "Closed by a test fixture." --evidence-kind other --evidence-ref pool 2>> $REV_HOME/sitting-refusals; ${FINISH}`;
    const e = setup((h) => worker('w1', h, mock) + worker('w2', h, mock));
    const sitting = (helm(e, ['create', '--title', 'The sitting', '--body', 'attended', '--workstream', 'rev-test', '--type', 'ops', '--assignee', 'builder']) as { id: string }).id;
    execFileSync('node', [HELM_CLI, 'update', '--ticket', sitting, '--note', 'claimed at the desk', '--status', 'in_progress'], {
      env: { ...e.env, HELMO_ACTOR: '{"name":"builder","kind":"agent","model":"claude-fable-5","version":"claude-code-2.1.221"}' }, encoding: 'utf8',
    });
    const a = seed(e, 'Ready work A');
    const b = seed(e, 'Ready work B');
    e.env = { ...e.env, SITTING: sitting };

    const kids = [runAsync(e, 'w1'), runAsync(e, 'w2')];
    await Promise.all(kids.map(exited));

    const bound = readFileSync(join(e.home, 'bound'), 'utf8').trim().split('\n').map((l) => l.split(' ')[1]).sort();
    expect(bound).toEqual([a, b].sort());
    expect(ticket(e, a).status).toBe('done');
    expect(ticket(e, b).status).toBe('done');
    expect(ticket(e, sitting)).toEqual(expect.objectContaining({ status: 'in_progress', assignee: 'builder' }));
    expect(readFileSync(join(e.home, 'sitting-refusals'), 'utf8')).toMatch(/launch_assignment_conflict|session_claim_held/);
    for (const w of ['w1', 'w2']) {
      expect(events(e, w)).toMatch(new RegExp(`seat-shared\\s+${sitting} held in this name by an attended session`));
      expect(events(e, w)).not.toMatch(/seat-held/);
    }
  });

  it('a worker that finds the only ticket taken idles without spending a session', async () => {
    const slow = `${BOUND}; sleep 1; ${FINISH}`;
    const e = setup((h) => worker('w1', h, slow) + worker('w2', h, slow));
    const only = seed(e, 'The only ticket');

    const kids = [runAsync(e, 'w1'), runAsync(e, 'w2')];
    await Promise.all(kids.map(exited));

    expect(readFileSync(join(e.home, 'bound'), 'utf8').trim().split('\n')).toHaveLength(1);
    expect(ticket(e, only).status).toBe('done');
    const idle = ['w1', 'w2'].filter((w) => /launch-idle\s+nothing ready to claim/.test(events(e, w)));
    expect(idle).toHaveLength(1);
    expect(events(e, idle[0]!)).not.toMatch(/run-start/);
  });

  it('charges the metered session to the claimed ticket, not to one the worker filed and touched more', () => {
    // The worker claims A, files B with several notes (so B is its most-touched
    // ticket), and finishes A. A carries the session; the note names B.
    const fileB = `B=$(node ${HELM_CLI} create --title "Residual found while working" --body residual --workstream rev-test --type ops | node -e "process.stdin.on('data',d=>console.log(JSON.parse(d).id))"); for n in 1 2 3; do node ${HELM_CLI} update --ticket $B --note "residual note $n"; done; echo $B > $REV_HOME/filed`;
    const e = setup((h) => worker('w1', h, `${BOUND}; ${fileB}; ${FINISH}; echo "rev-mock-usage tokens=4200 cost_usd=0.42"`) + worker('w2', h, 'true'));
    const a = seed(e, 'Claimed work');
    execFileSync('npx', ['tsx', REV_CLI, 'run', 'w1', '--count', '1'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });

    const b = readFileSync(join(e.home, 'filed'), 'utf8').trim();
    const touched = (helm(e, ['actor-tickets', '--name', 'builder', '--session', 'rev:w1', '--since-seq', '0']) as { tickets: { id: string }[] }).tickets;
    expect(touched[0]!.id).toBe(b);
    const spent = (id: string) => helm(e, ['get', id]) as { tokens_total: number; cost_usd_total: number };
    expect(spent(a).tokens_total).toBe(4200);
    expect(spent(a).cost_usd_total).toBeCloseTo(0.42);
    expect(spent(b).tokens_total).toBe(0);
    expect(events(e, 'w1')).toMatch(new RegExp(`spend\\s+iter=1 ticket=${a} tokens=4200 cost=0\\.42`));
    const store = new Store(e.db);
    try {
      const notes = (store.getEvents(a) as { payload: { note?: string } }[]).map((ev) => ev.payload.note ?? '');
      expect(notes.join('\n')).toContain(`session also touched ${b}`);
    } finally { store.close?.(); }
  });

  it('files a halted worker\'s escalation under the ticket it stopped on, so it inherits that ticket\'s project (H-2070)', () => {
    const e = setup((h) => worker('w1', h, `${BOUND}; exit 1`) + worker('w2', h, 'true'));
    const id = seed(e, 'Work under a Ship Next item', 'R-41');
    for (let i = 0; i < 3 && !existsSync(join(e.home, 'state', 'w1', 'BLOCKED')); i++) {
      try { execFileSync('npx', ['tsx', REV_CLI, 'run', 'w1', '--count', '1'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }); } catch { /* a blocked run exits non-zero */ }
    }
    const escalated = events(e, 'w1').match(/escalated\s+ticket=(H-\d+)/)?.[1];
    expect(escalated, events(e, 'w1')).toBeTruthy();
    const esc = helm(e, ['get', escalated!]) as { project: string | null; deps: { outgoing: { to_id: string; type: string }[] } };
    expect(esc.project).toBe('R-41');
    expect(esc.deps.outgoing).toContainEqual(expect.objectContaining({ to_id: id, type: 'parent' }));
  });

  it('keeps unfinished work with its worker, and that worker\'s next launch resumes it', () => {
    // The first session works the ticket and stops mid-way, leaving it in
    // progress; the second finds it handed back to it, not to the queue.
    const resume = `${BOUND}; printf '%s' "$REV_PROMPT" > $REV_HOME/prompt-$(wc -l < $REV_HOME/bound | tr -d ' '); node ${HELM_CLI} update --ticket "$(cat $REV_HOME/related)" --note "related proof from assigned worker" --body-append "Related proof." || exit 2; [ -f $REV_HOME/second ] || { node ${HELM_CLI} update --ticket $T --note "partial progress"; exit 1; }; ${FINISH}`;
    const e = setup((h) => worker('w1', h, resume) + worker('w2', h, 'true'));
    const id = seed(e, 'Unfinished work');
    const related = seed(e, 'Related record');
    writeFileSync(join(e.home, 'related'), related);
    const store = new Store(e.db);
    try { store.linkTickets({ name: 'seeder', kind: 'agent', model: 't', version: '0' }, id, related, 'relates', 'add'); }
    finally { store.close(); }
    const run = () => execFileSync('npx', ['tsx', REV_CLI, 'run', 'w1', '--count', '1'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });

    run();
    expect(ticket(e, id)).toMatchObject({ status: 'in_progress', assignee: 'builder' });
    expect(events(e, 'w1')).toMatch(new RegExp(`claim-kept\\s+${id} session ended failure; the next launch resumes it`));
    expect(events(e, 'w1')).not.toMatch(/claim-released/);
    // The session's own note was accepted, so its identity carried the
    // generation Helmo bound the claim to.
    expect(events(e, 'w1')).not.toMatch(/execution_claim_held/);

    writeFileSync(join(e.home, 'second'), '');
    run();
    expect(ticket(e, id).status).toBe('done');
    expect(ticket(e, related)).toMatchObject({ status: 'open', body: 'pool workRelated proof.Related proof.' });
    expect(events(e, 'w1')).toMatch(new RegExp(`launch-claimed\\s+resumed ${id}`));
    expect(readFileSync(join(e.home, 'bound'), 'utf8').trim().split('\n')).toEqual([`w1 ${id}`, `w1 ${id}`]);
    const resumedPrompt = readFileSync(join(e.home, 'prompt-2'), 'utf8');
    expect(resumedPrompt).toContain(`Rev has resumed ticket ${id}`);
    expect(resumedPrompt).toContain(`Your workspace is ${join(e.home, 'w1')}`);
    expect(readFileSync(join(e.home, 'prompt-1'), 'utf8')).not.toContain('Rev has resumed');
    // An ordinary claim may be set back to open while it waits, and
    // no claimed prompt asks for an iteration-sized split or a plan closure.
    for (const n of ['1', '2']) {
      const p = readFileSync(join(e.home, `prompt-${n}`), 'utf8');
      expect(p).toContain(`link that blocker and set ${id} back to open`);
      expect(p).toContain('Split a ticket only into independently useful deliverables');
      expect(p).not.toContain('close the parent as a plan');
      expect(p).toContain('Choose the method and carry out the related work needed to finish it');
      expect(p).toContain('Standing approvals carry through execution; ask again only for uncovered scope');
      expect(p).toContain('Do not claim or start another assignment');
      expect(p).not.toContain('do not claim, start or change any other ticket');
      expect(p).not.toContain('use host execution or');
    }
  });

  it.each(['denied process observation', 'nested sandbox initialization'])('parks a resumed ordinary claim for %s and draws independent work next launch (GP H-2566)', (capability) => {
    // No process observation or model launch is needed for the prompt and
    // Store contract. The full launch cases elsewhere retain that coverage.
    const dir = mkdtempSync(join(tmpdir(), 'capability-claim-'));
    const store = new Store(join(dir, 'fixture.db'));
    const seeder = { name: 'seeder', kind: 'agent' as const, model: 'fixture', version: '0' };
    const worker = { name: 'builder', kind: 'agent' as const, model: 'fixture', version: '0', session: 'rev:w1', generation: 'launch-1' };
    const task = (title: string) => store.createTicket(seeder, { title, body: 'Acceptance remains unproved.', workstream: 'fixture', type: 'ops' });
    const claim = (actor: typeof worker) => store.launchClaim(actor, 'fixture', 'builder', actor.generation);
    try {
      const id = task('Acceptance needs unavailable capability').id;
      expect(claim(worker)).toMatchObject({ claimed: true, ticket_id: id });
      const independent = task('Independent ready work').id;
      const resumed = { ...worker, generation: 'launch-2' };
      expect(claim(resumed)).toMatchObject({ ticket_id: id, resumed: true });
      for (const isResumed of [false, true]) {
        const args = { ticket: id, worker: 'rev:w1', seat: 'builder', cwd: dir, resumed: isResumed };
        const p = claimedWorkPrompt({ ...args, workflowBound: false });
        expect(p).toContain(isResumed ? `Rev has resumed ticket ${id}` : `Rev has already claimed ticket ${id}`);
        expect(p).toContain('by default, leave unfinished work in progress');
        expect(p).not.toContain('it stays with this worker until it is finished');
        expect(p).toContain('record the concrete obstacle, who can clear it and the clearing event');
        expect(p).not.toContain('capacity_hold');
        expect(p).toContain('end this session');
        expect(p).toContain('Do not claim or start another assignment');
        expect(p).toContain('updating directly linked work records that no other worker holds');
        expect(p).toContain('Standing approvals carry through execution');
        expect(p).toContain('first try supported alternatives within existing grants');
        expect(p).toContain('do not mark acceptance proved, grant yourself access, bypass a refusal');
        expect(p).not.toContain('use host execution or');
        const gated = claimedWorkPrompt({ ...args, workflowBound: true });
        expect(gated).not.toContain('back to open');
        expect(gated).not.toContain('with capacity_hold');
        expect(gated).toContain('This claim is workflow-bound: retain it in progress even when a prerequisite is unavailable');
      }
      const obstacle = { reason: capability, resume_when: `A supported launch supplies ${capability} verification` };
      expect(() => store.updateTicket(resumed, { ticket_id: id, capacity_hold: { reason: capability, provenance: 'legacy', reconsider_when: 'later' }, note: 'Premature hold' })).toThrow(/retired/);
      expect(() => store.updateTicket({ ...resumed, session: 'rev:w2' }, { ticket_id: id, status: 'open', obstacle, note: 'Foreign release' })).toThrow(/execution_claim_held/);
      store.updateTicket(resumed, { ticket_id: id, status: 'open', obstacle, note: 'Acceptance unproved; next step: verify in a capable supported launch.' });
      expect(() => store.updateTicket(resumed, { ticket_id: id, obstacle: null, note: 'Retired launch must not resume work' })).toThrow(/stale_generation/);
      expect(store.getTicket(id)).toMatchObject({ status: 'open', assignee: 'builder', obstacle, evidence: [], completion_account: null });
      expect(claim({ ...worker, generation: 'launch-3' })).toMatchObject({ claimed: true, ticket_id: independent });
      expect(store.getTicket(id)).toMatchObject({ status: 'open', assignee: 'builder', obstacle });
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('a worker idle on a kept claim wakes when another seat writes on it, and only then', async () => {
    // A review note on a kept claim must wake its idle owner without a reload.
    const kept = `${BOUND}; if [ -f $REV_HOME/go ]; then ${FINISH}; elif [ ! -f $REV_HOME/noted ]; then touch $REV_HOME/noted; node ${HELM_CLI} update --ticket $T --note "candidate ready; waiting for review"; fi`;
    const e = setup((h) => worker('w1', h, kept, 'idle_floor_s = 0\n') + worker('w2', h, 'true'));
    const id = seed(e, 'Kept claim waiting on review');
    const child = spawn(process.execPath, ['--import', 'tsx', REV_CLI, 'run', 'w1'], { env: e.env, cwd: join(import.meta.dirname, '..'), stdio: ['ignore', 'ignore', 'pipe'] });
    let err = ''; child.stderr!.on('data', (d) => { err += String(d); });
    try {
      await waitFor(() => /run-end\s+iter=1 .*action=idle/.test(events(e, 'w1'))).catch(() => { throw new Error(events(e, 'w1') + err); });
      expect(events(e, 'w1')).toMatch(new RegExp(`claim-kept\\s+${id} session ended ok`));
      expect(ticket(e, id)).toMatchObject({ status: 'in_progress', assignee: 'builder' });
      // Main already resumes a fresh keep once on its own claim edge; after
      // that the worker idles on its own exhaust: many polls, no wake.
      await waitFor(() => /run-end\s+iter=2 .*action=idle/.test(events(e, 'w1'))).catch(() => { throw new Error(events(e, 'w1') + err); });
      const settled = events(e, 'w1');
      await new Promise((r) => setTimeout(r, 1500));
      expect(events(e, 'w1')).toBe(settled);

      writeFileSync(join(e.home, 'go'), '');
      helm(e, ['update', '--ticket', id, '--note', 'Reviewer PASS recorded; your next step is unblocked.']);
      await waitFor(() => ticket(e, id).status === 'done').catch(() => { throw new Error(events(e, 'w1') + err); });
      expect(events(e, 'w1').slice(settled.length)).toMatch(new RegExp(`wake\\s+since=\\d+ ready=0\\n.*launch-claimed\\s+resumed ${id}`));
      expect(readFileSync(join(e.home, 'bound'), 'utf8').trim().split('\n').at(-1)).toBe(`w1 ${id}`);
    } finally {
      child.kill('SIGTERM');
      await exited(child);
    }
  });

  const retryRuntime = certifiedDist(join(import.meta.dirname, '..'), 'cli.js');
  const retryEntry = retryRuntime ? [retryRuntime] : ['--import', 'tsx', REV_CLI];
  const retryIdlePath = (e: Env) => join(e.home, 'state', 'w1', 'IDLE');
  const retryIdleState = (e: Env) => existsSync(retryIdlePath(e)) ? readFileSync(retryIdlePath(e), 'utf8') : '';
  function retryIdleSettled(e: Env, id: string): boolean {
    // Let the initial claim edge settle before testing a quiet cursor.
    const idle = retryIdleState(e);
    if (!idle.includes(`claim-retry ${id} `)) return false;
    const since = idle.split('\n')[0]!;
    return helm(e, ['wake-check', '--workstream', 'rev-test', '--assignee', 'builder', '--since-seq', since]).newly_ready_count === 0
      && retryIdleState(e) === idle;
  }
  const expireClaimRetry = (path: string) => {
    const state = readFileSync(path, 'utf8');
    const expired = state.replace(/(claim-retry H-\d+ \d+ )\d+/, (_, prefix: string) => prefix + '0');
    expect(expired).not.toBe(state);
    writeFileSync(path, expired);
  };

  it('paces a retained ordinary claim with standing successors and retries the exact ticket without a Work event', async () => {
    const kept = `${BOUND}; if [ -f "$REV_HOME/go" ]; then ${FINISH}; fi`;
    const e = setup((h) => worker('w1', h, kept) + worker('w2', h, 'true'));
    const id = seed(e, 'Original work waiting on a local process');
    const next = seed(e, 'Ready successor');
    const idlePath = retryIdlePath(e);
    const child = spawn(process.execPath, [...retryEntry, 'run', 'w1'], { env: e.env, cwd: join(import.meta.dirname, '..'), stdio: ['ignore', 'ignore', 'pipe'] });
    let err = ''; child.stderr!.on('data', (d) => { err += String(d); });
    const idle = () => retryIdleState(e);
    const deadline = () => Number(idle().split('\n')[2]?.split(' ')[3]);
    try {
      await waitFor(() => retryIdleSettled(e, id));
      expect(helm(e, ['wake-check', '--assignee', 'builder'])).toMatchObject({
        ready_ids: [next], retryable_claims: [{ ticket_id: id, session: 'rev:w1' }],
      });
      expect(deadline() - Date.now()).toBeGreaterThan(100_000);
      const before = events(e, 'w1');
      await new Promise((r) => setTimeout(r, 600));
      expect(events(e, 'w1')).toBe(before);
      expect(before).not.toContain('silent-decline');
      expect(ticket(e, next).status).toBe('open');

      // Age only the fixture's local deadline. No Work event is written.
      expireClaimRetry(idlePath);
      await waitFor(() => idle().includes(`claim-retry ${id} 1 `));
      const retried = events(e, 'w1').slice(before.length);
      expect(retried).toMatch(new RegExp(`claim-retry\\s+${id}`));
      expect(retried).toMatch(new RegExp(`launch-claimed\\s+resumed ${id}`));
      expect(deadline() - Date.now()).toBeGreaterThan(220_000);
      expect(ticket(e, next).status).toBe('open');

      writeFileSync(join(e.home, 'go'), '');
      expireClaimRetry(idlePath);
      await waitFor(() => ticket(e, next).status === 'done');
      expect(ticket(e, id).status).toBe('done');
      expect(readFileSync(join(e.home, 'bound'), 'utf8').trim().split('\n').slice(-2)).toEqual([`w1 ${id}`, `w1 ${next}`]);
      console.log(`Retained claim rehearsal (${retryRuntime ? 'certified Runtime and Work' : 'source'}): original, paced retry, original, successor`);
      expect(events(e, 'w1').match(/claim-retry\s+H-\d+/g)).toHaveLength(2);
    } catch (error) {
      throw new Error(events(e, 'w1') + err, { cause: error });
    } finally {
      child.kill('SIGTERM');
      await exited(child);
    }
  });

  it.each(['STOP', 'HOLD', 'BLOCKED'])('a due retained-claim retry leaves %s in place', async (halt) => {
    const e = setup((h) => worker('w1', h, BOUND) + worker('w2', h, 'true'));
    const id = seed(e, 'Retained ordinary claim');
    const next = seed(e, 'Ready successor');
    const idlePath = retryIdlePath(e);
    const child = spawn(process.execPath, [...retryEntry, 'run', 'w1'], {
      env: e.env, cwd: join(import.meta.dirname, '..'), stdio: 'ignore',
    });
    const stopped = exited(child);
    try {
      await waitFor(() => retryIdleSettled(e, id));
      const control = join(e.home, 'state', 'w1', halt);
      writeFileSync(control, 'deliberate test halt\n');
      expireClaimRetry(idlePath);
      await waitFor(() => events(e, 'w1').includes(`reason=${halt}`));
      await stopped;
      expect(events(e, 'w1')).not.toMatch(/claim-retry\s+H-\d+/);
      expect(readFileSync(control, 'utf8')).toBe('deliberate test halt\n');
      expect(ticket(e, id).status).toBe('in_progress');
      expect(ticket(e, next).status).toBe('open');
    } finally {
      child.kill('SIGTERM');
      await stopped;
    }
  });

  it('an ordinary claim set back to open while it waits stays with the seat and frees the worker for ready work', () => {
    // A resumed claim blocked on a prerequisite held its worker, and the
    // only-ticket rule kept that worker off the prerequisite. Setting the claim
    // back to open keeps the seat's reservation and lets the next launch draw.
    const wait = `${BOUND}; if [ ! -f $REV_HOME/second ]; then node ${HELM_CLI} update --ticket $T --note "waiting on its prerequisite; next step recorded" --status open --not-before 2099-01-01; else ${FINISH}; fi`;
    const e = setup((h) => worker('w1', h, wait) + worker('w2', h, 'true'));
    const waiting = seed(e, 'Waits on a prerequisite');
    const prerequisite = seed(e, 'The prerequisite');
    const run = () => execFileSync('npx', ['tsx', REV_CLI, 'run', 'w1', '--count', '1'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });

    run();
    expect(ticket(e, waiting)).toMatchObject({ status: 'open', assignee: 'builder' });
    writeFileSync(join(e.home, 'second'), '');
    run();
    expect(readFileSync(join(e.home, 'bound'), 'utf8').trim().split('\n')).toEqual([`w1 ${waiting}`, `w1 ${prerequisite}`]);
    expect(ticket(e, prerequisite).status).toBe('done');
    expect(ticket(e, waiting)).toMatchObject({ status: 'open', assignee: 'builder' });
    expect((helm(e, ['list', '--status', 'awaiting_human']) as { tickets: unknown[] }).tickets).toHaveLength(0);
  });

  it('puts the claim back when the session never started', () => {
    const e = setup((h) => worker('w1', h, `${BOUND}; exit 78`) + worker('w2', h, 'true'));
    const id = seed(e, 'Launch that never ran');

    execFileSync('npx', ['tsx', REV_CLI, 'run', 'w1', '--count', '1'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });

    expect(ticket(e, id)).toMatchObject({ status: 'open', assignee: 'builder' });
    expect(events(e, 'w1')).toMatch(new RegExp(`claim-released\\s+${id} its session never started`));
  });

  it('a killed worker keeps its claim, holds its next launch while the dead launch\'s session runs, then resumes it, and the dead launch can write nothing', async () => {
    // The session outlives its SIGKILLed loop: it runs in its own process
    // group (H-1089). It waits for the test to let it go, then exits.
    const e = setup((h) => worker('w1', h, `${BOUND}; touch $REV_HOME/model-started; until [ -f $REV_HOME/release ]; do sleep 0.1; done`) + worker('w2', h, 'true'));
    const id = seed(e, 'Work interrupted by a crash');

    const child = runAsync(e, 'w1');
    await waitFor(() => existsSync(join(e.home, 'model-started')));
    expect(ticket(e, id).status).toBe('in_progress');
    const loopPid = Number(/loop-start\s+pid=(\d+)/.exec(events(e, 'w1'))![1]);
    const dead = journal(e, 'w1')[0]!['launch_id'] as string;
    const groupFile = readdirSync(join(e.home, 'state', 'w1', 'launches')).find((n) => n.endsWith('.group'))!;
    const group = Number(readFileSync(join(e.home, 'state', 'w1', 'launches', groupFile), 'utf8').trim());
    process.kill(loopPid, 'SIGKILL');
    child.kill('SIGKILL');
    await exited(child);
    const groupAlive = (): boolean => { try { process.kill(-group, 0); return true; } catch { return false; } };
    expect(groupAlive()).toBe(true);

    const restarted = runAsync(e, 'w1');
    try {
      // A restart while that session runs launches nothing for this worker,
      // and Helmo still holds the claim for the dead launch's generation.
      await waitFor(() => events(e, 'w1').includes('launch-session-running'));
      await new Promise((r) => setTimeout(r, 1500)); // several polls at 0.1s
      let log = events(e, 'w1');
      expect(log).toMatch(new RegExp(`launch-session-running\\s+${dead} session group ${group} is still running`));
      expect(log).not.toMatch(/launch-claimed\s+resumed/);
      expect(log).not.toMatch(/claim-kept/);
      expect(readFileSync(join(e.home, 'bound'), 'utf8').trim().split('\n')).toEqual([`w1 ${id}`]);
      expect(journal(e, 'w1').find((j) => j['launch_id'] === dead)!['phase']).toBe('dispatching');
      expect(restarted.exitCode).toBeNull();

      // Once it ends, the same process settles the dead launch and resumes.
      writeFileSync(join(e.home, 'release'), '');
      await exited(restarted);
      expect(groupAlive()).toBe(false);
      log = events(e, 'w1');
      expect(log).toMatch(/launch-session-ended/);
      expect(log).toMatch(new RegExp(`claim-kept\\s+${id} recovered dispatching`));
      expect(log).toMatch(/launch-quarantined.*recovered dispatching/);
      expect(log).toMatch(new RegExp(`launch-claimed\\s+resumed ${id}`));
      expect(log).not.toMatch(/claim-released/);
      expect(readFileSync(join(e.home, 'bound'), 'utf8').trim().split('\n')).toEqual([`w1 ${id}`, `w1 ${id}`]);
    } finally {
      writeFileSync(join(e.home, 'release'), '');
      restarted.kill('SIGKILL');
    }
    // A child of the dead launch that outlived it writes as that generation,
    // which the resume retired.
    let refused = '';
    try {
      execFileSync('node', [HELM_CLI, 'update', '--ticket', id, '--note', 'late write'], {
        env: { ...e.env, HELMO_ACTOR: JSON.stringify({ name: 'builder', kind: 'agent', model: 't', version: '0', session: 'rev:w1', generation: dead }) }, encoding: 'utf8', stdio: 'pipe',
      });
    } catch (err) { refused = String((err as { stderr?: string }).stderr); }
    expect(refused).toMatch(/stale_generation/);
  });

  it('a replayed launch id whose claim has since been resumed is refused and never reads as a claim to dispatch on', () => {
    const e = setup((h) => worker('w1', h, 'true') + worker('w2', h, 'true'));
    const id = seed(e, 'Work whose first launch was replayed');
    const before = process.env['REV_HOME'];
    process.env['REV_HOME'] = e.home;
    let roster: ReturnType<typeof loadRoster>;
    try { roster = loadRoster(); } finally { if (before === undefined) delete process.env['REV_HOME']; else process.env['REV_HOME'] = before; }
    const l = roster.loops['w1']!;

    expect(launchClaim(roster.global, l, 'rev:w1:1:1:1')).toMatchObject({ act: 'launch', how: 'claimed', ticketId: id });
    // The same id asked again while it still holds the claim answers the same
    // receipt: that is how an uncertain reply is reconciled.
    expect(launchClaim(roster.global, l, 'rev:w1:1:1:1')).toMatchObject({ act: 'launch', how: 'claimed', ticketId: id });
    expect(launchClaim(roster.global, l, 'rev:w1:1:2:2')).toMatchObject({ act: 'launch', how: 'claimed', ticketId: id, resumed: true });
    const stale = launchClaim(roster.global, l, 'rev:w1:1:1:1');
    expect(stale).toMatchObject({ act: 'deny', how: 'stale', ticketId: null });
    expect(stale.reason).toMatch(/launch_claim_stale/);
    expect(ticket(e, id).status).toBe('in_progress');
  });

  it('a claim whose reply was lost is reconciled by asking again under the same launch id', () => {
    // The store commits the claim; the reply never reaches Rev (H-686).
    const home = mkdtempSync(join(tmpdir(), 'rev-pool-lost-'));
    const proxy = join(home, 'lossy-helmo.mjs');
    writeFileSync(proxy, `import { existsSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
const r = spawnSync(process.execPath, [${JSON.stringify(HELM_CLI)}, ...args], { stdio: ['inherit', 'pipe', 'inherit'], env: process.env });
const lost = process.env.REV_HOME + '/reply-lost';
if (args[0] === 'launch-claim' && !existsSync(lost)) {
  writeFileSync(lost, args[args.indexOf('--launch-id') + 1]);
  process.stderr.write('ETIMEDOUT: reply lost after commit\\n');
  process.exit(1);
}
process.stdout.write(r.stdout);
process.exit(r.status ?? 1);
`);
    const e = setup((h) => worker('w1', h, `${BOUND}; ${FINISH}`) + worker('w2', h, 'true'), proxy);
    const id = seed(e, 'Claim whose reply was lost');

    // One iteration: waiting on the unanswered claim spends none, and its own
    // write is not motion, so an idle worker would never ask again.
    execFileSync('npx', ['tsx', REV_CLI, 'run', 'w1', '--count', '1'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });

    const lostId = readFileSync(join(e.home, 'reply-lost'), 'utf8');
    const log = events(e, 'w1');
    expect(log).toMatch(new RegExp(`launch-denied\\s+launch claim could not be asked: ETIMEDOUT.*; asking again as ${lostId}`));
    expect(log).toMatch(new RegExp(`claim-reconciled\\s+${lostId} answered claimed ${id}`));
    expect(log).toMatch(new RegExp(`launch-claimed\\s+claimed ${id}`));
    expect(log).not.toMatch(/resumed/);
    expect(ticket(e, id).status).toBe('done');
    expect(readFileSync(join(e.home, 'bound'), 'utf8').trim().split('\n')).toEqual([`w1 ${id}`]);
    // One launch identity end to end: the lost one, settled by its session.
    expect(journal(e, 'w1')).toEqual([expect.objectContaining({ launch_id: lostId, ticket_id: id, phase: 'complete', claim: true })]);
  });

  function roster(e: Env): ReturnType<typeof loadRoster> {
    const before = process.env['REV_HOME'];
    process.env['REV_HOME'] = e.home;
    try { return loadRoster(); } finally { if (before === undefined) delete process.env['REV_HOME']; else process.env['REV_HOME'] = before; }
  }
  function intent(e: Env, loop: string, launchId: string): void {
    const before = process.env['REV_HOME'];
    process.env['REV_HOME'] = e.home;
    try { recordLaunchIntent(loop, launchId, { claim: true }); } finally { if (before === undefined) delete process.env['REV_HOME']; else process.env['REV_HOME'] = before; }
  }

  it('a restart replays a claim its dead process asked but never heard, rather than settling it and resuming under a new id', () => {
    const e = setup((h) => worker('w1', h, `${BOUND}; ${FINISH}`) + worker('w2', h, 'true'));
    const id = seed(e, 'Claim asked before a crash');
    const r = roster(e);
    const dead = 'rev:w1:999:1:1';
    intent(e, 'w1', dead);
    expect(launchClaim(r.global, r.loops['w1']!, dead)).toMatchObject({ how: 'claimed', ticketId: id });

    execFileSync('npx', ['tsx', REV_CLI, 'run', 'w1', '--count', '1'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });

    const log = events(e, 'w1');
    expect(log).toMatch(new RegExp(`claim-reconciled\\s+${dead} answered claimed ${id}`));
    expect(log).not.toMatch(/claim-kept|launch-quarantined|resumed/);
    expect(ticket(e, id).status).toBe('done');
    expect(journal(e, 'w1')).toEqual([expect.objectContaining({ launch_id: dead, ticket_id: id, phase: 'complete' })]);
  });

  it('an unanswered claim that has since moved on is settled as stale and the launch takes a fresh id', () => {
    const e = setup((h) => worker('w1', h, `${BOUND}; ${FINISH}`) + worker('w2', h, 'true'));
    const id = seed(e, 'Claim resumed before its reply was reconciled');
    const r = roster(e);
    const lost = 'rev:w1:999:1:1';
    intent(e, 'w1', lost);
    expect(launchClaim(r.global, r.loops['w1']!, lost)).toMatchObject({ how: 'claimed', ticketId: id });
    // A later generation of this worker took the claim forward, retiring the lost one.
    expect(launchClaim(r.global, r.loops['w1']!, 'rev:w1:999:2:2')).toMatchObject({ how: 'claimed', ticketId: id, resumed: true });

    execFileSync('npx', ['tsx', REV_CLI, 'run', 'w1', '--count', '1'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });

    const log = events(e, 'w1');
    expect(log).toMatch(new RegExp(`claim-reconciled\\s+${lost} launch ${lost} can no longer claim: launch_claim_stale`));
    expect(log).toMatch(new RegExp(`launch-claimed\\s+resumed ${id}`));
    expect(ticket(e, id).status).toBe('done');
    const entries = journal(e, 'w1');
    expect(entries.find((j) => j['launch_id'] === lost)).toMatchObject({ phase: 'quarantined' });
    expect(entries.filter((j) => j['launch_id'] !== lost)).toEqual([expect.objectContaining({ ticket_id: id, phase: 'complete' })]);
  });

  describe('a workflow-bound claim (H-687)', () => {
    const run = (e: Env) => execFileSync('npx', ['tsx', REV_CLI, 'run', 'w1', '--count', '1'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });

    it('refuses atomic capability parking for workflow-bound work (GP H-2566)', () => {
      const e = setup((h) => worker('w1', h, 'true'));
      const id = seedWorkflow(e, 'Workflow acceptance remains bound');
      const actor = { name: 'builder', kind: 'agent' as const, model: 'fixture', version: '0', session: 'rev:w1', generation: 'fixture-workflow' };
      const store = new Store(e.db);
      try {
        expect(store.launchClaim(actor, 'rev-test', 'builder', actor.generation)).toMatchObject({ claimed: true, ticket_id: id });
        expect(() => store.updateTicket(actor, { ticket_id: id, status: 'open', capacity_hold: { reason: 'unavailable', provenance: 'fixture', reconsider_when: 'capable launch' }, note: 'Must not park workflow claim' })).toThrow(/Ticket Hold is retired/);
        expect(store.getTicket(id)).toMatchObject({ status: 'in_progress', capacity_hold: null });
        expect(attemptState(e)).toBe('running');
      } finally { store.close(); }
    });

    it('keeps an unfinished claim unquarantined, and its next launch resumes and revalidates it by the launch its admission belongs to', () => {
      const e = setup((h) => worker('w1', h, `${BOUND}; printf '%s' "$REV_PROMPT" > $REV_HOME/prompt-wf; [ -f $REV_HOME/second ] || exit 1; ${FINISH}`) + worker('w2', h, 'true'));
      const id = seedWorkflow(e, 'Gated work left unfinished');

      run(e);
      expect(ticket(e, id)).toMatchObject({ status: 'in_progress', assignee: 'builder' });
      expect(attemptState(e)).toBe('running');
      expect(events(e, 'w1')).not.toMatch(/launch-quarantined/);
      expect(events(e, 'w1')).toMatch(new RegExp(`claim-kept\\s+${id} session ended failure`));

      writeFileSync(join(e.home, 'second'), '');
      run(e);
      const log = events(e, 'w1');
      expect(log).toMatch(new RegExp(`launch-claimed\\s+resumed ${id} admitted as `));
      // Revalidation by this launch's own id would refuse: the admission is
      // the first launch's.
      expect(log).not.toMatch(/failed pre-dispatch revalidation|post-session revalidation failed/);
      expect(ticket(e, id).status).toBe('done');
      expect(journal(e, 'w1').map((j) => j['phase']).sort()).toEqual(['complete', 'quarantined']);
      // Its admission is spent, so it is never told to set the claim back to open.
      expect(readFileSync(join(e.home, 'prompt-wf'), 'utf8')).toContain(`Rev has resumed ticket ${id}`);
      expect(readFileSync(join(e.home, 'prompt-wf'), 'utf8')).not.toContain('back to open');
      expect(readFileSync(join(e.home, 'prompt-wf'), 'utf8')).not.toContain('then apply capacity_hold');
      expect(readFileSync(join(e.home, 'prompt-wf'), 'utf8')).toContain('This claim is workflow-bound: retain it in progress even when a prerequisite is unavailable');
    });

    it('keeps a claim whose session never started, because its launch admission is spent', () => {
      const e = setup((h) => worker('w1', h, `${BOUND}; exit 78`) + worker('w2', h, 'true'));
      const id = seedWorkflow(e, 'Gated launch that never ran');

      run(e);
      expect(ticket(e, id)).toMatchObject({ status: 'in_progress', assignee: 'builder' });
      expect(events(e, 'w1')).toMatch(new RegExp(`claim-kept\\s+${id} its session never started; workflow-bound`));
      expect(events(e, 'w1')).not.toMatch(/claim-released/);
      expect(attemptState(e)).toBe('running');
    });

    it('a held claim whose authority has gone goes to the human, and the worker draws its next ticket', () => {
      const e = setup((h) => worker('w1', h, `${BOUND}; [ -f $REV_HOME/second ] || exit 1; ${FINISH}`) + worker('w2', h, 'true'));
      const id = seedWorkflow(e, 'Gated work whose review is withdrawn');
      run(e);
      expect(ticket(e, id).status).toBe('in_progress');
      const store = new Store(e.db, undefined, REVIEWER);
      try { store.recordWorkflowDecision({ id: 'revoke-1', requirement_id: 'technical', manifest_id: 'manifest-a', verdict: 'revocation', revokes_decision_id: 'pass-1', source: 'review:2' }); }
      finally { store.close?.(); }
      const next = seed(e, 'Ordinary work behind it');

      writeFileSync(join(e.home, 'second'), '');
      run(e);
      expect(events(e, 'w1')).toMatch(new RegExp(`launch-claimed\\s+claimed ${next}`));
      expect(ticket(e, next).status).toBe('done');
      expect(helm(e, ['get', id])).toMatchObject({ status: 'open', needs_human: true });
    });

    it('a killed worker\'s workflow claim is not quarantined at restart, and the restart resumes it', async () => {
      const e = setup((h) => worker('w1', h, `${BOUND}; touch $REV_HOME/model-started; [ -f $REV_HOME/release ] && ${FINISH}; until [ -f $REV_HOME/release ]; do sleep 0.1; done`) + worker('w2', h, 'true'));
      const id = seedWorkflow(e, 'Gated work interrupted by a crash');

      const child = runAsync(e, 'w1');
      await waitFor(() => existsSync(join(e.home, 'model-started')));
      const loopPid = Number(/loop-start\s+pid=(\d+)/.exec(events(e, 'w1'))![1]);
      process.kill(loopPid, 'SIGKILL');
      child.kill('SIGKILL');
      await exited(child);
      writeFileSync(join(e.home, 'release'), '');

      const restarted = runAsync(e, 'w1');
      try { await exited(restarted); } finally { restarted.kill('SIGKILL'); }
      const log = events(e, 'w1');
      expect(log).toMatch(new RegExp(`claim-kept\\s+${id} recovered dispatching`));
      expect(attemptState(e)).not.toBe('quarantined');
      expect(log).toMatch(new RegExp(`launch-claimed\\s+resumed ${id} admitted as `));
      expect(ticket(e, id).status).toBe('done');
    });
  });

  it('claims only inside its project lane', () => {
    const e = setup((h) => worker('w1', h, `${BOUND}; ${FINISH}`, 'project = "R-lane"\n') + worker('w2', h, 'true'));
    const outside = seed(e, 'Outside the lane');
    const inside = seed(e, 'Inside the lane', 'R-lane');

    execFileSync('npx', ['tsx', REV_CLI, 'run', 'w1', '--count', '1'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });

    expect(readFileSync(join(e.home, 'bound'), 'utf8').trim()).toBe(`w1 ${inside}`);
    expect(ticket(e, outside).status).toBe('open');
  });

  it('four workers in ONE project each claim only their allowlisted ticket, overlap, and write only their own checkout (H-671)', async () => {
    // Every session writes its output into its own cwd, then waits until all
    // four have started: a pass is four live sessions at once, never a queue.
    const four = `${BOUND}; echo "$T" > out-$REV_LOOP; touch $REV_HOME/started-$REV_LOOP; for i in $(seq 200); do n=$(ls $REV_HOME | grep -c '^started-'); [ "$n" -ge 4 ] && break; sleep 0.1; done; [ "$(ls $REV_HOME | grep -c '^started-')" -ge 4 ] && echo "$REV_LOOP" >> $REV_HOME/overlap; ${FINISH}`;
    const lane = (t: string) => `project = "R-31"\ntickets = ["${t}"]\n`;
    // Ids are minted in order, so the allowlists can name them before seeding.
    const ids = ['H-2', 'H-3', 'H-4', 'H-5'];
    const e = setup((h) => ['w1', 'w2', 'w3', 'w4'].map((w, i) => worker(w, h, four, lane(ids[i]!))).join(''));
    // The decoy is first in the project's queue and in no allowlist.
    const decoy = seed(e, 'Nobody may take this', 'R-31', 0);
    const seeded = ['product', 'harness', 'design', 'voice'].map((t) => seed(e, t, 'R-31', 2));
    expect([decoy, ...seeded]).toEqual(['H-1', ...ids]);

    // Launched in reverse, so no worker is helped by arriving first.
    await Promise.all(['w4', 'w3', 'w2', 'w1'].map((w) => runAsync(e, w)).map(exited));

    const bound = Object.fromEntries(readFileSync(join(e.home, 'bound'), 'utf8').trim().split('\n').map((l) => l.split(' ')));
    expect(bound).toEqual({ w1: 'H-2', w2: 'H-3', w3: 'H-4', w4: 'H-5' });
    expect(readFileSync(join(e.home, 'overlap'), 'utf8').trim().split('\n').sort()).toEqual(['w1', 'w2', 'w3', 'w4']);
    for (const [i, w] of ['w1', 'w2', 'w3', 'w4'].entries()) {
      expect(readdirSync(join(e.home, w))).toEqual([`out-${w}`]);
      expect(readFileSync(join(e.home, w, `out-${w}`), 'utf8').trim()).toBe(ids[i]);
      expect(ticket(e, ids[i]!).status).toBe('done');
    }
    expect(ticket(e, decoy).status).toBe('open');
  });

  it('the role\'s worker with no allowlist leaves a lane\'s ticket to its owner (H-671)', () => {
    const e = setup((h) => worker('w1', h, `${BOUND}; ${FINISH}`) + worker('w2', h, 'true', 'tickets = ["H-1"]\n'));
    const lane = seed(e, 'Owned by the w2 lane', 'R-31', 0);
    const general = seed(e, 'Anyone may take this', 'R-31', 2);
    expect(lane).toBe('H-1');

    execFileSync('npx', ['tsx', REV_CLI, 'run', 'w1', '--count', '1'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });

    expect(readFileSync(join(e.home, 'bound'), 'utf8').trim()).toBe(`w1 ${general}`);
    expect(ticket(e, lane).status).toBe('open');
  });

  it('a worker whose allowlist holds nothing ready idles, leaving the project\'s other work alone (H-671)', () => {
    const e = setup((h) => worker('w1', h, `${BOUND}; ${FINISH}`, 'project = "R-31"\ntickets = ["H-99"]\n') + worker('w2', h, 'true'));
    const other = seed(e, 'Another lane\'s ticket', 'R-31');

    execFileSync('npx', ['tsx', REV_CLI, 'run', 'w1', '--count', '1'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });

    expect(existsSync(join(e.home, 'bound'))).toBe(false);
    expect(events(e, 'w1')).toMatch(/launch-idle\s+nothing ready to claim/);
    expect(ticket(e, other).status).toBe('open');
  });

  it('a store that ignores the allowlist is refused once, and the ticket it handed over is put back (H-671)', () => {
    // The receipt is an answer, so it must not be re-asked forever as if the
    // reply had been lost — this run used to spin at the poll interval.
    const home = mkdtempSync(join(tmpdir(), 'rev-pool-wide-'));
    const proxy = join(home, 'wide-helmo.mjs');
    writeFileSync(proxy, `import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
const at = args.indexOf('--tickets');
if (at >= 0) args.splice(at, 2);
const r = spawnSync(process.execPath, [${JSON.stringify(HELM_CLI)}, ...args], { stdio: 'inherit', env: process.env });
process.exit(r.status ?? 1);
`);
    const e = setup((h) => worker('w1', h, `touch $REV_HOME/session-launched`, 'tickets = ["H-99"]\n') + worker('w2', h, 'true'), proxy);
    const id = seed(e, 'Outside the allowlist');

    execFileSync('npx', ['tsx', REV_CLI, 'run', 'w1', '--count', '1'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..'), timeout: 30_000 });

    expect(existsSync(join(e.home, 'session-launched'))).toBe(false);
    expect(events(e, 'w1')).toMatch(new RegExp(`launch-denied\\s+Helmo's claim receipt for \\S+ did not match this worker; released ${id}`));
    expect(events(e, 'w1')).not.toMatch(/claim-reconciled/);
    expect(ticket(e, id).status).toBe('open');
  });

  it('refuses to launch against a store with no launch-claim, leaving the ticket untouched', () => {
    // An installation that predates the command answers with its usage text.
    const home = mkdtempSync(join(tmpdir(), 'rev-pool-old-'));
    const proxy = join(home, 'old-helmo.mjs');
    writeFileSync(proxy, `import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args[0] === 'launch-claim') { process.stderr.write('usage: helmo-cli <command> [flags]\\n'); process.exit(1); }
const r = spawnSync(process.execPath, [${JSON.stringify(HELM_CLI)}, ...args], { stdio: 'inherit', env: process.env });
process.exit(r.status ?? 1);
`);
    const e = setup((h) => worker('w1', h, `touch $REV_HOME/session-launched`) + worker('w2', h, 'true'), proxy);
    const id = seed(e, 'Must not be raced');

    execFileSync('npx', ['tsx', REV_CLI, 'run', 'w1', '--count', '1'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });

    expect(existsSync(join(e.home, 'session-launched'))).toBe(false);
    expect(events(e, 'w1')).toMatch(/launch-denied\s+this store has no launch-claim command/);
    expect(ticket(e, id).status).toBe('open');
  });
});

// Lanes: a ticket's lane routes it to the worker serving that lane,
// with no allowlist to edit and no restart. Files the way Orchestrator does,
// through helm-cli, after the workers are already running.
describe('lane workers on one seat', { timeout: 90000 }, () => {
  function seedLane(e: Env, title: string, lane: string | null, priority = 2, by = 'seeder'): string {
    return (JSON.parse(execFileSync('node', [HELM_CLI, 'create', '--title', title, '--body', 'lane work', '--workstream', 'rev-test', '--type', 'ops',
      '--priority', String(priority), ...(lane ? ['--lane', lane] : [])], {
      env: { ...e.env, HELMO_ACTOR: JSON.stringify({ name: by, kind: 'agent', model: 't', version: '0' }) }, encoding: 'utf8',
    })) as { id: string }).id;
  }
  const runOnce = (e: Env, loop: string) =>
    execFileSync('npx', ['tsx', REV_CLI, 'run', loop, '--count', '1'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });
  const swap = (e: Env, from: string, to: string) => {
    const path = join(e.home, 'roster.toml');
    const before = readFileSync(path, 'utf8');
    expect(before).toContain(from);
    writeFileSync(path, before.replace(from, to));
  };

  it('claims a lane ticket filed after its worker went idle on the next poll, then a child the session filed mid-run', async () => {
    // Orchestrator files a child while the parent's session is still at work,
    // work that became ready mid-session must be taken by the
    // next claim, not lost.
    const child = `${BOUND}; if [ "$T" = "H-2" ]; then touch $REV_HOME/mid; for i in $(seq 200); do [ -f $REV_HOME/child-filed ] && break; sleep 0.1; done; fi; ${FINISH}`;
    const e = setup((h) => worker('w1', h, child, 'lane = "frontend"\n') + worker('w2', h, 'true'));
    const general = seedLane(e, 'General work, first in the queue', null, 0);
    const proc = spawn(process.execPath, ['--import', 'tsx', REV_CLI, 'run', 'w1', '--count', '3'], { env: e.env, cwd: join(import.meta.dirname, '..'), stdio: 'ignore' });
    try {
      await waitFor(() => /launch-idle\s+nothing ready to claim/.test(events(e, 'w1')));
      const filed = Date.now();
      const lane = seedLane(e, 'Frontend work', 'frontend');
      await waitFor(() => existsSync(join(e.home, 'bound')) && readFileSync(join(e.home, 'bound'), 'utf8').includes(lane));
      const delayMs = Date.now() - filed;
      console.log(`lane claim: ${lane} filed after w1 idled, bound in ${delayMs} ms (poll_seconds 0.1)`);
      expect(delayMs).toBeLessThan(15_000);
      await waitFor(() => existsSync(join(e.home, 'mid')));
      expect(seedLane(e, 'Child filed mid-session', 'frontend')).toBe('H-3');
      writeFileSync(join(e.home, 'child-filed'), '');
      await exited(proc);
      expect(readFileSync(join(e.home, 'bound'), 'utf8').trim().split('\n')).toEqual([`w1 ${lane}`, 'w1 H-3']);
      expect(ticket(e, 'H-3').status).toBe('done');
      expect(ticket(e, general).status).toBe('open');
    } finally { proc.kill(); }
  });

  it('runs two lanes and the general worker at once, each on its own work, in its own checkout', async () => {
    const three = `${BOUND}; echo "$T" > out-$REV_LOOP; touch $REV_HOME/started-$REV_LOOP; for i in $(seq 200); do [ "$(ls $REV_HOME | grep -c '^started-')" -ge 3 ] && break; sleep 0.1; done; [ "$(ls $REV_HOME | grep -c '^started-')" -ge 3 ] && echo "$REV_LOOP" >> $REV_HOME/overlap; ${FINISH}`;
    const e = setup((h) => worker('w1', h, three, 'lane = "frontend"\n') + worker('w2', h, three, 'lane = "backend"\n') + worker('w3', h, three));
    const prep = seedLane(e, 'frontend work', 'frontend', 3);
    const backend = seedLane(e, 'backend work', 'backend', 3);
    const general = seedLane(e, 'general work', null, 3);
    // Higher priority lane work in a lane nobody serves: everyone leaves it.
    const orphan = seedLane(e, 'a lane with no worker', 'mobile', 0);

    await Promise.all(['w3', 'w2', 'w1'].map((w) => runAsync(e, w)).map(exited));

    const bound = Object.fromEntries(readFileSync(join(e.home, 'bound'), 'utf8').trim().split('\n').map((l) => l.split(' ')));
    expect(bound).toEqual({ w1: prep, w2: backend, w3: general });
    expect(readFileSync(join(e.home, 'overlap'), 'utf8').trim().split('\n').sort()).toEqual(['w1', 'w2', 'w3']);
    for (const w of ['w1', 'w2', 'w3']) expect(readdirSync(join(e.home, w))).toEqual([`out-${w}`]);
    expect(ticket(e, orphan).status).toBe('open');

    const status = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    expect(status.loops.map((l: { loop: string; lane: string | null }) => [l.loop, l.lane])).toEqual([['w1', 'frontend'], ['w2', 'backend'], ['w3', null]]);
    expect(status.unserved_lanes).toEqual([{ ticket: orphan, seat: 'builder', lane: 'mobile', reason: "no builder worker serves lane 'mobile'" }]);
    const human = execFileSync('npx', ['tsx', REV_CLI, 'status'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });
    expect(human).toContain('LANES: frontend=w1  backend=w2');
    expect(human).toContain(`UNSERVED LANE WORK: ${orphan} (builder, lane mobile) — no builder worker serves lane 'mobile'`);
  });

  it('reports ready reserved work when every eligible worker is unavailable', () => {
    const e = setup((h) => worker('w1', h, 'true', 'lane = "frontend"\n') + worker('w2', h, 'true'));
    const id = seedLane(e, 'Reserved frontend work', 'frontend');
    execFileSync('node', [HELM_CLI, 'update', '--ticket', id, '--handoff-to', 'builder', '--note', 'route to builder'], {
      env: { ...e.env, HELMO_ACTOR: JSON.stringify({ name: 'router', kind: 'agent', model: 't', version: '0' }) }, encoding: 'utf8',
    });

    const status = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    expect(status.unavailable_seats).toEqual([{
      ticket: id,
      seat: 'builder',
      reason: 'w1 is halted',
      action: 'coordinator must restore an eligible builder worker or reroute the ticket',
    }]);
    expect(status.stalled_work).toEqual([expect.objectContaining({
      id: `unavailable_seat:${id}`, ticket: id, checks: 1,
    })]);
    const repeated = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    expect(repeated.stalled_work).toEqual([expect.objectContaining({
      id: `unavailable_seat:${id}`, ticket: id, checks: 2,
    })]);
    expect(repeated.stalled_work[0].first_observed_at).toBe(status.stalled_work[0].first_observed_at);
    const human = execFileSync('npx', ['tsx', REV_CLI, 'status'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });
    expect(human).toContain(`UNAVAILABLE SEAT WORK: ${id} (builder) — w1 is halted; coordinator must restore an eligible builder worker or reroute the ticket`);

    writeFileSync(join(e.home, 'state', 'w1', 'HOLD'), 'deliberate\n');
    const held = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    expect(held.unavailable_seats).toEqual([]);
    expect(held.stalled_work).toEqual([]);

    rmSync(join(e.home, 'state', 'w1', 'HOLD'));
    writeFileSync(join(e.home, 'state', 'w1', 'RUNNING'), `${process.pid}\n`);
    const waiting = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    expect(waiting.ready_without_progress).toEqual([expect.objectContaining({ ticket: id, seat: 'builder' })]);
    expect(waiting.stalled_work).toEqual([expect.objectContaining({
      id: `ready_without_progress:${id}`, ticket: id, checks: 1,
    })]);
    const stillWaiting = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    expect(stillWaiting.stalled_work).toEqual([expect.objectContaining({
      id: `ready_without_progress:${id}`, ticket: id, checks: 2,
    })]);

    rmSync(join(e.home, 'state', 'w1', 'RUNNING'));
    runOnce(e, 'w1');
    expect(ticket(e, id).status).toBe('in_progress');
    expect(journal(e, 'w1')).toHaveLength(1);
    const resumed = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    expect(resumed.ready_without_progress).toEqual([]);
    expect(resumed.stalled_work).toEqual([]);
  });

  it('reads ready work queued behind a worker running another launch as waiting, not a stall (H-2905)', async () => {
    const e = setup((h) => worker('w1', h, 'true') + worker('w2', h, 'true'));
    const id = seed(e, 'Queued behind a busy worker');
    execFileSync('node', [HELM_CLI, 'update', '--ticket', id, '--handoff-to', 'builder', '--note', 'route to builder'], {
      env: { ...e.env, HELMO_ACTOR: JSON.stringify({ name: 'router', kind: 'agent', model: 't', version: '0' }) }, encoding: 'utf8',
    });
    const status = () => JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    const human = () => execFileSync('npx', ['tsx', REV_CLI, 'status'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });
    // w1 is live and mid-launch on other work: its dispatched session is a
    // real process group that is still running.
    const session = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
    try {
      const launchId = 'rev:w1:1:1:1';
      const dir = join(e.home, 'state', 'w1', 'launches');
      mkdirSync(dir, { recursive: true });
      const entry = join(dir, `${createHash('sha256').update(launchId).digest('hex')}.json`);
      const at = new Date().toISOString();
      writeFileSync(entry, JSON.stringify({ format: 1, phase: 'dispatching', launch_id: launchId, intent_at: at, dispatching_at: at, claim: true, ticket_id: 'H-other' }));
      writeFileSync(`${entry}.group`, `${session.pid}\n`);
      writeFileSync(join(e.home, 'state', 'w1', 'RUNNING'), `${process.pid}\n`);
      mkdirSync(join(e.home, 'state', 'w2'), { recursive: true });
      writeFileSync(join(e.home, 'state', 'w2', 'HOLD'), 'deliberate\n');

      const queued = status();
      expect(queued.ready_without_progress).toEqual([]);
      expect(queued.stalled_work).toEqual([]);
      expect(human()).not.toContain('READY WITHOUT PROGRESS');

      // A free sibling beside the busy worker makes the same ticket a stall,
      // and only the free worker is named as eligible.
      rmSync(join(e.home, 'state', 'w2', 'HOLD'));
      writeFileSync(join(e.home, 'state', 'w2', 'RUNNING'), `${process.pid}\n`);
      const beside = status();
      expect(beside.ready_without_progress).toEqual([expect.objectContaining({ ticket: id, seat: 'builder', reason: `${id} remains in the complete ready backlog while w2 is eligible` })]);
      expect(beside.stalled_work).toEqual([expect.objectContaining({ id: `ready_without_progress:${id}`, checks: 1 })]);

      // Once w1's session has ended, its unsettled entry no longer binds it.
      rmSync(join(e.home, 'state', 'w2', 'RUNNING'));
      writeFileSync(join(e.home, 'state', 'w2', 'HOLD'), 'deliberate\n');
      const reaped = new Promise((done) => session.once('exit', done));
      process.kill(-session.pid!, 'SIGKILL');
      await reaped;
      const ended = status();
      expect(ended.ready_without_progress).toEqual([expect.objectContaining({ ticket: id, seat: 'builder', reason: `${id} remains in the complete ready backlog while w1 is eligible` })]);
    } finally {
      try { process.kill(-session.pid!, 'SIGKILL'); } catch { /* ended */ }
    }
  });

  it('clears the stall once the only eligible worker is bound to a live ticket (H-2905)', async () => {
    const hold = `${BOUND}; touch $REV_HOME/started; for i in $(seq 600); do [ -f $REV_HOME/finish ] && break; sleep 0.1; done; ${FINISH}`;
    // w2 makes this a pool, whose launches are claimed before dispatch, and is
    // never started: w1 is the only eligible worker.
    const e = setup((h) => worker('w1', h, hold) + worker('w2', h, hold));
    const first = seed(e, 'The ticket being worked');
    const status = () => JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    const running = join(e.home, 'state', 'w1', 'RUNNING');
    mkdirSync(join(e.home, 'state', 'w1'), { recursive: true });
    writeFileSync(running, `${process.pid}\n`);
    expect(status().stalled_work).toEqual([expect.objectContaining({ id: `ready_without_progress:${first}` })]);

    rmSync(running);
    const loop = runAsync(e, 'w1');
    try {
      await waitFor(() => existsSync(join(e.home, 'started')));
      const next = seed(e, 'The ticket queued behind it');
      expect(ticket(e, first).status).toBe('in_progress');
      expect(ticket(e, next).status).toBe('open');
      const busy = status();
      expect(busy.ready_without_progress).toEqual([]);
      expect(busy.stalled_work).toEqual([]);
    } finally {
      writeFileSync(join(e.home, 'finish'), '');
      await exited(loop);
    }
  }, 60_000);

  it('counts only a launch in flight as bound work (H-2905)', () => {
    const e = setup((h) => worker('w1', h, 'true'));
    const id = seed(e, 'Ready beside a journal entry');
    const state = join(e.home, 'state', 'w1');
    mkdirSync(join(state, 'launches'), { recursive: true });
    writeFileSync(join(state, 'RUNNING'), `${process.pid}\n`);
    const launch_id = `rev:w1:${process.pid}:1:1`;
    const at = new Date().toISOString();
    const file = join(state, 'launches', `${createHash('sha256').update(launch_id).digest('hex')}.json`);
    const stalled = (entry: object) => {
      writeFileSync(file, JSON.stringify({ format: 1, launch_id, intent_at: at, claim: true, ...entry }));
      const out = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
      return out.ready_without_progress.map((gap: { ticket: string }) => gap.ticket);
    };
    const admitted = { phase: 'admitted', ticket_id: 'H-other' };
    const dispatched = { phase: 'dispatching', ticket_id: 'H-other', dispatching_at: at };

    expect(stalled(admitted)).toEqual([]);
    // Dispatched, its workspace still being prepared: no session group yet.
    expect(stalled(dispatched)).toEqual([]);
    // A claim Helmo never answered binds nothing, however long it is retried.
    expect(stalled({ phase: 'intent' })).toEqual([id]);
    expect(stalled({ ...dispatched, session: { ended_at: at } })).toEqual([id]);
    expect(stalled({ phase: 'complete', ticket_id: 'H-other' })).toEqual([id]);
    writeFileSync(join(state, 'IDLE'), '1\nnothing ready\n');
    expect(stalled(admitted)).toEqual([id]);
  }, 60_000);

  it('requires every same-seat worker to be unavailable and confirms the episode by the second check', () => {
    const e = setup((h) => worker('w1', h, 'true') + worker('w2', h, 'true'));
    const id = seed(e, 'Shared-seat work');
    execFileSync('node', [HELM_CLI, 'update', '--ticket', id, '--handoff-to', 'builder', '--note', 'route to builder'], {
      env: { ...e.env, HELMO_ACTOR: JSON.stringify({ name: 'router', kind: 'agent', model: 't', version: '0' }) }, encoding: 'utf8',
    });
    mkdirSync(join(e.home, 'state', 'w2'), { recursive: true });
    writeFileSync(join(e.home, 'state', 'w2', 'RUNNING'), `${process.pid}\n`);

    const drawable = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    expect(drawable.unavailable_seats).toEqual([]);
    expect(drawable.stalled_work).toEqual([expect.objectContaining({ id: `ready_without_progress:${id}`, checks: 1 })]);

    rmSync(join(e.home, 'state', 'w2', 'RUNNING'));
    const first = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    const confirmed = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    expect(first.stalled_work).toEqual([expect.objectContaining({ id: `unavailable_seat:${id}`, checks: 1 })]);
    expect(confirmed.stalled_work).toEqual([expect.objectContaining({ id: `unavailable_seat:${id}`, checks: 2 })]);
    expect(confirmed.stalled_work[0].first_observed_at).toBe(first.stalled_work[0].first_observed_at);
    for (const workerName of ['w1', 'w2']) expect(existsSync(join(e.home, 'state', workerName, 'launches'))).toBe(false);
  });

  it('keeps Work and Runtime deliberate holds out of stalled-work episodes', () => {
    const e = setup((h) => worker('w1', h, 'true'));
    const store = new Store(e.db);
    try {
      const actor = { name: 'router', kind: 'agent' as const, model: 't', version: '0' };
      store.createTicket(actor, { title: 'Date gate', body: 'wait', workstream: 'rev-test', type: 'ops', assignee: 'builder', not_before: '2099-01-01' });
      store.createTicket(actor, { title: 'Human wait', body: 'wait', workstream: 'rev-test', type: 'ops', assignee: 'builder', needs_human: 'Two minutes to make the fixture decision.' });
      const held = store.createTicket(actor, { title: 'Capacity hold', body: 'wait', workstream: 'rev-test', type: 'ops', assignee: 'builder' });
      legacyHoldUpdate(store, actor, { ticket_id: held.id, note: 'hold', capacity_hold: { reason: 'fixture hold', provenance: 'fixture', reconsider_when: 'fixture ends' } });
    } finally { store.close?.(); }

    for (const control of ['STOP', 'HOLD', 'PARKED', 'SEAT_HELD']) {
      const dir = join(e.home, 'state', 'w1');
      mkdirSync(dir, { recursive: true });
      for (const name of ['STOP', 'HOLD', 'PARKED', 'SEAT_HELD', 'RUNNING']) rmSync(join(dir, name), { force: true });
      if (control === 'PARKED' || control === 'SEAT_HELD') writeFileSync(join(dir, 'RUNNING'), `${process.pid}\n`);
      writeFileSync(join(dir, control), 'deliberate fixture control\n');
      const status = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
      expect(status.stalled_work).toEqual([]);
      expect(existsSync(join(dir, 'launches'))).toBe(false);
    }
  });

  it('observes a final blocker release across restart and admits only one worker in the race', async () => {
    const e = setup((h) => worker('w1', h, `${BOUND}; ${FINISH}`) + worker('w2', h, `${BOUND}; ${FINISH}`));
    const store = new Store(e.db);
    let blocker: string;
    let waiting: string;
    try {
      blocker = store.createTicket({ name: 'seeder', kind: 'agent', model: 't', version: '0' }, {
        title: 'Final prerequisite', body: 'blocks the delivery', workstream: 'rev-test', type: 'ops', assignee: 'builder',
      }).id;
      waiting = store.createTicket({ name: 'router', kind: 'agent', model: 't', version: '0' }, {
        title: 'Released delivery', body: 'runs after the final prerequisite', workstream: 'rev-test', type: 'ops', assignee: 'builder',
        deps: [{ to: blocker, type: 'blocks' }],
      }).id;
    } finally { store.close?.(); }

    const blocked = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    expect(blocked.ready_without_progress).not.toEqual(expect.arrayContaining([expect.objectContaining({ ticket: waiting })]));
    expect(blocked.stalled_work).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: `ready_without_progress:${waiting}` })]));

    execFileSync('node', [HELM_CLI, 'update', '--ticket', blocker, '--note', 'final prerequisite complete', '--status', 'done', '--completion-category', 'maintenance', '--completion-summary', 'The final prerequisite is complete.', '--evidence-kind', 'other', '--evidence-ref', 'fixture'], {
      env: { ...e.env, HELMO_ACTOR: JSON.stringify({ name: 'builder', kind: 'agent', model: 't', version: '0' }) }, encoding: 'utf8',
    });
    for (const workerName of ['w1', 'w2']) writeFileSync(join(e.home, 'state', workerName, 'RUNNING'), `${process.pid}\n`);
    const observed = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    expect(observed.ready_without_progress).toEqual([expect.objectContaining({ ticket: waiting, seat: 'builder' })]);
    expect(observed.stalled_work).toEqual([expect.objectContaining({ id: `ready_without_progress:${waiting}`, checks: 1 })]);

    const restarted = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    expect(restarted.stalled_work).toEqual([expect.objectContaining({ id: `ready_without_progress:${waiting}`, checks: 2 })]);
    expect(restarted.stalled_work[0].first_observed_at).toBe(observed.stalled_work[0].first_observed_at);

    for (const workerName of ['w1', 'w2']) rmSync(join(e.home, 'state', workerName, 'RUNNING'));
    await Promise.all([runAsync(e, 'w1'), runAsync(e, 'w2')].map(exited));
    expect(ticket(e, waiting).status).toBe('done');
    expect(readFileSync(join(e.home, 'bound'), 'utf8').trim().split('\n')).toEqual([expect.stringMatching(new RegExp(`^w[12] ${waiting}$`))]);
    expect(['w1', 'w2'].filter((workerName) => journal(e, workerName).some((entry) => entry.ticket_id === waiting))).toHaveLength(1);

    const progressed = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    expect(progressed.ready_without_progress).toEqual([]);
    expect(progressed.stalled_work).toEqual([]);
  });

  it('reports a self-filed reservation as a triage hold, not launchable work', () => {
    const e = setup((h) => worker('w1', h, 'true'));
    const created = JSON.parse(execFileSync('node', [HELM_CLI, 'create', '--title', 'Builder discovery', '--body', 'needs second eyes', '--workstream', 'rev-test', '--type', 'ops', '--assignee', 'builder'], {
      env: { ...e.env, HELMO_ACTOR: JSON.stringify({ name: 'builder', kind: 'agent', model: 't', version: '0', session: 'rev:w1' }) }, encoding: 'utf8',
    })) as { id: string };

    const status = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    expect(status.ready_without_progress).toEqual([]);
    expect(status.self_triage).toEqual([expect.objectContaining({ ticket: created.id, seat: 'builder' })]);
    expect(status.stalled_work).toEqual([expect.objectContaining({ id: `self_triage:${created.id}`, checks: 1 })]);
    const repeated = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    expect(repeated.stalled_work).toEqual([expect.objectContaining({ id: `self_triage:${created.id}`, checks: 2 })]);
    expect(repeated.stalled_work[0].first_observed_at).toBe(status.stalled_work[0].first_observed_at);

    const human = execFileSync('npx', ['tsx', REV_CLI, 'status'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });
    expect(human).toContain(`SELF-TRIAGE HOLD: ${created.id} (builder)`);
    expect(ticket(e, created.id)).toMatchObject({ status: 'open', assignee: 'builder' });
    expect(existsSync(join(e.home, 'state', 'w1', 'launches'))).toBe(false);
  });

  it('reports unreadable stalled-work state as unknown without replacing it', () => {
    const e = setup((h) => worker('w1', h, 'true'));
    const episodeFile = join(e.home, 'state', 'supervisor', 'stalled-work.json');
    mkdirSync(join(e.home, 'state', 'supervisor'), { recursive: true });
    writeFileSync(episodeFile, '{not-json\n');

    const status = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    expect(status.stalled_work).toBeNull();
    expect(readFileSync(episodeFile, 'utf8')).toBe('{not-json\n');
    const human = execFileSync('npx', ['tsx', REV_CLI, 'status'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });
    expect(human).toContain('STALL EPISODES: unreadable — prior observation state could not be reconciled');
  });

  it('reports review and integration reservations that no configured worker can draw', () => {
    const e = setup((h) => worker('w1', h, 'true', 'project = "R-44"\n') + worker('w2', h, 'true', 'project = "R-45"\n'));
    const review = (helm(e, ['create', '--title', 'Independent review', '--body', 'review the candidate', '--workstream', 'review', '--type', 'review', '--assignee', 'reviewer']) as { id: string }).id;
    const integration = seed(e, 'Integrate the candidate', 'R-43');
    execFileSync('node', [HELM_CLI, 'update', '--ticket', integration, '--handoff-to', 'builder', '--note', 'hand the candidate to its integration owner'], {
      env: { ...e.env, HELMO_ACTOR: JSON.stringify({ name: 'router', kind: 'agent', model: 't', version: '0' }) }, encoding: 'utf8',
    });

    const status = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    expect(status.unavailable_seats).toEqual(expect.arrayContaining([
      {
        ticket: review,
        seat: 'reviewer',
        reason: 'reviewer has no configured worker',
        action: 'coordinator must configure the reviewer seat or reroute the ticket',
      },
      {
        ticket: integration,
        seat: 'builder',
        reason: 'no builder worker is configured for its scope',
        action: 'coordinator must repair the builder routing or reroute the ticket',
      },
    ]));
    expect(status.stalled_work).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: `unavailable_seat:${review}`, checks: 1 }),
      expect.objectContaining({ id: `unavailable_seat:${integration}`, checks: 1 }),
    ]));
    const repeated = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
    expect(repeated.stalled_work).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: `unavailable_seat:${review}`, checks: 2 }),
      expect.objectContaining({ id: `unavailable_seat:${integration}`, checks: 2 }),
    ]));
    for (const episode of status.stalled_work) {
      expect(repeated.stalled_work.find((candidate: { id: string }) => candidate.id === episode.id)?.first_observed_at).toBe(episode.first_observed_at);
    }
    expect(ticket(e, review)).toMatchObject({ status: 'open', assignee: 'reviewer' });
    expect(ticket(e, integration)).toMatchObject({ status: 'open', assignee: 'builder' });
    for (const worker of ['w1', 'w2']) expect(existsSync(join(e.home, 'state', worker, 'launches'))).toBe(false);
  });

  it('leaves a current release handoff with the human and detects it when the handoff becomes stale', () => {
    const e = setup((h) => worker('w1', h, 'true'));
    const store = new Store(e.db);
    const writer = { name: 'builder', kind: 'agent' as const, model: 't', version: '0' };
    const proof = { name: 'proof', kind: 'agent' as const, model: 't', version: '0' };
    const ward = { name: 'ward', kind: 'agent' as const, model: 't', version: '0' };
    const ref = `helmo@${'a'.repeat(40)}`;
    try {
      const technical = store.createTicket({ name: 'router', kind: 'agent', model: 't', version: '0' }, {
        title: 'Release candidate', body: 'accepted release', workstream: 'rev-test', type: 'build', assignee: 'builder',
      });
      const clearance = store.createTicket(writer, {
        title: 'Clear release', body: 'independent clearance', workstream: 'security', type: 'review', assignee: 'ward',
      });
      const technicalCompletion = store.recordProductCompletion(writer, {
        ticket_id: technical.id, artifacts: [{ ref, author: 'builder' }], note: 'candidate',
      }).completion!;
      const technicalVerdict = store.recordAcceptanceVerdict(proof, {
        ticket_id: technical.id, refs: [ref], verdict: 'pass', note: 'passes',
      }).verdict!;
      const clearanceCompletion = store.recordProductCompletion(writer, {
        ticket_id: clearance.id, artifacts: [{ ref, author: 'builder' }], note: 'candidate',
      }).completion!;
      const clearanceVerdict = store.recordAcceptanceVerdict(ward, {
        ticket_id: clearance.id, refs: [ref], verdict: 'pass', note: 'clear',
      }).verdict!;
      store.updateTicket(ward, {
        ticket_id: clearance.id, note: 'clearance complete', status: 'done',
        completion_account: { category: 'review', summary: 'The fixture release passed independent clearance.' },
        evidence: [{ kind: 'other', ref: 'fixture', role: 'review' }],
      });
      store.recordReleaseHandoff(writer, {
        ticket_id: technical.id,
        manifest_sha256: 'b'.repeat(64), manifest: { refs: [ref] },
        technical_ticket: technical.id, technical_completion_seq: technicalCompletion.seq,
        technical_verdict_seq: technicalVerdict.seq, technical_reviewer: 'proof',
        clearance_ticket: clearance.id, clearance_completion_seq: clearanceCompletion.seq,
        clearance_verdict_seq: clearanceVerdict.seq, clearance_reviewer: 'ward',
        gate_receipt: { path: '/tmp/gate.json', sha256: 'c'.repeat(64) },
        publisher_receipt: { path: '/tmp/publish.json', sha256: 'd'.repeat(64) },
        decision: 'Ten minutes deciding whether to accept the named material release risk.',
        why_human: 'material_risk_exception: A material risk exception is reserved to Operator.',
        sitting_with: 'builder',
      });
      mkdirSync(join(e.home, 'state', 'w1'), { recursive: true });
      writeFileSync(join(e.home, 'state', 'w1', 'RUNNING'), `${process.pid}\n`);

      const current = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
      expect(current.ready_without_progress).toEqual([]);
      expect(current.unavailable_seats).toEqual([]);
      expect(existsSync(join(e.home, 'state', 'w1', 'launches'))).toBe(false);

      store.recordProductCompletion(writer, {
        ticket_id: technical.id, artifacts: [{ ref: `helmo@${'e'.repeat(40)}`, author: 'builder' }], note: 'candidate moved',
      });
      const stale = JSON.parse(execFileSync('npx', ['tsx', REV_CLI, 'status', '--json'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') }));
      expect(stale.ready_without_progress).toEqual([expect.objectContaining({ ticket: technical.id, seat: 'builder' })]);
      expect(stale.stalled_work).toEqual([expect.objectContaining({ id: `ready_without_progress:${technical.id}`, checks: 1 })]);
      expect(store.getTicket(technical.id)).toMatchObject({ needs_human: false, release_handoff: { current: false } });
    } finally { store.close?.(); }
  });

  it('a worker swapped to a lane while it holds work launches nothing and releases nothing; restoring its allowlist resumes it', () => {
    const keep = `${BOUND}; [ -f $REV_HOME/second ] || { node ${HELM_CLI} update --ticket $T --note "partial progress"; exit 1; }; ${FINISH}`;
    const e = setup((h) => worker('w1', h, keep, 'tickets = ["H-1"]\n') + worker('w2', h, 'true'));
    const id = seedLane(e, 'Held across the swap', null);
    runOnce(e, 'w1');
    expect(ticket(e, id)).toMatchObject({ status: 'in_progress', assignee: 'builder' });

    swap(e, 'tickets = ["H-1"]', 'lane = "frontend"');
    writeFileSync(join(e.home, 'second'), '');
    runOnce(e, 'w1');
    expect(events(e, 'w1')).toMatch(new RegExp(`launch-denied\\s+holds ${id} \\(lane none\\) outside this worker's scope \\(lane frontend\\)`));
    expect(readFileSync(join(e.home, 'bound'), 'utf8').trim().split('\n')).toEqual([`w1 ${id}`]);
    expect(ticket(e, id)).toMatchObject({ status: 'in_progress', assignee: 'builder' });
    expect(events(e, 'w1')).not.toMatch(/claim-released/);
    const status = execFileSync('npx', ['tsx', REV_CLI, 'status'], { env: e.env, encoding: 'utf8', cwd: join(import.meta.dirname, '..') });
    expect(status).toContain(`HELD OUT OF SCOPE: w1 holds ${id} (lane none) outside this worker's scope (lane frontend)`);

    swap(e, 'lane = "frontend"', 'tickets = ["H-1"]');
    runOnce(e, 'w1');
    expect(events(e, 'w1')).toMatch(new RegExp(`launch-claimed\\s+resumed ${id}`));
    expect(ticket(e, id).status).toBe('done');
    expect(existsSync(join(e.home, 'state', 'w1', 'OUT_OF_SCOPE'))).toBe(false);
  });

  it('cuts a worker over behind the barrier: a held listed ticket cannot be relaned; after release, relane and swap, the next poll takes new lane work', () => {
    // First session stops mid-way holding H-1; the second puts it down at a
    // natural stop with its continuation note.
    const stopThenRelease = `${BOUND}; if [ -f $REV_HOME/release ]; then node ${HELM_CLI} update --ticket $T --status open --note "Natural stop: branch codex/x; next step the parser" >/dev/null; else node ${HELM_CLI} update --ticket $T --note "partial progress" >/dev/null; exit 1; fi`;
    const e = setup((h) => worker('w1', h, stopThenRelease, 'tickets = ["H-1", "H-2"]\n') + worker('w2', h, `${BOUND}; ${FINISH}`));
    const held = seedLane(e, 'Listed and held', null, 1);
    const listed = seedLane(e, 'Listed, not held', null, 2);
    runOnce(e, 'w1');
    expect(ticket(e, held).status).toBe('in_progress');

    // 3.1: the barrier is not met, and Helmo refuses the relane outright.
    const relane = (id: string) => execFileSync('node', [HELM_CLI, 'update', '--ticket', id, '--note', 'cutover to lanes', '--lane', 'frontend'], {
      env: { ...e.env, HELMO_ACTOR: JSON.stringify({ name: 'orchestrator', kind: 'orchestrator', model: 't', version: '0' }) }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(() => relane(held)).toThrow(/lane cannot change/);

    writeFileSync(join(e.home, 'release'), '');
    runOnce(e, 'w1');
    expect(ticket(e, held).status).toBe('open');
    // 3.3 then 3.4: relane every listed ticket, swap the config.
    relane(held); relane(listed);
    swap(e, 'tickets = ["H-1", "H-2"]', 'lane = "frontend"');
    // The general worker sees none of the relaned work.
    runOnce(e, 'w2');
    expect(events(e, 'w2')).toMatch(/launch-idle\s+nothing ready to claim/);
    // A ticket filed after the swap, routed by lane alone, is the next claim.
    const fresh = seedLane(e, 'Filed after the cutover', 'frontend', 0);
    swap(e, 'if [ -f $REV_HOME/release ]', 'if false');
    writeFileSync(join(e.home, 'roster.toml'), readFileSync(join(e.home, 'roster.toml'), 'utf8'));
    runOnce(e, 'w1');
    const bound = readFileSync(join(e.home, 'bound'), 'utf8').trim().split('\n');
    expect(bound.at(-1)).toBe(`w1 ${fresh}`);
    expect(events(e, 'w1')).toMatch(/launch-claimed\s+claimed H-3/);
  });
});
