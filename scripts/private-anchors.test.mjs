import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { check, report } from './private-anchors.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// Fixtures are built from fragments so this file never holds a hit itself.
// They are placeholder shapes that the rules must catch, never a real location.
const j = (...parts) => parts.join('');
const COMPANY_RUNTIME = j('~', '/projects/', 'good-plumb', '/example/');
const LIVE_HOST = j('https://example.', 'arthurcoulston', '.com/');

function scratch(files) {
  const dir = mkdtempSync(join(tmpdir(), 'helmo-anchors-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  return dir;
}

const rules = (result) => result.unexpected.map((h) => h.rule).sort();

test('the tracked tree carries no private anchor beyond the allowlist', () => {
  const result = check(ROOT);
  assert.equal(report(result), '', 'see scripts/private-anchors.mjs for the rules and allowlist');
});

test('a company runtime path written into a doc fails (H-2971 finding 1)', (t) => {
  const dir = scratch({ 'AGENTS.md': `Releases go under\n\`${COMPANY_RUNTIME}\`.\n` });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(rules(check(dir, [])), ['company-path', 'projects-path']);
});

test('a live operator host used as a test fixture fails (H-2971 finding 2)', (t) => {
  const dir = scratch({ 'packages/x/test/view.test.ts': `const url = '${LIVE_HOST}';\n` });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = check(dir, []);
  assert.deepEqual(rules(result), ['operator-host']);
  assert.match(report(result), /view\.test\.ts:1: operator-host/);
});

test('home directories, company homes and company hosts fail', (t) => {
  const dir = scratch({
    'a.md': j('/Users', '/someone/x\n', '.helmo', '-gp\n', 'app.', 'goodplumb', '.ai\n'),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(rules(check(dir, [])), ['company-home', 'company-host', 'home-path']);
});

test('untracked files, binary files and placeholder hosts are not read as hits', (t) => {
  const dir = scratch({ 'ok.md': 'https://work.example.com/work and gp-runtime-helmo-x\n' });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'untracked.md'), COMPANY_RUNTIME);
  writeFileSync(join(dir, 'bin.dat'), Buffer.concat([Buffer.from(LIVE_HOST), Buffer.from([0])]));
  execFileSync('git', ['add', 'bin.dat'], { cwd: dir });
  assert.equal(report(check(dir, [])), '');
});

test('an allowed file with one more hit than recorded fails, and a stale entry fails', (t) => {
  const dir = scratch({ 'doc.md': j('.rev', '-gp\n', '.rev', '-gp\n') });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const allow = (files) => [{ rule: 'company-home', reason: 'test', files }];
  assert.equal(report(check(dir, allow({ 'doc.md': 2 }))), '');
  assert.equal(check(dir, allow({ 'doc.md': 1 })).mismatched.length, 1);
  assert.equal(check(dir, allow({ 'doc.md': 2, 'gone.md': 1 })).stale.length, 1);
});

test('a tree whose tracked files cannot be listed fails closed', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'helmo-anchors-nogit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => check(dir, []));
});
