/**
 * copilot_resume tool — resumes a prior Copilot session by ID, name, or prefix.
 *
 * Wraps `copilot --resume=<target_id>` with:
 *   - Concurrency cap: same 10-task limit as copilot_delegate
 *   - Input validation (validateTargetId, validateAddDirs, validateCwd)
 *   - UUID preflight: checks the local session dir for events.jsonl (or session.db on older
 *     CLIs) before spawning; fs errors → structured { error }
 *   - Operator-only Copilot home: the home is resolved from the operator's env only
 *     (COPILOT_HOME, legacy COPILOT_CONFIG_DIR, ~/.copilot) to an absolute canonical
 *     path. The preflight looks there and the child receives that same path as
 *     COPILOT_HOME, so both read one store. A caller `config_dir` can only confirm
 *     that home (canonical-path compare); any other value is rejected before spawn,
 *     so a caller cannot point the CLI at a workspace-controlled config (MCP
 *     servers, agents, auth). copilot_delegate resolves and passes the same home, so
 *     delegated sessions are always reachable from resume.
 *   - Always passes `--prompt=<prompt>`: Copilot CLI 1.0.116 refuses a non-interactive
 *     `--resume` without one. The caller's `prompt` is used verbatim inside a single
 *     argv element (no shell, so no quoting; the joined form keeps a prompt starting
 *     with `-` from being parsed as a flag); when omitted, DEFAULT_RESUME_PROMPT is sent.
 *   - Known-task add_dir reuse: if a prior task's copilotSessionId matches target_id,
 *     its captured addDirs are reused when the caller omits add_dir; inherited paths bypass
 *     explicit containment so multi-repo context from the prior task is preserved
 *   - Symlink containment: realpath-based canonicalization in validateAddDirs/validateCwd
 *   - CLI no-match stderr normalization to structured { error } response
 *   - origin: 'resume' on the created TaskState
 *   - Full completion pipeline (attachCompletionPipeline) identical to delegate
 *
 * Public tool args use snake_case (target_id, add_dir, config_dir) consistent with
 * the rest of the plugin's public API surface.
 *
 * The optional `prompt` arg supersedes the earlier "resume takes no new prompt"
 * decision (see the 2026-05-02 continuity plan); the CLI now requires one.
 *
 * `launchResume` is exported for the planned `/tasks/resume` RPC route (Unit 4 of
 * the session-continuity plan). Today only `createResumeTool` calls it, and
 * `tests/resume.test.ts` exercises it through the tool. The export is a stable
 * seam for that route, not a wired caller.
 */

import { tool } from '../lib/tool'
import {
  confirmOperatorHome,
  hasLocalCopilotSession,
  normalizeContinuityError,
} from '../runtime/continuity-checks'
import {
  validateAddDirs,
  validateCwd,
  validateTargetId,
} from '../runtime/continuity-validation'
import type { NotifyClient } from '../runtime/notify'
import {
  attachCompletionPipeline,
  incrementInFlight,
  notifySpawn,
} from '../runtime/notify'
import type { SpawnCopilotResult } from '../runtime/subprocess'
import { spawnCopilot } from '../runtime/subprocess'
import { createTask, deleteTask, getAllTasks } from '../runtime/task-registry'

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const MAX_CONCURRENT = 10

/**
 * Sent as the prompt when the caller supplies no prompt. Copilot CLI 1.0.116 refuses a
 * non-interactive `--resume` without one ("No prompt provided").
 */
export const DEFAULT_RESUME_PROMPT = 'Continue where you left off.'

function atCapacity(): boolean {
  return (
    getAllTasks().filter(
      (task) => task.status === 'running' || task.status === 'cancelling',
    ).length >= MAX_CONCURRENT
  )
}

function capacityError(): { error: string } {
  return {
    error:
      'Concurrent delegation limit reached (10 running). Cancel or wait for existing tasks.',
  }
}

function appendRepeatedFlag(
  args: string[],
  flag: string,
  values?: string[],
): void {
  for (const value of values ?? []) {
    args.push(flag, value)
  }
}

/**
 * Compute allowed roots for path validation.
 * Only the plugin `directory` option is an allowed root.
 */
function computeAllowedRoots(directory: string): string[] {
  return [directory]
}

// ---------------------------------------------------------------------------
// launchResume — exported ahead of the planned /tasks/resume RPC route (not wired yet)
// ---------------------------------------------------------------------------

export type LaunchResumeOptions = {
  client: NotifyClient
  directory: string
  sessionID: string
  targetId: string
  cwd?: string
  addDirs?: string[]
  configDir?: string
  /** Continuation prompt sent as `--prompt=<text>`; defaults to DEFAULT_RESUME_PROMPT. */
  prompt?: string
  pidFilePath?: string
  /**
   * Fast-fail probe window for name/prefix targets. Defaults to
   * `NAME_TARGET_FAILURE_WINDOW_MS`; injectable so tests can decide the race
   * with the subprocess exit instead of a wall-clock timer.
   */
  failureWindowMs?: number
  /** Test seam: replaces home resolution/confirmation (defaults to confirmOperatorHome). */
  confirmHome?: typeof confirmOperatorHome
}

export type LaunchResumeResult = { task_id: string } | { error: string }

type ValidatedResumeInputs = {
  targetType: 'uuid' | 'name'
  /** Absolute canonical operator home; passed to the child as COPILOT_HOME. */
  homeDir: string
  resolvedAddDirs: string[] | undefined
  /** Inherited addDirs from a prior known task. */
  inheritedAddDirs: string[] | undefined
  resolvedCwd: string | undefined
  cliArgs: string[]
}

/**
 * Validate targetId and run UUID preflight if needed.
 * A caller `configDir` must match the operator's Copilot home or the call is
 * rejected before any spawn (all target types). Returns the canonical operator
 * home so the child can be pinned to the store the preflight checked.
 */
async function validateTarget(
  targetId: string,
  configDir?: string,
  confirmHome: typeof confirmOperatorHome = confirmOperatorHome,
): Promise<
  { type: 'uuid' | 'name'; value: string; homeDir: string } | { error: string }
> {
  const targetResult = validateTargetId(targetId)
  if ('error' in targetResult) return targetResult

  const home = await confirmHome(configDir)
  if ('error' in home) return home

  if (targetResult.type === 'uuid') {
    const sessionResult = await hasLocalCopilotSession(
      targetResult.value,
      home.homeDir,
    )
    if (typeof sessionResult === 'object' && 'error' in sessionResult) {
      return { error: sessionResult.error }
    }
    if (!sessionResult) {
      return { error: `No local session found for UUID ${targetResult.value}` }
    }
  }

  return { ...targetResult, homeDir: home.homeDir }
}

/**
 * Validate explicit caller-provided addDirs and cwd against allowed roots.
 * Inherited addDirs (from a prior known task) are NOT passed through here —
 * they bypass containment so the prior task's multi-repo context is preserved.
 */
function validatePaths(
  callerAddDirs: string[] | undefined,
  cwd: string | undefined,
  allowedRoots: string[],
):
  | { resolvedAddDirs: string[] | undefined; resolvedCwd: string | undefined }
  | { error: string } {
  let resolvedAddDirs: string[] | undefined

  if (callerAddDirs && callerAddDirs.length > 0) {
    const addDirsResult = validateAddDirs(callerAddDirs, allowedRoots)
    if (!Array.isArray(addDirsResult)) return { error: addDirsResult.error }
    resolvedAddDirs = addDirsResult
  }

  let resolvedCwd: string | undefined
  if (cwd) {
    const cwdResult = validateCwd(cwd, allowedRoots)
    if (typeof cwdResult !== 'string') return { error: cwdResult.error }
    resolvedCwd = cwdResult
  }

  return { resolvedAddDirs, resolvedCwd }
}

/**
 * Validate all inputs for a resume operation and assemble the argv.
 * Returns either a structured error or the validated inputs ready for spawn.
 */
async function validateResumeInputs(
  opts: LaunchResumeOptions,
): Promise<ValidatedResumeInputs | { error: string }> {
  const { directory, targetId, configDir } = opts

  // The tool schema already enforces min(1); launchResume is also an exported
  // seam (planned RPC route), so it must not spawn `--prompt=` with no text.
  if (opts.prompt !== undefined && opts.prompt.length === 0) {
    return { error: 'prompt must be a non-empty string when provided' }
  }

  const targetResult = await validateTarget(
    targetId,
    configDir,
    opts.confirmHome,
  )
  if ('error' in targetResult) return targetResult

  // Reuse captured addDirs from a prior task when the caller omits them or passes [].
  // Inherited paths may legitimately reference paths outside the current primary
  // directory, so they preserve the prior task's multi-repo context verbatim.
  const callerAddDirs =
    opts.addDirs && opts.addDirs.length > 0 ? opts.addDirs : undefined
  const inheritedAddDirs =
    callerAddDirs === undefined
      ? getAllTasks().find((t) => t.copilotSessionId === targetId)?.addDirs
      : undefined

  const allowedRoots = computeAllowedRoots(directory)
  const pathsResult = validatePaths(callerAddDirs, opts.cwd, allowedRoots)
  if ('error' in pathsResult) return pathsResult

  // Effective addDirs: explicit caller paths (validated) or inherited paths (trusted)
  const effectiveAddDirs = pathsResult.resolvedAddDirs ?? inheritedAddDirs

  const cliArgs = [
    `--resume=${targetResult.value}`,
    // One joined element: `-p <prompt>` makes the CLI (clap) parse a prompt
    // starting with `-` as an unknown flag.
    `--prompt=${opts.prompt ?? DEFAULT_RESUME_PROMPT}`,
    '--output-format',
    'json',
    '-s',
    '--allow-all-tools',
    '--no-ask-user',
  ]
  appendRepeatedFlag(cliArgs, '--add-dir', effectiveAddDirs)

  return {
    targetType: targetResult.type,
    homeDir: targetResult.homeDir,
    resolvedAddDirs: effectiveAddDirs,
    inheritedAddDirs,
    resolvedCwd: pathsResult.resolvedCwd,
    cliArgs,
  }
}

// Empirical fast-fail probe: wait this long for an immediate CLI exit (e.g. "no session matched")
// before treating the spawn as live and falling back to background task output via copilot_output.
const NAME_TARGET_FAILURE_WINDOW_MS = 500

function attachResumePipeline(
  client: NotifyClient,
  sessionID: string,
  task: ReturnType<typeof createTask>,
  spawnResult: SpawnCopilotResult,
): void {
  incrementInFlight(sessionID)
  void notifySpawn(client, task.taskId).catch(() => {})
  attachCompletionPipeline(task, spawnResult, client)
}

export async function launchResume(
  opts: LaunchResumeOptions,
): Promise<LaunchResumeResult> {
  const { client, directory, sessionID, pidFilePath } = opts

  if (atCapacity()) return capacityError()

  const validated = await validateResumeInputs(opts)
  if ('error' in validated) return validated

  // Validation awaits (home resolution, preflight); other launches may have
  // taken the last slot meanwhile. Re-check with no await before spawn and task
  // registration so the cap cannot be exceeded.
  if (atCapacity()) return capacityError()

  const { targetType, homeDir, resolvedAddDirs, resolvedCwd, cliArgs } =
    validated
  const effectiveCwd = resolvedCwd ?? directory

  const startedAt = Date.now()
  let spawnResult: SpawnCopilotResult

  try {
    spawnResult = spawnCopilot(cliArgs, {
      cwd: effectiveCwd,
      pidFilePath,
      env: { COPILOT_HOME: homeDir },
    })
  } catch (error) {
    return {
      error: `Failed to spawn copilot: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  const { taskId: spawnTaskId, ...spawnFields } = spawnResult

  const task = createTask(
    {
      ...spawnFields,
      parentSessionID: sessionID,
      startedAt,
      args: cliArgs,
      cwd: effectiveCwd,
      origin: 'resume',
      addDirs: resolvedAddDirs,
      pidFilePath,
    },
    spawnTaskId,
  )

  if (targetType === 'uuid') {
    attachResumePipeline(client, sessionID, task, spawnResult)
    return { task_id: task.taskId }
  }

  let windowTimer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'timeout'>((resolve) => {
    windowTimer = setTimeout(
      () => resolve('timeout'),
      opts.failureWindowMs ?? NAME_TARGET_FAILURE_WINDOW_MS,
    )
  })

  const raceResult = await Promise.race([
    spawnResult.completionPromise.then(() => 'done' as const),
    timeout,
  ])
  clearTimeout(windowTimer)

  if (raceResult !== 'timeout') {
    const noMatch =
      spawnResult.errorText &&
      normalizeContinuityError(spawnResult.errorText) !== null
    if (noMatch) {
      deleteTask(task.taskId)
      return { error: `Session not found: '${opts.targetId}'` }
    }
  }

  attachResumePipeline(client, sessionID, task, spawnResult)
  return { task_id: task.taskId }
}

// ---------------------------------------------------------------------------
// Tool factory
// ---------------------------------------------------------------------------

type ResumeToolOptions = {
  client: NotifyClient
  directory: string
  pidFilePath?: string
  failureWindowMs?: number
}

const TOOL_DESCRIPTION = [
  'Resume a prior Copilot session by ID, name, or prefix.',
  '',
  'Wraps `copilot --resume=<target_id>` and returns a plugin task handle immediately.',
  'The resumed session runs as a background subprocess; retrieve its output with',
  '`copilot_output(task_id)` and cancel it with `copilot_cancel(task_id)`.',
  '',
  'Target formats:',
  '- UUID (e.g. `123e4567-e89b-12d3-a456-426614174000`) — validated against the',
  '  local Copilot session store before spawning.',
  '- Session name or prefix — passed directly to the CLI.',
  '- Plugin task ID (`cpl_*`) — not supported here; use `copilot_output` instead.',
  '',
  'Concurrency: at most 10 Copilot sessions may be running concurrently. Exceeding',
  'the cap returns `{ error: ... }` and the caller should wait or cancel existing tasks.',
  '',
  'Prompt: Copilot CLI requires a prompt for non-interactive resume, so the tool',
  `always sends one as \`--prompt=<text>\`. Pass \`prompt\` to tell the session what to do next;`,
  `when omitted, it sends "${DEFAULT_RESUME_PROMPT}".`,
  '',
  'Tool restrictions: resume spawns Copilot with `--allow-all-tools`. Per-run tool',
  'restrictions (`allow_tool` / `deny_tool`) from the original delegation are not',
  'reapplied by the plugin, and whether Copilot restores them from the session is',
  'unverified. Do not rely on a prior `deny_tool` still being in force.',
].join('\n')

export function createResumeTool(options: ResumeToolOptions) {
  return tool({
    description: TOOL_DESCRIPTION,
    args: {
      target_id: tool.schema
        .string()
        .min(1)
        .describe(
          'Session identity to resume. Accepts a Copilot session UUID, a session name, or a unique name prefix. UUID targets are validated against the local session store before spawning.',
        ),
      cwd: tool.schema
        .string()
        .optional()
        .describe(
          'Working directory for the resumed session. Must be an absolute path within the active workspace. Defaults to the plugin directory when omitted.',
        ),
      add_dir: tool.schema
        .string()
        .array()
        .optional()
        .describe(
          'Additional repository paths to grant Copilot access to. Each entry becomes a `--add-dir <path>` flag. When omitted and a prior plugin task matches the target, its captured add_dir values are reused automatically.',
        ),
      config_dir: tool.schema
        .string()
        .optional()
        .describe(
          'Confirm the operator-configured Copilot home. It must resolve to the same directory as that home (`COPILOT_HOME`, legacy `COPILOT_CONFIG_DIR`, or `~/.copilot`); any other value is rejected. It cannot change which home the spawned Copilot CLI uses; the child always gets the operator home as an absolute `COPILOT_HOME`. Rarely needed.',
        ),
      prompt: tool.schema
        .string()
        .min(1)
        .optional()
        .describe(
          `Instruction for the resumed session, sent as \`--prompt=<prompt>\`. Copilot CLI requires a prompt for non-interactive resume. When omitted, "${DEFAULT_RESUME_PROMPT}" is sent. Visible in \`ps\` output (upstream limitation) — never include secrets, tokens, or PII.`,
        ),
    },
    async execute(args, ctx) {
      const result = await launchResume({
        client: options.client,
        directory: options.directory,
        pidFilePath: options.pidFilePath,
        sessionID: ctx.sessionID,
        targetId: args.target_id,
        cwd: args.cwd,
        addDirs: args.add_dir,
        configDir: args.config_dir,
        prompt: args.prompt,
        failureWindowMs: options.failureWindowMs,
      })

      return JSON.stringify(result)
    },
  })
}
