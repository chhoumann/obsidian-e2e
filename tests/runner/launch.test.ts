import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { afterEach, describe, expect, test, vi } from "vite-plus/test";

import { DISPATCH_COMMAND, createDispatchState } from "../../src/core/dispatch";
import { ObsidianCommandDispatchError, ObsidianCommandTimeoutError } from "../../src/core/errors";
import type { CommandTransport } from "../../src/core/types";
import { createExecResult, frameEvalPayload } from "../helpers/create-exec-result";

import { linuxCliSocket } from "../helpers/cli-socket";
import { cleanupTempDirectories, createTempDir } from "../helpers/create-temp-dir";
import { installXvfbStandIns } from "../helpers/fake-xvfb";
import type {
  ExecFileFn,
  ExecFileResult,
  ExecFileRunOptions,
  InstanceReadyTarget,
  LaunchTarget,
  SpawnDetachedFn,
  VaultExecTarget,
} from "../../src/runner/launch";
import {
  cliSocketExists,
  cliSocketPath,
  execObsidian,
  isInstanceReady,
  isInstanceWarm,
  launchObsidianInstance,
  reloadPlugin,
  trustVaultAndVerifyPlugin,
  waitForInstanceReady,
} from "../../src/runner/launch";
import type { ReadyProbe } from "../../src/runner/types";

const tempDirectories: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanupTempDirectories(tempDirectories);
});

interface ExecCall {
  file: string;
  args: string[];
  options: ExecFileRunOptions | undefined;
}

/** A recording fake `execFile`; the handler produces the result per call. */
function makeExec(handler: (call: ExecCall) => ExecFileResult | Promise<ExecFileResult>): {
  execFile: ExecFileFn;
  calls: ExecCall[];
} {
  const calls: ExecCall[] = [];
  const execFile: ExecFileFn = async (file, args, options) => {
    const call: ExecCall = { file, args: [...args], options };
    calls.push(call);
    return handler(call);
  };
  return { execFile, calls };
}

const ok = (stdout: string): ExecFileResult => ({ stdout, stderr: "" });

const vaultTarget: InstanceReadyTarget = {
  obsidianBin: "obsidian",
  obsidianHome: "/tmp/profile/home",
  vaultName: "quickadd-worktree-a",
  vaultPath: "/tmp/vaults/quickadd-worktree-a",
};

describe("execObsidian", () => {
  test("runs the CLI binary against the isolated HOME", async () => {
    const { execFile, calls } = makeExec(() => ok("hi"));
    const result = await execObsidian(vaultTarget, ["vault=v", "eval", "code=1"], { execFile });

    expect(result.stdout).toBe("hi");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.file).toBe("obsidian");
    expect(calls[0]?.args).toEqual(["vault=v", "eval", "code=1"]);
    expect(calls[0]?.options?.env?.HOME).toBe("/tmp/profile/home");
  });

  test("on Linux the CLI reaches the private socket even with XDG_RUNTIME_DIR set", async () => {
    vi.stubEnv("XDG_RUNTIME_DIR", "/run/user/1000");
    const { execFile, calls } = makeExec(() => ok(""));

    await execObsidian(vaultTarget, ["vault=v", "eval", "code=1"], {
      execFile,
      platform: "linux",
    });

    expect(linuxCliSocket(calls[0]?.options?.env)).toBe(cliSocketPath(vaultTarget));
  });
});

async function createProfileRoot(): Promise<string> {
  // Keep the Linux CLI socket within 107 bytes regardless of the host's TMPDIR.
  const root = await fs.mkdtemp("/tmp/obsidian profile-");
  tempDirectories.push(root);
  return root;
}

async function makeLaunchTarget(obsidianApp: string): Promise<LaunchTarget> {
  const profileRoot = await createProfileRoot();
  const instancePath = path.join(profileRoot, "instance");
  return {
    obsidianApp,
    obsidianHome: path.join(instancePath, "home"),
    userDataPath: path.join(instancePath, "home", "Library", "Application Support", "obsidian"),
    profileRoot,
    instancePath,
  };
}

describe("launchObsidianInstance", () => {
  test("opens Obsidian backgrounded with the isolated HOME and user-data-dir", async () => {
    const target = await makeLaunchTarget("Obsidian");
    const { execFile, calls } = makeExec(() => ok(""));

    await launchObsidianInstance(target, { execFile, platform: "darwin", env: {} });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.file).toBe("/usr/bin/open");
    expect(calls[0]?.args).toEqual([
      "-n",
      "-g",
      "-a",
      "Obsidian",
      "--env",
      `HOME=${target.obsidianHome}`,
      "--args",
      `--user-data-dir=${target.userDataPath}`,
      "--password-store=basic",
      "--mute-audio",
      "--use-mock-keychain",
    ]);
    expect(calls[0]?.options?.env?.HOME).toBe(target.obsidianHome);
  });

  test("on Linux without a display, spawns the executable detached on a private display", async () => {
    const standIns = await installXvfbStandIns();
    vi.stubEnv("PATH", standIns.path);
    vi.stubEnv("DISPLAY", "");
    vi.stubEnv("WAYLAND_DISPLAY", "wayland-0");
    vi.stubEnv("XDG_RUNTIME_DIR", "/run/user/1000");
    vi.stubEnv("XDG_CONFIG_HOME", "/home/user/.config");
    const app = path.join(await createTempDir(tempDirectories, "obsidian-install-"), "obsidian");
    await fs.writeFile(app, "", { mode: 0o755 });
    const target = await makeLaunchTarget(app);
    const { execFile, calls } = makeExec(() => ok(""));
    const spawned: {
      file: string;
      args: readonly string[];
      env: NodeJS.ProcessEnv;
    }[] = [];
    const logPaths: string[] = [];
    const spawnDetached: SpawnDetachedFn = async (file, args, { env, logPath }) => {
      spawned.push({ file, args, env });
      logPaths.push(logPath);
    };

    await launchObsidianInstance(target, { execFile, spawnDetached, platform: "linux" });

    expect(calls).toEqual([]);
    expect(spawned).toHaveLength(1);
    const [display] = await standIns.displays();
    expect(display?.args).toEqual([
      "-displayfd",
      "3",
      "-auth",
      path.join(target.instancePath, "Xauthority"),
      "-screen",
      "0",
      "3840x3200x24",
      "-nolisten",
      "tcp",
    ]);
    expect(spawned[0]?.env.DISPLAY).toBe(display?.name);
    expect(spawned[0]?.env.XAUTHORITY).toBe(path.join(target.instancePath, "Xauthority"));
    expect(spawned[0]?.file).toBe("/bin/sh");
    expect(spawned[0]?.args).toEqual([
      "-c",
      expect.any(String),
      "sh",
      String(display?.pid),
      app,
      "--no-sandbox",
      "--remote-debugging-port=0",
      `--user-data-dir=${target.userDataPath}`,
      "--password-store=basic",
      "--mute-audio",
      "--disable-dev-shm-usage",
    ]);
    expect(spawned[0]?.env.HOME).toBe(target.obsidianHome);
    expect(spawned[0]?.env.WAYLAND_DISPLAY).toBeUndefined();
    expect(linuxCliSocket(spawned[0]?.env)).toBe(cliSocketPath(target));
    const { XDG_CONFIG_HOME, HOME } = spawned[0]?.env ?? {};
    expect(path.join(XDG_CONFIG_HOME || path.join(HOME ?? "", ".config"), "obsidian")).toBe(
      target.userDataPath,
    );
    expect(process.env.XDG_CONFIG_HOME).toBe("/home/user/.config");
    expect(logPaths).toEqual([path.join(target.instancePath, "obsidian.log")]);
  });

  test.each([
    [0, null, undefined],
    [1, null, /^Obsidian exited with code 1 .+ :7\. Check that DISPLAY .+ Logs: /],
    [null, "SIGSEGV", /^Obsidian was killed by SIGSEGV while starting on the display :7\. Logs: /],
  ] as const)(
    "on an existing display, Obsidian ending with code %s and signal %s aborts the start with %s",
    async (code, killedBy, message) => {
      const app = path.join(await createTempDir(tempDirectories, "obsidian-install-"), "obsidian");
      await fs.writeFile(app, "", { mode: 0o755 });
      const spawnDetached: SpawnDetachedFn = async (_file, _args, { onExit }) =>
        onExit?.(code, killedBy);

      const lost = await launchObsidianInstance(await makeLaunchTarget(app), {
        env: { DISPLAY: ":7" },
        platform: "linux",
        spawnDetached,
      });

      expect(lost?.aborted).toBe(message !== undefined);
      if (message) expect(lost?.reason).toHaveProperty("message", expect.stringMatching(message));
    },
  );

  test("on Linux an appName that is not an executable file fails before spawning", async () => {
    const dir = await createTempDir(tempDirectories, "obsidian-install-");
    const plainFile = path.join(dir, "obsidian");
    await fs.writeFile(plainFile, "", { mode: 0o644 });
    let spawned = 0;
    const spawnDetached: SpawnDetachedFn = async () => {
      spawned += 1;
    };

    for (const app of [path.join(dir, "missing"), dir, plainFile]) {
      const target = await makeLaunchTarget(app);
      await expect(
        launchObsidianInstance(target, { spawnDetached, platform: "linux" }),
      ).rejects.toThrow(`"${app}" is not an executable file`);
    }
    expect(spawned).toBe(0);
  });

  test("on Linux a CLI socket path over 107 bytes fails before spawning", async () => {
    const app = path.join(await createTempDir(tempDirectories, "obsidian-install-"), "obsidian");
    await fs.writeFile(app, "", { mode: 0o755 });
    vi.stubEnv("DISPLAY", ":0");
    const spawned: string[] = [];
    const spawnDetached: SpawnDetachedFn = async (file) => {
      spawned.push(file);
    };
    const launchWithHome = async (obsidianHome: string) =>
      launchObsidianInstance(
        { ...(await makeLaunchTarget(app)), obsidianHome },
        { spawnDetached, platform: "linux" },
      );
    const maxHomeBytes = 107 - Buffer.byteLength("/.obsidian-cli.sock");
    const multibyteHome = `/é${"a".repeat(maxHomeBytes - 2)}`;
    expect(cliSocketPath({ obsidianHome: multibyteHome })).toHaveLength(107);

    await launchWithHome(`/${"a".repeat(maxHomeBytes - 1)}`);
    expect(spawned).toHaveLength(1);
    const tooLong = /is 108 bytes, but Linux allows at most 107\. Shorten profileRoot/;
    await expect(launchWithHome(`/${"a".repeat(maxHomeBytes)}`)).rejects.toThrow(tooLong);
    await expect(launchWithHome(multibyteHome)).rejects.toThrow(tooLong);
    expect(spawned).toHaveLength(1);
  });
});

describe("cliSocketExists", () => {
  test("delegates to the injected socket probe on the .obsidian-cli.sock path", async () => {
    const seen: string[] = [];
    const present = await cliSocketExists(vaultTarget, {
      socketExists: async (socketPath) => {
        seen.push(socketPath);
        return true;
      },
    });
    expect(present).toBe(true);
    expect(seen).toEqual([cliSocketPath(vaultTarget)]);
    expect(cliSocketPath(vaultTarget)).toBe("/tmp/profile/home/.obsidian-cli.sock");
  });
});

describe("isInstanceReady", () => {
  test("returns false WITHOUT probing when the socket is absent (double-launch guard)", async () => {
    const { execFile, calls } = makeExec(() => {
      throw new Error("must not probe a cold HOME");
    });

    const ready = await isInstanceReady(vaultTarget, {
      execFile,
      socketExists: async () => false,
    });

    expect(ready).toBe(false);
    // The regression this pins: a cold probe would auto-launch a competing instance.
    expect(calls).toHaveLength(0);
  });

  test("probes and matches the resolved vault path when the socket exists", async () => {
    const { execFile, calls } = makeExec(() => ok(`${vaultTarget.vaultPath}\n`));

    const ready = await isInstanceReady(vaultTarget, {
      execFile,
      socketExists: async () => true,
    });

    expect(ready).toBe(true);
    expect(calls[0]?.args).toEqual([`vault=${vaultTarget.vaultName}`, "vault", "info=path"]);
  });

  test("returns false when the running instance serves a different vault", async () => {
    const { execFile } = makeExec(() => ok("/tmp/other-vault\n"));
    const ready = await isInstanceReady(vaultTarget, { execFile, socketExists: async () => true });
    expect(ready).toBe(false);
  });
});

test("the bring-up goes on when the running instance does not have the vault open", async () => {
  const { execFile } = makeExec(() => ok("Vault not found.\n"));
  const warm = await isInstanceWarm(vaultTarget, { execFile, socketExists: async () => true });
  expect(warm).toBe(false);
});

describe("waitForInstanceReady", () => {
  test("waits for the socket before probing, then returns the resolved path", async () => {
    let clock = 0;
    let socketReady = false;
    const { execFile, calls } = makeExec(() => ok(`${vaultTarget.vaultPath}\n`));

    const resolved = await waitForInstanceReady(vaultTarget, {
      execFile,
      socketExists: async () => socketReady,
      now: () => clock,
      // The first wait advances the clock and brings the socket up.
      sleep: async (ms) => {
        clock += ms;
        socketReady = true;
      },
      timeoutMs: 5_000,
      intervalMs: 500,
    });

    expect(resolved).toBe(path.resolve(vaultTarget.vaultPath));
    // No probe was issued during the socket-absent iteration.
    expect(calls).toHaveLength(1);
  });

  test("throws after the deadline when readiness never resolves", async () => {
    let clock = 0;
    const { execFile } = makeExec(() => ok("/tmp/other-vault\n"));

    await expect(
      waitForInstanceReady(vaultTarget, {
        execFile,
        socketExists: async () => true,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        timeoutMs: 1_000,
        intervalMs: 500,
      }),
    ).rejects.toThrow(/did not become ready/);
  });
});

describe("reloadPlugin", () => {
  test("issues plugin:reload with the plugin id", async () => {
    const target: VaultExecTarget = {
      obsidianBin: "obsidian",
      obsidianHome: "/tmp/home",
      vaultName: "quickadd-worktree-a",
    };
    const { execFile, calls } = makeExec(() => ok(""));

    await reloadPlugin(target, "quickadd", { execFile });

    expect(calls[0]?.args).toEqual(["vault=quickadd-worktree-a", "plugin:reload", "id=quickadd"]);
  });
});

describe("trustVaultAndVerifyPlugin", () => {
  const target: VaultExecTarget = {
    obsidianBin: "obsidian",
    obsidianHome: "/tmp/home",
    vaultName: "quickadd-worktree-a",
  };
  const fast = { now: () => 0, sleep: async () => {}, timeoutMs: 5_000, intervalMs: 100 };

  /** Like {@link makeExec}, past the save that comes first (see app-config.test.ts). */
  function makeTrustExec(handler: (call: ExecCall) => ExecFileResult) {
    const { execFile, calls } = makeExec(handler);
    const answerSave: ExecFileFn = async (file, args, options) =>
      args[2]?.includes("saveConfig()") ? ok("=> true") : execFile(file, args, options);
    return { calls, execFile: answerSave };
  }

  test("disables Restricted Mode then confirms an eval probe (=> true)", async () => {
    const evalProbe: ReadyProbe = {
      kind: "eval",
      code: 'Boolean(app.plugins.plugins["quickadd"])',
      match: "=> true",
    };
    const { execFile, calls } = makeTrustExec((call) =>
      call.args.includes("plugins:restrict") ? ok("") : ok("Boolean(...) => true"),
    );

    await expect(trustVaultAndVerifyPlugin(target, evalProbe, { execFile, ...fast })).resolves.toBe(
      true,
    );
    expect(calls[0]?.args).toEqual(["vault=quickadd-worktree-a", "plugins:restrict", "off"]);
    expect(calls[1]?.args).toEqual([
      "vault=quickadd-worktree-a",
      "eval",
      'code=Boolean(app.plugins.plugins["quickadd"])',
    ]);
  });

  test("confirms a command probe against its own match string", async () => {
    const commandProbe: ReadyProbe = {
      kind: "command",
      args: ["quickadd:list"],
      match: '"ok":true',
    };
    const { execFile, calls } = makeTrustExec((call) =>
      call.args.includes("plugins:restrict") ? ok("") : ok('{"ok":true}'),
    );

    await expect(
      trustVaultAndVerifyPlugin(target, commandProbe, { execFile, ...fast }),
    ).resolves.toBe(true);
    expect(calls[1]?.args).toEqual(["vault=quickadd-worktree-a", "quickadd:list"]);
  });

  test("waits for a renderer created after a reloading Restricted Mode toggle", async () => {
    const probe: ReadyProbe = { kind: "command", args: ["quickadd:list"], match: '"ok":true' };
    // The last reply echoes the expression, as some CLI builds do.
    const reloadReplies = ['Error: Command "eval" not found.', "=> false", "cond => true"];
    const { execFile, calls } = makeTrustExec((call) => {
      if (call.args.includes("plugins:restrict")) {
        return ok("Restricted mode disabled. Reloading...");
      }
      if (call.args[1] === "eval") return ok(reloadReplies.shift() ?? "");
      return ok('{"ok":true}');
    });

    await expect(trustVaultAndVerifyPlugin(target, probe, { execFile, ...fast })).resolves.toBe(
      true,
    );
    const steps = calls.map((call) => call.args[1]);
    expect(steps).toEqual(["plugins:restrict", "eval", "eval", "eval", "quickadd:list"]);
    expect(calls[1]?.args[2]).toMatch(
      /^code=performance\.timeOrigin > \d+ && app\.workspace\.layoutReady$/,
    );
  });

  test("throws after the deadline when the probe never matches", async () => {
    let clock = 0;
    const probe: ReadyProbe = { kind: "eval", code: "x", match: "=> true" };
    const { execFile } = makeTrustExec((call) =>
      call.args.includes("plugins:restrict") ? ok("") : ok("=> false"),
    );

    await expect(
      trustVaultAndVerifyPlugin(target, probe, {
        execFile,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        timeoutMs: 1_000,
        intervalMs: 500,
      }),
    ).rejects.toThrow(/did not become available/);
  });

  test("bounds every probe timeout by the remaining overall deadline budget", async () => {
    let clock = 0;
    const probeTimeouts: Array<number | undefined> = [];
    const probe: ReadyProbe = { kind: "eval", code: "x", match: "=> true" };
    const { execFile } = makeTrustExec((call) => {
      if (call.args.includes("plugins:restrict")) {
        clock += 600;
        return ok("");
      }
      probeTimeouts.push(call.options?.timeout);
      clock += 200;
      return ok("=> false");
    });

    await expect(
      trustVaultAndVerifyPlugin(target, probe, {
        execFile,
        intervalMs: 100,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        timeoutMs: 1_000,
      }),
    ).rejects.toThrow(/did not become available/);

    // 1000ms total - 600ms spent in plugins:restrict => 400ms first probe, then 100ms remaining.
    expect(probeTimeouts).toEqual([400, 100]);
  });
});

describe("runner CLI bounded timeouts and recoverable dispatch", () => {
  test("aborts a hanging runner CLI child process within its timeout instead of hanging forever", async () => {
    const dir = await createTempDir(tempDirectories, "hanging-cli-");
    const hangingBin = path.join(dir, "hang-cli");
    await fs.writeFile(hangingBin, `#!${process.execPath}\nsetInterval(() => {}, 10_000);\n`, {
      mode: 0o755,
    });

    const target: VaultExecTarget = {
      obsidianBin: hangingBin,
      obsidianHome: path.join(dir, "home"),
      vaultName: "hang-vault",
    };

    const startedAt = Date.now();
    await expect(
      execObsidian(target, ["--version"], undefined, { timeout: 150 }),
    ).rejects.toBeInstanceOf(ObsidianCommandTimeoutError);
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  test("reloadPlugin aborts a hanging CLI process when timeoutMs expires", async () => {
    const dir = await createTempDir(tempDirectories, "hanging-reload-");
    const hangingBin = path.join(dir, "hang-obsidian");
    await fs.writeFile(hangingBin, `#!${process.execPath}\nsetInterval(() => {}, 10_000);\n`, {
      mode: 0o755,
    });

    const target: VaultExecTarget = {
      obsidianBin: hangingBin,
      obsidianHome: path.join(dir, "home"),
      vaultName: "hang-vault",
    };

    const startedAt = Date.now();
    const error = await reloadPlugin(target, "quickadd", { timeoutMs: 250 }).catch((e) => e);
    expect(error).toBeInstanceOf(ObsidianCommandDispatchError);
    expect((error as ObsidianCommandDispatchError).reason).toBe("undelivered");
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  test("reloadPlugin recovers from a lost CLI reply via core/dispatch", async () => {
    const target: VaultExecTarget = {
      obsidianBin: "obsidian",
      obsidianHome: "/tmp/home",
      vaultName: "quickadd-worktree-a",
    };
    const installId = "runner-gen-1";
    let dispatchedNonce: string | null = null;
    let reloadExecutions = 0;

    const transport: CommandTransport = async (request) => {
      const [, command, ...rest] = request.argv;
      const codeArg = rest.find((token) => token.startsWith("code="))?.slice("code=".length);
      const payloadArg = rest
        .find((token) => token.startsWith("payload="))
        ?.slice("payload=".length);

      if (command === "eval" && codeArg) {
        if (codeArg.includes("window.handleCli=")) {
          return createExecResult(
            request.bin,
            request.argv,
            `${frameEvalPayload(codeArg, JSON.stringify({ ok: true, value: { installId } }))}\n`,
          );
        }
      }

      if (command === "__obsidian-e2e:poll" && rest[0] === `nonce=${dispatchedNonce}`) {
        return createExecResult(
          request.bin,
          request.argv,
          `${JSON.stringify({ installId, reply: "Reloaded", state: "done" })}\n`,
        );
      }

      if (command === DISPATCH_COMMAND && payloadArg) {
        const payload = JSON.parse(payloadArg) as { argv: string[]; nonce: string };
        expect(payload.argv).toEqual(["plugin:reload", "id=quickadd"]);
        dispatchedNonce = payload.nonce;
        reloadExecutions += 1;
        // Simulate a lost reply after in-app execution succeeded.
        throw new ObsidianCommandTimeoutError(request.bin, request.argv, request.timeoutMs ?? 0);
      }

      throw new Error(`Unexpected transport call: ${request.argv.join(" ")}`);
    };

    await expect(
      reloadPlugin(target, "quickadd", {
        dispatchState: createDispatchState(),
        recoverable: true,
        timeoutMs: 2_000,
        transport,
      }),
    ).resolves.toBeUndefined();

    // Executed once in-app and recovered by polling the registry instead of re-running.
    expect(reloadExecutions).toBe(1);
  });

  test("waitForInstanceReady clamps each probe timeout to remaining deadline budget", async () => {
    let clock = 0;
    const timeouts: Array<number | undefined> = [];
    const { execFile } = makeExec((call) => {
      timeouts.push(call.options?.timeout);
      clock += 400;
      return ok("/tmp/other-vault\n");
    });

    await expect(
      waitForInstanceReady(vaultTarget, {
        execFile,
        intervalMs: 200,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        socketExists: async () => true,
        timeoutMs: 1_000,
      }),
    ).rejects.toThrow(/did not become ready/);

    expect(timeouts).toEqual([1_000, 400]);
  });
});
