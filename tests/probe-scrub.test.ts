import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { scrubJsonl, scrubUsage } from '../scripts/probe-scrub'

const fixturesDir = join(import.meta.dir, 'fixtures')

const SESSION = '3f2a9c1e-7b44-4d0e-9a51-c0ffee123456'
const OTHER = 'a1b2c3d4-e5f6-4a7b-8c9d-0123456789ab'
const TOKEN = 'ghp_0123456789abcdefghijklmnopqrstuvwxyz'

function line(event: Record<string, unknown>): string {
  return JSON.stringify(event)
}

/** A capture with every kind of leak the scrubber is meant to stop. */
function syntheticCapture(): string {
  return [
    line({
      type: 'session.start',
      id: OTHER,
      parentId: null,
      timestamp: '2026-01-01T00:00:00.000Z',
      data: {
        sessionId: SESSION,
        selectedModel: 'm',
        context: { cwd: '/home/alice/work/project', branch: 'alice/secret' },
      },
    }),
    // Inherited metadata with a personal name and home paths.
    line({
      type: 'session.skills_loaded',
      data: {
        skills: [
          {
            name: 'voice',
            description: "Alice Example's personal brand voice",
            path: '/home/alice/.agents/skills/voice/SKILL.md',
          },
        ],
      },
    }),
    line({
      type: 'session.custom_agents_updated',
      data: {
        agents: [],
        errors: ['/Users/alice/.claude/agents/alice-reviewer.md: bad'],
      },
    }),
    line({
      type: 'session.mcp_servers_loaded',
      data: {
        servers: [
          {
            name: 's',
            serverMetadata: { instructions: 'Contact alice@example.com' },
          },
        ],
      },
    }),
    line({
      type: 'plugin.loaded',
      data: { name: 'alice-plugin', path: '/home/alice/p' },
    }),
    line({
      type: 'user.message',
      data: {
        content: 'Alice private prompt',
        transformedContent: 'Alice private prompt (transformed)',
        attachments: [
          {
            type: 'file',
            path: '/home/alice/probe.png',
            displayName: 'probe.png',
          },
        ],
      },
    }),
    // Streamed tool input and partial output.
    line({
      type: 'assistant.tool_call_delta',
      data: {
        toolCallId: 'call_abcDEF123',
        toolName: 'bash',
        inputDelta: '{"command":"cat /private/var/folders/ab/T/alice-notes"}',
      },
    }),
    line({
      type: 'tool.execution_partial_result',
      data: { toolCallId: 'call_abcDEF123', partialOutput: `token ${TOKEN}` },
    }),
    line({
      type: 'tool.execution_start',
      data: {
        toolCallId: 'call_abcDEF123',
        toolName: 'bash',
        arguments: {
          command: 'rm /home/alice/x',
          description: 'delete alice file',
        },
      },
    }),
    // A kept field that still carries a path, a token and a UUID.
    line({
      type: 'assistant.message',
      data: {
        messageId: OTHER,
        content: `OK ${TOKEN} in /private/var/folders/xx/T/scratch/f and ${OTHER}`,
        toolRequests: [],
      },
    }),
    line({
      type: 'result',
      sessionId: SESSION,
      exitCode: 0,
      usage: { premiumRequests: 0.25 },
    }),
  ].join('\n')
}

describe('scrubJsonl', () => {
  const out = scrubJsonl(syntheticCapture())
  const events = out
    .split('\n')
    .filter(Boolean)
    .map(
      (l) => JSON.parse(l) as { type: string; data?: Record<string, unknown> },
    )
  const byType = (type: string) => events.find((e) => e.type === type)

  it('removes personal names, home paths, scratch paths, emails, tokens and real UUIDs', () => {
    for (const leak of [
      'alice',
      'Alice',
      '/home/',
      '/Users/',
      '/private/var',
      'example.com',
      'ghp_',
      SESSION,
      OTHER,
    ]) {
      expect(out).not.toContain(leak)
    }
  })

  it('drops inherited skill, agent, plugin and MCP metadata', () => {
    expect(byType('session.skills_loaded')?.data).toEqual({})
    expect(byType('session.custom_agents_updated')?.data).toEqual({})
    expect(byType('session.mcp_servers_loaded')?.data).toEqual({})
    expect(byType('plugin.loaded')?.data).toEqual({})
  })

  it('redacts streamed tool input and drops partial results', () => {
    expect(byType('assistant.tool_call_delta')?.data).toEqual({
      toolCallId: 'call_0001',
      toolName: 'bash',
      inputDelta: '<redacted>',
    })
    expect(byType('tool.execution_partial_result')?.data).toEqual({})
  })

  it('redacts prompts and completed tool arguments but keeps attachment names', () => {
    expect(byType('user.message')?.data).toMatchObject({
      content: '<prompt>',
      transformedContent: '<prompt>',
      attachments: [
        { type: 'file', displayName: 'probe.png', path: '$HOME/probe.png' },
      ],
    })
    expect(byType('tool.execution_start')?.data?.arguments).toEqual({
      command: '<redacted>',
      description: '<redacted>',
    })
  })

  it('keeps the fields the tests need, with placeholder IDs and rewritten paths', () => {
    expect(byType('session.start')?.data).toMatchObject({
      sessionId: '00000000-0000-4000-8000-000000000001',
      selectedModel: 'm',
      context: { cwd: '$HOME/work/project' },
    })
    expect(byType('session.start')?.data).not.toHaveProperty('context.branch')
    const message = byType('assistant.message')?.data
    expect(message?.content).toBe(
      'OK <token> in $TMP and 00000000-0000-4000-8000-000000000002',
    )
    const result = events.at(-1) as unknown as Record<string, unknown>
    expect(result).toMatchObject({
      type: 'result',
      sessionId: '00000000-0000-4000-8000-000000000001',
      exitCode: 0,
    })
  })

  it('is a fixed point on the committed 1.0.116 captures', () => {
    const names = readdirSync(fixturesDir).filter((f) =>
      f.endsWith('-1.0.116.jsonl'),
    )
    expect(names.length).toBeGreaterThan(0)
    for (const name of names) {
      const text = readFileSync(join(fixturesDir, name), 'utf8')
      expect(scrubJsonl(text), name).toBe(text)
    }
  })
})

describe('scrubUsage', () => {
  it('rewrites paths, tokens and UUIDs in a usage report and keeps the numbers', () => {
    const report = JSON.stringify({
      totalNanoAiu: 12500000000,
      totalPremiumRequestCost: 0.25,
      currentModel: 'm',
      note: `see /home/alice/x ${TOKEN} ${OTHER}`,
      promptCacheBreakState: [{ model_call_id: 'opaque' }],
    })

    const out = scrubUsage(report)

    expect(out).not.toMatch(/alice|\/home\/|ghp_|a1b2c3d4/)
    expect(out).not.toContain('promptCacheBreakState')
    expect(JSON.parse(out)).toMatchObject({
      totalNanoAiu: 12500000000,
      totalPremiumRequestCost: 0.25,
      note: 'see $HOME/x <token> 00000000-0000-4000-8000-000000000002',
    })
  })

  it('is a fixed point on the committed usage reports', () => {
    const dir = join(fixturesDir, 'usage')
    for (const name of readdirSync(dir)) {
      const text = readFileSync(join(dir, name), 'utf8')
      expect(scrubUsage(text), name).toBe(text)
    }
  })
})
