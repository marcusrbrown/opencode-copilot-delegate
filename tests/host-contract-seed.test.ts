import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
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
    const bin = fakeNpmBin('echo "fetching packument"\nexec sleep 60')

    const result = seed(bin, 1)

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain(
      `npm install in ${result.configDir} did not finish within 1s`,
    )
    expect(result.stderr).toContain(result.logFile)
    expect(result.stderr).toContain('fetching packument')
    expect(existsSync(join(result.configDir, 'node_modules'))).toBe(false)
  })
})
