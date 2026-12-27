---
"obsidian-e2e": patch
---

Commands that need more than an instant in Obsidian, such as `dev:cdp` key presses and clicks, return as soon as they finish again. Since 0.19.0 each of them took at least 100 ms and started two extra CLI processes, because Obsidian answered "still running" at once and the client then checked back on a timer. The CLI call now stays open until the command finishes. Status checks still run beside it every 100 ms to 1 s, so a lost reply is recovered as before.
