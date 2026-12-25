import path from "node:path";
import process from "node:process";

export const DEFAULT_XVFB_SCREEN = "3840x3200x24";
/** Set in the app's environment when it runs on a private Xvfb display. */
const DEDICATED_DISPLAY_ENV = "OBSIDIAN_E2E_CAPTURE_XVFB";

export interface LaunchCommand {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
}

export interface GuiLaunchOptions {
  allowGui?: boolean;
  headlessOnly?: boolean;
}

export function assertGuiLaunchAllowed(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  options: GuiLaunchOptions,
): void {
  const enabled = (value?: string) => value === "1" || value === "true";
  if (platform !== "darwin" || options.allowGui || enabled(env.OBSIDIAN_E2E_ALLOW_GUI)) return;
  const automated = [
    "CI",
    "ORCA_AGENT_SESSION_ID",
    "ORCA_TERMINAL_HANDLE",
    "CODEX_THREAD_ID",
    "CLAUDECODE",
    "CLAUDE_CODE",
  ].some((key) => env[key]);
  if (automated || options.headlessOnly || enabled(env.OBSIDIAN_E2E_HEADLESS_ONLY)) {
    throw new Error(
      "Refusing to open Obsidian in an automated macOS session (CI, a coding agent, or --headless-only). " +
        "Obsidian has no headless mode on macOS: its desktop window appears on screen and steals focus. " +
        "Run headlessly on Linux instead, in CI, in a Linux container, or under xvfb-run. " +
        "If a visible macOS window is intentional, pass --allow-gui or set OBSIDIAN_E2E_ALLOW_GUI=1.",
    );
  }
}

export function defaultObsidianExecutable(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === "darwin") return "/Applications/Obsidian.app/Contents/MacOS/Obsidian";
  if (platform === "linux") return env.OBSIDIAN_APP || "/opt/Obsidian/obsidian";
  throw new Error(
    `No default Obsidian executable for ${platform} (untested platform); pass --obsidian-app <path>`,
  );
}

/** Electron's basic password store alone does not isolate macOS Keychain. */
export function isolatedProfileArgs(userDataPath: string, platform: NodeJS.Platform): string[] {
  return [
    `--user-data-dir=${userDataPath}`,
    "--password-store=basic",
    "--mute-audio",
    ...(platform === "linux" ? ["--disable-dev-shm-usage"] : []),
    ...(platform === "darwin" ? ["--use-mock-keychain"] : []),
  ];
}

interface XvfbOptions {
  platform: NodeJS.Platform;
  xvfb?: boolean;
  screen?: string;
  authDir: string;
}

// Without -f, xvfb-run makes a temp dir whose EXIT trap does not run on SIGTERM.
export const AUTH_FILE = "Xauthority";
const RESTORE_AUTH_AND_CWD = 'export XAUTHORITY="$1" && cd "$2" && shift 2 && exec "$@"';

export function withXvfb(command: LaunchCommand, options: XvfbOptions): LaunchCommand {
  const useXvfb = options.xvfb ?? (options.platform === "linux" && !command.env.DISPLAY);
  if (!useXvfb) return command;
  const authFile = path.join(options.authDir, AUTH_FILE);
  return {
    file: "xvfb-run",
    args: [
      "-a",
      "-f",
      // xvfb-run passes this on unquoted, and it is the only trace of the instance
      // in Xvfb's command line, by which `stop` finds a display whose xvfb-run died.
      /^[\w./-]+$/.test(authFile) ? authFile : AUTH_FILE,
      "-s",
      `-screen 0 ${options.screen ?? DEFAULT_XVFB_SCREEN}`,
      "/bin/sh",
      "-c",
      RESTORE_AUTH_AND_CWD,
      "sh",
      authFile,
      command.cwd ?? process.cwd(),
      command.file,
      ...command.args,
    ],
    // Marks a private display nothing else draws on: `record --backend auto`
    // only picks x11grab there (see detectX11Target).
    env: withoutWayland({ ...command.env, [DEDICATED_DISPLAY_ENV]: "1" }),
    // Where the relative auth file of a path with spaces resolves.
    cwd: options.authDir,
  };
}

/** Under Xvfb the app must not see (or prefer) an outer Wayland session. */
function withoutWayland(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { WAYLAND_DISPLAY: _wayland, WAYLAND_SOCKET: _socket, ...rest } = env;
  return { ...rest, XDG_SESSION_TYPE: "x11" };
}
