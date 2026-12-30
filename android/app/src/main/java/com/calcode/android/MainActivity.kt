package com.calcode.android

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.speech.RecognizerIntent
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream

class MainActivity : AppCompatActivity() {
    private lateinit var webView: WebView
    private lateinit var bridge: CalCodeBridge
    private var fileUploadCallback: ValueCallback<Array<Uri>>? = null
    private var audioPermissionCallback: ((Boolean) -> Unit)? = null
    private var speechDialogResult: ((String?) -> Unit)? = null
    private var pageLoaded = false
    private var pendingDeepLink: String? = null

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = fileUploadCallback
        fileUploadCallback = null
        if (callback == null) return@registerForActivityResult
        val uris = WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data)
        callback.onReceiveValue(uris)
    }

    private val recordAudioPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        val cb = audioPermissionCallback
        audioPermissionCallback = null
        cb?.invoke(granted)
    }

    private val speechDialogLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = speechDialogResult
        speechDialogResult = null
        val text = if (result.resultCode == RESULT_OK) {
            result.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)
                ?.firstOrNull { it.isNotBlank() }.orEmpty()
        } else null
        callback?.invoke(text)
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        capturePairingIntent(intent)

        webView = WebView(this)
        // Padding WebView itself leaves Chromium's layout viewport at full height.
        // Resize the child through its parent so the composer sits above the IME.
        val viewport = FrameLayout(this).apply { addView(webView) }
        setContentView(viewport)
        val bars = WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
        val ime = WindowInsetsCompat.Type.ime()
        ViewCompat.setOnApplyWindowInsetsListener(viewport) { view, insets ->
            val sysBars = insets.getInsets(bars)
            val keyboardHeight = insets.getInsets(ime).bottom
            view.setPadding(sysBars.left, 0, sysBars.right, keyboardHeight)
            val density = resources.displayMetrics.density.coerceAtLeast(1f)
            val topDp = sysBars.top / density
            val bottomDp = (sysBars.bottom - keyboardHeight).coerceAtLeast(0) / density
            if (pageLoaded) {
                injectSafeAreaCssVars(topDp, bottomDp)
            }
            // The parent and CSS already handle these insets, including on newer WebViews.
            WindowInsetsCompat.Builder(insets).setInsets(bars or ime, Insets.NONE).build()
        }

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        bridge = CalCodeBridge(
            context = this,
            webView = webView,
            onThemeChanged = { dark ->
                val bars = WindowCompat.getInsetsController(window, webView)
                bars.isAppearanceLightStatusBars = !dark
                bars.isAppearanceLightNavigationBars = !dark
            },
            requestAudioPermission = ::ensureRecordAudioPermission,
            showSpeechDialog = { intent, callback ->
                speechDialogLauncher.launch(intent)
                speechDialogResult = callback
            }
        )

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            // Chromium blocks non-loopback HTTP from https://appassets.androidplatform.net before
            // shouldInterceptRequest runs; allow mixed content here and enforce private-range HTTP
            // allowlisting (loopback / RFC1918 / Tailscale CGNAT) inside shouldInterceptRequest.
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            mediaPlaybackRequiresUserGesture = false
        }

        webView.addJavascriptInterface(bridge, "AndroidCalCodeBridge")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? {
                val scheme = request.url.scheme?.lowercase()
                if ((scheme == "http" || scheme == "ws") && !isTrustedPrivateHost(request.url.host)) {
                    return WebResourceResponse(
                        "text/plain",
                        "utf-8",
                        403,
                        "HTTPS Required",
                        emptyMap(),
                        ByteArrayInputStream("Public endpoints require HTTPS".toByteArray(Charsets.UTF_8))
                    )
                }
                return assetLoader.shouldInterceptRequest(request.url)
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                pageLoaded = true
                ViewCompat.requestApplyInsets(viewport)
                flushPendingDeepLink()
            }

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest
            ): Boolean {
                val url = request.url.toString()
                if (url.startsWith("https://appassets.androidplatform.net/")) {
                    return false
                }
                if (url.startsWith("calcode://")) {
                    pendingDeepLink = url
                    flushPendingDeepLink()
                    return true
                }
                if (url.startsWith("https://") || url.startsWith("http://")) {
                    startActivity(Intent(Intent.ACTION_VIEW, request.url))
                    return true
                }
                return true
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                fileUploadCallback?.onReceiveValue(null)
                fileUploadCallback = filePathCallback
                val intent = fileChooserParams?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "image/*"
                }
                return try {
                    fileChooserLauncher.launch(intent)
                    true
                } catch (_: Throwable) {
                    fileUploadCallback = null
                    false
                }
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript(
                    "(window.__calcodeHandleAndroidBack && window.__calcodeHandleAndroidBack()) === true"
                ) { handled ->
                    if (handled != "true") {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                        isEnabled = true
                    }
                }
            }
        })

        webView.loadUrl("https://appassets.androidplatform.net/assets/www/index.html")
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        capturePairingIntent(intent)
        flushPendingDeepLink()
    }

    override fun onDestroy() {
        bridge.dispose()
        webView.destroy()
        super.onDestroy()
    }

    private fun capturePairingIntent(intent: Intent?) {
        val data = intent?.data ?: return
        if (data.scheme.equals("calcode", ignoreCase = true)) {
            pendingDeepLink = data.toString()
        }
    }

    private fun flushPendingDeepLink() {
        val link = pendingDeepLink ?: return
        if (!pageLoaded) return
        pendingDeepLink = null
        val quotedLink = JSONObject.quote(link)
        val js = "window.__calcodePendingPairingLink = $quotedLink;"
        webView.post {
            webView.evaluateJavascript(js, null)
            bridge.emitEvent("android:deep-link", JSONArray().put(link))
        }
    }

    private fun injectSafeAreaCssVars(topDp: Float, bottomDp: Float) {
        val js = "document.documentElement.style.setProperty('--m-safe-top','${topDp}px');" +
            "document.documentElement.style.setProperty('--m-safe-bottom','${bottomDp}px');"
        webView.post {
            webView.evaluateJavascript(js, null)
        }
    }

    private fun ensureRecordAudioPermission(onResult: (Boolean) -> Unit) {
        val granted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.RECORD_AUDIO
        ) == PackageManager.PERMISSION_GRANTED
        if (granted) {
            onResult(true)
            return
        }
        audioPermissionCallback = onResult
        recordAudioPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
    }

    private fun isTrustedPrivateHost(host: String?): Boolean {
        var normalized = host?.trim()?.lowercase() ?: return false
        if (normalized.isEmpty()) return false
        if (normalized.startsWith("[") && normalized.endsWith("]") && normalized.length >= 2) {
            normalized = normalized.substring(1, normalized.length - 1)
        }
        if (normalized == "localhost" || normalized == "::1") {
            return true
        }
        val parts = normalized.split(".")
        if (parts.size != 4) return false
        val octets = IntArray(4)
        for (i in 0 until 4) {
            val part = parts[i]
            if (!STRICT_OCTET_REGEX.matches(part)) return false
            val value = part.toIntOrNull() ?: return false
            if (value < 0 || value > 255) return false
            octets[i] = value
        }
        val a = octets[0]
        val b = octets[1]
        val c = octets[2]
        val d = octets[3]
        // Loopback (127.0.0.1) & Android emulator host alias (10.0.2.2)
        if (a == 127 && b == 0 && c == 0 && d == 1) return true
        if (a == 10 && b == 0 && c == 2 && d == 2) return true
        // RFC1918 private IPv4: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
        if (a == 10) return true
        if (a == 172 && b in 16..31) return true
        if (a == 192 && b == 168) return true
        // Tailscale CGNAT: 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
        if (a == 100 && b in 64..127) return true
        return false
    }

    companion object {
        private val STRICT_OCTET_REGEX = Regex("^(?:0|[1-9]\\d{0,2})$")
    }
}
