import { executeCommand } from "../../core/transport";
import type { ExecFileFn } from "../launch";

export const execFileAdb: ExecFileFn = async (file, args, options = {}) => {
  const { stdout, stderr, exitCode } = await executeCommand({
    bin: file,
    argv: [...args],
    env: options.env,
    signal: options.signal,
    timeoutMs: options.timeout,
    allowNonZeroExit: true,
  });
  if (exitCode) throw new Error(`${file} exited ${exitCode}: ${stderr || stdout}`);
  return { stdout, stderr };
};
