package com.cloimism.domo.naver;

import android.app.Activity;
import android.content.Intent;
import android.os.Build;
import androidx.activity.result.ActivityResult;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "NaverPoints")
public final class NaverPointsPlugin extends Plugin {
    @PluginMethod public void read(PluginCall call) {
        String member = call.getString("member", "");
        if (!member.matches("[0-9a-fA-F-]{36}")) {
            call.reject("가계부 계정을 다시 확인해 주세요.");
            return;
        }
        if (Build.VERSION.SDK_INT < 26 || !WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
            call.reject("로그인 분리에 Android 8 이상과 최신 Android System WebView가 필요해요.");
            return;
        }
        Intent intent = new Intent(getContext(), NaverPointsActivity.class).putExtra("member", member);
        startActivityForResult(call, intent, "onRead");
    }

    @ActivityCallback private void onRead(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            call.resolve(new JSObject().put("cancelled", true));
            return;
        }
        try {
            call.resolve(new JSObject(result.getData().getStringExtra("report")));
        } catch (Exception ignored) {
            call.reject("적립 내역을 전달하지 못했어요. 다시 조회해 주세요.");
        }
    }
}
