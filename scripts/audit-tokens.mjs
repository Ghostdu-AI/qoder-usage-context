#!/usr/bin/env node
// 诊断：核对会话日志里的 Token 总量是否存在重复计数。
// 用法：node scripts/audit-tokens.mjs [days]
import { createReadStream, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const DAY_MS = 86400000;
const days = Math.min(365, Math.max(1, Number(process.argv[2]) || 7));
const startOfDay = (ts) => {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
const since = startOfDay(Date.now()) - (days - 1) * DAY_MS;

function projectRoots() {
  const home = os.homedir();
  return [path.join(home, '.qoder-cn', 'projects'), path.join(home, '.qoder', 'projects')]
    .filter((dir) => {
      try {
        return statSync(dir).isDirectory();
      } catch {
        return false;
      }
    });
}

function walk(dir, out, depth = 0) {
  if (depth > 6) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out, depth + 1);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
  }
}

const files = [];
for (const root of projectRoots()) walk(root, files);

const seen = new Map(); // key -> { tokens, files:Set, sidechain }
const stats = {
  files: 0,
  filesSkipped: 0,
  records: 0,
  recordsNoKey: 0,
  tokensRaw: 0,
  byLocation: { main: { records: 0, tokens: 0 }, subagent: { records: 0, tokens: 0 } },
  sidechain: { true: { records: 0, tokens: 0 }, false: { records: 0, tokens: 0 } },
};

for (const file of files) {
  let mtime;
  try {
    mtime = statSync(file).mtimeMs;
  } catch {
    continue;
  }
  if (mtime < since - DAY_MS) {
    stats.filesSkipped += 1;
    continue;
  }
  stats.files++;
  const isSubagent = file.includes(`${path.sep}subagents${path.sep}`);
  const rl = readline.createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.includes('"usage"') || !line.includes('"assistant"')) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const usage = record?.message?.usage;
    if (!usage) continue;
    const ts = Date.parse(record.timestamp || '') || 0;
    if (ts && ts < since) continue;
    const tokens = (Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0);
    if (tokens <= 0) continue;
    stats.records += 1;
    stats.tokensRaw += tokens;
    const loc = isSubagent ? 'subagent' : 'main';
    stats.byLocation[loc].records += 1;
    stats.byLocation[loc].tokens += tokens;
    const side = record.isSidechain ? 'true' : 'false';
    stats.sidechain[side].records += 1;
    stats.sidechain[side].tokens += tokens;
    const key = usage.request_id || record?.message?.id || record.uuid;
    if (!key) {
      stats.recordsNoKey += 1;
      continue;
    }
    const entry = seen.get(key) || { tokens, files: new Set(), sidechain: false };
    entry.files.add(file);
    entry.sidechain = entry.sidechain || Boolean(record.isSidechain);
    seen.set(key, entry);
  }
}

let uniqueTokens = 0;
let multiFileKeys = 0;
let multiFileTokens = 0;
for (const entry of seen.values()) {
  uniqueTokens += entry.tokens;
  if (entry.files.size > 1) {
    multiFileKeys += 1;
    multiFileTokens += entry.tokens;
  }
}

console.log(JSON.stringify({
  window: `近 ${days} 天`,
  since: new Date(since).toISOString(),
  files: stats.files,
  filesSkipped: stats.filesSkipped,
  usageRecords: stats.records,
  recordsWithoutKey: stats.recordsNoKey,
  tokensRaw: stats.tokensRaw,
  uniqueRequestIds: seen.size,
  uniqueTokens,
  duplicateRecords: stats.records - seen.size - stats.recordsNoKey,
  duplicatedTokens: stats.tokensRaw - uniqueTokens,
  multiFileKeys,
  multiFileTokens,
  byLocation: stats.byLocation,
  sidechain: stats.sidechain,
}, null, 2));
