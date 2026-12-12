// 密码与会话凭据。密码用 Argon2id（Node 24 的 node:crypto 提供），
// 会话与一次性令牌只保存 SHA-256 摘要，日志和接口都不回传原始凭据。
import { argon2, createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const ARGON = { memory: 65_536, passes: 3, parallelism: 1, tagLength: 32 };
const SALT_BYTES = 16;
const KEY_BYTES = 32;

function argon2Async(parameters) {
  return new Promise((resolve, reject) => {
    argon2('argon2id', { ...ARGON, ...parameters }, (error, derived) => {
      if (error) reject(error);
      else resolve(derived);
    });
  });
}

const b64 = (buffer) => buffer.toString('base64url');

export function validatePassword(password) {
  if (typeof password !== 'string') return '密码不能为空';
  const bytes = Buffer.byteLength(password, 'utf8');
  if (bytes < 10) return '密码至少需要 10 个字符';
  if (bytes > 1024) return '密码过长';
  return null;
}

/** 用户名用于登录和唯一约束的规范形式；展示名保持用户输入。 */
export function normalizeUsername(username) {
  if (typeof username !== 'string') return '';
  return username.normalize('NFKC').trim().toLowerCase();
}

export function validateUsername(username) {
  if (typeof username !== 'string') return '用户名不能为空';
  const display = username.normalize('NFKC').trim();
  if ([...display].length < 2 || [...display].length > 32) return '用户名需要 2–32 个字符';
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u.test(display)) return '用户名只能包含文字、数字、点、下划线和短横线';
  return null;
}

export async function hashPassword(password, salt = randomBytes(SALT_BYTES)) {
  const derived = await argon2Async({ message: Buffer.from(password, 'utf8'), nonce: salt });
  return `$argon2id$v=19$m=${ARGON.memory},t=${ARGON.passes},p=${ARGON.parallelism}$${b64(salt)}$${b64(derived)}`;
}

export async function verifyPassword(password, encoded) {
  try {
    const parts = String(encoded).split('$');
    // ['', 'argon2id', 'v=19', 'm=65536,t=3,p=1', salt, hash]
    if (parts.length !== 6 || parts[1] !== 'argon2id') return false;
    const params = Object.fromEntries(parts[3].split(',').map((item) => item.split('=')));
    const salt = Buffer.from(parts[4], 'base64url');
    const expected = Buffer.from(parts[5], 'base64url');
    if (salt.length < 8 || expected.length < 16) return false;
    const derived = await argon2Async({
      memory: Number(params.m) || ARGON.memory,
      passes: Number(params.t) || ARGON.passes,
      parallelism: Number(params.p) || 1,
      tagLength: expected.length,
      message: Buffer.from(password, 'utf8'),
      nonce: salt,
    });
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

// 未知用户名也做一次同等成本的校验，避免通过响应时间枚举账号。
let dummyHash;
export async function verifyUnknown(password) {
  dummyHash ??= hashPassword('neral-dummy-password-never-used');
  await verifyPassword(password, await dummyHash);
  return false;
}

export const newOpaqueToken = (bytes = KEY_BYTES) => randomBytes(bytes).toString('base64url');
export const digestToken = (token) => createHash('sha256').update(String(token), 'utf8').digest('hex');

export function safeEqual(a, b) {
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

export function parseCookie(header) {
  const cookies = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    const name = part.slice(0, index).trim();
    if (!name || Object.hasOwn(cookies, name)) continue;
    try {
      cookies[name] = decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      // 无法解码的 Cookie 直接忽略。
    }
  }
  return cookies;
}
