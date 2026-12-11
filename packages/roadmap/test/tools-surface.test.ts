import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { Store } from '../src/store.js';
import { buildServer } from '../src/tools.js';
import { Actor } from '../src/types.js';

const actor: Actor = { name: 'test-agent', kind: 'agent', model: 'test', version: '0' };

async function connect(store: Store) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = buildServer(store, actor);
  const client = new Client({ name: 'test-agent', version: '0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
}

describe('the readiness basis on the tool surface', () => {
  it('publishes the qualifier with shaped, and not beside raw idea', async () => {
    const store = new Store(':memory:');
    const p = store.createProject(actor, { title: 'Owner-directed', body: 'a description this agent shaped' });
    store.recordReadinessVerdict(actor, {
      project_id: p.id, reviewed_revision: store.readinessRevision(p.id), verdict: 'pass',
      note: 'Record the sample approval.',
      operator_direction: { decided_by: 'operator', source: 'H-7@dev.example', quote: 'Proceed with the sample project.' },
    });
    const client = await connect(store);
    const read = async () => {
      const response = await client.callTool({ name: 'roadmap_list_projects', arguments: {} });
      return JSON.parse((response.content as { text: string }[])[0]!.text).result.projects[0];
    };
    expect(await read()).toMatchObject({ readiness: 'shaped', readiness_basis: 'operator_directed' });

    await client.close();
    store.close();
  });

  it('withholds a qualifier an older build left behind on a raw row', async () => {
    // Measured on release 2026.10-32's own dist: that build retires the verdict
    // and leaves readiness_basis set, so the pairing below is a state this
    // surface will really be asked to publish after a rollback and back.
    const dir = mkdtempSync(join(tmpdir(), 'roadmap-tools-'));
    const dbPath = join(dir, 'test.db');
    const store = new Store(dbPath);
    const p = store.createProject(actor, { title: 'Owner-directed', body: 'a description this agent shaped' });
    store.recordReadinessVerdict(actor, {
      project_id: p.id, reviewed_revision: store.readinessRevision(p.id), verdict: 'pass',
      note: 'Record the sample approval.',
      operator_direction: { decided_by: 'operator', source: 'H-7@dev.example', quote: 'Proceed with the sample project.' },
    });
    const direct = new Database(dbPath);
    direct.prepare("UPDATE projects SET readiness = 'raw idea' WHERE id = ?").run(p.id);
    direct.close();

    const client = await connect(store);
    const response = await client.callTool({ name: 'roadmap_list_projects', arguments: {} });
    const project = JSON.parse((response.content as { text: string }[])[0]!.text).result.projects[0];
    expect(project.readiness).toBe('raw idea');
    expect(project).not.toHaveProperty('readiness_basis');

    await client.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

it('records direction through MCP and reads it on the initiative', async () => {
  const store = new Store(':memory:');
  const p = store.createProject(actor, { title: 'Shift handover' });
  const client = await connect(store);
  try {
    const write = await client.callTool({
      name: 'roadmap_record_direction',
      arguments: {
        project_id: p.id, understanding: 'Help relief staff find unfinished work.',
        note: 'Inferred from the handover example.',
      },
    });
    expect(write.isError).not.toBe(true);
    const read = await client.callTool({ name: 'roadmap_get_project', arguments: { project_id: p.id } });
    expect(JSON.parse((read.content as { text: string }[])[0]!.text).result).toMatchObject({
      direction_understanding: 'Help relief staff find unfinished work.', status: 'Proposed',
    });
  } finally {
    await client.close();
    store.close();
  }
});

describe('undeclared MCP arguments (R-41)', () => {
  it('labels project dollars as a partial mixed-basis rollup', async () => {
    const store = new Store(':memory:');
    store.createProject(actor, { title: 'Visible project' });
    const client = await connect(store);
    const response = await client.callTool({ name: 'roadmap_list_projects', arguments: {} });
    const project = JSON.parse((response.content as { text: string }[])[0]!.text).result.projects[0];
    expect(project.usage_disclosure).toMatchObject({ value: 0, basis: 'ticket_cost_usd_rollup_legacy_mixed_unknown' });
    expect(project.usage_disclosure.coverage).toContain('unmetered work are excluded');
    await client.close();
    store.close();
  });

  it('refuses an undeclared write field before recording anything', async () => {
    const store = new Store(':memory:');
    const client = await connect(store);
    const before = JSON.stringify(store.dumpState());

    const response = await client.callTool({
      name: 'roadmap_add_project',
      arguments: { title: 'Strict input schemas', body_append: 'This field does not exist.' },
    });

    expect(response.isError).toBe(true);
    expect((response.content as { text: string }[])[0]!.text).toContain('body_append');
    expect(JSON.stringify(store.dumpState())).toBe(before);
    await client.close();
    store.close();
  });

  it('refuses an unknown read filter instead of returning an unfiltered roadmap', async () => {
    const store = new Store(':memory:');
    store.createProject(actor, { title: 'Visible project' });
    const client = await connect(store);

    const response = await client.callTool({
      name: 'roadmap_list_projects',
      arguments: { workstream: 'estate-ui' },
    });

    expect(response.isError).toBe(true);
    expect((response.content as { text: string }[])[0]!.text).toContain('workstream');
    await client.close();
    store.close();
  });

  it('refuses an unsafe explicit charter id at the MCP schema without poisoning later mints', async () => {
    const store = new Store(':memory:');
    const client = await connect(store);
    const refused = await client.callTool({
      name: 'roadmap_set_charter_item',
      arguments: {
        shape: 'objective', id: 'OBJ-9007199254740993', statement: 'unsafe', source: 'doc', horizon: 'near', rank: 1,
      },
    });
    expect(refused.isError).toBe(true);
    expect((refused.content as { text: string }[])[0]!.text).toContain('safe integer suffix');

    const minted = await client.callTool({
      name: 'roadmap_set_charter_item',
      arguments: { shape: 'objective', statement: 'safe', source: 'doc', horizon: 'near', rank: 1 },
    });
    expect(JSON.parse((minted.content as { text: string }[])[0]!.text).result.id).toBe('OBJ-1');
    await client.close();
    store.close();
  });

  it('publishes every tool as strict, so no new door can silently opt out', async () => {
    const store = new Store(':memory:');
    const client = await connect(store);
    const loose = (await client.listTools()).tools.filter(
      (tool) => (tool.inputSchema as { additionalProperties?: unknown }).additionalProperties !== false,
    );

    expect(loose.map((tool) => tool.name)).toEqual([]);
    await client.close();
    store.close();
  });
});
