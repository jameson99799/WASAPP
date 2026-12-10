package com.wacrm.app;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** JS 侧启停保活服务的桥。 */
@CapacitorPlugin(name = "KeepAlive")
public class KeepAlivePlugin extends Plugin {
    @PluginMethod
    public void start(PluginCall call) {
        try {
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
            call.resolve();
        } catch (Exception e) {
            call.reject(e.getMessage() == null ? "停止失败" : e.getMessage());
        }
    }
}
