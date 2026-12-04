# 用量与上下文管家（qoder-usage-context）

一个装在 Qoder 里的本地小插件：看 Credits / 费用 / 请求 / 首字耗时 / Token 用量，顺手做上下文体检。

- 中文界面，全局看板可固定在左侧栏（Qoder 支持时）
- 顶部 Tab：概览 / 会话 / 模型 / 上下文；会话明细单独一页
- Credits 来自本机 `main.sqlite` 的每轮计费，是准的
- 请求数来自每轮 `turnMetrics.turnCount`；首字耗时用 thinking 时间戳做代理
- 费用按 Credits × 人民币单价估算，默认 `¥40 / 1,000 Credits`，可在界面改单价或切币种
- Token 来自会话日志里能读到的请求，内置模型可能没有明细
- 上下文占用来自 Qoder 自己的上下文快照，显示分类占比与压缩建议
- 全程只读、不读对话正文、不上传

## 目录结构

```
qoder-usage-context/
├── .qoder-plugin/plugin.json   # 插件清单
├── .mcp.json                   # MCP 服务启动配置
├── server/                     # 零依赖 MCP 服务 + 数据聚合
├── ui/index.html               # 全局看板（MCP Apps 单文件页面）
├── skills/qoder-usage-coach/   # 技能：用量与上下文体检
├── commands/                   # /usage、/context-check
├── scripts/                    # 自检、协议冒烟、打包
└── dist/                       # 打好的 zip 和预览截图
```

## 安装

1. 打包（版本号自动取 `plugin.json`）：
   ```bash
   node scripts/pack.mjs
   # 或 PowerShell：powershell -ExecutionPolicy Bypass -File scripts/pack.ps1
   ```
   产物在 `dist/qoder-usage-context-<version>.zip`（`dist/` 不入库）。
2. 在 Qoder 打开 **扩展 → 插件 → 添加插件 → 导入插件**，选择 zip。
3. 启用后重启 Qoder（或重载插件）。
4. 入口：
   - 全局：左下角 **更多** 菜单里的应用入口；
   - 会话：对话右侧 **+ → Apps**；
   - 如果当前 Qoder 版本支持固定全局应用，可在应用卡上选择 **钉在左侧栏**。

> 同版本号重复导入不会覆盖旧目录。改代码后先把 `version` 升一位，再打包导入。

## 使用

- 打开看板：默认近 7 天，可切今天 / 30 天。
- 顶部 Tab：
  - **概览**：6 个指标卡（Credits、费用估算、请求数、首字耗时、Token、会话）+ 每日用量；费用单价可在卡片下方调整。
  - **会话**：按 Credits 排序的会话明细，含模型、请求、费用、Token、首字耗时和最近活动。
  - **模型**：按模型看请求、Credits、费用、Token 与首字耗时。
  - **上下文**：上下文占用、分类占比与压缩建议。
- 斜杠命令：`/usage` 看用量，`/context-check` 做上下文体检。
- 也可以直接问：这个月用了多少积分、哪个模型最费、哪个会话上下文快满了。

## 数据口径

| 项 | 来源 | 说明 |
|---|---|---|
| Credits | `main.sqlite` → `chat_session_messages.turn_credits` | Qoder 的计费单位，不是金额 |
| 请求数 | `main.sqlite` → `payload_json.turnMetrics.turnCount` | 每轮内模型调用次数之和，同一轮多次调用也计入；`loggedRequests` 是会话日志中可测到的请求数，口径更窄 |
| 首字耗时 | `main.sqlite` → `payload_json.parts` 首个 `thinking.startedAt` − `turn_started_at` | 只统计有思考时间戳的轮次，上限 180 秒；不是服务端 TTFT，没有时间戳时显示 `—` |
| 费用估算 | Credits × 单价 | 默认 `¥40 / 1,000 Credits`（约 ¥0.04/Credit）；可用环境变量 `QODER_CREDIT_PRICE_CNY` 或界面单价覆盖；套餐折算价不同，不是实际账单 |
| 会话明细 | `main.sqlite` + 会话日志 | 标题、模型、路径、请求、Credits、Token、首字耗时、最近活动；不读正文 |
| 输入/输出/缓存 | 本机会话日志里的 `message.usage` | 按请求累计；输入会包含重复上下文，计费仍以 Credits 为准 |
| 新增 Token | 输入 − 缓存读 + 输出 | 输入已包含缓存读；缓存命中率 = 缓存读 ÷ 输入。累计处理量（输入 + 输出）仍保留在结构化数据的 `processedTokens` 里 |
| 模型名 | `main.sqlite` + `.auth/dynamic-texts.json` | 内部别名会映射为展示名，例如 `dfmodel` → DeepSeek-Flash |
| 上下文占用 | `main.sqlite` → `chat_session_context_usage` | 百分比、分类占比、自动压缩阈值、会话统计 |
| 会话/模型 | `main.sqlite` → `chat_sessions` | 只取标题、模型、路径，不取正文 |

内置模型通常只有 Credits、没有 token 明细；BYOK/网关请求才有 token。看板会把两种口径分开显示，读不到就写“未上报”，不做估算。

会话日志按文件做增量索引：首次全量解析后只读新增内容，索引写在插件目录 `.cache/jsonl-index.json`，删除它只会触发一次重建。看板结果缓存 30 秒，点“刷新”会强制重算。

## 本地开发与自检

```bash
# 数据自检（直连本机 main.sqlite）
node scripts/selftest.mjs 7

# MCP 协议冒烟（initialize / tools / resources）
node scripts/mcp-smoke.mjs

# Token 重复计数核对（按 request_id 判重）
node scripts/audit-tokens.mjs 7

# 浏览器预览（不经过 Qoder，直接看 UI）
node server/index.mjs --serve --port 8765
# 打开 http://127.0.0.1:8765
```

指定数据库：设置环境变量 `QODER_USAGE_DB` 指向 `main.sqlite`。

修改默认费用单价：设置环境变量 `QODER_CREDIT_PRICE_CNY`，例如 `0.04` 表示 `¥0.04 / Credit`；如需美元口径可改设 `QODER_CREDIT_PRICE_USD`。界面里的币种和单价只影响当前浏览器展示，不写回服务端。

## 已知限制

- 需要 Node 22.5+（使用内置 `node:sqlite`）。Qoder 自带运行时不满足时，工具会明确报错，不会返回假数据。
- 首字耗时是代理指标：用每轮首个 `thinking.startedAt` 减轮次开始时间，只覆盖有思考时间戳的轮次；非思考轮次或旧数据会显示 `—`，不能当作服务端 TTFT 或 SLA。
- 费用估算按 Credits × 人民币单价折算，默认 `¥40 / 1,000 Credits`，不代表实际账单；套餐折算价不同（例如 Pro ¥59 / 2,000 Credits），请按实际购买价调整单价。
- 请求数来自 `turnMetrics.turnCount`，日志请求数来自会话日志；两者口径不同，看板会同时给出。
- 桌面端内置模型的本地日志 token 全是 0，输入/输出/缓存/新增会显示“未上报”，但 Credits 仍然准确。
- 旧轮次没有 `turn_credits` 时按 0 计；早期会话的 Token 明细可能缺失，会话页会显示 `—`。
- 上下文快照是 Qoder 自己写的，超过 7 天未更新的会标“快照过期”。
- 本插件不执行压缩；它只给建议，压缩仍用 Qoder 的 `/compact` 或上下文面板操作。
- 这是本地自建插件，没有上架，也没有代码签名。
