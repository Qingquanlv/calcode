package com.calcode.android

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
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
import androidx.core.app.ActivityCompat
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
    private var notificationPermissionCallback: ((Boolean) -> Unit)? = null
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

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        val cb = notificationPermissionCallback
        notificationPermissionCallback = null
        if (granted) {
            TriageMonitorService.syncServiceState(this)
        }
        cb?.invoke(granted)
        emitNotificationSettingsChanged()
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

        DecisionNotificationManager.ensureChannels(this)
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
                val insetController = WindowCompat.getInsetsController(window, webView)
                insetController.isAppearanceLightStatusBars = !dark
                insetController.isAppearanceLightNavigationBars = !dark
            },
            requestAudioPermission = ::ensureRecordAudioPermission,
            requestNotificationPermission = ::ensureNotificationPermission,
            canRequestNotificationPermission = ::canPromptNotificationPermission,
            openNotificationSettings = ::openAppNotificationSettings,
            showSpeechDialog = { speechIntent, callback ->
                speechDialogLauncher.launch(speechIntent)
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
                if ((scheme == "http" || scheme == "ws") && !TrustedHostValidator.isTrustedPrivateHost(request.url.host)) {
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
                emitNotificationSettingsChanged()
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
        TriageMonitorService.syncServiceState(this)
    }

    override fun onResume() {
        super.onResume()
        TriageMonitorService.syncServiceState(this)
        if (pageLoaded) {
            emitNotificationSettingsChanged()
        }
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

    private fun canPromptNotificationPermission(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        if (DecisionNotificationManager.hasNotificationPermission(this)) return true
        val askedBefore = getSharedPreferences("calcode_notification_prefs", MODE_PRIVATE)
            .getBoolean("asked_post_notifications_once", false)
        if (!askedBefore) return true
        return ActivityCompat.shouldShowRequestPermissionRationale(
            this,
            Manifest.permission.POST_NOTIFICATIONS
        )
    }

    private fun ensureNotificationPermission(onResult: (Boolean) -> Unit) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            onResult(DecisionNotificationManager.hasNotificationPermission(this))
            return
        }
        if (DecisionNotificationManager.hasNotificationPermission(this)) {
            onResult(true)
            return
        }
        getSharedPreferences("calcode_notification_prefs", MODE_PRIVATE)
            .edit()
            .putBoolean("asked_post_notifications_once", true)
            .apply()
        notificationPermissionCallback = onResult
        notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    private fun openAppNotificationSettings(): Boolean {
        return try {
            val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            startActivity(intent)
            true
        } catch (_: Throwable) {
            try {
                val fallback = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                    data = Uri.fromParts("package", packageName, null)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                startActivity(fallback)
                true
            } catch (_: Throwable) {
                false
            }
        }
    }

    private fun emitNotificationSettingsChanged() {
        val snapshot = DecisionNotificationManager.getSettingsSnapshot(
            this,
            canRequestPermission = canPromptNotificationPermission()
        )
        bridge.emitEvent("android:notification-settings", JSONArray().put(snapshot))
    }
}
