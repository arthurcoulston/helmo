import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { certifiedDist, OPT_OUT } from './certified-dist.mjs';

// A package with a dist/cli.js, a stamp, and a git that answers as told.
function fixture(stamp) {
  const root = mkdtempSync(join(tmpdir(), 'certified-dist-'));
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'dist', 'cli.js'), '');
  if (stamp) writeFileSync(join(root, 'dist', 'BUILD.json'), JSON.stringify(stamp));
  return root;
}
const gitSays = ({ head = 'abc', status = '' } = {}) => (_cwd, args) => {
  if (args[0] === 'rev-parse') return head;
  if (args[0] === 'status') return status;
  throw new Error(`unexpected git ${args.join(' ')}`);
};

test('a clean stamp of the checked-out commit on a clean tree stands for the source', (t) => {
  const root = fixture({ commit: 'abc', dirty: false });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(certifiedDist(root, 'cli.js', { env: {}, run: gitSays() }), join(root, 'dist', 'cli.js'));
});

test('anything short of that runs the source', async (t) => {
  const cases = [
    ['no stamp', undefined, gitSays()],
    ['a stamp taken on a dirty tree', { commit: 'abc', dirty: true }, gitSays()],
    ['a stamp with no dirty field', { commit: 'abc' }, gitSays()],
    ['a stamp of another commit', { commit: 'old', dirty: false }, gitSays()],
    ['an edit since the build', { commit: 'abc', dirty: false }, gitSays({ status: ' M src/cli.ts' })],
    ['a new untracked file', { commit: 'abc', dirty: false }, gitSays({ status: '?? src/new.ts' })],
    ['git failing', { commit: 'abc', dirty: false }, () => { throw new Error('not a repository'); }],
  ];
  for (const [name, stamp, run] of cases) {
    await t.test(name, () => {
      const root = fixture(stamp);
      try { assert.equal(certifiedDist(root, 'cli.js', { env: {}, run }), null); }
      finally { rmSync(root, { recursive: true, force: true }); }
    });
  }
});

test('a missing entry runs the source even under a good stamp', (t) => {
  const root = fixture({ commit: 'abc', dirty: false });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(certifiedDist(root, 'server.js', { env: {}, run: gitSays() }), null);
});

test(`${OPT_OUT}=1 keeps a certified build out`, (t) => {
  const root = fixture({ commit: 'abc', dirty: false });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(certifiedDist(root, 'cli.js', { env: { [OPT_OUT]: '1' }, run: gitSays() }), null);
});
