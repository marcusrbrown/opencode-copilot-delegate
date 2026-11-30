import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * Privacy guard for committed fixtures. The Copilot CLI 1.0.116 captures were made
 * with a one-off probe script (since removed) and scrubbed by hand and by script;
 * this test is what keeps them clean. It reads fixture files only.
 *
 * To add a capture, keep only the event fields a test needs, replace IDs with
 * `00000000-0000-4000-8000-NNNNNNNNNNNN` placeholders, and make every assistant
 * reply a known synthetic string (see SYNTHETIC_REPLIES).
 */

const fixturesDir = join(import.meta.dir, 'fixtures')

/**
 * Captures from before the placeholder standard. Their session UUIDs are real but were
 * judged non-identifying when captured (see tests/fixtures/README.md, "Sanitization").
 * New fixtures must not be added here.
 */
const LEGACY_UUID_FIXTURES = new Set([
  'happy-path.jsonl',
  'multi-tool.jsonl',
  'model-error.jsonl',
  'connect-mismatch.jsonl',
  'resume-mismatch.jsonl',
])

/**
 * The only assistant reply texts the 1.0.116 captures may contain. They come from the
 * probe prompts: "OK", "AGAIN" and "PINEAPPLE" (the magic word in a synthetic attachment
 * written for the probe). The empty string is the tool-call-only message in the SIGTERM
 * capture.
 */
const SYNTHETIC_REPLIES = new Set(['OK', 'AGAIN', 'PINEAPPLE', ''])

/** Placeholder IDs written when scrubbing. */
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

type Event = { type?: string; data?: Record<string, unknown> }

function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name)
    return statSync(full).isDirectory() ? listFiles(full) : [full]
  })
}

const files = listFiles(fixturesDir).map((full) => ({
  rel: relative(fixturesDir, full),
  text: readFileSync(full, 'utf-8'),
}))

const captures116 = files.filter((f) => f.rel.endsWith('-1.0.116.jsonl'))
const usageReports = files.filter((f) => f.rel.startsWith('usage/'))

const parseEvents = (text: string): Event[] =>
  text
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Event)

const events116: Event[] = captures116.flatMap((f) => parseEvents(f.text))

describe('fixture privacy guard', () => {
  it('finds fixtures to check', () => {
    // Guard against the walk silently matching nothing.
    expect(files.length).toBeGreaterThan(5)
    expect(captures116.length).toBeGreaterThan(0)
    expect(usageReports.length).toBeGreaterThan(0)
  })

  it('contains no GitHub token prefixes anywhere under tests/fixtures', () => {
    const offenders = files
      .filter((f) => TOKEN_RE.test(f.text))
      .map((f) => f.rel)
    expect(offenders).toEqual([])
  })

  it('contains no absolute home or scratch paths or run directories in 1.0.116 fixtures', () => {
    const offenders = [...captures116, ...usageReports]
      .filter((f) => HOME_PATH_RE.test(f.text) || f.text.includes('.vol'))
      .map((f) => f.rel)
    expect(offenders).toEqual([])
  })

  it('contains no home-directory paths in any fixture outside the legacy captures', () => {
    const offenders = files
      .filter((f) => !LEGACY_UUID_FIXTURES.has(f.rel))
      .filter((f) => HOME_PATH_RE.test(f.text))
      .map((f) => f.rel)
    expect(offenders).toEqual([])
  })

  it('contains no email addresses in 1.0.116 fixtures', () => {
    const offenders = [...captures116, ...usageReports]
      .filter((f) => EMAIL_RE.test(f.text))
      .map((f) => f.rel)
    expect(offenders).toEqual([])
  })

  it('uses only placeholder UUIDs outside the legacy captures', () => {
    const isAllowed = (uuid: string): boolean =>
      PLACEHOLDER_UUID.test(uuid) || uuid.startsWith(NIL_UUID_PREFIX)
    const offenders = files
      .filter((f) => !LEGACY_UUID_FIXTURES.has(f.rel))
      .flatMap((f) =>
        (f.text.match(UUID_RE) ?? [])
          .filter((uuid) => !isAllowed(uuid))
          .map((uuid) => `${f.rel}: ${uuid}`),
      )
    expect(offenders).toEqual([])
  })

  it('keeps every legacy-allowlisted fixture present (drop the entry when a file is removed)', () => {
    const present = new Set(files.map((f) => f.rel))
    const missing = [...LEGACY_UUID_FIXTURES].filter(
      (name) => !present.has(name),
    )
    expect(missing).toEqual([])
  })

  it('has parseable JSON in every usage report', () => {
    for (const f of usageReports) {
      expect(() => JSON.parse(f.text)).not.toThrow()
    }
  })

  it('keeps no inherited skill, agent, plugin or MCP metadata in 1.0.116 captures', () => {
    const inherited = events116.filter((e) =>
      INHERITED_METADATA_RE.test(e.type ?? ''),
    )
    // The captures do contain these events, so an empty list would mean the check is vacuous.
    expect(inherited.length).toBeGreaterThan(0)
    for (const event of inherited) expect(event.data).toEqual({})
  })

  it('keeps no streamed tool input in 1.0.116 captures', () => {
    const deltas = events116.filter(
      (e) => e.type === 'assistant.tool_call_delta',
    )
    expect(deltas.length).toBeGreaterThan(0)
    for (const event of deltas)
      expect(event.data?.inputDelta).toBe('<redacted>')
    // No other event may carry streamed input fields.
    for (const event of events116) {
      if (event.type === 'assistant.tool_call_delta') continue
      expect(event.data ?? {}).not.toHaveProperty('inputDelta')
      expect(event.data ?? {}).not.toHaveProperty('partialOutput')
    }
  })

  it('has no prompt text or completed tool arguments in 1.0.116 captures', () => {
    const userMessages = events116.filter((e) => e.type === 'user.message')
    expect(userMessages.length).toBeGreaterThan(0)
    for (const event of userMessages) {
      expect(event.data?.content).toBe('<prompt>')
      expect(event.data?.transformedContent).toBe('<prompt>')
    }
    for (const event of events116.filter(
      (e) => e.type === 'tool.execution_start',
    )) {
      const args = event.data?.arguments as Record<string, unknown> | undefined
      for (const value of Object.values(args ?? {})) {
        expect(['<redacted>', 120]).toContain(value as string | number)
      }
    }
  })

  it('limits assistant reply text in 1.0.116 captures to the known synthetic replies', () => {
    const messages = events116.filter((e) => e.type === 'assistant.message')
    expect(messages.length).toBeGreaterThan(0)
    for (const event of messages) {
      expect(SYNTHETIC_REPLIES.has(event.data?.content as string)).toBe(true)
    }
  })

  it('limits streamed reply deltas to pieces of the known synthetic replies', () => {
    // Placeholder message IDs repeat across files, so join deltas per file.
    let seen = 0
    for (const f of captures116) {
      const byMessage = new Map<string, string>()
      for (const event of parseEvents(f.text)) {
        if (event.type !== 'assistant.message_delta') continue
        const id = String(event.data?.messageId)
        byMessage.set(
          id,
          (byMessage.get(id) ?? '') + String(event.data?.deltaContent),
        )
      }
      for (const text of byMessage.values()) {
        seen += 1
        expect(SYNTHETIC_REPLIES.has(text), `${f.rel}: ${text}`).toBe(true)
      }
    }
    expect(seen).toBeGreaterThan(0)
  })
})
