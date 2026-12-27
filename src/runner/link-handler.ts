import fs from "node:fs/promises";
import path from "node:path";

import { isolatedProfileArgs } from "../core/launch-command";
import { shellQuote } from "./fs-utils";

// On Linux, Electron opens external links by running `xdg-open` from PATH, and the host
// decides which app, if any, gets an obsidian:// link. Each isolated app finds this
// `xdg-open` first. It starts the app again on the same profile, which hands the link to
// the running instance as a desktop's handler would, and leaves other links to the host.

const binDir = (privateDir: string) => path.join(privateDir, "bin");

export async function writeLinkHandler(
  privateDir: string,
  app: { obsidianApp: string; userDataPath: string },
  hostEnv: NodeJS.ProcessEnv,
): Promise<void> {
  const command = [
    app.obsidianApp,
    "--no-sandbox",
    ...isolatedProfileArgs(app.userDataPath, "linux"),
  ];
  await fs.mkdir(binDir(privateDir), { recursive: true, mode: 0o700 });
  await fs.writeFile(
    path.join(binDir(privateDir), "xdg-open"),
    `#!/bin/sh
case $1 in obsidian:*) exec ${command.map(shellQuote).join(" ")} "$1" ;; esac
export PATH=${shellQuote(hostEnv.PATH ?? "")}
exec xdg-open "$@"
`,
    { mode: 0o700 },
  );
}

/** The env in which an app finds the handler {@link writeLinkHandler} put in `privateDir`. */
export function withLinkHandler(env: NodeJS.ProcessEnv, privateDir: string): NodeJS.ProcessEnv {
  return { ...env, PATH: [binDir(privateDir), env.PATH].filter(Boolean).join(path.delimiter) };
}
