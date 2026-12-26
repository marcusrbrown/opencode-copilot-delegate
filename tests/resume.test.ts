/**
 * Tests for the copilot_resume tool.
 *
 * Covers: catalog registration, argv assembly, UUID preflight, known-task
 * addDirs reuse, validation errors, CLI no-match stderr normalization,
 * pidFilePath orphan tracking, and non-blocking behavior for name targets.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { PluginInput } from '@opencode-ai/plugin'
import type { ToolContext } from '@opencode-ai/plugin/tool'
import { serverV1 } from '../src/hosts/v1'
import { _resetPluginSingleton } from '../src/runtime/plugin-singleton'
import { spawnCopilot } from '../src/runtime/subprocess'
import { cleanupAll, createTask } from '../src/runtime/task-registry'
import { createDelegateTool } from '../src/tools/delegate'
import {
  createResumeTool,
  DEFAULT_RESUME_PROMPT,
  launchResume,
} from '../src/tools/resume'
import { overrideEnv } from './helpers/env'

type ToolResultObject = Record<string, unknown>

const tempPaths: string[] = []
const ENV_KEYS = [
  'PATH',
  'HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'OPENCODE_SESSION_ID',
  'COPILOT_HOME',
  'COPILOT_CONFIG_DIR',
] as const
let restoreEnv: (() => void) | undefined
let xdgStateHome = ''

const VALID_UUID = '123e4567-e89b-12d3-a456-426614174000'

beforeEach(() => {
  _resetPluginSingleton()

  const homeDir = mkdtempSync(join(tmpdir(), 'resume-test-home-'))
  const xdgCacheHome = mkdtempSync(join(tmpdir(), 'resume-test-cache-'))
  // Plugin init resolves its PID-file dir from XDG_STATE_HOME (else
  // os.homedir(), which Bun does not re-read after an in-process HOME change),
  // so without this the suite writes to the developer's real state dir.
  xdgStateHome = mkdtempSync(join(tmpdir(), 'resume-test-state-'))
  tempPaths.push(homeDir, xdgCacheHome, xdgStateHome)
  restoreEnv = overrideEnv(ENV_KEYS, {
    HOME: homeDir,
    XDG_CACHE_HOME: xdgCacheHome,
    XDG_STATE_HOME: xdgStateHome,
    OPENCODE_SESSION_ID: 'resume-test-session',
    COPILOT_HOME: undefined,
    COPILOT_CONFIG_DIR: undefined,
  })
})

afterEach(async () => {
  process.emit('beforeExit', 0)
  await delay(0)
  await cleanupAll()

  restoreEnv?.()
  restoreEnv = undefined

  for (const p of tempPaths.splice(0)) {
    rmSync(p, { force: true, recursive: true })
  }
})

function makeMockClient(): PluginInput['client'] {
  return {
    session: {
      prompt: async () => {},
    },
    tui: {
      showToast: () => {},
    },
    app: {
      log: async () => {},
    },
  } as unknown as PluginInput['client']
}

function makePluginInput(directory: string): PluginInput {
  return {
    client: makeMockClient(),
    project: {
      id: 'project-resume',
      name: 'project-resume',
      root: directory,
      worktree: directory,
      time: { created: Date.now(), updated: Date.now() },
    } as unknown as PluginInput['project'],
    directory,
    worktree: directory,
    experimental_workspace: { register: () => {} },
    serverUrl: new URL('http://localhost:3000'),
    $: {} as PluginInput['$'],
  }
}

function makeToolContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    sessionID: 'session-resume',
    messageID: 'message-resume',
    agent: 'default',
    directory: process.cwd(),
    worktree: process.cwd(),
    abort: new AbortController().signal,
    metadata: () => {},
    ask: (() => {
      throw new Error('ask should not be called in resume tests')
    }) as ToolContext['ask'],
    ...overrides,
  }
}

function expectObject(value: unknown): ToolResultObject {
  expect(typeof value).toBe('string')
  return JSON.parse(value as string) as ToolResultObject
}

function makeFakeResumeBin(
  configDir?: string,
  sessionFiles: readonly string[] = ['session.db'],
): {
  binDir: string
  configDir: string
} {
  const binDir = mkdtempSync(join(tmpdir(), 'resume-test-bin-'))
  const resolvedConfigDir =
    configDir ?? mkdtempSync(join(tmpdir(), 'resume-test-config-'))
  tempPaths.push(binDir, resolvedConfigDir)

  const sessionStateDir = join(resolvedConfigDir, 'session-state', VALID_UUID)
  mkdirSync(sessionStateDir, { recursive: true })
  for (const file of sessionFiles) {
    writeFileSync(join(sessionStateDir, file), '')
  }

  const copilotPath = join(binDir, 'copilot')
  writeFileSync(
    copilotPath,
    `#!/usr/bin/env bash
# Mirrors CLI 1.0.116: a non-interactive --resume needs a prompt. The plugin sends
# it as one --prompt=<text> element (clap rejects -p followed by a --x value as an
# unknown flag). Each received argv element is logged one per line to argv.log.
resume_id=""
has_prompt=0
add_dirs=()

: > "$(dirname "$0")/argv.log"
for arg in "$@"; do
  printf '%s\\n' "$arg" >> "$(dirname "$0")/argv.log"
done

while [ $# -gt 0 ]; do
  case "$1" in
    --prompt=*)
      has_prompt=1
      ;;
    --resume=*)
      resume_id="\${1#--resume=}"
      ;;
    --add-dir)
      shift
      add_dirs+=("$1")
      ;;
    --add-dir=*)
      add_dirs+=("\${1#--add-dir=}")
      ;;
  esac
  shift
done

if [ -n "$resume_id" ] && [ "$has_prompt" -eq 0 ]; then
  echo "No prompt provided. Run in an interactive terminal or provide a prompt with -p or via standard in." >&2
  exit 1
fi

case "$resume_id" in
  "no-match-name")
    echo "Error: No session, task, or name matched 'no-match-name'" >&2
    exit 1
    ;;
  "${VALID_UUID}")
    if [ "\${#add_dirs[@]}" -gt 0 ]; then
      printf '%s\\n' '{"type":"add-dirs","count":"'"\${#add_dirs[@]}"'"}'
    fi
    printf '%s\\n' '{"type":"assistant.message","data":{"messageId":"msg-resume","content":"resumed","toolRequests":[]}}'
    printf '%s\\n' '{"type":"result","sessionId":"${VALID_UUID}","exitCode":0,"usage":{}}'
    exit 0
    ;;
  *)
    printf '%s\\n' '{"type":"assistant.message","data":{"messageId":"msg-default","content":"default","toolRequests":[]}}'
    printf '%s\\n' '{"type":"result","sessionId":"session-default","exitCode":0,"usage":{}}'
    exit 0
    ;;
esac
`,
  )
  chmodSync(copilotPath, 0o755)

  return { binDir, configDir: resolvedConfigDir }
}

function makeLongRunningResumeBin(sleepMs: number): { binDir: string } {
  const binDir = mkdtempSync(join(tmpdir(), 'resume-test-slow-bin-'))
  tempPaths.push(binDir)

  const copilotPath = join(binDir, 'copilot')
  const sleepSecs = (sleepMs / 1000).toFixed(3)
  writeFileSync(
    copilotPath,
    `#!/usr/bin/env bash
sleep ${sleepSecs}
printf '%s\\n' '{"type":"assistant.message","data":{"messageId":"msg-slow","content":"slow","toolRequests":[]}}'
printf '%s\\n' '{"type":"result","sessionId":"session-slow","exitCode":0,"usage":{}}'
exit 0
`,
  )
  chmodSync(copilotPath, 0o755)

  return { binDir }
}

describe('copilot_resume tool', () => {
  describe('catalog registration', () => {
    it('registers copilot_resume as the 4th tool (catalog grows 3 → 4)', async () => {
      const input = makePluginInput(process.cwd())
      const result = await serverV1(input)

      expect(Object.keys(result.tool ?? {}).sort()).toEqual([
        'copilot_cancel',
        'copilot_delegate',
        'copilot_output',
        'copilot_resume',
      ])
    })

    it('copilot_resume args carry normalizeToolArgSchemas overrides', async () => {
      const input = makePluginInput(process.cwd())
      const result = await serverV1(input)
      const tools = result.tool as NonNullable<typeof result.tool>

      const resumeArgs = tools.copilot_resume.args as Record<string, unknown>
      const targetIdSchema = resumeArgs.target_id
      const override = (
        targetIdSchema as { _zod: { toJSONSchema?: () => unknown } }
      )._zod.toJSONSchema

      expect(typeof override).toBe('function')
      const emitted = override?.() as Record<string, unknown>
      expect(typeof emitted.description).toBe('string')
      expect((emitted.description as string).length).toBeGreaterThan(10)
    })
  })

  describe('UUID target with local session present', () => {
    it('spawns copilot --resume=<uuid> and returns a cpl_ task_id', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'resume-uuid-happy-'))
      tempPaths.push(cwd)

      const { binDir, configDir } = makeFakeResumeBin()
      process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
      process.env.COPILOT_CONFIG_DIR = configDir

      const client = makeMockClient()
      const tool = createResumeTool({
        client,
        directory: cwd,
      })

      const raw = await tool.execute(
        { target_id: VALID_UUID },
        makeToolContext({ directory: cwd, worktree: cwd }),
      )

      const output = expectObject(raw)
      expect(output.task_id).toMatch(/^cpl_[0-9a-f-]+$/)
      expect(output.error).toBeUndefined()
    })

    it('created task has origin: resume', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'resume-origin-'))
      tempPaths.push(cwd)

      const { binDir, configDir } = makeFakeResumeBin()
      process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
      process.env.COPILOT_CONFIG_DIR = configDir

      const client = makeMockClient()
      const tool = createResumeTool({ client, directory: cwd })

      const raw = await tool.execute(
        { target_id: VALID_UUID },
        makeToolContext({ directory: cwd, worktree: cwd }),
      )

      const { task_id: taskId } = expectObject(raw)
      expect(typeof taskId).toBe('string')

      const { getTask } = await import('../src/runtime/task-registry')
      const task = getTask(taskId as string)
      expect(task?.origin).toBe('resume')
    })
  })

  describe('UUID preflight session evidence', () => {
    async function resumeWith(
      sessionFiles: readonly string[],
      env: Record<string, string>,
    ): Promise<ToolResultObject> {
      const cwd = mkdtempSync(join(tmpdir(), 'resume-evidence-'))
      tempPaths.push(cwd)
      const { binDir, configDir } = makeFakeResumeBin(undefined, sessionFiles)
      process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
      for (const [key, value] of Object.entries(env)) {
        process.env[key] = value === '$CONFIG' ? configDir : value
      }

      const tool = createResumeTool({
        client: makeMockClient(),
        directory: cwd,
      })
      const raw = await tool.execute(
        { target_id: VALID_UUID },
        makeToolContext({ directory: cwd, worktree: cwd }),
      )
      return expectObject(raw)
    }

    it('passes with only events.jsonl (CLI 1.0.116 creates session.db lazily)', async () => {
      const output = await resumeWith(['events.jsonl', 'workspace.yaml'], {
        COPILOT_HOME: '$CONFIG',
      })
      expect(output.error).toBeUndefined()
      expect(output.task_id).toMatch(/^cpl_[0-9a-f-]+$/)
    })

    it('passes with only session.db (older CLIs)', async () => {
      const output = await resumeWith(['session.db'], {
        COPILOT_HOME: '$CONFIG',
      })
      expect(output.error).toBeUndefined()
      expect(output.task_id).toMatch(/^cpl_[0-9a-f-]+$/)
    })

    it('refuses a pre-flight-failure dir with only workspace.yaml, without spawning', async () => {
      const output = await resumeWith(['workspace.yaml'], {
        COPILOT_HOME: '$CONFIG',
      })
      expect(output.error).toBe(`No local session found for UUID ${VALID_UUID}`)
      expect(output.task_id).toBeUndefined()
    })

    it('honors COPILOT_HOME for the session lookup', async () => {
      const output = await resumeWith(['events.jsonl'], {
        COPILOT_HOME: '$CONFIG',
      })
      expect(output.task_id).toMatch(/^cpl_[0-9a-f-]+$/)
    })

    it('falls back to COPILOT_CONFIG_DIR when COPILOT_HOME is unset', async () => {
      const output = await resumeWith(['events.jsonl'], {
        COPILOT_CONFIG_DIR: '$CONFIG',
      })
      expect(output.task_id).toMatch(/^cpl_[0-9a-f-]+$/)
    })
  })

  describe('UUID target with no local session', () => {
    it('returns structured error without spawning when session.db is absent', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'resume-no-session-'))
      const emptyConfigDir = mkdtempSync(join(tmpdir(), 'resume-empty-config-'))
      tempPaths.push(cwd, emptyConfigDir)

      const binDir = mkdtempSync(join(tmpdir(), 'resume-no-session-bin-'))
      tempPaths.push(binDir)
      const copilotPath = join(binDir, 'copilot')
      writeFileSync(
        copilotPath,
        `#!/usr/bin/env bash
echo "SHOULD NOT SPAWN" >&2
exit 1
`,
      )
      chmodSync(copilotPath, 0o755)

      process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
      process.env.COPILOT_CONFIG_DIR = emptyConfigDir

      const client = makeMockClient()
      const tool = createResumeTool({ client, directory: cwd })

      const raw = await tool.execute(
        { target_id: VALID_UUID },
        makeToolContext({ directory: cwd, worktree: cwd }),
      )

      const output = expectObject(raw)
      expect(output.error).toBe(`No local session found for UUID ${VALID_UUID}`)
      expect(output.task_id).toBeUndefined()
    })
  })

  describe('cpl_ plugin task ID rejection', () => {
    it('returns structured error for cpl_ target without spawning', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'resume-cpl-reject-'))
      tempPaths.push(cwd)

      const binDir = mkdtempSync(join(tmpdir(), 'resume-cpl-bin-'))
      tempPaths.push(binDir)
      const copilotPath = join(binDir, 'copilot')
      writeFileSync(
        copilotPath,
        `#!/usr/bin/env bash
echo "SHOULD NOT SPAWN" >&2
exit 1
`,
      )
      chmodSync(copilotPath, 0o755)
      process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`

      const client = makeMockClient()
      const tool = createResumeTool({ client, directory: cwd })

      const raw = await tool.execute(
        { target_id: 'cpl_abc123' },
        makeToolContext({ directory: cwd, worktree: cwd }),
      )

      const output = expectObject(raw)
      expect(output.error).toBeDefined()
      expect(typeof output.error).toBe('string')
      expect(output.error as string).toContain('copilot_output')
      expect(output.task_id).toBeUndefined()
    })

    it('returns error for cpl_<uuid> without spawning', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'resume-cpl-uuid-'))
      tempPaths.push(cwd)

      const client = makeMockClient()
      const tool = createResumeTool({ client, directory: cwd })

      const raw = await tool.execute(
        { target_id: `cpl_${VALID_UUID}` },
        makeToolContext({ directory: cwd, worktree: cwd }),
      )

      const output = expectObject(raw)
      expect(output.error).toBeDefined()
      expect(output.task_id).toBeUndefined()
    })
  })

  describe('uppercase UUID canonicalization', () => {
    it('accepts uppercase UUID and canonicalizes to lowercase in argv', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'resume-upper-uuid-'))
      tempPaths.push(cwd)

      const { binDir, configDir } = makeFakeResumeBin()
      process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
      process.env.COPILOT_CONFIG_DIR = configDir

      const client = makeMockClient()
      const tool = createResumeTool({ client, directory: cwd })

      const UPPER_UUID = VALID_UUID.toUpperCase()
      const raw = await tool.execute(
        { target_id: UPPER_UUID },
        makeToolContext({ directory: cwd, worktree: cwd }),
      )

      const output = expectObject(raw)
      expect(output.task_id).toMatch(/^cpl_[0-9a-f-]+$/)
      expect(output.error).toBeUndefined()

      const { getTask } = await import('../src/runtime/task-registry')
      const task = getTask(output.task_id as string)
      // argv should contain the lowercase canonical form
      const resumeArg = task?.args?.find((a) => a.startsWith('--resume='))
      expect(resumeArg).toBe(`--resume=${VALID_UUID}`)
    })
  })

  describe('known plugin task target reuses captured addDirs', () => {
    it('reuses addDirs from a known task when caller omits addDirs', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'resume-known-task-'))
      tempPaths.push(cwd)

      const { binDir, configDir } = makeFakeResumeBin()
      process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
      process.env.COPILOT_CONFIG_DIR = configDir

      const { createTask } = await import('../src/runtime/task-registry')
      const { spawnCopilot } = await import('../src/runtime/subprocess')

      const fakeSpawn = spawnCopilot(
        [
          '--prompt=Return JSONL',
          '--output-format',
          'json',
          '-s',
          '--allow-all-tools',
          '--no-ask-user',
        ],
        { cwd },
      )
      const knownTask = createTask({
        ...fakeSpawn,
        parentSessionID: 'session-known',
        startedAt: Date.now(),
        args: ['--prompt=Return JSONL'],
        cwd,
        origin: 'spawn',
        addDirs: [cwd],
      })
      knownTask.copilotSessionId = VALID_UUID

      const client = makeMockClient()
      const tool = createResumeTool({ client, directory: cwd })

      const raw = await tool.execute(
        { target_id: VALID_UUID },
        makeToolContext({ directory: cwd, worktree: cwd }),
      )

      const output = expectObject(raw)
      expect(output.task_id).toMatch(/^cpl_[0-9a-f-]+$/)
      expect(output.error).toBeUndefined()

      const { getTask } = await import('../src/runtime/task-registry')
      const resumeTask = getTask(output.task_id as string)
      expect(resumeTask?.args).toBeDefined()
      const args = resumeTask?.args ?? []
      const addDirIdx = args.indexOf('--add-dir')
      expect(addDirIdx).toBeGreaterThanOrEqual(0)
      expect(args[addDirIdx + 1]).toBe(cwd)
    })

    it('reuses addDirs from a known task when caller passes empty addDirs: []', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'resume-empty-adddir-'))
      tempPaths.push(cwd)

      const { binDir, configDir } = makeFakeResumeBin()
      process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
      process.env.COPILOT_CONFIG_DIR = configDir

      const { createTask } = await import('../src/runtime/task-registry')
      const { spawnCopilot } = await import('../src/runtime/subprocess')

      const fakeSpawn = spawnCopilot(
        [
          '--prompt=Return JSONL',
          '--output-format',
          'json',
          '-s',
          '--allow-all-tools',
          '--no-ask-user',
        ],
        { cwd },
      )
      const knownTask = createTask({
        ...fakeSpawn,
        parentSessionID: 'session-empty-adddir',
        startedAt: Date.now(),
        args: ['--prompt=Return JSONL'],
        cwd,
        origin: 'spawn',
        addDirs: [cwd],
      })
      knownTask.copilotSessionId = VALID_UUID

      const client = makeMockClient()
      const tool = createResumeTool({ client, directory: cwd })

      const raw = await tool.execute(
        { target_id: VALID_UUID, add_dir: [] },
        makeToolContext({ directory: cwd, worktree: cwd }),
      )

      const output = expectObject(raw)
      expect(output.task_id).toMatch(/^cpl_[0-9a-f-]+$/)
      expect(output.error).toBeUndefined()

      const { getTask } = await import('../src/runtime/task-registry')
      const resumeTask = getTask(output.task_id as string)
      const args = resumeTask?.args ?? []
      const addDirIdx = args.indexOf('--add-dir')
      expect(addDirIdx).toBeGreaterThanOrEqual(0)
      expect(args[addDirIdx + 1]).toBe(cwd)
    })
  })

  describe('invalid target ID', () => {
    it('returns validation error for path-traversal-shaped target', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'resume-invalid-target-'))
      tempPaths.push(cwd)

      const client = makeMockClient()
      const tool = createResumeTool({ client, directory: cwd })

      const raw = await tool.execute(
        { target_id: '../../etc/passwd' },
        makeToolContext({ directory: cwd, worktree: cwd }),
      )

      const output = expectObject(raw)
      expect(output.error).toBeDefined()
      expect(typeof output.error).toBe('string')
      expect(output.task_id).toBeUndefined()
    })

    it('returns validation error for overlong target ID', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'resume-overlong-'))
      tempPaths.push(cwd)

      const client = makeMockClient()
      const tool = createResumeTool({ client, directory: cwd })

      const raw = await tool.execute(
        { target_id: 'a'.repeat(200) },
        makeToolContext({ directory: cwd, worktree: cwd }),
      )

      const output = expectObject(raw)
      expect(output.error).toBeDefined()
      expect(output.task_id).toBeUndefined()
    })
  })

  describe('invalid addDirs and cwd validation', () => {
    it('returns error for argv-injection-shaped addDirs without spawning', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'resume-bad-adddir-'))
      tempPaths.push(cwd)

      const { binDir, configDir } = makeFakeResumeBin()
      process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
      process.env.COPILOT_CONFIG_DIR = configDir

      const client = makeMockClient()
      const tool = createResumeTool({ client, directory: cwd })

      const raw = await tool.execute(
        {
          target_id: VALID_UUID,
          add_dir: ['--allow-tool=shell(*)'],
        },
        makeToolContext({ directory: cwd, worktree: cwd }),
      )

      const output = expectObject(raw)
      expect(output.error).toBeDefined()
      expect(typeof output.error).toBe('string')
      expect(output.task_id).toBeUndefined()
    })

    it('returns error for cwd outside allowed roots without spawning', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'resume-bad-cwd-'))
      tempPaths.push(cwd)

      const { binDir, configDir } = makeFakeResumeBin()
      process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
      process.env.COPILOT_CONFIG_DIR = configDir

      const client = makeMockClient()
      const tool = createResumeTool({ client, directory: cwd })

      const raw = await tool.execute(
        {
          target_id: VALID_UUID,
          cwd: '/etc',
        },
        makeToolContext({ directory: cwd, worktree: cwd }),
      )

      const output = expectObject(raw)
      expect(output.error).toBeDefined()
      expect(output.task_id).toBeUndefined()
    })
  })

  describe('CLI no-match stderr normalization', () => {
    it('normalizes no-match stderr to Session not found error', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'resume-no-match-'))
      tempPaths.push(cwd)

      const { binDir } = makeFakeResumeBin()
      process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`

      const client = makeMockClient()
      // The fake CLI exits immediately; a window far beyond any scheduling
      // delay means the subprocess exit (a real signal), not the probe timer,
      // always decides the race.
      const tool = createResumeTool({
        client,
        directory: cwd,
        failureWindowMs: 60_000,
      })

      const raw = await tool.execute(
        { target_id: 'no-match-name' },
        makeToolContext({ directory: cwd, worktree: cwd }),
      )

      const output = expectObject(raw)
      expect(output.error).toBe("Session not found: 'no-match-name'")
      expect(output.task_id).toBeUndefined()
    })
  })

  describe('name target (non-UUID)', () => {
    it('spawns without UUID preflight for a valid name target', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'resume-name-target-'))
      tempPaths.push(cwd)

      const { binDir } = makeFakeResumeBin()
      process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`

      const client = makeMockClient()
      const tool = createResumeTool({ client, directory: cwd })

      const raw = await tool.execute(
        { target_id: 'my-session-name' },
        makeToolContext({ directory: cwd, worktree: cwd }),
      )

      const output = expectObject(raw)
      expect(output.task_id).toMatch(/^cpl_[0-9a-f-]+$/)
      expect(output.error).toBeUndefined()
    })

    it('returns a running task for a long-running name target', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'resume-name-slow-'))
      tempPaths.push(cwd)

      const { binDir } = makeLongRunningResumeBin(1000)
      process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`

      const client = makeMockClient()
      const tool = createResumeTool({ client, directory: cwd })

      const raw = await tool.execute(
        { target_id: 'long-running-session' },
        makeToolContext({ directory: cwd, worktree: cwd }),
      )

      const output = expectObject(raw)
      expect(output.task_id).toMatch(/^cpl_[0-9a-f-]+$/)
      expect(output.error).toBeUndefined()

      const { getTask } = await import('../src/runtime/task-registry')
      const task = getTask(output.task_id as string)
      expect(task?.status).toBe('running')
    })
  })

  describe('pidFilePath orphan tracking', () => {
    it('passes pidFilePath from tool options into the spawned task and writes the pid file', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'resume-pid-'))
      tempPaths.push(cwd)

      const { binDir } = makeLongRunningResumeBin(1000)
      process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`

      const pidFilePath = join(cwd, 'orphan.pid')
      const client = makeMockClient()
      const tool = createResumeTool({ client, directory: cwd, pidFilePath })

      const raw = await tool.execute(
        { target_id: 'long-running-session' },
        makeToolContext({ directory: cwd, worktree: cwd }),
      )

      const { task_id: taskId } = expectObject(raw)
      expect(typeof taskId).toBe('string')

      const { getTask } = await import('../src/runtime/task-registry')
      const task = getTask(taskId as string)
      expect(task?.pid).toBeGreaterThan(0)

      const deadline = Date.now() + 1000
      while (!existsSync(pidFilePath) && Date.now() < deadline) {
        await delay(20)
      }

      expect(existsSync(pidFilePath)).toBe(true)
      const pidFileContent = readFileSync(pidFilePath, 'utf8').trim()
      expect(
        pidFileContent
          .split('\n')
          .some((line) => line.startsWith(`${task?.pid}\t`)),
      ).toBe(true)
    })
  })
})

describe('plugin tool catalog with copilot_resume', () => {
  it('lists exactly 4 tools after resume registration', async () => {
    const input = makePluginInput(process.cwd())
    const result = await serverV1(input)

    const toolNames = Object.keys(result.tool ?? {}).sort()
    expect(toolNames).toEqual([
      'copilot_cancel',
      'copilot_delegate',
      'copilot_output',
      'copilot_resume',
    ])
  })

  it('roots the orphans directory under the temp XDG_STATE_HOME', async () => {
    // Given the suite's isolated XDG_STATE_HOME
    expect(process.env.XDG_STATE_HOME).toBe(xdgStateHome)
    expect(xdgStateHome.startsWith(tmpdir())).toBe(true)

    // When the plugin is loaded
    await serverV1(makePluginInput(process.cwd()))

    // Then init created its state under the temp dir, not the real home
    expect(
      existsSync(join(xdgStateHome, 'opencode-copilot-delegate', 'orphans')),
    ).toBe(true)
  })

  it('schema-walk covers copilot_resume target_id and add_dir args', async () => {
    const input = makePluginInput(process.cwd())
    const result = await serverV1(input)
    const tools = result.tool as NonNullable<typeof result.tool>

    const cases: Array<{ tool: keyof typeof tools; arg: string }> = [
      { tool: 'copilot_resume', arg: 'target_id' },
      { tool: 'copilot_resume', arg: 'add_dir' },
      { tool: 'copilot_resume', arg: 'prompt' },
    ]

    for (const { tool: toolId, arg } of cases) {
      const schema = (tools[toolId].args as Record<string, unknown>)[arg]
      const override = (schema as { _zod: { toJSONSchema?: () => unknown } })
        ._zod.toJSONSchema
      expect(typeof override).toBe('function')

      const emitted = override?.() as Record<string, unknown>
      expect(typeof emitted.description).toBe('string')
      expect((emitted.description as string).length).toBeGreaterThan(5)
    }
  })
})

describe('name-target fast-success pipeline regression', () => {
  it('copilot_output reaches completed envelope with origin: resume and copilot_session_id after name-target resume', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'resume-pipeline-'))
    tempPaths.push(cwd)

    const { binDir } = makeFakeResumeBin()
    process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`

    const client = makeMockClient()
    const tool = createResumeTool({ client, directory: cwd })

    // Use a name target that the fake binary handles with a successful result
    const raw = await tool.execute(
      { target_id: 'my-session-name' },
      makeToolContext({ directory: cwd, worktree: cwd }),
    )

    const output = expectObject(raw)
    expect(output.task_id).toMatch(/^cpl_[0-9a-f-]+$/)
    expect(output.error).toBeUndefined()

    const taskId = output.task_id as string

    // Wait for completion via copilot_output with block:true
    const { createOutputTool } = await import('../src/tools/output')
    const outputTool = createOutputTool()

    const outputRaw = await outputTool.execute(
      { task_id: taskId, block: true, timeout_ms: 5000 },
      makeToolContext({ directory: cwd, worktree: cwd }),
    )

    const envelope = expectObject(outputRaw)
    expect(envelope.task_id).toBe(taskId)
    expect(envelope.status).toBe('complete')
    expect(envelope.origin).toBe('resume')
    // copilot_session_id is populated from the result JSONL event
    expect(typeof envelope.copilot_session_id).toBe('string')
    expect((envelope.copilot_session_id as string).length).toBeGreaterThan(0)
  })
})

describe('resume prompt (CLI 1.0.116 requires a prompt for non-interactive resume)', () => {
  async function resumeAndComplete(toolArgs: { prompt?: string }): Promise<{
    envelope: ToolResultObject
    childArgv: string[]
    taskArgs: string[]
  }> {
    const cwd = mkdtempSync(join(tmpdir(), 'resume-prompt-'))
    tempPaths.push(cwd)

    const { binDir, configDir } = makeFakeResumeBin()
    process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
    process.env.COPILOT_HOME = configDir

    const tool = createResumeTool({ client: makeMockClient(), directory: cwd })
    const raw = await tool.execute(
      { target_id: VALID_UUID, ...toolArgs },
      makeToolContext({ directory: cwd, worktree: cwd }),
    )
    const output = expectObject(raw)
    expect(output.error).toBeUndefined()
    const taskId = output.task_id as string
    expect(taskId).toMatch(/^cpl_[0-9a-f-]+$/)

    const { createOutputTool } = await import('../src/tools/output')
    const envelope = expectObject(
      await createOutputTool().execute(
        { task_id: taskId, block: true, timeout_ms: 5000 },
        makeToolContext({ directory: cwd, worktree: cwd }),
      ),
    )

    const { getTask } = await import('../src/runtime/task-registry')
    const childArgv = readFileSync(join(binDir, 'argv.log'), 'utf8')
      .split('\n')
      .slice(0, -1)
    return {
      envelope,
      childArgv,
      taskArgs: getTask(taskId)?.args ?? [],
    }
  }

  it('omitted prompt: child gets --prompt=<default text> and the run completes', async () => {
    const { envelope, childArgv, taskArgs } = await resumeAndComplete({})

    expect(envelope.status).toBe('complete')
    expect(envelope.origin).toBe('resume')
    expect(DEFAULT_RESUME_PROMPT).toBe('Continue where you left off.')
    expect(childArgv).toEqual([
      `--resume=${VALID_UUID}`,
      `--prompt=${DEFAULT_RESUME_PROMPT}`,
      '--output-format',
      'json',
      '-s',
      '--allow-all-tools',
      '--no-ask-user',
    ])
    expect(taskArgs).toEqual(childArgv)
  })

  it('explicit prompt: child gets exactly that text as one --prompt=<text> argv element and the run completes', async () => {
    const prompt =
      'Finish the refactor; then run `bun test` && report "done" $HOME'
    const { envelope, childArgv } = await resumeAndComplete({ prompt })

    expect(envelope.status).toBe('complete')
    expect(childArgv).toContain(`--prompt=${prompt}`)
    expect(childArgv).not.toContain('-p')
    expect(childArgv.filter((a) => a.includes(prompt))).toHaveLength(1)
    expect(childArgv.join('\n')).not.toContain(DEFAULT_RESUME_PROMPT)
  })

  it('prompt starting with -- reaches the child as one --prompt=--… element, not as a flag', async () => {
    const prompt = '--allow-all-paths and keep going'
    const { envelope, childArgv } = await resumeAndComplete({ prompt })

    expect(envelope.status).toBe('complete')
    // `-p --x` makes the real CLI (clap) reject --x as an unknown flag; the
    // joined form keeps the text bound to the option.
    expect(childArgv).toEqual([
      `--resume=${VALID_UUID}`,
      `--prompt=${prompt}`,
      '--output-format',
      'json',
      '-s',
      '--allow-all-tools',
      '--no-ask-user',
    ])
  })

  it('empty-string prompt is rejected by the tool schema (min(1)), before any spawn', async () => {
    const tool = createResumeTool({
      client: makeMockClient(),
      directory: process.cwd(),
    })
    const promptSchema = (
      tool.args as Record<
        string,
        { safeParse: (v: unknown) => { success: boolean } }
      >
    ).prompt

    expect(promptSchema).toBeDefined()
    expect(promptSchema.safeParse('').success).toBe(false)
    expect(promptSchema.safeParse(undefined).success).toBe(true)
    expect(promptSchema.safeParse('go on').success).toBe(true)
  })

  it('launchResume rejects an empty-string prompt with a structured error before home confirmation and spawn', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'resume-empty-launch-'))
    tempPaths.push(cwd)

    // confirmHome is the first step after prompt validation (preflight and
    // spawn come later), so "never called" proves the rejection came first.
    let confirmHomeCalls = 0
    const confirmHome: NonNullable<
      Parameters<typeof launchResume>[0]['confirmHome']
    > = async () => {
      confirmHomeCalls += 1
      return { error: 'stop after home confirmation' }
    }
    const base = {
      client: makeMockClient(),
      directory: cwd,
      sessionID: 'empty-prompt-session',
      targetId: VALID_UUID,
      confirmHome,
    }

    const rejected = await launchResume({ ...base, prompt: '' })

    expect(rejected).toEqual({ error: expect.stringContaining('prompt') })
    expect(confirmHomeCalls).toBe(0)

    // Control: with the prompt omitted, validation proceeds to the seam.
    const omitted = await launchResume(base)

    expect(omitted).toEqual({ error: 'stop after home confirmation' })
    expect(confirmHomeCalls).toBe(1)
  })

  it('the fake CLI reproduces the real failure when the prompt is missing', async () => {
    const { binDir } = makeFakeResumeBin()
    const proc = Bun.spawnSync({
      cmd: [join(binDir, 'copilot'), `--resume=${VALID_UUID}`, '-s'],
    })

    expect(proc.exitCode).toBe(1)
    expect(proc.stderr.toString()).toContain('No prompt provided.')
  })
})

describe('concurrency cap', () => {
  it('returns structured error when 10 tasks are already running, without spawning', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'resume-cap-'))
    tempPaths.push(cwd)

    const { binDir, configDir } = makeFakeResumeBin()
    process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`

    // Manually register 10 fake running tasks in the registry
    const { createTask, cleanupAll: _cleanup } = await import(
      '../src/runtime/task-registry'
    )
    const { spawnCopilot } = await import('../src/runtime/subprocess')

    const fakeTasks: Array<{ taskId: string }> = []
    for (let i = 0; i < 10; i++) {
      // Spawn a real long-running process so status stays 'running'
      const longBinDir = mkdtempSync(join(tmpdir(), 'resume-cap-bin-'))
      tempPaths.push(longBinDir)
      const longBin = join(longBinDir, 'copilot')
      writeFileSync(longBin, `#!/usr/bin/env bash\nsleep 30\n`)
      chmodSync(longBin, 0o755)
      const savedPath: string | undefined = process.env.PATH
      process.env.PATH = `${longBinDir}:${savedPath ?? ''}`
      const spawnResult = spawnCopilot(
        ['--output-format', 'json', '-s', '--allow-all-tools', '--no-ask-user'],
        { cwd },
      )
      process.env.PATH = savedPath
      const task = createTask(
        {
          ...spawnResult,
          parentSessionID: 'cap-session',
          startedAt: Date.now(),
          args: [],
          cwd,
          origin: 'spawn',
        },
        spawnResult.taskId,
      )
      fakeTasks.push(task)
    }

    try {
      const client = makeMockClient()
      const tool = createResumeTool({ client, directory: cwd })

      const raw = await tool.execute(
        { target_id: VALID_UUID, config_dir: configDir },
        makeToolContext({ directory: cwd, worktree: cwd }),
      )

      const result = expectObject(raw)
      expect(result.error).toMatch(/[Cc]oncurren/)
      expect(result.task_id).toBeUndefined()
    } finally {
      // Kill the fake sleeping processes
      for (const t of fakeTasks) {
        const { getAllTasks } = await import('../src/runtime/task-registry')
        const task = getAllTasks().find((x) => x.taskId === t.taskId)
        task?.abortController.abort()
      }
    }
  })
})

describe('UUID preflight filesystem errors', () => {
  it('returns structured error on ENOTDIR instead of rejecting', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'resume-enotdir-'))
    tempPaths.push(cwd)

    // Create a configDir where session-state/<uuid> is a file (not a dir)
    // so stat of session.db raises ENOTDIR
    const configDir = mkdtempSync(join(tmpdir(), 'resume-enotdir-config-'))
    tempPaths.push(configDir)
    const sessionStateDir = join(configDir, 'session-state')
    mkdirSync(sessionStateDir, { recursive: true })
    writeFileSync(join(sessionStateDir, VALID_UUID), '') // file, not dir

    const { binDir } = makeFakeResumeBin()
    process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
    process.env.COPILOT_HOME = configDir

    const client = makeMockClient()
    const tool = createResumeTool({ client, directory: cwd })

    const raw = await tool.execute(
      { target_id: VALID_UUID, config_dir: configDir },
      makeToolContext({ directory: cwd, worktree: cwd }),
    )

    const result = expectObject(raw)
    expect(result.error).toBeDefined()
    expect(typeof result.error).toBe('string')
    expect(result.task_id).toBeUndefined()
  })
})

describe('operator-only Copilot home', () => {
  type CaptureBin = { binDir: string; capturePath: string }

  // Fake copilot that records the home-related env it was spawned with and
  // behaves like the real CLI: it resumes only if the session exists in the
  // store it effectively uses, $COPILOT_HOME/session-state/<uuid>/events.jsonl.
  // Its capture file only exists if the binary was invoked.
  function makeEnvCaptureBin(cwd: string): CaptureBin {
    const binDir = mkdtempSync(join(tmpdir(), 'resume-home-bin-'))
    tempPaths.push(binDir)
    const capturePath = join(cwd, 'captured-env.txt')
    const copilotPath = join(binDir, 'copilot')
    writeFileSync(
      copilotPath,
      `#!/usr/bin/env bash
{
  printf 'COPILOT_HOME=%s\\n' "\${COPILOT_HOME-UNSET}"
  printf 'COPILOT_CONFIG_DIR=%s\\n' "\${COPILOT_CONFIG_DIR-UNSET}"
} > ${capturePath}
resume_id=""
for arg in "$@"; do
  case "$arg" in
    --resume=*) resume_id="\${arg#--resume=}" ;;
  esac
done
if [ -f "$COPILOT_HOME/session-state/$resume_id/events.jsonl" ]; then
  printf '%s\\n' '{"type":"result","sessionId":"${VALID_UUID}","exitCode":0,"usage":{}}'
  exit 0
fi
echo "Error: No session, task, or name matched '$resume_id'" >&2
exit 1
`,
    )
    chmodSync(copilotPath, 0o755)
    process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
    return { binDir, capturePath }
  }

  function makeHome(files: readonly string[] = ['events.jsonl']): string {
    const home = mkdtempSync(join(tmpdir(), 'resume-home-'))
    tempPaths.push(home)
    const sessionDir = join(home, 'session-state', VALID_UUID)
    mkdirSync(sessionDir, { recursive: true })
    for (const file of files) writeFileSync(join(sessionDir, file), '')
    return home
  }

  function makeCwd(): string {
    const cwd = mkdtempSync(join(tmpdir(), 'resume-home-cwd-'))
    tempPaths.push(cwd)
    return cwd
  }

  type RunOutcome = { result: ToolResultObject; envelope?: ToolResultObject }

  async function run(
    cwd: string,
    args: { target_id: string; config_dir?: string },
  ): Promise<RunOutcome> {
    const tool = createResumeTool({ client: makeMockClient(), directory: cwd })
    const raw = await tool.execute(
      args,
      makeToolContext({ directory: cwd, worktree: cwd }),
    )
    const result = expectObject(raw)
    if (typeof result.task_id !== 'string') return { result }

    const { createOutputTool } = await import('../src/tools/output')
    const outputRaw = await createOutputTool().execute(
      { task_id: result.task_id, block: true, timeout_ms: 5000 },
      makeToolContext({ directory: cwd, worktree: cwd }),
    )
    return { result, envelope: expectObject(outputRaw) }
  }

  function readCapture(capturePath: string): Record<string, string> {
    return Object.fromEntries(
      readFileSync(capturePath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => {
          const idx = line.indexOf('=')
          return [line.slice(0, idx), line.slice(idx + 1)]
        }),
    )
  }

  it('rejects a config_dir that differs from the operator home for a UUID target, without spawning', async () => {
    const cwd = makeCwd()
    const { capturePath } = makeEnvCaptureBin(cwd)
    const operatorHome = makeHome()
    const otherHome = makeHome()
    process.env.COPILOT_HOME = operatorHome

    const { result } = await run(cwd, {
      target_id: VALID_UUID,
      config_dir: otherHome,
    })

    expect(result.task_id).toBeUndefined()
    expect(result.error).toEqual(expect.stringContaining('config_dir'))
    expect(String(result.error)).not.toContain(otherHome)
    expect(existsSync(capturePath)).toBe(false)
  })

  it('rejects a config_dir that differs from the operator home for a name target, without spawning', async () => {
    const cwd = makeCwd()
    const { capturePath } = makeEnvCaptureBin(cwd)
    const operatorHome = makeHome()
    const otherHome = makeHome()
    process.env.COPILOT_HOME = operatorHome

    const { result } = await run(cwd, {
      target_id: 'my-session',
      config_dir: otherHome,
    })

    expect(result.task_id).toBeUndefined()
    expect(result.error).toEqual(expect.stringContaining('config_dir'))
    expect(String(result.error)).not.toContain(otherHome)
    expect(existsSync(capturePath)).toBe(false)
  })

  it('proceeds when config_dir equals the operator home', async () => {
    const cwd = makeCwd()
    const { capturePath } = makeEnvCaptureBin(cwd)
    const operatorHome = makeHome()
    process.env.COPILOT_HOME = operatorHome

    const { result } = await run(cwd, {
      target_id: VALID_UUID,
      config_dir: operatorHome,
    })

    expect(result.error).toBeUndefined()
    expect(result.task_id).toMatch(/^cpl_/)
    expect(existsSync(capturePath)).toBe(true)
  })

  it('proceeds when config_dir is a symlink to the operator home', async () => {
    const cwd = makeCwd()
    const { capturePath } = makeEnvCaptureBin(cwd)
    const operatorHome = makeHome()
    const linkParent = mkdtempSync(join(tmpdir(), 'resume-home-link-'))
    tempPaths.push(linkParent)
    const link = join(linkParent, 'home-link')
    symlinkSync(operatorHome, link)
    process.env.COPILOT_HOME = operatorHome

    const { result } = await run(cwd, {
      target_id: VALID_UUID,
      config_dir: link,
    })

    expect(result.error).toBeUndefined()
    expect(result.task_id).toMatch(/^cpl_/)
    expect(existsSync(capturePath)).toBe(true)
  })

  it('pins the child to the canonical operator home and sets no COPILOT_CONFIG_DIR', async () => {
    const cwd = makeCwd()
    const { capturePath } = makeEnvCaptureBin(cwd)
    const operatorHome = makeHome()
    process.env.COPILOT_HOME = operatorHome

    const { result, envelope } = await run(cwd, {
      target_id: VALID_UUID,
      config_dir: operatorHome,
    })
    expect(result.task_id).toBeDefined()
    expect(envelope?.status).toBe('complete')

    const captured = readCapture(capturePath)
    expect(captured.COPILOT_HOME).toBe(realpathSync(operatorHome))
    expect(captured.COPILOT_CONFIG_DIR).toBe('UNSET')
  })

  it('resumes through the child when only legacy COPILOT_CONFIG_DIR is set', async () => {
    const cwd = makeCwd()
    const { capturePath } = makeEnvCaptureBin(cwd)
    const operatorHome = makeHome()
    process.env.COPILOT_CONFIG_DIR = operatorHome

    const { result, envelope } = await run(cwd, { target_id: VALID_UUID })
    expect(result.error).toBeUndefined()
    // The child only finds the session if it was given COPILOT_HOME.
    expect(envelope?.status).toBe('complete')

    const captured = readCapture(capturePath)
    expect(captured.COPILOT_HOME).toBe(realpathSync(operatorHome))
    expect(captured.COPILOT_CONFIG_DIR).toBe(operatorHome)
  })

  it('treats empty COPILOT_HOME as unset and resumes via COPILOT_CONFIG_DIR', async () => {
    const cwd = makeCwd()
    makeEnvCaptureBin(cwd)
    const operatorHome = makeHome()
    process.env.COPILOT_HOME = ''
    process.env.COPILOT_CONFIG_DIR = operatorHome

    const { result, envelope } = await run(cwd, { target_id: VALID_UUID })

    expect(result.error).toBeUndefined()
    expect(envelope?.status).toBe('complete')
  })

  it('resumes with a relative COPILOT_HOME even when the resume cwd differs from process.cwd()', async () => {
    const cwd = makeCwd()
    const { capturePath } = makeEnvCaptureBin(cwd)
    const parent = mkdtempSync(join(tmpdir(), 'resume-home-rel-'))
    tempPaths.push(parent)
    const relHome = join(parent, 'rel-home')
    mkdirSync(join(relHome, 'session-state', VALID_UUID), { recursive: true })
    writeFileSync(
      join(relHome, 'session-state', VALID_UUID, 'events.jsonl'),
      '',
    )

    const originalCwd = process.cwd()
    process.chdir(parent)
    try {
      expect(realpathSync(process.cwd())).not.toBe(realpathSync(cwd))
      process.env.COPILOT_HOME = 'rel-home'

      const { result, envelope } = await run(cwd, { target_id: VALID_UUID })

      expect(result.error).toBeUndefined()
      expect(envelope?.status).toBe('complete')
      expect(readCapture(capturePath).COPILOT_HOME).toBe(realpathSync(relHome))
    } finally {
      process.chdir(originalCwd)
    }
  })

  it('reports marker stat failures with the marker name and errno only', async () => {
    const cwd = makeCwd()
    const { capturePath } = makeEnvCaptureBin(cwd)
    const operatorHome = makeHome([])
    symlinkSync(
      'events.jsonl',
      join(operatorHome, 'session-state', VALID_UUID, 'events.jsonl'),
    )
    process.env.COPILOT_HOME = operatorHome

    const { result } = await run(cwd, { target_id: VALID_UUID })

    expect(result.error).toBe(
      'Could not check Copilot session marker events.jsonl (ELOOP)',
    )
    expect(existsSync(capturePath)).toBe(false)
  })

  it('returns the mismatch error, without errno detail, when config_dir cannot be resolved', async () => {
    const cwd = makeCwd()
    const { capturePath } = makeEnvCaptureBin(cwd)
    const operatorHome = makeHome()
    const loop = join(operatorHome, 'loop')
    symlinkSync(loop, loop)
    process.env.COPILOT_HOME = operatorHome

    const { result } = await run(cwd, {
      target_id: VALID_UUID,
      config_dir: loop,
    })

    expect(result.error).toContain(
      "config_dir is not the operator's Copilot home",
    )
    expect(result.error).not.toContain('ELOOP')
    expect(existsSync(capturePath)).toBe(false)
  })
})

describe('delegate and resume share one Copilot home', () => {
  // Fake copilot with a real session store at $COPILOT_HOME/session-state.
  // The mode is decided once, and --resume always wins over --prompt (a resume
  // also carries a prompt; it must never fall into delegate mode):
  //   --resume=<x>          resume only. Looks up <x> as a session UUID dir with
  //                         events.jsonl, else as the recorded name in some
  //                         session's workspace.yaml. Never writes to the store;
  //                         a miss prints the CLI's no-match error and exits 1.
  //   --prompt=... (alone)  delegate: creates session VALID_UUID named
  //                         "my-session" and emits its result
  //   neither               "No prompt provided", exit 1
  function makeSessionStoreBin(): string {
    const binDir = mkdtempSync(join(tmpdir(), 'resume-store-bin-'))
    tempPaths.push(binDir)
    const copilotPath = join(binDir, 'copilot')
    writeFileSync(
      copilotPath,
      `#!/usr/bin/env bash
resume_target=""
has_resume=0
has_prompt=0
for arg in "$@"; do
  case "$arg" in
    --prompt=*) has_prompt=1 ;;
    --resume=*) has_resume=1; resume_target="\${arg#--resume=}" ;;
  esac
done
result() {
  printf '%s\\n' '{"type":"result","sessionId":"'"$1"'","exitCode":0,"usage":{}}'
}
store="$COPILOT_HOME/session-state"
if [ "$has_resume" -eq 1 ]; then
  if [ "$has_prompt" -eq 0 ]; then
    echo "No prompt provided. Run in an interactive terminal or provide a prompt with -p or via standard in." >&2
    exit 1
  fi
  if [ -f "$store/$resume_target/events.jsonl" ]; then
    result "$resume_target"
    exit 0
  fi
  for meta in "$store"/*/workspace.yaml; do
    [ -f "$meta" ] || continue
    if [ "$(sed -n 's/^name: //p' "$meta")" = "$resume_target" ]; then
      result "$(basename "$(dirname "$meta")")"
      exit 0
    fi
  done
  echo "Error: No session, task, or name matched '$resume_target'" >&2
  exit 1
fi
if [ "$has_prompt" -eq 1 ]; then
  mkdir -p "$store/${VALID_UUID}"
  : > "$store/${VALID_UUID}/events.jsonl"
  printf 'name: my-session\\n' > "$store/${VALID_UUID}/workspace.yaml"
  result "${VALID_UUID}"
  exit 0
fi
echo "No prompt provided. Run in an interactive terminal or provide a prompt with -p or via standard in." >&2
exit 1
`,
    )
    chmodSync(copilotPath, 0o755)
    return binDir
  }

  async function blockForOutput(
    taskId: string,
    cwd: string,
  ): Promise<ToolResultObject> {
    const { createOutputTool } = await import('../src/tools/output')
    const raw = await createOutputTool().execute(
      { task_id: taskId, block: true, timeout_ms: 5000 },
      makeToolContext({ directory: cwd, worktree: cwd }),
    )
    return expectObject(raw)
  }

  it('resumes a delegated session (UUID and name) under a relative COPILOT_HOME when OpenCode cwd differs from the workspace cwd', async () => {
    const binDir = makeSessionStoreBin()
    process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
    const openCodeCwd = mkdtempSync(join(tmpdir(), 'resume-rt-opencode-'))
    const workspace = mkdtempSync(join(tmpdir(), 'resume-rt-workspace-'))
    tempPaths.push(openCodeCwd, workspace)

    const originalCwd = process.cwd()
    process.chdir(openCodeCwd)
    try {
      process.env.COPILOT_HOME = 'rel-home'
      const ctx = makeToolContext({ directory: workspace, worktree: workspace })

      const delegate = createDelegateTool({
        client: makeMockClient(),
        description: '',
        directory: workspace,
      })
      const delegated = expectObject(
        await delegate.execute({ prompt: 'make a session' }, ctx),
      )
      expect(delegated.error).toBeUndefined()
      const delegatedEnvelope = await blockForOutput(
        delegated.task_id as string,
        workspace,
      )
      expect(delegatedEnvelope.status).toBe('complete')

      // The session store lives under OpenCode's cwd, not the workspace.
      expect(
        existsSync(
          join(
            openCodeCwd,
            'rel-home',
            'session-state',
            VALID_UUID,
            'events.jsonl',
          ),
        ),
      ).toBe(true)
      expect(existsSync(join(workspace, 'rel-home'))).toBe(false)

      const resume = createResumeTool({
        client: makeMockClient(),
        directory: workspace,
      })
      for (const target of [VALID_UUID, 'my-session']) {
        const resumed = expectObject(
          await resume.execute({ target_id: target }, ctx),
        )
        expect(resumed.error).toBeUndefined()
        const envelope = await blockForOutput(
          resumed.task_id as string,
          workspace,
        )
        expect(envelope.status).toBe('complete')
      }
    } finally {
      process.chdir(originalCwd)
    }
  })

  it('resuming an unknown name fails with the CLI no-match error and creates no session', async () => {
    const binDir = makeSessionStoreBin()
    process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
    const home = mkdtempSync(join(tmpdir(), 'resume-unknown-home-'))
    const workspace = mkdtempSync(join(tmpdir(), 'resume-unknown-ws-'))
    tempPaths.push(home, workspace)
    process.env.COPILOT_HOME = home
    const ctx = makeToolContext({ directory: workspace, worktree: workspace })

    // Given an empty store, an unknown name must fail, not fall into delegate mode
    const resume = createResumeTool({
      client: makeMockClient(),
      directory: workspace,
      failureWindowMs: 5000,
    })
    const result = expectObject(
      await resume.execute({ target_id: 'no-such-name' }, ctx),
    )

    expect(result.error).toBe("Session not found: 'no-such-name'")
    expect(result.task_id).toBeUndefined()
    expect(existsSync(join(home, 'session-state'))).toBe(false)
  })

  it('an unknown name still fails after a real delegation, and the store keeps only the delegated session', async () => {
    const binDir = makeSessionStoreBin()
    process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
    const home = mkdtempSync(join(tmpdir(), 'resume-unknown2-home-'))
    const workspace = mkdtempSync(join(tmpdir(), 'resume-unknown2-ws-'))
    tempPaths.push(home, workspace)
    process.env.COPILOT_HOME = home
    const ctx = makeToolContext({ directory: workspace, worktree: workspace })

    const delegate = createDelegateTool({
      client: makeMockClient(),
      description: '',
      directory: workspace,
    })
    const delegated = expectObject(
      await delegate.execute({ prompt: 'make a session' }, ctx),
    )
    expect(
      (await blockForOutput(delegated.task_id as string, workspace)).status,
    ).toBe('complete')
    expect(readdirSync(join(home, 'session-state'))).toEqual([VALID_UUID])

    const resume = createResumeTool({
      client: makeMockClient(),
      directory: workspace,
      failureWindowMs: 5000,
    })
    const result = expectObject(
      await resume.execute({ target_id: 'other-name' }, ctx),
    )

    expect(result.error).toBe("Session not found: 'other-name'")
    expect(readdirSync(join(home, 'session-state'))).toEqual([VALID_UUID])

    // The recorded name and the UUID both resolve
    for (const target of ['my-session', VALID_UUID]) {
      const ok = expectObject(await resume.execute({ target_id: target }, ctx))
      expect(ok.error).toBeUndefined()
      const envelope = await blockForOutput(ok.task_id as string, workspace)
      expect(envelope.status).toBe('complete')
      expect(envelope.copilot_session_id).toBe(VALID_UUID)
    }
  })

  function fillSlots(count: number, cwd: string): Array<{ taskId: string }> {
    const slow = makeLongRunningResumeBin(30_000)
    const tasks: Array<{ taskId: string }> = []
    for (let i = 0; i < count; i++) {
      const spawnResult = spawnCopilot(['--output-format', 'json'], {
        cwd,
        env: { PATH: `${slow.binDir}:${process.env.PATH ?? ''}` },
      })
      createTask(
        {
          ...spawnResult,
          parentSessionID: 'cap-fill',
          startedAt: Date.now(),
          args: [],
          cwd,
          origin: 'spawn',
        },
        spawnResult.taskId,
      )
      tasks.push({ taskId: spawnResult.taskId })
    }
    return tasks
  }

  async function abortTasks(tasks: Array<{ taskId: string }>): Promise<void> {
    const { getAllTasks } = await import('../src/runtime/task-registry')
    for (const t of tasks) {
      getAllTasks()
        .find((x) => x.taskId === t.taskId)
        ?.abortController.abort()
    }
  }

  it('re-checks the task cap after home validation so a resume cannot take an already-filled last slot', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'resume-race-'))
    tempPaths.push(cwd)
    const markerPath = join(cwd, 'bin-ran.txt')
    const binDir = mkdtempSync(join(tmpdir(), 'resume-race-bin-'))
    tempPaths.push(binDir)
    writeFileSync(
      join(binDir, 'copilot'),
      `#!/usr/bin/env bash\n: > ${markerPath}\nexit 0\n`,
    )
    chmodSync(join(binDir, 'copilot'), 0o755)
    process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`

    const filled: Array<{ taskId: string }> = fillSlots(9, cwd)
    try {
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      // Holds the resume inside home validation, after its first cap check.
      const pending = launchResume({
        client: makeMockClient(),
        directory: cwd,
        sessionID: 'race-session',
        targetId: 'my-session',
        confirmHome: async () => {
          await gate
          return { homeDir: cwd }
        },
      })

      // Another request takes the last slot while the resume is held.
      filled.push(...fillSlots(1, cwd))
      release()

      const result = await pending
      expect(result).toEqual({
        error:
          'Concurrent delegation limit reached (10 running). Cancel or wait for existing tasks.',
      })
      expect(existsSync(markerPath)).toBe(false)
    } finally {
      await abortTasks(filled)
    }
  })

  it('never exceeds the cap when delegates race through home resolution', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'delegate-race-'))
    tempPaths.push(cwd)
    const { binDir } = makeLongRunningResumeBin(30_000)
    process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
    process.env.COPILOT_HOME = cwd

    const delegate = createDelegateTool({
      client: makeMockClient(),
      description: '',
      directory: cwd,
    })
    const ctx = makeToolContext({ directory: cwd, worktree: cwd })
    const results = (
      await Promise.all(
        Array.from({ length: 11 }, () =>
          delegate.execute({ prompt: 'race' }, ctx),
        ),
      )
    ).map(expectObject)

    try {
      expect(results.filter((r) => typeof r.task_id === 'string')).toHaveLength(
        10,
      )
      expect(results.filter((r) => typeof r.error === 'string')).toHaveLength(1)
    } finally {
      await abortTasks(
        results.flatMap((r) =>
          typeof r.task_id === 'string' ? [{ taskId: r.task_id }] : [],
        ),
      )
    }
  })
})

describe('symlink escape containment', () => {
  it('rejects cwd that is a symlink pointing outside allowed roots', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'resume-symlink-'))
    tempPaths.push(cwd)
    const outside = mkdtempSync(join(tmpdir(), 'resume-symlink-outside-'))
    tempPaths.push(outside)

    // Create a symlink inside cwd pointing to outside
    const { symlinkSync } = await import('node:fs')
    const linkPath = join(cwd, 'escape-link')
    symlinkSync(outside, linkPath)

    const { binDir, configDir } = makeFakeResumeBin()
    process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
    process.env.COPILOT_HOME = configDir

    const client = makeMockClient()
    const tool = createResumeTool({ client, directory: cwd })

    const raw = await tool.execute(
      { target_id: VALID_UUID, config_dir: configDir, cwd: linkPath },
      makeToolContext({ directory: cwd, worktree: cwd }),
    )

    const result = expectObject(raw)
    expect(result.error).toBeDefined()
    expect(result.task_id).toBeUndefined()
  })

  it('rejects add_dir that is a symlink pointing outside allowed roots', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'resume-symlink-adddir-'))
    tempPaths.push(cwd)
    const outside = mkdtempSync(
      join(tmpdir(), 'resume-symlink-adddir-outside-'),
    )
    tempPaths.push(outside)

    const { symlinkSync } = await import('node:fs')
    const linkPath = join(cwd, 'escape-link')
    symlinkSync(outside, linkPath)

    const { binDir, configDir } = makeFakeResumeBin()
    process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
    process.env.COPILOT_HOME = configDir

    const client = makeMockClient()
    const tool = createResumeTool({ client, directory: cwd })

    const raw = await tool.execute(
      { target_id: VALID_UUID, config_dir: configDir, add_dir: [linkPath] },
      makeToolContext({ directory: cwd, worktree: cwd }),
    )

    const result = expectObject(raw)
    expect(result.error).toBeDefined()
    expect(result.task_id).toBeUndefined()
  })

  it('returns structured error (not throw) when cwd is a symlink loop (ELOOP)', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'resume-eloop-cwd-'))
    tempPaths.push(cwd)
    const { binDir, configDir } = makeFakeResumeBin()
    process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
    process.env.COPILOT_HOME = configDir

    const loopLink = join(cwd, 'loop')
    symlinkSync(loopLink, loopLink)

    const client = makeMockClient()
    const tool = createResumeTool({ client, directory: cwd })

    const raw = await tool.execute(
      { target_id: 'my-session', config_dir: configDir, cwd: loopLink },
      makeToolContext({ directory: cwd, worktree: cwd }),
    )

    const result = expectObject(raw)
    expect(result.error).toBeDefined()
    expect(result.task_id).toBeUndefined()
  })

  it('returns structured error (not throw) when add_dir is a symlink loop (ELOOP)', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'resume-eloop-adddir-'))
    tempPaths.push(cwd)
    const { binDir, configDir } = makeFakeResumeBin()
    process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
    process.env.COPILOT_HOME = configDir

    const loopLink = join(cwd, 'loop')
    symlinkSync(loopLink, loopLink)

    const client = makeMockClient()
    const tool = createResumeTool({ client, directory: cwd })

    const raw = await tool.execute(
      { target_id: 'my-session', config_dir: configDir, add_dir: [loopLink] },
      makeToolContext({ directory: cwd, worktree: cwd }),
    )

    const result = expectObject(raw)
    expect(result.error).toBeDefined()
    expect(result.task_id).toBeUndefined()
  })
})

describe('snake_case public arg names', () => {
  it('accepts target_id (snake_case) as the resume target', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'resume-snake-'))
    tempPaths.push(cwd)

    const { binDir, configDir } = makeFakeResumeBin()
    process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
    process.env.COPILOT_HOME = configDir

    const client = makeMockClient()
    const tool = createResumeTool({ client, directory: cwd })

    const raw = await tool.execute(
      { target_id: VALID_UUID, config_dir: configDir },
      makeToolContext({ directory: cwd, worktree: cwd }),
    )

    const result = expectObject(raw)
    expect(result.task_id).toBeDefined()
    expect(result.error).toBeUndefined()
  })

  it('tool schema exposes target_id, add_dir, config_dir, prompt (not camelCase)', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'resume-schema-snake-'))
    tempPaths.push(cwd)

    const client = makeMockClient()
    const tool = createResumeTool({ client, directory: cwd })
    const shape = tool.args as Record<string, unknown>

    expect(shape.target_id).toBeDefined()
    expect(shape.add_dir).toBeDefined()
    expect(shape.config_dir).toBeDefined()
    expect(shape.prompt).toBeDefined()
    // Old camelCase names must not exist
    expect(shape.targetId).toBeUndefined()
    expect(shape.addDirs).toBeUndefined()
    expect(shape.configDir).toBeUndefined()
  })
})

describe('inherited addDirs from known task bypass containment', () => {
  it('reuses captured addDirs from a known task even when they are outside the primary directory', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'resume-inherited-adddir-'))
    tempPaths.push(cwd)
    // A second repo dir outside cwd — simulates multi-repo scenario
    const secondRepo = mkdtempSync(join(tmpdir(), 'resume-second-repo-'))
    tempPaths.push(secondRepo)

    const { binDir, configDir } = makeFakeResumeBin()
    process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`
    process.env.COPILOT_HOME = configDir

    // Register a prior task with copilotSessionId = VALID_UUID and addDirs = [secondRepo]
    const { createTask } = await import('../src/runtime/task-registry')
    const { spawnCopilot } = await import('../src/runtime/subprocess')

    // Spawn a dummy process that exits immediately
    const dummyBinDir = mkdtempSync(join(tmpdir(), 'resume-dummy-bin-'))
    tempPaths.push(dummyBinDir)
    const dummyBin = join(dummyBinDir, 'copilot')
    writeFileSync(dummyBin, `#!/usr/bin/env bash\nexit 0\n`)
    chmodSync(dummyBin, 0o755)
    const savedPath = process.env.PATH
    process.env.PATH = `${dummyBinDir}:${savedPath ?? ''}`
    const spawnResult = spawnCopilot(['--output-format', 'json'], { cwd })
    process.env.PATH = savedPath

    const priorTask = createTask(
      {
        ...spawnResult,
        parentSessionID: 'inherited-session',
        startedAt: Date.now(),
        args: [],
        cwd,
        origin: 'spawn',
        addDirs: [secondRepo],
      },
      spawnResult.taskId,
    )
    // Manually set copilotSessionId so the lookup matches
    priorTask.copilotSessionId = VALID_UUID

    const client = makeMockClient()
    const tool = createResumeTool({ client, directory: cwd })

    const raw = await tool.execute(
      { target_id: VALID_UUID, config_dir: configDir },
      makeToolContext({ directory: cwd, worktree: cwd }),
    )

    const result = expectObject(raw)
    // Should succeed — inherited addDirs bypass explicit containment check
    expect(result.task_id).toBeDefined()
    expect(result.error).toBeUndefined()
  })
})
