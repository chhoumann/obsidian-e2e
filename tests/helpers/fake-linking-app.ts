import fs from "node:fs/promises";
import path from "node:path";

// Started with a link, Obsidian hands it to the instance that owns the profile. Started
// without one, this app clicks the link in `$HOME/click`, which Electron opens by
// running `xdg-open` from PATH.
const APP = `#!/bin/sh
profile=\${XDG_CONFIG_HOME:-$HOME/.config}/obsidian
for arg; do
  case $arg in --user-data-dir=*) profile=\${arg#*=} ;; esac
done
case $arg in
  obsidian:*) printf '%s\\n' "$arg" >> "$profile/received"; exit ;;
esac
read -r link < "$HOME/click" || exit 0
xdg-open "$link"
echo "$?" > "$HOME/opened"
`;

export async function installLinkingApp(dir: string): Promise<string> {
  const app = path.join(dir, "it's obsidian");
  await fs.writeFile(app, APP, { mode: 0o755 });
  return app;
}

/** The links an instance was handed, and the exit code of the `xdg-open` its click ran. */
export async function readLinks(profile: { home: string; userDataPath: string }): Promise<{
  received: string[];
  opened: number;
}> {
  const opened = Number(await fs.readFile(path.join(profile.home, "opened"), "utf8"));
  const received = await fs
    .readFile(path.join(profile.userDataPath, "received"), "utf8")
    .catch(() => "");
  return { received: received.split("\n").filter(Boolean), opened };
}
