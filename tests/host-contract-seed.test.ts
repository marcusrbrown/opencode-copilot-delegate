import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const seedScript = join(import.meta.dir, 'host-contract', 'seed-sdk.sh')
const sdkVersion = '1.2.3'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'host-contract-seed-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

// A fake `npm` first on PATH. `body` runs inside the config directory, the way
// the real install does.
function fakeNpmBin(body: string): string {
  const bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'npm'), `#!/usr/bin/env bash\n${body}\n`)
  chmodSync(join(bin, 'npm'), 0o755)
  return bin
}

function readPid(pidFile: string): number {
  return Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10)
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// Polls a condition on the event loop; bounded so a broken fixture fails the test.
async function waitFor(
  condition: () => boolean,
  attempts = 400,
): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('condition not met')
}

function installSdk(version: string): string {
  return [
    'mkdir -p node_modules/@opencode-ai/plugin',
    `printf '{"name":"@opencode-ai/plugin","version":"${version}"}' > node_modules/@opencode-ai/plugin/package.json`,
  ].join('\n')
}

function seed(bin: string, timeoutSeconds: number | string) {
  const configDir = join(root, 'config')
  const logFile = join(root, 'npm-seed.log')
  const result = spawnSync(
    'bash',
    [seedScript, configDir, sdkVersion, String(timeoutSeconds), logFile],
    {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
    },
  )
  return { configDir, logFile, ...result }
}

describe('host-contract seed-sdk.sh', () => {
  it('should seed a config dir that holds exactly the pinned SDK version', () => {
    const result = seed(fakeNpmBin(installSdk(sdkVersion)), 30)

    expect(result.status).toBe(0)
    expect(
      JSON.parse(readFileSync(join(result.configDir, 'package.json'), 'utf8')),
    ).toEqual({
      dependencies: { '@opencode-ai/plugin': sdkVersion },
    })
  })

  it('should fail, naming the config dir, when the installed SDK version differs', () => {
    const result = seed(fakeNpmBin(installSdk('9.9.9')), 30)

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain(result.configDir)
    expect(result.stderr).toContain(`'9.9.9'`)
    expect(result.stderr).toContain(`'${sdkVersion}'`)
  })

  it('should fail when the install leaves no SDK in the config dir', () => {
    const result = seed(fakeNpmBin('exit 0'), 30)

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain(result.configDir)
    expect(result.stderr).toContain(`'nothing'`)
  })

  it('should report the config dir and the install log when npm fails', () => {
    const result = seed(fakeNpmBin('echo "registry unreachable"\nexit 1'), 30)

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain(`npm install in ${result.configDir} failed`)
    expect(result.stderr).toContain('registry unreachable')
  })

  it.each(['08', '60s', '0', '-5', '1.5'])(
    'should reject the timeout %p before npm starts',
    (timeout) => {
      const marker = join(root, 'npm-ran')
      const bin = fakeNpmBin(`touch '${marker}'\n${installSdk(sdkVersion)}`)

      const result = seed(bin, timeout)

      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain('positive decimal integer')
      expect(existsSync(marker)).toBe(false)
      expect(existsSync(result.configDir)).toBe(false)
    },
  )

  it('should stop a stalled install at its own deadline and report the config dir and log', () => {
    // exec, so the process the script kills is the one that is stalled.
    const pidFile = join(root, 'npm.pid')
    const bin = fakeNpmBin(
      `echo $$ > '${pidFile}'\necho "fetching packument"\nexec sleep 60`,
    )

    const result = seed(bin, 1)

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain(
      `npm install in ${result.configDir} did not finish within 1s`,
    )
    expect(result.stderr).toContain(result.logFile)
    expect(result.stderr).toContain('fetching packument')
    expect(existsSync(join(result.configDir, 'node_modules'))).toBe(false)
    expect(isAlive(readPid(pidFile))).toBe(false)
  })

  it('should stop a TERM-resistant install and keep the interruption status when the helper gets TERM', async () => {
    // An ignored signal survives exec, so the stalled sleep ignores TERM and
    // only the KILL escalation can end it.
    const pidFile = join(root, 'npm.pid')
    const bin = fakeNpmBin(
      `trap '' TERM\necho $$ > '${pidFile}'\nexec sleep 60`,
    )
    const configDir = join(root, 'config')
    const child = spawn(
      'bash',
      [seedScript, configDir, sdkVersion, '600', join(root, 'npm-seed.log')],
      { env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` } },
    )
    const closed = new Promise<number | null>((resolve) => {
      child.on('close', (code) => resolve(code))
    })

    let npmPid = 0
    try {
      await waitFor(
        () => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '',
      )
      npmPid = readPid(pidFile)
      expect(isAlive(npmPid)).toBe(true)

      child.kill('SIGTERM')

      // Bounded: a helper that never exits fails here and reaches the cleanup
      // below instead of holding the test until its own timeout.
      const status = await Promise.race([
        closed,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('helper did not exit')), 15_000)
        }),
      ])
      expect(status).toBe(143)
      expect(isAlive(npmPid)).toBe(false)
    } finally {
      // Independent watchdog: never leave the stalled fixture behind.
      child.kill('SIGKILL')
      if (npmPid > 0 && isAlive(npmPid)) {
        process.kill(npmPid, 'SIGKILL')
      }
    }
  }, 30_000)

  it('should keep the interruption status and never start npm when TERM arrives before launch', () => {
    // A fake mkdir signals the helper (its parent) and then really creates the
    // directory, so the signal lands deterministically before npm is launched.
    const marker = join(root, 'npm-ran')
    const bin = fakeNpmBin(`touch '${marker}'\n${installSdk(sdkVersion)}`)
    writeFileSync(
      join(bin, 'mkdir'),
      '#!/usr/bin/env bash\nkill -TERM "$PPID"\nexec /bin/mkdir "$@"\n',
    )
    chmodSync(join(bin, 'mkdir'), 0o755)

    const result = seed(bin, 30)

    expect(result.status).toBe(143)
    expect(existsSync(marker)).toBe(false)
  })

  it('should stop npm and keep the interruption status when TERM arrives right after launch', () => {
    // The fake npm signals the helper (its parent) as soon as it starts. The
    // helper may handle that before or after it records npm's PID; either way
    // npm must be gone when the helper exits. The window between the two is
    // not reproducible on demand, so this pins the outcome, not the ordering.
    const pidFile = join(root, 'npm.pid')
    const bin = fakeNpmBin(
      `echo $$ > '${pidFile}'\nkill -TERM "$PPID"\nexec sleep 60`,
    )

    const result = seed(bin, 30)

    expect(result.status).toBe(143)
    expect(isAlive(readPid(pidFile))).toBe(false)
  })
})
