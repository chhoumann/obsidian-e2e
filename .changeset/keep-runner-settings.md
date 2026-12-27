---
"obsidian-e2e": patch
---

`obsidian-e2e start` and `run` no longer lose the vault's settings while Obsidian starts. Turning off Restricted Mode reloads Obsidian, and on a busy machine that could interrupt Obsidian while it was saving `app.json`. The file was left empty, so Settings opened in a second window. The runner now lets Obsidian finish saving first. Before it reports ready, it also checks the settings it needs in the running app and in `app.json`, sets them again if they changed, and stops with an error if Obsidian cannot save them.
