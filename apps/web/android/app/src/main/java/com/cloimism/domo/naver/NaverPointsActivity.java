package com.cloimism.domo.naver;

import android.content.Intent;
import androidx.annotation.RequiresApi;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import org.json.JSONArray;
import org.json.JSONObject;

import android.app.Activity;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import org.json.JSONTokener;

/** 도모 WebView와 프로필을 분리하고 매입 내역만 Activity 결과로 돌려준다. */
public final class NaverPointsActivity extends Activity {
    private static final String ORIGIN = "https://point.pay.naver.com";
    private static final String PATH = "/navermembership/shoppingbenefit/plcc";
    private static final String URL = ORIGIN + PATH;
    private static final int MUTED = 0xff665f54, PAPER = 0xfffaf7f0, ACCENT = 0xffa93f21;
    private LinearLayout root;
    private WebView web;
    private TextView status;
    private int generation;
    private boolean reading;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE);
        if (android.os.Build.VERSION.SDK_INT < 26) {
            finish();
            return;
        }
        openCard();
    }

    @RequiresApi(26)
    private void openCard() {
        root = column();
        root.setBackgroundColor(PAPER);
        root.setOnApplyWindowInsetsListener((v,i) -> {
            v.setPadding(i.getSystemWindowInsetLeft(), i.getSystemWindowInsetTop(), i.getSystemWindowInsetRight(), i.getSystemWindowInsetBottom());
            return i;
        });
        setContentView(root);

        status = label("네이버 연결 중", 13, MUTED, false);
        status.setPadding(dp(16),dp(10),dp(16),dp(10));
        LinearLayout header = new LinearLayout(this);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.addView(status, new LinearLayout.LayoutParams(0, -2, 1));
        header.addView(button("로그인 지우기", false, v -> clearLogin()));
        root.addView(header);
        web = new WebView(this);
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
            WebViewCompat.setProfile(web, "domo-naver-" + getIntent().getStringExtra("member"));
            WebViewCompat.getProfile(web).getCookieManager().setAcceptThirdPartyCookies(web, false);
        } else {
            finish();
            return;
        }
        WebSettings settings = web.getSettings();
        // 네이버의 동적 화면 렌더링에 필요하다. 자바 브리지를 등록하지 않고 적립 탭에서만 본문을 읽는다.
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (!request.isForMainFrame()) return false;
                Uri u = request.getUrl();
                String host = u.getHost();
                if ("https".equals(u.getScheme()) && u.getUserInfo()==null && u.getPort()==-1
                    && host!=null && (host.equals("naver.com") || host.endsWith(".naver.com"))) return false;
                status.setText("외부 앱 전환은 지원하지 않아요. 네이버 웹 화면을 이용해 주세요.");
                return true;
            }
            @Override public void onPageStarted(WebView v, String url, android.graphics.Bitmap icon) {
                generation++;
                status.setText("네이버 연결 중 (" + Uri.parse(url).getHost() + ")");
            }
            @Override public void onPageFinished(WebView v, String url) {
                if (v != web || v.getVisibility() != View.VISIBLE) return;
                if (!url.equals(v.getUrl())) return;
                status.setText(isCard(url) ? "본인 카드와 매입월을 확인한 뒤 ‘지출과 연결’을 눌러 주세요."
                    : Uri.parse(url).getHost() + "에서 로그인 후 카드 적립 화면으로 돌아와 주세요.");
            }
        });
        root.addView(web, new LinearLayout.LayoutParams(-1,0,1));
        LinearLayout actions = new LinearLayout(this);
        actions.setPadding(dp(8),0,dp(8),dp(8));
        actions.addView(button("닫기", false, v -> finish()), new LinearLayout.LayoutParams(0,dp(52),1));
        actions.addView(button("카드 적립", false, v -> web.loadUrl(URL)), new LinearLayout.LayoutParams(0,dp(52),1.4f));
        actions.addView(button("지출과 연결", true, v -> startRead()), new LinearLayout.LayoutParams(0,dp(52),1.7f));
        root.addView(actions);
        web.loadUrl(URL);
    }

    private void clearLogin() {
        new android.app.AlertDialog.Builder(this)
            .setMessage("이 회원의 도모 앱에 저장된 네이버 로그인 정보를 지울까요?")
            .setNegativeButton("취소", null)
            .setPositiveButton("지우기", (dialog, which) -> {
                if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                    androidx.webkit.Profile profile = WebViewCompat.getProfile(web);
                    destroyWeb();
                    profile.getWebStorage().deleteAllData();
                    profile.getCookieManager().removeAllCookies(done -> {
                        profile.getCookieManager().flush();
                        finish();
                    });
                }
            }).show();
    }

    private static boolean isCard(String url) {
        if (url == null) return false;
        Uri u = Uri.parse(url);
        return "https".equals(u.getScheme()) && "point.pay.naver.com".equals(u.getEncodedAuthority()) && PATH.equals(u.getEncodedPath());
    }

    @RequiresApi(26)
    private void startRead() {
        status.setText("네이버 현대카드 적립 내역을 확인하고 있어요");
        read(++generation, 15);
    }

    @RequiresApi(26)
    private void read(int ticket, int left) {
        if (ticket != generation || web == null || !reading) return;
        if (!isCard(web.getUrl())) {
            status.setText("로그인 후 ‘카드 적립’을 눌러 주세요.");
            return;
        }
        // 탐색 중 화면이 바뀌어도 로그인 페이지나 주문서에서 본문을 읽지 않는다.
        web.evaluateJavascript("location.origin==='" + ORIGIN + "' && location.pathname==='" + PATH
            + "' && document.body ? document.body.innerText.slice(0,150000) : null", result -> {
            if (ticket != generation || web == null || !reading || !isCard(web.getUrl())) return;
            CardPoints data = null;
            try {
                Object value = new JSONTokener(result).nextValue();
                if (value instanceof String) data = CardPoints.parse((String)value);
            } catch (Exception ignored) { /* 원문이나 예외에 담긴 결제 정보는 기록하지 않는다. */ }
            if (data != null && data.complete) returnReport(data);
            else if (left > 0) web.postDelayed(() -> read(ticket, left - 1), 600);
            else status.setText("월 합계를 확인할 수 없어요. 내역 끝까지 내린 후 다시 시도해 주세요.");
        });
    }

    @RequiresApi(26)
    private void returnReport(CardPoints report) {
        generation++;
        try {
            JSONArray rows = new JSONArray();
            for (CardPoints.Item item : report.items) {
                rows.put(new JSONObject().put("date", item.date.toString()).put("store", item.store).put("points", item.points));
            }
            String json = new JSONObject().put("month", report.month.toString()).put("expected", report.expected).put("items", rows).toString();
            if (json.length() > 180000) {
                status.setText("내역이 너무 많아 연결할 수 없어요.");
                return;
            }
            setResult(RESULT_OK, new Intent().putExtra("report", json));
            finish();
        } catch (org.json.JSONException ignored) {
            status.setText("적립 내역을 읽지 못했어요.");
        }
    }

    private LinearLayout column() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        return layout;
    }
    private TextView label(String text, int size, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextColor(color);
        t.setTextSize(size);
        t.setPadding(0,dp(9),0,dp(9));
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        return t;
    }
    private Button button(String text, boolean primary, View.OnClickListener click) {
        Button b = new Button(this);
        b.setText(text);
        b.setTextSize(15);
        b.setTextColor(primary ? 0xffffffff : ACCENT);
        b.setGravity(Gravity.CENTER);
        b.setMinHeight(dp(52));
        b.setPadding(dp(4),dp(4),dp(4),dp(4));
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(primary ? ACCENT : PAPER);
        bg.setCornerRadius(dp(12));
        b.setBackground(bg);
        b.setOnClickListener(click);
        return b;
    }
    private int dp(int n) { return Math.round(n * getResources().getDisplayMetrics().density); }
    private void destroyWeb() {
        generation++;
        if (web != null) {
            root.removeView(web);
            web.destroy();
            web = null;
        }
    }
    @Override protected void onResume() {
        super.onResume();
        reading = true;
    }
    @Override protected void onPause() { generation++; reading = false; super.onPause(); }
    @Override protected void onDestroy() { destroyWeb(); super.onDestroy(); }
}
