import { afterEach, describe, expect, it } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

/**
 * Privacy guard for committed fixtures. The Copilot CLI 1.0.116 captures were made
 * with a one-off probe script (since removed) and scrubbed by hand and by script;
 * this test is what keeps them, and any later capture, clean. It reads fixture
 * files only.
 *
 * Every JSONL capture under tests/fixtures/ that is not on the legacy allowlist must
 * pass the structured checks, whatever its name, so a future capture cannot slip
 * through unchecked. To add a capture: keep only the event fields a test needs,
 * replace IDs with `00000000-0000-4000-8000-NNNNNNNNNNNN` placeholders, and make
 * every assistant reply a known synthetic string (see SYNTHETIC_REPLIES).
 *
 * Diagnostics are `{ file, line, rule }` only. They never carry the rejected value,
 * so a failing run cannot copy a prompt, reply or path into CI logs.
 */

const fixturesDir = join(import.meta.dir, 'fixtures')

/**
 * Captures from before the placeholder standard. Their session UUIDs are real but were
 * judged non-identifying when captured (see tests/fixtures/README.md, "Sanitization").
 * New fixtures must not be added here.
 */
const LEGACY_FIXTURES = new Set([
  'happy-path.jsonl',
  'multi-tool.jsonl',
  'model-error.jsonl',
  'connect-mismatch.jsonl',
  'resume-mismatch.jsonl',
])

/**
 * The only assistant reply texts a capture may contain. They come from the probe
 * prompts: "OK", "AGAIN" and "PINEAPPLE" (the magic word in a synthetic attachment
 * written for the probe). The empty string is a tool-call-only message.
 */
const SYNTHETIC_REPLIES = new Set(['OK', 'AGAIN', 'PINEAPPLE', ''])

const PLACEHOLDER_UUID = /^00000000-0000-4000-8000-\d{12}$/
/** The all-zero UUID used as a "never existed" session ID in continuity probes. */
const NIL_UUID_PREFIX = '00000000-0000-0000-0000-'
const UUID_RE =
  /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g
const TOKEN_RE = /\b(?:ghp_|gho_|ghu_|ghs_|ghr_|github_pat_)[A-Za-z0-9_]+/
const EMAIL_RE =
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/
const HOME_PATH_RE =
  /\/(?:Users|home)\/[^/\s"$]|\/private\/var\/folders|\/root\//

/** Event types that carry metadata inherited from the user's machine; `data` must be empty. */
const INHERITED_METADATA_RE =
  /^(?:session\.(?:skills_loaded|custom_agents_updated|mcp_servers_loaded)|plugin\.)/

type Diagnostic = { file: string; line: number; rule: string }
type Json = unknown
type JsonObject = Record<string, unknown>

const isRecord = (value: Json): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name)
    return statSync(full).isDirectory() ? listFiles(full) : [full]
  })
}

/** True unless every string leaf is the redaction marker (numbers and booleans are fine). */
function hasUnredactedLeaf(value: Json): boolean {
  if (typeof value === 'string') return value !== '<redacted>'
  if (Array.isArray(value)) return value.some(hasUnredactedLeaf)
  if (isRecord(value)) return Object.values(value).some(hasUnredactedLeaf)
  return false
}

/** Text rules, run against each line of every non-legacy file. */
function textRules(line: string): string[] {
  const rules: string[] = []
  if (HOME_PATH_RE.test(line) || line.includes('.vol')) rules.push('home-path')
  if (EMAIL_RE.test(line)) rules.push('email')
  const stray = (line.match(UUID_RE) ?? []).some(
    (uuid) => !PLACEHOLDER_UUID.test(uuid) && !uuid.startsWith(NIL_UUID_PREFIX),
  )
  if (stray) rules.push('non-placeholder-uuid')
  return rules
}

type DataRule = (data: JsonObject) => string[]

const promptRule: DataRule = (data) =>
  data.content === '<prompt>' && data.transformedContent === '<prompt>'
    ? []
    : ['prompt-text']

const toolStartRule: DataRule = (data) =>
  hasUnredactedLeaf(data.arguments) ? ['tool-arguments'] : []

const assistantMessageRule: DataRule = (data) => {
  const rules: string[] = []
  if (!SYNTHETIC_REPLIES.has(data.content as string)) rules.push('reply-text')
  const requests = Array.isArray(data.toolRequests) ? data.toolRequests : []
  if (requests.some((r) => isRecord(r) && hasUnredactedLeaf(r.arguments))) {
    rules.push('tool-arguments')
  }
  return rules
}

const DATA_RULES: Record<string, DataRule> = {
  'user.message': promptRule,
  'tool.execution_start': toolStartRule,
  'assistant.message': assistantMessageRule,
  'assistant.tool_call_delta': (data) =>
    data.inputDelta === '<redacted>' ? [] : ['streamed-input'],
}

/** Structured rules for one parsed event of a non-legacy JSONL capture. */
function eventRules(event: JsonObject): string[] {
  const type = typeof event.type === 'string' ? event.type : ''
  const data = isRecord(event.data) ? event.data : {}
  const rules = [...(DATA_RULES[type]?.(data) ?? [])]
  if (INHERITED_METADATA_RE.test(type) && Object.keys(data).length > 0) {
    rules.push('inherited-metadata')
  }
  const streams = 'inputDelta' in data || 'partialOutput' in data
  if (streams && type !== 'assistant.tool_call_delta')
    rules.push('streamed-input')
  return rules
}

type Scan = { diagnostics: Diagnostic[]; events: JsonObject[] }

/**
 * Check one non-legacy JSONL file. Reply deltas are joined per message ID. Every
 * parse goes through here and never surfaces the parser's error message, which can
 * quote the rejected input. The parsed events are returned so coverage checks reuse
 * this path instead of parsing the files again.
 */
function checkJsonl(file: string, text: string): Scan {
  const out: Diagnostic[] = []
  const events: JsonObject[] = []
  const deltas = new Map<string, { text: string; line: number }>()
  text.split('\n').forEach((raw, index) => {
    if (raw.length === 0) return
    const line = index + 1
    let event: Json
    try {
      event = JSON.parse(raw)
    } catch {
      out.push({ file, line, rule: 'invalid-json' })
      return
    }
    if (!isRecord(event)) {
      out.push({ file, line, rule: 'invalid-json' })
      return
    }
    events.push(event)
    for (const rule of eventRules(event)) out.push({ file, line, rule })
    if (event.type === 'assistant.message_delta' && isRecord(event.data)) {
      const id = String(event.data.messageId)
      const previous = deltas.get(id)?.text ?? ''
      deltas.set(id, {
        text: previous + String(event.data.deltaContent),
        line,
      })
    }
  })
  for (const joined of deltas.values()) {
    if (!SYNTHETIC_REPLIES.has(joined.text)) {
      out.push({ file, line: joined.line, rule: 'reply-text' })
    }
  }
  return { diagnostics: out, events }
}

/** Scan a fixtures directory. Legacy files are exempt except for the token rule. */
function scanFixturesDetailed(dir: string, legacy: ReadonlySet<string>): Scan {
  const out: Diagnostic[] = []
  const events: JsonObject[] = []
  for (const full of listFiles(dir)) {
    const file = relative(dir, full)
    const text = readFileSync(full, 'utf-8')
    const lines = text.split('\n')
    lines.forEach((line, index) => {
      if (TOKEN_RE.test(line)) {
        out.push({ file, line: index + 1, rule: 'token-prefix' })
      }
    })
    if (legacy.has(file)) continue
    lines.forEach((line, index) => {
      for (const rule of textRules(line)) {
        out.push({ file, line: index + 1, rule })
      }
    })
    if (file.endsWith('.jsonl')) {
      const scanned = checkJsonl(file, text)
      out.push(...scanned.diagnostics)
      events.push(...scanned.events)
    }
    if (file.startsWith(`usage${'/'}`) && file.endsWith('.json')) {
      try {
        JSON.parse(text)
      } catch {
        out.push({ file, line: 1, rule: 'invalid-json' })
      }
    }
  }
  return { diagnostics: out, events }
}

function scanFixtures(dir: string, legacy: ReadonlySet<string>): Diagnostic[] {
  return scanFixturesDetailed(dir, legacy).diagnostics
}

/** Event types seen in the scan, plus assistant messages that carry tool requests. */
function coverage(events: readonly JsonObject[]): {
  types: Set<unknown>
  withToolRequests: number
} {
  const withToolRequests = events.filter(
    (e) =>
      e.type === 'assistant.message' &&
      isRecord(e.data) &&
      Array.isArray(e.data.toolRequests) &&
      e.data.toolRequests.length > 0,
  ).length
  return { types: new Set(events.map((e) => e.type)), withToolRequests }
}

describe('fixture privacy guard (committed fixtures)', () => {
  const files = listFiles(fixturesDir).map((f) => relative(fixturesDir, f))
  const jsonl = files.filter((f) => f.endsWith('.jsonl'))
  const checked = jsonl.filter((f) => !LEGACY_FIXTURES.has(f))

  it('finds fixtures to check', () => {
    // Guard against the walk silently matching nothing.
    expect(files.length).toBeGreaterThan(5)
    expect(checked.length).toBeGreaterThan(0)
    expect(files.some((f) => f.startsWith('usage/'))).toBe(true)
  })

  it('passes every rule for every fixture outside the legacy allowlist', () => {
    expect(scanFixtures(fixturesDir, LEGACY_FIXTURES)).toEqual([])
  })

  it('keeps every legacy-allowlisted fixture present (drop the entry when a file is removed)', () => {
    const missing = [...LEGACY_FIXTURES].filter((name) => !files.includes(name))
    expect(missing).toEqual([])
  })

  it('exercises each structured rule on real captures (the checks are not vacuous)', () => {
    // Coverage comes from the same guarded parse the rules use; no second JSON.parse.
    const { types, withToolRequests } = coverage(
      scanFixturesDetailed(fixturesDir, LEGACY_FIXTURES).events,
    )
    for (const type of [
      'user.message',
      'assistant.message',
      'assistant.message_delta',
      'assistant.tool_call_delta',
      'tool.execution_start',
      'session.skills_loaded',
      'session.custom_agents_updated',
      'session.mcp_servers_loaded',
    ]) {
      expect(types.has(type), type).toBe(true)
    }
    expect(withToolRequests).toBeGreaterThan(0)
  })
})

describe('fixture privacy guard (synthetic negative cases)', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true })
  })

  function tempFixtures(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'fixture-guard-'))
    dirs.push(dir)
    for (const [name, content] of Object.entries(files)) {
      const path = join(dir, name)
      mkdirSync(join(path, '..'), { recursive: true })
      writeFileSync(path, content)
    }
    return dir
  }

  const jsonl = (...events: object[]): string =>
    `${events.map((e) => JSON.stringify(e)).join('\n')}\n`
  const ID = '00000000-0000-4000-8000-000000000001'

  const clean = jsonl(
    { type: 'session.start', data: { sessionId: ID } },
    {
      type: 'user.message',
      data: { content: '<prompt>', transformedContent: '<prompt>' },
    },
    {
      type: 'assistant.message',
      data: {
        content: 'OK',
        toolRequests: [
          { name: 'bash', arguments: { command: '<redacted>', n: 1 } },
        ],
      },
    },
    { type: 'session.skills_loaded', data: {} },
    { type: 'result', sessionId: ID, exitCode: 0 },
  )

  it('accepts a clean future capture, whatever its name', () => {
    const dir = tempFixtures({ 'clean-1.0.200.jsonl': clean })

    expect(scanFixtures(dir, LEGACY_FIXTURES)).toEqual([])
  })

  it('fails an unclassified future capture that holds a raw prompt', () => {
    const dir = tempFixtures({
      'x-1.0.200.jsonl': jsonl({
        type: 'user.message',
        data: {
          content: 'RAW-PROMPT-TEXT',
          transformedContent: 'RAW-PROMPT-TEXT',
        },
      }),
    })

    expect(scanFixtures(dir, LEGACY_FIXTURES)).toEqual([
      { file: 'x-1.0.200.jsonl', line: 1, rule: 'prompt-text' },
    ])
  })

  it('applies the structured checks to a capture that is not named like the 1.0.116 set', () => {
    const dir = tempFixtures({
      'notes/capture.jsonl': jsonl({
        type: 'session.skills_loaded',
        data: { skills: [{ name: 'x' }] },
      }),
    })

    expect(scanFixtures(dir, LEGACY_FIXTURES)).toEqual([
      {
        file: join('notes', 'capture.jsonl'),
        line: 1,
        rule: 'inherited-metadata',
      },
    ])
  })

  it('never copies a rejected value into the diagnostics', () => {
    const secrets = [
      'SECRET-REPLY-TEXT',
      'SECRET-PROMPT',
      'SECRET-ARG',
      'SECRET-DELTA',
      'SECRET-SKILL',
      'alice@example.com',
      '/home/alice/notes',
    ]
    const dir = tempFixtures({
      'leaky-1.0.200.jsonl': jsonl(
        {
          type: 'assistant.message',
          data: { content: 'SECRET-REPLY-TEXT', toolRequests: [] },
        },
        {
          type: 'user.message',
          data: {
            content: 'SECRET-PROMPT',
            transformedContent: 'SECRET-PROMPT',
          },
        },
        {
          type: 'tool.execution_start',
          data: { arguments: { command: 'SECRET-ARG' } },
        },
        {
          type: 'assistant.message_delta',
          data: { messageId: 'm', deltaContent: 'SECRET-DELTA' },
        },
        {
          type: 'session.skills_loaded',
          data: { skills: [{ name: 'SECRET-SKILL' }] },
        },
        {
          type: 'assistant.tool_call_delta',
          data: { inputDelta: 'SECRET-ARG' },
        },
        {
          type: 'session.info',
          data: { message: 'alice@example.com /home/alice/notes' },
        },
      ),
    })

    const diagnostics = scanFixtures(dir, LEGACY_FIXTURES)

    const rules = new Set(diagnostics.map((d) => d.rule))
    for (const rule of [
      'reply-text',
      'prompt-text',
      'tool-arguments',
      'inherited-metadata',
      'streamed-input',
      'email',
      'home-path',
    ]) {
      expect(rules.has(rule), rule).toBe(true)
    }
    for (const d of diagnostics) {
      expect(Object.keys(d).sort()).toEqual(['file', 'line', 'rule'])
    }
    const printed = JSON.stringify(diagnostics)
    for (const secret of secrets) expect(printed).not.toContain(secret)
  })

  it('fails unredacted arguments that appear only in assistant.message toolRequests', () => {
    const dir = tempFixtures({
      'req-1.0.200.jsonl': jsonl({
        type: 'assistant.message',
        data: {
          content: '',
          toolRequests: [{ name: 'bash', arguments: { command: 'echo hi' } }],
        },
      }),
    })

    expect(scanFixtures(dir, LEGACY_FIXTURES)).toEqual([
      { file: 'req-1.0.200.jsonl', line: 1, rule: 'tool-arguments' },
    ])
  })

  it('flags tokens in legacy files but exempts their UUIDs and emails', () => {
    const legacy = new Set(['old.jsonl'])
    const uuid = 'a1b2c3d4-e5f6-4a7b-8c9d-0123456789ab'
    const dir = tempFixtures({
      'old.jsonl': `{"id":"${uuid}","who":"me@example.com"}\n{"t":"ghp_0123456789abcdefghij"}\n`,
    })

    expect(scanFixtures(dir, legacy)).toEqual([
      { file: 'old.jsonl', line: 2, rule: 'token-prefix' },
    ])
  })

  it('reports invalid JSON by line and never echoes the rejected input, in scanning or coverage', () => {
    const sentinel = 'SENTINEL-REJECTED-INPUT'
    const dir = tempFixtures({
      'bad-1.0.200.jsonl': `${JSON.stringify({ type: 'result' })}\n{"type": ${sentinel}\n`,
    })

    let scan: Scan | undefined
    let thrown = ''
    try {
      scan = scanFixturesDetailed(dir, LEGACY_FIXTURES)
      coverage(scan.events)
    } catch (error) {
      thrown = String(error)
    }

    expect(thrown).toBe('')
    expect(scan?.diagnostics).toEqual([
      { file: 'bad-1.0.200.jsonl', line: 2, rule: 'invalid-json' },
    ])
    // Only the parsable line reaches coverage; the malformed one contributes nothing.
    expect(scan?.events).toEqual([{ type: 'result' }])
    expect(JSON.stringify(scan?.diagnostics)).not.toContain(sentinel)
    expect(JSON.stringify(scan?.events)).not.toContain(sentinel)
    expect(thrown).not.toContain(sentinel)
  })
})
