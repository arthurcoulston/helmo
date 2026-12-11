// What an unattended Rev loop iteration is not offered, declared once.
//
// H-3933 increment 9c narrowed the served tool catalog for a `rev:`-stamped
// client, and increment 10 found the result backend-only: the server answered
// correctly and no surface said of a seat that two capabilities are withheld
// from it. A surface cannot say it from a list of its own — that is the second
// derivation R-57 exists to remove, one package over — so the declaration
// lives here, beside the predicate the store refuses on, and both the tool
// surface and the Team projection read it.
//
// The runtime cannot import this (R-47 C1: it talks to the work record over a
// process boundary), so the composed app passes the reading in. A runtime-only
// view answers `unknown` rather than guessing, which is the accurate state:
// without the work record there is nothing to ask.
import { revLoopIteration } from './store.js';

/** Bump when what a state MEANS changes, not when a sentence is reworded: a
 *  reading naming the old version is not evidence about a new rule. */
export const LOOP_CAPABILITY_VERSION = 'loop-capabilities/1';

/** The tools withheld from an unattended iteration, with the reason each one
 *  is refused anyway. Names, because the one thing a reader can check against
 *  the served catalog is a name — `buildServer` removes exactly these and
 *  `loop-capabilities.test.ts` asserts the served difference IS this list, so
 *  a tool added here without a registration to match fails loudly rather than
 *  advertising a withholding that does not happen. */
export const UNATTENDED_WITHHELD = [
  {
    tool: 'helmo_meeting_start',
    because: 'only an attended session can mark the work it is deciding with the principal',
  },
  {
    tool: 'helmo_meeting_close',
    because: 'only the attended session that opened a mark can close it with a handoff',
  },
  {
    tool: 'helmo_answer_ticket',
    because: "an answer is the human's decision, and nothing downstream can tell an agent's from his (H-3591, H-3612)",
  },
  {
    tool: 'helmo_set_workstream',
    because: 'steering the stream you draw work from — its budget, or routing it to yourself — is the failure that field exists to prevent',
  },
  {
    tool: 'helmo_acknowledge_notice',
    because: "a notice is the operator's record of what he has seen, cleared only by him or an attended relay naming him",
  },
] as const;

export interface LoopCapabilities {
  /** The bound session identity the reading is about, as the server would see
   *  it. Null is a client that binds none, which is every remote caller. */
  session: string | null;
  /** Whether the work record reads that identity as an unattended iteration.
   *  Read off the server-bound stamp alone: `kind` stays the caller's to
   *  state, and claiming to be an orchestrator is how the answer gate was
   *  shed before H-3612. */
  unattended: boolean;
  withheld: { tool: string; because: string }[];
  derivation: string;
}

/** What this installation's work record withholds from one session identity.
 *
 *  Takes the identity rather than a seat name: the stamp is the whole of what
 *  the server reads, so a caller asking about a seat has to say which identity
 *  that seat's sessions carry, and a surface cannot quietly describe one
 *  identity while the fleet launches another. */
export function loopCapabilities(session: string | null): LoopCapabilities {
  const unattended = revLoopIteration({ session: session ?? undefined });
  return {
    session,
    unattended,
    withheld: unattended ? UNATTENDED_WITHHELD.map((w) => ({ tool: w.tool, because: w.because })) : [],
    derivation: LOOP_CAPABILITY_VERSION,
  };
}
