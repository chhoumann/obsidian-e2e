---
"obsidian-e2e": patch
---

`run` and `start` without `--root` no longer end a running instance that was started with `--root`. They now fail at once, change nothing, and name the `--root` to pass. They used to launch a second Obsidian on the same profile, which handed over to the first one and exited. On a private display that ended with "Lost the private display" and stopped the running instance too, and on an existing `$DISPLAY` the command waited forever.

When Obsidian exits while it starts on a private display, the error now says so instead of "Lost the private display".
