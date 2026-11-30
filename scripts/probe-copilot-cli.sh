#!/usr/bin/env bash
# Live probes of the Copilot CLI for the cost-and-controls plan (Unit 1).
#
# What it does
#   Runs a fixed sequence of tiny `copilot -p` runs against ONE pinned CLI binary,
#   each with `--max-ai-credits 30`, a hard timeout and an owner-only usage file,
#   and records exit code, stderr, JSONL stdout, the usage report and the session
#   state it left behind. Raw captures go to $PROBE_ROOT/run-<ts>/raw (outside the
#   repo; they hold session IDs, paths and prompts). Use the `scrub` subcommand to
#   turn them into committed fixtures.
#
# Spend rules (best effort; Copilot has no hard spend limit)
#   * Total budget BUDGET (default 300 AI credits). A probe launches only if
#     spent + LAUNCH_MARGIN (default 60) <= BUDGET: 30 credits of cap plus 30 of
#     soft-cap overshoot.
#   * Spend is read from each usage report: totalNanoAiu / 1e9 = credits. For a
#     probe that resumes a session, only the increase over the previous report for
#     that session counts.
#   * The first probe whose spend cannot be reconciled (no report, timeout, kill)
#     stops the whole run. Probes that may be unreconcilable run last.
#
# Credentials
#   COPILOT_GITHUB_TOKEN must be set in the environment of THIS process only, e.g.
#     COPILOT_GITHUB_TOKEN="$(gh auth token)" bash scripts/probe-copilot-cli.sh run
#   The script never prints it, never writes it to a file, never enables xtrace,
#   and passes it to the child only through the environment (not argv). The child
#   gets a scrubbed environment (allow-list) and an isolated COPILOT_HOME,
#   COPILOT_CACHE_HOME and HOME, all deleted on exit by a trap.
#
# Usage
#   scripts/probe-copilot-cli.sh run [probe ...]   run all probes, or the named ones
#   scripts/probe-copilot-cli.sh list              print probe names in order
#   scripts/probe-copilot-cli.sh scrub jsonl|usage IN OUT   scrub one capture into a fixture
#
# Environment
#   COPILOT_BIN        copilot executable (default: copilot on PATH)
#   PROBE_ROOT         parent of run directories (default: ${TMPDIR:-/tmp}/copilot-probes)
#   PROBE_MODEL        cheap model for every probe except cap-stop
#   PROBE_CAP_MODEL    model for the cap-stop probe (must be able to spend ~30 credits)
#   BUDGET, LAUNCH_MARGIN, PROBE_TIMEOUT (seconds, default 180), CAP_TIMEOUT (default 600)

set -u -o pipefail
# Never trace: the environment holds a credential.
set +x

BUDGET="${BUDGET:-300}"
LAUNCH_MARGIN="${LAUNCH_MARGIN:-60}"
PROBE_TIMEOUT="${PROBE_TIMEOUT:-180}"
CAP_TIMEOUT="${CAP_TIMEOUT:-600}"
PER_PROBE_CAP=30
# The account probed on 2026-11-30 bills by premium request: AI credits read 0 in
# every report. A premium-request ceiling stands in so spend stays bounded.
PR_BUDGET="${PR_BUDGET:-10}"
PR_MARGIN="${PR_MARGIN:-2}"
COPILOT_BIN="${COPILOT_BIN:-copilot}"
PROBE_ROOT="${PROBE_ROOT:-${TMPDIR:-/tmp}/copilot-probes}"
PROBE_MODEL="${PROBE_MODEL:-mai-code-1.1-flash}"
PROBE_CAP_MODEL="${PROBE_CAP_MODEL:-claude-sonnet-5}"

ALL_PROBES="normal resume session-id-fresh session-id-existing session-id-unknown attach-text attach-image attach-pdf attach-resume attach-many attach-missing attach-oversize attach-large cap-stop sigterm error-model error-auth resume-after-error resume-after-preflight resume-unknown effort-high effort-bogus flag-effort flag-no-remote"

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

cleanup() {
  local rc=$?
  trap - EXIT INT TERM HUP
  if [ -n "$CHILD_PID" ] && kill -0 "$CHILD_PID" 2>/dev/null; then
    kill -KILL -- "-$CHILD_PID" 2>/dev/null || true
  fi
  # Volatile dirs hold COPILOT_HOME (session state, possibly credentials) and the cache.
  if [ -n "$VOL_DIR" ] && [ -d "$VOL_DIR" ]; then
    rm -rf "$VOL_DIR"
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
  if stat -f '%Lp %i %z' "$1" >/dev/null 2>&1; then
    stat -f '%Lp %i %z' "$1"
  else
    stat -c '%a %i %s' "$1"
  fi
}

# Run copilot in a scrubbed environment. Called inside a background subshell.
exec_child() {
  local v bin="$COPILOT_BIN" vol="$VOL_DIR" override="${PROBE_TOKEN_OVERRIDE:-}" autoupd="${PROBE_AUTO_UPDATE:-false}"
  for v in $(compgen -e); do
    case "$v" in
      PATH | LANG | LC_ALL | LC_CTYPE | TERM | COPILOT_GITHUB_TOKEN) ;;
      *) unset "$v" 2>/dev/null || true ;;
    esac
  done
  if [ -n "$override" ]; then
    COPILOT_GITHUB_TOKEN="$override"
  fi
  export COPILOT_GITHUB_TOKEN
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

session_dirs() {
  if [ -d "$VOL_DIR/home/session-state" ]; then
    (cd "$VOL_DIR/home/session-state" && ls -1 2>/dev/null | sort)
  fi
}

# Parse the result event's sessionId out of possibly malformed JSONL.
result_session_id() {
  jq -R -r 'fromjson? | select(.type == "result") | .sessionId // empty' "$1" 2>/dev/null | tail -n 1
}

# True if stdout or any copied session event log shows a model call. Used only to
# reconcile a probe with NO usage report: with no model call there is nothing to spend.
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

# $1 name, $2 timeout, $3 expect_zero (0/1), $4 cumkey ('-' for none), $5 usage mode, rest: copilot args
# usage mode: precreated (0600 empty file) | absent (path only) | none
run_probe() {
  local name="$1" tmo="$2" expect_zero="$3" cumkey="$4" umode="$5"
  shift 5
  local out="$RAW/$name" ufile="" before_dirs after_dirs
  mkdir -p "$out"
  if [ -z "${PROBE_HOOK:-}" ]; then
    SIG_NOTE=""
    SIG_KILLED=""
  fi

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

  log "LAUNCH $name (spent=$SPENT, timeout=${tmo}s)"
  local start=$SECONDS
  set -m
  (exec_child "${args[@]}") >"$out/stdout.jsonl" 2>"$out/stderr.txt" </dev/null &
  CHILD_PID=$!
  set +m

  local timed_out=0 signalled="" killed_after_term=0 deadline=$((SECONDS + tmo))
  SIG_PHASE=0
  while kill -0 "$CHILD_PID" 2>/dev/null; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      timed_out=1
      kill -TERM -- "-$CHILD_PID" 2>/dev/null || true
      sleep 3
      if kill -0 "$CHILD_PID" 2>/dev/null; then
        kill -KILL -- "-$CHILD_PID" 2>/dev/null || true
        killed_after_term=1
      fi
      break
    fi
    if [ -n "${PROBE_HOOK:-}" ]; then
      "$PROBE_HOOK" "$out" "$CHILD_PID"
    fi
    sleep 1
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
    usage_size="$(wc -c <"$ufile" | tr -d ' ')"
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
        (cd "$VOL_DIR/home/session-state/$d" && find . -maxdepth 2 -exec stat -f '%N %z' {} \; 2>/dev/null || find . -maxdepth 2)
      } >>"$out/session-state-listing.txt"
      if [ -f "$VOL_DIR/home/session-state/$d/events.jsonl" ]; then
        cp "$VOL_DIR/home/session-state/$d/events.jsonl" "$out/session-events.$d.jsonl"
      fi
    fi
  done

  # Reconcile spend. The report is the only measurement; there are two units:
  #   AI credits       = totalNanoAiu / 1e9   (0 on legacy premium-request billing)
  #   premium requests = totalPremiumRequestCost
  # Both are tracked. The launch rule applies to credits (Marcus's budget) and to a
  # self-imposed premium-request ceiling that stands in for it when credits read 0.
  local report="" delta="" status="" pr_report="" pr_delta="" ai_status=""
  if [ "$usage_written" -eq 1 ] && jq -e '.totalNanoAiu | type == "number"' "$out/usage.json" >/dev/null 2>&1; then
    report="$(fnum "$(jq -r '.totalNanoAiu / 1000000000' "$out/usage.json")")"
    pr_report="$(fnum "$(jq -r '.totalPremiumRequestCost // 0' "$out/usage.json")")"
    ai_status="$(jq -r '.aiCreditsStatus // "absent"' "$out/usage.json")"
    delta="$(cum_delta "$cumkey" credits "$report")"
    pr_delta="$(cum_delta "$cumkey" pr "$pr_report")"
    status="reconciled(aiCreditsStatus=$ai_status)"
  elif ! has_model_call "$out"; then
    report="n/a"
    delta="0.000000"
    pr_report="n/a"
    pr_delta="0.000000"
    status="reconciled-zero-no-model-call-evidence"
  else
    report="n/a"
    delta="unknown"
    pr_report="n/a"
    pr_delta="unknown"
    status="UNRECONCILED"
  fi

  if [ "$delta" != "unknown" ]; then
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
  [ "$status" = "UNRECONCILED" ] && return 20
  if [ "$timed_out" -eq 1 ] && [ "$expect_zero" != "1" ] && [ "$name" != "cap-stop" ]; then
    log "timeout on $name; spend reconciled from report, continuing"
  fi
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

def png(path, w=16, h=16, rgb=(220, 30, 30)):
    raw = b''.join(b'\x00' + bytes(rgb) * w for _ in range(h))
    def chunk(t, data):
        c = struct.pack('>I', len(data)) + t + data
        return c + struct.pack('>I', zlib.crc32(t + data) & 0xffffffff)
    ihdr = struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)
    open(path, 'wb').write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b''))

png(d + '/probe.png')
for i in range(12):
    png(d + '/many-%02d.png' % i)

# ~21 MB valid PNG (incompressible pixels) to see whether a size limit is enforced
import os
w, h = 3000, 2400
rows = b''.join(b'\x00' + os.urandom(w * 3) for _ in range(h))
def chunk2(t, data):
    c = struct.pack('>I', len(data)) + t + data
    return c + struct.pack('>I', zlib.crc32(t + data) & 0xffffffff)
ihdr2 = struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)
open(d + '/large.png', 'wb').write(b'\x89PNG\r\n\x1a\n' + chunk2(b'IHDR', ihdr2) + chunk2(b'IDAT', zlib.compress(rows, 0)) + chunk2(b'IEND', b''))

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
  # 30 MB of zeros posing as an image: used only to see whether a size limit is enforced client-side.
  head -c 30000000 /dev/zero >"$VOL_DIR/work/oversize.png"
}

# Optional per-probe poll hook state
PROBE_HOOK=""
SIG_PHASE=0
SIG_NOTE=""
SIG_KILLED=""
REQUESTED_SID=""

sigterm_hook() { # $1 out dir, $2 pid. Mirrors the plugin: SIGTERM to the group, SIGKILL after 2s.
  local out="$1" pid="$2"
  case "$SIG_PHASE" in
    0)
      if grep -q '"tool.execution_start"' "$out/stdout.jsonl" 2>/dev/null; then
        sleep 2
        kill -TERM -- "-$pid" 2>/dev/null || true
        SIG_NOTE="SIGTERM-to-group-after-tool-start"
        SIG_PHASE=1
        SIG_TERM_AT=$SECONDS
      fi
      ;;
    1)
      if [ $((SECONDS - SIG_TERM_AT)) -ge 2 ]; then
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
  run_probe normal "$PROBE_TIMEOUT" 0 S1 precreated -p "Reply with the word OK." --model "$PROBE_MODEL"
}
probe_resume() {
  local id
  id="$(sid_of normal)"
  [ -n "$id" ] || { log "skip resume: no session id from normal"; return 0; }
  run_probe resume "$PROBE_TIMEOUT" 0 S1 absent -p "Reply with the word AGAIN." --resume="$id" --model "$PROBE_MODEL"
}
probe_session_id_fresh() {
  local id
  id="$(new_uuid)"
  printf '%s\n' "$id" >"$LEDGER/requested-sid-fresh"
  run_probe session-id-fresh "$PROBE_TIMEOUT" 0 S2 absent -p "Reply with the word OK." --session-id "$id" --model "$PROBE_MODEL"
}
probe_session_id_existing() {
  local id
  id="$(sid_of session-id-fresh)"
  [ -n "$id" ] || id="$(cat "$LEDGER/requested-sid-fresh" 2>/dev/null)"
  [ -n "$id" ] || { log "skip session-id-existing: no session id"; return 0; }
  REQUESTED_SID="$id"
  run_probe session-id-existing "$PROBE_TIMEOUT" 0 S2 absent -p "Reply with the word AGAIN." --session-id "$id" --model "$PROBE_MODEL"
  REQUESTED_SID=""
}
probe_session_id_unknown() {
  # A UUID that no session ever used. Same call shape as `fresh`; recorded separately
  # to confirm the CLI neither fails closed nor treats it differently.
  local id
  id="$(new_uuid)"
  REQUESTED_SID="$id"
  run_probe session-id-unknown "$PROBE_TIMEOUT" 0 S3 absent -p "Reply with the word OK." --session-id "$id" --model "$PROBE_MODEL"
  REQUESTED_SID=""
}
probe_attach_text() {
  run_probe attach-text "$PROBE_TIMEOUT" 1 S4 absent -p "Reply with the magic word from the attached file, and nothing else." --attachment "$VOL_DIR/work/probe.txt" --model "$PROBE_MODEL"
}
probe_attach_image() {
  run_probe attach-image "$PROBE_TIMEOUT" 0 S5 absent -p "Name the dominant colour of the attached image in one word." --attachment "$VOL_DIR/work/probe.png" --model "$PROBE_MODEL"
}
probe_attach_pdf() {
  run_probe attach-pdf "$PROBE_TIMEOUT" 0 S6 absent -p "Reply with the magic word in the attached document, and nothing else." --attachment "$VOL_DIR/work/probe.pdf" --model "$PROBE_MODEL"
}
probe_attach_resume() {
  local id
  id="$(sid_of normal)"
  [ -n "$id" ] || { log "skip attach-resume: no session id from normal"; return 0; }
  run_probe attach-resume "$PROBE_TIMEOUT" 0 S1 absent -p "Name the dominant colour of the attached image in one word." --resume="$id" --attachment "$VOL_DIR/work/probe.png" --model "$PROBE_MODEL"
}
probe_attach_many() {
  local a=() i
  for i in 00 01 02 03 04 05 06 07 08 09 10 11; do
    a+=(--attachment "$VOL_DIR/work/many-$i.png")
  done
  run_probe attach-many "$PROBE_TIMEOUT" 0 S7 absent -p "Reply with the word OK." "${a[@]}" --model "$PROBE_MODEL"
}
probe_attach_missing() {
  run_probe attach-missing "$PROBE_TIMEOUT" 1 - absent -p "Reply with the word OK." --attachment "$VOL_DIR/work/does-not-exist.png" --model "$PROBE_MODEL"
}
probe_attach_oversize() {
  run_probe attach-oversize "$PROBE_TIMEOUT" 1 - absent -p "Reply with the word OK." --attachment "$VOL_DIR/work/oversize.png" --model "$PROBE_MODEL"
}
probe_attach_large() {
  run_probe attach-large "$PROBE_TIMEOUT" 1 S8 absent -p "Reply with the word OK." --attachment "$VOL_DIR/work/large.png" --model "$PROBE_MODEL"
}
probe_cap_stop() {
  run_probe cap-stop "$CAP_TIMEOUT" 0 - absent -p 'Run the shell command `echo N` once for each integer N from 1 to 300, as a separate tool call each time, one call per step. Do not batch calls and do not stop early.' --model "$PROBE_CAP_MODEL"
}
probe_sigterm() {
  PROBE_HOOK=sigterm_hook
  SIG_NOTE=""
  SIG_KILLED=""
  run_probe sigterm "$PROBE_TIMEOUT" 0 - absent -p 'Run the shell command `sleep 90` and then reply with the word DONE.' --model "$PROBE_MODEL"
  PROBE_HOOK=""
}
probe_error_model() {
  run_probe error-model "$PROBE_TIMEOUT" 1 - absent -p "Reply with the word OK." --model not-a-real-model-probe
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
  run_probe resume-after-error "$PROBE_TIMEOUT" 0 - absent -p "Reply with the word OK." --resume="$id" --model "$PROBE_MODEL"
  REQUESTED_SID=""
}
# Resume a session directory created by a pre-flight rejection (attachment missing):
# it has workspace.yaml but no events.jsonl.
probe_resume_after_preflight() {
  local id
  id="$(new_dir_of attach-missing)"
  [ -n "$id" ] || { log "skip resume-after-preflight: attach-missing left no session dir"; return 0; }
  REQUESTED_SID="$id"
  run_probe resume-after-preflight "$PROBE_TIMEOUT" 1 - absent -p "Reply with the word OK." --resume="$id" --model "$PROBE_MODEL"
  REQUESTED_SID=""
}
# `--resume=<uuid>` of a UUID no session ever used: CLI 1.0.40 silently created a session
# with that ID; does 1.0.116 still?
probe_resume_unknown() {
  local id
  id="$(new_uuid)"
  REQUESTED_SID="$id"
  run_probe resume-unknown "$PROBE_TIMEOUT" 1 - absent -p "Reply with the word OK." --resume="$id" --model "$PROBE_MODEL"
  REQUESTED_SID=""
}
probe_effort_high() {
  run_probe effort-high "$PROBE_TIMEOUT" 0 - absent -p "Reply with the word OK." --reasoning-effort high --model "$PROBE_MODEL"
}
probe_effort_bogus() {
  run_probe effort-bogus "$PROBE_TIMEOUT" 1 - absent -p "Reply with the word OK." --reasoning-effort not-a-level --model "$PROBE_MODEL"
}
# Flags the 2026-04 research doc named but the 1.0.116 help no longer lists.
probe_flag_effort() {
  run_probe flag-effort "$PROBE_TIMEOUT" 1 - absent -p "Reply with the word OK." --effort high --model "$PROBE_MODEL"
}
probe_flag_no_remote() {
  run_probe flag-no-remote "$PROBE_TIMEOUT" 1 - absent -p "Reply with the word OK." --no-remote --model "$PROBE_MODEL"
}
probe_error_auth() {
  PROBE_TOKEN_OVERRIDE="invalid-probe-token"
  run_probe error-auth "$PROBE_TIMEOUT" 1 - absent -p "Reply with the word OK." --model "$PROBE_MODEL"
  PROBE_TOKEN_OVERRIDE=""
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

run_main() {
  [ -n "${COPILOT_GITHUB_TOKEN:-}" ] || die "COPILOT_GITHUB_TOKEN is not set (set it for this process only)"
  command -v jq >/dev/null 2>&1 || die "jq is required"
  command -v python3 >/dev/null 2>&1 || die "python3 is required"
  command -v "$COPILOT_BIN" >/dev/null 2>&1 || die "copilot binary not found: $COPILOT_BIN"
  [ "$(uname -s)" = "Darwin" ] || log "note: tested on macOS; stat flags are probed for Linux"

  local ts
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  RUN_DIR="$PROBE_ROOT/run-$ts"
  VOL_DIR="$PROBE_ROOT/run-$ts.vol"
  RAW="$RUN_DIR/raw"
  LEDGER="$RUN_DIR/ledger"
  mkdir -p "$RAW" "$LEDGER"
  (umask 077 && mkdir -p "$VOL_DIR/home" "$VOL_DIR/cache" "$VOL_DIR/fakehome" "$VOL_DIR/work" "$VOL_DIR/tmp" "$VOL_DIR/usage")
  chmod 700 "$VOL_DIR" "$VOL_DIR/usage" "$VOL_DIR/home"
  trap cleanup EXIT INT TERM HUP

  : >"$LEDGER/ledger.tsv"
  make_fixtures

  # Version facts: no auth needed, no spend.
  {
    printf 'copilot_bin=%s\n' "$COPILOT_BIN"
    printf 'pinned_no_auto_update: '
    (exec_child --no-auto-update --version) 2>&1 | head -n 2 | tr '\n' ' '
    printf '\nauto_update_on_cold_cache: '
    (PROBE_AUTO_UPDATE=true exec_child --version) 2>&1 | head -n 2 | tr '\n' ' '
    printf '\n'
  } >"$RAW/version.txt" 2>&1

  local selected="$*"
  [ -n "$selected" ] || selected="$ALL_PROBES"
  local p fn rc=0
  for p in $selected; do
    fn="probe_$(printf '%s' "$p" | tr '-' '_')"
    if ! command -v "$fn" >/dev/null 2>&1; then
      die "unknown probe: $p"
    fi
    "$fn"
    rc=$?
    if [ "$rc" -ne 0 ]; then
      log "STOP: probe $p ended with unreconciled spend (rc=$rc). No further probes launched."
      break
    fi
  done

  scan_for_secrets || rc=3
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
