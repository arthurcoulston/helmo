# Start an attended meeting

Use this when the principal convenes the meeting in chat. They are present
even if generic host instructions describe an unattended session. A loop
never runs this procedure. Load the selected role and its normal local
meeting context.

Use the agenda the principal gave you. If something is unclear, ask in
plain conversation, never through a question form or question tool. Do not
invent an answer or assume a decision.

Before taking up the agenda, call `helmo_meeting_start` with the narrowest
exact scope. Pass initiative IDs in `projects`, ticket IDs in `tickets`,
or a `topic` slug matching `topic:<slug>` labels on the relevant work.
The equivalent Work CLI command is `helmo work meeting-start`, with
`--projects` or `--tickets` (comma-separated IDs), or `--topic`.
A topic with no matching labels does not protect existing work. Read back
the returned seat, scope, expiration and meeting ID. Keep the ID in the
chat for close. Reuse an active mark if Start is repeated. If new work
needs protection, mark that scope and keep its ID as well.

Only this seat's matching unattended work waits, for at most four hours.
If the loop has already claimed overlapping work, leave that claim alone.
Choose a narrower agenda or wait for that claim to end. Tell the principal
what is not protected if the mark fails or expires.

Plan and decide in conversation. Leave execution for the work's owner
after the meeting.
