import { afterAll, describe, expect, it } from 'vitest';
import { ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// H-2531. Every stdio entry serves both MCP eras from one process: a client
// that opens with a 2025-11-25 `initialize` and a client that opens with a
// 2026-07-28 `server/discover` and stamps each request's `_meta`. Before this
// the entries were connected by hand on the v1 SDK, answered only the first,
// and stayed reachable only because Claude Code and Codex both fall back on
// the -32601 a legacy server gives `server/discover` (H-2524).
//
// The frames are written raw rather than through the SDK client, because the
// claim is about what is on the wire: a client of the other SDK, or a client
// update, sees these bytes and nothing else.

const repo = fileURLToPath(new URL('..', import.meta.url));
const roadmapRepo = fileURLToPath(new URL('../../roadmap/', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'helmo-eras-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const MODERN = '2026-07-28';
const LEGACY = '2025-11-25';
const envelope = {
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientInfo': { name: 'eras-test', version: '0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};
// U+2028, U+2029, NEL and a lone surrogate: legal in a JSON string, and each
// one a character some JSON-to-JS path has choked on (H-2524). The call must
// answer, never hang. The separators come back as sent; the lone surrogate,
// which no UTF-8 text can hold, comes back as U+FFFD — exactly as the v1
// release 0d62587 returned it, so the era change moved nothing here.
const STORED = 'a\u2028b\u2029c\u0085d\ufffde';
const EXOTIC = 'a\u2028b\u2029c\u0085d\ud800e';
const actor = { name: 'eras-test', kind: 'agent', model: 'test', version: '0' };

type Frame = { id?: number; result?: Record<string, unknown>; error?: { code: number; message: string } };

/** One stdio entry, spoken to in raw JSON lines. */
class Raw {
  private child: ChildProcess;
  private buffer = '';
  private waiting = new Map<number, (f: Frame) => void>();
  private next = 1;

  constructor(cwd: string, entry: string, home: string) {
    const env = { ...process.env } as Record<string, string>;
    for (const k of Object.keys(env)) if (/^(HELMO_|ROADMAP_|REV_)/.test(k)) delete env[k];
    mkdirSync(join(home, 'work'), { recursive: true });
    mkdirSync(join(home, 'roadmap'), { recursive: true });
    this.child = spawn(process.execPath, ['--import', 'tsx', entry], {
      cwd,
      env: { ...env, HELMO_HOME: join(home, 'work'), ROADMAP_HOME: join(home, 'roadmap'), HELMO_ACTOR: JSON.stringify(actor) },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.child.stdout!.on('data', (d: Buffer) => {
      this.buffer += d.toString('utf8');
      let nl: number;
      while ((nl = this.buffer.indexOf('\n')) >= 0) {
        const frame = JSON.parse(this.buffer.slice(0, nl)) as Frame;
        this.buffer = this.buffer.slice(nl + 1);
        if (frame.id !== undefined) this.waiting.get(frame.id)?.(frame);
      }
    });
  }

  request(method: string, params: Record<string, unknown>): Promise<Frame> {
    const id = this.next++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`${method} got no reply in 20s`)), 20_000);
      this.waiting.set(id, (f) => { clearTimeout(timer); res(f); });
      this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  notify(method: string): void {
    this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  }

  close(): void {
    this.child.stdin!.end();
    this.child.kill();
  }
}

async function legacy(cwd: string, entry: string): Promise<Raw> {
  const raw = new Raw(cwd, entry, mkdtempSync(join(dir, 'legacy-')));
  const init = await raw.request('initialize', { protocolVersion: LEGACY, capabilities: {}, clientInfo: { name: 'eras-test', version: '0' } });
  expect(init.error).toBeUndefined();
  expect(init.result!['protocolVersion']).toBe(LEGACY);
  raw.notify('notifications/initialized');
  return raw;
}

async function modern(cwd: string, entry: string): Promise<Raw> {
  const raw = new Raw(cwd, entry, mkdtempSync(join(dir, 'modern-')));
  const discovered = await raw.request('server/discover', { _meta: envelope });
  expect(discovered.error).toBeUndefined();
  expect(discovered.result!['supportedVersions']).toContain(MODERN);
  return raw;
}

type Tool = { name: string; inputSchema: { properties?: Record<string, unknown> } };
const surface = (f: Frame) =>
  Object.fromEntries((f.result!['tools'] as Tool[]).map((t) => [t.name, Object.keys(t.inputSchema.properties ?? {}).sort()]));
const text = (f: Frame) => JSON.parse(((f.result!['content'] as { text: string }[])[0]!).text) as { result: Record<string, unknown> };

const entries = [
  { name: 'work', cwd: repo, entry: 'src/server.ts', create: 'helmo_create_ticket' },
  { name: 'unified', cwd: repo, entry: 'src/unified-server.ts', create: 'helmo_create_ticket' },
  { name: 'roadmap', cwd: roadmapRepo, entry: 'src/server.ts', create: 'roadmap_add_project' },
] as const;

/** Write the exotic text through the entry and read it back by id. */
async function roundTrip(raw: Raw, which: (typeof entries)[number]['name'], meta: Record<string, unknown>): Promise<string> {
  const call = (name: string, args: Record<string, unknown>) => raw.request('tools/call', { name, arguments: args, ...meta });
  if (which === 'roadmap') {
    const added = await call('roadmap_add_project', { title: 'eras', body: EXOTIC });
    expect(added.result!['isError']).toBeFalsy();
    const id = JSON.stringify(text(added)).match(/R-\d+/)![0];
    const got = text(await call('roadmap_get_project', { project_id: id }));
    return (got.result['project'] as { body: string } | undefined)?.body ?? (got.result['body'] as string);
  }
  const created = await call('helmo_create_ticket', { title: 'eras', body: EXOTIC, workstream: 'w', type: 'build' });
  expect(created.result!['isError']).toBeFalsy();
  const id = text(created).result['id'] as string;
  return text(await call('helmo_get_ticket', { ticket_id: id })).result['body'] as string;
}

describe('every stdio entry serves both MCP eras (H-2531)', () => {
  for (const e of entries) {
    describe(e.name, () => {
      it('answers a 2025-11-25 initialize and a 2026-07-28 server/discover with the same tools', async () => {
        const old = await legacy(e.cwd, e.entry);
        const now = await modern(e.cwd, e.entry);
        try {
          const before = surface(await old.request('tools/list', {}));
          const after = surface(await now.request('tools/list', { _meta: envelope }));
          // COMPATIBILITY.md: tool names and argument keys do not change
          // with the era a client speaks.
          expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
          expect(after).toEqual(before);
          expect(Object.keys(before)).toContain(e.create);
        } finally {
          old.close();
          now.close();
        }
      }, 60_000);

      it('round-trips U+2028, U+2029, NEL and a lone surrogate in both eras', async () => {
        const old = await legacy(e.cwd, e.entry);
        const now = await modern(e.cwd, e.entry);
        try {
          expect(await roundTrip(old, e.name, {})).toBe(STORED);
          expect(await roundTrip(now, e.name, { _meta: envelope })).toBe(STORED);
        } finally {
          old.close();
          now.close();
        }
      }, 60_000);

      it('still gives a claim-less server/discover the -32601 a legacy-fallback client expects', async () => {
        const raw = new Raw(e.cwd, e.entry, mkdtempSync(join(dir, 'probe-')));
        try {
          expect((await raw.request('server/discover', {})).error?.code).toBe(-32601);
        } finally {
          raw.close();
        }
      }, 30_000);
    });
  }
});
