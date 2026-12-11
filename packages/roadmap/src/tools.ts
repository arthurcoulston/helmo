import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { Store } from './store.js';
import { Actor, ACTOR_KINDS, DEP_TYPES, EFFORT_SIZES, HEALTH, HORIZONS, Project, RoadmapError, SHIPPED, STATUSES, statusReading, TERMINAL, VALUE_LEVELS } from './types.js';
import { running } from './build.js';
import { Installation } from './install.js';
import { localRecordRef, qualifiedRecordRef } from './reference.js';
import { HELMO_VERSION, isLoopSession } from '@helmo/core';

// Single source of truth for the MCP tool surface, Helmo-style: tool
// descriptions are guidance-as-deployed. Edit them here and only here.

// Same ceiling as Work's, for the same advisory (GHSA-46jr-4wx8-v453, H-3517).
// Roadmap serves stdio only, so no remote caller reaches it, but the two tool
// surfaces are built the same way and a limit that holds on one and not the
// other is a limit nobody can state.
const MAX_TOOL_INPUT_ELEMENTS = 10_000;

const actorSchema = z
  .object({
    name: z.string(),
    kind: z.enum(ACTOR_KINDS),
    model: z.string().optional(),
    version: z.string().optional(),
    session: z.string().optional(),
  })
  .optional()
  .describe('Who is writing. Omit only when ROADMAP_ACTOR (or HELMO_ACTOR) in the server environment already names you exactly. Interactive sessions: pass your true identity on every write — {name, kind: "agent", model: your exact model ID, version: your harness version}. Writes without a truthful complete identity are rejected.');

// A raw shape is wrapped by the MCP SDK in a non-strict object, which silently
// strips undeclared keys. Refuse them before a handler can read or write (R-41).
function strict<S extends z.ZodRawShape>(shape: S) {
  return z.object(shape).strict();
}

const charterIdSchema = z.string().refine((ref) => {
  const id = ref.split('@', 1)[0]!;
  const match = /^(OBJ|BET)-(\d+)$/.exec(id);
  return Boolean(match && Number.isSafeInteger(Number(match[2])));
}, 'Charter ids must be OBJ-n or BET-n with a safe integer suffix');

function result(data: unknown, warnings: string[] = []): { content: { type: 'text'; text: string }[] } {
  const body: Record<string, unknown> = { result: data };
  if (warnings.length) body['warnings'] = warnings;
  return { content: [{ type: 'text', text: JSON.stringify(body, null, 1) }] };
}

function fail(e: unknown): { content: { type: 'text'; text: string }[]; isError: true } {
  const msg = e instanceof RoadmapError ? e.message : `Unexpected error: ${String(e)}`;
  return { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true };
}

function compact(p: Project) {
  return {
    id: p.id, title: p.title, status: p.status, readiness: p.readiness, actual_usd: p.actual_usd, updated_at: p.updated_at,
    // The basis qualifies 'shaped' and means nothing beside 'raw idea'. A row
    // reshaped while an older build was selected keeps its last basis in the
    // column (that build's update path does not clear it), so reading the
    // column unconditionally would surface that leftover as a current fact.
    ...(p.readiness === 'shaped' && p.readiness_basis ? { readiness_basis: p.readiness_basis } : {}),
    ...(p.direction_understanding !== null ? { direction_understanding: p.direction_understanding } : {}),
    ...(p.health ? { health: p.health, health_reason: p.health_reason } : {}),
    ...(p.archived ? { archived: true } : {}),
    usage_disclosure: {
      value: p.actual_usd,
      basis: 'ticket_cost_usd_rollup_legacy_mixed_unknown',
      coverage: 'tagged tickets with recorded cost_usd only; desk and other unmetered work are excluded',
    },
  };
}

export function buildServer(
  store: Store,
  envActor: Actor | null,
  install?: Installation,
  server = new McpServer({ name: 'helmo-roadmap', version: HELMO_VERSION }, { maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS }),
): McpServer {
  const resolveActor = (override?: Actor): Actor => {
    if (isLoopSession(envActor?.session)) {
      if ((override?.name !== undefined && override.name !== envActor!.name) ||
          (override?.session !== undefined && override.session !== envActor!.session)) {
        throw new RoadmapError('supervised_identity_conflict: use the bound seat and session.');
      }
      return { ...envActor!, ...override, name: envActor!.name, session: envActor!.session };
    }
    return override ?? envActor ?? ({} as Actor);
  };
  const identity = store.installationIdentity();
  // The installation references are minted from and checked against is the one
  // the STORE was opened as, not the one this call was handed: a surface that
  // qualified ids with one identity while serving another's records would hand
  // out references that are wrong in the one way this whole mechanism exists to
  // prevent. `install` remains the argument for naming the process.
  const target = store.installationTarget() ?? install;
  const label = install?.label ?? identity.process ?? identity.stored ?? 'unknown';
  const ok = (data: unknown, warnings: string[] = []) => {
    const ids = new Set<string>();
    const visit = (value: unknown): void => {
      if (typeof value === 'string' && /^(R|OBJ|BET)-\d+$/.test(value)) ids.add(value);
      else if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') Object.values(value).forEach(visit);
    };
    visit(data);
    return result({
      installation: { name: label, clear: identity.clear, ...(identity.stored ? { stored: identity.stored } : {}), build: running() },
      // `id` stays bare, so every caller reading it is unaffected; `qualified`
      // is the spelling that survives being carried to another installation,
      // because there it refuses instead of resolving (H-2506). Until then it
      // was `<label>:<id>` — a second idiom for Helmo's `<id>@<label>`, and one
      // no installation, not even the one that minted it, would accept back.
      references: [...ids].map((id) => ({ id, qualified: qualifiedRecordRef(id, target) })),
      ...data as object,
    }, warnings);
  };
  /** Resolve an incoming reference to a local id before it reaches the store:
   *  bare ids pass through, a qualifier naming this installation is dropped,
   *  one naming another refuses (H-2506). */
  const local = (ref: string): string => localRecordRef(ref, target);

  server.registerTool(
    'roadmap_add_project',
    {
      description:
        `Add a project to the roadmap — the record of work WORTH doing, the layer above Helmo's tickets of work BEING done. Getting an idea in costs nothing: a title, ideally a sentence of body. Everything else (claims, citations, shaping) accretes later; that is the design, not an omission. Bad ideas belong here too — recording an idea and ranking it low is the process succeeding.\n\n` +
        `A project is a thing that ships ("Helmo v2.0", "Run a hackathon"), not a domain that never ends (that is a Helmo workstream) and not code-shaped by default. New projects enter 'parked' unless you pass status 'shaping' because active work on the description is starting now. Projects are never claimed or executed directly — when one is declared go, a builder breaks it into Helmo tickets and the work happens there.`,
      inputSchema: strict({
        title: z.string().describe('One line, plain language'),
        body: z.string().optional().describe('A sentence is enough to start; the first sweep assesses fit from it'),
        status: z.enum(['parked', 'shaping']).optional(),
        actor: actorSchema,
      }),
    },
    async ({ actor, ...input }) => {
      try {
        const p = store.createProject(resolveActor(actor as Actor | undefined), input);
        return ok({ id: p.id, project: compact(p) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'roadmap_get_project',
    {
      description:
        `Fetch one project: current fields, computed blocked-ness, deps, all claims (value/effort, with authors and reasons), objective citations, and the event history. Use it before shaping, critiquing, or re-ranking — the history is where earlier judgments and their reasons live.\n\n` +
        `The response also carries 'revision', the project's state as of this read — every field here is read under one snapshot, so the revision belongs to the text beside it. If what you write next depends on what you just read — reshaping a description, judging it ready, reversing a status — pass that number back as roadmap_update_project's 'if_revision' and the write is refused if a second writer moved the project in between. It covers this project's own record: 'blocked_by' and incoming 'deps' are facts about OTHER projects and can change without moving it, so a decision that turns on the dependency graph needs more than this token.\n\nA bare id means this installation's record, and every result says on its envelope which installation that is. The 'references' array pairs each id this result mentions with that id qualified by the installation (R-4@dev.roadmap) — quote THAT anywhere the reference may travel, because ids are minted per installation and the qualified form is REFUSED by any other rather than answered with its own unrelated R-4. Every tool here takes either spelling.`,
      inputSchema: strict({ project_id: z.string() }),
    },
    async ({ project_id }) => {
      try {
        // One snapshot, not seven reads — see Store.projectSnapshot for why the
        // revision is worthless if the body beside it came from another one.
        const { project, ...rest } = store.projectSnapshot(local(project_id));
        return ok({ ...project, ...rest });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'roadmap_list_projects',
    {
      description:
        `The roadmap in derived rank order. Rank is never set by hand: facts (Active, Planned, Ready, shaped, blocked, raw or Paused) set the tier; judgments (cited objective rank, latest value claim, effort) order within it; every row carries a one-line explanation of its position. Monitoring, Completed and Canceled projects are excluded unless you filter for them by status; ship_next retains the Planned and Active work phase for compatibility. ready_queue lists the principal’s lane commitments in go-ahead order. Only Active projects count toward a growing-work-phase warning.\n\n` +
        `The response also carries the charter projection (objectives by the principal's rank, and bets) so fit can be assessed without a second call. A project marked "advances nothing stated" is a signal worth reading, not an error — some work is maintenance; the visibility is the point.`,
      inputSchema: strict({
        status: z.enum(STATUSES).optional().describe('Filter to one status, read in today\'s vocabulary — a row still stored with a pre-R-46 word matches the status it always meant. Shipped, completed and canceled rows are only visible this way'),
        limit: z.number().int().optional(),
      }),
    },
    async ({ status, limit }) => {
      try {
        if (status && (SHIPPED.includes(status) || TERMINAL.includes(status))) {
          // Off the ranked list; a plain listing serves the shelf and the archive.
          const rows = (store.dumpState()['projects'] as Project[])
            .filter((p) => statusReading(p.status) === status)
            .slice(0, limit ?? 50);
          return ok({ projects: rows.map(compact), count: rows.length });
        }
        let ranked = store.rankProjects();
        if (status) ranked = ranked.filter((r) => statusReading(r.project.status) === status);
        ranked = ranked.slice(0, limit ?? 50);
        const watching = (store.dumpState()['projects'] as Project[]).filter((p) => statusReading(p.status) === 'Monitoring');
        return ok({
          projects: ranked.map((r) => ({
            ...compact(r.project),
            rank: r.rank,
            explanation: r.explanation,
            ...(r.blocked_by.length ? { blocked_by: r.blocked_by } : {}),
          })),
          count: ranked.length,
          objectives: store.listObjectives().map((o) => ({ id: o.id, rank: o.rank, horizon: o.horizon, statement: o.statement })),
          bets: store.listBets().map((b) => ({ id: b.id, statement: b.statement, stake: b.stake, falsifier: b.falsifier })),
          ship_next: store.authorizedProjects().map((p: Project) => p.id),
          ready_queue: store.readyQueue().map(({ id, lane }) => ({ id, lane })),
          ...(watching.length ? { shipped_watching: watching.map((p) => p.id) } : {}),
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'roadmap_update_project',
    {
      description:
        `Record a change to a project: shaping the description, moving it through the statuses (Proposed · Ready · Planned · Active · Monitoring · Completed · Paused · Canceled), pausing it with an exit condition, hiding a finished record. Every call requires a 'note' — one or two lines, plain language; notes are the story the principal reads.\n\n` +
        `One status answers one question. 'Proposed' is an idea on the list; how refined it is, is readiness (raw idea / shaped), set by a readiness review (roadmap_record_readiness_verdict) and NOT by a status write. 'Planned' is the principal's recorded go and is NEVER set here (roadmap_set_ship_next records it). 'Ready' is a queued go and is also entered only via roadmap_set_ship_next. Runtime moves it to Planned when it assigns composition. The lead moves it to Active after filing build tickets. 'Active' means work is in flight, and is reachable only from a recorded go — nothing ships that the human never declared go on. 'Monitoring' means newly delivered: feedback, bug fixes, loose ends; reachable only from Active or from within the shipped family. 'Completed' records that the outcome is verified and the maintenance is a standing decision by the principal — move a project there only when that decision has been stated. 'Paused' is a delivery deliberately on hold; record unpark_condition ("revisit when Helmo has one external user") so a sweep can retest the condition instead of the pause rotting silently. 'Canceled' is terminal and permanent — ran its course, or killed before shipping; a revived idea is a new project with a 'relates' link.\n\n` +
        `Whether a project is in trouble is 'health', a separate judgment with its own reason (roadmap_record_health): a Paused delivery can be Off track and a Monitoring one At risk. 'archived' hides a finished row from the surfaces — it is the one field a Canceled project still accepts, and only a Completed or Canceled row can be hidden.\n\n` +
        `Every one of those rules is decided against the project as it is when the write lands, and a project has more than one writer. If this update depends on what you read first — you reshaped the body you just read, you judged that description ready, you are reversing a status — pass 'if_revision' with the 'revision' that read gave you: the write is then refused, with nothing stored, if anyone moved the project in between, instead of silently landing on top of their change. Omit it for a write that turns on nothing you read. The response carries the new revision either way.`,
      inputSchema: strict({
        project_id: z.string(),
        note: z.string(),
        if_revision: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('The revision this update was decided against, from roadmap_get_project — refuses the write if the project has moved since'),
        status: z.enum(['Proposed', 'Active', 'Monitoring', 'Completed', 'Paused', 'Canceled']).optional(),
        archived: z.boolean().optional().describe('Hide a Completed or Canceled row from the surfaces, or show it again'),
        title: z.string().optional(),
        body: z.string().optional().describe('The project description accretes and gets rewritten over months — keep it current enough to support an informed commitment decision'),
        parked_reason: z.string().optional().describe('Why it is paused'),
        unpark_condition: z.string().optional().describe('What would resume this — phrased so a sweep can test it'),
        actor: actorSchema,
      }),
    },
    async ({ actor, ...input }) => {
      try {
        const { project, revision, warnings } = store.updateProject(resolveActor(actor as Actor | undefined), { ...input, project_id: local(input.project_id) });
        return ok({ ...compact(project), revision }, warnings);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'roadmap_record_claim',
    {
      description:
        `Record a value or effort judgment on a project. Judgments are claims with an author, a date, and a one-line reason — never naked numbers; the latest claim of each kind is what ranking uses, and the history stays. Lowering a project's value is ordinary maintenance, not a dispute: the crew agreeing an idea is low-value is the critique working.\n\n` +
        `value: level high|medium|low. effort: size S|M|L|XL plus predicted_usd — the dollar prediction is checked against the metered actual rolled up from the project's Helmo tickets, which is what teaches the crew what a size really costs and lets falling costs re-sort the list. No hour estimates, no dates.`,
      inputSchema: strict({
        project_id: z.string(),
        kind: z.enum(['value', 'effort']),
        level: z.enum(VALUE_LEVELS).optional().describe('value claims'),
        size: z.enum(EFFORT_SIZES).optional().describe('effort claims'),
        predicted_usd: z.number().min(0).optional().describe('effort claims: predicted total cost in dollars — the falsifiable half of the estimate'),
        reason: z.string().describe('One line on why — what makes this high/low value, or what the size hinges on'),
        actor: actorSchema,
      }),
    },
    async ({ actor, ...input }) => {
      try {
        return ok(store.recordClaim(resolveActor(actor as Actor | undefined), { ...input, project_id: local(input.project_id) }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'roadmap_record_readiness_verdict',
    {
      description:
        `Record a review of a project's commitment-readiness. Read the project first and pass its readiness revision: verdicts on identical state form one append-only set, each reviewer's latest verdict is their own correction, and any FAIL governs. A mixed set is contested. A passing set makes the project's readiness 'shaped' — the field, not its status; a failed or contested set leaves it 'raw idea'. Any non-verdict project change makes the old revision stale, and a refused write stores nothing.\n\n` +
        `The description's last shaper cannot review their own work — the rule exists so the principal never commits on text only its author read. Where the principal has already given the go, that protection has nothing left to protect, and the shaper may record their own verdict by passing 'operator_direction': who decided, where that decision is recorded, and their own words. The verdict is then stored and shown as directed by the principal, never as the independent review it was not, and the go event carries the same basis. Do not pass it to stand in for a review nobody asked for, and never to attribute a decision the principal did not state.`,
      inputSchema: strict({
        project_id: z.string(),
        reviewed_revision: z.number().int().positive().describe('The readiness_revision from roadmap_get_project'),
        verdict: z.enum(['pass', 'fail']),
        note: z.string().describe('Why it is ready, or the concrete issue that remains'),
        operator_direction: z
          .object({
            decided_by: z.string().describe('The principal who gave the go'),
            source: z.string().describe('Where that direction is recorded — a ticket ref, a meeting note'),
            quote: z.string().describe("Their own words, so a reader judges the direction rather than your account of it"),
          })
          .optional()
          .describe('Only for recording your OWN verdict on a description you shaped, under a go the principal has already given'),
        actor: actorSchema,
      }),
    },
    async ({ actor, ...input }) => {
      try {
        const { project, readiness } = store.recordReadinessVerdict(resolveActor(actor as Actor | undefined), { ...input, project_id: local(input.project_id) });
        return ok({ project: compact(project), readiness });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'roadmap_record_health',
    {
      description:
        `Record whether a project is in trouble, and why. Health is On track, At risk or Off track, and the reason is required: a badge nobody can argue with decays into decoration. It is a separate fact from status — a Paused delivery can be Off track, a Monitoring one At risk — and it is the owner's own judgment, never derived from a count. Set it when the reading changes, not on a timer; pass health null with a reason to withdraw a reading that no longer holds.`,
      inputSchema: strict({
        project_id: z.string(),
        health: z.enum(HEALTH).nullable().describe('On track | At risk | Off track, or null to withdraw the reading'),
        reason: z.string().describe('One line on what makes it this — the blocker, the hold, or what came good'),
        actor: actorSchema,
      }),
    },
    async ({ actor, ...input }) => {
      try {
        return ok(compact(store.recordHealth(resolveActor(actor as Actor | undefined), { ...input, project_id: local(input.project_id) })));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'roadmap_record_direction',
    {
      description:
        "Record or revise the initiative lead's current understanding of the principal's direction. Say what the work should achieve, for whom, what matters most, and what is still uncertain. Use what the principal said and how they steered as evidence. This is the lead's judgment, not a quotation, approval, or status change. Read it back with roadmap_get_project. Pass if_revision from that read when revising an existing understanding.",
      inputSchema: strict({
        project_id: z.string(),
        understanding: z.string().nullable().describe('The full current understanding, or null to withdraw it'),
        note: z.string().describe('What evidence shaped or changed this understanding'),
        if_revision: z.number().int().positive().optional(),
        actor: actorSchema,
      }),
    },
    async ({ actor, ...input }) => {
      try {
        const { project, revision } = store.recordDirection(
          resolveActor(actor as Actor | undefined), { ...input, project_id: local(input.project_id) },
        );
        return ok({ id: project.id, direction_understanding: project.direction_understanding, revision });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'roadmap_cite',
    {
      description:
        `Tie a project to a charter objective with a checkable one-line claim of HOW it advances it ("advances OBJ-3, because …"). This is what rescues value from decoration: the principal can disagree with the mapping rather than with a number. A project cites zero or more objectives; citing nothing is a visible signal, not an error. action 'remove' drops a citation that no longer holds.`,
      inputSchema: strict({
        project_id: z.string(),
        objective_id: z.string(),
        claim: z.string().optional().describe("Required when adding: how this project advances the objective, one line"),
        action: z.enum(['add', 'remove']).optional().describe("default 'add'"),
        actor: actorSchema,
      }),
    },
    async ({ actor, ...input }) => {
      try {
        return ok({ citations: store.cite(resolveActor(actor as Actor | undefined), { ...input, project_id: local(input.project_id), objective_id: local(input.objective_id) }) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'roadmap_link_projects',
    {
      description:
        `Add or remove a typed link between projects. 'blocks' (from_id cannot ship until to_id has shipped — blocked-ness is computed from these, never remembered) or 'relates' (soft association, including a revived idea pointing at its abandoned ancestor). Use 'blocks' sparingly, for true prerequisites.`,
      inputSchema: strict({
        from_id: z.string(),
        to_id: z.string(),
        type: z.enum(DEP_TYPES),
        action: z.enum(['add', 'remove']).optional().describe("default 'add'"),
        actor: actorSchema,
      }),
    },
    async ({ from_id, to_id, type, action, actor }) => {
      try {
        const from = local(from_id);
        const to = local(to_id);
        store.link(resolveActor(actor as Actor | undefined), from, to, type, action ?? 'add');
        return ok({ linked: action !== 'remove', from_id: from, to_id: to, type });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'roadmap_set_ship_next',
    {
      description:
        `Record the principal's explicit go-ahead for a shaped Proposed project. With lane, it becomes Ready in go-ahead order. Runtime wakes the configured lead to compose build tickets when that lane has room. Do not compose a queued project before the wake. Without lane, the existing Planned flow remains manual. Never record a go on your own judgment. Supply the deciding principal and their reason.`,
      inputSchema: strict({
        project_id: z.string(),
        decided_by: z.string().describe('The principal who made the call'),
        reason: z.string().describe("The principal's one-line why, so the fleet reads a decision, not a flag"),
        lane: z.string().optional().describe('Runtime lane. Omit for the existing manual Planned flow.'),
        actor: actorSchema,
      }),
    },
    async ({ actor, ...input }) => {
      try {
        const { project, ship_next_count } = store.setShipNext(resolveActor(actor as Actor | undefined), { ...input, project_id: local(input.project_id) });
        // Crowding is the only thing worth saying back: until H-1126 this also
        // told the caller to update Helmo's standing notice, which no longer exists.
        const active = store.activeCount();
        const crowded = active >= 3
          ? `the work phase now holds ${active} Active projects — a growing work phase is a problem. Tell the principal, and look for the ones close enough to move to Monitoring.`
          : null;
        return ok({ project: compact(project), ship_next_count, ...(crowded ? { note: crowded } : {}) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'roadmap_record_actual',
    {
      description:
        `Record the project usage estimate — the rollup of recorded cost_usd across its Helmo tickets (query them by the ticket 'project' tag). Historical cost_usd can have mixed or unknown basis, and desk or otherwise unmetered work is excluded; this is not an invoice. Absolute total, not a delta; the sweep recomputes and re-records it. Never self-report a guess.`,
      inputSchema: strict({
        project_id: z.string(),
        actual_usd: z.number().min(0),
        note: z.string().describe('Where the rollup came from: which Helmo project tag, how many tickets'),
        actor: actorSchema,
      }),
    },
    async ({ actor, ...input }) => {
      try {
        return ok(compact(store.recordActual(resolveActor(actor as Actor | undefined), { ...input, project_id: local(input.project_id) })));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'roadmap_set_charter_item',
    {
      description:
        `Upsert one item of the charter projection. The charter is the one thing the principal writes and agents only read — it lives in the principal's own document, and this records a PROJECTION of it: derive items from that source at the principal's direction, never author them. 'source' points back to the authoritative document and derived_at marks when, so drift is visible; when the source changes, re-derive.\n\n` +
        `shape 'objective': statement, horizon near|long|standing, rank (1 = top — the principal ranks a dozen objectives once; project rank inherits from this). shape 'bet': statement, stake, falsifier — bets justify projects that advance no objective but cheaply test a written-down belief. Pass id (OBJ-n / BET-n) to update an existing item; omit it to mint one. Gates and stances are recognized shapes for v2 — do not force them into objectives.`,
      inputSchema: strict({
        shape: z.enum(['objective', 'bet']),
        id: charterIdSchema.optional().describe('Update an existing item; omit to create'),
        statement: z.string().describe('Short and quotable — citations point at this'),
        source: z.string().describe('Pointer to the authoritative document this was derived from'),
        horizon: z.enum(HORIZONS).optional().describe('objectives'),
        rank: z.number().int().min(1).optional().describe("objectives: the principal's ordering, 1 = top"),
        stake: z.string().optional().describe('bets: what rides on this being true'),
        falsifier: z.string().optional().describe('bets: what would show it false'),
        actor: actorSchema,
      }),
    },
    async ({ actor, ...input }) => {
      try {
        return ok(store.setCharterItem(resolveActor(actor as Actor | undefined), { ...input, ...(input.id ? { id: local(input.id) } : {}) }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}
