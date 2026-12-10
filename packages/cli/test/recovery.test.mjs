import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { BIN, boundInstallation, env } from './installation.mjs';

const actor = JSON.stringify({ kind: 'agent', name: 'fixture', model: 'test', version: 'test' });

function run(args, extra = {}, refusal) {
  const result = spawnSync(join(BIN, 'helmo'), args, { env: env(extra), encoding: 'utf8', timeout: 35_000 });
  if (result.error) throw result.error;
  if (refusal) {
    assert.notEqual(result.status, 0, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, refusal);
    return;
  }
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('installed Work recovery includes committed WAL and preserves records, links and identity without using ambient paths', (t) => {
  const source = boundInstallation(t, 'recovery-fixture');
  const db = join(source.work, 'helmo.db');
  const actorEnv = { ...source.env, HELMO_ACTOR: actor };
  const ticket = (title) => run(['work', 'create', '--title', title, '--body', 'body', '--type', 'ops', '--workstream', 'test'], actorEnv).id;
  const first = ticket('recover me');
  const second = ticket('linked');
  run(['work', 'link', '--from', second, '--to', first, '--type', 'depends_on'], actorEnv);
  const writer = new Database(db);
  try {
    assert.equal(writer.pragma('journal_mode', { simple: true }), 'wal');
    const walOnly = ticket('present in WAL');
    assert.ok(statSync(db + '-wal').size > 0);

    const out = join(source.root, 'out');
    mkdirSync(out, { mode: 0o700 });
    const installation = ['--installation', source.label, '--output-root', out];
    const unrelated = join(source.root, 'never-open');
    const wrongEnv = { HELMO_HOME: unrelated, HELMO_REQUIRE_BINDING: '1', HELMO_BINDING: join(unrelated, 'missing.json') };
    const backup = run(['work', 'backup', '--source-db', db, ...installation, '--output-dir', join(out, 'backup')], wrongEnv);
    assert.equal(existsSync(unrelated), false);
    assert.equal(backup.tables.tickets, 3);
    assert.equal(backup.tables.deps, 1);
    assert.equal(statSync(backup.file).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(join(out, 'backup')), ['work-backup.db']);

    ticket('after backup');
    const home = join(out, 'destination');
    const argv = ['--backup', backup.file, ...installation];
    const recovered = run(['work', 'restore', ...argv, '--output-dir', home], wrongEnv);
    assert.equal(recovered.file, realpathSync(join(home, 'helmo.db')));
    assert.equal(recovered.sha256, backup.sha256);
    assert.deepEqual(readdirSync(home), ['helmo.db']);
    const bytes = readFileSync(recovered.file);
    run(['work', 'restore', ...argv, '--output-dir', home], wrongEnv, /EEXIST/);
    assert.deepEqual(readFileSync(recovered.file), bytes);

    run(['roadmap', 'restore', ...argv, '--output-dir', join(out, 'wrong-kind')], wrongEnv, /Roadmap application schema/);
    assert.equal(existsSync(join(out, 'wrong-kind', 'roadmap.db')), false);
    run(['work', 'restore', '--backup', backup.file, '--installation', 'other', '--output-root', out, '--output-dir', join(out, 'wrong-id')], wrongEnv, /installation identity/);
    assert.equal(existsSync(join(out, 'wrong-id', 'helmo.db')), false);

    writeFileSync(backup.file + '-wal', 'unexpected sidecar');
    run(['work', 'restore', ...argv, '--output-dir', join(out, 'sidecar')], wrongEnv, /standalone/);
    assert.equal(existsSync(join(out, 'sidecar')), false);

    const restoredEnv = { HELMO_HOME: home, HELMO_INSTALLATION: source.label };
    const get = (id) => run(['work', 'get', '--ticket', `${id}@${source.label}`], restoredEnv);
    assert.equal(get(first).title, 'recover me');
    assert.equal(get(walOnly).title, 'present in WAL');
    assert.match(JSON.stringify(get(second)), /depends_on/);
    assert.equal(run(['work', 'list'], restoredEnv).tickets.length, 3);
  } finally { writer.close(); }
});

test('an unbound Work image needs an explicit assertion of its absent identity', (t) => {
  const source = boundInstallation(t, 'recovery-unbound');
  const path = join(source.work, 'helmo.db');
  run(['work', 'create', '--title', 'legacy', '--body', 'body', '--type', 'ops', '--workstream', 'test'], { ...source.env, HELMO_ACTOR: actor });
  const db = new Database(path);
  db.exec("DELETE FROM meta WHERE key = 'installation_name'");
  db.close();
  const out = join(source.root, 'out');
  mkdirSync(out, { mode: 0o700 });
  const args = ['--source-db', path, '--output-root', out, '--output-dir', join(out, 'snapshot')];
  run(['work', 'backup', ...args, '--installation', source.label], {}, /identity does not match/);
  const backup = run(['work', 'backup', ...args, '--unbound']);
  assert.equal(backup.installation, null);
  const restored = run(['work', 'restore', '--backup', backup.file, '--output-root', out, '--output-dir', join(out, 'restore'), '--unbound']);
  assert.equal(restored.sha256, backup.sha256);
});
