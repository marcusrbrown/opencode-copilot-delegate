---
'opencode-copilot-delegate': patch
---

Fix `copilot_resume` refusing valid UUID sessions on Copilot CLI 1.0.116. The local-session preflight now accepts a session directory containing `events.jsonl` (or `session.db` for older CLIs) instead of requiring `session.db`, which the CLI only creates lazily.

The preflight looks up the operator's Copilot home (`COPILOT_HOME`, then legacy `COPILOT_CONFIG_DIR`, then `~/.copilot`; empty values are ignored). That home is resolved to an absolute canonical path and passed to the spawned Copilot process as `COPILOT_HOME`, so the preflight and the CLI always read the same session store, even when `COPILOT_HOME` is relative or only legacy `COPILOT_CONFIG_DIR` is set.

`config_dir` can no longer select a different home: it may only confirm the operator's home, and any other value is rejected before spawning. Migration: if you used `config_dir` to switch Copilot homes, start OpenCode with an absolute `COPILOT_HOME` instead and pass `config_dir` only to confirm that home.
