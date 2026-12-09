# 升级到 v0.9.0

本次升级包含 **数据库结构变化**（新增 `messages.pinned`、`sync_jobs` 表、FTS5 全文索引），
启动时会自动迁移，**但请先备份 `server/data`**。

- 迁移是幂等的：重复启动不会重复建表/建索引。
- 首次启动会为存量消息重建全文索引，1 万条大约 1–2 秒。
- 回滚只需把代码切回上一个 tag/commit，新增的列和表旧版本会忽略。

```bash
# 先看一眼当前版本
cd ~/WASAPP && git log --oneline -1
```

---

## 一、备份（必做）

```bash
cd ~/WASAPP
sudo cp -a server/data server/data.bak-$(date +%F-%H%M)
ls -la server/data.bak-*
```

`server/data` 里是 SQLite 主库 + WAL + `media-cache`。想连媒体一起备份就备份整个目录（上面就是）。

---

## 二、A. 原生部署（systemd，Node 在 /opt/node24）

```bash
cd ~/WASAPP

# 1) 拉新代码
git pull origin main

# 2) 装依赖 + 构建（顺序无所谓，两个都要跑）
export npm_config_registry=https://registry.npmmirror.com
/opt/node24/bin/npm ci --prefix server
/opt/node24/bin/npm ci --prefix web
/opt/node24/bin/npm run build --prefix server
/opt/node24/bin/npm run build --prefix web

# 3) 建议在 server/.env 里加一行，生产环境不再写入演示账号
grep -q '^SEED_DEMO=' server/.env || echo 'SEED_DEMO=0' >> server/.env

# 4) 重启
sudo systemctl restart wasapp-api
sudo systemctl status wasapp-api --no-pager -l | head -20
```

看日志确认迁移和 webhook 重注册：

```bash
sudo journalctl -u wasapp-api -n 60 --no-pager
```

正常应该能看到 `WA 客服台 API ready`，并且**没有** SQLite 报错。

---

## 二、B. Docker 部署

> ⚠️ 新镜像改为 **非 root（uid 1000 / node）** 运行。旧版本以 root 写过 `server/data`，
> 如果不改属主，容器会报 `SQLITE_CANTOPEN`。先执行这一步：

```bash
cd ~/WASAPP
sudo chown -R 1000:1000 server/data
```

然后：

```bash
cd ~/WASAPP
git pull origin main

# .env 在项目根目录（compose 读这个），确认这几项
#   ACCESS_KEY=...
#   TOKEN_SECRET=...
#   PUBLIC_BASE_URL=https://你的域名
#   WEBHOOK_SECRET=...
#   SEED_DEMO=0
cat .env

docker compose up -d --build
docker compose ps
docker compose logs -f --tail=80 api
```

> 注意：镜像不再包含 `server/.env`。容器内的配置只来自 compose 的 `environment:`
> 和项目根目录的 `.env`（compose 会自动读取）。如果你以前只在 `server/.env` 里写过 API Key 之类，
> 那些是存在数据库里的，不受影响；只有 `ACCESS_KEY` / `TOKEN_SECRET` / `WEBHOOK_SECRET`
> 这类**环境变量**要确认在根目录 `.env` 里。

---

## 三、验证

```bash
# 服务活着
curl -s http://127.0.0.1:18787/health

# 版本变成 0.9.0（需要带 token）
KEY=你的访问密钥
TOKEN=$(curl -s -X POST http://127.0.0.1:18787/api/auth/login \
  -H 'Content-Type: application/json' -d "{\"key\":\"$KEY\"}" | sed 's/.*"token":"\([^"]*\)".*/\1/')
curl -s http://127.0.0.1:18787/api/version -H "Authorization: Bearer $TOKEN"
```

浏览器登录后逐项点一遍：

1. **会话列表 / 聊天**能正常打开（新 UI）。
2. 随便一个会话**上滑到顶部** → 出现「查看更早的消息」，点了能加载出更早的消息。
3. 会话右上「⋮」→「在会话中搜索」→ 输中文关键词，能搜到并可点击跳转。
4. 发一条消息 → 气泡出现、状态从"发送中"变成单勾/双勾。
5. 让对方回一条 → **对方在手机上编辑/撤回**，网页端应当跟着变（这次修的就是这个）。
6. 设置 → 账号 → 点「连接」→ 二维码能正常出。
7. 设置 → 账号 → 眼睛图标旁边能看到「退出登录」入口（删账号时也会先注销设备）。

如果第 5 项不生效，说明 OpenWA 侧 webhook 还是旧的订阅列表：

```bash
# 重启时会自动重注册；也可以手动确认
curl -s http://127.0.0.1:18787/api/accounts -H "Authorization: Bearer $TOKEN" | head -c 400
# 需要看到 message.edited / message.reaction / session.status 相关能力生效
```

自动注册失败时，去 OpenWA 面板把 webhook 的 events 至少勾上：
`message.received, message.sent, message.ack, message.failed, message.revoked, message.edited, message.reaction, presence.update, session.status, session.disconnected, call.received`

---

## 四、手机端

`wa-crm-debug.apk` 是**旧界面**打的包，需要重新构建（本地有 JDK 17 + Android SDK 时）：

```bash
cd ~/WASAPP/web
npm run build
npx cap sync android
cd android
./gradlew assembleDebug
# 产物：web/android/app/build/outputs/apk/debug/app-debug.apk
```

没条件重新打包也行：旧 APK 仍能连上（WebSocket 的 `?token=` 旧方式保留了兼容），
只是**头像会显示不出来**（`/api/avatar` 现在需要 token）。直接改用手机浏览器 / PWA 打开即可。

---

## 五、回滚

```bash
cd ~/WASAPP
git log --oneline -3            # 找到升级前的 commit
git checkout 18a8314            # ← 换成实际的旧 commit
/opt/node24/bin/npm ci --prefix server
/opt/node24/bin/npm run build --prefix server
/opt/node24/bin/npm ci --prefix web
/opt/node24/bin/npm run build --prefix web
sudo systemctl restart wasapp-api
```

Docker：

```bash
git checkout 18a8314
docker compose up -d --build
```

数据库不用回滚（新列/新表对旧版本无影响）。真要回滚数据再恢复备份：

```bash
sudo rm -rf server/data && sudo cp -a server/data.bak-XXXX server/data
```

---

## 六、这一版改了哪些环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `SEED_DEMO` | `1` | 设为 `0` 时不再写入演示账号/示例话术（**生产建议 0**） |
| `AI_CONCURRENCY` | `4` | AI 请求全局并发上限，429 多就调到 2 |
| `LOG_LEVEL` | `info` | Fastify 日志级别 |

其余（`ACCESS_KEY` / `TOKEN_SECRET` / `PUBLIC_BASE_URL` / `WEBHOOK_SECRET` / `DATA_DIR` / `OPENWA_DB_PATH`）不变。
