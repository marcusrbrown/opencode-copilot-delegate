---
title: "The V1 host-contract leg timed out because the host installs its own SDK slowly"
date: 2026-12-01
category: workflow-issues
module: integration_tests
problem_type: workflow_issue
component: development_workflow
severity: medium
applies_when:
  - "A Host contract (v1-floor) or (v1-current) leg fails with `timed out after 120s waiting for exactly four copilot_* tool ids`"
  - "The same code passed the matrix hours earlier and `main` reproduces the failure locally"
  - "Changing how tests/host-contract/run-host.sh prepares a V1 host"
symptoms:
  - "`curl: (28) Operation timed out after 20002 milliseconds with 0 bytes received` from /experimental/tool/ids"
  - "The host log stops after `opencode server listening on ...`; the host process runs at 85% CPU"
  - "With `--print-logs --log-level DEBUG`, about two minutes pass between `loading internal plugin` and `loading plugin path=file://.../dist/index.js`"
root_cause: slow_dependency_install
resolution_type: environment_setup
tags: [host-contract, opencode-v1, ci, timeout, packument, config-dir, flaky-ci]
---

# The V1 host-contract leg timed out because the host installs its own SDK slowly

## Problem
On 2026-12-01 05:33 UTC the `Host contract (v1-floor)` job failed on PR #651 twice and `Host contract matrix` went red. The legs passed at 01:16 UTC on `main` (about 12 s from host start to plugin loaded). The failure also reproduced on `origin/main` (3aec9dd) on a developer machine, so it was not the PR.

## Root cause
Before it loads plugins, an OpenCode V1 host installs `@opencode-ai/plugin@<its own version>` into every config directory. Here those are `OPENCODE_CONFIG_DIR` and `$XDG_CONFIG_HOME/opencode`. It does the install inside its Bun binary. The registry packument for `@opencode-ai/plugin` is about 12 MB (28 MB unabbreviated, 11,970 versions, 7,163 of them `0.0.0-dev-*`), and the host spent about 2 minutes per directory on it, CPU-bound. The harness timeout is 120 s (`HOST_CONTRACT_TIMEOUT` in `.github/workflows/ci.yaml`). `npm install @opencode-ai/plugin@1.14.41` does the same job in 3 s. No new package was published in the window (the newest dev build is 2026-11-17), so the cause of the sudden slowdown was not found. Treat the host's own install time as unbounded.

## Solution
`tests/host-contract/run-host.sh` seeds both V1 config directories with `{"dependencies":{"@opencode-ai/plugin":"<pin version>"}}` and runs `npm install --ignore-scripts` in each before it starts the host. The host then finds its SDK present. The pin's `opencode-ai` and `@opencode-ai/plugin` versions are the same for both V1 pins. Measured on Linux x64: the legs went from more than 120 s (fail) to about 15 s each (pass).

This installs the host's SDK, not the plugin's. The assertions are the same: exactly four `copilot_*` tool ids from the real host, then `drive.mjs` completes a delegated task.

## What didn't work
- Seeding only `OPENCODE_CONFIG_DIR`. The load still took 136 s, because the global config directory had its own install. A scratch rig that had been run once before looked fast for the same reason: `xdg/config/opencode` was already populated.
- Raising `HOST_CONTRACT_TIMEOUT`. That is a workflow edit and only hides the slowdown.

## Prevention
- When a V1 leg times out waiting for the plugin, run the host with `--print-logs --log-level DEBUG` first. A long gap before `loading plugin path=` means the host's own installs, not the plugin.
- Keep the seeding when adding a V1 pin, and seed every config directory the host logs a `loading` line for.
- Seeding runs in `tests/host-contract/seed-sdk.sh`, before the readiness timer starts, so it has its own deadline (`HOST_CONTRACT_SEED_TIMEOUT`, default 60 s). On a stall or failure it prints the config directory and the install log, and it checks that the directory holds exactly the pinned SDK version, so a skipped seed cannot pass just because the host installed quickly. `tests/host-contract-seed.test.ts` covers each case with a fake `npm`.
- A V2 leg does not need it: V2 pins load in under a minute without seeding.

## References
- PR #651 checks: runs 46583844655 and 46585259634
- `tests/host-contract/run-host.sh`
- `docs/solutions/workflow-issues/isolate-opencode-live-check-rig-outside-checkout-2026-11-21.md`
