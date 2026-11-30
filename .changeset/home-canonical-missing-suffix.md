---
'opencode-copilot-delegate': patch
---

Resolve a missing Copilot home through its deepest existing parent, so a symlink followed by `..` into a home that does not exist yet can no longer select a different session store than the CLI would. A `..` after a missing component now returns a structured `ENOENT` error instead of a lexically collapsed path.
