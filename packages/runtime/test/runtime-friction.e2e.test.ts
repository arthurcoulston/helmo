import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { certifiedDist } from '../../../scripts/certified-dist.mjs';
import { HELMO_CLI, HELMO_SERVER } from './helmo.js';

it('records refused and failed tools, a stalled launch, and only a redundant review locally', { timeout: 60000 }, () => {
  const home = mkdtempSync(join(tmpdir(), 'rev-friction-'));
  const db = join(home, 'work.db');
  const networkAttempt = join(home, 'network-attempt');
  const denyNetwork = join(home, 'no-network.cjs');
  writeFileSync(denyNetwork, `
const deny = () => {
  require('node:fs').writeFileSync(${JSON.stringify(networkAttempt)}, new Error('network attempted').stack);
  throw new Error('network is disabled in the friction rehearsal');
};
const socket = require('node:net').Socket.prototype;
const connect = socket.connect;
socket.connect = function (...args) {
  // The source fallback's tsx loader uses a Unix pipe, not an IP socket.
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof first === 'string' && first.startsWith('/') || typeof first?.path === 'string') return connect.apply(this, args);
  return deny();
};
require('node:dgram').createSocket = deny;
globalThis.fetch = deny;
`);
  const env = { ...process.env, REV_HOME: home, HELMO_DB: db, PATH: `${home}/bin:${process.env.PATH}`,
    CODEX_HOME: join(home, 'codex'), NODE_OPTIONS: `--require="${denyNetwork}"` };
  const actor = (name: string, generation?: string) =>
    JSON.stringify({ name, kind: 'agent', model: 'fixture', version: 'test', ...(generation ? { generation, session: 'rev:review' } : {}) });
  const work = (args: string[], who = actor('author')) =>
    JSON.parse(execFileSync(process.execPath, [HELMO_CLI, ...args], { env: { ...env, HELMO_ACTOR: who }, encoding: 'utf8', timeout: 10000 }));
  const seed = (seat: string) => work(['create', '--title', `Exercise ${seat}`, '--body', 'Synthetic work',
    '--workstream', seat, '--type', 'build', '--assignee', seat]).id as string;

  mkdirSync(join(home, 'bin'));
  writeFileSync(join(home, 'PROFILE.md'), '# Test seat\n');
  const seats = ['routine', 'refused', 'stalled'];
  for (const seat of seats) {
    mkdirSync(join(home, seat));
    mkdirSync(join(home, `${seat}-peer`));
  }
  writeFileSync(join(home, 'roster.toml'), `[global]
helmo_cli = "${HELMO_CLI}"
helmo_mcp_server = "${HELMO_SERVER}"
helmo_db = "${db}"
session_inactivity_seconds = 2
usage_poll_seconds = 0
${seats.map((seat) => `[loops.${seat}]
seat = "${seat}"
workstream = "${seat}"
cwd = "${home}/${seat}"
constitution = "PROFILE.md"
runtime = "${seat === 'refused' ? 'claude' : 'codex'}"
model = "${seat === 'refused' ? 'claude-sonnet-5' : 'gpt-6-astra'}"
[loops.${seat}-peer]
seat = "${seat}"
workstream = "${seat}"
lane = "other"
cwd = "${home}/${seat}-peer"
runtime = "mock"
mock_cmd = "false"`).join('\n')}
`);
  // Real Runtime supervises these local wire producers and terminates the
  // silent child itself. Neither fixture loads provider credentials or a URL.
  writeFileSync(join(home, 'bin', 'codex'), `#!/usr/bin/env node
const write = (item) => console.log(JSON.stringify({type: 'item.completed', item}));
write({type:'command_execution',status:'failed',exit_code:1,command:'synthetic normal negative probe'});
write({type:'mcp_tool_call',status:'completed',result:{content:[{text:'everything is fine'}]}});
if (process.env.REV_LOOP === 'stalled') {
  write({type:'mcp_tool_call',status:'failed',error:{message:'synthetic-private-tool-output'},arguments:{fixture:'synthetic-private-argument'}});
  setInterval(() => {}, 1000);
} else {
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));
}
`, { mode: 0o700 });
  writeFileSync(join(home, 'bin', 'claude'), `#!/usr/bin/env node
console.log(JSON.stringify({type:'result',is_error:false,result:'fixture completed',
  permission_denials:[{tool_name:'FixtureTool',tool_use_id:'denied-1',tool_input:{fixture:'synthetic-private-denial'}}]}));
`, { mode: 0o700 });
  const runtime = join(import.meta.dirname, '..');
  const installed = certifiedDist(runtime, 'cli.js');
  const entry = installed ? [installed] : ['--import', 'tsx', join(runtime, 'src', 'cli.ts')];
  const run = (seat: string) => execFileSync(process.execPath, [...entry, 'run', seat, '--count', '1'], {
    env, cwd: runtime, encoding: 'utf8', timeout: 25000,
  });
  const inbox = () => work(['friction', '--all']).groups as { subject: string; group_key: string; reports: number }[];
  seed('routine');
  expect(run('routine')).toContain('class=ok');
  expect(inbox()).toEqual([]);

  const denied = seed('refused'), stalled = seed('stalled');
  expect(run('refused')).toContain('class=ok');
  expect(run('stalled')).toContain('No model or tool event for 2s');
  expect(work(['get', '--ticket', stalled]).status).toBe('open');
  const details = (subject: string) => {
    const group = inbox().find((group) => group.subject === subject);
    expect(group?.reports, subject).toBe(1);
    return work(['friction', '--group', group!.group_key]).reports[0];
  };
  for (const [cause, seat, id] of [
    ['call_refused', 'refused', denied], ['tool_failed', 'stalled', stalled], ['session_stalled', 'stalled', stalled],
  ]) {
    const report = details(`runtime:${cause}`);
    expect(report).toMatchObject({
      reporter: { name: seat }, launch: { state: 'known', source: 'runtime_journal' },
      launch_ticket: { state: 'known', value: id, source: 'launch_claim' },
    });
    expect(JSON.stringify(report)).not.toContain('synthetic-private');
  }

  const ticket = seed('review');
  const ref = `example@${'a'.repeat(40)}`;
  const complete = () => work(['product-complete', '--ticket', ticket, '--artifacts',
    JSON.stringify([{ ref, author: 'author' }]), '--note', 'Fixture completion']);
  const vote = (generation: string, note = 'Synthetic private review findings', reviewer = 'reviewer') =>
    work(['acceptance-verdict', '--ticket', ticket, '--refs', JSON.stringify([ref]), '--verdict', 'pass', '--note', note], actor(reviewer, generation));
  complete();
  vote('first');
  vote('first'); // same-launch call retry
  vote('second', 'Independent review evidence', 'another-reviewer');
  expect(inbox()).toHaveLength(3);
  vote('third');
  const retry = details('review:unchanged-verdict');
  expect(retry).toMatchObject({ reporter: { name: 'reviewer' }, launch: { value: 'third' }, ticket: { value: ticket } });
  expect(retry.evidence).toHaveLength(2);
  expect(JSON.stringify(retry)).not.toContain('Synthetic private review findings');
  const { events } = work(['get', '--ticket', ticket, '--history']);
  expect(events).toContainEqual(expect.objectContaining({
    event_type: 'acceptance_verdict',
    payload: expect.objectContaining({ retry_cause: 'unchanged_verdict_on_same_completion', prior_verdict_seq: expect.any(Number) }),
  }));
  vote('fourth', 'New substantive observation');
  complete();
  vote('fifth', 'New substantive observation');
  expect(inbox()).toHaveLength(4);
  expect(details('review:unchanged-verdict').id).toBe(retry.id);
  expect(existsSync(networkAttempt) ? readFileSync(networkAttempt, 'utf8') : null).toBeNull();
  console.log(`Friction rehearsal (${installed ? 'certified Runtime and Work' : 'source'}): four local outcomes, clean normal and renewed reviews, no payloads`);
});
