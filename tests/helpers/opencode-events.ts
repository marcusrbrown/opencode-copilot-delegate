/**
 * Reads the tool calls out of `opencode run --format json` stdout. The host
 * emits one JSON object per line; a finished tool call is a `tool_use` event
 * whose `part` carries the tool name, the arguments the model passed, and the
 * result string the tool returned. That is evidence the host wrote, unlike the
 * model's prose. Kept apart from the test file so a unit test can assert on it
 * without an opencode binary.
 */

export interface ToolCall {
  tool: string
  status: 'completed' | 'error'
  /** Arguments the model passed to the tool. */
  input: Record<string, unknown>
  /** The tool's return string (completed calls only). */
  output: string | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJsonLine(line: string): unknown {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{')) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    return undefined
  }
}

function toToolCall(event: unknown): ToolCall | undefined {
  if (!isRecord(event) || event.type !== 'tool_use') return undefined
  const part = event.part
  if (!isRecord(part) || typeof part.tool !== 'string') return undefined
  const state = part.state
  if (!isRecord(state)) return undefined
  if (state.status !== 'completed' && state.status !== 'error') return undefined
  return {
    tool: part.tool,
    status: state.status,
    input: isRecord(state.input) ? state.input : {},
    output: typeof state.output === 'string' ? state.output : undefined,
  }
}

/** Finished tool calls in stdout order; lines that are not tool events are skipped. */
export function parseToolCalls(stdout: string): ToolCall[] {
  const calls: ToolCall[] = []
  for (const line of stdout.split('\n')) {
    const call = toToolCall(parseJsonLine(line))
    if (call) calls.push(call)
  }
  return calls
}

/** Parses a completed call's output as a JSON object, or `undefined`. */
export function parseToolOutput(
  call: ToolCall,
): Record<string, unknown> | undefined {
  if (call.output === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(call.output)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}
