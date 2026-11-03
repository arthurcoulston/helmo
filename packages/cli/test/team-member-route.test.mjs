// The member route serves the same halves as the list route (H-3933).
//
// Team's surface grew one half per increment — the required-context contract,
// then its receipt, then the execution policy — and each one is added to a
// projection the list route builds and to the member route's own literal,
// separately. `execution_policy` reached /api/v1/team and the Team page and
// was left off /api/v1/team/members/<seat>, where it was found live rather
// than by any test, because nothing here compared the two routes.
//
// So this asks the question a per-field test cannot: does the member route
// carry every half the list row carries? A future half left off one of them
// fails this without anyone remembering to write a case for it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BIN, env, fixture } from './installation.mjs';

/** The halves both routes are expected to answer with. Named rather than
 *  derived, because the point is to state the contract a reader can check
 *  against the source — a list read out of the source would agree with a
 *  source that dropped one. */
const HALVES = ['required_context', 'required_context_evidence', 'execution_policy'];

function installation(t) {
  const runtime = fixture(t);
  const tree = fixture(t);
  writeFileSync(join(tree, '.git'), 'a repository boundary');
  mkdirSync(join(runtime, 'constitutions'), { recursive: true });
  writeFileSync(join(runtime, 'constitutions', 'alpha.md'), '---\ncap_tokens: 500\n---\nthe seat itself');
  writeFileSync(join(runtime, 'roster.toml'), `[global]
helmo_cli = "x"
helmo_mcp_server = "y"
[loops.alpha]
workstream = "estate-ui"
cwd = "${tree}"
runtime = "claude"
model = "claude-opus-5"
constitution = "constitutions/alpha.md"
`);
  return { HELMO_HOME: fixture(t), ROADMAP_HOME: fixture(t), REV_HOME: runtime };
}

async function startApp(t, homes) {
  const child = spawn(join(BIN, 'helmo'), ['serve'], { env: env({ ...homes, HELMO_APP_PORT: '0' }) });
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the app never started: ${output}`)), 15_000);
    const read = (chunk) => {
      output += chunk;
      const match = output.match(/Helmo app: (http:\/\/\S+)/);
      if (!match) return;
      clearTimeout(timer);
      resolve(match[1]);
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`the app exited ${code}: ${output}`)));
  });
}

const json = async (origin, path) => {
  const res = await fetch(`${origin}${path}`, { signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json' } });
  assert.equal(res.status, 200, `${path} answered ${res.status}`);
  return (await res.json()).data;
};

test('the member route answers with every half the list route does', async (t) => {
  const origin = await startApp(t, installation(t));
  const row = (await json(origin, '/api/v1/team')).loops.find((m) => m.id === 'alpha');
  const member = await json(origin, '/api/v1/team/members/alpha');
  assert.ok(row, 'the list route served no alpha row');
  for (const half of HALVES) {
    assert.ok(row[half], `/api/v1/team is missing ${half} — this test is about the member route, so fix the list route first`);
    assert.ok(member[half], `/api/v1/team/members/alpha is missing ${half}`);
  }
});

test('the two routes resolve one authorship policy, not two', async (t) => {
  const origin = await startApp(t, installation(t));
  const row = (await json(origin, '/api/v1/team')).loops.find((m) => m.id === 'alpha');
  const member = await json(origin, '/api/v1/team/members/alpha');
  // Equality rather than a stated identity: what git answers on the machine
  // running this is not the subject, and a test that named an identity would
  // be about the runner's `.gitconfig` instead of about the two routes.
  assert.deepEqual(member.execution_policy, row.execution_policy);
  assert.equal(member.execution_policy.authorship.cwd, row.execution_policy.authorship.cwd);
});
