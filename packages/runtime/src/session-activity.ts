import type { Runtime, ToolFriction } from './types.js';

/** Only complete protocol records count, not byte traffic, startup chatter,
 * diagnostics, or stderr. Keep the clock independent of the provider result. */
export function sessionActivity(runtime: Runtime, reset: () => void, observe?: (cause: ToolFriction) => void): (chunk: Buffer) => void {
  let parts: Buffer[] = [];
  // Claude's tool_result only names a call ID. Track MCP calls in memory so
  // that a shell search returning no matches is not a failed tool report.
  const mcpCalls = new Set<unknown>();
  return (chunk) => {
    let start = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      const tail = chunk.subarray(start, end);
      const line = (parts.length ? Buffer.concat([...parts, tail]) : tail).toString('utf8');
      parts = [];
      start = end + 1;
      const event = wireObject(line);
      if (isActivity(runtime, line, event)) reset();
      if (observe) for (const cause of toolFriction(runtime, event, mcpCalls)) observe(cause);
    }
    if (start < chunk.length) parts.push(chunk.subarray(start));
  };
}

export function wireObject(line: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* noise or a truncated record */ }
  return undefined;
}

function isActivity(runtime: Runtime, line: string, event: Record<string, unknown> | undefined): boolean {
  if (runtime === 'mock') return line.trim() === 'rev-mock-activity';
  switch (runtime) {
    case 'codex':
      return event?.type === 'turn.completed' || event?.type === 'turn.failed' ||
        (typeof event?.type === 'string' && ['item.started', 'item.updated', 'item.completed'].includes(event.type)
          && !!event.item && typeof event.item === 'object');
    case 'claude':
      return event?.type === 'assistant' || event?.type === 'user' || event?.type === 'result' ||
        event?.type === 'stream_event' || event?.type === 'tool_progress' || event?.type === 'tool_use_summary' ||
        (event?.type === 'system' && event.subtype === 'task_progress');
  }
}

// Only typed protocol outcomes count. A shell exit status is often an expected
// negative probe. Free-form errors, model text and tool payloads are not read.
function* toolFriction(runtime: Runtime, event: Record<string, unknown> | undefined, mcpCalls: Set<unknown>): Iterable<ToolFriction> {
  if (runtime === 'codex' && event?.type === 'item.completed') {
    const item = event.item as Record<string, unknown> | undefined;
    if (item?.type === 'mcp_tool_call' && item.status === 'failed') yield 'tool_failed';
  }
  if (runtime === 'claude') {
    if (event?.type === 'result' && Array.isArray(event.permission_denials) && event.permission_denials.length) yield 'call_refused';
    const content = (event?.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return;
    if (event?.type === 'assistant') {
      for (const part of content) {
        if (mcpCalls.size >= 1024) break;
        if (part?.type === 'tool_use' && typeof part.id === 'string' && part.id.length <= 200 &&
            typeof part.name === 'string' && part.name.startsWith('mcp__')) mcpCalls.add(part.id);
      }
    } else if (event?.type === 'user') {
      for (const part of content) {
        if (part?.type === 'tool_result' && mcpCalls.delete(part.tool_use_id) && part.is_error === true) yield 'tool_failed';
      }
    }
  }
}
