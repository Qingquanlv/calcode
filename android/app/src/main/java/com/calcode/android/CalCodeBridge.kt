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
    private val requestAudioPermission: ((Boolean) -> Unit) -> Unit = { it(true) }
) {
    private var secureStorageEncrypted = false

    private val securePrefs: SharedPreferences by lazy {
        try {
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
            context.getSharedPreferences("calcode_remote_fallback", Context.MODE_PRIVATE)
        }
    }

    private var speechRecognizer: SpeechRecognizer? = null
    private var speechRequest = 0

    @JavascriptInterface
    fun setDarkTheme(dark: Boolean) {
        webView.post { onThemeChanged(dark) }
    }

    @JavascriptInterface
    fun isSecureStorageEncrypted(): Boolean {
        // Trigger lazy initialization so the reported status is accurate
        securePrefs
        return secureStorageEncrypted
    }

    @JavascriptInterface
    fun getSecureItem(key: String): String? {
        return securePrefs.getString(key, null)
    }

    @JavascriptInterface
    fun setSecureItem(key: String, value: String): Boolean {
        securePrefs.edit().putString(key, value).apply()
        return true
    }

    @JavascriptInterface
    fun removeSecureItem(key: String): Boolean {
        securePrefs.edit().remove(key).apply()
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
                    val locale = args.optString(0, Locale.getDefault().toLanguageTag())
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

    private fun startSpeech(locale: String): JSONObject {
        if (!SpeechRecognizer.isRecognitionAvailable(context)) {
            return JSONObject().put("ok", false).put("error", "Android SpeechRecognizer unavailable")
        }
        webView.post {
            val request = ++speechRequest
            requestAudioPermission { granted ->
                if (request != speechRequest) return@requestAudioPermission
                if (!granted) {
                    emitEvent(
                        "voice:event",
                        JSONArray().put(
                            JSONObject()
                                .put("type", "error")
                                .put("error", "未授予麦克风权限，请在系统设置中允许 CalCode 使用麦克风。")
                        )
                    )
                    return@requestAudioPermission
                }
                launchSpeechRecognizer(locale)
            }
        }
        return JSONObject().put("ok", true)
    }

    private fun launchSpeechRecognizer(locale: String) {
        speechRecognizer?.destroy()
        val recognizer = SpeechRecognizer.createSpeechRecognizer(context)
        recognizer.setRecognitionListener(object : RecognitionListener {
            private fun finish(): Boolean {
                if (speechRecognizer !== recognizer) return false
                speechRecognizer = null
                recognizer.destroy()
                return true
            }

            override fun onReadyForSpeech(params: Bundle?) {
                if (speechRecognizer !== recognizer) return
                emitEvent("voice:event", JSONArray().put(JSONObject().put("type", "ready")))
            }
            override fun onBeginningOfSpeech() {}
            override fun onRmsChanged(rmsdB: Float) {}
            override fun onBufferReceived(buffer: ByteArray?) {}
            override fun onEndOfSpeech() {
                if (speechRecognizer !== recognizer) return
                emitEvent("voice:event", JSONArray().put(JSONObject().put("type", "stopped")))
            }
            override fun onError(error: Int) {
                if (!finish()) return
                emitEvent(
                    "voice:event",
                    JSONArray().put(JSONObject().put("type", "error").put("error", "Speech error ($error)"))
                )
            }
            override fun onResults(results: Bundle?) {
                if (!finish()) return
                val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()
                emitEvent("voice:event", JSONArray().put(JSONObject().put("type", "final").put("text", text)))
            }
            override fun onPartialResults(partialResults: Bundle?) {
                if (speechRecognizer !== recognizer) return
                val text = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()
                if (text.isNotBlank()) {
                    emitEvent("voice:event", JSONArray().put(JSONObject().put("type", "partial").put("text", text)))
                }
            }
            override fun onEvent(eventType: Int, params: Bundle?) {}
        })
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, locale)
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
        }
        speechRecognizer = recognizer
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
