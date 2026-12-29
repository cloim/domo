package com.cloimism.domo.naver;

import com.cloimism.domo.naverpreview.R;

import android.app.Activity;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import org.json.JSONTokener;
import java.util.Locale;

/** 독립 패키지의 읽기 전용 시제품. 도모 계정, 서버, Capacitor 브리지와 연결하지 않는다. */
public final class PreviewActivity extends Activity {
    private static final String ORIGIN = "https://point.pay.naver.com";
    private static final String PATH = "/navermembership/shoppingbenefit/plcc";
    private static final String URL = ORIGIN + PATH;
    private static final int INK = 0xff302b24, MUTED = 0xff665f54, PAPER = 0xfffaf7f0, ACCENT = 0xffa93f21;
    private LinearLayout root;
    private WebView web;
    private TextView status;
    private int generation;
    private boolean reading;
    private boolean sample;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        WebView.setWebContentsDebuggingEnabled(false);
        root = column();
        root.setBackgroundColor(PAPER);
        root.setOnApplyWindowInsetsListener((v,i) -> {
            v.setPadding(i.getSystemWindowInsetLeft(), i.getSystemWindowInsetTop(), i.getSystemWindowInsetRight(), i.getSystemWindowInsetBottom());
            return i;
        });
        setContentView(root);
        home();
    }

    private void home() {
        destroyWeb();
        root.removeAllViews();
        LinearLayout body = content();
        body.addView(label("도모   /   카드 혜택", 14, ACCENT, true));
        body.addView(label("네이버 현대카드\n적립 내역 확인", 28, INK, true));
        body.addView(label("네이버에 직접 로그인하면 선택한 달의 카드 적립 내역을 읽고 합계를 확인해요.", 16, INK, false));
        body.addView(label("적립 내역은 이 기기에서만 보여요. 도모 가계부에는 저장하지 않습니다.", 14, MUTED, false));
        body.addView(button("네이버 적립 내역 열기", true, v -> open(false)));
        body.addView(button("예시로 확인하기", false, v -> open(true)));
        body.addView(label("로그인 상태가 이 앱에 남을 수 있어요. 아래 버튼으로 이 앱의 네이버 로그인 정보를 지울 수 있습니다.", 13, MUTED, false));
        body.addView(button("이 앱의 로그인 정보 지우기", false, v -> {
            new android.app.AlertDialog.Builder(this)
                .setMessage("이 앱의 웹 쿠키와 사이트 저장소를 지울까요?")
                .setNegativeButton("취소", null)
                .setPositiveButton("지우기", (d,which) -> {
                    android.webkit.WebStorage.getInstance().deleteAllData();
                    CookieManager.getInstance().removeAllCookies(done -> {
                        CookieManager.getInstance().flush();
                        android.widget.Toast.makeText(this, "앱의 웹 쿠키와 저장소를 지웠어요", android.widget.Toast.LENGTH_SHORT).show();
                    });
                }).show();
        }));
    }

    private void open(boolean demo) {
        sample = demo;
        root.removeAllViews();
        status = label(demo ? "예시 데이터 확인 중" : "네이버 연결 중", 13, MUTED, false);
        status.setPadding(dp(16),dp(10),dp(16),dp(10));
        root.addView(status);
        web = new WebView(this);
        WebSettings settings = web.getSettings();
        // 네이버의 동적 화면 렌더링에 필요하다. 자바 브리지를 등록하지 않고 적립 탭에서만 본문을 읽는다.
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(!demo);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setBlockNetworkLoads(demo);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (!request.isForMainFrame()) return false;
                Uri u = request.getUrl();
                String host = u.getHost();
                if (!sample && "https".equals(u.getScheme()) && u.getUserInfo()==null && u.getPort()==-1
                    && host!=null && (host.equals("naver.com") || host.endsWith(".naver.com"))) return false;
                status.setText("외부 앱 전환은 지원하지 않아요. 네이버 웹 화면을 이용해 주세요.");
                return true;
            }
            @Override public void onPageStarted(WebView v, String url, android.graphics.Bitmap icon) {
                generation++;
                if (!sample) status.setText(getString(R.string.connecting, Uri.parse(url).getHost()));
            }
            @Override public void onPageFinished(WebView v, String url) {
                if (v != web || v.getVisibility() != View.VISIBLE) return;
                if (sample || isCard(v.getUrl())) startRead();
                else if (url.equals(v.getUrl())) status.setText(getString(R.string.login, Uri.parse(url).getHost()));
            }
        });
        root.addView(web, new LinearLayout.LayoutParams(-1,0,1));
        LinearLayout actions = new LinearLayout(this);
        actions.setPadding(dp(8),0,dp(8),dp(8));
        actions.addView(button("닫기", false, v -> home()), new LinearLayout.LayoutParams(0,dp(52),1));
        if (!sample) {
            actions.addView(button("카드 적립", false, v -> web.loadUrl(URL)), new LinearLayout.LayoutParams(0,dp(52),1.4f));
            actions.addView(button("다시 읽기", true, v -> startRead()), new LinearLayout.LayoutParams(0,dp(52),1.5f));
        }
        root.addView(actions);
        if (sample) {
            web.loadDataWithBaseURL("https://example.invalid/", "<h2>예시</h2>2026.12 네이버 현대카드 적립 예정 1,750원<p>카드적립 예정 내역</p>카드사 매입기준<p>2026.12.21. 네이버파이낸셜주식회사 +1,500원</p><p>2026.12.20. 예시 매장 +250원</p>", "text/html", "utf-8", "https://example.invalid/");
        } else web.loadUrl(URL);
    }

    private static boolean isCard(String url) {
        if (url == null) return false;
        Uri u = Uri.parse(url);
        return "https".equals(u.getScheme()) && "point.pay.naver.com".equals(u.getEncodedAuthority()) && PATH.equals(u.getEncodedPath());
    }

    private void startRead() {
        status.setText(sample ? "예시 확인 중" : "네이버 현대카드 적립 내역을 확인하고 있어요");
        read(++generation, 15);
    }

    private void read(int ticket, int left) {
        if (ticket != generation || web == null || !reading) return;
        if (!sample && !isCard(web.getUrl())) {
            status.setText("로그인 후 ‘카드 적립’을 눌러 주세요.");
            return;
        }
        // 탐색 중 화면이 바뀌어도 로그인 페이지나 주문서에서 본문을 읽지 않는다.
        String origin = sample ? "https://example.invalid" : ORIGIN;
        String path = sample ? "/" : PATH;
        web.evaluateJavascript("location.origin==='" + origin + "' && location.pathname==='" + path
            + "' && document.body ? document.body.innerText.slice(0,150000) : null", result -> {
            if (ticket != generation || web == null || !reading || (!sample && !isCard(web.getUrl()))) return;
            CardPoints data = null;
            try {
                Object value = new JSONTokener(result).nextValue();
                if (value instanceof String) data = CardPoints.parse((String)value);
            } catch (Exception ignored) { /* 원문이나 예외에 담긴 결제 정보는 기록하지 않는다. */ }
            if (data != null && data.complete) showReport(data);
            else if (left > 0) web.postDelayed(() -> read(ticket, left - 1), 600);
            else status.setText(data == null ? "카드 적립 내역을 찾지 못했어요. ‘카드 적립’을 눌러 다시 열어 주세요."
                : data.items.size() + "건 " + won(data.sum) + " / 표시 합계 " + won(data.expected) + "\n내역 끝까지 내린 후 다시 읽어 주세요.");
        });
    }

    private void showReport(CardPoints report) {
        generation++;
        web.setVisibility(View.GONE);
        for (int i=0; i<root.getChildCount(); i++) root.getChildAt(i).setVisibility(View.GONE);
        LinearLayout body = content();
        body.addView(label(sample ? "도모   /   예시 데이터" : "도모   /   네이버 현대카드", 14, ACCENT, true));
        body.addView(label(report.month.getYear() + "년 " + report.month.getMonthValue() + "월 카드 적립", 21, INK, true));
        body.addView(label(won(report.sum), 32, INK, true));
        body.addView(label(report.items.size() + "건의 합계가 화면에 표시된 금액과 일치해요.", 15, 0xff21634f, true));
        body.addView(label("카드사 매입일 기준입니다. 승인일과 다를 수 있고 적립 예정액은 바뀔 수 있어요.", 14, MUTED, false));
        body.addView(button(sample ? "처음으로" : "네이버 화면에서 다른 달 보기", true, v -> {
            if (sample) home();
            else {
                root.removeViewAt(root.getChildCount()-1);
                for (int i=0; i<root.getChildCount(); i++) root.getChildAt(i).setVisibility(View.VISIBLE);
                status.setText("월을 선택한 뒤 ‘다시 읽기’를 눌러 주세요.");
            }
        }));
        if (!sample) body.addView(button("조회 마치기", false, v -> home()));
        for (CardPoints.Item item : report.items) {
            TextView row = label(item.date.getMonthValue() + "월 " + item.date.getDayOfMonth() + "일    " + item.store + "\n" + won(item.points), 15, INK, false);
            row.setPadding(0, dp(14), 0, dp(14));
            body.addView(row);
            View line = new View(this);
            line.setBackgroundColor(0xffded9cf);
            body.addView(line, new LinearLayout.LayoutParams(-1,dp(1)));
        }
    }

    private LinearLayout column() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        return layout;
    }
    private LinearLayout content() {
        ScrollView scroll = new ScrollView(this);
        LinearLayout body = column();
        body.setPadding(dp(24),dp(22),dp(24),dp(32));
        scroll.addView(body);
        root.addView(scroll, new LinearLayout.LayoutParams(-1,-1));
        return body;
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
    private String won(long value) { return String.format(Locale.KOREA, "%,d원", value); }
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
        if (web != null && web.getVisibility() == View.VISIBLE && isCard(web.getUrl())) startRead();
    }
    @Override protected void onPause() { reading = false; super.onPause(); }
    @Override protected void onDestroy() { destroyWeb(); super.onDestroy(); }
}
