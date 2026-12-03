import { afterEach, describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { resolveOperatorHome } from '../src/runtime/continuity-checks'
import { resolveInstancePidFilePath } from '../src/runtime/pid-file'
import { defaultPortFileBaseDir } from '../src/runtime/rpc-paths'
import { overrideEnv } from './helpers/env'
import {
  buildOpencodeEnv,
  ISOLATED_HOME_KEYS,
  isolatedHomeDirs,
} from './helpers/opencode-env'

const REAL_HOME = '/home/real-user'
const ISOLATION_ROOT = '/tmp/copilot-delegate-int-abc'

// A parent env that looks like a developer shell: every root points at the
// real home, which is what the integration test used to inherit. All paths are
// fake; no test reads a real credential or data file.
const realEnv: NodeJS.ProcessEnv = {
  HOME: REAL_HOME,
  XDG_CONFIG_HOME: `${REAL_HOME}/.config`,
  XDG_DATA_HOME: `${REAL_HOME}/.local/share`,
  XDG_STATE_HOME: `${REAL_HOME}/.local/state`,
  XDG_CACHE_HOME: `${REAL_HOME}/.cache`,
  COPILOT_HOME: `${REAL_HOME}/.copilot`,
  COPILOT_CONFIG_DIR: `${REAL_HOME}/.copilot-legacy`,
  OPENCODE_DB: `${REAL_HOME}/.local/share/opencode/opencode.db`,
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
  it('points HOME, the config, state and cache roots and COPILOT_HOME at the isolation root', () => {
    const env = build()

    for (const key of ISOLATED_HOME_KEYS) {
      expect(env[key]).toBeDefined()
      expect(env[key]?.startsWith(`${ISOLATION_ROOT}/`)).toBe(true)
    }
  })

  it('leaves no real-home path in the subprocess env', () => {
    const env = build()
    // The data dir and OPENCODE_DB are real by design: they hold OpenCode's
    // saved login and database.
    const realByDesign = new Set(['PATH', 'XDG_DATA_HOME', 'OPENCODE_DB'])

    for (const [key, value] of Object.entries(env)) {
      if (realByDesign.has(key)) continue
      expect(value ?? '').not.toContain(REAL_HOME)
    }
  })

  it('isolates the roots even when the parent env sets none of them', () => {
    const env = build({ PATH: '/usr/bin' })

    for (const key of ISOLATED_HOME_KEYS) {
      expect(env[key]?.startsWith(`${ISOLATION_ROOT}/`)).toBe(true)
    }
  })

  it('names the isolated roots explicitly', () => {
    const env = build()

    expect(env.HOME).toBe(`${ISOLATION_ROOT}/home`)
    expect(env.XDG_CONFIG_HOME).toBe(`${ISOLATION_ROOT}/xdg/config`)
    expect(env.XDG_STATE_HOME).toBe(`${ISOLATION_ROOT}/xdg/state`)
    expect(env.XDG_CACHE_HOME).toBe(`${ISOLATION_ROOT}/xdg/cache`)
    expect(env.COPILOT_HOME).toBe(`${ISOLATION_ROOT}/copilot-home`)
  })

  it('keeps OpenCode data dir real: base XDG_DATA_HOME wins', () => {
    const env = build({ ...realEnv, XDG_DATA_HOME: '/custom/data' })

    expect(env.XDG_DATA_HOME).toBe('/custom/data')
  })

  it('derives the data dir from the base HOME when XDG_DATA_HOME is unset', () => {
    const { XDG_DATA_HOME: _unused, ...withoutData } = realEnv
    const env = build(withoutData)

    expect(env.XDG_DATA_HOME).toBe(`${REAL_HOME}/.local/share`)
  })

  it('treats an empty base XDG_DATA_HOME as unset', () => {
    const env = build({ ...realEnv, XDG_DATA_HOME: '' })

    expect(env.XDG_DATA_HOME).toBe(`${REAL_HOME}/.local/share`)
  })

  it('leaves XDG_DATA_HOME unset when the base has neither it nor HOME', () => {
    const env = build({ PATH: '/usr/bin' })

    expect('XDG_DATA_HOME' in env).toBe(false)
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

  it('points COPILOT_HOME into the isolation root', () => {
    const env = build()

    expect(env.COPILOT_HOME).toBe(isolatedHomeDirs(ISOLATION_ROOT).COPILOT_HOME)
  })

  it('drops COPILOT_CONFIG_DIR from the subprocess env', () => {
    expect('COPILOT_CONFIG_DIR' in build()).toBe(false)
  })

  it('passes OPENCODE_DB through unchanged', () => {
    expect(build().OPENCODE_DB).toBe(realEnv.OPENCODE_DB)
    expect('OPENCODE_DB' in build({ PATH: '/usr/bin' })).toBe(false)
  })

  it('makes the plugin resolve the Copilot home under the isolation root', () => {
    // resolveOperatorHome prefers COPILOT_HOME over COPILOT_CONFIG_DIR, so the
    // real legacy value in the parent env must not win.
    expect(resolveOperatorHome(build())).toBe(
      isolatedHomeDirs(ISOLATION_ROOT).COPILOT_HOME,
    )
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
