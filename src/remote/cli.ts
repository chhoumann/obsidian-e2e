import { parseArgs } from "node:util";
import { runRemote, type RemoteOptions } from "./run";

const help = `obsidian-e2e remote <test|run|exec|capture> [flags] [-- <args>]

Run Vitest, an Obsidian CLI command, a shell command or a capture on Linux Xvfb.
  --backend auto|forge|docker   Prefer Forge when available
  --image <name>               Container image (default obsidian-e2e:1)
  --worktree <dir>             Local plugin directory
  --config <file>              Config relative to the worktree
  --include <path>             Stage an extra worktree path (repeatable)
  --no-build                   Use existing plugin artifacts
  --dry-run                    Print files and argv without building or submitting
  --save-logs                  Save Obsidian logs even on success
  --out-dir <dir>              Docker output directory
  --host <name>                Pin a Forge worker (exclusive with --permanent-only)
  --project <name>             Forge project (default plugin ID)
  --timeout <duration>         Forge timeout (default 10m)
  --label <name>               Extra required Forge label (repeatable, linux always required)
  --idempotency-key <key>      Forge submission key
  --permanent-only             Restrict Forge to permanent workers`;

export async function runRemoteCli(
  argv: readonly string[],
  io: Pick<RemoteOptions, "env" | "cwd" | "stdout">,
): Promise<number> {
  const [command, ...args] = argv;
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      backend: { type: "string" },
      image: { type: "string" },
      worktree: { type: "string" },
      config: { type: "string" },
      include: { type: "string", multiple: true },
      label: { type: "string", multiple: true },
      host: { type: "string" },
      project: { type: "string" },
      timeout: { type: "string" },
      "idempotency-key": { type: "string" },
      "out-dir": { type: "string" },
      "permanent-only": { type: "boolean" },
      "dry-run": { type: "boolean" },
      "no-build": { type: "boolean" },
      "save-logs": { type: "boolean" },
    },
  });
  if (!command || command === "--help" || command === "-h" || values.help) {
    (io.stdout ?? ((text: string) => process.stdout.write(text)))(help + "\n");
    return 0;
  }
  if (command !== "test" && command !== "run" && command !== "exec" && command !== "capture")
    throw new Error(`Unknown remote command: ${command}\n${help}`);
  return runRemote(command, {
    ...io,
    args: positionals,
    backend: values.backend as RemoteOptions["backend"],
    image: values.image,
    host: values.host,
    project: values.project,
    timeout: values.timeout,
    worktree: values.worktree,
    config: values.config,
    include: values.include,
    labels: values.label,
    idempotencyKey: values["idempotency-key"],
    outDir: values["out-dir"],
    permanentOnly: values["permanent-only"],
    noBuild: values["no-build"],
    saveLogs: values["save-logs"],
    dryRun: values["dry-run"],
  });
}
