package com.calcode.android

import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import org.json.JSONObject

data class ActiveRemoteHostConfig(
    val id: String,
    val label: String,
    val baseUrl: String,
    val token: String
)

/**
 * Shared Keystore-backed EncryptedSharedPreferences wrapper (with automatic fallback)
 * used by both CalCodeBridge (WebView) and TriageMonitorService (background SSE).
 */
class SecureRemoteStore(private val context: Context) {
    @Volatile
    var isEncrypted: Boolean = false
        private set

    @Volatile
    private var activePrefs: SharedPreferences? = null

    private fun fallbackPrefs(): SharedPreferences =
        context.getSharedPreferences("calcode_remote_fallback", Context.MODE_PRIVATE)

    @Synchronized
    private fun resolvePrefs(): SharedPreferences {
        activePrefs?.let { return it }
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
            isEncrypted = true
            encrypted
        } catch (err: Throwable) {
            isEncrypted = false
            Log.w("SecureRemoteStore", "EncryptedSharedPreferences unavailable; falling back to private prefs", err)
            fallbackPrefs()
        }
        activePrefs = prefs
        return prefs
    }

    private fun <T> withPrefs(block: (SharedPreferences) -> T): T {
        return try {
            block(resolvePrefs())
        } catch (err: Throwable) {
            // Keystore keys can become invalid after OS/backup restore; degrade to private prefs instead of throwing.
            isEncrypted = false
            val fallback = fallbackPrefs()
            activePrefs = fallback
            Log.w("SecureRemoteStore", "Secure prefs operation failed; falling back to private prefs", err)
            block(fallback)
        }
    }

    fun probeEncryption(): Boolean {
        resolvePrefs()
        return isEncrypted
    }

    fun getString(key: String): String? = withPrefs { it.getString(key, null) }

    fun putString(key: String, value: String) {
        withPrefs { it.edit().putString(key, value).apply() }
    }

    fun remove(key: String) {
        withPrefs { it.edit().remove(key).apply() }
    }

    fun saveActiveMonitorHost(host: ActiveRemoteHostConfig?) {
        if (host == null) {
            remove(KEY_MONITOR_ACTIVE_HOST)
            return
        }
        val json = JSONObject()
            .put("id", host.id)
            .put("label", host.label)
            .put("baseUrl", host.baseUrl)
            .put("token", host.token)
            .toString()
        putString(KEY_MONITOR_ACTIVE_HOST, json)
    }

    fun loadActiveMonitorHost(): ActiveRemoteHostConfig? {
        val raw = getString(KEY_MONITOR_ACTIVE_HOST) ?: return null
        return try {
            val obj = JSONObject(raw)
            val id = obj.optString("id", "").trim()
            val label = obj.optString("label", "").trim()
            val baseUrl = obj.optString("baseUrl", "").trim().trimEnd('/')
            val token = obj.optString("token", "").trim()
            if (id.isEmpty() || baseUrl.isEmpty() || token.isEmpty()) return null
            if (!TrustedHostValidator.isAllowedRemoteUrl(baseUrl)) return null
            ActiveRemoteHostConfig(
                id = id,
                label = label.ifEmpty { baseUrl },
                baseUrl = baseUrl,
                token = token
            )
        } catch (_: Throwable) {
            null
        }
    }

    companion object {
        private const val KEY_MONITOR_ACTIVE_HOST = "calcode.android.monitor-active-host.v1"
    }
}
