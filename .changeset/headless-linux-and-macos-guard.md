---
"obsidian-e2e": minor
---

Automated macOS sessions (CI and coding agents) no longer open a visible Obsidian window that steals focus. Run headlessly on Linux instead, or pass `--allow-gui` (or set `OBSIDIAN_E2E_ALLOW_GUI=1`) when the window is intentional. `--headless-only` (`OBSIDIAN_E2E_HEADLESS_ONLY=1`) applies the same rule in any shell. On Linux, `OBSIDIAN_APP` selects the Obsidian executable and `OBSIDIAN_CLI` or `OBSIDIAN_BIN` the CLI client when no flag or config sets them, and Chromium uses disk-backed shared memory so small container `/dev/shm` mounts are enough.
