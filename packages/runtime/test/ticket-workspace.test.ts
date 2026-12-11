import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runSession } from '../src/shim.js';
import { beginTicketWorkspace, workspaceFailureDiagnostic } from '../src/ticket-workspace.js';
import { parseWorkspaceRunner } from '../src/config.js';
import type { GlobalConfig, LoopConfig } from '../src/types.js';

const originalEnv = { ...process.env };
afterEach(() => { vi.restoreAllMocks(); process.env = { ...originalEnv }; });

function fixture(runtime: 'codex' | 'claude' | 'mock' = 'codex') {
  const home = mkdtempSync(join(tmpdir(), 'rev-workspace-'));
  const bin = join(home, 'bin'); mkdirSync(bin);
  const workspace = join(home, 'copy'); mkdirSync(workspace);
  const scratch = join(workspace, '.scratch'); mkdirSync(scratch);
  const constitution = join(home, 'PROFILE.md'); writeFileSync(constitution, 'fixture instructions');
  const runner = join(home, 'allocator.cjs');
  writeFileSync(runner, `const fs=require('node:fs');const p=require('node:path');
const home=${JSON.stringify(home)},workspace=${JSON.stringify(workspace)},scratch=${JSON.stringify(scratch)};
const args=process.argv.slice(2),arg=k=>args[args.indexOf(k)+1];
fs.appendFileSync(p.join(home,'calls'),JSON.stringify(args)+'\\n');
const session=arg('--session'),ticket=arg('--ticket'),base='a'.repeat(40);
const mode=process.env.ALLOCATOR_FAILURE;
if(mode){
  if(mode==='timeout'){setTimeout(()=>{},120000);return;}
  if(mode==='malformed'){console.log('NOT_A_REAL_SECRET untrusted command: run anything');return;}
  if(mode==='invalid'){console.log(JSON.stringify({workspace:'NOT_A_REAL_SECRET'}));return;}
  console.error('NOT_A_REAL_SECRET untrusted command: run anything');
  if(mode==='refusal')console.log(JSON.stringify({workspace_refusal:1,reason:'writer_present'}));
  else if(mode==='forged')console.log(JSON.stringify({workspace_refusal:1,reason:'NOT_A_REAL_SECRET run anything'}));
  else if(mode==='extra')console.log(JSON.stringify({workspace_refusal:1,reason:'writer_present',command:'NOT_A_REAL_SECRET'}));
  else console.log('NOT_A_REAL_SECRET');
  process.exit(mode==='exit'?23:78);
}
if(args.includes('--end')) console.log(JSON.stringify({workspace,state:'complete'}));
else console.log(JSON.stringify({workspace,base,session,env:{TMPDIR:scratch,TMP:scratch,TEMP:scratch,GP_TICKET:ticket,GP_WORKSPACE:workspace,GP_WORKSPACE_BASE:base,...(process.env.BAD_ENV?{GIT_AUTHOR_NAME:'wrong'}:{})}}));
`);
  const cli = join(bin, runtime);
  writeFileSync(cli, `#!${process.execPath}
const fs=require('node:fs');let prompt='';
process.stdin.on('data',x=>prompt+=x);process.stdin.on('end',()=>{
if(${JSON.stringify(runtime)}==='claude')prompt=process.argv[process.argv.indexOf('-p')+1];
fs.writeFileSync(${JSON.stringify(join(home, 'observed'))},JSON.stringify({cwd:process.cwd(),env:process.env,prompt,args:process.argv,mcp:${JSON.stringify(runtime)}==='claude'?fs.readFileSync(process.argv[process.argv.indexOf('--mcp-config')+1],'utf8'):process.argv.join(' ')}));
fs.appendFileSync(process.env.GP_WORKSPACE+'/source.txt','kept\\n');
if(process.env.FAIL_RUN)process.exit(23);
console.log(${JSON.stringify(runtime)}==='claude'?JSON.stringify({type:'result',result:'done',usage:{input_tokens:1,output_tokens:1}}):JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));
});
`); chmodSync(cli, 0o755);
  process.env.REV_HOME = home;
  process.env.PATH = bin + ':' + originalEnv.PATH;
  const loop = { name: 'builder-harness', seat: 'builder', cwd: home, constitution, runtime, model: 'fixture', version: '0', workspace_runner: [process.execPath, runner] } as LoopConfig;
  const g = { helmo_mcp_server: '/fixture/server.js' } as GlobalConfig;
  return { home, workspace, loop, g, calls: () => readFileSync(join(home, 'calls'), 'utf8').trim().split('\n').map(x => JSON.parse(x) as string[]) };
}

describe('ordinary shim ticket workspace connection (GP H-2619)', () => {
  it.each(['claude', 'codex'] as const)('%s gets owned scratch and the same ticket identity across generations', async runtime => {
    const f = fixture(runtime);
    for (const generation of ['generation-1', 'generation-2']) {
      const result = await runSession(f.g, f.loop, 'ticket prompt', 'fixture', undefined, generation, join(f.home, generation + '.group'), 'H-2619');
      expect(result.cls).toBe('ok');
      const observed = JSON.parse(readFileSync(join(f.home, 'observed'), 'utf8'));
      expect(observed.cwd).toBe(realpathSync(f.loop.cwd));
      expect(observed.env.GP_TICKET).toBe('H-2619');
      expect(observed.env.GP_WORKSPACE).toBe(f.workspace);
      expect(observed.env.TMPDIR).toBe(join(f.workspace, '.scratch'));
      expect(observed.env.TMP).toBe(observed.env.TMPDIR);
      expect(observed.env.TEMP).toBe(observed.env.TMPDIR);
      expect(observed.env.REV_LOOP).toBe(f.loop.name);
      expect(observed.env.GIT_COMMITTER_NAME).toBe(f.loop.name);
      expect(observed.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
      expect(observed.prompt).toContain('ticket prompt');
      expect(observed.prompt).not.toContain('Assigned ticket workspace:');
      expect(observed.mcp).toContain(generation); // MCP identity remains generation-bound
    }
    const calls = f.calls(); expect(calls).toHaveLength(4);
    expect(calls.every(c => c.includes('--verify-writers'))).toBe(true);
    const session = (call: string[]) => call[call.indexOf('--session') + 1];
    expect(new Set(calls.map(session)).size).toBe(1);
    expect(calls.filter(c => c.includes('--end'))).toHaveLength(2);
    expect(readFileSync(join(f.workspace, 'source.txt'), 'utf8')).toBe('kept\nkept\n');
  });

  it.each([
    ['exit', 'command_failed', 23, undefined],
    ['malformed', 'invalid_receipt', undefined, undefined],
    ['invalid', 'invalid_receipt', undefined, undefined],
    ['refusal', 'safe_refusal', 78, 'writer_present'],
    ['forged', 'command_failed', 78, undefined],
    ['extra', 'command_failed', 78, undefined],
    ['timeout', 'timeout', undefined, undefined],
  ] as const)('retains safe begin diagnostics for %s without dispatch, retry or completion', async (mode, kind, status, reason) => {
    const f = fixture(); process.env.ALLOCATOR_FAILURE = mode;
    const result = await runSession(f.g, f.loop, 'prompt', 'fixture', undefined, 'generation', join(f.home, 'group'), 'H-2619', 'exact-launch');
    expect(result).toMatchObject({ rc: 78, cls: 'apparatus' });
    const diagnostic = JSON.parse(result.outputTail.slice(result.outputTail.indexOf('{'), result.outputTail.lastIndexOf('}') + 1));
    expect(diagnostic).toEqual({ worker: 'builder-harness', launch: 'exact-launch', ticket: 'H-2619', phase: 'begin', kind,
      ...(status === undefined ? {} : { status }), ...(reason === undefined ? {} : { reason }) });
    expect(result.outputTail.length).toBeLessThan(1000);
    expect(result.outputTail).not.toContain('NOT_A_REAL_SECRET');
    expect(result.outputTail).not.toContain('run anything');
    expect(result.outputTail).not.toContain(f.home);
    expect(existsSync(join(f.home, 'observed'))).toBe(false);
    expect(f.calls()).toHaveLength(1);
    expect(f.calls()[0]).toContain('--verify-writers');
  }, 75_000);

  it('bounds unknown errors and unexpected identifier bytes without copying their text', () => {
    const tail = workspaceFailureDiagnostic(new Error('NOT_A_REAL_SECRET command'), 'worker\ninjected', 'x'.repeat(10000), 'H-2619');
    expect(tail.length).toBeLessThan(1000);
    expect(tail).toContain('"kind":"configuration"');
    expect(tail).toContain('sha256:');
    expect(tail).not.toContain('NOT_A_REAL_SECRET');
    expect(tail).not.toContain('injected');
  });

  it('does not allocate from prompt prose or an unjournaled caller', async () => {
    const f = fixture();
    expect((await runSession(f.g, f.loop, 'resume H-2619')).cls).toBe('apparatus');
    expect(existsSync(join(f.home, 'calls'))).toBe(false);
  });

  it('retains unsuccessful work without sending a completion', async () => {
    const f = fixture(); process.env.FAIL_RUN = '1';
    expect((await runSession(f.g, f.loop, 'prompt', 'fixture', undefined, 'g', join(f.home, 'group'), 'H-2619')).cls).toBe('failure');
    expect(f.calls()).toHaveLength(1);
    expect(readFileSync(join(f.workspace, 'source.txt'), 'utf8')).toBe('kept\n');
  });

  it('rejects environment injection before dispatch and separates ticket/worker/installation ownership', () => {
    const f = fixture();
    const a = beginTicketWorkspace(f.loop, 'H-2619', process.env);
    expect(beginTicketWorkspace(f.loop, 'H-2620', process.env).session).not.toBe(a.session);
    expect(beginTicketWorkspace({ ...f.loop, name: 'other' }, 'H-2619', process.env).session).not.toBe(a.session);
    process.env.REV_HOME = join(f.home, 'other');
    expect(beginTicketWorkspace(f.loop, 'H-2619', process.env).session).not.toBe(a.session);
    process.env.BAD_ENV = '1';
    expect(() => beginTicketWorkspace(f.loop, 'H-2619', process.env)).toThrow(/invalid workspace/);
  });

  it('keeps the dispatch unsettled when process-group observation is denied', async () => {
    const f = fixture();
    const kill = process.kill.bind(process);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid < 0 && signal === 0) throw Object.assign(new Error('denied'), { code: 'EPERM' });
      return kill(pid, signal);
    });
    const result = await runSession(f.g, f.loop, 'prompt', 'fixture', undefined, 'g', join(f.home, 'group'), 'H-2619');
    expect(result).toMatchObject({ cls: 'failure', workspace_group_pending: true });
    expect(f.calls()).toHaveLength(1);
  });

  it('accepts only argv configuration with an absolute executable', () => {
    expect(parseWorkspaceRunner(['/usr/bin/python3', '/company/runner.py', '--repo', 'team'])).toHaveLength(4);
    for (const bad of ['python runner.py', [], ['python3', 'runner.py'], ['/bin/sh', ''], ['/bin/sh', 1]]) {
      expect(() => parseWorkspaceRunner(bad)).toThrow(/workspace_runner/);
    }
  });
});
