import { describe, expect, it } from 'bun:test'
import { parseToolCalls, parseToolOutput } from './helpers/opencode-events'

const toolUse = (part: unknown) =>
  JSON.stringify({ type: 'tool_use', timestamp: 1, sessionID: 'ses_1', part })

const completed = {
  type: 'tool',
  tool: 'copilot_output',
  callID: 'call_1',
  state: {
    status: 'completed',
    input: { task_id: 'cpl_does_not_exist' },
    output:
      '{"task_id":"cpl_does_not_exist","status":"unknown","error":"Task not found in this OpenCode process"}',
  },
}

describe('parseToolCalls', () => {
  it('returns finished tool calls with input and output', () => {
    const stdout = [
      JSON.stringify({ type: 'step_start', part: { type: 'step-start' } }),
      toolUse(completed),
      JSON.stringify({ type: 'text', part: { text: 'the status is unknown' } }),
    ].join('\n')

    expect(parseToolCalls(stdout)).toEqual([
      {
        tool: 'copilot_output',
        status: 'completed',
        input: { task_id: 'cpl_does_not_exist' },
        output: completed.state.output,
      },
    ])
  })

  it('ignores model prose, so a reply that only says "unknown" proves nothing', () => {
    const stdout = JSON.stringify({
      type: 'text',
      part: { text: 'The status is unknown to me.' },
    })

    expect(parseToolCalls(stdout)).toEqual([])
  })

  it('skips non-JSON lines and tool parts that have not finished', () => {
    const stdout = [
      'plain footer line',
      '{not json',
      toolUse({ ...completed, state: { status: 'running', input: {} } }),
    ].join('\n')

    expect(parseToolCalls(stdout)).toEqual([])
  })

  it('reports an errored call without an output', () => {
    const stdout = toolUse({
      ...completed,
      state: { status: 'error', input: {}, error: 'boom' },
    })

    expect(parseToolCalls(stdout)).toEqual([
      {
        tool: 'copilot_output',
        status: 'error',
        input: {},
        output: undefined,
      },
    ])
  })
})

describe('parseToolOutput', () => {
  it('parses the tool result string as an object', () => {
    const [call] = parseToolCalls(toolUse(completed))
    expect(call && parseToolOutput(call)).toMatchObject({
      task_id: 'cpl_does_not_exist',
      status: 'unknown',
    })
  })

  it('returns undefined for non-object or unparseable output', () => {
    expect(
      parseToolOutput({
        tool: 't',
        status: 'completed',
        input: {},
        output: 'not json',
      }),
    ).toBeUndefined()
    expect(
      parseToolOutput({
        tool: 't',
        status: 'completed',
        input: {},
        output: '[1]',
      }),
    ).toBeUndefined()
  })
})
