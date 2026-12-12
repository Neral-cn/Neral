import { dirname } from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { callHostTool, ConnectionError, loadProfile, profilePath, requestHost } from "./connection.mjs";
import { createConnectorDelivery } from "./connector-delivery.mjs";
import { localToolSpecs, toolSpecs, toolsForScope, writeTools } from "./contracts.mjs";

const [profileName = "local", ...rest] = process.argv.slice(2);
try {
  profilePath(profileName);
  if (rest.length) throw new ConnectionError("USAGE", "用法：node src/mcp/stdio.mjs [配置名称]。");
} catch (error) {
  console.error(error.message);
  process.exit(2);
}

function result(data, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

function failure(error) {
  if (error instanceof ConnectionError) {
    return result({ code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) }, true);
  }
  if (error?.code && error?.status) return result({ code: error.code, status: error.status, details: error.details ?? {} }, true);
  return result({ code: "CONNECTOR_ERROR", message: "Neral 连接器无法完成该请求。" }, true);
}

const connection = serveStdio(async () => {
  const server = new McpServer({ name: "neral-admin", version: "0.1.0" }, {
    instructions: "先读取项目上下文。只有用户明确授权后才建项、发邀请或发布；草稿和发布是独立操作。每次新写操作使用新操作键，对原请求重试保持原操作键和相同参数。",
  });
  // The delivery tool reads files on this machine and seeds them as the configured member.
  const delivery = createConnectorDelivery({ directory: dirname(profilePath(profileName)) });
  const closeServer = server.close.bind(server);
  server.close = async () => {
    try { await closeServer(); }
    finally { await delivery.close(); }
  };

  try {
    const profile = await loadProfile(profileName);
    // The host, not the connector, decides which tools this grant may see.
    const status = await requestHost(profile, "/api/agent/status");
    const allowed = new Set(status.tools ?? toolsForScope(status.scope));
    for (const [name, spec] of Object.entries(toolSpecs)) {
      if (!allowed.has(name)) continue;
      server.registerTool(name, {
        ...spec,
        annotations: { readOnlyHint: !writeTools.has(name), openWorldHint: false },
      }, async (args) => {
        try {
          return result(await callHostTool(profile, name, args));
        } catch (error) {
          return failure(error);
        }
      });
    }
  } catch (error) {
    console.error(error instanceof ConnectionError ? error.message : "Neral 连接器无法确认主机授权范围。");
  }

  if (delivery.projects().length) {
    for (const [name, spec] of Object.entries(localToolSpecs)) {
      server.registerTool(name, {
        ...spec,
        annotations: { readOnlyHint: false, openWorldHint: false },
      }, async (args) => {
        const parsed = spec.inputSchema.safeParse(args);
        if (!parsed.success) {
          return result({ code: "INVALID_MCP_ARGUMENTS", fields: parsed.error.issues.map(({ path }) => path.join(".")) }, true);
        }
        const { operation_key, ...input } = parsed.data;
        try {
          return result(await delivery.deliver(input, operation_key));
        } catch (error) {
          return failure(error);
        }
      });
    }
  }
  return server;
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    void connection.close().catch(() => { process.exitCode = 1; });
  });
}
