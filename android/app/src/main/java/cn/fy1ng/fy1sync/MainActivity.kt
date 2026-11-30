package cn.fy1ng.fy1sync

import android.annotation.SuppressLint
import android.app.PictureInPictureParams
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.util.Rational
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var nativeBridgeServer: NativeBridgeServer? = null
    private var nativePort: Int = 0
    private var backendPort: Int = 19480

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        AppCompatDelegate.setDefaultNightMode(AppCompatDelegate.MODE_NIGHT_YES)
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.parseColor("#0d0d0f")
        window.navigationBarColor = Color.parseColor("#0d0d0f")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        val container = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#0d0d0f"))
        }

        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#0d0d0f"))
        }
        container.addView(webView)
        setContentView(container)

        ViewCompat.setOnApplyWindowInsetsListener(container) { _, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars()
                    or WindowInsetsCompat.Type.displayCutout()
                    or WindowInsetsCompat.Type.ime()
            )
            val lp = webView.layoutParams as FrameLayout.LayoutParams
            if (lp.leftMargin != bars.left || lp.topMargin != bars.top || lp.rightMargin != bars.right || lp.bottomMargin != bars.bottom) {
                lp.setMargins(bars.left, bars.top, bars.right, bars.bottom)
                webView.layoutParams = lp
            }
            insets
        }
        ViewCompat.requestApplyInsets(container)

        configureWebView(webView)
        registerBackHandler()
        applySystemBars(false)

        nativePort = startNativeBridge()
        runCatching { startForegroundMediaService() }
        launchBackendAndLoad()
    }

    private fun launchBackendAndLoad() {
        showLoadingPlaceholder()
        scope.launch {
            val result = withContext(Dispatchers.IO) {
                NodeRuntimeBridge.ensureBackendStarted(
                    context = applicationContext,
                    nativeBridgeUrl = "http://127.0.0.1:$nativePort"
                )
            }
            backendPort = result.port
            if (result.ready) {
                webView.loadUrl("http://127.0.0.1:${result.port}/")
            } else {
                showStartupDiagnostics(result.errorSummary ?: "本地服务未能启动", result.logs)
            }
        }
    }

    private fun showLoadingPlaceholder() {
        val html = """
            <!doctype html><html><body style="margin:0;background:#0d0d0f;color:#e6e8ec;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;">
              <div style="text-align:center;padding:24px;">
                <div style="font-size:18px;font-weight:600;margin-bottom:8px;">正在启动 Fy1Sync 本地引擎...</div>
                <div style="font-size:13px;color:#9aa0aa;">首次启动正在初始化解码与弹幕服务</div>
              </div>
            </body></html>
        """.trimIndent()
        webView.loadDataWithBaseURL("http://127.0.0.1/boot", html, "text/html", "utf-8", null)
    }

    private fun escapeHtml(text: String): String = text
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")

    private fun showStartupDiagnostics(summary: String, logs: String) {
        val html = """
            <!doctype html><html><body style="margin:0;background:#0d0d0f;color:#e6e8ec;font-family:sans-serif;padding:28px 20px;box-sizing:border-box;">
              <h2 style="margin:0 0 10px;font-size:18px;color:#ff6b6b;">本地服务启动失败</h2>
              <p style="margin:0 0 14px;font-size:14px;color:#d0d5dd;">${escapeHtml(summary)}</p>
              <button onclick="window.Fy1SyncAndroid && window.Fy1SyncAndroid.retryBackendStart()" style="padding:10px 18px;border:0;border-radius:8px;background:#2f6fed;color:#fff;font-size:14px;margin-bottom:16px;">重新启动服务</button>
              <pre style="white-space:pre-wrap;word-break:break-all;background:#16181d;border:1px solid #2b2f3a;border-radius:8px;padding:12px;font-size:12px;line-height:1.5;color:#cbd5e1;max-height:68vh;overflow:auto;">${escapeHtml(logs)}</pre>
            </body></html>
        """.trimIndent()
        webView.loadDataWithBaseURL("http://127.0.0.1/diagnostics", html, "text/html", "utf-8", null)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView(view: WebView) {
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = true
            allowContentAccess = true
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            useWideViewPort = true
            loadWithOverviewMode = true
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
            WebSettingsCompat.setAlgorithmicDarkeningAllowed(view.settings, false)
        }
        view.webChromeClient = object : WebChromeClient() {
            private val emptyPoster by lazy { Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888) }
            override fun getDefaultVideoPoster(): Bitmap = emptyPoster
        }
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val url = request?.url ?: return false
                if (url.host == "127.0.0.1" || url.host == "localhost") return false
                return true
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true && (request.url.host == "127.0.0.1" || request.url.host == "localhost")) {
                    val code = error?.errorCode ?: -1
                    val desc = error?.description?.toString() ?: "ERR_CONNECTION_REFUSED"
                    showStartupDiagnostics("页面连接本地后端失败 ($desc, code=$code)", NodeRuntimeBridge.recentLogs())
                }
            }
        }
        view.addJavascriptInterface(JsBridge(), "Fy1SyncAndroid")
    }

    private fun registerBackHandler() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript(
                    "(function(){var d=document.querySelector('dialog[open], .intake, .schedule-backdrop'); if(d){window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'})); return true;} return false;})()"
                ) { handled ->
                    if (handled != "true") {
                        if (webView.canGoBack()) webView.goBack()
                        else moveTaskToBack(true)
                    }
                }
            }
        })
    }

    private fun startNativeBridge(): Int {
        val server = NativeBridgeServer(this, backendPortProvider = { backendPort })
        nativeBridgeServer = server
        return server.start()
    }

    private fun startForegroundMediaService() {
        val intent = Intent(this, PlaybackForegroundService::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(intent)
        } else {
            startService(intent)
        }
    }

    override fun onPictureInPictureModeChanged(
        isInPictureInPictureMode: Boolean,
        newConfig: Configuration
    ) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        val flag = if (isInPictureInPictureMode) "true" else "false"
        webView.evaluateJavascript(
            "document.documentElement.dataset.androidPip = '$flag';",
            null
        )
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        // Auto-enter system PiP if supported when leaving the app while watching.
        enterAndroidPip()
    }

    private fun enterAndroidPip(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
        if (!packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) return false
        val params = PictureInPictureParams.Builder()
            .setAspectRatio(Rational(16, 9))
            .build()
        return enterPictureInPictureMode(params)
    }

    private fun applySystemBars(fullscreen: Boolean) {
        val controller = WindowInsetsControllerCompat(window, webView)
        controller.isAppearanceLightStatusBars = false
        controller.isAppearanceLightNavigationBars = false
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        if (fullscreen) {
            controller.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars())
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        nativeBridgeServer?.stop()
        scope.cancel()
        webView.destroy()
    }

    inner class JsBridge {
        @JavascriptInterface
        fun isPipSupported(): Boolean {
            return Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)
        }

        @JavascriptInterface
        fun enterSystemPip(playing: Boolean): Boolean {
            var entered = false
            runOnUiThread {
                entered = enterAndroidPip()
            }
            return entered || isPipSupported()
        }

        @JavascriptInterface
        fun setScreenOrientation(mode: String) {
            runOnUiThread {
                requestedOrientation = when (mode) {
                    "landscape" -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                    "portrait" -> ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
                    else -> ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
                }
                applySystemBars(mode == "landscape")
            }
        }

        @JavascriptInterface
        fun setBrightness(level: Float) {
            runOnUiThread {
                val attrs = window.attributes
                attrs.screenBrightness = level.coerceIn(0.05f, 1.0f)
                window.attributes = attrs
            }
        }

        @JavascriptInterface
        fun getBrightness(): Float {
            return window.attributes.screenBrightness.takeIf { it > 0f } ?: 0.8f
        }

        @JavascriptInterface
        fun showToast(message: String) {
            runOnUiThread {
                Toast.makeText(this@MainActivity, message, Toast.LENGTH_SHORT).show()
            }
        }

        @JavascriptInterface
        fun retryBackendStart() {
            runOnUiThread {
                launchBackendAndLoad()
            }
        }
    }
}
