---
name: "usage"
description: "用量"
---

查询本机 Qoder 用量：调用 `usage_summary`，默认看近 7 天，按模型列出 Credits、Token 和消息数；用户要求时切换 1 天或 30 天。

汇报要求：

- 保留真实数字，缺失就写「无明细」，不要估算。
- 说明 Credits 是计费单位，不是金额。
- Token 只覆盖 BYOK/网关请求，内置模型可能没有 token 明细。
