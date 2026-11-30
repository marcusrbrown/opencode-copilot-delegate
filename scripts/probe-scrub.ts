/**
 * Scrubs raw Copilot CLI probe captures into committable fixtures.
 *
 * Usage:
 *   bun scripts/probe-scrub.ts jsonl <in.jsonl> <out.jsonl>
 *   bun scripts/probe-scrub.ts usage <in.json> <out.json>
 *
 * Standard (see tests/fixtures/README.md):
 * - session, event, message and request UUIDs become fixed placeholders
 *   (`00000000-0000-4000-8000-NNNNNNNNNNNN`); the session's own ID is always `...0001`
 * - absolute paths under the probe run directory become `$PROBE_RUN`, other home
 *   paths become `$HOME`
 * - prompt text, tool arguments and instruction text are replaced by fixed markers
 * - opaque provider blobs (API call IDs, prompt-cache break state) are dropped
 * - request IDs are replaced by `REQUEST_ID`
 */
import { readFileSync, writeFileSync } from 'node:fs'

const UUID_RE =
  /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g

/** Keys whose values are opaque provider blobs; dropped entirely. */
const DROP_KEYS = new Set([
  'promptCacheBreakState',
  'apiCallId',
  'model_call_id',
  'encryptedContent',
  'reasoningOpaque',
])

/** `user.message` fields that echo the prompt. */
const PROMPT_KEYS = new Set(['content', 'transformedContent'])

/** Keys that carry request IDs (UUID or opaque); replaced by a marker. */
const REQUEST_ID_KEYS = new Set([
  'requestId',
  'request_id',
  'github_request_id',
])

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

function placeholder(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
}

class Scrubber {
  private readonly uuids = new Map<string, string>()
  private next = 2
  private readonly calls = new Map<string, string>()

  seedSession(id: string): void {
    this.uuids.set(id.toLowerCase(), placeholder(1))
  }

  uuid(value: string): string {
    const key = value.toLowerCase()
    const existing = this.uuids.get(key)
    if (existing) return existing
    const made = placeholder(this.next++)
    this.uuids.set(key, made)
    return made
  }

  call(value: string): string {
    const existing = this.calls.get(value)
    if (existing) return existing
    const made = `call_${String(this.calls.size + 1).padStart(4, '0')}`
    this.calls.set(value, made)
    return made
  }

  string(value: string): string {
    if (/^call_[A-Za-z0-9]+$/.test(value)) return this.call(value)
    return value
      .replace(/\/Users\/[^"\s]*?\.vol/g, '$PROBE_RUN')
      .replace(/\/(?:Users|home)\/[^/"\s]+/g, '$HOME')
      .replace(UUID_RE, (m) => this.uuid(m))
  }

  walk(value: Json, key: string, parentType: string | null): Json {
    if (typeof value === 'string') {
      return REQUEST_ID_KEYS.has(key) ? 'REQUEST_ID' : this.string(value)
    }
    if (Array.isArray(value)) {
      return value.map((v) => this.walk(v, key, parentType))
    }
    if (value !== null && typeof value === 'object') {
      return this.walkObject(value, parentType)
    }
    return value
  }

  private walkObject(
    value: { [key: string]: Json },
    parentType: string | null,
  ): Json {
    const out: { [key: string]: Json } = {}
    for (const [k, v] of Object.entries(value)) {
      if (DROP_KEYS.has(k)) continue
      out[k] = this.walkEntry(k, v, parentType)
    }
    return out
  }

  private walkEntry(key: string, value: Json, parentType: string | null): Json {
    if (key === 'arguments' && typeof value === 'object' && value !== null) {
      return redactLeaves(value)
    }
    if (key === 'intentionSummary' || key === 'toolTitle') return '<redacted>'
    if (parentType === 'user.message' && PROMPT_KEYS.has(key)) return '<prompt>'
    if (parentType === 'instruction.update' && key === 'content') {
      return '<instructions>'
    }
    return this.walk(value, key, parentType)
  }
}

function redactLeaves(value: Json): Json {
  if (typeof value === 'string') return '<redacted>'
  if (Array.isArray(value)) return value.map(redactLeaves)
  if (value !== null && typeof value === 'object') {
    const out: { [key: string]: Json } = {}
    for (const [k, v] of Object.entries(value)) out[k] = redactLeaves(v)
    return out
  }
  return value
}

function isRecord(value: unknown): value is { [key: string]: Json } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function scrubJsonl(text: string): string {
  const scrubber = new Scrubber()
  const lines = text.split('\n').filter((l) => l.length > 0)
  const parsed: Json[] = lines.map((l) => JSON.parse(l) as Json)

  for (const event of parsed) {
    if (!isRecord(event)) continue
    const data = event.data
    if (event.type === 'session.start' && isRecord(data)) {
      if (typeof data.sessionId === 'string')
        scrubber.seedSession(data.sessionId)
    }
    if (event.type === 'result' && typeof event.sessionId === 'string') {
      scrubber.seedSession(event.sessionId)
    }
  }

  const out = parsed.map((event) => {
    const type =
      isRecord(event) && typeof event.type === 'string' ? event.type : null
    return JSON.stringify(scrubber.walk(event, '', type))
  })
  return `${out.join('\n')}\n`
}

export function scrubUsage(text: string): string {
  const scrubber = new Scrubber()
  const parsed = JSON.parse(text) as Json
  return `${JSON.stringify(scrubber.walk(parsed, '', null), null, 2)}\n`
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
