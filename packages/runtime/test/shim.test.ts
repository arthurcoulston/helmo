import { describe, it, expect } from 'vitest';
import { codexArgs, codexFailureLine, codexMcpArg, notionalCost, parseCodexEvents, runSession, sessionEnv, sessionEnvOverrides, sessionSpec, spawnSession, systemPrompt, tomlString } from '../src/shim.js';
import type { GlobalConfig, LoopConfig } from '../src/types.js';
import { parse } from 'smol-toml';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Real event lines captured from codex exec --json (codex-cli 0.150.1,
// 2026-08-27). The stream is undocumented; this fixture is the contract.
const EVENTS = [
  '{"type":"thread.started","thread_id":"01a046bb-c063-77c3-b739-65580be909e1"}',
  '{"type":"turn.started"}',
  '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"working on it"}}',
  '{"type":"item.completed","item":{"id":"item_1","type":"mcp_tool_call","server":"helmo","tool":"helmo_list_tickets","status":"completed"}}',
  '{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"H-1 done"}}',
  '{"type":"turn.completed","usage":{"input_tokens":11949,"cached_input_tokens":9984,"cache_write_input_tokens":0,"output_tokens":6,"reasoning_output_tokens":3}}',
].join('\n');

describe('parseCodexEvents (H-479)', () => {
  it('reads the thread id, the last agent message, and the usage', () => {
    const run = parseCodexEvents(EVENTS);
    expect(run.threadId).toBe('01a046bb-c063-77c3-b739-65580be909e1');
    expect(run.tail).toBe('H-1 done');
    expect(run.turnCompleted).toBe(true);
    expect(run.failure).toBeUndefined();
    // reasoning tokens are output tokens: they were generated and billed
    expect(run.usage).toEqual({ input: 11949, cached: 9984, output: 9 });
  });

  it('a stream with no turn.completed is not a clean run, whatever the exit code said', () => {
    const run = parseCodexEvents(EVENTS.split('\n').slice(0, 3).join('\n'));
    expect(run.turnCompleted).toBe(false);
  });

  it('keeps the failure message whole (the H-402 rule: never reduce a limit to a number)', () => {
    const run = parseCodexEvents(
      EVENTS + '\n{"type":"turn.failed","error":{"message":"Rate limit exceeded: weekly cap, resets 2026-09-03T09:38:26Z"}}',
    );
    expect(run.failure).toContain('resets 2026-09-03');
  });

  it('names why a run failed even when the agent sent a final message (H-2164)', () => {
    const run = parseCodexEvents(EVENTS + '\n{"type":"error","message":"stream disconnected before completion"}');
    expect(run.tail).toBe('H-1 done');
    const line = codexFailureLine(0, run);
    expect(line).toContain('exit 0');
    expect(line).toContain('turn completed');
    expect(line).toContain('stream disconnected before completion');
    expect(codexFailureLine(1, parseCodexEvents(EVENTS))).toMatch(/exit 1, turn completed\n$/);
  });

  it('skips non-JSON lines rather than throwing', () => {
    expect(parseCodexEvents('Reading additional input from stdin...\n' + EVENTS).turnCompleted).toBe(true);
    expect(parseCodexEvents('').turnCompleted).toBe(false);
  });

  it('distinguishes a malformed/truncated event from harmless non-JSON chatter', () => {
    const run = parseCodexEvents('Reading additional input from stdin...\n{"type":"turn.completed"');
    expect(run.malformedEvents).toBe(1);
    expect(codexFailureLine(0, run)).toContain('malformed/truncated events: 1');
  });
});

describe('streamed child output (H-387)', () => {
  it('retains harmless output beyond spawnSync\'s former 32 MiB ceiling', async () => {
    const result = await spawnSession(process.execPath, ['-e', "process.stdout.write('x'.repeat(34*1024*1024))"], { cwd: '/tmp', env: process.env });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.overflow).toBeUndefined();
    expect(result.stdout.length).toBe(34 * 1024 * 1024);
  }, 15_000);

  it('reports an actual missing executable as ENOENT', async () => {
    const result = await spawnSession('/definitely/not/a/rev-command', [], { cwd: '/tmp', env: process.env });
    expect(result.error?.code).toBe('ENOENT');
  });

  it('keeps child exit failure distinct from launch failure', async () => {
    const result = await spawnSession(process.execPath, ['-e', 'process.exit(23)'], { cwd: '/tmp', env: process.env });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(23);
  });

  it.each(['stdout', 'stderr'] as const)('bounds %s overflow and terminates the child', async (stream) => {
    const script = `const b=Buffer.alloc(1024*1024); for(let i=0;i<129;i++) process.${stream}.write(b); setInterval(()=>{},1000)`;
    const result = await spawnSession(process.execPath, ['-e', script], { cwd: '/tmp', env: process.env });
    expect(result.error).toBeUndefined();
    expect(result.overflow).toBe(stream);
    expect(Buffer.byteLength(result[stream])).toBeLessThanOrEqual(128 * 1024 * 1024);
    expect(result.signal).toBe('SIGTERM');
    expect(() => process.kill(result.pid!, 0)).toThrow();
  }, 30_000);
});

describe('notionalCost (H-479)', () => {
  it('prices uncached input, discounted cached input, and output per MTok', () => {
    // terra prices: $2/$12; cached at the standard input/10
    const usd = notionalCost({ input: 1_000_000, cached: 500_000, output: 100_000 }, { input: 2, output: 12 });
    expect(usd).toBeCloseTo(0.5 * 2 + 0.5 * 0.2 + 0.1 * 12, 6);
  });
  it('an explicit cached price wins over the default discount', () => {
    const usd = notionalCost({ input: 1_000_000, cached: 1_000_000, output: 0 }, { input: 2, output: 12, cached_input: 1 });
    expect(usd).toBeCloseTo(1, 6);
  });
  it('no price table means no cost — the burn breaker stays honest about not knowing', () => {
    expect(notionalCost({ input: 100, cached: 0, output: 10 }, undefined)).toBeUndefined();
  });
});

describe('selected runtime metering (H-1903)', () => {
  it.each([false, true])('records Claude under a Codex-default rotating loop (is_error=%s)', async (isError) => {
    const home = mkdtempSync(join(tmpdir(), 'rev-runtime-'));
    const bin = join(home, 'bin');
    const constitution = join(home, 'PROFILE.md');
    execFileSync('mkdir', ['-p', bin]);
    writeFileSync(constitution, 'test constitution');
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ type: 'result', usage: { input_tokens: 3, output_tokens: 4 }, total_cost_usd: 0.1, result: 'done', is_error: isError })}'\n`);
    chmodSync(join(bin, 'claude'), 0o755);
    const beforePath = process.env['PATH'];
    const beforeHome = process.env['REV_HOME'];
    process.env['PATH'] = `${bin}:${beforePath}`;
    process.env['REV_HOME'] = home;
    try {
      const loop = { name: 'rotating', runtime: 'codex', model: 'm', version: '0', cwd: home, constitution } as LoopConfig;
      const result = await runSession({ helmo_mcp_server: '/tmp/helmo.mjs' } as GlobalConfig, loop, 'prompt', 'claude-model', { runtime: 'claude' });
      expect(result.rc).toBe(isError ? 1 : 0);
      expect(readFileSync(join(home, 'token-log'), 'utf8')).toContain('runtime=claude model=claude-model');
    } finally {
      process.env['PATH'] = beforePath;
      if (beforeHome === undefined) delete process.env['REV_HOME']; else process.env['REV_HOME'] = beforeHome;
    }
  });
});

describe('a journaled session names its process group (H-685)', () => {
  it('writes the group id the CLI runs in before the CLI starts, and a CLI it cannot find is apparatus', async () => {
    const home = mkdtempSync(join(tmpdir(), 'rev-group-'));
    const bin = join(home, 'bin');
    const constitution = join(home, 'PROFILE.md');
    execFileSync('mkdir', ['-p', bin]);
    writeFileSync(constitution, 'test constitution');
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nps -o pgid= -p $$ | tr -d ' ' > "$REV_HOME/cli-group"\nprintf '%s\\n' '${JSON.stringify({ type: 'result', usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0, result: 'done', is_error: false })}'\n`);
    chmodSync(join(bin, 'claude'), 0o755);
    const before = { PATH: process.env['PATH'], REV_HOME: process.env['REV_HOME'] };
    process.env['REV_HOME'] = home;
    try {
      const loop = { name: 'w1', seat: 'builder', runtime: 'claude', model: 'm', version: '0', cwd: home, constitution } as LoopConfig;
      const groupFile = join(home, 'launch.group');
      process.env['PATH'] = `${bin}:${before.PATH}`;
      expect((await runSession({ helmo_mcp_server: '/tmp/helmo.mjs' } as GlobalConfig, loop, 'prompt', 'm', undefined, 'rev:w1:1:1:1', groupFile)).rc).toBe(0);
      const written = readFileSync(groupFile, 'utf8').trim();
      expect(written).toMatch(/^\d+$/);
      expect(readFileSync(join(home, 'cli-group'), 'utf8').trim()).toBe(written);

      process.env['PATH'] = '/usr/bin:/bin';
      const missing = await runSession({ helmo_mcp_server: '/tmp/helmo.mjs' } as GlobalConfig, loop, 'prompt', 'm', undefined, 'rev:w1:1:1:2', join(home, 'second.group'));
      expect(missing).toMatchObject({ rc: 78, cls: 'apparatus' });
      expect(missing.outputTail).toMatch(/^claude CLI not runnable: .*claude/);
    } finally {
      for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
});

describe('a session ended by signal is interrupted, not apparatus (H-2071)', () => {
  it.each([
    ['killed directly', 'kill -TERM $$', { rc: 1, cls: 'failure' }, /interrupted by SIGTERM/],
    ['reported by a wrapping shell', 'exit 143', { rc: 1, cls: 'failure' }, /interrupted by SIGTERM/],
    ['truncated with no signal', 'printf "{"; exit 1', { rc: 78, cls: 'apparatus' }, /no valid final stream result/],
  ])('%s', async (_case, end, expected, tail) => {
    const home = mkdtempSync(join(tmpdir(), 'rev-signal-'));
    const bin = join(home, 'bin');
    const constitution = join(home, 'PROFILE.md');
    execFileSync('mkdir', ['-p', bin]);
    writeFileSync(constitution, 'test constitution');
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\necho work > "$REV_HOME/did-work"\n${end}\n`);
    chmodSync(join(bin, 'claude'), 0o755);
    const before = { PATH: process.env['PATH'], REV_HOME: process.env['REV_HOME'] };
    process.env['PATH'] = `${bin}:${before.PATH}`;
    process.env['REV_HOME'] = home;
    try {
      const loop = { name: 'w1', seat: 'builder', runtime: 'claude', model: 'm', version: '0', cwd: home, constitution } as LoopConfig;
      const res = await runSession({ helmo_mcp_server: '/tmp/helmo.mjs' } as GlobalConfig, loop, 'prompt', 'm', undefined, 'rev:w1:1:1:1', join(home, 'launch.group'));
      expect(readFileSync(join(home, 'did-work'), 'utf8')).toBe('work\n');
      expect(res).toMatchObject(expected);
      expect(res.outputTail).toMatch(tail);
    } finally {
      for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
});

describe('pool worker launch generation (H-574)', () => {
  // The Helmo MCP server is the session's only write path, so the generation
  // must reach the config the model CLI is actually handed, not just the mock.
  it('a Claude session\'s Helmo identity carries the launch generation, and an unbound one carries none', async () => {
    const home = mkdtempSync(join(tmpdir(), 'rev-generation-'));
    const bin = join(home, 'bin');
    const constitution = join(home, 'PROFILE.md');
    execFileSync('mkdir', ['-p', bin]);
    writeFileSync(constitution, 'test constitution');
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = --mcp-config ] && cp "$2" "$REV_HOME/mcp-$REV_GEN_CASE.json"; shift; done\nprintf '%s\\n' '${JSON.stringify({ type: 'result', usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0, result: 'done', is_error: false })}'\n`);
    chmodSync(join(bin, 'claude'), 0o755);
    const before = { PATH: process.env['PATH'], REV_HOME: process.env['REV_HOME'], REV_GEN_CASE: process.env['REV_GEN_CASE'] };
    process.env['PATH'] = `${bin}:${before.PATH}`;
    process.env['REV_HOME'] = home;
    try {
      const loop = { name: 'w1', seat: 'builder', runtime: 'claude', model: 'm', version: '0', cwd: home, constitution } as LoopConfig;
      const actor = (c: string) => JSON.parse((JSON.parse(readFileSync(join(home, `mcp-${c}.json`), 'utf8')) as { mcpServers: { helmo: { env: { HELMO_ACTOR: string } } } }).mcpServers.helmo.env.HELMO_ACTOR) as Record<string, unknown>;
      process.env['REV_GEN_CASE'] = 'bound';
      expect((await runSession({ helmo_mcp_server: '/tmp/helmo.mjs' } as GlobalConfig, loop, 'prompt', 'm', undefined, 'rev:w1:1:1:1')).rc).toBe(0);
      expect(actor('bound')).toMatchObject({ name: 'builder', session: 'rev:w1', generation: 'rev:w1:1:1:1' });
      process.env['REV_GEN_CASE'] = 'unbound';
      expect((await runSession({ helmo_mcp_server: '/tmp/helmo.mjs' } as GlobalConfig, loop, 'prompt', 'm')).rc).toBe(0);
      expect(actor('unbound')).not.toHaveProperty('generation');
    } finally {
      for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
});

describe('codex MCP override (H-479)', () => {
  it('serializes the server table as valid TOML with tools auto-approved', () => {
    const actor = JSON.stringify({ name: 'bosun', kind: 'agent', model: 'gpt-5.6-terra', version: '0.3' });
    const arg = codexMcpArg({
      helmo: { command: 'node', args: ['/x/server.js'], env: { HELMO_ACTOR: actor } },
    });
    expect(arg.startsWith('mcp_servers=')).toBe(true);
    // The override must parse as the TOML codex will read.
    const parsed = parse(arg) as {
      mcp_servers: { helmo: { command: string; args: string[]; env: { HELMO_ACTOR: string }; default_tools_approval_mode: string } };
    };
    expect(parsed.mcp_servers.helmo.command).toBe('node');
    expect(parsed.mcp_servers.helmo.args).toEqual(['/x/server.js']);
    expect(parsed.mcp_servers.helmo.default_tools_approval_mode).toBe('auto');
    // The actor JSON round-trips through the TOML escaping intact.
    expect(JSON.parse(parsed.mcp_servers.helmo.env.HELMO_ACTOR)).toEqual({ name: 'bosun', kind: 'agent', model: 'gpt-5.6-terra', version: '0.3' });
  });

  it('a declared approval mode is not overridden', () => {
    const arg = codexMcpArg({ extra: { command: 'x', default_tools_approval_mode: 'prompt' } });
    const parsed = parse(arg) as { mcp_servers: { extra: { default_tools_approval_mode: string } } };
    expect(parsed.mcp_servers.extra.default_tools_approval_mode).toBe('prompt');
  });

  it('escapes quotes, backslashes, and newlines; strips raw control bytes', () => {
    expect(tomlString('a"b\\c\nd\te')).toBe('"a\\"b\\\\c\\nd\\te"');
    expect(tomlString('xy')).toBe('"xy"');
  });
});

describe('codexArgs (H-520)', () => {
  it('is hermetic: user config ignored, everything explicit, prompt on stdin', () => {
    const args = codexArgs('gpt-5.6-terra', 'mcp_servers={}');
    expect(args).toContain('--ignore-user-config');
    expect(args).toContain('--dangerously-bypass-hook-trust');
    expect(args).toContain('--json');
    expect(args[args.length - 1]).toBe('-');
    expect(args[args.indexOf('--model') + 1]).toBe('gpt-5.6-terra');
  });
  it('provider config entries become -c overrides in roster order', () => {
    const args = codexArgs('m', 'mcp_servers={}', { model_reasoning_effort: 'medium', model_providers: { or: { base_url: 'https://x', wire_api: 'responses' } } });
    const cs = args.filter((_, i) => args[i - 1] === '-c');
    expect(cs).toEqual([
      'mcp_servers={}',
      'model_reasoning_effort="medium"',
      'model_providers={or={base_url="https://x",wire_api="responses"}}',
    ]);
  });
});

// H-467: the agent session must live in its own process group, so a
// group-directed signal — launchd stopping the job, systemd killing the
// cgroup, a hangup on a shell-started fleet — cannot sever a turn between its
// file writes and its Helmo close. The loop process above it dies either way;
// what has to survive is the session finishing its own close-out, so that is
// what this asserts. Drop `detached` from the shim's spawn options and the
// session dies mid-run, the marker is never written, and the alarm rings.
describe('session process group (H-467)', () => {
  it('sweeps background children after a completed iteration (H-1013)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'rev-grp-'));
    const pidFile = join(home, 'background-pid');
    const loop = {
      name: 'grouptest', runtime: 'mock', model: 'm', version: '0', cwd: '/tmp',
      mock_cmd: `sleep 30 >/dev/null 2>&1 & echo $! > ${pidFile}`,
    } as LoopConfig;

    const res = await runSession({} as GlobalConfig, loop, 'prompt');
    expect(res.rc, res.outputTail).toBe(0);
    const pid = Number(execFileSync('cat', [pidFile], { encoding: 'utf8' }).trim());
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('a signal to the whole process group does not reach the in-flight session', async () => {
    const home = mkdtempSync(join(tmpdir(), 'rev-grp-'));
    const started = join(home, 'session-started');
    const marker = join(home, 'session-closed');
    const file = join(home, 'driver.mts');
    writeFileSync(
      file,
      `import { runSession } from ${JSON.stringify(join(import.meta.dirname, '..', 'src', 'shim.ts'))};\n` +
        `await runSession({}, { name: 'grouptest', runtime: 'mock', model: 'm', version: '0', cwd: '/tmp',\n` +
        `  mock_cmd: 'echo started > ${started}; sleep 2; echo closed > ${marker}' }, 'prompt');\n`,
    );

    const child = spawn('npx', ['tsx', file], {
      detached: true, // the driver leads its own group, so the kill below is contained
      stdio: ['ignore', 'ignore', 'pipe'],
      cwd: join(import.meta.dirname, '..'),
      env: { ...process.env, REV_HOME: home },
    });

    let err = '';
    child.stderr!.on('data', (d: Buffer) => (err += d));

    // Signal the group once the session says it is genuinely in flight. This
    // kills the driver, the way a real drain kills the loop process.
    const startDeadline = Date.now() + 10_000;
    while (!existsSync(started) && Date.now() < startDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(existsSync(started), 'session never started').toBe(true);
    expect(err, 'driver failed before the session started').toBe('');
    process.kill(-child.pid!, 'SIGTERM');
    await new Promise((r) => child.on('exit', r));
    expect(existsSync(marker), 'session killed before it could finish').toBe(false); // still sleeping

    // Give the orphaned session the rest of its run.
    const closeDeadline = Date.now() + 10_000;
    while (!existsSync(marker) && Date.now() < closeDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(existsSync(marker), 'the session did not survive the group signal').toBe(true);
  }, 30_000);
});

// H-787: the seat is stamped into git's own identity fields by the spawn env,
// not by asking an agent to write a trailer. Author is the machine's git
// config (the operator is responsible for the work); the harness's model trailer is
// left alone. Drop either var from sessionEnv and the commit below comes back
// authored and committed by the same person, and the alarm rings.
//
// H-3898 changed the author half from a DEFAULT to a PIN, which is the one
// assertion below that moved: `GIT_COMMITTER_*` outranks `git -c user.name=`,
// so that command used to land on the author and silently replace the
// operator. The states and the negative controls are
// `test/execution-policy.test.ts`; what this file still owns is that the two
// fields arrive in the spawn env together and that a real session's commit
// carries both.
describe('session git identity (H-787)', () => {
  const loop = { name: 'mason', runtime: 'mock', model: 'm', version: '0', cwd: '/tmp' } as LoopConfig;

  it('sets committer to the seat, pins the author from the cwd, and touches nothing else', () => {
    const repo = mkdtempSync(join(tmpdir(), 'rev-git-env-'));
    execFileSync('git', ['-C', repo, 'init', '-q'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Example Operator'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'operator@example.test'], { stdio: 'ignore' });
    const env = sessionEnv({ ...loop, cwd: repo });
    expect(env['GIT_COMMITTER_NAME']).toBe('mason');
    expect(env['GIT_COMMITTER_EMAIL']).toBe('mason@crew.local');
    // Resolved from the cwd, not hardcoded: the fixture repository states an
    // identity the machine running this does not have.
    expect(env['GIT_AUTHOR_NAME']).toBe('Example Operator');
    expect(env['GIT_AUTHOR_EMAIL']).toBe('operator@example.test');
    expect(env['PATH']).toBe(process.env['PATH']); // still the cleaned parent env
  });

  // A `.git` that is not a gitfile: git reads no configuration at all here,
  // so there is nothing to pin. The states and their reasons are
  // test/execution-policy.test.ts.
  function unresolvableCwd(): string {
    const dir = mkdtempSync(join(tmpdir(), 'rev-git-none-'));
    writeFileSync(join(dir, '.git'), 'a boundary, not a repository\n');
    return dir;
  }

  it('invents no author where git can resolve none', () => {
    // The launcher's DECISION is the overrides, which is where this reads.
    // It used to read the merged env, and that assertion was not the same
    // claim: it held only while no runner carried an author of its own.
    const over = sessionEnvOverrides({ ...loop, cwd: unresolvableCwd() });
    expect(over['GIT_COMMITTER_NAME']).toBe('mason');
    expect(over['GIT_AUTHOR_NAME']).toBeUndefined();
    expect(over['GIT_AUTHOR_EMAIL']).toBeUndefined();
  });

  // Characterization, not approval: this is the gap the pin still has, and
  // the case exists so it is visible rather than discovered twice. Pinning
  // nothing is not the same as the session receiving nothing — sessionEnv is
  // cleanEnv() plus the overrides, and cleanEnv() keeps the launcher's own
  // GIT_AUTHOR_*. So where git resolves none, a session launched FROM a
  // pinned session inherits an author resolved at somebody else's cwd, while
  // the policy surface says enforced=false. It is latent on this estate: all
  // 19 seats across both rosters resolve, so the launcher always sets the
  // field explicitly and the inherited value is never the one that lands.
  // Closing it means cleanEnv() dropping the identity pair, which is a
  // behaviour change in shared runtime code and belongs to the enforcement
  // increment with its own declaration, not to a test fix.
  it('passes a launcher\'s own author through where it pins none — a half-pin by inheritance', () => {
    const dir = unresolvableCwd();
    const prev = process.env['GIT_AUTHOR_NAME'];
    process.env['GIT_AUTHOR_NAME'] = 'Someone Else';
    try {
      expect(sessionEnvOverrides({ ...loop, cwd: dir })['GIT_AUTHOR_NAME']).toBeUndefined();
      expect(sessionEnv({ ...loop, cwd: dir })['GIT_AUTHOR_NAME']).toBe('Someone Else');
    } finally {
      if (prev === undefined) delete process.env['GIT_AUTHOR_NAME']; else process.env['GIT_AUTHOR_NAME'] = prev;
    }
  });

  it('a real session commit carries the seat as committer and the human as author', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'rev-git-'));
    const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('config', 'user.name', 'Example Operator');
    git('config', 'user.email', 'operator@example.test');
    writeFileSync(join(repo, 'f.txt'), 'work\n');

    const res = await runSession({} as GlobalConfig, { ...loop, cwd: repo, mock_cmd: 'git add -A && git commit -q -m "session work"' }, 'prompt');
    expect(res.rc, res.outputTail).toBe(0);

    const [an, ae, cn, ce] = git('log', '-1', '--format=%an%x00%ae%x00%cn%x00%ce').split('\x00');
    expect(cn).toBe('mason');
    expect(ce).toBe('mason@crew.local');
    expect(an).toBe('Example Operator');
    expect(ae).toBe('operator@example.test');
  });
});

// H-3899 / H-3933 item B2. The claude host offers every session a memory
// directory keyed on its REPO ROOT and names it in the system prompt, while
// the project setting that closes it is read from the session's own CWD — so
// the switch an estate puts at its repo root never reaches a seat home under
// it. Proved against the real CLI either side, in a disposable repo with no
// settings file: without this variable the session named
// ~/.claude/projects/-private-tmp-…/memory, with it set the same session
// named no memory directory at all
// (the installation-side tooling).
//
// These cases read the OVERRIDES — the launcher's decision — for the reason
// the authorship cases above now do: a merged environment can be supplied by
// whoever ran the suite, and an assertion about it is not the same claim.
describe('auto-memory suppression (H-3899)', () => {
  const loop = { name: 'mason', runtime: 'claude', model: 'm', version: '0', cwd: '/tmp' } as LoopConfig;

  it('is the launcher\'s decision for every session', () => {
    expect(sessionEnvOverrides(loop)['CLAUDE_CODE_DISABLE_AUTO_MEMORY']).toBe('1');
  });

  // Deliberately not gated on the runtime: a claude-named variable is inert in
  // a codex session, and a seat whose choices rotate would otherwise be
  // covered or not depending on which route woke it.
  it('is set for a codex seat too, so a rotation cannot uncover one', () => {
    expect(sessionEnvOverrides({ ...loop, runtime: 'codex' })['CLAUDE_CODE_DISABLE_AUTO_MEMORY']).toBe('1');
  });

  it('outranks an ambient value in the environment the launcher inherited', () => {
    const prev = process.env['CLAUDE_CODE_DISABLE_AUTO_MEMORY'];
    process.env['CLAUDE_CODE_DISABLE_AUTO_MEMORY'] = '0';
    try {
      expect(sessionEnv(loop)['CLAUDE_CODE_DISABLE_AUTO_MEMORY']).toBe('1');
    } finally {
      if (prev === undefined) delete process.env['CLAUDE_CODE_DISABLE_AUTO_MEMORY']; else process.env['CLAUDE_CODE_DISABLE_AUTO_MEMORY'] = prev;
    }
  });
});

// H-1152: a meeting IS the seat's loop session with a different entry, so the
// composition has to be one thing rev exports rather than two that drift.
// These assert the parts a second consumer depends on and could not see.
describe('sessionSpec (H-1152)', () => {
  const g = { helmo_mcp_server: '/tmp/helmo-server.js' } as GlobalConfig;
  const scratch = mkdtempSync(join(tmpdir(), 'rev-spec-'));
  const constitution = join(scratch, 'PROFILE.md');
  const skill = join(scratch, 'skill.md');
  writeFileSync(constitution, 'I am mason.');
  writeFileSync(skill, 'How to publish.');
  const loop = {
    name: 'mason', runtime: 'claude', model: 'claude-opus-5', version: '0.6',
    cwd: '/tmp/crew', constitution, skills: [skill],
  } as LoopConfig;

  it('carries the same system prompt the loop spawn writes to its system file', () => {
    expect(sessionSpec(g, loop).system_prompt).toBe(systemPrompt(loop));
  });

  it('carries the roster MCP surface with the seat as the Helm actor', () => {
    const spec = sessionSpec(g, loop, { model: 'claude-fable-5-1' });
    expect(spec.mcp_servers['helmo']!['args']).toEqual(['/tmp/helmo-server.js']);
    const actor = JSON.parse((spec.mcp_servers['helmo']!['env'] as Record<string, string>)['HELMO_ACTOR']!);
    expect(actor).toMatchObject({ name: 'mason', kind: 'agent', model: 'claude-fable-5-1', version: '0.6' });
    expect(spec.model).toBe('claude-fable-5-1');
  });

  it('carries the installation deed into both the session and its MCP server', () => {
    const saved = process.env['HELMO_BINDING'];
    const required = process.env['HELMO_REQUIRE_BINDING'];
    process.env['HELMO_BINDING'] = '/tmp/fixture-installation.json';
    process.env['HELMO_REQUIRE_BINDING'] = '1';
    try {
      const spec = sessionSpec(g, loop);
      expect(spec.env).toMatchObject({ HELMO_BINDING: '/tmp/fixture-installation.json', HELMO_REQUIRE_BINDING: '1' });
      expect(spec.mcp_servers['helmo']!['env']).toMatchObject({ HELMO_BINDING: '/tmp/fixture-installation.json', HELMO_REQUIRE_BINDING: '1' });
    } finally {
      if (saved === undefined) delete process.env['HELMO_BINDING']; else process.env['HELMO_BINDING'] = saved;
      if (required === undefined) delete process.env['HELMO_REQUIRE_BINDING']; else process.env['HELMO_REQUIRE_BINDING'] = required;
    }
  });

  // The stamp is how seatDecide tells a live loop's own hold from a foreign
  // one (H-558). A meeting wearing `rev:mason` would stand the mason loop down
  // against itself, so the override has to reach the actor the server sees —
  // not just the copy printed for the reader.
  it('a session override reaches the Helm server env, not only the readable actor', () => {
    const spec = sessionSpec(g, loop, { session: 'meeting:thread-7' });
    const actor = JSON.parse((spec.mcp_servers['helmo']!['env'] as Record<string, string>)['HELMO_ACTOR']!);
    expect(actor.session).toBe('meeting:thread-7');
    expect(spec.actor).toMatchObject({ session: 'meeting:thread-7' });
    expect(sessionSpec(g, loop).actor).toMatchObject({ session: 'rev:mason' });
  });

  // A spec is printed to stdout. sessionEnv() copies this process's whole
  // environment, so exporting it would publish the fleet's secrets; the export
  // carries the RULE (env_strip), the scratch installation, and Rev's overrides.
  it('exports what rev sets and none of the caller environment', () => {
    process.env['REV_SPEC_FIXTURE_SECRET'] = 'do-not-export';
    try {
      const spec = sessionSpec(g, loop);
      expect(spec.env).toEqual({
        GIT_COMMITTER_NAME: 'mason',
        GIT_COMMITTER_EMAIL: 'mason@crew.local',
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
        REV_LOOP: 'mason',
        REV_CLI: process.argv[1] ?? '',
        ...(process.env['REV_HOME'] ? { REV_HOME: process.env['REV_HOME'] } : {}),
      });
      expect(JSON.stringify(spec)).not.toContain('do-not-export');
      expect(new RegExp(spec.env_strip).test('ANTHROPIC_API_KEY')).toBe(true);
      expect(new RegExp(spec.env_strip).test('PATH')).toBe(false);
    } finally {
      delete process.env['REV_SPEC_FIXTURE_SECRET'];
    }
  });

  it('declares the flags a loop actually runs with', () => {
    expect(sessionSpec(g, loop).flags).toEqual({ strict_mcp_config: true, dangerously_skip_permissions: true });
  });
});
