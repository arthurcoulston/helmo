import { expect, it } from 'vitest';
import { parseClaudeEvents, spawnSession } from '../src/shim.js';
import { sessionActivity } from '../src/session-activity.js';
import type { Runtime } from '../src/types.js';

it('recognizes complete split events without treating diagnostics, init, and truncated lines as activity', () => {
  let active = 0;
  const feed = sessionActivity('claude', () => active++);
  for (const chunk of ['{bad\n{"type":"system","subtype":"init"}\n{"type":"stream',
    '_event"}\nplain text\n{"type":"tool_progress"}\n{"type":"assistant"}']) feed(Buffer.from(chunk));
  expect(active).toBe(2);
  feed(Buffer.from('\n'));
  expect(active).toBe(3);
});

it('reads Claude usage and result from the final record, and init ID even if interrupted', () => {
  const init = '{"type":"system","subtype":"init","session_id":"session"}\n';
  const assistant = '{"type":"assistant","total_cost_usd":1234}\n';
  expect(parseClaudeEvents(init + assistant)).toEqual({ sessionId: 'session', result: undefined });
  expect(parseClaudeEvents(init + assistant + '{"type":"result","api_error_status":529,"total_cost_usd":0.13}'))
    .toMatchObject({ sessionId: 'session', result: { api_error_status: 529, total_cost_usd: 0.13 } });
});

const run = (script: string, runtime: Runtime, timeoutMs?: number) => spawnSession(process.execPath, ['-e', script], {
  cwd: process.cwd(), env: process.env, inactivity: { runtime, seconds: 0.8 }, timeoutMs,
});

it('does not let stdout diagnostics or stderr with event-shaped data mask silence, and escalates TERM to KILL', async () => {
  const result = await run(`
    process.on('SIGTERM', () => {});
    setInterval(() => {
      console.log('waiting');
      console.error('{"type":"item.updated","item":{}}');
    }, 100);
  `, 'codex');
  expect(result).toMatchObject({ inactive: true, timedOut: false, signal: 'SIGKILL', groupStopped: true });
  expect(() => process.kill(-result.pid!, 0)).toThrow();
});

it.each([
  ['claude', '{"type":"stream_event","event":{"type":"content_block_delta"}}'],
  ['codex', '{"type":"item.updated","item":{"type":"command_execution"}}'],
] as const)('lets %s progress refresh the timer beyond one full interval', async (runtime, activity) => {
  const result = await run(`
    let count = 0;
    const timer = setInterval(() => {
      console.log(${JSON.stringify(activity)});
      if (++count === 7) clearInterval(timer);
    }, 160);
  `, runtime);
  expect(result).toMatchObject({ status: 0, inactive: false, timedOut: false });
});

it('never extends the independent wall-clock deadline', async () => {
  const result = await run("setInterval(() => console.log('rev-mock-activity'), 80)", 'mock', 1200);
  expect(result).toMatchObject({ inactive: false, timedOut: true, signal: 'SIGTERM' });
});
