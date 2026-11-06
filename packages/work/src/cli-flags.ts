// Every flag each command understands, and the one place that says so. The
// other half of the same silence (R-39 Q9): an undeclared flag used to be
// dropped without a word, so
// `create --project R-41` filed an untagged ticket and `update --assinee mason`
// reserved nothing, both reporting success. The CLI genuinely has no flag for
// several fields the MCP surface takes (H-2225) — a gap you could only find by
// reading the source. Now it says so. `--actor` is understood everywhere; on
// `verdicts` it names the reviewer to filter on rather than the writer.
// The matching rule on the MCP side is the strict input schema in tools.ts.
// It lives in its own module because `cli.ts` runs on import, so nothing can
// read the table from there — the usage-text check that keeps the help in step
// with this table least of all (H-3934).
export const COMMAND_FLAGS: Record<string, readonly string[]> = {
  'wake-check': ['since-seq', 'workstream', 'assignee', 'lane', 'no-lane'],
  'seat-check': ['assignee'],
  leader: ['actor-name', 'off'],
  'self-triage': ['on', 'off'],
  'delivery-scope': ['roadmap-db', 'off'],
  'launch-admit': ['workstream', 'assignee', 'launch-id'],
  'missing-claim-inspect': ['ticket', 'session', 'generation'],
  'missing-claim-reconcile': ['ticket', 'record'],
  'ended-claim-reconcile': ['ticket', 'record'],
  'launch-claim': ['workstream', 'assignee', 'launch-id', 'project', 'tickets', 'exclude-tickets', 'lane'],
  'launch-receipt': ['admission-id', 'launch-id'],
  'launch-revalidate': ['admission-id', 'launch-id'],
  'launch-quarantine': ['admission-id', 'launch-id', 'reason'],
  'workflow-install': ['file', 'after'],
  'workflow-run-start': ['run', 'workflow', 'revision'],
  'workflow-attempt-create': ['attempt', 'run', 'stage'],
  'workflow-manifest-add': ['file'],
  'workflow-requirement-add': ['file'],
  'workflow-outcome': ['attempt', 'outcome'],
  'workflow-retry': ['attempt', 'from', 'diagnosis', 'change'],
  'workflow-cancel': ['attempt', 'run', 'reason'],
  'workflow-show': ['run', 'workflow'],
  'purge-orphan': ['ticket', 'confirm'],
  'actor-activity': ['name', 'since-seq', 'session', 'advancing'],
  'actor-tickets': ['name', 'since-seq', 'session'],
  'actor-spend': ['name', 'since-seq', 'session'],
  answers: ['since-seq', 'session'],
  verdicts: ['since-seq', 'workstream'],
  hygiene: [],
  'hygiene-dispose': ['check', 'ticket', 'reason'],
  friction: ['all', 'group', 'cursor', 'limit'],
  notices: ['all', 'ticket', 'cursor', 'limit'],
  'notice-raise': ['ticket', 'text', 'idempotency-key'],
  'notice-ack': ['notice', 'relay-by', 'relay-where'],
  'incident-record': ['ticket', 'stage', 'owner', 'detected-by', 'detected-at', 'affected', 'happening-now', 'cause', 'cause-confidence', 'containment', 'fix', 'recovery-ref', 'recurrence-ref', 'acknowledge', 'remaining'],
  'test-result-record': ['suite', 'failed', 'total', 'ref'],
  workstream: ['name'],
  'workstream-set': ['name', 'budget-usd', 'seat'],
  'rename-workstream': ['from', 'to', 'note'],
  'record-spend': ['ticket', 'tokens', 'cost-usd', 'cost-basis', 'note'],
  list: ['ready', 'all-assignees', 'status', 'workstream', 'assignee', 'lane', 'limit'],
  explain: ['ticket', 'prerequisite-cursor', 'limit', 'workstream', 'lane', 'no-lane', 'project', 'tickets', 'exclude-tickets'],
  link: ['from', 'to', 'type', 'remove'],
  get: ['ticket', 'history', 'trace', 'cursor', 'limit', 'event', 'field', 'body', 'body-cursor', 'body-limit', 'state-field'],
  'product-complete': ['ticket', 'artifacts', 'note', 'owner-assurance'],
  'acceptance-verdict': ['ticket', 'refs', 'verdict', 'note'],
  'acceptance-check': ['ticket', 'refs'],
  'acceptance-holds': ['repo', 'refs'],
  'acceptance-coverage': ['refs'],
  'release-handoff': ['ticket', 'record'],
  create: ['title', 'body', 'workstream', 'type', 'priority', 'status', 'assignee', 'dep', 'dep-type', 'schedule', 'not-before', 'needs-human', 'sitting-with', 'lane', 'workflow-attempt', 'project'],
  update: ['ticket', 'note', 'status', 'evidence-kind', 'evidence-ref', 'evidence-role', 'confidence', 'uncertainty-note', 'blast-radius', 'tokens', 'cost-usd', 'handoff-to', 'not-before', 'lane', 'needs-human', 'sitting-with', 'no-needs-human', 'takeover', 'body-append', 'body-old', 'body-new', 'completion-category', 'completion-summary', 'brief', 'obstacle', 'capacity-hold'],
  return: ['ticket', 'situation', 'question', 'options', 'recommendation', 'if-unanswered'],
  action: ['ticket', 'situation', 'action', 'why-human', 'if-unanswered'],
  'action-report': ['ticket', 'did'],
};
