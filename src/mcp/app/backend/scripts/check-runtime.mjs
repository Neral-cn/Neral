import { versions } from "node:process";

async function checkRuntime() {
  if (versions.node.split(".")[0] !== "24") {
    throw new Error("Neral M00 requires Node.js 24.x. Found " + versions.node);
  }

  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(":memory:");
  try {
    const { version } = database.prepare("SELECT sqlite_version() AS version").get();
    console.log("Node.js " + versions.node + " | SQLite " + version);
  } finally {
    database.close();
  }
}

try {
  await checkRuntime();
} catch (error) {
  console.error("Neral runtime check failed:", error.message);
  process.exitCode = 1;
}
