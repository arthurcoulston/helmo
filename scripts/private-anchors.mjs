#!/usr/bin/env node
// Keep an operator's private paths and hosts out of this repository's tree.
//
//   node scripts/private-anchors.mjs            table of unexpected hits; exit 1 on any
//   node scripts/private-anchors.mjs --root D   check another git work tree
//
// Run by `npm test` through scripts/private-anchors.test.mjs, so a commit that
// writes a home directory, a company checkout path or a live operator host into
// a tracked file fails the suite when it is written, not at release review.
//
// SCOPE: tracked files only (`git ls-files`), each read as text; a file holding
// a NUL byte is binary and skipped. Commit messages and history are NOT read:
// the release-time publication review still covers those. Nothing is exempt by
// path, this file and its test included. The patterns below are written in
// escaped form so their own source does not match them, and the test builds
// its fixtures from fragments for the same reason.
//
// FAIL CLOSED: if the tracked file list cannot be read, the check fails.
//
// The rules name SHAPES, never a private value: a home directory, a projects
// checkout, the company checkout's directory name, the company installation
// home names, and the operator's own domains. Anything matching one is a hit.
//
// ALLOWLIST: a hit is accepted only when ALLOW names its rule and file and the
// file's hit count for that rule equals the count recorded there. Entries hold
// counts, not the matched text, so the allowlist publishes nothing either. A
// new hit in an allowed file changes its count and fails; so does a stale
// entry, so the list cannot outlive the text it excuses. To accept a new hit,
// change the count and say why in the group's reason.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RULES = [
  { id: 'home-path', what: 'a macOS home directory', re: /\/Users\/[^\/\s'"`)]+/g },
  { id: 'projects-path', what: 'a checkout under ~/projects', re: /~\/projects\/[A-Za-z0-9._-]*/g },
  { id: 'company-path', what: "the company checkout's directory", re: /good-plumb\//g },
  { id: 'company-home', what: 'a company installation home', re: /\.(?:helmo|helmo-roadmap|rev)-gp\b/g },
  { id: 'operator-host', what: "a host on the operator's own domain", re: /\b(?:[a-z0-9-]+\.)*arthurcoulston\.com\b/gi },
  { id: 'company-host', what: "a host on the company's domain", re: /\b(?:[a-z0-9-]+\.)*goodplumb\.ai\b/gi },
];

// Each group: one rule, one reason, and the files it excuses with their
// expected hit counts.
export const ALLOW = [
  {
    rule: 'company-home',
    reason: 'The -gp installation family is shipped behavior: gp-rev pins its home, and the label code maps those home names to dev.*.gp. These are the product, its tests and its dev notes, published since v2.0.0.',
    files: {
      'packages/roadmap/test/alias-set.test.ts': 1,
      'packages/roadmap/test/install.test.ts': 2,
      'packages/runtime/DEV.md': 5,
      'packages/runtime/bin/gp-rev.js': 1,
      'packages/runtime/scripts/stamp-build.mjs': 1,
      'packages/runtime/src/cli.ts': 1,
      'packages/runtime/src/service.ts': 4,
      'packages/runtime/test/cli.test.ts': 5,
      'packages/runtime/test/service.test.ts': 3,
      'packages/work/test/alias-set.test.ts': 1,
      'packages/work/test/install.test.ts': 2,
    },
  },
  {
    rule: 'home-path',
    reason: 'Synthetic test fixtures and one elided dev-note path, with placeholder user names; no real home directory. Published since v2.0.0.',
    files: {
      'packages/runtime/DEV.md': 1,
      'packages/runtime/test/build.test.ts': 2,
      'packages/runtime/test/context-query.test.ts': 2,
      'packages/runtime/test/sentinels.test.ts': 4,
      'packages/runtime/test/service.test.ts': 3,
      'packages/runtime/test/summon-trace.test.ts': 1,
      'packages/work/test/state-surfaces.test.ts': 1,
      'packages/work/test/support/served-record.ts': 2,
    },
  },
  {
    rule: 'projects-path',
    reason: 'Placeholder checkouts in the example roster, and dev notes naming sibling repositories by their conventional checkout name; no company location. Published since v2.0.0.',
    files: {
      'UI.md': 1,
      'packages/runtime/DEV.md': 1,
      'packages/runtime/examples/roster.toml': 2,
      'packages/work/DEV.md': 2,
    },
  },
];

const key = (rule, file) => `${rule}\u0000${file}`;

export function trackedFiles(root) {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  const files = out.split('\0').filter(Boolean);
  if (files.length === 0) throw new Error(`no tracked files under ${root}`);
  return files;
}

// Every hit in the tracked tree: { rule, file, line, text }.
export function findHits(root) {
  const hits = [];
  for (const file of trackedFiles(root)) {
    let buf;
    try { buf = readFileSync(join(root, file)); } catch { continue; } // deleted in the work tree
    if (buf.includes(0)) continue;
    const lines = buf.toString('utf8').split('\n');
    lines.forEach((text, i) => {
      for (const r of RULES) {
        for (const m of text.matchAll(r.re)) hits.push({ rule: r.id, file, line: i + 1, match: m[0] });
      }
    });
  }
  return hits;
}

// Compare hits with the allowlist. Returns { unexpected, mismatched, stale }.
export function check(root, allow = ALLOW) {
  const hits = findHits(root);
  const counts = new Map();
  for (const h of hits) counts.set(key(h.rule, h.file), (counts.get(key(h.rule, h.file)) ?? 0) + 1);
  const expected = new Map();
  for (const g of allow) for (const [file, n] of Object.entries(g.files)) expected.set(key(g.rule, file), n);

  const unexpected = hits.filter((h) => !expected.has(key(h.rule, h.file)));
  const mismatched = [];
  const stale = [];
  for (const [k, n] of expected) {
    const [rule, file] = k.split('\u0000');
    const got = counts.get(k) ?? 0;
    if (got === 0) stale.push({ rule, file, expected: n });
    else if (got !== n) mismatched.push({ rule, file, expected: n, found: got, hits: hits.filter((h) => key(h.rule, h.file) === k) });
  }
  return { unexpected, mismatched, stale };
}

export function report({ unexpected, mismatched, stale }) {
  const out = [];
  for (const h of unexpected) {
    const r = RULES.find((x) => x.id === h.rule);
    out.push(`${h.file}:${h.line}: ${h.rule} (${r.what}): ${h.match}`);
  }
  for (const m of mismatched) {
    out.push(`${m.file}: ${m.rule} allowed ${m.expected}, found ${m.found}:`);
    for (const h of m.hits) out.push(`  ${h.file}:${h.line}: ${h.match}`);
  }
  for (const s of stale) out.push(`${s.file}: ${s.rule} allowed ${s.expected}, found 0 (stale allowlist entry; remove it)`);
  return out.join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const i = process.argv.indexOf('--root');
  const root = i > 0 ? process.argv[i + 1] : dirname(dirname(fileURLToPath(import.meta.url)));
  const result = check(root);
  const text = report(result);
  if (text) {
    console.error(`Private anchors in the tracked tree (see scripts/private-anchors.mjs):\n${text}`);
    process.exit(1);
  }
  console.log('private anchors: clean');
}
