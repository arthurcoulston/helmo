import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { formatR46Plan, parseR46Judgments } from '../src/migrate-lib.js';
import { Store } from '../src/store.js';
import { Actor } from '../src/types.js';

const mason: Actor = { name: 'mason', kind: 'agent', model: 'claude-fable-5', version: 'test' };
const bosun: Actor = { name: 'bosun', kind: 'agent', model: 'claude-fable-5', version: 'test' };
const operator: Actor = { name: 'operator', kind: 'human' };

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'roadmap-'));
  store = new Store(join(dir, 'test.db'));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('projects', () => {
  it('adds the R-46 reading columns when an existing store is opened', () => {
    store.close();
    const legacyPath = join(dir, 'legacy.db');
    const legacy = new Database(legacyPath);
    legacy.exec(`CREATE TABLE projects (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'parked', parked_reason TEXT,
      unpark_condition TEXT, actual_usd REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT
    )`);
    legacy.close();

    store = new Store(legacyPath);
    const check = new Database(legacyPath, { readonly: true });
    const names = (check.pragma('table_info(projects)') as { name: string }[]).map((column) => column.name);
    expect(names).toEqual(expect.arrayContaining(['readiness', 'health', 'health_reason', 'archived', 'direction_understanding']));
    check.close();
  });
  it('revises direction without changing the description, readiness, or status', () => {
    const p = store.createProject(mason, { title: 'Shift handover', body: 'Approved description' });
    expect(p.direction_understanding).toBeNull();
    const ready = store.projectSnapshot(p.id).readiness_revision;
    store.recordReadinessVerdict(bosun, {
      project_id: p.id, reviewed_revision: ready, verdict: 'pass', note: 'Description is shaped.',
    });
    const initial = store.projectSnapshot(p.id);
    const first = store.recordDirection(mason, {
      project_id: p.id, understanding: 'Help relief staff pick up the shift.',
      note: 'The principal described the handover.', if_revision: initial.revision,
    });
    expect(() => store.recordDirection(mason, {
      project_id: p.id, understanding: 'Stale replacement',
      note: 'I missed the first write.', if_revision: initial.revision,
    })).toThrow(/revision/i);
    const note = 'The principal drew attention to what still needed action.';
    const updated = store.recordDirection(mason, {
      project_id: p.id, understanding: 'Show relief staff what still needs action.',
      note, if_revision: first.revision,
    });
    expect(updated.revision).toBeGreaterThan(first.revision);
    expect(updated.project).toMatchObject({
      body: p.body, status: p.status, readiness: 'shaped',
      direction_understanding: 'Show relief staff what still needs action.',
    });
    expect(store.projectSnapshot(p.id)).toMatchObject({
      readiness_revision: ready, readiness: initial.readiness,
    });
    expect(store.getEvents(p.id).filter(e => e.event_type === 'direction_recorded').at(-1))
      .toMatchObject({ actor: mason, payload: { note, understanding: updated.project.direction_understanding } });
    const before = store.dumpState();
    store.rebuild();
    expect(store.dumpState()).toEqual(before);
    expect(store.recordDirection(mason, { project_id: p.id, understanding: null, note: 'Withdraw an outdated reading.' })
      .project.direction_understanding).toBeNull();
    store.updateProject(operator, { project_id: p.id, status: 'Active', note: 'Work starts.' });
    expect(store.updateProject(operator, { project_id: p.id, status: 'Monitoring', note: 'Delivered.' })
      .project.status).toBe('Monitoring');
  });

  it('an idea costs a title and nothing else', () => {
    const p = store.createProject(mason, { title: 'Run a hackathon at the co-working space' });
    expect(p.id).toBe('R-1');
    expect(p.status).toBe('Proposed');
    expect(p.readiness).toBe('raw idea');
    expect(p.body).toBe('');
  });

  it('rejects an agent actor without model/version', () => {
    expect(() => store.createProject({ name: 'x', kind: 'agent' }, { title: 't' })).toThrow(/model/);
  });

  it('updates require a note and canceled projects are permanent', () => {
    const p = store.createProject(mason, { title: 'T' });
    expect(() => store.updateProject(mason, { project_id: p.id, note: '', title: 'T2' })).toThrow(/note/);
    store.updateProject(bosun, { project_id: p.id, note: 'ran its course', status: 'Canceled' });
    expect(() => store.updateProject(mason, { project_id: p.id, note: 'reopen', status: 'Proposed' })).toThrow(/terminal/);
  });

  it('archiving hides a finished record, and is the one write a canceled one still takes', () => {
    const live = store.createProject(mason, { title: 'live' });
    expect(() => store.updateProject(mason, { project_id: live.id, note: 'tidy the list', archived: true }))
      .toThrow(/only a Completed or Canceled project can be archived/);

    store.updateProject(bosun, { project_id: live.id, note: 'nothing left to deliver', status: 'Canceled' });
    const { project } = store.updateProject(bosun, { project_id: live.id, note: 'off the surfaces', archived: true });
    expect(project.archived).toBe(1);
    expect(project.status).toBe('Canceled');
    // Hiding is a display fact; the judgment behind it stays refused.
    expect(() => store.updateProject(bosun, { project_id: live.id, note: 'and reword it', archived: false, title: 'new' })).toThrow(/terminal/);
    expect(store.updateProject(bosun, { project_id: live.id, note: 'back on the surfaces', archived: false }).project.archived).toBe(0);
  });

  it('pausing without an exit warns', () => {
    const p = store.createProject(mason, { title: 'T' });
    const { warnings } = store.updateProject(mason, { project_id: p.id, note: 'not now', status: 'Paused' });
    expect(warnings.some((w) => w.includes('unpark_condition'))).toBe(true);
  });
});

describe('the readiness gate', () => {
  const judge = (actor: Actor, id: string, note: string) =>
    store.recordReadinessVerdict(actor, { project_id: id, reviewed_revision: store.readinessRevision(id), verdict: 'pass', note });

  it('the description shaper cannot make their own commitment-readiness judgment', () => {
    const p = store.createProject(mason, { title: 'T', body: 'the full plan' });
    expect(() => judge(mason, p.id, 'done shaping')).toThrow(/other than the description's shaper|shaped by you/);
    const { project } = judge(bosun, p.id, 'enough is known to decide whether to commit');
    expect(project.readiness).toBe('shaped');
    expect(project.status).toBe('Proposed'); // readiness is a field, never the status
  });

  it('retitling is not shaping the description', () => {
    const p = store.createProject(mason, { title: 'Working title', body: 'first sketch' });
    store.updateProject(bosun, { project_id: p.id, note: 'shaped the proposition', body: 'enough evidence and scope to decide whether to commit' });
    store.updateProject(mason, { project_id: p.id, note: 'settled the name', title: 'Final title' });

    expect(judge(mason, p.id, 'independently judged ready to commit').project.readiness).toBe('shaped');
  });

  it('a reshape by the reviewer themselves is still their own work', () => {
    const p = store.createProject(mason, { title: 'T', body: 'first sketch' });
    store.updateProject(bosun, { project_id: p.id, note: 'expanded it', body: 'a newly complete description' });
    expect(() => judge(bosun, p.id, 'and it reads ready to me')).toThrow(/shaped by you|description's shaper/);
    expect(store.getProject(p.id).readiness).toBe('raw idea');
  });

  it('the human is never gated', () => {
    const p = store.createProject(mason, { title: 'T', body: 'plan' });
    store.updateProject(operator, { project_id: p.id, note: 'rewrote it myself', body: 'the plan, in my words' });
    expect(judge(operator, p.id, 'good enough').project.readiness).toBe('shaped');
  });
});

describe('the owner verdict, under a go the human already gave', () => {
  const direction = {
    decided_by: 'operator',
    source: 'H-7@dev.example',
    quote: "Proceed with the sample migration under the documented scope.",
  };

  it('lets the shaper record their own verdict, and says it was not independent', () => {
    const p = store.createProject(mason, { title: 'T', body: 'the full plan' });
    const { project, readiness } = store.recordReadinessVerdict(mason, {
      project_id: p.id, reviewed_revision: store.readinessRevision(p.id), verdict: 'pass',
      note: 'Operator gave the go on this scope himself; recording my own readiness under his direction.',
      operator_direction: direction,
    });
    expect(project.readiness).toBe('shaped');
    expect(project.readiness_basis).toBe('operator_directed');
    expect(readiness.independent).toBe(false);
    expect(readiness.verdicts[0]).toMatchObject({ basis: 'operator_directed', direction });
  });

  it('an ordinary independent verdict still reads as independent', () => {
    const p = store.createProject(mason, { title: 'T', body: 'the full plan' });
    const { project, readiness } = store.recordReadinessVerdict(bosun, {
      project_id: p.id, reviewed_revision: store.readinessRevision(p.id), verdict: 'pass', note: 'enough is known',
    });
    expect(project.readiness_basis).toBe('independent');
    expect(readiness.independent).toBe(true);
    expect(readiness.verdicts[0]?.basis).toBe('independent');
    expect(readiness.verdicts[0]?.direction).toBeUndefined();
  });

  it('refuses an incomplete direction without lifting the gate or writing anything', () => {
    const p = store.createProject(mason, { title: 'T', body: 'the full plan' });
    const revision = store.readinessRevision(p.id);
    const before = JSON.stringify(store.dumpState());
    for (const missing of ['decided_by', 'source', 'quote'] as const) {
      expect(() => store.recordReadinessVerdict(mason, {
        project_id: p.id, reviewed_revision: revision, verdict: 'pass', note: 'ready',
        operator_direction: { ...direction, [missing]: '  ' },
      })).toThrow(new RegExp(`operator_direction.${missing} is required`));
    }
    expect(store.getProject(p.id).readiness).toBe('raw idea');
    expect(store.getProject(p.id).readiness_basis).toBeNull();
    expect(JSON.stringify(store.dumpState())).toBe(before);
  });

  it('the refusal to self-judge names the route, so nobody has to guess it', () => {
    const p = store.createProject(mason, { title: 'T', body: 'the full plan' });
    expect(() => store.recordReadinessVerdict(mason, {
      project_id: p.id, reviewed_revision: store.readinessRevision(p.id), verdict: 'pass', note: 'ready',
    })).toThrow(/operator_direction/);
  });

  it('a go on an operator-directed project records what it stood on', () => {
    const p = store.createProject(mason, { title: 'T', body: 'the full plan' });
    store.recordReadinessVerdict(mason, {
      project_id: p.id, reviewed_revision: store.readinessRevision(p.id), verdict: 'pass',
      note: 'his own go, recorded', operator_direction: direction,
    });
    store.setShipNext(mason, { project_id: p.id, decided_by: 'operator', reason: 'Schedule the sample project.' });
    const go = store.getEvents(p.id).find((e) => e.event_type === 'ship_next_set')!;
    expect(go.payload['readiness_basis']).toBe('operator_directed');
    expect(store.getProject(p.id).status).toBe('Planned');
  });

  it('The List shows the caveat beside the word it qualifies', () => {
    const owned = store.createProject(mason, { title: 'Owned', body: 'the full plan' });
    store.recordReadinessVerdict(mason, {
      project_id: owned.id, reviewed_revision: store.readinessRevision(owned.id), verdict: 'pass',
      note: 'his own go, recorded', operator_direction: direction,
    });
    const reviewed = store.createProject(mason, { title: 'Reviewed', body: 'the full plan' });
    store.recordReadinessVerdict(bosun, {
      project_id: reviewed.id, reviewed_revision: store.readinessRevision(reviewed.id), verdict: 'pass', note: 'enough is known',
    });
    const line = (id: string) => store.rankProjects().find((r) => r.project.id === id)!.explanation;
    expect(line(owned.id)).toContain('shaped (operator-directed, not independently reviewed)');
    expect(line(reviewed.id)).toContain('shaped, no blockers');
    expect(line(reviewed.id)).not.toContain('operator-directed');
  });

  it('a basis left in the column by an older build is not read beside raw idea', () => {
    // A build without the basis column's update path — the one selected before
    // this lands, and the one a rollback returns to — retires the verdict
    // without clearing the basis. Measured on release 2026.10-32's own dist:
    // readiness 'raw idea' with readiness_basis still 'operator_directed'.
    const p = store.createProject(mason, { title: 'T', body: 'the full plan' });
    store.recordReadinessVerdict(mason, {
      project_id: p.id, reviewed_revision: store.readinessRevision(p.id), verdict: 'pass',
      note: 'his own go, recorded', operator_direction: direction,
    });
    const direct = new Database(join(dir, 'test.db'));
    direct.prepare("UPDATE projects SET readiness = 'raw idea' WHERE id = ?").run(p.id);
    direct.close();

    expect(store.getProject(p.id)).toMatchObject({ readiness: 'raw idea', readiness_basis: 'operator_directed' });
    // The rank line reads the word, never the leftover qualifier.
    const line = store.rankProjects().find((r) => r.project.id === p.id)!.explanation;
    expect(line).not.toContain('operator-directed');
    expect(line).not.toContain('shaped');
  });

  it('rebuild and a later reshape both keep the basis honest', () => {
    const p = store.createProject(mason, { title: 'T', body: 'the full plan' });
    store.recordReadinessVerdict(mason, {
      project_id: p.id, reviewed_revision: store.readinessRevision(p.id), verdict: 'pass',
      note: 'his own go, recorded', operator_direction: direction,
    });
    const before = JSON.stringify(store.dumpState());
    store.rebuild();
    expect(JSON.stringify(store.dumpState())).toBe(before);
    expect(store.getProject(p.id).readiness_basis).toBe('operator_directed');

    // A new round retires the verdict, so the caveat goes with the word.
    store.updateProject(mason, { project_id: p.id, note: 'changed the scope', body: 'a different plan' });
    expect(store.getProject(p.id)).toMatchObject({ readiness: 'raw idea', readiness_basis: null });
    store.rebuild();
    expect(store.getProject(p.id)).toMatchObject({ readiness: 'raw idea', readiness_basis: null });
  });
});

describe('readiness verdicts', () => {
  it('preserves every reviewer verdict and the strictest verdict governs', () => {
    const p = store.createProject(mason, { title: 'T', body: 'complete plan', status: 'shaping' });
    const revision = store.readinessRevision(p.id);
    store.recordReadinessVerdict(bosun, { project_id: p.id, reviewed_revision: revision, verdict: 'pass', note: 'enough is known' });
    expect(store.getProject(p.id).readiness).toBe('shaped');
    store.recordReadinessVerdict({ name: 'proof', kind: 'agent', model: 'claude-fable-5', version: 'test' }, {
      project_id: p.id, reviewed_revision: revision, verdict: 'fail', note: 'the rollback is missing',
    });
    const review = store.readinessReview(p.id)!;
    expect(review.state).toBe('contested');
    expect(review.verdicts.map((v) => v.verdict)).toEqual(['pass', 'fail']);
    expect(store.getProject(p.id).readiness).toBe('raw idea');
  });

  it('lets a reviewer correct only their own verdict', () => {
    const p = store.createProject(mason, { title: 'T', body: 'complete plan', status: 'shaping' });
    const revision = store.readinessRevision(p.id);
    store.recordReadinessVerdict(bosun, { project_id: p.id, reviewed_revision: revision, verdict: 'fail', note: 'missing proof' });
    store.recordReadinessVerdict(bosun, { project_id: p.id, reviewed_revision: revision, verdict: 'pass', note: 'proof supplied' });
    expect(store.readinessReview(p.id)?.state).toBe('ready');
    expect(store.readinessReview(p.id)?.verdicts).toHaveLength(1);
    expect(store.getEvents(p.id).filter((e) => e.event_type === 'readiness_verdict_recorded')).toHaveLength(2);
  });

  it('refuses a stale reviewed revision without changing state or history', () => {
    const p = store.createProject(mason, { title: 'T', body: 'first plan', status: 'shaping' });
    const revision = store.readinessRevision(p.id);
    store.updateProject(mason, { project_id: p.id, note: 'changed scope', body: 'second plan' });
    const before = JSON.stringify(store.dumpState());
    const events = store.getEvents(p.id).length;
    expect(() => store.recordReadinessVerdict(bosun, {
      project_id: p.id, reviewed_revision: revision, verdict: 'pass', note: 'old plan looked ready',
    })).toThrow(/stale/);
    expect(store.getEvents(p.id)).toHaveLength(events);
    expect(JSON.stringify(store.dumpState())).toBe(before);
  });

  it('rebuild preserves the governing set and projected status', () => {
    const p = store.createProject(mason, { title: 'T', body: 'complete plan', status: 'shaping' });
    const revision = store.readinessRevision(p.id);
    store.recordReadinessVerdict(bosun, { project_id: p.id, reviewed_revision: revision, verdict: 'pass', note: 'ready' });
    store.updateProject(bosun, { project_id: p.id, note: 'clearer title', title: 'T, clarified' });
    const before = JSON.stringify(store.dumpState());
    store.rebuild();
    expect(JSON.stringify(store.dumpState())).toBe(before);
    expect(store.readinessReview(p.id)).toBeNull();
    expect(store.getProject(p.id).readiness).toBe('raw idea');
  });
});

describe('health readings', () => {
  it('records explained health as its own event and rebuilds it', () => {
    const p = store.createProject(mason, { title: 'T' });
    expect(() => store.recordHealth(mason, { project_id: p.id, health: 'At risk', reason: '' })).toThrow(/reason/);
    store.recordHealth(mason, { project_id: p.id, health: 'At risk', reason: 'The only delivery ticket is held.' });
    expect(store.getProject(p.id)).toMatchObject({ health: 'At risk', health_reason: 'The only delivery ticket is held.' });
    expect(store.getEvents(p.id).at(-1)?.event_type).toBe('health_recorded');
    const before = JSON.stringify(store.dumpState());
    store.rebuild();
    expect(JSON.stringify(store.dumpState())).toBe(before);
  });
});

describe('the go, and the work phase it opens', () => {
  function shapedProject(title: string): string {
    const p = store.createProject(mason, { title, body: 'a description worth judging' });
    store.recordReadinessVerdict(bosun, { project_id: p.id, reviewed_revision: store.readinessRevision(p.id), verdict: 'pass', note: 'enough is known' });
    return p.id;
  }

  it('only a shaped project, only via the recorded human decision', () => {
    const a = shapedProject('A');
    const raw = store.createProject(mason, { title: 'C' });

    expect(() => store.updateProject(mason, { project_id: a, note: 'go', status: 'Planned' as never })).toThrow(/go-ahead/);
    expect(() => store.setShipNext(mason, { project_id: raw.id, decided_by: 'operator', reason: 'r' })).toThrow(/shaped/);
    expect(() => store.setShipNext(mason, { project_id: a, decided_by: '', reason: 'r' })).toThrow(/decided_by/);

    const { project, ship_next_count } = store.setShipNext(mason, { project_id: a, decided_by: 'operator', reason: 'unblocks the fleet' });
    expect(project.status).toBe('Planned'); // authorized, and nothing underway yet
    expect(ship_next_count).toBe(1);
    expect(store.authorizedProjects().map((p) => p.id)).toEqual([a]);
  });

  it('the work phase holds the authorized and the underway together', () => {
    const a = shapedProject('A');
    const b = shapedProject('B');
    store.setShipNext(mason, { project_id: a, decided_by: 'operator', reason: 'go' });
    store.updateProject(mason, { project_id: a, note: 'claimed its first ticket', status: 'Active' });
    const { ship_next_count } = store.setShipNext(mason, { project_id: b, decided_by: 'operator', reason: 'also go' });
    expect(ship_next_count).toBe(2); // no demotion: one Active, one Planned
    expect(store.getProject(a).status).toBe('Active');
    expect(store.authorizedProjects().map((p) => p.id)).toEqual([a, b]);
  });

  it('nothing starts or ships that the human never declared go on', () => {
    const shaped = shapedProject('S');
    expect(() => store.updateProject(mason, { project_id: shaped, note: 'started it', status: 'Active' }))
      .toThrow(/declared go on/);
    expect(() => store.updateProject(mason, { project_id: shaped, note: 'shipped it', status: 'Monitoring' }))
      .toThrow(/only an Active project/);

    const a = shapedProject('A');
    store.setShipNext(mason, { project_id: a, decided_by: 'operator', reason: 'go' });
    // Authorized is not underway: a go alone does not reach the shipped family.
    expect(() => store.updateProject(mason, { project_id: a, note: 'straight to watching', status: 'Monitoring' }))
      .toThrow(/only an Active project/);
    store.updateProject(mason, { project_id: a, note: 'work in flight', status: 'Active' });
    store.updateProject(mason, { project_id: a, note: 'built, watching', status: 'Monitoring' });
    expect(store.getProject(a).status).toBe('Monitoring');
    expect(store.getProject(a).closed_at).toBeTruthy();
    // Monitoring → Completed stays open (records the human's maintenance call).
    store.updateProject(mason, { project_id: a, note: 'quiet for weeks; Operator calls the outcome verified', status: 'Completed' });
    expect(store.getProject(a).status).toBe('Completed');
    expect(store.authorizedProjects()).toEqual([]);
  });

  it('the human is not gated by the go, but the go is still recorded one way only', () => {
    // The gate reads the declared actor kind, exactly as the readiness rule
    // does: a human-kind write is itself the authorization, so it needs no
    // record of itself. The kind is caller-supplied (an `actor` param or
    // ROADMAP_ACTOR), so this is a live path, not a dormant branch.
    const starting = shapedProject('S');
    store.updateProject(operator, { project_id: starting, note: 'starting this one myself', status: 'Active' });
    expect(store.getProject(starting).status).toBe('Active');

    const shipped = shapedProject('T');
    store.updateProject(operator, { project_id: shipped, note: 'this shipped before the roadmap knew about it', status: 'Monitoring' });
    expect(store.getProject(shipped).status).toBe('Monitoring');

    // Planned is the one door closed to everyone: it IS the go, and only
    // setShipNext records who decided it and why.
    const authorized = shapedProject('U');
    expect(() => store.updateProject(operator, { project_id: authorized, note: 'go', status: 'Planned' as never }))
      .toThrow(/go-ahead/);
  });

  it('a paused delivery resumes without a second go, and its health is a separate fact', () => {
    const a = shapedProject('A');
    store.setShipNext(mason, { project_id: a, decided_by: 'operator', reason: 'go' });
    store.updateProject(mason, { project_id: a, note: 'work in flight', status: 'Active' });
    store.updateProject(operator, { project_id: a, note: 'pending an evidence-backed plan', status: 'Paused', unpark_condition: 'Operator authorizes resumption' });
    store.recordHealth(mason, { project_id: a, health: 'Off track', reason: 'Both delivery tickets carry a capacity hold only Operator can release.' });
    expect(store.getProject(a)).toMatchObject({ status: 'Paused', health: 'Off track' });
    store.updateProject(mason, { project_id: a, note: 'Operator released the hold', status: 'Active' });
    expect(store.getProject(a).status).toBe('Active');
  });
});

// Events are never rewritten, and a row keeps the word it was written with
// until the one-shot migration writes the new one. Every gate, tier and
// listing has to read the old vocabulary correctly in the meantime.
function writeLegacyEvents(events: [string, string, Record<string, unknown>][]): void {
  const raw = new Database(join(dir, 'test.db'));
  const insert = raw.prepare('INSERT INTO events (ts, subject_id, event_type, actor, payload) VALUES (?, ?, ?, ?, ?)');
  events.forEach(([id, type, payload], i) => {
    insert.run(`2026-09-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`, id, type, JSON.stringify(mason), JSON.stringify(payload));
  });
  raw.close();
  store.rebuild();
}

const created = (id: string, status: string): [string, string, Record<string, unknown>] =>
  [id, 'created', { id, title: id, body: 'written in the old words', status }];

describe('a store written before R-46', () => {
  it('reads every pre-R-46 word in today\'s vocabulary, and replays its events unchanged', () => {
    writeLegacyEvents([
      created('R-90', 'parked'),
      created('R-91', 'shaping'),
      created('R-92', 'ready'),
      created('R-93', 'shipped_watching'),
      created('R-94', 'shipped_stable'),
      created('R-95', 'archived'),
      created('R-96', 'ready'),
      // A pre-R-46 go carries no status in its payload: replaying it must
      // still materialize 'ship_next', the word it wrote when it happened.
      ['R-96', 'ship_next_set', { decided_by: 'operator', reason: 'Sample approval.' }],
    ]);

    expect(store.getProject('R-96').status).toBe('ship_next');
    expect(store.authorizedProjects().map((p) => p.id)).toEqual(['R-96']);
    expect(store.shippedProjects().map((p) => p.id).sort()).toEqual(['R-93', 'R-94']);
    // The ranked list drops the shipped and terminal families whatever word
    // they carry, and tiers the rest by what those words always meant.
    expect(store.rankProjects().map((r) => r.project.id)).toEqual(['R-96', 'R-91', 'R-92', 'R-90']);
    expect(store.rankProjects()[0]!.explanation).toContain('ACTIVE');

    // The shipped door admits the legacy source: a go is a go.
    store.updateProject(mason, { project_id: 'R-96', note: 'built, watching', status: 'Monitoring' });
    expect(store.getProject('R-96')).toMatchObject({ status: 'Monitoring', closed_at: expect.any(String) });

    // A legacy archive is still terminal, and hiding it does not reopen it.
    expect(() => store.updateProject(mason, { project_id: 'R-95', note: 'reopen', status: 'Proposed' })).toThrow(/terminal/);
    expect(store.updateProject(mason, { project_id: 'R-95', note: 'off the surfaces', archived: true }).project.archived).toBe(1);
    expect(store.getProject('R-95').status).toBe('archived');
  });

  it('judges a legacy row\'s readiness as a field, leaving its stored word alone', () => {
    writeLegacyEvents([created('R-97', 'parked')]);
    const { project } = store.recordReadinessVerdict(bosun, {
      project_id: 'R-97', reviewed_revision: store.readinessRevision('R-97'), verdict: 'pass', note: 'enough is known',
    });
    expect(project).toMatchObject({ status: 'parked', readiness: 'shaped' });
    // And that shaped reading is what the go gate reads.
    expect(store.setShipNext(mason, { project_id: 'R-97', decided_by: 'operator', reason: 'go' }).project.status).toBe('Planned');
  });
});

describe('the R-46 vocabulary migration', () => {
  // What became of each shelved row, as the operator running the migration
  // supplies it. The product carries no row ids of its own, so a judgment
  // arrives here or not at all.
  const SHELVED = {
    'R-75': { status: 'Completed' as const, reason: 'delivered under another initiative' },
    'R-72': { status: 'Canceled' as const, reason: 'superseded, with no remaining deliverable' },
    'R-73': { status: 'Canceled' as const, reason: 'dropped with no outcome recorded' },
  };

  // One row per legacy word, plus the two kinds nobody can map by rule: a
  // parked row with a go on its record, and an archive with no judgment
  // supplied.
  function legacyRows(): void {
    writeLegacyEvents([
      created('R-71', 'parked'), // a raw idea, never authorized
      created('R-72', 'archived'), // shelved: superseded
      created('R-73', 'archived'), // shelved: dropped
      created('R-74', 'shaping'),
      created('R-75', 'archived'), // shelved: delivered elsewhere
      created('R-76', 'shipped_stable'),
      created('R-77', 'shipped_watching'),
      created('R-78', 'ship_next'),
      created('R-79', 'ready'),
      created('R-80', 'archived'), // no judgment recorded for this one
      // A go, then stood down. The status word is `parked` like the raw
      // idea's, and only its history says the two are different facts.
      created('R-81', 'ready'),
      ['R-81', 'ship_next_set', { decided_by: 'operator', reason: 'go for the next release' }],
      ['R-81', 'updated', { note: 'paused pending a plan', diffs: { status: { from: 'ship_next', to: 'parked' } } }],
    ]);
  }

  it('maps every stored word to the reading it always had, and says why per row', () => {
    legacyRows();
    const plan = store.migrateR46(mason, { apply: true, shelved: SHELVED });
    expect(plan.applied).toBe(true);

    const read = (id: string) => {
      const p = store.getProject(id);
      return { status: p.status, readiness: p.readiness, archived: p.archived };
    };
    // An idea nobody authorized, and the delivery that was — same old word.
    expect(read('R-71')).toEqual({ status: 'Proposed', readiness: 'raw idea', archived: 0 });
    expect(read('R-81')).toEqual({ status: 'Paused', readiness: 'shaped', archived: 0 });
    // Refinement was a status; it is a field now.
    expect(read('R-74')).toEqual({ status: 'Proposed', readiness: 'shaped', archived: 0 });
    expect(read('R-79')).toEqual({ status: 'Proposed', readiness: 'shaped', archived: 0 });
    // The go, and the two shipped words. An authorized row is shaped by the
    // gate that authorized it, so the stored default must not survive on it;
    // on a delivered row readiness is not a reading and is left alone.
    expect(read('R-78')).toEqual({ status: 'Active', readiness: 'shaped', archived: 0 });
    expect(read('R-77').status).toBe('Monitoring');
    expect(read('R-76').status).toBe('Completed');
    // The three judgment calls: what became of it, then hidden.
    expect(read('R-75')).toMatchObject({ status: 'Completed', archived: 1 });
    expect(read('R-72')).toMatchObject({ status: 'Canceled', archived: 1 });
    expect(read('R-73')).toMatchObject({ status: 'Canceled', archived: 1 });

    const why = (id: string) => store.getEvents(id).at(-1)!.payload['note'] as string;
    expect(why('R-81')).toContain('the go is on the record and the delivery was stood down');
    expect(why('R-71')).toContain('no go on the record');
    expect(why('R-72')).toContain('superseded, with no remaining deliverable');
    expect(why('R-71')).toContain('no judgment was re-made');
  });

  it('leaves an archive nobody judged alone, and asks for the call', () => {
    legacyRows();
    const plan = store.migrateR46(mason, { apply: true, shelved: SHELVED });
    expect(plan.undecided.map((u) => u.id)).toEqual(['R-80']);
    expect(plan.undecided[0]!.reason).toMatch(/archived with no judgment supplied/);
    // Untouched, and still reading as Canceled until someone decides.
    expect(store.getProject('R-80').status).toBe('archived');
    expect(store.getEvents('R-80')).toHaveLength(1);
  });

  // The migration ships in a public product and row ids are minted per
  // installation, so a judgment the operator did not supply must never be
  // supplied by the product: one installation's row id is not another's.
  it('judges no shelved row by id when no judgment is supplied', () => {
    legacyRows();
    const plan = store.migrateR46(mason, { apply: true });

    expect(plan.undecided.map((u) => u.id).sort()).toEqual(['R-72', 'R-73', 'R-75', 'R-80']);
    expect(plan.decisions.map((d) => d.id)).not.toContain('R-72');
    for (const id of ['R-72', 'R-73', 'R-75', 'R-80']) {
      expect(store.getProject(id).status).toBe('archived');
      expect(store.getProject(id).archived).toBe(0);
      expect(store.getEvents(id)).toHaveLength(1);
    }
    // The rows that map by rule are unaffected: only the shelved ones wait.
    expect(store.getProject('R-77').status).toBe('Monitoring');
  });

  it('refuses a judgment this store cannot apply, rather than ignoring it', () => {
    legacyRows();
    // A mistyped id would otherwise leave the row it meant sitting undecided
    // while the report read as though every call had been made.
    expect(() => store.migrateR46(mason, { apply: false, shelved: { 'R-999': SHELVED['R-72'] } }))
      .toThrow(/R-999 is not a row in this installation/);
    // And a row that maps by rule is not the operator's to re-decide.
    expect(() => store.migrateR46(mason, { apply: false, shelved: { 'R-77': SHELVED['R-72'] } }))
      .toThrow(/stored as "shipped_watching", not archived/);
  });

  it('reads an operator judgments file, and says what is wrong with a bad one', () => {
    expect(parseR46Judgments({ 'R-72': { status: 'Canceled', reason: ' dropped ' } }))
      .toEqual({ 'R-72': { status: 'Canceled', reason: 'dropped' } });
    expect(() => parseR46Judgments([])).toThrow(/keyed by row id/);
    expect(() => parseR46Judgments({ 'R4': { status: 'Canceled', reason: 'x' } })).toThrow(/not a row id/);
    // An archived row was finished or dropped; it cannot be revived into the
    // live ladder by a migration that is only renaming words.
    expect(() => parseR46Judgments({ 'R-72': { status: 'Active', reason: 'x' } })).toThrow(/Completed or Canceled/);
    expect(() => parseR46Judgments({ 'R-72': { status: 'Canceled', reason: '  ' } })).toThrow(/needs a reason/);
  });

  it('writes nothing without --apply, and the plan is the report', () => {
    legacyRows();
    const before = JSON.stringify(store.dumpState());
    const plan = store.migrateR46(mason, { apply: false, shelved: SHELVED });
    expect(plan.applied).toBe(false);
    expect(plan.decisions).toHaveLength(10);
    expect(JSON.stringify(store.dumpState())).toBe(before);

    const report = formatR46Plan(plan);
    expect(report).toContain('plan only, nothing written: 10 of 11 rows');
    // Every count states its denominator in the same sentence.
    expect(report).toContain('10 of 11 rows migrate; 0 already carry a new word; 1 await');
    expect(report).toContain('parked → Paused: 1');
    expect(report).toContain('parked → Proposed: 1');
    expect(report).toContain('Re-run with --apply');
  });

  it('is a one-shot: a second run has nothing to write', () => {
    legacyRows();
    store.migrateR46(mason, { apply: true, shelved: SHELVED });
    const events = store.dumpState()['projects']!.length;

    const again = store.migrateR46(mason, { apply: true, shelved: SHELVED });
    expect(again.decisions).toHaveLength(0);
    expect(again.already).toEqual(['R-71', 'R-72', 'R-73', 'R-74', 'R-75', 'R-76', 'R-77', 'R-78', 'R-79', 'R-81'].sort((a, b) => Number(a.slice(2)) - Number(b.slice(2))));
    // The unjudged archive is neither migrated nor counted as done.
    expect(again.undecided.map((u) => u.id)).toEqual(['R-80']);
    expect(store.dumpState()['projects']!.length).toBe(events);

    // And the report for an already-migrated store says that plainly,
    // instead of printing denominators with no rows under them.
    const report = formatR46Plan(again);
    expect(report).toContain('nothing to migrate: 10 of 11 rows already carry a word from the seven');
    expect(report).toContain('R-80');
    expect(report).not.toContain('--apply');
  });

  it('rewrites no event and fabricates no closing date, and replays exactly', () => {
    legacyRows();
    const history = store.getEvents('R-81').map((e) => `${e.event_type}:${JSON.stringify(e.payload)}`);
    const beforeCount = (['R-71', 'R-72', 'R-81'] as const).map((id) => store.getEvents(id).length);

    store.migrateR46(mason, { apply: true, shelved: SHELVED });

    // Every prior event stands exactly as recorded; the migration only appends.
    expect(store.getEvents('R-81').map((e) => `${e.event_type}:${JSON.stringify(e.payload)}`).slice(0, 3)).toEqual(history);
    expect((['R-71', 'R-72', 'R-81'] as const).map((id) => store.getEvents(id).length)).toEqual(beforeCount.map((n) => n + 1));
    // A row that was already closed does not get today's date as its close.
    expect(store.getProject('R-76').closed_at).toBeNull();
    expect(store.getProject('R-72').closed_at).toBeNull();

    const after = JSON.stringify(store.dumpState());
    store.rebuild();
    expect(JSON.stringify(store.dumpState())).toBe(after);
  });

  it('a migrated store reads through the same gates as before', () => {
    legacyRows();
    store.migrateR46(mason, { apply: true, shelved: SHELVED });

    expect(store.authorizedProjects().map((p) => p.id)).toEqual(['R-78']);
    // R-75 is Completed AND hidden: after R-46 those are two facts, so the
    // shipped family includes it and the surfaces apply the hide flag.
    expect(store.shippedProjects().map((p) => p.id).sort()).toEqual(['R-75', 'R-76', 'R-77']);
    expect(store.shippedProjects().filter((p) => !p.archived).map((p) => p.id).sort()).toEqual(['R-76', 'R-77']);
    // A Paused delivery is still a paused delivery: it takes no go without a
    // readiness verdict of its own, and it is not in the ranked work phase.
    expect(store.rankProjects().map((r) => r.project.id)).toEqual(['R-78', 'R-74', 'R-79', 'R-71', 'R-81']);
    // Terminal is still terminal after the rename.
    expect(() => store.updateProject(mason, { project_id: 'R-72', note: 'reopen', status: 'Proposed' })).toThrow(/terminal/);
  });
});

describe('claims, citations, ranking', () => {
  it('judgments are never naked numbers', () => {
    const p = store.createProject(mason, { title: 'T' });
    expect(() => store.recordClaim(mason, { project_id: p.id, kind: 'value', level: 'high', reason: ' ' })).toThrow(/reason/);
    expect(() => store.recordClaim(mason, { project_id: p.id, kind: 'effort', reason: 'r' })).toThrow(/size/);
    const c = store.recordClaim(mason, { project_id: p.id, kind: 'effort', size: 'L', predicted_usd: 40, reason: 'store + view + seam' });
    expect(c.author).toBe('mason');
    expect(c.predicted_usd).toBe(40);
  });

  it('citations need a real objective and a how-claim', () => {
    const p = store.createProject(mason, { title: 'T' });
    expect(() => store.cite(mason, { project_id: p.id, objective_id: 'OBJ-9', claim: 'x' })).toThrow(/not in the charter/);
    store.setCharterItem(mason, { shape: 'objective', statement: 'Ship in public', horizon: 'standing', rank: 1, source: '~/charter.md' });
    expect(() => store.cite(mason, { project_id: p.id, objective_id: 'OBJ-1' })).toThrow(/claim/);
    const cites = store.cite(mason, { project_id: p.id, objective_id: 'OBJ-1', claim: 'because it ships publicly alongside Helmo' });
    expect(cites).toHaveLength(1);
  });

  it('rank derives from facts first, judgments within tier, and explains itself', () => {
    store.setCharterItem(mason, { shape: 'objective', statement: 'O1', horizon: 'near', rank: 1, source: 's' });
    const ready = store.createProject(mason, { title: 'ready-high', status: 'shaping' });
    store.updateProject(bosun, { project_id: ready.id, note: 'ok', status: 'ready' });
    const readyLow = store.createProject(mason, { title: 'ready-low', status: 'shaping' });
    store.updateProject(bosun, { project_id: readyLow.id, note: 'ok', status: 'ready' });
    const shaping = store.createProject(mason, { title: 'shaping', status: 'shaping' });
    const parked = store.createProject(mason, { title: 'parked' });

    store.recordClaim(mason, { project_id: ready.id, kind: 'value', level: 'high', reason: 'r' });
    store.recordClaim(mason, { project_id: readyLow.id, kind: 'value', level: 'low', reason: 'r' });
    store.cite(mason, { project_id: ready.id, objective_id: 'OBJ-1', claim: 'directly' });

    const order = store.rankProjects().map((r) => r.project.title);
    expect(order).toEqual(['ready-high', 'ready-low', 'shaping', 'parked']);

    const top = store.rankProjects()[0]!;
    expect(top.explanation).toContain('1st');
    expect(top.explanation).toContain('shaped, no blockers');
    expect(top.explanation).toContain('advances OBJ-1');
    expect(top.explanation).toContain('value high (mason');
  });

  it('a blocked project sinks below shaping and the blocker releases by shipping', () => {
    const a = store.createProject(mason, { title: 'A', status: 'shaping' });
    store.updateProject(bosun, { project_id: a.id, note: 'ok', status: 'ready' });
    const b = store.createProject(mason, { title: 'B', status: 'shaping' });
    store.link(mason, a.id, b.id, 'blocks', 'add');

    expect(store.blockedBy(a.id)).toEqual([b.id]);
    const order = store.rankProjects().map((r) => r.project.title);
    expect(order).toEqual(['B', 'A']); // shaping B outranks blocked-ready A

    store.updateProject(bosun, { project_id: b.id, note: 'ok', status: 'ready' });
    store.setShipNext(mason, { project_id: b.id, decided_by: 'operator', reason: 'go' });
    store.updateProject(bosun, { project_id: b.id, note: 'done, watching', status: 'shipped_watching' });
    expect(store.blockedBy(a.id)).toEqual([]);
  });

  it('a blocked project never floats above the unblocked prerequisite it waits on (H-441)', () => {
    // The 2026-08-27 board shape: keystone R-12 parked and unblocked; R-13,
    // R-14 parked and waiting on it; R-15 parked and waiting on R-14. The old
    // tiering put blocked (4) above parked (5), ranking the keystone last.
    const keystone = store.createProject(mason, { title: 'keystone' });
    const waiter1 = store.createProject(mason, { title: 'waiter1' });
    const waiter2 = store.createProject(mason, { title: 'waiter2' });
    const chained = store.createProject(mason, { title: 'chained' });
    store.link(mason, waiter1.id, keystone.id, 'blocks', 'add');
    store.link(mason, waiter2.id, keystone.id, 'blocks', 'add');
    store.link(mason, chained.id, waiter2.id, 'blocks', 'add');
    store.recordClaim(mason, { project_id: keystone.id, kind: 'value', level: 'high', reason: 'r' });
    store.recordClaim(mason, { project_id: waiter1.id, kind: 'value', level: 'high', reason: 'r' });

    const order = store.rankProjects().map((r) => r.project.title);
    expect(order[0]).toBe('keystone');
    expect(order.indexOf('keystone')).toBeLessThan(order.indexOf('waiter1'));
    expect(order.indexOf('keystone')).toBeLessThan(order.indexOf('waiter2'));
  });

  it('blocks cycles are refused', () => {
    const a = store.createProject(mason, { title: 'A' });
    const b = store.createProject(mason, { title: 'B' });
    store.link(mason, a.id, b.id, 'blocks', 'add');
    expect(() => store.link(mason, b.id, a.id, 'blocks', 'add')).toThrow(/cycle/);
  });
});

describe('charter projection and actuals', () => {
  it('objectives and bets upsert by id with drift-visible provenance', () => {
    const o = store.setCharterItem(mason, { shape: 'objective', statement: 'v1', horizon: 'near', rank: 2, source: 'doc' });
    const o2 = store.setCharterItem(mason, { shape: 'objective', id: o.id, statement: 'v2', horizon: 'near', rank: 1, source: 'doc' });
    expect(o2.id).toBe(o.id);
    expect(store.listObjectives()).toHaveLength(1);
    expect(store.listObjectives()[0]!.statement).toBe('v2');

    const bet = store.setCharterItem(mason, { shape: 'bet', statement: 'agents can shape well', stake: 'the shaping loop', falsifier: 'ready projects bounce off builders', source: 'doc' });
    expect(bet.id).toBe('BET-1');
    expect(() => store.setCharterItem(mason, { shape: 'bet', statement: 's', source: 'doc' })).toThrow(/stake/);
  });

  it('a minted id never replaces an item written with an explicit id', () => {
    // H-2220: explicit ids never advanced the counter, so the next mint handed
    // out OBJ-2 while OBJ-1..OBJ-6 existed and silently overwrote it.
    for (let n = 1; n <= 6; n++) {
      store.setCharterItem(mason, { shape: 'objective', id: `OBJ-${n}`, statement: `O${n}`, horizon: 'near', rank: n, source: 'doc' });
    }
    store.setCharterItem(mason, { shape: 'bet', id: 'BET-4', statement: 'b', stake: 's', falsifier: 'f', source: 'doc' });
    const before = store.listObjectives().map((o) => [o.id, o.statement, o.rank]);
    const minted = store.setCharterItem(mason, { shape: 'objective', statement: 'new', horizon: 'near', rank: 7, source: 'doc' });
    expect(minted.id).toBe('OBJ-7');
    expect(store.listObjectives().filter((o) => o.id !== 'OBJ-7').map((o) => [o.id, o.statement, o.rank])).toEqual(before);
    expect(store.setCharterItem(mason, { shape: 'bet', statement: 'b2', stake: 's', falsifier: 'f', source: 'doc' }).id).toBe('BET-5');
    expect(store.setCharterItem(mason, { shape: 'objective', statement: 'next', horizon: 'near', rank: 8, source: 'doc' }).id).toBe('OBJ-8');
  });

  it('a stale counter in an existing store mints past the highest id instead of overwriting', () => {
    const o = store.setCharterItem(mason, { shape: 'objective', statement: 'first', horizon: 'near', rank: 1, source: 'doc' });
    store.setCharterItem(mason, { shape: 'objective', id: 'OBJ-2', statement: 'second', horizon: 'near', rank: 2, source: 'doc' });
    store.createProject(mason, { title: 'one' });
    store.close();
    // A store as found in the field: the counters point at live ids.
    const raw = new Database(join(dir, 'test.db'));
    raw.prepare("UPDATE meta SET value = '1' WHERE key IN ('next_OBJ', 'next_R')").run();
    raw.close();
    store = new Store(join(dir, 'test.db'));
    expect(store.setCharterItem(mason, { shape: 'objective', statement: 'third', horizon: 'near', rank: 3, source: 'doc' }).id).toBe('OBJ-3');
    expect(store.createProject(mason, { title: 'two' }).id).toBe('R-2');
    expect(store.listObjectives().find((x) => x.id === o.id)!.statement).toBe('first');
    expect(store.listObjectives().find((x) => x.id === 'OBJ-2')!.statement).toBe('second');
  });

  it('refuses unsafe explicit charter ids without poisoning later mints', () => {
    expect(() => store.setCharterItem(mason, {
      shape: 'objective', id: 'OBJ-9007199254740993', statement: 'unsafe', horizon: 'near', rank: 1, source: 'doc',
    })).toThrow(/safe integer suffix/);
    expect(() => store.setCharterItem(mason, {
      shape: 'bet', id: 'BET-99999999999999999999', statement: 'unsafe', stake: 's', falsifier: 'f', source: 'doc',
    })).toThrow(/safe integer suffix/);
    expect(() => store.setCharterItem(mason, {
      shape: 'objective', id: 'OBJ-abc', statement: 'unsafe', horizon: 'near', rank: 1, source: 'doc',
    })).toThrow(/safe integer suffix/);

    expect(store.setCharterItem(mason, {
      shape: 'objective', statement: 'safe', horizon: 'near', rank: 1, source: 'doc',
    }).id).toBe('OBJ-1');
    expect(store.setCharterItem(mason, {
      shape: 'bet', statement: 'safe', stake: 's', falsifier: 'f', source: 'doc',
    }).id).toBe('BET-1');
  });

  it('refuses a mint that collides with an unsafe id already in the store', () => {
    store.close();
    const raw = new Database(join(dir, 'test.db'));
    raw.prepare(`INSERT INTO objectives (id, statement, horizon, rank, source, derived_at)
      VALUES ('OBJ-9007199254740992', 'legacy', 'near', 1, 'doc', '2026-01-01T00:00:00.000Z')`).run();
    raw.close();
    store = new Store(join(dir, 'test.db'));

    expect(() => store.setCharterItem(mason, {
      shape: 'objective', statement: 'next', horizon: 'near', rank: 2, source: 'doc',
    })).toThrow(/refusing to mint OBJ-9007199254740992: it already exists/);
  });

  it('actuals are absolute rollups', () => {
    const p = store.createProject(mason, { title: 'T' });
    store.recordActual(bosun, { project_id: p.id, actual_usd: 12.5, note: '3 tickets tagged r-1' });
    store.recordActual(bosun, { project_id: p.id, actual_usd: 20, note: '5 tickets tagged r-1' });
    expect(store.getProject(p.id).actual_usd).toBe(20);
  });
});

describe('the update precondition', () => {
  it('a read hands back a revision, and the write that used it is accepted', () => {
    const p = store.createProject(mason, { title: 'T', body: 'first sketch', status: 'shaping' });
    const rev = store.revisionOf(p.id);
    expect(rev).toBeGreaterThanOrEqual(1);
    const { project, revision } = store.updateProject(mason, {
      project_id: p.id,
      note: 'shaped it up',
      body: 'the full plan',
      if_revision: rev,
    });
    expect(project.body).toBe('the full plan');
    expect(revision).toBeGreaterThan(rev);
    // And the revision the write returned is immediately usable as the next one.
    expect(() => store.updateProject(mason, { project_id: p.id, note: 'more', body: 'more still', if_revision: revision })).not.toThrow();
  });

  it('a readiness judgment cannot land on a description rewritten after it was read', () => {
    // The interleaving this exists for: bosun reads a shaped project and judges
    // it ready; mason rewrites the body before bosun's write lands. Without the
    // precondition the 'ready' stands on text bosun never read.
    const p = store.createProject(mason, { title: 'T', body: 'the reviewed plan', status: 'shaping' });
    const asRead = store.revisionOf(p.id);
    store.updateProject(mason, { project_id: p.id, note: 'second thoughts', body: 'a different piece of work' });

    expect(() =>
      store.updateProject(bosun, { project_id: p.id, note: 'enough is known to commit', status: 'ready', if_revision: asRead }),
    ).toThrow(/has moved since you read it/);
    expect(store.getProject(p.id).status).toBe('shaping');
  });

  it('a refused write stores nothing at all — no event, no state change', () => {
    const p = store.createProject(mason, { title: 'T', body: 'approved scope', status: 'shaping' });
    const asRead = store.revisionOf(p.id);
    store.updateProject(bosun, { project_id: p.id, note: 'noting it', unpark_condition: 'never' });
    const state = JSON.stringify(store.dumpState());
    const events = store.getEvents(p.id).length;

    expect(() => store.updateProject(mason, { project_id: p.id, note: 'my rewrite', body: 'my scope', if_revision: asRead })).toThrow();
    expect(store.getEvents(p.id).length).toBe(events);
    expect(JSON.stringify(store.dumpState())).toBe(state);
    store.rebuild();
    expect(JSON.stringify(store.dumpState())).toBe(state);
  });

  it('the refusal names who moved it, and a revision the project never had says so', () => {
    const p = store.createProject(mason, { title: 'T', status: 'shaping' });
    const asRead = store.revisionOf(p.id);
    store.recordClaim(bosun, { project_id: p.id, kind: 'value', level: 'high', reason: 'r' });
    expect(() => store.updateProject(mason, { project_id: p.id, note: 'n', body: 'b', if_revision: asRead })).toThrow(/claim_recorded by bosun/);
    expect(() => store.updateProject(mason, { project_id: p.id, note: 'n', body: 'b', if_revision: 9999 })).toThrow(/not one R-1 has ever been at/);
  });

  it('any write against the project moves its revision, not only an update', () => {
    store.setCharterItem(mason, { shape: 'objective', statement: 'O', horizon: 'near', rank: 1, source: 's' });
    const p = store.createProject(mason, { title: 'T', status: 'shaping' });
    const other = store.createProject(mason, { title: 'Other' });
    let rev = store.revisionOf(p.id);
    for (const write of [
      () => store.recordClaim(mason, { project_id: p.id, kind: 'effort', size: 'M', reason: 'r' }),
      () => store.cite(mason, { project_id: p.id, objective_id: 'OBJ-1', claim: 'how' }),
      () => store.link(mason, p.id, other.id, 'relates', 'add'),
      () => store.recordActual(bosun, { project_id: p.id, actual_usd: 2, note: '1 ticket' }),
    ]) {
      write();
      const after = store.revisionOf(p.id);
      expect(after).toBeGreaterThan(rev);
      rev = after;
    }
    // A write recorded against a different project does not move this one's.
    store.updateProject(mason, { project_id: other.id, note: 'park', status: 'parked', unpark_condition: 'when T ships' });
    expect(store.revisionOf(p.id)).toBe(rev);
  });

  it("sees another connection's write, not only this process's", () => {
    // The race is between processes — an interactive session's and a
    // bash-loop agent's — so the comparison has to read committed state from
    // the file, not anything this Store remembers.
    const p = store.createProject(mason, { title: 'T', body: 'approved scope', status: 'shaping' });
    const asRead = store.revisionOf(p.id);
    const second = new Store(join(dir, 'test.db'));
    try {
      second.updateProject(bosun, { project_id: p.id, note: 'theirs', body: 'their scope' });
    } finally {
      second.close();
    }
    expect(() => store.updateProject(mason, { project_id: p.id, note: 'mine', body: 'my scope', if_revision: asRead })).toThrow(/has moved since you read it/);
    expect(store.getProject(p.id).body).toBe('their scope');
  });

  it('a caller that passes no revision behaves exactly as before', () => {
    const p = store.createProject(mason, { title: 'T', body: 'first', status: 'shaping' });
    store.updateProject(bosun, { project_id: p.id, note: 'theirs', body: 'theirs' });
    const { project } = store.updateProject(mason, { project_id: p.id, note: 'mine', body: 'mine' });
    expect(project.body).toBe('mine'); // last write still wins — nothing is now conditional by default
  });

  it('a revision that is not a revision is refused before anything is read', () => {
    const p = store.createProject(mason, { title: 'T', status: 'shaping' });
    for (const bad of [0, -1, 1.5, '1' as unknown as number, Number.NaN]) {
      expect(() => store.updateProject(mason, { project_id: p.id, note: 'n', body: 'b', if_revision: bad })).toThrow(/if_revision must be/);
    }
    expect(store.getEvents(p.id).length).toBe(1);
  });

  it('the precondition is compared inside the write transaction, where nothing can move', () => {
    // Structural, because this is the whole point: checked before the
    // transaction it is checked at the moment it cannot hold. The read, the
    // rule checks and the diffs all sit outside; the comparison must not.
    const src = readFileSync(new URL('../src/store.ts', import.meta.url), 'utf8');
    const body = src.slice(src.indexOf('updateProject(actor: Actor'), src.indexOf('private assertRevision'));
    expect(body.indexOf('assertRevision')).toBeGreaterThan(body.indexOf('this.db.transaction'));
  });
});

describe('the read the precondition depends on', () => {
  /** Commit a real write from a second connection the first time `fn` runs —
   *  the worst possible moment being exactly after one of the read's queries
   *  has returned and before the next one runs. */
  function commitOnceDuring(fn: () => void): () => void {
    const real = store.getProject.bind(store);
    let fired = false;
    (store as unknown as { getProject: (id: string) => unknown }).getProject = (id: string) => {
      const row = real(id);
      if (!fired) {
        fired = true;
        fn();
      }
      return row;
    };
    // Deleting the own property falls back to the prototype's method.
    return () => { delete (store as unknown as Record<string, unknown>)['getProject']; };
  }

  it('a writer committing mid-read cannot pair an old body with a new revision', () => {
    // The precondition is only as good as the read that hands out the token.
    // Read the project and its revision in two snapshots and a writer landing
    // between them gives the caller text it can no longer write over — and a
    // revision that says it can. Then 'ready' stands on the replacement, which
    // is the same corruption, rebuilt out of the read side.
    const p = store.createProject(mason, { title: 'T', body: 'the reviewed plan', status: 'shaping' });
    const second = new Store(join(dir, 'test.db'));
    const restore = commitOnceDuring(() =>
      second.updateProject(mason, { project_id: p.id, note: 'second thoughts', body: 'a different piece of work' }),
    );
    let snap;
    try {
      snap = store.projectSnapshot(p.id);
    } finally {
      restore();
      second.close();
    }

    expect(snap.project.body).toBe('the reviewed plan'); // what the read returned
    expect(() =>
      store.updateProject(bosun, { project_id: p.id, note: 'enough is known to commit', status: 'ready', if_revision: snap.revision }),
    ).toThrow(/has moved since you read it/);
    expect(store.getProject(p.id).status).toBe('shaping');
  });

  it('the snapshot hands back every fact one read of a project returns', () => {
    store.setCharterItem(mason, { shape: 'objective', statement: 'O', horizon: 'near', rank: 1, source: 's' });
    const p = store.createProject(mason, { title: 'T', body: 'plan', status: 'shaping' });
    const blocker = store.createProject(mason, { title: 'Blocker', status: 'shaping' });
    store.link(mason, p.id, blocker.id, 'blocks', 'add');
    store.recordClaim(mason, { project_id: p.id, kind: 'value', level: 'high', reason: 'r' });
    store.cite(mason, { project_id: p.id, objective_id: 'OBJ-1', claim: 'how' });

    const snap = store.projectSnapshot(p.id);
    expect(snap.project.title).toBe('T');
    expect(snap.revision).toBe(store.revisionOf(p.id));
    expect(snap.blocked_by).toEqual([blocker.id]);
    expect(snap.deps.outgoing).toHaveLength(1);
    expect(snap.claims).toHaveLength(1);
    expect(snap.citations).toHaveLength(1);
    expect(snap.events.length).toBeGreaterThan(1);
  });

  it('the revision covers this project, not the graph around it', () => {
    // A limit worth pinning down rather than discovering: blocked_by and
    // incoming deps are facts about OTHER projects, and those move without
    // appending anything here. A caller deciding on the dependency graph needs
    // more than this token, and the tool description says so.
    const p = store.createProject(mason, { title: 'T', status: 'shaping' });
    const blocker = store.createProject(mason, { title: 'Blocker', status: 'shaping' });
    const elsewhere = store.createProject(mason, { title: 'Elsewhere' });
    store.link(mason, p.id, blocker.id, 'blocks', 'add');
    const rev = store.revisionOf(p.id);
    expect(store.projectSnapshot(p.id).blocked_by).toEqual([blocker.id]);

    store.updateProject(bosun, { project_id: blocker.id, note: 'not doing it', status: 'archived' });
    store.link(bosun, elsewhere.id, p.id, 'relates', 'add');

    const after = store.projectSnapshot(p.id);
    expect(after.blocked_by).toEqual([]); // changed
    expect(after.deps.incoming).toHaveLength(1); // changed
    expect(after.revision).toBe(rev); // and the revision did not
  });
});

describe('the invariant', () => {
  it('rebuild from the event log reproduces the materialized state exactly', () => {
    store.setCharterItem(mason, { shape: 'objective', statement: 'O', horizon: 'long', rank: 1, source: 's' });
    const a = store.createProject(mason, { title: 'A', body: 'plan', status: 'shaping' });
    const b = store.createProject(mason, { title: 'B' });
    store.updateProject(bosun, { project_id: a.id, note: 'ok', status: 'ready' });
    store.recordClaim(mason, { project_id: a.id, kind: 'value', level: 'high', reason: 'r' });
    store.recordClaim(mason, { project_id: a.id, kind: 'effort', size: 'M', predicted_usd: 15, reason: 'r' });
    store.cite(mason, { project_id: a.id, objective_id: 'OBJ-1', claim: 'how' });
    store.link(mason, b.id, a.id, 'relates', 'add');
    store.setShipNext(mason, { project_id: a.id, decided_by: 'operator', reason: 'go' });
    store.recordActual(bosun, { project_id: a.id, actual_usd: 3, note: '1 ticket' });
    store.updateProject(mason, { project_id: b.id, note: 'park it', status: 'parked', unpark_condition: 'when A ships' });

    const before = JSON.stringify(store.dumpState());
    store.rebuild();
    expect(JSON.stringify(store.dumpState())).toBe(before);
  });

  it('holds when a cite or link is the last event on a project (the updated_at bump lives in apply)', () => {
    store.setCharterItem(mason, { shape: 'objective', statement: 'O', horizon: 'near', rank: 1, source: 's' });
    const a = store.createProject(mason, { title: 'A' });
    const b = store.createProject(mason, { title: 'B' });
    store.cite(mason, { project_id: a.id, objective_id: 'OBJ-1', claim: 'how' });
    store.link(mason, b.id, a.id, 'relates', 'add');

    const before = JSON.stringify(store.dumpState());
    store.rebuild();
    expect(JSON.stringify(store.dumpState())).toBe(before);
  });

  it('swallowed tool-call markup is rejected at the door', () => {
    expect(() => store.createProject(mason, { title: 'x </title> <parameter name="body">oops' })).toThrow(/markup/);
  });
});

describe('the work join is not this store’s to make', () => {
  // R-47 C1: the roadmap store cannot see tickets, so the remaining-work and
  // shipped-milestone readings are joined in `packages/cli/bin/serve.js` by
  // the one process that holds both. The reading a standalone Roadmap view
  // owes is therefore ABSENT, and a surface must render that as unknown —
  // never as "nothing is outstanding". An empty array here would be this
  // store claiming to have looked, which it never can.
  it('leaves remaining work and shipped milestones off every row it serves', () => {
    const a = store.createProject(mason, { title: 'Has tickets somewhere else' });
    const rows = store.dumpState()['projects'] as Record<string, unknown>[];
    for (const row of rows) {
      expect(row).not.toHaveProperty('remaining_work');
      expect(row).not.toHaveProperty('shipped');
    }
    const snapshot = store.projectSnapshot(a.id) as unknown as Record<string, unknown>;
    expect(snapshot).not.toHaveProperty('remaining_work');
    expect(snapshot.project).not.toHaveProperty('remaining_work');
  });
});

describe('ordered lane dispatch', () => {
  it('does not skip a blocked go, does not dispatch twice on one last ticket and replays', () => {
    const shape = (title: string) => {
      const p = store.createProject(mason, { title });
      store.recordReadinessVerdict(bosun, { project_id: p.id, verdict: 'pass',
        reviewed_revision: store.readinessRevision(p.id), note: 'Enough is known.' });
      return p.id;
    };
    const b = shape('Created first but queued second');
    const a = shape('First go');
    const blocker = shape('Not delivered yet');
    const go = (id: string) => store.setShipNext(operator, { project_id: id, decided_by: 'operator', reason: 'Queue it.', lane: 'build' });
    go(a);
    go(b);
    expect(store.authorizedProjects()).toEqual([]);
    expect(store.rankProjects().filter((row) => row.project.status === 'Ready').map((row) => row.project.id)).toEqual([a, b]);
    expect(() => store.updateProject(operator, { project_id: a, status: 'Active', note: 'Too early.' })).toThrow(/dispatch/);
    store.link(operator, a, blocker, 'blocks', 'add');
    const seen: string[] = [];
    const compose = (id: string) => { seen.push(id); return `H-${seen.length}`; };
    expect(store.dispatchReady('build', 'lead', 'H-30', compose)).toBeNull();
    store.link(operator, a, blocker, 'blocks', 'remove');
    expect(store.dispatchReady('build', 'lead', 'H-30', compose)).toEqual({ project: a, ticket: 'H-1' });
    expect(store.dispatchReady('build', 'lead', 'H-31', compose)).toBeNull();
    store.updateProject(mason, { project_id: a, status: 'Active', note: 'Composition complete.' });
    expect(store.dispatchReady('build', 'lead', 'H-30', compose)).toBeNull();
    expect(store.readyQueue().map((row) => row.id)).toEqual([b]);
    expect(store.dispatchReady('build', 'lead', 'H-31', compose)).toEqual({ project: b, ticket: 'H-2' });
    expect(seen).toEqual([a, b]);
    const before = store.dumpState();
    store.rebuild();
    expect(store.dumpState()).toEqual(before);
  });
});
