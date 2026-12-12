import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { secretFor } from "../src/domain/values.mjs";
import { configuredPort, dataDirectory } from "../src/api/server.mjs";

try {
  const origin = "http://127.0.0.1:" + configuredPort();
  const key = readFileSync(join(dataDirectory(), "host.key"));
  const response = await fetch(origin + "/api/health", { signal: AbortSignal.timeout(2500) });
  const health = await response.json();
  if (!response.ok || health.service !== "neral" || health.host_id !== "neral-" + secretFor(key, "host", "identity")) {
    throw new Error("The selected port belongs to a different host");
  }
  const url = origin + "/#setup=" + secretFor(key, "owner", "bootstrap");
  const [command, ...args] = process.platform === "win32"
    ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
    : [process.platform === "darwin" ? "open" : "xdg-open", url];
  const browser = spawn(command, args, { stdio: "ignore", windowsHide: true, detached: true });
  browser.on("error", () => { process.exitCode = 1; console.error("Could not open the default browser."); });
  browser.unref();
} catch (error) {
  console.error("Could not open Neral:", error.message);
  process.exitCode = 1;
}
