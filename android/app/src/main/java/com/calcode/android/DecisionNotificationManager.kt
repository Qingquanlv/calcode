package com.calcode.android

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject

/**
 * Coordinates Android NotificationChannels, runtime POST_NOTIFICATIONS state,
 * persistent pending-decision deduplication, and deep-link PendingIntents.
 */
object DecisionNotificationManager {
    const val CHANNEL_DECISIONS = "triage_decisions"
    const val CHANNEL_MONITOR_SERVICE = "triage_monitor_service"
    const val SERVICE_NOTIFICATION_ID = 1001

    private const val PREFS_NAME = "calcode_notification_prefs"
    private const val KEY_NOTIFICATIONS_ENABLED = "notifications_enabled"
    private const val KEY_BACKGROUND_ENABLED = "background_monitor_enabled"
    private const val KEY_SEEN_SIGNATURES = "seen_signatures_v1"
    private const val KEY_SEEDED_HOSTS = "seeded_hosts_v1"
    private const val KEY_ACTIVE_NOTIF_IDS = "active_notif_ids_v1"
    private const val KEY_SERVICE_RUNNING = "service_running_v1"
    private const val MAX_SEEN_ENTRIES = 250

    private val REDACT_REGEX = Regex(
        "(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|Bearer\\s+[A-Za-z0-9._-]{16,})"
    )

    private fun prefs(context: Context): SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return

        val decisionChannel = NotificationChannel(
            CHANNEL_DECISIONS,
            "待决策提醒",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "桌面端出现新的反问、报错或待验收待决策项时发送系统提醒"
            enableVibration(true)
            enableLights(true)
        }

        val serviceChannel = NotificationChannel(
            CHANNEL_MONITOR_SERVICE,
            "后台实时连接",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "保持与桌面端 CalCode 的直连，以便退到后台时也能及时接收待决策通知"
            setShowBadge(false)
            setSound(null, null)
        }

        nm.createNotificationChannel(decisionChannel)
        nm.createNotificationChannel(serviceChannel)
    }

    fun hasNotificationPermission(context: Context): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) return false
        }
        return NotificationManagerCompat.from(context).areNotificationsEnabled()
    }

    fun isNotificationsEnabled(context: Context): Boolean {
        return prefs(context).getBoolean(KEY_NOTIFICATIONS_ENABLED, false)
    }

    fun setNotificationsEnabled(context: Context, enabled: Boolean) {
        prefs(context).edit().putBoolean(KEY_NOTIFICATIONS_ENABLED, enabled).apply()
    }

    fun isBackgroundMonitorEnabled(context: Context): Boolean {
        return prefs(context).getBoolean(KEY_BACKGROUND_ENABLED, true)
    }

    fun setBackgroundMonitorEnabled(context: Context, enabled: Boolean) {
        prefs(context).edit().putBoolean(KEY_BACKGROUND_ENABLED, enabled).apply()
    }

    fun isServiceRunning(context: Context): Boolean {
        return prefs(context).getBoolean(KEY_SERVICE_RUNNING, false)
    }

    fun setServiceRunning(context: Context, running: Boolean) {
        prefs(context).edit().putBoolean(KEY_SERVICE_RUNNING, running).apply()
    }

    fun getSettingsSnapshot(context: Context, canRequestPermission: Boolean = true): JSONObject {
        val sdkInt = Build.VERSION.SDK_INT
        val permissionGranted = hasNotificationPermission(context)
        val enabled = isNotificationsEnabled(context)
        val backgroundEnabled = isBackgroundMonitorEnabled(context)
        val serviceRunning = isServiceRunning(context)
        return JSONObject()
            .put("supported", true)
            .put("sdkInt", sdkInt)
            .put("requiresRuntimePermission", sdkInt >= Build.VERSION_CODES.TIRAMISU)
            .put("permissionGranted", permissionGranted)
            .put("canRequestPermission", canRequestPermission)
            .put("enabled", enabled)
            .put("backgroundMonitorEnabled", backgroundEnabled)
            .put("serviceRunning", serviceRunning)
    }

    fun buildServiceNotification(context: Context, hostLabel: String?, statusText: String): Notification {
        ensureChannels(context)
        val openIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingIntent = PendingIntent.getActivity(
            context,
            SERVICE_NOTIFICATION_ID,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val title = if (!hostLabel.isNullOrBlank()) {
            "CalCode · $hostLabel"
        } else {
            "CalCode 实时连接"
        }
        return NotificationCompat.Builder(context, CHANNEL_MONITOR_SERVICE)
            .setSmallIcon(R.drawable.calcode)
            .setContentTitle(title)
            .setContentText(statusText)
            .setContentIntent(pendingIntent)
            .setOngoing(true)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .build()
    }

    @Synchronized
    fun clearHostState(context: Context, hostId: String) {
        val p = prefs(context)
        val seeded = loadStringSet(p, KEY_SEEDED_HOSTS).toMutableSet()
        seeded.remove(hostId)

        val seen = loadJsonObject(p, KEY_SEEN_SIGNATURES)
        val prefix = "$hostId::"
        val keysToRemove = mutableListOf<String>()
        val iter = seen.keys()
        while (iter.hasNext()) {
            val k = iter.next()
            if (k.startsWith(prefix)) keysToRemove.add(k)
        }
        for (k in keysToRemove) seen.remove(k)

        val activeIds = loadJsonObject(p, KEY_ACTIVE_NOTIF_IDS)
        val nm = NotificationManagerCompat.from(context)
        val activeIter = activeIds.keys()
        val activeRemove = mutableListOf<String>()
        while (activeIter.hasNext()) {
            val k = activeIter.next()
            if (k.startsWith(prefix)) {
                val nid = activeIds.optInt(k, 0)
                if (nid != 0) nm.cancel(nid)
                activeRemove.add(k)
            }
        }
        for (k in activeRemove) activeIds.remove(k)

        p.edit()
            .putString(KEY_SEEDED_HOSTS, JSONArray(seeded.toList()).toString())
            .putString(KEY_SEEN_SIGNATURES, seen.toString())
            .putString(KEY_ACTIVE_NOTIF_IDS, activeIds.toString())
            .apply()
    }

    /**
     * Evaluates a full `triage:list` snapshot for a given host.
     * - First snapshot for a host seeds existing items without notification spam.
     * - Subsequent snapshots notify only newly added or newly updated decision items.
     * - Resolved items that vanish from the queue have their Android notifications cleared.
     */
    @Synchronized
    fun processTriageSnapshot(
        context: Context,
        hostId: String,
        hostLabel: String?,
        items: JSONArray
    ): Int {
        if (hostId.isBlank()) return 0
        ensureChannels(context)

        val p = prefs(context)
        val seededHosts = loadStringSet(p, KEY_SEEDED_HOSTS).toMutableSet()
        val isSeeded = seededHosts.contains(hostId)
        val seenSignatures = loadJsonObject(p, KEY_SEEN_SIGNATURES)
        val activeNotifIds = loadJsonObject(p, KEY_ACTIVE_NOTIF_IDS)
        val nm = NotificationManagerCompat.from(context)
        val canPost = isNotificationsEnabled(context) && hasNotificationPermission(context)

        val currentKeys = HashSet<String>()
        val now = System.currentTimeMillis()
        var notifiedCount = 0

        for (i in 0 until items.length()) {
            val item = items.optJSONObject(i) ?: continue
            val itemId = item.optString("itemId", "").trim()
            if (itemId.isEmpty()) continue

            val category = item.optString("category", "questioning").trim()
            val lastMessageTs = item.optLong("lastMessageTs", 0L)
            val waitingSinceAt = item.optLong("waitingSinceAt", 0L)
            val automation = item.optJSONObject("automation")
            val pendingComments = automation?.optInt("pendingCommentCount", 0) ?: 0
            val signature = "$category|$lastMessageTs|$waitingSinceAt|$pendingComments"
            val compoundKey = "$hostId::$itemId"
            currentKeys.add(compoundKey)

            val prevEntry = seenSignatures.optJSONObject(compoundKey)
            val prevSignature = prevEntry?.optString("sig", "") ?: ""

            if (prevSignature != signature) {
                seenSignatures.put(
                    compoundKey,
                    JSONObject().put("sig", signature).put("ts", now)
                )

                if (isSeeded && canPost) {
                    val notifId = notificationIdFor(compoundKey)
                    val notification = buildDecisionNotification(context, hostId, hostLabel, item, notifId)
                    try {
                        nm.notify(notifId, notification)
                        activeNotifIds.put(compoundKey, notifId)
                        notifiedCount++
                    } catch (_: SecurityException) {
                        // Permission revoked concurrently
                    }
                }
            }
        }

        if (!isSeeded) {
            seededHosts.add(hostId)
        }

        // Cancel notifications for items no longer present in the triage queue for this host
        val prefix = "$hostId::"
        val resolvedKeys = mutableListOf<String>()
        val activeIter = activeNotifIds.keys()
        while (activeIter.hasNext()) {
            val key = activeIter.next()
            if (key.startsWith(prefix) && !currentKeys.contains(key)) {
                val nid = activeNotifIds.optInt(key, 0)
                if (nid != 0) nm.cancel(nid)
                resolvedKeys.add(key)
            }
        }
        for (key in resolvedKeys) activeNotifIds.remove(key)

        pruneOldSignatures(seenSignatures)

        p.edit()
            .putString(KEY_SEEDED_HOSTS, JSONArray(seededHosts.toList()).toString())
            .putString(KEY_SEEN_SIGNATURES, seenSignatures.toString())
            .putString(KEY_ACTIVE_NOTIF_IDS, activeNotifIds.toString())
            .apply()

        return notifiedCount
    }

    private fun buildDecisionNotification(
        context: Context,
        hostId: String,
        hostLabel: String?,
        item: JSONObject,
        notifId: Int
    ): Notification {
        val itemId = item.optString("itemId", "")
        val category = item.optString("category", "")
        val taskTitle = sanitizePreview(item.optString("taskTitle", ""), 64)
            .ifEmpty { "CalCode 任务" }
        val projectName = sanitizePreview(item.optString("projectName", ""), 32)
        val analysis = item.optJSONObject("analysis")
        val automation = item.optJSONObject("automation")

        val rawSnippet = sequenceOf(
            analysis?.optString("blockerSummary", ""),
            item.optString("latestPromptSnippet", ""),
            automation?.optString("lastError", "")
        ).firstOrNull { !it.isNullOrBlank() }.orEmpty()
        val preview = sanitizePreview(rawSnippet, 110)

        val (titlePrefix, fallbackDetail) = when (category) {
            "questioning" -> "❓ 待回复" to "智能体正在反问，等待你的确认"
            "error" -> "⚠️ 执行报错" to "任务执行报错，需要排查处理"
            "waiting_human" -> "⚠️ 待人工介入" to "需要人工确认或补充决策"
            "interrupted" -> "⚠️ 启动中断" to "任务启动中断，请确认状态"
            "missed" -> "⚠️ 错过排期" to "任务错过排期，待决策处理"
            "ready_review", "answered" -> "✅ 待验收" to "智能体已回复，请核对并验收"
            else -> "🔔 待决策" to "收到新的待决策事项"
        }

        val title = "$titlePrefix · $taskTitle"
        val contextTag = listOfNotNull(
            projectName.takeIf { it.isNotEmpty() },
            hostLabel?.trim()?.takeIf { it.isNotEmpty() }
        ).joinToString(" · ")
        val body = when {
            preview.isNotEmpty() && contextTag.isNotEmpty() -> "[$contextTag] $preview"
            preview.isNotEmpty() -> preview
            contextTag.isNotEmpty() -> "[$contextTag] $fallbackDetail"
            else -> fallbackDetail
        }

        val deepLinkUri = Uri.Builder()
            .scheme("calcode")
            .authority("triage")
            .appendQueryParameter("hostId", hostId)
            .appendQueryParameter("itemId", itemId)
            .appendQueryParameter("cardId", "triage:$itemId")
            .build()

        val tapIntent = Intent(context, MainActivity::class.java).apply {
            action = Intent.ACTION_VIEW
            data = deepLinkUri
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                Intent.FLAG_ACTIVITY_SINGLE_TOP or
                Intent.FLAG_ACTIVITY_CLEAR_TOP
        }

        val pendingIntent = PendingIntent.getActivity(
            context,
            notifId,
            tapIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        return NotificationCompat.Builder(context, CHANNEL_DECISIONS)
            .setSmallIcon(R.drawable.calcode)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(pendingIntent)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .build()
    }

    private fun sanitizePreview(raw: String?, maxLen: Int): String {
        if (raw.isNullOrBlank()) return ""
        val redacted = REDACT_REGEX.replace(raw, "[redacted]")
        val compact = redacted.replace(Regex("\\s+"), " ").trim()
        return if (compact.length > maxLen) compact.take(maxLen - 1) + "…" else compact
    }

    private fun notificationIdFor(compoundKey: String): Int {
        // Reserve 1001 for SERVICE_NOTIFICATION_ID; keep decision IDs >= 2000
        return 2000 + (compoundKey.hashCode() and 0x3FFFFFFF)
    }

    private fun loadStringSet(p: SharedPreferences, key: String): Set<String> {
        val raw = p.getString(key, null) ?: return emptySet()
        return try {
            val arr = JSONArray(raw)
            buildSet {
                for (i in 0 until arr.length()) {
                    val v = arr.optString(i, "").trim()
                    if (v.isNotEmpty()) add(v)
                }
            }
        } catch (_: Throwable) {
            emptySet()
        }
    }

    private fun loadJsonObject(p: SharedPreferences, key: String): JSONObject {
        val raw = p.getString(key, null) ?: return JSONObject()
        return try {
            JSONObject(raw)
        } catch (_: Throwable) {
            JSONObject()
        }
    }

    private fun pruneOldSignatures(seen: JSONObject) {
        if (seen.length() <= MAX_SEEN_ENTRIES) return
        val entries = mutableListOf<Pair<String, Long>>()
        val iter = seen.keys()
        while (iter.hasNext()) {
            val k = iter.next()
            val ts = seen.optJSONObject(k)?.optLong("ts", 0L) ?: 0L
            entries.add(k to ts)
        }
        entries.sortBy { it.second }
        val removeCount = entries.size - MAX_SEEN_ENTRIES
        for (i in 0 until removeCount) {
            seen.remove(entries[i].first)
        }
    }
}
