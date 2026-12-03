/**
 * Builds the environment for an `opencode run` subprocess in the integration
 * suite. Kept apart from the test file so a unit test can assert on it
 * without an opencode binary.
 */

import { chmodSync, copyFileSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/**
 * Every root the plugin, OpenCode or the Copilot CLI resolves user-level paths
 * from. The plugin writes PID files under `XDG_STATE_HOME` and port files
 * under `XDG_CACHE_HOME`; OpenCode keeps auth and sessions under
 * `XDG_DATA_HOME`. `COPILOT_HOME` wins over the legacy `COPILOT_CONFIG_DIR`
 * and `~/.copilot` in `resolveOperatorHome`, and the plugin forwards it to the
 * Copilot child, so isolating it keeps the Copilot session store in the fixture.
 */
export const ISOLATED_HOME_KEYS = [
  'HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'COPILOT_HOME',
] as const

export interface OpencodeEnvOptions {
  base: NodeJS.ProcessEnv
  configDir: string
  isolationRoot: string
  pluginDist: string
}

/** Maps each isolated root to a directory under `isolationRoot`. */
export function isolatedHomeDirs(
  isolationRoot: string,
): Record<(typeof ISOLATED_HOME_KEYS)[number], string> {
  return {
    HOME: join(isolationRoot, 'home'),
    XDG_CONFIG_HOME: join(isolationRoot, 'xdg', 'config'),
    XDG_DATA_HOME: join(isolationRoot, 'xdg', 'data'),
    XDG_STATE_HOME: join(isolationRoot, 'xdg', 'state'),
    XDG_CACHE_HOME: join(isolationRoot, 'xdg', 'cache'),
    COPILOT_HOME: join(isolationRoot, 'copilot-home'),
  }
}

export function buildOpencodeEnv(
  options: OpencodeEnvOptions,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...options.base,
    ...isolatedHomeDirs(options.isolationRoot),
    OPENCODE_CONFIG_DIR: options.configDir,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      plugin: [`file://${options.pluginDist}`],
    }),
    OPENCODE_DISABLE_AUTOUPDATE: 'true',
    OPENCODE_DISABLE_LSP_DOWNLOAD: 'true',
    OPENCODE_DISABLE_MODELS_FETCH: 'true',
    OPENCODE_DISABLE_PRUNE: 'true',
  }
  // Legacy alias: COPILOT_HOME above already wins, but a leftover real value
  // must not reach the child. OPENCODE_DB would pin OpenCode's session database
  // outside the fixture (a relative value is joined onto the data dir).
  delete env.COPILOT_CONFIG_DIR
  delete env.OPENCODE_DB
  const copilotToken = options.base.COPILOT_PAT ?? options.base.GH_TOKEN
  if (copilotToken) env.GH_TOKEN = copilotToken
  return env
}

/**
 * OpenCode's auth file: `<XDG_DATA_HOME or ~/.local/share>/opencode/auth.json`
 * (`Global.Path.data` joined with `auth.json` in the OpenCode source).
 */
function opencodeAuthPath(dataHome: string): string {
  return join(dataHome, 'opencode', 'auth.json')
}

/**
 * Copy the developer's saved OpenCode login into the isolated data dir, so a
 * local run keeps working after `XDG_DATA_HOME` is redirected. Reads the real
 * file, writes only under `isolationRoot`, never logs contents. Returns whether
 * a file was copied; copies nothing when the real file does not exist.
 */
export function seedOpencodeAuth(options: {
  base: NodeJS.ProcessEnv
  isolationRoot: string
}): boolean {
  // Resolved from `base` only, never from `os.homedir()`: a caller that passes
  // an env without either variable gets "no auth file", not the real home.
  const realDataHome =
    options.base.XDG_DATA_HOME ||
    (options.base.HOME ? join(options.base.HOME, '.local', 'share') : undefined)
  if (!realDataHome) return false
  const source = opencodeAuthPath(realDataHome)
  const target = opencodeAuthPath(
    isolatedHomeDirs(options.isolationRoot).XDG_DATA_HOME,
  )

  if (resolve(source) === resolve(target)) {
    throw new Error('refusing to seed OpenCode auth onto the source path')
  }

  try {
    if (!statSync(source).isFile()) return false
  } catch {
    return false
  }

  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  copyFileSync(source, target)
  chmodSync(target, 0o600)
  return true
}
