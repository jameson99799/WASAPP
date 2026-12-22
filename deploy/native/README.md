# 无 Docker 原生部署（Ubuntu 22.04）

适用：服务器已有 Node 项目，不希望安装 Docker / 改动系统 Node 环境。

**核心原则**：Node 24 只装在 `/opt/node24`，通过绝对路径调用；现有项目的 `node` 命令与依赖完全不受影响。

## 0. 确认现状（只读）

```bash
which node
node -v
```

记下现有 Node 版本；下面不会修改它。

## 1. 安装独立 Node 24

```bash
cd /tmp
```

```bash
curl -fSLO https://registry.npmmirror.com/-/binary/node/v24.16.0/node-v24.16.0-linux-x64.tar.xz
```

```bash
sudo mkdir -p /opt/node24
```

```bash
sudo tar -xJf node-v24.16.0-linux-x64.tar.xz -C /opt/node24 --strip-components=1
```

```bash
/opt/node24/bin/node -v
```

```bash
/opt/node24/bin/npm -v
```

## 2. 拉代码并构建

```bash
cd ~
```

```bash
git clone https://github.com/jameson99799/WASAPP.git WASAPP
```

```bash
cd WASAPP
```

```bash
export npm_config_registry=https://registry.npmmirror.com
```

```bash
/opt/node24/bin/npm ci --prefix server
```

```bash
/opt/node24/bin/npm ci --prefix web
```

```bash
/opt/node24/bin/npm run build --prefix web
```

```bash
/opt/node24/bin/npm run build --prefix server
```

## 3. 配置

```bash
cd ~/WASAPP/server
```

```bash
ACCESS=$(openssl rand -hex 24)
SECRET=$(openssl rand -hex 24)
WH=$(openssl rand -hex 24)
cat > .env <<EOF
PORT=18787
HOST=127.0.0.1
TRUST_PROXY=1
ACCESS_KEY=$ACCESS
TOKEN_SECRET=$SECRET
WEBHOOK_SECRET=$WH
PUBLIC_BASE_URL=http://127.0.0.1:18787
DATA_DIR=./data
SEED_DEMO=0
EOF
echo "===== 登录密钥，请保存 ====="
echo $ACCESS
```

> 接 Nginx 时保持 `HOST=127.0.0.1`、`TRUST_PROXY=1`，并把 Nginx 的 `X-Forwarded-For` 设为 `$remote_addr`（不要用 `$proxy_add_x_forwarded_for`）；同时确认防火墙没有放行 18787 直连，否则客户端可伪造来源 IP。

## 4. 先手动试运行

```bash
/opt/node24/bin/node dist/index.js
```

另开一个终端：

```bash
curl -s http://127.0.0.1:18787/health
```

成功后可 `Ctrl+C` 停掉，交给 systemd。

## 5. 注册 systemd 服务

```bash
sudo cp ~/WASAPP/deploy/native/wasapp-api.service /etc/systemd/system/
```

```bash
sudo systemctl daemon-reload
```

```bash
sudo systemctl enable --now wasapp-api
```

```bash
sudo systemctl status wasapp-api --no-pager
```

```bash
curl -s http://127.0.0.1:18787/health
```

日志：`sudo journalctl -u wasapp-api -f`

## 6. OpenWA（可选，扫码登录用）

```bash
cd ~/WASAPP
```

```bash
git clone https://github.com/rmyndharis/OpenWA.git OpenWA
```

```bash
cd OpenWA
```

```bash
cp .env.minimal .env
```

```bash
sed -i 's/^PORT=2785/PORT=12785/' .env
```

```bash
sed -i 's/^ENGINE_TYPE=whatsapp-web.js/ENGINE_TYPE=baileys/' .env
```

```bash
sed -i 's/^NODE_ENV=development/NODE_ENV=production/' .env
```

```bash
/opt/node24/bin/npm ci
```

```bash
/opt/node24/bin/npm run build
```

```bash
/opt/node24/bin/node dist/main.js
```

首次启动后读取 API Key：

```bash
cat ~/WASAPP/OpenWA/data/.api-key
```

注册服务（先 Ctrl+C 停掉手动进程）：

```bash
sudo cp ~/WASAPP/deploy/native/wasapp-openwa.service /etc/systemd/system/
```

```bash
sudo systemctl daemon-reload
```

```bash
sudo systemctl enable --now wasapp-openwa
```

App 里新增 OpenWA 账号：

- Base URL：`http://127.0.0.1:12785/api`
- API Key：上面 `data/.api-key` 的内容

Webhook（OpenWA 面板手动添加）：`http://127.0.0.1:18787/api/webhooks/openwa/<账号ID>`

## 7. 验证现有项目未受影响

```bash
curl -I https://sunseasteel.com
```

```bash
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:7865
```

```bash
systemctl status wasapp-api --no-pager
```

## 8. 更新与回滚

```bash
cd ~/WASAPP
git pull
/opt/node24/bin/npm ci --prefix server
/opt/node24/bin/npm ci --prefix web
/opt/node24/bin/npm run build --prefix web
/opt/node24/bin/npm run build --prefix server
sudo systemctl restart wasapp-api
```

回滚：

```bash
sudo systemctl disable --now wasapp-api wasapp-openwa
```

不删除 `/opt/node24` 也不影响现有项目；确认不用后可 `sudo rm -rf /opt/node24 /home/ubuntu/WASAPP`。

## 与 Docker 方案的差异

| 项 | Docker | 原生 |
|---|---|---|
| 功能 | 完全一致 | 完全一致 |
| 隔离 | 容器 + 网络命名空间 | 独立目录 + 端口 + systemd 限制 |
| 资源开销 | 略高（Docker 守护进程） | 更低 |
| 对现有项目影响 | 低（会加 iptables/网桥） | **最低**（不装系统包、不动 Node） |
| 更新 | `compose build` | `npm run build` + `systemctl restart` |
| 日志 | `docker logs` | `journalctl -u` |
