package com.wacrm.app;

import android.Manifest;
import android.content.ContentValues;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;

@CapacitorPlugin(
    name = "SaveMedia",
    permissions = {
        @Permission(strings = { Manifest.permission.WRITE_EXTERNAL_STORAGE }, alias = "storage")
    }
)
public class SaveMediaPlugin extends Plugin {
    @PluginMethod
    public void save(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q
            && getPermissionState("storage") != PermissionState.GRANTED) {
            requestPermissionForAlias("storage", call, "saveCallback");
            return;
        }
        saveInternal(call);
    }

    @PermissionCallback
    private void saveCallback(PluginCall call) {
        if (getPermissionState("storage") == PermissionState.GRANTED) {
            saveInternal(call);
        } else {
            call.reject("没有存储权限，无法保存文件");
        }
    }

    private void saveInternal(PluginCall call) {
        String rawBase64 = call.getString("base64", "");
        String filename = sanitize(call.getString("filename", "file"));
        String mime = call.getString("mime", "application/octet-stream");
        if (rawBase64 == null || rawBase64.isEmpty()) {
            call.reject("文件内容为空");
            return;
        }
        try {
            byte[] bytes = Base64.decode(rawBase64, Base64.DEFAULT);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.MediaColumns.DISPLAY_NAME, filename);
                values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
                values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                Uri uri = getContext().getContentResolver()
                    .insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri == null) throw new IllegalStateException("无法创建下载文件");
                try (OutputStream out = getContext().getContentResolver().openOutputStream(uri)) {
                    if (out == null) throw new IllegalStateException("无法写入下载文件");
                    out.write(bytes);
                }
                resolve(call, "下载/" + filename, uri.toString());
            } else {
                File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                if (!dir.exists() && !dir.mkdirs()) throw new IllegalStateException("无法创建下载目录");
                File target = new File(dir, filename);
                try (FileOutputStream out = new FileOutputStream(target)) {
                    out.write(bytes);
                }
                resolve(call, target.getAbsolutePath(), Uri.fromFile(target).toString());
            }
        } catch (Exception error) {
            call.reject("保存失败：" + error.getMessage());
        }
    }

    private void resolve(PluginCall call, String path, String uri) {
        JSObject result = new JSObject();
        result.put("path", path);
        result.put("uri", uri);
        call.resolve(result);
    }

    private String sanitize(String value) {
        String name = value == null ? "file" : value.trim();
        if (name.isEmpty()) name = "file";
        name = name.replaceAll("[\\\\/:*?\"<>|]", "_");
        return name.length() > 120 ? name.substring(0, 120) : name;
    }
}
