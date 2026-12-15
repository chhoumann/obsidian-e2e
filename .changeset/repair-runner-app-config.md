---
"obsidian-e2e": minor
---

Use `repairRunnerAppConfig(vaultPath)` from `obsidian-e2e/runner` to restore runner settings before a restart without resetting the enabled plugins. Note helpers now read empty frontmatter and fences with trailing spaces or tabs, and preserve trailing whitespace in multiline YAML values.
