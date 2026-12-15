#!/usr/bin/env node
// helmo-cli — programmatic access to the Helmo store for non-MCP writers:
// harnesses (Rev), scripts, and script-runner agents. Same actor rules as
// the MCP server: writes require an identity (HELMO_ACTOR env or --actor JSON).
// The binary is `helmo-cli`, matching its siblings `helmo-mcp` and `helmo-view`.
import { readFileSync } from 'node:fs';
import { COMMAND_FLAGS } from './cli-flags.js';
import { installationRef, requireInstallation } from './install.js';
import { localRecordRef } from './reference.js';
import type { IncidentPatch } from './incidents.js';
import type { RecordedValue } from './issues.js';
import { Store, revLoopIteration, type ReleaseHandoffInput } from './store.js';
import { Actor, DepType, HelmoError, writingActor } from './types.js';

const args = process.argv.slice(2);
const cmd = args.shift();

// `--actor` says who is writing; `--installation` says which Helmo this command
// is about. Both are understood everywhere, so neither table entry has
// to repeat them.
function allowedFlags(command: string): string[] {
  return [...(COMMAND_FLAGS[command] ?? []), 'actor', 'installation'];
}

/** Refuse an argv flag the command has no field for, before anything is
 *  written. Every `--`-prefixed token is a flag and never a value: a value
 *  beginning with `--` has to arrive through `--name=value` (see `flag`). */
function checkKnownFlags(command: string): void {
  const allowed = new Set(allowedFlags(command));
  const unknown = args
    .filter((a) => a.startsWith('--'))
    .map((a) => a.slice(2).split('=')[0] ?? '')
    .filter((n) => !allowed.has(n));
  if (unknown.length) {
    throw new HelmoError(
      `'${command}' does not understand ${unknown.map((n) => `--${n}`).join(', ')}. It takes: ${allowedFlags(command).sort().map((n) => `--${n}`).join(' ')}. ` +
        'A flag with no field behind it used to be dropped in silence and the write reported success with that field unset. For a field helmo-cli has no flag for, go through the MCP server.',
    );
  }
}

/** The other direction, so the table cannot drift behind the code: a command
 *  that reads a flag it does not declare would refuse every caller who passed
 *  it. This fires in the suite, not in front of a user. */
function declared(name: string): void {
  if (cmd && COMMAND_FLAGS[cmd] && !allowedFlags(cmd).includes(name)) {
    throw new HelmoError(`Internal: '${cmd}' reads --${name} but does not list it in COMMAND_FLAGS, so a caller passing it is refused.`);
  }
}

// A flag that takes a value must be given one. Written bare — `--needs-human`
// as the last argument, or immediately before another flag — it used to read
// as undefined, indistinguishable from never passed, so the write succeeded
// with the field silently unset. `--name=value` is the escape
// hatch for a value that itself begins with `--`.
function flag(name: string): string | undefined {
  declared(name);
  const prefix = `--${name}=`;
  const inline = args.find((a) => a.startsWith(prefix));
  if (inline !== undefined) return inline.slice(prefix.length);
  const i = args.indexOf(`--${name}`);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new HelmoError(
      `--${name} was given no value. Put the value after the flag, or write --${name}=<value> if the value itself starts with '--'.`,
    );
  }
  return value;
}
// The mirror image for a flag that takes none: `--takeover=true` would be
// ignored by an `includes` check, which is the same silence from the other side.
function has(name: string): boolean {
  declared(name);
  if (args.some((a) => a.startsWith(`--${name}=`))) {
    throw new HelmoError(`--${name} takes no value — pass it bare.`);
  }
  return args.includes(`--${name}`);
}

// The target is resolved and ASSERTED before the store is opened, because
// opening one migrates it — a command aimed at the wrong installation
// has already written by the time it runs. `flag` is safe to call here: an
// undeclared flag is refused below, and `--installation` is declared for every
// command.
const install = requireInstallation(process.env, (error) => {
  console.error(JSON.stringify({ error }));
  process.exit(1);
}, flagBeforeStore('installation'));
const store = new Store(install.db, install);

/** `flag`, but a malformed flag reports in the CLI's JSON shape rather than
 *  reaching the try/catch that has not started yet. */
function flagBeforeStore(name: string): string | undefined {
  try {
    return flag(name);
  } catch (e) {
    console.error(JSON.stringify({ error: e instanceof HelmoError ? e.message : String(e) }));
    process.exit(1);
  }
}

function actor(): Actor {
  const override = flag('actor');
  const env = process.env['HELMO_ACTOR'];
  if (!override && !env) {
    throw new HelmoError('No actor. Set HELMO_ACTOR env or pass --actor \'{"name":"...","kind":"agent","model":"...","version":"..."}\'.');
  }
  // --actor says who is writing; the environment says which process it came
  // through, and keeps the seat stamp when both are present.
  return writingActor(
    override ? (JSON.parse(override) as Actor) : undefined,
    env ? (JSON.parse(env) as Actor) : null,
  );
}

/** The installation administrator for `workflow-*` writes: the environment's HELMO_ACTOR alone, as workflow
 *  decisions take no caller-supplied identity, and never from inside a Rev
 *  session. The store then requires a human or orchestrator with no session. */
function workflowAdministrator(): Actor {
  if (process.env['REV_LOOP']) throw new HelmoError(`workflow_admin_unauthorized: this process runs inside Rev session ${JSON.stringify(process.env['REV_LOOP'])}; supervised workers do not administer workflows.`);
  if (flag('actor') !== undefined) throw new HelmoError('workflow_admin_unauthorized: workflow administration takes its identity from HELMO_ACTOR only; --actor is refused.');
  const env = process.env['HELMO_ACTOR'];
  if (!env) throw new HelmoError('workflow_admin_unauthorized: no HELMO_ACTOR in the environment.');
  return JSON.parse(env) as Actor;
}

function jsonFile(name: string): unknown {
  const path = req(name);
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new HelmoError(`--${name} ${path} is not a readable JSON file: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// Every result names the installation it read or wrote. It goes IN the
// object rather than on a line above it: the CLI's contract is that everything
// it prints parses, and a caller reading fields it asked for is unaffected by
// one more.
function out(data: unknown): void {
  console.log(JSON.stringify({ installation: installationRef(install, store.installationIdentity()), ...(data as object) }, null, 1));
}

try {
  // Before any command reads a flag, and so before any write: an unrecognized
  // flag is a refusal, not a shrug. An unrecognized COMMAND still falls through
  // to the usage text below.
  if (cmd && COMMAND_FLAGS[cmd]) checkKnownFlags(cmd);
  switch (cmd) {
    case 'meeting-start':
      out(store.startMeeting(actor(), {
        projects: flag('projects')?.split(','),
        tickets: flag('tickets')?.split(',').map((id) => ticketRefOpt(id)!),
        topic: flag('topic'),
      }, flag('seconds') === undefined ? undefined : Number(flag('seconds'))));
      break;
    case 'meeting-close':
      out(store.closeMeeting(actor(), req('meeting'), req('handoff')));
      break;
    case 'meeting-check':
      out({ held: store.projectInMeeting(req('seat'), req('project')) });
      break;
    case 'wake-check': {
      // The harness idle poll: one call answers "should this loop wake, and at
      // what cursor should it re-idle." Zero tokens, and read-only in what it
      // REPORTS — but not in what it does: opening a Store migrates, so this
      // takes the write lock like any other call.
      const since = Number(flag('since-seq') ?? 0);
      // --lane L wakes a lane worker on its lane only; --no-lane is the
      // general pool worker, which launch-claim confines to lane-null work.
      // Neither keeps the whole queue, for seats that do not claim by lane.
      const lane = flag('lane');
      if (lane !== undefined && has('no-lane')) throw new HelmoError('Pass --lane or --no-lane, not both.');
      const reader = actorSafe();
      out(store.wakeCheck(since, flag('workstream'), flag('assignee'), has('no-lane') ? null : lane,
        revLoopIteration(reader) ? reader?.name : undefined, flag('initiative-review-lead')));
      break;
    }
    case 'seat-check': {
      // Who holds in_progress work in this name, and which session claimed it —
      // rev's same-seat guard reads this before spending an iteration,
      // so a loop and a desk session sharing a crew name stop colliding.
      out({ holds: store.seatHolds(req('assignee')) });
      break;
    }
    case 'purge-orphan': {
      // Repair path for a row written outside Helmo. Refuses anything
      // with history, prints what it removed so the deletion is recoverable,
      // and requires --confirm because it is the one destructive command here.
      const id = ticketRefOpt(flag('ticket'));
      if (!id) throw new HelmoError('purge-orphan requires --ticket H-n');
      if (!has('confirm')) {
        const n = store.hygiene().filter((f) => f.check === 'orphan_ticket' && f.ticket_id === id).length;
        throw new HelmoError(
          `purge-orphan removes ${id} permanently. It is ${n ? '' : 'NOT '}currently reported as an orphan by hygiene. Re-run with --confirm; the removed row is printed so it can be put back.`,
        );
      }
      out({ purged: store.purgeOrphan(id) });
      break;
    }
    case 'actor-activity': {
      const name = flag('name');
      if (!name) throw new HelmoError('actor-activity requires --name <actor name>');
      out({ events: store.actorActivitySince(name, Number(flag('since-seq') ?? 0), has('advancing'), flag('session')) });
      break;
    }
    case 'answers': {
      // The daily sweep's dashboard-answer replay. max_seq is
      // returned alongside so the caller can advance its checkpoint from the
      // same read instead of opening the store file to ask.
      out({
        max_seq: store.maxSeq(),
        answers: store.answersSince(Number(flag('since-seq') ?? 0), flag('session')),
      });
      break;
    }
    case 'verdicts': {
      // The daily sweep's acceptance-verdict replay. A verdict is
      // what lets reviewed work through, and it is written in the reviewer's
      // name by a caller-supplied actor — so every one gets shown back to the
      // reviewer it names. max_seq rides along for the same reason as
      // 'answers': the checkpoint advances from this read, not a second one.
      // Every other command reads --actor as the writer's identity JSON.
      // Here it names the reviewer to filter on, so an identity passed out of
      // habit would match no name and quietly return nothing.
      const reviewer = flag('actor');
      if (reviewer?.trimStart().startsWith('{')) {
        throw new HelmoError("verdicts --actor takes a reviewer's NAME, not an identity JSON — this command is read-only and needs no identity.");
      }
      out({
        max_seq: store.maxSeq(),
        verdicts: store.verdictsSince(Number(flag('since-seq') ?? 0), reviewer, flag('workstream')),
      });
      break;
    }
    case 'hygiene': {
      out({ findings: store.hygiene() });
      break;
    }
    case 'runtime-friction': {
      if (process.env['REV_LOOP'] || flag('actor') !== undefined) {
        throw new HelmoError('Runtime friction uses the local supervisor environment, not a session or --actor.');
      }
      store.recordRuntimeFriction(actor(), req('launch'), JSON.parse(req('outcomes')));
      out({ recorded: true });
      break;
    }
    case 'friction': {
      // The harness friction inbox, read-only. Dispositions go
      // through helmo_triage_friction, which records who decided.
      const cursor = flag('cursor'), limit = flag('limit'), group = flag('group'), all = has('all');
      if (has('issue-draft')) {
        if (group !== undefined && !group.trim()) throw new HelmoError('--group needs a friction group key.');
        if (cursor !== undefined || limit !== undefined) {
          throw new HelmoError('--issue-draft exports the whole selection and does not take --cursor or --limit.');
        }
        console.log(store.frictionIssueDraft({ all, group_key: group }));
      } else {
        out(store.frictionInbox({ all, group_key: group, ...(cursor ? { cursor: Number(cursor) } : {}), ...(limit ? { limit: Number(limit) } : {}) }));
      }
      break;
    }
    case 'notices': {
      // The operator's informational notices, read-only.
      const cursor = flag('cursor'), limit = flag('limit'), on = flag('ticket');
      out(store.operatorNotices({ all: has('all'), ...(on ? { ticket_id: ticketRef('ticket') } : {}), ...(cursor ? { cursor: Number(cursor) } : {}), ...(limit ? { limit: Number(limit) } : {}) }));
      break;
    }
    case 'notice-raise': {
      const key = flag('idempotency-key');
      const r = store.raiseNotice(actor(), { ticket_id: ticketRef('ticket'), text: req('text'), ...(key ? { idempotency_key: key } : {}) });
      out({ id: r.notice.id, ticket_id: r.notice.ticket_id, replayed: r.replayed });
      break;
    }
    case 'notice-ack': {
      const by = flag('relay-by'), where = flag('relay-where');
      if ((by === undefined) !== (where === undefined)) throw new HelmoError('A relay needs both --relay-by (who said they had seen it) and --relay-where (where they said it).');
      const r = store.acknowledgeNotice(actor(), { notice_id: req('notice'), ...(by !== undefined ? { relay: { acknowledged_by: by, where: where! } } : {}) });
      out({ notice: r.notice, replayed: r.replayed });
      break;
    }
    case 'hygiene-dispose': {
      const disposedOn = ticketRef('ticket');
      store.disposeHygieneFinding(actor(), { check: req('check'), ticket_id: disposedOn, reason: req('reason') });
      out({ disposed: `${flag('check')} on ${disposedOn}` });
      break;
    }
    case 'incident-record': {
      // One incident lifecycle event. Every flag omitted leaves that field as
      // it stands; on a new incident it opens as an explicit Unknown. The
      // store holds the transition order and the mitigation/resolution gates.
      const on = ticketRef('ticket');
      const at = new Date().toISOString();
      const incident = store.recordIncidentEvent(actor(), on, incidentPatch(), at);
      // What the operator was told by this recording, printed with it: the
      // dashboard notice is derived from this event, so the writer can see
      // the notification it raised rather than take it on trust.
      out({ incident, notified: store.incidentNotices(at).rows.find((row) => row.ticket_id === on && row.at === at) ?? null });
      break;
    }
    case 'test-result-record': {
      out(store.recordTestResult(actor(), {
        suite: req('suite'), failed: Number(req('failed')), total: Number(req('total')), ref: req('ref'),
      }));
      break;
    }
    case 'workstream': {
      // Read-only: Rev fetches this per iteration to put the remaining
      // budget in front of the loop agent.
      const name = flag('name');
      if (!name) throw new HelmoError('workstream requires --name <workstream>');
      out(store.getWorkstreamInfo(name));
      break;
    }
    case 'workstream-set': {
      out(
        store.setWorkstream(actor(), {
          name: req('name'),
          budget_usd: flag('budget-usd') !== undefined ? Number(flag('budget-usd')) : undefined,
          seat: flag('seat'),
        }),
      );
      break;
    }
    case 'actor-tickets': {
      const name = flag('name');
      if (!name) throw new HelmoError('actor-tickets requires --name <actor name>');
      out({ tickets: store.actorTicketsSince(name, Number(flag('since-seq') ?? 0), flag('session')) });
      break;
    }
    case 'rename-workstream': {
      out(store.renameWorkstream(actor(), { from: req('from'), to: req('to'), note: req('note') }));
      break;
    }
    case 'actor-spend': {
      const name = flag('name');
      if (!name) throw new HelmoError('actor-spend requires --name <actor name>');
      const since = Number(flag('since-seq') ?? 0);
      const session = flag('session');
      out({ ...store.actorSelfSpendSince(name, since, session), by_ticket: store.actorSelfSpendByTicketSince(name, since, session) });
      break;
    }
    case 'record-spend': {
      const t = store.recordSpend(actor(), ticketRef('ticket'), {
        tokens: flag('tokens') !== undefined ? Number(flag('tokens')) : undefined,
        cost_usd: flag('cost-usd') !== undefined ? Number(flag('cost-usd')) : undefined,
        cost_basis: flag('cost-basis') as never,
        note: req('note'),
      });
      out({ id: t.id, tokens_total: t.tokens_total, cost_usd_total: t.cost_usd_total });
      break;
    }
    case 'list': {
      const reader = actorSafe();
      const caller = reader?.name;
      const ready = has('ready') ? true : undefined;
      const tickets = store.listTickets({
        ready,
        all_assignees: ready && has('all-assignees'),
        status: flag('status') as never,
        workstream: flag('workstream'),
        assignee: flag('assignee'),
        lane: has('no-lane') ? null : flag('lane'),
        project: flag('project'),
        ids: flag('tickets')?.split(',').map(ticketRefOpt) as string[] | undefined,
        exclude_ids: flag('exclude-tickets')?.split(',').map(ticketRefOpt) as string[] | undefined,
        launchable: ready && has('launchable'),
        caller,
        meeting_seat: revLoopIteration(reader) ? caller : undefined,
        projects: ready ? store.deliveryProjectsFor(actorSafe()) : undefined,
        limit: Number(flag('limit') ?? 20),
      });
      const awaitingTriage = ready && caller ? store.selfFiledPending(caller) : [];
      out({
        tickets: tickets.map((t) => ({ id: t.id, title: t.title, status: t.status, priority: t.priority, workstream: t.workstream, assignee: t.assignee, project: t.project, lane: t.lane })),
        ...(awaitingTriage.length ? { awaiting_triage: awaitingTriage.map((id) => ({ id })) } : {}),
      });
      break;
    }
    case 'explain': {
      out(store.explainReadiness(ticketRef('ticket'), actorSafe() ?? null, {
        workstream: flag('workstream'), lane: has('no-lane') ? null : flag('lane'), project: flag('project'),
        ids: flag('tickets')?.split(',').map(ticketRefOpt) as string[] | undefined,
        exclude_ids: flag('exclude-tickets')?.split(',').map(ticketRefOpt) as string[] | undefined,
      }, Number(flag('limit') ?? 20), Number(flag('prerequisite-cursor') ?? 0)));
      break;
    }
    case 'link': {
      store.linkTickets(actor(), ticketRef('from'), ticketRef('to'), req('type') as DepType, has('remove') ? 'remove' : 'add');
      out({ linked: !has('remove') });
      break;
    }
    case 'get': {
      const id = ticketRefOpt(flag('ticket') ?? args[0]);
      if (!id) throw new HelmoError('get requires a ticket id');
      if (has('history') && has('trace')) throw new HelmoError('get takes either --history or --trace, not both');
      // The route back to a value a history page elided. It prints the raw
      // string on stdout rather than inside the JSON envelope every other
      // command uses, because the whole point of it is a value too big to
      // put in a response: on stdout the caller can pipe it, slice it or
      // redirect it to a file.
      if (flag('event') !== undefined || flag('field') !== undefined) {
        if (flag('event') === undefined || flag('field') === undefined) throw new HelmoError('get --event and --field are read together: --event names the event, --field the path inside its payload. Both are on the elided marker.');
        const seq = Number(flag('event'));
        if (!Number.isSafeInteger(seq)) throw new HelmoError(`get --event takes an event seq; "${flag('event')}" is not one.`);
        process.stdout.write(store.getEventValue(id, seq, flag('field')!));
        break;
      }
      // The same route for the state side: the whole body, or one field a
      // state response elided. Both print on stdout rather than inside the
      // JSON envelope, for the same reason — the point of them is a value too
      // big to put in a response.
      if (has('body')) {
        process.stdout.write(store.getTicket(id).body);
        break;
      }
      if (flag('state-field') !== undefined) {
        process.stdout.write(store.getStateValue(id, flag('state-field')!));
        break;
      }
      const deps = store.getDeps(id);
      const blockers = deps.outgoing
        .filter((dep) => dep.type === 'blocks')
        .map((dep) => store.getTicket(dep.to_id))
        .filter((ticket) => !['done', 'cancelled'].includes(ticket.status))
        .map((ticket) => ({ id: ticket.id, status: ticket.status, assignee: ticket.assignee, needs_human: ticket.needs_human }));
      // deps as the MCP get returns them: a link changes what a seat can do
      // with the ticket, and Rev's routed-state digest reads them here.
      const ticket = store.getTicket(id);
      if (has('trace')) {
        out({
          id: ticket.id, status: ticket.status, assignee: ticket.assignee,
          action: ticket.action === null ? null : {}, blockers,
          events: store.getEvents(id).map((event) => ({
            seq: event.seq, ts: event.ts, event_type: event.event_type,
            actor: typeof event.actor.generation === 'string' ? { generation: event.actor.generation } : {},
          })),
        });
      } else {
        // The same bounded state and the same bounded page the MCP tool and
        // the API serve, so a caller that moves between surfaces reads one
        // record rather than three. `--body-cursor` continues a long body and
        // `--body` prints it whole; with `--history` both halves share one
        // response budget.
        const extras = {
          deps, depends_on: store.dependsOn(id), last_answer: store.lastAnswer(id),
          agent_chain: store.agentChain(id), product_acceptance: store.productAcceptance(id),
        };
        const request = {
          body_cursor: flag('body-cursor') === undefined ? undefined : Number(flag('body-cursor')),
          body_limit: flag('body-limit') === undefined ? undefined : Number(flag('body-limit')),
          cursor: flag('cursor') === undefined ? undefined : Number(flag('cursor')),
          limit: flag('limit') === undefined ? undefined : Number(flag('limit')),
        };
        if (has('history')) {
          const read = store.getTicketReading(id, extras, request);
          out({ ...read.state, state_reading: read.reading, events: read.events, history_reading: read.history, blockers });
        } else {
          const state = store.getTicketState(id, extras, request);
          out({ ...state.state, state_reading: state.reading });
        }
      }
      break;
    }
    case 'product-complete': {
      out(store.recordProductCompletion(actor(), {
        ticket_id: ticketRef('ticket'),
        artifacts: JSON.parse(req('artifacts')),
        note: req('note'),
        ...(flag('brief-sha256') !== undefined ? { brief_sha256: flag('brief-sha256')! } : {}),
        ...(flag('owner-assurance') ? { owner_assurance: JSON.parse(flag('owner-assurance')!) } : {}),
      }));
      break;
    }
    case 'acceptance-verdict': {
      out(store.recordAcceptanceVerdict(actor(), {
        ticket_id: ticketRef('ticket'),
        refs: JSON.parse(req('refs')),
        verdict: req('verdict') as 'pass' | 'fail',
        note: req('note'),
        ...(flag('brief-sha256') !== undefined ? { brief_sha256: flag('brief-sha256')! } : {}),
        ...(flag('review-activity') !== undefined ? { review_activity: JSON.parse(flag('review-activity')!) } : {}),
      }));
      break;
    }
    case 'request-focused-fix': {
      out(store.requestFocusedFix(actor(), {
        ticket_id: ticketRef('ticket'),
        completion_seq: Number(req('completion-seq')),
        changes: req('changes'),
      }));
      break;
    }
    case 'acceptance-check': {
      const acceptance = store.productAcceptance(ticketRef('ticket'), flag('refs') ? JSON.parse(flag('refs')!) : undefined);
      out(acceptance);
      if (acceptance.state !== 'accepted') process.exitCode = 1;
      break;
    }
    case 'acceptance-holds': {
      // The question a publication gate has and `acceptance-check` cannot
      // answer: not "is this ticket accepted" but "is anything still holding
      // a verdict on these commits". Exit 0 means nothing is, so a
      // release script can read it the way it reads acceptance-check.
      const holds = store.unresolvedCompletions({
        repo: flag('repo'),
        refs: flag('refs') ? JSON.parse(flag('refs')!) : undefined,
      });
      out({ holds });
      if (holds.length) process.exitCode = 1;
      break;
    }
    case 'acceptance-coverage': {
      // The other half of the gate's question: not "what is holding these
      // commits" but "who has cleared them, and which carry no completion at
      // all". Exit 0 whatever it finds — how many reviews a
      // destination requires is the caller's policy, and an exit code here
      // would be this store answering it.
      out({ coverage: store.acceptanceCoverage(JSON.parse(req('refs'))) });
      break;
    }
    case 'release-handoff': {
      const record = JSON.parse(req('record')) as Record<string, unknown>;
      out(store.recordReleaseHandoff(actor(), {
        ...record,
        ticket_id: ticketRef('ticket'),
      } as ReleaseHandoffInput));
      break;
    }
    case 'leader': {
      // Which agent directs this installation's backlog. Bare, it
      // reports the leader; --actor-name names one and --off clears it.
      if (has('off') && flag('actor-name')) throw new HelmoError('leader takes --actor-name or --off, not both.');
      const leader = has('off') ? store.setLeaderActor(actor(), null)
        : flag('actor-name') ? store.setLeaderActor(actor(), flag('actor-name')!)
        : store.leaderActor();
      // Who set the standing value, so reading the setting answers the
      // question an operator actually has about it.
      out({ leader, set_by: store.settingProvenance('leader') });
      break;
    }
    case 'self-triage': {
      // Whether filers wait for a second seat's touch. Bare, it
      // reports; --off lifts the rule installation-wide and --on restores it.
      if (has('off') && has('on')) throw new HelmoError('self-triage takes --on or --off, not both.');
      const on = has('off') ? store.setSelfTriage(actor(), false)
        : has('on') ? store.setSelfTriage(actor(), true)
        : store.selfTriage();
      out({ self_triage: on ? 'on' : 'off', set_by: store.settingProvenance('self_triage') });
      break;
    }
    case 'dispatch-roadmap-ready': {
      const controller = actor();
      if (controller.kind !== 'orchestrator' || controller.name !== 'runtime-watch' || controller.session || controller.generation) {
        throw new HelmoError('Only the local Runtime controller can dispatch a queued project.');
      }
      // The active delivery scope already names Roadmap for older installs.
      // Otherwise require an explicitly named or deed-bound Roadmap.
      const scope = store.deliveryScope();
      if (scope?.error) throw new HelmoError(scope.error);
      if (!scope && !process.env.ROADMAP_HOME && !process.env.ROADMAP_DB && !process.env.HELMO_BINDING) {
        out({ dispatched: null });
        break;
      }
      const { requireInstallation: requireRoadmap } = await import('../../roadmap/dist/install.js');
      const { Store: RoadmapStore } = await import('../../roadmap/dist/store.js');
      const env = scope && !process.env.ROADMAP_HOME && !process.env.ROADMAP_DB && !process.env.HELMO_BINDING
        ? { ...process.env, ROADMAP_DB: scope.roadmap_db } : process.env;
      const roadmapInstallation = requireRoadmap(env, (message) => { throw new HelmoError(message); });
      if (scope && scope.roadmap_db !== roadmapInstallation.db) {
        throw new HelmoError('Runtime Roadmap does not match Work delivery scope.');
      }
      const lane = req('lane'), lead = req('lead'), slot = flag('slot'), generation = flag('generation');
      if (generation && !slot) throw new HelmoError('A launch generation needs its exact current ticket.');
      const worker = req('worker'), seat = req('seat'), workstream = req('workstream');
      const leadStream = req('lead-stream'), leadLane = flag('lead-lane');
      const roadmap = new RoadmapStore(roadmapInstallation.db, roadmapInstallation);
      try {
        out({ dispatched: roadmap.dispatchReady(lane, lead, slot ?? null, (project, go) =>
          store.composeReadyProject(controller, { project, go, lane, worker, seat, workstream,
            lead, leadStream, leadLane, slot, generation }),
          (project) => [seat, lead].some((name) => store.projectInMeeting(name, project))) });
      } finally { roadmap.close(); }
      break;
    }
    case 'delivery-scope': {
      // Which roadmap's Ship Next bounds autonomous work. Bare, it
      // reports the scope as a worker would see it now; --roadmap-db points the
      // store at a roadmap and --off removes the bound.
      if (has('off') && flag('roadmap-db')) throw new HelmoError('delivery-scope takes --roadmap-db or --off, not both.');
      const scope = has('off') ? store.setDeliveryScope(actor(), null)
        : flag('roadmap-db') ? store.setDeliveryScope(actor(), flag('roadmap-db')!)
        : store.deliveryScope();
      out({ delivery_scope: scope });
      break;
    }
    case 'observe-lane-gap':
    case 'wake-initiative-reviews': {
      const gap = cmd === 'observe-lane-gap';
      const controller = actor();
      if (controller.kind !== 'orchestrator' || controller.name !== 'runtime-watch' || controller.session || controller.generation) {
        throw new HelmoError('Only the local Runtime controller can dispatch Roadmap assignments.');
      }
      // The active delivery scope already names Roadmap for older installs.
      // Otherwise require an explicitly named or deed-bound Roadmap.
      const scope = store.deliveryScope();
      if (scope?.error) throw new HelmoError(scope.error);
      if (!scope && !process.env.ROADMAP_HOME && !process.env.ROADMAP_DB && !process.env.HELMO_BINDING) {
        out(gap ? { ticket: null } : { dispatched: [] });
        break;
      }
      const { requireInstallation: requireRoadmap } = await import('../../roadmap/dist/install.js');
      const { Store: RoadmapStore } = await import('../../roadmap/dist/store.js');
      const env = scope && !process.env.ROADMAP_HOME && !process.env.ROADMAP_DB && !process.env.HELMO_BINDING
        ? { ...process.env, ROADMAP_DB: scope.roadmap_db } : process.env;
      const roadmapInstallation = requireRoadmap(env, (message) => { throw new HelmoError(message); });
      if (scope && scope.roadmap_db !== roadmapInstallation.db) {
        throw new HelmoError('Runtime Roadmap does not match Work delivery scope.');
      }
      const lead = req('lead'), leadStream = req('lead-stream'), leadLane = flag('lead-lane');
      const roadmap = new RoadmapStore(roadmapInstallation.db, roadmapInstallation);
      try {
        if (gap) {
          const lane = req('lane');
          const rawRoutes = flag('routes');
          const routes = rawRoutes === undefined ? undefined : JSON.parse(rawRoutes);
          if (rawRoutes !== undefined && (!Array.isArray(routes) || !routes.length || routes.some((route) =>
            typeof route?.seat !== 'string' || !route.seat || typeof route?.workstream !== 'string' || !route.workstream))) {
            throw new HelmoError('--routes needs a nonempty JSON array of seat and workstream pairs.');
          }
          out({ ticket: roadmap.observeLaneApproval(lane, (approvalWaiting) =>
            store.observeLaneGap(controller, { lane, approvalWaiting, busy: has('busy'), lead, leadStream, leadLane, routes })) });
          break;
        }
        out({ dispatched: roadmap.dispatchActiveReviews((project, activeSince) =>
          store.wakeInitiativeReview(controller, { project, activeSince, lead, leadStream, leadLane })) });
      } finally {
        roadmap.close();
      }
      break;
    }
    case 'launch-admit': {
      out(store.launchAdmission(req('workstream'), req('assignee'), req('launch-id')));
      break;
    }
    case 'ended-claim-reconcile': {
      const record = JSON.parse(req('record'));
      out(store.reconcileEndedClaim(actor(), { ...record, ticket_id: ticketRef('ticket') }));
      break;
    }
    case 'launch-claim': {
      out(store.launchClaim(actor(), req('workstream'), req('assignee'), req('launch-id'), flag('project'), flag('tickets')?.split(','), flag('exclude-tickets')?.split(','), flag('lane')));
      break;
    }
    case 'missing-claim-inspect': {
      out(store.inspectMissingClaim(ticketRef('ticket'), req('session'), req('generation')));
      break;
    }
    case 'missing-claim-reconcile': {
      const record = JSON.parse(req('record'));
      out(store.reconcileMissingClaim(actor(), { ...record, ticket_id: ticketRef('ticket') }));
      break;
    }
    case 'launch-receipt': {
      out(store.launchReceipt(req('admission-id'), req('launch-id')));
      break;
    }
    case 'launch-revalidate': {
      out(store.revalidateLaunch(req('admission-id'), req('launch-id')));
      break;
    }
    case 'launch-quarantine': {
      out(store.quarantineLaunch(req('admission-id'), req('launch-id'), req('reason')));
      break;
    }
    case 'workflow-install': {
      const after = flag('after');
      out(store.administerWorkflow(workflowAdministrator(), { op: 'install', definition: jsonFile('file') as never, ...(after !== undefined ? { after } : {}) }));
      break;
    }
    case 'workflow-run-start': {
      out(store.administerWorkflow(workflowAdministrator(), { op: 'run_start', run_id: req('run'), workflow_id: req('workflow'), revision: req('revision') }));
      break;
    }
    case 'workflow-attempt-create': {
      out(store.administerWorkflow(workflowAdministrator(), { op: 'attempt_create', attempt_id: req('attempt'), run_id: req('run'), stage_id: req('stage') }));
      break;
    }
    case 'workflow-manifest-add': {
      out(store.administerWorkflow(workflowAdministrator(), { op: 'manifest_add', manifest: jsonFile('file') as never }));
      break;
    }
    case 'workflow-requirement-add': {
      out(store.administerWorkflow(workflowAdministrator(), { op: 'requirement_add', requirement: jsonFile('file') as never }));
      break;
    }
    case 'workflow-outcome': {
      out(store.administerWorkflow(workflowAdministrator(), { op: 'outcome', attempt_id: req('attempt'), outcome: req('outcome') as never }));
      break;
    }
    case 'workflow-retry': {
      out(store.administerWorkflow(workflowAdministrator(), { op: 'retry', attempt_id: req('attempt'), from_attempt_id: req('from'), diagnosis_manifest_id: req('diagnosis'), change_manifest_id: req('change') }));
      break;
    }
    case 'workflow-cancel': {
      const admin = workflowAdministrator();
      if (!!flag('attempt') === !!flag('run')) throw new HelmoError('workflow-cancel takes exactly one of --attempt or --run.');
      out(store.administerWorkflow(admin, flag('attempt')
        ? { op: 'cancel_attempt', attempt_id: flag('attempt')!, reason: req('reason') }
        : { op: 'cancel_run', run_id: flag('run')!, reason: req('reason') }));
      break;
    }
    case 'workflow-show': {
      out(store.workflowState({ run_id: flag('run'), workflow_id: flag('workflow') }));
      break;
    }
    case 'create': {
      const t = store.createTicket(actor(), {
        title: req('title'),
        body: req('body'),
        workstream: req('workstream'),
        type: req('type'),
        priority: flag('priority') !== undefined ? Number(flag('priority')) : undefined,
        status: (flag('status') as 'open' | 'in_progress') ?? undefined,
        assignee: flag('assignee'),
        deps: flag('dep') ? [{ to: ticketRef('dep'), type: (flag('dep-type') as DepType) ?? 'relates' }] : undefined,
        schedule: flag('schedule'),
        not_before: flag('not-before'),
        needs_human: flag('needs-human'),
        sitting_with: flag('sitting-with'),
        lane: flag('lane'),
        workflow_attempt_id: flag('workflow-attempt'),
        project: flag('project'),
      });
      out({ id: t.id });
      break;
    }
    case 'update': {
      const bodyOld = flag('body-old');
      const bodyNew = flag('body-new');
      if ((bodyOld === undefined) !== (bodyNew === undefined)) {
        throw new HelmoError('--body-old and --body-new must be passed together.');
      }
      // Paired at the door, like the body anchors: a value this CLI reads from
      // the next argv slot is indistinguishable from an absent flag, and half
      // an account would otherwise be dropped silently.
      const category = flag('completion-category');
      const summary = flag('completion-summary');
      if ((category === undefined) !== (summary === undefined)) {
        throw new HelmoError('--completion-category and --completion-summary must be passed together: a category with no summary says nothing about what the work produced.');
      }
      const { ticket, warnings } = store.updateTicket(actor(), {
        ticket_id: ticketRef('ticket'),
        note: req('note'),
        status: flag('status') as never,
        evidence: flag('evidence-ref')
          ? [{ kind: (flag('evidence-kind') as never) ?? 'other', ref: flag('evidence-ref')!, ...(flag('evidence-role') ? { role: flag('evidence-role') as never } : {}) }]
          : undefined,
        confidence: flag('confidence') as never,
        uncertainty_note: flag('uncertainty-note'),
        blast_radius: flag('blast-radius') as never,
        tokens: flag('tokens') !== undefined ? Number(flag('tokens')) : undefined,
        cost_usd: flag('cost-usd') !== undefined ? Number(flag('cost-usd')) : undefined,
        handoff_to: flag('handoff-to'),
        not_before: flag('not-before'),
        lane: flag('lane'),
        needs_human: has('no-needs-human') ? false : flag('needs-human'),
        sitting_with: flag('sitting-with'),
        takeover: has('takeover') ? true : undefined,
        body_append: flag('body-append'),
        body_patch: bodyOld === undefined ? undefined : { old: bodyOld, new: bodyNew! },
        completion_account: category === undefined ? undefined : { category: category as never, summary: summary! },
        // One flag carrying the whole brief as JSON rather than five flags
        // and three repeatable list flags: it replaces as a unit, so a
        // half-stated brief is a wrong current record, and shell quoting is
        // not the place to discover that. `--brief null` removes it.
        obstacle: flag('obstacle') === undefined ? undefined : JSON.parse(flag('obstacle')!),
        capacity_hold: flag('capacity-hold') === undefined ? undefined : JSON.parse(flag('capacity-hold')!),
        brief: flag('brief') === undefined ? undefined : (flag('brief') === 'null' ? null : JSON.parse(flag('brief')!)),
      });
      out({ id: ticket.id, status: ticket.status, warnings });
      break;
    }
    case 'return': {
      const t = store.returnToHuman(actor(), ticketRef('ticket'), {
        situation: req('situation'),
        question: req('question'),
        // Optional, like the tool: a recommendation that stands on its
        // own is the normal ask, not a degenerate one.
        options: flag('options') ? JSON.parse(flag('options') as string) : [],
        recommendation: req('recommendation'),
        why_not_act: flag('why-not-act') ?? '',
        if_unanswered: flag('if-unanswered'),
        resume_to_owner: has('resume-to-owner'),
      });
      out({ id: t.id, status: t.status });
      break;
    }
    case 'action': {
      const t = store.requestAction(actor(), ticketRef('ticket'), {
        situation: req('situation'),
        action: req('action'),
        why_human: req('why-human'),
        if_unanswered: flag('if-unanswered'),
        resume_to_owner: has('resume-to-owner'),
      });
      out({ id: t.id, status: t.status });
      break;
    }
    case 'action-report': {
      const t = store.reportAction(actor(), ticketRef('ticket'), { did: req('did') });
      out({ id: t.id, status: t.status });
      break;
    }
    default:
      console.error(`usage: helmo-cli <command> [flags]
  wake-check     --workstream W --assignee A --since-seq N [--lane L | --no-lane]
                 [--initiative-review-lead A] (read-only harness poll; a lane narrows it to what launch-claim with that lane could take)
  meeting-start  [--projects R-1,R-2] [--tickets H-1,H-2] [--topic SLUG] [--seconds N]
  meeting-close  --meeting ID --handoff NOTE
  meeting-check  --seat A --project R-1                       (is this initiative marked for the seat?)
  seat-check     --assignee A                                  (in_progress holds in a name + claiming actor; rev's same-seat guard)
  leader         [--actor-name A | --off]                      (report, name or clear the installation leader, whose own filings skip self-triage)
  self-triage    [--on | --off]                                (report or set the installation's self-triage rule; on by default)
  observe-lane-gap --lane L --lead A --lead-stream W [--lead-lane L] [--busy] [--routes JSON]
  wake-initiative-reviews --lead A --lead-stream W [--lead-lane L] (Runtime only)
  delivery-scope [--roadmap-db PATH | --off]                   (which roadmap's Ship Next bounds autonomous work; bare, it reports the bound a worker sees now)
  dispatch-roadmap-ready --lane L --worker SESSION --seat A --workstream W --lead A --lead-stream W
                 [--lead-lane L] [--slot H-n [--generation ID]] (Runtime only: recheck capacity and dispatch the next lane go)
  launch-admit   --workstream W --assignee A --launch-id ID     (atomic next-candidate workflow admission; read-only for ordinary tickets)
  launch-claim   --workstream W --assignee A --launch-id ID [--project P] [--tickets H-1,H-2 | --exclude-tickets H-3] [--lane L] (same admission AND an exclusive claim, written by the worker itself; --tickets is an exact allowlist, --exclude-tickets its complement; --lane takes only that lane's tickets, and without it only lane-null ones)
  missing-claim-inspect --ticket ID --session SESSION --generation ID (read-only exact checkpoint-strand eligibility and comparison token)
  missing-claim-reconcile --ticket ID --record JSON (Runtime evidence required; reopens only an unchanged ordinary checkpoint strand)
  ended-claim-reconcile --ticket ID --record JSON (Runtime evidence required; releases a STOPped worker's unchanged claim with an explicit STOP obstacle)
  launch-receipt --admission-id ID --launch-id ID                (read exact immutable launch authority and captured evidence)
  launch-revalidate --admission-id ID --launch-id ID             (atomically fail closed unless captured authority still stands)
  launch-quarantine --admission-id ID --launch-id ID --reason R  (idempotently quarantine one interrupted or invalid launch)
  workflow-install --file DEF.json [--after REV]               (installation administrator only, from HELMO_ACTOR, outside Rev; see WORKFLOW-ADMIN.md. A new revision names the current one with --after)
  workflow-run-start --run ID --workflow W --revision R        (a run pinned to that exact revision)
  workflow-attempt-create --attempt ID --run RUN --stage S     (a stage's first attempt; later ones come only from workflow-retry)
  workflow-manifest-add --file M.json                          (an immutable manifest on an attempt)
  workflow-requirement-add --file R.json                       (a requirement on its run's exact revision)
  workflow-outcome --attempt ID --outcome advanced|rejected|aborted_quarantined
  workflow-retry --attempt NEW --from OLD --diagnosis M --change M (evidence-bound successor of a rejected or cancelled attempt)
  workflow-cancel --attempt ID | --run ID --reason R           (every workflow-* write replays idempotently and refuses a changed request)
  workflow-show  --run ID | --workflow W                       (read-only state, attempts and administration history)
  purge-orphan   --ticket H-n --confirm                          (remove a row with NO events — a write that came from outside)
  actor-activity --name A --since-seq N [--session S] [--advancing] (did this actor/session write events?)
  actor-tickets  --name A --since-seq N [--session S]          (which tickets, most-touched first)
  actor-spend    --name A --since-seq N [--session S]          (self-reported spend in the window, total + by_ticket)
  record-spend   --ticket H-n [--tokens N] [--cost-usd X --cost-basis provider_reported_metered|api_equivalent_estimate|legacy_mixed_unknown] --note N
  list           [--ready [--launchable]] [--all-assignees] [--status S] [--workstream W] [--assignee A] [--lane L|--no-lane] [--project P] [--tickets IDS] [--exclude-tickets IDS] [--limit N]
  explain        --ticket H-n [--limit N] [--prerequisite-cursor N] [--workstream W] [--lane L | --no-lane] [--project P] [--tickets H-n,H-m] [--exclude-tickets H-x]
  link           --from H-n --to H-m --type depends_on|blocks|parent|discovered_from|relates [--remove]
  get            <ticket-id> | --ticket H-n  [--body-cursor N] [--body-limit N] [--history [--cursor N] [--limit N]] | --trace
                 (the same bounded state the MCP tool and the API serve; --history adds a page of the event log, newest first, both under one response budget. --trace is the thin event-shape read instead)
                 --body | --state-field PATH | --event SEQ --field PATH   (one value whole on stdout, where no response budget applies; PATH and SEQ are on the elided marker that withheld it)
  action         --ticket H-n --situation S --action A --why-human W [--if-unanswered C] [--resume-to-owner]
  action-report  --ticket H-n --did D
  product-complete --ticket H-n --artifacts '[{"ref":"repo@<40hex>","author":"name"}]' --note N [--owner-assurance '{"checks":["…"],"direction":{"decided_by":"…","source":"H-n","quote":"…"}}'] [--brief-sha256 DIGEST]
                                                            (--owner-assurance is the owner's own statement where the independent review has been retired: it reads as owner_assured, never as accepted, and is refused whole if any field is missing)
  acceptance-verdict --ticket H-n --refs '["repo@<40hex>"]' --verdict pass|fail --note N [--brief-sha256 DIGEST] [--review-activity JSON]
  request-focused-fix --ticket H-n --completion-seq N --changes TEXT (keep the last accepted version and name the passages or behaviors to change)
  acceptance-check --ticket H-n [--refs '["repo@<40hex>"]'] (exit 0 only for INDEPENDENT acceptance of that manifest: owner_assured exits 1 like every other non-accepted state, because whether an owner's own assurance suffices is the caller's policy and an exit code here would answer it)
  acceptance-holds --repo R | --refs '["repo@<40hex>"]'     (the same gate by commit instead of by ticket: completions still pending or failed on those refs, whatever their ticket's status; exit 0 only when none)
  acceptance-coverage --refs '["repo@<40hex>"]'             (who has judged those commits: each ticket whose standing completion names one, its state and each reviewer's own verdict, plus an empty list for a commit nobody offered; always exit 0 — sufficiency is the caller's policy)
  release-handoff --ticket H-n --record '{...}'                (atomic evidence-bound release sitting; publishing handoff tool only)
  answers        --since-seq N [--session S]                    (answers recorded since a cursor, + max_seq; --session dashboard for the sweep's replay)
  verdicts       --since-seq N [--actor A] [--workstream W]     (acceptance verdicts recorded since a cursor, + max_seq; review activity replay)
  hygiene                                                      (deterministic record checks, read-only)
  runtime-friction --launch ID --outcomes JSON           (Runtime only: record bounded local outcomes)
  friction       [--all] [--group K] [[--cursor N] [--limit N] | --issue-draft]
                 (read the JSON inbox or print a whole local Markdown draft for review; sends nothing)
  notices        [--all] [--ticket H-n] [--cursor N] [--limit N]  (the principal's informational notices: those not yet acknowledged, or all with their acknowledgments)
  notice-raise   --ticket H-n --text T [--idempotency-key K]   (tell the principal something they should know; changes nothing on the ticket)
  notice-ack     --notice N-n [--relay-by WHO --relay-where WHERE]  (record that the principal has seen it — never approval; the principal on their own behalf, an attended agent only as a named relay, never a Rev loop)
  hygiene-dispose --check C --ticket H-n --reason R  (stop re-reporting a finding: any check on a TERMINAL ticket, or spend_anomaly on live work, where it holds until the cost grows by half again)
  incident-record --ticket H-n [--stage investigating|mitigated|resolved] [--owner A] [--detected-by agent|automated_check|human [--detected-at ISO]] [--affected S] [--happening-now true|false] [--cause C [--cause-confidence known|suspected|unknown]] [--containment S] [--fix S] [--recovery-ref REF] [--recurrence-ref REF] [--acknowledge] [--remaining '{"account":..,"owner":..}']
  test-result-record --suite NAME --failed N --total N --ref REF  (record one explicitly invoked validation run for History)
                 (one lifecycle event on a type:incident ticket. Opens at investigating with every unnamed field Unknown; mitigated needs containment; resolved needs cause, fix, recovery proof and an owner on every remaining item)
  workstream     --name W                                      (budget, seat, spend-to-date; read-only)
  rename-workstream --from X --to Y --note N   (relabel every ticket incl. closed; one evented rename)
  workstream-set --name W [--budget-usd X] [--seat A | --seat '']   (principal steering; actor kind human/orchestrator only; seat = agent unassigned filings are reserved to)
  create         --title T --body B --workstream W --type TY [--priority P] [--status S] [--assignee A] [--workflow-attempt ID] [--dep H-n --dep-type TY] [--schedule 'every 30m' | '0 0 * * *'] [--not-before 2099-04-01] [--lane L] [--project P] [--needs-human 'what the principal needs to do, in one line' [--sitting-with A]]
  update         --ticket H-n --note N [--status S] [--completion-category C --completion-summary S] [--evidence-kind K --evidence-ref R [--evidence-role result|supporting|review]] [--body-append T | --body-old OLD --body-new NEW] [--confidence C] [--blast-radius B] [--tokens N] [--cost-usd X] [--handoff-to A] [--not-before 2099-04-01 | ''] [--lane L | ''] [--takeover] [--uncertainty-note U]
                 [--brief '{"objective":..,"obligations":[..],"acceptance":[..],"state":..,"blockers":[..]}' | --brief null] [--needs-human 'what the principal needs to do' [--sitting-with A] | --no-needs-human]
                 [--obstacle '{"reason":..,"resume_when":..,"owner":..}' | --obstacle null] [--capacity-hold '{"kind":"pause","reason":..,"provenance":..,"reconsider_when":..}' | --capacity-hold null]
                 --brief is the authoritative current record, written whole or not at all: every field is capped on write and refused rather than truncated, so it is always served whole
                 --status done needs --completion-category and --completion-summary: what the work produced, in your own words
  return         --ticket H-n --situation S --question Q --recommendation R --why-not-act WHY [--options '[{"label":..,"consequence":..}]' (2-3, only for a real choice)] [--if-unanswered U] [--resume-to-owner]
Writes read identity from HELMO_ACTOR env or --actor JSON. Installation from HELMO_HOME (default ~/.helmo) or HELMO_DB naming the store
directly; set both only if they agree. Its name is REV_LABEL when Rev started this process, or HELMO_LABEL, else derived from the home.
Offline store recovery: helmo work backup --help and helmo work restore --help.

Every record command names the installation it used, and the build it loaded, in its JSON. --installation <name|home|db> asserts that target on any command: it refuses
before the store is opened when the environment resolves a different one, and it cannot redirect — move the target with HELMO_HOME/HELMO_DB.
A ticket id may be written bare (H-42, meaning this installation's) or qualified (H-42@<name|home|db>), which asserts which installation the
reference came FROM and is refused here when it names another — ids are minted per installation, so the same H-42 exists in each and means a
different record.`);
      process.exit(cmd ? 1 : 0);
  }
} catch (e) {
  const message = e instanceof HelmoError ? e.message : String(e);
  const denialPrefix = 'workflow_admission_denied ';
  const detail = message.startsWith(denialPrefix) ? JSON.parse(message.slice(denialPrefix.length)) as Record<string, unknown> : undefined;
  console.error(JSON.stringify({
    error: detail ? 'workflow_admission_denied' : message,
    ...(detail ?? {}),
    installation: installationRef(install, store.installationIdentity()),
  }));
  process.exit(1);
} finally {
  store.close();
}

function req(name: string): string {
  const v = flag(name);
  if (v === undefined) throw new HelmoError(`--${name} is required for '${cmd}'`);
  return v;
}
/** A ticket id as it arrives from a caller. A bare `H-42` is this
 *  installation's, as it always was; `H-42@<installation>` asserts which one
 *  it came from, and is refused here — before the store is touched — when it
 *  names another. */
function ticketRef(name: string): string {
  return localRecordRef(req(name), install);
}
function ticketRefOpt(value: string | undefined): string | undefined {
  return value === undefined ? undefined : localRecordRef(value, install);
}
/** Build one incident patch from the flags actually given. A flag left off is
 *  a field left alone, which is why nothing here defaults to a value: writing
 *  `happening_now: false` because `--happening-now` was absent would be the
 *  renderer manufacturing prose, one layer down. */
function incidentPatch(): IncidentPatch {
  const at = new Date().toISOString();
  const known = <T>(value: T): RecordedValue<T> => ({ state: 'known', value, source_ref: 'helmo-cli:incident-record', recorded_at: at });
  const set = <K extends keyof IncidentPatch>(key: K, value: IncidentPatch[K] | undefined) => (value === undefined ? {} : { [key]: value }) as Pick<IncidentPatch, K>;
  const stage = oneOf('stage', ['investigating', 'mitigated', 'resolved'] as const);
  const happening = oneOf('happening-now', ['true', 'false'] as const);
  const by = oneOf('detected-by', ['agent', 'automated_check', 'human'] as const);
  const confidence = oneOf('cause-confidence', ['known', 'suspected', 'unknown'] as const) ?? 'unknown';
  const cause = flag('cause');
  const owner = flag('owner');
  const recovery = flag('recovery-ref');
  const recurrence = flag('recurrence-ref');
  const remaining = flag('remaining');
  const detectedAt = flag('detected-at');
  if (detectedAt !== undefined && !Number.isFinite(Date.parse(detectedAt))) {
    throw new HelmoError(`--detected-at must be an ISO timestamp; got '${detectedAt}'.`);
  }
  return {
    ...set('stage', stage === undefined ? undefined : known(stage)),
    ...set('owner', owner === undefined ? undefined : known(owner)),
    ...set('detection', by === undefined ? undefined : known({ by, happened_at: detectedAt ?? at })),
    ...set('affected', flagKnown('affected', known)),
    ...set('happening_now', happening === undefined ? undefined : known(happening === 'true')),
    ...set('cause', cause === undefined ? undefined : known({ account: cause, confidence })),
    ...set('containment', flagKnown('containment', known)),
    ...set('fix', flagKnown('fix', known)),
    ...set('recovery_evidence', recovery === undefined ? undefined : [known({ ref: recovery })]),
    ...set('recurrence_evidence', recurrence === undefined ? undefined : [known({ ref: recurrence })]),
    // Acknowledging a human report is its own act, recorded against the same
    // incident: until it happens the view says the report is unacknowledged.
    ...set('human_report_acknowledgement', has('acknowledge') ? known({ acknowledged_at: at }) : undefined),
    ...set('remaining_work', remaining === undefined ? undefined : [known(remainingWork(remaining))]),
  };
}

function remainingWork(input: string): { account: string; owner: string } {
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    throw new HelmoError('--remaining must be JSON with non-empty string account and owner fields.');
  }
  if (value === null || Array.isArray(value) || typeof value !== 'object') {
    throw new HelmoError('--remaining must be JSON with non-empty string account and owner fields.');
  }
  const item = value as Record<string, unknown>;
  if (typeof item.account !== 'string' || !item.account.trim() || typeof item.owner !== 'string' || !item.owner.trim()) {
    throw new HelmoError('--remaining must be JSON with non-empty string account and owner fields.');
  }
  return { account: item.account, owner: item.owner };
}

/** A flag whose value has to be one of a fixed set, refused by name rather
 *  than absorbed as some other string the store would then reject further in. */
function oneOf<const T extends readonly string[]>(name: string, allowed: T): T[number] | undefined {
  const value = flag(name);
  if (value === undefined) return undefined;
  if (!allowed.includes(value)) throw new HelmoError(`--${name} must be ${allowed.join(', ')}; got '${value}'.`);
  return value as T[number];
}

function flagKnown(name: string, known: <T>(value: T) => RecordedValue<T>): RecordedValue<string> | undefined {
  const value = flag(name);
  return value === undefined ? undefined : known(value);
}

function actorSafe(): Actor | undefined {
  try {
    return actor();
  } catch {
    return undefined;
  }
}
