import { afterEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../src/store.js';
import type { Actor } from '../src/types.js';

const human: Actor = { name: 'principal', kind: 'human' };
const desk: Actor = { name: 'builder', kind: 'agent', model: 'test', version: '1', session: 'meeting:one' };
const worker: Actor = { ...desk, session: 'rev:worker' };
const file = (store: Store, input: { project?: string; labels?: string[]; title?: string; priority?: number } = {}) =>
  store.createTicket(human, { title: 'Test work', body: 'Body', type: 'ops', workstream: 'test', ...input });

afterEach(() => vi.useRealTimers());

describe('meeting marks', () => {
  it('protects exact selectors before queue pagination and refuses direct mutations', () => {
    const s = new Store(':memory:');
    const topic = file(s, { labels: ['topic:delivery'], priority: 0 });
    const explicit = file(s, { priority: 0 });
    const project = file(s, { project: 'R-1', priority: 0 });
    for (let i = 0; i < 60; i++) file(s, { project: 'R-1', priority: 0 });
    const unrelated = file(s, { project: 'R-10', labels: ['topic:delivery-date'] });
    s.startMeeting(desk, { projects: ['R-1'], tickets: [explicit.id], topic: 'delivery' });
    expect(s.listTickets({ ready: true, caller: desk.name, limit: 1 })[0]?.id).toBe(topic.id);
    expect(s.wakeCheck(0, 'test', worker.name).ready_ids).toEqual([unrelated.id]);
    expect(s.wakeCheck(0, 'test', 'other-seat').ready_ids).toContain(topic.id);
    expect(() => s.updateTicket(worker, { ticket_id: explicit.id, status: 'in_progress', note: 'Try direct claim' })).toThrow(/meeting_scope_held/);
    expect(() => s.updateTicket(worker, { ticket_id: project.id, title: 'Try direct edit', note: 'Try direct edit' })).toThrow(/meeting_scope_held/);
    expect(() => s.linkTickets(worker, unrelated.id, project.id, 'relates', 'add')).toThrow(/meeting_scope_held/);
    expect(() => s.updateTicket(worker, { ticket_id: unrelated.id, project: 'R-1', note: 'Try move into scope' })).toThrow(/meeting_scope_held/);
    expect(s.launchClaim(worker, 'test', worker.name, 'run:1').ticket_id).toBe(unrelated.id);
    expect(s.getTicket(explicit.id).status).toBe('open');
    expect(s.getTicket(project.id).title).toBe('Test work');
    s.close();
  });

  it('keeps an overlapping mark and wakes a store-wide seat only when its reserved work is released', () => {
    const s = new Store(':memory:');
    const t = s.createTicket(human, { title: 'Reserved', body: 'Body', type: 'ops', workstream: 'test', assignee: desk.name, project: 'R-1' });
    const first = s.startMeeting(desk, { projects: ['R-1'] });
    const otherDesk = { ...desk, session: 'meeting:two' };
    const second = s.startMeeting(otherDesk, { tickets: [t.id] });
    const before = s.wakeCheck(0, undefined, undefined, undefined, desk.name);
    s.closeMeeting(desk, first.id, 'First handoff');
    const stillMarked = s.wakeCheck(before.max_seq, undefined, undefined, undefined, desk.name);
    expect(stillMarked.meeting_ready).toBeUndefined();
    expect(s.explainReadiness(t.id, worker).nodes[0]?.conditions).toContainEqual(expect.objectContaining({ kind: 'meeting_scope' }));
    s.closeMeeting(otherDesk, second.id, 'Latest handoff');
    expect(s.wakeCheck(stillMarked.max_seq, undefined, undefined, undefined, desk.name).meeting_ready).toBe(true);
    expect(s.meetingHandoff(desk.name, t)).toBe('Latest handoff');
    s.close();
  });

  it('hands off on close and wakes after expiration without inventing a note', () => {
    vi.useFakeTimers();
    const s = new Store(':memory:');
    const a = file(s, { project: 'R-1' });
    const b = file(s, { project: 'R-2' });
    const first = s.startMeeting(desk, { projects: ['R-1'] }, 30);
    const second = s.startMeeting(desk, { projects: ['R-2'] }, 2);
    const before = s.wakeCheck(0, 'test', worker.name);
    expect(before.ready_count).toBe(0);
    expect(() => s.closeMeeting({ ...desk, session: 'meeting:other' }, first.id, 'Wrong owner')).toThrow(/belongs to this session/);
    expect(() => s.closeMeeting(desk, first.id, ' ')).toThrow(/handoff note/);
    expect(() => s.startMeeting(worker, { projects: ['R-1'] })).toThrow(/attended session/);
    s.closeMeeting(desk, first.id, 'Use the signed checklist.');
    const afterClose = s.wakeCheck(before.max_seq, 'test', worker.name);
    expect(afterClose.newly_ready_ids).toEqual([a.id]);
    expect(s.launchClaim(worker, 'test', worker.name, 'run:1')).toMatchObject({ ticket_id: a.id, meeting_handoff: 'Use the signed checklist.' });
    expect(() => s.startMeeting(desk, { projects: ['R-1'] })).toThrow(/already claimed/);
    const afterClaim = s.wakeCheck(afterClose.max_seq, 'test', worker.name);
    expect(afterClaim.ready_ids).not.toContain(b.id);
    const beforeExpiry = afterClaim.max_seq;
    vi.advanceTimersByTime(2100);
    expect(s.openMeetings(desk.name)).toEqual([]);
    const afterExpiry = s.wakeCheck(beforeExpiry, 'test', worker.name);
    expect(afterExpiry.newly_ready_ids).toEqual([b.id]);
    expect(afterExpiry.meeting_ready).toBe(true);
    expect(s.wakeCheck(afterExpiry.max_seq, 'test', worker.name).meeting_ready).toBeUndefined();
    expect(() => s.closeMeeting(desk, second.id, 'Too late')).toThrow(/No active meeting/);
    expect(s.meetingHandoff(desk.name, b)).toBeUndefined();
    const secondWorker = { ...worker, session: 'rev:worker-2' };
    expect(s.launchClaim(secondWorker, 'test', worker.name, 'run:2').ticket_id).toBe(b.id);
    s.close();
  });
});
