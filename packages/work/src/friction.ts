import { createHash } from 'node:crypto';

// Harness friction: an agent notes that a tool, permission,
// harness or context behaved unexpectedly, in one optional call, and gets on
// with its work. The owner reads the reports grouped, and links, dismisses or
// promotes a group to a ticket.
//
// Reports and dispositions live in their own tables and append NO event. The
// event seq is Rev's wake signal, and a report must not wake a worker, touch a
// claim, change readiness or contact the operator. Promotion is the one step that writes
// the record, and it does so through createTicket like any other filing.

export const FRICTION_KINDS = ['tool', 'permission', 'harness', 'context', 'other'] as const;
export type FrictionKind = (typeof FRICTION_KINDS)[number];

// A closed vocabulary from the local Runtime, never tool arguments or output.
export const RUNTIME_FRICTION = {
  call_refused: { kind: 'permission', summary: 'A runtime tool call was refused', observation: 'The provider explicitly recorded a tool permission denial.' },
  tool_failed: { kind: 'tool', summary: 'A runtime tool call failed', observation: 'The provider explicitly recorded an unsuccessful tool result.' },
  session_stalled: { kind: 'harness', summary: 'A runtime session stalled', observation: 'The inactivity watchdog reached its limit without a model or tool event.' },
} as const satisfies Record<string, { kind: FrictionKind; summary: string; observation: string }>;
export type RuntimeFriction = keyof typeof RUNTIME_FRICTION;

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
  reporter: { name: string; kind: string; model?: string; version?: string; session?: string; source?: 'runtime' };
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


// Review hints, not redaction. Generic local shapes only, never an
// installation's own hostnames or private values.
const PRIVATE_SHAPES = [
  /(?:^|[^/\w])\/(?:Users|home|root|private|srv|mnt|Volumes)\/[^/\s]+/i,
  /~[/\\][^\s]+/,
  /\b[A-Z]:\\[^\s]+|(?:^|\s)\\\\[\w.-]+\\/i,
  /\b(?:localhost|(?:[a-z0-9-]+\.)+(?:localhost|local|internal|lan|corp|test|home\.arpa))\b(?![.-][a-z0-9])/i,
  /(?:https?|ssh):\/\/(?:[^/\s@]+@)?[a-z0-9-]+(?=[:/?#\s]|$)/i,
  /\b(?:\d{1,3}\.){3}\d{1,3}\b|\[[\da-f]*:[\da-f:.]+\]/i,
];

type DraftReport = Pick<FrictionReport, 'summary' | 'subject' | 'observation'>;

export function frictionIssueDraft(
  groups: Iterable<{ kind: FrictionKind; reports: Iterable<DraftReport> }>,
): string {
  const lines = [
    '# Helmo friction — local draft',
    '',
    'GitHub issues are public. Rewrite in general terms before filing. Remove names, quotes and private facts.',
    'Review every line. [REVIEW PRIVATE] marks a possible private path or host, not everything private.',
  ];
  const append = (value: string) => {
    for (const raw of value.split(/\r\n|[\n\r\u0085\u2028\u2029]/)) {
      // Indent draft text as Markdown code, and keep terminal controls and
      // direction overrides visible rather than letting them act on output.
      const line = raw.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
        (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
      const mark = PRIVATE_SHAPES.some((pattern) => pattern.test(line)) ? '[REVIEW PRIVATE] ' : '';
      lines.push('    ' + mark + line);
    }
  };
  let groupNumber = 0;
  for (const group of groups) {
    lines.push('', '## Friction ' + ++groupNumber + ' (' + group.kind + ')');
    for (const report of group.reports) {
      lines.push('');
      append('Summary: ' + report.summary);
      if (report.subject) append('Subject: ' + report.subject);
      append(report.observation.text);
      if (report.observation.truncated) lines.push('    [Observation truncated when recorded.]');
    }
  }
  if (!groupNumber) lines.push('', 'No friction reports in this selection.');
  return lines.join('\n');
}
