import { createObsidianClient } from "../core/client";
import { getClientInternals } from "../core/internals";
import type { FailureArtifactTask } from "../artifacts/failure-artifacts";
import { captureFailureArtifacts } from "../artifacts/failure-artifacts";
import type { ObsidianClient, PluginHandle, VaultApi } from "../core/types";
import { createSandboxApi } from "../vault/sandbox";
import { createVaultApi } from "../vault/vault";
import { TeardownStack } from "./teardown-stack";
import { acquireVaultRunLock, clearVaultRunLockMarker, type VaultRunLock } from "./vault-lock";
import type { CreateObsidianTestOptions, PluginSessionOptions, TestContext } from "./types";

export const DEFAULT_SANDBOX_ROOT = "__obsidian_e2e__";

interface CreateInternalTestContextOptions extends CreateObsidianTestOptions {
  beforeSandbox?: (obsidian: ObsidianClient) => Promise<void> | void;
  createVault?: (obsidian: ObsidianClient) => Promise<VaultApi> | VaultApi;
  keepPluginsEnabled?: boolean;
  testName?: string;
  vaultLock?: VaultRunLock | null;
}

interface TrackedPluginSession {
  disableOnCleanup: boolean;
  filter?: PluginSessionOptions["filter"];
  plugin: PluginHandle;
}

export async function createTestContext(
  options: CreateObsidianTestOptions & { testName?: string },
): Promise<TestContext> {
  return createInternalTestContext(options);
}

export async function withVaultSandbox<TResult>(
  options: CreateObsidianTestOptions & { testName?: string },
  run: (context: TestContext) => Promise<TResult> | TResult,
): Promise<TResult> {
  const context = await createInternalTestContext(options);
  let runFailure: { error: unknown } | undefined;
  let result: TResult | undefined;

  try {
    result = await run(context);
  } catch (error) {
    runFailure = { error };
  }

  let cleanupFailure: { error: unknown } | undefined;

  try {
    await context.cleanup();
  } catch (error) {
    cleanupFailure = { error };
  }

  if (runFailure && cleanupFailure) {
    throw new AggregateError(
      [runFailure.error, cleanupFailure.error],
      "Sandbox execution and cleanup both failed.",
    );
  }

  if (runFailure) {
    throw runFailure.error;
  }

  if (cleanupFailure) {
    throw cleanupFailure.error;
  }

  return result as TResult;
}

export async function createInternalTestContext(
  options: CreateInternalTestContextOptions,
): Promise<TestContext> {
  const obsidian = createObsidianClient(options);
  const trackedPlugins = new Map<string, TrackedPluginSession>();
  const teardown = new TeardownStack();
  const vaultLock = options.vaultLock ?? (await maybeAcquireVaultLock(options, obsidian));
  const ownsVaultLock = options.vaultLock === undefined && vaultLock !== null;
  const vaultFactory =
    options.createVault ?? ((client: ObsidianClient) => createVaultApi({ obsidian: client }));
  let disposed = false;

  // Register teardown in acquisition order so LIFO draining runs:
  // 1. tracked plugin disables (added when plugins are acquired)
  // 2. sandbox deletion (added after sandbox creation)
  // 3. file snapshot restores (after plugins disable so onunload cannot clobber data.json)
  // 4. clear in-app ownership marker (while vault lock is still held)
  // 5. release vault lock (last)
  // See https://github.com/chhoumann/obsidian-e2e/issues/19.
  if (ownsVaultLock) {
    teardown.add(() => vaultLock.release(), { label: "release vault lock" });
  }

  try {
    await obsidian.verify();

    if (vaultLock) {
      await vaultLock.publishMarker(obsidian);
      // A failed marker clear is recorded (failing the suite) rather than
      // swallowed: if the eval path dies here, Obsidian retains stale
      // ownership metadata and the run must not look clean.
      teardown.add(() => clearVaultRunLockMarker(obsidian), {
        label: "clear vault run lock marker",
      });
    }

    teardown.add(() => getClientInternals(obsidian).restoreAll(), {
      label: "restore snapshotted files",
    });

    await obsidian.dev.resetDiagnostics().catch(() => {});

    await options.beforeSandbox?.(obsidian);

    const vault = await vaultFactory(obsidian);
    const sandbox = await createSandboxApi({
      obsidian,
      sandboxRoot: options.sandboxRoot ?? DEFAULT_SANDBOX_ROOT,
      testName: options.testName ?? "test",
    });
    teardown.add(() => sandbox.cleanup(), { label: "delete sandbox" });

    const captureArtifacts = async (task: FailureArtifactTask) =>
      captureFailureArtifacts(task, obsidian, {
        ...options,
        plugin: trackedPlugins.size === 1 ? [...trackedPlugins.values()][0]!.plugin : undefined,
      });

    const cleanup: TestContext["cleanup"] = async (cleanupOptions = {}) => {
      if (disposed) {
        return;
      }

      disposed = true;
      let captureFailure: { error: unknown } | undefined;

      if (cleanupOptions.failedTask && options.captureOnFailure) {
        try {
          await captureArtifacts(cleanupOptions.failedTask);
        } catch (error) {
          captureFailure = { error };
        }
      }

      await teardown.run({
        aggregateMessage: "One or more test cleanup steps failed.",
        priorError: captureFailure,
      });
    };

    return {
      obsidian,
      sandbox,
      vault,
      captureFailureArtifacts: captureArtifacts,
      cleanup,
      async plugin(id: string, sessionOptions: PluginSessionOptions = {}) {
        const existing = trackedPlugins.get(id);

        if (existing) {
          if (sessionOptions.seedData !== undefined) {
            await existing.plugin.data().write(sessionOptions.seedData);
            await existing.plugin.reload();
          }

          return existing.plugin;
        }

        const plugin = obsidian.plugin(id);
        const wasEnabled = await plugin.isEnabled();

        // Seed plugin data BEFORE loading the plugin (or reload cleanly when
        // already enabled) so the running plugin instance actually reads the
        // seeded settings when the test starts.
        if (sessionOptions.seedData !== undefined) {
          await plugin.data().write(sessionOptions.seedData);
        }

        if (!wasEnabled) {
          await plugin.enable({ filter: sessionOptions.filter });
        } else if (sessionOptions.seedData !== undefined) {
          await plugin.reload();
        }

        const disableOnCleanup = !wasEnabled && !options.keepPluginsEnabled;
        trackedPlugins.set(id, {
          disableOnCleanup,
          filter: sessionOptions.filter,
          plugin,
        });

        if (disableOnCleanup) {
          teardown.add(() => plugin.disable({ filter: sessionOptions.filter }), {
            label: `disable plugin "${id}"`,
          });
        }

        return plugin;
      },
      async resetDiagnostics() {
        await obsidian.dev.resetDiagnostics().catch(() => {});
      },
    };
  } catch (error) {
    disposed = true;
    await teardown.run({
      aggregateMessage: "Test context setup and cleanup both failed.",
      priorError: { error },
    });

    throw error;
  }
}

async function maybeAcquireVaultLock(
  options: CreateObsidianTestOptions,
  obsidian: ObsidianClient,
): Promise<VaultRunLock | null> {
  if (!options.sharedVaultLock) {
    return null;
  }

  const lockOptions = options.sharedVaultLock === true ? {} : options.sharedVaultLock;

  return acquireVaultRunLock({
    ...lockOptions,
    vaultName: options.vault,
    vaultPath: await obsidian.vaultPath(),
  });
}
