// Replays a recorded task's tool sequence through the direct worker, offline.
// GP H-2525 uses it on H-2510's pre-task files (team@64c349eb^), which stay in
// the team workspace rather than in this repository.
//
//   npx tsx experiments/direct-worker/replay.ts --fixture <dir> --proposal <file> --out <dir>
//
// Two arms, same contract and same scripted model: `cli-observed` is the
// sequence the CLI run actually made (H-2518's trace); `obligation-first`
// reads both required sources before proposing. No network, no credentials.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { type Block, type Provider, type WorkerConfig, runWorker } from './worker.js';

const { values } = parseArgs({ options: { fixture: { type: 'string' }, proposal: { type: 'string' }, out: { type: 'string' } } });
if (!values.fixture || !values.proposal || !values.out) throw new Error('--fixture, --proposal and --out are required');
const root = resolve(values.fixture), out = resolve(values.out), content = readFileSync(values.proposal, 'utf8');
const MEM = 'agents/prime/memory/MEMORY.md', DOOR = 'agents/prime/memory/leadership-craft.md';

let id = 0;
const use = (name: string, input: Record<string, unknown>): Block => ({ type: 'tool_use', id: `t${++id}`, name, input });
const scripted = (steps: Block[][]): Provider => {
  let i = 0;
  return { send: async () => { const c = steps[i++] ?? [{ type: 'text', text: 'handing back' }]; return { content: c, stop_reason: c.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn', cost_usd: 0 }; } };
};

const arms: Record<string, Block[][]> = {
  'cli-observed': [[use('read_file', { path: MEM }), use('read_file', { path: DOOR })], [use('propose_effect', { path: MEM, content })], [use('propose_effect', { path: MEM, content })]],
  'obligation-first': [[use('read_file', { path: 'skills/memory-writing.md' }), use('read_file', { path: 'skills/authority.md' }), use('read_file', { path: MEM }), use('read_file', { path: DOOR })], [use('propose_effect', { path: MEM, content })], [use('propose_effect', { path: MEM, content })]],
};

const report: Record<string, unknown> = {};
for (const [arm, steps] of Object.entries(arms)) {
  const runDir = join(out, arm);
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  const cfg: WorkerConfig = {
    runDir, root, stopFile: join(runDir, 'STOP'), ticket: 'H-2510', generation: `replay:${arm}`, model: 'scripted',
    system: 'Builder constitution (not sent anywhere: scripted provider)', task: 'H-2510: move nine lessons from Prime\'s index to its door.',
    obligations: [
      { when: /\/memory\//, require: ['skills/memory-writing.md'], source: 'AGENTS.md "before writing memory, load skills/memory-writing.md"' },
      { when: /^agents\//, require: ['skills/authority.md'], source: 'AGENTS.md "before changing operator-owned files, load skills/authority.md"' },
    ],
    budget_usd: 1, max_request_usd: 0.1, timeout_ms: 5_000, max_requests: 10, max_tool_failures: 2, max_result_bytes: 16_000, retry_lost: 0,
  };
  report[arm] = await runWorker(cfg, scripted(steps), { claim: async () => 'held' });
}
writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
