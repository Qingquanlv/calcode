package com.calcode.android

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

/**
 * Android WebView JavaScript bridge (`window.AndroidCalCodeBridge`) providing:
 * - Android Keystore / EncryptedSharedPreferences secure storage for device bearer tokens
 * - Native Android SpeechRecognizer voice input (single-shot and continuous dictation modes)
 * - NotificationChannel setup, POST_NOTIFICATIONS runtime permission, background service sync,
 *   and pending-decision deduplication
 * - Device model name and external URL Intent handling
 *
 * CalCode Android is strictly a remote client: no local CLI, Git, or business database runs here.
 */
class CalCodeBridge(
    private val context: Context,
    private val webView: WebView,
    private val onThemeChanged: (Boolean) -> Unit,
    private val requestAudioPermission: ((Boolean) -> Unit) -> Unit,
    private val requestNotificationPermission: ((Boolean) -> Unit) -> Unit,
    private val canRequestNotificationPermission: () -> Boolean,
    private val openNotificationSettings: () -> Boolean,
    private val showSpeechDialog: (Intent, (String?) -> Unit) -> Unit
) {
    private val secureStore = SecureRemoteStore(context)

    private var speechRecognizer: SpeechRecognizer? = null
    private var speechRequest = 0
    private var retryWithSystemSpeech = false
    private var continuousVoiceMode = false
    private var userStoppingVoice = false
    private var activeVoiceLocale: String? = null
    private var consecutiveNoMatchCount = 0
    private var busyRetryCount = 0
    private var pendingRestartRunnable: Runnable? = null
    private var pendingStopTimeoutRunnable: Runnable? = null

    @JavascriptInterface
    fun setDarkTheme(dark: Boolean) {
        webView.post { onThemeChanged(dark) }
    }

    @JavascriptInterface
    fun isSecureStorageEncrypted(): Boolean {
        return secureStore.probeEncryption()
    }

    @JavascriptInterface
    fun getSecureItem(key: String): String? {
        return secureStore.getString(key)
    }

    @JavascriptInterface
    fun setSecureItem(key: String, value: String): Boolean {
        secureStore.putString(key, value)
        return true
    }

    @JavascriptInterface
    fun removeSecureItem(key: String): Boolean {
        secureStore.remove(key)
        return true
    }

    @JavascriptInterface
    fun getDeviceName(): String {
        val brand = Build.MANUFACTURER?.trim().orEmpty()
        val model = Build.MODEL?.trim().orEmpty()
        return listOf(brand, model).filter { it.isNotBlank() }.distinct().joinToString(" ").ifBlank {
            "Android Phone"
        }
    }

    @JavascriptInterface
    fun openExternalUrl(url: String): Boolean {
        val clean = url.trim()
        if (!clean.startsWith("https://") && !clean.startsWith("http://")) return false
        return try {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(clean)).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
            true
        } catch (_: Throwable) {
            false
        }
    }

    @JavascriptInterface
    fun getNotificationSettings(): String {
        return DecisionNotificationManager.getSettingsSnapshot(
            context,
            canRequestPermission = canRequestNotificationPermission()
        ).toString()
    }

    @JavascriptInterface
    fun setNotificationEnabled(enabled: Boolean): String {
        DecisionNotificationManager.ensureChannels(context)
        if (!enabled) {
            DecisionNotificationManager.setNotificationsEnabled(context, false)
            TriageMonitorService.syncServiceState(context)
            val snap = DecisionNotificationManager.getSettingsSnapshot(
                context,
                canRequestPermission = canRequestNotificationPermission()
            )
            emitEvent("android:notification-settings", JSONArray().put(snap))
            return snap.toString()
        }

        if (DecisionNotificationManager.hasNotificationPermission(context)) {
            DecisionNotificationManager.setNotificationsEnabled(context, true)
            TriageMonitorService.syncServiceState(context)
            val snap = DecisionNotificationManager.getSettingsSnapshot(
                context,
                canRequestPermission = canRequestNotificationPermission()
            )
            emitEvent("android:notification-settings", JSONArray().put(snap))
            return snap.toString()
        }

        webView.post {
            requestNotificationPermission { granted ->
                DecisionNotificationManager.setNotificationsEnabled(context, granted)
                TriageMonitorService.syncServiceState(context)
                val snap = DecisionNotificationManager.getSettingsSnapshot(
                    context,
                    canRequestPermission = canRequestNotificationPermission()
                )
                emitEvent("android:notification-settings", JSONArray().put(snap))
            }
        }
        return DecisionNotificationManager.getSettingsSnapshot(
            context,
            canRequestPermission = canRequestNotificationPermission()
        ).toString()
    }

    @JavascriptInterface
    fun setBackgroundMonitorEnabled(enabled: Boolean): String {
        DecisionNotificationManager.setBackgroundMonitorEnabled(context, enabled)
        TriageMonitorService.syncServiceState(context)
        val snap = DecisionNotificationManager.getSettingsSnapshot(
            context,
            canRequestPermission = canRequestNotificationPermission()
        )
        emitEvent("android:notification-settings", JSONArray().put(snap))
        return snap.toString()
    }

    @JavascriptInterface
    fun requestNotificationPermissionFromJs(): Boolean {
        webView.post {
            requestNotificationPermission { granted ->
                if (granted && !DecisionNotificationManager.isNotificationsEnabled(context)) {
                    DecisionNotificationManager.setNotificationsEnabled(context, true)
                }
                TriageMonitorService.syncServiceState(context)
                val snap = DecisionNotificationManager.getSettingsSnapshot(
                    context,
                    canRequestPermission = canRequestNotificationPermission()
                )
                emitEvent("android:notification-settings", JSONArray().put(snap))
            }
        }
        return true
    }

    @JavascriptInterface
    fun openAppNotificationSettings(): Boolean {
        return openNotificationSettings()
    }

    @JavascriptInterface
    fun syncMonitorHostConfig(hostJson: String?): Boolean {
        val raw = hostJson?.trim().orEmpty()
        if (raw.isEmpty() || raw == "null") {
            secureStore.saveActiveMonitorHost(null)
            TriageMonitorService.syncServiceState(context)
            return true
        }
        return try {
            val obj = JSONObject(raw)
            val id = obj.optString("id", "").trim()
            val label = obj.optString("label", "").trim()
            val baseUrl = obj.optString("baseUrl", "").trim().trimEnd('/')
            val token = obj.optString("token", "").trim()
            if (id.isEmpty() || baseUrl.isEmpty() || token.isEmpty() || !TrustedHostValidator.isAllowedRemoteUrl(baseUrl)) {
                secureStore.saveActiveMonitorHost(null)
            } else {
                secureStore.saveActiveMonitorHost(
                    ActiveRemoteHostConfig(
                        id = id,
                        label = label.ifEmpty { baseUrl },
                        baseUrl = baseUrl,
                        token = token
                    )
                )
            }
            TriageMonitorService.syncServiceState(context)
            true
        } catch (_: Throwable) {
            false
        }
    }

    @JavascriptInterface
    fun clearMonitorHostHistory(hostId: String): Boolean {
        val clean = hostId.trim()
        if (clean.isEmpty()) return false
        DecisionNotificationManager.clearHostState(context, clean)
        return true
    }

    @JavascriptInterface
    fun reportTriageSnapshot(hostId: String, hostLabel: String?, itemsJson: String): Int {
        return try {
            val items = if (itemsJson.isBlank()) JSONArray() else JSONArray(itemsJson)
            DecisionNotificationManager.processTriageSnapshot(context, hostId, hostLabel, items)
        } catch (_: Throwable) {
            0
        }
    }

    @JavascriptInterface
    fun invoke(channel: String, argsJson: String): String {
        return try {
            val args = if (argsJson.isBlank()) JSONArray() else JSONArray(argsJson)
            val result: Any? = when (channel) {
                "voice:start" -> {
                    val locale = if (args.isNull(0)) Locale.getDefault().toLanguageTag() else args.optString(0, "").ifBlank {
                        Locale.getDefault().toLanguageTag()
                    }
                    val opts = args.optJSONObject(1)
                    val continuous = opts?.optBoolean("continuous", false) ?: false
                    startSpeech(locale, continuous)
                }
                "voice:stop" -> {
                    stopSpeech()
                }
                else -> return JSONObject()
                    .put("ok", false)
                    .put("error", "Channel $channel must be sent over remote HTTPS JSON-RPC.")
                    .toString()
            }
            JSONObject().put("ok", true).put("result", result).toString()
        } catch (err: Throwable) {
            JSONObject()
                .put("ok", false)
                .put("error", err.message ?: "Android bridge call failed")
                .toString()
        }
    }

    private fun voiceEvent(
        type: String,
        text: String? = null,
        error: String? = null,
        level: Float? = null
    ) {
        val event = JSONObject().put("type", type).put("text", text).put("error", error)
        if (level != null) event.put("level", level.toDouble())
        emitEvent("voice:event", JSONArray().put(event))
    }

    private fun speechIntent() = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
    }

    private fun clearVoiceTimers() {
        pendingRestartRunnable?.let { webView.removeCallbacks(it) }
        pendingRestartRunnable = null
        pendingStopTimeoutRunnable?.let { webView.removeCallbacks(it) }
        pendingStopTimeoutRunnable = null
    }

    private fun scheduleContinuousRestart(request: Int, delayMs: Long) {
        pendingRestartRunnable?.let { webView.removeCallbacks(it) }
        val runnable = Runnable {
            pendingRestartRunnable = null
            if (request != speechRequest || !continuousVoiceMode || userStoppingVoice) return@Runnable
            try {
                launchSpeechRecognizer(request, activeVoiceLocale)
            } catch (_: RuntimeException) {
                continuousVoiceMode = false
                speechRecognizer?.destroy()
                speechRecognizer = null
                voiceEvent("error", error = "unavailable")
            }
        }
        pendingRestartRunnable = runnable
        webView.postDelayed(runnable, delayMs)
    }

    private fun startSpeech(locale: String, continuous: Boolean): JSONObject {
        webView.post {
            clearVoiceTimers()
            val request = ++speechRequest
            speechRecognizer?.destroy()
            speechRecognizer = null
            continuousVoiceMode = continuous
            userStoppingVoice = false
            consecutiveNoMatchCount = 0
            busyRetryCount = 0
            val retry = retryWithSystemSpeech
            retryWithSystemSpeech = false
            activeVoiceLocale = if (retry) null else locale

            // Only start another capture on an explicit tap. Some Android builds expose
            // a speech activity without an inline service, or only support the system locale.
            val inline = SpeechRecognizer.isRecognitionAvailable(context)
            if (retry || !inline) {
                val intent = speechIntent()
                if (intent.resolveActivity(context.packageManager) != null) {
                    try {
                        continuousVoiceMode = false
                        showSpeechDialog(intent) { text ->
                            if (request != speechRequest) return@showSpeechDialog
                            when {
                                text == null -> voiceEvent("stopped")
                                text.isBlank() -> voiceEvent("error", error = "no-match")
                                else -> voiceEvent("final", text)
                            }
                        }
                        return@post
                    } catch (_: RuntimeException) {
                        // The selected voice activity can be disabled after resolution.
                    }
                }
                if (!inline) {
                    continuousVoiceMode = false
                    voiceEvent("error", error = "unavailable")
                    return@post
                }
            }
            requestAudioPermission { granted ->
                if (request != speechRequest) return@requestAudioPermission
                if (!granted) {
                    continuousVoiceMode = false
                    voiceEvent("error", error = "permission")
                    return@requestAudioPermission
                }
                try {
                    launchSpeechRecognizer(request, activeVoiceLocale)
                } catch (_: RuntimeException) {
                    continuousVoiceMode = false
                    speechRecognizer?.destroy()
                    speechRecognizer = null
                    voiceEvent("error", error = "unavailable")
                }
            }
        }
        return JSONObject().put("ok", true)
    }

    private fun launchSpeechRecognizer(request: Int, locale: String?) {
        val recognizer = SpeechRecognizer.createSpeechRecognizer(context)
        speechRecognizer = recognizer
        val listener = object : RecognitionListener {
            private var lastPartial = ""
            private var lastRmsSentAt = 0L
            private val timeout = Runnable { onError(SpeechRecognizer.ERROR_SPEECH_TIMEOUT) }

            // Some providers never acknowledge startup or never deliver a terminal callback.
            // Only time out those waits, not an ongoing utterance.
            fun waitForProvider() {
                webView.removeCallbacks(timeout)
                webView.postDelayed(timeout, 10_000L)
            }

            private fun transcript(results: Bundle?) =
                results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                    ?.firstOrNull { it.isNotBlank() }.orEmpty()

            private fun finish(): Boolean {
                webView.removeCallbacks(timeout)
                pendingStopTimeoutRunnable?.let { webView.removeCallbacks(it) }
                pendingStopTimeoutRunnable = null
                if (speechRecognizer !== recognizer) return false
                speechRecognizer = null
                recognizer.destroy()
                return true
            }

            override fun onReadyForSpeech(params: Bundle?) {
                if (speechRecognizer !== recognizer) return
                webView.removeCallbacks(timeout)
                busyRetryCount = 0
                voiceEvent("ready")
            }
            override fun onBeginningOfSpeech() {
                webView.removeCallbacks(timeout)
            }
            override fun onRmsChanged(rmsdB: Float) {
                if (speechRecognizer !== recognizer || userStoppingVoice) return
                val now = android.os.SystemClock.elapsedRealtime()
                if (now - lastRmsSentAt < 90L) return
                lastRmsSentAt = now
                val normalized = ((rmsdB + 2f) / 12f).coerceIn(0f, 1f)
                voiceEvent("rms", level = normalized)
            }
            override fun onBufferReceived(buffer: ByteArray?) {}
            // The microphone has stopped, but the transcript is still pending. Sending
            // "stopped" here would release the composer's draft before onResults arrives.
            override fun onEndOfSpeech() {
                if (speechRecognizer === recognizer) waitForProvider()
            }
            override fun onError(error: Int) {
                if (!finish()) return
                if (userStoppingVoice && request == speechRequest) {
                    if (lastPartial.isNotBlank()) {
                        voiceEvent("final", lastPartial)
                    } else {
                        voiceEvent("stopped")
                    }
                    return
                }
                if (continuousVoiceMode && request == speechRequest) {
                    when (error) {
                        SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> {
                            if (lastPartial.isNotBlank()) {
                                consecutiveNoMatchCount = 0
                                voiceEvent("commit", lastPartial)
                                scheduleContinuousRestart(request, 120L)
                                return
                            }
                            consecutiveNoMatchCount++
                            if (consecutiveNoMatchCount < MAX_CONTINUOUS_SILENCE_RETRIES) {
                                scheduleContinuousRestart(request, 180L)
                                return
                            }
                            continuousVoiceMode = false
                            voiceEvent("stopped")
                            return
                        }
                        SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> {
                            if (busyRetryCount++ < 3) {
                                scheduleContinuousRestart(request, 300L)
                                return
                            }
                        }
                    }
                }
                continuousVoiceMode = false
                val reason = when (error) {
                    SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> {
                        if (lastPartial.isNotBlank()) {
                            voiceEvent("final", lastPartial)
                            return
                        }
                        retryWithSystemSpeech = locale != null && error == SpeechRecognizer.ERROR_NO_MATCH
                        if (retryWithSystemSpeech) "retry-system" else "no-match"
                    }
                    SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "permission"
                    SpeechRecognizer.ERROR_AUDIO -> "audio"
                    SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "busy"
                    else -> "unavailable"
                }
                voiceEvent("error", error = reason)
            }
            override fun onResults(results: Bundle?) {
                val text = transcript(results)
                if (text.isBlank()) {
                    onError(SpeechRecognizer.ERROR_NO_MATCH)
                    return
                }
                if (!finish()) return
                consecutiveNoMatchCount = 0
                if (continuousVoiceMode && !userStoppingVoice && request == speechRequest) {
                    voiceEvent("commit", text)
                    scheduleContinuousRestart(request, 120L)
                } else {
                    continuousVoiceMode = false
                    voiceEvent("final", text)
                }
            }
            override fun onPartialResults(partialResults: Bundle?) {
                if (speechRecognizer !== recognizer) return
                val text = transcript(partialResults)
                if (text.isNotBlank()) {
                    consecutiveNoMatchCount = 0
                    lastPartial = text
                    voiceEvent("partial", text)
                }
            }
            override fun onEvent(eventType: Int, params: Bundle?) {}
        }
        recognizer.setRecognitionListener(listener)
        val intent = speechIntent().apply {
            if (locale != null) putExtra(RecognizerIntent.EXTRA_LANGUAGE, locale)
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            if (continuousVoiceMode) {
                putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 3_000L)
                putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 2_500L)
            }
        }
        listener.waitForProvider()
        recognizer.startListening(intent)
    }

    private fun stopSpeech(): JSONObject {
        webView.post {
            clearVoiceTimers()
            userStoppingVoice = true
            continuousVoiceMode = false
            val recognizer = speechRecognizer
            if (recognizer == null) {
                speechRequest++
                voiceEvent("stopped")
                return@post
            }
            val currentRequest = speechRequest
            // The recognizer delivers its final transcript asynchronously after stopListening.
            // Add a short safety timeout so UI never stays stuck listening if provider drops callbacks.
            val fallback = Runnable {
                pendingStopTimeoutRunnable = null
                if (currentRequest != speechRequest) return@Runnable
                if (speechRecognizer === recognizer) {
                    speechRecognizer = null
                    try {
                        recognizer.destroy()
                    } catch (_: Throwable) {
                        // Ignore
                    }
                    voiceEvent("stopped")
                }
            }
            pendingStopTimeoutRunnable = fallback
            webView.postDelayed(fallback, 1_000L)
            try {
                recognizer.stopListening()
            } catch (_: Throwable) {
                webView.removeCallbacks(fallback)
                pendingStopTimeoutRunnable = null
                speechRecognizer = null
                try {
                    recognizer.destroy()
                } catch (_: Throwable) {
                    // Ignore
                }
                voiceEvent("stopped")
            }
        }
        return JSONObject().put("ok", true)
    }

    fun emitEvent(channel: String, args: JSONArray) {
        val quotedChannel = JSONObject.quote(channel)
        val quotedPayload = JSONObject.quote(args.toString())
        val js = "window.__calcodeDispatchNativeEvent && window.__calcodeDispatchNativeEvent($quotedChannel, $quotedPayload);"
        webView.post {
            webView.evaluateJavascript(js, null)
        }
    }

    fun dispose() {
        clearVoiceTimers()
        speechRequest++
        continuousVoiceMode = false
        userStoppingVoice = true
        speechRecognizer?.destroy()
        speechRecognizer = null
    }

    companion object {
        private const val MAX_CONTINUOUS_SILENCE_RETRIES = 24
    }
}
