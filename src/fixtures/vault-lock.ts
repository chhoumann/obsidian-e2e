import { link, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";

import { remainingOptions, untilAborted, deadlineSignal } from "../core/deadline.ts";
import type { ObsidianClient } from "../core/types";
import type { SharedVaultLockOptions } from "./types";

const DEFAULT_HEARTBEAT_MS = 2_000;
const DEFAULT_LOCK_ROOT = path.join(os.tmpdir(), "obsidian-e2e-locks");
const LOCK_METADATA_FILE = "lock.json";
/**
 * When a lock directory without metadata counts as abandoned. Its creator is
 * only two local file operations from publishing, unless it was killed there.
 * Releases before 0.19 wait this long too, and publish without checking.
 */
const UNPUBLISHED_STALE_MS = 15_000;
const APP_LOCK_KEY = "__obsidianE2ELock";
const heldLocks = new Map<string, HeldVaultRunLock>();
const pendingAcquisitions = new Map<string, Promise<HeldVaultRunLock>>();

export const vaultLockEvents: EventEmitter<{ waited: [ownerId: string] }> = new EventEmitter();

export interface VaultRunLockMetadata {
  acquiredAt: number;
  cwd: string;
  heartbeatAt: number;
  hostname: string;
  ownerId: string;
  pid: number;
  staleMs: number;
  vaultName: string;
  vaultPath: string;
}

export interface VaultRunLock {
  readonly lockDir: string;
  readonly metadata: VaultRunLockMetadata;

  publishMarker(obsidian: ObsidianClient): Promise<void>;
  release(): Promise<void>;
}

export interface VaultRunLockState {
  heartbeatAgeMs: number;
  isStale: boolean;
  lockDir: string;
  metadata: VaultRunLockMetadata;
}

export interface AcquireVaultRunLockOptions extends SharedVaultLockOptions {
  vaultName: string;
  vaultPath: string;
}

interface HeldVaultRunLock {
  heartbeat: NodeJS.Timeout;
  heartbeatInFlight: Promise<void> | null;
  heartbeatStopped: boolean;
  lockDir: string;
  metadata: VaultRunLockMetadata;
  metadataPath: string;
  refs: number;
  released: boolean;
}

export async function acquireVaultRunLock(
  options: AcquireVaultRunLockOptions,
): Promise<VaultRunLock> {
  options = remainingOptions(options);
  const signal = deadlineSignal(options.timeoutMs, options.signal);
  const deadline = Date.now() + (options.timeoutMs ?? Infinity);
  const lockDir = path.join(
    options.lockRoot ?? DEFAULT_LOCK_ROOT,
    createVaultLockKey(options.vaultPath),
  );

  // The lock is reentrant within one process, including for callers that
  // overlap an acquisition still in flight (for example two fixture APIs on
  // one vault under `describe.concurrent`): they join it rather than contend
  // against their own process's lease.
  for (
    let pending = pendingAcquisitions.get(lockDir);
    pending;
    pending = pendingAcquisitions.get(lockDir)
  ) {
    await untilAborted(
      pending.catch(() => {}),
      signal,
    );
  }

  options.signal?.throwIfAborted();
  const heldLock = heldLocks.get(lockDir);

  if (heldLock && !heldLock.released) {
    heldLock.refs += 1;
    return createVaultRunLockHandle(heldLock);
  }

  // Removed on success and failure alike: a settled entry left in the map
  // would make the join loop above spin forever.
  const acquisition = acquireLockDir(lockDir, {
    ...options,
    timeoutMs: Math.max(0, deadline - Date.now()),
  }).finally(() => {
    pendingAcquisitions.delete(lockDir);
  });
  pendingAcquisitions.set(lockDir, acquisition);

  return createVaultRunLockHandle(await acquisition);
}

async function acquireLockDir(
  lockDir: string,
  {
    heartbeatMs = DEFAULT_HEARTBEAT_MS,
    lockRoot = DEFAULT_LOCK_ROOT,
    onBusy = "wait",
    staleMs = Infinity,
    timeoutMs = Infinity,
    signal,
    vaultName,
    vaultPath,
  }: AcquireVaultRunLockOptions,
): Promise<HeldVaultRunLock> {
  const ownerId = randomUUID();
  const metadataPath = path.join(lockDir, LOCK_METADATA_FILE);
  const metadata: VaultRunLockMetadata = {
    acquiredAt: 0,
    cwd: process.cwd(),
    heartbeatAt: 0,
    hostname: os.hostname(),
    ownerId,
    pid: process.pid,
    staleMs: Number.isFinite(staleMs) ? staleMs : 0,
    vaultName,
    vaultPath,
  };

  await mkdir(lockRoot, { recursive: true });

  const startedAt = Date.now();

  while (true) {
    signal?.throwIfAborted();
    try {
      await mkdir(lockDir);
      if (await publishMetadata(metadataPath, metadata)) {
        break;
      }
      continue;
    } catch (error) {
      if (!isAlreadyExistsError(error)) {
        throw error;
      }

      const currentLock = await inspectVaultRunLock({
        lockRoot,
        staleMs,
        vaultPath,
      });

      if (currentLock === null) {
        // The lock directory vanished between mkdir and inspect; retry mkdir
        // without blindly removing a newly acquired holder's directory.
        continue;
      }

      if (!currentLock.isStale) {
        if (onBusy === "fail") {
          throw new Error(formatBusyLockMessage(vaultPath, currentLock));
        }
      } else {
        if (!currentLock.metadata.ownerId) {
          if (await publishMetadata(metadataPath, metadata)) {
            break;
          }
        } else if (await reclaimStaleLockDir(lockDir, currentLock.metadata)) {
          continue;
        }
        if (onBusy === "fail") {
          const refreshed = await inspectVaultRunLock({ lockRoot, staleMs, vaultPath });
          throw new Error(formatBusyLockMessage(vaultPath, refreshed ?? currentLock));
        }
      }

      if (Date.now() - startedAt >= timeoutMs) {
        throw new Error(
          currentLock
            ? `Timed out waiting for shared vault lock: ${formatBusyLockMessage(vaultPath, currentLock)}`
            : `Timed out waiting for shared vault lock on ${vaultPath}`,
        );
      }

      const pause = sleep(Math.min(heartbeatMs, timeoutMs - (Date.now() - startedAt)));
      await (signal ? untilAborted(pause, signal) : pause);
      if (!currentLock.isStale && currentLock.metadata.ownerId) {
        vaultLockEvents.emit("waited", currentLock.metadata.ownerId);
      }
    }
  }

  const nextHeldLock: HeldVaultRunLock = {
    heartbeat: undefined as unknown as NodeJS.Timeout,
    heartbeatInFlight: null,
    heartbeatStopped: false,
    lockDir,
    metadata,
    metadataPath,
    refs: 1,
    released: false,
  };

  const heartbeat = setInterval(() => {
    if (nextHeldLock.released || nextHeldLock.heartbeatStopped || nextHeldLock.heartbeatInFlight) {
      return;
    }

    nextHeldLock.heartbeatInFlight = refreshHeartbeat(nextHeldLock)
      .catch(() => {})
      .finally(() => {
        nextHeldLock.heartbeatInFlight = null;
      });
  }, heartbeatMs);
  heartbeat.unref();
  nextHeldLock.heartbeat = heartbeat;

  heldLocks.set(lockDir, nextHeldLock);
  return nextHeldLock;
}

export async function clearVaultRunLockMarker(obsidian: ObsidianClient): Promise<void> {
  const result = await obsidian.dev.eval<unknown>(
    `(() => {
      const hadWindow = typeof window !== "undefined" && ${JSON.stringify(APP_LOCK_KEY)} in window;
      const hadApp = typeof app !== "undefined" && ${JSON.stringify(APP_LOCK_KEY)} in app;
      if (hadWindow) { delete window.${APP_LOCK_KEY}; }
      if (hadApp) { delete app.${APP_LOCK_KEY}; }
      return hadWindow || hadApp ? "cleared" : "absent";
    })()`,
  );

  if (typeof result === "string" && result.startsWith("Error:")) {
    throw new Error(`Failed to clear vault run lock marker: ${result}`);
  }
}

export async function inspectVaultRunLock({
  lockRoot = DEFAULT_LOCK_ROOT,
  staleMs = Infinity,
  vaultPath,
}: Pick<
  AcquireVaultRunLockOptions,
  "lockRoot" | "staleMs" | "vaultPath"
>): Promise<VaultRunLockState | null> {
  const lockDir = path.join(lockRoot, createVaultLockKey(vaultPath));
  const metadata = await readLockState(lockDir);

  if (!metadata) {
    return null;
  }

  return {
    heartbeatAgeMs: Date.now() - metadata.heartbeatAt,
    isStale: isLockStale(metadata, staleMs),
    lockDir,
    metadata,
  };
}

export async function readVaultRunLockMarker(
  obsidian: ObsidianClient,
): Promise<VaultRunLockMetadata | null> {
  return obsidian.dev.eval<VaultRunLockMetadata | null>(
    `window.${APP_LOCK_KEY} ?? app.${APP_LOCK_KEY} ?? null`,
    { allowNonZeroExit: true },
  );
}

/**
 * Stops the heartbeat interval for an active lock and waits for any in-flight
 * atomic heartbeat write to settle, without removing the lock directory.
 */
export async function quiesceVaultRunLockHeartbeat(
  lock: Pick<VaultRunLock, "lockDir" | "metadata">,
): Promise<void> {
  const heldLock = heldLocks.get(lock.lockDir);

  if (!heldLock || heldLock.metadata.ownerId !== lock.metadata.ownerId) {
    return;
  }

  await stopHeartbeat(heldLock);
}

function createVaultLockKey(vaultPath: string): string {
  return createHash("sha256").update(path.resolve(vaultPath)).digest("hex");
}

function buildSetMarkerCode(metadata: VaultRunLockMetadata): string {
  const encodedMetadata = JSON.stringify(metadata);
  return `(() => {
    const lock = ${encodedMetadata};
    window.${APP_LOCK_KEY} = lock;
    app.${APP_LOCK_KEY} = lock;
    return lock;
  })()`;
}

function createVaultRunLockHandle(heldLock: HeldVaultRunLock): VaultRunLock {
  let releasePromise: Promise<void> | undefined;

  return {
    get lockDir() {
      return heldLock.lockDir;
    },
    get metadata() {
      return heldLock.metadata;
    },
    async publishMarker(obsidian: ObsidianClient) {
      await obsidian.dev.eval(buildSetMarkerCode(heldLock.metadata));
    },
    release() {
      if (!releasePromise) {
        releasePromise = releaseHeldLockRef(heldLock);
      }

      return releasePromise;
    },
  };
}

async function releaseHeldLockRef(heldLock: HeldVaultRunLock): Promise<void> {
  if (heldLock.released) {
    return;
  }

  heldLock.refs -= 1;

  if (heldLock.refs > 0) {
    return;
  }

  heldLock.released = true;

  if (heldLocks.get(heldLock.lockDir) === heldLock) {
    heldLocks.delete(heldLock.lockDir);
  }

  await stopHeartbeat(heldLock);

  const currentLock = await readLockMetadataStrict(heldLock.lockDir);

  if (!currentLock || currentLock.ownerId !== heldLock.metadata.ownerId) {
    return;
  }

  // Move the lock directory aside atomically before removing it so we can
  // re-verify ownership on the moved directory and never unlink a replacement
  // lock acquired by another holder in the meantime.
  const releasingDir = path.join(
    path.dirname(heldLock.lockDir),
    `.releasing-${path.basename(heldLock.lockDir)}-${process.pid}-${randomUUID()}`,
  );

  try {
    await rename(heldLock.lockDir, releasingDir);
  } catch (error) {
    if (errorHasCode(error, "ENOENT")) {
      return;
    }

    throw error;
  }

  const movedLock = await readLockMetadataStrict(releasingDir);

  if (movedLock && movedLock.ownerId !== heldLock.metadata.ownerId) {
    await rename(releasingDir, heldLock.lockDir).catch(() => {});
    return;
  }

  await rm(releasingDir, { force: true, recursive: true });
}

async function stopHeartbeat(heldLock: HeldVaultRunLock): Promise<void> {
  heldLock.heartbeatStopped = true;
  clearInterval(heldLock.heartbeat);

  if (heldLock.heartbeatInFlight) {
    await heldLock.heartbeatInFlight.catch(() => {});
  }
}

async function refreshHeartbeat(heldLock: HeldVaultRunLock): Promise<void> {
  if (heldLock.released || heldLock.heartbeatStopped) {
    return;
  }

  const currentLock = await readLockMetadataStrict(heldLock.lockDir);

  if (!currentLock || currentLock.ownerId !== heldLock.metadata.ownerId) {
    heldLock.heartbeatStopped = true;
    clearInterval(heldLock.heartbeat);
    return;
  }

  if (heldLock.released || heldLock.heartbeatStopped) {
    return;
  }

  heldLock.metadata.heartbeatAt = Date.now();
  await writeMetadataAtomic(heldLock.metadataPath, heldLock.metadata);
}

/**
 * Move a stale lock aside. The destination is named after its owner and kept,
 * so each lock can be moved only once: a slower contender's rename fails
 * instead of taking the lock that replaced it. Returns whether to retry now.
 */
async function reclaimStaleLockDir(lockDir: string, stale: VaultRunLockMetadata): Promise<boolean> {
  // The holder may have released normally and exited while it was being judged.
  // If its lock is still here now that it is gone, it will never be released.
  if ((await readLockState(lockDir))?.ownerId !== stale.ownerId) {
    return true;
  }

  const owner = createHash("sha256").update(stale.ownerId).digest("hex");
  try {
    await rename(
      lockDir,
      path.join(path.dirname(lockDir), `.stale-${path.basename(lockDir)}-${owner}`),
    );
    return true;
  } catch (error) {
    if (errorHasCode(error, "ENOENT")) {
      return true;
    }
    if (errorHasCode(error, "ENOTEMPTY") || errorHasCode(error, "EEXIST")) {
      return false;
    }
    throw error;
  }
}

async function readLockMetadataStrict(lockDir: string): Promise<VaultRunLockMetadata | null> {
  const metadataPath = path.join(lockDir, LOCK_METADATA_FILE);

  try {
    const parsed: unknown = JSON.parse(await readFile(metadataPath, "utf8"));
    return isValidLockMetadata(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function readLockState(lockDir: string): Promise<VaultRunLockMetadata | null> {
  const parsed = await readLockMetadataStrict(lockDir);

  if (parsed) {
    return parsed;
  }

  try {
    const directoryStat = await stat(lockDir);
    return {
      acquiredAt: directoryStat.mtimeMs,
      cwd: "",
      heartbeatAt: directoryStat.mtimeMs,
      hostname: "",
      ownerId: "",
      pid: 0,
      staleMs: 0,
      vaultName: "",
      vaultPath: "",
    };
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorHasCode(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

async function sleep(durationMs: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, durationMs));
}

function isValidLockMetadata(value: unknown): value is VaultRunLockMetadata {
  return (
    isRecord(value) &&
    typeof value.ownerId === "string" &&
    typeof value.heartbeatAt === "number" &&
    Number.isFinite(value.heartbeatAt)
  );
}

function formatBusyLockMessage(vaultPath: string, state: VaultRunLockState): string {
  const ownerDetails = state.metadata.ownerId
    ? `owner=${state.metadata.ownerId} pid=${state.metadata.pid} cwd=${state.metadata.cwd || "<unknown>"}`
    : "owner=<unknown>";
  const ageDetails = `heartbeatAgeMs=${state.heartbeatAgeMs} stale=${state.isStale}`;

  return `vault ${vaultPath} is locked by ${ownerDetails} ${ageDetails}`;
}

function isAlreadyExistsError(error: unknown): boolean {
  return errorHasCode(error, "EEXIST");
}

function isLockStale(metadata: VaultRunLockMetadata, staleMs: number): boolean {
  const age = Date.now() - metadata.heartbeatAt;
  if (!metadata.ownerId) {
    return age > Math.min(staleMs, UNPUBLISHED_STALE_MS);
  }
  if (
    metadata.hostname === os.hostname() &&
    Number.isSafeInteger(metadata.pid) &&
    metadata.pid > 0
  ) {
    try {
      process.kill(metadata.pid, 0);
      return false;
    } catch (error) {
      return errorHasCode(error, "ESRCH") && (!Number.isFinite(staleMs) || age > staleMs);
    }
  }
  // Foreign hosts cannot be probed. Only an explicit lease authorizes takeover.
  return age > staleMs;
}

/** Take the lock by linking complete metadata into it. Only one contender can. */
async function publishMetadata(
  metadataPath: string,
  metadata: VaultRunLockMetadata,
): Promise<boolean> {
  metadata.acquiredAt = metadata.heartbeatAt = Date.now();
  const tempPath = path.join(
    path.dirname(metadataPath),
    `.${LOCK_METADATA_FILE}.${process.pid}.${randomUUID()}.tmp`,
  );

  try {
    await writeFile(tempPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
    await link(tempPath, metadataPath);
    return true;
  } catch (error) {
    if (errorHasCode(error, "EEXIST") || errorHasCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  } finally {
    await rm(tempPath, { force: true });
  }
}

async function writeMetadataAtomic(
  metadataPath: string,
  metadata: VaultRunLockMetadata,
): Promise<void> {
  const tempPath = path.join(
    path.dirname(metadataPath),
    `.${LOCK_METADATA_FILE}.${process.pid}.${randomUUID()}.tmp`,
  );

  try {
    await writeFile(tempPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
    await rename(tempPath, metadataPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}
