import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createBuildingRequestAssignment } from '../src/helm.js';
import { buildingRequestPass, validateBuildingRequest } from '../src/gp-building-request.js';
import { GlobalConfig } from '../src/types.js';

// A valid adapter request yields one assignment without client-authored
// text, and a retry reports the existing assignment.

const ID = 'building-request:0f8fad5b-d9cb-469f-a165-70867728950e';

function found(over: Record<string, unknown> = {}) {
  return { requestId: ID, orgId: 'org_1', orgSlug: 'example-org', projectId: 'proj_1', projectSlug: 'example-project',
    versionId: 'ver_2', versionNumber: 2, contentHash: 'f'.repeat(64), gitRef: '0123abcd'.padEnd(40, '0'), isTest: false,
    hasNote: true, requestedAt: '2026-01-01T00:00:00.000Z', ...over };
}

function harness(responses: Array<[number, unknown]>) {
  const calls: Array<{ path: string; body: Record<string, unknown>; headers: Headers }> = [];
  const request = async (input: string | URL | Request, init?: RequestInit) => {
    const [status, body] = responses.shift()!;
    calls.push({ path: new URL(String(input)).pathname, body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) });
    return new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  return { calls, request: request as typeof fetch };
}

function options(request: typeof fetch, assign: (body: string) => string = () => 'H-9@dev.test') {
  const root = mkdtempSync(join(tmpdir(), 'rev-building-request-'));
  return { origin: 'https://example.test', stateFile: join(root, 'building-request.json'), lastRunFile: join(root, 'last.json'),
    request, assign, secret: () => 'NOT_A_REAL_SECRET' };
}

describe('building-request handoff', () => {
  it('is idle when nothing is waiting', async () => {
    const h = harness([[204, null]]);
    expect(await buildingRequestPass(options(h.request))).toBe('idle');
    expect(h.calls.map((c) => c.path)).toEqual(['/api/building-request/claim']);
    expect(h.calls[0]!.headers.get('x-gp-signature')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('files one Builder assignment with ids only and reports its ref', async () => {
    const bodies: string[] = [];
    const h = harness([[200, found()], [200, { requestId: ID, assignmentRef: 'H-9@dev.test', assignedAt: 'now' }]]);
    const o = options(h.request, (body) => { bodies.push(body); return 'H-9@dev.test'; });
    expect(await buildingRequestPass(o)).toBe('assigned');
    expect(h.calls.map((c) => c.path)).toEqual(['/api/building-request/claim', '/api/building-request/assigned']);
    expect(h.calls[1]!.body).toMatchObject({ requestId: ID, assignmentRef: 'H-9@dev.test', executorId: 'goodplumb-rev' });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('project admin tool for building requests');
    expect(bodies[0]).toContain(`git show ${'0123abcd'.padEnd(40, '0')}:clients/example-org/projects/example-project/directive.md`);
    expect(bodies[0]).toContain('plan version 2');
    expect(bodies[0]).toContain('They left a note.');
    expect(bodies[0]).toContain('not plan approval');
    expect(bodies[0]).toContain("the operator's authorization");
    expect(bodies[0]).not.toContain('TEST ORGANIZATION');
    expect(JSON.parse(readFileSync(o.lastRunFile, 'utf8'))).toMatchObject({ result: 'assigned', requestId: ID, ref: 'H-9@dev.test' });
  });

  it('never files twice when the report was lost: the next pass reports the same ticket', async () => {
    let filed = 0;
    const h = harness([[200, found()], [503, { error: 'building request unavailable' }], [200, found()], [200, {}]]);
    const o = options(h.request, () => { filed += 1; return 'H-9@dev.test'; });
    await expect(buildingRequestPass(o)).rejects.toThrow(/filed as H-9@dev.test; report refused \(503/);
    expect(await buildingRequestPass(o)).toBe('reported');
    expect(filed).toBe(1);
    expect(h.calls[3]!.body).toMatchObject({ assignmentRef: 'H-9@dev.test' });
  });

  it('refuses an envelope that does not name a request, its version and its project', () => {
    expect(() => validateBuildingRequest(found({ requestId: 'project-start:ver_2' }))).toThrow(/invalid/);
    expect(() => validateBuildingRequest(found({ orgSlug: '../x' }))).toThrow(/invalid/);
    expect(() => validateBuildingRequest(found({ gitRef: 'main' }))).toThrow(/invalid/);
    expect(() => validateBuildingRequest(found({ hasNote: 'yes' }))).toThrow(/invalid/);
    expect(() => validateBuildingRequest(found({ versionNumber: 0 }))).toThrow(/invalid/);
  });

  it('marks a test organization and says when there is no note', async () => {
    const bodies: string[] = [];
    const h = harness([[200, found({ isTest: true, hasNote: false })], [200, {}]]);
    expect(await buildingRequestPass(options(h.request, (body) => { bodies.push(body); return 'H-9@dev.test'; }))).toBe('assigned');
    expect(bodies[0]).toMatch(/^TEST ORGANIZATION: not a real client/);
    expect(bodies[0]).toContain('They left no note.');
  });

  it('files nothing and reports nothing for an invalid claim', async () => {
    let filed = 0;
    const h = harness([[200, found({ contentHash: 'nope' })]]);
    await expect(buildingRequestPass(options(h.request, () => { filed += 1; return 'H-9@dev.test'; }))).rejects.toThrow(/invalid/);
    expect(filed).toBe(0);
    expect(h.calls).toHaveLength(1);
  });

  it('files the Helmo ticket to Builder, qualified by installation', () => {
    const root = mkdtempSync(join(tmpdir(), 'rev-helm-building-'));
    const cli = join(root, 'helmo.mjs');
    const seen = join(root, 'argv.json');
    writeFileSync(cli, `import { writeFileSync } from 'node:fs';\nif (process.argv[2] === 'create') writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)));\nconsole.log(JSON.stringify({ id: 'H-7', installation: { label: 'dev.test' } }));\n`);
    const g = { helmo_cli: cli, intake_preparation_project: 'R-51' } as GlobalConfig;
    expect(createBuildingRequestAssignment(g, 'ids only')).toBe('H-7@dev.test');
    expect(JSON.parse(readFileSync(seen, 'utf8'))).toEqual([
      'create', '--title', 'Respond to a client\'s request for building help', '--body', 'ids only',
      '--workstream', 'goodplumb', '--type', 'ops', '--priority', '1', '--assignee', 'builder', '--project', 'R-51',
    ]);
  });
});
