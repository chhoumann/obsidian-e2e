import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { onTestFinished } from "vite-plus/test";

import { createTempDir } from "./create-temp-dir";

// Like the real grab, it stamps frames with the wall clock, and reports
// progress and notices the "q" only later. After a stall it catches up with a
// burst of grabs. The real ffmpeg then writes the frames with the options given.
const FFMPEG = `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const { ffmpeg, reportDelayMs = 0, stopDelayMs = 0, stallMs = 0 } = require("./grab.json");
const args = process.argv.slice(2);
const run = (argv) => {
  process.exitCode = spawnSync(ffmpeg, argv, { stdio: ["ignore", "inherit", "inherit"] }).status;
};
if (!args.includes("x11grab")) run(args);
else {
  const fps = Number(args[args.indexOf("-framerate") + 1]);
  // Grabs happen just past the middle of each 1/fps step of the wall clock, so
  // rounding their timestamps to that step would move them by almost half of it.
  const start = (Math.floor((Date.now() / 1000) * fps) - 0.45) / fps;
  setTimeout(() => console.log("frame=1"), reportDelayMs);
  process.stdin.once("data", () => {
    setTimeout(() => {
      const white = fs.existsSync(__dirname + "/white") ? fs.readFileSync(__dirname + "/white", "utf8") / 1000 - start : 1e9;
      const stalled = 0.09 + stallMs / 1000;
      const frames = [
        "color=black:s=64x64:r=" + fps + ":d=" + (Date.now() / 1000 - start),
        "settb=1/1000000",
        "drawbox=color=white:t=fill:enable='gte(t," + white + ")'",
        "setpts='(if(between(T,0.09," + stalled + ")," + stalled + "+(T-0.09)/20,T)+" + start + ")/TB'",
      ];
      const output = args.slice(args.indexOf("-i") + 2);
      run(["-v", "error", "-progress", "pipe:1", "-f", "lavfi", "-i", frames.join(), ...output]);
    }, stopDelayMs);
  });
}
`;

/** A `PATH` whose `ffmpeg` grabs a made-up black X display, until it turns white. */
export async function installX11GrabStandIn(
  options: { reportDelayMs?: number; stopDelayMs?: number; stallMs?: number } = {},
): Promise<{ path: string; turnWhite: () => void }> {
  const dir = await createTempDir("x11grab-stand-in-");
  onTestFinished(() => fs.rm(dir, { recursive: true }));
  const ffmpeg = execFileSync("which", ["ffmpeg"], { encoding: "utf8" }).trim();
  await fs.writeFile(path.join(dir, "grab.json"), JSON.stringify({ ffmpeg, ...options }));
  await fs.writeFile(path.join(dir, "ffmpeg"), FFMPEG, { mode: 0o755 });
  return {
    path: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
    turnWhite: () => writeFileSync(path.join(dir, "white"), String(Date.now())),
  };
}
