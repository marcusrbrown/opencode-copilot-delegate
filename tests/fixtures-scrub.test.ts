import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const fixturesDir = join(import.meta.dir, 'fixtures')

/**
 * Captures from before the placeholder standard. Their session UUIDs are real but were
 * judged non-identifying when captured (see tests/fixtures/README.md, "Sanitization").
 * New fixtures must not be added here: scrub them with scripts/probe-scrub.ts instead.
 */
const LEGACY_UUID_FIXTURES = new Set([
  'happy-path.jsonl',
  'multi-tool.jsonl',
  'model-error.jsonl',
  'connect-mismatch.jsonl',
  'resume-mismatch.jsonl',
])

/** Placeholder session, event and request IDs written by scripts/probe-scrub.ts. */
const PLACEHOLDER_UUID = /^00000000-0000-4000-8000-\d{12}$/
/** The all-zero UUID used as a "never existed" session ID in continuity probes. */
const NIL_UUID_PREFIX = '00000000-0000-0000-0000-'

const UUID_RE =
  /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g

const TOKEN_RE = /\b(?:ghp_|gho_|ghu_|ghs_|ghr_|github_pat_)[A-Za-z0-9_]+/

function listFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...listFiles(full))
    else out.push(full)
  }
  return out
}

const files = listFiles(fixturesDir).map((full) => ({
  full,
  rel: relative(fixturesDir, full),
  text: readFileSync(full, 'utf-8'),
}))

describe('fixture scrubbing', () => {
  it('finds fixtures to check', () => {
    // Guard against the walk silently matching nothing.
    expect(files.length).toBeGreaterThan(5)
    expect(files.some((f) => f.rel.startsWith('usage/'))).toBe(true)
  })

  it('contains no GitHub token prefixes anywhere under tests/fixtures', () => {
    const offenders = files
      .filter((f) => TOKEN_RE.test(f.text))
      .map((f) => f.rel)
    expect(offenders).toEqual([])
  })

  it('contains no home-directory paths or probe run directories', () => {
    const offenders = files
      .filter(
        (f) =>
          /\/(?:Users|home)\/[^/\s"$]/.test(f.text) || f.text.includes('.vol'),
      )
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
    for (const f of files.filter((x) => x.rel.startsWith('usage/'))) {
      expect(() => JSON.parse(f.text)).not.toThrow()
    }
  })

  it('keeps no inherited skill, agent or plugin metadata and no streamed input in 1.0.116 captures', () => {
    const events = files
      .filter((f) => f.rel.endsWith('-1.0.116.jsonl'))
      .flatMap((f) => f.text.split('\n').filter((l) => l.length > 0))
      .map(
        (l) =>
          JSON.parse(l) as { type?: string; data?: Record<string, unknown> },
      )
    const inherited = events.filter((e) =>
      /^(?:session\.(?:skills_loaded|custom_agents_updated|mcp_servers_loaded)|plugin\.)/.test(
        e.type ?? '',
      ),
    )
    expect(inherited.length).toBeGreaterThan(0)
    for (const event of inherited) expect(event.data).toEqual({})
    for (const event of events.filter(
      (e) => e.type === 'assistant.tool_call_delta',
    )) {
      expect(event.data?.inputDelta).toBe('<redacted>')
    }
  })

  it('has no prompt text in 1.0.116 captures', () => {
    // user.message content is replaced by a marker; tool arguments by <redacted>
    const userMessages = files
      .filter((f) => f.rel.endsWith('-1.0.116.jsonl'))
      .flatMap((f) => f.text.split('\n').filter((l) => l.length > 0))
      .map(
        (l) => JSON.parse(l) as { type?: string; data?: { content?: string } },
      )
      .filter((event) => event.type === 'user.message')
    expect(userMessages.length).toBeGreaterThan(0)
    for (const event of userMessages) {
      expect(event.data?.content).toBe('<prompt>')
    }
  })
})
