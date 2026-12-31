import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, test, vi } from "vite-plus/test";

import { runObsidianE2ECli } from "../../src/runner/cli";
import { resolveRunnerConfig } from "../../src/runner/config";
import { ensureObsidianInstance } from "../../src/runner/ensure";
import {
  cliSocketExists,
  launchObsidianInstance,
  type LaunchTarget,
} from "../../src/runner/launch";
import { stopInstance } from "../../src/runner/stop";
import { cleanupTempDirectories, createTempDir } from "../helpers/create-temp-dir";
import { installXvfbStandIns } from "../helpers/fake-xvfb";

const WAIT = { timeout: 5_000 };
const tempDirectories: string[] = [];

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

async function createProfileRoot(): Promise<string> {
  // Keep the Linux CLI socket within 107 bytes regardless of the host's TMPDIR.
  const root = await fs.mkdtemp("/tmp/obsidian profile-");
  tempDirectories.push(root);
  return root;
}

function launchTarget(profileRoot: string, id: string, obsidianApp: string): LaunchTarget {
  const instancePath = path.join(profileRoot, `demo-${id.repeat(12)}`);
  const obsidianHome = path.join(instancePath, "home");
  return {
    obsidianApp,
    obsidianHome,
    userDataPath: path.join(obsidianHome, ".config", "obsidian"),
    profileRoot,
    instancePath,
  };
}

/** `obsidian-e2e start`, without the steps that need a real plugin and app. */
function startInstance({
  app,
  env,
  profileRoot,
  worktree,
}: {
  app: string;
  env: NodeJS.ProcessEnv;
  profileRoot: string;
  worktree: string;
}): Promise<number> {
  return runObsidianE2ECli(
    ["start", "--profile-root", profileRoot, "--obsidian-app", app, "--timeout", "8000"],
    {
      cwd: worktree,
      env,
      stdout: () => {},
      stderr: () => {},
      loadRunnerConfig: async () => resolveRunnerConfig({ pluginId: "demo" }),
      ensureObsidianInstance: (options, config, deps) =>
        ensureObsidianInstance(options, config, {
          ...deps,
          provisionVault: async ({ vaultName, vaultPath, worktreePath }) => ({
            pluginPath: "",
            vaultName,
            vaultPath,
            worktreePath,
          }),
          assertObsidianMeetsMinAppVersion: async () => ({
            appVersion: "1.13.0",
            installerVersion: null,
            minAppVersion: "1.0.0",
          }),
        }),
      exec: { platform: "linux" },
    },
  );
}

describe("private display", () => {
  test("two starts at the same moment get their own display, and stopping one leaves the other", async () => {
    const { app, displays, isRunning, launches, path: PATH } = await installXvfbStandIns();
    const profileRoot = await createProfileRoot();
    const targets = ["a", "b"].map((id) => launchTarget(profileRoot, id, app));

    await Promise.all(
      targets.map((target) =>
        launchObsidianInstance(target, {
          platform: "linux",
          env: { ...process.env, DISPLAY: "", PATH },
        }),
      ),
    );

    const running = await vi.waitUntil(async () => {
      const found = await launches();
      return found.length === 2 && found;
    }, WAIT);
    expect(new Set(running.map(({ display }) => display))).toEqual(new Set([":0", ":1"]));

    const [stopped, kept] = targets.map(({ instancePath }) =>
      running.find(({ xauthority }) => xauthority === path.join(instancePath, "Xauthority"))!,
    );
    await stopInstance(targets[0]!.instancePath, { profileRoot });

    expect(isRunning(stopped!.pid)).toBe(false);
    expect(isRunning(kept!.pid)).toBe(true);
    const [display, ...others] = await displays();
    expect(others).toEqual([]);
    expect(display?.name).toBe(kept!.display);
    expect(isRunning(display!.pid)).toBe(true);
  });

  test("the display ends with the app", async () => {
    const {
      app,
      displays,
      path: PATH,
    } = await installXvfbStandIns({
      exitCode: 3,
    });
    const target = launchTarget(await createProfileRoot(), "a", app);

    const lost = await launchObsidianInstance(target, {
      platform: "linux",
      env: { ...process.env, DISPLAY: "", PATH },
    });

    await vi.waitUntil(() => lost?.aborted, WAIT);
    expect(await displays()).toEqual([]);
    expect(await fs.readFile(path.join(target.instancePath, "obsidian.log"), "utf8")).toBe(
      "Obsidian exited with code 3\n",
    );
  });

  test("an existing DISPLAY is used without starting Xvfb", async () => {
    const { app, displays, launches, path: PATH } = await installXvfbStandIns();
    const target = launchTarget(await createProfileRoot(), "a", app);

    await launchObsidianInstance(target, {
      platform: "linux",
      env: { ...process.env, DISPLAY: ":7", PATH },
    });

    const launch = await vi.waitUntil(async () => (await launches())[0], WAIT);
    expect(launch.display).toBe(":7");
    expect(await displays()).toEqual([]);
  });

  test("a start on a dead DISPLAY fails when Obsidian exits, and names the display", async () => {
    const { app, displays, path: PATH } = await installXvfbStandIns({ exitCode: 1 });
    const profileRoot = await createProfileRoot();
    const worktree = await createTempDir(tempDirectories, "display-dead-");

    const start = startInstance({
      app,
      env: { ...process.env, DISPLAY: ":7", PATH },
      profileRoot,
      worktree,
    });

    await expect(start).rejects.toThrow(
      /^Obsidian exited with code 1 while starting on the display :7\. Check that DISPLAY names a running X server .+ Logs: /,
    );
    const [instance] = await fs.readdir(profileRoot);
    await expect(
      fs.access(path.join(profileRoot, instance!, "obsidian.log")),
    ).resolves.toBeUndefined();
    expect(await displays()).toEqual([]);
  }, 15_000);

  test("a start whose Obsidian exits does not blame the private display", async () => {
    const { app, path: PATH } = await installXvfbStandIns({ exitCode: 3 });
    const profileRoot = await createProfileRoot();
    const worktree = await createTempDir(tempDirectories, "display-app-exit-");

    const start = startInstance({
      app,
      env: { ...process.env, DISPLAY: "", PATH },
      profileRoot,
      worktree,
    });

    await expect(start).rejects.toThrow(
      /^Obsidian exited, or its private display :0 was stopped\. Logs: /,
    );
    const [instance] = await fs.readdir(profileRoot);
    expect(await fs.readFile(path.join(profileRoot, instance!, "obsidian.log"), "utf8")).toBe(
      "Obsidian exited with code 3\n",
    );
  }, 15_000);

  test("without Xvfb the start says what to install", async () => {
    const { app } = await installXvfbStandIns();
    const target = launchTarget(await createProfileRoot(), "a", app);

    await expect(
      launchObsidianInstance(target, { platform: "linux", env: { PATH: "/nonexistent" } }),
    ).rejects.toThrow(/Cannot find Xvfb in PATH\. Install it .+ or set DISPLAY/);
  });

  test("an Xvfb that cannot open a display fails the start", async () => {
    const { app, path: PATH } = await installXvfbStandIns();
    await fs.writeFile(
      path.join(path.dirname(app), "Xvfb"),
      "#!/bin/sh\necho broken >&2\nexit 1\n",
    );
    const target = launchTarget(await createProfileRoot(), "a", app);

    await expect(
      launchObsidianInstance(target, {
        platform: "linux",
        env: { ...process.env, DISPLAY: "", PATH },
      }),
    ).rejects.toThrow(
      `Xvfb exited with code 1 before it opened a display. Logs: ${target.instancePath}`,
    );
    expect(await fs.readFile(path.join(target.instancePath, "xvfb.log"), "utf8")).toBe("broken\n");
  });

  test("losing the display while Obsidian starts fails the start and ends the app", async () => {
    const { app, displays, isRunning, launches, path: PATH } = await installXvfbStandIns();
    const profileRoot = await createProfileRoot();
    const worktree = await createTempDir(tempDirectories, "display-lost-");
    const start = startInstance({
      app,
      env: { ...process.env, DISPLAY: "", PATH },
      profileRoot,
      worktree,
    });
    start.catch(() => {});
    const launch = await vi.waitUntil(async () => (await launches())[0], WAIT);

    process.kill((await displays())[0]!.pid, "SIGKILL");

    await expect(start).rejects.toThrow(
      /^Lost the private display :0: Xvfb was killed by SIGKILL\. Logs: /,
    );
    expect(isRunning(launch.pid)).toBe(false);
    await expect(
      fs.access(path.join(path.dirname(launch.xauthority!), "obsidian.log")),
    ).resolves.toBeUndefined();
  }, 15_000);

  test.for([
    ["has exited", "SIGKILL"],
    ["is still exiting", "SIGTERM"],
  ] as const)(
    "losing the display while `run` waits fails it when the app %s",
    { timeout: 15_000 },
    async ([, signal]) => {
      const standIns = await installXvfbStandIns({ listen: true });
      const { app, cli, commandReceived, displays, launches, path: PATH } = standIns;
      const profileRoot = await createProfileRoot();
      const worktree = await createTempDir(tempDirectories, "display-lost-run-");
      const env = { ...process.env, DISPLAY: "", PATH };
      const run = runObsidianE2ECli(
        [
          "run",
          "--profile-root",
          profileRoot,
          "--obsidian-app",
          app,
          "--obsidian-bin",
          cli,
          "eval",
        ],
        {
          cwd: worktree,
          env,
          loadRunnerConfig: async () => resolveRunnerConfig({ pluginId: "demo" }),
          ensureObsidianInstance: async (options) => {
            await fs.mkdir(options.obsidianHome, { recursive: true, mode: 0o700 });
            await launchObsidianInstance(options, { platform: "linux", env });
            await vi.waitUntil(() => cliSocketExists(options), WAIT);
            const { vaultName, vaultPath, worktreePath } = options;
            return {
              provision: { pluginPath: "", vaultName, vaultPath, worktreePath },
              launched: true,
              reused: false,
              appVersion: null,
              minAppVersion: null,
            };
          },
          exec: { platform: "linux" },
        },
      );
      run.catch(() => {});
      await vi.waitUntil(commandReceived, WAIT);

      // An X client exits when its display is gone.
      process.kill((await displays())[0]!.pid, "SIGKILL");
      const [launch] = await launches();
      process.kill(launch!.pid, signal);

      await expect(run).rejects.toThrow(
        /^Lost the Obsidian instance for demo-\S+ while it ran "eval": Obsidian or its display ended\. Logs: /,
      );
      await expect(run).rejects.toThrow(path.dirname(launch!.xauthority!));
    },
  );
});
