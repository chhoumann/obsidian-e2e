import fs from "node:fs/promises";
import path from "node:path";
import { errorHasCode } from "../core/errors";
import { pathExists } from "../runner/fs-utils";
import type { ResolvedRunnerConfig } from "../runner/types";

const excluded = (name: string) => name.startsWith(".") || name.toLowerCase() === "node_modules";

async function isVault(dir: string): Promise<boolean> {
  return pathExists(path.join(dir, ".obsidian"));
}

// Check every component before descending, including parents of explicit files.
export async function checkedPath(root: string, input: string): Promise<string> {
  const parts = input.split(/[\\/]/).filter((part) => part && part !== ".");
  if (path.isAbsolute(input) || !parts.length || parts.some(excluded))
    throw new Error(`Unsafe remote path: ${input}. Use a non-hidden path inside the worktree.`);
  if (await isVault(root)) throw new Error("Cannot stage a worktree that is an Obsidian vault.");
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink()) throw new Error(`Cannot stage symlink: ${input}`);
    if (stat.isDirectory() && (await isVault(current)))
      throw new Error(`Cannot stage an Obsidian vault: ${input}`);
  }
  return path.relative(root, current);
}

export async function workspaceFiles(
  root: string,
  configPath: string,
  config: ResolvedRunnerConfig,
  include: string[],
): Promise<{ files: string[]; vitest?: string }> {
  const files = new Set<string>();
  async function collect(relative: string) {
    const source = path.join(root, relative);
    const stat = await fs.lstat(source);
    if (stat.isFile()) {
      files.add(relative);
      return;
    }
    if (!stat.isDirectory()) throw new Error(`Cannot stage non-regular file: ${relative}`);
    for (const entry of await fs.readdir(source, { withFileTypes: true })) {
      if (excluded(entry.name) || entry.isSymbolicLink()) continue;
      const child = path.join(relative, entry.name);
      if (entry.isDirectory() && (await isVault(path.join(root, child)))) continue;
      await collect(child);
    }
  }
  for (const artifact of config.pluginArtifacts) {
    const relative = await checkedPath(root, artifact).catch((error) => {
      if (errorHasCode(error, "ENOENT"))
        throw new Error(
          `Missing plugin artifact "${artifact}". Build it with ${config.buildCommand} before staging.`,
        );
      throw error;
    });
    await collect(relative);
  }
  for (const file of [configPath, "manifest.json", ...(config.remote?.include ?? []), ...include])
    await collect(await checkedPath(root, file));
  let vitest: string | undefined;
  for (const name of [
    "package.json",
    "tests/e2e",
    ...["mts", "ts", "mjs", "js"].map((ext) => "vitest.e2e.config." + ext),
  ]) {
    if (!(await pathExists(path.join(root, name)))) continue;
    await collect(await checkedPath(root, name));
    if (name.startsWith("vitest.")) vitest ??= name;
  }
  return { files: [...files].sort(), vitest };
}

export async function copyWorkspace(root: string, stage: string, files: string[]): Promise<void> {
  for (const file of files) {
    const dest = path.join(stage, file);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(path.join(root, file), dest);
  }
}
