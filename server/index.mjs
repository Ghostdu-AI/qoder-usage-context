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
const VERSION = '0.3.4';
const SERVER_NAME = 'qoder-usage-context';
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
    description: '打开 Qoder 本机用量与上下文看板：Credits/Token 用量、按模型分布、上下文占用与压缩风险。只读本地数据。',
    inputSchema: daysSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: UI_META,
  },
  {
    name: 'usage_summary',
    title: '用量汇总',
    description: '汇总指定窗口内的 Credits 与 Token 明细（输入、输出、缓存命中率、新增量），可按模型或按天分组。新增 = 输入 − 缓存读 + 输出。Credits 来自 main.sqlite；Token 来自会话日志中可测到的请求，内置模型未上报时明确返回未上报，不做估算。',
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

function usageText(usage, days, groupBy) {
  const lines = [
    `近 ${days} 天：Credits ${fmtNumber(usage.credits, 2)} · 新增 Token ${usage.hasTokenData ? fmtTokens(usage.newTokens) : '未上报'} · 会话 ${usage.sessions} · 消息 ${usage.messages}`,
  ];
  if (usage.hasTokenData) {
    const hit = usage.cacheHitRate === null ? '—' : usage.cacheHitRate + '%';
    lines.push(
      `Token 明细：新增输入 ${fmtTokens(usage.newInputTokens)} · 输出 ${fmtTokens(usage.outputTokens)} · 缓存命中 ${hit} · 新增合计 ${fmtTokens(usage.newTokens)}（原始输入 ${fmtTokens(usage.inputTokens)}，其中缓存读 ${fmtTokens(usage.cacheReadTokens)}）`
    );
  }
  if (groupBy === 'day') {
    for (const day of usage.byDay.slice(-10)) {
      lines.push(`${day.date}：Credits ${fmtNumber(day.credits, 2)} · 新增 Token ${fmtTokens(day.tokens)} · 消息 ${day.messages}`);
    }
  } else {
    for (const model of usage.byModel.slice(0, 8)) {
      if (!model.hasTokenData) {
        lines.push(`${model.displayName}：Credits ${fmtNumber(model.credits, 2)} · Token 未上报（本机日志没有该模型的用法明细）`);
        continue;
      }
      const hit = model.cacheHitRate === null ? '—' : model.cacheHitRate + '%';
      lines.push(
        `${model.displayName}：Credits ${fmtNumber(model.credits, 2)} · 新增输入 ${fmtTokens(model.newInputTokens)} · 输出 ${fmtTokens(model.output)} · 缓存命中 ${hit}`
      );
    }
  }
  lines.push('说明：Credits 来自本机 main.sqlite 的每轮计费；输入已包含缓存读，新增 Token = 输入 − 缓存读 + 输出，缓存命中率 = 缓存读 ÷ 输入。内置模型未上报 token 时只显示 Credits。');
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

async function callTool(name, args = {}) {
  if (name === 'dashboard_data') {
    const force = args.refresh === true;
    const data = await dashboardData(args, force);
    const days = data.source.days;
    return textResult(
      `已读取近 ${days} 天数据：Credits ${fmtNumber(data.usage.credits, 2)}，新增 Token ${data.usage.hasTokenData ? fmtTokens(data.usage.newTokens) : '未上报'}，${data.context.riskyCount} 个会话上下文偏紧。`,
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
      sessions: usage.sessions,
      byDay: usage.byDay,
      byModel: usage.byModel.map((m) => ({ ...m, model: normalizeModel(m.model) })),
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
