// The third write route on the dashboard: POST /seen records that the operator
// has seen an informational notice (R-71, H-2526).
//
// Its own route, for the reason /acted is not a branch of /answer: a notice
// asks nothing, and the click on it must not be able to say anything but "I
// have seen this". The payload is a notice id and `seen: true`. It carries no
// ticket, no answer, no resolution and no free text, so nothing this route
// accepts can approve, resume or close work. A notice never changes once
// raised, so the id alone says which one is on screen; no fingerprint is
// needed to keep a stale card from acknowledging a different notice.
import { fail, refuseUnlessOperatorSameOrigin, AnswerContext, AnswerResult } from './answer.js';
import { Actor, HelmoError } from './types.js';

export function seenRequest(
  headers: Record<string, string | string[] | undefined>,
  body: string,
  ctx: AnswerContext,
): AnswerResult {
  const refused = refuseUnlessOperatorSameOrigin(headers, ctx);
  if (refused) return refused;
  let p: { notice_id?: unknown; seen?: unknown };
  try {
    p = JSON.parse(body) as typeof p;
  } catch {
    return fail(400, 'the body is not JSON.');
  }
  if (!p || typeof p !== 'object' || Array.isArray(p)) return fail(400, 'the body must be a JSON object.');
  const allowed = new Set(['notice_id', 'seen']);
  if (Object.keys(p).some((key) => !allowed.has(key))) {
    return fail(400, 'this route records only that a notice was seen; answers, approvals, free text and ticket changes are refused.');
  }
  if (p.seen !== true) return fail(400, 'send seen: true — this route records that the notice was seen, and nothing else.');
  if (typeof p.notice_id !== 'string' || !p.notice_id.trim()) return fail(400, 'notice_id is required.');
  try {
    // Non-null by the gate above, which refuses every request when no
    // operator is configured.
    const actor: Actor = { name: ctx.operator!, kind: 'human', session: 'dashboard' };
    const r = ctx.store.acknowledgeNotice(actor, { notice_id: p.notice_id });
    return { code: 200, body: { ok: true, id: r.notice.id, replayed: r.replayed } };
  } catch (e) {
    return fail(e instanceof HelmoError ? 400 : 500, e instanceof Error ? e.message : String(e));
  }
}
