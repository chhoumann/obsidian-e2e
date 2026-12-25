---
"obsidian-e2e": minor
---

`obsidian-e2e start` and `run` accept `--timeout <ms>`. When it runs out, the command names what was not ready and why, stops the instance, removes its profile and exits with an error. Without the flag they keep waiting, and every 5 seconds they print what they are waiting for on stderr.

`obsidian-e2e stop` also stops processes that an instance starts while it is being stopped.

**Upgrading:** nothing stops on its own anymore. Commands used to end after 30 seconds and waits after 5. If your suite turns off its test runner's timeouts, for example with `testTimeout: 0`, a step that never finishes now hangs, so give those calls a `timeoutMs`. In CI, pass `--timeout` to `obsidian-e2e start`.
