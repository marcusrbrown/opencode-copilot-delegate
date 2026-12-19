---
'opencode-copilot-delegate': patch
---

Resolve a missing Copilot home through its deepest existing parent, so a symlink followed by `..` into a home that does not exist yet can no longer select a different session store than the CLI would. A `..` after a missing component now returns a structured `ENOENT` error instead of a lexically collapsed path.

On Windows, `..` after a missing component is collapsed the way Win32 does before the deepest existing parent is searched, and an extended `\\?\UNC\` root keeps its server and share. A caller-supplied `config_dir` that cannot be resolved now gets the same rejection as one that does not match the operator's home, so it reveals nothing about the filesystem; the operator-configured home keeps its detailed error codes.
