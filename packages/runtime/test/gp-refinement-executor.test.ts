import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { eventDetail, IDLE_INTERVAL_MS, parseLine, refinementPreparationPass } from '../src/gp-refinement-executor.js';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

// The stub executor prints whatever line the test leaves in OUTPUT, or crashes,
// and notes the files it found, so the pass's worktree hygiene is visible.
const STUB = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
const out = process.env.STUB_OUTPUT
appendFileSync(process.env.STUB_CALLS, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), leftover: existsSync('leftover.txt') }) + '\\n')
writeFileSync('leftover.txt', 'a crashed run left this')
const line = readFileSync(out, 'utf8')
if (line === 'CRASH') { console.error('The refinement preparation pass crashed; the next pass retries.'); process.exit(1) }
process.stdout.write(line)
`;

function repos() {
  const root = mkdtempSync(join(tmpdir(), 'rev-preparation-test-'));
  const origin = join(root, 'origin.git');
  const checkout = join(root, 'checkout');
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '--quiet', checkout]);
  git(checkout, 'remote', 'add', 'origin', origin);
  git(checkout, 'config', 'user.name', 'Test');
  git(checkout, 'config', 'user.email', 'test@example.invalid');
  git(checkout, 'checkout', '--quiet', '-b', 'main');
  mkdirSync(join(checkout, 'adapter', 'scripts'), { recursive: true });
  writeFileSync(join(checkout, 'adapter', 'scripts', 'run.mjs'), STUB);
  writeFileSync(join(checkout, 'adapter', 'package.json'), JSON.stringify({ name: 'stub', version: '1.0.0', private: true }));
  writeFileSync(join(checkout, 'adapter', 'package-lock.json'), JSON.stringify({
    name: 'stub', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'stub', version: '1.0.0' } } }));
  writeFileSync(join(checkout, 'README.md'), 'base\n');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '--quiet', '-m', 'base');
  git(checkout, 'push', '--quiet', 'origin', 'main');
  // Someone else's branch and an uncommitted edit, which the pass must never touch.
  git(checkout, 'checkout', '--quiet', '-b', 'someone-elses-work');
  writeFileSync(join(checkout, 'README.md'), 'uncommitted edit\n');
  const output = join(root, 'output');
  const calls = join(root, 'calls.jsonl');
  process.env.STUB_OUTPUT = output;
  process.env.STUB_CALLS = calls;
  let clock = Date.parse('2026-10-18T12:00:00Z');
  return {
    root, origin, checkout, output,
    calls: () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { argv: string[]; cwd: string; leftover: boolean }) : [],
    say: (line: string) => writeFileSync(output, line),
    tick: (ms: number) => { clock += ms; },
    options: {
      origin: 'https://example.test', checkout, script: 'adapter/scripts/run.mjs', dependencyDir: 'adapter', worktree: join(root, 'state', 'worktree'),
      stateFile: join(root, 'state', 'refinement-preparation.json'), lastRunFile: join(root, 'state', 'last.json'),
      now: () => clock,
    },
  };
}

const BOUND = JSON.stringify({ result: 'bound', identity: 'job-1', meetingId: 'booking:2026-10-18T09:44:44.438Z', orgSlug: 'test-org', projectSlug: 'intake' }) + '\n';

describe('refinement preparation pass (H-2129)', () => {
  it('runs the product executor once in its own worktree at origin/main and reports its identifiers', async () => {
    const r = repos();
    r.say(BOUND);
    const outcome = await refinementPreparationPass(r.options);
    expect(outcome.result).toBe('bound');
    const [call] = r.calls();
    expect(call!.argv).toEqual(['--origin', 'https://example.test']);
    expect(git(r.options.worktree, 'rev-parse', 'HEAD')).toBe(git(r.origin, 'rev-parse', 'main'));
    // The shared checkout keeps its branch and its uncommitted edit.
    expect(git(r.checkout, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('someone-elses-work');
    expect(readFileSync(join(r.checkout, 'README.md'), 'utf8')).toBe('uncommitted edit\n');
    const last = JSON.parse(readFileSync(r.options.lastRunFile, 'utf8')) as { result: string; detail: string };
    expect(last.result).toBe('bound');
    expect(last.detail).toBe('identity=job-1 orgSlug=test-org projectSlug=intake meetingId=booking:2026-10-18T09:44:44.438Z');
  }, 120_000);

  it('follows main, discards a previous run\'s files, and installs again only when the lockfile changes', async () => {
    const r = repos();
    r.say(BOUND);
    await refinementPreparationPass(r.options);
    const installed = (JSON.parse(readFileSync(r.options.stateFile, 'utf8')) as { lockSha256: string }).lockSha256;
    // main moves under the worktree, with a new lockfile.
    git(r.checkout, 'checkout', '--quiet', '--force', 'main');
    writeFileSync(join(r.checkout, 'adapter', 'package-lock.json'), JSON.stringify({
      name: 'stub', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'stub', version: '1.0.0', license: 'UNLICENSED' } } }));
    git(r.checkout, 'commit', '--quiet', '-am', 'move main');
    git(r.checkout, 'push', '--quiet', 'origin', 'main');
    await refinementPreparationPass(r.options);
    const calls = r.calls();
    expect(calls[1]!.leftover).toBe(false);
    expect(git(r.options.worktree, 'rev-parse', 'HEAD')).toBe(git(r.origin, 'rev-parse', 'main'));
    expect((JSON.parse(readFileSync(r.options.stateFile, 'utf8')) as { lockSha256: string }).lockSha256).not.toBe(installed);
  }, 120_000);

  it('waits after an idle claim and goes again at once after work', async () => {
    const r = repos();
    r.say('{"result":"idle"}\n');
    expect((await refinementPreparationPass(r.options)).result).toBe('idle');
    r.tick(IDLE_INTERVAL_MS - 1);
    expect((await refinementPreparationPass(r.options)).result).toBe('skipped');
    expect(r.calls()).toHaveLength(1);
    r.tick(1);
    r.say(BOUND);
    expect((await refinementPreparationPass(r.options)).result).toBe('bound');
    r.say('{"result":"idle"}\n');
    expect((await refinementPreparationPass(r.options)).result).toBe('idle');
    expect(r.calls()).toHaveLength(3);
  }, 120_000);

  it('rejects a crash with the script\'s closed sentence, records it, and retries later', async () => {
    const r = repos();
    r.say('CRASH');
    await expect(refinementPreparationPass(r.options)).rejects.toThrow(/exited 1: The refinement preparation pass crashed/);
    expect(JSON.parse(readFileSync(r.options.lastRunFile, 'utf8')).error).toMatch(/exited 1/);
    r.tick(IDLE_INTERVAL_MS);
    r.say(BOUND);
    expect((await refinementPreparationPass(r.options)).result).toBe('bound');
  }, 120_000);

  it('runs one script at a time', async () => {
    const r = repos();
    r.say(BOUND);
    const first = refinementPreparationPass(r.options);
    expect((await refinementPreparationPass(r.options)).result).toBe('skipped');
    expect((await first).result).toBe('bound');
    expect(r.calls()).toHaveLength(1);
  }, 120_000);

  it('reads only the one known line, and logs identifiers only', () => {
    expect(parseLine('{"result":"bound"}\n')).toEqual({ result: 'bound' });
    expect(parseLine('{"result":"bound"}\n{"result":"bound"}\n')).toBeNull();
    expect(parseLine('{"result":"published"}')).toBeNull();
    expect(parseLine('the directive says')).toBeNull();
    expect(eventDetail({ result: 'failed', identity: 'job-1', diagnostic: 'Provider publication was refused.', orgSlug: 'has spaces' })).toBe('identity=job-1');
  });
});
