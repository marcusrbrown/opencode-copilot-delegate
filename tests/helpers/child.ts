/**
 * Child-process stand-ins for registry tests.
 *
 * `TaskState.child` is a Node `ChildProcess` because `subprocess.ts` spawns
 * with `node:child_process`. Registry and process-core tests only need a live
 * pid, so they spawn a cheap `Bun.spawn` sleeper (or a bare `{ pid }` ghost)
 * and view it as a `ChildProcess` here. This is the one place that cast lives;
 * nothing under test reads anything from `child` beyond `pid`.
 */

import type { ChildProcess } from 'node:child_process'

export function asChildProcess(stub: { pid: number }): ChildProcess {
  return stub as unknown as ChildProcess
}
