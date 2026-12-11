import * as React from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"

type Reading = {
  target: string
  value: string | number
  kind: "report" | "judgment"
  source: string
  reason?: string
  actor: string
  observed_at: string
  recorded_at: string
}
type Action = { ticket_id: string | null; template_id: string | null; due_at: string; outcome: string; value: string }
type CostEntry = { ticket_id: string; amount: number; basis: string; event_count: number }
type OperatingFunction = {
  id: string
  name: string
  description: string
  scope: string
  owner: string
  version: string
  status_mode: "planned" | "reported"
  status_definition: string
  stale_after_hours: number
  creation_decision: string
  initiatives: string[]
  planned_work: { ticket_id: string; due_at?: string }[]
  exceptions: string[]
  status: { value: string; stale: boolean; source: string | null; observed_at: string | null; latest_report: Reading | null }
  status_history: { reports: Reading[]; planned: Action[]; next_offset: number | null }
  uptime: { completed: number; expected: number; percent: number | null; window: number }
  measures: { id: string; name: string; unit: string; goal: string | null; reading: Reading | null; stale: boolean }[]
  last_month_cost: { value: number | null; from: string; to_exclusive: string; source: string; exclusions: string; entries: CostEntry[] }
}
export type FunctionsData = { functions: OperatingFunction[] }

const date = (at: string) => <time dateTime={at}>{at.replace("T", " ").replace(/\.\d{3}Z$/, " UTC")}</time>
const workLink = (id: string) => <Button variant="link" size="sm" asChild><a href={`/work?whole=1#${id}`}>{id}</a></Button>
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 })
const percent = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 })

function Provenance({ reading }: { reading: Reading }) {
  return <span>
    {reading.kind === "judgment" ? "Judgment" : "Report"} by {reading.actor} · {reading.source} · observed {date(reading.observed_at)} · recorded {date(reading.recorded_at)}
    {reading.reason && <> · {reading.reason}</>}
  </span>
}

export function FunctionsView({ data, roadmapAvailable }: { data: FunctionsData; roadmapAvailable: boolean }) {
  if (!data.functions.length) return <p className="text-sm text-muted-foreground">No ongoing functions recorded.</p>
  return <div className="grid gap-4">
    {data.functions.map(f => <Card key={f.id} id={f.id}>
      <CardHeader>
        <CardTitle>{f.name}</CardTitle>
        <p className="text-sm text-muted-foreground">{f.id} · {f.owner} · Version {f.version}</p>
      </CardHeader>
      <CardContent className="grid gap-4 text-sm break-words">
        <p>{f.description}</p>
        <p><strong>Scope</strong> · {f.scope}</p>
        <div className="grid gap-1">
          <p><strong>Status</strong> <Badge variant="secondary">{f.status.value}</Badge>{f.status.stale && " · Last observation is stale"}</p>
          <p>{f.status_definition} · Stale after {f.stale_after_hours} hours</p>
          {f.status.observed_at && <p>{f.status.source} · {date(f.status.observed_at)}</p>}
          {f.status_mode === "reported" && f.status.latest_report && <p><Provenance reading={f.status.latest_report} /></p>}
          <p><strong>Planned work uptime</strong> · {f.uptime.percent === null ? "Not measured" :
            `${percent.format(f.uptime.percent)}% (${f.uptime.completed} of ${f.uptime.expected}, up to the last ${f.uptime.window} due actions)`}</p>
        </div>
        <div className="grid gap-1">
          <p><strong>Measures</strong></p>
          {!f.measures.length && <p>No measures defined.</p>}
          {f.measures.map(m => <div key={m.id}>
            <p>{m.name} · {m.reading ? `${m.reading.value} ${m.unit}` : "Not measured"}{m.stale && " (stale)"} · {m.goal ? `Goal ${m.goal}` : "No goal set"}</p>
            {m.reading && <p className="text-muted-foreground"><Provenance reading={m.reading} /></p>}
          </div>)}
        </div>
        <div className="grid gap-1">
          <p><strong>Last month’s recorded agent cost</strong> · {f.last_month_cost.value === null ? "Not measured" : dollars.format(f.last_month_cost.value)}
            {" · "}{f.last_month_cost.from.slice(0, 10)} to {f.last_month_cost.to_exclusive.slice(0, 10)} (exclusive, UTC)</p>
          <p className="text-muted-foreground">{f.last_month_cost.source}. {f.last_month_cost.exclusions}</p>
          {!!f.last_month_cost.entries.length && <Collapsible>
            <CollapsibleTrigger asChild><Button variant="outline" size="sm">Cost sources</Button></CollapsibleTrigger>
            <CollapsibleContent><ul>{f.last_month_cost.entries.map(e => <li key={`${e.ticket_id}:${e.basis}`}>
              {workLink(e.ticket_id)} · {dollars.format(e.amount)} · {e.basis.replaceAll("_", " ")} · {e.event_count} events
            </li>)}</ul></CollapsibleContent>
          </Collapsible>}
        </div>
        <div>
          <p><strong>Initiatives</strong> {f.initiatives.length ? f.initiatives.map(id => <span key={id}>{roadmapAvailable
            ? <Button variant="link" size="sm" asChild><a href={`/roadmap#${id}`}>{id}</a></Button> : ` ${id}`}</span>) : " · None linked"}</p>
          <p><strong>Planned work</strong> {f.planned_work.length ? f.planned_work.map(link => <span key={link.ticket_id}>
            {workLink(link.ticket_id)}{link.due_at && date(link.due_at)}
          </span>) : " · None linked"}</p>
          <p><strong>Exceptions</strong> {f.exceptions.length ? f.exceptions.map(id => <span key={id}>{workLink(id)}</span>) : " · None linked"}</p>
          <p><strong>Creation decision</strong> · {f.creation_decision}</p>
        </div>
        <Collapsible>
          <CollapsibleTrigger asChild><Button variant="outline" size="sm">Status history</Button></CollapsibleTrigger>
          <CollapsibleContent>
            {!f.status_history.planned.length && !f.status_history.reports.length && <p>No observations yet.</p>}
            <ul>{f.status_history.planned.map(a => <li key={`${a.ticket_id ?? a.template_id}:${a.due_at}`}>
              {date(a.due_at)} · {a.value} ({a.outcome}) {a.ticket_id ? workLink(a.ticket_id) : a.template_id && workLink(a.template_id)}
            </li>)}</ul>
            <ul>{f.status_history.reports.map((r, i) => <li key={`${r.observed_at}:${i}`}>{r.value} · <Provenance reading={r} /></li>)}</ul>
            {f.status_history.next_offset !== null && <p>Older reports are available through the agent tool.</p>}
          </CollapsibleContent>
        </Collapsible>
      </CardContent>
    </Card>)}
  </div>
}

export function FunctionLinks({ kind, id }: { kind: "initiative" | "ticket"; id: string }) {
  const [links, setLinks] = React.useState<{ id: string; name: string }[]>([])
  React.useEffect(() => {
    const controller = new AbortController()
    setLinks([])
    fetch(`/api/v1/functions?${kind}=${encodeURIComponent(id)}`, { signal: controller.signal })
      .then(async r => {
        if (!r.ok) return
        const result = await r.json()
        if (!controller.signal.aborted && result.area === "functions") setLinks(result.data.functions)
      })
      .catch(() => { /* Standalone Roadmap has no Work endpoint. */ })
    return () => controller.abort()
  }, [kind, id])
  if (!links.length) return null
  return <div><strong>Functions</strong> {links.map(link =>
    <Button key={link.id} variant="link" size="sm" asChild><a href={`/functions#${link.id}`}>{link.name}</a></Button>
  )}</div>
}
