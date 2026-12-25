import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { runInNewContext } from "node:vm";
import { expect, test } from "vite-plus/test";
import { runTool } from "../../src/capture/media";
import { buildDiagnosticsCode } from "../../src/dev/diagnostics";
import { acquireVaultRunLock, inspectVaultRunLock } from "../../src/fixtures/vault-lock";
import { readAsarPackageVersion } from "../../src/runner/version-guard";
import { buildAsar } from "../helpers/asar";
import { getFailureArtifactDirectory } from "../../src/artifacts/failure-artifacts";

test("the first diagnostic survives subsequent console traffic", () => {
  const page = { console: { error: (_message: string) => {} } };
  runInNewContext(buildDiagnosticsCode("reset"), page);
  for (let i = 0; i <= 100; i++) page.console.error(String(i));
  const messages = runInNewContext(buildDiagnosticsCode("consoleMessages"), page) as {
    text: string;
  }[];
  expect(messages[0]?.text).toBe("0");
});

test("capture drains output beyond 16 MiB", async () => {
  const bytes = 16 * 1024 * 1024 + 1;
  const output = await runTool(process.execPath, [
    "-e",
    `process.stdout.write("x".repeat(${bytes}))`,
  ]);
  expect(output.length).toBe(bytes);
});

test("a live local owner survives a paused heartbeat", async () => {
  const lockRoot = await fs.mkdtemp(path.join(os.tmpdir(), "live-owner-"));
  const options = { lockRoot, vaultName: "test", vaultPath: lockRoot, staleMs: 1 };
  const lock = await acquireVaultRunLock(options);
  try {
    await fs.writeFile(
      path.join(lock.lockDir, "lock.json"),
      JSON.stringify({ ...lock.metadata, heartbeatAt: 0 }),
    );
    expect((await inspectVaultRunLock(options))?.isStale).toBe(false);
  } finally {
    await lock.release();
    await fs.rm(lockRoot, { recursive: true, force: true });
  }
});

test("invalid Pickle size is rejected even with parseable JSON", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bad-pickle-"));
  try {
    const archive = buildAsar("1.2.3");
    archive.writeUInt32LE(0, 8);
    const file = path.join(dir, "bad.asar");
    await fs.writeFile(file, archive);
    expect(await readAsarPackageVersion(file)).toBeNull();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("artifact names reserve the suffix byte length", () => {
  const dir = getFailureArtifactDirectory("out", { name: "x".repeat(300), id: "test_é" });
  expect(Buffer.byteLength(path.basename(dir))).toBe(255);
});
