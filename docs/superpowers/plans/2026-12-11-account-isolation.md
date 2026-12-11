# 强制单账号工作区 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 去掉「全部」账号视图，让会话、搜索、联系人、功能页、群发和同步都只作用于当前账号。

**Architecture:** 前端用一个持久化的活动账号驱动所有列表和请求；服务端把同步、重置、联系人刷新、去重等写操作改为强制 `accountId`，并在同步任务和消息事件里带上账号信息。通知点击可跨账号切号。

**Tech Stack:** TypeScript、Fastify、React、SQLite、Capacitor Android、Node `node:test` + Puppeteer 回归。

**Spec:** `docs/superpowers/specs/2026-12-11-account-isolation-design.md`

## Global Constraints

- 不使用 Docker、不新增服务器端依赖、不改 nginx/官网。
- 不派子代理；所有测试在主窗口前台运行。
- 只用隔离临时数据库和本地 fixture，不向真实客户发消息。
- APK 沿用原签名覆盖安装；版本 0.9.47 / Android code 96。
- 共享数据保持不变：AI 配置、话术模板、全局设置、访问密码。

## Review Focus

- 账号列表为空或正在加载时，不能请求 `/conversations` 全量列表，也不能闪出其他账号数据。
- 删除当前账号后必须回退到另一个有效账号，不能停在已删除 ID。
- 点击其他账号的通知必须切到该账号并打开会话，不能只换聊天面板。
- 另一账号正在同步时，设置页不能把它显示成当前账号的进度，也不能重复启动。
- 群发确认必须显示实际发送账号，不能静默使用第一个 OpenWA 账号。

---

### Task 1: 服务端同步按账号隔离

**Files:**
- Modify: `server/src/service.ts` (`GlobalSyncJob`, `startGlobalSync`, `resetAllSyncStatuses`)
- Modify: `server/src/routes.ts` (`/api/sync-all`, `/api/sync-all/reset`, `/api/contacts/sync`, `/api/dedupe`)
- Test: `scripts/sync-settings-regression.test.mjs`

**Interfaces:**
- Produces: `startGlobalSync(accountId: string): GlobalSyncJob`，job 含 `accountId: string`、`accountName: string`
- Produces: `resetAllSyncStatuses(accountId: string): number`
- Consumes: `listAccounts()`, `resetAllSyncStatuses` in routes.

- [ ] **Step 1: Write failing server tests**

在 `scripts/sync-settings-regression.test.mjs` 增加：
```js
test('global sync requires and scopes to one account', async () => {
  const a = fixture({ chats: [] });
  const b = fixture({ chats: [] });
  service.ensureConversation(a.account.id, '15550008001@c.us', 'Only A');
  service.ensureConversation(b.account.id, '15550008002@c.us', 'Only B');
  const missing = await app.inject({ method: 'POST', url: '/api/sync-all' });
  assert.equal(missing.statusCode, 400);
  const res = await app.inject({ method: 'POST', url: '/api/sync-all', payload: { accountId: a.account.id } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().accountId, a.account.id);
  assert.equal(res.json().accountName, a.account.name);
});
test('reset clears only the selected account sync state', async () => {
  const a = fixture(); const b = fixture();
  const ca = service.ensureConversation(a.account.id, '15550008003@c.us', 'A');
  const cb = service.ensureConversation(b.account.id, '15550008004@c.us', 'B');
  db.prepare("UPDATE conversations SET sync_status='complete', sync_total=3, sync_fetched=3 WHERE id IN (?,?)").run(ca.id, cb.id);
  const res = await app.inject({ method: 'POST', url: '/api/sync-all/reset', payload: { accountId: a.account.id } });
  assert.equal(res.statusCode, 200);
  assert.equal(db.prepare('SELECT sync_status FROM conversations WHERE id=?').get(ca.id).sync_status, null);
  assert.equal(db.prepare('SELECT sync_status FROM conversations WHERE id=?').get(cb.id).sync_status, 'complete');
});
```
另加 `/api/contacts/sync` 与 `/api/dedupe` 缺 `accountId` 返回 400 的断言。

- [ ] **Step 2: Run tests to verify they fail**

Run: `$env:OPENWA_READ_INTERVAL_MS='0'; node --test --test-timeout=20000 scripts/sync-settings-regression.test.mjs`
Expected: FAIL（仍会全局同步或缺少 400）。

- [ ] **Step 3: Implement scoped sync**

`startGlobalSync(accountId)`：读取 `accountRow(accountId)`，非 OpenWA 抛 `请指定要同步的 OpenWA 账号`；job 写入 `accountId/accountName`；只遍历该账号。`resetAllSyncStatuses(accountId)`：只更新该账号会话，删除对应 `sync_jobs` 并清掉内存 Map 中该账号的条目。

- [ ] **Step 4: Enforce accountId in write routes**

`POST /api/sync-all`、`/api/sync-all/reset` 缺 `accountId` 返回 400；`/api/contacts/sync` 与 `/api/dedupe` 同样；`/api/sync-all/status` 保持读取当前任务。

- [ ] **Step 5: Run server tests**

Run: `$env:OPENWA_READ_INTERVAL_MS='0'; node --test --test-timeout=20000 scripts/sync-settings-regression.test.mjs`
Expected: PASS。

- [ ] **Step 6: Commit**

```bash
git add server/src/service.ts server/src/routes.ts scripts/sync-settings-regression.test.mjs
git commit -m "fix: scope global sync and reset to one account"
```

### Task 2: 通知事件携带账号和联系人

**Files:**
- Modify: `server/src/service.ts` (`message.new` broadcasts at 4 call sites)
- Test: `scripts/message-pipeline-regression.test.mjs`

**Interfaces:**
- Produces: `message.new` event fields `accountId: string`、`contactName: string | null`

- [ ] **Step 1: Write failing test**

在消息管道回归里捕获 `broadcast` 或通过 WS 客户端断言 `message.new` 带 `accountId` 和 `contactName`。

- [ ] **Step 2: Run to fail**

Run: `$env:OPENWA_READ_INTERVAL_MS='0'; node --test --test-timeout=20000 scripts/message-pipeline-regression.test.mjs`

- [ ] **Step 3: Implement**

在发送 `message.new` 时复用 `conversationDto(conv.id)`，广播 `{ accountId: conv.account_id, contactName: dto?.contact?.name ?? null, message }`，并继续广播 `conversation.updated`。

- [ ] **Step 4: Run to pass and commit**

同命令通过后提交。

### Task 3: 前端强制活动账号

**Files:**
- Modify: `web/src/App.tsx`
- Modify: `web/src/components/ConversationList.tsx`
- Test: `scripts/ui-regression.test.mjs`

**Interfaces:**
- Produces: `resolveActiveAccount(accounts, current)`；active account 持久化键 `wa_active_account`
- Produces: `syncAll(accountId)` 请求体 `{ accountId }`

- [ ] **Step 1: Write failing UI tests**

- 页面没有「全部」chip。
- 刷新后仍选中上次账号（localStorage）。
- 同步按钮请求体含当前账号。
- 非当前账号的会话不出现在列表。
- 通知点击跨账号会切 chip 并打开会话（用 WS + LocalNotifications 不可用时可测 `openConversation` 的 API 行为，必要时只测可见切号）。

- [ ] **Step 2: Run to fail**

Run: `$env:PUPPETEER_MODULE='C:\Users\x9981\AppData\Local\Temp\shots\node_modules\puppeteer-core'; node --test --test-timeout=30000 scripts/ui-regression.test.mjs`

- [ ] **Step 3: Implement**

`refreshAll` 先取账号并解析活动账号，再按账号取会话；`refreshConversations` 无账号时清空；搜索带 `accountId`；`openConversation` 发现不同账号时先 `setActiveAccount` 并刷新该账号列表；WS 通知标题用 `evt.contactName` + 账号名。

- [ ] **Step 4: Remove 「全部」**

`ConversationList` 删除全部 chip；同步按钮文案和参数使用当前账号；新对话 sheet 删除独立账号选择，显示当前账号名并使用当前账号。

- [ ] **Step 5: Run UI tests and commit**

### Task 4: 设置页同步按当前账号

**Files:**
- Modify: `web/src/components/Settings.tsx`
- Modify: `web/src/App.tsx` (props)
- Test: `scripts/ui-regression.test.mjs`

- [ ] **Step 1: Write failing test**

设置 → 同步：账号下拉存在且默认当前账号；会话进度只显示该账号；开始同步/重置/去重请求带 `accountId`。

- [ ] **Step 2: Implement**

Settings 接收 `activeAccount`、`onAccountChange`；同步 tab 的加载用 `/conversations?accountId=`；三个写操作传当前账号；任务属于其他账号时显示「账号 X 正在同步」并禁开始。

- [ ] **Step 3: Run tests and commit**

### Task 5: 联系人按账号独立

**Files:**
- Modify: `web/src/components/Contacts.tsx`
- Test: `scripts/ui-regression.test.mjs`

- [ ] **Step 1: Write failing test**

切换账号后联系人只显示该账号；`/contacts` 与 `/contacts/sync` 都带 `accountId`；缓存不串号。

- [ ] **Step 2: Implement**

缓存改为 `Map<accountId, {list, at}>`；`load` 始终带当前账号；删除「回退第一个 OpenWA」；建群和检查号码只用当前账号；当前账号非 OpenWA 时显示选择提示。

- [ ] **Step 3: Run tests and commit**

### Task 6: 功能页与群发明确账号

**Files:**
- Modify: `web/src/components/Features.tsx`
- Modify: `web/src/components/ConversationList.tsx` (new chat account)
- Modify: `web/src/components/Contacts.tsx` (group account)
- Test: `scripts/ui-regression.test.mjs`

- [ ] **Step 1: Write failing test**

功能页当前账号非 OpenWA 时不偷偷选第一个；群发发送前确认框含账号名；bulk 目标只来自当前账号。

- [ ] **Step 2: Implement**

`Features` 不再 fallback 到 `openwa[0]`；账号下拉与全局联动；bulk 发送按钮旁显示「发送账号：名称」，确认文本包含账号名；新对话/建群删除独立账号选择。

- [ ] **Step 3: Run tests and commit**

### Task 7: 剩余串号与头像缓存

**Files:**
- Modify: `web/src/components/MessageList.tsx`
- Test: `scripts/ui-regression.test.mjs`

- [ ] **Step 1: Write failing test**

同一号码在两个账号下请求头像时使用不同缓存键。

- [ ] **Step 2: Implement**

`contactAvatarCache` 键改为 `${accountId}:${jid}`。

- [ ] **Step 3: Run tests and commit**

### Task 8: 发布 0.9.47

**Files:**
- Modify: `README.md`, `docs/TROUBLESHOOTING.md`, `scripts/chat-recovery-smoke.mjs`
- Modify: `web/src/version.ts`, `server/package.json`, `web/package.json`, `web/android/app/build.gradle`
- Build: `wa-crm-debug.apk`

- [ ] **Step 1: Update version and docs**

`node scripts/set-version.mjs 0.9.47`；`versionCode 96`；README 写清强制单账号；TROUBLESHOOTING 记录本次坑。

- [ ] **Step 2: Run full tests**

服务端四个测试文件 + 浏览器回归 + HTTP 冒烟，全绿。

- [ ] **Step 3: Build server/web/android**

`npm.cmd run build --prefix server`、`npm.cmd run build --prefix web`、`npx.cmd cap sync android`、Gradle `assembleDebug`，复制 APK。

- [ ] **Step 4: Verify APK**

`apksigner` 证书与原证书一致；包内网页哈希 12 个匹配；记录 SHA-256。

- [ ] **Step 5: Commit, push, deliver**

提交 main，核对远程 SHA；交付服务器更新命令和 APK 地址。
