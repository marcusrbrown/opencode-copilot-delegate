---
title: Copilot delegation cost and controls requirements
date: 2026-11-29
status: ready-for-planning
topic: copilot-cost-and-controls
related:
  - docs/research/copilot-cli-capabilities-2026-04-27.md
  - docs/ideation/2026-04-27-copilot-delegate-v0.2.md
  - docs/brainstorms/2026-05-02-copilot-session-continuity-requirements.md
  - docs/brainstorms/2026-04-27-copilot-status-tui-requirements.md
handoff: ce:plan
---

# Copilot delegation cost and controls requirements

## Summary

`copilot_delegate` gets three optional per-call controls: reasoning effort, an AI-credit cap and file attachments. `copilot_resume` gets the ones that apply to a resumed session. Each delegation's AI-credit and token usage is captured locally. It appears in the `copilot_output` result and in `/copilot-status`, which also shows a detail view per finished task and a running total for the current OpenCode process. The Copilot CLI research doc is refreshed against the current CLI.

---

## Problem Frame

An OpenCode user who delegates to Copilot can't see what a delegation cost. Copilot bills in AI credits, and one delegation can fan out into subagents and premium models. The cost only shows on the user's GitHub billing page, long after the work ran. OpenCode's model also has no way to limit a delegation's spend or tune how hard Copilot reasons; every delegation runs on Copilot's defaults. A file or image can reach Copilot only by being pasted into the prompt, which bloats the command line and exposes the content in `ps`.

The plugin's view of the CLI has drifted too. It was built against Copilot CLI 1.0.36, and the repository now pins 1.0.116. Since then the CLI has added:

- a structured usage report;
- a credit cap;
- a reasoning-effort flag with seven levels;
- a supported way to set a session ID;
- file attachments for non-interactive runs.

The capability doc `docs/research/copilot-cli-capabilities-2026-04-27.md` is stale in six places. It names the removed `--effort` flag and recommends the removed `--no-remote`. It says memory is on by default in `-p` and that billing is premium requests only. Its hook event list is out of date, and it predates `--session-id`. Nobody has checked the JSONL event shapes the parser expects against the current CLI.

---

## Requirements

**Delegation controls**

- R1. `copilot_delegate` accepts an optional reasoning effort with Copilot's levels: none, minimal, low, medium, high, xhigh, max. When it's omitted, the plugin passes nothing, and Copilot's own precedence applies (agent file, settings, CLI default).
- R2. `copilot_delegate` accepts an optional AI-credit cap. It must be a finite integer, at least Copilot's minimum of 30 and at most a stated maximum. Any other value returns a structured error before anything is spawned. When the cap is omitted, the plugin imposes no cap. The cap binds only on accounts billed in AI credits; on premium-request billing it is passed through and has no observed effect, and the tool description and README say so.
- R3. `copilot_delegate` accepts optional file attachments as a list of paths. Before anything is spawned, the plugin checks each path. A path that fails any check returns a structured error, and nothing is spawned. A path is accepted when:
  - it exists and is a regular file, not a directory or special file;
  - it is an image or a PDF (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.pdf`), because Copilot rejects other types before starting a session;
  - it resolves, after symlinks, inside the workspace directory (`add_dir` is caller-supplied and unvalidated today, so it does not authorize uploads);
  - the call stays within the plugin's own limits: at most 10 files and 20 MB each (Copilot showed no ceiling at 12 files or 21 MB).
  The plugin then passes Copilot the resolved real path.
- R4. `copilot_resume` accepts the same reasoning effort and credit cap as `copilot_delegate`, with the same validation.
- R5. The plugin adds no config surface for these controls. Defaults are Copilot's own, and every control value the plugin passes comes from the tool call.
- R6. The `copilot_delegate` tool description tells OpenCode's model that the credit cap is soft, because one model call can overshoot it.
- R6a. On a Copilot CLI too old for a control the call asks for, the tool returns a structured upgrade error and never drops the control silently. Capabilities the plugin uses on every run (the session ID and the usage report) degrade on an older CLI: the session ID is learned from Copilot's output as today, and usage shows as unavailable.

**Session identity**

- R7. Every new delegation starts with a plugin-chosen Copilot session ID. The task reports that ID from the start, including when the run fails before Copilot emits any event.
- R8. When the run ends, the task says whether its session is resumable. A run that exits before Copilot created the session reports the ID, marked not resumable.
- R9. `copilot_resume` of a session UUID never silently starts a fresh session. It moves to Copilot's session-ID flag only if that flag is shown to fail when the session is missing; otherwise it keeps today's `--resume` path. Name and prefix targets keep today's behavior. A resume of a session that already has a running task in this process is refused, so a session has one writer at a time and its cost can be attributed.

**Cost capture**

- R10. Each delegation and each resume captures Copilot's usage report for its task: AI credits, premium requests, and input, output, cache and reasoning tokens, broken down by model and by subagent. Accounts are billed either in AI credits or in premium requests. The summary leads with AI credits when Copilot marks them complete (`aiCreditsStatus: complete`) and the credit total is above zero, and otherwise with premium requests. A complete status with zero credits was observed on premium-request billing. It always shows both when present.
- R11. Once a task is terminal, the `copilot_output` result includes a usage summary.
  - When no usage is available (an early crash, a cancellation before Copilot wrote it, or a CLI that doesn't produce it), the result says so instead of reporting zero.
  - When Copilot reports that some calls lack cost, the summary is marked partial.
  - For a resumed session, the summary shows the cost this run added. When that can't be determined (Copilot's report is session-cumulative and no earlier report for the session is known), it shows the session's cumulative figure, labelled as a session total.
- R12. Live probes found no observable cap-stop signal (no exit code, stderr text, event or report field), and on premium-request billing the cap was never reached. Until a real capture exists, a failed run that had a cap set, and whose report shows AI-credit spend at or above it, keeps the generic failure reason, plus a note that the credit cap may have been reached. The note appears in the `copilot_output` result, the completion notice and `/copilot-status`. A distinct cap-stop reason is a follow-up (approved by Marcus, 2026-11-29).

**`/copilot-status` display (V1 and V2 hosts alike)**

- R13. Each task row shows its cost state:
  | Task state | Row shows |
  |---|---|
  | Running | No cost |
  | Finished with usage | Cost used, in the leading unit (R10) |
  | Finished, partial usage | Cost used, marked partial |
  | Finished, no usage | Usage unavailable |
  | Failed with the cap note (R12) | The failure, with the cap note |
- R14. Selecting a finished task opens a detail view. It shows the task's credits, premium requests, tokens, one line per model and per subagent, its session ID, and whether the session is resumable. Selecting a running task still opens the cancel confirmation.
- R15. The list title shows a running total of AI credits and premium requests for the server process, each unit kept separately.
  - The total lives in memory and resets when the process restarts.
  - Tasks keep their share after their records are cleaned up.
  - The total counts each Copilot session once. It counts only tasks with usage and notes when some tasks lack usage or are partial. A session-total figure with no known baseline is left out of it.
  - The empty-state message also shows the total when it isn't zero.

**Privacy and lifecycle**

- R16. The plugin never transmits usage data anywhere itself, never logs prompt text or user content with it, and adds no telemetry. Usage in a tool result reaches the host's model like any other tool output.
- R17. Each task's usage file is a temporary local hand-off.
  - It lives in a plugin-owned per-process directory with owner-only permissions.
  - It is created symlink-safe and named only from plugin-generated IDs.
  - It is removed when the task's usage is read or its record is cleaned up, and when the process exits.
- R18. At startup, the plugin removes usage files left by processes that are no longer running. It never touches files that belong to a live process.
- R19. The plugin treats the usage report as untrusted input. It bounds the report's size, checks that numeric fields are numbers, and strips control and ANSI characters from model and subagent names before display.

**Documentation**

- R20. The Copilot CLI research doc is refreshed against the CLI version pinned when the work is implemented, and each new flag is verified on that version. It corrects the six stale claims and documents the usage report, credit cap, reasoning effort, session ID and attachment flags. It records one live, PII-scrubbed JSONL capture checked against the parser's expected event shapes.
- R21. The README documents:
  - the new arguments;
  - that the credit cap is soft;
  - where cost appears;
  - that attachment contents are sent to GitHub's Copilot service.

---

## Acceptance Examples

- AE1. **Covers R2.** Given OpenCode's model calls `copilot_delegate` with a credit cap of 10, or a non-integer, when the tool validates the call, it returns a structured error naming the allowed range, and no Copilot process starts.
- AE2. **Covers R3.** Given an attachment that is a directory, doesn't exist, or resolves outside the workspace (including through a symlink, or inside a caller-supplied `add_dir`), when the tool validates the call, it returns a structured error and no process starts.
- AE3. **Covers R7, R8.** Given a delegation whose Copilot process exits before creating its session, when the user checks `copilot_output`, the result carries the session ID and says the session isn't resumable.
- AE4. **Covers R11.** Given a delegation cancelled before Copilot wrote its usage report, when the user checks `copilot_output`, the result says usage is unavailable and reports no zero values.
- AE5. **Covers R15.** Given three finished delegations, one of which crashed without usage, when the user opens `/copilot-status`, the title total sums the two with usage and notes that one task has no usage.
- AE6. **Covers R12, R13.** Given a failed delegation that had a 30-credit cap set and whose complete AI-credit spend is at or above 30, `copilot_output`, `/copilot-status` and the completion notice each show the generic failure plus a note that the cap may have been reached, not a definitive cap-stop message.
- AE7. **Covers R14.** Given a finished task in `/copilot-status`, when the user selects it, a detail view opens with its breakdown and session ID. Selecting a running task opens the cancel confirmation as before.
- AE8. **Covers R18.** Given a usage file left by a process that was killed, when OpenCode starts the plugin again, the file is removed. A file that belongs to another live plugin process stays.

---

## Success Criteria

- An OpenCode user can answer two questions without leaving OpenCode: what a delegation cost, and what their delegations have cost in this session.
- When cost data is partial or missing, every surface says so, and nothing reports zero or a total that looks complete.
- OpenCode's model can set effort, a credit cap and attachments, and a bad cap or attachment fails before any credits are spent.
- A run that dies early still reports its session ID and says whether it can be resumed.
- The research doc matches the pinned CLI, and a real capture confirms the parser's event expectations.
- A planner can sequence the work without inventing behavior for missing or partial usage, cap stops, validation failures or the status interaction.

---

## Scope Boundaries

- Plan and autopilot modes, and fleet (parallel subagents): revisit after the visibility work.
- A persistent channel to Copilot (`--acp` or `@microsoft/copilot-sdk`), with follow-up prompts and permission or `ask_user` relays: this needs its own brainstorm and a spike.
- Permission profiles, newer agent frontmatter, and one OpenCode tool per Copilot agent (ideation S3 and S4).
- Cost figures in the completion notice (it carries only the cap note, per R12), cost history across restarts, and live cost for running tasks.
- A plugin-level default or required credit cap.
- A deny-list of sensitive files for attachments.
- Cloud delegation through GitHub's coding-agent Tasks API (preview, Business and Enterprise only).
- The unshipped continuity units (resume from the TUI, recent sessions).

---

## Key Decisions

- **Per-call controls only, no plugin config:** the plugin has no config surface on either host. Copilot's settings and agent files already hold the defaults, and a second default layer would hide where a value came from.
- **Cost lives in memory, with a temporary file only as a hand-off:** the running total and each task's usage are held in memory by the server. The per-task usage file exists only until it's read or the task is cleaned up, and a startup sweep handles crashes. Nothing is stored that would need an export and deletion story, which keeps the project's no-telemetry rule.
- **Use Copilot's usage report, not the JSONL stream:** Copilot writes a structured usage report separate from the event stream. That keeps cost off the event shapes, which drift between CLI versions.
- **Finished rows open a detail view; running rows keep the cancel confirmation:** this adds the breakdown without changing the cancel interaction, which the project keeps on host dialogs per AGENTS.md.
- **Attachments stay in scope, workspace only:** they're the only way to give Copilot a file without pasting it into the prompt, which is visible in `ps`. Their contents still leave the machine, and the README says so. Only the workspace authorizes an upload, because `add_dir` is whatever the caller passed; other roots need their own authorization rule first.
- **Resume cost is attributed, not summed:** Copilot's usage and credit cap are cumulative per session, so a resumed run's own cost is a difference from the previous report, and the running total counts each session once.
- **Plan mode is deferred, not rejected:** the ideation doc `docs/ideation/2026-04-27-copilot-delegate-v0.2.md` recorded "Plan-mode → OpenCode todos integration" as rejected. That idea fed Copilot's plan into OpenCode's todos. A plain mode flag is a smaller ask. It waits until the visibility work shows how a plan-only result should look.
- **Session identity moves to the supported flag:** connect is recorded as deferred in `docs/plans/2026-05-02-001-feat-copilot-session-continuity-resume-connect-plan.md`, because the CLI silently started fresh sessions. This work changes only how resume and new sessions get their ID. It doesn't revisit connect.

---

## Dependencies / Assumptions

- Copilot CLI 1.0.117 help output lists the usage report, credit cap, reasoning effort, session ID and attachment flags. The repository pins 1.0.116. The oldest CLI version supporting each flag isn't known yet.
- Usage figures come from Copilot and are only as accurate as its report. The credit cap is Copilot's soft cap; the plugin doesn't enforce spend.

---

## Outstanding Questions

### Deferred to Planning

Resolved by the Unit 1 live probes on CLI 1.0.116 (2026-11-29, `docs/research/copilot-cli-1.0.116-live-probes-2026-11-29.md`):

- [Affects R4] Attachments work on a resumed session; extending R4 is a follow-up.
- [Affects R11, R12] The report is written on success, SIGTERM and model or auth errors, but not on pre-flight rejections. No cap-stop signal is observable (see R12).
- [Affects R11, R15] The report is session-cumulative on resume.
- [Affects R8] A session is resumable once its `events.jsonl` exists, even after a model error.
- [Affects R3, R2] Copilot showed no attachment ceiling (12 files, 21 MB were accepted) and the cap maximum was not observable. The plugin sets 10 files, 20 MB each, and a cap bound of 10000.
- [Affects R20] The capture uses `mai-code-1.1-flash` with a one-word prompt. The fixtures were scrubbed by a one-off script, since removed, and are guarded by `tests/fixtures-scrub.test.ts`.

Resolved by planning research (2026-11-29, Copilot CLI release notes and 1.0.117 help): flags arrived in `--reasoning-effort` 1.0.4, `--attachment` 1.0.41, `--session-id` 1.0.51, `--max-ai-credits` 1.0.67, `--usage-output-file` 1.0.80, and R6a sets the older-CLI policy. An explicit `--reasoning-effort` wins over agent frontmatter (1.0.88). The task ID stays separate from the Copilot session ID, because several tasks can share one session.

---

## Sources / Research

- `docs/research/copilot-cli-capabilities-2026-04-27.md`: the current flag inventory. It's stale, and R20 refreshes it.
- Copilot CLI 1.0.117 `copilot --help`, `copilot help limits` and `copilot help billing`: the usage report, credit cap, reasoning effort, session ID, attachments, AI-credit billing and partial cost reporting.
- `src/tools/delegate.ts` and `src/tools/resume.ts`: the flags passed today.
- `src/runtime/continuity-validation.ts`: the existing allowed-roots validation that R3 builds on.
- `src/runtime/rpc-port-sweep.ts`: the startup sweep pattern that R18 follows.
- `src/tui/status-dialogs.tsx` and `src/tui/status-flow-v2.ts`: today's `/copilot-status` list and cancel flow on V1 and V2.
