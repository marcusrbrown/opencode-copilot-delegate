#!/usr/bin/env bash
# Live probes of the Copilot CLI for the cost-and-controls plan (Unit 1).
#
# What it does
#   Runs a fixed sequence of tiny `copilot -p` runs against ONE pinned CLI binary,
#   each with `--max-ai-credits 30`, a hard timeout and an owner-only usage file,
#   and records exit code, stderr, JSONL stdout, the usage report and the session
#   state it left behind. Raw captures go to a fresh 0700 directory
#   $PROBE_ROOT/run.XXXXXX (outside the repo; they hold session IDs, paths and
#   prompts). Use the `scrub` subcommand to turn them into committed fixtures (see
#   scripts/probe-scrub.ts for the standard).
#
# Spend rules (best effort; Copilot has no hard spend limit)
#   * Total budget BUDGET (default 300 AI credits). A probe launches only if
#     spent + LAUNCH_MARGIN (default 60) <= BUDGET: 30 credits of cap plus 30 of
#     soft-cap overshoot. A premium-request ceiling (PR_BUDGET, PR_MARGIN) applies
#     too, because accounts on premium-request billing report 0 AI credits.
#   * A probe counts as reconciled in exactly two cases:
#       1. It wrote a usage report whose totals are present and numeric:
#            - credits count only when aiCreditsStatus is "complete";
#            - "unavailable" with 0 nano-AIU is a premium-request-only report;
#            - a report with no status and empty modelMetrics is a no-call report
#              (and stdout/session logs must agree that no model call happened);
#            - premium requests must be present; they are never defaulted to 0;
#            - any other status (e.g. "partial") is incomplete.
#       2. It wrote no report and is positively a pre-flight rejection: exit 1,
#          a known rejection message on stderr, empty stdout, no events.jsonl.
#     Everything else (timeout or kill without a usable report, incomplete report,
#     missing or unreadable logs) is UNRECONCILED and stops the whole run with
#     exit code 20 before the next paid launch.
#   * For a probe that resumes a session, only the increase over the previous
#     report for that session counts.
#
# Credentials
#   COPILOT_GITHUB_TOKEN must be set in the environment of THIS process only, e.g.
#     COPILOT_GITHUB_TOKEN="$(gh auth token)" bash scripts/probe-copilot-cli.sh run
#   The script moves it into a shell variable that is never exported and unsets
#   the environment copy at startup, so setup helpers and the version check never
#   see it. It is injected only into the environment of an authenticated copilot
#   launch (not argv, not a file). The child gets an allow-listed environment and
#   an isolated COPILOT_HOME, COPILOT_CACHE_HOME and HOME, deleted on exit by a
#   trap. The script never enables xtrace and never prints its environment.
#
# Usage
#   scripts/probe-copilot-cli.sh run [probe ...]   run all probes, or the named ones
#   scripts/probe-copilot-cli.sh list              print probe names in order
#   scripts/probe-copilot-cli.sh scrub jsonl|usage IN OUT   scrub one capture into a fixture
#   The selection is validated before anything launches: unknown or duplicate names fail.
#
# Environment
#   COPILOT_BIN        copilot executable (default: copilot on PATH)
#   PROBE_ROOT         parent of run directories (default: ${TMPDIR:-/tmp}/copilot-probes)
#   PROBE_MODEL        cheap model for every probe except cap-stop
#   PROBE_CAP_MODEL    model for the cap-stop probe (must be able to spend ~30 credits)
#   EXPECTED_COPILOT_VERSION  version the pre-spend check requires (default 1.0.116)
#   PROBE_KEEP_RAW     0 removes the whole run directory on exit (default 1: keep raw captures)
#   BUDGET, LAUNCH_MARGIN, PR_BUDGET, PR_MARGIN, PROBE_TIMEOUT (seconds, default 180),
#   CAP_TIMEOUT (default 600), VERSION_TIMEOUT (default 30)
#   Test knobs: PROBE_POLL_S (0.2), TIMEOUT_TERM_GRACE (3), SIGTERM_DELAY (2), SIGTERM_KILL_AFTER (2)

set -u -o pipefail
# Never trace: the environment holds a credential.
set +x

# Take the credential out of the environment before anything else runs.
PROBE_TOKEN="${COPILOT_GITHUB_TOKEN:-}"
unset COPILOT_GITHUB_TOKEN

BUDGET="${BUDGET:-300}"
LAUNCH_MARGIN="${LAUNCH_MARGIN:-60}"
PROBE_TIMEOUT="${PROBE_TIMEOUT:-180}"
CAP_TIMEOUT="${CAP_TIMEOUT:-600}"
VERSION_TIMEOUT="${VERSION_TIMEOUT:-30}"
PROBE_POLL_S="${PROBE_POLL_S:-0.2}"
TIMEOUT_TERM_GRACE="${TIMEOUT_TERM_GRACE:-3}"
SIGTERM_DELAY="${SIGTERM_DELAY:-2}"
SIGTERM_KILL_AFTER="${SIGTERM_KILL_AFTER:-2}"
PER_PROBE_CAP=30
# The account probed on 2026-11-30 bills by premium request: AI credits read 0 in
# every report. A premium-request ceiling stands in so spend stays bounded.
PR_BUDGET="${PR_BUDGET:-10}"
PR_MARGIN="${PR_MARGIN:-2}"
COPILOT_BIN="${COPILOT_BIN:-copilot}"
PROBE_ROOT="${PROBE_ROOT:-${TMPDIR:-/tmp}/copilot-probes}"
PROBE_MODEL="${PROBE_MODEL:-mai-code-1.1-flash}"
PROBE_CAP_MODEL="${PROBE_CAP_MODEL:-claude-sonnet-5}"
EXPECTED_COPILOT_VERSION="${EXPECTED_COPILOT_VERSION:-1.0.116}"
PROBE_KEEP_RAW="${PROBE_KEEP_RAW:-1}"

ALL_PROBES="normal resume session-id-fresh session-id-existing session-id-unknown attach-text attach-image attach-pdf attach-resume attach-many attach-missing attach-oversize attach-large cap-stop sigterm error-model error-auth resume-after-error resume-after-preflight resume-unknown effort-high effort-bogus flag-effort flag-no-remote"

# Known pre-flight rejection messages (stderr lines). A run with no usage report is
# only treated as spend-free when it exits 1 with one of these and nothing else happened.
PREFLIGHT_RE="^(--attachment file (type not supported|not found|is not a valid image)|error: invalid value '.*' for '--reasoning-effort|error: --no-remote was removed|Error: No session, task, or name matched)"

die() {
  printf 'probe: %s\n' "$*" >&2
  exit 2
}

log() {
  printf '[probe] %s\n' "$*" >&2
}

# ---------------------------------------------------------------------------
# scrub subcommand (no credentials, no copilot)
# ---------------------------------------------------------------------------

scrub_main() {
  local kind="${1:-}" in="${2:-}" out="${3:-}"
  [ -n "$kind" ] && [ -n "$in" ] && [ -n "$out" ] || die "usage: scrub jsonl|usage IN OUT"
  [ -f "$in" ] || die "no such file: $in"
  command -v bun >/dev/null 2>&1 || die "scrub needs bun"
  bun run "$(dirname "$0")/probe-scrub.ts" "$kind" "$in" "$out"
}

# ---------------------------------------------------------------------------
# run subcommand
# ---------------------------------------------------------------------------

RUN_DIR=""
VOL_DIR=""
RAW=""
LEDGER=""
SPENT="0"
SPENT_PR="0"
CHILD_PID=""
LAUNCHES=0
LAUNCH_AUTH=0
PROBE_TOKEN_OVERRIDE=""
PROBE_AUTO_UPDATE=false
RB_TIMED_OUT=0

if stat --version >/dev/null 2>&1; then STAT_GNU=1; else STAT_GNU=0; fi

# Remove a directory this invocation created, and nothing else.
safe_rm_run_path() {
  local path="$1"
  [ -n "$path" ] && [ -d "$path" ] && [ ! -L "$path" ] || return 0
  case "$path" in
    "$PROBE_ROOT"/run.*) rm -rf "$path" ;;
  esac
}

cleanup() {
  local rc=$?
  trap - EXIT INT TERM HUP
  if [ -n "$CHILD_PID" ] && kill -0 "$CHILD_PID" 2>/dev/null; then
    kill -KILL -- "-$CHILD_PID" 2>/dev/null || true
  fi
  # Volatile dirs hold COPILOT_HOME (session state, possibly credentials) and the cache.
  if [ -n "$VOL_DIR" ]; then
    case "$VOL_DIR" in "$RUN_DIR"/vol) rm -rf "$VOL_DIR" ;; esac
  fi
  # Nothing captured, or the caller asked for no raw output: remove the run directory too.
  if [ "$PROBE_KEEP_RAW" = "0" ] || [ "$LAUNCHES" -eq 0 ]; then
    safe_rm_run_path "$RUN_DIR"
  fi
  exit "$rc"
}

fnum() { # format a float
  awk -v n="$1" 'BEGIN { printf "%.6f", n }'
}

fadd() {
  awk -v a="$1" -v b="$2" 'BEGIN { printf "%.6f", a + b }'
}

can_launch() {
  awk -v s="$SPENT" -v m="$LAUNCH_MARGIN" -v b="$BUDGET" \
    -v p="$SPENT_PR" -v pm="$PR_MARGIN" -v pb="$PR_BUDGET" \
    'BEGIN { exit !(s + m <= b && p + pm <= pb) }'
}

# Increase over the previous report of the same session (reports are assumed
# session-cumulative on resume); a report below the previous one is counted whole.
# $1 cumkey ('-' = none), $2 kind, $3 report value.
cum_delta() {
  local key="$1" kind="$2" r="$3" prev="0" f=""
  if [ "$key" = "-" ]; then
    printf '%s' "$r"
    return
  fi
  f="$LEDGER/cum-$kind-$key"
  [ -f "$f" ] && prev="$(cat "$f")"
  if awk -v r="$r" -v p="$prev" 'BEGIN { exit !(r >= p) }'; then
    awk -v r="$r" -v p="$prev" 'BEGIN { printf "%.6f", r - p }'
    printf '%s\n' "$r" >"$f"
  else
    printf '%s' "$r"
  fi
}

file_stat() { # mode inode size, portable
  if [ "$STAT_GNU" -eq 1 ]; then
    stat -c '%a %i %s' "$1"
  else
    stat -f '%Lp %i %z' "$1"
  fi
}

file_size() {
  if [ "$STAT_GNU" -eq 1 ]; then stat -c '%s' "$1"; else stat -f '%z' "$1"; fi
}

list_tree() { # name and size of entries up to depth 2
  (cd "$1" && find . -maxdepth 2 -print | sort | while IFS= read -r entry; do
    printf '%s %s\n' "$entry" "$(file_size "$entry")"
  done)
}

# Run copilot in a scrubbed environment. Called inside a background subshell.
# The credential is injected here, and only when LAUNCH_AUTH=1 (an authenticated
# launch); setup helpers and the version check run with LAUNCH_AUTH=0.
exec_child() {
  local v bin="$COPILOT_BIN" vol="$VOL_DIR" autoupd="$PROBE_AUTO_UPDATE" token=""
  if [ "$LAUNCH_AUTH" -eq 1 ]; then
    token="${PROBE_TOKEN_OVERRIDE:-$PROBE_TOKEN}"
  fi
  for v in $(compgen -e); do
    case "$v" in
      PATH | LANG | LC_ALL | LC_CTYPE | TERM) ;;
      *) unset "$v" 2>/dev/null || true ;;
    esac
  done
  if [ -n "$token" ]; then
    export COPILOT_GITHUB_TOKEN="$token"
  fi
  export HOME="$vol/fakehome"
  export COPILOT_HOME="$vol/home"
  export COPILOT_CACHE_HOME="$vol/cache"
  export COPILOT_AUTO_UPDATE="$autoupd"
  export TMPDIR="$vol/tmp"
  export TERM=dumb
  export NO_COLOR=1
  cd "$vol/work" || exit 97
  exec "$bin" "$@"
}

# Run copilot (unauthenticated) with a hard timeout: SIGTERM, then SIGKILL.
# $1 timeout (s), $2 stdout file, $3 stderr file, rest: copilot args.
run_bounded() {
  local tmo="$1" out="$2" err="$3" pid deadline rc
  shift 3
  RB_TIMED_OUT=0
  set -m
  (exec_child "$@") >"$out" 2>"$err" </dev/null &
  pid=$!
  set +m
  deadline=$((SECONDS + tmo))
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      RB_TIMED_OUT=1
      kill -TERM -- "-$pid" 2>/dev/null || true
      sleep "$TIMEOUT_TERM_GRACE"
      kill -KILL -- "-$pid" 2>/dev/null || true
      break
    fi
    sleep "$PROBE_POLL_S"
  done
  wait "$pid" 2>/dev/null
  rc=$?
  kill -KILL -- "-$pid" 2>/dev/null || true
  return "$rc"
}

session_dirs() {
  if [ -d "$VOL_DIR/home/session-state" ]; then
    (cd "$VOL_DIR/home/session-state" && find . -mindepth 1 -maxdepth 1 -type d | sed 's#^\./##' | sort)
  fi
}

# Parse the result event's sessionId out of possibly malformed JSONL.
result_session_id() {
  jq -R -r 'fromjson? | select(.type == "result") | .sessionId // empty' "$1" 2>/dev/null | tail -n 1
}

# True if stdout or any copied session event log shows a model call.
has_model_call() {
  local f
  for f in "$1/stdout.jsonl" "$1"/session-events.*.jsonl; do
    [ -f "$f" ] || continue
    if jq -R -e -n '[inputs | fromjson? | select(.type == "assistant.turn_start" or .type == "assistant.message" or .type == "session.usage_record")] | length > 0' "$f" >/dev/null 2>&1; then
      return 0
    fi
  done
  return 1
}

# Classify a usage report. Prints one of:
#   ok-credits-complete | ok-premium-only | ok-no-calls | incomplete:<why>
classify_report() {
  jq -r '
    def num: type == "number" and . >= 0 and . < 1e15;
    (.aiCreditsStatus // "absent") as $st
    | if type != "object" then "incomplete:not-an-object"
      elif (.totalPremiumRequestCost | num | not) then "incomplete:no-premium-request-total"
      elif (.totalNanoAiu | num | not) then "incomplete:no-credit-total"
      elif $st == "complete" then "ok-credits-complete"
      elif ($st == "unavailable" and .totalNanoAiu == 0) then "ok-premium-only"
      elif ($st == "absent" and .totalNanoAiu == 0 and .totalPremiumRequestCost == 0
            and ((.modelMetrics // null) | type == "object" and length == 0)) then "ok-no-calls"
      else "incomplete:ai-credits-status=" + $st end
  ' "$1" 2>/dev/null
}

# A run with no usage report is spend-free only if it is positively a pre-flight
# rejection: exit 1, not timed out, empty stdout, a known rejection message on
# stderr, and no events.jsonl in any session directory it created or targeted.
# $1 out dir, $2 exit code, $3 timed_out
is_preflight_rejection() {
  local out="$1" code="$2" timed_out="$3" d
  [ "$code" -eq 1 ] && [ "$timed_out" -eq 0 ] || return 1
  [ -r "$out/stdout.jsonl" ] && [ ! -s "$out/stdout.jsonl" ] || return 1
  [ -r "$out/stderr.txt" ] && grep -qE "$PREFLIGHT_RE" "$out/stderr.txt" || return 1
  ls "$out"/session-events.*.jsonl >/dev/null 2>&1 && return 1
  for d in $(sed -n '/^new_dirs:/,$p' "$out/session-state.txt" 2>/dev/null | sed 1d) ${REQUESTED_SID:-}; do
    [ -e "$VOL_DIR/home/session-state/$d/events.jsonl" ] && return 1
  done
  return 0
}

# Wrapper state is reset here, after the probe returns, so a wrapper's own
# `return` can never swallow the probe's status.
reset_probe_state() {
  PROBE_HOOK=""
  PROBE_TOKEN_OVERRIDE=""
  REQUESTED_SID=""
  SIG_NOTE=""
  SIG_KILLED=""
  SIG_PHASE=0
  LAUNCH_AUTH=0
}

# $1 name, $2 timeout, $3 cumkey ('-' for none), $4 usage mode, rest: copilot args
# usage mode: precreated (0600 empty file) | absent (path only) | none
# Returns 0 when reconciled (or skipped), 20 when spend is unreconciled.
run_probe() {
  run_probe_inner "$@"
  local rc=$?
  reset_probe_state
  return "$rc"
}

run_probe_inner() {
  local name="$1" tmo="$2" cumkey="$3" umode="$4"
  shift 4
  local out="$RAW/$name" ufile="" before_dirs after_dirs
  mkdir -p "$out"

  if ! can_launch; then
    log "SKIP $name: spent=$SPENT cr / $SPENT_PR pr; launch rule not met"
    printf '%s\tSKIPPED\t-\t-\t-\tbudget\t-\n' "$name" >>"$LEDGER/ledger.tsv"
    return 0
  fi

  local args=("$@" --output-format json -s --allow-all-tools --no-ask-user --no-auto-update
    --max-ai-credits "$PER_PROBE_CAP" --secret-env-vars=COPILOT_GITHUB_TOKEN --sync-session=off)
  case "$umode" in
    precreated)
      ufile="$VOL_DIR/usage/$name.json"
      (umask 077 && : >"$ufile") || die "cannot reserve usage file"
      chmod 600 "$ufile"
      args+=(--usage-output-file "$ufile")
      ;;
    absent)
      ufile="$VOL_DIR/usage/$name.json"
      rm -f "$ufile"
      args+=(--usage-output-file "$ufile")
      ;;
    none) ;;
  esac
  if [ -n "$ufile" ] && [ -e "$ufile" ]; then
    file_stat "$ufile" >"$out/usage-stat-before.txt"
  else
    printf 'absent\n' >"$out/usage-stat-before.txt"
  fi

  # Record argv (the credential is in the environment, never in argv).
  printf '%s\n' "${args[@]}" >"$out/argv.txt"
  before_dirs="$(session_dirs)"

  log "LAUNCH $name (spent=$SPENT cr / $SPENT_PR pr, timeout=${tmo}s)"
  LAUNCHES=$((LAUNCHES + 1))
  local start=$SECONDS
  LAUNCH_AUTH=1
  set -m
  (exec_child "${args[@]}") >"$out/stdout.jsonl" 2>"$out/stderr.txt" </dev/null &
  CHILD_PID=$!
  set +m
  LAUNCH_AUTH=0

  local timed_out=0 signalled="" killed_after_term=0 deadline=$((SECONDS + tmo))
  SIG_PHASE=0
  while kill -0 "$CHILD_PID" 2>/dev/null; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      timed_out=1
      kill -TERM -- "-$CHILD_PID" 2>/dev/null || true
      sleep "$TIMEOUT_TERM_GRACE"
      if kill -0 "$CHILD_PID" 2>/dev/null; then
        kill -KILL -- "-$CHILD_PID" 2>/dev/null || true
        killed_after_term=1
      fi
      break
    fi
    if [ -n "${PROBE_HOOK:-}" ]; then
      "$PROBE_HOOK" "$out" "$CHILD_PID"
    fi
    sleep "$PROBE_POLL_S"
  done
  local exit_code
  wait "$CHILD_PID" 2>/dev/null
  exit_code=$?
  # Reap anything left in the group (e.g. a sleeping tool process).
  kill -KILL -- "-$CHILD_PID" 2>/dev/null || true
  CHILD_PID=""
  local duration=$((SECONDS - start))
  [ -n "${SIG_NOTE:-}" ] && signalled="$SIG_NOTE"
  killed_after_term="${SIG_KILLED:-$killed_after_term}"

  printf '%s\n' "$exit_code" >"$out/exit.txt"

  # Usage file facts.
  local usage_written=0 usage_size=0
  if [ -n "$ufile" ] && [ -e "$ufile" ]; then
    file_stat "$ufile" >"$out/usage-stat-after.txt"
    usage_size="$(file_size "$ufile")"
    if [ "$usage_size" -gt 0 ]; then
      usage_written=1
      cp "$ufile" "$out/usage.json"
    fi
  else
    printf 'absent\n' >"$out/usage-stat-after.txt"
  fi

  # Session state facts.
  after_dirs="$(session_dirs)"
  local sid
  sid="$(result_session_id "$out/stdout.jsonl")"
  printf '%s\n' "${sid:-}" >"$out/result-session-id.txt"
  {
    printf 'dirs_before=%s\n' "$(printf '%s\n' "$before_dirs" | grep -c . || true)"
    printf 'dirs_after=%s\n' "$(printf '%s\n' "$after_dirs" | grep -c . || true)"
    printf 'new_dirs:\n'
    comm -13 <(printf '%s\n' "$before_dirs") <(printf '%s\n' "$after_dirs")
  } >"$out/session-state.txt"
  local d
  for d in $(comm -13 <(printf '%s\n' "$before_dirs") <(printf '%s\n' "$after_dirs")) ${REQUESTED_SID:-}; do
    if [ -d "$VOL_DIR/home/session-state/$d" ]; then
      {
        printf '== %s\n' "$d"
        list_tree "$VOL_DIR/home/session-state/$d"
      } >>"$out/session-state-listing.txt"
      if [ -f "$VOL_DIR/home/session-state/$d/events.jsonl" ]; then
        cp "$VOL_DIR/home/session-state/$d/events.jsonl" "$out/session-events.$d.jsonl"
      fi
    fi
  done

  # Reconcile spend (see the header for the rules). The report is the only
  # measurement; there are two units:
  #   AI credits       = totalNanoAiu / 1e9   (counted only when aiCreditsStatus=complete)
  #   premium requests = totalPremiumRequestCost (must be present in the report)
  local report="n/a" delta="unknown" status="UNRECONCILED" pr_report="n/a" pr_delta="unknown" ai_status="" class=""
  if [ ! -r "$out/stdout.jsonl" ] || [ ! -r "$out/stderr.txt" ]; then
    status="UNRECONCILED(unreadable-logs)"
  elif [ "$usage_written" -eq 1 ]; then
    class="$(classify_report "$out/usage.json")" || class="incomplete:unparseable"
    ai_status="$(jq -r '.aiCreditsStatus // "absent"' "$out/usage.json" 2>/dev/null || printf 'unparseable')"
    case "$class" in
      ok-credits-complete)
        report="$(fnum "$(jq -r '.totalNanoAiu / 1000000000' "$out/usage.json")")"
        pr_report="$(fnum "$(jq -r '.totalPremiumRequestCost' "$out/usage.json")")"
        delta="$(cum_delta "$cumkey" credits "$report")"
        pr_delta="$(cum_delta "$cumkey" pr "$pr_report")"
        status="reconciled($class)"
        ;;
      ok-premium-only)
        report="unmetered"
        delta="0.000000"
        pr_report="$(fnum "$(jq -r '.totalPremiumRequestCost' "$out/usage.json")")"
        pr_delta="$(cum_delta "$cumkey" pr "$pr_report")"
        status="reconciled($class)"
        ;;
      ok-no-calls)
        if has_model_call "$out"; then
          status="UNRECONCILED(report-says-no-calls-but-logs-show-a-model-call)"
        else
          report="unmetered"
          delta="0.000000"
          pr_report="0.000000"
          pr_delta="0.000000"
          status="reconciled($class)"
        fi
        ;;
      *) status="UNRECONCILED($class)" ;;
    esac
  elif is_preflight_rejection "$out" "$exit_code" "$timed_out"; then
    report="none"
    delta="0.000000"
    pr_report="none"
    pr_delta="0.000000"
    status="reconciled(pre-flight-rejection)"
  else
    status="UNRECONCILED(no-report,exit=$exit_code,timed_out=$timed_out)"
  fi

  if [ "$delta" != "unknown" ] && [ "$pr_delta" != "unknown" ]; then
    SPENT="$(fadd "$SPENT" "$delta")"
    SPENT_PR="$(fadd "$SPENT_PR" "$pr_delta")"
  fi
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$name" "$report" "$delta" "$pr_report" "$pr_delta" "$status" "exit=$exit_code timed_out=$timed_out signalled=${signalled:-none} usage_written=$usage_written" >>"$LEDGER/ledger.tsv"

  jq -n \
    --arg name "$name" --arg exit "$exit_code" --argjson timed_out "$timed_out" \
    --arg duration "$duration" --arg report "$report" --arg delta "$delta" --arg status "$status" \
    --arg pr_report "$pr_report" --arg pr_delta "$pr_delta" --arg ai_status "$ai_status" \
    --argjson usage_written "$usage_written" --argjson usage_size "$usage_size" \
    --arg signalled "${signalled:-}" --arg spent "$SPENT" --arg spent_pr "$SPENT_PR" --arg sid "${sid:-}" \
    '{name:$name, exit_code:($exit|tonumber), timed_out:($timed_out==1), duration_s:($duration|tonumber),
      usage_written:($usage_written==1), usage_size:$usage_size, report_credits:$report,
      delta_credits:$delta, report_premium_requests:$pr_report, delta_premium_requests:$pr_delta,
      ai_credits_status:$ai_status, status:$status, signalled:$signalled, result_session_id:$sid,
      spent_credits_after:$spent, spent_premium_requests_after:$spent_pr}' >"$out/summary.json"

  log "DONE  $name exit=$exit_code credits=$report(+$delta) premium=$pr_report(+$pr_delta) status=$status spent=$SPENT cr / $SPENT_PR pr"
  case "$status" in
    UNRECONCILED*) return 20 ;;
  esac
  return 0
}

# ---- probes ---------------------------------------------------------------

sid_of() { # session id of an earlier probe (from its result event)
  cat "$RAW/$1/result-session-id.txt" 2>/dev/null
}

new_uuid() {
  python3 -c 'import uuid; print(uuid.uuid4())'
}

make_fixtures() {
  mkdir -p "$VOL_DIR/work"
  printf 'The magic word is PINEAPPLE.\n' >"$VOL_DIR/work/probe.txt"
  python3 - "$VOL_DIR/work" <<'PY'
import struct, sys, zlib
d = sys.argv[1]

def chunk(t, data):
    c = struct.pack('>I', len(data)) + t + data
    return c + struct.pack('>I', zlib.crc32(t + data) & 0xffffffff)

def png(path, w=16, h=16, rgb=(220, 30, 30)):
    raw = b''.join(b'\x00' + bytes(rgb) * w for _ in range(h))
    ihdr = struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)
    open(path, 'wb').write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b''))

png(d + '/probe.png')
for i in range(12):
    png(d + '/many-%02d.png' % i)

# minimal one-page PDF with the magic word
objs = []
objs.append(b'<< /Type /Catalog /Pages 2 0 R >>')
objs.append(b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>')
objs.append(b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>')
stream = b'BT /F1 14 Tf 10 50 Td (The magic word is PINEAPPLE.) Tj ET'
objs.append(b'<< /Length %d >>\nstream\n' % len(stream) + stream + b'\nendstream')
objs.append(b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
out = b'%PDF-1.4\n'
offs = []
for i, o in enumerate(objs, 1):
    offs.append(len(out))
    out += b'%d 0 obj\n' % i + o + b'\nendobj\n'
xref = len(out)
out += b'xref\n0 %d\n0000000000 65535 f \n' % (len(objs) + 1)
for o in offs:
    out += b'%010d 00000 n \n' % o
out += b'trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n' % (len(objs) + 1, xref)
open(d + '/probe.pdf', 'wb').write(out)
PY
}

# ~21 MB valid PNG (incompressible pixels): is a size limit enforced? Built only when needed.
ensure_large_png() {
  [ -f "$VOL_DIR/work/large.png" ] && return 0
  python3 - "$VOL_DIR/work/large.png" <<'PY'
import os, struct, sys, zlib
w, h = 3000, 2400
rows = b''.join(b'\x00' + os.urandom(w * 3) for _ in range(h))
def chunk(t, data):
    c = struct.pack('>I', len(data)) + t + data
    return c + struct.pack('>I', zlib.crc32(t + data) & 0xffffffff)
ihdr = struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)
open(sys.argv[1], 'wb').write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(rows, 0)) + chunk(b'IEND', b''))
PY
}

# 30 MB of zeros posing as an image: shows the CLI validates content. Built only when needed.
ensure_oversize_png() {
  [ -f "$VOL_DIR/work/oversize.png" ] || head -c 30000000 /dev/zero >"$VOL_DIR/work/oversize.png"
}

# Optional per-probe poll hook state
PROBE_HOOK=""
SIG_PHASE=0
SIG_TERM_AT=0
SIG_NOTE=""
SIG_KILLED=""
REQUESTED_SID=""

sigterm_hook() { # $1 out dir, $2 pid. Mirrors the plugin: SIGTERM to the group, SIGKILL after 2s.
  local out="$1" pid="$2"
  case "$SIG_PHASE" in
    0)
      if grep -q '"tool.execution_start"' "$out/stdout.jsonl" 2>/dev/null; then
        sleep "$SIGTERM_DELAY"
        kill -TERM -- "-$pid" 2>/dev/null || true
        SIG_NOTE="SIGTERM-to-group-after-tool-start"
        SIG_PHASE=1
        SIG_TERM_AT=$SECONDS
      fi
      ;;
    1)
      if [ $((SECONDS - SIG_TERM_AT)) -ge "$SIGTERM_KILL_AFTER" ]; then
        if kill -0 "$pid" 2>/dev/null; then
          kill -KILL -- "-$pid" 2>/dev/null || true
          SIG_KILLED=1
        else
          SIG_KILLED=0
        fi
        SIG_PHASE=2
      fi
      ;;
  esac
}

probe_normal() {
  run_probe normal "$PROBE_TIMEOUT" S1 precreated -p "Reply with the word OK." --model "$PROBE_MODEL"
}
probe_resume() {
  local id
  id="$(sid_of normal)"
  [ -n "$id" ] || { log "skip resume: no session id from normal"; return 0; }
  run_probe resume "$PROBE_TIMEOUT" S1 absent -p "Reply with the word AGAIN." --resume="$id" --model "$PROBE_MODEL"
}
probe_session_id_fresh() {
  local id
  id="$(new_uuid)"
  printf '%s\n' "$id" >"$LEDGER/requested-sid-fresh"
  run_probe session-id-fresh "$PROBE_TIMEOUT" S2 absent -p "Reply with the word OK." --session-id "$id" --model "$PROBE_MODEL"
}
probe_session_id_existing() {
  local id
  id="$(sid_of session-id-fresh)"
  [ -n "$id" ] || id="$(cat "$LEDGER/requested-sid-fresh" 2>/dev/null)"
  [ -n "$id" ] || { log "skip session-id-existing: no session id"; return 0; }
  REQUESTED_SID="$id"
  run_probe session-id-existing "$PROBE_TIMEOUT" S2 absent -p "Reply with the word AGAIN." --session-id "$id" --model "$PROBE_MODEL"
}
probe_session_id_unknown() {
  # A UUID that no session ever used. Same call shape as `fresh`; recorded separately
  # to confirm the CLI neither fails closed nor treats it differently.
  local id
  id="$(new_uuid)"
  REQUESTED_SID="$id"
  run_probe session-id-unknown "$PROBE_TIMEOUT" S3 absent -p "Reply with the word OK." --session-id "$id" --model "$PROBE_MODEL"
}
probe_attach_text() {
  run_probe attach-text "$PROBE_TIMEOUT" S4 absent -p "Reply with the magic word from the attached file, and nothing else." --attachment "$VOL_DIR/work/probe.txt" --model "$PROBE_MODEL"
}
probe_attach_image() {
  run_probe attach-image "$PROBE_TIMEOUT" S5 absent -p "Name the dominant colour of the attached image in one word." --attachment "$VOL_DIR/work/probe.png" --model "$PROBE_MODEL"
}
probe_attach_pdf() {
  run_probe attach-pdf "$PROBE_TIMEOUT" S6 absent -p "Reply with the magic word in the attached document, and nothing else." --attachment "$VOL_DIR/work/probe.pdf" --model "$PROBE_MODEL"
}
probe_attach_resume() {
  local id
  id="$(sid_of normal)"
  [ -n "$id" ] || { log "skip attach-resume: no session id from normal"; return 0; }
  run_probe attach-resume "$PROBE_TIMEOUT" S1 absent -p "Name the dominant colour of the attached image in one word." --resume="$id" --attachment "$VOL_DIR/work/probe.png" --model "$PROBE_MODEL"
}
probe_attach_many() {
  local a=() i
  for i in 00 01 02 03 04 05 06 07 08 09 10 11; do
    a+=(--attachment "$VOL_DIR/work/many-$i.png")
  done
  run_probe attach-many "$PROBE_TIMEOUT" S7 absent -p "Reply with the word OK." "${a[@]}" --model "$PROBE_MODEL"
}
probe_attach_missing() {
  run_probe attach-missing "$PROBE_TIMEOUT" - absent -p "Reply with the word OK." --attachment "$VOL_DIR/work/does-not-exist.png" --model "$PROBE_MODEL"
}
probe_attach_oversize() {
  ensure_oversize_png
  run_probe attach-oversize "$PROBE_TIMEOUT" - absent -p "Reply with the word OK." --attachment "$VOL_DIR/work/oversize.png" --model "$PROBE_MODEL"
}
probe_attach_large() {
  ensure_large_png
  run_probe attach-large "$PROBE_TIMEOUT" S8 absent -p "Reply with the word OK." --attachment "$VOL_DIR/work/large.png" --model "$PROBE_MODEL"
}
probe_cap_stop() {
  run_probe cap-stop "$CAP_TIMEOUT" - absent -p 'Run the shell command `echo N` once for each integer N from 1 to 300, as a separate tool call each time, one call per step. Do not batch calls and do not stop early.' --model "$PROBE_CAP_MODEL"
}
probe_sigterm() {
  PROBE_HOOK=sigterm_hook
  run_probe sigterm "$PROBE_TIMEOUT" - absent -p 'Run the shell command `sleep 90` and then reply with the word DONE.' --model "$PROBE_MODEL"
}
probe_error_model() {
  run_probe error-model "$PROBE_TIMEOUT" - absent -p "Reply with the word OK." --model not-a-real-model-probe
}
new_dir_of() { # first session directory a probe created (works when no result event exists)
  sed -n '/^new_dirs:/,$p' "$RAW/$1/session-state.txt" 2>/dev/null | sed 1d | head -n 1
}
# Resume a session left behind by a run that failed after the session started (bad
# model): does the CLI treat it as resumable?
probe_resume_after_error() {
  local id
  id="$(sid_of error-model)"
  [ -n "$id" ] || { log "skip resume-after-error: error-model has no session id"; return 0; }
  REQUESTED_SID="$id"
  run_probe resume-after-error "$PROBE_TIMEOUT" - absent -p "Reply with the word OK." --resume="$id" --model "$PROBE_MODEL"
}
# Resume a session directory created by a pre-flight rejection (attachment missing):
# it has workspace.yaml but no events.jsonl.
probe_resume_after_preflight() {
  local id
  id="$(new_dir_of attach-missing)"
  [ -n "$id" ] || { log "skip resume-after-preflight: attach-missing left no session dir"; return 0; }
  REQUESTED_SID="$id"
  run_probe resume-after-preflight "$PROBE_TIMEOUT" - absent -p "Reply with the word OK." --resume="$id" --model "$PROBE_MODEL"
}
# `--resume=<uuid>` of a UUID no session ever used: CLI 1.0.40 silently created a session
# with that ID; does 1.0.116 still?
probe_resume_unknown() {
  local id
  id="$(new_uuid)"
  REQUESTED_SID="$id"
  run_probe resume-unknown "$PROBE_TIMEOUT" - absent -p "Reply with the word OK." --resume="$id" --model "$PROBE_MODEL"
}
probe_effort_high() {
  run_probe effort-high "$PROBE_TIMEOUT" - absent -p "Reply with the word OK." --reasoning-effort high --model "$PROBE_MODEL"
}
probe_effort_bogus() {
  run_probe effort-bogus "$PROBE_TIMEOUT" - absent -p "Reply with the word OK." --reasoning-effort not-a-level --model "$PROBE_MODEL"
}
# Flags the 2026-04 research doc named but the 1.0.116 help no longer lists.
probe_flag_effort() {
  run_probe flag-effort "$PROBE_TIMEOUT" - absent -p "Reply with the word OK." --effort high --model "$PROBE_MODEL"
}
probe_flag_no_remote() {
  run_probe flag-no-remote "$PROBE_TIMEOUT" - absent -p "Reply with the word OK." --no-remote --model "$PROBE_MODEL"
}
probe_error_auth() {
  PROBE_TOKEN_OVERRIDE="invalid-probe-token"
  run_probe error-auth "$PROBE_TIMEOUT" - absent -p "Reply with the word OK." --model "$PROBE_MODEL"
}

scan_for_secrets() {
  local hits
  hits="$(grep -rlE 'gh[pous]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}' "$RAW" 2>/dev/null || true)"
  if [ -n "$hits" ]; then
    log "WARNING: token-shaped strings found in raw captures (file names only):"
    printf '%s\n' "$hits" >&2
    return 1
  fi
  return 0
}

validate_selection() { # reject unknown and duplicate names before anything launches
  local seen=" " p
  for p in "$@"; do
    [[ " $ALL_PROBES " == *" $p "* ]] || die "unknown probe: $p"
    [[ "$seen" != *" $p "* ]] || die "duplicate probe: $p"
    seen="$seen$p "
  done
}

# Bounded, unauthenticated, auto-update off: the binary must be the pinned version
# before any paid launch. A mismatch, failure or timeout aborts.
check_version() {
  local vout="$RUN_DIR/version.out" verr="$RUN_DIR/version.err" rc line
  PROBE_AUTO_UPDATE=false run_bounded "$VERSION_TIMEOUT" "$vout" "$verr" --no-auto-update --version
  rc=$?
  line="$(head -n 1 "$vout" 2>/dev/null || true)"
  {
    printf 'copilot_bin=%s\n' "$COPILOT_BIN"
    printf 'version_check_exit=%s timed_out=%s\n' "$rc" "$RB_TIMED_OUT"
    printf '%s\n' "$line"
  } >"$RAW/version.txt"
  rm -f "$vout" "$verr"
  [ "$rc" -eq 0 ] && [ "$RB_TIMED_OUT" -eq 0 ] || die "version check failed (exit $rc, timed out: $RB_TIMED_OUT); no probe launched"
  if [[ "$line" =~ ^GitHub\ Copilot\ CLI\ ([0-9]+\.[0-9]+\.[0-9]+) ]]; then
    [ "${BASH_REMATCH[1]}" = "$EXPECTED_COPILOT_VERSION" ] || die "copilot is ${BASH_REMATCH[1]}, expected $EXPECTED_COPILOT_VERSION (auto-update off); no probe launched"
  else
    die "cannot parse a version from the copilot --version output; no probe launched"
  fi
}

run_main() {
  validate_selection "$@"
  [ -n "$PROBE_TOKEN" ] || die "COPILOT_GITHUB_TOKEN is not set (set it for this process only)"
  command -v jq >/dev/null 2>&1 || die "jq is required"
  command -v python3 >/dev/null 2>&1 || die "python3 is required"
  command -v "$COPILOT_BIN" >/dev/null 2>&1 || die "copilot binary not found: $COPILOT_BIN"

  # Atomically allocate a unique owner-only run directory before creating anything else.
  (umask 077 && mkdir -p "$PROBE_ROOT") || die "cannot create $PROBE_ROOT"
  RUN_DIR="$(umask 077 && mktemp -d "$PROBE_ROOT/run.XXXXXX")" || die "cannot allocate a run directory under $PROBE_ROOT"
  trap cleanup EXIT INT TERM HUP
  [ "$(file_stat "$RUN_DIR" | cut -d' ' -f1)" = "700" ] || die "run directory is not mode 0700: $RUN_DIR"
  RAW="$RUN_DIR/raw"
  LEDGER="$RUN_DIR/ledger"
  VOL_DIR="$RUN_DIR/vol"
  (umask 077 && mkdir -p "$RAW" "$LEDGER" "$VOL_DIR/home" "$VOL_DIR/cache" "$VOL_DIR/fakehome" "$VOL_DIR/work" "$VOL_DIR/tmp" "$VOL_DIR/usage")

  : >"$LEDGER/ledger.tsv"
  make_fixtures
  check_version

  local selected="$*"
  [ -n "$selected" ] || selected="$ALL_PROBES"
  local p fn rc=0
  for p in $selected; do
    fn="probe_$(printf '%s' "$p" | tr '-' '_')"
    "$fn"
    rc=$?
    if [ "$rc" -ne 0 ]; then
      log "STOP: probe $p ended with unreconciled spend (rc=$rc). No further probes launched."
      break
    fi
  done

  scan_for_secrets || { [ "$rc" -eq 0 ] && rc=3; }
  log "ledger ($LEDGER/ledger.tsv):"
  column -t -s "$(printf '\t')" "$LEDGER/ledger.tsv" >&2 || cat "$LEDGER/ledger.tsv" >&2
  log "total reconciled spend: $SPENT AI credits (budget $BUDGET), $SPENT_PR premium requests (ceiling $PR_BUDGET)"
  log "raw captures: $RAW"
  return "$rc"
}

case "${1:-}" in
  run)
    shift
    run_main "$@"
    exit $?
    ;;
  list)
    printf '%s\n' $ALL_PROBES
    ;;
  scrub)
    shift
    scrub_main "$@"
    ;;
  *)
    sed -n '2,45p' "$0" >&2
    exit 64
    ;;
esac
