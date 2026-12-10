import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import { createReadStream, statSync } from 'node:fs';

const ROADMAP_TABLES = ['events', 'projects', 'deps', 'claims', 'citations', 'objectives', 'bets', 'meta'] as const;
const WORK_TABLES = ['events', 'tickets', 'deps', 'workstreams', 'meta'];
const { path, installation, kind, mode, delayMs } = workerData as { path: string; installation: string | null; kind: 'work' | 'roadmap'; mode: 'readonly' | 'staged' | 'new-backup'; delayMs: number };
try {
  if (delayMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
  // Only a new private staging image is writable. SQLite can then remove
  // the empty WAL/SHM it creates to open a WAL-mode snapshot. No SQL writes
  // are issued in restore, and restore never opens the input with SQLite.
  // New backups explicitly leave WAL mode so standalone inspections don't
  // have to put sidecars next to them.
  const db = new Database(path, { readonly: mode === 'readonly', fileMustExist: true });
  let tables;
  try {
    db.pragma('trusted_schema = OFF');
    if (mode === 'new-backup' && db.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
      throw new Error('could not make a standalone recovery image');
    }
    const integrity = db.pragma('integrity_check') as Array<{ integrity_check: string }>; if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') throw new Error('SQLite integrity check failed');
    if ((db.pragma('foreign_key_check') as unknown[]).length) throw new Error('SQLite foreign-key check failed');
    const actual = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map(r => r.name).sort();
    const tablesToCount = kind === 'work' ? WORK_TABLES : ROADMAP_TABLES;
    const validSchema = kind === 'work'
      ? WORK_TABLES.every(name => actual.includes(name)) && !actual.includes('projects')
      : actual.join('\0') === [...ROADMAP_TABLES].sort().join('\0');
    if (!validSchema) throw new Error(`${kind === 'work' ? 'Work' : 'Roadmap'} application schema does not match`);
    const id = db.prepare("SELECT value FROM meta WHERE key='installation_name'").get() as { value?: string } | undefined; if ((id?.value ?? null) !== installation) throw new Error('backup installation identity does not match');
    tables = Object.fromEntries(tablesToCount.map(name => [name, (db.prepare(`SELECT count(*) AS n FROM ${name}`).get() as { n: number }).n]));
  } finally { db.close(); }
  const bytes = statSync(path).size;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  parentPort?.postMessage({ report: { installation, file: path, sha256: hash.digest('hex'), bytes, tables } });
} catch (error) { parentPort?.postMessage({ error: error instanceof Error ? error.message : String(error) }); }
