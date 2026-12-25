import path from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { launchObsidianInstance } from "../../src/runner/launch";
import {
  captureLaunchCommand,
  resolveCaptureProfile,
  runCaptureInstance,
} from "../../src/capture/launch";
import { cleanupTempDirectories, createTempDir } from "../helpers/create-temp-dir";

const dirs: string[] = [];
afterEach(() => cleanupTempDirectories(dirs));

async function launches(
  env: NodeJS.ProcessEnv,
  flags: { allowGui?: boolean; headlessOnly?: boolean } = {},
) {
  const profileRoot = await createTempDir(dirs, "gui-");
  const instancePath = path.join(profileRoot, "instance");
  const execFile = vi.fn(async () => ({ stdout: "", stderr: "" }));
  const options = {
    ...flags,
    env,
    platform: "darwin" as const,
    vaultPath: profileRoot,
    obsidianApp: process.execPath,
  };
  return {
    execFile,
    runner: () =>
      launchObsidianInstance(
        {
          ...flags,
          profileRoot,
          instancePath,
          obsidianHome: instancePath,
          userDataPath: instancePath,
          obsidianApp: "Obsidian",
        },
        { execFile, platform: "darwin", env },
      ),
    capture: async () =>
      runCaptureInstance({
        ...captureLaunchCommand(options, resolveCaptureProfile(options)),
        args: ["-e", "process.exit(0)"],
      }),
  };
}

test.each([
  "CI",
  "ORCA_AGENT_SESSION_ID",
  "ORCA_TERMINAL_HANDLE",
  "CODEX_THREAD_ID",
  "CLAUDECODE",
  "CLAUDE_CODE",
  "1",
  "true",
  "flag",
])("blocks visible macOS windows before either launch for %s", async (key) => {
  const env =
    key === "flag"
      ? {}
      : ["1", "true"].includes(key)
        ? { OBSIDIAN_E2E_HEADLESS_ONLY: key }
        : { [key]: "false" };
  const { runner, capture, execFile } = await launches(env, { headlessOnly: key === "flag" });
  const message =
    /automated macOS session.*no headless mode.*steals focus.*Linux.*xvfb-run.*--allow-gui.*OBSIDIAN_E2E_ALLOW_GUI=1/;
  await Promise.all([
    expect(runner()).rejects.toThrow(message),
    expect(capture()).rejects.toThrow(message),
  ]);
  expect(execFile).not.toHaveBeenCalled();
});

test.each(["1", "true", "flag", "interactive"])(
  "permits explicitly interactive macOS windows (%s)",
  async (key) => {
    const requested = key !== "interactive";
    const { runner, capture, execFile } = await launches(
      {
        CI: requested ? "yes" : "",
        OBSIDIAN_E2E_ALLOW_GUI: key,
        OBSIDIAN_E2E_HEADLESS_ONLY: requested ? "true" : "0",
      },
      { allowGui: key === "flag", headlessOnly: requested },
    );
    await runner();
    expect(execFile).toHaveBeenCalledOnce();
    expect(await capture()).toBe(0);
  },
);
