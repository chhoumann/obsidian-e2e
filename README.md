<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/readme/hero-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/readme/hero-light.svg">
    <img src="docs/readme/hero-light.svg" width="434" alt="obsidian-e2e">
  </picture>
</h1>

obsidian-e2e tests Obsidian plugins in the desktop app your users run. It gives Vitest fixtures for the app, the vault and your plugin, and a runner that starts a private Obsidian with its own vault for each checkout. On Linux it runs without a display, so the same suite works on a server and in CI.

[Install](#install) · [Start with an AI coding agent](#start-with-an-ai-coding-agent) · [Quickstart](#quickstart) · [Full docs](https://tools.obsidian.guide/obsidian-e2e/)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/readme/architecture-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/readme/architecture-light.svg">
    <img src="docs/readme/architecture-light.svg" width="520" alt="A Vitest test drives one private instance per worktree: an isolated vault with your plugin build, opened in a live Obsidian app through the Obsidian CLI, on Xvfb on Linux. The test then checks the DOM and app state, vault files and metadata, and screenshots over CDP.">
  </picture>
</p>

## Install

```bash
npm i -D obsidian-e2e
```

```bash
pnpm add -D obsidian-e2e
```

```bash
bun add -d obsidian-e2e
```

You need Node 22.12 or newer, Vitest 5 (add `vitest` to the same command if your plugin doesn't have it), and the Obsidian desktop app with its CLI client:

- **Linux:** install Obsidian from the `.deb` or the tarball. Flatpak and Snap installs do not work. The CLI client is `obsidian-cli`, next to the executable. Hosts without a display also need `Xvfb` on `PATH` (the `xvfb` package on Debian and Ubuntu).
- **macOS:** in Obsidian, open **Settings > General > Advanced**, turn on "Command line interface", then use "Set up CLI to work in the terminal".

Windows is untested.

## Start with an AI coding agent

Open your plugin's repository in Claude Code, Codex, Cursor or another coding agent, and paste this:

```text
Add a real end-to-end smoke test to this Obsidian plugin with obsidian-e2e.
Read https://tools.obsidian.guide/obsidian-e2e.md first and use only APIs
documented there.

1. Inspect the repo. Find the plugin id and minAppVersion in manifest.json,
   the package manager, the build command, where the build writes main.js and
   styles.css, and any existing Vitest setup. Pick one command or view that
   shows the plugin's main behavior.
2. Check for Node 22.12+, the Obsidian desktop app and its CLI client. On
   Linux also check for xvfb. If something is missing, tell me what
   to install and stop.
3. Install obsidian-e2e and vitest 5 as dev dependencies. If the repo is on
   an older Vitest, ask me before upgrading it.
4. Create obsidian-e2e.config.mjs with pluginId, pluginArtifacts and
   buildCommand. Artifacts are linked from the repo root by the same relative
   path, so main.js and manifest.json must exist there after a build.
5. Create vitest.e2e.config.mts with fileParallelism: false and maxWorkers: 1,
   kept apart from the unit tests. Create tests/e2e/setup.ts with
   createPluginTest, resolveObsidianEnvOptions() and captureOnFailure: true.
6. Write tests/e2e/smoke.test.ts. Create a note in the sandbox, open it, run
   the plugin through obsidian.command(id).run() or its UI, then assert on
   the result a user would see. Also assert that obsidian.dev.runtimeErrors()
   is empty. Do not mock Obsidian. Editor commands are only listed while a
   note is open.
7. Add a script that builds, runs `obsidian-e2e start --print-env`, stops if
   that fails, evals the output, runs Vitest, and always runs
   `obsidian-e2e stop` at the end. Add .obsidian-e2e-vaults/ and
   .obsidian-e2e-artifacts/ to .gitignore.
8. Run the script. On Linux it is headless; set OBSIDIAN_CLI to the
   obsidian-cli file next to the Obsidian executable. On macOS Obsidian opens
   a visible window, so ask me before using --allow-gui. Never use my own
   vaults.
9. Prove the test can fail: break the behavior it covers, rebuild, see it
   fail for that reason, then restore the code and see it pass.

Report the files you changed, the commands you ran, the Obsidian version and
the final Vitest output. If you could not run the test, say so.
```

## Quickstart

This example tests a plugin called `my-plugin` whose "Insert heading" command writes a heading taken from its settings.

Create `obsidian-e2e.config.mjs` in the plugin's root. Only `pluginId` is required.

```js
export default {
  pluginId: "my-plugin",
  pluginArtifacts: ["manifest.json", "main.js", "styles.css"],
};
```

The runner links those files from your repo into the test vault, so leave out `styles.css` if you don't ship one.

Create `vitest.e2e.config.mts`. All tests share one running app, so they must not run in parallel.

```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/e2e/**/*.test.ts"],
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 60_000,
  },
});
```

Create `tests/e2e/setup.ts`. `resolveObsidianEnvOptions()` reads the variables the runner exports, which point the tests at the private instance.

```ts
import { createPluginTest, resolveObsidianEnvOptions } from "obsidian-e2e/vitest";
import "obsidian-e2e/matchers";

export const test = createPluginTest({
  ...resolveObsidianEnvOptions(),
  pluginId: "my-plugin",
  captureOnFailure: true,
});
```

Write the test in `tests/e2e/smoke.test.ts`:

```ts
import { expect } from "vitest";
import { test } from "./setup";

test("inserts the heading from settings", async ({ obsidian, plugin, sandbox }) => {
  await plugin.updateDataAndReload<{ heading: string }>((data) => {
    data.heading = "Standup";
  });

  await sandbox.writeNote({ path: "Daily.md", body: "" });
  await obsidian.open({ path: sandbox.path("Daily.md") });
  await obsidian.waitForActiveFile(sandbox.path("Daily.md"));

  await obsidian.command("my-plugin:insert-heading").run();

  await obsidian.waitForNotice("Heading inserted");
  await sandbox.waitForContent("Daily.md", (text) => text.includes("# Standup"));
  expect(await obsidian.dev.runtimeErrors()).toEqual([]);
});
```

The sandbox folder is deleted after each test, and `data.json` goes back to what it was.

Save this as `scripts/e2e.sh`. It stops before Vitest if Obsidian does not start, and it always cleans up the instance.

```bash
#!/usr/bin/env bash
set -euo pipefail

npm run build
trap 'npx obsidian-e2e stop' EXIT
exports="$(npx obsidian-e2e start --print-env)"
eval "$exports"
npx vitest run --config vitest.e2e.config.mts
```

On Linux, point the runner at the CLI client before you run it. The `.deb` links `/usr/bin/obsidian` to the app itself, so a bare `obsidian` can start a second app.

```bash
export OBSIDIAN_CLI=/opt/Obsidian/obsidian-cli
bash scripts/e2e.sh
```

On Linux, an `obsidian://` link clicked in the instance opens in that same instance, even if the host has no app for such links or opens them in another Obsidian. Other links go to the host's `xdg-open`.

`pnpm exec` or `bunx` work in place of `npx`. Add `.obsidian-e2e-vaults/` and `.obsidian-e2e-artifacts/` to `.gitignore`.

## Write more tests

### Seed the vault and check the UI

`createPluginTest` can write notes and plugin data before each test, and it restores them afterward. Matchers cover the vault, the app and the plugin, and `obsidian.dev.dom()` queries the page.

```ts
import { createPluginTest, resolveObsidianEnvOptions } from "obsidian-e2e/vitest";
import { expect } from "vitest";
import "obsidian-e2e/matchers";

const test = createPluginTest({
  ...resolveObsidianEnvOptions(),
  pluginId: "my-plugin",
  seedPluginData: { heading: "Standup" },
  seedVault: {
    "Inbox/Today.md": { note: { frontmatter: { tags: ["daily"] }, body: "" } },
  },
});

test("opens a seeded note", async ({ obsidian, plugin, vault }) => {
  await expect(plugin).toHavePluginData({ heading: "Standup" });
  await expect(vault).toHaveFrontmatter("Inbox/Today.md", { tags: ["daily"] });

  await obsidian.open({ path: "Inbox/Today.md" });
  await obsidian.waitForActiveFile("Inbox/Today.md");
  await expect(obsidian).toHaveCommand("my-plugin:insert-heading");

  const titles = await obsidian.dev.dom({
    selector: ".workspace-tab-header-inner-title",
    all: true,
    text: true,
  });
  expect(titles).toContain("Today");
});
```

Obsidian lists a command only while it is available. If yours uses `editorCallback`, open a note before you check for it.

### Reload once per file

`createPluginTest` prepares the plugin for every test. For a larger suite, `createPluginHarness` reloads it once per file and restores `data.json` between tests.

```ts
import { createPluginHarness, resolveObsidianEnvOptions } from "obsidian-e2e/vitest";
import { expect, test } from "vitest";

const useMyPlugin = createPluginHarness({
  ...resolveObsidianEnvOptions(),
  pluginId: "my-plugin",
  captureOnFailure: true,
});

const getContext = useMyPlugin("my-plugin runtime");

test("is enabled", async () => {
  const { plugin } = getContext();
  await expect(plugin.isEnabled()).resolves.toBe(true);
});
```

If your plugin needs time to start, set `reload.readyCommandId` to a command that is always available, or pass `waitUntilReady`.

### Read a failure

With `captureOnFailure: true`, each failed test writes a folder under `.obsidian-e2e-artifacts/`. It has a screenshot, the page's DOM, the active note, open tabs, notices, console messages, runtime errors and your plugin's data.

## Run in CI

Install Obsidian and `xvfb` on a Linux runner, set `OBSIDIAN_CLI`, and run the same `scripts/e2e.sh`. When `$DISPLAY` is unset, the runner starts Obsidian on a private Xvfb display. If Obsidian is outside `/opt/Obsidian`, set `OBSIDIAN_APP` to the executable, and keep `resources/` next to it.

Upload `.obsidian-e2e-artifacts/` when the job fails.

### Time limits

obsidian-e2e has no built-in limits. `start` and `run` wait until your plugin is ready and print what they are waiting for every 5 seconds. To fail instead, pass a limit in milliseconds. When it runs out, the command says what was not ready, stops the instance, even one that was already running, and exits with an error:

```bash
npx obsidian-e2e start --timeout 60000 --print-env
```

In tests, Vitest's `testTimeout` and `hookTimeout` are the only limits by default. If you turn those off with `0`, pass `timeoutMs` to the calls that need a limit.

**Upgrading to 0.19.0:** by default, earlier versions stopped a command after 30 seconds and `waitFor` after 5. Those limits are gone, so with `testTimeout: 0` a stuck step now hangs. Set a limit in Vitest or pass `timeoutMs`, and in CI pass `--timeout` to `start`. The hooks of `createPluginHarness` used to get 90 seconds and now follow Vitest's `hookTimeout`, which is 10 seconds by default. If your setup or teardown is slower, raise `hookTimeout` or pass `setupTimeoutMs` and `teardownTimeoutMs`.

Obsidian has no headless mode on macOS. Its window appears and takes focus, so `start`, `run` and `capture launch` refuse to open one when they detect CI or a coding agent. If you want the window, pass `--allow-gui` or set `OBSIDIAN_E2E_ALLOW_GUI=1`. To refuse in every shell, pass `--headless-only` or set `OBSIDIAN_E2E_HEADLESS_ONLY=1`.

## Capture screenshots and recordings

`obsidian-e2e capture` makes documentation screenshots and demo videos of a live Obsidian window over the Chrome DevTools Protocol. It needs `ffmpeg` for video, and `gifsicle` makes smaller GIFs if you have it.

`capture launch` runs in the foreground, so keep it in its own terminal:

```bash
npx obsidian-e2e provision --root /tmp/capture --vault Demo
npx obsidian-e2e capture launch --vault /tmp/capture/Demo
```

The first launch asks whether you trust the vault's plugins. In a second terminal, turn community plugins on through the CLI, then capture:

```bash
eval "$(npx obsidian-e2e capture launch --vault /tmp/capture/Demo --print-env)"
HOME="$OBSIDIAN_E2E_CAPTURE_HOME" XDG_RUNTIME_DIR="$OBSIDIAN_E2E_CAPTURE_HOME" \
  "${OBSIDIAN_CLI:-obsidian}" vault=Demo plugins:restrict off

npx obsidian-e2e capture prepare --width 1280 --height 800 --theme light
npx obsidian-e2e capture screenshot window.png --clean
npx obsidian-e2e capture record demo.webm --cursor -- ./drive-the-ui.sh
npx obsidian-e2e capture gif demo.webm demo.gif
```

`record` films while your command drives the UI, and it discards the take if that command fails. `screenshot` also takes `--selector <css>` or `--modal`. See [Screenshots and recordings](https://tools.obsidian.guide/obsidian-e2e/#screenshots-and-recordings) for the recording backends and every flag.

## Reference

The [full docs](https://tools.obsidian.guide/obsidian-e2e/) list every option, flag, matcher and client method.

### Commands

| Command                      | What it does                                                                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------- |
| `obsidian-e2e provision`     | Writes the vault and links your build. Never starts Obsidian.                                      |
| `obsidian-e2e start`         | Starts or reuses this checkout's instance, then reloads and checks the plugin.                     |
| `obsidian-e2e run [cmd]`     | Sends a command to the instance's Obsidian CLI, starting it if needed.                             |
| `obsidian-e2e stop`          | Stops the instance and deletes its profile. `--prune` also stops instances whose checkout is gone. |
| `obsidian-e2e capture <cmd>` | Takes screenshots and recordings.                                                                  |
| `obsidian-e2e android <cmd>` | Runs the plugin in the Obsidian Android app on an emulator.                                        |

`run` leaves a running instance as it is, so an open modal survives between commands. After a rebuild, pass `--reload`:

```bash
npx obsidian-e2e run --reload eval "code=app.vault.getName()"
```

Each command prints its flags with `--help`.

### Entry points

| Import                  | Contents                                                                                           |
| ----------------------- | -------------------------------------------------------------------------------------------------- |
| `obsidian-e2e/vitest`   | `createObsidianTest`, `createPluginTest`, `createPluginHarness`, `resolveObsidianEnvOptions`       |
| `obsidian-e2e/matchers` | `expect` matchers such as `toHaveFile`, `toHaveNote`, `toHaveActiveFile` and `toHavePluginData`    |
| `obsidian-e2e`          | `createObsidianClient`, `withVaultSandbox` and the vault lock, for scripts without Vitest fixtures |
| `obsidian-e2e/runner`   | The runner's functions, such as `provisionVault`, `ensureObsidianInstance` and `stopInstance`      |
| `obsidian-e2e/capture`  | The capture functions, such as `prepareCapture`, `captureScreenshot` and `withRecording`           |

### Fixtures

| Fixture    | Use it to                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------- |
| `obsidian` | Run commands, open notes, evaluate code, query the DOM and wait for notices, errors or indexed metadata |
| `vault`    | Read and write files anywhere in the test vault                                                         |
| `sandbox`  | Do the same in a folder that is deleted after the test                                                  |
| `plugin`   | Reload, enable or disable your plugin, and edit its `data.json`                                         |

`vault` and `sandbox` only touch files. To wait until Obsidian has indexed a note, use `obsidian.metadata.waitForFrontmatter()` or `waitForFileCache()`.

### Isolation

Each checkout gets its own vault, `HOME`, profile and CLI socket, so a feature branch and `main` can run side by side without touching your own vaults. The vault lives in `.obsidian-e2e-vaults/` in the checkout, and the profile under `/tmp`. The runner refuses to start an Obsidian older than your manifest's `minAppVersion`.

If several runs must share one vault, set `sharedVaultLock` and they [take turns](https://tools.obsidian.guide/obsidian-e2e/#shared-vault-lock).

## Contributing

Bug reports and fixes are welcome in [issues](https://github.com/chhoumann/obsidian-e2e/issues) and pull requests. Run the checks CI runs, and add a changeset with `pnpm changeset` when you change the published package:

```bash
pnpm install --frozen-lockfile
pnpm exec vp check
pnpm exec vp test
pnpm exec vp pack
pnpm run test:packed
```

Merging the version pull request that Changesets opens stages the release on npm. It goes public when a maintainer approves it with `npm stage approve <stage-id>`. See [CHANGELOG.md](CHANGELOG.md) for past releases.

obsidian-e2e is MIT-licensed. It is an independent project, not affiliated with or endorsed by Obsidian.
