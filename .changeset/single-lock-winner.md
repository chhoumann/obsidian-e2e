---
"obsidian-e2e": patch
---

Two runs can no longer hold the shared vault lock at once when several of them take over a lock left by a crashed run. A run that loses that race waits instead of failing with `ENOENT`.
