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
import { InstanceLostError, WaitForTimeoutError, commandErrorMessage } from "../core/errors";
import {
  assertGuiLaunchAllowed,
  type GuiLaunchOptions,
  isolatedProfileArgs,
  withXvfb,
} from "../core/launch-command";
import { executeCommand } from "../core/transport";
import type { CommandTransport } from "../core/types";
import { waitForValue } from "../core/wait";
import { describeExit, startXvfb } from "../core/xvfb";
import { privateHomeEnv } from "../env/resolve-env";
import { shellQuote } from "./fs-utils";
import { withLinkHandler, writeLinkHandler } from "./link-handler";
import { ENFORCED_APP_CONFIG } from "./provision";
import { ensureSecureDir } from "./security";
import type { ReadyProbe } from "./types";

const CLI_SOCKET_FILE = ".obsidian-cli.sock";
// sockaddr_un.sun_path holds 108 bytes, including the terminating NUL.
const MAX_LINUX_SOCKET_PATH_BYTES = 107;
// Ends the display with the app. The trap keeps the shell waiting for the app's
// exit when both get the same signal.
const END_DISPLAY_WITH_APP =
  'trap : HUP INT TERM; xvfb=$1; shift; "$@"; status=$?; ' +
  'echo "Obsidian exited with code $status" >&2; kill "$xvfb"; exit "$status"';

/** The caller's limit ran out before the instance was ready. */
export class InstanceTimeoutError extends Error {
  override name = "InstanceTimeoutError";
}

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
  options: {
    env: NodeJS.ProcessEnv;
    logPath: string;
    onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  },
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
  /** Called with the latest result each time a readiness poll is not done yet. */
  onPending?: (lastResult: string) => void;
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

const defaultSpawnDetached: SpawnDetachedFn = async (file, args, { env, logPath, onExit }) => {
  const log = await fs.open(logPath, "a", 0o600);
  try {
    const child = spawn(file, [...args], {
      detached: true,
      env,
      stdio: ["ignore", log.fd, log.fd],
    });
    if (onExit) child.once("exit", onExit);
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
 * On Linux the returned signal aborts with an {@link InstanceLostError} when the
 * private display ends, or without one, when Obsidian fails.
 */
export async function launchObsidianInstance(
  target: LaunchTarget,
  deps?: ObsidianExecDependencies,
): Promise<AbortSignal | undefined> {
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
    const env = obsidianEnv(target, deps);
    await writeLinkHandler(target.instancePath, target, env);
    const command = withXvfb(
      {
        file: target.obsidianApp,
        args: [
          "--no-sandbox",
          "--remote-debugging-port=0",
          ...isolatedProfileArgs(target.userDataPath, platform),
        ],
        // XDG_CONFIG_HOME keeps the app out of the host's config directory.
        env: withLinkHandler(
          { ...env, XDG_CONFIG_HOME: path.dirname(target.userDataPath) },
          target.instancePath,
        ),
      },
      { platform, dir: target.instancePath },
    );
    deps?.signal?.throwIfAborted();
    const spawnDetached = deps?.spawnDetached ?? defaultSpawnDetached;
    const logPath = path.join(target.instancePath, "obsidian.log");
    if (!command.xvfb) {
      const lost = new AbortController();
      await spawnDetached(command.file, command.args, {
        env: command.env,
        logPath,
        onExit: (code, killedBy) => {
          // An Obsidian that finds another one on its profile hands over to it and exits with 0.
          if (code === 0) return;
          // It exits by itself when it cannot use the display. A signal has another cause.
          const hint = killedBy
            ? ""
            : "Check that DISPLAY names a running X server that accepts this user, " +
              "or unset it to use a private Xvfb display. ";
          lost.abort(
            new InstanceLostError(
              `Obsidian ${describeExit(code, killedBy)} while starting on the display ` +
                `${command.env.DISPLAY}. ${hint}Logs: ${target.instancePath}`,
            ),
          );
        },
      });
      return lost.signal;
    }
    const display = await startXvfb(command.xvfb, command.env, deps?.signal);
    try {
      deps?.signal?.throwIfAborted();
      await spawnDetached(
        "/bin/sh",
        ["-c", END_DISPLAY_WITH_APP, "sh", String(display.pid), command.file, ...command.args],
        { env: { ...command.env, ...display.env }, logPath },
      );
    } catch (error) {
      display.stop();
      throw error;
    }
    return display.lost;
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
  return undefined;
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
  return (await servedVaultPath(target, deps)) === path.resolve(target.vaultPath);
}

/**
 * {@link isInstanceReady} for the bring-up, which must not go on when it throws.
 * The vault root is not part of the instance's identity, so the running instance
 * can serve the same vault name under another root. A second Obsidian on its
 * profile would only hand over to it and exit.
 */
export async function isInstanceWarm(
  target: InstanceReadyTarget,
  deps?: ObsidianExecDependencies,
): Promise<boolean> {
  const served = await servedVaultPath(target, deps);
  if (served === undefined) return false;
  if (served === path.resolve(target.vaultPath)) return true;
  throw new Error(
    `The running Obsidian instance for ${target.vaultName} serves ${served}, not ` +
      `${target.vaultPath}. To use it, pass --root ${shellQuote(path.dirname(served))}. ` +
      `To replace it, run \`obsidian-e2e stop\` first.`,
  );
}

/** Where the running instance has the vault, if one runs and has it open. */
async function servedVaultPath(
  target: VaultExecTarget,
  deps?: ObsidianExecDependencies,
): Promise<string | undefined> {
  if (!(await cliSocketExists(target, deps))) return undefined;
  try {
    const { stdout } = await execObsidian(
      target,
      [`vault=${target.vaultName}`, "vault", "info=path"],
      deps,
      { recoverable: false, timeout: deps?.timeoutMs },
    );
    // Until the vault is open, the answer is a message such as "Vault not found."
    const answer = stdout.trim();
    return path.isAbsolute(answer) ? path.resolve(answer) : undefined;
  } catch {
    deps?.signal?.throwIfAborted();
    return undefined;
  }
}

/**
 * Whether Obsidian still answers. The CLI alone does not tell: it prints what it
 * gets until the connection ends and exits with 0, even if that was nothing. For a
 * vault that cannot exist, the main process answers without asking a renderer.
 */
export async function isObsidianAnswering(
  target: ObsidianExecTarget,
  deps?: ObsidianExecDependencies,
): Promise<boolean> {
  if (!(await cliSocketExists(target, deps))) return false;
  try {
    return (await execObsidian(target, ["vault=/"], deps)).stdout !== "";
  } catch {
    return false;
  }
}

/**
 * Poll until `probe` returns something ready. A string says why it is not, and
 * the last one ends up in the error when the deadline passes.
 */
async function pollInstance<T extends object>(
  probe: (timeout: number | undefined) => Promise<T | string>,
  failure: string,
  deps: ObsidianExecDependencies | undefined,
  { intervalMs = deps?.intervalMs, timeoutMs = deps?.timeoutMs } = {},
): Promise<T> {
  let lastResult = "";
  try {
    return await waitForValue(
      async ({ remainingMs }) => {
        const result = await probe(Number.isFinite(remainingMs) ? remainingMs : undefined).catch(
          commandErrorMessage,
        );
        if (typeof result !== "string") return result;
        lastResult = result;
        deps?.onPending?.(lastResult);
        return false;
      },
      {
        intervalMs,
        signal: deps?.signal,
        now: resolveNow(deps),
        sleep: resolveSleep(deps),
        timeoutMs,
      },
    );
  } catch (error) {
    if (error instanceof WaitForTimeoutError) {
      throw new InstanceTimeoutError(`${failure}. Last result: ${lastResult}`, { cause: error });
    }
    throw error;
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
  const { actualPath } = await pollInstance(
    async (timeout) => {
      if (!(await cliSocketExists(target, deps))) {
        return "waiting for the obsidian-cli socket to appear";
      }
      const { stdout } = await execObsidian(
        target,
        [`vault=${target.vaultName}`, "vault", "info=path"],
        deps,
        { recoverable: false, timeout },
      );
      const actualPath = path.resolve(stdout.trim());
      return actualPath === expectedPath
        ? { actualPath }
        : `resolved ${actualPath}, expected ${expectedPath}`;
    },
    `Obsidian instance did not become ready for ${target.vaultName}`,
    deps,
  );
  return actualPath;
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
  const probeArgs = [`vault=${target.vaultName}`, "eval", `code=${condition}`];
  await pollInstance(
    async (timeout) => {
      const { stdout } = await execObsidian(target, probeArgs, deps, {
        recoverable: false,
        timeout,
      });
      // Suffix match: tolerate a CLI that echoes the expression before the result.
      return stdout.trim().endsWith("=> true") ? {} : stdout.trim();
    },
    `${failure} in ${target.vaultName}`,
    deps,
    // A renderer reload takes a few hundred ms, so poll finer than launch readiness.
    { intervalMs: deps?.intervalMs ?? 100 },
  );
}

/** Run `code` in the app once and throw what it answered unless that is `true`. */
async function evalExpectingTrue(
  target: VaultExecTarget,
  code: string,
  failure: string,
  deps: ObsidianExecDependencies | undefined,
  timeout: number | undefined,
): Promise<void> {
  const { stdout } = await execObsidian(
    target,
    [`vault=${target.vaultName}`, "eval", `code=${code}`],
    deps,
    { timeout },
  );
  if (!stdout.trim().endsWith("=> true")) {
    throw new Error(`${failure}. Last result: ${stdout.trim()}`);
  }
}

// Obsidian rewrites its config files 0.5 to 1 s after every boot, and empties each
// file before it writes. A renderer reload in between leaves an empty app.json, which
// the next boot takes for "no settings". On a busy CPU, Restricted Mode is turned off
// right around then. The vault adapter runs file operations in order, so a new
// saveConfig() also waits for a save that is already running.
const SAVE_CONFIG_BEFORE_RELOAD_CODE =
  "(async()=>{if(app.plugins.isEnabled())return true;" +
  "app.vault.requestSaveConfig.cancel();await app.vault.saveConfig();" +
  "await app.internalPlugins.requestSaveConfig.run();return true})()";

// setConfig() only requests a save when the running app has another value, and
// writes swallow their errors, so read back what reached the disk.
const APPLY_APP_CONFIG_CODE =
  `(async()=>{const required=Object.entries(${JSON.stringify(ENFORCED_APP_CONFIG)});` +
  "for(const [key,value] of required)app.vault.setConfig(key,value);" +
  "await app.vault.requestSaveConfig.run();" +
  'const saved=await app.vault.readConfigJson("app");' +
  "const wrong=required.filter(([key,value])=>saved?.[key]!==value);" +
  'return wrong.length===0||"still wrong: "+wrong.map(([key])=>key).join(", ")})()';

/**
 * Make the running app use the settings the runner needs and save them, or throw.
 * The app.json written before launch is no proof: Obsidian may have replaced it.
 */
export async function applyRunnerAppConfig(
  target: InstanceReadyTarget,
  deps?: ObsidianExecDependencies,
): Promise<void> {
  await evalExpectingTrue(
    target,
    APPLY_APP_CONFIG_CODE,
    "Obsidian did not save the settings the runner needs to " +
      path.join(target.vaultPath, ".obsidian", "app.json"),
    deps,
    deps?.timeoutMs,
  );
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
  const deadline = now() + (deps?.timeoutMs ?? Infinity);
  const remainingBudget = () => Math.max(0, deadline - now());

  await evalExpectingTrue(
    target,
    SAVE_CONFIG_BEFORE_RELOAD_CODE,
    `Obsidian did not save its settings before reloading ${target.vaultName}`,
    deps,
    remainingBudget(),
  );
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

  await pollInstance(
    async (timeout) => {
      const { stdout } = await execObsidian(target, probeArgs, deps, { timeout });
      return stdout.includes(readyProbe.match) ? {} : stdout.trim();
    },
    `Plugin did not become available in ${target.vaultName}`,
    deps,
    { timeoutMs: remainingBudget() },
  );
  return true;
}
