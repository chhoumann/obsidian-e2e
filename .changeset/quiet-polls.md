---
"obsidian-e2e": patch
---

Command output no longer picks up Obsidian log lines from the status checks that run while a command is pending. This corrupted `exec("eval")`, `dev.eval` and `dev.evalRaw` results for async code.

Waits without an `intervalMs` pause 100 ms between attempts again.
