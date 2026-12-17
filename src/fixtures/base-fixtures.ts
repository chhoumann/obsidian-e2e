import type { TestContext } from "vitest";

import { createObsidianClient } from "../core/client";
import type { ObsidianClient, VaultApi } from "../core/types";
import { createVaultApi } from "../vault/vault";
import { captureOnTestFailure } from "./failure-artifacts";
import { TeardownStack } from "./teardown-stack";
import { createInternalTestContext, DEFAULT_SANDBOX_ROOT } from "./test-context";
import type { CreateObsidianTestOptions, TestContext as ObsidianTestContext } from "./types";
import { acquireVaultRunLock, clearVaultRunLockMarker, type VaultRunLock } from "./vault-lock";

export { DEFAULT_SANDBOX_ROOT };

export interface BaseFixtureState {
  _testContext: ObsidianTestContext;
  _vaultLock: VaultRunLock | null;
}

type Use<T> = (value: T) => Promise<void>;

interface BaseFixtures {
  _vaultLock: [
    (context: object, use: Use<VaultRunLock | null>) => Promise<void>,
    { scope: "worker" },
  ];
  _testContext: (
    context: Pick<
      BaseFixtureState & TestContext,
      "_vaultLock" | "onTestFailed" | "onTestFinished" | "task"
    >,
    use: Use<ObsidianTestContext>,
  ) => Promise<void>;
  obsidian: (
    context: Pick<BaseFixtureState, "_testContext">,
    use: Use<ObsidianClient>,
  ) => Promise<void>;
  sandbox: (
    context: Pick<BaseFixtureState, "_testContext">,
    use: Use<ObsidianTestContext["sandbox"]>,
  ) => Promise<void>;
  vault: (context: Pick<BaseFixtureState, "_testContext">, use: Use<VaultApi>) => Promise<void>;
}

interface BaseFixtureOptions {
  createVault?: (obsidian: ObsidianClient) => Promise<VaultApi> | VaultApi;
}

export function createBaseFixtures(
  options: CreateObsidianTestOptions,
  fixtureOptions: BaseFixtureOptions = {},
): BaseFixtures {
  const createVault =
    fixtureOptions.createVault ?? ((obsidian: ObsidianClient) => createVaultApi({ obsidian }));

  return {
    _vaultLock: [
      // eslint-disable-next-line no-empty-pattern
      async ({}, use) => {
        if (!options.sharedVaultLock) {
          await use(null);
          return;
        }

        const teardown = new TeardownStack();
        const lockClient = createObsidianClient(options);
        await lockClient.verify();

        const lockOptions = options.sharedVaultLock === true ? {} : options.sharedVaultLock;
        const vaultLock = await acquireVaultRunLock({
          ...lockOptions,
          vaultName: options.vault,
          vaultPath: await lockClient.vaultPath(),
        });
        teardown.add(() => vaultLock.release(), { label: "release shared vault lock" });

        let useFailure: { error: unknown } | undefined;

        try {
          await vaultLock.publishMarker(lockClient);
          // Warn, finish releasing the lock, then fail the suite: a dead eval
          // path here means Obsidian retains stale ownership metadata, which
          // must not look like a clean run
          // (https://github.com/chhoumann/obsidian-e2e/issues/19).
          teardown.add(() => clearVaultRunLockMarker(lockClient), {
            label: "clear shared vault lock marker",
            onError: (error) => {
              console.warn("Failed to clear the vault run lock marker during teardown", error);
            },
          });

          await use(vaultLock);
        } catch (error) {
          useFailure = { error };
        }

        await teardown.run({
          aggregateMessage: "Shared vault lock worker fixture teardown failed.",
          priorError: useFailure,
        });
      },
      { scope: "worker" },
    ],
    _testContext: async ({ _vaultLock, onTestFailed, onTestFinished, task }, use) => {
      const context = await createInternalTestContext({
        ...options,
        createVault,
        testName: task.name,
        vaultLock: _vaultLock,
      });
      const teardown = new TeardownStack();
      let captured = false;

      const captureOnce = async () => {
        if (captured || !options.captureOnFailure) {
          return;
        }

        captured = true;
        await context.captureFailureArtifacts(task).catch((error: unknown) => {
          console.warn(`Failure artifact capture failed for "${task.name}"`, error);
        });
      };

      // Capture on test failure BEFORE user `afterEach` hooks and fixture
      // teardown mutate or clear state (matching `createPluginHarness`).
      if (options.captureOnFailure) {
        captureOnTestFailure({ onTestFailed, onTestFinished, task }, captureOnce);
      }

      teardown.add(() => context.cleanup(), { label: "clean up test context" });

      let useFailure: { error: unknown } | undefined;

      try {
        await use(context);
      } catch (error) {
        useFailure = { error };
      }

      if (task.result?.state === "fail" || useFailure) {
        await captureOnce();
      }

      await teardown.run({
        aggregateMessage: "Test execution and fixture cleanup both failed.",
        priorError: useFailure,
      });
    },
    obsidian: async ({ _testContext }, use) => {
      await use(_testContext.obsidian);
    },
    sandbox: async ({ _testContext }, use) => {
      await use(_testContext.sandbox);
    },
    vault: async ({ _testContext }, use) => {
      await use(_testContext.vault);
    },
  };
}
