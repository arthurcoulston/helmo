# Wrap an attended meeting

A wrap request proposes ending the meeting. Stay in the same seat and
chat. Review decisions, promises and unresolved questions. If talking now
would materially settle something, say **Keep the meeting open** and ask
the specific question in chat. Leave the mark open.

Save decisions in the records they govern. Preserve the principal's exact
words and attribution when they express a decision. Distinguish those
words from summaries and proposals. Confirm ambiguity in chat. Reuse
existing records on a repeated wrap.

Give each agreed next action a durable work record with the right owner,
lane if applicable, and enough context to act. Check receipts and ticket
history to identify claims owned by this chat. Finish only those with
verified evidence. Reopen or hand off the rest with progress and the next
action. Leave other sessions' claims and existing dependencies alone. Read
back the records to verify the routing. A meeting mark does not assign a
ticket, protect other seats, or make a blocked ticket runnable. If work
goes to another seat, include the decision and next action in its ticket.

For each mark started in this chat, call `helmo_meeting_close` under the
same attended identity. Pass its `meeting_id` and a short `handoff` naming
the decision, owner, and next action, or saying no action was agreed. The
CLI equivalent is `helmo work meeting-close --meeting ID --handoff NOTE`.
Read the close receipt. Close records the handoff and releases the mark
together. The loop can draw matching ready work with that note. If the mark
expired, say so and verify the handoff on the work record instead. Do not
claim the loop is still waiting or recreate the mark just to close it.

Say **Safe to close** once decisions and viable handoffs are on record, no
claim still depends on the chat, and any close failure is resolved. Link
the work that survives the chat. The principal decides when to leave.
After success, a repeat wrap reports the existing result.
