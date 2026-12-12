import { once } from "node:events";
import { readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createNetworkIntegration } from "../net/integration.mjs";
import { secretFor } from "../domain/values.mjs";
import { openDatabase } from "../store/database.mjs";
import { createHostHttp } from "./http.mjs";
import { localIdentity } from "./host-access.mjs";

export const defaultPort = 4380;
export function configuredPort(value = process.env.NERAL_PORT ?? defaultPort) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > 65535) throw new Error("NERAL_PORT must be a valid TCP port");
  return number;
}

export function dataDirectory() {
  return resolve(process.env.NERAL_DATA ?? "data");
}

function configuredPublicOrigin(value) {
  if (value === undefined) return undefined;
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("NERAL_PUBLIC_ORIGIN must be an HTTPS origin");
  }
  return url.origin;
}

async function printEnterpriseOwnerLink() {
  const publicOrigin = configuredPublicOrigin(process.env.NERAL_PUBLIC_ORIGIN);
  if (!publicOrigin) throw new Error("Set NERAL_PUBLIC_ORIGIN before issuing an enterprise owner link");
  const key = readFileSync(join(dataDirectory(), "host.key"));
  if (key.length !== 32) throw new Error("Neral host.key has an invalid size");
  const origin = "http://127.0.0.1:" + configuredPort();
  const health = await fetch(origin + "/api/health", { signal: AbortSignal.timeout(5000), redirect: "error" });
  if (!health.ok || (await health.json()).host_id !== "neral-" + secretFor(key, "host", "identity")) {
    throw new Error("The local Neral host must be ready and use the configured data directory");
  }
  const response = await fetch(origin + "/api/control/owner-link", {
    method: "POST",
    headers: { Authorization: "Bearer " + secretFor(key, "owner", "control"), "Content-Type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(5000),
    redirect: "error",
  });
  if (!response.ok) throw new Error("Could not issue an enterprise owner link");
  const { url } = await response.json();
  const link = new URL(url);
  if (link.origin !== publicOrigin) throw new Error("The local Neral host is configured for a different HTTPS origin");
  console.log(link.href);
}

export async function startHost({ directory = dataDirectory(), port = configuredPort(), listenAddress = "127.0.0.1", integration, publicOrigin } = {}) {
  const externalOrigin = configuredPublicOrigin(publicOrigin);
  if (externalOrigin && listenAddress !== "127.0.0.1") throw new Error("The HTTPS proxy must use the loopback HTTP listener");
  const key = localIdentity(directory);
  const db = openDatabase(join(directory, "neral.sqlite"));
  let stopping;
  let detach;
  let available = false;
  const stop = () => {
    stopping ??= new Promise((resolveStop, rejectStop) => {
      server.close((error) => {
        Promise.resolve().then(() => detach?.()).catch((failure) => {
          console.error("Neral integration shutdown failed:", failure.code ?? failure.name);
        }).finally(() => {
          db.close();
          if (error) rejectStop(error);
          else resolveStop();
        });
      });
      server.closeAllConnections();
    });
    return stopping;
  };
  const host = createHostHttp({ db, secretKey: key, integration, onStop: stop, publicOrigin: externalOrigin, isReady: () => available });
  const { server } = host;
  const ready = once(server, "listening");
  server.listen(port, listenAddress);
  try {
    await ready;
  } catch (error) {
    db.close();
    throw error;
  }
  const origin = "http://127.0.0.1:" + server.address().port;
  if (integration?.attachHost) {
    try {
      detach = await integration.attachHost({
        origin, host_id: host.access.hostId, directory, db, core: host.core,
        authorizeDevice: (credential, projectId) => host.core.authorizeDevice(credential, projectId),
        readRevocations: (after, limit) => host.core.revocations(after, limit),
      });
      if (detach != null && typeof detach !== "function") throw new Error("Invalid integration shutdown hook");
    } catch (error) {
      detach = null;
      await stop();
      throw error;
    }
  }
  available = true;
  return { ...host, origin, stop };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv[2] === "owner-link") {
      await printEnterpriseOwnerLink();
    } else {
      const integrationPath = process.env.NERAL_INTEGRATION;
      const integration = integrationPath ? (await import(pathToFileURL(resolve(integrationPath)).href)).default :
        process.env.NERAL_NETWORK === "0" ? undefined : createNetworkIntegration();
      const host = await startHost({
        integration,
        listenAddress: process.env.NERAL_HTTP_BIND ?? "127.0.0.1",
        publicOrigin: process.env.NERAL_PUBLIC_ORIGIN,
      });
      console.log("NERAL_READY " + host.origin);
      for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => host.stop());
    }
  } catch (error) {
    console.error("Neral command failed:", error.code ?? error.message);
    process.exitCode = 1;
  }
}
