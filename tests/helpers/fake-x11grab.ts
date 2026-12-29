import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

import { onTestFinished } from "vite-plus/test";

import { createTempDir } from "./create-temp-dir";

// Like the real grab, it starts at once, stamps frames with the wall clock, and
// reports progress and notices the "q" only later. The real ffmpeg then writes
// the frames of that time span with the output options it was given.
const FFMPEG = `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const { ffmpeg, reportDelayMs, stopDelayMs } = require("./grab.json");
const args = process.argv.slice(2);
const run = (argv) => {
  process.exitCode = spawnSync(ffmpeg, argv, { stdio: ["ignore", "ignore", "inherit"] }).status;
};
if (!args.includes("x11grab")) run(args);
else {
  const start = Date.now() / 1000;
  const fps = args[args.indexOf("-framerate") + 1];
  setTimeout(() => console.log("frame=1"), reportDelayMs);
  process.stdin.once("data", () => {
    setTimeout(() => {
      const seconds = Date.now() / 1000 - start;
      const frames = "color=s=64x64:r=" + fps + ":d=" + seconds + ",settb=1/1000000,setpts=PTS+" + start + "/TB";
      run(["-v", "error", "-f", "lavfi", "-i", frames, ...args.slice(args.indexOf("-i") + 2)]);
    }, stopDelayMs);
  });
}
`;

/** A `PATH` whose `ffmpeg` grabs a made-up X display with the given delays. */
export async function installX11GrabStandIn(delays: {
  reportDelayMs: number;
  stopDelayMs: number;
}): Promise<string> {
  const dir = await createTempDir("x11grab-stand-in-");
  onTestFinished(() => fs.rm(dir, { recursive: true }));
  const ffmpeg = execFileSync("which", ["ffmpeg"], { encoding: "utf8" }).trim();
  await fs.writeFile(path.join(dir, "grab.json"), JSON.stringify({ ffmpeg, ...delays }));
  await fs.writeFile(path.join(dir, "ffmpeg"), FFMPEG, { mode: 0o755 });
  return `${dir}${path.delimiter}${process.env.PATH ?? ""}`;
}
