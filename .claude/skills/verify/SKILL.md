---
name: verify
description: Check obsidian-e2e against a real headless Obsidian on Linux. Use after a change to the client, the command dispatch or the runner, and to find out why commands got slower. Not for the unit suite (`pnpm exec vp test`).
---

# Verify obsidian-e2e in real Obsidian

Run from the repo root on Linux with `Xvfb`, and `obsidian` from Obsidian 1.13 or later on `PATH`. The instance gets its own profile and vault under `$root`.

## Cost per command

This starts Obsidian on the built package and prints, for each kind of command, the CLI processes it starts and the time it takes:

```bash
pnpm exec vp pack
xvfb-run -a bash -eu -c '
  root=$(mktemp -d /tmp/e2e.XXXX)
  trap "node dist/runner/bin.mjs stop --root $root; rm -rf $root" EXIT
  exports=$(node dist/runner/bin.mjs start --root "$root" --print-env)
  eval "$exports"
  node .claude/skills/verify/command-cost.mjs
'
```

Expect one process per call in every row but the last, and a time close to what the command itself needs: a few milliseconds for the first three rows. The last command runs for 1 s, so status checks after 0.1, 0.3 and 0.7 s bring it to four processes. The script exits 1 when a row needs more processes than that.
