import {
  ObsidianCommandDispatchError,
  ObsidianCommandError,
  ObsidianCommandTimeoutError,
} from "../../src/core/errors";
import type { CommandTransport } from "../../src/core/types";
import { setTimeout as sleep } from "node:timers/promises";

import { createExecResult } from "./create-exec-result";
import { evalInApp } from "./eval-in-app";

export type CommandFault =
  | "connect-fail"
  | "lose-reply"
  | "lose-request"
  | "refuse"
  | "still-pending";

export interface FakePluginApp {
  readonly calls: string[];
  failNext(command: string, ...faults: CommandFault[]): void;
  /**
   * From now on a requested save fires its timer at once, and its write takes
   * `ms` to reach disk, like a slow disk.
   */
  slowWrites(ms: number): void;
  isEnabled(): boolean;
  /** The enabled state saved to `community-plugins.json`, which trails `isEnabled()`. */
  isEnabledOnDisk(): boolean;
  transport: CommandTransport;
}

/**
 * A transport faithful to Obsidian 1.13's community plugin CLI handlers: a
 * toggle that is already in effect, or a reload of a disabled plugin, is
 * answered with an `Error: ...` reply on a zero exit code. Like Obsidian
 * 1.13-1.15, a toggle only requests a debounced save of `community-plugins.json`,
 * and every write and `exists()` runs in order through one adapter queue. The
 * save timer never fires on its own unless {@link FakePluginApp.slowWrites} is
 * on; `requestSaveConfig.run()` saves a pending request. `eval` code runs for
 * real against a stand-in `app`.
 */
export function createFakePluginApp(options: {
  enabled?: boolean;
  pluginId: string;
  vaultRoot: string;
}): FakePluginApp {
  const { pluginId, vaultRoot } = options;
  let enabled = options.enabled ?? true;
  let enabledOnDisk = enabled;
  let savePending = false;
  let writeDelayMs: number | null = null;
  let adapterQueue = Promise.resolve();
  const calls: string[] = [];
  const enqueue = (operation: () => Promise<void> | void) => {
    adapterQueue = adapterQueue.then(operation);
    return adapterQueue;
  };
  // saveConfig snapshots the enabled list, then queues the write.
  const saveConfig = () => {
    const snapshot = enabled;
    return enqueue(async () => {
      if (writeDelayMs !== null) await sleep(writeDelayMs);
      enabledOnDisk = snapshot;
    });
  };
  const requestSave = () => {
    if (writeDelayMs !== null) {
      void saveConfig();
      return;
    }
    savePending = true;
  };
  const app = {
    internalPlugins: { requestSaveConfig: { run: () => undefined } },
    plugins: {
      enabledPlugins: { has: (id: string) => enabled && id === pluginId },
      get plugins() {
        return enabled ? { [pluginId]: {} } : {};
      },
      requestSaveConfig: {
        run: () => {
          if (!savePending) return undefined;
          savePending = false;
          return saveConfig();
        },
      },
    },
    vault: {
      adapter: { exists: () => enqueue(() => {}).then(() => true) },
      configDir: ".obsidian",
    },
  };

  const faults = new Map<string, CommandFault[]>();

  function run(command: string, args: Record<string, string>): string {
    switch (command) {
      case "vault":
        return vaultRoot;
      case "plugin":
        return `id\t${pluginId}\nenabled\t${enabled}`;
      case "plugin:enable":
        if (enabled) return `Error: Plugin "${pluginId}" is already enabled.`;
        enabled = true;
        requestSave();
        return `Enabled: ${pluginId}`;
      case "plugin:disable":
        if (!enabled) return `Error: Plugin "${pluginId}" is already disabled.`;
        enabled = false;
        requestSave();
        return `Disabled: ${pluginId}`;
      case "plugin:reload":
        return enabled ? `Reloaded: ${pluginId}` : `Error: Plugin "${pluginId}" is not enabled.`;
      case "eval":
        return evalInApp(args.code ?? "", app);
      default:
        throw new Error(`Unhandled fake command: ${command}`);
    }
  }

  const transport: CommandTransport = async (request) => {
    const [, command = "", ...rest] = request.argv;
    const args = Object.fromEntries(
      rest
        .filter((entry) => entry.includes("="))
        .map((entry) => {
          const [key, ...value] = entry.split("=");
          return [key, value.join("=")];
        }),
    );
    const fault = faults.get(command)?.shift();
    const lost = () => new ObsidianCommandTimeoutError(request.bin, request.argv, 0);

    if (fault === "connect-fail") {
      calls.push(`${command} -> (exit 1)`);
      const result = { ...createExecResult(request.bin, request.argv, ""), exitCode: 1 };

      if (!request.allowNonZeroExit) {
        throw new ObsidianCommandError("Obsidian command failed with exit code 1", result);
      }

      return result;
    }

    if (fault === "lose-request") {
      calls.push(`${command} -> (request lost)`);
      throw lost();
    }

    if (fault === "still-pending") {
      calls.push(`${command} -> (still running)`);
      throw new ObsidianCommandDispatchError(
        "still running",
        "still-pending",
        "nonce",
        request.argv,
      );
    }

    const reply =
      fault === "refuse"
        ? `Error: Failed to ${command.replace("plugin:", "")}: ${pluginId}`
        : run(command, args);
    calls.push(`${command} -> ${reply.split("\n")[0]}`);

    if (fault === "lose-reply") {
      throw lost();
    }

    return createExecResult(request.bin, request.argv, `${reply}\n`);
  };

  return {
    calls,
    failNext(command, ...nextFaults) {
      faults.set(command, [...(faults.get(command) ?? []), ...nextFaults]);
    },
    isEnabled: () => enabled,
    isEnabledOnDisk: () => enabledOnDisk,
    slowWrites(ms) {
      writeDelayMs = ms;
    },
    transport,
  };
}
