# Direct API worker — offline experiment (GP H-2525, R-67)

**Verdict: stop.** Do not adopt a direct API worker for this problem. The
property it was tested for is real and the prototype delivers it. But that
property comes from checking an effect before it lands, and the CLI fleet
already has a mechanical check point there. Nothing in this directory ships:
tsc's `rootDir` is `src/`, and no roster can select it.

## The question and hypothesis

H-2518 measured a real GP context-delivery miss. The H-2510 Builder run
(launch `rev:builder:39052:3:1793890859471`) tried to write Prime's memory
while neither `skills/memory-writing.md` nor `skills/authority.md` was
anywhere in its record (`not_in_record`), even though AGENTS.md says "before
writing memory, load …".

**Hypothesis:** a loop that assembles every request itself can refuse an
effect of class X unless Y's current whole bytes were in the request the
model answered. That refusal is mechanical, not prompted, and it survives
STOP, lost responses, restart, failed tools, an expired claim and replays.

## What was built

`worker.ts`, about 300 lines, with no dependencies:

- **State versus request.** State is an append-only JSONL journal, fsynced
  per record, that keeps every tool result whole. Each request is a
  versioned projection of state (`v1`) and records the hash of its bytes.
  It also records which read results went out whole.
- **The obligation gate** reads the request that *produced* the proposal,
  not state and not the latest request. It compares each required file's
  current sha256.
- **Mechanically read-only.** The registry is `read_file`, `list_dir` and
  `propose_effect`. Reads resolve by realpath under one root. A proposal is
  recorded under an idempotency key and never applied.
- **Work keeps ownership.** The claim is checked through a port before
  every request and every proposal. It is never queued or scheduled here.
- **Spend.** Each request reserves its maximum against the envelope before
  it is sent. A response settles that reservation. A lost, cancelled,
  errored or crash-orphaned request stays reserved in full and is reported
  as unknown, never as zero.

## Evidence

`worker.test.ts` has 19 fault-injection cases with a scripted provider and
no network. They pass three runs out of three. Two mutation controls show
the tests bite: disabling the gate fails 3 cases, and dropping
unknown-cost accounting fails 6.

| Property | Case |
|---|---|
| Gate on the named problem | CLI-observed sequence refused both times; obligation-first accepted once |
| Request/state separation | Source whole in state but truncated in the request: refused |
| Version | Source changed after it was read: refused |
| Read-only | No writer offered; `..` and symlink escapes refused; tree hash unchanged |
| STOP | Before a request: nothing sent. During one: aborted, cost unknown and reserved |
| Lost response | Timeout is unknown cost; a retry is a new request; the envelope refuses at exposure |
| Provider error | Unknown cost, because it may have been served |
| Restart | Unanswered request becomes `restart`/unknown; tools orphaned by a crash run; a replayed proposal stays single; an ended run does not restart; a torn tail is tolerated, mid-file damage is refused |
| Failed tools | Returned to the model as an error; repeated failures end the run |
| Expired or taken claim | Run ends with no proposal recorded and no request sent |

`replay.ts` on the real pre-task files (`team@64c349eb^`, kept in the
Builder workspace, not here) replays the CLI's actual 772-byte MEMORY.md
write:

- `cli-observed`: 2 proposals, both refused for `memory-writing.md`.
- `obligation-first`: 1 proposal recorded, and its replay refused as a
  duplicate.
- The fixture's bytes were unchanged afterwards.

## Why stop rather than adopt

1. **The gate does not need a direct loop.** The CLI fleet's PreToolUse
   hooks are already a mechanical pre-effect refusal. The H-2340 guard
   refused these very writes in the H-2510 run. A PreToolUse hook receives
   the session transcript path. That is documented, and the string appears
   in the installed Claude Code 2.1.300 binary, but it was not exercised
   here. H-2518's `context-reached` reader already answers "was Y whole,
   at which version, still retained" from that transcript. Gate, reader and
   lifecycle all exist on the production route.
2. **The direct loop's one exact advantage is narrow.** It knows the bytes
   of the request it sent. The CLI route knows a reconstruction of them, and
   `context-trace` names provider-side rewriting as unobservable. For a
   whole-file obligation that difference has not caused a measured miss.
3. **The cost is everything else.** Even this minimal loop had to rebuild
   STOP, timeout, restart, tools orphaned by a crash, unknown-cost
   reservation, claim checks and effect deduplication, which Rev and the CLI
   already provide. A useful worker would add streaming, caching, compaction
   and real tool breadth, all of which are unbuilt here.

The CLI comparator also showed two recovery facts worth keeping:

- The refused write was retried verbatim, which is the duplicate-effect case
  in the wild.
- The run's late `helmo_update_ticket` after handoff was refused as
  `stale_generation`, so Work already enforces expired claims on that route.

## What did not happen, and what would remain

- **No live comparison.** The only company API grant on record, the H-1437
  credit envelope, ended on 2026-10-13, and its status shows −$0.39
  remaining. No grant covers a live run, and none was used.
- **The remaining decision would be a fresh metered API grant** for a
  live quality and cost comparison. It is not recommended. The offline
  result answers the adoption question without it.
- **Reusable residue.** If H-2528 finds "before X, load Y" misses are
  systemic, the gate's shape is a candidate PreToolUse hook over
  `context-reached`:
  - an obligation keyed to the producing request;
  - a sha256 version check;
  - the refusal returned to the model as a tool error.

Run: `npx vitest run experiments/direct-worker` from `packages/runtime`.
