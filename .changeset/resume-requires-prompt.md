---
'opencode-copilot-delegate': minor
---

Fix `copilot_resume` failing on Copilot CLI 1.0.116, which exits with `No prompt provided` when a non-interactive `--resume` has no prompt. `copilot_resume` now takes an optional `prompt` argument (non-empty string) and always passes it to Copilot. When `prompt` is omitted it sends `Continue where you left off.`. All other arguments and validation are unchanged.

Both `copilot_resume` and `copilot_delegate` now pass the prompt as a single `--prompt=<text>` argument instead of `-p <text>`. The CLI's argument parser rejected a prompt that began with `-` (for example `--version please…`) as an unknown flag; such prompts now reach Copilot intact.
