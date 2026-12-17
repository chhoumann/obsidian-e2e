import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { runObsidianE2ECli, runRemote } from "../../src/runner";
import { cleanupTempDirectories, createTempDir } from "../helpers/create-temp-dir";

const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanupTempDirectories(dirs);
});

async function fixture(extra = "", config = "obsidian-e2e.config.mjs") {
  const cwd = await createTempDir(dirs, "remote-");
  const write = async (name: string, contents = "", mode = 0o644) => {
    const file = path.join(cwd, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, contents, { mode });
  };
  await write(
    config,
    `export default {pluginId:"demo",buildCommand:"echo built > main.js",${extra}}`,
  );
  await write("manifest.json", "{}");
  await write("package.json", "{}");
  await write("main.js", "original");
  await write("vitest.e2e.config.mts");
  await write("tests/e2e/demo.test.ts");
  return { cwd, write };
}

async function preview(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  let output = "";
  const result = await runObsidianE2ECli(["remote", args[0]!, "--dry-run", ...args.slice(1)], {
    cwd,
    env,
    stdout: (text) => {
      output += text;
    },
  });
  expect(result).toBe(0);
  return JSON.parse(output) as { files: string[]; argv: string[] };
}

test("builds before staging, submits a physical allowlist and removes it on backend failure", async () => {
  const { cwd, write } = await fixture('remote:{include:["lib"]}');
  const outside = await createTempDir(dirs, "external-");
  const link = path.join(cwd, "tmp-link");
  await fs.symlink(outside, link);
  vi.stubEnv("TMPDIR", link);
  for (const name of [
    "lib/helper.ts",
    "lib/.env.local",
    "lib/.git/HEAD",
    "lib/node_modules/native.node",
    "lib/vault/.obsidian/app.json",
    "lib/vault/Note.md",
    "tests/e2e/.private",
    "node_modules/mac.node",
    ".env",
    "unrelated",
    "extra",
    "more",
  ]) {
    await write(name);
  }
  await fs.symlink(outside, path.join(cwd, "tests/e2e/link"));
  await write(
    "fake-forge",
    `#!${process.execPath}
const fs=require("node:fs");
const args=process.argv.slice(2);
const source=args[args.indexOf("--source")+1];
const files=fs.readdirSync(source,{recursive:true}).filter(file=>!fs.lstatSync(source+"/"+file).isDirectory()).sort();
fs.writeFileSync("result",JSON.stringify({source,files,artifact:fs.readFileSync(source+"/main.js","utf8")}));
process.exit(17);`,
    0o755,
  );
  const code = await runObsidianE2ECli(
    ["remote", "test", "--include", "extra", "--include", "more"],
    { cwd, env: { PATH: cwd + ":/bin", OBSIDIAN_E2E_FORGE_BIN: "fake-forge" } },
  );
  expect(code).toBe(17);
  const result = JSON.parse(await fs.readFile(path.join(cwd, "result"), "utf8"));
  expect(result.artifact).toBe("built\n");
  expect(result.files).toEqual([
    "extra",
    "lib/helper.ts",
    "main.js",
    "manifest.json",
    "more",
    "obsidian-e2e.config.mjs",
    "package.json",
    "tests/e2e/demo.test.ts",
    "vitest.e2e.config.mts",
  ]);
  expect(path.dirname(result.source)).toBe(await fs.realpath(outside));
  await expect(fs.stat(result.source)).rejects.toMatchObject({ code: "ENOENT" });
});

test.each([
  "../outside",
  "lib/../main.js",
  "/etc/passwd",
  "node_modules/file",
  ".env.local",
  "lib/.git/HEAD",
  ".obsidian-e2e-vaults/Note",
  "link",
  "link/file",
  "vault/Note.md",
  ".",
])("refuses unsafe include %s", async (input) => {
  const { cwd, write } = await fixture();
  await fs.symlink(await createTempDir(dirs, "outside-"), path.join(cwd, "link"));
  await write("vault/.obsidian/app.json");
  await expect(preview(cwd, ["run", "--backend", "forge", "--include", input])).rejects.toThrow(
    /Unsafe remote path|symlink|vault/,
  );
});

test("rejects linked configs before import and linked plugin artifacts", async () => {
  const { cwd } = await fixture('pluginArtifacts:["alias"]');
  await fs.symlink("main.js", path.join(cwd, "alias"));
  await fs.symlink("obsidian-e2e.config.mjs", path.join(cwd, "linked.mjs"));
  await expect(
    preview(cwd, ["run", "--backend", "forge", "--config", "linked.mjs"]),
  ).rejects.toThrow(/symlink: linked.mjs/);
  await expect(preview(cwd, ["run", "--backend", "forge"])).rejects.toThrow(/symlink: alias/);
});

test("reports a missing artifact after the build and respects --no-build", async () => {
  const { cwd } = await fixture('pluginArtifacts:["main.js","styles.css"]');
  await expect(runRemote("test", { cwd, backend: "forge", noBuild: true })).rejects.toThrow(
    /Missing plugin artifact "styles.css"/,
  );
  expect(await fs.readFile(path.join(cwd, "main.js"), "utf8")).toBe("original");
  await expect(runRemote("test", { cwd, backend: "forge" })).rejects.toThrow(
    /Missing plugin artifact "styles.css"/,
  );
  expect(await fs.readFile(path.join(cwd, "main.js"), "utf8")).toBe("built\n");
});

test.each(["test", "run", "exec", "capture"])(
  "dry-run %s selects executable Forge first, with mandatory Linux placement and no side effects",
  async (command) => {
    const { cwd, write } = await fixture();
    await write("forge", "#!/bin/sh\ntouch executed", 0o755);
    await write("docker", "#!/bin/sh\ntouch executed", 0o755);
    const before = await fs.readdir(cwd);
    const { files, argv } = await preview(cwd, [command, "--", "screenshot", "demo.png"], {
      PATH: cwd,
    });
    expect(files).toContain("tests/e2e/demo.test.ts");
    expect(argv).toEqual([
      "forge",
      "run",
      "--name",
      `Obsidian E2E ${command}: demo`,
      "--project",
      "demo",
      "--image",
      "obsidian-e2e:1",
      "--label",
      "linux",
      "--source",
      expect.any(String),
      "--timeout",
      "10m",
      "--idempotency-key",
      expect.stringMatching(`^obsidian-e2e:demo:${command}:[0-9]+-`),
      "--",
      "obsidian-xvfb",
      "sh",
      "-eu",
      "-c",
      expect.any(String),
    ]);
    for (const flag of ["--host", "--pool", "--allow-paid", "--cache", "--permanent-only"])
      expect(argv).not.toContain(flag);
    const script = argv.at(-1)!;
    expect(script).toContain("trap finish EXIT");
    expect(script).toContain("obsidian-e2e stop --root /tmp/vaults");
    expect(script).toContain("'screenshot' 'demo.png'");
    if (command === "capture") {
      expect(script).toContain("DevToolsActivePort");
      expect(script).toContain("cd /out && obsidian-e2e capture");
    }
    await expect(fs.stat(argv[argv.indexOf("--source") + 1]!)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await fs.readdir(cwd)).toEqual(before);
    expect(await fs.readFile(path.join(cwd, "main.js"), "utf8")).toBe("original");
  },
);

test("Forge combines extra labels, honors CLI > env > config and forwards custom config", async () => {
  const { cwd } = await fixture(
    'remote:{labels:["gpu","linux"],image:"configured",timeout:"3m"},defaultCommand:["read","file=Some note"]',
    "cfg/runner.mjs",
  );
  const args = ["run", "--backend", "forge", "--config", "cfg/runner.mjs"];
  const env = {
    OBSIDIAN_E2E_FORGE_TIMEOUT: "4m",
    OBSIDIAN_E2E_FORGE_IMAGE: "env",
    OBSIDIAN_E2E_FORGE_BIN: "my-forge",
  };
  expect((await preview(cwd, args)).argv).toEqual(expect.arrayContaining(["configured", "3m"]));
  expect((await preview(cwd, args, env)).argv).toEqual(
    expect.arrayContaining(["my-forge", "env", "4m"]),
  );
  const { argv, files } = await preview(
    cwd,
    [
      ...args,
      "--label",
      "fast",
      "--label",
      "ssd",
      "--permanent-only",
      "--project",
      "custom",
      "--timeout",
      "5m",
      "--image",
      "cli",
      "--idempotency-key",
      "stable",
    ],
    env,
  );
  expect(files).toContain("cfg/runner.mjs");
  expect(argv.filter((_, index) => argv[index - 1] === "--label")).toEqual([
    "linux",
    "gpu",
    "fast",
    "ssd",
  ]);
  expect(argv).toEqual(
    expect.arrayContaining(["cli", "5m", "--permanent-only", "custom", "stable"]),
  );
  expect(argv.at(-1)).toContain(
    "obsidian-e2e run --root /tmp/vaults --profile-root /tmp/p --config 'cfg/runner.mjs' -- 'read' 'file=Some note'",
  );
  await expect(preview(cwd, [...args, "--timeout", "0s"])).rejects.toThrow(
    /positive Forge timeout/,
  );
});

test("auto skips non-executables, uses offline Docker mounts and fails when neither exists", async () => {
  const { cwd, write } = await fixture();
  await write("forge");
  await expect(preview(cwd, ["run"], { PATH: cwd })).rejects.toThrow(/Install Forge or Docker/);
  await write("docker", "", 0o755);
  const { argv } = await preview(cwd, ["exec", "--out-dir", "result", "--", "echo $HOME"], {
    PATH: cwd,
  });
  expect(argv).toEqual([
    "docker",
    "run",
    "--rm",
    "--init",
    "--network=none",
    "--read-only",
    "--tmpfs",
    "/tmp:exec,nosuid,nodev",
    "-v",
    expect.stringMatching(/:\/work$/),
    "-v",
    cwd + "/result:/out",
    "-w",
    "/work",
    "obsidian-e2e:1",
    "obsidian-xvfb",
    "sh",
    "-eu",
    "-c",
    expect.stringContaining("sh -eu -c 'echo $HOME'"),
  ]);
  await expect(fs.stat(path.join(cwd, "result"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("test shell preserves argv, uses isolated HOME and stops on start or Vitest failure", async () => {
  const { cwd, write } = await fixture();
  await write(
    "obsidian-e2e",
    `#!/bin/sh
echo "$1" >> calls
if [ "$1" = start ]; then
 echo "export OBSIDIAN_E2E_OBSIDIAN_HOME=/tmp/private"
 exit "$START"
fi`,
    0o755,
  );
  await write(
    "vitest",
    `#!/bin/sh
printf '%s\\n' "$HOME" "$XDG_RUNTIME_DIR" "$@" >> calls
exit 9`,
    0o755,
  );
  const special = "it's $(exit 4) $HOME";
  const { argv } = await preview(cwd, ["test", "--", "-t", special], {
    OBSIDIAN_E2E_REMOTE_BACKEND: "docker",
  });
  for (const start of ["7", "0"]) {
    await write("calls");
    const script = argv.at(-1)!.replaceAll("/tmp/", "./tmp/").replaceAll("/out/", "./out/");
    const result = spawnSync("sh", ["-eu", "-c", script], {
      cwd,
      env: { PATH: cwd + ":/bin", START: start },
    });
    expect(result.status).toBe(start === "7" ? 7 : 9);
    expect(await fs.readFile(path.join(cwd, "calls"), "utf8")).toBe(
      start === "7"
        ? "start\nstop\n"
        : `start
/tmp/private
/tmp/private
run
--config
vitest.e2e.config.mts
-t
${special}
stop
`,
    );
  }
});

test("Forge pins one Linux host using CLI, environment, then config precedence", async () => {
  const { cwd } = await fixture('remote:{host:"configured"}');
  const args = ["run", "--backend", "forge"];
  const env = { OBSIDIAN_E2E_FORGE_HOST: "environment" };
  for (const [request, expected] of [
    [await preview(cwd, args), "configured"],
    [await preview(cwd, args, env), "environment"],
    [await preview(cwd, [...args, "--host", "chosen"], env), "chosen"],
  ] as const) {
    const flags = request.argv.slice(0, request.argv.indexOf("--"));
    expect(flags.filter((_, i) => flags[i - 1] === "--host")).toEqual([expected]);
    expect(flags[flags.indexOf("--label") + 1]).toBe("linux");
    for (const flag of ["--permanent-only", "--pool", "--allow-paid", "--cache"])
      expect(flags).not.toContain(flag);
  }
});

test("rejects --permanent-only with any source of Forge host", async () => {
  const { cwd } = await fixture();
  const args = ["run", "--backend", "forge", "--permanent-only"];
  const conflict = /--host.*--permanent-only/;
  await expect(preview(cwd, [...args, "--host", "worker"])).rejects.toThrow(conflict);
  await expect(preview(cwd, args, { OBSIDIAN_E2E_FORGE_HOST: "worker" })).rejects.toThrow(conflict);
  const configured = await fixture('remote:{host:"worker"}');
  await expect(preview(configured.cwd, args)).rejects.toThrow(conflict);
});

test.each(["", "  ", "-worker", " --pool"])("rejects invalid Forge host %j", async (host) => {
  const { cwd } = await fixture();
  const args = ["test", "--backend", "forge"];
  await expect(preview(cwd, [...args, "--host=" + host])).rejects.toThrow(/--host/);
  await expect(preview(cwd, args, { OBSIDIAN_E2E_FORGE_HOST: host })).rejects.toThrow(/--host/);
  const configured = await fixture(`remote:{host:${JSON.stringify(host)}}`);
  await expect(preview(configured.cwd, args)).rejects.toThrow(/remote.host|--host/);
});

test("auto cannot silently run a pinned job on Docker", async () => {
  const { cwd, write } = await fixture();
  await write("docker", "", 0o755);
  await expect(
    preview(cwd, ["test"], { PATH: cwd, OBSIDIAN_E2E_FORGE_HOST: "worker" }),
  ).rejects.toThrow(/--host.*Forge/);
});

test("explicit Docker ignores Forge defaults but refuses an explicit host pin", async () => {
  const { cwd } = await fixture('remote:{host:"worker"}');
  const args = ["run", "--backend", "docker"];
  const { argv } = await preview(cwd, args, { OBSIDIAN_E2E_FORGE_HOST: "other" });
  expect(argv[0]).toBe("docker");
  expect(argv).not.toContain("--host");
  await expect(preview(cwd, [...args, "--host", "worker"])).rejects.toThrow(
    /--host requires Forge/,
  );
});
