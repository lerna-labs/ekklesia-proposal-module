---
"proposal-module-server": patch
---

Refresh `ws` from 7.5.13 to 7.5.14 and `cross-spawn` from 7.0.6 to 7.1.2 in the root lockfile, and `cross-spawn` from 7.0.6 to 7.1.2 in `__frontend`'s lockfile. `ws` 7.5.14 fixes GHSA-37g9-w4hg-h9qr (memory exhaustion through automatic pong responses, affecting 7.0.0 up to but not including 7.5.14). `cross-spawn` 7.1.0 and later fix GHSA-ghv9-86vm-4v8m (command injection on Windows when spawning batch files, affecting 7.0.0 up to but not including 7.1.0). The resolved versions moved within the ranges the parent packages already declare, with no `package.json` change and no override.
