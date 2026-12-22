# OpenWA 部署加固清单（对照 OpenWA 0.41.x）

客服台只通过 OpenWA 的 REST + Webhook 工作。下面这些是**在网关上做、客服台代码无法代替**的配置；按顺序执行，每一步都能验证。

## 1. 每个客服台账号用会话级 API Key

OpenWA 现在支持 `allowedSessions` / `allowedChats` 的受限密钥。客服台的一个账号只需要它自己绑定的那个会话：

1. OpenWA 后台 → API Keys → 新建 **operator** 密钥。
2. 勾选该客服台账号使用的 WhatsApp 会话（不要选“全部”）。
3. 把这个密钥填进客服台「设置 → 账号 → 编辑 → 网关 API Key」，保存后点「连接」验证。

管理员密钥只留给网关维护（诊断里的会话清理/死信重投）。这样客服台配置泄露时，攻击者拿不到网关上其他会话。

## 2. 开启发送节流（群发/大量回复时最重要）

OpenWA 的 `SEND_PACING_ENABLED` 默认关闭。客服台有群发功能，开启后网关会按会话年龄给每日额度、限制新会话、连续失败熔断，显著降低封号风险：

```bash
cd ~/WASAPP/OpenWA   # 或你的 OpenWA 目录
# 在 .env 里追加/修改：
SEND_PACING_ENABLED=true
# 可选：按官方文档调整额度
# SEND_PACING_WARMUP_SCHEDULE=...
# SEND_PACING_COLD_DAILY_CAP=...
sudo systemctl restart wasapp-openwa
```

这不是发送速度的保险，而是降低风险；仍然只给愿意接收消息的客户群发。

## 3. 让聊天媒体留在网关磁盘上

默认 OpenWA 把媒体内联在 SQLite 行里，数据库会一直长；或者媒体被省略后客服台只能重新向 WhatsApp 下载（经常失败/过期）。建议：

```bash
# .env
MESSAGE_INLINE_MEDIA=archive
CHAT_MEDIA_ARCHIVE_ENABLED=true
CHAT_MEDIA_ARCHIVE_OUTBOUND=true          # 可选：我们发出去的也归档
CHAT_MEDIA_ARCHIVE_MAX_BYTES=26214400
MESSAGE_RETENTION_DAYS=0                  # 0 = 永不删除；按需设置
CHAT_MEDIA_ARCHIVE_TTL_DAYS=0             # 0 = 归档媒体永久保留
sudo systemctl restart wasapp-openwa
```

客服台也有自己的 `media-cache`（现在有 4 GiB 上限，可用 `MEDIA_CACHE_MAX_BYTES` 调整），两层缓存互不冲突。

## 4. 单实例生产建议

- `AUTO_START_SESSIONS=true`：网关重启后自动恢复已配对的会话（生产默认 false，客服台会显示离线直到手动点连接）。
- 定期升级 OpenWA 并看 `CHANGELOG.md`；客服台的 `docs/OPENWA-API-GAPS.md` 是快照，升级后要重新核对。
- 引擎选择：`whatsapp-web.js` 封号风险更低但每会话约 300–500 MB；`baileys` 更省内存但风险更高。按服务器内存与账号重要性选。

## 5. 客服台侧相关环境变量

```bash
# 网关是同一台机器时
# 客服台设置 → 账号 → 网关地址：http://127.0.0.1:2785/api

# 如果客服台部署在 nginx 后面并想按真实客户端 IP 限流：
TRUST_PROXY=1

# API 限流（默认 1200 次/分钟/客户端）
API_RATE_LIMIT_MAX=1200
API_RATE_LIMIT_WINDOW_MS=60000

# 媒体缓存上限（默认 4 GiB）
MEDIA_CACHE_MAX_BYTES=4294967296
```

## 6. 备份

```bash
cd ~/WASAPP
/opt/node24/bin/node scripts/backup.mjs --media --keep 14
# 放进 crontab（每天 03:00；必须用 Node 24 的绝对路径）
# 0 3 * * * /opt/node24/bin/node /home/ubuntu/WASAPP/scripts/backup.mjs --media --keep 14
```

数据库用 SQLite `VACUUM INTO` 做一致性快照，备份后会执行 `quick_check`。
