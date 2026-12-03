import { afterEach, describe, expect, it } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { cleanupAll, createTask } from '../src/runtime/task-registry'
import { setStatus } from '../src/runtime/task-status'
import { asChildProcess } from './helpers/child'

const tempPaths: string[] = []
const childHandles: Array<ReturnType<typeof Bun.spawn>> = []

async function waitUntil(
  predicate: () => boolean,
  {
    timeoutMs = 1000,
    intervalMs = 25,
  }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await delay(intervalMs)
  }
  return predicate()
}

afterEach(async () => {
  for (const child of childHandles.splice(0)) {
    try {
      child.kill()
    } catch {
      // best-effort
    }
  }

  await cleanupAll()

  for (const p of tempPaths.splice(0)) {
    rmSync(p, { force: true, recursive: true })
  }
})

describe('task registry origin discriminator (S2 Unit 1)', () => {
  it("defaults TaskState.origin to 'spawn' when omitted from input", async () => {
    // Behaviour contract for back-compat: existing call sites that pass
    // CreateTaskInput without an `origin` field must keep working unchanged
    // — every such task is a fresh `copilot -p` spawn from this plugin.
    const child = Bun.spawn({ cmd: ['sleep', '30'] })
    childHandles.push(child)
    const abortController = new AbortController()

    const task = createTask(
      {
        parentSessionID: 'session-origin-default',
        pid: child.pid,
        startedAt: Date.now(),
        status: 'running',
        args: ['-c', 'sleep 30'],
        cwd: process.cwd(),
        stdoutLineBuffer: '',
        events: [],
        child: asChildProcess(child),
        completionPromise: child.exited.then(() => undefined),
        abortController,
      },
      undefined,
    )

    expect(task.origin).toBe('spawn')
  })

  it("stores TaskState.origin verbatim for 'spawn' | 'resume' | 'connect'", async () => {
    // Forward-compat: the discriminator carries all three values today even
    // though the resume and connect tools land in later units. Unit 1 lays
    // the type seam so downstream units only add producers/consumers.
    const origins = ['spawn', 'resume', 'connect'] as const

    for (const origin of origins) {
      const child = Bun.spawn({ cmd: ['sleep', '30'] })
      childHandles.push(child)
      const abortController = new AbortController()

      const task = createTask(
        {
          parentSessionID: `session-origin-${origin}`,
          pid: child.pid,
          startedAt: Date.now(),
          status: 'running',
          args: ['-c', 'sleep 30'],
          cwd: process.cwd(),
          stdoutLineBuffer: '',
          events: [],
          child: asChildProcess(child),
          completionPromise: child.exited.then(() => undefined),
          abortController,
          origin,
        },
        undefined,
      )

      expect(task.origin).toBe(origin)
    }
  })

  it('passes copilotSessionId, addDirs, and psIdentity through to TaskState', async () => {
    // The remaining Unit 1 fields — captured on different paths in later
    // units (copilotSessionId from the result event, addDirs from launcher
    // input, psIdentity from spawn-time getPidIdentity) — must be storable
    // on TaskState today so downstream units only have to wire producers.
    const child = Bun.spawn({ cmd: ['sleep', '30'] })
    childHandles.push(child)
    const abortController = new AbortController()

    const task = createTask(
      {
        parentSessionID: 'session-extras',
        pid: child.pid,
        startedAt: Date.now(),
        status: 'running',
        args: ['-c', 'sleep 30'],
        cwd: process.cwd(),
        stdoutLineBuffer: '',
        events: [],
        child: asChildProcess(child),
        completionPromise: child.exited.then(() => undefined),
        abortController,
        origin: 'connect',
        copilotSessionId: '11111111-2222-3333-4444-555555555555',
        addDirs: ['/workspace/sub'],
        psIdentity: { comm: 'copilot', lstart: 'Tue Apr 28 23:45:30 2026' },
      },
      undefined,
    )

    expect(task.copilotSessionId).toBe('11111111-2222-3333-4444-555555555555')
    expect(task.addDirs).toEqual(['/workspace/sub'])
    expect(task.psIdentity).toEqual({
      comm: 'copilot',
      lstart: 'Tue Apr 28 23:45:30 2026',
    })
  })
})

describe('task registry PID-file hooks', () => {
  it('appends to PID file on spawn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-registry-'))
    tempPaths.push(dir)
    const pidFilePath = join(dir, 'orphans.pids')

    const child = Bun.spawn({ cmd: ['sleep', '30'] })
    childHandles.push(child)
    const abortController = new AbortController()

    const task = createTask(
      {
        parentSessionID: 'session-1',
        pid: child.pid,
        startedAt: Date.now(),
        status: 'running',
        args: ['-c', 'sleep 30'],
        cwd: process.cwd(),
        stdoutLineBuffer: '',
        events: [],
        child: asChildProcess(child),
        completionPromise: child.exited.then(() => undefined),
        abortController,
        pidFilePath,
      },
      undefined,
    )

    await waitUntil(
      () =>
        existsSync(pidFilePath) &&
        readFileSync(pidFilePath, 'utf-8').includes(`${child.pid}\t`),
    )

    const content = readFileSync(pidFilePath, 'utf-8')
    expect(content).toContain(`${child.pid}\t`)
    expect(task.taskId).toMatch(/^cpl_/)
  })

  it('removes from PID file on terminal transition', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-registry-'))
    tempPaths.push(dir)
    const pidFilePath = join(dir, 'orphans.pids')

    const child = Bun.spawn({ cmd: ['sleep', '30'] })
    childHandles.push(child)
    const abortController = new AbortController()

    const task = createTask(
      {
        parentSessionID: 'session-1',
        pid: child.pid,
        startedAt: Date.now(),
        status: 'running',
        args: ['-c', 'sleep 30'],
        cwd: process.cwd(),
        stdoutLineBuffer: '',
        events: [],
        child: asChildProcess(child),
        completionPromise: child.exited.then(() => undefined),
        abortController,
        pidFilePath,
      },
      undefined,
    )

    await waitUntil(
      () =>
        existsSync(pidFilePath) &&
        readFileSync(pidFilePath, 'utf-8').includes(`${child.pid}\t`),
    )
    expect(readFileSync(pidFilePath, 'utf-8')).toContain(`${child.pid}\t`)

    setStatus(task, 'cancelled', { pidFilePath })

    await waitUntil(() => !existsSync(pidFilePath))
    expect(() => readFileSync(pidFilePath, 'utf-8')).toThrow()
  })

  it('does not append to the PID file after a terminal transition wins the spawn race', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-registry-'))
    tempPaths.push(dir)
    const pidFilePath = join(dir, 'orphans.pids')

    const child = Bun.spawn({ cmd: ['sleep', '30'] })
    childHandles.push(child)
    const abortController = new AbortController()

    const task = createTask(
      {
        parentSessionID: 'session-fast-terminal',
        pid: child.pid,
        startedAt: Date.now(),
        status: 'running',
        args: ['-c', 'sleep 30'],
        cwd: process.cwd(),
        stdoutLineBuffer: '',
        events: [],
        child: asChildProcess(child),
        completionPromise: child.exited.then(() => undefined),
        abortController,
        pidFilePath,
      },
      undefined,
    )

    setStatus(task, 'complete', { pidFilePath })

    const staleEntryAppeared = await waitUntil(
      () =>
        existsSync(pidFilePath) &&
        readFileSync(pidFilePath, 'utf-8').includes(`${child.pid}\t`),
      { timeoutMs: 300, intervalMs: 25 },
    )

    expect(staleEntryAppeared).toBe(false)
  })

  it('skips PID-file work when pid <= 0', async () => {
    // Given a task with pid === 0 (sentinel for "no subprocess yet").
    // The createTask guard `task.pid > 0 && pidFilePath` must short-circuit
    // before any getPidIdentity / appendPidEntry side effect.
    const dir = mkdtempSync(join(tmpdir(), 'task-registry-zero-pid-'))
    tempPaths.push(dir)
    const pidFilePath = join(dir, 'orphans.pids')

    const abortController = new AbortController()
    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args.join(' '))
    }

    try {
      createTask(
        {
          parentSessionID: 'session-1',
          pid: 0,
          startedAt: Date.now(),
          status: 'running',
          args: [],
          cwd: process.cwd(),
          stdoutLineBuffer: '',
          events: [],
          // Only pid is read by the guard before short-circuit, so a
          // stand-in object is sufficient for the fixture.
          child: asChildProcess({ pid: 0 }),
          completionPromise: Promise.resolve(),
          abortController,
          pidFilePath,
        },
        undefined,
      )

      // Neither the file nor a warning should exist — the guard skipped
      // the entire async block.
      expect(() => readFileSync(pidFilePath, 'utf-8')).toThrow()
      expect(warnings).toHaveLength(0)
    } finally {
      console.warn = originalWarn
    }
  })

  it('skips PID-file work when pidFilePath is undefined', async () => {
    // Given a task with pid > 0 but no pidFilePath. The guard should
    // short-circuit before getPidIdentity runs; if the guard regresses,
    // the ghost PID below drives the observable null-lookup warning.
    const ghostPid = 4_194_305
    const abortController = new AbortController()

    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args.join(' '))
    }

    try {
      createTask(
        {
          parentSessionID: 'session-1',
          pid: ghostPid,
          startedAt: Date.now(),
          status: 'running',
          args: ['-c', 'sleep 30'],
          cwd: process.cwd(),
          stdoutLineBuffer: '',
          events: [],
          child: asChildProcess({ pid: ghostPid }),
          completionPromise: Promise.resolve(),
          abortController,
          // Intentionally no pidFilePath
        },
        undefined,
      )

      const settledWithoutWarning = await waitUntil(() => warnings.length > 0, {
        timeoutMs: 200,
        intervalMs: 25,
      })

      expect(settledWithoutWarning).toBe(false)
      expect(warnings).toHaveLength(0)
      expect(
        warnings.some((warning) =>
          warning.includes('[task-registry] ps lookup returned null'),
        ),
      ).toBe(false)
    } finally {
      console.warn = originalWarn
    }
  })

  it('silently swallows appendPidEntry failures when pidFilePath parent is unwritable', async () => {
    // Regression test for the `.catch(() => {})` on the appendPidEntry call
    // chain. If appendPidEntry's serializeWrite chain throws (e.g., EACCES
    // when the parent directory is read-only), the failure must not
    // propagate to the caller and must not crash the registry.
    if (process.platform === 'win32') {
      return
    }
    if (process.getuid?.() === 0) {
      // Root bypasses chmod permission checks; the EACCES never fires.
      return
    }

    const parent = mkdtempSync(join(tmpdir(), 'task-registry-readonly-'))
    tempPaths.push(parent)
    // Create the file path inside an unwritable directory; appendPidEntry's
    // mkdir(dirname, ...) will throw EACCES.
    const readonlyDir = join(parent, 'locked')
    mkdirSync(readonlyDir)
    chmodSync(readonlyDir, 0o500)
    const pidFilePath = join(readonlyDir, 'subdir', 'orphans.pids')

    const child = Bun.spawn({ cmd: ['sleep', '30'] })
    childHandles.push(child)
    const abortController = new AbortController()

    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args.join(' '))
    }

    try {
      // The append failure happens asynchronously inside the .then chain;
      // the test passes if no unhandled rejection escapes and createTask
      // returns normally.
      const task = createTask(
        {
          parentSessionID: 'session-1',
          pid: child.pid,
          startedAt: Date.now(),
          status: 'running',
          args: ['-c', 'sleep 30'],
          cwd: process.cwd(),
          stdoutLineBuffer: '',
          events: [],
          child: asChildProcess(child),
          completionPromise: child.exited.then(() => undefined),
          abortController,
          pidFilePath,
        },
        undefined,
      )

      await waitUntil(
        () =>
          warnings.length > 0 ||
          (() => {
            try {
              readFileSync(pidFilePath, 'utf-8')
              return true
            } catch {
              return false
            }
          })(),
      )

      // Task is still registered (createTask returned successfully).
      expect(task.taskId).toMatch(/^cpl_/)

      // The PID file was not created (the append failed).
      expect(() => readFileSync(pidFilePath, 'utf-8')).toThrow()
    } finally {
      console.warn = originalWarn
      // Restore writable mode so afterEach's rmSync can clean up.
      try {
        chmodSync(readonlyDir, 0o700)
      } catch {
        // best-effort
      }
    }
  })

  it('warns and skips append when ps lookup returns null', async () => {
    // Use a never-existed PID so getPidIdentity returns null.
    // PIDs above 2^22 are guaranteed unused on Linux/macOS (kernel pid_max).
    const ghostPid = 4_194_305

    const dir = mkdtempSync(join(tmpdir(), 'task-registry-'))
    tempPaths.push(dir)
    const pidFilePath = join(dir, 'orphans.pids')

    const abortController = new AbortController()
    // Capture console.warn output so we can assert the warning fires.
    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args.join(' '))
    }

    try {
      createTask(
        {
          parentSessionID: 'session-1',
          pid: ghostPid,
          startedAt: Date.now(),
          status: 'running',
          args: ['-c', 'sleep 30'],
          cwd: process.cwd(),
          stdoutLineBuffer: '',
          events: [],
          // Double-cast through unknown: this fixture intentionally only sets
          // pid because the silent-skip path under test exits before any other
          // child property is read.
          child: asChildProcess({ pid: ghostPid }),
          completionPromise: Promise.resolve(),
          abortController,
          pidFilePath,
        },
        undefined,
      )

      const warningObserved = await waitUntil(() =>
        warnings.some((warning) =>
          warning.includes(
            `[copilot-delegate] ps lookup returned null for pid ${ghostPid}`,
          ),
        ),
      )

      // PID file should not have been created — neither comm nor lstart resolved.
      expect(() => readFileSync(pidFilePath, 'utf-8')).toThrow()

      // The silent-skip warning must be observable.
      expect(warningObserved).toBe(true)
      const matched = warnings.find((w) =>
        w.includes(
          `[copilot-delegate] ps lookup returned null for pid ${ghostPid}`,
        ),
      )
      expect(matched).toBeTruthy()
    } finally {
      console.warn = originalWarn
    }
  })
})
