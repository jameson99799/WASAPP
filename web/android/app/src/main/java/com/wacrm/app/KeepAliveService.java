package com.wacrm.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.PowerManager;

import androidx.core.app.NotificationCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.URLEncoder;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.Map;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;

/**
 * Android 前台保活服务：保持 App 进程在线，并自带一条到服务器的 WebSocket。
 *
 * 进程活着时 WebView 自己收消息、自己弹通知，本服务让出通知权（webAlive=true）；
 * 进程被系统杀死后 START_STICKY 在新进程里重建本服务，此时没有 WebView，
 * 本服务立即用自己的 WebSocket 重连，新消息直接发原生通知，点击直达对应会话。
 * 手机重启后由 BootReceiver 拉起。退出登录时由 KeepAlivePlugin.stop() 停止。
 */
public class KeepAliveService extends Service {
    public static final String CHANNEL_ID = "wa-service";
    public static final String MESSAGE_CHANNEL_ID = "wa-messages-v2";
    public static final int NOTIFICATION_ID = 101;
    public static final String PREFS = "wa-keepalive";
    public static final String KEY_BASE = "server_base";
    public static final String KEY_TOKEN = "token";
    public static final String KEY_MUTED = "muted_conversations";

    /** WebView 是否活着（MainActivity 生命周期维护）；活着时通知由 WebView 负责。 */
    private static volatile boolean webAlive = false;
    /** 服务是否在运行：WebView 用它决定后台通知由谁发。 */
    public static volatile boolean running = false;
    /** 当前运行的实例：静态 setWebAlive 要把变化传给运行中的服务。 */
    private static volatile KeepAliveService instance;

    private PowerManager.WakeLock wakeLock;
    private Handler handler;
    private OkHttpClient httpClient;
    private WebSocket socket;
    private long backoffMs = 0;
    /** 连接时刻：重连后不带历史消息回来，只通知之后到达的。 */
    private long connectedAt = 0;
    private final Map<String, String> nameCache = new HashMap<>();
    private final Deque<String> recentIds = new ArrayDeque<>();

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        running = true;
        createChannels();
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, buildNotification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTIFICATION_ID, buildNotification());
        }
        acquireWakeLock();
        HandlerThread thread = new HandlerThread("wa-keepalive");
        thread.start();
        handler = new Handler(thread.getLooper());
        connect();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // START_STICKY: 进程被杀后系统重建本服务，onCreate 里重新连接。
        return START_STICKY;
    }

    /** MainActivity 生命周期回调：App 活着时通知由 WebView 负责，服务让出 WebSocket。 */
    public static void setWebAlive(boolean alive) {
        webAlive = alive;
        KeepAliveService current = instance;
        if (current == null) return;
        if (alive) current.handler.post(current::closeCurrent);
        else current.handler.post(current::connect);
    }

    private synchronized void connect() {
        if (webAlive) return;
        SharedPreferences prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String base = prefs.getString(KEY_BASE, "");
        String token = prefs.getString(KEY_TOKEN, "");
        if (base.isEmpty() || token.isEmpty()) return;
        closeCurrent();
        String wsUrl = base.replaceFirst("^http", "ws")
            + "/ws?token=" + URLEncoder.encode(token, java.nio.charset.StandardCharsets.UTF_8);
        if (httpClient == null) {
            // 30s 心跳由服务器发；okhttp 自动回 pong。太快的重连靠 backoff 压住。
            httpClient = new OkHttpClient.Builder()
                .pingInterval(25, java.util.concurrent.TimeUnit.SECONDS)
                .connectTimeout(15, java.util.concurrent.TimeUnit.SECONDS)
                .readTimeout(0, java.util.concurrent.TimeUnit.MILLISECONDS)
                .build();
        }
        Request request = new Request.Builder().url(wsUrl).build();
        socket = httpClient.newWebSocket(request, listener);
    }

    private synchronized void closeCurrent() {
        if (socket != null) {
            try { socket.close(1000, "handover"); } catch (Exception ignored) { }
            socket = null;
        }
    }

    private final WebSocketListener listener = new WebSocketListener() {
        @Override
        public void onOpen(WebSocket webSocket, Response response) {
            backoffMs = 0;
            connectedAt = System.currentTimeMillis() - 5000;
            synchronized (recentIds) { recentIds.clear(); }
            refreshNames();
        }

        @Override
        public void onMessage(WebSocket webSocket, String text) {
            handleFrame(text);
        }

        @Override
        public void onFailure(WebSocket webSocket, Throwable t, Response response) {
            scheduleReconnect();
        }

        @Override
        public void onClosed(WebSocket webSocket, int code, String reason) {
            scheduleReconnect();
        }
    };

    private void scheduleReconnect() {
        if (webAlive || handler == null) return;
        // 15s cap instead of 60s: a network blip must not cost a minute of
        // notifications. Backoff still protects the server from flapping.
        backoffMs = backoffMs == 0 ? 2000 : Math.min(backoffMs * 2, 15_000);
        handler.postDelayed(this::connect, backoffMs);
    }

    private void handleFrame(String raw) {
        try {
            JSONObject evt = new JSONObject(raw);
            String type = evt.optString("type", "");
            // Keep the mute list in sync with the server: muting on the PC (or
            // any other device) must silence this phone's native notification
            // even while the WebView is suspended.
            if ("conversation.updated".equals(type)) {
                syncMute(evt.optJSONObject("conversation"));
                return;
            }
            if (!"message.new".equals(type)) return;
            if (webAlive) return;
            // The frame itself carries the mute state, so a stale local list
            // cannot produce a notification for a muted chat.
            if (evt.optBoolean("muted", false)) return;
            String conversationId = evt.optString("conversationId", "");
            if (isMuted(conversationId)) return;
            JSONObject message = evt.optJSONObject("message");
            if (conversationId.isEmpty() || message == null) return;
            if ("out".equals(message.optString("direction"))) return;
            String id = strOrNull(message, "id");
            long createdAt = message.optLong("createdAt", 0);
            if (createdAt > 0 && createdAt < connectedAt) return;
            if (id != null) {
                synchronized (recentIds) {
                    if (recentIds.contains(id)) return;
                    recentIds.addFirst(id);
                    while (recentIds.size() > 64) recentIds.removeLast();
                }
            }
            // JSON null 会被 optString 读成字面量 "null"，必须显式排除。
            String text = strOrNull(message, "translation");
            if (text == null || text.isEmpty()) text = strOrNull(message, "text");
            text = text == null ? "" : text.replaceAll("[\\x00-\\x1f]", "").replaceAll("\\s+", " ").trim();
            if (text.isEmpty()) text = "收到新消息";
            if (message.optBoolean("isGroup")) {
                String sender = strOrNull(message, "senderName");
                if (sender != null && !sender.isEmpty() && !"群成员".equals(sender)) text = sender + "：" + text;
            }
            String title = nameCache.get(conversationId);
            postNotification(conversationId, title == null || title.isEmpty() ? "WA 客服台" : title, text);
        } catch (Exception ignored) {
            /* 非消息帧（hello 等）直接忽略 */
        }
    }

    /** 静音会话清单（WebView 同步写进 prefs）：这些会话不弹原生通知。 */
    private boolean isMuted(String conversationId) {
        if (conversationId == null || conversationId.isEmpty()) return false;
        String raw = getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_MUTED, "");
        if (raw == null || raw.isEmpty()) return false;
        for (String id : raw.split(",")) {
            if (conversationId.equals(id.trim())) return true;
        }
        return false;
    }

    /** Applies one conversation's mute flag from a realtime frame. */
    private void syncMute(JSONObject conversation) {
        if (conversation == null) return;
        String id = conversation.optString("id", "");
        if (id.isEmpty()) return;
        boolean muted = conversation.optBoolean("muted", false);
        SharedPreferences prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String raw = prefs.getString(KEY_MUTED, "");
        LinkedHashSet<String> ids = new LinkedHashSet<>();
        if (raw != null && !raw.isEmpty()) {
            for (String part : raw.split(",")) {
                String trimmed = part.trim();
                if (!trimmed.isEmpty()) ids.add(trimmed);
            }
        }
        boolean changed = muted ? ids.add(id) : ids.remove(id);
        if (changed) prefs.edit().putString(KEY_MUTED, String.join(",", ids)).apply();
    }

    /** 只接受 JSON 字符串：JSON null / 数字 / 对象一律视为缺失。 */
    private static String strOrNull(JSONObject object, String key) {
        Object value = object.opt(key);
        return value instanceof String ? (String) value : null;
    }

    /** 拉一次会话列表建立 id→名称缓存；此后收到新会话名字暂时用兜底标题。 */
    private void refreshNames() {
        handler.post(() -> {
            SharedPreferences prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            String base = prefs.getString(KEY_BASE, "");
            String token = prefs.getString(KEY_TOKEN, "");
            if (base.isEmpty() || token.isEmpty()) return;
            try {
                Request request = new Request.Builder()
                    .url(base + "/api/conversations")
                    .header("Authorization", "Bearer " + token)
                    .build();
                Response response = httpClient.newCall(request).execute();
                String body = response.body() == null ? "" : response.body().string();
                response.close();
                if (!response.isSuccessful()) return;
                JSONArray list = new JSONArray(body);
                synchronized (nameCache) { nameCache.clear(); }
                for (int i = 0; i < list.length(); i++) {
                    JSONObject conv = list.optJSONObject(i);
                    if (conv == null) continue;
                    JSONObject contact = conv.optJSONObject("contact");
                    String name = contact == null ? "" : contact.optString("name", "");
                    if (!name.isEmpty()) synchronized (nameCache) { nameCache.put(conv.optString("id", ""), name); }
                }
            } catch (Exception ignored) {
                /* 名字缓存失败时通知标题退化为「WA 客服台」 */
            }
        });
    }

    private void postNotification(String conversationId, String title, String body) {
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm == null || !nm.areNotificationsEnabled()) return;
        int id = Math.abs(conversationId.hashCode()) % 1_000_000 + 1000;
        Intent intent = new Intent(this, MainActivity.class);
        intent.setAction("wa.open." + conversationId);
        intent.putExtra("wa_open_conversation", conversationId);
        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pending = PendingIntent.getActivity(
            this, id, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new NotificationCompat.Builder(this, MESSAGE_CHANNEL_ID)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setSmallIcon(R.drawable.ic_stat_wa)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setContentIntent(pending)
            .build();
        nm.notify(id, notification);
    }

    private void createChannels() {
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm == null) return;
        NotificationChannel service = new NotificationChannel(
            CHANNEL_ID, "后台保持连接", NotificationManager.IMPORTANCE_LOW);
        service.setDescription("保持 WhatsApp 客服台在线，及时收到新消息");
        service.setShowBadge(false);
        nm.createNotificationChannel(service);
        // 消息渠道用全新 ID（v2）：渠道级别创建后系统不允许程序更改，旧 ID 在部分
        // 设备上曾被以低优先级创建过，换 ID 才能保证悬浮横幅级别。旧渠道一并清理。
        nm.deleteNotificationChannel("wa-messages");
        NotificationChannel messages = new NotificationChannel(
            MESSAGE_CHANNEL_ID, "新消息", NotificationManager.IMPORTANCE_HIGH);
        messages.setDescription("收到 WhatsApp 新消息时提醒");
        messages.enableVibration(true);
        nm.createNotificationChannel(messages);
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
        instance = null;
        running = false;
        if (handler != null) handler.getLooper().quitSafely();
        handler = null;
        closeCurrent();
        if (httpClient != null) {
            httpClient.dispatcher().executorService().shutdown();
            httpClient.connectionPool().evictAll();
            httpClient = null;
        }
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
        webAlive = false;
        context.stopService(new Intent(context, KeepAliveService.class));
    }
}
