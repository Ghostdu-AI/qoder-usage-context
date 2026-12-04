import { openStore } from '../server/store.mjs';
import { buildDashboard, buildContext } from '../server/stats.mjs';

const days = Number(process.argv[2]) || 7;
const { db, file } = await openStore();
const data = await buildDashboard(db, file, days);
const ctx = buildContext(db, { limit: 5 });

console.log('数据库:', file);
console.log(`窗口: 近 ${data.source.days} 天`);
console.log(
  `Credits: ${data.usage.credits} | Token: ${data.usage.tokens} | 消息: ${data.usage.messages} | 会话: ${data.usage.sessions}`
);
console.log(`模型数: ${data.usage.byModel.length} | 有日流水: ${data.usage.byDay.length} | 会话日志扫描: ${data.usage.tokenScan.filesScanned} 个`);
console.log(`上下文快照: ${ctx.sessions.length} | 风险: ${ctx.riskyCount}`);
for (const s of ctx.sessions.slice(0, 3)) {
  console.log(`- ${s.title || s.sessionId.slice(0, 8)} | ${s.percent}% | ${s.advice}`);
}

const problems = [];
if (!file) problems.push('没有找到数据库');
if (!data.usage || typeof data.usage.credits !== 'number') problems.push('usage 结构异常');
if (!Array.isArray(data.usage.byModel)) problems.push('byModel 不是数组');
if (!Array.isArray(data.usage.byDay)) problems.push('byDay 不是数组');
if (!data.context || !Array.isArray(data.context.sessions)) problems.push('context 结构异常');
if (problems.length) {
  console.error('自检失败:', problems.join('；'));
  process.exit(1);
}
console.log('自检通过');
