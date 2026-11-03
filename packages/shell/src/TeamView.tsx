/* Team: what each seat is configured to carry into a session, and what its
   sessions have spent.

   Context is this view's subject, so it takes the emphasis — the composition
   bar is the widest thing a row carries after the member itself. Current
   assignments, ticket lists and work history are Work's; a row links there
   rather than reproducing it.

   Three readings this view must never collapse, because each is a way to
   mislead and the server keeps them apart (packages/runtime `team.ts`):

   - What Rev COMPOSES into the system prompt against what the runtime's CLI
     DISCOVERS in the working tree. Both are configuration a session really
     carries; only the first is Rev's own.
   - What is LOADED at startup against what is AVAILABLE to read. A seat's
     memory corpus runs to hundreds of files; counting it as startup context
     would overstate every member by two orders of magnitude, so it is reported
     beside the startup total and never inside it.
   - What is MEASURED against what is UNMEASURED. The CLI's own system prompt,
     its tool schemas and the iteration prompt are real tokens nobody can count
     from here. They are named, so the total never reads as the whole.

   And the dollars are notional — an API-rate equivalent, not subscription cash
   — which the server states and the footer carries. */
import * as React from "react"
import type { ExpandedState } from "@tanstack/react-table"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { RecordTable, expandColumn, recordColumn, type RecordColumn } from "./RecordTable"
import { StatusAlert, StatusBadge, authorshipRole, autoMemoryRole, capabilityScopeRole, contextFileRole, contractEvidenceRole, loopStateRole, requiredContextRole, requiredItemRole } from "./Status"

export type FileState = "ok" | "tight" | "over" | "uncapped" | "unreadable"
export type MeasuredFile = { path: string; name: string; bytes: number; tokens: number; cap: number | null; state: FileState; error?: string }
export type SeatContext = {
  composed: { profile: MeasuredFile | null; skills: MeasuredFile[]; framing: { tokens: number; note: string }; tokens: number }
  discovered: { files: MeasuredFile[]; tokens: number; note: string }
  memory: { configured: boolean; index: MeasuredFile | null; files: number; tokens: number; note: string }
  startup_tokens: number
  session_cap: null
  unmeasured: string[]
  tokenizer: string
}
/* The contract half of the view: what the constitution says the seat starts
   with, mirrored from packages/runtime `required-context.ts`. Beside the
   inventory above, never inside it — `context` is what a session carries and
   this is what it must. */
export type ContextSource = { path: string | null; bytes: number | null; sha256: string | null; state: "present" | "empty" | "unresolvable" }
export type ContractItem = { rel: string; kind: "required" | "conditional" | "advisory"; via: "directive" | "chapter_index"; of: string | null; sentence: string; source: ContextSource }
export type RouteRule = { route: string; configured: boolean; rule: "refuse" | "compose" | "unsupported"; note: string }
export type SeatRequiredContext = {
  contract: { agent: string; authority: ContextSource; derivation: string; version: string; items: ContractItem[]; routes: RouteRule[]; unknown: string | null }
  roster: { failures: string[]; advisories: string[] }
  ad_hoc: { failures: string[]; composes: string[] }
}
/* The receipt half, mirrored from packages/runtime `contract-receipt.ts`.
   Separate from SeatRequiredContext on purpose: one is policy and one is what
   a run's own records say about it. */
export type ItemEvidence = { rel: string; kind: ContractItem["kind"]; contract_sha256: string | null; launch_sha256: string | null; state: "same_bytes" | "different_bytes" | "not_supplied" | "unretained" | "unresolvable"; detail: string }
export type ContractEvidence = {
  seat: string
  current_version: string
  launch: { id: string; recorded_at: string; settled_at: string; runtime: string; provider: string; model: string; outcome: string } | null
  policy: { state: "matched" | "mismatched" | "unknown"; recorded_version: string | null; detail: string }
  delivery: { state: "confirmed" | "contradicted" | "unconfirmed"; basis: "recorded" | "current"; supplied_confirmed: boolean | null; detail: string }
  items: ItemEvidence[]
  stale: string | null
}
/* The execution-policy half, mirrored from packages/runtime
   `execution-policy.ts`: not what a launch delivers to a session, but what the
   machine does when that session acts. All three axes R-57 names — authorship
   (H-3898), memory destination (H-3899) and capability write scope (H-3900) —
   because the first was shown while the other two were enforced and invisible,
   and an enforcement nobody can see is indistinguishable from one that is not
   there (H-3933 increment 11a). `axes` is the installation's own list of the
   axes it states, so an older one reads as answering about fewer rather than
   as a policy of none. */
export type IdentityField = { value: string | null; origins: string[]; state: "resolved" | "overridden" | "seat_identity" | "unset" | "unresolvable" }
export type AuthorshipPolicy = {
  cwd: string; real: string; git_dir: string | null
  author: { name: IdentityField; email: IdentityField; enforced: boolean }
  committer: { name: string; email: string; enforced: boolean }
  unknown: string | null
  derivation: string
}
export type AutoMemorySetting = {
  value: unknown; origins: string[]
  state: "closed" | "open" | "unset" | "absent" | "unreadable" | "no_cwd"
  note: string
}
export type MemoryPolicy = {
  cwd: string; real: string
  project_setting: AutoMemorySetting
  launcher: { variable: string; value: string }
  launched: "closed" | "open"
  unlaunched: "closed" | "open" | "unknown"
  unknown: string | null
  derivation: string
}
export type CapabilityPolicy = {
  session: string
  state: "resolved" | "unknown"
  unattended: boolean | null
  withheld: { tool: string; because: string }[]
  unknown: string | null
  derivation: string | null
}
export type SeatExecutionPolicy = {
  axes: string[]
  authorship: AuthorshipPolicy
  memory: MemoryPolicy
  capabilities: CapabilityPolicy
}
export type SeatSpend = {
  period: string
  since: string | null
  tokens: number
  usd: number
  sessions: number
  unknown_sessions: number
  by_model: { model: string; runtime: string; tokens: number; usd: number; sessions: number }[]
  by_day: { day: string; tokens: number; usd: number }[]
}
export type Member = {
  id: string; name: string; state: string; workstream: string; runtime: string; model: string
  models: string[]; routing: string
  context: SeatContext; required_context: SeatRequiredContext; execution_policy: SeatExecutionPolicy; required_context_evidence?: ContractEvidence; spend: SeatSpend
}
/* A configured agent the roster gives no loop, mirrored from packages/runtime
   `team.ts`. Not a Member: everything a member row carries — a live state, a
   spend window, a measured inventory, a delivery receipt — comes from having a
   loop, and reporting all of it as absent would be a row of blanks that reads
   like a fault. What it has is a contract, and that is the half R-57 asks to
   be visible for EVERY configured agent. */
export type AgentWithoutLoop = {
  id: string
  constitution: string
  contract: SeatRequiredContext["contract"]
  ad_hoc: { failures: string[]; advisories: string[]; composes: string[] }
}
export type AgentDiscovery = { roots: string[]; without_loops: AgentWithoutLoop[]; incomplete: string[] }
export type TeamData = {
  period: string
  periods: string[]
  basis: { dollars: string; tokens: string; coverage: string }
  tokenizer: string
  loops: Member[]
  agents: AgentDiscovery
}

const PERIOD_LABEL: Record<string, string> = { "24h": "24 hours", "7d": "7 days", "30d": "30 days", all: "All time" }

/* The chart colours are the preset's own (Mauve), which is what a composition
   bar is for. They carry no status meaning and must not: the four status roles
   say whether something needs Arthur, and a category is not a severity. */
const CATEGORIES = [
  { key: "profile", label: "Profile", fill: "bg-chart-1" },
  { key: "skills", label: "Skills", fill: "bg-chart-2" },
  { key: "tree", label: "Working tree", fill: "bg-chart-3" },
] as const

const count = (n: number) => n.toLocaleString()
const dollars = (n: number) => `$${n.toFixed(2)}`
const tokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${Math.round(n / 1_000)}k` : String(n))

function parts(context: SeatContext) {
  return [
    { ...CATEGORIES[0], tokens: context.composed.profile?.tokens ?? 0 },
    // Skills carries the `--- Skill: … ---` headers Rev writes before the files
    // as well as the files, because the prompt does. They are stated as their
    // own line beside the rows below, so the segment stays checkable against
    // what the reader can see (H-3009).
    { ...CATEGORIES[1], tokens: context.composed.skills.reduce((sum, file) => sum + file.tokens, 0) + context.composed.framing.tokens },
    { ...CATEGORIES[2], tokens: context.discovered.tokens },
  ]
}

/* Colour is never the carrier (UI.md), and a bar is nothing but colour — so
   the composition is also stated in words on the element itself, which is what
   a screen reader and the accessibility audit read. A segment below 2% of the
   bar still gets 2% of its width: a category that is present must be visible,
   and a hairline is indistinguishable from absence.

   Two things here are gauge's findings on the shipped page (H-3003), and both
   are about the bar losing a reading it was supposed to carry:

   - It is the widest column after the member and still lost the glance to the
     member's own bold name and solid status badge. The answer is not more
     width — it already has enough — so it is weight: a 12px bar rather than
     8px, and its total at the body size rather than the fine print. The badge
     is untouched on purpose; its colour and weight are the shared status
     system's, and a view that restyled one surface's badge is how the same
     state ends up two weights on two pages.
   - The preset's chart tokens resolve to a near-monochrome value ramp in both
     themes, so three hues read as two tones and the composition was only half
     legible. The colours are the preset's and stay that way (UI.md), so
     position carries the composition instead and is made visible: a gap
     between segments draws every boundary in the track's own colour, which
     holds whatever the hues do. Flex shrink keeps the proportions — the
     segments give the gaps their width rather than the last one being clipped
     off the end. */
function Composition({ context, labelledBy }: { context: SeatContext; labelledBy?: string }) {
  const shown = parts(context).filter((part) => part.tokens > 0)
  const total = context.startup_tokens
  const words = total
    ? `${count(total)} tokens configured at startup: ${shown.map((part) => `${part.label} ${count(part.tokens)}`).join(", ")}`
    : "No configured startup context could be measured"
  return <div className="flex flex-col gap-1">
    <div role="img" aria-label={words} aria-describedby={labelledBy} className="bg-muted flex h-3 w-full gap-0.5 overflow-hidden rounded-full">
      {shown.map((part) => <div key={part.key} className={part.fill} style={{ width: `${Math.max(2, (part.tokens / total) * 100)}%` }} />)}
    </div>
    <span className="text-sm font-medium tabular-nums">{total ? `${count(total)} tok` : "unmeasured"}</span>
  </div>
}

/* The bar's key, in the bar's own order — which is the point of saying so.
   Position is what distinguishes the segments once the preset's chart tones
   resolve to one ramp, and a reader only reads position as a signal if
   something tells them to. One component for the two places this appears, so
   the order it claims cannot drift from the bar it describes: both it and
   `Composition` map `parts` in sequence. */
function CompositionLegend({ context, children }: { context: SeatContext; children?: React.ReactNode }) {
  return <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
    {parts(context).map((part) => <li key={part.key} className="flex items-center gap-1.5">
      <span className={`${part.fill} size-2 rounded-full`} aria-hidden="true" />
      <span>{part.label} {count(part.tokens)}</span>
    </li>)}
    {/* After the categories, not inside the first one: read beside a number it
        looked like a note about that number. */}
    <li className="text-muted-foreground">in that order, left to right along the bar</li>
    {children}
  </ul>
}

/* What the roster configured, never what ran. A seat that rotates has no single
   configured model, and this sits beside a live state badge — so it says the
   word "configured" and, when there is more than one, refuses to pick one of
   them to show. What actually ran is `by_model`, under its own heading. */
function configured(member: Member) {
  /* How one is chosen is the Sheet's to say. On this roster eight of ten seats
     rotate, so carrying it here put the same forty characters down the page
     and the word that matters — "configured" — had to be found inside it. */
  return member.models.length > 1
    ? `${member.models.length} models configured`
    : `${member.runtime} · ${member.model} configured`
}

/* One inventoried file. `tight` and `uncapped` stay neutral: a file deliberately
   kept near its cap is the system working, and an uncapped file is a gap in the
   record rather than a fault in the run. `over` is amber because a ratified cap
   has been breached and only Arthur ratifies a new one; `unreadable` is red
   because the shim refuses to launch a seat whose profile or skill it cannot
   read (rc 78, apparatus) — the loop is already down. */
function FileLine({ file, role, member }: { file: MeasuredFile; role: string; member: string }) {
  const [body, setBody] = React.useState("")
  const [error, setError] = React.useState("")
  const [open, setOpen] = React.useState(false)
  React.useEffect(() => {
    if (!open || body || error) return
    const controller = new AbortController()
    fetch(`/api/v1/team/members/${encodeURIComponent(member)}/files/${encodeURIComponent(file.path)}`, { headers: { accept: "application/json" }, signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`This file cannot be read (${response.status}).`)
        return (await response.json()).data as { body: string; truncated: boolean }
      })
      .then((read) => setBody(read.body + (read.truncated ? "\n\n…bounded here; the file continues." : "")))
      .catch((e: Error) => { if (!controller.signal.aborted) setError(e.message) })
    return () => controller.abort()
  }, [open, body, error, member, file.path])
  /* Declared so a check can address one file's reading rather than count `tok`
     spans down the page, the way the fold check declares its own columns. */
  return <div className="flex flex-col gap-1 border-l pl-3" data-context-file={file.name}>
    <div className="flex flex-wrap items-baseline gap-2">
      <span className="text-sm font-medium [overflow-wrap:anywhere]">{file.name}</span>
      <Badge variant="outline">{role}</Badge>
      <span className="text-xs tabular-nums">{count(file.tokens)} tok{file.cap === null ? "" : ` / ${count(file.cap)}`}</span>
      {file.state === "ok" ? null : <StatusBadge status={contextFileRole(file.state)}>{file.state === "uncapped" ? "no cap declared" : file.state}</StatusBadge>}
    </div>
    <p className="text-muted-foreground text-xs [overflow-wrap:anywhere]">{file.path}{file.state === "unreadable" ? ` — ${file.error}` : ` · ${count(file.bytes)} bytes`}</p>
    {file.state === "unreadable" ? null : <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger asChild><Button variant="outline" size="sm">Read {file.name}</Button></CollapsibleTrigger>
      <CollapsibleContent className="pt-2">
        {error ? <StatusAlert status="attention"><AlertTitle>Unavailable</AlertTitle><AlertDescription>{error}</AlertDescription></StatusAlert>
          : <p className="max-h-80 overflow-y-auto whitespace-pre-wrap text-xs [overflow-wrap:anywhere]">{body || "Loading…"}</p>}
      </CollapsibleContent>
    </Collapsible>}
  </div>
}

/* How a seat's required-context contract stands: one word for the whole of it,
   derived here and coloured in Status.tsx. `refused` first, because a refusal
   is a loop that is already down and an advisory is a sentence Arthur settles
   when he next looks. */
/* One word for a contract, read from the enforced route's own findings.
   Written once and shared, because a seat and an agent without a loop are
   enforced on different routes and the word must still mean the same thing —
   two spellings of this is how the same contract reads "refused" on one block
   and "delivered as declared" on another. */
function stateOf(
  contract: SeatRequiredContext["contract"], failures: string[], advisories: string[],
): "refused" | "advisory" | "honoured" {
  if (contract.unknown || failures.length) return "refused"
  if (advisories.length || contract.items.some((item) => item.kind !== "required" && item.source.state !== "present")) return "advisory"
  return "honoured"
}

/* A seated loop, on the roster route it launches from. */
export function contractState(required: SeatRequiredContext): "refused" | "advisory" | "honoured" {
  return stateOf(required.contract, required.roster.failures, required.roster.advisories)
}

/* An agent with no loop, on the ad-hoc route — the only one configured for it.
   Reading it on the roster route would print a refusal whose remedy is a
   roster line that cannot be written, which is the H-3912 mistake. */
export function agentContractState(agent: AgentWithoutLoop): "refused" | "advisory" | "honoured" {
  return stateOf(agent.contract, agent.ad_hoc.failures, agent.ad_hoc.advisories)
}

const CONTRACT_WORD: Record<string, string> = {
  refused: "launch refused",
  advisory: "needs your wording",
  honoured: "delivered as declared",
}

const KIND_NOTE: Record<ContractItem["kind"], string> = {
  required: "the profile says the session starts with it",
  conditional: "the profile makes this read conditional — not a launch obligation",
  advisory: "no load anchor classifies this sentence, so nothing says whether the launch must carry it",
}

/* One declared item: what is owed, what answered to its name, and the bytes
   that answered. The digest is here because it is what a receipt names — the
   only way a later reading can say it is evidence about THIS contract and not
   a since-edited one. */
function ContractLine({ item }: { item: ContractItem }) {
  return <div className="flex flex-col gap-1 border-l pl-3" data-contract-item={item.rel}>
    <div className="flex flex-wrap items-baseline gap-2">
      <span className="text-sm font-medium [overflow-wrap:anywhere]">{item.rel}</span>
      <Badge variant="outline">{item.kind}</Badge>
      {item.via === "chapter_index" ? <Badge variant="outline">listed in {item.of}</Badge> : null}
      {requiredItemRole(item.kind, item.source.state) === null ? null
        : <StatusBadge status={requiredItemRole(item.kind, item.source.state)}>{item.source.state === "unresolvable" ? "nothing answers to it" : item.source.state === "empty" ? "empty" : "wording"}</StatusBadge>}
    </div>
    <p className="text-muted-foreground text-xs [overflow-wrap:anywhere]">
      {item.source.path === null ? "No file answers to this name above the repository the profile lives in."
        : `${item.source.path} · ${count(item.source.bytes ?? 0)} bytes · sha256 ${item.source.sha256!.slice(0, 12)}`}
    </p>
    <p className="text-muted-foreground text-xs">{KIND_NOTE[item.kind]}.</p>
  </div>
}

/* Required context, beside the inventory and never inside it.

   The inventory above says what a session is configured to carry. It cannot
   say whether that is what the constitution demands, and that gap IS the
   incident (H-3896): four seats carried the directive, no roster entry named
   the body, and this page showed a complete-looking composition the whole
   time. What is drawn here is the same record the launcher refuses from — one
   contract, one resolver — so a reader is never shown an obligation the
   enforcement does not hold, which is the second list R-57 removed.

   It is policy, not a receipt. Nothing here claims a session received
   anything; the contract version is printed so run evidence can say which
   reading of the policy it is evidence about. */
/* The contract itself, drawn once and shared by every block that shows one.

   What differs between a seated loop and an agent with no loop is the ROUTE
   its findings come from, not the record: the items, the routes, the digests
   and the version are the same derivation either way. A second rendering of
   them is the same defect in presentation that two derivations were in
   enforcement — the same bytes reading two ways on two blocks — so the
   caller passes in its route's own alerts and keeps the record here. */
function ContractBody({ contract, alerts, routeNote, footerNote }: {
  contract: SeatRequiredContext["contract"]
  alerts?: React.ReactNode
  routeNote?: React.ReactNode
  footerNote?: string
}) {
  return <>
    {contract.unknown ? <StatusAlert status="failure">
      <AlertTitle>This contract could not be derived</AlertTitle>
      <AlertDescription>{contract.unknown}</AlertDescription>
    </StatusAlert> : null}

    {alerts}

    {contract.items.length ? contract.items.map((item) => <ContractLine key={item.rel} item={item} />)
      : contract.unknown ? null : <p className="text-muted-foreground text-xs">This profile names no estate instruction file, so the contract is empty — which is not the same as unknown.</p>}

    <h4 className="text-xs font-medium tracking-wide uppercase">By the route it arrives on</h4>
    {contract.routes.map((route) => <p key={route.route} className="text-muted-foreground text-xs">
      <span className="text-foreground font-medium">{route.route}</span> — {route.configured ? "configured" : "not configured here"} · {route.rule}. {route.note}
    </p>)}
    {routeNote}

    <p className="text-muted-foreground text-xs">
      Contract {contract.version} · derivation {contract.derivation} · from {contract.authority.path}. This is the policy the launcher
      enforces, not evidence that any session received it — a delivery receipt names this version to say which reading it is about.
      {footerNote ? ` ${footerNote}` : null}
    </p>
  </>
}

export function RequiredContext({ required }: { required: SeatRequiredContext }) {
  const { contract } = required
  const state = contractState(required)
  return <section className="flex flex-col gap-3" aria-label="Required context">
    <div className="flex flex-wrap items-baseline gap-2">
      <h3 className="text-xs font-medium tracking-wide uppercase">What the profile says it starts with</h3>
      <StatusBadge status={requiredContextRole(state)}>{CONTRACT_WORD[state]}</StatusBadge>
    </div>

    <ContractBody
      contract={contract}
      alerts={<>
        {required.roster.failures.length ? <StatusAlert status="failure">
          <AlertTitle>The launcher refuses this seat</AlertTitle>
          <AlertDescription><ul className="list-disc pl-5">{required.roster.failures.map((failure) => <li key={failure}>{failure}</li>)}</ul></AlertDescription>
        </StatusAlert> : null}

        {required.roster.advisories.length ? <StatusAlert status="attention">
          <AlertTitle>A directive nothing can classify</AlertTitle>
          <AlertDescription><ul className="list-disc pl-5">{required.roster.advisories.map((advisory) => <li key={advisory}>{advisory}</li>)}</ul></AlertDescription>
        </StatusAlert> : null}
      </>}
      routeNote={required.ad_hoc.composes.length ? <p className="text-muted-foreground text-xs">
        On the ad-hoc route the launcher composes {required.ad_hoc.composes.length} {required.ad_hoc.composes.length === 1 ? "body" : "bodies"} itself: {required.ad_hoc.composes.join(", ")}.
      </p> : null}
      footerNote="A body this configuration composes is also under what a session loads below, where it can be read."
    />
  </section>
}

/* One configured agent the roster gives no loop.

   The same contract block as a seat's, on the one route configured for it.
   There is no roster entry, so the roster route's refusal — "add this line to
   [loops.<agent>]" — is a remedy nobody can write here, and printing it would
   send a reader to edit a section that does not exist (H-3912). What this
   agent's launch actually does is compose, so that is what is shown.

   No state, no spend and no receipt: none of them exist without a loop, and
   blanks in their place would read as a fault rather than as an absence. */
function AgentWithoutLoopRecord({ agent }: { agent: AgentWithoutLoop }) {
  const state = agentContractState(agent)
  return <section className="flex flex-col gap-3 border-l pl-3" aria-label={`${agent.id} required context`} data-agent-without-loop={agent.id}>
    <div className="flex flex-wrap items-baseline gap-2">
      <h3 className="text-sm font-medium">{agent.id}</h3>
      <Badge variant="outline">no Rev loop</Badge>
      <StatusBadge status={requiredContextRole(state)}>{CONTRACT_WORD[state]}</StatusBadge>
    </div>

    <ContractBody
      contract={agent.contract}
      alerts={<>
        {agent.ad_hoc.failures.length ? <StatusAlert status="failure">
          <AlertTitle>A session described from this profile cannot be given what it claims</AlertTitle>
          <AlertDescription><ul className="list-disc pl-5">{agent.ad_hoc.failures.map((failure) => <li key={failure}>{failure}</li>)}</ul></AlertDescription>
        </StatusAlert> : null}

        {agent.ad_hoc.advisories.length ? <StatusAlert status="attention">
          <AlertTitle>A directive nothing can classify</AlertTitle>
          <AlertDescription><ul className="list-disc pl-5">{agent.ad_hoc.advisories.map((advisory) => <li key={advisory}>{advisory}</li>)}</ul></AlertDescription>
        </StatusAlert> : null}
      </>}
      routeNote={agent.ad_hoc.composes.length ? <p className="text-muted-foreground text-xs">
        A session described from this profile is given {agent.ad_hoc.composes.length} {agent.ad_hoc.composes.length === 1 ? "body" : "bodies"} by the launcher itself: {agent.ad_hoc.composes.join(", ")}.
      </p> : null}
      footerNote="No run of this agent is measured here, because measurement follows a loop — the contract is policy, and nothing on this page claims a session received it."
    />
  </section>
}

/* Every configured agent with no loop, and the boundary of that claim.

   The roster holds loops, so for every launch before this the page counted its
   loops and called them the configured members — while four crew constitutions
   and four of GP's had contracts no surface could read. The roots searched and
   anything known to be missing are printed, so the completeness claim is one a
   reader can check instead of take. */
export function AgentsWithoutLoops({ agents }: { agents: AgentDiscovery | undefined }) {
  return <section className="flex flex-col gap-3" aria-label="Configured agents with no Rev loop">
    <h2 className="text-xs font-medium tracking-wide uppercase">Configured agents with no Rev loop</h2>
    {/* A document assembled without this half is an UNKNOWN, and it must not
        read as "every configured agent has a loop" — the same distinction the
        contract keeps between an undeliverable one and an agent that requires
        nothing. Named here rather than thrown, so one absent field does not
        take the rest of the page down with it. */}
    {!agents ? <StatusAlert status="attention">
      <AlertTitle>This reading is missing from the document</AlertTitle>
      <AlertDescription>
        Whether this installation configures an agent with no Rev loop was not answered by the server that assembled this
        document. That is unknown, not none — the table above is still every seat that has a loop.
      </AlertDescription>
    </StatusAlert> : <>
    <p className="text-muted-foreground text-xs">
      {agents.without_loops.length === 0
        ? "Every constitution configured beside the roster's own has a loop."
        : `${agents.without_loops.length} ${agents.without_loops.length === 1 ? "constitution sits" : "constitutions sit"} beside the ones the roster names with no [loops.<agent>] entry of their own. They cannot be launched from the roster, so what each would be given is the ad-hoc reading below.`}
      {" "}Found by searching {agents.roots.join(", ")} — the directory each configured constitution lives in. Nothing here takes a path from a request.
    </p>

    {agents.incomplete.length ? <StatusAlert status="attention">
      <AlertTitle>This list may be missing an agent</AlertTitle>
      <AlertDescription><ul className="list-disc pl-5">{agents.incomplete.map((reason) => <li key={reason}>{reason}</li>)}</ul></AlertDescription>
    </StatusAlert> : null}

    {agents.without_loops.map((agent) => <AgentWithoutLoopRecord key={agent.constitution} agent={agent} />)}
    </>}
  </section>
}

/* What a run's own records say: one word, derived here and coloured in
   Status.tsx. `stale` is its own word rather than folded into `unconfirmed`,
   because "no launch has ever been measured" and "a launch was measured and
   the host kept no prompt" are different things to do something about. */
export function evidenceState(evidence: ContractEvidence | undefined): "contradicted" | "unconfirmed" | "stale" | "confirmed" | "unmeasured" {
  if (!evidence) return "unmeasured"
  if (evidence.stale) return "stale"
  return evidence.delivery.state
}

const EVIDENCE_WORD: Record<string, string> = {
  contradicted: "a run did not get it",
  unconfirmed: "not confirmed by a run",
  stale: "no run measured",
  confirmed: "confirmed by a run",
  unmeasured: "",
}

const ITEM_EVIDENCE_NOTE: Record<ItemEvidence["state"], string> = {
  same_bytes: "the launch carried exactly these bytes",
  different_bytes: "carried, but the bytes have moved on since",
  not_supplied: "the launch did not carry it",
  unretained: "carried, but no digest was recorded to compare",
  unresolvable: "no body to compare against",
}

/* The receipt block: what one named settled launch's own records say about the
   contract above. Never merged into that block — a correct configuration whose
   newest evidence predates it must not read as a confirmed delivery, which is
   the whole shape of H-3896. */
export function ContractReceipt({ evidence }: { evidence: ContractEvidence | undefined }) {
  if (!evidence) return null
  const state = evidenceState(evidence)
  return <section className="flex flex-col gap-3" aria-label="Required context evidence">
    <div className="flex flex-wrap items-baseline gap-2">
      <h3 className="text-xs font-medium tracking-wide uppercase">What a real run actually received</h3>
      <StatusBadge status={contractEvidenceRole(state)}>{EVIDENCE_WORD[state]}</StatusBadge>
    </div>

    {evidence.stale ? <StatusAlert status="attention">
      <AlertTitle>Nothing has been measured for this seat</AlertTitle>
      <AlertDescription>{evidence.stale}</AlertDescription>
    </StatusAlert> : <>
      {evidence.delivery.state === "contradicted" ? <StatusAlert status="failure">
        <AlertTitle>A run did not receive what the contract requires</AlertTitle>
        <AlertDescription>{evidence.delivery.detail}</AlertDescription>
      </StatusAlert> : <p className="text-muted-foreground text-xs">{evidence.delivery.detail}</p>}

      {evidence.items.map((item) => <div key={item.rel} className="flex flex-wrap items-baseline gap-2 border-l pl-3" data-evidence-item={item.rel}>
        <span className="text-sm font-medium [overflow-wrap:anywhere]">{item.rel}</span>
        <Badge variant="outline">{item.state.replace(/_/g, " ")}</Badge>
        <span className="text-muted-foreground text-xs">{ITEM_EVIDENCE_NOTE[item.state]}</span>
      </div>)}

      {/* The policy axis, stated in words rather than coloured: a contract
          that moved since the launch is a doctrine edit, not a fault. */}
      <p className="text-muted-foreground text-xs">
        <span className="text-foreground font-medium">Which policy this is evidence about</span> — {evidence.policy.state}. {evidence.policy.detail}
      </p>

      <p className="text-muted-foreground text-xs">
        Measured from launch <code>{evidence.launch?.id}</code>, settled {evidence.launch?.settled_at} on {evidence.launch?.runtime}/{evidence.launch?.model} ({evidence.launch?.outcome}).
        It is a named settled launch and never "the latest": a seat's newest launch is usually the session doing the asking, which can never be settled from inside itself.
        {evidence.delivery.basis === "current"
          ? " This launch recorded no contract, so the comparison is against today's derivation — a weaker claim than one against the contract the launch itself ran under."
          : " The comparison is against the contract this launch recorded at the time, so it holds whatever has happened to the files since."}
      </p>
    </>}
  </section>
}

/* One word for a seat's authorship policy, strongest first. `seat_identity`
   outranks everything: it is unconditional and it is the incident. An unpinned
   author is next, because that is the condition the incident happened under.
   Written once and shared by the row badge and the sheet, so the two cannot
   disagree about the same seat. */
export function authorshipState(policy: SeatExecutionPolicy): "seat_identity" | "unset" | "unresolvable" | "enforced" {
  const a = policy.authorship
  if (a.author.name.state === "seat_identity" || a.author.email.state === "seat_identity") return "seat_identity"
  if (a.author.enforced) return "enforced"
  return a.author.name.state === "unresolvable" || a.author.email.state === "unresolvable" ? "unresolvable" : "unset"
}

/* Short enough for the member column at 390, which is where the first words
   written here were measured 8px over — and the longest of them was the RED
   one, so the badge would have broken the layout exactly when it mattered.
   `unset` and `unresolvable` share a word deliberately: on a scan surface they
   have the same consequence, the author is left to the session, and two words
   for one consequence reads as two different problems. The distinction is a
   state worth having and it is in the sheet, which has the room for it. */
const AUTHORSHIP_WORD: Record<string, string> = {
  seat_identity: "author is an agent",
  unset: "author not pinned",
  unresolvable: "author not pinned",
  enforced: "authorship pinned",
}

const IDENTITY_NOTE: Record<IdentityField["state"], string> = {
  resolved: "one config file sets it",
  overridden: "more than one config file sets it; git takes the last and both are listed",
  seat_identity: "this runtime's own committer address, written into git config — every commit from here attributes the work to an agent",
  unset: "git resolves nothing here, so there is no identity to pin",
  unresolvable: "git could not answer at this directory",
}

/* One git identity field, with every config file that sets it. The origins are
   shown and not just the effective value: a repo-local override is invisible
   in the value alone, and "whose config said this" is the first question asked
   of an attribution nobody expected. */
function IdentityLine({ label, field }: { label: string; field: IdentityField }) {
  return <div className="flex flex-col gap-1 border-l pl-3" data-identity-field={label}>
    <div className="flex flex-wrap items-baseline gap-2">
      <span className="text-muted-foreground text-xs">{label}</span>
      <span className="text-sm font-medium [overflow-wrap:anywhere]">{field.value ?? "—"}</span>
      {authorshipRole(field.state) === null && field.state === "resolved" ? null
        : <StatusBadge status={authorshipRole(field.state)}>{field.state.replace(/_/g, " ")}</StatusBadge>}
    </div>
    <p className="text-muted-foreground text-xs [overflow-wrap:anywhere]">
      {IDENTITY_NOTE[field.state]}{field.origins.length ? ` — ${field.origins.join(", ")}` : ""}
    </p>
  </div>
}

/* The execution-policy block: who a commit from this seat will be attributed
   to, read where the seat actually writes.

   Never merged into the contract block above. That one is what a launch owes a
   session; this is what the machine does when the session acts, and a seat can
   satisfy either while failing the other. The two fields are kept apart for
   git's own reason: COMMITTER is who made the commit — the seat, so
   `git log --committer=mason` answers in any repo — and AUTHOR is whose work
   it is, which stays Arthur's (H-787). The author half had to become a pin
   rather than a default because `GIT_COMMITTER_*` outranks `git -c user.name=`,
   so that command lands on the author instead and replaces Arthur in the one
   field nothing queries (H-3898: 70 such commits across nine repos). */
export function ExecutionPolicy({ policy }: { policy: SeatExecutionPolicy }) {
  const a = policy.authorship
  return <section className="flex flex-col gap-3" aria-label="Execution policy">
    {/* The authorship axis, wrapped so it is addressable by the name this
        installation serves in `axes` — as the memory and capability axes below
        already are. The region as a whole is three axes now, so a claim about
        one of them ("an enforced authorship policy takes no colour") has to be
        scoped to it or it reads the others' badges instead: that is exactly how
        verify-ui.mjs went red on the memory axis's correct amber (H-3946). */}
    <div className="flex flex-col gap-3" data-axis="authorship">
      <div className="flex flex-wrap items-baseline gap-2">
        <h3 className="text-xs font-medium tracking-wide uppercase">What the machine does when this seat commits</h3>
        {a.author.enforced ? null : <StatusBadge status="attention">author not pinned</StatusBadge>}
      </div>

      {a.unknown ? <StatusAlert status="attention">
        <AlertTitle>No authorship policy could be resolved</AlertTitle>
        <AlertDescription>{a.unknown}</AlertDescription>
      </StatusAlert> : null}

      {a.author.email.state === "seat_identity" || a.author.name.state === "seat_identity" ? <StatusAlert status="failure">
        <AlertTitle>Commits from this seat are attributed to an agent, not to Arthur</AlertTitle>
        <AlertDescription>
          The effective author identity at this cwd is this runtime's own committer address. Every commit made here
          records an agent as the author of Arthur's work, in the one field no audit query reads (H-3898).
        </AlertDescription>
      </StatusAlert> : null}

      <div className="flex flex-col gap-2">
        <p className="text-muted-foreground text-xs">
          <span className="text-foreground font-medium">Author</span> — whose work the commit is.
          {a.author.enforced
            ? " Pinned by the launcher from the machine's own git config at the directory below, so a session's own `git -c user.name=` cannot displace it. An explicit `--author=` still wins, correctly: `git am` and `git cherry-pick` have to preserve an outside contributor's author."
            : " Not pinned: the launcher has no identity to pin here and will not invent one, so this field is left to whatever the session does."}
        </p>
        <IdentityLine label="user.name" field={a.author.name} />
        <IdentityLine label="user.email" field={a.author.email} />
      </div>

      <div className="flex flex-col gap-2">
        <p className="text-muted-foreground text-xs">
          <span className="text-foreground font-medium">Committer</span> — who made the commit. Always the seat, so
          <code> git log --committer={a.committer.name}</code> answers in any repository without depending on an agent
          having read an instruction.
        </p>
        <div className="flex flex-wrap items-baseline gap-2 border-l pl-3">
          <span className="text-sm font-medium [overflow-wrap:anywhere]">{a.committer.name} &lt;{a.committer.email}&gt;</span>
          <Badge variant="outline">pinned</Badge>
        </div>
      </div>

      {/* The cwd actually read, and not the one the roster spells: a seat whose
          cwd is a symlink into another checkout commits through that checkout's
          config, and asking the spelled path is how a reader concludes the wrong
          repository's identity governs. */}
      <p className="text-muted-foreground text-xs [overflow-wrap:anywhere]">
        Read at <code>{a.real}</code>{a.real === a.cwd ? "" : <> (configured as <code>{a.cwd}</code>)</>}
        {a.git_dir ? <>, committing through <code>{a.git_dir}</code></> : ", which is not inside a git repository"}. Derived by <code>{a.derivation}</code>.
      </p>
    </div>

    <MemoryDestination policy={policy.memory} />
    <CapabilityScope policy={policy.capabilities} />

    {/* The installation's own list of the axes it states. A consumer reading an
        older Helmo sees a shorter list rather than a missing field, which is
        the distinction increment 10 had to measure by hand. */}
    <p className="text-muted-foreground text-xs">
      Axes stated by this installation: {policy.axes.join(", ")}.
    </p>
  </section>
}

/* Where a session at this seat is told to write durable learning (H-3899).

   Two readings and not one, because the two kinds of entry are closed by
   different things and only one of them ships with a release. A session the
   LAUNCHER starts is closed by its env override regardless of cwd. A desk
   session or a summon is closed only by the cwd's own project setting — and
   the host reads that setting from the session's cwd alone, with no walk up to
   the repo root, while it derives the memory directory FROM the repo root.
   That two-root mismatch is the incident: crew's switch sat at a repo root the
   host never read for a seat session, so it read as closed for 65 days while
   every seat was offered the one directory a guard denies every write to. A
   single boolean here would report exactly the state that went unseen. */
export function MemoryDestination({ policy }: { policy: MemoryPolicy }) {
  const setting = policy.project_setting
  return <div className="flex flex-col gap-2" data-axis="memory">
    <div className="flex flex-wrap items-baseline gap-2">
      <h3 className="text-xs font-medium tracking-wide uppercase">Where this seat writes durable learning</h3>
      {autoMemoryRole(setting.state) === null ? null
        : <StatusBadge status={autoMemoryRole(setting.state)}>{AUTO_MEMORY_WORD[setting.state]}</StatusBadge>}
    </div>

    {policy.unknown ? <StatusAlert status="attention">
      <AlertTitle>No memory destination could be resolved</AlertTitle>
      <AlertDescription>{policy.unknown}</AlertDescription>
    </StatusAlert> : null}

    <div className="flex flex-col gap-1 border-l pl-3">
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="text-muted-foreground text-xs">sessions this launcher starts</span>
        <span className="text-sm font-medium">{policy.launched === "closed" ? "host memory closed" : "host memory open"}</span>
      </div>
      <p className="text-muted-foreground text-xs [overflow-wrap:anywhere]">
        The launcher sets <code>{policy.launcher.variable}={policy.launcher.value}</code> for every session of every
        runtime it starts, whatever its cwd — a claude-named variable is inert in a codex session, and a seat whose
        choices rotate between runtimes would otherwise be covered or not depending on which route woke it.
      </p>
    </div>

    <div className="flex flex-col gap-1 border-l pl-3">
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="text-muted-foreground text-xs">a desk session or a summon here</span>
        <span className="text-sm font-medium">{UNLAUNCHED_WORD[policy.unlaunched]}</span>
      </div>
      <p className="text-muted-foreground text-xs [overflow-wrap:anywhere]">
        No launcher starts those, so only this cwd's own project setting closes the channel — and the host reads it
        at the cwd alone, never walking up to the repo root. {setting.note}
        {setting.origins.length > 1 ? ` Merged by key, last wins: ${setting.origins.join(", ")}.` : ""}
      </p>
    </div>

    <p className="text-muted-foreground text-xs [overflow-wrap:anywhere]">
      Read at <code>{policy.real}</code>{policy.real === policy.cwd ? "" : <> (configured as <code>{policy.cwd}</code>)</>}. Derived by <code>{policy.derivation}</code>.
    </p>
  </div>
}

/* One word per auto-memory state, short enough for a badge beside a heading.
   `unset` and `absent` share a word: on a scan surface they have the same
   consequence — the host offers its own directory — and two words for one
   consequence reads as two different problems. The distinction is a state
   worth having and it is in the note below, which has the room for it. */
const AUTO_MEMORY_WORD: Record<AutoMemorySetting["state"], string> = {
  closed: "closed at this cwd",
  open: "host memory open here",
  unset: "host memory open here",
  absent: "host memory open here",
  unreadable: "settings unreadable",
  no_cwd: "cwd not found",
}

const UNLAUNCHED_WORD: Record<MemoryPolicy["unlaunched"], string> = {
  closed: "host memory closed",
  open: "host memory open",
  unknown: "cannot be determined here",
}

/* What the work record refuses this seat's loop identity, and therefore does
   not offer it (H-3900).

   The list is the work record's OWN declaration, passed to this surface by the
   server that loads both — never a list this page keeps. That is the point of
   the axis: increment 9c narrowed the served catalog and nothing said so
   anywhere a reader could look, and a page that answered from a literal of its
   own would be the second derivation R-57 exists to remove, one package over.
   An installation served without the work record answers `unknown` rather than
   implying a scope of none. */
export function CapabilityScope({ policy }: { policy: CapabilityPolicy }) {
  return <div className="flex flex-col gap-2" data-axis="capabilities">
    <div className="flex flex-wrap items-baseline gap-2">
      <h3 className="text-xs font-medium tracking-wide uppercase">What this seat's sessions are not offered</h3>
      {capabilityScopeRole(policy.state) === null ? null
        : <StatusBadge status={capabilityScopeRole(policy.state)}>capability scope unknown</StatusBadge>}
    </div>

    {policy.unknown ? <StatusAlert status="attention">
      <AlertTitle>This installation cannot say what it withholds</AlertTitle>
      <AlertDescription>{policy.unknown}</AlertDescription>
    </StatusAlert> : null}

    <p className="text-muted-foreground text-xs [overflow-wrap:anywhere]">
      An unattended iteration binds the session identity <code>{policy.session}</code>, and the work record reads that
      stamp alone: stating a different <code>kind</code> does not make an iteration an orchestrator or the human, which
      is how one gate was shed before it read the stamp (H-3612).
      {policy.state === "resolved" && !policy.unattended
        ? " This identity is not read as an unattended iteration, so nothing is withheld from it."
        : ""}
    </p>

    {policy.withheld.length ? <div className="flex flex-col gap-2">
      {policy.withheld.map((w) => <div key={w.tool} className="flex flex-col gap-1 border-l pl-3" data-withheld={w.tool}>
        <div className="flex flex-wrap items-baseline gap-2">
          <code className="text-sm font-medium [overflow-wrap:anywhere]">{w.tool}</code>
          <Badge variant="outline">not offered</Badge>
        </div>
        <p className="text-muted-foreground text-xs [overflow-wrap:anywhere]">{w.because}</p>
      </div>)}
      <p className="text-muted-foreground text-xs">
        Withheld because they would only be refused. The escalation routes a loop does have — returning a ticket to
        Arthur, withdrawing its own ask, filing a new one — are untouched. Derived by <code>{policy.derivation}</code>.
      </p>
    </div> : null}
  </div>
}

function MemberRecord({ member, basis }: { member: Member; basis: TeamData["basis"] }) {
  const { context, spend } = member
  const peak = Math.max(1, ...spend.by_day.map((day) => day.tokens))
  return <>
    <SheetHeader className="border-b pr-12">
      <SheetTitle className="break-words">{member.name}</SheetTitle>
      <SheetDescription asChild><div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
        <StatusBadge status={loopStateRole(member.state)}>{member.state}</StatusBadge>
        <span>{member.workstream}</span>
        <span>{member.models.length > 1
          ? `configured: ${member.models.join(", ")} — chosen by ${member.routing}`
          : `configured: ${member.runtime} · ${member.model}`}</span>
      </div></SheetDescription>
    </SheetHeader>
    <div className="flex flex-col gap-5 overflow-y-auto p-4">
      <section className="flex flex-col gap-2" aria-label="Configured context">
        <h3 className="text-xs font-medium tracking-wide uppercase">Configured context</h3>
        <Composition context={context} />
        <CompositionLegend context={context} />
        {/* The one number this page refuses to invent. A model's context window
            is not a configured cap, and showing one as the other is how a
            reader concludes a seat has room it was never given. */}
        <p className="text-muted-foreground text-xs">
          Per-file caps are each file's own <code>cap_tokens</code>. No whole-session cap is configured
          anywhere, so none is shown — and a model's context window is not one. Measured with {context.tokenizer}.
        </p>
      </section>

      <RequiredContext required={member.required_context} />

      <ContractReceipt evidence={member.required_context_evidence} />

      <ExecutionPolicy policy={member.execution_policy} />

      <section className="flex flex-col gap-3" aria-label="Files">
        <h3 className="text-xs font-medium tracking-wide uppercase">What a session loads</h3>
        {context.composed.profile ? <FileLine file={context.composed.profile} role="profile" member={member.id} /> : null}
        {context.composed.skills.map((file) => <FileLine key={file.path} file={file} role="skill" member={member.id} />)}
        {context.composed.skills.length ? <p className="text-muted-foreground text-xs">Plus {count(context.composed.framing.tokens)} tokens that belong to no file: {context.composed.framing.note}</p> : null}
        <p className="text-muted-foreground text-xs">{context.discovered.note}</p>
        {context.discovered.files.map((file) => <FileLine key={file.path} file={file} role="working tree" member={member.id} />)}
      </section>

      <section className="flex flex-col gap-3" aria-label="Memory">
        <h3 className="text-xs font-medium tracking-wide uppercase">Memory — available, not loaded</h3>
        <p className="text-muted-foreground text-xs">{context.memory.note}</p>
        {context.memory.configured && context.memory.files ? <p className="text-sm tabular-nums">{count(context.memory.files)} files · roughly {count(context.memory.tokens)} tokens if every one were read</p> : null}
        {context.memory.index ? <FileLine file={context.memory.index} role="memory index" member={member.id} /> : null}
      </section>

      <section className="flex flex-col gap-2" aria-label="Not measured">
        <h3 className="text-xs font-medium tracking-wide uppercase">Not measured</h3>
        <ul className="text-muted-foreground list-disc pl-5 text-xs">
          {context.unmeasured.map((item) => <li key={item}>{item}</li>)}
        </ul>
        <p className="text-muted-foreground text-xs">Real tokens in every session that nothing here can count. The startup total above is not the whole of what a session carries.</p>
      </section>

      <section className="flex flex-col gap-3" aria-label="Usage">
        <h3 className="text-xs font-medium tracking-wide uppercase">Usage · {PERIOD_LABEL[spend.period] ?? spend.period}</h3>
        <p className="text-sm tabular-nums">{count(spend.tokens)} tokens · {dollars(spend.usd)} notional · {count(spend.sessions)} metered {spend.sessions === 1 ? "session" : "sessions"}</p>
        {spend.unknown_sessions ? <Alert><AlertTitle>{count(spend.unknown_sessions)} {spend.unknown_sessions === 1 ? "session" : "sessions"} the runtime did not meter</AlertTitle><AlertDescription>Counted here, and absent from the totals above — not added as zero.</AlertDescription></Alert> : null}
        {spend.by_model.length ? <table className="text-xs">
          {/* The counterpart to the configured selection above: this is the
              only reading on the page taken from what sessions really did. */}
          <caption className="text-muted-foreground pb-1 text-left">What ran, by model</caption>
          <tbody>{spend.by_model.map((model) => <tr key={`${model.runtime}/${model.model}`}>
            <th scope="row" className="pr-3 text-left font-normal [overflow-wrap:anywhere]">{model.model}</th>
            <td className="pr-3 tabular-nums">{count(model.tokens)} tok</td>
            <td className="pr-3 tabular-nums">{dollars(model.usd)}</td>
            <td className="tabular-nums">{count(model.sessions)}×</td>
          </tr>)}</tbody>
        </table> : null}
        {/* The trend, and nothing more than the daily sums the log supports. */}
        {spend.by_day.length > 1 ? <div className="flex flex-col gap-1">
          <p className="text-muted-foreground text-xs">By day</p>
          <div className="flex h-12 items-end gap-0.5" role="img" aria-label={`Tokens by day: ${spend.by_day.map((day) => `${day.day} ${count(day.tokens)}`).join(", ")}`}>
            {spend.by_day.map((day) => <div key={day.day} className="bg-chart-1 min-h-px w-full rounded-sm" style={{ height: `${(day.tokens / peak) * 100}%` }} />)}
          </div>
          <p className="text-muted-foreground text-xs tabular-nums">{spend.by_day[0]!.day} → {spend.by_day.at(-1)!.day}</p>
        </div> : null}
        <p className="text-muted-foreground text-xs">{basis.dollars}</p>
        <p className="text-muted-foreground text-xs">{basis.tokens}</p>
        <p className="text-muted-foreground text-xs">{basis.coverage}</p>
      </section>

      {/* Work, plainly. It takes no assignee query, and a link that implied
          one would filter nothing while reading as though it had. Current
          assignments are Work's own reading; this view does not reproduce them. */}
      <Button variant="outline" size="sm" asChild><a href="/work">Open Work</a></Button>
    </div>
  </>
}

function columnsFor(open: (id: string, from?: HTMLElement) => void): RecordColumn<Member>[] {
  return [
    expandColumn<Member>((member) => `Show ${member.name}'s context`),
    {
      id: "member",
      header: () => "Member",
      cell: ({ row }) => {
        const member = row.original
        return <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="link" className="h-auto p-0 text-sm font-medium" onClick={(event) => open(member.id, event.currentTarget)}>{member.name}</Button>
            <StatusBadge status={loopStateRole(member.state)}>{member.state}</StatusBadge>
            {/* A refusal belongs on the row, not only behind an expander: a
                seat the launcher turns away is down now, and reading every
                sheet to find it is how it stayed invisible for a month. */}
            {contractState(member.required_context) === "honoured" ? null
              : <StatusBadge status={requiredContextRole(contractState(member.required_context))}>{CONTRACT_WORD[contractState(member.required_context)]}</StatusBadge>}
            {/* The receipt word beside the policy word, never instead of it: a
                seat can be configured correctly and still have no run that
                demonstrates it, and that is the pair a reader needs. */}
            {evidenceState(member.required_context_evidence) === "contradicted"
              ? <StatusBadge status={contractEvidenceRole("contradicted")}>{EVIDENCE_WORD["contradicted"]}</StatusBadge> : null}
            {/* The execution-policy word, on the same grounds: a seat whose
                commits are attributed to an agent is doing it on every commit
                now, and the finding that opened H-3898 came from an unrelated
                audit stumbling on two of them. */}
            {authorshipState(member.execution_policy) === "enforced" ? null
              : <StatusBadge status={authorshipRole(authorshipState(member.execution_policy))}>{AUTHORSHIP_WORD[authorshipState(member.execution_policy)]}</StatusBadge>}
          </div>
          <span className="text-muted-foreground text-xs [overflow-wrap:anywhere]">{member.workstream} · {configured(member)}</span>
        </div>
      },
      meta: { className: recordColumn },
    },
    /* The subject of the view, so it is the widest declared column and sits
       inside a 390 window beside the member. */
    { id: "context", header: () => "Context", cell: ({ row }) => <Composition context={row.original.context} />, meta: { className: "w-32" } },
    { id: "memory", header: () => "Memory", cell: ({ row }) => <span className="text-xs tabular-nums">{row.original.context.memory.configured ? `${count(row.original.context.memory.files)} files` : "—"}</span>, meta: { className: "w-24" } },
    { id: "tokens", header: () => "Tokens", cell: ({ row }) => <span className="tabular-nums">{tokens(row.original.spend.tokens)}</span>, meta: { className: "w-24 text-right tabular-nums" } },
    { id: "cost", header: () => "Notional", cell: ({ row }) => <span className="tabular-nums">{dollars(row.original.spend.usd)}</span>, meta: { className: "w-24 text-right tabular-nums" } },
  ]
}

export function TeamView({ data, period, onPeriodChange }: { data: TeamData; period: string; onPeriodChange: (period: string) => void }) {
  const [expanded, setExpanded] = React.useState<ExpandedState>({})
  const [openId, setOpenId] = React.useState("")
  /* One Sheet for every row, as Roadmap's is: Radix returns focus to a trigger
     this Sheet does not have, so the opening control is remembered and restored
     through the documented onCloseAutoFocus. */
  const opener = React.useRef<HTMLElement | null>(null)
  const openRecord = React.useCallback((id: string, from?: HTMLElement) => { opener.current = from ?? null; setOpenId(id) }, [])
  const columns = React.useMemo(() => columnsFor(openRecord), [openRecord])
  const open = data.loops.find((member) => member.id === openId)
  const over = data.loops.flatMap((member) => [
    ...(member.context.composed.profile ? [member.context.composed.profile] : []),
    ...member.context.composed.skills, ...member.context.discovered.files,
  ]).filter((file) => file.state === "over" || file.state === "unreadable")
  const refused = data.loops.filter((member) => contractState(member.required_context) === "refused")
  const contradicted = data.loops.filter((member) => evidenceState(member.required_context_evidence) === "contradicted")
  const unseated = (data.agents?.without_loops ?? []).filter((agent) => agentContractState(agent) === "refused")

  return <>
    {/* The alert's role is the strongest of the roles its own files carry, read
        from `contextFileRole` rather than decided a second time here: Status.tsx
        is the only place a status meaning is written, and a view that re-derives
        one is how the same state ends up two colours on two surfaces. */}
    {over.length ? <StatusAlert status={over.map((file) => contextFileRole(file.state)).includes("failure") ? "failure" : "attention"}>
      <AlertTitle>{over.length} configured {over.length === 1 ? "file needs" : "files need"} your attention</AlertTitle>
      <AlertDescription>{over.map((file) => `${file.name} (${file.state === "unreadable" ? "cannot be read" : `${count(file.tokens)} over a cap of ${count(file.cap!)}`})`).join("; ")}</AlertDescription>
    </StatusAlert> : null}

    {/* The contract's own alert, kept apart from the file alert above it: one
        is a cap or an unreadable file, the other a seat whose constitution
        claims a body this configuration does not hand over. Collapsing them
        would put the incident's own failure mode under a heading about caps. */}
    {refused.length ? <StatusAlert status="failure">
      <AlertTitle>{refused.length} {refused.length === 1 ? "seat is" : "seats are"} refused for missing required context</AlertTitle>
      <AlertDescription>{refused.map((member) => member.name).join("; ")} — open a member for the exact line that fixes it.</AlertDescription>
    </StatusAlert> : null}

    {/* And the receipt's own alert. A seat here is not necessarily misconfigured
        now: its newest measured run may predate the fix. That is why this is a
        separate alert from the refusal above rather than a louder version of
        it — the two answer different questions and can disagree. */}
    {contradicted.length ? <StatusAlert status="failure">
      <AlertTitle>{contradicted.length} {contradicted.length === 1 ? "seat's measured run" : "seats' measured runs"} did not receive required context</AlertTitle>
      <AlertDescription>{contradicted.map((member) => member.name).join("; ")} — open a member for the launch this is measured from and whether the configuration has changed since.</AlertDescription>
    </StatusAlert> : null}

    {/* And an agent with no loop can be misconfigured too. Its own alert, not
        folded into the seat refusal above: no loop is down, nothing is being
        stopped right now, and the remedy is in the profile or the missing body
        rather than in a roster line. Saying "seats are refused" about one
        would send a reader looking for a stopped loop that does not exist. */}
    {unseated.length ? <StatusAlert status="failure">
      <AlertTitle>{unseated.length} configured {unseated.length === 1 ? "agent with no loop claims context it cannot be given" : "agents with no loop claim context they cannot be given"}</AlertTitle>
      <AlertDescription>{unseated.map((agent) => agent.id).join("; ")} — no loop is stopped by this; a session described from one of these profiles would be. The detail is below the table.</AlertDescription>
    </StatusAlert> : null}

    <div className="flex flex-wrap items-center justify-between gap-2">
      {/* Two counts, because one of them used to stand for both: "configured
          members" counted the loops while four configured agents had no row at
          all, which is the completeness claim R-57 contradicts. */}
      <p className="text-muted-foreground text-sm">
        {data.loops.length} configured {data.loops.length === 1 ? "member" : "members"} with a Rev loop
        {data.agents?.without_loops.length ? ` · ${data.agents.without_loops.length} configured without one` : null}
      </p>
      <div className="flex flex-wrap gap-1" role="group" aria-label="Usage period">
        {data.periods.map((option) => <Button
          key={option}
          size="sm"
          variant={option === period ? "default" : "outline"}
          aria-pressed={option === period}
          onClick={() => onPeriodChange(option)}
        >{PERIOD_LABEL[option] ?? option}</Button>)}
      </div>
    </div>

    <RecordTable<Member>
      label="Team"
      /* The five fixed columns above (44 + 128 + 96 + 96 + 96) plus a 160px
         member floor. The floor is what decides where the fold falls at 390:
         the member and its configured context are the two columns that have to
         be readable without scrolling, and 44 + 160 + 128 keeps both inside the
         window with room to spare. Memory, tokens and notional spend are what
         the region's label offers to scroll for. */
      minWidth="min-w-[620px]"
      /* Measured on the live app at 390: member ends at x204 and context at
         x332, inside a 356px container, so both clear the fold by 24px — the
         same clearance Work's state has. Memory straddles it and tokens and
         notional sit beyond, which is the horizontal scroll every view in the
         estate has and not a defect; what the fold must never cut is these
         two. */
      aboveFold={["member", "context"]}
      columns={columns}
      rows={data.loops}
      rowId={(member) => member.id}
      expanded={expanded}
      onExpandedChange={setExpanded}
      empty="No team members are configured."
      renderExpanded={(member) => <div className="flex flex-col items-start gap-2">
        <CompositionLegend context={member.context}>
          <li className="text-muted-foreground">{member.context.memory.configured ? `${count(member.context.memory.files)} memory files available, not loaded` : "no memory directory configured"}</li>
        </CompositionLegend>
        <Button variant="outline" size="sm" onClick={(event) => openRecord(member.id, event.currentTarget)}>
          Open {member.name} — files, caps and usage
        </Button>
      </div>}
    />

    <p className="text-muted-foreground text-xs">
      Configured context is what a session is set up to load, not an observed live window; token figures are measured
      with {data.tokenizer} and exclude what no one here can count. {data.basis.dollars} {data.basis.coverage}
    </p>
    {/* The boundary of "every configured agent" — now a section rather than a
        sentence excusing its absence. The table above is every seat with a
        loop, with its state, spend and receipts; this is every other
        constitution this installation configures, with the one thing it
        has. The summon route is still served outside Helmo, which each
        contract's own route block says in its own words. */}
    <AgentsWithoutLoops agents={data.agents} />

    <Sheet open={!!open} onOpenChange={(next) => { if (!next) setOpenId("") }}>
      <SheetContent
        className="gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-xl"
        onCloseAutoFocus={(event) => { if (opener.current?.isConnected) { event.preventDefault(); opener.current.focus() } }}
      >
        {open ? <MemberRecord member={open} basis={data.basis} />
          : <SheetHeader><SheetTitle>No member</SheetTitle></SheetHeader>}
      </SheetContent>
    </Sheet>
  </>
}
