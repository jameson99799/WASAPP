package com.wacrm.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

/**
 * Android 前台保活服务：让 App 进程在后台不被杀掉，WebView 里的 WebSocket 持续在线，
 * 新消息通知才能像微信一样实时弹出（需要一条常驻的低优先级通知，系统要求如此）。
 * 退出登录时由 KeepAlivePlugin.stop() 停止。
 */
public class KeepAliveService extends Service {
    public static final String CHANNEL_ID = "wa-service";
    public static final int NOTIFICATION_ID = 101;
    private PowerManager.WakeLock wakeLock;

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, buildNotification(), android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTIFICATION_ID, buildNotification());
        }
        acquireWakeLock();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // START_STICKY: 系统资源紧张杀掉后自动重建，保持在线。
        return START_STICKY;
    }

    private void createChannel() {
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm == null) return;
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID, "后台保持连接", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("保持 WhatsApp 客服台在线，及时收到新消息");
        channel.setShowBadge(false);
        nm.createNotificationChannel(channel);
    }

    private Notification buildNotification() {
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
            ? new Notification.Builder(this, CHANNEL_ID)
            : new Notification.Builder(this);
        return builder
            .setContentTitle("WA 客服台")
            .setContentText("正在保持连接，及时接收新消息")
            .setSmallIcon(R.drawable.ic_stat_wa)
            .setOngoing(true)
            .build();
    }

    private void acquireWakeLock() {
        // 部分 WakeLock 保持 CPU 醒着，锁屏后 WebSocket 也能继续收消息；
        // 设 6 小时上限，避免无限持锁耗电。
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (pm == null) return;
        if (wakeLock == null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "wacrm:keepalive");
            wakeLock.setReferenceCounted(false);
        }
        if (!wakeLock.isHeld()) wakeLock.acquire(6 * 60 * 60 * 1000L);
    }

    @Override
    public void onDestroy() {
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        wakeLock = null;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    public static void start(Context context) {
        Intent intent = new Intent(context, KeepAliveService.class);
        if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent);
        else context.startService(intent);
    }

    public static void stop(Context context) {
        context.stopService(new Intent(context, KeepAliveService.class));
    }
}
