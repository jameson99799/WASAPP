package com.wacrm.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

/** 手机重启后若有登录态，自动拉起保活服务，像微信一样开机即可收通知。 */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) return;
        SharedPreferences prefs = context.getSharedPreferences(KeepAliveService.PREFS, Context.MODE_PRIVATE);
        if (prefs.getString(KeepAliveService.KEY_TOKEN, "").isEmpty()
            || prefs.getString(KeepAliveService.KEY_BASE, "").isEmpty()) return;
        KeepAliveService.start(context);
    }
}
