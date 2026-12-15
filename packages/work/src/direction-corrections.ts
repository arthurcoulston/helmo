import type { RoadmapEvent } from '../../roadmap/dist/types.js';
import type { Store } from './store.js';

export function directionCorrectionLinks(events: RoadmapEvent[]) {
  const links = new Map<number, string[]>();
  for (const event of events) {
    if (event.event_type !== 'direction_correction_linked') continue;
    const seq = event.payload.direction_seq as number;
    links.set(seq, [...(links.get(seq) ?? []), ...event.payload.ticket_ids as string[]]);
  }
  return links;
}

export function directionCorrections(events: RoadmapEvent[], work: Store) {
  const links = directionCorrectionLinks(events);
  return events.flatMap((event) => {
    const linked = links.get(event.seq);
    if (event.event_type !== 'direction_recorded' || !linked) return [];
    return [{
      direction_seq: event.seq,
      note: event.payload.note as string,
      understanding: event.payload.understanding as string | null,
      tickets: linked.map((id) => {
        const { title, assignee } = work.getTicket(id);
        const response = work.directionCorrectionResponses(id).find(({ payload }) =>
          payload.project_id === event.subject_id && payload.direction_seq === event.seq);
        return {
          id, title, assignee,
          response: response ? {
            seq: response.seq, owner: response.actor.name, note: response.payload.note as string,
            evidence_ref: response.payload.evidence_ref as string,
          } : null,
        };
      }),
    }];
  });
}
