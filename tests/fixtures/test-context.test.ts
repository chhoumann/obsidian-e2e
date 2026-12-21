import { existsSync, promises as fs, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, test } from "vite-plus/test";

import { createTestContext, withVaultSandbox } from "../../src";
import { getClientInternals } from "../../src/core/internals";
import { IDLE_PLUGIN_CONFIG_APP, evalInApp, isAsyncEvalCode } from "../helpers/eval-in-app";
import { createExecResult, frameEvalPayload } from "../helpers/create-exec-result";
import type { CommandTransport } from "../../src/core/types";
import {
  cleanupTempDirectories,
  createTempDir as createTrackedTempDir,
} from "../helpers/create-temp-dir";

const tempDirectories: string[] = [];

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

describe("test context", () => {
  test("tracks plugin sessions and sandbox cleanup", async () => {
    const vaultRoot = await createVaultRoot("obsidian-e2e-context-");
    const pluginDataPath = path.join(vaultRoot, ".obsidian", "plugins", "quickadd", "data.json");
    await fs.mkdir(path.dirname(pluginDataPath), { recursive: true });
    await fs.writeFile(pluginDataPath, `${JSON.stringify({ count: 1 }, null, 2)}\n`, "utf8");
    const transportCalls: string[][] = [];

    const context = await createTestContext({
      testName: "Context",
      transport: createTransport(vaultRoot, transportCalls),
      vault: "dev",
    });

    const plugin = await context.plugin("quickadd", {
      filter: "community",
      seedData: { count: 2 },
    });

    await context.sandbox.write("inside.md", "inside");
    await expect(plugin.data<{ count: number }>().read()).resolves.toEqual({ count: 2 });

    const sandboxRoot = context.sandbox.root;
    await context.cleanup();

    await expect(fs.readFile(pluginDataPath, "utf8")).resolves.toContain('"count": 1');
    await expect(fs.access(path.join(vaultRoot, sandboxRoot))).rejects.toThrow();
    expect(transportCalls).toContainEqual([
      "vault=dev",
      "plugin:enable",
      "filter=community",
      "id=quickadd",
    ]);
    expect(transportCalls).toContainEqual([
      "vault=dev",
      "plugin:disable",
      "filter=community",
      "id=quickadd",
    ]);
  });

  test("withVaultSandbox disposes automatically", async () => {
    const vaultRoot = await createVaultRoot("obsidian-e2e-context-auto-");

    let sandboxRoot = "";
    await withVaultSandbox(
      {
        testName: "Auto",
        transport: createTransport(vaultRoot, []),
        vault: "dev",
      },
      async (context) => {
        sandboxRoot = context.sandbox.root;
        await context.sandbox.write("auto.md", "auto");
      },
    );

    await expect(fs.access(path.join(vaultRoot, sandboxRoot))).rejects.toThrow();
  });

  test("cleanup continues after plugin disable failures", async () => {
    const vaultRoot = await createVaultRoot("obsidian-e2e-context-disable-failure-");
    const transportCalls: string[][] = [];

    const context = await createTestContext({
      testName: "Context cleanup failure",
      transport: createTransport(vaultRoot, transportCalls, {
        failDisable: true,
      }),
      vault: "dev",
    });

    await context.plugin("quickadd", {
      filter: "community",
    });
    await context.sandbox.write("inside.md", "inside");

    const sandboxRoot = context.sandbox.root;
    await expect(context.cleanup()).rejects.toThrow("disable failed");
    await expect(fs.access(path.join(vaultRoot, sandboxRoot))).rejects.toThrow();
  });
  test("cleanup deletes the sandbox before clearing the marker and releasing the lock", async () => {
    // https://github.com/chhoumann/obsidian-e2e/issues/19: a waiting run must
    // never acquire the vault while the previous run is still deleting content.
    const vaultRoot = await createVaultRoot("obsidian-e2e-context-teardown-order-");
    const lockRoot = await createVaultRoot("obsidian-e2e-context-lock-");
    let sandboxPath = "";
    let sandboxExistedAtMarkerClear: boolean | undefined;
    let lockHeldAtMarkerClear: boolean | undefined;

    const context = await createTestContext({
      sharedVaultLock: { lockRoot },
      testName: "Teardown order",
      transport: createTransport(vaultRoot, [], {
        onEval(code) {
          if (code.includes("delete window.__obsidianE2ELock")) {
            sandboxExistedAtMarkerClear = existsSync(sandboxPath);
            lockHeldAtMarkerClear = readdirSync(lockRoot).length === 1;
          }
        },
      }),
      vault: "dev",
    });

    sandboxPath = path.join(vaultRoot, context.sandbox.root);
    await context.sandbox.write("inside.md", "inside");
    await context.cleanup();

    // Sandbox content was already gone and the lock was still held when the
    // in-app marker was cleared; the lock is released last.
    expect(sandboxExistedAtMarkerClear).toBe(false);
    expect(lockHeldAtMarkerClear).toBe(true);
    expect(readdirSync(lockRoot)).toHaveLength(0);
  });

  test("cleanup surfaces marker-clear failures and still releases the lock", async () => {
    const vaultRoot = await createVaultRoot("obsidian-e2e-context-marker-failure-");
    const lockRoot = await createVaultRoot("obsidian-e2e-context-lock-failure-");

    const context = await createTestContext({
      sharedVaultLock: { lockRoot },
      testName: "Marker failure",
      transport: createTransport(vaultRoot, [], { failMarkerClear: true }),
      vault: "dev",
    });

    await context.sandbox.write("inside.md", "inside");
    const sandboxRoot = context.sandbox.root;

    await expect(context.cleanup()).rejects.toThrow("marker clear failed");
    await expect(fs.access(path.join(vaultRoot, sandboxRoot))).rejects.toThrow();
    expect(readdirSync(lockRoot)).toHaveLength(0);
  });

  test("cleanup without a shared vault lock never touches the in-app marker", async () => {
    const vaultRoot = await createVaultRoot("obsidian-e2e-context-no-lock-");
    const evalCodes: string[] = [];

    const context = await createTestContext({
      testName: "No lock",
      transport: createTransport(vaultRoot, [], {
        onEval(code) {
          evalCodes.push(code);
        },
      }),
      vault: "dev",
    });

    await context.cleanup();

    expect(evalCodes.some((code) => code.includes("delete window.__obsidianE2ELock"))).toBe(false);
  });

  test("writes seedPluginData BEFORE enabling a disabled plugin", async () => {
    const vaultRoot = await createVaultRoot("obsidian-e2e-context-seed-before-enable-");
    const pluginDataPath = path.join(vaultRoot, ".obsidian", "plugins", "quickadd", "data.json");
    await fs.mkdir(path.dirname(pluginDataPath), { recursive: true });
    await fs.writeFile(pluginDataPath, `${JSON.stringify({ count: 1 }, null, 2)}\n`, "utf8");

    let dataAtEnable: string | undefined;
    const context = await createTestContext({
      testName: "Seed before enable",
      transport: createTransport(vaultRoot, [], {
        onPluginEnable() {
          dataAtEnable = readFileSync(pluginDataPath, "utf8");
        },
      }),
      vault: "dev",
    });

    await context.plugin("quickadd", {
      filter: "community",
      seedData: { count: 42 },
    });

    expect(dataAtEnable).toContain('"count": 42');
    await context.cleanup();
    await expect(fs.readFile(pluginDataPath, "utf8")).resolves.toContain('"count": 1');
  });

  test("writes seedPluginData and reloads an already-enabled plugin so seeded settings take effect", async () => {
    const vaultRoot = await createVaultRoot("obsidian-e2e-context-seed-reload-");
    const pluginDataPath = path.join(vaultRoot, ".obsidian", "plugins", "quickadd", "data.json");
    await fs.mkdir(path.dirname(pluginDataPath), { recursive: true });
    await fs.writeFile(pluginDataPath, `${JSON.stringify({ count: 1 }, null, 2)}\n`, "utf8");

    const transportCalls: string[][] = [];
    let dataAtReload: string | undefined;
    const context = await createTestContext({
      testName: "Seed already enabled",
      transport: createTransport(vaultRoot, transportCalls, {
        initiallyEnabled: true,
        onPluginReload() {
          dataAtReload = readFileSync(pluginDataPath, "utf8");
        },
      }),
      vault: "dev",
    });

    await context.plugin("quickadd", {
      seedData: { count: 99 },
    });

    expect(dataAtReload).toContain('"count": 99');
    expect(transportCalls).toContainEqual(["vault=dev", "plugin:reload", "id=quickadd"]);
    expect(transportCalls).not.toContainEqual(["vault=dev", "plugin:enable", "id=quickadd"]);

    await context.cleanup();
    await expect(fs.readFile(pluginDataPath, "utf8")).resolves.toContain('"count": 1');
  });

  test("cleanup aggregates restoreAll failure with other teardown failures and still releases the lock", async () => {
    const vaultRoot = await createVaultRoot("obsidian-e2e-context-restore-fail-");
    const lockRoot = await createVaultRoot("obsidian-e2e-context-restore-lock-");

    const context = await createTestContext({
      sharedVaultLock: { lockRoot },
      testName: "RestoreAll failure",
      transport: createTransport(vaultRoot, [], { failDisable: true }),
      vault: "dev",
    });

    await context.plugin("quickadd", { filter: "community" });
    await context.sandbox.write("inside.md", "inside");
    const sandboxRoot = context.sandbox.root;

    // Force restoreAll() to throw alongside plugin.disable().
    const internals = getClientInternals(context.obsidian);
    internals.restoreAll = async () => {
      throw new Error("restoreAll exploded");
    };

    const error = await context.cleanup().catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map((e) => (e as Error).message)).toEqual([
      "disable failed",
      "restoreAll exploded",
    ]);
    await expect(fs.access(path.join(vaultRoot, sandboxRoot))).rejects.toThrow();
    expect(readdirSync(lockRoot)).toHaveLength(0);
  });

  test("setup failure after publishing the marker clears it, releases the lock, and surfaces the setup error", async () => {
    const vaultRoot = await createVaultRoot("obsidian-e2e-context-setup-failure-");
    const lockRoot = await createVaultRoot("obsidian-e2e-context-setup-lock-");
    // A file where the sandbox root directory belongs makes sandbox creation fail.
    await fs.writeFile(path.join(vaultRoot, "__obsidian_e2e__"), "not a directory");
    let markerPublished = false;
    let markerCleared = false;

    await expect(
      createTestContext({
        sharedVaultLock: { lockRoot },
        testName: "Setup failure",
        transport: createTransport(vaultRoot, [], {
          onEval(code) {
            if (code.includes("window.__obsidianE2ELock = lock")) {
              markerPublished = true;
            }
            if (code.includes("delete window.__obsidianE2ELock")) {
              markerCleared = true;
            }
          },
        }),
        vault: "dev",
      }),
    ).rejects.toMatchObject({ code: "ENOTDIR" });

    expect(markerPublished).toBe(true);
    expect(markerCleared).toBe(true);
    expect(readdirSync(lockRoot)).toHaveLength(0);
  });

  test("withVaultSandbox preserves both test body and cleanup failures when both throw", async () => {
    const vaultRoot = await createVaultRoot("obsidian-e2e-context-both-fail-");

    const error = await withVaultSandbox(
      {
        testName: "Both fail",
        transport: createTransport(vaultRoot, [], { failDisable: true }),
        vault: "dev",
      },
      async (context) => {
        await context.plugin("quickadd");
        throw new Error("test body boom");
      },
    ).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map((e) => (e as Error).message)).toEqual([
      "test body boom",
      "disable failed",
    ]);
  });
});

async function createVaultRoot(prefix: string): Promise<string> {
  return createTrackedTempDir(tempDirectories, prefix);
}

function createTransport(
  vaultRoot: string,
  transportCalls: string[][],
  options: {
    failDisable?: boolean;
    failMarkerClear?: boolean;
    initiallyEnabled?: boolean;
    onEval?: (code: string) => void;
    onPluginEnable?: () => void;
    onPluginReload?: () => void;
  } = {},
): CommandTransport {
  let enabled = options.initiallyEnabled ?? false;

  return async (request) => {
    transportCalls.push([...request.argv]);

    if (request.argv[0] === "--help") {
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

    if (command === "plugin") {
      return createExecResult(request.bin, request.argv, `enabled\t${enabled}\n`);
    }

    if (command === "plugin:enable") {
      options.onPluginEnable?.();
      enabled = true;
      return createExecResult(request.bin, request.argv, "");
    }

    if (command === "plugin:reload") {
      options.onPluginReload?.();
      return createExecResult(request.bin, request.argv, "");
    }

    if (command === "plugin:disable") {
      if (options.failDisable) {
        throw new Error("disable failed");
      }

      enabled = false;
      return createExecResult(request.bin, request.argv, "");
    }

    if (command === "eval") {
      const code = String(args.code ?? "");
      options.onEval?.(code);

      if (isAsyncEvalCode(code)) {
        return createExecResult(
          request.bin,
          request.argv,
          `${evalInApp(code, IDLE_PLUGIN_CONFIG_APP)}\n`,
        );
      }

      if (options.failMarkerClear && code.includes("delete window.__obsidianE2ELock")) {
        throw new Error("marker clear failed");
      }

      return createExecResult(
        request.bin,
        request.argv,
        `${frameEvalPayload(String(args.code ?? ""), '{"ok":true,"value":true}')}\n`,
      );
    }

    throw new Error(`Unhandled transport request: ${request.argv.join(" ")}`);
  };
}
