import { HelmoError, type CompletionAccount, type Status } from './types.js';

// The compact recent-work survey (GP H-2710). A leader's queue read used to
// learn what had happened lately by paging helmo_list_tickets, which sorts by
// priority and age, not by when anything happened, and carries a dozen fields
// per row. This answers the narrower question — what closed or moved most
// recently — selected and ordered by time FIRST, then grouped by roadmap
// project, with one bounded line per ticket. Whole records stay one
// helmo_get_ticket away; nothing here is a second copy of them.

export const SURVEY_MODES = ['completed', 'changed'] as const;
export type SurveyMode = (typeof SURVEY_MODES)[number];
export const SURVEY_LIMIT_DEFAULT = 30;
export const SURVEY_LIMIT_MAX = 100;
/** A title is a fallback line, not a document; recorded summaries are already
 *  bounded at write time, and the same ceiling is held here for old records. */
export const SURVEY_TITLE_MAX = 160;
export const SURVEY_OUTCOME_MAX = 280;

export interface SurveyQuery {
  mode?: SurveyMode;
  since?: string;
  limit?: number;
  cursor?: string;
  workstream?: string;
}

/** The few columns a survey row needs — never body, history or evidence. */
export interface SurveyRow {
  id: string;
  title: string;
  status: Status;
  project: string | null;
  assignee: string | null;
  at: string;
  completion_account: CompletionAccount | null;
}

export interface SurveySelection {
  rows: SurveyRow[];
  /** Tickets in the window (since/workstream), ignoring the cursor. */
  matched: number;
  /** Tickets in the window older than the last returned row. */
  older: number;
}

export interface RoadmapProject { title: string; status: string }

export interface SurveyCursor { at: string; id: string }

export function parseSurveyCursor(cursor: string): SurveyCursor {
  const bar = cursor.indexOf('|');
  const at = bar > 0 ? cursor.slice(0, bar) : '';
  const id = bar > 0 ? cursor.slice(bar + 1) : '';
  if (!at || !/^[A-Za-z]+-\d+$/.test(id) || Number.isNaN(Date.parse(at))) {
    throw new HelmoError(`cursor "${cursor}" is not a survey cursor. Pass back the 'next_cursor' a previous survey returned, unchanged.`);
  }
  return { at, id };
}

export function surveyLimit(limit: number | undefined): number {
  const n = limit ?? SURVEY_LIMIT_DEFAULT;
  if (!Number.isInteger(n) || n < 1 || n > SURVEY_LIMIT_MAX) {
    throw new HelmoError(`limit ${limit} is outside 1..${SURVEY_LIMIT_MAX}. The survey is bounded on purpose; continue with next_cursor for more.`);
  }
  return n;
}

export function surveySince(since: string | undefined): string | null {
  if (since === undefined) return null;
  const ms = Date.parse(since);
  if (Number.isNaN(ms)) throw new HelmoError(`since "${since}" is not an instant. Pass an ISO time such as 2026-11-09T00:00:00Z.`);
  return new Date(ms).toISOString();
}

function bounded(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Group an already-selected, time-ordered page by roadmap project. Groups
 *  appear in the order of their most recent ticket, and rows keep time order
 *  inside them; unattached work is its own group, never dropped. A row says
 *  what happened with `outcome` when an account was recorded and with `title`
 *  when none was — never both, and never a sentence Helmo composed itself. */
export function presentSurvey(
  mode: SurveyMode,
  since: string | null,
  limit: number,
  selection: SurveySelection,
  roadmap: { projects: Map<string, RoadmapProject> } | { error: string } | null,
) {
  const groups = new Map<string, { project: string | null; tickets: Record<string, unknown>[] }>();
  for (const r of selection.rows) {
    const key = r.project ?? '';
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { project: r.project, tickets: [] }));
    const account = r.status === 'done' ? r.completion_account : null;
    group.tickets.push({
      id: r.id,
      ...(mode === 'changed' ? { status: r.status } : {}),
      ...(mode === 'changed' && r.status === 'in_progress' && r.assignee ? { assignee: r.assignee } : {}),
      at: r.at,
      ...(account
        ? { outcome: bounded(account.summary, SURVEY_OUTCOME_MAX), category: account.category }
        : { title: bounded(r.title, SURVEY_TITLE_MAX) }),
    });
  }
  const projects = roadmap && 'projects' in roadmap ? roadmap.projects : null;
  const last = selection.rows[selection.rows.length - 1];
  return {
    mode,
    order: mode === 'completed' ? 'closed_at newest first, then id' : 'updated_at newest first, then id',
    window: {
      since,
      newest: selection.rows[0]?.at ?? null,
      oldest: last?.at ?? null,
    },
    limit,
    matched: selection.matched,
    returned: selection.rows.length,
    omitted_older: selection.older,
    next_cursor: selection.older > 0 && last ? `${last.at}|${last.id}` : null,
    described_by: "'outcome' is the recorded completion account; 'title' stands in where no account was recorded. Open a ticket with helmo_get_ticket for its brief, evidence or history.",
    ...(roadmap && 'error' in roadmap ? { roadmap_unread: roadmap.error } : {}),
    groups: [...groups.values()].map((g) => {
      const p = g.project ? projects?.get(g.project) : undefined;
      return {
        project: g.project ?? 'unattached',
        ...(p ? { title: p.title, status: p.status } : {}),
        count: g.tickets.length,
        tickets: g.tickets,
      };
    }),
  };
}
