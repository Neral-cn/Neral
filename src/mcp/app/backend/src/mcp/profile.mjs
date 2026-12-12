import { text } from "node:stream/consumers";
import { ConnectionError, requestHost, saveProfile, validateProfile } from "./connection.mjs";
import { configFormats, hostConfig } from "./host-config.mjs";

const [command, name = "local", format = "codex", ...extra] = process.argv.slice(2);
try {
  if (extra.length) throw new ConnectionError("USAGE", "参数过多。");
  if (command === "import") {
    const profile = validateProfile(JSON.parse((await text(process.stdin)).replace(/^\uFEFF/, "")));
    const identity = await requestHost(profile, "/api/agent/status");
    if (identity.host_id !== profile.host_id || identity.device_id !== profile.device_id) {
      throw new ConnectionError("PROFILE_IDENTITY_MISMATCH", "配置与当前 Neral 主机身份不一致。");
    }
    await saveProfile(name, profile);
    console.log("已导入 Neral 本机配置 " + name);
  } else if (command === "config") {
    console.log(hostConfig(format, name));
  } else {
    console.log("node src/mcp/profile.mjs import [配置名称] < 授权配置.json");
    console.log("node src/mcp/profile.mjs config [配置名称] [" + configFormats + "]");
  }
} catch (error) {
  console.error(error instanceof ConnectionError ? error.message :
    error.code === "EEXIST" ? "此名称已存在，请为新授权指定另一个配置名称。" : "无法导入或生成 Neral 配置。");
  process.exitCode = 1;
}
