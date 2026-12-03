/**
 * Builds the environment for an `opencode run` subprocess in the integration
 * suite. Kept apart from the test file so a unit test can assert on it
 * without an opencode binary.
 */

import { join } from 'node:path'

/**
 * Roots redirected into the per-run fixture. The plugin writes PID files under
 * `XDG_STATE_HOME` and port files under `XDG_CACHE_HOME`. `COPILOT_HOME` wins
 * over the legacy `COPILOT_CONFIG_DIR` and `~/.copilot` in `resolveOperatorHome`,
 * and the plugin forwards it to the Copilot child. OpenCode's data dir
 * (`XDG_DATA_HOME`) is not isolated; see `realDataHome`.
 */
export const ISOLATED_HOME_KEYS = [
  'HOME',
  'XDG_CONFIG_HOME',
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
    XDG_STATE_HOME: join(isolationRoot, 'xdg', 'state'),
    XDG_CACHE_HOME: join(isolationRoot, 'xdg', 'cache'),
    COPILOT_HOME: join(isolationRoot, 'copilot-home'),
  }
}

/**
 * OpenCode's real data dir, taken from the base env only (never `os.homedir()`):
 * `XDG_DATA_HOME` if set, otherwise `<HOME>/.local/share`. It holds the saved
 * login (V1 `auth.json`, V2 database) and the session database. Returns
 * `undefined` when the base has neither variable.
 */
function realDataHome(base: NodeJS.ProcessEnv): string | undefined {
  if (base.XDG_DATA_HOME) return base.XDG_DATA_HOME
  return base.HOME ? join(base.HOME, '.local', 'share') : undefined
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
  // Pin the real data dir explicitly: with HOME isolated, OpenCode would
  // otherwise resolve `~/.local/share` under the fixture and lose its login.
  // With neither variable in the base there is nothing to pin, so the key stays
  // unset and OpenCode resolves it from the isolated HOME (an empty data dir,
  // no saved login). OPENCODE_DB passes through from the base: it belongs with
  // the data dir.
  const dataHome = realDataHome(options.base)
  if (dataHome) env.XDG_DATA_HOME = dataHome
  else delete env.XDG_DATA_HOME
  // Legacy alias: COPILOT_HOME above already wins, but a leftover real value
  // must not reach the child.
  delete env.COPILOT_CONFIG_DIR
  const copilotToken = options.base.COPILOT_PAT ?? options.base.GH_TOKEN
  if (copilotToken) env.GH_TOKEN = copilotToken
  return env
}
