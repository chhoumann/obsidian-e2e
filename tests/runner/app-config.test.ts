import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, expect, test } from "vite-plus/test";

import { resolveRunnerConfig } from "../../src/runner/config";
import { ensureObsidianInstance } from "../../src/runner/ensure";
import type { ExecFileFn } from "../../src/runner/launch";
import { cleanupTempDirectories, createTempDir } from "../helpers/create-temp-dir";

const REQUIRED = { settingsPopoutWindow: false, spellcheck: false, trashOption: "local" };
const tempDirectories: string[] = [];
let vaultPath: string;
let appJson: string;

beforeEach(async () => {
  vaultPath = await createTempDir(tempDirectories, "app-config-");
  appJson = path.join(vaultPath, ".obsidian", "app.json");
  await fs.mkdir(path.dirname(appJson));
  await fs.writeFile(appJson, JSON.stringify({ ...REQUIRED, showLineNumber: true }));
});

afterEach(() => cleanupTempDirectories(tempDirectories));

/**
 * Obsidian's vault config as 1.13-1.15 handles it: each boot reads app.json, takes
 * an unreadable file for "no settings", and requests a delayed save. A save empties
 * the file before writing it. Here that delayed save always falls due as the
 * renderer reloads, so the reload cuts it off between those two steps.
 */
async function bootObsidian() {
  const boot = async (restricted: boolean) => {
    const config: Record<string, unknown> = await fs
      .readFile(appJson, "utf8")
      .then(JSON.parse)
      .catch(() => ({}));
    let savePending = true;
    // Obsidian ignores a failed write.
    const saveConfig = () => fs.writeFile(appJson, JSON.stringify(config)).catch(() => {});
    const requestSaveConfig = {
      cancel: () => void (savePending = false),
      run: () => {
        if (!savePending) return undefined;
        savePending = false;
        return saveConfig();
      },
    };
    return {
      cutOffPendingSave: async () => {
        if (savePending) await fs.writeFile(appJson, "");
      },
      internalPlugins: { requestSaveConfig: { run: () => undefined } },
      plugins: { isEnabled: () => !restricted, plugins: { quickadd: {} } },
      vault: {
        config,
        readConfigJson: async () => JSON.parse(await fs.readFile(appJson, "utf8")) as unknown,
        requestSaveConfig,
        saveConfig,
        setConfig: (key: string, value: unknown) => {
          if (config[key] === value) return;
          config[key] = value;
          savePending = true;
        },
      },
      workspace: { layoutReady: true },
    };
  };

  const obsidian = { app: await boot(true), beforeReload: async () => {} };
  const execFile: ExecFileFn = async (_file, args) => {
    if (args[1] === "plugins:restrict") {
      await obsidian.app.cutOffPendingSave();
      await obsidian.beforeReload();
      obsidian.app = await boot(false);
      return { stdout: "Restricted mode disabled. Reloading...", stderr: "" };
    }
    const code = args[2]!.slice("code=".length).replace(/performance\.timeOrigin > \d+/, "true");
    (globalThis as { app?: unknown }).app = obsidian.app;
    return { stdout: `=> ${String(await (0, eval)(code))}`, stderr: "" };
  };
  return { execFile, obsidian };
}

function start(execFile: ExecFileFn) {
  const root = path.dirname(vaultPath);
  return ensureObsidianInstance(
    {
      dataPath: undefined,
      force: false,
      instanceId: "quickadd-1",
      instancePath: root,
      json: false,
      launch: true,
      obsidianApp: "obsidian",
      obsidianBin: "obsidian",
      obsidianHome: root,
      printEnv: false,
      profileRoot: root,
      rootPath: root,
      skipVersionGuard: true,
      userDataPath: root,
      vaultName: path.basename(vaultPath),
      vaultPath,
      worktreePath: root,
    },
    resolveRunnerConfig({ pluginId: "quickadd" }),
    {
      exec: { execFile, timeoutMs: 5_000 },
      isInstanceReady: async () => false,
      launchObsidianInstance: async () => {},
      prepareObsidianProfile: async () => ({
        appVersion: null,
        obsidianJsonPath: "",
        userDataPath: root,
        vaultId: "",
      }),
      provisionVault: async () => ({
        pluginPath: "",
        vaultName: "",
        vaultPath,
        worktreePath: root,
      }),
      readInstanceMarker: async () => null,
      stampInstanceMarkerAppVersion: async () => {},
      waitForInstanceReady: async () => vaultPath,
    },
  );
}

test("disabling Restricted Mode does not reload Obsidian while it still has settings to save", async () => {
  const { execFile, obsidian } = await bootObsidian();

  await start(execFile);

  const expected = { ...REQUIRED, showLineNumber: true };
  expect(obsidian.app.vault.config, "the reload cut off a save and lost the settings").toEqual(
    expected,
  );
  expect(JSON.parse(await fs.readFile(appJson, "utf8"))).toEqual(expected);
});

test("a started instance uses the runner's settings even when app.json was replaced", async () => {
  const { execFile, obsidian } = await bootObsidian();
  obsidian.beforeReload = () => fs.writeFile(appJson, "{}");

  await start(execFile);

  expect(obsidian.app.vault.config, "start reported ready without the runner's settings").toEqual(
    REQUIRED,
  );
  expect(JSON.parse(await fs.readFile(appJson, "utf8"))).toEqual(REQUIRED);
});

test("start fails and names the settings Obsidian could not save", async () => {
  const { execFile, obsidian } = await bootObsidian();
  obsidian.beforeReload = async () => {
    await fs.writeFile(appJson, '{"spellcheck":false}');
    await fs.chmod(appJson, 0o444);
  };

  await expect(start(execFile)).rejects.toThrow(
    `Obsidian did not save the settings the runner needs to ${appJson}. ` +
      "Last result: => still wrong: settingsPopoutWindow, trashOption",
  );
});
