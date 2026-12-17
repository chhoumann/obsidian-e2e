#!/usr/bin/env bash
set -euo pipefail

# After vp pack, check the published files outside the package's own resolution scope.
consumer=$(mktemp -d)
trap 'rm -rf "$consumer"' EXIT
vp pm pack --out "$consumer/obsidian-e2e.tgz"
cp pnpm-workspace.yaml "$consumer/"
node -p 'JSON.stringify({
  packageManager: require("./package.json").packageManager,
  dependencies: { "obsidian-e2e": "file:obsidian-e2e.tgz" }
})' > "$consumer/package.json"
(cd "$consumer" && vp install --no-frozen-lockfile --ignore-scripts)

cat > "$consumer/restart.mts" <<'EOF'
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { repairRunnerAppConfig, runRemote } from "obsidian-e2e/runner";

await writeFile("obsidian-e2e.config.mjs", 'export default { pluginId: "demo" };');
await writeFile("manifest.json", "{}");
await writeFile("main.js", "");
let preview = "";
assert.equal(await runRemote("run", {
  backend: "forge", dryRun: true, stdout: text => { preview += text; },
}), 0);
assert.deepEqual(JSON.parse(preview).files, ["main.js", "manifest.json", "obsidian-e2e.config.mjs", "package.json"]);
console.log("Packed runner previewed remote run on", process.version);

await mkdir(".obsidian");
await writeFile(".obsidian/app.json", "");
const repair: Promise<void> = repairRunnerAppConfig(process.cwd());
await repair;
assert.deepEqual(JSON.parse(await readFile(".obsidian/app.json", "utf8")), {
  settingsPopoutWindow: false, spellcheck: false, trashOption: "local",
});
console.log("Packed runner repaired app.json on", process.version);
EOF

vp exec tsc --ignoreConfig --strict --module nodenext --target es2023 --lib es2023 \
  --types node --typeRoots "$PWD/node_modules/@types" "$consumer/restart.mts"
(cd "$consumer" && node restart.mjs)
