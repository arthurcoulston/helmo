import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { boundNote, isLoopSession, meetingMatches, type MeetingMark, type MeetingScope, type MeetingSubject } from '@helmo/core';
import { acceptedRound, projectAcceptance, standingVerdicts } from './acceptance.js';
import { authorReviewBasis, briefDigest, judgmentReason, reviewActivity } from './review-context.js';
import type { ReviewActivityInput } from './types.js';
import { namesInstallation, type Installation } from './install.js';
import { actionFingerprint, eventBudget, eventPage, EVENT_PAGE_FLOOR_BYTES, questionFingerprint, RESPONSE_BYTES, ticketState, valueAtPath, type BodyPageRequest, type EventPageReading, type EventPageRequest, type StateReading } from './presentation.js';
import { FUNCTION_SCHEMA, OperatingFunctions } from './functions.js';
import { parseSchedule } from './schedule.js';
import { parseSurveyCursor, presentSurvey, SURVEY_MODES, surveyLimit, surveySince, type RoadmapProject, type SurveyMode, type SurveyQuery, type SurveyRow } from './survey.js';
import { issueKey, replayIssues, type IssueDisposition, type IssueEvent, type IssueSubjectKind, type IssuesSnapshot, type RecordedValue } from './issues.js';
import { assertIncident, blankIncident, incidentNoticeBoard, replayIncidents, type IncidentEvent, type IncidentNoticeBoard, type IncidentPatch, type IncidentRecord } from './incidents.js';
import type { HistoryInput } from './history.js';
import { acknowledgmentAuthority, NOTICE_PAGE, NOTICE_PAGE_MAX, NOTICE_PER_LAUNCH, NOTICE_TEXT_MAX, noticeActor, noticeNumber, type NoticeActor, type NoticeRaiseInput, type NoticeRelay, type OperatorNotice } from './notices.js';
import { RUNTIME_FRICTION, type RuntimeFriction, boundObservation, derivedFrictionKey, frictionGroupKey, frictionIssueDraft, FRICTION_EVIDENCE_MAX, FRICTION_EVIDENCE_REF_MAX, FRICTION_KINDS, FRICTION_PAGE, FRICTION_PAGE_MAX, FRICTION_PER_LAUNCH, FRICTION_SUBJECT_MAX, FRICTION_SUMMARY_MAX, type FrictionDisposition, type FrictionDispositionAction, type FrictionGroup, type FrictionKind, type FrictionReport, type FrictionReportInput, type Known } from './friction.js';
import {
  ActionReport, ActionRequest, ActionRequestInput, Actor, ActorKind, ACTOR_KINDS, Answer, RecurrenceReadout, AnswerEvent, BlastRadius, BLAST_RADII, Brief, BriefInput, Obstacle, BRIEF_BYTES, BRIEF_FIELD_MAX, BRIEF_ITEM_MAX, BRIEF_ITEMS_MAX, CapacityHold, CompletionAccount, CompletionAccountInput, COMPLETION_CATEGORIES, COMPLETION_SUMMARY_MAX, Confidence, Dep, DepType, Evidence, EVIDENCE_ROLES,
  AcceptanceCoverage, ActivityEvents, CauseOnset, CoveringCompletion, EventType, HelmoError, HelmoEvent, HumanRequest, LastAnswer, Notice, OwnerAssurance, ProductAcceptance, ProductArtifact, Question, QuestionInput, WHY_NOT_ACT_GUIDANCE, ReleaseHandoff, Status, Ticket, TicketProgress, UnresolvedCompletion, VerdictEvent, Workstream, WorkstreamInfo,
} from './types.js';

const LANE_GAP_LABEL = 'runtime:lane-gap';
const LANE_GAP_RECEIPT = `event_type = 'created'
  AND json_extract(actor, '$.name') = 'runtime-watch'
  AND json_extract(actor, '$.kind') = 'orchestrator'
  AND EXISTS (SELECT 1 FROM json_each(payload, '$.labels') WHERE value = '${LANE_GAP_LABEL}')`;

const STALE_CLAIM_HOURS = 24;
const AGING_QUESTION_HOURS = 48; // the awaiting-human queue exists to protect attention; its own staleness is the record failing
const SPEND_ANOMALY_FACTOR = 3; // flag cost > 3x the workstream norm (needs >= 3 spent tickets for a norm)
const SPEND_ACK_REGROWTH = 1.5; // an acknowledged spend anomaly returns once the ticket has cost half as much again
const BUDGET_PRESSURE_RATIO = 0.8; // surface a workstream budget once 80% is spent
const SILENT_ASSIGNEE_HOURS = 168; // 7d without the assignee writing anywhere: a reservation that will not wake on its own
const RELAYED_ANSWER_HOURS = 168; // Keep a week of agent-written answers in the digest.
const ACCOUNTED_WORKSTREAMS = new Set(['security']);

// Enumerated accounting labels cover work outside a named project or objective.
const ACCOUNTING_LABELS = new Set(['acct:direction', 'acct:security', 'acct:estate']);

// Share the exact eligibility clauses across queue and hygiene queries.
const EXECUTABLE_HOLD = "(obstacle IS NULL AND (capacity_hold IS NULL OR json_extract(capacity_hold, '$.release.until') > ?))";
const EXECUTABLE_DATE = '(not_before IS NULL OR not_before <= ?)';
const HUMAN_WITHHOLD = '(needs_human = 1)';
const RELEASE_AUTHORITY_EXCEPTION = /^(first_publication|visibility_change|history_rewrite|material_risk_exception):\s+\S/;

// Instances spawned by the store's own clock carry the store's identity —
// attributing them to whichever reader triggered materialization would be
// false provenance.
const SCHEDULER_ACTOR: Actor = { name: 'helmo-scheduler', kind: 'orchestrator' };

/** The two event lookups the expression indexes in the constructor serve.
 *  Exported so a test can read their query plans: an index whose
 *  expression drifts from the query's by one character is silently unused. */
export const SILENT_ASSIGNEE_SQL = `SELECT t.id, t.assignee,
                (SELECT MAX(ts) FROM events WHERE json_extract(actor, '$.name') = t.assignee) AS last
         FROM tickets t
         WHERE t.status = 'open' AND t.assignee IS NOT NULL AND t.schedule IS NULL AND NOT ${HUMAN_WITHHOLD}
           AND EXISTS (SELECT 1 FROM events e WHERE e.ts >= ?
                       AND json_extract(e.actor, '$.name') NOT IN (t.assignee, 'helmo-scheduler'))
         GROUP BY t.id HAVING last IS NULL OR last < ?`;
export const LAST_DUE_SQL =
  "SELECT MAX(json_extract(payload, '$.due')) AS due FROM events WHERE event_type = 'created' AND json_extract(payload, '$.spawned_from') = ?";

export interface CreateInput {
  title: string;
  body: string;
  workstream: string;
  type: string;
  project?: string;
  labels?: string[];
  priority?: number;
  status?: 'open' | 'in_progress';
  assignee?: string;
  deps?: { to: string; type: DepType }[];
  schedule?: string; // makes this a recurring template
  not_before?: string; // withhold from ready queues until this date/instant
  needs_human?: string | false; // the one line the sitting needs; never agent-ready
  sitting_with?: string; // the agent to sit with
  lane?: string; // the pool worker this routes to
  spawned_from?: string; // internal: set by materializeDue on instances
  due?: string; // internal: the slot this instance was spawned for
  workflow_attempt_id?: string; // immutable binding; gated starts require an atomic admission
}

export interface UpdateInput {
  ticket_id: string;
  note: string;
  status?: 'open' | 'in_progress' | 'done' | 'cancelled';
  takeover?: boolean;
  handoff_to?: string;
  evidence?: Evidence[];
  confidence?: Confidence;
  uncertainty_note?: string;
  blast_radius?: BlastRadius;
  tokens?: number;
  cost_usd?: number;
  title?: string;
  body?: string;
  body_append?: string;
  body_patch?: { old: string; new: string };
  priority?: number;
  labels?: string[];
  workstream?: string;
  project?: string | null; // '' clears the tag
  not_before?: string | null; // '' clears the gate
  needs_human?: string | false; // the one line the sitting needs, or false to clear
  sitting_with?: string; // the agent to sit with; '' clears it
  lane?: string | null; // '' clears the lane
  obstacle?: Obstacle | null;
  capacity_hold?: CapacityHold | null; // null releases the deliberate hold
  completion_account?: CompletionAccountInput; // what the work produced; required to close ordinary work
  brief?: BriefInput | null; // the authoritative current record; null removes it
}

export const COST_BASES = ['provider_reported_metered', 'api_equivalent_estimate', 'legacy_mixed_unknown'] as const;
export type CostBasis = typeof COST_BASES[number];

export type ReleaseHandoffInput = Omit<ReleaseHandoff, 'seq' | 'ts' | 'actor' | 'current' | 'stale_reason'> & {
  ticket_id: string;
};

export interface ListFilter {
  ready?: boolean;
  meeting_seat?: string; // autonomous queue only; attended reads can see marked work
  launchable?: boolean; // observational check only, never records an admission
  caller?: string; // actor name, used by ready to include reservations
  all_assignees?: boolean; // complete ready reservations, independent of one caller
  status?: Status;
  workstream?: string;
  project?: string;
  lane?: string | null; // exact lane; null means lane-null tickets only
  ids?: string[]; // exact ticket allowlist
  exclude_ids?: string[]; // tickets other workers' allowlists own
  projects?: string[]; // delivery scope: only these project tags; [] matches nothing
  assignee?: string;
  type?: string;
  priority_max?: number;
  limit?: number;
  cursor?: number; // offset
}

export interface TestResultInput {
  suite: string;
  failed: number;
  total: number;
  ref: string;
}

export interface UpdateResult {
  ticket: Ticket;
  warnings: string[];
  /** Notes other actors wrote on this ticket since the writer's own claim
   * . Present only when there is at least one. */
  notes_since_claim?: NotesSinceClaim;
}

export interface ForeignNote {
  event_id: number;
  ts: string;
  actor: { name: string; kind: string; session?: string };
  note: string;
  truncated?: true;
}

export interface NotesSinceClaim {
  claimed_at: string;
  notes: ForeignNote[];
  /** Older foreign notes in the window that this bounded list leaves out. */
  omitted: number;
}

// Bound the claimant's readback of notes written by other actors.
const FOREIGN_NOTES_MAX = 5;
const FOREIGN_NOTE_CHARS = 1200;

export const HYGIENE_CHECKS = [
  'stale_claim', 'done_without_evidence', 'phantom_block', 'aging_question',
  'spend_anomaly', 'priority_inversion', 'budget_pressure', 'silent_assignee',
  'orphan_ticket', 'unseated_pool', 'awaiting_second_eyes', 'unaccounted_work',
  'self_triage_off', 'leader_named', 'agent_relayed_answer',] as const;

/** The two checks a human can acknowledge while the ticket is still live, for
 *  opposite reasons: a spend anomaly IS the ticket's current state and grows
 *  out of its own acknowledgement, while a relayed answer is a past
 *  event that nothing done to the ticket can undo. Every other
 *  finding clears by working the ticket, so acknowledging it would hide live
 *  work from the only reading that reports it. */
const LIVE_DISPOSABLE_CHECKS = new Set(['spend_anomaly', 'agent_relayed_answer']);

/** Use a pseudo-id so each installation setting can preserve its author
 *  and timestamp without becoming a ticket. */
const LEADER_RECORD = 'installation:leader';
const SELF_TRIAGE_RECORD = 'installation:self_triage';

export interface SettingProvenance {
  actor: Actor;
  /** What that caller stated itself as, in the words the findings use. */
  writing_as: string;
  at: string;
  from: string | boolean | null;
  to: string | boolean | null;
}

export interface HygieneFinding {
  check: (typeof HYGIENE_CHECKS)[number];
  ticket_id?: string; // absent on workstream-level findings
  workstream?: string;
  detail: string;
}

export interface IssueObservationInput {
  check: string;
  subject_kind: IssueSubjectKind;
  subject_ref: string;
  detail: RecordedValue<string>;
  owner: RecordedValue<string | null>;
  next_action: RecordedValue<string>;
  incident_id?: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         TEXT NOT NULL,
  ticket_id  TEXT NOT NULL,
  event_type TEXT NOT NULL,
  actor      TEXT NOT NULL,
  payload    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_ticket ON events(ticket_id);
CREATE INDEX IF NOT EXISTS idx_meetings_started ON events(json_extract(payload, '$.seat'), json_extract(payload, '$.expires_at'))
  WHERE event_type = 'meeting_started';
CREATE INDEX IF NOT EXISTS idx_meetings_released ON events(json_extract(payload, '$.seat'), seq)
  WHERE event_type IN ('meeting_closed', 'meeting_expired');
-- Index time-windowed activity readings independently of per-ticket history.
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
CREATE TABLE IF NOT EXISTS tickets (
  id             TEXT PRIMARY KEY,
  title          TEXT NOT NULL,
  body           TEXT NOT NULL DEFAULT '',
  workstream     TEXT NOT NULL,
  project        TEXT,
  type           TEXT NOT NULL,
  labels         TEXT NOT NULL DEFAULT '[]',
  status         TEXT NOT NULL DEFAULT 'open',
  priority       INTEGER NOT NULL DEFAULT 2,
  assignee       TEXT,
  evidence       TEXT NOT NULL DEFAULT '[]',
  confidence     TEXT,
  uncertainty_note TEXT,
  blast_radius   TEXT NOT NULL DEFAULT 'none',
  question       TEXT,
  tokens_total   INTEGER NOT NULL DEFAULT 0,
  cost_usd_total REAL NOT NULL DEFAULT 0,
  schedule       TEXT,
  not_before     TEXT,
  needs_human    INTEGER NOT NULL DEFAULT 0,
  sitting        TEXT,
  sitting_with   TEXT,
  lane           TEXT,
  obstacle       TEXT,
  capacity_hold  TEXT,
  completion_account TEXT,
  brief          TEXT,
  workflow_attempt_id TEXT,
  release_handoff TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  closed_at      TEXT
);
CREATE TABLE IF NOT EXISTS deps (
  from_id TEXT NOT NULL,
  to_id   TEXT NOT NULL,
  type    TEXT NOT NULL,
  PRIMARY KEY (from_id, to_id, type)
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workstreams (
  name       TEXT PRIMARY KEY,
  goal       TEXT,
  budget_usd REAL,
  seat       TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS notice (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  text       TEXT NOT NULL,
  provenance TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS hygiene_dispositions (
  check_name TEXT NOT NULL,
  ticket_id  TEXT NOT NULL,
  actor      TEXT NOT NULL,
  reason     TEXT NOT NULL,
  ts         TEXT NOT NULL,
  at_cost    REAL,
  PRIMARY KEY (check_name, ticket_id)
);
CREATE TABLE IF NOT EXISTS workflow_definitions (
  workflow_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  definition TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workflow_id, revision)
);
CREATE TABLE IF NOT EXISTS workflow_runs (
  id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, definition_revision TEXT NOT NULL,
  state TEXT NOT NULL, created_at TEXT NOT NULL,
  FOREIGN KEY (workflow_id, definition_revision) REFERENCES workflow_definitions(workflow_id, revision)
);
CREATE TABLE IF NOT EXISTS workflow_attempts (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, stage_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
  state TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(run_id, stage_id, ordinal),
  FOREIGN KEY (run_id) REFERENCES workflow_runs(id)
);
CREATE TABLE IF NOT EXISTS workflow_manifests (
  id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL, kind TEXT NOT NULL, manifest TEXT NOT NULL,
  created_at TEXT NOT NULL, FOREIGN KEY (attempt_id) REFERENCES workflow_attempts(id)
);
CREATE TABLE IF NOT EXISTS workflow_requirements (
  id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, definition_revision TEXT NOT NULL,
  requirement TEXT NOT NULL, created_at TEXT NOT NULL,
  FOREIGN KEY (workflow_id, definition_revision) REFERENCES workflow_definitions(workflow_id, revision)
);
CREATE TABLE IF NOT EXISTS workflow_decisions (
  id TEXT PRIMARY KEY, requirement_id TEXT NOT NULL, manifest_id TEXT NOT NULL,
  decision TEXT NOT NULL, created_at TEXT NOT NULL,
  FOREIGN KEY (requirement_id) REFERENCES workflow_requirements(id),
  FOREIGN KEY (manifest_id) REFERENCES workflow_manifests(id)
);
CREATE TABLE IF NOT EXISTS workflow_admissions (
  id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL, admission TEXT NOT NULL, created_at TEXT NOT NULL,
  FOREIGN KEY (attempt_id) REFERENCES workflow_attempts(id)
);
CREATE TABLE IF NOT EXISTS launch_claims (
  launch_id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, claim TEXT NOT NULL, created_at TEXT NOT NULL,
  FOREIGN KEY (ticket_id) REFERENCES tickets(id)
);
CREATE TABLE IF NOT EXISTS execution_claims (
  ticket_id TEXT PRIMARY KEY, session TEXT NOT NULL, generation TEXT NOT NULL, created_at TEXT NOT NULL,
  FOREIGN KEY (ticket_id) REFERENCES tickets(id)
);
CREATE TABLE IF NOT EXISTS retired_generations (
  generation TEXT PRIMARY KEY, ticket_id TEXT, reason TEXT NOT NULL, retired_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workflow_invalidations (
  id INTEGER PRIMARY KEY AUTOINCREMENT, attempt_id TEXT NOT NULL, reason TEXT NOT NULL,
  source TEXT NOT NULL, created_at TEXT NOT NULL,
  FOREIGN KEY (attempt_id) REFERENCES workflow_attempts(id)
);
CREATE TABLE IF NOT EXISTS workflow_outcomes (
  attempt_id TEXT PRIMARY KEY, outcome TEXT NOT NULL, created_at TEXT NOT NULL,
  FOREIGN KEY (attempt_id) REFERENCES workflow_attempts(id)
);
CREATE TABLE IF NOT EXISTS workflow_retries (
  attempt_id TEXT PRIMARY KEY, predecessor_attempt_id TEXT NOT NULL,
  diagnosis_manifest_id TEXT NOT NULL, change_manifest_id TEXT NOT NULL, created_at TEXT NOT NULL,
  FOREIGN KEY (attempt_id) REFERENCES workflow_attempts(id)
);
-- Harness friction. Outside the event log on purpose: a report must
-- not advance the seq Rev wakes on. Rebuild leaves both tables alone.
CREATE TABLE IF NOT EXISTS friction_reports (
  n INTEGER PRIMARY KEY AUTOINCREMENT, idem_key TEXT NOT NULL UNIQUE, group_key TEXT NOT NULL,
  kind TEXT NOT NULL, subject TEXT, summary TEXT NOT NULL, observation TEXT NOT NULL,
  evidence TEXT NOT NULL, reporter TEXT NOT NULL, launch TEXT, ticket TEXT NOT NULL,
  launch_ticket TEXT NOT NULL, reported_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_friction_group ON friction_reports(group_key, n);
CREATE INDEX IF NOT EXISTS idx_friction_launch ON friction_reports(launch);
CREATE TABLE IF NOT EXISTS friction_dispositions (
  n INTEGER PRIMARY KEY AUTOINCREMENT, group_key TEXT NOT NULL, action TEXT NOT NULL,
  ticket_id TEXT, reason TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_friction_disposition_group ON friction_dispositions(group_key, n);
-- Operator notices. Outside the event log for the same reason
-- as friction, and append-only by trigger: a raise is never edited, and an
-- acknowledgment is one row per notice that nothing can take back.
CREATE TABLE IF NOT EXISTS operator_notices (
  n INTEGER PRIMARY KEY AUTOINCREMENT, idem_key TEXT NOT NULL UNIQUE, ticket_id TEXT NOT NULL,
  text TEXT NOT NULL, raised_by TEXT NOT NULL, launch TEXT, raised_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_operator_notice_ticket ON operator_notices(ticket_id, n);
CREATE INDEX IF NOT EXISTS idx_operator_notice_launch ON operator_notices(launch);
CREATE TABLE IF NOT EXISTS operator_notice_acks (
  n INTEGER PRIMARY KEY AUTOINCREMENT, notice_n INTEGER NOT NULL UNIQUE REFERENCES operator_notices(n),
  acknowledged_by TEXT NOT NULL, actor TEXT NOT NULL, relay TEXT, at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS operator_notices_no_update BEFORE UPDATE ON operator_notices
  BEGIN SELECT RAISE(ABORT, 'operator notices are append-only'); END;
CREATE TRIGGER IF NOT EXISTS operator_notices_no_delete BEFORE DELETE ON operator_notices
  BEGIN SELECT RAISE(ABORT, 'operator notices are append-only'); END;
CREATE TRIGGER IF NOT EXISTS operator_notice_acks_no_update BEFORE UPDATE ON operator_notice_acks
  BEGIN SELECT RAISE(ABORT, 'notice acknowledgments are append-only'); END;
CREATE TRIGGER IF NOT EXISTS operator_notice_acks_no_delete BEFORE DELETE ON operator_notice_acks
  BEGIN SELECT RAISE(ABORT, 'notice acknowledgments are append-only'); END;
CREATE TABLE IF NOT EXISTS workflow_admin_actions (
  key TEXT PRIMARY KEY, operation TEXT NOT NULL, actor TEXT NOT NULL,
  request TEXT NOT NULL, result TEXT NOT NULL, created_at TEXT NOT NULL
);
`;

export interface WorkflowStageDefinition { id: string; after?: string[]; entry_scopes?: string[]; exit_scopes?: string[] }
export interface WorkflowDefinition { workflow_id: string; revision: string; stages: WorkflowStageDefinition[] }
export interface WorkflowActorRef { name: string; kind: ActorKind }
export interface WorkflowManifest {
  id: string; attempt_id: string; kind: string; subjects: string[]; creators: WorkflowActorRef[];
  operation?: {
    target: string; recipient: string; tenant: string;
    data_class: 'synthetic' | 'client' | 'other';
    visibility: 'private' | 'public';
    cost: 'none' | 'paid';
    effect: 'non_destructive' | 'destructive';
    is_test: boolean;
    recipient_in_registry: boolean;
  };
  supersedes_manifest_id?: string;
}
export interface WorkflowRequirement {
  id: string; workflow_id: string; definition_revision: string; scope: string; subject_manifest_id: string;
  stage_id?: string;
  allowed_verdicts: ('pass' | 'fail' | 'selection')[]; authorities: WorkflowActorRef[];
  independence: 'none' | 'different_from_manifest_creators';
}
export interface WorkflowDecision {
  id: string; requirement_id: string; manifest_id: string; verdict: 'pass' | 'fail' | 'selection' | 'revocation';
  source: string; actor: Actor; revokes_decision_id?: string;
}
export type WorkflowOutcome = 'advanced' | 'rejected' | 'aborted_quarantined';
/** One administration request. Each names its own
 * subject, which is what makes a replay recognizable. */
export type WorkflowAdminRequest =
  | { op: 'install'; definition: WorkflowDefinition; after?: string }
  | { op: 'run_start'; run_id: string; workflow_id: string; revision: string }
  | { op: 'attempt_create'; attempt_id: string; run_id: string; stage_id: string }
  | { op: 'manifest_add'; manifest: WorkflowManifest }
  | { op: 'requirement_add'; requirement: WorkflowRequirement }
  | { op: 'outcome'; attempt_id: string; outcome: WorkflowOutcome }
  | { op: 'retry'; attempt_id: string; from_attempt_id: string; diagnosis_manifest_id: string; change_manifest_id: string }
  | { op: 'cancel_attempt'; attempt_id: string; reason: string }
  | { op: 'cancel_run'; run_id: string; reason: string };

export interface DeliveryScope {
  roadmap_db: string;
  projects: string[];
  error?: string;
}

/** A Rev-launched worker: an agent whose writes carry a supervised session
 *  stamp. Attended sessions carry none. */
function supervised(actor: Actor): boolean {
  return actor.kind === 'agent' && Boolean(actor.session?.trim());
}

/** A `rev:` session stamp identifies an unattended loop iteration. Desk
 *  sessions can also have stamps, so stamp presence alone is not enough.
 *  The runtime binds the session. Do not consult the caller-stated actor
 *  kind when deciding whether an operation requires an attended session.
 *
 *  Exported because the tool surface withholds from a `rev:`-stamped client
 *  the tools that refuse on this predicate (`buildServer`, tools.ts): one
 *  reading of what a loop is, so the catalog and the refusal cannot drift
 *  apart. It takes the nullable actor that surface holds — a server with no
 *  bound identity, which is every remote caller, is not a loop.
 *
 *  Typed on the one field it reads rather than on `Actor`, so a caller holding
 *  only an identity string — `loop-capabilities.ts`, reporting what a stamp
 *  would be refused — asks the same predicate instead of restating the regex.
 *  Every `Actor` still satisfies it. */
export function revLoopIteration(actor: { session?: string } | null | undefined): boolean {
  return isLoopSession(actor?.session);
}

/** The subject an administration request names, and so its replay key
 * (WORKFLOW-ADMIN.md). Retries share `attempt:` with first attempts so one id
 * cannot name both. */
function workflowAdminKey(request: WorkflowAdminRequest): string {
  const exact = (label: string, value: unknown): string => {
    if (typeof value !== 'string' || !value || value.trim() !== value) throw new HelmoError(`Workflow administration requires an exact ${label}.`);
    return value;
  };
  switch (request?.op) {
    case 'install': return `install:${exact('workflow_id', request.definition?.workflow_id)}@${exact('revision', request.definition?.revision)}`;
    case 'run_start': return `run:${exact('run id', request.run_id)}`;
    case 'attempt_create':
    case 'retry': return `attempt:${exact('attempt id', request.attempt_id)}`;
    case 'manifest_add': return `manifest:${exact('manifest id', request.manifest?.id)}`;
    case 'requirement_add': return `requirement:${exact('requirement id', request.requirement?.id)}`;
    case 'outcome': return `outcome:${exact('attempt id', request.attempt_id)}`;
    case 'cancel_attempt': exact('reason', request.reason); return `cancel-attempt:${exact('attempt id', request.attempt_id)}`;
    case 'cancel_run': exact('reason', request.reason); return `cancel-run:${exact('run id', request.run_id)}`;
    default: throw new HelmoError(`Unknown workflow administration operation ${JSON.stringify((request as { op?: unknown })?.op)}.`);
  }
}

/** JSON with object keys sorted, so a replay compares by content rather than
 * by the order a caller happened to write its fields in. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : item));
}

/** The roadmap statuses that hold the human's go: Planned (nothing underway
 *  yet) and Active, plus the historical labels a store may still carry for them
 *  (`ship_next`, `shipping`). The roadmap's own AUTHORIZED set, read raw so
 *  the Work store needs no roadmap code to bound by it. */
const SHIP_NEXT_STATUSES = "'Planned', 'Active', 'ship_next', 'shipping'";

/** The roadmap's current Ship Next project ids, read-only. Throws when the
 *  roadmap is missing or is not a roadmap, so the caller can fail closed. */
function readShipNext(path: string): string[] {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    return (db.prepare(`SELECT id FROM projects WHERE status IN (${SHIP_NEXT_STATUSES}) ORDER BY id`).all() as { id: string }[]).map((r) => r.id);
  } finally {
    db.close();
  }
}

/** When each current Ship Next project last entered Ship Next, read-only
 *  from the roadmap's own event log. Entering Ship Next writes no
 *  Work event, so this is the only record of the moment a ticket came into a
 *  seat's scope. Entry is the human's go (`ship_next_set`) or a status move
 *  from outside the work phase into it, as a paused delivery resuming;
 *  Planned to Active stays inside it and is no entry. Throws like
 *  readShipNext; wake callers treat that as no edge. */
function readShipNextEntered(path: string): Map<string, string> {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const rows = db
      .prepare(
        `SELECT p.id AS id, MAX(e.ts) AS ts FROM projects p
         JOIN events e ON e.subject_id = p.id AND (
           e.event_type IN ('ship_next_set', 'ready_dispatched')
           OR (e.event_type = 'updated'
               AND json_extract(e.payload, '$.diffs.status.to') IN (${SHIP_NEXT_STATUSES})
               AND COALESCE(json_extract(e.payload, '$.diffs.status.from'), '') NOT IN (${SHIP_NEXT_STATUSES}))
         )
         WHERE p.status IN (${SHIP_NEXT_STATUSES}) GROUP BY p.id`,
      )
      .all() as { id: string; ts: string }[];
    return new Map(rows.map((r) => [r.id, r.ts]));
  } finally {
    db.close();
  }
}

function now(): string {
  return new Date().toISOString();
}

interface FrictionRow {
  n: number; idem_key: string; group_key: string; kind: FrictionKind; subject: string | null; summary: string;
  observation: string; evidence: string; reporter: string; launch: string | null; ticket: string; launch_ticket: string; reported_at: string;
}

function frictionReport(r: FrictionRow): FrictionReport {
  const reporter = JSON.parse(r.reporter) as FrictionReport['reporter'];
  return {
    id: `F-${r.n}`, group_key: r.group_key, kind: r.kind, subject: r.subject, summary: r.summary,
    observation: JSON.parse(r.observation) as FrictionReport['observation'],
    evidence: JSON.parse(r.evidence) as string[],
    reporter,
    launch: r.launch ? { state: 'known', value: r.launch, source: reporter.source === 'runtime' ? 'runtime_journal' : 'server_bound' } : { state: 'unknown' },
    ticket: JSON.parse(r.ticket) as Known<string>,
    launch_ticket: JSON.parse(r.launch_ticket) as Known<string>,
    reported_at: r.reported_at,
  };
}

interface NoticeRow {
  n: number; idem_key: string; ticket_id: string; text: string; raised_by: string; launch: string | null; raised_at: string;
  ack_by: string | null; ack_actor: string | null; ack_relay: string | null; ack_at: string | null;
}

const NOTICE_SELECT = `SELECT o.*, a.acknowledged_by AS ack_by, a.actor AS ack_actor, a.relay AS ack_relay, a.at AS ack_at
  FROM operator_notices o LEFT JOIN operator_notice_acks a ON a.notice_n = o.n`;

function operatorNotice(r: NoticeRow): OperatorNotice {
  const ackActor = r.ack_actor ? (JSON.parse(r.ack_actor) as NoticeActor) : null;
  return {
    id: `N-${r.n}`, ticket_id: r.ticket_id, text: r.text,
    raised_by: JSON.parse(r.raised_by) as NoticeActor,
    launch: r.launch ? { state: 'known', value: r.launch, source: 'server_bound' } : { state: 'unknown' },
    raised_at: r.raised_at,
    acknowledged: ackActor ? {
      acknowledged_by: r.ack_by!, actor: ackActor,
      relay: r.ack_relay ? (JSON.parse(r.ack_relay) as NoticeRelay) : null,
      relayed_by_agent: ackActor.kind !== 'human', at: r.ack_at!,
    } : null,
  };
}

// A date-only value means the start of that day, UTC — the shape an agent
// actually writes ("not before 2030-01-10"). Everything is normalized to a
// full ISO instant so the queue's comparison can stay a lexicographic one.
// A string Date cannot read is rejected at the door, like a bad schedule:
// stored unchecked it would become a gate that never opens, and nothing
// would say so.
function parseNotBefore(value: string): string {
  const v = value.trim();
  // The zero-padding is not pedantry: '2026-9-10' misses the ISO date form and
  // falls through to the host's own parser, which reads it as LOCAL midnight —
  // a gate quietly off by a timezone, in the one direction nobody checks.
  const dateOnly = !v.includes('T') && !v.includes(':');
  const d = dateOnly && !/^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(NaN) : new Date(dateOnly ? `${v}T00:00:00.000Z` : v);
  if (Number.isNaN(d.getTime())) {
    throw new HelmoError(
      `not_before "${value}" is not a date. Use 'YYYY-MM-DD' (zero-padded; the gate opens at 00:00 UTC that day) or a full ISO instant like '2030-01-10T14:00:00Z'.`,
    );
  }
  return d.toISOString();
}

// A lane names the stream of work a pool worker serves, and its workspace
//. It is checked at the door because a near-miss value is a ticket
// no worker will ever claim: held visibly, but held.
const LANE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export function parseLane(value: string): string {
  if (!LANE.test(value)) {
    throw new HelmoError(`lane "${value}" is not a lane name. Use lowercase letters, digits and hyphens, starting with a letter or digit, at most 40 characters (e.g. 'frontend').`);
  }
  return value;
}

// A sitting line tells the dashboard what the conversation is for. It is
// neither a request to perform an action nor permission to claim a ticket.
function parseSitting(
  value: string | boolean | undefined,
  withAgent: string | undefined,
): { needs_human: boolean; sitting: string | null; sitting_with: string | null } | undefined {
  const agent = withAgent?.trim();
  if (value === undefined) {
    if (withAgent === undefined) return undefined;
    throw new HelmoError('sitting_with names the agent to sit with, so it only means something alongside needs_human. Mark the sitting in the same call.');
  }
  if (value === false) return { needs_human: false, sitting: null, sitting_with: null };
  if (value === true) {
    throw new HelmoError(
      'needs_human takes the one line the sitting needs, not `true`. Say what the sitting is for, concretely enough to decide whether to pick it up without opening the ticket — e.g. "Twenty minutes going through the three shortlisted vendors and picking one". Pass false to clear the marker.',
    );
  }
  const line = value.trim();
  if (line.length < 20 || !/\s/.test(line)) {
    throw new HelmoError(
      `needs_human "${line}" does not say what the sitting needs. Write the line the human reads on the dashboard: what the sitting is for, and roughly what it costs him.`,
    );
  }
  return { needs_human: true, sitting: line, sitting_with: agent || null };
}

// What the work produced, in the author's own words. Closing work
// without it is how a `done` status became the only account of a day's work:
// the record said the ticket ended, and a reader had to open the body and
// guess what came out of it. The gate is here rather than at the tool
// boundary because the CLI and in-process callers never pass that boundary,
// and an account only one surface requires is an account the reading cannot
// rely on.
//
// `author` and `recorded_at` are refused rather than accepted-and-overwritten:
// a caller that believes it stamped the account would otherwise never learn
// that Helmo did.
// Validation and stamping are separate calls because they happen at
// different moments: a bad value must refuse before the transaction opens, and
// `recorded_at` is the event's own timestamp, which only exists inside it.
function normalizeCompletionAccount(input: CompletionAccountInput): CompletionAccountInput {
  for (const field of ['author', 'recorded_at'] as const) {
    if (Object.prototype.hasOwnProperty.call(input, field)) {
      throw new HelmoError(`completion_account.${field} is Helmo's to record, not the caller's — it is taken from the writing actor and the event time. Send only {category, summary}.`);
    }
  }
  if (!COMPLETION_CATEGORIES.includes(input.category)) {
    throw new HelmoError(
      `completion_account.category "${input.category}" is not a work category. One of: ${COMPLETION_CATEGORIES.join(', ')}. The ticket's own \`type\` is a routing noun and is never read as one of these.`,
    );
  }
  rejectSwallowedMarkup({ summary: input.summary });
  const summary = (input.summary ?? '').trim();
  const length = [...summary].length;
  if (!length) {
    throw new HelmoError('completion_account.summary is required: say the OUTCOME in one paragraph — what someone can now do, what now works, what was decided — not the activity that produced it.');
  }
  if (length > COMPLETION_SUMMARY_MAX) {
    throw new HelmoError(`completion_account.summary is ${length} characters; the ceiling is ${COMPLETION_SUMMARY_MAX}. This is the line read in a list beside nine others — the ticket body is where the detail belongs.`);
  }
  return { category: input.category, summary };
}

/** A brief, validated before the transaction opens. Every ceiling refuses
 *  rather than truncating: a brief is the authoritative current record, and a
 *  record silently cut at a ceiling is data loss, not a
 *  tidier version of it. The message says what the overage is so the author
 *  can decide what moves to the body — which is where the account belongs. */
function normalizeBrief(input: BriefInput): Required<BriefInput> {
  for (const field of ['author', 'recorded_at'] as const) {
    if (Object.prototype.hasOwnProperty.call(input, field)) {
      throw new HelmoError(`brief.${field} is Helmo's to record, not the caller's — it is taken from the writing actor and the event time. Send only {objective, obligations, acceptance, state, blockers}.`);
    }
  }
  const paragraph = (name: 'objective' | 'state'): string => {
    rejectSwallowedMarkup({ [name]: input[name] });
    const text = (input[name] ?? '').trim();
    const length = [...text].length;
    if (!length) {
      throw new HelmoError(
        name === 'objective'
          ? 'brief.objective is required: one paragraph saying what this work is FOR. A brief with no objective is not a current record of anything.'
          : 'brief.state is required: one paragraph saying where the work stands NOW. That sentence is the whole reason a reader asks for the brief instead of paging the body.',
      );
    }
    if (length > BRIEF_FIELD_MAX) {
      throw new HelmoError(`brief.${name} is ${length} characters; the ceiling is ${BRIEF_FIELD_MAX}. The brief is the current record — the account of how it got here belongs in the body.`);
    }
    return text;
  };
  const list = (name: 'obligations' | 'acceptance' | 'blockers'): string[] => {
    const items = (input[name] ?? []).map((item) => (item ?? '').trim()).filter(Boolean);
    if (items.length > BRIEF_ITEMS_MAX) {
      throw new HelmoError(`brief.${name} has ${items.length} items; the ceiling is ${BRIEF_ITEMS_MAX}. Past that the work has stopped being one ticket — split it.`);
    }
    items.forEach((item, i) => {
      rejectSwallowedMarkup({ [`${name}[${i}]`]: item });
      const length = [...item].length;
      if (length > BRIEF_ITEM_MAX) {
        throw new HelmoError(`brief.${name}[${i}] is ${length} characters; the ceiling is ${BRIEF_ITEM_MAX}. One obligation, condition or blocker to a line.`);
      }
    });
    return items;
  };
  const brief = {
    objective: paragraph('objective'),
    obligations: list('obligations'),
    acceptance: list('acceptance'),
    state: paragraph('state'),
    blockers: list('blockers'),
  };
  // The binding ceiling, and the one the read path depends on: a brief is
  // served whole and never bounded, so it has to fit before it is stored.
  const bytes = Buffer.byteLength(JSON.stringify(brief));
  if (bytes > BRIEF_BYTES) {
    throw new HelmoError(
      `This brief is ${bytes} bytes; the ceiling is ${BRIEF_BYTES}. A brief is served whole on every read, which is what makes it the authority, so it has to fit — move ${bytes - BRIEF_BYTES} bytes of it into the body.`,
    );
  }
  return brief;
}

function validateActor(actor: Actor): void {
  if (!actor?.name || !actor?.kind) {
    throw new HelmoError(
      'No actor identity. Configure HELMO_ACTOR (JSON with at least {"name", "kind"}) in the MCP server environment, or pass an "actor" param. Provenance requires knowing who writes.',
    );
  }
  if (actor.kind === 'agent' && (!actor.model || !actor.version)) {
    throw new HelmoError(
      `Actor "${actor.name}" has kind "agent" but is missing model and/or version. Agents must identify their model ID and harness version — this is what makes corrections verifiable. Example: {"name":"${actor.name}","kind":"agent","model":"claude-sonnet-5","version":"1.0"}.`,
    );
  }
}

// A mis-serialized tool call dumps parameter markup — and every field
// after the break — into the first free-text field, and the swallowed fields
// are silently lost. Detection lives store-side because the writing agent is,
// by definition, the one whose serialization is broken. Matches the tool-call
// tag vocabulary with or without a namespace prefix.
const TOOLCALL_MARKUP = /<\/?([a-z]+:)?(parameter|invoke|function_calls)[\s>=]/i;

function rejectSwallowedMarkup(fields: Record<string, string | undefined | null>): void {
  for (const [name, value] of Object.entries(fields)) {
    if (!value) continue;
    if (TOOLCALL_MARKUP.test(value) || value.includes(`</${name}>`)) {
      throw new HelmoError(
        `The "${name}" text contains tool-call parameter markup ("</${name}>", "<parameter name=", or similar) — the signature of a mis-serialized call, where every field after the break is swallowed into this one and silently lost (H-71). Nothing was stored. Re-send the write with each field as its own parameter. If you are deliberately quoting such markup, break the tag (e.g. "< parameter") so it cannot be mistaken for a serialization fault.`,
      );
    }
  }
}

const IMMUTABLE_COMMIT_REF = /^[^\s@]+@[0-9a-f]{40}$/;

function normalizeArtifacts(input: ProductArtifact[] | undefined): ProductArtifact[] {
  if (!input?.length) throw new HelmoError('Product completion requires at least one artifact: {ref: "repo@<full 40-character commit>", author: "name"}.');
  const artifacts = input.map((a) => {
    const author_context = authorReviewBasis(a.author_context);
    return { ref: a.ref?.trim(), author: a.author?.trim(), ...(author_context ? { author_context } : {}) };
  });
  for (const a of artifacts) {
    if (!IMMUTABLE_COMMIT_REF.test(a.ref)) {
      throw new HelmoError(`Artifact ref "${a.ref}" is not immutable. Use repo@ followed by the full 40-character lowercase commit hash.`);
    }
    if (!a.author) throw new HelmoError(`Artifact ${a.ref} is missing its author name.`);
  }
  if (new Set(artifacts.map((a) => a.ref)).size !== artifacts.length) throw new HelmoError('Each completed ref must appear once.');
  return artifacts.sort((a, b) => a.ref.localeCompare(b.ref));
}

/** A repo name as an artifact ref carries it: everything before the `@`. It is
 *  validated rather than pattern-matched because the query it feeds compares an
 *  exact prefix — `[^\s@]+` admits `%` and `_`, so a LIKE would silently widen
 *  the question for some repo names and not others. */
function normalizeRepo(input: string | undefined): string {
  const repo = input?.trim();
  if (!repo) throw new HelmoError('Asking by repo requires its name: the part of an artifact ref before the "@".');
  if (/[\s@]/.test(repo)) throw new HelmoError(`"${repo}" is not a repo name. It is the part of an artifact ref before the "@", so it contains neither "@" nor whitespace.`);
  return repo;
}

/** The owner's own statement, validated whole or refused whole.
 *
 *  Nothing here can establish that the checks were run — no record can — so
 *  this is not a quality bar and does not pretend to be one. It refuses the
 *  two shapes that would make the claim worthless as a record: an incomplete
 *  one, where a missing field would read as an unstated check rather than as a
 *  broken write; and a one-word gesture, where "ok" or "done" would stand in
 *  the place a reader goes to find out what was actually checked. The bar that
 *  bites is in the publication gate, which re-runs the mechanical checks
 *  against the same refs.
 *
 *  Every field is required once the key is present, as Roadmap's
 *  `operator_direction` is: an assurance missing its authority is a
 *  seat asserting its own, which is the one thing the provenance exists to
 *  prevent.
 */
function normalizeOwnerAssurance(input: OwnerAssurance | undefined): OwnerAssurance | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new HelmoError('owner_assurance must be an object: {checks: ["…"], direction: {decided_by, source, quote}}.');
  }
  const checks = (input.checks ?? []).map((c) => (typeof c === 'string' ? c.trim() : ''));
  if (!checks.length) {
    throw new HelmoError('owner_assurance.checks is required: say which substantive checks you actually ran on exactly these refs, one statement each, with the evidence a reader would go and look at. An assurance naming no checks is a signature on an empty page.');
  }
  for (const check of checks) {
    if (!check) throw new HelmoError('Every owner_assurance.checks entry must say something; an empty one was supplied.');
    if (!/\S\s+\S/.test(check)) {
      throw new HelmoError(`owner_assurance.checks entry ${JSON.stringify(check)} is one word. A reader asking what was checked needs the statement, not the label.`);
    }
  }
  const direction = input.direction;
  if (!direction || typeof direction !== 'object' || Array.isArray(direction)) {
    throw new HelmoError('owner_assurance.direction is required: {decided_by, source, quote} — who retired the independent review for this record, where that decision is on the record, and in their own words.');
  }
  const fields: Record<string, string> = {};
  for (const name of ['decided_by', 'source', 'quote'] as const) {
    const value = typeof direction[name] === 'string' ? direction[name].trim() : '';
    if (!value) throw new HelmoError(`owner_assurance.direction.${name} is required. An assurance recorded without its full provenance is refused whole, so an absent field can never read as an unstated one.`);
    fields[name] = value;
  }
  rejectSwallowedMarkup({ quote: fields.quote, source: fields.source, decided_by: fields.decided_by, ...Object.fromEntries(checks.map((c, i) => [`checks[${i}]`, c])) });
  return { checks, direction: { decided_by: fields.decided_by, source: fields.source, quote: fields.quote } };
}

function normalizeRefs(input: string[] | undefined): string[] {
  if (!input?.length) throw new HelmoError('Acceptance verdict requires the exact refs reviewed.');
  const refs = input.map((r) => r.trim()).sort();
  for (const ref of refs) {
    if (!IMMUTABLE_COMMIT_REF.test(ref)) {
      throw new HelmoError(`Verdict ref "${ref}" is not immutable. Use repo@ followed by the full 40-character lowercase commit hash.`);
    }
  }
  if (new Set(refs).size !== refs.length) throw new HelmoError('Each reviewed ref must appear once.');
  return refs;
}

export class Store {
  private db: Database.Database;
  private installation?: Installation;
  private workflowActor?: Actor;
  private functions: OperatingFunctions;

  constructor(path: string, installation?: Installation, workflowActor?: Actor | null) {
    this.installation = installation;
    this.workflowActor = workflowActor ?? undefined;
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    // WAL lets readers run alongside the one writer, but a second WRITER gets
    // SQLITE_BUSY with no retry window unless we ask for one — and every open
    // is a writer, since the constructor below migrates. Five seconds is far
    // beyond any legitimate write here (single-row inserts on a local file,
    // milliseconds) and exists to absorb pileups: four loops polling, a sweep
    // spawning schedule instances, the dashboard answering. It is the ceiling
    // on how long any caller stalls behind a writer, so it must stay well
    // under the callers' own patience — rev polls on 60s.
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('foreign_keys = ON');
    // The pragma alone is not enough, and the gap is silent: every write here
    // runs in a transaction that reads first (minting an id, loading a ticket),
    // so a DEFERRED begin only asks for the write lock partway through — and
    // SQLite refuses that upgrade with an instant SQLITE_BUSY rather than
    // waiting, because waiting mid-transaction is how deadlocks happen. The
    // busy_timeout never gets a chance to apply. Every write transaction below
    // therefore runs .immediate(): the lock is taken at BEGIN, where waiting is
    // safe and the timeout does its job. Removing an .immediate() reintroduces
    // immediate lock-upgrade failures under contention.
    this.db.exec(SCHEMA);
    this.db.exec(FUNCTION_SCHEMA);
    this.functions = new OperatingFunctions(this.db);
    // Additive migration for stores created before recurring templates.
    try {
      this.db.exec('ALTER TABLE tickets ADD COLUMN schedule TEXT');
    } catch {
      /* column already exists */
    }
    // Additive migration for stores created before the project tag.
    try {
      this.db.exec('ALTER TABLE tickets ADD COLUMN project TEXT');
    } catch {
      /* column already exists */
    }
    // Additive migration for stores created before the date gate.
    try {
      this.db.exec('ALTER TABLE tickets ADD COLUMN not_before TEXT');
    } catch {
      /* column already exists */
    }
    try { this.db.exec('ALTER TABLE tickets ADD COLUMN obstacle TEXT'); } catch { /* already exists */ }
    try {
      this.db.exec('ALTER TABLE tickets ADD COLUMN capacity_hold TEXT');
    } catch {
      /* column already exists */
    }
    try {
      this.db.exec('ALTER TABLE tickets ADD COLUMN needs_human INTEGER NOT NULL DEFAULT 0');
    } catch {
      /* column already exists */
    }
    // Additive migration for the line a sitting carries. Tickets
    // marked before it exists keep needs_human with a null sitting; the
    // dashboard says so rather than guessing.
    try {
      this.db.exec('ALTER TABLE tickets ADD COLUMN sitting TEXT');
    } catch {
      /* column already exists */
    }
    // Additive migration for the agent a sitting is with. Rows
    // marked before it exists keep a null, and the dashboard says it does not
    // know rather than naming a seat nobody chose.
    try {
      this.db.exec('ALTER TABLE tickets ADD COLUMN sitting_with TEXT');
    } catch {
      /* column already exists */
    }
    // Additive migration for stores created before workstream seats.
    try {
      this.db.exec('ALTER TABLE workstreams ADD COLUMN seat TEXT');
    } catch {
      /* column already exists */
    }
    // Additive migration for stores created before spend acknowledgement.
    try {
      this.db.exec('ALTER TABLE hygiene_dispositions ADD COLUMN at_cost REAL');
    } catch {
      /* column already exists */
    }
    try {
      this.db.exec('ALTER TABLE tickets ADD COLUMN workflow_attempt_id TEXT');
    } catch {
      /* column already exists */
    }
    try {
      this.db.exec('ALTER TABLE tickets ADD COLUMN release_handoff TEXT');
    } catch {
      /* column already exists */
    }
    // Additive migration for the lane a pool worker serves. Every
    // existing ticket stays lane-null, which is exactly what every installed
    // caller (no --lane) selects, so nothing it can see changes.
    try {
      this.db.exec('ALTER TABLE tickets ADD COLUMN lane TEXT');
    } catch {
      /* column already exists */
    }
    // Additive migration for the concise completion account. Every
    // ticket closed before it existed stays null, which the reading states as
    // missing; nothing is back-filled from a title, a note or a done status.
    try {
      this.db.exec('ALTER TABLE tickets ADD COLUMN completion_account TEXT');
    } catch {
      /* column already exists */
    }
    // Additive migration for the authoritative current record. Every
    // existing ticket stays brief-null, which reads as unrecorded: the
    // division between what is live and what is discharged is the author's to
    // make, and a brief derived from a body would be exactly the accidental
    // authority this field exists to prevent.
    try {
      this.db.exec('ALTER TABLE tickets ADD COLUMN brief TEXT');
    } catch {
      /* column already exists */
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_tickets_lane ON tickets(lane) WHERE lane IS NOT NULL');
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_tickets_workflow_attempt ON tickets(workflow_attempt_id) WHERE workflow_attempt_id IS NOT NULL');
    // Two event lookups read JSON on every row without these: hygiene's
    // silent-assignee MAX(ts) per open reservation, and materializeDue's
    // last-due per template, which runs inside an IMMEDIATE transaction and so
    // holds the write lock for the whole scan. On a 23k-event store eight
    // concurrent pollers exhausted the 5s busy_timeout; indexed, none did. The
    // expressions must stay character-identical to the queries' or SQLite will
    // not use them.
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_events_actor_name_ts ON events(json_extract(actor, '$.name'), ts)");
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_events_spawned_due ON events(json_extract(payload, '$.spawned_from'), json_extract(payload, '$.due')) WHERE event_type = 'created'",
    );

    // Compatibility migration: older answers reopened the ticket but left the legacy
    // needs_human / sitting markers materialized. Clear each one only when the
    // latest genuine resume answer is newer than the event that established
    // THAT marker; a later, independent marker remains untouched, and so does
    // a current release handoff, whose sitting has its own lifecycle.
    //
    // Keep this migration aligned with replay: compare recency per marker,
    // regardless of status, and honor explicit false clear_sitting values.
    const legacyResumeAnswer = `
      EXISTS (
        SELECT 1 FROM events a
         WHERE a.ticket_id = tickets.id AND a.event_type = 'answered'
           AND COALESCE(json_extract(a.payload, '$.resolution'), 'resume') = 'resume'
           AND COALESCE(json_extract(a.payload, '$.clear_sitting'), 1) = 1
           AND a.seq > COALESCE((
             SELECT MAX(m.seq) FROM events m
              WHERE m.ticket_id = tickets.id AND (%MARKER%)
           ), 0)
      )`;
    const noCurrentHandoff = `(release_handoff IS NULL OR COALESCE(json_extract(release_handoff, '$.current'), 0) = 0)`;
    this.db.exec(`
      UPDATE tickets SET needs_human = 0
       WHERE needs_human = 1 AND ${noCurrentHandoff}
         AND ${legacyResumeAnswer.replace(
           '%MARKER%',
           `(m.event_type = 'created' AND json_extract(m.payload, '$.needs_human') = 1)
            OR (m.event_type = 'updated' AND json_extract(m.payload, '$.diffs.needs_human.to') = 1)`,
         )}
    `);
    this.db.exec(`
      UPDATE tickets SET sitting = NULL, sitting_with = NULL
       WHERE (sitting IS NOT NULL OR sitting_with IS NOT NULL) AND ${noCurrentHandoff}
         AND ${legacyResumeAnswer.replace(
           '%MARKER%',
           `(m.event_type = 'created' AND json_extract(m.payload, '$.sitting') IS NOT NULL)
            OR (m.event_type = 'updated' AND json_extract(m.payload, '$.diffs.sitting.to') IS NOT NULL)`,
         )}
    `);
  }

  close(): void {
    this.db.close();
  }

  addWorkflowDefinition(definition: WorkflowDefinition): void {
    const workflowId = typeof definition?.workflow_id === 'string' ? definition.workflow_id.trim() : '';
    const revision = typeof definition?.revision === 'string' ? definition.revision.trim() : '';
    if (!workflowId || !revision || !Array.isArray(definition?.stages) || definition.stages.length === 0) {
      throw new HelmoError('A workflow definition requires workflow_id, revision, and at least one stage.');
    }
    const definitionKeys = Object.keys(definition).sort();
    if (definitionKeys.join(',') !== 'revision,stages,workflow_id') throw new HelmoError('Workflow definitions use a closed schema; unknown fields are refused.');
    if (definition.stages.some((stage) => !stage || typeof stage !== 'object' || typeof stage.id !== 'string')) {
      throw new HelmoError('Every workflow stage requires a string id.');
    }
    const ids = definition.stages.map((stage) => stage.id.trim());
    if (definition.stages.some((stage) => stage.id !== stage.id.trim())) throw new HelmoError('Workflow stage ids cannot have surrounding whitespace.');
    if (ids.some((id) => !id) || new Set(ids).size !== ids.length) throw new HelmoError('Workflow stage ids must be non-empty and unique.');
    const known = new Set(ids);
    for (const stage of definition.stages) {
      const stageKeys = Object.keys(stage).sort();
      if (stageKeys.some((key) => !['after', 'entry_scopes', 'exit_scopes', 'id'].includes(key))) throw new HelmoError(`Workflow stage "${stage.id}" uses a closed schema; unknown fields are refused.`);
      if (stage.after !== undefined && (!Array.isArray(stage.after) || stage.after.some((id) => typeof id !== 'string' || !id.trim()))) {
        throw new HelmoError(`Workflow stage "${stage.id}" requires after to be an array of non-empty stage ids.`);
      }
      for (const field of ['entry_scopes', 'exit_scopes'] as const) {
        const scopes = stage[field];
        if (scopes !== undefined && (!Array.isArray(scopes) || scopes.some((scope) => typeof scope !== 'string' || !scope.trim() || scope.trim() !== scope) || new Set(scopes).size !== scopes.length)) {
          throw new HelmoError(`Workflow stage "${stage.id}" requires ${field} to be an array of unique, non-empty exact scopes.`);
        }
      }
      for (const prerequisite of stage.after ?? []) {
        if (!known.has(prerequisite)) throw new HelmoError(`Workflow stage "${stage.id}" names unknown prerequisite "${prerequisite}".`);
      }
    }
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const byId = new Map(definition.stages.map((stage) => [stage.id, stage]));
    const visit = (id: string): void => {
      if (visiting.has(id)) throw new HelmoError(`Workflow definition contains a cycle at stage "${id}".`);
      if (visited.has(id)) return;
      visiting.add(id);
      for (const prerequisite of byId.get(id)!.after ?? []) visit(prerequisite);
      visiting.delete(id); visited.add(id);
    };
    for (const id of ids) visit(id);
    try {
      this.db.prepare('INSERT INTO workflow_definitions (workflow_id, revision, definition, created_at) VALUES (?, ?, ?, ?)')
        .run(workflowId, revision, JSON.stringify(definition), now());
    } catch (error) {
      if (String(error).includes('UNIQUE constraint failed')) throw new HelmoError(`Workflow definition ${workflowId}@${revision} already exists and is immutable.`);
      throw error;
    }
  }

  getWorkflowDefinition(workflowId: string, revision: string): WorkflowDefinition | null {
    const row = this.db.prepare('SELECT definition FROM workflow_definitions WHERE workflow_id = ? AND revision = ?')
      .get(workflowId, revision) as { definition: string } | undefined;
    return row ? JSON.parse(row.definition) as WorkflowDefinition : null;
  }

  addWorkflowRun(input: { id: string; workflow_id: string; definition_revision: string }): void {
    const { id, workflow_id, definition_revision } = input;
    if (![id, workflow_id, definition_revision].every((v) => typeof v === 'string' && v.trim() === v && v.length)) throw new HelmoError('Workflow run ids and definition references must be non-empty strings without surrounding whitespace.');
    if (!this.getWorkflowDefinition(workflow_id, definition_revision)) throw new HelmoError(`Workflow definition ${workflow_id}@${definition_revision} does not exist.`);
    try { this.db.prepare("INSERT INTO workflow_runs (id, workflow_id, definition_revision, state, created_at) VALUES (?, ?, ?, 'created', ?)").run(id, workflow_id, definition_revision, now()); }
    catch (error) { if (String(error).includes('UNIQUE constraint failed')) throw new HelmoError(`Workflow run ${id} already exists and is immutable.`); throw error; }
  }

  addWorkflowAttempt(input: { id: string; run_id: string; stage_id: string; ordinal: number }): void {
    const run = this.db.prepare('SELECT workflow_id, definition_revision FROM workflow_runs WHERE id = ?').get(input.run_id) as { workflow_id: string; definition_revision: string } | undefined;
    if (!run) throw new HelmoError(`Workflow run ${input.run_id} does not exist.`);
    const definition = this.getWorkflowDefinition(run.workflow_id, run.definition_revision)!;
    if (!definition.stages.some((stage) => stage.id === input.stage_id)) throw new HelmoError(`Stage ${input.stage_id} is not in ${run.workflow_id}@${run.definition_revision}.`);
    if (!input.id?.trim() || input.id.trim() !== input.id || !Number.isInteger(input.ordinal) || input.ordinal < 1) throw new HelmoError('Workflow attempts require an exact id and a positive integer ordinal.');
    try { this.db.prepare("INSERT INTO workflow_attempts (id, run_id, stage_id, ordinal, state, created_at) VALUES (?, ?, ?, ?, 'created', ?)").run(input.id, input.run_id, input.stage_id, input.ordinal, now()); }
    catch (error) { if (String(error).includes('UNIQUE constraint failed')) throw new HelmoError(`Workflow attempt ${input.id} or its run/stage/ordinal already exists.`); throw error; }
  }

  recordWorkflowOutcome(input: { attempt_id: string; outcome: WorkflowOutcome }): { attempt_id: string; outcome: WorkflowOutcome } {
    if (!input?.attempt_id?.trim() || !['advanced', 'rejected', 'aborted_quarantined'].includes(input.outcome)) throw new HelmoError('Workflow outcomes require an exact attempt_id and a supported outcome.');
    return this.db.transaction(() => {
      const attempt = this.db.prepare('SELECT state FROM workflow_attempts WHERE id = ?').get(input.attempt_id) as { state: string } | undefined;
      if (!attempt) throw new HelmoError(`Workflow attempt ${input.attempt_id} does not exist.`);
      const prior = this.db.prepare('SELECT outcome FROM workflow_outcomes WHERE attempt_id = ?').get(input.attempt_id) as { outcome: string } | undefined;
      if (prior) {
        const recorded = JSON.parse(prior.outcome) as { outcome: WorkflowOutcome };
        if (recorded.outcome !== input.outcome) throw new HelmoError(`Workflow attempt ${input.attempt_id} already has mutually exclusive outcome ${recorded.outcome}.`);
        return { attempt_id: input.attempt_id, outcome: recorded.outcome };
      }
      if (input.outcome === 'aborted_quarantined' ? attempt.state !== 'quarantined' : attempt.state !== 'running') throw new HelmoError(`Workflow attempt ${input.attempt_id} cannot record ${input.outcome} from state ${attempt.state}.`);
      if (input.outcome === 'advanced') {
        const context = this.db.prepare(`SELECT a.stage_id, r.workflow_id, r.definition_revision FROM workflow_attempts a
          JOIN workflow_runs r ON r.id = a.run_id WHERE a.id = ?`).get(input.attempt_id) as { stage_id: string; workflow_id: string; definition_revision: string };
        const stage = this.getWorkflowDefinition(context.workflow_id, context.definition_revision)!.stages.find((candidate) => candidate.id === context.stage_id)!;
        const gate = this.workflowRequirementGate(context.workflow_id, context.definition_revision, context.stage_id, stage.exit_scopes ?? []);
        if (gate.missing.length || gate.stale.length || gate.failed.length) throw new HelmoError(`workflow_admission_denied ${JSON.stringify({ attempt_id: input.attempt_id, operation: 'advance', ...gate })}`);
        const admission = {
          id: `outcome:${input.attempt_id}:advanced`,
          attempt_id: input.attempt_id,
          operation: 'advance',
          workflow_id: context.workflow_id,
          definition_revision: context.definition_revision,
          requirements: gate.admitted,
        };
        this.db.prepare('INSERT INTO workflow_admissions (id, attempt_id, admission, created_at) VALUES (?, ?, ?, ?)')
          .run(admission.id, input.attempt_id, JSON.stringify(admission), now());
      }
      this.db.prepare('INSERT INTO workflow_outcomes (attempt_id, outcome, created_at) VALUES (?, ?, ?)').run(input.attempt_id, JSON.stringify({ outcome: input.outcome }), now());
      this.db.prepare("UPDATE workflow_attempts SET state = 'complete' WHERE id = ?").run(input.attempt_id);
      return { attempt_id: input.attempt_id, outcome: input.outcome };
    }).immediate();
  }

  retryWorkflowAttempt(input: { id: string; predecessor_attempt_id: string; diagnosis_manifest_id: string; change_manifest_id: string }): void {
    this.db.transaction(() => {
      const predecessor = this.db.prepare(`SELECT a.run_id, a.stage_id, a.ordinal, o.outcome FROM workflow_attempts a LEFT JOIN workflow_outcomes o ON o.attempt_id = a.id WHERE a.id = ?`).get(input.predecessor_attempt_id) as { run_id: string; stage_id: string; ordinal: number; outcome: string | null } | undefined;
      if (!predecessor?.outcome) throw new HelmoError('A retry requires a predecessor with a terminal outcome.');
      const outcome = (JSON.parse(predecessor.outcome) as { outcome: WorkflowOutcome }).outcome;
      if (!['rejected', 'aborted_quarantined'].includes(outcome)) throw new HelmoError(`Outcome ${outcome} cannot be retried.`);
      for (const [kind, id] of [['diagnosis', input.diagnosis_manifest_id], ['change', input.change_manifest_id]] as const) {
        const manifest = this.db.prepare('SELECT attempt_id, kind FROM workflow_manifests WHERE id = ?').get(id) as { attempt_id: string; kind: string } | undefined;
        if (!manifest || manifest.attempt_id !== input.predecessor_attempt_id || manifest.kind !== kind) throw new HelmoError(`Retry ${kind} evidence must be a ${kind} manifest on the predecessor attempt.`);
      }
      const change = JSON.parse((this.db.prepare('SELECT manifest FROM workflow_manifests WHERE id = ?').get(input.change_manifest_id) as { manifest: string }).manifest) as WorkflowManifest;
      const rejected = this.db.prepare("SELECT manifest FROM workflow_manifests WHERE attempt_id = ? AND kind IN ('input', 'output')")
        .all(input.predecessor_attempt_id).map((row) => JSON.parse((row as { manifest: string }).manifest) as WorkflowManifest);
      const subjectKey = (subjects: string[]): string => [...subjects].sort().join('\n');
      if (rejected.some((manifest) => subjectKey(manifest.subjects) === subjectKey(change.subjects))) throw new HelmoError('Retry change evidence must differ from every predecessor input and output subject set.');
      const existing = this.db.prepare('SELECT predecessor_attempt_id, diagnosis_manifest_id, change_manifest_id FROM workflow_retries WHERE attempt_id = ?').get(input.id) as Record<string, string> | undefined;
      if (existing) {
        if (existing.predecessor_attempt_id === input.predecessor_attempt_id && existing.diagnosis_manifest_id === input.diagnosis_manifest_id && existing.change_manifest_id === input.change_manifest_id) return;
        throw new HelmoError(`Workflow retry ${input.id} already exists with different evidence.`);
      }
      this.addWorkflowAttempt({ id: input.id, run_id: predecessor.run_id, stage_id: predecessor.stage_id, ordinal: predecessor.ordinal + 1 });
      this.db.prepare('INSERT INTO workflow_retries (attempt_id, predecessor_attempt_id, diagnosis_manifest_id, change_manifest_id, created_at) VALUES (?, ?, ?, ?, ?)').run(input.id, input.predecessor_attempt_id, input.diagnosis_manifest_id, input.change_manifest_id, now());
    }).immediate();
  }

  addWorkflowManifest(manifest: WorkflowManifest): void {
    if (!manifest?.id?.trim() || manifest.id.trim() !== manifest.id || !manifest.attempt_id?.trim() || !manifest.kind?.trim()) throw new HelmoError('Workflow manifests require exact id, attempt_id, and kind values.');
    if (!Array.isArray(manifest.subjects) || !manifest.subjects.length || manifest.subjects.some((v) => typeof v !== 'string' || !v.trim()) || new Set(manifest.subjects).size !== manifest.subjects.length) throw new HelmoError('Workflow manifests require unique, non-empty exact subjects.');
    if (!Array.isArray(manifest.creators) || !manifest.creators.length || manifest.creators.some((a) => !a?.name?.trim() || !ACTOR_KINDS.includes(a.kind))) throw new HelmoError('Workflow manifests require at least one creator with an exact name and actor kind.');
    if (manifest.kind === 'operation') {
      const fields = ['target', 'recipient', 'tenant', 'data_class', 'visibility', 'cost', 'effect'] as const;
      if (!manifest.operation || fields.some((field) => typeof manifest.operation![field] !== 'string' || !manifest.operation![field].trim() || manifest.operation![field].trim() !== manifest.operation![field])) throw new HelmoError(`Operation manifests require exact ${fields.join(', ')} values.`);
      if (typeof manifest.operation.is_test !== 'boolean' || typeof manifest.operation.recipient_in_registry !== 'boolean') throw new HelmoError('Operation manifests require exact is_test and recipient_in_registry evidence.');
    } else if (manifest.operation) throw new HelmoError('Only operation manifests may carry operation fields.');
    if (!this.db.prepare('SELECT 1 FROM workflow_attempts WHERE id = ?').get(manifest.attempt_id)) throw new HelmoError(`Workflow attempt ${manifest.attempt_id} does not exist.`);
    if (manifest.supersedes_manifest_id) {
      const prior = this.db.prepare('SELECT attempt_id, kind FROM workflow_manifests WHERE id = ?').get(manifest.supersedes_manifest_id) as { attempt_id: string; kind: string } | undefined;
      if (!prior || prior.attempt_id !== manifest.attempt_id || prior.kind !== manifest.kind) throw new HelmoError('A superseding manifest must replace an existing manifest from the same attempt and kind.');
    }
    try { this.db.transaction(() => {
      this.db.prepare('INSERT INTO workflow_manifests (id, attempt_id, kind, manifest, created_at) VALUES (?, ?, ?, ?, ?)').run(manifest.id, manifest.attempt_id, manifest.kind, JSON.stringify(manifest), now());
      if (manifest.supersedes_manifest_id) this.invalidateWorkflowFromManifest(manifest.supersedes_manifest_id, `manifest:${manifest.id}`);
    })(); }
    catch (error) { if (String(error).includes('UNIQUE constraint failed')) throw new HelmoError(`Workflow manifest ${manifest.id} already exists and is immutable.`); throw error; }
  }

  private invalidateWorkflowFromManifest(manifestId: string, source: string): void {
    const rows = this.db.prepare(`SELECT DISTINCT a.attempt_id FROM workflow_admissions a
      WHERE EXISTS (SELECT 1 FROM json_each(a.admission, '$.requirements') r
        WHERE json_extract(r.value, '$.manifest_id') = ?)`)
      .all(manifestId) as { attempt_id: string }[];
    this.invalidateWorkflowAttempts(rows.map((row) => row.attempt_id), 'manifest_superseded', source);
  }

  private invalidateWorkflowFromDecision(decisionId: string, source: string): void {
    const rows = this.db.prepare(`SELECT DISTINCT a.attempt_id FROM workflow_admissions a
      WHERE EXISTS (SELECT 1 FROM json_each(a.admission, '$.requirements') r
        WHERE json_extract(r.value, '$.decision_id') = ?)`)
      .all(decisionId) as { attempt_id: string }[];
    this.invalidateWorkflowAttempts(rows.map((row) => row.attempt_id), 'decision_revoked', source);
  }

  private invalidateWorkflowAttempts(seedIds: string[], reason: string, source: string): void {
    const queue = [...seedIds];
    const affected = new Set<string>();
    while (queue.length) {
      const id = queue.shift()!;
      if (affected.has(id)) continue;
      affected.add(id);
      const row = this.db.prepare(`SELECT a.run_id, a.stage_id, r.workflow_id, r.definition_revision
        FROM workflow_attempts a JOIN workflow_runs r ON r.id = a.run_id WHERE a.id = ?`).get(id) as
        { run_id: string; stage_id: string; workflow_id: string; definition_revision: string } | undefined;
      if (!row) continue;
      const definition = this.getWorkflowDefinition(row.workflow_id, row.definition_revision);
      const descendants = new Set([row.stage_id]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const stage of definition?.stages ?? []) if ((stage.after ?? []).some((p) => descendants.has(p)) && !descendants.has(stage.id)) {
          descendants.add(stage.id); changed = true;
        }
      }
      const downstream = this.db.prepare(`SELECT id FROM workflow_attempts WHERE run_id = ? AND stage_id IN (${[...descendants].map(() => '?').join(',')})`)
        .all(row.run_id, ...descendants) as { id: string }[];
      for (const candidate of downstream) if (!affected.has(candidate.id)) queue.push(candidate.id);
    }
    const insert = this.db.prepare('INSERT INTO workflow_invalidations (attempt_id, reason, source, created_at) VALUES (?, ?, ?, ?)');
    const quarantine = this.db.prepare("UPDATE workflow_attempts SET state = 'quarantined' WHERE id = ?");
    for (const id of affected) {
      if (!this.db.prepare('SELECT 1 FROM workflow_invalidations WHERE attempt_id = ? AND reason = ? AND source = ?').get(id, reason, source)) insert.run(id, reason, source, now());
      quarantine.run(id);
    }
  }

  private workflowRequirementGate(workflowId: string, revision: string, stageId: string, scopes: string[], excludedScopes: string[] = []): {
    missing: string[]; stale: string[]; failed: string[]; admitted: { requirement_id: string; manifest_id: string; decision_id: string; verdict: string }[];
  } {
    const rows = this.db.prepare('SELECT id, requirement FROM workflow_requirements WHERE workflow_id = ? AND definition_revision = ? ORDER BY id')
      .all(workflowId, revision) as { id: string; requirement: string }[];
    const applicable = rows.map((row) => ({ row, requirement: JSON.parse(row.requirement) as WorkflowRequirement }))
      .filter(({ requirement }) => (!requirement.stage_id || requirement.stage_id === stageId)
        && (scopes.includes(requirement.scope) || (!excludedScopes.includes(requirement.scope) && scopes.length === 0)));
    const missing = scopes.filter((scope) => !applicable.some(({ requirement }) => requirement.scope === scope)).map((scope) => `scope:${scope}`);
    const stale: string[] = [];
    const failed: string[] = [];
    const admitted: { requirement_id: string; manifest_id: string; decision_id: string; verdict: string }[] = [];
    for (const { row, requirement } of applicable) {
      if (this.db.prepare("SELECT 1 FROM workflow_manifests WHERE json_extract(manifest, '$.supersedes_manifest_id') = ? LIMIT 1").get(requirement.subject_manifest_id)) {
        stale.push(`requirement:${requirement.id}`); continue;
      }
      const decisions = this.db.prepare('SELECT decision FROM workflow_decisions WHERE requirement_id = ? AND manifest_id = ? ORDER BY rowid')
        .all(requirement.id, requirement.subject_manifest_id).map((item) => JSON.parse((item as { decision: string }).decision) as WorkflowDecision);
      const revoked = new Set(decisions.filter((decision) => decision.verdict === 'revocation').map((decision) => decision.revokes_decision_id));
      const standing = decisions.filter((decision) => decision.verdict !== 'revocation' && !revoked.has(decision.id)).at(-1);
      if (!standing) (decisions.length ? stale : missing).push(`requirement:${requirement.id}`);
      else if (standing.verdict === 'fail') failed.push(`requirement:${requirement.id}`);
      else admitted.push({ requirement_id: requirement.id, manifest_id: requirement.subject_manifest_id, decision_id: standing.id, verdict: standing.verdict });
    }
    return { missing, stale, failed, admitted };
  }

  addWorkflowRequirement(requirement: WorkflowRequirement): void {
    if (!requirement?.id?.trim() || !requirement.scope?.trim() || !requirement.subject_manifest_id?.trim()) throw new HelmoError('Workflow requirements require id, scope, and an exact subject manifest.');
    if (!this.getWorkflowDefinition(requirement.workflow_id, requirement.definition_revision)) throw new HelmoError(`Workflow definition ${requirement.workflow_id}@${requirement.definition_revision} does not exist.`);
    if (requirement.stage_id && !this.getWorkflowDefinition(requirement.workflow_id, requirement.definition_revision)!.stages.some((stage) => stage.id === requirement.stage_id)) throw new HelmoError(`Workflow requirement ${requirement.id} names unknown stage ${requirement.stage_id}.`);
    const subject = this.db.prepare(`SELECT r.workflow_id, r.definition_revision FROM workflow_manifests m
      JOIN workflow_attempts a ON a.id = m.attempt_id JOIN workflow_runs r ON r.id = a.run_id WHERE m.id = ?`).get(requirement.subject_manifest_id) as { workflow_id: string; definition_revision: string } | undefined;
    if (!subject) throw new HelmoError(`Subject manifest ${requirement.subject_manifest_id} does not exist.`);
    if (subject.workflow_id !== requirement.workflow_id || subject.definition_revision !== requirement.definition_revision) throw new HelmoError(`Subject manifest ${requirement.subject_manifest_id} belongs to ${subject.workflow_id}@${subject.definition_revision}, not ${requirement.workflow_id}@${requirement.definition_revision}.`);
    const allowed = new Set(['pass', 'fail', 'selection']);
    if (!requirement.allowed_verdicts?.length || requirement.allowed_verdicts.some((v) => !allowed.has(v))) throw new HelmoError('Workflow requirements need at least one allowed verdict.');
    if (!requirement.authorities?.length || requirement.authorities.some((a) => !a?.name?.trim() || !ACTOR_KINDS.includes(a.kind))) throw new HelmoError('Workflow requirements need at least one exact actor authority.');
    if (!['none', 'different_from_manifest_creators'].includes(requirement.independence)) throw new HelmoError('Workflow requirement independence is invalid.');
    try { this.db.prepare('INSERT INTO workflow_requirements (id, workflow_id, definition_revision, requirement, created_at) VALUES (?, ?, ?, ?, ?)').run(requirement.id, requirement.workflow_id, requirement.definition_revision, JSON.stringify(requirement), now()); }
    catch (error) { if (String(error).includes('UNIQUE constraint failed')) throw new HelmoError(`Workflow requirement ${requirement.id} already exists and is immutable.`); throw error; }
  }

  recordWorkflowDecision(decision: Omit<WorkflowDecision, 'actor'>): WorkflowDecision {
    const actor = this.workflowActor;
    if (!actor) throw new HelmoError('Workflow decisions require a trusted runtime actor; caller-supplied identity is not accepted.');
    validateActor(actor);
    if (!decision?.id?.trim() || !decision.source?.trim()) throw new HelmoError('Workflow decisions require an immutable id and original decision source.');
    const row = this.db.prepare('SELECT requirement FROM workflow_requirements WHERE id = ?').get(decision.requirement_id) as { requirement: string } | undefined;
    if (!row) throw new HelmoError(`Workflow requirement ${decision.requirement_id} does not exist.`);
    const requirement = JSON.parse(row.requirement) as WorkflowRequirement;
    if (decision.manifest_id !== requirement.subject_manifest_id) throw new HelmoError(`Decision manifest ${decision.manifest_id} is stale or outside requirement ${requirement.id}; expected ${requirement.subject_manifest_id}.`);
    if (!requirement.authorities.some((a) => a.name === actor.name && a.kind === actor.kind)) throw new HelmoError(`Actor ${actor.kind}:${actor.name} is not authorized for workflow requirement ${requirement.id}.`);
    const manifestRow = this.db.prepare('SELECT manifest FROM workflow_manifests WHERE id = ?').get(decision.manifest_id) as { manifest: string } | undefined;
    if (!manifestRow) throw new HelmoError(`Workflow manifest ${decision.manifest_id} does not exist.`);
    const manifest = JSON.parse(manifestRow.manifest) as WorkflowManifest;
    if (requirement.independence === 'different_from_manifest_creators' && manifest.creators.some((a) => a.name === actor.name)) throw new HelmoError(`Actor "${actor.name}" created subject manifest ${manifest.id} and cannot decide independent scope ${requirement.scope}.`);
    if (decision.verdict === 'revocation') {
      if (!decision.revokes_decision_id) throw new HelmoError('A workflow revocation must name the exact prior decision it revokes.');
      const prior = this.db.prepare('SELECT requirement_id, manifest_id, decision FROM workflow_decisions WHERE id = ?').get(decision.revokes_decision_id) as { requirement_id: string; manifest_id: string; decision: string } | undefined;
      if (!prior || prior.requirement_id !== requirement.id || prior.manifest_id !== manifest.id || (JSON.parse(prior.decision) as WorkflowDecision).verdict === 'revocation') throw new HelmoError('A workflow revocation must target a standing decision in the same requirement and manifest scope.');
      if (this.db.prepare("SELECT 1 FROM workflow_decisions WHERE json_extract(decision, '$.revokes_decision_id') = ?").get(decision.revokes_decision_id)) throw new HelmoError(`Workflow decision ${decision.revokes_decision_id} is already revoked.`);
    } else if (!requirement.allowed_verdicts.includes(decision.verdict)) throw new HelmoError(`Verdict ${decision.verdict} is not allowed for workflow requirement ${requirement.id}.`);
    const stored: WorkflowDecision = { ...decision, actor };
    const existing = this.db.prepare('SELECT decision FROM workflow_decisions WHERE requirement_id = ? AND manifest_id = ? ORDER BY rowid')
      .all(requirement.id, manifest.id).map((row) => JSON.parse((row as { decision: string }).decision) as WorkflowDecision);
    const revoked = new Set(existing.filter((item) => item.verdict === 'revocation').map((item) => item.revokes_decision_id));
    const superseded = existing.filter((item) => item.verdict !== 'revocation' && !revoked.has(item.id)).at(-1);
    try { this.db.transaction(() => {
      this.db.prepare('INSERT INTO workflow_decisions (id, requirement_id, manifest_id, decision, created_at) VALUES (?, ?, ?, ?, ?)').run(decision.id, decision.requirement_id, decision.manifest_id, JSON.stringify(stored), now());
      if (decision.verdict === 'revocation') this.invalidateWorkflowFromDecision(decision.revokes_decision_id!, `decision:${decision.id}`);
      else if (superseded) this.invalidateWorkflowFromDecision(superseded.id, `decision:${decision.id}`);
    })(); }
    catch (error) { if (String(error).includes('UNIQUE constraint failed')) throw new HelmoError(`Workflow decision ${decision.id} already exists and is immutable.`); throw error; }
    return stored;
  }

  /** The supported writer for workflow objects. The authority rule,
   * revision semantics and security review are WORKFLOW-ADMIN.md: only an
   * environment-bound human or orchestrator outside any supervised session
   * administers, every request names its subject so an identical replay
   * returns the stored result and a different one under the same key refuses,
   * and the whole operation plus its history row is one IMMEDIATE commit. */
  administerWorkflow(actor: Actor, request: WorkflowAdminRequest): Record<string, unknown> {
    validateActor(actor);
    if (!['human', 'orchestrator'].includes(actor.kind) || actor.session || actor.generation) {
      throw new HelmoError(`workflow_admin_unauthorized: ${actor.kind}:${actor.name}${actor.session ? ` (session ${actor.session})` : ''} is not an installation administrator. Workflow administration needs an environment-bound human or orchestrator outside any supervised session (WORKFLOW-ADMIN.md).`);
    }
    const key = workflowAdminKey(request);
    const canonical = canonicalJson(request);
    return this.db.transaction(() => {
      // These writes append no ticket event, so they assert the target here.
      this.assertInstallationForWrite();
      const prior = this.db.prepare('SELECT request, result FROM workflow_admin_actions WHERE key = ?').get(key) as { request: string; result: string } | undefined;
      if (prior) {
        if (prior.request === canonical) return { ...(JSON.parse(prior.result) as Record<string, unknown>), key, replayed: true };
        throw new HelmoError(`workflow_admin_conflict: ${key} was already administered with a different request; ids are immutable, so choose a new id or repeat the original exactly.`);
      }
      const result = this.applyWorkflowAdmin(request, key);
      this.db.prepare('INSERT INTO workflow_admin_actions (key, operation, actor, request, result, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(key, request.op, JSON.stringify(actor), canonical, JSON.stringify(result), now());
      return { ...result, key, replayed: false };
    }).immediate();
  }

  private applyWorkflowAdmin(request: WorkflowAdminRequest, key: string): Record<string, unknown> {
    const runState = (runId: string): string => {
      const run = this.db.prepare('SELECT state FROM workflow_runs WHERE id = ?').get(runId) as { state: string } | undefined;
      if (!run) throw new HelmoError(`Workflow run ${runId} does not exist.`);
      return run.state;
    };
    const refuseCancelledRun = (runId: string): void => {
      if (runState(runId) === 'cancelled') throw new HelmoError(`workflow_admin_stale: run ${runId} is cancelled and takes no new attempt.`);
    };
    switch (request.op) {
      case 'install': {
        const workflowId = request.definition.workflow_id;
        const current = this.db.prepare('SELECT revision FROM workflow_definitions WHERE workflow_id = ? ORDER BY rowid DESC LIMIT 1').get(workflowId) as { revision: string } | undefined;
        this.addWorkflowDefinition(request.definition);
        if (!current && request.after !== undefined) throw new HelmoError(`workflow_admin_stale: ${workflowId} has no installed revision; its first install takes no --after.`);
        if (current && request.after !== current.revision) {
          throw new HelmoError(`workflow_admin_stale: the current revision of ${workflowId} is ${current.revision}; a new revision must name it with --after${request.after === undefined ? '' : ` (got ${request.after})`}.`);
        }
        return { operation: 'install', workflow_id: workflowId, revision: request.definition.revision, after: current?.revision ?? null };
      }
      case 'run_start':
        this.addWorkflowRun({ id: request.run_id, workflow_id: request.workflow_id, definition_revision: request.revision });
        return { operation: 'run_start', run_id: request.run_id, workflow_id: request.workflow_id, definition_revision: request.revision };
      case 'attempt_create': {
        refuseCancelledRun(request.run_id);
        if (this.db.prepare('SELECT 1 FROM workflow_attempts WHERE run_id = ? AND stage_id = ?').get(request.run_id, request.stage_id)) {
          throw new HelmoError(`workflow_admin_stale: stage ${request.stage_id} of run ${request.run_id} already has an attempt; a later attempt comes only from workflow-retry.`);
        }
        this.addWorkflowAttempt({ id: request.attempt_id, run_id: request.run_id, stage_id: request.stage_id, ordinal: 1 });
        return { operation: 'attempt_create', attempt_id: request.attempt_id, run_id: request.run_id, stage_id: request.stage_id, ordinal: 1 };
      }
      case 'manifest_add':
        this.addWorkflowManifest(request.manifest);
        return { operation: 'manifest_add', manifest_id: request.manifest.id, attempt_id: request.manifest.attempt_id, kind: request.manifest.kind };
      case 'requirement_add':
        this.addWorkflowRequirement(request.requirement);
        return { operation: 'requirement_add', requirement_id: request.requirement.id, workflow_id: request.requirement.workflow_id, definition_revision: request.requirement.definition_revision };
      case 'outcome':
        return { operation: 'outcome', ...this.recordWorkflowOutcome({ attempt_id: request.attempt_id, outcome: request.outcome }) };
      case 'retry': {
        const predecessor = this.db.prepare('SELECT run_id FROM workflow_attempts WHERE id = ?').get(request.from_attempt_id) as { run_id: string } | undefined;
        if (!predecessor) throw new HelmoError(`Workflow attempt ${request.from_attempt_id} does not exist.`);
        refuseCancelledRun(predecessor.run_id);
        this.retryWorkflowAttempt({ id: request.attempt_id, predecessor_attempt_id: request.from_attempt_id, diagnosis_manifest_id: request.diagnosis_manifest_id, change_manifest_id: request.change_manifest_id });
        const created = this.db.prepare('SELECT ordinal FROM workflow_attempts WHERE id = ?').get(request.attempt_id) as { ordinal: number };
        return { operation: 'retry', attempt_id: request.attempt_id, from_attempt_id: request.from_attempt_id, run_id: predecessor.run_id, ordinal: created.ordinal };
      }
      case 'cancel_attempt':
        return { operation: 'cancel_attempt', ...this.cancelWorkflowAttempt(request.attempt_id, request.reason, key) };
      case 'cancel_run': {
        if (runState(request.run_id) === 'cancelled') throw new HelmoError(`workflow_admin_stale: run ${request.run_id} is already cancelled.`);
        this.db.prepare("UPDATE workflow_runs SET state = 'cancelled' WHERE id = ?").run(request.run_id);
        const open = this.db.prepare(`SELECT a.id FROM workflow_attempts a LEFT JOIN workflow_outcomes o ON o.attempt_id = a.id
          WHERE a.run_id = ? AND o.attempt_id IS NULL ORDER BY a.rowid`).all(request.run_id) as { id: string }[];
        const cancelled = open.map((row) => this.cancelWorkflowAttempt(row.id, request.reason, key));
        return { operation: 'cancel_run', run_id: request.run_id, cancelled_attempts: cancelled };
      }
    }
  }

  /** Cancel one attempt without an outcome, from existing primitives so an
   * older build reads it safely: an invalidation (revalidation of any launch
   * that admitted it now fails) and the terminal `aborted_quarantined`
   * outcome, which leaves the attempt complete rather than quarantined so its
   * bound ticket can still close, and keeps it retryable. */
  private cancelWorkflowAttempt(attemptId: string, reason: string, key: string): Record<string, unknown> {
    const attempt = this.db.prepare('SELECT state FROM workflow_attempts WHERE id = ?').get(attemptId) as { state: string } | undefined;
    if (!attempt) throw new HelmoError(`Workflow attempt ${attemptId} does not exist.`);
    const prior = this.db.prepare('SELECT outcome FROM workflow_outcomes WHERE attempt_id = ?').get(attemptId) as { outcome: string } | undefined;
    if (prior) throw new HelmoError(`workflow_admin_stale: attempt ${attemptId} already has outcome ${(JSON.parse(prior.outcome) as { outcome: string }).outcome} and cannot be cancelled.`);
    this.db.prepare('INSERT INTO workflow_invalidations (attempt_id, reason, source, created_at) VALUES (?, ?, ?, ?)').run(attemptId, `cancelled:${reason}`, `admin:${key}`, now());
    this.db.prepare("UPDATE workflow_attempts SET state = 'quarantined' WHERE id = ?").run(attemptId);
    this.recordWorkflowOutcome({ attempt_id: attemptId, outcome: 'aborted_quarantined' });
    const ticket = this.db.prepare('SELECT id, status FROM tickets WHERE workflow_attempt_id = ?').get(attemptId) as { id: string; status: string } | undefined;
    return { attempt_id: attemptId, from_state: attempt.state, outcome: 'aborted_quarantined', bound_ticket: ticket ? { id: ticket.id, status: ticket.status } : null };
  }

  /** The read half of administration: needs no actor and writes nothing. */
  workflowState(query: { run_id?: string; workflow_id?: string }): Record<string, unknown> {
    if (!!query.run_id === !!query.workflow_id) throw new HelmoError('workflow-show takes exactly one of --run or --workflow.');
    const actions = (this.db.prepare('SELECT key, operation, actor, request, created_at FROM workflow_admin_actions ORDER BY rowid').all() as { key: string; operation: string; actor: string; request: string; created_at: string }[])
      .map((row) => ({ key: row.key, operation: row.operation, actor: JSON.parse(row.actor) as Actor, request: JSON.parse(row.request) as Record<string, unknown>, created_at: row.created_at }));
    const by = (row: { name: string; kind: string }): string => `${row.kind}:${row.name}`;
    if (query.workflow_id) {
      const revisions = this.db.prepare('SELECT revision, created_at FROM workflow_definitions WHERE workflow_id = ? ORDER BY rowid').all(query.workflow_id) as { revision: string; created_at: string }[];
      if (!revisions.length) throw new HelmoError(`Workflow ${query.workflow_id} has no installed revision.`);
      const runs = this.db.prepare('SELECT id, definition_revision, state, created_at FROM workflow_runs WHERE workflow_id = ? ORDER BY rowid').all(query.workflow_id);
      return {
        workflow_id: query.workflow_id,
        current_revision: revisions.at(-1)!.revision,
        revisions: revisions.map((row) => {
          const installed = actions.find((action) => action.key === `install:${query.workflow_id}@${row.revision}`);
          return { ...row, installed_by: installed ? by(installed.actor) : null, definition: this.getWorkflowDefinition(query.workflow_id!, row.revision) };
        }),
        runs,
      };
    }
    const run = this.db.prepare('SELECT id, workflow_id, definition_revision, state, created_at FROM workflow_runs WHERE id = ?').get(query.run_id) as { id: string; workflow_id: string; definition_revision: string; state: string; created_at: string } | undefined;
    if (!run) throw new HelmoError(`Workflow run ${query.run_id} does not exist.`);
    const attempts = (this.db.prepare('SELECT id, stage_id, ordinal, state, created_at FROM workflow_attempts WHERE run_id = ? ORDER BY rowid').all(run.id) as { id: string; stage_id: string; ordinal: number; state: string; created_at: string }[])
      .map((attempt) => {
        const outcome = this.db.prepare('SELECT outcome FROM workflow_outcomes WHERE attempt_id = ?').get(attempt.id) as { outcome: string } | undefined;
        const retry = this.db.prepare('SELECT predecessor_attempt_id FROM workflow_retries WHERE attempt_id = ?').get(attempt.id) as { predecessor_attempt_id: string } | undefined;
        const ticket = this.db.prepare('SELECT id, status FROM tickets WHERE workflow_attempt_id = ?').get(attempt.id) as { id: string; status: string } | undefined;
        return {
          ...attempt,
          outcome: outcome ? (JSON.parse(outcome.outcome) as { outcome: string }).outcome : null,
          retry_of: retry?.predecessor_attempt_id ?? null,
          invalidations: this.db.prepare('SELECT reason, source, created_at FROM workflow_invalidations WHERE attempt_id = ? ORDER BY id').all(attempt.id),
          admissions: (this.db.prepare('SELECT admission FROM workflow_admissions WHERE attempt_id = ? ORDER BY rowid').all(attempt.id) as { admission: string }[])
            .map((row) => { const admission = JSON.parse(row.admission) as Record<string, unknown>; return { id: admission.id, operation: admission.operation, ...(admission.launch_id ? { launch_id: admission.launch_id } : {}) }; }),
          bound_ticket: ticket ?? null,
        };
      });
    const attemptIds = new Set(attempts.map((attempt) => attempt.id));
    const touches = (request: Record<string, unknown>): boolean => request.run_id === run.id
      || attemptIds.has(request.attempt_id as string) || attemptIds.has(request.from_attempt_id as string)
      || attemptIds.has((request.manifest as { attempt_id?: string } | undefined)?.attempt_id as string);
    return {
      run_id: run.id,
      workflow_id: run.workflow_id,
      definition_revision: run.definition_revision,
      state: run.state,
      created_at: run.created_at,
      attempts,
      history: actions.filter((action) => touches(action.request)).map((action) => ({ key: action.key, operation: action.operation, by: by(action.actor), created_at: action.created_at })),
    };
  }

  /** Check and record the permission that opens execution of one bound
   * attempt. The caller must already be inside the ticket mutation's IMMEDIATE
   * transaction: the decisions read here, the admission, and the status/event
   * write are one SQLite commit rather than a queued snapshot. */
  private admitWorkflow(ticketId: string, attemptId: string, operation: string, launchId?: string): Record<string, unknown> {
    const { attempt, admitted } = this.checkWorkflowEntry(attemptId);
    const seq = (this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM events').get() as { seq: number }).seq;
    const admission = {
      id: `admission:${attemptId}:${operation}:${seq}`,
      ticket_id: ticketId,
      attempt_id: attemptId,
      operation,
      workflow_id: attempt.workflow_id,
      definition_revision: attempt.definition_revision,
      requirements: admitted,
      ...(launchId ? { launch_id: launchId } : {}),
    };
    this.db.prepare('INSERT INTO workflow_admissions (id, attempt_id, admission, created_at) VALUES (?, ?, ?, ?)')
      .run(admission.id, attemptId, JSON.stringify(admission), now());
    this.db.prepare("UPDATE workflow_attempts SET state = 'running' WHERE id = ?").run(attemptId);
    return admission;
  }

  private checkWorkflowEntry(attemptId: string) {
    const attempt = this.db.prepare(`SELECT a.stage_id, a.state, r.id AS run_id, r.workflow_id, r.definition_revision, r.state AS run_state
      FROM workflow_attempts a JOIN workflow_runs r ON r.id = a.run_id WHERE a.id = ?`).get(attemptId) as
      { stage_id: string; state: string; run_id: string; workflow_id: string; definition_revision: string; run_state: string } | undefined;
    if (!attempt) {
      throw new HelmoError(`workflow_admission_denied ${JSON.stringify({ attempt_id: attemptId, missing: ['attempt'], stale: [], failed: [] })}`);
    }
    if (attempt.state === 'quarantined') {
      throw new HelmoError(`workflow_admission_denied ${JSON.stringify({ attempt_id: attemptId, missing: [], stale: ['invalidation'], failed: [] })}`);
    }
    // A rejected or cancelled attempt is over: admitting it again would set it
    // back to running and execute it twice, when its recovery is a retry
    //. An advanced one keeps its ordinary routing round trips.
    if (this.db.prepare("SELECT 1 FROM workflow_outcomes WHERE attempt_id = ? AND json_extract(outcome, '$.outcome') != 'advanced'").get(attemptId)) {
      throw new HelmoError(`workflow_admission_denied ${JSON.stringify({ attempt_id: attemptId, missing: [], stale: ['outcome'], failed: [] })}`);
    }
    if (attempt.run_state === 'cancelled') {
      throw new HelmoError(`workflow_admission_denied ${JSON.stringify({ attempt_id: attemptId, missing: [], stale: ['run'], failed: [] })}`);
    }
    const definition = this.getWorkflowDefinition(attempt.workflow_id, attempt.definition_revision);
    if (!definition) {
      throw new HelmoError(`workflow_admission_denied ${JSON.stringify({ attempt_id: attemptId, missing: [], stale: ['definition'], failed: [] })}`);
    }
    const stage = definition.stages.find((candidate) => candidate.id === attempt.stage_id);
    if (!stage) {
      throw new HelmoError(`workflow_admission_denied ${JSON.stringify({ attempt_id: attemptId, missing: [], stale: ['stage'], failed: [] })}`);
    }

    const missing: string[] = [];
    const stale: string[] = [];
    const failed: string[] = [];
    for (const prerequisite of stage.after ?? []) {
      const prior = this.db.prepare(`SELECT o.outcome, a.state FROM workflow_attempts a
        LEFT JOIN workflow_outcomes o ON o.attempt_id = a.id
        WHERE a.run_id = ? AND a.stage_id = ? ORDER BY a.ordinal DESC LIMIT 1`).get(attempt.run_id, prerequisite) as { outcome: string | null; state: string } | undefined;
      if (!prior?.outcome || prior.state === 'quarantined' || (JSON.parse(prior.outcome) as { outcome?: string }).outcome !== 'advanced') missing.push(`stage:${prerequisite}`);
    }

    const gate = this.workflowRequirementGate(attempt.workflow_id, attempt.definition_revision, attempt.stage_id, stage.entry_scopes ?? [], stage.exit_scopes ?? []);
    missing.push(...gate.missing); stale.push(...gate.stale); failed.push(...gate.failed);
    const admitted = gate.admitted;
    if (missing.length || stale.length || failed.length) {
      throw new HelmoError(`workflow_admission_denied ${JSON.stringify({ attempt_id: attemptId, missing, stale, failed })}`);
    }
    return { attempt, admitted };
  }

  private workflowLaunchable(attemptId: string | null | undefined): boolean {
    if (!attemptId) return true;
    if (this.db.prepare("SELECT 1 FROM workflow_admissions WHERE attempt_id = ? AND json_extract(admission, '$.operation') = 'launch' LIMIT 1").get(attemptId)) return false;
    try {
      this.checkWorkflowEntry(attemptId);
      return true;
    } catch (e) {
      if (e instanceof HelmoError && e.message.startsWith('workflow_admission_denied ')) return false;
      throw e;
    }
  }

  startMeeting(actor: Actor, scope: MeetingScope, seconds = 14_400): MeetingMark {
    validateActor(actor);
    if (revLoopIteration(actor)) throw new HelmoError('Only an attended session can start a meeting.');
    const { projects = [], tickets = [], topic } = scope;
    if ((!projects.length && !tickets.length && !topic) || projects.length > 50 || tickets.length > 50 ||
        projects.some((id) => !/^R-[1-9][0-9]*$/.test(id)) ||
        tickets.some((id) => !/^H-[1-9][0-9]*$/.test(id)) ||
        (topic !== undefined && !/^[a-z0-9][a-z0-9-]{0,79}$/.test(topic))) {
      throw new HelmoError('Mark exact initiative IDs (R-n), ticket IDs (H-n), or a topic slug (matching topic:<slug> labels).');
    }
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 14_400) {
      throw new HelmoError('Meeting duration must be 1–14400 seconds.');
    }
    return this.db.transaction(() => {
      const ts = now();
      for (const id of tickets) this.getTicket(id);
      const mark = { id: 'meeting:' + randomUUID(), seat: actor.name, session: actor.session ?? null,
        projects: [...new Set(projects)], tickets: [...new Set(tickets)], ...(topic ? { topic } : {}),
        expires_at: new Date(Date.parse(ts) + seconds * 1000).toISOString() };
      // Never take work away from an execution that won the race to claim it.
      // A meeting can still mark a different slice while that loop works.
      const overlap = this.seatHolds(actor.name).find(({ ticket_id, claim_actor }) =>
        revLoopIteration(claim_actor) && meetingMatches(mark, this.getTicket(ticket_id)));
      if (overlap) throw new HelmoError(overlap.ticket_id + ' is already claimed by this seat’s loop. Mark a different slice or wait for that claim to end.');
      this.append(ts, mark.id, 'meeting_started', actor, mark);
      return mark;
    }).immediate();
  }

  closeMeeting(actor: Actor, id: string, handoff: string): MeetingMark & { handoff: string } {
    validateActor(actor);
    if (revLoopIteration(actor)) throw new HelmoError('Only the attended session can close a meeting.');
    if (!handoff.trim() || Buffer.byteLength(handoff) > 4000) throw new HelmoError('A handoff note of 1–4000 bytes is required.');
    rejectSwallowedMarkup({ note: handoff });
    return this.db.transaction(() => {
      const ts = now();
      const mark = this.openMeetings(actor.name, ts).find((m) => m.id === id && m.session === (actor.session ?? null));
      if (!mark) throw new HelmoError('No active meeting with that ID belongs to this session.');
      const closed = { ...mark, handoff: handoff.trim() };
      this.append(ts, id, 'meeting_closed', actor, closed);
      return closed;
    }).immediate();
  }

  private meetingMarks(seat: string, at: string, expired = false): MeetingMark[] {
    const rows = this.db.prepare(`
      SELECT opened.payload FROM events opened
      WHERE opened.event_type = 'meeting_started'
        AND json_extract(opened.payload, '$.seat') = ?
        AND json_extract(opened.payload, '$.expires_at') ${expired ? '<=' : '>'} ?
        AND NOT EXISTS (SELECT 1 FROM events ended WHERE ended.ticket_id = opened.ticket_id
          AND ended.event_type IN ('meeting_closed', 'meeting_expired'))
    `).all(seat, at) as { payload: string }[];
    return rows.map(({ payload }) => JSON.parse(payload) as MeetingMark);
  }

  openMeetings(seat: string, at = now()): MeetingMark[] {
    return this.meetingMarks(seat, at);
  }

  projectInMeeting(seat: string, project: string): boolean {
    return this.openMeetings(seat).some((mark) => meetingMatches(mark, { project }));
  }

  private expireMeetings(seat: string, at: string): void {
    for (const mark of this.meetingMarks(seat, at, true)) {
      this.append(at, mark.id, 'meeting_expired', { name: 'helmo-scheduler', kind: 'orchestrator' }, { ...mark });
    }
  }

  private meetingReleases(seat: string, since: number): MeetingMark[] {
    return (this.db.prepare(`
      SELECT payload FROM events WHERE seq > ? AND event_type IN ('meeting_closed', 'meeting_expired')
        AND json_extract(payload, '$.seat') = ?
    `).all(since, seat) as { payload: string }[]).map(({ payload }) => JSON.parse(payload) as MeetingMark);
  }

  meetingHandoff(seat: string, subject: MeetingSubject): string | undefined {
    const rows = this.db.prepare(`
      SELECT payload FROM events WHERE event_type IN ('meeting_closed', 'meeting_expired')
        AND event_type = 'meeting_closed' AND json_extract(payload, '$.seat') = ? ORDER BY seq DESC
    `).iterate(seat) as Iterable<{ payload: string }>;
    for (const { payload } of rows) {
      const closed = JSON.parse(payload) as MeetingMark & { handoff: string };
      if (meetingMatches(closed, subject)) return closed.handoff;
    }
    return undefined;
  }

  private refuseMeetingWrite(marks: MeetingMark[], subject: MeetingSubject): void {
    const mark = marks.find((scope) => meetingMatches(scope, subject));
    if (mark) throw new HelmoError('meeting_scope_held: ' + mark.id + ' is deciding this work until close or ' + mark.expires_at + '. Nothing was written.');
  }

  /** Atomically select Rev's next candidate and, when it is workflow-bound,
   * record the exact permission consumed by this one model launch. */
  launchAdmission(workstream: string, assignee: string, launchId: string): Record<string, unknown> {
    if (!workstream.trim() || !assignee.trim() || !launchId.trim()) throw new HelmoError('launch-admit requires exact non-empty workstream, assignee, and launch-id values.');
    return this.db.transaction(() => {
      // A seat launched without a claim of its own is held to the delivery
      // scope here, at the one call Rev makes before every launch.
      const scope = this.deliveryScope();
      const released = scope ? this.releaseOutOfDelivery(assignee, scope.projects, launchId) : [];
      const ticket = this.listTickets({ ready: true, workstream, caller: assignee, meeting_seat: assignee, projects: scope?.projects, limit: 1 })[0];
      if (!ticket) return { admitted: false, launch_id: launchId, ...(scope ? { delivery_scope: scope, ...(released.length ? { released } : {}) } : {}) };
      const admissionId = this.admitLaunch(ticket.id, ticket.workflow_attempt_id, launchId);
      return { admitted: true, ticket_id: ticket.id, workflow_attempt_id: ticket.workflow_attempt_id ?? null, admission_id: admissionId, launch_id: launchId };
    }).immediate();
  }

  /** The workflow permission one launch consumes, shared by launch-admit and
   * launch-claim so the two commands cannot drift apart on the gate itself.
   * An attempt already admitted under a DIFFERENT launch id is stale, not a
   * second permission: without that, a candidate released back to the queue
   * could mint a fresh launch admission per attempt. Returns null when there
   * is no attempt to gate. */
  private admitLaunch(ticketId: string, attemptId: string | null | undefined, launchId: string): string | null {
    if (!attemptId) return null;
    const prior = this.db.prepare("SELECT admission FROM workflow_admissions WHERE attempt_id = ? AND json_extract(admission, '$.operation') = 'launch' ORDER BY rowid DESC LIMIT 1")
      .get(attemptId) as { admission: string } | undefined;
    if (prior) {
      const admission = JSON.parse(prior.admission) as Record<string, unknown>;
      if (admission.launch_id === launchId) return admission.id as string;
      throw new HelmoError(`workflow_admission_denied ${JSON.stringify({ ticket_id: ticketId, attempt_id: attemptId, missing: [], stale: ['launch'], failed: [] })}`);
    }
    return this.admitWorkflow(ticketId, attemptId, 'launch', launchId).id as string;
  }

  /** Atomically select, workflow-admit, and exclusively claim one launch. This
   * is a SEPARATE command from launch-admit, not a widening of it: parallel
   * workers on one accountable seat need selection and claim to commit
   * together, while a harness that admits and lets the model session claim
   * later keeps the read-only admission it was built against. Folding the two
   * back together breaks every installed caller, because this one must be
   * written BY the worker — launch-admit is written by the harness.
   *
   * `tickets` is an exact allowlist: two workers of one role in the
   * SAME project draw disjoint work only when each names the tickets it may
   * take, because a shared project tag alone lets either claim the other's.
   * `excludeTickets` is its complement for a worker with no allowlist: the
   * tickets its siblings' allowlists own, which it must leave to them.
   *
   * `lane` replaces both for a worker that serves a lane: it takes
   * only tickets carrying that lane. A call with no lane takes only lane-null
   * tickets, so lane work never falls back to the general worker, to another
   * lane, or to a caller installed before lanes existed. */
  launchClaim(actor: Actor, workstream: string, assignee: string, launchId: string, project?: string, tickets?: string[], excludeTickets?: string[], lane?: string): Record<string, unknown> {
    validateActor(actor);
    if (!workstream.trim() || !assignee.trim() || !launchId.trim()) throw new HelmoError('launch-claim requires exact non-empty workstream, assignee, and launch-id values.');
    for (const list of [tickets, excludeTickets]) {
      if (list && (!list.length || list.some((t) => !t.trim() || t !== t.trim()) || new Set(list).size !== list.length)) {
        throw new HelmoError('launch-claim tickets must be a non-empty list of distinct exact ticket ids.');
      }
    }
    if (tickets && excludeTickets) throw new HelmoError('launch-claim takes an allowlist or an exclusion, not both.');
    if (lane !== undefined) {
      parseLane(lane);
      if (tickets) throw new HelmoError('launch-claim takes a lane or a ticket allowlist, not both: a lane worker\'s scope is the lane.');
    }
    const allow = tickets ? [...tickets].sort() : undefined;
    const deny = excludeTickets ? [...excludeTickets].sort() : undefined;
    if (actor.name !== assignee || actor.kind !== 'agent' || !actor.session?.trim()) {
      throw new HelmoError('launch-claim must be written by the exact accountable agent with a supervised worker session.');
    }
    // The launch id IS the generation: one attempt, one id. A bound worker
    // naming a different one is a spoof or a stale process, not a new launch.
    if (actor.generation !== undefined && actor.generation !== launchId) {
      throw new HelmoError(`supervised_identity_conflict: launch ${launchId} was requested by generation "${actor.generation}".`);
    }
    const worker: Actor = { ...actor, generation: launchId };
    return this.db.transaction(() => {
      // `lane` joins the scope only when passed, so a lane-less receipt is
      // byte-identical to one written before lanes and still replays.
      const exact = { workstream, assignee, launch_id: launchId, session: actor.session, project: project ?? null, ...(allow ? { tickets: allow } : {}), ...(deny ? { exclude_tickets: deny } : {}), ...(lane !== undefined ? { lane } : {}) };
      const priorClaim = this.db.prepare('SELECT ticket_id, claim FROM launch_claims WHERE launch_id = ?').get(launchId) as
        { ticket_id: string; claim: string } | undefined;
      if (priorClaim) {
        const prior = JSON.parse(priorClaim.claim) as Record<string, unknown>;
        if (JSON.stringify(prior.scope) !== JSON.stringify(exact)) throw new HelmoError(`Launch ${launchId} was replayed with different scope or worker identity.`);
        // A receipt is evidence of what was granted, not permission now: the
        // claim may since have been closed, released or resumed by a later
        // generation, and dispatching on it would run a second execution.
        const current = this.executionClaim(priorClaim.ticket_id);
        if (current?.generation !== launchId || current.session !== actor.session) {
          throw new HelmoError(`launch_claim_stale ${JSON.stringify({ launch_id: launchId, ticket_id: priorClaim.ticket_id })}`);
        }
        return prior;
      }
      this.refuseRetiredGeneration(worker);
      // Ship Next decides what autonomous work exists at all; the
      // roster's project, allowlist and lane only divide it between workers.
      const scope = this.deliveryScope();
      const resumed = this.resumeExecution(worker, workstream, assignee, launchId, project, allow, deny, lane, scope?.projects);
      if (resumed) return resumed;
      const ticket = this.listTickets({ ready: true, workstream, caller: assignee, meeting_seat: assignee, project, projects: scope?.projects, lane: lane ?? null, ids: allow, exclude_ids: deny, limit: 1 })[0];
      if (!ticket) return { admitted: false, launch_id: launchId, ...(scope ? { delivery_scope: scope } : {}) };
      const admissionId = this.admitLaunch(ticket.id, ticket.workflow_attempt_id, launchId);
      this.updateTicket(worker, { ticket_id: ticket.id, status: 'in_progress', note: `Claimed atomically for supervised launch ${launchId}.` });
      const handoff = this.meetingHandoff(assignee, ticket);
      const receipt = { admitted: true, claimed: true, ticket_id: ticket.id, ...(handoff ? { meeting_handoff: handoff } : {}), workflow_attempt_id: ticket.workflow_attempt_id ?? null, admission_id: admissionId, launch_id: launchId, scope: exact };
      this.db.prepare('INSERT INTO launch_claims (launch_id, ticket_id, claim, created_at) VALUES (?, ?, ?, ?)')
        .run(launchId, ticket.id, JSON.stringify(receipt), now());
      return receipt;
    }).immediate();
  }

  /** Unfinished work stays with the worker that holds it: its next
   *  generation takes the claim over before any new selection, and the old
   *  generation is retired in the same transaction, so a child that outlived
   *  its loop cannot write after the hand-forward. A held ticket outside the
   *  requested scope refuses rather than being dropped or kept alongside a
   *  second claim. Workflow-bound work keeps the permission its original
   *  launch consumed, revalidated now rather than reused blind. Its receipt
   *  names that original launch as admission_launch_id, the pair the harness
   *  revalidates and quarantines by. Authority that no longer holds
   *  ends the claim instead of refusing every later launch of this worker:
   *  the ticket goes back to the human, withheld from agent queues, because
   *  an attempt whose launch admission is spent cannot be admitted again. */
  private resumeExecution(worker: Actor, workstream: string, assignee: string, launchId: string, project?: string, tickets?: string[], exclude?: string[], lane?: string, delivery?: string[]): Record<string, unknown> | null {
    const held = this.db.prepare(`SELECT c.ticket_id, c.generation FROM execution_claims c JOIN tickets t ON t.id = c.ticket_id
      WHERE c.session = ? AND t.status = 'in_progress' AND t.assignee = ? ORDER BY c.created_at, c.ticket_id LIMIT 1`)
      .get(worker.session, assignee) as { ticket_id: string; generation: string } | undefined;
    if (!held) return null;
    const t = this.getTicket(held.ticket_id);
    // Assigned work may be claimed across workstreams. Preserve the
    // worker's original scope on resume, not the ticket's accounting stream.
    // Direct supervised claims without a launch receipt retain the old check.
    const prior = this.db.prepare('SELECT claim FROM launch_claims WHERE launch_id = ? AND ticket_id = ?')
      .get(held.generation, t.id) as { claim: string } | undefined;
    const priorWorkstream = prior ? (JSON.parse(prior.claim) as { scope: { workstream: string } }).scope.workstream : t.workstream;
    // A project taken out of Ship Next stops at this boundary: the
    // claim is put down, its work kept and still reserved to the seat, so the
    // worker draws in-scope work now and resumes this when its project
    // returns. Workflow-bound work cannot be released and re-admitted, so it
    // holds the worker as any held ticket outside its scope does.
    if (delivery && !(t.project && delivery.includes(t.project)) && !this.isLaneGapFor(t.id, assignee)) {
      if (t.workflow_attempt_id) {
        throw new HelmoError(`launch_claim_scope_conflict ${JSON.stringify({ launch_id: launchId, held_ticket_id: t.id, workstream: t.workstream, project: t.project, lane: t.lane, ship_next: delivery })}`);
      }
      const ts = now();
      this.endExecution(t.id, `delivery_scope_release:${launchId}`, ts);
      const payload = {
        diffs: { status: { from: t.status, to: 'open' } },
        note: `Supervised launch ${launchId} put this claim down instead of resuming it: ${t.project ? `project ${t.project} is` : 'it has no project, and so is'} not in Ship Next (${delivery.join(', ') || 'empty'}). Generation ${held.generation} retired; the work is kept, reserved to ${assignee}, and resumes when its project is in Ship Next.`,
      };
      const seq = this.append(ts, t.id, 'updated', worker, payload);
      this.applyUpdated(ts, t.id, payload, seq);
      return null;
    }
    if (priorWorkstream !== workstream || (project !== undefined && t.project !== project) || (tickets && !tickets.includes(t.id)) || exclude?.includes(t.id)
      || (t.lane ?? undefined) !== lane) {
      throw new HelmoError(`launch_claim_scope_conflict ${JSON.stringify({ launch_id: launchId, held_ticket_id: t.id, workstream: t.workstream, project: t.project, lane: t.lane })}`);
    }
    // A held claim whose ticket is date-gated has nothing to do until the gate
    //: resuming it spent a full pass every poll and kept the worker
    // off its ready queue. Release it to the gate instead — still reserved to
    // the assignee — so the gate opening is what wakes the worker and the
    // ordinary claim takes it once. Workflow-bound work keeps its claim: its
    // launch admission is spent, so a released attempt could not be claimed
    // again.
    const resumeConditions = this.startConditions(t).filter(c => ['not_before', 'obstacle'].includes(c.kind));
    if (resumeConditions.length && !t.workflow_attempt_id) {
      const ts = now();
      this.endExecution(t.id, `gated_release:${launchId}`, ts);
      const payload = {
        diffs: { status: { from: t.status, to: 'open' } },
        note: `Supervised launch ${launchId} released this claim instead of resuming it: ${resumeConditions.length === 1 && resumeConditions[0].kind === 'not_before' ? `the ticket is gated until ${t.not_before}` : `the ticket has unresolved conditions ${JSON.stringify(resumeConditions)}`}. Generation ${held.generation} retired; it stays reserved to ${assignee} and returns to the ready queue when the gate opens.`,
      };
      this.append(ts, t.id, 'updated', worker, payload);
      this.applyUpdated(ts, t.id, payload);
      return null;
    }
    let admission: { id: string; launch_id: string } | undefined;
    if (t.workflow_attempt_id) {
      const prior = this.db.prepare("SELECT admission FROM workflow_admissions WHERE attempt_id = ? AND json_extract(admission, '$.operation') = 'launch' ORDER BY rowid DESC LIMIT 1")
        .get(t.workflow_attempt_id) as { admission: string } | undefined;
      admission = prior ? JSON.parse(prior.admission) as { id: string; launch_id: string } : undefined;
      let denied: string | null = admission ? null
        : `workflow_admission_denied ${JSON.stringify({ ticket_id: t.id, attempt_id: t.workflow_attempt_id, missing: ['launch'], stale: [], failed: [] })}`;
      if (admission) {
        try { this.revalidateLaunch(admission.id, admission.launch_id); }
        catch (e) {
          if (!(e instanceof HelmoError) || !e.message.startsWith('workflow_admission_denied')) throw e;
          denied = e.message;
        }
      }
      if (denied) {
        const ts = now();
        this.endExecution(t.id, `resume_denied:${launchId}`, ts);
        const sitting = `Workflow attempt ${t.workflow_attempt_id} lost its launch authority while worker ${worker.session} held ${t.id}; decide whether to record its outcome and retry it.`;
        const payload = {
          diffs: { status: { from: t.status, to: 'open' }, needs_human: { from: t.needs_human, to: true }, sitting: { from: t.sitting, to: sitting } },
          note: `Supervised launch ${launchId} could not resume this claim: ${denied}. Generation ${held.generation} retired; returned for a human decision.`,
        };
        const seq = this.append(ts, t.id, 'updated', worker, payload);
        this.applyUpdated(ts, t.id, payload, seq);
        return null;
      }
    }
    const admissionId = admission?.id ?? null;
    const ts = now();
    this.retireGeneration(held.generation, t.id, `resumed_by:${launchId}`, ts);
    this.db.prepare('UPDATE execution_claims SET generation = ?, created_at = ? WHERE ticket_id = ?').run(launchId, ts, t.id);
    const payload = { diffs: {}, note: `Resumed by supervised launch ${launchId}; generation ${held.generation} retired.` };
    const seq = this.append(ts, t.id, 'updated', worker, payload);
    this.applyUpdated(ts, t.id, payload, seq);
    const handoff = this.meetingHandoff(assignee, t);
    const receipt = {
      ...(handoff ? { meeting_handoff: handoff } : {}),
      admitted: true, claimed: true, resumed: true, ticket_id: t.id, workflow_attempt_id: t.workflow_attempt_id ?? null, admission_id: admissionId, launch_id: launchId,
      admission_launch_id: admission?.launch_id ?? null,
      scope: { workstream, assignee, launch_id: launchId, session: worker.session, project: project ?? null, ...(tickets ? { tickets } : {}), ...(exclude ? { exclude_tickets: exclude } : {}), ...(lane !== undefined ? { lane } : {}) },
    };
    this.db.prepare('INSERT INTO launch_claims (launch_id, ticket_id, claim, created_at) VALUES (?, ?, ?, ?)').run(launchId, t.id, JSON.stringify(receipt), ts);
    return receipt;
  }

  /** Read-only eligibility for the specific pre-fix same-owner checkpoint
   * defect. No arbitrary abandoned ticket or ended generation qualifies. */
  inspectMissingClaim(ticketId: string, session: string, generation: string) {
    const conflict = () => { throw new HelmoError('missing_claim_repair conflict: exact checkpoint strand required; nothing was written.'); };
    if (!/^rev:[a-zA-Z0-9_-]+$/.test(session) || !generation.startsWith(`${session}:`)) conflict();
    const t = this.getTicket(ticketId);
    if (t.status !== 'in_progress' || this.executionClaim(t.id) || t.workflow_attempt_id || t.capacity_hold || t.obstacle || t.needs_human
        || (t.not_before && t.not_before > now()) || this.getDeps(t.id).outgoing.some(d => d.type === 'blocks' && !['done', 'cancelled'].includes(this.getTicket(d.to_id).status))) conflict();
    const receiptRow = this.db.prepare('SELECT launch_id, claim FROM launch_claims WHERE ticket_id = ? ORDER BY rowid DESC LIMIT 1').get(t.id) as { launch_id: string; claim: string } | undefined;
    if (!receiptRow || receiptRow.launch_id !== generation) conflict();
    const receipt = JSON.parse(receiptRow!.claim) as { scope: { session: string; assignee: string; lane?: string; workstream: string; project: string | null; tickets?: string[]; exclude_tickets?: string[] } };
    const scope = receipt.scope;
    if (scope.session !== session || scope.assignee !== t.assignee || (scope.lane ?? null) !== t.lane
        || (scope.project !== null && scope.project !== t.project) || (scope.tickets && !scope.tickets.includes(t.id)) || scope.exclude_tickets?.includes(t.id)) conflict();
    const retired = this.db.prepare('SELECT generation, reason FROM retired_generations WHERE ticket_id = ? ORDER BY rowid DESC LIMIT 1').get(t.id) as { generation: string; reason: string } | undefined;
    if (retired?.generation !== generation || retired.reason !== 'status:in_progress') conflict();
    const checkpoint = this.db.prepare(`SELECT actor, payload FROM events WHERE ticket_id = ? AND event_type = 'updated'
      AND json_extract(payload, '$.diffs.status.to') = 'in_progress' ORDER BY seq DESC LIMIT 1`).get(t.id) as { actor: string; payload: string } | undefined;
    if (!checkpoint) conflict();
    const owner = JSON.parse(checkpoint!.actor) as Actor;
    const diffs = (JSON.parse(checkpoint!.payload) as { diffs: Record<string, { from: unknown; to: unknown }> }).diffs;
    if (owner.session !== session || owner.generation !== generation || owner.name !== t.assignee
        || diffs.status?.from !== 'in_progress' || diffs.assignee?.from !== t.assignee || diffs.assignee?.to !== t.assignee
        || this.claimActor(t.id)?.generation !== generation) conflict();
    // A worker executing another ticket must finish first. A fresh launch
    // between inspection and recovery also invalidates the operation token.
    if (this.db.prepare('SELECT 1 FROM execution_claims WHERE session = ?').get(session)) conflict();
    const latest = this.db.prepare("SELECT launch_id FROM launch_claims WHERE json_extract(claim, '$.scope.session') = ? ORDER BY rowid DESC LIMIT 1").get(session) as { launch_id: string } | undefined;
    return { ticket_id: t.id, session, generation, expected_updated_at: t.updated_at,
      expected_event_seq: (this.db.prepare('SELECT MAX(seq) AS seq FROM events WHERE ticket_id = ?').get(t.id) as { seq: number }).seq,
      expected_worker_launch_id: latest!.launch_id, scope };
  }

  /** Runtime proves the historical session ended. Only reopen the exact
   * missing-claim defect; keep the retirement and all product gates. */
  reconcileMissingClaim(actor: Actor, input: {
    ticket_id: string; session: string; generation: string; expected_updated_at: string; expected_event_seq: number; expected_worker_launch_id: string;
    proof: { worker: string; observed_at: string; completed_at: string; run_end_at: string; idle: string; snapshot: string };
  }): Ticket {
    validateActor(actor);
    if (actor.name !== 'rev' || actor.kind !== 'agent' || actor.generation || actor.session) throw new HelmoError('missing_claim_repair requires the runtime actor.');
    const p = input.proof;
    if (!p || input.session !== `rev:${p.worker}` || !p.idle?.trim() || !/^[a-f0-9]{64}$/.test(p.snapshot)) throw new HelmoError('missing_claim_repair requires exact ended-owner and idle evidence.');
    const times = [p.completed_at, p.run_end_at, p.observed_at].map(Date.parse);
    if (times.some(t => !Number.isFinite(t)) || times[0]! > times[1]! || times[1]! > times[2]!
        || times[2]! > Date.now() || Date.now() - times[2]! > 30_000) throw new HelmoError('missing_claim_repair evidence is stale or inconsistent.');
    return this.db.transaction(() => {
      const current = this.inspectMissingClaim(input.ticket_id, input.session, input.generation);
      if (current.expected_updated_at !== input.expected_updated_at || current.expected_event_seq !== input.expected_event_seq
          || current.expected_worker_launch_id !== input.expected_worker_launch_id) throw new HelmoError('missing_claim_repair conflict: ticket or worker launch changed; nothing was written.');
      const ts = now();
      const payload = { diffs: { status: { from: 'in_progress', to: 'open' } },
        note: `Runtime reopened the exact missing-claim checkpoint strand from ${input.generation}; reservation retained, retired generation remains fenced. A fresh normal supervised launch must claim it.`,
        missing_claim: { session: input.session, generation: input.generation, proof: p } };
      const seq = this.append(ts, input.ticket_id, 'updated', actor, payload);
      this.applyUpdated(ts, input.ticket_id, payload, seq);
      return this.getTicket(input.ticket_id);
    }).immediate();
  }

  /** Runtime's supported ended-owner repair. Runtime establishes OS/journal
   * facts; Work compares the exact claim and ticket under its write lock.
   * This records an explicit STOP obstacle, never takeover or workflow recovery. */
  reconcileEndedClaim(actor: Actor, input: {
    ticket_id: string; session: string; generation: string; expected_updated_at: string; expected_event_seq: number;
    obstacle: Obstacle; body_patch: { old: string; new: string };
    proof: { worker: string; observed_at: string; completed_at: string; run_end_at: string; stop: string };
  }): Ticket {
    validateActor(actor);
    if (actor.name !== 'rev' || actor.kind !== 'agent' || actor.generation || actor.session) {
      throw new HelmoError('ended_claim_repair requires the runtime actor, not an execution attempt.');
    }
    const { proof, obstacle, body_patch: patch } = input;
    if (!obstacle || 'hold' in input || Object.keys(obstacle).some((key) => !['reason', 'owner', 'resume_when'].includes(key))
        || !proof || Object.keys(proof).some((key) => !['worker', 'observed_at', 'completed_at', 'run_end_at', 'stop'].includes(key))) {
      throw new HelmoError('ended_claim_repair obstacle and proof use closed schemas; unknown fields are refused.');
    }
    if (!proof || !/^[a-zA-Z0-9_-]+$/.test(proof.worker) || input.session !== `rev:${proof.worker}`
        || !input.generation.startsWith(`${input.session}:`) || !proof.stop?.trim()) {
      throw new HelmoError('ended_claim_repair requires exact worker, session, generation and STOP evidence.');
    }
    const observed = Date.parse(proof.observed_at), completed = Date.parse(proof.completed_at), ended = Date.parse(proof.run_end_at);
    if (![observed, completed, ended].every(Number.isFinite) || observed > Date.now() || Date.now() - observed > 30_000
        || completed > ended || ended > observed) throw new HelmoError('ended_claim_repair evidence is stale or inconsistent.');
    if (!['reason', 'resume_when'].every(k => typeof obstacle[k as keyof Obstacle] === 'string' && String(obstacle[k as keyof Obstacle]).trim() && String(obstacle[k as keyof Obstacle]).length <= 2000)
        || (obstacle.owner !== undefined && (typeof obstacle.owner !== 'string' || !obstacle.owner.trim() || obstacle.owner.length > 200))) {
      throw new HelmoError('ended_claim_repair requires a concrete obstacle with a clearing event and optional owner.');
    }
    if (!patch || !patch.old?.trim() || !patch.new?.trim()) throw new HelmoError('ended_claim_repair requires a concrete continuation correction.');
    rejectSwallowedMarkup({ ...obstacle, body: patch.new });
    return this.db.transaction(() => {
      this.refuseRetiredGeneration(actor);
      const t = this.getTicket(input.ticket_id), claim = this.executionClaim(t.id);
      if (!claim || claim.session !== input.session || claim.generation !== input.generation || t.status !== 'in_progress'
          || t.updated_at !== input.expected_updated_at || !Number.isSafeInteger(input.expected_event_seq)
          || (this.db.prepare('SELECT MAX(seq) AS seq FROM events WHERE ticket_id = ?').get(t.id) as { seq: number }).seq !== input.expected_event_seq || t.workflow_attempt_id || t.capacity_hold || t.obstacle) {
        throw new HelmoError('ended_claim_repair conflict: claim/ticket changed, already held, or workflow-bound; nothing was written.');
      }
      if (t.body.split(patch.old).length !== 2) throw new HelmoError('ended_claim_repair continuation anchor must occur exactly once.');
      const ts = now();
      const anchor = t.body.indexOf(patch.old);
      const payload = {
        diffs: { status: { from: t.status, to: 'open' }, obstacle: { from: null, to: obstacle },
          body: { from: t.body, to: t.body.slice(0, anchor) + patch.new + t.body.slice(anchor + patch.old.length) } },
        note: `Runtime reconciled ended generation ${input.generation}; preserved reservation and recorded the STOP obstacle: ${obstacle.reason}.`,
        ended_claim: { session: input.session, generation: input.generation, proof },
      };
      const seq = this.append(ts, t.id, 'updated', actor, payload);
      this.applyUpdated(ts, t.id, payload, seq);
      this.endExecution(t.id, `ended_repair:${proof.worker}`, ts);
      return this.getTicket(t.id);
    }).immediate();
  }

  /** Delivery scope: the projects autonomous work may start or
   *  resume in, read from the roadmap's Ship Next at the moment of asking.
   *  null when this store names no roadmap, which keeps the old behaviour for
   *  installations that never opted in. A roadmap that cannot be read is an
   *  EMPTY scope, never a fallback to the whole queue: unrelated work must not
   *  run because the one place that says what to ship was unavailable. */
  deliveryScope(): DeliveryScope | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'delivery_scope_roadmap_db'").get() as { value: string } | undefined;
    if (!row) return null;
    try {
      return { roadmap_db: row.value, projects: readShipNext(row.value) };
    } catch (e) {
      return { roadmap_db: row.value, projects: [], error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** Point this store's delivery scope at a roadmap, or turn it off. Setting
   *  it proves the roadmap readable first. A supervised worker may only bound
   *  an unbounded store: turning the scope off, or repointing it at another
   *  roadmap it could fill itself, widens what every loop may run, so only an
   *  attended session or a human can — the people who change Ship Next. */
  setDeliveryScope(actor: Actor, roadmapDb: string | null): DeliveryScope | null {
    validateActor(actor);
    const current = this.db.prepare("SELECT value FROM meta WHERE key = 'delivery_scope_roadmap_db'").get() as { value: string } | undefined;
    if (supervised(actor) && (roadmapDb === null || (current && current.value !== roadmapDb))) {
      throw new HelmoError(`delivery_scope_refused: a supervised worker cannot ${roadmapDb === null ? 'turn the delivery scope off' : `repoint the delivery scope from ${current!.value}`}; that can widen what every loop may run. An attended session or a human can. Nothing was written.`);
    }
    if (roadmapDb === null) {
      this.db.prepare("DELETE FROM meta WHERE key = 'delivery_scope_roadmap_db'").run();
      return null;
    }
    if (!roadmapDb.startsWith('/')) throw new HelmoError('delivery-scope --roadmap-db needs an absolute path to the roadmap store.');
    readShipNext(roadmapDb);
    this.db.prepare("INSERT INTO meta (key, value) VALUES ('delivery_scope_roadmap_db', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(roadmapDb);
    return this.deliveryScope();
  }

  /** The project allowlist that applies to this actor, or undefined when none
   *  does. Only supervised workers are scoped: attended sessions and humans
   *  are how the scope itself gets changed and how explicit work still runs. */
  deliveryProjectsFor(actor: Actor | null | undefined): string[] | undefined {
    if (!actor || !supervised(actor)) return undefined;
    return this.deliveryScope()?.projects;
  }

  /** When each in-scope project entered Ship Next, for the wake. An unread
   *  roadmap gives no edge: the scope is already empty then. */
  private shipNextEnteredAt(scope: DeliveryScope | null): Map<string, string> | undefined {
    if (!scope || scope.error || !scope.projects.length) return undefined;
    try {
      return readShipNextEntered(scope.roadmap_db);
    } catch {
      return undefined;
    }
  }

  /** Record the assignment and its episode together, even if the watcher loses the reply. */
  observeLaneGap(actor: Actor, input: {
    lane: string; approvalWaiting: boolean; busy: boolean;
    routes?: { seat: string; workstream: string }[];
    lead: string; leadStream: string; leadLane?: string;
  }): string | null {
    if (actor.kind !== 'orchestrator' || actor.name !== 'runtime-watch' || actor.session || actor.generation) {
      throw new HelmoError('Only the local Runtime controller can observe delivery gaps.');
    }
    const { approvalWaiting, busy, lead, leadStream, leadLane, routes } = input;
    const lane = parseLane(input.lane);
    const key = `runtime_lane_gap:${lane}`;
    return this.db.transaction(() => {
      const scope = this.deliveryScope();
      if (scope?.error) return null;
      this.materializeDue();
      const inProgress = this.db.prepare(`SELECT 1 FROM tickets WHERE lane = ?
        AND schedule IS NULL AND status = 'in_progress' LIMIT 1`).get(lane);
      // Older watchers supplied only the lane. Keep their conservative check
      // until Runtime can supply the routes needed for an exact ready read.
      const ready = () => {
        if (routes) return routes.some(({ seat, workstream }) => this.selectTickets({
          ready: true, launchable: true, caller: seat, meeting_seat: seat,
          workstream, lane, projects: scope?.projects, limit: 1,
        }).length > 0);
        const projects = scope ? JSON.stringify(scope.projects) : null;
        return this.db.prepare(`SELECT 1 FROM tickets WHERE lane = ? AND schedule IS NULL
          AND status IN ('open', 'awaiting_human')
          AND (? IS NULL OR project IN (SELECT value FROM json_each(?))) LIMIT 1`).get(lane, projects, projects);
      };
      if (approvalWaiting || inProgress || ready()) {
        this.db.prepare('DELETE FROM meta WHERE key = ?').run(key);
        return null;
      }
      if (busy || this.db.prepare('SELECT 1 FROM meta WHERE key = ?').get(key)) return null;
      const ticket = this.createTicket(actor, {
        title: `Find the next approved work for lane ${lane}`,
        body: `Lane "${lane}" has room and no approved work waiting or underway. Recheck the lane and the principal’s recorded direction. Start work already covered by that direction, bring the next initiative to the principal for a go, or record the principal’s decision to wait. Close this assignment with the resulting work, decision request, or wait decision.`,
        assignee: lead, workstream: leadStream, lane: leadLane, type: 'planning', priority: 1,
        labels: [LANE_GAP_LABEL, 'acct:estate'],
      });
      this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(key, ticket.id);
      return ticket.id;
    }).immediate();
  }

  private isLaneGapFor(id: string, seat: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM events WHERE ticket_id = ? AND ${LANE_GAP_RECEIPT}
      AND json_extract(payload, '$.assignee') = ?
      AND EXISTS (SELECT 1 FROM tickets WHERE id = ? AND assignee = ? AND project IS NULL)`).get(id, seat, id, seat));
  }

  /** Pair the quiet-work check with its durable assignment. The assignment's
   * created event is the receipt, so racing ticks, restarts and rebuilds
   * cannot mint another review of the same closing edge. */
  wakeInitiativeReview(actor: Actor, input: {
    project: string; activeSince: string; lead: string; leadStream: string; leadLane?: string;
  }): string | null {
    if (actor.kind !== 'orchestrator' || actor.name !== 'runtime-watch' || actor.session || actor.generation) {
      throw new HelmoError('Only the local Runtime controller can wake an initiative review.');
    }
    const { project, activeSince, lead, leadStream, leadLane } = input;
    const title = `Review the delivered outcome for ${project}`;
    return this.db.transaction(() => {
      if (this.projectInMeeting(lead, project)) return null;
      // Match the check-in's continuation signal: blocked, gated and
      // human-held work still counts. A recurring template is not itself work.
      if (this.db.prepare(`
        SELECT 1 FROM tickets WHERE project = ? AND schedule IS NULL
          AND status NOT IN ('done', 'cancelled') LIMIT 1
      `).get(project)) return null;
      const receipt = this.db.prepare(`
        SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE event_type = 'created'
          AND json_extract(actor, '$.name') = 'runtime-watch'
          AND json_extract(actor, '$.kind') = 'orchestrator'
          AND json_extract(payload, '$.title') = ? AND json_extract(payload, '$.project') = ?
      `).get(title, project) as { seq: number };
      const closing = this.db.prepare(`
        SELECT e.ticket_id AS id FROM tickets t JOIN events e ON e.ticket_id = t.id
        WHERE t.project = ? AND t.schedule IS NULL AND t.status IN ('done', 'cancelled')
          AND e.seq > ? AND e.ts >= ? AND (
            (e.event_type = 'updated' AND json_extract(e.payload, '$.diffs.status.from') NOT IN ('done', 'cancelled')
              AND json_extract(e.payload, '$.diffs.status.to') IN ('done', 'cancelled'))
            OR (e.event_type = 'answered' AND json_extract(e.payload, '$.resolution') IN ('done', 'cancelled'))
          )
          AND NOT EXISTS (
            SELECT 1 FROM events moved WHERE moved.ticket_id = t.id AND moved.seq > e.seq
              AND json_extract(moved.payload, '$.diffs.project') IS NOT NULL
          )
          AND NOT EXISTS (
            SELECT 1 FROM events created WHERE created.ticket_id = t.id AND created.event_type = 'created'
              AND json_extract(created.actor, '$.name') = 'runtime-watch'
              AND json_extract(created.actor, '$.kind') = 'orchestrator'
              AND json_extract(created.payload, '$.title') = ?
          )
        ORDER BY e.seq DESC LIMIT 1
      `).get(project, receipt.seq, activeSince, title) as { id: string } | undefined;
      if (!closing) return null;
      return this.createTicket(actor, {
        title, project, assignee: lead, workstream: leadStream, lane: leadLane,
        type: 'planning', priority: 0,
        body: `${closing.id} closed and ${project} has no other open Work. Start by reading roadmap_get_project for ${project}, especially the lead's current direction_understanding. If it is missing, establish what you understand from the initiative and its recorded decisions, write it with roadmap_record_direction, and say what is uncertain. Recheck that the initiative is Active and has no other open work before judging. If that no longer holds, record why and close this review without moving it.

Use the delivered result as the person it serves would. Test what matters against that direction, using checks that could fail. Record what you tried, what it did for that person, and what remains unproved. The ticket checklists alone are not the outcome.

If work remains, leave the initiative Active and file one concrete ticket under ${project} for what is still needed. Record its ID here. If delivered, use roadmap_update_project to record what you checked and move to Monitoring. Use Completed only if the principal's standing maintenance decision is already on the record. Before changing status, recheck that the initiative is still Active and that no other work has opened. Pass the current Roadmap revision. Close this review with the observed result and evidence.`,
      }).id;
    }).immediate();
  }

  /** Called only through the local Runtime command. Keep capacity recheck,
   * receipt lookup and the Work write in one Work transaction. */
  composeReadyProject(actor: Actor, input: {
    project: string; go: number; lane: string; worker: string; seat: string;
    workstream: string; lead: string; leadStream: string; leadLane?: string;
    slot?: string; generation?: string;
  }): string | null {
    const { project, go, lane, worker, seat, workstream, lead, leadStream, leadLane, slot, generation } = input;
    if (actor.kind !== 'orchestrator' || actor.name !== 'runtime-watch' || actor.session || actor.generation) {
      throw new HelmoError('Only the local Runtime controller can dispatch a queued project.');
    }
    const title = `Compose the build tickets for ${project} [go ${go}]`;
    return this.db.transaction(() => {
      if ([seat, lead].some((name) => this.projectInMeeting(name, project))) return null;
      const receipt = this.db.prepare(`
        SELECT ticket_id AS id FROM events
        WHERE event_type = 'created' AND json_extract(actor, '$.name') = 'runtime-watch'
          AND json_extract(actor, '$.kind') = 'orchestrator'
          AND json_extract(payload, '$.title') = ? AND json_extract(payload, '$.project') = ?
        LIMIT 1
      `).get(title, project) as { id: string } | undefined;
      if (receipt) return receipt.id;
      const scope = this.deliveryScope();
      if (scope?.error) return null;
      const ready = this.listTickets({
        ready: true, launchable: true, workstream, caller: seat, meeting_seat: seat, lane, projects: scope?.projects, limit: 2,
      });
      if (generation || !slot ? ready.length !== 0 : ready.length !== 1 || ready[0]?.id !== slot) return null;
      const holds = this.db.prepare(`
        SELECT t.id, c.session, c.generation FROM tickets t
        LEFT JOIN execution_claims c ON t.id = c.ticket_id
        WHERE t.status = 'in_progress' AND t.lane = ?
      `).all(lane) as { id: string; session: string | null; generation: string | null }[];
      if (generation ? (holds.length !== 1 || holds[0]?.id !== slot ||
        holds[0]?.session !== worker || holds[0]?.generation !== generation) : holds.length !== 0) return null;
      return this.createTicket(actor, {
        title, project, assignee: lead, workstream: leadStream, lane: leadLane,
        type: 'planning', priority: 0,
        body: `The principal queued ${project} for lane "${lane}". Runtime found room and dispatched this go. No new go is needed. Read the roadmap item and the recorded direction, then file its build tickets under ${project} in lane "${lane}". Once its first build tickets are on the record, move the project from Planned to Active and close this assignment with their IDs. If something actually prevents composition, record the missing prerequisite and the next step here.`,
      }).id;
    }).immediate();
  }

  private refuseOutsideDelivery(actor: Actor, ticketId: string | null, project: string | null | undefined): void {
    const scope = supervised(actor) ? this.deliveryScope() : null;
    if (!scope || (project && scope.projects.includes(project)) ||
        (ticketId && this.isLaneGapFor(ticketId, actor.name))) return;
    const why = scope.error ? `the roadmap could not be read (${scope.error})` : scope.projects.length ? `Ship Next is ${scope.projects.join(', ')}` : 'Ship Next is empty';
    throw new HelmoError(`delivery_scope_refused ${JSON.stringify({ ticket_id: ticketId, project: project ?? null, ship_next: scope.projects })}: autonomous work starts only on tickets in a Ship Next project, and ${why}. Leave it queued; a note is still accepted. Nothing was written.`);
  }

  /** Put down supervised claims the delivery scope no longer covers,
   *  for a seat that is launched without a claim of its own. The session that
   *  held one has ended; releasing it before the next launch is the safe
   *  boundary, and the reservation stands so the seat resumes it when its
   *  project returns to Ship Next. Attended claims carry no session and are
   *  not the scope's to move; workflow-bound claims keep theirs, as at a gate. */
  private releaseOutOfDelivery(assignee: string, projects: string[], launchId: string): string[] {
    const held = this.db.prepare("SELECT id FROM tickets WHERE status = 'in_progress' AND assignee = ? AND workflow_attempt_id IS NULL ORDER BY id").all(assignee) as { id: string }[];
    const released: string[] = [];
    for (const { id } of held) {
      const t = this.getTicket(id);
      if ((t.project && projects.includes(t.project)) || this.isLaneGapFor(t.id, assignee)) continue;
      // Only a Rev loop's own claim: another supervised consumer holding work
      // in this seat's name may be mid-turn, and is scoped at its own claim.
      const holder = this.claimActor(id);
      if (!holder?.session?.startsWith('rev:')) continue;
      const ts = now();
      this.endExecution(id, `delivery_scope_release:${launchId}`, ts);
      const payload = {
        diffs: { status: { from: t.status, to: 'open' } },
        note: `Launch ${launchId} put this claim down: ${t.project ? `project ${t.project} is` : 'it has no project, and so is'} not in Ship Next (${projects.join(', ') || 'empty'}). Unfinished work is kept; it stays reserved to ${assignee} and resumes when its project is in Ship Next.`,
      };
      const seq = this.append(ts, id, 'updated', holder, payload);
      this.applyUpdated(ts, id, payload, seq);
      released.push(id);
    }
    return released;
  }

  private executionClaim(ticketId: string): { session: string; generation: string } | undefined {
    return this.db.prepare('SELECT session, generation FROM execution_claims WHERE ticket_id = ?').get(ticketId) as
      { session: string; generation: string } | undefined;
  }

  private retireGeneration(generation: string, ticketId: string, reason: string, ts: string): void {
    this.db.prepare('INSERT OR IGNORE INTO retired_generations (generation, ticket_id, reason, retired_at) VALUES (?, ?, ?, ?)').run(generation, ticketId, reason, ts);
  }

  /** End a ticket's execution claim and retire its generation, inside the
   *  write transaction that moves the ticket off in_progress. */
  private endExecution(ticketId: string, reason: string, ts: string): void {
    const claim = this.executionClaim(ticketId);
    if (!claim) return;
    this.retireGeneration(claim.generation, ticketId, reason, ts);
    this.db.prepare('DELETE FROM execution_claims WHERE ticket_id = ?').run(ticketId);
  }

  /** An attempt that has ended cannot write again, notes included: its
   *  successor or the operator now speaks for the work. */
  private refuseRetiredGeneration(actor: Actor): void {
    if (!actor.generation) return;
    const row = this.db.prepare('SELECT ticket_id, reason FROM retired_generations WHERE generation = ?').get(actor.generation) as
      { ticket_id: string | null; reason: string } | undefined;
    if (row) throw new HelmoError(`stale_generation ${JSON.stringify({ generation: actor.generation, ticket_id: row.ticket_id, reason: row.reason })}: this launch has ended; nothing was written.`);
  }

  /** Execution belongs to the one worker attempt holding the claim. A sibling
   *  sharing the role name, a legacy session that merely chose that name, or
   *  another agent may leave a coordination note but not move, edit, hand off
   *  or complete the work. Humans and orchestrators keep authorized routing;
   *  their change ends the claim like any other. */
  private refuseForeignExecution(actor: Actor, ticketId: string, what: string, takeover = false, relatedRecord = false): void {
    this.refuseRetiredGeneration(actor);
    const claim = this.executionClaim(ticketId);
    if (claim && actor.kind === 'agent' && (actor.session !== claim.session || actor.generation !== claim.generation)) {
      throw new HelmoError(`execution_claim_held ${JSON.stringify({ ticket_id: ticketId, session: claim.session, generation: claim.generation })}: ${what} belongs to the worker attempt holding this claim. Leave a note-only update to coordinate; nothing was written.`);
    }
    if (!claim) this.refuseForeignSession(actor, ticketId, what, takeover);
    this.refuseOutsideLaunch(actor, ticketId, what, relatedRecord);
  }

  /** A claim with no execution generation — an attended session's, or a
   *  single loop worker's — still belongs to the session that took it.
   *  One crew name can run an attended sitting and its Rev loop at
   *  once, and the loop no longer stands down for the sitting, so the name
   *  alone cannot say whose work an in_progress ticket is. The claiming
   *  event's session stamp can: an attended claim carries none, a loop's
   *  carries its seat. Another session of the same name may note but not
   *  move, edit or complete the work until the claim is past the takeover
   *  age and it takes over explicitly. Other names keep the reservation
   *  rules they had; humans and orchestrators keep routing. */
  private refuseForeignSession(actor: Actor, ticketId: string, what: string, takeover: boolean): void {
    if (actor.kind !== 'agent') return;
    const t = this.db.prepare('SELECT status, assignee, updated_at FROM tickets WHERE id = ?').get(ticketId) as
      { status: string; assignee: string | null; updated_at: string } | undefined;
    if (!t || t.status !== 'in_progress' || t.assignee !== actor.name) return;
    if (takeover && hoursSince(t.updated_at) >= STALE_CLAIM_HOURS) return;
    const holder = this.claimActor(ticketId);
    if (!holder || (holder.session ?? null) === (actor.session ?? null)) return;
    throw new HelmoError(`session_claim_held ${JSON.stringify({ ticket_id: ticketId, session: holder.session ?? null })}: ${what} belongs to the ${holder.session ? `session '${holder.session}'` : 'attended session'} that claimed it in the name "${actor.name}". Leave a note-only update to coordinate; if that session has ended and the claim is over ${STALE_CLAIM_HOURS}h stale, retry with takeover: true. Nothing was written.`);
  }

  /** The actor whose event last put a ticket in_progress, or null when no
   *  such event can be found. */
  private claimActor(ticketId: string): Actor | null {
    const ev = this.db
      .prepare(
        `SELECT actor FROM events WHERE ticket_id = ?
           AND ((event_type = 'updated' AND json_extract(payload, '$.diffs.status.to') = 'in_progress')
             OR (event_type = 'created' AND json_extract(payload, '$.status') = 'in_progress'))
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(ticketId) as { actor: string } | undefined;
    return ev ? (JSON.parse(ev.actor) as Actor) : null;
  }

  /** A supervised launch is bound to the one ticket it claimed. The
   *  claim check above only guards tickets someone already holds, so without
   *  this a bound session could take a still-open ticket outside its
   *  allowlist and carry two claims on one generation. Related record updates
   *  may support that assignment without starting another one.
   *  Notes, open child filing and orchestrator or human routing stay available. */
  private refuseOutsideLaunch(actor: Actor, ticketId: string | null, what: string, relatedRecord = false): void {
    if (actor.kind !== 'agent' || !actor.generation) return;
    const bound = this.db.prepare('SELECT ticket_id FROM launch_claims WHERE launch_id = ?').get(actor.generation) as { ticket_id: string } | undefined;
    if (!bound || bound.ticket_id === ticketId) return;
    if (relatedRecord && ticketId && this.db.prepare(`SELECT 1 FROM deps
      WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)`)
      .get(bound.ticket_id, ticketId, ticketId, bound.ticket_id)) return;
    throw new HelmoError(`launch_assignment_conflict ${JSON.stringify({ generation: actor.generation, assigned_ticket_id: bound.ticket_id, ticket_id: ticketId })}: ${what} is outside this launch's assignment. Nonexecution updates on directly linked work records are allowed; leave a coordination note on other work or file an open ticket. Nothing was written.`);
  }

  /** Resolve one launch receipt by both immutable identities. The expanded
   * evidence is intentionally read from the ids captured in the admission,
   * never from whatever happens to be current now. */
  launchReceipt(admissionId: string, launchId: string): Record<string, unknown> {
    if (!admissionId?.trim() || !launchId?.trim()) throw new HelmoError('launch-receipt requires exact non-empty admission-id and launch-id values.');
    const row = this.db.prepare('SELECT admission, created_at FROM workflow_admissions WHERE id = ?').get(admissionId) as { admission: string; created_at: string } | undefined;
    if (!row) throw new HelmoError(`Launch admission ${admissionId} does not exist.`);
    let admission: Record<string, unknown>;
    try { admission = JSON.parse(row.admission) as Record<string, unknown>; }
    catch { throw new HelmoError(`Launch admission ${admissionId} is corrupt.`); }
    if (admission.operation !== 'launch' || admission.launch_id !== launchId) throw new HelmoError(`Launch admission ${admissionId} does not match launch ${launchId}.`);
    const requirements = admission.requirements;
    if (!Array.isArray(requirements)) throw new HelmoError(`Launch admission ${admissionId} is corrupt.`);
    const evidence = requirements.map((item) => {
      const captured = item as { requirement_id?: string; manifest_id?: string; decision_id?: string; verdict?: string };
      if (![captured.requirement_id, captured.manifest_id, captured.decision_id, captured.verdict].every((v) => typeof v === 'string' && v.length)) throw new HelmoError(`Launch admission ${admissionId} is corrupt.`);
      const requirement = this.db.prepare('SELECT requirement FROM workflow_requirements WHERE id = ?').get(captured.requirement_id) as { requirement: string } | undefined;
      const manifest = this.db.prepare('SELECT manifest FROM workflow_manifests WHERE id = ?').get(captured.manifest_id) as { manifest: string } | undefined;
      const decision = this.db.prepare('SELECT decision FROM workflow_decisions WHERE id = ?').get(captured.decision_id) as { decision: string } | undefined;
      if (!requirement || !manifest || !decision) throw new HelmoError(`Launch admission ${admissionId} has unavailable evidence.`);
      try { return { requirement: JSON.parse(requirement.requirement), manifest: JSON.parse(manifest.manifest), decision: JSON.parse(decision.decision) }; }
      catch { throw new HelmoError(`Launch admission ${admissionId} has corrupt evidence.`); }
    });
    return { ...admission, created_at: row.created_at, evidence };
  }

  /** Re-check the exact captured authority in one snapshot. This read never
   * repairs or substitutes evidence: changed authority makes the launch stale. */
  revalidateLaunch(admissionId: string, launchId: string): Record<string, unknown> {
    return this.db.transaction(() => {
      const receipt = this.launchReceipt(admissionId, launchId);
      const attemptId = receipt.attempt_id as string;
      const attempt = this.db.prepare(`SELECT a.stage_id, a.state, r.workflow_id, r.definition_revision
        FROM workflow_attempts a JOIN workflow_runs r ON r.id = a.run_id WHERE a.id = ?`).get(attemptId) as
        { stage_id: string; state: string; workflow_id: string; definition_revision: string } | undefined;
      const missing: string[] = [];
      const stale: string[] = [];
      const failed: string[] = [];
      if (!attempt) stale.push('attempt');
      else {
        if (attempt.workflow_id !== receipt.workflow_id || attempt.definition_revision !== receipt.definition_revision) stale.push('attempt');
        if (attempt.state === 'quarantined' || this.db.prepare('SELECT 1 FROM workflow_invalidations WHERE attempt_id = ? LIMIT 1').get(attemptId)) stale.push('invalidation');
        const captured = new Map((receipt.requirements as { requirement_id: string; manifest_id: string; decision_id: string }[])
          .map((item) => [item.requirement_id, item]));
        const current = this.db.prepare('SELECT id, requirement FROM workflow_requirements WHERE workflow_id = ? AND definition_revision = ? ORDER BY id')
          .all(attempt.workflow_id, attempt.definition_revision) as { id: string; requirement: string }[];
        const stage = this.getWorkflowDefinition(attempt.workflow_id, attempt.definition_revision)?.stages.find((candidate) => candidate.id === attempt.stage_id);
        const entryScopes = stage?.entry_scopes ?? [];
        const exitScopes = stage?.exit_scopes ?? [];
        const applicable = new Set<string>();
        const applicableScopes = new Set<string>();
        for (const row of current) {
          const requirement = JSON.parse(row.requirement) as WorkflowRequirement;
          if (requirement.stage_id && requirement.stage_id !== attempt.stage_id) continue;
          if (entryScopes.length ? !entryScopes.includes(requirement.scope) : exitScopes.includes(requirement.scope)) continue;
          applicable.add(requirement.id);
          applicableScopes.add(requirement.scope);
          const item = captured.get(requirement.id);
          if (this.db.prepare("SELECT 1 FROM workflow_manifests WHERE json_extract(manifest, '$.supersedes_manifest_id') = ? LIMIT 1").get(requirement.subject_manifest_id)) {
            stale.push(`requirement:${requirement.id}`); continue;
          }
          const decisions = this.db.prepare('SELECT decision FROM workflow_decisions WHERE requirement_id = ? AND manifest_id = ? ORDER BY rowid')
            .all(requirement.id, requirement.subject_manifest_id).map((decisionRow) => JSON.parse((decisionRow as { decision: string }).decision) as WorkflowDecision);
          const revoked = new Set(decisions.filter((decision) => decision.verdict === 'revocation').map((decision) => decision.revokes_decision_id));
          const standing = decisions.filter((decision) => decision.verdict !== 'revocation' && !revoked.has(decision.id)).at(-1);
          if (!standing) (decisions.length ? stale : missing).push(`requirement:${requirement.id}`);
          else if (standing.verdict === 'fail') failed.push(`requirement:${requirement.id}`);
          else if (!item || item.manifest_id !== requirement.subject_manifest_id || item.decision_id !== standing.id) stale.push(`requirement:${requirement.id}`);
        }
        for (const scope of entryScopes) if (!applicableScopes.has(scope)) missing.push(`scope:${scope}`);
        for (const id of captured.keys()) if (!applicable.has(id)) stale.push(`requirement:${id}`);
      }
      if (missing.length || stale.length || failed.length) throw new HelmoError(`workflow_admission_denied ${JSON.stringify({ admission_id: admissionId, attempt_id: attemptId, missing: [...new Set(missing)], stale: [...new Set(stale)], failed: [...new Set(failed)] })}`);
      return { valid: true, admission_id: admissionId, launch_id: launchId, attempt_id: attemptId };
    }).immediate();
  }

  /** Mark one exact launch unusable. Replays return the same state, while a
   * mismatched identity cannot touch the attempt or any neighboring branch. */
  quarantineLaunch(admissionId: string, launchId: string, reason: string): Record<string, unknown> {
    if (!reason?.trim()) throw new HelmoError('launch-quarantine requires a non-empty reason.');
    return this.db.transaction(() => {
      const receipt = this.launchReceipt(admissionId, launchId);
      const attemptId = receipt.attempt_id as string;
      const source = `launch:${admissionId}`;
      const prior = this.db.prepare("SELECT reason FROM workflow_invalidations WHERE attempt_id = ? AND reason LIKE 'launch_quarantined:%' AND source = ?").get(attemptId, source) as { reason: string } | undefined;
      const attempt = this.db.prepare('SELECT state FROM workflow_attempts WHERE id = ?').get(attemptId) as { state: string } | undefined;
      if (!attempt) throw new HelmoError(`Workflow attempt ${attemptId} does not exist.`);
      if (attempt.state === 'complete' && !prior) throw new HelmoError(`Workflow attempt ${attemptId} is already complete and cannot be quarantined.`);
      const recordedReason = prior?.reason.slice('launch_quarantined:'.length) ?? reason;
      if (!prior) this.db.prepare('INSERT INTO workflow_invalidations (attempt_id, reason, source, created_at) VALUES (?, ?, ?, ?)').run(attemptId, `launch_quarantined:${reason}`, source, now());
      this.db.prepare("UPDATE workflow_attempts SET state = 'quarantined' WHERE id = ? AND state != 'complete'").run(attemptId);
      return { quarantined: true, admission_id: admissionId, launch_id: launchId, attempt_id: attemptId, reason: recordedReason };
    }).immediate();
  }

  private refuseQuarantinedWorkflowMutation(ticketId: string, operation: string): void {
    const row = this.db.prepare(`SELECT a.id FROM tickets t
      JOIN workflow_attempts a ON a.id = t.workflow_attempt_id
      WHERE t.id = ? AND a.state = 'quarantined'`).get(ticketId) as { id: string } | undefined;
    if (row) {
      throw new HelmoError(`workflow_admission_denied ${JSON.stringify({ attempt_id: row.id, operation, missing: [], stale: ['invalidation'], failed: [] })}`);
    }
  }

  /** Durable name claimed by the first explicitly named writer. A derived-only
   *  installation deliberately leaves old single-store use unchanged. */
  /** The installation this store was opened as, for a surface that has to
   *  qualify a record reference with it or check one against it.
   *  Undefined for a store opened without one — a library caller or a test —
   *  where a qualified reference has nothing to check and is refused rather
   *  than assumed. */
  installationTarget(): Installation | undefined {
    return this.installation;
  }

  /** The agent this installation names as its leader, or null. The
   *  leader's own filings skip the self-triage rule: it is the seat that sets
   *  direction, so what it files is already judged. Every write still records
   *  its true actor; only that one refusal changes. Unset by default. */
  leaderActor(): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'leader_actor'").get() as { value: string } | undefined;
    return row?.value ?? null;
  }

  /** Name the leader, or clear it. No agent can name itself — the grant comes
   *  from someone else — and naming, replacing or clearing one needs a caller
   *  writing as an attended session or a human. Treat assigning this
   *  exemption like changing self-triage itself.
   *
   *  What that check verifies is the actor THIS CALL states: `supervised` reads
   *  `kind` and the `session` stamp, both supplied by the caller, so the gate
   *  binds this code path, not direct access to the store file. The record
   *  below is what makes a grant answerable afterwards. */
  setLeaderActor(actor: Actor, name: string | null): string | null {
    validateActor(actor);
    const current = this.leaderActor();
    if (name !== null) {
      if (!name.trim() || name !== name.trim()) throw new HelmoError('leader --actor-name needs the exact agent name, with no surrounding whitespace.');
      if (actor.kind === 'agent' && actor.name === name) {
        throw new HelmoError(`leader_refused: ${name} cannot name itself leader; another seat or a human grants it. Nothing was written.`);
      }
    }
    if (supervised(actor)) {
      const what = name === null ? 'clear the installation leader'
        : current === null ? `name ${name} this installation's first leader`
        : `replace ${current} with ${name} as the installation leader`;
      throw new HelmoError(`leader_refused: a caller writing as a supervised worker cannot ${what}. A caller writing as an attended session or a human can — naming the leader is what exempts a seat from self-triage, so the grant is not an unattended loop's to make. Nothing was written.`);
    }
    // Re-asserting the standing leader changes nothing; recording it would
    // only pad the log the operator reads to find the grant that matters.
    if (current === name) return name;
    this.db.transaction(() => {
      if (name === null) this.db.prepare("DELETE FROM meta WHERE key = 'leader_actor'").run();
      else this.db.prepare("INSERT INTO meta (key, value) VALUES ('leader_actor', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(name);
      this.append(now(), LEADER_RECORD, 'leader_set', actor, { from: current, to: name, supervised: supervised(actor) });
    })();
    return name;
  }

  /** Whether this installation runs the self-triage rule. On by
   *  default; meta self_triage = 'off' turns it off for every filer, so a seat
   *  that files a finding sees it in its own ready queue and may claim it at
   *  once. For an installation with no seat giving second eyes, the rule only
   *  stalls work until someone touches it by hand. */
  selfTriage(): boolean {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'self_triage'").get() as { value: string } | undefined;
    return row?.value !== 'off';
  }

  /** Who last changed one of the two installation settings, and from what to
   *  what. Null when the standing value never went through Helmo — a
   *  store older than this record, or a hand-written `meta` row — which is
   *  reported as unattributable rather than guessed at. The actor is as that
   *  caller stated itself; `setLeaderActor` says what that does and does not
   *  verify. */
  settingProvenance(which: 'leader' | 'self_triage'): SettingProvenance | null {
    const row = this.db
      .prepare('SELECT actor, ts, payload FROM events WHERE ticket_id = ? ORDER BY seq DESC LIMIT 1')
      .get(which === 'leader' ? LEADER_RECORD : SELF_TRIAGE_RECORD) as { actor: string; ts: string; payload: string } | undefined;
    if (!row) return null;
    const payload = JSON.parse(row.payload) as { from: string | boolean | null; to: string | boolean | null };
    const actor = JSON.parse(row.actor) as Actor;
    // 'writing as': kind and the session stamp are the caller's own assertion,
    // so this says who claimed to write, not who provably did.
    const writing_as = actor.kind === 'human' ? 'a human' : supervised(actor) ? 'a supervised worker' : 'an attended session';
    return { actor, writing_as, at: row.ts, from: payload.from, to: payload.to };
  }

  /** Turn the self-triage rule on or off. Removing a check is the leader's
   *  call: a caller writing as a human, an attended session or the named
   *  leader may change it; one writing as a supervised worker that is not the
   *  leader cannot, so an ordinary loop does not lift the rule over its own
   *  filings.
   *
   *  As with `setLeaderActor`, the distinction is the actor this call states,
   *  not one the store can verify, and the leader exemption here is worth no
   *  more than what naming the leader costs — which is why that needs an
   *  attended session or a human too. So the honest claim is about
   *  this code path; the event below and the `self_triage_off` hygiene check
   *  are what keep a lifted guard visible. */
  setSelfTriage(actor: Actor, on: boolean): boolean {
    validateActor(actor);
    if (supervised(actor) && actor.name !== this.leaderActor()) {
      throw new HelmoError(`self_triage_refused: a caller writing as a supervised worker other than the installation leader cannot turn the self-triage rule ${on ? 'on' : 'off'}. The leader, an attended session or a human can. Nothing was written.`);
    }
    const from = this.selfTriage();
    if (from === on) return on;
    this.db.transaction(() => {
      if (on) this.db.prepare("DELETE FROM meta WHERE key = 'self_triage'").run();
      else this.db.prepare("INSERT INTO meta (key, value) VALUES ('self_triage', 'off') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
      this.append(now(), SELF_TRIAGE_RECORD, 'self_triage_set', actor, { from, to: on, supervised: supervised(actor) });
    })();
    return on;
  }

  installationIdentity(): { process: string | null; stored: string | null; clear: boolean } {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'installation_name'").get() as { value: string } | undefined;
    const processName = this.installation?.label ?? null;
    return { process: processName, stored: row?.value ?? null, clear: !processName || !row || namesInstallation(this.installation as Installation, row.value) };
  }

  listFunctions(ref?: Parameters<OperatingFunctions['list']>[0]) { return this.functions.list(ref); }

  readFunction(id: string, offset = 0, now = new Date()) {
    return this.functions.read(id, now, offset);
  }

  configureFunction(actor: Actor, definition: Parameters<OperatingFunctions['configure']>[1], decision?: string) {
    validateActor(actor);
    return this.db.transaction(() => {
      this.refuseRetiredGeneration(actor);
      return this.functions.configure(actor, definition, decision);
    }).immediate();
  }

  reportFunction(actor: Actor, id: string, reading: Parameters<OperatingFunctions['report']>[2]) {
    validateActor(actor);
    return this.db.transaction(() => {
      this.refuseRetiredGeneration(actor);
      return this.functions.report(actor, id, reading);
    }).immediate();
  }

  // ---------- reads ----------

  getTicket(id: string): Ticket {
    const row = this.db.prepare('SELECT * FROM tickets WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) {
      throw new HelmoError(`Ticket "${id}" not found. IDs look like "H-42"; use helmo_list_tickets to find the one you mean.`);
    }
    return rowToTicket(row);
  }

  recordDirectionCorrectionResponse(actor: Actor, ticketId: string, projectId: string, directionSeq: number,
    note: string, evidenceRef: string): number {
    validateActor(actor);
    return this.db.transaction(() => {
      const ticket = this.getTicket(ticketId);
      if (actor.kind === 'orchestrator' || ticket.assignee !== actor.name) {
        throw new HelmoError('Only the current Work ticket owner can record a correction response.');
      }
      this.refuseForeignExecution(actor, ticket.id, 'Recording a correction response');
      return this.append(now(), ticket.id, 'direction_correction_response', actor, {
        project_id: projectId, direction_seq: directionSeq, note, evidence_ref: evidenceRef,
      });
    }).immediate();
  }

  directionCorrectionResponses(ticketId: string): HelmoEvent[] {
    const rows = this.db.prepare(
      "SELECT * FROM events WHERE ticket_id = ? AND event_type = 'direction_correction_response' ORDER BY seq DESC",
    ).all(ticketId) as Record<string, unknown>[];
    return rows.map(rowToEvent);
  }

  getDeps(id: string): { outgoing: Dep[]; incoming: Dep[] } {
    return {
      outgoing: this.db.prepare('SELECT * FROM deps WHERE from_id = ?').all(id) as Dep[],
      incoming: this.db.prepare('SELECT * FROM deps WHERE to_id = ?').all(id) as Dep[],
    };
  }

  getEvents(ticketId: string): HelmoEvent[] {
    const rows = this.db.prepare('SELECT * FROM events WHERE ticket_id = ? ORDER BY seq').all(ticketId) as Record<string, unknown>[];
    return rows.map(rowToEvent);
  }

  /** One bounded page of the log, newest first — what every served surface
   *  reads, so the MCP tool, the CLI, the API and the dashboard cannot
   *  disagree about what a ticket's history is.
   *
   *  `getEvents` above is untouched and still whole: it is how the store
   *  answers its own questions, and nothing internal has to page. The bound
   *  belongs on the way out, where the response has a size.
   *
   *  The page is read from the whole log rather than with SQL OFFSET/LIMIT,
   *  because the byte budget is measured on the serialized event and SQLite
   *  cannot answer "as many as fit in 24,000 bytes". The log is one ticket's,
   *  so the read is bounded by the record itself. */
  getEventPage(ticketId: string, request: EventPageRequest = {}, budget?: number): { events: HelmoEvent[]; reading: EventPageReading } {
    this.getTicket(ticketId);
    return eventPage(this.getEvents(ticketId), request, budget);
  }

  /** One value a page elided, served whole. The only route back to what a
   *  page withheld, and the reason elision loses nothing: the `sha256` on the
   *  marker and the text returned here are of the same value, or the caller
   *  can prove they are not. */
  getEventValue(ticketId: string, seq: number, path: string): string {
    const event = this.getEvents(ticketId).find((e) => e.seq === seq);
    if (!event) throw new HelmoError(`Ticket "${ticketId}" has no event with seq ${seq}. The 'read' line on an elided marker carries the seq that exists.`);
    const value = valueAtPath(event.payload, path);
    if (value === undefined) throw new HelmoError(`Event ${seq} of "${ticketId}" has nothing at payload path "${path}". Copy the 'path' field off the elided marker rather than spelling it by hand.`);
    return value;
  }

  /** The record state of one ticket: the seq of its latest event. A reader
   *  paging a long body compares it between pages to know whether the
   *  document moved under it.
   *
   *  Use one indexed MAX instead of reading the whole event log. */
  revisionOf(ticketId: string): number {
    const row = this.db.prepare('SELECT MAX(seq) AS seq FROM events WHERE ticket_id = ?').get(ticketId) as { seq: number | null };
    return row?.seq ?? 0;
  }

  /** A ticket's state as every surface serves it: the body as a page, every
   *  other field bounded, and a reading that says where the authority is,
   *  what is missing and how to get it.
   *
   *  One reader behind all four surfaces, for the reason the history page has
   *  one: the ticket asked that the human view and the agent-facing output
   *  consume the same current contract, and four independent answers to "what
   *  is this ticket's state" is how one of them ends up wrong.
   *
   *  `extras` is whatever the calling surface assembles beside the ticket —
   *  deps, the agent chain, acceptance, a usage disclosure. They are bounded
   *  under the same budget because a reader's response is the whole of what
   *  arrives, not the ticket's share of it. */
  getTicketState(
    ticketId: string,
    extras: Record<string, unknown> = {},
    request: BodyPageRequest = {},
  ): { state: Record<string, unknown>; reading: StateReading } {
    const ticket = this.getTicket(ticketId);
    // A template's readout rides on every state surface, so whoever reads a
    // standing responsibility sees whether it is running.
    if (ticket.schedule) extras = { ...extras, recurrence: this.recurrence(ticketId) };
    // What a withdrawal must quote, beside the request it binds.
    const fingerprint = pendingFingerprint(ticket);
    if (fingerprint) extras = { ...extras, question_fingerprint: fingerprint };
    return ticketState(ticket, this.revisionOf(ticketId), extras, request);
  }

  /** How a recurring template is running, derived from its instances at read
   *  time — nothing here is stored. `state` is retired (cancelled),
   *  paused (a future `not_before`, the resume date), degraded (an
   *  `obstacle`, still spawning) or active. `next_due` is the next slot after
   *  now; `pending_slot` is a slot already due but not spawned, with why. An
   *  instance the scheduler superseded while still unclaimed counts as
   *  missed. */
  recurrence(templateId: string, nowTs: Date = new Date(), recent = 8): RecurrenceReadout {
    const t = this.getTicket(templateId);
    if (!t.schedule) throw new HelmoError(`${templateId} is not a recurring template.`);
    const at = nowTs.toISOString();
    const rows = this.db
      .prepare(
        `SELECT i.id, i.status, i.cost_usd_total AS cost, i.completion_account,
                json_extract(c.payload, '$.due') AS due,
                EXISTS(SELECT 1 FROM events e WHERE e.ticket_id = i.id AND e.event_type = 'updated'
                       AND json_extract(e.actor, '$.name') = ? AND json_extract(e.payload, '$.diffs.status.to') = 'cancelled') AS missed
         FROM deps d JOIN tickets i ON i.id = d.from_id
         LEFT JOIN events c ON c.ticket_id = i.id AND c.event_type = 'created'
         WHERE d.to_id = ? AND d.type = 'parent'
         ORDER BY due DESC, i.created_at DESC`,
      )
      .all(SCHEDULER_ACTOR.name, templateId) as { id: string; status: Status; cost: number; completion_account: string | null; due: string | null; missed: number }[];
    const instances = rows.map((r) => ({
      id: r.id,
      due: r.due,
      status: r.status,
      missed: r.missed === 1,
      completion: r.completion_account ? (JSON.parse(r.completion_account) as CompletionAccount).summary : null,
      cost_usd: r.cost,
    }));
    const sched = parseSchedule(t.schedule);
    const lastDue = instances.find((i) => i.due)?.due ?? null;
    const following = sched.next(new Date(lastDue ?? t.created_at));
    let nextDue = following;
    while (nextDue <= nowTs) nextDue = sched.next(nextDue);
    const paused = t.status !== 'cancelled' && !!t.not_before && t.not_before > at;
    const inMotion = instances.find((i) => ['in_progress', 'awaiting_human'].includes(i.status)
      || (i.status === 'open' && this.lastAnswer(i.id) !== null));
    const pendingSlot = t.status !== 'cancelled' && following <= nowTs
      ? { due: following.toISOString(), held_by: paused ? 'paused' : inMotion ? inMotion.id : 'next_read' }
      : null;
    return {
      state: t.status === 'cancelled' ? 'retired' : paused ? 'paused' : t.obstacle ? 'degraded' : 'active',
      schedule: t.schedule,
      ...(paused ? { paused_until: t.not_before } : {}),
      ...(t.obstacle ? { obstacle: t.obstacle } : {}),
      next_due: t.status === 'cancelled' ? null : nextDue.toISOString(),
      pending_slot: pendingSlot,
      counts: {
        instances: instances.length,
        served: instances.filter((i) => i.status === 'done').length,
        missed: instances.filter((i) => i.missed).length,
        cancelled: instances.filter((i) => i.status === 'cancelled' && !i.missed).length,
        live: instances.filter((i) => ['open', 'in_progress', 'awaiting_human'].includes(i.status)).length,
      },
      cost_usd_total: instances.reduce((sum, i) => sum + i.cost_usd, 0),
      recent: instances.slice(0, recent),
    };
  }

  /** A ticket's state AND one page of its log, sharing ONE response budget.
   *
   *  Every surface that serves both goes through this rather than calling the
   *  two readers side by side, because the thing that must hold is a bound on
   *  the whole response, including both sets of paging metadata. Measure
   *  the state first and give the remaining budget to the log. */
  getTicketReading(
    ticketId: string,
    extras: Record<string, unknown> = {},
    request: BodyPageRequest & EventPageRequest = {},
    ceiling = RESPONSE_BYTES,
  ): { state: Record<string, unknown>; reading: StateReading; events: HelmoEvent[]; history: EventPageReading } {
    const state = this.getTicketState(ticketId, extras, request);
    // What the state costs INCLUDING its own reading, because that reading is
    // in the response too and was exactly what the first arithmetic left out.
    const spent = Buffer.byteLength(JSON.stringify({ ...state.state, state_reading: state.reading }));
    let budget = eventBudget(spent);
    let page = this.getEventPage(ticketId, request, budget);
    const whole = () => Buffer.byteLength(JSON.stringify({
      ...state.state, state_reading: state.reading, events: page.events, history_reading: page.reading,
    }));
    // Measure the complete serialized response. The log's index grows with
    // the number of elided values, so a fixed metadata allowance cannot work.
    // The caller accounts for its own outer response formatting.
    //
    // It converges because a smaller event budget shrinks the events AND the
    // index over them together, and it is bounded rather than trusted to:
    // below the floor a shorter page is the right answer, and the first event
    // of a page is admitted regardless so a walk can always advance.
    for (let attempt = 0; attempt < 4 && whole() > ceiling; attempt++) {
      const next = Math.max(EVENT_PAGE_FLOOR_BYTES, budget - (whole() - ceiling));
      if (next >= budget) break;
      budget = next;
      page = this.getEventPage(ticketId, request, budget);
    }
    return { state: state.state, reading: state.reading, events: page.events, history: page.reading };
  }

  /** One value a state response elided, served whole — the state-side twin of
   *  `getEventValue`, and the reason eliding a ticket field loses nothing.
   *
   *  Resolve paths over the record and every extra supplied by its reader. */
  getStateValue(ticketId: string, path: string): string {
    const whole: Record<string, unknown> = {
      ...this.getTicket(ticketId),
      deps: this.getDeps(ticketId),
      depends_on: this.dependsOn(ticketId),
      agent_chain: this.agentChain(ticketId),
      last_answer: this.lastAnswer(ticketId),
      product_acceptance: this.productAcceptance(ticketId),
      usage_disclosure: this.usageDisclosure(ticketId),
    };
    const value = valueAtPath(whole, path);
    if (value === undefined) throw new HelmoError(`Ticket "${ticketId}" has nothing at state path "${path}". Copy the 'path' field off the elided marker rather than spelling it by hand.`);
    return value;
  }

  /** Current product acceptance for a ticket. Generic ticket status and type
   *  do not participate: acceptance exists only after an explicit completion
   *  event. A newer completion always invalidates an older verdict.
   *
   *  The decision itself is `projectAcceptance` in ./acceptance.ts — a pure
   *  function over the event log, so the deploy gate that measures this rule
   *  against a live store runs the same code rather than a copy of it. */
  productAcceptance(ticketId: string, expectedRefs?: string[]): ProductAcceptance {
    this.getTicket(ticketId);
    // normalizeRefs here, not in the projection: rejecting a caller's
    // unusable ref is validation of the question, and the replay asks none.
    return projectAcceptance(this.acceptanceEvents(ticketId), expectedRefs ? normalizeRefs(expectedRefs) : undefined);
  }

  private acceptanceEvents(ticketId: string): HelmoEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM events WHERE ticket_id = ? AND event_type IN ('product_completed','acceptance_verdict','acceptance_judgment','focused_fix_requested') ORDER BY seq")
      .all(ticketId) as Record<string, unknown>[];
    return rows.map(rowToEvent);
  }

  /** Which completions are still holding a verdict on commits the caller
   *  names — `productAcceptance` asked from the other end.
   *
   *  Index the query by commits so a caller need not know their tickets.
   *
   *  Ask by `repo` for every hold in one repo, or by `refs` for one exact
   *  manifest. Both at once is refused: they are two questions, and an AND or
   *  an OR of them would each be a reasonable reading of the same call.
   *
   *  Only `pending` and `failed` come back — `accepted` is cleared and
   *  `not_requested` was never claimed. The decision is the same
   *  `productAcceptance` every other reader runs; the query below only narrows
   *  WHICH tickets it runs on, so this read cannot disagree with the
   *  per-ticket one about any ticket it returns. */
  unresolvedCompletions(query: { repo?: string; refs?: string[] }): UnresolvedCompletion[] {
    if (query.repo !== undefined && query.refs !== undefined) {
      throw new HelmoError('Ask by repo or by refs, not both: one answers every hold in a repo, the other one exact manifest.');
    }
    // An empty ref array is the same unnamed question as no argument at all,
    // and must not fall through to the verdict validator's wording.
    if (query.repo === undefined && !query.refs?.length) {
      throw new HelmoError('Say what to ask about: a repo name, or the exact refs. An unnamed question would return every hold in the store, which no caller means.');
    }
    const refs = query.refs === undefined ? undefined : normalizeRefs(query.refs);
    const repo = refs ? undefined : normalizeRepo(query.repo);
    const [match, params]: [string, (string | number)[]] = refs
      ? [`ref IN (${refs.map(() => '?').join(',')})`, refs]
      : ['substr(ref, 1, ?) = ?', [repo!.length + 1, `${repo}@`]];
    // One bounded query over the completion events rather than the tickets:
    // there is one `product_completed` row per offer ever made, against every
    // ticket in the store. The CTE names the ref so `match` can read plainly;
    // a result alias is not reliably visible to WHERE.
    const rows = this.db
      .prepare(
        `WITH completed(ticket_id, ref) AS (
           SELECT e.ticket_id, json_extract(a.value, '$.ref')
             FROM events e, json_each(e.payload, '$.artifacts') a
            WHERE e.event_type = 'product_completed'
         )
         SELECT DISTINCT ticket_id, ref FROM completed WHERE ${match}`,
      )
      .all(...params) as { ticket_id: string; ref: string }[];
    const asked = new Map<string, Set<string>>();
    for (const row of rows) {
      const refsHere = asked.get(row.ticket_id) ?? new Set<string>();
      refsHere.add(row.ref);
      asked.set(row.ticket_id, refsHere);
    }
    const held: UnresolvedCompletion[] = [];
    for (const [ticket_id, refsHere] of asked) {
      const acceptance = this.productAcceptance(ticket_id);
      if (acceptance.state !== 'pending' && acceptance.state !== 'failed') continue;
      // A ref named only by a superseded completion is not a hold: a verdict
      // answers the latest offer, and that is the one the ticket is standing
      // behind.
      const names = acceptance.completion!.artifacts.map((a) => a.ref).filter((ref) => refsHere.has(ref));
      if (!names.length) continue;
      held.push({ ticket_id, state: acceptance.state, reason: acceptance.reason, refs: names, completion_seq: acceptance.completion!.seq });
    }
    // Oldest hold first: the one that has been waiting longest on a reviewer.
    return held.sort((a, b) => a.completion_seq - b.completion_seq);
  }

  /** Who has judged the commits a caller names, and which of them nobody has
   *  offered at all — `unresolvedCompletions` asked of the other states.
   *
   *  That read returns only `pending` and `failed`, which is right for a hold
   *  and blind as a clearance: an accepted completion and a commit nobody ever
   *  reviewed are the same empty answer. Report every state here instead.
   *
   *  It does NOT say whether that is enough. How many reviews a destination
   *  requires is policy, and is left to the
   *  caller; the exit code of `acceptance-coverage` carries no verdict for the
   *  same reason. The decision each row reports is the same
   *  `productAcceptance` every other reader runs, and the standing-verdict
   *  rule is `standingVerdicts` itself rather than a second derivation of it.
   */
  acceptanceCoverage(refs: string[]): AcceptanceCoverage[] {
    // An unnamed question would be answered by every completion in the store,
    // which no caller means — and the ref validator's wording is about a
    // verdict's own refs, which is not what was asked here.
    if (!refs?.length) throw new HelmoError('Say which commits to ask about: the exact refs, each repo@<40hex>.');
    // Validated by the same rule as a verdict's refs — which also sorts them,
    // and the sorted order is not the one to answer in: a caller asks about an
    // outgoing range in git's order, and a person reading the rows back wants
    // the commits as they listed them. So the refusals come from `normalizeRefs`
    // and the row order from the question.
    const asked = refs.map((r) => r.trim());
    normalizeRefs(asked);
    // Every completion that ever named one of these refs, current or
    // superseded, as one bounded query — the same shape unresolvedCompletions
    // uses, keeping the ref and now also the completion's own seq so a later
    // offer can be told from the standing one.
    const rows = this.db
      .prepare(
        `WITH completed(ticket_id, seq, ref) AS (
           SELECT e.ticket_id, e.seq, json_extract(a.value, '$.ref')
             FROM events e, json_each(e.payload, '$.artifacts') a
            WHERE e.event_type = 'product_completed'
         )
         SELECT DISTINCT ticket_id, seq, ref FROM completed
          WHERE ref IN (${asked.map(() => '?').join(',')})`,
      )
      .all(...asked) as { ticket_id: string; seq: number; ref: string }[];
    const covering = new Map<string, CoveringCompletion>();
    const byRef = new Map(asked.map((ref) => [ref, { ref, completions: [], superseded: [] } as AcceptanceCoverage]));
    for (const row of rows) {
      const here = byRef.get(row.ref)!;
      let judged = covering.get(row.ticket_id);
      if (!judged) {
        const acceptance = this.productAcceptance(row.ticket_id);
        // A completion row exists, so the projection cannot be not_requested.
        judged = {
          ticket_id: row.ticket_id,
          state: acceptance.state as CoveringCompletion['state'],
          reason: acceptance.reason,
          completion_seq: acceptance.completion!.seq,
          reviewers: standingVerdicts(acceptance.verdicts).map((v) => ({ name: v.actor.name, verdict: v.verdict, seq: v.seq })),
          ...(acceptance.judgments ? {
            judgments: standingVerdicts(acceptance.judgments).map((v) => ({
              name: v.actor.name, verdict: v.verdict, seq: v.seq, reason: v.reason,
            })),
          } : {}),
        };
        covering.set(row.ticket_id, judged);
      }
      // Only the ticket's CURRENT offer is coverage: a verdict answers the
      // offer it was recorded against, and an earlier completion's refs are
      // not what the ticket stands behind. A ref dropped
      // from a re-offered manifest therefore reports as superseded, not as
      // judged — it has no standing verdict even though its ticket does.
      if (judged.completion_seq === row.seq) here.completions.push(judged);
      else if (!here.superseded.includes(row.ticket_id)) here.superseded.push(row.ticket_id);
    }
    for (const here of byRef.values()) {
      here.completions.sort((a, b) => a.completion_seq - b.completion_seq);
      // A ticket both ways round — an earlier offer and the standing one both
      // naming this ref — is coverage, not a supersession to report.
      here.superseded = here.superseded.filter((id) => !here.completions.some((c) => c.ticket_id === id)).sort();
    }
    return [...byRef.values()];
  }

  /** Latest recorded human-readable update for each requested ticket. This is
   *  one bounded query for feed rows, and deliberately excludes spend: meter
   *  write-back is not progress even when it is the newest event. */
  latestProgress(ticketIds: string[]): Map<string, TicketProgress> {
    const ids = [...new Set(ticketIds)];
    if (!ids.length) return new Map();
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT e.ticket_id, e.ts, e.actor, json_extract(e.payload, '$.note') AS note
           FROM events e
           JOIN (
             SELECT ticket_id, MAX(seq) AS seq FROM events
              WHERE ticket_id IN (${placeholders}) AND event_type != 'spend'
                AND json_type(payload, '$.note') = 'text'
                AND TRIM(json_extract(payload, '$.note')) != ''
              GROUP BY ticket_id
           ) latest ON latest.seq = e.seq`,
      )
      .all(...ids) as { ticket_id: string; ts: string; actor: string; note: string }[];
    return new Map(rows.map((r) => {
      const actor = JSON.parse(r.actor) as Actor;
      const note = boundNote(r.note);
      return [r.ticket_id, { at: r.ts, note, actor: { name: actor.name, kind: actor.kind } }];
    }));
  }

  lastAnswer(ticketId: string): LastAnswer | null {
    const row = this.db
      .prepare("SELECT actor, payload FROM events WHERE ticket_id = ? AND event_type = 'answered' ORDER BY seq DESC LIMIT 1")
      .get(ticketId) as { actor: string; payload: string } | undefined;
    if (!row) return null;
    const answer = JSON.parse(row.payload) as Answer;
    // The payload cannot say who wrote it, so a reader acting on the answer
    // could not tell the human's own words from a relay without opening the
    // event log. Agent-kind is the tell; the log holds the name.
    return (JSON.parse(row.actor) as Actor).kind === 'agent' ? { ...answer, relayed_by_agent: true } : answer;
  }

  /** Every ask on this ticket the human has already answered, keyed by the
   *  fingerprint `presentation.ts` computes. Only one question is pending at a
   *  time — a return refuses a ticket already `awaiting_human` — so the
   *  `returned` event standing before an `answered` one is the ask that answer
   *  replies to. */
  answeredAsks(ticketId: string): Map<string, { answer: Answer; at: string; by: string }> {
    const rows = this.db
      .prepare(
        "SELECT event_type, actor, payload, ts FROM events WHERE ticket_id = ? AND event_type IN ('returned', 'answered') ORDER BY seq",
      )
      .all(ticketId) as { event_type: string; actor: string; payload: string; ts: string }[];
    const answered = new Map<string, { answer: Answer; at: string; by: string }>();
    let pending: string | null = null;
    for (const r of rows) {
      if (r.event_type === 'returned') {
        const req = JSON.parse(r.payload) as HumanRequest;
        // The mirror of the clear in `actedRequests`, and unreachable for the
        // mirror reason: `answerTicket` refuses a pending action, so an action
        // return is never followed by an `answered`.
        pending = req.kind === 'action' ? null : questionFingerprint(req as Question);
      } else if (pending) {
        answered.set(pending, {
          answer: JSON.parse(r.payload) as Answer,
          at: r.ts,
          by: (JSON.parse(r.actor) as Actor).name,
        });
        pending = null;
      }
    }
    return answered;
  }

  /** A human's answer to this same ask on a connected ticket. Connected means parent/source/related or cited by id in the
   *  title, body, situation or question; a qualified ref (H-n@other) names
   *  another installation's ticket and connects nothing here. Same means every
   *  field of the ask — situation, question, recommendation, options and
   *  if_unanswered — is identical, case, Unicode and whitespace included:
   *  prose and identifiers share these fields, and folding either merges
   *  distinct resources. Nothing is inferred from prose, so a changed
   *  condition, an added action or a different resource is a new ask. The answer must be by a human, not relayed, and must be the latest
   *  answer anywhere in the connected set: any later answer may have changed
   *  or withdrawn it, and telling which is the inference this refuses to
   *  make. Two rounds of matching actions, resources and conditions by
   *  keyword certified asks that were not the same; a guard
   *  that misses a paraphrase costs a meeting slot, one that swallows a new
   *  decision costs the human his say. */
  priorDecision(ticketId: string, ask: Question): { ticket: string; answer: Answer; at: string; by: string } | null {
    const ticket = this.getTicket(ticketId);
    const cited = `${ticket.title}\n${ticket.body}\n${ask.situation}\n${ask.question}`.match(/\bH-\d+\b(?!@)/g) ?? [];
    const linked = this.db.prepare(
      "SELECT to_id AS id FROM deps WHERE from_id = ? AND type IN ('parent','discovered_from','relates') UNION SELECT from_id AS id FROM deps WHERE to_id = ? AND type = 'relates'",
    ).all(ticketId, ticketId) as { id: string }[];
    const ids = [...new Set([ticketId, ...cited, ...linked.map((r) => r.id)])];
    const rows = this.db
      .prepare(`SELECT ticket_id, event_type, actor, payload, ts FROM events WHERE ticket_id IN (${ids.map(() => '?').join(',')}) AND event_type IN ('returned', 'return_withdrawn', 'answered') ORDER BY seq`)
      .all(...ids) as { ticket_id: string; event_type: string; actor: string; payload: string; ts: string }[];
    const same = (q: Question) => JSON.stringify([
      q.situation, q.question, q.recommendation, q.if_unanswered ?? null,
      q.options?.map((o) => [o.label, o.consequence]) ?? null,
    ]);
    const key = same(ask);
    const pending = new Map<string, boolean>();
    let prior: { ticket: string; answer: Answer; at: string; by: string } | null = null;
    for (const r of rows) {
      if (r.event_type === 'returned') {
        const req = JSON.parse(r.payload) as HumanRequest;
        pending.set(r.ticket_id, req.kind !== 'action' && same(req as Question) === key);
      } else if (r.event_type === 'return_withdrawn') {
        pending.delete(r.ticket_id);
      } else {
        const by = JSON.parse(r.actor) as Actor;
        prior = pending.get(r.ticket_id) && by.kind === 'human'
          ? { ticket: r.ticket_id, answer: JSON.parse(r.payload) as Answer, at: r.ts, by: by.name }
          : null;
        pending.delete(r.ticket_id);
      }
    }
    return prior;
  }

  agentChain(ticketId: string): string[] {
    const rows = this.db.prepare('SELECT actor FROM events WHERE ticket_id = ? ORDER BY seq').all(ticketId) as { actor: string }[];
    const chain: string[] = [];
    for (const r of rows) {
      const a = JSON.parse(r.actor) as Actor;
      const label = a.model ? `${a.name} (${a.model}${a.version ? ` v${a.version}` : ''})` : a.name;
      if (chain[chain.length - 1] !== label) chain.push(label);
    }
    return chain;
  }

  /** Every actor name this store has ever recorded, mapped to the kind their
   *  most recent event declared. Store-wide and read once per page render.
   *
   *  The view needs a kind to draw an actor: an agent and a human wear
   *  different frames. Tickets carry only an assignee *name*, so
   *  without this the view would have to guess a kind from the name, which is
   *  exactly the assertion the design system forbids — the first agent to run
   *  under a human's name, or an agent who gained an orchestrator
   *  harness, would be drawn wrong and nothing would say so. Here the kind is
   *  read from the record that stated it.
   *
   *  Most recent wins because a name's kind can legitimately change; the old
   *  events are still true of when they were written, and the current answer
   *  is the one a dashboard is asking for. */
  actorKinds(): Map<string, ActorKind> {
    const rows = this.db
      .prepare(
        `SELECT json_extract(actor, '$.name') AS name, json_extract(actor, '$.kind') AS kind
           FROM events WHERE seq IN (SELECT MAX(seq) FROM events GROUP BY json_extract(actor, '$.name'))`,
      )
      .all() as { name: string | null; kind: string | null }[];
    const kinds = new Map<string, ActorKind>();
    for (const r of rows) {
      if (!r.name || !r.kind) continue;
      if ((ACTOR_KINDS as readonly string[]).includes(r.kind)) kinds.set(r.name, r.kind as ActorKind);
    }
    return kinds;
  }

  /** Causes compose. Queue selection, direct claims and explanations share this
   * judgment; reservations and delivery scope remain the caller's context. */
  private startConditions(t: Ticket, blockers = this.blockersFor([t.id]).get(t.id) ?? [], at = now(), mode: 'queue' | 'direct' = 'queue'): { kind: string; [key: string]: unknown }[] {
    const conditions: { kind: string; [key: string]: unknown }[] = [];
    if (t.schedule) conditions.push({ kind: 'recurring_template', reason: 'Work its due instance; cancel to retire the template.' });
    if (mode === 'queue' && t.needs_human) conditions.push({ kind: 'human_sitting', reason: t.sitting, owner: 'human', sitting_with: t.sitting_with });
    if (t.question || t.action) conditions.push({ kind: t.action ? 'human_action' : 'human_decision', owner: 'human', reason: t.action?.action ?? t.question?.question });
    if (mode === 'queue' && t.not_before && t.not_before > at) conditions.push({ kind: 'not_before', resume_when: t.not_before });
    if (t.capacity_hold && !(t.capacity_hold.release && t.capacity_hold.release.until > at)) conditions.push({ ...t.capacity_hold, kind: t.capacity_hold.kind ?? 'unclassified_hold', owner: t.assignee });
    if (t.obstacle) conditions.push({ kind: 'obstacle', ...t.obstacle, owner: t.obstacle.owner ?? t.assignee });
    if (mode === 'queue' && blockers.length) conditions.push({ kind: 'dependencies', ticket_ids: blockers });
    return conditions;
  }

  /** Existing blocks reads keep their exact spelling and direction. */
  dependsOn(ticketId: string): string[] {
    return (this.db.prepare("SELECT to_id FROM deps WHERE from_id = ? AND type = 'blocks' ORDER BY to_id").all(ticketId) as { to_id: string }[]).map(d => d.to_id);
  }

  /** Bounded, read-only graph. An omitted branch is a next read, never proof
   * that no obstacle exists. Shared prerequisites are emitted once. */
  explainReadiness(ticketId: string, actor: Actor | null, scope: Pick<ListFilter, 'workstream' | 'lane' | 'project' | 'ids' | 'exclude_ids'> = {}, limit = 20, prerequisiteCursor = 0) {
    if (!Number.isSafeInteger(prerequisiteCursor) || prerequisiteCursor < 0) throw new HelmoError('prerequisite_cursor must be a non-negative exact integer.');
    if (!Number.isInteger(limit) || limit < 1 || limit > 40) throw new HelmoError('Readiness limit must be 1–40 tickets.');
    return this.db.transaction(() => {
      this.getTicket(ticketId);
      const at = now();
      const projects = this.deliveryProjectsFor(actor);
      const context = { caller: actor?.name ?? null, ...scope, projects: projects ?? null, meaning: 'queue candidate; explicit direct claims retain legacy date, sitting and dependency exceptions; workflow-bound work still requires atomic admission; unspecified routing filters and worker capacity are unknown' };
      if (Buffer.byteLength(JSON.stringify(context)) > 4000) throw new HelmoError('Routing context exceeds the 4000-byte explanation bound; ask with a smaller route.');
      type Node = { id: string; status?: string; owner?: string | null; prerequisites?: string[]; prerequisites_complete?: boolean; prerequisite_cursor?: number; next_prerequisite_cursor?: number | null; conditions?: { kind: string; [key: string]: unknown }[]; queue_ready?: boolean; information?: string };
      const nodes: Node[] = [];
      const pending = [ticketId];
      const seen = new Set<string>();
      let edgeBudget = 100;
      let complete = true;
      const frontier: string[] = [];
      while (pending.length && nodes.length < limit) {
        const id = pending.shift()!;
        if (seen.has(id)) continue;
        let t: Ticket;
        try { t = this.getTicket(id); } catch (e) {
          if (!(e instanceof HelmoError)) throw e;
          nodes.push({ id, information: 'missing ticket; cannot establish readiness' });
          seen.add(id); frontier.push(id); continue;
        }
        const deps = this.db.prepare("SELECT d.to_id, t.status FROM deps d LEFT JOIN tickets t ON t.id = d.to_id WHERE d.from_id = ? AND d.type = 'blocks' ORDER BY d.to_id LIMIT ? OFFSET ?").all(id, edgeBudget + 1, id === ticketId ? prerequisiteCursor : 0) as { to_id: string; status: string | null }[];
        const depsComplete = deps.length <= edgeBudget;
        const shown = deps.slice(0, edgeBudget);
        const unmet = shown.filter(d => !d.status || !['done', 'cancelled'].includes(d.status)).map(d => d.to_id);
        const conditions = this.startConditions(t, unmet, at);
        if (!depsComplete || (id === ticketId && prerequisiteCursor > 0)) conditions.push({ kind: 'unknown_dependencies', reason: 'Only a prerequisite page is shown. Follow next_prerequisite_cursor for later edges; earlier pages remain part of the readiness judgment.' });
        const ready = this.selectTickets({ ...scope, projects, ready: true, caller: actor?.name, meeting_seat: revLoopIteration(actor) ? actor?.name : undefined, ids: scope.ids ? scope.ids.filter(x => x === id) : [id], limit: 1 }, at).length > 0;
        if (t.status === 'open') {
          if (t.assignee && t.assignee !== actor?.name) conditions.push({ kind: 'reservation', owner: t.assignee });
          if (actor && this.selfFiledUntouched(id, actor.name)) conditions.push({ kind: 'self_triage', reason: 'Needs another actor’s judgment.' });
          if (projects && (!t.project || !projects.includes(t.project)) && !(actor && this.isLaneGapFor(id, actor.name))) conditions.push({ kind: 'delivery_scope', project: t.project, resume_when: 'Project enters the caller’s delivery scope.' });
          const mark = actor && revLoopIteration(actor) && this.openMeetings(actor.name, at).find((m) => meetingMatches(m, t));
          if (mark) conditions.push({ kind: 'meeting_scope', owner: mark.seat, resume_when: 'Meeting closes or expires at ' + mark.expires_at });
          if (!ready && !conditions.length) conditions.push({ kind: 'routing_scope', reason: 'Excluded by the explicit query context.', context });
        }
        const node: Node = { id, status: t.status, owner: t.assignee, prerequisites: shown.map(d => d.to_id), prerequisites_complete: depsComplete && !(id === ticketId && prerequisiteCursor > 0), prerequisite_cursor: id === ticketId ? prerequisiteCursor : 0, next_prerequisite_cursor: depsComplete ? null : (id === ticketId ? prerequisiteCursor : 0) + shown.length, conditions, queue_ready: ready };
        // Bound serialized bytes as well as nodes/edges. Long legacy hold text
        // is left on its original ticket; never silently summarized as fact.
        if (Buffer.byteLength(JSON.stringify([...nodes, node])) > 12000) {
          if (!nodes.length) nodes.push({ id, information: 'Conditions exceed the explanation byte bound; read the ticket state for the recorded values.' });
          else pending.unshift(id);
          complete = false; break;
        }
        seen.add(id); nodes.push(node); edgeBudget -= shown.length;
        if (!depsComplete) complete = false;
        if (!['done', 'cancelled'].includes(t.status)) {
          if (t.status !== 'open' || !unmet.length || conditions.some(c => !['dependencies', 'reservation', 'self_triage', 'delivery_scope', 'routing_scope'].includes(c.kind))) frontier.push(id);
          for (const dep of unmet) if (!seen.has(dep) && !pending.includes(dep)) pending.push(dep);
        }
      }
      if (pending.length) complete = false;
      const cycles: string[][] = [];
      let cyclesTruncated = false;
      const byId = new Map(nodes.map(n => [n.id, n]));
      const visited = new Set<string>();
      const visit = (id: string, path: string[]) => {
        const repeated = path.indexOf(id);
        if (repeated >= 0) { if (cycles.length < 10) cycles.push([...path.slice(repeated), id]); else cyclesTruncated = true; return; }
        if (visited.has(id)) return;
        visited.add(id);
        const node = byId.get(id);
        if (node && !['done', 'cancelled'].includes(node.status ?? '')) for (const dep of node.prerequisites ?? []) visit(dep, [...path, id]);
      };
      visit(ticketId, []);
      return { ticket_id: ticketId, as_of: at, context, direct_claim: { semantics: 'Explicit claims may override legacy queue-only dates, sittings and dependencies. They still enforce obstacles, intentional holds, lifecycle, triage, reservation, execution ownership and delivery authority; queue_ready is not a direct-claim grant.' }, nodes, actionable_ends: frontier, cycles, cycles_truncated: cyclesTruncated, complete: complete && prerequisiteCursor === 0, earlier_prerequisites_omitted: prerequisiteCursor > 0, prerequisite_pages: nodes.filter(n => n.next_prerequisite_cursor != null).map(n => ({ ticket_id: n.id, prerequisite_cursor: n.next_prerequisite_cursor })), next_reads: pending.slice(0, 100), next: complete && prerequisiteCursor === 0 ? null : 'Earlier root prerequisites are omitted when prerequisite_cursor > 0. Call helmo_explain_readiness on a next_reads ticket or a prerequisite_pages entry (including its prerequisite_cursor). Missing or oversized information stays unknown.' };
    })();
  }

  isBlocked(id: string): boolean {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM deps d LEFT JOIN tickets t ON t.id = d.to_id
         WHERE d.from_id = ? AND d.type = 'blocks' AND (t.status IS NULL OR t.status NOT IN ('done','cancelled'))`,
      )
      .get(id) as { n: number };
    return row.n > 0;
  }

  /** The open blockers of each id, in ONE query rather than an `isBlocked` per
   *  row. List rows disclose blocking now, and the per-row form would
   *  have put a query per returned ticket on the call every loop is told to
   *  make first. The ready filter reads it too, so "open blocker" keeps one
   *  definition; ids are sorted so the same row reads the same way twice. */
  blockersFor(ids: string[]): Map<string, string[]> {
    if (!ids.length) return new Map();
    const rows = this.db
      .prepare(
        `SELECT d.from_id AS id, d.to_id AS blocker FROM deps d LEFT JOIN tickets t ON t.id = d.to_id
         WHERE d.from_id IN (${ids.map(() => '?').join(',')}) AND d.type = 'blocks'
           AND (t.status IS NULL OR t.status NOT IN ('done','cancelled'))
         ORDER BY d.to_id ASC`,
      )
      .all(...ids) as { id: string; blocker: string }[];
    const byId = new Map<string, string[]>();
    for (const r of rows) {
      const already = byId.get(r.id);
      if (already) already.push(r.blocker);
      else byId.set(r.id, [r.blocker]);
    }
    return byId;
  }

  /** Elapsed wall-clock hours from first claim to close, for every ticket
   *  closed since `since`. This is the only measured basis the runway forecast
   *  has for how long work takes.
   *
   *  A ticket nobody ever claimed has no start instant and is left out rather
   *  than measured from its creation: a record that sat in the backlog for a
   *  month would otherwise teach the estimator that the work itself took a
   *  month. The claim is read as the FIRST transition into in_progress, so a
   *  ticket handed back and re-claimed is measured across the whole episode the
   *  record actually describes. */
  recordedDurations(since: string): { id: string; type: string; hours: number }[] {
    return this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT t.id AS id, t.type AS type, t.closed_at AS closed
             FROM tickets t
            WHERE t.status = 'done' AND t.closed_at IS NOT NULL AND t.closed_at > ?
            ORDER BY t.closed_at ASC`,
        )
        .all(since) as { id: string; type: string; closed: string }[];
      const started = this.firstClaims(rows.map((r) => r.id));
      return rows.flatMap((r) => {
        const at = started.get(r.id);
        if (!at) return [];
        const hours = (Date.parse(r.closed) - Date.parse(at)) / 3_600_000;
        return Number.isFinite(hours) && hours > 0 ? [{ id: r.id, type: r.type, hours }] : [];
      });
    })();
  }

  /** First transition into in_progress per ticket, exact to the newest event
   *  seq, kept between reads by the process that asks.
   *
   *  Updated events can carry large body diffs. Avoid rereading all prior
   *  events on every poll. The log is append-only and sequence follows commit
   *  order, so MIN over the events already read, merged with MIN over the
   *  events after them, is the MIN a full read returns — a fresh Store is that
   *  full read. A newest seq that went backwards means the store was swapped
   *  underneath this process, and the cache is dropped rather than trusted.
   *  Runs inside the caller's read transaction, so the high-water mark and
   *  every read under it see one snapshot. */
  private claimStarts = { seq: 0, started: new Map<string, string | null>() };

  private firstClaims(ids: string[]): Map<string, string | null> {
    const cache = this.claimStarts;
    const high = (this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events').get() as { seq: number }).seq;
    if (high < cache.seq) cache.started.clear();
    else if (high > cache.seq && cache.started.size) {
      const later = this.db
        .prepare(
          `SELECT ticket_id AS id, MIN(ts) AS ts FROM events
            WHERE seq > ? AND seq <= ? AND json_extract(payload, '$.diffs.status.to') = 'in_progress'
            GROUP BY ticket_id`,
        )
        .all(cache.seq, high) as { id: string; ts: string }[];
      for (const r of later) {
        if (!cache.started.has(r.id)) continue;
        const known = cache.started.get(r.id);
        if (!known || r.ts < known) cache.started.set(r.id, r.ts);
      }
    }
    const first = this.db.prepare(
      `SELECT MIN(ts) AS ts FROM events
        WHERE ticket_id = ? AND seq <= ? AND json_extract(payload, '$.diffs.status.to') = 'in_progress'`,
    );
    for (const id of ids) {
      if (!cache.started.has(id)) cache.started.set(id, (first.get(id, high) as { ts: string | null }).ts);
    }
    cache.seq = high;
    return cache.started;
  }


  /** Everything the activity reading counts, inside one window, each item
   *  carrying the instant the store stamped on it.
   *
   *  Three sources, audited before anything was drawn, because each one is a
   *  different kind of record and only one of them is an event at all:
   *
   *  - **Tokens come off EVERY event type that can carry a figure.** An agent's
   *    own report rides on the `updated` event it wrote; a harness's metered
   *    figure arrives later as a `spend` event. Reading only `spend` would show
   *    a fraction of the week, and reading only `updated` would miss every
   *    metered session. Deltas may be negative on purpose — a harness that
   *    meters a session nets out the agent's own guess — so this returns
   *    the deltas and lets the reading net them in the bucket where each was
   *    REPORTED. No delta is ever moved to the bucket of the work it describes:
   *    nothing in the record says when that work ran.
   *  - **Completions are read off the ticket, not the event log**, exactly as
   *    `recentResults` reads them, so the chart and the results card cannot
   *    disagree about what the past day held. One entry per ticket at its
   *    current `closed_at`: a cancellation is not a completion, a reopened
   *    ticket is absent until it closes again, and a ticket closed twice is
   *    counted once, at the close that still stands.
   *  - **Requests for the operator are four issuance paths, not one.** A
   *    decision and an action are both `returned` events, distinguished by the
   *    stored request's `kind`. A sitting is marked by `needs_human`, which
   *    arrives either as a `created` payload or an `updated` diff — and ALSO
   *    straight off a `release_handoff_recorded` event, which sets the marker
   *    in the same transaction without writing a diff for it. Counting three
   *    of the four would have quietly undercounted every release sitting.
   *
   *  `from`/`to` are the true window; the SQL bound is deliberately a day
   *  wider at each end. These are text columns, an imported record can spell
   *  an instant with any UTC offset, and the largest offset in use is ±14h — so
   *  a lexicographic bound ON the window can drop a row that is inside it. The
   *  margin covers every spelling and the instant comparison below decides. */
  activityEvents(from: string, to: string): ActivityEvents {
    const fromMs = Date.parse(from);
    const toMs = Date.parse(to);
    if (Number.isNaN(fromMs) || Number.isNaN(toMs)) {
      throw new HelmoError(`activityEvents needs two instants; got "${from}" and "${to}".`);
    }
    const margin = 86_400_000;
    const low = new Date(fromMs - margin).toISOString();
    const high = new Date(toMs + margin).toISOString();
    // Inclusive at the bottom, closed at the top. `from` is a BUCKET BOUNDARY,
    // not a rolling offset, and a bucket owns the instant it opens — excluding
    // it here would drop an event the reading would have placed in the oldest
    // bucket. (`recentResults` is half-open at the bottom for the opposite
    // reason: its bottom is exactly 24 hours ago, already read.)
    const inside = (iso: string | null): number | null => {
      if (!iso) return null;
      const ms = Date.parse(iso);
      return Number.isNaN(ms) || ms < fromMs || ms > toMs ? null : ms;
    };

    const tokenRows = this.db
      .prepare(
        `SELECT ts, json_extract(payload, '$.tokens') AS tokens FROM events
          WHERE ts >= ? AND ts <= ? AND json_extract(payload, '$.tokens') IS NOT NULL`,
      )
      .all(low, high) as { ts: string; tokens: unknown }[];
    const tokens = tokenRows.flatMap((r) =>
      inside(r.ts) !== null && typeof r.tokens === 'number' && Number.isFinite(r.tokens) && r.tokens !== 0
        ? [{ at: r.ts, tokens: r.tokens }]
        : [],
    );

    const completionRows = this.db
      .prepare(
        `SELECT id, closed_at FROM tickets
          WHERE status = 'done' AND closed_at IS NOT NULL AND closed_at >= ? AND closed_at <= ?`,
      )
      .all(low, high) as { id: string; closed_at: string }[];
    const completions = completionRows.flatMap((r) =>
      inside(r.closed_at) !== null ? [{ at: r.closed_at, id: r.id }] : [],
    );

    const requestRows = this.db
      .prepare(
        `SELECT ts, ticket_id, event_type, payload FROM events
          WHERE ts >= ? AND ts <= ? AND (
            event_type = 'returned'
            OR event_type = 'release_handoff_recorded'
            OR (event_type = 'created' AND json_extract(payload, '$.needs_human') IS NOT NULL)
            OR (event_type = 'updated' AND json_extract(payload, '$.diffs.needs_human.to') IS NOT NULL)
          )
          ORDER BY seq ASC`,
      )
      .all(low, high) as { ts: string; ticket_id: string; event_type: string; payload: string }[];
    const requests = requestRows.flatMap((r): ActivityEvents['requests'] => {
      if (inside(r.ts) === null) return [];
      if (r.event_type === 'release_handoff_recorded') return [{ at: r.ts, id: r.ticket_id, kind: 'sitting' }];
      const payload = JSON.parse(r.payload) as Record<string, unknown>;
      // An event carrying no kind reads as a decision, which is `HumanRequest`'s
      // own migration rule in types.ts and not a guess made here.
      if (r.event_type === 'returned') return [{ at: r.ts, id: r.ticket_id, kind: payload['kind'] === 'action' ? 'action' : 'decision' }];
      // A marker being CLEARED is not a request being issued, and `false`/`0`
      // is how clearing is written.
      const marked = r.event_type === 'created'
        ? payload['needs_human']
        : (payload['diffs'] as Record<string, { to?: unknown }> | undefined)?.['needs_human']?.to;
      return marked ? [{ at: r.ts, id: r.ticket_id, kind: 'sitting' }] : [];
    });

    const earliest = this.db.prepare('SELECT MIN(ts) AS first FROM events').get() as { first: string | null };
    return { tokens, completions, requests, recording_began_at: earliest.first ?? null };
  }

  /** When each ticket's current runway exclusion cause began.
   *
   *  `runway`'s exclusions are computed from current state and answer "why can
   *  this not run now". The check-in reading asks about an interval, and a
   *  cause recorded one minute ago explains none of it — so the class it
   *  headlines may only speak for the interval once every contributing cause is
   *  known to predate the reader's check-in. That is this read's whole purpose:
   *  the exclusion is live, but its ONSET is retained, and the two are different
   *  questions with different answers.
   *
   *  Writes nothing. The event log already holds every one of these instants;
   *  nothing here is a new collector.
   *
   *  Three things it is deliberate about:
   *
   *  - **The ticket's materialized state decides whether a cause is on; the log
   *    only says when.** A run the walk below still thinks open is dropped
   *    unless the ticket itself carries the cause. The sitting marker needs
   *    this: `answered` lifts it through its own `clear_sitting` bit, writing no
   *    `needs_human` diff for the walk to see. For the other three causes every
   *    clearing path does write a diff, so there the check is belt-and-braces
   *    and no test can redden it — kept because the asymmetry is worth the three
   *    conditions. Missing a clearing path costs an onset: the cause reads
   *    undatable and the interval falls to `unknown`. Inventing one would let
   *    the reading explain an interval out of a cause already over.
   *  - **The run's start, not the last write.** A hold amended mid-run, or a
   *    gate moved, has been in force since the original; reading the amendment
   *    would understate the cause's reach and demote an interval the records can
   *    actually speak for.
   *  - **A field set at filing has no diff.** Use the
   *    `created` payload is the fallback. `capacity_hold` needs none: no create
   *    path accepts one.
   *
   *  `missing_human_input` is a disjunction, and it is tracked as exactly two
   *  runs rather than three. A returned question and a requested action are
   *  separate things on the dashboard but one condition here: `requestAction`
   *  leaves the ticket `awaiting_human` too, so neither the ticket state nor
   *  this cause can tell them apart, and a third run for `action` was dead code
   *  a mutation caught. The sitting marker IS separate, because it is cleared
   *  independently — it arrives as a `created` payload, an `updated` diff, or
   *  straight off `release_handoff_recorded` with no diff at all, the same four
   *  issuance paths `activityEvents` counts above and for the same reason.
   *
   *  Each run has been continuously true since it began, so the disjunction's
   *  onset is the EARLIEST of those still standing. */
  causeOnsets(ids: string[]): CauseOnset[] {
    if (!ids.length) return [];
    const placeholders = ids.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT seq, ts, ticket_id, event_type, payload FROM events
          WHERE ticket_id IN (${placeholders}) AND event_type IN
            ('created', 'updated', 'returned', 'answered', 'return_withdrawn', 'acted', 'release_handoff_recorded')
          ORDER BY seq ASC`,
      )
      .all(...ids) as { seq: number; ts: string; ticket_id: string; event_type: EventType; payload: string }[];

    /** Each tracked condition's run: the instant it last turned on, with the
     *  event that turned it on, or null while it is off. */
    type Run = { at: string; source: EventType } | null;
    const runs = new Map<string, { hold: Run; gate: Run; returned: Run; sitting: Run }>();
    for (const id of ids) runs.set(id, { hold: null, gate: null, returned: null, sitting: null });

    for (const row of rows) {
      const r = runs.get(row.ticket_id)!;
      const payload = JSON.parse(row.payload) as Record<string, unknown>;
      const diffs = payload['diffs'] as Record<string, { to?: unknown }> | undefined;
      const began: Run = { at: row.ts, source: row.event_type };
      // An ongoing run is left alone: a second write while the cause is already
      // on is an amendment, and the cause began at the start of the run.
      const turnOn = (cur: Run): Run => cur ?? began;
      switch (row.event_type) {
        case 'created':
          if (payload['not_before']) r.gate = began;
          if (payload['needs_human']) r.sitting = began;
          break;
        case 'updated': {
          if (diffs && 'capacity_hold' in diffs) r.hold = diffs['capacity_hold']!.to ? turnOn(r.hold) : null;
          if (diffs && 'not_before' in diffs) r.gate = diffs['not_before']!.to ? turnOn(r.gate) : null;
          // The marker's two values are a JSON boolean; `0`/false is how
          // clearing is written, and clearing is not a cause beginning.
          if (diffs && 'needs_human' in diffs) r.sitting = diffs['needs_human']!.to ? turnOn(r.sitting) : null;
          break;
        }
        // Both operator request paths write `returned` and neither writes a
        // status diff, so a read of diffs alone would see no onset for either.
        case 'returned':
          r.returned = turnOn(r.returned);
          break;
        case 'answered':
        case 'acted':
        case 'return_withdrawn':
          r.returned = null;
          break;
        case 'release_handoff_recorded':
          r.sitting = turnOn(r.sitting);
          break;
        default:
          break;
      }
    }

    const onsets: CauseOnset[] = [];
    for (const id of ids) {
      const r = runs.get(id)!;
      // The materialized ticket is the authority on which causes are in force.
      let t: Ticket;
      try { t = this.getTicket(id); } catch { continue; }
      if (t.capacity_hold && r.hold) onsets.push({ id, cause: 'hold', at: r.hold.at, source: r.hold.source });
      if (t.not_before && r.gate) onsets.push({ id, cause: 'date_gate', at: r.gate.at, source: r.gate.source });
      const human: Run[] = [
        t.status === 'awaiting_human' || t.action ? r.returned : null,
        t.needs_human ? r.sitting : null,
      ];
      const standing = human.filter((x): x is NonNullable<Run> => x !== null);
      if (standing.length) {
        const first = standing.reduce((a, b) => (a.at <= b.at ? a : b));
        onsets.push({ id, cause: 'missing_human_input', at: first.at, source: first.source });
      }
    }
    return onsets;
  }

  listTickets(filter: ListFilter): Ticket[] {
    // Lazy materialization: every ticket-list read catches up recurring
    // templates first, so due instances exist by the time the queue is answered.
    this.materializeDue();
    return filter.launchable ? this.db.transaction(() => this.selectTickets(filter))() : this.selectTickets(filter);
  }

  /** Side-effect-free counterpart for explanations over the same ready query. */
  private selectTickets(filter: ListFilter, at = now()): Ticket[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.status) { clauses.push('status = ?'); params.push(filter.status); }
    // Assignment is explicit routing: in a caller's ready queue, a
    // workstream filter scopes only the UNASSIGNED pool — a ticket assigned to
    // the caller is ready wherever it lives. ANDing the workstream over the
    // assignee clause left a ticket routed to a loop's agent from another
    // workstream invisible to the loop forever (wake fired, ready said 0).
    const routedReady = filter.ready && filter.caller && filter.workstream && !filter.all_assignees;
    if (filter.workstream && !routedReady) { clauses.push('workstream = ?'); params.push(filter.workstream); }
    if (filter.project) { clauses.push('project = ?'); params.push(filter.project); }
    if (filter.projects) {
      const inProjects = filter.projects.length ? `project IN (${filter.projects.map(() => '?').join(', ')})` : '0';
      params.push(...filter.projects);
      if (filter.ready && filter.caller) {
        // The originally assigned lead can handle the capacity signal even
        // with no active project. Ordinary delivery work stays project-bound.
        clauses.push(`(${inProjects} OR (project IS NULL AND assignee = ? AND EXISTS (
          SELECT 1 FROM events WHERE ticket_id = tickets.id AND ${LANE_GAP_RECEIPT}
            AND json_extract(payload, '$.assignee') = ?)))`);
        params.push(filter.caller, filter.caller);
      } else clauses.push(inProjects);
    }
    // Lane is ANDed over the routed-ready clause, never in place of
    // it: a lane ticket assigned to the caller in any workstream still
    // reaches the worker serving that lane.
    if (filter.lane === null) clauses.push('lane IS NULL');
    else if (filter.lane !== undefined) { clauses.push('lane = ?'); params.push(filter.lane); }
    if (filter.ids) { clauses.push(`id IN (${filter.ids.map(() => '?').join(', ')})`); params.push(...filter.ids); }
    if (filter.exclude_ids?.length) { clauses.push(`id NOT IN (${filter.exclude_ids.map(() => '?').join(', ')})`); params.push(...filter.exclude_ids); }
    if (filter.assignee) {
      clauses.push('assignee = ?');
      params.push(filter.assignee);
      // A template's assignee routes the instances it spawns; it is not a
      // reservation of the standing template itself. The loop's first queue
      // read is an assignee query, so returning templates here offers work that
      // the claim path correctly refuses.
      clauses.push('schedule IS NULL');
    }
    if (filter.type) { clauses.push('type = ?'); params.push(filter.type); }
    if (filter.priority_max !== undefined) { clauses.push('priority <= ?'); params.push(filter.priority_max); }
    if (filter.ready) {
      clauses.push("status = 'open'");
      clauses.push('schedule IS NULL'); // templates are standing work, never claimable
      clauses.push(`NOT ${HUMAN_WITHHOLD}`);
      // Offer date-gated work only once it can start.
      clauses.push(EXECUTABLE_DATE);
      params.push(at);
      clauses.push(EXECUTABLE_HOLD);
      params.push(at);
      if (filter.all_assignees) clauses.push('assignee IS NOT NULL');
      else if (routedReady) {
        clauses.push('((workstream = ? AND assignee IS NULL) OR assignee = ?)');
        params.push(filter.workstream, filter.caller);
      } else if (filter.caller) { clauses.push('(assignee IS NULL OR assignee = ?)'); params.push(filter.caller); }
      else clauses.push('assignee IS NULL');
    }
    // Exclude marks before LIMIT so a full page of marked tickets cannot
    // starve unrelated work, even when the queue is read one ticket at a time.
    if (filter.meeting_seat && (filter.ready || filter.status === 'open' || filter.status === 'in_progress' || filter.assignee)) {
      const marks = this.openMeetings(filter.meeting_seat, at);
      const ids = marks.flatMap((mark) => mark.tickets ?? []);
      const projects = marks.flatMap((mark) => mark.projects ?? []);
      const topics = marks.flatMap((mark) => mark.topic ? ['topic:' + mark.topic] : []);
      if (ids.length) { clauses.push('id NOT IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(ids)); }
      if (projects.length) { clauses.push("COALESCE(project, '') NOT IN (SELECT value FROM json_each(?))"); params.push(JSON.stringify(projects)); }
      if (topics.length) {
        clauses.push('NOT EXISTS (SELECT 1 FROM json_each(tickets.labels) WHERE value IN (SELECT value FROM json_each(?)))');
        params.push(JSON.stringify(topics));
      }
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = filter.limit ?? 20;
    const offset = filter.cursor ?? 0;
    // Sort terminal statuses last so a first page cannot hide active work.
    const rows = this.db
      .prepare(
        `SELECT * FROM tickets ${where}
         ORDER BY (status IN ('done','cancelled')) ASC, priority ASC, created_at ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit + (filter.ready ? 50 : 0), offset) as Record<string, unknown>[];
    let tickets = rows.map(rowToTicket);
    if (filter.ready) {
      const blockers = this.blockersFor(tickets.map(t => t.id));
      tickets = tickets
        .filter((t) => !this.startConditions(t, blockers.get(t.id) ?? [], at).length)
        // Triage rule: work an agent filed for itself needs a second
        // pair of eyes before that same agent may draw it — otherwise the
        // queue is fed by its own consumer and never empties.
        .filter((t) => !(filter.caller && !filter.all_assignees && this.selfFiledUntouched(t.id, filter.caller)))
        .slice(0, limit);
    }
    if (filter.ready && filter.launchable && tickets[0] && !this.workflowLaunchable(tickets[0].workflow_attempt_id)) return [];
    return tickets;
  }

  /** True when `caller` created this ticket and nobody else has judged it.
   *  Human and orchestrator events count even when the orchestrator relaying
   *  the decision shares the filer's name. Scheduler-spawned instances are
   *  judged by their template: standing work an agent set up for itself is
   *  still self-filed. */
  private selfFiledUntouched(id: string, caller: string, seen: ReadonlySet<string> = new Set()): boolean {
    // The installation's named leader directs the backlog; its filings are
    // that direction, not a discovery awaiting a second pair of eyes.
    if (caller === this.leaderActor()) return false;
    // An installation that turned the rule off has no gate to hold.
    if (!this.selfTriage()) return false;
    const created = this.db
      .prepare(
        `SELECT json_extract(actor, '$.name') AS creator, json_extract(payload, '$.spawned_from') AS template
         FROM events WHERE ticket_id = ? AND event_type = 'created'`,
      )
      .get(id) as { creator: string | null; template: string | null } | undefined;
    if (!created) return false;
    // The scheduler is the store's clock and spend is the meter's bookkeeping —
    // Neither is judgment, so neither counts as a second reviewer.
    const others = this.db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE ticket_id = ? AND event_type != 'spend' AND json_extract(actor, '$.name') NOT IN (?, 'helmo-scheduler')")
      .get(id, caller) as { n: number };
    const directed = this.db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE ticket_id = ? AND event_type != 'spend' AND json_extract(actor, '$.name') != 'helmo-scheduler' AND json_extract(actor, '$.kind') IN ('human', 'orchestrator')")
      .get(id) as { n: number };
    if (others.n > 0 || directed.n > 0) return false;
    if (created.template) return this.selfFiledUntouched(created.template, caller, seen);
    if (created.creator !== caller) return false;
    // Work filed behind a prerequisite is a planned next step, not
    // untouched backlog. Release it when the prerequisite clears.
    if (this.filedBehindClearedBlocker(id, caller, seen)) return false;
    return true;
  }

  /** True when this ticket was filed as work waiting on something else, and
   *  everything it waited for has since closed.
   *
   *  Three conditions keep this from becoming a way around the rule. The blocks
   *  edge must carry `at_filing`, the marker `createTicket` puts on the edges
   *  a filing declares; without it, standing backlog could be linked to any
   *  open ticket after the fact and released when that ticket closed. The
   *  blocker must still have been open when the ticket was filed, which is
   *  what makes the filing a wait rather than a note about finished work —
   *  compared on `seq`, the store's monotonic clock, because same-millisecond
   *  writes make a `ts` comparison lie, the reason `phantom_block` uses seq
   *  too and the reason the marker is not a ts comparison.
   *
   *  And the blocker must not be the filer's own untouched filing either. The
   *  release inherits the blocker's independent touch. The filer can still
   *  close their own prerequisite. Recursion preserves this rule across
   *  longer chains and distinguishes cycles from shared dependencies. */
  private filedBehindClearedBlocker(id: string, filer: string, seen: ReadonlySet<string> = new Set()): boolean {
    if (this.isBlocked(id) || seen.has(id)) return false;
    const rows = this.db
      .prepare(
        `SELECT (SELECT MIN(e.seq) FROM events e
                  WHERE e.ticket_id = ? AND e.event_type = 'linked'
                    AND json_extract(e.payload, '$.to') = d.to_id AND json_extract(e.payload, '$.type') = 'blocks'
                    AND json_extract(e.payload, '$.at_filing') = 1) AS declared,
                (SELECT MAX(e2.seq) FROM events e2 WHERE e2.ticket_id = d.to_id
                  AND ((e2.event_type = 'updated' AND json_extract(e2.payload, '$.diffs.status.to') IN ('done','cancelled'))
                    OR (e2.event_type = 'answered' AND json_extract(e2.payload, '$.resolution') IN ('done','cancelled')))) AS freed
                , d.to_id AS blocker
         FROM deps d JOIN tickets b ON b.id = d.to_id
         WHERE d.from_id = ? AND d.type = 'blocks' AND b.status IN ('done','cancelled')`,
      )
      .all(id, id) as { declared: number | null; freed: number | null; blocker: string }[];
    const path = new Set(seen).add(id);
    return rows.some(
      (r) =>
        r.declared !== null &&
        r.freed !== null &&
        r.declared < r.freed &&
        !this.selfFiledUntouched(r.blocker, filer, path),
    );
  }

  /** The agent whose filing judgment governs this ticket. Scheduler instances
   *  inherit the author of their standing template. */
  private filingCreator(id: string): string | null {
    const created = this.db
      .prepare(
        `SELECT json_extract(actor, '$.name') AS creator, json_extract(payload, '$.spawned_from') AS template
         FROM events WHERE ticket_id = ? AND event_type = 'created'`,
      )
      .get(id) as { creator: string | null; template: string | null } | undefined;
    if (!created) return null;
    return created.template ? this.filingCreator(created.template) : created.creator;
  }

  /** Agent-written answers recorded on this ticket after `since` — what tells
   *  a relay disposition that has been outlived from one that still stands. */
  private relayedAnswersSince(id: string, since: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM events
         WHERE ticket_id = ? AND event_type = 'answered' AND json_extract(actor, '$.kind') = 'agent' AND ts > ?`,
      )
      .get(id, since) as { n: number };
    return row.n;
  }

  /** Who last rewrote this ticket's body before event `beforeSeq` — the body a
   *  question returned at that seq was standing on. All three body modes land
   *  in the same `diffs.body`, so this sees an append and a patch as well as a
   *  whole-field replace. Null when nothing had edited it, or when there is no
   *  event to stand before. */
  private lastBodyAuthorBefore(id: string, beforeSeq: number | null): string | null {
    if (beforeSeq == null) return null;
    const row = this.db
      .prepare(
        `SELECT json_extract(actor, '$.name') AS who FROM events
         WHERE ticket_id = ? AND seq < ? AND event_type = 'updated'
           AND json_extract(payload, '$.diffs.body') IS NOT NULL
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(id, beforeSeq) as { who: string | null } | undefined;
    return row?.who ?? null;
  }

  /** The tickets the triage rule is withholding from `caller`'s ready queue —
   *  returned alongside the queue so the filer sees why, instead of wondering
   *  where their ticket went. */
  selfFiledPending(caller: string): string[] {
    // A gated ticket is reported under its gate instead, even when the filer
    // is also the caller: it already names the date that releases it, which is
    // the more useful of the two answers, and one id in two lists just makes
    // the reader check both for the same ticket.
    const rows = this.db
      .prepare(
        `SELECT id FROM tickets WHERE status = 'open' AND schedule IS NULL AND NOT ${HUMAN_WITHHOLD}
           AND ${EXECUTABLE_DATE} AND ${EXECUTABLE_HOLD} AND (assignee IS NULL OR assignee = ?)
         ORDER BY priority ASC, created_at ASC`,
      )
      .all(now(), now(), caller) as { id: string }[];
    return rows.map((r) => r.id).filter((id) => !this.isBlocked(id) && this.selfFiledUntouched(id, caller));
  }

  /** The tickets a date gate is withholding from `caller`'s ready queue, each
   *  with the instant that releases it — returned alongside the queue so a
   *  reader learns "come back on the 10th" from one line rather than paying a
   *  ticket read to find it shouted in a body. Withheld, not hidden. */
  gatedPending(caller: string): { id: string; not_before: string }[] {
    const rows = this.db
      .prepare(
        `SELECT id, not_before FROM tickets
         WHERE status = 'open' AND schedule IS NULL AND NOT ${HUMAN_WITHHOLD} AND not_before > ?
           AND (assignee IS NULL OR assignee = ?)
         ORDER BY not_before ASC, priority ASC`,
      )
      .all(now(), caller) as { id: string; not_before: string }[];
    return rows.filter((r) => !this.isBlocked(r.id));
  }

  /** Deliberate spending holds stay disclosed beside a ready query, but never
   *  enter its executable set. This is independent of ticket priority. */
  capacityHeldPending(caller: string): { id: string; capacity_hold: CapacityHold }[] {
    const rows = this.db
      .prepare(
        `SELECT id, capacity_hold FROM tickets
         WHERE status = 'open' AND schedule IS NULL AND NOT ${HUMAN_WITHHOLD} AND capacity_hold IS NOT NULL
           AND (json_extract(capacity_hold, '$.release.until') IS NULL OR json_extract(capacity_hold, '$.release.until') <= ?)
           AND (assignee IS NULL OR assignee = ?)
         ORDER BY priority ASC, created_at ASC`,
      )
      .all(now(), caller) as { id: string; capacity_hold: string }[];
    return rows.map((r) => ({ id: r.id, capacity_hold: JSON.parse(r.capacity_hold) as CapacityHold }));
  }

  /** Open tickets reserved for a sitting with the operator. */
  withHumanPending(caller: string): string[] {
    const rows = this.db.prepare(
      `SELECT id FROM tickets
       WHERE status = 'open' AND schedule IS NULL AND ${HUMAN_WITHHOLD}
         AND ${EXECUTABLE_HOLD}
         AND (assignee IS NULL OR assignee = ?)
       ORDER BY priority ASC, created_at ASC`,
    ).all(now(), caller) as { id: string }[];
    return rows.map((r) => r.id).filter((id) => !this.isBlocked(id));
  }

  /** Record hygiene that needs no judgment and no tokens: deterministic
   *  queries over the store, surfaced in the view and `helmo-cli hygiene`.
   *  Pure read — never mutates. `nowTs` is injectable for tests. */
  hygiene(nowTs: Date = new Date()): HygieneFinding[] {
    const findings: HygieneFinding[] = [];
    // The newest agent-written answer per ticket, kept for the dispose filter
    // at the foot of this method: a relay disposition stands for what it saw.
    const relayedAt = new Map<string, string>();
    const hoursAgo = (h: number) => new Date(nowTs.getTime() - h * 3_600_000).toISOString();
    const age = (iso: string) => Math.floor((nowTs.getTime() - new Date(iso).getTime()) / 3_600_000);

    // Stale claims: in_progress with no events for >24h — the takeover threshold agents already use.
    for (const r of this.db
      .prepare(
        `SELECT t.id, t.assignee, MAX(e.ts) AS last FROM tickets t JOIN events e ON e.ticket_id = t.id
         WHERE t.status = 'in_progress' GROUP BY t.id HAVING last < ?`,
      )
      .all(hoursAgo(STALE_CLAIM_HOURS)) as { id: string; assignee: string | null; last: string }[]) {
      findings.push({ check: 'stale_claim', ticket_id: r.id, detail: `held by ${r.assignee ?? '?'}, silent for ${age(r.last)}h` });
    }

    // Orphan rows: a ticket with no events at all. THE INVARIANT of this store
    // is that tickets are a materialized view of events, so such a row was not
    // written by Helmo — it went straight into the table. It is reported rather
    // than repaired: what to do with someone else's write is a human's call,
    // and the event log has nothing to reconstruct it from.
    // Test for a missing creation event, not for an empty log. Subsequent
    // edits can add events to a row that was never created through Helmo.
    for (const r of this.db
      .prepare(`SELECT id FROM tickets t WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.ticket_id = t.id AND e.event_type = 'created')`)
      .all() as { id: string }[]) {
      findings.push({
        check: 'orphan_ticket',
        ticket_id: r.id,
        detail: 'row has no created event — Helmo did not mint this ticket; something wrote to the table directly',
      });
    }

    // Self-filed work withheld from its filer needs another actor's judgment,
    // but a reservation to that same filer hides it from every other ready
    // queue. Keep this store-wide so cultivation can supply the second eyes.
    for (const r of this.db
      .prepare(
        `SELECT id, assignee, created_at FROM tickets
         WHERE status = 'open' AND schedule IS NULL AND NOT ${HUMAN_WITHHOLD}
           AND ${EXECUTABLE_DATE}
           AND ${EXECUTABLE_HOLD}
         ORDER BY priority ASC, created_at ASC`,
      )
      .all(nowTs.toISOString(), nowTs.toISOString()) as { id: string; assignee: string | null; created_at: string }[]) {
      if (this.isBlocked(r.id)) continue;
      const creator = this.filingCreator(r.id);
      if (!creator || !this.selfFiledUntouched(r.id, creator)) continue;
      // A reservation to somebody else is already its second-eyes route: that
      // assignee can draw the ticket normally. This finding exists for work
      // hidden from the same filer it is routed back to, not every untouched
      // self-filed ticket in the store.
      if (r.assignee !== creator) continue;
      findings.push({
        check: 'awaiting_second_eyes',
        ticket_id: r.id,
        detail: `filed by ${creator}, reserved to ${r.assignee ?? 'the unassigned pool'}; untouched by anyone else since ${r.created_at}`,
      });
    }

    // Report standing exemptions with the actor that set them. These
    // installation settings clear at the source, not by disposition.
    const setBy = (which: 'leader' | 'self_triage'): string => {
      const p = this.settingProvenance(which);
      return p ? `set by ${p.actor.name}, writing as ${p.writing_as}, at ${p.at}`
        : 'set before Helmo recorded these changes, by an actor the record cannot name';
    };

    if (!this.selfTriage()) {
      findings.push({
        check: 'self_triage_off',
        detail: `the self-triage rule is off installation-wide (${setBy('self_triage')}) — every filer can claim its own findings, so no second seat judges one before it is worked. 'helmo-cli self-triage --on' restores it`,
      });
    }
    const namedLeader = this.leaderActor();
    if (namedLeader) {
      findings.push({
        check: 'leader_named',
        detail: `${namedLeader} is this installation's leader (${setBy('leader')}) — its own filings skip the self-triage rule, and it is the one agent that can turn that rule off for every filer. 'helmo-cli leader --off' clears it`,
      });
    }

    // Done without evidence: a claim, not a record (first-class here; the view
    // already badges it per-row). A question ticket the human closed via
    // helmo_answer_ticket is exempt — its closure IS on the record, as the
    // answer; only 'done' resolutions matter since cancelled tickets
    // are never flagged here.
    for (const r of this.db
      .prepare(
        `SELECT id FROM tickets t WHERE status = 'done' AND evidence = '[]'
         AND NOT EXISTS (SELECT 1 FROM events e WHERE e.ticket_id = t.id AND e.event_type = 'answered'
                         AND json_extract(e.payload, '$.resolution') = 'done')`,
      )
      .all() as { id: string }[]) {
      findings.push({ check: 'done_without_evidence', ticket_id: r.id, detail: 'closed with no evidence link' });
    }

    // Phantom blocks: every blocks-target closed, yet the waiting ticket has not
    // stirred since. Compared on seq, the store's monotonic clock — wall-clock
    // ties (same-millisecond writes) would make ts comparison lie.
    for (const r of this.db
      .prepare(
        `SELECT t.id, MAX(b.closed_at) AS freed, GROUP_CONCAT(b.id) AS targets,
                (SELECT MAX(seq) FROM events WHERE ticket_id = t.id) AS lastseq,
                (SELECT MAX(e.seq) FROM deps d2 JOIN events e ON e.ticket_id = d2.to_id
                 WHERE d2.from_id = t.id AND d2.type = 'blocks'
                   AND ((e.event_type = 'updated' AND json_extract(e.payload, '$.diffs.status.to') IN ('done','cancelled'))
                     OR (e.event_type = 'answered' AND json_extract(e.payload, '$.resolution') IN ('done','cancelled')))) AS freedseq
         FROM tickets t JOIN deps d ON d.from_id = t.id AND d.type = 'blocks' JOIN tickets b ON b.id = d.to_id
         WHERE t.status = 'open'
         GROUP BY t.id
         HAVING SUM(CASE WHEN b.status IN ('done','cancelled') THEN 0 ELSE 1 END) = 0 AND lastseq < freedseq`,
      )
      .all() as { id: string; freed: string; targets: string }[]) {
      findings.push({ check: 'phantom_block', ticket_id: r.id, detail: `unblocked ${age(r.freed)}h ago (${r.targets} closed) but untouched since` });
    }

    // Aging questions — and aging actions, which wait in the same queue and
    // are reported as what they are rather than as questions.
    for (const r of this.db
      .prepare("SELECT id, updated_at, question FROM tickets WHERE status = 'awaiting_human' AND updated_at < ?")
      .all(hoursAgo(AGING_QUESTION_HOURS)) as { id: string; updated_at: string; question: string | null }[]) {
      const kind = r.question && (JSON.parse(r.question) as HumanRequest).kind === 'action' ? 'action' : 'question';
      findings.push({ check: 'aging_question', ticket_id: r.id, detail: `${kind} waiting ${Math.floor(age(r.updated_at) / 24)}d` });
    }

    // Answers an agent wrote rather than the human. A relay from an attended
    // session is legitimate and ordinary — his words reaching the record
    // through whoever was sitting with him — but it carries his weight to
    // every later reader. Surface it without requiring an event-log search. Reported per ticket because that is how a disposition is keyed;
    // what it names is each relay on it.
    const relayClauses = new Map<string, string[]>();
    for (const r of this.db
      .prepare(
        `SELECT a.seq, a.ts, a.ticket_id,
                json_extract(a.actor, '$.name') AS answerer,
                json_extract(a.actor, '$.session') AS session,
                (SELECT json_extract(q.actor, '$.name') FROM events q
                  WHERE q.ticket_id = a.ticket_id AND q.event_type = 'returned' AND q.seq < a.seq
                  ORDER BY q.seq DESC LIMIT 1) AS returner,
                (SELECT q.seq FROM events q
                  WHERE q.ticket_id = a.ticket_id AND q.event_type = 'returned' AND q.seq < a.seq
                  ORDER BY q.seq DESC LIMIT 1) AS returned_seq
         FROM events a
         WHERE a.event_type = 'answered' AND json_extract(a.actor, '$.kind') = 'agent' AND a.ts >= ?
         ORDER BY a.seq`,
      )
      .all(hoursAgo(RELAYED_ANSWER_HOURS)) as {
      ts: string; ticket_id: string; answerer: string | null; session: string | null; returner: string | null; returned_seq: number | null;
    }[]) {
      const who = r.answerer ?? '?';
      // Whether the answerer shaped the ask it then answered. Filing the
      // ticket and writing the body the question stands on are the two ways,
      // and either turns carrying a decision into completing one's own loop.
      const shaped = this.filingCreator(r.ticket_id) === who
        ? `${who} created the ticket`
        : this.lastBodyAuthorBefore(r.ticket_id, r.returned_seq) === who
          ? `${who} wrote its last body edit before the return`
          : null;
      const clause = `${who} answered ${r.returner === who ? 'its own ask' : `the ask ${r.returner ?? 'nobody on record'} returned`} at ${r.ts}`
        // An attended session may carry a stamp. Unattended answers are
        // refused before they can appear in this readout.
        + (r.session ? ` from session ${r.session}` : ' from an attended session')
        + (shaped ? ` — ${shaped}` : '');
      if (!relayClauses.has(r.ticket_id)) relayClauses.set(r.ticket_id, []);
      relayClauses.get(r.ticket_id)!.push(clause);
      const seen = relayedAt.get(r.ticket_id);
      if (!seen || r.ts > seen) relayedAt.set(r.ticket_id, r.ts);
    }
    for (const [id, clauses] of relayClauses) {
      findings.push({
        check: 'agent_relayed_answer',
        ticket_id: id,
        detail: `${clauses.length === 1 ? 'an answer was' : `${clauses.length} answers were`} written by an agent, not the human: ${clauses.join('; ')}`,
      });
    }

    // Spend anomalies: cost far above the workstream norm.
    // Recurring templates accumulate the cost of every run forever, so they
    // are neither a comparable unit nor a useful peer for one-off tickets.
    const spent = this.db
      .prepare('SELECT id, workstream, cost_usd_total AS cost FROM tickets WHERE cost_usd_total > 0 AND schedule IS NULL')
      .all() as { id: string; workstream: string; cost: number }[];
    const byWs = new Map<string, { id: string; cost: number }[]>();
    const costs = new Map(spent.map((s) => [s.id, s.cost]));
    for (const s of spent) {
      if (!byWs.has(s.workstream)) byWs.set(s.workstream, []);
      byWs.get(s.workstream)!.push(s);
    }
    for (const [ws, rows] of byWs) {
      if (rows.length < 3) continue;
      const total = rows.reduce((a, r) => a + r.cost, 0);
      for (const r of rows) {
        // The norm excludes the candidate: with it included, an outlier drags
        // the mean up until nothing can ever exceed the threshold.
        const peerMean = (total - r.cost) / (rows.length - 1);
        if (r.cost > peerMean * SPEND_ANOMALY_FACTOR) {
          findings.push({ check: 'spend_anomaly', ticket_id: r.id, detail: `$${r.cost.toFixed(2)} vs $${peerMean.toFixed(2)} '${ws}' norm` });
        }
      }
    }

    // Budget pressure: a workstream past 80% of its disclosed budget.
    // Disclosure elsewhere is the plan; this is the operator-facing flag.
    for (const ws of this.listWorkstreamInfo()) {
      if (!ws.budget_usd || ws.spent_usd < ws.budget_usd * BUDGET_PRESSURE_RATIO) continue;
      const pct = Math.round((ws.spent_usd / ws.budget_usd) * 100);
      findings.push({
        check: 'budget_pressure',
        workstream: ws.name,
        detail: `$${ws.spent_usd.toFixed(2)} of $${ws.budget_usd.toFixed(2)} spent (${pct}%)${ws.spent_usd >= ws.budget_usd ? ' — budget exhausted' : ''}`,
      });
    }

    // Silent assignees: an open reservation whose assignee has written
    // nothing anywhere for 7d — or never at all (mistyped, renamed, retired) —
    // while the rest of the store was active. The activity guard keeps a
    // store-wide quiet week from lighting up every reservation; in_progress
    // holders are stale_claim's territory at 24h.
    for (const r of this.db
      .prepare(SILENT_ASSIGNEE_SQL)
      .all(hoursAgo(SILENT_ASSIGNEE_HOURS), hoursAgo(SILENT_ASSIGNEE_HOURS)) as { id: string; assignee: string; last: string | null }[]) {
      // A live blocker already explains why the reservation has not moved.
      // Once it closes, isBlocked() clears by itself and the untouched
      // reservation becomes visible here again.
      if (this.isBlocked(r.id)) continue;
      findings.push({
        check: 'silent_assignee',
        ticket_id: r.id,
        detail: r.last
          ? `reserved for "${r.assignee}", silent everywhere for ${Math.floor(age(r.last) / 24)}d`
          : `reserved for "${r.assignee}", who has never written an event — mistyped, renamed, or retired?`,
      });
    }

    // Unseated pools: open, unassigned, non-template work in a
    // workstream with no seat is ready to no loop — rev loops draw only from
    // their bound stream's pool and tickets in their name. One finding per
    // stream: the fix is a seat, not a disposition per ticket.
    // Exclude capacity- and date-gated work. It can be routed when runnable.
    for (const r of this.db
      .prepare(
        `SELECT t.workstream, COUNT(*) AS n FROM tickets t
         WHERE t.status = 'open' AND t.assignee IS NULL AND t.schedule IS NULL AND NOT ${HUMAN_WITHHOLD}
           AND ${EXECUTABLE_DATE}
           AND ${EXECUTABLE_HOLD}
           AND NOT EXISTS (SELECT 1 FROM workstreams w WHERE w.name = t.workstream AND w.seat IS NOT NULL)
         GROUP BY t.workstream`,
      )
      .all(nowTs.toISOString(), nowTs.toISOString()) as { workstream: string; n: number }[]) {
      findings.push({
        check: 'unseated_pool',
        workstream: r.workstream,
        detail: `${r.n} unassigned open ticket${r.n === 1 ? '' : 's'} in '${r.workstream}', which has no seat — a loop bound elsewhere never sees them; set a seat with workstream-set or reserve each by hand`,
      });
    }

    // Report runnable work with no project, objective, or accounting label.
    // Recurring instances inherit their purpose from the template.
    for (const r of this.db
      .prepare(
        `SELECT t.id, t.workstream, t.labels FROM tickets t
         WHERE t.status = 'open' AND t.schedule IS NULL AND NOT ${HUMAN_WITHHOLD}
           AND (t.project IS NULL OR trim(t.project) = '')
           AND ${EXECUTABLE_DATE}
           AND ${EXECUTABLE_HOLD}
           AND NOT EXISTS (SELECT 1 FROM events e WHERE e.ticket_id = t.id AND e.event_type = 'created'
                             AND json_extract(e.payload, '$.spawned_from') IS NOT NULL)
         ORDER BY priority ASC, created_at ASC`,
      )
      .all(nowTs.toISOString(), nowTs.toISOString()) as { id: string; workstream: string; labels: string }[]) {
      if (ACCOUNTED_WORKSTREAMS.has(r.workstream)) continue;
      const labels = (JSON.parse(r.labels) as string[]).map((l) => l.trim());
      if (labels.some((l) => /^obj:OBJ-\d+$/i.test(l))) continue;
      if (labels.some((l) => ACCOUNTING_LABELS.has(l.toLowerCase()))) continue;
      if (this.isBlocked(r.id)) continue;
      findings.push({
        check: 'unaccounted_work',
        ticket_id: r.id,
        detail: `'${r.workstream}' work filed by ${this.filingCreator(r.id) ?? '?'} with no project tag, no obj: label and no acct: label — nothing on it says what it is for`,
      });
    }

    // Priority inversions: a high-priority ready ticket sits while lower-priority work in the same workstream is in motion.
    for (const r of this.db
      .prepare(
        `SELECT o.id, o.priority, o.workstream FROM tickets o
         WHERE o.status = 'open' AND o.assignee IS NULL AND o.schedule IS NULL AND o.priority <= 1
           AND EXISTS (SELECT 1 FROM tickets w WHERE w.workstream = o.workstream AND w.status = 'in_progress' AND w.priority > o.priority)`,
      )
      .all() as { id: string; priority: number; workstream: string }[]) {
      if (this.isBlocked(r.id)) continue;
      findings.push({ check: 'priority_inversion', ticket_id: r.id, detail: `P${r.priority} ready while lower-priority '${r.workstream}' work is in motion` });
    }

    // Disposed findings: examined once, judgment recorded, never
    // re-reported. On a terminal ticket the disposition stands forever, since
    // nothing about the ticket can change again. A live ticket carries an
    // at_cost instead: the acknowledgement holds only while the spend
    // it answered for holds, and the finding returns once the ticket has cost
    // half as much again.
    const disposed = new Map(
      (
        this.db.prepare('SELECT check_name, ticket_id, at_cost, ts FROM hygiene_dispositions').all() as {
          check_name: string;
          ticket_id: string;
          at_cost: number | null;
          ts: string;
        }[]
      ).map((d) => [`${d.check_name}:${d.ticket_id}`, d]),
    );
    return findings.filter((f) => {
      if (!f.ticket_id) return true;
      const d = disposed.get(`${f.check}:${f.ticket_id}`);
      if (!d) return true;
      // A relay finding reports events, not a state the ticket can be worked
      // out of, so the judgment stands for the relays it could see and a
      // later one is news again.
      if (f.check === 'agent_relayed_answer') return (relayedAt.get(f.ticket_id) ?? '') > d.ts;
      if (d.at_cost == null) return false; // terminal-ticket disposition: stands
      return (costs.get(f.ticket_id) ?? 0) > d.at_cost * SPEND_ACK_REGROWTH;
    });
  }

  recordIssueObservation(actor: Actor, input: IssueObservationInput, observedAt = now()): string {
    validateActor(actor);
    const key = issueKey(input.check, input.subject_kind, input.subject_ref);
    this.append(observedAt, `issue:${key}`, 'issue_observed', actor, { key, ...input });
    return key;
  }

  recordIssueDisposition(actor: Actor, key: string, disposition: IssueDisposition, recordedAt = now()): void {
    validateActor(actor);
    const exists = this.db.prepare("SELECT 1 FROM events WHERE event_type = 'issue_observed' AND json_extract(payload, '$.key') = ? LIMIT 1").get(key);
    if (!exists) throw new HelmoError(`Issue ${key} has no observation.`);
    if (disposition.state === 'resolved' && !disposition.evidence.some((item) => item.state === 'known')) {
      throw new HelmoError('Resolving an issue requires at least one known evidence item.');
    }
    this.append(recordedAt, `issue:${key}`, 'issue_disposed', actor, { key, disposition });
  }

  issuesSnapshot(asOf = now()): IssuesSnapshot {
    const rows = this.db.prepare("SELECT seq, ts, event_type AS type, payload FROM events WHERE event_type IN ('issue_observed','issue_disposed') AND ts <= ? ORDER BY seq").all(asOf) as { seq: number; ts: string; type: IssueEvent['type']; payload: string }[];
    return replayIssues(rows.map((row) => ({ ...row, payload: JSON.parse(row.payload) })) as IssueEvent[], asOf);
  }

  recordIncidentEvent(actor: Actor, ticketId: string, patch: IncidentPatch, recordedAt = now()): IncidentRecord {
    validateActor(actor);
    const ticket = this.getTicket(ticketId);
    if (!ticket || ticket.type !== 'incident') throw new HelmoError(`Incident ${ticketId} must name a Work ticket with type incident.`);
    const current = this.incident(ticketId, recordedAt);
    if (!current && (!patch.stage || patch.stage.state !== 'known' || patch.stage.value !== 'investigating')) {
      throw new HelmoError('A new incident must begin at investigating.');
    }
    if (current?.stage.state === 'known' && patch.stage?.state === 'known') {
      const allowed = current.stage.value === patch.stage.value ||
        (current.stage.value === 'investigating' && patch.stage.value === 'mitigated') ||
        (current.stage.value === 'mitigated' && patch.stage.value === 'resolved');
      if (!allowed) throw new HelmoError(`Incident transition ${current.stage.value} → ${patch.stage.value} is not allowed.`);
    }
    // An opening patch that names only some fields leaves the rest ABSENT,
    // not unknown — and an absent field has no `.state` for the guards or the
    // renderer to read. Open onto a fully-unknown record instead, which is
    // also the honest reading: at identification nothing but the stage is
    // established yet.
    const candidate = { ...(current ?? blankIncident(ticketId)), ...patch } as IncidentRecord;
    try { assertIncident(candidate); } catch (error) { throw new HelmoError(error instanceof Error ? error.message : String(error)); }
    this.append(recordedAt, ticketId, 'incident_recorded', actor, { patch });
    return candidate;
  }

  /** A deliberately invoked validation result. This is not inferred from CI
   *  or arbitrary test output: callers name the covered suite and an evidence
   *  reference, so History can distinguish missing input from a measured zero. */
  recordTestResult(actor: Actor, input: TestResultInput, recordedAt = now()): TestResultInput & { seq: number; at: string; actor: string } {
    validateActor(actor);
    if (!input.suite.trim()) throw new HelmoError('suite is required.');
    if (!input.ref.trim()) throw new HelmoError('ref is required: link the recorded run or transcript.');
    if (!Number.isSafeInteger(input.total) || input.total < 0) throw new HelmoError('total must be a non-negative integer.');
    if (!Number.isSafeInteger(input.failed) || input.failed < 0 || input.failed > input.total) {
      throw new HelmoError('failed must be a non-negative integer no greater than total.');
    }
    const seq = this.append(recordedAt, `test:${input.suite}`, 'test_result_recorded', actor, { ...input });
    return { ...input, seq, at: recordedAt, actor: actor.name };
  }

  /** The bounded, explicit event sources History can truthfully measure. */
  historyInput(asOf = now()): HistoryInput {
    type Row = { seq: number; ts: string; ticket_id: string; event_type: EventType; actor: string; payload: string };
    const rows = this.db.prepare(`
      SELECT seq, ts, ticket_id, event_type, actor, payload
      FROM events
      WHERE ts <= ? AND event_type IN ('updated','spend','acceptance_verdict','test_result_recorded','incident_recorded')
      ORDER BY seq
    `).all(asOf) as Row[];
    const input: HistoryInput = { tokens: [], acceptance_failures: [], test_results: [], incidents: [], recording_began_at: {} };
    const incidentIds = new Set<string>();
    for (const row of rows) {
      const actor = (JSON.parse(row.actor) as Actor).name;
      const payload = JSON.parse(row.payload) as Record<string, unknown>;
      if (row.event_type === 'spend' || row.event_type === 'updated') {
        if (typeof payload['tokens'] === 'number') {
          input.recording_began_at.tokens ??= row.ts;
          input.tokens.push({ at: row.ts, actor, value: payload['tokens'], ref: `${row.ticket_id}#event-${row.seq}` });
        }
      } else if (row.event_type === 'acceptance_verdict') {
        input.recording_began_at.acceptance_failures ??= row.ts;
        if (payload['verdict'] === 'fail') input.acceptance_failures.push({ at: row.ts, actor, ref: row.ticket_id });
      } else if (row.event_type === 'test_result_recorded') {
        input.recording_began_at.test_results ??= row.ts;
        input.test_results.push({ at: row.ts, actor, failed: Number(payload['failed']), total: Number(payload['total']), ref: String(payload['ref']) });
      } else {
        input.recording_began_at.incidents ??= row.ts;
        if (!incidentIds.has(row.ticket_id)) {
          incidentIds.add(row.ticket_id);
          input.incidents.push({ at: row.ts, actor, ref: row.ticket_id });
        }
      }
    }
    return input;
  }

  private incidentEvents(asOf: string): IncidentEvent[] {
    const rows = this.db.prepare("SELECT seq, ts, ticket_id, payload FROM events WHERE event_type = 'incident_recorded' AND ts <= ? ORDER BY seq").all(asOf) as { seq: number; ts: string; ticket_id: string; payload: string }[];
    return rows.map((row) => ({ ...row, payload: JSON.parse(row.payload) })) as IncidentEvent[];
  }

  incidentsSnapshot(asOf = now()): { as_of: string; coverage: { state: 'available'; source: string }; records: IncidentRecord[] } {
    return { as_of: asOf, coverage: { state: 'available', source: 'work:event-log' }, records: replayIncidents(this.incidentEvents(asOf), asOf) };
  }

  /** What the operator has been told about every incident, derived from the
   *  same events the records are. No ticket is withheld from an agent
   *  queue to raise one of these: `needs_human` parks work, and an incident
   *  being worked on is exactly the work that must not be parked. A response is
   *  asked for separately, through the request path, only when one is needed. */
  incidentNotices(asOf = now()): IncidentNoticeBoard {
    return incidentNoticeBoard(this.incidentEvents(asOf), asOf);
  }

  incident(ticketId: string, asOf = now()): IncidentRecord | null {
    return this.incidentsSnapshot(asOf).records.find((row) => row.ticket_id === ticketId) ?? null;
  }

  /** Catch up recurring templates: spawn an instance for each template whose
   *  next occurrence has passed. Called from every ticket-list read —
   *  Helmo has no daemon, so the read path is the clock. Skip-if-in-motion: no
   *  new instance while a previous one is in_progress, awaiting_human, or
   *  carries a human answer. A plain open instance nobody has started is
   *  superseded — cancelled by the scheduler — when the next slot comes due;
   *  After downtime, only the latest missed slot spawns — a backlog of stale
   *  instances would be silt, not work. A template's own future `not_before`
   *  pauses it without retiring it: nothing spawns and nothing is
   *  superseded, and once the date passes or is cleared the coalesce above
   *  yields exactly one catch-up. An `obstacle` marks it degraded but keeps it
   *  spawning, so due work is not lost. Returns spawned ids. */
  materializeDue(nowTs: Date = new Date()): string[] {
    const templates = (
      this.db.prepare("SELECT * FROM tickets WHERE schedule IS NOT NULL AND status = 'open'").all() as Record<string, unknown>[]
    ).map(rowToTicket);
    const spawned: string[] = [];
    for (const t of templates) {
      if (t.not_before && t.not_before > nowTs.toISOString()) continue;
      // Blocking check and insert share one IMMEDIATE transaction: as two
      // separate transactions could spawn the same instance twice.
      const id = this.db.transaction((): string | null => {
        const live = this.db
          .prepare(
            `SELECT i.id, i.status,
                    EXISTS(SELECT 1 FROM events e WHERE e.ticket_id = i.id AND e.event_type = 'answered') AS answered
             FROM deps d JOIN tickets i ON i.id = d.from_id
             WHERE d.to_id = ? AND d.type = 'parent' AND i.status IN ('open','in_progress','awaiting_human')`,
          )
          .all(t.id) as { id: string; status: string; answered: number }[];
        if (live.some((i) => i.status !== 'open' || i.answered)) return null;
        const lastDue = (
          this.db
            .prepare(LAST_DUE_SQL)
            .get(t.id) as { due: string | null }
        ).due;
        const sched = parseSchedule(t.schedule!);
        let due = sched.next(new Date(lastDue ?? t.created_at));
        if (due > nowTs) return null;
        for (let n = sched.next(due); n <= nowTs; n = sched.next(due)) due = n; // latest missed slot only
        const dueIso = due.toISOString();
        for (const i of live) {
          this.updateTicket(SCHEDULER_ACTOR, {
            ticket_id: i.id,
            status: 'cancelled',
            note: `Superseded by the ${dueIso.slice(0, 16)}Z slot of ${t.id} — still unclaimed when the next occurrence came due.`,
          });
        }
        // An explicit template assignee is deliberate routing and wins over
        // the workstream's default seat, as it does for ordinary filings.
        // Unassigned templates take the workstream seat through createTicket.
        return this.createTicket(SCHEDULER_ACTOR, {
          title: `${t.title} — ${dueIso.slice(0, 16)}Z`,
          body: `${t.body}\n\n(Instance of recurring ${t.id}, due ${dueIso}; schedule '${t.schedule}'.)`,
          workstream: t.workstream,
          type: t.type,
          labels: t.labels,
          priority: t.priority,
          // The project is what the instance serves: without it a
          // recurring task under a Ship Next project could never be worked.
          project: t.project ?? undefined,
          assignee: t.assignee ?? undefined,
          // The lane is routing, like the assignee: an instance of a lane
          // template is that lane's work, not the general worker's.
          lane: t.lane ?? undefined,
          deps: [{ to: t.id, type: 'parent' }],
          spawned_from: t.id,
          due: dueIso,
        }).id;
      }).immediate();
      if (id) spawned.push(id);
    }
    return spawned;
  }

  /** Highest event sequence number — the wake cursor for harnesses. */
  maxSeq(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM events').get() as { s: number };
    return row.s;
  }

  /** Count of ready tickets in scope (open, unblocked, unassigned-or-reserved-
   *  for-caller). Reserved-for-caller crosses the workstream filter. */
  readyCount(workstream?: string, caller?: string): number {
    return this.listTickets({ ready: true, workstream, caller, limit: 1000 }).length;
  }

  /** The whole idle-poll answer, read as ONE snapshot.
   *
   *  Every field here feeds a single harness decision — wake or re-idle, and at
   *  what cursor — so they have to describe one instant. Read as separate
   *  statements they do not: each takes its own WAL snapshot, and a handoff
   *  committing between reads can be skipped if the new cursor advances
   *  past a handoff that the older ready reading did not see. The
   *  transaction holds one snapshot across all of them, and the ready set is
   *  read once and reused, so newly_ready can never name a ticket missing from
   *  ready_ids. */
  wakeCheck(seq: number, workstream?: string, assignee?: string, lane?: string | null, meetingSeat = assignee, initiativeReviewLead?: string): {
    initiative_review_ready?: boolean;
    max_seq: number;
    ready_count: number;
    ready_ids: string[];
    newly_ready_count: number;
    newly_ready_ids: string[];
    retryable_claims?: { ticket_id: string; session: string }[];
    roadmap_dispatch_to?: string[];
    meeting_ready?: boolean;
    held_count?: number;
    changed_since: boolean;
    delivery_scope?: DeliveryScope;
  } {
    return this.db.transaction(() => {
      if (meetingSeat) this.expireMeetings(meetingSeat, now());
      const maxSeq = this.maxSeq();
      // A lane narrows the wake to what that worker's launch-claim could take;
      // null is the general pool worker. Undefined is every caller that does
      // not claim by lane, which keeps the whole queue. Held work is already
      // this caller's, so the lane does not narrow it.
      // A seat's wake matches what it may launch on: out-of-scope work,
      // ready or held, must not buy a pass. Store-wide loops (no assignee)
      // still see it all.
      const scope = assignee ? this.deliveryScope() : null;
      const ready = this.listTickets({ ready: true, workstream, caller: assignee, meeting_seat: meetingSeat, lane, projects: scope?.projects, limit: 1000 });
      const held = assignee ? this.executableHeld(assignee).filter((t) => !scope || (t.project !== null && scope.projects.includes(t.project)) || this.isLaneGapFor(t.id, assignee)) : [];
      // Only executable ordinary claims with durable supervised ownership
      // qualify for a timer-based retry. A same-seat desk or sibling claim is
      // not authority for this worker, and workflow waits use their own gates.
      const ordinary = held.filter((t) => !t.workflow_attempt_id).map((t) => t.id);
      const retryableClaims = ordinary.length ? this.db.prepare(
        'SELECT ticket_id, session FROM execution_claims WHERE ticket_id IN (SELECT value FROM json_each(?))',
      ).all(JSON.stringify(ordinary)) as { ticket_id: string; session: string }[] : [];
      const offered = assignee ? [...ready, ...held] : ready;
      const releases = meetingSeat ? this.meetingReleases(meetingSeat, seq) : [];
      const meetingOffer = releases.length && meetingSeat && !assignee
        ? this.selectTickets({ ready: true, caller: meetingSeat, meeting_seat: meetingSeat, projects: this.deliveryScope()?.projects, limit: 1000 })
        : ready;
      const released = releases.length ? meetingOffer.filter((t) => releases.some((mark) => meetingMatches(mark, t))) : [];
      const newlyReadyIds = [...new Set([
        ...(assignee ? this.newlyReadyFrom(offered, seq, assignee, this.shipNextEnteredAt(scope)) : []),
        ...(assignee ? released.map((t) => t.id) : []),
      ])];
      const initiativeReviewReady = initiativeReviewLead && this.selectTickets({
        ready: true, caller: initiativeReviewLead, assignee: initiativeReviewLead,
        workstream, lane, meeting_seat: meetingSeat, projects: this.deliveryScope()?.projects, limit: 1000,
      }).some((ticket) => ticket.type === 'planning' && ticket.title === `Review the delivered outcome for ${ticket.project}`
        && Boolean(this.db.prepare(`SELECT 1 FROM events WHERE ticket_id = ? AND seq > ?
          AND event_type = 'created' AND json_extract(actor, '$.name') = 'runtime-watch'
          AND json_extract(actor, '$.kind') = 'orchestrator' AND json_extract(payload, '$.title') = ?`
        ).get(ticket.id, seq, ticket.title)));
      // A newly executable Runtime Roadmap assignment or meeting release
      // can bypass a store-wide lead's generic (non-work) motion floor.
      const dispatchTo = assignee || workstream ? [] : this.roadmapDispatchSince(seq);
      return {
        ...(initiativeReviewReady ? { initiative_review_ready: true } : {}),
        ...(scope ? { delivery_scope: scope } : {}),
        max_seq: maxSeq,
        ready_count: ready.length,
        ready_ids: ready.map((ticket) => ticket.id),
        newly_ready_count: newlyReadyIds.length,
        newly_ready_ids: newlyReadyIds,
        ...(retryableClaims.length ? { retryable_claims: retryableClaims } : {}),
        ...(released.length ? { meeting_ready: true } : {}),
        ...(dispatchTo.length ? { roadmap_dispatch_to: dispatchTo } : {}),
        // held_count only when the caller is identified: work already in hand.
        // With ready_count it lets a harness spot the probe case — nothing to
        // draw, nothing mid-flight — and run that pass cheap.
        ...(assignee ? { held_count: this.heldCount(assignee) } : {}),
        changed_since: this.scopeChangedSince(seq, workstream, assignee),
      };
      // .immediate() for the reason in the constructor: the ready read
      // materializes due schedule instances, so this transaction writes after
      // reading and a DEFERRED begin would meet an unwaitable upgrade.
    }).immediate();
  }

  private roadmapDispatchSince(seq: number): string[] {
    const candidates = this.db.prepare(`
      SELECT t.id, t.assignee FROM events e JOIN tickets t ON t.id = e.ticket_id
      WHERE e.seq > ? AND e.event_type = 'created' AND t.status = 'open'
        AND t.assignee IS NOT NULL AND t.type = 'planning'
        AND json_extract(e.actor, '$.name') = 'runtime-watch'
        AND json_extract(e.actor, '$.kind') = 'orchestrator'
        AND (json_extract(e.payload, '$.title') LIKE 'Compose the build tickets for % [go %]'
          OR EXISTS (SELECT 1 FROM json_each(e.payload, '$.labels') WHERE value = '${LANE_GAP_LABEL}'))
    `).all(seq) as { id: string; assignee: string }[];
    if (!candidates.length) return [];
    const scope = this.deliveryScope();
    if (scope?.error) return [];
    return [...new Set(candidates.filter(({ id, assignee }) =>
      this.selectTickets({ ready: true, launchable: true, caller: assignee, meeting_seat: assignee, ids: [id], projects: scope?.projects, limit: 1 }).length
    ).map(({ assignee }) => assignee))];
  }

  /** Currently-ready tickets whose route or gate opened after `seq`.
   *
   *  The current-ready query remains the authority for routing, blockers,
   *  schedules, gates, and self-triage. This read only narrows that bounded set
   *  to candidates with a readiness-causing event after the cursor, or a date
   *  gate that crossed after the cursor's timestamp. Keeping event archaeology
   *  out of the state calculation makes notes and close-out noise inert while
   *  preserving the exact ready semantics used by listTickets. */
  newlyReadySince(seq: number, workstream: string | undefined, caller: string): string[] {
    const ready = this.listTickets({ ready: true, workstream, caller, limit: 1000 });
    return this.newlyReadyFrom([...ready, ...this.executableHeld(caller)], seq, caller);
  }

  /** Assigned work already in progress is not claimable ready work, but it is
   *  still executable by its holder once its gates open. Include it only in
   *  the wake edge calculation: held work remains absent from the open ready
   *  queue and therefore cannot be claimed twice. */
  private executableHeld(assignee: string): Ticket[] {
    const current = now();
    const held = this.listTickets({ status: 'in_progress', assignee, limit: 1000 })
      .filter((t) => !t.obstacle && !t.needs_human)
      .filter((t) => !t.not_before || t.not_before <= current)
      .filter((t) => !t.capacity_hold || capacityReleased(t.capacity_hold));
    const blockers = this.blockersFor(held.map((t) => t.id));
    return held.filter((t) => !blockers.has(t.id));
  }

  /** The narrowing half of newlyReadySince, over a ready set the caller already
   *  holds — so wakeCheck reports both from one read rather than two. */
  private newlyReadyFrom(ready: Ticket[], seq: number, caller: string, shipNextEntered?: Map<string, string>): string[] {
    if (!ready.length) return [];

    const candidates = new Set(
      (this.db
        .prepare(
          `SELECT DISTINCT ticket_id AS id FROM events
           WHERE seq > ? AND (
             event_type = 'created'
             OR (event_type = 'unlinked' AND json_extract(payload, '$.type') = 'blocks')
             OR (event_type = 'answered' AND json_extract(payload, '$.resolution') = 'resume')
             OR event_type IN ('return_withdrawn', 'acted')
             OR (event_type = 'updated' AND (
               json_type(payload, '$.diffs.assignee') IS NOT NULL
               OR json_extract(payload, '$.diffs.status.to') = 'open'
               OR json_type(payload, '$.diffs.workstream') IS NOT NULL
               OR json_type(payload, '$.diffs.lane') IS NOT NULL
               OR json_type(payload, '$.diffs.project') IS NOT NULL
               OR json_type(payload, '$.diffs.not_before') IS NOT NULL
               OR json_type(payload, '$.diffs.capacity_hold') IS NOT NULL
               OR json_type(payload, '$.diffs.obstacle') IS NOT NULL
               OR json_extract(payload, '$.diffs.needs_human.to') = 0
             ))
           )`,
        )
        .all(seq) as { id: string }[])
        .map((r) => r.id),
    );

    // Self-filed work becomes ready on the first second-pair-of-eyes touch.
    // That edge is actor-sensitive rather than payload-sensitive: a note is
    // enough to release triage, but later notes must not re-wake the seat.
    // Recurring instances inherit the template's filing judgment, just as the
    // canonical ready query does in selfFiledUntouched().
    for (const t of ready) {
      if (t.status !== 'open') continue;
      if (this.filingCreator(t.id) !== caller) continue;
      const releasedAt = this.selfTriageReleaseSeq(t.id, caller);
      if (releasedAt !== null && releasedAt > seq) candidates.add(t.id);
    }

    // A claim the caller holds is never ready and may have no blocker to
    // close: one kept waiting on review moves when someone else writes on it
    // — a verdict, a note, an answer, a reported action. The holder's own
    // writes, links, spend and the scheduler are not news to it, so they stay
    // quiet and a pass cannot wake itself. Open tickets keep notes inert.
    const heldIds = ready.filter((t) => t.status === 'in_progress' && t.assignee === caller).map((t) => t.id);
    if (heldIds.length) {
      for (const r of this.db
        .prepare(
          `SELECT DISTINCT ticket_id AS id FROM events
           WHERE seq > ? AND ticket_id IN (SELECT value FROM json_each(?))
             AND event_type IN ('updated','acceptance_verdict','acceptance_judgment','answered','acted')
             AND COALESCE(json_extract(actor, '$.name'), '') NOT IN (?, 'helmo-scheduler')`,
        )
        .all(seq, JSON.stringify(heldIds), caller) as { id: string }[]) candidates.add(r.id);
    }

    // Closing either kind of terminal blocker opens the waiting ticket, not
    // the blocker itself. Deps are already indexed by their primary key's
    // from_id prefix; events use idx_events_ticket.
    for (const r of this.db
      .prepare(
        `SELECT DISTINCT d.from_id AS id
         FROM events e JOIN deps d ON d.to_id = e.ticket_id AND d.type = 'blocks'
         WHERE e.seq > ? AND (
           (e.event_type = 'updated' AND json_extract(e.payload, '$.diffs.status.to') IN ('done','cancelled'))
           OR (e.event_type = 'answered' AND json_extract(e.payload, '$.resolution') IN ('done','cancelled'))
         )`,
      )
      .all(seq) as { id: string }[]) candidates.add(r.id);

    const cursor = this.db
      .prepare('SELECT ts FROM events WHERE seq <= ? ORDER BY seq DESC LIMIT 1')
      .get(seq) as { ts: string } | undefined;
    if (cursor) {
      const current = now();
      for (const t of ready) {
        if (t.not_before && t.not_before > cursor.ts && t.not_before <= current) candidates.add(t.id);
        // Its project entered Ship Next after the cursor: the same
        // kind of gate opening as a date, recorded in the roadmap, not here.
        const entered = t.project ? shipNextEntered?.get(t.project) : undefined;
        if (entered && entered > cursor.ts) candidates.add(t.id);
      }
    }

    return ready.map((t) => t.id).filter((id) => candidates.has(id));
  }

  /** Sequence of the first event that releases a self-filing's triage gate. */
  private selfTriageReleaseSeq(id: string, caller: string | null): number | null {
    if (!caller) return null;
    const created = this.db
      .prepare("SELECT json_extract(payload, '$.spawned_from') AS template FROM events WHERE ticket_id = ? AND event_type = 'created'")
      .get(id) as { template: string | null } | undefined;
    if (!created) return null;

    const row = this.db
      .prepare(
        `SELECT MIN(seq) AS seq FROM events
         WHERE ticket_id = ? AND event_type != 'spend'
           AND json_extract(actor, '$.name') != 'helmo-scheduler'
           AND (json_extract(actor, '$.name') != ? OR json_extract(actor, '$.kind') IN ('human','orchestrator'))`,
      )
      .get(id, caller) as { seq: number | null };
    const inherited = created.template ? this.selfTriageReleaseSeq(created.template, caller) : null;
    if (row.seq === null) return inherited;
    if (inherited === null) return row.seq;
    return Math.min(row.seq, inherited);
  }

  /** In_progress tickets assigned to `assignee`, each with the actor that put
   *  it in_progress and when — the same-seat guard's raw material.
   *  Two live sessions sharing one actor name (a rev loop and a desk subagent)
   *  write indistinguishable `name`s; the claiming actor's `session` stamp is
   *  what tells the seat's own mid-flight work from a foreign hold. A ticket
   *  whose claim event cannot be found is reported with null actor/ts — the
   *  caller decides what unattributable means. */
  seatHolds(assignee: string): { ticket_id: string; claim_actor: Actor | null; claimed_at: string | null }[] {
    const rows = this.db
      .prepare("SELECT id FROM tickets WHERE status = 'in_progress' AND assignee = ?")
      .all(assignee) as { id: string }[];
    return rows.map(({ id }) => {
      const ev = this.db
        .prepare(
          `SELECT actor, ts FROM events WHERE ticket_id = ?
             AND ((event_type = 'updated' AND json_extract(payload, '$.diffs.status.to') = 'in_progress')
               OR (event_type = 'created' AND json_extract(payload, '$.status') = 'in_progress'))
           ORDER BY seq DESC LIMIT 1`,
        )
        .get(id) as { actor: string; ts: string } | undefined;
      return { ticket_id: id, claim_actor: ev ? (JSON.parse(ev.actor) as Actor) : null, claimed_at: ev?.ts ?? null };
    });
  }

  /** Count of in_progress tickets assigned to `assignee` — work already in
   *  hand. A harness that knows this alongside readyCount can tell "the agent
   *  has nothing to draw AND nothing mid-flight" — the probe case:
   *  that iteration only answers "is there anything to do?" and can run on the
   *  cheapest model. */
  heldCount(assignee: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM tickets WHERE status = 'in_progress' AND assignee = ?")
      .get(assignee) as { n: number };
    return row.n;
  }

  /** True if any event since `seq` touches the scope: a ticket in `workstream`,
   *  or a ticket currently assigned to `assignee`. Zero-token wake check. */
  scopeChangedSince(seq: number, workstream?: string, assignee?: string): boolean {
    const clauses: string[] = [];
    const params: unknown[] = [seq];
    if (workstream) { clauses.push('t.workstream = ?'); params.push(workstream); }
    if (assignee) { clauses.push('t.assignee = ?'); params.push(assignee); }
    const scope = clauses.length ? `AND (${clauses.join(' OR ')})` : '';
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM events e JOIN tickets t ON t.id = e.ticket_id WHERE e.seq > ? ${scope}`)
      .get(...params) as { n: number };
    return row.n > 0;
  }

  /** Count of events written by `actorName` since `seq` — a harness's "did my
   *  agent produce?" check.
   *
   *  `advancingOnly` narrows it to events that moved something: a ticket
   *  created, linked, disposed, returned to a human, or an update carrying a
   *  real diff. A note-only update does not count. Writing "still blocked,
   *  nothing to do" is the cheapest possible event and, counted as production,
   *  it re-certifies a loop as busy and buys it another whole iteration —
   *  which is how rev's ladder lost the chance to idle.
   *
   *  Claim motion is the same kind of record: taking a ticket to
   *  in_progress or putting it back to open, with the assignee unchanged, the
   *  writer's own or cleared, and nothing else in the diff. A pool launch
   *  claims before its session runs, so counting that bought every launch a
   *  "productive" pass whatever the session did. A handoff to another seat,
   *  a date gate, a link, a filing or a close still counts. */
  actorActivitySince(actorName: string, seq: number, advancingOnly = false, session?: string): number {
    const advancing = advancingOnly
      ? `AND NOT (event_type = 'updated'
                  AND (json_extract(payload, '$.diffs') IS NULL
                       OR json_extract(payload, '$.diffs') = '{}'
                       OR (json_extract(payload, '$.diffs.status.from') IN ('open', 'in_progress')
                           AND json_extract(payload, '$.diffs.status.to') IN ('open', 'in_progress')
                           AND NOT EXISTS (SELECT 1 FROM json_each(payload, '$.diffs') WHERE key NOT IN ('status', 'assignee'))
                           AND (json_type(payload, '$.diffs.assignee') IS NULL
                                OR json_extract(payload, '$.diffs.assignee.to') IS NULL
                                OR json_extract(payload, '$.diffs.assignee.to') = json_extract(payload, '$.diffs.assignee.from')
                                OR json_extract(payload, '$.diffs.assignee.to') = json_extract(actor, '$.name')))))`
      : '';
    const sessionFilter = session ? "AND json_extract(actor, '$.session') = ?" : '';
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM events WHERE seq > ? AND json_extract(actor, '$.name') = ? ${sessionFilter} ${advancing}`)
      .get(...(session ? [seq, actorName, session] : [seq, actorName])) as { n: number };
    return row.n;
  }

  /** Answer events since `seq`, oldest first — the record of who answered a
   *  returned ticket, and how. `session` narrows to one actor session: the
   *  dashboard's /answer route writes as the operator with session
   *  'dashboard', and that route is gated only by loopback, so any same-user
   *  process could forge an approval in the human's name. Replaying
   *  those answers daily is how a forged one gets caught — and this method is
   *  why the sweep doing the replay never opens the store file itself.
   *  Read-only; `answer` is truncated to a scannable line. */
  answersSince(seq: number, session?: string): AnswerEvent[] {
    const filter = session ? "AND json_extract(actor, '$.session') = ?" : '';
    const rows = this.db
      .prepare(
        `SELECT seq, ts, ticket_id, actor, payload FROM events
         WHERE seq > ? AND event_type = 'answered' ${filter} ORDER BY seq`,
      )
      .all(...(session ? [seq, session] : [seq])) as {
      seq: number;
      ts: string;
      ticket_id: string;
      actor: string;
      payload: string;
    }[];
    return rows.map((r) => {
      const a = JSON.parse(r.actor) as Actor;
      const p = JSON.parse(r.payload) as Answer;
      return {
        seq: r.seq,
        ts: r.ts,
        ticket_id: r.ticket_id,
        actor: { name: a.name, kind: a.kind, ...(a.session ? { session: a.session } : {}) },
        resolution: p.resolution,
        chosen_option: p.chosen_option,
        answer: Array.from(p.answer ?? '').slice(0, 200).join(''),
      };
    });
  }

  /** Acceptance verdicts since `seq`, oldest first — the same replay as
   *  `answersSince`, for the other write that can let work through unread.
   *  A verdict is recorded in the reviewer's name, Helmo's actor is
   *  caller-supplied, and the store file is user-writable, so a forged PASS
   *  is only caught by showing every verdict to the reviewer it names
   * . `actorName` narrows to one reviewer, `workstream` to the
   *  ticket's CURRENT stream. The join is a LEFT one on purpose: a verdict
   *  whose ticket has since vanished is the loudest thing this read can
   *  find, and an inner join would silently drop it. `max_seq` comes from
   *  the caller's own read so its checkpoint advances without a second
   *  query — same reason as `answers`, and the same reason the sweep doing
   *  the replay never opens the store file itself.
   *  Read-only; `note` is truncated to a scannable line. */
  verdictsSince(seq: number, actorName?: string, workstream?: string): VerdictEvent[] {
    const params: (string | number)[] = [seq];
    let filter = '';
    if (actorName) {
      filter += " AND json_extract(e.actor, '$.name') = ?";
      params.push(actorName);
    }
    if (workstream) {
      filter += ' AND t.workstream = ?';
      params.push(workstream);
    }
    const rows = this.db
      .prepare(
        `SELECT e.seq, e.ts, e.ticket_id, e.actor, e.payload, t.workstream FROM events e
         LEFT JOIN tickets t ON t.id = e.ticket_id
         WHERE e.seq > ? AND e.event_type IN ('acceptance_verdict','acceptance_judgment') ${filter} ORDER BY e.seq`,
      )
      .all(...params) as {
      seq: number;
      ts: string;
      ticket_id: string;
      actor: string;
      payload: string;
      workstream: string | null;
    }[];
    return rows.map((r) => {
      const a = JSON.parse(r.actor) as Actor;
      const p = JSON.parse(r.payload) as Partial<VerdictEvent>;
      return {
        seq: r.seq,
        ts: r.ts,
        ticket_id: r.ticket_id,
        workstream: r.workstream ?? '',
        actor: { name: a.name, kind: a.kind, ...(a.session ? { session: a.session } : {}) },
        refs: p.refs ?? [],
        verdict: p.verdict!,
        note: Array.from(p.note ?? '').slice(0, 200).join(''),
        ...(p.brief_sha256 ? { brief_sha256: p.brief_sha256 } : {}),
        ...(p.review_activity ? { review_activity: p.review_activity } : {}),
        ...(p.judgment_reason ? { judgment_reason: p.judgment_reason } : {}),
      };
    });
  }

  /** Tickets `actorName` wrote events on since `seq`, most-touched first — a
   *  harness's spend-attribution window. */
  actorTicketsSince(actorName: string, seq: number, session?: string): { id: string; events: number }[] {
    const sessionFilter = session ? "AND json_extract(actor, '$.session') = ?" : '';
    return this.db
      .prepare(
        `SELECT ticket_id AS id, COUNT(*) AS events FROM events
         WHERE seq > ? AND json_extract(actor, '$.name') = ? ${sessionFilter}
         GROUP BY ticket_id ORDER BY events DESC, MIN(seq) ASC`,
      )
      .all(...(session ? [seq, actorName, session] : [seq, actorName])) as { id: string; events: number }[];
  }

  /** Spend `actorName` self-reported on its own writes since `seq` (meter
   *  'spend' events excluded) — what a harness nets out of its metered figure
   *  so a session lands in the totals exactly once. */
  actorSelfSpendSince(actorName: string, seq: number, session?: string): { tokens: number; cost_usd: number } {
    const sessionFilter = session ? "AND json_extract(actor, '$.session') = ?" : '';
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(json_extract(payload, '$.tokens')), 0) AS tokens,
                COALESCE(SUM(json_extract(payload, '$.cost_usd')), 0) AS cost
         FROM events
         WHERE seq > ? AND event_type != 'spend' AND json_extract(actor, '$.name') = ? ${sessionFilter}`,
      )
      .get(...(session ? [seq, actorName, session] : [seq, actorName])) as { tokens: number; cost: number };
    return { tokens: row.tokens, cost_usd: row.cost };
  }

  /** Account for self-reported spend on the ticket that incurred it. */
  actorSelfSpendByTicketSince(actorName: string, seq: number, session?: string): { id: string; tokens: number; cost_usd: number }[] {
    const sessionFilter = session ? "AND json_extract(actor, '$.session') = ?" : '';
    return this.db
      .prepare(
        `SELECT ticket_id AS id,
                COALESCE(SUM(json_extract(payload, '$.tokens')), 0) AS tokens,
                COALESCE(SUM(json_extract(payload, '$.cost_usd')), 0) AS cost_usd
         FROM events
         WHERE seq > ? AND event_type != 'spend' AND json_extract(actor, '$.name') = ? ${sessionFilter}
         GROUP BY ticket_id HAVING tokens != 0 OR cost_usd != 0
         ORDER BY MIN(seq) ASC`,
      )
      .all(...(session ? [seq, actorName, session] : [seq, actorName])) as { id: string; tokens: number; cost_usd: number }[];
  }

  listWorkstreams(): string[] {
    const rows = this.db.prepare('SELECT DISTINCT workstream FROM tickets ORDER BY workstream').all() as { workstream: string }[];
    return rows.map((r) => r.workstream);
  }

  /** Rename a workstream across the record — an organizational relabel, not
   *  rework: one event carries the history and every ticket (open or closed)
   *  moves, which is why this exists instead of per-ticket workstream edits.
   *  Ticket updated_at is untouched: a relabel is not motion. */
  renameWorkstream(actor: Actor, input: { from: string; to: string; note: string }): { moved: number } {
    validateActor(actor);
    const from = input.from?.trim();
    const to = input.to?.trim();
    if (!from || !to) throw new HelmoError('rename-workstream requires from and to names.');
    if (from === to) throw new HelmoError('from and to are the same name — nothing to rename.');
    if (!input.note?.trim()) throw new HelmoError('note is required on rename-workstream: say why the stream is being renamed.');
    rejectSwallowedMarkup({ note: input.note });
    return this.db.transaction(() => {
      const n = (this.db.prepare('SELECT COUNT(*) AS n FROM tickets WHERE workstream = ?').get(from) as { n: number }).n;
      const steering = this.db.prepare('SELECT 1 FROM workstreams WHERE name = ?').get(from);
      if (!n && !steering) throw new HelmoError(`No tickets or steering under '${from}' — nothing to rename.`);
      if (steering && this.db.prepare('SELECT 1 FROM workstreams WHERE name = ?').get(to)) {
        throw new HelmoError(
          `Both '${from}' and '${to}' carry steering — merge budget/seat deliberately via workstream-set, then rename.`,
        );
      }
      this.append(now(), `ws:${to}`, 'workstream_renamed', actor, { from, to, tickets: n, note: input.note });
      this.applyWorkstreamRenamed({ from, to });
      return { moved: n };
    }).immediate();
  }

  private applyWorkstreamRenamed(payload: Record<string, unknown>): void {
    this.db.prepare('UPDATE tickets SET workstream = ? WHERE workstream = ?').run(payload['to'], payload['from']);
    this.db.prepare('UPDATE workstreams SET name = ? WHERE name = ?').run(payload['to'], payload['from']);
  }

  /** One workstream with its steering and spend-to-date. Exists for names with
   *  tickets but no steering row too — budget/seat are simply null there. */
  getWorkstreamInfo(name: string): WorkstreamInfo {
    const row = this.db.prepare('SELECT * FROM workstreams WHERE name = ?').get(name) as Workstream | undefined;
    const spent = this.db
      .prepare('SELECT COALESCE(SUM(cost_usd_total), 0) AS s FROM tickets WHERE workstream = ?')
      .get(name) as { s: number };
    const budget = row?.budget_usd ?? null;
    return {
      name,
      budget_usd: budget,
      seat: row?.seat ?? null,
      updated_at: row?.updated_at ?? '',
      spent_usd: spent.s,
      // Zero is the supported "no cap" sentinel. It still discloses measured
      // spend, but there is no finite remainder to subtract it from.
      remaining_usd: budget === null || budget === 0 ? null : budget - spent.s,
    };
  }

  listWorkstreamInfo(): WorkstreamInfo[] {
    const names = new Set(this.listWorkstreams());
    for (const r of this.db.prepare('SELECT name FROM workstreams').all() as { name: string }[]) names.add(r.name);
    return [...names].sort().map((n) => this.getWorkstreamInfo(n));
  }

  /** Exact stored usage for a roadmap project, independent of list pagination. */
  getProjectActual(project: string): { project: string; tickets: number; cost_usd_total: number } {
    const row = this.db
      .prepare('SELECT COUNT(*) AS tickets, COALESCE(SUM(cost_usd_total), 0) AS cost_usd_total FROM tickets WHERE project = ?')
      .get(project) as { tickets: number; cost_usd_total: number };
    return { project, tickets: row.tickets, cost_usd_total: row.cost_usd_total };
  }

  /** The recent-work survey's selection: the newest closes or
   *  changes by time, with an exact count of what the page leaves out. The
   *  window and order are decided here, before any grouping, so a group can
   *  never pull in a ticket the time order did not reach. Ties on the instant
   *  break by ticket number, which makes the cursor a total order. Instants
   *  compare as text: this store writes them all with toISOString(). */
  surveyRecentWork(query: SurveyQuery): ReturnType<typeof presentSurvey> {
    const mode: SurveyMode = query.mode ?? 'completed';
    if (!SURVEY_MODES.includes(mode)) throw new HelmoError(`mode "${mode}" is not a survey mode. One of: ${SURVEY_MODES.join(', ')}.`);
    const limit = surveyLimit(query.limit);
    const since = surveySince(query.since);
    const at = mode === 'completed' ? 'closed_at' : 'updated_at';
    const num = "CAST(substr(id, instr(id, '-') + 1) AS INTEGER)";
    const clauses = mode === 'completed' ? ["status = 'done'", 'closed_at IS NOT NULL'] : ['schedule IS NULL'];
    const params: unknown[] = [];
    if (since) { clauses.push(`${at} > ?`); params.push(since); }
    if (query.workstream) { clauses.push('workstream = ?'); params.push(query.workstream); }
    const windowWhere = clauses.join(' AND ');
    const matched = (this.db.prepare(`SELECT COUNT(*) AS n FROM tickets WHERE ${windowWhere}`).get(...params) as { n: number }).n;
    const pageClauses = [...clauses];
    const pageParams = [...params];
    if (query.cursor) {
      const c = parseSurveyCursor(query.cursor);
      const n = Number(c.id.slice(c.id.indexOf('-') + 1));
      pageClauses.push(`(${at} < ? OR (${at} = ? AND ${num} < ?))`);
      pageParams.push(c.at, c.at, n);
    }
    const pageWhere = pageClauses.join(' AND ');
    const remaining = query.cursor
      ? (this.db.prepare(`SELECT COUNT(*) AS n FROM tickets WHERE ${pageWhere}`).get(...pageParams) as { n: number }).n
      : matched;
    const raw = this.db
      .prepare(
        `SELECT id, title, status, project, assignee, ${at} AS at, completion_account FROM tickets
          WHERE ${pageWhere} ORDER BY ${at} DESC, ${num} DESC LIMIT ?`,
      )
      .all(...pageParams, limit) as Record<string, unknown>[];
    const rows: SurveyRow[] = raw.map((r) => ({
      id: r['id'] as string,
      title: r['title'] as string,
      status: r['status'] as Status,
      project: (r['project'] as string | null) ?? null,
      assignee: (r['assignee'] as string | null) ?? null,
      at: r['at'] as string,
      completion_account: r['completion_account'] ? JSON.parse(r['completion_account'] as string) as CompletionAccount : null,
    }));
    const ids = [...new Set(rows.flatMap((r) => (r.project ? [r.project] : [])))];
    return presentSurvey(mode, since, limit, { rows, matched, older: remaining - rows.length }, this.roadmapProjects(ids));
  }

  /** Titles and statuses of the named roadmap projects, read-only from the
   *  roadmap this store's delivery scope names. null when it names none; an
   *  unreadable roadmap is reported, never fatal to the read. */
  private roadmapProjects(ids: string[]): { projects: Map<string, RoadmapProject> } | { error: string } | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'delivery_scope_roadmap_db'").get() as { value: string } | undefined;
    if (!row) return null;
    if (!ids.length) return { projects: new Map() };
    try {
      const db = new Database(row.value, { readonly: true, fileMustExist: true });
      try {
        const found = db.prepare(`SELECT id, title, status FROM projects WHERE id IN (${ids.map(() => '?').join(', ')})`).all(...ids) as { id: string; title: string; status: string }[];
        return { projects: new Map(found.map((p) => [p.id, { title: p.title, status: p.status }])) };
      } finally {
        db.close();
      }
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }

  // ---------- writes (every write = append event + materialize, atomically) ----------

  /** Record the exact source snapshots a builder says are complete. This is
   *  separate from closing a ticket: generic reviews retain their ordinary
   *  lifecycle, while product acceptance gains a deliberately invoked gate.
   *
   *  `owner_assurance` is the owner's own statement that this offer is fit to
   *  ship, for the case where the independent review it would otherwise wait
   *  on has been retired and no reviewer exists to record a verdict. It rides
   *  on the completion rather than arriving as a second event, so it can never
   *  drift from the refs it assures: a different manifest is a new offer, and
   *  a new offer needs its own assurance. */
  recordProductCompletion(actor: Actor, input: { ticket_id: string; artifacts: ProductArtifact[]; note: string; owner_assurance?: OwnerAssurance; brief_sha256?: string }): ProductAcceptance {
    validateActor(actor);
    this.getTicket(input.ticket_id); // terminal tickets remain writable through this append-only record
    if (!input.note?.trim()) throw new HelmoError('note is required on product completion: say what is ready for independent review.');
    rejectSwallowedMarkup({ note: input.note });
    const artifacts = normalizeArtifacts(input.artifacts);
    const owner_assurance = normalizeOwnerAssurance(input.owner_assurance);
    const brief_sha256 = briefDigest(input.brief_sha256);
    this.refuseForeignExecution(actor, input.ticket_id, 'Recording completion');
    return this.db.transaction(() => {
      const seq = this.append(now(), input.ticket_id, 'product_completed', actor, { artifacts, note: input.note, ...(brief_sha256 ? { brief_sha256 } : {}), ...(owner_assurance ? { owner_assurance } : {}) });
      this.invalidateReleaseHandoffs(input.ticket_id, `product completion moved at event ${seq}`);
      return this.productAcceptance(input.ticket_id);
    }).immediate();
  }

  /** Request a narrow change without rewriting or revoking its baseline. */
  requestFocusedFix(actor: Actor, input: { ticket_id: string; completion_seq: number; changes: string }): ProductAcceptance {
    validateActor(actor);
    this.getTicket(input.ticket_id);
    this.refuseRetiredGeneration(actor);
    const changes = input.changes?.trim();
    if (!changes || changes.length > 4000) throw new HelmoError('Describe the passages or behaviors to change (1 to 4000 characters).');
    rejectSwallowedMarkup({ changes });
    return this.db.transaction(() => {
      const events = this.acceptanceEvents(input.ticket_id);
      const current = projectAcceptance(events);
      const offer = current.completion;
      if (!offer || offer.seq !== input.completion_seq) {
        throw new HelmoError('Focused fix must name the current completion sequence. Read product acceptance and review the current offer first.');
      }
      if (offer.actor.name === actor.name || offer.artifacts.some((a) => a.author === actor.name)) {
        throw new HelmoError('An author cannot record a reviewer’s focused fix on their own offer.');
      }
      const pending = current.focused_fix;
      const baseline = pending && !pending.resolved_by ? pending.baseline : acceptedRound(events);
      if (!baseline) throw new HelmoError('No independently accepted version exists to use as a focused fix baseline. Record an ordinary verdict instead.');
      this.append(now(), input.ticket_id, 'focused_fix_requested', actor, {
        requested_on_completion_seq: offer.seq, changes, baseline,
      });
      return this.productAcceptance(input.ticket_id);
    }).immediate();
  }

  /** Record a review against the latest completion's exact
   *  refs. Ref mismatch and authors reviewing their own commits are rejected;
   *  no prose PASS or generic done status can reach accepted state. */
  recordAcceptanceVerdict(actor: Actor, input: { ticket_id: string; refs: string[]; verdict: 'pass' | 'fail'; note: string; brief_sha256?: string; review_activity?: ReviewActivityInput }): ProductAcceptance {
    validateActor(actor);
    this.getTicket(input.ticket_id);
    if (!input.note?.trim()) throw new HelmoError('note is required on an acceptance verdict: say what the review established.');
    if (input.verdict !== 'pass' && input.verdict !== 'fail') throw new HelmoError('verdict must be "pass" or "fail".');
    this.refuseRetiredGeneration(actor);
    rejectSwallowedMarkup({ note: input.note });
    const brief_sha256 = briefDigest(input.brief_sha256);
    const review_activity = reviewActivity(input.review_activity);
    return this.db.transaction(() => {
      const current = this.productAcceptance(input.ticket_id);
      if (!current.completion) throw new HelmoError(`${input.ticket_id} has no product completion to review. Record immutable refs and authors first.`);
      const refs = normalizeRefs(input.refs);
      const expected = current.completion.artifacts.map((a) => a.ref).sort();
      if (JSON.stringify(refs) !== JSON.stringify(expected)) {
        throw new HelmoError(`Verdict refs do not match the latest completion exactly. Expected ${JSON.stringify(expected)}; got ${JSON.stringify(refs)}. Review the current refs or record a new completion.`);
      }
      if (current.completion.actor.name === actor.name || current.completion.artifacts.some((a) => a.author === actor.name)) {
        throw new HelmoError(`Actor "${actor.name}" recorded this completion or is named as an artifact author and cannot accept it. Hand the exact refs to a non-author reviewer.`);
      }
      const judgment_reason = judgmentReason(current.completion, actor, brief_sha256);
      const prior = current.verdicts.filter((v) => v.actor.name === actor.name).at(-1);
      // A repeat in the same launch could just be a transport retry. A new
      // independent reviewer, a new offer or any changed finding is not waste.
      const redundant = !judgment_reason && prior?.actor.generation && actor.generation && prior.actor.generation !== actor.generation
        && prior.verdict === input.verdict && prior.note === input.note ? prior : undefined;
      const seq = this.append(now(), input.ticket_id, judgment_reason ? 'acceptance_judgment' : 'acceptance_verdict', actor, {
        refs, verdict: input.verdict, note: input.note,
        ...(brief_sha256 ? { brief_sha256 } : {}),
        ...(review_activity ? { review_activity } : {}),
        ...(judgment_reason ? { judgment_reason } : {}),
        ...(redundant ? { retry_cause: 'unchanged_verdict_on_same_completion', prior_verdict_seq: redundant.seq } : {}),
      });
      this.invalidateReleaseHandoffs(input.ticket_id, `acceptance verdict moved at event ${seq}`);
      if (redundant) {
        try {
          this.reportFriction(actor, {
            kind: 'other', subject: 'review:unchanged-verdict', summary: 'A review repeated an unchanged verdict',
            observation: 'A later launch by the same reviewer recorded the same verdict and findings on the same completion.',
            ticket_id: input.ticket_id, evidence: [`work-event:${redundant.seq}`, `work-event:${seq}`],
            idempotency_key: `review-retry:${seq}`,
          });
        } catch { console.error('helmo: could not record automatic review friction'); }
      }
      return this.productAcceptance(input.ticket_id);
    }).immediate();
  }

  /** Record one evidence-bound invitation and make it the ticket's actionable
   * sitting in the same transaction. The publishing command performs the
   * external receipt checks; this boundary closes the race by requiring the
   * exact acceptance events it observed still to be current. */
  recordReleaseHandoff(actor: Actor, input: ReleaseHandoffInput): ReleaseHandoff {
    validateActor(actor);
    const ticket = this.getTicket(input.ticket_id);
    if (ticket.status !== 'open') throw new HelmoError('A release handoff can only be recorded on an open ticket.');
    if (input.technical_ticket !== input.ticket_id) throw new HelmoError('The release ticket must also be the technical-acceptance ticket.');
    if (input.clearance_ticket === input.technical_ticket) throw new HelmoError('Disclosure clearance must live on a separate ticket.');
    if (!/^[a-f0-9]{64}$/.test(input.manifest_sha256)) throw new HelmoError('manifest_sha256 must be a lowercase SHA-256 digest.');
    for (const [name, receipt] of [['gate', input.gate_receipt], ['publisher', input.publisher_receipt]] as const) {
      if (!receipt?.path?.trim() || !/^[a-f0-9]{64}$/.test(receipt.sha256)) throw new HelmoError(`${name} receipt requires a path and lowercase SHA-256 digest.`);
    }
    if (!RELEASE_AUTHORITY_EXCEPTION.test(input.why_human?.trim() ?? '')) {
      throw new HelmoError('why_human must start with a concrete authority exception: first_publication, visibility_change, history_rewrite, or material_risk_exception.');
    }
    const sitting = parseSitting(input.decision, input.sitting_with);
    if (!sitting?.needs_human) throw new HelmoError('A release handoff requires the exact human-only decision and the agent to sit with.');
    rejectSwallowedMarkup({ decision: input.decision, why_human: input.why_human });

    return this.db.transaction(() => {
      const check = (kind: 'technical' | 'clearance', ticketId: string, completionSeq: number, verdictSeq: number, reviewer: string) => {
        const acceptance = this.productAcceptance(ticketId);
        if (acceptance.state !== 'accepted' || acceptance.completion?.seq !== completionSeq || acceptance.verdict?.seq !== verdictSeq || acceptance.verdict.actor.name !== reviewer) {
          throw new HelmoError(`${kind} acceptance moved before the handoff could be recorded. Re-run preparation against the current events.`);
        }
        return acceptance;
      };
      const technical = check('technical', input.technical_ticket, input.technical_completion_seq, input.technical_verdict_seq, input.technical_reviewer);
      check('clearance', input.clearance_ticket, input.clearance_completion_seq, input.clearance_verdict_seq, input.clearance_reviewer);
      if (input.technical_reviewer === input.clearance_reviewer) throw new HelmoError('Technical acceptance and Disclosure clearance require different reviewers.');
      const manifestRefs = Array.isArray(input.manifest?.['refs']) && input.manifest['refs'].every((ref) => typeof ref === 'string')
        ? normalizeRefs(input.manifest['refs'] as string[])
        : null;
      const completionRefs = technical.completion!.artifacts.map((artifact) => artifact.ref).sort();
      if (!manifestRefs || JSON.stringify(manifestRefs) !== JSON.stringify(completionRefs)) {
        throw new HelmoError(`Manifest refs do not match the technical completion exactly. Expected ${JSON.stringify(completionRefs)}; got ${JSON.stringify(manifestRefs)}.`);
      }
      const ts = now();
      const { ticket_id: _ticketId, ...payload } = input;
      const seq = this.append(ts, input.ticket_id, 'release_handoff_recorded', actor, payload);
      this.applyReleaseHandoff(ts, input.ticket_id, actor, payload, seq);
      return this.getTicket(input.ticket_id).release_handoff!;
    }).immediate();
  }

  /** Set a workstream's budget and/or seat — the human's steering.
   *  Agent-kind writes are rejected in the store, not just the tool docs: an
   *  agent must never set or raise the budget of the stream it draws from.
   *  Events ride the log under ticket_id `ws:<name>` so steering stays
   *  derivable and attributed like everything else. Steering is numbers and
   *  names only: a prose `goal` was a standing instruction every agent read
   *  on every queue pass, outside normal context limits. A
   *  write carrying one is refused so the channel cannot quietly reopen. */
  setWorkstream(actor: Actor, input: { name: string; budget_usd?: number; seat?: string }): WorkstreamInfo {
    validateActor(actor);
    if ('goal' in input) {
      throw new HelmoError(
        'Workstream goals were retired: standing prose in a store field is agent context outside caps and review. Intent lives in the seat\'s profile or the project body; steering here is budget_usd and seat only.',
      );
    }
    // Check the runtime-bound session before trusting the stated actor kind.
    if (revLoopIteration(actor)) {
      throw new HelmoError(
        'A Rev loop iteration cannot steer a workstream, whatever kind it states: raising the budget of the stream you draw work from, or routing that stream to yourself, is the failure this field exists to prevent. Record what you think should change on the ticket and leave the steering to an attended session.',
      );
    }
    if (actor.kind === 'agent') {
      throw new HelmoError(
        'Workstream budgets and seats are operator steering — writable only by kind "human" or "orchestrator" (relaying a decision the human stated explicitly). An agent setting its own stream\'s budget or seat is the failure this field exists to prevent.',
      );
    }
    if (!input.name?.trim()) throw new HelmoError('name is required: which workstream is being steered.');
    if (input.budget_usd === undefined && input.seat === undefined) {
      throw new HelmoError('Provide budget_usd and/or seat — an empty steering write is noise.');
    }
    if (input.budget_usd !== undefined && !(input.budget_usd >= 0)) {
      throw new HelmoError('budget_usd must be a non-negative number (0 clears the pressure checks but keeps disclosure).');
    }
    return this.db.transaction(() => {
      const ts = now();
      const payload: Record<string, unknown> = { name: input.name };
      if (input.budget_usd !== undefined) payload['budget_usd'] = input.budget_usd;
      // '' clears the seat, matching the empty-string convention for clearing
      // project, not_before, and a named handoff receiver.
      if (input.seat !== undefined) payload['seat'] = input.seat.trim();
      this.append(ts, `ws:${input.name}`, 'workstream_set', actor, payload);
      this.applyWorkstreamSet(ts, payload);
      return this.getWorkstreamInfo(input.name);
    }).immediate();
  }

  /** Compatibility reader for historical notices. There is no writer.
   *  Retain the table and replay support for older event logs. */
  getNotice(): Notice | null {
    const row = this.db.prepare('SELECT text, provenance, updated_at FROM notice WHERE id = 1').get() as Notice | undefined;
    return row && row.text.trim() ? row : null;
  }

  createTicket(actor: Actor, input: CreateInput): Ticket {
    validateActor(actor);
    if ('capacity_hold' in input) throw new HelmoError('Ticket Hold is retired; creation does not accept capacity_hold. Use depends_on, obstacle or not_before as appropriate.');
    if (!input.title?.trim()) throw new HelmoError('title is required: one line, plain human terms.');
    if (!input.body?.trim()) {
      throw new HelmoError(
        'body is required. Write it so a different agent with NO other context could resume: goal, constraints, relevant paths/links, current state.',
      );
    }
    if (!input.workstream?.trim()) {
      throw new HelmoError(
        `workstream is required. Existing workstreams: ${JSON.stringify(this.listWorkstreams())}. Reuse one if it fits; invent only for genuinely new streams of work.`,
      );
    }
    if (!input.type?.trim()) throw new HelmoError('type is required: build|research|writing|ops|planning, or another short noun.');
    rejectSwallowedMarkup({ title: input.title, body: input.body });
    if (input.schedule) {
      parseSchedule(input.schedule); // reject bad expressions at the door
      if (input.status === 'in_progress') throw new HelmoError('A recurring template is standing work — it cannot be in_progress; its instances are.');
    }
    if (input.not_before) input = { ...input, not_before: parseNotBefore(input.not_before) };
    if (input.lane !== undefined) parseLane(input.lane);
    if (input.workflow_attempt_id !== undefined && (!input.workflow_attempt_id.trim() || input.workflow_attempt_id.trim() !== input.workflow_attempt_id)) {
      throw new HelmoError('workflow_attempt_id must be a non-empty exact id without surrounding whitespace.');
    }
    const sitting = parseSitting(input.needs_human, input.sitting_with);
    const status = input.status ?? 'open';
    if (status === 'in_progress') this.refuseOutsideLaunch(actor, null, 'Starting a new ticket');
    if (status === 'in_progress') this.refuseOutsideDelivery(actor, null, input.project);
    if (status === 'in_progress' && !input.assignee) input = { ...input, assignee: actor.name };
    // Workstream seat: an unassigned filing is reserved to the
    // stream's seat at the door, so it is ready for that seat's loop from the
    // moment it exists. Rev loops see only their bound stream's pool plus
    // tickets in their name; a pool nobody is bound to was ready to no one.
    // Self-triage still applies — the filer's own ticket waits for a touch.
    if (!input.assignee && !input.schedule) {
      const seat = this.workstreamSeat(input.workstream);
      if (seat) input = { ...input, assignee: seat };
    }
    input = { ...input, deps: input.deps?.map(d => ({ ...d, type: canonicalDep(d.type) })) };
    for (const d of input.deps ?? []) this.getTicket(d.to); // existence check before mint
    // Project inheritance: a subtask filed without a project takes
    // its parent's, so work created to support an in-flight ticket runs under
    // the same Ship Next item rather than needing an exemption class. Only an
    // empty project is filled; an explicit one is never overridden.
    if (!input.project) {
      const inherited = (input.deps ?? []).filter((d) => d.type === 'parent').map((d) => this.getTicket(d.to).project).find((p) => !!p);
      if (inherited) input = { ...input, project: inherited };
    }

    return this.db.transaction(() => {
      if (input.workflow_attempt_id) {
        if (!this.db.prepare('SELECT 1 FROM workflow_attempts WHERE id = ?').get(input.workflow_attempt_id)) {
          throw new HelmoError(`Workflow attempt ${input.workflow_attempt_id} does not exist; the ticket was not created.`);
        }
        if (this.db.prepare('SELECT id FROM tickets WHERE workflow_attempt_id = ?').get(input.workflow_attempt_id)) {
          throw new HelmoError(`Workflow attempt ${input.workflow_attempt_id} is already immutably bound to a ticket; it cannot be cloned.`);
        }
      }
      const id = this.mintId();
      const ts = now();
      const payload: Record<string, unknown> = {
        id,
        title: input.title,
        body: input.body,
        workstream: input.workstream,
        type: input.type,
        labels: input.labels ?? [],
        priority: input.priority ?? 2,
        status,
        assignee: input.assignee ?? null,
      };
      if (input.project) payload['project'] = input.project;
      if (input.schedule) payload['schedule'] = input.schedule;
      if (input.not_before) payload['not_before'] = input.not_before;
      if (input.lane) payload['lane'] = input.lane;
      if (sitting?.needs_human) { payload['needs_human'] = true; payload['sitting'] = sitting.sitting; payload['sitting_with'] = sitting.sitting_with; }
      if (input.spawned_from) { payload['spawned_from'] = input.spawned_from; payload['due'] = input.due; }
      if (input.workflow_attempt_id) payload['workflow_attempt_id'] = input.workflow_attempt_id;
      this.append(ts, id, 'created', actor, payload);
      this.applyCreated(ts, payload);
      for (const d of input.deps ?? []) {
        this.checkNoBlocksCycle(id, d.to, d.type);
        // `at_filing` marks an edge declared by the filing itself, which is
        // what lets a chain's next step release its own triage hold when its
        // blocker closes. It has to be on the
        // event, because nothing already in the log distinguishes this write
        // from a `linkTickets` call: the two share a ts whenever they land in
        // the same millisecond, which a test two statements apart reliably
        // does. Replay ignores the key; edges linked before this shipped carry
        // no marker and release nothing, which is the safe direction.
        this.append(ts, id, 'linked', actor, { to: d.to, type: d.type, at_filing: true });
        this.applyLinked(id, d.to, d.type, true);
      }
      if (status === 'in_progress' && input.workflow_attempt_id) this.admitWorkflow(id, input.workflow_attempt_id, 'create_in_progress');
      if (status === 'in_progress' && actor.generation && actor.session) {
        this.db.prepare('INSERT INTO execution_claims (ticket_id, session, generation, created_at) VALUES (?, ?, ?, ?)').run(id, actor.session, actor.generation, ts);
      }
      return this.getTicket(id);
    }).immediate();
  }

  updateTicket(actor: Actor, input: UpdateInput): UpdateResult {
    validateActor(actor);
    if (!input.note?.trim()) {
      throw new HelmoError('note is required on every update: one or two lines, human terms, saying what actually happened. Notes are the story the human reads.');
    }
    rejectSwallowedMarkup({
      note: input.note,
      title: input.title,
      body: input.body,
      body_append: input.body_append,
      body_patch_old: input.body_patch?.old,
      body_patch_new: input.body_patch?.new,
      uncertainty_note: input.uncertainty_note,
    });
    if (Object.prototype.hasOwnProperty.call(input, 'workflow_attempt_id')) {
      throw new HelmoError('workflow_attempt_id is an immutable ticket binding; it cannot be changed or removed.');
    }
    const t = this.getTicket(input.ticket_id);
    const warnings: string[] = [];
    const diffs: Record<string, { from: unknown; to: unknown }> = {};
    const suppliedKeys = Object.entries(input)
      .filter(([, value]) => value !== undefined)
      .map(([key]) => key);
    const relatedRecord = t.status !== 'in_progress' && !suppliedKeys.some((key) =>
      ['status', 'handoff_to', 'takeover'].includes(key));
    this.refuseRetiredGeneration(actor);
    if (suppliedKeys.some((key) => key !== 'ticket_id' && key !== 'note')) {
      this.refuseForeignExecution(actor, t.id, 'This change', input.takeover === true, relatedRecord);
    }

    const bodyModes = [input.body, input.body_append, input.body_patch].filter((v) => v !== undefined).length;
    if (bodyModes > 1) {
      throw new HelmoError('Pass only one of body, body_append or body_patch. body replaces the whole field; the other modes preserve untouched text.');
    }
    if (input.body_append !== undefined) {
      if (!input.body_append) throw new HelmoError('body_append must not be empty.');
      input = { ...input, body: t.body + input.body_append };
    } else if (input.body_patch !== undefined) {
      if (!input.body_patch.old) throw new HelmoError('body_patch.old is required as the stale-write anchor.');
      const first = t.body.indexOf(input.body_patch.old);
      const last = t.body.lastIndexOf(input.body_patch.old);
      if (first === -1) throw new HelmoError('body_patch is stale: its old anchor is not in the current body. Nothing was written.');
      if (first !== last) throw new HelmoError('body_patch is ambiguous: its old anchor occurs more than once. Nothing was written.');
      input = {
        ...input,
        body: t.body.slice(0, first) + input.body_patch.new + t.body.slice(first + input.body_patch.old.length),
      };
    }

    if (t.status === 'done' || t.status === 'cancelled') {
      // Completion-account corrections are append-only, like notes and
      // evidence. The event log retains the original and the correction.
      const forbidden = suppliedKeys.filter((key) => !['ticket_id', 'note', 'evidence', 'completion_account'].includes(key));
      if (forbidden.length) {
        throw new HelmoError(
          `${t.id} is ${t.status} — terminal. Only append-only note and evidence are accepted; ${forbidden.join(', ')} would rewrite closed state. If follow-up work is needed, helmo_create_ticket a new one with a 'relates' link to ${t.id}.`,
        );
      }
    }
    // Validate here so callers outside the MCP schema get the same check.
    for (const item of input.evidence ?? []) {
      if (item.role !== undefined && !EVIDENCE_ROLES.includes(item.role)) {
        throw new HelmoError(
          `Evidence role "${item.role}" on ${item.ref} is not one of ${EVIDENCE_ROLES.join(', ')}. Role says what the item is FOR; leave it off rather than inventing a value, and an unstated item is shown as a purpose nobody recorded.`,
        );
      }
    }
    if (input.handoff_to && input.status) {
      throw new HelmoError('Pass either handoff_to or status, not both — a handoff sets status itself (open, reserved for the receiver).');
    }
    if (input.obstacle !== undefined && input.obstacle !== null) {
      if (typeof input.obstacle !== 'object' || Array.isArray(input.obstacle)) throw new HelmoError('obstacle must be an object or null.');
      if (Object.keys(input.obstacle).some(k => !['reason', 'resume_when', 'owner'].includes(k))) throw new HelmoError('obstacle accepts only reason, resume_when and optional owner.');
      for (const field of ['reason', 'resume_when'] as const) {
        if (typeof input.obstacle[field] !== 'string' || !input.obstacle[field].trim() || input.obstacle[field].length > 2000) throw new HelmoError(`obstacle.${field} must be non-empty and at most 2000 characters.`);
      }
      if (input.obstacle.owner !== undefined && (!input.obstacle.owner.trim() || input.obstacle.owner.length > 200)) throw new HelmoError('obstacle.owner must name who can act; omit to use the assignee.');
      rejectSwallowedMarkup({ ...input.obstacle });
    }
    if (input.capacity_hold !== undefined && input.capacity_hold !== null) {
      throw new HelmoError('Ticket Hold is retired. Use depends_on for a real prerequisite, obstacle for a concrete impediment with an owner and clearing event, or not_before for a date. Existing hold reasons remain historical; pass capacity_hold: null only when its recorded disposition authorizes clearing it.');
    }

    if (t.schedule && (input.status === 'in_progress' || input.status === 'done')) {
      const live = this.db
        .prepare(
          `SELECT i.id FROM deps d JOIN tickets i ON i.id = d.from_id
           WHERE d.to_id = ? AND d.type = 'parent' AND i.status IN ('open','in_progress','awaiting_human')
           ORDER BY i.created_at DESC LIMIT 1`,
        )
        .get(t.id) as { id: string } | undefined;
      const instance = live ? ` — work its instance ${live.id}` : '';
      throw new HelmoError(`${t.id} is a recurring template${instance}; templates retire only by cancelling.`);
    }

    // status transitions
    if (input.status) {
      if (t.status === 'awaiting_human' && t.action) {
        throw new HelmoError(
          `${t.id} is awaiting_human — it is asking the human to DO something, not to decide it: "${t.action.action}". Its status moves when the action is reported, and helmo_report_action is how you record it. IF THEY HAVE DONE IT — at the desk, in conversation, anywhere — record it now with helmo_report_action, saying what they actually did; that resumes the work and is not permission for anything. If they have NOT done it, leave it: you may still add notes and evidence.`,
        );
      }
      if (t.status === 'awaiting_human') {
        throw new HelmoError(
          `${t.id} is awaiting_human — its status moves when the human's answer is recorded, and helmo_answer_ticket is how you record it. IF THE HUMAN HAS ANSWERED — in a meeting, at the desk, anywhere — relay it now with helmo_answer_ticket (resolution 'done' closes it, 'resume' reopens it for whoever takes it next); that is a normal thing for an attended session to do, not a role you need, though a Rev loop iteration is refused and withdraws its own mistaken ask with helmo_withdraw_human_return instead. Quote their reasoning, not just the choice. If they have NOT answered, leave it: you may still add notes and evidence.`,
        );
      }
      // Triage enforcement: the ready-queue withholding is a
      // rule, not advice — an agent may not claim its own untouched filing
      // directly either. Sits upstream of the reservation checks on purpose:
      // takeover exists for stale claims and never releases self-triage.
      // Agents only — a human or orchestrator IS the second pair of eyes.
      if (input.status === 'in_progress' && t.status === 'open' && actor.kind === 'agent' && this.selfFiledUntouched(t.id, actor.name)) {
        throw new HelmoError(
          `${t.id} is your own filing, untouched by anyone else — executing your own discoveries takes a second pair of eyes first (the same triage rule that withholds it from your ready queue). helmo_hygiene surfaces it as awaiting_second_eyes so a reviewing seat can record that judgment. Any event by a human, an orchestrator relaying the human, or another agent releases it: a meeting answer, a note, a handoff, a priority change. takeover does not apply — it exists for stale claims, not self-triage. If this cannot wait, helmo_return_to_human with the case for urgency; if you are starting genuinely new work, create the ticket with status 'in_progress' in the same call instead of filing it and drawing it back later. A chain's next step needs no touch of its own: file it with a 'blocks' dep on the work it waits for, and closing that blocker releases it to you — provided that blocker is work somebody other than you has seen, because one you filed and closed yourself carries no more judgment than this ticket does.`,
        );
      }
      // Taking over a stale claim starts work as surely as claiming open work.
      if (input.status === 'in_progress' && (t.status !== 'in_progress' || t.assignee !== actor.name)) this.refuseOutsideDelivery(actor, t.id, t.project);
      if (input.status === 'in_progress' && t.capacity_hold && !capacityReleased(t.capacity_hold)) {
        throw new HelmoError(`${t.id} is held for capacity: ${t.capacity_hold.reason} Resolve its recorded disposition and clear the legacy hold in a separate update before claiming it.`);
      }
      if (input.status === 'in_progress') {
        const conditions = this.startConditions({ ...t, obstacle: input.obstacle || t.obstacle }, [], now(), 'direct');
        if (conditions.length) throw new HelmoError(`${t.id} cannot start: ${JSON.stringify(conditions)}. Clear each condition explicitly before claiming.`);
      }
      if (input.status === 'in_progress' && t.status === 'open' && t.assignee && t.assignee !== actor.name && !input.takeover) {
        const age = hoursSince(t.updated_at);
        if (age < STALE_CLAIM_HOURS) {
          throw new HelmoError(
            `${t.id} is reserved for "${t.assignee}" (last activity ${age.toFixed(1)}h ago). Pick different work rather than duplicating theirs. If the claim looks dead (>${STALE_CLAIM_HOURS}h), retry with takeover: true and say so in your note.`,
          );
        }
        warnings.push(`Claim on "${t.assignee}" looked stale (${age.toFixed(1)}h); consider takeover: true next time for an explicit record.`);
      }
      if (input.status === 'in_progress' && t.status === 'in_progress' && t.assignee !== actor.name) {
        const age = hoursSince(t.updated_at);
        if (!input.takeover && age < STALE_CLAIM_HOURS) {
          throw new HelmoError(
            `${t.id} is held by "${t.assignee}" (last update ${age.toFixed(1)}h ago). Pick different work. If the holder is dead (>${STALE_CLAIM_HOURS}h stale), retry with takeover: true.`,
          );
        }
        if (!input.takeover) {
          throw new HelmoError(
            `${t.id} is held by "${t.assignee}" and stale (${age.toFixed(1)}h). Retry with takeover: true and note the takeover.`,
          );
        }
      }
      diffs['status'] = { from: t.status, to: input.status };
      if (input.status === 'in_progress') diffs['assignee'] = { from: t.assignee, to: actor.name };
      // Putting work down is not giving it up. Releasing to 'open'
      // drops the claim and leaves the reservation standing, so work routed to
      // a seat stays with that seat when it resumes.
      if (input.status === 'done' && !input.completion_account && !t.completion_account) {
        throw new HelmoError(
          `Closing ${t.id} needs a completion_account: {category, summary} saying what this work produced. Categories: ${COMPLETION_CATEGORIES.join(', ')}. The summary is the OUTCOME in one paragraph (up to ${COMPLETION_SUMMARY_MAX} characters) — what someone can now do, what now works, what was decided and what remains open — not the activity. It is what the operator reads in the past-24-hours results beside nine others, and a 'done' status on its own is not an account of anything. Cancelling needs none.`,
        );
      }
      if (input.status === 'done') {
        const hasEvidence = t.evidence.length > 0 || (input.evidence?.length ?? 0) > 0;
        if (!hasEvidence) {
          warnings.push('done_without_evidence: done was recorded, but with no evidence link the human sees a claim, not a record. Add evidence via another update if any exists.');
        }
      }
    }

    // An empty handoff_to clears the named receiver. In a seated workstream the
    // pool has one deterministic owner, so the stream seat becomes the new
    // reservation; an unseated stream still returns to the shared pool.
    if (input.handoff_to !== undefined) {
      if (t.status === 'in_progress' && t.assignee && t.assignee !== actor.name) {
        throw new HelmoError(`${t.id} is held by "${t.assignee}"; only the holder can hand it off.`);
      }
      if (t.status === 'awaiting_human') {
        throw new HelmoError(`${t.id} is awaiting_human; it cannot be handed off until answered.`);
      }
      diffs['status'] = { from: t.status, to: 'open' };
      const workstream = input.workstream ?? t.workstream;
      const assignee = input.handoff_to || this.workstreamSeat(workstream);
      diffs['assignee'] = { from: t.assignee, to: assignee };
    }

    if (input.blast_radius) {
      const from = BLAST_RADII.indexOf(t.blast_radius);
      const to = BLAST_RADII.indexOf(input.blast_radius);
      if (to < from) {
        throw new HelmoError(
          `blast_radius never goes back down (currently '${t.blast_radius}', got '${input.blast_radius}'). It records the furthest the work has reached.`,
        );
      }
      if (to > from) diffs['blast_radius'] = { from: t.blast_radius, to: input.blast_radius };
    }

    // An empty-string project clears the tag; the column goes back to NULL.
    if (input.project === '') input = { ...input, project: null };
    // Same for the date gate — '' opens it now, a date moves it.
    if (input.not_before === '') input = { ...input, not_before: null };
    else if (input.not_before) input = { ...input, not_before: parseNotBefore(input.not_before) };
    if (input.lane === '') input = { ...input, lane: null };
    else if (input.lane) parseLane(input.lane);
    for (const field of ['title', 'body', 'priority', 'workstream', 'project', 'not_before', 'lane', 'confidence', 'uncertainty_note'] as const) {
      const v = input[field];
      if (v !== undefined && v !== (t as unknown as Record<string, unknown>)[field]) {
        diffs[field] = { from: (t as unknown as Record<string, unknown>)[field], to: v };
      }
    }
    // The marker and its line are one fact, so they move together:
    // a sitting can never be marked without saying what it needs, and
    // clearing it takes the line away with it.
    const sitting = parseSitting(input.needs_human, input.sitting_with);
    if (sitting) {
      if (sitting.needs_human !== t.needs_human) diffs['needs_human'] = { from: t.needs_human, to: sitting.needs_human };
      if (sitting.sitting !== t.sitting) diffs['sitting'] = { from: t.sitting, to: sitting.sitting };
      if (sitting.sitting_with !== t.sitting_with) diffs['sitting_with'] = { from: t.sitting_with, to: sitting.sitting_with };
    }
    // Moving genuinely unassigned work into a seated stream is another way it
    // can enter that pool. Keep the same ownership invariant at this door.
    if (input.workstream && input.workstream !== t.workstream && !t.assignee && input.handoff_to === undefined) {
      const seat = this.workstreamSeat(input.workstream);
      if (seat) diffs['assignee'] = { from: null, to: seat };
    }
    // A live claim never changes lane: the worker holding it would
    // resume it out of scope, and its files are in that worker's workspace.
    // Releasing it in the same call is fine — the claim ends with this write,
    // and the required note is where the branch and next step are recorded.
    if (diffs['lane'] && this.executionClaim(t.id) && (diffs['status']?.to ?? t.status) === 'in_progress') {
      throw new HelmoError(`${t.id} is held by a running execution, so its lane cannot change under it. The holder releases it first (status 'open' or handoff_to), with a note naming its branch, workspace and next step — the same call may set the new lane. Nothing was written.`);
    }
    if (input.labels !== undefined && JSON.stringify(input.labels) !== JSON.stringify(t.labels)) {
      diffs['labels'] = { from: t.labels, to: input.labels };
    }
    if (input.capacity_hold !== undefined && JSON.stringify(input.capacity_hold) !== JSON.stringify(t.capacity_hold)) {
      diffs['capacity_hold'] = { from: t.capacity_hold, to: input.capacity_hold };
    }
    // Priority changes urgency, never the facts that prevent the next action.
    if (input.obstacle !== undefined && JSON.stringify(input.obstacle) !== JSON.stringify(t.obstacle)) {
      diffs['obstacle'] = { from: t.obstacle, to: input.obstacle };
    }
    if (input.evidence?.length) {
      diffs['evidence'] = { from: t.evidence, to: [...t.evidence, ...input.evidence] };
    }
    if (input.confidence && input.confidence !== 'routine' && !input.uncertainty_note && !t.uncertainty_note) {
      warnings.push(`confidence '${input.confidence}' with no uncertainty_note — say WHERE the doubt is; that is what makes the review efficient.`);
    }

    const account = input.completion_account ? normalizeCompletionAccount(input.completion_account) : null;
    const brief = input.brief ? normalizeBrief(input.brief) : null;

    return this.db.transaction(() => {
      // A related record may have been claimed after the initial read.
      // Recheck ownership and linkage under the write lock before changing it.
      if (relatedRecord && actor.generation && suppliedKeys.some((key) => key !== 'ticket_id' && key !== 'note')) {
        this.refuseForeignExecution(actor, t.id, 'This change', false, this.getTicket(t.id).status !== 'in_progress');
      }
      if (input.status === 'in_progress' && this.getTicket(t.id).obstacle) throw new HelmoError(`${t.id} has an unresolved obstacle; resolve it explicitly before claiming.`);
      const ts = now();
      // Stamped here so the materialized account carries the writing actor and
      // this event's own instant; replay reads the finished object out of the
      // payload and never re-derives either.
      if (account) {
        const stamped: CompletionAccount = { ...account, author: actor.name, recorded_at: ts };
        if (JSON.stringify(stamped) !== JSON.stringify(t.completion_account)) {
          diffs['completion_account'] = { from: t.completion_account, to: stamped };
        }
      }
      // The brief replaces rather than accumulates: it is what is true NOW,
      // and the whole of what it replaced is in this event's diff, so the
      // discharged version stays as auditable as any other field's.
      if (brief) {
        const stamped: Brief = { ...brief, author: actor.name, recorded_at: ts };
        if (JSON.stringify(stamped) !== JSON.stringify(t.brief)) diffs['brief'] = { from: t.brief, to: stamped };
      } else if (input.brief === null && t.brief) {
        diffs['brief'] = { from: t.brief, to: null };
      }
      if (t.workflow_attempt_id && (input.status === 'done' || input.status === 'cancelled' || input.labels !== undefined)) {
        this.refuseQuarantinedWorkflowMutation(t.id, input.status ?? 'relabel');
      }
      if (t.workflow_attempt_id && (input.status === 'in_progress' || input.handoff_to !== undefined)) {
        this.admitWorkflow(t.id, t.workflow_attempt_id, input.handoff_to !== undefined ? 'handoff' : 'claim');
      }
      const payload: Record<string, unknown> = { diffs, note: input.note };
      if (input.tokens) payload['tokens'] = input.tokens;
      if (input.cost_usd) payload['cost_usd'] = input.cost_usd;
      if (input.takeover) payload['takeover'] = true;
      if (input.handoff_to !== undefined) payload['handoff_to'] = input.handoff_to;
      const seq = this.append(ts, t.id, 'updated', actor, payload);
      this.applyUpdated(ts, t.id, payload, seq);
      const after = this.getTicket(t.id);
      // Repeating an owner's checkpoint emits a same-value assignee diff.
      // Only a real owner change or explicit handoff ends that execution.
      if (after.status !== 'in_progress' || (t.status === 'in_progress'
          && (after.assignee !== t.assignee || input.handoff_to !== undefined))) {
        this.endExecution(t.id, input.handoff_to !== undefined ? 'handoff' : `status:${after.status}`, ts);
      }
      if (after.status === 'in_progress' && (t.status !== 'in_progress' || after.assignee !== t.assignee)
          && actor.generation && actor.session) {
        this.db.prepare('INSERT OR REPLACE INTO execution_claims (ticket_id, session, generation, created_at) VALUES (?, ?, ?, ?)').run(t.id, actor.session, actor.generation, ts);
      }
      const foreign = t.status === 'in_progress' ? this.notesSinceClaim(t.id, actor, seq) : null;
      return foreign ? { ticket: after, warnings, notes_since_claim: foreign } : { ticket: after, warnings };
    }).immediate();
  }

  /** Notes written on a held ticket by anyone but its claimant, since the
   *  claim and before `beforeSeq`. Null unless `actor` is the
   *  claimant — a note-only write by someone else gets nothing back — or when
   *  no foreign note exists, so the ordinary response is unchanged. "Own" is
   *  the claim actor's name and session together: two seats of one role, or a
   *  desk beside a loop, share a name but not a session. Metering is excluded. */
  private notesSinceClaim(ticketId: string, actor: Actor, beforeSeq: number): NotesSinceClaim | null {
    const claim = this.db.prepare(
      `SELECT seq, ts, actor FROM events WHERE ticket_id = ? AND seq < ?
         AND ((event_type = 'updated' AND json_extract(payload, '$.diffs.status.to') = 'in_progress')
           OR (event_type = 'created' AND json_extract(payload, '$.status') = 'in_progress'))
       ORDER BY seq DESC LIMIT 1`,
    ).get(ticketId, beforeSeq) as { seq: number; ts: string; actor: string } | undefined;
    if (!claim) return null;
    const holder = JSON.parse(claim.actor) as Actor;
    const same = (a: Actor) => a.name === actor.name && (a.session || '') === (actor.session || '');
    if (!same(holder)) return null;
    const rows = this.db.prepare(
      `SELECT seq, ts, actor, json_extract(payload, '$.note') AS note FROM events
        WHERE ticket_id = ? AND seq > ? AND seq < ? AND event_type != 'spend'
          AND json_extract(payload, '$.note') IS NOT NULL
        ORDER BY seq`,
    ).all(ticketId, claim.seq, beforeSeq) as { seq: number; ts: string; actor: string; note: unknown }[];
    const foreign = rows.flatMap((r) => {
      const who = JSON.parse(r.actor) as Actor;
      if (same(who) || typeof r.note !== 'string' || !r.note.trim()) return [];
      const long = r.note.length > FOREIGN_NOTE_CHARS;
      const note: ForeignNote = {
        event_id: r.seq, ts: r.ts,
        actor: { name: who.name, kind: who.kind, ...(who.session ? { session: who.session } : {}) },
        note: long ? `${r.note.slice(0, FOREIGN_NOTE_CHARS)}…` : r.note,
        ...(long ? { truncated: true as const } : {}),
      };
      return [note];
    });
    if (!foreign.length) return null;
    const notes = foreign.slice(-FOREIGN_NOTES_MAX);
    return { claimed_at: claim.ts, notes, omitted: foreign.length - notes.length };
  }

  /** Attribute metered spend to a ticket. Unlike updateTicket this accepts
   *  terminal tickets: a harness meters a session only after it ends, by which
   *  time the loop has usually closed its ticket. Bookkeeping, not motion —
   *  it never changes status, assignee, or updated_at. */
  recordSpend(actor: Actor, ticketId: string, input: { tokens?: number; cost_usd?: number; cost_basis?: CostBasis; note: string }): Ticket {
    validateActor(actor);
    if (input.tokens === undefined && input.cost_usd === undefined) {
      throw new HelmoError('record-spend requires tokens and/or cost_usd — an empty spend record is noise.');
    }
    if (!input.note?.trim()) {
      throw new HelmoError('note is required on record-spend: say what session this spend came from and how it was attributed.');
    }
    if (input.cost_basis && !COST_BASES.includes(input.cost_basis)) {
      throw new HelmoError(`cost_basis must be one of: ${COST_BASES.join(', ')}.`);
    }
    rejectSwallowedMarkup({ note: input.note });
    this.getTicket(ticketId);
    return this.db.transaction(() => {
      // A total below zero is impossible, so a delta that would take one there
      // is bad arithmetic upstream: floor at zero and say so in the event,
      // loudly, rather than let the record carry a negative.
      const cur = this.getTicket(ticketId);
      let tokens = input.tokens;
      let cost = input.cost_usd;
      const clamped: string[] = [];
      if (tokens && cur.tokens_total + tokens < 0) {
        clamped.push(`tokens ${tokens} floored to ${-cur.tokens_total}`);
        tokens = -cur.tokens_total;
      }
      if (cost && cur.cost_usd_total + cost < 0) {
        clamped.push(`cost_usd ${cost} floored to ${-cur.cost_usd_total}`);
        cost = -cur.cost_usd_total;
      }
      const payload: Record<string, unknown> = {
        note: clamped.length ? `${input.note} [CLAMPED: would have taken the total below zero — ${clamped.join('; ')}]` : input.note,
      };
      if (clamped.length) process.stderr.write(`helmo record-spend ${ticketId}: ${clamped.join('; ')}\n`);
      if (tokens) payload['tokens'] = tokens;
      if (cost !== undefined) {
        payload['cost_usd'] = cost;
        payload['cost_basis'] = input.cost_basis ?? 'legacy_mixed_unknown';
      }
      this.append(now(), ticketId, 'spend', actor, payload);
      this.applySpend(ticketId, payload);
      return this.getTicket(ticketId);
    }).immediate();
  }

  usageDisclosure(ticketId: string): {
    tokens: { value: number; basis: string; coverage: string };
    dollars: { value: number | null; basis: string; coverage: string };
  } {
    const ticket = this.getTicket(ticketId);
    const rows = this.db.prepare(
      "SELECT payload FROM events WHERE ticket_id = ? AND json_type(payload, '$.cost_usd') IS NOT NULL ORDER BY seq",
    ).all(ticket.id) as { payload: string }[];
    const bases = new Set(rows.map(({ payload }) => {
      const basis = (JSON.parse(payload) as Record<string, unknown>)['cost_basis'];
      return COST_BASES.includes(basis as CostBasis) ? basis as CostBasis : 'legacy_mixed_unknown';
    }));
    const basis = bases.size === 0 ? 'not_recorded' : bases.size === 1 ? [...bases][0]! : 'mixed';
    return {
      tokens: { value: ticket.tokens_total, basis: 'recorded', coverage: 'reported or harness-metered events only; unmetered work is excluded' },
      dollars: {
        value: rows.length ? ticket.cost_usd_total : null,
        basis,
        coverage: 'recorded cost_usd events only; desk and other unmetered work are excluded',
      },
    };
  }

  /** Record that a hygiene finding was examined and dealt with, so sweeps stop
   *  re-spending attention on it.
   *
   *  On a terminal ticket the judgment stands forever: nothing about the ticket
   *  can change again, so nothing live is masked.
   *
   *  The one live-ticket case is spend_anomaly. Every other check
   *  reports a state that either holds or does not, and masking one on open
   *  work could hide a real problem indefinitely; spend_anomaly reports a
   *  number that only grows, and "this spend is accounted for" stays true
   *  until the number moves. So a live acknowledgement is recorded AT the
   *  figure it answered for, and the finding returns on its own once the
   *  ticket has cost half as much again — at which point it can be
   *  acknowledged afresh. This avoids metering repeated checks of unchanged spend.
   *
   *  Like spend, this is bookkeeping, not motion — it never touches status or
   *  updated_at. Append-once per (check, ticket) while the judgment holds. */
  disposeHygieneFinding(actor: Actor, input: { check: string; ticket_id: string; reason: string }): void {
    validateActor(actor);
    if (!(HYGIENE_CHECKS as readonly string[]).includes(input.check)) {
      throw new HelmoError(`Unknown hygiene check "${input.check}". Checks: ${HYGIENE_CHECKS.join(', ')}.`);
    }
    if (input.check === 'self_triage_off' || input.check === 'leader_named') {
      throw new HelmoError(`'${input.check}' is not a finding on a ticket — it reports an installation setting, and it clears by changing the setting: 'helmo-cli ${input.check === 'self_triage_off' ? 'self-triage --on' : 'leader --off'}'. Nothing was written.`);
    }
    if (!input.reason?.trim()) {
      throw new HelmoError('reason is required on hygiene-dispose: say why this finding is dealt with, for the next sweep to read.');
    }
    rejectSwallowedMarkup({ reason: input.reason });
    const t = this.getTicket(input.ticket_id);
    const live = t.status !== 'done' && t.status !== 'cancelled';
    if (live && !LIVE_DISPOSABLE_CHECKS.has(input.check)) {
      throw new HelmoError(`${t.id} is ${t.status} — on live work only ${[...LIVE_DISPOSABLE_CHECKS].map((c) => `'${c}'`).join(' and ')} can be acknowledged. A '${input.check}' finding clears by acting on the ticket itself.`);
    }
    const existing = this.db
      .prepare('SELECT reason, at_cost, ts FROM hygiene_dispositions WHERE check_name = ? AND ticket_id = ?')
      .get(input.check, t.id) as { reason: string; at_cost: number | null; ts: string } | undefined;
    if (existing) {
      // Each disposition answers for what the finding said when it was
      // written, so re-recording is refused until the finding is being
      // reported again: spend by growing past the figure acknowledged
      //, a relay by a newer one arriving.
      const reported = input.check === 'agent_relayed_answer'
        ? this.relayedAnswersSince(t.id, existing.ts) > 0
        : existing.at_cost != null && t.cost_usd_total > existing.at_cost * SPEND_ACK_REGROWTH;
      if (!reported) {
        throw new HelmoError(
          input.check === 'agent_relayed_answer'
            ? `'${input.check}' on ${t.id} is already disposed ("${existing.reason}") and no agent has answered it since — nothing to record.`
            : existing.at_cost == null
              ? `'${input.check}' on ${t.id} is already disposed ("${existing.reason}") — nothing to record.`
              : `'${input.check}' on ${t.id} is already acknowledged at $${existing.at_cost.toFixed(2)} ("${existing.reason}") and the finding is not being reported — nothing to record. It returns above $${(existing.at_cost * SPEND_ACK_REGROWTH).toFixed(2)}.`,
        );
      }
    }
    this.db.transaction(() => {
      const ts = now();
      const payload: Record<string, unknown> = { check: input.check, reason: input.reason };
      // The acknowledged figure is what a spend disposition answers for. A
      // relay disposition answers for an instant instead, and that is the
      // row's own `ts` — carrying a cost here would make the finding return
      // on spend the judgment never spoke to.
      if (live && input.check === 'spend_anomaly') payload['at_cost'] = t.cost_usd_total;
      this.append(ts, t.id, 'hygiene_disposed', actor, payload);
      this.applyHygieneDisposed(ts, t.id, actor, payload);
    }).immediate();
  }

  // ---------- harness friction ----------

  /** One optional report that something in the harness behaved unexpectedly.
   *  It appends no event and touches no ticket, so it cannot wake a worker,
   *  move a claim or readiness, or contact the operator. A retry — the caller's own
   *  idempotency key, or failing that the same reporter, launch, ticket and
   *  words — returns the report already stored rather than a second one. */
  reportFriction(actor: Actor, input: FrictionReportInput): { report: FrictionReport; replayed: boolean; group: FrictionGroup } {
    return this.writeFriction(actor, input);
  }

  /** Runtime observes the session from outside it, including after the
   * generation retires. This local-only route takes no free text and cannot
   * write a ticket event or exercise the observed generation's authority. */
  recordRuntimeFriction(actor: Actor, launch: string, codes: unknown): void {
    if (actor.kind !== 'orchestrator' || actor.session || actor.generation) throw new HelmoError('Runtime friction needs the local supervisor identity.');
    if (!/^[A-Za-z0-9:_.-]{1,240}$/.test(launch)) throw new HelmoError('Invalid Runtime launch identity.');
    if (!Array.isArray(codes) || !codes.length || codes.length > Object.keys(RUNTIME_FRICTION).length ||
        codes.some((code) => typeof code !== 'string' || !Object.hasOwn(RUNTIME_FRICTION, code))) {
      throw new HelmoError('Invalid Runtime friction outcomes.');
    }
    this.db.transaction(() => {
      for (const code of new Set(codes as RuntimeFriction[])) {
        this.writeFriction(actor, { ...RUNTIME_FRICTION[code], subject: `runtime:${code}` }, launch);
      }
    }).immediate();
  }

  private writeFriction(actor: Actor, input: FrictionReportInput, observedLaunch?: string): ReturnType<Store['reportFriction']> {
    validateActor(actor);
    const generation = observedLaunch ?? actor.generation;
    if (!(FRICTION_KINDS as readonly string[]).includes(input.kind)) {
      throw new HelmoError(`Unknown friction kind "${input.kind}". Kinds: ${FRICTION_KINDS.join(', ')}.`);
    }
    const summary = input.summary?.trim() ?? '';
    if (!summary) throw new HelmoError('summary is required: one line saying what behaved unexpectedly.');
    if (summary.length > FRICTION_SUMMARY_MAX) throw new HelmoError(`summary is ${summary.length} characters; the limit is ${FRICTION_SUMMARY_MAX}. Put the detail in observation.`);
    if (!input.observation?.trim()) throw new HelmoError('observation is required: what you did, what you expected and what happened instead.');
    const subject = input.subject?.trim() || null;
    if (subject && subject.length > FRICTION_SUBJECT_MAX) throw new HelmoError(`subject is ${subject.length} characters; the limit is ${FRICTION_SUBJECT_MAX}. Name the tool, command or file, not the story.`);
    const evidence = input.evidence ?? [];
    if (evidence.length > FRICTION_EVIDENCE_MAX) throw new HelmoError(`evidence holds ${evidence.length} refs; the limit is ${FRICTION_EVIDENCE_MAX}.`);
    for (const ref of evidence) {
      if (!ref.trim() || ref.length > FRICTION_EVIDENCE_REF_MAX) throw new HelmoError(`Each evidence ref must be non-empty and at most ${FRICTION_EVIDENCE_REF_MAX} characters — a path, commit or URL, not pasted output.`);
    }
    rejectSwallowedMarkup({ summary, observation: input.observation, subject });
    const ticket: Known<string> = input.ticket_id ? { state: 'known', value: this.getTicket(input.ticket_id).id, source: 'reported' } : { state: 'unknown' };
    const observation = boundObservation(input.observation);
    const groupKey = frictionGroupKey(input.kind, subject ?? undefined, summary);
    const idemKey = observedLaunch
      ? `runtime:${observedLaunch}:${subject}`
      : input.idempotency_key?.trim()
      ? `caller:${actor.name}:${input.idempotency_key.trim()}`
      : `derived:${derivedFrictionKey({ reporter: actor.name, launch: generation ?? null, ticket: ticket.state === 'known' ? ticket.value : null, group_key: groupKey, observation_sha256: observation.sha256 })}`;
    return this.db.transaction(() => {
      // These writes append no event, so they assert the target here.
      this.assertInstallationForWrite();
      this.refuseRetiredGeneration(actor);
      const prior = this.db.prepare('SELECT * FROM friction_reports WHERE idem_key = ?').get(idemKey) as FrictionRow | undefined;
      if (prior) {
        const report = frictionReport(prior);
        if (report.group_key !== groupKey || report.observation.sha256 !== observation.sha256) {
          throw new HelmoError(`friction_conflict: idempotency_key ${JSON.stringify(input.idempotency_key)} already names report ${report.id} with different content. Repeat it exactly, or use a new key.`);
        }
        return { report, replayed: true, group: this.frictionGroup(groupKey)! };
      }
      if (actor.generation) {
        const { c } = this.db.prepare('SELECT COUNT(*) AS c FROM friction_reports WHERE launch = ?').get(actor.generation) as { c: number };
        if (c >= FRICTION_PER_LAUNCH) throw new HelmoError(`This launch has already filed ${c} friction reports, the limit for one launch. Nothing was written; note the rest on your ticket.`);
      }
      const r = this.db.prepare(`INSERT INTO friction_reports (idem_key, group_key, kind, subject, summary, observation, evidence, reporter, launch, ticket, launch_ticket, reported_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        idemKey, groupKey, input.kind, subject, summary, JSON.stringify(observation), JSON.stringify(evidence),
        JSON.stringify({ name: actor.name, kind: actor.kind, ...(actor.model ? { model: actor.model } : {}), ...(actor.version ? { version: actor.version } : {}), ...(actor.session ? { session: actor.session } : {}), ...(observedLaunch ? { source: 'runtime' } : {}) }),
        generation ?? null, JSON.stringify(ticket), JSON.stringify(this.launchTicket(generation)), now(),
      );
      const row = this.db.prepare('SELECT * FROM friction_reports WHERE n = ?').get(r.lastInsertRowid) as FrictionRow;
      return { report: frictionReport(row), replayed: false, group: this.frictionGroup(groupKey)! };
    }).immediate();
  }

  /** The ticket a launch was started for, from the launch's own claim rather
   *  than anything the reporter says. Unknown when there is no such claim. */
  private launchTicket(generation: string | undefined): Known<string> {
    if (!generation) return { state: 'unknown' };
    const launch = this.db.prepare('SELECT ticket_id FROM launch_claims WHERE launch_id = ?').get(generation) as { ticket_id: string } | undefined;
    if (launch) return { state: 'known', value: launch.ticket_id, source: 'launch_claim' };
    const exec = this.db.prepare('SELECT ticket_id FROM execution_claims WHERE generation = ?').get(generation) as { ticket_id: string } | undefined;
    return exec ? { state: 'known', value: exec.ticket_id, source: 'execution_claim' } : { state: 'unknown' };
  }

  private frictionGroups(groupKey?: string): FrictionGroup[] {
    const rows = this.db.prepare(`
      WITH g AS (
        SELECT group_key, MIN(n) AS first_n, COUNT(*) AS reports, COUNT(DISTINCT launch) AS launches,
               MIN(reported_at) AS first_at, MAX(reported_at) AS last_at
        FROM friction_reports ${groupKey ? 'WHERE group_key = @groupKey' : ''} GROUP BY group_key),
      d AS (
        SELECT f.* FROM friction_dispositions f
        WHERE f.n = (SELECT MAX(x.n) FROM friction_dispositions x WHERE x.group_key = f.group_key))
      SELECT g.*, r.kind, r.subject, r.summary,
             d.action, d.ticket_id, d.reason, d.actor AS d_actor, d.at AS d_at,
             CASE WHEN d.at IS NULL THEN 0 ELSE
               (SELECT COUNT(*) FROM friction_reports y WHERE y.group_key = g.group_key AND y.reported_at > d.at) END AS since
      FROM g JOIN friction_reports r ON r.n = g.first_n LEFT JOIN d ON d.group_key = g.group_key
      ORDER BY g.last_at DESC, g.group_key`).all(groupKey ? { groupKey } : {}) as {
        group_key: string; reports: number; launches: number; first_at: string; last_at: string;
        kind: FrictionKind; subject: string | null; summary: string;
        action: FrictionDispositionAction | null; ticket_id: string | null; reason: string | null; d_actor: string | null; d_at: string | null; since: number;
      }[];
    return rows.map((r) => {
      const disposition: FrictionDisposition | null = r.action
        ? { action: r.action, ticket_id: r.ticket_id, reason: r.reason!, actor: (JSON.parse(r.d_actor!) as Actor).name, at: r.d_at! }
        : null;
      return {
        group_key: r.group_key, kind: r.kind, subject: r.subject, summary: r.summary,
        reports: r.reports, launches: r.launches, first_reported_at: r.first_at, last_reported_at: r.last_at,
        disposition, reports_since_disposition: r.since,
        // Linked or promoted work is tracked on its ticket; only an open group
        // or a dismissed one that has come back asks for the owner again.
        needs_triage: !disposition || (disposition.action === 'dismiss' && r.since > 0),
      };
    });
  }

  private frictionGroup(groupKey: string): FrictionGroup | undefined {
    return this.frictionGroups(groupKey)[0];
  }

  /** The owner's inbox: groups newest first, a bounded page at a time. Naming
   *  a group returns it with its original reports, newest first, paged. */
  frictionInbox(opts: { all?: boolean; group_key?: string; cursor?: number; limit?: number } = {}) {
    const limit = Math.max(1, Math.min(opts.limit ?? FRICTION_PAGE, FRICTION_PAGE_MAX));
    const cursor = Math.max(0, opts.cursor ?? 0);
    const asOf = now();
    if (opts.group_key) {
      const group = this.frictionGroup(opts.group_key);
      if (!group) throw new HelmoError(`No friction group ${opts.group_key}.`);
      const rows = this.db.prepare('SELECT * FROM friction_reports WHERE group_key = ? ORDER BY n DESC LIMIT ? OFFSET ?').all(opts.group_key, limit + 1, cursor) as FrictionRow[];
      const dispositions = (this.db.prepare('SELECT action, ticket_id, reason, actor, at FROM friction_dispositions WHERE group_key = ? ORDER BY n').all(opts.group_key) as { action: FrictionDispositionAction; ticket_id: string | null; reason: string; actor: string; at: string }[])
        .map((d) => ({ ...d, actor: (JSON.parse(d.actor) as Actor).name }));
      return {
        as_of: asOf, group, dispositions,
        reports: rows.slice(0, limit).map(frictionReport),
        page: { cursor, limit, returned: Math.min(rows.length, limit), total: group.reports, next_cursor: rows.length > limit ? cursor + limit : null },
      };
    }
    const all = this.frictionGroups();
    const selected = opts.all ? all : all.filter((g) => g.needs_triage);
    const groups = selected.slice(cursor, cursor + limit);
    return {
      as_of: asOf, filter: opts.all ? 'all' : 'needs_triage',
      counts: { groups: all.length, needs_triage: all.filter((g) => g.needs_triage).length },
      groups,
      page: { cursor, limit, returned: groups.length, total: selected.length, next_cursor: cursor + limit < selected.length ? cursor + limit : null },
    };
  }

  /** The complete selection from one read snapshot, without the inbox's
   *  page limits. Only report text enters the draft, not attribution or links. */
  frictionIssueDraft(opts: { all?: boolean; group_key?: string }): string {
    return this.db.transaction(() => {
      const groups = this.frictionGroups(opts.group_key);
      if (opts.group_key && groups.length === 0) throw new HelmoError('No friction group ' + opts.group_key + '.');
      const selected = groups.filter((g) => opts.group_key || opts.all || g.needs_triage);
      const rows = this.db.prepare(
        'SELECT summary, subject, observation FROM friction_reports WHERE group_key = ? ORDER BY n DESC',
      );
      function* reports(group: string) {
        for (const row of rows.iterate(group) as Iterable<Pick<FrictionRow, 'summary' | 'subject' | 'observation'>>) {
          yield { ...row, observation: JSON.parse(row.observation) as FrictionReport['observation'] };
        }
      }
      return frictionIssueDraft(selected.map((g) => ({ kind: g.kind, reports: reports(g.group_key) })));
    })();
  }

  /** Link a group to an existing ticket, dismiss it, or promote it to a new
   *  ticket. Reports are never touched; each disposition is appended. Repeating
   *  the current disposition — above all a promotion — returns it rather than
   *  writing a second one, so a retried promotion never files a duplicate. */
  disposeFriction(actor: Actor, input: {
    group_key: string; action: FrictionDispositionAction; reason: string; ticket_id?: string;
    promote?: { title: string; workstream: string; type?: string; priority?: number; lane?: string; project?: string; body?: string };
  }): { group: FrictionGroup; disposition: FrictionDisposition; replayed: boolean; ticket?: Ticket } {
    validateActor(actor);
    const reason = input.reason?.trim() ?? '';
    if (!reason) throw new HelmoError('reason is required: say why, for whoever reads this group next.');
    rejectSwallowedMarkup({ reason });
    if (!this.frictionGroup(input.group_key)) throw new HelmoError(`No friction group ${input.group_key}.`);
    if (input.action === 'link' && !input.ticket_id) throw new HelmoError('link needs ticket_id: the existing ticket that already owns this problem.');
    if (input.action !== 'link' && input.ticket_id) throw new HelmoError(`${input.action} takes no ticket_id; ${input.action === 'promote' ? 'promotion files a new ticket' : 'dismissal names no owner'}. Use link to point at an existing ticket.`);
    if (input.action === 'promote' && (!input.promote?.title?.trim() || !input.promote?.workstream?.trim())) throw new HelmoError('promote needs promote.title and promote.workstream for the ticket it files.');
    if (input.action !== 'promote' && input.promote) throw new HelmoError(`promote details are only for action 'promote'.`);
    const linked = input.ticket_id ? this.getTicket(input.ticket_id).id : null;
    const current = () => this.frictionGroup(input.group_key)!;
    return this.db.transaction(() => {
      this.assertInstallationForWrite();
      this.refuseRetiredGeneration(actor);
      const latest = current().disposition;
      if (latest && input.action === 'promote' && latest.action === 'promote') {
        return { group: current(), disposition: latest, replayed: true, ticket: this.getTicket(latest.ticket_id!) };
      }
      if (latest && input.action !== 'promote' && latest.action === input.action && latest.ticket_id === linked && latest.reason === reason) {
        return { group: current(), disposition: latest, replayed: true };
      }
      let ticket: Ticket | undefined;
      if (input.action === 'promote') {
        const p = input.promote!;
        ticket = this.createTicket(actor, {
          title: p.title, workstream: p.workstream, type: p.type ?? 'build', labels: ['acct:estate'],
          ...(p.priority !== undefined ? { priority: p.priority } : {}),
          ...(p.lane ? { lane: p.lane } : {}), ...(p.project ? { project: p.project } : {}),
          body: this.frictionPromotionBody(input.group_key, reason, p.body),
        });
      }
      this.db.prepare('INSERT INTO friction_dispositions (group_key, action, ticket_id, reason, actor, at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(input.group_key, input.action, ticket?.id ?? linked, reason, JSON.stringify(actor), now());
      return { group: current(), disposition: current().disposition!, replayed: false, ...(ticket ? { ticket } : {}) };
    }).immediate();
  }

  private frictionPromotionBody(groupKey: string, reason: string, lead?: string): string {
    const g = this.frictionGroup(groupKey)!;
    const rows = this.db.prepare('SELECT * FROM friction_reports WHERE group_key = ? ORDER BY n DESC LIMIT 5').all(groupKey) as FrictionRow[];
    const known = (k: Known<string>) => (k.state === 'known' ? k.value : 'unknown');
    return [
      ...(lead?.trim() ? [lead.trim(), ''] : []),
      `Promoted from harness friction group \`${groupKey}\` (${g.kind}${g.subject ? `, subject "${g.subject}"` : ''}): ${g.reports} report(s) from ${g.launches} launch(es), ${g.first_reported_at} to ${g.last_reported_at}.`,
      `Why promoted: ${reason}`,
      '',
      `Newest ${rows.length} report(s); all of them are in \`helmo-cli friction --group ${groupKey}\`:`,
      ...rows.map(frictionReport).map((r) => {
        const text = r.observation.text.length > 600 ? `${r.observation.text.slice(0, 600)}…` : r.observation.text;
        return `- ${r.id} ${r.reported_at} by ${r.reporter.name}, launch ${known(r.launch)}, ticket ${known(r.ticket)} (launch claim ${known(r.launch_ticket)}): ${r.summary}\n  ${text.replace(/\n/g, '\n  ')}`;
      }),
    ].join('\n');
  }

  // ---------- operator notices ----------

  /** Tell the operator something, pinned to a ticket, until he says he has
   *  seen it. It appends no event and touches nothing on the ticket, so it
   *  cannot wake a worker or move a claim, readiness, hold or completion, and
   *  it may be raised on a closed ticket. A retry — the caller's key, or the
   *  same writer, ticket and words — returns the notice already stored. */
  raiseNotice(actor: Actor, input: NoticeRaiseInput): { notice: OperatorNotice; replayed: boolean } {
    validateActor(actor);
    const text = input.text?.trim() ?? '';
    if (!text) throw new HelmoError('text is required: the one thing the operator should know.');
    if (text.length > NOTICE_TEXT_MAX) throw new HelmoError(`text is ${text.length} characters; the limit is ${NOTICE_TEXT_MAX}. Say the fact and put the detail on the ticket.`);
    rejectSwallowedMarkup({ text });
    const ticketId = this.getTicket(input.ticket_id).id;
    const idemKey = input.idempotency_key?.trim()
      ? `caller:${actor.name}:${input.idempotency_key.trim()}`
      : `derived:${createHash('sha256').update(JSON.stringify([actor.name, actor.generation ?? null, ticketId, text])).digest('hex')}`;
    return this.db.transaction(() => {
      this.assertInstallationForWrite();
      this.refuseRetiredGeneration(actor);
      const prior = this.db.prepare(`${NOTICE_SELECT} WHERE o.idem_key = ?`).get(idemKey) as NoticeRow | undefined;
      if (prior) {
        if (prior.ticket_id !== ticketId || prior.text !== text) {
          throw new HelmoError(`notice_conflict: idempotency_key ${JSON.stringify(input.idempotency_key)} already names notice N-${prior.n} with different content. Repeat it exactly, or use a new key.`);
        }
        return { notice: operatorNotice(prior), replayed: true };
      }
      if (actor.generation) {
        const { c } = this.db.prepare('SELECT COUNT(*) AS c FROM operator_notices WHERE launch = ?').get(actor.generation) as { c: number };
        if (c >= NOTICE_PER_LAUNCH) throw new HelmoError(`This launch has already raised ${c} notices, the limit for one launch. Nothing was written; put the rest in one notice or on the ticket.`);
      }
      const r = this.db.prepare('INSERT INTO operator_notices (idem_key, ticket_id, text, raised_by, launch, raised_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(idemKey, ticketId, text, JSON.stringify(noticeActor(actor)), actor.generation ?? null, now());
      return { notice: this.operatorNotice(Number(r.lastInsertRowid))!, replayed: false };
    }).immediate();
  }

  /** Record that the operator has SEEN a notice. Never approval: it changes
   *  nothing on the ticket and grants nothing. One acknowledgment per notice;
   *  repeating it returns the one recorded. Who may write it is
   *  `acknowledgmentAuthority`'s, in notices.ts. */
  acknowledgeNotice(actor: Actor, input: { notice_id: string; relay?: NoticeRelay }): { notice: OperatorNotice; replayed: boolean } {
    validateActor(actor);
    const n = noticeNumber(input.notice_id);
    const authority = acknowledgmentAuthority(actor, input.relay, revLoopIteration(actor));
    if (input.relay) rejectSwallowedMarkup({ acknowledged_by: input.relay.acknowledged_by, where: input.relay.where });
    return this.db.transaction(() => {
      this.assertInstallationForWrite();
      this.refuseRetiredGeneration(actor);
      const current = this.operatorNotice(n);
      if (!current) throw new HelmoError(`No notice N-${n}.`);
      if (current.acknowledged) return { notice: current, replayed: true };
      this.db.prepare('INSERT INTO operator_notice_acks (notice_n, acknowledged_by, actor, relay, at) VALUES (?, ?, ?, ?, ?)')
        .run(n, authority.acknowledged_by, JSON.stringify(noticeActor(actor)), authority.relay ? JSON.stringify(authority.relay) : null, now());
      return { notice: this.operatorNotice(n)!, replayed: false };
    }).immediate();
  }

  operatorNotice(n: number): OperatorNotice | null {
    const row = this.db.prepare(`${NOTICE_SELECT} WHERE o.n = ?`).get(n) as NoticeRow | undefined;
    return row ? operatorNotice(row) : null;
  }

  /** The operator's notices, newest first: those still waiting to be seen by
   *  default, or every notice with `all`, or one ticket's with `ticket_id`.
   *  `open` is always the whole unacknowledged count, so a short page cannot
   *  read as a quiet record. */
  operatorNotices(opts: { all?: boolean; ticket_id?: string; cursor?: number; limit?: number } = {}) {
    const cursor = Math.max(0, opts.cursor ?? 0);
    const limit = Math.min(Math.max(1, opts.limit ?? NOTICE_PAGE), NOTICE_PAGE_MAX);
    const ticketId = opts.ticket_id ? this.getTicket(opts.ticket_id).id : null;
    const where = [
      ...(opts.all ? [] : ['a.n IS NULL']),
      ...(ticketId ? ['o.ticket_id = @ticketId'] : []),
    ];
    const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    const rows = this.db.prepare(`${NOTICE_SELECT}${clause} ORDER BY o.n DESC LIMIT @limit OFFSET @cursor`).all({ ticketId, limit: limit + 1, cursor }) as NoticeRow[];
    const { open } = this.db.prepare('SELECT COUNT(*) AS open FROM operator_notices o LEFT JOIN operator_notice_acks a ON a.notice_n = o.n WHERE a.n IS NULL').get() as { open: number };
    const { total } = this.db.prepare('SELECT COUNT(*) AS total FROM operator_notices').get() as { total: number };
    const notices = rows.slice(0, limit).map(operatorNotice);
    const titles = new Map<string, { title: string; status: Status }>();
    for (const notice of notices) {
      if (titles.has(notice.ticket_id)) continue;
      const row = this.db.prepare('SELECT title, status FROM tickets WHERE id = ?').get(notice.ticket_id) as { title: string; status: Status } | undefined;
      if (row) titles.set(notice.ticket_id, row);
    }
    return {
      as_of: now(), filter: opts.all ? 'all' : 'unacknowledged', ...(ticketId ? { ticket_id: ticketId } : {}),
      counts: { open, total },
      notices: notices.map((notice) => ({ ...notice, ticket: titles.get(notice.ticket_id) ?? null })),
      page: { cursor, limit, returned: notices.length, next_cursor: rows.length > limit ? cursor + limit : null },
    };
  }

  returnToHuman(actor: Actor, ticketId: string, q: QuestionInput): Ticket {
    validateActor(actor);
    const t = this.getTicket(ticketId);
    this.refuseForeignExecution(actor, t.id, 'Returning this work to the human');
    if (t.status !== 'open' && t.status !== 'in_progress') {
      throw new HelmoError(`${t.id} is ${t.status}; only open or in_progress tickets can be returned to the human.`);
    }
    for (const [field, v] of Object.entries({ situation: q.situation, question: q.question, recommendation: q.recommendation })) {
      if (!(v as string)?.trim()) {
        throw new HelmoError(`${field} is required. The human works these in batched meetings; an incomplete question wastes the attention Helmo exists to protect.`);
      }
    }
    if (typeof q.why_not_act !== 'string' || !q.why_not_act.trim()) {
      throw new HelmoError(`why_not_act is required. ${WHY_NOT_ACT_GUIDANCE}`);
    }
    // A recommendation can stand on its own. When choices really exist,
    // offer two or three, matching the choices the dashboard can present.
    const options = q.options ?? [];
    if (options.length === 1 || options.length > 3) {
      throw new HelmoError('options: give 2 or 3 genuinely equal choices, each {label, consequence} — or none at all. When your recommendation is the answer, leave options out and let it stand; do not manufacture alternatives to fill the field.');
    }
    for (const o of options) {
      if (!o.label?.trim() || !o.consequence?.trim()) throw new HelmoError('Every option needs both label and consequence (what happens if chosen, including cost/risk).');
    }
    rejectSwallowedMarkup({ situation: q.situation, question: q.question, recommendation: q.recommendation, why_not_act: q.why_not_act, if_unanswered: q.if_unanswered });
    // Normalised on the way in: every reader downstream sees an array.
    // The kind is explicit from the first write; a stored request without
    // one is a decision written before kinds existed.
    const { operation_manifest_id, resume_to_owner, ...question } = q;
    return this.db.transaction(() => {
      const stored: HumanRequest = { ...question, why_not_act: q.why_not_act.trim(), kind: 'decision', options, ...this.requestResumeOwner(t.id, resume_to_owner) };
      if (operation_manifest_id) {
        const manifestRow = this.db.prepare('SELECT manifest FROM workflow_manifests WHERE id = ?').get(operation_manifest_id) as { manifest: string } | undefined;
        const manifest = manifestRow ? JSON.parse(manifestRow.manifest) as WorkflowManifest : undefined;
        const superseded = this.db.prepare("SELECT 1 FROM workflow_manifests WHERE json_extract(manifest, '$.supersedes_manifest_id') = ?").get(operation_manifest_id);
        const coveredSyntheticTest = manifest?.operation
          && manifest.operation.is_test === true
          && manifest.operation.recipient_in_registry === true
          && manifest.operation.data_class === 'synthetic'
          && manifest.operation.visibility === 'private'
          && manifest.operation.cost === 'none'
          && manifest.operation.effect === 'non_destructive';
        if (manifest?.kind === 'operation' && coveredSyntheticTest && !superseded) {
          const requirementRows = this.db.prepare("SELECT requirement FROM workflow_requirements WHERE json_extract(requirement, '$.subject_manifest_id') = ? ORDER BY id").all(operation_manifest_id) as { requirement: string }[];
          for (const requirementRow of requirementRows) {
            const requirement = JSON.parse(requirementRow.requirement) as WorkflowRequirement;
            if (requirement.scope !== 'test_authority') continue;
            const decisions = this.db.prepare('SELECT decision FROM workflow_decisions WHERE requirement_id = ? AND manifest_id = ? ORDER BY rowid')
              .all(requirement.id, operation_manifest_id).map((row) => JSON.parse((row as { decision: string }).decision) as WorkflowDecision);
            const revoked = new Set(decisions.filter((decision) => decision.verdict === 'revocation').map((decision) => decision.revokes_decision_id));
            const standing = decisions.filter((decision) => decision.verdict !== 'revocation' && !revoked.has(decision.id)).at(-1);
            if (standing && standing.verdict !== 'fail') {
              const ts = now();
              this.append(ts, t.id, 'human_return_covered', actor, { operation_manifest_id, requirement_id: requirement.id, decision_id: standing.id, operation: manifest.operation });
              return this.getTicket(t.id);
            }
          }
        }
      }
      // Check inside the transaction: an answer can land after the caller's
      // last read, making this an already answered request.
      const already = this.answeredAsks(t.id).get(questionFingerprint(stored));
      if (already) {
        const said = already.answer.answer.replace(/\s+/g, ' ').trim();
        throw new HelmoError(
          `${t.id} has already had this exact ask answered — ${already.by} answered it at ${already.at}: "${said.length > 200 ? `${said.slice(0, 200)}…` : said}"${already.answer.chosen_option ? ` (chose: ${already.answer.chosen_option})` : ''}. Read it with helmo_get_ticket (last_answer) and act on it; asking again spends a meeting slot on a decision already made. If you do still need the human, say what is new: a situation that accounts for that answer and names what it left open. A byte-identical re-ask is the signature of a session that did not see the answer land, not of a second question.`,
        );
      }
      const prior = this.priorDecision(t.id, stored);
      if (prior) {
        const said = prior.answer.answer.replace(/\s+/g, ' ').trim();
        throw new HelmoError(
          `${t.id} repeats an ask whose answer is already recorded on ${prior.ticket} — ${prior.by} answered it at ${prior.at}: "${said.length > 200 ? `${said.slice(0, 200)}…` : said}"${prior.answer.chosen_option ? ` (chose: ${prior.answer.chosen_option})` : ''}. Read it with helmo_get_ticket on ${prior.ticket} and act on it. If something has changed since — a condition, a resource, an action — say so in the situation; that is a new ask and reaches the human.`,
        );
      }
      const ts = now();
      this.append(ts, t.id, 'returned', actor, { ...stored, outcome_owner: t.assignee } as unknown as Record<string, unknown>);
      this.db
        .prepare("UPDATE tickets SET status = 'awaiting_human', assignee = NULL, question = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(stored), ts, t.id);
      this.endExecution(t.id, 'returned_to_human', ts);
      return this.getTicket(t.id);
    }).immediate();
  }

  withdrawHumanReturn(actor: Actor, ticketId: string, expectQuestion: string, recoveryOwner: string, reason: string): Ticket {
    validateActor(actor);
    if (actor.kind === 'human') throw new HelmoError('A human decision is recorded with helmo_answer_ticket, not as an agent withdrawal.');
    if (!expectQuestion?.trim()) throw new HelmoError('question_fingerprint is required so a stale withdrawal cannot replace a newer ask.');
    if (!recoveryOwner?.trim()) throw new HelmoError('recovery_owner is required: do not withdraw work unless a live coordinator can receive it.');
    if (!reason?.trim()) throw new HelmoError('reason is required: record why the ask was mistaken and what preparation resumes.');
    rejectSwallowedMarkup({ recovery_owner: recoveryOwner, reason });
    return this.db.transaction(() => {
      const cur = this.getTicket(ticketId);
      if (pendingFingerprint(cur) !== expectQuestion) {
        throw new HelmoError(`${cur.id} is no longer asking the expected question or action — reload before withdrawing it; a real answer, completed action, or replacement request wins.`);
      }
      const owner = recoveryOwner.trim();
      const cutoff = new Date(Date.now() - SILENT_ASSIGNEE_HOURS * 3_600_000).toISOString();
      const recentOwnerEvent = this.db.prepare(
        `SELECT 1 AS found FROM events
         WHERE json_extract(actor, '$.name') = ?
           AND json_extract(actor, '$.kind') != 'human'
           AND ts >= ?
         ORDER BY seq DESC LIMIT 1`,
      ).get(owner, cutoff) as { found: number } | undefined;
      const callerIsOwner = actor.name === owner && actor.kind !== 'human';
      const ownerIsLive = Boolean(recentOwnerEvent);
      if (!callerIsOwner && !ownerIsLive) {
        throw new HelmoError(`recovery_owner '${owner}' is not an available agent or orchestrator: it has no non-human Helmo activity in the last ${SILENT_ASSIGNEE_HOURS / 24} days. Leave the question intact until a live owner can receive the work.`);
      }
      const returned = this.db.prepare("SELECT payload FROM events WHERE ticket_id = ? AND event_type = 'returned' ORDER BY seq DESC LIMIT 1").get(cur.id) as { payload: string } | undefined;
      const outcomeOwner = returned ? (JSON.parse(returned.payload)['outcome_owner'] as string | null | undefined) ?? null : null;
      const ts = now();
      this.append(ts, cur.id, 'return_withdrawn', actor, {
        question_fingerprint: expectQuestion, reason, recovery_owner: owner, outcome_owner: outcomeOwner,
      });
      this.db.prepare("UPDATE tickets SET status = 'open', assignee = ?, question = NULL, updated_at = ? WHERE id = ?")
        .run(owner, ts, cur.id);
      return this.getTicket(cur.id);
    }).immediate();
  }

  /** `expectQuestion` is the fingerprint of the ask the answerer was looking at
   *  (`presentation.ts` `questionFingerprint`). It is checked INSIDE the write
   *  transaction, because the gap between drawing a card and clicking it is
   *  long enough for another session to answer the ticket and the agent to
   *  return a fresh question — and consent belongs to the ask it was given
   *  for, not to the ticket id. */
  answerTicket(actor: Actor, ticketId: string, a: Answer, expectQuestion?: string): Ticket {
    validateActor(actor);
    // Attended relays can record a human answer. An unattended loop must
    // withdraw a mistaken escalation rather than answering on the human's behalf.
    if (revLoopIteration(actor)) {
      throw new HelmoError(
        `A Rev loop iteration cannot answer ${ticketId}: an answer records the human's decision, and nothing downstream can tell yours from his. If the ask was mistaken, duplicated, or already decided, withdraw it with helmo_withdraw_human_return — that hands the work to a live owner, and you can park it from there with a note and not_before. If the ask stands, leave it and take other work; notes and evidence are still open to you. If you are carrying something he actually said, record it from an attended session, where the record shows a person was present.`,
      );
    }
    const t = this.getTicket(ticketId);
    if (t.status !== 'awaiting_human') {
      throw new HelmoError(`${t.id} is ${t.status}, not awaiting_human — there is no pending question to answer.`);
    }
    // The whole point of separating the kinds: an action is not
    // answered, it is done. Letting this through would write question = NULL
    // and silently discard the action request.
    if (t.action) {
      throw new HelmoError(
        `${t.id} is asking the human to DO something, not to decide it: "${t.action.action}". There is no answer to record. When they have done it, record that with helmo_report_action; a completed action is not permission and does not close the ticket.`,
      );
    }
    if (!a.answer?.trim()) throw new HelmoError('answer is required: the decision plus the human\'s reasoning and any new constraints.');
    rejectSwallowedMarkup({ answer: a.answer });
    const resolution = a.resolution ?? 'resume';
    return this.db.transaction(() => {
      const ts = now();
      if (expectQuestion !== undefined) {
        const cur = this.getTicket(t.id);
        if (cur.status !== 'awaiting_human' || !cur.question || questionFingerprint(cur.question) !== expectQuestion) {
          throw new HelmoError(`${t.id} is no longer asking what was on screen — reload and read the current question before answering.`);
        }
      }
      const assignee = resolution === 'resume' ? t.question?.resume_assignee ?? this.workstreamSeat(t.workstream) : null;
      if (resolution === 'resume' && t.workflow_attempt_id) this.admitWorkflow(t.id, t.workflow_attempt_id, 'answer_resume');
      if (resolution !== 'resume') this.refuseQuarantinedWorkflowMutation(t.id, `answer_${resolution}`);
      // An answer completes the one operator interaction represented by both
      // legacy shapes. Other gates are independent columns/links and
      // remain, as does a current release handoff's own sitting.
      const clearSitting = resolution === 'resume' && t.needs_human && !t.release_handoff?.current;
      this.append(ts, t.id, 'answered', actor, { ...a, resolution, assignee, clear_sitting: clearSitting } as unknown as Record<string, unknown>);
      if (resolution === 'resume') {
        this.resumeAnswered(t.id, assignee, clearSitting, ts);
      } else {
        this.db
          .prepare('UPDATE tickets SET status = ?, assignee = NULL, question = NULL, updated_at = ?, closed_at = ? WHERE id = ?')
          .run(resolution, ts, ts, t.id);
      }
      return this.getTicket(t.id);
    }).immediate();
  }

  /** Ask the human to DO something. The same axis as a question —
   *  `awaiting_human`, claim released, nobody working it — because that is what
   *  a pending request is. What differs is the response: an action comes back
   *  through `reportAction`, never through an answer, so a completed action can
   *  never be recorded as permission.
   *
   *  Require a reason the caller cannot perform the action. If the caller
   *  can do it with permission, return a decision instead. */
  private requestResumeOwner(ticketId: string, enabled?: boolean): { resume_assignee?: string } {
    if (!enabled) return {};
    const owner = this.getTicket(ticketId).assignee;
    if (!owner) throw new HelmoError('resume_to_owner needs an assigned ticket so the response has a named owner.');
    return { resume_assignee: owner };
  }

  requestAction(actor: Actor, ticketId: string, r: ActionRequestInput): Ticket {
    validateActor(actor);
    const t = this.getTicket(ticketId);
    this.refuseForeignExecution(actor, t.id, 'Returning this work to the human');
    if (t.status !== 'open' && t.status !== 'in_progress') {
      throw new HelmoError(`${t.id} is ${t.status}; only open or in_progress tickets can be handed an action for the human.`);
    }
    if (!r.situation?.trim()) {
      throw new HelmoError('situation is required: what you were doing and where it stands, for someone who has not read the ticket.');
    }
    if (!r.action?.trim()) {
      throw new HelmoError('action is required: what the human does, concretely enough to act on without opening the ticket, and roughly what it costs them.');
    }
    if (!r.why_human?.trim()) {
      throw new HelmoError(
        'why_human is required: say why this needs the human\'s own hands rather than yours. If an agent could do it and you only want it approved first, this is a decision, not an action — return it with helmo_return_to_human and let them answer it.',
      );
    }
    rejectSwallowedMarkup({ situation: r.situation, action: r.action, why_human: r.why_human, if_unanswered: r.if_unanswered });
    const { resume_to_owner, ...action } = r;
    return this.db.transaction(() => {
      const stored: { kind: 'action' } & ActionRequest = { ...action, kind: 'action', ...this.requestResumeOwner(t.id, resume_to_owner) };
      // The same guard the re-ask has, for the same reason: a session
      // that did not see the report land would otherwise put a job the human
      // has already done back on their dashboard.
      const already = this.actedRequests(t.id).get(actionFingerprint(stored));
      if (already) {
        const said = already.report.did.replace(/\s+/g, ' ').trim();
        throw new HelmoError(
          `${t.id} has already had this exact action reported done — ${already.by} recorded it at ${already.at}: "${said.length > 200 ? `${said.slice(0, 200)}…` : said}". Read it with helmo_get_ticket and act on it. If something about it did not work, say what: an action that accounts for what they already did and names what is still missing.`,
        );
      }
      const ts = now();
      this.append(ts, t.id, 'returned', actor, stored as unknown as Record<string, unknown>);
      this.db
        .prepare("UPDATE tickets SET status = 'awaiting_human', assignee = NULL, question = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(stored), ts, t.id);
      this.endExecution(t.id, 'returned_to_human', ts);
      return this.getTicket(t.id);
    }).immediate();
  }

  /** The human reporting that they did it. This resumes the work and does
   *  nothing else: there is no resolution to pass and no option to choose, so
   *  it cannot close a ticket, cannot grant anything, and is not the agent's
   *  later verification that the action worked. Those are three separate
   *  records, and this signature is what keeps them from collapsing into one.
   *
   *  `expectRequest` is the fingerprint of the request the reporter was looking
   *  at, checked inside the write transaction for the same reason the answer's
   *  is: consent belongs to the request it was given for, not to the
   *  ticket id. */
  reportAction(actor: Actor, ticketId: string, report: ActionReport, expectRequest?: string): Ticket {
    validateActor(actor);
    const t = this.getTicket(ticketId);
    if (t.status !== 'awaiting_human') {
      throw new HelmoError(`${t.id} is ${t.status}, not awaiting_human — there is no pending action to report.`);
    }
    if (t.question) {
      throw new HelmoError(
        `${t.id} is asking the human to DECIDE something, not to do it: "${t.question.question}". Record what they said with helmo_answer_ticket, quoting their reasoning.`,
      );
    }
    if (!report.did?.trim()) {
      throw new HelmoError('did is required: what the human actually did, in their own words. "Done" tells the next session nothing about what state the world is in now.');
    }
    rejectSwallowedMarkup({ did: report.did });
    return this.db.transaction(() => {
      const ts = now();
      if (expectRequest !== undefined) {
        const cur = this.getTicket(t.id);
        if (cur.status !== 'awaiting_human' || !cur.action || actionFingerprint(cur.action) !== expectRequest) {
          throw new HelmoError(`${t.id} is no longer asking for what was on screen — reload and read the current request before reporting it done.`);
        }
      }
      const assignee = t.action?.resume_assignee ?? this.workstreamSeat(t.workstream);
      if (t.workflow_attempt_id) this.admitWorkflow(t.id, t.workflow_attempt_id, 'action_resume');
      this.append(ts, t.id, 'acted', actor, { did: report.did, assignee } as unknown as Record<string, unknown>);
      this.db.prepare("UPDATE tickets SET status = 'open', assignee = ?, question = NULL, updated_at = ? WHERE id = ?").run(assignee, ts, t.id);
      return this.getTicket(t.id);
    }).immediate();
  }

  /** Actions on this ticket that have been reported done, by fingerprint. The
   *  action half of `answeredAsks`, kept separate because a report is not an
   *  answer and has no resolution or chosen option to carry. */
  actedRequests(ticketId: string): Map<string, { report: ActionReport; at: string; by: string }> {
    const rows = this.db
      .prepare("SELECT event_type, actor, payload, ts FROM events WHERE ticket_id = ? AND event_type IN ('returned', 'acted') ORDER BY seq")
      .all(ticketId) as { event_type: string; actor: string; payload: string; ts: string }[];
    const done = new Map<string, { report: ActionReport; at: string; by: string }>();
    let pending: string | null = null;
    for (const r of rows) {
      if (r.event_type === 'returned') {
        const req = JSON.parse(r.payload) as HumanRequest;
        // Belt-and-braces, and known to be unreachable: a decision return
        // cannot be followed by an `acted`, because `reportAction` refuses a
        // pending decision and `requestAction` refuses an awaiting_human
        // ticket. The refusals are the guard; this clear only means that if
        // one ever stops holding, a report is dropped rather than recorded
        // against the wrong request. No test covers it — nothing legal gets
        // here.
        pending = req.kind === 'action' ? actionFingerprint(req) : null;
      } else if (pending) {
        done.set(pending, { report: JSON.parse(r.payload) as ActionReport, at: r.ts, by: (JSON.parse(r.actor) as Actor).name });
        pending = null;
      }
    }
    return done;
  }

  linkTickets(actor: Actor, fromId: string, toId: string, type: DepType, action: 'add' | 'remove'): void {
    validateActor(actor);
    type = canonicalDep(type);
    this.getTicket(fromId);
    this.getTicket(toId);
    if (fromId === toId) throw new HelmoError('A ticket cannot link to itself.');
    this.db.transaction(() => {
      const ts = now();
      if (type === 'parent') this.refuseQuarantinedWorkflowMutation(fromId, action === 'add' ? 'reparent' : 'unparent');
      if (action === 'add') {
        this.checkNoBlocksCycle(fromId, toId, type);
        this.append(ts, fromId, 'linked', actor, { to: toId, type });
        this.applyLinked(fromId, toId, type, true);
        this.inheritProjectOnLink(ts, actor, fromId, toId, type);
      } else {
        this.append(ts, fromId, 'unlinked', actor, { to: toId, type });
        this.applyLinked(fromId, toId, type, false);
      }
      this.db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(ts, fromId);
    }).immediate();
  }

  /** Project inheritance on a new link. A ticket made a subtask of
   *  in-flight work, or one that in-flight work now waits on, supports that
   *  work: with no project of its own it takes the supported ticket's, as an
   *  ordinary recorded update. A ticket that already has a project keeps it,
   *  so a link can never relabel unrelated work. */
  private inheritProjectOnLink(ts: string, actor: Actor, fromId: string, toId: string, type: DepType): void {
    const pair = type === 'parent' ? { child: fromId, source: toId } : type === 'blocks' ? { child: toId, source: fromId } : null;
    if (!pair) return;
    const child = this.getTicket(pair.child);
    const source = this.getTicket(pair.source);
    if (child.project || !source.project || child.status === 'done' || child.status === 'cancelled') return;
    const payload = {
      diffs: { project: { from: null, to: source.project } },
      note: `Took project ${source.project} from ${source.id}, the ${type === 'parent' ? 'parent' : 'blocked'} ticket it supports, so it runs under the same Ship Next item.`,
    };
    const seq = this.append(ts, child.id, 'updated', actor, payload);
    this.applyUpdated(ts, child.id, payload, seq);
  }

  // ---------- rebuild (the invariant) ----------

  /** Reconstruct tickets + deps purely from the event log. Used by tests to enforce
   *  that materialized state is always derivable from events. */
  rebuild(): void {
    this.db.transaction(() => {
      // Claim state is deliberately not event-derived: it is the live worker
      // lease and generation fence layered over the replayable ticket record.
      // Deferring the foreign keys keeps claims for tickets replay recreates;
      // the final prune drops only claims whose ticket was a non-event orphan.
      this.db.pragma('defer_foreign_keys = ON');
      this.db.exec('DELETE FROM tickets; DELETE FROM deps; DELETE FROM workstreams; DELETE FROM hygiene_dispositions; DELETE FROM notice;');
      const rows = this.db.prepare('SELECT * FROM events ORDER BY seq').all() as Record<string, unknown>[];
      for (const row of rows) {
        const ev = rowToEvent(row);
        switch (ev.event_type) {
          case 'workstream_set':
            this.applyWorkstreamSet(ev.ts, ev.payload);
            break;
          case 'workstream_renamed':
            this.applyWorkstreamRenamed(ev.payload);
            break;
          case 'notice_set':
            this.applyNoticeSet(ev.ts, ev.payload);
            break;
          case 'product_completed':
            this.invalidateReleaseHandoffs(ev.ticket_id, `product completion moved at event ${ev.seq}`);
            break;
          case 'acceptance_verdict':
          case 'acceptance_judgment':
            this.invalidateReleaseHandoffs(ev.ticket_id, `acceptance verdict moved at event ${ev.seq}`);
            break;
          case 'focused_fix_requested':
            // Read directly from the event log. It is not a verdict.
            break;
          case 'release_handoff_recorded':
            this.applyReleaseHandoff(ev.ts, ev.ticket_id, ev.actor, ev.payload, ev.seq);
            break;
          case 'created':
            this.applyCreated(ev.ts, ev.payload);
            break;
          case 'updated':
            this.applyUpdated(ev.ts, ev.ticket_id, ev.payload, ev.seq);
            break;
          case 'returned': {
            const { outcome_owner: _outcomeOwner, ...request } = ev.payload;
            this.db
              .prepare("UPDATE tickets SET status = 'awaiting_human', assignee = NULL, question = ?, updated_at = ? WHERE id = ?")
              .run(JSON.stringify(request), ev.ts, ev.ticket_id);
            break;
          }
          case 'answered': {
            const res = (ev.payload['resolution'] as string) ?? 'resume';
            if (res === 'resume') {
              // Historical answer events predate the explicit bit. They
              // still complete a legacy combined question/sitting interaction,
              // unless the sitting belongs to a current release handoff.
              const bit = ev.payload['clear_sitting'];
              const clearSitting = bit === undefined ? !this.getTicket(ev.ticket_id).release_handoff?.current : Boolean(bit);
              this.resumeAnswered(ev.ticket_id, (ev.payload['assignee'] as string | null) ?? null, clearSitting, ev.ts);
            } else {
              this.db
                .prepare('UPDATE tickets SET status = ?, assignee = NULL, question = NULL, updated_at = ?, closed_at = ? WHERE id = ?')
                .run(res, ev.ts, ev.ts, ev.ticket_id);
            }
            break;
          }
          case 'acted':
            this.db.prepare("UPDATE tickets SET status = 'open', assignee = ?, question = NULL, updated_at = ? WHERE id = ?")
              .run(ev.payload['assignee'] ?? null, ev.ts, ev.ticket_id);
            break;
          case 'return_withdrawn':
            this.db.prepare("UPDATE tickets SET status = 'open', assignee = ?, question = NULL, updated_at = ? WHERE id = ?")
              .run(ev.payload['recovery_owner'], ev.ts, ev.ticket_id);
            break;
          case 'spend':
            this.applySpend(ev.ticket_id, ev.payload);
            break;
          case 'hygiene_disposed':
            this.applyHygieneDisposed(ev.ts, ev.ticket_id, ev.actor, ev.payload);
            break;
          // `linkTickets` stamps the FROM ticket's updated_at after the edge;
          // replaying the edge alone left the row behind whenever a link was
          // the last write a ticket saw. `createTicket`'s own deps
          // share the created event's ts, so stamping there changes nothing.
          case 'linked':
            this.applyLinked(ev.ticket_id, ev.payload['to'] as string, ev.payload['type'] as DepType, true);
            this.db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(ev.ts, ev.ticket_id);
            break;
          case 'unlinked':
            this.applyLinked(ev.ticket_id, ev.payload['to'] as string, ev.payload['type'] as DepType, false);
            this.db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(ev.ts, ev.ticket_id);
            break;
        }
      }
      this.db.exec(`
        DELETE FROM launch_claims WHERE ticket_id NOT IN (SELECT id FROM tickets);
        DELETE FROM execution_claims WHERE ticket_id NOT IN (SELECT id FROM tickets);
      `);
    }).immediate();
  }

  dumpState(): { tickets: Ticket[]; deps: Dep[]; workstreams: Workstream[]; dispositions: Record<string, unknown>[]; notice: Notice | null } {
    const tickets = (this.db.prepare('SELECT * FROM tickets ORDER BY id').all() as Record<string, unknown>[]).map(rowToTicket);
    const deps = this.db.prepare('SELECT * FROM deps ORDER BY from_id, to_id, type').all() as Dep[];
    const workstreams = this.db.prepare('SELECT * FROM workstreams ORDER BY name').all() as Workstream[];
    const dispositions = this.db.prepare('SELECT * FROM hygiene_dispositions ORDER BY check_name, ticket_id').all() as Record<string, unknown>[];
    return { tickets, deps, workstreams, dispositions, notice: this.getNotice() };
  }

  /** Remove a ticket row that Helmo never created.
   *
   *  The ONLY rows this will touch are ones with no events at all. That is the
   *  whole safety property: this store's invariant is that tickets are a
   *  materialized view of the event log, so a row with no events is not a
   *  ticket — it is a write that came from outside, and removing it takes
   *  nothing away from the log, which never knew about it. A row with even one
   *  event has history, and history is not deleted here at any bar.
   *
   *  Returns the removed row so the caller can record it. */
  purgeOrphan(ticketId: string): Record<string, unknown> {
    const row = this.db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId) as Record<string, unknown> | undefined;
    if (!row) throw new HelmoError(`${ticketId} does not exist.`);
    const events = (this.db.prepare('SELECT COUNT(*) AS n FROM events WHERE ticket_id = ?').get(ticketId) as { n: number }).n;
    if (events > 0) {
      throw new HelmoError(
        `${ticketId} has ${events} event(s) — it is a real ticket with history, not an orphan row. This command only removes rows the event log has never heard of. Cancel it instead.`,
      );
    }
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM deps WHERE from_id = ? OR to_id = ?').run(ticketId, ticketId);
      this.db.prepare('DELETE FROM hygiene_dispositions WHERE ticket_id = ?').run(ticketId);
      this.db.prepare('DELETE FROM tickets WHERE id = ?').run(ticketId);
    })();
    return row;
  }

  // ---------- internals ----------

  /** Mint the next ticket id.
   *
   *  The counter alone used to be trusted, which made a single id it had
   *  already issued unrecoverable: the INSERT collides, the transaction rolls
   *  back, the counter rolls back with it, and the SAME id is minted forever.
   *  Every write blocks — and because `wake-check` materializes due recurring
   *  instances, so does every harness poll.
   *
   *  So the table gets a vote. The counter can only ever move forward past the
   *  highest id that exists, which recovers from drift in one step and cannot
   *  loop. A counter found behind the table is an anomaly, not routine: it
   *  says a row exists that this method never issued, so it is reported to
   *  stderr and surfaced by the `orphan_ticket` hygiene check. */
  private mintId(): string {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'next_id'").get() as { value: string } | undefined;
    const counter = row ? parseInt(row.value, 10) : 1;
    const maxRow = this.db
      .prepare("SELECT MAX(CAST(SUBSTR(id, 3) AS INTEGER)) AS m FROM tickets WHERE id LIKE 'H-%'")
      .get() as { m: number | null } | undefined;
    const floor = (maxRow?.m ?? 0) + 1;
    const n = Math.max(Number.isFinite(counter) ? counter : 1, floor);
    if (n !== counter) {
      console.error(
        `helmo: next_id was ${counter} but H-${floor - 1} already exists — advancing to H-${n}. ` +
          `A ticket row was created that Helmo did not mint; run 'helmo-cli hygiene' for the orphan_ticket check.`,
      );
    }
    this.db.prepare("INSERT INTO meta (key, value) VALUES ('next_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(n + 1));
    return `H-${n}`;
  }

  private append(ts: string, ticketId: string, type: string, actor: Actor, payload: Record<string, unknown>): number {
    this.assertInstallationForWrite();
    // Every write path ends here, so an ended launch is fenced even on a
    // route that has no reason of its own to check.
    this.refuseRetiredGeneration(actor);
    const marks = revLoopIteration(actor) && type !== 'spend' && /^H-\d+$/.test(ticketId) ? this.openMeetings(actor.name) : [];
    if (marks.length) {
      const subject = this.db.prepare('SELECT project, labels FROM tickets WHERE id = ?').get(ticketId) as
        { project: string | null; labels: string } | undefined;
      this.refuseMeetingWrite(marks, { id: ticketId, project: subject?.project, labels: subject ? JSON.parse(subject.labels) : undefined });
      if ((type === 'linked' || type === 'unlinked') && typeof payload.to === 'string') {
        const to = this.db.prepare('SELECT id, project, labels FROM tickets WHERE id = ?').get(payload.to) as
          { id: string; project: string | null; labels: string } | undefined;
        if (to) this.refuseMeetingWrite(marks, { ...to, labels: JSON.parse(to.labels) });
      }
      const diffs = payload.diffs as { project?: { to: string }; labels?: { to: string[] } } | undefined;
      if (type === 'created' || diffs?.project || diffs?.labels) {
        this.refuseMeetingWrite(marks, { id: ticketId, project: (payload.project as string | undefined) ?? diffs?.project?.to,
          labels: (payload.labels as string[] | undefined) ?? diffs?.labels?.to });
      }
    }
    const result = this.db
      .prepare('INSERT INTO events (ts, ticket_id, event_type, actor, payload) VALUES (?, ?, ?, ?, ?)')
      .run(ts, ticketId, type, JSON.stringify(actor), JSON.stringify(payload));
    return Number(result.lastInsertRowid);
  }

  private assertInstallationForWrite(): void {
    if (!this.installation) return;
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'installation_name'").get() as { value: string } | undefined;
    if (row && !namesInstallation(this.installation, row.value)) {
      throw new HelmoError(
        `Installation target UNCLEAR: process names '${this.installation.label}', but this store belongs to '${row.value}'. Nothing was written. Point HELMO_HOME or HELMO_DB at the intended installation.`,
      );
    }
    if (!row && this.installation.source !== 'derived') {
      this.db.prepare("INSERT INTO meta (key, value) VALUES ('installation_name', ?)").run(this.installation.label);
    }
  }

  private resumeAnswered(id: string, assignee: string | null, clearSitting: boolean, ts: string): void {
    const clear = clearSitting ? 1 : 0;
    this.db.prepare(
      `UPDATE tickets SET status = 'open', assignee = ?, question = NULL,
         needs_human = CASE WHEN ? THEN 0 ELSE needs_human END,
         sitting = CASE WHEN ? THEN NULL ELSE sitting END,
         sitting_with = CASE WHEN ? THEN NULL ELSE sitting_with END,
         updated_at = ? WHERE id = ?`,
    ).run(assignee, clear, clear, clear, ts, id);
  }

  // The seat alone. getWorkstreamInfo also sums the stream's spend over every
  // ticket in it, and every create and handoff asks for the seat, so a separate lookup
  // keeps those writes independent of the size of the stream.
  private workstreamSeat(name: string): string | null {
    const row = this.db.prepare('SELECT seat FROM workstreams WHERE name = ?').get(name) as { seat: string | null } | undefined;
    return row?.seat ?? null;
  }

  private applyReleaseHandoff(ts: string, ticketId: string, actor: Actor, payload: Record<string, unknown>, seq: number): void {
    const projection: ReleaseHandoff = {
      ...(payload as unknown as Omit<ReleaseHandoff, 'seq' | 'ts' | 'actor' | 'current' | 'stale_reason'>),
      seq, ts, actor, current: true, stale_reason: null,
    };
    this.db.prepare(
      `UPDATE tickets SET release_handoff = ?, needs_human = 1, sitting = ?, sitting_with = ?, updated_at = ? WHERE id = ?`,
    ).run(JSON.stringify(projection), projection.decision, projection.sitting_with, ts, ticketId);
  }

  private invalidateReleaseHandoffs(acceptanceTicket: string, reason: string): void {
    const rows = this.db.prepare(
      `SELECT id, release_handoff FROM tickets
       WHERE release_handoff IS NOT NULL AND json_extract(release_handoff, '$.current') = 1
         AND (json_extract(release_handoff, '$.technical_ticket') = ? OR json_extract(release_handoff, '$.clearance_ticket') = ?)`,
    ).all(acceptanceTicket, acceptanceTicket) as { id: string; release_handoff: string }[];
    for (const row of rows) {
      const handoff = JSON.parse(row.release_handoff) as ReleaseHandoff;
      handoff.current = false;
      handoff.stale_reason = reason;
      this.db.prepare('UPDATE tickets SET release_handoff = ?, needs_human = 0, sitting = NULL, sitting_with = NULL WHERE id = ?')
        .run(JSON.stringify(handoff), row.id);
    }
  }

  private applyCreated(ts: string, p: Record<string, unknown>): void {
    this.db
      .prepare(
        `INSERT INTO tickets (id, title, body, workstream, project, type, labels, status, priority, assignee, schedule, not_before, needs_human, sitting, sitting_with, lane, workflow_attempt_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        p['id'], p['title'], p['body'], p['workstream'], p['project'] ?? null, p['type'],
        JSON.stringify(p['labels'] ?? []), p['status'] ?? 'open', p['priority'] ?? 2, p['assignee'] ?? null,
        p['schedule'] ?? null, p['not_before'] ?? null, p['needs_human'] ? 1 : 0, p['sitting'] ?? null, p['sitting_with'] ?? null,
        p['lane'] ?? null, p['workflow_attempt_id'] ?? null, ts, ts,
      );
  }

  private applyUpdated(ts: string, id: string, payload: Record<string, unknown>, seq?: number): void {
    const diffs = (payload['diffs'] ?? {}) as Record<string, { from: unknown; to: unknown }>;
    const sets: string[] = ['updated_at = ?'];
    const params: unknown[] = [ts];
    const jsonFields = new Set(['labels', 'evidence']);
    for (const [field, d] of Object.entries(diffs)) {
      if (!['title', 'body', 'workstream', 'project', 'type', 'labels', 'status', 'priority', 'assignee', 'evidence', 'confidence', 'uncertainty_note', 'blast_radius', 'not_before', 'needs_human', 'sitting', 'sitting_with', 'lane', 'capacity_hold', 'obstacle', 'completion_account', 'brief'].includes(field)) continue;
      sets.push(`${field} = ?`);
      params.push(
        field === 'needs_human'
          ? (d.to ? 1 : 0)
          : jsonFields.has(field) || field === 'capacity_hold' || field === 'obstacle' || field === 'completion_account' || field === 'brief'
            ? (d.to === null ? null : JSON.stringify(d.to))
            : (d.to as never),
      );
    }
    const status = diffs['status']?.to as string | undefined;
    if (status === 'done' || status === 'cancelled') { sets.push('closed_at = ?'); params.push(ts); }
    const tokens = payload['tokens'] as number | undefined;
    if (tokens) { sets.push('tokens_total = tokens_total + ?'); params.push(tokens); }
    const cost = payload['cost_usd'] as number | undefined;
    if (cost) { sets.push('cost_usd_total = cost_usd_total + ?'); params.push(cost); }
    params.push(id);
    this.db.prepare(`UPDATE tickets SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    if (diffs['needs_human']?.to === false && seq !== undefined) {
      const row = this.db.prepare('SELECT release_handoff FROM tickets WHERE id = ?').get(id) as { release_handoff: string | null } | undefined;
      if (row?.release_handoff) {
        const handoff = JSON.parse(row.release_handoff) as ReleaseHandoff;
        if (handoff.current) {
          handoff.current = false;
          handoff.stale_reason = `sitting cleared at event ${seq}`;
          this.db.prepare('UPDATE tickets SET release_handoff = ? WHERE id = ?').run(JSON.stringify(handoff), id);
        }
      }
    }
  }

  private applySpend(id: string, payload: Record<string, unknown>): void {
    const sets: string[] = [];
    const params: unknown[] = [];
    const tokens = payload['tokens'] as number | undefined;
    if (tokens) { sets.push('tokens_total = tokens_total + ?'); params.push(tokens); }
    const cost = payload['cost_usd'] as number | undefined;
    if (cost) { sets.push('cost_usd_total = cost_usd_total + ?'); params.push(cost); }
    if (!sets.length) return;
    params.push(id);
    this.db.prepare(`UPDATE tickets SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }

  private applyHygieneDisposed(ts: string, ticketId: string, actor: Actor, p: Record<string, unknown>): void {
    // A live spend acknowledgement replaces the one it outgrew, so
    // the row always carries the figure the current judgment answered for.
    // Terminal dispositions carry no figure and, being append-once, never
    // reach the update arm.
    this.db
      .prepare(
        `INSERT INTO hygiene_dispositions (check_name, ticket_id, actor, reason, ts, at_cost) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (check_name, ticket_id) DO UPDATE SET actor = excluded.actor, reason = excluded.reason, ts = excluded.ts, at_cost = excluded.at_cost`,
      )
      .run(p['check'], ticketId, actor.name, p['reason'], ts, (p['at_cost'] as number | undefined) ?? null);
  }

  private applyWorkstreamSet(ts: string, p: Record<string, unknown>): void {
    // COALESCE keeps the field a partial write did not carry — replaying the
    // log reproduces exactly the same partial-update semantics. Historical
    // payloads still carry `goal`; it lands in its column and nothing reads it.
    this.db
      .prepare(
        `INSERT INTO workstreams (name, goal, budget_usd, seat, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           goal = COALESCE(excluded.goal, workstreams.goal),
           budget_usd = COALESCE(excluded.budget_usd, workstreams.budget_usd),
           seat = CASE WHEN excluded.seat IS NULL THEN workstreams.seat
                       WHEN excluded.seat = '' THEN NULL ELSE excluded.seat END,
           updated_at = excluded.updated_at`,
      )
      .run(p['name'], p['goal'] ?? null, p['budget_usd'] ?? null, p['seat'] ?? null, ts);
  }

  private applyNoticeSet(ts: string, p: Record<string, unknown>): void {
    this.db
      .prepare(
        `INSERT INTO notice (id, text, provenance, updated_at) VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET text = excluded.text, provenance = excluded.provenance, updated_at = excluded.updated_at`,
      )
      .run(p['text'], p['provenance'], ts);
  }

  private applyLinked(fromId: string, toId: string, type: DepType, add: boolean): void {
    if (add) {
      this.db.prepare('INSERT OR IGNORE INTO deps (from_id, to_id, type) VALUES (?, ?, ?)').run(fromId, toId, type);
    } else {
      this.db.prepare('DELETE FROM deps WHERE from_id = ? AND to_id = ? AND type = ?').run(fromId, toId, type);
    }
  }

  private checkNoBlocksCycle(fromId: string, toId: string, type: DepType): void {
    if (type !== 'blocks') return;
    // Adding fromId -> toId. A cycle exists if fromId is reachable from toId via blocks edges.
    const seen = new Set<string>();
    const stack = [toId];
    while (stack.length) {
      const cur = stack.pop()!;
      if (cur === fromId) {
        throw new HelmoError(
          `Adding blocks ${fromId} -> ${toId} would create a cycle: these tickets would wait on each other forever. Re-examine which one is truly the prerequisite.`,
        );
      }
      if (seen.has(cur)) continue;
      seen.add(cur);
      const next = this.db.prepare("SELECT to_id FROM deps WHERE from_id = ? AND type = 'blocks'").all(cur) as { to_id: string }[];
      for (const n of next) stack.push(n.to_id);
    }
  }
}

function hoursSince(iso: string): number {
  return (Date.now() - new Date(iso).getTime()) / 3_600_000;
}

function rowToTicket(row: Record<string, unknown>): Ticket {
  return {
    ...(row as unknown as Ticket),
    labels: JSON.parse(row['labels'] as string),
    evidence: JSON.parse(row['evidence'] as string),
    ...splitRequest(row['question'] as string | null),
    obstacle: row['obstacle'] ? JSON.parse(row['obstacle'] as string) : null,
    capacity_hold: row['capacity_hold'] ? JSON.parse(row['capacity_hold'] as string) : null,
    release_handoff: row['release_handoff'] ? JSON.parse(row['release_handoff'] as string) : null,
    needs_human: Boolean(row['needs_human']),
    sitting: (row['sitting'] as string | null) ?? null,
    sitting_with: (row['sitting_with'] as string | null) ?? null,
    lane: (row['lane'] as string | null) ?? null,
    completion_account: row['completion_account'] ? JSON.parse(row['completion_account'] as string) as CompletionAccount : null,
    brief: row['brief'] ? JSON.parse(row['brief'] as string) as Brief : null,
  };
}

/** One stored column, two read fields. `question` keeps its exact
 *  meaning — the pending DECISION — so answer.ts, view.ts, tools.ts and every
 *  external `get_ticket` consumer are unchanged, and a reader that knows only
 *  about questions sees null on an action ticket instead of misreading the
 *  action as a decision it could ratify.
 *
 *  A request stored before `kind` existed has none, and reads as the decision
 *  it was. Nothing infers a kind from prose. */
function splitRequest(stored: string | null): { question: Question | null; action: ActionRequest | null } {
  if (!stored) return { question: null, action: null };
  const r = JSON.parse(stored) as HumanRequest;
  return r.kind === 'action' ? { question: null, action: r } : { question: r as Question, action: null };
}

/** The token `withdrawHumanReturn` accepts, or null when nothing is pending. */
function pendingFingerprint(t: Ticket): string | null {
  if (t.status !== 'awaiting_human') return null;
  return t.question ? questionFingerprint(t.question) : t.action ? actionFingerprint(t.action) : null;
}

function canonicalDep(type: DepType): DepType {
  if (type === 'depends_on') return 'blocks';
  if (!['blocks', 'parent', 'discovered_from', 'relates'].includes(type)) throw new HelmoError(`Unknown dependency type: ${type}`);
  return type;
}

function capacityReleased(hold: CapacityHold): boolean {
  return !!hold.release && hold.release.until > now();
}

function rowToEvent(row: Record<string, unknown>): HelmoEvent {
  return {
    ...(row as unknown as HelmoEvent),
    actor: JSON.parse(row['actor'] as string),
    payload: JSON.parse(row['payload'] as string),
  };
}
