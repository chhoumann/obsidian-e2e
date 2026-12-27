import { type ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import {
  assertGuiLaunchAllowed,
  type GuiLaunchOptions,
  defaultObsidianExecutable,
  type LaunchCommand,
  isolatedProfileArgs,
  withXvfb,
} from "../core/launch-command";
import { commandErrorMessage } from "../core/errors";
import { type PrivateDisplay, startXvfb } from "../core/xvfb";
import { privateHomeEnv } from "../env/resolve-env";
import { toShellExports, writeJson } from "../runner/fs-utils";
import { withLinkHandler, writeLinkHandler } from "../runner/link-handler";
import { ensureSecureDir } from "../runner/security";

export const DEFAULT_CDP_PORT = 9333;
export const DEFAULT_CAPTURE_SCALE = 2;
export { DEFAULT_XVFB_SCREEN } from "../core/launch-command";

/**
 * A dedicated, disposable capture instance: its own HOME/profile, a CDP port,
 * and a forced device scale factor. Deliberately separate from the runner's
 * test instance so capture work never disturbs (or is disturbed by) the
 * start/run/reload lifecycle, and so the DPR is real rather than emulated.
 */
export interface CaptureLaunchOptions extends GuiLaunchOptions {
  /** Existing vault folder to open (e.g. one laid down by `obsidian-e2e provision`). */
  vaultPath: string;
  /** Profile root; defaults to `/tmp/obsidian-e2e-capture-<port>`. */
  root?: string;
  cdpPort?: number;
  scale?: number;
  /** Xvfb screen spec `WxHxDepth`, only used on a private Xvfb display. */
  screen?: string;
  /** Obsidian executable (not the CLI). Defaults per platform. */
  obsidianApp?: string;
  /** Run on a private Xvfb display. Defaults to Linux without `$DISPLAY`. */
  xvfb?: boolean;
  /** Appended verbatim to the Obsidian argv. */
  extraArgs?: string[];
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

export interface CaptureProfile {
  root: string;
  home: string;
  userDataPath: string;
  vaultName: string;
  vaultPath: string;
  cdpPort: number;
  warnings: string[];
}

export interface CaptureLaunchCommand extends LaunchCommand, GuiLaunchOptions {
  platform?: NodeJS.Platform;
}

function captureVaultId(vaultPath: string): string {
  return crypto.createHash("sha256").update(path.resolve(vaultPath)).digest("hex").slice(0, 16);
}

/** Pure path resolution; no filesystem access. */
export function resolveCaptureProfile(
  options: CaptureLaunchOptions,
): Omit<CaptureProfile, "warnings"> {
  const cdpPort = options.cdpPort ?? DEFAULT_CDP_PORT;
  const root = path.resolve(options.root ?? `/tmp/obsidian-e2e-capture-${cdpPort}`);
  const home = path.join(root, "home");
  const platform = options.platform ?? process.platform;
  const userDataPath =
    platform === "darwin"
      ? path.join(home, "Library", "Application Support", "obsidian")
      : path.join(home, ".config", "obsidian");
  const vaultPath = path.resolve(options.vaultPath);
  return { root, home, userDataPath, vaultName: path.basename(vaultPath), vaultPath, cdpPort };
}

/**
 * Create the private profile and register the vault as the one open vault (with
 * the CLI enabled so `HOME=<home> XDG_RUNTIME_DIR=<home> obsidian vault=<name> ...`
 * also works). Never writes inside the vault; it only reports vault config that
 * commonly spoils captures.
 */
export async function prepareCaptureProfile(
  options: CaptureLaunchOptions,
): Promise<CaptureProfile> {
  const profile = resolveCaptureProfile(options);
  const stat = await fs.stat(profile.vaultPath).catch(() => null);
  if (!stat?.isDirectory()) {
    throw new Error(`Capture vault does not exist: ${profile.vaultPath}`);
  }
  await ensureSecureDir(profile.root);
  await fs.mkdir(profile.userDataPath, { recursive: true, mode: 0o700 });
  await writeJson(
    path.join(profile.userDataPath, "obsidian.json"),
    {
      cli: true,
      updateDisabled: true,
      vaults: {
        [captureVaultId(profile.vaultPath)]: {
          open: true,
          path: profile.vaultPath,
          ts: Date.now(),
        },
      },
    },
    { mode: 0o600 },
  );
  const { platform = process.platform, env = process.env } = options;
  if (platform === "linux") {
    const obsidianApp = options.obsidianApp ?? defaultObsidianExecutable(platform, env);
    await writeLinkHandler(profile.home, { obsidianApp, userDataPath: profile.userDataPath }, env);
  }

  const warnings: string[] = [];
  try {
    const core = JSON.parse(
      await fs.readFile(path.join(profile.vaultPath, ".obsidian", "core-plugins.json"), "utf8"),
    ) as unknown;
    if (Array.isArray(core) && core.length === 0) {
      warnings.push(
        ".obsidian/core-plugins.json is [] (all core plugins off: no command palette, file " +
          "explorer, ...). Delete it before launch if the capture needs them.",
      );
    }
  } catch {
    // absent or unreadable: Obsidian's defaults apply
  }
  return { ...profile, warnings };
}

/** Build the argv; exported so the exact launch shape is unit-testable. */
export function captureLaunchCommand(
  options: CaptureLaunchOptions,
  profile: Pick<CaptureProfile, "home" | "userDataPath" | "cdpPort">,
): CaptureLaunchCommand {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const scale = options.scale ?? DEFAULT_CAPTURE_SCALE;
  const app = options.obsidianApp ?? defaultObsidianExecutable(platform, env);
  const appEnv = privateHomeEnv(profile.home, env, platform);
  const appArgs = [
    ...(platform === "linux" ? ["--no-sandbox"] : []),
    ...isolatedProfileArgs(profile.userDataPath, platform),
    `--remote-debugging-port=${profile.cdpPort}`,
    `--force-device-scale-factor=${scale}`,
    ...(options.extraArgs ?? []),
  ];
  return {
    platform,
    allowGui: options.allowGui,
    headlessOnly: options.headlessOnly,
    ...withXvfb(
      {
        file: app,
        args: appArgs,
        env: platform === "linux" ? withLinkHandler(appEnv, profile.home) : appEnv,
      },
      {
        platform,
        xvfb: options.xvfb,
        screen: options.screen,
        dir: profile.home,
      },
    ),
  };
}

export function captureShellExports(profile: Omit<CaptureProfile, "warnings">): string {
  return `${toShellExports([
    { name: "OBSIDIAN_E2E_CDP_PORT", value: String(profile.cdpPort) },
    { name: "OBSIDIAN_E2E_CAPTURE_HOME", value: profile.home },
    { name: "OBSIDIAN_E2E_CAPTURE_VAULT", value: profile.vaultName },
    { name: "OBSIDIAN_E2E_CAPTURE_VAULT_PATH", value: profile.vaultPath },
  ])}\n`;
}

/**
 * Run the capture instance in the FOREGROUND until it exits, forwarding
 * SIGINT/SIGTERM. Supervise it with whatever keeps processes alive on the host
 * (a terminal, tmux, a systemd or launchd service); there is intentionally no
 * detach/reap/reuse logic here - that lifecycle belongs to the runner.
 */
export async function runCaptureInstance(
  command: CaptureLaunchCommand,
  log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): Promise<number> {
  assertGuiLaunchAllowed(command.platform ?? process.platform, command.env, command);
  // Own process group, to signal Obsidian together with its helpers.
  const group = process.platform !== "win32";
  let child: ChildProcess | undefined;
  let display: PrivateDisplay | undefined;
  const signalTree = (signal: NodeJS.Signals) => {
    if (!child) return;
    try {
      if (group && child.pid !== undefined) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {
      // already gone
    }
  };
  let received: NodeJS.Signals | undefined;
  const stopped = new AbortController();
  const forward = (signal: NodeJS.Signals) => () => {
    const repeated = received !== undefined;
    received ??= signal;
    stopped.abort();
    signalTree(repeated ? "SIGKILL" : signal);
  };
  const onInt = forward("SIGINT");
  const onTerm = forward("SIGTERM");
  const onHup = forward("SIGHUP");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  process.on("SIGHUP", onHup);
  const signalExitCode = (signal: NodeJS.Signals) => 128 + (os.constants.signals[signal] ?? 15);
  try {
    if (command.xvfb) display = await startXvfb(command.xvfb, command.env, stopped.signal);
    stopped.signal.throwIfAborted();
    const app = (child = spawn(command.file, command.args, {
      env: { ...command.env, ...display?.env },
      stdio: "inherit",
      detached: group,
    }));
    return await new Promise<number>((resolve, reject) => {
      app.on("error", (error) => {
        log(`Failed to launch ${command.file}: ${error.message}`);
        resolve(1);
      });
      app.on("close", (code, signal) => {
        const stoppedBy = received ?? signal;
        resolve(stoppedBy ? signalExitCode(stoppedBy) : (code ?? 1));
      });
      display?.lost.addEventListener("abort", () => reject(display?.lost.reason));
    });
  } catch (error) {
    if (received) return signalExitCode(received);
    log(commandErrorMessage(error));
    return 1;
  } finally {
    signalTree("SIGKILL"); // whatever is left of Obsidian and its helpers
    display?.stop();
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    process.off("SIGHUP", onHup);
  }
}
