import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { scrubInPlace, signalGroup, testEnv } from './test-env.mjs';

const SELF = fileURLToPath(new URL('./test-env.mjs', import.meta.url));
const ROOT = dirname(dirname(SELF));

// How a vitest case declares its own budget, and how both forms get read.
//
// `test` is vitest's own alias for `it` and the keyword most of this repo's
// cases are written with, so reading only `it` left the floor open to the
// dominant form (H-3359). The same blindness, one form over: a budget is
// written either as an options bag beside the name, `it('x', { timeout: 1_000
// }, fn)`, or as a trailing positional, `it('x', fn, 1_000)` — and every
// declaration in this repo is the positional one, which no line regex can
// read. Its number sits on the line the case CLOSES on, where there is no
// leading keyword to anchor to, and `reportRedeployLanded(g, {…}, 4242)` ends
// a line identically (H-3914). So a file is read whole: each opening keyword
// is found, its own parens are walked to their match, and the call's arguments
// are split at top level. Telling a case's closing paren from any other call's
// is the job the leading-keyword anchor was standing in for.
const CASE = /(?:^|[\s;{}()])(?:it|test|describe)(?:\.\w+(?:\([^)]*\))?)*\(/g;

// Nothing here needs to understand the code, only to count its brackets, and a
// bracket inside a string, comment or regex is not one. Blanking those in
// place keeps every byte offset and line break, so a finding still carries the
// line it was written on.
const blankLiterals = (src) => {
  const out = src.split('');
  const blank = (from, to) => {
    for (let i = from; i < to && i < out.length; i++) if (out[i] !== '\n') out[i] = ' ';
  };
  const REGEX_MAY_START = /[([{,;:=!&|?+\-*%~^<>]\s*$|^\s*$|\breturn\s*$/;
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      const end = src.indexOf('\n', i);
      const stop = end === -1 ? src.length : end;
      blank(i, stop);
      i = stop;
    } else if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? src.length : end + 2;
      blank(i, stop);
      i = stop;
    } else if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      blank(i + 1, j);
      i = j + 1;
    } else if (c === '/' && REGEX_MAY_START.test(src.slice(Math.max(0, i - 40), i))) {
      let j = i + 1;
      let inClass = false;
      while (j < src.length && src[j] !== '\n' && !(src[j] === '/' && !inClass)) {
        if (src[j] === '\\') j++;
        else if (src[j] === '[') inClass = true;
        else if (src[j] === ']') inClass = false;
        j++;
      }
      if (src[j] === '/') { blank(i + 1, j); i = j + 1; } else { out[i] = ' '; i++; }
    } else i++;
  }
  return out.join('');
};

const CLOSES = { ')': '(', ']': '[', '}': '{' };

// The arguments of the call whose own paren is at `open`, each with the offset
// it starts at, split at top level — or null if those parens never close. A
// call this cannot read must not be reported as a case with no budget.
const callArguments = (code, open) => {
  const stack = [];
  const args = [];
  let start = open + 1;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === '(' || c === '[' || c === '{') stack.push(c);
    else if (CLOSES[c]) {
      if (stack.pop() !== CLOSES[c]) return null;
      if (stack.length === 0) {
        args.push({ text: code.slice(start, i), start });
        return args;
      }
    } else if (c === ',' && stack.length === 1) {
      args.push({ text: code.slice(start, i), start });
      start = i + 1;
    }
  }
  return null;
};

const OPTIONS_BAG = /^\s*\{\s*timeout:\s*(\S+)\s*\}\s*$/;
const POSITIONAL = /^\s*([A-Za-z_$0-9][\w$.]*)\s*$/;
const LITERAL_MS = /^[0-9_]+$/;

// Every budget the cases in `source` declare: `{ms, line}` for one this can
// value, and `{unreadable, line}` for one written as a name, which cannot be
// compared against the floor and so is reported rather than skipped. A call it
// cannot parse at all throws, because a scanner that quietly drops a file is
// reporting that file as clean.
const declaredBudgets = (source, where = 'source') => {
  const code = blankLiterals(source);
  const lineAt = (at) => code.slice(0, at).split('\n').length;
  const found = [];
  CASE.lastIndex = 0;
  for (let m = CASE.exec(code); m; m = CASE.exec(code)) {
    const open = m.index + m[0].length - 1;
    CASE.lastIndex = open + 1;
    const args = callArguments(code, open);
    if (!args) {
      throw new Error(`${where}:${lineAt(open)}: a case opens here whose call never closes, so the floor scanner cannot read its budget`);
    }
    const bag = args.length > 1 ? OPTIONS_BAG.exec(args[1].text) : null;
    const last = args[args.length - 1];
    const trailing = !bag && args.length > 2 ? POSITIONAL.exec(last.text) : null;
    const declared = bag ?? trailing;
    if (!declared) continue;
    const line = lineAt(bag ? args[1].start : last.start);
    if (LITERAL_MS.test(declared[1])) found.push({ ms: Number(declared[1].replaceAll('_', '')), line });
    else found.push({ unreadable: declared[1], line });
  }
  return found;
};
const LEAKED = {
  PATH: '/usr/bin:/bin',
  HOME: homedir(),
  INSTALLATION_RELEASE: join(homedir(), '.rev', 'release.json'),
  REV_HOME: join(homedir(), '.rev'),
  REV_LABEL: 'dev.rev',
  REV_LOOP: 'mason',
  REV_CLI: '/tmp/release/rev/dist/cli.js',
  HELMO_HOME: join(homedir(), '.helmo'),
  ROADMAP_HOME: join(homedir(), '.roadmap'),
  HELMO_A_KEY_ADDED_LATER: 'covered by the prefix',
};

test('clears inherited product state and redirects REV_HOME away from the live installation', () => {
  const env = testEnv(LEAKED, { home: '/tmp/helmo-test-home' });
  for (const key of [
    'INSTALLATION_RELEASE', 'REV_LABEL', 'REV_LOOP', 'REV_CLI',
    'HELMO_HOME', 'ROADMAP_HOME', 'HELMO_A_KEY_ADDED_LATER',
  ]) assert.equal(env[key], undefined, `${key} survived the scrub`);
  assert.equal(env.REV_HOME, '/tmp/helmo-test-home');
  assert.equal(env.PATH, LEAKED.PATH);
  assert.equal(env.HOME, LEAKED.HOME);
});

test('refuses to run without a scratch REV_HOME', () => {
  assert.throws(() => testEnv(LEAKED), /live ~\/\.rev installation/);
});

test('the command wrapper scrubs its child and preserves a red exit', () => {
  const read = 'console.log(JSON.stringify({home: process.env.REV_HOME, release: process.env.INSTALLATION_RELEASE ?? null, label: process.env.REV_LABEL ?? null}))';
  const out = execFileSync(process.execPath, [SELF, '--', process.execPath, '-e', read], {
    encoding: 'utf8', env: { ...process.env, ...LEAKED }, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const seen = JSON.parse(out);
  assert.equal(seen.release, null);
  assert.equal(seen.label, null);
  assert.ok(seen.home && seen.home !== join(homedir(), '.rev'));

  const probe = `const { spawnSync } = require('node:child_process');
    const result = spawnSync(process.execPath, [${JSON.stringify(SELF)}, '--', process.execPath, '-e', 'process.exit(7)'], { stdio: 'ignore' });
    process.stdout.write(String(result.status));`;
  assert.equal(execFileSync(process.execPath, ['-e', probe], { encoding: 'utf8' }), '7');
});

test('the command wrapper keeps the run\'s temporary files and removes them, red or green (H-2505)', () => {
  const make = `const { mkdtempSync } = require('node:fs'); const { tmpdir } = require('node:os'); const { join } = require('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'fixture-'));
    console.log(JSON.stringify({ dir, home: process.env.REV_HOME, tmp: [process.env.TMPDIR, process.env.TMP, process.env.TEMP] }));
    process.exit(Number(process.argv[1]));`;
  // The caller's TMPDIR is as deep as `adopt-runtime prepare` makes it, where
  // nesting the run under it put tsx's socket past the Unix path cap.
  const deep = mkdtempSync(join(tmpdir(), 'gp-runtime-helmo-'));
  const callerTmp = join(deep, 'tmp', 'x'.repeat(Math.max(1, 90 - deep.length)));
  mkdirSync(callerTmp, { recursive: true });
  try {
    for (const code of ['0', '7']) {
      const r = spawnSync(process.execPath, [SELF, '--', process.execPath, '-e', make, code], {
        encoding: 'utf8', env: { ...process.env, TMPDIR: callerTmp },
      });
      assert.equal(r.status, Number(code));
      const seen = JSON.parse(r.stdout);
      const [tmp] = seen.tmp;
      assert.deepEqual(seen.tmp, Array(3).fill(tmp));
      assert.ok(seen.dir.startsWith(`${tmp}/`), `${seen.dir} was made outside the run's ${tmp}`);
      // tsx listens on $TMPDIR/tsx-<uid>/<pid>.pipe; macOS caps the path at 104.
      const socket = join(tmp, 'tsx-4294967294', '4194304.pipe');
      assert.ok(Buffer.byteLength(socket) < 104, `${socket} is past the socket path cap`);
      assert.equal(existsSync(seen.dir), false, `${seen.dir} outlived the run`);
      assert.equal(existsSync(tmp), false, `${tmp} outlived the run`);
      assert.equal(existsSync(seen.home), false, `${seen.home} outlived the run`);
    }
  } finally {
    rmSync(deep, { recursive: true, force: true });
  }
});

// macOS answers kill(-pgid) with EPERM while a group's last members are
// exiting. Under load the wrapper met it mid-poll and died with an uncaught
// exit 1 in place of the run's own status (GP H-3008).
test('a group whose last members are exiting reads as empty, not as an error', () => {
  const thrower = (code) => () => { throw Object.assign(new Error(code), { code }); };
  assert.equal(signalGroup(1234, 0, thrower('EPERM')), false);
  assert.equal(signalGroup(1234, 'SIGTERM', thrower('ESRCH')), false);
  assert.throws(() => signalGroup(1234, 0, thrower('EINVAL')), { code: 'EINVAL' });
  const seen = [];
  assert.equal(signalGroup(1234, 'SIGTERM', (pid, sig) => seen.push([pid, sig])), true);
  assert.deepEqual(seen, [[-1234, 'SIGTERM']]);
});

test('a process the run leaves behind is ended before its home is removed (H-2505)', () => {
  // A timed-out case's loop outlives vitest and keeps writing fixtures. The
  // stand-in here is a grandchild that, like the loop, re-creates its state
  // directory and writes into it every 20ms, left running by a command that
  // exits red.
  const orphan = `const { mkdirSync, writeFileSync } = require('node:fs'); const { join } = require('node:path');
    const dir = join(process.env.TMPDIR, 'state');
    setInterval(() => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'events.log'), 'x'); }, 20);`;
  const leave = `const { spawn } = require('node:child_process');
    const c = spawn(process.execPath, ['-e', ${JSON.stringify(orphan)}], { stdio: 'ignore' });
    console.log(JSON.stringify({ pid: c.pid, home: process.env.REV_HOME, tmp: process.env.TMPDIR }));
    setTimeout(() => process.exit(3), 200);`;
  const r = spawnSync(process.execPath, [SELF, '--', process.execPath, '-e', leave], { encoding: 'utf8' });
  assert.equal(r.status, 3, 'the red exit survives the cleanup');
  const seen = JSON.parse(r.stdout);
  try {
    assert.throws(() => process.kill(seen.pid, 0), { code: 'ESRCH' }, `orphan ${seen.pid} outlived the run`);
    execFileSync('sleep', ['0.1']);
    assert.equal(existsSync(seen.tmp), false, `${seen.tmp} outlived the run`);
    assert.equal(existsSync(seen.home), false, `${seen.home} outlived the run`);
  } finally {
    try { process.kill(seen.pid, 'SIGKILL'); } catch {}
    rmSync(seen.tmp, { recursive: true, force: true });
    rmSync(seen.home, { recursive: true, force: true });
  }
});

test('the same scrub applies in place, so a suite is isolated by where it runs', () => {
  const env = { ...LEAKED };
  const home = scrubInPlace(env);
  try {
    for (const key of ['INSTALLATION_RELEASE', 'REV_LABEL', 'REV_LOOP', 'REV_CLI', 'HELMO_HOME']) {
      assert.equal(env[key], undefined, `${key} survived the scrub`);
    }
    assert.equal(env.REV_HOME, home);
    assert.notEqual(home, join(homedir(), '.rev'));
    assert.equal(env.PATH, LEAKED.PATH);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('every workspace whose suite runs vitest loads the one shared config', async () => {
  const shared = (await import('./vitest.shared.mjs')).default;
  const setup = shared.test.setupFiles[0];
  assert.ok(existsSync(setup), `the shared config names ${setup}, which does not exist`);

  const script = (dir) => JSON.parse(readFileSync(join(ROOT, dir, 'package.json'), 'utf8')).scripts?.test ?? '';
  const workspaces = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).workspaces
    .filter((dir) => /\bvitest\b/.test(script(dir)));
  assert.ok(workspaces.length >= 4, `expected the vitest workspaces, found ${workspaces.join(', ') || 'none'}`);

  // The root too: `npx vitest run <file>` from the root is its own door.
  for (const dir of ['.', ...workspaces]) {
    const config = join(ROOT, dir, 'vitest.config.mjs');
    assert.ok(existsSync(config), `${dir} runs vitest with no vitest.config.mjs, so its suite inherits the live installation`);
    assert.equal((await import(pathToFileURL(config))).default, shared, `${dir}'s config is not the shared one`);
  }
});

test('the per-test budget is chosen here, and no case declares less room than it', async () => {
  const shared = (await import('./vitest.shared.mjs')).default;
  const floor = shared.test.testTimeout;
  assert.ok(floor >= 15_000, `the shared testTimeout is ${floor ?? 'unset'}; dropping to vitest's 5000ms default reds the CLI-spawning cases on a loaded box (H-3354)`);

  // Only cases, deliberately. `beforeAll(…, 600_000)` in api-floor.test.ts is
  // a budget too, but a hook's is governed by `hookTimeout`, which this config
  // does not set — so there is no shared hook floor for one to read as extra
  // room while granting less. The day one is set, the scan has to cover hooks,
  // and this is the line that says so.
  assert.equal(shared.test.hookTimeout, undefined, 'the shared config now declares a hookTimeout, so extend this scan to beforeAll/afterAll/beforeEach/afterEach');

  // A per-case budget is written to buy MORE room than the default. Raising
  // the floor past one turns it into a tightening nobody intended.
  let scanned = 0;
  let read = 0;
  for (const pkg of readdirSync(join(ROOT, 'packages'))) {
    const dir = join(ROOT, 'packages', pkg, 'test');
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.test.ts'))) {
      scanned++;
      const where = `packages/${pkg}/test/${file}`;
      for (const { ms, line, unreadable } of declaredBudgets(readFileSync(join(dir, file), 'utf8'), where)) {
        read++;
        assert.equal(unreadable, undefined, `${where}:${line} declares its budget as \`${unreadable}\` rather than a number, so nothing can hold it to the ${floor}ms floor — write the literal`);
        assert.ok(ms >= floor, `${where}:${line} declares ${ms}ms, below the shared ${floor}ms floor, so it reads as extra room while granting less`);
      }
    }
  }
  assert.ok(scanned >= 20, `found only ${scanned} test files to scan, so this check is reading the wrong tree`);
  // A scan that reads fewer declarations than are there looks exactly like a
  // clean one, which is how the bag-only matcher passed over all 15 of the
  // positional declarations while reading the other 28 (H-3914). The self-test
  // below proves the matcher against hand-written lines, which can only cover
  // the forms whoever wrote them thought of; this proves it against the
  // corpus, so losing a whole form again reds here.
  assert.ok(read >= 40, `read only ${read} declared budgets across ${scanned} files, and there were 43 — the matcher has stopped seeing a form this repo writes, which is how it last passed over 15 cases it could not read`);
});

test('the floor scanner reads every form a case declares a budget in', () => {
  // The hole this closes was invisible because nothing read the matcher back:
  // the scan stayed green over a sub-floor case it simply could not see. It
  // did so twice — once for `test` (H-3359), and once for the trailing
  // positional (H-3914), which 15 of this repo's 43 declarations use and which
  // the list below asserted nowhere while its name claimed every form.
  const only = (source) => {
    const found = declaredBudgets(source);
    assert.equal(found.length, 1, `expected one budget, read ${JSON.stringify(found)} in: ${source}`);
    return found[0];
  };

  for (const source of [
    "  it('x', { timeout: 1_000 }, async () => {\n  });",
    "  test('x', { timeout: 1_000 }, async () => {\n  });",
    "describe('x', { timeout: 1_000 }, () => {\n});",
    "  test.each(CASES)('x', { timeout: 1_000 }, () => {\n  });",
    "  it.skipIf(false)('x', { timeout: 1_000 }, () => {\n  });",
    "  test('x', {timeout:1_000}, () => {\n  });",
    "  it('x', async () => {\n    await go();\n  }, 1_000);",
    "  test('x', () => {\n  }, 1000);",
    "describe('x', () => {\n  const n = f(a, 9);\n}, 1_000);",
    "  test.each(CASES)('x', () => {\n  }, 1_000);",
    "  it.skipIf(false)('x', () => {\n  }, 1_000);",
  ]) assert.equal(only(source).ms, 1000, `the scanner cannot see: ${source.split('\n')[0].trim()}`);

  // A trailing number is not a timeout just because it trails. None of these
  // is a case's budget, and a scan that reads the file whole rather than a
  // line at a time is what tells them apart.
  for (const source of [
    '      timeout: 30_000,',
    "    expect(connect.mock.calls).toEqual([[endpoint, { timeout: 10000 }]]);",
    "  reportRedeployLanded(g, { ...request, ticket: id }, 4242);",
    "  it('x', () => {\n    reportRedeployLanded(g, { ...request, ticket: id }, 4242);\n    expect(renderContextAt({ ...a }, 0)).toContain('x');\n  });",
    "  it('x', () => {\n    const child = spawn(node, ['-e', 'setTimeout(() => {}, 60000)']);\n  });",
    "  beforeAll(async () => {\n    await seed();\n  }, 600_000);",
  ]) assert.deepEqual(declaredBudgets(source), [], `the scanner wrongly budgets: ${source.split('\n')[0].trim()}`);

  // Where it is written, so a finding names the line someone has to edit.
  assert.deepEqual(declaredBudgets("it('x', () => {\n}, 1_000);"), [{ ms: 1000, line: 2 }]);
  assert.deepEqual(declaredBudgets("it('x', { timeout: 1_000 }, () => {\n});"), [{ ms: 1000, line: 1 }]);

  // A budget it cannot value is reported, never dropped.
  assert.deepEqual(declaredBudgets("it('x', () => {\n}, SHORT);"), [{ unreadable: 'SHORT', line: 2 }]);

  // And a case it cannot parse is reported too, rather than read as clean.
  assert.throws(() => declaredBudgets("it('x', () => {\n", 'f.ts'), /f\.ts:1: a case opens here whose call never closes/);
});
