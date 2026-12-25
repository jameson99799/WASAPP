# 数据与缓存结构

客服台把「永久数据」和「可再下载的缓存」分开存放，所以缓存可以放心淘汰，聊天记录不会因为清理缓存而丢失。

## 1. 永久数据：`server/data/wa-crm.db`（SQLite）

| 表 | 内容 | 增长与清理 |
|---|---|---|
| `accounts` / `staff_users` / `auth_sessions` | 账号、员工、登录会话；`accounts` 含归档/手动备份标志 `archived`、`archived_at` 与 `backup_meta`（来源/选项/计数，不含密钥） | 很小；删除账号/员工时清理；备份账号及其副本媒体在「删除备份」或清除归档时释放 |
| `contacts` | 联系人姓名、`note`（备注）、`avatar`（头像 URL）、语言、LID 等 | 随联系人数量增长；头像/备注变化时由同步和打开会话刷新为最新 |
| `conversations` | 会话、绑定账号、未读、置顶、静音、归档、已读水位 | 随会话数量增长 |
| `messages` | 消息正文、发送者、状态、文件元数据、回应等 | 客服台的核心历史，不自动删除；媒体字节不在这里 |
| `message_receipts` | 每个收件人的已送达/已读/已播放 | 每条消息 × 收件人；随消息删除而失去意义，可定期清理 |
| `sync_jobs` | 同步进度（重启可恢复） | 完成一周后清理 |
| `audit_log` | 管理员/员工的登录、员工与账号变更、设置变更（只记字段名，不记密钥值） | 保留最新 20000 行（`AUDIT_LOG_MAX_ROWS`），可在 `GET /api/audit` 查看 |
| `translate_cache` | 翻译结果 | 30 天清理 |
| `settings` / `templates` / `deleted_conversations` | 配置、话术、本地删除排除 | 很小 |

消息正文和元数据每个会话只有几十 KB 到几 MB，真正占空间的是媒体文件，所以媒体放在下面的文件缓存里。

## 2. 媒体缓存：`server/data/media-cache/`

SQLite 数据库只保存消息正文和元数据，**不保存图片/视频/文件字节**（几 MB 的文件塞进 SQLite 会让备份和 WAL 迅速膨胀）。媒体字节放在 `server/data/media-cache/`：每个消息一个 `<消息ID>.bin` + `<消息ID>.json`（内容类型等），图片预览另存 `server/data/media-preview/<消息ID>.jpg`。第一次下载后直接读本地，不再请求 WhatsApp CDN 或网关；命中缓存时刷新文件访问时间用于 LRU。

保留策略（`runMaintenance()`，启动时和每 6 小时执行）：

1. **默认不按会话窗口淘汰**：`RECENT_CHAT_CACHE_LIMIT` 默认 `0`（保留所有入站媒体），旧版本默认 500 会在维护时删掉较老会话的媒体，导致重开重新下载；如需限制可设为正数。
2. **自己发出的媒体永不淘汰**：网关经常无法再次提供，本地副本是唯一一份。
3. **归档备份账号的媒体不淘汰**：归档账号的会话仍然可读。
4. **孤儿文件删除**：消息行已不存在且超过 7 天的文件。
5. **总大小封顶**：`MEDIA_CACHE_MAX_BYTES`（默认 4 GiB），超出按最久未访问淘汰（出站/归档媒体豁免）。

前端获取媒体使用 24 小时有效的**媒体票据**放在 URL 中（不长期登录令牌），响应 `Cache-Control: private, max-age=2592000, immutable` + `ETag`，支持 `If-None-Match` 304；浏览器/WebView 会把图片、预览和文件留在 HTTP 磁盘缓存中，重新打开页面不再每次跨境重下。内存缓存只是当前标签页的加速层，最多 40 条，刷新页面会清空——真正的持久缓存是服务端文件缓存 + 浏览器 HTTP 缓存。

## 3. 头像缓存：`server/data/avatar-cache/`

`/api/avatar` 以「CDN 主机 + 路径」的 SHA-256 为键缓存头像图片（签名参数轮换不会重复下载）。

保留策略：

- 只保留 `contacts.avatar` 仍引用的图片；联系人或头像被替换后旧文件删除；
- 30 天未访问的删除；
- 最多 3000 张（`MAX_AVATARS`）。

头像 URL 存在 `contacts.avatar`；联系人资料同步/打开会话时更新，前端在地址变化后自动重新加载（不会永久记住一次失败）。

## 4. 浏览器端

- `localStorage`：登录令牌、媒体票据、当前账号、列表快照（每账号）、最近会话的消息快照（有上限）、草稿（按会话）、通知去重记录。
- `sessionStorage`：仅本次标签页使用的临时状态。
- 所有快照和草稿都是可丢弃的缓存；服务端数据才是来源。

草稿目前只在浏览器本地（换设备/清浏览器数据会丢）。如有跨设备需求，可以再加 `drafts(conversation_id, staff_user_id, text, updated_at)` 表，但需要处理多端同时编辑的冲突。

## 5. 数据库结构检查结论（2026-12）

已确认并处理：

- **子行清理**：删除会话/归档账号时同步删除其逐人回执；`runMaintenance()` 另外清理无父行的回执、会话标签和同步任务。
- **登录会话**：`auth_sessions` 只删除超过 31 天的行。不能删较新的已撤销行：v2 令牌在找不到会话行时会回退为旧版管理员访问。
- **审计记录**：新增 `audit_log`，登录、员工增删改、账号创建/改名/归档/恢复/清除/退出、设置修改都会记录；只记字段名，不记密钥值。管理员通过 `GET /api/audit?limit=` 查看，员工 403。
- **索引**：消息 `(conversation_id, created_at)`、`(account_id, wa_chat_id, created_at)`、`(account_id, created_at)`，会话 `(account_id, last_message_at)`、`(contact_id)`，回执 `(message_id)`，审计 `(at)`，FTS5 trigram 全文索引。

有意不写入数据库的（都属于可重建/短命数据）：

- 在线状态、正在输入、二维码轮询结果（内存，OpenWA 是来源）；
- WebSocket / 媒体票据（签名短时有效，无需存储）；
- 前端列表/消息快照与通知去重（浏览器本地即可，丢失只会多一次下载/提醒）；
- 同步中的 AI 请求、限速队列（进程内状态，重启可重试）；
- 网关实时状态（诊断时现查，不缓存成事实）。

可再评估（尚未做）：

1. **群发记录保留**：`bulk_records` / `bulk_record_items` 目前永久保留，长期群发会变大。可加 `BULK_RETENTION_DAYS` 或只保留最近 N 批。
2. **聊天记录保留**：消息正文很小但是事实来源，默认不删；如需「只保留 N 天」应做成显式开关并确认取证需求。
3. **显式 schema 版本表**：现在靠 `ALTER TABLE` 探测迁移，简单但难以回滚；量再大时可加 `schema_migrations(version, applied_at)`。
4. **草稿入库**（见上）。

## 6. 相关环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `RECENT_CHAT_CACHE_LIMIT` | `0`（不限制） | 只保留最近 N 个会话的入站媒体（0=不按会话窗口淘汰，仅受总大小上限约束） |
| `MEDIA_CACHE_MAX_BYTES` | `4294967296`（4 GiB） | 媒体缓存总大小上限 |
| `HTTP_KEEP_ALIVE_TIMEOUT_MS` | `5000` | HTTP 空闲连接保留时间（弱网可设 65000） |
| `AUDIT_LOG_MAX_ROWS` | `20000` | 审计记录保留的最大行数 |
| `BULK_RETENTION_DAYS` | `90` | 已完成群发记录/明细保留天数（`0` 表示永久保留） |
| `TRUST_PROXY` | 未设置 | 位于 Nginx 后设为 `1`，按真实客户端 IP 做登录锁定与限流 |
| `SEED_DEMO` | `0` | 仅本地演示设为 `1` 才写入演示账号 |

## 7. 备份

`node scripts/backup.mjs --media --keep 14` 用 SQLite `VACUUM INTO` 做一致性快照并做 `quick_check`，可选复制媒体/头像缓存，保留最近 14 份。

### 7.1 应用内手动备份（设置 → 备份 → 手动备份）

- **存储位置**：备份不是单独文件，而是 `accounts` 里一条 `archived=1` 的归档账号记录（`backup_meta` 记录 `kind/sourceName/createdAt/options/counts/failures`）+ 换新 id 的 `contacts` / `conversations` / `messages` / `message_receipts` / `conversation_local_labels` 副本；媒体的 `.bin+json` 与 `media-preview` 缩略图复制到新消息 id 对应文件。全部仍在 `server/data/` 内，跟随 `DATA_DIR`。
- **后台任务与进度**：`POST /api/accounts/:id/backup` 返回 `202 { ok, job, reused }`，真正的扫描/补拉/缩略图/复制在服务器内存任务中后台执行；`GET /api/backup-jobs`（可按 `accountId` 过滤）与 `GET /api/backup-jobs/:jobId` 返回 `status`（`running`/`done`/`failed`）、`phase`（`scanning`/`backfilling`/`previews`/`copying`/`done`/`failed`）、`progress`（percent/label/phaseDone/phaseTotal/pulled/failed/previewsGenerated/previewsReused）、`counts`、`failures`、`previews`、`backup`/`backupId`、`error`/`errorCode`。同一账号已有运行中任务时再次 POST 复用该任务（`reused:true`）；任务保留最近 40 条、完成后保留 30 分钟供查询。任务只存在内存里，服务重启后运行中的任务会丢失，客户端收到 `404 BACKUP_JOB_NOT_FOUND` 会提示重新发起。运行中源账号被归档/删除时任务以 `ACCOUNT_ARCHIVED` 失败，不写入半成品快照，审计记 `account.backup.start` / `account.backup` / `account.backup.failed`。
- **后台补拉媒体**：对所选内容类型中服务器本地还没有缓存字节的消息，任务阶段 `backfilling` 经网关/恢复链路尝试补拉（并发 4，单条软超时 40 秒，总预算 `min(300s, max(30s, 缺失数×0.9s))`，可用 `BACKUP_BACKFILL_BUDGET_MS` / `BACKUP_BACKFILL_SOFT_TIMEOUT_MS` 覆盖；`getMessageMedia` 会把拉到的字节写入源账号缓存），成功补拉的计入 `counts.backfilledMedia` 并随快照复制。仍拿不到的计入 `counts.missingMedia`，原因分类记入 `backup_meta.failures` 并在卡片/提示中显示：`not_found`（消息或媒体已不存在/404）、`rate_limited`（429/503）、`gateway_error`（其他网关错误/网络异常）、`timeout`（补拉超时或预算用完）、`source_unavailable`（源账号未连接/归档/缺少 sessionId）、`not_supported`（账号类型不支持媒体下载）、`unavailable`（撤回或缺少可下载媒体）、`unknown`（其他）。常见仍失败原因：OpenWA 未开启 `CHAT_MEDIA_ARCHIVE_ENABLED=true`、旧媒体超过 7 天恢复期或已被删除、源账号断开；旧版同步补拉仅 4–25 秒且并发 3（网关 120ms 槽位下约最多 208 次请求），这是曾经大量媒体「无法取得」的主因。
- **缩略图与打开速度**：复制前阶段 `previews` 对图片/贴纸且已有源文件的媒体检查 `media-preview/<key>.jpg`，≥512 字节的有效预览直接复用（计入 `counts.previewsReused`），否则用本机 ffmpeg 预生成（并发 3，独立临时文件 `*.job-<jobId>.tmp.jpg` 后原子改名，失败不阻塞备份，计入 `counts.previewsGenerated`）；只有有效预览才复制到新消息 key，源预览不会被截断文件覆盖。只读备份工作区不再轮询消息/activity/WS 补漏，`GET /api/archive` 用聚合查询代替逐账号 COUNT，因此打开备份时不会因现场生成缩略图或后台轮询变慢（缩略图未命中才回退现场生成）。
- **不复制什么**：关闭的内容类型整类跳过；确实无法取得的媒体（例如 OpenWA 未开启 `CHAT_MEDIA_ARCHIVE_ENABLED=true`、或旧媒体未再成功下载）不会凭空产生，会计入 `counts.missingMedia` 并在备份卡片提示；源账号的 `sessionId`、工作人员绑定不复制，备份账号 `sessionId=''` 不连接网关、不参与同步/状态探测；`backup_meta` 只记选项、计数与失败原因，不记密钥。
- **容量**：每份备份占用 ≈ 所选消息正文（通常几十 KB～几 MB）+ 所选且已缓存媒体的字节数（卡片显示 `mediaFiles` 与 `mediaBytes`）。备份属于归档账号，媒体缓存维护的会话窗口/总量淘汰都会豁免它；需要回收空间时在「设置 → 备份」点「删除备份」（`DELETE /api/archive/:id`），会一并删除该备份的会话/消息/联系人/回执/标签与复制出来的媒体缓存文件，不影响源账号；源账号删除后备份仍然独立存在。
- **只读与恢复**：服务端对归档账号的所有非 GET 请求返回 `403 ACCOUNT_ARCHIVED`，只放行 `POST /api/accounts/:id/restore` 以及派生译文接口 `POST /api/messages/:id/translate`、`POST /api/conversations/:id/translate-messages`（译文写回快照行，不是对聊天事实的编辑）；只读备份内可点开联系人信息查看手机号、头像、关于、备注、媒体和群成员，但隐藏编辑资料、标签切换、群组管理、静音、刷新资料等写入口。**「恢复为账号」不是覆盖、也不是把备份合并进原账号**：它把这条备份快照本身改回普通活动账号，保留快照自己的全部会话/消息/联系人/媒体（独立账号 id）；原账号仍存在时名字自动用「源名（恢复）」避免重名，清空 `backup_meta` 与 `sessionId`，恢复后以「未连接」出现，需重新点「连接」扫码登录；原账号的数据不被改动，备份里的消息也不会并入原账号。
- **翻译与自动关闭**：备份里的单条/整会话翻译与普通账号一致——平时只显示原文，点「译」后才显示译文，切换会话或重新进入后隐藏；备份中缺少转写的语音可先转写再翻译。设置 → 备份提供「打开备份后自动关闭」（分钟，默认 1，`0` 关闭；保存在浏览器 `localStorage` 的 `wa_backup_autoclose_minutes`）：选中备份账号（`readOnlyWorkspace`）后立刻开始计时，到期即关闭备份、将其从工作区账号栏隐藏并切回可用普通账号（清空当前会话/消息/搜索）；停留在备份页、聊天空闲也会关闭。手动关闭：在备份按钮（如「主号备份」）上长按鼠标左键 3 秒（手机长按 3 秒），确认后同样隐藏该备份按钮并退出备份；没有单独的「关闭备份」按钮行或聊天内按钮（见 7.3）。隐藏的备份 id 存在 `localStorage['wa_backup_closed_ids']`，刷新/重开后仍在账号栏隐藏；备份本身保留，在「设置 → 备份」点「打开备份」会清除隐藏标记并重新显示/打开。
- **注意**：备份是创建时刻的快照，之后源账号新收的消息/媒体不会自动进入旧备份；需要更新内容请再创建一份新备份。服务器整机迁移时仍需用上面的 `scripts/backup.mjs --media` 或用 `DATA_DIR` 所在磁盘的快照，把整个 `server/data/`（含 `wa-crm.db`、`media-cache`、`media-preview`）一起带走。

### 7.2 0.9.116 备份后台化与打开提速（排查记录）

- **备份请求阻塞（0.9.116 前）**：`createManualBackup` 在同步 HTTP 请求里先补拉再复制，补拉并发 3、总预算 `min(25s, max(4s, 数量×0.8s))`；网关 `withMediaSlot` 每网关最小间隔 120ms，25 秒约最多 208 次请求，且预算结束只放弃等待、不会把仍在下载的结果带入本次快照，所以大账号会出现数百个「无法取得」且设置页卡住。
- **修复**：改为服务端后台 job（POST 202 + `GET /api/backup-jobs[/:id]`），补拉并发 4、软超时 40 秒、预算 30–300 秒；失败原因分类写入 `failures`；同账号复用运行中任务；源账号归档/删除时安全失败无半成品；前端全局追踪运行中任务并每 1.5 秒轮询，离开设置页/切页签仍继续，完成/失败只提示一次并刷新备份列表；失败任务可重试并保留选项。
- **打开慢**：只读备份工作区停掉 4 秒消息轮询、3 秒 activity 轮询、WS 重连补漏；`GET /api/archive` 去掉逐账号 COUNT（两条 `GROUP BY` 聚合）；备份任务复制前预生成缺失的图片/贴纸 JPEG 缩略图（并发 3，复用 ≥512 字节预览，临时文件独立命名并清理），复制时只复制有效预览。
- **红线**：归档只读的 `preHandler` 语义不变（非 GET 命中归档账号仍 403 `ACCOUNT_ARCHIVED`，仅放行 restore 与两个派生译文接口），`GET /api/backup-jobs` 是 GET 因此不被拦截；备份媒体仍独立复制到新 key，源/备份不共享文件；补拉与打开备份都不得触达网关（打开只读缓存命中，未命中归档直接 404），`withMediaSlot` 的每网关 120ms 间隔与并发上限不因补拉并发 4 而突破（每个请求仍经槽位）；不得复制 <512 字节的截断预览；后台缩略图失败不能阻塞备份完成。
- **验证**：`scripts/archive-regression.test.mjs` 21 项（含 ffmpeg 实测预生成）；`scripts/ui-regression.test.mjs` 151 项（含离开设置继续轮询/完成 toast、失败重试预填、只读工作区 4.6 秒内无会话/activity/消息轮询、切回普通账号恢复，以及只读翻译默认隐藏/切换会话隐藏）；冒烟 ALL PASS。真机仅做 APK 签名/版本/资源校验，后台备份跨设备时的实际网络体验仍需部署后在服务器上观察。

### 7.3 0.9.117–0.9.118 备份自动关闭、长按关闭与账号栏隐藏

- **现象（0.9.116 及以前）**：打开备份后停留在备份页时到了设置时间不会关闭，也没有关闭入口；0.9.117 增加了提示条按钮，但用户要求关闭后备份按钮从账号栏消失，并改为长按备份按钮 3 秒确认关闭。
- **根因**：0.9.115 的自动关闭只在离开备份页/失焦时计时，停留备份页永远不计时；旧关闭逻辑只切回普通账号，仍把备份 chip 留在账号栏；没有长按关闭手势。
- **最终行为（0.9.118）**：
  - `App.tsx` 用 `closedBackupIds`（localStorage `wa_backup_closed_ids`）记录已关闭备份 id；`workspaceAccounts = [...accounts, ...archivedAccounts.filter(not closed)]`，刷新时 `resolveActiveAccount` 只用可见备份列表，已关闭备份不会重新出现在账号栏或被选中。
  - 自动关闭：`useEffect` 在 `readOnlyWorkspace && backupAutoClose > 0` 时进入备份即计时（0 关闭，默认 1 分钟，范围 0–120），到期 `closeActiveBackup` 把备份加入隐藏列表、若仍是当前账号则 `selectAccount` 切回普通账号并清空当前会话/消息/搜索，停留在备份页也生效。
  - 手动关闭：移除 `.backup-exit-bar` 提示条行与聊天提示条内的「关闭备份」按钮（对应 CSS `.backup-exit-*` 已删除）。`ConversationList` 对 `.chip-backup` 备份按钮监听 Pointer Events：鼠标左键或触摸按住 3 秒调用 `onRequestCloseBackup` → App `closeBackup` 弹 `window.confirm`「关闭备份「…」？关闭后它会从工作区账号栏隐藏，备份数据不会被删除；需要再次查看时，请到「设置 → 备份」点「打开备份」」；确定后 `hideBackup` + 若为当前账号则 `leaveBackup`，并 toast「已关闭备份「…」，可在设置 → 备份中重新打开」；取消不变。移动超过 10px、松开、离开按钮、账号栏滚动、窗口失焦/页面隐藏、切换账号会取消计时；触发后抑制同一次 pointerup 产生的 click；`onContextMenu` 对备份按钮 `preventDefault()`、CSS 禁用选择/长按系统菜单，手机触摸同样生效。
  - 重新打开：`Settings` 的「打开备份」调用 App `onOpenBackup` → `reopenBackup(id)` 清除隐藏标记 + 关闭设置 + `selectAccount(id)`，备份按钮重新出现在账号栏最右侧并打开只读工作区。
- **红线**：自动关闭从进入备份视图即计时，不能依赖失焦/离开；关闭必须真正 `selectAccount` 离开归档账号并清空聊天/搜索，并把备份按钮从账号栏隐藏（持久化），不能只隐藏界面；关闭不删除/修改备份、不产生归档账号写请求；重开只通过「设置 → 备份 → 打开备份」；只读轮询/翻译默认隐藏/后台备份等红线不变。
- **验证**：`scripts/ui-regression.test.mjs` 151→154 项（新增/更新：停留备份页自动关闭后 chip 从账号栏消失并持久化、刷新仍隐藏、设置中重新打开恢复；无关闭按钮行/聊天按钮；鼠标长按 3 秒前不弹窗、确认后隐藏并清空聊天与搜索；390px 触摸长按 3 秒确认关闭；后台任务/只读轮询/翻译保持通过）；服务端 299/299、翻译 34/34、冒烟 ALL PASS。

## 8. 翻译流式输出与草稿语言切换（0.9.119）

- **流式链路**：草稿翻译走 `POST /api/translate/stream`（SSE，逐字返回）。旧实现只接受 localhost/127.0.0.1/`CORS_ORIGINS` 的 `Origin`，而浏览器同源 POST 也带 `Origin: https://<站点>`，线上被判 403 → 前端回退非流式 `POST /api/translate`，要等整段译文完成（约 4–5 秒）才显示；这不是缓存变慢。现在同源（`Origin` 的 host 等于请求 `Host` 或 `X-Forwarded-Host` 首项）也放行，校验通过后才写 `Access-Control-Allow-Origin`；外站仍 403 且不会触达 AI。
- **语言识别优先级**：`POST /api/conversations/:id/detect-language` 使用 `detectContactLanguage(..., { priority: 'interactive' })` → `detectLanguageByAi(text, configId, 'interactive')`，与用户手动翻译/单条翻译共用交互槽位；后台批量翻译、整会话翻译等仍走 `background`，不会让切换语言时的识别排在长队列之后。
- **前端缓存与竞态**：`changeDraftLang` 乐观更新两个下拉（`.pill-lang-select` 与 `.composer .lang-select`）、清空旧预览、abort 在途翻译；PATCH 成功/失败按请求序号回滚；`doTranslate({ target, restart, noCache })` 在切换语言后立即按新目标重译（`noCache: false`，仍可复用新目标语言缓存；旧语言的迟到结果因 target/seq 不匹配被丢弃，也不会触发非流式回退）；服务端 `translate_cache`（30 天清理）与同文并发合并/强制翻译逻辑不变。
- **验证**：`scripts/audit-fixes-regression.test.mjs`（同源/`X-Forwarded-Host` SSE 200、外站 403）、`scripts/translation-performance-regression.test.mjs`（交互识别优先于后台队列，35 项）、`scripts/ui-regression.test.mjs`（3 个语言切换用例，157 项）。

## 9. 草稿翻译语言检测共享与丢弃（0.9.121）

- **前端在途共享**：`Chat.tsx` 的 `detectContactLanguage` 用 `detectInFlightRef` 按 `会话 id:联系人 id` 缓存单一在途 Promise；打开「跟随对方」会话的自动补识别（延迟 300ms 发起）与 `doTranslate` 共用该请求，不重复 POST/不重复占用交互 AI 槽位；`force:true`（切换下拉选「跟随对方」）不复用普通检测，强制重新识别并保留 toast。
- **服务端原地提升**：`detectContactLanguage` 的 `languageDetectInFlight` 保存 `{ promise, options }`，`detectLanguageByAi` 接收同一 options 对象并传入 `withAiSlot`；交互式调用加入后台已排队任务时把 `options.priority` 改为 `'interactive'`，waiter 按最新优先级被唤醒；同联系人仍只发一次 AI 请求，后台任务数仍不超过 `AI_CONCURRENCY`，交互式仍只有单溢出槽。
- **草稿流优先**：`doTranslate` 先把 `/api/translate/stream` 请求发出后再启动语言检测（检测失败 catch 时也会补启）；首轮默认语言流式结果立即显示，检测到新语言仍 `noCache:false` 重启并复用新语言缓存；自动模式不触发 AI 检测。
- **缓存/提示词不变**：默认提示词、`cacheKey`、`translate_cache` 表与 24h 联系人语言检测节流（`language_checked_at`）保持不变；A/B 测速显示提示词差异在噪声内，单条草稿延迟瓶颈是模型/中转发一次请求（本地约 1.2–1.8s，波动时 4–6s）。
- **验证**：服务端 301/301、翻译性能 39/39、浏览器 UI 回归 164/164、冒烟 ALL PASS；`scripts/translation-performance-regression.test.mjs` 新增共享任务提升用例；`scripts/ui-regression.test.mjs` 新增自动模式 0 次检测、打开会话与草稿共享检测、F4 二次重译流式+失败保旧预览。

## 10. 消息收取与对话打开速度（0.9.122）

- **主动补拉兜底**：`POST /api/conversations/:id/sync-latest` → `catchUpConversationLatest` 只读网关最新一页（100 条，`fast` 快车道、8s 超时、0 重试），每会话单飞 + 3s 节流（`LATEST_CATCH_UP_INTERVAL_MS`），按 `history:true, silent:true` 静默入库，新增才广播 `history.synced`（不制造未读/提醒）；前端打开会话 `force:true` 触发，WS 重连/回到前台/可见聊天轮询也会在 4–8s 间隔兜底；只读备份、归档账号、非 OpenWA/无 sessionId 不触网。
- **入库去重索引化**：`findMessageRow` 用唯一索引精确/短 ID 匹配，后缀 `LIKE` 只限该会话 `conversation_id`（`idx_messages_conv`），新会话跳过；`routes.ts` ack/receipt/edit/reaction 同样先短 ID 精确并按 chatId 限定；不再每条消息扫描并排序全账号 `messages`。
- **SQLite 写入**：WAL + `PRAGMA synchronous=NORMAL`，减少 webhook 每条消息多次 autocommit 的 fsync；缓存/翻译链路不变。
- **前端列表与轮询**：已知会话 `message.new`/`message.updated`/`conversation.updated` 本地补丁预览/未读/最新译文，不下载全量会话列表；未知会话与无快照事件仍补拉；新增 45s 低频列表对账。打开会话仍先读本地 80 条并显示缓存，补拉并行且不阻塞首屏。
- **自动历史同步**：队列单并发（每会话完成后再等 1.5s 下一个），避免新会话爆发时抢占网关读取配额（每网关 750ms 间隔与 429 冷却保持）。
- **红线**：补拉静默、单飞、节流、快车道；不因补拉制造未读/通知；`@lid`/`@c.us` 不合并的方言匹配策略不变；归档只读 preHandler 与备份不触网关不变；`OPENWA_READ_INTERVAL_MS` 节流、429 冷却、`withMediaSlot` 等媒体红线不变；同步历史/补漏只同步不提醒。
- **验证**：服务端 304/304、翻译性能 39/39、浏览器 UI 165/165、冒烟 ALL PASS；新增与更新用例见 `docs/TROUBLESHOOTING.md` 19.4。

## 11. 滚动渲染、已读收敛与通知名称（0.9.123）

- **轮询与快照**：游标轮询回看 2 秒的重叠消息先做内容比较，相同不替换对象；`scheduleMessageSnapshot` 使用 `requestIdleCallback`（2s 超时兜底）延后 localStorage 读写，切会话/卸载取消；每 4 秒一次的重建与同步 1.8MB 快照写入不再发生。
- **滚动调度**：消息区 passive 原生监听 + rAF 滚动处理；`pinToBottom` 跟随底部即时+单 rAF，只有跳转按钮用 smooth；ResizeObserver rAF 合并；`showJump` 仅阈值变化 setState。CSS `will-change: scroll-position` / `touch-action: pan-y`。
- **已读收敛**：服务端 `/read` 本地清零+广播即返回，网关标记后台执行；前端 `sendReadReceipt` 300ms 防抖 + 失败 3 次重试；列表响应与 conversation.updated 对当前可见会话强制 unread=0 并重新确认；activity 的 `read:true` 消息不增加本地未读。
- **通知名称**：`contactNotificationName` 对占位名回退 `+号码`（群回退群组），接入 `message.new` 广播与 activity；前端通知用 `contactTitle` 格式化回退；Android KeepAlive 名称缓存同样回退号码并只缓存可用名。
- **译文编辑**：预览条新增编辑按钮（桌面/360px 手机不溢出），点击把译文填入输入框并聚焦修改，发送直接发送修改后的文本。
- **红线**：不改变只读备份、归档账号、同步/补漏静默、媒体/翻译并发等既有红线；翻译预览未改动前发送仍走译文+原文双语保存；编辑后走普通发送。
- **验证**：服务端 305/305、翻译 39/39、浏览器 UI 169/169、冒烟 ALL PASS，详见 `docs/TROUBLESHOOTING.md` 20.4。

## 12. 译文编辑快捷键设置（0.9.124）

- 设置项 `editPreviewHotkey`：服务端 `settings`/`staff_settings` 键 `edit_preview_hotkey`，默认 `F2`，允许 `F1`–`F12`（空串回落默认，非法值忽略），`GET /api/settings` 返回，员工设置白名单包含该字段。
- 前端 `SettingsInfo`/`DEFAULT_SETTINGS`/设置偏好下拉（自动保存并记住）；`Chat` 预览期间按配置快捷键等同于点击「编辑」按钮；输入框内优先于翻译快捷键，设置页/弹窗/媒体查看器内不触发。
- **验证**：服务端 305/305、翻译 39/39、浏览器 UI 170/170、冒烟 ALL PASS；新增默认/自定义/持久化用例见 `docs/TROUBLESHOOTING.md` 21。

## 13. 出站发送去重、闪烁与图片/文档缩放（0.9.125）

- **发送认领回推**：`sendMessage` 记录会话消息 rowid 水位；网关返回后先按 `sent.id` 做精确/裸 id/会话内后缀匹配，再按本次水位内同文本出站回推行认领（`sendEchoClaims` 防并发抢同一行），都没有才插入；统一补齐译文/引用字段并返回同一行。
- **客户端单气泡**：`Message.clientKey` 保存乐观气泡 React key，`MessageList` 用 `clientKey || id`；`sameMessagePayload` 内容比较 + `withExistingKey` 保留旧对象/键，刷新会话时不重建未变化消息；`onReplaceMessage` 支持按 `clientKey`/同文本 pending 兜底更新并清除重复 `waMessageId`。
- **布局稳定**：图片气泡固定 4:3、贴纸 160×160、视频 16:9 占位，自动加载媒体不再撑高列表；轮询/快照无变化不触发 state。
- **缩放**：`MediaZoomImage` 支持按钮/滚轮/双指/双击/拖动平移与适应重置（50%–500%）；`DocPreview` 的 PDF/Word/Excel/CSV/TXT 全部带缩放条与适应重置（PDF 用 canvas 重绘，其余 `zoom` 样式）。
- **验证**：服务端 306/306、翻译 39/39、浏览器 UI 171/171、冒烟 ALL PASS，详见 `docs/TROUBLESHOOTING.md` 22.5。
