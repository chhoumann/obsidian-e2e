import { shellQuote } from "../runner/fs-utils";
import type { RemoteCommand } from "./run";

export function containerScript(
  command: RemoteCommand,
  args: readonly string[],
  config: string,
  vitest: string | undefined,
  saveLogs: boolean,
): string {
  const flags = `--root /tmp/vaults --profile-root /tmp/p --config ${shellQuote(config)}`;
  const forwarded = args.map(shellQuote).join(" ");
  const cleanup = `finish() {
  status=$?
  set +e
  if [ "$status" -ne 0 ] && [ -d .obsidian-e2e-artifacts ]; then
    cp -R .obsidian-e2e-artifacts /out/
  fi
  if [ "$status" -ne 0 ] || ${saveLogs ? "true" : "false"}; then
    for log in /tmp/*/obsidian.log /tmp/p/*/obsidian.log; do
      if [ -f "$log" ]; then cp "$log" /out/; fi
    done
  fi
  obsidian-e2e stop ${flags}
  exit "$status"
}
trap finish EXIT`;
  if (command === "run")
    return `${cleanup}
obsidian-e2e run ${flags} -- ${forwarded}`;
  const start = `${cleanup}
exports=$(obsidian-e2e start ${flags} --print-env)
eval "$exports"
export HOME="$OBSIDIAN_E2E_OBSIDIAN_HOME" XDG_RUNTIME_DIR="$OBSIDIAN_E2E_OBSIDIAN_HOME"`;
  switch (command) {
    case "test":
      if (!vitest)
        throw new Error("remote test requires vitest.e2e.config.{mts,ts,mjs,js} in the worktree.");
      return `${start}
vitest run --config ${shellQuote(vitest)} ${forwarded}`;
    case "exec":
      if (!args.length) throw new Error("remote exec requires -- <command>");
      return `${start}
${args.length === 1 ? "sh -eu -c " : ""}${forwarded}`;
    case "capture":
      if (!args.length || args[0] === "launch")
        throw new Error(
          "remote capture starts Obsidian automatically. Pass a capture command, e.g. -- screenshot demo.png",
        );
      return `${start}
OBSIDIAN_E2E_CDP_PORT=$(head -n 1 "$HOME/Library/Application Support/obsidian/DevToolsActivePort")
export OBSIDIAN_E2E_CDP_PORT
(cd /out && obsidian-e2e capture ${forwarded})`;
  }
}
