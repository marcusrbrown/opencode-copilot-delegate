/**
 * Scrubs raw Copilot CLI probe captures into committable fixtures.
 *
 * Usage:
 *   bun scripts/probe-scrub.ts jsonl <in.jsonl> <out.jsonl>
 *   bun scripts/probe-scrub.ts usage <in.json> <out.json>
 *
 * The JSONL scrubber is an allowlist: for each event type it keeps only the
 * `data` fields the tests need. Everything else is dropped, so metadata the CLI
 * inherits from the user's machine (skills, custom agents, plugins, MCP server
 * instructions, instruction text) and streamed tool input never reaches a
 * fixture. Kept strings still pass through a safety net that rewrites UUIDs,
 * token-shaped strings, e-mail addresses and absolute home or scratch paths.
 *
 * Standard (see tests/fixtures/README.md):
 * - session, event, message and request UUIDs become fixed placeholders
 *   (`00000000-0000-4000-8000-NNNNNNNNNNNN`); the session's own ID is always `...0001`
 * - prompt text, tool arguments and streamed tool input become fixed markers
 * - request IDs become `REQUEST_ID`
 */
import { readFileSync, writeFileSync } from 'node:fs'

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type JsonObject = { [key: string]: Json }

const UUID_RE =
  /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g
const TOKEN_RE = /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g
const EMAIL_RE =
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g
const RUN_DIR_RE = /[^"\s]*?(?:\.vol|\/run\.[A-Za-z0-9]{6}\/vol)/g
const HOME_RE = /\/(?:Users|home)\/[^/"\s]+|\/root(?=[/"\s]|$)/g
const TMP_RE = /(?:\/private)?\/(?:var\/folders|var\/tmp|tmp)\/[^"\s]*/g
const CALL_ID_RE = /^call_[A-Za-z0-9]+$/

/** Keys that carry request IDs (UUID or opaque); replaced by a marker. */
const REQUEST_ID_KEYS = new Set([
  'requestId',
  'request_id',
  'github_request_id',
])
/** Opaque provider blobs; dropped wherever they appear. */
const DROP_KEYS = new Set([
  'promptCacheBreakState',
  'apiCallId',
  'model_call_id',
  'encryptedContent',
  'reasoningOpaque',
])

type Rule =
  | 'keep'
  | 'prompt'
  | 'redact'
  | 'args'
  | 'cwd'
  | 'attachments'
  | 'tools'

/** Event envelope fields kept on every event. */
const ENVELOPE_KEYS = ['type', 'id', 'parentId', 'timestamp', 'ephemeral']

const SESSION_BASE: Record<string, Rule> = {
  selectedModel: 'keep',
  reasoningEffort: 'keep',
  contextTier: 'keep',
  sessionLimits: 'keep',
  context: 'cwd',
  remoteSteerable: 'keep',
  alreadyInUse: 'keep',
}

/** Event type to the `data` fields kept. Types not listed keep an empty `data`. */
const DATA_RULES: Record<string, Record<string, Rule>> = {
  'session.start': {
    ...SESSION_BASE,
    sessionId: 'keep',
    version: 'keep',
    producer: 'keep',
    copilotVersion: 'keep',
    startTime: 'keep',
  },
  'session.resume': {
    ...SESSION_BASE,
    resumeTime: 'keep',
    eventCount: 'keep',
    sessionWasActive: 'keep',
  },
  'session.error': {
    errorType: 'keep',
    message: 'keep',
    originatingMessageId: 'keep',
  },
  'session.tools_updated': { model: 'keep' },
  'session.usage_checkpoint': {
    totalNanoAiu: 'keep',
    totalPremiumRequests: 'keep',
    modelCacheState: 'keep',
  },
  'session.mcp_server_status_changed': {
    serverName: 'keep',
    status: 'keep',
    configSource: 'keep',
  },
  'session.mcp_server_tools_loaded': { serverName: 'keep', toolCount: 'keep' },
  'user.message': {
    content: 'prompt',
    transformedContent: 'prompt',
    attachments: 'attachments',
    messageId: 'keep',
    interactionId: 'keep',
    turnId: 'keep',
    delivery: 'keep',
    supportedNativeDocumentMimeTypes: 'keep',
  },
  'assistant.turn_start': {
    turnId: 'keep',
    interactionId: 'keep',
    agentMode: 'keep',
  },
  'assistant.turn_end': { turnId: 'keep' },
  'assistant.idle': { aborted: 'keep' },
  'assistant.message_start': { messageId: 'keep', phase: 'keep' },
  'assistant.message_delta': { messageId: 'keep', deltaContent: 'keep' },
  'assistant.message': {
    messageId: 'keep',
    originatingMessageId: 'keep',
    model: 'keep',
    providerId: 'keep',
    content: 'keep',
    toolRequests: 'tools',
    interactionId: 'keep',
    turnId: 'keep',
    phase: 'keep',
  },
  // Streamed tool input: keep the identifiers, redact the input text.
  'assistant.tool_call_delta': {
    toolCallId: 'keep',
    toolName: 'keep',
    toolType: 'keep',
    inputDelta: 'redact',
  },
  'tool.execution_start': {
    toolCallId: 'keep',
    toolName: 'keep',
    arguments: 'args',
    turnId: 'keep',
    model: 'keep',
  },
  'tool.execution_complete': {
    toolCallId: 'keep',
    model: 'keep',
    success: 'keep',
  },
  'model.call_start': { model: 'keep', turnId: 'keep' },
  'model.call_finished': {
    turnId: 'keep',
    interactionId: 'keep',
    outcome: 'keep',
    dispatchDurationMs: 'keep',
  },
  'model.call_final_result': { model: 'keep', isByok: 'keep', result: 'keep' },
  abort: { reason: 'keep' },
  'agent.interrupted': { elapsedMs: 'keep', toolNames: 'keep', turn: 'keep' },
}

/** Top-level fields kept on the final `result` event. */
const RESULT_KEYS = ['type', 'timestamp', 'sessionId', 'exitCode', 'usage']

function placeholder(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function redactLeaves(value: Json): Json {
  if (typeof value === 'string') return '<redacted>'
  if (Array.isArray(value)) return value.map(redactLeaves)
  if (isRecord(value)) {
    const out: JsonObject = {}
    for (const [k, v] of Object.entries(value)) out[k] = redactLeaves(v)
    return out
  }
  return value
}

class Scrubber {
  private readonly uuids = new Map<string, string>()
  private readonly calls = new Map<string, string>()
  private next = 2

  seedSession(id: string): void {
    this.uuids.set(id.toLowerCase(), placeholder(1))
  }

  private uuid(value: string): string {
    const key = value.toLowerCase()
    const existing = this.uuids.get(key)
    if (existing) return existing
    const made = placeholder(this.next++)
    this.uuids.set(key, made)
    return made
  }

  private call(value: string): string {
    const existing = this.calls.get(value)
    if (existing) return existing
    const made = `call_${String(this.calls.size + 1).padStart(4, '0')}`
    this.calls.set(value, made)
    return made
  }

  /** Safety net applied to every string that survives the allowlist. */
  string(value: string): string {
    if (CALL_ID_RE.test(value)) return this.call(value)
    return value
      .replace(TOKEN_RE, '<token>')
      .replace(EMAIL_RE, '<email>')
      .replace(RUN_DIR_RE, '$PROBE_RUN')
      .replace(HOME_RE, '$HOME')
      .replace(TMP_RE, '$TMP')
      .replace(UUID_RE, (m) => this.uuid(m))
  }

  /** Scrub strings throughout a kept value, dropping opaque blobs. */
  deep(value: Json, key = ''): Json {
    if (typeof value === 'string') {
      return REQUEST_ID_KEYS.has(key) ? 'REQUEST_ID' : this.string(value)
    }
    if (Array.isArray(value)) return value.map((v) => this.deep(v, key))
    if (isRecord(value)) {
      const out: JsonObject = {}
      for (const [k, v] of Object.entries(value)) {
        if (!DROP_KEYS.has(k)) out[k] = this.deep(v, k)
      }
      return out
    }
    return value
  }

  private applyRule(rule: Rule, value: Json): Json {
    switch (rule) {
      case 'keep':
        return this.deep(value)
      case 'prompt':
        return '<prompt>'
      case 'redact':
        return '<redacted>'
      case 'args':
        return redactLeaves(value)
      case 'cwd':
        return isRecord(value) && typeof value.cwd === 'string'
          ? { cwd: this.string(value.cwd) }
          : {}
      case 'attachments':
        return this.attachments(value)
      case 'tools':
        return this.toolRequests(value)
    }
  }

  private attachments(value: Json): Json {
    if (!Array.isArray(value)) return []
    return value.filter(isRecord).map((a) => ({
      type: this.deep(a.type ?? null),
      displayName: this.deep(a.displayName ?? null),
      path: this.deep(a.path ?? null),
    }))
  }

  private toolRequests(value: Json): Json {
    if (!Array.isArray(value)) return []
    return value.filter(isRecord).map((t) => ({
      toolCallId: this.deep(t.toolCallId ?? null),
      name: this.deep(t.name ?? null),
      type: this.deep(t.type ?? null),
      arguments: redactLeaves(t.arguments ?? null),
    }))
  }

  data(type: string, data: Json): JsonObject {
    const rules = DATA_RULES[type]
    if (!rules || !isRecord(data)) return {}
    const out: JsonObject = {}
    for (const [key, rule] of Object.entries(rules)) {
      if (key in data) out[key] = this.applyRule(rule, data[key] as Json)
    }
    return out
  }

  event(event: JsonObject): JsonObject {
    const type = typeof event.type === 'string' ? event.type : ''
    const out: JsonObject = {}
    if (type === 'result') {
      for (const key of RESULT_KEYS) {
        if (key in event) out[key] = this.deep(event[key] as Json, key)
      }
      return out
    }
    for (const key of ENVELOPE_KEYS) {
      if (key in event) out[key] = this.deep(event[key] as Json, key)
    }
    out.data = this.data(type, event.data ?? null)
    return out
  }
}

export function scrubJsonl(text: string): string {
  const scrubber = new Scrubber()
  const events = text
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Json)
    .filter(isRecord)

  for (const event of events) {
    if (event.type === 'session.start' && isRecord(event.data)) {
      if (typeof event.data.sessionId === 'string') {
        scrubber.seedSession(event.data.sessionId)
      }
    }
    if (event.type === 'result' && typeof event.sessionId === 'string') {
      scrubber.seedSession(event.sessionId)
    }
  }

  const out = events.map((event) => JSON.stringify(scrubber.event(event)))
  return `${out.join('\n')}\n`
}

export function scrubUsage(text: string): string {
  const scrubber = new Scrubber()
  const parsed = JSON.parse(text) as Json
  return `${JSON.stringify(scrubber.deep(parsed), null, 2)}\n`
}

if (import.meta.main) {
  const [kind, input, output] = process.argv.slice(2)
  if (!kind || !input || !output || (kind !== 'jsonl' && kind !== 'usage')) {
    process.stderr.write('usage: probe-scrub.ts jsonl|usage <in> <out>\n')
    process.exit(64)
  }
  const raw = readFileSync(input, 'utf8')
  writeFileSync(output, kind === 'jsonl' ? scrubJsonl(raw) : scrubUsage(raw))
}
