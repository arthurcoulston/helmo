import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { indexClaude } from '../src/context-trace.js';
import { contextAt } from '../src/context-query.js';

// Literal canonical JSON, independent of the reader's normalizer. These are
// logical host identities, not a claim about cache metadata or dispatch.
const digest = (json: string) => createHash('sha256').update(json).digest('hex');
const retained = { role: 'user', content: [{ type: 'text', text: 'kept', cache_control: { type: 'ephemeral' } }] };
const keptHash = digest('{"content":[{"text":"kept","type":"text"}],"role":"user"}');
const summaryHash = digest('{"content":[{"text":"compact summary","type":"text"}],"role":"user"}');
const assistantHash = digest('{"content":[{"text":"old answer","type":"text"},{"text":"continued","type":"text"}],"role":"assistant"}');
function fixture(): Record<string, unknown>[] {
  return [
    { type: 'api-request-blob', hash: keptHash, message: retained },
    { type: 'assistant', uuid: 'a1', message: { id: 'same-response', role: 'assistant', content: [{ type: 'text', text: 'old answer' }] } },
    { type: 'assistant', uuid: 'a2', message: { id: 'same-response', role: 'assistant', content: [{ type: 'text', text: 'continued' }] } },
    { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual' } },
    { type: 'user', uuid: 'summary', isCompactSummary: true, message: { role: 'user', content: 'compact summary' } },
    { type: 'api-request', id: 'resume', keep: 0, tail: [summaryHash, keptHash, assistantHash] },
    { type: 'api-request', id: 'next', base: 'resume', keep: 3, tail: [] },
  ];
}
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('hash-verified Claude transcript recovery', () => {
  it('recovers a compact summary and preserved assistant blocks without a previous-request join', () => {
    const ix = indexClaude(fixture());
    expect(ix.reconstructedFor.get(summaryHash)).toMatchObject({ role: 'user', via: ['summary'], verified_hash: summaryHash });
    expect(ix.reconstructedFor.get(assistantHash)).toMatchObject({ role: 'assistant', via: ['a1', 'a2'], verified_hash: assistantHash });
    expect(ix.recovery).toMatchObject({ resolved: 2, unresolved: 0 });
    expect(ix.summaryText).toBe('compact summary');
  });

  it('rejects rewritten content even at the expected position', () => {
    const entries = fixture();
    (entries[4]!.message as Record<string, unknown>).content = 'a plausible rewritten summary';
    const ix = indexClaude(entries);
    expect(ix.reconstructedFor.has(summaryHash)).toBe(false);
    expect(ix.recovery).toMatchObject({ resolved: 1, unresolved: 1 });
  });

  it('requires calibration against retained native blobs', () => {
    const noBlobs = fixture().slice(1);
    expect(indexClaude(noBlobs).reconstructedFor.size).toBe(0);
    const wrongConvention = fixture();
    wrongConvention[0]!.hash = 'f'.repeat(64);
    expect(indexClaude(wrongConvention).reconstructedFor.size).toBe(0);
  });

  it('does not concatenate separate assistant responses or sidechain content', () => {
    const separate = fixture();
    (separate[2]!.message as Record<string, unknown>).id = 'different-response';
    expect(indexClaude(separate).reconstructedFor.has(assistantHash)).toBe(false);
    const sidechain = fixture();
    sidechain[2]!.isSidechain = true;
    expect(indexClaude(sidechain).reconstructedFor.has(assistantHash)).toBe(false);
  });

  it('shows hash provenance and limits on resumed calls while preserving reconstructed origin', () => {
    const dir = mkdtempSync(join(tmpdir(), 'claude-hash-')); dirs.push(dir);
    const path = join(dir, 'record.jsonl');
    writeFileSync(path, fixture().map(e => JSON.stringify(e)).join('\n') + '\n');
    const answer = contextAt(path, 1, { verbatim: true });
    if ('error' in answer) throw new Error(answer.error);
    expect(answer.parts.map(p => p.role)).toEqual(['user', 'user', 'assistant']);
    expect(answer.parts[0]).toMatchObject({ origin: 'reconstructed', via: ['summary'], payload: [{ type: 'text', text: 'compact summary' }] });
    expect(answer.parts[0]!.caveat).toContain(summaryHash);
    expect(answer.parts[0]!.caveat).toContain('cache_control metadata is omitted and unverified');
    expect(answer.parts[0]!.caveat).toContain('transport dispatch is unproved');
    expect(answer.parts[1]!.origin).toBe('retained');
    expect(answer.parts[2]!.via).toEqual(['a1', 'a2']);
  });
});
