package com.cloimism.domo.notify;

import android.Manifest;
import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.drawable.Drawable;
import android.os.Build;
import android.provider.Settings;
import android.service.notification.NotificationListenerService;
import android.util.Base64;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.ByteArrayOutputStream;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** 웹 화면과 알림 연동 기능을 잇는 플러그인 */
@CapacitorPlugin(
    name = "DomoNotify",
    permissions = { @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS }) }
)
public class DomoNotifyPlugin extends Plugin {
    private volatile NotifyStore store;
    private volatile Intent pendingIntent;
    private String legacyDeviceId;

    @Override
    public void load() {
        DomoNotificationListener.ensureChannel(getContext());
        legacyDeviceId = NotifyStore.legacyDeviceId(getContext());
        pendingIntent = getActivity().getIntent();
        if (pendingIntent != null) pendingIntent.removeExtra("domo_prefill");
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        if (intent != null && intent.hasExtra(DomoNotificationListener.EXTRA_EVENT_KEY)) pendingIntent = intent;
        emitPrefill(intent);
    }

    private void emitPrefill(Intent intent) {
        NotifyStore active = currentStore();
        if (active == null || intent == null || !intent.hasExtra(DomoNotificationListener.EXTRA_EVENT_KEY)) return;
        String key = intent.getStringExtra(DomoNotificationListener.EXTRA_EVENT_KEY);
        String deviceId = intent.getStringExtra(DomoNotificationListener.EXTRA_DEVICE_ID);
        intent.removeExtra(DomoNotificationListener.EXTRA_EVENT_KEY);
        intent.removeExtra(DomoNotificationListener.EXTRA_DEVICE_ID);
        if (key == null || !active.deviceId().equals(deviceId)) return;
        try {
            JSONObject prefill = active.pendingPrefill(key);
            if (prefill == null) return;
            prefill.put("deviceId", deviceId);
            notifyListeners("prefill", JSObject.fromJSONObject(prefill), true);
        } catch (JSONException ignored) {
            // 읽을 수 없는 등록 대기 건은 입력 화면에 전달하지 않는다.
        }
    }

    private NotifyStore currentStore() {
        NotifyStore active = store;
        return active != null && active.isActive() ? active : null;
    }

    private NotifyStore scopedStore(PluginCall call) {
        NotifyStore active = currentStore();
        return active != null && active.deviceId().equals(call.getString("deviceId")) ? active : null;
    }

    private NotifyStore storeForCall(PluginCall call) {
        NotifyStore active = scopedStore(call);
        if (active == null) {
            call.reject("현재 계정의 알림 연동을 시작해 주세요.");
            return null;
        }
        return active;
    }

    private boolean listenerEnabled() {
        return NotificationManagerCompat.getEnabledListenerPackages(getContext()).contains(getContext().getPackageName());
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        boolean enabled = listenerEnabled();
        if (enabled && !DomoNotificationListener.connected && Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            // 앱 업데이트 뒤 등 연결이 끊긴 경우 다시 붙인다.
            NotificationListenerService.requestRebind(new ComponentName(getContext(), DomoNotificationListener.class));
        }
        JSObject r = new JSObject();
        r.put("listenerEnabled", enabled);
        r.put("connected", DomoNotificationListener.connected);
        r.put("postAllowed", NotificationManagerCompat.from(getContext()).areNotificationsEnabled());
        NotifyStore active = currentStore();
        r.put("targetCount", active == null ? 0 : active.targets().length());
        r.put("templateCount", active == null ? 0 : active.templates().length());
        call.resolve(r);
    }

    @PluginMethod
    public void openListenerSettings(PluginCall call) {
        Intent intent = new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
        call.resolve();
    }

    @PluginMethod
    public void requestPostPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || getPermissionState("notifications") == PermissionState.GRANTED) {
            resolvePost(call);
            return;
        }
        requestPermissionForAlias("notifications", call, "postPermissionResult");
    }

    @PermissionCallback
    private void postPermissionResult(PluginCall call) {
        resolvePost(call);
    }

    private void resolvePost(PluginCall call) {
        JSObject r = new JSObject();
        r.put("postAllowed", NotificationManagerCompat.from(getContext()).areNotificationsEnabled());
        call.resolve(r);
    }

    @PluginMethod
    public void listApps(PluginCall call) {
        PackageManager pm = getContext().getPackageManager();
        List<ApplicationInfo> apps = pm.getInstalledApplications(0);
        JSArray list = new JSArray();
        for (ApplicationInfo info : apps) {
            if (info.packageName.equals(getContext().getPackageName())) continue;
            JSObject o = new JSObject();
            o.put("packageName", info.packageName);
            o.put("label", pm.getApplicationLabel(info).toString());
            o.put("system", (info.flags & ApplicationInfo.FLAG_SYSTEM) != 0 && (info.flags & ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) == 0);
            o.put("launchable", pm.getLaunchIntentForPackage(info.packageName) != null);
            list.put(o);
        }
        JSObject r = new JSObject();
        r.put("apps", list);
        call.resolve(r);
    }

    /** 요청한 앱들의 아이콘을 작은 PNG data URL 로 돌려준다. */
    @PluginMethod
    public void getAppIcons(PluginCall call) {
        JSArray packages = call.getArray("packages", new JSArray());
        PackageManager pm = getContext().getPackageManager();
        JSObject icons = new JSObject();
        int size = 72;
        for (int i = 0; i < packages.length(); i++) {
            String pkg = packages.optString(i);
            try {
                Drawable d = pm.getApplicationIcon(pkg);
                Bitmap bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
                Canvas canvas = new Canvas(bitmap);
                d.setBounds(0, 0, size, size);
                d.draw(canvas);
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                bitmap.compress(Bitmap.CompressFormat.PNG, 100, out);
                icons.put(pkg, "data:image/png;base64," + Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP));
            } catch (PackageManager.NameNotFoundException ignored) {
                // 지워진 앱은 아이콘 없이 둔다.
            }
        }
        JSObject r = new JSObject();
        r.put("icons", icons);
        call.resolve(r);
    }

    @PluginMethod
    public void getTargets(PluginCall call) {
        NotifyStore active = scopedStore(call);
        JSObject r = new JSObject();
        r.put("targets", active == null ? new JSArray() : toJs(active.targets()));
        call.resolve(r);
    }

    @PluginMethod
    public void setTargets(PluginCall call) {
        NotifyStore active = storeForCall(call);
        if (active == null) return;
        active.setTargets(call.getArray("targets", new JSArray()));
        call.resolve();
    }

    @PluginMethod
    public void getTemplates(PluginCall call) {
        NotifyStore active = scopedStore(call);
        JSObject r = new JSObject();
        r.put("templates", active == null ? new JSArray() : toJs(active.templates()));
        call.resolve(r);
    }

    @PluginMethod
    public void setTemplates(PluginCall call) {
        NotifyStore active = storeForCall(call);
        if (active == null) return;
        active.setTemplates(call.getArray("templates", new JSArray()));
        call.resolve();
    }

    @PluginMethod
    public void getNotifications(PluginCall call) {
        NotifyStore active = scopedStore(call);
        JSObject r = new JSObject();
        r.put("notifications", active == null ? new JSArray() : toJs(active.notifications(call.getString("packageName"), call.getInt("limit", 100))));
        call.resolve(r);
    }

    @PluginMethod
    public void clearNotifications(PluginCall call) {
        NotifyStore active = storeForCall(call);
        if (active == null) return;
        active.deleteNotifications(call.getString("packageName", ""));
        call.resolve();
    }

    /** 로그인 세션과 서버 주소를 넘겨 알림 감시 서비스가 앱 화면 없이 업로드하게 한다. */
    @PluginMethod
    public void configureSync(PluginCall call) {
        NotifyStore active = NotifyStore.activate(getContext(), call.getString("accountId", ""), call.getString("apiBase", ""), call.getString("token", ""));
        if (active == null) {
            call.reject("현재 계정의 알림 세션을 확인할 수 없습니다.");
            return;
        }
        store = active;
        JSObject r = new JSObject();
        r.put("deviceId", active.deviceId());
        r.put("deviceName", (Build.MANUFACTURER + " " + Build.MODEL).trim());
        r.put("configVersion", active.configVersion());
        r.put("legacyDeviceId", legacyDeviceId);
        call.resolve(r);
    }

    @PluginMethod
    public void clearSync(PluginCall call) {
        store = null;
        pendingIntent = null;
        NotifyStore.deactivate(getContext());
        call.resolve();
    }

    @PluginMethod
    public void openPendingRegistration(PluginCall call) {
        emitPrefill(pendingIntent);
        call.resolve();
    }

    /** 서버 사본(대상 앱, 템플릿)을 기기에 적용한다. */
    @PluginMethod
    public void applyConfig(PluginCall call) {
        NotifyStore active = storeForCall(call);
        if (active == null) return;
        active.applyConfig(call.getArray("targets", new JSArray()), call.getArray("templates", new JSArray()), call.getInt("version", 0));
        call.resolve();
    }

    @PluginMethod
    public void setConfigVersion(PluginCall call) {
        NotifyStore active = storeForCall(call);
        if (active == null) return;
        active.setConfigVersion(call.getInt("version", 0));
        call.resolve();
    }

    /** 밀린 알림을 지금 올린다. */
    @PluginMethod
    public void syncNow(PluginCall call) {
        NotifyStore active = scopedStore(call);
        if (active == null) call.resolve();
        else NotifySync.kick(active, () -> call.resolve());
    }

    @PluginMethod
    public void getRegistrations(PluginCall call) {
        NotifyStore active = scopedStore(call);
        JSObject result = new JSObject();
        result.put("items", active == null ? new JSArray() : toJs(active.registrations("", Integer.MAX_VALUE)));
        call.resolve(result);
    }

    @PluginMethod
    public void resolveRegistration(PluginCall call) {
        NotifyStore active = storeForCall(call);
        if (active == null) return;
        String key = call.getString("eventKey", "");
        active.resolveRegistration(key, call.getString("status", ""));
        call.resolve();
    }

    private static JSArray toJs(JSONArray array) {
        try {
            return new JSArray(array.toString());
        } catch (JSONException e) {
            return new JSArray();
        }
    }
}
