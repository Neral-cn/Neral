import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function createDevSessions(persist) {
  const dir = path.join(process.env.NERAL_CONFIG_DIR || path.join(os.homedir(), '.neral'), 'sessions');
  const digest = (token) => createHash('sha256').update(token).digest('hex');
  const users = new Map();
  return {
    issue(userId) {
      const token = 'tok_' + randomBytes(32).toString('hex');
      const key = digest(token);
      if (persist) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(path.join(dir, key), userId, { flag: 'wx', mode: 0o600 });
      } else {
        users.set(key, userId);
      }
      return token;
    },
    find(token) {
      const key = digest(token);
      if (!persist) return users.get(key);
      try {
        return readFileSync(path.join(dir, key), 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      }
    },
  };
}
