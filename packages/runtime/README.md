# Rev

**Rev keeps agent loops turning.** Process supervision for autonomous AI agent loops that
draw their work from a [Helmo](https://github.com/arthurcoulston/helmo) work record. Helmo is where the human steers; Rev is
the engine room — it decides when agents run, keeps them alive, classifies their failures,
meters their spend, and files a ticket into Helmo's awaiting-human queue when the machine needs
a decision.

- Product & architecture: [rev-product-description.md](rev-product-description.md)
- Agent-led install (the primary path): [AGENT-INSTALL.md](../../AGENT-INSTALL.md)
- Existing-installation upgrade: [Rev 0.2.0 runbook](UPGRADE-0.2.0.md) — exact
  published refs, compatibility review, isolated preparation, activation and recovery.
- Running more than one installation, and changing which release one runs:
  [INSTALLATIONS.md](../../INSTALLATIONS.md) — install identity, pinned releases,
  upgrade, rollback and removal. One installation needs none of it. An
  installation assembled from immutable releases sets `INSTALLATION_RELEASE` to
  its selection file; Rev then verifies the complete Rev/Helmo/Roadmap commit
  set and refuses to run from any other checkout.
- What to review and repoint when you change a release:
  [ENTRY-POINTS.md](../../ENTRY-POINTS.md) — the checklist of every path your setup
  names, and how to verify what is actually running rather than trust it.
- Ops role for humans-with-agents: [WATCH-OFFICER.md](WATCH-OFFICER.md) — "summon the watch officer"

## Status: MVP

The fleet capability is implemented and used in day-to-day operation: one supervisor runs every
roster loop, with respawn backoff, graceful stop-all (drain, never kill), per-loop pace, and reboot
resilience as a user service (launchd/systemd). The current package is `0.2.0` and the project is at
the MVP stage. Its automated floor includes build and integration tests, and independent review
still gates acceptance. Rev has not declared the additional 1.0 gates.

## What a loop session can do

Every iteration is a full agent session started with the agent CLI's permission prompts and
sandbox turned off — `claude --dangerously-skip-permissions`, or `codex exec
--dangerously-bypass-approvals-and-sandbox`. Nothing stops to ask. The session runs unattended
in the `cwd` its roster entry names, and from there it can read and write files, run commands,
and reach whatever that user account reaches. The `cwd` is only its starting directory, the
constitution is behavioral guidance, and the roster's MCP list does not restrict shell, filesystem,
or network access. The user account's permissions are the effective security boundary.
`rev service install` makes all of this start at login.
Register a loop only for a folder and a workstream you would hand an unattended agent.
One accountable role may have multiple workers by giving additional loop
entries distinct names and writable `cwd` paths and setting `seat` to the
role name. Worker state, launch identity and spend remain per loop; Helmo
authorship and ticket ownership remain on the seat. Such pool workers need a
Helmo with `launch-claim`: each launch is handed one atomically claimed ticket
(optionally only from its `project`, the tickets carrying its `lane`, or an
exact `tickets` allowlist)
instead of choosing from the queue,
and work a worker leaves unfinished is resumed by that same worker's next
launch. `rev stop <role>`, `resume` and `pace` reach every worker of the
role; add `--worker` to address only the loop of that exact name.

## The shape of it

```
~/.rev/                 your instance (never in this repo)
  roster.toml               loops as data — see examples/roster.toml
  constitutions/            each loop's instruction file
  state/<loop>/             sentinels + event trace (the machine's true state)
  state/supervisor/         the supervisor's own pid + decision trace
  token-log                 spend meter

rev run                 start the machine: every roster loop under the supervisor;
                            each loop idles on Helmo's event cursor (zero tokens), wakes on
                            ready work, spawns one fresh agent session per iteration
rev run <loop>          drive one loop in the foreground (debugging; --count 1 = one iteration)
rev stop                graceful stop-all: in-flight iterations finish, then the machine stops
rev status              supervisor + every loop at a glance
rev trace H-n@install   join a ticket to content-off launch/session metadata and Work events
rev stop|resume|pace <loop>  per-loop control verbs (sentinel writes)
rev reload <loop>       respawn one loop on the current roster after its in-flight iteration;
                            never clears STOP/HOLD/BLOCKED, so a halt present then keeps it down
gp-rev team stop|resume <loop|all>  Prime-owned GP controls; never clears foreign holds
gp-rev team interrupt <exact worker> --launch <exact launch> --installation <name>
                            interrupt one active launch, retain STOP, report confirmation or failure
rev service install     survive reboots: launchd (macOS) / systemd user unit (Linux)
npm run view                read-only dashboard at :4500
```

Standalone Work links can be bound per installation with `REV_HELMO_VIEW_URL`
(local) and `REV_HELMO_VIEW_REMOTE_URL` (remote). Without an override, each
uses the corresponding generated reach-table address. Both `/health.json` and
`/api/v1/runtime` expose these destinations.


Failure ladder (inherited from a battle-tested prototype): transient API/network conditions
park and retry — never treated as faults; runtime failures retry under a small consecutive cap;
apparatus faults (missing constitution) fail closed immediately; anything that halts a loop
arrives in Helmo as a well-formed question, not a silent stall.

The supervisor extends the ladder to processes: a crashed loop respawns on an exponential
backoff (`BACKOFF` sentinel); a deliberate halt (STOP/HOLD/BLOCKED) is never overridden —
the loop stays down until `rev resume`, and the running supervisor then picks it up within
one poll. Stopping the machine is a drain: SIGTERM defers past the in-flight session, so
agents always finish their close-out.

Installations with the intake integration can opt that supervisor poll into the narrow intake
preparation pull boundary with `intake_preparation_origin` and an absolute
`intake_preparation_checkout` in `[global]`. Rev reads the HMAC capability only
from the macOS Keychain service `plumb-intake-executor-secret`; never put it in
the roster, environment or command line. The adapter validates the claimed
occurrence identity and signup hash, writes the exact signup to the scoped
client path, and creates one Builder assignment containing identifiers only.
The same settings carry the refinement commit pull: a drafted directive
revision's exact words are committed on their own `refinement/...` branch,
pushed, and proven back to the Worker with raw Git objects, with no session
and no change to the checkout's working tree.
An installation that also names `research_handoff_assignee` (a seat) runs two
client research handoffs on the same poll: an approved project start
(`/api/project-start`) and each batch of a client's new research remarks
(`/api/research-feedback`) each become one `research` assignment for that seat,
under `research_handoff_workstream` (default `goodplumb`), carrying identifiers
only, and the installation-qualified ticket ref is reported back. A local
ledger means a lost report re-reports the same ticket and never files twice.
With no seat named, neither handoff runs.
Omitting the origin or checkout disables these pulls. The installation supplies
the intake publisher documented for its own checkout. Set
`intake_preparation_prompt_root` to the checkout-relative directory holding
`<org>/<project>.md` before using `intake result`.

Refinement preparation needs an explicit adapter. To use the external
executor, set `refinement_executor_script` to a checkout-relative Node script
and, if it needs `npm ci`, set `refinement_executor_dependency_dir` to its
checkout-relative package directory. The command still receives `--origin`
and returns the same one-line result protocol. To use the isolated preparation
mode instead, configure `refinement_preparation_layout` alongside its source,
pin, work root, and scan/sync scripts. The layout names the checkout-relative
`promptRoot`, `adminModule`, `feedbackModule`, `promptModule`, `agentModule`, and
`publicationModule`. No module or executor paths are selected by default.

## Development

```bash
npm ci
npm run build
npm test
```

Rev deliberately depends on a built Helmo checkout for its integration tests and at runtime. The
test path is configurable with `REV_TEST_HELMO`; when omitted, the suite resolves the work record
as a package of this workspace, by the name its own package.json declares, and otherwise as a
`helmo` checkout beside this one — failing with the missing path if neither exists. Runtime paths are
independent of the test setting and are always explicit as `helmo_cli` and `helmo_mcp_server` in
the instance roster.

See [AGENT-INSTALL.md](../../AGENT-INSTALL.md) for the full install and mock-loop verification. Security
issues should follow [SECURITY.md](../../SECURITY.md). Rev is available under the
[MIT License](../../LICENSE).

### Source delivery before a tool action

`context-trace <seat> --launch <full-launch-id> --actions` lists recorded tool
ids without arguments or result content. Then ask
`context-trace <seat> --launch <full-launch-id> --reached --source <absolute-path> --before <action-id>`.
Both accept `--json`; `--record <path>` is the equivalent for an existing host
record without a launch receipt.

Codex nested actions come from host `item_completed` execution events, never
from evaluating or searching JavaScript for apparent tool calls. The reader
joins an event to its matching call id or its sole pending wrapper; concurrent
wrappers without that join keep an unknown issuing call. A script with no
execution events stays opaque. Existing shell requests carrying `cmd` or
`command` remain readable.

Delivery is checked only against text returned in model-context results,
including JSON envelopes emitted by code-mode `text()`. Event output that was
never forwarded is not context. Results report whole/partial extent and known
content hashes; a partial match names a candidate revision, not an exact one.
`before_action` links earlier deliveries, or reports unknown when ordering or
content cannot be established. Within one tool batch, completion order does
not prove delivery to the model before another action. Arrival does not prove
retention at the action or model obedience. Reach output omits raw commands,
arguments and results; the existing explicit query/verbatim export is separate.
