# JSONL Test Fixtures

Captured from live `copilot` CLI output for testing the JSONL parser.

## Provenance

| Fixture                                                     | CLI version | Capture date | Notes                                                                        |
| ----------------------------------------------------------- | ----------- | ------------ | ---------------------------------------------------------------------------- |
| `happy-path.jsonl`, `multi-tool.jsonl`, `model-error.jsonl` | 1.0.34      | 2026-04-23   | Original parser-test set; `--model` switching variants                       |
| `connect-mismatch.jsonl`, `resume-mismatch.jsonl`           | 1.0.40      | 2026-05-02   | Continuity-feature research captures (Unit 3a)                               |
| `*-1.0.116.jsonl`, `usage/*.json` (except synthetic)        | 1.0.116     | 2026-11-30   | Cost-and-controls probes; scrubbed with `scripts/probe-scrub.ts` (see below) |

**Command patterns:**

- Original (1.0.34): `copilot -p "<prompt>" --output-format json -s --allow-all-tools --no-ask-user --model <model>`
- Continuity (1.0.40): `copilot --connect=<id>` or `--resume=<id>` plus the same flags, with `--no-remote` added.

## Fixtures

### `happy-path.jsonl` (70 lines)

Simple prompt: "Read README.md and summarize in 2 sentences". Single tool call (`view`), successful completion. All lines are valid JSON.

### `model-error.jsonl` (1 line)

Invalid model name triggers immediate exit. Only a single `session.mcp_server_status_changed` event is emitted before the CLI exits with non-zero code. The error message goes to stderr, not JSONL.

### `multi-tool.jsonl` (90 lines)

Prompt: "List all files in the src/ directory, then read package.json and tell me the package name". Multiple tool calls (`glob`, `view`), successful completion.

**Note:** All lines are valid JSON. Copilot CLI may in some scenarios emit unescaped newlines inside JSON string values, which would break the one-JSON-object-per-line contract. If encountered at runtime, the parser returns `{ type: 'unknown' }` for malformed lines. Stream-level recovery (bracket-counting accumulation) is planned for the subprocess wrapper. The continuity captures (`connect-mismatch.jsonl`, `resume-mismatch.jsonl`) contain a real-world repro of this on line 8 (the `user.message` event's `transformedContent` field carries literal `\n` characters as actual newlines).

### `connect-mismatch.jsonl` (18 lines, line 8 invalid by design)

Command: `copilot --connect=00000000-... --no-remote -p "noop" --output-format json -s --allow-all-tools --no-ask-user`. Demonstrates the **silent-fallback** behavior of `--connect` when combined with `--no-remote`: the requested session ID is ignored and a fresh local session is created with a new UUID. Used by the continuity tools to motivate why connect requires careful tool-description warning rather than pre-launch validation. Exit code 0; empty stderr; `result.sessionId` does NOT match the requested `00000000-...` ID. 17 events fire before `result`.

### `resume-mismatch.jsonl` (18 lines, line 8 invalid by design)

Command: `copilot --resume=00000000-... --no-remote -p "noop" --output-format json -s --allow-all-tools --no-ask-user`. Demonstrates the **UUID-as-session-ID** behavior of `--resume`: when given a previously-unknown UUID, the CLI creates a new session that uses the requested UUID as its session ID (per CLI help: "Start a new session with a specific UUID"). Exit code 0; empty stderr; `result.sessionId` matches the requested ID exactly. The pre-flight `hasLocalCopilotSession` check distinguishes "resume continuation" (existing UUID) from "new session at user-supplied UUID" (unknown UUID) — both succeed at the CLI level, but only the former is true continuity.

### CLI 1.0.116 probe captures (2026-11-30 UTC)

Produced by `scripts/probe-copilot-cli.sh` against the pinned 1.0.116 binary (`--no-auto-update`, cold cache, isolated `COPILOT_HOME`), model `mai-code-1.1-flash` unless noted, prompt text "Reply with the word OK." or similar. Stdout was scrubbed with `scripts/probe-copilot-cli.sh scrub jsonl IN OUT`; usage reports with `scrub usage IN OUT`. Findings: [`docs/research/copilot-cli-1.0.116-live-probes-2026-11-29.md`](../../docs/research/copilot-cli-1.0.116-live-probes-2026-11-29.md).

| Fixture                                | Probe                                                            | Exit | Notes                                                                                                                                               |
| -------------------------------------- | ---------------------------------------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `normal-run-1.0.116.jsonl`             | plain `-p` run                                                   | 0    | The R20 live capture. One `assistant.message`, one `result`.                                                                                        |
| `resume-run-1.0.116.jsonl`             | `--resume=<id>` of the normal run's session                      | 0    | Opens with `session.resume`; `result.usage.premiumRequests` is cumulative (0.5).                                                                    |
| `attach-pdf-1.0.116.jsonl`             | `--attachment probe.pdf`                                         | 0    | `user.message.attachments[]` and `supportedNativeDocumentMimeTypes`.                                                                                |
| `sigterm-1.0.116.jsonl`                | SIGTERM to the process group while a `sleep` tool runs           | 143  | Graceful: `abort`, `agent.interrupted`, then `result` with `exitCode` 143. No `tool.execution_complete`.                                            |
| `error-model-1.0.116.jsonl`            | `--model not-a-real-model-probe`                                 | 1    | `session.error` (`errorType: query`) then a failing `result`; stderr empty.                                                                         |
| `error-auth-1.0.116.jsonl`             | invalid `COPILOT_GITHUB_TOKEN`                                   | 1    | A single `result` event. The message is on stderr: `Error: No authentication information found.`                                                    |
| `usage/normal.json`                    | normal run                                                       | 0    | `aiCreditsStatus: "unavailable"`, `totalNanoAiu: 0`, premium requests 0.25.                                                                         |
| `usage/resume-second-run.json`         | resume of the normal run                                         | 0    | Session-cumulative: 2 requests, 0.5 premium requests, same `sessionStartTime`.                                                                      |
| `usage/complete-status.json`           | normal run on `claude-haiku-4.5`                                 | 0    | `aiCreditsStatus: "complete"` with `totalNanoAiu: 0`.                                                                                               |
| `usage/sigterm.json`                   | SIGTERM mid-tool                                                 | 143  | Report is written on SIGTERM.                                                                                                                       |
| `usage/error-no-call.json`             | bad model                                                        | 1    | All zeros, empty metrics, no `aiCreditsStatus`.                                                                                                     |
| `usage/cap-not-triggered.json`         | 300 tool calls under `--max-ai-credits 30` on `claude-haiku-4.5` | 0    | The cap never fired (this account reports 0 credits). **Not a cap-stop capture**; no cap-stop capture exists. The 300-call stdout is not committed. |
| `usage/synthetic-nonzero-credits.json` | **hand-derived**                                                 | n/a  | `complete-status.json` with every `totalNanoAiu` set to `12500000000` (12.5 credits). No live report has nonzero credits.                           |

Stderr texts (paths scrubbed):

- Unsupported attachment (exit 1, empty stdout, no report): `--attachment file type not supported (must be an image or native document): <path>`
- Missing attachment: `--attachment file not found: <path>`
- Unknown `--resume` UUID (exit 1): `Error: No session, task, or name matched '<id>'.` followed by a hint block.
- Removed flag (exit 1): `error: --no-remote was removed. Use /remote off in a session; manage incoming connections in /environments.`

## Sanitization

- All paths under `$HOME` replaced with `$HOME` literal.
- Session UUIDs and timestamps are left as-is (not PII) **in the 1.0.34 and 1.0.40 captures only**. `tests/fixtures-scrub.test.ts` allowlists those five files by name; do not add to that list.
- Captures from 1.0.116 onward are scrubbed by `scripts/probe-scrub.ts` and checked by `tests/fixtures-scrub.test.ts`:
  - session, event, message and request UUIDs become `00000000-0000-4000-8000-NNNNNNNNNNNN` (the session's own ID is always `...0001`); `call_*` tool-call IDs become `call_NNNN`; request IDs become `REQUEST_ID`
  - the probe run directory becomes `$PROBE_RUN` and other home paths `$HOME`
  - prompt text (`user.message` `content` and `transformedContent`), tool `arguments` values, tool titles and instruction text are replaced with markers
  - opaque provider blobs (`apiCallId`, prompt-cache break state) are dropped
  - no account, organization or enterprise names, quota values or entitlements appear in the raw captures; the script's output was checked for usernames, `/Users`/`/home` paths and `gh*_`/`github_pat_` token prefixes

## Event Types Observed

| Type                                | Description                          | Ephemeral |
| ----------------------------------- | ------------------------------------ | --------- |
| `session.mcp_server_status_changed` | MCP server connected                 | Yes       |
| `session.mcp_servers_loaded`        | All MCP servers loaded               | Yes       |
| `session.skills_loaded`             | Skills discovered                    | Yes       |
| `session.tools_updated`             | Tools updated with model             | Yes       |
| `user.message`                      | User prompt with transformed content | No        |
| `assistant.turn_start`              | Turn begins                          | No        |
| `assistant.reasoning_delta`         | Streaming reasoning chunk            | Yes       |
| `assistant.reasoning`               | Full reasoning content               | Yes       |
| `assistant.message_delta`           | Streaming message chunk              | Yes       |
| `assistant.message`                 | Complete message with tool requests  | No        |
| `tool.execution_start`              | Tool invocation begins               | No        |
| `tool.execution_complete`           | Tool result returned                 | No        |
| `assistant.turn_end`                | Turn ends                            | No        |
| `result`                            | Session summary with usage stats     | No        |
