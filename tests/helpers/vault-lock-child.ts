import process from "node:process";
import { once } from "node:events";
import { mkdirSync, rmdirSync } from "node:fs";
import path from "node:path";

const vaultLockModulePath = new URL("../../src/fixtures/vault-lock.ts", import.meta.url);
const { acquireVaultRunLock, vaultLockEvents }: typeof import("../../src/fixtures/vault-lock") =
  await import(vaultLockModulePath.href);

type VaultLockChildMode = "hold" | "hold-until-killed";

const [, , modeArg, lockRoot, vaultPath, staleMsArg] = process.argv;

const mode = modeArg as VaultLockChildMode | undefined;

if (!mode || !lockRoot || !vaultPath) {
  await writeEvent({
    message: "Usage: vault-lock-child.ts <mode> <lockRoot> <vaultPath> [staleMs]",
    type: "error",
  });
  process.exitCode = 1;
} else {
  try {
    const staleMs = staleMsArg ? Number(staleMsArg) : undefined;
    vaultLockEvents.once("waited", (ownerId) => {
      void writeEvent({ ownerId, type: "waited" });
    });
    const activeHolder = path.join(lockRoot, "active-holder");
    const lock = await acquireVaultRunLock({
      heartbeatMs: 50,
      lockRoot,
      onBusy: "wait",
      staleMs,
      timeoutMs: 5_000,
      vaultName: "dev",
      vaultPath,
    });

    // An overlapping holder fails this atomic mkdir, so exclusivity is checked
    // without comparing clocks. It lives outside the lock dir that release() renames.
    if (mode === "hold") {
      try {
        mkdirSync(activeHolder);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EEXIST") {
          throw new Error("Overlapping vault lock holders", { cause: error });
        }
        throw error;
      }
    }

    await writeEvent({
      acquiredAt: Date.now(),
      ownerId: lock.metadata.ownerId,
      pid: process.pid,
      type: "acquired",
    });

    if (mode === "hold-until-killed") {
      process.stdin.resume();
      await once(process.stdin, "end");
    }

    if (mode === "hold") {
      process.stdin.resume();
      await Promise.race([once(process.stdin, "data"), once(process.stdin, "end")]);
      rmdirSync(activeHolder);
    }

    await lock.release();
    await writeEvent({
      releasedAt: Date.now(),
      type: "released",
    });
  } catch (error) {
    await writeEvent({
      message: error instanceof Error ? error.message : String(error),
      type: "error",
    });
    process.exitCode = 1;
  }
}

export interface VaultLockChildEvent {
  acquiredAt?: number;
  message?: string;
  ownerId?: string;
  pid?: number;
  releasedAt?: number;
  type: "acquired" | "error" | "released" | "waited";
}

async function writeEvent(event: VaultLockChildEvent): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(event)}\n`, (error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}
