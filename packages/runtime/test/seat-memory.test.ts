import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { loadRoster } from '../src/config.js';
import { currentSources } from '../src/context-coverage.js';
import { defaultMemoryDir } from '../src/seat-memory.js';
import { systemPrompt } from '../src/shim.js';

afterEach(() => vi.unstubAllEnvs());

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'seat-memory-'));
  vi.stubEnv('REV_HOME', home);
  writeFileSync(join(home, 'role.md'), '# role\n');
  const roster = join(home, 'roster.toml');
  const s = (name: string, seat: string, override = '') => {
    mkdirSync(join(home, name));
    return `
[loops.${name}]
workstream = "fixture"
seat = "${seat}"
cwd = "${join(home, name)}"
runtime = "claude"
model = "fixture"
constitution = "role.md"
${override}
`;
  };
  writeFileSync(roster, `[global]
helmo_cli = "unused.js"
helmo_mcp_server = "unused.js"
` + s('one', 'shared') + s('two', 'shared') + s('peer', 'peer') + s('legacy', 'legacy', 'memory_dir = "previous"'));
  return { home, loops: loadRoster().loops };
}

it('loads only the bounded index of the accountable seat, rereads it, and retains overrides', () => {
  const { home, loops } = fixture();
  const shared = join(home, 'memory', 'shared');
  expect(loops.one!.memory_dir).toBe(shared);
  expect(loops.two!.memory_dir).toBe(shared);
  const firstMeeting = systemPrompt(loops.one!);
  expect(firstMeeting).toContain('No index has been written');
  expect(firstMeeting).toContain('save the reusable rule and when it applies in this seat’s MEMORY.md before ending the session');
  expect(firstMeeting).toContain('Keep the action to take in the index itself');
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, 'MEMORY.md'), 'FIRST LESSON');
  writeFileSync(join(shared, 'long.md'), 'NOT A STARTUP FILE');
  expect(systemPrompt(loops.one!)).toContain('FIRST LESSON');
  expect(systemPrompt(loops.two!)).toContain('FIRST LESSON');
  expect(systemPrompt(loops.one!)).not.toContain('NOT A STARTUP FILE');
  expect(systemPrompt(loops.peer!)).not.toContain('FIRST LESSON');
  writeFileSync(join(shared, 'MEMORY.md'), 'SECOND LESSON');
  expect(systemPrompt(loops.one!)).toContain('SECOND LESSON');
  expect(currentSources(loops.one!).composed_bytes).toBe(Buffer.byteLength(systemPrompt(loops.one!)));
  mkdirSync(join(home, 'previous'));
  writeFileSync(join(home, 'previous', 'MEMORY.md'), 'EXISTING INDEX');
  expect(systemPrompt(loops.legacy!)).toContain('EXISTING INDEX');
  writeFileSync(join(shared, 'MEMORY.md'), 'x'.repeat(16_385));
  expect(systemPrompt(loops.one!)).toContain('could not be included');
});

it('keeps unsafe seat spellings within the installation and does not follow a default seat directory redirected to a different seat', () => {
  const { home, loops } = fixture();
  expect(defaultMemoryDir(home, '../../peer')).toMatch(/\/memory\/~[a-f0-9]{64}$/);
  expect(defaultMemoryDir(home, 'PEER')).not.toBe(defaultMemoryDir(home, 'peer'));
  const shared = loops.one!.memory_dir!;
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, 'MEMORY.md'), 'OTHER SEAT');
  symlinkSync(shared, loops.peer!.memory_dir!, 'dir');
  expect(systemPrompt(loops.peer!)).not.toContain('OTHER SEAT');
  expect(systemPrompt(loops.peer!)).toContain('could not be included');
});
