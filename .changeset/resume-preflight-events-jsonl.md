---
'opencode-copilot-delegate': minor
---

Fix `copilot_resume` refusing valid UUID sessions on Copilot CLI 1.0.116. The local-session preflight now accepts a session directory containing `events.jsonl` (or `session.db` for older CLIs) instead of requiring `session.db`, which the CLI only creates lazily.

The preflight looks up the operator's Copilot home (`COPILOT_HOME`, then legacy `COPILOT_CONFIG_DIR`, then `~/.copilot`; empty values are ignored). That home is resolved to an absolute canonical path and passed to the spawned Copilot process as `COPILOT_HOME` by both `copilot_delegate` and `copilot_resume`, so the preflight, the CLI and delegated sessions always share one session store, even when `COPILOT_HOME` is relative or only legacy `COPILOT_CONFIG_DIR` is set. A relative `COPILOT_HOME` now resolves against OpenCode's working directory for both tools; sessions created earlier under a relative home in a workspace directory stay reachable by starting OpenCode with an absolute `COPILOT_HOME` pointing at that store.

`config_dir` can no longer select a different home: it may only confirm the operator's home, and any other value is rejected before spawning (the error does not echo the supplied path). Migration: if you used `config_dir` to switch Copilot homes, start OpenCode with an absolute `COPILOT_HOME` instead and pass `config_dir` only to confirm that home.
