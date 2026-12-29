package com.cloimism.domo.naver;

import static org.junit.Assert.*;
import android.app.Instrumentation;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.filters.SdkSuppress;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.cloimism.domo.MainActivity;
import java.util.ArrayList;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
@SdkSuppress(minSdkVersion = 26)
public class NaverPointsActivityTest {
    private final Instrumentation inst = InstrumentationRegistry.getInstrumentation();
    private static final String MEMBER = "00000000-0000-4000-8000-000000000001";
    private static final String URL = "https://point.pay.naver.com/navermembership/shoppingbenefit/plcc";

    private WebView find(View view) {
        if (view instanceof WebView) return (WebView)view;
        if (view instanceof ViewGroup group) {
            for (int i = 0; i < group.getChildCount(); i++) {
                WebView result = find(group.getChildAt(i));
                if (result != null) return result;
            }
        }
        return null;
    }

    private String eval(WebView web, String js) throws Exception {
        ArrayBlockingQueue<String> queue = new ArrayBlockingQueue<>(1);
        inst.runOnMainSync(() -> web.evaluateJavascript(js, queue::offer));
        return queue.poll(5, TimeUnit.SECONDS);
    }

    private void waitFor(WebView web, String js) throws Exception {
        for (int i = 0; i < 100; i++) {
            if ("true".equals(eval(web, js))) return;
            Thread.sleep(100);
        }
        fail(js);
    }

    /** 테스트 기기의 합성 화면으로 Capacitor 왕복과 프로필 격리를 검증한다. */
    @Test public void returnsOnlyCardRowsToDomo() throws Exception {
        org.junit.Assume.assumeTrue(WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE));
        Instrumentation.ActivityMonitor monitor = inst.addMonitor(NaverPointsActivity.class.getName(), null, false);
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            WebView[] views = new WebView[2];
            scenario.onActivity(activity -> views[0] = activity.getBridge().getWebView());
            waitFor(views[0], "!!window.Capacitor?.Plugins?.NaverPoints?.read");
            eval(views[0], "window.Capacitor.Plugins.NaverPoints.read({member:'" + MEMBER + "'}).then(r=>window.testPoints=r);true");
            NaverPointsActivity activity = (NaverPointsActivity)inst.waitForMonitorWithTimeout(monitor, 10000);
            assertNotNull(activity);
            inst.runOnMainSync(() -> {
                WebView web = views[1] = find(activity.getWindow().getDecorView());
                assertEquals("domo-naver-" + MEMBER, WebViewCompat.getProfile(web).getName());
                web.stopLoading();
                web.getSettings().setBlockNetworkLoads(true);
                web.loadDataWithBaseURL(URL, "<p>2026.12 네이버 현대카드 적립 예정 1,575원 카드적립 예정 내역</p><p>2026.12.22. 네이버파이낸셜주식회사 +1,575원</p>", "text/html", "utf-8", URL);
            });
            waitFor(views[1], "!!document.body?.innerText.includes('1,575원') && !window.Capacitor");
            inst.runOnMainSync(() -> {
                ArrayList<View> buttons = new ArrayList<>();
                activity.getWindow().getDecorView().findViewsWithText(buttons, "지출과 연결", View.FIND_VIEWS_WITH_TEXT);
                assertTrue(buttons.stream().filter(v -> v instanceof android.widget.Button).findFirst().orElseThrow(AssertionError::new).performClick());
            });
            waitFor(views[0], "window.testPoints?.items?.[0]?.points===1575 && window.testPoints.month==='2026-12'");
        } finally {
            inst.removeMonitor(monitor);
        }
    }
}
