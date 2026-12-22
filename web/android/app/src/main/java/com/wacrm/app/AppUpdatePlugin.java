package com.wacrm.app;

import android.app.DownloadManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.Settings;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;

/**
 * In-app online update: downloads the APK from our own server through Android's
 * DownloadManager (progress/notification/retry handled by the OS) and opens the
 * system installer as soon as the download completes. Signature verification is
 * enforced by Android: only an APK signed with the same key can replace the app.
 */
@CapacitorPlugin(name = "AppUpdate")
public class AppUpdatePlugin extends Plugin {
    private BroadcastReceiver receiver;
    private long pendingId = -1;

    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        String rawUrl = call.getString("url", "");
        if (rawUrl == null || rawUrl.trim().isEmpty()) {
            call.reject("缺少更新地址");
            return;
        }
        final Context context = getContext();
        try {
            Uri uri = Uri.parse(rawUrl.trim());
            if (!"http".equalsIgnoreCase(uri.getScheme()) && !"https".equalsIgnoreCase(uri.getScheme())) {
                call.reject("更新地址必须以 http:// 或 https:// 开头");
                return;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !context.getPackageManager().canRequestPackageInstalls()) {
                try {
                    Intent settings = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + context.getPackageName()));
                    settings.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    context.startActivity(settings);
                } catch (Exception ignored) {
                    /* settings page unavailable: still tell the user */
                }
                call.reject("请先允许本应用「安装未知应用」，返回后再点一次更新", "NEED_INSTALL_PERMISSION");
                return;
            }
            DownloadManager dm = (DownloadManager) context.getSystemService(Context.DOWNLOAD_SERVICE);
            if (dm == null) {
                call.reject("系统下载服务不可用");
                return;
            }
            File dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
            if (dir == null) dir = context.getCacheDir();
            if (dir != null && dir.exists()) {
                File[] old = dir.listFiles();
                if (old != null) {
                    for (File f : old) {
                        if (f.isFile() && f.getName().startsWith("wa-crm-update-") && f.getName().endsWith(".apk")) {
                            //noinspection ResultOfMethodCallIgnored
                            f.delete();
                        }
                    }
                }
            }
            String fileName = "wa-crm-update-" + System.currentTimeMillis() + ".apk";
            DownloadManager.Request request = new DownloadManager.Request(uri);
            request.setTitle("WA 客服台更新");
            request.setDescription("正在从服务器下载新版本…");
            request.setMimeType("application/vnd.android.package-archive");
            request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            request.setAllowedOverMetered(true);
            request.setAllowedOverRoaming(false);
            request.setDestinationInExternalFilesDir(context, Environment.DIRECTORY_DOWNLOADS, fileName);
            pendingId = dm.enqueue(request);
            registerCompletionReceiver(context, dm);
            JSObject result = new JSObject();
            result.put("started", true);
            call.resolve(result);
        } catch (Exception e) {
            call.reject(e.getMessage() == null ? "启动下载失败" : e.getMessage());
        }
    }

    private void unregisterReceiver() {
        if (receiver == null) return;
        try {
            getContext().getApplicationContext().unregisterReceiver(receiver);
        } catch (Exception ignored) {
            /* already unregistered */
        }
        receiver = null;
    }

    private void registerCompletionReceiver(final Context context, final DownloadManager dm) {
        unregisterReceiver();
        receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context ctx, Intent intent) {
                try {
                    long id = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1);
                    if (id != pendingId) return;
                    pendingId = -1;
                    Cursor cursor = dm.query(new DownloadManager.Query().setFilterById(id));
                    try {
                        if (cursor != null && cursor.moveToFirst()) {
                            int status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
                            if (status == DownloadManager.STATUS_SUCCESSFUL) {
                                Uri apk = dm.getUriForDownloadedFile(id);
                                if (apk != null) {
                                    Intent install = new Intent(Intent.ACTION_VIEW);
                                    install.setDataAndType(apk, "application/vnd.android.package-archive");
                                    install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                                    ctx.getApplicationContext().startActivity(install);
                                }
                            }
                        }
                    } finally {
                        if (cursor != null) cursor.close();
                    }
                } catch (Exception ignored) {
                    /* the download notification remains available for manual retry */
                } finally {
                    unregisterReceiver();
                }
            }
        };
        IntentFilter filter = new IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE);
        Context app = context.getApplicationContext();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            app.registerReceiver(receiver, filter, Context.RECEIVER_EXPORTED);
        } else {
            app.registerReceiver(receiver, filter);
        }
    }

    @Override
    protected void handleOnDestroy() {
        unregisterReceiver();
        super.handleOnDestroy();
    }
}
