---
"obsidian-e2e": patch
---

`plugin.enable()` and `plugin.disable()` now resolve only after Obsidian has saved the plugin list to `community-plugins.json`. Obsidian saves toggles on a debounce, so an `obsidian-e2e stop` or app restart right after an awaited toggle used to bring the plugin back in its old state.
