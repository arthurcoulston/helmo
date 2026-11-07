import assert from 'node:assert/strict';
import { it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { WorkRecord, upcomingTree, filterWorkRows } from '../src/WorkRecord.tsx';
const row = (id, deps = [], group = 'ready', lane = 'harness') => ({
  id, title: `Deliver ${id}`, body: 'A useful result.', assignee: 'builder', lane,
  status: group === 'motion' ? 'in_progress' : 'open', workstream: 'fixture', type: 'build', priority: 1,
  updated_at: '2026-11-07T12:00:00Z', tokens_total: 0, cost_usd_total: 0, evidence: [],
  display: { group, waits_on: deps, held: false, gated: false, chain: [], progress: null, acceptance: { state: 'not_requested', reason: 'no_completion' } },
});
const html = (rows, lane = '') => renderToStaticMarkup(React.createElement(WorkRecord, { data: { rows, whole: false, hygiene: [] }, selected: '', lane }));
it('puts prerequisites before dependent work across states at one indentation level, with every title, owner and status visible', () => {
  const rows = [row('H-3', [], 'motion'), row('H-2', ['H-3'], 'blocked'), row('H-1', ['H-2', 'H-4'], 'blocked'), row('H-4'), row('H-5')];
  const tree = upcomingTree(rows, rows);
  assert.deepEqual(tree.map(r => r.id), ['H-3', 'H-2', 'H-4', 'H-1', 'H-5']);
  assert.deepEqual(tree.map(r => r.tree.prefix), ['', '├── ', '├── ', '└── ', '']);
  const markup = html(rows);
  for (const r of rows) {
    assert.equal(markup.split(`id="${r.id}"`).length - 1, 1);
    assert.match(markup, new RegExp(`href="#${r.id}"`));
    assert.ok(markup.includes(r.title));
  }
  assert.match(markup, /In motion · 1/);
  assert.match(markup, /Ready · 2/);
  assert.match(markup, /Blocked · 2/);
  assert.doesNotMatch(markup, /Upcoming/);
  assert.match(markup, /Prerequisite in In motion/);
  assert.match(markup, /Required by work in Blocked/);
  assert.match(markup, /Prerequisite — shown in this tree/);
  assert.match(markup, /Claimed by/);
  assert.match(markup, /Assigned to/);
  assert.match(markup, /In motion/);
  assert.doesNotMatch(markup, /data-state="closed"/);
});
it('shows shared edges without double counting tickets, including a sibling that is also a nested prerequisite', () => {
  for (const rows of [
    [row('H-1', ['H-3']), row('H-2', ['H-3']), row('H-3')],
    [row('H-1', ['H-2', 'H-3']), row('H-2', ['H-3']), row('H-3')],
  ]) {
    const tree = upcomingTree(rows, rows);
    assert.equal(new Set(tree.map(r => r.id)).size, rows.length);
    assert.equal(tree.length, rows.length);
    assert.ok(tree.some(r => r.tree.context.some(c => c.id === 'H-3' && c.reason.startsWith('Shared'))));
    assert.match(html(rows), /Shared prerequisite/);
  }
});
it('keeps filtered matching prerequisites as roots and explains references to excluded or unavailable work', () => {
  const rows = [row('H-1', ['H-2'], 'blocked', 'product'), row('H-2', ['H-3', 'H-99']), row('H-3', [], 'ready', 'product')];
  const filtered = filterWorkRows(rows, 'lane:harness');
  const tree = upcomingTree(filtered, rows);
  assert.deepEqual(tree.map(r => r.id), ['H-2']);
  assert.deepEqual(tree[0].tree.context, [{ id: 'H-1', reason: 'Required by outcome outside this lane' }, { id: 'H-3', reason: 'Prerequisite outside this lane' }, { id: 'H-99', reason: 'Prerequisite unavailable on this page' }]);
  const markup = html(rows, 'lane:harness');
  assert.match(markup, /1 of 3 backlog rows/);
  assert.match(markup, /href="\?whole=1#H-3"/);
  assert.doesNotMatch(markup, /Deliver H-1|Deliver H-3/);
});
it('keeps cycles finite and explicit; completed prerequisites stay out of upcoming trees', () => {
  const rows = [row('H-1', ['H-2']), row('H-2', ['H-1'])];
  assert.equal(upcomingTree(rows, rows).length, 2);
  assert.match(html(rows), /Cycle — prerequisite in this group/);
  const outcome = row('H-4');
  outcome.display.prerequisites = [{ id: 'H-5', status: 'done' }, { id: 'H-6', status: null }];
  assert.deepEqual(upcomingTree([outcome], [outcome])[0].tree.context, [{ id: 'H-6', reason: 'Prerequisite unavailable on this page' }]);
});

it('keeps long chains flat and uses queue order when dependencies do not decide', () => {
  const rows = Array.from({length: 40}, (_, i) => row(`H-${i}`, i < 39 ? [`H-${i+1}`] : []));
  const tree = upcomingTree(rows, rows);
  assert.deepEqual(tree.map(r => r.id), rows.map(r => r.id).reverse());
  assert.ok(tree.every(r => r.tree.prefix.length <= 4));
  const siblings = [row('H-1', ['H-3', 'H-2']), row('H-2'), row('H-3')];
  assert.deepEqual(upcomingTree(siblings, siblings).map(r => r.id), ['H-2', 'H-3', 'H-1']);
});


it('keeps future dates and recurring definitions out of the pickup categories, even with cross-category dependencies', () => {
  const rows = [row('H-1', ['H-2'], 'blocked'), {...row('H-2', [], 'scheduled'), not_before: '2099-01-01'}, {...row('H-3', [], 'standing'), schedule: 'every 1d'}, row('H-4')];
  const markup = html(rows);
  for (const label of ['Blocked', 'Scheduled', 'Standing', 'Ready']) assert.match(markup, new RegExp(`${label} · 1`));
  assert.match(markup, /Prerequisite in Scheduled/);
  assert.match(markup, /Required by work in Blocked/);
  assert.match(markup, /4 of 4 backlog rows/);
  for (const r of rows) assert.equal(markup.split(`id="${r.id}"`).length - 1, 1);
  const ready = markup.slice(markup.indexOf('<section', markup.indexOf('Requests and grooming'))).split('aria-label="Ready"').slice(1).join('aria-label="Ready"').split('</section>')[0];
  assert.ok(ready.includes('Deliver H-4'));
  assert.doesNotMatch(ready, /Deliver H-2|Deliver H-3/);
});

it('renders a Ready chain and fan-out visibly in prerequisite order with unique shallow rows', () => {
  const rows = [row('H-3', ['H-2']), row('H-2', ['H-1']), row('H-4', ['H-1']), row('H-1')];
  const markup = html(rows);
  assert.match(markup, /Ready · 4/);
  assert.doesNotMatch(markup, /aria-label="Blocked"|Upcoming/);
  const ids = [...markup.matchAll(/<tr[^>]* id="(H-\d+)"/g)].map(m => m[1]);
  assert.deepEqual(ids, ['H-1', 'H-2', 'H-3', 'H-4']);
  assert.deepEqual(upcomingTree(rows, rows).map(r => r.tree.prefix), ['', '├── ', '├── ', '└── ']);
});
