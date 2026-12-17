import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CONFIG_FILE_NAME, loadRunnerConfig } from "../runner/config";
import { isExecutableFile } from "../runner/fs-utils";
import { containerScript } from "./script";
import { checkedPath, copyWorkspace, workspaceFiles } from "./stage";

export type RemoteCommand = "test" | "run" | "exec" | "capture";
export interface RemoteOptions {
  args?: readonly string[];
  worktree?: string;
  config?: string;
  include?: string[];
  backend?: "auto" | "forge" | "docker";
  image?: string;
  host?: string;
  project?: string;
  timeout?: string;
  labels?: string[];
  idempotencyKey?: string;
  permanentOnly?: boolean;
  outDir?: string;
  noBuild?: boolean;
  saveLogs?: boolean;
  dryRun?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdout?: (text: string) => void;
}

async function selectBackend(
  requested: string,
  forge: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
) {
  if (requested === "forge" || requested === "docker") return requested;
  if (requested !== "auto") throw new Error("Expected --backend auto, forge or docker.");
  for (const backend of ["forge", "docker"] as const) {
    const bin = backend === "forge" ? forge : "docker";
    const candidates = bin.includes(path.sep)
      ? [bin]
      : (env.PATH ?? "").split(path.delimiter).map((dir) => path.join(dir, bin));
    for (const candidate of candidates)
      if (await isExecutableFile(path.resolve(cwd, candidate))) return backend;
  }
  throw new Error(
    "Install Forge or Docker on PATH to run headless Linux jobs, or set OBSIDIAN_E2E_FORGE_BIN.",
  );
}

function execute(
  file: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, env, stdio: "inherit" });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

/** Build in the worktree, then submit only the staged files to Linux Xvfb. */
export async function runRemote(
  command: RemoteCommand,
  options: RemoteOptions = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const root = await fs.realpath(path.resolve(cwd, options.worktree ?? "."));
  const forge = env.OBSIDIAN_E2E_FORGE_BIN ?? "forge";
  const requested = options.backend ?? env.OBSIDIAN_E2E_REMOTE_BACKEND ?? "auto";
  const backend = await selectBackend(requested, forge, env, cwd);
  const configPath = await checkedPath(root, options.config ?? CONFIG_FILE_NAME);
  const config = await loadRunnerConfig(root, path.join(root, configPath));
  const { pluginId, remote } = config;
  const host = (
    options.host ??
    (requested === "docker" ? undefined : (env.OBSIDIAN_E2E_FORGE_HOST ?? remote?.host))
  )?.trim();
  if (host !== undefined) {
    if (!host || host.startsWith("-"))
      throw new Error("--host requires a non-empty name that does not start with '-'.");
    if (options.permanentOnly)
      throw new Error("--host and --permanent-only are mutually exclusive.");
    if (backend !== "forge")
      throw new Error("--host requires Forge. Install Forge or remove the host pin.");
  }
  const image = options.image ?? env.OBSIDIAN_E2E_FORGE_IMAGE ?? remote?.image ?? "obsidian-e2e:1";
  if (!image.trim() || image.startsWith("-")) throw new Error("Expected a container image name.");
  const timeout = options.timeout ?? env.OBSIDIAN_E2E_FORGE_TIMEOUT ?? remote?.timeout ?? "10m";
  if (
    backend === "forge" &&
    (!/^(?:\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h))+$/.test(timeout) || !/[1-9]/.test(timeout))
  )
    throw new Error("Expected a positive Forge timeout, e.g. 10m.");
  const labels = new Set(["linux", ...(remote?.labels ?? []), ...(options.labels ?? [])]);
  const outDir = path.resolve(cwd, options.outDir ?? ".obsidian-e2e-artifacts/remote");
  if (!options.noBuild && !options.dryRun) {
    const code = await execute("sh", ["-ec", config.buildCommand], root, env);
    if (code !== 0) return code;
  }
  const { files, vitest } = await workspaceFiles(root, configPath, config, options.include ?? []);
  const args = options.args?.length ? options.args : command === "run" ? config.defaultCommand : [];
  const script = containerScript(command, args, configPath, vitest, !!options.saveLogs);
  const container = ["obsidian-xvfb", "sh", "-eu", "-c", script];
  const prefix = path.join(os.tmpdir(), "obsidian-e2e-");
  const temp = options.dryRun ? undefined : await fs.mkdtemp(prefix);
  try {
    const stage = temp
      ? await fs.realpath(temp)
      : path.join(await fs.realpath(os.tmpdir()), "obsidian-e2e-" + randomUUID());
    const argv =
      backend === "forge"
        ? [
            forge,
            "run",
            "--name",
            `Obsidian E2E ${command}: ${pluginId}`,
            "--project",
            options.project ?? pluginId,
            "--image",
            image,
            ...[...labels].flatMap((label) => ["--label", label]),
            "--source",
            stage,
            "--timeout",
            timeout,
            "--idempotency-key",
            options.idempotencyKey ??
              `obsidian-e2e:${pluginId}:${command}:${Date.now()}-${randomUUID()}`,
            ...(host ? ["--host", host] : []),
            ...(options.permanentOnly ? ["--permanent-only"] : []),
            "--",
            ...container,
          ]
        : [
            "docker",
            "run",
            "--rm",
            "--init",
            "--network=none",
            "--read-only",
            "--tmpfs",
            "/tmp:exec,nosuid,nodev",
            "-v",
            stage + ":/work",
            "-v",
            outDir + ":/out",
            "-w",
            "/work",
            image,
            ...container,
          ];
    if (options.dryRun) {
      const print = options.stdout ?? ((text: string) => process.stdout.write(text));
      print(JSON.stringify({ files, argv }, null, 2) + "\n");
      return 0;
    }
    await copyWorkspace(root, stage, files);
    if (backend === "docker") await fs.mkdir(outDir, { recursive: true });
    return await execute(argv[0]!, argv.slice(1), cwd, env);
  } finally {
    if (temp) await fs.rm(temp, { recursive: true, force: true });
  }
}
