// 管理员初始化与账号维护命令共用逻辑。首个管理员只能通过 bootstrap 创建一次，
// 不存在通用默认密码；密码只从环境变量、标准输入或命令行参数读取。
import fs from 'node:fs';
import path from 'node:path';
import { Database, usersCount, setMeta } from './db.mjs';
import { Store } from './store.mjs';
import { hashPassword, normalizeUsername, validatePassword, validateUsername } from './passwords.mjs';
import { loadConfig } from './config.mjs';

function open(config) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(config.filesDir, { recursive: true });
  fs.mkdirSync(config.uploadsDir, { recursive: true });
  const db = new Database(config.dbFile);
  return { db, store: new Store(db, config) };
}

export async function bootstrapAdmin(config, { username, password, position = '系统管理员', skills = ['管理'] }) {
  const { db, store } = open(config);
  try {
    const usernameError = validateUsername(username);
    if (usernameError) throw new Error(usernameError);
    const passwordError = validatePassword(password);
    if (passwordError) throw new Error(passwordError);
    const usernameKey = normalizeUsername(username);
    // 哈希在事务外完成，避免长时间占用写锁；创建前的“是否已有账号”检查
    // 与插入必须处于同一个 BEGIN IMMEDIATE 事务，防止并发 bootstrap 竞态。
    const passwordHash = await hashPassword(password);
    const user = db.transaction(() => {
      if (usersCount(db) > 0) throw new Error('已存在账号，bootstrap 只能执行一次。请登录后通过项目邀请添加成员。');
      const admin = store.createUser({
        username: username.normalize('NFKC').trim(), usernameKey, passwordHash, position,
        skills, preferredModel: '', weeklyCapacityHours: 40,
      });
      setMeta(db,'host_admin_id',admin.id);
      return admin;
    });
    return { user_id: user.id, username: user.username, data_dir: config.dataDir };
  } finally {
    db.close();
  }
}

export async function resetPassword(config, { username, password }) {
  const { db, store } = open(config);
  try {
    const user = store.userByUsernameKey(normalizeUsername(username));
    if (!user) throw new Error('没有这个账号');
    const passwordError = validatePassword(password);
    if (passwordError) throw new Error(passwordError);
    const passwordHash = await hashPassword(password);
    db.transaction(() => {
      store.updatePassword(user.id, passwordHash);
      store.revokeUserSessions(user.id);
    });
    return { user_id: user.id, username: user.username };
  } finally {
    db.close();
  }
}

export function setUserDisabled(config, username, disabled) {
  const { db, store } = open(config);
  try {
    const user = store.userByUsernameKey(normalizeUsername(username));
    if (!user) throw new Error('没有这个账号');
    db.transaction(() => {
      store.setDisabled(user.id, disabled);
      if (disabled) store.revokeUserSessions(user.id);
    });
    return { user_id: user.id, username: user.username, disabled };
  } finally {
    db.close();
  }
}

export function readConfigAndStore(env = process.env) {
  const config = loadConfig(env);
  fs.mkdirSync(config.dataDir, { recursive: true });
  const db = new Database(config.dbFile);
  const store = new Store(db, config);
  return { config, db, store, databaseFile: path.join(config.dataDir, 'db.sqlite') };
}
