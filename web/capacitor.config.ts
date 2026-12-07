import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.wacrm.app',
  appName: 'WA 客服台',
  webDir: 'dist',
  // 使用 http scheme，方便在局域网用 http://<服务器IP>:8787 连接（生产环境建议 HTTPS）。
  server: {
    androidScheme: 'http',
    cleartext: true,
  },
};

export default config;
