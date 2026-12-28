# Keep WebView JavaScript bridge methods exposed via @JavascriptInterface
-keepclassmembers class com.calcode.android.CalCodeBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes *Annotation*
