# WA 客服台（wa-crm）

自建的多账号 WhatsApp 客服系统：**会话 + 翻译 + 多账号**。服务端跑在你自己的服务器上，手机端是同一套 Web UI（可直接装 APK、也可加桌面当 PWA）。

- 后端：Node 24 + Fastify + SQLite（`node:sqlite`，无原生依赖）
- 前端：React + Vite，移动优先，深色模式自适应
- WhatsApp 连接：OpenWA（可插拔 provider，官方 Cloud API 适配层已预留）
- 翻译：任意 OpenAI 兼容接口（自定义 URL / Key / 模型 / 提示词），服务端翻译 + 缓存

## 界面预览

界面按 **WhatsApp Web** 重做：左侧图标栏 + 会话面板 + 聊天面板，浅色 / 深色跟随系统；
气泡、蓝双勾、未读绿点、胶囊型输入框、米色聊天壁纸都与 WhatsApp Web 一致。
手机上为「列表 → 聊天」单栏切换 + 底部导航。

> `docs/screenshots/` 里的图仍是改版前的界面。需要更新时：先把服务跑起来，再执行
> `node scripts/shots.mjs`（默认用系统 Edge，可改 `SHOT_BASE` / `SHOT_OUT`）。

| 会话列表 | 聊天（原文 + 译文） |
|---|---|
| ![](docs/screenshots/list-mobile.png) | ![](docs/screenshots/chat-mobile.png) |

| 话术模板 | 账号管理 |
|---|---|
| ![](docs/screenshots/templates-mobile.png) | ![](docs/screenshots/settings-accounts.png) |

| 扫码 / 手机号配对 |
|---|
| ![](docs/screenshots/openwa-connect.png) |

## 功能

- **多账号**：新增多个 WhatsApp 账号，顶部 chip 切换，会话按账号隔离
- **WhatsApp Web 界面**：桌面左侧图标栏 + 会话面板 + 聊天面板，移动端单栏 + 底部导航；浅色/深色跟随系统
- **连接管理**：可主动「退出登录」或删账号时自动向 OpenWA 注销设备（不再留僵尸设备）
- **历史同步**：账号级一键回填 OpenWA 已有聊天与历史消息；单个会话也可单独同步（keyset 游标，同步中不丢行）
- **会话工作台**：未读、置顶、搜索、实时推送（WebSocket）
- **会话内搜索 / 上滑加载更早消息 / 未读分割线 / 跳到底部**：长会话不再只看到最新 800 条
- **置顶消息条**：会话内置顶的消息显示在头部下方，点一下跳过去
- **群 @ 提及补全**：输入 `@` 弹成员列表，选中自动补号码
- **全文搜索**：SQLite FTS5（trigram 分词，中文按片段也能搜到），退化时自动回落到 LIKE
- **双向翻译**：收到消息自动译成你的语言；草稿一键译成客户语言（发送前可预览）
- **整段/单条翻译**：会话头部一键翻译整个会话，每条消息也可单独点「译」
- **多引擎**：每个 AI 接口可单独配置、测连通、拉模型列表、设默认
- **群组会话**：显示每条消息的发送者和头像首字母
- **联系信息**：点会话标题查看/编辑备注名、对方语言、翻译语言、当地时间和头像
- **模型搜索**：拉取模型列表后可按关键字模糊筛选
- **媒体消息**：发送图片/文件/语音/视频；收到的媒体可查看或下载
- **回复与表情**：引用回复、消息表情回应、已读回执
- **WhatsApp 格式**：粗体/斜体/删除线/等宽代码按原样渲染
- **日期分组**：消息按真实日期显示「今天/昨天/日期」
- **同步进度**：设置 → 同步，按会话显示拉取进度和完成状态
- **手机版更新**：设置里直接下载最新 APK；服务器版本变化时会提示更新（覆盖安装，无需卸载）
- **话术**：分类管理、复制、一键插入输入框
- **演示模式**：内置 mock 账号和四个多语言会话，无需真实 WhatsApp 即可测 UI/翻译
- **二维码登录**：OpenWA 账号点「连接」直接显示二维码并轮询状态

0.9.58 话术分组管理（设置 → 话术管理）：① 同步开关关闭时，员工端不再显示管理员的话术（只显示自己的），打开即恢复共享；② 添加/编辑话术的分类改为**下拉选择**（带现有分组与条数），也可选「＋ 新建分组…」现场创建；③ 管理员可新增/删除**标签分组**：删除非空分组时弹窗提示"该分组下还有 N 条话术"，可选**多选/全选/取消全选**要保留的话术移动到其他分组后删除空分组，或连同话术一起删除；④ 以上都在设置 → 话术管理里完成，移动列表与按钮均已适配手机端。0.9.57 两个修正：① 登录时对处于「等待扫码/连接中」状态的 WhatsApp 账号自动刷新一次真实状态——员工扫码成功那一刻如果 QR 轮询已停止（或用了配对码），账号状态可能停在"等待扫码"，现在管理员/任何客户端登录时都会探测并显示真实状态（探测一次，不轮询，不增加网关负担）；② 设置里新增独立的「话术管理」标签页（管理员和员工都有）：话术的分组查看、添加、导入/导出、员工同步开关都在设置里完成，与话术页入口并存。0.9.56 话术按员工分组同步与按分组导入/导出：员工添加的话术自动同步到管理员后台，并按员工分组展示（管理员话术页有「全部分组 / 管理员 / 员工：某人」筛选，条目带归属徽章，员工只能编辑/删除自己的话术，管理员话术对员工只读共享）；管理员在话术页可以开关「员工话术同步」、选择「导入到」某个员工的分组，也可以按分组导出 JSON（与导入格式互通，导出文件带分组归属，再次导入选 `keep` 会还原分组）。0.9.54 账号备份与员工归属语义：**管理员删除账号 = 归档备份**——全部会话、消息、联系人和已缓存文件保留在 设置 → 备份 里随时查看（每个归档账号显示会话/消息数，可展开按会话读聊天记录和查看已缓存文件），也可以「恢复账号」重新扫码使用；只有点「清除备份」才会彻底删除（连同该账号的媒体缓存）。归档账号自动退出 WhatsApp 设备并忽略迟到的 webhook，不会污染任何列表；未清除前随时恢复。**员工侧**：员工可以修改自己账号的备注名称、重新扫码登录（解绑设备后重扫会自动重建网关会话并合并回同一账号的全部本地记录）；员工“解除绑定”只是删除员工端的访问入口，账号与全部聊天记录保留在管理员名下。0.9.53 简化添加 WhatsApp + 员工自助绑定：管理员在 设置 → 账号 → 「网关默认配置」里填写一次 OpenWA Base URL 和 API Key（旁边有「读取网关密钥」一键从同机网关读取），之后**所有新增的 WhatsApp 账号——管理员的和员工的——都只需要填一个备注名称**，自动继承这份网关配置，添加后点「连接」扫码即可；创建员工时也可以选择「暂不绑定」，员工登录后在「我的账号」里自己填名称创建并自动绑定到自己（服务端实时生效，无需重新登录）。创建 Cloud API 账号仍按原表单填写。若默认网关配置未设置，添加 OpenWA 账号会明确提示先去配置。管理员更换员工绑定或解绑时会撤销该员工的已登录设备，需重新登录。
0.9.52 大幅降低动态页的请求频率：前端状态页缓存从 60 秒延长到 5 分钟，且缓存过期后先显示旧内容、后台静默刷新（不再每次都转圈）；服务端新增 90 秒共享缓存——管理员和员工、多个页面/设备同时看同一个账号的动态时，网关侧最多每 90 秒读一次（`STATUS_CACHE_MS` 环境变量可调，设 0 关闭）。发布或删除动态会立即失效缓存，发完马上能看到；静默刷新失败不打扰（保留旧内容），只有首次加载失败才显示错误卡和重试按钮。
0.9.51 把 `/api/version` 改为无需登录即可访问（只有版本号和 APK 下载地址，不含任何敏感数据），方便用 `curl -s https://<域名>/api/version` 在浏览器不登录的情况下核对服务器版本——0.9.50 排查动态加载时发现这个端点还挂在登录守卫后面，curl 返回 unauthorized 导致无法直接确认服务器版本。
0.9.50 新增员工子账号（多级权限）：管理员用访问密钥登录后，在 设置 → 员工 里创建员工（名称 + 登录密钥 + 绑定的 WhatsApp 账号，例如密钥 A789456）；员工用这个密钥在同一个登录页进入，只能看到自己绑定账号的会话、联系人、消息搜索、动态、频道、商品、标签、群发和资料，可以在自己的账号上扫码绑定 WhatsApp、同步历史、用邀请码加群、检查号码，但看不到也不能改 AI 翻译/语音接口、账号管理、服务器地址、访问密钥和网关密钥（服务端强制 403/404，不是只藏界面）。管理员能看到所有账号和全部沟通记录，员工之间完全隔离；设置 → 员工 可编辑或删除员工，删除后其登录密钥与已登录设备立即失效，绑定的 WhatsApp 账号与会话数据保留。实时推送按员工账号过滤：员工只会收到自己账号的新消息通知（含 Android 原生离线通知），其他账号的消息对员工完全不可见。
0.9.49 给前端所有 API 请求加了 90 秒超时兜底：服务端或代理把连接挂住时，页面会显示「请求超时，请点「重新读取」重试」而不是永远转圈；网络不可达时显示明确的连接失败提示。0.9.48 修复「正在读取动态…」一直加载：OpenWA 网关的历史同步读取与页面读取共用一条读取队列（750ms 间隔），多账号同步时动态/频道/商品/搜索/扫码等用户正在等待的请求会排在几百页历史后面长达几分钟。现在交互式读取走独立快车道（同一网关仍然全局限速、429 冷却依旧共享阻塞两类队列），动态读取从 45 秒降到 1 秒内；同时兼容 OpenWA 新版 store-backed 动态接口（`{ statuses: [{ id, contact: { name }, type, caption, timestamp(ISO) }] }`），网关直接给出的联系人名会用于显示，列表/详情/媒体/删除全链路验证通过。
0.9.47 实现强制单账号工作区：去掉「全部」账号聚合视图，会话、消息搜索、联系人、WhatsApp 功能页和群发都只作用于当前选中的账号；账号选择会记住上次使用（`wa_active_account`），账号被删除后自动回退到有效账号。设置 → 同步提供账号选择，开始同步、重置重同步、合并重复会话都只作用于该账号；另一账号正在同步时只提示而不混用进度，服务端 `/sync-all`、`/sync-all/reset`、`/contacts/sync`、`/dedupe` 缺少 `accountId` 会直接返回 400。通知标题在多账号时显示「联系人 · 账号名」，点击其他账号的通知会先切换到该账号再打开会话。联系人卡片头像缓存键改为「账号:号码」，同一号码在两个账号下不再串头像。
0.9.46 修复新增账号点「连接」只提示「状态：qr_ready」却不显示二维码：服务端不再把 `qr_ready` 误判为在线，扫码面板在二维码生成前也会打开并自动轮询补图。0.9.45 在新增账号表单加入「读取网关密钥」，CRM 与 OpenWA 网关同机部署时可直接读取 `data/.api-key` 并自动填入，密钥长期不变。0.9.43 彻底移除了「已同步 N 条」横幅：点同步时只显示实时进度，完成后横幅消失并弹出完成提示，之后不再显示任何同步横幅。0.9.42 修复了 0.9.41 离线通知的两个缺陷：划掉后台的通知正文不再显示 "null"，悬浮横幅渠道自动恢复高优先级。0.9.41 实现了微信式的离线通知：App 划掉后台或手机重启后，保活服务自动重连服务器并弹出新消息通知，点击直达对应会话。0.9.40 对照 OpenWA 官方 API 规范逐端点审计了网关调用：修正批量发送条目格式、频道所有权转让字段、号码检查响应字段和会话名长度上限，投票选项按规范钳制。手机键盘弹出时保持最新消息在底部；连续发送不再被上一条消息的确认阻塞。0.9.39 修复了并发刷新导致会话偶发空白的问题，消息读取失败时可直接「重新加载」。文字与语音「重译」会重新请求模型；语音转写和译文分开操作，相同结果会明确提示。
附件统一识别 file/fileName、嵌套文档和空正文历史，重新同步可补齐旧文件卡资料。群成员先显示本账号已知姓名、头像，后台补齐并自动更新；临时失败保留资料并可重试。
发送者匹配严格区分完整手机号和 LID，会话去重只使用当前账号确认的映射。0.9.38 的动态快速读取及手机布局修复继续保留。
0.9.37 加入的共享网关读取队列继续遵守 429 的完整等待时间并减少重复分页。频道 501 会显示当前连接不支持读取列表的说明。
会话长按 3 秒（电脑右键或 Delete）可确认删除客服台本地记录；保留联系人和手机 WhatsApp 消息，后台同步不会立即恢复已删除会话。新消息或主动发起对话可重新显示。
语音模型改为可搜索的点击选择列表；设置 → 账号的编辑按钮可修改账号备注。
本版 APK 为 Android versionCode 107，沿用原签名覆盖安装；网页更新后按 Ctrl+F5。
踩坑记录与验证限制见 [TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md#v0943已同步-n-条横幅彻底移除)。

## 项目结构

```
wa-crm/
├── server/              Fastify + SQLite API、翻译服务、provider 适配层
│   └── src/providers/   mock / openwa / cloud(官方 API)
├── web/                 React 前端（Capacitor Android 工程在 web/android）
├── scripts/             dev.ps1 / mock-ai.mjs / smoke-test.mjs / add-demo-config.mjs
├── docs/DESIGN.md       设计文档
├── docker-compose.yml
├── Dockerfile
└── wa-crm-debug.apk     已构建好的测试 APK（debug 签名）
```

## 快速开始（开发）

```powershell
.\scripts\dev.ps1
# 等价于分别启动：
#   cd server; npm install; npm run dev     -> http://localhost:8787
#   cd web;    npm install; npm run dev     -> http://localhost:5173
```

默认访问密钥 `dev-key`（`server/.env` 的 `ACCESS_KEY`）。打开 `http://localhost:5173`，输入密钥即进入演示账号。

## 手机端

### 直接安装现成 APK

`wa-crm-debug.apk`（项目根目录，debug 签名，约 3.9 MB）。安装后：

1. 登录页点「服务器地址」，填 `http://<服务器IP>:8787`（同一局域网），访问密钥 `dev-key`
2. 想公开发布请用 Android Studio 生成 release 签名包，并把服务器换成 HTTPS

### 自己构建

```powershell
cd web
npm install
npm run build
npx cap sync android
cd android
$env:JAVA_HOME='<JDK 17+>' 
.\gradlew.bat assembleDebug
# 产物: web/android/app/build/outputs/apk/debug/app-debug.apk
```

构建注意事项（本项目已处理）：
- 项目路径含中文时，`web/android/gradle.properties` 需要 `android.overridePathCheck=true`
- 本机 Gradle 8.2 不支持 JDK 21，已改用 Gradle 8.7；国内网络可把 `distributionUrl` 换成腾讯镜像
- 依赖仓库已加阿里云镜像（`web/android/build.gradle`）
- APK 为局域网测试开启了明文 HTTP（`usesCleartextTraffic`）；正式环境请用 HTTPS

## 接入真实 WhatsApp（OpenWA）

1. 服务器部署 OpenWA：

   ```bash
   git clone https://github.com/rmyndharis/OpenWA.git
   cd OpenWA
   docker compose -f docker-compose.dev.yml up -d
   docker exec openwa-api cat /app/data/.api-key   # 复制 API Key
   ```

2. App「设置 → 账号 → +」：类型 `OpenWA`，填 Base URL 与 API Key：
   - **跟本项目一起用 docker compose 起**（`docker compose --profile openwa up -d`）：
     Base URL 填 `http://openwa:2785/api`（服务名，容器之间直连）。
   - **OpenWA 装在别处 / 裸机**：填 `http://<服务器>:2785/api`。
   - 不要填 `127.0.0.1`，那在容器里指的是容器自己。
3. 点「连接」→ 用手机 WhatsApp「关联设备」扫码 → 状态变 connected
   - **同一台手机**：在二维码弹窗里用「手机号配对」→ 获取 8 位配对码 → WhatsApp → 设置 → 关联设备 → 用手机号关联 → 输入配对码
4. 配好公网地址后，连接时会自动向 OpenWA 注册 Webhook；失败可在 OpenWA 面板手动添加。
   地址取 `PUBLIC_BASE_URL`，或 App 里「设置 → 手机端连接 → 服务器地址」填的值（二选一）。
5. 设了 `WEBHOOK_SECRET` 后，注册时会把它作为 OpenWA webhook 的 `secret` 下发，
   同时 App 会校验 `X-OpenWA-Signature`（HMAC-SHA256），旧式的 `?secret=` 参数仍然兼容。

> ⚠️ OpenWA 基于非官方协议（Baileys），违反 WhatsApp 服务条款，**号码有被封风险**。先用小号测试；正式商用请切换官方 Cloud API（「设置 → 账号」选 `官方 Cloud API`，填 `phoneNumberId` + `accessToken`，Webhook 指向 `/api/webhooks/cloud/<accountId>`）。

## 翻译配置

「设置 → AI 翻译 → +」：

- 接口：`https://api.xxx.com/v1`（自动补 `/chat/completions`）或完整路径
- Key / 模型：按你的服务商填
- 系统提示词：留空用内置提示词（只输出译文、保持段落、专有名词/链接/数字不译），`${to}` 会替换成目标语言
- 「测试」验证连通，「模型」拉取模型列表

没有 Key 时用本地 mock 先验证链路：

```powershell
node scripts/mock-ai.mjs    # 监听 9911
```

然后新增接口 `http://localhost:9911/v1`、模型 `mock-translate-v1`，译文会返回 `【mock 译文】...`。

## 媒体、语音与表情

- **媒体显示**：设置 → 偏好 → 「媒体自动显示」可分别开启自动显示图片、视频、自动加载语音。打开后聊天里直接呈现，无需逐条点击。
- **媒体不可用**：历史消息的图片/视频/语音依赖 OpenWA 保存副本。请在 `OpenWA/.env` 加 `CHAT_MEDIA_ARCHIVE_ENABLED=true`（发送的媒体还可加 `CHAT_MEDIA_ARCHIVE_OUTBOUND=true`）并重启；之后收到的新媒体会自动落盘，服务端也会缓存到 `server/data/media-cache`。
- **自动补救旧媒体**：OpenWA 没存字节时，API 会读取 OpenWA 本地 SQLite 的 `baileys_stored_messages`（默认 `../OpenWA/data/openwa.sqlite`），用原始消息里的媒体地址和密钥重新下载、解密并缓存。自定义路径时给 `wasapp-api` 设置 `OPENWA_DB_PATH`；OpenWA 使用 PostgreSQL 时不支持这种补救。
- **语音转文字**：设置 → AI 翻译 → 语音转文字，先选接口，再点「拉取模型」从下拉中选择 Whisper 模型（也可手动填写）。
- **草稿语言**：设置 → 偏好 → 「草稿翻译语言」可增删、排序；输入框下拉按这个顺序显示，名称用中文，翻译时仍使用标准语言代码。
- **表情**：WhatsApp 没有独立的“表情 API”，表情本身是 Unicode 字符。输入框旁的 😊 内置分类、搜索和最近使用；服务端会把表情原样作为文本发送。
- **国家时间**：会话列表和聊天头部显示联系人国家/地区当地时间，设置 → 偏好可改「国家时间颜色」；时区表完整移植自浏览器扩展。
- **重复会话**：设置 → 同步 → 「合并重复会话」会把同一手机号的不同 ID（`@c.us` / `@s.lid` / `@s.whatsapp.net`）合并；全部同步结束时也会自动修复。
- **群成员**：打开群组 → 联系人信息，显示群描述、成员头像、名称、号码和管理员标记；群消息显示发送者头像，@ 提及显示为号码/姓名。
- **重置同步**：设置 → 同步 → 「重置并全部重同步」把所有会话恢复为未同步，再重新拉取全部历史和资料。
- **翻译重试**：AI 接口超时/429/5xx/空译文会自动重试 3 次；模型拒绝翻译时改用直接提示再试；语音模型带 `:free` 等后缀失败时会自动去掉后缀重试。聊天菜单里也有「重试失败翻译」。
- **手机端连接**：设置 → 偏好 → 「手机端连接」显示服务器地址和当前访问密钥，可直接复制；访问密钥可在同一位置修改，保存后下一次登录立即生效（当前已登录页面不会掉线）。
- **系统通知**：浏览器通知要求 HTTPS（或 localhost）；HTTP 访问时只能使用页面内提醒。APK 使用 Capacitor 本地通知，首次点「开启通知」会弹系统权限框。HTTPS 配置见 `deploy/native/https.md`。

## 常见问题

**翻译报 400 `The model you requested is unknown`**
模型名不是接口的 `id`。设置 → AI 翻译 → 编辑 → 点「拉取模型」，从返回列表里点一个；或查服务商文档的精确模型 ID。像 `Gemini 2.5 Flash:free` 是界面显示名，不能直接填。

**拉取模型报 401**
API Key 缺失或失效。编辑配置重新输入 Key。留空保存会保留已存 Key（早期版本会误清空，已修复）。

**二维码/配对码不出现**
确认 OpenWA 的 Base URL 与 API Key 正确、OpenWA 容器在运行；二维码约 60 秒过期，点「刷新二维码」重试。若提示「状态：qr_ready」但扫码窗口不弹，先确认服务端与 App 都已升级到 0.9.46+（旧版把 `qr_ready` 误判为在线，不会去取二维码）。

**同一台手机登录**
二维码需要另一台设备来扫。同一台手机请用「手机号配对」：输入国家码+号码（纯数字）→ 获取配对码 → WhatsApp → 设置 → 关联设备 → 用手机号关联。

**修改译文颜色后部分消息没更新**
退出会话再进入即可（`docs/DEVELOPMENT.md` 里说明过渲染指纹机制）。

## 生产部署

### Docker（推荐）

```bash
# 1. 构建并启动 API（会同时构建前端）
docker compose up -d --build

# 2. 需要 OpenWA 时（先 clone 到 ./OpenWA）
git clone https://github.com/rmyndharis/OpenWA.git OpenWA
docker compose --profile openwa up -d --build
```

环境变量（`.env` 或 compose 覆盖）：

```ini
ACCESS_KEY=换成强密钥
TOKEN_SECRET=随机字符串
PUBLIC_BASE_URL=https://crm.example.com
WEBHOOK_SECRET=随机字符串
```

### 手工

```bash
cd web && npm install && npm run build
cd ../server && npm install
npm start          # 自动托管 ../web/dist，同源无 CORS
```

建议用 Caddy/Nginx 反代 8787 并启用 HTTPS（PWA、剪贴板、摄像头都要求安全上下文）。

## 升级到 v0.9.0

从旧版本升级（含数据库自动迁移、Docker 属主变更、手机端重打包）见
**[`deploy/UPDATE-0.9.0.md`](deploy/UPDATE-0.9.0.md)**。

## 安全 / 运维说明

- **访问密钥只用于登录**；WebSocket 握手改用一次性 ticket（`POST /api/ws-ticket`，60 秒有效、用后即焚），
  令牌不再出现在 URL 和反代日志里。
- **头像代理 `/api/avatar` 需要带 `token`**，不再是公开的抓取代理；磁盘缓存按 3000 个文件封顶。
- 全站返回 `Content-Security-Policy` / `X-Content-Type-Options` / `Referrer-Policy` / `Permissions-Policy`。
- `GET /api/export` 导出全量数据（含 AI Key 与访问密钥，注意保管）。
- AI 请求全局并发上限 4（`AI_CONCURRENCY`），避免批量翻译/转写把上游打成 429。
- 群发在 UI 上需要二次确认，批次之间强制间隔 15 秒，网关内部再按 3 秒/条节流。

## 验证

```powershell
node scripts/smoke-test.mjs
```

覆盖：登录 → 账号/会话 → 模拟收消息 → 入库 → 回复 → AI 配置 → 翻译。当前全部通过。

Webhook 行为单独验证（签名、编辑、表情、撤回、状态回执、会话上下线）：

```powershell
node scripts/verify-webhook.mjs   # 需要先启动服务，默认 http://127.0.0.1:8791
```

其他已完成的验证：
- `npm run typecheck`（server）、`npm run build`（web）
- `npm run build`（server）后用 `node dist/index.js` 实际启动（与 Docker 镜像同一套产物）
- Puppeteer 实测移动端/桌面端布局与页面截图（`scripts/shots.mjs`，需要本机有 Edge/Chrome）
- APK 构建成功（`wa-crm-debug.apk`）

## 安全与合规

- 访问密钥登录，HMAC token；除登录和 Webhook 外所有 API 都要鉴权
- Webhook 支持 `WEBHOOK_SECRET` 共享密钥
- AI Key / OpenWA Key 明文存 SQLite（自托管取舍）；注意磁盘权限与备份
- 非官方 WhatsApp 协议有封号与条款风险；官方路线为 Cloud API
- 本系统不做群发/自动化营销

## Roadmap

- [ ] 媒体消息（图片/语音/文件）展示与下载
- [ ] 群聊、标签、客户备注
- [ ] 多坐席协作与权限
- [ ] 官方 Cloud API 模板消息管理
- [ ] 翻译术语表与按客户固定语言
- [ ] 消息全文搜索
