// Good Plumb's building-request handoff (H-2343, company-only carry). A client
// reading their project plan can ask Good Plumb for help building it; the
// product keeps one request per project against the exact plan version they
// read and tells them it was received. This pass is what puts it in front of
// someone: each pass reads the oldest request nobody has picked up, files one
// Builder assignment for it, and reports the assignment back. The same shape
// as the project-start handoff (H-2178).
// Identifiers only: the client's note and the plan's words are read through
// plumb-admin's building_requests, never copied into the ticket.
import { existsSync, readFileSync } from 'node:fs';
import { atomicJson, keychainSecret, signedPost } from './intake-preparation.js';

const BASE = '/api/building-request';
const REQUEST_ID = /^building-request:[0-9a-f-]{36}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const GIT_REF = /^[0-9a-f]{7,40}$/;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REF = /^H-[0-9]+@[a-z0-9][a-z0-9.-]{0,63}$/;
/** Filed requests remembered, so a lost `assigned` report never files twice. */
const KEPT = 50;

export interface BuildingRequestEnvelope {
  requestId: string; orgId: string; orgSlug: string; projectId: string; projectSlug: string;
  versionId: string; versionNumber: number; contentHash: string; gitRef: string; isTest: boolean;
  hasNote: boolean; requestedAt: string;
}

export function validateBuildingRequest(value: unknown): BuildingRequestEnvelope {
  const e = value as Partial<BuildingRequestEnvelope>;
  if (!e || !REQUEST_ID.test(e.requestId ?? '') || typeof e.orgId !== 'string' || !e.orgId
      || typeof e.projectId !== 'string' || !e.projectId || typeof e.versionId !== 'string' || !e.versionId
      || !SLUG.test(e.orgSlug ?? '') || !SLUG.test(e.projectSlug ?? '')
      || !Number.isInteger(e.versionNumber) || Number(e.versionNumber) < 1
      || !SHA256.test(e.contentHash ?? '') || !GIT_REF.test(e.gitRef ?? '')
      || typeof e.isTest !== 'boolean' || typeof e.hasNote !== 'boolean'
      || typeof e.requestedAt !== 'string' || !e.requestedAt) {
    throw new Error('claim returned an invalid building-request envelope');
  }
  return e as BuildingRequestEnvelope;
}

/** What Builder is told. No client words: where to read them, which version
 *  the client was reading, and what the request does and does not mean. */
export function buildingAssignmentBody(e: BuildingRequestEnvelope): string {
  const path = `clients/${e.orgSlug}/projects/${e.projectSlug}/directive.md`;
  return (e.isTest ? 'TEST ORGANIZATION: not a real client. Read the request back to prove the path, then close; no response to the client is owed.\n' : '')
    + `Building request ${e.requestId}: the client asked Good Plumb for help building ${e.orgSlug}/${e.projectSlug} `
    + `at ${e.requestedAt}, while reading plan version ${e.versionNumber} (org ${e.orgId}, project ${e.projectId}, `
    + `version ${e.versionId}, content hash ${e.contentHash}). ${e.hasNote ? 'They left a note.' : 'They left no note.'}\n`
    + `Read the request, their note and that exact version's words with plumb-admin building_requests `
    + `(org ${e.orgSlug}, project ${e.projectSlug}, words true), or at goodplumb commit ${e.gitRef} `
    + `(\`git show ${e.gitRef}:${path}\`). A later revision does not replace the version they asked from.\n`
    + `You are the accountable first recipient: triage it, bring in whoever the response needs, and arrange the team's reply `
    + `about next steps through the existing process. The client has been told only that we received it and will get back to them.\n`
    + `The request is not plan approval: it starts no research or build, bills nobody and commits Good Plumb to nothing. `
    + `Any message, price or commitment to the client needs Arthur's authorization on the record.\n`
    + `No client text belongs in this ticket.`;
}

export interface BuildingRequestOptions {
  origin: string;
  /** Filed requests (request id → assignment ref), kept across restarts. */
  stateFile: string;
  /** Overwritten after every pass with its time and outcome, ids only. */
  lastRunFile?: string;
  executorId?: string; executorVersion?: string; secret?: () => string;
  request?: typeof fetch;
  assign: (body: string) => Promise<string> | string;
  now?: () => number;
}

export type BuildingRequestResult = 'idle' | 'assigned' | 'reported' | 'failed';
interface Filed { requestId: string; ref: string }
interface State { filed: Filed[] }

function readState(path: string): State {
  if (!existsSync(path)) return { filed: [] };
  return JSON.parse(readFileSync(path, 'utf8')) as State;
}

async function refusal(response: Response): Promise<string> {
  const body = await response.json().catch(() => null) as { error?: unknown } | null;
  const error = typeof body?.error === 'string' && /^[a-z][a-z ]{0,39}$/.test(body.error) ? `: ${body.error}` : '';
  return `${response.status}${error}`;
}

let running: Promise<BuildingRequestResult> | null = null;

/** One bounded pass: hand at most one received request to Builder. */
export function buildingRequestPass(options: BuildingRequestOptions): Promise<BuildingRequestResult> {
  if (running) return running;
  running = runPass(options).finally(() => { running = null; });
  return running;
}

async function runPass(options: BuildingRequestOptions): Promise<BuildingRequestResult> {
  const request = options.request ?? fetch;
  const secret = (options.secret ?? keychainSecret)();
  const executor = { executorId: options.executorId ?? 'goodplumb-rev', executorVersion: options.executorVersion ?? '1' };
  const last = (result: BuildingRequestResult, detail: Record<string, string> = {}) => {
    if (options.lastRunFile) atomicJson(options.lastRunFile, { at: new Date((options.now ?? Date.now)()).toISOString(), pid: process.pid, result, ...detail });
    return result;
  };
  const claimed = await signedPost(options.origin, 'claim', executor, secret, request, BASE);
  if (claimed.status === 204) return last('idle');
  if (!claimed.ok) throw new Error(`building-request claim refused (${await refusal(claimed)})`);
  const found = validateBuildingRequest(await claimed.json());
  const state = readState(options.stateFile);
  // Filed already and only the report was lost: report the same ticket again.
  let ref = state.filed.find((f) => f.requestId === found.requestId)?.ref;
  const fresh = !ref;
  if (!ref) {
    ref = await options.assign(buildingAssignmentBody(found));
    if (!REF.test(ref)) throw new Error(`assignment ref ${ref.slice(0, 80)} is not an installation-qualified ticket`);
    atomicJson(options.stateFile, { filed: [...state.filed, { requestId: found.requestId, ref }].slice(-KEPT) });
  }
  const reported = await signedPost(options.origin, 'assigned', { ...executor, requestId: found.requestId, assignmentRef: ref }, secret, request, BASE);
  if (!reported.ok) {
    last('failed', { requestId: found.requestId, ref });
    throw new Error(`building-request ${found.requestId} filed as ${ref}; report refused (${await refusal(reported)})`);
  }
  return last(fresh ? 'assigned' : 'reported', { requestId: found.requestId, ref });
}
