import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, parse, resolve, sep } from 'node:path'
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

type HomeEnv = Readonly<Record<string, string | undefined>>

// The operator's Copilot home as an absolute path: COPILOT_HOME, then legacy
// COPILOT_CONFIG_DIR (the CLI ignores it, so the plugin always forwards the
// resolved value as COPILOT_HOME), then ~/.copilot. Empty values count as unset.
// A relative value is joined against this process's cwd (OpenCode's), not
// normalized: `..` is left for realpath to resolve the way the kernel would.
export function resolveOperatorHome(env: HomeEnv = process.env): string {
  return absoluteUnnormalized(
    env.COPILOT_HOME || env.COPILOT_CONFIG_DIR || join(homedir(), '.copilot'),
  )
}

function absoluteUnnormalized(path: string): string {
  return isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`
}

// The operator home as the absolute, canonical path that every spawn must use
// (passed to the child as COPILOT_HOME) and the preflight must read, so
// copilot_delegate, copilot_resume and the preflight share one store even when
// COPILOT_HOME is relative or only legacy COPILOT_CONFIG_DIR is set. The home
// never comes from a tool argument. Error texts carry arg labels and errno codes
// only, never paths or raw exception text.
export async function resolveCanonicalOperatorHome(
  env?: HomeEnv,
): Promise<{ homeDir: string } | { error: string }> {
  const home = await canonicalPath(resolveOperatorHome(env))
  if ('code' in home) {
    return { error: `Could not resolve the Copilot home (${home.code})` }
  }
  return { homeDir: home.path }
}

// A caller-supplied config_dir may only confirm the operator home: both sides
// are canonicalized (realpath of the deepest existing parent plus the missing
// suffix) so symlinks to the home compare equal and workspace-controlled
// lookalikes do not.
export async function confirmOperatorHome(
  explicit: string | undefined,
  env?: HomeEnv,
): Promise<{ homeDir: string } | { error: string }> {
  const home = await resolveCanonicalOperatorHome(env)
  if ('error' in home || explicit === undefined) return home

  const requested = await canonicalPath(explicit)
  if ('code' in requested) {
    return { error: `Could not resolve config_dir (${requested.code})` }
  }
  if (requested.path !== home.homeDir) {
    // Deliberately does not echo the supplied path.
    return {
      error:
        "config_dir is not the operator's Copilot home. config_dir can only confirm the operator's Copilot home (COPILOT_HOME or ~/.copilot); it cannot change it.",
    }
  }
  return home
}

// realpath of the absolute, unnormalized path, so `..` after a symlink follows
// the symlink like the kernel does. On ENOENT the deepest existing parent is
// canonicalized and the missing suffix is appended, so a symlink followed by
// `..` never collapses lexically into a different directory.
async function canonicalPath(
  path: string,
): Promise<{ path: string } | { code: string }> {
  const absolute = absoluteUnnormalized(path)
  try {
    return { path: await realpath(absolute) }
  } catch (e) {
    if (isErrnoException(e) && e.code === 'ENOENT') {
      return canonicalizeMissingPath(absolute)
    }
    return errnoCode(e)
  }
}

// Windows accepts `/` as well as `\`, so both must split: a `/` spelling must
// not hide a junction from the walk. On POSIX a backslash is a filename byte.
const pathSeparator = sep === '\\' ? /[\\/]/ : sep

async function canonicalizeMissingPath(
  absolute: string,
): Promise<{ path: string } | { code: string }> {
  const { root } = parse(absolute)
  const segments = absolute
    .slice(root.length)
    .split(pathSeparator)
    .filter((segment) => segment !== '' && segment !== '.')

  // A prefix resolves only if every shorter prefix does, so the deepest
  // existing prefix is found by binary search: O(log n) lookups however many
  // components are missing. The full path is already known to be ENOENT.
  let low = 0
  let high = segments.length - 1
  let deepest: { length: number; path: string } | undefined
  while (low <= high) {
    const length = Math.floor((low + high) / 2)
    try {
      const path = await realpath(root + segments.slice(0, length).join(sep))
      deepest = { length, path }
      low = length + 1
    } catch (e) {
      if (!(isErrnoException(e) && e.code === 'ENOENT')) return errnoCode(e)
      high = length - 1
    }
  }
  if (deepest === undefined) return { code: 'ENOENT' }

  const suffix = segments.slice(deepest.length)
  // The kernel fails with ENOENT on a `..` that follows a missing component.
  if (suffix.includes('..')) return { code: 'ENOENT' }
  return { path: join(deepest.path, ...suffix) }
}

function errnoCode(e: unknown): { code: string } {
  return { code: isErrnoException(e) ? (e.code ?? 'UNKNOWN') : 'UNKNOWN' }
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
    const result = await statRegularFile(resolve(sessionDir, name), name)
    if (result === true) return true
    if (typeof result === 'object') firstError ??= result
  }

  return firstError ?? false
}

// true: regular file; false: missing or not a regular file; { error }: fs failure.
async function statRegularFile(
  path: string,
  marker: string,
): Promise<SessionLookupResult> {
  try {
    return (await stat(path)).isFile()
  } catch (e) {
    if (isErrnoException(e) && e.code === 'ENOENT') return false
    const code = isErrnoException(e) ? (e.code ?? 'UNKNOWN') : 'UNKNOWN'
    return {
      error: `Could not check Copilot session marker ${marker} (${code})`,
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
