// The claimed-work instructions shared by fresh and resumed worker launches.
export function claimedWorkPrompt({ ticket, worker, seat, cwd, resumed, workflowBound }: {
  ticket: string; worker: string; seat: string; cwd: string; resumed: boolean; workflowBound: boolean;
}): string {
  return (resumed
    ? `Rev has resumed ticket ${ticket} for this launch: worker ${worker} of seat '${seat}' left it in progress last time. Your workspace is ${cwd}, as before. Read ${ticket} with its history first and continue from its last recorded next step rather than starting over. `
    : `Rev has already claimed ticket ${ticket} for this launch, as seat '${seat}' from worker ${worker}. `) +
    `It is the only ticket you work this session: other workers on this seat hold their own claims, so do not claim, start or change any other ticket. You may file tickets you discover, linked to ${ticket}. Work ${ticket} to a natural stopping point; by default, leave unfinished work in progress with its next step recorded, and this worker's next launch resumes it. ` +
    // A held claim waiting on another ticket starves that prerequisite: the
    // only-ticket rule keeps this worker off it, and the hold keeps the
    // claim resumed. An ordinary claim may go back to open, still
    // reserved to the seat; a workflow-bound one never is (H-687).
    (workflowBound
      ? `This claim is workflow-bound: retain it in progress even when a prerequisite is unavailable; record the blocker and next step without reopening it or bypassing launch admission. `
      : `If it cannot advance until another ticket is done, link that blocker and set ${ticket} back to open with its next step recorded rather than holding the claim; it stays reserved to this seat and returns when the blocker clears. ` +
        `If remaining acceptance requires a capability unavailable in this launch (for example denied process observation or nested sandbox initialization), record the unfinished acceptance and next step, set ${ticket} back to open with capacity_hold in the same Helmo update to release and hold your own claim atomically with a reason, provenance and a concrete reconsider_when release condition. Releasing the claim retires this launch identity, so a separate hold call would be refused. End this session after parking it; the next launch can select independent ready work while this ticket remains owned and held. Use your actual identity; do not mark acceptance proved, widen access, use host execution or release another worker's claim. `);
}
