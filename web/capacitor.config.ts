import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.wacrm.app',
  appName: 'WA 客服台',
  webDir: 'dist',
  // http scheme so the APK can reach http://<server>:port on LAN deployments.
  server: {
    androidScheme: 'http',
    cleartext: true,
  },
  plugins: {
    LocalNotifications: {
      smallIcon: 'ic_stat_wa',
      iconColor: '#00a884',
      sound: 'default',
    },
  },
};

export default config;
