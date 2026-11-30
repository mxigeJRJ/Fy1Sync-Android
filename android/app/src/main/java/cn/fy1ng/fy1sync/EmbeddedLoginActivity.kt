package cn.fy1ng.fy1sync

import android.annotation.SuppressLint
import android.graphics.Color
import android.os.Bundle
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.view.WindowInsetsControllerCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject

/**
 * Interactive WebView login activity replacing Electron BrowserWindow login.
 * Extracts cookies via Android CookieManager and posts them back to local Node backend.
 */
class EmbeddedLoginActivity : AppCompatActivity() {

    companion object {
        const val EXTRA_ID = "login_id"
        const val EXTRA_PLATFORM = "platform"
        const val EXTRA_BACKEND_PORT = "backend_port"
    }

    private val client = OkHttpClient()
    private var attemptId: String = ""
    private var platform: String = ""
    private var backendPort: Int = 19480
    private var completed = false

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        AppCompatDelegate.setDefaultNightMode(AppCompatDelegate.MODE_NIGHT_YES)
        super.onCreate(savedInstanceState)
        window.statusBarColor = Color.parseColor("#14151a")
        window.navigationBarColor = Color.parseColor("#0d0d0f")
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }
        attemptId = intent.getStringExtra(EXTRA_ID) ?: ""
        platform = intent.getStringExtra(EXTRA_PLATFORM) ?: "douyu"
        backendPort = intent.getIntExtra(EXTRA_BACKEND_PORT, 19480)

        val targetUrl = loginUrlFor(platform)
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#0d0d0f"))
        }
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setBackgroundColor(Color.parseColor("#14151a"))
            setPadding(24, 48, 24, 24)
        }
        val title = TextView(this).apply {
            text = "登录 ${platform.uppercase()}"
            textSize = 16f
            setTextColor(Color.parseColor("#f3f0ea"))
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val doneBtn = Button(this).apply {
            text = "完成导入"
            setOnClickListener { submitCookiesAndFinish(targetUrl) }
        }
        val cancelBtn = Button(this).apply {
            text = "取消"
            setOnClickListener { finishWithFailure("登录已取消") }
        }
        header.addView(title)
        header.addView(doneBtn)
        header.addView(cancelBtn)

        val webView = WebView(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                0,
                1f
            )
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            CookieManager.getInstance().setAcceptCookie(true)
            CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean = false
            }
            loadUrl(targetUrl)
        }

        root.addView(header)
        root.addView(webView)
        setContentView(root)
    }

    private fun loginUrlFor(platform: String): String = when (platform) {
        "douyu" -> "https://www.douyu.com/"
        "bilibili" -> "https://passport.bilibili.com/login"
        "huya" -> "https://www.huya.com/"
        "douyin" -> "https://live.douyin.com/"
        "twitch" -> "https://www.twitch.tv/login"
        "youtube" -> "https://accounts.google.com/ServiceLogin?service=youtube"
        else -> "https://www.douyu.com/"
    }

    private fun submitCookiesAndFinish(url: String) {
        if (completed) return
        completed = true
        val rawCookie = CookieManager.getInstance().getCookie(url) ?: ""
        val domain = ".${android.net.Uri.parse(url).host?.removePrefix("www.")?.removePrefix("passport.") ?: "douyu.com"}"
        val cookieArray = JSONArray()
        for (pair in rawCookie.split(";")) {
            val idx = pair.indexOf('=')
            if (idx <= 0) continue
            val name = pair.substring(0, idx).trim()
            val value = pair.substring(idx + 1).trim()
            cookieArray.put(JSONObject().apply {
                put("name", name)
                put("value", value)
                put("domain", domain)
                put("path", "/")
                put("secure", true)
            })
        }
        val payload = JSONObject().apply {
            put("id", attemptId)
            put("ok", true)
            put("cookies", cookieArray)
        }
        postCallback(payload)
        finish()
    }

    private fun finishWithFailure(error: String) {
        if (completed) return
        completed = true
        postCallback(JSONObject().apply {
            put("id", attemptId)
            put("ok", false)
            put("error", error)
        })
        finish()
    }

    override fun onDestroy() {
        super.onDestroy()
        if (!completed) finishWithFailure("登录窗口已关闭")
    }

    private fun postCallback(payload: JSONObject) {
        CoroutineScope(Dispatchers.IO).launch {
            val req = Request.Builder()
                .url("http://127.0.0.1:$backendPort/api/mobile/native-login-result")
                .post(payload.toString().toRequestBody("application/json".toMediaType()))
                .build()
            runCatching { client.newCall(req).execute().close() }
        }
    }
}
