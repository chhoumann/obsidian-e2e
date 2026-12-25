import { readlink } from "node:fs/promises";
import path from "node:path";

// Bind to "vitest" (not "vite-plus/test"): createPluginHarness registers these
// lifecycle hooks in the *consumer's* test files, which run under the consumer's
// own vitest. Registering on a different runner instance leaves the hooks unable
// to find the current suite. Inside this package "vitest" is pinned to the copy
// vite-plus/test re-exports, so the package's own suite stays consistent while
// dist externalizes "vitest".
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import type { WorkerGlobalState, TestContext as VitestTestContext } from "vitest";

import type { FailureArtifactTask } from "../artifacts/failure-artifacts";
import type {
  ObsidianClient,
  PluginHandle,
  PluginToggleOptions,
  PluginWaitUntilReadyOptions,
  SandboxApi,
} from "../core/types";
import { withDeadline } from "../core/deadline";
import { verifyVaultPath } from "../env/resolve-env";
import { captureOnTestFailure } from "./failure-artifacts";
import { TeardownStack } from "./teardown-stack";
import { createInternalTestContext } from "./test-context";
import type { CreateObsidianTestOptions, TestContext } from "./types";

// Suite hooks have no TestContext.signal. Vitest exposes the active project's
// hook timeout on the worker. Standalone sessions use only explicit options.
function hookTimeout(explicit?: number): number | undefined {
  const worker = (globalThis as { __vitest_worker__?: WorkerGlobalState }).__vitest_worker__;
  const ms = explicit ?? worker?.config.hookTimeout;
  return ms && ms > 0 ? ms : undefined;
}

export interface PluginHarnessContext {
  obsidian: ObsidianClient;
  plugin: PluginHandle;
  sandbox: SandboxApi;
}

export interface PluginHarnessReloadOptions {
  intervalMs?: number;
  readyCommandId?: string;
  timeoutMs?: number;
}

export interface CreatePluginHarnessOptions extends CreateObsidianTestOptions {
  /**
   * Runs before every `plugin.restoreData()` (per-test and at teardown), while
   * the plugin is still enabled - the seam for plugin-specific flushing or view
   * detaching that must complete before the settings file is rolled back.
   */
  beforeDataRestore?: (obsidian: ObsidianClient) => void | Promise<void>;
  /** Expected CLI-resolved vault path; a mismatch fails the suite in setup. */
  expectedVaultPath?: string;
  pluginFilter?: PluginToggleOptions["filter"];
  pluginId: string;
  reload?: PluginHarnessReloadOptions;
  /** `beforeAll` timeout in ms. Defaults to the runner hook timeout. */
  setupTimeoutMs?: number;
  /**
   * Optional dev-vault symlink preflight: asserts each artifact under
   * `<vault>/.obsidian/plugins/<pluginId>/` is a symlink into `symlinkRepoRoot`.
   */
  symlinkArtifacts?: string[];
  /** Root the symlinked artifacts must point at. Defaults to `process.cwd()`. */
  symlinkRepoRoot?: string;
  /** `afterEach` and `afterAll` timeout in ms. Defaults to the runner hook timeout. */
  teardownTimeoutMs?: number;
  /** Extra readiness predicate beyond plugin-loaded and the ready command. */
  waitUntilReady?: (obsidian: ObsidianClient) => boolean | Promise<boolean>;
}

export interface PluginHarnessSession {
  captureFailure(task: FailureArtifactTask): Promise<void>;
  getContext(): PluginHarnessContext;
  resetDiagnostics(): Promise<void>;
  restoreData(): Promise<void>;
  setup(): Promise<void>;
  teardown(): Promise<void>;
}

/**
 * Suite-scoped harness for a single plugin: one vault lock, one sandbox, one
 * reload for the whole file, with per-test diagnostics reset and data restore.
 *
 * `createPluginHarness(options)` returns a `(testName) => () => context` factory
 * matching the getter shape the hand-rolled per-repo harnesses already expose,
 * so consumer test bodies migrate untouched.
 */
export function createPluginHarness(
  options: CreatePluginHarnessOptions,
): (testName: string) => () => PluginHarnessContext {
  const setupTimeoutMs = options.setupTimeoutMs;
  const teardownTimeoutMs = options.teardownTimeoutMs;

  return (testName: string): (() => PluginHarnessContext) => {
    const session = createPluginHarnessSession(
      {
        ...options,
        setupTimeoutMs: hookTimeout(setupTimeoutMs),
        teardownTimeoutMs: hookTimeout(teardownTimeoutMs),
      },
      testName,
    );

    beforeAll(() => session.setup(), setupTimeoutMs);

    beforeEach((ctx: VitestTestContext) => {
      if (options.captureOnFailure) {
        captureOnTestFailure(ctx, () => session.captureFailure(ctx.task));
      }
    });

    beforeEach((ctx) => withDeadline(hookTimeout(), ctx.signal, () => session.resetDiagnostics()));

    afterEach(() => session.restoreData(), teardownTimeoutMs);

    afterAll(() => session.teardown(), teardownTimeoutMs);

    return () => session.getContext();
  };
}

/**
 * Lifecycle for one harness instance without registering any vitest hooks - the
 * seam `createPluginHarness` drives and tests exercise directly.
 */
export function createPluginHarnessSession(
  options: CreatePluginHarnessOptions,
  testName: string,
): PluginHarnessSession {
  const {
    beforeDataRestore,
    expectedVaultPath,
    pluginFilter,
    pluginId,
    reload,
    setupTimeoutMs: _setupTimeoutMs,
    symlinkArtifacts,
    symlinkRepoRoot,
    teardownTimeoutMs: _teardownTimeoutMs,
    waitUntilReady,
    ...testOptions
  } = options;

  const readyWaitOptions: PluginWaitUntilReadyOptions = {
    commandId: reload?.readyCommandId,
    intervalMs: reload?.intervalMs,
    predicate: waitUntilReady,
    timeoutMs: reload?.timeoutMs ?? options.timeoutMs,
  };

  const needsPreflight = Boolean(expectedVaultPath || symlinkArtifacts?.length);

  let context: TestContext | undefined;
  let plugin: PluginHandle | undefined;
  let ready = false;
  let teardownStack = new TeardownStack();

  async function runPreflight(obsidian: ObsidianClient): Promise<void> {
    const vaultPath = await obsidian.vaultPath();

    if (expectedVaultPath) {
      verifyVaultPath({ actualVaultPath: vaultPath, expectedVaultPath, vaultName: options.vault });
    }

    if (symlinkArtifacts?.length) {
      await assertPluginArtifactSymlinks({
        artifacts: symlinkArtifacts,
        pluginId,
        repoRoot: symlinkRepoRoot ?? process.cwd(),
        vaultPath,
      });
    }
  }

  async function restorePluginData(): Promise<void> {
    if (!context || !plugin) {
      return;
    }

    const errors: unknown[] = [];

    try {
      await beforeDataRestore?.(context.obsidian);
      await plugin.disable({ filter: pluginFilter });
      await plugin.restoreData();
    } catch (error) {
      errors.push(error);
    }

    try {
      await plugin.enable({ filter: pluginFilter });
      await plugin.waitUntilReady(readyWaitOptions);
    } catch (error) {
      errors.push(error);
    }

    if (errors.length === 1) {
      throw errors[0];
    }

    if (errors.length > 1) {
      throw new AggregateError(
        errors,
        `Plugin "${pluginId}" data restore and re-enable both failed.`,
      );
    }
  }

  return {
    async captureFailure(task: FailureArtifactTask): Promise<void> {
      if (!context) {
        return;
      }

      await context.captureFailureArtifacts(task);
    },
    getContext(): PluginHarnessContext {
      if (!ready || !context || !plugin) {
        throw new Error(`Plugin "${pluginId}" harness is not initialized.`);
      }

      return { obsidian: context.obsidian, plugin, sandbox: context.sandbox };
    },
    async resetDiagnostics(): Promise<void> {
      await context?.resetDiagnostics();
    },
    restoreData: () => withDeadline(options.teardownTimeoutMs, undefined, restorePluginData),
    setup: () =>
      withDeadline(options.setupTimeoutMs, undefined, async () => {
        teardownStack = new TeardownStack();

        try {
          const nextContext = await createInternalTestContext({
            ...testOptions,
            beforeSandbox: needsPreflight ? runPreflight : undefined,
            keepPluginsEnabled: true,
            sharedVaultLock: testOptions.sharedVaultLock ?? {
              onBusy: "wait",
            },
            testName,
          });
          context = nextContext;
          teardownStack.add(() => nextContext.cleanup(), {
            label: "clean up harness context",
            onError: (error) => {
              console.warn(
                `Plugin "${pluginId}" harness teardown failed during clean up harness context`,
                error,
              );
            },
          });

          plugin = await nextContext.plugin(pluginId, { filter: pluginFilter });
          teardownStack.add(() => restorePluginData(), {
            label: "restore plugin data",
            onError: (error) => {
              console.warn(
                `Plugin "${pluginId}" harness teardown failed during restore plugin data`,
                error,
              );
            },
          });

          await plugin.reload({
            readyOptions: readyWaitOptions,
            waitUntilReady: true,
          });

          ready = true;
        } catch (error) {
          ready = false;
          await teardownStack.run({
            aggregateMessage: `Plugin "${pluginId}" harness setup and cleanup both failed.`,
            priorError: { error },
          });
          throw error;
        }
      }),
    teardown: () =>
      withDeadline(options.teardownTimeoutMs, undefined, async () => {
        try {
          await teardownStack.run({
            aggregateMessage: `Plugin "${pluginId}" harness teardown failed.`,
          });
        } finally {
          ready = false;
        }
      }),
  };
}

interface AssertPluginArtifactSymlinksOptions {
  artifacts: string[];
  pluginId: string;
  repoRoot: string;
  vaultPath: string;
}

async function assertPluginArtifactSymlinks({
  artifacts,
  pluginId,
  repoRoot,
  vaultPath,
}: AssertPluginArtifactSymlinksOptions): Promise<void> {
  const pluginDir = path.join(vaultPath, ".obsidian", "plugins", pluginId);

  for (const fileName of artifacts) {
    const linkPath = path.join(pluginDir, fileName);
    const expected = path.join(repoRoot, fileName);
    let target: string;

    try {
      target = await readlink(linkPath);
    } catch (error) {
      throw new Error(
        [
          `Plugin "${pluginId}" E2E preflight failed.`,
          `Expected ${linkPath} to be a symlink to ${expected}.`,
          `Could not read symlink: ${error instanceof Error ? error.message : String(error)}`,
        ].join(" "),
      );
    }

    const resolvedTarget = path.resolve(path.dirname(linkPath), target);

    if (resolvedTarget !== expected) {
      throw new Error(
        [
          `Plugin "${pluginId}" E2E preflight failed.`,
          `Expected ${linkPath} to point at ${expected}.`,
          `It currently points at ${resolvedTarget}.`,
          "Repoint the dev vault plugin symlink intentionally before running the E2E suite.",
        ].join(" "),
      );
    }
  }
}
