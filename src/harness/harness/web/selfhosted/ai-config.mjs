// 自托管模式的每用户模型配置：密钥用 AES-256-GCM 加密后写入 SQLite。
// 主密钥优先取环境变量 NERAL_AI_SECRET（32 字节的 hex 或 base64），
// 否则在数据目录生成 ai-secret.key。备份数据目录时必须一并备份这个密钥文件。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const KEY_FILE = 'ai-secret.key';

function parseSecret(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  let bytes;
  if (/^[a-f0-9]{64}$/i.test(text)) bytes = Buffer.from(text, 'hex');
  else {
    try { bytes = Buffer.from(text, 'base64'); } catch { bytes = null; }
  }
  if (!bytes || bytes.length !== 32) throw new Error('NERAL_AI_SECRET 必须是 32 字节的 hex 或 base64');
  return bytes;
}

function loadKey(dataDir) {
  const fromEnv = parseSecret(process.env.NERAL_AI_SECRET);
  if (fromEnv) return fromEnv;
  const file = path.join(dataDir, KEY_FILE);
  try {
    const bytes = fs.readFileSync(file);
    if (bytes.length !== 32) throw new Error('密钥文件长度不是 32 字节');
    return bytes;
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`读取 ${KEY_FILE} 失败：${error.message}`);
    fs.mkdirSync(dataDir, { recursive: true });
    const bytes = crypto.randomBytes(32);
    fs.writeFileSync(file, bytes, { mode: 0o600 });
    return bytes;
  }
}

function encrypt(key, plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), data.toString('base64url')].join('.');
}

function decrypt(key, value) {
  const [version, iv, tag, data] = String(value || '').split('.');
  if (version !== 'v1' || !iv || !tag || !data) throw new Error('密钥密文格式无效');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
}

export function createAiConfigStore(db, { dataDir }) {
  const key = loadKey(dataDir);

  return {
    get(userId) {
      const row = db.get('SELECT provider, base_url, model, label, key_cipher, updated_at FROM ai_configs WHERE user_id=?', [userId]);
      if (!row) return null;
      let secret;
      try {
        secret = decrypt(key, row.key_cipher);
      } catch {
        // 主密钥变更或密文损坏时按未配置处理，用户重新保存即可。
        return null;
      }
      return {
        provider: row.provider,
        baseUrl: row.base_url,
        model: row.model,
        label: row.label,
        key: secret,
        updated_at: new Date(Number(row.updated_at)).toISOString(),
      };
    },
    set(userId, config) {
      if (!config?.key) throw new Error('API Key 不能为空');
      db.run(
        `INSERT INTO ai_configs(user_id, provider, base_url, model, label, key_cipher, updated_at)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(user_id) DO UPDATE SET provider=excluded.provider, base_url=excluded.base_url,
           model=excluded.model, label=excluded.label, key_cipher=excluded.key_cipher, updated_at=excluded.updated_at`,
        [
          userId, config.provider, config.baseUrl, config.model, config.label || '',
          encrypt(key, config.key), Date.parse(config.updated_at) || Date.now(),
        ],
      );
    },
    delete(userId) {
      db.run('DELETE FROM ai_configs WHERE user_id=?', [userId]);
    },
  };
}
