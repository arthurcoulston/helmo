// The execution-policy half of R-57: not what a session is given, but what
// the machine will actually DO when that session acts.
//
// `required-context.ts` owns the delivery contract — the bodies a launch owes
// a seat. This module owns the other half the commissioning body asks for:
// effective policy at the actual cwd and execution boundary, resolved rather
// than assumed. Three axes, each with a measured incident behind it:
// authorship (H-3898: 70 off-contract author records among 4,652 commits
// across nine repos, three seats and two months), memory destination (H-3899:
// a switch that read as closed for 65 days and applied to no seat session),
// and capability write scope (H-3900: two tools a loop can never exercise,
// offered to one on every call it made).
//
// All three were enforced before any but the first was visible. H-3933's own
// closing review found the last two backend-only — proved at the real boundary,
// stated nowhere a reader could see — which is the H-3896 lesson one layer up:
// an enforcement nobody can see is indistinguishable from one that is not
// there.
//
// Why a module and not two lines in the shim. The two lines are the easy half.
// The hard half is that an authorship rule has three ways to be silently
// wrong — the identity resolves to something nobody intended, it resolves at a
// directory the seat does not actually write to, or it does not resolve at all
// and the launcher invents one — and none of them is visible from the env var
// alone. So the resolution is a record with states, the surface shows it, and
// the pin is a projection of it.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writableDestination } from './config.js';
import { LoopConfig } from './types.js';

/** This derivation's own version, so a reading can say WHICH rule produced
 *  it. Bump it when a state's meaning changes, not when a message is
 *  reworded: a receipt naming the old version is not evidence about a new
 *  rule. */
export const EXECUTION_POLICY_VERSION = 'execution-policy/1';

/** The domain this runtime stamps on a seat's committer identity. Exported
 *  because it is also the thing to look FOR in the author field: the
 *  convention leaking across is the H-3898 defect, and one spelling of it
 *  keeps the pin and the detector from drifting apart. */
export const SEAT_EMAIL_DOMAIN = 'crew.local';

/** One git identity field, as git itself resolves it at a directory.
 *
 *  `origins` is every config file that sets it, in git's own precedence order,
 *  so the effective value is the LAST. Keeping the whole list is the point: a
 *  repo-local override is invisible in the resolved value, and "whose config
 *  said this" is the first question asked of an attribution nobody expected.
 *
 *  `state` separates readings that fail for unrelated reasons:
 *  `resolved` — exactly one origin sets it.
 *  `overridden` — several do; git's answer stands and both readings are shown.
 *  `seat_identity` — the effective value is a seat's own runtime identity.
 *    In the committer field that is correct and expected. In the AUTHOR field
 *    it is this runtime's convention written into git config, which is the
 *    H-3898 defect at rest rather than passed on a command line.
 *  `unset` — git resolves nothing, so there is no attribution to pin.
 *  `unresolvable` — the directory does not exist, or git could not be run
 *    there. Distinct from `unset`, because one is a configuration a reader can
 *    fix and the other is a question that was never answered. */
export interface IdentityField {
  value: string | null;
  origins: string[];
  state: 'resolved' | 'overridden' | 'seat_identity' | 'unset' | 'unresolvable';
}

/** Who a commit made by this seat's session will be attributed to, and who
 *  the launcher can actually hold that to.
 *
 *  Two fields and not one, because they answer different questions and git
 *  keeps them apart for the same reason. COMMITTER is "who made this commit",
 *  pinned to the seat so `git log --committer=mason` answers in any repo
 *  without depending on an agent having read an instruction. AUTHOR is "whose
 *  work this is", left to the machine's own identity because Arthur stays
 *  responsible for the work (H-787). */
export interface AuthorshipPolicy {
  /** The cwd as the roster spells it, after `~` expansion. */
  cwd: string;
  /** Where that cwd actually writes, symlinks resolved, and the git directory
   *  whose index it commits through. `git_dir` null means the cwd is not in a
   *  repository at all: no commit can be made from it, which is why the
   *  identity fields read `unresolvable` rather than `unset`. */
  real: string;
  git_dir: string | null;
  author: {
    name: IdentityField;
    email: IdentityField;
    /** Whether the launcher pins this, making it undisplaceable by a
     *  session's own `git -c user.name=` — which outranks nothing but the
     *  author field, and is exactly how the incident happened. False means
     *  the field is left to whatever the session does, and the states above
     *  say why. */
    enforced: boolean;
  };
  committer: { name: string; email: string; enforced: boolean };
  /** Why nothing could be resolved, when nothing could. An UNKNOWN policy and
   *  a policy that demands nothing must never read the same. */
  unknown: string | null;
  derivation: string;
}

/** `--show-origin` lines for `user.name` and `user.email` at one directory, or
 *  null when git could not answer at all — a missing directory, a
 *  non-repository, a git that is not installed. Null and empty are different
 *  answers and the states keep them apart.
 *
 *  Injectable so the tests can state a configuration instead of building nine
 *  repositories to reach nine states. */
export interface GitIdentityLines {
  name: string[];
  email: string[];
}
export type GitConfigReader = (cwd: string) => GitIdentityLines | null;

/** One spawn per directory, both fields, and memoized for the reader's own
 *  lifetime.
 *
 *  Both of those are for the Team surface, which polls: a field at a time
 *  across fourteen seats is twenty-eight process spawns on a route measured in
 *  tens of milliseconds, and the ten crew seats share one repository, so the
 *  same answer would be fetched ten times. The cache is per reader and not
 *  per module, so one document is internally consistent and the next poll
 *  sees a config edit — a process-lifetime cache on a long-running view is how
 *  a surface goes on reporting a setting that changed hours ago. */
export function gitConfigReader(): GitConfigReader {
  const seen = new Map<string, GitIdentityLines | null>();
  return (cwd) => {
    if (seen.has(cwd)) return seen.get(cwd)!;
    let lines: GitIdentityLines | null;
    try {
      const out = execFileSync('git', ['-C', cwd, 'config', '--show-origin', '--get-regexp', '^user\\.(name|email)$'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      lines = { name: [], email: [] };
      for (const line of out.split('\n')) {
        // `<origin>\tuser.name <value>` — the key is joined to the value by a
        // space, which is why the regexp form needs unpicking that --get-all
        // does not. A line whose key this function did not ask for is dropped
        // rather than guessed at.
        const tab = line.indexOf('\t');
        if (tab < 0) continue;
        const origin = line.slice(0, tab), rest = line.slice(tab + 1);
        const space = rest.indexOf(' ');
        if (space < 0) continue;
        const key = rest.slice(0, space), value = rest.slice(space + 1);
        if (key === 'user.name') lines.name.push(`${origin}\t${value}`);
        else if (key === 'user.email') lines.email.push(`${origin}\t${value}`);
      }
    } catch (e) {
      // `--get-regexp` exits 1 when nothing matches and 128 when it could not
      // read a configuration at all — a gitfile pointing nowhere, a
      // permission wall, a directory that is gone. Read off the status, not
      // off the fact that it threw: treating every throw as "git could not
      // answer" turns a machine with no identity configured into a question
      // nobody asked, and the two states have different remedies.
      const status = (e as { status?: number }).status;
      lines = status === 1 ? { name: [], email: [] } : null;
    }
    seen.set(cwd, lines);
    return lines;
  };
}

/** `--show-origin` writes `<origin>\t<value>`, and a value may itself contain
 *  a tab, so the split is on the FIRST one only. A line with no tab is not a
 *  reading this function will guess at: it is dropped, and dropping every line
 *  reads as `unset`, which is the honest answer to output nobody can parse. */
function parseOrigins(lines: string[]): { origins: string[]; values: string[] } {
  const origins: string[] = [], values: string[] = [];
  for (const line of lines) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    origins.push(line.slice(0, tab));
    values.push(line.slice(tab + 1));
  }
  return { origins, values };
}

function identityField(lines: string[] | null, field: 'name' | 'email'): IdentityField {
  if (lines === null) return { value: null, origins: [], state: 'unresolvable' };
  const { origins, values } = parseOrigins(lines);
  if (values.length === 0) return { value: null, origins: [], state: 'unset' };
  const value = values[values.length - 1]!;
  // Checked before `overridden`, because a seat identity that arrived through
  // an override is still a seat identity, and that is the finding worth
  // reporting. Only the email carries the domain; a name is a person's name in
  // both fields and nothing about it discriminates.
  if (field === 'email' && value.endsWith(`@${SEAT_EMAIL_DOMAIN}`)) return { value, origins, state: 'seat_identity' };
  return { value, origins, state: origins.length > 1 ? 'overridden' : 'resolved' };
}

/** The authorship policy in force for one seat, read where it actually
 *  writes.
 *
 *  Read at `real` and not at `l.cwd`: a seat whose cwd is a symlink into
 *  another checkout commits through that checkout's config, and asking the
 *  spelled path is how a reader concludes the wrong repository's identity
 *  governs (the shape H-3899 found on the memory axis, which is the same
 *  mistake on a different file). */
export function authorshipPolicy(l: LoopConfig, read: GitConfigReader = gitConfigReader()): AuthorshipPolicy {
  let dest: { real: string; gitDir: string | null };
  try {
    dest = writableDestination(l.cwd);
  } catch (e) {
    // A cwd that cannot even be resolved to a real path — a broken symlink, a
    // permission wall — is reported as unknown rather than guessed at from
    // the spelling.
    return {
      cwd: l.cwd,
      real: l.cwd,
      git_dir: null,
      author: { name: unresolvable(), email: unresolvable(), enforced: false },
      committer: committerFor(l),
      unknown: `cwd '${l.cwd}' could not be resolved: ${e instanceof Error ? e.message : String(e)}`,
      derivation: EXECUTION_POLICY_VERSION,
    };
  }
  const lines = read(dest.real);
  const name = identityField(lines && lines.name, 'name');
  const email = identityField(lines && lines.email, 'email');
  // Pinned only when BOTH halves resolve to a value. Git takes the two fields
  // together, and pinning one of them leaves the other to whatever the
  // session does — a half-pin that reads on the surface as enforcement is
  // worse than an honest unpinned state. `seat_identity` and `overridden`
  // still carry a value and are still pinned: the pin's job is to stop the
  // session displacing what the machine says, not to correct the machine.
  const resolved = name.value !== null && email.value !== null;
  return {
    cwd: l.cwd,
    real: dest.real,
    git_dir: dest.gitDir,
    author: { name, email, enforced: resolved },
    committer: committerFor(l),
    // Deliberately NOT keyed on `git_dir`. A cwd outside any repository is
    // worth reporting and is reported — in `git_dir` — but it is not an
    // authorship unknown: git still resolves the machine's identity there, a
    // session that commits somewhere else carries it, and calling that
    // "unknown" would put an amber alert on seats whose policy is in fact in
    // force.
    unknown: resolved
      ? null
      // A configuration git itself cannot read — a gitfile pointing nowhere, a
      // permission wall — is a different answer from one with no identity set,
      // and saying "git resolves no user.name" there sends a reader to edit a
      // file that would not be read either.
      : lines === null
        ? `git could not read a configuration at '${dest.real}', so no identity could be resolved to pin.`
        : `git resolves no ${name.value === null ? 'user.name' : 'user.email'} at '${dest.real}', so the launcher has no identity to pin and will not invent one.`,
    derivation: EXECUTION_POLICY_VERSION,
  };
}

function unresolvable(): IdentityField {
  return { value: null, origins: [], state: 'unresolvable' };
}

function committerFor(l: LoopConfig): AuthorshipPolicy['committer'] {
  return { name: l.name, email: `${l.name}@${SEAT_EMAIL_DOMAIN}`, enforced: true };
}

/** The environment the launcher sets to hold the policy above — a projection
 *  of the record, never a second derivation of it.
 *
 *  `GIT_AUTHOR_*` is here for one reason: `GIT_COMMITTER_*` already outranks
 *  `git -c user.name=`, which is precisely why that command lands on the
 *  AUTHOR instead and silently replaces Arthur in the one field nothing
 *  queries. With both pinned, the observed command changes neither. An
 *  explicit `--author=` still wins — correctly, because `git am` and
 *  `git cherry-pick` have to preserve an outside contributor's author — so
 *  the audit over the resulting field is this pin's pair, not its substitute.
 *
 *  Returns no keys at all when the policy did not resolve. An invented
 *  identity is how eight commits came to read "Arthur Coulston" with an
 *  address every name-based check reads as correct. */
export function authorshipEnv(p: AuthorshipPolicy): Record<string, string> {
  const env: Record<string, string> = {
    GIT_COMMITTER_NAME: p.committer.name,
    GIT_COMMITTER_EMAIL: p.committer.email,
  };
  if (p.author.enforced) {
    env['GIT_AUTHOR_NAME'] = p.author.name.value!;
    env['GIT_AUTHOR_EMAIL'] = p.author.email.value!;
  }
  return env;
}

// ---------------------------------------------------------------------------
// The memory-destination axis (H-3899, R-56 item A1)
// ---------------------------------------------------------------------------

/** The host variable that closes its own memory channel, named once so the
 *  launcher's env and this record cannot name different switches. */
export const AUTO_MEMORY_VARIABLE = 'CLAUDE_CODE_DISABLE_AUTO_MEMORY';

/** Where the host would read a project setting at a cwd. The host reads these
 *  FROM THE SESSION'S OWN CWD ONLY — there is no walk up to the repo root —
 *  while it derives the memory directory FROM the repo root, and that
 *  two-root mismatch is the whole of H-3899: a switch sitting at a repo root
 *  read as closed for 65 days and applied to no seat session. */
const SETTINGS_FILES = ['settings.json', 'settings.local.json'];

/** What the host reads at one cwd.
 *
 *  `closed` — a settings file there sets `autoMemoryEnabled` false.
 *  `open` — one sets it to something else, which includes a truthy string: a
 *    value that is not the boolean `false` does not close the channel, and
 *    reading it as "set, therefore handled" is how a configuration passes a
 *    check while the host ignores it.
 *  `unset` — a settings file is there and is silent on the key.
 *  `absent` — no settings file at this cwd at all.
 *  `unreadable` — a file nobody can parse, which outranks a close: what the
 *    host read is not knowable, and the honest answer is not green.
 *  `no_cwd` — the directory does not exist, so nothing was read. */
export type AutoMemoryState = 'closed' | 'open' | 'unset' | 'absent' | 'unreadable' | 'no_cwd';

export interface AutoMemorySetting {
  /** Whatever the effective settings file put under the key — `unknown` and not
   *  `boolean`, because a value that is not the boolean `false` is exactly what
   *  the `open` state is for, and a type claiming otherwise invites a consumer
   *  to trust it as a switch. The STATE is the contract; this is shown so the
   *  configuration can be inspected. */
  value: unknown;
  /** Every settings file that SETS the key, in the host's own precedence
   *  order — the effective one is the LAST. Kept whole for the reason the
   *  authorship origins are: an untracked `settings.local.json` that re-opens
   *  the channel is invisible in the effective value, and no commit shows it.
   *  The merge is BY KEY, so a local file silent on the key does not undo a
   *  project file that closes it. */
  origins: string[];
  state: AutoMemoryState;
  note: string;
}

/** Injectable for the same reason `GitConfigReader` is: stating a
 *  configuration beats building nine directories to reach six states. */
export type SettingsReader = (path: string) => string | null;

function settingsReader(): SettingsReader {
  return (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  };
}

export function autoMemorySetting(dir: string, read: SettingsReader = settingsReader()): AutoMemorySetting {
  if (!existsSync(dir)) return { value: null, origins: [], state: 'no_cwd', note: `${dir} does not exist, so nothing was read there.` };
  const origins: string[] = [];
  let value: unknown = null;
  let present = false;
  for (const name of SETTINGS_FILES) {
    const file = join(dir, '.claude', name);
    const text = read(file);
    if (text === null) continue;
    present = true;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      return {
        value: null,
        origins,
        state: 'unreadable',
        note: `${file} is not valid JSON, so what the host read there is unknown: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
    if (parsed !== null && typeof parsed === 'object' && Object.hasOwn(parsed as object, 'autoMemoryEnabled')) {
      value = (parsed as { autoMemoryEnabled: unknown }).autoMemoryEnabled;
      origins.push(file);
    }
  }
  if (origins.length && value === false) {
    return { value, origins, state: 'closed', note: `autoMemoryEnabled is false in ${origins[origins.length - 1]}, so the host offers a session started here no memory directory of its own.` };
  }
  if (origins.length) {
    return { value, origins, state: 'open', note: `${origins[origins.length - 1]} sets autoMemoryEnabled to ${JSON.stringify(value)}, which is not false, so the host still offers its own directory.` };
  }
  if (present) return { value, origins, state: 'unset', note: `a settings file at ${dir} does not set autoMemoryEnabled.` };
  return { value, origins, state: 'absent', note: `no .claude/settings.json at ${dir}, and the host does not walk up to the repo root to find one.` };
}

/** Where a session at this seat is told to write durable learning, and by
 *  what.
 *
 *  Two readings and not one, because the two entry routes are closed by
 *  different things and only one of them ships with a release. `launched` is
 *  every session THIS launcher starts, closed by the env override regardless
 *  of cwd. `unlaunched` is a desk session or a summon, which no launcher
 *  starts and which only the cwd's own project setting can close. A seat can
 *  be closed on one and open on the other, and reporting a single boolean is
 *  how 65 days of seat sessions read as covered. */
export interface MemoryPolicy {
  cwd: string;
  real: string;
  project_setting: AutoMemorySetting;
  /** The launcher's own override — the record, of which the env the shim sets
   *  is a projection. */
  launcher: { variable: string; value: string };
  launched: 'closed' | 'open';
  unlaunched: 'closed' | 'open' | 'unknown';
  unknown: string | null;
  derivation: string;
}

/** Read at `real` and not at `l.cwd`, for the reason `authorshipPolicy` is: a
 *  cwd that is a symlink into another checkout reads that checkout's settings,
 *  and asking the spelled path is how a reader concludes the wrong directory's
 *  configuration governs. */
export function memoryPolicy(l: LoopConfig, read: SettingsReader = settingsReader()): MemoryPolicy {
  let real = l.cwd;
  let unknown: string | null = null;
  try {
    real = writableDestination(l.cwd).real;
  } catch (e) {
    unknown = `cwd '${l.cwd}' could not be resolved, so the project setting the host would read there is unknown: ${e instanceof Error ? e.message : String(e)}`;
  }
  const setting = unknown === null
    ? autoMemorySetting(real, read)
    : { value: null, origins: [], state: 'no_cwd' as AutoMemoryState, note: unknown };
  // The launcher's value, not a restatement of it: `memoryEnv` projects this
  // field, so removing the override moves this reading rather than leaving the
  // surface claiming a closure that no longer happens.
  const launcher = { variable: AUTO_MEMORY_VARIABLE, value: '1' };
  return {
    cwd: l.cwd,
    real,
    project_setting: setting,
    launcher,
    launched: launcher.value === '1' ? 'closed' : 'open',
    unlaunched: setting.state === 'closed' ? 'closed'
      : setting.state === 'open' || setting.state === 'unset' || setting.state === 'absent' ? 'open'
      : 'unknown',
    unknown,
    derivation: EXECUTION_POLICY_VERSION,
  };
}

/** The environment the launcher sets to hold the policy above — a projection
 *  of the record, never a second derivation of it.
 *
 *  Set for every runtime rather than the claude path alone: a claude-named
 *  variable is inert in a codex session, and a seat whose choices rotate
 *  between runtimes would otherwise be covered or not depending on which route
 *  woke it. */
export function memoryEnv(p: MemoryPolicy): Record<string, string> {
  return { [p.launcher.variable]: p.launcher.value };
}

// ---------------------------------------------------------------------------
// The capability-scope axis (H-3900, R-56 item B3)
// ---------------------------------------------------------------------------

/** What the work record withholds from one session identity, as the work
 *  record itself declares it (`packages/work/src/loop-capabilities.ts`).
 *
 *  A reader and not an import: the runtime talks to the work record over a
 *  process boundary (R-47 C1), so the composed app — which already loads both
 *  — passes this in. A runtime-only view has no work record to ask and gets
 *  `unknown`, which is the accurate state rather than a guess. */
export type LoopCapabilityReader = (session: string) => {
  unattended: boolean;
  withheld: { tool: string; because: string }[];
  derivation: string;
} | null;

export interface CapabilityPolicy {
  /** The bound identity this seat's loop iterations carry. The server reads
   *  this stamp alone — `kind` stays the caller's to state, which is how the
   *  answer gate was shed before H-3612 — so the stamp is the whole question. */
  session: string;
  state: 'resolved' | 'unknown';
  unattended: boolean | null;
  withheld: { tool: string; because: string }[];
  unknown: string | null;
  derivation: string | null;
}

export function capabilityPolicy(session: string, read?: LoopCapabilityReader): CapabilityPolicy {
  const unresolved = (why: string): CapabilityPolicy => ({ session, state: 'unknown', unattended: null, withheld: [], unknown: why, derivation: null });
  if (!read) return unresolved('this surface is served without the work record, so what it withholds from this identity cannot be read here.');
  let reading: ReturnType<LoopCapabilityReader>;
  try {
    reading = read(session);
  } catch (e) {
    return unresolved(`the work record could not answer what it withholds from '${session}': ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!reading) return unresolved(`the work record this installation is configured against does not declare a capability scope, so nothing here can say what it withholds from '${session}'.`);
  return { session, state: 'resolved', unattended: reading.unattended, withheld: reading.withheld, unknown: null, derivation: reading.derivation };
}
