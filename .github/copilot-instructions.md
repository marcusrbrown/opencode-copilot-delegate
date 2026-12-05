# Copilot Instructions

This is an [OpenCode](https://opencode.ai) plugin written in TypeScript. It delegates tasks to GitHub Copilot CLI (`copilot -p`) as background subprocesses and reports results back through OpenCode's tool system.

## Project Conventions

Follow AGENTS.md for architecture, coding standards, and module boundaries.

## Critical Rules

- **No type suppression**: never use `as any`, `@ts-ignore`, or `@ts-expect-error`
- **No implicit any**: all function parameters and return types must be inferrable or annotated
- **Discriminated unions over optional properties**: prefer `{ type: 'success', data } | { type: 'error', message }` over `{ data?: T, error?: string }`
- **Parse, don't validate**: use Zod schemas for external input; trust internal types
- **Structured errors**: tools return `{ error: string }` objects, never throw

## Stack

- **Runtime**: Bun
- **Language**: TypeScript (strict mode)
- **Linting/formatting**: Biome (not ESLint/Prettier)
- **Test framework**: `bun:test`
- **Build**: `bun build` + `tsc --emitDeclarationOnly`
- **Dependencies**: `fkill` for process cleanup; `zod` (bundled, `^4.6.7`; 4.2 is the minimum for V2 Standard Schema support); `@opencode-ai/plugin` (V1) and `@opencode/plugin` (V2) as optional peer dependencies, imported as types only; `@opentui/core`, `@opentui/solid` and `solid-js` are dev dependencies and optional peers (the host supplies them at runtime), kept external in the TUI build
- **TUI half**: the `./tui` entry exports `{ id, tui, setup }` (V1 reads `tui`, V2 reads `setup`; never add `server`). `/copilot-status` uses host dialogs only: V1 components and V2 `ctx.ui.dialog.*` promises. Never call `dialog.clear()` or pass `onClose`. The V2 keymap layer needs `mode: 'global'`. V2 finds the server's port file by server pid.

## Verification Commands

Run all five before considering work complete. `test:unit` and `test:tui` are the CI test gates; bare `bun test` also collects `tests/integration/`, which skips itself unless `opencode` is on `PATH` and then runs real-host (and, with `COPILOT_PAT` or `GH_TOKEN`, real-LLM) scenarios, so its result depends on the machine.

```bash
bun run test:unit # Unit tests (tests/*.test.ts)
bun run test:tui  # TUI tests (src/tui/__tests__, OpenTUI Solid preload)
bun run typecheck # tsc -p tsconfig.check.json (strict; src, scripts and tests)
bun run lint      # biome check .
bun run build     # Bundle + declaration emit
```

Run `bun run fix` (`biome check . --write`) to apply Biome's formatting and safe lint fixes before `bun run lint`.

## Module Boundaries

| Module           | Owns                                                               | Must Not                                     |
| ---------------- | ------------------------------------------------------------------ | -------------------------------------------- |
| `src/tools/`     | Tool definitions, schema, execute functions                        | Import from other tools                      |
| `src/runtime/`   | Subprocess management, task registry, JSONL parsing, notifications | Reference OpenCode plugin/tool APIs directly |
| `src/discovery/` | Agent file discovery, description builder                          | Depend on runtime or tools                   |
| `src/index.ts`   | Plugin entrypoint, wiring                                          | Contain business logic                       |

## Persisting Architectural Memory

This repo has [Copilot Memory](https://docs.github.com/en/copilot/concepts/agents/copilot-memory) enabled (Preview). When you modify load-bearing invariants, call `store_memory` to refresh the corresponding entry so future Copilot sessions inherit the current architecture rather than rediscover it. Memories auto-expire after 28 days unless re-derived from current code.

Trigger files (non-exhaustive):

- `src/lib/normalize-tool-arg-schemas.ts` and `src/runtime/plugin-singleton.ts` — the DUAL pattern (cross-instance Zod metadata + duplicate factory invocation)
- `src/runtime/task-status.ts`, `src/runtime/task-registry.ts`, `src/runtime/subprocess.ts` — task lifecycle (`setStatus` contract, terminal-state idempotency)
- `src/runtime/orphan-reaper.ts`, `src/runtime/pid-file.ts`, `src/lib/kill-tree.ts` — orphan reaper (per-instance PID files, spawner-liveness + identity gates)
- `src/index.ts` — plugin wiring; any change to factory invocation or singleton key

For files outside this list, "load-bearing" means any change that could alter subprocess lifecycle, tool schema shape, or plugin initialization order.

API shape (`{subject, fact <200 chars, citations, reason}`), recommended subjects, citation format, and the full seeding pattern: see `docs/research/copilot-memory-experiment-2026-05-03.md`.

Verify before storing. `store_memory` performs zero write-time validation — non-existent files, out-of-range lines, and fabricated facts all return `"Memory stored successfully."` (verified 2026-05-04 against CLI 1.0.40). Re-read the cited code in this session and only commit facts that hold. Polluted memories consume context budget in every future Copilot session on this repo until manual UI deletion or 28-day expiry; treat each `store_memory` call as a durable cost. Upstream docs claim stale memories may be silently dropped on read — unmeasured here, treat write-time verification as the only enforced safeguard.

## Changeset Policy

This package uses `0.x` unstable versioning. User-visible changes require a `.changeset/*.md` entry with a `minor` bump (not `patch`).
