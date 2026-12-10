# WA 客服台（wa-crm）问题排查记录

> 目的：把开发过程中踩过的每一个坑记录下来，包含**现象 → 根因 → 修复 → 以后必须遵守的规则**，
> 避免同类问题反复出现。每次改版前应通读一遍本文档。
> 对应版本：v0.8.0 ～ v0.9.11。

---

## 目录

1. [消息类型与媒体](#一消息类型与媒体)
2. [翻译功能](#二翻译功能)
3. [联系人名片](#三联系人名片)
4. [聊天 UI 与滚动](#四聊天-ui-与滚动)
5. [数据层（SQLite / FTS / 同步）](#五数据层sqlite--fts--同步)
6. [发送链路与竞态](#六发送链路与竞态)
7. [安全与部署](#七安全与部署)
8. [OpenWA 平台限制](#八openwa-平台限制)
9. [移动端 / 手机 UI](#九移动端--手机-ui-v0912-补充)
10. [测试与验证方法](#十测试与验证方法)
11. [总原则](#十一总原则每条都对应上面至少一个真实事故)

---

## 一、消息类型与媒体

### 1.1 文件被识别成语音（XLSX/ZIP 变成 0:00 播放器）⚠️ 反复出过 4 次

| 版本 | 阶段 | 真正的根因 |
| --- | --- | --- |
| v0.9.8 | 收到的文件显示为语音 | OpenWA 把 XLSX/ZIP 上报成 `voice`/`ptt`，且 `mimetype` 也是假的 `audio/ogg`；只看 mimetype 挡不住 |
| v0.9.8 | 媒体接口返回错误类型 | 服务端直接透传 OpenWA 的 Content-Type；XLSX 以 `audio/ogg` 送给浏览器 |
| v0.9.9 | 第一次发是文件、第二次变语音 | 发送后的 webhook（`message.sent`）比本地落库先到，`INSERT OR IGNORE` 被忽略，最终用的是 webhook 那条"语音"记录 |
| v0.9.10 | 点过一次文件后，切换会话再回来变成语音 | 点击文件时 blob 按消息 ID 缓存在前端；重新渲染时代码走了"有缓存就渲染"的兜底分支，**不管类型直接渲染 `<audio>`** |

**最终规则（必须同时保持，缺一个都会复发）：**

1. **文件名优先于 MIME**：`OpenWA 会给 XLSX/ZIP 报 audio/ogg`。判断音频：
   - 有文件名 → 只看扩展名（`.ogg/.oga/.opus/.mp3/.m4a/.aac/.wav/.amr/.webm/.flac/.mpeg/.mpga` 是音频，其余带扩展名的一律是文档）；
   - 没有文件名 → 看正文（caption）里的文件名；
   - 都没有 → 才看 mimetype 是否 `audio/*`。
2. **读取媒体时按 magic bytes 嗅探**（`sniffContentType`）：`PK`→zip、`%PDF`→pdf、`OggS`→ogg、`ftyp`→mp4 等；字节优先于网关说的类型。
3. **四个层级全部做同一套判断**：接收 webhook（openwa.ts）、同步历史（ingest）、返回消息 DTO（messageDto）、前端渲染（MediaInline）。任何一层单独"信任上游"都会复发。
4. **启动自动修复旧数据**（db.ts migrate）：`audio/voice/ptt` 但文件名不是音频的行 → 改 `document`，占位文本 `[语音]` → `[文件]`。
5. **前端渲染类型永远由 `message.type` 决定**，绝不能写"只要有 blob/媒体数据就渲染 XX"的兜底分支。缓存里有没有数据只影响内容，不影响**渲染成什么**。
6. **发送后的行必须强制校正**：我们知道本地发的是什么（image/video/audio/document），落库后把 webhook 先到的错误行 `UPDATE` 回正确类型。
7. **重复投递修正**：重同步时，新事件类型是 `document`/`contact` 而旧行不是 → 自动纠正旧行。

**验证方法**：伪造一条 `type=voice + filename=*.xlsx + mimetype=audio/ogg` 的消息，重启服务后应为 document；前端打开、点击、切换会话、再回来，始终是文件卡。

### 1.2 媒体缓存与行 ID 不一致（发送的媒体加载不出）

- 乐观发送的临时 ID 和最终落库行 ID 可能不同（webhook 先到时）。
- **规则**：媒体缓存（`media-cache/<id>.bin/.json`）必须按**真实落库行 ID** 写入；临时 ID 的缓存要清理。
- 旧媒体恢复：OpenWA 没有副本时，回退读 Baileys 的 `baileys_stored_messages`（`recoverOpenwaMedia`）重新下载解密。

### 1.3 图片气泡高度塌陷 / 破图

- 图片曾经用绝对定位放在按钮下面 → 加载完成后高度塌陷。
- **规则**：媒体放在**正常文档流**里；全屏查看器打开过的 blob 不要 `URL.revokeObjectURL`（会破掉会话里还在显示的缩略图），由 MediaInline 的 LRU + `liveUrls` 统一管理。

### 1.4 鼠标滚轮无法滚动历史

- 根因：`content-visibility: auto` 让屏幕外行高度为 0 + flex 子项被压缩。
- **规则**：不使用 `content-visibility`；`.messages-content { flex: none; }`；`scroll-behavior: auto`（smooth 会干扰贴底判断）。
- 贴底逻辑监听**内容**的 ResizeObserver（图片/视频加载完成会撑高内容而不是容器），`stickToBottomRef` 为真或距底 < 140px 才贴底。

### 1.5 隐藏占位文本

- 列表/通知里不要显示 `[图片]/[视频]/[语音]` 这类原始占位（`messageText.ts` 的 `humanizeMessageText`），vCard 显示"联系人名片"。

---

## 二、翻译功能

### 2.1 翻译显示范围（v0.9.9 → v0.9.11 改了三次）

用户最终要求的行为（**不要再改回全局开关**）：

1. **逐条生效**：点某条消息的"译"，只翻译/显示这一条；其他消息（包括以前翻译过的）不跟着出现。
2. 点同一条"译"可以再收起（toggle）。
3. **切换会话/离开再回来 → 全部恢复隐藏**（译文仍存在服务器，只是默认不显示）。
4. 只有顶部"翻译本会话"按钮才把整个会话的译文都显示。
5. **语音的转写译文同样默认隐藏**：点"语音转文字"只显示转写原文；译文要单独点"译"才显示（没有转写时先自动转写）。

实现：Chat 的 `shownTranslations: Set<messageId>`；切换会话时 `new Set()` 清空；失败时回滚该条。

### 2.2 输入框草稿

- 每个会话的草稿文本按会话存 `localStorage`（`wa_draft:<convId>`），切走再回来恢复；译文预览是"本次查看"范围，不恢复。
- 发送成功后清除该会话草稿。

### 2.3 翻译调用注意

- 只翻译 `type='text'` 且非 `[占位]` 的消息；`[图片]` 这类占位发去翻译会得到无意义的"译文气泡"。
- 翻译整段会话时 newest-first、8 条并发，避免深历史排前面。
- 无 AI 配置时报错 409，前端要 toast 而不是静默。

---

## 三、联系人名片

### 3.1 名片显示不对齐 WhatsApp

- 必须解析 vCard（`FN`/`N`/`TEL`），其次解析 `名字 + 号码` 的正文；不要把 `BEGIN:VCARD...` 原文显示出来。
- 卡片结构：头像 + 姓名 + 规范化号码 + `发消息`（创建/打开会话）+ `保存联系人`（`PUT /api/contacts/:id`）。

### 3.2 名片头像

- 头像接口 `GET /api/contacts/avatar?accountId=&jid=`，按顺序取：
  1. 本地 contacts 表已知头像（避免网关往返）；
  2. OpenWA `profile-pictures` 批量接口，**分批**按 `@c.us`、`@s.whatsapp.net`、`@lid` 查（一次混多个 JID 形式可能整体 400）；
  3. 单联系人接口兜底（不在通讯簿的号码只有它能查到）。
- 前端头像走 `/api/avatar` 代理（外链 CDN 在 WebView/CSP 下不稳）；查不到显示首字母头像。
- **CSP 注意**：`img-src 'self' data: blob:`，外链头像必须走代理。

---

## 四、聊天 UI 与滚动

1. **贴底**：打开会话/发送后贴底；用户上滚后停止贴底（`stickToBottomRef`），提供"跳到最新"按钮。
2. **消息分组**：相邻同发送者同方向合并尾部；`未读消息`分隔线用 `unreadAnchorId`。
3. **全屏查看器**：Esc/点击遮罩可关闭；保存走 `mediaSave`（Android 原生插件 + Share 兜底 + `<a download>`）；**切换会话必须关闭**（否则上一个会话的媒体盖在新会话上）。
4. **查看器类型**：按消息类型决定渲染成图片/视频/语音/文件，**不能按 blob.type**（OpenWA 的 MIME 可能是错的）。
5. **设置开关**：`<button class="switch on">`，CSS 必须有 `.switch.on` 样式；所有开关尺寸统一；开关改变必须"UI 可见 + 功能真正生效"。
6. **手机端**：头部/输入区自适应；APK 支持覆盖更新、原生保存媒体、通知；访问密钥/服务器地址可在后台修改复制。
7. **前端资源固定**：`/assets/app.js`、`/assets/index.css` 固定文件名 + 长缓存，`index.html` no-store —— 否则发版后白屏（缓存了旧 HTML 引用不存在的 hash 文件名）。

---

## 五、数据层（SQLite / FTS / 同步）

1. **FTS（external-content 表）**：
   - 不能对 external-content 的 FTS 表用 `COUNT(*)` 判断是否为空 → `database disk image is malformed`；
   - 必须用索引侧 `messages_fts_docsize` 判断；
   - 空索引会导致查询报 malformed → 每次启动自愈（rebuild）。
2. **消息去重**：OpenWA/Baileys 对同一条消息给出 `true_<chat>_<hash>` 和裸 `<hash>` 两种形式；查找必须带后缀匹配（`findMessageRow`），否则同一消息出现两次。
3. **时间戳**：旧版本用"当时时间"导入历史，重同步时用消息自身时间修正（差 > 60s）。
4. **转发标记**：重同步补齐 `forwarded`（旧行没有持久化）。
5. **本地标签**：OpenWA 标签接口（501 不可用）→ 使用本地 `local_labels` / `conversation_local_labels` 表 + `/api/local-labels*`。
6. **node:sqlite**：项目用 Node 内置 `node:sqlite`（DatabaseSync），不是 better-sqlite3；写测试脚本时注意 WAL 模式下另开连接可写。
7. **INSERT OR IGNORE 的坑**：webhook 先到时它"什么都不做"，调用方必须显式 SELECT 回真实行，否则拿到不存在的 ID（曾导致发送文件 500）。

---

## 六、发送链路与竞态

1. **乐观发送**：客户端先显示，服务端落库后 broadcast 真实行。
2. **webhook 先到竞态**：发送媒体/消息时 OpenWA 的 `message.sent` 可能先于本地落库到达 → 必须以"本地知道发的是什么"为准校正 webhook 行的类型/文件名/MIME。
3. **媒体缓存按真实行 ID 写**；临时 ID 的缓存文件要清理。
4. **Idempotency**：客户端生成稳定 `clientId` 作为 OpenWA Idempotency-Key，重试不会发两条。
5. **发送后必须**：`UPDATE conversations.last_message_at`、broadcast `message.new` + `conversation.updated`。

---

## 七、安全与部署

1. **webhook 强制 secret**：缺失自动生成并持久化；fail-closed + 恒时比较；支持 `X-OpenWA-Signature` 与旧 query secret。
2. **token**：随机 sessionId + 30 天 + HMAC；修改访问密钥不踢当前会话。
3. **SSRF**：头像代理 `/api/avatar?url=` 必须校验目标（只允许 WhatsApp CDN 域名）。
4. **安全头**：全站 CSP / X-Content-Type-Options / Referrer-Policy / Permissions-Policy。
5. **端口约定（不要改坏）**：API 18787（生产）/ 8791（本地测试），OpenWA 12785；同机还有 `steel-trader`(3001/Nginx) 和 `AI8-Hub`(7865)，**不得占用或影响**。
6. **不用 Docker**；Node 24 在 `/opt/node24`；服务 `wasapp-api`、`wasapp-openwa`（systemd）。
7. **绝不运行** `npm audit fix --force`。
8. **部署命令**：
   ```bash
   cd ~/WASAPP && git pull && \
   /opt/node24/bin/node /opt/node24/bin/npm run build --prefix server && \
   /opt/node24/bin/node /opt/node24/bin/npm run build --prefix web && \
   sudo systemctl restart wasapp-api
   ```
   重启即自动修复旧数据（伪语音文件等）。
9. **APK**：`scripts/set-version.mjs <版本>` → server/web 构建 → `capacitor sync android` → Gradle `assembleDebug` → 复制 `wa-crm-debug.apk`；支持覆盖安装（versionCode 必须递增）。
10. **回执状态**：只显示中文当前状态（已发送/已送达/已读取/发送中），入站消息不要画对勾。

---

## 八、OpenWA 平台限制（已知，不要当 bug 修）

- OpenWA 旧媒体无副本时无法恢复（新副本靠 `CHAT_MEDIA_ARCHIVE_ENABLED=true`）。
- 标签接口 501 → 用本地标签实现。
- 商品目录需要 Business 账号。
- 群发/批量受风控，需限速。
- 文件/图片的 `mimetype` 与 `type` 可能是错的（见 1.1，这是所有媒体 bug 的源头）。
- 用户 VPN 开启时无法访问服务器：需在代理加 `IP-CIDR,43.159.129.164/32,DIRECT,no-resolve`。

---

## 九、移动端 / 手机 UI（v0.9.12 补充）

1. **会话列表长备注顶掉时间/国家时钟**：`.conv-name` 里名字文本要包一层 `.conv-name-text`
   单独截断（`flex: 0 1 auto; text-overflow: ellipsis`），标签、国家时钟、消息时间全部
   `flex: none`。不要在 `.conv-name` 上直接 `white-space: nowrap` 把整行剪掉。
2. **底部导航消失**：`.bottom-nav` 曾经放在 `aside.list-pane` 内部，而手机上打开会话/
   功能页会 `display:none` 隐藏 list-pane，导航跟着消失。**规则：底部导航必须挂在
   `.app` 根部（shell 之外）**；`chat-open`（打开会话）才隐藏导航，`feature-open`
   只隐藏 list-pane，不隐藏导航。
3. **联系人/功能页打开慢、每次都重新请求**：会请求 OpenWA 的页面（动态/频道/商品）
   必须用 stale-while-revalidate 缓存（60s TTL），先上屏旧数据再后台刷新；通讯录
   `cachedContacts` 同理。手动"刷新"按钮才强制拉取。
4. **联系人列表无法滚轮滚动**：列表内容必须包在 `overflow-y: auto` 的容器里
   （`.tpl-list.contacts-list`），不能直接铺在 flex 面板上。
5. **手机设置页 UI 超出**：`card-head` 要 `flex-wrap`（标题 + 多按钮换行）、`kv` 行要
   `flex-wrap`（输入框换行占满整行）、`btn-mini` 保持 `nowrap` 但容器换行。
6. 测试手机端用 puppeteer `isMobile:true, 390x844`；**脚本里同样不能出现中文字面量**
   （aria-label/title 含中文时用索引或 `\uXXXX` 选择）。
7. **悬浮转发按钮已移除**（v0.9.16）：转发入口统一在 ⋮ 菜单；不要再把 `.msg-forward-btn`
   加回来（它平时占位、手机上常显）。
8. **媒体滚出可视区自动暂停**（v0.9.16）：MediaInline 的 IntersectionObserver 是**双向**
   的（离开视口也要上报），`visible=false` 时暂停 audio/video。注意这同时意味着
   首屏视口外的媒体**不会预加载**（滚到才加载）——测试时先 `scrollIntoView`。
9. **Android 硬件返回键**（v0.9.16）：App 层监听 `CapApp 'backButton'`，处理链为
   Chat 的 `registerBack` 弹层栈（查看器→转发→菜单→表情…）→ 关设置页 → 回会话列表
   → `exitApp()`。新增原生页面/弹层时要同时补进 Chat 的 overlays 处理链。
10. **JSX 里输出 `{{变量}}` 字面量必须用字符串包裹**（v0.9.19）：`{{日期}}` 直接写在
    JSX children 里会被当成空对象表达式/对象简写而编译失败或语义错误，用
    `{'…{{日期}}…'}`。
11. **打开文件用 chooser**（v0.9.18/19）：`SaveMedia.open` 用 `Intent.createChooser`
    弹系统选择框，**不要**直接 `startActivity(ACTION_VIEW)`（会被系统记住默认应用）。
12. **群发子系统**（v0.9.19）：内容/变量/发送/记录/日志 五个子页；服务端按次渲染变量、
    随机间隔（5-500s 可配）、逐条 WS 广播（`bulk.log/bulk.countdown/bulk.progress`，
    客户端经 `window 'wa-ws'` CustomEvent 订阅）。修改群发逻辑时注意：任务循环是
    async 后台执行，`bulkJobs` 表保存停止标志；`records` 表只存明细快照。
    实时日志只在内存（客户端事件流），历史要看「记录」。

## 九点一、手机端打开会话 10-20 秒（v0.9.13 补充）

1. **症状**：APK 上打开一个会话要 10-20 秒才看到消息；网页端正常。
2. **根因**：客户端一次拉 `limit=800` 条消息（含译文），未压缩 JSON 上 MB；手机走公网
   IP/弱网时传输 + 解析都慢。会话本身的消息路由是纯 SQLite 查询，不是服务端慢。
3. **修复**：
   - 服务端启用 **@fastify/compress**（`br`/`gzip`，threshold 1KB）：实测 200 条消息
     110KB → gzip 4.2KB / br 3KB（**~30 倍**）。
   - 首屏窗口 **800 → 200 条**；更早历史本来就有 `/messages/page?before=...` 上滚分页。
4. **⚠️ @fastify/compress 的坑**：`onUnsupportedEncoding` 的**返回值会被当成响应体直接
   发送**。曾返回字符串 `'identity'`，导致不发送 Accept-Encoding 的客户端收到 8 字节
   的 `"identity"` 而不是数据。**不要设置该回调**；无 Accept-Encoding 的客户端自动走
   identity 分支发原文。
5. 验证：`performance.getEntriesByType('resource')` 看 `encodedBodySize`；
   `curl -H 'Accept-Encoding: gzip' --compressed` 看体积；不带 Accept-Encoding 必须返回
   完整 JSON。

---

## 九点二、部署与依赖（v0.9.21 补充）

- **部署命令保持极简**：`server/dist` 和 `web/dist` 都随仓库提交（.gitignore 里对这两个路径加了否定规则），服务器上 `git pull && sudo systemctl restart wasapp-api` 即可，**不需要 npm install / build**。
- 曾经因为服务器缺 `@fastify/compress` 导致 tsc 构建失败、systemd 一直跑着旧代码（用户看到"没有变化"）。已改为 Node 内置 `zlib` 的 `onSend` gzip 钩子（无第三方依赖），压缩效果相同（110KB JSON → gzip 4.2KB）。
- 若以后必须新增 npm 依赖：**不要**用会增加运行时依赖的方式（优先 Node 内置或前端 bundle 内解决）；确需新增时，必须同步更新部署说明并让用户执行 `npm install --prefix server && npm install --prefix web`。
- 构建产物提交后，本地发布流程不变：tsc/vite 构建 → 测试 → 提交（dist 会一起提交）→ APK。

---

## 十、测试与验证方法

1. **本地测试服务器**（Windows）：
   ```powershell
   $env:PORT='8791'; $env:DATA_DIR='C:\Users\x9981\AppData\Local\Temp\wa-media-ui';
   $env:ACCESS_KEY='dev-key'; $env:TOKEN_SECRET='ui-test-secret-123456';
   $env:WEBHOOK_SECRET='webhook-secret-1234567890'; $env:SEED_DEMO='1'; node dist\index.js
   ```
2. **直接改测试库**：用 Node 内置 `node:sqlite` 打开 `DATA_DIR/wa-crm.db` 插入/修正测试行，重启服务触发 migrate。
3. **UI 截图**：puppeteer-core + Edge headless（工具在 `C:\Users\x9981\AppData\Local\Temp\shots\node_modules`）。
   - ⚠️ **通过 PowerShell heredoc 传给 node 的脚本里不能出现中文**（会变成 `?????`），含中文的选择器会静默匹配失败。用 ASCII 类名/属性，或用 `\uXXXX` 转义。
   - 会话列表没有 data-id，按电话号码文本定位（如 `119 8765`）。
4. **必须验证的场景清单**（发版前过一遍）：
   - 收到的 XLSX/ZIP/文件 → 文件卡；点开 → 文件查看器；切换会话回来 → 仍是文件卡。
   - 真语音 → 播放器；媒体失败 → 重试按钮。
   - 翻译：逐条显示/收起；切换会话隐藏；整段翻译显示全部；语音译文默认隐藏。
   - 滚轮上/下滚、贴底、跳到最新。
   - 联系人名片：解析、头像、发消息、保存联系人。
   - 设置开关：UI 变化 + 功能生效。
   - APK versionCode 递增。

---

## 十一、总原则（每条都对应上面至少一个真实事故）

1. **不信任网关元数据**：OpenWA 的 `type`、`mimetype`、`content-type` 都可能错；文件名 > 正文文件名 > MIME > magic bytes > 网关类型。
2. **同一判断要在所有层级生效**（接收、同步、DTO、前端渲染、启动修复），只修一层必然复发。
3. **渲染决策以数据类型为准**，不要以"手里有没有数据"为准。
4. **竞态要显式处理**：webhook 与本地落库的顺序不保证；`INSERT OR IGNORE` 之后必须回查。
5. **UI 状态要有明确的生命周期**：切换会话时清理所有临时状态（查看器、菜单、表单、翻译可见性、富模式），但草稿要按会话保留。
6. **改版前先复现**：用测试环境 + puppeteer 走一遍用户描述的操作顺序（比如"点击→切换→回来"），很多 bug 只在特定顺序出现。
7. **每次发版**：tsc server/web → 构建 → cap sync → Gradle → 截图验证 → 提交推送 → 给部署命令。
