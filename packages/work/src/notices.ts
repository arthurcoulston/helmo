import { HelmoError, type Actor } from './types.js';
import type { Known } from './friction.js';

// Operator notices (R-71, H-2526): something an agent wants the operator to KNOW,
// pinned to a ticket and kept in front of him until he says he has seen it.
//
// Three things it is not, and the code keeps them apart by shape:
//
// - Not a request. Nothing waits on it: raising or acknowledging one changes
//   no claim, readiness, hold, completion or approval, and acknowledged means
//   SEEN, never approved. A decision or an action is helmo_return_to_human or
//   helmo_request_action, and it is drawn under Awaiting you, not here.
// - Not the retired standing notice (H-1126). That was one hand-maintained
//   line of priority every agent read on every queue pass. This is many
//   one-off facts, each with its own ticket and author, read by the operator
//   only, and each cleared by him rather than left to drift.
// - Not harness friction (H-2523). Friction is read by the harness owner and
//   disposed of by triage; a notice is read by the operator and only he, or a relay
//   that names him, can clear it.
//
// Raises and acknowledgments live in their own append-only tables and append
// no event, for the reason friction does: the event seq is Rev's wake signal,
// and telling the operator something must not wake a worker. They are outside the
// ticket's state entirely, which is why a notice outlives the ticket closing.

export const NOTICE_TEXT_MAX = 600;
export const NOTICE_RELAY_MAX = 300;
/** One launch raises at most this many: a loop raising notice after notice is
 *  itself the thing to tell him, and the store says so rather than filling his
 *  page. */
export const NOTICE_PER_LAUNCH = 10;
export const NOTICE_PAGE = 20;
export const NOTICE_PAGE_MAX = 50;

export interface NoticeRaiseInput {
  ticket_id: string;
  text: string;
  idempotency_key?: string;
}

/** Who an attended agent is relaying, and where they said it. Both are
 *  required: an acknowledgment an agent records without naming whose it is
 *  would be the agent clearing his page for him. */
export interface NoticeRelay {
  acknowledged_by: string;
  where: string;
}

export interface NoticeActor {
  name: string;
  kind: string;
  model?: string;
  version?: string;
  session?: string;
}

export interface NoticeAcknowledgment {
  /** The person who saw it. The writer's own name when a human writes. */
  acknowledged_by: string;
  /** Who wrote the acknowledgment, exactly as the store received them. */
  actor: NoticeActor;
  /** Present only when an agent or orchestrator recorded it for someone. */
  relay: NoticeRelay | null;
  relayed_by_agent: boolean;
  at: string;
}

export interface OperatorNotice {
  id: string;
  ticket_id: string;
  text: string;
  raised_by: NoticeActor;
  launch: Known<string>;
  raised_at: string;
  acknowledged: NoticeAcknowledgment | null;
}

export function noticeActor(actor: Actor): NoticeActor {
  return {
    name: actor.name, kind: actor.kind,
    ...(actor.model ? { model: actor.model } : {}),
    ...(actor.version ? { version: actor.version } : {}),
    ...(actor.session ? { session: actor.session } : {}),
  };
}

/** `N-12` or `12` to the row number; anything else is refused by name. */
export function noticeNumber(id: string): number {
  const m = /^(?:N-)?(\d+)$/.exec(id?.trim() ?? '');
  if (!m) throw new HelmoError(`"${id}" is not a notice id. Notice ids look like N-12.`);
  return Number(m[1]);
}

/** Who may clear a notice, decided in one place.
 *
 *  A Rev loop iteration never may, whatever kind it states: the `rev:` stamp is
 *  server-bound and `kind` is the caller's to say (H-3612). A human writes his
 *  own acknowledgment. An attended agent or orchestrator may record one only as
 *  a relay that names the person and where they said it, and it is disclosed
 *  as a relay on every read. */
export function acknowledgmentAuthority(actor: Actor, relay: NoticeRelay | undefined, loop: boolean): { acknowledged_by: string; relay: NoticeRelay | null } {
  if (loop) {
    throw new HelmoError('notice_ack_refused: an unattended Rev loop iteration cannot acknowledge a notice. It is the operator\'s record of what he has seen; it clears when he, or an attended session relaying him by name, acknowledges it. Nothing was written.');
  }
  if (actor.kind === 'human') {
    if (relay) throw new HelmoError('notice_ack_refused: a human acknowledges as himself; relay is for an agent recording someone else\'s acknowledgment. Nothing was written.');
    return { acknowledged_by: actor.name, relay: null };
  }
  const by = relay?.acknowledged_by?.trim() ?? '';
  const where = relay?.where?.trim() ?? '';
  if (!by || !where) {
    throw new HelmoError(`notice_ack_refused: ${actor.kind} "${actor.name}" cannot acknowledge a notice on its own account. Only the operator clears his notices; to relay his acknowledgment, pass relay: {acknowledged_by: who said it, where: the chat, meeting or message it was said in}. Nothing was written.`);
  }
  if (by.length > NOTICE_RELAY_MAX || where.length > NOTICE_RELAY_MAX) {
    throw new HelmoError(`relay fields are limited to ${NOTICE_RELAY_MAX} characters each — a name and a place, not a transcript.`);
  }
  return { acknowledged_by: by, relay: { acknowledged_by: by, where } };
}
