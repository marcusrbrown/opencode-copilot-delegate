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

// Copilot CLI reads COPILOT_HOME. COPILOT_CONFIG_DIR is not read by the CLI;
// it is kept only as a legacy fallback for this plugin's own callers.
export function resolveConfigDir(explicit?: string): string {
  return resolve(
    explicit ??
      process.env.COPILOT_HOME ??
      process.env.COPILOT_CONFIG_DIR ??
      join(homedir(), '.copilot'),
  )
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

  for (const name of sessionEvidenceFiles) {
    const result = await statRegularFile(resolve(sessionDir, name))
    if (result !== false) return result
  }

  return false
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
