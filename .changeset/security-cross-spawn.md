---
'opencode-copilot-delegate': patch
---

Clear GHSA-ghv9-86vm-4v8m (critical, Windows command injection when `cross-spawn` spawns batch files). The published server bundles `fkill`'s `execa` and its `cross-spawn` at build time, so this release rebuilds the plugin with `cross-spawn` 7.1.2 (pinned by a repository override and the lockfile). Earlier releases keep the vulnerable 7.0.6 copy in their bundle; upgrade to get the fix.
