// Whether a run actually received what the required-context contract demanded
// of it — the receipt half of R-57, kept deliberately apart from the policy
// half in `required-context.ts`.
//
// `contract()` says what a seat is REQUIRED to start with. It is derived from
// files on disk today and it claims nothing about any session: a surface that
// showed it alone would answer "is this configured correctly", which is the
// question H-3896 proved is not the same as "did the session get it". A
// startup receipt says what one launch was HANDED. This file joins the two,
// and the join is the only thing that can say a requirement was met in fact.
//
// Two axes, never collapsed into one word, because they fail for unrelated
// reasons and a reader who cannot tell them apart will trust the wrong half:
//
//   - POLICY. Which reading of the contract this launch's evidence is about.
//     A launch records the contract version in force when it started, so a
//     later reading can say whether that is still today's. `mismatched` is
//     NOT a fault: a doctrine edit moves every version, and the honest
//     finding is that the evidence is about a superseded reading.
//
//   - DELIVERY. Whether the bodies the contract named were actually in the
//     composition, and whether the host's own record confirms it. This is the
//     factual question and it is answered from the launch's own records.
//
// THE BASIS MATTERS AND IS REPORTED. A receipt written before this release
// carries no contract, so the delivery reading cannot be taken against the
// policy that launch was actually under — only against today's. That is a
// weaker claim and it says so (`basis: 'current'`): the files may have been
// edited since, so a difference is as likely to be drift as non-delivery. A
// receipt that recorded its own contract is compared against THAT
// (`basis: 'recorded'`), which is internally consistent and independent of
// what has happened to the files since.
//
// WHICH LAUNCH. A named one, always, and only a settled one. The seat reading
// this is itself a running launch, and its own receipt is unsettled by
// construction, so a reading that took "the latest" would answer about the
// session doing the asking (H-3911). Nothing here reads a shared cache for
// the same reason: a cache cannot say which writer filled it (H-3627).
import { latestSettledReceipt, receiptCount, type StartupReceipt } from './startup-context.js';
import type { ContextSource, ItemKind, RecordedContract, RequiredContextContract } from './required-context.js';

/** Which reading of the contract a launch's evidence is about. */
export type PolicyState = 'matched' | 'mismatched' | 'unknown';

/** Whether the run received the required bodies. */
export type DeliveryState = 'confirmed' | 'contradicted' | 'unconfirmed';

/** Whose contract the per-item comparison was taken against — the launch's
 *  own record, or today's derivation because the launch kept none. */
export type EvidenceBasis = 'recorded' | 'current';

export interface ItemEvidence {
  rel: string;
  kind: ItemKind;
  /** The digest the contract named for this body. */
  contract_sha256: string | null;
  /** The digest the launch recorded for the source that answered that path. */
  launch_sha256: string | null;
  state: 'same_bytes' | 'different_bytes' | 'not_supplied' | 'unretained' | 'unresolvable';
  detail: string;
}

export interface ContractEvidence {
  seat: string;
  /** Today's contract version, the reading the policy axis compares against. */
  current_version: string;
  /** The settled launch this evidence is from, named rather than summarised. */
  launch: {
    id: string;
    recorded_at: string;
    settled_at: string;
    runtime: string;
    provider: string;
    model: string;
    outcome: string;
  } | null;
  policy: {
    state: PolicyState;
    recorded_version: string | null;
    detail: string;
  };
  delivery: {
    state: DeliveryState;
    basis: EvidenceBasis;
    /** The host's own byte-containment verdict, carried and not recomputed:
     *  the receipt made that comparison against a transcript this process
     *  cannot see once the session's temp directory is gone. */
    supplied_confirmed: boolean | null;
    detail: string;
  };
  /** Only the required items: a conditional read is not a launch obligation,
   *  so its absence from a composition is correct and reporting it beside a
   *  real failure would be noise. */
  items: ItemEvidence[];
  /** Why there is no evidence at all, when there is none. */
  stale: string | null;
}

/** The most recent SETTLED receipt, which is the only kind that can speak to
 *  delivery: an unsettled launch has no host record to confirm anything, and
 *  for the seat doing the reading it is the session asking the question.
 *
 *  A stated history is used when one is given — tests and probes pass the
 *  receipts in. Otherwise the bounded lookup is used rather than reading the
 *  seat's whole history: this runs on a route the dashboard polls. */
export function settledReceipt(seat: string, receipts?: StartupReceipt[]): StartupReceipt | null {
  if (receipts) return receipts.find((r) => r.settled !== undefined) ?? null;
  return latestSettledReceipt(seat);
}

function sameBytes(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a === b;
}

/** One required item against what the launch recorded for its path. */
function itemEvidence(
  item: { rel: string; kind: ItemKind; path: string | null; sha256: string | null; state: ContextSource['state'] },
  receipt: StartupReceipt,
): ItemEvidence {
  const base = { rel: item.rel, kind: item.kind, contract_sha256: item.sha256 };
  if (item.path === null || item.state === 'unresolvable') {
    return { ...base, launch_sha256: null, state: 'unresolvable', detail: `The contract could not resolve a body for ${item.rel}, so there is nothing to compare this launch against.` };
  }
  const supplied = receipt.sources.find((s) => s.claim === 'supplied' && s.path === item.path);
  if (!supplied) {
    return {
      ...base, launch_sha256: null, state: 'not_supplied',
      detail: `${item.path} is required and this launch's composition did not carry it. The launch composed ${receipt.sources.filter((s) => s.claim === 'supplied').length} supplied source(s), none of them this one.`,
    };
  }
  if (supplied.content.sha256 === null) {
    return { ...base, launch_sha256: null, state: 'unretained', detail: `This launch carried ${item.path} but recorded no digest for it (${supplied.content.reason ?? supplied.state}), so the bytes cannot be compared.` };
  }
  return sameBytes(item.sha256, supplied.content.sha256)
    ? { ...base, launch_sha256: supplied.content.sha256, state: 'same_bytes', detail: `This launch carried exactly the bytes the contract names for ${item.rel}.` }
    : { ...base, launch_sha256: supplied.content.sha256, state: 'different_bytes', detail: `This launch carried ${item.path}, but not the bytes being compared against — the file has been edited since, or the launch read a different copy.` };
}

/** Does this launch's evidence speak to today's policy, and did the run get
 *  what was required of it?
 *
 *  `receipts` is injectable so a test can state a history rather than write
 *  one into a real state directory. */
export function contractEvidence(
  c: RequiredContextContract,
  seat = c.agent,
  receipts?: StartupReceipt[],
): ContractEvidence {
  const receipt = settledReceipt(seat, receipts);
  const empty = {
    seat, current_version: c.version, launch: null,
    policy: { state: 'unknown' as PolicyState, recorded_version: null, detail: '' },
    delivery: { state: 'unconfirmed' as DeliveryState, basis: 'current' as EvidenceBasis, supplied_confirmed: null, detail: '' },
    items: [],
  };
  if (!receipt) {
    const why = (receipts ? receipts.length : receiptCount(seat))
      ? `${seat} has startup receipts but none of them settled, so no launch here has a host record to confirm what it received.`
      : `No startup receipt exists for ${seat}, so nothing says what any launch of this seat was handed. A seat whose loop has not run since receipts were introduced reads this way.`;
    return { ...empty, policy: { state: 'unknown', recorded_version: null, detail: why }, delivery: { ...empty.delivery, detail: why }, stale: why };
  }

  const settled = receipt.settled!;
  const recorded: RecordedContract | undefined = receipt.required_context;
  const launch = {
    id: receipt.launch_id, recorded_at: receipt.recorded_at, settled_at: settled.at,
    runtime: receipt.runtime, provider: receipt.provider, model: receipt.model, outcome: settled.outcome,
  };

  // An UNDERIVABLE contract dominates both axes. With no derivable policy there
  // are no required items, so every per-item check below passes vacuously and
  // the host's agreement about the composition is about bytes nothing claimed
  // were required — which would report `confirmed` for a seat whose
  // requirements are unknown. That is the exact confusion this pair of records
  // exists to prevent, and `enforce` refuses here for the same reason.
  if (c.unknown) {
    const why = `What this seat is required to start with cannot be derived, so no run of it can be confirmed against the contract: ${c.unknown}`;
    return {
      seat, current_version: c.version, launch,
      policy: { state: 'unknown', recorded_version: recorded?.version ?? null, detail: why },
      delivery: { state: 'unconfirmed', basis: recorded ? 'recorded' : 'current', supplied_confirmed: settled.supplied_confirmed, detail: why },
      items: [], stale: null,
    };
  }

  // POLICY. Only the recorded version can answer this; today's derivation
  // cannot tell us what the launch was under.
  const policy: ContractEvidence['policy'] = !recorded
    ? {
      state: 'unknown', recorded_version: null,
      detail: `This launch recorded no contract, so nothing says which reading of policy it ran under. Receipts written before the contract shipped read this way, and the delivery finding below rests on today's derivation instead.`,
    }
    : recorded.version === c.version
      ? { state: 'matched', recorded_version: recorded.version, detail: `This launch ran under contract ${recorded.version}, which is still today's reading, so its evidence is about the policy in force now.` }
      : { state: 'mismatched', recorded_version: recorded.version, detail: `This launch ran under contract ${recorded.version} and today's is ${c.version}: ${drift(recorded, c)}. Its evidence is about a superseded reading, which is a doctrine edit and not a fault.` };

  // DELIVERY. Against the launch's own contract where it kept one, and
  // against today's — a weaker claim, and labelled — where it did not.
  const basis: EvidenceBasis = recorded ? 'recorded' : 'current';
  const required = recorded
    ? recorded.items.filter((i) => i.kind === 'required')
    : c.items.filter((i) => i.kind === 'required').map((i) => ({ rel: i.rel, kind: i.kind, path: i.source.path, sha256: i.source.sha256, state: i.source.state }));
  const items = required.map((i) => itemEvidence(i, receipt));

  const broken = items.filter((i) => i.state === 'not_supplied' || i.state === 'different_bytes');
  const uncheckable = items.filter((i) => i.state === 'unretained' || i.state === 'unresolvable');
  const against = basis === 'recorded' ? "its own recorded contract" : "today's contract, which this launch never recorded";

  let delivery: ContractEvidence['delivery'];
  if (broken.some((i) => i.state === 'not_supplied') || settled.supplied_confirmed === false) {
    delivery = {
      state: 'contradicted', basis, supplied_confirmed: settled.supplied_confirmed,
      detail: settled.supplied_confirmed === false
        ? `The host's own record contradicts this launch: ${settled.confirmation}`
        // On the `current` basis this is a true finding about a launch that
        // may have run under a configuration since corrected, and saying so
        // is the difference between "this seat is broken" and "this seat's
        // newest evidence predates its fix". The policy block beside this one
        // is what says which: it is derived from the roster as it stands now.
        : `${broken.filter((i) => i.state === 'not_supplied').length} required body(ies) were not in this launch's composition, measured against ${against}.`
          + (basis === 'current' ? ' This launch recorded no contract of its own, so it may have run under a configuration that has since been corrected — the policy reading beside this one is the authority on how the roster stands today, and a seat that has not launched since a fix keeps its pre-fix evidence until it does.' : ''),
    };
  } else if (broken.length) {
    // Different bytes alone is drift, not non-delivery: the body WAS carried.
    delivery = {
      state: 'unconfirmed', basis, supplied_confirmed: settled.supplied_confirmed,
      detail: `Every required body was carried, but ${broken.length} of them no longer match the digest being compared against (${against}) — the files have moved on since this launch.`,
    };
  } else if (uncheckable.length) {
    delivery = {
      state: 'unconfirmed', basis, supplied_confirmed: settled.supplied_confirmed,
      detail: `${uncheckable.length} required body(ies) cannot be compared from these records: ${uncheckable.map((i) => `${i.rel} (${i.state})`).join(', ')}.`,
    };
  } else if (settled.supplied_confirmed === true) {
    delivery = {
      state: 'confirmed', basis, supplied_confirmed: true,
      detail: `Every required body was carried with the expected bytes, measured against ${against}, and the host's own retained prompt contains the exact composition this launch recorded.`,
    };
  } else {
    delivery = {
      state: 'unconfirmed', basis, supplied_confirmed: settled.supplied_confirmed,
      detail: `Every required body was carried with the expected bytes, measured against ${against}, but the host retained no prompt to confirm it against: ${settled.confirmation}`,
    };
  }

  return { seat, current_version: c.version, launch, policy, delivery, items, stale: null };
}

/** What moved between the contract a launch recorded and today's, in the terms
 *  the version is built from — so `mismatched` names a cause instead of
 *  leaving a reader to diff two opaque hashes. */
function drift(recorded: RecordedContract, c: RequiredContextContract): string {
  const notes: string[] = [];
  if (recorded.derivation !== c.derivation) notes.push(`the derivation itself changed (${recorded.derivation} → ${c.derivation}), so every agent's version moved`);
  if (!sameBytes(recorded.authority.sha256, c.authority.sha256)) notes.push(`the constitution was edited`);
  const now = new Map(c.items.map((i) => [i.rel, i]));
  for (const was of recorded.items) {
    const is = now.get(was.rel);
    if (!is) { notes.push(`${was.rel} is no longer declared`); continue; }
    if (is.kind !== was.kind) notes.push(`${was.rel} is now ${is.kind} and was ${was.kind}`);
    else if (!sameBytes(was.sha256, is.source.sha256)) notes.push(`${was.rel} was edited`);
  }
  const had = new Set(recorded.items.map((i) => i.rel));
  for (const is of c.items) if (!had.has(is.rel)) notes.push(`${is.rel} is newly declared`);
  return notes.length ? notes.join('; ') : 'nothing this reading can name changed, which means the version moved on something it does not report — treat the versions as the record';
}
