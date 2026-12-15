import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir } from './config.js';
import { fileWatchWake, observeLaneGap, openEscalation, servesDeliveryLane, watchedCandidate } from './helm.js';
import { processObservation, sHas, sValue } from './sentinels.js';
import type { GlobalConfig, LoopConfig } from './types.js';

type Signal = { key: string; kind: 'outage' | 'idle'; reason: string; project?: string };
type Episode = Signal & { since: number; ticket?: string };
type Observation = { signals: Signal[]; unknown: string[] };

export function observeFleet(g: GlobalConfig, loops: LoopConfig[], busy: (loop: string) => boolean): Observation {
  const signals: Signal[] = [];
  const unknown: string[] = [];
  const enabled = loops.filter((l) => !sHas(l.name, 'STOP') && !sHas(l.name, 'HOLD') && sValue(l.name, 'PACE') !== 'park');
  if (!enabled.length) return { signals, unknown };
  const supervisor = processObservation('supervisor');
  if (supervisor.state === 'unknown') return { signals, unknown: ['fleet', 'outage:', 'idle:'] };
  if (supervisor.state === 'dead') {
    signals.push({ key: 'fleet', kind: 'outage', reason: 'Fleet supervisor is down with enabled workers.' });
    return { signals, unknown };
  }
  for (const l of enabled) {
    const outage = `outage:${l.name}:`;
    const idle = `idle:${l.name}:`;
    try {
      const observed = processObservation(l.name);
      if (observed.state === 'unknown') {
        unknown.push(outage, idle);
      } else if (sHas(l.name, 'BLOCKED') || sHas(l.name, 'WEDGED')) {
        if (sHas(l.name, 'BLOCKED') && openEscalation(g, l)) continue;
        const state = sHas(l.name, 'BLOCKED') ? 'blocked by Runtime' : 'wedged on its wake checks';
        signals.push({ key: outage, kind: 'outage', reason: `Enabled worker ${l.name} (seat ${l.seat}) is ${state}.` });
      } else if (observed.state === 'dead') {
        // A scheduled provider reset already has an expected wake time.
        if (!sHas(l.name, 'LIMIT'))
          signals.push({ key: outage, kind: 'outage', reason: `Enabled worker ${l.name} (seat ${l.seat}) is down.` });
      } else if (l.seat !== g.lead_seat && !(['LIMIT', 'PARKED', 'SEAT_HELD'] as const).some((s) => sHas(l.name, s)) && !busy(l.name)) {
        const candidate = watchedCandidate(g, l);
        if (candidate) signals.push({ key: idle + candidate.id, kind: 'idle', project: candidate.project ?? undefined,
          reason: `${candidate.id} is still launchable for ${l.name} (seat ${l.seat}) while that worker has no active launch.` });
      }
    } catch {
      unknown.push(outage, idle);
    }
  }
  return { signals, unknown };
}

export function reconcileWatch(previous: Episode[], observation: Observation, now: number): Episode[] {
  const next = new Map(previous.filter((e) => e.ticket && observation.unknown.some((scope) => e.key.startsWith(scope))).map((e) =>
    // Unknown reads may retain an already-delivered episode, but cannot count
    // toward the required continuous observation before delivery.
    [e.key, e]));
  for (const signal of observation.signals) {
    const prior = previous.find((e) => e.key === signal.key);
    next.set(signal.key, { ...signal, since: Math.min(prior?.since ?? now, now), ticket: prior?.ticket });
  }
  return [...next.values()];
}

export function watchTick(g: GlobalConfig, loops: LoopConfig[], installation: string, busy: (loop: string) => boolean): void {
  const lead = loops.find((l) => l.seat === g.lead_seat);
  if (!lead) return;
  // Treat an unavailable worker as unknown. Only a live eligible worker
  // can show room, and a busy peer must not mask a free worker in the lane.
  if (processObservation('supervisor').state === 'alive') {
    const lanes = new Map<string, LoopConfig[]>();
    for (const loop of loops) {
      if (!loop.lane || !servesDeliveryLane(g, loop) || sValue(loop.name, 'PACE') === 'park' ||
          (['STOP', 'HOLD', 'BLOCKED', 'WEDGED', 'LIMIT', 'PARKED', 'SEAT_HELD'] as const)
            .some((sentinel) => sHas(loop.name, sentinel)) || processObservation(loop.name).state !== 'alive') continue;
      const workers = lanes.get(loop.lane) ?? [];
      workers.push(loop);
      lanes.set(loop.lane, workers);
    }
    for (const [lane, workers] of lanes) {
      try {
        const ticket = observeLaneGap(g, lead, lane, workers, workers.every((worker) => busy(worker.name)));
        if (ticket) console.log(JSON.stringify({ event: 'lead-wake', lead: lead.seat, lane, ticket, reason: 'delivery-gap' }));
      } catch (e) {
        const error = e as NodeJS.ErrnoException & { status?: number | null };
        console.error(JSON.stringify({ event: 'delivery-gap-unavailable', lane, code: error.code ?? error.status ?? null }));
      }
    }
  }
  const file = join(stateDir('supervisor'), 'watch.json');
  const now = Date.now();
  let previous: Episode[] = [];
  try {
    const prior = JSON.parse(readFileSync(file, 'utf8')) as { lead: string; episodes: Episode[] };
    if (prior.lead === lead.seat) {
      if (!Array.isArray(prior.episodes)) throw new Error('invalid watchdog state');
      previous = prior.episodes;
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const observation = observeFleet(g, loops, busy);
  const episodes = reconcileWatch(previous, observation, now);
  const save = () => {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ lead: lead.seat, checked_at: new Date(now).toISOString(), unknown: observation.unknown, episodes }, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, file);
  };
  // Persist the external observation even when Work cannot be reached.
  save();
  for (const e of episodes) {
    if (e.ticket || !observation.signals.some((s) => s.key === e.key)) continue;
    const threshold = e.kind === 'outage' ? g.watch_outage_seconds : g.watch_idle_seconds;
    if (now - e.since < threshold * 1000) continue;
    const key = createHash('sha256').update(JSON.stringify([installation, e.key, e.since])).digest('hex').slice(0, 16);
    const title = `Investigate Runtime ${e.kind === 'outage' ? 'outage' : 'idle queue'} [${key}]`;
    e.ticket = fileWatchWake(g, lead, title,
      `${e.reason} Observed in ${installation} since ${new Date(e.since).toISOString()}. Check current Runtime status and Work readiness before taking action. Preserve intentional holds.`, e.project);
    save();
    console.log(JSON.stringify({ event: 'lead-wake', lead: lead.seat, ticket: e.ticket, reason: e.reason }));
  }
}
