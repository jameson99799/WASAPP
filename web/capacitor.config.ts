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
  plugins: {
    LocalNotifications: {
      smallIcon: 'ic_stat_wa',
      iconColor: '#5b5bd6',
      sound: 'default',
    },
  },
};

export default config;
