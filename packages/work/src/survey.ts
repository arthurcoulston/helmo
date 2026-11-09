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
/** One short line per ticket (Prime's correction on H-2710): a recorded
 *  summary may run to 280 characters, so the survey shortens outcomes and
 *  titles alike, marks each cut with an ellipsis and counts the cuts once. */
export const SURVEY_LINE_TEXT_MAX = 140;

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
 *  appear in the order of their most recent ticket, and lines keep time order
 *  inside them; unattached work is its own group, never dropped. Each ticket is
 *  one line: its id, its state where the mode makes that news, then its
 *  recorded outcome — or, where none was recorded, its title behind a "title:"
 *  label. Never a sentence Helmo composed itself. Times, categories and field
 *  names are said once for the page, not per row. */
export function presentSurvey(
  mode: SurveyMode,
  since: string | null,
  limit: number,
  selection: SurveySelection,
  roadmap: { projects: Map<string, RoadmapProject> } | { error: string } | null,
) {
  const groups = new Map<string, { project: string | null; lines: string[] }>();
  let shortened = 0;
  for (const r of selection.rows) {
    const key = r.project ?? '';
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { project: r.project, lines: [] }));
    const account = r.status === 'done' ? r.completion_account : null;
    const source = account ? account.summary : r.title;
    const flat = source.replace(/\s+/g, ' ').trim();
    const text = bounded(flat, SURVEY_LINE_TEXT_MAX);
    if (text !== flat) shortened += 1;
    const state = mode === 'changed'
      ? `[${r.status}${r.status === 'in_progress' && r.assignee ? ` ${r.assignee}` : ''}] `
      : '';
    group.lines.push(`${r.id} ${state}${account ? '' : 'title: '}${text}`);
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
    lines: `"<id> ${mode === 'changed' ? '[status, holder if in progress] ' : ''}<recorded completion outcome>", or "<id> ${mode === 'changed' ? '[status...] ' : ''}title: <title>" where no outcome was recorded. Text over ${SURVEY_LINE_TEXT_MAX} characters ends in "…" (${shortened} on this page). helmo_get_ticket opens the whole record.`,
    ...(roadmap && 'error' in roadmap ? { roadmap_unread: roadmap.error } : {}),
    groups: [...groups.values()].map((g) => {
      const p = g.project ? projects?.get(g.project) : undefined;
      return {
        project: g.project ?? 'unattached',
        ...(p ? { title: p.title, status: p.status } : {}),
        count: g.lines.length,
        lines: g.lines,
      };
    }),
  };
}
