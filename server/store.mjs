import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const APP_IDS = ['com.qodercn.app.stable', 'com.qoder.app.stable'];

let sqliteModule;
let sqliteError;

async function loadSqlite() {
  if (sqliteModule) return sqliteModule;
  if (sqliteError) throw sqliteError;
  try {
    sqliteModule = await import('node:sqlite');
    return sqliteModule;
  } catch (error) {
    sqliteError = new Error(
      '当前 Node 运行时不支持 node:sqlite（需要 Node 22.5+）。请升级 Qoder 后重试。原始错误：' + error.message
    );
    throw sqliteError;
  }
}

function appDataRoots() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const base = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return APP_IDS.map((id) => path.join(base, id));
  }
  if (process.platform === 'darwin') {
    return APP_IDS.map((id) => path.join(home, 'Library', 'Application Support', id));
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return APP_IDS.map((id) => path.join(base, id));
}

export function dbCandidates() {
  return appDataRoots().map((root) => path.join(root, 'main.sqlite'));
}

export function resolveDb(explicitPath) {
  if (explicitPath && existsSync(explicitPath)) return explicitPath;
  if (process.env.QODER_USAGE_DB && existsSync(process.env.QODER_USAGE_DB)) {
    return process.env.QODER_USAGE_DB;
  }
  return dbCandidates().find((file) => existsSync(file)) || null;
}

export async function openStore(explicitPath) {
  const file = resolveDb(explicitPath);
  if (!file) {
    throw new Error(
      '未找到 Qoder 本地数据库。已检查：' + dbCandidates().join('；') +
      '。请确认 Qoder 桌面端已登录并产生过会话，或设置环境变量 QODER_USAGE_DB 指向 main.sqlite。'
    );
  }
  const { DatabaseSync } = await loadSqlite();
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
  return { db, file };
}

export function tableExists(db, name) {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
    .get(name);
  return Boolean(row);
}
