# Keep JSBridge methods & Kotlin classes intact if minification is enabled later.
-keepclassmembers class cn.fy1ng.fy1sync.MainActivity$JsBridge {
    @android.webkit.JavascriptInterface <methods>;
}
