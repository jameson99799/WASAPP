# 设计文档：WA 客服台（wa-crm）

日期：2026-12-07
状态：已按用户确认的方向实现 v1（OpenWA + 预留官方 Cloud API 适配层）

## 1. 目标与背景

用户需要一套自建的 WhatsApp 客服系统：在手机/电脑上查看客户会话、收发消息、自动翻译（使用自己的 OpenAI 兼容 AI 接口），支持多账号。用户已有服务器，接受非官方网关（OpenWA）的封号风险，并要求预留官方 Cloud API 的切换能力。

成功标准：
- 手机端页面美观、可直接测试（PWA/APK）
- 多账号可切换，会话与消息实时同步
- 翻译可配置任意 OpenAI 兼容接口（URL/Key/模型/提示词），有缓存
- 接入 OpenWA 后可扫码登录真实账号并收发消息
- 不依赖任何第三方 SaaS；数据都在自己的服务器

非目标（v1）：
- 群聊管理、媒体消息的完整展示（预留扩展）
- 细粒度权限/多客服坐席协作
- 官方 Cloud API 的模板消息审核流程

反目标：
- 不做批量群发/自动化营销（合规与封号风险）
- 不把翻译放到手机端做（多端共享、成本可控）

## 2. 约束

- WhatsApp 非官方协议违反其服务条款，号码可能被封；文档与 UI 中明确提示
- OpenWA 的 API Key 与 AI Key 都存服务端数据库（自托管场景），README 提示备份与访问控制
- 单服务器部署，SQLite 起步；数据量大时可切 PostgreSQL（表结构保持简单）

## 3. 架构

```
手机端（React SPA / PWA / Capacitor APK）
   │ HTTPS REST + WebSocket
   ▼
server（Fastify + node:sqlite）
   ├─ auth      访问密钥 → HMAC token
   ├─ accounts  多账号 + provider 配置
   ├─ inbox     联系人/会话/消息（去重、未读、置顶）
   ├─ translate OpenAI 兼容客户端 + 缓存
   ├─ webhooks  /api/webhooks/:provider/:accountId
   └─ realtime  WS 广播 message.new / message.updated / conversation.updated
   │
   ▼
provider 适配层
   ├─ mock    本地演示（内置种子数据、模拟收消息）
   ├─ openwa  OpenWA REST（sessions / qr / send-text / webhooks）
   └─ cloud   WhatsApp Business Cloud API（graph.facebook.com）
```

## 4. 数据模型

- `accounts(id, name, provider, config_json, status)`
- `contacts(id, account_id, wa_id, name, language, avatar)`
- `conversations(id, account_id, contact_id, wa_chat_id, target_lang, unread, pinned, last_message_at)`
- `messages(id, conversation_id, account_id, wa_message_id, direction, type, text, translation, translated_lang, status, created_at, raw)`
- `ai_configs(id, name, url, api_key, model, system_prompt, temperature, is_default)`
- `templates(id, title, body, category, lang, sort)`
- `translate_cache(key, translated, created_at)`
- `settings(key, value)`

## 5. 关键流程

**收消息**：webhook → provider.parseWebhook → 去重插入 → WS 广播 → 异步翻译 → 更新译文并再次广播。

**发消息**：草稿 →（可选）翻译成联系人语言 → provider.sendText → 入库 → 广播。译文模式下同时保存原文，便于核对。

**翻译**：POST `/api/translate`，按配置选择引擎；系统提示词约束「只输出译文、保持段落、专有名词/链接/数字不译」；结果按 `sha256(config|lang|text)` 缓存。

**多账号**：每个账号一条 provider 配置；webhook 路由按 accountId 区分；会话/消息都带 account_id，前端按账号过滤。

## 6. API 摘要

见 `server/src/routes.ts`。核心：
`POST /api/auth/login`、`GET /api/accounts`、`POST /api/accounts/:id/connect`、
`GET /api/conversations`、`GET /api/conversations/:id/messages`、
`POST /api/conversations/:id/messages`、`POST /api/translate`、
`GET/POST /api/ai-configs`、`POST /api/ai-configs/:id/test`、`GET /api/ai-configs/:id/models`、
`POST /api/webhooks/openwa/:accountId`、`WS /ws`。

## 7. 安全

- 访问密钥登录，服务端签发 HMAC token；所有 /api 除登录与 webhook 外都要 token
- webhook 可选共享密钥（`secret` 字段）校验
- 建议 HTTPS 反代；不要把 8787 直接暴露公网
- AI Key / OpenWA Key 明文存库（自托管取舍），README 提示

## 8. 已知限制

- OpenWA webhook 的事件字段以网关实际版本为准；`providers/openwa.ts` 做了容错解析，接入后需用真实事件核对一次
- 媒体消息 v1 只存类型与占位，不做下载/预览
- 单进程 WS 广播；多实例部署需加 Redis（OpenWA 也支持）

## 9. 验证

- 本地 `npm run dev` + 内置演示账号：会话列表、翻译、发送全流程可测
- `POST /api/dev/simulate` 可模拟客户来消息，观察「入库→翻译→推送」链路
- `npm run build` 通过 TypeScript 类型检查
