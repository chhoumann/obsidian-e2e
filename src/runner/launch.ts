import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import {
  createDispatchState,
  isNonRecoverableCommandArgv,
  runRecoverableArgv,
  type DispatchState,
} from "../core/dispatch";
import { WaitForTimeoutError, commandErrorMessage } from "../core/errors";
import {
  assertGuiLaunchAllowed,
  type GuiLaunchOptions,
  isolatedProfileArgs,
  withXvfb,
} from "../core/launch-command";
import { executeCommand } from "../core/transport";
import type { CommandTransport } from "../core/types";
import { waitForValue } from "../core/wait";
import { privateHomeEnv } from "../env/resolve-env";
import { ensureSecureDir } from "./security";
import type { ReadyProbe } from "./types";

const CLI_SOCKET_FILE = ".obsidian-cli.sock";
// sockaddr_un.sun_path holds 108 bytes, including the terminating NUL.
const MAX_LINUX_SOCKET_PATH_BYTES = 107;

export interface ExecFileResult {
  stdout: string;
  stderr: string;
}

export interface ExecFileRunOptions {
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  encoding?: BufferEncoding;
  recoverable?: boolean;
  timeout?: number;
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options?: ExecFileRunOptions,
) => Promise<ExecFileResult>;

/** Start a process that outlives this one, with its output appended to `logPath`. */
export type SpawnDetachedFn = (
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string; logPath: string },
) => Promise<void>;

export interface ObsidianExecDependencies {
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  execFile?: ExecFileFn;
  transport?: CommandTransport;
  /**
   * Whether vault-targeted CLI calls use recoverable dispatch (`core/dispatch`).
   * Defaults to `true` when using the built-in `core/transport` and `false` when
   * a custom `execFile` or `transport` is injected.
   */
  recoverable?: boolean;
  dispatchState?: DispatchState;
  spawnDetached?: SpawnDetachedFn;
  platform?: NodeJS.Platform;
  socketExists?: (socketPath: string) => Promise<boolean>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  intervalMs?: number;
  /** Injectable owner uid for the launch-time secure-dir guard. */
  currentUid?: number | null;
}

export interface ObsidianExecTarget {
  obsidianBin: string;
  obsidianHome: string;
}

export interface VaultExecTarget extends ObsidianExecTarget {
  vaultName: string;
}

export interface InstanceReadyTarget extends VaultExecTarget {
  vaultPath: string;
}

export interface LaunchTarget extends GuiLaunchOptions {
  obsidianApp: string;
  obsidianHome: string;
  userDataPath: string;
  profileRoot: string;
  instancePath: string;
}

const defaultExecFile: ExecFileFn = async (file, args, options = {}) => {
  const result = await executeCommand({
    argv: [...args],
    bin: file,
    env: options.env,
    signal: options.signal,
    timeoutMs: options.timeout,
  });
  return { stdout: result.stdout, stderr: result.stderr };
};

const defaultSpawnDetached: SpawnDetachedFn = async (file, args, { env, cwd, logPath }) => {
  const log = await fs.open(logPath, "a", 0o600);
  try {
    const child = spawn(file, [...args], {
      detached: true,
      env,
      cwd,
      stdio: ["ignore", log.fd, log.fd],
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
  } finally {
    await log.close();
  }
};

async function isExecutableFile(file: string): Promise<boolean> {
  try {
    await fs.access(file, fs.constants.X_OK);
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

const defaultSocketExists = async (socketPath: string): Promise<boolean> => {
  try {
    await fs.lstat(socketPath);
    return true;
  } catch {
    return false;
  }
};

function resolveExec(deps?: ObsidianExecDependencies): ExecFileFn {
  return deps?.execFile ?? defaultExecFile;
}

function resolveTransport(deps?: ObsidianExecDependencies): CommandTransport {
  if (deps?.transport) {
    return deps.transport;
  }
  if (deps?.execFile) {
    const execFile = deps.execFile;
    return async (request) => {
      const { stdout, stderr } = await execFile(request.bin, request.argv, {
        encoding: "utf8",
        env: request.env,
        timeout: request.timeoutMs,
        signal: request.signal,
      });
      return {
        argv: request.argv,
        command: request.bin,
        exitCode: 0,
        stderr,
        stdout,
      };
    };
  }
  return executeCommand;
}

function isRecoverableByDefault(deps?: ObsidianExecDependencies): boolean {
  return !deps?.execFile && !deps?.transport;
}

function resolveSocketExists(
  deps?: ObsidianExecDependencies,
): (socketPath: string) => Promise<boolean> {
  return deps?.socketExists ?? defaultSocketExists;
}

function resolveNow(deps?: ObsidianExecDependencies): () => number {
  return deps?.now ?? Date.now;
}

function resolveSleep(deps?: ObsidianExecDependencies): (ms: number) => Promise<void> {
  return deps?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
}

function resolvePlatform(deps?: ObsidianExecDependencies): NodeJS.Platform {
  return deps?.platform ?? process.platform;
}

function obsidianEnv(
  target: { obsidianHome: string },
  deps?: ObsidianExecDependencies,
): NodeJS.ProcessEnv {
  return privateHomeEnv(target.obsidianHome, deps?.env ?? process.env, resolvePlatform(deps));
}

/** Run the `obsidian` CLI against the isolated HOME under the caller deadline. */
export async function execObsidian(
  target: ObsidianExecTarget,
  args: readonly string[],
  deps?: ObsidianExecDependencies,
  execOptions: ExecFileRunOptions = {},
): Promise<ExecFileResult> {
  const transport = resolveTransport(deps);
  const env = execOptions.env ?? obsidianEnv(target, deps);
  const budget = Math.min(execOptions.timeout ?? Infinity, deps?.timeoutMs ?? Infinity);
  const timeoutMs = Number.isFinite(budget) ? budget : undefined;

  const signal =
    execOptions.signal && deps?.signal
      ? AbortSignal.any([execOptions.signal, deps.signal])
      : (execOptions.signal ?? deps?.signal);
  signal?.throwIfAborted();
  const firstArg = args[0];
  if (firstArg?.startsWith("vault=") && args.length >= 2) {
    const vault = firstArg.slice("vault=".length);
    const commandArgv = args.slice(1);
    const useRecoverable =
      (execOptions.recoverable ?? deps?.recoverable ?? isRecoverableByDefault(deps)) &&
      !isNonRecoverableCommandArgv(commandArgv);

    if (useRecoverable) {
      const result = await runRecoverableArgv(
        {
          bin: target.obsidianBin,
          state: deps?.dispatchState ?? createDispatchState(),
          transport,
          vault,
        },
        commandArgv,
        { env, timeoutMs, signal },
      );
      return { stdout: result.stdout, stderr: result.stderr };
    }
  }

  const result = await transport({
    argv: [...args],
    bin: target.obsidianBin,
    env,
    signal,
    timeoutMs,
  });
  return { stdout: result.stdout, stderr: result.stderr };
}

export function cliSocketPath(target: { obsidianHome: string }): string {
  return path.join(target.obsidianHome, CLI_SOCKET_FILE);
}

/**
 * Whether the `obsidian-cli` unix socket exists for this private HOME. Its
 * presence means an instance is up (or starting to listen); its absence means
 * "not running" - probing anyway would make the CLI auto-launch a competing
 * instance on the cold HOME.
 */
export async function cliSocketExists(
  target: { obsidianHome: string },
  deps?: ObsidianExecDependencies,
): Promise<boolean> {
  return resolveSocketExists(deps)(cliSocketPath(target));
}

/**
 * Launch a fresh detached, backgrounded Obsidian bound to the isolated HOME.
 * Re-validates the profile tree first (parent-first) so any future relaunch path
 * that skips the normal preflight still cannot bypass the temp-squat guard.
 */
export async function launchObsidianInstance(
  target: LaunchTarget,
  deps?: ObsidianExecDependencies,
): Promise<void> {
  deps?.signal?.throwIfAborted();
  const secureOptions = deps && "currentUid" in deps ? { currentUid: deps.currentUid } : {};
  await ensureSecureDir(target.profileRoot, secureOptions);
  await ensureSecureDir(target.instancePath, secureOptions);

  const platform = resolvePlatform(deps);
  if (platform === "linux") {
    if (!(await isExecutableFile(target.obsidianApp))) {
      throw new Error(
        `"${target.obsidianApp}" is not an executable file. On Linux set appName, ` +
          `--obsidian-app or OBSIDIAN_APP to the path of the Obsidian executable.`,
      );
    }
    const socketPath = cliSocketPath(target);
    const socketBytes = Buffer.byteLength(socketPath);
    if (socketBytes > MAX_LINUX_SOCKET_PATH_BYTES) {
      throw new Error(
        `The CLI socket path ${socketPath} is ${socketBytes} bytes, but Linux allows at most ` +
          `${MAX_LINUX_SOCKET_PATH_BYTES}. Shorten profileRoot (--profile-root) or the vault ` +
          `name (--vault).`,
      );
    }
    const command = withXvfb(
      {
        file: target.obsidianApp,
        args: [
          "--no-sandbox",
          "--remote-debugging-port=0",
          ...isolatedProfileArgs(target.userDataPath, platform),
        ],
        // An obsidian:// link relaunches the executable without --user-data-dir, so
        // Electron derives the profile from XDG_CONFIG_HOME. Pointing it here lets that
        // relaunch find this instance's single-instance lock and hand the link over.
        env: { ...obsidianEnv(target, deps), XDG_CONFIG_HOME: path.dirname(target.userDataPath) },
      },
      { platform, authDir: target.instancePath },
    );
    deps?.signal?.throwIfAborted();
    await (deps?.spawnDetached ?? defaultSpawnDetached)(command.file, command.args, {
      env: command.env,
      cwd: command.cwd,
      logPath: path.join(target.instancePath, "obsidian.log"),
    });
    return;
  }

  assertGuiLaunchAllowed(platform, deps?.env ?? process.env, target);
  await resolveExec(deps)(
    "/usr/bin/open",
    [
      "-n",
      "-g",
      "-a",
      target.obsidianApp,
      "--env",
      `HOME=${target.obsidianHome}`,
      "--args",
      ...isolatedProfileArgs(target.userDataPath, platform),
    ],
    { env: obsidianEnv(target, deps), signal: deps?.signal, timeout: deps?.timeoutMs },
  );
}

/**
 * Socket-gated readiness probe. Returns false without issuing any CLI command
 * when the socket is absent (the double-launch-race guard), otherwise reports
 * whether the running instance serves the expected vault path.
 */
export async function isInstanceReady(
  target: InstanceReadyTarget,
  deps?: ObsidianExecDependencies,
): Promise<boolean> {
  if (!(await cliSocketExists(target, deps))) return false;
  try {
    const { stdout } = await execObsidian(
      target,
      [`vault=${target.vaultName}`, "vault", "info=path"],
      deps,
      { recoverable: false, timeout: deps?.timeoutMs },
    );
    return path.resolve(stdout.trim()) === path.resolve(target.vaultPath);
  } catch {
    deps?.signal?.throwIfAborted();
    return false;
  }
}

/**
 * Poll until the just-launched instance serves the expected vault path, returning
 * the resolved path. Socket-gated: never issues a CLI command before the instance
 * is listening on its socket, so a probe cannot race a second `open -n` launch.
 */
export async function waitForInstanceReady(
  target: InstanceReadyTarget,
  deps?: ObsidianExecDependencies,
): Promise<string> {
  const expectedPath = path.resolve(target.vaultPath);
  const timeoutMs = deps?.timeoutMs;
  const intervalMs = deps?.intervalMs;
  let lastError = "";

  try {
    return await waitForValue(
      async ({ remainingMs }) => {
        if (!(await cliSocketExists(target, deps))) {
          lastError = "waiting for the obsidian-cli socket to appear";
          return false;
        }
        try {
          const { stdout } = await execObsidian(
            target,
            [`vault=${target.vaultName}`, "vault", "info=path"],
            deps,
            {
              recoverable: false,
              timeout: Number.isFinite(remainingMs) ? remainingMs : undefined,
            },
          );
          const actualPath = path.resolve(stdout.trim());
          if (actualPath === expectedPath) return actualPath;
          lastError = `resolved ${actualPath}, expected ${expectedPath}`;
          return false;
        } catch (error) {
          lastError = commandErrorMessage(error);
          return false;
        }
      },
      {
        intervalMs,
        signal: deps?.signal,
        message: `Obsidian instance readiness for ${target.vaultName}`,
        now: resolveNow(deps),
        sleep: resolveSleep(deps),
        timeoutMs,
      },
    );
  } catch (error) {
    if (error instanceof WaitForTimeoutError) {
      throw new Error(
        `Obsidian instance did not become ready for ${target.vaultName}. Last error: ${lastError}`,
      );
    }
    throw error;
  }
}

/**
 * Reload the plugin so a reused warm instance picks up a rebuilt `main.js`
 * instead of serving the bundle it loaded earlier.
 */
export async function reloadPlugin(
  target: VaultExecTarget,
  pluginId: string,
  deps?: ObsidianExecDependencies,
): Promise<void> {
  await execObsidian(
    target,
    [`vault=${target.vaultName}`, "plugin:reload", `id=${pluginId}`],
    deps,
    { timeout: deps?.timeoutMs },
  );
}

/**
 * Poll until the renderer reports the requested mobile-emulation state with its
 * layout ready. `dev:mobile on|off` replies "Reloading..." before the renderer
 * reloads, so the next command would otherwise hit the old renderer or one that
 * has not registered its CLI handlers yet (answered with a "not found" error and
 * exit 0). A no-op toggle does not reload and resolves on the first probe.
 */
export async function waitForMobileEmulation(
  target: VaultExecTarget,
  enabled: boolean,
  deps?: ObsidianExecDependencies,
): Promise<void> {
  await waitForRenderer(
    target,
    `app.isMobile === ${enabled} && app.workspace.layoutReady`,
    `Mobile emulation did not settle ${enabled ? "on" : "off"}`,
    deps,
  );
}

/**
 * Poll an `eval` condition until it is `true`. Used after commands that reload
 * the renderer after replying, so the caller only continues on a renderer that
 * has finished loading.
 */
async function waitForRenderer(
  target: VaultExecTarget,
  condition: string,
  failure: string,
  deps?: ObsidianExecDependencies,
): Promise<void> {
  const timeoutMs = deps?.timeoutMs;
  // A renderer reload takes a few hundred ms, so poll finer than launch readiness.
  const intervalMs = deps?.intervalMs ?? 100;
  const probeArgs = [`vault=${target.vaultName}`, "eval", `code=${condition}`];
  let lastOutput = "";

  try {
    await waitForValue(
      async ({ remainingMs }) => {
        try {
          const { stdout } = await execObsidian(target, probeArgs, deps, {
            recoverable: false,
            timeout: Number.isFinite(remainingMs) ? remainingMs : undefined,
          });
          // Suffix match: tolerate a CLI that echoes the expression before the result.
          if (stdout.trim().endsWith("=> true")) return true;
          lastOutput = stdout.trim();
          return false;
        } catch (error) {
          lastOutput = commandErrorMessage(error);
          return false;
        }
      },
      {
        intervalMs,
        signal: deps?.signal,
        message: `${failure} in ${target.vaultName}`,
        now: resolveNow(deps),
        sleep: resolveSleep(deps),
        timeoutMs,
      },
    );
  } catch (error) {
    if (error instanceof WaitForTimeoutError) {
      throw new Error(`${failure} in ${target.vaultName}. Last probe: ${lastOutput}`);
    }
    throw error;
  }
}

/**
 * Disable Restricted Mode, then poll the configured readiness probe until its
 * output contains `probe.match`. Turning Restricted Mode off on a fresh profile
 * replies "Reloading..." and reloads the renderer afterwards; the old renderer
 * can already pass the probe, so first wait for a renderer created after the
 * command. An `eval` probe runs `code=<probe.code>`; a
 * `command` probe forwards `probe.args` verbatim. The probe code/args never embed
 * the match sentinel, so an echoed command can't be mistaken for a positive.
 */
export async function trustVaultAndVerifyPlugin(
  target: VaultExecTarget,
  readyProbe: ReadyProbe,
  deps?: ObsidianExecDependencies,
): Promise<boolean> {
  const now = resolveNow(deps);
  const sleep = resolveSleep(deps);
  const timeoutMs = deps?.timeoutMs;
  const intervalMs = deps?.intervalMs;
  const deadline = now() + (timeoutMs ?? Infinity);
  const remainingBudget = () => Math.max(0, deadline - now());

  const restrictSentAt = Date.now();
  const restrict = await execObsidian(
    target,
    [`vault=${target.vaultName}`, "plugins:restrict", "off"],
    deps,
    { timeout: remainingBudget() },
  );
  if (/Reloading/i.test(restrict.stdout)) {
    await waitForRenderer(
      target,
      `performance.timeOrigin > ${restrictSentAt} && app.workspace.layoutReady`,
      "Obsidian did not finish reloading after disabling Restricted Mode",
      { ...deps, timeoutMs: remainingBudget() },
    );
  }

  const probeArgs =
    readyProbe.kind === "eval"
      ? [`vault=${target.vaultName}`, "eval", `code=${readyProbe.code}`]
      : [`vault=${target.vaultName}`, ...readyProbe.args];

  let lastError = "";
  try {
    return await waitForValue(
      async ({ remainingMs }) => {
        try {
          const { stdout } = await execObsidian(target, probeArgs, deps, {
            timeout: Number.isFinite(remainingMs) ? remainingMs : undefined,
          });
          if (stdout.includes(readyProbe.match)) return true;
          lastError = stdout.trim();
          return false;
        } catch (error) {
          lastError = commandErrorMessage(error);
          return false;
        }
      },
      {
        intervalMs,
        signal: deps?.signal,
        message: `plugin availability in ${target.vaultName}`,
        now,
        sleep,
        timeoutMs: remainingBudget(),
      },
    );
  } catch (error) {
    if (error instanceof WaitForTimeoutError) {
      throw new Error(
        `Plugin did not become available in ${target.vaultName}. Last error: ${lastError}`,
      );
    }
    throw error;
  }
}
