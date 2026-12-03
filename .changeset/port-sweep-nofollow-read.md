---
'opencode-copilot-delegate': patch
---

Open stale RPC port files with `O_NOFOLLOW` during the startup sweep, so a port file swapped for a symlink after the type check is kept and never read.
