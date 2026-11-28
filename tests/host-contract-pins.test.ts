import { describe, expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'

// Keeps the CI host-contract matrix honest: the pins file, the workflow
// matrix and the package peer/dev ranges must agree
// (docs/plans/2026-11-20-002-feat-opencode-v2-dual-host-plan.md, Unit 5).

type Pin = {
  id: string
  host: 'v1' | 'v2'
  package: string
  version: string
  // @opentui peer ranges the pinned V2 host package declares (V2 pins only).
  opentuiPeer?: Record<string, string>
}

const pinsRaw = await readFile('scripts/opencode-host-pins.json', 'utf8')
const pinsFile = JSON.parse(pinsRaw) as { pins: Pin[] }
const pkg = JSON.parse(await readFile('package.json', 'utf8')) as {
  peerDependencies: Record<string, string>
  devDependencies: Record<string, string>
}
const workflow = Bun.YAML.parse(
  await readFile('.github/workflows/ci.yaml', 'utf8'),
) as {
  jobs: Record<
    string,
    { name: string; strategy?: { matrix: { pin: string[] } } }
  >
}
const settings = Bun.YAML.parse(
  await readFile('.github/settings.yml', 'utf8'),
) as {
  branches: {
    protection: { required_status_checks: { contexts: string[] } }
  }[]
}

const pin = (id: string) => {
  const found = pinsFile.pins.find((candidate) => candidate.id === id)
  if (!found) throw new Error(`missing pin ${id}`)
  return found
}

describe('host-contract path filter', () => {
  // The `changes` job's grep -E pattern, read from the workflow so the test
  // can't drift from what CI runs. POSIX ERE here is also valid JS RegExp.
  const changesStep = (
    workflow.jobs.changes as unknown as { steps: { run?: string }[] }
  ).steps.find((step) => step.run?.includes('pattern='))
  const match = changesStep?.run?.match(/pattern='([^']+)'/)
  const filter = new RegExp(match?.[1] ?? '(?!)')

  test.each([
    'src/hosts/v2.ts',
    'scripts/build.ts',
    'tests/host-contract/run-host.sh',
    'tests/fixtures/happy-path.jsonl',
    'package.json',
    'bun.lock',
    'tsconfig.json',
    'mise.toml',
    '.github/workflows/ci.yaml',
  ])('runs the matrix when %s changes', (path) => {
    expect(filter.test(path)).toBe(true)
  })

  test.each([
    'README.md',
    'docs/plans/x.md',
    'tests/notify.test.ts',
    '.github/settings.yml',
    'src.md',
  ])('skips the matrix when only %s changes', (path) => {
    expect(filter.test(path)).toBe(false)
  })
})

describe('opencode host pins', () => {
  test('the CI matrix runs exactly the pins in the pins file', () => {
    expect(
      [...(workflow.jobs['host-contract'].strategy?.matrix.pin ?? [])].sort(),
    ).toEqual(pinsFile.pins.map((candidate) => candidate.id).sort())
  })

  test('the V1 floor pin is the @opencode-ai/plugin peer floor', () => {
    expect(pkg.peerDependencies['@opencode-ai/plugin']).toBe(
      `>=${pin('v1-floor').version}`,
    )
  })

  test('the V2 floor pin is the @opencode/plugin peer floor', () => {
    expect(pkg.peerDependencies['@opencode/plugin']).toBe(
      `>=${pin('v2-floor').version}`,
    )
  })

  test('the current pins match the type-only devDependencies', () => {
    expect(pkg.devDependencies['@opencode-ai/plugin']).toBe(
      pin('v1-current').version,
    )
    expect(pkg.devDependencies['@opencode/plugin']).toBe(
      pin('v2-current').version,
    )
  })

  test('each pin names the host package for its major', () => {
    expect(pin('v1-floor').package).toBe('opencode-ai')
    expect(pin('v1-current').package).toBe('opencode-ai')
    expect(pin('v2-floor').package).toBe('@opencode/cli')
    expect(pin('v2-current').package).toBe('@opencode/cli')
  })

  test('the aggregator is a required status check', () => {
    const aggregator = workflow.jobs['host-contract-result'].name
    const contexts =
      settings.branches[0].protection.required_status_checks.contexts
    expect(contexts).toContain(aggregator)
  })
})

// Inputs for the Renovate and OpenTUI checks below.
const v2Peers = (
  JSON.parse(
    await readFile('node_modules/@opencode/plugin/package.json', 'utf8'),
  ) as { peerDependencies: Record<string, string> }
).peerDependencies
const renovate = Bun.JSON5.parse(
  await readFile('.github/renovate.json5', 'utf8'),
) as {
  customManagers: { managerFilePatterns: string[]; matchStrings: string[] }[]
  packageRules: { matchPackageNames?: string[]; allowedVersions?: string }[]
}
const pkgFull = JSON.parse(await readFile('package.json', 'utf8')) as {
  devDependencies: Record<string, string>
  overrides: Record<string, string>
}

describe('Renovate keeps the current host pins in step', () => {
  // Renovate doesn't manage the pins file by itself; a custom manager bumps
  // only the -current pins, so the floors stay equal to the peer floors.
  test('the custom manager matches exactly the -current pins', () => {
    const manager = renovate.customManagers.find((candidate) =>
      candidate.managerFilePatterns.some((filePattern) =>
        new RegExp(filePattern.replace(/^\/|\/$/g, '')).test(
          'scripts/opencode-host-pins.json',
        ),
      ),
    )
    const matched = (manager?.matchStrings ?? [])
      .flatMap((source) => [...pinsRaw.matchAll(new RegExp(source, 'g'))])
      .map((match) => ({
        depName: match.groups?.depName,
        currentValue: match.groups?.currentValue,
      }))
    expect(matched).toEqual(
      pinsFile.pins
        .filter((candidate) => candidate.id.endsWith('-current'))
        .map((candidate) => ({
          depName: candidate.package,
          currentValue: candidate.version,
        })),
    )
  })
})

const OPENTUI = ['@opentui/core', '@opentui/solid'] as const

// Every reason a dev pin fails a host's @opentui peer ranges. A missing range
// is a failure, never "unrestricted".
const opentuiViolations = (
  devPins: Record<string, string | undefined>,
  hosts: { id: string; ranges: Record<string, string> | undefined }[],
) =>
  hosts.flatMap(({ id, ranges }) =>
    OPENTUI.flatMap((name) => {
      const devPin = devPins[name]
      const range = ranges?.[name]
      if (!devPin) return [`${name}: no dev pin`]
      if (!range) return [`${name}: ${id} records no peer range`]
      return Bun.semver.satisfies(devPin, range)
        ? []
        : [`${name}@${devPin} vs ${id} peer "${range}"`]
    }),
  )

describe('OpenTUI dev pin satisfies every supported V2 host', () => {
  // The @opentui dev pin only types and tests the TUI (both hosts load their
  // own copy at runtime), so it only has to satisfy the @opentui peer range of
  // every V2 host we support. The floor moved down in @opencode/plugin 2.4.1
  // (2.3.2 and 2.4.0 peer >=0.8.4 and >=0.9.4; 2.4.1 and later >=0.8.0), so
  // the pin no longer has to equal it. The v2-floor pin never moves, so its
  // ranges are recorded in the pins file; the current host's ranges are read
  // from the installed @opencode/plugin, so a Renovate bump that keeps a
  // compatible range passes without editing the pins file. Renovate's
  // allowedVersions cap and the @opentui/core override still move with the
  // pin (.github/renovate.json5).
  const hosts = [
    { id: 'v2-floor', ranges: pin('v2-floor').opentuiPeer },
    { id: 'v2-current (installed)', ranges: v2Peers },
  ]

  test('only the v2-floor pin records @opentui ranges', () => {
    expect(pin('v2-floor').opentuiPeer).toBeDefined()
    expect(pin('v2-current').opentuiPeer).toBeUndefined()
  })

  test('the dev pins satisfy the v2-floor and installed V2 host ranges', () => {
    expect(opentuiViolations(pkgFull.devDependencies, hosts)).toEqual([])
  })

  test('the check fails a pin outside a range and a missing range', () => {
    const devPins = { '@opentui/core': '0.8.4', '@opentui/solid': '0.8.4' }
    const compatibleBump = {
      '@opentui/core': '>=0.8.0',
      '@opentui/solid': '>=0.8.0',
    }
    expect(
      opentuiViolations(devPins, [{ id: 'next', ranges: compatibleBump }]),
    ).toEqual([])
    expect(
      opentuiViolations(devPins, [
        {
          id: 'next',
          ranges: { ...compatibleBump, '@opentui/core': '>=0.9.0' },
        },
      ]),
    ).toEqual(['@opentui/core@0.8.4 vs next peer ">=0.9.0"'])
    expect(
      opentuiViolations(devPins, [
        { id: 'next', ranges: { '@opentui/core': '>=0.8.0' } },
      ]),
    ).toEqual(['@opentui/solid: next records no peer range'])
  })

  test.each(OPENTUI)('%s dev pin equals the Renovate cap', (name) => {
    const devPin = pkgFull.devDependencies[name]
    expect(devPin).toMatch(/^\d+\.\d+\.\d+$/)
    const rule = renovate.packageRules.find((r) =>
      r.matchPackageNames?.includes(name),
    )
    expect(rule?.allowedVersions).toBe(`<=${devPin}`)
  })

  test('the @opentui/core override matches the dev pin', () => {
    expect(pkgFull.overrides['@opentui/core']).toBe(
      pkgFull.devDependencies['@opentui/core'],
    )
  })
})
