import { realpathSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { isErrnoException } from '../lib/errno'

const copilotSessionUuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// "Error:" casing matches Copilot CLI 1.0.40 observed stderr output.
export function normalizeContinuityError(stderr: string): string | null {
  const match = stderr.match(
    /^Error: No session, task, or name matched '(.+)'/m,
  )
  if (!match) return null
  return `No session, task, or name matched '${match[1]}'`
}

// The operator's Copilot home: the directory the spawned CLI will actually use,
// because the child inherits the operator's env unchanged. Copilot CLI reads
// COPILOT_HOME; COPILOT_CONFIG_DIR is a legacy fallback. Empty values count as
// unset. Callers can never change this: the plugin sets no home env on the child.
export function resolveOperatorHome(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return resolve(
    env.COPILOT_HOME || env.COPILOT_CONFIG_DIR || join(homedir(), '.copilot'),
  )
}

// A caller-supplied config_dir may only confirm the operator's home. Both sides
// are canonicalized (realpath, falling back to resolve) so symlinks to the home
// compare equal and workspace-controlled lookalikes do not.
export function confirmOperatorHome(
  explicit: string | undefined,
  env?: Readonly<Record<string, string | undefined>>,
): { homeDir: string } | { error: string } {
  const homeDir = resolveOperatorHome(env)
  if (explicit === undefined) return { homeDir }

  if (canonicalPath(explicit) !== canonicalPath(homeDir)) {
    return {
      error: `config_dir '${explicit}' is not the operator's Copilot home. config_dir can only confirm the operator's Copilot home (COPILOT_HOME or ~/.copilot); it cannot change it.`,
    }
  }
  return { homeDir }
}

function canonicalPath(path: string): string {
  const resolved = resolve(path)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

// Evidence that a session is resumable. CLI 1.0.116 creates session.db lazily
// (only when the agent's sql tool runs), so events.jsonl is the primary marker;
// session.db covers older CLIs. A dir with only workspace.yaml (pre-flight
// failure) is not resumable.
const sessionEvidenceFiles = ['events.jsonl', 'session.db'] as const

export function isCopilotSessionUuid(value: string): boolean {
  return copilotSessionUuidPattern.test(value)
}

export type SessionLookupResult = boolean | { error: string }

export async function hasLocalCopilotSession(
  uuid: string,
  configDir: string,
): Promise<SessionLookupResult> {
  const sessionStateDir = resolve(configDir, 'session-state')
  const sessionDir = resolve(sessionStateDir, uuid)

  if (!isWithin(sessionDir, sessionStateDir)) {
    return false
  }

  // A stat error on one marker must not hide a valid other marker: remember the
  // first error, and surface it only when no marker qualifies.
  let firstError: { error: string } | undefined
  for (const name of sessionEvidenceFiles) {
    const result = await statRegularFile(resolve(sessionDir, name))
    if (result === true) return true
    if (typeof result === 'object') firstError ??= result
  }

  return firstError ?? false
}

// true: regular file; false: missing or not a regular file; { error }: fs failure.
async function statRegularFile(path: string): Promise<SessionLookupResult> {
  try {
    return (await stat(path)).isFile()
  } catch (e) {
    if (isErrnoException(e) && e.code === 'ENOENT') return false
    const code = isErrnoException(e) ? e.code : 'UNKNOWN'
    return {
      error: `Session store stat failed (${code}): ${e instanceof Error ? e.message : String(e)}`,
    }
  }
}

function isWithin(path: string, root: string): boolean {
  const resolvedPath = resolve(path)
  const resolvedRoot = resolve(root)
  return (
    resolvedPath === resolvedRoot ||
    resolvedPath.startsWith(`${resolvedRoot}${sep}`)
  )
}
