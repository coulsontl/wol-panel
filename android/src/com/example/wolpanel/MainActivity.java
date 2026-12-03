package com.example.wolpanel;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Insets;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ProgressBar;
import android.widget.Toast;

public class MainActivity extends Activity {
    private static final String PREFS_NAME = "wol_panel";
    private static final String PREF_SERVER_URL = "server_url";
    private static final String SETTINGS_SCHEME = "wolpanel";
    private static final int EDGE_TO_EDGE_MIN_SDK = Build.VERSION_CODES.VANILLA_ICE_CREAM;

    private SharedPreferences preferences;
    private WebView webView;
    private String startUrl;
    private String allowedScheme;
    private String allowedHost;
    private int allowedPort;
    private long lastBackPress = 0;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        preferences = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);

        // 系统栏区域用页面底色填底；Android 15 强制 edge-to-edge 时，
        // 状态栏和导航栏区域就会和页面背景连成一片。
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(getColor(R.color.brand_bg));

        FrameLayout content = new FrameLayout(this);
        content.setBackgroundColor(getColor(R.color.brand_bg));
        content.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));
        root.addView(content);

        webView = new WebView(this);
        webView.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));
        content.addView(webView);

        ProgressBar progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        progress.setVisibility(View.GONE);
        FrameLayout.LayoutParams progressParams = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(3));
        content.addView(progress, progressParams);

        root.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT < EDGE_TO_EDGE_MIN_SDK) {
                return insets;
            }
            Insets systemBarsAndCutout = insets.getInsets(
                    WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
            Insets ime = insets.getInsets(WindowInsets.Type.ime());
            view.setPadding(
                    systemBarsAndCutout.left,
                    systemBarsAndCutout.top,
                    systemBarsAndCutout.right,
                    Math.max(systemBarsAndCutout.bottom, ime.bottom));
            // 这些边衬已经由原生布局消化，传 0 给 WebView，避免网页里的
            // env(safe-area-inset-*) 再补一次（Android WebView M144+ 会转发这些值）。
            return new WindowInsets.Builder(insets)
                    .setInsets(WindowInsets.Type.systemBars(), Insets.NONE)
                    .setInsets(WindowInsets.Type.displayCutout(), Insets.NONE)
                    .setInsets(WindowInsets.Type.ime(), Insets.NONE)
                    .build();
        });

        setContentView(root);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            getWindow().setStatusBarContrastEnforced(false);
            getWindow().setNavigationBarContrastEnforced(false);
        }
        applySystemBarAppearance();

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        settings.setMediaPlaybackRequiresUserGesture(true);

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        cookieManager.setAcceptThirdPartyCookies(webView, false);

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                progress.setProgress(newProgress);
                progress.setVisibility(newProgress >= 100 ? View.GONE : View.VISIBLE);
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (SETTINGS_SCHEME.equals(uri.getScheme()) && "settings".equals(uri.getHost())) {
                    showServerDialog(false);
                    return true;
                }
                if (isAllowed(uri)) {
                    return false;
                }
                openExternally(uri);
                return true;
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                handler.cancel();
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    showOfflinePage();
                }
            }
        });

        String savedUrl = preferences.getString(PREF_SERVER_URL, "");
        if (normalizeServerUrl(savedUrl) == null) {
            showServerDialog(true);
        } else {
            applyServerUrl(savedUrl);
            webView.loadUrl(startUrl);
        }
    }

    private void showServerDialog(boolean firstRun) {
        EditText input = new EditText(this);
        input.setSingleLine(true);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setHint("例如：https://你的服务器地址/");
        String current = preferences.getString(PREF_SERVER_URL, "");
        input.setText(current);
        input.setSelection(input.getText().length());

        FrameLayout container = new FrameLayout(this);
        container.setPadding(dp(24), dp(8), dp(24), 0);
        container.addView(input, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        AlertDialog dialog = new AlertDialog.Builder(this)
                .setTitle(firstRun ? "设置服务器地址" : "更改服务器地址")
                .setMessage("填写你部署的 WOL Panel 地址；内网 HTTP 地址也可以。")
                .setView(container)
                .setPositiveButton("连接", null)
                .setNegativeButton(firstRun ? "退出" : "取消", (d, which) -> {
                    if (firstRun) finish();
                })
                .create();
        dialog.setCancelable(true);
        dialog.setOnCancelListener(d -> {
            if (firstRun) finish();
        });
        dialog.setOnShowListener(d -> {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
                String url = normalizeServerUrl(input.getText().toString());
                if (url == null) {
                    input.setError("请输入 http:// 或 https:// 开头的完整地址");
                    return;
                }
                preferences.edit().putString(PREF_SERVER_URL, url).apply();
                applyServerUrl(url);
                dialog.dismiss();
                webView.loadUrl(url);
            });
            input.requestFocus();
            dialog.getWindow().setSoftInputMode(
                    WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE
                            | WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        });
        dialog.show();
    }

    private String normalizeServerUrl(String input) {
        String value = input.trim();
        if (value.isEmpty()) {
            return null;
        }
        Uri uri = Uri.parse(value);
        String scheme = uri.getScheme();
        if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
            return null;
        }
        if (uri.getHost() == null || uri.getHost().isEmpty() || uri.getUserInfo() != null) {
            return null;
        }
        return value;
    }

    private void applyServerUrl(String url) {
        Uri uri = Uri.parse(url);
        startUrl = url;
        allowedScheme = uri.getScheme();
        allowedHost = uri.getHost();
        allowedPort = uri.getPort();
    }

    private boolean isAllowed(Uri uri) {
        if (allowedHost == null || allowedScheme == null) {
            return false;
        }
        String scheme = uri.getScheme();
        if (!allowedScheme.equalsIgnoreCase(scheme)) {
            return false;
        }
        if (!allowedHost.equalsIgnoreCase(uri.getHost())) {
            return false;
        }
        int expectedPort = allowedPort != -1
                ? allowedPort
                : ("https".equalsIgnoreCase(allowedScheme) ? 443 : 80);
        int actualPort = uri.getPort() != -1
                ? uri.getPort()
                : ("https".equalsIgnoreCase(scheme) ? 443 : 80);
        return actualPort == expectedPort;
    }

    private void openExternally(Uri uri) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (Exception ignored) {
            Toast.makeText(this, "无法打开外部链接", Toast.LENGTH_SHORT).show();
        }
    }

    private void showOfflinePage() {
        if (startUrl == null) {
            return;
        }
        String html = "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">"
                + "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
                + "<style>body{font-family:sans-serif;text-align:center;padding:64px 24px;color:#333;background:#F6F4F9}"
                + "h2{font-size:20px;margin-bottom:8px}p{color:#777;font-size:14px}"
                + "a{display:inline-block;margin-top:24px;padding:12px 28px;border-radius:999px;"
                + "background:#E8732B;color:#fff;text-decoration:none;font-size:16px}"
                + "a.secondary{background:transparent;color:#666;border:1px solid #ddd}"
                + "</style></head><body><h2>暂时无法连接</h2><p>请检查网络后重试</p>"
                + "<a href=\"" + startUrl + "\">重新加载</a>"
                + "<a class=\"secondary\" href=\"wolpanel://settings\">更改服务器地址</a></body></html>";
        webView.loadDataWithBaseURL(startUrl, html, "text/html", "utf-8", null);
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    /**
     * 系统栏用页面底色，图标需要深色（APPEARANCE_LIGHT_*）。同时保留旧版
     * SYSTEM_UI_FLAG_LIGHT_* 作为兜底：部分 MIUI/HyperOS 版本对其中一种路径不生效。
     */
    private void applySystemBarAppearance() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                int lightBars = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                controller.setSystemBarsAppearance(lightBars, lightBars);
            }
        }
        int flags = getWindow().getDecorView().getSystemUiVisibility();
        flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        }
        getWindow().getDecorView().setSystemUiVisibility(flags);
    }

    @Override
    protected void onResume() {
        super.onResume();
        applySystemBarAppearance();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            applySystemBarAppearance();
        }
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        long now = System.currentTimeMillis();
        if (now - lastBackPress < 2000) {
            finish();
        } else {
            lastBackPress = now;
            Toast.makeText(this, "再按一次退出", Toast.LENGTH_SHORT).show();
        }
    }

    @Override
    protected void onPause() {
        CookieManager.getInstance().flush();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.stopLoading();
            webView.loadUrl("about:blank");
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
