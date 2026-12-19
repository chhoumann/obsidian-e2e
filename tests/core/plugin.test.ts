import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { createObsidianClient } from "../../src/core/client";
import {
  ObsidianCommandError,
  ObsidianCommandTimeoutError,
  WaitForTimeoutError,
} from "../../src/core/errors";
import { waitForValue } from "../../src/core/wait";
import {
  cleanupTempDirectories,
  createTempDir as createTrackedTempDir,
} from "../helpers/create-temp-dir";
import { createStubObsidianClient } from "../helpers/stub-obsidian-client";
import { createExecResult, frameEvalPayload } from "../helpers/create-exec-result";
import { createFakePluginApp } from "../helpers/fake-plugin-app";
import type { CommandTransport, ExecOptions } from "../../src/core/types";

const tempDirectories: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await cleanupTempDirectories(tempDirectories);
});

describe("plugin data restore", () => {
  test("restores the original plugin data after patching", async () => {
    const vaultRoot = await createVaultRoot();
    const pluginDataPath = path.join(vaultRoot, ".obsidian", "plugins", "quickadd", "data.json");
    await fs.mkdir(path.dirname(pluginDataPath), { recursive: true });
    await fs.writeFile(pluginDataPath, '{\n\t"count": 1\n}\n', "utf8");

    const client = createFakeClient(vaultRoot);
    const plugin = client.plugin("quickadd");

    await plugin.data<{ count: number }>().patch((draft) => {
      draft.count += 1;
    });

    await expect(plugin.data<{ count: number }>().read()).resolves.toEqual({ count: 2 });

    await plugin.restoreData();

    await expect(plugin.data<{ count: number }>().read()).resolves.toEqual({ count: 1 });
  });

  test("removes plugin data files that were created from scratch", async () => {
    const vaultRoot = await createVaultRoot();
    const client = createFakeClient(vaultRoot);
    const plugin = client.plugin("quickadd");

    await plugin.data<{ enabled: boolean }>().write({ enabled: true });
    await plugin.restoreData();

    await expect(fs.access(await plugin.dataPath())).rejects.toThrow();
  });
});

describe("plugin readiness helpers", () => {
  test("reload can wait until a plugin is loaded and its command is registered again", async () => {
    vi.useFakeTimers();

    let readyAttempts = 0;
    let commandAttempts = 0;
    const observedCommands: string[] = [];

    const transport = vi.fn<CommandTransport>().mockImplementation(async (request) => {
      if (request.argv[0] === "--help") {
        return createExecResult(request.bin, request.argv, "usage\n");
      }

      const [, command, ...rest] = request.argv;
      observedCommands.push(command ?? "");
      const args = Object.fromEntries(
        rest
          .filter((entry) => entry.includes("="))
          .map((entry) => {
            const [key, ...value] = entry.split("=");
            return [key, value.join("=")];
          }),
      );

      if (command === "vault" && args.info === "path") {
        return createExecResult(request.bin, request.argv, "/tmp/vault\n");
      }

      if (command === "eval") {
        readyAttempts += 1;
        return createExecResult(
          request.bin,
          request.argv,
          `${frameEvalPayload(String(args.code ?? ""), JSON.stringify({ ok: true, value: readyAttempts > 1 }))}\n`,
        );
      }

      if (command === "plugin") {
        return createExecResult(request.bin, request.argv, "enabled\ttrue\n");
      }

      if (command === "plugin:reload") {
        return createExecResult(request.bin, request.argv, "");
      }

      if (command === "commands") {
        commandAttempts += 1;

        return createExecResult(
          request.bin,
          request.argv,
          commandAttempts > 1 ? "quickadd:list\tList choices\n" : "",
        );
      }

      throw new Error(`Unhandled transport request: ${request.argv.join(" ")}`);
    });

    const client = createObsidianClient({
      intervalMs: 1,
      timeoutMs: 25,
      transport,
      vault: "dev",
    });

    let settled = false;
    const reloadPromise = client
      .plugin("quickadd")
      .reload({
        readyOptions: {
          commandId: "quickadd:list",
        },
        waitUntilReady: true,
      })
      .finally(() => {
        settled = true;
      });

    // Attempt 1 (t=0): plugin:reload runs first, then eval reports not yet loaded;
    // commands is not queried before the plugin reports loaded.
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    expect(readyAttempts).toBe(1);
    expect(commandAttempts).toBe(0);
    expect(observedCommands).toEqual(["plugin", "plugin:reload", "eval"]);

    // Attempt 2 (t=1): plugin reports loaded, command is not registered yet.
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(false);
    expect(readyAttempts).toBe(2);
    expect(commandAttempts).toBe(1);

    // Attempt 3 (t=2): plugin is loaded and command is registered.
    await vi.advanceTimersByTimeAsync(1);
    await expect(reloadPromise).resolves.toBeUndefined();

    expect(settled).toBe(true);
    expect(readyAttempts).toBe(3);
    expect(commandAttempts).toBe(2);
    expect(observedCommands).toEqual([
      "plugin",
      "plugin:reload",
      "eval",
      "eval",
      "commands",
      "eval",
      "commands",
    ]);
    expect(transport).toHaveBeenCalledWith(
      expect.objectContaining({
        argv: ["vault=dev", "plugin:reload", "id=quickadd"],
      }),
    );
  });

  test("reload times out when the expected command never registers", async () => {
    vi.useFakeTimers();

    let commandAttempts = 0;

    const transport = vi.fn<CommandTransport>().mockImplementation(async (request) => {
      const [, command, ...rest] = request.argv;
      const args = Object.fromEntries(
        rest
          .filter((entry) => entry.includes("="))
          .map((entry) => {
            const [key, ...value] = entry.split("=");
            return [key, value.join("=")];
          }),
      );

      if (command === "plugin") {
        return createExecResult(request.bin, request.argv, "enabled\ttrue\n");
      }

      if (command === "plugin:reload") {
        return createExecResult(request.bin, request.argv, "");
      }

      if (command === "eval") {
        return createExecResult(
          request.bin,
          request.argv,
          `${frameEvalPayload(String(args.code ?? ""), JSON.stringify({ ok: true, value: true }))}\n`,
        );
      }

      if (command === "commands") {
        commandAttempts += 1;
        return createExecResult(request.bin, request.argv, "");
      }

      throw new Error(`Unhandled transport request: ${request.argv.join(" ")}`);
    });

    const client = createObsidianClient({
      intervalMs: 10,
      timeoutMs: 25,
      transport,
      vault: "dev",
    });

    let caughtError: unknown;
    const reloadPromise = client
      .plugin("quickadd")
      .reload({
        readyOptions: {
          commandId: "quickadd:list",
        },
        waitUntilReady: true,
      })
      .catch((error: unknown) => {
        caughtError = error;
      });

    await vi.advanceTimersByTimeAsync(20);
    expect(caughtError).toBeUndefined();
    expect(commandAttempts).toBe(3);

    await vi.advanceTimersByTimeAsync(5);
    await reloadPromise;

    expect(caughtError).toBeInstanceOf(WaitForTimeoutError);
    expect((caughtError as Error).message).toBe(
      'Timed out waiting for plugin "quickadd" to be ready with command "quickadd:list" after 25ms.',
    );
    expect(commandAttempts).toBe(3);
  });

  test("reload times out with the last command error when command lookup fails", async () => {
    vi.useFakeTimers();

    let commandAttempts = 0;
    const lookupTimeout = new ObsidianCommandTimeoutError(
      "obsidian",
      ["vault=dev", "commands", "filter=quickadd:list"],
      10,
    );

    const transport = vi.fn<CommandTransport>().mockImplementation(async (request) => {
      const [, command, ...rest] = request.argv;
      const args = Object.fromEntries(
        rest
          .filter((entry) => entry.includes("="))
          .map((entry) => {
            const [key, ...value] = entry.split("=");
            return [key, value.join("=")];
          }),
      );

      if (command === "plugin") {
        return createExecResult(request.bin, request.argv, "enabled\ttrue\n");
      }

      if (command === "plugin:reload") {
        return createExecResult(request.bin, request.argv, "");
      }

      if (command === "eval") {
        return createExecResult(
          request.bin,
          request.argv,
          `${frameEvalPayload(String(args.code ?? ""), JSON.stringify({ ok: true, value: true }))}\n`,
        );
      }

      if (command === "commands") {
        commandAttempts += 1;
        throw lookupTimeout;
      }

      throw new Error(`Unhandled transport request: ${request.argv.join(" ")}`);
    });

    const client = createObsidianClient({
      intervalMs: 10,
      timeoutMs: 25,
      transport,
      vault: "dev",
    });

    let caughtError: unknown;
    const reloadPromise = client
      .plugin("quickadd")
      .reload({
        readyOptions: {
          commandId: "quickadd:list",
        },
        waitUntilReady: true,
      })
      .catch((error: unknown) => {
        caughtError = error;
      });

    await vi.advanceTimersByTimeAsync(25);
    await reloadPromise;

    expect(commandAttempts).toBe(3);
    expect(caughtError).toBeInstanceOf(WaitForTimeoutError);
    expect((caughtError as WaitForTimeoutError).causeError).toBe(lookupTimeout);
  });

  test("waitForData tolerates missing and invalid data until the predicate matches", async () => {
    const vaultRoot = await createVaultRoot();
    const pluginDataPath = path.join(vaultRoot, ".obsidian", "plugins", "quickadd", "data.json");
    let attempts = 0;
    let clock = 0;
    const client = createStubObsidianClient({
      vaultRoot,
      waitFor: (callback, options) =>
        waitForValue(
          async () => {
            attempts += 1;
            if (attempts === 2) {
              await fs.mkdir(path.dirname(pluginDataPath), { recursive: true });
              await fs.writeFile(pluginDataPath, '{"count":', "utf8");
            } else if (attempts === 3) {
              await fs.writeFile(pluginDataPath, '{\n  "count": 2\n}\n', "utf8");
            }
            return callback();
          },
          {
            ...options,
            now: () => clock,
            sleep: async (ms) => {
              clock += ms;
            },
          },
        ),
    });
    const plugin = client.plugin("quickadd");

    await expect(
      plugin.waitForData<{ count: number }>((data) => data.count === 2, {
        intervalMs: 1,
        timeoutMs: 50,
      }),
    ).resolves.toEqual({ count: 2 });
    expect(attempts).toBe(3);
  });
});

describe("plugin data ergonomics", () => {
  test("updateDataAndReload reloads enabled plugins and waits by default", async () => {
    const vaultRoot = await createVaultRoot();
    const pluginDataPath = path.join(vaultRoot, ".obsidian", "plugins", "quickadd", "data.json");
    await fs.mkdir(path.dirname(pluginDataPath), { recursive: true });
    await fs.writeFile(pluginDataPath, '{\n  "count": 1\n}\n', "utf8");

    const transport = vi.fn<CommandTransport>().mockImplementation(async (request) => {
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
        return createExecResult(request.bin, request.argv, "enabled\ttrue\n");
      }

      if (command === "plugin:reload") {
        return createExecResult(request.bin, request.argv, "");
      }

      if (command === "eval") {
        return createExecResult(
          request.bin,
          request.argv,
          `${frameEvalPayload(String(args.code ?? ""), JSON.stringify({ ok: true, value: true }))}\n`,
        );
      }

      throw new Error(`Unhandled transport request: ${request.argv.join(" ")}`);
    });

    const client = createObsidianClient({
      transport,
      vault: "dev",
    });
    const plugin = client.plugin("quickadd");

    await expect(
      plugin.updateDataAndReload<{ count: number }>((draft) => {
        draft.count += 1;
      }),
    ).resolves.toEqual({ count: 2 });
    await expect(plugin.data<{ count: number }>().read()).resolves.toEqual({ count: 2 });

    expect(transport).toHaveBeenCalledWith(
      expect.objectContaining({
        argv: ["vault=dev", "plugin:reload", "id=quickadd"],
      }),
    );
    expect(transport.mock.calls.some((call) => call[0].argv[1] === "eval")).toBe(true);
  });

  test("updateDataAndReload patches data without reloading disabled plugins", async () => {
    const vaultRoot = await createVaultRoot();
    const pluginDataPath = path.join(vaultRoot, ".obsidian", "plugins", "quickadd", "data.json");
    await fs.mkdir(path.dirname(pluginDataPath), { recursive: true });
    await fs.writeFile(pluginDataPath, '{\n  "enabled": false\n}\n', "utf8");

    const client = createFakeClient(vaultRoot);
    const plugin = client.plugin("quickadd");

    await expect(
      plugin.updateDataAndReload<{ enabled: boolean }>((draft) => {
        draft.enabled = true;
      }),
    ).resolves.toEqual({ enabled: true });
    await expect(plugin.data<{ enabled: boolean }>().read()).resolves.toEqual({ enabled: true });
  });

  test("withPatchedData restores original data even when the callback fails", async () => {
    const vaultRoot = await createVaultRoot();
    const pluginDataPath = path.join(vaultRoot, ".obsidian", "plugins", "quickadd", "data.json");
    await fs.mkdir(path.dirname(pluginDataPath), { recursive: true });
    await fs.writeFile(pluginDataPath, '{\n  "count": 1\n}\n', "utf8");

    const client = createFakeClient(vaultRoot);
    const plugin = client.plugin("quickadd");

    await expect(
      plugin.withPatchedData<{ count: number }>(
        (draft) => {
          draft.count = 9;
        },
        async () => {
          throw new Error("boom");
        },
      ),
    ).rejects.toThrow("boom");

    await expect(plugin.data<{ count: number }>().read()).resolves.toEqual({ count: 1 });
  });

  test("withPatchedData reloads enabled plugins when patching and restoring", async () => {
    const vaultRoot = await createVaultRoot();
    const pluginDataPath = path.join(vaultRoot, ".obsidian", "plugins", "quickadd", "data.json");
    await fs.mkdir(path.dirname(pluginDataPath), { recursive: true });
    await fs.writeFile(pluginDataPath, '{\n  "count": 1\n}\n', "utf8");

    const transport = vi.fn<CommandTransport>().mockImplementation(async (request) => {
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
        return createExecResult(request.bin, request.argv, "enabled\ttrue\n");
      }

      if (command === "plugin:reload") {
        return createExecResult(request.bin, request.argv, "");
      }

      if (command === "eval") {
        return createExecResult(
          request.bin,
          request.argv,
          `${frameEvalPayload(String(args.code ?? ""), JSON.stringify({ ok: true, value: true }))}\n`,
        );
      }

      throw new Error(`Unhandled transport request: ${request.argv.join(" ")}`);
    });

    const client = createObsidianClient({
      transport,
      vault: "dev",
    });
    const plugin = client.plugin("quickadd");

    await expect(
      plugin.withPatchedData<{ count: number }, number>(
        (draft) => {
          draft.count = 3;
        },
        async () => {
          await expect(plugin.data<{ count: number }>().read()).resolves.toEqual({ count: 3 });
          return 3;
        },
      ),
    ).resolves.toBe(3);

    await expect(plugin.data<{ count: number }>().read()).resolves.toEqual({ count: 1 });

    const reloadCalls = transport.mock.calls.filter((call) => call[0].argv[1] === "plugin:reload");
    expect(reloadCalls).toHaveLength(2);
  });

  test("withPatchedData restores original data when reload after patching fails", async () => {
    const vaultRoot = await createVaultRoot();
    const pluginDataPath = path.join(vaultRoot, ".obsidian", "plugins", "quickadd", "data.json");
    await fs.mkdir(path.dirname(pluginDataPath), { recursive: true });
    await fs.writeFile(pluginDataPath, '{\n  "count": 1\n}\n', "utf8");
    let reloadAttempts = 0;

    const transport = vi.fn<CommandTransport>().mockImplementation(async (request) => {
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
        return createExecResult(request.bin, request.argv, "enabled\ttrue\n");
      }

      if (command === "plugin:reload") {
        reloadAttempts += 1;

        if (reloadAttempts === 1) {
          throw new Error("reload failed");
        }

        return createExecResult(request.bin, request.argv, "");
      }

      if (command === "eval") {
        return createExecResult(
          request.bin,
          request.argv,
          `${frameEvalPayload(String(args.code ?? ""), JSON.stringify({ ok: true, value: true }))}\n`,
        );
      }

      throw new Error(`Unhandled transport request: ${request.argv.join(" ")}`);
    });

    const client = createObsidianClient({
      transport,
      vault: "dev",
    });
    const plugin = client.plugin("quickadd");

    await expect(
      plugin.withPatchedData<{ count: number }, number>(
        (draft) => {
          draft.count = 3;
        },
        async () => 3,
      ),
    ).rejects.toThrow("reload failed");

    await expect(plugin.data<{ count: number }>().read()).resolves.toEqual({ count: 1 });
    expect(reloadAttempts).toBe(2);
  });
});

describe("plugin lifecycle under lost CLI replies", () => {
  function createLifecycleFixture(enabled: boolean, defaultExecOptions?: ExecOptions) {
    const app = createFakePluginApp({ enabled, pluginId: "quickadd", vaultRoot: "/tmp/vault" });
    const client = createObsidianClient({
      defaultExecOptions,
      intervalMs: 5,
      timeoutMs: 500,
      transport: app.transport,
      vault: "dev",
    });

    return { app, plugin: client.plugin("quickadd") };
  }

  test("reload enables a plugin that an earlier failure left disabled", async () => {
    const { app, plugin } = createLifecycleFixture(false);

    await plugin.reload({ waitUntilReady: true });

    expect(app.isEnabled()).toBe(true);
  });

  test("disable resolves only after Obsidian saved the plugin list to disk", async () => {
    const { app, plugin } = createLifecycleFixture(true);

    await plugin.disable();

    expect(app.isEnabled()).toBe(false);
    expect(app.isEnabledOnDisk(), "community-plugins.json still lists the disabled plugin").toBe(
      false,
    );
  });

  test("enable resolves only after Obsidian saved the plugin list to disk", async () => {
    const { app, plugin } = createLifecycleFixture(false);

    await plugin.enable();

    expect(app.isEnabled()).toBe(true);
    expect(app.isEnabledOnDisk(), "community-plugins.json does not list the enabled plugin").toBe(
      true,
    );
  });

  test.each([
    { action: "disable", enabled: true },
    { action: "enable", enabled: false },
  ] as const)(
    "$action waits for a plugin-list write that is already in flight",
    async ({ action, enabled }) => {
      const { app, plugin } = createLifecycleFixture(enabled);
      // The save timer fires right after the toggle, so the write is already in
      // the adapter queue, with nothing left for `requestSaveConfig.run()`.
      app.slowWrites(300);

      await plugin[action]();

      expect(
        app.isEnabledOnDisk(),
        `${action} resolved while community-plugins.json was still being written`,
      ).toBe(!enabled);
    },
  );

  test("disable succeeds when Obsidian disabled the plugin but the reply was lost", async () => {
    const { app, plugin } = createLifecycleFixture(true);
    app.failNext("plugin:disable", "lose-reply");

    await plugin.disable();

    expect(app.isEnabled()).toBe(false);
  });

  test("enable resends when the first request never reached Obsidian", async () => {
    const { app, plugin } = createLifecycleFixture(false);
    app.failNext("plugin:enable", "lose-request");

    await plugin.enable();

    expect(app.isEnabled()).toBe(true);
  });

  test("enable succeeds when Obsidian enabled the plugin but the reply was lost", async () => {
    const { app, plugin } = createLifecycleFixture(false);
    app.failNext("plugin:enable", "lose-reply");

    await plugin.enable();

    expect(app.isEnabled()).toBe(true);
    expect(app.calls.filter((call) => call.startsWith("plugin:enable"))).toEqual([
      "plugin:enable -> Enabled: quickadd",
    ]);
  });

  test("enable does not resend while Obsidian reports the first one still running", async () => {
    const { app, plugin } = createLifecycleFixture(false);
    app.failNext("plugin:enable", "still-pending");

    await expect(plugin.enable()).rejects.toThrow("still running");

    expect(app.calls.filter((call) => call.startsWith("plugin:enable"))).toEqual([
      "plugin:enable -> (still running)",
    ]);
  });

  test("enable throws when Obsidian refuses it, without resending", async () => {
    const { app, plugin } = createLifecycleFixture(false);
    app.failNext("plugin:enable", "refuse");

    await expect(plugin.enable()).rejects.toBeInstanceOf(ObsidianCommandError);

    expect(app.calls.filter((call) => call.startsWith("plugin:enable"))).toEqual([
      "plugin:enable -> Error: Failed to enable: quickadd",
    ]);
  });

  test("enable resends after an unanswered send even when nonzero exits are allowed", async () => {
    const { app, plugin } = createLifecycleFixture(false, { allowNonZeroExit: true });
    app.failNext("plugin:enable", "connect-fail");

    await plugin.enable();

    expect(app.isEnabled()).toBe(true);
    expect(app.calls.filter((call) => call.startsWith("plugin:enable"))).toEqual([
      "plugin:enable -> (exit 1)",
      "plugin:enable -> Enabled: quickadd",
    ]);
  });

  test("enable gives up after a resend also goes unanswered", async () => {
    const { app, plugin } = createLifecycleFixture(false);
    app.failNext("plugin:enable", "lose-request", "lose-request");

    await expect(plugin.enable()).rejects.toBeInstanceOf(ObsidianCommandTimeoutError);

    expect(app.isEnabled()).toBe(false);
    expect(app.calls.filter((call) => call.startsWith("plugin:enable"))).toHaveLength(2);
  });

  test("reload throws when Obsidian fails to reload an enabled plugin", async () => {
    const { app, plugin } = createLifecycleFixture(true);
    app.failNext("plugin:reload", "refuse");

    const error = await plugin.reload().catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(ObsidianCommandError);
    expect((error as Error).message).toBe(
      'Obsidian answered plugin:reload for plugin "quickadd" with "Error: Failed to reload: quickadd".',
    );
  });
});

async function createVaultRoot(): Promise<string> {
  return createTrackedTempDir(tempDirectories, "obsidian-e2e-plugin-");
}

function createFakeClient(vaultRoot: string) {
  return createStubObsidianClient({
    readFileForRestore: (filePath) => fs.readFile(filePath, "utf8"),
    vaultRoot,
  });
}
