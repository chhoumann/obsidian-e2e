import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { createPluginHarnessSession } from "../../src/fixtures/plugin-harness";
import type { CreatePluginHarnessOptions } from "../../src/fixtures/plugin-harness";
import { IDLE_PLUGIN_CONFIG_APP, evalInApp, isAsyncEvalCode } from "../helpers/eval-in-app";
import { createExecResult, frameEvalPayload } from "../helpers/create-exec-result";
import { cleanupTempDirectories, createTempDir } from "../helpers/create-temp-dir";
import { ObsidianCommandError, ObsidianCommandTimeoutError } from "../../src/core/errors";
import type { CommandTransport } from "../../src/core/types";

const PLUGIN_ID = "harness-plugin";
const READY_COMMAND = "harness-plugin:ready";

const tempDirectories: string[] = [];

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

interface HarnessFixture {
  dataPath: string;
  events: string[];
  isEnabled(): boolean;
  loseNextDisableReply(): void;
  lockRoot: string;
  refuseEnable(): void;
  setEnabled(value: boolean): void;
  setThrowOnMarkerClear(value: boolean): void;
  transport: CommandTransport;
  vaultRoot: string;
}

async function createHarnessFixture(): Promise<HarnessFixture> {
  const vaultRoot = await createTempDir(tempDirectories, "obsidian-e2e-harness-vault-");
  const lockRoot = await createTempDir(tempDirectories, "obsidian-e2e-harness-locks-");
  const dataPath = path.join(vaultRoot, ".obsidian", "plugins", PLUGIN_ID, "data.json");

  await fs.mkdir(path.dirname(dataPath), { recursive: true });
  await fs.writeFile(dataPath, `${JSON.stringify({ seed: true }, null, 2)}\n`, "utf8");

  const events: string[] = [];
  let enabled = true;
  let throwOnMarkerClear = false;
  let loseNextDisableReply = false;
  let refuseEnable = false;

  const transport: CommandTransport = async (request) => {
    if (request.argv[0] === "--help") {
      events.push("verify");
      return createExecResult(request.bin, request.argv, "usage\n");
    }

    const [, command, ...rest] = request.argv;
    const args = Object.fromEntries(
      rest
        .filter((entry) => entry.includes("="))
        .map((entry) => {
          const [key, ...value] = entry.split("=");
          return [key, value.join("=")];
        }),
    );

    if (command === "vault" && args.info === "path") {
      return createExecResult(request.bin, request.argv, `${vaultRoot}\n`);
    }

    if (command === "commands") {
      events.push("commands");
      return createExecResult(request.bin, request.argv, `${READY_COMMAND}\n`);
    }

    if (command === "plugin") {
      return createExecResult(request.bin, request.argv, `enabled\t${enabled}\n`);
    }

    if (command === "plugin:enable") {
      if (refuseEnable) {
        return createExecResult(
          request.bin,
          request.argv,
          `Error: Failed to enable: ${PLUGIN_ID}\n`,
        );
      }

      enabled = true;
      events.push("plugin:enable");
      return createExecResult(request.bin, request.argv, "");
    }

    if (command === "plugin:disable") {
      enabled = false;
      events.push("plugin:disable");

      if (loseNextDisableReply) {
        loseNextDisableReply = false;
        throw new ObsidianCommandTimeoutError(request.bin, request.argv, 0);
      }

      return createExecResult(request.bin, request.argv, "");
    }

    if (command === "plugin:reload") {
      events.push("plugin:reload");
      // Obsidian answers a reload of a disabled plugin with an error on exit code 0.
      return createExecResult(
        request.bin,
        request.argv,
        enabled ? "" : `Error: Plugin "${PLUGIN_ID}" is not enabled.\n`,
      );
    }

    if (command === "eval") {
      const code = args.code ?? "";

      if (isAsyncEvalCode(code)) {
        return createExecResult(
          request.bin,
          request.argv,
          `${evalInApp(code, IDLE_PLUGIN_CONFIG_APP)}\n`,
        );
      }

      if (code.includes("delete window.__obsidianE2ELock")) {
        if (throwOnMarkerClear) {
          throw new Error("marker clear failed");
        }

        events.push("eval:clearMarker");
        return createExecResult(request.bin, request.argv, "cleared\n");
      }

      if (code.includes("__obsidianE2ELock")) {
        events.push("eval:marker");
        return createExecResult(request.bin, request.argv, "{}\n");
      }

      if (code.includes("__obsidianE2EPlugins")) {
        events.push("eval:loaded");
        return createExecResult(
          request.bin,
          request.argv,
          `${frameEvalPayload(code, JSON.stringify({ ok: true, value: enabled }))}\n`,
        );
      }

      events.push("eval:evalJson");
      // Plugin log noise on the eval channel; the framed envelope must survive it
      // (https://github.com/chhoumann/obsidian-e2e/issues/18).
      return createExecResult(
        request.bin,
        request.argv,
        `QuickAdd: (LOG) noisy plugin output\n${frameEvalPayload(code, JSON.stringify({ ok: true, value: true }))}\n`,
      );
    }

    throw new Error(`Unhandled transport request: ${request.argv.join(" ")}`);
  };

  return {
    dataPath,
    events,
    isEnabled: () => enabled,
    loseNextDisableReply() {
      loseNextDisableReply = true;
    },
    lockRoot,
    refuseEnable() {
      refuseEnable = true;
    },
    setEnabled(value: boolean) {
      enabled = value;
    },
    setThrowOnMarkerClear(value: boolean) {
      throwOnMarkerClear = value;
    },
    transport,
    vaultRoot,
  };
}

function baseOptions(fixture: HarnessFixture): CreatePluginHarnessOptions {
  return {
    captureOnFailure: false,
    pluginId: PLUGIN_ID,
    reload: { intervalMs: 10, readyCommandId: READY_COMMAND, timeoutMs: 5_000 },
    sharedVaultLock: { lockRoot: fixture.lockRoot, onBusy: "fail", timeoutMs: 5_000 },
    transport: fixture.transport,
    vault: "dev",
  };
}

function drain(events: string[]): string[] {
  const snapshot = [...events];
  events.length = 0;
  return snapshot;
}

const repoRoot = path.join(__dirname, "..", "..");
const fixturesDir = path.join(repoRoot, "src", "fixtures");
const harnessSource = path.join(fixturesDir, "plugin-harness.ts");
const distVitest = path.join(repoRoot, "dist", "vitest.mjs");
const distMatchers = path.join(repoRoot, "dist", "matchers.mjs");

function ensureFreshDist(): void {
  // Rebuild only when the bundle is missing or older than the inputs that decide
  // the binding (the fixture and matcher sources and package.json, which owns
  // externalization via the vitest peer dep). Keeps the common fresh-dist case
  // free while making the assertion reflect the current source + build config in
  // CI and after edits.
  if (existsSync(distVitest)) {
    const distMtime = statSync(distVitest).mtimeMs;
    const packageJson = path.join(repoRoot, "package.json");
    const newestInput = Math.max(
      statSync(packageJson).mtimeMs,
      statSync(path.join(repoRoot, "src", "matchers.ts")).mtimeMs,
      ...readdirSync(fixturesDir).map(
        (fileName) => statSync(path.join(fixturesDir, fileName)).mtimeMs,
      ),
    );
    if (distMtime >= newestInput) {
      return;
    }
  }

  execFileSync("pnpm", ["exec", "vp", "pack"], { cwd: repoRoot });
}

describe("createPluginHarness runner binding", () => {
  it('imports its lifecycle hooks from "vitest", the consumer\'s runner', async () => {
    // createPluginHarness registers beforeAll/beforeEach/afterEach/afterAll inside
    // the *consumer's* test files, which run under the consumer's own vitest. If
    // those hooks are imported from a different runner instance (e.g.
    // "vite-plus/test"), they register on a runner that never sees the consumer's
    // suite, so every file fails at collection with "failed to find the current
    // suite". Guarding the import specifier keeps the binding correct; the package's
    // own suite pins "vitest" to the copy vite-plus/test re-exports, so it stays green.
    const source = await fs.readFile(harnessSource, "utf8");

    expect(source).toMatch(/import\s*\{[^}]*\bbeforeAll\b[^}]*\}\s*from\s*"vitest"/u);
    expect(source).not.toMatch(/\bbeforeAll\b[^\n]*from\s*"vite-plus\/test"/u);
  });

  it('createPluginTest/createObsidianTest bind their `test` base to "vitest"', async () => {
    // Same runner-mismatch class (https://github.com/chhoumann/obsidian-e2e/issues/17):
    // the returned `test` object carries the runner it was created from, so it
    // must come from the consumer's vitest, not vite-plus/test.
    for (const fileName of ["create-plugin-test.ts", "create-obsidian-test.ts"]) {
      const source = await fs.readFile(path.join(fixturesDir, fileName), "utf8");

      expect(source).toMatch(/import\s*\{\s*test as base\s*\}\s*from\s*"vitest"/u);
      expect(source).not.toMatch(/from\s*"vite-plus\/test"/u);
    }
  });

  it('externalizes the runner as "vitest" in the built dist', { timeout: 60_000 }, () => {
    // The source guard above is not enough on its own: inside this package
    // "vitest" is a devDependency, so if the vitest peer dep were dropped
    // vp pack would bundle that runner inline (emitting a local `function beforeAll`)
    // instead of externalizing the import, silently reintroducing the consumer
    // breakage. Assert the shipped bundle keeps `from "vitest"` external and holds
    // no runtime binding to "vite-plus/test" at all.
    ensureFreshDist();
    const bundled = readFileSync(distVitest, "utf8");

    expect(bundled).toMatch(/import\s*\{[^}]*\bbeforeAll\b[^}]*\}\s*from\s*"vitest"/u);
    expect(bundled).toMatch(/import\s*\{[^}]*\btest\b[^}]*\}\s*from\s*"vitest"/u);
    expect(bundled).toMatch(/import\s*\{[^}]*\bTestRunner\b[^}]*\}\s*from\s*"vitest"/u);
    expect(bundled).not.toMatch(/vitest\/suite/u);
    expect(bundled).not.toMatch(/function beforeAll\(/u);
    expect(bundled).not.toMatch(/from\s*"vite-plus\/test"/u);
  });

  it('extends the consumer\'s "vitest" expect in the built matchers', { timeout: 60_000 }, () => {
    // Matchers registered on another runner's `expect` never reach the consumer's
    // assertions, and vite-plus is not a dependency of consumers.
    ensureFreshDist();
    const bundled = readFileSync(distMatchers, "utf8");

    expect(bundled).toMatch(/import\s*\{\s*expect\s*\}\s*from\s*"vitest"/u);
    expect(bundled).not.toMatch(/vite-plus/u);
  });

  it('declares matchers as side-effectful in package.json so import "obsidian-e2e/matchers" is not tree-shaken', () => {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
      sideEffects?: boolean | string[];
    };

    expect(Array.isArray(pkg.sideEffects)).toBe(true);
    expect(pkg.sideEffects).toContain("./dist/matchers.mjs");
  });
});

describe("createPluginHarnessSession", () => {
  it("drives the suite lifecycle in order and restores data before teardown", async () => {
    const fixture = await createHarnessFixture();
    let contentAtRestoreHook: string | undefined;

    const session = createPluginHarnessSession(
      {
        ...baseOptions(fixture),
        async beforeDataRestore() {
          fixture.events.push("beforeDataRestore");
          contentAtRestoreHook = await fs.readFile(fixture.dataPath, "utf8");
        },
        async waitUntilReady() {
          fixture.events.push("predicate");
          return true;
        },
      },
      "lifecycle",
    );

    await session.setup();
    const setupEvents = drain(fixture.events);

    // Lock marker publishes before the plugin reload, which readies before the predicate.
    expect(setupEvents.indexOf("eval:marker")).toBeLessThan(setupEvents.indexOf("plugin:reload"));
    expect(setupEvents.indexOf("plugin:reload")).toBeLessThan(setupEvents.indexOf("eval:loaded"));
    expect(setupEvents.indexOf("eval:loaded")).toBeLessThan(setupEvents.indexOf("predicate"));

    await session.resetDiagnostics();
    expect(drain(fixture.events)).toEqual(["eval:evalJson"]);

    const context = session.getContext();
    expect(context.plugin.id).toBe(PLUGIN_ID);
    await context.plugin.data().write({ changed: true });
    drain(fixture.events);

    await session.restoreData();
    const restoreEvents = drain(fixture.events);
    const contentAfterRestore = await fs.readFile(fixture.dataPath, "utf8");

    // beforeDataRestore runs while the test's data is still on disk, before the restore.
    expect(contentAtRestoreHook).toContain('"changed"');
    expect(contentAfterRestore).toContain('"seed"');
    expect(contentAfterRestore).not.toContain('"changed"');
    expect(restoreEvents.indexOf("beforeDataRestore")).toBeLessThan(
      restoreEvents.indexOf("plugin:disable"),
    );
    expect(restoreEvents).toContain("plugin:enable");
    expect(restoreEvents).toContain("predicate");

    await session.teardown();
    const teardownEvents = drain(fixture.events);

    expect(teardownEvents).toContain("eval:clearMarker");
    // The vault lock directory is released.
    await expect(fs.readdir(fixture.lockRoot)).resolves.toHaveLength(0);
    expect(() => session.getContext()).toThrow(/not initialized/u);
  });

  it("aggregates multiple teardown errors and still releases the lock", async () => {
    const fixture = await createHarnessFixture();
    fixture.setThrowOnMarkerClear(true);

    const session = createPluginHarnessSession(
      {
        ...baseOptions(fixture),
        beforeDataRestore() {
          throw new Error("beforeDataRestore failed");
        },
        async waitUntilReady() {
          return true;
        },
      },
      "teardown",
    );

    await session.setup();

    const error = await session.teardown().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toHaveLength(2);
    await expect(fs.readdir(fixture.lockRoot)).resolves.toHaveLength(0);
  });

  it("runs the symlink preflight after the lock and releases it on failure", async () => {
    const fixture = await createHarnessFixture();

    const session = createPluginHarnessSession(
      {
        ...baseOptions(fixture),
        symlinkArtifacts: ["main.js"],
        symlinkRepoRoot: fixture.vaultRoot,
      },
      "preflight",
    );

    const error = await session.setup().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect((error as Error).message).toContain("preflight failed");
    // The lock was acquired (marker published) before the preflight ran, and released on failure.
    expect(fixture.events).toContain("eval:marker");
    expect(fixture.events).not.toContain("plugin:reload");
    await expect(fs.readdir(fixture.lockRoot)).resolves.toHaveLength(0);
  });

  it("releases context and vault lock if plugin reload fails during setup", async () => {
    const fixture = await createHarnessFixture();
    fixture.setEnabled(false);
    fixture.refuseEnable();

    const session = createPluginHarnessSession(baseOptions(fixture), "setup-reload-fails");

    await expect(session.setup()).rejects.toThrow(/Failed to enable/);
    await expect(fs.readdir(fixture.lockRoot)).resolves.toHaveLength(0);
    expect(() => session.getContext()).toThrow(/not initialized/u);
  });
});

describe("createPluginHarnessSession under lost CLI replies", () => {
  it("leaves a plugin it found disabled enabled after teardown", async () => {
    const fixture = await createHarnessFixture();
    fixture.setEnabled(false);
    const session = createPluginHarnessSession(baseOptions(fixture), "found-disabled");

    await session.setup();
    await session.teardown();

    expect(fixture.isEnabled()).toBe(true);
  });

  it("restores data and re-enables the plugin when the disable reply is lost", async () => {
    const fixture = await createHarnessFixture();
    const session = createPluginHarnessSession(baseOptions(fixture), "lost-disable-reply");

    await session.setup();
    await session.getContext().plugin.data().write({ changed: true });
    fixture.loseNextDisableReply();

    await session.restoreData();

    expect(fixture.isEnabled()).toBe(true);
    await expect(fs.readFile(fixture.dataPath, "utf8")).resolves.not.toContain('"changed"');
    await session.teardown();
  });

  it("reports a restore hook that rejects without a reason", async () => {
    const fixture = await createHarnessFixture();
    const session = createPluginHarnessSession(
      {
        ...baseOptions(fixture),
        beforeDataRestore: () => Promise.reject(),
      },
      "restore-rejects-undefined",
    );

    await session.setup();

    try {
      const outcome = await session.restoreData().then(
        () => "resolved",
        () => "rejected",
      );

      expect(outcome).toBe("rejected");
      expect(fixture.isEnabled()).toBe(true);
    } finally {
      await session.teardown().catch(() => {});
    }
  });

  it("reports both failures when the restore and the re-enable fail", async () => {
    const fixture = await createHarnessFixture();
    const session = createPluginHarnessSession(baseOptions(fixture), "restore-and-enable-fail");

    await session.setup();
    await session.getContext().plugin.data().write({ changed: true });
    const pluginDir = path.dirname(fixture.dataPath);
    await fs.rm(pluginDir, { force: true, recursive: true });
    await fs.writeFile(pluginDir, "", "utf8");
    fixture.refuseEnable();

    const error = await session.restoreData().catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(AggregateError);
    const [restoreError, enableError] = (error as AggregateError).errors;
    expect(restoreError).toMatchObject({ code: "ENOTDIR" });
    expect(enableError).toBeInstanceOf(ObsidianCommandError);
    await fs.rm(pluginDir, { force: true });
    await session.teardown().catch(() => {});
  });

  it("re-enables the plugin when restoring its data fails", async () => {
    const fixture = await createHarnessFixture();
    const session = createPluginHarnessSession(baseOptions(fixture), "restore-fails");

    await session.setup();
    await session.getContext().plugin.data().write({ changed: true });
    const pluginDir = path.dirname(fixture.dataPath);
    await fs.rm(pluginDir, { force: true, recursive: true });
    await fs.writeFile(pluginDir, "", "utf8");

    await expect(session.restoreData()).rejects.toMatchObject({
      code: "ENOTDIR",
      path: fixture.dataPath,
    });

    expect(fixture.isEnabled()).toBe(true);
    await fs.rm(pluginDir, { force: true });
    await session.teardown().catch(() => {});
  });
});
