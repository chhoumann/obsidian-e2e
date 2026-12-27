import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";

import {
  captureLaunchCommand,
  prepareCaptureProfile,
  runCaptureInstance,
} from "../../src/capture/launch";
import { launchObsidianInstance } from "../../src/runner/launch";
import { cleanupTempDirectories } from "../helpers/create-temp-dir";
import { installLinkingApp, readLinks } from "../helpers/fake-linking-app";

const LINK = "obsidian://probe?title=It's%20$(here)&time=12";

const tempDirectories: string[] = [];
let root: string;
let app: string;
let hostBin: string;

interface Profile {
  home: string;
  userDataPath: string;
}

beforeEach(async () => {
  // Keep the Linux CLI socket within 107 bytes regardless of the host's TMPDIR.
  root = await fs.mkdtemp("/tmp/obsidian links-");
  tempDirectories.push(root);
  app = await installLinkingApp(root);
  hostBin = path.join(root, "host-bin");
  await fs.mkdir(hostBin);
});

afterEach(() => cleanupTempDirectories(tempDirectories));

const hostEnv = () => ({
  DISPLAY: ":0",
  PATH: hostBin,
  XDG_CONFIG_HOME: path.join(root, "host-config"),
});

async function clickWhenStarted(profile: Profile, link: string): Promise<void> {
  await fs.mkdir(profile.userDataPath, { recursive: true });
  await fs.writeFile(path.join(profile.home, "click"), `${link}\n`);
}

async function startAndClick(name: string, link: string): Promise<Profile> {
  const instancePath = path.join(root, "profiles", name);
  const home = path.join(instancePath, "home");
  const profile = { home, userDataPath: path.join(home, "Library", "App Support", "obsidian") };
  await clickWhenStarted(profile, link);
  await fs.chmod(path.join(root, "profiles"), 0o700);
  await fs.chmod(instancePath, 0o700);
  await launchObsidianInstance(
    {
      obsidianApp: app,
      obsidianHome: home,
      userDataPath: profile.userDataPath,
      profileRoot: path.join(root, "profiles"),
      instancePath,
    },
    { platform: "linux", env: hostEnv() },
  );
  await vi.waitFor(() => readLinks(profile), { timeout: 5_000 });
  return profile;
}

async function captureAndClick(name: string, link: string): Promise<Profile> {
  const vaultPath = path.join(root, `${name}-vault`);
  await fs.mkdir(vaultPath);
  const options = {
    vaultPath,
    root: path.join(root, name),
    platform: "linux" as const,
    obsidianApp: app,
    env: hostEnv(),
  };
  const profile = await prepareCaptureProfile(options);
  await clickWhenStarted(profile, link);
  await runCaptureInstance(captureLaunchCommand(options, profile), () => {});
  return profile;
}

/** The desktop's `xdg-open`, whose obsidian:// handler belongs to `other`. */
async function installHostHandler(other: Profile): Promise<string> {
  const log = path.join(root, "host-opened");
  await fs.writeFile(
    path.join(hostBin, "xdg-open"),
    `#!/bin/sh
printf '%s\\n' "$1" >> "${log}"
case $1 in obsidian:*) exec "${app}" "--user-data-dir=${other.userDataPath}" "$1" ;; esac
`,
    { mode: 0o755 },
  );
  return log;
}

describe.each([
  ["start", startAndClick],
  ["capture launch", captureAndClick],
])("a link clicked in a Linux instance from %s", (_name, click) => {
  test("reaches that instance on a host without xdg-open", async () => {
    const profile = await click("a", LINK);

    expect(await readLinks(profile)).toEqual({ received: [LINK], opened: 0 });
  });

  test("never reaches the Obsidian that the host opens links with", async () => {
    const other = await click("b", "obsidian://probe?from=b");
    const hostLog = await installHostHandler(other);

    const profile = await click("a", LINK);

    expect(await readLinks(profile)).toEqual({ received: [LINK], opened: 0 });
    expect((await readLinks(other)).received).not.toContain(LINK);
    await expect(fs.access(hostLog)).rejects.toThrow("ENOENT");
  });

  test("goes to the host when it is not an obsidian:// link", async () => {
    const other = { home: root, userDataPath: root };
    const hostLog = await installHostHandler(other);
    const url = "https://example.com/?q=obsidian://probe&x=It's";

    const profile = await click("a", url);

    expect(await readLinks(profile)).toEqual({ received: [], opened: 0 });
    expect(await fs.readFile(hostLog, "utf8")).toBe(`${url}\n`);
  });

  test("still fails to open a web link on a host without xdg-open", async () => {
    const profile = await click("a", "https://example.com/");

    expect(await readLinks(profile)).toEqual({ received: [], opened: 127 });
  });
});
