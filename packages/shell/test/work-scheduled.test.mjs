import assert from 'node:assert/strict';
import { it } from 'node:test';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import React from 'react';
import { WorkRecord } from '../src/WorkRecord.tsx';

it('renders Scheduled and Blocked counts, dates and the existing record disclosure', () => {
  const make = (id, group, held = false) => ({
    id, title: `Window ${id}`, body: 'The provider requires 72 hours.', status: 'open',
    workstream: 'test', type: 'build', priority: 1, updated_at: '2026-11-06T12:00:00Z',
    not_before: '2030-06-01T12:00:00.000Z', tokens_total: 0, cost_usd_total: 0, evidence: [],
    display: { group, held, gated: true, waits_on: held ? ['H-3'] : [], chain: [], progress: null,
      acceptance: { state: 'not_requested', reason: 'no_completion' } },
  });
  const html = renderToStaticMarkup(React.createElement(WorkRecord, {
    data: { whole: false, rows: [make('H-1', 'scheduled'), make('H-2', 'blocked', true)], hygiene: [] }, selected: '',
  }));
  const text = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  assert.match(text, /Scheduled · 1/);
  assert.match(text, /Blocked · 1/);
  assert.match(text, /Not before 2030-06-01T12:00:00.000Z/);
  assert.match(text, /Waits on H-3/);
  assert.match(text, /On hold/);
  assert.match(html, /Summary of H-1/);
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /\["scheduled", "scheduled"\]/);
});
