---
"obsidian-e2e": patch
---

On Linux, an `obsidian://` link clicked in an isolated instance from `obsidian-e2e start`, `run` or `capture launch` now always opens in that same instance, even if the host has no `xdg-open` or no app for such links. A test instance's links can no longer land in another Obsidian instance on the host. Web links still go to the host.
