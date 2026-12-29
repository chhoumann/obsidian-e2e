---
"obsidian-e2e": patch
---

A command that is running when Obsidian exits or loses its display now fails within a fraction of a second. It used to hang until Vitest's `testTimeout`, because the client kept asking an Obsidian that was gone for the result. The error is an `ObsidianCommandDispatchError`, or a `DevEvalAsyncError` from `evalJsonAsync`, with the new reason `app-exited`.

`start` and `run` now fail as soon as Obsidian exits with an error or is killed by a signal while it starts on an existing `$DISPLAY`, for example because no X server runs there. The error names the display and the log directory. They used to wait forever.
