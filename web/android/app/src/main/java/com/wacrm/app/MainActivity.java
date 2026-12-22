package com.wacrm.app;

import android.content.Intent;
import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // WebView 接管消息展示与通知；服务此刻让出自己的 WebSocket。
        KeepAliveService.setWebAlive(true);
        registerPlugin(SaveMediaPlugin.class);
        registerPlugin(KeepAlivePlugin.class);
        registerPlugin(AppUpdatePlugin.class);
        super.onCreate(savedInstanceState);
        capture(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        capture(intent);
    }

    @Override
    public void onStart() {
        super.onStart();
        // Foreground: the WebView owns the live socket and the notifications.
        KeepAliveService.setWebAlive(true);
    }

    @Override
    public void onStop() {
        // Backgrounded (not necessarily killed): the WebView's socket may be
        // suspended by the system, so the foreground service takes over. It
        // reconnects its own WebSocket and raises native notifications.
        KeepAliveService.setWebAlive(false);
        super.onStop();
    }

    @Override
    public void onDestroy() {
        // WebView 没了：划掉后台或系统回收活动页，服务接管并重连自己的 WebSocket。
        KeepAliveService.setWebAlive(false);
        super.onDestroy();
    }

    private void capture(Intent intent) {
        if (intent == null) return;
        KeepAlivePlugin.captureOpen(intent.getStringExtra("wa_open_conversation"));
    }
}
