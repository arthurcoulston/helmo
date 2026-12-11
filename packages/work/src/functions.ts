import type Database from 'better-sqlite3';
import { z } from 'zod';
import { parseSchedule } from './schedule.js';
import { HelmoError, type Actor } from './types.js';

export const functionId = z.string().regex(/^F-[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80);
const line = z.string().trim().min(1).max(200);
const prose = z.string().trim().min(1).max(2000);
const measureId = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(60);
const hours = z.number().int().min(1).max(87600);
const timestamp = z.iso.datetime({ offset: true });
const ticketId = z.string().regex(/^H-[0-9]+$/);
const status = z.enum(['up', 'down', 'unknown']);

export const functionDefinition = z.strictObject({
  id: functionId,
  name: line,
  description: prose,
  owner: line,
  scope: prose,
  version: line,
  status_mode: z.enum(['planned', 'reported']),
  status_definition: prose,
  stale_after_hours: hours,
  initiatives: z.array(z.string().regex(/^R-[0-9]+$/)).max(25),
  planned_work: z.array(z.strictObject({ ticket_id: ticketId, due_at: timestamp.optional() })).max(50),
  exceptions: z.array(ticketId).max(50),
  measures: z.array(z.strictObject({
    id: measureId, name: line, unit: line,
    goal: line.nullable(),
    stale_after_hours: hours,
  })).max(20),
});

const reading = {
  source: line,
  observed_at: timestamp,
  kind: z.enum(['report', 'judgment']),
  reason: prose.optional(),
};
export const functionReading = z.discriminatedUnion('target', [
  z.strictObject({ target: z.literal('status'), value: status, ...reading }),
  z.strictObject({ target: z.literal('measure'), measure_id: measureId, value: z.union([z.number(), line]), ...reading }),
]);

type Definition = z.infer<typeof functionDefinition>;
type Reading = z.infer<typeof functionReading>;
type SavedReading = Reading & { actor: string; recorded_at: string };
type Action = { ticket_id: string | null; template_id: string | null; due_at: string; completed: boolean; outcome: string };
type Work = { id: string; schedule: string | null; created_at: string; status: string; closed_at: string | null; not_before: string | null };

export const FUNCTION_SCHEMA = `
CREATE TABLE IF NOT EXISTS operating_functions (
  id TEXT PRIMARY KEY,
  definition TEXT NOT NULL,
  creation_decision TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS function_readings (
  seq INTEGER PRIMARY KEY,
  function_id TEXT NOT NULL REFERENCES operating_functions(id),
  target TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  reading TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_function_readings_recent
  ON function_readings(function_id, target, observed_at DESC, seq DESC);
`;

type FunctionRow = { definition: string; creation_decision: string; created_at: string; created_by: string; updated_at: string; updated_by: string };
const parse = <T>(raw: string): T => JSON.parse(raw) as T;
const utc = (value: string): string => new Date(value).toISOString();
const tooOld = (at: string, hours: number, now: Date) => now.getTime() - Date.parse(at) >= hours * 3600000;
const WINDOW = 10;
const HISTORY = 20;

export class OperatingFunctions {
  constructor(private db: Database.Database) {}

  private row(id: string): FunctionRow {
    const row = this.db.prepare('SELECT * FROM operating_functions WHERE id = ?').get(id) as FunctionRow | undefined;
    if (!row) throw new HelmoError(`Function "${id}" not found.`);
    return row;
  }

  list(ref?: { initiative?: string; ticket?: string }) {
    const template = ref?.ticket ? (this.db.prepare(`SELECT json_extract(payload, '$.spawned_from') AS id
      FROM events WHERE ticket_id = ? AND event_type = 'created'`).get(ref.ticket) as { id: string | null } | undefined)?.id : null;
    return (this.db.prepare('SELECT definition FROM operating_functions ORDER BY id').all() as { definition: string }[])
      .map(row => parse<Definition>(row.definition))
      .filter(d => (!ref?.initiative || d.initiatives.includes(ref.initiative)) &&
        (!ref?.ticket || d.exceptions.includes(ref.ticket) || d.planned_work.some(w => w.ticket_id === ref.ticket || w.ticket_id === template)))
      .map(({ id, name, owner, version }) => {
        return { id, name, owner, version };
      });
  }

  private work(id: string): Work {
    const row = this.db.prepare('SELECT id, schedule, created_at, status, closed_at, not_before FROM tickets WHERE id = ?').get(id) as Work | undefined;
    if (!row) throw new HelmoError(`Ticket "${id}" not found.`);
    return row;
  }

  configure(actor: Actor, input: Definition, creationDecision?: string) {
    const parsed = functionDefinition.safeParse(input);
    if (!parsed.success) throw new HelmoError(parsed.error.message);
    const d = parsed.data;
    return this.db.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM operating_functions WHERE id = ?').get(d.id) as FunctionRow | undefined;
      if (existing && creationDecision !== undefined) throw new HelmoError('Function already exists. Its creation decision does not change.');
      if (!existing && !line.safeParse(creationDecision).success) throw new HelmoError('Creating a function requires the reference to the recorded principal and lead decision.');
      if (existing && actor.kind !== 'human' && parse<Definition>(existing.definition).owner !== actor.name) {
        throw new HelmoError('Only the function owner or a human can change its definition.');
      }
      const workIds = [...d.planned_work.map(w => w.ticket_id), ...d.exceptions];
      if (new Set(workIds).size !== workIds.length || new Set(d.measures.map(m => m.id)).size !== d.measures.length ||
          new Set(d.initiatives).size !== d.initiatives.length) {
        throw new HelmoError('Function work links, measure IDs and initiative links must be distinct.');
      }
      for (const link of d.planned_work) {
        const work = this.work(link.ticket_id);
        if (work.schedule && link.due_at) throw new HelmoError(`${work.id} is recurring. Its own schedule supplies the dates.`);
        if (!work.schedule && !link.due_at && !work.not_before) throw new HelmoError(`${work.id} needs a planned date or a dated ticket.`);
        if (link.due_at) link.due_at = utc(link.due_at);
      }
      for (const id of d.exceptions) this.work(id);
      const at = new Date().toISOString();
      if (existing) this.db.prepare('UPDATE operating_functions SET definition = ?, updated_at = ?, updated_by = ? WHERE id = ?')
        .run(JSON.stringify(d), at, actor.name, d.id);
      else this.db.prepare('INSERT INTO operating_functions VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(d.id, JSON.stringify(d), creationDecision!.trim(), at, actor.name, at, actor.name);
      return d;
    }).immediate();
  }

  report(actor: Actor, id: string, input: Reading, now = new Date()) {
    const parsed = functionReading.safeParse(input);
    if (!parsed.success) throw new HelmoError(parsed.error.message);
    const r = parsed.data;
    return this.db.transaction(() => {
      const d = parse<Definition>(this.row(id).definition);
      if (r.kind === 'judgment' && (!r.reason || (actor.kind !== 'human' && actor.name !== d.owner))) {
        throw new HelmoError('A judgment requires a reason and must come from the owner or a human.');
      }
      if (r.target === 'measure' && !d.measures.some(m => m.id === r.measure_id)) throw new HelmoError('Measure is not defined on this function.');
      const observed_at = utc(r.observed_at);
      const recorded_at = now.toISOString();
      if (observed_at > recorded_at) throw new HelmoError('An observation cannot be in the future.');
      const saved = { ...r, observed_at, recorded_at, actor: actor.name };
      this.db.prepare('INSERT INTO function_readings (function_id, target, observed_at, reading) VALUES (?, ?, ?, ?)')
        .run(id, r.target === 'status' ? 'status' : `measure:${r.measure_id}`, observed_at, JSON.stringify(saved));
      return saved;
    }).immediate();
  }

  private readings(id: string, target: string, at: string, limit: number, offset = 0) {
    return (this.db.prepare(`SELECT reading FROM function_readings WHERE function_id = ? AND target = ? AND observed_at <= ?
      ORDER BY observed_at DESC, seq DESC LIMIT ? OFFSET ?`).all(id, target, at, limit, offset) as { reading: string }[])
      .map(row => parse<SavedReading>(row.reading));
  }

  private instances(template: string) {
    return this.db.prepare(`SELECT t.id, t.status, t.closed_at, json_extract(e.payload, '$.due') AS due_at
      FROM events e JOIN tickets t ON t.id = e.ticket_id WHERE e.event_type = 'created'
        AND json_extract(e.payload, '$.spawned_from') = ?
      ORDER BY due_at DESC`).all(template) as { id: string; status: string; closed_at: string | null; due_at: string }[];
  }

  private pauses(id: string) {
    const rows = this.db.prepare(`SELECT ts, CASE event_type
        WHEN 'created' THEN json_extract(payload, '$.not_before')
        ELSE json_extract(payload, '$.diffs.not_before.to') END AS until
      FROM events WHERE ticket_id = ? AND (event_type = 'created' OR
        (event_type = 'updated' AND json_type(payload, '$.diffs.not_before') = 'object'))
      ORDER BY seq`).all(id) as { ts: string; until: string | null }[];
    return rows.flatMap((row, i) => {
      if (!row.until) return [];
      const until = utc(row.until);
      const nextChange = rows[i + 1]?.ts;
      const end = nextChange && nextChange < until ? nextChange : until;
      return end > row.ts ? [{ start: row.ts, end }] : [];
    });
  }

  private actions(link: Definition['planned_work'][number], at: Date): Action[] {
    const work = this.work(link.ticket_id);
    const iso = at.toISOString();
    const complete = (t: { status: string; closed_at: string | null }) => t.status === 'done' && !!t.closed_at && t.closed_at <= iso;
    if (!work.schedule) {
      const due = link.due_at ?? work.not_before;
      return due && utc(due) <= iso ? [{
        ticket_id: work.id, template_id: null, due_at: utc(due), completed: complete(work), outcome: work.status,
      }] : [];
    }
    const instances = new Map(this.instances(work.id).map(i => [i.due_at, i]));
    const last = work.status === 'cancelled' && work.closed_at && work.closed_at < iso ? new Date(work.closed_at) : at;
    const schedule = parseSchedule(work.schedule);
    // Use the schedule, not just spawned tickets. The scheduler deliberately
    // collapses skipped occurrences when it catches up.
    const anchor = new Date(work.created_at);
    const actions: Action[] = [];
    const pauses = this.pauses(work.id);
    for (let slot = schedule.atOrBefore(last, anchor); slot && actions.length < WINDOW;
      slot = schedule.atOrBefore(new Date(slot.getTime() - 1), anchor)) {
      const due = slot.toISOString();
      const instance = instances.get(due);
      const pause = !instance && pauses.find(p => p.start <= due && due < p.end);
      if (pause) {
        // The next iteration steps back once more, strictly before the pause.
        // Actual occurrences already present in the pause are retained.
        const prior = [...instances.keys()].find(key => pause.start <= key && key < due);
        slot = new Date(prior ?? pause.start);
        if (prior) slot = new Date(slot.getTime() + 1);
        continue;
      }
      actions.push({
        ticket_id: instance?.id ?? null, template_id: work.id, due_at: due,
        completed: instance ? complete(instance) : false, outcome: instance?.status ?? 'not spawned',
      });
    }
    return actions;
  }

  private cost(ids: string[], now: Date) {
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString();
    const rows = this.db.prepare(`SELECT ticket_id, COUNT(*) AS event_count,
      SUM(json_extract(payload, '$.cost_usd')) AS amount,
      COALESCE(json_extract(payload, '$.cost_basis'), 'legacy_mixed_unknown') AS basis
      FROM events WHERE ts >= ? AND ts < ? AND event_type IN ('updated', 'spend')
        AND json_type(payload, '$.cost_usd') IN ('integer', 'real')
        AND ticket_id IN (SELECT value FROM json_each(?))
      GROUP BY ticket_id, basis ORDER BY ticket_id, basis`).all(start, end, JSON.stringify(ids)) as
      { ticket_id: string; event_count: number; amount: number; basis: string }[];
    return {
      from: start, to_exclusive: end, currency: 'USD',
      value: rows.length ? rows.reduce((total, row) => total + row.amount, 0) : null,
      source: 'Helmo Work cost_usd events on linked work, including recurring instances',
      exclusions: 'Outside bills, tickets not linked to this function, and desk or other work without recorded cost are excluded. Estimates and legacy amounts are identified by their basis.',
      entries: rows,
    };
  }

  read(id: string, now = new Date(), statusOffset = 0) {
    const row = this.row(id);
    const d = parse<Definition>(row.definition);
    const at = now.toISOString();
    const actions = d.planned_work.flatMap(link => this.actions(link, now))
      .sort((a, b) => b.due_at.localeCompare(a.due_at) || (a.ticket_id ?? a.template_id ?? '').localeCompare(b.ticket_id ?? b.template_id ?? ''))
      .filter((a, i, all) => all.findIndex(b => a.ticket_id ? a.ticket_id === b.ticket_id :
        a.template_id === b.template_id && a.due_at === b.due_at) === i)
      .slice(0, WINDOW);
    const latestAction = actions[0];
    const completed = actions.filter(a => a.completed).length;
    const reports = this.readings(id, 'status', at, HISTORY + 1, statusOffset);
    const latestReport = statusOffset ? this.readings(id, 'status', at, 1)[0] : reports[0];
    const decisive = d.status_mode === 'planned' ? latestAction?.due_at : latestReport?.observed_at;
    const stale = decisive ? tooOld(decisive, d.stale_after_hours, now) : false;
    const value = !decisive || stale ? 'unknown' :
      d.status_mode === 'planned' ? actions.every(a => a.due_at !== decisive || a.completed) ? 'up' : 'down' : latestReport?.value ?? 'unknown';
    const costIds = [...new Set([
      ...d.planned_work.flatMap(w => [w.ticket_id, ...this.instances(w.ticket_id).map(i => i.id)]),
      ...d.exceptions,
    ])];
    return {
      ...d,
      creation_decision: row.creation_decision, created_at: row.created_at, created_by: row.created_by,
      updated_at: row.updated_at, updated_by: row.updated_by,
      status: {
        value, observed_at: decisive ?? null, stale,
        source: d.status_mode === 'planned' ? 'Helmo planned work' : latestReport?.source ?? null,
        latest_report: latestReport ?? null,
      },
      status_history: {
        reports: reports.slice(0, HISTORY), next_offset: reports.length > HISTORY ? statusOffset + HISTORY : null,
        planned: actions.map(a => ({ ...a, value: a.completed ? 'up' : 'down' })),
      },
      uptime: {
        completed, expected: actions.length, percent: actions.length ? completed * 100 / actions.length : null,
        window: WINDOW, from: actions.at(-1)?.due_at ?? null, through: latestAction?.due_at ?? null,
        source: 'Helmo planned work',
      },
      measures: d.measures.map(m => {
        const latest = this.readings(id, `measure:${m.id}`, at, 1)[0] ?? null;
        return { ...m, reading: latest, stale: latest ? tooOld(latest.observed_at, m.stale_after_hours, now) : false };
      }),
      last_month_cost: this.cost(costIds, now),
    };
  }
}
