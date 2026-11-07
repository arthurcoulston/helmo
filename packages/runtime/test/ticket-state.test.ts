import { expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ticketState } from '../src/helm.js';
import type { GlobalConfig } from '../src/types.js';

it('releases resync suppression when a concrete obstacle changes, but not for a routine note', () => {
  const root = mkdtempSync(join(tmpdir(), 'obstacle-state-'));
  try {
    const record = join(root, 'record.json'), cli = join(root, 'read.cjs');
    writeFileSync(cli, 'process.stdout.write(require("node:fs").readFileSync(process.env.HELMO_DB,"utf8"))');
    const g = { helmo_cli: cli, helmo_db: record } as GlobalConfig;
    const ticket = { id: 'H-1', title: 'Synthetic', status: 'open', obstacle: null };
    writeFileSync(record, JSON.stringify(ticket)); const before = ticketState(g, ticket.id);
    const obstacle = { reason: 'Provider unavailable', resume_when: 'Provider returns' };
    writeFileSync(record, JSON.stringify({ ...ticket, obstacle })); const blocked = ticketState(g, ticket.id);
    expect(blocked).not.toBe(before);
    writeFileSync(record, JSON.stringify({ ...ticket, obstacle, note: 'Checked again' }));
    expect(ticketState(g, ticket.id)).toBe(blocked);
    writeFileSync(record, JSON.stringify(ticket)); expect(ticketState(g, ticket.id)).toBe(before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
