/**
 * Builds the environment for an `opencode run` subprocess in the integration
 * suite. Kept apart from the test file so a unit test can assert on it
 * without an opencode binary.
 */

import { join } from 'node:path'

/**
 * Every root the plugin or OpenCode resolves user-level paths from. The
 * plugin writes PID files under `XDG_STATE_HOME` and port files under
 * `XDG_CACHE_HOME`; OpenCode keeps auth and sessions under `XDG_DATA_HOME`.
 */
export const ISOLATED_HOME_KEYS = [
  'HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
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
  const copilotToken = options.base.COPILOT_PAT ?? options.base.GH_TOKEN
  if (copilotToken) env.GH_TOKEN = copilotToken
  return env
}
