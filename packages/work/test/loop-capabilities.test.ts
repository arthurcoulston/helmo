import { describe, it, expect, beforeEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Store } from '../src/store.js';
import { buildServer } from '../src/tools.js';
import { loopCapabilities, UNATTENDED_WITHHELD } from '../src/loop-capabilities.js';
import { Actor } from '../src/types.js';

// H-3933, acting on H-3900's measurement. Two of Helmo's tools can never be
// exercised by an unattended Rev loop, and both were offered to one on every
// call it made. The fix has two halves that have to agree: the store refuses
// them on the server-bound `rev:` stamp rather than the stated kind, and the
// tool surface does not advertise what it will only refuse.

const arthur: Actor = { name: 'arthur', kind: 'human' };
const relay: Actor = { name: 'mason', kind: 'orchestrator', model: 'test-model', version: '1.0', session: 'desk-2026-11-03' };
const seat: Actor = { name: 'mason', kind: 'agent', model: 'test-model', version: '1.0' };
const loop: Actor = { ...seat, session: 'rev:mason' };

let s: Store;
beforeEach(() => { s = new Store(':memory:'); });

describe('a Rev loop iteration cannot steer a workstream (H-3933)', () => {
  it('refuses on the stamp even when the iteration states a kind that may steer', () => {
    // The whole point: `kind` is the caller's to state, and H-3612 measured
    // the answer gate being shed exactly this way. Each of these is the same
    // unattended iteration wearing a different hat.
    for (const kind of ['agent', 'orchestrator', 'human'] as const) {
      expect(() => s.setWorkstream({ ...loop, kind }, { name: 'estate-ui', budget_usd: 9_000 }))
        .toThrow(/Rev loop iteration cannot steer a workstream/);
    }
    // Routing the stream to itself is refused by the same gate, not only the
    // budget: both are what the field exists to prevent.
    expect(() => s.setWorkstream(loop, { name: 'estate-ui', seat: 'mason' }))
      .toThrow(/Rev loop iteration cannot steer a workstream/);
  });

  it('leaves the attended routes the record actually uses', () => {
    // Negative controls, and they are the live record's own shape: of 23
    // workstream_set events, every one is a human or an orchestrator relay,
    // carrying no session or a desk/summon one. None is `rev:`-stamped.
    expect(s.setWorkstream(arthur, { name: 'estate-ui', budget_usd: 50 }).budget_usd).toBe(50);
    expect(s.setWorkstream(relay, { name: 'estate-ui', seat: 'mason' }).seat).toBe('mason');
    // And the older, broader rule still holds for an unstamped agent.
    expect(() => s.setWorkstream(seat, { name: 'estate-ui', budget_usd: 1 })).toThrow(/operator steering/);
  });
});

describe('a loop is not offered what it will only be refused (H-3933)', () => {
  async function offered(envActor: Actor | null): Promise<string[]> {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-agent', version: '0' });
    await Promise.all([buildServer(s, envActor).connect(serverSide), client.connect(clientSide)]);
    const names = (await client.listTools()).tools.map((t) => t.name);
    await client.close();
    return names;
  }

  // Derived, deliberately, and this is the one place in the repo where that is
  // right: increment 11a made `UNATTENDED_WITHHELD` what the Team surface
  // REPORTS, so the question is no longer "are these two tools withheld" but
  // "is the declaration the surface shows the set the server actually
  // withholds". A literal here would let the two drift in step.
  const withheld = UNATTENDED_WITHHELD.map((w) => w.tool);

  it('withholds exactly the declared refused tools from a rev-stamped server', async () => {
    // The declaration itself, so a tool added to it without a registration to
    // match is caught here and not by a surface claiming a withholding that
    // does not happen.
    expect(withheld).toEqual(['helmo_answer_ticket', 'helmo_set_workstream', 'helmo_acknowledge_notice']);
    const attended = await offered(relay);
    const unattended = await offered(loop);
    expect(attended).toEqual(expect.arrayContaining(withheld));
    for (const name of withheld) expect(unattended).not.toContain(name);
    // Exactly those two and nothing else: a catalog change that quietly took
    // a third tool with it would read as this one passing.
    expect(attended.filter((n) => !unattended.includes(n))).toEqual(withheld);
    expect(unattended.length).toBe(attended.length - withheld.length);
  });

  it(`leaves every other client's catalog whole`, async () => {
    // An attended desk session, and a remote caller, which binds no identity
    // at all — `revLoopIteration` has to read null as "not a loop".
    for (const actor of [arthur, relay, seat, null]) {
      expect(await offered(actor)).toEqual(expect.arrayContaining(withheld));
    }
  });

  it('still offers the escalation route a loop does have', async () => {
    // Bound C of the finding, held to: the tools whose absence would strand a
    // ticket or a question are not what gets trimmed. A loop that reached for
    // answer_ticket is meant to withdraw its own ask instead.
    const unattended = await offered(loop);
    for (const name of ['helmo_withdraw_human_return', 'helmo_return_to_human', 'helmo_create_ticket']) {
      expect(unattended).toContain(name);
    }
  });
});

describe('the declaration the Team surface reads (H-3933 increment 11a)', () => {
  it('answers about the identity it was asked about, not about a seat name', () => {
    const live = loopCapabilities('rev:mason:60074:2:1793724211278');
    expect(live.unattended).toBe(true);
    expect(live.withheld.map((w) => w.tool)).toEqual(['helmo_answer_ticket', 'helmo_set_workstream', 'helmo_acknowledge_notice']);
    // Every entry says why it is refused anyway: a surface that lists a
    // withheld tool without the reason reads as a capability someone removed.
    for (const w of live.withheld) expect(w.because.length).toBeGreaterThan(20);
  });

  it('withholds nothing from an attended identity, or from one that binds none', () => {
    // The negative controls that matter. `null` is every remote caller, and
    // reading a missing identity as a loop would narrow the phone's whole
    // surface; a desk stamp is an attended session.
    for (const session of [null, 'desk-2026-11-03', 'summon-mason-1']) {
      const reading = loopCapabilities(session);
      expect(reading.unattended).toBe(false);
      expect(reading.withheld).toEqual([]);
    }
  });

  it('reads the stamp the way the server does, whitespace and all', () => {
    // One predicate, so a stamp the store would refuse on cannot read as
    // attended here: `revLoopIteration` trims, and so must this.
    expect(loopCapabilities(' rev:ward ').unattended).toBe(true);
    expect(loopCapabilities('').unattended).toBe(false);
    expect(loopCapabilities('not-rev:mason').unattended).toBe(false);
  });
});
