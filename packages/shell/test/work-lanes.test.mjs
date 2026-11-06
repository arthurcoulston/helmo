import assert from 'node:assert/strict';
import { it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { WorkRecord, filterWorkRows, workLaneKey, workRoutingLabel } from '../src/WorkRecord.tsx';

const row = (id, assignee, lane, group = 'ready') => ({
  id, assignee, lane, title: `Work ${id}`, body: 'Deliver the result.', status: group === 'motion' ? 'in_progress' : 'open',
  workstream: 'fixture', type: 'build', priority: 1, updated_at: '2026-11-06T12:00:00Z',
  tokens_total: 0, cost_usd_total: 0, evidence: [],
  display: { group, held: false, gated: false, waits_on: [], chain: [], progress: null, acceptance: { state: 'not_requested', reason: 'no_completion' } },
});
const rows = [row('H-1', 'builder', 'harness', 'motion'), row('H-2', 'builder', 'product'), row('H-3', 'builder', null, 'blocked'), row('H-4', 'prime', null), row('H-5', null, 'harness', 'scheduled'), row('H-6', 'accounting', 'quarter-end')];
const html = (lane = '', data = {}) => renderToStaticMarkup(React.createElement(WorkRecord, { data: { whole: false, rows, hygiene: [], ...data }, selected: '', lane }));
const text = (markup) => markup.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

it('keeps explicit routing apart from assignment and does not infer General for other roles', () => {
  const rendered = text(html());
  assert.match(rendered, /Routing: Harness Builder/);
  assert.match(rendered, /Routing: Product Builder/);
  assert.match(rendered, /Routing: General Builder \(routing\)/);
  assert.match(rendered, /Unassigned · Routing: Harness Builder/);
  assert.match(rendered, /Routing: Lane: quarter-end/);
  assert.equal(workLaneKey(rows[3]), 'none');
  assert.equal(workRoutingLabel(row('H-7', 'prime', 'harness')), 'Lane: harness');
  assert.match(html(), /title="Claimed by"/);
  assert.match(html(), /title="Assigned to"/);
});
it('filters every status section from the same rows and resets to the complete page', () => {
  assert.deepEqual(filterWorkRows(rows, 'lane:harness').map(r => r.id), ['H-1', 'H-5']);
  assert.deepEqual(filterWorkRows(rows, 'general-builder').map(r => r.id), ['H-3']);
  assert.deepEqual(filterWorkRows(rows, 'none').map(r => r.id), ['H-4']);
  assert.equal(filterWorkRows(rows, '').length, rows.length);
  const rendered = text(html('lane:harness'));
  assert.match(rendered, /In motion · 1/);
  assert.match(rendered, /Scheduled · 1/);
  assert.doesNotMatch(rendered, /Ready ·|Blocked ·|Work H-2|Work H-3|Work H-4/);
  assert.match(rendered, /2 of 6 backlog rows on this page/);
  assert.match(text(html('lane:missing')), /No backlog rows match this lane on this page/);
});
it('uses keyboard-accessible links, escapes arbitrary lane names and names archive totals scope', () => {
  const markup = html('lane:harness', { whole: true, archive: { cursor: 0, limit: 2, returned: 2, closed_total: 8, next_cursor: 2 } });
  assert.match(markup, /aria-label="Backlog lane"/);
  assert.match(markup, /href="\?lane=lane%3Aharness" aria-current="true"/);
  assert.match(markup, /href="\?"[^>]*>All work/);
  assert.match(markup, /whole=1&amp;cursor=2&amp;lane=lane%3Aharness/);
  assert.match(text(markup), /Completed across all lanes 1–2 of 8/);
  assert.match(text(markup), /Requests and grooming above include all lanes/);
  assert.match(html('', { rows: [row('H-8', null, '<other>')] }), /Lane: &lt;other&gt;/);
});
