import { spawn } from 'node:child_process';
import readline from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(here, '..', 'server', 'index.mjs');
const child = spawn(process.execPath, ['--experimental-sqlite', serverPath], {
  stdio: ['pipe', 'pipe', 'pipe'],
});

const pending = new Map();
let nextId = 1;
const rl = readline.createInterface({ input: child.stdout });
rl.on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    console.error('非 JSON 输出:', line.slice(0, 200));
    return;
  }
  if (msg.id !== undefined && pending.has(msg.id)) {
    const { resolve, reject, timer } = pending.get(msg.id);
    pending.delete(msg.id);
    clearTimeout(timer);
    if (msg.error) reject(new Error(msg.error.message));
    else resolve(msg.result);
  }
});
child.stderr.on('data', (chunk) => process.stderr.write('[server] ' + chunk));
child.on('exit', (code) => {
  if (code !== 0) console.error('server exited', code);
});

function request(method, params = {}, timeout = 20000) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} 超时`));
    }, timeout);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

function notify(method, params = {}) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
}

const fail = (message) => {
  console.error('冒烟失败:', message);
  child.kill();
  process.exit(1);
};

try {
  const init = await request('initialize', {
    protocolVersion: '2026-01-26',
    capabilities: {},
    clientInfo: { name: 'smoke', version: '0.0.1' },
  });
  notify('notifications/initialized');
  console.log('initialize:', init.serverInfo.name, init.protocolVersion);

  const tools = await request('tools/list');
  const names = tools.tools.map((t) => t.name);
  console.log('tools:', names.join(', '));
  for (const required of ['dashboard_data', 'usage_summary', 'context_status', 'context_risks']) {
    if (!names.includes(required)) fail('缺少工具 ' + required);
  }
  const uiTool = tools.tools.find((t) => t.name === 'dashboard_data');
  if (!uiTool._meta?.ui?.resourceUri) fail('dashboard_data 缺少 ui.resourceUri');
  if (!uiTool._meta?.['qoder/ui']?.entrypoints?.some((e) => e.type === 'global')) {
    fail('dashboard_data 缺少 global 入口');
  }

  const usage = await request('tools/call', { name: 'usage_summary', arguments: { days: 7, group_by: 'model' } });
  const usageData = usage.structuredContent;
  if (typeof usageData.credits !== 'number') fail('usage_summary 未返回 credits');
  if (typeof usageData.requests !== 'number') fail('usage_summary 未返回 requests');
  if (typeof usageData.cost !== 'number') fail('usage_summary 未返回 cost');
  if (!Array.isArray(usageData.topSessions)) fail('usage_summary 未返回 topSessions');
  console.log('usage_summary:', usageData.credits, 'credits,', usageData.requests, 'requests, cost', usageData.cost, ', first-token', usageData.avgFirstTokenMs, 'ms,', usageData.sessions, 'sessions');
  console.log('文本输出:', usage.content?.[0]?.text?.split('\n')[0]);

  const ctx = await request('tools/call', { name: 'context_status', arguments: { limit: 3 } });
  if (!Array.isArray(ctx.structuredContent?.sessions)) fail('context_status 未返回 sessions');
  console.log('context_status:', ctx.structuredContent.sessions.length, 'sessions, risky', ctx.structuredContent.riskyCount);

  const resources = await request('resources/list');
  if (!resources.resources?.some((r) => r.uri.startsWith('ui://'))) fail('resources/list 没有 ui:// 资源');
  const resource = await request('resources/read', { uri: resources.resources[0].uri });
  const html = resource.contents?.[0]?.text || '';
  if (!html.includes('用量与上下文管家')) fail('UI HTML 内容异常');
  if (!html.includes('data-panel="sessions"')) fail('UI 缺少独立会话 Tab');
  console.log('resources/read:', resource.contents[0].mimeType, html.length, 'chars');

  console.log('冒烟通过');
  child.kill();
} catch (error) {
  fail(error.message);
}
