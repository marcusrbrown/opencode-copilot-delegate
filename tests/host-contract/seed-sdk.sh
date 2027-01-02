#!/usr/bin/env bash
# Seeds one V1 host config directory with the host's own SDK, so the host finds
# it satisfied instead of spending minutes installing it itself (see
# docs/solutions/workflow-issues/v1-host-contract-timeout-host-sdk-install-2026-12-01.md).
#
#   tests/host-contract/seed-sdk.sh <config-dir> <sdk-version> <timeout-seconds> <log-file>
#
# The install has its own deadline, because it runs before run-host.sh starts
# its readiness timer. On timeout or failure this prints the config directory
# and the install log to stderr and exits non-zero. On success it has checked
# that the directory holds exactly <sdk-version> of @opencode-ai/plugin.
#
# npm reads its config from the environment (NPM_CONFIG_*), so the caller
# controls the registry settings.
set -euo pipefail

dir="${1:?usage: seed-sdk.sh <config-dir> <sdk-version> <timeout-seconds> <log-file>}"
version="${2:?usage: seed-sdk.sh <config-dir> <sdk-version> <timeout-seconds> <log-file>}"
timeout_s="${3:?usage: seed-sdk.sh <config-dir> <sdk-version> <timeout-seconds> <log-file>}"
log="${4:?usage: seed-sdk.sh <config-dir> <sdk-version> <timeout-seconds> <log-file>}"
here="$(cd "$(dirname "$0")" && pwd)"

# Reject a bad deadline before anything starts: Bash reads "08" as invalid
# octal and "60s" is not a number, and either would abort the arithmetic below
# after npm is already running, leaving the install behind.
if ! [[ "$timeout_s" =~ ^[1-9][0-9]*$ ]]; then
  echo "seed-sdk: timeout must be a positive decimal integer of seconds, got '$timeout_s'" >&2
  exit 2
fi

fail() {
  echo "seed-sdk: $*" >&2
  if [ -s "$log" ]; then
    echo "--- npm install log (last 40 lines): $log" >&2
    tail -n 40 "$log" >&2 || true
  fi
  exit 1
}

npm_pid=""

# Stops the install and waits for it: TERM first, KILL only if npm ignores it
# for 5 seconds. Shared by the deadline and by an INT/TERM sent to this helper,
# so neither leaves npm running.
stop_npm() {
  [ -n "$npm_pid" ] || return 0
  for sig in TERM KILL; do
    kill "-$sig" "$npm_pid" 2>/dev/null || break
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$npm_pid" 2>/dev/null || break 2
      sleep 0.5
    done
  done
  wait "$npm_pid" 2>/dev/null || true
}

# Exit with the conventional 128+signal status so the caller sees the interruption.
on_signal() {
  trap - INT TERM
  stop_npm
  exit "$1"
}

# Until npm is launched and its PID is recorded, an INT/TERM only records the
# status. Acting on it earlier could run the trap after the background launch
# but before `npm_pid=$!`, when stop_npm has no PID and would leave npm behind.
pending_signal=""
trap 'pending_signal=130' INT
trap 'pending_signal=143' TERM

mkdir -p "$dir"
printf '{"dependencies":{"@opencode-ai/plugin":"%s"}}\n' "$version" > "$dir/package.json"

# A signal that arrived before launch must not start the install at all.
[ -z "$pending_signal" ] || exit "$pending_signal"

(cd "$dir" && exec npm install --no-audit --no-fund --no-progress --ignore-scripts) > "$log" 2>&1 &
npm_pid=$!

# From here on the PID is known: act on a signal that arrived during launch,
# and handle later ones directly.
trap 'on_signal 130' INT
trap 'on_signal 143' TERM
[ -z "$pending_signal" ] || on_signal "$pending_signal"

deadline=$((SECONDS + timeout_s))
while kill -0 "$npm_pid" 2>/dev/null; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    stop_npm
    fail "npm install in $dir did not finish within ${timeout_s}s"
  fi
  sleep 1
done
wait "$npm_pid" || fail "npm install in $dir failed"

installed="$(node "$here/util.mjs" package-version "$dir/node_modules/@opencode-ai/plugin/package.json" 2>/dev/null)" || installed=""
[ "$installed" = "$version" ] \
  || fail "$dir holds @opencode-ai/plugin '${installed:-nothing}', expected '$version'"
