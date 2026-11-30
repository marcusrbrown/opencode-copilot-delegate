---
title: Copilot CLI 1.0.116 live probes — usage report, caps, sessions, attachments
type: research
date: 2026-11-29
copilot_version: 1.0.116
status: empirical
supersedes_in_part: docs/research/copilot-cli-capabilities-2026-04-27.md
plan: docs/plans/2026-11-29-001-feat-copilot-cost-and-controls-plan.md
---

# Copilot CLI 1.0.116 live probes

Unit 1 of the cost-and-controls plan. It settles the questions `copilot --help` leaves open, using a one-off probe script (since removed; see "Re-probing a future CLI"), and corrects the six stale claims in [copilot-cli-capabilities-2026-04-27.md](./copilot-cli-capabilities-2026-04-27.md). Captures were taken 2026-11-30 04:08–04:25 UTC. Scrubbed fixtures are in `tests/fixtures/` (provenance in its README).

## Summary: what changes for the plan

| Finding | Effect |
| --- | --- |
| This account reports **0 AI credits** in every report (`totalNanoAiu: 0`), but `aiCreditsStatus` varies by model: `unavailable` on `mai-code-1.1-flash`, `complete` on `claude-haiku-4.5`, absent when no model call was made. Premium requests (`totalPremiumRequestCost`) are the only cost signal. | `complete` with 0 credits next to a nonzero premium-request cost (haiku: 0.33) means credits are not metered here, so 0 is not a measurement. Parse `aiCreditsStatus` and show premium requests when credits are 0 or not `complete`. The cap cannot be exercised on this account (see Cap stop). |
| The usage report is **session-cumulative on resume**, and `result.usage.premiumRequests` on stdout is too. | The watermark design in the plan is right. |
| Copilot **writes the report on every path that starts a session**: success, resume, SIGTERM, model error, auth error. It writes none when the CLI rejects the call before a session starts. | Usage `not-written` is expected for pre-flight rejections. Cancel by SIGTERM still yields a report. |
| Copilot **replaces** a pre-created usage file (new inode, mode 0600); it does not write into it. | Reserve the name only, or tolerate replacement. The directory is the trust boundary. |
| `hasLocalCopilotSession` checks `session.db`, which 1.0.116 creates **lazily** (only after the agent's `sql` tool runs). None of the successful sessions had one. | **Fixed in #645** (was a live bug): the UUID-resume preflight reported a normal session as missing on 1.0.116. It now accepts `events.jsonl` or `session.db`. |
| `--resume=<unknown uuid>` now **fails closed** (exit 1, no session). `--session-id <unknown uuid>` silently **creates** a session with that ID. `--session-id <existing uuid>` resumes it. | Keep UUID resume on `--resume`. Use `--session-id` only for new delegations. |
| A running copy of the pinned binary can silently be a newer cached version. | See "Version trap". |

## Version trap

`mise exec -- copilot --version` runs `.../npm-github-copilot/1.0.116/bin/copilot` but prints 1.0.117.

- `bin/copilot` is a Node loader (`npm-loader.js`) that spawns the platform binary in `@github/copilot-darwin-arm64`, which is the 1.0.116 package.
- That binary self-selects the newest extracted package in its cache: `COPILOT_CACHE_HOME` (default `~/Library/Caches/copilot` on macOS, `$XDG_CACHE_HOME/copilot` or `~/.cache/copilot` elsewhere), at `pkg/<platform>/<version>/`. Here the cache holds `pkg/darwin-arm64/1.0.116` and `1.0.117`. 1.0.117 was downloaded by auto-update three minutes after the pinned install.
- Observed: `copilot --version` prints 1.0.117; `copilot --no-auto-update --version` and `COPILOT_AUTO_UPDATE=false copilot --version` print 1.0.116. `copilot help environment` confirms: with auto-update off, "launches ignore any newer version already in the package cache and run the version built into the installed binary".
- A cold cache (isolated `COPILOT_CACHE_HOME`) runs the bundled version even with auto-update on; the newer version only takes over after a background download.

How to pin: pass `--no-auto-update` or set `COPILOT_AUTO_UPDATE=false` (CI sentinels `CI`, `BUILD_NUMBER`, `RUN_ID`, `SYSTEM_COLLECTIONURI` also disable it), and for a hermetic run isolate `COPILOT_CACHE_HOME`. All probes used a cold `COPILOT_CACHE_HOME`, `--no-auto-update` and `COPILOT_AUTO_UPDATE=false`, and every capture shows `copilotVersion: "1.0.116"`.

The plugin passes neither flag, so it runs whatever is newest in the user's cache. The capability gate's `copilot --version` read happens under the same conditions as a real spawn, so it reports the effective version; a version cached once per process can still lag a mid-process auto-update.

## Method and spend

- One isolated environment per probe run: `COPILOT_HOME`, `COPILOT_CACHE_HOME`, `HOME` and cwd under a fresh 0700 directory outside the repository (`mktemp -d`), with the volatile part removed by an `EXIT` trap. The credential came from `COPILOT_GITHUB_TOKEN`, set only for the script process; the child ran with an allow-listed environment. Every probe passed `--max-ai-credits 30`, `--sync-session=off` and a hard timeout (SIGTERM, then SIGKILL).
- Spend rule: launch only if `spent + 60 <= 300` AI credits, track from each report, and stop on the first unreconciled probe.
- **Unit mismatch:** every report read `totalNanoAiu: 0`, so reconciled AI-credit spend is **0 for the whole session** and the rule could never bind. A premium-request ceiling (10, margin 2) was added to the probe script as a stand-in. Recorded spend: **4.41 premium requests, 0 AI credits** across 33 launches, plus two launches whose spend was not recorded (rows 2 and 4 of the ledger below). An earlier draft of this doc said 4.66; that figure assumed 0.25 for row 2 and was an inference, not a recorded value, so it is withdrawn.
- Cheapest model found: `mai-code-1.1-flash` (0.25 premium requests per prompt). `claude-haiku-4.5` costs 0.33. `gpt-6-luna`, `gemini-3.8-flash`, `claude-haiku-5.5` and `claude-sonnet-5` are listed by `copilot help config` but returned `Model "<name>" is not available` on this account.
- **How the stop rule was applied.** The script was meant to stop at the first launch whose spend it could not reconcile. During the run, `attach-text` (no report) tripped that stop; it was reconciled to zero by hand from stderr, empty stdout and the absence of `events.jsonl`, and probing resumed. The script was later hardened and then removed rather than hardened further; the rule it implemented is written up in "Re-probing a future CLI". Judged by that rule, 30 of the 33 launches below reconcile; rows 1, 2 and 4 (manual model-selection runs whose reports were not kept) would stop a run. The probe table that follows has one row per distinct probe; the ledger lists every launch.

### Per-launch ledger

All 33 launches, in order. "Run" is the UTC start time (HH:MM:SS, 2026-11-30) of the script invocation. "Counted" is the increase over the previous report of the same session (resumes) and is what the ceiling tracked. AI credits were 0 for every row that has a report. Status: `unavail.` = `aiCreditsStatus: "unavailable"`; `complete` = `"complete"`; `absent` = no status field (all-zero report, no model call). `n/r` = not recorded.

The first five launches were manual model-selection attempts made while the script was still being edited. For those, only the exit code, "report written", and the figures noted below were recorded; the model names were **not** recorded, so none is given. The 04:09:23 start time of `complete-status.json` ties row 5 to `claude-haiku-4.5`. Rows 6–33 ran with the script's default `mai-code-1.1-flash` unless the Model column says otherwise.

| # | Run | Probe | Model | Exit | Report | Status | Reported | Counted |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 04:08:16 | normal | n/r | 1 | yes | n/r | 0 | 0 |
| 2 | 04:08:42 | normal | n/r | 0 | yes | n/r | n/r | **n/r** |
| 3 | 04:09:00 | normal | n/r | 1 | yes | absent (zeros) | 0 | 0 |
| 4 | 04:09:09 | normal | n/r | 1 | yes | n/r | n/r | **n/r** |
| 5 | 04:09:17 | normal | claude-haiku-4.5 | 0 | yes | complete | 0.33 | 0.33 |
| 6 | 04:10:46 | normal | mai-code-1.1-flash | 0 | yes | unavail. | 0.25 | 0.25 |
| 7 | 04:10:46 | resume | mai-code-1.1-flash | 0 | yes | unavail. | 0.50 | 0.25 |
| 8 | 04:10:46 | session-id-fresh | mai-code-1.1-flash | 0 | yes | unavail. | 0.25 | 0.25 |
| 9 | 04:10:46 | session-id-existing | mai-code-1.1-flash | 0 | yes | unavail. | 0.50 | 0.25 |
| 10 | 04:10:46 | session-id-unknown | mai-code-1.1-flash | 0 | yes | unavail. | 0.25 | 0.25 |
| 11 | 04:10:46 | attach-text | mai-code-1.1-flash | 1 | no | n/a | n/a | 0 |
| 12 | 04:12:00 | normal | mai-code-1.1-flash | 0 | yes | unavail. | 0.25 | 0.25 |
| 13 | 04:12:00 | attach-image | mai-code-1.1-flash | 0 | yes | unavail. | 0.25 | 0.25 |
| 14 | 04:12:00 | attach-pdf | mai-code-1.1-flash | 0 | yes | unavail. | 0.25 | 0.25 |
| 15 | 04:12:00 | attach-resume | mai-code-1.1-flash | 0 | yes | unavail. | 0.50 | 0.25 |
| 16 | 04:12:00 | attach-many | mai-code-1.1-flash | 0 | yes | unavail. | 0.25 | 0.25 |
| 17 | 04:12:00 | attach-missing | mai-code-1.1-flash | 1 | no | n/a | n/a | 0 |
| 18 | 04:12:00 | attach-oversize | mai-code-1.1-flash | 1 | no | n/a | n/a | 0 |
| 19 | 04:14:09 | attach-large | mai-code-1.1-flash | 0 | yes | unavail. | 0.25 | 0.25 |
| 20 | 04:14:09 | cap-stop | claude-sonnet-5 | 1 | yes | absent (zeros) | 0 | 0 |
| 21 | 04:14:44 | cap-stop | claude-haiku-4.5 | 0 | yes | complete | 0.33 | 0.33 |
| 22 | 04:17:30 | sigterm | mai-code-1.1-flash | 143 | yes | unavail. | 0.25 | 0.25 |
| 23 | 04:17:30 | error-model | not-a-real-model-probe | 1 | yes | absent (zeros) | 0 | 0 |
| 24 | 04:17:30 | error-auth | mai-code-1.1-flash, bad token | 1 | yes | absent (zeros) | 0 | 0 |
| 25 | 04:21:17 | error-model | not-a-real-model-probe | 1 | yes | absent (zeros) | 0 | 0 |
| 26 | 04:21:17 | attach-missing | mai-code-1.1-flash | 1 | no | n/a | n/a | 0 |
| 27 | 04:21:17 | resume-after-error | mai-code-1.1-flash | 0 | yes | unavail. | 0.25 | 0.25 |
| 28 | 04:21:17 | resume-after-preflight | mai-code-1.1-flash | 1 | no | n/a | n/a | 0 |
| 29 | 04:22:03 | resume-unknown | mai-code-1.1-flash | 1 | no | n/a | n/a | 0 |
| 30 | 04:22:30 | effort-high | mai-code-1.1-flash | 0 | yes | unavail. | 0.25 | 0.25 |
| 31 | 04:22:30 | effort-bogus | mai-code-1.1-flash | 1 | no | n/a | n/a | 0 |
| 32 | later | flag-effort | mai-code-1.1-flash | 0 | yes | unavail. | 0.25 | 0.25 |
| 33 | later | flag-no-remote | mai-code-1.1-flash | 1 | no | n/a | n/a | 0 |
| | | **Recorded total** | | | | | | **4.41** |

Reconciliation of the total:

- Rows 6–33 are recorded exactly and sum to 4.08 (per-run sums: 1.25 + 1.25 + 0.25 + 0.33 + 0.25 + 0.25 + 0 + 0.25 + 0.25).
- Rows 1, 3 and 5 are recorded: 0, 0 and 0.33. Together with 4.08 that gives **4.41**.
- **Rows 2 and 4 (the 04:08:42 exit-0 run and the 04:09:09 exit-1 run) have no recorded spend.** Both wrote a usage report; the report contents were not kept. Row 4 exited 1, so it was most likely a failed model call with no spend. Row 2 exited 0, so it made a model call and cost one request of some model (0.25 for `mai-code-1.1-flash` or 0.33 for `claude-haiku-4.5`, if it was one of those). An earlier draft said 4.66, which assumed 0.25 for row 2. That was an inference, so it is withdrawn. **4.41 is the recorded subtotal.** Adding the two unrecorded launches could raise it by roughly 0.25 to 0.33 if they behaved like the other calls, but that upper bound is an unverified estimate, not a guarantee.
- No row is invented: the rows come from the script's per-run ledgers, the directory and exit-code listing taken during the run, and the fixtures. The raw captures and ledger files were deleted afterwards, so rows 2 and 4 cannot be recovered. The premium-request ceiling of 10 was a per-run limit, not a cumulative one: each invocation tracked its own spend. Cumulative recorded spend stayed well under 10, but rows 2 and 4 are not verified.
- Rows 1–5 and row 11 ran under the **first** version of the script's reconciliation rules; row 11 (`attach-text`) is the one that tripped the stop and was reconciled by hand. Judged by the stricter rule, rows 11, 17, 18, 26, 28, 29, 31 and 33 reconcile as pre-flight rejections (exit 1, known stderr message, empty stdout, no `events.jsonl`); rows 3, 20 and 23–25 are no-call reports; rows 1, 2 and 4 would **stop the run**, because their reports were not kept and so cannot be shown to be complete.

## Probe results

Exit code, report written, and session state per probe. Stderr is empty unless shown. The "Reconciled" column is premium requests; AI credits were 0 throughout.

| Probe | Exit | Report | Reconciled | Session state on disk | Notes |
| --- | --- | --- | --- | --- | --- |
| normal (`mai-code-1.1-flash`) | 0 | yes | 0.25 | `events.jsonl`, `workspace.yaml`, no `session.db` | Pre-created 0600 empty file was replaced (new inode), mode 0600. |
| resume `--resume=<id>` | 0 | yes | +0.25 (report 0.50) | same dir reused | Opens with `session.resume`. Report is cumulative: 2 requests, same `sessionStartTime`. |
| `--session-id <fresh uuid>` | 0 | yes | 0.25 | new dir named by the UUID | `session.start` carries the requested ID; `result.sessionId` matches. |
| `--session-id <existing uuid>` | 0 | yes | +0.25 (report 0.50) | same dir | `session.resume`; cumulative report. Resumes rather than failing. |
| `--session-id <unknown uuid>` | 0 | yes | 0.25 | new dir named by the UUID | Silently creates; does not fail closed. |
| `--resume=<unknown uuid>` | 1 | no | 0 | none | `Error: No session, task, or name matched '<id>'.` plus a usage hint. Empty stdout. No session dir. |
| attach `.txt` | 1 | no | 0 | dir with `workspace.yaml`, no `events.jsonl`, stale `inuse.<pid>.lock` and `.hold` | `--attachment file type not supported (must be an image or native document): <path>`. Empty stdout. |
| attach image (PNG) | 0 | yes | 0.25 | normal | `user.message.attachments[]` records the file. |
| attach PDF | 0 | yes | 0.25 | normal | Model answered from the PDF. `supportedNativeDocumentMimeTypes: ["application/pdf"]`. |
| attach image with `--resume` | 0 | yes | +0.25 | same dir | Attachments work on resume. |
| attach 12 images | 0 | yes | 0.25 | normal | 12 accepted; no count limit seen. |
| attach 21 MB valid PNG | 0 | yes | 0.25 | normal | No size limit seen up to 21 MB. |
| attach missing file | 1 | no | 0 | dir without `events.jsonl` | `--attachment file not found: <path>`. |
| attach 30 MB of zeros as `.png` | 1 | no | 0 | none new | `--attachment file is not a valid image (contents do not match any supported image format): <path>`. Rejected on content, so the size limit is unobserved. |
| cap stop (`claude-haiku-4.5`, 300 tool calls) | 0 | yes | 0.33 | normal | Ran to completion; cap never reached (see below). |
| cap stop (`claude-sonnet-5`) | 1 | yes (zeros) | 0 | dir with `events.jsonl` | Model not available. |
| SIGTERM mid-tool | 143 | yes | 0.25 | `events.jsonl` (48 KB) | See below. |
| bad model | 1 | yes (zeros) | 0 | `events.jsonl` + `workspace.yaml` | `session.error` on stdout; stderr empty. |
| bad token | 1 | yes (zeros) | 0 | `workspace.yaml`, no `events.jsonl` | stdout is one `result` event. stderr: `Error: No authentication information found.` plus login hints. |
| resume of the bad-model session | 0 | yes | 0.25 | same dir | A session that failed on a model error is resumable. |
| resume of the pre-flight-failed dir | 1 | no | 0 | unchanged | `No session, task, or name matched`: a directory without `events.jsonl` is not resumable. |
| `--reasoning-effort high` | 0 | yes | 0.25 | normal | `session.start.reasoningEffort` is `"high"` (default `"medium"`). |
| `--reasoning-effort not-a-level` | 1 | no | 0 | none | `error: invalid value 'not-a-level' for '--reasoning-effort <level>'` plus `[possible values: none, minimal, low, medium, high, xhigh, max]`. |
| `--effort high` | 0 | yes | 0.25 | normal | Accepted as an undocumented alias; effort applied. |
| `--no-remote` | 1 | no | 0 | none | `error: --no-remote was removed. Use /remote off in a session; manage incoming connections in /environments.` |

### SIGTERM mid-run

SIGTERM went to the process group (as the plugin's `fkill(-pid)` does) two seconds after `tool.execution_start` for a `sleep 90` shell call. Copilot handled it gracefully:

- It emitted `abort`, then `agent.interrupted`, then `assistant.turn_end`, `session.usage_checkpoint`, `assistant.idle` and a final `result` event with `exitCode: 143`, within about 50 ms of the signal. SIGKILL was not needed.
- The process exited 143 (128 + SIGTERM) and wrote the usage report: 1 request, 0.25 premium requests, `aiCreditsStatus: "unavailable"`. `events.jsonl` ends with a `session.shutdown` carrying an `accountingSnapshot`.
- No `tool.execution_complete` event followed the start. The session directory was left without lock files.

## Usage report shape

Written with `--usage-output-file <path>` as a single pretty-printed JSON object (about 2 KB). Scrubbed samples are in `tests/fixtures/usage/`.

```json
{
  "totalPremiumRequestCost": 0.25,
  "totalUserRequests": 1,
  "totalNanoAiu": 0,
  "aiCreditsStatus": "unavailable",
  "totalApiDurationMs": 1460,
  "sessionStartTime": "<ISO-8601>",
  "codeChanges": { "linesAdded": 0, "linesRemoved": 0, "filesModifiedCount": 0, "filesModified": [] },
  "modelMetrics": {
    "<model>": {
      "requests": { "count": 1, "cost": 0.25 },
      "usage": { "inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0, "reasoningTokens": 0 },
      "cacheExpiresAt": "<ISO-8601>",
      "totalNanoAiu": 0,
      "aiCreditsStatus": "unavailable"
    }
  },
  "agentMetrics": { "main": { "totalApiDurationMs": 0, "totalNanoAiu": 0, "modelMetrics": { "<model>": { "requests": {}, "usage": {}, "totalNanoAiu": 0 } } } },
  "providerModelMetrics": [ { "provider": { "id": "copilot", "label": "GitHub Copilot", "kind": "copilot" }, "modelId": "<model>", "metrics": {}, "modelDisplayName": "<name>" } ],
  "currentModel": "<model>",
  "lastCallInputTokens": 0,
  "lastCallOutputTokens": 0
}
```

- `totalNanoAiu / 1e9` is the AI-credit total; `totalPremiumRequestCost` is the premium-request total. Per-model and per-agent entries repeat both. `usage` token counts live per model, not at the top level.
- **`aiCreditsStatus`** is the completeness marker, at the top level and per model. It is **not** always `unavailable`. Observed values and the conditions they appeared under:
  - `"unavailable"` (0 nano): every report from a run that made a model call on `mai-code-1.1-flash`, across all probe kinds (normal, resume, `--session-id`, attachments, SIGTERM, effort flags). 15 reports.
  - `"complete"` (0 nano, nonzero premium requests): both reports from `claude-haiku-4.5`: the model-selection `normal` run (1 request, 0.33) and the 300-tool-call `cap-stop` run (4 requests, 0.33). 2 reports.
  - absent: reports from runs that made no model call (bad model, unavailable model, bad token). All zeros, empty `modelMetrics`.
  - Within one model the value did not vary by probe kind. Only two models ever reached a model call, so the discriminator is **the model** as far as this data shows (it is unknown why one reports `complete` at 0 credits and the other `unavailable`). `complete` at 0 credits with a nonzero premium-request cost means this account's credits are not metered, not that the call was free. A `"partial"` value (mentioned by `copilot help billing`) was **not observed**.
  - Parser rule: only `complete` makes `totalNanoAiu` a trustworthy total, and only a `complete` total above 0 is a credit measurement; any other or missing value on a run that made model calls is partial or unavailable for credits. Always carry `totalPremiumRequestCost`.
- `agentMetrics` held only `main`. `invocationCount` (1.0.115) was **not** present on `main`; subagent entries were not observed.
- A run with no model call has an all-zero report with empty `modelMetrics`, `agentMetrics` and `providerModelMetrics`, and no `aiCreditsStatus`.
- `tests/fixtures/usage/synthetic-nonzero-credits.json` is **hand-derived** from `complete-status.json` (only the `totalNanoAiu` values changed, to 12.5 credits). It exists so parser tests can exercise nonzero credits; no live report has one.
- Other places the same totals appear: the `session.usage_checkpoint` event on stdout (`totalNanoAiu`, `totalPremiumRequests`), the `result` event's `usage.premiumRequests` (cumulative on resume), and `session.shutdown.data.accountingSnapshot` in `events.jsonl`.

## Answers to the plan's open questions

Observed unless marked otherwise.

- **Report shape and partial marker:** shape above. Marker is `aiCreditsStatus`; the `partial` value is not observable on this account (fallback: treat anything other than `complete` as not a trustworthy total).
- **Cap stop evidence: not observable.** The cap was accepted (`session.start.data.sessionLimits.maxAiCredits: 30`), but this account reports 0 credits, so the cap never accumulates. A 300-tool-call run completed with exit 0 and `aiCreditsStatus: "complete"`. No exit code, stderr text, JSONL event or report field distinguishes a cap stop. Unverified hints from the bundled JS: a `session_limits_exhausted.requested` event, a `session.session_limits_changed` event, and an interactive "Session limit reached" dialog (which `-p` cannot answer). **Fallback per the plan:** R12 degrades to a generic failure noting the cap may have been reached. **That needs the maintainer's sign-off in the PR.** A probe on an AI-credit-billed account would settle it.
- **Report timing on cancel and error:** written on SIGTERM, bad model and bad token, as well as success. Not written for pre-flight rejections (attachment, bad flag, unknown `--resume` UUID), which have no session.
- **Pre-created empty 0600 file:** Copilot replaces it (new inode, mode stays 0600) rather than writing in place. With no pre-created file it creates one at 0600. Not tested: a pre-created symlink.
- **Report on resume:** session-cumulative, including `requests.count`, `totalPremiumRequestCost` and `sessionStartTime`. The `result` event's `usage.premiumRequests` is cumulative too.
- **Persisted session state:** every launch that gets past argument and attachment validation creates `<COPILOT_HOME>/session-state/<id>/` with `workspace.yaml`, even on a model or auth error. `events.jsonl` exists once the session started, except on a bad token (none written). `session.db` is **never** written unless the agent's `sql` tool runs. A pre-flight attachment rejection leaves a directory with `workspace.yaml` and stale `inuse.<pid>.lock` and `.hold` files but no `events.jsonl`.
- **What "resumable" evidence means:** a session directory containing `events.jsonl` resumed successfully, including after a model error. A directory without it did not ("No session, task, or name matched"). So `events.jsonl`, not `session.db`, is the evidence. After SIGTERM `events.jsonl` is present (resume not exercised). Resumability of a bad-token directory (no `events.jsonl`) follows the same rule but was not exercised.
- **`--session-id` with a missing session:** does **not** fail closed; it creates the session with that UUID. With an existing session it resumes it. `--resume=<unknown uuid>` fails closed (exit 1). The plan's condition for switching UUID resume to `--session-id` is therefore not met: keep `--resume`.
- **Attachments on `--resume`:** work.
- **Attachment types:** images and native documents only. `.txt` is rejected before any session starts. PNG and PDF were accepted. The CLI validates image content.
- **Limits:** accepted 12 attachments in one call and a 21 MB PNG, the largest tested. No count or size ceiling was observed, so there is no provider limit to copy. Unit 2 must pick its own plugin policy (suggest provisional values no higher than the probe: at most 10 files and 20 MB each) and label them as policy, not provider limits. Cap minimum is 30 (help text); the maximum is not observable. Bundled-JS constants suggest an upper clamp of about `Number.MAX_SAFE_INTEGER / 1e9` credits (unverified).
- **Flags and values:** `--reasoning-effort` accepts `none, minimal, low, medium, high, xhigh, max` (model-dependent; an unsupported level for a model was not probed); an invalid value is rejected before any session (exit 1). `--attachment` is only valid in `-p` mode.

## Corrections to the six stale claims

1. **`--effort` is not the flag.** Help lists `--reasoning-effort <none|minimal|low|medium|high|xhigh|max>`. `--effort` still works as an undocumented alias (observed). Use `--reasoning-effort`.
2. **`--no-remote` is removed.** The CLI exits 1 with `--no-remote was removed. Use /remote off in a session`. Do not recommend it. (`--connect` is still listed.)
3. **Memory is off in `-p`.** Help: `--enable-memory` "Enable memory in prompt mode (disabled by default)". The `-p` tool list in 1.0.116 contains no `store_memory`.
4. **Billing is AI credits, with premium requests on legacy plans.** `copilot help billing` documents both; reports carry both.
5. **Hook events:** the list is now `sessionStart`, `sessionEnd`, `userPromptSubmitted`, `preToolUse`, `postToolUse`, `agentStop` and more; Claude Code names (`PreToolUse`, `Stop`, `SubagentStop`, `PreCompact`, `PostToolUseFailure`, `ErrorOccurred`, `SessionStart`, `SessionEnd`, `UserPromptSubmit`) are accepted, and `PermissionRequest`, `SubagentStart` and `Notification` keep camelCase fields. Hook files live in `$COPILOT_HOME/hooks` or `.github/hooks/*.json`.
6. **`--session-id <uuid>`** exists (1.0.51): it sets the UUID of a new session, or resumes an existing one.

Related drift found while probing:

- `COPILOT_HOME` moves config and state (default `~/.copilot`); `COPILOT_CACHE_HOME` moves downloaded CLI versions; XDG variables no longer move Copilot's files. At probe time the plugin's `resolveConfigDir` read `COPILOT_CONFIG_DIR`, which Copilot does not honor. #645 replaced it: both tools now spawn Copilot with an absolute operator `COPILOT_HOME`.
- `--sync-session[=on|off]` controls read-only history sync to the user's GitHub account (probes used `off`).
- `--output-format json` sessions now emit `session.error` for a failed model call, with `result.exitCode` 1.

## New flags (introduced in)

| Flag | First release | Verified on 1.0.116 |
| --- | --- | --- |
| `--reasoning-effort` | 1.0.4 | yes: `session.start.reasoningEffort` follows it |
| `--attachment` | 1.0.41 | yes: images and PDFs; `.txt` rejected |
| `--session-id` | 1.0.51 | yes: creates or resumes |
| `--max-ai-credits` | 1.0.67 | accepted (`sessionLimits.maxAiCredits`); behavior not observable here |
| `--usage-output-file` | 1.0.80 | yes: report shape above |

## JSONL drift against the parser

Checked against `parseJsonlLine` and `buildEnvelope` (`tests/jsonl-parser.test.ts`, "Copilot CLI 1.0.116 live captures"):

- **Unchanged:** `assistant.message` (type `message`), `tool.execution_start` and `tool.execution_complete` (types `tool_use`, `tool_result`) and `result` (type `usage`, with `sessionId`, `exitCode`, `usage`). The `result` event is always last and always present once a session started, including after SIGTERM and errors.
- **`result.usage`** now carries only `premiumRequests`, `totalApiDurationMs`, `sessionDurationMs` and `codeChanges`; no token counts. The envelope's `tokens` field is therefore this object, not token counts.
- **`assistant.message`** no longer has `outputTokens` or `requestId`; the parser's fields are `undefined` there.
- **Fixed in the parser:** `session.error` was classified `unknown`, so a model failure was invisible. It is now type `error`, carrying `errorType` and `message`. Nothing consumes the type yet; Unit 4/5 can use it for the `error` failure reason.
- **New events** (all `unknown` to the parser, which tolerates them): `session.start` (carries `sessionId`, `selectedModel`, `reasoningEffort`, `sessionLimits`), `session.resume`, `session.usage_checkpoint`, `model.call_start`/`model.call_finished`/`model.call_final_result`, `assistant.idle`, `abort`, `agent.interrupted`, `session.background_tasks_changed`, `tool.shell_output`, `assistant.tool_call_delta`. `session.start` is the first event and names the session before any model call, but not on a failed attachment or bad-token run.
- A bad-token run emits a single `result` event on stdout.
- All 1.0.116 captures were valid single-line JSON; the multi-line `transformedContent` defect seen in 1.0.40 did not recur.

## Follow-ups for later units

- **Done in #645:** `hasLocalCopilotSession` checks `events.jsonl` with `session.db` as a fallback, and the Copilot home comes from operator env only (`COPILOT_HOME`, then `COPILOT_CONFIG_DIR`, then `~/.copilot`), passed to the child as an absolute `COPILOT_HOME`.
- **Found after the probes (2026-11-30, live check on #645), fixed in #649:**
  - A non-interactive `--resume` without a prompt fails: exit 1, `No prompt provided. Run in an interactive terminal or provide a prompt with -p or via standard in.`. `copilot_resume` sent no prompt, so it could not complete on 1.0.116.
  - `-p <text>` breaks when the text starts with `-`. The CLI's argument parser reads it as a flag: `error: unexpected argument '--…' found`. The single-element form `--prompt=<text>` parses correctly. Confirmed live: a resumed run with prompt `--version please just reply with the word AGAIN.` completed with `AGAIN`.
- **Unit 3 parser:** key partial and unavailable on `aiCreditsStatus` as above; read `totalPremiumRequestCost` too, since credits may be 0 for premium-request users. Treat a missing or empty report file as `not-written` (expected for pre-flight rejections).
- **Unit 5:** a failed run's `failure.reason` can come from `session.error`; a cap stop cannot be detected on premium-request accounts and may not be detectable elsewhere without a live capture.
- **File an issue** for `copilot_delegate` `add_dir` validation (already noted in the plan).

## Re-probing a future CLI

The probe script and its scrubber were one-off dev tools. They were removed after review rounds kept finding edge cases in them, and the fixtures they produced are guarded by `tests/fixtures-scrub.test.ts` instead. To re-probe a newer CLI, redo the work by hand or write a new tool against this checklist.

1. **Budget rule.** Pick the budget unit **before the first launch**: AI credits if the account's reports show `aiCreditsStatus: "complete"` with credits above 0, otherwise premium requests (as on the 2026-11-30 account, which also needs a premium-request ceiling; that run used 10 with a margin of 2). Launch a probe only if `spent + 60 <= ceiling` in the chosen unit for credits (30 credits of cap plus 30 of soft-cap overshoot; the ceiling was 300 AI credits), or `spent + margin <= ceiling` for premium requests. Reconcile every launch from its own usage report, never from exit codes or logs. Use `totalNanoAiu / 1e9` as credits only when `aiCreditsStatus` is `complete` **and** the value is above 0; otherwise count `totalPremiumRequestCost`. **If spend in the chosen unit is incomplete, stop**: premium requests cannot reconcile an incomplete AI-credit report. Give **every launch a fresh, unique `--usage-output-file` path** so a timed-out resume cannot be reconciled against a stale report from an earlier launch. For a resume, count only the increase over the session's previous report. A launch is reconciled only by a valid report with present, numeric totals, or, with no report, by a positively identified pre-flight rejection (exit 1, a known rejection message on stderr, empty stdout, no `events.jsonl`). **Stop at the first launch that is not reconciled**: a timeout or kill without a usable report, an incomplete report, missing logs. Run the probes most likely to go unreconciled (SIGTERM mid-run, bad model) last.
2. **Pin the CLI.** Pass `--no-auto-update` and set `COPILOT_AUTO_UPDATE=false`, use an isolated `COPILOT_CACHE_HOME`, and check the exact version token from `copilot --version` (bounded by a timeout, no credential in the environment) before any spend. A mismatch aborts. See "Version trap".
3. **Credential scope.** The token must never appear in any process's argv (`ps` shows argv), and must not reach setup steps, the version check or helpers. Hold it in an unexported shell variable, in a shell that has already been sanitized (allow-listed environment, no tracing), and put it on the launch line only as an environment prefix:

   ```bash
   tok="$(gh auth token)"        # unexported; never echoed
   COPILOT_GITHUB_TOKEN=$tok copilot -p "Reply with the word OK." ...
   ```

   Bash applies a leading `VAR=value` assignment to the command's environment before it execs; the value is not an argument, so it does not show in `ps`. Do **not** use the external `env VAR=... copilot` form: there the token is an argument to `env`, so it is in argv. From a script language, set the child's environment directly instead, for example `Bun.spawn(['copilot', ...args], { env: { ...allowListed, COPILOT_GITHUB_TOKEN: token } })`. The bad-token probe overrides only its own launch. Never echo or trace the token or write it to a file, and run the child with an allow-listed environment.
4. **Private run directory.** Allocate a fresh 0700 directory with `mktemp -d` (umask 077) **outside the checkout**. Put `COPILOT_HOME`, `COPILOT_CACHE_HOME`, `HOME`, the working directory and the usage-file directory under it. Delete the volatile part on exit; raw captures hold session IDs, paths and prompts, so delete them too once the fixtures are written.
5. **Probe list.** Every probe passes `--max-ai-credits 30`, `--sync-session=off`, `--output-format json -s --allow-all-tools --no-ask-user`, a tiny prompt ("Reply with the word OK.") and the cheapest model, under a hard timeout (SIGTERM, then SIGKILL). Cap-stop is the only probe that needs a pricier model. Order:
   - normal (with a pre-created empty 0600 `--usage-output-file`), resume of that session, `--session-id` fresh, `--session-id` existing, `--session-id` unknown, `--resume` unknown UUID;
   - attachments: text file (rejected), image, PDF, image with `--resume`, 12 images, a large valid image, a missing file, a file that is not a valid image;
   - cap stop at 30 on an account that bills in AI credits (the 2026-11-30 run could not observe this);
   - `--reasoning-effort` valid and invalid, and the removed flags `--effort` and `--no-remote`;
   - SIGTERM to the process group mid-tool, then a bad model, then a bad token.
6. **What to record per probe.** Exit code; scrubbed stderr text; the last JSONL events and the `result` event; whether the usage file was written, its mode and inode before and after, and its full shape; whether session state persisted on disk (`events.jsonl`, `workspace.yaml`, `session.db`); the `aiCreditsStatus` and the model; and the reconciled spend with its basis.
7. **Scrub allowlist.** Build fixtures by keeping only the event fields a test needs, per event type, and dropping everything else. In particular drop inherited skill, agent, plugin and MCP server metadata, instruction text, streamed tool-call deltas and partial tool output, and any assistant reply text that is not a known synthetic string. Replace prompt text and completed tool arguments with markers, replace every UUID with a `00000000-0000-4000-8000-NNNNNNNNNNNN` placeholder (the session's own ID `...0001`), and rewrite home and scratch paths, emails and token-shaped strings. Never commit raw captures.
8. **Guard.** `tests/fixtures-scrub.test.ts` must pass before the fixtures are committed. It checks token prefixes, home and scratch paths, emails, non-placeholder UUIDs (outside the legacy allowlist), inherited metadata, streamed input, prompt text and the synthetic-reply allowlist. Extend its allowlist deliberately, not to make a failure go away.
