---
"obsidian-e2e": patch
---

Give every Obsidian started without `$DISPLAY` its own Xvfb display. Starts at the same moment could end up on one display, and lose it when the first of them stopped. Xvfb now picks the display itself, and it ends with the instance it belongs to. If the display is lost while Obsidian starts, or while `capture launch` runs, the command fails at once and says so instead of hanging.

`Xvfb` itself must now be on `PATH` when `$DISPLAY` is unset: `xvfb-run` alone is not enough. On Debian and Ubuntu, the `xvfb` package has both. `xauth` is no longer required.

`obsidian-e2e run -- <command>` now exits with code 1 and says which instance was lost, and where its logs are, if Obsidian or its display ends before the command finishes. It used to exit with code 0 and print nothing.
