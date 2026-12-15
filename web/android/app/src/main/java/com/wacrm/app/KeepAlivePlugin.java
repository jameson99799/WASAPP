package com.wacrm.app;

import android.Manifest;
import android.content.Context;
import android.content.SharedPreferences;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.PermissionState;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * JS 侧与保活服务之间的桥：
 *  - start({ serverUrl, token })：登录后由 App 调用，把服务器地址和令牌写进
 *    SharedPreferences（进程被杀、服务被系统重建、手机重启时都要用它重连），
 *    然后启动/刷新前台服务。
 *  - stop()：退出登录时停止服务。
 *  - takePendingOpen()：原生通知的点击直达。MainActivity 收到启动 Intent 后把
 *    conversationId 存在这里，WebView 启动或回到前台时取走并打开对应会话。
 */
@CapacitorPlugin(
    name = "KeepAlive",
    permissions = {
        @Permission(strings = { Manifest.permission.RECORD_AUDIO }, alias = "microphone")
    }
)
public class KeepAlivePlugin extends Plugin {
    private static volatile String pendingOpen = "";

    @PluginMethod
    public void start(PluginCall call) {
        try {
            String serverUrl = call.getString("serverUrl", "");
            String token = call.getString("token", "");
            SharedPreferences.Editor edit = getContext()
                .getSharedPreferences(KeepAliveService.PREFS, Context.MODE_PRIVATE).edit();
            edit.putString(KeepAliveService.KEY_BASE, serverUrl == null ? "" : serverUrl.trim());
            edit.putString(KeepAliveService.KEY_TOKEN, token == null ? "" : token);
            edit.apply();
            KeepAliveService.start(getContext());
            call.resolve();
        } catch (Exception e) {
            call.reject(e.getMessage() == null ? "启动失败" : e.getMessage());
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        try {
            KeepAliveService.stop(getContext());
            pendingOpen = "";
            call.resolve();
        } catch (Exception e) {
            call.reject(e.getMessage() == null ? "停止失败" : e.getMessage());
        }
    }

    /** WebView 把静音会话的 id 列表同步进来；服务用它过滤原生通知。 */
    @PluginMethod
    public void setMutedConversations(PluginCall call) {
        try {
            String ids = call.getString("ids", "");
            getContext()
                .getSharedPreferences(KeepAliveService.PREFS, Context.MODE_PRIVATE).edit()
                .putString(KeepAliveService.KEY_MUTED, ids == null ? "" : ids)
                .apply();
            call.resolve();
        } catch (Exception e) {
            call.reject(e.getMessage() == null ? "同步失败" : e.getMessage());
        }
    }

    @PluginMethod
    public void takePendingOpen(PluginCall call) {
        String value = pendingOpen;
        pendingOpen = "";
        JSObject result = new JSObject();
        result.put("conversationId", value);
        call.resolve(result);
    }

    /** Whether the foreground service is alive; the WebView defers background
     *  notifications to it (avoiding duplicates). */
    @PluginMethod
    public void isRunning(PluginCall call) {
        JSObject result = new JSObject();
        result.put("running", KeepAliveService.running);
        call.resolve(result);
    }

    /** MainActivity 把通知点击携带的会话 id 交给 WebView 取用。 */
    public static void captureOpen(String conversationId) {
        if (conversationId != null && !conversationId.isEmpty()) pendingOpen = conversationId;
    }

    /** Ask for the microphone at runtime before getUserMedia (voice messages). */
    @PluginMethod
    public void requestMicrophone(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            JSObject result = new JSObject();
            result.put("granted", true);
            call.resolve(result);
            return;
        }
        requestPermissionForAlias("microphone", call, "microphoneCallback");
    }

    @PermissionCallback
    private void microphoneCallback(PluginCall call) {
        JSObject result = new JSObject();
        result.put("granted", getPermissionState("microphone") == PermissionState.GRANTED);
        call.resolve(result);
    }
}
