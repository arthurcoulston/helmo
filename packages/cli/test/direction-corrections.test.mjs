import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { testEnv } from '../../../scripts/test-env.mjs';
import { launchBrowser } from '../../work/scripts/browser.mjs';

const helmo = fileURLToPath(new URL('../bin/helmo.js', import.meta.url));
const principal = { name: 'operator', kind: 'human' };
const agent = (name) => ({ name, kind: 'agent', model: 'fixture', version: 'fixture' });
const lead = agent('lead');
const firstOwner = agent('packager');
const secondOwner = agent('runtime-owner');

async function connect(t, entry, cwd, env, actor) {
  const client = new Client({ name: 'correction-test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [entry, 'mcp'], cwd,
    env: { ...env, HELMO_ACTOR: JSON.stringify(actor) }, stderr: 'pipe',
  }));
  t.after(() => client.close());
  const call = async (name, args, error) => {
    const reply = await client.callTool({ name, arguments: args });
    const body = JSON.parse(reply.content[0].text);
    if (error) {
      assert.equal(reply.isError, true, JSON.stringify(body));
      assert.match(body.error, error);
    } else {
      assert.equal(reply.isError, undefined, JSON.stringify(body));
    }
    return body.result;
  };
  return Object.assign(call, { close: () => client.close(), version: client.getServerVersion()?.version });
}

async function runJourney(t, previous) {
  const cwd = mkdtempSync(join(tmpdir(), 'direction-corrections-'));
  const env = {
    ...testEnv({ PATH: process.env.PATH, HOME: cwd }, { home: join(cwd, 'runtime') }),
    HELMO_DB: join(cwd, 'work.db'), ROADMAP_DB: join(cwd, 'roadmap.db'),
    HELMO_APP_PORT: '0', ROADMAP_LEADER: lead.name,
  };
  const seed = await connect(t, previous || helmo, cwd, env, principal);
  const { id: project_id } = await seed('roadmap_add_project', { title: 'Install a revised launch guide' });
  await seed('roadmap_record_direction', {
    project_id, understanding: 'Use the published guide to configure the launch.',
    note: 'The guide describes the new startup instructions.',
  });
  const work = (title, assignee) => seed('helmo_create_ticket', {
    title, assignee, project: project_id, workstream: 'team', type: 'build', body: 'Synthetic work.',
  });
  const first = await work('Update the selected instructions', firstOwner.name);
  const second = await work('Check an ordinary startup', secondOwner.name);
  const unrelated = await work('Refresh the archive index', firstOwner.name);
  t.diagnostic(`Seeded both stores with Helmo ${seed.version}`);
  await seed.close();
  const leadCall = await connect(t, helmo, cwd, env, lead);
  t.diagnostic(`Opened both stores with Helmo ${leadCall.version}`);
  const firstCall = await connect(t, helmo, cwd, env, firstOwner);
  const secondCall = await connect(t, helmo, cwd, env, secondOwner);
  const current = await leadCall('roadmap_get_project', { project_id });
  assert.match(current.direction_understanding, /published guide/);
  await leadCall('roadmap_record_direction', {
    project_id, understanding: 'Check the instructions used by the active launch.',
    note: 'The active launch still loads the previous guide.',
    if_revision: current.revision,
  });
  const revised = await leadCall('roadmap_get_project', { project_id });
  const direction_seq = revised.events.findLast((event) => event.event_type === 'direction_recorded').seq;
  const correction = { project_id, direction_seq };
  const links = { ...correction, ticket_ids: [first.id, second.id] };
  await firstCall('roadmap_link_direction_correction', links, /Only the configured Roadmap lead/);
  await leadCall('roadmap_link_direction_correction', links);
  await leadCall('roadmap_link_direction_correction', links);
  const reading = () => leadCall('roadmap_get_direction_corrections', { project_id });
  const response = (ticket_id, note, evidence_ref) => ({ ...correction, ticket_id, note, evidence_ref });
  const firstResponse = response(first.id, 'The selected release now loads the revised guide.', 'https://example.com/releases/guide');
  const secondResponse = response(second.id, 'An ordinary startup loaded both revised sections.', 'https://example.com/launches/sample');
  await firstCall('helmo_record_direction_correction_response', secondResponse, /current Work ticket owner/);
  await firstCall('helmo_record_direction_correction_response',
    response(unrelated.id, 'Unrelated.', 'https://example.com/archive'), /not linked/);
  await firstCall('helmo_record_direction_correction_response', firstResponse);

  const child = spawn(process.execPath, [helmo, 'serve'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    rmSync(cwd, { recursive: true, force: true });
  });
  const origin = await new Promise((resolve, reject) => {
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const match = output.match(/Helmo app: (http:\/\/[^\s]+)/);
      if (match) resolve(match[1]);
    });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`Helmo exited ${code}: ${output}`)));
  });
  const fromApp = async () => {
    const reply = await fetch(`${origin}/api/v1/roadmap/projects/${project_id}`);
    assert.equal(reply.status, 200);
    return (await reply.json()).data.direction_corrections;
  };
  const check = async (secondEvidence) => {
    const [correctionReading, ...other] = await fromApp();
    assert.equal(other.length, 0);
    assert.equal(correctionReading.direction_seq, direction_seq);
    assert.match(correctionReading.understanding, /active launch/);
    const tickets = correctionReading.tickets;
    assert.deepEqual(tickets.map((ticket) => [ticket.id, ticket.assignee]), [
      [first.id, firstOwner.name], [second.id, secondOwner.name],
    ]);
    assert.equal(tickets[0].response.evidence_ref, firstResponse.evidence_ref);
    assert.equal(tickets[0].response.note, firstResponse.note);
    assert.equal(tickets[1].response?.evidence_ref ?? null, secondEvidence);
    assert.equal(tickets[1].response?.note ?? null, secondEvidence ? secondResponse.note : null);
    const agentReading = await reading();
    assert.deepEqual(agentReading.corrections[0].tickets.map(({ ref, ...ticket }) => ticket), tickets);
    t.diagnostic(JSON.stringify(tickets));
  };
  await check(null);

  let page;
  if (process.env.CORRECTION_PROOF_BROWSER) {
    const browser = await launchBrowser();
    t.after(() => browser.close());
    page = await browser.newPage({ viewport: { width: 390, height: 800 } });
    await page.goto(`${origin}/roadmap#${project_id}`);
    await page.getByRole('heading', { name: 'Direction corrections' }).waitFor();
    await page.getByRole('link', { name: firstResponse.evidence_ref }).waitFor();
    await page.getByText('Awaiting response', { exact: true }).waitFor();
  }

  await secondCall('helmo_record_direction_correction_response', secondResponse);
  await check(secondResponse.evidence_ref);
  if (page) {
    await page.getByRole('link', { name: secondResponse.evidence_ref }).waitFor({ timeout: 23_000 });
    assert.equal(await page.getByText('Awaiting response', { exact: true }).count(), 0);
    assert(await page.getByRole('link', { name: firstResponse.evidence_ref }).isVisible());
  }

  await firstCall('helmo_update_ticket', {
    ticket_id: unrelated.id, status: 'in_progress', note: 'Start the ordinary archive update.',
  });
  await firstCall('helmo_update_ticket', {
    ticket_id: unrelated.id, status: 'done', note: 'The archive index is current.',
    evidence: [{ kind: 'url', ref: 'https://example.com/archive', role: 'result' }],
    completion_account: { category: 'maintenance', summary: 'The archive index is current.' },
  });
  const closed = await firstCall('helmo_get_ticket', { ticket_id: unrelated.id, format: 'history' });
  assert.equal(closed.status, 'done');
  assert(!closed.events.some((event) => event.event_type === 'direction_correction_response'));
}

test('an initiative lead sees each owner’s correction evidence and outstanding work', { timeout: 50_000 },
  (t) => runJourney(t));
const previous = process.env.CORRECTION_PROOF_PREVIOUS;
if (previous) test('direction corrections work after opening stores from the preceding release', { timeout: 50_000 },
  (t) => runJourney(t, previous));
