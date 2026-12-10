# Meetings with the principal

Use these commands in a connected chat with Prime, Builder, or another
shipped role. Pick the seat responsible for the agenda. A meeting is for
planning and decisions. The loop does the agreed work.

| Say in chat | The seat reads | What happens |
| --- | --- | --- |
| `.meet` or `/meet`, with the agenda if known | [Start](start.md) | The seat marks what you're discussing and plans with you. Its loop keeps working on other things. |
| `.wrap` or `/wrap` | [Close](close.md) | The seat records decisions, routes the work, and closes the mark when the handoff is ready. You decide when to leave the chat. |

In the team overlay or chat command routing, map the commands to these
files under the selected release's `agents/meeting/` directory. Resolve
them from the newly selected release after an upgrade. Existing aliases
can select a seat and then call Start. Keep local paths and aliases in
the overlay, not a copy of these procedures. No chat integration is
required. You can ask the seat to open either file by path and follow it.

Use the seat's normal role context and bound Work connection. Use the
same name as its loop seat, with a distinct attended session stamp such
as `meeting:<thread-id>`. Keep that identity through close. Do not borrow
a loop's `rev:` stamp. Hosts that compose a seat with Runtime can use its
`session-spec` command with an explicit attended session.

This is separate from [working the awaiting-principal queue](../../packages/work/HELMO-ORCHESTRATOR.md).
Routine work does not require a meeting.
