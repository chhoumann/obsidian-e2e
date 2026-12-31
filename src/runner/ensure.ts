import { deadlineSignal } from "../core/deadline";
import { createDispatchState } from "../core/dispatch";
import { InstanceLostError, ObsidianCommandTimeoutError } from "../core/errors";
import type { ObsidianExecDependencies } from "./launch";
import {
  applyRunnerAppConfig as realApplyRunnerAppConfig,
  InstanceTimeoutError,
  isInstanceWarm as realIsInstanceWarm,
  launchObsidianInstance as realLaunchObsidianInstance,
  reloadPlugin as realReloadPlugin,
  trustVaultAndVerifyPlugin as realTrustVaultAndVerifyPlugin,
  waitForInstanceReady as realWaitForInstanceReady,
} from "./launch";
import {
  prepareObsidianProfile as realPrepareObsidianProfile,
  readInstanceMarker as realReadInstanceMarker,
  stampInstanceMarkerAppVersion as realStampInstanceMarkerAppVersion,
} from "./instance";
import { provisionVault as realProvisionVault } from "./provision";
import type {
  InstanceMarker,
  InstanceOptions,
  ProvisionResult,
  ResolvedRunnerConfig,
} from "./types";
import { assertObsidianMeetsMinAppVersion as realAssertObsidianMeetsMinAppVersion } from "./version-guard";

/** Slower than any healthy start, which takes about 3 s, so only a stuck one speaks up. */
const PROGRESS_INTERVAL_MS = 5_000;

/**
 * Every function {@link ensureObsidianInstance} orchestrates is injectable so the
 * branch selection (reuse-and-reload vs launch-fresh), the version-mismatch throw,
 * and the marker-read-before-prepare ordering are table-testable with fakes. In
 * production only the version-guard injection fields are ever set (for
 * hermetic tests of the underlying modules); the orchestration functions default
 * to the real module exports and the `exec` bundle threads the child-process
 * boundary into every launcher call.
 */
export interface EnsureDependencies {
  provisionVault?: typeof realProvisionVault;
  prepareObsidianProfile?: typeof realPrepareObsidianProfile;
  readInstanceMarker?: typeof realReadInstanceMarker;
  assertObsidianMeetsMinAppVersion?: typeof realAssertObsidianMeetsMinAppVersion;
  isInstanceReady?: typeof realIsInstanceWarm;
  launchObsidianInstance?: typeof realLaunchObsidianInstance;
  waitForInstanceReady?: typeof realWaitForInstanceReady;
  reloadPlugin?: typeof realReloadPlugin;
  trustVaultAndVerifyPlugin?: typeof realTrustVaultAndVerifyPlugin;
  applyRunnerAppConfig?: typeof realApplyRunnerAppConfig;
  stampInstanceMarkerAppVersion?: typeof realStampInstanceMarkerAppVersion;
  /** Human progress output; defaults to a no-op so the orchestration stays quiet under test. */
  log?: (message: string) => void;
  /** Says what a bring-up is still waiting for, and why; defaults to a no-op. */
  progress?: (message: string) => void;
  /** Child-process / socket / timing boundary threaded into every launcher call. */
  exec?: ObsidianExecDependencies;
  /** Injectable version-guard inputs so tests never scan the real host config dir. */
  obsidianConfigDir?: string;
  bundledAsarCandidates?: string[];
  /** Injectable secure-dir owner uid for the profile prep. */
  currentUid?: number | null;
}

export interface EnsureResult {
  provision: ProvisionResult;
  /** Whether Obsidian was actually brought up (false under `--no-launch`). */
  launched: boolean;
  /** True when a warm instance was reused-and-reloaded rather than launched fresh. */
  reused: boolean;
  /** The app-code version the instance runs (guard-resolved, or the prepare-time prediction). */
  appVersion: string | null;
  /** The plugin's `minAppVersion` when the version guard ran, else null. */
  minAppVersion: string | null;
}

/**
 * Bring a worktree-isolated Obsidian instance up to a verified state: provision
 * the vault, prepare the private profile, guard the app version, then either
 * reuse-and-reload a warm instance or launch a fresh one, and finally verify that
 * the plugin is live and the app uses the runner's settings. Mutates
 * `options.userDataPath` once (from the profile prep) so no later caller can
 * forget it. Reads the previous marker BEFORE prepare rewrites it, so the reuse
 * guard can compare the running instance's launch-time app version against the
 * version we just resolved.
 * An `exec.timeoutMs` that runs out rejects with {@link InstanceTimeoutError}, and
 * a launched Obsidian or private display that ends during the bring-up with
 * {@link InstanceLostError}.
 */
export async function ensureObsidianInstance(
  options: InstanceOptions,
  config: ResolvedRunnerConfig,
  deps: EnsureDependencies = {},
): Promise<EnsureResult> {
  const now = deps.exec?.now ?? Date.now;
  const startedAt = now();
  const timeoutMs = deps.exec?.timeoutMs;
  const deadline = startedAt + (timeoutMs ?? Infinity);
  let waitingFor = "the vault and profile";
  let lastResult = "";
  const reason = () => `Last result: ${lastResult || "no answer"}`;
  const exec: ObsidianExecDependencies = {
    ...deps.exec,
    signal: deadlineSignal(timeoutMs, deps.exec?.signal),
    get timeoutMs() {
      return Number.isFinite(deadline) ? Math.max(0, deadline - now()) : undefined;
    },
    dispatchState: deps.exec?.dispatchState ?? createDispatchState(),
    onPending: (result) => {
      // The deadline kills the probe in flight. Keep the result that explains the wait.
      if (now() < deadline && !exec.signal?.aborted) lastResult = result;
    },
  };
  const progress = setInterval(() => {
    const seconds = Math.round((now() - startedAt) / 1000);
    deps.progress?.(`Waiting for ${waitingFor} (${seconds} s). ${reason()}`);
  }, PROGRESS_INTERVAL_MS);

  try {
    return await bringUp(options, config, deps, exec, (next) => {
      waitingFor = next;
      lastResult = "";
    });
  } catch (error) {
    if (exec.signal?.reason instanceof InstanceLostError) throw exec.signal.reason;
    // Timers can fire a moment before the clock reaches the deadline, so the
    // clock alone does not tell whether the limit ended a step.
    const expired =
      error instanceof InstanceTimeoutError ||
      error instanceof ObsidianCommandTimeoutError ||
      exec.signal?.aborted ||
      now() >= deadline;
    if (!expired || deps.exec?.signal?.aborted) throw error;
    throw new InstanceTimeoutError(`Timed out waiting for ${waitingFor}. ${reason()}`, {
      cause: error,
    });
  } finally {
    clearInterval(progress);
  }
}

async function bringUp(
  options: InstanceOptions,
  config: ResolvedRunnerConfig,
  deps: EnsureDependencies,
  exec: ObsidianExecDependencies,
  waitFor: (what: string) => void,
): Promise<EnsureResult> {
  const provisionVault = deps.provisionVault ?? realProvisionVault;
  const prepareObsidianProfile = deps.prepareObsidianProfile ?? realPrepareObsidianProfile;
  const readInstanceMarker = deps.readInstanceMarker ?? realReadInstanceMarker;
  const assertObsidianMeetsMinAppVersion =
    deps.assertObsidianMeetsMinAppVersion ?? realAssertObsidianMeetsMinAppVersion;
  const isInstanceReady = deps.isInstanceReady ?? realIsInstanceWarm;
  const launchObsidianInstance = deps.launchObsidianInstance ?? realLaunchObsidianInstance;
  const waitForInstanceReady = deps.waitForInstanceReady ?? realWaitForInstanceReady;
  const reloadPlugin = deps.reloadPlugin ?? realReloadPlugin;
  const trustVaultAndVerifyPlugin = deps.trustVaultAndVerifyPlugin ?? realTrustVaultAndVerifyPlugin;
  const applyRunnerAppConfig = deps.applyRunnerAppConfig ?? realApplyRunnerAppConfig;
  const stampInstanceMarkerAppVersion =
    deps.stampInstanceMarkerAppVersion ?? realStampInstanceMarkerAppVersion;
  const log = deps.log ?? (() => {});

  const { vaultName } = options;
  exec.signal?.throwIfAborted();
  // Before anything is written: a running instance uses the profile, and if it
  // serves another vault this throws.
  waitFor(`the running Obsidian to answer for ${vaultName}`);
  const warm = await isInstanceReady(options, exec);
  waitFor("the vault and profile");

  // Read the marker BEFORE prepare rewrites it: prepare preserves the recorded
  // launch-time appVersion, but reading it up front keeps the reuse guard's
  // comparison independent of the prepare step's write.
  const previousMarker: InstanceMarker | null = await readInstanceMarker(options.instancePath);

  const provision = await provisionVault(options, config);

  const profile = await prepareObsidianProfile({
    ...options,
    obsidianConfigDir: deps.obsidianConfigDir,
    bundledAsarCandidates: deps.bundledAsarCandidates,
    ...("currentUid" in deps ? { currentUid: deps.currentUid } : {}),
  });
  // Set once here so no downstream caller (spawn, print-env) can read a stale path.
  options.userDataPath = profile.userDataPath;

  if (!options.launch) {
    return {
      provision,
      launched: false,
      reused: false,
      appVersion: profile.appVersion,
      minAppVersion: null,
    };
  }

  // The stamp after a fresh launch must record the SAME version the guard
  // resolved, so the reuse guard on the next run compares like against like. When
  // the guard is skipped there is no resolved version, so fall back to the
  // prepare-time prediction purely for the stamp.
  let resolvedAppVersion = profile.appVersion;
  let minAppVersion: string | null = null;
  if (!options.skipVersionGuard) {
    const guard = await assertObsidianMeetsMinAppVersion({
      worktreePath: options.worktreePath,
      obsidianApp: options.obsidianApp,
      obsidianConfigDir: deps.obsidianConfigDir,
      bundledAsarCandidates: deps.bundledAsarCandidates,
    });
    resolvedAppVersion = guard.appVersion;
    minAppVersion = guard.minAppVersion;
    log(
      `Obsidian app version ${guard.appVersion}` +
        `${guard.installerVersion ? ` (installer shell ${guard.installerVersion})` : ""}` +
        ` satisfies the plugin's minAppVersion ${guard.minAppVersion}.`,
    );
  }

  const readyTarget = {
    obsidianBin: options.obsidianBin,
    obsidianHome: options.obsidianHome,
    vaultName: options.vaultName,
    vaultPath: options.vaultPath,
  };

  const plugin = `plugin "${config.pluginId}" to load in ${vaultName}`;
  let reused = false;
  if (warm) {
    if (!options.skipVersionGuard) {
      assertWarmInstanceAppVersion(
        options.vaultName,
        previousMarker?.appVersion ?? null,
        resolvedAppVersion,
        log,
      );
    }
    // Reload BEFORE verify so a rebuilt main.js of the same app version takes
    // effect instead of the bundle the warm instance loaded earlier.
    waitFor(plugin);
    await reloadPlugin(readyTarget, config.pluginId, exec);
    reused = true;
  } else {
    const launchTarget = {
      headlessOnly: options.headlessOnly,
      allowGui: options.allowGui,
      obsidianApp: options.obsidianApp,
      obsidianHome: options.obsidianHome,
      userDataPath: options.userDataPath,
      profileRoot: options.profileRoot,
      instancePath: options.instancePath,
    };
    waitFor(`Obsidian to open ${vaultName}`);
    exec.signal?.throwIfAborted();
    if (exec.timeoutMs === 0) throw new Error("Instance deadline expired before launch");
    const lost = await launchObsidianInstance(launchTarget, exec);
    if (lost) exec.signal = exec.signal ? AbortSignal.any([exec.signal, lost]) : lost;
    await waitForInstanceReady(readyTarget, exec);
    await stampInstanceMarkerAppVersion(options.instancePath, resolvedAppVersion);
  }

  waitFor(plugin);
  await trustVaultAndVerifyPlugin(readyTarget, config.readyProbe, exec);
  waitFor(`Obsidian to save its settings in ${vaultName}`);
  await applyRunnerAppConfig(readyTarget, exec);

  return {
    provision,
    launched: true,
    reused,
    appVersion: resolvedAppVersion,
    minAppVersion,
  };
}

/**
 * A warm instance is only safe to reuse when it runs the app version we just
 * resolved; a mid-session Obsidian update means the running renderer no longer
 * matches, so fail closed and make the operator restart it.
 */
function assertWarmInstanceAppVersion(
  vaultName: string,
  recorded: string | null,
  resolved: string | null,
  log: (message: string) => void,
): void {
  if (recorded && recorded !== resolved) {
    throw new Error(
      `Refusing to reuse the warm Obsidian instance for ${vaultName}: it was launched ` +
        `against app version ${recorded}, but the resolved app version is now ${resolved}. ` +
        `Obsidian updated mid-session. Stop the stale instance and let the next run relaunch it: ` +
        `npm run stop:e2e-obsidian`,
    );
  }
  if (!recorded) {
    log(
      `Reusing a warm Obsidian instance with no recorded app version; a mid-session Obsidian ` +
        `update cannot be detected for this instance until it is relaunched.`,
    );
  }
}

/**
 * The version guard for attaching to a warm instance without the full bring-up:
 * the same minAppVersion check and mid-session-update comparison as
 * {@link ensureObsidianInstance}, but read-only (no provisioning, profile writes,
 * or success logging), so non-mutating inspection keeps the mismatch protection.
 */
export async function guardWarmInstance(
  options: InstanceOptions,
  deps: Pick<
    EnsureDependencies,
    | "readInstanceMarker"
    | "assertObsidianMeetsMinAppVersion"
    | "log"
    | "obsidianConfigDir"
    | "bundledAsarCandidates"
  > = {},
): Promise<void> {
  if (options.skipVersionGuard) return;
  const readInstanceMarker = deps.readInstanceMarker ?? realReadInstanceMarker;
  const assertObsidianMeetsMinAppVersion =
    deps.assertObsidianMeetsMinAppVersion ?? realAssertObsidianMeetsMinAppVersion;
  const marker = await readInstanceMarker(options.instancePath);
  const guard = await assertObsidianMeetsMinAppVersion({
    worktreePath: options.worktreePath,
    obsidianApp: options.obsidianApp,
    obsidianConfigDir: deps.obsidianConfigDir,
    bundledAsarCandidates: deps.bundledAsarCandidates,
  });
  assertWarmInstanceAppVersion(
    options.vaultName,
    marker?.appVersion ?? null,
    guard.appVersion,
    deps.log ?? (() => {}),
  );
}
