---
'opencode-copilot-delegate': patch
---

Clear GHSA-ghv9-86vm-4v8m (critical, Windows command injection when `cross-spawn` spawns batch files). `fkill`'s `execa` copies resolve `cross-spawn` 7.1.2 instead of 7.0.6. Installs of this package already resolve the patched version through `execa`'s `^7.0.6` range; the repository override and lockfile now pin it too.
