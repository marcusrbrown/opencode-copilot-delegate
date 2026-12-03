import { afterEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveOperatorHome } from '../src/runtime/continuity-checks'
import { resolveInstancePidFilePath } from '../src/runtime/pid-file'
import { defaultPortFileBaseDir } from '../src/runtime/rpc-paths'
import { overrideEnv } from './helpers/env'
import {
  buildOpencodeEnv,
  ISOLATED_HOME_KEYS,
  isolatedHomeDirs,
  seedOpencodeAuth,
} from './helpers/opencode-env'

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
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'opencode-env-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  restore?.()
  restore = undefined
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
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

  it('points COPILOT_HOME into the isolation root', () => {
    const env = build()

    expect(env.COPILOT_HOME).toBe(isolatedHomeDirs(ISOLATION_ROOT).COPILOT_HOME)
  })

  it('drops COPILOT_CONFIG_DIR and OPENCODE_DB from the subprocess env', () => {
    const env = build()

    expect('COPILOT_CONFIG_DIR' in env).toBe(false)
    expect('OPENCODE_DB' in env).toBe(false)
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

describe('seedOpencodeAuth', () => {
  const FAKE_AUTH = '{"fake-provider":{"type":"api","key":"not-a-real-key"}}'

  // Both the "real" data dir and the isolation root live in temp dirs, so no
  // test here can read or write a developer's actual auth.json.
  function fakeRealAuth(dataHome: string): string {
    const authPath = join(dataHome, 'opencode', 'auth.json')
    mkdirSync(join(dataHome, 'opencode'), { recursive: true })
    writeFileSync(authPath, FAKE_AUTH, { mode: 0o644 })
    return authPath
  }

  function isolatedAuthPath(isolationRoot: string): string {
    return join(
      isolatedHomeDirs(isolationRoot).XDG_DATA_HOME,
      'opencode',
      'auth.json',
    )
  }

  it('copies the real auth.json into the isolated data dir with mode 0600', () => {
    const realData = join(makeTempDir(), 'data')
    const isolationRoot = makeTempDir()
    const realAuth = fakeRealAuth(realData)

    const copied = seedOpencodeAuth({
      base: { XDG_DATA_HOME: realData },
      isolationRoot,
    })

    const target = isolatedAuthPath(isolationRoot)
    expect(copied).toBe(true)
    expect(readFileSync(target, 'utf8')).toBe(FAKE_AUTH)
    expect(statSync(target).mode & 0o777).toBe(0o600)
    // The real file is neither changed nor re-permissioned.
    expect(readFileSync(realAuth, 'utf8')).toBe(FAKE_AUTH)
    expect(statSync(realAuth).mode & 0o777).toBe(0o644)
  })

  it('falls back to <HOME>/.local/share when XDG_DATA_HOME is unset', () => {
    const fakeHome = makeTempDir()
    const isolationRoot = makeTempDir()
    fakeRealAuth(join(fakeHome, '.local', 'share'))

    const copied = seedOpencodeAuth({
      base: { HOME: fakeHome },
      isolationRoot,
    })

    expect(copied).toBe(true)
    expect(readFileSync(isolatedAuthPath(isolationRoot), 'utf8')).toBe(
      FAKE_AUTH,
    )
  })

  it('creates nothing when the real auth.json does not exist', () => {
    const realData = join(makeTempDir(), 'data')
    mkdirSync(realData, { recursive: true })
    const isolationRoot = makeTempDir()

    const copied = seedOpencodeAuth({
      base: { XDG_DATA_HOME: realData },
      isolationRoot,
    })

    expect(copied).toBe(false)
    expect(existsSync(isolatedAuthPath(isolationRoot))).toBe(false)
    expect(
      existsSync(
        join(isolatedHomeDirs(isolationRoot).XDG_DATA_HOME, 'opencode'),
      ),
    ).toBe(false)
  })

  it('refuses to copy a file onto itself', () => {
    const isolationRoot = makeTempDir()
    const target = fakeRealAuth(isolatedHomeDirs(isolationRoot).XDG_DATA_HOME)

    expect(() =>
      seedOpencodeAuth({
        base: { XDG_DATA_HOME: isolatedHomeDirs(isolationRoot).XDG_DATA_HOME },
        isolationRoot,
      }),
    ).toThrow()
    expect(readFileSync(target, 'utf8')).toBe(FAKE_AUTH)
  })
})
