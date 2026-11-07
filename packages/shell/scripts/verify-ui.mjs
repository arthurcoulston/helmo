import { legacyHoldUpdate } from '../../../scripts/test-legacy-hold.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertBuilt } from '../../../scripts/build.mjs';
import { launchBrowser } from '../../work/scripts/browser.mjs';
import { env } from '../../cli/test/installation.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
assertBuilt(root);
/* The WCAG audit is a dependency, not an environment variable. It used to run
   only `if (process.env.HELMO_AXE_SOURCE && existsSync(...))`, so the default
   was to audit nothing, print nothing and exit 0 — a clean run a reader took
   for accessibility evidence (H-2982). Resolved here so a missing devDependency
   fails before a browser is launched. */
const required = createRequire(import.meta.url);
const axeSource = required.resolve('axe-core/axe.min.js');
const axeVersion = required('axe-core/package.json').version;
const core = await import('../../core/dist/index.js');
assert.equal(typeof core.uiRequest, 'function', 'The compiled core is stale. Prepare and build this exact ref in a disposable checkout before running verify:ui; never rebuild a shared installation.');
const { Store } = await import('../../work/dist/store.js');
const { Store: RoadmapStore } = await import('../../roadmap/dist/store.js');
const dir = mkdtempSync(join(tmpdir(), 'helmo-ui-proof-'));
for (const name of ['work', 'roadmap', 'runtime', 'shots']) mkdirSync(join(dir, name));
copyFileSync(join(root, 'packages/runtime/examples/roster.toml'), join(dir, 'runtime/roster.toml'));
mkdirSync(join(dir, 'runtime/constitutions'));
writeFileSync(join(dir, 'runtime/constitutions/example-worker.md'), 'A fixture member profile with a clear responsibility.');
mkdirSync(join(dir, 'runtime/state/example-worker'), { recursive: true });
/* A stoppage, not a queue. The wording here used to describe a wait — "needs a
   prerequisite before work can resume" — and a reviewer reading the ochre chip
   beside it took BLOCKED for an ordinary dependency wait and called the colour a
   contract conflict (H-2981). It is not: `loopStateRole` keeps every DELIBERATE
   pause neutral and BLOCKED is a loop that has downed tools, which Arthur
   confirmed should stay amber (H-2987@dev.rev). The fixture says so now. */
writeFileSync(join(dir, 'runtime/state/example-worker/BLOCKED'), 'reason=The fixture worker has downed tools and will not resume without intervention.');
writeFileSync(join(dir, 'runtime/state/example-worker/events.log'), '2026-10-06 fixture event: a complete recent trace.\n');
/* Team's readings exist only where the configuration puts them. A live
   installation today has no roster skill on most seats, no file over its cap
   and no unreadable one, so without these three the skills segment, the amber
   over-cap alert and the red unreadable alert render nowhere and pass every
   assertion below by being absent (H-3001). The shipped example roster stays
   documentation; these seats are appended to the copy. */
const seatTree = join(dir, 'runtime/seat');
mkdirSync(join(seatTree, 'memory'), { recursive: true });
/* A real repository with a stated identity, not a `.git` file holding prose.
   The instruction walk stops at either, but the execution-policy section reads
   what git itself resolves at the seat's cwd, and against a boundary marker
   git reads nothing — so the pinned-authorship reading this run exists to
   prove would render as "git could not answer" and pass by being the wrong
   state (H-3898). The identity is the fixture's own, never the machine's:
   GIT_CONFIG_GLOBAL below keeps Arthur's own `.gitconfig` out of the answer,
   so a green here is about this tree. */
execFileSync('git', ['-C', seatTree, 'init', '-q'], { stdio: 'ignore' });
execFileSync('git', ['-C', seatTree, 'config', 'user.name', 'Fixture Owner'], { stdio: 'ignore' });
execFileSync('git', ['-C', seatTree, 'config', 'user.email', 'fixture-owner@example.com'], { stdio: 'ignore' });
writeFileSync(join(seatTree, 'CLAUDE.md'), '---\ncap_tokens: 400\n---\nWhat the CLI finds for itself in the working tree.');
writeFileSync(join(seatTree, 'memory/MEMORY.md'), '---\ncap_tokens: 1200\n---\nThe fixture memory index.');
/* Large enough that counting the corpus as startup context would be obvious on
   the page — which is the distinction the view exists to keep. */
for (let i = 0; i < 12; i += 1) writeFileSync(join(seatTree, `memory/lesson-${i}.md`), `A fixture lesson about ${i}.\n`.repeat(60));
/* `well-found` lives where a real seat does — `agents/<name>/PROFILE.md`, with
   a doctrine directory above it — because "every configured agent with no Rev
   loop" is found by looking BESIDE the roster's own constitutions, and on a
   roster whose constitutions sit in one flat directory that section renders
   nothing and passes every assertion below by being absent. Relocating a seat
   rather than adding one keeps the six seats every roster reading here counts.
   The live installation has four such agents and GP's has four; this fixture
   has two, one in each state that takes colour. */
const estate = join(dir, 'runtime/estate');
mkdirSync(join(estate, 'doctrine'), { recursive: true });
writeFileSync(join(estate, 'doctrine/fixture-doctrine.md'), 'A fixture estate instruction body a profile can require.');
for (const [name, text] of Object.entries({
  'well-found': '---\ncap_tokens: 400\n---\nA fixture seat whose configuration is in good order.',
  'fixture-no-loop': 'A fixture agent the roster gives no loop. When you start, load `doctrine/fixture-doctrine.md`.',
  'fixture-no-loop-broken': 'A fixture agent whose claim nothing can answer. When you start, load `doctrine/absent-doctrine.md`.',
})) {
  mkdirSync(join(estate, 'agents', name), { recursive: true });
  writeFileSync(join(estate, 'agents', name, 'PROFILE.md'), text);
}
const wellFound = JSON.stringify(join(estate, 'agents/well-found/PROFILE.md'));
writeFileSync(join(dir, 'runtime/constitutions/fixture-skill.md'), 'A fixture roster skill, appended to the constitution at spawn.');
writeFileSync(join(dir, 'runtime/constitutions/over-cap.md'), `---\ncap_tokens: 5\n---\n${'A fixture profile written past its ratified cap. '.repeat(30)}`);
appendFileSync(join(dir, 'runtime/roster.toml'), [
  '',
  '[loops.well-found]',
  'workstream = "fixture"',
  `cwd = ${JSON.stringify(seatTree)}`,
  'runtime = "claude"',
  'model = "fixture-model"',
  `constitution = ${wellFound}`,
  'skills = ["constitutions/fixture-skill.md"]',
  `memory_dir = ${JSON.stringify(join(seatTree, 'memory'))}`,
  '',
  /* This one carries the widest workstream and model the live roster holds, so
     the two columns Runtime deliberately sizes UNDER their widest row are
     exercised here rather than only in a live probe (H-3048). Both are real
     values: "knowledge-base" is a live workstream, and a parked loop still runs
     the dated model id from before the names were short. Each is wider than its
     column and so must wrap — and the fixture is where that stays true, because
     with three loops named "fixture" nothing in this run reached a column's
     declared width at all and leaving them nowrap was green. */
  '[loops.over-its-cap]',
  'workstream = "knowledge-base"',
  `cwd = ${JSON.stringify(seatTree)}`,
  'runtime = "claude"',
  'model = "claude-haiku-4-5-20251001"',
  'constitution = "constitutions/over-cap.md"',
  '',
  '[loops.cannot-be-read]',
  'workstream = "fixture"',
  `cwd = ${JSON.stringify(seatTree)}`,
  'runtime = "claude"',
  'model = "fixture-model"',
  'constitution = "constitutions/no-such-profile.md"',
  '',
  /* Overview's condensed roster needs every state it can draw to be really
     drawn somewhere, and the two below are the ones the existing fixture
     cannot produce: an unexpected failure, and a seat served by more than one
     session. Without them the card's red chip and its roll-up render nowhere
     in this run and pass every assertion by being absent — the same trap the
     three seats above were added for (H-3091). */
  '[loops.wedged-worker]',
  'workstream = "fixture"',
  `cwd = ${JSON.stringify(seatTree)}`,
  'runtime = "claude"',
  'model = "fixture-model"',
  `constitution = ${wellFound}`,
  '',
  '[loops.pair]',
  'workstream = "fixture"',
  `cwd = ${JSON.stringify(seatTree)}`,
  'runtime = "claude"',
  'model = "fixture-model"',
  `constitution = ${wellFound}`,
  '',
  // A second session in one seat. Its own writable checkout, because the
  // roster refuses to load two same-seat workers sharing one.
  '[loops.pair-2]',
  'seat = "pair"',
  'lane = "fixture"',
  'workstream = "fixture"',
  `cwd = ${JSON.stringify(join(dir, 'runtime/seat-2'))}`,
  'runtime = "claude"',
  'model = "fixture-model"',
  `constitution = ${wellFound}`,
  '',
].join('\n'));
/* The live states. A marker naming a pid that is really alive — this process —
   is what Rev reads as a running session; without one every seat in the
   fixture is `halted`, which is one of the four states and tells a reader
   nothing about the other three. */
mkdirSync(join(dir, 'runtime/seat-2'), { recursive: true });
const livePid = `${process.pid}\n`;
for (const [loop, files] of Object.entries({
  'well-found': { RUNNING: livePid },
  'over-its-cap': { RUNNING: livePid, IDLE: '4201\nno executable work is owned by this seat or ready in its watched scope\n' },
  'wedged-worker': { WEDGED: 'The fixture worker cannot reach Helm.\nat=2026-10-10T17:00:00.000Z\n' },
  pair: { RUNNING: livePid },
  'pair-2': { RUNNING: livePid, IDLE: '4201\nno executable work is owned by this seat or ready in its watched scope\n' },
})) {
  mkdirSync(join(dir, 'runtime/state', loop), { recursive: true });
  for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, 'runtime/state', loop, file), content);
}
const actor = { name: 'fixture', kind: 'orchestrator', model: 'fixture', version: 'fixture' };
const store = new Store(join(dir, 'work/helmo.db'));
const create = (title, extra = {}) => store.createTicket(actor, { title, body: `Full record for ${title}`, type: 'build', workstream: 'fixture', labels: ['acct:direction'], ...extra });
/* Dated, so the incident readings are stable rather than reading "just now" —
   but taken from the clock rather than written down. A fixed 12 Oct stamp was
   this fixture's OLDEST event nine days later, which put the beginning of the
   record before the week view's window and erased the unrecorded band that
   view asserts on (H-3343). Nothing seeded here may be older than the instant
   the record begins, `hoursAgo(96)` below, which the seed now checks. */
const hoursAgo = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString();
const recordedAt = hoursAgo(90);
const known = (value, source_ref, at = recordedAt) => ({ state: 'known', value, source_ref, recorded_at: at });
/* The initiative these tickets belong to, named before the roadmap store
   exists. A CLOSED ticket cannot be re-tagged — `updateTicket` refuses
   `project` on a terminal record, and rightly — so the two closed rows in the
   work join below have to carry the tag from birth, and the roadmap ids are not
   minted until further down. `R-1` is the first project this fixture creates,
   and the assertion beside that creation is what keeps this honest. */
const INITIATIVE = 'R-1';
const ready = create('Ready work with a complete title');
const scheduledLater = create('Renew after the later opening', { not_before: '2099-07-01', priority: 0 });
const scheduledSooner = create('Wait for the provider window', { not_before: '2099-06-01', priority: 3 });
const blocked = create('Held work must never read ready', { project: INITIATIVE });
// Retained historical state, replayed by a test-only fixture helper.
legacyHoldUpdate(store, actor, { ticket_id: blocked.id, capacity_hold: { reason: 'Waiting for the chosen spending window', provenance: 'Fixture operator', reconsider_when: 'Next fixture cycle' }, note: 'Held by the fixture operator.' });
const incident = create('A sourced incident', { type: 'incident' });
store.recordIncidentEvent(actor, incident.id, {
  stage: known('investigating', incident.id), owner: known('fixture', incident.id),
  detection: known({ by: 'human', happened_at: recordedAt }, incident.id), affected: known('Fixture app', incident.id),
  happening_now: known(true, incident.id), cause: { state: 'unknown', reason: 'not_recorded' },
  containment: { state: 'unknown', reason: 'not_recorded' }, fix: { state: 'unknown', reason: 'not_recorded' },
  recovery_evidence: [], recurrence_evidence: [], human_report_acknowledgement: { state: 'unknown', reason: 'not_recorded' }, remaining_work: [],
}, recordedAt);
store.recordIssueObservation(actor, {
  check: 'fixture_failure', subject_kind: 'runtime', subject_ref: 'fixture-worker',
  detail: known('The fixture worker is unavailable.', 'runtime:fixture-worker'),
  owner: known('fixture', incident.id), next_action: known('Inspect the worker.', 'check:fixture_failure'), incident_id: incident.id,
}, recordedAt);
let oldest;
const overTime = [];
for (let i = 0; i < 24; i++) {
  const t = create(`Completed outcome ${i}`);
  /* The categories cycle so the Overview results card is measured on several
     of its badges rather than on one repeated ten times (R-44). */
  const category = ['feature', 'improvement', 'bug_fix', 'maintenance', 'operations'][i % 5];
  store.updateTicket(actor, { ticket_id: t.id, status: 'done', note: `Finished outcome ${i}`, completion_account: { category, summary: `Outcome ${i} is in place: a reader can see what this fixture ticket produced without opening it.` }, evidence: [{ kind: 'url', ref: 'https://example.com/result', note: 'The result' }], confidence: 'routine' });
  oldest ??= t;
  if (overTime.length < 7) overTime.push(t);
}
// A result that is a commit, with a file supporting it (R-42 contract §3.5):
// the built bundle has to show the commit as what the work produced. Every row
// of that table is proved from source in `test/work-result.test.mjs`; this one
// case is here because only a real browser on the built app proves the bundle
// carries the change at all.
const operational = create('An operational change states its own result');
store.updateTicket(actor, { ticket_id: operational.id, status: 'done', note: 'Changed the running system.', completion_account: { category: 'operations', summary: 'The running system now resizes on upload; verified by reading the worker log after a real upload.' }, confidence: 'routine', evidence: [
  { kind: 'commit', ref: 'helmo@76f395d', role: 'result', note: 'What changed' },
  { kind: 'file', ref: '~/.helmo/rev.json', role: 'supporting' },
] });

/* A record far longer than a row can carry, whose opening is filing prose
   rather than the work, and the one fixture with an owner — so the short
   reading and the Who column are proved on what they actually meet. */
const longWork = create('A work record whose opening is not the work', {
  assignee: 'fixture-member',
  body: `${'Filing provenance recorded when this ticket was last reconciled, which is context rather than the work itself. '.repeat(5)}\n\nOutcome: the thing a reader actually wants from this record.`,
});
/* And a progress note longer than the 280 characters the store sends, so the
   bound is proved where a reader meets it. Until H-2988 the cut was a hard
   slice at exactly 280: it landed mid-word on 1,787 of the 2,066 notes in the
   live store and said nothing about having cut, which is the one failure a
   reader cannot see — a half-word reads as a finished sentence. */
const LONG_NOTE = 'Reconciled the fixture record against the real one and found the same drift again. '.repeat(5).trim();
store.updateTicket(actor, { ticket_id: longWork.id, note: LONG_NOTE });

const decision = create('A decision awaiting the operator');
store.returnToHuman(actor, decision.id, { situation: 'Fixture situation', question: 'Use the standard baseline?', recommendation: 'Use the selected baseline.' });

/* One record per status COLOUR (H-2978), because a palette proved on nothing
   that carries it is an empty set passing. These four put a live role on Work
   in both themes: work in motion, a release review that accepted the work, one
   that refused it, and a closed ticket with nothing to show for itself. */
const moving = create('Work in motion reads as in motion');
store.updateTicket(actor, { ticket_id: moving.id, status: 'in_progress', note: 'Claimed by the fixture worker.' });
/* A claim by a seat the ROSTER configures, which is what puts a ticket link on
   Overview's condensed roster. Every other claim in this fixture is the
   orchestrator's, and a seat holding nothing draws no link at all (H-3091). */
const seatHolds = create('The work a configured seat is holding');
store.updateTicket({ name: 'well-found', kind: 'agent', model: 'fixture', version: 'fixture' }, { ticket_id: seatHolds.id, status: 'in_progress', note: 'Claimed by the configured seat.' });
/* Overview's forecast (H-3089). Its outcomes are the work a seat the roster
   actually configures can draw next, and every OTHER ticket in this fixture
   belongs to a workstream with no seat and is correctly excluded as such — so
   without these four the card renders a true "no work the team can start" and
   passes 30 layouts by drawing nothing. The seed is the only part that makes
   that pass a statement about the product.
   Reserved to a seat rather than seating the workstream, which would change
   what every other fixture row discloses.
   This fixture deliberately has NO measured history: nothing it closes was
   ever claimed, so there is no claim-to-close elapsed time to band and the card
   reads in its fresh-installation state — outcomes named, hours unavailable
   with the missing basis said. The hours arithmetic itself is proved against
   hand-calculated ranges in packages/work/test/{forecast,runway}.test.ts and in
   test/runway.test.mjs; what the browser proves is that an untimed forecast
   still draws the work, in both themes, at three widths. */
const forecast = (title, extra = {}) => create(title, { assignee: 'well-found', ...extra });
const nextUp = forecast('The next thing a configured seat will do');
const alsoNext = forecast('And the one after it', { assignee: 'pair' });
const needsArthur = forecast('A step the team cannot take without Arthur');
store.updateTicket(actor, { ticket_id: needsArthur.id, blast_radius: 'published', note: 'This one ends in a publication, which is Arthur\u2019s to perform.' });
const notRunway = forecast('Deliberately held work is not runway');
legacyHoldUpdate(store, actor, { ticket_id: notRunway.id, note: 'Held while the commissioned tranche finishes.', capacity_hold: {
  reason: 'A later phase that must not start ahead of the current tranche.',
  provenance: 'The fixture operator\u2019s recorded direction.',
  reconsider_when: 'The current tranche is reconciled and this phase is selected.',
} });
const reviewer = { name: 'fixture-reviewer', kind: 'agent', model: 'fixture', version: 'fixture' };
const reviewed = (title, verdict, extra = {}) => {
  const t = create(title, extra);
  /* An immutable ref: the store refuses anything short of a full sha, which
     is the point of the completion record. */
  const ref = `helmo@${createHash('sha1').update(t.id).digest('hex')}`;
  store.updateTicket(actor, { ticket_id: t.id, status: 'done', note: `Finished ${t.id}.`, completion_account: { category: 'feature', summary: `${t.id} delivers the reviewed change, offered for an independent reading at one exact ref.` }, confidence: 'routine', evidence: [{ kind: 'commit', ref, role: 'result' }] });
  store.recordProductCompletion(actor, { ticket_id: t.id, artifacts: [{ ref, author: 'fixture' }], note: 'Ready for an independent reading.' });
  store.recordAcceptanceVerdict(reviewer, { ticket_id: t.id, refs: [ref], verdict, note: `The review ${verdict === 'pass' ? 'confirmed' : 'refused'} this exact ref.` });
  return t;
};
const accepted = reviewed('An accepted release review says so', 'pass', { project: INITIATIVE });
const refused = reviewed('A refused release review says so', 'fail');
const unproved = create('A closed ticket with nothing to show', { project: INITIATIVE });
store.updateTicket(actor, { ticket_id: unproved.id, status: 'done', note: 'Closed without recording what it produced.', completion_account: { category: 'maintenance', summary: 'The fixture obligation is discharged; nothing was produced that can be linked.' }, confidence: 'needs_review' });

/* A done record with NO completion account, reached the one way that is still
   legitimate: the human answered the question and that resolved the work
   (R-44 contract §2). No agent close can produce this any more, so without
   this fixture the "Completion account missing" reading on the results card
   is proved nowhere in the browser — and it is the reading every legacy row
   in the live store takes. */
const humanClosed = create('Work the human closed by answering it');
store.returnToHuman(actor, humanClosed.id, { situation: 'The fixture needs a decision before it can go further.', question: 'Is this already covered?', recommendation: 'Close it as covered.' });
store.answerTicket({ name: 'Fixture Operator', kind: 'human' }, humanClosed.id, { answer: 'Already covered elsewhere; nothing more to do.', resolution: 'done' });

const roadmap = new RoadmapStore(join(dir, 'roadmap/roadmap.db'));
const project = roadmap.createProject(actor, { title: 'The complete standard UI foundation', status: 'Proposed', body: 'Preserve the full project record while using standard components.' });
roadmap.recordReadinessVerdict({ name: 'fixture-reviewer', kind: 'agent', model: 'fixture', version: '0' }, {
  project_id: project.id, reviewed_revision: roadmap.readinessRevision(project.id), verdict: 'pass', note: 'Enough is known to commit.',
});
const objective = roadmap.setCharterItem(actor, { shape: 'objective', statement: 'A clear foundation', source: 'Fixture charter', horizon: 'near', rank: 1 });
roadmap.cite(actor, { project_id: project.id, objective_id: objective.id, claim: 'A consistent interface makes the work legible.' });
roadmap.recordClaim(actor, { project_id: project.id, kind: 'value', level: 'high', reason: 'Every operator reading benefits.' });
roadmap.recordClaim(actor, { project_id: project.id, kind: 'effort', size: 'M', predicted_usd: 20, reason: 'A finite set of existing screens.' });
assert.equal(project.id, INITIATIVE, 'the two closed tickets in the work join were tagged before this id was minted; they must be the same initiative');
roadmap.setShipNext(actor, { project_id: project.id, decided_by: 'Fixture operator', reason: 'The foundation is the next work.' });
/* The go alone is Planned; this one is underway, which is the in-motion
   reading the palette has to carry (R-46). */
roadmap.updateProject(actor, { project_id: project.id, status: 'Active', note: 'Work is in flight.' });
/* Three more projects, so the compact reading is proved on what it has to
   survive: a record far longer than a row can carry whose opening is filing
   prose rather than meaning, a second ranked row to compare the order
   against, and an unranked shipped one. */
const unruly = roadmap.createProject(actor, { title: 'An unruly record whose opening is not the project', status: 'Proposed', body: `${'Filing provenance recorded when this project was last reconciled, which is context rather than the project itself. '.repeat(5)}\n\nOutcome: the thing a reader actually wants from this record.` });
roadmap.updateProject(actor, { project_id: unruly.id, parked_reason: 'Another project is the current focus.', unpark_condition: 'The current focus ships.', note: 'Reconciled by the fixture operator.' });
const shaping = roadmap.createProject(actor, { title: 'A shaping project with no stated objective', status: 'Proposed', body: 'Still being shaped.' });
const watching = roadmap.createProject(actor, { title: 'A shipped project under observation', status: 'Monitoring', body: 'Shipped and watched.' });
/* And one that came through observation, so Roadmap carries the healthy role
   as well as the in-motion one. */
roadmap.createProject(actor, { title: 'A shipped project that settled', status: 'Completed', body: 'Shipped and stable.' });
/* HEALTH, which no status can carry (R-46). It is owner-set, so a store can
   easily carry none at all; without these two the health reading draws nowhere
   and every assertion about it would pass by being absent — the same trap the
   Team seats above were seeded against. One on a ranked row in flight and one on an
   unranked delivered row, because they take different roles and sit in
   different sections: a reader must not be able to confuse them. */
roadmap.recordHealth(actor, { project_id: project.id, health: 'Off track', reason: 'The fixture blocker has not been cleared and no date is held for it.' });
roadmap.recordHealth(actor, { project_id: watching.id, health: 'On track', reason: 'Nothing is outstanding against it.' });
/* A HIDDEN record: `archived` is a hide flag over a status, never a status, so
   this row keeps Completed and must be absent from every section while staying
   reachable by its own reference. Before R-46 it would have drawn under an
   "Archived" heading, which is how a finished record read as a sixth state
   (H-3341). */
const hidden = roadmap.createProject(actor, { title: 'A finished record hidden from the list', status: 'Completed', body: 'Delivered through its successor initiatives.' });
roadmap.updateProject(actor, { project_id: hidden.id, archived: true, note: 'Hidden from the surfaces; the record itself stays.' });
/* The work join. Tickets this fixture already holds are TAGGED to the
   initiative rather than new ones created, so the Work and Overview readings
   below keep the counts they assert — and so that the four readings are each
   carried by a row that already earns its place:

   - `blocked` is open and under a capacity hold. A held ticket is waiting on a
     person and says so in the hold, not in `needs_human`, which it carries as
     false; reading either field alone gets that row wrong (R-46 case 4).
   - `accepted` is done and left a commit behind: a milestone.
   - `unproved` is done and recorded nothing: a claim rather than a record, so
     it stays in the closed denominator and is named nowhere. That is why the
     shipped reading carries two different numbers.

   A recurring template — the fourth reading — is not seeded here: a template
   spawns a due instance on the next queue read, which would add a row to the
   Work counts this same run asserts. `verify-roadmap.mjs` asserts it against a
   running installation that has one. */

const choice = create('Choose between the stored options');
store.returnToHuman(actor, choice.id, { situation: 'Both options are valid.', question: 'Which option should be used?', recommendation: 'First', options: [{ label: 'First', consequence: 'Use the first path.' }, { label: 'Second', consequence: 'Use the second path.' }] });
const action = create('Report the completed action');
store.requestAction(actor, action.id, { situation: 'A fixture action is due.', action: 'Complete the fixture action.', why_human: 'The fixture operator performs it.' });
const sitting = create('A sitting is a conversation', { needs_human: 'Discuss this with the fixture member.', sitting_with: 'fixture' });

/* ---------- a record spread over TIME, for the activity reading (H-3090) ----------

   Everything above happens in the same second, and a chart of a day and a week
   drawn from it puts every bar in the newest bucket: it would audit clean,
   report 30 layouts, and say nothing about an axis. Nothing in this repository
   can write a backdated event — `now()` is the store's own clock, deliberately
   — so these are the PRODUCT's own events, written through the real paths
   above, moved in time afterwards on a second connection. The shapes are the
   store's; only the instants are the fixture's. (`packages/work/test/
   team-activity.test.ts` uses the same instrument to prove an imported
   spelling.)

   The spread is chosen to put each reading of the card in front of a browser:
   several hours of the day with different heights, two earlier days, one hour
   whose net is NEGATIVE because a meter cancelled a self-report there, and a
   first recorded event four days back so the two oldest week buckets are
   unknown rather than zero. */
const { default: FixtureDatabase } = await import('better-sqlite3');
const clock = new FixtureDatabase(join(dir, 'work/helmo.db'));
/* Half past a whole hour, n hours back. An offset in bare hours from `now`
   drifts across a bucket boundary depending on the minute the run starts — two
   seeds an hour apart would share a bucket at five past, and the counts below
   would be right most of the day and wrong for part of it. Anchoring to a clock
   hour instead makes "a different hour" true at every minute, in any zone. */
const pastHour = (n) => new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000 - n * 3_600_000 + 1_800_000).toISOString();
/** Move everything one ticket recorded, and the close the chart reads. */
const backdate = (id, at) => {
  clock.prepare('UPDATE events SET ts = ? WHERE ticket_id = ?').run(at, id);
  clock.prepare('UPDATE tickets SET closed_at = ?, updated_at = ? WHERE id = ? AND closed_at IS NOT NULL').run(at, at, id);
};
// Four of these land in four different hours of the past day; three are earlier
// in the week, and the last of them is where the week's "no record" band ends.
const recordBegins = hoursAgo(96);
[pastHour(2), pastHour(6), pastHour(10), pastHour(20), hoursAgo(27), hoursAgo(51), recordBegins]
  .forEach((at, i) => backdate(overTime[i].id, at));
// Reported usage: a figure an agent wrote, a meter's later figure, and the
// correction that nets the guess out where it was REPORTED.
for (const [at, tokens] of [[pastHour(2), 412_000], [pastHour(5), 180_000], [pastHour(3), -90_000], [hoursAgo(27), 95_000], [hoursAgo(51), 260_000]]) {
  store.recordSpend(actor, operational.id, { tokens, note: 'Fixture usage, attributed to this ticket.' });
  clock.prepare('UPDATE events SET ts = ? WHERE seq = ?').run(at, store.getEvents(operational.id).at(-1).seq);
}
// And two of the three ways a request reaches the operator, at their own hours.
for (const [id, at] of [[choice.id, pastHour(7)], [action.id, pastHour(14)]]) {
  clock.prepare("UPDATE events SET ts = ? WHERE ticket_id = ? AND event_type = 'returned'").run(at, id);
}
/* The week view's unrecorded band IS the span before this store's first event,
   so the seed's own oldest instant is that reading in data form. Checked here
   because a seed dated earlier than the record's beginning erases the band and
   reddens the week assertion several hundred lines below with nothing on the
   failure to say why (H-3343). */
assert.equal(
  clock.prepare('SELECT MIN(ts) AS first FROM events').get().first,
  recordBegins,
  'a fixture seed is dated before the record begins, so the week view has no unrecorded span left to band',
);
clock.close();

const child = spawn(process.execPath, [join(root, 'packages/cli/bin/serve.js')], {
  /* GIT_CONFIG_GLOBAL at a path with no file, and no system config: the
     execution-policy reading must be about the fixture seat's own repository,
     and on this machine Arthur's `~/.gitconfig` sets the same two keys — so
     without this the section would render an `overridden` field naming his
     config and a green would say nothing about the fixture. */
  env: env({
    HELMO_HOME: join(dir, 'work'), ROADMAP_HOME: join(dir, 'roadmap'), REV_HOME: join(dir, 'runtime'),
    HELMO_APP_PORT: '0', HELMO_OPERATOR: 'fixture-operator',
    GIT_CONFIG_GLOBAL: join(dir, 'no-such-gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
  }),
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
const origin = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(output || 'The preview did not start')), 20000);
  const read = (chunk) => {
    output += chunk;
    const match = /Helmo app: (http:\/\/\S+)/.exec(output);
    if (match) { clearTimeout(timer); resolve(match[1]); }
  };
  child.stdout.on('data', read); child.stderr.on('data', read);
  child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Preview exited ${code}: ${output}`)); });
});
let browser;
try {
  browser = await launchBrowser();
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  /* ---------- the status palette, measured where it is painted (H-2978) ----------

     Arthur's approved colours, as the browser must compute them. A role is
     found by the token it NAMES in its class attribute rather than by the
     selectors this change happened to touch, so a role added later to any
     surface is measured without anyone remembering to widen this. */
  const PALETTE = {
    info: { light: ['rgb(73, 106, 138)', 'rgb(237, 242, 247)'], dark: ['rgb(169, 195, 219)', 'rgb(38, 51, 63)'] },
    success: { light: ['rgb(73, 107, 85)', 'rgb(237, 244, 239)'], dark: ['rgb(174, 203, 183)', 'rgb(41, 55, 46)'] },
    attention: { light: ['rgb(136, 101, 40)', 'rgb(250, 243, 229)'], dark: ['rgb(217, 189, 135)', 'rgb(61, 52, 36)'] },
    failure: { light: ['rgb(138, 65, 69)', 'rgb(243, 214, 214)'], dark: ['rgb(233, 176, 176)', 'rgb(86, 54, 54)'] },
  };
  const luminance = (css) => {
    const [r, g, b] = css.match(/[\d.]+/g).slice(0, 3)
      .map((v) => Number(v) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a, b) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const seen = new Set();
  /* How far each role's fill stands off the ground it is on, grouped by that
     exact ground so the comparison is between chips on the same page and never
     between a chip on a card and one on a hovered row. Arthur's H-2987 decision
     is an ordering — red louder than amber — so what is asserted is the
     ordering, measured on what the renderer actually produced rather than on
     the hexes. `test/status-palette.test.mjs` is where the 0.2 floor under the
     margin is decided and explained; this is the same floor on real pixels. */
  const LOUDER_BY = 0.2;
  const standoff = new Map();
  /** Measure every rendered role on the current page, in the current theme. */
  async function measurePalette(where, theme) {
    /* Both ways in: the marker, and a class naming a token. An element that
       lost its class entirely still has the marker and still gets measured. */
    const found = await page.evaluate(() => {
      /* A theme class put on from script cross-fades every `transition-all`
         element, and a badge read mid-fade is sitting at the OTHER theme's
         colour on this theme's ground — a real contrast failure, and a flaky
         one. So the fade is ENDED rather than waited out, and ended in the
         same task as the reading below, where nothing can start another:
         `finish()` puts a transition at the value it was heading for, which is
         the one a settled page shows. Waiting made the measurement depend on
         every fade being over within the 15s default, and this machine under
         load is where that stopped being true — the verifier timed out here
         with no finding to show for it (H-3216). CSS transitions only, as
         before: a skeleton's pulse never finishes, and `finish()` on an
         animation with no end throws. */
      for (const animation of document.getAnimations()) {
        if (animation.constructor.name === 'CSSTransition') animation.finish();
      }
      /* The browser is the authority on what a colour IS. The preset's own
         surfaces are declared in oklch and `getComputedStyle` hands them back
         that way, so reading a colour's three components as if they were sRGB
         bytes turns every ratio against a real surface into fiction — 0.96 is
         not one red. Painting the value and reading the pixel back asks the
         renderer to convert, whatever space it was written in. */
      const ctx = Object.assign(document.createElement('canvas'), { width: 1, height: 1 })
        .getContext('2d', { willReadFrequently: true });
      ctx.globalCompositeOperation = 'copy';
      const srgb = (css) => {
        ctx.fillStyle = '#000';
        ctx.fillStyle = css;
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
        return [r, g, b, a / 255];
      };
      return [...document.querySelectorAll('[data-status-role], [class*="--helmo-"]')]
      .filter((el) => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden')
      .map((el) => {
        const classes = String(el.className);
        /* The colour behind this element: its own if it paints one, else what
           shows through to the nearest ancestor that does. Text given only an
           ink sits on the page.

           Every layer is composited rather than read as if it were opaque,
           because upstream's TableRow tints a hovered and an expanded row with
           `bg-muted/50` — half-transparent — and the reader sees the blend. The
           declared colour of a translucent layer is a ratio nobody is looking
           at, and reading it as solid can report a pass the screen never gave. */
        const composite = (from) => {
          const layers = [];
          for (let node = from; node; node = node.parentElement) {
            const [r, g, b, a] = srgb(getComputedStyle(node).backgroundColor);
            if (a > 0) layers.push([r, g, b, a]);
            if (a === 1) break;
          }
          /* Bottom layer first, each one painted onto what is already under it. */
          const [br, bg, bb] = layers.reduceRight(
            (under, [r, g, b, a]) => [r, g, b].map((channel, i) => Math.round(channel * a + under[i] * (1 - a))),
            [255, 255, 255],
          );
          return `rgb(${br}, ${bg}, ${bb})`;
        };
        const background = composite(el);
        /* And the ground the element sits ON, which is a different question from
           the surface its own text sits on, and the one "stands out" is asked
           against. Started from the parent, so a tinted chip's own fill is not
           mistaken for the page it is standing off. */
        const ground = composite(el.parentElement);
        return {
          /* The marker first: StatusBadge and StatusAlert set it from the role
             PROP, so an element carrying it must be fully painted whatever its
             class attribute ended up saying — which is what catches a utility
             Tailwind never generated or a merge that kept the stock colour.
             The class is only the fallback, for ink applied to plain text. */
          role: el.dataset.statusRole ?? (/--helmo-(\w+)-/.exec(classes) ?? [])[1],
          tinted: Boolean(el.dataset.statusRole) || classes.includes('bg-[var(--helmo-'),
          text: el.textContent.trim(),
          color: `rgb(${srgb(getComputedStyle(el).color).slice(0, 3).join(', ')})`,
          background,
          ground,
        };
      });
    });
    for (const item of found) {
      const expected = PALETTE[item.role];
      assert.ok(expected, `${where} ${theme}: an element names an unknown role "${item.role}"`);
      const [ink, tint] = expected[theme];
      assert.equal(item.color, ink, `${where} ${theme}: a ${item.role} element is not painted the approved ink — a class that never reached the stylesheet paints nothing and logs nothing`);
      if (item.tinted) assert.equal(item.background, tint, `${where} ${theme}: a ${item.role} element asks for its tint and sits on ${item.background}`);
      /* The reading that matters: the ratio the browser actually produces on
         the surface this element actually landed on. */
      const ratio = contrast(item.color, item.background);
      assert.ok(ratio >= 4.5, `${where} ${theme}: ${item.role} "${item.text.slice(0, 40)}" reads ${ratio.toFixed(2)}:1 on ${item.background}`);
      /* The tint is 1.1–1.45:1 against its surface by design, so colour can
         never be the carrier: every role has to say what it means in words. */
      assert.ok(item.text, `${where} ${theme}: a ${item.role} element carries colour and no text`);
      seen.add(`${item.role}/${theme}`);
      if (item.tinted) {
        const key = `${theme} on ${item.ground}`;
        const group = standoff.get(key) ?? standoff.set(key, new Map()).get(key);
        group.set(item.role, contrast(item.background, item.ground));
      }
    }
    return found.length;
  }
  // Work is a compact reading: the groups are tables, a collapsed row carries
  // no record body, and a sentence-length reason is in the record not the row.
  await page.goto(`${origin}/work`);
  // Six: the five forecast fixtures plus the incident this run exercises.
  await page.getByRole('heading', { name: /^Upcoming · \d+$/ }).waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Work', exact: true }).count(), 1, 'the header is the page title; content must not repeat it');
  assert.equal(await page.getByText(/Current record ·/).count(), 0, 'the retired current-record line must stay absent');
  await page.getByText('6 ready', { exact: true }).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Archived', exact: true }).getAttribute('href'), '?whole=1');
  assert.equal(await page.getByRole('link', { name: 'See all completed tickets.', exact: true }).getAttribute('href'), '?whole=1');
  // The archive is paged (H-3512 M1), so the scope nav says where in the
  // closed record the reader is standing. This fixture holds fewer closed
  // tickets than one page, so it proves the position line and the absence of
  // a next page; the walk itself is proven on the 1,000- and 10,000-ticket
  // stores in `packages/work/test/api-floor.test.ts`.
  await page.goto(`${origin}/work?whole=1`);
  const scope = page.getByRole('navigation', { name: 'Record scope', exact: true });
  await scope.getByText(/^Completed across all lanes 1–\d+ of \d+$/).waitFor();
  assert.equal(await scope.getByRole('link', { name: 'Older completed work', exact: true }).count(), 0, 'a single-page archive must not offer a next page');
  await page.goto(`${origin}/work`);
  const sidebar = page.locator('[data-slot="sidebar"]');
  assert.equal(await sidebar.getAttribute('data-state'), 'collapsed', 'a fresh desktop window starts with the icon rail collapsed');
  await page.getByRole('button', { name: 'Toggle Sidebar', exact: true }).click();
  assert.equal(await sidebar.getAttribute('data-state'), 'expanded');
  await page.reload();
  assert.equal(await sidebar.getAttribute('data-state'), 'expanded', 'this window keeps its explicit sidebar choice across reload');
  const theme = page.getByRole('button', { name: /Use (dark|light) theme/ });
  await theme.click();
  const storedTheme = await page.evaluate(() => localStorage.getItem('theme'));
  assert.ok(storedTheme === 'light' || storedTheme === 'dark', 'the visible theme control stores through the generated provider');
  assert.equal(await page.getByRole('table', { name: 'Upcoming', exact: true }).getByText(ready.title, { exact: true }).count(), 1);
  assert.equal(await page.getByRole('table', { name: 'Upcoming', exact: true }).getByText(blocked.title, { exact: true }).count(), 1);
  const scheduledTable = page.getByRole('table', { name: 'Upcoming', exact: true });
  assert.deepEqual((await scheduledTable.locator('tbody tr[id]').evaluateAll((rows) => rows.map((row) => row.id))).filter((id) => [scheduledSooner.id, scheduledLater.id].includes(id)), [scheduledSooner.id, scheduledLater.id]);
  await page.getByText(/Scheduled · 2/).waitFor();
  await page.getByText('2 scheduled', { exact: true }).waitFor();
  await scheduledTable.getByText('Not before 2099-06-01T00:00:00.000Z', { exact: true }).waitFor();
  assert.equal(await page.locator(`#${oldest.id}`).count(), 0, 'default reading must bound terminal history');
  assert.equal(await page.getByText(`Full record for ${ready.title}`, { exact: true }).count(), 0, 'a collapsed row must not carry the record body');
  await page.locator(`tr#${blocked.id}`).getByText('On hold', { exact: true }).waitFor();
  assert.equal(await page.locator(`tr#${blocked.id}`).getByText('Waiting for the chosen spending window').count(), 0, "a hold's reason belongs in the record");
  await page.locator(`tr#${longWork.id}`).getByText('fixture-member', { exact: true }).waitFor();
  /* An expanded row offers two readings and labels each for what it IS: where
     the record stands, from its latest progress note, and how it opens,
     verbatim. Neither is a summary, because no stored field is one (H-2988). */
  await page.locator(`tr#${longWork.id}`).getByRole('button', { name: `Summary of ${longWork.id}`, exact: true }).click();
  const opening = page.locator(`[data-expanded-for="${longWork.id}"]`);
  await opening.getByText('Where it stands', { exact: true }).waitFor();
  await opening.getByText('The record opens', { exact: true }).waitFor();
  const stands = await opening.locator('p').first().innerText();
  // The author's own words, cut at a word boundary, the cut admitted, attributed.
  const visible = stands.split('…')[0];
  assert.ok(stands.includes('…'), `the bounded note must admit its cut: ${stands}`);
  assert.ok(LONG_NOTE.startsWith(visible), `the note shown is not the author's own words: ${visible.slice(0, 40)}`);
  assert.equal(LONG_NOTE[visible.length], ' ', `the note must be cut at a word boundary, not mid-word: "${visible.slice(-20)}"`);
  assert.match(stands, /— fixture, /, 'a progress note must say who recorded it and when');
  const shown = await opening.locator('p').nth(1).innerText();
  assert.ok(shown.startsWith('Filing provenance recorded when'), `the second reading is not the record's opening: ${shown.slice(0, 40)}`);
  assert.ok(shown.length <= 321 && shown.endsWith('…'), `the opening is not bounded: ${shown.length} characters`);
  assert.equal(await opening.getByRole('button', { name: 'History', exact: true }).count(), 0, 'an expanded row carries no history');
  /* And the control names the record it opens, for a reader who meets it out of
     context: a page with one "Open full view" per expanded row says nothing.
     Read as text rather than as an accessible name, so the assertion is about
     the words rather than about how a name is composed from them. */
  const fullView = opening.getByRole('button', { name: /^Open full view/ });
  await fullView.waitFor();
  const fullViewLabel = (await fullView.textContent()).trim();
  assert.match(fullViewLabel, /^Open full view — this is the record's opening only/);
  assert.ok(fullViewLabel.includes(longWork.id), `the full-view control must name its record: ${fullViewLabel}`);
  /* And a record nobody has recorded progress on says so, rather than drawing a
     blank line where a reader expects words. Twelve parked projects are in this
     state on the live record. */
  const unnotedToggle = page.locator(`tr#${ready.id}`).getByRole('button', { name: `Summary of ${ready.id}`, exact: true });
  await unnotedToggle.click();
  const unnoted = page.locator(`[data-expanded-for="${ready.id}"]`);
  await unnoted.getByText('No progress has been recorded on this record yet.', { exact: true }).waitFor();
  // A record short enough to be shown whole does not claim to be an excerpt.
  const wholeView = unnoted.getByRole('button', { name: /^Open full view/ });
  await wholeView.waitFor();
  assert.equal((await wholeView.textContent()).trim(), `Open full view: ${ready.id} ${ready.title}`);
  await unnotedToggle.click();
  await unnoted.waitFor({ state: 'detached' });
  // Expansion and focus are the reader's state, and a poll may move neither.
  await page.getByRole('button', { name: `Copy ${ready.id}`, exact: true }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), ready.id);
  await page.waitForTimeout(15500);
  assert.equal(await page.locator(`[data-expanded-for="${longWork.id}"]`).count(), 1, 'refresh must keep the row expanded');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), `Copy ${ready.id}`, 'refresh must retain focus');
  // The complete record is a Sheet, reached from the row by keyboard without
  // expanding first, carrying what the row deliberately leaves out.
  await page.locator(`tr#${blocked.id}`).getByRole('button', { name: blocked.title, exact: true }).focus();
  await page.keyboard.press('Enter');
  const record = page.getByRole('dialog');
  await record.getByText(`Full record for ${blocked.title}`, { exact: true }).waitFor();
  await record.getByText('On hold · Waiting for the chosen spending window', { exact: true }).waitFor();
  // Work's history is written out under its own heading, not behind a toggle.
  await record.getByRole('heading', { name: 'History', exact: true }).waitFor();
  await record.getByText(/Last recorded progress .* by fixture: Historical fixture: Held by the fixture operator\./).waitFor();
  await record.locator(`[aria-label="${blocked.id} history"]`).getByText('Held by the fixture operator.', { exact: true }).waitFor();
  await record.getByRole('button', { name: `Copy ${blocked.id}`, exact: true }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), blocked.id);
  await page.keyboard.press('Escape');
  await record.waitFor({ state: 'detached' });
  assert.equal(
    await page.evaluate(() => document.activeElement?.textContent?.trim()),
    blocked.title,
    'closing the record must return focus to the control that opened it',
  );
  // A bookmarked reference opens that record, and the result is in it.
  await page.goto(`${origin}/#${oldest.id}`);
  const closed = page.getByRole('dialog');
  await closed.getByText(`Full record for ${oldest.title}`, { exact: true }).waitFor();
  assert.equal(await closed.getByRole('link', { name: 'View result', exact: true }).getAttribute('href'), 'https://example.com/result');
  await page.goto(`${origin}/work?whole=1#${operational.id}`);
  const operationalRecord = page.getByRole('dialog');
  await operationalRecord.getByText('commit helmo@76f395d', { exact: true }).waitFor();
  assert.equal(await operationalRecord.getByText('No result recorded').count(), 0, 'a commit result must not read as no result');
  assert.equal(await operationalRecord.getByRole('link', { name: 'View result', exact: true }).count(), 0, 'a commit is not something a browser opens');
  assert.equal(await operationalRecord.getByText('~/.helmo/rev.json', { exact: true }).count(), 1);
  for (const theme of ['light', 'dark']) for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate((value) => document.documentElement.className = value, theme);
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(dir, `shots/work-record-${theme}-${width}.png`), animations: 'disabled' });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => document.documentElement.className = 'light');
  await page.goto(`${origin}/?section=awaiting`);
  await page.getByText(decision.title, { exact: true }).waitFor();
  assert.equal(await page.locator('[data-sidebar="sidebar"]').count(), 0, 'embedded reading carries no full navigation');
  await page.locator(`#${decision.id}`).getByRole('button', { name: 'Ratify recommendation', exact: true }).click();
  await page.locator(`#${decision.id}`).waitFor({ state: 'detached' });
  assert.equal(store.getTicket(decision.id).status, 'open');
  await page.goto(`${origin}/work`);
  await page.locator(`#${sitting.id}`).waitFor();
  assert.equal(await page.locator(`#${sitting.id}`).getByRole('button').count(), 1, 'a sitting offers only copying, no answer control');
  const option = page.locator(`#${choice.id}`).getByRole('button', { name: /Second/ });
  await option.focus(); await page.keyboard.press('Enter');
  await page.locator(`#${choice.id}`).getByRole('button', { name: 'Ratify recommendation' }).waitFor({ state: 'detached' });
  assert.equal(store.lastAnswer(choice.id).chosen_option, 'Second');
  await page.locator(`#${action.id}`).getByRole('button', { name: 'I’ve done it' }).click();
  await page.locator(`#${action.id}`).getByRole('button', { name: 'I’ve done it' }).waitFor({ state: 'detached' });
  assert.equal(store.getTicket(action.id).action, null);
  const stale = create('Two windows see the same pending decision');
  store.returnToHuman(actor, stale.id, { situation: 'One answer is allowed.', question: 'Use this result?', recommendation: 'Use it.' });
  await page.goto(`${origin}/work?whole=1#${stale.id}`);
  await page.locator(`#${stale.id}`).waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0, 'a fragment naming a request must not put a modal over its card');
  const popupPromise = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Open in new window' }).click();
  const popup = await popupPromise;
  await popup.waitForLoadState();
  assert.equal(popup.url(), page.url());
  const parentSidebarState = await page.locator('[data-slot="sidebar"]').getAttribute('data-state');
  await popup.getByRole('button', { name: 'Toggle Sidebar', exact: true }).click();
  assert.equal(await page.locator('[data-slot="sidebar"]').getAttribute('data-state'), parentSidebarState, 'one window cannot change another window\'s sidebar');
  await popup.locator(`#${stale.id}`).getByRole('button', { name: 'Ratify recommendation' }).click();
  await popup.locator(`#${stale.id}`).getByRole('button', { name: 'Ratify recommendation' }).waitFor({ state: 'detached' });
  const refused = page.waitForResponse((response) => response.url().endsWith('/answer') && response.request().method() === 'POST');
  await page.locator(`#${stale.id}`).getByRole('button', { name: 'Ratify recommendation' }).click();
  const refusal = await refused;
  assert.equal(refusal.status(), 400, 'a resolved question cannot be answered again');
  await page.getByRole('status').filter({ hasText: (await refusal.json()).error }).waitFor();
  assert.equal(store.getEvents(stale.id).filter((e) => e.event_type === 'answered').length, 1);
  await popup.close();
  await page.evaluate(() => window.open = () => null);
  await page.getByRole('button', { name: 'Open in new window' }).click();
  await page.getByRole('link', { name: /Your browser blocked the window/ }).waitFor();
  await page.goto(`${origin}/work`);
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true }));
  await page.getByRole('button', { name: `Copy ${ready.id}`, exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('status').filter({ hasText: `${ready.id} copied` }).waitFor();
  // Roadmap is a compact table: a collapsed row carries no record body, and
  // the groups and the server's ranked order are what the rows are.
  await page.goto(`${origin}/roadmap`);
  const list = page.getByRole('table', { name: 'Proposed', exact: true });
  await list.locator(`tr#${unruly.id}`).waitFor();
  assert.equal(await page.getByText(project.body, { exact: true }).count(), 0, 'a collapsed row must not carry the record body');
  const ranking = (await (await page.request.get(`${origin}/api/v1/roadmap`)).json()).data.ranked;
  assert.deepEqual(
    await list.locator('tbody tr[id]').evaluateAll((rows) => rows.map((row) => row.id)),
    ranking.filter((r) => r.project.status === 'Proposed').map((r) => r.project.id),
    'the table must keep the order the server ranked',
  );
  /* The seven statuses are the sections, in the order a reader asks about them,
     and the first three draw whether or not they hold anything — PLANNED
     especially, because a go-ahead with nothing underway is the state that had
     no home on this screen at all (R-46). The empty sections past the third are
     absent rather than drawn, so the page is the vocabulary and not a form. */
  assert.deepEqual(
    await page.locator('section[aria-label] h2').evaluateAll((heads) => heads.map((h) => h.textContent)),
    ['Active · 1', 'Planned · 0', 'Proposed · 2', 'Monitoring · 1', 'Completed · 1'],
    'the roadmap sections must be the seven statuses in order, with the first three drawn empty',
  );
  assert.deepEqual(
    await page.getByRole('table', { name: 'Active', exact: true }).locator('tbody tr[id]').evaluateAll((rows) => rows.map((row) => row.id)),
    [project.id],
  );
  await page.getByRole('table', { name: 'Planned', exact: true }).getByText('Nothing is waiting to start — everything with the go-ahead is underway.', { exact: true }).waitFor();
  await page.getByRole('table', { name: 'Monitoring', exact: true }).locator(`tr#${watching.id}`).getByText('—', { exact: true }).waitFor();
  /* A hidden record is in no section, and is still reachable: the flag says
     whether to draw the row, never what became of it, so the footnote names it
     with the status it kept. */
  assert.equal(await page.locator(`tr#${hidden.id}`).count(), 0, 'a hidden record must be absent from every section, not moved to one of its own');
  const footnote = page.getByText(/hidden record/);
  await footnote.waitFor();
  assert.match(await footnote.innerText(), /^1 hidden record is not listed above\./, `the footnote must count the hidden records: ${await footnote.innerText()}`);
  await footnote.getByRole('link', { name: hidden.id, exact: true }).click();
  await page.getByRole('dialog').getByText('Delivered through its successor initiatives.', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  /* Health, which the status cannot carry: an initiative can be Paused
     deliberately and Off track at the same time, and one field saying both was
     the conflation R-46 set out to end. Asserted through `data-status-role` for the reason the
     palette does — the role is what a reader sees, and a word with the wrong
     one is a sound page that misreads. */
  const unhealthy = page.locator(`tr#${project.id}`).locator('[data-status-role="failure"]');
  await unhealthy.getByText('Off track', { exact: true }).waitFor();
  await page.locator(`tr#${project.id}`).getByText('The fixture blocker has not been cleared and no date is held for it.', { exact: true }).waitFor();
  await page.locator(`tr#${watching.id}`).locator('[data-status-role="success"]').getByText('On track', { exact: true }).waitFor();
  /* And nothing claims a health nobody recorded. */
  assert.equal(await page.locator(`tr#${unruly.id}`).getByText(/On track|At risk|Off track/).count(), 0, 'a row with no recorded health must claim none');
  // The server's own explanation is the only place a row says these things.
  await page.locator(`tr#${shaping.id}`).getByText('Proposed, advances nothing stated', { exact: true }).waitFor();
  assert.equal(
    (await page.locator(`tr#${shaping.id}`).innerText()).match(/advances nothing stated/g).length,
    1,
    'the row must not render the same ranking fact twice',
  );
  /* The same two labelled readings as Work, from the same component, over
     Roadmap's own progress note — which is the project's latest 'updated' note
     and never its cost rollup. */
  await page.locator(`tr#${unruly.id}`).getByRole('button', { name: `Summary of ${unruly.id}`, exact: true }).click();
  const summary = page.locator(`[data-expanded-for="${unruly.id}"]`);
  await summary.getByText('Where it stands', { exact: true }).waitFor();
  await summary.getByText('The record opens', { exact: true }).waitFor();
  assert.match(await summary.locator('p').first().innerText(), /^Reconciled by the fixture operator\. — fixture, /);
  const preview = await summary.locator('p').nth(1).innerText();
  assert.ok(preview.startsWith('Filing provenance recorded when'), `the second reading is not the record's opening: ${preview.slice(0, 40)}`);
  assert.ok(preview.length <= 321 && preview.endsWith('…'), `the opening is not bounded: ${preview.length} characters`);
  assert.equal(await summary.getByRole('button', { name: 'History', exact: true }).count(), 0, 'an expanded row carries no history');
  const projectView = summary.getByRole('button', { name: /^Open full view/ });
  await projectView.waitFor();
  const projectViewLabel = (await projectView.textContent()).trim();
  assert.match(projectViewLabel, /^Open full view — this is the record's opening only/);
  assert.ok(projectViewLabel.includes(unruly.id), `the full-view control must name its record: ${projectViewLabel}`);
  const unshaped = page.locator(`tr#${shaping.id}`).getByRole('button', { name: `Summary of ${shaping.id}`, exact: true });
  await unshaped.click();
  await page.locator(`[data-expanded-for="${shaping.id}"]`).getByText('No progress has been recorded on this record yet.', { exact: true }).waitFor();
  await unshaped.click();
  await page.locator(`[data-expanded-for="${shaping.id}"]`).waitFor({ state: 'detached' });
  // Expansion is keyed by the record, so a refresh cannot close it.
  await page.waitForTimeout(15500);
  assert.equal(await page.locator(`[data-expanded-for="${unruly.id}"]`).count(), 1, 'refresh must keep the row expanded');
  // The complete project is a Sheet, reachable without expanding first, and
  // closing it returns to the control that opened it.
  await page.locator(`tr#${project.id}`).getByRole('button', { name: project.title, exact: true }).focus();
  await page.keyboard.press('Enter');
  const sheet = page.getByRole('dialog');
  await sheet.getByText(project.body, { exact: true }).waitFor();
  await sheet.getByText(/decided by Fixture operator/).waitFor();
  await sheet.getByText(/A consistent interface makes the work legible/).waitFor();
  await sheet.getByText(/Every operator reading benefits/).waitFor();
  await sheet.getByRole('button', { name: 'History', exact: true }).click();
  await sheet.getByText(/ship next set/).waitFor();
  await sheet.getByRole('button', { name: `Copy ${project.id}`, exact: true }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), project.id);
  for (const theme of ['light', 'dark']) for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate((value) => document.documentElement.className = value, theme);
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(dir, `shots/roadmap-record-${theme}-${width}.png`), animations: 'disabled' });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => document.documentElement.className = 'light');
  await page.keyboard.press('Escape');
  await sheet.waitFor({ state: 'detached' });
  assert.equal(
    await page.evaluate(() => document.activeElement?.textContent?.trim()),
    project.title,
    'closing the record must return focus to the control that opened it',
  );
  // The parked reason and its exit are in the record, not in the row.
  assert.equal(await page.locator(`tr#${unruly.id}`).getByText('Another project is the current focus.').count(), 0);
  await page.goto(`${origin}/roadmap#${unruly.id}`);
  await page.getByRole('dialog').getByText('Another project is the current focus. · Resumes when: The current focus ships.', { exact: true }).waitFor();
  /* What remains and what shipped, in the record. Three readings that look
     alike and are not, each with its denominator in the same sentence and the
     server's coverage printed verbatim — no percentage is derived from either,
     because tickets are filed as work is discovered and the denominator grows
     (R-46). */
  await page.goto(`${origin}/roadmap#${project.id}`);
  const initiative = page.getByRole('dialog');
  await initiative.getByText('What remains · 1 open of 3 tagged', { exact: true }).waitFor();
  /* The held row says WHY it is held, which is the field a reader would
     otherwise have to open the ticket to find. */
  await initiative.getByText(new RegExp(`${blocked.id} Held work must never read ready — open, unassigned · on hold: Waiting for the chosen spending window`)).waitFor();
  await initiative.getByText(/Recurring templates are standing work, listed apart from the open count/).first().waitFor();
  /* Two numbers, because they are two facts: one closed ticket left a commit
     behind and one closed with nothing to show, and naming the second would be
     reporting a claim as a milestone. */
  await initiative.getByText('What has shipped · 1 named of 1 closed with a recorded result, from 2 closed of 3 tagged', { exact: true }).waitFor();
  await initiative.getByText(new RegExp(`${accepted.id} An accepted release review says so`)).waitFor();
  assert.equal(await initiative.getByText(new RegExp(unproved.id)).count(), 0, 'a closed ticket with nothing to show is not a milestone');
  /* The record's own health, with the reason the store requires beside it. */
  await initiative.locator('[data-status-role="failure"]').getByText('Off track', { exact: true }).waitFor();
  /* The two new readings come BEFORE the body: a record can carry five
     thousand characters of filing history, and a reading under it is one
     nobody scrolls to. */
  assert.ok(
    (await initiative.innerText()).indexOf('What remains') < (await initiative.innerText()).indexOf(project.body.slice(0, 40)),
    'what remains must be read before the record body, not under it',
  );
  await page.goto(`${origin}/run`);
  await page.getByRole('table', { name: 'Loop status', exact: true }).waitFor();
  await page.getByText('BLOCKED', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Recent events for example-worker' }).click();
  await page.getByText(/a complete recent trace/).waitFor();
  await page.getByRole('button', { name: 'Build and installation details' }).click();
  await page.getByText(/supervisor: not running/).waitFor();
  /* Team. The three readings this view exists to keep apart are each asserted
     on the rendered page, because each of them is a way to mislead and none of
     them is visible in a JSON test (H-3001). */
  await page.goto(`${origin}/team`);
  await page.getByRole('table', { name: 'Team', exact: true }).waitFor();
  /* A configured file past its ratified cap, and one the shim could not read at
     all, both reach the top of the page — red for the one that stops a launch. */
  const attention = page.getByRole('alert').filter({ hasText: 'need your attention' });
  await attention.getByText(/over-cap\.md/).waitFor();
  await attention.getByText(/no-such-profile\.md \(cannot be read\)/).waitFor();
  assert.equal(await attention.getAttribute('data-status-role'), 'failure', 'an unreadable profile outranks an over-cap one');
  /* And the chip on the file itself, which is what `contextFileRole` decides.
     The alert above reads its role from that same function, so asserting only
     the alert would pass on a mapping flipped underneath it. */
  await page.getByRole('button', { name: 'cannot-be-read', exact: true }).click();
  /* EXACT text, because this seat's dialog now holds three red things whose
     words all contain "unreadable": the two required-context alerts, which
     quote `constitution unreadable, so what … cannot be derived`, and the file
     chip this assertion is about. A `hasText` substring resolved to all three
     and failed strict mode (H-3933). The chip's whole text is the one word. */
  assert.equal(
    await page.getByRole('dialog').locator('[data-status-role]').filter({ hasText: /^unreadable$/ }).getAttribute('data-status-role'),
    'failure', 'an unreadable configured file is red on the file itself, not only in the summary',
  );
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: "well-found", exact: true }).click();
  /* Composed, discovered and available, each in its own words. The memory
     corpus is reported beside the startup total and never inside it: the
     fixture seat's twelve lessons are an order of magnitude larger than
     everything it actually loads, so a view that added them in would say so. */
  const teamSheet = page.getByRole('dialog');
  await teamSheet.getByText(/Profile \d/).waitFor();
  await teamSheet.getByText(/Skills \d/).waitFor();
  await teamSheet.getByText(/Working tree \d/).waitFor();
  await teamSheet.getByText(/Rev does not compose these/).waitFor();
  await teamSheet.getByText(/13 files · roughly [\d,]+ tokens if every one were read/).waitFor();
  await teamSheet.getByText(/No whole-session cap is configured anywhere/).waitFor();
  await teamSheet.getByText(/the tool and MCP schemas the session is given/).waitFor();
  const startup = Number((await teamSheet.getByText(/^[\d,]+ tok$/).first().innerText()).replace(/[^\d]/g, ''));
  const corpus = Number((await teamSheet.getByText(/roughly [\d,]+ tokens/).innerText()).match(/roughly ([\d,]+)/)[1].replace(/,/g, ''));
  assert.ok(corpus > startup * 10, `the fixture corpus (${corpus}) must dwarf the startup reading (${startup}), or this distinction is untested`);
  /* The `--- Skill: … ---` header Rev writes before each appended skill is real
     prompt bytes belonging to no file. The page states it instead of letting
     the skill rows quietly fall short of the segment above them, and the
     segment counts it — `parts()` does that sum itself, so nothing but the
     rendered page proves this half of H-3009. */
  const framing = Number((await teamSheet.getByText(/^Plus [\d,]+ tokens that belong to no file/).innerText()).match(/Plus ([\d,]+)/)[1].replace(/,/g, ''));
  const skillFile = Number((await teamSheet.locator('[data-context-file="fixture-skill.md"]').getByText(/^[\d,]+ tok/).innerText()).replace(/[^\d]/g, ''));
  const skillsSegment = Number((await teamSheet.getByText(/^Skills [\d,]+$/).innerText()).match(/([\d,]+)/)[1].replace(/,/g, ''));
  assert.ok(framing > 0, 'the skill headers must be counted, not reported as a zero');
  assert.equal(skillsSegment, skillFile + framing, `the Skills segment (${skillsSegment}) must be the one fixture skill (${skillFile}) plus its header (${framing})`);

  /* Every configured agent the roster gives NO loop, which the table above
     cannot hold: a row's state, spend, inventory and receipt all come from
     having a loop. The live roster has four of these and GP's has four, and
     before this section the page counted its loops and called them the
     configured members (H-3933). Asserted on the rendered page because an
     absent section passes a JSON test by having nothing to disagree with. */
  await page.keyboard.press('Escape');
  const unseated = page.getByRole('region', { name: 'Configured agents with no Rev loop' });
  await unseated.getByText(/2 constitutions sit beside the ones the roster names/).waitFor();
  /* The honoured one: the ad-hoc route is the only one configured for it, and
     what it would be GIVEN is stated — never a roster line to add, because
     there is no [loops.<agent>] section to add it to (H-3912). */
  const honoured = unseated.locator('[data-agent-without-loop="fixture-no-loop"]');
  await honoured.getByText('no Rev loop').waitFor();
  await honoured.getByText(/given 1 body by the launcher itself/).waitFor();
  await honoured.getByText(/roster — not configured here/).waitFor();
  await honoured.getByText(/summon — not configured here · unsupported/).waitFor();
  await honoured.getByText(/No run of this agent is measured here/).waitFor();
  assert.match(await honoured.getByText(/^Contract [0-9a-f]{16} ·/).innerText(), /derivation/, 'the version a receipt would name is on the page, or no evidence could say which reading it is about');
  /* And the one whose claim nothing answers to — red, and at the top of the
     page, so it does not need this section scrolled to. */
  const broken = unseated.locator('[data-agent-without-loop="fixture-no-loop-broken"]');
  assert.equal(
    await broken.locator('[data-status-role]').filter({ hasText: /launch refused/ }).getAttribute('data-status-role'),
    'failure', 'an agent whose required body nothing answers to is red on its own block',
  );
  const unseatedAlert = page.getByRole('alert').filter({ hasText: 'with no loop claims context it cannot be given' });
  await unseatedAlert.getByText(/fixture-no-loop-broken/).waitFor();
  assert.equal(await unseatedAlert.getAttribute('data-status-role'), 'failure');
  /* Its own alert and not the seat refusal's: no loop is stopped by this, and
     "seats are refused" would send a reader looking for one that is. */
  assert.match(await unseatedAlert.innerText(), /no loop is stopped by this/);
  await page.getByRole('button', { name: "well-found", exact: true }).click();

  /* The execution-policy half of R-57, on the rendered page: not what the
     launch delivers to a session, but what the machine does when that session
     commits. Asserted here because the section can only be proved by running
     the surface — a resolver test green on five states says nothing about a
     block that renders nowhere, which is how the loop-counting heading went
     unseen for six increments (H-3933). The sheet is already open from the
     click above; re-clicking the row button times out behind the dialog. */
  const policy = teamSheet.getByRole('region', { name: 'Execution policy' });
  /* Addressed per axis and never region-wide. This block is three axes now,
     and the memory axis badges amber here correctly — so a region-wide count
     read that badge as an authorship badge and failed this whole gate on it
     for two commits (H-3946). The three handles are the three names the
     installation itself serves in `axes`, asserted at the foot of the block. */
  const axis = (name) => policy.locator(`[data-axis="${name}"]`);
  const authorship = axis('authorship');
  /* The two fields, kept apart as git keeps them: the author is the machine's
     own identity at the seat's cwd, the committer is the seat. Reading the
     same name in both is the H-3898 defect. */
  await authorship.getByText('Fixture Owner').waitFor();
  await authorship.getByText('fixture-owner@example.com').waitFor();
  await authorship.getByText('well-found <well-found@crew.local>').waitFor();
  await authorship.getByText(/cannot displace it/).waitFor();
  /* One origin, named, so the reader can check where the answer came from —
     and that it is the fixture's config and not the machine's. */
  assert.match(await authorship.locator('[data-identity-field="user.name"]').innerText(), /one config file sets it — file:/);
  /* Enforced takes no colour on its own axis, and the row says nothing: a
     surface that badged every correct seat would make the one finding
     invisible. */
  assert.equal(await authorship.locator('[data-status-role]').count(), 0, 'an enforced authorship policy takes no colour');

  /* The other two axes of the same block, which rendered for six increments
     with nothing on this surface asserting them — the exact gap the comment
     above says this section exists to close, reopened one axis over. */
  const memory = axis('memory');
  /* Both readings, which is the discrimination a single boolean would have
     hidden: the launcher's env override closes the channel for every session it
     starts whatever the cwd, while a desk session or a summon here is closed
     only by this cwd's own project setting — and this fixture seat has no
     settings file, so it is open. H-3899 ran unseen for 65 days because the
     half that was closed was the half anyone looked at. */
  await memory.getByText('host memory closed', { exact: true }).waitFor();
  await memory.getByText('host memory open', { exact: true }).waitFor();
  await memory.getByText(/CLAUDE_CODE_DISABLE_AUTO_MEMORY=1/).waitFor();
  await memory.getByText(/does not walk up to the repo root/).waitFor();
  const memoryBadge = memory.locator('[data-status-role]');
  assert.equal(await memoryBadge.getAttribute('data-status-role'), 'attention',
    'an open host-memory channel is amber: nothing is down, but it is the condition H-3899 ran under');
  assert.match(await memoryBadge.innerText(), /host memory open here/);

  const capabilities = axis('capabilities');
  /* The work record's own declaration, through the page: the tools it refuses
     this seat's loop identity, each with the reason. The list is asserted
     whole, so narrowing the served catalogue without saying so here reds —
     which is what went unsaid when it was narrowed (H-3900). */
  assert.deepEqual(
    await capabilities.locator('[data-withheld]').evaluateAll((els) => els.map((e) => e.getAttribute('data-withheld'))),
    ['helmo_answer_ticket', 'helmo_set_workstream', 'helmo_acknowledge_notice'],
    'the page states exactly the tools the work record withholds',
  );
  await capabilities.getByText(/an answer is the human's decision/).waitFor();
  await capabilities.getByText(/rev:well-found/).waitFor();
  assert.equal(await capabilities.locator('[data-status-role]').count(), 0,
    'a resolved capability scope takes no colour: a withheld capability is the system working');

  /* The installation's own list of what it answers about, which is what tells a
     consumer reading an older Helmo that it states fewer axes rather than that
     nothing is enforced. Asserted here because it is derived from the served
     object's keys, so a fourth axis that renders without being declared — or a
     declaration without a block — is a disagreement only this surface sees. */
  await policy.getByText('Axes stated by this installation: authorship, memory, capabilities.').waitFor();
  await page.keyboard.press('Escape');
  /* Both readings on one table, which is the discrimination a single-state
     fixture cannot give: `well-found` is the one seat with a repository and a
     stated identity, and every other fixture seat resolves none under the
     GIT_CONFIG_GLOBAL above — so an unpinned author is badged on the row, in
     amber, and the enforced one is not badged at all. A surface that badged
     every seat would bury the finding; one that badged none would hide it. */
  const teamTable = page.getByRole('table', { name: 'Team', exact: true });
  /* Rows are addressed by the member button they contain: TableRow carries
     tanstack's own row id, which is the row INDEX unless a getRowId is set, so
     `tr#pair` waits forever on an element that was never going to exist. */
  const rowFor = (name) => teamTable.getByRole('row').filter({ has: page.getByRole('button', { name, exact: true }) });
  const unpinned = rowFor('pair').locator('[data-status-role]').filter({ hasText: 'author not pinned' });
  assert.equal(await unpinned.getAttribute('data-status-role'), 'attention', 'an unpinned author is amber: no session is broken, but nothing holds the field');
  assert.doesNotMatch(
    await rowFor('well-found').innerText(),
    /author not pinned|author is an agent/,
    'the one seat whose authorship is pinned must carry no authorship badge',
  );
  assert.doesNotMatch(
    await teamTable.innerText(),
    /author is an agent/,
    'no fixture seat has a seat address in its author field, so no row may claim the red state',
  );
  await page.getByRole('button', { name: 'well-found', exact: true }).click();

  /* The bounded file route, through the page: a file the inventory names reads,
     and the reading is the file rather than a summary of it. */
  await teamSheet.getByRole('button', { name: 'Read fixture-skill.md' }).click();
  await teamSheet.getByText('A fixture roster skill, appended to the constitution at spawn.').waitFor();
  await page.keyboard.press('Escape');
  /* The period really re-reads the server rather than re-labelling the page. */
  await page.getByRole('button', { name: '24 hours' }).click();
  await page.getByRole('button', { name: '24 hours' }).and(page.locator('[aria-pressed="true"]')).waitFor();
  await page.getByRole('button', { name: "well-found", exact: true }).click();
  await page.getByRole('dialog').getByText(/USAGE · 24 HOURS|Usage · 24 hours/i).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '7 days' }).click();
  /* A row's surface is not fixed, and the layouts above only ever measured it
     at rest. Upstream's TableRow tints on hover and for as long as a row stays
     expanded (`hover:bg-muted/50`, `has-aria-expanded:bg-muted/50`), and both
     tints are translucent — the case the compositing above exists for.

     Each state is proved to have actually moved the surface before a role on it
     is measured: a hover that silently did nothing would otherwise re-measure
     the resting row and pass. */
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${origin}/work`);
  const movingRow = page.locator(`tr#${moving.id}`);
  await movingRow.getByText('In motion', { exact: true }).waitFor();
  const movedFrom = ([id, was]) => getComputedStyle(document.getElementById(id)).backgroundColor !== was;
  for (const theme of ['light', 'dark']) {
    await page.evaluate((value) => document.documentElement.className = value, theme);
    const resting = await movingRow.evaluate((el) => getComputedStyle(el).backgroundColor);
    await movingRow.hover();
    await page.waitForFunction(movedFrom, [moving.id, resting]);
    assert.ok(await measurePalette('a hovered row', theme) > 0, `${theme}: a hovered row carried no role to measure`);
    /* Expanded is the same tint but it outlives the pointer, so it is the one a
       reader actually sits in front of. Measured with the mouse taken away, or
       it would just be the hover case again. */
    const summary = movingRow.getByRole('button', { name: `Summary of ${moving.id}`, exact: true });
    await summary.click();
    await page.locator(`[data-expanded-for="${moving.id}"]`).waitFor();
    await page.mouse.move(0, 0);
    await page.waitForFunction(movedFrom, [moving.id, resting]);
    assert.ok(await measurePalette('an expanded row', theme) > 0, `${theme}: an expanded row carried no role to measure`);
    await summary.click();
    await page.locator(`[data-expanded-for="${moving.id}"]`).waitFor({ state: 'detached' });
  }
  /* Why those two measurements stay true as the product grows: every role in a
     row paints its own opaque tint, so whatever the row does behind it cannot
     change the ratio. `inkRole` is the exception that would break that — ink on
     whatever happens to be underneath — and this is what fails on the day one
     is put in a row, naming the reason rather than a colour. */
  assert.deepEqual(
    await page.evaluate(() => [...document.querySelectorAll('tr [data-status-role], tr [class*="--helmo-"]')]
      .filter((el) => !el.dataset.statusRole && !String(el.className).includes('bg-[var(--helmo-'))
      .map((el) => el.textContent.trim().slice(0, 40))),
    [],
    'a role inside a table row carries ink with no tint of its own, so a hovered or expanded row changes the surface under it',
  );
  await page.evaluate(() => document.documentElement.className = 'light');
  /* Overview's condensed roster (H-3091). Read here rather than left to the
     layout walk below, because an empty widget draws its own "no agents" copy,
     audits clean, and reports 30 layouts verified: the seed is the only part
     that makes this card's pass a statement about the product. */
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${origin}/overview`);
  await page.locator('[aria-label="Team now"]').waitFor();
  const overviewCards = await page.evaluate(() => [...document.querySelectorAll('[aria-label="Overview readings"] > [data-slot="card"]')]
    .map((card) => ({ label: card.getAttribute('aria-label'), top: Math.round(card.getBoundingClientRect().top), height: Math.round(card.getBoundingClientRect().height), bottom: Math.round(card.getBoundingClientRect().bottom) })));
  assert.deepEqual(overviewCards.map((card) => card.label), ['Team now', 'What happens next', 'Team activity', 'Results · Past 24 hours', 'Roadmap now']);
  assert.ok(overviewCards.slice(0, 4).every((card) => card.top < 800), `one of the established Overview readings starts below the 1280×800 fold: ${JSON.stringify(overviewCards)}`);
  /* The incident band (H-3216). The fixture's incident is unresolved and was
     recorded as still happening, so the band is drawn here — and the four
     readings above were measured WITH it in place, which is the whole reason
     it is a band and not a card: an incident may push Arthur's readings down,
     an ordinary day may not, and on an ordinary day this draws nothing. */
  const band = page.locator('[aria-label="Incident notices"]');
  await band.waitFor();
  const bandReading = await band.evaluate((el) => ({
    text: el.textContent.replace(/\s+/g, ' ').trim(),
    role: el.dataset.statusRole,
    top: Math.round(el.getBoundingClientRect().top),
    opens: [...el.querySelectorAll('a')].map((a) => a.getAttribute('href')),
  }));
  assert.match(bandReading.text, /1 unresolved incident/, `the band does not say what is live: ${bandReading.text}`);
  assert.match(bandReading.text, /· still happening/, `the band does not say the incident is ongoing: ${bandReading.text}`);
  assert.match(bandReading.text, /Nothing here is waiting on you/);
  assert.equal(bandReading.role, 'failure', 'an incident recorded as still happening must be the loudest thing on the page');
  assert.ok(bandReading.opens.includes(`/incidents/${incident.id}`), `the band does not open the incident it names: ${bandReading.opens.join(', ')}`);
  assert.ok(bandReading.top < overviewCards[0].top, 'the notice is drawn below the readings it is supposed to interrupt');
  console.log(`Overview incident band: ${bandReading.text}`);
  assert.equal(await page.locator('h1').count(), 1, 'Overview must have one shared page title');
  console.log(`Overview at 1280×800: ${overviewCards.map((card) => `${card.label} ${card.height}px high, top ${card.top}px, bottom ${card.bottom}px`).join('; ')}`);
  await page.setViewportSize({ width: 390, height: 800 });
  const narrowOverviewCards = await page.locator('[aria-label="Overview readings"] > [data-slot="card"]').evaluateAll((cards) => cards.map((card) => card.getAttribute('aria-label')));
  assert.deepEqual(narrowOverviewCards, ['Team now', 'What happens next', 'Team activity', 'Results · Past 24 hours', 'Roadmap now'], 'the narrow Overview preserves the established readings and adds the approved roadmap card');
  const roadmapNow = page.locator('[aria-label="Roadmap now"]');
  const roadmapReading = (await (await fetch(`${origin}/api/v1/overview`)).json()).data.roadmap_now;
  const pipeline = await roadmapNow.locator('dl > div').evaluateAll((rows) => rows.map((row) => [row.querySelector('dt').textContent, Number(row.querySelector('dd').textContent)]));
  assert.deepEqual(Object.fromEntries(pipeline), roadmapReading.counts);
  assert.ok((await roadmapNow.textContent()).includes('The fixture blocker has not been cleared and no date is held for it.'));
  assert.ok(!(await roadmapNow.textContent()).includes(hidden.title));
  await roadmapNow.locator(`a[href="/roadmap#${project.id}"]`).click();
  await page.getByRole('dialog').waitFor();
  assert.ok((await page.getByRole('dialog').textContent()).includes(project.title), 'the concern link opens its own roadmap record');
  await page.goto(`${origin}/overview`);
  await page.locator('[aria-label="Team now"]').waitFor();
  const teamNow = page.locator('[aria-label="Team now"]');
  await teamNow.getByText('Team now', { exact: true }).waitFor();
  /* Element by element rather than `textContent`: nothing in this card puts a
     space between the name, the chip and the reason, so one string would read
     as "example-workerBlockedThe fixture worker…" and a per-field assertion
     would be matching an artifact of the markup. */
  const roster = await teamNow.evaluate((el) => [...el.querySelectorAll('li')]
    .map((li) => [...li.children].map((child) => child.textContent.replace(/\s+/g, ' ').trim()).join(' ')));
  /* Every seat the roster configures, each one exactly once: a seat served by
     two sessions is one agent, which is the whole reason this document rolls
     up rather than listing loops. */
  assert.deepEqual(
    roster.map((row) => row.split(' ')[0]),
    ['example-worker', 'well-found', 'over-its-cap', 'cannot-be-read', 'wedged-worker', 'pair'],
    `the condensed roster is not the fixture's own seats: ${JSON.stringify(roster)}`,
  );
  for (const [seat, reading] of Object.entries({
    'well-found': new RegExp(`^well-found Working ${seatHolds.id}$`),
    'over-its-cap': /^over-its-cap Awaiting work$/,
    // The reason is in the glance view for the two states that need Arthur,
    // and this is the one that proves it is rendered rather than merely sent.
    'example-worker': /^example-worker Blocked The fixture worker has downed tools/,
    'cannot-be-read': /^cannot-be-read Stopped$/,
    'wedged-worker': /^wedged-worker Failed The fixture worker cannot reach Helm\.$/,
    // Two sessions, one chip, and the count that says so.
    pair: /^pair Working 2 sessions$/,
  })) {
    const row = roster.find((text) => text.startsWith(`${seat} `)) ?? '';
    assert.match(row, reading, `${seat}'s reading on the condensed roster`);
  }
  /* The disclosure, which no server-rendered proof can see: a closed
     Collapsible renders none of its content. Both of the pooled seat's
     sessions are named under it, with their own state words, so the roll-up is
     checkable rather than taken on trust. */
  await teamNow.getByRole('button', { name: 'Session detail', exact: true }).click();
  await teamNow.getByText(/pair · session pair-2 · IDLE/).waitFor();
  await teamNow.getByText(/^pair · RUNNING · fixture$/).waitFor();
  /* And the fifteen-second refresh does not take it away again. The card is
     redrawn from a new reading every poll, so a disclosure a reader opened to
     understand a blockage has to survive one — closing under them is how a
     page that updates itself becomes one nobody can read. */
  const refreshed = await page.getByText(/^Refreshed /).innerText();
  await page.waitForFunction(
    (was) => [...document.querySelectorAll('p')].some((p) => p.textContent.startsWith('Refreshed ') && p.textContent !== was),
    refreshed,
    { timeout: 30_000 },
  );
  await teamNow.getByText(/pair · session pair-2 · IDLE/).waitFor({ timeout: 1_000 });
  /* Overview's forecast (H-3089), read here for the same reason as the roster
     above: a card with no admitted work draws its own honest copy, audits
     clean, and reports 30 layouts verified. */
  const runway = page.locator('[aria-label="What happens next"]');
  await runway.getByText('What happens next', { exact: true }).waitFor();
  const forecastRows = await runway.evaluate((el) => [...el.querySelectorAll('ol > li')]
    .map((li) => [...li.children].map((c) => c.textContent.replace(/\s+/g, ' ').trim()).join(' ') || li.textContent.trim()));
  /* The work a configured seat can really draw, in queue order, with the seat
     accountable for each — and the count of the rest, because the glance view
     stops at three. */
  assert.deepEqual(
    forecastRows,
    [
      `${seatHolds.id} The work a configured seat is holding well-found timing unknown`,
      `${nextUp.id} The next thing a configured seat will do well-found timing unknown`,
      `${alsoNext.id} And the one after it pair timing unknown`,
      // Four outcomes, not five: the held ticket is excluded, which is the
      // whole point of admitting work rather than listing the backlog.
      '+1 more in the forecast',
    ],
    `the forecast is not the work this fixture's seats can draw: ${JSON.stringify(forecastRows)}`,
  );
  /* The fresh-installation headline, said in words rather than drawn as a zero.
     This fixture records no claim-to-close time anywhere, and a card that
     answered "0 minutes" to that would be the single worst reading it could
     give. */
  await runway.getByText('Hours unavailable').waitFor();
  await runway.getByText(/comparable closed build work to measure \(0 of 5 needed\)/).waitFor();
  /* The step Arthur keeps, named even though nothing can time it. */
  await runway.getByText(/Publishing needs Arthur, timing unknown/).waitFor();
  /* And the basis behind the disclosure, which no server-rendered proof sees. */
  await runway.getByRole('button', { name: 'How this was estimated', exact: true }).click();
  await runway.getByText(/25th to 75th percentile/).waitFor();
  await runway.getByText(new RegExp(`${notRunway.id} Deliberately held work is not runway . Deliberately held`)).waitFor();
  await runway.getByText(/Seats counted as able to continue/).waitFor();
  /* ---------- Overview's activity reading (H-3090) ----------

     Read here because a BAR is the one thing no server-rendered proof can see:
     the chart container measures itself, so under `renderToStaticMarkup` it is
     an empty div and every assertion about a drawn bar has to be made in a
     browser. `test/team-activity.test.mjs` proves the words and the numbers
     table; this proves there is a chart, that it is scaled per series, that it
     reads in both themes, and that the other range and the numbers are
     reachable. */
  const activity = page.locator('[aria-label="Team activity"]');
  await activity.getByText('Team activity', { exact: true }).waitFor();
  await activity.getByText(/heights compare along a row and never between rows/).waitFor();
  /* Each series' own total and its own ceiling, printed because the scale is
     per series and two bars of one height are not two equal quantities. The
     figures come from the fixture's backdated spend, so this is also the proof
     that the tokens series reads an agent's own write AND a meter's. */
  await activity.getByText('Tokens reported', { exact: true }).waitFor();
  await activity.getByText(/502,000 tokens in this period · scaled to its own peak of 412,000 tokens/).waitFor();
  await activity.getByText(/Tickets completed/).waitFor();
  await activity.getByText(/New requests for you/).waitFor();

  /* The numbers first, because they are what the bars are measured against:
     the textual alternative is not a supplement here, it is the record the
     drawing has to agree with. Behind one disclosure, so no server-rendered
     proof sees it. */
  await activity.getByRole('button', { name: 'Show the numbers', exact: true }).click();
  await activity.getByText(/counted when the figure was REPORTED/).waitFor();
  const table = () => activity.evaluate((card) => [...card.querySelectorAll('tbody tr')]
    .map((row) => [...row.children].map((cell) => cell.textContent.replace(/\s+/g, ' ').trim())));
  const hourly = await table();
  assert.equal(hourly.length, 24, 'twenty-four hourly rows');
  assert.match(hourly.at(-1)[0], /still filling/);
  /* The negative hour: a meter cancelled a self-reported figure there, and the
     net belongs to the hour the CORRECTION was reported in. Drawn as it is,
     never clamped to zero. */
  assert.ok(hourly.some((row) => row[1] === '-90,000'), `no hour nets negative: ${JSON.stringify(hourly.map((r) => r[1]))}`);
  /* Several different hours carrying several different figures — the thing a
     fixture written all in one second cannot show. */
  const nonZero = [1, 2, 3].map((column) => hourly.filter((row) => row[column] !== '0' && row[column] !== 'no record').length);
  assert.deepEqual(nonZero, [3, 5, 3], `the day's reading is not the backdated fixture: ${JSON.stringify(hourly)}`);

  /** Every chart's drawn bars, and the colours they were drawn in, measured in
   *  the current theme. */
  const readBars = () => activity.evaluate((card) => {
    const ctx = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
    ctx.globalCompositeOperation = 'copy';
    const srgb = (css) => {
      ctx.fillStyle = '#000';
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      return `rgb(${r}, ${g}, ${b})`;
    };
    return [...card.querySelectorAll('[data-slot="chart"]')].map((chart) => {
      const bars = [...chart.querySelectorAll('.recharts-bar-rectangle path')];
      return {
        bars: bars.length,
        bands: chart.querySelectorAll('.recharts-reference-area').length,
        tallest: Math.max(0, ...bars.map((bar) => bar.getBoundingClientRect().height)),
        fill: srgb(getComputedStyle(bars[0] ?? chart).fill),
        ground: srgb(getComputedStyle(chart.closest('[data-slot="card"]')).backgroundColor),
      };
    });
  });
  for (const theme of ['light', 'dark']) {
    await page.evaluate((value) => document.documentElement.className = value, theme);
    await page.waitForTimeout(250);
    const charts = await readBars();
    assert.equal(charts.length, 3, 'three series, three charts');
    for (const [i, chart] of charts.entries()) {
      /* Bars, really drawn, one for every figure the table carries. A chart
         with no rectangles is the failure this whole block exists for: it looks
         exactly like a quiet period. Recharts draws nothing for a zero, which
         is why the band below is what tells an unrecorded bucket from an empty
         one. */
      assert.equal(chart.bars, nonZero[i], `${theme}: series ${i} drew ${chart.bars} bars for ${nonZero[i]} recorded figures`);
      /* And one of them standing up. Per-series scaling means the peak bucket
         of EVERY series reaches the top of its own row, however small its
         number is, so a series whose tallest bar is a few pixels is a series
         scaled against someone else's maximum. */
      assert.ok(chart.tallest >= 24, `${theme}: series ${i}'s tallest bar is ${chart.tallest.toFixed(1)}px`);
      /* A bar nobody can see is not a reading. The preset's chart ramp is one
         sequence used in BOTH themes, and its ends vanish: `--chart-1` measures
         1.51:1 on the light card and `--chart-5` 1.14:1 on the dark one. The
         floor is what rejects them — the step this card uses measures 5.10 and
         3.48 — rather than a fixed ratio, which would only pin today's choice. */
      const standsOff = contrast(chart.fill, chart.ground);
      assert.ok(standsOff >= 2, `${theme}: series ${i}'s bars read ${standsOff.toFixed(2)}:1 against the card (${chart.fill} on ${chart.ground})`);
      /* No band in the day view: this fixture was recording through all of it,
         so every bucket is a real figure or a real zero. */
      assert.equal(chart.bands, 0, `${theme}: series ${i} shades a day bucket the record covers`);
    }
  }
  await page.evaluate(() => document.documentElement.className = 'light');

  /* An exact figure from the KEYBOARD, not only from a pointer. Arthur asked
     for every value to be reachable by hover, focus and touch; hover and touch
     share recharts' pointer path, and this is the one of the three that a
     keyboard-only reader depends on and that nothing else here would notice
     losing. */
  const surface = activity.locator('[data-slot="chart"] .recharts-surface').first();
  await surface.focus();
  assert.equal(
    await surface.evaluate((el) => document.activeElement === el || el.contains(document.activeElement)),
    true,
    'the chart is not reachable by keyboard: recharts\u2019 accessibility layer did not take focus',
  );
  await page.keyboard.press('ArrowRight');
  await activity.locator('.recharts-tooltip-wrapper').getByText(/tokens$/).waitFor();

  /* The other range Arthur asked for, which is a different section of one
     reading and not a refetch: one `as_of`, both ranges. */
  await activity.getByRole('button', { name: 'Week', exact: true }).click();
  await activity.getByText(/the past 7 days, in days/).waitFor();
  const daily = await table();
  assert.equal(daily.length, 7, 'seven daily rows');
  assert.ok(daily.some((row) => row.at(-1) === '24 h'), `no whole day in the week: ${JSON.stringify(daily)}`);
  /* And the span this installation was not recording through: unknown in the
     table, a shaded band on every chart, and said in words — never a run of
     zeroes. */
  const unrecorded = daily.filter((row) => row.includes('no record'));
  assert.ok(unrecorded.length >= 1 && unrecorded.length <= 3, `the unrecorded band is ${unrecorded.length} of 7 days`);
  await activity.getByText(/shaded band is before this installation began recording/).waitFor();
  const banded = await readBars();
  for (const [i, chart] of banded.entries()) assert.equal(chart.bands, 1, `series ${i} draws ${chart.bands} bands for the unrecorded span`);
  /* And the reader's choice survives the fifteen-second refresh, as the
     roster's disclosure does above: a card redrawn from a new reading every
     poll must not put a reader back on the range they navigated away from. */
  const drawn = await page.getByText(/^Refreshed /).innerText();
  await page.waitForFunction(
    (was) => [...document.querySelectorAll('p')].some((p) => p.textContent.startsWith('Refreshed ') && p.textContent !== was),
    drawn,
    { timeout: 30_000 },
  );
  await activity.getByText(/the past 7 days, in days/).waitFor({ timeout: 1_000 });
  assert.equal((await table()).length, 7, 'the refresh closed the numbers or put the reader back on the day');

  /* And the board behind the band: what Arthur has been told about this
     incident, on the page that holds the incident records (H-3216). Read here
     rather than left to the layout walk below, because an unwired board and a
     quiet record draw exactly alike. */
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${origin}/incidents`);
  const board = page.locator('table[aria-label="Incident notice record"]');
  await board.waitFor();
  const told = await board.evaluate((el) => [...el.querySelectorAll('tbody tr')].map((row) =>
    [...row.querySelectorAll('[data-column]')].map((cell) => cell.textContent.replace(/\s+/g, ' ').trim())));
  assert.equal(told.length, 1, `the notice board drew ${told.length} rows for one recorded incident: ${JSON.stringify(told)}`);
  assert.deepEqual(told[0].slice(0, 3), [incident.id, 'Identified', 'Opened on the record'], JSON.stringify(told[0]));
  await page.getByText(/at identification, at every material change and at verified resolution/).waitFor();
  console.log(`Incidents notice board: ${told.map((row) => row.join(' · ')).join('; ')}`);

  const areas = ['overview', 'incidents', `incidents/${incident.id}`, 'history', 'work', 'roadmap', 'team', 'run'], themes = ['light', 'dark'], widths = [390, 640, 1280];
  const audited = [];
  /* Where the horizontal fold falls on a phone. Nothing above can see this:
     the page itself never overflows — the table scrolls inside its own
     container — so `measure.overflow` is 0 on a row whose state is cut in
     half, which is what shipped (H-2981: "In moti" on Work at 390, and
     Roadmap's "Ship next" cut harder). Which columns have to be readable
     without scrolling is each view's own call, declared on its table rather
     than known here; everything after them is what the region's label offers
     to scroll for. */
  const cut = [], folds = [];
  /* And whether the groups of one view line up. Each group is its own table, so
     under auto layout each sized its columns from its own content and Work's
     State column started at x317 in two groups and x340 in the third — a view
     with no straight edge to run an eye down (H-2988). `table-fixed` and a
     declared width per column make the geometry a property of the view rather
     than of which records happen to be in a group, which is also what makes
     this measurable on a fixture at all. */
  const shapes = new Map();
  /* And whether anything is wider than the column holding it. Fixed layout is
     what makes a column's width a decision rather than a consequence, and the
     thing it gives up is the browser's own guarantee that content fits: a cell
     that cannot wrap simply reaches across its neighbour, with nothing in the
     page's own overflow to show for it. Each width is sized to the widest thing
     the real record asks it to carry, so this is the measurement that keeps
     that true as the words change. */
  const spill = [];
  /* Every expanded preview measured at 390 — see where they are pushed. */
  const previews = [];
  for (const area of areas) for (const theme of themes) for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${origin}/${area}`);
    await page.getByText(/Refreshed .*updates every/).waitFor();
    await page.evaluate((value) => document.documentElement.className = value, theme);
    await page.waitForTimeout(250);
    const measure = await page.evaluate(() => ({ font: getComputedStyle(document.body).fontFamily, overflow: document.documentElement.scrollWidth - innerWidth }));
    assert.match(measure.font, /Inter/);
    assert.ok(measure.overflow <= 1, `${area} ${theme} ${width}: ${measure.overflow}px overflow`);
    await measurePalette(`${area} ${width}`, theme);
    await page.addScriptTag({ path: axeSource });
    const audit = await page.evaluate(async () => (await window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } })).violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => ({ target: n.target, failureSummary: n.failureSummary })) })));
    assert.deepEqual(audit, [], `${area} ${theme} ${width} accessibility violations: ${JSON.stringify(audit)}`);
    audited.push(`${area}/${theme}/${width}`);
    await page.screenshot({ path: join(dir, `shots/${area}-${theme}-${width}.png`), fullPage: true, animations: 'disabled' });
    if (width === 390) {
      /* By `data-column`, never by the words in the cell: a state renamed
         tomorrow must still be measured rather than silently skipped.

         And by the columns the TABLE declares above its fold, never by a column
         id this check happens to know. Keyed on "state" it measured Work and
         Roadmap — the two views with a column of that name — and silently
         skipped Team, whose state badge lives inside its member cell, so the
         one view added since could have put its subject beyond the fold under a
         green run (H-3001). A table that declares nothing is itself a failure
         below: the skip is what has to be impossible, not merely unlikely. */
      const measured = await page.evaluate(() => [...document.querySelectorAll('[data-slot="table-container"]')].flatMap((container) => {
        const table = container.querySelector('table');
        const edge = container.getBoundingClientRect().left + container.clientWidth;
        const label = table?.getAttribute('aria-label');
        const declared = (table?.dataset.aboveFold ?? '').split(' ').filter(Boolean);
        if (!declared.length) return [{ table: label, column: null, text: '', over: 0 }];
        return declared.map((column) => {
          /* The header's box is the column's geometry under fixed layout, and
             the body cell is what a reader actually reads — measure the box,
             report the words. */
          const th = container.querySelector(`thead th[data-column="${column}"]`);
          const cell = container.querySelector(`tbody [data-column="${column}"]`);
          return {
            table: label,
            column,
            text: (cell ?? th)?.textContent.trim() ?? '',
            over: th ? Math.round(th.getBoundingClientRect().right - edge) : NaN,
          };
        });
      }));
      for (const row of measured) {
        if (row.column === null) cut.push(`${area} ${theme}: ${row.table} declares no above-fold columns, so its fold is unmeasured`);
        else if (Number.isNaN(row.over)) cut.push(`${area} ${theme}: ${row.table} declares "${row.column}" above the fold and has no such column`);
        else if (row.over > 0) cut.push(`${area} ${theme}: ${row.table} cuts ${row.column} ("${row.text}") by ${row.over}px`);
      }
      folds.push(...measured.filter((row) => row.column !== null));
      /* And an expanded row's preview, which is a different measurement from
         the columns above it. A disclosure cell spans every column, so it
         inherited the table's min-width and wrapped its words at 588 inside a
         390 window: a third of every line of Work's preview was past the fold,
         to be scrolled to line by line. A short reading you cannot read in one
         pass is not one, and nothing here could see it — the fold check reads
         declared columns, and a disclosure cell has none. */
      // Nothing is expanded on a freshly loaded page; open the first row of
      // every table so there is a preview to measure at all.
      for (const toggle of await page.locator('tbody tr[id] button[aria-expanded="false"]').all()) {
        if (await toggle.isVisible()) await toggle.click();
      }
      await page.waitForTimeout(250);
      previews.push(...(await page.evaluate(() => [...document.querySelectorAll('[data-expanded-for]')].map((cell) => {
        const scroller = cell.closest('[data-slot="table-container"]');
        const content = cell.firstElementChild;
        return { id: cell.dataset.expandedFor, over: Math.round(content.getBoundingClientRect().width - scroller.clientWidth) };
      }))).map((item) => ({ ...item, where: `${area} ${theme}` })));
    }
    /* By offset and width from the table's own left edge, never from the
       viewport: a view whose groups agree is one shape however the page around
       them is laid out. */
    const geometry = await page.evaluate(() => [...document.querySelectorAll('[data-slot="table-container"]')].map((container) => {
      const table = container.querySelector('table');
      const left = table.getBoundingClientRect().left;
      const heads = [...container.querySelectorAll('thead th[data-column]')];
      return {
        columns: heads.map((th) => th.dataset.column).join(' '),
        shape: heads
          .map((th) => `${th.dataset.column}@${Math.round(th.getBoundingClientRect().left - left)}+${Math.round(th.getBoundingClientRect().width)}`)
          .join(' '),
      };
    }));
    /* Grouped by which COLUMNS a table has, not merely by being on the same
       page. Equivalence is what this check is about, and Incidents now draws
       two tables that are not groups of one view — the incident records and
       the notice board behind them (H-3216) — so every table on a page being
       one shape was never the invariant. Two tables with the same columns
       still have to line up, which is Work's and Roadmap's groups and the 12
       below. */
    for (const columns of new Set(geometry.map((table) => table.columns))) {
      const group = geometry.filter((table) => table.columns === columns);
      if (group.length > 1) shapes.set(`${area} ${theme} ${width} [${columns}]`, [...new Set(group.map((table) => table.shape))]);
    }
    spill.push(...(await page.evaluate(() => [...document.querySelectorAll('tbody td[data-column]')].flatMap((cell) => {
      const style = getComputedStyle(cell);
      const box = cell.getBoundingClientRect();
      const right = box.right - parseFloat(style.paddingRight);
      const room = box.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      /* Every descendant's right edge against the cell's content box — geometry
         rather than structure. This read the direct children's widths until
         H-3048, which is a narrower question than it looks and left two whole
         classes of spill invisible:

         - A control behind a BLOCK child. Runtime's trace column holds its
           button inside a Collapsible's own div, and a block stretches to the
           cell — so it reports the cell's width however far the button inside
           it reaches. Measured on this run's own fixture: a trace column
           holding a button 105px wider than it was green on the structural
           reading and is red on this one.
         - The cell's own text, excluded deliberately on the argument that a
           wrapping cell's box holds its text by definition — true, and silent
           about the cells that do NOT wrap. Upstream's TableCell is
           `whitespace-nowrap`, so that was most of them.

         Both are the same failure the check exists for: fixed layout gives up
         the browser's guarantee that content fits, and a column declared at
         half what it holds reaches into its neighbour with nothing in the
         page's own overflow to show for it. */
      const found = [];
      for (const el of cell.querySelectorAll('*')) {
        if (getComputedStyle(el).display === 'none') continue;
        const over = Math.round(el.getBoundingClientRect().right - right);
        if (over > 1) found.push({ column: cell.dataset.column, over, text: el.textContent.trim().slice(0, 30) });
      }
      /* Text has no box of its own, so it is measured with a range. Only where
         the cell cannot wrap: where it can, the box holds the text by
         definition and this would report every wrapped line. */
      if (style.whiteSpace !== 'normal') for (const node of cell.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE || !node.textContent.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const over = Math.round(range.getBoundingClientRect().width - room);
        if (over > 1) found.push({ column: cell.dataset.column, over, text: node.textContent.trim().slice(0, 30) });
      }
      /* One line per column and content, not one per row: a hundred records
         holding the same oversized control is one defect, and a failure a
         reader scrolls past is one they do not read. */
      return [...new Map(found.map((item) => [`${item.column}/${item.text}`, item])).values()];
    }))).map((item) => `${area} ${theme} ${width}: ${item.column} holds "${item.text}", ${item.over}px wider than its column`));
  }
  // A real iframe receives both its count and size without a second renderer.
  await page.goto(`${origin}/work`);
  await page.evaluate(() => {
    window.sectionReports = [];
    window.addEventListener('message', (e) => { if (e.origin === location.origin && e.data?.type === 'helmo:section-size') window.sectionReports.push(e.data); });
    const iframe = document.createElement('iframe'); iframe.src = '/?section=awaiting'; document.body.appendChild(iframe);
  });
  await page.waitForFunction(() => window.sectionReports?.some((r) => r.count === 1 && r.height > 100));
  // Failed polling keeps actual content and announces the last good reading.
  await page.goto(`${origin}/roadmap`);
  await page.getByText(project.title, { exact: true }).waitFor();
  await page.route('**/api/v1/roadmap', (route) => route.fulfill({ status: 503, body: 'fixture unavailable' }));
  await page.getByText('Refresh failed', { exact: true }).waitFor({ timeout: 20000 });
  assert.equal(await page.getByText(project.title, { exact: true }).count(), 1);
  await page.reload();
  await page.getByText('Could not read roadmap', { exact: true }).waitFor();
  /* A page that cannot be read at all is the one failure alert a reader meets,
     and it only exists on this path — so it is measured here, in both themes,
     rather than left to the layouts above where nothing is broken. */
  for (const theme of ['light', 'dark']) {
    await page.evaluate((value) => document.documentElement.className = value, theme);
    assert.ok(await measurePalette('an unreadable area', theme) > 0, 'the unreadable area carries no role at all');
  }
  await page.evaluate(() => document.documentElement.className = 'light');
  await page.unroute('**/api/v1/roadmap');
  // Keyboard scrolling keeps the table, not the entire document, moving.
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`${origin}/run`);
  await page.getByRole('table', { name: 'Loop status', exact: true }).focus();
  await page.keyboard.press('ArrowRight'); await page.waitForTimeout(250);
  assert.ok(await page.locator('[data-slot="table-container"]').evaluate((el) => el.scrollLeft > 0));
  /* Every assertion above this line would pass on a page that painted no role
     at all, which is how a palette ships as monochrome under a green run. */
  assert.deepEqual(
    [...seen].sort(),
    ['attention/dark', 'attention/light', 'failure/dark', 'failure/light', 'info/dark', 'info/light', 'success/dark', 'success/light'],
    'a role was never rendered anywhere, so nothing measured it',
  );
  /* Red outranks amber, as Arthur decided in H-2987@dev.rev — on the rendered
     fills, on each ground a chip was actually found on. Only grounds carrying
     failure AND something else can say anything, and the pair that has to be
     compared is named explicitly below, because an ordering asserted over an
     empty set of comparisons is the failure mode this whole file exists for. */
  const quieter = [];
  let comparedWithAttention = new Set();
  for (const [where, group] of standoff) {
    const failure = group.get('failure');
    if (failure === undefined) continue;
    for (const [role, ratio] of group) {
      if (role === 'failure') continue;
      if (failure < ratio + LOUDER_BY) quieter.push(`${where}: failure stands off at ${failure.toFixed(3)}:1 and ${role} at ${ratio.toFixed(3)}:1`);
      if (role === 'attention') comparedWithAttention.add(where.split(' ')[0]);
    }
  }
  assert.deepEqual(quieter, [], `failure must stand off its ground at least ${LOUDER_BY} further than every other role`);
  assert.deepEqual([...comparedWithAttention].sort(), ['dark', 'light'], 'failure and attention were never measured on one ground in both themes, so nothing compared red against amber');
  /* Reported, not asserted: by how much. A pass says red outranks amber; this
     says whether it does so by a hair or by a margin a reader can see. */
  const redVsAmber = [...standoff].flatMap(([where, group]) => {
    const [failure, attention] = [group.get('failure'), group.get('attention')];
    return failure !== undefined && attention !== undefined ? [`${where} failure ${failure.toFixed(2)}:1 vs attention ${attention.toFixed(2)}:1`] : [];
  });
  /* An area with no record table measures no fold, so the pass above is the
     empty set unless Work's and Roadmap's tables were really read. */
  assert.deepEqual(cut, [], 'a 390 window must read every column a view declares above its fold');
  assert.deepEqual(
    [...shapes].filter(([, distinct]) => distinct.length > 1).map(([where, distinct]) => `${where}: ${distinct.length} shapes — ${distinct.join(' | ')}`),
    [],
    "a view's groups must put their equivalent columns in the same place",
  );
  /* Both record views, both themes, all three widths — so the pass above is
     not one view that happens to have a single group. */
  assert.ok(shapes.size >= 12, `only ${shapes.size} multi-group views were measured for alignment: ${[...shapes.keys()].join(', ')}`);
  assert.deepEqual([...new Set(spill)], [], 'a column must be wide enough for what it holds');
  assert.ok(previews.length, 'no expanded preview was measured at 390, so its fold is unproved');
  assert.deepEqual(
    previews.filter((p) => p.over > 1).map((p) => `${p.where}: ${p.id}'s preview is ${p.over}px wider than the window`),
    [],
    'an expanded preview must read without scrolling sideways',
  );
  /* The assertion the old `state` key could not make. Counting cells says the
     loop ran; naming the columns says WHICH views it ran on, and Team's two
     and Runtime's loop are only in this set because those tables declare them
     — keyed on "state" this list came back without them and the check was green
     regardless. */
  assert.deepEqual(
    [...new Set(folds.map((fold) => fold.column))].sort(),
    ['context', 'incident', 'interval', 'loop', 'member', 'moment', 'project', 'stage', 'state', 'work'],
    'every above-fold column every view declares must be measured at 390',
  );
  assert.ok(folds.length >= 26, `only ${folds.length} above-fold columns were measured at 390, so the fold was not really read`);
  /* Reported, not asserted: how much room the tightest column had to spare. A
     pass says nothing was cut; this says how close the next longer word is. */
  const tightest = folds.reduce((worst, fold) => (fold.over > worst.over ? fold : worst));
  /* And every layout would pass with the audit skipped, which is exactly how it
     shipped: the count is what turns a skipped audit red instead of silent. */
  assert.equal(
    audited.length,
    areas.length * themes.length * widths.length,
    `the WCAG audit ran on ${audited.length} layouts, not all ${areas.length * themes.length * widths.length}: ${audited.join(', ')}`,
  );
  // H-2658: add a real graph to this isolated fixture only after the existing
  // forecasts/counts have been measured. The same server projection drives it.
  const treeTicket = (title, extra = {}) => create(title, { lane: 'tree-proof', assignee: 'builder', ...extra });
  const sharedStep = treeTicket('Shared tree prerequisite');
  const outsideStep = treeTicket('Prerequisite in another lane', { lane: 'outside-proof' });
  const leftStep = treeTicket('First branch', { deps: [{ to: sharedStep.id, type: 'depends_on' }, { to: outsideStep.id, type: 'depends_on' }] });
  const rightStep = treeTicket('Second branch', { deps: [{ to: sharedStep.id, type: 'depends_on' }] });
  const treeOutcome = treeTicket('The waiting tree outcome', { deps: [{ to: leftStep.id, type: 'depends_on' }, { to: rightStep.id, type: 'depends_on' }] });
  const unrelatedStep = treeTicket('Unrelated tree work');
  const treeIds = [sharedStep.id, leftStep.id, rightStep.id, treeOutcome.id, unrelatedStep.id];
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${origin}/work?lane=lane%3Atree-proof`);
    const tree = page.getByRole('table', { name: 'Upcoming', exact: true });
    await page.getByRole('heading', { name: 'Upcoming · 5', exact: true }).waitFor();
    assert.deepEqual(await tree.locator('tbody tr[id]').evaluateAll((rows) => rows.map((row) => row.id)), treeIds);
    assert.ok((await tree.locator('[title*="──"]').evaluateAll(nodes => nodes.map(node => node.textContent))).every(prefix => prefix.length <= 4), 'long chains use at most one indentation level');
    for (const id of treeIds) {
      assert.ok(await tree.locator(`tr#${id}`).isVisible(), `${id} requires no expansion at ${width}`);
      assert.equal(await tree.locator(`tr#${id}`).getByText('builder', { exact: true }).count(), 1);
      const title = tree.locator(`tr#${id} [data-column="work"] button`).first();
      const box = await title.boundingBox();
      assert.ok(box.width > 70 && box.x + box.width <= width, `${id} has readable title space at ${width}`);
    }
    assert.equal(await tree.getByText(/Shared prerequisite — shown in this tree:/).count(), 2, 'both dependents name the shared prerequisite');
    await tree.getByText(/Shared prerequisite — shown in this tree:/).first().waitFor();
    const outsideLink = tree.getByRole('link', { name: outsideStep.id, exact: true });
    assert.equal(await outsideLink.getAttribute('href'), `?whole=1#${outsideStep.id}`);
    await tree.getByText(/Prerequisite outside this lane:/).waitFor();
    const outcomeControl = tree.locator(`tr#${treeOutcome.id}`).getByRole('button', { name: treeOutcome.title, exact: true });
    await outcomeControl.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('dialog').getByRole('heading', { name: treeOutcome.title, exact: true }).waitFor();
    await page.keyboard.press('Escape');
    assert.ok(await outcomeControl.evaluate((node) => document.activeElement === node), 'keyboard focus returns to the opener');
    await page.screenshot({ path: join(dir, `shots/work-tree-${width}.png`), animations: 'disabled' });
    await outsideLink.click();
    await page.getByRole('dialog').getByRole('heading', { name: outsideStep.title, exact: true }).waitFor();
    await page.keyboard.press('Escape');
  }
  assert.deepEqual(errors, []);
  console.log(`All eight routed views including incident detail, Work's and Roadmap's compact tables, bounded summaries and full records, held state, copy, focused refresh, embedded answer, runtime trace, Team's composed/discovered/available context with its bounded file reads, Inter, the four status roles measured at rest and on hovered and expanded rows in both themes, all ${audited.length} layouts verified and audited against WCAG 2 A/AA with axe-core ${axeVersion}, ${shapes.size} multi-group views aligned column for column, and nothing wider than the column holding it. Red outranks amber by at least ${LOUDER_BY} on every ground both were found on: ${redVsAmber.join('; ')}. At 390 the tightest of ${folds.length} declared above-fold columns, ${tightest.column} ("${tightest.text}") in ${tightest.table}, cleared the fold by ${-tightest.over}px, and all ${previews.length} expanded previews read inside the window, the tightest with ${-Math.max(...previews.map((p) => p.over))}px to spare. Evidence: ${dir}`);
  writeFileSync(join(dir, 'result.json'), JSON.stringify({ origin, artifacts: dir, errors, verified: new Date().toISOString() }, null, 2));
} finally {
  await browser?.close();
  child.kill('SIGTERM');
  store.close();
  roadmap.close();
}
