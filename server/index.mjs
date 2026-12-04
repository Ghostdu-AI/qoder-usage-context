#!/usr/bin/env node
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import { openStore } from './store.mjs';
import {
  buildDashboard,
  buildUsage,
  buildContext,
  normalizeModel,
} from './stats.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const VERSION = '0.3.8';
const SERVER_NAME = 'qoder-usage-context';
const RELAY_BASE = (process.env.QODER_RELAY_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
const RESOURCE_URI = `ui://qoder-usage-context/dashboard/v${VERSION}.html`;
const UI_META = {
  ui: { resourceUri: RESOURCE_URI },
  'ui/resourceUri': RESOURCE_URI,
  'qoder/ui': {
    entrypoints: [{ type: 'global' }, { type: 'thread' }],
  },
};

const emptySchema = { type: 'object', properties: {}, additionalProperties: false };
const daysSchema = {
  type: 'object',
  properties: {
    days: {
      type: 'integer',
      minimum: 1,
      maximum: 365,
      description: '统计窗口：1=今天，7=近7天，30=近30天。',
    },
    refresh: {
      type: 'boolean',
      description: '跳过 30 秒结果缓存，强制重新汇总。',
    },
  },
  additionalProperties: false,
};

const TOOLS = [
  {
    name: 'dashboard_data',
    title: '用量与上下文看板',
    description: '打开 Qoder 本机用量与上下文看板：Credits/费用估算、Token、请求数、首字耗时、按模型分布、独立会话明细、上下文占用与压缩风险。只读本地数据。',
    inputSchema: daysSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: UI_META,
  },
  {
    name: 'usage_summary',
    title: '用量汇总',
    description: '汇总指定窗口内的 Credits、费用估算、请求数、首字耗时与 Token 明细（输入、输出、缓存命中率、新增量），可按模型或按天分组。新增 = 输入 − 缓存读 + 输出。请求数来自 main.sqlite 的每轮 turnCount；首字耗时是 thinking 时间戳代理值；费用按 Credits × 单价估算，不是账单。',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'integer', minimum: 1, maximum: 365, description: '统计窗口天数。' },
        group_by: { type: 'string', enum: ['model', 'day'], description: '分组维度。' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'context_status',
    title: '上下文占用',
    description: '读取会话的上下文占用快照：总占用百分比、分类占比、自动压缩阈值与会话统计。用于判断是否需要压缩或新开会话。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回最近的会话数量，默认 10。' },
        session_id: { type: 'string', description: '只看指定会话。' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'context_risks',
    title: '上下文风险',
    description: '列出上下文占用超过阈值的会话，并给出压缩建议。默认阈值 85%。',
    inputSchema: {
      type: 'object',
      properties: {
        threshold: { type: 'number', minimum: 0.5, maximum: 1, description: '占用比例阈值，默认 0.85。' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '最多返回数量，默认 10。' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'relay_status',
    title: '中继器状态',
    description: '查看本机 opencode-go 中继器是否运行、监听端口、已配置请求头数量与配置文件路径。只读。',
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'relay_config_get',
    title: '读取中继器请求头',
    description: '读取中继器当前的自定义请求头配置。返回值包含请求头名称和值，仅在本机使用。',
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'relay_config_set',
    title: '保存中继器请求头',
    description: '覆盖保存中继器的自定义请求头，保存后立即生效，无需重启。传空对象表示清空。x-opencode-session 由中继器自动维护，不允许手动配置。',
    inputSchema: {
      type: 'object',
      properties: {
        headers: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: '请求头对象，例如 {"authorization":"Bearer ..."}。',
        },
      },
      required: ['headers'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
];

function textResult(text, structuredContent) {
  return {
    content: [{ type: 'text', text }],
    structuredContent,
  };
}

function errorResult(error) {
  return {
    content: [{ type: 'text', text: `读取本机用量数据失败：${error.message}` }],
    isError: true,
  };
}

let storePromise;

async function store() {
  if (!storePromise) storePromise = openStore();
  return storePromise;
}

function fmtNumber(value, digits = 0) {
  const n = Number(value) || 0;
  return new Intl.NumberFormat('zh-CN', {
    maximumFractionDigits: digits,
    minimumFractionDigits: 0,
  }).format(n);
}

function fmtTokens(value) {
  const n = Number(value) || 0;
  if (n >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`;
  if (n >= 1e4) return `${(n / 1e4).toFixed(1)} 万`;
  return fmtNumber(n);
}

function fmtDuration(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
  const minutes = Math.floor(n / 60000);
  const seconds = Math.round((n % 60000) / 1000);
  return `${minutes}m${seconds ? ` ${seconds}s` : ''}`;
}

function fmtCost(value, pricing) {
  const n = Number(value) || 0;
  const symbol = pricing?.symbol || '¥';
  if (n === 0) return `${symbol}0.00`;
  if (n < 0.01) return `${symbol}${n.toFixed(4)}`;
  if (n < 1) return `${symbol}${n.toFixed(3)}`;
  return `${symbol}${n.toFixed(2)}`;
}

function usageText(usage, days, groupBy) {
  const latency = usage.firstTokenSamples
    ? `首字 ${fmtDuration(usage.avgFirstTokenMs)}（中位 ${fmtDuration(usage.p50FirstTokenMs)} · P90 ${fmtDuration(usage.p90FirstTokenMs)} · ${usage.firstTokenSamples} 次可测，覆盖 ${usage.firstTokenCoverage}%）`
    : '首字 —（没有可用的 thinking 时间戳）';
  const lines = [
    `近 ${days} 天：Credits ${fmtNumber(usage.credits, 2)} · 费用估算 ${fmtCost(usage.cost, usage.pricing)} · 请求 ${fmtNumber(usage.requests)}（日志 ${fmtNumber(usage.loggedRequests)}） · ${latency} · 新增 Token ${usage.hasTokenData ? fmtTokens(usage.newTokens) : '未上报'} · 会话 ${usage.sessions} · 消息 ${usage.messages}`,
  ];
  if (usage.hasTokenData) {
    const hit = usage.cacheHitRate === null ? '—' : usage.cacheHitRate + '%';
    lines.push(
      `Token 明细：新增输入 ${fmtTokens(usage.newInputTokens)} · 输出 ${fmtTokens(usage.outputTokens)} · 缓存命中 ${hit} · 新增合计 ${fmtTokens(usage.newTokens)}（原始输入 ${fmtTokens(usage.inputTokens)}，其中缓存读 ${fmtTokens(usage.cacheReadTokens)}）`
    );
  }
  if (groupBy === 'day') {
    for (const day of usage.byDay.slice(-10)) {
      lines.push(
        `${day.date}：Credits ${fmtNumber(day.credits, 2)} · 费用 ${fmtCost(day.cost, usage.pricing)} · 请求 ${fmtNumber(day.requests)} · 首字 ${day.firstTokenSamples ? fmtDuration(day.avgFirstTokenMs) : '—'} · 新增 Token ${fmtTokens(day.tokens)} · 消息 ${day.messages}`
      );
    }
  } else {
    for (const model of usage.byModel.slice(0, 8)) {
      const modelLatency = model.firstTokenSamples
        ? `首字 ${fmtDuration(model.avgFirstTokenMs)}（${model.firstTokenSamples} 次）`
        : '首字 —';
      const base = `${model.displayName}：请求 ${fmtNumber(model.requests)} · Credits ${fmtNumber(model.credits, 2)} · 费用 ${fmtCost(model.cost, usage.pricing)} · ${modelLatency}`;
      if (!model.hasTokenData) {
        lines.push(`${base} · Token 未上报（本机日志没有该模型的用法明细）`);
        continue;
      }
      const hit = model.cacheHitRate === null ? '—' : model.cacheHitRate + '%';
      lines.push(
        `${base} · 新增输入 ${fmtTokens(model.newInputTokens)} · 输出 ${fmtTokens(model.output)} · 缓存命中 ${hit}`
      );
    }
  }
  lines.push(`说明：请求数 = main.sqlite 每轮 turnMetrics.turnCount 之和，同一轮内的多次模型调用也计入；日志请求数为会话日志口径。首字耗时 = 每轮首个 thinking 时间戳 − 轮次开始时间（上限 180 秒），只统计有思考时间戳的轮次，不是服务端 TTFT。费用 = Credits × 人民币单价，默认 ${usage.pricing.source}，不是实际账单。内置模型未上报 token 时只显示 Credits。`);
  return lines.join('\n');
}

function contextText(context) {
  const lines = [];
  if (!context.sessions.length) {
    lines.push('没有可读的上下文快照。请先在 Qoder 里打开一个已有对话的任务。');
    return lines.join('\n');
  }
  lines.push(`最近 ${context.sessions.length} 个会话，${context.riskyCount} 个达到风险阈值（${Math.round(context.threshold * 100)}%）。`);
  for (const s of context.sessions) {
    const title = s.title || s.sessionId.slice(0, 8);
    const stats = s.stats
      ? `消息 ${s.stats.messageCount ?? '-'} · 工具 ${s.stats.toolCalls?.total ?? '-'} · +${s.stats.linesChanged?.added ?? 0}/-${s.stats.linesChanged?.removed ?? 0} 行`
      : '无会话统计';
    lines.push(
      `- ${title}（${s.modelDisplay || s.model}）：${s.percent}%${s.risk ? ' ⚠️' : ''} · ${stats}${s.stale ? ' · 快照已过期' : ''}`
    );
    if (s.categories.length) {
      lines.push(`  分类：${s.categories.map((c) => `${c.label} ${c.percent}%`).join(' · ')}`);
    }
    if (s.advice && s.advice !== '正常') lines.push(`  建议：${s.advice}`);
  }
  return lines.join('\n');
}

const DASH_TTL = 30000;
const dashCache = new Map();
const dashInflight = new Map();

async function dashboardData(args, force = false) {
  const days = Math.min(365, Math.max(1, Number(args.days) || 7));
  const hit = dashCache.get(days);
  if (!force && hit && Date.now() - hit.at < DASH_TTL) return hit.data;
  const inflight = dashInflight.get(days);
  if (inflight) return inflight;
  const task = (async () => {
    const { db, file } = await store();
    const data = await buildDashboard(db, file, days, { force });
    dashCache.set(days, { at: Date.now(), data });
    return data;
  })().finally(() => dashInflight.delete(days));
  dashInflight.set(days, task);
  return task;
}

async function relayFetch(pathname, options = {}) {
  const url = `${RELAY_BASE}${pathname}`;
  let res;
  try {
    res = await fetch(url, {
      ...options,
      headers: {
        'content-type': 'application/json',
        'x-relay-admin': '1',
        ...(options.headers || {}),
      },
      signal: AbortSignal.timeout(6000),
    });
  } catch (error) {
    throw new Error(`连接中继器失败（${RELAY_BASE}）：${error.message}`);
  }
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `中继器返回 HTTP ${res.status}`);
  }
  return data;
}

function relayHeadersText(data) {
  const names = Object.keys(data.headers || {});
  const where = data.configPath ? ` · 配置文件 ${data.configPath}` : '';
  if (!names.length) return `中继器当前没有自定义请求头${where}`;
  return `中继器当前有 ${names.length} 个自定义请求头：${names.join('、')}${where}`;
}

async function callTool(name, args = {}) {
  if (name === 'dashboard_data') {
    const force = args.refresh === true;
    const data = await dashboardData(args, force);
    const days = data.source.days;
    return textResult(
      `已读取近 ${days} 天数据：Credits ${fmtNumber(data.usage.credits, 2)}，费用约 ${fmtCost(data.usage.cost, data.usage.pricing)}，请求 ${fmtNumber(data.usage.requests)}，首字 ${data.usage.firstTokenSamples ? fmtDuration(data.usage.avgFirstTokenMs) : '—'}，新增 Token ${data.usage.hasTokenData ? fmtTokens(data.usage.newTokens) : '未上报'}，${data.context.riskyCount} 个会话上下文偏紧。`,
      data
    );
  }
  if (name === 'usage_summary') {
    const days = Math.min(365, Math.max(1, Number(args.days) || 7));
    const groupBy = args.group_by === 'day' ? 'day' : 'model';
    const { db } = await store();
    const usage = await buildUsage(db, days);
    return textResult(usageText(usage, days, groupBy), {
      days,
      groupBy,
      credits: usage.credits,
      tokens: usage.newTokens,
      newTokens: usage.newTokens,
      newInputTokens: usage.newInputTokens,
      processedTokens: usage.processedTokens,
      messages: usage.messages,
      userMessages: usage.userMessages,
      assistantMessages: usage.assistantMessages,
      sessions: usage.sessions,
      requests: usage.requests,
      loggedRequests: usage.loggedRequests,
      avgFirstTokenMs: usage.avgFirstTokenMs,
      p50FirstTokenMs: usage.p50FirstTokenMs,
      p90FirstTokenMs: usage.p90FirstTokenMs,
      firstTokenSamples: usage.firstTokenSamples,
      firstTokenCoverage: usage.firstTokenCoverage,
      cost: usage.cost,
      pricing: usage.pricing,
      byDay: usage.byDay,
      byModel: usage.byModel.map((m) => ({ ...m, model: normalizeModel(m.model) })),
      topSessions: usage.topSessions,
    });
  }
  if (name === 'context_status') {
    const limit = Math.min(50, Math.max(1, Number(args.limit) || 10));
    const { db } = await store();
    const context = buildContext(db, {
      limit,
      sessionId: typeof args.session_id === 'string' ? args.session_id : null,
    });
    return textResult(contextText(context), context);
  }
  if (name === 'context_risks') {
    const threshold = Math.min(1, Math.max(0.5, Number(args.threshold) || 0.85));
    const limit = Math.min(50, Math.max(1, Number(args.limit) || 10));
    const { db } = await store();
    const context = buildContext(db, { limit: 200, threshold });
    context.sessions = context.sessions.filter((s) => s.risk).slice(0, limit);
    return textResult(contextText(context), context);
  }
  if (name === 'relay_status') {
    const data = await relayFetch('/admin/status');
    const names = Array.isArray(data.headerNames) ? data.headerNames : [];
    return textResult(
      `中继器运行中：${data.upstream || RELAY_BASE} · 端口 ${data.port ?? '—'} · PID ${data.pid ?? '—'} · 请求头 ${names.length} 个${data.configPath ? ` · 配置 ${data.configPath}` : ''}`,
      data
    );
  }
  if (name === 'relay_config_get') {
    const data = await relayFetch('/admin/config');
    return textResult(relayHeadersText(data), data);
  }
  if (name === 'relay_config_set') {
    const headers = args.headers && typeof args.headers === 'object' && !Array.isArray(args.headers)
      ? args.headers
      : {};
    const data = await relayFetch('/admin/config', {
      method: 'PUT',
      body: JSON.stringify({ headers }),
    });
    const names = Object.keys(data.headers || {});
    return textResult(
      names.length
        ? `已保存 ${names.length} 个请求头并立即生效：${names.join('、')}`
        : '已清空中继器自定义请求头，立即生效。',
      data
    );
  }
  throw new Error(`未知工具：${name}`);
}

function resourcePayload() {
  const html = readFileSync(path.join(ROOT, 'ui', 'index.html'), 'utf8');
  return {
    contents: [
      {
        uri: RESOURCE_URI,
        name: '用量与上下文看板',
        mimeType: 'text/html;profile=mcp-app',
        text: html,
        _meta: {
          ui: {
            prefersBorder: false,
            csp: { frameDomains: [], connectDomains: [], resourceDomains: [] },
          },
          'qoder/ui': {
            availableDisplayModes: ['inline', 'fullscreen'],
            preferredDisplayMode: 'fullscreen',
          },
        },
      },
    ],
  };
}

async function dispatch(message) {
  if (
    !message ||
    Array.isArray(message) ||
    message.jsonrpc !== '2.0' ||
    typeof message.method !== 'string'
  ) {
    return null;
  }
  const hasId = Object.hasOwn(message, 'id') && message.id !== null;
  const reply = (result) => ({ jsonrpc: '2.0', id: message.id, result });
  const fail = (code, msg) => ({ jsonrpc: '2.0', id: message.id, error: { code, message: msg } });

  try {
    if (message.method === 'initialize') {
      return reply({
        protocolVersion: message.params?.protocolVersion || '2025-11-25',
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
        },
        serverInfo: { name: SERVER_NAME, version: VERSION },
      });
    }
    if (message.method === 'ping') return reply({});
    if (message.method === 'tools/list') return reply({ tools: TOOLS });
    if (message.method === 'resources/list') {
      return reply({
        resources: [
          {
            uri: RESOURCE_URI,
            name: '用量与上下文看板',
            mimeType: 'text/html;profile=mcp-app',
          },
        ],
      });
    }
    if (message.method === 'resources/read') {
      const uri = message.params?.uri;
      if (uri !== RESOURCE_URI) {
        return hasId ? fail(-32002, `未知资源：${uri}`) : null;
      }
      return reply(resourcePayload());
    }
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments || {};
      if (!TOOLS.some((tool) => tool.name === name)) {
        return reply(errorResult(new Error(`未知工具：${name}`)));
      }
      try {
        return reply(await callTool(name, args));
      } catch (error) {
        return reply(errorResult(error));
      }
    }
    if (!hasId) return null;
    return fail(-32601, `未实现的方法：${message.method}`);
  } catch (error) {
    if (!hasId) return null;
    return fail(-32000, error.message);
  }
}

async function runStdio() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch (error) {
      process.stderr.write(`[${SERVER_NAME}] 无法解析 JSON-RPC：${error.message}\n`);
      continue;
    }
    const response = await dispatch(message);
    if (response) process.stdout.write(JSON.stringify(response) + '\n');
  }
}

function runHttp(port) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
      if (url.pathname === '/' || url.pathname === '/index.html') {
        const html = readFileSync(path.join(ROOT, 'ui', 'index.html'), 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(html);
        return;
      }
      if (url.pathname === '/api/dashboard') {
        const days = Number(url.searchParams.get('days')) || 7;
        const force = url.searchParams.get('refresh') === '1';
        const data = await dashboardData({ days }, force);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(data));
        return;
      }
      if (url.pathname === '/api/health') {
        const { file } = await store();
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, db: file, version: VERSION }));
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: error.message }));
    }
  });
  server.listen(port, '127.0.0.1', () => {
    process.stderr.write(`[${SERVER_NAME}] 预览地址 http://127.0.0.1:${port}\n`);
  });
}

const args = process.argv.slice(2);
const serveIndex = args.indexOf('--serve');
const portIndex = args.indexOf('--port');
if (serveIndex >= 0) {
  const port = portIndex >= 0 ? Number(args[portIndex + 1]) || 8765 : 8765;
  runHttp(port);
} else {
  runStdio();
}
