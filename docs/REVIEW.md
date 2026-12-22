# 代码审查报告（对照 OpenWA 官方 API）

# 代码审查报告（对照 OpenWA 官方 API）

> **状态（已修复）**：本报告 2026-12 一版中标记为 P0 的 7 项与 P1 的 9 项已全部落地，
> 并且 `web/src` 已按 WhatsApp Web 重做。下文保留当时的原貌以便对照追溯，
> 具体改了什么见文末「修复记录」。

审查对象：`wa-crm/`（server + web）与 `WhatsApp话术助手自己开发/`（浏览器扩展）
对照基线：`rmyndharis/OpenWA` 的 `docs/06-api-specification.md`（API 规范全文）
审查方式：逐文件通读 + 端点逐一比对 + `tsc --noEmit`（server / web 均通过）

---

## 0. 总结论

整体工程质量在中上水平：鉴权、SSRF 防护、去重、LID/手机号合并、媒体多级回退都是认真做过的。
但**与 OpenWA 的对接层有 3 个会直接导致功能失效的硬错误**，另有若干健壮性问题；前端**不需要推翻重写**，
但 `Chat.tsx`(2211 行) / `Settings.tsx`(1243 行) / `service.ts`(3324 行) / `openwa.ts`(1455 行) 这几块必须做结构性拆分。

问题数：P0（功能直接坏）6 项、P1（会丢数据/会误报错）9 项、P2（健壮性/体验）12 项、P3（重构/整洁）9 项。

---

## 1. P0：与 OpenWA API 不一致，功能直接失效

### 1.1 发"动态/状态"在 Baileys 引擎上 100% 失败
`server/src/providers/openwa.ts:816`、`:822`

```ts
return postJson(account, `.../status/send-text`, { text });          // 缺 recipients
const body = { [wrapper]: { base64, mimetype } };                     // 缺 recipients
```

OpenWA 规范（`POST /status/send-text`）明确：`recipients`（`statusJidList`）在 **Baileys 上必填**，
缺失返回 `400 recipients is required to post a status on the Baileys engine`。
项目 compose 默认 `ENGINE_TYPE: baileys`，即"发动态"功能在当前默认部署下**完全不可用**。
`send-image` / `send-video` / `send-voice` 同理。

修复：`sendStatusText` / `sendStatusMedia` 增加 `recipients: string[]`（从通讯录或会话列表取），
`service.ts:1672/1681` 与 `routes.ts:1375/1383` 一并透传。

### 1.2 撤回（revoked）事件用错字段，撤回永远不生效
`server/src/providers/openwa.ts:1366-1390`

规范：`message.revoked` 载荷是 `{ id, revokedId?, chatId, ... }`，**要求按 `revokedId`（原消息 id）对账**，
"On whatsapp-web.js `id` is the revocation notification (a distinct message that won't match a stored id)"。

现有代码取的是 `message.id` → 拿到的是一条"撤回通知"的新 id，本地永远匹配不上，于是：
消息不消失、还会因为 `event.revoked && !dup` 直接 `return null`（`service.ts` ingest 分支），静默丢弃。

修复：`const targetId = data.revokedId ?? message.revokedId ?? waMessageId;`

### 1.3 `message.edited` 被当成新消息插入；`message.reaction` 被丢弃
`server/src/providers/openwa.ts:1362` 起的 `parseWebhook`

- `message.edited` 载荷是 `{ messageId, chatId, body, ... }`，代码算出的 `waMessageId` 是 `undefined`（没有 `data.id`），
  但 `text`/`chatId` 都有 → 进入 `ingest()` 后按"无 id 的去重"（conversation + text + created_at）判断，
  文本不同 → **插入一条重复的"新消息"**。客户在手机上编辑一次，CRM 就多一条假消息。
- `message.reaction` 载荷 `{ messageId, chatId, reaction, senderId }` 没有正文 → 返回 null，
  也就是**对方给你消息点的表情永远不显示**（只有本机自己点才有，见 `service.ts reactToMessage`）。

修复：在 `parseWebhook` 之前按 `event` 分派，`message.edited` → `UPDATE messages SET text=?, raw=?`；
`message.reaction` → `UPDATE messages SET reaction=?`。这两件事都不该走 `ingest`。

### 1.4 全局搜索用了不存在的查询参数
`server/src/providers/openwa.ts:1349`

```ts
`/sessions/${sid}/messages?search=${query}&limit=${limit}`
```

`GET /sessions/:id/messages` 的官方 query 参数是
`chatId / from / limit / offset / after / inlineMedia / messageId / since / until / direction / type / orderBy`,
**没有 `search`**。结果是：不知道被忽略还是报 400，总之拿不到搜索结果（多数实现会忽略未知参数 → 返回"最近 50 条"当搜索结果）。
正确端点是 `GET /api/search?q=...&sessionId=...`（返回 `{ hits: [...] }`，字段是 `body/snippet/chatId/...`，需再映射）。

### 1.5 会话名称冲突：中文账号名会全部撞成 `session`
`server/src/providers/openwa.ts:15-19`

```ts
const cleaned = name.replace(/[^a-zA-Z0-9-]/g, '-')...;
const padded = (cleaned || 'session').slice(0, 50);
```

OpenWA 要求 `name` 唯一且仅 `[a-zA-Z0-9-]`，重名返回 `409`。
中文名（"客服1"、"客服2"）清洗后全是空 → 全是 `session` → **第二个账号建会话必定 409，连接失败**，
而错误信息是 `OpenWA 建会话失败 409: ...`，用户完全看不懂。

修复：`sanitizeName` 追加短随机后缀（如 `-${randomBytes(3).toString('hex')}`），并在建会话 409 时
改为"复用同名会话/自动改名重试"。

### 1.6 发送消息与 webhook 回写撞唯一索引 → 发成功却报 500
`server/src/db.ts`（`CREATE UNIQUE INDEX idx_messages_wa ON messages(account_id, wa_message_id)`）
+ `server/src/service.ts:3316`（`sendMessage` 里的裸 `INSERT`）

时序：`POST /messages/send-text` 返回后 OpenWA 立刻推 `message.sent` webhook，webhook 先落库；
随后 `sendMessage` 的 `INSERT` 撞 `UNIQUE(account_id, wa_message_id)` → Fastify 返回 500。
用户体验：消息实际已发出、聊天里也有一条（webhook 插的），但界面弹"发送失败"，再点一次 → **真的重发**。

修复：改用 `INSERT OR IGNORE`（或 `ON CONFLICT DO UPDATE`），插入后按 `wa_message_id` 回查真实行再返回。

---

## 2. P1：健壮性 / 数据丢失

| # | 位置 | 问题 |
|---|---|---|
| 2.1 | `service.ts` `runMaintenance` | `media-cache` 里 **7 天前的文件被删除**，但注释明写"outgoing media must load instantly even if OpenWA cannot serve it later"。即我们精心缓存的出站媒体 7 天后被自己删掉 → 图片/文件永久打不开。至少出站媒体不该过期，或过期改成 90 天 / 按容量 LRU。 |
| 2.2 | `openwa.ts:47` `apiGet` | 只对 `429` 和网络错误重试。OpenWA 大量返回 **`409`（engine not ready，retryable）** 和 **`503`（retryable）**，尤其在同步时。应把 409/503 纳入退避重试（读 `Retry-After`）。 |
| 2.3 | `openwa.ts:104-113` | webhook 只订阅 6 个事件。缺 `message.reaction`、`message.edited`、`session.status`、`session.disconnected`、`call.received`、`chat.update`。加了才能用 1.3 / 来电提醒 / 掉线自动告警。 |
| 2.4 | `openwa.ts` `registerWebhook` + `routes.ts:1079` | 密钥放在 URL query（`?secret=`）里，会进 Nginx access log / 浏览器历史 / 反代日志。OpenWA 原生支持 `secret` 字段 + `X-OpenWA-Signature`（HMAC-SHA256 over raw body）。建议改为 `secret` 字段 + 验签，query 方案保留为降级兼容。 |
| 2.5 | `service.ts:113` | `connectAccount` 里注册 webhook 只读 `config.publicBaseUrl`（环境变量）。只填了 App 里"服务器地址"的用户**首次连接不会注册 webhook**（`ensureWebhooks` 才读 settings）。两处逻辑不一致。 |
| 2.6 | `service.ts` `runFullConversationSync` | 用 `offset` 分页。规范明确警告：并发写入时 offset 会漏行/重复行，应改用 `after`（keyset 游标，传上一页最后一条的 `id`）。 |
| 2.7 | `openwa.ts` `markRead` | 只传 `{ chatId }`。Baileys 只会给**最新一条**收据，之前的消息在手机端仍显示未读。应传 `messageIds`（≤100，分批）。 |
| 2.8 | 全局 | 没有任何地方发送 `Idempotency-Key`。OpenWA 的所有单收件人发送接口都支持它（24h 幂等）。客服系统在弱网/超时下重试必然重复发消息，这是最容易踩的坑。 |
| 2.9 | `service.ts` `ingest` | 入站消息一律写 `status='delivered'`。应为 `''` / `received`，否则前端 `Ticks` 组件会把收到的消息渲染成"已送达勾"。 |

---

## 3. P1/P2：缺失的能力（OpenWA 有、项目没接）

| 能力 | 端点 | 影响 |
|---|---|---|
| 退出登录 / 删除远端会话 | `POST /sessions/:id/logout`、`DELETE /sessions/:id` | 现在"删除账号"只删本地行，**OpenWA 上的 WhatsApp 会话永久挂着**，手机端"关联设备"列表里留一条僵尸设备，耗资源且有安全风险。 |
| 强制杀引擎 | `POST /sessions/:id/force-kill` | 引擎卡死时唯一救援手段（"二维码不出来"的常见解法之一）。 |
| 会话配置读写 | `PATCH /sessions/:id/config` | `autoRejectCalls`、`linkPreview`、`maxReconnectAttempts` 全都改不了。 |
| 会话列表统计 | `GET /sessions/stats/overview` | 多账号健康度面板。 |
| 群列表 | `GET /sessions/:id/groups` | 现在只能从 chats 里过滤，无法列出"我不常聊但我是成员的群"。 |
| 单聊头像 | `GET /sessions/:id/contacts/:contactId/profile-picture` | 现在只走批量接口，单个查不到就是没有。 |
| 发送时 `mentions`/`quotedMessageId` | 所有 `send-*` | 媒体消息带不了 @ 和引用（`openwa.ts sendMedia` 未透传）。 |
| 语音消息 `ptt: true` | `send-audio` | 现在语音一律按"音频文件"发，收不到麦克风气泡 + 波形。`send-audio` 支持 `ptt`，且 `ptt` 时 mimetype 默认 `audio/ogg; codecs=opus`。 |
| 已核对**正确**的端点 | `send-text` / `reply` / `react` / `send-location` / `send-contact` / `send-poll` / `send-sticker` / `send-album`(响应 `{albumId,messages[]}` 已正确解析) / `send-document` / `pin` / `unpin` / `star` / `vote-poll` / `click-button` / `forward` / `delete` / `edit` / `send-bulk`(含 `content:{text}` 包装) / `chats/read` / `chats/unread` / `chats/typing` / `chats/mute`(muteUntil 单位 ms) / `chats/pin`(字段 `pin` 而非 `pinned`) / `chats/archive` / `chats/delete` / `presence/subscribe` / `presence/:chatId` / `PUT presence` / `qr` / `pairing-code` / `webhooks` CRUD / `labels` 全套 / `status` 读删 / `channels` 全套 / `catalog` / `profile` 四项 / `calls/link` / `calls/:id/reject` / `media/convert/voice|video` / `contacts/:id/phone|lid` / `contacts/check/:number` / `contacts/profile-pictures` | 这些字段名和形态都对得上，说明作者是逐份对照过规范的。 |

---

## 4. 服务端其它问题

| 级别 | 位置 | 问题 |
|---|---|---|
| P1 | `routes.ts:990`、`web/src/App.tsx:54`、`web/src/components/Login.tsx:6`、`Settings.tsx:913` | **硬编码生产 IP `http://43.159.129.164:18787`** 出现在 4 处（含输入框 placeholder）。公开仓库里泄露自有服务器地址，且新用户默认连到别人服务器。应改为空字符串 + 占位提示。 |
| P2 | `db.ts seedIfEmpty` | 首次启动无条件种入"演示账号 + 4 个假会话 + 4 条话术"。生产部署会莫名其妙多出一个 `mock` 账号。建议由 `SEED_DEMO=1` 控制。 |
| P2 | `routes.ts:1079` | `POST /api/webhooks/:provider/:accountId` 完全忽略 `:provider`，任何 provider 的账号都能被写。 |
| P2 | `routes.ts` `GET /api/settings` | 把 `accessKey` 明文返回给任何已登录客户端。设计上有意（"手机端连接"要复制），但等于把"唯一凭证"降级为普通会话数据；建议加一个"仅首次/显式点显示"的接口。 |
| P2 | `service.ts listMessages` | 一个 **GET** 请求内部会 `UPDATE messages`（修补 sender）。读路径写库 → 高并发聊天时会锁竞争。建议改成异步后台修补。 |
| P2 | `service.ts` 全局 | `syncJobs` / `globalSyncJob` / `dedupeTimers` 全是进程内 Map。重启后前端看不到进度、无法恢复。 |
| P2 | `service.ts translateConversationMessages` | 每批 8 路并发翻译，容易触发上游 429；虽 `translation.ts` 有重试，但整体无限流器。建议加 token bucket。 |
| P2 | `openwa.ts` 全文 | 1455 行里 **每个方法都重复 3 行** 取 `sessionId` + 判空。抽一个 `sid(account)` 与 `call(account, method, path, body)` 包装，可砍掉 300+ 行，并顺便统一重试/Idempotency-Key 策略。 |
| P3 | `service.ts:2860` vs `routes.ts:1067` | webhook URL 拼接逻辑写了两遍（`ensureWebhooks` / `webhook-url`），容易再次不一致。 |
| P3 | `types.ts IncomingEvent` | 缺 `revokedId`、`event`、`reaction`、`edited` 字段，导致 1.2/1.3 只能靠 `revoked` 布尔硬塞。 |

---

## 5. 构建 / 部署

| 级别 | 问题 |
|---|---|
| **P0** | **缺 `.dockerignore`。** `Dockerfile` 里 `COPY web/ ./` 会把宿主机的 `web/node_modules`（87MB）和 `web/android`（27MB，含 build 产物）整个盖到容器里，覆盖前面 `npm install` 的结果。跨平台（Windows→Linux）时原生依赖直接坏掉；构建上下文也白白多 100MB+。 |
| P1 | 运行阶段 `CMD ["npm","start"]` → `tsx src/index.ts`，即**生产环境用 tsx 现场编译 TS**：内存 +80~150MB、冷启动 +1~2s，且 `tsx` 只是 devDependency。应当 `npm run build` → `CMD ["node","dist/index.js"]`。 |
| P1 | `docker-compose.yml` 里 OpenWA 的端口映射是 `127.0.0.1:${OPENWA_PORT-12785}:2785`，而 README 让人填 `http://<服务器>:2785/api`。实际：api 容器里的 `127.0.0.1` 是容器自己，宿主机 `2785` 也没监听。**按 README 配 docker-compose 一定连不上**。应改为服务名 `http://openwa:2785/api` 并暴露到同一网络。 |
| P2 | `Dockerfile` 以 root 运行；无 `HEALTHCHECK`（即使项目自己提供了 `/health`）。 |
| P2 | 仓库里还提交了 `wa-crm-debug.apk`（3.9MB）与整个 `web/android/`（含 `.gradle`）；`WhatsApp话术助手自己开发/` 下有 13 份 `whatsapp_assistant_backup_*.json`。建议移出仓库或改 LFS，否则 clone 体验和 PR 噪音都很差。 |
| P3 | `deploy/nginx-wasapp.conf` 只监听 80，没有 HSTS/安全头；`client_max_body_size 50m` 与后端 30MB bodyLimit 不一致（会 413 但报错在两层）。 |

---

## 6. 前端：需不需要重构？

### 结论：**不需要推翻重写，但需要一次"结构性重构" + 三处局部重设计。**

理由：交互骨架（移动优先 + 桌面双栏 + 会话/聊天双缓冲 + WS 增量 + 乐观发送）是对的，
`App.tsx` 里的请求竞态防护（`openRequestRef` / `listRequestRef` / 去抖）比很多商业项目做得细。
问题集中在**单文件过大**和**长列表渲染**，属于"改结构不改产品"的重构。

### 6.1 必须拆分（不是风格问题，是可维护性/可测性问题）

| 文件 | 行数 | 建议 |
|---|---|---|
| `components/Chat.tsx` | 2211 | 拆为 `useComposer`（输入、草稿、翻译、热键）/ `useMessageActions`（react/star/delete/edit/forward/pin/receipts）/ `useGroupAdmin`（群资料、成员、邀请、审批、设置）/ `useMedia`（上传、相册、贴纸、语音）/ `ChatHeader` + `ChatBody` + `Composer` + `Sheets/*`。目标 <400 行/文件。 |
| `components/Settings.tsx` | 1243 | 按 tab 拆 4 个文件（`AiSettings` / `AccountsSettings` / `SyncSettings` / `PrefsSettings`），已有单一 `tab` state，拆分成本极低。 |
| `server/src/service.ts` | 3324 | 按域拆 `inbox.ts`（ingest/list/dto）/ `send.ts` / `sync.ts` / `groups.ts` / `channels.ts` / `labels.ts` / `media.ts` / `translate-ops.ts`。 |
| `server/src/providers/openwa.ts` | 1455 | 见 4 节：抽 `call()` 包装 + 按域拆文件。 |
| `routes.ts` | 1859 | 按前缀拆 `routes/accounts.ts`、`routes/conversations.ts`、`routes/openwa-extras.ts`… |

### 6.2 局部重设计（有实际收益）

1. **消息列表虚拟滚动**（现在最多一次渲染 800 条 `MessageBubble` + 多张图片）。
   用 `content-visibility: auto` + `contain-intrinsic-size` 即可拿到 80% 收益（零依赖），
   或上 `@tanstack/react-virtual`。这是手机端卡顿的第一来源。
2. **双通道数据同步**：WS（实时）+ 打开会话的轮询 + 列表刷新去抖并存。0.9.92 曾按本文建议改成「WS 在线时停轮询」，
   结果手机上半开 socket 仍报 `OPEN`，轮询被压到 30 秒，消息反而慢十几秒（0.9.93 回退）。**`readyState` 不能当真**：
   现在按「最后一帧时间」判活（应用层 ping/pong），打开会话 4 秒游标增量 + 12 秒整页对账。
3. **设计令牌收敛**：`styles.css` 996 行单文件、`prefers-color-scheme` 分散在 9 处。
   建议提炼成 `tokens.css`（颜色/间距/字号/圆角/阴影）+ `components/*.css`，并补一个 `prefers-reduced-motion`。
4. **i18n**：界面字符串全硬编码中文（README 面向海外客户）。至少要抽 `t()` 字典，
   否则 `LANGS` 里那 48 种语言只服务了"翻译方向"，UI 本身仍是单语。
5. **可访问性**：大量按钮只有 `title`，没有 `aria-label`；表情/菜单是 `div` + `onClick`（不可键盘操作）；
   `Sheet` 缺 `role="dialog"` / `aria-modal` / 焦点陷阱 / Esc 关闭。
6. **错误边界**：没有 `ErrorBoundary`。任何一次渲染抛错（比如 `contact` 为 null 的历史脏数据）整个 App 白屏。

### 6.3 缺失的工程能力

- **零自动化测试**：只有 `scripts/smoke-test.mjs` 打一圈 API。`Chat.tsx` 这种复杂度没有任何回归保护，
  建议先给 `ingest` / `parseWebhook` / `canonicalizeConversation` / `mergeConversations` 补单测（这些是纯函数/半纯函数，最容易补），
  因为本次发现的 3 个 P0 全是 webhook 解析与映射逻辑，正好是单测能覆盖的部分。
- **无 CI**：建议加一条 `typecheck + build + smoke-test` 的 GitHub Action。

---

## 7. 浏览器扩展（`WhatsApp话术助手自己开发/`）

| 级别 | 问题 |
|---|---|
| P0 | `manifest.json` 的 `host_permissions` 是 `http://*/*` + `https://*/*` —— 申请了"读取并修改所有网站数据"的权限。上架会被拒，侧载也会让用户警觉。可收窄到 `https://web.whatsapp.com/*` + 用户实际调用的 AI 域名（或用 `optional_host_permissions` 运行时申请）。 |
| P1 | `content.js` **12226 行单文件**，且直接依赖 WhatsApp Web 的 DOM 结构（无版本探测/降级）。WA 前端一改版整个插件就哑。建议至少拆模块 + 把选择器集中到 `selectors.js` 并加"结构变化"自检提示。 |
| P2 | `styles.css` 只有 8 行，样式几乎全写在 JS 注入的字符串里；难以统一维护。 |
| P3 | 仓库里有 13 份 `whatsapp_assistant_backup_*.json`，属于用户数据，应加入 `.gitignore`。 |

---

## 8. 建议的修复顺序

**第 1 批（半天，堵住"功能直接坏"）**
1. `openwa.ts:1366` 改用 `revokedId`（1.2）
2. `parseWebhook` 按 `event` 分流：`message.edited` / `message.reaction` 走 UPDATE（1.3）
3. `sanitizeName` 加随机后缀（1.5）
4. `sendMessage` 改 `INSERT OR IGNORE`（1.6）
5. 状态发送补 `recipients`（1.1）
6. `searchGlobal` 改走 `GET /api/search`（1.4）

**第 2 批（1~2 天，止血）**
7. `apiGet` 增加 409/503 重试；发送接口加 `Idempotency-Key`
8. 补 `.dockerignore`；Dockerfile 改 `node dist/index.js`
9. 修 compose 里 OpenWA 的地址/端口
10. 去掉 4 处硬编码 IP；`seedIfEmpty` 加开关
11. `media-cache` 去掉"7 天全删"
12. 加 `POST /sessions/:id/logout` + 删账号时真的 logout

**第 3 批（1 周，结构）**
13. 拆 `service.ts` / `openwa.ts` / `Chat.tsx` / `Settings.tsx`
14. 消息列表虚拟化；WS 优先、轮询降级
15. 补 webhook 解析层单测 + CI

**第 4 批（产品）**
16. 收窄扩展权限、拆 `content.js`
17. i18n、可访问性、错误边界

---

## 9. 附：这次核对通过、无需改动的对接点

`headers` 用 `X-API-Key`（正确）；`GET /chats` 返回裸数组（`asArray` 兼容了 `{chats}`）；
`GET /messages` 的 `limit` 上限 100、`inlineMedia=false`（正确）；`chatId` 形态 `localpart@host`（正确）；
`message.ack` 优先读 `messageId`（正确）；`presence.update` 读 `participants[].state`（正确，且旧版 `data.state` 也兼容了）；
`chats/pin` 用 `pin` 而非 `pinned`（正确，代码里有注释）；`chats/mute` 的 `muteUntil` 用 epoch ms（正确）；
`status/send-voice` 的嵌套 `audio` 包装（正确）；`send-album` 的 `{ albumId, messages[] }` 响应（正确）；
`pairing-code` 的 `{ phoneNumber }` 纯数字 6–15 位（正确）；`contacts/profile-pictures` 第一批 50 个（正确）；
`send-bulk` 的 `{ chatId, type, content: { text } }`（正确，`routes.ts:1547` 里做了包装）。

---

## 修复记录（本次落地）

### 与 OpenWA 对接层

| 原问题 | 修复位置 | 做法 |
|---|---|---|
| 撤回按 `id` 对账，永远不生效 | `providers/openwa.ts` `parseWebhook` | 改用 `revokedId`（回退 `message.key.id`） |
| `message.edited` 被当新消息入库 | `routes.ts` webhook 分支 | 单独处理：按 `wa_message_id` 定位后 `UPDATE text`，不入库新行 |
| `message.reaction` 被丢弃 | 同上 | 按 `messageId` 写入/清空 `messages.reaction`，并广播 `message.updated` |
| `session.status/disconnected/authenticated` 未处理 | 同上 | 更新账号状态并广播 `account.updated` |
| 中文账号名撞成 `session` → 409 | `openwa.ts: sanitizeName` | 追加 6 位随机后缀；建会话遇 409 自动换名重试 3 次 |
| 发动态缺 `recipients`（Baileys 必 400） | `openwa.ts: sendStatusText/sendStatusMedia` | 从通讯录构造 `statusJidList` 并缓存 10 分钟 |
| 全局搜索用了不存在的 `?search=` | `openwa.ts: searchGlobal` | 改走 `GET /api/search`，并把 `hits` 映射成消息形状 |
| 语音发成普通音频 | `openwa.ts: sendMedia` | OGG/Opus 时带 `ptt: true`，并透传 `mentions`/`quotedMessageId` |
| 只读 `chatId` 标记已读（Baileys 只认最新一条） | `service.ts: markConversationRead` | 收集最近 100 条入站消息 id 一起回执 |
| 只对 429 重试 | `openwa.ts: apiGet` | 加 502/503/504 退避重试，409（engine not ready）最多再试 2 次 |
| 无幂等，弱网重试会重复发 | `openwa.ts` + `service.ts` + `routes.ts` + `Chat.tsx` | 前端把乐观消息 id 当 `clientId` 传后端，后端转成 `Idempotency-Key` |
| 历史同步用 offset 分页会漏行 | `openwa.ts: listMessagesPage` + `service.ts` | 改为 `after` keyset 游标，并加「同一页零新增即停止」的保护 |
| webhook 只订阅 6 个事件 | `openwa.ts: registerWebhook` | 增加 edited / reaction / session.status / session.disconnected / call.received |
| webhook 密钥只在 URL query | `routes.ts` + `index.ts` | 注册时下发 `secret`，并校验 `X-OpenWA-Signature`（需要 raw body，已加 content-type parser）；旧 query 方式保留 |
| 删账号不注销设备 | `service.ts: logoutAccount` + 新路由 | 新增 `POST /api/accounts/:id/logout`，删除账号前先 logout |

### 服务端其它

- `sendMessage` / `sendMediaMessage` 改 `INSERT OR IGNORE` 并按 `wa_message_id` 回查，消除「发成功却报 500」的竞态。
- 入站消息状态由 `delivered` 改 `received`（不再在客户消息下画送达勾）。
- `media-cache` 不再按 7 天全删：只删消息行已不存在的缓存文件（出站媒体永久保留）。
- 注册 webhook 的地址统一用 `publicWebhookBase()`（`PUBLIC_BASE_URL` 或设置里的服务器地址）。
- `seedIfEmpty` 受 `SEED_DEMO=0` 控制。
- 去掉 4 处硬编码的生产 IP。

### 构建 / 部署

- 新增 `.dockerignore`（不再把宿主 `node_modules`、`web/android` 拷进镜像）。
- `Dockerfile` 三阶段：web 构建 → server `tsc` → 运行时 `node dist/index.js`（不再用 tsx），非 root、带 `HEALTHCHECK`。
- `docker-compose.yml`：OpenWA 端口改回 `2785`，并注明容器内要用 `http://openwa:2785/api`。
- `server/package.json` 增加 `start:prod`。

### 界面

- `styles.css` 全量重写为 WhatsApp Web 设计体系（浅色/深色两套令牌、气泡尖角、蓝双勾、米色壁纸、胶囊输入框）。
- 桌面新增左侧图标栏（会话/话术/联系人/功能/设置 + 未读数）。
- 会话面板改为 WhatsApp 结构：标题行 → 账号 chip → 搜索 → 全部/未读/群组筛选 → 列表。
- 聊天头部合并成「名字 + 在线/正在输入/地区时间」，操作按钮收进 `.wa-actions`。
- 输入区改为「一个胶囊里放表情/附件/话术/输入/语言/翻译」+ 右侧绿色发送按钮；窄屏自动收起话术按钮。
- 新增 `scripts/verify-webhook.mjs` 与 `scripts/shots.mjs`（截图工具）。

---

## 第二轮修复记录（「全部修复」）

### 后端

| 问题 | 修复 |
|---|---|
| WS 无背压：慢客户端让 Node 无限缓冲 | `ws.ts` 4MB 阈值断连 + 服务端 30s `ping`/`pong` 心跳，超时踢掉 |
| WS 无鉴权前移：坏 token 先 `open` 再 `close` → 客户端重连风暴 | 鉴权移到 `preValidation`，直接 401 拒绝升级 |
| WebSocket token 走 URL，进日志 | 一次性 ticket（60s、用后即焚），旧 `?token=` 兼容 |
| 孤儿 contact 行让 `conversationDto` / `sendMessage` 500 | 加空值保护，返回 null / 明确错误 |
| AI 无并发上限（8 路 × 多会话 → 429 风暴） | 全局信号量默认 10（`AI_CONCURRENCY` 可调，对齐浏览器插件并发），覆盖翻译/流式/转写 |
| 媒体占位符 `[图片]` 被送去翻译 | `isTranslatable()` 过滤；批量翻译只取 `type='text'` |
| `searchMessages` 用 `LIKE '%x%'` 全表扫 | 新增 FTS5 `trigram` 索引（中文片段可搜）+ LIKE 兜底，存量数据自动 `rebuild` |
| `listMessages` 在 GET 里写库 | 修补写入改为 `setImmediate` 后台执行 |
| 同步进度只存内存，重启丢 | 新增 `sync_jobs` 表，启动恢复，中断的运行标记为 error |
| `?limit=-1` 导出整段会话 | 上下限双钳制 |
| 同一条消息短/长 id 两种形式会入库两次 | `ingest` 去重改为精确 + 后缀匹配 |
| 置顶消息没本地状态 | 新增 `messages.pinned` 列 + `GET /conversations/:id/pinned` |
| `/api/avatar` 是未鉴权公开代理 | 必须带 `token`；磁盘缓存 3000 文件封顶 |
| `/api/dev/simulate` 生产可用 | 需要存在 mock 账号，否则 403 |
| 群发批次连发 | 网关 `delayBetweenMessages: 3000` + 前端批次间 15s + 二次确认 |
| 无安全响应头 | `onSend` 统一加 CSP / nosniff / Referrer-Policy / Permissions-Policy |
| `openwa-media` 读 OpenWA 库失败会写坏对方库 | 只读打开；WAL 需要写权限时用 `PRAGMA query_only=1` 兜底 |
| 无备份出口 | `GET /api/export` 全量导出 |

### 新增接口

- `POST /api/ws-ticket` — WebSocket 一次性凭证
- `GET /api/conversations/:id/search?q=` — 会话内搜索
- `GET /api/conversations/:id/messages/page?before=&limit=` — 更早消息分页
- `GET /api/conversations/:id/pinned` — 置顶消息
- `GET /api/export` — 全量导出

### 前端

- 上滑到顶部自动加载更早消息（滚动位置保持）、「查看更早的消息」按钮、到底提示
- 「未读消息」分割线（按打开时未读数定位）
- 置顶消息条（可关闭、点击跳转）
- 会话内搜索面板 + 命中后滚动并高亮闪烁
- 跳到底部按钮（带未读角标）
- 群聊 `@` 提及补全
- 消息行 `content-visibility: auto` + `contain-intrinsic-size`，屏幕外气泡不再参与布局
- 消息缓存上限 800 → 3000（配合上滑加载）
- 头像 URL 自动带 token

---

## 第三轮性能与权限审计（0.9.63）

### 本轮改动

- **首屏与账号切换**：账号/会话列表不再等待 AI、话术和设置请求全部完成；各资料请求独立应用。刷新、账号切换和登出均校验请求序号与令牌，迟到的旧列表、消息和 401 不得覆盖当前工作区。首次登录后重新读取角色，避免同一 App 实例从管理员切换员工时沿用旧权限界面。
- **消息读取**：会话摘要和消息列表使用显式字段投影，避免不需要的 raw payload 被 SQLite/JS 物化。
- **媒体**：同一消息并发请求合并；前端媒体队列可取消离屏自动加载并给显式操作优先级；服务端按网关隔离限速、有限并发，服从 `Retry-After`/429/503 冷却。撤回消息不能读取缓存，归档备份仍可读已有缓存但不能拉取缺失附件，传输期间撤回或归档会丢弃迟到响应；恢复媒体仅允许 WhatsApp CDN HTTPS、拒绝重定向，校验 32 字节媒体密钥及含 IV 的 HMAC，并以常量时间比较。
- **AI**：翻译、流式翻译和语音转写继续共享配置的并发上限；排队中的交互请求优先，同模式的等价请求共享同一 provider 请求，流式与普通请求各自合并，保证流式卡住时普通回退能够独立恢复。强制重译与较新的源文本不被迟到旧结果覆盖；写入权限区分消息类型、原文和目标语言，编辑后的批量翻译不会被旧原文的交互或强制请求挡住。批量工作项执行前再次核对当前消息类型、原文和会话目标语言，过时快照不抢占新译文写入权限；批量译文落库按当前目标语言原子校验，语言切换后排队或在途的旧语言批量结果既不落库也不计入成功数。批量翻译改为工作池逐项补位，不再被一组里最慢的单条卡住。
- **身份与隔离**：新登录使用必须存在数据库会话行的 v3 token；保留既有 v2 token 兼容。鉴权存储错误 fail closed；WS 广播和心跳时重验会话，撤销后关闭连接。员工未绑定/解绑状态的 HTTP 与 WS 范围保持 fail closed。

### 本地验证与边界

- 服务端 `typecheck`/构建及 Web production build 通过（版本 0.9.63）；最终非 UI 回归 13 组 207/207（含翻译专项 31 项），浏览器回归 87/87，共 294 项；HTTP 聊天恢复冒烟返回 `ok: true`。浏览器完整回归后的两处改动仅涉及服务端批量翻译快照与目标语言校验，随后重跑全部非 UI 回归和 HTTP/浏览器冒烟。
- 状态 API 队列回归以 90 秒用例超时通过：60 个后台读取按 750ms 间隔排队，交互状态读取约 1.5 秒完成；整个该套件约 54 秒。这个 fixture 结果不等于真实 OpenWA 服务的线上延迟。
- Android 已按历史流程完成 `cap sync android`、`assembleDebug` 和根目录 APK 替换，版本 0.9.63 / code 112。Wrapper 8.7 下载曾超时，最终使用本机缓存 Gradle 8.14.3、原用户 `GRADLE_USER_HOME`，通过 `--refresh-dependencies` 在线构建成功；AGP 仍为 8.2.1，未修改 wrapper、依赖版本或工程仓库配置。此前“本机没有插件缓存”的判断不准确：插件文件存在，但离线元数据没有被所用 Gradle/仓库组合解析，在线刷新后可正常构建。
- APK v1/v2 签名通过，证书 SHA-256 为 `bdf2a02b936e67171bec60b339bb7f3bcc5eb5c6179b0dfcdd3130ead28e02d1`，与 GitHub 前版一致；包内 12 个网页文件和 `web/dist` 哈希全部匹配。根 APK SHA-256：`D63172D2D06D38FEC99CDBC850609439BE5BC811E6C6A032E12E31DD20696EA9`。签名检查保留前版相同的 META-INF 元数据告警。
- 未访问生产客户数据；线上网关性能、Android 真机通知点击/划掉后台/重启行为尚未验证。
