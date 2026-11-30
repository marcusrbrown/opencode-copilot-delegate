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

Unit 1 of the cost-and-controls plan. It settles the questions `copilot --help` leaves open, using `scripts/probe-copilot-cli.sh`, and corrects the six stale claims in [copilot-cli-capabilities-2026-04-27.md](./copilot-cli-capabilities-2026-04-27.md). Captures were taken 2026-11-30 04:08–04:25 UTC. Scrubbed fixtures are in `tests/fixtures/` (provenance in its README).

## Summary: what changes for the plan

| Finding | Effect |
| --- | --- |
| This account reports **0 AI credits** in every report (`totalNanoAiu: 0`, `aiCreditsStatus` is `unavailable` or `complete`). Premium requests are the only cost signal (`totalPremiumRequestCost`). | A real zero and "unavailable" are indistinguishable by `totalNanoAiu` alone. Parse `aiCreditsStatus`; never show 0 credits unless the status is `complete`. The cap cannot be exercised on a premium-request account (see Cap stop). |
| The usage report is **session-cumulative on resume**, and `result.usage.premiumRequests` on stdout is too. | The watermark design in the plan is right. |
| Copilot **writes the report on every path that starts a session**: success, resume, SIGTERM, model error, auth error. It writes none when the CLI rejects the call before a session starts. | Usage `not-written` is expected for pre-flight rejections. Cancel by SIGTERM still yields a report. |
| Copilot **replaces** a pre-created usage file (new inode, mode 0600); it does not write into it. | Reserve the name only, or tolerate replacement. The directory is the trust boundary. |
| `hasLocalCopilotSession` checks `session.db`, which 1.0.116 creates **lazily** (only after the agent's `sql` tool runs). None of the successful sessions had one. | **Live bug**: the UUID-resume preflight reports a normal session as missing on 1.0.116. The resumable marker is `events.jsonl`. |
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

- One isolated environment per script run: `COPILOT_HOME`, `COPILOT_CACHE_HOME`, `HOME` and cwd under a scratch directory outside the repository, removed by an `EXIT` trap. The credential came from `COPILOT_GITHUB_TOKEN`, set only for the script process, and the child ran with an allow-listed environment. Every probe passed `--max-ai-credits 30`, `--sync-session=off` and a hard timeout (SIGTERM, then SIGKILL).
- Spend rule: launch only if `spent + 60 <= 300` AI credits, track from each report, and stop on the first unreconciled probe.
- **Unit mismatch:** every report read `totalNanoAiu: 0`, so reconciled AI-credit spend is **0 for the whole session** and the rule could never bind. A premium-request ceiling (10, margin 2) was added to the script as a stand-in. Reconciled spend: **4.66 premium requests, 0 AI credits** across 33 launches: 25 reconciled from a report, 7 pre-flight rejections reconciled to zero from log evidence, and `attach-text`, which the script flagged unreconciled and was reconciled by hand (see below).
- Cheapest model found: `mai-code-1.1-flash` (0.25 premium requests per prompt). `claude-haiku-4.5` costs 0.33. `gpt-6-luna`, `gemini-3.8-flash`, `claude-haiku-5.5` and `claude-sonnet-5` are listed by `copilot help config` but returned `Model "<name>" is not available` on this account.
- **Judgment call on the stop rule:** the first multi-probe run stopped at `attach-text` (no report). It was reconciled to zero from independent evidence (stderr pre-flight rejection, empty stdout, no `events.jsonl` in the session directory) and probing resumed. The script now applies that rule for any probe with no report: reconcile to zero only when neither stdout nor the session event log shows a model call; otherwise stop.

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
- **`aiCreditsStatus`** is the completeness marker, at the top level and per model. Observed values: `"unavailable"` (0 nano; `mai-code-1.1-flash`), `"complete"` (0 nano; `claude-haiku-4.5`), and absent when no model call was made (error runs). `copilot help billing` says a "(partial)" subtotal means some calls reported no cost; a `"partial"` value is therefore likely but **not observed**, because this account never reports nonzero credits. Parser rule: only `complete` makes `totalNanoAiu` a trustworthy total; any other or missing value on a run that made model calls is partial or unavailable.
- `agentMetrics` held only `main`. `invocationCount` (1.0.115) was **not** present on `main`; subagent entries were not observed.
- A run with no model call has an all-zero report with empty `modelMetrics`, `agentMetrics` and `providerModelMetrics`, and no `aiCreditsStatus`.
- `tests/fixtures/usage/synthetic-nonzero-credits.json` is **hand-derived** from `complete-status.json` (only the `totalNanoAiu` values changed, to 12.5 credits). It exists so parser tests can exercise nonzero credits; no live report has one.
- Other places the same totals appear: the `session.usage_checkpoint` event on stdout (`totalNanoAiu`, `totalPremiumRequests`), the `result` event's `usage.premiumRequests` (cumulative on resume), and `session.shutdown.data.accountingSnapshot` in `events.jsonl`.

## Answers to the plan's open questions

Observed unless marked otherwise.

- **Report shape and partial marker:** shape above. Marker is `aiCreditsStatus`; the `partial` value is not observable on this account (fallback: treat anything other than `complete` as not a trustworthy total).
- **Cap stop evidence: not observable.** The cap was accepted (`session.start.data.sessionLimits.maxAiCredits: 30`), but this account reports 0 credits, so the cap never accumulates. A 300-tool-call run completed with exit 0 and `aiCreditsStatus: "complete"`. No exit code, stderr text, JSONL event or report field distinguishes a cap stop. Unverified hints from the bundled JS: a `session_limits_exhausted.requested` event, a `session.session_limits_changed` event, and an interactive "Session limit reached" dialog (which `-p` cannot answer). **Fallback per the plan:** R12 degrades to a generic failure noting the cap may have been reached. **That needs Marcus's sign-off in the PR.** A probe on an AI-credit-billed account would settle it.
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

- `COPILOT_HOME` moves config and state (default `~/.copilot`); `COPILOT_CACHE_HOME` moves downloaded CLI versions; XDG variables no longer move Copilot's files. The plugin's `resolveConfigDir` reads `COPILOT_CONFIG_DIR`, which Copilot does not honor.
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

- **Fix `hasLocalCopilotSession`** to check `events.jsonl` (and keep `resolveConfigDir` aligned with `COPILOT_HOME`). On 1.0.116 the current `session.db` check reports normal sessions as missing. Unit 4 owns the preflight; this may deserve a hotfix on its own.
- **Unit 3 parser:** key partial and unavailable on `aiCreditsStatus` as above; read `totalPremiumRequestCost` too, since credits may be 0 for premium-request users. Treat a missing or empty report file as `not-written` (expected for pre-flight rejections).
- **Unit 5:** a failed run's `failure.reason` can come from `session.error`; a cap stop cannot be detected on premium-request accounts and may not be detectable elsewhere without a live capture.
- **File an issue** for `copilot_delegate` `add_dir` validation (already noted in the plan).

## Reproduction

```bash
COPILOT_GITHUB_TOKEN="$(gh auth token)" \
COPILOT_BIN="$(mise which copilot)" PROBE_ROOT=<scratch dir outside the repo> \
  bash scripts/probe-copilot-cli.sh run [probe ...]
bash scripts/probe-copilot-cli.sh list
bash scripts/probe-copilot-cli.sh scrub jsonl|usage <in> <out>
```
