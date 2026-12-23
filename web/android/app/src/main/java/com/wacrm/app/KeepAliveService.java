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

import java.io.IOException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.FormBody;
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
 *
 * 在直连中国大陆→美国的链路上，WebSocket 经常「假在线」：TCP 不报错但帧已停，
 * 要几十秒才会被 ping 超时发现。本服务同时每 4 秒轮询 /api/activity（只返回
 * 新增入站消息，几百字节），所以即使 socket 卡死，通知也能在数秒内到达。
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
    /** Short-timeout client for HTTP polls (the WS client has no read timeout). */
    private OkHttpClient pollClient;
    private volatile WebSocket socket;
    /** Invalidates a ticket request whose WebSocket must no longer be opened. */
    private int wsGeneration = 0;
    private long backoffMs = 0;
    /** 连接时刻：重连后不带历史消息回来，只通知之后到达的。 */
    private long connectedAt = 0;
    private final Map<String, String> nameCache = new HashMap<>();
    private final Deque<String> recentIds = new ArrayDeque<>();
    /** Rowid cursor of GET /api/activity; -1 means "establish baseline on next poll". */
    private volatile long activityRow = -1;
    private volatile String activityId = "";
    private volatile int activityGeneration = 0;
    private final Runnable pollTask = this::pollActivity;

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
        handler.post(pollTask);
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
        else current.handler.post(() -> {
            if (!current.running) return;
            current.connect();
            current.resetActivity();
        });
    }

    private synchronized void connect() {
        if (webAlive) return;
        SharedPreferences prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String base = prefs.getString(KEY_BASE, "");
        String token = prefs.getString(KEY_TOKEN, "");
        if (base.isEmpty() || token.isEmpty()) return;
        closeCurrent();
        if (httpClient == null) {
            // 8s ping：漏掉一次 pong 下一次 ping 就会断开（约 16s），而不是旧版
            // 25s 心跳要 ~50s 才发现直连链路上的假在线 socket。
            httpClient = new OkHttpClient.Builder()
                .pingInterval(8, TimeUnit.SECONDS)
                .connectTimeout(8, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .build();
            // WebSocket 客户端 readTimeout=0，不能拿它做 HTTP 轮询，否则一个
            // 卡死的请求会永远占住回调线程。
            pollClient = new OkHttpClient.Builder()
                .connectTimeout(6, TimeUnit.SECONDS)
                .readTimeout(6, TimeUnit.SECONDS)
                .callTimeout(8, TimeUnit.SECONDS)
                .build();
        }
        // The server no longer accepts the long-lived session token in the URL:
        // exchange it for a single-use WebSocket ticket first (same as the web app).
        final int generation = ++wsGeneration;
        final String wsBase = base.replaceFirst("^http", "ws");
        Request ticketRequest = new Request.Builder()
            .url(base + "/api/ws-ticket")
            .header("Authorization", "Bearer " + token)
            .post(new FormBody.Builder().build())
            .build();
        pollClient.newCall(ticketRequest).enqueue(new Callback() {
            @Override
            public void onFailure(Call call, IOException e) {
                if (generation == wsGeneration) scheduleReconnect();
            }

            @Override
            public void onResponse(Call call, Response response) {
                try (Response body = response) {
                    if (generation != wsGeneration || webAlive) return;
                    if (response.code() == 401) {
                        stopSelf();
                        return;
                    }
                    if (!response.isSuccessful() || response.body() == null) {
                        scheduleReconnect();
                        return;
                    }
                    String ticket = new JSONObject(response.body().string()).optString("ticket", "");
                    if (ticket.isEmpty()) {
                        scheduleReconnect();
                        return;
                    }
                    String wsUrl = wsBase + "/ws?ticket=" + URLEncoder.encode(ticket, StandardCharsets.UTF_8);
                    synchronized (KeepAliveService.this) {
                        if (generation != wsGeneration || webAlive) return;
                        socket = httpClient.newWebSocket(new Request.Builder().url(wsUrl).build(), listener);
                    }
                } catch (Exception e) {
                    if (generation == wsGeneration) scheduleReconnect();
                }
            }
        });
    }

    private synchronized void closeCurrent() {
        // Invalidate any ticket request still in flight for the old socket.
        wsGeneration++;
        WebSocket current = socket;
        socket = null;
        if (current != null) {
            try { current.close(1000, "handover"); } catch (Exception ignored) { }
        }
    }

    private final WebSocketListener listener = new WebSocketListener() {
        @Override
        public void onOpen(WebSocket webSocket, Response response) {
            if (webSocket != socket) return;
            backoffMs = 0;
            connectedAt = System.currentTimeMillis() - 5000;
            refreshNames();
        }

        @Override
        public void onMessage(WebSocket webSocket, String text) {
            if (webSocket != socket) return;
            handleFrame(text);
        }

        @Override
        public void onFailure(WebSocket webSocket, Throwable t, Response response) {
            if (webSocket != socket) return;
            socket = null;
            if (response != null && response.code() == 401) {
                stopSelf();
                return;
            }
            scheduleReconnect();
        }

        @Override
        public void onClosed(WebSocket webSocket, int code, String reason) {
            if (webSocket != socket) return;
            socket = null;
            scheduleReconnect();
        }
    };

    private void scheduleReconnect() {
        Handler h = handler;
        if (webAlive || h == null || !running) return;
        // 1s first retry, 6s cap: a fresh TCP/TLS connection often works while
        // the old one is silently stalled on a lossy direct cross-border link.
        backoffMs = backoffMs == 0 ? 1000 : Math.min(backoffMs * 2, 6_000);
        h.postDelayed(this::connect, backoffMs);
    }

    /** Restarts the activity cursor from the current high-water mark. */
    private void resetActivity() {
        activityGeneration++;
        activityRow = -1;
        activityId = "";
        pollActivity();
    }

    private void schedulePoll(long delayMs) {
        Handler h = handler;
        if (h == null) return;
        h.removeCallbacks(pollTask);
        if (!webAlive && running) {
            // Renew the 6h partial wake lock on each poll tick (acquire is a
            // no-op while it is still held): after >6h in the background the
            // first lock silently expired and Doze could starve the socket.
            acquireWakeLock();
            h.postDelayed(pollTask, delayMs);
        }
    }

    /**
     * HTTP fallback: polls /api/activity every 4s and notifies for new inbound
     * messages. Runs independently of the WebSocket, so a half-open socket on
     * a direct China -> US link no longer delays notifications by ~50s.
     */
    private void pollActivity() {
        if (webAlive || !running) return;
        SharedPreferences prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String base = prefs.getString(KEY_BASE, "");
        String token = prefs.getString(KEY_TOKEN, "");
        OkHttpClient client = pollClient;
        if (base.isEmpty() || token.isEmpty() || client == null) {
            schedulePoll(4000);
            return;
        }
        final int generation = activityGeneration;
        final long row = activityRow;
        final String id = activityId;
        String url = base + "/api/activity" + (row >= 0
            ? "?after=" + row + "&afterId=" + URLEncoder.encode(id == null ? "" : id, StandardCharsets.UTF_8)
            : "");
        Request request = new Request.Builder()
            .url(url)
            .header("Authorization", "Bearer " + token)
            .build();
        client.newCall(request).enqueue(new Callback() {
            @Override
            public void onFailure(Call call, IOException e) {
                schedulePoll(4000);
            }

            @Override
            public void onResponse(Call call, Response response) {
                int count = 0;
                boolean unauthorized = false;
                try {
                    if (response.code() == 401) unauthorized = true;
                    if (response.isSuccessful() && response.body() != null) {
                        String body = response.body().string();
                        if (!webAlive && running && generation == activityGeneration) {
                            JSONObject data = new JSONObject(body);
                            JSONObject cursor = data.optJSONObject("cursor");
                            if (cursor != null) {
                                activityRow = cursor.optLong("row", activityRow);
                                activityId = cursor.optString("id", activityId);
                            }
                            JSONArray messages = data.optJSONArray("messages");
                            if (messages != null) {
                                count = messages.length();
                                for (int i = 0; i < count; i++) {
                                    JSONObject item = messages.optJSONObject(i);
                                    if (item == null) continue;
                                    // Already read (read watermark on the server): never notify late.
                                    if (!item.optBoolean("unread", true)) continue;
                                    JSONObject message = item.optJSONObject("message");
                                    if (message == null) continue;
                                    handleIncoming(
                                        item.optString("conversationId", ""),
                                        item.optString("contactName", ""),
                                        message,
                                        item.optBoolean("muted", false),
                                        item.optBoolean("isGroup", false),
                                        false);
                                }
                            }
                        }
                    }
                } catch (Exception ignored) {
                    count = 0;
                } finally {
                    response.close();
                }
                if (unauthorized) {
                    // Revoked/expired session: retrying every 4s forever only
                    // burns battery/traffic. Stop until the user logs in again.
                    running = false;
                    stopSelf();
                    return;
                }
                schedulePoll(count >= 50 ? 300 : 4000);
            }
        });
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
            if ("call.received".equals(type)) {
                if (webAlive) return;
                postCallNotification(
                    evt.optString("callId", ""),
                    evt.optString("from", ""),
                    evt.optBoolean("isVideo", false));
                return;
            }
            if (!"message.new".equals(type)) return;
            if (webAlive) return;
            String conversationId = evt.optString("conversationId", "");
            JSONObject message = evt.optJSONObject("message");
            if (conversationId.isEmpty() || message == null) return;
            boolean isGroup = evt.optBoolean("isGroup", message.optBoolean("isGroup", false));
            handleIncoming(
                conversationId,
                evt.optString("contactName", ""),
                message,
                evt.optBoolean("muted", false),
                isGroup,
                true);
        } catch (Exception ignored) {
            /* 非消息帧（hello 等）直接忽略 */
        }
    }

    /**
     * One notification path for both the socket and the HTTP poll. `id` dedup
     * makes the two channels safe to run together: whichever sees a message
     * first notifies, the other is a no-op.
     */
    private void handleIncoming(
        String conversationId,
        String contactName,
        JSONObject message,
        boolean muted,
        boolean isGroup,
        boolean checkConnectedAt
    ) {
        if (webAlive || !running) return;
        if (conversationId == null || conversationId.isEmpty() || message == null) return;
        // The frame itself carries the mute state, so a stale local list
        // cannot produce a notification for a muted chat.
        if (muted || isMuted(conversationId)) return;
        if ("out".equals(message.optString("direction"))) return;
        String id = strOrNull(message, "id");
        long createdAt = message.optLong("createdAt", 0);
        if (checkConnectedAt && createdAt > 0 && createdAt < connectedAt) return;
        if (id != null) {
            synchronized (recentIds) {
                if (recentIds.contains(id)) return;
                recentIds.addFirst(id);
                while (recentIds.size() > 128) recentIds.removeLast();
            }
        }
        if (contactName != null && usableName(contactName)) {
            synchronized (nameCache) { nameCache.put(conversationId, contactName); }
        }
        // JSON null 会被 optString 读成字面量 "null"，必须显式排除。
        String text = strOrNull(message, "translation");
        if (text == null || text.isEmpty()) text = strOrNull(message, "text");
        text = text == null ? "" : text.replaceAll("[\\x00-\\x1f]", "").replaceAll("\\s+", " ").trim();
        if (text.isEmpty()) text = "收到新消息";
        if (isGroup) {
            String sender = strOrNull(message, "senderName");
            if (usableName(sender) && !"群成员".equals(sender)) text = sender + "：" + text;
        }
        String title;
        synchronized (nameCache) { title = nameCache.get(conversationId); }
        postNotification(conversationId, usableName(title) ? title : "WA 客服台", text);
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

    /**
     * A name worth showing: not empty, not the literal "null", not "群成员",
     * and not punctuation-only ("。", "...", "~"). Emoji-only names stay.
     */
    private static boolean usableName(String name) {
        if (name == null) return false;
        String value = name.trim();
        if (value.isEmpty() || "null".equalsIgnoreCase(value) || "群成员".equals(value)) return false;
        for (int cp : value.codePoints().toArray()) {
            if (Character.isLetterOrDigit(cp) || cp >= 0x1F000) return true;
        }
        return false;
    }

    /** 拉一次会话列表建立 id→名称缓存；此后收到新会话名字暂时用兜底标题。 */
    private void refreshNames() {
        SharedPreferences prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String base = prefs.getString(KEY_BASE, "");
        String token = prefs.getString(KEY_TOKEN, "");
        OkHttpClient client = pollClient;
        if (base.isEmpty() || token.isEmpty() || client == null) return;
        Request request = new Request.Builder()
            .url(base + "/api/conversations")
            .header("Authorization", "Bearer " + token)
            .build();
        // Asynchronous with short timeouts: a slow direct link must never block
        // the handler thread that reconnects the socket and polls messages.
        client.newCall(request).enqueue(new Callback() {
            @Override
            public void onFailure(Call call, IOException e) {
                /* 名字缓存失败时通知标题退化为「WA 客服台」 */
            }

            @Override
            public void onResponse(Call call, Response response) {
                try {
                    if (!response.isSuccessful() || response.body() == null) return;
                    String body = response.body().string();
                    JSONArray list = new JSONArray(body);
                    Map<String, String> names = new HashMap<>();
                    for (int i = 0; i < list.length(); i++) {
                        JSONObject conv = list.optJSONObject(i);
                        if (conv == null) continue;
                        JSONObject contact = conv.optJSONObject("contact");
                        String name = contact == null ? "" : contact.optString("name", "");
                        if (!usableName(name) && contact != null) {
                            // Placeholder names like "." fall back to the phone number,
                            // matching what the chat list / web notification shows.
                            String digits = contact.optString("waId", "").replaceAll("[^0-9]", "");
                            if (!digits.isEmpty()) name = "+" + digits;
                        }
                        if (usableName(name)) names.put(conv.optString("id", ""), name);
                    }
                    synchronized (nameCache) {
                        nameCache.clear();
                        nameCache.putAll(names);
                    }
                } catch (Exception ignored) {
                    /* 名字缓存失败时通知标题退化为「WA 客服台」 */
                } finally {
                    response.close();
                }
            }
        });
    }

    /**
     * Background incoming-call alert. OpenWA has no answer/join API -- the
     * operator still has to pick the call up on the phone -- but a silent
     * missed call was worse: alert once per callId on the high-importance
     * channel. Only fires while the WebView is gone (webAlive=false);
     * otherwise the page's own notify() handles it.
     */
    private void postCallNotification(String callId, String from, boolean video) {
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm == null || !nm.areNotificationsEnabled()) return;
        if (callId == null) callId = "";
        String seed = "call:" + (callId.isEmpty() ? String.valueOf(System.currentTimeMillis()) : callId);
        synchronized (recentIds) {
            if (recentIds.contains(seed)) return;
            recentIds.addFirst(seed);
            while (recentIds.size() > 128) recentIds.removeLast();
        }
        String caller = from == null ? "" : from.replaceFirst("@(c\\.us|lid|s\\.whatsapp\\.net)$", "");
        if (!usableName(caller)) caller = "未知号码";
        String title = video ? "📞 视频来电" : "📞 语音来电";
        int id = Math.abs(seed.hashCode()) % 1_000_000 + 3_000_000;
        Intent intent = new Intent(this, MainActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pending = PendingIntent.getActivity(
            this, id, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new NotificationCompat.Builder(this, MESSAGE_CHANNEL_ID)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setSmallIcon(R.drawable.ic_stat_wa)
            .setContentTitle(title)
            .setContentText(caller)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(caller + "（客服台不能接听，请在手机上接听）"))
            .setAutoCancel(true)
            .setContentIntent(pending)
            .build();
        nm.notify(id, notification);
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
        running = false;
        instance = null;
        if (handler != null) {
            handler.removeCallbacks(pollTask);
            handler.getLooper().quitSafely();
        }
        handler = null;
        closeCurrent();
        if (httpClient != null) {
            httpClient.dispatcher().executorService().shutdown();
            httpClient.connectionPool().evictAll();
            httpClient = null;
        }
        if (pollClient != null) {
            pollClient.dispatcher().executorService().shutdown();
            pollClient.connectionPool().evictAll();
            pollClient = null;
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
        // Clear persisted credentials too: otherwise BootReceiver restarts the
        // service after a reboot and a logged-out phone keeps polling with the
        // old 30-day token.
        try {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .remove(KEY_TOKEN).remove(KEY_BASE).remove(KEY_MUTED).apply();
        } catch (Exception ignored) { }
        context.stopService(new Intent(context, KeepAliveService.class));
    }
}
