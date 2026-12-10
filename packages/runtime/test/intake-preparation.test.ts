import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildIntakeResult, intakePreparationPass, validateEnvelope } from '../src/intake-preparation.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function envelope(version = 1, start = '2026-10-01T16:00:00Z') {
  const e = { version, orgId: 'org_1', projectId: 'project_1', orgSlug: 'test-org', projectSlug: 'test-project',
    bookingId: 'booking_1', scheduledStart: start, signupDocument: '# Synthetic signup\n', attemptId: `attempt_${version}`,
    leaseExpiresAt: '2026-10-01T15:30:00Z', attemptCount: version };
  return { ...e, identity: hash([e.orgId, e.projectId, e.bookingId, e.scheduledStart].join('\0')), signupSha256: hash(e.signupDocument) };
}

function staged() {
  return { artifactRef: `goodplumb@${'a'.repeat(40)}`, signupSha256: envelope().signupSha256,
    promptSha256: 'b'.repeat(64), artifactProof: { commit: 'x', signup: 'x', prompt: 'x', trees: {} } };
}

function harness(responses: Array<[number, unknown]>) {
  const calls: Array<{ action: string; body: Record<string, unknown>; headers: Headers }> = [];
  const request = async (input: string | URL | Request, init?: RequestInit) => {
    const [status, body] = responses.shift()!;
    calls.push({ action: new URL(String(input)).pathname.split('/').pop()!, body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) });
    return new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  return { calls, request: request as typeof fetch };
}

function options(request: typeof fetch, assign = (_body: string) => 'H-test', assignmentStatus = (_ticketId: string) => 'in_progress') {
  const root = mkdtempSync(join(tmpdir(), 'rev-intake-'));
  return { origin: 'https://example.test', checkout: root, stateFile: join(root, '.state.json'), resultFile: join(root, '.result.json'), request, assign, assignmentStatus, secret: () => 'NOT_A_REAL_SECRET' };
}

describe('intake preparation executor', () => {
  it('rejects a hash-valid signup attached to another occurrence', () => {
    const e = envelope();
    expect(() => validateEnvelope({ ...e, scheduledStart: '2026-10-02T16:00:00Z' })).toThrow(/does not bind/);
    expect(() => validateEnvelope({ ...e, signupDocument: '# changed\n' })).toThrow(/signup document/);
  });

  it('claims delayed work once, writes exact source and heartbeats the same attempt', async () => {
    const h = harness([[200, envelope()], [200, { leaseExpiresAt: 'later' }]]);
    const o = options(h.request);
    expect(await intakePreparationPass(o)).toBe('claimed');
    expect(readFileSync(join(o.checkout, 'clients/test-org/projects/test-project/signup.md'), 'utf8')).toBe('# Synthetic signup\n');
    expect(await intakePreparationPass(o)).toBe('heartbeat');
    expect(h.calls.map((c) => c.action)).toEqual(['claim', 'heartbeat']);
    expect(h.calls[1]!.body).toMatchObject({ identity: envelope().identity, attemptId: 'attempt_1' });
    expect(h.calls.every((c) => c.headers.get('x-gp-signature')?.match(/^[0-9a-f]{64}$/))).toBe(true);
  });

  it('preserves the first project and shared legacy input while another project prepares and replays', async () => {
    const second = { ...envelope(), projectId: 'project_2', projectSlug: 'second-project', signupDocument: '# Second project\n' };
    second.identity = hash([second.orgId, second.projectId, second.bookingId, second.scheduledStart].join('\0'));
    second.signupSha256 = hash(second.signupDocument);
    const h = harness([[200, envelope()], [200, { state: 'ready' }], [200, second], [200, {}]]);
    const o = options(h.request);
    mkdirSync(join(o.checkout, 'clients/test-org'), { recursive: true });
    const shared = join(o.checkout, 'clients/test-org/signup.md');
    writeFileSync(shared, '# Legacy input\n');
    await intakePreparationPass(o);
    const firstPath = join(o.checkout, 'clients/test-org/projects/test-project/signup.md');
    const before = hash(readFileSync(firstPath, 'utf8'));
    writeFileSync(o.resultFile, JSON.stringify(staged()));
    expect(await intakePreparationPass(o)).toBe('completed');
    expect(await intakePreparationPass(o)).toBe('claimed');
    expect(await intakePreparationPass(o)).toBe('heartbeat');
    expect(hash(readFileSync(firstPath, 'utf8'))).toBe(before);
    expect(readFileSync(shared, 'utf8')).toBe('# Legacy input\n');
    expect(readFileSync(join(o.checkout, 'clients/test-org/projects/second-project/signup.md'), 'utf8')).toBe(second.signupDocument);
  });

  it('tells the assignment to publish the agent at the reported commit', async () => {
    const bodies: string[] = [];
    const h = harness([[200, envelope()]]);
    expect(await intakePreparationPass(options(h.request, (body) => { bodies.push(body); return 'H-1'; }))).toBe('claimed');
    expect(bodies[0]).toContain('clients/test-org/projects/test-project/signup.md');
    expect(bodies[0]).toContain("use the installation's intake publisher to bind the agent at that exact commit");
    expect(bodies[0]).toMatch(/do not close this ticket done/);
    expect(bodies[0]!.indexOf('gp-rev intake result')).toBeLessThan(bodies[0]!.indexOf('intake publisher'));
  });

  it.each(['done', 'cancelled', 'awaiting_human'])('stops lease retention when the assignment is %s with nothing staged', async (status) => {
    const h = harness([[200, envelope()]]);
    const o = options(h.request);
    expect(await intakePreparationPass(o)).toBe('claimed');
    o.assignmentStatus = () => status;
    expect(await intakePreparationPass(o)).toBe('abandoned');
    expect(h.calls.map((c) => c.action)).toEqual(['claim']);
    expect(() => readFileSync(o.stateFile)).toThrow();
  });

  // the Builder stages, then closes; the close landed before the poll
  // and the staged result was thrown away, so the attempt came back as new work.
  it.each(['done', 'cancelled'])('delivers a result staged before the assignment became %s', async (status) => {
    const h = harness([[200, envelope()], [200, { state: 'ready' }]]);
    const o = options(h.request);
    expect(await intakePreparationPass(o)).toBe('claimed');
    writeFileSync(o.resultFile, JSON.stringify(staged()));
    o.assignmentStatus = () => status;
    expect(await intakePreparationPass(o)).toBe('completed');
    expect(h.calls.map((c) => c.action)).toEqual(['claim', 'result']);
    expect(() => readFileSync(o.resultFile)).toThrow();
  });

  it('keeps the lease and the result while a refused result can still be repaired, and says why', async () => {
    const h = harness([[200, envelope()], [422, { error: 'commit not reachable' }], [200, { leaseExpiresAt: 'later' }]]);
    const o = options(h.request);
    await intakePreparationPass(o);
    writeFileSync(o.resultFile, JSON.stringify(staged()));
    await expect(intakePreparationPass(o)).rejects.toThrow(/refused \(422: commit not reachable\); lease renewed, result kept/);
    expect(h.calls.map((c) => c.action)).toEqual(['claim', 'result', 'heartbeat']);
    expect(readFileSync(o.resultFile, 'utf8')).toContain('goodplumb@');
  });

  it('prints only a Worker error phrase, never an arbitrary body', async () => {
    const h = harness([[200, envelope()], [422, { error: 'Signup text: Dear Jane' }], [200, {}]]);
    const o = options(h.request);
    await intakePreparationPass(o);
    writeFileSync(o.resultFile, JSON.stringify(staged()));
    await expect(intakePreparationPass(o)).rejects.toThrow(/refused \(422\); lease renewed/);
  });

  it('names the abandoned attempt and its commit when the same attempt is assigned again', async () => {
    const h = harness([[200, envelope()], [422, { error: 'commit not reachable' }], [200, envelope()]]);
    const bodies: string[] = [];
    let n = 0;
    const o = options(h.request, (body) => { bodies.push(body); return `H-${++n}`; });
    await intakePreparationPass(o);
    writeFileSync(o.resultFile, JSON.stringify(staged()));
    o.assignmentStatus = () => 'done';
    expect(await intakePreparationPass(o)).toBe('abandoned');
    o.assignmentStatus = () => 'in_progress';
    expect(await intakePreparationPass(o)).toBe('claimed');
    expect(bodies[0]).not.toMatch(/abandoned/);
    expect(bodies[1]).toContain(`This same attempt was assigned to H-1 and abandoned when that ticket closed; its result goodplumb@${'a'.repeat(40)} was refused (422: commit not reachable).`);
    expect(bodies[1]).toMatch(/Do not prepare again/);
  });

  it('marks a later attempt of the same occurrence as a retry', async () => {
    const h = harness([[200, envelope()], [200, envelope(2)]]);
    const bodies: string[] = [];
    const o = options(h.request, (body) => { bodies.push(body); return `H-${bodies.length}`; });
    await intakePreparationPass(o);
    o.assignmentStatus = () => 'cancelled';
    await intakePreparationPass(o);
    o.assignmentStatus = () => 'in_progress';
    await intakePreparationPass(o);
    expect(bodies[1]).toContain('Earlier attempt attempt_1 was assigned to H-1 and abandoned when that ticket closed without a result.');
    expect(bodies[1]).toContain('This is attempt 2 of this preparation.');
  });

  it('reports a bounded invariant failure and leaves retry ownership with the Worker', async () => {
    const h = harness([[200, { ...envelope(), signupDocument: 'tampered' }], [200, { state: 'failed' }]]);
    const o = options(h.request);
    expect(await intakePreparationPass(o)).toBe('failed');
    expect(h.calls.map((c) => c.action)).toEqual(['claim', 'failure']);
    expect(h.calls[1]!.body).toMatchObject({ kind: 'invariant', attemptId: 'attempt_1' });
  });

  it('does not create a second assignment on concurrent claim replay', async () => {
    const h = harness([[200, envelope()], [200, envelope()]]);
    let assignments = 0;
    const o = options(h.request, () => `H-${++assignments}`);
    await Promise.all([intakePreparationPass(o), intakePreparationPass(o)]);
    expect(assignments).toBe(1);
  });

  it('drops a stale completion after reschedule and cannot revive it', async () => {
    const h = harness([[200, envelope()], [409, { error: 'stale lease' }], [204, null]]);
    const o = options(h.request);
    await intakePreparationPass(o);
    writeFileSync(o.resultFile, JSON.stringify({ artifactRef: `goodplumb@${'a'.repeat(40)}`, signupSha256: envelope().signupSha256,
      promptSha256: 'b'.repeat(64), artifactProof: { commit: 'x', signup: 'x', prompt: 'x', trees: {} } }));
    expect(await intakePreparationPass(o)).toBe('superseded');
    expect(await intakePreparationPass(o)).toBe('idle');
  });

  it('reports the current prompt hash, not a prior generated prompt', async () => {
    const h = harness([[200, envelope()], [200, { state: 'ready' }]]);
    const o = options(h.request);
    await intakePreparationPass(o);
    const current = '# Prompt rebuilt from the claimed signup\n';
    writeFileSync(o.resultFile, JSON.stringify({ artifactRef: `goodplumb@${'a'.repeat(40)}`, signupSha256: envelope().signupSha256,
      promptSha256: hash(current), artifactProof: { commit: 'x', signup: 'x', prompt: Buffer.from(current).toString('base64'), trees: {} } }));
    expect(await intakePreparationPass(o)).toBe('completed');
    expect(h.calls[1]!.body.promptSha256).toBe(hash(current));
  });

  it.each([false, true])('builds freshness evidence from exact committed objects (project-local=%s)', (local) => {
    const root = mkdtempSync(join(tmpdir(), 'rev-intake-git-'));
    mkdirSync(join(root, local ? 'clients/test-org/projects/test-project' : 'clients/test-org'), { recursive: true });
    mkdirSync(join(root, 'fixture/generated/prompts/test-org'), { recursive: true });
    const signupPath = local ? 'clients/test-org/projects/test-project/signup.md' : 'clients/test-org/signup.md';
    writeFileSync(join(root, signupPath), envelope().signupDocument);
    const prompt = '# Fresh generated prompt\n';
    writeFileSync(join(root, 'fixture/generated/prompts/test-org/test-project.md'), prompt);
    for (const args of [['init'], ['add', signupPath, 'fixture/generated/prompts/test-org/test-project.md'],
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture']]) execFileSync('git', ['-C', root, ...args]);
    const commit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const state = join(root, '.state.json');
    const { signupDocument: _private, ...active } = envelope();
    writeFileSync(state, JSON.stringify({ ...active, ticketId: 'H-test' }));
    const result = buildIntakeResult(root, state, `goodplumb@${commit}`, 'fixture/generated/prompts');
    expect(result.artifactProof.signupPath).toBe(local ? signupPath : undefined);
    expect(result.promptSha256).toBe(hash(prompt));
    expect(Object.keys(result.artifactProof.trees).length).toBeGreaterThan(4);
    expect(Buffer.from(result.artifactProof.prompt, 'base64').toString()).toBe(prompt);
    if (local) {
      // A valid legacy source must never rescue a present invalid local source.
      const shared = join(root, 'clients/test-org/signup.md');
      writeFileSync(shared, envelope().signupDocument);
      writeFileSync(join(root, signupPath), '# Wrong local request\n');
      const commitChange = () => {
        execFileSync('git', ['-C', root, 'add', 'clients/test-org']);
        execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'changed synthetic input']);
        return execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      };
      expect(() => buildIntakeResult(root, state, `goodplumb@${commitChange()}`, 'fixture/generated/prompts')).toThrow('claimed signup bytes');
      rmSync(join(root, signupPath));
      symlinkSync('../../signup.md', join(root, signupPath));
      expect(() => buildIntakeResult(root, state, `goodplumb@${commitChange()}`, 'fixture/generated/prompts')).toThrow('invalid signup path');
    }
  });
});
