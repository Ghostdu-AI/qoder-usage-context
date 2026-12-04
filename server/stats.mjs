import { readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tableExists } from './store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEX_VERSION = 3;
const INDEX_FILE = path.resolve(HERE, '..', '.cache', 'jsonl-index.json');
const FALLBACK_INDEX_FILE = path.join(os.tmpdir(), 'qoder-usage-context-index.json');
const CHUNK_SIZE = 8 * 1024 * 1024;
const MAX_INDEX_DAYS = 400;

const DAY_MS = 86400000;
const MAX_FIRST_TOKEN_MS = 180000;
const SESSION_LIST_LIMIT = 200;
const DEFAULT_PRICE_PER_CREDIT = 40 / 1000;
const DEFAULT_PRICING = {
  currency: 'CNY',
  symbol: '¥',
  pricePerCredit: round(DEFAULT_PRICE_PER_CREDIT, 6),
  source: '¥40 / 1,000 Credits',
  note: '按 Credits × 人民币单价估算，不是实际账单；单价可在界面调整。',
};
const CONTEXT_LABELS = {
  system_prompt: '系统提示',
  system_tools: '系统工具',
  skills: '技能',
  messages: '消息',
  other: '其他',
  free_space: '空闲',
  auto_compact: '压缩预留',
};

function startOfLocalDay(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function rangeStart(days) {
  const n = Math.min(365, Math.max(1, Number(days) || 1));
  return startOfLocalDay(Date.now()) - (n - 1) * DAY_MS;
}

function dayKey(ts) {
  const d = new Date(ts);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

function normPct(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 1 ? n / 100 : n;
}

function round(n, digits = 2) {
  if (!Number.isFinite(n)) return 0;
  const k = 10 ** digits;
  return Math.round(n * k) / k;
}

function envPrice(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function creditPricing() {
  const cny = envPrice('QODER_CREDIT_PRICE_CNY');
  if (cny !== null) {
    return { ...DEFAULT_PRICING, pricePerCredit: round(cny, 6), source: '自定义人民币单价' };
  }
  const usd = envPrice('QODER_CREDIT_PRICE_USD');
  if (usd !== null) {
    return {
      currency: 'USD',
      symbol: '$',
      pricePerCredit: round(usd, 6),
      source: '自定义美元单价',
      note: '按 Credits × 美元单价估算，不是实际账单；单价可在界面调整。',
    };
  }
  return { ...DEFAULT_PRICING };
}

function costOf(credits, pricePerCredit) {
  return round((Number(credits) || 0) * (Number(pricePerCredit) || 0), 4);
}

function firstTokenDelta(firstAt, startedAt) {
  const a = Number(firstAt);
  const b = Number(startedAt);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return null;
  const delta = a - b;
  if (delta < 0 || delta > MAX_FIRST_TOKEN_MS) return null;
  return Math.round(delta);
}

function latencySummary(values) {
  const list = (values || []).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (!list.length) return { avg: null, p50: null, p90: null, samples: 0 };
  const sum = list.reduce((total, n) => total + n, 0);
  const pick = (p) => list[Math.min(list.length - 1, Math.max(0, Math.floor((list.length - 1) * p)))];
  return {
    avg: Math.round(sum / list.length),
    p50: pick(0.5),
    p90: pick(0.9),
    samples: list.length,
  };
}

function latencyFields(values) {
  const summary = latencySummary(values);
  return {
    avgFirstTokenMs: summary.avg,
    p50FirstTokenMs: summary.p50,
    p90FirstTokenMs: summary.p90,
    firstTokenSamples: summary.samples,
  };
}

export function normalizeModel(model) {
  if (!model) return '未知模型';
  return String(model)
    .replace(/^byok:[^/]+\//, '')
    .replace(/^qoder-custom-[^/]+\//, '')
    .replace(/^magpie\//, '')
    .replace(/^网关·/, '')
    .trim() || '未知模型';
}

const ALIAS_CACHE = { at: 0, map: new Map() };

function readAliasFile(file, map) {
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return;
  }
  const locales = data?.locales || {};
  for (const locale of ['zh', 'en']) {
    const texts = locales[locale];
    if (!texts || typeof texts !== 'object') continue;
    for (const [key, value] of Object.entries(texts)) {
      if (!key.startsWith('modelSelector.item.')) continue;
      if (key.includes('.description') || key.includes('.markdownDescription')) continue;
      const alias = key.slice('modelSelector.item.'.length);
      if (typeof value === 'string' && value && !map.has(alias)) map.set(alias, value);
    }
  }
}

export function loadModelAliases() {
  const now = Date.now();
  if (ALIAS_CACHE.at && now - ALIAS_CACHE.at < 60000) return ALIAS_CACHE.map;
  const map = new Map();
  const home = os.homedir();
  for (const dir of ['.qoder-cn', '.qoder']) {
    readAliasFile(path.join(home, dir, '.auth', 'dynamic-texts.json'), map);
  }
  ALIAS_CACHE.at = now;
  ALIAS_CACHE.map = map;
  return map;
}

export function displayModel(model) {
  const raw = String(model || '').trim();
  if (!raw) return { display: '未知模型', alias: '' };
  if (/^byok:/i.test(raw) && !raw.includes('/')) {
    const id = raw.replace(/^byok:/i, '');
    return { display: `自定义模型 ${id.slice(0, 8)}`, alias: raw };
  }
  const base = normalizeModel(raw);
  const aliases = loadModelAliases();
  const display = aliases.get(base) || aliases.get(base.toLowerCase()) || base;
  return { display, alias: display === base ? '' : base };
}

function emptyUsage() {
  return {
    credits: 0,
    tokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    messages: 0,
    userMessages: 0,
    assistantMessages: 0,
    requests: 0,
    loggedRequests: 0,
    sessions: 0,
    latency: [],
    byDay: new Map(),
    byModel: new Map(),
    topSessions: new Map(),
    tokensBySession: new Map(),
  };
}

function dayBucket(map, key) {
  if (!map.has(key)) {
    map.set(key, {
      date: key,
      credits: 0,
      tokens: 0,
      processedTokens: 0,
      messages: 0,
      requests: 0,
      loggedRequests: 0,
      latency: [],
    });
  }
  return map.get(key);
}

function modelBucket(map, model) {
  const key = normalizeModel(model);
  if (!map.has(key)) {
    map.set(key, {
      model: key,
      credits: 0,
      tokens: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      messages: 0,
      requests: 0,
      loggedRequests: 0,
      latency: [],
    });
  }
  return map.get(key);
}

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

function walkJsonl(dir, out, depth = 0) {
  if (depth > 6) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsonl(full, out, depth + 1);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
  }
}

const index = {
  loaded: false,
  files: new Map(),
  saveTimer: null,
  saving: false,
  skippedLastRefresh: 0,
  roots: [],
};

let loadPromise = null;
let refreshChain = Promise.resolve();

function newEntry() {
  return { size: 0, mtimeMs: 0, offset: 0, isSubagent: false, days: new Map() };
}

function newDayBucket() {
  return { tokens: 0, requests: 0, models: new Map(), sessions: new Map() };
}

function serializeIndex() {
  const files = {};
  for (const [file, entry] of index.files) {
    const days = {};
    for (const [key, day] of entry.days) {
      const models = {};
      for (const [model, m] of day.models) {
        models[model] = [m.tokens, m.input, m.output, m.cacheRead, m.cacheWrite, m.totalTokens, m.requests];
      }
      const sessions = {};
      for (const [sid, s] of day.sessions) sessions[sid] = [s.tokens, s.requests, s.input, s.output, s.cacheRead];
      days[key] = { t: day.tokens, r: day.requests, m: models, s: sessions };
    }
    files[file] = {
      size: entry.size,
      mtime: entry.mtimeMs,
      offset: entry.offset,
      sub: entry.isSubagent,
      days,
    };
  }
  return { version: INDEX_VERSION, savedAt: Date.now(), files };
}

function hydrateIndex(raw) {
  if (!raw || raw.version !== INDEX_VERSION || typeof raw.files !== 'object') return;
  const files = new Map();
  for (const [file, entry] of Object.entries(raw.files)) {
    const days = new Map();
    for (const [key, day] of Object.entries(entry.days || {})) {
      const models = new Map();
      for (const [model, m] of Object.entries(day.m || {})) {
        models.set(model, {
          model,
          tokens: m[0] || 0,
          input: m[1] || 0,
          output: m[2] || 0,
          cacheRead: m[3] || 0,
          cacheWrite: m[4] || 0,
          totalTokens: m[5] || 0,
          requests: m[6] || 0,
        });
      }
      const sessions = new Map();
      for (const [sid, s] of Object.entries(day.s || {})) {
        sessions.set(sid, {
          tokens: s[0] || 0,
          requests: s[1] || 0,
          input: s[2] || 0,
          output: s[3] || 0,
          cacheRead: s[4] || 0,
        });
      }
      days.set(key, { tokens: day.t || 0, requests: day.r || 0, models, sessions });
    }
    files.set(file, {
      size: entry.size || 0,
      mtimeMs: entry.mtime || 0,
      offset: entry.offset || 0,
      isSubagent: Boolean(entry.sub),
      days,
    });
  }
  index.files = files;
}

async function loadIndex() {
  if (index.loaded) return;
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    for (const file of [INDEX_FILE, FALLBACK_INDEX_FILE]) {
      try {
        hydrateIndex(JSON.parse(await readFile(file, 'utf8')));
        break;
      } catch {
        // 缓存缺失或损坏时从空索引开始，不影响正确性
      }
    }
    index.loaded = true;
  })().finally(() => {
    loadPromise = null;
  });
  return loadPromise;
}

function scheduleSave() {
  if (index.saveTimer) return;
  index.saveTimer = setTimeout(() => {
    index.saveTimer = null;
    saveIndex();
  }, 1500);
  if (index.saveTimer.unref) index.saveTimer.unref();
}

async function saveIndex() {
  if (index.saving) {
    scheduleSave();
    return;
  }
  index.saving = true;
  try {
    const json = JSON.stringify(serializeIndex());
    for (const file of [INDEX_FILE, FALLBACK_INDEX_FILE]) {
      try {
        await mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.tmp`;
        await writeFile(tmp, json, 'utf8');
        await rename(tmp, file);
        return;
      } catch {
        // 目录不可写时尝试下一个位置
      }
    }
  } finally {
    index.saving = false;
  }
}

function ingestLines(text, entry, sessionId, isSubagent) {
  for (const line of text.split('\n')) {
    if (!line.includes('"usage"') || !line.includes('"assistant"')) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const usage = record?.message?.usage;
    if (!usage) continue;
    const input = Number(usage.input_tokens) || 0;
    const output = Number(usage.output_tokens) || 0;
    const cacheRead = Number(usage.cache_read_input_tokens) || 0;
    const cacheWrite = Number(usage.cache_creation_input_tokens) || 0;
    const total = input + output;
    if (total <= 0 && cacheRead <= 0 && cacheWrite <= 0) continue;
    const ts = Date.parse(record.timestamp || '') || 0;
    const key = ts ? dayKey(ts) : dayKey(Date.now());
    let day = entry.days.get(key);
    if (!day) {
      day = newDayBucket();
      entry.days.set(key, day);
    }
    day.tokens += total;
    day.requests += 1;
    const modelKey = normalizeModel(record?.message?.model);
    let m = day.models.get(modelKey);
    if (!m) {
      m = {
        model: modelKey,
        tokens: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        requests: 0,
      };
      day.models.set(modelKey, m);
    }
    m.input += input;
    m.output += output;
    m.cacheRead += cacheRead;
    m.cacheWrite += cacheWrite;
    m.totalTokens += total;
    m.tokens += total;
    m.requests += 1;
    if (!isSubagent) {
      let s = day.sessions.get(sessionId);
      if (!s) {
        s = { tokens: 0, requests: 0, input: 0, output: 0, cacheRead: 0 };
        day.sessions.set(sessionId, s);
      }
      s.tokens += total;
      s.requests += 1;
      s.input += input;
      s.output += output;
      s.cacheRead += cacheRead;
    }
  }
}

async function parseFile(file, entry, info, isSubagent) {
  const sessionId = path.basename(file, '.jsonl');
  let handle;
  try {
    handle = await open(file, 'r');
  } catch {
    return;
  }
  try {
    let pos = entry.offset;
    let consumed = pos;
    let carry = Buffer.alloc(0);
    while (pos < info.size) {
      const len = Math.min(CHUNK_SIZE, info.size - pos);
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await handle.read(buf, 0, len, pos);
      if (!bytesRead) break;
      pos += bytesRead;
      const block = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      const lastNl = block.lastIndexOf(10);
      if (lastNl < 0) {
        carry = Buffer.from(block);
        continue;
      }
      carry = Buffer.from(block.subarray(lastNl + 1));
      consumed = pos - carry.length;
      ingestLines(block.toString('utf8', 0, lastNl), entry, sessionId, isSubagent);
    }
    entry.offset = consumed;
    entry.size = info.size;
    entry.mtimeMs = info.mtimeMs;
    entry.isSubagent = isSubagent;
  } finally {
    await handle.close();
  }
}

function pruneIndex() {
  const cutoff = dayKey(Date.now() - (MAX_INDEX_DAYS - 1) * DAY_MS);
  for (const entry of index.files.values()) {
    for (const key of entry.days.keys()) {
      if (key < cutoff) entry.days.delete(key);
    }
  }
}

async function refreshIndex(since) {
  const roots = projectRoots();
  const files = [];
  for (const root of roots) walkJsonl(root, files);
  const seen = new Set(files);
  const cutoff = since - DAY_MS;
  let skipped = 0;
  for (const file of files) {
    let info;
    try {
      info = statSync(file);
    } catch {
      continue;
    }
    if (!info.isFile()) continue;
    if (info.mtimeMs < cutoff) {
      skipped += 1;
      continue;
    }
    const isSubagent = file.includes(`${path.sep}subagents${path.sep}`);
    let entry = index.files.get(file);
    if (!entry) {
      entry = newEntry();
      index.files.set(file, entry);
    }
    if (info.size < entry.offset) {
      entry.days = new Map();
      entry.offset = 0;
    }
    const unchanged = info.size === entry.size && info.mtimeMs === entry.mtimeMs;
    if (!unchanged) {
      await parseFile(file, entry, info, isSubagent);
      scheduleSave();
    }
  }
  for (const file of index.files.keys()) {
    if (!seen.has(file)) index.files.delete(file);
  }
  pruneIndex();
  index.skippedLastRefresh = skipped;
  index.roots = roots;
}

async function ensureIndex(since) {
  await loadIndex();
  const next = refreshChain.then(() => refreshIndex(since));
  refreshChain = next.catch(() => {});
  return next;
}

function aggregateWindow(since) {
  const sinceKey = dayKey(since);
  const cutoff = since - DAY_MS;
  const out = {
    tokens: 0,
    processedTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    requests: 0,
    byDay: new Map(),
    byModel: new Map(),
    bySession: new Map(),
    filesScanned: 0,
    filesSkipped: index.skippedLastRefresh,
    roots: index.roots,
  };
  for (const entry of index.files.values()) {
    if (entry.mtimeMs < cutoff) continue;
    out.filesScanned += 1;
    for (const [key, day] of entry.days) {
      if (key < sinceKey) continue;
      const dayOut = dayBucket(out.byDay, key);
      let dayInput = 0;
      let dayOutput = 0;
      let dayCacheRead = 0;
      let dayCacheWrite = 0;
      for (const [model, m] of day.models) {
        dayInput += m.input;
        dayOutput += m.output;
        dayCacheRead += m.cacheRead;
        dayCacheWrite += m.cacheWrite;
        const bucket = modelBucket(out.byModel, model);
        bucket.tokens += m.tokens;
        bucket.input += m.input;
        bucket.output += m.output;
        bucket.cacheRead += m.cacheRead;
        bucket.cacheWrite += m.cacheWrite;
        bucket.totalTokens += m.totalTokens;
        bucket.requests += m.requests;
      }
      const dayNew = Math.max(0, dayInput - dayCacheRead + dayOutput);
      const dayProcessed = dayInput + dayOutput;
      dayOut.tokens += dayNew;
      dayOut.processedTokens += dayProcessed;
      dayOut.requests += day.requests;
      out.tokens += dayNew;
      out.processedTokens += dayProcessed;
      out.requests += day.requests;
      out.inputTokens += dayInput;
      out.outputTokens += dayOutput;
      out.cacheReadTokens += dayCacheRead;
      out.cacheWriteTokens += dayCacheWrite;
      for (const [sid, s] of day.sessions) {
        const bucket = out.bySession.get(sid) || { tokens: 0, requests: 0 };
        const sessionNew = Number.isFinite(s.input)
          ? Math.max(0, (s.input || 0) - (s.cacheRead || 0) + (s.output || 0))
          : s.tokens;
        bucket.tokens += sessionNew;
        bucket.requests += s.requests;
        out.bySession.set(sid, bucket);
      }
    }
  }
  return out;
}

const ROWS_TTL = 15000;
const rowsCache = new WeakMap();

function loadMessageRows(db, force) {
  const cached = rowsCache.get(db);
  if (!force && cached && Date.now() - cached.at < ROWS_TTL) return cached.rows;
  if (!tableExists(db, 'chat_session_messages')) {
    rowsCache.set(db, { at: Date.now(), rows: [] });
    return [];
  }
  const hasSessions = tableExists(db, 'chat_sessions');
  const sql = hasSessions
    ? `SELECT m.session_id, m.message_id, m.created_at, m.turn_started_at, m.role,
              m.turn_credits, m.turn_total_tokens, s.model, s.title, s.cwd
       FROM chat_session_messages m
       LEFT JOIN chat_sessions s ON s.session_id = m.session_id`
    : `SELECT session_id, message_id, created_at, turn_started_at, role,
              turn_credits, turn_total_tokens, NULL AS model, NULL AS title, NULL AS cwd
       FROM chat_session_messages`;
  const rows = db.prepare(sql).all();
  rowsCache.set(db, { at: Date.now(), rows });
  return rows;
}

const TURNS_TTL = 60000;
const turnsCache = new WeakMap();

function loadTurnDetails(db, force = false) {
  const cached = turnsCache.get(db);
  if (!force && cached && Date.now() - cached.at < TURNS_TTL) return cached.map;
  const map = new Map();
  if (tableExists(db, 'chat_session_messages')) {
    try {
      const rows = db.prepare(`
        SELECT m.message_id AS messageId,
               COALESCE(json_extract(m.payload_json, '$.turnMetrics.turnCount'), 0) AS turnCount,
               (SELECT MIN(julianday(json_extract(p.value, '$.startedAt')))
                  FROM json_each(m.payload_json, '$.parts') p
                 WHERE json_extract(p.value, '$.type') = 'thinking'
                   AND json_extract(p.value, '$.startedAt') IS NOT NULL) AS firstStartedJd
          FROM chat_session_messages m
         WHERE m.role = 'assistant'
           AND m.payload_json IS NOT NULL
           AND json_valid(m.payload_json)
      `).all();
      for (const row of rows) {
        const firstTokenAt = row.firstStartedJd
          ? (Number(row.firstStartedJd) - 2440587.5) * DAY_MS
          : null;
        map.set(row.messageId, {
          requests: Math.max(1, Number(row.turnCount) || 0),
          firstTokenAt: Number.isFinite(firstTokenAt) ? firstTokenAt : null,
        });
      }
    } catch {
      // JSON1 不可用时退回：每条助手消息按 1 次请求计，首字耗时不可用。
    }
  }
  turnsCache.set(db, { at: Date.now(), map });
  return map;
}

function dbUsage(db, since, force = false) {
  const usage = emptyUsage();
  const rows = loadMessageRows(db, force);
  const turns = loadTurnDetails(db, force);
  const sessions = new Set();
  for (const row of rows) {
    if (row.role !== 'user' && row.role !== 'assistant') continue;
    const ts = Number(row.created_at) || 0;
    if (ts && ts < since) continue;
    const key = ts ? dayKey(ts) : dayKey(Date.now());
    const credits = Number(row.turn_credits) || 0;
    const tokens = Number(row.turn_total_tokens) || 0;
    const detail = row.role === 'assistant' ? turns.get(row.message_id) : null;
    const requests = row.role === 'assistant' ? Math.max(1, Number(detail?.requests) || 0) : 0;
    const firstTokenMs = row.role === 'assistant' && detail?.firstTokenAt
      ? firstTokenDelta(detail.firstTokenAt, Number(row.turn_started_at) || ts)
      : null;
    const day = dayBucket(usage.byDay, key);
    const model = modelBucket(usage.byModel, row.model);
    day.credits += credits;
    day.messages += 1;
    day.requests += requests;
    if (firstTokenMs !== null) day.latency.push(firstTokenMs);
    model.credits += credits;
    model.messages += 1;
    model.requests += requests;
    if (firstTokenMs !== null) model.latency.push(firstTokenMs);
    usage.credits += credits;
    usage.tokens += tokens;
    usage.messages += 1;
    usage.requests += requests;
    if (row.role === 'user') usage.userMessages += 1;
    else usage.assistantMessages += 1;
    if (firstTokenMs !== null) usage.latency.push(firstTokenMs);
    if (row.session_id) {
      sessions.add(row.session_id);
      const s = usage.topSessions.get(row.session_id) || {
        sessionId: row.session_id,
        title: row.title || '',
        model: normalizeModel(row.model),
        cwd: row.cwd || '',
        credits: 0,
        tokens: 0,
        messages: 0,
        requests: 0,
        loggedRequests: 0,
        latency: [],
        updatedAt: 0,
      };
      s.credits += credits;
      s.tokens += tokens;
      s.messages += 1;
      s.requests += requests;
      if (firstTokenMs !== null) s.latency.push(firstTokenMs);
      s.updatedAt = Math.max(s.updatedAt, ts);
      if (!s.title && row.title) s.title = row.title;
      if (!s.cwd && row.cwd) s.cwd = row.cwd;
      usage.topSessions.set(row.session_id, s);
    }
  }
  usage.sessions = sessions.size;
  return usage;
}

export async function buildUsage(db, days, { force = false } = {}) {
  const since = rangeStart(days);
  await ensureIndex(since);
  const base = dbUsage(db, since, force);
  const scanned = aggregateWindow(since);

  for (const [key, value] of scanned.byDay) {
    const day = dayBucket(base.byDay, key);
    day.tokens += value.tokens;
    day.processedTokens += value.processedTokens;
    day.loggedRequests += value.requests;
  }
  for (const [model, value] of scanned.byModel) {
    const m = modelBucket(base.byModel, model);
    m.tokens += value.tokens;
    m.input += value.input;
    m.output += value.output;
    m.cacheRead += value.cacheRead;
    m.cacheWrite += value.cacheWrite;
    m.totalTokens += value.totalTokens;
    m.loggedRequests += value.requests;
  }
  const hasTokenData = scanned.requests > 0 || scanned.tokens > 0;
  for (const [sessionId, value] of scanned.bySession) {
    const s = base.topSessions.get(sessionId);
    if (s) {
      s.tokens = hasTokenData ? value.tokens : s.tokens + value.tokens;
      s.loggedRequests = value.requests;
    }
  }

  base.tokens = hasTokenData ? scanned.tokens : base.tokens;
  base.inputTokens = scanned.inputTokens;
  base.outputTokens = scanned.outputTokens;
  base.cacheReadTokens = scanned.cacheReadTokens;
  base.cacheWriteTokens = scanned.cacheWriteTokens;
  base.loggedRequests = scanned.requests;
  const processedTokens = hasTokenData ? base.inputTokens + base.outputTokens : base.tokens;
  const cacheBase = base.inputTokens;
  const pricing = creditPricing();
  const latency = latencySummary(base.latency);

  const sessionObjects = [...base.topSessions.values()]
    .sort((a, b) => b.credits - a.credits || b.requests - a.requests || b.updatedAt - a.updatedAt)
    .map((s) => {
      const named = displayModel(s.model);
      const { latency: values, ...rest } = s;
      return {
        ...rest,
        credits: round(s.credits),
        cost: costOf(s.credits, pricing.pricePerCredit),
        modelDisplay: named.display,
        modelAlias: named.alias,
        ...latencyFields(values),
      };
    });

  return {
    since,
    credits: round(base.credits),
    tokens: base.tokens,
    newTokens: base.tokens,
    newInputTokens: Math.max(0, base.inputTokens - base.cacheReadTokens),
    processedTokens,
    totalTokens: processedTokens,
    inputTokens: base.inputTokens,
    outputTokens: base.outputTokens,
    cacheReadTokens: base.cacheReadTokens,
    cacheWriteTokens: base.cacheWriteTokens,
    cacheHitRate: cacheBase > 0 ? round((base.cacheReadTokens / cacheBase) * 100, 1) : null,
    hasTokenData,
    messages: base.messages,
    userMessages: base.userMessages,
    assistantMessages: base.assistantMessages,
    requests: base.requests,
    loggedRequests: base.loggedRequests,
    sessions: base.sessions,
    avgFirstTokenMs: latency.avg,
    p50FirstTokenMs: latency.p50,
    p90FirstTokenMs: latency.p90,
    firstTokenSamples: latency.samples,
    firstTokenCoverage: base.assistantMessages
      ? round((latency.samples / base.assistantMessages) * 100, 1)
      : 0,
    cost: costOf(base.credits, pricing.pricePerCredit),
    pricing,
    byDay: [...base.byDay.values()]
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((d) => {
        const { latency: values, ...rest } = d;
        return {
          ...rest,
          credits: round(d.credits),
          cost: costOf(d.credits, pricing.pricePerCredit),
          ...latencyFields(values),
        };
      }),
    byModel: [...base.byModel.values()]
      .sort((a, b) => b.credits - a.credits || b.requests - a.requests || b.totalTokens - a.totalTokens)
      .map((m) => {
        const named = displayModel(m.model);
        const { latency: values, ...rest } = m;
        const modelCacheBase = m.input;
        return {
          ...rest,
          credits: round(m.credits),
          cost: costOf(m.credits, pricing.pricePerCredit),
          displayName: named.display,
          alias: named.alias,
          totalTokens: m.totalTokens,
          newTokens: Math.max(0, m.input - m.cacheRead + m.output),
          newInputTokens: Math.max(0, m.input - m.cacheRead),
          processedTokens: m.input + m.output,
          hasTokenData: m.loggedRequests > 0,
          cacheHitRate: modelCacheBase > 0 ? round((m.cacheRead / modelCacheBase) * 100, 1) : null,
          ...latencyFields(values),
        };
      }),
    topSessions: sessionObjects.slice(0, 10),
    sessionList: sessionObjects.slice(0, SESSION_LIST_LIMIT),
    sessionListTotal: sessionObjects.length,
    sessionListTruncated: sessionObjects.length > SESSION_LIST_LIMIT,
    tokenScan: {
      filesScanned: scanned.filesScanned,
      filesSkipped: scanned.filesSkipped,
      roots: scanned.roots,
    },
  };
}

function parseSnapshot(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function buildContext(db, { limit = 10, sessionId = null, threshold = 0.85 } = {}) {
  const out = {
    threshold,
    riskyCount: 0,
    sessions: [],
  };
  if (!tableExists(db, 'chat_session_context_usage')) return out;
  const hasSessions = tableExists(db, 'chat_sessions');
  const sql = hasSessions
    ? `SELECT c.session_id, c.updated_at, c.snapshot_json, s.title, s.model, s.cwd
       FROM chat_session_context_usage c
       LEFT JOIN chat_sessions s ON s.session_id = c.session_id
       ORDER BY c.updated_at DESC`
    : `SELECT session_id, updated_at, snapshot_json, NULL AS title, NULL AS model, NULL AS cwd
       FROM chat_session_context_usage ORDER BY updated_at DESC`;
  const rows = db.prepare(sql).all();
  const now = Date.now();
  for (const row of rows) {
    if (sessionId && row.session_id !== sessionId) continue;
    const snapshot = parseSnapshot(row.snapshot_json);
    if (!snapshot) continue;
    const percent = normPct(snapshot.percentage);
    const categories = (Array.isArray(snapshot.categories) ? snapshot.categories : [])
      .filter((c) => c && c.type !== 'free_space')
      .map((c) => ({
        type: c.type,
        label: CONTEXT_LABELS[c.type] || c.name || c.type,
        percent: round(normPct(c.percentage) * 100, 1),
        tokens: Number(c.tokens) || 0,
      }))
      .filter((c) => c.percent > 0)
      .sort((a, b) => b.percent - a.percent);
    const updatedAt = Number(row.updated_at) || 0;
    const stale = updatedAt > 0 && now - updatedAt > 7 * DAY_MS;
    const risk = percent >= threshold;
    if (risk) out.riskyCount += 1;
    if (out.sessions.length >= limit) continue;
    let advice = '正常';
    if (percent >= 0.95) advice = '已接近上下文上限，建议先压缩再继续。';
    else if (percent >= 0.85) advice = '接近自动压缩阈值，建议先固化关键结论再压缩。';
    else if (percent >= 0.7) advice = '偏高，留意后续文件读取与工具输出。';
    out.sessions.push({
      sessionId: row.session_id,
      title: row.title || '',
      model: normalizeModel(row.model),
      modelDisplay: displayModel(row.model).display,
      modelAlias: displayModel(row.model).alias,
      cwd: row.cwd || '',
      percent: round(percent * 100, 1),
      categories,
      autoCompactThreshold: round(normPct(snapshot.autoCompactThresholdPercentage) * 100, 1),
      autoCompactEnabled: Boolean(snapshot.isAutoCompactEnabled),
      tokenCountsAvailable: Boolean(snapshot.tokenCountsAvailable),
      state: snapshot.state || '',
      stats: snapshot.sessionStats || null,
      updatedAt,
      stale,
      risk,
      advice,
    });
  }
  return out;
}

export async function buildDashboard(db, dbFile, days, options = {}) {
  const usage = await buildUsage(db, days, options);
  const context = buildContext(db, { limit: 100 });
  return {
    generatedAt: Date.now(),
    source: {
      dbFile,
      days: Math.min(365, Math.max(1, Number(days) || 1)),
      rangeStart: usage.since,
      tokenNote: 'Credits 来自本机 main.sqlite 的每轮计费，计费以它为准。输入已包含缓存读；新增 Token = 输入 − 缓存读 + 输出；缓存命中率 = 缓存读 ÷ 输入。内置模型未上报 token 时显示“未上报”。',
      requestNote: '请求数来自 main.sqlite 每轮 turnMetrics.turnCount 之和，同一轮内的多次模型调用也计入；日志请求数来自会话日志，口径更窄。',
      latencyNote: '首字耗时为每轮首个 thinking 时间戳减轮次开始时间（上限 180 秒），只统计有思考时间戳的轮次，不是服务端 TTFT。',
      costNote: `费用按 Credits × 人民币单价估算，默认 ${usage.pricing.source}；不是实际账单，可在界面调整单价。`,
      privacy: '只读本机会话数据，不读取对话正文，不上传。',
    },
    usage,
    context,
  };
}

