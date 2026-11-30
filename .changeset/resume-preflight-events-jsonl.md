---
'opencode-copilot-delegate': patch
---

Fix `copilot_resume` refusing valid UUID sessions on Copilot CLI 1.0.116. The local-session preflight now accepts a session directory containing `events.jsonl` (or `session.db` for older CLIs) instead of requiring `session.db`, which the CLI only creates lazily. The preflight looks up the operator's Copilot home (`COPILOT_HOME`, then legacy `COPILOT_CONFIG_DIR`, then `~/.copilot`; empty values are ignored). `config_dir` can no longer select a different home: it may only confirm the operator's home, any other value is rejected before spawning, and the plugin sets no home variable on the child process.
