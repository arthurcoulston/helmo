import { BRIEF_SHA256, REVIEW_ACTION_MAX, REVIEW_REF_MAX } from './review-context.js';
import type { CapacityHold } from './types.js';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { IncidentPatch } from './incidents.js';
import type { RecordedValue } from './issues.js';
import { BODY_PAGE_BYTES, EVENT_PAGE, RESPONSE_BYTES } from './presentation.js';
import { localRecordRef, qualifiedRecordRef } from './reference.js';
import { functionDefinition, functionId, functionReading } from './functions.js';
import { UNATTENDED_WITHHELD } from './loop-capabilities.js';
import { revLoopIteration, Store } from './store.js';
import { SURVEY_LIMIT_DEFAULT, SURVEY_LIMIT_MAX, SURVEY_LINE_TEXT_MAX, SURVEY_MODES } from './survey.js';
import { Actor, ACTOR_KINDS, BLAST_RADII, BRIEF_BYTES, BRIEF_FIELD_MAX, BRIEF_ITEM_MAX, COMPLETION_CATEGORIES, COMPLETION_SUMMARY_MAX, CONFIDENCES, DEP_TYPES, EVIDENCE_ROLES, HelmoError, STATUSES, Ticket, WHY_NOT_ACT_GUIDANCE, writingActor } from './types.js';
import { HELMO_VERSION } from '@helmo/core';
import { NOTICE_PAGE_MAX, NOTICE_TEXT_MAX } from './notices.js';
import { FRICTION_EVIDENCE_MAX, FRICTION_KINDS, FRICTION_OBSERVATION_BYTES, FRICTION_PAGE_MAX, FRICTION_SUMMARY_MAX } from './friction.js';

// Single source of truth for the MCP tool surface (H-116). Both entry points —
// server.ts (stdio, local agents) and remote.ts (Streamable HTTP, remote
// agents via a remote MCP gateway) — register the identical tools from here.
// Tool descriptions are guidance-as-deployed; edit them here and only here.

// A ceiling on how much structure one tools/call may hand the schemas, which is
// how GHSA-46jr-4wx8-v453 is closed: a body inside any size limit can still
// carry enough array elements and object members to exhaust memory during
// validation, and the SDK only counts them when asked (H-3517). The figure is
// measured, not guessed: over the 28,909 events of the busiest store it was
// taken on, the largest write counted 2,014 elements — a long body with a
// multi-item `evidence` array beside it — so this leaves roughly five times the
// headroom of anything real while refusing the shapes the advisory describes.
export const MAX_TOOL_INPUT_ELEMENTS = 10_000;

const actorSchema = z
  .object({
    name: z.string(),
    kind: z.enum(ACTOR_KINDS),
    model: z.string().optional(),
    version: z.string().optional(),
    session: z.string().optional(),
    generation: z.string().optional(),
  })
  .optional()
  .describe('Who is writing. Omit only when HELMO_ACTOR in the server environment already names you exactly (loops get accurate per-agent env). Interactive sessions: the env identity is a static placeholder that cannot know your name or model — pass your true identity on every write: {name: your seat name, kind: "agent", model: your exact model ID, version: your harness version, e.g. "claude-code-" + output of `claude --version`}. Writes without a truthful complete identity are rejected.');

// Every tool's arguments go through one strict object, and helmo-cli enforces
// the same rule over its flags (R-39 Q9). Handed a raw shape the MCP SDK wraps
// it in a plain object, which STRIPS an undeclared key instead of refusing it:
// a misspelled `projekt`, or a `capacity_hold` that only exists on update, used
// to return success with the field simply unset — the expensive failure, where
// it worked and it was wrong and nothing complained (H-1186 is the same class
// one layer down). A strict object refuses during argument validation, before
// the handler runs, so a refused call leaves the record untouched.
function strict<S extends z.ZodRawShape>(shape: S) {
  return z.object(shape).strict();
}

// Every result and every refusal says which installation answered (H-2502).
// It rides on the ENVELOPE, beside `result`, not inside it: the ids and seat
// names an agent carries away are in `result`, and the one line that says
// whose they are must not be mistakable for a field of the record itself. The
// label alone, not the CLI's full installation block — this surface is read
// into an agent's context on every call, and which build is running is a
// diagnostic question the CLI and the status lines already answer (H-2490).
function envelope(installation: string | undefined, data: unknown, warnings: string[] = []): { content: { type: 'text'; text: string }[] } {
  const body: Record<string, unknown> = { result: data };
  if (warnings.length) body['warnings'] = warnings;
  if (installation) body['installation'] = installation;
  return { content: [{ type: 'text', text: JSON.stringify(body, null, 1) }] };
}

function refusal(installation: string | undefined, e: unknown): { content: { type: 'text'; text: string }[]; isError: true } {
  const msg = e instanceof HelmoError ? e.message : `Unexpected error: ${String(e)}`;
  return { content: [{ type: 'text', text: JSON.stringify({ error: msg, ...(installation ? { installation } : {}) }) }], isError: true };
}

// `blockedBy` is passed in rather than read off the ticket because the store
// answers it for a whole page in one query (H-621): a dependency-blocked row
// used to be the one "you cannot start this" condition a list caller could not
// see, so the assignee read every loop makes first looked identical for work it
// could take and work it could only re-read. The ids, not a boolean — the row
// has to say WHAT to go fix.
function compact(t: Ticket, blockedBy: string[] = []) {
  return {
    id: t.id, title: t.title, status: t.status, priority: t.priority, workstream: t.workstream,
    type: t.type, assignee: t.assignee, blast_radius: t.blast_radius, updated_at: t.updated_at,
    ...(t.project ? { project: t.project } : {}),
    ...(t.schedule ? { schedule: t.schedule } : {}),
    ...(t.not_before ? { not_before: t.not_before } : {}),
    ...(t.lane ? { lane: t.lane } : {}),
    ...(t.workflow_attempt_id ? { workflow_attempt_id: t.workflow_attempt_id } : {}),
    ...(t.needs_human ? { needs_human: t.sitting ?? true } : {}),
    ...(t.release_handoff ? { release_handoff: t.release_handoff } : {}),
    ...(t.obstacle ? { obstacle: t.obstacle } : {}),
    ...(t.capacity_hold ? { capacity_hold: t.capacity_hold } : {}),
    ...(blockedBy.length ? { blocked_by: blockedBy } : {}),
  };
}

export function buildServer(
  store: Store,
  envActor: Actor | null,
  server = new McpServer({ name: 'helmo', version: HELMO_VERSION }, { maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS }),
): McpServer {
  const resolveActor = (override?: Actor): Actor => writingActor(override, envActor);

  // The installation comes off the store rather than a second parameter, so
  // the identity this surface checks references against is the identity of the
  // store it is actually serving — they cannot be wired up disagreeing.
  const install = store.installationTarget();
  // Read once at start: a changed setting reaches descriptions on the next
  // server spawn, and the rule itself is enforced in the store either way.
  const selfTriage = store.selfTriage();
  const ok = (data: unknown, warnings: string[] = []) => envelope(install?.label, data, warnings);
  const fail = (e: unknown) => refusal(install?.label, e);
  /** Resolve an incoming ticket reference to a local id before it reaches the
   *  store: bare ids pass through, a qualifier naming this installation is
   *  dropped, one naming another refuses (H-2502). */
  const local = (ref: string): string => localRecordRef(ref, install);

  server.registerTool('helmo_list_functions', {
    description: 'List the organization’s ongoing functions. A function is a standing record, not a ranked initiative.',
    inputSchema: strict({ initiative: z.string().regex(/^R-[0-9]+$/).optional(), ticket: z.string().optional() }),
  }, async ({ initiative, ticket }) => {
    try { return ok({ functions: store.listFunctions({ initiative, ticket: ticket ? local(ticket) : undefined }) }); } catch (e) { return fail(e); }
  });

  server.registerTool('helmo_get_function', {
    description: 'Read the same function record as the dashboard: definition, linked work, latest status and measures, recent planned work, status history, and last calendar month’s recorded agent cost.',
    inputSchema: strict({ function_id: functionId, status_offset: z.number().int().min(0).max(10000).optional() }),
  }, async ({ function_id, status_offset }) => {
    try { return ok(store.readFunction(function_id, status_offset)); } catch (e) { return fail(e); }
  });

  server.registerTool('helmo_configure_function', {
    description: 'Record a new ongoing function only after the principal and lead have decided together, citing the decision. To update, the owner or a human supplies the complete new definition and omits the creation decision. Links do not change ticket state or scheduling.',
    inputSchema: strict({ actor: actorSchema, definition: functionDefinition, creation_decision: z.string().optional() }),
  }, async ({ actor, definition, creation_decision }) => {
    try { return ok(store.configureFunction(resolveActor(actor as Actor | undefined), definition, creation_decision)); } catch (e) { return fail(e); }
  });

  server.registerTool('helmo_report_function', {
    description: 'Record an observation from a named source with its original time. A manual judgment requires the function owner or a human, and a reason. Reports never run work or trigger outside actions.',
    inputSchema: strict({ actor: actorSchema, function_id: functionId, reading: functionReading }),
  }, async ({ actor, function_id, reading }) => {
    try { return ok(store.reportFunction(resolveActor(actor as Actor | undefined), function_id, reading)); } catch (e) { return fail(e); }
  });

  const meetingStart = server.registerTool(
    'helmo_meeting_start',
    {
      description: 'In an attended meeting, mark exact initiative IDs (R-n), ticket IDs, or a topic slug matching topic:<slug> ticket labels. Only this seat’s unattended loop leaves the marked work alone. Unrelated work continues. The mark expires after at most four hours.',
      inputSchema: strict({
        projects: z.array(z.string()).max(50).optional(),
        tickets: z.array(z.string()).max(50).optional(),
        topic: z.string().optional(),
        seconds: z.number().int().min(1).max(14_400).optional(),
        actor: actorSchema,
      }),
    },
    async ({ actor, tickets, seconds, ...scope }) => {
      try { return ok(store.startMeeting(resolveActor(actor), { ...scope, tickets: tickets?.map(local) }, seconds)); }
      catch (e) { return fail(e); }
    },
  );
  const meetingClose = server.registerTool(
    'helmo_meeting_close',
    {
      description: 'Close an attended meeting started by this session. Record what was decided and what the loop should do next. The handoff and release take effect together.',
      inputSchema: strict({ meeting_id: z.string(), handoff: z.string(), actor: actorSchema }),
    },
    async ({ actor, meeting_id, handoff }) => {
      try { return ok(store.closeMeeting(resolveActor(actor), meeting_id, handoff)); }
      catch (e) { return fail(e); }
    },
  );

  server.registerTool(
    'helmo_create_ticket',
    {
      description:
        `Create a ticket in Helmo, the shared work record for all agents and the principal. Create a ticket whenever you start a distinct piece of work that isn't already tracked, and whenever you notice work that should happen but that you are NOT doing now (set status 'open' so another agent can pick it up; link it with dep type 'discovered_from' if you found it while working on something else — this preserves lineage without derailing you).\n\n` +
        `Write 'title' in plain language (one line, no jargon): the principal reads it in a dashboard. Write 'body' so that a different agent with NO other context could pick the ticket up and continue — include goal, constraints, relevant paths/links, and current state. You will not be around to explain; the body is the handoff.\n\n` +
        `Say what accounts for this work: a 'project' tag when it belongs to a named project, an 'obj:OBJ-n' label when it serves a charter objective directly, or — when it is justified some other way — one of exactly three labels: 'acct:direction' (the principal said so, on the record), 'acct:security' (keeping the installation safe), 'acct:estate' (keeping the installation running). The label is what hygiene reads; still say WHY in the body, because the label names the category and only the body names the reason. Work carrying none of these is reported by hygiene as unaccounted, and someone has to reconstruct why it exists.\n\n` +
        `Returns the new ticket ID (e.g. "H-142"). Reference it in commits, files, and messages you produce for this work. For 'workstream', check existing names first (helmo_list_tickets) before inventing a new one. Use depends_on: [A] to say this new ticket waits on A. In deps, type depends_on is the same relationship as legacy blocks. Deps edges always point FROM this new ticket; for a reverse-direction edge (e.g. an existing ticket blocked by this new one) use helmo_link_tickets after creation.\n\n` +
        `Stop discipline: before filing a follow-on ticket, answer "who is waiting on this, and what will they do with it?" If the honest answer is "nobody, nothing yet", record it as residuals in the current ticket's body instead. When real loose ends remain, consolidate them into ONE follow-up ticket rather than fanning out several small ones.${selfTriage ? ' Note: a ticket you file does not enter YOUR OWN ready queue until a human actor, an orchestrator relaying the principal, or another agent touches it — discovery is always welcome, but executing your own discoveries takes a second pair of eyes. The exception is the next step of a chain: file it with a "blocks" dep on the work it waits for, and closing that blocker releases it to you with no touch on it needed — so long as the blocker is work somebody other than you has seen, because one you filed and closed yourself supplies no judgment.' : ' A ticket you file enters your own ready queue at once: this installation runs no self-triage rule, so what you file is yours to work.'}`,
      inputSchema: strict({
        title: z.string(),
        body: z.string(),
        workstream: z.string(),
        type: z.string().describe('build|research|writing|ops|planning, or another short noun if none fit'),
        project: z.string().optional().describe('Optional grouping tag for work that belongs to a named project (e.g. a roadmap project id like "R-4") — how cost and progress roll up. Routine work needs none.'),
        labels: z.array(z.string()).optional(),
        priority: z.number().int().min(0).max(3).optional().describe('0 critical, 1 high, 2 normal (default), 3 low'),
        status: z.enum(['open', 'in_progress']).optional().describe("'open' (default) or 'in_progress' if you are starting it now. Starting your own ticket in the same call is legitimate" + (selfTriage ? "; once it sits as open backlog, the triage rule holds it from you until a human actor, an orchestrator relaying the principal, or another agent touches it" : '')),
        assignee: z.string().optional().describe('Reserve for a named agent without starting it; leave unset for the pool'),
        not_before: z.string().optional().describe(
          "Withhold this ticket from ready queues until a date — 'YYYY-MM-DD' (opens 00:00 UTC that day) or a full ISO instant. Use it when the work genuinely CANNOT start yet: it needs a week of data, a deadline has to pass, a dependency lands on a known day. Without it the only way to say so is shouting in the body, and every agent reading the queue pays a full ticket read to learn it must not act. This is not priority — priority says how much the work matters, not whether it can be started.",
        ),
        needs_human: z.union([z.string(), z.literal(false)]).optional().describe('Mark this as work that needs a sitting with the principal by saying, in ONE LINE, what the sitting needs — what they do and roughly what it costs them ("Two clicks in the Cloudflare dashboard to add an Email Routing rule"). That line is what they read on their dashboard to decide what to pick up, so write it for someone who will not open the ticket. The ticket stays open and is withheld from every agent ready queue. Pass false to clear the marker.'),
        sitting_with: z.string().optional().describe('The exact agent the principal should sit with. Use this with needs_human for discussion, interpretation or guided joint work; never make the principal infer the agent from ticket history.'),
        lane: z.string().optional().describe(`A lane routes a pool seat's work to the worker serving it: the worker configured with that lane claims it on its next poll, with no roster edit or restart. A lane no worker serves holds the ticket visibly and never falls back to the general worker or another lane. Lowercase slug, e.g. 'frontend'. Leave unset for the general pool. A child does not inherit its parent's lane; set it.`),
        depends_on: z.array(z.string()).optional().describe('Prerequisite ticket IDs: this new ticket waits for each one. Same edge as legacy blocks.'),
        deps: z.array(z.object({ to: z.string(), type: z.enum(DEP_TYPES) })).optional(),
        schedule: z.string().optional().describe(
          "Makes this a RECURRING TEMPLATE: 'every <N><m|h|d>' or 5-field cron (UTC). The template itself is standing work — never ready, never claimed. Due instances spawn automatically on queue reads, linked to the template via a parent dep, and a new instance is skipped while a previous one is still open. Pause it without retiring it by setting the template's not_before to the resume date (nothing spawns or is superseded until then, and one catch-up spawns after); an obstacle marks it degraded but it keeps spawning. Retire the template by cancelling it.",
        ),
        workflow_attempt_id: z.string().optional().describe('Bind this ticket immutably to an existing workflow attempt. Starting, claiming, handing off, or resuming it then requires an atomic admission from that attempt\'s exact current requirements.'),
        actor: actorSchema,
      }),
    },
    async ({ actor, ...input }) => {
      try {
        const t = store.createTicket(resolveActor(actor as Actor | undefined), {
          ...input,
          deps: [...(input.deps ?? []).map(d => ({ ...d, to: local(d.to) })), ...(input.depends_on ?? []).map(to => ({ to: local(to), type: 'depends_on' as const }))],
        });
        return ok({ id: t.id, ticket: compact(t) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_get_ticket',
    {
      description:
        `Fetch one ticket by ID. format "state" (default) returns current fields plus any pending question or action (with its 'question_fingerprint') and the principal’s last answer — enough to work. format "history" additionally returns ONE PAGE of the event log (who did what, when, with diffs) — use it when resuming unfamiliar work, investigating, or preparing a meeting.\n\n` +
        `The history page is NEWEST FIRST and bounded, because the log is not: the record this was measured on holds one ticket with 12 MB of events and single events of 477 KB, and served whole they came back as a failed tool call rather than as history (H-3897). Read 'history_reading' and believe it over the length of the page: 'events_total' is the whole log, 'next_cursor' is the cursor for the page of OLDER events after this one (null means you have reached the end), and 'complete' is true only when this response carries the entire log with nothing withheld. Pass 'cursor' to continue; walking next_cursor to null visits every event exactly once.\n\n` +
        `A value too large for the page is replaced in place by {elided: true, path, bytes, sha256, head, read} and listed in 'history_reading.elided' — the event's own keys are untouched, so what changed stays legible and only the changed text is withheld. Nothing is ever silently cut. The 'read' field is the exact command that prints that value in full.\n\n` +
        `WHERE THE AUTHORITY IS. 'state_reading.authority' says it, and read it before you act on anything here. "brief" means the ticket carries a 'brief' — an authored current record of what this work is for, which obligations and decisions are still live, what must hold for it to be done, where it stands and what blocks it — served whole on every read, so what you have is all of it. "body" means nobody has written one, and then the whole body is the authority and this response may hold only part of it. Either way 'state_reading.brief_reconciled' false means the ticket has been written to since the brief was last recorded, so check the body's recent pages before trusting it.\n\n` +
        `THE BODY IS A PAGE. A ticket body is a document that grows — 236 KB on one ticket of this record — so it is served in document order, bounded to ${BODY_PAGE_BYTES} bytes, with byte offsets. 'state_reading.body': 'total_bytes' is the whole document, 'next_cursor' continues it (null means you have the end), 'complete' is true only when this response carries all of it from its first byte, and 'tail_cursor' jumps straight to the last page when what you want is where the work stands rather than how it was commissioned. Pass 'body_cursor' to continue. Nothing is lost by paging: walk next_cursor and you have the whole body, byte for byte.\n\n` +
        `Any OTHER field too large for the budget is replaced in place by {elided: true, path, bytes, sha256, head, read} and listed in 'state_reading.elided' — most often a long evidence or acceptance array. Keys are never touched, so which fields the ticket has stays legible, and 'read' is the exact command that prints the withheld value in full. Nothing is ever silently cut: if you did not get the whole state, 'state_reading.complete' is false.\n\n` +
        `A RECURRING TEMPLATE also carries 'recurrence': its state (active, paused until a date, degraded by an obstacle, retired), next_due, any pending_slot and what holds it, counts of instances served, missed (superseded while unclaimed), cancelled and live, their measured cost, and the recent instances with status and completion summary.\n\n` +
        `A bare id means this installation's record, and every result says on its envelope which installation that is. The 'ref' field is that id qualified with it (H-42@dev.helmo) — quote THAT anywhere the reference may travel, because ids are minted per installation and the qualified form is REFUSED by any other rather than answered with its own unrelated H-42. Every tool here takes either spelling.`,
      inputSchema: strict({
        ticket_id: z.string(),
        format: z.enum(['state', 'history']).optional(),
        cursor: z.number().int().min(0).optional().describe("Where to start in the newest-first log; pass the previous page's 'next_cursor'. Only read with format \"history\"."),
        limit: z.number().int().min(1).optional().describe(`How many events to ask for, capped at ${EVENT_PAGE}. The byte budget may still return fewer; 'history_reading.returned' says how many came.`),
        body_cursor: z.number().int().min(0).optional().describe("Byte offset into the ticket body; pass the previous response's 'state_reading.body.next_cursor' to continue it, or its 'tail_cursor' to jump to the last page."),
        body_limit: z.number().int().min(1).optional().describe(`Bytes of body to ask for, capped at ${BODY_PAGE_BYTES}. A page ends at a line break where one is near, so what comes back can be slightly under.`),
      }),
    },
    async ({ ticket_id, format, cursor, limit, body_cursor, body_limit }) => {
      try {
        const id = local(ticket_id);
        const t = store.getTicket(id);
        const ws = store.getWorkstreamInfo(t.workstream);
        const handoff = envActor?.name ? store.meetingHandoff(envActor.name, t) : undefined;
        const extras = {
          ...(handoff ? { meeting_handoff: handoff } : {}),
          usage_disclosure: store.usageDisclosure(t.id),
          // The reference to quote elsewhere. `id` stays bare, so every caller
          // reading it is unaffected; `ref` is the spelling that survives being
          // carried to another installation, because there it refuses (H-2502).
          ref: qualifiedRecordRef(t.id, install),
          blocked: store.isBlocked(id),
          deps: store.getDeps(id),
          depends_on: store.dependsOn(id),
          advance_read: 'helmo_explain_readiness returns bounded prerequisite chains and actionable ends, in caller context.',
          agent_chain: store.agentChain(id),
          last_answer: store.lastAnswer(id),
          product_acceptance: store.productAcceptance(id),
          // The stream's budget rides along so the claimer weighs the ticket
          // against it before spending anything (H-55). Numbers only: a prose
          // goal here was standing instruction outside caps and review (H-1186).
          ...(ws.budget_usd !== null
            ? { workstream_steering: { budget_usd: ws.budget_usd, spent_usd: ws.spent_usd, remaining_usd: ws.remaining_usd } }
            : {}),
        };
        // The same bounded state every other surface serves: the body as a
        // page, everything else inside one budget (R-58, H-3897). A ticket
        // whose state fits — 95% of the record — reads exactly as it did.
        if (format === 'history') {
          // Both halves through one reader, sharing one budget: two
          // independent budgets put the heaviest tickets of the real record
          // over the ceiling anyway (R-58).
          //
          // And the ceiling is measured on THIS SURFACE'S OWN TEXT, because
          // this is the only surface a host size limit applies to and the only
          // one that knows how it serializes — `envelope` pretty-prints with
          // one space of indentation, which cost 8,881 bytes on the heaviest
          // real response and is invisible to any compact figure the store
          // could compute. Each pass lowers the store's ceiling by the
          // inflation just measured, so the number is read off the artifact
          // rather than reasoned about; two passes have always been enough.
          let ceiling = RESPONSE_BYTES;
          let read = store.getTicketReading(id, extras, { body_cursor, body_limit, cursor, limit }, ceiling);
          let body = () => ({ ...read.state, state_reading: read.reading, events: read.events, history_reading: read.history });
          for (let attempt = 0; attempt < 3; attempt++) {
            const text = Buffer.byteLength(envelope(install?.label, body()).content[0]!.text);
            if (text <= RESPONSE_BYTES) break;
            const next = ceiling - (text - RESPONSE_BYTES);
            if (next >= ceiling) break;
            ceiling = next;
            read = store.getTicketReading(id, extras, { body_cursor, body_limit, cursor, limit }, ceiling);
          }
          return ok(body());
        }
        const state = store.getTicketState(id, extras, { body_cursor, body_limit });
        return ok({ ...state.state, state_reading: state.reading });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_explain_readiness',
    {
      description: 'Read what can move a ticket forward, without changing it. Returns direct prerequisites and a bounded graph with shared prerequisites once, actionable ends, recorded obstacles and resume conditions, underway owners, cycles and missing information. queue_ready uses the ordinary ready query with this server’s real actor and delivery scope. Pass the worker’s workstream/lane/project/allowlist/exclusions to match its exact route; omitted routing is not inferred. This is queue candidate readiness; explicit direct claims keep legacy date/sitting/dependency exceptions, while obstacles/holds still prevent claiming. Workflow admission and live worker capacity are separate. complete false means follow next_reads or prerequisite_pages with its prerequisite_cursor. Normal queue reads stay compact.',
      inputSchema: strict({
        ticket_id: z.string(),
        limit: z.number().int().min(1).max(40).optional(),
        prerequisite_cursor: z.number().int().min(0).optional().describe('Root prerequisite page offset, from a prerequisite_pages entry. Earlier edges remain part of readiness even when not shown on this page.'),
        workstream: z.string().optional(),
        lane: z.string().nullable().optional(),
        project: z.string().optional(),
        ids: z.array(z.string()).max(100).optional(),
        exclude_ids: z.array(z.string()).max(100).optional(),
      }),
    },
    async ({ ticket_id, limit, prerequisite_cursor, ids, exclude_ids, ...scope }) => {
      try {
        return ok(store.explainReadiness(local(ticket_id), envActor, { ...scope, ids: ids?.map(local), exclude_ids: exclude_ids?.map(local) }, limit, prerequisite_cursor));
      } catch (e) { return fail(e); }
    },
  );

  server.registerTool(
    'helmo_list_tickets',
    {
      description:
        `Query tickets. Key filters: ready: true (open tickets with no open blockers that are unassigned or reserved for you — use this to find work you can start), status, workstream, project, assignee, type, priority_max. Returns compact rows sorted live work first (done and cancelled last), then priority, then age; paginated (limit default 20, cursor = offset). A project-filtered response also carries 'project_actual', the exact ticket count and stored cost total across the whole project, independent of pagination.\n\n` +
        `Start every loop iteration with {assignee: <your name>} — this returns both work you're mid-way through (in_progress) and work handed to you that you haven't started (open + reserved). Then {ready: true} for new work. Answered questions come back as unassigned open tickets — the ready queue surfaces them; you don't need to have been the agent who asked.\n\n` +
        `Triage duty: if you pass over a ready ticket BECAUSE it needs something only the principal can supply (a missing input, an unrecorded location, a decision), do not route around it silently — file its question with helmo_return_to_human first (no claim needed), then take other work. Helmo cannot see that kind of blockage; only you can. A known-blocked ticket left quietly in the ready queue stalls until someone else rediscovers what you already knew.\n\n` +
        `The response's 'workstreams' carry each stream's seat and budget where set: 'budget_usd'/'spent_usd'/'remaining_usd' disclose the stream's budget. budget_usd 0 is the explicit no-cap sentinel: remaining_usd is null and runnable work must remain runnable. A positive budget is a finite plan — front-load the highest-value work so stopping at any point is safe. What done means for a stream is never a field here: it is the seat's profile or the project body. ${selfTriage ? "Ready-queue triage rule: tickets you filed yourself are withheld from your own ready queue until a human actor, an orchestrator relaying the principal, or another agent touches them; they appear under 'awaiting_triage' (and stay available to any other seat — unless a seated workstream reserved the filing back to you, in which case helmo_hygiene's 'awaiting_second_eyes' is what another seat sees it through). " : ''}Date-gated work appears under 'gated'. Work needing the principal present appears under 'with_human'. Deliberate spending holds appear under 'capacity_held': they stay visible but never enter the executable queue until a separate update releases the hold. A row carrying 'blocked_by' cannot be started until those ticket ids close: the ready queue withholds it, your assignee read still shows it because it is routed to you, and re-reading it each iteration buys nothing — go at a blocker, or take other work.`,
      inputSchema: strict({
        ready: z.boolean().optional(),
        status: z.enum(STATUSES).optional(),
        workstream: z.string().optional(),
        project: z.string().optional().describe('Filter to tickets carrying this project tag'),
        lane: z.string().optional().describe('Filter to tickets carrying this lane'),
        assignee: z.string().optional(),
        type: z.string().optional(),
        priority_max: z.number().int().optional(),
        limit: z.number().int().optional(),
        cursor: z.number().int().optional(),
        actor: actorSchema,
      }),
    },
    async ({ actor, ...filter }) => {
      try {
        const reader = resolveActor(actor as Actor | undefined);
        const caller = reader?.name;
        // A supervised reader's ready queue is what it may start (H-2070).
        const projects = filter.ready ? store.deliveryProjectsFor(reader) : undefined;
        const tickets = store.listTickets({ ...filter, caller, projects, meeting_seat: revLoopIteration(reader) ? caller : undefined });
        const blockers = store.blockersFor(tickets.map((t) => t.id));
        const workstreams = store.listWorkstreamInfo().map((w) => ({
          name: w.name,
          ...(w.seat ? { seat: w.seat } : {}),
          ...(w.budget_usd !== null ? { budget_usd: w.budget_usd, spent_usd: w.spent_usd, remaining_usd: w.remaining_usd } : {}),
        }));
        const awaitingTriage = filter.ready && caller ? store.selfFiledPending(caller) : [];
        // Withheld, not hidden (H-732): the gate says come back on this date,
        // which is the whole saving — one line instead of a ticket read.
        const gated = filter.ready && caller ? store.gatedPending(caller) : [];
        const capacityHeld = filter.ready && caller ? store.capacityHeldPending(caller) : [];
        const withHuman = filter.ready && caller ? store.withHumanPending(caller) : [];
        return ok({
          tickets: tickets.map((t) => compact(t, blockers.get(t.id))),
          count: tickets.length,
          ...(filter.project ? { project_actual: store.getProjectActual(filter.project) } : {}),
          workstreams,
          ...(awaitingTriage.length ? { awaiting_triage: awaitingTriage } : {}),
          ...(gated.length ? { gated } : {}),
          ...(capacityHeld.length ? { capacity_held: capacityHeld } : {}),
          ...(withHuman.length ? { with_human: withHuman } : {}),
          // Why an emptier queue is empty: only Ship Next projects run (H-2070).
          ...(projects ? { delivery_scope: { ship_next: projects, note: 'Your ready queue holds only tickets in a Ship Next project; everything else stays queued until its project is in Ship Next.' } } : {}),
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_recent_work',
    {
      description:
        `Survey recent work cheaply, then open only what warrants it. mode "completed" (default) returns the latest done tickets by close time; mode "changed" returns tickets of any status by last change, each with its status. Selection is by time first — newest first, ties by ticket number — and then grouped by roadmap project (with its title and status where the roadmap is readable), unattached work in its own 'unattached' group. Each ticket is ONE short line: its id, its status in mode "changed", then its recorded completion outcome — or "title: <title>" where none was recorded — shortened with "…" past ${SURVEY_LINE_TEXT_MAX} characters. Order, window and counts are stated once per page. No bodies, evidence or history: use helmo_get_ticket for those.\n\n` +
        `Bounded: limit default ${SURVEY_LIMIT_DEFAULT}, max ${SURVEY_LIMIT_MAX}. 'since' (an ISO instant) narrows the window; 'matched' counts the whole window, 'omitted_older' what lies beyond this page, and 'next_cursor' continues it (null when nothing is left). cancelled tickets are not completions; they appear only in "changed".`,
      inputSchema: strict({
        mode: z.enum(SURVEY_MODES).optional(),
        since: z.string().optional().describe('Only work closed (completed) or changed (changed) after this ISO instant'),
        limit: z.number().int().min(1).max(SURVEY_LIMIT_MAX).optional(),
        cursor: z.string().optional().describe("A previous response's next_cursor, unchanged"),
        workstream: z.string().optional(),
        actor: actorSchema,
      }),
    },
    async ({ actor: _actor, ...query }) => {
      try {
        return ok(store.surveyRecentWork(query));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_update_ticket',
    {
      description:
        `Record progress on a ticket: status changes, notes, evidence, confidence, blast radius, token spend. Call it when reality changes, not on a timer. Every call requires a 'note': one or two lines, plain language, saying what actually happened — notes are the story the principal reads. For a body addition use body_append; for an in-place change use body_patch with a unique literal old anchor. A missing or repeated anchor refuses without writing. Whole-field body remains for callers deliberately replacing the complete document; pass only one body mode. On done or cancelled tickets only note, evidence and completion_account appends are accepted; every state-changing field still refuses.\n\n` +
        `Claiming: set status "in_progress". Attended agents carrying out work directed by the principal use this same path with their true identity; no worker session stamp or extra permission marker is required. Record the direction in the note and continue covered work without asking again. Only 'open' tickets can be claimed. If another agent holds the ticket you'll get an error naming the holder — pick different work rather than duplicating theirs; if their claim is stale (>24h), retry with takeover: true and say so in your note.${selfTriage ? ` A ticket you filed yourself that nobody else has touched cannot be claimed by you at all — the triage rule that withholds it from your ready queue also rejects the direct claim, and takeover does not bypass it. A decision from the principal relayed by an orchestrator counts as that touch even when the relayer shares your agent name. The boundary is deliberate: creating a ticket with status 'in_progress' ("I am doing this now") is legitimate; the triage rule guards backlog you filed and later drew back, not work you start in the same breath.` : ' A ticket you filed yourself is claimable like any other: this installation runs no self-triage rule.'}\n\n` +
        `Finishing: set status "done" WITH evidence — the commit, file path, URL, or draft that proves the work exists. Done without evidence is a claim, not a record; it is accepted but flagged to the principal. Write refs so a stranger can follow them months from now: commits as repo@sha (example-repo@24e8003 — a bare sha does not say WHICH repo), one commit per item; files as an absolute path or repo:relative/path, never bare-relative; URLs as they are. Prose goes in the item's own 'note' — a clause on what the ref demonstrates — never inside 'ref'. Say what each item is FOR with 'role': 'result' (this is the thing the work produced — a commit and a file are as eligible as a URL), 'supporting' (helps someone reproduce or understand the result), 'review' (an assessment OF the result). Role is independent of kind, and an item left without one is shown as a purpose nobody recorded rather than as no result. Also set confidence ('routine' = ship it, 'spot_check' = worth a glance, 'needs_review' = the principal should look) and, if not routine, an uncertainty_note saying specifically WHERE the doubt is — where you are uncertain is more useful than how uncertain you are.\n\n` +
        `Closing also REQUIRES a completion_account: {category, summary} saying what the work produced. This is the line the principal reads in their past-24-hours results beside nine others, so write the OUTCOME, not the activity — "the booking page now takes a deposit", not "worked on payments". Pick the category by what the work DID, and answer its question: feature (what can someone now do?), improvement (what became easier, faster or clearer?), bug_fix (what was wrong, and what now works?), maintenance (what risk or upkeep obligation was addressed?), research (what was learned, and what decision does it support?), planning_design (what is specified or decided, and what remains open?), documentation_content (what was produced, for whom, and where is it?), operations (what changed in the running system, and how was it verified?), review (what was checked, what was found, and what verdict follows?), incident (what happened, what was affected, and what is the resolution state?). Cancelling needs no account. If you later find a truer sentence for work already closed, send completion_account again — the correction is accepted on a terminal ticket and the history keeps both readings.\n\n` +
        `Keep blast_radius current the moment your work touches more of the world: 'draft' (created artifacts, shared nothing), 'records' (modified records/systems, reversible), 'sent' (reached specific people), 'published' (reached the world). It never goes back down. Report tokens and/or cost_usd only for numbers you actually measured — a usage readout you saw. Never estimate your own session's spend, and if you run as a supervised loop, do not self-report at all: the harness meters the session and writes real spend after it ends, so a guessed figure double-counts against the budget the principal steers by.\n\n` +
        `Putting work down unfinished: set status "open". That releases your claim but keeps the ticket reserved for the seat it was routed to, so your next session finds it in its own ready queue — you do not have to be the same session to be the same worker. If you are genuinely done with it and anyone should be able to take it, say so: handoff_to "" clears the named receiver. In a seated workstream Helmo routes it to that stream's seat; in an unseated workstream it returns to the shared pool.\n\n` +
        `Handing off to another agent: set handoff_to with a note saying what you did and what the receiver should do. This releases your claim and reserves the ticket for them; they'll find it via their own list call. Helmo records the pass; making the receiving agent run is your harness's job. Use handoff for round trips (builder→reviewer→builder) on one piece of work; if the delegated work is its own deliverable, create a linked ticket instead.\n\n` +
        `Stopping well: when the marginal value of continuing drops — ask "what did the last stretch of work actually buy, and who is waiting for more?" — close the ticket with the residual loose ends documented in the body rather than pushing on. Closing at diminishing returns is a success state, not a failure. If the workstream discloses a budget, treat it as the plan: front-load the highest-value work, and when it is spent, close out honestly instead of continuing quietly.\n\n` +
        `Notes from others: while you hold the claim, the response carries 'notes_since_claim' whenever anyone else has noted the ticket since you claimed it — often a scope correction. Read it before you close, and act on it.\n\n` +
        `Do NOT use this to ask the principal anything — use helmo_return_to_human, which exists for that.`,
      inputSchema: strict({
        ticket_id: z.string(),
        note: z.string(),
        status: z.enum(['open', 'in_progress', 'done', 'cancelled']).optional(),
        takeover: z.boolean().optional(),
        handoff_to: z.string().optional(),
        evidence: z.array(z.object({ kind: z.enum(['commit', 'file', 'url', 'draft', 'other']), ref: z.string(), note: z.string().optional(), role: z.enum(EVIDENCE_ROLES).optional() })).optional(),
        confidence: z.enum(CONFIDENCES).optional(),
        uncertainty_note: z.string().optional(),
        blast_radius: z.enum(BLAST_RADII).optional(),
        tokens: z.number().int().optional(),
        cost_usd: z.number().optional(),
        title: z.string().optional(),
        body: z.string().optional().describe("Keep it current as understanding evolves — it's the handoff document for whoever works this next"),
        body_append: z.string().optional().describe('Append exact text to the current body without replacing what is already there'),
        body_patch: z.object({
          old: z.string().describe('Unique literal text observed in the current body; missing or repeated text refuses the write'),
          new: z.string().describe('Replacement text; may be empty to remove the anchored text'),
        }).strict().optional(),
        priority: z.number().int().min(0).max(3).optional(),
        labels: z.array(z.string()).optional(),
        workstream: z.string().optional(),
        project: z.string().optional().describe("Set or change the project tag; '' clears it"),
        not_before: z.string().optional().describe("Set or move the date gate that withholds this ticket from ready queues — 'YYYY-MM-DD' or a full ISO instant; '' opens it now"),
        lane: z.string().optional().describe(`A lane routes a pool seat's work to the worker serving it: the worker configured with that lane claims it on its next poll, with no roster edit or restart. A lane no worker serves holds the ticket visibly and never falls back to the general worker or another lane. Lowercase slug, e.g. 'frontend'. '' returns it to the general pool. A ticket held by a running execution cannot change lane until its holder releases it; the release (status 'open' or handoff_to) may set the new lane in the same call. A handoff keeps the lane unless you pass one.`),
        needs_human: z.union([z.string(), z.literal(false)]).optional().describe('Mark this as work that needs a sitting with the principal by saying, in ONE LINE, what the sitting needs — what they do and roughly what it costs them ("Two clicks in the Cloudflare dashboard to add an Email Routing rule"). That line is what they read on their dashboard to decide what to pick up, so write it for someone who will not open the ticket. The ticket stays open and is withheld from every agent ready queue. Pass false to clear the marker.'),
        sitting_with: z.string().optional().describe('The exact agent the principal should sit with. Use this with needs_human for discussion, interpretation or guided joint work; never make the principal infer the agent from ticket history.'),
        completion_account: z.object({
          category: z.enum(COMPLETION_CATEGORIES).describe("The kind of work this was. The ticket's own 'type' is a routing noun and is never read as one of these — 'build' is not guessed to mean feature, improvement or bug_fix."),
          summary: z.string().describe(`The OUTCOME in one paragraph, up to ${COMPLETION_SUMMARY_MAX} characters — not the activity that produced it.`),
        }).strict().optional().describe("What this work produced, in your own words. Required to close ordinary work, and accepted afterwards as a correction."),
        brief: z.object({
          objective: z.string().describe(`What this work is FOR, in one paragraph up to ${BRIEF_FIELD_MAX} characters.`),
          obligations: z.array(z.string()).optional().describe(`Standing obligations and recorded decisions STILL IN FORCE — one to a line, up to ${BRIEF_ITEM_MAX} characters each. Leave out anything discharged: the body keeps that.`),
          acceptance: z.array(z.string()).optional().describe('What must hold for this work to be done — one condition to a line.'),
          state: z.string().describe(`Where the work stands NOW, in one paragraph up to ${BRIEF_FIELD_MAX} characters.`),
          blockers: z.array(z.string()).optional().describe("What stands in the way and whose it is to move — one to a line."),
        }).strict().nullable().optional().describe(`The authoritative current record of this work, and the one field a reader can trust whole: it is capped at ${BRIEF_BYTES} bytes so it is served complete on every read, while a long body is served as a page. Write or rewrite it whenever what is LIVE changes — an obligation discharged, a decision made, a blocker cleared — because a brief that no longer matches the work is worse than none ('state_reading.brief_reconciled' goes false the moment the ticket is written to without it). It REPLACES rather than appends: say what is true now, and leave the account of how it got here in the body, which keeps everything. Never a summary of the body: state the obligations you have actually checked are still in force. Pass null to remove it.`),
        obstacle: z.object({
          reason: z.string().min(1).max(2000),
          resume_when: z.string().min(1).max(2000),
          owner: z.string().min(1).max(200).optional().describe('Who can clear it, if different from the assignee. Omit to use the assignee; an unassigned ticket has an unknown owner.'),
        }).strict().nullable().optional().describe('Record a real obstacle where it occurs, once. Pass null only when it is resolved, explaining what changed in note. Independent of historical holds, dates, requests to the principal and dependencies; clearing one does not clear the others.'),
        capacity_hold: z.unknown().optional().describe('Ticket Hold is retired: non-null values are refused, including legacy clients. Pass null only to clear an existing hold under its recorded disposition; historical reasons are preserved. Use depends_on for prerequisites, obstacle for a concrete impediment, or not_before for a date.'),
        actor: actorSchema,
      }),
    },
    async ({ actor, ...input }) => {
      try {
        const { ticket, warnings, notes_since_claim } = store.updateTicket(resolveActor(actor as Actor | undefined), { ...input, capacity_hold: input.capacity_hold as CapacityHold | null | undefined, ticket_id: local(input.ticket_id) });
        return ok(notes_since_claim ? { ...compact(ticket), notes_since_claim } : compact(ticket), warnings);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_hygiene',
    {
      description:
        `Run Helmo's deterministic record checks. Returns current findings only; it changes nothing and makes no judgment about them. Use this for cultivation sweeps instead of reading the store directly. Most live-ticket findings clear by acting on the ticket. A finding on a terminal ticket that has been examined and needs no further work — and a spend_anomaly you have accounted for on live work — is recorded with helmo_dispose_hygiene_finding, which is what stops the next sweep re-reporting it. Writing the same conclusion as a fresh note each sweep does not: the note is not read by this check, and the reading itself is metered onto the ticket. Two findings name no ticket and cannot be disposed at all: 'self_triage_off' and 'leader_named' report installation settings that lift the second-eyes check, and each clears only by restoring the rule or clearing the leader.`,
      inputSchema: strict({}),
    },
    async () => {
      try {
        return ok({ findings: store.hygiene() });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_record_incident',
    {
      description:
        `Record one lifecycle event on an incident — a consequential failure or disruption with one accountable response record. The incident is a Work ticket with type 'incident'; this tool carries everything the principal needs to read about it, which generic ticket status cannot say.

Every field you leave out is left as it stands. A new incident opens at 'investigating' with every unnamed field an explicit Unknown, which is the honest reading: at identification only the stage is established. Fill fields in as you learn them rather than guessing — Unknown renders as Unknown, and nothing here is inferred from prose.

The stages run investigating → mitigated → resolved and no further transition is allowed. 'mitigated' needs a containment account: the operation is contained, which is NOT a claim that it is fixed. 'resolved' needs a recorded cause (its confidence may itself be 'unknown'), a known fix, at least one recovery-evidence item, and an owner on every remaining-work item. Recurrence evidence is separate and never substitutes for recovery proof. A restart alone does not resolve anything, and closing the ticket 'done' is not a resolution.

A human-reported incident stays visibly unacknowledged until you record 'acknowledge' against it.

Recording IS notifying the principal: identification, every material change and verified resolution appear on their dashboard, derived from this record, and the result tells you which notice this call raised. So do not mark an incident 'needs_human' to get their attention — that withholds the ticket from every agent ready queue, which is the opposite of what a live incident needs. Ask for a response only when you need one, through helmo_return_to_human or helmo_request_action.`,
      inputSchema: strict({
        ticket_id: z.string().describe("The Work ticket for this incident; its type must be 'incident'"),
        stage: z.enum(['investigating', 'mitigated', 'resolved']).optional(),
        owner: z.string().optional().describe('Who is accountable for the response'),
        detection: z.object({ by: z.enum(['agent', 'automated_check', 'human']), happened_at: z.string().optional() }).optional(),
        affected: z.string().optional().describe('What was affected, in the principal\'s terms'),
        happening_now: z.boolean().optional(),
        cause: z.object({ account: z.string(), confidence: z.enum(['known', 'suspected', 'unknown']) }).optional(),
        containment: z.string().optional().describe('What stopped it continuing — required before mitigated'),
        fix: z.string().optional().describe('What makes it not happen again — required before resolved'),
        recovery_evidence: z.array(z.object({ ref: z.string(), note: z.string().optional() })).optional().describe('What proves recovery; required before resolved'),
        recurrence_evidence: z.array(z.object({ ref: z.string(), note: z.string().optional() })).optional().describe('What would catch it coming back; never a substitute for recovery proof'),
        acknowledge: z.boolean().optional().describe('Record that a human-reported incident has been acknowledged'),
        remaining_work: z.array(z.object({ account: z.string(), owner: z.string() })).optional().describe('What is still outstanding; every item needs an owner before resolved'),
        actor: actorSchema,
      }),
    },
    async ({ actor, ticket_id, ...input }) => {
      try {
        const at = new Date().toISOString();
        const known = <T>(value: T): RecordedValue<T> => ({ state: 'known', value, source_ref: 'helmo_record_incident', recorded_at: at });
        const patch: IncidentPatch = {
          ...(input.stage === undefined ? {} : { stage: known(input.stage) }),
          ...(input.owner === undefined ? {} : { owner: known<string | null>(input.owner) }),
          ...(input.detection === undefined ? {} : { detection: known({ by: input.detection.by, happened_at: input.detection.happened_at ?? at }) }),
          ...(input.affected === undefined ? {} : { affected: known(input.affected) }),
          ...(input.happening_now === undefined ? {} : { happening_now: known(input.happening_now) }),
          ...(input.cause === undefined ? {} : { cause: known(input.cause) }),
          ...(input.containment === undefined ? {} : { containment: known(input.containment) }),
          ...(input.fix === undefined ? {} : { fix: known(input.fix) }),
          ...(input.recovery_evidence === undefined ? {} : { recovery_evidence: input.recovery_evidence.map(known) }),
          ...(input.recurrence_evidence === undefined ? {} : { recurrence_evidence: input.recurrence_evidence.map(known) }),
          ...(input.acknowledge ? { human_report_acknowledgement: known({ acknowledged_at: at }) } : {}),
          ...(input.remaining_work === undefined ? {} : { remaining_work: input.remaining_work.map(known) }),
        };
        const id = local(ticket_id);
        const incident = store.recordIncidentEvent(resolveActor(actor as Actor | undefined), id, patch, at);
        // What the principal was told, handed back to the writer: a notice this
        // call could not see would be a notification nobody could verify had
        // been raised.
        const notice = store.incidentNotices(at).rows.find((row) => row.ticket_id === id && row.at === at) ?? null;
        return ok({ incident, notified: notice });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_record_test_result',
    {
      description:
        `Record one explicitly invoked validation run for History. Name the suite whose tests were actually run, the failed and total counts, and a durable evidence reference. This records only what the caller supplies; it does not imply coverage of unrecorded suites or installations, and failed 0 is measured only for this named run.`,
      inputSchema: strict({
        suite: z.string(),
        failed: z.number().int().min(0),
        total: z.number().int().min(0),
        ref: z.string().describe('Durable run, transcript, file or URL that supports these counts'),
        actor: actorSchema,
      }),
    },
    async ({ actor, ...input }) => {
      try {
        return ok({ result: store.recordTestResult(resolveActor(actor as Actor | undefined), input) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_dispose_hygiene_finding',
    {
      description:
        `Record that one hygiene finding was examined and dealt with, so later sweeps stop reporting it. This is judgment, not deletion: give the exact check and ticket returned by helmo_hygiene, plus a reason another agent can audit.

On a DONE or CANCELLED ticket the judgment stands for good, and is append-once.

On LIVE work the one disposable finding is 'spend_anomaly'. Every other check reports a state that masking could hide indefinitely, so those still clear only by acting on the ticket. Spend is different: it is a number that only grows, and "this cost is accounted for" stays true until the number moves. So a live acknowledgement is recorded at the figure it answered for and the finding returns on its own once the ticket has cost half as much again — acknowledge it afresh then. Use this the FIRST time you find a spend anomaly accounted for; do not write the same conclusion as a new note every sweep, because nothing reads those notes and each re-reading is itself charged to the ticket.

Workstream-level findings have no ticket_id and cannot be disposed.`,
      inputSchema: strict({
        check: z.string(),
        ticket_id: z.string(),
        reason: z.string(),
        actor: actorSchema,
      }),
    },
    async ({ actor, ...input }) => {
      try {
        const ticket_id = local(input.ticket_id);
        store.disposeHygieneFinding(resolveActor(actor as Actor | undefined), { ...input, ticket_id });
        return ok({ disposed: `${input.check} on ${ticket_id}` });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_link_tickets',
    {
      description:
        `Add or remove a typed link between tickets. Types: 'depends_on' (from_id waits on to_id), and legacy 'blocks' (from_id cannot proceed until to_id is done — affects the ready queue; use sparingly, only for true prerequisites), 'parent' (from_id is a subtask of to_id), 'discovered_from' (from_id was found while working on to_id — lineage, no blocking), 'relates' (soft association). Both spellings use ONE underlying relationship; removing either removes it for both. Direction matters for 'depends_on' and 'blocks': to make ticket A wait on new subtask B, the edge is from_id: A, to_id: B. Linking well is what makes the principal's dashboard show the shape of the work instead of a flat list.`,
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
        store.linkTickets(resolveActor(actor as Actor | undefined), from, to, type, action ?? 'add');
        return ok({ linked: action !== 'remove', from_id: from, to_id: to, type });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_return_to_human',
    {
      description:
        `Return a ticket to the principal. This is the ONLY way to ask the principal anything, and it is reserved for what only the principal can supply: the principal works these in batched meetings, so a question that arrives incomplete wastes the one resource Helmo exists to protect — the principal’s attention. Use it when you are blocked on a decision only the principal can make, when your constitution says this action needs approval, when requirements are genuinely ambiguous — and when you notice ready work (even a ticket you are not claiming; no claim is needed) blocked on missing input from the principal: file its question before moving on rather than leaving it stranded in the queue. Do not use it for things another ticket, file, or tool could answer, and do not use it to report progress (that's helmo_update_ticket).\n\n` +
        `One question per return; if you have two independent questions, return twice (Helmo batches them for the meeting). Sets status to 'awaiting_human' and releases your claim. Do not wait for the answer — end your loop iteration or take other ready work; the answer will be on the ticket when it comes.\n\n` +
        `A tool refusing to operate on a resource proves that tool's scope, not that only the principal can produce the outcome. Preserve the owner, resolve the applicable contribution or maintenance route, and finish supported preparation plus independent checks before escalating the concrete remainder. This never widens contribution authority into main-branch merge or publication, writes outside your authority, or a scanner exception. If a premature ask escaped, withdraw it with helmo_withdraw_human_return; withdrawal is an agent correction, never a human answer.\n\n` +
        `A re-ask is refused: if the principal has already answered this exact situation/question/recommendation on this ticket, the return fails and hands you back what they said. The same holds for the identical ask already answered by the principal on a parent, source, related or cited ticket, unless a later answer there may have changed it. Before asking, check 'last_answer' on the ticket — an answer can land while your session is mid-thought, and replaying the ask puts a decision they have already made back on their dashboard. If the answer left something open, ask about that, in a situation that accounts for it.\n\n` +
        `SHAPE OF THE ASK. The principal reads these in a meeting and answers out loud, so a return is two parts. First the ISSUE — 'situation' then 'question' — enough that they can decide without reconstructing the ticket's history, and no more. Then EITHER your recommendation on its own, which is the normal case, OR two or three genuinely equal choices they can pick by saying a letter. Do not manufacture alternatives: options are for when the choice is really open, and a second course invented to fill the field costs them the same attention as a real one.\n\n` +
        `GOOD, recommendation standing alone: situation: "The client's renewal quote is drafted; hosting costs rose, so it moves their monthly fee from $400 to $520, and nothing on the record authorizes a price change." question: "Send the renewal at $520?" recommendation: "yes — it covers the new hosting cost and their contract allows one change a year." why_not_act: "The recorded authority does not cover the price increase." if_unanswered: "Their current term lapses on the 30th."\n\n` +
        `GOOD, a real choice: situation: "Booking the gala venue; Aldrich Hall holds our date but wants a $2k non-refundable deposit by Friday." question: "Pay the deposit?" options: [{label: "pay", consequence: "date locked, $2k sunk if we cancel"}, {label: "wait", consequence: "risk losing the date; two backup venues exist but are smaller"}] recommendation: "pay — the date matters more than the $2k and backups don't fit 200 guests." why_not_act: "The deposit is non-refundable and outside my spending authority." if_unanswered: "Aldrich releases the date Friday 5pm."\n\n` +
        `NOT A QUESTION: the staging deploy is red because of a lint rule the team added last week. That method is the team's own — fix or remove the rule, record why, and keep the work moving. Repeated passes with no progress are likewise a routing problem for the team, not a decision for the principal.\n\n` +
        `BAD: question: "How should I handle the venue?" — no situation, no decision, nothing to say back. If there is no clear recommendation or closed choice the form can record, this is not an asynchronous decision: use helmo_update_ticket with needs_human and sitting_with so the dashboard names the sitting and agent.`,
      inputSchema: strict({
        ticket_id: z.string(),
        situation: z.string().describe("What you were doing and where it stands — written for someone who hasn't read the ticket"),
        question: z.string().describe('The single decision needed'),
        options: z.array(z.object({ label: z.string(), consequence: z.string() })).min(2).max(3).optional()
          .describe('Omit when your recommendation is the answer. Include only for a genuinely open choice: 2 or 3, each {label, consequence}, answerable by saying a letter'),
        recommendation: z.string().describe('Always required: the action you recommend, or the specific thing you need from the principal, in one sentence. You have context they lack'),
        why_not_act: z.string({ error: `why_not_act is required. ${WHY_NOT_ACT_GUIDANCE}` })
          .trim().min(1, `why_not_act is required. ${WHY_NOT_ACT_GUIDANCE}`).describe(WHY_NOT_ACT_GUIDANCE),
        if_unanswered: z.string().optional().describe('What happens if no answer comes — cost of delay, deadlines, what it blocks'),
        operation_manifest_id: z.string().optional().describe('Exact immutable operation manifest. Standing test_authority suppresses escalation only for a verified test tenant, registry recipient, synthetic data, private visibility, no cost, and non-destructive effect; absent, unsafe, stale, revoked, or failed evidence leaves the approval requirement intact.'),
        resume_to_owner: z.boolean().optional().describe('Return the response to the ticket’s current assigned owner instead of the workstream seat. Requires a named assignee.'),
        actor: actorSchema,
      }),
    },
    async ({ ticket_id, actor, ...q }) => {
      try {
        const t = store.returnToHuman(resolveActor(actor as Actor | undefined), local(ticket_id), q);
        return ok({ ticket: compact(t), queued: t.status === 'awaiting_human' ? 'awaiting_human' : 'covered_by_standing_authority' });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_request_action',
    {
      description:
        `Ask the principal to DO one concrete thing. This is not permission for an agent to act: it creates an explicit Action for you request, releases the claim, and waits for a completion report. Use helmo_return_to_human for a decision. If the work needs discussion, interpretation or guided joint work, use helmo_update_ticket with needs_human and sitting_with instead.\n\n` +
        `Say what is happening, the exact action and approximate cost, why only the principal can do it, and what delay blocks. An action whose why_human amounts to "I need approval" is a decision and is refused by the store.`,
      inputSchema: strict({
        ticket_id: z.string(),
        situation: z.string().describe("What you were doing and where it stands — written for someone who hasn't read the ticket"),
        action: z.string().describe('The exact thing the principal does, where, and roughly what it costs them'),
        why_human: z.string().describe("Why this needs the principal's own hands rather than the agent's"),
        if_unanswered: z.string().optional().describe('What happens if the action is not done — cost of delay, deadlines, what it blocks'),
        resume_to_owner: z.boolean().optional().describe('Return the response to the ticket’s current assigned owner instead of the workstream seat. Requires a named assignee.'),
        actor: actorSchema,
      }),
    },
    async ({ ticket_id, actor, ...request }) => {
      try {
        const t = store.requestAction(resolveActor(actor as Actor | undefined), local(ticket_id), request);
        return ok({ ticket: compact(t), queued: 'awaiting_human' });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_report_action',
    {
      description:
        `Record that the principal says they completed the pending Action for you request. Use this when they report completion in conversation or a meeting so they do not have to click the dashboard too. Quote what they actually did. This resumes the ticket to its named response owner or, by default, its workstream seat; it cannot close the ticket, choose an option, grant permission, or replace the agent's later verification.`,
      inputSchema: strict({
        ticket_id: z.string(),
        did: z.string().describe("What the principal actually did, in their own words; 'done' is not enough state for the next session"),
        actor: actorSchema,
      }),
    },
    async ({ ticket_id, did, actor }) => {
      try {
        const t = store.reportAction(resolveActor(actor as Actor | undefined), local(ticket_id), { did });
        return ok({ ticket: compact(t) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_withdraw_human_return',
    {
      description:
        `Withdraw a mistaken pending request to the principal without fabricating an answer, completed action, or approval. This is an agent/orchestrator correction, not consent: it appends a withdrawal event, preserves prior answers and every independent hold, clears only the pending question or action, and returns the ticket to an explicit recovery owner. Pass the 'question_fingerprint' helmo_get_ticket returned with the request you actually inspected (it covers actions too); if a human answered, completed the action, or the request changed concurrently, the withdrawal is refused. Use only when the request itself was erroneous and preparation can resume. A live recovery owner is mandatory: it must be the non-human caller or an agent/orchestrator that wrote to Helmo within the last 7 days. If none is available, leave the request intact and coordinate rather than making the work ownerless.`,
      inputSchema: strict({
        ticket_id: z.string(),
        question_fingerprint: z.string(),
        recovery_owner: z.string(),
        reason: z.string(),
        actor: actorSchema,
      }),
    },
    async ({ ticket_id, question_fingerprint, recovery_owner, reason, actor }) => {
      try {
        const t = store.withdrawHumanReturn(resolveActor(actor as Actor | undefined), local(ticket_id), question_fingerprint, recovery_owner, reason);
        return ok({ ticket: compact(t), correction: 'return_withdrawn', human_answer_recorded: false });
      } catch (e) {
        return fail(e);
      }
    },
  );

  const answerTool = server.registerTool(
    'helmo_answer_ticket',
    {
      description:
        `Record the principal's answer to a ticket in 'awaiting_human'. Normally called by the orchestrator during a meeting, relaying the principal's words. Capture their reasoning, not just the choice — it teaches future agents. resolution: 'resume' (default: ticket returns to 'open', unassigned, ready for any qualified agent — the original asker was a loop iteration that no longer exists), 'done' (the principal accepted the work or made it moot), 'cancelled' (the principal killed it). The answer is stored on the ticket; the next agent to claim it gets the full picture via helmo_get_ticket.\n\nA Rev loop iteration cannot call this at all — that is read off the server-bound 'rev:' session stamp alone, so stating a different kind does not make an iteration an orchestrator or the principal, and an attended session is not an iteration whatever session string it stamps. An attended relay is disclosed as one: 'last_answer' carries relayed_by_agent: true whenever an agent recorded it, and hygiene reports it as 'agent_relayed_answer'. An answer is the principal's decision, and nothing downstream can tell yours from theirs. If an ask of your own was mistaken or is already decided, withdraw it with helmo_withdraw_human_return; if it stands but cannot be answered yet, leave the question and park the work with a note and not_before.`,
      inputSchema: strict({
        ticket_id: z.string(),
        answer: z.string().describe("The decision plus any new constraints or context the principal added — their reasoning, not just the choice"),
        chosen_option: z.string().optional().describe('Label of the chosen option, if the principal picked one'),
        resolution: z.enum(['resume', 'done', 'cancelled']).optional(),
        actor: actorSchema,
      }),
    },
    async ({ ticket_id, actor, resolution, ...a }) => {
      try {
        const t = store.answerTicket(resolveActor(actor as Actor | undefined), local(ticket_id), { ...a, resolution: resolution ?? 'resume' });
        return ok({ ticket: compact(t) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  const steerTool = server.registerTool(
    'helmo_set_workstream',
    {
      description:
        `Set a workstream's budget_usd and/or seat — the principal's steering surface. Call this ONLY to relay a decision the principal stated explicitly; the write requires actor kind 'human' or 'orchestrator', and agent-kind writes are rejected: an agent must never set or raise the budget of the stream it draws work from, nor route the stream to itself.\n\n` +
        `Steering is numbers and names only. There is no goal field: what done means for a stream lives in the seat's profile or the project body, never in a store field every agent reads on every queue pass (H-1186). The budget is a disclosed plan, not a kill switch: agents see remaining balance on every queue read and are expected to front-load the highest-value work and close out honestly when it is spent. The seat is the agent every unassigned filing in the stream (recurring instances included) is reserved to at creation, so a loop bound elsewhere still finds it; a stream with no seat is ready to no loop, and hygiene reports it as unseated_pool. Partial updates are fine — a field you omit keeps its current value; seat '' clears the seat.`,
      inputSchema: strict({
        name: z.string().describe('The workstream being steered'),
        budget_usd: z.number().min(0).optional().describe('Total budget for the stream in USD; spend already recorded counts against it'),
        seat: z.string().optional().describe("Agent name unassigned filings here are reserved to at creation; '' clears it"),
        actor: actorSchema,
      }),
    },
    async ({ actor, ...input }) => {
      try {
        return ok(store.setWorkstream(resolveActor(actor as Actor | undefined), input));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_record_product_completion',
    {
      description:
        `Record that a product build is ready for independent acceptance. This is separate from ticket status: closing a generic review remains legitimate, while a product ship gate reads only this explicit record. Name every reviewed source snapshot as repo@ plus the full 40-character commit hash and name that commit's author. A later completion supersedes every earlier verdict and returns acceptance to pending, which is the remediation handback. This write is append-only and is allowed on terminal tickets.\n\nUse owner_assurance ONLY where the independent review this offer would wait on has been retired and no reviewer exists to record a verdict — never as a shortcut past one who does. It is your own statement, and it reads as its own state, owner_assured: every reader that means "somebody other than the author judged this" still refuses it, so it unblocks nothing silently. Say which substantive checks you actually ran on exactly these refs, each with the evidence a reader would go and look at, and name who retired the review, where that decision is recorded, and their own words. Any missing field refuses the whole write: an assurance without its authority is a seat asserting its own. A verdict recorded against this completion — any verdict — takes the decision back off you.`,
      inputSchema: strict({
        ticket_id: z.string(),
        artifacts: z.array(z.object({
          ref: z.string(), author: z.string(),
          author_context: z.object({ model: z.string(), brief_sha256: z.string().regex(BRIEF_SHA256) }).strict().optional()
            .describe("The artifact author's actual model and exact brief digest when different from the offer writer's context and known."),
        })).min(1),
        brief_sha256: z.string().regex(BRIEF_SHA256).optional()
          .describe('Lowercase SHA-256 of the exact shared work brief used by the offer writer, excluding private session instructions. Omit if unknown. Do not send the brief itself.'),
        note: z.string(),
        owner_assurance: z.object({
          checks: z.array(z.string()).min(1).describe('The substantive checks you actually ran on exactly these refs, one statement each, with their evidence'),
          direction: z.object({
            decided_by: z.string().describe('Who retired the independent review for this record'),
            source: z.string().describe('Where that decision is on the record, e.g. H-7@dev.example'),
            quote: z.string().describe('Their own words'),
          }),
        }).optional().describe("The owner's own assurance, for an offer no independent reviewer can judge. Reads as owner_assured, never as accepted"),
        actor: actorSchema,
      }),
    },
    async ({ actor, ...input }) => {
      try {
        return ok(store.recordProductCompletion(resolveActor(actor as Actor | undefined), { ...input, ticket_id: local(input.ticket_id) }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  // Harness friction (H-2523). The report tool is offered to every session,
  // loops included, so its description is short: it is re-read on every call.
  server.registerTool(
    'helmo_report_friction',
    {
      description:
        `Optional, one call: note that a tool, permission, harness or context behaved unexpectedly — a refusal you did not expect, a missing tool, an instruction that did not reach you, a workaround you had to invent — then carry on with your work. It touches no ticket, wakes nobody and notifies no one; the harness owner reads reports grouped in their own time. Retrying is safe. Not for asking anything (helmo_return_to_human) or recording progress (helmo_update_ticket). If this call fails, continue and mention the friction in your ticket note.`,
      inputSchema: strict({
        kind: z.enum(FRICTION_KINDS),
        summary: z.string().describe(`One line: what behaved unexpectedly (max ${FRICTION_SUMMARY_MAX} chars)`),
        observation: z.string().describe(`What you did, what you expected, what happened instead. Kept up to ${FRICTION_OBSERVATION_BYTES} bytes; beyond that the head is kept with the original size and hash`),
        subject: z.string().optional().describe('The tool, command, file or permission concerned, e.g. "helmo_update_ticket" — reports with the same kind and subject group together'),
        ticket_id: z.string().optional().describe('The ticket you were working on, if any'),
        evidence: z.array(z.string()).max(FRICTION_EVIDENCE_MAX).optional().describe('Paths, commits or URLs — not pasted output'),
        idempotency_key: z.string().optional().describe('Your own retry key; without one, an identical report from the same launch is recognized'),
        actor: actorSchema,
      }),
    },
    async ({ actor, ticket_id, ...input }) => {
      try {
        const r = store.reportFriction(resolveActor(actor as Actor | undefined), { ...input, ...(ticket_id ? { ticket_id: local(ticket_id) } : {}) });
        return ok({ id: r.report.id, group_key: r.group.group_key, replayed: r.replayed, group_reports: r.group.reports, observation_truncated: r.report.observation.truncated });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_triage_friction',
    {
      description:
        `The harness owner's friction inbox. Without 'dispose' it reads: groups that need triage, newest first, one page at a time ('all' for every group; 'group_key' for one group with its original reports). With 'dispose' it records one decision on a group: 'link' to an existing ticket, 'dismiss' with a reason, or 'promote' to a new ticket. Reports are never altered or deleted, and repeating the current decision returns it — a retried promotion never files a second ticket. A dismissed group returns to triage if it is reported again.`,
      inputSchema: strict({
        all: z.boolean().optional(),
        group_key: z.string().optional(),
        cursor: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(FRICTION_PAGE_MAX).optional(),
        dispose: z.object({
          action: z.enum(['link', 'dismiss', 'promote']),
          reason: z.string(),
          ticket_id: z.string().optional().describe("The existing ticket, for 'link'"),
          promote: z.object({
            title: z.string(), workstream: z.string(), type: z.string().optional(),
            priority: z.number().int().min(0).max(3).optional(), lane: z.string().optional(), project: z.string().optional(),
            body: z.string().optional().describe('Lead paragraph; the group and its newest reports are appended'),
          }).strict().optional(),
        }).strict().optional(),
        actor: actorSchema,
      }),
    },
    async ({ all, group_key, cursor, limit, dispose, actor }) => {
      try {
        if (!dispose) return ok(store.frictionInbox({ all, group_key, cursor, limit }));
        if (!group_key) throw new HelmoError('dispose needs group_key: the group the decision is about.');
        const r = store.disposeFriction(resolveActor(actor as Actor | undefined), {
          group_key, action: dispose.action, reason: dispose.reason,
          ...(dispose.ticket_id ? { ticket_id: local(dispose.ticket_id) } : {}),
          ...(dispose.promote ? { promote: dispose.promote } : {}),
        });
        return ok({ group: r.group, disposition: r.disposition, replayed: r.replayed, ...(r.ticket ? { ticket: compact(r.ticket) } : {}) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  // Operator notices (R-71, H-2526). Raising and reading are offered to every
  // session; acknowledging is withheld from a Rev loop iteration and refused
  // to one anyway (UNATTENDED_WITHHELD), because a notice is cleared only by
  // the principal or an attended relay that names them.
  server.registerTool(
    'helmo_raise_notice',
    {
      description:
        `Tell the principal something they should know — not decide, not do — pinned to a ticket. It stays on their dashboard, separate from what awaits their decision or action, until they acknowledge seeing it, even after the ticket closes. It changes nothing on the ticket, wakes nobody and sends no alert. Retrying is safe. If you need an answer use helmo_return_to_human; if you need them to act, helmo_request_action. Raise only what they would want to hear about even if nothing is asked of them.`,
      inputSchema: strict({
        ticket_id: z.string(),
        text: z.string().describe(`The fact, in one or two plain sentences (max ${NOTICE_TEXT_MAX} chars)`),
        idempotency_key: z.string().optional().describe('Your own retry key; without one, the same words on the same ticket are recognized'),
        actor: actorSchema,
      }),
    },
    async ({ actor, ticket_id, ...input }) => {
      try {
        const r = store.raiseNotice(resolveActor(actor as Actor | undefined), { ...input, ticket_id: local(ticket_id) });
        return ok({ id: r.notice.id, ticket_id: r.notice.ticket_id, replayed: r.replayed, acknowledged: r.notice.acknowledged });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_notices',
    {
      description:
        `Read the principal's informational notices, newest first: by default those they have not yet acknowledged; 'all' for every notice with its acknowledgment; 'ticket_id' for one ticket's. Each says who raised it and, once acknowledged, who saw it and whether an agent relayed that. Acknowledged means seen, never approved.`,
      inputSchema: strict({
        all: z.boolean().optional(),
        ticket_id: z.string().optional(),
        cursor: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(NOTICE_PAGE_MAX).optional(),
        actor: actorSchema,
      }),
    },
    async ({ all, ticket_id, cursor, limit }) => {
      try {
        return ok(store.operatorNotices({ all, cursor, limit, ...(ticket_id ? { ticket_id: local(ticket_id) } : {}) }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  const acknowledgeTool = server.registerTool(
    'helmo_acknowledge_notice',
    {
      description:
        `Record that the principal has SEEN a notice, which takes it off their dashboard. Seen is not approved: it changes nothing on the ticket and authorizes nothing. The principal acknowledges on their own behalf. An attended agent may record it only as a relay of something they actually said — pass relay {acknowledged_by, where} — and it is shown as relayed. An agent acknowledging on its own account, or any Rev loop iteration, is refused. Repeating an acknowledgment returns the one recorded.`,
      inputSchema: strict({
        notice_id: z.string().describe('e.g. N-12'),
        relay: z.object({
          acknowledged_by: z.string().describe('Who said they had seen it'),
          where: z.string().describe('The chat, meeting or message they said it in'),
        }).strict().optional(),
        actor: actorSchema,
      }),
    },
    async ({ notice_id, relay, actor }) => {
      try {
        const r = store.acknowledgeNotice(resolveActor(actor as Actor | undefined), { notice_id, ...(relay ? { relay } : {}) });
        return ok({ notice: r.notice, replayed: r.replayed });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_request_focused_fix',
    {
      description:
        'Request a focused fix on the current product completion. Helmo saves the exact last independently accepted refs and the requested changes. Read them under focused_fix in product acceptance, alongside the current offer. This request does not itself record a verdict. For a focused fix, start from the last accepted version and name what needs to change. When the revision comes back, read the difference and check the whole result. Do not pass a fix that loses work we already accepted.',
      inputSchema: strict({
        ticket_id: z.string(),
        completion_seq: z.number().int().positive().describe('The current completion.seq from helmo_check_product_acceptance.'),
        changes: z.string().trim().min(1).max(4000).describe('Name the passages or behaviors to change and what they should do.'),
        actor: actorSchema,
      }),
    },
    async ({ actor, ...input }) => {
      try {
        return ok(store.requestFocusedFix(resolveActor(actor as Actor | undefined), { ...input, ticket_id: local(input.ticket_id) }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_record_acceptance_verdict',
    {
      description:
        `Record PASS or FAIL from a non-author reviewer against the latest product completion's exact immutable refs. The store rejects a missing completion, a ref mismatch, or a reviewer who authored any reviewed commit. A reviewer using the same recorded model and work brief records a judgment, not independent acceptance. When the offer records a brief for the same model, give the actual brief digest or the review remains a judgment. Independent FAIL holds the completion until remediation and a new offer. If product acceptance shows an unresolved focused_fix, compare its baseline refs with the offered refs and review the complete result. For a focused fix, start from the last accepted version and name what needs to change. When the revision comes back, read the difference and check the whole result. Do not pass a fix that loses work we already accepted. Prose saying PASS and ticket status done never count as acceptance. This write is append-only and is allowed on terminal tickets.`,
      inputSchema: strict({
        ticket_id: z.string(),
        refs: z.array(z.string()).min(1),
        verdict: z.enum(['pass', 'fail']),
        note: z.string(),
        brief_sha256: z.string().regex(BRIEF_SHA256).optional()
          .describe('Lowercase SHA-256 of the exact work brief you used, excluding private session instructions. Omit if unknown.'),
        review_activity: z.object({
          elapsed_ms: z.number().int().nonnegative().optional()
            .describe('Measure from the start of the review to the verdict. Omit when not measured. Do not use time since the offer.'),
          actions: z.array(z.object({ kind: z.enum(['opened', 'ran']), ref: z.string().max(REVIEW_REF_MAX) }).strict())
            .max(REVIEW_ACTION_MAX).optional()
            .describe('Only what you actually opened or ran, by commit/path, Work event or safe web URL. Omit when not recorded. Never send tool arguments, commands, outputs or transcripts.'),
        }).strict().optional().describe('Reviewer-reported activity, not a quality score or a verified tool trace.'),
        actor: actorSchema,
      }),
    },
    async ({ actor, ...input }) => {
      try {
        return ok(store.recordAcceptanceVerdict(resolveActor(actor as Actor | undefined), { ...input, ticket_id: local(input.ticket_id) }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_record_workflow_decision',
    {
      description:
        'Record an append-only decision or revocation against one exact workflow requirement and subject manifest. Identity comes only from the trusted HELMO_ACTOR configured for this server; this tool deliberately has no actor argument and remote/unbound servers refuse the write.',
      inputSchema: strict({
        id: z.string(),
        requirement_id: z.string(),
        manifest_id: z.string(),
        verdict: z.enum(['pass', 'fail', 'selection', 'revocation']),
        source: z.string(),
        revokes_decision_id: z.string().optional(),
      }),
    },
    async (input) => {
      try {
        return ok(store.recordWorkflowDecision(input));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_check_product_acceptance',
    {
      description:
        `Read the explicit product acceptance gate for one ticket. Only state "accepted" is independent acceptance and may ship on that basis. No completion is not_requested; a missing, stale, or self-authored verdict is pending. Non-independent judgments appear separately and do not count toward acceptance; FAIL is failed; "owner_assured" is a completion nobody independent judged, carrying the owner's own recorded assurance instead — a fourth answer, never a flavour of accepted, and whether it suffices is the reading gate's policy. The focused_fix field, when present, gives the accepted baseline refs and requested changes alongside the current offer. An unresolved request has no resolved_by. Generic ticket type and status do not affect this gate. For a process exit suitable for release scripts, use helmo-cli acceptance-check.`,
      inputSchema: strict({
        ticket_id: z.string(),
        refs: z.array(z.string()).optional().describe('Optional exact release manifest; when supplied, acceptance of any other refs remains pending/stale'),
      }),
    },
    async ({ ticket_id, refs }) => {
      try {
        return ok(store.productAcceptance(local(ticket_id), refs));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_acceptance_holds',
    {
      description:
        `The acceptance gate read by COMMIT instead of by ticket: which completions are still pending or failed on refs you name, so you never have to guess which tickets might be holding one. Ask by repo for every hold in that repo, or by refs for one exact manifest — not both. A hold is independent of ticket status: a done ticket holds a pending verdict exactly as a live one does, so this is the only safe way to ask before something becomes public. An empty list means nothing recorded is holding those commits; it does not mean they were reviewed. For a process exit suitable for release scripts, use helmo-cli acceptance-holds.`,
      inputSchema: strict({
        repo: z.string().optional().describe('Repo name — the part of an artifact ref before the "@"'),
        refs: z.array(z.string()).optional().describe('Exact refs, each repo@<40hex>'),
      }),
    },
    async ({ repo, refs }) => {
      try {
        return ok({ holds: store.unresolvedCompletions({ repo, refs }) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'helmo_acceptance_coverage',
    {
      description:
        `Who has judged commits you name — the question helmo_acceptance_holds cannot answer, because it returns only pending and failed, so an accepted review and a commit nobody ever offered are the same empty answer. Each asked ref comes back with every ticket whose CURRENT completion names it, that completion's acceptance state, and each reviewer's own standing verdict; a commit nobody offered comes back with an empty list, which is how silence is read as silence. Ask this before publishing anything, alongside the holds read: nothing here says the review was SUFFICIENT — how many reviews a destination requires is policy, not a fact this store holds. For a process exit suitable for release scripts, use helmo-cli acceptance-coverage.`,
      inputSchema: strict({
        refs: z.array(z.string()).describe('Exact refs, each repo@<40hex>'),
      }),
    },
    async ({ refs }) => {
      try {
        return ok({ coverage: store.acceptanceCoverage(refs) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  // What this client will only ever be refused is not offered to it at all
  // (H-3933, acting on H-3900's measurement). A `rev:`-stamped bound identity
  // is an unattended loop iteration, and both of these refuse on that stamp in
  // the store: an answer is the principal's decision (H-3591/H-3612), and steering
  // the stream you draw work from is the failure that field exists to prevent.
  // Their schemas are ~1.5k tokens a loop re-reads on every call it makes, and
  // across 194 measured runs they were offered 161 and 149 times and called
  // zero. This is the H-3896 lesson applied to tool schemas: stop advertising a
  // delivery that cannot happen.
  //
  // Registered and then removed, rather than registered conditionally, so the
  // two definitions stay in their place in the one source of truth and the
  // whole of what a loop is not offered is these lines. It reads the same
  // predicate the store refuses on, so the catalog and the refusal cannot drift
  // apart; the refusals still stand for a loop reaching either through the CLI.
  // Untouched: attended sessions, and remote callers, which bind no identity.
  //
  // Removed BY NAME from `UNATTENDED_WITHHELD`, which is also what the Team
  // surface reports (H-3933 increment 11a): the declaration and the catalog are
  // one list, so a tool named there without a registration here throws at
  // server construction rather than being advertised as withheld while it is
  // still served.
  if (revLoopIteration(envActor)) {
    const removable: Record<string, { remove: () => void }> = {
      helmo_meeting_start: meetingStart,
      helmo_meeting_close: meetingClose,
      helmo_answer_ticket: answerTool,
      helmo_set_workstream: steerTool,
      helmo_acknowledge_notice: acknowledgeTool,
    };
    for (const { tool } of UNATTENDED_WITHHELD) {
      const registered = removable[tool];
      if (!registered) throw new Error(`UNATTENDED_WITHHELD names '${tool}', which this server does not register — the declaration and the catalog have drifted.`);
      registered.remove();
    }
  }

  return server;
}
