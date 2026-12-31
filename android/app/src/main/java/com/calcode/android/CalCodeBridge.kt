package com.calcode.android

import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

/**
 * Android WebView JavaScript bridge (`window.AndroidCalCodeBridge`) providing:
 * - Android Keystore / EncryptedSharedPreferences secure storage for device bearer tokens
 * - Native Android SpeechRecognizer voice input with runtime RECORD_AUDIO permission request
 * - Device model name and external URL Intent handling
 *
 * CalCode Android is strictly a remote client: no local CLI, Git, or business database runs here.
 */
class CalCodeBridge(
    private val context: Context,
    private val webView: WebView,
    private val onThemeChanged: (Boolean) -> Unit,
    private val requestAudioPermission: ((Boolean) -> Unit) -> Unit,
    private val showSpeechDialog: (Intent, (String?) -> Unit) -> Unit
) {
    private var secureStorageEncrypted = false

    private fun fallbackPrefs(): SharedPreferences =
        context.getSharedPreferences("calcode_remote_fallback", Context.MODE_PRIVATE)

    private var activeSecurePrefs: SharedPreferences? = null

    private fun resolveSecurePrefs(): SharedPreferences {
        activeSecurePrefs?.let { return it }
        val prefs = try {
            val masterKey = MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            val encrypted = EncryptedSharedPreferences.create(
                context,
                "calcode_secure_remote_store",
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            )
            secureStorageEncrypted = true
            encrypted
        } catch (err: Throwable) {
            secureStorageEncrypted = false
            Log.w("CalCodeBridge", "EncryptedSharedPreferences unavailable; falling back to private prefs", err)
            fallbackPrefs()
        }
        activeSecurePrefs = prefs
        return prefs
    }

    private fun <T> withSecurePrefs(block: (SharedPreferences) -> T): T {
        return try {
            block(resolveSecurePrefs())
        } catch (err: Throwable) {
            // Keystore keys can become invalid after OS/backup restore; degrade to private prefs instead of throwing.
            secureStorageEncrypted = false
            val fallback = fallbackPrefs()
            activeSecurePrefs = fallback
            Log.w("CalCodeBridge", "Secure prefs operation failed; falling back to private prefs", err)
            block(fallback)
        }
    }

    private var speechRecognizer: SpeechRecognizer? = null
    private var speechRequest = 0
    private var retryWithSystemSpeech = false

    @JavascriptInterface
    fun setDarkTheme(dark: Boolean) {
        webView.post { onThemeChanged(dark) }
    }

    @JavascriptInterface
    fun isSecureStorageEncrypted(): Boolean {
        // Trigger lazy initialization so the reported status is accurate
        resolveSecurePrefs()
        return secureStorageEncrypted
    }

    @JavascriptInterface
    fun getSecureItem(key: String): String? {
        return withSecurePrefs { it.getString(key, null) }
    }

    @JavascriptInterface
    fun setSecureItem(key: String, value: String): Boolean {
        withSecurePrefs { it.edit().putString(key, value).apply() }
        return true
    }

    @JavascriptInterface
    fun removeSecureItem(key: String): Boolean {
        withSecurePrefs { it.edit().remove(key).apply() }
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
    fun invoke(channel: String, argsJson: String): String {
        return try {
            val args = if (argsJson.isBlank()) JSONArray() else JSONArray(argsJson)
            val result: Any? = when (channel) {
                "voice:start" -> {
                    val locale = if (args.isNull(0)) Locale.getDefault().toLanguageTag() else args.getString(0)
                    startSpeech(locale)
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

    private fun voiceEvent(type: String, text: String? = null, error: String? = null) {
        val event = JSONObject().put("type", type).put("text", text).put("error", error)
        emitEvent("voice:event", JSONArray().put(event))
    }

    private fun speechIntent() = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
    }

    private fun startSpeech(locale: String): JSONObject {
        webView.post {
            val request = ++speechRequest
            speechRecognizer?.destroy()
            speechRecognizer = null
            val retry = retryWithSystemSpeech
            retryWithSystemSpeech = false
            // Only start another capture on an explicit tap. Some Android builds expose
            // a speech activity without an inline service, or only support the system locale.
            val inline = SpeechRecognizer.isRecognitionAvailable(context)
            if (retry || !inline) {
                val intent = speechIntent()
                if (intent.resolveActivity(context.packageManager) != null) {
                    try {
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
                    voiceEvent("error", error = "unavailable")
                    return@post
                }
            }
            requestAudioPermission { granted ->
                if (request != speechRequest) return@requestAudioPermission
                if (!granted) {
                    voiceEvent("error", error = "permission")
                    return@requestAudioPermission
                }
                try {
                    launchSpeechRecognizer(if (retry) null else locale)
                } catch (_: RuntimeException) {
                    speechRecognizer?.destroy()
                    speechRecognizer = null
                    voiceEvent("error", error = "unavailable")
                }
            }
        }
        return JSONObject().put("ok", true)
    }

    private fun launchSpeechRecognizer(locale: String?) {
        val recognizer = SpeechRecognizer.createSpeechRecognizer(context)
        speechRecognizer = recognizer
        val listener = object : RecognitionListener {
            private var lastPartial = ""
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
                if (speechRecognizer !== recognizer) return false
                speechRecognizer = null
                recognizer.destroy()
                return true
            }

            override fun onReadyForSpeech(params: Bundle?) {
                if (speechRecognizer !== recognizer) return
                webView.removeCallbacks(timeout)
                voiceEvent("ready")
            }
            override fun onBeginningOfSpeech() {
                webView.removeCallbacks(timeout)
            }
            override fun onRmsChanged(rmsdB: Float) {}
            override fun onBufferReceived(buffer: ByteArray?) {}
            // The microphone has stopped, but the transcript is still pending. Sending
            // "stopped" here would release the composer's draft before onResults arrives.
            override fun onEndOfSpeech() {
                if (speechRecognizer === recognizer) waitForProvider()
            }
            override fun onError(error: Int) {
                if (!finish()) return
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
                if (text.isBlank()) return onError(SpeechRecognizer.ERROR_NO_MATCH)
                if (finish()) voiceEvent("final", text)
            }
            override fun onPartialResults(partialResults: Bundle?) {
                if (speechRecognizer !== recognizer) return
                val text = transcript(partialResults)
                if (text.isNotBlank()) {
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
        }
        listener.waitForProvider()
        recognizer.startListening(intent)
    }

    private fun stopSpeech(): JSONObject {
        webView.post {
            speechRequest++
            // The recognizer delivers its final transcript asynchronously after stopListening.
            speechRecognizer?.stopListening()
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
        speechRequest++
        speechRecognizer?.destroy()
        speechRecognizer = null
    }
}
