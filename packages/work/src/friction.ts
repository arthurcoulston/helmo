import { createHash } from 'node:crypto';

// Harness friction (R-72, H-2523): an agent notes that a tool, permission,
// harness or context behaved unexpectedly, in one optional call, and gets on
// with its work. The owner reads the reports grouped, and links, dismisses or
// promotes a group to a ticket.
//
// Reports and dispositions live in their own tables and append NO event. The
// event seq is Rev's wake signal, and a report must not wake a worker, touch a
// claim, move readiness or reach Arthur. Promotion is the one step that writes
// the record, and it does so through createTicket like any other filing.

export const FRICTION_KINDS = ['tool', 'permission', 'harness', 'context', 'other'] as const;
export type FrictionKind = (typeof FRICTION_KINDS)[number];

/** The stored observation is bounded so one runaway report cannot grow the
 *  store without limit. Past this the head is kept, with the original's size
 *  and sha256, so it is still identifiable and the cut is never silent. */
export const FRICTION_OBSERVATION_BYTES = 4000;
export const FRICTION_SUMMARY_MAX = 200;
export const FRICTION_SUBJECT_MAX = 200;
export const FRICTION_EVIDENCE_MAX = 10;
export const FRICTION_EVIDENCE_REF_MAX = 500;
/** One launch reports at most this many: a loop stuck reporting the same
 *  thing is itself friction, and the store says so rather than filling up. */
export const FRICTION_PER_LAUNCH = 20;
export const FRICTION_PAGE = 20;
export const FRICTION_PAGE_MAX = 50;

export type Known<T> = { state: 'known'; value: T; source: string } | { state: 'unknown' };

export interface FrictionReportInput {
  kind: FrictionKind;
  summary: string;
  observation: string;
  subject?: string;
  ticket_id?: string;
  evidence?: string[];
  idempotency_key?: string;
}

export interface FrictionReport {
  id: string;
  group_key: string;
  kind: FrictionKind;
  subject: string | null;
  summary: string;
  observation: { text: string; bytes: number; sha256: string; truncated: boolean };
  evidence: string[];
  reporter: { name: string; kind: string; model?: string; version?: string; session?: string };
  launch: Known<string>;
  /** What the reporter said it was working on. */
  ticket: Known<string>;
  /** What the launch was started for, from its own claim. */
  launch_ticket: Known<string>;
  reported_at: string;
}

export type FrictionDispositionAction = 'link' | 'dismiss' | 'promote';
export interface FrictionDisposition {
  action: FrictionDispositionAction;
  ticket_id: string | null;
  reason: string;
  actor: string;
  at: string;
}

export interface FrictionGroup {
  group_key: string;
  kind: FrictionKind;
  subject: string | null;
  summary: string;
  reports: number;
  launches: number;
  first_reported_at: string;
  last_reported_at: string;
  disposition: FrictionDisposition | null;
  reports_since_disposition: number;
  needs_triage: boolean;
}

/** Collapses whitespace and case so the same complaint in slightly different
 *  words of spacing groups together. Wording differences beyond that are the
 *  reporter's `subject` to settle, or the triager's link to merge. */
export function normalizeFriction(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** A group is one kind of thing going wrong with one subject. Without a
 *  subject the summary stands in, which groups exact repeats only. */
export function frictionGroupKey(kind: FrictionKind, subject: string | undefined, summary: string): string {
  const basis = subject?.trim() ? `subject:${normalizeFriction(subject)}` : `summary:${normalizeFriction(summary)}`;
  return `${kind}:${createHash('sha256').update(basis).digest('hex').slice(0, 16)}`;
}

export function boundObservation(text: string): FrictionReport['observation'] {
  const buf = Buffer.from(text, 'utf8');
  const sha256 = createHash('sha256').update(buf).digest('hex');
  if (buf.length <= FRICTION_OBSERVATION_BYTES) return { text, bytes: buf.length, sha256, truncated: false };
  // Cut on a character boundary: decoding a split multi-byte sequence would
  // store a replacement character the reporter never wrote.
  let head = buf.subarray(0, FRICTION_OBSERVATION_BYTES).toString('utf8');
  if (head.endsWith('�')) head = head.slice(0, -1);
  return { text: head, bytes: buf.length, sha256, truncated: true };
}

/** Retry identity when the caller names none: the same reporter in the same
 *  launch saying the same thing about the same ticket is one report. */
export function derivedFrictionKey(parts: { reporter: string; launch: string | null; ticket: string | null; group_key: string; observation_sha256: string }): string {
  return createHash('sha256')
    .update(JSON.stringify([parts.reporter, parts.launch, parts.ticket, parts.group_key, parts.observation_sha256]))
    .digest('hex')
    .slice(0, 24);
}
