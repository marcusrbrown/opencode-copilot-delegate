import { afterEach, describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { resolveInstancePidFilePath } from '../src/runtime/pid-file'
import { defaultPortFileBaseDir } from '../src/runtime/rpc-paths'
import { overrideEnv } from './helpers/env'
import { buildOpencodeEnv, ISOLATED_HOME_KEYS } from './helpers/opencode-env'

const REAL_HOME = '/home/real-user'
const ISOLATION_ROOT = '/tmp/copilot-delegate-int-abc'

// A parent env that looks like a developer shell: every root points at the
// real home, which is what the integration test used to inherit.
const realEnv: NodeJS.ProcessEnv = {
  HOME: REAL_HOME,
  XDG_CONFIG_HOME: `${REAL_HOME}/.config`,
  XDG_DATA_HOME: `${REAL_HOME}/.local/share`,
  XDG_STATE_HOME: `${REAL_HOME}/.local/state`,
  XDG_CACHE_HOME: `${REAL_HOME}/.cache`,
  PATH: '/usr/bin',
}

function build(base: NodeJS.ProcessEnv = realEnv): NodeJS.ProcessEnv {
  return buildOpencodeEnv({
    base,
    configDir: join(ISOLATION_ROOT, 'config'),
    isolationRoot: ISOLATION_ROOT,
    pluginDist: '/repo/dist/index.js',
  })
}

let restore: (() => void) | undefined

afterEach(() => {
  restore?.()
  restore = undefined
})

describe('buildOpencodeEnv', () => {
  it('points HOME and every XDG root at the isolation root', () => {
    const env = build()

    for (const key of ISOLATED_HOME_KEYS) {
      expect(env[key]).toBeDefined()
      expect(env[key]?.startsWith(`${ISOLATION_ROOT}/`)).toBe(true)
    }
  })

  it('leaves no real-home path in the subprocess env', () => {
    const env = build()

    for (const [key, value] of Object.entries(env)) {
      if (key === 'PATH') continue
      expect(value ?? '').not.toContain(REAL_HOME)
    }
  })

  it('isolates the roots even when the parent env sets none of them', () => {
    const env = build({ PATH: '/usr/bin' })

    for (const key of ISOLATED_HOME_KEYS) {
      expect(env[key]?.startsWith(`${ISOLATION_ROOT}/`)).toBe(true)
    }
  })

  it('gives each root its own directory', () => {
    const env = build()
    const values = ISOLATED_HOME_KEYS.map((key) => env[key])

    expect(new Set(values).size).toBe(ISOLATED_HOME_KEYS.length)
  })

  it('makes the plugin resolve its state and cache paths under the isolation root', () => {
    const env = build()
    // Apply only the isolated roots: the built env also carries the fake PATH.
    restore = overrideEnv(
      ISOLATED_HOME_KEYS,
      Object.fromEntries(ISOLATED_HOME_KEYS.map((key) => [key, env[key]])),
    )

    expect(resolveInstancePidFilePath().startsWith(`${ISOLATION_ROOT}/`)).toBe(
      true,
    )
    expect(defaultPortFileBaseDir().startsWith(`${ISOLATION_ROOT}/`)).toBe(true)
  })

  it('forwards COPILOT_PAT as GH_TOKEN and falls back to GH_TOKEN', () => {
    expect(build({ ...realEnv, COPILOT_PAT: 'pat' }).GH_TOKEN).toBe('pat')
    expect(build({ ...realEnv, GH_TOKEN: 'gh' }).GH_TOKEN).toBe('gh')
    expect(build().GH_TOKEN).toBeUndefined()
  })

  it('keeps the config dir and registers the built plugin as a file:// plugin', () => {
    const env = build()

    expect(env.OPENCODE_CONFIG_DIR).toBe(join(ISOLATION_ROOT, 'config'))
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '{}')).toEqual({
      plugin: ['file:///repo/dist/index.js'],
    })
  })
})
