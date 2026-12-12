import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConnectionError, profilePath } from './connection.mjs';

export const configFormats = 'json | codex | opencode-v1 | opencode-v2';

export function hostConfig(format, profile) {
  const name = `neral_${profile}`;
  const command = process.execPath;
  const args = [fileURLToPath(new URL('./stdio.mjs', import.meta.url)), profile];
  const env = { NERAL_MCP_CONFIG_DIR: dirname(profilePath(profile)) };
  if (process.env.NODE_EXTRA_CA_CERTS) env.NODE_EXTRA_CA_CERTS = resolve(process.env.NODE_EXTRA_CA_CERTS);
  const stringify = value => JSON.stringify(value, null, 2);

  switch (format) {
    case 'json':
      return stringify({ mcpServers: { [name]: { command, args, env } } });
    case 'codex': {
      const quote = value => JSON.stringify(value);
      return [`[mcp_servers.${name}]`, `command = ${quote(command)}`, `args = ${quote(args)}`, '',
        `[mcp_servers.${name}.env]`, ...Object.entries(env).map(([k, v]) => `${k} = ${quote(v)}`)].join('\n');
    }
    case 'opencode-v1':
    case 'opencode-v2': {
      const local = { type: 'local', command: [command, ...args], environment: env };
      const mcp = format === 'opencode-v2'
        ? { servers: { [name]: { ...local, protocol: 'legacy', codemode: false } } }
        : { [name]: local };
      return stringify({ mcp });
    }
    default:
      throw new ConnectionError('INVALID_HOST_FORMAT', `配置格式须为 ${configFormats}。`);
  }
}
