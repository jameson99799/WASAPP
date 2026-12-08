# 用 Nginx + HTTPS 开启浏览器系统通知

浏览器只允许 **HTTPS**（或 `http://localhost`）使用系统通知。通过 `http://服务器IP:18787` 访问时，`Notification.requestPermission()` 不会弹窗，这是浏览器安全策略，无法用前端代码绕过。

## 前提

- 有一个域名或子域名，A 记录指向服务器公网 IP，例如 `wa.example.com`
- 服务器安全组/防火墙放行 80、443
- Nginx 已安装（`sudo apt install nginx`）

## 1. 反向代理配置

```bash
sudo tee /etc/nginx/sites-available/wasapp >/dev/null <<'EOF'
server {
    listen 80;
    server_name wa.example.com;

    client_max_body_size 30m;

    location / {
        proxy_pass http://127.0.0.1:18787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # WebSocket（实时消息/同步进度）
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 3600s;
    }
}
EOF

sudo ln -sf /etc/nginx/sites-available/wasapp /etc/nginx/sites-enabled/wasapp
sudo nginx -t && sudo systemctl reload nginx
```

把 `wa.example.com` 换成你自己的域名。

## 2. 申请证书

```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d wa.example.com
```

Certbot 会自动改 Nginx 配置并加 443。完成后用 `https://wa.example.com` 访问。

## 3. 更新服务端公网地址

编辑 `~/WASAPP/server/.env`：

```bash
PUBLIC_BASE_URL=https://wa.example.com
```

然后重启：

```bash
sudo systemctl restart wasapp-api
```

这样 Webhook 地址、APK 下载链接也会使用 HTTPS。

## 4. 开启通知

1. 用 `https://wa.example.com` 打开
2. 设置 → 偏好 → 系统通知 → 开启通知
3. 浏览器会弹出权限框，点“允许”
4. 会立即收到一条测试通知

## 说明

- 如果坚持用 `http://IP:18787`，只能使用页面内提醒（收到消息时页面顶部 toast + 未读角标），不会有系统通知。
- APK 不受这个限制：APK 使用 Capacitor 本地通知，首次点“开启通知”会弹 Android 权限框。
- 如果之前点过“拒绝”，需要在浏览器地址栏左侧的站点设置里把通知改回“允许”，再点一次。
