import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Drives scripts/probe-copilot-cli.sh against a fake `copilot` on PATH. No network,
 * no spend: the fake follows a per-launch queue of behaviors, and the tests assert
 * which launches the script made and how it stopped. Gate files, not sleeps, decide
 * the fake's behavior; the only elapsed time is the script's own (1 s) probe timeout.
 */

const scriptPath = join(
  import.meta.dir,
  '..',
  'scripts',
  'probe-copilot-cli.sh',
)
const haveTools = Boolean(
  Bun.which('jq') && Bun.which('python3') && Bun.which('bash'),
)

const FAKE_COPILOT = String.raw`#!/usr/bin/env bash
D="$(cd "$(dirname "$0")" && pwd)"
tok=unset
if [ -n "\${COPILOT_GITHUB_TOKEN:-}" ]; then
  tok=set
  [ "$COPILOT_GITHUB_TOKEN" = "invalid-probe-token" ] && tok=override
fi
for a in "$@"; do
  if [ "$a" = "--version" ]; then
    echo "version token=$tok" >>"$D/launches.log"
    echo "GitHub Copilot CLI $(cat "$D/version" 2>/dev/null || echo 1.0.116)."
    echo "Run 'copilot update' to check for updates."
    exit 0
  fi
done

n=$(( $(grep -c '^launch' "$D/launches.log" 2>/dev/null || true) + 1 ))
usage=""; sid=""; cap=""; prev=""
for a in "$@"; do
  case "$prev" in
    --usage-output-file) usage="$a" ;;
    --session-id) sid="$a" ;;
    --max-ai-credits) cap="$a" ;;
  esac
  case "$a" in --resume=*) sid="\${a#--resume=}" ;; esac
  prev="$a"
done
[ -n "$sid" ] || sid="00000000-0000-4000-8000-$(printf '%012d' "$n")"
echo "launch n=$n token=$tok auto=\${COPILOT_AUTO_UPDATE:-} cap=$cap" >>"$D/launches.log"

mode=ok
if [ -s "$D/queue" ]; then
  mode="$(head -n 1 "$D/queue")"
  tail -n +2 "$D/queue" >"$D/queue.next" && mv "$D/queue.next" "$D/queue"
fi

session() {
  mkdir -p "$COPILOT_HOME/session-state/$sid"
  echo "id: $sid" >"$COPILOT_HOME/session-state/$sid/workspace.yaml"
  echo '{"type":"session.start"}' >"$COPILOT_HOME/session-state/$sid/events.jsonl"
}
emit_call() {
  echo '{"type":"session.start","data":{"sessionId":"'"$sid"'"}}'
  echo '{"type":"assistant.message","data":{"content":"OK"}}'
}
result() { echo '{"type":"result","sessionId":"'"$sid"'","exitCode":'"$1"',"usage":{}}'; }
report() { [ -n "$usage" ] && printf '%s\n' "$1" >"$usage"; }

case "$mode" in
  ok)
    session; emit_call; result 0
    report '{"totalPremiumRequestCost":0.25,"totalUserRequests":1,"totalNanoAiu":2000000000,"aiCreditsStatus":"complete","modelMetrics":{"m":{}}}'
    ;;
  premium-only)
    session; emit_call; result 0
    report '{"totalPremiumRequestCost":0.25,"totalUserRequests":1,"totalNanoAiu":0,"aiCreditsStatus":"unavailable","modelMetrics":{"m":{}}}'
    ;;
  partial)
    session; emit_call; result 0
    report '{"totalPremiumRequestCost":0.25,"totalUserRequests":1,"totalNanoAiu":1000000000,"aiCreditsStatus":"partial","modelMetrics":{"m":{}}}'
    ;;
  no-premium)
    session; emit_call; result 0
    report '{"totalUserRequests":1,"totalNanoAiu":2000000000,"aiCreditsStatus":"complete","modelMetrics":{"m":{}}}'
    ;;
  zero-report)
    result 1
    report '{"totalPremiumRequestCost":0,"totalUserRequests":0,"totalNanoAiu":0,"modelMetrics":{}}'
    exit 1
    ;;
  noreport)
    session; emit_call; result 0
    ;;
  preflight)
    echo "--attachment file not found: /nowhere" >&2
    exit 1
    ;;
  silent-fail)
    exit 1
    ;;
  preflight-with-session)
    session
    echo "--attachment file not found: /nowhere" >&2
    exit 1
    ;;
  hang)
    session; emit_call
    : >"$D/hang.started"
    i=0
    while [ ! -e "$D/release" ] && [ "$i" -lt 600 ]; do sleep 0.05; i=$((i + 1)); done
    ;;
  tool-then-term)
    session; emit_call
    echo '{"type":"tool.execution_start","data":{"toolName":"bash"}}'
    trap 'exit 143' TERM
    : >"$D/tool.started"
    i=0
    while [ ! -e "$D/release" ] && [ "$i" -lt 600 ]; do sleep 0.05; i=$((i + 1)); done
    ;;
esac
exit 0
`

type Run = {
  code: number
  stderr: string
  launches: string[]
  versionChecks: string[]
  rootEntries: string[]
}

let tmp = ''
let bin = ''
let root = ''

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'probe-script-'))
  bin = join(tmp, 'bin')
  root = join(tmp, 'root')
  mkdirSync(bin)
  writeFileSync(join(bin, 'copilot'), FAKE_COPILOT.replaceAll('\\${', '${'))
  chmodSync(join(bin, 'copilot'), 0o755)
})

afterEach(() => {
  // Let any gated fake exit even if a test failed before the script killed it.
  if (existsSync(bin)) writeFileSync(join(bin, 'release'), '')
  rmSync(tmp, { recursive: true, force: true })
})

function logLines(file: string): string[] {
  const path = join(bin, file)
  return existsSync(path)
    ? readFileSync(path, 'utf8').split('\n').filter(Boolean)
    : []
}

async function runScript(
  args: string[],
  opts: {
    queue?: string[]
    version?: string
    env?: Record<string, string>
  } = {},
): Promise<Run> {
  if (opts.queue)
    writeFileSync(join(bin, 'queue'), `${opts.queue.join('\n')}\n`)
  if (opts.version) writeFileSync(join(bin, 'version'), opts.version)
  const proc = Bun.spawn(['bash', scriptPath, 'run', ...args], {
    env: {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      HOME: tmp,
      COPILOT_GITHUB_TOKEN: 'fake-token-for-tests',
      PROBE_ROOT: root,
      PROBE_POLL_S: '0.05',
      PROBE_TIMEOUT: '1',
      TIMEOUT_TERM_GRACE: '1',
      SIGTERM_DELAY: '0',
      SIGTERM_KILL_AFTER: '1',
      ...opts.env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const stderr = await new Response(proc.stderr).text()
  const code = await proc.exited
  const all = logLines('launches.log')
  return {
    code,
    stderr,
    launches: all.filter((l) => l.startsWith('launch')),
    versionChecks: all.filter((l) => l.startsWith('version')),
    rootEntries: existsSync(root) ? readdirSync(root) : [],
  }
}

function ledger(run: Run): string {
  const dir = run.rootEntries.find((e) => e.startsWith('run.'))
  return dir
    ? readFileSync(join(root, dir, 'ledger', 'ledger.tsv'), 'utf8')
    : ''
}

describe.skipIf(!haveTools)('probe-copilot-cli.sh (fake copilot)', () => {
  describe('selection validation', () => {
    it('rejects an unknown probe before any launch or directory', async () => {
      const run = await runScript(['normal', 'not-a-probe'])

      expect(run.code).toBe(2)
      expect(run.stderr).toContain('unknown probe: not-a-probe')
      expect(run.launches).toEqual([])
      expect(run.versionChecks).toEqual([])
      expect(run.rootEntries).toEqual([])
    })

    it('rejects a duplicate probe before any launch or directory', async () => {
      const run = await runScript(['normal', 'resume', 'normal'])

      expect(run.code).toBe(2)
      expect(run.stderr).toContain('duplicate probe: normal')
      expect(run.launches).toEqual([])
      expect(run.versionChecks).toEqual([])
      expect(run.rootEntries).toEqual([])
    })
  })

  describe('pre-spend version check', () => {
    it('aborts on a version mismatch without launching', async () => {
      const run = await runScript(['normal'], { version: '1.0.117' })

      expect(run.code).toBe(2)
      expect(run.stderr).toContain('expected 1.0.116')
      expect(run.versionChecks).toHaveLength(1)
      expect(run.launches).toEqual([])
    })

    it('runs the check with auto-update off and without the credential, then launches with it', async () => {
      const run = await runScript(['normal'], { queue: ['ok'] })

      expect(run.code).toBe(0)
      expect(run.versionChecks).toEqual(['version token=unset'])
      expect(run.launches).toHaveLength(1)
      expect(run.launches[0]).toContain('token=set')
      expect(run.launches[0]).toContain('auto=false')
      expect(run.launches[0]).toContain('cap=30')
    })

    it('overrides the credential only for the bad-token probe', async () => {
      const run = await runScript(['error-auth', 'normal'], {
        queue: ['zero-report', 'ok'],
      })

      expect(run.code).toBe(0)
      expect(run.launches.map((l) => l.match(/token=(\w+)/)?.[1])).toEqual([
        'override',
        'set',
      ])
    })
  })

  describe('run directory', () => {
    it('allocates a unique 0700 directory per invocation and leaves siblings alone', async () => {
      mkdirSync(root, { recursive: true })
      writeFileSync(join(root, 'keep.txt'), 'x')

      const first = await runScript(['normal'], { queue: ['ok'] })
      const second = await runScript(['normal'], { queue: ['ok'] })

      expect(first.code).toBe(0)
      expect(second.code).toBe(0)
      const runs = readdirSync(root).filter((e) => e.startsWith('run.'))
      expect(runs).toHaveLength(2)
      for (const dir of runs) {
        expect(statSync(join(root, dir)).mode & 0o777).toBe(0o700)
        // The volatile COPILOT_HOME tree is gone; captured output stays.
        expect(existsSync(join(root, dir, 'vol'))).toBe(false)
        expect(existsSync(join(root, dir, 'raw', 'normal', 'exit.txt'))).toBe(
          true,
        )
      }
      expect(existsSync(join(root, 'keep.txt'))).toBe(true)
    })

    it('removes the whole run directory when raw captures are not kept', async () => {
      const run = await runScript(['normal'], {
        queue: ['ok'],
        env: { PROBE_KEEP_RAW: '0' },
      })

      expect(run.code).toBe(0)
      expect(run.rootEntries.filter((e) => e.startsWith('run.'))).toEqual([])
    })
  })

  describe('reconciliation', () => {
    it('continues after complete, premium-only and pre-flight outcomes', async () => {
      const run = await runScript(
        ['normal', 'resume', 'attach-missing', 'flag-effort'],
        { queue: ['ok', 'premium-only', 'preflight', 'ok'] },
      )

      expect(run.code).toBe(0)
      expect(run.launches).toHaveLength(4)
      const rows = ledger(run)
      expect(rows).toContain('reconciled(ok-credits-complete)')
      expect(rows).toContain('reconciled(ok-premium-only)')
      expect(rows).toContain('reconciled(pre-flight-rejection)')
    })
  })

  describe('stopping on unreconciled spend', () => {
    it('stops after an incomplete report (status partial)', async () => {
      const run = await runScript(['normal', 'resume'], { queue: ['partial'] })

      expect(run.code).toBe(20)
      expect(run.launches).toHaveLength(1)
      expect(run.stderr).toContain('STOP: probe normal')
      expect(ledger(run)).toContain(
        'UNRECONCILED(incomplete:ai-credits-status=partial)',
      )
    })

    it('stops after a report with no premium-request total', async () => {
      const run = await runScript(['normal', 'resume'], {
        queue: ['no-premium'],
      })

      expect(run.code).toBe(20)
      expect(run.launches).toHaveLength(1)
      expect(ledger(run)).toContain('no-premium-request-total')
    })

    it('does not treat a silent exit 1 as a pre-flight rejection', async () => {
      const run = await runScript(['normal', 'resume'], {
        queue: ['silent-fail'],
      })

      expect(run.code).toBe(20)
      expect(run.launches).toHaveLength(1)
      expect(ledger(run)).toContain('UNRECONCILED(no-report,exit=1')
    })

    it('does not treat a rejection message as pre-flight when a session was started', async () => {
      const run = await runScript(['normal', 'resume'], {
        queue: ['preflight-with-session'],
      })

      expect(run.code).toBe(20)
      expect(run.launches).toHaveLength(1)
    })

    it('stops after a timeout with no usable report', async () => {
      const run = await runScript(['normal', 'resume'], { queue: ['hang'] })

      expect(existsSync(join(bin, 'hang.started'))).toBe(true)
      expect(run.code).toBe(20)
      expect(run.launches).toHaveLength(1)
      expect(ledger(run)).toContain('timed_out=1')
    })

    it('stops after a run that wrote no report despite a model call', async () => {
      const run = await runScript(['normal', 'resume'], { queue: ['noreport'] })

      expect(run.code).toBe(20)
      expect(run.launches).toHaveLength(1)
    })

    it('keeps the stop status through the SIGTERM wrapper', async () => {
      const run = await runScript(['sigterm', 'normal'], {
        queue: ['tool-then-term'],
      })

      expect(existsSync(join(bin, 'tool.started'))).toBe(true)
      expect(run.code).toBe(20)
      expect(run.launches).toHaveLength(1)
      expect(run.stderr).toContain('STOP: probe sigterm')
    })

    it('keeps the stop status through the session-id wrapper', async () => {
      const run = await runScript(
        ['session-id-fresh', 'session-id-existing', 'normal'],
        { queue: ['ok', 'noreport'] },
      )

      expect(run.code).toBe(20)
      expect(run.launches).toHaveLength(2)
      expect(run.stderr).toContain('STOP: probe session-id-existing')
    })

    it('keeps the stop status through the bad-token wrapper', async () => {
      const run = await runScript(['error-auth', 'normal'], {
        queue: ['noreport'],
      })

      expect(run.code).toBe(20)
      expect(run.launches).toHaveLength(1)
      expect(run.launches[0]).toContain('token=override')
      expect(run.stderr).toContain('STOP: probe error-auth')
    })
  })
})
