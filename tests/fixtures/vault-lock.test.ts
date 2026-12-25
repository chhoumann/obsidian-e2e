import { once } from "node:events";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import vm from "node:vm";

import { afterEach, describe, expect, test, vi } from "vite-plus/test";

import { createObsidianClient } from "../../src/core/client";
import { ObsidianCommandError } from "../../src/core/errors";
import {
  acquireVaultRunLock,
  clearVaultRunLockMarker,
  inspectVaultRunLock,
  quiesceVaultRunLockHeartbeat,
  readVaultRunLockMarker,
  vaultLockEvents,
} from "../../src/fixtures/vault-lock";
import {
  cleanupTempDirectories,
  createTempDir as createTrackedTempDir,
} from "../helpers/create-temp-dir";
import { createStubObsidianClient } from "../helpers/stub-obsidian-client";
import type { VaultLockChildEvent } from "../helpers/vault-lock-child";

const renameHook = vi.hoisted(() => ({
  around: undefined as ((from: string, run: () => Promise<void>) => Promise<void>) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  const rename = (from: string, to: string) => {
    const run = () => original.rename(from, to);
    return renameHook.around ? renameHook.around(from, run) : run();
  };
  return { ...original, rename };
});

const tempDirectories: string[] = [];
const childProcesses: VaultLockChildHandle[] = [];

afterEach(async () => {
  renameHook.around = undefined;
  for (const { child } of childProcesses) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
  await Promise.all(childProcesses.splice(0).map(({ exit }) => exit));
  await cleanupTempDirectories(tempDirectories);
});

describe("vault lock", () => {
  test("acquires and releases a shared vault lock", async () => {
    const lockRoot = await createTrackedTempDir(tempDirectories, "obsidian-e2e-locks-");
    const lock = await acquireVaultRunLock({
      heartbeatMs: 10_000,
      lockRoot,
      vaultName: "dev",
      vaultPath: "/tmp/dev-vault",
    });

    await expect(fs.access(lock.lockDir)).resolves.toBeUndefined();

    await lock.release();

    await expect(fs.access(lock.lockDir)).rejects.toThrow();
  });

  test("fails fast when the shared vault lock is already held", async () => {
    const lockRoot = await createTrackedTempDir(tempDirectories, "obsidian-e2e-locks-");
    const vaultPath = "/tmp/dev-vault";
    const lockDir = path.join(
      lockRoot,
      createHash("sha256").update(path.resolve(vaultPath)).digest("hex"),
    );
    await fs.mkdir(lockDir, { recursive: true });
    await fs.writeFile(
      path.join(lockDir, "lock.json"),
      `${JSON.stringify(
        {
          acquiredAt: Date.now(),
          cwd: "/tmp/other-run",
          heartbeatAt: Date.now(),
          hostname: "other-host",
          ownerId: "other-owner",
          pid: 12345,
          staleMs: 15_000,
          vaultName: "dev",
          vaultPath,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    await expect(
      acquireVaultRunLock({
        lockRoot,
        onBusy: "fail",
        vaultName: "dev",
        vaultPath,
      }),
    ).rejects.toThrow(/other-owner/);
  });

  test("reuses the same shared vault lock within one process", async () => {
    const lockRoot = await createTrackedTempDir(tempDirectories, "obsidian-e2e-locks-");
    const firstLock = await acquireVaultRunLock({
      heartbeatMs: 10_000,
      lockRoot,
      onBusy: "fail",
      vaultName: "dev",
      vaultPath: "/tmp/dev-vault",
    });
    const secondLock = await acquireVaultRunLock({
      heartbeatMs: 10_000,
      lockRoot,
      onBusy: "fail",
      vaultName: "dev",
      vaultPath: "/tmp/dev-vault",
    });

    expect(secondLock.metadata.ownerId).toBe(firstLock.metadata.ownerId);

    await firstLock.release();
    await expect(fs.access(firstLock.lockDir)).resolves.toBeUndefined();

    await secondLock.release();
    await expect(fs.access(firstLock.lockDir)).rejects.toThrow();
  });

  test("overlapping acquisitions within one process share one lease instead of contending", async () => {
    const lockRoot = await createTrackedTempDir(tempDirectories, "obsidian-e2e-locks-");
    const options = {
      heartbeatMs: 10_000,
      lockRoot,
      onBusy: "fail" as const,
      vaultName: "dev",
      vaultPath: "/tmp/dev-vault",
    };

    // Neither call awaits the other: both are in flight before either holds the lock.
    const [firstLock, secondLock] = await Promise.all([
      acquireVaultRunLock(options),
      acquireVaultRunLock(options),
    ]);

    expect(secondLock.metadata.ownerId).toBe(firstLock.metadata.ownerId);

    await firstLock.release();
    await expect(fs.access(firstLock.lockDir)).resolves.toBeUndefined();

    await secondLock.release();
    await expect(fs.access(firstLock.lockDir)).rejects.toThrow();
  });

  test("a failed in-flight acquisition rejects every overlapping caller and leaves later acquisitions unblocked", async () => {
    const lockRoot = await createTrackedTempDir(tempDirectories, "obsidian-e2e-locks-");
    const vaultPath = "/tmp/dev-vault";
    const lockDir = path.join(
      lockRoot,
      createHash("sha256").update(path.resolve(vaultPath)).digest("hex"),
    );
    await fs.mkdir(lockDir, { recursive: true });
    await fs.writeFile(
      path.join(lockDir, "lock.json"),
      JSON.stringify({ heartbeatAt: Date.now(), ownerId: "other-owner", pid: 12345 }),
      "utf8",
    );
    const options = {
      heartbeatMs: 10_000,
      lockRoot,
      onBusy: "fail" as const,
      vaultName: "dev",
      vaultPath,
    };

    const results = await Promise.allSettled([
      acquireVaultRunLock(options),
      acquireVaultRunLock(options),
    ]);

    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    for (const result of results) {
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(Error);
      expect(((result as PromiseRejectedResult).reason as Error).message).toMatch(/other-owner/);
    }

    // The failed attempt must not linger as an in-flight acquisition for new callers to join.
    await fs.rm(lockDir, { force: true, recursive: true });
    const lock = await acquireVaultRunLock(options);
    expect(lock.metadata.ownerId).not.toBe("other-owner");
    await lock.release();
    await expect(fs.access(lockDir)).rejects.toThrow();
  });

  test("steals a stale shared vault lock", async () => {
    const lockRoot = await createTrackedTempDir(tempDirectories, "obsidian-e2e-locks-");
    const staleVaultPath = "/tmp/stale-vault";
    const staleLockDir = path.join(
      lockRoot,
      createHash("sha256").update(path.resolve(staleVaultPath)).digest("hex"),
    );
    await fs.mkdir(staleLockDir, { recursive: true });
    await fs.writeFile(
      path.join(staleLockDir, "lock.json"),
      `${JSON.stringify(
        {
          acquiredAt: Date.now() - 60_000,
          cwd: "/tmp/stale",
          heartbeatAt: Date.now() - 60_000,
          hostname: "stale-host",
          ownerId: "stale-owner",
          pid: 1,
          staleMs: 1_000,
          vaultName: "dev",
          vaultPath: staleVaultPath,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const lock = await acquireVaultRunLock({
      heartbeatMs: 10_000,
      lockRoot,
      staleMs: 50,
      vaultName: "dev",
      vaultPath: staleVaultPath,
    });

    expect(lock.metadata.ownerId).not.toBe("stale-owner");
    await lock.release();
  });

  test("publishes and clears the app marker through dev eval", async () => {
    const evalCalls: string[] = [];
    let currentMarker: unknown = null;
    const lockRoot = await createTrackedTempDir(tempDirectories, "obsidian-e2e-locks-");
    const lock = await acquireVaultRunLock({
      heartbeatMs: 10_000,
      lockRoot,
      vaultName: "dev",
      vaultPath: "/tmp/dev-vault",
    });
    const obsidian = createStubObsidianClient({
      onEval(code) {
        evalCalls.push(code);
        if (code.includes("window.__obsidianE2ELock = lock")) {
          currentMarker = lock.metadata;
          return lock.metadata;
        }

        if (code.includes("delete window.__obsidianE2ELock")) {
          currentMarker = null;
          return "cleared";
        }

        if (code === "window.__obsidianE2ELock ?? app.__obsidianE2ELock ?? null") {
          return currentMarker;
        }

        return "ok";
      },
      vaultRoot: "/tmp/dev-vault",
    });

    await lock.publishMarker(obsidian);
    await expect(readVaultRunLockMarker(obsidian)).resolves.toEqual(lock.metadata);
    await clearVaultRunLockMarker(obsidian);
    await expect(readVaultRunLockMarker(obsidian)).resolves.toBeNull();

    expect(evalCalls[0]).toContain("window.__obsidianE2ELock = lock");
    expect(evalCalls[0]).toContain(lock.metadata.ownerId);
    expect(evalCalls[1]).toContain("window.__obsidianE2ELock ?? app.__obsidianE2ELock ?? null");
    expect(evalCalls[2]).toContain("delete window.__obsidianE2ELock");
    expect(evalCalls[3]).toContain("window.__obsidianE2ELock ?? app.__obsidianE2ELock ?? null");

    await lock.release();
  });

  test("inspects the current filesystem lock state", async () => {
    const lockRoot = await createTrackedTempDir(tempDirectories, "obsidian-e2e-locks-");
    const vaultPath = "/tmp/dev-vault";
    const lock = await acquireVaultRunLock({
      heartbeatMs: 10_000,
      lockRoot,
      vaultName: "dev",
      vaultPath,
    });

    await expect(
      inspectVaultRunLock({
        lockRoot,
        staleMs: 60_000,
        vaultPath,
      }),
    ).resolves.toMatchObject({
      isStale: false,
      lockDir: lock.lockDir,
      metadata: {
        ownerId: lock.metadata.ownerId,
        vaultPath,
      },
    });

    await lock.release();
    await expect(inspectVaultRunLock({ lockRoot, vaultPath })).resolves.toBeNull();
  });

  test("serializes lock acquisition across separate processes", async () => {
    const lockRoot = await createTrackedTempDir(tempDirectories, "obsidian-e2e-locks-");
    const vaultPath = "/tmp/dev-vault";
    const holder = spawnVaultLockChild("hold", lockRoot, vaultPath);
    const holderAcquired = await holder.nextEvent("acquired");

    const waiter = spawnVaultLockChild("hold", lockRoot, vaultPath);
    const waited = await waiter.nextEvent("waited");
    expect(waited.ownerId).toBe(holderAcquired.ownerId);
    await expect(inspectVaultRunLock({ lockRoot, vaultPath })).resolves.toMatchObject({
      isStale: false,
      metadata: { ownerId: holderAcquired.ownerId },
    });

    holder.release();
    await holder.nextEvent("released");
    const waiterAcquired = await waiter.nextEvent("acquired", 5_000);
    await expect(inspectVaultRunLock({ lockRoot, vaultPath })).resolves.toMatchObject({
      isStale: false,
      metadata: { ownerId: waiterAcquired.ownerId },
    });

    waiter.release();
    await waiter.nextEvent("released", 5_000);

    expect(waiterAcquired.ownerId).not.toBe(holderAcquired.ownerId);

    await expect(holder.exit).resolves.toMatchObject({ code: 0, signal: null });
    await expect(waiter.exit).resolves.toMatchObject({ code: 0, signal: null });
  });

  test("allows another process to take over a stale lock after the holder exits", async () => {
    const lockRoot = await createTrackedTempDir(tempDirectories, "obsidian-e2e-locks-");
    const vaultPath = "/tmp/dev-vault";
    const staleMs = 150;
    const crashedHolder = spawnVaultLockChild("hold-until-killed", lockRoot, vaultPath, staleMs);
    const crashedAcquired = await crashedHolder.nextEvent("acquired");
    await expectLockState(lockRoot, vaultPath, (state) => {
      expect(state).not.toBeNull();
      expect(state?.isStale).toBe(false);
      expect(state?.metadata.ownerId).toBe(crashedAcquired.ownerId);
    });

    crashedHolder.child.kill("SIGKILL");
    await expect(crashedHolder.exit).resolves.toMatchObject({ code: null, signal: "SIGKILL" });
    await expectLockState(
      lockRoot,
      vaultPath,
      (state) => {
        expect(state).not.toBeNull();
        expect(state?.isStale).toBe(true);
        expect(state?.metadata.ownerId).toBe(crashedAcquired.ownerId);
      },
      5_000,
      staleMs,
    );

    const waiter = spawnVaultLockChild("hold", lockRoot, vaultPath, staleMs);
    const waiterAcquired = await waiter.nextEvent("acquired", 3_000);
    await expectLockState(lockRoot, vaultPath, (state) => {
      expect(state).not.toBeNull();
      expect(state?.isStale).toBe(false);
      expect(state?.metadata.ownerId).toBe(waiterAcquired.ownerId);
    });
    waiter.release();
    const waiterReleased = await waiter.nextEvent("released");
    expect(crashedAcquired.acquiredAt).toBeTypeOf("number");
    const crashedAcquiredAt = crashedAcquired.acquiredAt ?? 0;

    expect(waiterAcquired.ownerId).not.toBe(crashedAcquired.ownerId);
    expect(waiterAcquired.acquiredAt).toBeGreaterThanOrEqual(crashedAcquiredAt + staleMs);
    expect(waiterReleased.releasedAt).toBeGreaterThanOrEqual(waiterAcquired.acquiredAt ?? 0);
    await expect(waiter.exit).resolves.toMatchObject({ code: 0, signal: null });
  });

  test("heartbeat updates are atomic so concurrent readers never see truncated JSON", async () => {
    const lockRoot = await createTrackedTempDir(tempDirectories, "obsidian-e2e-locks-atomic-");
    const vaultPath = "/tmp/atomic-heartbeat-vault";
    const lock = await acquireVaultRunLock({
      heartbeatMs: 5,
      lockRoot,
      staleMs: 5_000,
      vaultName: "dev",
      vaultPath,
    });

    try {
      const metadataPath = path.join(lock.lockDir, "lock.json");
      const initialHeartbeat = lock.metadata.heartbeatAt;
      let observedUpdate = false;

      for (let i = 0; i < 60; i += 1) {
        const raw = await fs.readFile(metadataPath, "utf8");
        const parsed = JSON.parse(raw) as { ownerId: string; heartbeatAt: number };
        expect(parsed.ownerId).toBe(lock.metadata.ownerId);
        if (parsed.heartbeatAt > initialHeartbeat) {
          observedUpdate = true;
        }
        await new Promise((resolve) => setTimeout(resolve, 2));
      }

      expect(observedUpdate).toBe(true);
      await quiesceVaultRunLockHeartbeat(lock);
      const entries = await fs.readdir(lock.lockDir);
      expect(entries).toEqual(["lock.json"]);
    } finally {
      await lock.release();
    }
  });

  test("release is strictly idempotent and never double-decrements refs or deletes another holder's lock", async () => {
    const lockRoot = await createTrackedTempDir(tempDirectories, "obsidian-e2e-locks-idempotent-");
    const vaultPath = "/tmp/idempotent-vault";

    const first = await acquireVaultRunLock({
      heartbeatMs: 10_000,
      lockRoot,
      onBusy: "fail",
      vaultName: "dev",
      vaultPath,
    });
    const second = await acquireVaultRunLock({
      heartbeatMs: 10_000,
      lockRoot,
      onBusy: "fail",
      vaultName: "dev",
      vaultPath,
    });

    // Calling release() multiple times on the first handle must only decrement once.
    await Promise.all([first.release(), first.release()]);
    await first.release();
    await expect(fs.access(first.lockDir)).resolves.toBeUndefined();

    // Now release the second handle; the lock should be removed.
    await second.release();
    await expect(fs.access(first.lockDir)).rejects.toThrow();

    // Acquire a brand-new lock, then call release() again on the already-released handles.
    const third = await acquireVaultRunLock({
      heartbeatMs: 10_000,
      lockRoot,
      onBusy: "fail",
      vaultName: "dev",
      vaultPath,
    });

    await first.release();
    await second.release();
    const inspected = await inspectVaultRunLock({ lockRoot, vaultPath });
    expect(inspected?.metadata.ownerId).toBe(third.metadata.ownerId);

    await third.release();
    await expect(fs.access(third.lockDir)).rejects.toThrow();
  });

  test("release protects a lock whose ownership token changed on disk", async () => {
    const lockRoot = await createTrackedTempDir(tempDirectories, "obsidian-e2e-locks-token-");
    const vaultPath = "/tmp/wrong-token-vault";

    const lock = await acquireVaultRunLock({
      heartbeatMs: 10_000,
      lockRoot,
      vaultName: "dev",
      vaultPath,
    });

    // Simulate another process having taken over the lock directory.
    await fs.writeFile(
      path.join(lock.lockDir, "lock.json"),
      `${JSON.stringify({ ...lock.metadata, ownerId: "new-holder-owner" }, null, 2)}\n`,
      "utf8",
    );

    await lock.release();

    // The replacement holder's lock must still exist untouched.
    const inspected = await inspectVaultRunLock({ lockRoot, vaultPath });
    expect(inspected?.metadata.ownerId).toBe("new-holder-owner");
  });

  test("concurrent stale lock takeovers across processes never delete the winner's fresh lock", async () => {
    const lockRoot = await createTrackedTempDir(tempDirectories, "obsidian-e2e-locks-race-");
    const vaultPath = "/tmp/race-stale-vault";
    const staleMs = 150;

    // Seed a stale lock on disk.
    const lockDir = path.join(
      lockRoot,
      createHash("sha256").update(path.resolve(vaultPath)).digest("hex"),
    );
    await fs.mkdir(lockDir, { recursive: true });
    await fs.writeFile(
      path.join(lockDir, "lock.json"),
      `${JSON.stringify(
        {
          acquiredAt: Date.now() - 60_000,
          cwd: "/tmp/crashed",
          heartbeatAt: Date.now() - 60_000,
          hostname: "crashed-host",
          ownerId: "crashed-owner",
          pid: 1,
          staleMs,
          vaultName: "dev",
          vaultPath,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    // Launch two contenders simultaneously to race on taking over the stale lock.
    const contenderA = spawnVaultLockChild("hold", lockRoot, vaultPath, staleMs);
    const contenderB = spawnVaultLockChild("hold", lockRoot, vaultPath, staleMs);

    const acquiredA = contenderA.nextEvent("acquired", 5_000);
    const acquiredB = contenderB.nextEvent("acquired", 5_000);

    const firstWinner = await Promise.race([
      acquiredA.then((event) => ({
        event,
        handle: contenderA,
        other: contenderB,
        otherAcquired: acquiredB,
      })),
      acquiredB.then((event) => ({
        event,
        handle: contenderB,
        other: contenderA,
        otherAcquired: acquiredA,
      })),
    ]);

    const waited = await firstWinner.other.nextEvent("waited");
    expect(waited.ownerId).toBe(firstWinner.event.ownerId);
    const midState = await inspectVaultRunLock({ lockRoot, staleMs: 5_000, vaultPath });
    expect(midState?.metadata.ownerId).toBe(firstWinner.event.ownerId);

    firstWinner.handle.release();
    await firstWinner.handle.nextEvent("released", 5_000);
    const secondWinner = await firstWinner.otherAcquired;

    expect(secondWinner.ownerId).not.toBe(firstWinner.event.ownerId);

    firstWinner.other.release();
    await firstWinner.other.nextEvent("released", 5_000);
    await expect(contenderA.exit).resolves.toMatchObject({ code: 0, signal: null });
    await expect(contenderB.exit).resolves.toMatchObject({ code: 0, signal: null });
  });

  test("a slow takeover never exposes the lock another process just won", async () => {
    const lockRoot = await createTrackedTempDir(tempDirectories, "obsidian-e2e-locks-slow-");
    const vaultPath = "/tmp/dev-vault";
    const crashed = spawnVaultLockChild("hold-until-killed", lockRoot, vaultPath);
    await crashed.nextEvent("acquired", 5_000);
    crashed.child.kill("SIGKILL");
    await crashed.exit;
    const { lockDir } = (await inspectVaultRunLock({ lockRoot, vaultPath }))!;

    // This process judges the lock stale, but another one takes it over before
    // this one acts. A third then tries while this takeover is under way.
    let winner!: VaultLockChildHandle;
    const interleaved = new Promise<{ thirdWaited: Promise<VaultLockChildEvent> }>((resolve) => {
      renameHook.around = async (from, run) => {
        if (from !== lockDir) return run();
        renameHook.around = undefined;
        winner = spawnVaultLockChild("hold", lockRoot, vaultPath);
        await winner.nextEvent("acquired", 5_000);
        const outcome = run();
        await outcome.catch(() => {});
        const third = spawnVaultLockChild("hold", lockRoot, vaultPath);
        const thirdWaited = third.nextEvent("waited", 5_000);
        await thirdWaited.catch(() => {});
        third.child.kill("SIGKILL");
        await third.exit;
        resolve({ thirdWaited });
        return outcome;
      };
    });
    const acquisition = acquireVaultRunLock({
      heartbeatMs: 50,
      lockRoot,
      vaultName: "dev",
      vaultPath,
    });

    acquisition.catch(() => {});

    const { thirdWaited } = await interleaved;
    const { metadata } = (await inspectVaultRunLock({ lockRoot, vaultPath }))!;
    expect(metadata.pid).toBe(winner.child.pid);
    await expect(thirdWaited).resolves.toMatchObject({ ownerId: metadata.ownerId });

    winner.release();
    await winner.nextEvent("released", 5_000);
    await (await acquisition).release();
  }, 20_000);

  test("takes over a lock directory whose creator was killed before publishing", async () => {
    const lockRoot = await createTrackedTempDir(tempDirectories, "obsidian-e2e-locks-empty-");
    const vaultPath = "/tmp/dev-vault";
    const lockDir = path.join(lockRoot, createHash("sha256").update(vaultPath).digest("hex"));
    await fs.mkdir(lockDir);
    const options = { heartbeatMs: 50, lockRoot, timeoutMs: 500, vaultName: "dev", vaultPath };

    // It may still be about to publish.
    await expect(acquireVaultRunLock(options)).rejects.toThrow("Timed out waiting");

    const abandonedAt = new Date(Date.now() - 16_000);
    await fs.utimes(lockDir, abandonedAt, abandonedAt);
    const lock = await acquireVaultRunLock(options);

    await lock.release();
  });

  test("a lock won after waiting starts with a fresh heartbeat", async () => {
    const lockRoot = await createTrackedTempDir(tempDirectories, "obsidian-e2e-locks-fresh-");
    const vaultPath = "/tmp/dev-vault";
    const holder = spawnVaultLockChild("hold", lockRoot, vaultPath);
    await holder.nextEvent("acquired", 5_000);
    const waited = once(vaultLockEvents, "waited");
    const acquisition = acquireVaultRunLock({
      heartbeatMs: 50,
      lockRoot,
      vaultName: "dev",
      vaultPath,
    });
    await waited;

    const releaseRequestedAt = Date.now();
    holder.release();
    const lock = await acquisition;

    expect(lock.metadata.heartbeatAt).toBeGreaterThanOrEqual(releaseRequestedAt);
    await lock.release();
  });

  test("clearVaultRunLockMarker surfaces non-zero CLI failures instead of masking them", async () => {
    const client = createObsidianClient({
      transport: async (request) => {
        const failedResult = {
          argv: request.argv,
          command: request.bin,
          exitCode: 1,
          stderr: "socket closed",
          stdout: "",
        };
        if (request.allowNonZeroExit) {
          return failedResult;
        }
        throw new ObsidianCommandError("Obsidian command failed with exit code 1", failedResult);
      },
      vault: "dev",
    });

    await expect(clearVaultRunLockMarker(client)).rejects.toBeInstanceOf(ObsidianCommandError);
  });

  test("clearVaultRunLockMarker handles an already-absent marker cleanly", async () => {
    const obsidian = createStubObsidianClient({
      onEval(code) {
        // Execute the generated eval snippet in an isolated scope with no lock marker set.
        return vm.runInNewContext(code, { app: {}, window: {} });
      },
      vaultRoot: "/tmp/dev-vault",
    });

    await expect(clearVaultRunLockMarker(obsidian)).resolves.toBeUndefined();
  });
});

type VaultLockChildMode = "hold" | "hold-until-killed";

interface VaultLockChildHandle {
  child: ChildProcessWithoutNullStreams;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  nextEvent(type: VaultLockChildEvent["type"], timeoutMs?: number): Promise<VaultLockChildEvent>;
  release(): void;
}

function spawnVaultLockChild(
  mode: VaultLockChildMode,
  lockRoot: string,
  vaultPath: string,
  staleMs?: number,
): VaultLockChildHandle {
  const child = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      path.resolve("tests/helpers/vault-lock-child.ts"),
      mode,
      lockRoot,
      vaultPath,
      ...(staleMs ? [String(staleMs)] : []),
    ],
    {
      cwd: process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
    },
  );

  const events: VaultLockChildEvent[] = [];
  const pendingResolvers = new Set<() => void>();
  const stdout = createInterface({ input: child.stdout });
  let exitResult: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  let stderr = "";

  stdout.on("line", (line) => {
    const event = JSON.parse(line) as VaultLockChildEvent;
    events.push(event);

    for (const resolve of pendingResolvers) {
      resolve();
    }
    pendingResolvers.clear();
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => {
      stdout.close();
      exitResult = { code, signal };

      for (const notify of pendingResolvers) {
        notify();
      }
      pendingResolvers.clear();
      resolve(exitResult);
    });
  });

  async function nextEvent(
    type: VaultLockChildEvent["type"],
    timeoutMs = 2_000,
  ): Promise<VaultLockChildEvent> {
    const startedAt = Date.now();

    while (true) {
      const index = events.findIndex((event) => event.type === type || event.type === "error");

      if (index >= 0) {
        const event = events.splice(index, 1).at(0);

        if (!event) {
          continue;
        }

        if (event.type === "error") {
          throw new Error(
            `Child lock worker failed: ${event.message ?? "Unknown error"}\n${stderr}`,
          );
        }

        return event;
      }

      if (Date.now() - startedAt >= timeoutMs) {
        throw new Error(
          `Timed out waiting for child ${type} event.\nstdout events: ${JSON.stringify(events)}\nstderr: ${stderr}`,
        );
      }

      if (exitResult) {
        throw new Error(
          `Child exited before ${type} event: code=${exitResult.code} signal=${exitResult.signal}\nstdout events: ${JSON.stringify(events)}\nstderr: ${stderr}`,
        );
      }

      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          pendingResolvers.delete(wake);
          resolve();
        };

        pendingResolvers.add(wake);
        const timer = setTimeout(wake, timeoutMs - (Date.now() - startedAt));
      });
    }
  }

  const handle = {
    child,
    exit,
    nextEvent,
    release() {
      child.stdin.write("release\n");
      child.stdin.end();
    },
  };
  childProcesses.push(handle);
  return handle;
}

async function expectLockState(
  lockRoot: string,
  vaultPath: string,
  assertState: (state: Awaited<ReturnType<typeof inspectVaultRunLock>>) => void,
  timeoutMs = 2_000,
  staleMs?: number,
): Promise<void> {
  const startedAt = Date.now();
  let lastState: Awaited<ReturnType<typeof inspectVaultRunLock>> = null;

  while (Date.now() - startedAt < timeoutMs) {
    lastState = await inspectVaultRunLock({
      lockRoot,
      staleMs,
      vaultPath,
    });

    try {
      assertState(lastState);
      return;
    } catch {}

    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  assertState(lastState);
}
