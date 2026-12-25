---
"obsidian-e2e": minor
---

Capture now waits for the requested viewport and theme together. A timed-out preparation reports the observed dimensions and theme.

Commands, waits and runner operations use caller deadlines and cancellation. Set `timeoutMs`, pass an `AbortSignal` or configure a Vitest hook timeout when a wait must end by a deadline. Recordings run until the driver exits unless you set `--max-seconds`. Stopping an instance waits for exit unless you opt into escalation with `graceMs`.

Diagnostics retain early errors and large subprocess output no longer trips a fixed buffer limit.
