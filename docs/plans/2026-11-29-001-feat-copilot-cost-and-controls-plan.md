---
title: "feat: Copilot delegation cost and controls"
type: feat
status: active
date: 2026-11-29
origin: docs/brainstorms/2026-11-29-copilot-cost-and-controls-requirements.md
---

# feat: Copilot delegation cost and controls

## Overview

`copilot_delegate` and `copilot_resume` gain optional reasoning effort and an AI-credit cap. `copilot_delegate` also gains workspace attachments. Every delegation starts with a plugin-chosen Copilot session ID and captures Copilot's usage report. Cost appears in the `copilot_output` envelope and in `/copilot-status` on both hosts, as row states, a detail view for finished tasks, and a running total for the server process. A live probe of the pinned CLI comes first: that is the only way to answer the questions help output leaves open (see origin: `docs/brainstorms/2026-11-29-copilot-cost-and-controls-requirements.md`).

## Problem Frame

OpenCode users can't see what a delegation cost or bound its spend, and OpenCode's model can't tune Copilot's reasoning. The plugin passes the same fixed flags it used against Copilot CLI 1.0.36. The CLI it now runs (1.0.116) has a usage report, a soft credit cap, reasoning effort, settable session IDs and attachments. The capability research doc is stale in six places. (See origin: Problem Frame.)

## Requirements Trace

- **Controls:** R1 effort, R2 credit cap, R3 workspace attachments, R4 effort and cap on resume, R5 no plugin config, R6 soft-cap note in the tool description, R6a older-CLI policy.
- **Session identity:** R7 plugin-chosen session ID from the start, R8 resumability reported at the end, R9 UUID resume never silently starts fresh.
- **Cost:** R10 usage capture, R11 envelope usage with unavailable, partial and resume-delta states, R12 a cap note on generic failures (no distinct reason until a capture exists).
- **Status UI:** R13 row states, R14 detail view for finished tasks, R15 per-process total counting each session once (V1 and V2).
- **Privacy and lifecycle:** R16 no plugin transmission, R17 owner-only temporary usage files, R18 startup sweep, R19 untrusted-input parsing.
- **Docs:** R20 research-doc refresh with a live capture, R21 README.
- **Success criteria** carried from the origin: cost visible without leaving OpenCode, partial or missing data always labelled, bad caps and attachments fail before spend, early-dying runs still report their session ID.

## Scope Boundaries

- No plan, autopilot or fleet modes; no ACP or `@microsoft/copilot-sdk` channel; no permission profiles or per-agent tools; no cloud Tasks API.
- No plugin config, no default or required cap, no cost history across restarts, no live cost for running tasks, no cost in the completion notice beyond the cap-stop reason.
- No attachment roots beyond the workspace, and no sensitive-file deny-list.
- `connect` is not revisited.

### Deferred to Separate Tasks

- Resume and recent sessions from the TUI: remaining Units 4–6 of `docs/plans/2026-05-02-001-feat-copilot-session-continuity-resume-connect-plan.md`.
- Validating `add_dir` on `copilot_delegate`. It was found unvalidated during research, but it is outside this scope; file it as an issue.
- Moving the duplicated `MAX_CONCURRENT` limit into a shared module. It serves no requirement here.

## Context & Research

### Relevant Code and Patterns

- **Argument building:**
  - `src/tools/delegate.ts` builds argv inline.
  - `src/tools/resume.ts`: `launchResume`, `validateResumeInputs`.
  - Both tools duplicate `appendRepeatedFlag` and `MAX_CONCURRENT`, and both return validation errors as `JSON.stringify({ error })`.
- **Path validation:** `src/runtime/continuity-validation.ts` has `validatePathUnderAllowedRoots`, `canonicalizeRoots`, `isWithin` and `tryRealpath`. It rejects `--` prefixes and accepts paths that don't exist (ENOENT), so attachments need a stricter variant.
- **Schemas on both hosts:** schemas use `tool.schema` from `src/lib/tool.ts`. V1 normalization lives in `src/lib/normalize-tool-arg-schemas.ts`; V2 reads the raw zod as Standard Schema. `tests/host-v2.test.ts` guards real V2 conversion.
- **Lifecycle:**
  - `src/runtime/subprocess.ts` defines `spawnCopilot` with three terminal paths: close then `finalizeTask`; close while cancelling; and `child.once('error')`. `completionPromise` resolves synchronously in the close handler.
  - `assignCopilotSessionId` reads the ID only from the terminal `result` event.
  - `failureReason` has one value, `'no-output'`.
- **Late fields:** `src/runtime/notify.ts` `attachCompletionPipeline` back-patches a fixed list of late fields onto the registry `TaskState`, and new fields must be added to it. `buildNotificationText` handles `failureReason`.
- **Envelope:** `src/runtime/envelope.ts` has `buildEnvelope` and a JSONL-derived `tokens` (`extractTokens`), which stays for compatibility. `failureReason` is not in the envelope yet.
- **Registry and status:** `src/runtime/task-registry.ts` keeps `processGlobal('task-registry')` and never prunes; `cleanupAll` and `deleteTask` are the only removals. `src/runtime/task-status.ts` `setStatus` moves forward only and is idempotent on terminal states.
- **RPC:** `src/runtime/rpc-contract.ts` defines a strict `TaskListItemSchema`. `src/runtime/rpc-server.ts` `handleTasksList` and `mapTask` return only running and cancelling tasks, and `tests/rpc-server.test.ts` pins that behavior.
- **TUI:**
  - `src/tui/status-format.ts` holds the shared formatters.
  - `src/tui/status-dialogs.tsx` (V1) disables non-running rows and shows an empty alert.
  - `src/tui/status-flow-v2.ts` (V2) relists when a non-running row is picked.
- **Per-process files and sweeps:**
  - `src/runtime/rpc-paths.ts`: `defaultPortFileBaseDir`, `assertSafeSessionDiscriminator`.
  - `src/runtime/rpc-port-sweep.ts`: lstat, grace window, entry cap, injectable liveness, non-recursive rmdir.
  - `src/runtime/pid-file.ts`: 0700 directory, `O_EXCL|O_NOFOLLOW` 0600 files, `assertNotSymlink`.
  - `src/runtime/orphan-reaper.ts` `defaultIsPluginAlive`.
  - `src/core/process.ts` `initializeProcess` and teardown. `src/runtime/process-core.ts` `ProcessResources` is threaded through `src/hosts/v1.ts`, `src/hosts/v2.ts` and `src/core/tools.ts`. V1 never tears down and relies on `src/lib/rpc-cleanup.ts`.
- **Process-wide state:** `src/lib/process-global.ts` `processGlobal`, which tests reset with `_resetProcessGlobal`.
- **Sanitizing:** `src/lib/ansi.ts` `stripAnsi` strips ANSI only, not other control characters.
- **Session probe:** `src/runtime/continuity-checks.ts` `hasLocalCopilotSession`, `isCopilotSessionUuid`.
- **Test fakes:**
  - `tests/tools.test.ts` `makeFakeCopilotBin`, `tests/resume.test.ts` `makeFakeResumeBin`, `tests/subprocess.test.ts` `makeFakeCopilotBin`.
  - `tests/helpers/env.ts` `overrideEnv` and `setEnv`.
  - `tests/fixtures/bin/copilot`, the host-contract shim, ignores its arguments.

### Institutional Learnings

- `docs/solutions/ui-bugs/re-entrant-dialog-close-froze-copilot-status-on-escape-2026-05-02.md`: the host owns dialog teardown. Never call `clear()` or pass `onClose`. Use a deferred reopen on V1, sequential promise dialogs on V2, and set the V2 size after showing.
- `docs/solutions/logic-errors/stale-rpc-port-files-leaked-per-pid-cache-dirs-2026-11-21.md`: exit hooks miss crashes. Sweep with dead-PID and age gates, fail closed, bound the work, and remove empty directories.
- `docs/solutions/integration-issues/v2-silent-zero-tools-normalize-tool-arg-schemas-2026-11-21.md`: new args must survive V2 Standard Schema conversion, so test real registration of all four tools.
- `docs/solutions/test-failures/test-env-restore-undefined-string-and-wall-clock-race-flakes-2026-11-21.md`: delete env keys that were unset, use gates rather than sleeps, inject clocks, and reset `globalThis` state in both `beforeEach` and `afterEach`.
- `docs/solutions/integration-issues/two-entrypoint-rpc-tui-hardening-2026-05-01.md`: TUI and RPC failures must never disable tools; guard stale async responses.
- `docs/solutions/workflow-issues/isolate-opencode-live-check-rig-outside-checkout-2026-11-21.md`: live checks run outside the checkout with fakes that fail loudly.

### External References

Copilot CLI 1.0.117 `copilot --help` and `copilot help billing|limits|monitoring|sessions`, plus release notes via `gh api repos/github/copilot-cli/releases`:

- **Flag introduction versions:**

  | Flag | First release |
  |---|---|
  | `--reasoning-effort` | 1.0.4 |
  | `--attachment` | 1.0.41 |
  | `--session-id` | 1.0.51 |
  | `--max-ai-credits` | 1.0.67 (minimum 30; NaN and Infinity rejected from 1.0.107) |
  | `--usage-output-file` | 1.0.80 (per-agent `invocationCount` from 1.0.115) |

- **Usage report fields:** `totalNanoAiu` (1e9 nano-AIU = 1 AI credit), `totalPremiumRequestCost`, `modelMetrics`, and `agentMetrics` (`main` plus one entry per subagent). The nested shape and the partial marker are undocumented.
- **Cap behavior:** soft and session-wide, cumulative across resume. The next model call after the cap is blocked, and the prompt fails with a session-limit error.
- **Precedence:** an explicit `--reasoning-effort` wins over agent frontmatter (1.0.88).

## Prior-Art Survey

```json
{
  "schema_version": 2,
  "verdict": "extend",
  "scope": "src/ (runtime, tools, core, hosts, tui, lib) and tests/ of opencode-copilot-delegate",
  "freshness": {
    "vcs_reference": "367d64504820cac627a1c7283e3a20429829cd29"
  },
  "budget": {
    "max_search_passes": 4,
    "max_candidate_inspections": 15,
    "exhausted": false
  },
  "candidates": [
    {
      "path_or_symbol": "src/runtime/envelope.ts: extractTokens / TokenUsage",
      "description": "Reads usage from the JSONL result event into envelope tokens; no credits, per-model or per-subagent data, no file-based report.",
      "disposition": "insufficient",
      "insufficiency_reason": "Sources usage from the event stream, not the child-written report; kept as-is for compatibility."
    },
    {
      "path_or_symbol": "src/runtime/subprocess.ts: spawnCopilot / finalizeTask / close handler",
      "description": "Owns per-task terminal handling across exit, cancel and error paths.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "src/runtime/notify.ts: attachCompletionPipeline",
      "description": "Back-patches late fields onto the registry task and builds the completion notice from failureReason.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "src/runtime/task-registry.ts: TaskState / processGlobal('task-registry')",
      "description": "Process-wide in-memory task map, never pruned.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "src/lib/process-global.ts: processGlobal",
      "description": "Symbol.for-keyed globalThis slots shared across module instances.",
      "disposition": "reuse"
    },
    {
      "path_or_symbol": "src/runtime/rpc-port-sweep.ts: sweepStalePortFiles",
      "description": "Startup sweep of dead processes' per-discriminator files (lstat, grace, liveness probe, non-recursive rmdir).",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "src/runtime/orphan-reaper.ts: defaultIsPluginAlive",
      "description": "kill(pid,0) liveness probe with EPERM treated as alive.",
      "disposition": "reuse"
    },
    {
      "path_or_symbol": "src/runtime/pid-file.ts: assertNotSymlink / O_EXCL|O_NOFOLLOW 0600 writes",
      "description": "Symlink-safe owner-only file I/O for the per-process ledger.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "src/runtime/rpc-paths.ts: defaultPortFileBaseDir / assertSafeSessionDiscriminator",
      "description": "Per-process directory key and single-segment path guard.",
      "disposition": "reuse"
    },
    {
      "path_or_symbol": "src/runtime/rpc-contract.ts + rpc-server.ts: TaskListItemSchema / handleTasksList",
      "description": "Strict contract and list route returning running and cancelling tasks only.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "src/runtime/continuity-validation.ts: validatePathUnderAllowedRoots",
      "description": "Realpath containment against allowed roots; accepts missing paths, no file-type or size checks.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "src/core/process.ts: initializeProcess / src/runtime/process-core.ts",
      "description": "Process init (reap, RPC) and teardown; resources threaded to both hosts and tool options.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "src/tui/status-format.ts, status-dialogs.tsx, status-flow-v2.ts",
      "description": "Pure row formatters plus V1 and V2 list and cancel flows; finished rows disabled.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "src/lib/ansi.ts: stripAnsi",
      "description": "Strips ANSI sequences only.",
      "disposition": "extend"
    }
  ],
  "excluded_scopes": []
}
```

## Key Technical Decisions

- **Probe first, then lock the contracts:** help output doesn't define the report's nested shape, the partial marker, cap-stop evidence, or report timing on cancel and error. Unit 1 records PII-scrubbed fixtures, and the parser and cap-stop detection are written against them. When a probe can't settle a question, the code keeps the conservative default: usage unavailable, a generic failure, resumability unknown.
- **The terminal state is published after enrichment:** a task stops being terminal-visible the moment the child exits. It sits in an internal finalizing step until usage is read, resumability is probed and the total is updated. Then status, envelope fields and the notice are published once. Blocking `copilot_output` waits through finalizing within its existing timeout. Non-blocking output, and the RPC, report the task as still running and not cancellable. This removes the race where a blocking call returns without usage.
- **One active task per session:** while a task on a Copilot session is running or finalizing, `copilot_resume` of that session returns a structured error. The process keeps one writer per session, so reports for a session arrive in order.
- **Resume cost uses a per-session watermark and sequence:** per Copilot session ID, the process keeps a watermark (the highest cumulative credits it has counted), the last report, and a flag saying whether the sequence is clean. That flag is false after a run with no report, or after a partial report.
  - **Total:** a new report adds `max(0, report - watermark)` to the running total and raises the watermark. A fresh session (from `copilot_delegate`) starts at 0. A session first seen through a resume starts at its first report, which is not counted. This never counts spend twice, even when reports arrive out of order.
  - **Per-run label:** a task is labelled `scope: 'run'` only when its baseline came from the immediately preceding task on that session, and that report was complete. Every other case gets `scope: 'session'`, showing the cumulative figure. No published per-run figure is ever negative.
  - **Discontinuities:** any of these breaks attribution: a missing report, a partial report, or a report below the watermark. The task is labelled session scope, and the sequence becomes unclean.
  - **Recovery:** a later report that is complete and at or above the watermark is still labelled session scope, but it becomes the clean baseline for the next run.
  - **Outside this process:** use of the same session outside this process cannot be detected. Its spend shows up in the next difference. The README says so, and the total is labelled as observed session growth (see origin: Key Decisions).
- **UUID resume stays on `--resume`:** it switches to `--session-id` only if Unit 1 shows that flag fails when the session is missing. The existing `hasLocalCopilotSession` preflight stays either way. New delegations always use a fresh plugin-generated UUID via `--session-id`.
- **CLI capability gate:** `copilot --version` is read lazily once per process and cached in `processGlobal`. A table in the controls module maps each flag to its first version. Each flag is gated on its own version. If a call asks for a control the CLI lacks, it gets a structured upgrade error. The always-on `--session-id` (1.0.51) and `--usage-output-file` (1.0.80) are each left out when the CLI is too old for that flag, and only that feature degrades. If the version can't be read, every flag is treated as supported and the CLI's own error surfaces.
- **Four new runtime modules, no more:**
  - `controls.ts`: the effort enum, cap bounds, attachment validation, the capability table and version cache, argv assembly, and the shared `appendRepeatedFlag`, which would otherwise be copied a third time.
  - `usage-report.ts`: the pure, bounded parser.
  - `usage-store.ts`: the directory, reservation, read and sweep.
  - `usage-accounting.ts`: the pure watermark and sequence logic.

  The sweep lives in `usage-store.ts` rather than in `rpc-port-sweep.ts`, because it unlinks per-task files rather than one known file name. It reuses `defaultIsPluginAlive` and the same lstat, grace and cap rules.
- **Validation errors come from the tool, not the schema:** the zod fields stay permissive (optional string or number with descriptions). The range and enum checks run in `execute`, so AE1's message naming the range comes out identically on V1 and V2. That way V2's schema conversion never turns a range mistake into a host-level schema error.
- **Usage files:**
  - **Directory:** each process gets `<state dir>/copilot-delegate/usage/<pid>/`, created 0700. The state directory follows `pid-file.ts`'s `XDG_STATE_HOME` convention.
  - **Reservation:** before spawning, the plugin reserves `<taskId>.json` at 0600 with `O_EXCL|O_NOFOLLOW`. Unit 1 confirms that Copilot writes into a pre-existing file. If it doesn't, the plugin reserves only the name and creates nothing.
  - **Read:** Copilot, which runs with `--allow-all-tools`, may have swapped the file, so the read is defensive. It opens with `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`, then `fstat`s the descriptor and requires a regular file. It reads at most bound+1 bytes, and anything else is `malformed`. The plugin then unlinks the path.
  - **Record cleanup:** `deleteTask` and `cleanupAll` also unlink a task's reserved file.
  - **Sweep:**
    - It accepts only directory names matching `^[1-9][0-9]*$` that `lstat` as real directories, and lists a bounded number of entries in each.
    - It unlinks only regular files named `<taskId>.json`, and never follows a link.
    - It then removes the directory with a non-recursive `rmdir`.
    - It leaves in place any directory that holds anything unexpected.
    - A confirmed-dead PID's directory is removed without waiting for the grace period.
- **Untrusted report:** parsing is bounded in bytes and depth. Numbers must be finite and non-negative. Model and subagent names have ANSI and other control characters stripped and are length-capped. Unknown fields are ignored. A malformed report means usage is unavailable and never fails the task.
- **Listing finished tasks:** `/tasks/list` returns running, cancelling and finalizing tasks plus the most recent finished tasks, up to a fixed cap of 20. The total is computed from the per-session accumulator, not from the listed rows, so rows can roll off without changing it. The response gains a `usageTotal` object.
- **Envelope shape:**
  - `usage` is a discriminated union, and every terminal task carries one of these two forms:
    - `{ state: 'available', scope: 'run' | 'session', primaryUnit: 'credits' | 'premiumRequests', creditsComplete, partial, credits, premiumRequests, tokens, byModel, byAgent }`. `primaryUnit` is `credits` only when `aiCreditsStatus` is `complete` **and** the credit total is above 0; otherwise it is `premiumRequests`. A `complete` status with 0 credits and a non-zero premium cost means credits aren't metered on the account, not that the run was free (`tests/fixtures/usage/complete-status.json`). `credits` is omitted rather than reported as 0 unless the status is `complete`.
    - `{ state: 'unavailable', reason: 'not-written' | 'malformed' | 'unsupported-cli' | 'read-timeout' }`, where `not-written` covers both a missing file and an empty reserved file; the task status says whether it was cancelled.
  - Every failed task gets a `failure` field: `{ reason: 'no-output' | 'error', exitCode?, cap?, capMayHaveBeenReached? }`. Unit 1 found no cap-stop signal, so there is no distinct `credit-cap` reason (see Deferred to Implementation).
  - `session` is `{ id, resumable: 'yes' | 'no' | 'unknown' }`.
  - The legacy `tokens` and `copilot_session_id` fields stay as they are.
  - The RPC contract carries the same `failure` (with `cap`) and `session` shapes.

## Open Questions

### Resolved During Planning

- **Which CLI version first supports each flag:** answered by the release notes listed under External References. R6a sets the policy for older CLIs.
- **Agent `reasoning-effort` vs the call's value:** the explicit flag wins, and the tool description says so.
- **Task ID vs session ID:** they stay separate, because several tasks can share a session.
- **Attachment roots:** workspace only. The workspace is OpenCode's project directory, which resume validation already uses as its root; the delegation's `cwd` does not change it.
- **Resume attribution:** serialize resumes per session and label any ambiguous figure as a session total (Marcus, 2026-11-29).
- **Attachment swap window:** narrow it and document what remains: re-check before spawn, and reject hard links.
- **Probe credits:** Marcus approved live probes during implementation, with a best-effort ceiling of 300 credits (approved 2026-11-29). Copilot has no hard spend limit: the per-probe cap is soft, and a probe that is cancelled or times out may spend credits without reporting them. The script therefore follows these rules:
  - Launch a probe only if `spent + 60 <= 300`, which allows for the 30-credit cap plus 30 credits of overshoot.
  - Count only the extra spend a resume adds.
  - Stop on the first probe whose spend can't be reconciled.
  - Each probe has a 30-credit cap and a hard timeout.

### Deferred to Implementation

Unit 1 answered these with live probes on CLI 1.0.116. Evidence is in `docs/research/copilot-cli-1.0.116-live-probes-2026-11-29.md` and the fixtures under `tests/fixtures/`.

- **Report shape:** observed. Fields are `totalPremiumRequestCost`, `totalUserRequests`, `totalNanoAiu`, `aiCreditsStatus`, `modelMetrics`, `agentMetrics.main` and `providerModelMetrics`. `aiCreditsStatus` is `complete`, `unavailable`, or absent when no model call was made. A `partial` value was never seen. The parser treats any value other than `complete` as an untrustworthy credit total. On premium-request billing (Marcus's account), `totalNanoAiu` is always 0. The status depends on the model: `unavailable` on every `mai-code-1.1-flash` run (15 reports), but `complete` on both `claude-haiku-4.5` runs, with 0 credits and 0.33 premium requests. Premium requests are the real figure, at 0.25 per prompt on the cheapest model. The display rule therefore keys on a non-zero complete credit total, not on the status alone. Unit 1 recorded 4.41 premium requests (between 4.41 and about 4.74; see the research doc's ledger).
- **Cap-stop evidence:** not observable. No exit code, stderr text, event or report field identifies a cap stop, and on premium-request billing the cap was never reached. Marcus approved the fallback (2026-11-29). A failed run that had a cap set, and whose report shows AI-credit spend at or above it, keeps `failure.reason: 'error'` and gets `capMayHaveBeenReached: true`. There is no `credit-cap` reason until a real capture exists, which is a follow-up issue.
- **Report timing:** observed.
  - Written: on success, on SIGTERM (Copilot aborts within about 50 ms, emits `result` with exit code 143, and exits 143), on a bad model and on a bad token.
  - Not written: on any pre-flight rejection, such as a bad attachment, an unknown `--resume` UUID, or an invalid or removed flag.
- **Persisted session state:** observed.
  - `events.jsonl` marks a resumable session. A session that hit a model error still resumes.
  - A directory with only `workspace.yaml` (a pre-flight failure) does not resume.
  - `session.db` appears only when the agent's `sql` tool runs.
  - The UUID preflight used to check only `session.db`, so it refused normal sessions. #645 fixed that: it accepts `events.jsonl` or `session.db`, and both tools spawn Copilot with an absolute operator `COPILOT_HOME`. Unit 4 builds on it.
  - A non-interactive `--resume` needs a prompt, and `-p <text>` breaks when the text starts with `-`. #649 gives `copilot_resume` an optional prompt (default "Continue where you left off.") and passes prompts as `--prompt=<text>` on both tools. Unit 2 builds its argv on that form.
- **`--session-id` with a missing session:** observed. It silently creates a session with that UUID. `--resume=<unknown uuid>` fails closed. UUID resume therefore stays on `--resume`, and new delegations use `--session-id <fresh uuid>`.
- **Pre-created usage file:** observed. Copilot replaces it with a new inode at mode 0600 rather than writing into it. Reserving the name with an `O_EXCL` placeholder still prevents name collisions, but the directory is the trust boundary, and the read-time `fstat` check is what matters.
- **Attachments on `--resume`:** observed working. A follow-up can extend R4.
- **Attachment types and limits:**
  - Only images and PDFs are accepted. A `.txt` was rejected before any session started.
  - No ceiling was seen: 12 files and a 21 MB PNG were both accepted.
  - Per Marcus's decision, the plugin allowlists `.png .jpg .jpeg .gif .webp .pdf` and sets its own limits: at most 10 files and 20 MB each.
  - The cap maximum could not be observed. Use a plugin bound of 10000.
- **CLI version trap:**
  - Observed: the npm `bin/copilot` runs the newest version in the CLI's own package cache (`$COPILOT_CACHE_HOME/pkg/<platform>/`), not the installed one. Auto-update had already put 1.0.117 there.
  - The plugin passes no `--no-auto-update`, so it runs whatever the user's cache holds.
  - The capability gate must therefore read `copilot --version` from the same invocation path the plugin spawns. The gate does not pin the version.
- **Other drift:**
  - Observed: `session.error` is now parsed as an `error` event (fixed in Unit 1).
  - `result.usage` carries no token counts, and `assistant.message` dropped `outputTokens` and `requestId`. The legacy envelope `tokens` field therefore reads `premiumRequests` only.

## High-Level Technical Design

> *This illustrates the intended approach and is directional guidance for review, not implementation specification. The implementing agent should treat it as context, not code to reproduce.*

```mermaid
stateDiagram-v2
  [*] --> running: spawn (session ID + reserved usage file)
  running --> cancelling: copilot_cancel
  running --> finalizing: child close / error
  cancelling --> finalizing: child close
  finalizing --> completed: read usage, probe session, fold total
  finalizing --> failed: same, with failure reason (no-output / error, plus cap note)
  finalizing --> cancelled: same, after cancel
  completed --> [*]
  failed --> [*]
  cancelled --> [*]
```

`finalizing` is internal. Status readers see it as running and not cancellable. The notice fires once, on the publish edge.

## Implementation Units

**Phase A: CLI contract**

- [x] **Unit 1: Live Copilot CLI probes and research-doc refresh**

**Goal:** Settle the questions help output leaves open, record them as fixtures, and refresh the research doc.

**Requirements:** R20; informs R8, R9, R11, R12

**Dependencies:** None. Marcus approved live probes.

**Files:**
- Modify: `docs/research/copilot-cli-capabilities-2026-04-27.md`. Either refresh it in place with a dated version header, or supersede it with a new dated doc that the old one links to.
- Create: `tests/fixtures/usage/*.json` (scrubbed usage reports: normal, partial if observable, cap-stop, resume second run)
- Create: `tests/fixtures/normal-run-1.0.116.jsonl` (the R20 live capture), plus `tests/fixtures/cap-stop.jsonl` and an error-exit capture, if they are distinct
- Modify: `tests/fixtures/README.md` (provenance rows)
- Created, then removed: a one-off probe script and scrubber (`scripts/probe-copilot-cli.sh`, `scripts/probe-scrub.ts`). Review kept finding edge cases in a tool that had run once, so Marcus chose to delete them (2026-11-29). The re-probe procedure is the "Re-probing a future CLI" checklist in `docs/research/copilot-cli-1.0.116-live-probes-2026-11-29.md`.
- Test: `tests/jsonl-parser.test.ts` (normal-run capture parsed: expected event types and `result` fields); `tests/fixtures-scrub.test.ts` (new scrub check)

**Approach:**
- Run against the pinned CLI (`mise.toml`) in an isolated scratch directory with an isolated `COPILOT_HOME`. Verify the pin with a clean install first; the research found a cached-binary trap.
- Probe each case: a normal `-p` run; SIGTERM mid-run; a forced error (bad model); a cap stop at 30 credits; a second run resuming the first run's session ID; `--session-id` with an unknown UUID; and an attachment (image plus document), with and without `--resume`.
- Order the probes so the ones that may leave spend unreconciled run last: SIGTERM mid-run, then the forced error. A stop on unreconciled spend then costs the fewest answers. Questions left unanswered fall back to the conservative defaults.
- For each probe, record the exit code, the stderr text, the last JSONL events, whether the report was written, the report's shape, and whether session state persisted.
- Also record whether Copilot writes into a pre-created empty file at the usage path, and whether an empty report or no report results when it doesn't.
- Credentials: the isolated `COPILOT_HOME` gets them from an environment variable set for the script run, never from a copied config. The script never enables xtrace or prints its environment, and it deletes the scratch home on exit (trap).
- Scrub the fixtures:
  - Apply the existing standard: no usernames, paths, tokens or prompt content.
  - Replace session UUIDs with fixed placeholders.
  - Remove account, org and enterprise names, quota and entitlement values, and request IDs.
- Correct the six stale claims and document the five flags, with the version each was introduced.

**Test scenarios:**
- Happy path: the normal-run capture parses through `parseJsonlLine`, the event types match what `buildEnvelope` expects, and the `result` event carries the fields the envelope reads. Any drift is recorded in the research doc and fixed in the parser.
- Edge case: the scrub test fails on any non-placeholder UUID and on any `ghp_`, `gho_` or `github_pat_` prefix in `tests/fixtures/`.
- `tests/docs-frontmatter.test.ts` still passes.

**Verification:**
- Every open question under "Deferred to Implementation" has a recorded answer, or "not observable" with the fallback chosen.
- The PR records the launch decisions and reconciled spend for each probe, plus any probe whose spend went unreconciled.

**Phase B: Foundations**

- [ ] **Unit 2: Shared controls, validation and CLI capability gate**

**Goal:** One module owns the new arguments, so delegate and resume share validation and argv assembly.

**Requirements:** R1, R2, R3, R4, R5, R6, R6a

**Dependencies:** Unit 1 for the attachment and cap limits. A provisional constant is fine until those are known.

**Files:**
- Create: `src/runtime/controls.ts` (effort levels, cap bounds, attachment validation, capability table and cached version read, argv builder, shared `appendRepeatedFlag`)
- Modify: `src/runtime/continuity-validation.ts` (export the shared root helpers; add a regular-file validator that rejects missing paths)
- Modify: `src/tools/delegate.ts` and `src/tools/resume.ts` (new optional args, with `.describe()` text covering the soft cap (R6), the effort precedence, and, on resume, that the cap counts the session's earlier spend; both call the shared module)
- Test: `tests/controls.test.ts`, `tests/tools.test.ts`, `tests/resume.test.ts`, `tests/continuity-validation.test.ts`, `tests/host-v2.test.ts`

**Approach:**
- Range and enum checks return `{ error }` from `execute`, before spawn.
- An attachment is accepted only if it meets all of these:
  - an absolute path, not starting with `--`;
  - a readable regular file with a link count of 1;
  - an allowlisted image or PDF extension (`.png .jpg .jpeg .gif .webp .pdf`);
  - inside the canonical project directory, which is the workspace;
  - within the count and size limits.
- The plugin passes the resolved real path, and re-checks it with `lstat` immediately before spawn.
- A swap window remains between that re-check and Copilot opening the file. The README documents it.
- The capability gate runs before spawn. A requested control the CLI doesn't support produces an upgrade error that names the required version.
- No config surface.

**Execution note:** Implement test-first. Each validation branch is a behavioral contract.

**Patterns to follow:** `validateAddDirs` and `validateCwd` error shapes; the `MAX_CONCURRENT` check in `src/tools/delegate.ts`.

**Test scenarios:**
- Happy path: effort `high` plus cap 40 plus one workspace file produces the matching argv flags. Omitting all three adds no new flags (AE7).
- Error path: a cap of 10 (AE1), a non-integer, NaN, or a value above the maximum each return an error naming the range and spawn nothing.
- Error path (AE2): each of these returns an error and spawns nothing:
  - an attachment that is a directory, missing, or a FIFO;
  - a hard link;
  - one that resolves outside the project directory through a symlink, or sits under a delegation `cwd` or caller `add_dir` outside it;
  - one that starts with `--` or is too large;
  - an attachment that pushes the count over the limit;
  - a file swapped for a symlink between validation and the pre-spawn re-check.
- Error path: on a CLI reporting 1.0.60, a cap request returns an upgrade error naming 1.0.67, and an attachment is accepted. On 1.0.40, an attachment request returns an error naming 1.0.41.
- Edge case: per-flag degrade. With no controls requested, 1.0.60 spawns with `--session-id` and without the usage-file flag, and 1.0.50 spawns with neither.
- Edge case: when the version can't be read, the call proceeds with all flags.
- Integration: V2 `tool.reload()` and `tool.list()` still register four tools with the new args. V1 normalized schemas keep the arg descriptions.
- Integration: resume accepts effort and cap with identical validation.

**Verification:** Both tools reject every invalid control before spawn, on both hosts, with the same message.

- [ ] **Unit 3: Usage store (reserve, read, sanitize, sweep)**

**Goal:** Owner-only temporary usage files with a bounded, sanitizing reader and a startup sweep.

**Requirements:** R10 (capture), R16, R17, R18, R19

**Dependencies:** Unit 1 fixtures for the parser.

**Files:**
- Create: `src/runtime/usage-store.ts` (directory setup, per-task reservation, defensive read and delete, record-cleanup unlink, process-exit cleanup, startup sweep)
- Create: `src/runtime/usage-report.ts` (bounded parse into a normalized summary: credits from `totalNanoAiu`, trusted only when `aiCreditsStatus` is `complete`, premium requests, tokens, per-model, per-agent, partial flag)
- Modify: `src/lib/ansi.ts` (control-character stripping helper)
- Modify: `src/core/process.ts` and `src/runtime/process-core.ts` (create the directory and run the sweep in the non-blocking init region; add removal to teardown; thread `usageDir` through `ProcessResources`)
- Modify: `src/hosts/v1.ts`, `src/hosts/v2.ts`, `src/core/tools.ts` (pass the usage directory to the tools)
- Modify: `src/lib/rpc-cleanup.ts` (V1 exit cleanup of the usage directory)
- Modify: `src/runtime/task-registry.ts` (`deleteTask` and `cleanupAll` unlink the reserved file)
- Test: `tests/usage-store.test.ts`, `tests/usage-report.test.ts`, `tests/process-core.lifecycle.test.ts`

**Approach:**
- The directory is keyed by PID, not the V1 session ID, so liveness checks are meaningful.
- The sweep runs after reaping and follows the Key Technical Decisions rule. It skips the current PID and keeps any live or indeterminate owner (EPERM counts as alive).
- Init failures never block tool registration.
- Logs carry only counts, never paths' contents, prompt text or report fields (R16).

**Execution note:** Implement test-first, with injected liveness and an injected clock.

**Patterns to follow:**
- `src/runtime/pid-file.ts` for permissions and `O_NOFOLLOW`.
- `src/runtime/rpc-port-sweep.ts` for sweep structure.
- `src/lib/process-global.ts` for shared state.

**Test scenarios:**
- Happy path: the reserved file is mode 0600 in a 0700 directory. A fixture report parses into the expected credits (nano-AIU divided by 1e9), premium requests, tokens and per-model and per-agent lines.
- Edge case: a missing file gives unavailable, `not-written`. A file at the byte bound is read; one above it gives unavailable, `malformed`. Negative, NaN or string numbers give `malformed`. A subagent name containing ANSI and control characters is stripped and capped.
- Edge case: a partial marker, in whatever form Unit 1 found, sets `partial: true`.
- Error path: a reserved path swapped for a symlink, a FIFO or a directory before the read gives `malformed` without blocking. A file that grows past the bound after `fstat` is still cut off at bound+1 bytes.
- Edge case: an empty reserved file gives `not-written`.
- Integration (AE8): a crashed PID's directory holding leftover report files is emptied and removed on the first pass. Kept untouched: a live PID's directory, an EPERM owner, the current process's own directory, a non-numeric directory name, and a directory containing a symlink entry or an unexpected file.
- Integration: `deleteTask` and `cleanupAll` remove a reserved file that was never read.
- Integration: no log line from the store or sweep contains report fields or paths' contents.
- Integration: V2 teardown and V1 `beforeExit` remove the process's directory.

**Verification:** No usage file outlives its read or its process, short of an indeterminate owner that later sweeps remove.

**Phase C: Lifecycle**

- [ ] **Unit 4: Session identity and finalizing before publish**

**Goal:** Every new task carries its session ID from the start, and terminal status is published only after enrichment.

**Requirements:** R7, R8, R9; success criterion "early-dying runs report their session ID"

**Dependencies:** Units 2 and 3

**Files:**
- Modify: `src/runtime/subprocess.ts` (a session-ID option, the usage-file option, the finalizing step across close, cancel and error; a raw `exitPromise` that resolves on the child's `close` event, after stdout and stderr drain and before enrichment, with code and stderr (Node's `exit` can precede the last stderr chunk), separate from `completionPromise`, which resolves after enrichment)
- Modify: `src/runtime/task-status.ts` (an internal finalizing state that is not terminal; publishing stays forward-only and idempotent)
- Modify: `src/runtime/notify.ts` (back-patch the new fields; notify on the publish edge only)
- Modify: `src/runtime/task-registry.ts` (new `TaskState` fields)
- Modify: `src/tools/delegate.ts` (generate the UUID; pass `--session-id` when supported)
- Modify: `src/tools/resume.ts` (keep `--resume` for UUIDs unless Unit 1 proves `--session-id` fails closed; keep the preflight; refuse a resume while another task on the same session is running or finalizing)
- Modify: `src/tools/output.ts` (blocking waits through finalizing; non-blocking reports running)
- Modify: `src/runtime/cancel-helper.ts` (finalizing is not cancellable)
- Test: `tests/subprocess.test.ts`, `tests/notify.test.ts`, `tests/tools.test.ts`, `tests/resume.test.ts`, `tests/task-status.test.ts`

**Approach:**
- Resumability evidence: after the child exits, `hasLocalCopilotSession` is probed for the task's session ID. The result is present, absent, or unknown when the probe fails. Unit 1 decides whether "present" is strong enough to report the session as resumable.
- One finalizing deadline covers both the usage read and the session-state probe. When it expires, the task publishes with whatever is done. Usage that wasn't read is `read-timeout`, and resumability that wasn't probed is `unknown`. A stalled lookup can't keep the task uncancellable or hold its resume slot.
- The resume name and prefix fast-fail races `exitPromise`, not `completionPromise`, against its window. A prompt "session not found" exit is therefore still caught while enrichment runs. `copilot_output` and notices still wait for `completionPromise`.
- If the terminal `result` event carries a different session ID, keep the plugin-chosen one and record the mismatch. Nothing reconciles them silently.
- Mirror the error-then-close double event: finalizing runs once.
- The envelope gains `session: { id, resumable }` with resumability `'yes' | 'no' | 'unknown'`.
- Session serialization keys on the task's known session ID. A name or prefix target is resolved first, and the guard applies once the ID is known.

**Execution note:** Add the race tests first, using gate files so no assertion depends on wall-clock time.

**Test scenarios:**
- Happy path: a delegation's task reports its session ID immediately and at completion.
- Error path (AE3): the child exits before creating a session. The output carries `session.id` and `resumable: 'no'`. When the probe throws, it carries `resumable: 'unknown'`.
- Error path: a second `copilot_resume` of a session that has a running or finalizing task returns a structured error and spawns nothing. Once that task publishes, the same resume succeeds.
- Error path: a spawn `error` event followed by `close` runs finalizing once and sends exactly one notice.
- Integration: `copilot_output(block:true)` issued while the usage read is gated returns only after the read, with usage present. A non-blocking call in the same window reports running.
- Integration: cancel during finalizing is refused as not cancellable. A cancel that completes publishes `cancelled` with usage if a report was written.
- Integration: a UUID resume of a missing session still fails before spawn. Name and prefix fast-fail behavior is unchanged.
- Integration: a name/prefix no-match child that exits within the fast-fail window, with enrichment held past the window by a gate, still returns the normalized error and no task ID.
- Edge case: a session-state probe held by a gate past the finalizing deadline publishes with `resumable: 'unknown'`, and frees the session's resume slot.
- Edge case: on an older CLI, the session ID comes from the `result` event as it does today.

**Verification:** No path publishes a terminal state before enrichment, and every path publishes exactly once.

- [ ] **Unit 5: Usage attribution, envelope, cap note and notice**

**Goal:** Turn captured reports into per-task cost, the process total, the envelope union and the cap note.

**Requirements:** R10, R11, R12, R15 (accumulator)

**Dependencies:** Units 3 and 4

**Files:**
- Create: `src/runtime/usage-accounting.ts` (a pure function plus a `processGlobal` store: per-session watermark, last report and clean-sequence flag; scope labelling; the running total with coverage and partial counts)
- Modify: `src/runtime/envelope.ts` (the `usage` union and the `failure` field; `tokens` unchanged)
- Modify: `src/runtime/subprocess.ts` (the failure carries `cap` and `capMayHaveBeenReached` when a cap was set and the report's complete AI-credit spend is at or above it)
- Modify: `src/runtime/notify.ts` (cap-stop sentence)
- Test: `tests/usage-accounting.test.ts`, `tests/envelope.test.ts`, `tests/notify.test.ts`, `tests/subprocess.test.ts`

**Approach:**
- Apply the watermark and sequence rule from Key Technical Decisions on publish.
- A task with no report marks its session's sequence unclean. The task adds nothing to the total, and the total's coverage counts it as missing.
- A partial report raises the watermark, marks the total partial, and leaves the sequence unclean, so the next run is labelled session scope.
- The detail and envelope figures for `scope: 'run'` are `report - previous report`. For `scope: 'session'`, they are the cumulative report.

**Execution note:** Implement test-first. The accounting is pure.

**Test scenarios:**
- Happy path: two fresh delegations at 12 and 8 credits make a total of 20.
- Happy path: a delegation at 12, then a resume of the same session whose report reads 20, gives the resume task a run cost of 8. The total is 20, counting the session once.
- Edge case: resuming a session first seen in this process gives a `scope: 'session'` figure. Its first report sets the watermark and adds nothing to the total. A second resume in sequence is labelled run scope, and its difference is added to the total.
- Edge case (missing report): reports of 12, then none, then 20. The third task is labelled session scope with 20, and the total becomes 20. Nothing is attributed to a run that didn't report.
- Edge case (partial then complete): a partial report of 10 followed by a complete report of 18 labels the second task session scope. The total is 18 and marked partial.
- Edge case (decreasing then recovering), for reports of 20, then 15, then 25, then 30:

  | Report | Scope | Total |
  |---|---|---|
  | 20 | run, 20 | 20 |
  | 15 | session, 15 | 20 |
  | 25 | session, 25 | 25 |
  | 30 | run, 5 | 30 |

  No per-run figure is ever negative, and no run is credited more than the total grew.
- Edge case (AE5): three tasks, one without usage. The total sums two and coverage notes that one is missing. A partial report marks the total partial.
- Error path (AE6): a failed run with cap 30 and a complete report of 31 credits produces `failure: { reason: 'error', cap: 30, capMayHaveBeenReached: true }`, and a notice that says the cap may have been reached. The same failure with an `unavailable` credit status, or under the cap, gets no cap note. A generic failure without that evidence stays generic.
- Edge case (AE4): a task cancelled with no report gives `usage.state: 'unavailable'` and no zero values anywhere.
- Integration: the total survives V2 `cleanupAll` and same-process reactivation, and resets with the process.

**Verification:** Every envelope for a terminal task carries exactly one usage state, and the total never double-counts a session.

**Phase D: Surfaces**

- [ ] **Unit 6: RPC contract for finished tasks, usage and totals**

**Goal:** `/tasks/list` serves the data both TUIs need.

**Requirements:** R13, R14, R15

**Dependencies:** Unit 5

**Files:**
- Modify: `src/runtime/rpc-contract.ts` (strict additions: per-task usage summary, the `failure` object with the cap value, the `session` object, a finalizing flag, and a top-level `usageTotal` with coverage and a partial flag)
- Modify: `src/runtime/rpc-server.ts` (list active tasks plus the 20 most recent finished ones; widen `RpcTaskRecord`)
- Modify: `src/tui/rpc-client.ts` (parse the new fields)
- Test: `tests/rpc-contract.test.ts`, `tests/rpc-server.test.ts` (rewrite the "filters terminal tasks" case), `src/tui/__tests__/rpc-client.test.ts`

**Approach:** All fields are additive and strict. The total comes from the accumulator, never from the listed rows. The response keeps a stable order: active tasks first, then finished tasks, newest first.

**Test scenarios:**
- Happy path: a mix of running, finalizing and finished tasks returns all of them, with the correct cap and order and the total.
- Edge case: 25 finished tasks return 20, while the total still reflects all 25.
- Error path: a malformed server field fails strict parsing on the client and shows as "status unavailable", never as an empty list.
- Integration: the RPC response contains no prompt text, file contents, attachment paths, or credentials and auth tokens. Usage token counts are expected.

**Verification:** The contract tests pin the new shape, and the old running-only test is replaced.

- [ ] **Unit 7: `/copilot-status` rows, detail view and total (V1 and V2)**

**Goal:** Row states, a read-only detail view for finished tasks, and the total in the title and the empty-state message, on both hosts.

**Requirements:** R13, R14, R15

**Dependencies:** Unit 6

**Files:**
- Modify: `src/tui/status-format.ts` (row-state text, total title, detail text; pure and shared)
- Modify: `src/tui/status-dialogs.tsx` (finished rows become selectable and open a `DialogAlert` detail on a deferred tick; running rows keep the confirm; finalizing rows stay disabled; OK returns to a refreshed list)
- Modify: `src/tui/status-flow-v2.ts` (`dialog.alert(detail)` and then continue the loop; size set after show)
- Create: `src/tui/__tests__/status-format.test.ts` (new; the formatters have no direct tests today)
- Test: `src/tui/__tests__/status-dialogs.test.ts`, `src/tui/__tests__/status-flow-v2.test.ts`

**Approach:**
- Row text by state:

  | State | Row text |
  |---|---|
  | running | no cost |
  | finished | credits |
  | partial | credits plus a partial mark |
  | no usage | "usage unavailable" |
  | failed with cap note | the failure plus "cap may have been reached" |
  | session scope | credits plus a "session total" mark |

- Rows and the title lead with the task's `primaryUnit`. Credits and premium requests both show to two decimal places (premium requests come in 0.25 steps). A non-zero figure below 0.01 shows as `<0.01`. The title keeps a separate total for each unit and shows only the units that have data. A real zero is never shown for missing data.
- The title's total is labelled as observed session growth.
- The detail view lists credits, premium requests, tokens, one line per model and per agent, the session ID and resumability.
- The title carries the total and coverage. The empty alert shows the total when it is non-zero.
- RPC unavailable shows "status unavailable".

**Patterns to follow:** The existing V1 deferred reopen (`REOPEN_DELAY_MS`) and the V2 sequential flow. Never call `clear()` or pass `onClose`.

**Execution note:** Add V1 and V2 flow tests that pin selection and Esc behavior before changing the dialogs.

**Test scenarios:**
- Happy path (AE7): selecting a finished row opens the detail view with its breakdown and session ID. Selecting a running row opens the cancel confirm as before.
- Edge case: a finalizing row is disabled. A task that finishes while its confirm is open refreshes without showing a cancel error.
- Edge case: Esc on the detail view ends the flow on both hosts. OK returns to a freshly fetched list, and reopening fetches fresh data.
- Edge case: the title shows the total with "1 task without usage" (AE5). The empty list after V2 `cleanupAll` shows the total.
- Edge case: a long subagent list in the detail view is truncated, with a count of how many are hidden.
- Error path: RPC unreachable shows "status unavailable", not "no delegations".

**Verification:** Both host flows pass the same scenario set, and a live check on 1.19.6 and 2.4.2 shows a populated list, the detail view and the total.

- [ ] **Unit 8: Docs, tool descriptions and release notes**

**Goal:** User-facing documentation and the release entry.

**Requirements:** R21 (the R6 description text ships in Unit 2); success criteria

**Dependencies:** Units 2–7

**Files:**
- Modify: `README.md`:
  - the new arguments and the soft cap;
  - where cost appears, and that the total is observed session growth, so use of a session outside this process lands in it;
  - that attachments are uploaded to Copilot from the project directory only, with the remaining swap window;
  - that resumes of one session run one at a time;
  - the CLI floor per feature.
- Modify: `AGENTS.md` (architecture tree entries for the new runtime modules)
- Modify: `src/tools/output.ts` (`TOOL_DESCRIPTION` lists the `usage`, `failure` and `session` fields, and the stale `started_at`, `agent_name` and `summary` entries are corrected)
- Create: `.changeset/*.md` (`minor`)
- Test: `tests/docs-frontmatter.test.ts` (unchanged; must pass)

**Test scenarios:**
- Test expectation: none. This unit is docs and descriptions, and their accuracy is reviewed in the PR.

**Verification:** Every new argument and field is documented, and the AGENTS.md tree lists every new `src/` file.

## System-Wide Impact

- **Interaction graph:** tools, then the shared controls module and capability gate, then `spawnCopilot`. Finalizing (usage store, session probe, accounting) runs next, then publish, which updates the registry, notify, the envelope and the RPC list, which feeds both TUIs.
- **Error propagation:** validation and capability errors return `{ error }` before spawn. Usage, probe and sweep failures degrade to unavailable or unknown and never fail a task or block tool registration.
- **State lifecycle risks:**
  - The finalizing window must not leak. One deadline covers the usage read and the session probe. On timeout, publish with every result already available. Only the step still pending degrades: `read-timeout` usage, or `unknown` resumability.
  - Exactly one publish per task.
  - Baselines must survive record cleanup.
  - The usage directory is removed on every exit path the platform allows, and the sweep covers the rest.
- **API surface parity:** `copilot_delegate` and `copilot_resume` share controls. The V1 and V2 TUIs share formatters and scenario tests. The RPC contract is shared.
- **Integration coverage:** the host-contract matrix (four pins) exercises the packed plugin. The shim writes no report, so the envelope must show usage as unavailable there, which is a valid contract assertion. Extend `drive.mjs` to assert it.
- **Unchanged invariants:**
  - `src/index.ts` exports only `default`.
  - The JSONL parser stays line-by-line and tolerant.
  - `tokens` keeps its meaning.
  - The completion notice semantics stay as they are, except for the cap-stop sentence.
  - `--allow-all-tools --no-ask-user` stays.
  - No telemetry.

## Risks & Dependencies

| Risk | Mitigation |
|------|------------|
| No observable cap-stop signal (confirmed in Unit 1) | R12 uses a generic failure plus a cap note when complete credit spend is at or above the cap (approved by Marcus). A distinct reason is a follow-up issue. |
| The cap can't be verified on premium-request billing | The cap passes through, and the tool description and README say it binds only on AI-credit billing. The cap note needs a complete credit status, so it never fires on premium-request billing. |
| Copilot doesn't write the report on cancel or error | Usage shows as unavailable with a specific reason, per R11. |
| The report shape changes between CLI versions | A bounded, tolerant parser that ignores unknown fields; fixtures with provenance; Fro Bot's daily pass checks flags against the pinned CLI. |
| Finalizing hangs on a slow filesystem | One finalizing deadline covers the read and the session probe; publish with `read-timeout` and `unknown` on timeout. |
| Probe spend exceeds the ceiling | Best-effort launch rule (spent + 60 must fit under 300), unreconcilable probes run last, and the run stops on unreconciled spend. |
| Copilot ignores a pre-created usage file | Unit 1 checks it. If so, reserve the name only; the directory stays the trust boundary. |
| PID reuse makes a dead owner look alive | Keep the directory (fail closed); a later sweep removes it once the PID is dead. |
| Version detection costs one spawn per process | Cached in `processGlobal`; read lazily on first delegation. |
| Listing finished tasks changes RPC semantics | Strict contract tests on both client and server, with V1 and V2 flow tests. |
| Declined: prompts are visible in `ps` | Covered by the existing AGENTS.md security constraint. Attachments reduce argv exposure for files. |
| Declined: a sensitive-file deny-list for attachments | Outside the confirmed scope. The README documents the upload boundary. |

## Documentation / Operational Notes

- The research doc is refreshed in Unit 1, and the README and AGENTS.md in Unit 8.
- Releasing needs a `minor` changeset.
- Live checks run through the `live-check/` scratch rig outside the checkout, on V1 1.19.6 and V2 2.4.2, plus the host-contract matrix.

## Sources & References

- **Origin document:** [docs/brainstorms/2026-11-29-copilot-cost-and-controls-requirements.md](../brainstorms/2026-11-29-copilot-cost-and-controls-requirements.md)
- **Related past work:**
  - `docs/plans/2026-05-02-001-feat-copilot-session-continuity-resume-connect-plan.md`, recorded active. Its unshipped TUI units stay separate. This plan only changes how session IDs are assigned.
  - `docs/ideation/2026-04-27-copilot-delegate-v0.2.md`, recorded ranked. Plan mode was deferred there, not built here.
  - `docs/plans/2026-11-20-002-feat-opencode-v2-dual-host-plan.md`, recorded completed. This plan reuses its process core and host adapters.
- **Related PRs:** #635 (requirements).
- **External docs:** Copilot CLI 1.0.117 `--help`, `copilot help billing`, `limits`, `sessions`; https://github.com/github/copilot-cli/releases
