---
'opencode-copilot-delegate': patch
---

Fix `copilot_resume` refusing valid UUID sessions on Copilot CLI 1.0.116. The local-session preflight now accepts a session directory containing `events.jsonl` (or `session.db` for older CLIs) instead of requiring `session.db`, which the CLI only creates lazily. The config directory is now read from `COPILOT_HOME` (legacy `COPILOT_CONFIG_DIR` still works as a fallback) and passed to the spawned process as `COPILOT_HOME`, so an explicit `config_dir` actually redirects Copilot.
