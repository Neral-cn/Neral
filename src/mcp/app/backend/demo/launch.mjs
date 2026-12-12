import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const port = Number(process.env.PORT || 4317);
const url = "http://127.0.0.1:" + port + "/";

async function isReady() {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(800) });
    return (
      response.ok &&
      (await response.text()).includes("<title>项目 · 协作工作台</title>")
    );
  } catch {
    return false;
  }
}

function openBrowser() {
  const browser = spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], {
    stdio: "ignore",
    windowsHide: true,
    detached: true,
  });
  browser.on("error", () => console.log("Open " + url + " in your browser."));
  browser.unref();
}

if (await isReady()) {
  openBrowser();
} else {
  const server = spawn(
    process.execPath,
    [fileURLToPath(new URL("./server.mjs", import.meta.url))],
    {
      stdio: "inherit",
    },
  );
  server.on("exit", (code) => {
    process.exitCode = code || 0;
  });
  for (let attempt = 0; attempt < 40 && server.exitCode === null; attempt++) {
    if (await isReady()) {
      openBrowser();
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}
