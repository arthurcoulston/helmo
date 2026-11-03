// The execution-policy half of R-57: not what a session is given, but what
// the machine will actually DO when that session acts.
//
// `required-context.ts` owns the delivery contract — the bodies a launch owes
// a seat. This module owns the other half the commissioning body asks for:
// effective policy at the actual cwd and execution boundary, resolved rather
// than assumed. One axis so far, authorship, because that is the axis with a
// measured incident behind it (H-3898: 70 off-contract author records among
// 4,652 commits across nine repos, three seats and two months).
//
// Why a module and not two lines in the shim. The two lines are the easy half.
// The hard half is that an authorship rule has three ways to be silently
// wrong — the identity resolves to something nobody intended, it resolves at a
// directory the seat does not actually write to, or it does not resolve at all
// and the launcher invents one — and none of them is visible from the env var
// alone. So the resolution is a record with states, the surface shows it, and
// the pin is a projection of it.
import { execFileSync } from 'node:child_process';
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
