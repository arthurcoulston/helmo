import { FunctionsView, type FunctionsData } from "./FunctionsView"
import { TeamView, type TeamData } from "./TeamView"
import { RuntimeView, type RuntimeData } from "./RuntimeView"
import * as React from "react"
import { RoadmapView, type RoadmapData } from "./RoadmapView"
import { CopyReference, TicketDetails, WorkRecord, filterWorkRows, type WorkRecordData } from "./WorkRecord"
import { time } from "./RecordTable"
import { RecentResults, resultsOf } from "./RecentResults"
import { TeamActivity, activityOf } from "./TeamActivity"
import { Runway, runwayOf } from "./Runway"
import { TeamNow, teamNowOf } from "./TeamNow"
import { RoadmapNow, roadmapNowOf } from "./RoadmapNow"
import { IncidentsView, type IncidentsData } from "./IncidentsView"
import { IncidentNoticeBand, incidentNoticesOf } from "./IncidentNotices"
import { HistoryView, type HistoryData } from "./HistoryView"
import {
  ActivityIcon,
  ChevronRightIcon,
  ClipboardListIcon,
  LayoutDashboardIcon,
  ChartNoAxesCombinedIcon,
  SirenIcon,
  MapIcon,
  RepeatIcon,
  MoonIcon,
  SquareArrowOutUpRightIcon,
  SunIcon,
  UsersIcon,
  type LucideIcon,
} from "lucide-react"
import { useTheme } from "@/components/theme-provider"

import { AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { inkRole, StatusAlert, StatusBadge, type StatusRole } from "./Status"
/* The four approved status tokens. Here rather than in Status.tsx because a
   Node-rendered proof of those components has no loader for a stylesheet. */
import "./status.css"
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
} from "@/components/ui/breadcrumb"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import { Separator } from "@/components/ui/separator"
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar"
import { Skeleton } from "@/components/ui/skeleton"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"

type Link = { label: string; href: string }
type Record_ = {
  id?: string
  title?: string
  name?: string
  installation?: string
  status?: string
  state?: string
  body?: string
  detail?: string
  links?: Link[]
}

type Destination = {
  id: string
  label: string
  href: string
  icon: LucideIcon
  rendered: boolean
}

const DESTINATIONS: Destination[] = [
  {
    id: "overview",
    label: "Overview",
    href: "/overview",
    icon: LayoutDashboardIcon,
    rendered: true,
  },
  {
    id: "work",
    label: "Work",
    href: "/work",
    icon: ClipboardListIcon,
    rendered: true,
  },
  { id: "functions", label: "Functions", href: "/functions", icon: RepeatIcon, rendered: true },
  { id: "incidents", label: "Incidents", href: "/incidents", icon: SirenIcon, rendered: true },
  { id: "history", label: "History", href: "/history", icon: ChartNoAxesCombinedIcon, rendered: true },
  {
    id: "roadmap",
    label: "Roadmap",
    href: "/roadmap",
    icon: MapIcon,
    rendered: true,
  },
  { id: "team", label: "Team", href: "/team", icon: UsersIcon, rendered: true },
  {
    id: "runtime",
    label: "Runtime",
    href: "/run",
    icon: ActivityIcon,
    rendered: true,
  },
]

function activeArea(defaultArea: string) {
  const path = window.location.pathname.replace(/\/$/, "") || DESTINATIONS.find((d) => d.id === defaultArea)!.href
  if (/^\/incidents\/H-\d+$/.test(path)) return DESTINATIONS.find((d) => d.id === "incidents")!
  return DESTINATIONS.find((d) => d.rendered && d.href === path) ?? DESTINATIONS[0]
}

/* The API document's payload is a record list under one of several keys, or a
   single record. Every Helmo area answers one of these shapes, and the view
   has never needed to know which. */
function records(data: unknown): Record_[] {
  if (Array.isArray(data)) return data as Record_[]
  if (data && typeof data === "object") {
    for (const key of ["records", "projects", "loops"] as const) {
      const value = (data as Record<string, unknown>)[key]
      if (Array.isArray(value)) return value as Record_[]
    }
    return [data as Record_]
  }
  return []
}

type AreaState =
  | { status: "loading" }
  | { status: "ready"; records: Record_[]; data: unknown; readAt: string; warning?: string }
  | { status: "error"; message: string }

function useFragment() {
  const [id, setId] = React.useState(location.hash.slice(1))
  React.useEffect(() => {
    const changed = () => setId(location.hash.slice(1))
    window.addEventListener("hashchange", changed)
    return () => window.removeEventListener("hashchange", changed)
  }, [])
  return id
}

/* `extra` is the area's own query, owned by the view above: Team's usage
   period is a reading the reader chooses, and it has to reach the server
   because the server is what windows the token-log. It is part of the deps, so
   choosing a period re-reads rather than waiting for the fifteen-second poll. */
function useArea(area: string, selected: string, extra: Record<string, string> = {}): AreaState {
  const [state, setState] = React.useState<AreaState>({ status: "loading" })
  React.useEffect(() => {
    const controller = new AbortController()
    let pending = false
    async function read() {
      if (pending) return
      pending = true
      try {
        const query = new URLSearchParams()
        if (area === "work") {
          const search = new URLSearchParams(location.search)
          if (search.get("whole") === "1") {
            query.set("whole", "1")
            // The archive is paged (ARCHIVE_PAGE rows a response), so the
            // offset the reader navigated to travels with the read.
            if (search.get("cursor")) query.set("cursor", search.get("cursor")!)
          }
          if (/^H-\d+$/.test(selected)) query.set("ticket", selected)
        }
        for (const [key, value] of Object.entries(extra)) query.set(key, value)
        const detail = area === "incidents" ? /^\/incidents\/(H-\d+)$/.exec(location.pathname)?.[1] : undefined
        const response = await fetch(`/api/v1/${area}${detail ? `/${detail}` : query.size ? `?${query}` : ""}`, { headers: { accept: "application/json" }, signal: controller.signal })
        if (!response.ok) throw new Error(`${response.status} ${response.statusText}`)
        const document_ = await response.json()
        if (document_.api !== "helmo/v1" || document_.area !== area) throw new Error("Unexpected API document")
        if (!controller.signal.aborted) setState({ status: "ready", records: records(document_.data), data: document_.data, readAt: new Date().toLocaleTimeString() })
      } catch (error) {
        if (!controller.signal.aborted) setState((old) => {
          const message = error instanceof Error ? error.message : String(error)
          return old.status === "ready" ? { ...old, warning: message } : { status: "error", message }
        })
      } finally { pending = false }
    }
    void read()
    const timer = window.setInterval(read, 15_000)
    return () => { controller.abort(); clearInterval(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [area, selected, JSON.stringify(extra)])
  return state
}

function RecordCard({ record }: { record: Record_ }) {
  const title = record.title ?? record.name ?? record.installation ?? "Record"
  const state = record.status ?? record.state
  const body = record.body ?? record.detail
  return (
    <Card id={record.id}>
      <CardHeader>
        {record.id ? (
          <div className="font-mono text-xs text-muted-foreground">
            {record.id}
          </div>
        ) : null}
        <CardTitle>{title}</CardTitle>
        {state ? (
          <div>
            <Badge variant="secondary">{state}</Badge>
          </div>
        ) : null}
      </CardHeader>
      {body ? (
        <CardContent className="text-sm text-muted-foreground">
          {body}
        </CardContent>
      ) : null}
      {record.links?.length ? (
        <CardFooter className="flex-wrap gap-2">
          {record.links.map((link) => (
            <Button key={link.href} variant="outline" size="sm" asChild>
              <a href={link.href}>{link.label}</a>
            </Button>
          ))}
        </CardFooter>
      ) : null}
    </Card>
  )
}

/* ---------- Work: the three things that can be awaiting the operator ----------

   A decision, an action and a sitting share a place on the page and nothing
   else. What differs is the RESPONSE, and the response is the whole point:
   a decision comes back as permission, an action comes back as a report that
   something in the world has already changed, and a sitting comes back in the
   sitting itself — so that card carries no control at all. Two controls that
   look alike is exactly how the three got confused (R-42 I13), which is why
   Ratify is the filled button, "I've done it" is an outline, and a sitting has
   neither.

   Everything these cards read is presented by the server (packages/work
   `awaitingDocument`): the option letters, so "b" means one option whether
   the operator is reading this page or a relayed phone queue, and the fingerprints,
   which are the consent tokens the write routes re-check inside their
   transaction. Nothing here recomputes either. */

type AwaitingOption = { letter: string; label: string; consequence: string }

type AwaitingCommon = {
  id: string
  title: string
  workstream: string
  project: string | null
  blast_radius: string | null
}

type Decision = AwaitingCommon & {
  unreadable?: true
  fingerprint?: string
  question?: string
  recommendation?: string
  why_not_act?: string
  situation?: string
  options?: AwaitingOption[]
  if_unanswered?: string
}

type ActionRequest_ = AwaitingCommon & {
  fingerprint: string
  action: string
  why_human: string
  situation: string
  if_unanswered?: string
}

type Sitting = AwaitingCommon & {
  release: boolean
  sitting: string | null
  sitting_with: string | null
  why_human?: string
  waits_on: string[]
}

type Awaiting = {
  operator: string | null
  token: string
  decisions: Decision[]
  actions: ActionRequest_[]
  sittings: Sitting[]
}

function awaitingOf(data: unknown): Awaiting | null {
  const value = (data as { awaiting?: Awaiting } | null)?.awaiting
  return value && Array.isArray(value.decisions) ? value : null
}

type Recording =
  | { state: "idle" }
  | { state: "busy"; message: string }
  | { state: "done"; message: string }
  | { state: "failed"; message: string }

/** Recording a decision and reporting an action share this choreography and
 *  nothing else: two routes, two payload shapes, two fingerprints. They are
 *  together because the disable-send-reload sequence is identical and a second
 *  copy of it drifts; they stay distinguishable because the caller names the
 *  route and builds the body, and a card that offers one never offers the
 *  other.
 *
 *  The route is relative on purpose: this view is served at `/work` and at
 *  `/work/`, and a relative "answer" resolves correctly under both. */
function useRecording(token: string) {
  const [recording, setRecording] = React.useState<Recording>({ state: "idle" })

  const send = async (route: "answer" | "acted" | "seen", body: object) => {
    const acting = route === "acted" || route === "seen"
    /* An answer is being recorded; an action already happened somewhere else,
       and a notice was already read, and this only writes it down. The words
       say which. */
    setRecording({ state: "busy", message: acting ? "noting it…" : "recording…" })
    try {
      const response = await fetch(route, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-helmo-answer": token,
        },
        body: JSON.stringify(body),
      })
      /* Read as text first: a route or proxy that is not the recording one
         answers plain text, and parsing that as JSON put a SyntaxError on the
         card in place of what the server said (H-2537). */
      const text = await response.text()
      let out: { error?: string } = {}
      try {
        out = JSON.parse(text) as { error?: string }
      } catch {
        out = { error: `${response.status}: ${text.trim().slice(0, 120) || response.statusText}` }
      }
      if (!response.ok) {
        throw new Error(out.error ?? (acting ? "report failed" : "answer failed"))
      }
      setRecording({ state: "done", message: acting ? "noted ✓" : "recorded ✓" })
      setTimeout(() => location.reload(), 400)
    } catch (error) {
      setRecording({
        state: "failed",
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /* Sending and sent both hold the controls shut. Re-enabling on success would
     offer a second click in the gap before the reload, against a fingerprint
     the first click has already spent. */
  const shut = recording.state === "busy" || recording.state === "done"
  return { recording, send, shut }
}

function RecordingStatus({ recording }: { recording: Recording }) {
  return (
    <span
      role="status"
      aria-live="polite"
      className={
        recording.state === "failed"
          ? `text-xs ${inkRole("failure")}`
          : "text-muted-foreground text-xs"
      }
    >
      {recording.state === "idle" ? "" : recording.message}
    </span>
  )
}

/** Each card names its own kind, in the same place, in words. The reader
 *  settles "what is being asked of me" from the chip, not from the control.
 *
 *  All three kinds carry the same amber, because what they have in common is
 *  exactly what the colour says — this one needs the operator. They stay distinct the
 *  way they already did and the way that survives being read aloud: the words,
 *  the icon and the control. A fourth colour per kind would make amber mean
 *  "decision" and leave nothing meaning "yours". A request too broken to read
 *  is the exception: it is a failure of the record, not a thing to answer. */
function KindChip({ status = "attention", children }: { status?: StatusRole; children: React.ReactNode }) {
  return <StatusBadge variant="outline" status={status} className="whitespace-normal">{children}</StatusBadge>
}

function RequestMeta({ request }: { request: AwaitingCommon }) {
  return (
    <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
      <a className="font-mono" href={`#${request.id}`}>{request.id}</a>
      <CopyReference value={request.id} />
      <span>{request.workstream}</span>
      {request.project ? <span>{request.project}</span> : null}
      {/* "none" is the default and saying it on every card is noise: the
          badge exists to mark work that reaches further than nowhere. */}
      {request.blast_radius && request.blast_radius !== "none" ? (
        <span>reaches: {request.blast_radius}</span>
      ) : null}
    </div>
  )
}

/** The one line a reader needs, labelled with what kind of line it is. */
function AskLine({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <p className="text-sm">
      <span className="text-muted-foreground mr-2 text-xs font-medium tracking-wide uppercase">
        {label}
      </span>
      {children}
    </p>
  )
}

/** The supporting situation stays one disclosure below the decision (H-974):
 *  what is being asked comes first, why it is being asked is available. */
function Context({ situation }: { situation: string }) {
  return (
    <Collapsible>
      <CollapsibleTrigger asChild>
        <Button variant="ghost" size="sm" className="group -ml-2">
          <ChevronRightIcon className="transition-transform group-data-[state=open]:rotate-90" />
          Context
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="text-muted-foreground pt-2 text-sm">
        {situation}
      </CollapsibleContent>
    </Collapsible>
  )
}

function Silence({ line }: { line?: string }) {
  if (!line) return null
  return (
    <p className="text-muted-foreground text-xs">⏱ If unanswered: {line}</p>
  )
}

/** Awaiting the operator with neither a decision nor an action on it.
 *
 *  Nothing legal writes this — but an imported row carries its status straight
 *  into the tickets table with no request, and a renderer that assumes a
 *  question drew NOTHING for it while still counting it in "awaits you". That
 *  is the one failure the operator can neither see nor recover from, so it
 *  gets a card that says what is missing. */
function UnreadableCard({ request }: { request: Decision }) {
  return (
    <Card id={request.id}>
      <CardHeader>
        <RequestMeta request={request} />
        <CardTitle className="text-base">{request.title}</CardTitle>
        <div>
          <KindChip status="failure">⚠ Request unreadable</KindChip>
        </div>
      </CardHeader>
      <CardContent>
        <AskLine label="Nothing recorded">
          <span className="text-muted-foreground">
            awaiting you, but carrying neither a decision nor an action — the
            ticket's own timeline is where what it asked for survives
          </span>
        </AskLine>
      </CardContent>
    </Card>
  )
}

function DecisionCard({
  request,
  awaiting,
}: {
  request: Decision
  awaiting: Awaiting
}) {
  const { recording, send, shut } = useRecording(awaiting.token)
  if (request.unreadable || !request.fingerprint) {
    return <UnreadableCard request={request} />
  }

  const answer = (body: object) =>
    send("answer", {
      ticket_id: request.id,
      question_fingerprint: request.fingerprint,
      ...body,
    })

  /* Ratifying needs something to ratify. `returnToHuman` always writes a
     recommendation, so a question without one is an imported or damaged row —
     and the write route refuses it. Drawing the button anyway offers a click
     that cannot succeed, which reads as a broken page rather than as a record
     that is missing a field. */
  const ratifiable = Boolean(request.recommendation?.trim())
  const answerable = ratifiable || Boolean(request.options?.length)

  return (
    <Card id={request.id}>
      <CardHeader>
        <RequestMeta request={request} />
        <CardTitle className="text-base">{request.title}</CardTitle>
        <div>
          <KindChip>❓ Decision needed</KindChip>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <AskLine label="Issue">{request.question}</AskLine>
        {request.options?.length ? (
          <div className="flex flex-col gap-2">
            {request.options.map((option) => {
              const face = (
                <>
                  <Badge variant="secondary" className="font-mono">
                    {option.letter}
                  </Badge>
                  <span className="font-medium">{option.label}</span>
                  <span className="text-muted-foreground">
                    {option.consequence}
                  </span>
                </>
              )
              /* Every offered choice is an answer surface when an operator is
                 configured, and plain text when one is not. */
              return awaiting.operator ? (
                <Button
                  key={option.letter}
                  type="button"
                  variant="outline"
                  disabled={shut}
                  className="h-auto flex-wrap justify-start gap-2 py-2 text-left whitespace-normal"
                  aria-label={`Choose ${option.letter}: ${option.label} — ${option.consequence}`}
                  onClick={() => answer({ choice: option.letter })}
                >
                  {face}
                </Button>
              ) : (
                <div
                  key={option.letter}
                  className="flex flex-wrap items-center gap-2 py-2 text-sm"
                >
                  {face}
                </div>
              )
            })}
          </div>
        ) : null}
        {ratifiable ? (
          <AskLine label="Recommends">{request.recommendation}</AskLine>
        ) : (
          <AskLine label="Recommends">
            <span className="text-muted-foreground">
              nothing recorded
              {answerable
                ? " — one of the choices above is the only answer this card can give"
                : " — and no choices either, so nothing here can be answered; the ticket's own timeline is where what it asked for survives"}
            </span>
          </AskLine>
        )}
        {request.why_not_act ? (
          <AskLine label="Why the agent did not act">{request.why_not_act}</AskLine>
        ) : null}
        <Silence line={request.if_unanswered} />
        {request.situation ? <Context situation={request.situation} /> : null}
      </CardContent>
      {/* The footer is where this card says what happened, so it appears
          whenever something on the card can be answered — a choice above
          needs somewhere to report itself just as much as Ratify does. */}
      {awaiting.operator && answerable ? (
        <CardFooter className="flex-wrap items-center gap-3">
          {ratifiable ? (
            /* `data-helmo-control` is how the estate's acceptance smoke names
               this control: by what it IS, the way the record tables are
               addressed by `data-column`, rather than by the words on its face.
               The smoke's Helmo stop proves an operator can still answer a
               seeded question, and a label this card reworded would quietly
               soften that stop to "no question to answer" (H-2998). */
            <Button
              type="button"
              data-helmo-control="ratify"
              disabled={shut}
              onClick={() => answer({ ratify: true })}
            >
              Ratify recommendation
            </Button>
          ) : null}
          <RecordingStatus recording={recording} />
        </CardFooter>
      ) : null}
    </Card>
  )
}

/** `why_human` is on the face of this card, not behind the disclosure: it is
 *  the field that stops an action being a decision wearing different paint, so
 *  a reader who doubts which they are looking at can settle it without opening
 *  anything. */
function ActionCard({
  request,
  awaiting,
}: {
  request: ActionRequest_
  awaiting: Awaiting
}) {
  const { recording, send, shut } = useRecording(awaiting.token)

  return (
    <Card id={request.id}>
      <CardHeader>
        <RequestMeta request={request} />
        <CardTitle className="text-base">{request.title}</CardTitle>
        <div>
          <KindChip>🛠 Action for you</KindChip>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <AskLine label="You do">{request.action}</AskLine>
        <AskLine label="Your hands because">{request.why_human}</AskLine>
        <Silence line={request.if_unanswered} />
        <Context situation={request.situation} />
      </CardContent>
      {awaiting.operator ? (
        <CardFooter className="flex-wrap items-center gap-3">
          {/* An outline, deliberately not the filled Ratify button: reporting
              an action is not granting permission. */}
          <Button
            type="button"
            variant="outline"
            disabled={shut}
            onClick={() =>
              send("acted", {
                ticket_id: request.id,
                done: true,
                action_fingerprint: request.fingerprint,
              })
            }
          >
            I’ve done it
          </Button>
          <RecordingStatus recording={recording} />
        </CardFooter>
      ) : null}
    </Card>
  )
}

/** A sitting carries NO control, and that is the design rather than an
 *  omission: the response to a sitting happens in the sitting, and a button
 *  here would be a way to report one without having had it. There is no form
 *  and no submit on this card, so nothing a keyboard does to it writes. */
function SittingCard({ request }: { request: Sitting }) {
  return (
    <Card id={request.id}>
      <CardHeader>
        <RequestMeta request={request} />
        <CardTitle className="text-base">{request.title}</CardTitle>
        <div className="flex flex-wrap gap-2">
          <KindChip>
            {request.release ? "🚢 Release decision" : "🪑 Needs a sitting"}
            {request.sitting_with ? ` — with ${request.sitting_with}` : ""}
          </KindChip>
          {request.waits_on.length ? (
            <Badge variant="secondary" className="whitespace-normal">
              ⛔ waits on {request.waits_on.join(", ")}
            </Badge>
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <AskLine label="You do, together">
          {request.sitting ?? (
            <span className="text-muted-foreground">
              no line recorded — open the ticket to see what this sitting needs
            </span>
          )}
        </AskLine>
        {request.why_human ? (
          <AskLine label="Your decision because">{request.why_human}</AskLine>
        ) : null}
      </CardContent>
    </Card>
  )
}

/** The hero, in ascending cost to the operator: say a word, do a thing
 *  yourself, sit with an agent. */
function AwaitingYou({ awaiting }: { awaiting: Awaiting }) {
  const count =
    awaiting.decisions.length +
    awaiting.actions.length +
    awaiting.sittings.length

  return (
    <section
      className="flex flex-col gap-3"
      data-helmo-section="awaiting"
      data-count={count}
    >
      <h2 className="text-muted-foreground text-xs font-medium tracking-wide uppercase">
        Awaiting you
      </h2>
      {count ? (
        <div className="flex flex-col gap-3">
          {awaiting.decisions.map((request) => (
            <div key={request.id} className="flex flex-col gap-1"><DecisionCard request={request} awaiting={awaiting} /><RequestHistory id={request.id} /></div>
          ))}
          {awaiting.actions.map((request) => (
            <div key={request.id} className="flex flex-col gap-1"><ActionCard request={request} awaiting={awaiting} /><RequestHistory id={request.id} /></div>
          ))}
          {awaiting.sittings.map((request) => (
            <div key={request.id} className="flex flex-col gap-1"><SittingCard request={request} /><RequestHistory id={request.id} /></div>
          ))}
        </div>
      ) : (
        <p className="text-sm">✓ Queue is empty. Nothing needs you.</p>
      )}
      {awaiting.operator ? null : (
        <p className="text-muted-foreground text-xs">
          Read-only: no operator is configured, so nothing on this page can be
          answered.
        </p>
      )}
    </section>
  )
}

function RequestHistory({ id }: { id: string }) {
  const [open, setOpen] = React.useState(false)
  return <Collapsible open={open} onOpenChange={setOpen}>
    <CollapsibleTrigger asChild><Button variant="ghost" size="sm">Record and history for {id}</Button></CollapsibleTrigger>
    <CollapsibleContent className="pt-3">{open ? <TicketDetails id={id} /> : null}</CollapsibleContent>
  </Collapsible>
}

/* ---------- Work: what the operator has been told, until he has seen it ----------

   An informational notice (R-71) is a fact an agent wants the operator to know, on a
   ticket, and nothing is waiting on it. So it is drawn BELOW Awaiting you, in
   its own section, in the info colour rather than the amber that means "yours
   to answer", and its one control says only that he has seen it — an outline,
   like "I've done it", never the filled Ratify. Seen is not approval: the
   route behind the button (POST /seen) accepts a notice id and nothing else,
   so it cannot touch the ticket the notice is about.

   A notice stays here until it is marked seen, however old it is and whether
   or not its ticket has closed; the section draws nothing when nothing is
   unseen, so it is not one more empty box on an ordinary day. */

type OperatorNoticeRow = {
  id: string
  ticket_id: string
  text: string
  raised_by: { name: string; kind: string }
  raised_at: string
  ticket: { title: string; status: string } | null
}

type Notices = {
  counts: { open: number; total: number }
  notices: OperatorNoticeRow[]
}

function noticesOf(data: unknown): Notices | null {
  const value = (data as { notices?: Notices } | null)?.notices
  return value && Array.isArray(value.notices) && typeof value.counts?.open === "number" ? value : null
}

function NoticeCard({ notice, awaiting }: { notice: OperatorNoticeRow; awaiting: Awaiting }) {
  const { recording, send, shut } = useRecording(awaiting.token)
  return (
    <Card id={notice.id}>
      <CardHeader>
        <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <a className="font-mono" href={`#${notice.ticket_id}`}>{notice.ticket_id}</a>
          <CopyReference value={notice.ticket_id} />
          {notice.ticket ? <span>{notice.ticket.status}</span> : null}
          <span>{notice.id}</span>
        </div>
        {notice.ticket ? <CardTitle className="text-base">{notice.ticket.title}</CardTitle> : null}
        <div>
          <KindChip status="info">ℹ For your information</KindChip>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <AskLine label="You should know">{notice.text}</AskLine>
        <p className="text-muted-foreground text-xs">
          From {notice.raised_by.name} · {time(notice.raised_at)}
        </p>
      </CardContent>
      {awaiting.operator ? (
        <CardFooter className="flex-wrap items-center gap-3">
          <Button
            type="button"
            variant="outline"
            disabled={shut}
            onClick={() => send("seen", { notice_id: notice.id, seen: true })}
          >
            Seen
          </Button>
          <RecordingStatus recording={recording} />
        </CardFooter>
      ) : null}
    </Card>
  )
}

function ForYourInformation({ notices, awaiting }: { notices: Notices; awaiting: Awaiting }) {
  if (!notices.counts.open) return null
  const more = notices.counts.open - notices.notices.length
  return (
    <section className="flex flex-col gap-3" data-helmo-section="notices" data-count={notices.counts.open}>
      <h2 className="text-muted-foreground text-xs font-medium tracking-wide uppercase">
        For your information
      </h2>
      <p className="text-muted-foreground text-xs">
        Nothing here is waiting on you. Marking one seen records that you read it; it approves nothing.
      </p>
      <div className="flex flex-col gap-3">
        {notices.notices.map((notice) => (
          <NoticeCard key={notice.id} notice={notice} awaiting={awaiting} />
        ))}
      </div>
      {more > 0 ? (
        <p className="text-muted-foreground text-xs">{more} older unseen {more === 1 ? "notice is" : "notices are"} on the record (helmo-cli notices).</p>
      ) : null}
    </section>
  )
}

function WorkView({ awaiting, notices, record, selected }: { awaiting: Awaiting; notices: Notices | null; record: WorkRecordData; selected: string }) {
  return <>
    <AwaitingYou awaiting={awaiting} />
    {notices ? <ForYourInformation notices={notices} awaiting={awaiting} /> : null}
    <Separator />
    <WorkRecord data={record} selected={selected} lane={new URLSearchParams(location.search).get("lane") ?? ""} />
  </>
}

function CardGrid({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{children}</div>
  )
}

function Loading() {
  return (
    <CardGrid>
      {[0, 1, 2].map((key) => (
        <Skeleton key={key} className="h-28 rounded-xl" />
      ))}
    </CardGrid>
  )
}

function AreaView({ area, areas, onHeaderBadges }: { area: Destination; areas: string[]; onHeaderBadges?: (badges: HeaderBadge[]) => void }) {
  /* Team's usage period. Held here because `useArea` is what reads with it. */
  const [period, setPeriod] = React.useState("7d")
  const selected = useFragment()
  const query = new URLSearchParams(location.search)
  const extra = area.id === "team" ? { period } : area.id === "history" ? {
    period: query.get("period") ?? "week",
    ...(query.get("actor") ? { actor: query.get("actor")! } : {}),
  } : {}
  const state = useArea(area.id, selected, extra)
  React.useEffect(() => {
    if (!onHeaderBadges) return
    if (area.id !== "work" || state.status !== "ready") return onHeaderBadges([])
    const record = (state.data as { record?: WorkRecordData }).record
    onHeaderBadges(record ? [
      ...[["motion", "in motion"], ["ready", "ready"], ["blocked", "blocked"], ["scheduled", "scheduled"], ["standing", "standing"], ["done", "done"], ["cancelled", "cancelled"]].map(([group, label]) => ({ label: `${filterWorkRows(record.rows, new URLSearchParams(location.search).get("lane") ?? "").filter((row) => row.display.group === group).length} ${label}` })),
      { label: "Archived", href: "?whole=1" },
    ] : [])
  }, [area.id, state, onHeaderBadges])

  if (state.status === "loading") {
    return (
      <>
        <Skeleton className="h-4 w-24" />
        <Loading />
      </>
    )
  }

  if (state.status === "error") {
    return (
      <StatusAlert status="failure">
        <AlertTitle>Could not read {area.id}</AlertTitle>
        <AlertDescription>{state.message}</AlertDescription>
      </StatusAlert>
    )
  }

  const provenance = state.data as { installation?: { id?: string; label?: string }; running?: { state: string; commit?: string; dirty?: boolean; detail: string } }
  return <>
    {state.warning ? <StatusAlert status="attention"><AlertTitle>Refresh failed</AlertTitle><AlertDescription>Showing the last good reading from {state.readAt}: {state.warning}</AlertDescription></StatusAlert> : null}
    <AreaContent area={area} state={state} selected={selected} areas={areas} period={period} onPeriodChange={setPeriod} />
    <p className="text-muted-foreground text-xs">Refreshed {state.readAt} · updates every 15 seconds{provenance.installation?.id ? ` · installation ${provenance.installation.id}` : ""}</p>
    {provenance.running && typeof provenance.running.state === "string" ? <Collapsible><CollapsibleTrigger asChild><Button variant="ghost" size="sm">Build details</Button></CollapsibleTrigger><CollapsibleContent className="text-muted-foreground pt-2 text-xs [overflow-wrap:anywhere]">Running {provenance.running.commit?.slice(0, 7) ?? "unstamped"}{provenance.running.dirty ? " (dirty)" : ""} · {provenance.running.state} · {provenance.running.detail}</CollapsibleContent></Collapsible> : null}
  </>
}

function AreaContent({ area, state, selected, areas, period, onPeriodChange }: { area: Destination; state: Extract<AreaState, { status: "ready" }>; selected: string; areas: string[]; period: string; onPeriodChange: (period: string) => void }) {
  const rows = state.records
  const empty = (
    <p className="text-sm text-muted-foreground">
      No {area.id} records are configured.
    </p>
  )

  if (area.id === "work") {
    const awaiting = awaitingOf(state.data)
    /* The requests are what this area is FOR, so a work document without them
       is an error to say out loud rather than a page to draw half of. */
    if (!awaiting) {
      return (
        <StatusAlert status="failure">
          <AlertTitle>Could not read what is awaiting you</AlertTitle>
          <AlertDescription>
            The work document carried no requests. This view needs them
            presented by the server — the option letters and the fingerprints
            are not things a browser may compute.
          </AlertDescription>
        </StatusAlert>
      )
    }
    if (new URLSearchParams(location.search).get("section") === "awaiting") return <AwaitingYou awaiting={awaiting} />
    const record = (state.data as { record?: WorkRecordData }).record
    if (!record) return <StatusAlert status="failure"><AlertTitle>Could not read the work record</AlertTitle><AlertDescription>The server returned no record sections.</AlertDescription></StatusAlert>
    return <>
      <WorkView awaiting={awaiting} notices={noticesOf(state.data)} record={record} selected={selected} />
    </>
  }

  if (area.id === "team") return <TeamView data={state.data as TeamData} period={period} onPeriodChange={onPeriodChange} />

  if (area.id === "runtime") return <RuntimeView data={state.data as RuntimeData} workAvailable={areas.includes("work")} />

  if (area.id === "roadmap") return <RoadmapView data={state.data as RoadmapData} selected={selected} />

  if (area.id === "functions") return <FunctionsView data={state.data as FunctionsData} roadmapAvailable={areas.includes("roadmap")} />

  if (area.id === "incidents") return <IncidentsView data={state.data as IncidentsData} />

  if (area.id === "history") return <HistoryView data={state.data as HistoryData} />

  if (area.id === "overview") {
    /* The results document rides along on the Overview read (R-44). A build of
       this view against a server that does not send it draws the rest of the
       readings rather than an error: a missing widget is not a broken page. */
    const results = resultsOf(state.data)
    const team = teamNowOf(state.data)
    const next = runwayOf(state.data)
    const activity = activityOf(state.data)
    const roadmap = roadmapNowOf(state.data)
    /* Incidents first, above the readings rather than among them: this is the
       one thing on the page that can be about something happening right now,
       and a notice below the fold is not a notice. It draws nothing at all
       when the record has nothing to say, leaving the Overview layout unchanged. */
    const notices = incidentNoticesOf(state.data)
    return (
      <>
      {notices ? <IncidentNoticeBand data={notices} /> : null}
      <section aria-label="Overview readings" className="grid items-start gap-3 lg:grid-cols-2">
        {team ? <TeamNow data={team} /> : null}
        {next ? <Runway data={next} /> : null}
        {activity ? <TeamActivity data={activity} /> : null}
        {results ? <RecentResults data={results} /> : null}
        {roadmap ? <RoadmapNow data={roadmap} /> : null}
      </section>
      </>
    )
  }

  return (
    <>
      <p className="text-sm text-muted-foreground">
        {rows.length} record{rows.length === 1 ? "" : "s"}
      </p>
      {rows.length ? (
        <CardGrid>
          {rows.map((record, index) => (
            <RecordCard key={record.id ?? record.name ?? index} record={record} />
          ))}
        </CardGrid>
      ) : (
        empty
      )}
    </>
  )
}

/** This page again, in a window of its own.
 *
 *  `window.location.href` and not a rebuilt path, because the context to
 *  preserve is whatever the reader is actually looking at — filters in the
 *  query and the record in the fragment included.
 *
 *  Opened straight from the click, with no `noopener`: the two are same-origin
 *  views of one local dashboard, and a handle back is the only way to tell a
 *  blocked open (null) from a successful one. When it is blocked, the fallback
 *  is a plain link the reader can take themselves — a popup policy that
 *  refuses script-opened windows still honours a click on an anchor. */
function OpenInNewWindow() {
  const [blocked, setBlocked] = React.useState(false)

  const open = () => {
    const opened = window.open(
      window.location.href,
      "_blank",
      "popup=yes"
    )
    setBlocked(!opened)
    opened?.focus()
  }

  return (
    <div className="flex items-center gap-2">
      {blocked ? (
        <a
          className="text-xs text-muted-foreground underline underline-offset-2"
          href={window.location.href}
          target="_blank"
          rel="noreferrer"
        >
          Your browser blocked the window — open it here
        </a>
      ) : null}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Open in new window"
            onClick={open}
          >
            <SquareArrowOutUpRightIcon />
          </Button>
        </TooltipTrigger>
        <TooltipContent>Open in new window</TooltipContent>
      </Tooltip>
    </div>
  )
}

function ThemeToggle() {
  const { theme, setTheme } = useTheme()
  const dark = theme === "dark" || (theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches)
  const label = dark ? "Use light theme" : "Use dark theme"
  return <Tooltip>
    <TooltipTrigger asChild>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={label} onClick={() => setTheme(dark ? "light" : "dark")}>
        {dark ? <SunIcon /> : <MoonIcon />}
      </Button>
    </TooltipTrigger>
    <TooltipContent>{label}</TooltipContent>
  </Tooltip>
}

type HeaderBadge = { label: string; href?: string }

function Embedded({ children }: { children: React.ReactNode }) {
  const root = React.useRef<HTMLElement>(null)
  React.useEffect(() => {
    if (window.parent === window || !root.current) return
    const report = () => window.parent.postMessage({
      type: "helmo:section-size", section: "awaiting",
      count: Number(root.current?.querySelector("[data-count]")?.getAttribute("data-count") ?? 0),
      height: root.current?.scrollHeight ?? 0,
    }, location.origin)
    const observer = new ResizeObserver(report)
    observer.observe(root.current)
    report()
    return () => observer.disconnect()
  }, [])
  return <main ref={root} className="p-4 [overflow-wrap:anywhere]">{children}</main>
}

export function App() {
  const [config, setConfig] = React.useState<{ areas: string[]; defaultArea: string } | null>(null)
  const [error, setError] = React.useState("")
  const [headerBadges, setHeaderBadges] = React.useState<HeaderBadge[]>([])
  const [sidebarOpen, setSidebarOpen] = React.useState(() => sessionStorage.getItem("helmo-sidebar-open") === "true")
  const rememberSidebar = React.useCallback((open: boolean) => {
    sessionStorage.setItem("helmo-sidebar-open", String(open))
    setSidebarOpen(open)
  }, [])
  React.useEffect(() => {
    fetch("/api/v1/ui").then(async (r) => {
      if (!r.ok) throw new Error(`Could not read navigation (${r.status})`)
      return r.json()
    }).then(setConfig).catch((e: Error) => setError(e.message))
  }, [])
  if (error) return <div className="p-4"><StatusAlert status="failure"><AlertTitle>Could not open Helmo</AlertTitle><AlertDescription>{error}</AlertDescription></StatusAlert></div>
  if (!config) return <div className="p-4"><Loading /></div>
  const area = activeArea(config.defaultArea)
  if (new URLSearchParams(location.search).get("section") === "awaiting") {
    return <TooltipProvider><Embedded><AreaView area={area} areas={config.areas} /></Embedded></TooltipProvider>
  }

  return (
    <TooltipProvider>
      <SidebarProvider open={sidebarOpen} onOpenChange={rememberSidebar}>
        <Sidebar collapsible="icon">
          <SidebarHeader className="px-4 py-3 text-sm font-medium group-data-[collapsible=icon]:px-0">
            <span className="sr-only">Helmo</span>
            <span aria-hidden="true" className="group-data-[collapsible=icon]:hidden">Helmo</span>
            <span aria-hidden="true" className="hidden text-center group-data-[collapsible=icon]:block">H</span>
          </SidebarHeader>
          <SidebarContent>
            <SidebarGroup>
              <SidebarGroupContent>
                <SidebarMenu>
                  {DESTINATIONS.filter((destination) => config.areas.includes(destination.id)).map((destination) => (
                    <SidebarMenuItem key={destination.id}>
                      <SidebarMenuButton
                        asChild
                        isActive={destination.id === area.id}
                      >
                        <a href={destination.href}>
                          <destination.icon />
                          <span>{destination.label}</span>
                        </a>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          </SidebarContent>
        </Sidebar>
        <SidebarInset className="min-w-0 w-0">
          {/* One row: the trigger, this view's title, and the pop-out. The
              menu never gets a row of its own. */}
          <header className="flex h-12 shrink-0 items-center gap-2 border-b">
            <div className="flex min-w-0 flex-1 items-center gap-2 px-4">
              <SidebarTrigger className="-ml-1" />
              <Separator
                orientation="vertical"
                className="mr-2 data-vertical:h-4 data-vertical:self-auto"
              />
              <Breadcrumb className="shrink-0">
                <BreadcrumbList>
                  <BreadcrumbItem>
                    <h1 className="text-sm font-normal text-foreground" aria-current="page">{area.label}</h1>
                  </BreadcrumbItem>
                </BreadcrumbList>
              </Breadcrumb>
              <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                {headerBadges.map((badge) => badge.href
                  ? <Badge key={badge.label} variant="outline" asChild><a href={badge.href}>{badge.label}</a></Badge>
                  : <Badge key={badge.label} variant="secondary">{badge.label}</Badge>)}
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-1">
                <ThemeToggle />
                <OpenInNewWindow />
              </div>
            </div>
          </header>
          <div className="flex min-w-0 flex-1 flex-col gap-4 p-4 [overflow-wrap:anywhere]">
            <AreaView area={area} areas={config.areas} onHeaderBadges={setHeaderBadges} />
          </div>
        </SidebarInset>
      </SidebarProvider>
    </TooltipProvider>
  )
}

export default App
