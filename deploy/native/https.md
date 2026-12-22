# 用 Nginx + HTTPS 开启浏览器系统通知

浏览器只允许 **HTTPS**（或 `http://localhost`）使用系统通知。通过 `http://服务器IP:18787` 访问时，`Notification.requestPermission()` 不会弹窗，这是浏览器安全策略，无法用前端代码绕过。

## 前提

- 有一个域名或子域名，A 记录指向服务器公网 IP，例如 `wa.example.com`
- 服务器安全组/防火墙放行 80、443（**不要放行 18787 直连**）
- Nginx 已安装（`sudo apt install nginx`）

## 1. 反向代理配置

推荐直接使用仓库里的完整配置 `deploy/nginx-wasapp.conf`（含 HTTP/2、TLS 会话复用、HSTS、SSE 关闭缓冲、`/ws` 独立 Upgrade location）：

```bash
sudo cp ~/WASAPP/deploy/nginx-wasapp.conf /etc/nginx/sites-available/wasapp
sudo sed -i 's/crm.example.com/wa.example.com/g' /etc/nginx/sites-available/wasapp
sudo ln -sf /etc/nginx/sites-available/wasapp /etc/nginx/sites-enabled/wasapp
sudo nginx -t && sudo systemctl reload nginx
```

要点（配置里已带）：`X-Forwarded-For $remote_addr`（覆盖而不是追加，防止伪造来源 IP）；只有 `location /ws` 设置 `Upgrade/Connection "upgrade"`，其余路径保持上游 keep-alive。

## 2. 申请证书

```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d wa.example.com
```

Certbot 会自动改 Nginx 配置并加 443；完成后用 `https://wa.example.com` 访问。

## 3. 更新服务端配置

编辑 `~/WASAPP/server/.env`：

```bash
PUBLIC_BASE_URL=https://wa.example.com
HOST=127.0.0.1
TRUST_PROXY=1
```

重启：

```bash
sudo systemctl restart wasapp-api
```

这样 Webhook 地址、APK 下载链接都会使用 HTTPS，登录锁定/限流也按真实客户端 IP 计算。

## 4. 开启通知

1. 用 `https://wa.example.com` 打开
2. 设置 → 偏好 → 系统通知 → 开启通知
3. 浏览器会弹出权限框，点「允许」
4. 会立即收到一条测试通知

## 说明

- 如果在登录页坚持填 `http://` 公网地址，网页端会直接拒绝（访问密钥/聊天会明文传输）；本机/局域网 `http://192.168.x.x` 仍允许。
- APK 使用 Capacitor 本地通知，首次登录后会请求 Android 通知权限；若拒绝需到系统设置 → 应用 → 通知中开启。
- 如果之前点过「拒绝」，需要在浏览器地址栏左侧的站点设置里把通知改回「允许」，再点一次。
