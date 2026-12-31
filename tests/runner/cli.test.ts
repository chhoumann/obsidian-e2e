import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, test } from "vite-plus/test";

import { InstanceLostError } from "../../src/core/errors";
import { resolveRunnerConfig } from "../../src/runner/config";
import { ensureObsidianInstance, type EnsureResult } from "../../src/runner/ensure";
import {
  type ChildProcessLike,
  type CliDependencies,
  type SpawnFn,
  obsidianCommandArgs,
  obsidianEnv,
  runObsidianE2ECli,
  spawnObsidian,
} from "../../src/runner/cli";
import { slugify } from "../../src/runner/fs-utils";
import { stableInstanceId } from "../../src/runner/instance";
import type { InstanceOptions, ResolvedRunnerConfig } from "../../src/runner/types";
import { linuxCliSocket } from "../helpers/cli-socket";
import { cleanupTempDirectories, createTempDir } from "../helpers/create-temp-dir";

const tempDirectories: string[] = [];

afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

interface Streams {
  out: string[];
  err: string[];
}

function makeStreams(): {
  streams: Streams;
  stdout: (t: string) => void;
  stderr: (t: string) => void;
} {
  const streams: Streams = { out: [], err: [] };
  return {
    streams,
    stdout: (text) => streams.out.push(text),
    stderr: (text) => streams.err.push(text),
  };
}

const stubEnsure = async (
  options: InstanceOptions,
  config: ResolvedRunnerConfig,
): Promise<EnsureResult> => ({
  provision: {
    pluginPath: `${options.vaultPath}/.obsidian/plugins/${config.pluginId}`,
    vaultName: options.vaultName,
    vaultPath: options.vaultPath,
    worktreePath: options.worktreePath,
  },
  launched: true,
  reused: false,
  appVersion: "1.13.0",
  minAppVersion: "1.0.0",
});

/** A fake spawn whose child fires `close` with the configured `(code, signal)`. */
function makeSpawn(
  close: { code: number | null; signal: NodeJS.Signals | null },
  record?: (file: string, args: string[]) => void,
): SpawnFn {
  return (file, args) => {
    record?.(file, [...args]);
    const child: ChildProcessLike = {
      on(event: string, listener: (...cbArgs: never[]) => void) {
        if (event === "close") {
          (listener as (code: number | null, signal: NodeJS.Signals | null) => void)(
            close.code,
            close.signal,
          );
        }
        return child;
      },
    } as ChildProcessLike;
    return child;
  };
}

/** Obsidian answers, but does not serve this vault yet, so `run` still brings it up. */
const answeringExec: CliDependencies["exec"] = {
  platform: "linux",
  socketExists: async () => true,
  execFile: async () => ({ stdout: "Vault not found.\n", stderr: "" }),
};

/** Config loader that ignores the path and returns a resolved config for `raw`. */
function configLoader(raw: Record<string, unknown>): CliDependencies["loadRunnerConfig"] {
  return async () => resolveRunnerConfig(raw);
}

describe("runObsidianE2ECli routing", () => {
  test("no arguments prints top-level help to stdout and returns 0", async () => {
    const { streams, stdout, stderr } = makeStreams();
    const code = await runObsidianE2ECli([], { stdout, stderr });
    expect(code).toBe(0);
    expect(streams.out.join("")).toContain("obsidian-e2e <provision|start|stop|run>");
    expect(streams.err.join("")).toBe("");
  });

  test("an unknown command reports to stderr and returns 1", async () => {
    const { streams, stdout, stderr } = makeStreams();
    const code = await runObsidianE2ECli(["frobnicate"], { stdout, stderr });
    expect(code).toBe(1);
    expect(streams.err.join("")).toContain("Unknown command: frobnicate");
  });

  test("a subcommand --help prints that command's help and never loads config", async () => {
    const { streams, stdout, stderr } = makeStreams();
    let loaded = false;
    const code = await runObsidianE2ECli(["stop", "--help"], {
      stdout,
      stderr,
      loadRunnerConfig: async () => {
        loaded = true;
        return resolveRunnerConfig({ pluginId: "quickadd" });
      },
    });
    expect(code).toBe(0);
    expect(loaded).toBe(false);
    expect(streams.out.join("")).toContain("obsidian-e2e stop");
    expect(streams.out.join("")).toContain("backing worktree is gone");
  });

  test("--config is forwarded to the config loader", async () => {
    const seen: string[] = [];
    const worktree = await createTempDir(tempDirectories, "cli-config-");
    await runObsidianE2ECli(["run", "--config", "/custom/obsidian-e2e.config.mjs"], {
      cwd: worktree,
      stdout: () => {},
      stderr: () => {},
      loadRunnerConfig: async (_worktreePath, configPath) => {
        seen.push(configPath ?? "<none>");
        return resolveRunnerConfig({ pluginId: "quickadd" });
      },
      ensureObsidianInstance: stubEnsure,
      reapOrphanedInstances: async () => ({ scanned: 0, reaped: [] }),
      exec: answeringExec,
      spawn: makeSpawn({ code: 0, signal: null }),
    });
    expect(seen).toEqual(["/custom/obsidian-e2e.config.mjs"]);
  });
});

describe("run command forwarding", () => {
  async function runForward(argv: string[], defaultCommand: string[]): Promise<string[]> {
    const worktree = await createTempDir(tempDirectories, "cli-run-");
    const profileRoot = await createTempDir(tempDirectories, "cli-profile-");
    let captured: string[] = [];
    await runObsidianE2ECli(
      ["run", "--worktree", worktree, "--profile-root", profileRoot, ...argv],
      {
        cwd: worktree,
        stdout: () => {},
        stderr: () => {},
        loadRunnerConfig: configLoader({ pluginId: "quickadd", defaultCommand }),
        ensureObsidianInstance: stubEnsure,
        reapOrphanedInstances: async () => ({ scanned: 0, reaped: [] }),
        exec: answeringExec,
        spawn: makeSpawn({ code: 0, signal: null }, (_file, args) => {
          // Drop the leading `vault=<name>` selector; keep the forwarded command.
          captured = args.slice(1);
        }),
      },
    );
    return captured;
  }

  test("forwards tokens after the first non-option token", async () => {
    expect(await runForward(["eval", "code=1"], ["default:cmd"])).toEqual(["eval", "code=1"]);
  });

  test("forwards option-like args after a bare -- terminator", async () => {
    expect(await runForward(["--", "--version"], ["default:cmd"])).toEqual(["--version"]);
  });

  test("falls back to the config default command when none is forwarded", async () => {
    expect(await runForward([], ["eval", "code=app.vault.getName()"])).toEqual([
      "eval",
      "code=app.vault.getName()",
    ]);
  });

  test("accepts --skip-version-guard and threads it into the bring-up", async () => {
    const worktree = await createTempDir(tempDirectories, "cli-run-guard-");
    const profileRoot = await createTempDir(tempDirectories, "cli-profile-");
    let seen: InstanceOptions | undefined;
    const code = await runObsidianE2ECli(
      ["run", "--worktree", worktree, "--profile-root", profileRoot, "--skip-version-guard"],
      {
        cwd: worktree,
        stdout: () => {},
        stderr: () => {},
        loadRunnerConfig: configLoader({
          pluginId: "quickadd",
          defaultCommand: ["eval", "code=1"],
        }),
        ensureObsidianInstance: async (options, config) => {
          seen = options;
          return stubEnsure(options, config);
        },
        reapOrphanedInstances: async () => ({ scanned: 0, reaped: [] }),
        exec: answeringExec,
        spawn: makeSpawn({ code: 0, signal: null }),
      },
    );
    expect(code).toBe(0);
    expect(seen?.skipVersionGuard).toBe(true);
  });
});

describe("run against a warm instance", () => {
  async function runWarm(
    argv: string[],
    evalReplies: string[] = [],
    plant?: (profileRoot: string, worktree: string) => Promise<void>,
    endsWithCommand = false,
  ) {
    const worktree = await createTempDir(tempDirectories, "cli-run-warm-");
    const profileRoot = await createTempDir(tempDirectories, "cli-profile-");
    await plant?.(profileRoot, worktree);
    const cliCalls: string[][] = [];
    let ensured = 0;
    let guarded = 0;
    let forwarded: string[] = [];
    let listening = true;
    const code = await runObsidianE2ECli(
      ["run", "--worktree", worktree, "--profile-root", profileRoot, ...argv],
      {
        cwd: worktree,
        stdout: () => {},
        stderr: () => {},
        loadRunnerConfig: configLoader({ pluginId: "quickadd" }),
        ensureObsidianInstance: async (options, config) => {
          ensured += 1;
          return stubEnsure(options, config);
        },
        guardWarmInstance: async () => {
          guarded += 1;
        },
        reapOrphanedInstances: async () => ({ scanned: 0, reaped: [] }),
        // The live socket answers `vault info=path` with this worktree's vault.
        exec: {
          socketExists: async () => listening,
          sleep: async () => {},
          execFile: async (_file, args) => {
            cliCalls.push([...args]);
            if (args[1] === "eval") return { stdout: evalReplies.shift() ?? "", stderr: "" };
            const vaultArg = args[0] ?? "";
            const vaultName = vaultArg.slice("vault=".length);
            return { stdout: path.join(worktree, ".obsidian-e2e-vaults", vaultName), stderr: "" };
          },
        },
        spawn: makeSpawn({ code: 0, signal: null }, (_file, args) => {
          forwarded = args.slice(1);
          listening = !endsWithCommand;
        }),
      },
    );
    return { code, cliCalls, ensured, guarded, forwarded };
  }

  test("checks the vault identity and forwards without reloading or re-verifying", async () => {
    const result = await runWarm(["eval", "code=1"]);
    expect(result.code).toBe(0);
    expect(result.ensured).toBe(0);
    expect(result.guarded).toBe(1);
    expect(result.cliCalls.map((args) => args.slice(1))).toEqual([["vault", "info=path"], []]);
    expect(result.forwarded).toEqual(["eval", "code=1"]);
  });

  test("refuses to attach through a symlinked instance directory", async () => {
    const plantSymlink = async (profileRoot: string, worktree: string) => {
      const vaultName = `quickadd-${slugify(path.basename(worktree))}`;
      const instanceId = stableInstanceId(worktree, vaultName);
      const elsewhere = await createTempDir(tempDirectories, "cli-planted-");
      await fs.symlink(elsewhere, path.join(profileRoot, instanceId));
    };
    await expect(runWarm(["eval", "code=1"], [], plantSymlink)).rejects.toThrow();
  });

  test("dev:mobile holds the exit until the reloaded renderer reports the new mode", async () => {
    const result = await runWarm(
      ["dev:mobile", "on"],
      ['Error: Command "eval" not found.', "=> false", "=> true"],
    );
    expect(result.code).toBe(0);
    expect(result.forwarded).toEqual(["dev:mobile", "on"]);
    const probes = result.cliCalls.filter((args) => args[1] === "eval");
    expect(probes).toHaveLength(3);
    expect(probes[0]?.[2]).toBe("code=app.isMobile === true && app.workspace.layoutReady");
  });

  test("restart may end Obsidian", async () => {
    expect((await runWarm(["restart"], [], undefined, true)).code).toBe(0);
  });

  test("--reload redeploys through the full bring-up first", async () => {
    const result = await runWarm(["--reload", "eval", "code=1"]);
    expect(result.ensured).toBe(1);
    expect(result.guarded).toBe(0);
    expect(result.forwarded).toEqual(["eval", "code=1"]);
  });
});

describe("an instance that runs with another --root", () => {
  /** Run `argv` without `--root` while the worktree's instance serves a vault under `servedRoot`. */
  async function runWithoutRoot(argv: string[], servedRoot: string) {
    const worktree = await createTempDir(tempDirectories, "cli-other-root-");
    const profileRoot = await createTempDir(tempDirectories, "cli-other-root-profiles-");
    await fs.writeFile(path.join(worktree, "manifest.json"), "{}");
    await fs.writeFile(path.join(worktree, "main.js"), "");
    const vaultName = `quickadd-${slugify(path.basename(worktree))}`;
    const touched: string[] = [];
    const result = runObsidianE2ECli([...argv, "--profile-root", profileRoot], {
      cwd: worktree,
      stdout: () => {},
      stderr: () => {},
      loadRunnerConfig: configLoader({ pluginId: "quickadd" }),
      ensureObsidianInstance: (options, config, deps) =>
        ensureObsidianInstance(options, config, {
          ...deps,
          assertObsidianMeetsMinAppVersion: async () => ({
            appVersion: "1.13.0",
            installerVersion: null,
            minAppVersion: "1.0.0",
          }),
          // The second Obsidian hands over to the running one and exits.
          launchObsidianInstance: async () => {
            touched.push("launched");
            return AbortSignal.abort(new InstanceLostError("Lost the private display"));
          },
        }),
      stopInstance: async (instancePath) => {
        touched.push("stopped");
        return { instancePath, pids: [], terminated: [], killed: [], removed: true };
      },
      exec: {
        platform: "linux",
        socketExists: async () => true,
        execFile: async () => ({ stdout: `${path.join(servedRoot, vaultName)}\n`, stderr: "" }),
      },
      spawn: makeSpawn({ code: 0, signal: null }, () => touched.push("forwarded")),
    });
    const error = await result.then(
      () => undefined,
      (reason: Error) => reason,
    );
    const written = [...(await fs.readdir(profileRoot)), ...(await fs.readdir(worktree))];
    return { error, touched, vaultName, worktree, written };
  }

  test.for([["run"], ["run", "--reload"], ["start"], ["start", "--no-launch"]])(
    "%s names the missing --root and leaves the instance alone",
    async (argv) => {
      const { error, touched, vaultName, worktree, written } = await runWithoutRoot(
        argv,
        "/tmp/my vaults",
      );

      expect(error?.message).toBe(
        `The running Obsidian instance for ${vaultName} serves /tmp/my vaults/${vaultName}, not ` +
          `${path.join(worktree, ".obsidian-e2e-vaults", vaultName)}. ` +
          "To use it, pass --root '/tmp/my vaults'. " +
          "To replace it, run `obsidian-e2e stop` first.",
      );
      expect(touched).toEqual([]);
      expect(written.sort()).toEqual(["main.js", "manifest.json"]);
    },
  );
});

describe("spawnObsidian", () => {
  const options = {
    obsidianBin: "obsidian",
    obsidianHome: "/tmp/home",
    vaultName: "v",
  } as InstanceOptions;

  test("prefixes vault= and runs against the isolated HOME", () => {
    let call: { file: string; args: string[] } | undefined;
    void spawnObsidian(options, ["eval", "code=1"], {
      spawn: makeSpawn({ code: 0, signal: null }, (file, args) => {
        call = { file, args };
      }),
      env: { PATH: "/bin" },
    });
    expect(call?.file).toBe("obsidian");
    expect(call?.args).toEqual(["vault=v", "eval", "code=1"]);
    expect(obsidianEnv(options, { PATH: "/bin" }).HOME).toBe("/tmp/home");
    expect(obsidianCommandArgs("v", ["x"])).toEqual(["vault=v", "x"]);
  });

  test("on Linux the forwarded command reaches the private socket", () => {
    let env: NodeJS.ProcessEnv | undefined;
    const spawn: SpawnFn = (file, args, spawnOptions) => {
      env = spawnOptions.env;
      return makeSpawn({ code: 0, signal: null })(file, args, spawnOptions);
    };
    void spawnObsidian(options, ["eval", "code=1"], {
      spawn,
      env: { PATH: "/bin", XDG_RUNTIME_DIR: "/run/user/1000" },
      exec: { platform: "linux" },
    });
    expect(linuxCliSocket(env)).toBe("/tmp/home/.obsidian-cli.sock");
  });

  test("re-raises the child's terminating signal to itself", async () => {
    const raised: NodeJS.Signals[] = [];
    const code = await spawnObsidian(options, ["eval"], {
      spawn: makeSpawn({ code: null, signal: "SIGINT" }),
      killSelf: (signal) => raised.push(signal),
    });
    expect(raised).toEqual(["SIGINT"]);
    expect(code).toBe(1);
  });

  test("resolves code ?? 1 so a null exit is never treated as success", async () => {
    const nullExit = await spawnObsidian(options, ["eval"], {
      spawn: makeSpawn({ code: null, signal: null }),
    });
    expect(nullExit).toBe(1);
    const explicit = await spawnObsidian(options, ["eval"], {
      spawn: makeSpawn({ code: 2, signal: null }),
    });
    expect(explicit).toBe(2);
  });
});

describe("--timeout", () => {
  async function startNeverReady(argv: string[]) {
    const { streams, stdout, stderr } = makeStreams();
    const worktree = await createTempDir(tempDirectories, "cli-timeout-");
    const profileRoot = await createTempDir(tempDirectories, "cli-timeout-profiles-");
    const stopped: string[] = [];
    const result = runObsidianE2ECli([argv[0]!, "--profile-root", profileRoot, ...argv.slice(1)], {
      cwd: worktree,
      stdout,
      stderr,
      loadRunnerConfig: configLoader({ pluginId: "quickadd" }),
      ensureObsidianInstance: (options, config, deps) =>
        ensureObsidianInstance(options, config, {
          ...deps,
          assertObsidianMeetsMinAppVersion: async () => ({
            appVersion: "1.13.0",
            installerVersion: null,
            minAppVersion: "1.0.0",
          }),
          provisionVault: async () => (await stubEnsure(options, config)).provision,
          launchObsidianInstance: async () => {},
          trustVaultAndVerifyPlugin: async () => true,
        }),
      stopInstance: async (instancePath) => {
        stopped.push(instancePath);
        return { instancePath, pids: [], terminated: [], killed: [], removed: true };
      },
      exec: { socketExists: async () => false },
      spawn: makeSpawn({ code: 0, signal: null }),
    });
    return { profileRoot, result, stopped, streams };
  }

  test.for(["start", "run"])("%s fails with the reason and stops the instance", async (command) => {
    const { profileRoot, result, stopped, streams } = await startNeverReady([
      command,
      "--timeout",
      "200",
    ]);

    await expect(result).rejects.toThrow(
      /Timed out waiting for Obsidian to open .+ Last result: waiting for the obsidian-cli socket to appear/,
    );
    expect(stopped).toEqual([expect.stringContaining(profileRoot)]);
    expect(streams.out.join("")).not.toContain("Waiting");
  });

  test("rejects a value that is not a number", async () => {
    const { result } = await startNeverReady(["start", "--timeout", "soon"]);
    await expect(result).rejects.toThrow("--timeout expects a number, got soon");
  });
});

describe("start --print-env", () => {
  test("exports only instance names, so eval leaves the shell's XDG_RUNTIME_DIR alone", async () => {
    const worktree = await createTempDir(tempDirectories, "cli-start-");
    const profileRoot = await createTempDir(tempDirectories, "cli-profile-");
    const { streams, stdout, stderr } = makeStreams();

    const code = await runObsidianE2ECli(
      ["start", "--worktree", worktree, "--profile-root", profileRoot, "--print-env"],
      {
        cwd: worktree,
        stdout,
        stderr,
        loadRunnerConfig: configLoader({ pluginId: "quickadd", envPrefix: "QUICKADD" }),
        ensureObsidianInstance: stubEnsure,
        reapOrphanedInstances: async () => ({ scanned: 0, reaped: [] }),
        exec: { platform: "linux" },
      },
    );

    expect(code).toBe(0);
    const exports = streams.out.join("");
    const names = exports
      .trim()
      .split("\n")
      .map((line) => /^export ([A-Z0-9_]+)='[^']*'$/.exec(line)?.[1] ?? line);
    expect(names.sort()).toEqual([
      "OBSIDIAN_E2E_OBSIDIAN_HOME",
      "OBSIDIAN_E2E_VAULT",
      "OBSIDIAN_E2E_VAULT_PATH",
      "QUICKADD_E2E_OBSIDIAN_HOME",
      "QUICKADD_E2E_VAULT",
      "QUICKADD_E2E_VAULT_PATH",
    ]);
    for (const runtimeDir of ["/run/user/1000", undefined]) {
      const after = execFileSync(
        "sh",
        ["-c", 'eval "$EXPORTS"; printf %s "${XDG_RUNTIME_DIR-unset}"'],
        {
          encoding: "utf8",
          env: { PATH: process.env.PATH, EXPORTS: exports, XDG_RUNTIME_DIR: runtimeDir },
        },
      );
      expect(after).toBe(runtimeDir ?? "unset");
    }
  });
});

describe("provision --print-env stdout hygiene", () => {
  async function makeWorktree(): Promise<string> {
    const worktree = await createTempDir(tempDirectories, "cli-provision-");
    await fs.writeFile(path.join(worktree, "manifest.json"), JSON.stringify({ id: "quickadd" }));
    await fs.writeFile(path.join(worktree, "main.js"), "module.exports = {};");
    return worktree;
  }

  test("emits ONLY export lines on stdout; the human summary goes to stderr", async () => {
    const worktree = await makeWorktree();
    const { streams, stdout, stderr } = makeStreams();

    const code = await runObsidianE2ECli(["provision", "--worktree", worktree, "--print-env"], {
      cwd: worktree,
      stdout,
      stderr,
      loadRunnerConfig: configLoader({ pluginId: "quickadd" }),
    });

    expect(code).toBe(0);
    const stdoutLines = streams.out
      .join("")
      .split("\n")
      .filter((line) => line.length > 0);
    // Every stdout line is a shell export; the summary never pollutes stdout.
    for (const line of stdoutLines) {
      expect(line.startsWith("export ")).toBe(true);
    }
    expect(stdoutLines.some((line) => line.startsWith("export OBSIDIAN_E2E_VAULT="))).toBe(true);
    expect(streams.err.join("")).toContain("Provisioned vault");
  });

  test("emits legacy <PREFIX>_E2E_* aliases when envPrefix is configured", async () => {
    const worktree = await makeWorktree();
    const { streams, stdout, stderr } = makeStreams();

    await runObsidianE2ECli(["provision", "--worktree", worktree, "--print-env"], {
      cwd: worktree,
      stdout,
      stderr,
      loadRunnerConfig: configLoader({ pluginId: "quickadd", envPrefix: "QUICKADD" }),
    });

    const stdout_ = streams.out.join("");
    expect(stdout_).toContain("export OBSIDIAN_E2E_VAULT=");
    expect(stdout_).toContain("export QUICKADD_E2E_VAULT=");
    expect(stdout_).toContain("export QUICKADD_E2E_VAULT_PATH=");
  });
});

test.each(["run", "start"])(
  "%s passes GUI policy and Linux executable overrides through the CLI",
  async (sub) => {
    const cwd = await createTempDir(tempDirectories, "launch-cli-");
    await fs.writeFile(
      path.join(cwd, "obsidian-e2e.config.mjs"),
      'export default { pluginId:"sample" };',
    );
    for (const explicit of [true, false]) {
      const args = explicit
        ? ["--allow-gui", "--obsidian-app", "app", "--obsidian-bin", "bin"]
        : ["--headless-only"];
      const seen: InstanceOptions[] = [];
      await runObsidianE2ECli([sub, "--profile-root", cwd, ...args], {
        cwd,
        stdout: () => {},
        env: { OBSIDIAN_APP: "fallback", OBSIDIAN_CLI: "client" },
        exec: answeringExec,
        ensureObsidianInstance: (options, config) => {
          seen.push(options);
          return stubEnsure(options, config);
        },
        spawn: makeSpawn({ code: 0, signal: null }),
      });
      expect(seen[0]).toMatchObject({
        allowGui: explicit,
        headlessOnly: !explicit,
        obsidianApp: explicit ? "app" : "fallback",
        obsidianBin: explicit ? "bin" : "client",
      });
    }
  },
);
