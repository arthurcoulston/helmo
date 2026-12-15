import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Store as RoadmapStore } from '../../roadmap/dist/store.js';
import { localRecordRef as localRoadmapRef } from '../../roadmap/dist/reference.js';
import { directionCorrectionLinks, directionCorrections } from './direction-corrections.js';
import { localRecordRef, qualifiedRecordRef } from './reference.js';
import type { Store } from './store.js';
import { ACTOR_KINDS, type Actor, writingActor } from './types.js';

const project_id = z.string();
const direction_seq = z.number().int().positive();
const actor = z.object({
  name: z.string(), kind: z.enum(ACTOR_KINDS), model: z.string().optional(),
  version: z.string().optional(), session: z.string().optional(), generation: z.string().optional(),
}).strict().optional();

export function registerDirectionCorrectionTools(server: McpServer, work: Store, roadmap: RoadmapStore,
  workActor: Actor | null, roadmapActor: Actor | null): void {
  const workInstall = work.installationTarget();
  const roadmapInstall = roadmap.installationTarget();
  const localProject = (ref: string) => localRoadmapRef(ref, roadmapInstall);
  const localTicket = (ref: string) => localRecordRef(ref, workInstall);
  function reply(read: () => unknown) {
    try {
      const result = read();
      return { content: [{ type: 'text' as const, text: JSON.stringify({
        result, installation: { roadmap: roadmapInstall?.label, work: workInstall?.label },
      }) }] };
    } catch (error) {
      return { isError: true as const, content: [{ type: 'text' as const, text: JSON.stringify({
        error: error instanceof Error ? error.message : String(error),
      }) }] };
    }
  }

  server.registerTool('roadmap_link_direction_correction', {
    description: 'Link explicitly chosen Work tickets to a recorded correction on an initiative. Use the seq of the direction_recorded event from roadmap_get_project. The configured Roadmap lead or a human can add links. Repeating a link has no effect.',
    inputSchema: z.object({ project_id, direction_seq, ticket_ids: z.array(z.string()).min(1).max(50), actor }).strict(),
  }, async (input) => reply(() => {
    const project = localProject(input.project_id);
    const tickets = input.ticket_ids.map((ref) => work.getTicket(localTicket(ref)).id);
    roadmap.linkDirectionCorrection(writingActor(input.actor, roadmapActor), project, input.direction_seq, tickets);
    return { project_id: qualifiedRecordRef(project, roadmapInstall), direction_seq: input.direction_seq };
  }));

  server.registerTool('helmo_record_direction_correction_response', {
    description: 'As the current owner of a linked Work ticket, record what changed for a direction correction and give a reference to the evidence. A later response from the owner supersedes the displayed response and preserves the earlier Work history.',
    inputSchema: z.object({
      project_id, direction_seq, ticket_id: z.string(), note: z.string().trim().min(1).max(2000),
      evidence_ref: z.string().trim().min(1).max(2000), actor,
    }).strict(),
  }, async (input) => reply(() => {
    const project = localProject(input.project_id);
    const ticket = localTicket(input.ticket_id);
    const links = directionCorrectionLinks(roadmap.projectSnapshot(project).events);
    if (!links.get(input.direction_seq)?.includes(ticket)) throw new Error('This Work ticket is not linked to that correction.');
    const response_seq = work.recordDirectionCorrectionResponse(writingActor(input.actor, workActor), ticket,
      project, input.direction_seq, input.note, input.evidence_ref);
    return { ticket_id: qualifiedRecordRef(ticket, workInstall), response_seq };
  }));

  server.registerTool('roadmap_get_direction_corrections', {
    description: 'Read the initiative’s explicitly linked direction corrections, the current Work owners, and each owner’s response and evidence. A linked ticket with response null is outstanding.',
    inputSchema: z.object({ project_id }).strict(),
  }, async (input) => reply(() => {
    const project = localProject(input.project_id);
    const corrections = directionCorrections(roadmap.projectSnapshot(project).events, work);
    return {
      project_id: qualifiedRecordRef(project, roadmapInstall),
      corrections: corrections.map((correction) => ({
        ...correction, tickets: correction.tickets.map((ticket) => ({
          ...ticket, ref: qualifiedRecordRef(ticket.id, workInstall),
        })),
      })),
    };
  }));
}
