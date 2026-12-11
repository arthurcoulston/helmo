import { HelmoError } from './types.js';
import type { Actor, ProductCompletion, ReviewActivity, ReviewBasis, ReviewJudgmentReason } from './types.js';

export const BRIEF_SHA256 = /^[0-9a-f]{64}$/;
export const REVIEW_ACTION_MAX = 12;
export const REVIEW_REF_MAX = 300;

export function briefDigest(value: unknown): string | undefined {
  if (value === undefined) return;
  if (typeof value !== 'string' || !BRIEF_SHA256.test(value)) {
    throw new HelmoError('brief_sha256 must be the lowercase SHA-256 of the exact brief used.');
  }
  return value;
}

export function authorReviewBasis(value: unknown): ReviewBasis | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some((k) => k !== 'model' && k !== 'brief_sha256')) {
    throw new HelmoError('author_context takes only model and brief_sha256.');
  }
  const input = value as Record<string, unknown>;
  const digest = briefDigest(input.brief_sha256);
  if (typeof input.model !== 'string' || !input.model.trim() || input.model.length > 200 || !digest) {
    throw new HelmoError('author_context needs the actual author model and exact brief digest.');
  }
  return { model: input.model.trim(), brief_sha256: digest };
}

// References only, not tool arguments, full commands, output or transcripts.
// Web references deliberately exclude userinfo, query strings and fragments.
function reference(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > REVIEW_REF_MAX || /[\s\p{Cc}]/u.test(value)) return false;
  if (/^work-event:[1-9][0-9]*$/.test(value)) return true;
  if (/^[\w.-]+@[0-9a-f]{40}(?::[\w./-]+)?$/.test(value)) return !value.split(/[/:]/).includes('..');
  if (!/^https?:\/\/[^?#\\]+$/.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch { return false; }
}

export function reviewActivity(value: unknown): ReviewActivity | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some((k) => k !== 'elapsed_ms' && k !== 'actions')) {
    throw new HelmoError('review_activity takes only measured elapsed_ms and action references.');
  }
  const { elapsed_ms, actions } = value as Record<string, unknown>;
  if (elapsed_ms !== undefined && (typeof elapsed_ms !== 'number' || !Number.isSafeInteger(elapsed_ms) || elapsed_ms < 0)) {
    throw new HelmoError('review_activity.elapsed_ms must be a measured non-negative integer.');
  }
  if (actions !== undefined && (!Array.isArray(actions) || actions.length > REVIEW_ACTION_MAX)) {
    throw new HelmoError(`review_activity.actions must list at most ${REVIEW_ACTION_MAX} references.`);
  }
  if (elapsed_ms === undefined && actions === undefined) {
    throw new HelmoError('Omit review_activity when neither elapsed time nor actions were recorded.');
  }
  const clean = actions?.map((action: unknown) => {
    if (!action || typeof action !== 'object' || Array.isArray(action)
        || Object.keys(action).some((k) => k !== 'kind' && k !== 'ref')) {
      throw new HelmoError('A review action takes only kind and ref, never tool payloads.');
    }
    const { kind, ref } = action as Record<string, unknown>;
    if ((kind !== 'opened' && kind !== 'ran') || !reference(ref)) {
      throw new HelmoError('A review action needs opened or ran and a safe reference: commit/path, Work event, or web URL without credentials, query, or fragment.');
    }
    return { kind, ref } as const;
  });
  return { source: 'reviewer_reported', ...(elapsed_ms !== undefined ? { elapsed_ms } : {}), ...(clean ? { actions: clean } : {}) };
}

export function judgmentReason(completion: ProductCompletion, reviewer: Actor, digest?: string): ReviewJudgmentReason | undefined {
  const offer = completion.brief_sha256 && completion.actor.model
    ? [{ model: completion.actor.model, brief_sha256: completion.brief_sha256 }] : [];
  const recordedAuthors = [...offer, ...completion.artifacts.flatMap((a) => a.author_context ? [a.author_context] : [])];
  const sameModel = recordedAuthors.filter((a) => a.model === reviewer.model);
  if (!sameModel.length) return;
  if (!digest) return 'review_brief_unrecorded';
  if (sameModel.some((a) => a.brief_sha256 === digest)) return 'shared_review_context';
}
