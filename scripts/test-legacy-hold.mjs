/** Test-only replay of an old hold event. New writes must use updateTicket and
 * refuse holds; historical read/rebuild cases need data from the retired era. */
export function legacyHoldUpdate(store, actor, input) {
  const { capacity_hold, ...ordinary } = input;
  if (!capacity_hold) throw new Error('Historical hold fixture requires a hold value.');
  const result = store.updateTicket(actor, ordinary);
  const ts = new Date().toISOString();
  const payload = { diffs: { capacity_hold: { from: result.ticket.capacity_hold, to: capacity_hold } }, note: 'Historical fixture: ' + input.note };
  const seq = store.append(ts, input.ticket_id, 'updated', actor, payload);
  store.applyUpdated(ts, input.ticket_id, payload, seq);
  return { ...result, ticket: store.getTicket(input.ticket_id) };
}
