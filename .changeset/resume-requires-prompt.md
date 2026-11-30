---
'opencode-copilot-delegate': minor
---

Fix `copilot_resume` failing on Copilot CLI 1.0.116, which exits with `No prompt provided` when a non-interactive `--resume` has no prompt. `copilot_resume` now takes an optional `prompt` argument (non-empty string) and always passes it as `-p <prompt>`. When `prompt` is omitted it sends `Continue where you left off.`. All other arguments and validation are unchanged.
