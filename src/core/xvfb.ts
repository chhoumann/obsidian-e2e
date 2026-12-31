import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";

import { untilAborted } from "./deadline";
import { errorHasCode, InstanceLostError } from "./errors";

export const AUTH_FILE = "Xauthority";
const LOG_FILE = "xvfb.log";

export interface XvfbOptions {
  /** Holds the X authority file and the server log. */
  dir: string;
  /** `WxHxDepth` */
  screen: string;
}

export interface PrivateDisplay {
  pid: number;
  /** `DISPLAY` and `XAUTHORITY` for the display's clients. */
  env: { DISPLAY: string; XAUTHORITY: string };
  /** Aborts with a {@link InstanceLostError} when the server ends. */
  lost: AbortSignal;
  stop: () => void;
}

export function describeExit(code: number | null, signal: NodeJS.Signals | null): string {
  return signal ? `was killed by ${signal}` : `exited with code ${code}`;
}

/**
 * Start an Xvfb that outlives this process, and resolve once it accepts clients.
 * `-displayfd` makes the server claim a free display itself and report which one,
 * so servers that start at the same moment never share a display.
 */
export async function startXvfb(
  { dir, screen }: XvfbOptions,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal = new AbortController().signal,
): Promise<PrivateDisplay> {
  signal.throwIfAborted();
  const authFile = path.join(dir, AUTH_FILE);
  await fs.writeFile(authFile, xauthority(), { mode: 0o600 });
  const log = await fs.open(path.join(dir, LOG_FILE), "w", 0o600);
  const child = spawn(
    "Xvfb",
    ["-displayfd", "3", "-auth", authFile, "-screen", "0", screen, "-nolisten", "tcp"],
    { detached: true, env, stdio: ["ignore", log.fd, log.fd, "pipe"] },
  );
  const reported = child.stdio[3] as Readable;
  const lost = new AbortController();
  let display: string | undefined;

  const started = new Promise<string>((resolve, reject) => {
    child.once("error", (error) => {
      reject(
        errorHasCode(error, "ENOENT")
          ? new Error(
              "Cannot find Xvfb in PATH. Install it (the xvfb package on Debian and Ubuntu), " +
                "or set DISPLAY to a running X server.",
            )
          : error,
      );
    });
    child.once("exit", (code, killedBy) => {
      const how = describeExit(code, killedBy);
      if (display) {
        // Xvfb only exits with 0 when it is told to stop, which happens when Obsidian exits.
        const what =
          code === 0
            ? `Obsidian exited, or its private display ${display} was stopped`
            : `Lost the private display ${display}: Xvfb ${how}`;
        lost.abort(new InstanceLostError(`${what}. Logs: ${dir}`));
      } else {
        reject(new Error(`Xvfb ${how} before it opened a display. Logs: ${dir}`));
      }
    });
    let text = "";
    reported.setEncoding("utf8").on("data", (chunk: string) => {
      text += chunk;
      if (!text.endsWith("\n")) return;
      display = `:${text.trim()}`;
      resolve(display);
    });
  });

  try {
    const DISPLAY = await untilAborted(started, signal);
    return {
      pid: child.pid as number,
      env: { DISPLAY, XAUTHORITY: authFile },
      lost: lost.signal,
      stop: () => child.kill(),
    };
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    reported.destroy();
    child.unref();
    await log.close();
  }
}

/**
 * An X authority file with a new cookie. Its one entry is for any host and any
 * display, because the server only picks its display number after reading it.
 */
function xauthority(): Buffer {
  const familyWild = Buffer.from([0xff, 0xff]);
  const field = (value: Buffer) => {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(value.length);
    return Buffer.concat([length, value]);
  };
  const [anyHost, anyDisplay] = [Buffer.alloc(0), Buffer.alloc(0)];
  const fields = [anyHost, anyDisplay, Buffer.from("MIT-MAGIC-COOKIE-1"), randomBytes(16)];
  return Buffer.concat([familyWild, ...fields.map(field)]);
}
