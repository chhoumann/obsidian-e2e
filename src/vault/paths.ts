import path from "node:path";
import { posix as pathPosix } from "node:path";

import type { ObsidianClient } from "../core/types";

export function normalizeScope(scope?: string): string {
  if (!scope || scope === ".") {
    return "";
  }

  const normalized = pathPosix.normalize(scope.replace(/\\/g, "/")).replace(/^\/+|\/+$/g, "");
  if (normalized === "." || normalized === "") {
    return "";
  }

  if (normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`Scope path escapes the vault root: ${scope}`);
  }

  return normalized;
}

export function resolveVaultPath(scopeRoot: string, targetPath: string): string {
  const normalizedScope = normalizeScope(scopeRoot);

  if (!targetPath || targetPath === ".") {
    return normalizedScope;
  }

  const posixTarget = targetPath.replace(/\\/g, "/");
  if (posixTarget.startsWith("/")) {
    throw new Error(
      normalizedScope
        ? `Resolved path escapes the scope root "${normalizedScope}": ${targetPath}`
        : `Resolved path escapes the vault root: ${targetPath}`,
    );
  }

  const normalizedTarget = pathPosix.normalize(posixTarget);
  if (normalizedTarget === ".." || normalizedTarget.startsWith("../")) {
    throw new Error(
      normalizedScope
        ? `Resolved path escapes the scope root "${normalizedScope}": ${targetPath}`
        : `Resolved path escapes the vault root: ${targetPath}`,
    );
  }

  if (normalizedTarget === ".") {
    return normalizedScope;
  }

  const joined = normalizedScope
    ? pathPosix.join(normalizedScope, normalizedTarget)
    : normalizedTarget;

  if (normalizedScope && joined !== normalizedScope && !joined.startsWith(`${normalizedScope}/`)) {
    throw new Error(`Resolved path escapes the scope root "${normalizedScope}": ${targetPath}`);
  }

  return joined;
}

export async function resolveFilesystemPath(
  obsidian: ObsidianClient,
  scopeRoot: string,
  targetPath: string,
): Promise<string> {
  const vaultPath = await obsidian.vaultPath();
  const normalizedVaultPath = path.resolve(vaultPath);
  const normalizedScope = normalizeScope(scopeRoot);
  const scopedRootPath = normalizedScope
    ? path.resolve(normalizedVaultPath, ...normalizedScope.split("/").filter(Boolean))
    : normalizedVaultPath;

  if (
    scopedRootPath !== normalizedVaultPath &&
    !scopedRootPath.startsWith(`${normalizedVaultPath}${path.sep}`)
  ) {
    throw new Error(`Scope path escapes the vault root: ${scopeRoot}`);
  }

  const scopedPath = resolveVaultPath(normalizedScope, targetPath);
  const relativePath = scopedPath.split("/").filter(Boolean);
  const resolvedPath = path.resolve(normalizedVaultPath, ...relativePath);

  if (resolvedPath !== scopedRootPath && !resolvedPath.startsWith(`${scopedRootPath}${path.sep}`)) {
    throw new Error(
      normalizedScope
        ? `Resolved path escapes the scope root "${normalizedScope}": ${targetPath}`
        : `Resolved path escapes the vault root: ${targetPath}`,
    );
  }

  return resolvedPath;
}
