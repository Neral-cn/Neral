import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { writeTools } from "./contracts.mjs";

export class ConnectionError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export function profilePath(name) {
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(name)) {
    throw new ConnectionError("INVALID_PROFILE", "主机配置名称须使用小写字母、数字、连字符或下划线，最长 40 字符。");
  }
  const directory = process.env.NERAL_MCP_CONFIG_DIR ||
    (process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Neral", "mcp") : join(homedir(), ".config", "neral", "mcp"));
  return resolve(directory, `host-${name}.json`);
}

export function hostOrigin(address) {
  const url = URL.parse(address);
  const loopback = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!url || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new ConnectionError("INVALID_HOST_URL", "请填写 Neral 主机地址。回环地址可以使用 HTTP，其余主机使用受信任的 HTTPS。");
  }
  return url.origin;
}

export async function loadProfile(name) {
  const path = profilePath(name);
  let data;
  try {
    data = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new ConnectionError("PROFILE_NOT_BOUND", `主机配置 ${name} 尚未绑定。请先导入工作台生成的连接配置。`);
    }
    throw new ConnectionError("PROFILE_UNREADABLE", "无法读取 Neral 的本机主机配置。");
  }
  return validateProfile(data);
}

export function validateProfile(data) {
  if (!data || typeof data.origin !== "string" ||
      typeof data.host_id !== "string" || !data.host_id ||
      typeof data.device_id !== "string" || !data.device_id ||
      typeof data.token !== "string" || !/^[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/.test(data.token)) {
    throw new ConnectionError("PROFILE_UNREADABLE", "Neral 主机配置的格式不正确。");
  }
  return { ...data, origin: hostOrigin(data.origin) };
}

export async function saveProfile(name, profile) {
  const path = profilePath(name);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify(profile) + "\n", { flag: "wx", mode: 0o600 });
}

class ConnectionInterrupted extends ConnectionError {}

export async function requestHost(profile, path, body) {
  let response;
  let data;
  try {
    response = await fetch(profile.origin + path, {
      method: body === undefined ? "GET" : "POST",
      signal: AbortSignal.timeout(5000),
      redirect: "error",
      headers: {
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(profile.token ? { Authorization: `Bearer ${profile.token}`, "X-Neral-Host-Id": profile.host_id } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    data = await response.json();
  } catch {
    throw new ConnectionInterrupted("HOST_UNREACHABLE", "未能收到 Neral 主机的完整响应。请检查主机地址、在线状态和 TLS。");
  }
  if (!response.ok) {
    const ErrorType = response.status >= 500 ? ConnectionInterrupted : ConnectionError;
    throw new ErrorType(data?.error?.code || `HOST_HTTP_${response.status}`, "Neral 主机请求失败。", data?.error?.details);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new ConnectionInterrupted("HOST_RESPONSE_INVALID", "Neral 主机响应格式不正确。");
  }
  return data;
}

export async function callHostTool(profile, tool, args) {
  const path = `/api/agent/commands/${tool}`;
  const message = { format: "mcp-v1", input: args };
  const tryWrite = () => requestHost(profile, path, message);
  if (!writeTools.has(tool)) return tryWrite();

  async function reconcile() {
    try {
      return await requestHost(profile, "/api/agent/receipt", { ...message, operation: tool });
    } catch (error) {
      if (!(error instanceof ConnectionInterrupted)) throw error;
      throw unknownOutcome();
    }
  }

  function unknownOutcome() {
    return new ConnectionError("OUTCOME_UNKNOWN", "主机没有返回可核对的回执。恢复连接后，使用原操作键和相同参数重试。", { operation_key: args.operation_key });
  }

  try {
    return await tryWrite();
  } catch (error) {
    if (!(error instanceof ConnectionInterrupted)) throw error;
  }
  const receipt = await reconcile();
  if (receipt.found === true && receipt.result) return receipt.result;
  if (receipt.found !== false) throw unknownOutcome();
  try {
    return await tryWrite();
  } catch (error) {
    if (!(error instanceof ConnectionInterrupted)) throw error;
  }
  const finalReceipt = await reconcile();
  if (finalReceipt.found === true && finalReceipt.result) return finalReceipt.result;
  throw unknownOutcome();
}
