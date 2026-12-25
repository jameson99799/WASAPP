# WA 客服台（wa-crm）问题排查记录

> 目的：把开发过程中踩过的每一个坑记录下来，包含**现象 → 根因 → 修复 → 以后必须遵守的规则**，
> 避免同类问题反复出现。每次改版前应通读一遍本文档。
> 对应版本：v0.8.0 ～ v0.9.34。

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
10. [性能：手机打开会话 10-20 秒](#九点一手机端打开会话-10-20-秒v0913-补充)
11. [部署与依赖](#九点二部署与依赖v0921-补充)
12. [踩坑追加记录 v0.9.13 ～ v0.9.34](#十二踩坑追加记录-v0913--v0934)
13. [测试与验证方法](#十测试与验证方法)
14. [总原则](#十一总原则每条都对应上面至少一个真实事故)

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
7. **前端资源命名**：`/assets/[name]-[hash].js|css` 内容哈希文件名 + 一年 `immutable`，`index.html` 永久 `no-store` —— 改回固定文件名 + 长缓存会发版后白屏/继续用旧代码；`immutable` 不能给 `index.html` 与根目录固定名文件（worker/icon/manifest）。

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
8. **部署命令（v0.9.21 起）**：`server/dist` 与 `web/dist` 随仓库提交，部署只需要：
   ```bash
   cd ~/WASAPP && git pull && sudo systemctl restart wasapp-api
   ```
   不需要 npm install / build（详见"九点二"）。重启即自动修复旧数据（伪语音文件等）。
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

## 十二、踩坑追加记录 v0.9.13 ～ v0.9.34

按版本顺序，每条 = 现象 → 根因 → 修复/规则。

### v0.9.13 ～ v0.9.15（性能 / 手机 UI / 语言切换）

1. **fetch() 对 `blob:` URL 会失败**（部分 Chromium/Edge 构建直接抛 `Failed to fetch`）。
   保存/打开媒体一律**直接传 Blob 本体**（`saveMedia(source: string | Blob)`、
   `mediaView.blob`），不要对 `blob:` 地址再发 fetch。
2. **通知 ID 用 `Date.now()` 会互相覆盖**：一批消息同毫秒到达 → 10 条只弹 1 条。
   改为**按消息 ID 哈希的唯一 ID**（同一条重复通知覆盖自己）；通知正文清洗
   （去错误码/控制字符、限 280 字）。
3. **APK 后台收不到消息**：WebView 进程会被杀。加 **KeepAlive 前台服务**（自定义原生
   插件，`dataSync` 类型 + START_STICKY + 部分 WakeLock 6h 上限）；登录后启动、退出登录
   停止；通知点按带 `extra.conversationId` 直达对应会话。
4. **发送模板/话术双语**（对齐 WhatsApp 插件）：`body`=英文（发送用）、`body_zh`=中文
   （只显示）。**GET /api/templates 必须把 `body_zh` 映射成 `bodyZh`**，否则前端拿不到。
5. **导入旧数据补中文**：`/templates/import` 对已存在（标题|正文|分类 相同）的行
   `UPDATE body_zh`（updated 计数），用户重新导入即可补齐，不产生重复。
6. **商品/动态等网关接口不得吞错误**：多端点尝试 + 把每个端点的错误拼进异常信息；
   网关返回 `{success:false}` 也视为失败。
7. **动态发送者解析**：OpenWA 字段不一致 → 三层解析（直接字段 → 动态 ID
   `false_<号码>_<msgId>` → 深度扫描 JID 字符串），通讯录查不到再走网关
   （profile-pictures + 单联系人，进程内缓存每人一次）。lid 号码与手机号不一致是常态。
8. **动态媒体黑屏**：查看器里图片/视频必须 `onError` 兜底（显示文案/说明文字）；
   文字动态无内容也显示"（无内容）"。

### v0.9.19 ～ v0.9.25（群发子系统）

9. **群发收件人 ≠ 通讯录**：`bulk-targets` 列的是**会话**（63 个），不是通讯录
   （689 个）。现在三个来源：会话 + 通讯录联系人（含搜索/全选/去重）+ 自定义号码；
   无会话的联系人走"号码直发"（先查注册，未注册记失败）。
10. **变量插入被 blur 保存覆盖**（点一次没反应、闪一下）：输入/失焦/插入三处各自
    触发保存互相竞争。最终方案：**手动"保存"按钮**（每条内容一个）+ 光标位置插入 +
    `dirty` 集合保护刷新（未保存的正文不被服务器旧数据闪掉）。**不要再加回自动保存**。
11. **群发记录详情面板没渲染**：数据写了 `setBulkRecordDetail` 但没有对应的 Sheet —— 
    任何"set 了 state 的面板"都必须有对应的渲染 JSX（发版前过一遍）。
12. **明细时间差 ≠ 间隔**：`sent_at` 原来在发送**前**记录，相邻差值 = 间隔 + 网关耗时。
    现在：`sent_at` 在网关确认**后**记录，明细单独存 `wait` 列（实际随机的间隔秒数）
    并在 UI 显示"间隔 X 秒"。
13. **号码注册检查要缓存**：几百个号码每个都打网关 → `bulkCheckCache`（24h TTL，
    key = accountId:digits）。
14. **自定义号码**：每行一个号码、空行忽略、去重；未注册 → 单条失败记录；发送顺序
    = 会话 → 通讯录联系人 → 自定义号码；列表保存在本机 `wa_bulk_custom:<accountId>`。
15. **表情库手机保存不了**：选择面板的按钮可能被滚出屏幕/挡住 → 吸底操作条
    （sticky footer）+ **关面板时自动提交**未入库的选中表情。

### v0.9.26 ～ v0.9.32（模板 / 相册 / 通讯录自动同步）

16. **相册单张被强制两张**：`images.length < 2` 的校验太死。单张 → 按普通图片发送；
    2~30 张 → 相册；0 张 → 提示。
17. **`.tpl-item`（button）文字居中、宽窄不一**：button 的 UA 样式默认居中 + 自动宽度。
    修正：`display:block; width:100%; text-align:left`。**按钮内排版必须显式声明**。
18. **导入模板出现两遍中文**：导入时 `title = 中文翻译`，双语卡片又渲染一次 `body_zh`。
    规则：**中文对照行只在 `bodyZh !== title` 时显示**（管理页与聊天面板同规则）。
19. **settings 表 upsert 需要 updated_at**：新增列要同步写进 SCHEMA + migrate add，
    否则 ON CONFLICT 更新会失败。
20. **通讯录自动同步**：服务器维护循环（6h）里按账号检查"上次目录同步时间"
    （settings `dirSyncAt:<accountId>`），超过 24h → `refreshAccountDirectory`；
    失败不记账（下个周期再试）。**不要再要求用户手动刷新通讯录**。
21. **联系人/商品等列表页的空态提示要写清数据来源**（"通讯录为空，可先刷新"），否则
    用户以为是 bug。

### v0.9.34（话术标签分组 / 模糊搜索 / 清空重导）

22. **插件备份的 tab = 标签分组**：`tabs[].name` 就是"日常 / 价格 / 合同 / 产品名称"，导入时
    直接作为 `templates.category`，不需要单独建分组表。`groupType !== 'script'` 的 tab
    （AI 对话等）不导入。**分组顺序 = 备份里 tab 的先后顺序**：导入时 `sort = tabIndex * 10000 + 序号`，
    服务端 `ORDER BY sort` 后前端按 category 首次出现顺序渲染，和插件标签页顺序一致。
23. **模糊搜索不要做字符子序列**：一开始用 fzf 式"字符按顺序出现即命中"，结果搜
    `STAMP sign` 命中 14 条（`s-t-a-m-p` 在长英文里到处都是），用户会觉得搜索坏了。
    规则：**忽略大小写的连续子串 + 去掉空格/标点后的连续子串**；多关键词空格分隔且 AND，
    搜索范围覆盖 标题 / 英文正文 / 中文对照 / 分类名。中文、英文、手机号（带不带 + 和空格）都能搜。
24. **导入标题被截断导致"中文显示两遍"**：导入时 `title = 中文前 40 字`，长句会截断，
    而 `bodyZh` 是完整中文，两者 `!==`，于是卡片先显示截断中文（标题）又显示完整中文（对照）。
    规则：**若 `bodyZh` 以 `title` 开头（或相等），标题直接用完整 `bodyZh`，不再渲染灰色中文对照**；
    只有自定义短标题（如"报价"）+ 中文说明时才显示两行。实现见 `templateHeading()` / `showZhLine()`。
25. **话术"全部清除重新导入"**：新增 `DELETE /api/templates`（只清空 templates 表，返回 `{cleared}`）；
    管理页右上角垃圾桶按钮二次确认后调用。导入接口保持增量去重（title|body|category），
    重复项只补 `body_zh`，所以清空后重导 = 完全按备份重建。导出备份里的 tab 名与条数可在
    管理页标签栏直接核对（每个标签带条数）。
26. **搜索时标签栏不要"假装选中"**：搜索是跨分组行为，输入搜索词时把选中标签重置为"全部"
    （管理页与聊天内话术面板都如此），否则用户会以为搜索只在当前分组里进行。

### v0.9.35（客服功能回归 / 多账号与消息竞态 / 群发状态）

27. **`disconnected` 包含 `connected`**：不能用子串或 `/connect/` 判断在线。
    设置、扫码轮询和会话列表状态点都必须匹配完整状态，否则断连会被显示成在线，二维码也会提前关闭。
28. **异步回包按发起时的账号、会话处理**：功能和通讯录表单按账号独立挂载，聊天组件按会话独立挂载。
    发送、编辑和分页回包写入原会话缓存；媒体发送完成也刷新原会话。切换到 B 后，A 的回包不能替换 B。
    客户同名或号码尾号相同不能用于合并会话，归属核对账号、联系人 ID 和完整号码，避免把同名客户的推送显示到另一会话。
29. **同一会话的刷新也会丢新消息**：HTTP 请求发起后可能先收到 WS 消息或编辑。
    应用响应时保留这段时间内的新消息、编辑、待发送气泡和本地移除结果；并拒绝同一会话较早请求的迟到响应。
    轮询比较消息内容，不能只比条数和最后一个 ID，否则编辑、回执、表情可能一直不更新。
    轮询响应不能恢复请求期间已清空的消息；最近 200 条的刷新保留窗口之外已分页加载的旧历史，空列表仍正常清空记录。
30. **全局刷新不能覆盖新的账号筛选**：保存设置或话术会同时加载多个接口，期间用户可能切换账号。
    会话列表响应同时检查请求序号和筛选账号，其他页面的旧刷新不能把已选账号的列表改回去。
31. **群发自定义号码先读再写**：不要先用空 state 写入 localStorage，再在 effect 中读取旧值。
    用账号专属 key 初始化 state，避免首次进入就清空号码；账号切换时隔离号码、联系人、内容和选中项。
32. **群发 dirty 同时保护正文和启用状态**：刷新、保存失败都不能覆盖未保存内容。
    保存请求记录编辑版本，成功后仅清除同一版本的 dirty；保存期间继续输入的内容仍需保存。
    删除内容同时清理 dirty，开始发送前检查未保存内容，避免发送旧正文。
33. **SQLite 的 `0/1` 与 JSON 布尔值不同**：群发 DTO 显式转换 enabled；部分更新未提供正文或 enabled 时保留原值。
    否则禁用内容刷新后会重新勾选，仅删除附件也可能清空正文。
34. **群发结束不能只修改文字**：完成或停止后释放 active 状态并刷新历史记录，运行状态每 3 秒补查。
    请求停止后保留“等待当前发送完成”的状态；进程重启时把遗留 running 记录标记为 stopped，保留已有成功/失败数量。
35. **收件人跨来源去重**：会话优先，再取通讯录，最后自定义号码；规范化号码后排除会话已覆盖的单聊号码。
    服务端也要校验重复会话和号码，并把间隔限制在 5–500 秒；号码注册检查缓存 24 小时，过期缓存定期清理。
36. **列表加载失败不能伪装成空列表**：动态、频道、商品、服务商模板、远程搜索和 WhatsApp 标签等接口的网络异常返回中文 502。
    AI/ASR 异常保留服务自身错误码，不能误报 WhatsApp 网关，更不能透传其 401 导致客服台退出登录。
37. **设备解绑必须等 logout 成功**：网关 stop 只会暂停，不代表手机“关联的设备”已移除。
    logout 的 HTTP/业务失败必须报错并保留账号、聊天；删除本地账号单独允许 best effort，不能宣称已成功解绑。
38. **HTTP 页面可能没有 Clipboard 和定位 API**：复制使用兼容回退并检查结果，失败时明确提示。
    缺少定位或页面不安全时提示手动输入经纬度；定位设置超时，HTTPS 页面的权限策略允许同源定位。
39. **登录限流过期要重置次数**：锁定到期后首次失败应开启新的计数窗口。
    清理 Map 只移除真正过期的记录，不能用尚未锁定的 `until=0` 判断过期，否则大量来源会绕过限流。
40. **验证脚本不能借用演示接口给 OpenWA 账号写数据**：`/dev/simulate` 固定写入 mock 账号。
    Webhook 测试改为签名接收事件建立唯一消息，断言错误签名被拒绝，以及编辑、表情、撤回不会新增重复气泡。
41. **版本号与构建产物一起核对**：本版 0.9.35 / Android code 84，两个 package-lock 同步。
    `set-version.mjs` 会递增 versionCode，已修改版本后不要再次盲目运行。网页和服务端 dist 随源码提交，APK 由最终网页重新同步构建。
42. **APK 验证要记录真实结果**：本版 `apksigner verify --verbose --print-certs` 退出 0，v1/v2 签名验证通过，证书与旧 APK 一致。
    `--Werr` 会把依赖中的 META-INF 元数据告警转成失败，不能隐去该退出码；正式记录使用上面的普通验证命令，并单独说明告警。
    同时核对 APK 内网页文件与 web/dist 的 SHA-256，避免源码已更新、APK 却仍装着上一轮网页。

本轮 API / 页面复核范围：

| 能力 | 当前入口或限制 |
| --- | --- |
| 会话、媒体、翻译、回执、群管理 | 会话页及会话操作弹层；发送回包和历史分页按会话隔离 |
| 通讯录、检查号码、加联系人、入群、黑名单 | 通讯录页；操作使用当前选定的 WhatsApp 账号 |
| 动态、频道、商品、资料、通话链接 | 功能页；商品目录需要 Business 账号，权限和可用数据由网关提供；通话链接只生成 WhatsApp 链接，客服台不能加入/接听/发起通话（见条目 146） |
| 群发 | 功能 → 群发；内容手动保存，收件人、变量、随机间隔、记录和实时日志保留原有入口 |
| 本地标签 / WhatsApp 标签 | 功能页管理本地标签并查看会话；会话联系人详情可操作 WhatsApp 标签 |
| 远程搜索、WhatsApp 标签下的远程会话列表 | API 已有，页面搜索仍查询本地已同步消息；远程列表尚无独立页面 |
| 拒接来电、频道管理员降级/所有权转移、语音转换 | 保留 API，尚无独立 UI；通话链接和直接发送音频已有入口 |
| `DELETE /channels/:id/hard` | 保留 API，尚无独立 UI；自有频道的删除使用现有频道列表入口 |
| `media-debug` | 诊断接口，不作为客服操作入口 |

验证覆盖：27 项浏览器回归、18 项服务端回归、真实 HTTP 服务的 API 与签名 Webhook 冒烟、桌面及 390px 手机视口。
所有测试使用独立数据或本地 fixture，没有向真实客户发送消息。APK 核对版本与签名；通知直达、后台保活及系统文件打开仍需 Android 真机确认。

### v0.9.36（历史会话排序 / 头像 API 补拉）

43. **发现会话的时间不是消息时间**：新会话以 0 表示未知时间，不能以 `Date.now()` 初始化 `last_message_at` 再用 MAX 合并历史日期。
    会话列表、详情和通讯录统一优先读取实际最后消息时间，兼容旧版本已污染的同步时间；无本地消息时使用网关聊天日期。
    列表保留置顶优先，再按真实日期倒序。历史导入期间收到的实时消息仍按其真实时间排在前面。
44. **通讯录不保证有头像**：OpenWA 官方文档说明 `profilePicUrl` 是可选缓存字段，缺失不代表 WhatsApp 上没有头像。
    使用 `GET /sessions/:sessionId/contacts/:contactId/profile-picture` 补拉当前头像；联系人资料、单会话历史、账号历史与全部同步使用同一条补拉链路。
    群头像使用 `GET /sessions/:sessionId/groups/:groupId/picture`。旧的通讯录缓存仅填空，避免新头像查询失败时覆盖已有图片。
45. **批量头像返回可能不完整**：每批最多 50 个，网关在超时前只返回已完成的 ID。
    对省略项分成最多 5 个一组重试一次；一批失败时保留其他批已成功的结果。仍未取得头像的会话再使用单头像端点。
    `url: null` 可能表示对方无头像或隐私不可见；临时失败保留已有图片，不能承诺所有联系人都能显示头像。
46. **LID 不等于同一串数字的手机号**：头像查询和本地缓存区分 `@lid`、手机号以及所属账号。
    去重不能把尚未解析的 LID 数字改成 `@c.us`；只有已知的手机号映射才用于合并或补查。
47. **图片失败状态随地址变化**：前端按失败的具体 URL 显示占位，收到新的头像 URL 后重新加载，避免第一次失败后永久显示首字母。

官方 API 依据：[OpenWA API specification](https://github.com/rmyndharis/OpenWA/blob/main/docs/06-api-specification.md)。
更新后已有会话排序立即使用真实消息时间；在「设置 → 同步 → 全部同步」可补拉已完成历史同步会话的头像，无需重置或清空聊天。

本版验证：42 项服务端回归（含 24 项历史与头像用例）、28 项浏览器回归，独立 HTTP 服务的鉴权、日期、置顶、头像与桌面/390px 手机冒烟全部通过。
APK 为 0.9.36 / code 85；普通 `apksigner verify --verbose --print-certs` 退出 0，v1/v2 签名通过，证书与 code 84 相同。
META-INF 元数据仍有与上版相同的告警；APK 内 12 个网页文件与 `web/dist` 的 SHA-256 一致。Android 真机安装和原生后台行为未验证。
根 APK SHA-256：`BA9C71D419F67DC33F0F9DA967300EE69EF887C07DFDAE9AAED8E0DE53E26625`。

### v0.9.37（同步限流 / 会话删除 / 设置交互）

48. **网关额度由多个账号共同使用**：历史、联系人、头像和状态等 JSON 读取共用按网关 origin 隔离的串行队列，默认至少间隔 750ms。
    429 的 `Retry-After` 支持秒数和 HTTP 日期，完整等待后再读；重试耗尽返回 `GATEWAY_RATE_LIMITED`。不同网关不会互相等待。
    发送与媒体传输保持原来的路径；队列不能消除网关自身或其他客户端占用额度导致的 429，但会减少本系统的请求突发。
49. **全量同步不应重复读取第一页**：探测历史所取的第一页直接用于导入，后续才继续分页。
    未解析的 `@lid` 和群 JID 不能拆成同数字的手机号候选，避免查询其他身份的历史。
50. **频道列表 501 是能力限制**：OpenWA 官方文档明确列出仅 whatsapp-web.js 支持频道列表。
    页面按账号保留“不支持读取频道列表”的说明，可手动重新检查；不伪装为空列表、不循环自动重试，关注和创建仍使用各自接口。
51. **删除需要挡住已在途的同步**：会话长按 3000ms、桌面右键或 Delete 打开确认；移动、滚动、松手和离开页面取消计时。
    确认后仅删除客服台本地消息、标签关系、同步任务和会话，保留联系人及手机 WhatsApp 消息。
    删除标记以账号和完整 JID 持久化；发现和历史导入跳过，旧列表、消息和搜索响应不能重新显示已删会话。
    新实时消息或主动发起对话可以恢复会话；新消息恢复时不自动补回已删除的历史。
52. **长按松手不能关闭刚打开的弹层**：只有本次手势从遮罩开始，点击遮罩才关闭 Sheet，防止长按结束时的合成点击把确认框关掉。
    取消后键盘 Enter 仍可打开会话；删除失败保留会话并在确认框内显示错误，其他客户端通过删除广播关闭对应聊天并清缓存。
53. **语音模型列表属于所选接口**：通过模型按钮打开可搜索列表，刷新、选择后单独保存语音设置。
    切换接口清空旧选择，旧模型请求不得覆盖新接口；接口空列表或失败给出错误反馈，不修改翻译模型。
54. **账号备注仅改本地名称**：设置 → 账号的编辑按钮只 PATCH `name`，去除首尾空格，限制 1–100 个字符。
    会话绑定、凭据与历史保留；`account.updated` 广播将新备注同步到其他已打开页面的账号标签。

官方依据：[OpenWA API specification](https://github.com/rmyndharis/OpenWA/blob/main/docs/06-api-specification.md)。
本版验证：60 项服务端回归（18 项本轮新增）、42 项浏览器回归全部通过。
独立 HTTP 服务使用临时 SQLite 和本地模型/网关 fixture，验证鉴权、真实日期及置顶、频道 501、语音模型落库、390px 手机长按删除、备注保存和账号隔离；桌面/手机截图已检查，无页面脚本异常及横向溢出。
删除排除还通过独立新进程验证，确认服务重启后不会重新发现已删除历史。
APK 0.9.37 / code 86 离线构建成功；普通 `apksigner verify --verbose --print-certs` 退出 0，v1/v2 签名通过，证书 SHA-256 为 `bdf2a02b936e67171bec60b339bb7f3bcc5eb5c6179b0dfcdd3130ead28e02d1`，与 code 85 一致。
META-INF 元数据仍有上版相同的告警；根 APK 与 Android 构建产物相同，包内 12 个网页文件与 `web/dist` 的 SHA-256 一致。
`adb devices -l` 无连接设备，Android 真机覆盖安装、原生通知直达及后台行为未实机验证；没有向真实 WhatsApp 客户发送测试消息。
根 APK SHA-256：`AD0A7F77F73DE4799BC0809A61EC06FE0E5FB8FAECBF831FF2349E9DF6BCC260`。

### v0.9.38（动态读取回归）

55. **动态内容不能等待逐个补查发送者资料**：旧逻辑在动态列表返回后，仍会等待最多 30 位发送者的昵称、头像请求。
    加入共享读取队列后，本地复现的 30 位发送者触发 121 次 GET，按默认 750ms 间隔，仅排队就约 90 秒；慢请求或重试还会增加等待。
    现在只读取一次动态列表，姓名和头像使用当前账号的本地通讯录，不再为每位发送者额外读取网关。
    尚未同步资料的联系人暂用数字和占位头像，可通过现有通讯录/历史同步补齐。
56. **发送者身份不能从正文或同数字号码猜测**：保留 `@lid` 类型，仅使用本账号已记录的 LID 映射或完整会话 JID。
    手机号查询也排除同数字的未解析 LID 会话；兼容嵌套 `from.id`、`from._id`、序列化 JID、设备后缀和消息 ID 兜底。
57. **读取失败不等于没有动态**：错误说明和「重新读取」按钮持续显示；刷新失败保留已有内容。
    首次读取显示加载提示，仅成功读到空数组后显示空状态，旧账号的迟到响应不能覆盖当前账号。
58. **只检查页面宽度会漏掉内部裁切**：通用 `select.input` 的宽度优先级覆盖了账号选择框，导致多账号手机页的刷新按钮被挤出屏幕。
    使用具体的账号选择器约束宽度，长标题省略；通过 390px/320px 下控件坐标与实际命中测试确认可见、可点击。
    动态全屏查看器挂到 document body，避免被功能页的层叠上下文压在底部导航下面；保留原 Android 返回处理。

本版验证：67 项服务端回归、45 项浏览器回归全部通过；阻塞、请求放大、身份混用及手机布局的复现用例均先确认失败，再验证修复。
隔离 SQLite 和本地网关的真实 HTTP 验证使用默认 750ms 间隔，30 位发送者仅一次列表请求，最终测得 29ms 返回（本地 fixture 数据，不代表生产延迟）。
桌面/390px 手机的动态列表、查看器、账号切换、429 保留内容及手动重试均通过；截图已检查，无页面异常，账号与刷新按钮可实际命中。
APK 0.9.38 / code 87 离线构建成功；`apksigner verify` 退出 0、v1/v2 签名有效，证书 SHA-256 仍为 `bdf2a02b936e67171bec60b339bb7f3bcc5eb5c6179b0dfcdd3130ead28e02d1`。
META-INF 元数据保留与上版相同的告警；根 APK 与构建相同，包内 12 个网页文件与 `web/dist` SHA-256 一致。
未读取生产动态接口或日志，未向真实客户发送测试消息；`adb devices -l` 无设备，真机覆盖安装、原生通知直达及后台行为未实机验证。
根 APK SHA-256：`FF257854F389C0E12A89D22D1D42C4FA394829F28F1EDEFD3DB3CE7896DFF8F1`。

### v0.9.39（会话、重译、附件与群成员）

59. **刷新发起顺序不能代替成功应用顺序**：打开会话的首次 HTTP 读取可能先发后回，期间 WS 或同步事件又发起刷新。
    如果后一次读取失败，不能丢弃前一次成功结果。仅淘汰早于已成功应用响应的结果；消息读取有 20 秒超时和持续显示的重试入口。
    并发成功响应中的旧 HTTP 对象也不能伪装成 WS 编辑，挡住更新的快照；同时保留请求期间真实 WS 消息、编辑、删除和待发送气泡。
60. **重译要核对实际请求、原文和存储字段**：文字强制重译已支持 noCache，但语音旧逻辑会翻译 `[语音]` 并写入普通 translation 字段，界面显示的 transcript_translation 没变。
    语音翻译现在读取 transcript，写 transcript_translation；没有转写原文时明确提示先转写。转写只做 ASR，原文改变时清除旧译文，相同原文保留译文。
    文字与语音重译均忽略缓存、更新当前可见译文；模型返回同样结果时提示「已重新请求翻译，结果与上次相同」。
61. **翻译缓存要包含有效模型配置**：旧键只有配置 ID、目标语言和原文，编辑同一配置的模型/提示词仍会命中旧缓存。
    普通和流式翻译统一加入实际接口、模型、温度、展开后的提示词；不把密钥写入缓存键原文。
62. **文件别名、嵌套结构和空正文必须走同一解析器**：Webhook 与三种历史同步共同识别 file/document、fileName、metadata 中的 documentMessage 及消息包装。
    空正文媒体生成类型占位；重复投递补齐文件名、MIME 和旧类型。ZIP 等非音频扩展名优先于错误的 audio/ogg，保留普通正文的空格和换行。
    修复 Webhook 外层字符串 ID 被空字符串兜底截断的问题；已撤回的附件不能被历史重投恢复。DTO 与网页继续兼容已存的 file 类型。
63. **群资料先返回本地可用信息**：旧详情同步等待群接口、通讯录及逐成员 phone/LID/头像请求，叠加共享队列后首屏迟迟没有姓名头像。
    缓存按账号和会话保存，首次立即返回已知发送者和持久资料；群 roster 返回后先发布，再补可选目录及头像，WS 事件和短轮询自动更新页面。
    同一会话只运行一个后台刷新；批头像遗漏或 400 时补单头像，临时失败保留已有资料；删除会话/账号时清理群缓存并停止后续写回。
64. **网关全局 LID 表不是本账号身份凭据**：群消息保留类型化发送者 JID，只从当前账号联系人中已记录的 LID 映射解析号码。
    会话导入、去重和联系人刷新也移除全局映射依赖；未解析 LID 的同数字 number 不当作手机号。通讯录导入和会话创建均区分同数字手机号与 LID。
    网页发送者和头像只按完整号码、类型化 JID 或已确认映射匹配，禁止用姓名和号码尾号；不同账号的同一个 LID 可保留各自资料。

本版验证：98 项服务端回归、51 项浏览器回归全部通过。新增 8 项延迟请求测试覆盖群接口、通讯录、成员头像和群头像读取期间删除会话/账号，确认不恢复会话、不写回缓存或联系人、不继续安排网关读取。
独立 HTTP 服务使用隔离 SQLite 和本地网关/模型，以默认 750ms 网关读取间隔验证鉴权、文字绕过缓存、语音转写/翻译、签名附件补齐和 ZIP 下载。
本地 fixture 的群资料首次返回为 4ms；桌面和 390px 手机的译文、ZIP 查看器、切换会话后的文件类型与译文隐藏、群资料均通过，截图已检查，无页面脚本异常或横向溢出。
APK 0.9.39 / code 88 离线构建成功；`apksigner verify` 退出 0、v1/v2 签名有效，证书 SHA-256 仍为 `bdf2a02b936e67171bec60b339bb7f3bcc5eb5c6179b0dfcdd3130ead28e02d1`。
META-INF 元数据保留与上版相同的告警；根 APK 与构建产物相同，包内 12 个网页文件与 `web/dist` SHA-256 一致。
所有消息测试使用本地 fixture，未向真实客户发送测试消息；`adb devices -l` 无设备，真机覆盖安装、原生通知直达及后台行为未实机验证。
根 APK SHA-256：`AE2380E52E9704DF8C2D7063C6A516871BF08E29DC1550ACE9F150369ADA0DA6`。

### v0.9.40（API 对照审计）

65. **对照官方 API 规范逐端点审计**：把 provider 调用的约 85 个网关端点与 OpenWA `06-api-specification.md` 的路由、方法、查询参数、请求 DTO 和响应字段逐一对照。
    发送类 DTO（text/reply/react/媒体/位置/名片/投票/贴纸/相册）、会话操作（read/typing/archive/mute/pin/delete）、群操作、状态、频道、标签、搜索、webhook（含 11 个事件名与 `X-OpenWA-Signature: sha256=` 签名）全部一致。
    分页键集游标 `after`、`inlineMedia=false`、`contacts/profile-pictures` 每批 50 条、`chats/read` 的 `messageIds` 上限 100 也与规范一致。
66. **批量发送条目必须用 `content` 包裹**：规范的 `SendBulkMessageDto` 条目是 `{ chatId, type, content: { text } }`，旧的扁平 `{ chatId, text }` 会被严格白名单 400 拒绝。provider 现在自动包装旧格式并透传规范格式。
67. **频道所有权转让字段是 `newOwnerId`**：规范为 `TransferChannelOwnershipDto.newOwnerId`，旧代码发送 `{ userId }` 会 400，已改名。
68. **`contacts/check` 的规范字段是 `exists`/`whatsappId`**：号码检查现在读取 `whatsappId` 解析 JID（可包含 @lid 或换号后的号码），不再只依赖旧的 `jid`/`wid` 字段；规范不提供姓名字段，检查结果按空名处理。
69. **会话名上限 30 字符**：OpenWA 校验 `^[a-zA-Z0-9-]+$` 且长度 3–30，超长建会话会 400；自动命名现在截断到 30 字符以内。
70. **投票选项钳制**：`SendPollDto` 限制 2–12 项、每项 ≤100 字符，服务端截断而不是把请求打到网关后 400。

以上五处修复由「the gateway audit fixes send the documented field names」一项回归锁定：断言 send-bulk 条目包装、`newOwnerId`、投票钳制、`whatsappId` 读取和会话名长度。
71. **同步完成的横幅每次同步只显示一次**：点击同步后，完成时横幅显示 5 秒并自动收起；之后切换会话再回来、刷新页面都不再显示。
    完整行为约定：点「同步全部历史」→ 横幅显示进度（同步中 x/y）→ 完成显示「已同步 N 条」5 秒 → 永久收起。只有再次点击同步按钮发起新同步时，完成后才会再显示一次。同步**失败**的横幅不自动收起，保留等待人工处理。其他任何情况（打开会话、切回会话、刷新页面、轮询）都不显示、不改变。
    前两轮修复失败的原因：网关的同步任务行没有 id 字段，用 id 记忆「已关闭」永远不匹配；页面内记忆又会在重开会话时丢失。现在以 status+finishedAt 作为记录键，按会话写入 localStorage（键 `wa_sync_seen:<会话ID>`，受限存储退化为页面内记忆），轮询与重开都不会重新采纳；重新发起同步生成新 finishedAt，会正常显示一次。
    注意事项：升级到 0.9.40 后第一次打开会话，历史遗留的完成记录会显示一次（5 秒收起），之后永久不再出现；旧版 APK（0.9.39 及以前）没有此行为，需在设置里更新到 0.9.40 / code 89（或网页端 Ctrl+F5）；失败记录不受 localStorage 影响，始终保留。
    浏览器回归覆盖「完成显示 5 秒收起、切换会话回来不显示、刷新页面不显示」三个场景。
72. **键盘弹出后仍显示最新消息**：安卓输入法缩小可视视口时浏览器保留旧 scrollTop，最新消息落到屏幕外；现在监听 `visualViewport` 尺寸变化，在仍跟随底部时立即重新锚定，并在 viewport meta 声明 `interactive-widget=resizes-content` 让布局随键盘收缩；上翻阅读历史时不会被拽回底部。
73. **连续发送不再被上一条阻塞**：旧发送 guard 在整个网关往返（约 1–3 秒）期间静默吞掉下一次 Enter；每条消息有独立 Idempotency-Key，现在只拦截 700ms 内同一文本的重复提交，pending 气泡即时出现，连续消息立即排队发送。
浏览器回归含三项新增测试（连续发送不吞 Enter、同步横幅 5 秒收起、视口缩放重新锚定）；服务端未改动。
本版验证：99 项服务端回归、54 项浏览器回归全部通过；独立 HTTP 服务使用隔离 SQLite 和本地网关/模型，以默认 750ms 读取间隔验证鉴权、文字绕过缓存、语音转写/翻译、签名附件补齐、ZIP 下载与查看器、切换会话后的类型与译文隐藏、群资料首帧 4ms 及桌面/390px 手机交互，截图已检查，无页面脚本异常或横向溢出。
APK 0.9.40 / code 89 离线构建成功；`apksigner verify` 退出 0、v1/v2 签名有效，证书 SHA-256 仍为 `bdf2a02b936e67171bec60b339bb7f3bcc5eb5c6179b0dfcdd3130ead28e02d1`；META-INF 元数据保留与上版相同的告警，根 APK 与构建产物相同，包内 12 个网页文件与 `web/dist` SHA-256 一致。
根 APK SHA-256：`BACB9EB207A4033B32EED46303D29F1304E3C71F6A5F5BB4CB2362D38375AEE5`。

### v0.9.41（划掉后台也能收到新消息）

74. **App 被划掉后台后仍能弹新消息通知**：此前保活服务只负责维持进程，WebView 被杀后无人收消息、无人弹通知。现在保活服务自带一条到服务器的 WebSocket：进程被系统杀死后 START_STICKY 在新进程重建服务，立即用自己的连接重连（凭据在登录时写入 SharedPreferences），新消息直接发原生通知，点击直达对应会话；手机重启由 BootReceiver 自动拉起。
    行为约定：App 活着（前台或后台未划掉）时由 WebView 收消息并弹通知（原有路径不变）；划掉后台/手机重启后由原生服务接管；两边通过 MainActivity 生命周期交接（webAlive 标志），不会同时弹两份。重连带 2s→60s 退避；连接时间戳防止把历史消息重新弹一遍；同一会话的新消息覆盖同一条通知。
    注意事项：手机 ROM 需要允许「自启动」才能在划掉后快速重建服务（电池已设不受限还需自启动权限，微信同样依赖它）；通知权限需在 App 内授权（设置里已提供开关）；令牌过期后服务重连会失败，打开一次 App 即自动换新令牌。服务器 `/ws` 使用 `?token=` 直连（服务端无需改动）。
    验证限制：未连接 Android 真机，验证止于编译级——Java 编译通过、离线 Gradle 构建成功、okhttp 以 APK 依赖引入、99 项服务端与 54 项浏览器回归全部通过、APK v1/v2 签名与包内网页哈希校验通过。真机行为（划掉后台→另一账号发消息→1~3 秒内弹通知）需装 0.9.41 / code 90 后实测。
    APK 0.9.41 / code 90 离线构建成功，证书 SHA-256 与历版一致；根 APK SHA-256：`8BC7AA55C14EA03B9DFCA803DCAC125A5A6499F78DAF320F07D0D3C81910016F`。

75. **划掉后台的通知修复**（0.9.42）：0.9.41 在真机上暴露两个缺陷——
    ① 悬浮弹窗消失：保活服务在 App 启动时抢先以 DEFAULT 级别创建了「新消息」通知渠道，而 Android 渠道级别创建后程序无法更改，压掉了 WebView 之前建的 HIGH（悬浮）渠道。现在服务创建渠道前自检级别，不是 HIGH 就删除重建，已装 0.9.41 的设备启动服务时自动修复；通知同时补上 PRIORITY_HIGH/CATEGORY_MESSAGE 兼容旧系统。
    ② 划掉后台通知正文显示 "null"：消息事件里 translation 字段是 JSON null，org.json 的 `optString` 会把 JSON null 读成字面量 "null"。改为只接受 JSON 字符串（`instanceof String`），translation/text/senderName 统一处理，控制字符与多空白照常清理。
    ③ 冒烟脚本加固：与浏览器回归套件连续运行时，此前被强杀遗留的 46 个 headless Edge 孤儿进程（累计 7000+ CPU 秒）会把本地请求拖到 3 秒并放大渲染延迟，移动端模拟切换重载后布局位移使 `page.click` 命中发送者行而不是译文按钮（失败截图可见群成员面板被误开）。清理孤儿进程，并让移动端点击改为等发送者行渲染后对元素直接派发 click，消除测量与点击之间的竞态。

76. **「已同步 N 条」横幅彻底移除**（0.9.43）：多次修复后用户仍会看到历史完成记录，最终按用户要求直接去掉该横幅——不再有任何「已同步 N 条」的常驻显示。
    最终行为：点「同步全部历史」→ 显示实时进度（同步中 x/y）→ 完成时横幅消失并弹出「同步完成：N 条」toast；完成后切换会话、刷新页面、重开 App 都不会再显示任何同步横幅。失败记录仍会显示（需人工处理）。实现上客户端只采纳进行中的同步；轮询到的完成记录仅在「本页面正在跟进这次同步」时用于收尾（toast + 收起），打开会话时从持久化记录读到旧完成记录一律忽略。此前的 localStorage「已看过」机制整体删除——少一层状态，少一类故障。
    教训：同一问题修了四轮仍复发，根因是「显示历史记录」这个产品决定本身与用户预期冲突；把「完成后显示记录」改成「完成后只留 toast」从根上消除，比继续补丁更可靠。
    验证：99 项服务端 + 54 项浏览器回归通过（含重写后的横幅契约测试：进度显示、完成消失、切回/刷新不再出现）；冒烟通过（0.9.43，群资料首帧 3ms）；APK 0.9.43 / code 92，v1/v2 签名与原证书一致，包内 12 个网页哈希匹配；根 APK SHA-256：`D68BA6418C2878DC63AD1DF8FEA85BEB71030D2B9DB5EF5986232734E780CEE8`。

77. **悬浮横幅渠道硬重置**（0.9.44）：用户反馈 0.9.42/0.9.43 后通知文字正常但悬浮横幅（heads-up）仍不弹。Android 渠道级别一经创建无法程序更改，且部分机型对旧渠道的处理不可预期，因此把消息渠道整体换成全新 ID `wa-messages-v2`（IMPORTANCE_HIGH + 震动），WebView 与原生服务两侧同步；旧 `wa-messages` 渠道在服务启动时删除。
    仍不弹时的排查顺序（手机系统设置）：① 通知 → WA 客服台 → 类别「新消息」→ 确认「悬浮通知/横幅」开关已开（多数国产 ROM 对侧载应用默认关闭，微信靠系统白名单）；② 勿扰模式未开启；③ 锁屏时只显示通知栏卡片属正常。App 内在「设置 → 通知」重新授权后渠道会以新 ID 重建。
    验证：99 项服务端 + 54 项浏览器回归通过；冒烟通过（0.9.44）；APK 0.9.44 / code 93，v1/v2 签名与原证书一致，包内 12 个网页哈希匹配；根 APK SHA-256：`A6D6754B51FBC1A547378EC3F588148371F58A5CD58E756301FE0EF9A338710E`。悬浮横幅最终表现依赖 ROM 的悬浮通知开关，需真机确认。
    **2026-12-11 真机确认：文字与悬浮横幅均正常弹出。** 完整实现地图、运行时交接规则与「以后不能修改的红线」见本文档第十二章。

78. **新增账号的 OpenWA API Key 可一键读取**（0.9.45）：网关首次启动时在 `data/.api-key` 生成管理密钥并长期不变（除非在网关 `.env` 设置 `API_MASTER_KEY`）。CRM 与网关同机部署，服务端新增 `GET /api/openwa-api-key`（受 Bearer 守卫），按顺序查找 `OPENWA_API_KEY_PATH` → `OPENWA_DB_PATH` 同目录 → 仓库相邻的 `OpenWA/data/.api-key`；前端「新增账号 → OpenWA API Key」旁增加「读取网关密钥」按钮，读取后自动填入并 toast 提示。
    注意：端点只返回密钥文本，不写日志；网关在另一台机器时接口返回中文错误，需在网关机上手工 `cat`（实现里已带提示）。不要把这个端点和 CRM 自己的访问密钥混用。

79. **扫码只提示「状态：qr_ready」却不显示二维码**（0.9.46）：根因是服务端 `isOnline()` 用子串正则 `/connected|ready|authenticated|online|open/` 判断在线，而 `qr_ready` 包含 `ready`。`connect()` 在第一次状态读取时就误判「已在线」，直接返回状态，**根本没请求 `/sessions/:id/qr`**；前端又只在响应带 `qrCode` 时打开扫码面板，所以只剩一个 toast。
    修复：① 在线判断改为精确匹配（`trim().toLowerCase()` 后与白名单比较），`qr_ready` / `disconnected` 不再误判；② `connect()` 在等待扫码阶段同时轮询状态和二维码（最多约 9 秒），网关尚未生成二维码（`GET /qr` 返回 400）时继续等，不提前返回；③ 前端即使首次响应没有图片，只要账号未在线也打开扫码面板，先显示「正在生成二维码…」，由 2.5 秒轮询补上图片；轮询改为上一次请求结束后再排下一次，避免慢网关时请求堆叠。
    红线：**任何在线/离线判断都不得用 `ready` / `connect` 这类子串匹配**，必须使用状态白名单精确比较。此前第 27 条已因 `disconnected` 包含 `connected` 踩过同类坑，这次是 `qr_ready` 包含 `ready`，同一个错误换了个状态词再次出现。
    验证：102 项服务端 + 56 项浏览器回归通过（新增：`qr_ready` 必须请求 QR、已在线不请求 QR、无即时二维码仍开面板并自动补图）；冒烟通过（0.9.46）；APK 0.9.46 / code 95，v1/v2 签名与原证书一致，包内 12 个网页哈希匹配；根 APK SHA-256：`E461D7492B9AE1A45F90F9794821D8FB1364D2A847AF8F9F1315B7D30E38F58D`。

80. **强制单账号工作区，杜绝跨账号混用**（0.9.47）：用户明确要求同步、联系人、功能页、群发全部按账号独立，并选择「去掉『全部』」。改动要点：
    - 服务端 `startGlobalSync(accountId)` 只发现、同步、刷新目录、去重指定账号，任务带 `accountId/accountName`；`resetAllSyncStatuses(accountId)` 只重置该账号会话与 `sync_jobs`（含内存 Map）。`POST /api/sync-all`、`/sync-all/reset`、`/contacts/sync`、`/dedupe` 缺 `accountId` 返回 400。
    - `message.new` 广播补 `accountId` 与 `contactName`；通知标题多账号时显示「联系人 · 账号名」；点击其他账号的通知先切账号（`wa_active_account` 持久化）再打开会话。
    - 前端 `resolveActiveAccount()`：当前账号有效则保留，否则取上次保存的，再退到第一个 OpenWA 账号；会话列表/搜索/联系人/功能页/群发/新对话/建群全部绑定当前账号，不回退到第一个账号，空账号不请求任何列表。`Contacts` 缓存改按账号存，`Features` 删除 fallback，群发确认框与页面显示「发送账号」，`MessageList` 头像缓存键改 `accountId:jid`。
    - 红线：**任何列表/写操作都不得在没有明确 `accountId` 的情况下发出**；`activeAccount` 为空只允许清空列表，不允许请求全量；「全部」聚合视图不再回归。AI 配置、话术模板、全局设置、访问密码仍是共享数据（不属于账号）。
    验证：105 项服务端 + 68 项浏览器回归通过（新增：同步/重置/联系人同步/去重必须带账号且只作用该账号；无「全部」chip；刷新记住账号；同步按钮与设置同步带账号；另一账号同步中只提示；联系人缓存不串号；功能页/联系人无回退；搜索带账号；跨账号通知点击切号；头像缓存按账号；群发确认含账号名）；冒烟通过（0.9.47）；APK 0.9.47 / code 96，签名与原证书一致（证书 SHA-256 见 README）。

81. **「正在读取动态…」一直加载不出来**（0.9.48）：用户部署 0.9.47 后功能页动态永远转圈。两个根因叠加：
    - **读取队列只有一条**：`scheduledRead` 对每个网关 origin 维护 FIFO 队列 + 750ms 间隔。历史同步每次分页、目录刷新都排队，多账号回填时队尾会积累几百个读取——动态读取排在队尾实测 60 个排队读取要等 45 秒，真实同步要等几分钟，而且 `apiGet` 的 30s 超时只覆盖 fetch 本身，不覆盖排队等待，UI 看起来就是永远转圈。0.9.47 的多账号隔离让用户更常逐账号跑长时间同步，问题集中爆发。
    - **OpenWA 新版动态接口变了 shape**：升级后的网关把 `GET /status` 改为 store-backed（只返回近 24h、以 `{ statuses: [{ id, contact: { name, pushName }, type, caption, mediaUrl, timestamp(ISO 字符串) }] }` 返回）。旧解析基本兼容，但网关直接给的联系人名此前被丢弃，只查本地通讯录。
    修复：① `scheduledRead` 增加 `fast` 车道（`status` 列表/详情、`channels`、`catalog`、`labels`、`templates`、`search`、QR 轮询、连接状态轮询、webhook 列表、黑名单、检查号码、加入群预览等用户正在等待的读取），后台同步仍走 `sync` 车道；两条车道共享 `nextAt` 与 `blockedUntil`，所以全局 750ms 间隔、同一时刻最多一个在途读取、429 冷却阻塞两类队列的红线全部不变。实测 60 个排队读取后面，动态读取从 45s 降到 ~0.75s。② `getStatuses` 在本地通讯录没有记录时改用网关给的 `contact.name/pushName`（那是 WhatsApp 侧真实名字，不涉及本地同号码误配，LID 保护测试仍通过）。
    红线：**用户正在等待的读取（功能页/搜索/扫码/设置页）必须走 fast 车道**，新增交互式端点时不要默认排进 `sync` 队尾；**两条车道不许各自维护独立限速**，`nextAt`/`blockedUntil` 必须共享，否则会绕过 429 冷却。
    验证：105 项服务端 + 7 项状态兼容回归（新增：新版 store-backed shape 解析、旧数组 shape 兼容、ISO 时间戳、网关联系人名兜底、媒体流、网关 503 明确报错不挂死、快车道绕过 60 个排队读取、429 冷却仍阻塞快车道）+ 68 项浏览器回归；APK 0.9.48 / code 97。

82. **前端请求永远转圈（没有超时）**（0.9.49）：`web/src/api.ts` 的 `request()` 直接 `await fetch(...)`，没有超时。服务端慢（网关挂起、旧版读取队列排长队、nginx 保住连接）时，页面永远显示「正在读取…」且没有重试入口——0.9.48 修掉服务端排队后，这层兜底仍要存在，否则任何未来的挂起都会复现成"永远加载"。现在所有 API 请求带 `AbortSignal.timeout(90s)`，超时抛「请求超时，请点「重新读取」重试」（`CLIENT_TIMEOUT`），网络错误抛「网络连接失败，请检查服务器地址后重试」（`NETWORK_ERROR`）；调用方传了自定义 `signal`（如消息加载的 20s）优先使用。
    红线：**前端 fetch 必须带超时**；新加请求时不要绕过 `request()` 裸写 `fetch`。服务器返回慢于 90 秒属于故障，应当报错而不是让用户干等。
    验证：68 项浏览器回归通过；APK 0.9.49 / code 98。部署诊断：手机端一直转圈时先 `curl -s https://<域名>/api/version` 确认服务端已升到当前版本，再 `sudo journalctl -u wasapp-api -n 200 --no-pager | grep -i status` 看 `/api/status` 请求是否"incoming request 后没有 completed"。

83. **员工子账号（多级权限）与一个差点发布的挂死回归**（0.9.50）：管理员账号 + 员工账号两级权限。管理员（访问密钥）在 设置 → 员工 创建员工（名称、登录密钥、绑定 WhatsApp 账号）；员工用登录密钥在同一个 `/api/auth/login` 进入，token 记录在 `auth_sessions`（role/account_id），删除员工时把该绑定账号的会话行标记 revoked，员工设备立即 401；旧版无行 token 保持 admin 兼容。服务端隔离是强制的：员工请求里 query/body 的 `accountId` 缺省视为绑定账号、传别人的返回 403，会话/消息/媒体/翻译/群发等按 conversation/message 归属校验（别人的返回 404 防探测），AI 接口、账号管理、网关密钥、导出、webhook URL 全部 403，`/api/ai-configs` 对员工返回空数组（App 启动拉取不报错），`/api/settings` 对员工脱敏（去 accessKey/serverAddress/asr）且 PUT 只允许偏好字段白名单；员工仍能连接/扫码/解绑/同步自己的账号、发消息、用群发、检查号码、邀请码加群。WS 广播按客户端 staffAccountId 过滤，事件带 accountId / conversation.accountId / job.accountId，只带 conversationId 的事件用 `setConversationAccountResolver` 查表兜底——**员工收不到其他账号的任何实时事件，包括原生离线通知**。
    ⚠️ 踩坑：第一版 `scopedAccountId()` 用 `null` 同时表示「员工被拒绝（已回复 403）」和「管理员且未传 accountId」，管理员的空值让 handler 直接 `return reply`——**reply 永不结束，请求挂死**，把 `/api/sync-all` 的整条链路都挂住了（此前绕过 HTTP 的服务级测试全绿，因此没被当场抓住）。教训：**「已回复请终止」必须用独立哨兵**（现 `STAFF_DENIED`），绝不能和业务空值共用；带 HTTP 层的回归（staff-access-regression + sync-settings 的 inject 测试）是发现这类问题的唯一途径。
    红线：新增端点必须走 `scopedAccountId`/`scopedConversation`/`messageAccountId` 三件套；staff 语义改动后必须重跑 `scripts/staff-access-regression.test.mjs` + 全量回归。
    验证：118 项服务端回归（新增员工 6 项：登录角色、员工 CRUD 与密钥唯一性、数据隔离、管理员面 403、WS 过滤、删除员工即时失效）+ 70 项浏览器回归（员工登录只见绑定账号、无 AI/员工入口；管理员可创建员工）全部通过；APK 0.9.50 / code 99。

84. **动态读取的频率治理（三层缓存）**（0.9.52）：OpenWA 网关对读取流量有 `RATE_LIMIT_*` 限流，而动态页此前是"前端 60s 缓存 + 每次过期直连网关"，多设备/多员工/频繁切页很快堆高读取量。现在三层：
    - **前端 5 分钟缓存 + 静默刷新**（`STATUS_TTL_MS`）：5 分钟内打开动态页零请求；过期后先渲染旧内容、后台刷新，失败不打扰（保留旧内容），只有首次加载失败才出错误卡。
    - **服务端 90 秒共享缓存**（`service.ts` 的 `statusListCache`，`STATUS_CACHE_MS` 可调，设 0 关闭）：同一账号的管理员/员工/多设备/多标签共享一次网关读取；发布（`/api/status/text`、`/status/media`）与删除动态立即失效该账号缓存。
    - **快车道不变**：缓存未命中时的读取仍走 fast lane，不排在同步队列后面。
    红线：**缓存 key 是 accountId**，不要按"当前用户"缓存（员工与管理员看同一账号必须共享同一份）；发布/删除动态后必须 `invalidateStatusCache`；`sync-settings-regression` 与 `status-api-compat-regression` 顶部设 `STATUS_CACHE_MS=0`，因为它们在同一账号上反复改 `state.statuses` 断言实时结果。
    验证：119 项服务端回归（新增：90s 内两次读取只打一次网关、发布后缓存失效）+ 70 项浏览器回归通过；APK 0.9.52 / code 101。

85. **网关默认配置 + 员工自助绑定**（0.9.53）：添加 WhatsApp 只填备注名称。管理员在 设置 → 账号 → 「网关默认配置」（`gateway_base_url`/`gateway_api_key` 两个 settings 键，PUT /api/settings 仅管理员可写，员工 settings 载荷脱敏不返回）填一次 Base URL + API Key（「读取网关密钥」按钮从同机 `data/.api-key` 自动填入）；`POST /api/accounts` 对 openwa 类型：config 未显式提供 baseUrl/apiKey 时继承默认，两者都没配置返回 400 提示先去配置。员工流程：创建员工时可不选绑定（`staff_users.account_id` 存空串表示未绑定）；未绑定员工登录（authContext 实时从 `staff_users` 取绑定，token 无需重发）后数据面为空（会话/联系人/动态返回空或 403 提示绑定），在「我的账号」创建 openwa 账号即自动 `UPDATE staff_users SET account_id` 绑定到自己，同 token 立即生效；一个员工只能绑定一个账号。管理员 PATCH 更换/清空员工绑定时 `revokeStaffSessions` 撤销旧设备。
    红线：**未绑定员工 ≠ 未认证**——`authOf` 对无 token 的直连调用（生产被全局守卫拦）回落为 admin，是测试直连注册路由的前提；绝不能回落成 staff（会把所有 admin-only 测试变 403，audit-regression 因此全红过一次）。`staff_users.account_id` 用空串表示未绑定（列有 NOT NULL 旧库约束，SQLite 不能改列），所有读取侧 `row.account_id || null` 归一。
    验证：121 项服务端回归（新增：默认配置缺失 400、管理员简化创建自动填充、员工设置脱敏、未绑定员工登录→自绑→同 token 立即生效、二次绑定 403、更换绑定撤销会话）+ 72 项浏览器回归（网关默认配置卡读取密钥、简化表单仅一个输入、未绑定员工自助绑定并写入 localStorage）全部通过；APK 0.9.53 / code 102。

86. **账号备份（归档）与员工归属语义**（0.9.54）：
    - **删除 = 归档**：`accounts` 加 `archived/archived_at` 列；`DELETE /api/accounts/:id` 改为 `archiveAccount()`——数据一行不删，账号从所有工作区列表消失，自动退出网关设备（`logoutAccount(bestEffort)`），绑定该账号的员工自动变未绑定；`ingest()` 开头丢弃归档账号的 webhook（迟到消息不能复活任何东西）。`POST /api/accounts/:id/restore` 一键恢复（重新扫码即用）。`GET /api/archive`（列表：会话数/消息数）、`GET /api/archive/:id/conversations`、`DELETE /api/archive/:id`（**彻底清除**：连聊天行、该账号的 `media-cache` 文件一起删）。媒体本来就有本地缓存（`data/media-cache/<messageId>.bin/.json`），归档后照常可看——只有"清除备份"才连带清掉。
    - **员工归属**：员工改备注 `PATCH /api/accounts/:id` 允许 staff 只改 name（只限自己绑定账号）；员工"删除"= `DELETE /api/my-binding` 只清 `staff_users.account_id`（**账号与聊天保留在管理员处**），之后可重新创建绑定。
    - **重扫自动合并**：`openwa.connect` 先探测会话——网关 404（设备已解绑）时自动重建同名会话再走扫码，CRM 本地全部聊天/消息不动，重新登录就是同一个账号继续用。
    - 红线：**不要恢复硬删语义**；`message-pipeline` 的"删除账号"竞态测试已改断言归档语义（会话保留、详情可读）。归档账号的 `getConversationDetails` 必须保持可用（备份查看依赖它）。
    验证：129 项服务端回归（新增 `archive-regression` 8 项：归档/恢复/清除/媒体缓存存活/ingest 丢弃/员工解绑保留账号/员工改名/重扫重建会话）+ 72 项浏览器回归全部通过；APK 0.9.54 / code 103。

87. **员工点「连接」没反应**（0.9.55）：用户报告员工绑定 WhatsApp 时点扫码无反应。三个叠加原因：① 服务器/APK 版本组合旧——0.9.52 及以前，员工账号的网关会话若不存在（从未连接或设备已解绑），connect 直接返回 disconnected 无二维码，面板只能停在"正在生成二维码…"，0.9.53 起会自动重建网关会话；② 旧版 connect 在请求期间没有任何 UI 反馈，网关慢时看起来就是"按钮死了"；③ 员工账号若是在管理员设置网关默认配置**之前**创建的，config 里可能没有 baseUrl/apiKey，请求网关直接 401。
    处理：① 0.9.55 起 connect() **立即打开扫码面板占位（“连接中…”）**，请求失败/在线都给出明确反馈；② 升级服务器与 APK 到同一版本；③ 老账号修复：让员工点「连接」一次（0.9.53+ 会自动重建会话并继承网关默认配置），或管理员在设置里重新保存网关默认配置后让员工重连。
    诊断命令：`curl -s https://<域名>/api/version`（必须 ≥0.9.55）；`sudo journalctl -u wasapp-api -n 200 --no-pager | grep accounts` 看 `/api/accounts/:id/connect` 的状态码；`curl -s -H "X-API-Key: $(sudo cat /home/ubuntu/WASAPP/OpenWA/data/.api-key)" http://127.0.0.1:12785/api/sessions` 确认网关活着。
    验证：浏览器回归（QR 两项）通过；APK 0.9.55 / code 104。

88. **话术按员工分组同步与按分组导入/导出**（0.9.56）：`templates` 加 `owner` 列（'admin' 或创建它的 staff id；旧数据迁移默认 admin）。员工添加话术 `POST /api/templates` 自动落到自己的分组（受管理员开关 `staff_templates_sync` 门控，关闭时员工写 403、读不受限）；员工只能编辑/删除自己的话术（别人的返回 404 防探测），管理员话术对员工只读共享；`GET /api/templates` 对员工返回 `owner in (admin, self)` 并带 `ownerName`（staff_users label）。管理员话术页：owner 筛选 chips（全部分组/管理员/员工：某人）、条目归属徽章、「员工话术同步」开关、「导入到」目标选择、按分组导出。`GET /api/templates/export`（staff 自动限定自己的分组；admin 可带 `?owner=`）返回与导入兼容的 items（含 owner/ownerName）；`POST /api/templates/import` 员工强制落入自己分组，admin 可指定 `owner` 或传 `owner:'keep'` 按导出文件里的归属还原分组。登录响应新增 `staffUserId`。
    红线：**员工不能翻管理员配置**（PUT /settings 的白名单判定必须用 `isStaff(req)` 而不是 `staffAccountId(req)`——未绑定员工的 scope 是空串，用后者会绕过白名单直写 admin 字段，templates-regression 抓过一次）；测试里两个 page 共享同一 localStorage，staffPage 登录写入的 `wa_role` 会污染随后 reload 的 admin page——跨页测试必须先 evaluate 重置角色。
    验证：134 项服务端回归（新增 templates-regression 5 项：分组同步、编辑/删除隔离、同步开关门控、按组导入与 keep 还原、员工导出只含自己）+ 74 项浏览器回归（管理员开关与员工徽章、员工添加同步、员工无导入/清空控件）全部通过；APK 0.9.56 / code 105。

89. **员工账号状态停在"等待扫码"+ 话术管理入口**（0.9.57）：员工扫码成功那一刻如果 QR 轮询已停止（或走配对码路径），网关侧已 connected 但 `accounts.status` 没写回，管理员登录看到旧的"等待扫码"，点一次「连接」才恢复。修复：登录后 App 对每个非在线的 openwa 账号发一次 `POST /accounts/:id/status`（`statusProbeDone` 每次登录一轮，不轮询），服务端 `refreshAccountStatus` 写库并广播 account.updated，列表自动变成真实状态。话术管理也按用户要求进了设置：Settings 新增「话术管理」标签（管理员/员工都有），复用 Templates 组件（分组/导入导出/同步开关都在），与左侧话术页入口并存。
    红线：**状态探测每登录只跑一轮**（`statusProbeDone`），不要做成轮询；探测只对 `provider==='openwa'` 且状态非在线的账号发。QR 轮询 tick 里服务端已在写库（accountQr → updateAccountConfig），不要在前端重复写。
    验证：134 项服务端 + 76 项浏览器回归（新增：登录自动探测两个非在线账号、设置话术管理标签管理员/员工可见）全部通过；APK 0.9.57 / code 106。

90. **话术分组管理**（0.9.58）：① 同步开关的可见性语义改为"共享开关"——关闭后员工 `GET /api/templates` 只返回自己的（不再包含 admin 的话术），打开即恢复共享；② `template_groups` 表保存"空分组"（分组可以没有话术而存在）；`GET /api/templates/groups` 返回 `[{name,count}]`（表内空分组 + 模板 distinct category 汇总，员工视角按其可见范围计数）；`POST /api/templates/groups`（重名/与现有 category 冲突 400）、`DELETE /api/templates/groups/:name`（非空 400 带 remaining）、`POST /api/templates/groups/purge`（删除分组及全部话术）、`POST /api/templates/groups/move`（{from,to,ids?} 移动话术，ids 为空则全移）。前端：添加/编辑话术的分类改为下拉（现有分组+新建分组 prompt）；设置 → 话术管理新增「标签分组管理」卡：新增、删除（非空时弹出移动 sheet——多选/全选/取消全选 + 目标分组 + 移动后自动删空分组，或连同话术删除）；全部适配手机端（列表与按钮堆叠布局）。删除/移动仅管理员。
    红线：`GET /api/templates/groups/:name`（分组详情含话术清单）必须注册在 `DELETE /:name` 之后也可用——新增路由后**必须重新 `npm run build --prefix server`**，否则 dist 缺路由返回 404（本次测过一次）。分组的"计数"按员工可见范围计算，同步关闭时员工看到的分组计数只含自己的话术。
    验证：136 项服务端回归（templates-regression 新增 2 项：分组建/删/移动/清除全流程、同步关闭时员工只见自己）+ 76 项浏览器回归全部通过；APK 0.9.58 / code 107。

91. **话术管理拆子页 + 大区域/批量操作**（0.9.59）：设置 → 话术管理改为三个子页（话术列表 / 分组管理 / 导入导出），解决"区域太小、无法批量修改、无法随意移动"：① **话术列表**子页提供「批量管理」模式（多选/全选/取消全选），底部吸底操作条一键**批量移动分组**或**批量删除**；每条话术另有「移动」按钮单独改分组；「全屏编辑」按钮通过 portal 打开整屏大区域。② 服务端新增 `POST /api/templates/bulk-move`（{ids,category}）与 `bulk-delete`（{ids}），员工仅能操作自己 owner 的话术（越权 id 直接 404 部分失败），admin 可操作全部。③ 导入/导出独立子页，并把「员工话术同步」开关移入其中（管理员）。
    红线：**bulk 端点必须带 owner 过滤**（员工越权 id 要 404 而不是静默成功）；批量操作后记得 `await onChanged()` 刷新列表；CSS 移动端操作条吸底（sticky bottom）。
    验证：136 项服务端 + 76 项浏览器回归（话术列表/分组管理/导入导出三子页、员工话术同步开关位置）全部通过；APK 0.9.59 / code 108。

92. **员工连接的账号在管理员端一直显示"等待扫码"**（0.9.60）：用户截图确认。根因链：员工扫码成功瞬间，其手机上的二维码轮询可能已停止（App 切后台/关闭，或用了配对码路径——配对码后没有轮询），此时 WhatsApp 网关会话已是 connected，但 CRM 的 `accounts.status` 仍停在 `qr/等待扫码`。0.9.57 的登录探测（前端每次登录一轮）能缓解，但管理员**保持登录**期间员工才连上的场景仍然覆盖不到。修复：`GET /api/accounts` 触发 `healStaleAccountStatuses()`——对列表里的 openwa 账号做**节流探测**（每账号 30 秒最多一次，内存 Map；0.9.62 起走独立 **probe 车道**，见第 95 条），`refreshAccountStatus` 经 `updateAccountConfig` 写库，且**状态变化时通过 WebSocket 广播 `account.updated`**——管理员/员工的已打开界面实时刷新，无需任何手动操作。`updateAccountConfig` 现在在状态变化时统一广播（connect/qr 轮询/状态刷新三条路径都受益）。
    红线：**节流 Map 是内存级的**（重启清零即可，勿持久化）；探测只对未归档账号（列表本身已过滤）；不要把节流间隔调到 0（每次列表读都打网关）。
    验证：136 项服务端 + 76 项浏览器回归全部通过；APK 0.9.60 / code 109。

93. **静音/归档没有作用**（0.9.61）：用户反馈个人和群组对话都一样。此前静音/归档只是存标志加个小标签——通知照弹、列表照常显示。修复：① **静音**：App.tsx 的通知路径对 muted 会话直接跳过（覆盖 WebView 弹通知的 App 活着场景），并且**把静音会话清单同步进 Android 前台服务**——新增 KeepAlive 插件方法 `setMutedConversations({ids})`（写入 SharedPreferences `muted_conversations`），`KeepAliveService.handleFrame` 对静音会话不弹原生通知（覆盖进程被杀、手机重启后服务自弹通知的场景），App 在静音集合变化时自动同步；列表徽章对 muted 会话显示为灰色（`.conv.muted-chat .badge`），不再抢注意力。② **归档**：会话筛选新增「归档」标签页；主列表（全部/未读/群组筛选）默认**排除归档会话**，归档的只出现在「归档」筛选里；取消归档即回到主列表。仅前端筛选，服务端数据不动（备份与员工隔离语义不受影响）。
    红线：**通知有两条链路**（WebView alive 时 WebView 弹 / 进程被杀后原生服务弹），任何通知过滤必须同时改两处；App 的静音清单同步 effect 依赖 `mutedKey`（会话 id 逗号串），避免每次渲染都调插件。测试里 `forceHidden` 会覆盖 `document.hidden`（Stub Notification 记录到 `window.__notifLog`），仅用于通知断言的测试。
    验证：136 项服务端 + 78 项浏览器回归（新增：静音会话不弹通知且徽章灰、归档会话隐藏并出现在归档筛选）全部通过；APK 0.9.61 / code 110。

94. **发送消息先显示 2 条再合并成 1 条**（0.9.62）：用户报告。三个竞态叠加，都是「真实行先于发送的 HTTP 响应到达」造成的：
    ① 网关在**受理发送的瞬间**就回 `message.sent` webhook，服务端立即广播 `message.new`（echo）——此时前端 POST 还没返回，旧 WS 处理器只按 id 去重（temp id ≠ 服务端 id），把真实行**追加**到仍在的乐观气泡后面 → 两条；POST 返回后 `onReplaceMessage` 删掉 temp 才合并成一条。② 拉取快照同理：webhook echo 已入库，6 秒轮询/重开会话拉到的快照**含真实行**，合并逻辑无条件保留 pending 气泡 → 两条。③ webhook 直发（WhatsApp Web 上自己发的）没有 clientRef，无法按 temp id 对上。
    修复：① 服务端 `sendMessage`/`sendMediaMessage` 的 `message.new` 广播**带 `clientRef`（即请求里的 clientId/tempId）**；WS 处理器先按 `clientRef` 精确替换 pending 气泡。② 合并快照时，**每条「baseline 之外新出现」的 out 行按相同文本认领至多一条 pending 气泡**（认领制：同一条真实行不能吞掉第二条相同文本的 pending——连发两条相同内容不会丢气泡；baseline 判定天然排除"一小时前的旧消息认领新气泡"）。③ 无 clientRef 的 WS 广播退回「direction=out + 文本相同 + pending + waMessageId 为空」匹配。三条路径都有回归测试，且在旧代码上验证过**确实失败**。
    红线：**乐观气泡的收敛必须考虑"真实行先到"的全部三条通道**（WS echo、拉取快照、HTTP 响应），只处理其中一条都会复发双条；`clientRef` 广播字段是三条通道的粘合剂，删掉任何一端都会退化。

95. **加载消息很慢**（0.9.62）：用户报告。会话消息路由本身一直是纯 SQLite + gzip（见九点一），真正的放大器有四个：
    ① **WS `history.synced` / `messages.translated` 无差别刷新**：全量同步时每个会话都广播一次 `history.synced`，前端对每个事件都**重拉当前会话 200 条消息**——300 个会话的账号在同步期间，用户正在看的聊天被重拉几百次，与 6 秒轮询/存在感请求抢浏览器的连接池。修复：只在事件的 `conversationId` 等于当前会话（或事件无会话 id）时刷新。② **状态自愈探测占了 fast 车道**：0.9.60 把 `readSessionStatus` 放进 fast 车道，多账号前台刷新时探测与交互读抢车道。修复：新增 **probe 车道**（三条车道仍共享 nextAt/blockedUntil，网关限流行为不变）。③ **打开会话的交互读排队在同步车道**：presence、回执、表情、群信息、群头像、联系人、联系人手机号、批量头像这些打开会话/资料页要用的读，原来排在 sync 车道（可能被历史同步压几十秒）。修复：全部移到 **fast 车道**。④ **1:1 会话的 `/details` 同步等网关**：联系人面板每次打开都 await 一轮联系刷新（20s×2 重试，还在 sync 车道）。修复：1:1 的 details 改为**本地立即返回 + 后台刷新**（与群会话同款模式），`?refresh=1` 才触发后台刷新。
    红线：**新增 WS 事件若要触发当前会话刷新，必须先比对事件的 conversationId**；网关读进哪条车道要按"用户是否正在等它"决定（交互=fast，历史/批量=sync，状态探测=probe）；**不要把首屏消息窗口改回 200 以上**（九点一）。
    验证：137 项服务端 + 80 项浏览器回归（新增：WS 抢先到达仍单气泡、快照已含 echo 行仍单气泡、send 广播带 clientRef）+ 冒烟全部通过；APK 0.9.62 / code 111。

96. **启动、聊天、媒体和翻译在忙碌账号下变慢**（0.9.63）：本地代码审计发现几条互相放大的等待链。① 首屏把账号列表、会话列表、设置、AI 配置和话术放进同一个 `Promise.all`，最慢的设置/话术请求拖住收件箱；改为账号/会话优先，设置、AI 配置、话术独立应用。② 账号切换/登出时旧列表、消息或 401 响应可覆盖新工作区；同步清空并使旧请求失效，401 只有在其发起时的令牌仍有效才登出，WebSocket 在广播/心跳时重新验证权限。③ 媒体过去由全局串行链路等待慢文件；改为按网关限速、有限并行、按消息合并同一下载、取消离屏自动加载、遵守 Retry-After，并在缓存/传输前检查消息仍可见且账号未归档；真实文件类型按内容识别。④ 翻译/语音共用有限 AI 槽位；保留总并发上限，交互请求优先于批量/自动任务，合并等价请求，旧响应不能覆盖强制重译或已编辑正文。⑤ 会话摘要和消息读取只投影实际需要的 SQLite 列，避免大 raw payload 无谓物化。
    红线：网关 429/503 冷却仍对同一网关所有媒体请求生效，不以抬高并发规避；撤回消息不能读缓存，归档备份可读已有缓存但不能联网补齐，传输期间撤回/归档后不能写入或返回迟到附件；AI 槽位释放必须先保留给已排队 waiter，避免新请求插队；流式与普通翻译仅在各自模式内合并，避免普通回退重新加入卡住的流；消息译文写入权限区分原文版本，避免旧交互/强制任务压住编辑后的批量结果；批量工作项执行前重读当前原文、类型和会话目标语言，过时快照不抢占新任务的写入权限；批量译文落库按当前目标语言原子校验，语言切换后旧语言结果不写入、不计成功数；任何异步结果都要校验账号/令牌/原文仍匹配后再写入。
    验证（本地 fixture，不代表生产网关或真机）：服务端类型检查/构建、Web 构建；最终 13 组非 UI 回归 207/207（含翻译专项 31 项），完整浏览器回归 87/87，共 294 项，`scripts/chat-recovery-smoke.mjs` 返回 `ok: true`。最后两处服务端翻译快照/目标语言校验后重跑了全部非 UI 回归和 HTTP/浏览器冒烟。状态兼容回归需 `--test-timeout=90000`，因测试等待 60 个限速后台请求结束；交互状态读取约 1.5 秒返回，套件总耗时约 54 秒。APK 0.9.63 / code 112 已构建，沿用原证书，v1/v2 签名通过，包内 12 个网页文件与 `web/dist` SHA-256 一致；根 APK SHA-256：`D63172D2D06D38FEC99CDBC850609439BE5BC811E6C6A032E12E31DD20696EA9`。线上性能和 Android 真机通知/后台行为仍未验证。

97. **Android 打包环境与历史流程核对**（0.9.63）：GitHub 历史版本使用 Capacitor 同步网页、Gradle `assembleDebug`，将 `app-debug.apk` 复制到根目录 `wa-crm-debug.apk` 后提交 `main`，未使用 GitHub Releases。此次 wrapper 下载 Gradle 8.7 超时，另一份 `GRADLE_USER_HOME` 下在线读取 Google Maven 又遇 TLS 错误；离线失败不代表插件文件不存在。检查发现原用户 `.gradle` 内已有 AGP 8.2.1/Google Services 4.4.0 文件，使用本机缓存 Gradle 8.14.3、原用户缓存和 `--refresh-dependencies` 在线执行 `assembleDebug --no-daemon` 成功。工程的 wrapper、AGP 和 Maven 仓库配置不变；所有签名与包内资源仍按第 42 条核验。

98. **打开软件 7-10 秒、进会话 2-3 秒、媒体近 1 分钟、翻译变慢**（0.9.64）：用户报告，要求以 12 月 13 日前的最后一个线上版本（0.9.61，`5bba264`）为基线逐文件对照。把 0.9.61 与 0.9.63 的 `web/src`、`server/src` 全量 diff 后，问题不是某一条 SQL 慢（实测 200 条消息 0.9 ms、400 个会话列表 3.4 ms、gzip 后约 10-15 KiB），而是**手机侧连接池与渲染被请求风暴占满**，加上媒体每次都要走网关/CDN：
    ① **头像风暴**：会话列表一次渲染全部会话（无虚拟列表），每个 `<Avatar>` 都立即请求 `/api/avatar?url=<WhatsApp 签名地址>`；签名地址的 `oh/oe/_nc_*` 每次同步都会变，而服务端磁盘缓存以**完整 URL** 为键、上游超时 20 秒且无并发合并——于是每次打开 App 都有几百个头像请求同时打向服务端并各占一个浏览器连接（手机同源上限 6 个），消息、媒体、翻译请求全部排在后面。修复：缓存键改为 `host+path`（签名轮换不再失效）、同图并发合并、上游超时 8 秒、`<img loading="lazy" decoding="async">`、会话行走 `content-visibility: auto` + `contain-intrinsic-size: auto 72px`（离屏行不参与布局/绘制）。
    ② **列表刷新风暴**：全量同步时每个会话都广播 `history.synced`/`conversation.updated`，前端 400ms 去抖后每次返回都 `setConversations(新数组)` → 几百行全部重新渲染。修复：WS 触发的刷新增加 1.5 秒持续速率上限；列表内容深度相等时保持旧数组引用，不触发重渲染。
    ③ **媒体每次重新下载**：OpenWA 的 `message.received` webhook 本身就会内联 ≤1 MiB 的媒体（`media.data` base64），旧代码 `parseWebhook` 直接丢弃，用户看第一眼时才回源网关；大文件/历史文件还要走 `recoverOpenwaMedia` 从 WhatsApp CDN 下载（服务器到 CDN 慢时单条 30-60 秒）。修复：解析并落盘内联媒体（≤8 MiB），大文件在 ingest 时后台预热（2 并发、只走网关不触发 CDN 恢复；用户点击时优先复用预热中的传输）；`getMessageMedia` 区分 warm/full 在途请求，避免同一消息双下载。
    ④ **翻译变慢**：交互翻译与批量/自动翻译共用一个 4 槽 AI 限流器，批量任务占满时单条翻译最多要等一个 30 秒级的后台请求。修复：后台占满时允许**一个**交互溢出槽（总并发上限 +1），后台释放的槽位仍优先交给排队中的交互请求；等价请求继续合并，不突破 provider 上限。
    其余顺手修正：`getProfilePictures`（批量头像）退回同步车道、单张头像改走快车道，联系人名片头像查询由「每个 id 一次批量调用」改为一次批量 + 一次单图；`getContactAvatar` 先查本地库；`/api/avatar` 的 SSRF 重定向校验保留 403 语义。
    红线：**列表/头像/媒体这类首屏请求必须有上界**（懒加载、速率上限、内容相等不重渲染），否则手机端 6 个连接会被瞬间占满，表面现象就是"所有东西都慢"；**网关内联在 webhook 里的媒体必须当场落盘**，否则第一次打开必然回源；**交互 AI 任务不能排在批量任务后面等待**；新增响应式数据时先问「事件作用于哪个会话/账号」，不要无条件刷新当前视图。
    验证：服务端 13 组回归 **209/209**（新增：webhook 内联媒体落盘并由缓存直接返回、`/api/avatar` 签名轮换只回源一次），浏览器回归 **88/88**（新增：持续 `conversation.updated` 流最多触发 4 次列表请求；旧实现实测 6 次），`scripts/chat-recovery-smoke.mjs` 返回 `ok: true`。新增 `scripts/bench-read-paths.mjs` 用于随时复核服务端读路径延迟。APK 0.9.64 / code 113，沿用原证书，包内 12 个网页文件与 `web/dist` SHA-256 一致；根 APK SHA-256：`52A4BE2F433C8A71D22F3A1571B3ECF5C5116D720CE36813D7CF8ED075ED17E3`。

99. **升级 0.9.64 后：主页 30 秒、后台无通知、进会话仍慢**（0.9.65）：用户实测反馈。先量了自己的网络到服务器（同一台开发机、中国市场宽带）：
    ```
    curl -w "dns=%{time_namelookup} tls=%{time_appconnect} ttfb=%{time_starttransfer} total=%{time_total}" https://wa.sunseasteel.com/api/version
    dns=0.08-0.13s  tls=0.4-1.3s  ttfb=0.6-1.4s  total=0.6-1.4s   (HTTP/1.1)
    ```
    结论：服务端不慢（200 条消息 0.9ms、400 会话列表 3.4ms），但**每个请求 0.6–1.4 秒**，且线上 nginx 是 **HTTP/1.1**（`listen 443 ssl` 没开 `http2`）——手机端 6 条并发连接各自 TLS 握手，首屏十来个请求叠加就是十几秒；再算上冷启动 WebView 解析，30 秒可以解释。另外用 CDP 把浏览器模拟成 1200ms RTT / 200KB/s 复现，首屏 6.2 秒，且发现 **开屏把 `/api/conversations` 请求了两次**（refreshAll + 账号 effect），大账号下等于双倍下载。
    ① **首屏 30 秒**：新增启动快照（`web/src/snapshot.ts`）——把上一次成功的账号/会话列表按「登录令牌指纹 + 账号」写进 localStorage，冷启动**同步画出旧列表**再后台刷新；最近打开过的 12 个会话各保留最近 40 条消息，重进会话先显示缓存尾巴再拉新页。列表请求加在途合并（同账号同时只发一条），WS 触发的列表刷新本来就有 1.5 秒速率上限；快照写入只在内容变化或每 10 秒一次，避免同步风暴时反复同步写 localStorage。
    ② **后台通知失效**：网页版与原生服务是「二选一」：`MainActivity.onCreate` 置 `webAlive=true`，只有 `onDestroy`（划掉/回收）才交还给前台服务。按 Home 键/切后台但进程没死时，WebView 的 WebSocket 被系统挂起，而服务又认为"WebView 负责"从而**不连、不弹** —— 这就是"关闭后台收不到"。修复：`onStart`/`onStop` 维护归属（前台 WebView，后台服务），服务暴露 `running`/`isRunning`，`onStop` 时 WebView 跳过消息通知（避免双弹），服务重连退避上限 60s → **15s**。
    ③ **进会话慢**：消息 200 条首屏 + 每条媒体/头像回源仍受单请求 0.6–1.4 秒影响；快照缓存让重进会话立即有内容，媒体内联落盘/预热见第 98 条。**根本改善仍需给 nginx 开 HTTP/2**（所有请求共用一条 TLS 连接），并把 `/ws` 拆成独立 location（不要把 `Connection "upgrade"` 加在所有请求上），草稿翻译的 SSE 用 `proxy_buffering off`。仓库示例 `deploy/nginx-wasapp.conf` 已按此重写。
    红线：**客户端首屏必须能在"网络还没回来"时画出内容**（快照必须先于任何网络请求可用）；**通知归属必须跟随 Activity 可见性，不能跟随进程存活**；**移动端请求数要当资源管**（同一份列表不能并发下载两次）；线上排查先看 `journalctl -u wasapp-api | grep '\[slow\]'`（新增慢请求日志：API 超过 1.5 秒打印路径与耗时）。
    验证：服务端 13 组回归 **209/209**，浏览器回归 **90/90**（新增：重载后在列表响应被扣住时仍能画出快照、重进会话先显示缓存消息），冒烟 `ok: true`。APK 0.9.65 / code 114，覆盖安装需重新进一次 App 让前台服务按新归属启动；包内 12 个网页文件与 `web/dist` 一致，根 APK SHA-256：`2821C2F80A259576EC0E43AD46B0FDB785B676D031689B5F6BC8A34C1DEE6638`。

100. **员工绑定的 WhatsApp 一直不稳定（管理员端尤其明显）**（0.9.66）：用户反馈。先说结论：**员工账号与管理员账号用的是同一个网关、同一套会话/Webhook 代码，账号行也是全局的（管理员看全部、员工只看自己绑定的那一个）**；不稳定的差别不在权限，而在 4 个状态机缺陷，管理员端因为会周期性探测（自愈）反而更容易把问题暴露出来：
    ① **扫码面板每 2.5 秒重启一次会话**：面板轮询 `GET /accounts/:id/qr`，该路由调的是完整 `connect`（含 `POST /sessions/:id/start`）。会话已在 `qr_ready`/`authenticating` 时每 2.5 秒再 start 一次，二维码被重置、手机刚连上又被重连 —— 看起来"永远连不稳"。管理员打开员工账号的扫码面板检查时最明显。修复：`/qr` 先读实时状态，只有 `created/disconnected/failed`（从未启动）才 start；其余状态只读二维码，不再碰引擎。
    ② **对已连接账号点「连接」会重启引擎**：`connect` 原来无条件 `startSession`，已 `ready` 的会话被重启，手机端显示重新关联。修复：探测到 `ready` 等在线状态直接返回 `{status, sessionId}`，不重启。
    ③ **慢探测覆盖新状态**：状态有 4 个写入方（Webhook、自愈探测、手动刷新、连接）；一次在"扫码前"发起的探测如果 30 秒后才返回，会把 Webhook 刚写好的 `ready` 改回 `qr_ready`，界面来回跳。修复：`updateAccountConfig` 增加"观测开始时间"排序，**更早开始的观测不能覆盖更新的状态**；Webhook、探测、连接、扫码统一走这个写入器，并在状态变化时打印 `[account-status] id 旧 -> 新`。
    ④ **员工端没有自愈**：`GET /api/accounts` 只有管理员会触发 `healStaleAccountStatuses`（每账号 30 秒一次），员工端读到的是旧状态（扫码完成后仍停在"等待扫码"）。修复：员工读账号列表时对自己绑定的账号同样触发节流探测。
    另外：Webhook 的 `session.status` 只接受已知状态值（未知值不再写成 `unknown`），`session.authenticated` 统一映射为 `connected`。新增 **连接诊断**：`GET /api/accounts/:id/diagnostics`（管理员或本人可读）与设置 → 账号卡片上的终端图标，直接对比「数据库状态 / 网关实时状态 / 会话 ID / 网关地址 / API Key 是否存在 / 绑定的员工 / Webhook 数量与是否订阅消息与状态事件 / 状态观测时间」；`journalctl -u wasapp-api | grep account-status` 可看状态每次翻转的来源。
    红线：**扫码轮询必须只读**（任何"每 2.5 秒调一次"的接口都不能有启动/重启副作用）；**状态写入必须带观测时间并防旧覆盖新**；**自愈逻辑对所有角色一致**，不能只在管理员路径上生效；排障先看诊断面板的"数据库状态 vs 网关实时状态"，两者不一致是同步问题，网关状态本身不对才是连接问题（再结合 `CHAT_MEDIA_ARCHIVE`、账号是否被 WhatsApp 限制等外部因素）。
    验证：服务端 14 组回归 **214/214**（新增 `scripts/account-stability-regression.test.mjs`：旧探测不能覆盖新状态、已连接账号不重启、扫码轮询不重启并返回二维码、员工读列表触发自愈、诊断不回显 API Key），浏览器回归 **90/90**。APK 0.9.66 / code 115，覆盖安装；包内 12 个网页文件一致，根 APK SHA-256：`F104F1448E97295E15927E4BB4CBA9734DE93B1AF67CCD8D5EDCA2DC023391EB`。

101. **连续发送时消息顺序错乱（A,B,C 发送 D 时显示 A,B,D,C）**（0.9.67）：用户反馈，发送成功后又会自己恢复成 A,B,C,D。根因在乐观发送的"替换"逻辑：`onReplaceMessage(tempId, 服务端行)` 先 `filter` 掉临时气泡、再把服务端行**追加到数组末尾**。C 还在飞、D 已经乐观显示时，C 的响应回来就把 C 追加到 D 后面 → A,B,D,C；等下一次刷新/轮询按 `createdAt` 排序才恢复。用测试复现时旧代码返回的顺序甚至是 `D,A,B,C`（每个响应都把之前的消息挤到前面）。
    修复：① `onReplaceMessage` 改为**原位替换**（保留临时气泡的下标），只有找不到临时气泡时才按时间插入；② 新增 `insertMessageSorted`，WebSocket `message.new` 迟到时按 `createdAt` 插入而不是盲追加；③ 新增 `sortMessages`：**未确认（pending）的气泡永远排在最后**，避免客户端/服务器时钟有偏差时一个还在发送的消息跳到已确认消息前面；刷新合并和 6 秒轮询共用它。
    红线：**乐观更新只允许"原位替换"或"按时间插入"，任何"先删除再追加到末尾"的写法都会在并发发送时错序**；pending 消息的排序不能依赖绝对时间戳（两边时钟不保证一致），必须以"是否已确认"为第一排序键。
    验证：浏览器回归 **91/91**，新增用例「C 在飞时发送 D，C 先确认后顺序仍为 A,B,C,D」——旧实现实测 `D,A,B,C` 失败，修复后通过。APK 0.9.67 / code 116；包内 12 个网页文件一致，根 APK SHA-256：`0DACE2C0418E3FEF7814AE320D97C358BEFE4416DC4C22465D34B36EE930040C`。

102. **实际已连接却显示不在线（点「连接」不用扫码就变在线）**（0.9.68）：用户反馈。根因在状态读取函数：`readSessionStatus` 对**任何**非 2xx（429 网关忙、5xx 引擎重启、超时）都返回字符串 `'error'`，响应里没有 `status` 字段时返回 `'unknown'`；而 `refreshAccountStatus` / `connect` 会把返回值**直接写进 `accounts.status`**。于是网关一次瞬时报错就把状态写成 `error`，前端 `isOnlineStatus` 判否 → **显示不在线**；之后又没有任何地方重新探测（账号列表只在打开设置/启动时读，员工很少进设置），状态就一直停着。点「连接」时 `connect` 重新读一次真实状态（`ready`）并写回，所以**不用重新扫码就恢复在线**——和现象完全一致。同时扫码轮询在读取失败时会被当成"未启动"再 `start` 一次，进一步加剧不稳定。
    修复：① `readSessionStatus` 只把 **404 当 `disconnected`**，其余非 2xx / 无状态字段一律**抛错**，调用方（状态探测）不会再写入假状态；② `updateAccountConfig` 增加状态白名单，`error`/`unknown`/空串等一律拒写并打 `[account-status] ... ignored` 日志；③ 新增**服务端状态巡检**（`startAccountStatusMonitor`，每 60 秒、每账号一次、走 probe 车道），不依赖任何客户端打开设置，状态变化即广播；④ Webhook 事件列表补订 **`session.authenticated`**（原来只处理但没订阅），并按需触发一次节流探测；⑤ **收到任何消息投递**都视为"链路是活的"，顺带触发一次节流状态探测（30 秒/账号）；⑥ 扫码轮询遇到瞬时读取失败时返回「连接中」并保持现有二维码，**不再重启会话**。
    红线：**网关读取失败 ≠ 账号状态**，传输层错误永远不能写进状态字段；状态必须有独立于前端的周期巡检；`session.*` 事件要订阅齐全（声明处理了不等于会收到）；扫码轮询只能读，不能因为一次失败就去 start。
    验证：服务端 14 组回归 **218/218**（`account-stability-regression` 增至 9 项：瞬时错误不写假状态、错误期间扫码轮询不重启、状态巡检无人访问也能自愈、收到消息即修复离线状态等），浏览器 **91/91**。APK 0.9.68 / code 117；包内 12 个网页文件一致，根 APK SHA-256：`F7A596C6CC897C6457F0CA244A74A54DCF2B20F0E20B6159102606C0C87A0798`。

103. **电脑不弹通知；员工账号在线不到 1 分钟又变成"需要扫码"**（0.9.69）：
    ① **电脑通知**：`notify()` 只在 `document.hidden` 时触发（窗口可见但没聚焦、人在别的软件里操作时不算 hidden），而且浏览器通知权限**只有设置里那个按钮**才会申请——从没点过的电脑就一直静默。修复：登录后**第一次点击页面**时自动申请通知权限（用户手势触发，浏览器才会弹授权框），被拒绝时明确提示去站点设置允许；触发条件改为 `document.hidden || !document.hasFocus()`，即窗口失焦也会弹系统通知。手机端不受影响（原生通知走前台服务）。
    ② **在线不到 1 分钟变"等待扫码"**：网关（OpenWA/Baileys 引擎）在重连或容器重启后会把会话状态降到 `qr_ready`/`disconnected`，但**手机并没有解绑、凭据还在**；以前只把状态写进数据库，没人去 `start` 引擎，于是界面显示"需要点击扫码"，而点「连接」时 `start` 重新加载凭据就恢复在线（所以不用重新扫）。修复：状态巡检从"只探测"升级为**探测 + 自动恢复**——会话仍带已绑定手机号（或上次状态是在线）时，自动 `POST /sessions/:id/start` 并轮询最多 10 秒，界面显示"连接中"而不是"等待扫码"；从未绑定过的会话不会被重启（避免把人正在扫的二维码刷掉）；每个账号 2 分钟恢复退避，日志 `[account-recover]`。
    红线：**"需要扫码"只能用于确实没有凭据的会话**；只要确认过在线（或网关仍持有 phone），离线就是引擎问题，应自动 start 而不是让操作员点；通知权限必须在用户手势里申请，且"未聚焦"也要算作需要提醒。
    验证：服务端 14 组回归 **220/220**（`account-stability-regression` 11 项，新增：已绑定手机号的离线会话自动重启且 2 分钟内不重复重启、从未绑定的会话保持 `qr_ready` 不重启），浏览器 **91/91**，冒烟通过。APK 0.9.69 / code 118；包内 12 个网页文件一致，根 APK SHA-256：`36A1FF40908084C29F8F39252E99600C71B9CD4B574739B851B957627CFC6E66`。

104. **诊断显示「数据库=连接中、网关=ready」长时间不一致**（0.9.70）：用户贴出连接诊断截图。原因有两个：① 状态巡检的间隔是 **60 秒**，而恢复后的引擎从 `initializing` 到 `ready` 又需要 10–30 秒，两个窗口叠加，界面就会停在「连接中」接近一分钟；② 巡检在 `initializing`/`authenticating` 阶段仍可能执行一次 `start`，把正在启动的引擎重置（越启动越慢）。
    修复：① 巡检间隔 60 秒 → **20 秒**；② `initializing`/`authenticating` 视为"正在连接"，**只记录、不重启**（新增回归）；③ 恢复后的轮询从 5×2 秒延长到 **10×3 秒**，并且**一读到在线立即写入并广播**，不再等循环结束；④ 诊断面板补充网关侧关键字段：**网关手机号、引擎是否已加载、最近活跃、网关 `lastError`、WhatsApp `restriction`**——这样能一眼区分"我们这边状态慢"与"网关/WhatsApp 真的在断"。
    红线：**正在连接（initializing/authenticating）不是离线**，不能对它执行重启；状态收敛时间要控制在巡检间隔 + 引擎启动时间之内，不能靠人点按钮；诊断必须展示网关侧的错误与限制字段，否则无法判断责任方。
    验证：服务端 14 组回归 **223/223**（`account-stability-regression` 12 项），浏览器 **91/91**。APK 0.9.70 / code 119；包内 12 个网页文件一致，根 APK SHA-256：`4F1BA4ECA44354B060755346E6A00215551BC1D79F1CC0F4160B2587824F271C`。

105. **未读清得慢、静音/归档要等 3-5 秒、桌面通知点了不跳转、进会话 5 秒**（0.9.71）：
    ① **未读徽章**：`openConversation` 先 `await` 拉完消息页才 `POST /read`，弱网下徽章要等整个下载结束。修复：打开会话时**立刻本地清零**徽章并同时发 `/read`，不再等消息页。
    ② **静音/归档 3-5 秒**：`applyFlag` 先 `PATCH` 再 `await refreshConversations()`（一整份列表），两次往返。修复：先**本地乐观应用**（开关立即翻转、toast 立即出），`PATCH` 在后台确认，失败再回滚；`onConversationUpdated` 不再强制整表刷新，WS 的 `conversation.updated` 会兜底同步。
    ③ **桌面通知点击**：`new Notification` 没有 `onclick`。修复：点击时 `window.focus()` 并派发 `wa-open-conversation`，App 收到后按 id 打开会话（与安卓原生通知的行为一致）。
    ④ **进会话 5 秒**：首屏一次渲染 **200** 个气泡，手机端布局/绘制是大头（服务端 200 条仅 0.9ms、gzip 十几 KB）。修复：首屏窗口 **200 → 80**（更早的消息仍可上滑加载），配合 0.9.65 的本机会话缓存，第二次进入基本秒开；首次进入仍需要一次网络往返，这是链路延迟，不是渲染。
    ⑤ 另外针对诊断里「数据库 `qr_ready`、网关 `ready`」：网关在引擎重启的瞬间会吐一个 `qr_ready`，链路其实已恢复。现在①在线账号收到 `qr_ready` Webhook 时**先向网关核实**再改状态；②已绑定手机的会话**永远不显示"等待扫码"**（显示"连接中"），并且重启引擎最多 15 分钟一次，避免自己把会话刷成抖动；③诊断面板展示网关手机号/引擎加载/最近活跃/网关错误/WhatsApp 限制。
    ⑥ **备份页空白**：备份页只列「删除账号后归档的账号」，没有归档时确实什么都没有。现在顶部新增**完整数据备份（JSON）**下载按钮（`GET /api/export`），空状态也有说明：删除账号只是归档，会出现在这里并可恢复/清除。
    红线：**用户可感知的状态（未读、静音、归档、置顶、已读回执）必须乐观更新，网络只负责确认**；**首屏渲染条数要按手机能力设上限**；**桌面通知必须可点击直达**；**对已绑定会话的 `qr_ready` 必须核实，不能直接显示"等待扫码"**。
    验证：服务端 **221/221**（14 组），浏览器 **93/93**（新增：打开会话时消息页仍未返回、未读徽章已消失；PATCH 被扣住时静音开关已翻转），APK 0.9.71 / code 120；根 APK SHA-256：`E7AFF64710171758D95AE4250C889660C4F80DD72CB2E5D12548D8D77F6909C4`。

106. **话术回复不显示引用、电脑静音手机仍弹、电脑只看当前账号时其他账号不通知**（0.9.72）：
    ① **引用回复**：CRM 从来没有保存/渲染"回复的是哪条消息"，所以 WhatsApp Web 有蓝色引用块、工作台没有。修复：`messages` 新增 `reply_to_wa_id` / `reply_to_text` 两列；Webhook 解析 `data.quotedMessage` 与 Baileys 的 `contextInfo.quotedMessage`（id/body/caption）；`messageDto` 输出 `replyTo`（本地能查到就带被引用消息的译文/发送者/方向）；气泡内渲染引用块（作者 + 单行摘要），点击跳转并闪烁被引用消息；发送时乐观气泡立即显示引用，`sendMessage` 落库引用 id 与预览文本；历史同步同样解析。
    ② **电脑静音、手机仍弹**：原生前台服务只认识 WebView 同步过去的静音清单——WebView 被系统挂起时清单是旧的。修复：三条 `message.new` 广播都带 `muted` 字段；原生服务**直接按帧里的 `muted` 跳过通知**，并额外处理 `conversation.updated` 帧来实时增删本地静音清单（不再依赖 WebView 在线）。WebView 通知同样改用帧里的 `muted`。
    ③ **多账号通知**：电脑端原来只在"页面隐藏/窗口失焦"时通知；盯着 A 账号时 B 账号来消息既不显示列表也不弹通知（手机的原生服务会弹，所以两边不一致）。修复：来自**非当前工作区账号**的消息，无论窗口是否聚焦都发系统通知，标题带账号名；静音判断以帧为准、与当前列表无关。
    红线：**通知的"是否静音/属于哪个账号"必须由服务端事件携带**，不能只依赖当前工作区已加载的数据；**原生通知链路不能依赖 WebView 的定时同步**；**任何"引用/回复/转发"关系都必须在入库时记录**，否则只能靠外部客户端显示。
    验证：服务端 **223/223**（message-pipeline 37 项，新增：入站与出站引用的 id/预览、`message.new` 携带 `muted`），浏览器 **94/94**（新增：引用块渲染），冒烟通过。APK 0.9.72 / code 121；包内 12 个网页文件一致，根 APK SHA-256：`E02998B8F8C120EB548B21FD33AFCAE8C5C51F12F958A312EF1C1DE78479D6F8`。

107. **新消息不在最底部、发送像卡 1-2 秒、"同步中"永远挂着**（0.9.73，三条都是"看起来没反应"）：
    ① **不在底部**：贴底原来只依赖 `messages.length` 变化 + smooth 滚动，打开会话时首屏快照、媒体解码、翻译译文都会在之后继续把内容撑高，最后一条被顶到折叠线以下；`onTouchMove` 又把任何手指移动都当成"用户要上翻"，手滑一下就永久停止跟随。修复：`useLayoutEffect` 同时依赖最后一条消息 id（乐观气泡被服务端行替换时长度不变也要重新贴底）；贴底后连续补 3 次（当帧 + rAF + 80/320ms）；只有向上超过 8px 且距底部 240px 以上才判定"用户在看历史"；`ResizeObserver` 保持跟随。
    ② **发送像卡住**：乐观气泡是秒出的，但等待图标是"时钟"，1-2 秒的网关往返看起来像一直在转。修复：pending 状态直接显示淡色单勾（确认后变成真勾），失败仍然回滚草稿；上传附件补了 120 秒超时与"回复时带引用"。
    ③ **同步中不结束**：三种情况都只把内存 job 丢掉、没写 `conversations.sync_status`——服务重启时（`restoreSyncJobs` 只改了 sync_jobs 表）、任务被淘汰（LRU 把 `running` 的 job 也删了，runner 的 `active()` 随即 false 并 return）、网关无限慢（没有任何超时）。修复：恢复时把所有残留 `running` 置为 error；淘汰跳过 running；runner 放弃时统一走 `abandon()` 清标记；状态巡检每 20 秒 `reapStuckSyncJobs()` 把超过 15 分钟的 running 收尾成"同步超时"，横幅消失、重试按钮恢复。
    附带修掉一个真实内存事故：网关限速等待的 `while(true) { sleep(wait) }` 在定时器不推进（假定时器/后台标签被限流）时会自旋，30 秒吃掉 4 GB 堆并让 `node --test` 直接 OOM；现在连续 5 次时钟不前进就直接占用该时间片继续发请求。
    红线：**"跟随最新消息"只能由用户明确的向上手势关闭**；**任何后台任务都必须有"放弃也要收尾"的路径**，内存状态不是唯一真相；**等待循环必须检测时钟是否真的前进**，否则定时器一被替换就变成忙等。
    验证：服务端 **229/229**（新增 `chat.update` 静音/归档、单聊回执 vs 群回执、恢复同步任务清标记、force-kill 重启引擎、媒体引用保留 5 项），浏览器 **95/95**（新增：打开会话与实时消息都贴底），冒烟通过。APK 0.9.73 / code 122；包内 12 个网页文件与 web/dist 一致，签名沿用原 debug 证书（SHA-1 cba91491c94837b7b1d9185f4f8df4c4e6087418），根 APK SHA-256：B2A638C48D346E60DE235D63421266DBD71F32811B7CA10C530C3291674526E8。
108. **员工绑定的账号"在线/掉线"来回跳，而管理员的两个账号一直稳定**（0.9.74）：
    ① 现象只出现在一个账号时，先怀疑真实的断线：对方手机休眠、切网、WhatsApp 主动回收长连接，网关会短暂报 `disconnected`。而此前任何一次 `session.disconnected` 都**立刻**写成"离线"，`recoverOfflineAccount` 又在 2 分钟窗口后重启引擎——重启本身会再断一次，于是形成"离线 → 连接中 → 在线 → 离线"的循环。两个管理员账号只是恰好没有短断线，并不是代码对谁不同。
    ② 修复：所有来自网关的状态（探测 + webhook）统一走 `applyAccountStatus`：在线立即生效；掉线时若账号此前在线，前 90 秒显示"连接中"（`ACCOUNT_OFFLINE_GRACE_MS` 可调），持续超过 90 秒才显示离线；从未绑定过的账号仍立刻显示"等待扫码"。`recoverOfflineAccount` 改为**连续离线满 1 分钟**、且 5 分钟内最多重启一次（`ACCOUNT_RECOVERY_MIN_OFFLINE_MS` 可调），qr_ready 仍是 15 分钟；把重连交给 Baileys 自己做，不再每 2 分钟打断一次。
    ②b 显式解绑/归档会清掉"这个账号曾经在线"的记忆（`resetAccountStatusHistory`），所以解绑后重新扫码仍然立刻显示"等待扫码"，不会被平滑成"连接中"。
    ③ 另一处隐患：webhook 从不过滤会话 id，**被替换掉的旧引擎**（重新扫码后残留、或重复创建的 session）发来的 `session.status/disconnected` 会一直改写当前账号状态。现在投递里带 sessionId 且与账号保存的 sessionId 不一致时，**状态事件一律忽略**（消息仍入库，幂等），并在诊断里能看到真实来源。
    ④ 顺手修掉测试夹具泄漏的 40ms 状态巡检定时器（`startAccountStatusMonitor` 现在返回停止函数），它会在同一个测试文件里把后面所有账号的状态轮询一遍，造成随机失败。
    红线：**"离线"只能由持续观测得出，不能由单个瞬时事件得出**；**重启引擎是最后手段，且必须有最小间隔与最短离线时长**；**任何 webhook 都要能识别"这是不是当前会话发的"**。
    验证：服务端 **234/234**（新增：短断线显示连接中、超过宽限才离线、旧会话状态被忽略、恢复引擎的 1 分钟门槛、解绑后重新扫码立即显示等待扫码 5 项），浏览器 **97/97**，冒烟通过。

109. **静音/归档的会话仍然顶着未读数字角标**（0.9.74）：
    现象：群里或客户半夜发了几十条，静音的会话在列表右侧显示"23"，归档标签页里的会话也显示数字，导航栏未读总数把这些也算进去。
    修复：`ConversationList` 只在 `!muted && !archived` 时渲染 `.badge`，但名称行的「静音」「归档」标签保留（用户要的就是"知道它静音/归档，但不需要计数"）；`App.tsx` 的 `unreadTotal` 同样排除静音与归档，桌面侧栏和手机底部导航的角标一起收敛。预览文字加粗与时间变色仍然保留，未读状态本身不会被隐藏。
    红线：**静音与归档的语义是"不打扰"**——通知、未读数字、导航总数必须一致，不能只过滤通知却让数字继续涨。
    验证：浏览器 **97/97**（新增：静音会话无数字但有「静音」标签且导航角标为 0、归档会话在归档页无数字但有「归档」标签）。 APK 0.9.74 / code 123；包内 12 个网页文件与 `web/dist` 一致，签名沿用原 debug 证书，根 APK SHA-256：`84F749CF66DF7A2170A852F09536163811579F12E7E8A17B27A82AC70C5F24D0`。
110. **发送和接收的文件点了没反应、打不开、也存不到本地**（0.9.75，四个独立原因叠在一起）：
    ① **发送的文件没有本地副本**：`sendMediaMessage` 只把字节发给网关、记一行消息，没有落盘；之后点开时 `getMessageMedia` 只能再找网关要。OpenWA 对"自己刚发出去"的消息经常不提供媒体回读（history 里没有行），CDN 链接也会过期，于是返回 404。修复：发送成功后立即 `storeCachedMedia(row.id, buffer, mimetype)`——我们手里的上传字节是唯一确定存在的副本，之后每次点击都是磁盘读取（测试断言此时网关命中数不增加）。
    ② **查看器在等待请求完成后才出现**：`openMedia` 先 `await fetchMediaBlob` 再 `setMediaView`，请求慢/失败时屏幕毫无变化，看起来就是"点了没反应"。修复：点击立即打开查看器（`loading` 状态 + 转圈 + 文件名），字节到了再替换；失败时在查看器里显示服务端返回的原因和「重试」按钮。
    ③b **点击打开的超时只有 45 秒**：文档可能要等网关库恢复（CDN 下载 30 秒 + 队列），45 秒就报"媒体不可用"。现在显式点击的请求用 120 秒超时，自动加载的缩略图仍用 45 秒。
    ③ **保存用的是 blob: URL**：`saveView` 把 `mediaView.url` 交给 `saveMedia`，而该 URL 属于 40 条 LRU 的媒体缓存，可能在浏览过程中被淘汰并 `revokeObjectURL`；之后 `fetch(blobUrl)` 直接抛 "Failed to fetch"，保存静默失败。修复：保存永远用 `mediaView.blob`（查看器自己持有的 Blob），只有缺失时才回退 URL 并给出提示。
    ④ **桌面端把"保存"变成了共享面板**：Windows Chrome 支持 `navigator.canShare({files})`，`saveMedia` 因此走 `navigator.share` 弹出系统共享面板，文件并不会进入下载目录。修复：只有触屏设备（`pointer: coarse` 或移动 UA）才尝试 share，桌面一律 `<a download>`；`canShare` 调用包在 try/catch 里（某些类型会抛 TypeError）。
    红线：**用户上传的字节必须在本地留一份**（网关不是可靠存储）；**任何"点击→网络"的操作都要先给出界面反馈**；**不要用可能被淘汰的 blob URL 做保存源**；**桌面端"保存"就应该是下载**。
    验证：服务端 **235/235**（新增：发送的文件从本地缓存返回、不访问网关），浏览器 **99/99**（新增：点击文档立即出现查看器且加载中禁用按钮、字节到达后可用「保存」并触发一次下载且不重复请求、媒体缺失时查看器显示原因并可重试），冒烟通过。 APK 0.9.75 / code 124；包内 12 个网页文件与 `web/dist` 一致，签名沿用原 debug 证书，根 APK SHA-256：`303344818B1A5CB7C30A2A2D146837EC123615A7F8ECB512657B1552972E7B08`。
111. **静音会话的未读角标：应该是灰色数字，只是不计入总未读**（0.9.76，纠正 0.9.74 条目 109）：
    0.9.74 把静音/归档会话的未读数字整个隐藏了，但用户要的是 WhatsApp 的语义：**单行仍然显示灰色未读角标**（`.conv.muted-chat .badge` 的灰色，能看出有新消息但不抢眼），**导航栏的未读总数不统计静音会话**（也不统计归档会话）。修正：`ConversationList` 只对归档隐藏数字（归档在独立标签页）；`App.tsx` 的 `unreadTotal` 继续排除 `muted || archived`。
    红线：**"不打扰"= 不弹通知、不进总未读，而不是把单行未读藏掉**；数字和总数是两套规则，不能一起关。
    验证：浏览器 **99/99**（断言静音行数字为 4 且背景为灰色 `rgb(154,165,173)`、保留「静音」标签、导航角标为空；归档行无数字但有「归档」标签），冒烟通过。 APK 0.9.76 / code 125；包内 12 个网页文件与 `web/dist` 一致，根 APK SHA-256：`A609FAAA776BAD85FD820E2430C052834A2242F6BEF38C3293B37C30E71D50BD`。
112. **群成员不显示、名字缺失、成员重复**（0.9.77，对照 OpenWA 源码与 API 规格）：
    OpenWA 的 `GET /sessions/:id/groups/:gid` 返回 `participants: [{ id, number, name?, isAdmin, isSuperAdmin }]`（`baileys-group-mapper.ts`）：`id` 优先是 `<phone>@c.us`，拿不到手机号时才是 `<lid>@lid`；**`@lid` 成员的 `number` 是 LID 自己的数字，不是手机号**。`name` 只在引擎知道时才有。
    ① **名字**：API 规格写明 Baileys 的 `GET /contacts` 只是「手机通讯录里保存的联系人」（`isMyContact:true`），未保存的人**不会出现在列表里**，只能通过 `GET /contacts/:id`（`isMyContact:false`，返回 `{ name?, pushName? }`）查询；而群消息 webhook 的发送者名字在 `data.contact.pushName`（不是顶层 `pushName`）——之前的 `parseWebhook` 只在顶层找，群消息的 `sender_name` 永远是空。修复：`parseWebhook` 读 `data.contact.pushName/name`；群资料刷新按 **分页通讯录（最多 3000，按 id / lid / phone 建索引）→ 仍无名字的成员在刷新结束后后台调用 `GET /contacts/:id`（最多 40 个，失败缓存 10 分钟）→ 群消息发送者 pushName 合并** 三段取名，命中后写回 contacts 表并广播 `conversation.details`，前端名单先出、名字渐次补齐。
    ② **重复**：同一个人既可能是网关名单里的 `<phone>@c.us` 成员，又在历史消息里以 `<lid>@lid` 发送者出现（或联系人表同时按 wa_id / lid 命中同一行，导致两个条目共用一个 `p.id` 作为 React key）。修复：`dedupeGroupMembers` 以「手机号 > LID > JID」为身份键合并（同时用已有条目的 `lids` 反查），合并时保留已保存姓名、pushName、管理员身份、LID 列表与头像；消息发送者只用来**补全**已有成员，名单非空时不再新增条目。旧缓存里存下的重复名单在下一次读取时也会被 `localGroupDetails` 折叠。
    ③ **不显示**：前端原来只轮询 4 次（约 6 秒）就放弃，网关一次超时/限流后 `error` 置位不再重试，界面永远停在"正在读取群成员…"。修复：名单为空时继续轮询（刷新中 1.6 秒、失败后退避 5 秒，最多 24 次），并在群组信息面板显示失败原因和「重试」按钮。服务端失败后 30 秒自动重试下一次读取。
    红线：**永远不要把 LID 的数字当作手机号**（同数字的隐私联系人与手机号联系人是两个人）；**群成员名单以网关名单为准，历史消息只能补充信息不能增加成员**；**成员去重键必须包含手机号与 LID 两个维度**，否则 React key 也会重复。
    提示：OpenWA 的 `RESOLVE_LID_TO_PHONE=true`（默认关）会让 `message.received` 附带 `senderPhone`，可让 LID 发送者更快与手机号成员合并；不开启也能通过本地的 LID 映射与联系人表合并。
    验证：服务端 **240/240**（新增 5 项：未保存成员经 `/contacts/:id` 取 pushName、手机号成员与 LID 发送者合并为一人、群消息 pushName 补全无名成员、已退群成员不再被旧消息加回、webhook 解析 `contact.pushName`），浏览器 **101/101**（新增 2 项：群组信息面板按姓名列出成员并可打开成员资料、空名单失败时显示原因与重试），冒烟通过。 APK 0.9.77 / code 126；包内 12 个网页文件与 `web/dist` 一致，根 APK SHA-256：`868B12E407CF5FFC8F3746704E374FCB240AFFFAD4948E800118A8BD480F2829`。
113. **上滑被视频加载/新消息强拉回底部、群资料像卡片列表、文档要跳外部应用、没有语音消息**（0.9.78）：
    ① **滚动**：`ResizeObserver` 里有 `if (stickToBottomRef.current || distance < 140) scrollTop = scrollHeight`，`useLayoutEffect` 里有 `stick || distance < 600`，`onMessagesScroll` 又把 `distance < 80` 当作"重新跟随"。结果只要视频元数据/图片晚到把内容撑高，或者你只往上滚了一点（离底 <600px），就会被强制拉回底部。修复：**只有 `stickToBottomRef` 为真才贴底**；任何向上滚动（`scrollTop` 减少超过 3px、滚轮向上、手指向下拉）立刻置 false；滚回最底部（≤24px）才恢复跟随；手指手势只在移动超过 8px 时判定，避免轻触误判。回归测试：上滚 320px 后收到 WS 新消息，距底仍 ≥250px。
    ② **群组信息**：参照 WhatsApp 桌面版重排（`.wa-contact .wa-group` 样式覆盖 `.sheet button` 的边框背景）：群头像下显示「N 位成员」；「添加成员」「使用链接邀请加入群组」为圆形图标操作行，点开才显示输入框/邀请链接；成员区标题带搜索按钮；成员行=头像+姓名（未保存联系人显示 `~pushName`，由服务端 `isSaved` 判断）+管理员身份，手机号右对齐。
    ③ **内置文档查看器**（`DocPreview.tsx`，前端依赖 `pdfjs-dist@4.10.38`/`mammoth@1.13.1`/`xlsx@0.18.5`，动态分包，首屏不加载）：PDF 用 pdf.js 渲染为 canvas 页（缩放 50%–300%，最多 80 页，worker 放在 `public/pdf.worker.min.js`——`.mjs` 会被部分静态服务器/WebView 以错误 MIME 拒绝）；docx 用 mammoth 转 HTML 后经 DOMParser 白名单清洗（去脚本/事件属性，图片仅允许 data:image）；xlsx/xls/csv 用 SheetJS 读成表格（多工作表标签、查找、前 500 行/60 列，不用 sheet_to_html 避免注入）；txt/md/json 直接显示。查看器在文件类型时切到 `doc-mode` 白底全屏布局。
    ④ **语音消息**：新增 `web/src/voice.ts`（选择录音容器、时长格式、Android 权限桥）与 `Chat.tsx` 录音流程：空输入时麦克风按钮、点击录音显示红点+计时+取消/发送；优先 `audio/ogg;codecs=opus`，Chromium 只有 webm/opus 或 mp4；Android 在 `AndroidManifest.xml` 增加 `RECORD_AUDIO`，`KeepAlivePlugin.requestMicrophone()` 运行时申请（注意不要再用 `registerPlugin('KeepAlive')` 注册同名插件——会覆盖原生桥代理和测试夹具里的 KeepAlive，导致通知直达失效）。服务端 `/media` 接口新增 `voice=1`：`sendMediaMessage` 对非 Ogg/Opus 录音调用 OpenWA 的可选 `POST /sessions/:id/media/convert/voice`（`MEDIA_CONVERSION_ENABLED=true`+ffmpeg）转 Ogg/Opus 后再以 `ptt:true` 发送真正的语音气泡；转换不可用（503）则回退发送原始音频，不发不可播放的 ptt。缓存/落库统一使用转换后的字节与 `voice.ogg` 文件名（旧归一化块曾用原始 `file.*` 把转换结果覆盖掉）。
    红线：**"跟随最新"只能由明确回到底部恢复**；**静态资源不要用 `.mjs` 依赖服务器 MIME**；**摄像头/麦克风等原生插件不要在多个模块里重复 `registerPlugin` 同名插件**；**服务端转换后的媒体字节要一路用到发送、落库与缓存**。
    验证：服务端 **242/242**（新增：语音经网关转换 Ogg/Opus 并带 `ptt:true`、转换关闭时回退普通音频 2 项），浏览器 **104/104**（新增：PDF/Excel/Word 内置预览、上滑后新消息不拉回、麦克风录音并发送 3 项），冒烟通过。 APK 0.9.78 / code 127；包内 16 个网页文件与 `web/dist` 一致，根 APK SHA-256：`689C36D8DED6632FB7BB53523D7CCDDE6E76289534AA39AD2E123F380C0ABF39`。
114. **点麦克风直接提示权限被拒（浏览器不弹授权框、手机点了允许仍拒绝）、手机端发送/语音按钮超出屏幕右侧**（0.9.79）：
    ① **桌面浏览器**：`server/src/index.ts` 的安全响应头写着 `Permissions-Policy: geolocation=(self), microphone=(), camera=()`。`microphone=()` 表示本站点自身也不允许使用麦克风，Chromium 在调用 `getUserMedia` 时直接抛 `NotAllowedError`，**不会弹任何授权提示**，也不受站点权限设置影响。修复：改为 `microphone=(self), camera=(self)`（本站资源仍可用，跨域 iframe 仍禁用），冒烟测试新增断言该响应头。
    ② **Android APK**：Capacitor 的 `BridgeWebChromeClient.onPermissionRequest` 对 `AUDIO_CAPTURE` 同时请求 `RECORD_AUDIO` 与 `MODIFY_AUDIO_SETTINGS` 两个权限，任一未在 Manifest 声明/未授予就 `request.deny()`。0.9.78 只加了 `RECORD_AUDIO`，所以系统弹窗点了允许后 WebView 仍拒绝。修复：Manifest 补上 `MODIFY_AUDIO_SETTINGS`（普通安装期权限，无需弹窗），运行时仍由 `KeepAlivePlugin.requestMicrophone()` 申请 `RECORD_AUDIO`。
    ③ **错误提示**：新增 `microphonePermissionState()`（`navigator.permissions.query({name:'microphone'})`）与 `describeMicError()`：已被浏览器禁用、未弹提示（系统隐私开关）、非 HTTPS、无麦克风设备、被其他程序占用、参数不支持分别给出可操作的中文提示；`getUserMedia` 的处理参数被拒时自动降级为 `{audio:true}` 重试。
    ④ **手机端按钮溢出**：`.composer-input` 是 flex 子项但没有 `min-width:0`，内部 `textarea` 的固有宽度（约 20 列）把 `.send-btn`（麦克风/发送）挤出屏幕右侧；电脑宽屏看不出来。修复：`.composer-row/.composer-input/textarea` 全部 `min-width:0`，窄屏（≤520px）下 `.composer` 右内边距 14px、间距 6px、按钮 40px，新增 360px 视口回归测试断言按钮右边缘在屏幕内且不与输入框重叠。
    红线：**安全响应头里用不到的权限可以写 `()`，但业务要用的必须写 `(self)`**；**Android 上 WebView 的 getUserMedia 需要同时满足 Capacitor 的权限清单**；**flex 容器里的输入框一定要 `min-width:0`，否则会把尾部按钮挤出去**。
    验证：浏览器 **105/105**（新增：360px 手机视口下麦克风按钮不超出屏幕且不重叠），服务端 242 项与冒烟通过（冒烟新增 `Permissions-Policy: microphone=(self)` 断言）。 APK 0.9.79 / code 128；包内 16 个网页文件与 `web/dist` 一致，合并后的 Manifest 含 RECORD_AUDIO + MODIFY_AUDIO_SETTINGS，根 APK SHA-256：`93C2FB279A8EEDEE77375F0D2751BE360D11382F719D688F7F7BE17B6D2AA745`。
115. **录音发送后变成「OGG 文件」卡、点不开/听不了、对方 WhatsApp Web 收不到**（0.9.80）：
    ① **根因**：Android WebView（以及部分 Chromium）的 `MediaRecorder` 会选择 `audio/ogg;codecs=opus` 并声称支持，但实际写出的容器是 **WebM**。0.9.78 的服务端按 `file.mimetype` 判断「已经是 Ogg，无需转换」，于是跳过网关转码，把 WebM 字节以 `mimetype: audio/ogg` + `ptt: true` 发给 WhatsApp：对端收到的是损坏/不可播放的语音气泡（表现为收不到或空白），而客服台缓存里的真实字节被 `sniffContentType` 识别为 `video/webm`，前端 `audioMislabel` 判定「不是 audio/*」，把语音渲染成文件卡。
    ② **修复**：`sendMediaMessage` 对 `voice` 录音**不再相信浏览器声明的 mimetype**：先按魔数识别 Ogg(`OggS`)/WebM(`1A45DFA3`)/MP4(`ftyp`)，网关支持转码时**无条件**调用 `POST /sessions/:id/media/convert/voice` 转成 Ogg/Opus 再发 `ptt:true`；转码不可用（503/未开启）时按真实容器发送普通音频（`audio/webm`/`audio/mp4`），文件名扩展名同步修正，且**只有真实 `OggS` 字节才允许 ptt**，避免对端收到无法播放的语音气泡。返回值新增 `voiceNote`，前端据此提示「语音已发送」或「已作为普通音频发送（网关未开语音转换）」。
    ③ **前端**：`MediaInline` 的 `audioMislabel` 现在只把真正的文档容器当误标；`audio/*`、`application/ogg`、`video/webm`、`video/mp4`、`video/quicktime` 以及 `application/octet-stream` 都继续渲染 `<audio>`；解码失败（`onError`）才回退文件卡并提示用其他应用打开。Sniff 对 WebM 增加 `current` 判断：缓存的 WebM 音频不会再被标成 `video/webm` 而变文件卡。
    ④ **旧消息**：升级后旧的「OGG 文件」卡如果字节是 WebM，会重新显示为可播放音频；如果字节本身损坏，会显示文件卡并提示保存后用其他应用打开。
    ⑤ **建议配置**：OpenWA `.env` 设置 `MEDIA_CONVERSION_ENABLED=true`（官方 Docker 镜像自带 ffmpeg）后才能发送 WhatsApp 原生语音气泡；未开启时本版会以普通音频发送，对方能收到并播放。可用 `GET /api/sessions/{id}/media/convert` 返回 `{available:true}` 确认。
    红线：**永远不要相信客户端/网关声明的媒体类型，必须用字节魔数判断**；**ptt 只允许 Ogg/Opus**；**媒体缓存的内容类型要保留音频语义，否则前端会把播放器换成文件卡**。
    验证：服务端 **245/245**（新增：声称 ogg 实为 WebM 仍转码、无转码时按真实容器发普通音频且不带 ptt、真实 Ogg 无转码仍发语音气泡），浏览器 **106/106**（新增：octet-stream 音频仍显示播放器而非文件卡），冒烟通过。 APK 0.9.80 / code 129；包内 16 个网页文件与 `web/dist` 一致，根 APK SHA-256：`99CAF29B0770A9A66B559C8E263E49D3CBAC0AE94AB9D7E63D006251A0E682FD`。
116. **语音提示「网关未开语音转换，已作为普通音频发送」；OpenWA 到底有没有这个 API？**（0.9.81）：
    ① **API 确实有，但默认关闭**：OpenWA 提供 `GET /sessions/:id/media/convert`（报告是否可用）和 `POST /sessions/:id/media/convert/voice`（把音频/视频音轨转成 Ogg/Opus 单声道 48 kHz）。它受 `MEDIA_CONVERSION_ENABLED=true` 控制，默认 false；官方 Docker 镜像自带 ffmpeg，源码安装需要系统有 ffmpeg，否则返回 503。0.9.78–0.9.80 的服务端就是这样：转码可用则转，503 就回退普通音频，于是出现该提示。
    ② **更好的做法：不依赖网关**。新增前端依赖 `opus-recorder@8.0.5`：它用 WebAssembly 在浏览器/WebView 内直接编码 **Ogg/Opus**（`encoderWorker.min.js` 放 `public/` 并以普通 `.js` 提供），录音停止时拿到完整的 Ogg Blob。`Chat.tsx` 优先走它，失败才回退 MediaRecorder。
    ③ **服务端配合**：`sendMediaMessage` 检测到真实 `OggS` 且前 400 字节含 `OpusHead` 时**跳过网关转码**，原样以 `mimetype: audio/ogg` 发送，并通过 provider 新增的显式 `ptt` 参数声明它是语音气泡；非 Ogg/Opus（WebM/MP4）且网关转码可用才调用转换；都不可用时按真实容器发普通音频且 `ptt:false`。`ptt` 现在由服务端按字节决定，不再仅凭 mimetype 猜测。
    ④ **结果**：正常手机/电脑录音不再需要 `MEDIA_CONVERSION_ENABLED`，提示直接是「语音已发送」，对方 WhatsApp/WhatsApp Web 看到麦克风语音气泡；只有极老 WebView 不支持 WebAssembly/Worker 且网关未开转码时，才会回退普通音频并提示。旧语音消息如果是可播放的 WebM 也会显示播放器；损坏的仍显示文件卡。
    红线：**语音容器必须由真实字节决定，不能信客户端类型**；**本机能产出 WhatsApp 需要的 Ogg/Opus 时不要多绕一次网关**；**ptt 不能只凭 mimetype 判断**（provider 已改为显式参数）。
    验证：服务端 **247/247**（新增：本机 Ogg/Opus 跳过转码、Ogg 但没有 OpusHead 不发 ptt、WebM 仍转码/回退普通音频），浏览器 **106/106**（录音上传文件名为 `voice-…ogg`），冒烟通过。 APK 0.9.81 / code 130；包内 18 个网页文件（含 `encoderWorker.min.js`）与 `web/dist` 一致，根 APK SHA-256：`39847D0CB32A33B27D114B99CB902400CB59178E033DA0F6F91E5249237A2B5F`。
117. **语音发送显示成功，但对方 WhatsApp 收不到/一直显示「等待此消息」**（0.9.82）：
    ① **根因**：WhatsApp 的 PTT 语音气泡要求 `audioMessage.mimetype` 精确为 **`audio/ogg; codecs=opus`**。网关对只写 `audio/ogg` 的请求照样返回 201（受理≠送达），但 WhatsApp 收到后无法把它当语音处理，接收端表现为收不到、空白或「Waiting for this message. This may take a while.」。同类网关（go-whatsapp-web-multidevice issue #501）的修复也是这一点：把 PTT 的 MIME 从 `audio/ogg` 改成 `audio/ogg; codecs=opus` 后立刻可收。
    ② **我们的问题**：0.9.81 本机 `opus-recorder` 产出的确实是标准 Ogg/Opus，但服务端把 `sendMime` 设成了 `audio/ogg`（不带 codecs 参数），正好踩中该要求；网关转码路径通常返回带 codecs 的字符串，但也没有强制校验。
    ③ **修复**：`sendMediaMessage` 在最终确定 `voiceNote=true` 时统一把 `sendMime` 规范为 `audio/ogg; codecs=opus`，并确保文件名为 `.ogg`；非 PTT 普通音频仍按真实容器发送。PTT 仍然只对 `OggS` + `OpusHead` 的真实 Ogg/Opus 置 true。
    ④ **排查提示**：如果升级后仍收不到，查看接收端是否出现「等待此消息」；这代表 WhatsApp 已收到消息但媒体不可用，通常是 MIME/编码问题。也确认 OpenWA 版本 >= v0.7.17（`ptt` 支持）；可用 `curl -s http://127.0.0.1:12785/api/sessions/<id>/media/convert -H 'X-API-Key: …'` 检查网关能力。
    红线：**PTT 的 mimetype 必须带 `codecs=opus`**；**网关 201 只代表受理，不代表送达**；**语音容器和 MIME 必须同时正确**。
    验证：服务端 **247/247**（本机 Ogg/Opus 与无转码 Ogg 两条路径均断言发送体为 `audio/ogg; codecs=opus` 且 `ptt:true`），浏览器 106/106，冒烟通过。 APK 0.9.82 / code 131；包内 18 个网页文件与 `web/dist` 一致，根 APK SHA-256：`E4F119CA3B9489F43DD29B464E80E94F9A30900C28E37359F3D9306690C37A48`。
118. **语音对方收到了但显示下载箭头/无法正常播放**（0.9.83）：
    ① **实测**：用无头浏览器 + 假麦克风录一段，拦截上传的 Blob 解析 Ogg 页：OpusHead 的输入采样率是 **44100 Hz**（浏览器麦克风默认 44.1k，`encoderSampleRate: 48000` 只影响编码器目标，不改变采集约束），OpusTags vendor 是 `RecorderJS`；Chrome/Chromium 能正常播放（duration 1.24s），但 WhatsApp 对语音容器/采样率/vendor 较严格（OpenClaw #144507：16k + vendor WhatsApp 才能在所有手机播放；Baileys #2648：iOS 还需要 code 3 分包），会出现「能收到、气泡有波形、但没有时长/播放不了」。
    ② **修复**：`getUserMedia` 与 `opus-recorder` 的 `mediaTrackConstraints` 都加上 `sampleRate: 48000, channelCount: 1`（失败仍降级）；`sendMediaMessage` 只要网关转码可用就**总是**先调用 `POST /sessions/:id/media/convert/voice`（不再因为本机是 Ogg 就跳过），用 OpenWA 官方 ffmpeg 产物（mono、48 kHz、Opus、带时长/波形）发送；转码不可用时才回退本机 Ogg（此时 OpusHead 已是 48k）。
    ③ **下一步（如果还有个别手机/客户端播不了）**：需要把 OpusHead 输入采样率改成 16000、OpusTags vendor 改为 `WhatsApp`，并按 Baileys #2648 把 Opus 包重新分包为 code 3（主要影响 iOS WhatsApp）；当前先按 OpenWA 官方转码路径验证。
    红线：**语音录音的采集采样率必须显式约束**；**网关转码可用时优先用官方的 ffmpeg 产物，不要信任浏览器编码结果**。
    验证：服务端 **247/247**（Ogg/Opus 录音在开启转码时断言走转换、发送体 `audio/ogg; codecs=opus` + `ptt:true`），浏览器 **106/106**（录音上传 `.ogg`）。 APK 0.9.83 / code 132；包内 18 个网页文件与 `web/dist` 一致，根 APK SHA-256：`B9564476AFBDCCA458AB1433203CD23A64162DC965C34EB43FE3B8C821DC2724`。
119. **语音能收到但对方提示「音频文件出现问题，因此此音频无法播放」**（0.9.84）：
    ① **根因（已由多个项目实测确认）**：WhatsApp 原生语音 = Ogg/Opus、单声道、**16 kHz 输入采样率**，且 `OpusTags` vendor 必须是 **`WhatsApp`**（无注释）。OpenWA 网关的 ffmpeg 转码输出是 48 kHz + vendor `Lavf…`（OpenWA `ffmpeg.ts` 的 `voiceEncodeArgs` 写死 48000）；本机 opus-recorder 输出 44.1 kHz + vendor `RecorderJS`。这两类文件 Chrome/ffmpeg 都能播，但 WhatsApp 客户端会判成损坏/无法播放（OpenClaw PR #144507 的真实设备 A/B：48k+Lavf ❌、16k+Lavf ❌、16k+WhatsApp ✅；Baileys #2648 进一步指出 iOS 还要求 Opus TOC code 3 分包）。
    ② **修复**：新增 `server/src/voice-normalize.ts`：`normalizeVoiceForWhatsApp()` 用本机 ffmpeg（`FFMPEG_PATH`/`/usr/bin/ffmpeg`/PATH，30 秒超时）把任意录音转成 `libopus 24k -ar 16000 -ac 1 -application voip` 的 Ogg，然后 `patchOggOpusForWhatsApp()` 解析 Ogg 页：把 OpusHead 的输入采样率写成 16000，把 OpusTags 页重写为 vendor=`WhatsApp`、comments=0（并同步 lacing/序号/CRC-32），其余音频页原样保留。转换失败/无 ffmpeg 时依次回退：OpenWA 网关 `/media/convert/voice` → 原始真实 Ogg/Opus → 普通音频。
    ③ **为什么本地做**：用户已在同一台服务器装了 ffmpeg；网关的转码参数固定 48 kHz，无法通过 API 调整到 16 kHz/vendor，所以必须在发送前本地规范化。
    ④ **如果个别 iPhone 仍拒绝**：下一步在 `voice-normalize.ts` 的 Ogg 层做 Opus code-3 重分包（合并同 config 的 code-0 帧为多帧包，重算 granule/CRC），目前先验证 16k+vendor 方案（覆盖 Android/Web/桌面）。
    红线：**WhatsApp PTT 不只是 mimetype 正确，容器内部采样率与 vendor 也要匹配原生**；**网关返回的转码结果不能默认当作最终兼容品**；**修改 Ogg 页后必须重算 CRC 与页码**。
    验证：服务端 **248/248**（新增：Ogg/Opus 页重写测试——OpusHead 16000、OpusTags vendor WhatsApp、0 注释），浏览器 106/106，冒烟通过。 APK 0.9.84 / code 133；包内 18 个网页文件与 `web/dist` 一致，根 APK SHA-256：`61819CC08E9BCDFFBAE8582A477C628C29256D8A855EAD7EF9201E4EBCB7B116`。
120. **手机 APK 语音正常，电脑浏览器仍不行；发出的语音气泡下多一行「语音」**（0.9.85）：
    ① **电脑端根因**：`opus-recorder` 的编码器 worker 用 WebAssembly；服务端 CSP 为 `script-src 'self'`，Chromium 在 CSP 下禁止编译 WebAssembly（需要 `'wasm-unsafe-eval'`）。手机 APK 加载本地资源不经过服务端 CSP，因此正常；电脑浏览器里 worker 起不来，`Recorder.start()` 的 Promise 永不用 resolve，点击麦克风后界面停在等待、没有任何提示。0.9.85：CSP 改为 `script-src 'self' 'wasm-unsafe-eval'`；`rec.start()` 与 4 秒超时赛跑，超时/失败释放半启动的编码器并降级到 MediaRecorder（服务端 `normalizeVoiceForWhatsApp` 同样会转成 16k+WhatsApp vendor 的 Ogg/Opus）。新增带生产 CSP 的浏览器回归测试，断言在 CSP 下仍上传 `.ogg`。
    ② **验证补强**：用 ffmpeg-static 在本地实际生成 `libopus -ar 16000 -ac 1` 的 Ogg，经 `patchOggOpusForWhatsApp` 重写后再用 Edge `<audio>` 元数据加载——原文件与改写文件都能播放（duration 1.17s），确认改写不会破坏浏览器解码。
    ③ **气泡下方「语音」文字**：0.9.78–0.9.84 发送语音时把 `messages.text` 写成裸 `语音`，前端 `placeholderText` 只认 `[xxx]` 形式，于是把它当 caption 渲染在播放器下面。现在发送时改存 `placeholderForType(kind)`（`[语音]`），前端对音频类型里旧的裸 `语音`/`语音消息` 也按占位符隐藏。
    红线：**CSP 限制 WebAssembly 时必须显式加 `'wasm-unsafe-eval'`，并给异步启动加超时兜底**；**语音没有 caption，text 必须存占位符格式**。
    验证：服务端 **248/248**，浏览器 **107/107**（新增：生产 CSP 下录音仍成功并输出 `.ogg`），冒烟通过。 APK 0.9.85 / code 134；包内 18 个网页文件与 `web/dist` 一致，根 APK SHA-256：`6644C203515D175D9AB1DDBC7769B579E3BAFC206C52873ECEFC900A9346555F`。
121. **输入框翻译选「跟随对方」仍然翻成英语（没有抓到对方语言）**（0.9.86）：
    ① **根因**：`contacts.language` 在创建时写死默认 `'en'`，整个系统没有任何地方从客户消息里识别并更新它；`Chat.tsx` 的 `draftTarget()` 直接取 `conversation.contact.language || 'en'`，所以「跟随对方」永远等于英语（普通自动模式里中文草稿也受影响）。
    ② **修复**：
       - 数据库：`contacts` 新增 `language_source`（默认 `auto`；迁移时把已有非 `en` 的语言标记 `manual`，避免覆盖人工设置）与 `language_checked_at`（AI 识别节流用，24 小时）。
       - `server/src/translation.ts`：新增 `detectLanguageByScript()`（按文字脚本判断 ja/ko/zh/ar/ru/hi/th/he/el，拉丁字母返回 null）、`normalizeLanguageCode()`（ISO 639-1 别名归一）、`detectLanguageByAi()`（用已配置的翻译 AI 发极短识别提示，只回两字母代码，走后台 AI 并发槽）。
       - `server/src/service.ts`：`detectContactLanguage(contactId, { text, force })`：优先用传入的新消息，否则取最近 12 条客户入站文本；脚本可判定的立即写回；拉丁语言在 24 小时内至多问一次 AI（`force` 除外）；只更新 `language_source='auto'` 的联系人，更新后广播 `conversation.updated`。webhook 实时入站（`ingest(..., { detectLanguage: true })`，仅在一对一且非 silent/history 的 text 消息）自动触发。
       - `server/src/routes.ts`：新增 `POST /api/conversations/:id/detect-language`（`{force}` 可选）；`PATCH /conversations/:id` 改语言时标记 `manual`，切到 `draftLang='contact'` 时触发一次非强制识别。
       - `web/src/components/Chat.tsx`：两个草稿语言下拉统一走 `changeDraftLang()`——选「跟随对方」后调用 detect-language（force=true），更新当前会话联系人语言并 toast「已设为跟随对方（葡萄牙语）」；打开已设为 follow-contact/auto 且语言仍为 `en` 的旧会话时自动补识别一次；`doTranslate()` 在 `contact` 且语言为 `en` 时也先确认再翻译。
    ③ **限制/注意**：AI 识别依赖已配置的翻译 AI；未配置时只能识别非拉丁脚本。群聊不推断语言（维持原行为）。手动在联系人资料选择语言后永久生效，自动识别不会覆盖。
    红线：**联系人语言不能当作静态字段**——「跟随对方」必须基于真实消息内容推断并缓存；**自动推断必须与人工设置分开**（`language_source`）；**AI 推断必须有时间节流**，不能每条消息都多打一次模型。
    验证：服务端 **221/221**（新增 4 项：阿拉伯文脚本直接识别不调 AI、拉丁文由 AI 识别并 24h 缓存、手动语言不被覆盖、实时入站消息自动更新语言），浏览器 **108/108**（新增：选「跟随对方」触发检测、提示葡萄牙语、随后翻译请求的 target=pt），翻译性能回归 31/31，冒烟通过。 APK 0.9.86 / code 135；包内 18 个网页文件与 `web/dist` 一致，根 APK SHA-256：`4CFB5DBA3F801C54612183FDD8777585BE90609BC664E91B7121813091ED466E`。
122. **手机发完消息，对话框显示已发送，但会话列表仍显示对方最后一条，约 1 分钟才更新（电脑正常）**（0.9.87）：
    ① **不是网络慢**，是列表预览的更新链路依赖 WebSocket：`Chat` 发送时 App 的 `onSent()` 只把气泡放进消息数组并 `debouncedRefreshList()`（400ms 后拉列表，此时网关还没返回，列表里仍是旧消息），真正把新消息写进列表要等服务器广播 `message.new` → `conversation.updated` → 再拉列表。电脑浏览器 WS 一直在线所以秒更新；手机 APK 切后台/锁屏时 WebView 的 WS 被系统挂起，回到前台后旧 socket 处于半开状态，要等服务端心跳超时（约 60 秒）才 `onclose` 触发重连，这期间 `message.new` 收不到，所以列表停在旧消息一分钟。
    ② **修复（App.tsx）**：新增 `updateConversationPreview(message)`——按会话 id 把 `lastMessage`（text/translation/direction/createdAt）、`lastMessageAt` 直接写进 `conversations` 并移到自己分组（置顶/非置顶）最前。调用点：`onSent`（乐观）、`onReplaceMessage`（HTTP 确认）、WS `message.new`；`onReplaceMessage` 之后仍 `debouncedRefreshList()` 与服务端对齐；`onDiscardMessage` 失败时重新拉列表恢复真实预览。WS 的 `visibilitychange` / `focus` / `pageshow` 事件触发时立即刷新会话列表，socket 非 OPEN 时清除重试定时器马上重连。
    ③ **为什么不在服务端修**：服务端发送时已经同时广播 `message.new` 与 `conversation.updated`，数据没问题；问题是手机端收不到实时帧的窗口期。**用户可感知的状态必须本地乐观更新，网络只负责确认**（同 0.9.71 的未读/静音）。
    红线：**会话列表的最新消息/未读/排序不能只依赖 WebSocket 回推**；**发送链路要有乐观预览+确认对齐+失败回滚三态**；**手机回前台必须立即刷新并检查长连接是否半开**。
    验证：浏览器 **110/110**（新增：挂起服务器响应时乐观预览已更新、确认后及列表刷新后仍保留最新消息；fixture 的会话列表改为从消息表派生最新预览，更贴近真实服务端），冒烟通过。 APK 0.9.87 / code 136；包内 18 个网页文件与 `web/dist` 一致，根 APK SHA-256：`3D990613A4B6FC51E7D56582401DAC282E7D025C83D86EFA5FEE4F1CE49368D4`。

123. **表情面板的分类按钮显示不全、切换分类后表情被截断（手机和电脑都有）**（0.9.87）：
    ① **现象与根因**：截图与无头浏览器实测发现 `.emoji-tabs` 宽度 411px 超过了 380px 的面板（`overflow-x:auto` 又把滚动条隐藏），最后几个分类被裁掉；同时它是列向 flex 容器（`.emoji-pop`）里没有 `flex:none` 的子项，被内部 608px 高的滚动网格挤压到只剩几像素高，只露出半截图标。切分类时主网格 `.emoji-grid.tall` 还保留上一个分类的 `scrollTop`，新分类看起来像缺了前面几行。
    ② **修复**：`.emoji-tabs` 设 `flex:none; flex-wrap:wrap; overflow:visible`（分类按钮缩小内边距，11 个分类按钮在 380px 桌面一行、390px 手机两行，全部可见）；`.emoji-head/.emoji-cat-label/.emoji-hint` 也加 `flex:none`；「最近使用」网格加 `.recent` 类固定 `max-height:88px` 不再和主网格平分高度；主网格 `.emoji-grid.tall` 保持 `flex:1 1 auto; min-height:0; overflow-y:auto`；`EmojiPicker.tsx` 给主网格加 `ref`，`category/query/open` 变化时 `scrollTop = 0`。
    红线：**横向可滚动的分类条不能隐藏在无滚动条的裁切容器里**；**flex 列布局中固定区域必须 `flex:none`**；**切换列表数据源要重置滚动位置**。
    验证：浏览器回归断言桌面 1280 与手机 390 视口下 11 个分类按钮均在面板内且高度正常、行宽不溢出、滚动后切换分类 `scrollTop` 回到 0、网格高度可用；APK 包内 18 个网页文件与 `web/dist` 一致。
124. **表情回应（reaction）被下一条气泡覆盖/多人回应互相覆盖（群聊明显，单聊同样存在）**（0.9.88）：
    ① **视觉覆盖**：`.bubble-reaction` 用 `position:absolute; bottom:-11px` 悬在气泡底边之外，但 `.msg-row` 从未给这 11px 留出空间；下一条 `.msg-row` 紧贴着渲染，其气泡背景直接盖住上一条的回应徽章。群聊因为 `grouped` 行距更紧（`margin-top:-1px`）最容易看到；单聊连续短消息、图片/文件无 caption 气泡同样会被盖住。**修复**：带回应时消息行加 `.has-reaction` 类，`margin-bottom:15px`（`.grouped` 16px），徽章 `z-index:3`；`.bubble.type-image.no-caption > .bubble-reaction` 的 -10px 同样被覆盖。
    ② **数据覆盖**：`messages` 只有一个 `reaction TEXT` 列，`message.reaction` webhook 直接 `UPDATE messages SET reaction = ?`；群里第 2 个人回应就把第 1 个人的覆盖掉（单聊里己方和对方同时回应也一样）。**修复**：新增 `reactions_json`（`{ senderId: emoji }`），`service.ts` 提供 `parseReactionsJson()`/`reactionSummary()`（`reaction` 列写去重后的 emoji 汇总，兼容旧读取方），`messageDto` 输出 `reactions: [{senderId, emoji}]`（旧数据回退到 `reaction`）。webhook 同时支持 OpenWA 的两种载荷：带 `reactions` 全量快照（整表替换）或 `senderId + reaction` 单个变更（只改该发送者这一项，`reaction:''` 即移除）；群聊按 `senderId` 做 key，单聊里与联系人 `wa_id/lid` 不匹配的 senderId 视为己方账号归到 `me`（`reactToMessage` 本地回应也写 `me`），不会出现重复条目。前端 `MessageList` 按 emoji 聚合：相同表情显示数量（👍2），不同表情并排成多个 chip。
    红线：**悬浮在气泡外的装饰元素必须让所在行预留空间，并加 z-index**；**表情回应是多人多值数据，不能用单个字段覆盖**；**兼容旧 `reaction` 列的读出方**。
    验证：服务端 **223/223**（新增 2 项：群聊 webhook 两位成员分别回应后 `reactions_json` 两项共存、移除一位不影响另一位、快照整表替换；单聊客户与己方账号回应共存且己方归 `me`），浏览器 **111/111**（新增：三人回应渲染为 `👍2` + `❤️` 两个 chip，带回应行有 ≥14px 底部留白，下一条气泡顶部不低于徽章底部），翻译性能 31/31，冒烟通过。 APK 0.9.88 / code 137；包内 18 个网页文件与 `web/dist` 一致，根 APK SHA-256：`0C4BA98317502D42A0FAE9FF228BF3D0F464A2619BD10BCC4FF594D22740B88A`。
125. **网关诊断看不到残留会话、Webhook 无法测试/清理、死信无法重投、转码是否可用只能靠试**（0.9.89）：
    ① **背景**：OpenWA REST 规范共 209 个端点，客服台此前接入 125 个。逐项比对后，真正影响日常运维的缺口是：归档账号只 `logout` 不删除网关会话（`GET /sessions` / `DELETE /sessions/:id` 未接入），网关上 disconnected 旧会话越积越多；Webhook 只能注册/修改，不能测试或删除；投递失败（死信）没有查看和重投入口；网关转码是否可用只能发一条语音试。
    ② **新增**（`server/src/providers/openwa.ts`、`service.ts`、`routes.ts`；UI 在 `web/src/components/Settings.tsx` 的连接诊断面板）：
       - **网关会话**（`GET /api/accounts/:id/diagnostics` 内嵌 `GET /sessions`）：列出全部会话并标记「当前」。非当前会话可删除（`DELETE /api/accounts/:id/gateway-sessions/:sessionId` → 网关 `DELETE /sessions/:id`）；后端拒绝删除当前会话。
       - **暂停会话**（`POST /api/accounts/:id/stop` → 网关 `POST /sessions/:id/stop`）：停止引擎但**保留配对**，账号状态置 `disconnected`；之后点「连接」即可恢复，不需要重新扫码（与 `logout` 解绑设备不同）。
       - **Webhook 测试/删除**：`POST /api/accounts/:id/webhooks/:hookId/test` → 网关 `POST /sessions/:id/webhooks/:id/test`（返回 `{success,statusCode}`）；`DELETE /api/accounts/:id/webhooks/:hookId` → 网关 `DELETE /sessions/:id/webhooks/:id`。删除本客服台注册的 hook 会停止收消息，UI 有明确二次确认。
       - **死信查看/重投**：`GET /api/accounts/:id/webhook-failures` → 网关 `GET /webhooks/delivery-failures?sessionId=…`；`POST /api/accounts/:id/webhook-failures/redrive` → 网关 `POST /webhooks/delivery-failures/redrive`。需要网关 **ADMIN** 密钥（普通密钥 403），且只有 `WEBHOOK_FAILURE_PAYLOAD_RETENTION_HOURS > 0`（默认 0 不保留内容）时 `replayable` 才为真。
       - **转码可用性**：诊断里调用 `GET /sessions/:id/media/convert` 显示 `available`（语音发送已由本机规范化，不依赖它）。
       - **永久删除归档备份**（`purgeArchivedAccount`）：本地数据清理后 best-effort 删除该账号的网关会话；归档本身仍保留会话（可恢复）。
    ③ **权限**：删除网关会话/删除 Webhook/读取与重投死信仅管理员；员工可查看诊断、测试 Webhook、暂停自己的会话（与 force-kill 同级）。
    ④ **未接入的其余接口**：插件/MCP/集成入口/ingress、网关自身 auth 与 API Key、infra/health/metrics/stats/settings/audit、会话 config/proxy、官方模板 CRUD、网关自动回复规则、live history（仅 whatsapp-web.js，Baileys 501）等，全部记录在 `docs/OPENWA-API-GAPS.md`，并逐项标注是否值得接入。
    红线：**删除网关资源必须有确认，并保护当前账号正在使用的会话**；**诊断只读，修复动作必须是单独按钮**；**API Key 永远不回显**。
    验证：服务端 **227/227**（新增 4 项：诊断列出会话/Webhook/转码、孤儿会话可删而当前会话被拒、stop 保留配对并置离线、Webhook 测试/删除与死信重投），翻译性能 31/31，浏览器 **112/112**（新增：诊断面板删除孤儿会话、测试 Webhook、加载并重投死信、暂停会话），冒烟通过。 APK 0.9.89 / code 138；包内 18 个网页文件与 `web/dist` 一致，根 APK SHA-256：`1779A805D5B59F2147902F85E290EF478FD4E1D6D841292202765D6283E0459F`。
126. **动态（Status）发送不出去、资料页不像 WhatsApp**（0.9.90）：
    ① **动态根因**（对照 §6.4.7 逐条核对）：
       - **收件人**：Baileys 引擎必须带 `recipients`（缺失即 `400 recipients is required`）。旧代码只把 `@c.us/@lid` 原样过滤：`@s.whatsapp.net`、`123:3@…` 设备后缀、裸号码全被丢掉；且只有联系人为空才读聊天列表。已改为「联系人 ∪ 聊天」并统一 `normalizeChatId` 归一化，过滤群/广播/频道，截断 DTO 上限 256。
       - **不存在的重试接口**：第 3 次尝试打的是 `POST /sessions/:id/status`，规范只有 `send-text/image/video/voice`，必然 404 并盖住真实错误。已删除；最终报错只显示第一条真实错误，并把 session id 遮成 `…`。
       - **语音动态**：规范明确两个引擎都不转码，语音动态必须是 Ogg/Opus。现在先嗅探 `OggS + OpusHead`，否则先调 `POST /media/convert/voice`，转码不可用才回退原文件。
       - **长度**：文字 4096、媒体说明 1024，前端 `maxLength` + 计数，后端截断兜底。
    ② **复查修复的 4 点**：
       - `@lid` 与 `@c.us` 不再按数字去重：两者是不同命名空间，相同数字不代表同一个人；现在只去重完整 id。
       - 同一联系人同时有 LID 和手机号时只保留手机号形式（LID 收件人在规范里是 best-effort），LID-only 联系人仍保留 LID。
       - 语音动态的说明输入框禁用并显示「语音动态不带说明文字」（服务端本来就会丢弃）。
       - 语音转码失败不再静默：`console.warn` 记录遮掉 session id 的错误，同时仍回退原文件。
    ③ **资料页改版**（`Chat.tsx` / `Features.tsx` / `styles.css`）：联系人/群信息面板头部操作改成 WhatsApp Web 风格的绿色圆形按钮组（复制号码/刷新资料/话术）；「关于」（个人）与「群描述」（群组，含创建时间与创建者）独立成区；媒体/星标/静音/限时消息之间加灰色分区带，设置项改为「图标圆圈 + 名称 + 右侧数值/开关」；「我的资料」改为居中大头像（相机角标，点按更换）+ 昵称/签名表单。所有原有入口与保存逻辑不变。
    红线：**`@lid` 与 `@c.us` 绝不能用数字互相合并**；**只调用规范里存在的网关路径**；**语音动态必须先转成 Ogg/Opus**；**错误信息要暴露网关的第一条真实错误**。
    验证：服务端 **228/228**（新增：收件人归一化/命名空间不合并/同一联系人只留手机号形式，群 id 被排除），翻译性能 31/31，浏览器 **112/112**，冒烟通过。 APK 0.9.90 / code 139；包内 18 个网页文件与 `web/dist` 一致，根 APK SHA-256：`FC1E44E3A334AA870E473AAF2F644A8FD267FE8AD63A2392DC1E5583817C38F7`。
127. **商品目录选联系人必失败、商品超过一页缺失、默认密钥可登录、撤销的头像 token 仍有效、CORS 反射任意来源、相册超时重发、状态详情死接口、弹窗无 aria**（0.9.91）：
    ① **商品目录**：OpenWA 只有本账号目录（`GET /catalog`、`/catalog/products`、`/catalog/products/:id`），没有查看其他商家目录的接口。前端删除了「查看谁的商品目录」选择器；provider 收到 `chatId` 时直接给出明确错误；商品列表按 `page/limit` 翻页直到 `pagination.totalPages`（原来只取第一页 100 条）；商品详情路由改为直接 `GET /catalog/products/:id`（原来拉全表本地 `find`，超过一页就返回 null）。
    ② **默认密钥**：默认 `ACCESS_KEY=dev-key`、`TOKEN_SECRET=wa-crm-local-secret-change-me`。现在 `HOST` 不是回环地址（公网/`0.0.0.0`）且仍是默认值时**拒绝启动**并打印原因；`127.0.0.1`/`localhost` 开发不受影响。
    ③ **头像代理**：鉴权从 `verifyToken` 改为 `authContext`，已撤销的会话（员工被删除/解绑）不能再通过 `/api/avatar?token=` 拉取头像。
    ④ **CORS**：`origin: true`（反射任意 Origin）改为白名单：同源（无 Origin 头）、`https://localhost`、`capacitor://localhost`、`ionic://localhost`、`http(s)://localhost|127.0.0.1`（任意端口，开发）以及 `CORS_ORIGINS` 环境变量。
    ⑤ **相册**：发送超时提高到 180 秒并使用 `Idempotency-Key`（`postSend`），本地先校验 2–30 张。规范明确警告相册常超过客户端 30 秒超时，重试会重复发送整套。
    ⑥ **删除 `GET /api/status/:id`**：网关该参数是联系人 id、返回该联系人的全部动态，本地却传完整 status id，且前端从未调用。已删除路由与 `service.getStatusDetail`。
    ⑦ **Sheet 可访问性**：容器增加 `role="dialog"`、`aria-modal="true"`、`aria-label`、`tabIndex=-1`；打开时聚焦面板，关闭时把焦点还给触发元素。
    **仍未处理（记录在案）**：头像/动态媒体 URL 里的 30 天 token（#5）、`localStorage` 存 token（#7）、WebSocket 正常时仍 6 秒轮询（#10）、长聊天虚拟滚动（#11）、同步进度重启丢失（#12）、语音动态转码不可用仍发原文件（#14）、Cloud API 适配器残缺（#15）——属于设计级/大范围改动或已知取舍，需要单独排期。
    验证：服务端 **231/231**（新增：目录翻两页拿到 3 件商品、详情直查、联系人目录被明确拒绝、相册 <2 张不访问网关、撤销 token 拉头像 401），浏览器 **112/112**，翻译性能 31/31，冒烟通过（新增 CORS 断言：`evil.example` 不反射、`https://localhost` 允许）。 APK 0.9.91 / code 140；包内 18 个网页文件与 `web/dist` 一致，根 APK SHA-256：`13B2D56BEF33EB1F6E82E9A284E8F69DEC5A835FAFF505A17071FF57D0565CEC`。
128. **境内访问延迟大（已有域名+SSL 仍慢）**（0.9.92）：
    ① **定性**：服务器在腾讯云国际站、境内直连跨境，瓶颈是线路（晚高峰国际段拥塞、三网回程质量不一）与单请求多次往返，不是带宽、不是 TLS 本身。HTTPS 已解决明文干扰（见下「v0.9.40 补充」），但解决不了跨境时延/丢包。先测再优化：境内三网分别 `curl -w` 看 DNS/TCP/TLS/TTFB/下载分段与晚高峰 `mtr` 丢包，区分是解析慢、握手慢还是回程丢包。
    ② **本次代码侧已落地**：静态服务对 Vite 哈希资源（`/assets/*`）加 `Cache-Control: public, max-age=31536000, immutable`（此前只有 index.html 的 no-store，每次回访都回源校验；注意 @fastify/static 会在 setHeaders 之后写自己的 Cache-Control，必须传 `cacheControl:false` 才不被覆盖）。压缩优选 Brotli：API 响应由 onSend 钩子现压，但静态文件是流式发送、钩子根本压不到——改为构建时生成 `.gz/.br` 同名文件（`web/scripts/compress-dist.mjs`，已挂进 `npm run build`），服务端开 `preCompressed:true` 直接发文件；实测 app.js 503KB → gz 157KB / br 142KB。nginx 示例补 TLS 会话复用（`ssl_session_cache shared:SSL:10m`、1 天）与 HSTS。
    ③ **服务器侧（不改代码）**：DNS 从 Cloudflare 免费解析换 DNSPod（TTL 60s，境内解析 10-20ms 级，CF 免费 DNS 境内经常 100ms+ 且不稳定）；内核开 BBR（`sysctl -w net.ipv4.tcp_congestion_control=bbr`，跨境丢包环境收益明显）；确认 nginx 实际在跑 HTTP/2（`curl -I https://域名/health` 看 `http/2`）。
    ④ **线路侧（花钱见效，按序）**：腾讯云 EdgeOne 全球加速（免备案，TLS 在就近边缘终止、回源走优化骨干，哈希静态资源边缘强缓存）先灰度验证；或换香港 CN2 GIA/精品 BGP 机型（晚高峰差距最大）；有 ICP 备案条件时再考虑大陆轻量机做前置反代中转（TLS 在境内终止 + 与源站常驻 keepalive 长连接）。注意 OpenWA（Baileys）要连 WhatsApp，整站搬回大陆不可行——搬的只能是前置/加速层。
    ⑤ **仍未做（需单独排期）**：WebSocket 正常时停掉 6 秒轮询 —— **0.9.93 已处理，见本目录条目 129**（不再用 `readyState` 判活，轮询改为游标增量）；大视频走服务器中转下载（双程跨境，保可靠性优先于速度）。
    红线：**不要为了提速关掉上游校验/把 API 走明文 HTTP**；**静态资源长缓存只给哈希文件名**，index.html 与根目录文件（worker/icon/manifest）不吃 immutable。
129. **0.9.92 之后整体变慢：通知到了但未读角标与列表慢、消息不秒加载、电脑发的消息手机十几秒才显示、置顶会话闪一下又还原**（0.9.93）：
    ① **根因（半开 socket 被当真）**：0.9.92 为省流量把打开会话的 6 秒轮询在 `ws.readyState === OPEN` 时降成 30 秒兜底。手机 WebView 切后台/换网后 socket 经常是**半开**的——`readyState` 仍报 `OPEN`，实际早已不收帧，于是每条新消息都要等 30 秒后的兜底轮询，正好对上「十几秒才显示」。红线：**不能用 `readyState` 判定连接可用**，只能按「最后一帧时间」判活（配合服务端应用层 pong）。
    ② **轮询改游标**：打开会话恢复 4 秒一次，但请求带 `?after=&afterId=` 只取新增（几百字节，不再每次重下 120 条）；服务端新增 `GET /api/conversations/:id/messages?after=&afterId=&limit=`，按 `(created_at, id)` 升序、上限 500——同一毫秒内多条消息靠 id 续读，不重不漏；另外每 12 秒拉一页对账，编辑/撤回/回应的更新仍能生效。
    ③ **探活与重连**：`/ws` 对 `{type:'ping'}` 回 `{type:'pong'}`；客户端 15 秒发一次 ping，40 秒没收到任何帧就主动关闭重连；回到前台或网络恢复时若 20 秒无帧立即重建（不等 ping 超时）。
    ④ **未读与预览**：原来 `message.new` 只更新预览不加未读，角标必须等全量列表回来——弱网下就是「通知到了、角标不动」。现在本地立即 +1 并更新预览；正在看的会话 1.2 秒后补发 `POST /conversations/:id/read`，边看边涨的情况也不会出现；`conversation.updated` 直接套用整行快照（另一台设备已读能立刻清角标）；列表刷新撞上在飞请求时补发一次，避免事件被旧响应吞掉。
    ⑤ **置顶闪烁**：`updateConversationPreview` 原来把置顶会话插到「置顶块末尾」，而服务端排序是 `pinned DESC, last_message_at DESC`，于是先跳错位、下一次列表刷新又拉回。现在客户端统一 `sortConversations`，与服务端同序；`applyConversationUpdate` 也走同一排序。
    验证：服务端 **237/237**（新增 `scripts/message-poll-cursor-regression.test.mjs`：游标边界同毫秒按 id、不重复不含游标行、空游标、上限 500），浏览器 **115/115**（把「30 秒兜底」用例换成「游标轮询几秒内出消息」「列表请求被 hold 时角标与预览立即出现」「两条置顶会话收到新消息后仍保持置顶在前」），翻译性能 31/31，冒烟通过（新增 pong 与游标断言）。APK 0.9.93 / code 142。
130. **会话列表已显示最新消息，点进会话要 20–50 秒才加载 / 偶发「消息加载超时」；图片和文件加载很慢**（0.9.94）：
    ① **打开会话慢的根因（轮询重叠占满连接池）**：打开会话每 4 秒用 `setInterval` 轮询消息，但不等上一轮结束；跨境链路一卡，挂起请求（默认 90 秒超时）会一直堆在同一个 origin 的连接池里（Chromium 同源仅 6 条连接，HTTP/1.1 下还要与 WebSocket、头像/图片共用），最终点开会话的消息 GET 排在那些死等请求后面——列表的短请求早已返回所以预览是新的，聊天正文却 20–50 秒才出来或撞上 20 秒 abort 报「消息加载超时」。修复：`tick` 加单飞互斥（上一轮未结束不发下一拍），每轮 8 秒 AbortController 硬超时，切会话/卸载立即 abort；打开会话时先试 80 条（20 秒），超时自动改用 40 条（15 秒）再试一次，文案区分「网络较慢，消息加载超时」。红线：**轮询必须单飞互斥并带单次超时**，不能靠 setInterval 叠请求。
    ② **图片气泡改走 960 px 预览**：气泡原请求 `GET /api/messages/:id/media` 下载 1–3 MB 原图。现在气泡请求 `?preview=1`，服务端 `getMessageMediaPreview` 从 `media-cache` 的本地副本用本机 ffmpeg（与语音转码同一个二进制）生成 JPEG，最长边 960 px、`-q:v 6`、并发 2、12 秒超时，落盘 `media-preview/<id>.jpg`；实测 1600×1200 PNG 3.48 MB → 75 KB / 124 ms，3000×2000 9.41 MB → 99 KB / 278 ms。点开放大先立即显示内存中的预览并后台下载原图，`previewOnly` 期间禁用「打开/保存」按钮，原图到齐才允许保存（不会把预览当原图存给客户）；ffmpeg 缺失、解码失败或非图片类型一律回退返回原图（`X-Media-Preview: 0`），绝不比旧版少给媒体。所有媒体响应带 `Cache-Control: private, max-age=2592000, immutable` 与 ETag（消息 id + 前 64 KB + 长度）；APK 仍排除 `.br/.gz` 预压缩副本。
    ③ **为什么中国网络下图片/文件慢**：媒体由服务器从 WhatsApp CDN 首次回源并经跨境链路中转（实测 RTT ~180 ms、丢包时吞吐只有几十 KB/s），所以体积大比延迟更致命；本次压缩让首屏图片流量从数十 MB 降到几百 KB 量级。仍受物理链路与体积影响的只剩用户主动点击的视频/大文件；要进一步提速属于线路投入：腾讯云 EdgeOne 全球加速或香港精品 BGP 中转（见条目 128 ④），或媒体独立对象存储/CDN（需额外服务与费用，未做）。
    验证：服务端 15 组 **243 项中 242 通过、1 项跳过**（新增 `scripts/media-preview-regression.test.mjs` 6 项：本地副本出预览且 immutable+ETag、ffmpeg 生成 JPEG 且小于原图 1/4、二次命中缓存、文档不经过图像管线、原图路径字节不变、未知消息 404；本机未设 `FFMPEG_PATH` 时跳过 ffmpeg 用例，指定本机 ffmpeg 复测 6/6 全过）；翻译性能 31/31；浏览器 **117/117**（新增：图片气泡只请求 `?preview=1` 不提前下原图，点开后先显示预览再加载原图，保存用已加载原图且不重复请求；挂起的轮询不会在 4 秒后叠发第二个请求，释放后恢复）；冒烟 `ok: true`。APK 0.9.94 / code 143；包内 18 个网页文件与 `web/dist` 逐字节一致、无 `.br/.gz`、签名证书仍为原 debug 证书；根 APK 大小 5,637,352 字节，SHA-256：`855A70A4DBFA1328EAF5BF5CBDF64C218E212243F4BC28A72FE63DFFC9D3045D`。
131. **不开 VPN 时手机收到消息仍然很慢**（0.9.95）：
    ① **根因（跨境直连 + 单通道假在线）**：聊天实时更新只靠一条 WebSocket。手机直连美西链路丢包/抖动时，TCP 往往不报 FIN/RST，连接表面仍 OPEN 但帧已停；旧版 WebView 要 15 秒 ping + 40 秒无帧（约 45 秒）才重连，安卓保活服务要 OkHttp 25 秒心跳（约 50 秒）才发现，重连退避又到 30 秒/15 秒，期间列表页与后台通知没有任何 HTTP 兜底；开 VPN 后隧道链路稳定所以快。代码侧要做到「socket 假在线也能在几秒内收到」。
    ② **服务端 `GET /api/activity?after=<row>&afterId=<id>&limit=…`**：返回入站新消息（`conversationId/accountId/contactName/isGroup/muted/message` DTO）和下一个 `cursor {row,id}`。游标用 SQLite 插入 rowid 而不是 `created_at`：离线/延迟消息时间戳可能很旧，按时间会漏；rowid 删除后可能复用，故条件为 `rowid > ? OR (rowid = ? AND id <> ?)`。首次不带 `after` 只返回当前 `max(rowid)` 且 `messages: []`，绝不把历史当通知回放；`limit` 上限 200；排除出站、`revoked` 与归档账号；员工强制只返回绑定账号，传别的 `accountId` 403（与 `/conversations` 一致）。`message.new` 广播顺带 `isGroup`，原生群通知可带发送者名。
    ③ **WebView**：同一实时 effect 内每 3 秒轮询 `/api/activity`（5 秒 `AbortSignal.timeout`），与 WebSocket 并行并交给同一个事件处理函数（预览/当前聊天/未读/通知全部复用），`seenRealtimeIds` 按消息 id 去重（WS 与轮询谁先到都只通知一次）。socket 改快：应用层 ping 5 秒、12 秒无帧直接丢弃旧 socket 开新连接、握手 8 秒超时、退避 1 s→8 s；`online` 与回到前台立即重建。socket 静默超 10 秒时随轮询顺带刷新会话列表，补上已读/静音/归档/翻译等非新消息变更。红线：**客户端通知必须去重**，否则 WS 与 HTTP 两条路会弹两次。
    ④ **安卓保活服务**：新增独立 `pollClient`（connect 6 s / read 6 s / call 8 s）每 4 秒异步轮询 `/api/activity`，与 WS 共用 `recentIds` 去重和同一个 `handleIncoming` 通知路径；OkHttp `pingInterval` 25→8 秒、`connectTimeout` 15→8 秒、重连退避上限 15→6 秒；`refreshNames` 改异步并走短超时客户端（旧实现用 `readTimeout=0` 的 WS 客户端在 HandlerThread 同步执行，链路卡住会连带阻塞重连/轮询）。App 进入后台由原生接管时把游标重置到当前基线，回到前台 WebView 也换新基线，避免后台已弹过的通知再弹一遍；轮询返回 ≥50 条时下一轮提前到 300 ms 追赶。红线：**不能让 `readTimeout=0` 的客户端做 HTTP 请求阻塞调度线程**。
    ⑤ **边界**：直连丢包极重时单条 HTTP 请求本身也会慢/超时，代码只能把「假在线干等 40–50 秒」压到数秒级；要接近 VPN 的稳定体验仍需线路侧（EdgeOne/香港中转，见条目 128 ④）。
    验证：服务端 16 组 **251 项中 250 通过、1 项跳过**（新增 `scripts/realtime-activity-regression.test.mjs` 8 项：首次只建基线不回放、新入站只送达一次并带会话元数据、旧时间戳延迟消息仍送达、出站/撤回不触发、群/静音标记、员工隔离与外账号 403、管理员跨账号按入库顺序、`limit` 分页不漏）；翻译性能 31/31；浏览器 **118/118**（新增：无任何 WS 帧时新消息经 activity 轮询出现在列表与通知，随后同一消息从 WS 再达不重复通知）；冒烟 `ok: true`（新增 activity 基线与增量断言）。APK 0.9.95 / code 144；包内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`、签名证书不变；根 APK 大小 5,640,209 字节，SHA-256：`AE9EFB1573DFA2CBDD039634EBE69EBD50A738B79763B8FFEAD8FD55AEA1B272`。真机直连/VPN 对照未在本机实测。
132. **手机版五项体验问题：切换账号等 5–20 秒、媒体预取顺序、长文翻译不完整、表情面板多余说明、发出语音多余按钮**（0.9.96）：
    ① **切换账号慢**：`selectAccount` 旧逻辑立即清空会话列表，再等 `/api/conversations?accountId=` 的跨境全量响应，所以每次切换都白屏等待；冷启动反而有 0.9.65 的单账号快照所以不慢。现在 `snapshot.ts` 的 `wa_snapshot_v1` 改为按账号 id 映射（最近 6 个账号、1.5M 字符上限淘汰最旧，自动读旧格式单账号快照），App 增加 `conversationListCache` 内存缓存并在离开账号时保存当前列表（含乐观预览）；`selectAccount` 立刻用该账号的缓存列表渲染，后台请求回来再替换。红线：**缓存必须按账号隔离并在登出/401 时清空**。
    ② **媒体可见性与倒序逐个加载**：`MediaInline` 的 IntersectionObserver `rootMargin` 240px→0（屏外不预取，滑出会 abort 正在下载的该条）；自动加载队列按消息顺序 `order`（`MessageList` 传入 index，越大越新）降序排序并用 `activeAuto < 1` 限制严格一次一个，`schedulePump` 用 0ms 定时器等本帧可见气泡全部入队再挑选（否则最旧子组件先入队会先开始）；手动点击（无 signal）仍为 priority 优先且可用剩余并发槽。滑出/切换会话会 abort 排队或进行中的自动请求。
    ③ **长文翻译截断**：根因是 `requestTranslation`/`streamTranslateText` 的 `max_tokens = min(4096, max(320, ceil(len*1.6)+96))`，长稿（或译入拉丁语系膨胀后）撞 4096 上限被模型截断，API 又不检查 `finish_reason`，导致预览和发送的「完整译文」都只是半截。现在 `translation.ts` 新增 `splitTranslationChunks` / `translationParts`：≤1200 字符单请求，较长文本按 `\n\n`、`\n`、句末标点、逗号/空白递归切块（无边界时硬切），翻译前剥离首尾空白、拼接时原样还原所有空白与换行；`max_tokens` 公式改为 `min(4096, max(320, ceil(len*3)+128))`；非流式与流式都检查 `finish_reason === 'length'`，一旦截断抛 `AI_TRUNCATED` 明确报错（不再静默发半截）；流式按块顺序 emit，当前块 partial 带已完成前缀，吞掉拒答重试逻辑按块保留。界面：`.preview-bar` 手机端纵向排列，`.preview-text` 纵向 flex、`overflow-wrap:anywhere`、`max-height:24dvh` 可滚动（桌面 28dvh），操作按钮可换行不再挤压文字；`.bubble-trans > span:last-child` 加 `flex:1;min-width:0;overflow-wrap:anywhere`，`.voice-transcript` 补 `white-space:pre-wrap;overflow-wrap:anywhere`；`sendTranslated` 原本就用 state `preview` 全文发送，服务端补全后即发送完整译文。
    ④ **表情说明**：删除 `EmojiPicker.tsx` 的 `.emoji-hint` 段落与对应 CSS。
    ⑤ **发出语音 UI**：`MessageList` 对 `direction === 'out'` 且无转写的语音不再渲染 `.voice-box` 里的「语音转文字」按钮（对方语音保留）；所有语音气泡的 `.bubble-meta` 固定显示 `.msg-trans` 翻译图标（不再要求已有 transcript）；`showVoiceTranslation` 在没有转写时先 POST `/messages/:id/transcribe` 更新消息，再走 `translateOne`（服务端 `translateMessage` 要求先有 transcript），完成后同时显示转写与译文。
    验证：服务端 16 组回归 **251 项中 250 通过、1 项跳过**（ffmpeg 预览用例），翻译性能 **34/34**（新增 3 项：长稿分块覆盖全文且每块 ≤1200、流式长稿逐块 emit 且最终文本完整、`finish_reason=length` 报 `AI_TRUNCATED` 不再返回半截）；浏览器 **122/122**（新增 4 项：切到访问过的账号在列表请求被扣住时仍立即显示缓存、刷新后同样生效；可见媒体按 `img-new → img-mid` 从新到旧且并发 1、屏外 `img-oldest` 不请求、滚到才加载；发出语音无「语音转文字」按钮且点翻译图标先转写再翻译；手机 390×740 下长译文预览完整可读且发送气泡等于完整译文；表情面板用例补充断言无说明文字且布局仍通过），冒烟 `ok: true`。APK 0.9.96 / code 145；包内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`、证书不变；根 APK 大小 5,640,877 字节，SHA-256：`7260120E3A3C03BD07993C812E5ED3FD48BED93B3279E718B7E541F7644DFDFD`。真机未实测。
133. **电脑通知重复弹：每次打开重放旧通知、已读后仍弹、不点弹窗是否有关**（0.9.97）：
    ① **根因**：桌面通知只由 `message.new` 的 `notify()` 直接创建 `new Notification(...)`，没有按消息去重、没有 `tag`，也不读已读状态。0.9.95 新增的 `/api/activity` 兜底轮询会在电脑休眠/断网恢复/浏览器冻结后把游标以来积压的入站消息全部补发，每条都按当前窗口未聚焦走通知分支——即使这些消息用户已经在客服台或手机上读过；同一消息也可能从 WS 与轮询各触发一次。未点击的 Windows 弹窗会一直留在通知中心，看起来像「每次打开又重新通知一遍」。**与是否点击弹窗无关**，是补发逻辑没有区分「新到未读」与「已读/积压」。
    ② **服务端已读水位**：`conversations` 新增 `read_rowid INTEGER NOT NULL DEFAULT 0`（`CREATE TABLE` + `add()` 迁移；启动时把 `unread=0` 且水位为 0 的旧会话回填为当前最大入站 rowid）。`markConversationRead` 在清零 `unread` 的同一次更新里把 `read_rowid` 提升到当前最大入站 rowid（`MAX(read_rowid, maxInbound)`，新消息在查询后到达仍保持未读）。`listAccountActivity` 每条返回 `unread: rowid > read_rowid`；旧会话 `unread>0` 水位为 0 时其新消息仍算未读，读一次后水位校准。
    ③ **Web 端去重与已读清除**：`notify()` 对带 `seed+conversationId` 的消息做本机持久去重（`wa_desktop_notified_v1`，最多 300 个 id，登出清空），重复帧/补发/多标签页/刷新都不会再弹；浏览器通知带 `tag: wa-msg-<消息id>` 与 `data.conversationId`，同一消息替换不重复响铃，并把通知对象按会话登记（最多 20 条）。`openConversation`、`scheduleReadReceipt` 的自动已读回调、收到 `conversation.updated` 且 `unread===0` 时调用 `dismissConversationNotifications` 关闭该会话仍留在系统通知中心的弹窗；当前正在看的会话（页面可见且 tab=chats）收到新消息即使浏览器窗口未聚焦也不弹通知（已有 1.2 秒自动已读）。`clearWorkspace` 关闭全部桌面通知并清空去重记录。
    ④ **不再回放积压**：`pollActivity` 记录上次成功时间 `lastActivityOkAt`；两次成功轮询间隔 >15 秒（电脑休眠/断网恢复/后台节流）判定为积压补发，或服务端返回 `unread:false` 时，合成事件带 `silent:true`——仍更新列表预览、聊天消息与未读，但跳过 `notify()`。正常 3 秒新鲜轮询或实时 WS 帧到的未读消息照常提醒；`resetActivity`（online/原生回前台）保持基线不回放。Android 保活服务轮询也跳过 `unread:false` 的项。
    红线：**通知必须按消息 id 去重并带 OS tag**；**已读水位必须按入库 rowid 记，不能按 WhatsApp 时间戳**；**积压补发只同步状态、不提醒**。
    验证：服务端 16 组回归 **252 项中 251 通过、1 项跳过**（`realtime-activity` 新增第 9 项：读会话后同游标重放得到 `unread:false`，之后新消息恢复 `unread:true`；新入站带 `unread:true`）；翻译性能 34/34；浏览器 **125/125**（新增 3 项：同一消息重复下发给一个通知且带 `wa-msg-…` tag、会话 `unread=0` 时关闭该通知；activity 返回 `unread:false` 的消息只更新列表不通知；用页面时钟 +30 秒模拟休眠后，积压消息经 activity 补发只更新列表不通知）；冒烟 `ok: true`。APK 0.9.97 / code 146；包内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`、证书不变；根 APK 大小 5,641,549 字节，SHA-256：`8706E76A3E968B38C71BD648CC1B1C4F6BEB25F4431D8BE6F802D43BA017B614`。真机/真实 Windows 通知中心未实测。
134. **粘贴截图、拖拽文件到对话框，预览后发送或取消**（0.9.98）：
    ① **交互**：`Chat.tsx` 新增待发送暂存区 `pendingAttachments`（文件 + 图片 objectURL 缩略图 + 类型图标/文件名/类型/大小），来源统一为 `addPendingFiles`：`pickFile`（附件菜单/相册/贴纸选择）、`document paste` 监听（从 `clipboardData.items` 取文件，只有剪贴板含文件时才 `preventDefault`，文本粘贴不受影响；输入框/弹层/查看器内不拦截）、`dragenter/dragover/dragleave/drop`（仅当 `dataTransfer.types` 含 `Files` 才接管，拖入显示「松开以发送文件」遮罩层，`dragDepthRef` 计数避免子元素抖动）。预览条渲染在输入框上方，带单个移除按钮、底部「取消」「发送」；无附件时输入框右侧仍是麦克风/发送切换，有附件时固定为发送按钮，回车 `sendOrTranslate` 也优先发送附件。
    ② **发送与红线**：点击发送前不发任何上传请求；点「取消」清空并用 `URL.revokeObjectURL` 释放缩略图；确认发送时图片且 ≥2 张走 `/conversations/:id/album`（`files` 多个字段 + `caption` + `replyToWaId`），其余走 `/conversations/:id/media`（`file` + `clientId` 幂等键，首件带 `caption`/`replyToWaId`，沿用 120 秒 `AbortSignal.timeout`），贴纸仍走 `/sticker`；仍用 `FormData` 直传不转 base64（除贴纸接口要求）；成功后清空输入框与引用、刷新消息并滚到底，失败保留未成功附件并显示错误；切会话/卸载时清理暂存与 objectURL。限制：单文件 25MB、一次最多 30 个，空文件/超限给出 toast。
    ③ **服务端相册说明**：`POST /api/conversations/:id/album` 解析 multipart 的 `caption`（及 JSON `caption`）写入首张 `items[0].caption`（单张自带 caption 优先），`sendAlbum` 本地入库文案改为 `[相册] 说明`（无说明保持 `[相册] N 张图片`）。
    红线：**上传必须等用户点发送/回车确认，取消绝不发请求**；**粘贴只在剪贴板确含文件时拦截**；**预览 URL 必须 revoke，FormData 直传不膨胀**。
    验证：服务端 **17 组 255 项中 254 通过、1 项跳过**（新增 `album-caption-regression` 3 项：multipart 相册说明落库、JSON 说明/默认张数、单张自带说明优先）；翻译性能 34/34；浏览器 **128/128**（新增 3 项：粘贴截图出现缩略图预览、取消不发请求且保留已输入文字、主发送按钮携带说明发出；拖拽 PDF/XLSX/ZIP 出现提示层与三张预览卡片并逐个上传且首件带说明；拖入两张图片预览两个缩略图并合并调用一次相册接口）；冒烟 `ok: true`。APK 0.9.98 / code 147；包内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`、证书不变；根 APK 大小 5,644,327 字节，SHA-256：`B13D85FF99B9D6BECCAA6D14B6E6C44E03AAFD9FCE43211CB7C2033C6BF7B695`。电脑 Chrome 的剪贴板粘贴与拖拽走合成事件验证；手机 WebView 系统输入法粘贴图片与真实文件管理器拖拽未在真机实测。
135. **拖拽文件到对话时显示禁止图标、放不进去**（0.9.99）：
    ① **根因**：`Chat.tsx` 的 `hasDraggedFiles` 只认 `Array.from(dataTransfer.types).includes('Files')`。Chrome/Edge 拖文件时给出 `Files`，但 Firefox 给的是 `application/x-moz-file`，部分 Windows 程序（Outlook、7-Zip、网络共享、压缩包管理器）在悬停阶段只暴露私有 MIME 类型或尚未填充 `items`，于是 `dragenter/dragover` 直接 return、没有 `preventDefault`，浏览器就显示禁止光标；另外监听只挂在 `.chat` 这个 React 节点上，左侧会话列表行完全不接收，拖到会话行也必然是禁止图标。
    ② **跨浏览器判定**：新增 `web/src/dragFiles.ts`：`isFileDrag(dataTransfer)` 依次检查 `files`/`application/x-moz-file`、`dataTransfer.files.length`、`dataTransfer.items` 中 `kind === 'file'` 的项，最后把「不含任何 `text/*` 类型的非空 types」也视为文件（Windows 私有 MIME）；`filesFromDataTransfer` 在 `files` 为空时回退逐个 `items[i].getAsFile()`。纯文本/链接拖拽（types 含 `text/plain` 等）返回 false，不拦截，输入框仍可原生拖入文字。
    ③ **聊天区全区域接收**：`Chat` 删除 `<section className="chat">` 上的 React 拖拽属性，改为 `useEffect` 在 `window` 捕获阶段监听 `dragenter/dragover/dragleave/drop/dragend/blur`；仅当文件拖拽且 `event.target.closest('.chat-pane')` 时 `preventDefault()` 并设 `dropEffect='copy'`，`dragenter` 显示遮罩，拖出聊天区（`relatedTarget` 不在 `.chat-pane`）、松手、`dragend` 或失焦时收起。捕获阶段保证任何子元素都无法吞掉事件；放下的文件仍走 `addPendingFiles` 进入预览，点「发送」才上传，读不到文件时提示改用附件按钮。
    ④ **拖到左侧会话行**：`ConversationList` 每行增加 `onDragOver/onDragLeave/onDrop`（同样用 `isFileDrag`，悬停加 `.conv.drop-target` 绿色虚线高亮），放下时回调 `App.queueFilesForConversation`：记录 `{ convId, files, ticket }` 到 `incomingFiles` 并 `openConversation(conv)`；`Chat` 通过 `incomingFiles` prop 在挂载/切换后按 `ticket` 只消费一次（`incomingTicketRef` 防重复），加入待发送预览并回调清空 App 状态。另一账号的会话行同样先切账号再打开；仍不会自动发送。
    红线：**只有确认是文件拖拽且位于聊天区或会话行时才 `preventDefault`，文本/链接拖拽不拦截**；**拖到会话行只打开会话并进入预览，绝不自动上传**；**待发送文件仍受 25MB/30 个限制并保留取消时 revoke objectURL**。
    验证：服务端 **17 组 255 项中 254 通过、1 项跳过**（本轮服务端未改，回归通过）；翻译性能 34/34；浏览器 **131/131**（新增 3 项：`application/x-moz-file` 拖到输入框返回 `defaultPrevented=true`、显示遮罩并可预览，同时纯文本拖拽返回 false；拖到 Customer B 会话行高亮并在放下后自动打开 B、预览 `月报.xlsx` 且不产生上传；用 CDP `Input.dispatchDragEvent` 带真实磁盘 PDF 拖到消息列表中间，验证真实 Chromium 文件拖拽语义下显示遮罩并生成预览）；冒烟 `ok: true`。APK 0.9.99 / code 148；包内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`、证书不变；根 APK 大小 5,645,189 字节，SHA-256：`6D373CC671D953E82DA3CC7B5EC62AC1B5C43FFCD8AF26B298FEA225D3328A8B`。限制：Firefox 真实浏览器与从资源管理器/压缩软件的真实 OS 拖拽未人工实测（用等价事件模拟与 CDP 真实拖拽验证）；若 Windows 以管理员身份运行资源管理器/压缩软件而浏览器不是管理员，UIPI 会在系统层拦截拖放、网页收不到任何事件，需两边权限一致或改用附件按钮选择。
136. **拖拽文件仍然不行（0.9.100，0.9.99 之后用户复测反馈）**（0.9.100）：
    ① **根因（剩余）**：0.9.99 的 `isFileDrag` 只在 `types.length > 0` 时才把未知类型当文件；但不少拖拽源（部分 Windows 壳扩展、网盘/同步盘客户端、企业微信/钉钉 PC 端、部分国产壳浏览器）在 `dragenter/dragover` 阶段 `dataTransfer.types` 是空的，Firefox 某些外壳也只给 `text/uri-list` 而把文件放在 `drop` 时的 `files` 里。这两种情况 0.9.99 都返回 false，于是不 `preventDefault`，仍然禁止放下；另外拖到左侧列表空白、搜索栏、导航栏、底部导航等非聊天区位置也没有监听。
    ② **空类型/未知类型一律接管**：`web/src/dragFiles.ts` 的 `isFileDrag` 最后一行改为 `!types.some(type => type.startsWith('text/'))`，不再要求 `types.length > 0`；`files`/`items` 里有文件、`Files`、`application/x-moz-file` 仍优先判定。纯文字/链接（`text/plain`、`text/uri-list`、`text/html` 等）不算文件拖拽。
    ③ **输入框外全部接管**：`Chat` 的 window 捕获监听把判定从「只在 `.chat-pane`」放宽到「在 `.app` 内且不在 `.conv` 会话行上」：`shouldClaim = insideApp && !overConversationRow && (isFileDrag || !inEditable)`。拖到消息区、标题栏、左侧列表空白/搜索栏、导航栏、底部导航都会 `preventDefault()`、设 `dropEffect='copy'` 并显示遮罩；带 `text/uri-list` 的文件拖拽落到消息区等非输入框区域也接管，松手后 `filesFromDataTransfer` 仍能从 `dataTransfer.files` 读到文件；只有「输入框/文本域 + 文本类型」保留原生文字拖放。会话行仍由 `ConversationList` 自己高亮并投递到该行对应的会话；其余位置投给当前打开会话。
    ④ **遮罩与文案**：`.chat-drop-overlay` 改为 `position: fixed; inset: 0; z-index: 80` 覆盖全屏（`pointer-events: none` 不挡拖拽目标），文案注明「当前会话：xxx · 拖到左侧某个会话行可发给该会话，预览确认后才上传」；`onDragLeave` 按 `relatedTarget` 判断：仍在 `.app` 内且不是会话行时保持遮罩（避免从聊天区移到列表空白时闪没），只有移到会话行/应用外/失焦/松手才收起。`App.queueFilesForConversation` 对已打开会话不再重复拉消息，只投递 `incomingFiles` 给 `Chat` 进预览。
    红线：**空 types 不等于文本拖拽，不得放行浏览器默认行为**；**纯文本拖入输入框仍必须可用**；**拖到任何位置都只进入预览，仍须点发送确认，不会自动上传**。
    验证：服务端 **17 组 255 项中 254 通过、1 项跳过**（本轮服务端未改）；翻译性能 34/34；浏览器 **133/133**（新增 2 项：`types=[]` 且 `items=[]`、只有 drop 时才带 files 的拖拽在消息区返回 `defaultPrevented=true`、显示遮罩并预览 `隐藏类型.pdf`，以及 `types=['text/uri-list']` 拖到消息区同样接管并预览，取消后不发请求；拖到 `.list-pane` 空白处显示带当前会话名的全屏遮罩并投递给 Customer A 的预览，不产生上传；原有 Firefox 类型、会话行、CDP 真实 Chromium 文件拖拽与纯文本不拦截用例继续通过）；冒烟 `ok: true`。APK 0.9.100 / code 149；包内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`、证书不变；根 APK 大小 5,645,298 字节，SHA-256：`93FBEE3B3378653B3517E2B43DD4A8D0326BF91EE156DFF906E5183A10083D99`。限制同 135：Android WebView/手机文件管理器之间没有桌面式 HTML5 文件拖放，真实 OS 拖拽若被 Windows UIPI 拦截网页也收不到事件；这两种情况请用附件按钮选文件（同样先预览再发送）。
138. **安全与稳定性加固：URL 里的登录令牌、API 无限流、媒体缓存无限长、回应偶发不显示**（0.9.102）：
    ① **长登录令牌从 URL 移除**：`<img src>` 和普通下载链接无法带 Authorization 头，旧实现把 30 天有效的会话 token 拼进 `/api/avatar?...&token=`、媒体下载和 WebSocket 降级地址，token 会写进 nginx access log、浏览器历史和 Referer。现在：`POST /api/media-ticket`（Bearer 鉴权）签发 `mt1.<exp>.<sessionId>.<legacy>.<hmac>` 媒体票据，24 小时有效，只能用于 `/api/avatar`、`/api/messages/:id/media`、`/api/status/:id/media`；`mediaTicketContext()` 每次使用都重新查 `auth_sessions`/`staff_users`，员工解绑或会话撤销立即失效。`tokenFromRequest()` 不再接受任何查询参数 token，`/ws` 只接受一次性 `ticket`。前端 `web/src/mediaTicket.ts` 缓存票据（localStorage），App 启动、每 6 小时和回到前台时刷新。
    ② **API 限流**：新增 `server/src/rateLimit.ts`（零新依赖）。按客户端固定窗口：已登录用 bearer 的 SHA-256 前缀做键，未登录用 IP（`TRUST_PROXY=1` 时取 X-Forwarded-For 第一跳）。默认 1200 次/分钟，`API_RATE_LIMIT_MAX` / `API_RATE_LIMIT_WINDOW_MS` 可调，超限 429 + `Retry-After` + `X-RateLimit-*`。**`/api/webhooks/*` 永不限流**，否则会丢客户消息。
    ③ **媒体缓存按大小封顶**：`runMaintenance()` 在孤儿清理后统计 `media-cache/*.bin` 总大小，超过 `MEDIA_CACHE_MAX_BYTES`（默认 4 GiB）按 mtime 最旧优先淘汰，并同步删除 `.json` 元数据。之前只删“消息行已不存在”的文件，长期使用会占满磁盘。
    ④ **表情回应**：前端点表情后先本地插入 chip（`Chat.react`），成功用服务端行替换，失败恢复原消息并提示；服务端 `reactToMessage()` 在网关返回后 `BEGIN IMMEDIATE` 重新读取并合并，避免覆盖同时到达的对方回应；webhook 快照不再清掉本机的 `me` 回应（若快照已含相同 emoji 则不重复）。
    ⑤ **网关诊断**：诊断接口新增 `/health`、`/sessions/stats/overview`、`/sessions/:id/config`；设置页可读写自动拒接来电、链接预览、最大重连次数。webhook 事件清单补 `session.qr`（`session.qr` → 状态 `qr_ready`）。
    ⑥ **工程**：新增 `deploy/github-actions-ci.yml`（Node 24：server/web 安装、类型检查、构建、全部非 UI 回归、翻译回归；GitHub 令牌缺少 `workflow` 权限，需在网页端复制到 `.github/workflows/ci.yml` 才会运行）、`scripts/backup.mjs`（SQLite `VACUUM INTO` 一致性快照 + `quick_check` + 可选媒体/头像 + 保留份数）、`Sheet` 的 Tab 焦点陷阱；OpenWA 部署加固见 `docs/OPENWA-DEPLOYMENT.md`。
    红线：**登录会话 token 永远不得再出现在 URL/查询参数里**；**webhook 投递不得被限流**；媒体票据只能读媒体，不能发送或改数据；预览仍不自动上传。
    验证：服务端 **264 项中 263 通过、1 项跳过**（ffmpeg 未安装）；翻译性能 34/34；浏览器 **135/135**（新增：菜单回应立即显示 chip 并在确认后保留、回应失败回滚并提示；原有拖拽/通知/媒体等全部通过）；冒烟 `ok: true`。APK 0.9.102 / code 150；包内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`、证书不变；根 APK 大小 5,646,836 字节，SHA-256：`A924E342EDADE07024833A79180745A85744ECBD4D69AFEE3CD64A5D2DF368FD`。
    未完成（后续）：消息列表虚拟滚动、超大文件拆分重构、通用 i18n（用户明确只要中文）、Cloud API 适配器（用户明确不需要）。
139. **手机版头像不显示、消息不完整实时（0.9.103，用户反馈）**（0.9.103）：
    ① **原生保活服务的 WS 用了旧的 `?token=`**：0.9.102 已让 `/ws` 只接受一次性 ticket，但 `KeepAliveService.connect()` 仍拼 `/ws?token=<30 天令牌>`。部署后后台服务每次握手都 401，只剩 4 秒一次的 `/api/activity` HTTP 轮询兜底，实时通知和消息推送明显变慢/不全。修复：原生端先 `POST /api/ws-ticket`（Bearer 头）取 ticket 再开 WebSocket，并用 `wsGeneration` 让旧的 ticket 回调失效；顺便把登录令牌彻底移出后台服务的 URL。
    ② **头像的媒体票据竞态**：`<img src>` 无法带 Authorization，0.9.102 改为 `?ticket=`。但 APK 冷启动时票据在挂载后才异步取得，首屏头像先以无票据 URL 渲染 → 401；又因为会话行是 memo 的，票据到达后不会重绘，头像就一直是首字母占位。修复：`Avatar` 在 src 为外链且当前无票据时主动 `ensureMediaTicket()`（所有头像共享同一在途请求），票据到达后本地 setState 重试；登录接口直接返回 `mediaTicket`，登录后第一屏就有票据。
    ③ **消息游标取了待发送气泡**：打开会话的 4 秒增量轮询用 `messages[messages.length-1]` 当游标。`sortMessages` 把 `status='pending'` 的乐观气泡永远排在最后，且它的 `createdAt` 是本机时间；一旦有发送卡在网关上，游标就跳到未来，比它早的真实入站消息全部被 `(created_at,id) > 游标` 跳过（要等 12 秒整页对账才补回，看起来就是“消息不全、不实时”）。修复：游标只取最新的**已确认**消息，并把时间回退 2 秒、`afterId` 留空，按消息 id 去重；同一毫秒边界和轻微时钟偏差都不会漏。
    红线：**未确认的乐观消息永远不能作为服务端游标**；**URL 里不得再出现登录会话 token**；**头像失败必须能在依赖到达后重试**，不能永久记住首次失败。
    验证：服务端 **264 项中 263 通过、1 项跳过**（ffmpeg 未安装；含媒体票据、限流、缓存上限、回应合并）；翻译性能 34/34；浏览器 **136/136**（新增：待发送气泡存在时游标仍不大于随后到达的入站消息时间；原有 135 项全部通过）；冒烟 `ok: true`。APK 0.9.103 / code 151；包内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`、证书不变；根 APK 大小 5,647,869 字节，SHA-256：`545474FA7221EE02310C95956C09DA1C2570E7699D42BA3A6893A188B3054E51`。
140. **群头像闪一下、群消息看不到逐成员已读、中国网络连接、标点名字进通知**（0.9.104）：
    ① **头像闪白**：`Avatar` 原来在 `src` 变化时立即换 `<img src>`；群资料刷新、网关轮换签名 URL 时新地址尚未下载，图片区域就是空白，看起来“闪一下才出来”。现在外层始终渲染首字母渐变底色，新地址先用 `new Image()` 预加载，成功后才切换并淡入；失败保留旧图或首字母。备注名如果仍在打开会话后短暂变化，需要具体截图/例子再定位（当前只清理了标点名字）。
    ② **逐成员回执**：`message.receipt` webhook 早已在服务端处理并广播，但前端没有任何监听；群里 A 已送达、B 已读只能看到一个汇总状态。修复：新增 `message_receipts(message_id, participant, status, updated_at)` 表；webhook 按 `delivered < read/played` 只升级不回退地 upsert；`GET /api/messages/:id/receipts` 同时返回网关实时回执与本地 `members`；聊天面板把两者合并成一人一行，并监听 `wa-ws` 的 `message.receipt` 实时更新。和 WhatsApp 一样，气泡上仍只有汇总勾，逐人详情在面板里。
    ③ **中国网络连接**：Node 的 HTTP keep-alive 默认 5 秒关闭空闲连接，而跨境 RTT 常 200–400ms，3–4 秒一次的 activity/message 轮询几乎每次都要重新 TCP+TLS。现在 `server.keepAliveTimeout=65s`、`headersTimeout=66s`（必须大于 keep-alive），同一连接覆盖整个轮询周期。进一步（nginx 开 HTTP/2、`/ws` 独立 location、香港/EdgeOne 中转）仍属部署项，按此前约束未改 nginx。
    ④ **标点名字**：通知标题取 `contactName`，纯标点的推送名/联系人名会原样显示；前端新增 `isPlaceholderName`/`usableName`（空、`null`、`undefined`、`群成员`、无任何字母/数字/emoji 的纯标点都算占位），用于 `contactTitle`、`senderTitle`、`contactSubtitle` 和桌面通知标题；安卓 `KeepAliveService` 用同样的规则过滤发送者前缀和标题，回退到「WA 客服台」。仅 emoji 的名字是有意的，保留。
    红线：**头像切换不得出现空白帧**（旧图或首字母必须在）；**回执状态只能升级不能回退**；**keep-alive 必须小于 headersTimeout**；**纯标点名字不能当身份**。
    验证：服务端 **265 项中 264 通过、1 项跳过**（ffmpeg 未安装；新增逐成员回执持久化：A 已送达、B 已读、迟到的 delivered 不降级）；翻译性能 34/34；浏览器 **137/137**（新增回执面板一人一行；原有头像失败后换新地址、回应、游标等全部通过）；冒烟 `ok: true`。APK 0.9.104 / code 152；包内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`、证书不变；根 APK 大小 5,649,127 字节，SHA-256：`8296DA4F42C41CB07BFBB2DDA6DE04989C43F338B517E5CB8952D2E415A60235`。
141. **0.9.104 之后网络反而更慢、逐成员回执只有一行说明**（0.9.105）：
    ① **头像预加载绕过懒加载**：0.9.104 的 `Avatar` 对每个头像 URL 都 `new Image()` 预取，`new Image()` 不支持 `loading="lazy"`，会话列表一次渲染就把所有头像（含屏幕外）全部请求出去，重新制造了条目 98 修过的「头像风暴」，在 6 连接上限的手机/弱网上反而更慢。修复：删除预取，保留首字母底色 + 真实 `<img loading="lazy">` 的 `onLoad` 淡入；换地址时先显示首字母，不白屏、不多发请求。
    ② **keep-alive 默认值**：Node 默认 5 秒已覆盖 3–4 秒轮询；65 秒在部分代理/上游组合下可能引发连接复用问题。现在默认 5 秒，只有显式 `HTTP_KEEP_ALIVE_TIMEOUT_MS` 才延长（`headersTimeout` 始终 +1 秒）。真正的跨境提速仍是部署层的 HTTP/2、`/ws` 独立 location 与中转，未改 nginx。
    ③ **逐成员回执**：OpenWA 的 `MessageReceiptsResponseDto` 是 `{ delivery, read, played, deliveryRemaining, readRemaining, playedRemaining }`，每项 `{ participant, timestamp(秒) }`。0.9.104 只显示 delivery/read，且网关查询为空时显示一长行说明。现在：`getMessageReceipts()` 解析三类回执并写入 `message_receipts`（只升级），`played` 与剩余人数一起显示，说明文字删除（无数据只显示「暂无回执」）。
    红线：**懒加载图片不得用 `new Image()` 预取**；**回执只能升级**；**不得用说明文字代替缺失的数据**。
    验证：服务端 **265 项中 264 通过、1 项跳过**（新增网关 `delivery/read/played/*Remaining` 解析与持久化断言）；翻译性能 34/34；浏览器 **137/137**；冒烟 `ok: true`。APK 0.9.105 / code 153；包内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`、证书不变；根 APK 大小 5,649,238 字节，SHA-256：`D1141DF71F3FF2D047AC9DB74AC783383E6353C2DB36D7D9D2AFFE919EFEE77E`。
142. **群名改成数字后不显示、群组能否查已读回执**（0.9.106）：
    ① **数字群名被误杀**：0.9.104 的 `contactTitle()` 对所有会话都用 `usableName()`，而它包含 `isNumericName()`（数字名视为号码）。群名「222」因此被替换成「群组」。修复：群组分支只用 `isPlaceholderName()`（空、`null`、`undefined`、`群成员`、纯标点才算占位），数字群名原样显示；单聊继续把纯数字名当号码处理。
    ② **群组已读回执能不能查**：OpenWA 0.41.2 规范明确写着 `GET /api/sessions/:sessionId/messages/:chatId/:messageId/receipts` **whatsapp-web.js only**，Baileys 返回 `501`；Baileys 的 `message.receipt` 是实时事件且必须显式订阅（`*` 不含它），网关不保存。所以：whatsapp-web.js 引擎可查 delivery/read/played 与 `*Remaining`；Baileys 只能靠实时事件，客服台已把它们写入 `message_receipts`（0.9.104），之后仍能显示，但无法向网关补查没收到的事件。这不是客服台的接口缺失。
    验证：服务端 265 项中 264 通过、1 项跳过；浏览器 **138/138**（新增：群名「222」正常显示）；翻译性能在 0.9.105 为 34/34（本轮未改翻译）。APK 0.9.106 / code 154；包内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`、证书不变；根 APK 大小 5,649,276 字节，SHA-256：`0883C915C8B9854EFEA639E2FCB3F74D501407918D26EE607B4D961AAEF9D1A5`。
143. **本地数据库/缓存会不会无限变大、历史媒体能否自动删除**（0.9.107）：
    ① **已有基础**：SQLite 已存账号、联系人（含头像 URL 与备注）、会话、消息、逐人回执、话术、翻译缓存、同步任务；媒体与头像在 `data/media-cache`、`data/avatar-cache` 的文件缓存里，下载一次后直接读本地。
    ② **本次补的有界策略**：`runMaintenance()` 现在按「最近 N 个会话」（`RECENT_CHAT_CACHE_LIMIT`，默认 500）保留入站媒体，窗口外的缓存文件删除但消息行保留；**自己发出的媒体**（网关常无法再提供，是唯一副本）和**归档备份账号**的媒体不因窗口删除；另有 7 天孤儿清理与 `MEDIA_CACHE_MAX_BYTES`（默认 4 GiB）总量 LRU 上限。头像缓存按 `contacts.avatar` 的 host+path 哈希只保留仍在引用的图片，再加 30 天与 3000 张上限；联系人/头像变化后旧图片自动清理，新 URL 由前端自动重试加载。
    ③ **消息历史**：正文与元数据很小，且是客服台的事实来源，本轮**没有**自动删除。若确实需要按天保留聊天记录，应作为显式配置（并确认备份/投诉取证需求）另开一项，不能默默删。
    ④ 完整结构、保留规则与备份方式见 `docs/CACHE.md`。
    验证：服务端 **267 项中 266 通过、1 项跳过**（新增：会话窗口外的媒体被删、最近会话保留、自己发出的保留；头像缓存只留联系人仍引用的图片）；翻译性能 34/34；浏览器 **138/138**；冒烟 `ok: true`。APK 0.9.107 / code 155；包内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`、证书不变；根 APK 大小 5,649,238 字节，SHA-256：`EA1DF9F18B1296C4870912B27F73341EFA04FA48F2A595C52C9386C0F780BEF5`。
144. **数据库结构是否完善、还有什么数据该入库**（0.9.108）：
    ① **检查结论**：核心数据（账号、联系人含备注/头像 URL、会话、消息、逐人回执、话术、翻译缓存、同步进度、本地标签、群发记录）都已在 `wa-crm.db`；媒体和头像按设计放文件缓存，不进数据库（SQLite 存几 MB 的 blob 会让备份和 WAL 膨胀）。详见 `docs/CACHE.md`。
    ② **本次补的缺口**：新增 `audit_log`（管理员操作留痕，`GET /api/audit` 可读，默认最多 20000 行）；删除会话/清除归档账号时同步删 `message_receipts`；维护任务清理无父行的回执/会话标签/同步任务；`auth_sessions` 只清理超过 31 天的行。**红线：不能删较新的已撤销会话行**——v2 令牌在会话行不存在时会回退为 legacy admin，删除反而提权。
    ③ **有意不入库**：在线/输入状态、二维码轮询、WS/媒体票据、浏览器列表/消息快照、通知去重、限速队列、AI 在途请求。它们可重建或是短命数据，入库只会增加写入和清理负担。
    ④ **可再评估**：群发记录保留期（`bulk_records` 目前永久保留）、可选的聊天记录保留天数（默认不删，需用户明确确认）、显式 `schema_migrations` 版本表、跨设备草稿表。
    验证：服务端 **272 项中 271 通过、1 项跳过**（新增 5 项：管理员操作审计且不写密钥值、员工不能读审计、删会话清回执、清归档账号清回执并撤销会话、维护保留近期已撤销会话）；翻译性能 34/34；浏览器全量 **138 项中 137 通过**，唯一失败的是已知时序用例 `visible media loads newest-first…`，单独重跑通过（待后续稳定该测试）；冒烟 `ok: true`。APK 0.9.108 / code 156；包内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`、证书不变；根 APK 大小 5,649,240 字节，SHA-256：`E31F5AECE0ADFFD889ACAFADB8611880E3DBAFB460F44F8330C2824513F89DAB`。
145. **送达/已读详情要等 2 秒、看不到谁读了**（0.9.109）：
    ① **2 秒等待**：点回执时 `loadReceipts()` 先 `await GET /messages/:id/receipts` 再 `setReceiptView()`，面板在网关回答前根本不出现；网关读取还要排共享读取队列（默认 750ms 间隔）+ 跨境往返。修复：先同步打开面板并显示加载状态，响应后就地填入。对 Baileys 的 `501` 做 10 分钟负缓存（`receiptsUnsupportedUntil`），同一会话不再反复等待必然失败的查询。
    ② **无法显示谁读谁没读**：OpenWA 0.41.2 规范：`GET /sessions/:sessionId/messages/:chatId/:messageId/receipts` **仅 whatsapp-web.js**，返回 `delivery/read/played` 与 `*Remaining`；**Baileys 返回 501**，逐人回执只通过实时 `message.receipt` webhook 到达（必须显式订阅，`*` 不含），且网关不保存。客服台从 0.9.104 起把收到的事件持久化到 `message_receipts`，所以 Baileys 下能看到实际到达过的「A 已送达、B 已读」，但无法补查更新前或事件丢失的旧消息；whatsapp-web.js 下可直接查询并显示剩余人数。群消息气泡的总勾仍由 `message.ack` 汇总。
    红线：**面板不能等网络才出现**；**不能假装 Baileys 能查到历史逐人回执**；回执只升级。
    验证：服务端 **272 项中 271 通过、1 项跳过**；翻译性能 34/34；浏览器 **139/139**（新增：网关响应被挂起时面板已打开并显示加载状态；原有逐成员回执行、头像、回应等全部通过）；冒烟 `ok: true`。APK 0.9.109 / code 157；包内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`、证书不变；根 APK 大小 5,649,427 字节，SHA-256：`51AF21F725D89FCF2D7F797498498FBE87AE1FEFD120F75F3AFE5B5B5184DA83`。
146. **语音/视频通话为什么只能发链接、对方加入没提醒也不能通话**（0.9.110）：
    ① **OpenWA 0.41.2 的通话 API 只有两个**：`POST /api/sessions/:sessionId/calls/link`（生成可分享的 WhatsApp 通话链接 `https://call.whatsapp.com/voice|video/…`，`startTime` 必填且为毫秒）和 `POST /api/sessions/:sessionId/calls/:callId/reject`（拒接正在响的来电，**仅 Baileys**，whatsapp-web.js 返回 501）。全部路由与引擎接口中**没有**发起呼叫、接听/加入通话、SDP/ICE 或音视频流接口——WhatsApp 通话是端到端加密的 SRTP，由官方客户端建立，OpenWA（Baileys / headless whatsapp-web.js）只是消息网关，不承载通话媒体。
    ② **通话链接只是“会议室链接”**：生成链接不会让这个 WhatsApp 账号进入通话；要通话，必须由账号主人用自己的手机（或 WhatsApp 桌面/网页版）打开同一链接加入。OpenWA 也没有“有人加入通话链接/通话成员变化”的事件，因此对方加入时客服台不可能收到提醒——不是客服台漏处理。
    ③ **来电事件**：`call.received`（两个引擎都会派发，但 whatsapp-web.js 上不稳定）只表示有人直接拨打这个 WhatsApp 号码；`call.accepted/rejected/missed` 仅 Baileys。没有 `answer/accept` 接口，客服台只能提示或调用 `reject`，接听必须在手机上。
    ④ **本次改动**：功能页按钮改为“生成语音/视频通话链接”，链接旁新增“打开”按钮，并明确提示：先用你自己的手机或 WhatsApp 客户端打开链接加入，再把同一链接发给对方，双方都加入后才能通话；客服台不能加入/接听/发起通话、对方加入链接不会通知客服台（OpenWA 没有该事件），不再写“把链接发给客户，对方点击即可加入通话”。来电提醒升级：`call.received` 现在会触发系统级通知——网页用 `Notification`（title/body 含来电人与语音/视频，seed=`call:<callId>` 按通话去重，同一帧重复到达不会连弹）、Capacitor 本地通知、安卓原生保活服务在 `webAlive=false` 时也发原生来电通知；但接听仍需在手机上（无 answer API）。红线：**不要向用户暗示客服台能接打 WhatsApp 通话，也不要把通话链接当作可在网页内通话的功能**；**不要对 `call.received` 重复弹同一 `callId` 的通知**。
    验证：服务端 272 项（271 通过 / 1 跳过，本轮仅文档与前端改动）；翻译 34/34；浏览器回归 141/141（新增“重复的 call.received 只弹一次系统通知”和“通话链接卡片说明客服台不能加入/对方加入不通知”）；冒烟 `ok: true`。APK 0.9.110 / code 158，与 `web/dist` 一致、无预压缩副本、证书不变；根 APK 大小 5,763,172 字节，SHA-256：`569945056CB2B6B2753EB28B529DC96F18FC9F302388059F8548A8216341075D`。
147. **三批审计修复（0.9.111）**：
    ① **P1 安全/数据**：`TRUST_PROXY=1`（Fastify trustProxy 信任回环代理 + Nginx `X-Forwarded-For $remote_addr` + `.env.example`/部署文档）解决反代后登录锁定共享 IP；`POST /api/auth/logout` 吊销当前 `auth_sessions`、`/api/auth/logout-all` 退出所有管理员设备，前端退出调用并停安卓保活；移除无行 v2 管理员回退；启动弱密钥检查覆盖 `please-change-me`/`change-me-to-a-random-string`/长度不足，并识别 `NODE_ENV=production`/`TRUST_PROXY`/公网 `PUBLIC_BASE_URL`；`purgeArchivedAccount` 删除 `bulk_*`、`bulk-media`、`media-preview` 与账号级 settings；频道 `unsubscribe` 补 `scopedAccountId`；`authGuard` 改精确路径豁免；员工改 `loginKey` 撤销旧会话；Webhook URL 不再拼 `?secret=`、诊断 url 去 query、webhook bodyLimit 4MB、仍兼容 query 旧投递。
    ② **P2 功能/健壮性**：历史同步（`silent/history`）不计未读并推进 `read_rowid`；转发 `INSERT OR IGNORE` + 回查 + Idempotency-Key；`chat.update` 保存 `mute_expiration`/`chat_updated_at` 按 `changedAt` 取新；群创建时间秒转毫秒；`statusRecipients` 对 `@lid` 只在 `number` 等于 LID 本地部分时视为隐私号；相册支持稳定 clientId、逐张入库/缓存、总 40MB 限制；`maxReconnectAttempts` 0–20；普通 OGG 附件不再被当 PTT；员工设置改存 `staff_settings`；员工话术同步关闭时禁止导入/建分组；归档账号从会话/联系人/搜索/概览隐藏、`/api/archive/:id/conversations` 单独放行；未知 Bearer 值回退 IP 限流；AI URL 保存/请求前拒绝云元数据并补全 IPv6 保留段；`/api/avatar` 仅 HTTPS、image 类型+魔数校验、流式 6MB 上限、`private` 缓存；`/api/export` 全表流式输出（含回执、标签、群发、审计、员工会话等）；`/api/translate/stream` 同源白名单 + nosniff；网关会话删除保护其他本地账号正在用的 session；`refreshConversationDetails` 限制 2000 行；`globalSync` 按账号隔离并给 bulk/sync WS 事件补 accountId；`media-preview` ffmpeg spawn 同步异常修复；批量群发记录默认保留 90 天（`BULK_RETENTION_DAYS`）；媒体容量淘汰豁免出站与归档媒体；`schema_migrations` 表与模板/员工索引；`SEED_DEMO` 默认关闭。
    ③ **前端关键修复**：绿色发送按钮走 `sendOrTranslate()`（有译文预览发译文）；设置页打开时聊天不再被当作“正在查看”自动已读/抑制通知；消息列表回调 `useStableCallback` + 空 participants/sender 映射稳定引用；`refreshAll` 复用单飞 `refreshConversations`；跨账号通知先 `selectAccount` 切工作区；删除会话清快照/消息/草稿，退出/401 清 `wa_draft:*`、`wa_bulk_custom:*`、角色/账号键并撤销本地通知；PDF 按页 IntersectionObserver 渲染并限制画布像素预算；DOCX 清洗递归 + 只允许位图 data URL；XLSX 解析 `sheetRows: 501`；录音启动超时关闭局部 recorder，`recordingRef` 修复 5 分钟自动停止；翻译流必须收到 done/完整文本才可发送，文本变更/失败清空预览；会话搜索请求序号防旧覆盖；群资料重试耗尽显示错误卡；模板分组仅全选移动才删分组并重置 selected；员工隐藏同步开关；动态语音 `onEnded` 推进、说明用 `text` 兜底、我的动态时间取首条；富文本清洗/`/api/avatar` 不再返回 HTML/SVG；联系人加载失败显示错误卡与重试；`syncAll` 定时器可清理/401 停止；登录页禁止公网 `http://` 明文密钥（本机/私网允许）。
    ④ **Android**：`allowBackup=false`；`minSdkVersion 26`（保活服务用了 API 26+ 通知渠道等）；登录后请求 `POST_NOTIFICATIONS` 并提示拒绝；`KeepAliveService.stop()` 清 `token/server_base/muted` prefs，`BootReceiver` 不再用退出前 token 复活；保活 WS ticket / `/api/activity` 遇 401 `stopSelf` 不再死循环；`schedulePoll` 续期 6h WakeLock；来电通知后台跳过 Web 侧避免双弹。
    ⑤ **已知剩余/边界**：HttpOnly Cookie 登录改造、真正虚拟滚动窗口化（当前保留 memo + content-visibility 稳定优化）、xlsx 包升级到 0.20+（当前以 `sheetRows` 限制 + 文件大小缓解，CVE 仍靠 CSP 兜底）、超大文件拆分与 CI 上 GitHub workflow 权限、Android 真机实测通知权限/来电双弹/重启，需要后续专项。
    验证：服务端 **280 项中 279 通过、1 项跳过**（无 ffmpeg）；翻译 **34/34**；浏览器回归 **142/142**（新增“绿色发送按钮发送译文预览”用例）；冒烟 `ok: true`。APK 0.9.111 / code 159，minSdk 26，证书 SHA-256 `bdf2a02b…e02d1` 不变；大小 5,596,106 字节，SHA-256：`A1440E0F0836654A5070C21593BD9FA23A386EC8671BF49B635984B9C7CEE9BE`；包内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`。
148. **手机端在线升级（不依赖 GitHub，0.9.112）**：
    ① **服务端**：`server/src/routes.ts` 新增 `GET /api/mobile/app.apk`（公开只读、流式返回），按 `APK_PATH` → `data/wa-crm-debug.apk` → 项目根 `wa-crm-debug.apk` 顺序查找；`/api/version` 返回 `version`、`versionCode`、`apkUrl`（优先本服务器 `/api/mobile/app.apk`，无 APK 时回退 `APK_URL`/GitHub）、`apkHosted`、`apkSize`、`apkSha256`（按 mtime+size 缓存哈希）；`authGuard` 精确放行 `/api/mobile/app.apk`。部署只需 `git pull`（仓库根目录自带新 APK）或设 `APK_PATH`。
    ② **Android 应用内更新**：`AppUpdatePlugin.java` 注册到 `MainActivity`，使用系统 `DownloadManager` 把 APK 下载到应用专属外部下载目录（进度通知/失败重试由系统处理），完成广播后以 `ACTION_VIEW` + `application/vnd.android.package-archive` + `FLAG_GRANT_READ_URI_PERMISSION` 拉起安装器；`AndroidManifest.xml` 增加 `REQUEST_INSTALL_PACKAGES`，首次检测到 `canRequestPackageInstalls()==false` 时打开系统「安装未知应用」授权页并返回 `NEED_INSTALL_PERMISSION`，用户回来再点一次即可。签名由 Android 校验，必须同一证书才能覆盖。
    ③ **前端**：`Settings.tsx` 的「手机版」卡片改为语义化版本比较（只在新版本时提示）、显示 `versionCode`/包大小/来源/SHA-256；「在线更新到 vX」按钮在原生端调用 `Capacitor.Plugins.AppUpdate.downloadAndInstall({url})`，网页端打开本服务器下载地址；新增「检查更新」。旧版 0.9.111 的前端也能用服务器返回的新 `apkUrl` 从自家服务器下载一次完成升级。
    ④ **红线**：APK 下载地址必须同源/本服务器（除非显式配置 `APK_URL`）；不要在前端硬编码唯一的 GitHub 地址；更新前必须确认 `versionNewer(server, current)`，不能把旧版当更新；APK 文件放项目根并随版本构建同步提交。
    验证：服务端 **281 项中 280 通过、1 项跳过**（新增“服务器托管 APK 与 /api/version 返回本地地址/SHA-256”用例）；翻译 34/34；浏览器回归 142/142；冒烟 `ok: true`。APK 0.9.112 / code 160，minSdk 26，证书 SHA-256 `bdf2a02b…e02d1` 不变；大小 5,599,586 字节，SHA-256：`2A23647D9B52F834436C5780C36E88EF5C194ACE09FE0284E5EB609D4F5AB348`；包内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`。
149. **图片、视频、文件每次打开都重新加载（0.9.113）**：
    ① **数据库存什么**：`server/data/wa-crm.db` 保存账号/员工/会话/消息正文与元数据/文件名字/大小/类型/MIME/回执/标签/话术/AI 配置/同步进度/翻译缓存/审计，**不保存媒体字节**（几 MB 的图片视频放进 SQLite 会让 WAL、备份和导出迅速膨胀）。媒体实际存储是 `server/data/media-cache/<消息ID>.bin+json` 与 `media-preview/<消息ID>.jpg` 文件缓存；数据库解决的是“知道有哪些消息、谁发的、文件名/类型、未读/回执/搜索/同步”，媒体第一次下载后落盘。
    ② **为什么每次都重新加载**：a) 0.9.107 起维护任务默认只保留最近 500 个会话的入站媒体，超过窗口的旧会话缓存文件每 6 小时被删，重开只能再下载；b) 前端 `MediaInline.fetchMedia` 一直用 `Authorization: Bearer` 拉媒体，浏览器/WebView 对带认证头的响应通常不写入 HTTP 磁盘缓存，页面刷新后 JS 内存 LRU（仅 40 条）清空，于是每张图都重新走跨境网络；c) 历史消息/错过的媒体若 OpenWA 没开 `CHAT_MEDIA_ARCHIVE_ENABLED=true` 或超过 7 天恢复窗口，服务端从未拿到字节，只能每次尝试失败。
    ③ **修复**：`RECENT_CHAT_CACHE_LIMIT` 默认改 0（不按会话窗口淘汰，仅受 `MEDIA_CACHE_MAX_BYTES=4GiB` 上限保护，出站与归档豁免），缓存命中刷新 mtime 做真实 LRU；`MediaInline` 改用媒体票据 URL（`?preview=1&ticket=…`，不带 Authorization 头），让浏览器 HTTP 缓存真正保存 30 天 `immutable` 响应；`/api/messages/:id/media` 增加 `If-None-Match`→304 零字节响应。实测新增用例：304 校验通过。
    ④ **运维检查**：确认 OpenWA `.env` 已设 `MESSAGE_INLINE_MEDIA=archive`、`CHAT_MEDIA_ARCHIVE_ENABLED=true`、`CHAT_MEDIA_ARCHIVE_TTL_DAYS=0`、`MESSAGE_RETENTION_DAYS=0` 并重启 `wasapp-openwa`；确认客服台 `server/data/` 有持久化卷/备份权限；可用 `find ~/WASAPP/server/data/media-cache -name '*.bin' | wc -l`、`du -sh ~/WASAPP/server/data/media-cache` 查看服务器已缓存数量/体积；老消息不会凭空补回，更新后新收到的媒体以及被点击过的旧消息会落盘。
    验证：服务端 **282 项中 281 通过、1 项跳过**；翻译 34/34；浏览器回归 142/142；冒烟 `ok: true`。APK 0.9.113 / code 161，minSdk 26，证书 SHA-256 `bdf2a02b…e02d1` 不变；大小 5,599,622 字节，SHA-256：`5DD0AE631886FD1E189F5337523C1B83AD9057626D3DD329CE8586356014FA4E`；包内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`。
150. **手机版设置页溢出、更新按钮重复下载、手动备份、开关卡顿与同步审查（0.9.114）**：
    ① **手机版设置页超出页面**：原因：`.settings-page` 不是固定全屏，页签横排 7 个按钮在 360px 下把页面撑宽；账号卡片 `.card-actions`、`code`/长 SHA-256 等长串无断行，卡片按钮溢出。修复：设置页固定全屏 + `max-width:100vw; overflow:hidden`；手机端 `.settings-tabs` 改 4 列 grid 两行并隐藏图标；`.settings-body` `overflow-x:hidden`、子项 `min-width:0`、`code/pre/a/.field-hint` 等长串 `overflow-wrap:anywhere`、`.kv` 允许换行、输入框 `max-width:100%`、`.card-head > .card-actions` 可收缩换行。红线：设置页内任何长文本/长哈希（版本 SHA-256、账号备注、备份名）必须能换行，不能把 360px 视口撑出横向滚动；改样式后要用 360px 逐页签核对 `scrollWidth <= clientWidth`。
    ② **已是最新版仍重新下载**：旧按钮直接触发下载。现在 `checkAndUpdate()` 先 `GET /api/version`，用 `versionNewer(remote, APP_VERSION)` 做语义化比较：相等 → 只 toast「已是最新版本 vX，无需重新下载」；本地比服务器新 → toast「当前 App 已比服务器版本新，无需更新」；只有服务器严格更高才 toast「检测到新版本…」并开始下载（原生走 `AppUpdate.downloadAndInstall`，浏览器 `window.open` 本服务器 APK 地址）。打开版本卡只读取版本信息，不下载。红线：是否下载必须以本次点击时重新确认的版本为前提，不能凭上次缓存的版本提示直接下载。
    ③ **手动备份/恢复**：新增 `POST /api/accounts/:id/backup`（仅管理员，记审计 `account.backup`）与「设置 → 备份 → 手动备份」表单：选账号 + 5 个内容开关（聊天记录/图片/视频/语音/文件，默认全开，至少一项，否则 400 `BAD_REQUEST`）。服务端按选项把源账号复制成一条 `archived=1` 的新账号（名「源名备份」，`accounts.backup_meta` 存 kind/createdAt/sourceName/options/counts），会话/联系人/消息/回执/本地标签全部换新 id，已缓存媒体字节复制到新消息 id 对应的 `media-cache/<id>.bin+json` 与 `media-preview/<id>.jpg`；只含被排除类型消息的会话不复制；当时未缓存的媒体计入 `missingMedia` 并在界面提示；备份账号 `sessionId=''`，不连网关、不参与同步。只读由 `routes.ts` 的 `preHandler` 强制：所有非 GET 请求命中归档账号（直接 id 参数或 body/query 的 `accountId`）一律 403 `ACCOUNT_ARCHIVED`，仅放行 `POST /api/accounts/:id/restore`；`GET /api/conversations`、`/api/search` 在请求的 accountId 本身是归档账号时传 `includeArchived: true`，备份可读可搜。工作区：`GET /api/archive` 返回 `id/name/provider/archivedAt/backupAt/kind/sourceName/options/counts/conversations/messages`，App 合并进 `archivedAccounts` 只出现在会话列表账号栏最右侧（chip 带 🔒、`chip-backup`、title 含「只读备份」）；进入后聊天头部显示「只读备份」pill 与只读横幅，无输入框、无消息操作按钮，已读回执/同步/删除/拖放前端硬拦截，服务端 403 兜底。备份数据留在 `server/data/`，归档账号媒体豁免缓存淘汰；「删除备份」（`DELETE /api/archive/:id`）一并清除复制出的行与媒体文件，不动源账号。「恢复为账号」返回 `{ ok, account: { id, name } }`，清空 `backup_meta` 与 `sessionId`，名称优先 `sourceName`，同名账号已存在时加「（恢复）」，需重新点「连接」扫码。红线：备份只读必须服务端强制，不能只靠隐藏按钮；备份是独立快照，源账号后续变化/删除/改名都不影响它；绝不能让备份与源账号共享 `media-cache` key（删源或清缓存会破坏备份）。
    ④ **功能开关丑 + 点击约 1 秒才响应**：新增 `ui.tsx` 的 `Switch`（`role="switch"`、`aria-checked`、圆角轨道滑块，点击 `stopPropagation`），替换偏好媒体开关、自动翻译、诊断的自动拒接来电/链接预览、备份选项、群发相关开关。卡顿根因：`updatePrefs` 原先 `await PUT /settings` 再 `await onRefresh()` 后才反映新状态；现在把 `prefOverrides` 合并在 `serverSettings` 上乐观更新（点击当帧翻转），`prefsSaveChain` 串行发送 PUT→onRefresh，失败回滚对应字段并 toast。红线：开关不能在网络往返期间无反馈；并发快速切换必须按顺序保存，最后一次状态为准。
    ⑤ **同步审查与优化**：`syncAccountHistory` 同账号并发去重（共享同一个 Promise，完成后释放）；删除固定 160ms/400ms sleep（依赖网关统一节流）；历史同步不再把网关 `unreadCount` 写入本地未读，也不覆盖已保存联系人名，首次导入一律未读 0；全局同步只处理本账号会话，已 `complete` 的会话改用 `syncCompletedConversationRecent`（只拉 `limit=100` 最新一页静默补漏，不从头翻页，更新 `last_synced_at`，不产生未读）；任务统计 `failed`/`lastError`，`finally` 保证 `running` 复位；设置 → 账号卡片的同步按钮改为 `POST /api/sync-all { accountId }` 后台任务，同步页显示失败数与最近错误。红线：历史同步/补漏只同步不提醒、不制造未读；已完成会话不能被全局同步重新全量拉取。
    验证：服务端 **290 项中 289 通过、1 项跳过**（无 ffmpeg；`archive-regression` 8→12 项：手动备份选项过滤/媒体独立复制/`missingMedia`/只读 403/清除/恢复重名；`sync-settings-regression` 29→33 项：并发去重/静默不覆盖/已完成会话单页增量/失败计数与 `running` 复位）；翻译 34/34；浏览器回归 **147/147**（新增：已是最新版只提示不下载、服务器旧于 App 不下载、检测到新版才下载、偏好开关 PUT 挂起时当帧翻转、360px 设置页 7 个页签不横向溢出、手动备份选项提交+卡片+只读工作区+删除；更新了两处旧断言：群发启用开关改 `role=\"switch\"`、同步按钮文案改「同步全部会话」）；冒烟 `ok: true`。APK 0.9.114 / code 162，minSdk 26，证书 SHA-256 `bdf2a02b936e67171bec60b339bb7f3bcc5eb5c6179b0dfcdd3130ead28e02d1` 不变；大小 5,604,418 字节，SHA-256：`9DBA2D38C26D562459CFEC180AE3944A3843C69CED1ADEDA0422242BF06FA3C2`；包内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`。
151. **备份只读看资料/翻译、补拉媒体、自动关闭与恢复语义（0.9.115）**：
    ① **只读备份看联系人信息**：`Chat.tsx` 在 `readOnly` 下仍允许点击 `.chat-identity` 打开联系人 Sheet，显示手机号、头像、关于、已有备注、媒体等；隐藏「刷新资料/话术」、备注编辑按钮与 `#wa-note-details` 编辑表单、静音开关、添加成员/邀请/群组管理/退出群组、成员「提及/设为管理员/移出群」等写入口，标签 chip 在只读时禁用，联系人备注改为静态展示；只读下不请求 `/labels` 与 `/conversations/:id/details`，群备份显示「备份未保存群成员名单，仅包含会话与消息」。红线：只读备份的联系人资料页不能留下任何可触发写请求的按钮/开关/详情表单。
    ② **备份内翻译**：译文只是派生文本，不是对聊天事实的编辑。`server/src/routes.ts` 的归档账号 `preHandler` 仅对 `POST /api/messages/:id/translate` 与 `POST /api/conversations/:id/translate-messages` 放行，其余非 GET（含读回执、发送、标签、同步、退出登录、再次备份等）保持 403 `ACCOUNT_ARCHIVED`。`MessageList.tsx` 在只读备份内对文本消息以及已有转写 `transcript` 的语音显示「译」；`Chat.tsx` 删除旧的在 `readOnly` 下自动显示全部已存译文的 effect，沿用 `shownTranslations` 访问级状态：默认只显示原文，点「译」后才显示译文，切换会话/重新打开会话时重置隐藏。红线：翻译放行只能限这两个派生译文接口；不能把归档账号其他写请求一并放行；不能恢复只读模式自动展开译文。
    ③ **手动备份补拉未缓存媒体**：`createManualBackup` 改为异步；在复制数据库事务前，收集所选内容类型中 `media-cache/<msgId>.bin` 不存在的非撤回媒体消息，调用 `getMessageMedia(id, { recover: true })` 经网关/恢复链路补拉：并发 3、单条与剩余时间竞争超时、整次备份预算 `min(25s, max(4s, 800ms × 缺失数))`，任何失败/超时都不中断备份；成功拉到的字节写入源缓存后照常复制到备份新消息 id（独立 key、独立字节）并计入 `counts.backfilledMedia`。仍失败的才计入 `counts.missingMedia`，备份卡片说明已自动尝试补拉、仍失败的原因（源账号断开、OpenWA 未开启 `CHAT_MEDIA_ARCHIVE_ENABLED=true`、超过网关恢复期或媒体已删除）以及重新在原账号打开媒体后再备份的方法；创建立即提示补拉数/无法获取数。红线：备份必须继续用独立 key 复制字节，不能与源共享缓存文件；补拉必须限时限并发、不能拖死或回滚整次备份；不能把没拿到的媒体谎报为已备份。运维侧可检查 OpenWA `.env` 的媒体归档开关（见条目 149）以提高补拉成功率。
    ④ **备份自动关闭（隐私）**：设置 → 备份新增「离开备份后自动关闭」分钟输入（默认 1，范围 0–120，0=不关闭，保存到浏览器 `localStorage` 的 `wa_backup_autoclose_minutes`）。`App.tsx` 在 `readOnlyWorkspace` 为真且时长 >0 时监听 `settingsOpen`/`tab`/页面可见性/窗口 `blur`/`focus`：仍在备份页（聊天页、可见、聚焦且未开设置）不计时；打开设置、切到其他页签、隐藏页面或窗口失焦就启动计时，回到备份页则取消；到期仍不在备份视图时调用 `selectAccount` 切回任一普通账号（无普通账号则清空选择）并清空当前会话/消息，备份本身保留。红线：停留在备份页面不能被误关；超时后必须离开备份账号并清掉聊天视图，不能只在界面上隐藏。
    ⑤ **「恢复为账号」语义**：不是覆盖也不是合并进原账号。`restoreAccount` 把备份快照账号本身变回普通账号（保留其独立账号 id 与快照全部会话/消息/联系人/媒体），清理 `backup_meta` 并把 `sessionId` 置空、状态置为未连接；原账号仍在时名字自动加「（恢复）」，源账号数据不变，备份消息不会并入源账号；恢复后需重新点「连接」扫码，旧备份条目移出备份列表。设置页确认框与 `docs/CACHE.md` 已同步写明。红线：不能再把「恢复为账号」描述成覆盖/合并，也不能未经明确需求改为把备份并入原账号。
    验证：服务端 **291 项中 290 通过、1 项跳过**（`archive-regression` 12→13 项：新增「网关补拉未缓存媒体并复制独立字节、拉不到的仍计 missing」，只读测试新增翻译两个接口放行且非 403，其他写仍 403）；翻译 34/34；浏览器回归 **148/148**（备份只读链路新增：联系人 Sheet 可开且显示号码、无编辑资料/静音/刷新按钮；已存译文打开时隐藏、点「译」后显示、切会话后隐藏且不额外发翻译请求；自动关闭默认 1 分钟并保存自定义值；离开备份视图超时自动切回普通账号且备份保留；更新旧备份提示/Toast 文案断言）；冒烟 `ok: true`。APK 0.9.115 / code 163，minSdk 26，证书 SHA-256 `bdf2a02b936e67171bec60b339bb7f3bcc5eb5c6179b0dfcdd3130ead28e02d1` 不变；大小 5,605,494 字节，SHA-256：`56A994A7E2107CB0CAA1C02ECD498BF2A4D275B107E9B35B27286EC3F21536E0`；包内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`。
### v0.9.40 补充（境内直连境外服务器被干扰）

现象：不开 VPN 时手机/浏览器连不上服务器，服务器本身一直正常应答。本机普通 WiFi 实测 TCP 与 HTTP 均可达，说明是访问方网络到境外 IP（腾讯云国际）的明文 HTTP 链路被间歇性阻断（RST 注入/限速，随运营商与时段变化），不是服务故障。同一服务器的官网（nginx 1.18，监听 80/443）不受影响。

实际部署（2026-12-11，生产服务器 43.159.129.164）：官网已占用 80/443，故 `wa` 子域名走 **nginx 反向代理 + certbot --nginx**，官网配置文件零改动：

```bash
# 1. DNS：wa.sunseasteel.com 的 A 记录指到 43.159.129.164，且必须「DNS only」灰云
#    （默认橙云会经 Cloudflare 中转，绕开直连路线，HTTP-01 也不可靠）
# 2. sudo apt install -y certbot python3-certbot-nginx
# 3. 新建 /etc/nginx/sites-available/wasapp.conf：listen 80 + server_name wa.… +
#    proxy_pass http://127.0.0.1:18787（含 Upgrade/Host 头、client_max_body_size 64m、
#    proxy_read_timeout 3600s，媒体与 WebSocket 走同一入口），软链到 sites-enabled 后
#    nginx -t && systemctl reload nginx
# 4. sudo certbot --nginx -d wa.sunseasteel.com（选择 Redirect）
# 5. 验证：curl -s https://wa.sunseasteel.com/health → {"ok":true}；
#    官网两条 URL 照常；sudo certbot renew --dry-run 模拟续期成功。
```

手机端登录页服务器地址改为 `https://wa.sunseasteel.com`，此后明文 HTTP 干扰不再影响访问。Node 侧 `.env` 与 18787 服务保持原样（webhook 仍直连 Node 端口）；服务端内置的 `TLS_CERT_PATH/TLS_KEY_PATH` 直出方案保留，适用于没有 nginx 的部署场景。证书缺失时服务明确报错并拒绝启动，不会退回明文。
本地验证记录：自签证书实测 `/health` 经 HTTPS 返回 200；错误路径（证书文件不存在）明确中文报错并退出。
真机仍未连接，覆盖安装、原生通知直达及后台行为未实机验证。没有向真实客户发送测试消息。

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
 5. **自动回归**（从仓库根目录运行，先分别构建 server / web）：
    ```powershell
    $env:OPENWA_READ_INTERVAL_MS='0'
    node --test --test-timeout=30000 scripts/archive-regression.test.mjs scripts/audit-regression.test.mjs scripts/auth-isolation-regression.test.mjs scripts/gateway-scheduler-regression.test.mjs scripts/history-avatar-regression.test.mjs scripts/media-performance-regression.test.mjs scripts/message-pipeline-regression.test.mjs scripts/message-read-projection-regression.test.mjs scripts/staff-access-regression.test.mjs scripts/sync-settings-regression.test.mjs scripts/templates-regression.test.mjs scripts/translation-performance-regression.test.mjs
    Remove-Item Env:OPENWA_READ_INTERVAL_MS
    node --test --test-timeout=90000 scripts/status-api-compat-regression.test.mjs
    $env:PUPPETEER_MODULE='C:\Users\x9981\AppData\Local\Temp\shots\node_modules\puppeteer-core'
    node --test --test-timeout=30000 scripts/ui-regression.test.mjs
    ```
    服务端回归创建全新临时数据库；浏览器回归使用本地 API/WS fixture，无需运行 OpenWA。
    `node scripts/chat-recovery-smoke.mjs` 使用独立 HTTP 服务和默认 750ms 网关读取间隔，验证文字/语音重译、签名附件、群资料及桌面/390px 手机交互，并将截图写入临时目录。
6. **签名 Webhook 验证**：仅对独立测试服务运行 `scripts/verify-webhook.mjs`，设置 `VERIFY_BASE`、`VERIFY_KEY`、`VERIFY_SECRET`。
   脚本写入测试消息并模拟在线状态，不要把 VERIFY_BASE 指向生产实例。

---

## 十一、总原则（每条都对应上面至少一个真实事故）

1. **不信任网关元数据**：OpenWA 的 `type`、`mimetype`、`content-type` 都可能错；文件名 > 正文文件名 > MIME > magic bytes > 网关类型。
2. **同一判断要在所有层级生效**（接收、同步、DTO、前端渲染、启动修复），只修一层必然复发。
3. **渲染决策以数据类型为准**，不要以"手里有没有数据"为准。
4. **竞态要显式处理**：webhook 与本地落库的顺序不保证；`INSERT OR IGNORE` 之后必须回查；本地编辑/保存/刷新之间要有 dirty 保护或手动保存。
5. **UI 状态要有明确的生命周期**：切换会话时清理所有临时状态（查看器、菜单、表单、翻译可见性、富模式），但草稿要按会话保留。
6. **改版前先复现**：用测试环境 + puppeteer 走一遍用户描述的操作顺序（比如"点击→切换→回来"），很多 bug 只在特定顺序出现。
7. **每次发版**：tsc server/web → 构建 → cap sync → Gradle → 截图验证 → 提交推送 → 给部署命令。
8. **"set 了 state 的 UI"必须有对应渲染**；发版前把新增交互点一遍。
9. **明细/日志里的时间戳在动作完成后记录**，计划值（间隔）单独存字段并在 UI 展示，不要让用户从时间差里反推。
10. **列表的数据来源要写清楚**（会话 ≠ 通讯录），空态提示给出下一步操作。
11. **移动端弹层（Sheet/面板）的操作条吸底，关面板时自动提交未保存的选择**（手机上按钮容易被挡）。
12. **不加运行时依赖**：优先 Node 内置/前端 bundle 内实现（zlib、node:sqlite 等），服务器部署保持 `git pull + restart` 即可。

---

## 十二、后台离线通知（划掉后台/重启后收消息弹通知）：实现地图与红线

> 0.9.41–0.9.44 实现，2026-12-11 真机确认生效：划掉后台后收消息弹原生悬浮通知、点击直达会话、手机重启自动恢复。
> 关联踩坑条目：74（首次实现）、75（悬浮渠道被压 + "null" 正文）、77（渠道硬重置）。

### 12.1 实现地图（这个功能由哪些部分组成）

**服务端**（无改动也可运行，但这两处是通知链路的基础）：
- `server/src/index.ts` 的 `GET /ws`：WebSocket 实时通道；鉴权优先单次票据，**保留 `?token=` 直连回退**（原生服务靠它）。
- `server/src/ws.ts`：服务器每 30s 发心跳 ping，客户端必须回 pong，否则约 60s 内被断开（okhttp 自动回 pong）。

**安卓原生**（`web/android/app/src/main/java/com/wacrm/app/`）：
- `KeepAliveService.java`：前台服务（`foregroundServiceType="dataSync"`）+ PARTIAL_WAKE_LOCK（6h 上限）+ **自有的 okhttp WebSocket**（重连退避 2s→60s，连不上不放弃）+ 原生通知（渠道 `wa-messages-v2`，IMPORTANCE_HIGH）+ 点击 PendingIntent 直达会话。
- `KeepAlivePlugin.java`：JS↔原生桥。`start({serverUrl, token})` 把凭据写进 SharedPreferences（`wa-keepalive`）并启动服务；`takePendingOpen()` 把通知点击携带的会话 id 交给 WebView。
- `MainActivity.java`：生命周期交接点——onCreate/onDestroy 维护 `webAlive` 标志，onNewIntent 捕获通知点击。
- `BootReceiver.java`：开机自启（有登录态才拉起服务）。
- `AndroidManifest.xml`：`RECEIVE_BOOT_COMPLETED` 权限、receiver 声明、前台服务声明。
- `app/build.gradle`：`com.squareup.okhttp3:okhttp:4.12.0` 依赖。

**WebView 侧**：
- `App.tsx`：登录后 `setKeepAlive(true)` 传入 serverUrl/token；页面隐藏时 `notifyNative()` 弹通知（渠道 wa-messages-v2）；冷启动与回前台时 `takePendingOpen()` 直达会话；LocalNotifications 点击监听。
- `Settings.tsx`：`POST_NOTIFICATIONS` 运行时授权 + 测试通知（同渠道）。

### 12.2 运行时交接规则（绝对不能破坏）

1. **webAlive=true（App 活着）→ 服务断开自己的 WS，通知归 WebView**（页面隐藏时弹）；
   **webAlive=false（划掉后台/进程被杀重建/开机）→ 服务用自己的 WS 重连，直接发原生通知**。
   两边必须互斥，否则同一条消息弹两份；交接点只在 MainActivity 的生命周期里。
2. 服务重连用 `?token=` 直连；令牌过期导致重连失败时打开一次 App 即自动换新凭据。
3. 防重放：连接时间戳 + 最近 64 条消息 id 去重；只处理 `message.new` 且 direction≠out。
4. 同一会话的新消息覆盖同一条通知（通知 id 按会话哈希稳定），不同会话各自成条。

### 12.3 红线（以后不能修改的地方）

1. **通知渠道 ID `wa-messages-v2` 与 IMPORTANCE_HIGH 不可改**：Android 渠道级别一经创建程序无法更改——0.9.41 曾用旧 ID 以低优先级建过渠道，导致悬浮横幅全灭（条目 75/77）。将来若必须再换 ID，必须同时保留「删除旧渠道」逻辑，且用户自定义的渠道设置会丢。
2. **org.json 读取 JSON 字段必须 `instanceof String` 判断**：`optString` 会把 JSON null 读成字面量 "null"（真机教训：通知正文显示 "null"，条目 75②）。translation/text/senderName 等可空字段一律用 `strOrNull`。
3. **`webAlive` 交接只能在 MainActivity 生命周期翻转**：不要改成「服务常连」（双通知）或「WebView 常连」（划掉后台即失效）。
4. **服务必须保持前台（dataSync）+ START_STICKY**：去掉任意一个，划掉后台/手机重启后通知链路就断。
5. **凭据必须存 SharedPreferences，且 JS 每次登录/启动都重新传**：服务被系统重建时靠它重连；不要改成内存传递。
6. **okhttp 依赖不可移除**（app/build.gradle）；升级版本时保留 `pingInterval(25s)`——服务器 30s 心跳，客户端必须回 pong。
7. **`POST_NOTIFICATIONS` 运行时授权不可省**（Android 13+ 没有它一条通知都不显示）。
8. **`/ws` 的 `?token=` 回退路径不可删除**：票据是一次性的，原生服务无法复用 WebView 的票据。
9. **ROM 侧依赖用户开启**（文档只能提醒）：自启动、电池不受限、通知权限、系统通知类别里的「悬浮通知/横幅」开关——换设备/换手机都要重新检查一遍。
10. **okhttp 的 WebSocket 在进程被杀后依赖系统重建服务**：个别 ROM 划掉后台后不重建 START_STICKY 服务，此时只能靠「自启动」权限兜底；若某 ROM 仍不弹，那是 ROM 行为，不要再往代码里加补丁。

### 12.4 验证方式（无真机时）

- 编译级：Java 编译 + Gradle 离线构建 + 全套回归（服务端/浏览器/HTTP 冒烟）+ APK 签名与包内网页哈希校验。
- 真机清单：① App 活着收消息（页面隐藏）弹通知；② 划掉后台收消息 1~3 秒弹通知、点击直达；③ 手机重启后不打开 App 收消息仍弹；④ 通知正文为消息内容（非 "null"、非占位符堆栈）；⑤ 悬浮横幅在亮屏时弹出。


---

## 十三、语音消息（录音发送）：实现地图、注意事项与红线

> 0.9.78 首次实现，0.9.80–0.9.85 连续修复 6 轮后于 2026-12-15 真机确认：手机 APK 与电脑浏览器均可录音发送，对方 WhatsApp / WhatsApp Web 可收到并正常播放。
> 关联踩坑条目：113（首版与上滑/群组/文档一起）、114（麦克风权限 + 手机按钮溢出）、115（WebM 冒充 Ogg 变文件卡）、116（网关转码开关与 API）、117（PTT MIME 缺 codecs）、118（44.1 kHz 采集）、119/120（16 kHz + WhatsApp vendor、CSP 拦 WebAssembly、气泡多余文字）。
>
> **一句话结论：** WhatsApp 语音气泡（PTT）不是"任意 Ogg + ptt:true"就能播。最终可用的链路 = 浏览器/WebView 录音 → 服务端用本机 ffmpeg 统一转成 **Ogg/Opus、单声道、16 kHz 输入采样率、OpusTags vendor 为 `WhatsApp`** → 按 `audio/ogg; codecs=opus` + `ptt:true` 发到 OpenWA `send-audio` → 同时把原始字节缓存到本地（客服台自己的播放器直接读缓存）。

### 13.1 实现地图（这个功能由哪些部分组成）

**前端录音 UI（`web/src/components/Chat.tsx`）**
- 输入框右侧按钮按 WhatsApp 规则切换：**有文字（或译文预览）时显示发送箭头，空输入时显示麦克风**（`.mic-btn`）。
- 点麦克风：先做权限检查（见下）→ 录音中把输入区替换成录音条 `.recording-row`（红点闪烁 + `mm:ss` 计时 + 左侧取消 `.rec-cancel` + 右侧发送 `.rec-send`）。
- 录音上限 5 分钟（300 秒自动停止发送）；短于 0.6 秒提示"录音太短"；切换会话/组件卸载时停止音轨并 `stop()` 编码器释放麦克风。
- 发送：`FormData` POST 到现有 `/api/conversations/:id/media`，字段 `file`、`clientId`、`voice=1`，回复时带 `replyToWaId`；成功后刷新消息并滚到底部，提示「语音已发送」（若服务端回 `voiceNote:false` 则明确提示"已作为普通音频发送"）。

**前端录音引擎（`web/src/voice.ts` + `opus-recorder@8.0.5`）**
- 首选 `opus-recorder`（WebAssembly 编码器，worker 文件 `web/public/encoderWorker.min.js` → 打包后 `web/dist/encoderWorker.min.js`，运行时以 `/encoderWorker.min.js` 加载）：在设备本地直接产出 **Ogg/Opus**，不依赖网关 ffmpeg。
  - 参数：`numberOfChannels: 1`、`encoderSampleRate: 48000`、`encoderFrameSize: 20`、`encoderApplication: 2048`（VOIP）、`streamPages: false`（停止时一次给完整 Blob）、`mediaTrackConstraints` 显式 `sampleRate: 48000, channelCount: 1` + 降噪/回声消除，失败降级为 `{audio:true}`。
  - 启动用 `Promise.race([rec.start(), 4 秒超时])`：worker 起不来（老 WebView、CSP 禁止 wasm、缺少 worker 文件）时释放半启动的编码器并**降级到 `MediaRecorder`**，不会卡住没反应。
- 降级 `MediaRecorder`：按 `pickVoiceMime()` 选容器（Chromium 一般 `audio/webm;codecs=opus`），上传时文件名扩展名按真实容器（`webm/m4a/ogg`）。
- Android 权限：`web/src/voice.ts` 通过 `Capacitor.Plugins.KeepAlive.requestMicrophone()` 申请 `RECORD_AUDIO`（`KeepAlivePlugin.java` 的 `@Permission(RECORD_AUDIO)` + `requestMicrophone()`/`microphoneCallback()`）；**不要**在这里 `registerPlugin('KeepAlive')`，会覆盖 App.tsx 使用的原生桥与测试夹具，导致通知直达（见第十二节）失效。
- 权限/错误诊断：`microphonePermissionState()` 用 `navigator.permissions.query({name:'microphone'})` 区分 `granted/prompt/denied`；`describeMicError()` 对「已禁止」「未弹提示（系统隐私开关）」「非 HTTPS」「无设备」「被占用」「参数不支持」给出可操作的中文提示。

**服务端（`server/src/service.ts` 的 `sendMediaMessage` + `server/src/voice-normalize.ts`）**
- 路由：`POST /api/conversations/:id/media` 接收 multipart 或 JSON，多传一个 `voice=1/true` 标记（`server/src/routes.ts`）。
- `sendMediaMessage` 对 `kind==='audio' && file.voice`：
  1. **本地规范化（首选）**：`normalizeVoiceForWhatsApp(buffer)` 用服务器本机 ffmpeg（顺序找 `FFMPEG_PATH` → `/usr/bin/ffmpeg` → `/usr/local/bin/ffmpeg` → PATH 里的 `ffmpeg`，30 秒超时）转码：
     `-vn -map 0:a:0 -c:a libopus -b:a 24k -ar 16000 -ac 1 -application voip -f ogg`；
     再用 `patchOggOpusForWhatsApp()` 在 Ogg 字节层改写：**OpusHead 输入采样率写 16000**、**OpusTags 页重写为 vendor=`WhatsApp`、comments=0**（重建 lacing/页码/CRC-32，其余音频页原样保留）。失败或没有 ffmpeg 返回 `null`。
  2. **网关转码（其次）**：若本地失败且 `provider.convertVoice` 存在，调 OpenWA `POST /sessions/:id/media/convert/voice`（需要网关 `.env` 的 `MEDIA_CONVERSION_ENABLED=true` + ffmpeg；`GET /sessions/:id/media/convert` 返回 `{"available":true}` 才算可用）。
  3. **回退**：以上都不行时按字节魔数（`OggS`/WebM `1A45DFA3`/MP4 `ftyp`）判断真实容器；只有真实 `OggS + OpusHead` 才允许 `ptt:true`，否则按真实容器作普通音频发送（`audio/webm`/`audio/mp4`，扩展名同步修正）。
- 最终确定语音气泡时**强制 MIME 为 `audio/ogg; codecs=opus`**、文件名 `.ogg`，调用 `provider.sendMedia`（OpenWA `send-audio`，`ptt:true`；`server/src/providers/openwa.ts` 的 `sendMedia` 用显式 `media.ptt ?? (Ogg/Opus 自动判断)`）。
- 落库：`messages.type='audio'`、`text='[语音]'`（占位符，前端不显示 caption）、`filename='voice.ogg'`、`mimetype='audio/ogg; codecs=opus'`；**转换后的字节**同时 `storeCachedMedia` 写入本地媒体缓存（之后查看/播放/保存都不再依赖网关）。
- 返回值附带 `voiceNote` 布尔（是否真的以语音气泡发出），前端据此显示提示。

**OpenWA 网关侧（外部依赖，不改源码）**
- 发送接口：`POST /api/sessions/:sessionId/messages/send-audio`，扁平 body `{ chatId, base64, mimetype, filename, ptt: true }`；`ptt` 需 OpenWA **≥ v0.7.17**。
- 网关会为 ptt 计算时长/波形（ffmpeg），并把消息存成 `type: "voice"`。
- 官方转码接口：`GET /api/sessions/:id/media/convert` 查可用性、`POST /api/sessions/:id/media/convert/voice` 转码；由 `MEDIA_CONVERSION_ENABLED=true` 控制（默认关）。**注意官方转码是 48 kHz + vendor `Lavf…`，不符合 WhatsApp 的 16 kHz + `WhatsApp` 要求，所以只作为本地 ffmpeg 不可用时的兜底。**
- 服务端部署在 Ubuntu 非 Docker 时：`wasapp-openwa.service`（`EnvironmentFile=/home/ubuntu/WASAPP/OpenWA/.env`），`apt-get install -y ffmpeg`，`.env` 追加 `MEDIA_CONVERSION_ENABLED=true` 与 `FFMPEG_PATH=/usr/bin/ffmpeg`，`systemctl restart wasapp-openwa`；用 `/proc/$(systemctl show -p MainPID --value wasapp-openwa)/environ` 确认变量真的进了进程。
- CRM 服务端（`wasapp-api.service`）只需要系统里有 `ffmpeg`（`/usr/bin/ffmpeg` 或设置 `FFMPEG_PATH`）即可本地规范化，不依赖网关转码开关。

**消息渲染（`web/src/components/MediaInline.tsx` + `MessageList.tsx`）**
- 语音消息渲染 `<audio controls>`；`audioMislabel` 只把真正的文档容器当误标：`audio/*`、`application/ogg`、`video/webm`、`video/mp4`、`video/quicktime`、`application/octet-stream` 都保留播放器；只有 `<audio onError>` 真解码失败才回退文件卡并提示。
- 占位符规则：`placeholderText` 认 `[xxx]` 形式，并且对音频类型的旧数据里裸的 `语音`/`语音消息` 也视为占位符——语音气泡下不会出现多余的"语音"文字。
- 缓存内容类型 `sniffContentType` 对 WebM 音频保留 `audio/*`（旧代码一律返回 `video/webm`，会让语音变文件卡）。

### 13.2 注意事项（以后改这块逐条核对）

1. **不要相信 MIME/浏览器声明，必须看字节魔数**：Android WebView 的 `MediaRecorder` 会声称 `audio/ogg;codecs=opus` 实际产 WebM（条目 115）；浏览器麦克风默认 44.1 kHz 采集（条目 118）。判断 Ogg 要同时看 `OggS` 与 `OpusHead`；判断语音气泡要 `OggS + OpusHead`（必要时要求 `OpusHead` 字样）。
2. **WhatsApp PTT 的完整硬性要求**（缺一项就可能"发送成功但对方收不到/播不了/显示下载箭头"）：
   - `mimetype` 必须是 **`audio/ogg; codecs=opus`**（只写 `audio/ogg` 会被网关受理但客户端无法当语音处理，条目 117）；
   - 容器内 **OpusHead 输入采样率 16 kHz、单声道**，**OpusTags vendor=`WhatsApp`**（48k 或 vendor `Lavf…`/`RecorderJS` 会被移动端/桌面端判损坏，条目 119）；
   - 只有真实 Ogg/Opus 才能 `ptt:true`；WebM/MP4 绝不加 ptt（否则对方气泡空白/不可播放，条目 115）；
   - 网关返回 201 只是"受理"，不代表送达（OpenWA 文档明确说明）。
3. **改写 Ogg 页必须重算 CRC-32、页码、lacing**；只改 OpusHead 的 12–15 字节和 OpusTags 页，音频页原样复制；遇到非标准布局（OpusTags 页里还塞了音频包、包跨页）就放弃改写返回原文件，绝不允许产出坏流（`patchOggOpusForWhatsApp` 已这样处理）。
4. **CSP 与 WebAssembly**：`opus-recorder` 编码器需要 wasm，服务端 CSP 的 `script-src` 必须含 `'wasm-unsafe-eval'`，否则 Chromium 拦掉编译、录音按钮没反应（手机 APK 加载本地资源不受 CSP 影响，条目 120）。同时前端对 `rec.start()` 必须有超时兜底并降级 MediaRecorder。
5. **麦克风权限**：
   - 服务端 `Permissions-Policy` 必须是 `microphone=(self)`（写成 `microphone=()` 时浏览器直接拒绝且不弹框，条目 114）；
   - Android Manifest 必须同时有 `RECORD_AUDIO` 和 `MODIFY_AUDIO_SETTINGS`（Capacitor `BridgeWebChromeClient` 对 `AUDIO_CAPTURE` 两个都要，缺一个就 deny，条目 114）；
   - 仅 HTTPS/localhost 可用 `getUserMedia`；不要用同名 `registerPlugin('KeepAlive')` 覆盖原生桥；
   - `getUserMedia` 的采集约束（`sampleRate:48000, channelCount:1`）不被设备支持时要降级 `{audio:true}`，不能直接报错。
6. **服务端转码后的字节要一路用到底**：发送、落库 `filename/mimetype`、`storeCachedMedia` 缓存、WebSocket/HTTP 返回都用转换后的 buffer（历史教训：归一化块曾用原始 `file.*` 把转换结果覆盖回 WebM，条目 115）。
7. **语音没有 caption**：`messages.text` 存占位符 `[语音]`，否则气泡下会多一行文字（条目 120）；修改 `placeholderForType` 或 `placeholderText` 时保持语音类型不显示正文。
8. **本地播放器兼容**：服务端媒体接口的 `Content-Type` 要保留 `audio/*` 语义；`sniffContentType` 对 WebM 不能无脑返回 `video/webm`；`MediaInline` 只在真正的文档容器或 `onError` 时才回退文件卡。
9. **降级链顺序不能乱**：本机 ffmpeg 规范化（16k/WhatsApp vendor）→ 网关 `/media/convert/voice` → 真实 Ogg/Opus 原样 → 真实容器普通音频（`ptt:false`）。任何一层失败都必须有明确日志/提示，不能假装成功。
10. **服务器依赖**：CRM 服务端所在机器需要 `ffmpeg`（`/usr/bin/ffmpeg` 或 `FFMPEG_PATH`）；OpenWA 是 systemd 源码部署时没有 Docker，改 `.env` 后必须 `systemctl restart wasapp-openwa`，并用 `/proc/<MainPID>/environ` 核实环境变量。

### 13.3 红线（以后不能修改的地方）

1. **绝不把 WebM/MP4 标成 `audio/ogg` 发 `ptt:true`**；绝不把 `audio/ogg` 当 PTT 的 MIME（必须带 `codecs=opus`）。
2. **绝不跳过本地规范化直接发送浏览器原始录音**（除非本机 ffmpeg 与网关转码都不可用）。
3. **不要在 CSP 里去掉 `'wasm-unsafe-eval'`**；不要在 `voice.ts` 里重复注册 KeepAlive 插件；不要删掉 Android `RECORD_AUDIO`/`MODIFY_AUDIO_SETTINGS`。
4. **不要删除 `sendMediaMessage` 的 `storeCachedMedia(row.id, sendBuffer, sendMime)`**（否则自己发的语音打不开、对方是否可播无法自测）。
5. **不要把语音消息的 `text` 写成非占位符正文**。
6. **不要相信网关 201 / 客户端"已发送"**：要验证对方真实收到并播放，至少用一种真机 + 电脑端各测一次。

### 13.4 验证方式

- 自动化：服务端 `message-pipeline-regression.test.mjs` 覆盖：语音经网关转换/本机 Ogg 路径、伪造 MIME 的 WebM、无 OpusHead 的 Ogg 不发 ptt、Ogg 页重写（OpusHead 16000、OpusTags vendor WhatsApp、0 注释）；浏览器 `ui-regression.test.mjs` 覆盖：假麦克风录音上传 `.ogg`、生产 CSP（含 `'wasm-unsafe-eval'`）下录音仍走本机 Ogg、octet-stream 语音仍显示播放器、360px 窄屏按钮不溢出；冒烟断言 `Permissions-Policy: microphone=(self)` 与 CSP `wasm-unsafe-eval`。
- 真机清单：① 手机 APK 录 2–3 秒发送，对方 WhatsApp 手机与 WhatsApp Web/桌面版都能看到时长并播放；② 电脑浏览器（Ctrl+F5 后）录一条，同上；③ 气泡只显示播放器、无"语音"文字；④ 带网络/网关抖动时失败有明确错误，不会静默；⑤ `journalctl -u wasapp-api` 无 ffmpeg/转码异常。

---

## 十四、0.9.116 后台备份、缺失媒体与备份打开速度

### 14.1 现象与根因

1. **备份开始时界面卡住/不能离开**：旧 `POST /api/accounts/:id/backup` 在同步请求内先补拉媒体再复制，设置页必须等整次备份结束；补拉预算 4–25 秒、并发 3，期间页面无法知道进度。
2. **「499 个媒体无法取得」**：旧补拉总预算最多 25 秒，网关 `withMediaSlot` 每网关最小间隔 120ms（约 8.3 次/秒），25 秒最多约 208 次请求；499 个缺失媒体必然大量未轮到或 429/503 冷却超时，且预算超时后底层下载仍在继续但不会写入本次快照。源账号未连接/归档、OpenWA 未开启 `CHAT_MEDIA_ARCHIVE_ENABLED=true`、超过 7 天恢复期或媒体被删除也会失败。
3. **备份打开慢**：只读备份工作区仍运行 4 秒消息轮询、12 秒全量补漏、3 秒 activity 轮询、WS 重连 reconcile；`GET /api/archive` 存在逐账号 N+1 COUNT；旧备份复制时只复制已有预览，源没有缩略图时首次打开图片逐张现场跑 ffmpeg（并发 2，单张最长 12 秒），导致长备份打开/滚动明显卡慢。

### 14.2 修复（0.9.116）

- 服务端后台任务：`POST /api/accounts/:id/backup` 返回 202 `{ ok, job, reused }`；新增 `GET /api/backup-jobs`、`GET /api/backup-jobs/:jobId`。阶段 scanning → backfilling → previews → copying → done/failed，进度百分比/label/统计实时可查；同账号重复 POST 复用运行中任务；任务保留 40 条/完成 30 分钟；源账号运行中被归档/删除则任务 failed（`ACCOUNT_ARCHIVED`）且不产生手动快照。
- 补拉：并发 4、单条软超时 40 秒、预算 `min(300s, max(30s, 数量×0.9s))`（`BACKUP_BACKFILL_BUDGET_MS` / `BACKUP_BACKFILL_SOFT_TIMEOUT_MS` 可调）；失败按 `not_found/rate_limited/gateway_error/timeout/source_unavailable/not_supported/unavailable/unknown` 写入 `backup_meta.failures` 并在界面/toast 显示原因分布。
- 缩略图：复制前对图片/贴纸预生成缺失预览（3 并发，复用 ≥512 字节预览；临时文件 `<key>.job-<jobId>.tmp.jpg`，完成后清理）；只复制有效预览（防止旧逻辑把损坏/过小的预览带入备份）。
- 前端：全局追踪运行中 job，每 1.5 秒轮询，离开设置页/切页签/隐藏页面仍继续；完成 toast 一次并刷新工作区与备份列表；失败 toast 原因，最近任务可重试并预填账号/选项；设置页显示「后台备份中」进度卡与最近任务。只读备份工作区停掉消息/activity/WS 补漏轮询，切回普通账号自动恢复；`/api/archive` 改为两条 `GROUP BY` 聚合查询。
- 文档：`docs/CACHE.md` 7.1/7.2 已同步字段、预算、失败原因与红线。

### 14.3 以后必须遵守的规则

1. 备份复制/补拉/缩略图不得阻塞 HTTP 请求线程；POST 返回 202 后所有耗时步骤在后台 job 中做，并保留可查询进度与失败原因。
2. 后台任务在复制前必须重新校验源账号未被归档/删除；失败不能留下手动快照，只能保留原自动归档。
3. 备份媒体必须复制到新 key，源/备份不共享文件；只复制通过 `previewReady`（≥512 字节）的预览；job 临时缩略图文件独立命名并清理。
4. 归档只读 `preHandler` 保持：非 GET 命中归档账号返回 403 `ACCOUNT_ARCHIVED`（仅放行 restore 与两个翻译派生接口）；`GET /api/backup-jobs*` 为 GET，不能被拦截；打开备份只读缓存，不触网关。
5. 补拉仍必须经过 `withMediaSlot`（每网关 120ms 最小间隔、每网关最多 4 并发、429/503 冷却），不能因 job 并发 4 直接并发打网关。
6. 只读备份工作区不得恢复消息/activity/WS 轮询；切回普通账号后必须恢复实时轮询并刷新。测试需用本地 fixture 验证 4 秒以上窗口无轮询增长。
7. 新版本部署后若 499 类问题仍在，先核对源账号已连接、OpenWA `CHAT_MEDIA_ARCHIVE_ENABLED=true` 与媒体是否超过 7 天/已删除，再查看任务失败原因分布；不要用降低网关槽位间隔的方式「提速」。

### 14.4 验证（本地隔离 fixture，不代表线上网关/真机）

- 服务端 299 项全部通过（带本机 ffmpeg；`archive-regression` 21 项；无 ffmpeg 时 1 项跳过）；翻译 34/34；浏览器回归 151/151；冒烟 ALL PASS。
- 只读备份工作区用例在打开会话后等待 4.6 秒，断言 `/conversations`、`/activity` 与 `/messages?after/limit=120` 请求数不增长，切回普通账号后 activity 轮询恢复；后台任务用例断言离开设置页后仍轮询并在完成时收到 toast。
- APK 0.9.116 / code 164，minSdk 26 / targetSdk 34，证书 SHA-256 保持 `bdf2a02b936e67171bec60b339bb7f3bcc5eb5c6179b0dfcdd3130ead28e02d1`；大小 5,608,986 字节，SHA-256 `788DEACFCE4824635E65E2C58843F2112AF36AA897D7AA5F35D19C061175E436`；APK 内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`。
- 未连接 Android 真机，覆盖安装、原生通知与真实服务器对 OpenWA 的 499 级补拉耗时需部署后实测；本次未向真实 WhatsApp 客户发送任何消息。

---

## 十五、0.9.117–0.9.118 备份自动关闭、长按关闭与隐藏

### 15.1 现象与根因

- 0.9.117 反馈：打开的备份页面到时间不会自动关闭，也无法手动关闭。根因是 0.9.115 的自动关闭只在离开备份视图时计时，停留备份页永远不计时，且没有关闭入口。
- 0.9.118 反馈：点「关闭备份」后备份按钮仍显示在账号栏，正常应关闭/隐藏；要求删除「关闭备份」按钮行，改为长按备份按钮（鼠标左键或手机触摸）3 秒提示确认，确定后关闭并隐藏，需要时再点对应备份的「打开备份」重新打开。根因是 0.9.117 手动关闭只调用 `selectAccount` 切回普通账号，没有把备份从 `workspaceAccounts` 移除，也没有持久化关闭状态。

### 15.2 修复（0.9.117 → 0.9.118 最终行为）

- 自动关闭：进入备份视图即计时（默认 1 分钟、0 关闭、0–120 分钟），到时 `closeActiveBackup` 把备份加入隐藏列表并切回普通账号、清空会话/消息/搜索；停留备份页同样关闭。
- 移除 0.9.117 的列表 `.backup-exit-bar` 提示条与聊天提示条「关闭备份」按钮。
- 长按关闭：`ConversationList` 的备份 chip 支持 Pointer Events 长按 3 秒（鼠标左键/触摸；移动 >10px、松开、离开、滚动、失焦或页面隐藏会取消），到时 App `closeBackup` 弹确认框；确定后写入 `localStorage['wa_backup_closed_ids']` 并从账号栏隐藏；当前备份则切回普通账号并清空打开会话和搜索；取消则保留并抑制误点击。备份按钮 `onContextMenu` 禁用系统长按菜单，CSS 禁用文本选择。
- 重新打开：仅通过「设置 → 备份」的「打开备份」→ `reopenBackup(id)` 清除隐藏标记 + `selectAccount(id)`，chip 重新显示并选中；隐藏状态刷新/重开后保持。
- 设置说明同步为「打开备份后自动关闭」并说明长按 3 秒可手动关闭、需要时重新打开。

### 15.3 以后必须遵守的规则

1. 自动关闭从进入备份视图即计时，不能依赖窗口失焦/离开页面；到时必须真正 `selectAccount` 离开归档账号并清空聊天/搜索，不得只隐藏界面。
2. 关闭备份后必须把备份从工作区账号栏隐藏并持久化（`wa_backup_closed_ids`），不能只切换选中账号；刷新/重开后仍隐藏，直到在设置里点「打开备份」。
3. 界面不再提供「关闭备份」按钮行/聊天按钮；手动关闭入口是长按备份按钮 3 秒并确认，鼠标左键与手机触摸都要支持；取消不能关闭或切换账号。
4. 关闭只隐藏并离开备份视图，不删除/修改备份、不产生对归档账号的写请求；只读 `preHandler`、不轮询、不触网关、翻译默认隐藏等红线不变。

### 15.4 验证（本地隔离 fixture，不代表线上服务）

- 服务端 299 项全部通过；翻译 34/34；浏览器回归 **154/154**（新增/更新：停留备份页自动关闭后按钮从账号栏隐藏且聊天/搜索清空、刷新后仍隐藏、设置里重新打开恢复 chip；鼠标长按 3 秒前不提示、确认后隐藏并清空聊天；390px 触摸长按 3 秒确认；桌面控件不再有「关闭备份」按钮；原离开后自动关闭用例保留）；冒烟 ALL PASS。
- APK 0.9.118 / code 166，minSdk 26 / targetSdk 34，证书 SHA-256 保持 `bdf2a02b936e67171bec60b339bb7f3bcc5eb5c6179b0dfcdd3130ead28e02d1`；大小 5,609,782 字节，SHA-256 `5408F027CECC57E6EB08096574643B3FD6A6EE46C7A8F687EDB615B3D6FD350A`；APK 内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`。
- 未连接 Android 真机；覆盖安装与真机长按手感/触控反馈需部署后确认，本次未向真实 WhatsApp 客户发送任何消息。

---

## 十六、0.9.119 翻译变慢与切换语言延迟

### 16.1 现象与根因

- 反馈：翻译速度比之前慢；修改翻译语言后不是立即生效，要等 4–5 秒才改过来。
- 根因 1（主）：`POST /api/translate/stream` 的 `Origin` 白名单只有 `CORS_ORIGINS`、Capacitor 与 localhost/127.0.0.1；生产站 `https://wa.sunseasteel.com` 的同源浏览器 POST 也携带 `Origin`，被 403 `origin not allowed`，前端 `doTranslate` 捕获流式失败后回退到非流式 `POST /api/translate`，必须等整段译文生成完（4–5 秒）才显示，逐字输出的体验消失。
- 根因 2：`changeDraftLang` 旧逻辑先等 PATCH `/api/conversations/:id` 返回（乐观更新顺序不当）再清旧预览/重译，且不中止旧请求，旧语言的迟到结果可能覆盖新预览；选「跟随对方」后走后台优先级识别，排队慢。
- 根因 3：`detect-language` 在没有语言时调用 `detectContactLanguage`，其 AI 识别默认走 `background` 槽位，容易排在后台批量翻译/整会话翻译后。

### 16.2 修复

- 服务端 `routes.ts`：`/api/translate/stream` 在保留 `CORS_ORIGINS`、Capacitor、localhost 白名单与对外站 403 的前提下，增加同源判断（`new URL(origin).host` 与 `Host` 或 `X-Forwarded-Host` 首项小写比较）；仅校验通过后回写 `Access-Control-Allow-Origin`。`detect-language` 路由传 `priority: 'interactive'`；`translation.ts` `detectLanguageByAi(text, configId?, priority)`、`service.ts` `detectContactLanguage` 的 `opts.priority` 透传。
- 前端 `Chat.tsx`：新增 `conversationRef`/`draftLangSeqRef`/`translateSeqRef`/`translateAbortRef`/`targetRef` 与 `draftTargetFor`；切换会话 cleanup 中止在途翻译；`changeDraftLang` 乐观更新两个下拉（`.pill-lang-select` 与 `.composer .lang-select`），先清旧预览并 abort 旧翻译，PATCH 失败按序号回滚旧语言并恢复旧预览；选「跟随对方」传 `force: true`；之前有预览或正在翻译时立即按新 target 调 `doTranslate({ target, restart: true, noCache: false })`；`doTranslate`/`hotkeyTranslate` 用当前会话、原文、`targetRef` 与请求序号 `stillHere()` 校验，陈旧响应丢弃且不触发非流式回退；early return 补 `setBusy(null)`。
- 注意：语言切换后新目标可复用其缓存；清掉的是旧语言的预览与请求，不要为了「立即生效」改成全量强制执行或绕过缓存。

### 16.3 以后必须遵守的规则

1. 任何新增的浏览器 `POST` 流式/SSE 路由（包括 `/api/translate/stream`）都不能只按 `CORS_ORIGINS` 白名单判断 `Origin`；生产站同源 `Origin` 必须放行（同时保留对外站 403）。如果反代改了 Host，需同时兼容 `X-Forwarded-Host`（取首个值），不要简单反射任意 `Origin`。
2. `Origin` 校验必须在触碰 AI 配置/发起上游请求之前；只有校验通过才写 `Access-Control-Allow-Origin`。
3. 语言下拉切换必须先乐观更新并清掉旧预览/中止旧请求，再发 PATCH；PATCH 失败回滚并恢复旧预览；任何翻译响应都必须校验会话、原文、目标语言与请求序号，陈旧响应不能回填预览，也不能让旧流式请求的回退覆盖新结果。
4. 交互式语言识别/手动翻译必须走 `interactive` 优先槽位，不能排进后台批量翻译队列。
5. 测试要覆盖：同源 Origin SSE 200、代理 `X-Forwarded-Host` 200、外站 403 不触达 AI；PATCH 挂起时两个下拉立即更新且旧预览消失；旧语言迟到结果不覆盖；PATCH 失败回滚。

### 16.4 验证

- 服务端 300/300（`audit-fixes-regression` 新增同源/代理 Origin 流式用例）、翻译 35/35（新增交互式语言识别优先用例）、浏览器回归 157/157（新增 3 个草稿语言切换用例；另将备份只读翻译用例改为等待创建备份 toast 消失后再点「译」，避免被底部提示条拦截）、冒烟 ALL PASS。
- APK 0.9.119 / code 167，minSdk 26 / targetSdk 34，证书 SHA-256 保持 `bdf2a02b936e67171bec60b339bb7f3bcc5eb5c6179b0dfcdd3130ead28e02d1`；大小 5,610,274 字节，SHA-256 `3E1C662DED352A5BD4868D8B6B98F1FF1E22C270C8190BDBF874C54003B3B222`；APK 内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`。
- 未连接真实服务器/真机；同源放行与切换行为由本地隔离 fixture 验证，部署后需在 `https://wa.sunseasteel.com` Ctrl+F5 实测流式翻译与切换语言。

---

## 十七、0.9.120 翻译速度对齐浏览器插件

### 17.1 现象与根因

- 反馈：同一模型、同一网络下，wa-crm 的翻译速度明显不如同目录的浏览器插件 `WhatsApp话术助手自己开发`（插件单条译文约 1–4 秒就开始显示，整会话翻译逐条冒出来）。
- 对照确认：两边使用同一个中转 `http://43.159.129.164:7865/v1` 与同一个模型 `gemini-2.5-flash:free【POIXE】`、temperature 0.2；单请求耗时相近且波动大（约 1.4–6 秒），中转对 `stream:true` 也整包返回（ttfb≈total），请求体/提示词差异在噪声内，**不是模型或提示词导致变慢**。
- 根因 1（主，并发上限）：服务端 `AI_CONCURRENCY` 默认 4，全局共享；插件 `TranslationQueue` 并发 10，手动点击 `highPriority` 插队。同中转并发实测：插件式 payload 10 并发 8 条约 4.5 秒，服务端旧上限 4 并发 8 条约 9.3 秒；批量翻译时所有手动点击/草稿还要在队列里等。
- 根因 2（批量整批等待）：`translateConversationMessages` 旧实现 8 workers，整批结束才广播 `messages.translated`，前端 `translateAll` 等 POST 全部返回才刷新并展开译文；批量期间页面没有逐条进度。
- 根因 3（单条非流式）：「译」只调非流式 JSON，要等整条 AI 返回并保存后才显示，没有流式占位。
- 根因 4（草稿阻塞检测）：草稿选「跟随对方」且联系人语言为空或旧默认 `en` 时，`doTranslate` 先阻塞 `await detect-language` 再发流式翻译，多等一轮 AI；入站自动语言识别与自动翻译也在占用后台槽位。
- 插件对照：语言判断是本地脚本启发式（`detectLanguage` 看字符/重音），不调 AI；最近 10 条自动翻译从最新开始后台并发；手动点击优先；SSE 增量显示。

### 17.2 改造

- 服务端 `translation.ts`：`AI_CONCURRENCY` 默认 4→10（fallback 也 10，`AI_CONCURRENCY` 环境变量仍可覆盖）；保留 `withAiSlot` 的 interactive 优先队列与单交互溢出槽语义，后台请求不超过上限、交互请求不排在满批后台之后；其余限流/超时/分块/缓存/竞态保护全部保留。
- 服务端 `service.ts`：`translateConversationMessages` workers 8→10，每条消息保存成功立即 `broadcast({ type: 'message.updated', conversationId, message: messageDto(updated) })`，保留整批结束的 `messages.translated`；`translateMessage` 新增 `opts.onPartial`，传入时走 `streamTranslateText({ text, target, noCache }, onPartial)`，未传时行为与旧版一致。
- 服务端 `routes.ts`：抽出 `streamOrigin`/`startEventStream`/`eventStreamSender`/`endEventStream`，供 `/api/translate/stream` 与 `POST /api/messages/:id/translate` 共用；`/api/messages/:id/translate` 默认仍返回 JSON，仅当 `body.stream === true` 或 `Accept` 含 `text/event-stream` 时写 SSE：`partial` 帧、`done: { done: true, message }`、错误帧 `{ error, code }`；Origin 校验与 403 在触碰 AI 之前，跨站不触达上游；归档账号 `preHandler` 仍放行该派生接口。
- 前端 `Chat.tsx`：新增 `partialTranslations`（仅按消息 id 字符串传入 `MessageRow`，不污染消息缓存/不触发整列表重渲染）；`translateOne` 用 `fetch` 请求 `/messages/:id/translate` 带 `{ noCache, stream: true }` 与 `Accept: text/event-stream`，SSE 增量写 `partialTranslations`，完成用 `done.message`（缺则用 `done.text` 兜底）调 `onMessageUpdated` 并清 partial，失败清 partial 回滚旧译文并 toast，保持 `translating` 期间按钮显示 `…`；响应为 JSON 时直接当 `Message` 处理（兼容旧服务与现有 fixture）；`translateAll` 点击时立刻把当前消息 ids 乐观加入 `shownTranslations`，随服务端逐条 `message.updated` 逐条显示，结束后仍在 `onRefreshMessages` 后补加 ids 并 toast 汇总；`showVoiceTranslation` 与按钮的「重译」只在 `shownTranslations.has(id)` 且已有译文（`translation` / `transcriptTranslation`）时成立，强制 `noCache:true`。
- 前端 `Chat.tsx` 草稿：`doTranslate` 去掉对 `detect-language` 的阻塞 `await`，语言检测与首轮流式翻译（用当前目标语言 `contact.language || 'en'`）并行发起；检测返回后仍校验会话、原文、请求序号、`draftLang === 'contact'`，若语言不同则更新联系人并 `doTranslate({ target: detected.language, restart: true, noCache: false })` 复用新语言缓存；选「跟随对方」下拉的 `force:true`、interactive 优先、陈旧响应校验规则不变。
- 前端 `MessageList.tsx`：`Props`/`RowProps` 增加 `partial`；展示译文时优先 `shownTranslations.has(id)` 下的 partial；语音/文本「重译」标签与 force 参数按「已显示且已有译文」判断，避免批量乐观展开未译消息显示「重译」；只读备份仍只显示原文、点「译」后才显示，切换会话/重进清空。

### 17.3 以后必须遵守的规则

1. `AI_CONCURRENCY` 默认 10 与插件并发一致；不要把交互式手动翻译降回后台优先级，也不要为提速绕过 `withAiSlot`、去掉转写/翻译共享上限或让后台超过上限。
2. 新增任何消息级流式接口都必须与 `/api/translate/stream` 共用同一套 Origin 校验（放行 `Host` / `X-Forwarded-Host` 首项同源，保留白名单与外站 403），校验在写响应头/发起 AI 请求之前；SSE 被 hijack 后的错误只能走 `data:` 错误帧并 `end`。
3. `/api/messages/:id/translate` 默认 JSON 兼容不能破坏；只有显式 `stream:true` 或 `Accept: text/event-stream` 才走 SSE。
4. 前端流式翻译的 partial 只能存在 Chat 本地状态，不能写进消息缓存或替换持久化译文；完成/失败/切会话必须清理 partial；失败不能清掉旧译文。
5. 批量翻译不能只在整批结束时刷新：每条消息保存后立即广播 `message.updated`，前端乐观展开并逐条填充；结束仍刷新列表并提示汇总。
6. 语言下拉「跟随对方」的乐观更新、清旧预览、abort 旧请求、PATCH 失败回滚、`force:true`、陈旧校验与检测到不同语言后 `noCache:false` 重译全部保持；并行检测不得绕过这些校验。
7. 「重译」必须只在已显示且有已有译文时出现并强制绕缓存；批量乐观展开但尚无译文的消息仍显示「译」。

### 17.4 验证

- 服务端 301/301（新增消息 SSE 路由同源/代理 Origin 200、外站 403 不触达 AI、默认 JSON 兼容用例）、翻译 38/38（新增批量逐条 `message.updated`、`translateMessage onPartial` 流式增量与保存、默认并发 10 上限子进程用例）、浏览器回归 160/160（新增单条流式 partial 先显示与完成替换、翻译本会话在 POST 未返回时逐条 `message.updated` 已显示且 toast 未提前出现、草稿「跟随对方」并行检测不阻塞首轮流式且检测到不同语言后以 `noCache:false` 重译用例）、冒烟 ALL PASS。
- APK 0.9.120 / code 168，minSdk 26 / targetSdk 34，证书 SHA-256 保持 `bdf2a02b936e67171bec60b339bb7f3bcc5eb5c6179b0dfcdd3130ead28e02d1`；大小 5,611,322 字节，SHA-256 `21C0787CD26BAA8ABD5F3B38522F012B9DA46A85D7D46C5671C7B07906FD41F2`；APK 内 18 个网页文件与 `web/dist` 一致、无 `.br/.gz`（另有 `cordova.js`/`cordova_plugins.js` 占位，共 20 个 public 文件）。
- 未连接真实服务器/真机；并发/流式由本地隔离 fixture 与本地中转测速验证，部署后需在 `https://wa.sunseasteel.com` Ctrl+F5 实测；若线上服务器环境变量曾显式设置 `AI_CONCURRENCY=4`，需改为 `10` 或删除该变量后重启 `wasapp-api`。

## 18. 输入框（草稿）翻译仍然慢（0.9.121）

### 18.1 现象与根因

- 用户反馈：0.9.120 后「翻译本会话」变快了，但输入框草稿翻译仍然慢。
- 代码侧核实到的额外耗时与竞态：
  1. **语言检测重复/抢溢出槽**：打开已设为「跟随对方」且联系人语言仍是旧默认 `en` 的会话时，open-chat effect 立即 `POST detect-language`；点翻译时 `doTranslate` 又发一次 `POST detect-language`，前端未共享在途请求。后台 10 槽占满时交互式只有 1 个溢出槽，检测先占用会让草稿流排队一轮；服务端 `languageDetectInFlight` 只存 Promise，后台入站识别先创建的任务被交互式加入后无法原地提升优先级。
  2. **检测重启竞态**：`doTranslate` 的 detect `.then` 先 `await onConversationUpdated(merged)` 再比较 `nextTarget === targetRef.current`；合并联系人语言后 React 重渲染会把 `targetRef.current` 刷成新语言，导致误判「语言未变」而漏掉按新语言重启（现有测试因 React 18 批处理延迟未暴露）。
  3. **自动模式曾额外检测**：0.9.121 开发中一度给自动模式的中文草稿也加了 AI 检测，这会给默认联系人语言 `en` 的每次新会话阅读/翻译增加一轮 AI 往返，与插件直接按已知目标语言翻译不一致；最终移除（自动模式只在联系人语言已知时单次请求，旧 `'auto'` 持久值按自动处理）。
  4. **F4 二次强制重译走非流式**：5 秒内重复按热键走 `POST /api/translate`，要等整段译文返回；改为走流式 `doTranslate({ noCache: true, keepPreviewOnError: true })`。
  5. **提示词/模型**：本地对同一中转的 A/B 测速显示服务端当前提示词与插件精简提示词延迟差异在噪声内（current 首块中位 976ms vs plugin 1099/1139ms），因此不改默认提示词与缓存 key；单条草稿绝对延迟主要由模型/中转发一次请求决定（本机实测 `gemini-2.5-flash:free【POIXE】` 约 1.2–1.8s，有时 4–6s；`gpt-4.1-mini【AI8直连】` 约 4.8–6.9s；插件备份里曾用的 `llama-3.3-70b-versatile【Grop】` 在当前中转已 404）。批量会话翻译变快来自并发 10 + 逐条 `message.updated`，不代表单条请求变快。

### 18.2 修复（0.9.121）

- `web/src/components/Chat.tsx`：
  - 新增 `OPEN_CHAT_DETECT_DELAY_MS = 300` 与 `detectInFlightRef`；`detectContactLanguage(conv, { force })` 按 `conv.id:contact.id` 共享在途 Promise（`force:false` 可复用任意在途检测；`force:true` 不复用旧的普通检测），open-chat 自动补识别与 `doTranslate` 共用同一请求；`changeDraftLang('contact', force:true)` 仍强制重新识别。
  - `doTranslate` 捕获起始会话/语言/目标；把 `startLanguageDetect` 定义提前，只有在流式 `fetch` 已发出（或流式失败进入 catch）后才调用，保证草稿流请求先占用交互槽位；检测回调用局部 `target`（本次起始目标）比较 `nextTarget`，保留 convId、`draftLang` 配置、原文、请求序号校验，语言不同仍 `doTranslate({ target, restart: true, noCache: false })`。
  - `needsLanguageDetect` 仅针对 `draftLang === 'contact'` 且联系人语言为空/旧默认 `en`；自动模式（`''`/null）不再额外检测。open-chat effect 也只在 `contact` 下运行。
  - 新增 `keepPreviewOnError` 选项；`hotkeyTranslate` 5 秒内二次强制重译改走 `doTranslate({ noCache: true, keepPreviewOnError: true })`，保留失败时旧预览；失败不会留下 partial。
- `server/src/translation.ts`：`AiSlotOptions` 导出为接口；`detectLanguageByAi(text, configId, priority)` 兼容字符串或共享 options 对象，`withAiSlot` 使用同一对象（排队中的 waiter 被交互式提升时 `releaseAiSlot` 会按最新 `priority` 优先唤醒）。
- `server/src/service.ts`：`languageDetectInFlight` 存 `{ promise, options }`；已有任务被 `priority: 'interactive'` 加入时执行 `job.options.priority = 'interactive'` 原地提升；超时/失败/完成后清理不变；仍复用 `AI_CONCURRENCY` 与单溢出槽。
- `scripts/ui-regression.test.mjs`：`pageFor` 支持加载前设置 `draftLangByConv`；新增/更新用例：自动模式中文草稿单次流式直达联系人语言且 0 次 detect、打开「跟随对方」会话与草稿翻译共享单一在途 detect 且首流不被阻塞、F4 二次重译走 SSE 且 `noCache:true`、失败保留旧 preview。
- `scripts/translation-performance-regression.test.mjs`：新增「后台入站排队中的语言识别被交互式同联系人请求原地提升且只发一次 AI」。

### 18.3 以后必须遵守的规则

1. 打开会话的自动语言补识别与草稿翻译的语言检测必须共享同一在途请求；交互式加入后台同联系人识别时必须能原地提升优先级，且不得为提升绕过 `withAiSlot`/`AI_CONCURRENCY`/单溢出槽。
2. 草稿流式请求必须先于语言检测发出；检测回调不得用 `targetRef.current` 判断是否重启，必须与本次请求起始目标比较，并保留会话/草稿配置/原文/请求序号校验；检测到新语言的重启仍用 `noCache:false`。
3. 自动模式不得为每次中文草稿翻译额外触发 AI 语言检测；「跟随对方」选择时的强制 `force:true` 识别与 toast 语义保持不变。
4. F4 热键重复重译必须继续走流式接口（`noCache:true`），失败时保留旧预览、不得留下 partial/旧语言结果。
5. 不修改默认翻译提示词与缓存 key；自定义 `system_prompt`、三反引号原文、`max_tokens` 约束保持。

### 18.4 验证

- 服务端 **301/301**（分组回归 291 通过（其中 `account-stability` 单独重跑 35/35 通过）+ `status-api-compat` 9/9；全部 `OPENWA_READ_INTERVAL_MS=0`、独立临时库）、翻译性能回归 **39/39**（新增「交互式语言检测原地提升同一排队中的后台检测」）、浏览器 UI 回归 **164/164**（新增自动模式 0 次检测单流直达、打开「跟随对方」会话与草稿翻译共享在途检测且首流不被阻塞、F4 二次重译走 SSE+`noCache:true`、失败保留旧预览）、`scripts/smoke-test.mjs` **ALL PASS**。
- APK **0.9.121 / code 169**，minSdk 26 / targetSdk 34，沿用原签名（V2，证书 SHA-256 `bdf2a02b936e67171bec60b339bb7f3bcc5eb5c6179b0dfcdd3130ead28e02d1` 未变）；大小 **5,611,598** 字节，SHA-256 `317CDE1011349447FC28C12A3A40EDB0260A0F62890A6219C4242B256774283A`；包内 18 个网页资源与 `web/dist` 原始文件哈希一致、无 `.br/.gz`（共 20 个 public 文件，含 `cordova.js`/`cordova_plugins.js`）。
- 未连接真实服务器/真机；单条草稿的真实延迟仍受线上 AI 配置/模型与中转影响，部署后需 Ctrl+F5 在 `https://wa.sunseasteel.com` 实测。

## 19. 消息收取慢、WhatsApp 网页版已打开但工作台没加载出来（0.9.122）

### 19.1 现象与根因

- 用户反馈：会出现消息收取比较慢的情况；在 WhatsApp 网页版已经打开某个对话并看到消息，工作台里对应对话还没加载出来。消息速度和对话速度是最重要的。
- 代码侧根因：
  1. **工作台只等 webhook，不主动补拉**：实时消息依赖 OpenWA webhook；webhook 迟到/丢失、网关重试、断线重连，或消息是在 WhatsApp 网页版/手机上发出的（不一定产生与 CRM 存储格式一致的 webhook），工作台打开会话时只读本地 SQLite（`GET /conversations/:id/messages`），没有任何从网关数据库补拉最新一页的路径，只能等人工「同步历史/同步全部」。所以会出现「WhatsApp 网页版已有，工作台没有」。
  2. **每条新消息的后缀去重全表扫描**：`findMessageRow` 精确 ID 未命中后执行 `WHERE account_id = ? AND wa_message_id LIKE '%hash' ORDER BY created_at DESC LIMIT 1`，没有可用索引，等于每条新消息（入站、出站、同步）都扫描并排序整个账号的所有消息；消息量越大越慢，Node 单线程同步阻塞会拖慢 webhook 响应和所有接口。`routes.ts` 的 ack/receipt/edit 兜底也是同样的全表扫描。
  3. **SQLite 每条写入都 fsync**：WAL 模式未设 `synchronous=NORMAL`（默认 FULL），webhook 一条消息会多次自动提交，云盘上每条都等落盘。
  4. **前端每条消息触发整个会话列表下载**：`message.new`/`message.updated`/`conversation.updated` 即使已本地更新预览/角标/消息，仍 `debouncedRefreshList()` 拉取全部会话（最多 2000 条）；账号会话多或弱网时，列表请求与打开会话、发消息、WS 抢连接，拖慢对话切换。
  5. **多个新会话并行全量历史同步**：`scheduleAutoSync` 对新会话 1.5 秒后直接启动全量历史遍历（最多 10000 条、每页 100、每页间隔 750ms），多个新联系人同时来消息时互相抢占网关读取通道。
- 说明：本次无法直接登录生产服务器查看 `journalctl` / 网关日志，以上基于 0.9.121 线上版本代码与本地隔离复现；线上 webhook 本身若被网关/网络延迟，第 1 条主动补拉可兜底。

### 19.2 修复（0.9.122）

- **服务端 `providers/openwa.ts`**：`listMessagesPage` 新增选项 `{ fast?: boolean; timeoutMs?: number; retries?: number }`，补拉走交互快车道（`fast`）并设置 8 秒超时、0 重试，仍受每网关 750ms 间隔与 429 冷却约束。
- **服务端 `service.ts`**：
  - 新增 `catchUpConversationLatest(conversationId, { force?, limit? })`：每会话单飞 + 3 秒节流（`LATEST_CATCH_UP_INTERVAL_MS` 可调）；跳过归档/非 OpenWA/无 sessionId；兼容 `historyChatCandidates` 的 `@lid`/`@c.us` 方言（找到有数据的候选即停）；只读最新一页（默认 100 条），按旧→新顺序 `ingest(..., { silent: true, translate: false, history: true })` 静默入库；更新 `last_synced_at`；有新消息才广播 `history.synced`；网关异常在内部吞掉返回 `{ inserted: 0 }`，不让打开会话报错或转圈。
  - `findMessageRow(accountId, waMessageId, conversationId?)`：精确 ID（唯一索引 `idx_messages_wa`）→ 短 ID 精确（同一唯一索引）→ 仅在 `conversation_id` 内 `LIKE '%hash'`（走 `idx_messages_conv` 范围，不再按账号全表扫描+排序）；新建会话没有本地会话行时直接返回未命中。`ingest` 复用已有的 `existingConversation` 查询结果；发送/转发/相册/媒体发送都传入所属会话 id。
  - `scheduleAutoSync` 增加队列，同一时刻只运行一个后台全量历史同步，结束后间隔 1.5 秒再跑下一个。
- **服务端 `routes.ts`**：
  - 新增 `POST /api/conversations/:id/sync-latest`（`scopedConversation` + `staffAccountId` 作用域；归档账号仍被 `preHandler` 403 拦截；返回 `{ inserted, skipped? }`）。
  - `findMessageByWaId` 增加短 ID 精确匹配与可选 `rawChatId`（传入时只在该会话内做后缀匹配；`message.edited`/`reaction`/`receipt` 传 `data.chatId`）；`message.ack`/`message.failed` 同样先短 ID 精确，再按 chatId 限定范围，无 chatId 时保留原兜底。
- **服务端 `db.ts`**：连接初始化设置 `PRAGMA synchronous = NORMAL`（WAL + NORMAL，应用崩溃仍安全，仅断电可能丢最后一个事务）。
- **前端 `App.tsx`**：
  - 新增 `syncConversationLatest(id, { force? })`：只对当前工作区普通账号会话生效（`readOnlyRef`/归档工作区直接跳过；不创建未读/不提醒）；前端节流（WS 正常 8 秒、静默 >8 秒 4 秒）；`POST /conversations/:id/sync-latest` 返回 `inserted > 0` 时刷新当前消息与列表。打开会话（`force: true`，与本地 80 条首屏加载并行）、WS `onopen` 重连、`wake`（focus/visibility/pageshow）、可见聊天 4 秒轮询 tick 都会触发；服务端仍有单飞与 3 秒节流。
  - `handleRealtimeEvent`：已知会话的 `message.new` 直接本地更新预览/未读/排序/消息，不再拉全量列表；`message.updated` 若是最新消息本地更新预览文本/译文；`conversation.updated` 携带完整快照且会话已存在时只本地应用，只有未知会话/无快照/其他旧事件才 `debouncedRefreshList()`；新增 45 秒低频列表对账定时器兜底；`activity` 轮询/WS 断线逻辑保持不变。
  - 只读备份工作区仍不轮询消息/activity/WS 补漏，也不发 `sync-latest`。

### 19.3 以后必须遵守的规则

1. 打开会话/查看会话必须有网关最新页兜底，但只走最新一页快车道、单飞+节流；不能因此做全量历史遍历或阻塞本地首屏；补拉必须静默（不制造未读、不提醒），并保持网关 `@lid`/`@c.us` 方言兼容与 429/超时/无 session 安全返回；只读备份绝不触发。
2. 消息 ID 兜底匹配不能按账号全表 `LIKE` 扫描：必须先用唯一索引精确/短 ID 精确；后缀匹配限定在所属会话（或事件给出的 chatId）内；新会话跳过。
3. 已存在的会话不能因每条消息/译文更新重新下载完整会话列表；本地预览、未读角标、排序必须即时正确，未知会话才补拉列表，并保留低频对账兜底。
4. 自动历史同步必须排队单并发，不能多个新会话同时抢占网关读取通道。
5. SQLite 维持 WAL + `synchronous=NORMAL`；不要改回每条写入 fsync，也不要把写操作放回读请求路径。

### 19.4 验证

- 服务端新增用例：`history-avatar-regression.test.mjs`（补拉缺失/手机发出消息静默入库、无未读、单飞/节流、`force` 再拉、路由 `sync-latest`）、`message-pipeline-regression.test.mjs`（短 ID 去重限于同会话，跨会话不误删）、`auth-isolation-regression.test.mjs`（员工不能访问外账号 `sync-latest`）。
- 浏览器回归更新/新增：打开会话触发 `sync-latest` 并显示补拉消息、已知会话消息本地更新不下载列表、只读备份不发 `sync-latest` 且列表/activity/消息请求不增长。
- 验证结果：服务端 **304/304**（分组回归 295 通过 + `status-api-compat` 9/9）、翻译性能回归 **39/39**、浏览器 UI 回归 **165/165**、`scripts/smoke-test.mjs` **ALL PASS**。
- APK **0.9.122 / code 170**，minSdk 26 / targetSdk 34，沿用原签名（V2，证书 SHA-256 `bdf2a02b936e67171bec60b339bb7f3bcc5eb5c6179b0dfcdd3130ead28e02d1` 未变）；大小 **5,612,194** 字节，SHA-256 `E18850ED1F3E338EE74BFC44A6CB5559C96FB999EEC9F51C64AFCB5A95E1215E`；包内 18 个网页资源与 `web/dist` 哈希一致、无 `.br/.gz`（共 20 个 public 文件）。
- 未连接真实服务器/真机；部署后需在 `https://wa.sunseasteel.com` Ctrl+F5 实测，并观察 `journalctl -u wasapp-api | grep '\[slow\]'` 是否还有慢请求。

## 20. 滚动卡顿、未读回弹、通知名称与译文编辑（0.9.123）

### 20.1 现象与根因

1. **滑动聊天消息卡顿、不连贯**：
   - 打开会话的 4 秒游标轮询用 `after = newest.createdAt - 2000` 故意回看 2 秒，返回的总是包含最新消息；前端只比较对象引用，JSON 解析的新对象永远“不同”，于是每 4 秒都把重叠消息替换一次 → `setMessages` → `scheduleMessageSnapshot` 同步 `JSON.parse`/`stringify`/写入 localStorage 中最多约 1.8MB 的快照。滚动时每 4 秒出现一次明显卡顿。
   - 滚动事件走 React 合成 `onScroll`，每个滚动事件都读 `scrollHeight/scrollTop/clientHeight` 并调用 `setShowJump`；消息区同时存在 `pinToBottom('smooth')` 的即时 `scrollTop` 写入 + rAF + 80/320ms 定时器 + 平滑动画混用，`ResizeObserver` 内容变化回调也直接同步写 `scrollTop`，正常消息到达/图片加载时会和手动滚动互相抢位置。
2. **未读标消失约 3 秒后又出现**：
   - `/read` 服务端在清零本地 `unread` 后还 `await` 网关 `markRead`（最长 20 秒），慢时请求长期占用连接；前端只有一次不可见的 fire-and-forget POST，失败后不会重试，下一次列表刷新又把服务端未读带回。
   - `loadConversationList` 不校正当前可见会话的 `unread`；`conversation.updated` 快照在查看时虽本地显示 0 但不重新确认；用户正在看的会话消息到达后 1200ms 才发 `/read`，期间列表响应可能带回服务端瞬时的 `unread=1`。
   - `/api/activity` 里服务端标明已读（`unread:false`）的消息仍被 `updateConversationPreview` 在本地 +1，造成幽灵未读。
3. **个别客户通知不显示名称**：客户保存的名称是 `.` 这类纯标点占位名（截图里的 `+91 882 837 37 48` / 名称 `.`）。`message.new` 与 `/api/activity` 直接透传 `contacts.name`；桌面通知 `usableName('.')` 为假后落到「新消息」，安卓原生服务缓存过滤后标题退化为「WA 客服台」，没有像 WhatsApp Web 那样回退到手机号。
4. **输入框译文不能直接改**：预览条只有「发送译文 / 重新翻译 / 取消」，想改一个词只能重新翻译原文，缺少把译文放回输入框编辑的入口。

### 20.2 修复（0.9.123）

- **滚动**（`web/src/App.tsx`、`web/src/components/Chat.tsx`、`web/src/styles.css`）：
  - 游标轮询已有消息先做 `JSON.stringify` 等价比较，无变化不替换对象；`scheduleMessageSnapshot` 延迟后用 `requestIdleCallback`（不支持时立即）写入，并在切会话/卸载清理 idle handle。
  - 消息区改用原生 `scroll`/`wheel`/`touchstart`/`touchmove`/`touchend`/`touchcancel` passive 监听，滚动逻辑 rAF 合并为每帧一次（向上滚动方向在 passive listener 内同步记录，避免 rAF 的图片布局校正把视口抢回底部），`showJump` 仅在布尔值变化时 setState；`loadEarlier` 用 ref 同步防重入。
  - `MediaInline` 的自动加载只在该气泡首次可见时启动一次，不再因图片解码/布局使可见性抖动而 abort 后重复请求同一张预览图（修复了 `img-new` 被请求两次和滚动抖动）。
  - `pinToBottom` 跟随模式改为即时 + 单次 rAF 校正，不再与 smooth 动画/定时器混用；仅「跳到最新消息」按钮使用平滑滚动；ResizeObserver 改为每帧最多一次 rAF 写入；`.messages` 增加 `will-change: scroll-position`、`touch-action: pan-y`、`-webkit-overflow-scrolling: touch`。
- **未读**（`server/src/service.ts`、`web/src/App.tsx`）：
  - `markConversationRead` 本地清零+广播后立即返回，网关 `markRead` 改为后台 fire-and-forget（失败吞掉）。
  - 新增 `sendReadReceipt(conversationId, attempt, skipVisibility)`：立即/定时确认已读，失败按 700ms 递增重试最多 3 次；打开会话（skipVisibility=true）与可见聊天新消息（300ms 防抖）都使用它；成功后确保当前行 unread=0。
  - `loadConversationList` 对当前可见且非归档的会话行强制 `unread:0` 并重新确认；`conversation.updated` 快照在可见聊天带 `unread>0` 时调度确认；`pollActivity` 传递 `read: item.unread === false`，`updateConversationPreview` 对服务端已读消息不增加未读；`scheduleReadReceipt` 延迟由 1200ms 降为 300ms。
- **通知名称**（`server/src/service.ts`、`web/src/App.tsx`、`KeepAliveService.java`）：
  - 服务端新增 `contactNotificationName(contact, isGroup)`：名称可用则用名称，占位名/空名对单聊回退 `+<waId 数字>`（无号码时用可用的 pushName），群聊回退「群组」；`message.new` 各处广播（入站、媒体发送、转发、文本发送）与 `/api/activity` 的 `contactName` 全部使用。
  - 桌面通知在事件/本地会话联系人名称都不可用时使用 `contactTitle(conv.contact, conv.isGroup)`（格式化手机号），不再显示「新消息」/`.`。
  - 安卓 `KeepAliveService` 刷新名称缓存时对占位名回退 `+号码`；只缓存 `usableName` 为真的 contactName。
- **译文编辑**（`web/src/components/Chat.tsx`、`web/src/styles.css`）：
  - 译文预览操作区新增「编辑」按钮（`IconEdit` + 文字，`aria-label="编辑译文"`，`title` 说明填入输入框修改），桌面/手机可见。
  - 点击后 `editPreview()` 中止并作废旧翻译序号、把译文写入 `text`/`textRef`、清空 preview/error、更新 `targetRef` 与 mention、下一帧聚焦输入框并把光标放到末尾、自动增高；随后发送走普通 `doSend()`（直接发送修改后的译文，不会再次自动翻译）。
  - 小屏（≤380px）缩小预览按钮内边距/字号，360px 下按钮和预览条不超出视口、无横向溢出。

### 20.3 以后必须遵守的规则

1. 轮询合并已有消息必须先比较内容，无变化不得触发 `setMessages` 或快照写入；消息快照写入必须异步/空闲调度，不能阻塞滚动帧。
2. 消息区滚动监听必须 passive + rAF 合并；跟随底部只能 rAF 合并写入，不得与平滑滚动动画/多个定时器混用；图片/翻译布局变化也只能在 rAF 里校正且仅限跟随模式。
3. 已读必须本地状态与服务器收敛：失败要重试；当前可见会话的任何列表/快照响应都不得显示未读角标，并要重新确认 `/read`；服务端 `/read` 不得阻塞等待网关；服务端已读消息不得在活动轮询里增加本地未读。
4. 占位联系人名（`.`/纯标点/空/群成员等）的通知标题必须回退手机号（群聊回退群名/群组）；服务端广播、activity、安卓原生、桌面通知保持一致。
5. 预览条编辑按钮必须同时支持桌面与 360px 手机且不横溢；编辑后填入原文位置、清空预览、聚焦输入框，发送时直接发送修改后的文本不再二次翻译。

### 20.4 验证

- 服务端：分组回归 **296/296** 通过 + `status-api-compat` **9/9** 通过（共 **305/305**）；`message-pipeline-regression.test.mjs` 新增「占位名 `.` 在 `message.new` 与 `/api/activity` 中回退 `+号码`」。
- 翻译性能回归 **39/39**；浏览器 UI 回归 **169/169**（新增：失败 `/read` 重试且打开会话无未读回弹、陈旧列表响应不能把未读标放回当前可见会话、编辑译文按钮桌面/360px 手机可用且发送修改后文本、占位名通知回退手机号；媒体按可见加载、滚动不跳回、打开清零等既有用例全部通过）。
- 冒烟 `scripts/smoke-test.mjs` **ALL PASS**。
- APK **0.9.123 / code 171**，minSdk 26 / targetSdk 34，沿用原签名（V2，证书 SHA-256 `bdf2a02b936e67171bec60b339bb7f3bcc5eb5c6179b0dfcdd3130ead28e02d1` 未变）；大小 **5,613,402** 字节，SHA-256 `A8F6DAE94F4AB909C756A3B335184BC3C3865323B432BB611F614A8E8CB927F6`；包内 18 个网页资源与 `web/dist` 哈希一致、无 `.br/.gz`（共 20 个 public 文件）。
- 未连接真实服务器/真机；部署后需在 `https://wa.sunseasteel.com` Ctrl+F5 实测滚动和未读表现，安卓用新 APK 覆盖安装。

## 21. 译文编辑快捷键设置（0.9.124）

- **需求**：在设置里增加「译文编辑按钮」的快捷键，可选 F1–F12，可自定义，默认记住。
- **实现**：
  - `server/src/routes.ts`：`GET /api/settings` 新增 `editPreviewHotkey: pref('edit_preview_hotkey', 'F2')`；`STAFF_SETTING_FIELDS` 加入 `editPreviewHotkey`（员工可保存自己的偏好）；`PUT /api/settings` 校验 `^F([1-9]|1[0-2])$`（空值回落 F2），写入 `settings`/`staff_settings`，非法值忽略保持原值。
  - `web/src/types.ts` / `web/src/App.tsx`：`SettingsInfo` 与 `DEFAULT_SETTINGS` 增加 `editPreviewHotkey: 'F2'`。
  - `web/src/components/Settings.tsx`：设置 → 偏好新增「译文编辑快捷键」下拉（F1–F12，`aria-label="译文编辑快捷键"`），沿用 `updatePrefs` 乐观更新+串行 PUT 自动保存（刷新后由 `/api/settings` 取回）；提示文案说明默认 F2 及用法。
  - `web/src/components/Chat.tsx`：新增窗口级 `keydown` 监听（仅在 `preview` 存在、非 `busy`、非只读时生效，忽略 `defaultPrevented`/重复/带 Ctrl/Alt/Meta，忽略来自 `.settings-page`/`.sheet`/`.media-viewer` 的按键），按配置快捷键执行 `editPreview()`；输入框 `onComposerKeyDown` 中预览存在且命中编辑快捷键时优先编辑并 `preventDefault`（与翻译快捷键冲突时编辑优先）。编辑按钮 `title` 同步显示当前快捷键。
- **自动化验证**：`scripts/staff-access-regression.test.mjs` 验证员工默认 `F2`、PUT `F9` 后 GET 记住、非法值不改动；`scripts/ui-regression.test.mjs` 新增测试验证默认 F2 可把预览移入输入框、在设置里改成 F9 后自动保存、旧 F2 失效而 F9 生效、刷新后设置仍为 F9；既有编辑按钮桌面/360px 手机用例通过。
- **验证结果**：服务端 **305/305**（分组 296 + `status-api-compat` 9）、翻译性能 **39/39**、浏览器 UI **170/170**、冒烟 **ALL PASS**。
- APK **0.9.124 / code 172**，minSdk 26 / targetSdk 34，沿用原 V2 签名（证书 SHA-256 `bdf2a02b936e67171bec60b339bb7f3bcc5eb5c6179b0dfcdd3130ead28e02d1` 未变）；大小 **5,613,766** 字节，SHA-256 `93BDF2D18A800803118845BCC7676F89879D9718614628461F2A71FC58433EA2`；包内 18 个网页资源与 `web/dist` 哈希一致、无 `.br/.gz`（共 20 个 public 文件）。
- **红线**：只允许 F1–F12；默认 F2 与翻译默认 F4 不冲突；设置自动持久化（管理员/员工各存其位）；不得在设置页/弹窗/查看器内触发；编辑后行为保持 0.9.123（填入输入框、清预览、聚焦、发送不再二次翻译）。

## 22. 发送显示两条、消息闪烁撕裂与文件无法缩放（0.9.125）

### 22.1 现象与根因

1. **发送后软件显示 2 条、WhatsApp 只有 1 条**：
   - `sendMessage` 先调用网关发消息再 `INSERT OR IGNORE` 本地行。网关在同一时刻会推送 `message.sent` webhook，且可能比 HTTP 返回更早到达；HTTP 返回的 id 与 webhook 的 `waMessageId` 可能是 `true_<chat>_<hash>` / 裸 `<hash>` 两种写法（甚至 HTTP 无 id）。旧逻辑先按 HTTP id 插入一条，插入成功后再 `findMessageRow` 精确查到的也是刚插入的新行，于是早先 webhook 已入库的回推行留在库里 → 本地两条一条出站（或客户端 WS 无 clientRef 回推替换了一次乐观气泡，随后 HTTP 响应又插入另一行）→ 界面两条，WhatsApp 实际一条。
   - 客户端乐观气泡用临时 id 当 React key，回推/响应替换真实 id 时 key 变化导致气泡卸载重建，加上两条并存/互相覆盖表现为发送时闪动。
2. **消息闪烁、撕裂，进入/查看对话不流畅**：
   - 打开/刷新会话时 `refreshConversationMessages` 用新 JSON 对象替换整页消息（即使内容完全相同），所有 `MessageRow` 重新渲染；WS/轮询合并拿新对象做 `JSON.stringify` 全量比较，有变化就重建整数组。
   - 图片/贴纸/视频气泡：未加载时占位 96px 或无高度，加载后按自然尺寸展开到最大 360px，自动加载媒体（默认图片/语音开启）时旧气泡被上下顶动、滚动位置跳动，看起来闪/撕裂。
3. **文件/图片无法放大缩小查看指定区域**：
   - 全屏图片查看器只有 `<img>` 适应屏幕，没有缩放/平移；内置文档预览只有 PDF 有缩放按钮，Word(.docx)、Excel/CSV、TXT 无缩放入口。

### 22.2 修复（0.9.125）

- **服务端 `service.ts`**：
  - `sendMessage` 在调用网关前记录该会话 `messages` 的 `MAX(rowid)` 水位 `echoBaselineRowId`。网关返回后先 `findMessageRow(accountId, sent.id, conv.id)`（精确/裸 id/会话内后缀）；找不到则在 `direction='out' AND rowid > 水位 AND text = sentText AND wa_message_id IS NOT NULL` 的候选中取一条未被本次发送队列占用的回推行（`sendEchoClaims` 模块级 Map 标记/清理 >2 分钟或 >500 条）；都没有才 `INSERT OR IGNORE`。随后统一在该行上补齐 `translation`/`translated_lang`/引用字段，返回该行；不再重复插入。
- **前端 `types.ts` / `App.tsx` / `Chat.tsx` / `MessageList.tsx`**：
  - `Message` 增加仅客户端使用的 `clientKey?: string`；`buildOptimistic` 把临时 id 写进 `clientKey`；`MessageList` 的 React key 使用 `m.clientKey || m.id`（`data-mid` 仍是真实 id），乐观气泡在 WS/HTTP 确认时保留同一个 DOM 节点，不再重建闪烁。
  - 新增 `sameMessagePayload`（忽略 `clientKey` 的内容比较）与 `withExistingKey`；WS `message.new`/`message.updated`、游标/全量轮询、`onReplaceMessage` 均保留已有对象与 `clientKey`；`onReplaceMessage` 在临时气泡已被回推替换时按 `clientKey===tempId` 或同文本 pending 兜底更新/去重，并清除相同 `waMessageId` 的重复行。
  - `refreshConversationMessages` 合并时保留内容未变的旧对象和 `clientKey`，若排序后与 current 完全相同直接返回原数组（不触发整列表重渲染）。
- **前端 `styles.css` / `MediaInline.tsx`**：
  - 图片气泡固定 4:3（`object-fit: contain`）、贴纸 160×160、视频 16:9 的展示框，加载占位/未加载按钮均填满同尺寸；语音加载占位与播放器高度更接近；自动加载媒体不再改变旧气泡高度。
- **图片查看器缩放 `MediaZoomImage.tsx`（Chat 写入）**：
  - 新组件 `MediaZoomImage`：`− / 百分比 / + / 适应` 按钮，鼠标滚轮原生非 passive 监听（围绕指针缩放，阻止页面缩放）、双指捏合（Pointer Events 两指距离+中点）、双击在 1× 与 2× 间切换、放大后拖动平移并限制边界，`touch-action: none`，缩放范围 50%–500%。
  - `Chat` 查看器 `mediaView.kind==='image'` 渲染 `<MediaZoomImage key={message.id} ...>`，stage 增加 `zoom-mode` 全尺寸布局。
- **文档预览缩放 `DocPreview.tsx` / `styles.css`**：
  - 新增通用 `DocZoomBar`（缩小、百分比、放大、适应重置，50%–400%，PDF 300% 上限）。
  - PDF 用原有 canvas 重绘缩放并接入 `DocZoomBar`（新增重置）；Word(.docx)、Excel/CSV、TXT 新增预览工具栏与 `style={{ zoom }}` 缩放内容；工具栏允许换行，手机不溢出。

### 22.3 以后必须遵守的规则

1. 出站发送必须先认领可能早到的 webhook 回推行（同会话精确/后缀 + 本次发送 rowid 水位同文本回退），再决定是否插入；同一网关发送在本地最多一行；广播/响应必须引用同一行。
2. 乐观消息与真实行合并必须保留 `clientKey`（React key），不得因临时 id→真实 id 重建气泡；合并/轮询/打开刷新必须按内容比较、保留未变化的旧对象，整数组无变化直接返回原引用。
3. 聊天内图片/贴纸/视频必须有固定占位比例，加载前后不得改变气泡高度引起列表跳动。
4. 图片查看器必须支持按钮、滚轮、双指、拖动平移与重置；PDF/Word/Excel/CSV/TXT 内置预览都必须可缩放与重置；所有缩放控件在手机布局下不得溢出。
5. 以上改动不得破坏既有单条流式消息、翻译、备份只读、同步静默、媒体懒加载并发 1、objectURL 回收等红线。

### 22.4 验证

- 服务端新增用例：`message-pipeline-regression.test.mjs` 新增「网关回推先于 HTTP 返回时被认领不重复」三种路径（裸 hash vs `true_<chat>_<hash>`、完全不同 id、HTTP 无 id），并确认引用/正文保留；全量服务端与翻译性能回归、UI、冒烟全部通过（具体数字见 22.5）。
- 浏览器 UI 回归新增/扩展：全屏图片按钮+滚轮缩放与重置、TXT/Word/Excel/PDF 缩放与重置、既有发送单气泡与消息合并/滚动/媒体测试保持通过。

### 22.5 验证结果

- 服务端 **306/306** 通过（分组回归 `297/297` + `status-api-compat` `9/9`）、翻译性能回归 **39/39**、浏览器 UI 回归 **171/171**、冒烟 `scripts/smoke-test.mjs` **ALL PASS**。
- APK **0.9.125 / code 173**，minSdk 26 / targetSdk 34，沿用原 V2 签名（证书 SHA-256 `bdf2a02b936e67171bec60b339bb7f3bcc5eb5c6179b0dfcdd3130ead28e02d1` 未变）；大小 **5,616,758** 字节，SHA-256 `37B9E700F76BCD7B64DD8A12B684CF07CF17E52E61ACBE509488D694812449C7`；包内 18 个网页资源与 `web/dist` 哈希一致、无 `.br/.gz`（共 20 个 public 文件）。
- 未连接真实服务器/真机；部署后需在 `https://wa.sunseasteel.com` Ctrl+F5 实测发送单条显示、滚动/闪烁观感，以及图片/文档缩放；安卓安装新 APK 覆盖即可。

