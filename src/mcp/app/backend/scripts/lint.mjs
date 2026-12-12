import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const ignoredDirectories = new Set([
  ".git", ".neral", "credentials", "coverage", "data", "dist", "invites",
  "logs", "node_modules", "secrets", "sessions", "tokens",
]);
const extensions = new Set([".cjs", ".js", ".mjs"]);

function* javascriptFiles(directory) {
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, item.name);
    if (item.isDirectory() && !ignoredDirectories.has(item.name)) {
      yield* javascriptFiles(path);
    } else if (item.isFile() && extensions.has(extname(item.name))) {
      yield path;
    }
  }
}

let checked = 0;
let failed = 0;
for (const path of javascriptFiles(root)) {
  const result = spawnSync(process.execPath, ["--check", path], {
    stdio: "inherit",
    windowsHide: true,
  });
  checked++;
  if (result.status !== 0) {
    failed++;
    console.error("Syntax check failed:", relative(root, path), result.error?.message ?? "");
  }
}

console.log("JavaScript syntax checks:", checked - failed, "/", checked, "passed.");
if (failed > 0) process.exitCode = 1;
