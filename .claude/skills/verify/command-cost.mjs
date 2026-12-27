// Prints how many CLI processes and how much time each kind of command takes
// against the instance that `obsidian-e2e start --print-env` describes.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createObsidianClient, resolveObsidianEnvOptions } from "../../../dist/index.mjs";

const run = promisify(execFile);
let processes = 0;
const client = createObsidianClient({
  ...resolveObsidianEnvOptions(),
  transport: async ({ argv, bin, env, signal }) => {
    processes++;
    const { stdout, stderr } = await run(bin, argv, { env, killSignal: "SIGKILL", signal });
    return { argv, command: bin, exitCode: 0, stderr, stdout };
  },
});
const recoverable = { recoverable: true };
const cdp = (method, params) =>
  client.exec("dev:cdp", { method, params: JSON.stringify(params) }, recoverable);
const wait = (ms) => `new Promise((resolve) => setTimeout(() => resolve(1), ${ms}))`;

const commands = [
  ["version", 20, 1, () => client.exec("version", {}, recoverable)],
  [
    "dev:cdp key",
    20,
    1,
    () => cdp("Input.dispatchKeyEvent", { type: "keyUp", code: "ShiftLeft", key: "Shift" }),
  ],
  ["dev:cdp evaluate", 20, 1, () => cdp("Runtime.evaluate", { expression: "document.body" })],
  ["eval, 50 ms", 10, 1, () => client.exec("eval", { code: wait(50) }, recoverable)],
  ["eval, 1 s", 3, 4, () => client.exec("eval", { code: wait(1_000) }, recoverable)],
];

await client.exec("version", {}, recoverable);
const rows = [];
for (const [command, calls, most, call] of commands) {
  processes = 0;
  const start = performance.now();
  for (let index = 0; index < calls; index++) await call();
  const ms = Math.round((performance.now() - start) / calls);
  rows.push({ command, "processes per call": processes / calls, "ms per call": ms });
  if (processes > calls * most) process.exitCode = 1;
}
console.table(rows);
