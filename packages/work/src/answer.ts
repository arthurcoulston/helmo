// The one write route (H-90), on its own so it can be tested: POST /answer
// records one of the answers the pending question itself offers and does
// nothing else. Ratifying the recommendation remains the default path.
//
// It used to also accept a free-text payload — a reasoning field and a
// resume/done/cancelled select, from the form the dashboard used to draw.
// Ward's review of the estate's remote path (H-1053) named that capability
// the defect: the form was gone from the page, but the ROUTE could still
// record arbitrary answers and close or cancel tickets as the operator, now from
// anywhere the shell is reachable. The route therefore accepts only what the
// current card says: ratify, or a letter from its stored closed option set.
import { ask, questionFingerprint } from './presentation.js';
import { Store } from './store.js';
import { Actor, HelmoError } from './types.js';

export const ANSWER_HEADER = 'x-helmo-answer';

export interface AnswerContext {
  /** The human this dashboard answers as; null disables the route entirely. */
  operator: string | null;
  /** The per-boot nonce the page carries (H-145). */
  nonce: string;
  /** Origins this server is reachable at, for the belt-and-braces check. */
  sameOrigin: Set<string>;
  store: Store;
}

export interface AnswerResult {
  code: number;
  body: Record<string, unknown>;
}

export const fail = (code: number, error: string): AnswerResult => ({ code, body: { error } });

/** The gate every write route on this page shares, in one place so a second
 *  route cannot be written with a weaker copy of it (R-42 I13 added one).
 *  Returns the refusal, or null when the caller may proceed.
 *
 *  Browser CSRF gate (H-145). A cross-origin page can send a "simple" POST
 *  without preflight; a custom header and a JSON content-type both force a
 *  preflight, which this server never answers — so the browser never sends
 *  it. Origin is checked when present as belt-and-braces. */
export function refuseUnlessOperatorSameOrigin(
  headers: Record<string, string | string[] | undefined>,
  ctx: AnswerContext,
): AnswerResult | null {
  if (!ctx.operator) return fail(403, 'No operator configured: set HELMO_OPERATOR to enable answering from the dashboard.');
  const h = (k: string) => (Array.isArray(headers[k]) ? headers[k]![0] : headers[k]) ?? '';
  if (!h('content-type').toLowerCase().startsWith('application/json')) return fail(403, 'answers must be application/json');
  if (h('origin') && !ctx.sameOrigin.has(h('origin'))) return fail(403, 'cross-origin answer refused');
  if (h('sec-fetch-site') && h('sec-fetch-site') !== 'same-origin' && h('sec-fetch-site') !== 'none') return fail(403, 'cross-site answer refused');
  if (h(ANSWER_HEADER) !== ctx.nonce) return fail(403, 'missing or stale answer token — reload the dashboard');
  return null;
}

/** Decide what POST /answer does with one request. Pure apart from the store
 *  write, so the refusals can be tested without a socket. */
export function answerRequest(
  headers: Record<string, string | string[] | undefined>,
  body: string,
  ctx: AnswerContext,
): AnswerResult {
  const refused = refuseUnlessOperatorSameOrigin(headers, ctx);
  if (refused) return refused;
  let p: { ticket_id?: unknown; ratify?: unknown; choice?: unknown; question_fingerprint?: unknown };
  try {
    p = JSON.parse(body) as typeof p;
  } catch {
    return fail(400, 'the answer body is not JSON.');
  }
  if (!p || typeof p !== 'object' || Array.isArray(p)) return fail(400, 'the answer body must be a JSON object.');
  const allowed = new Set(['ticket_id', 'ratify', 'choice', 'question_fingerprint']);
  if (Object.keys(p).some((key) => !allowed.has(key))) {
    return fail(400, 'this route accepts only a stored choice or ratification; free text and resolution changes are refused.');
  }
  const ratifying = p.ratify === true && p.choice === undefined;
  const choosing = p.ratify === undefined && typeof p.choice === 'string' && p.choice.length > 0;
  if (!ratifying && !choosing) {
    return fail(400, 'send exactly one answer: ratify: true, or choice: the letter of an offered option.');
  }
  if (typeof p.ticket_id !== 'string' || !p.ticket_id.trim()) return fail(400, 'ticket_id is required.');
  if (typeof p.question_fingerprint !== 'string' || !p.question_fingerprint.trim()) {
    return fail(400, 'question_fingerprint is required — it says which question is being answered.');
  }
  try {
    const pending = ctx.store.getTicket(p.ticket_id);
    const presented = pending.question ? ask(pending.question) : null;
    const recommendation = pending.question?.recommendation?.trim();
    if (!recommendation) return fail(400, 'the ticket has no pending recommendation to ratify.');
    // Checked here for a plain message, and again inside the write
    // transaction, which is the check that actually holds (H-1053).
    if (questionFingerprint(pending.question!) !== p.question_fingerprint) {
      return fail(409, 'the question on screen is not the one on the ticket now — reload and read it again.');
    }
    const selected = choosing ? presented?.options?.find((option) => option.letter === p.choice) : undefined;
    if (choosing && !selected) return fail(400, `the pending question does not offer choice ${JSON.stringify(p.choice)}.`);
    // Non-null by the gate above, which refuses every request when no
    // operator is configured.
    const actor: Actor = { name: ctx.operator!, kind: 'human', session: 'dashboard' };
    const t = ctx.store.answerTicket(
      actor,
      p.ticket_id,
      selected
        ? { answer: `Selected ${selected.letter} (${selected.label}) from the dashboard`, chosen_option: selected.label, resolution: 'resume' }
        : { answer: 'Ratified from the dashboard', chosen_option: recommendation, resolution: 'resume' },
      p.question_fingerprint,
    );
    return { code: 200, body: { ok: true, id: t.id, status: t.status } };
  } catch (e) {
    return fail(e instanceof HelmoError ? 400 : 500, e instanceof Error ? e.message : String(e));
  }
}
