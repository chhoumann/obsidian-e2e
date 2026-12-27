import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { onTestFinished } from "vite-plus/test";

import { pathExists } from "../../src/runner/fs-utils";
import { createTempDir } from "./create-temp-dir";

// Like the real server, it takes the first free display in one step and then
// writes the number to the `-displayfd` descriptor.
const XVFB = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
fs.accessSync(option("-auth"));
let number = 0;
const file = () => __dirname + "/displays/" + number;
for (;;) {
  try {
    fs.writeFileSync(file(), JSON.stringify({ name: ":" + number, pid: process.pid, args }), { flag: "wx" });
    break;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    number += 1;
  }
}
process.on("SIGTERM", () => {
  fs.rmSync(file());
  process.exit(0);
});
fs.writeSync(Number(option("-displayfd")), number + "\\n");
setInterval(() => {}, 60_000);
`;

const APP = `#!/usr/bin/env node
const fs = require("node:fs");
const net = require("node:net");
const { DISPLAY: display, XAUTHORITY: xauthority } = process.env;
const launch = { args: process.argv.slice(2), cwd: process.cwd(), display, pid: process.pid, xauthority };
const file = __dirname + "/launches/" + process.pid;
fs.writeFileSync(file + ".tmp", JSON.stringify(launch));
fs.renameSync(file + ".tmp", file);
const { exitCode, listen } = JSON.parse(fs.readFileSync(__dirname + "/app.json"));
if (listen) {
  const connections = [];
  let dying = false;
  net
    .createServer((socket) => {
      if (dying) return socket.destroy();
      connections.push(socket);
      socket.once("data", () => fs.writeFileSync(__dirname + "/command-received", ""));
    })
    .listen(process.env.XDG_RUNTIME_DIR + "/.obsidian-cli.sock");
  process.on("SIGTERM", () => {
    dying = true;
    for (const socket of connections) socket.destroy();
  });
}
if (exitCode === undefined) setInterval(() => {}, 60_000);
else process.exitCode = exitCode;
`;

// Like the real client, it prints what it gets until the connection ends, and
// only fails when it cannot connect.
const CLI = `#!/usr/bin/env node
const socket = require("node:net").connect(process.env.XDG_RUNTIME_DIR + "/.obsidian-cli.sock");
socket.on("error", () => process.exit(connected ? 0 : 1));
let connected = false;
socket.on("connect", () => {
  connected = true;
  socket.write(JSON.stringify({ argv: process.argv.slice(2) }) + "\\n");
});
socket.pipe(process.stdout);
`;

interface FakeDisplay {
  name: string;
  pid: number;
  args: string[];
}

interface FakeLaunch {
  args: string[];
  cwd: string;
  display?: string;
  pid: number;
  xauthority?: string;
}

/**
 * An `Xvfb` on `path`, and an app that records how it was launched and then
 * keeps running, unless it gets an exit code. With `listen` it takes commands
 * from `cli`, but never answers them. SIGTERM then leaves it as a dying Obsidian is
 * for a moment: its connections are gone, but new ones still succeed.
 */
export async function installXvfbStandIns(
  app: { exitCode?: number; listen?: boolean } = {},
): Promise<{
  app: string;
  cli: string;
  commandReceived: () => Promise<boolean>;
  displays: () => Promise<FakeDisplay[]>;
  isRunning: (pid: number) => boolean;
  launches: () => Promise<FakeLaunch[]>;
  path: string;
}> {
  const dir = await createTempDir("xvfb-stand-ins-");
  await fs.mkdir(path.join(dir, "displays"));
  await fs.mkdir(path.join(dir, "launches"));
  await fs.writeFile(path.join(dir, "Xvfb"), XVFB, { mode: 0o755 });
  await fs.writeFile(path.join(dir, "app"), APP, { mode: 0o755 });
  await fs.writeFile(path.join(dir, "cli"), CLI, { mode: 0o755 });
  await fs.writeFile(path.join(dir, "app.json"), JSON.stringify(app));

  async function records<T>(kind: string): Promise<T[]> {
    const names = (await fs.readdir(path.join(dir, kind))).filter((name) => !name.endsWith("tmp"));
    return Promise.all(
      names.map(
        async (name) => JSON.parse(await fs.readFile(path.join(dir, kind, name), "utf8")) as T,
      ),
    );
  }
  const displays = () => records<FakeDisplay>("displays");
  const launches = () => records<FakeLaunch>("launches");
  const isRunning = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  onTestFinished(async () => {
    for (const { pid } of [...(await displays()), ...(await launches())]) {
      if (isRunning(pid)) process.kill(pid, "SIGKILL");
    }
    await fs.rm(dir, { recursive: true });
  });
  return {
    app: path.join(dir, "app"),
    cli: path.join(dir, "cli"),
    commandReceived: () => pathExists(path.join(dir, "command-received")),
    displays,
    isRunning,
    launches,
    path: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
  };
}
