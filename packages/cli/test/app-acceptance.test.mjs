// Acceptance for the one app's compatibility surface — family T1.c of the
// consolidation plan: `:4400` answers 200 directly, and every retired port
// answers 301 to a location that itself answers 200 and renders the named
// record. A connection refused on a retired port is a failure here, not a
// tidy-up: a hash fragment is never sent to a server, so nothing downstream
// can rescue `localhost:4410/#R-39` once nothing is listening on 4410.
//
// Every port below is disposable. The estate's own numbers are the ROWS of
// the retired set, which this fixture rebases onto ephemeral ports — a test
// that bound 4410 would be fighting the installation it is meant to be
// proving, and would pass or fail on whether a dashboard happened to be up.
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { test } from 'node:test';
import { legacyHoldUpdate } from '../../../scripts/test-legacy-hold.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../../roadmap/dist/store.js';
import { Store as WorkStore } from '../../work/dist/store.js';
import { BIN, env, fixture, freePort, revHome, sentinel } from './installation.mjs';

const FILER = JSON.stringify({ name: 'helmo-orchestrator', kind: 'orchestrator', model: 'test', version: 'test' });
const SEED = { name: 'helmo-orchestrator', kind: 'orchestrator', model: 'test', version: 'test' };

// The estate's retired listener set, from the consolidation plan's records
// table: the port each surface was reached at, and the route on the one app
// that now answers for it. `was` is documentation; `route` is behavior.
const RETIRED = [
  { was: 4410, route: '/roadmap', title: '<title>Helmo</title>' },
  { was: 4500, route: '/run', title: '<title>Helmo</title>' },
  { was: 4300, route: '/', title: '<title>Helmo</title>' },
];

/** One disposable installation: its own work, roadmap and runtime homes. */
function installation(t) {
  return { HELMO_HOME: fixture(t), ROADMAP_HOME: fixture(t), REV_HOME: revHome(t) };
}

function seedTicket(homes, title) {
  const r = spawnSync(join(BIN, 'helmo'), [
    'work', 'create', '--title', title, '--body', 'seeded by the app acceptance fixture',
    '--workstream', 'estate-ui', '--type', 'build',
  ], { encoding: 'utf8', env: env({ ...homes, HELMO_ACTOR: FILER }) });
  if (r.error) throw r.error;
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout).id;
}

/** Close a seeded ticket through the shipped binary, with the account that
 *  closing ordinary work now requires (R-44). Through `helmo work` rather than
 *  the Store, because what this file proves is the app a reader actually runs. */
function closeTicket(homes, id, summary) {
  const r = spawnSync(join(BIN, 'helmo'), [
    'work', 'update', '--ticket', id, '--note', 'closed by the app acceptance fixture',
    '--status', 'done', '--completion-category', 'improvement', '--completion-summary', summary,
    '--evidence-kind', 'commit', '--evidence-ref', 'helmo@0123456', '--evidence-role', 'result',
  ], { encoding: 'utf8', env: env({ ...homes, HELMO_ACTOR: FILER }) });
  if (r.error) throw r.error;
  assert.equal(r.status, 0, r.stderr);
}

/** Claim a seeded ticket as a named agent, through the shipped binary. The
 *  claim is the only thing in the record that says an agent is working on
 *  something, so the condensed roster's join is only proved if a real one
 *  made it. */
function claimTicket(homes, id, agent) {
  const actor = JSON.stringify({ name: agent, kind: 'agent', model: 'test', version: 'test' });
  const r = spawnSync(join(BIN, 'helmo'), [
    'work', 'update', '--ticket', id, '--note', 'claimed by the app acceptance fixture', '--status', 'in_progress',
  ], { encoding: 'utf8', env: env({ ...homes, HELMO_ACTOR: actor }) });
  if (r.error) throw r.error;
  assert.equal(r.status, 0, r.stderr);
}

/** Open an incident through the shipped binary and hand back what the
 *  recording said it told the operator. The notice on Overview is derived from
 *  this event, so a fixture that wrote the event any other way would be
 *  proving its own writer rather than the path an agent has (H-3216). */
function seedIncident(homes, title) {
  const ticket = spawnSync(join(BIN, 'helmo'), [
    'work', 'create', '--title', title, '--body', 'seeded by the app acceptance fixture',
    '--workstream', 'estate-ui', '--type', 'incident',
  ], { encoding: 'utf8', env: env({ ...homes, HELMO_ACTOR: FILER }) });
  if (ticket.error) throw ticket.error;
  assert.equal(ticket.status, 0, ticket.stderr);
  const id = JSON.parse(ticket.stdout).id;
  const opened = spawnSync(join(BIN, 'helmo'), [
    'work', 'incident-record', '--ticket', id, '--stage', 'investigating', '--detected-by', 'human',
    '--affected', 'the operator dashboard', '--happening-now', 'true', '--owner', 'mason',
  ], { encoding: 'utf8', env: env({ ...homes, HELMO_ACTOR: FILER }) });
  if (opened.error) throw opened.error;
  assert.equal(opened.status, 0, opened.stderr);
  return { id, notified: JSON.parse(opened.stdout).notified };
}

function seedProject(homes, title) {
  const store = new Store(join(homes.ROADMAP_HOME, 'roadmap.db'));
  try {
    return store.createProject(SEED, { title }).id;
  } finally {
    store.close();
  }
}

// Authorized with nothing underway — the state the continuation reading
// exists to show, and the one the pre-R-46 vocabulary could not express.
function seedShipNextProject(homes, title) {
  const store = new Store(join(homes.ROADMAP_HOME, 'roadmap.db'));
  try {
    const project = store.createProject(SEED, { title });
    store.updateProject(SEED, {
      project_id: project.id,
      note: 'Ready for the check-in continuation fixture.',
      body: 'Shaped for the check-in continuation fixture.',
    });
    store.recordReadinessVerdict({ ...SEED, name: 'readiness-reviewer' }, {
      project_id: project.id,
      reviewed_revision: store.readinessRevision(project.id),
      verdict: 'pass',
      note: 'Ready for the check-in continuation: enough is known to commit.',
    });
    store.setShipNext(SEED, { project_id: project.id, decided_by: 'operator', reason: 'Exercise the selected-project reading.' });
    return project.id;
  } finally {
    store.close();
  }
}

/** Start the real `helmo serve` process and wait for the origin it announces.
 *  Returns the child so a test can signal it; `legacy` is the configured
 *  retired set, already rebased onto live ports. */
async function startApp(t, homes, legacy = [], extra = {}) {
  const child = spawn(join(BIN, 'helmo'), ['serve'], {
    env: env({
      ...homes,
      HELMO_APP_PORT: '0',
      HELMO_LEGACY_LISTENERS: JSON.stringify(legacy.map(({ port, route }) => ({ port, route }))),
      ...extra,
    }),
  });
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  const origin = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the app never started: ${output}`)), 15_000);
    const read = (chunk) => {
      output += chunk;
      const match = output.match(/Helmo app: (http:\/\/\S+)/);
      if (!match) return;
      clearTimeout(timer);
      resolve(match[1]);
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`the app exited ${code} before announcing itself: ${output}`)));
  });
  return { child, origin, output: () => output };
}

/** Rebase the documented retired set onto ports nothing holds. */
async function rebase() {
  const ports = await Promise.all(RETIRED.map(() => freePort()));
  return RETIRED.map((row, index) => ({ ...row, port: ports[index] }));
}

/** Every TCP port one process is listening on, read from the operating system
 *  rather than from the process's own account of itself. `lsof` is not
 *  portable, so a platform without it reports null and the caller says so
 *  instead of passing quietly. */
function listeningPorts(pid) {
  const r = spawnSync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-p', String(pid)], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return null;
  return new Set(
    [...r.stdout.matchAll(/:(\d+)\s+\(LISTEN\)/g)].map((match) => Number(match[1])),
  );
}

/** Wait for the process to exit, bounded. A listener the app failed to close
 *  keeps the event loop alive, so an unbounded wait turns that defect into a
 *  hung test run instead of a failure anyone can read. */
function exited(child, ms = 15_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`the app did not exit within ${ms}ms of SIGTERM — something it opened is still holding the loop up`)),
      ms,
    );
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function free(port) {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

test('the app answers its own port directly and renders the record a recorded URL names', async (t) => {
  const homes = installation(t);
  const ticket = seedTicket(homes, 'the record a bookmark names');
  const { origin } = await startApp(t, homes);

  const overview = await (await fetch(`${origin}/api/v1/overview`)).json();
  // Overview carries the four area cards and NOT the ticket store that used to
  // be spread in behind them — 99.9% of the document, drawn by nothing
  // (H-3512 M1). The cards themselves stay: counting the roster is where an
  // unreadable one is discovered, which the `invalid` cases below assert.
  assert.deepEqual(overview.data.records.map((record) => record.id), ['work', 'roadmap', 'team', 'runtime']);
  assert.ok(!overview.data.records.some((record) => record.id === ticket), 'Overview still spreads the ticket store into its cards');
  assert.match(overview.data.records[0].state, /^\d+ records$/);
  for (const field of ['results', 'roadmap_now', 'team', 'next', 'activity']) {
    assert.ok(overview.data[field], `Overview lost the ${field} reading the application draws`);
  }
  assert.equal(overview.data.check_in, undefined, 'Overview invented a check-in without a reader-supplied instant');
  assert.deepEqual(overview.data.roadmap_now.counts, { Active: 0, Planned: 0, Proposed: 0 });
  const planned = seedShipNextProject(homes, 'The authorized next delivery');
  const roadmapStore = new Store(join(homes.ROADMAP_HOME, 'roadmap.db'));
  try {
    roadmapStore.recordHealth(SEED, { project_id: planned, health: 'At risk', reason: 'The fixture delivery needs a supplier.' });
    const hidden = roadmapStore.createProject(SEED, { title: 'Hidden delivery', status: 'Completed' });
    roadmapStore.recordHealth(SEED, { project_id: hidden.id, health: 'Off track', reason: 'A hidden concern.' });
    roadmapStore.updateProject(SEED, { project_id: hidden.id, archived: true, note: 'Hidden by the fixture.' });
  } finally { roadmapStore.close(); }
  const roadmapNow = (await (await fetch(`${origin}/api/v1/overview`)).json()).data.roadmap_now;
  assert.deepEqual(roadmapNow.counts, { Active: 0, Planned: 1, Proposed: 0 });
  assert.deepEqual(roadmapNow.attention, [{ id: planned, title: 'The authorized next delivery', health: 'At risk', reason: 'The fixture delivery needs a supplier.' }]);
  assert.equal(roadmapNow.health_unrecorded, 0, 'hidden rows do not count as missing health');
  assert.ok(Date.parse(roadmapNow.as_of));

  /* The condensed roster reaches Overview too, and it is the one document on
     this page that joins both records: the runtime says which sessions are
     running and the work record says what each seat has claimed (H-3091).
     Asserted through the shipped binary for the same reason as the results
     document below — `verify:ui` is a release gate, not part of this suite,
     and a card that draws its own empty state hides a broken join. */
  const claimed = seedTicket(homes, 'the work the fixture seat is holding');
  claimTicket(homes, claimed, 'example-worker');
  const withTeam = await (await fetch(`${origin}/api/v1/overview`)).json();
  const team = withTeam.data.team;
  assert.ok(team, 'the Overview API carries no team document for the card to draw');
  assert.ok(Date.parse(team.as_of), 'the team reading carries no instant it was taken at');
  assert.equal(team.unavailable, undefined, `the fixture roster read as unreadable: ${team.unavailable}`);
  const member = team.agents.find((agent) => agent.agent === 'example-worker');
  assert.ok(member, `the example roster's seat is not in the reading: ${JSON.stringify(team.agents.map((a) => a.agent))}`);
  // Nothing has started this loop, so Rev reports `halted` and the card reads
  // it as Stopped. The state that must never appear here is an available one:
  // no process is not the same as nothing to do.
  assert.equal(member.source_state, 'halted');
  assert.equal(member.state, 'stopped');
  assert.deepEqual(member.work.map((w) => w.id), [claimed], 'the ticket the seat claimed did not reach its roster entry');

  /* The forecast rides along on the same read, and needs the join in the other
     direction: which seats can draw work decides which backlog is runway at
     all (H-3089). The example roster's only seat is `halted`, so this asserts
     the honest NEGATIVE reading — the work is correctly not runway, and that is
     a conclusion the card reached rather than an empty document. */
  const next = withTeam.data.next;
  assert.ok(next, 'the Overview API carries no forecast document for the card to draw');
  assert.ok(Date.parse(next.as_of), 'the forecast carries no instant it was taken at');
  assert.equal(next.unavailable, null, `the forecast refused the fixture roster: ${next.unavailable}`);
  const held = next.excluded.find((item) => item.id === claimed);
  assert.ok(held, `the stopped seat's claim is not accounted for: ${JSON.stringify(next.excluded)}`);
  assert.equal(held.reason, 'unavailable_seat');
  assert.match(held.detail, /example-worker is stopped/);
  // No measured history in this fixture, so hours must be withheld rather than
  // drawn as a zero — the one reading that would mislead the operator most.
  assert.equal(next.range, null);
  assert.equal(next.floor, null);
  assert.ok(next.coverage.window_days > 0, 'the forecast does not disclose the window it measured');
  assert.deepEqual(next.coverage.seats.available, [], 'a halted seat was counted as able to continue');

  /* The results widget's document reaches Overview, carried from Work rather
     than recomputed, with the window the server fixed (R-44). Asserted here
     because `verify:ui` is a release gate rather than part of this suite: a
     regression in the wiring would otherwise be invisible until then, and the
     card draws its own empty state rather than failing. */
  const SUMMARY = 'The app acceptance fixture can read what got done from the Overview document.';
  closeTicket(homes, ticket, SUMMARY);
  const withResult = await (await fetch(`${origin}/api/v1/overview`)).json();
  const results = withResult.data.results;
  assert.ok(results, 'the Overview API carries no results document for the card to draw');
  assert.ok(Date.parse(results.as_of) - Date.parse(results.window_started_at) === 86_400_000, 'the results window is not the 24 hours it names');
  const row = results.rows.find((r) => r.id === ticket);
  assert.ok(row, `the record just closed is not in the past-24-hours results: ${JSON.stringify(results.rows.map((r) => r.id))}`);
  assert.equal(row.summary, SUMMARY, 'the account recorded through the shipped binary did not survive to the reading');
  assert.equal(row.category, 'improvement');
  assert.deepEqual(row.results.map((item) => item.ref), ['helmo@0123456'], 'the recorded result did not reach the card');

  /* And the activity reading, which is the one Overview document that counts
     timestamped EVENTS rather than the current record (H-3090). Asserted here
     for the same reason as the two above: an unwired document and a quiet
     period draw exactly alike. */
  const activity = withResult.data.activity;
  assert.ok(activity, 'the Overview API carries no activity document for the card to draw');
  assert.ok(Date.parse(activity.as_of), 'the activity reading carries no instant it was windowed at');
  assert.ok(activity.time_zone, 'the activity reading does not say whose clock its buckets are cut on');
  assert.equal(activity.day.buckets.length, 24, 'the day is not twenty-four local hours');
  assert.equal(activity.week.buckets.length, 7, 'the week is not seven local days');
  /* The buckets partition the window they name, exactly — no gap, no overlap,
     and the newest one cut short at `as_of`. */
  for (const range of [activity.day, activity.week]) {
    assert.equal(
      range.buckets.reduce((sum, bucket) => sum + bucket.length_ms, 0),
      Date.parse(activity.as_of) - Date.parse(range.window_started_at),
      `the ${range.unit} buckets do not partition the window they name`,
    );
  }
  /* The close written through the shipped binary a moment ago, counted once,
     in the newest bucket of both ranges. */
  assert.equal(activity.day.buckets.at(-1).completions, 1, 'the close just recorded is not in the newest hour');
  assert.equal(activity.week.buckets.at(-1).completions, 1, 'the close just recorded is not in the newest day');
  assert.equal(activity.day.series.find((series) => series.key === 'completions').total, 1);
  assert.match(activity.day.series.find((series) => series.key === 'tokens').coverage, /unmetered work is excluded/);

  /* And the incident notices, which are how an incident reaches Operator at all
     (H-3216). Recording IS the notification, so this asserts the derivation
     end to end: the binary records, and the Overview document the card draws
     carries the moment — without the incident ticket being withheld from the
     agents to say so. */
  const incident = seedIncident(homes, 'The dashboard stopped serving');
  assert.equal(incident.notified.moment, 'identified', 'the recording did not report what it told the operator');
  const notices = (await (await fetch(`${origin}/api/v1/overview`)).json()).data.incident_notices;
  assert.ok(notices, 'the Overview API carries no incident notices for the card to draw');
  assert.ok(Date.parse(notices.as_of), 'the notice board carries no instant it was read at');
  assert.deepEqual(notices.unresolved, [incident.id], 'the live incident is not counted unresolved');
  const identified = notices.rows.find((row) => row.ticket_id === incident.id);
  assert.ok(identified, `the recorded incident raised no notice: ${JSON.stringify(notices.rows)}`);
  assert.equal(identified.moment, 'identified');
  assert.equal(identified.happening_now, true);
  const open = (await (await fetch(`${origin}/api/v1/work`)).json()).data.record.rows.find((row) => row.id === incident.id);
  assert.equal(open.needs_human, false, 'notifying the operator parked the incident out of the agent queues');
  assert.equal(open.display.group, 'ready', 'the live incident is not work an agent can still pick up');

  // Work is drawn by the application now, so the record a reader sees on
  // /work comes from this document rather than from the HTML (H-2936). The
  // `#H-n` reading below still lands on Work's own document, which `/` serves
  // until H-2937.
  const work = await (await fetch(`${origin}/api/v1/work`)).json();
  assert.equal(work.data.records, undefined, 'the work API still carries the whole store beside the rows it draws');
  assert.ok(work.data.record.rows.some(record => record.id === ticket), 'the work API no longer carries the record the view draws');
  assert.ok(work.data.awaiting, 'the work API carries no awaiting family for the view to draw');

  // `:4400/#H-n` reaches the server as `/`: the fragment is resolved in the
  // page. So "the recorded URL still works" is two readings — the document
  // answers 200, and the record it names is in it.
  const response = await fetch(`${origin}/`);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<div id="root"><\/div>/);
  const pinned = (await (await fetch(`${origin}/api/v1/work?ticket=${ticket}`)).json()).data;
  assert.ok(pinned.record.rows.some((row) => row.id === ticket));
});

test('a chosen check-in reaches Work and Overview, joins continuation, and refuses a bad bound', async (t) => {
  const homes = installation(t);
  const project = seedShipNextProject(homes, 'The selected initiative with nothing queued');
  const { origin } = await startApp(t, homes);
  const since = '2026-01-01T00:00:00.000Z';

  for (const path of ['/api/v1/work', '/api/v1/overview']) {
    const response = await fetch(`${origin}${path}?since=${encodeURIComponent(since)}`);
    assert.equal(response.status, 200, path);
    const checkIn = (await response.json()).data.check_in;
    assert.equal(checkIn.since, since, `${path} did not echo the reader's bound`);
    assert.equal(checkIn.quiet.class, 'no_continuation', path);
    assert.deepEqual(checkIn.quiet.continuations.map((row) => row.id), [project], path);
    assert.match(checkIn.quiet.continuations[0].last_progress_note, /Ready for the check-in/);
  }

  for (const bad of ['not-an-instant', '', '2999-01-01T00:00:00.000Z']) {
    for (const path of ['/api/v1/work', '/api/v1/overview']) {
      const response = await fetch(`${origin}${path}?since=${encodeURIComponent(bad)}`);
      assert.equal(response.status, 400, `${path} accepted ${JSON.stringify(bad)}`);
      assert.match(await response.text(), /^since=/);
    }
  }
});

test('a missing or invalid runtime roster returns 500 without killing the app', async (t) => {
  const cases = [
    ['missing', fixture(t), /roster\.toml/],
    ['invalid', fixture(t), /share seat 'builder' and cwd/],
  ];
  writeFileSync(join(cases[1][1], 'roster.toml'), `[global]
helmo_cli = "x"
helmo_mcp_server = "y"
[loops.builder]
workstream = "w"
cwd = "/tmp/shared"
runtime = "mock"
model = "m"
constitution = "/tmp/PROFILE.md"
[loops.builder-2]
seat = "builder"
workstream = "w"
cwd = "/tmp/shared"
runtime = "mock"
model = "m"
constitution = "/tmp/PROFILE.md"
`);

  for (const [name, REV_HOME, message] of cases) {
    await t.test(name, async (t) => {
      const homes = { HELMO_HOME: fixture(t), ROADMAP_HOME: fixture(t), REV_HOME };
      const app = await startApp(t, homes);
      // The roster failure reaches a reader through whatever renders the
      // area. /run is still its own document, so it answers 500 itself;
      // /overview and /team are the shadcn application, so their document
      // loads and their API is where the failure is told — which is what the
      // view turns into its Alert rather than an empty page.
      for (const path of ['/api/v1/runtime', '/api/v1/team', '/api/v1/overview']) {
        const failed = await fetch(`${app.origin}${path}`);
        assert.equal(failed.status, 500, path);
        assert.match(await failed.text(), message, path);
      }
      for (const path of ['/overview', '/team', '/run']) {
        assert.equal((await fetch(`${app.origin}${path}`)).status, 200, path);
      }
      assert.equal((await fetch(`${app.origin}/work`)).status, 200, 'the app process did not remain available');
    });
  }
});

test('every retired port answers 301 to a location that answers 200 and renders its surface', async (t) => {
  const homes = installation(t);
  const project = seedProject(homes, 'the initiative a 4410 bookmark names');
  const legacy = await rebase();
  const { origin } = await startApp(t, homes, legacy);

  for (const row of legacy) {
    const redirect = await fetch(`http://127.0.0.1:${row.port}/`, { redirect: 'manual' });
    assert.equal(redirect.status, 301, `:${row.was} (rebased to :${row.port}) did not redirect`);
    const location = redirect.headers.get('location');
    // The route normalizes `/` to nothing, so the incoming path supplies it.
    assert.equal(location, `${origin}${row.route === '/' ? '' : row.route}/`, `:${row.was} redirected to the wrong route`);
    // A fragment is client-side. The browser reattaches `#R-39` to whatever
    // Location names, and only if Location does not carry one of its own.
    assert.ok(!location.includes('#'), `:${row.was} put a fragment in Location, which would replace the caller's`);

    const landed = await fetch(location);
    assert.equal(landed.status, 200, `the destination of :${row.was} did not answer`);
    assert.match(await landed.text(), new RegExp(row.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `:${row.was} landed on the wrong surface`);
  }

  // The 21 `:4410/#R-n` refs are roadmap evidence, so the roadmap
  // destination must resolve the name, not merely render a page.
  const roadmap = legacy.find((row) => row.route === '/roadmap');
  const landed = await fetch(`${origin}${roadmap.route}/`);
  assert.match(await landed.text(), /<div id="root"><\/div>/);
  const detail = (await (await fetch(`${origin}/api/v1/roadmap/projects/${project}`)).json()).data;
  assert.equal(detail.project.id, project);
});

test('a retired port preserves the path and query it was given', async (t) => {
  const homes = installation(t);
  const legacy = await rebase();
  const { origin } = await startApp(t, homes, legacy);

  const row = legacy.find((item) => item.route === '/run');
  const redirect = await fetch(`http://127.0.0.1:${row.port}/loops?whole=1`, {
    redirect: 'manual',
    headers: { host: 'poison.example:9999' },
  });
  assert.equal(redirect.status, 301);
  assert.equal(redirect.headers.get('location'), `${origin}/run/loops?whole=1`);
});

test('the app binds exactly the ports it was configured with and leaves every other listener alone', async (t) => {
  const homes = installation(t);
  const legacy = await rebase();
  // The ports this installation must never touch: another installation's
  // dashboard, a second installation, and a meeting surface. Each is held by something
  // that answers its own name, so "untouched" is a reading rather than a hope.
  const excluded = await Promise.all([
    sentinel(t, 'other-installation', 0),
    sentinel(t, 'sample-installation', 0),
    sentinel(t, 'meeting', 0),
  ]);
  const unconfigured = await freePort();

  const app = await startApp(t, homes, legacy);
  assert.equal((await fetch(`${app.origin}/health.json`)).status, 200);

  for (const held of excluded) {
    const response = await fetch(`http://127.0.0.1:${held.port}/`);
    assert.equal(await response.text(), held.name, `:${held.port} is no longer answering for ${held.name}`);
  }
  assert.equal(await free(unconfigured), true, 'the app bound a port nothing configured');

  // The sentinels prove nothing was taken from an owner that was already
  // there; this proves nothing was taken at all. Without it the test passes
  // for an app that binds a port no one asked for and no one happened to hold.
  const bound = listeningPorts(app.child.pid);
  assert.ok(bound, 'lsof is unavailable, so the bound port set was not measured on this platform');
  assert.deepEqual(
    [...bound].sort((a, b) => a - b),
    [Number(new URL(app.origin).port), ...legacy.map((row) => row.port)].sort((a, b) => a - b),
    'the app is listening on something other than exactly what it was configured with',
  );
});

test('a configured port something else already holds refuses the whole start', async (t) => {
  const homes = installation(t);
  const legacy = await rebase();
  const held = await sentinel(t, 'sample-installation', legacy[1].port);
  legacy[1] = { ...legacy[1], port: held.port };

  const child = spawn(join(BIN, 'helmo'), ['serve'], {
    env: env({
      ...homes,
      HELMO_APP_PORT: '0',
      HELMO_LEGACY_LISTENERS: JSON.stringify(legacy.map(({ port, route }) => ({ port, route }))),
    }),
  });
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const code = await new Promise((resolve) => child.on('exit', resolve));

  assert.notEqual(code, 0, `the app started anyway: ${output}`);
  assert.match(output, /EADDRINUSE/);
  // The point of refusing the whole start: the listener it could not have is
  // still the other owner's, and the ones it did open are closed again.
  assert.equal(await (await fetch(`http://127.0.0.1:${held.port}/`)).text(), held.name);
  assert.equal(await free(legacy[0].port), true, 'a listener from the failed attempt is still open');
  assert.equal(await free(legacy[2].port), true, 'a listener from the failed attempt is still open');
});

test('health is a reading of this installation, and does not speak for the remote write surface', async (t) => {
  const homes = installation(t);
  const { origin } = await startApp(t, homes);

  const response = await fetch(`${origin}/health.json`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  // Exactly the four surfaces this process actually serves. The remote write
  // service on :4401 is separately authenticated and is not in this process,
  // so health must not imply it was checked (H-2627).
  assert.deepEqual(body.checks.map((item) => item.name), ['app', 'work', 'roadmap', 'runtime']);
  assert.equal(body.checks.find((item) => item.name === 'app').detail.origin, origin);
  assert.equal(body.checks.find((item) => item.name === 'work').detail.store, join(homes.HELMO_HOME, 'helmo.db'));
});

test('health fails the partial-activation state instead of calling a stale, wedged fleet healthy', async (t) => {
  const homes = installation(t);
  const supervisor = join(homes.REV_HOME, 'state', 'supervisor');
  const worker = join(homes.REV_HOME, 'state', 'example-worker');
  mkdirSync(supervisor, { recursive: true });
  mkdirSync(worker, { recursive: true });
  writeFileSync(join(supervisor, 'RUNNING'), `${process.pid}\nloaded outgoing-build /outgoing/runtime/dist\n`);
  writeFileSync(join(worker, 'RUNNING'), `${process.pid}\n`);
  writeFileSync(join(worker, 'WEDGED'), 'cannot reach Work after release selection\n');

  const { origin } = await startApp(t, homes);
  const response = await fetch(`${origin}/health.json`);
  const body = await response.json();
  const runtime = body.checks.find((item) => item.name === 'runtime');
  assert.equal(response.status, 503);
  assert.equal(body.ok, false);
  assert.equal(runtime.ok, false);
  assert.equal(runtime.detail.running.supervisor.state, 'stale');
  assert.equal(runtime.detail.loops.find((loop) => loop.name === 'example-worker').state, 'WEDGED');
  assert.deepEqual(runtime.detail.problems, ['supervisor is running stale code', 'loop example-worker is WEDGED']);
});

test('two installations each serve their own records, and one shutting down leaves the other serving', async (t) => {
  const alpha = installation(t);
  const beta = installation(t);
  const alphaTicket = seedTicket(alpha, 'alpha only');
  const betaTicket = seedTicket(beta, 'beta only');
  const alphaLegacy = await rebase();
  const betaLegacy = await rebase();

  const alphaApp = await startApp(t, alpha, alphaLegacy);
  const betaApp = await startApp(t, beta, betaLegacy);
  assert.notEqual(alphaApp.origin, betaApp.origin);

  // Both installations minted H-1, so the ids cannot tell them apart. The
  // titles can: each page must carry its own and not the other's.
  const alphaHtml = await (await fetch(`${alphaApp.origin}/api/v1/work`)).text();
  const betaHtml = await (await fetch(`${betaApp.origin}/api/v1/work`)).text();
  assert.equal(alphaTicket, betaTicket, 'the fixture is only interesting while both ids collide');
  assert.match(alphaHtml, /alpha only/);
  assert.ok(!alphaHtml.includes('beta only'), 'alpha rendered the other installation’s record');
  assert.match(betaHtml, /beta only/);
  assert.ok(!betaHtml.includes('alpha only'), 'beta rendered the other installation’s record');

  const alphaStore = (await (await fetch(`${alphaApp.origin}/health.json`)).json()).checks.find((i) => i.name === 'work').detail.store;
  const betaStore = (await (await fetch(`${betaApp.origin}/health.json`)).json()).checks.find((i) => i.name === 'work').detail.store;
  assert.notEqual(alphaStore, betaStore);

  // Clean shutdown, and only of the installation that was signalled.
  const exit = exited(alphaApp.child);
  alphaApp.child.kill('SIGTERM');
  assert.equal(await exit, 0, 'SIGTERM was not a clean shutdown');
  for (const row of alphaLegacy) {
    assert.equal(await free(row.port), true, `:${row.was} is still bound after shutdown`);
  }
  assert.equal(await free(Number(new URL(alphaApp.origin).port)), true, 'the app port is still bound after shutdown');

  assert.equal((await fetch(`${betaApp.origin}/health.json`)).status, 200, 'beta stopped answering when alpha shut down');
  const stillThere = await fetch(`http://127.0.0.1:${betaLegacy[0].port}/`, { redirect: 'manual' });
  assert.equal(stillThere.status, 301, 'beta’s retired listener went down with alpha');
});


test('unified routes retain the established product workflows and common navigation', async (t) => {
  const homes = installation(t);
  const ticket = seedTicket(homes, 'Preserved work disclosure');
  seedProject(homes, 'Preserved roadmap disclosure');
  const roadmap = new Store(join(homes.ROADMAP_HOME, 'roadmap.db'));
  const next = roadmap.createProject(SEED, {title:'Prioritized fixture initiative',status:'Proposed',body:'A description worth judging.'}).id;
  roadmap.recordReadinessVerdict({name:'fixture-reviewer',kind:'agent',model:'fixture',version:'0'}, {project_id:next,reviewed_revision:roadmap.readinessRevision(next),verdict:'pass',note:'Enough is known to commit.'});
  roadmap.setShipNext(SEED, {project_id:next,decided_by:'fixture-operator',reason:'Synthetic priority decision'});
  roadmap.updateProject(SEED, {project_id:next,status:'Active',note:'Work is in flight.'});
  roadmap.close();
  const { origin } = await startApp(t, homes);
  for (const path of ['/', '/?whole=1', '/?section=awaiting', '/overview', '/team', '/work', '/work/', '/roadmap', '/roadmap/', '/run', '/run/']) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200, path);
    const html = await response.text();
    assert.match(html, /<div id="root"><\/div>/, path);
    assert.match(html, /<script type="module" crossorigin src="\/assets\/[\w.-]+\.js"><\/script>/, path);
  }
  const work = (await (await fetch(origin + '/api/v1/work')).json()).data;
  assert.ok(work.record.rows.some((row) => row.id === ticket));
  const projects = (await (await fetch(origin + '/api/v1/roadmap')).json()).data;
  assert.ok(projects.ranked.some((row) => row.project.id === next && row.project.status === 'Active'));
  const detail = (await (await fetch(origin + `/api/v1/roadmap/projects/${next}`)).json()).data;
  assert.ok(detail.events.some((event) => event.event_type === 'ship_next_set'));
  const runtime = (await (await fetch(origin + '/api/v1/runtime')).json()).data;
  for (const row of runtime.loops) for (const field of ['state', 'workstream', 'runtime', 'model', 'pace', 'spend', 'recent_events']) assert.ok(field in row, field);
  const history = (await (await fetch(origin + '/api/v1/history?period=week&actor=mason')).json()).data;
  assert.equal(history.period, 'week');
  assert.equal(history.actor, 'mason');
  assert.equal(history.buckets.length, 7);
  assert.equal((await fetch(origin + '/api/v1/history?period=quarter')).status, 400);

});


// The decision, action and sitting controls moved onto the application
// (H-2936), so what the operator's click sends is now assembled from
// /api/v1/work rather than scraped out of Work's own HTML. Every protection
// these assertions held is held here against the same routes: the page that
// draws the control changed, the contract it posts against did not.
//
// One addition the HTML surface never asserted: the STALE fingerprint. A wrong
// nonce proves the CSRF gate; a stale fingerprint proves the other half — that
// consent belongs to the question that was drawn and not to the ticket id.
test('decisions and actions work through the unified app with their original protections', async (t) => {
  const homes = installation(t);
  const store = new WorkStore(join(homes.HELMO_HOME, 'helmo.db'));
  t.after(() => store.close());
  const create = (title) => store.createTicket(SEED, { title, body: 'Synthetic workflow fixture', workstream: 'estate-ui', type: 'build' });
  const decision = create('Choose the fixture option');
  store.returnToHuman(SEED, decision.id, { situation: 'Fixture choice', question: 'Proceed?', recommendation: 'Proceed', why_not_act: 'This decision requires operator approval.', options: [{label:'Proceed',consequence:'Fixture continues'},{label:'Wait',consequence:'Fixture waits'}] });
  const action = create('Confirm the fixture action');
  store.requestAction(SEED, action.id, { situation: 'Fixture action', action: 'Complete the fixture', why_human: 'Synthetic test', if_unanswered: 'Fixture waits' });
  const sitting = create('Sit with the builder about the fixture');
  store.updateTicket(SEED, { ticket_id: sitting.id, note: 'Needs a sitting', needs_human: 'Twenty minutes at the desk', sitting_with: 'mason' });
  const { origin } = await startApp(t, homes, [], { HELMO_OPERATOR: 'fixture-operator' });

  // The area's document is the built application, and everything the controls
  // need is in its API: the per-boot token, the option letters, and one
  // fingerprint per request.
  assert.match(await (await fetch(origin + '/work')).text(), /<div id="root"><\/div>/);
  const awaiting = (await (await fetch(origin + '/api/v1/work')).json()).data.awaiting;
  assert.equal(awaiting.operator, 'fixture-operator');
  const drawn = awaiting.decisions.find((row) => row.id === decision.id);
  const asked = awaiting.actions.find((row) => row.id === action.id);
  const sat = awaiting.sittings.find((row) => row.id === sitting.id);
  assert.deepEqual(drawn.options.map((option) => option.letter), ['a', 'b']);
  assert.equal(drawn.recommendation, 'Proceed');
  assert.equal(asked.why_human, 'Synthetic test');
  // A sitting is offered with no fingerprint at all, because it carries no
  // control: there is nothing on that card a click could send.
  assert.equal(sat.sitting_with, 'mason');
  assert.equal(sat.fingerprint, undefined);

  const nonce = awaiting.token;
  const post = (path, payload, token = nonce) => fetch(origin + path, { method: 'POST', headers: {'content-type':'application/json',origin,'x-helmo-answer':token}, body:JSON.stringify(payload) });
  const answer = {ticket_id:decision.id,ratify:true,question_fingerprint:drawn.fingerprint};
  assert.notEqual((await post('/answer', answer, 'wrong')).status, 200);
  assert.equal(store.getTicket(decision.id).status, 'awaiting_human');
  // The question on screen is not the one on the ticket now.
  const stale = await post('/answer', {...answer, question_fingerprint: 'f'.repeat(16)});
  assert.equal(stale.status, 409);
  assert.match((await stale.json()).error, /reload/);
  assert.equal(store.getTicket(decision.id).status, 'awaiting_human');
  assert.equal((await post('/answer', answer)).status, 200);
  assert.equal(store.lastAnswer(decision.id).chosen_option, 'Proceed');
  // The write routes still live below /work, which the application's own
  // relative post resolves to.
  assert.equal((await post('/work/acted', {ticket_id:action.id,done:true,action_fingerprint:asked.fingerprint})).status, 200);
  assert.ok(store.getEvents(action.id).some(event => event.event_type === 'acted'));

  // Seen is posted from `/work` as relative "seen", which resolves to the
  // root. Unrouted there it answered plain text and the click showed a JSON
  // SyntaxError (H-2537). A refusal is JSON and acknowledges nothing; the
  // operator's click records him and changes nothing on the ticket.
  const noticed = create('A fact for the operator');
  const { notice } = store.raiseNotice(SEED, { ticket_id: noticed.id, text: 'Synthetic notice for the operator.' });
  const n = Number(notice.id.slice(2));
  const before = store.getTicket(noticed.id);
  const refused = await post('/seen', {notice_id:notice.id,seen:true}, 'wrong');
  assert.equal(refused.status, 403);
  assert.ok((await refused.json()).error);
  assert.equal(store.operatorNotice(n).acknowledged, null);
  const seen = await post('/seen', {notice_id:notice.id,seen:true});
  assert.equal(seen.status, 200);
  assert.equal((await seen.json()).id, notice.id);
  assert.equal(store.operatorNotice(n).acknowledged.acknowledged_by, 'fixture-operator');
  const after = store.getTicket(noticed.id);
  assert.deepEqual([after.status, after.assignee, after.updated_at], [before.status, before.assignee, before.updated_at]);
  assert.equal((await post('/work/seen', {notice_id:notice.id,seen:true})).status, 200);
});


// The remaining-work and shipped-milestone join (R-46 item 4). It lives in
// serve.js because the two stores may not read each other (R-47 C1), so this
// is the only place it can be proved: the roadmap package served on its own
// has no such field, and the Roadmap view must read that absence as unknown
// rather than as "nothing is outstanding".
test('the roadmap list says what remains and what shipped, with every denominator', async (t) => {
  const homes = installation(t);
  const roadmap = new Store(join(homes.ROADMAP_HOME, 'roadmap.db'));
  const worked = roadmap.createProject(SEED, { title: 'Initiative with work against it' }).id;
  const untouched = roadmap.createProject(SEED, { title: 'Initiative nobody has filed against' }).id;
  roadmap.close();

  const store = new WorkStore(join(homes.HELMO_HOME, 'helmo.db'));
  t.after(() => store.close());
  const file = (title, extra = {}) => store.createTicket(SEED, {
    title, body: 'Seeded for the remaining-work join', workstream: 'estate-ui', type: 'build', project: worked, ...extra,
  });
  const claimed = file('Open and claimed', { priority: 1, assignee: 'mason', status: 'in_progress' });
  const held = file('Open under a deliberate hold');
  // Seed a pre-retirement event: supported writes now refuse new holds.
  legacyHoldUpdate(store, SEED, {
    ticket_id: held.id, note: 'Held pending the operator’s own authorization',
    capacity_hold: { reason: 'Paused pending an evidence-backed plan', provenance: 'The operator, on the record', reconsider_when: 'The operator authorizes resumption' },
  });
  // The trap this row sets: a hold only the operator can release is NOT the
  // needs-human marker, so a surface reading `needs_human` alone reports
  // nobody is waiting (R-46 case 4).
  assert.equal(store.getTicket(held.id).needs_human, false);
  const template = file('Fortnightly code-health pass', { schedule: 'every 14d' });
  const shipped = file('Delivered, with a result on the record');
  store.updateTicket(SEED, {
    ticket_id: shipped.id, note: 'Delivered', status: 'done',
    evidence: [{ kind: 'commit', ref: 'helmo@0123456', role: 'result', note: 'The change itself' }],
    completion_account: { category: 'feature', summary: 'The initiative gained its first delivered thing.' },
  });
  const claimOnly = file('Closed with nothing to show for it');
  store.updateTicket(SEED, {
    ticket_id: claimOnly.id, note: 'Closed', status: 'done',
    completion_account: { category: 'maintenance', summary: 'Closed without recording what it produced.' },
  });
  const dropped = file('Abandoned');
  store.updateTicket(SEED, { ticket_id: dropped.id, note: 'Not worth doing', status: 'cancelled' });
  // Tagged to nothing on the roadmap: it must not leak into any initiative.
  store.createTicket(SEED, { title: 'Untagged work', body: 'No initiative', workstream: 'estate-ui', type: 'build' });

  const { origin } = await startApp(t, homes);
  const data = (await (await fetch(origin + '/api/v1/roadmap')).json()).data;
  const row = data.projects.find((project) => project.id === worked);

  // Six tagged, two of them open: the template is standing work and the three
  // closed rows are closed. Every count states what it is out of.
  assert.equal(row.remaining_work.reading, '2 open of 6 tagged');
  assert.equal(row.remaining_work.open_count, 2);
  assert.equal(row.remaining_work.closed_count, 3);
  assert.deepEqual(row.remaining_work.open.map((ticket) => ticket.id), [claimed.id, held.id]);
  assert.deepEqual(row.remaining_work.open[0], {
    id: claimed.id, title: 'Open and claimed', status: 'in_progress', assignee: 'mason', hold: null, needs_human: false,
  });
  assert.equal(row.remaining_work.open[1].hold.reconsider_when, 'The operator authorizes resumption');
  assert.equal(row.remaining_work.open[1].needs_human, false);
  // The template is named as the mechanism that watches the initiative, and
  // counted nowhere near the open work (R-46 case 5).
  assert.deepEqual(row.remaining_work.standing, [{ id: template.id, title: 'Fortnightly code-health pass', schedule: 'every 14d' }]);
  assert.match(row.remaining_work.coverage, /Recurring templates are standing work/);

  // One of the three closed rows left something behind. The cancelled row and
  // the evidence-free done stay in the denominator and are not named.
  assert.deepEqual(row.shipped.milestones.map((milestone) => milestone.id), [shipped.id]);
  assert.equal(row.shipped.milestones[0].result.ref, 'helmo@0123456');
  assert.equal(row.shipped.reading, '1 named of 1 closed with a recorded result, from 3 closed of 6 tagged');
  assert.ok(![claimOnly.id, dropped.id].some((id) => row.shipped.milestones.some((milestone) => milestone.id === id)));

  // Nothing filed against it reads as a real zero with its denominator, not as
  // an absent field — absence is reserved for "no work store here" (case 1).
  const empty = data.projects.find((project) => project.id === untouched);
  assert.equal(empty.remaining_work.reading, '0 open of 0 tagged');
  assert.deepEqual(empty.shipped.milestones, []);

  // Every other roadmap route is still the roadmap package's own.
  const detail = (await (await fetch(origin + `/api/v1/roadmap/projects/${worked}`)).json()).data;
  assert.equal(detail.project.id, worked);
  assert.equal(detail.project.remaining_work, undefined);
  assert.equal((await fetch(origin + '/api/v1/roadmap/projects/R-9999')).status, 404);
});

test('the served Functions board and shipped agent tool read the same function', async (t) => {
  const homes = installation(t);
  const { origin } = await startApp(t, homes);
  const client = new Client({ name: 'functions-fixture', version: '1' });
  const actor = { kind: 'human', name: 'Fixture owner' };
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(BIN, 'helmo'), 'mcp'],
    env: env({ ...homes, HELMO_ACTOR: JSON.stringify(actor) }),
  }));
  t.after(() => client.close());
  async function call(name, args) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    return JSON.parse(result.content[0].text).result;
  }
  const id = 'F-test-desk';
  const planned = seedTicket(homes, 'Synthetic planned action');
  const date = new Date(Date.now() - 60000).toISOString();
  closeTicket(homes, planned, 'Pass complete. No change needed.');
  await call('helmo_configure_function', {
    definition: {
      id, name: 'Synthetic desk', description: 'Contract fixture', scope: 'Synthetic checks only',
      owner: actor.name, version: '0.1', status_mode: 'planned', status_definition: 'Latest action done',
      stale_after_hours: 24, initiatives: ['R-1'], planned_work: [{ ticket_id: planned, due_at: date }],
      exceptions: [], measures: [{ id: 'items', name: 'Items', unit: 'count', goal: null, stale_after_hours: 24 }],
    },
    creation_decision: 'Fixture decision',
  });
  await call('helmo_report_function', {
    function_id: id, reading: { target: 'measure', measure_id: 'items', value: 0, observed_at: date, source: 'Fixture counter', kind: 'report' },
  });
  assert.equal((await fetch(origin + '/functions')).status, 200);
  const dashboard = (await (await fetch(origin + '/api/v1/functions')).json()).data.functions[0];
  assert.deepEqual(dashboard, await call('helmo_get_function', { function_id: id }));
  assert.equal(dashboard.status.value, 'up');
  assert.equal(dashboard.measures[0].reading.source, 'Fixture counter');
  for (const [query, args] of [['initiative=R-1', { initiative: 'R-1' }], [`ticket=${planned}`, { ticket: planned }]]) {
    assert.deepEqual((await (await fetch(`${origin}/api/v1/functions?${query}`)).json()).data,
      await call('helmo_list_functions', args));
  }
});
