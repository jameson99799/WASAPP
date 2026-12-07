# 服务器部署补充说明（Ubuntu 22.04 / 2C3.6G / 已有 Nginx + 2 个项目）

## 资源评估

- OpenWA 固定用 **Baileys** 引擎（`ENGINE_TYPE=baileys`），不启动 Chromium
- 容器内存限制：API 512 MB，OpenWA 1200 MB
- 预计实际占用：API ~150 MB，OpenWA ~300–500 MB
- 本项目端口：API `18787`、OpenWA `12785`，与现有项目（3001、7865、80/443）不冲突

## IP 直连测试（无域名时）

`.env` 里设置：

```ini
BIND_HOST=0.0.0.0
```

然后在腾讯云安全组放行 TCP `18787`，手机/电脑访问 `http://<公网IP>:18787`。
测试完成后改回 `BIND_HOST=127.0.0.1`，再走 Nginx + HTTPS。

容器访问宿主机 AI8-Hub：接口地址填 `http://host.docker.internal:7865/v1`。

## 隔离

- 独立目录 `/opt/WASAPP`、独立 compose 项目 `wasapp`
- 仅监听 `127.0.0.1:18787`（API）和 `127.0.0.1:12785`（OpenWA）
- 不修改现有 Nginx server 块，只新增站点文件
- 不删除/重启现有容器（服务器上目前没有 Docker 容器）

## 顺序

1. 安装 Docker + compose 插件（不重启 Nginx）
2. 拉取代码（私有仓库需 PAT 或临时公开）
3. 生成 `.env`（强 ACCESS_KEY / TOKEN_SECRET / WEBHOOK_SECRET）
4. `docker compose -p wasapp up -d --build`
5. 验证 `curl 127.0.0.1:18787/health`
6. 部署 OpenWA（可选）并设置 `ENGINE_TYPE=baileys`
7. 新增 Nginx 站点 + 证书
8. 手机/浏览器访问，配置 AI 接口与账号

## 回滚

```bash
docker compose -p wasapp down          # 停止并删除本项目容器（不动其他项目）
docker compose -p wasapp down -v       # 同时删除本项目数据卷（谨慎）
```

## 验证不影响现有项目

```bash
sudo nginx -t                          # 改配置后必须先测
curl -I http://127.0.0.1               # 现有站点仍正常
docker ps                              # 只有 wasapp-* 容器
```
