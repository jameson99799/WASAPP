# OpenWA API 接入情况（快照 0.9.89；2026-12 更新至 0.9.111）

> 2026-12 更新：OpenWA `main` 已到 **0.41.2**（NestJS 11 / Node 22）。客服台随后补上了 `GET /health`、`GET /sessions/stats/overview`、`GET/PATCH /sessions/:id/config`（诊断面板可读写会话配置）、`session.qr` 与 `status.received` webhook 事件。下文“仍未接入”表格中，`GET /sessions/:id/config`、`PATCH /sessions/:id/config`、`GET /sessions/stats/overview`、`GET /health` 已在 0.9.102+ 落地；其余未接入项仍按本文快照看待：OpenWA 升级后请重新用官方规范比对 `server/src/providers/openwa.ts`。部署加固见 [OPENWA-DEPLOYMENT.md](OPENWA-DEPLOYMENT.md)。

对照对象：OpenWA 官方 API 规范 `06-api-specification`（REST 209 个端点，另有 Socket.IO 实时 API、Webhook 事件、MCP 与插件入口）。
比对方法：`server/src` 中实际发出的网关路径 vs 规范端点（按 HTTP 方法计）。

## 总览

| 类别 | 数量 | 状态 |
|---|---|---|
| REST 端点 | 209 | 已接入 **125**，未接入 **84** |
| 实时 API（Socket.IO `/events`） | 1 套 | 未接入（已有 Webhook 入站，收益有限） |
| MCP 入口 `POST /mcp` | 1 | 未接入（供 AI Agent 调网关） |
| Webhook 事件 | 20+ | 已处理 message.received/sent/ack/failed/revoked/edited/reaction/receipt、session.*、chat.update、presence.update、group.join/leave/update/join_request、poll.vote、call.*、status.received |

## 0.9.89 已补上的高价值缺口

- `GET /sessions`、`DELETE /sessions/:id`：残留会话可见、可清理。
- `POST /sessions/:id/stop`：暂停但保留配对。
- `POST /sessions/:id/webhooks/:id/test`、`DELETE /sessions/:id/webhooks/:id`：Webhook 测试与清理。
- `GET /webhooks/delivery-failures`、`POST /webhooks/delivery-failures/redrive`：死信查看与重投。
- `GET /sessions/:id/media/convert`：转码可用性查询。

## 仍未接入（按模块）

### 会话与配置（`/sessions`）

| 端点 | 功能 | 建议 |
|---|---|---|
| `GET /sessions/:id/config`、`PATCH /sessions/:id/config` | 会话可调参数（autoRejectCalls、重连次数/延迟、linkPreview） | ➕ 可做设置项 |
| `GET /sessions/:id/proxy`、`PATCH /sessions/:id/proxy` | 每会话出口代理（脱敏读取；下次 start 生效） | ➖ 除非需要代理 |
| `GET /sessions/stats/overview` | 网关会话计数与内存占用 | ➕ 可显示在诊断 |
| `GET /sessions/:id/groups` | 列出全部群 | ➖ 已按群同步资料 |

### 消息与媒体

| 端点 | 功能 | 建议 |
|---|---|---|
| `GET /messages/:chatId/history` | 实时从 WhatsApp 拉历史（绕过网关 DB） | ➖ 仅 whatsapp-web.js，当前 Baileys 引擎返回 501 |
| ~~`GET /media/convert`~~ | 转码可用性 | ✅ 0.9.89 已接入 |

### 官方消息模板

| 端点 | 功能 | 建议 |
|---|---|---|
| `GET /templates/:id`、`POST /templates`、`PUT /templates/:id`、`DELETE /templates/:id` | 管理 WhatsApp 官方模板 | ➕ 想让 CRM 取代 OpenWA 后台时再加（本地「话术模板」与它不是一回事） |

### Webhook

| 端点 | 功能 | 建议 |
|---|---|---|
| `GET /webhooks`、`GET /webhooks/:id` | 全局 webhook 列表/详情 | ➕/➖ |

### 自动化规则（网关侧自动回复）

| 端点 | 功能 | 建议 |
|---|---|---|
| `GET/POST /automation-rules`、`GET/PUT/DELETE /automation-rules/:id` | 首条匹配规则自动回复文本，默认 60s 冷却，防 fromMe 与 5 分钟前旧消息 | ➕ CRM 没有自动回复；要做「关键词/离线自动回复」可直接用 |

### 网关认证与 API Key

`GET/POST /auth/api-keys`、`GET/PUT/DELETE /auth/api-keys/:id`、`POST /auth/api-keys/:id/revoke`、`POST /auth/validate`、`POST/GET/DELETE /auth/session`

➖ OpenWA 自身的管理员登录体系；CRM 有自己的账号与令牌，只用账号配置里的一个网关密钥。

### 系统与基础设施

`GET /health`、`/health/live`、`/health/ready`、`/metrics`、`/stats/overview`、`/stats/messages`、`/stats/sessions/:id`、`/settings`、`/audit`、`/infra/health`、`/infra/status`、`/infra/engines`、`/infra/engines/current`、`/infra/update-check`、`GET/PUT /infra/config`、`POST /infra/restart`、`GET /infra/export-data`、`POST /infra/import-data`、`GET /infra/storage/files/count`、`GET /infra/storage/export`、`POST /infra/storage/import`

➖ OpenWA 后台/运维职责。其中 `/health` 若想显示在诊断里可以接（➕）。

### 插件、MCP 与集成

`GET /plugins`、`/plugins/catalog`、`/plugins/:id`、`/:id/config-ui`、`/:id/health`、`POST /plugins/install`、`/install-url`、`/:id/enable`、`/:id/disable`、`PUT /plugins/:id/config`、`/:id/config/:sessionId`、`/:id/sessions`、`/:id/update`、`DELETE /plugins/:id`；`POST /mcp`；`/integration/plugins/:pluginId/instances`（CRUD、regenerate-secret、redrive）；`/ingress/:pluginId/:instanceId/:path`（GET/POST/PUT/PATCH/DELETE）

➖ OpenWA 插件生态与集成入口，CRM 不涉及。

## 其它接口形态

- **实时 API**：Socket.IO `/events`，订阅 `message.*`、`session.*`、`presence.update`、`poll.vote`、`chat.update`、`group.join/leave` 等；CRM 已有 Webhook 入站和自己的前端 WebSocket，再叠一层收益有限。
- **Webhook 投递语义**：at-least-once，带 `X-OpenWA-Signature` HMAC、`idempotencyKey`、`deliveryId`，失败指数退避；死信可在 0.9.89 的诊断面板查看/重投。
- **SDK**：OpenWA 仓库自带官方 SDK（如 `sdk/python`），底层就是上述 REST。

> 这份文档是快照：OpenWA 升级后请重新用 `docs` 里的规范比对 `server/src/providers/openwa.ts` 的实际调用。
