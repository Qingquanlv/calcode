package com.calcode.android

import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Foreground dataSync service that maintains a direct SSE connection to the user's
 * configured desktop host so new pending decisions trigger system notifications even
 * when the WebView is backgrounded or the screen is off.
 */
class TriageMonitorService : Service() {
    private val running = AtomicBoolean(false)
    private val activeConnection = AtomicReference<HttpURLConnection?>(null)
    private var workerThread: Thread? = null

    @Volatile
    private var backoffWakeupLatch = CountDownLatch(1)

    @Volatile
    private var lastEventSeq: Long = 0L

    private var connectivityManager: ConnectivityManager? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        DecisionNotificationManager.ensureChannels(this)
        registerNetworkWatcher()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val store = SecureRemoteStore(this)
        val host = store.loadActiveMonitorHost()
        val enabled = DecisionNotificationManager.isNotificationsEnabled(this) &&
            DecisionNotificationManager.isBackgroundMonitorEnabled(this) &&
            DecisionNotificationManager.hasNotificationPermission(this)

        // Always enter foreground immediately if started via startForegroundService so Android never throws.
        val notification = DecisionNotificationManager.buildServiceNotification(
            this,
            host?.label,
            if (enabled && host != null) "正在连接桌面端…" else "正在暂停实时监听…"
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ServiceCompat.startForeground(
                this,
                DecisionNotificationManager.SERVICE_NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            )
        } else {
            startForeground(DecisionNotificationManager.SERVICE_NOTIFICATION_ID, notification)
        }

        if (!enabled || host == null) {
            stopMonitorLoop()
            DecisionNotificationManager.setServiceRunning(this, false)
            stopSelf()
            return START_NOT_STICKY
        }

        DecisionNotificationManager.setServiceRunning(this, true)
        if (running.compareAndSet(false, true)) {
            workerThread = Thread(::runMonitorLoop, "CalCodeTriageMonitor").apply {
                isDaemon = true
                start()
            }
        } else {
            // Wake loop in case active host config changed
            wakeAndResetStream()
        }
        return START_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        stopMonitorLoop()
        DecisionNotificationManager.setServiceRunning(this, false)
        stopSelf()
    }

    override fun onDestroy() {
        unregisterNetworkWatcher()
        stopMonitorLoop()
        DecisionNotificationManager.setServiceRunning(this, false)
        super.onDestroy()
    }

    private fun stopMonitorLoop() {
        running.set(false)
        wakeAndResetStream()
        workerThread?.interrupt()
        workerThread = null
    }

    private fun wakeAndResetStream() {
        backoffWakeupLatch.countDown()
        val conn = activeConnection.getAndSet(null)
        try {
            conn?.disconnect()
        } catch (_: Throwable) {
            // Ignore disconnect errors
        }
    }

    private fun registerNetworkWatcher() {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        connectivityManager = cm
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                backoffWakeupLatch.countDown()
            }
        }
        networkCallback = cb
        try {
            cm.registerDefaultNetworkCallback(cb)
        } catch (_: Throwable) {
            networkCallback = null
        }
    }

    private fun unregisterNetworkWatcher() {
        val cm = connectivityManager ?: return
        val cb = networkCallback ?: return
        try {
            cm.unregisterNetworkCallback(cb)
        } catch (_: Throwable) {
            // Ignore
        } finally {
            networkCallback = null
        }
    }

    private fun updateServiceStatus(hostLabel: String, statusText: String) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        nm.notify(
            DecisionNotificationManager.SERVICE_NOTIFICATION_ID,
            DecisionNotificationManager.buildServiceNotification(this, hostLabel, statusText)
        )
    }

    private fun runMonitorLoop() {
        val store = SecureRemoteStore(this)
        var attempt = 0
        var lastHostId: String? = null

        while (running.get()) {
            val enabled = DecisionNotificationManager.isNotificationsEnabled(this) &&
                DecisionNotificationManager.isBackgroundMonitorEnabled(this) &&
                DecisionNotificationManager.hasNotificationPermission(this)
            val host = store.loadActiveMonitorHost()
            if (!enabled || host == null) {
                running.set(false)
                stopSelf()
                break
            }
            if (host.id != lastHostId) {
                lastHostId = host.id
                lastEventSeq = 0L
                attempt = 0
            }

            when (val outcome = connectAndStream(host)) {
                StreamOutcome.AUTH_OR_PROTOCOL_STOP -> {
                    running.set(false)
                    DecisionNotificationManager.setServiceRunning(this, false)
                    stopSelf()
                    break
                }
                StreamOutcome.CONNECTED_THEN_DROPPED -> {
                    attempt = 0
                    updateServiceStatus(host.label, "连接中断，正在重连…")
                }
                StreamOutcome.FAILED -> {
                    attempt++
                    updateServiceStatus(host.label, "等待桌面端重连…")
                }
            }

            if (!running.get()) break
            val delayMs = (2_000L * (1L shl minOf(attempt, 4))).coerceAtMost(30_000L)
            backoffWakeupLatch = CountDownLatch(1)
            try {
                backoffWakeupLatch.await(delayMs, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                break
            }
        }
    }

    private enum class StreamOutcome {
        CONNECTED_THEN_DROPPED,
        FAILED,
        AUTH_OR_PROTOCOL_STOP
    }

    private fun connectAndStream(host: ActiveRemoteHostConfig): StreamOutcome {
        if (!TrustedHostValidator.isAllowedRemoteUrl(host.baseUrl)) {
            return StreamOutcome.AUTH_OR_PROTOCOL_STOP
        }

        val ticket = requestSseTicket(host) ?: return lastTicketOutcome
        if (!syncTriageSnapshot(host)) {
            // Best-effort initial sync; SSE loop continues if auth is still valid
        }

        val encodedTicket = URLEncoder.encode(ticket, "UTF-8")
        val streamUrl = buildString {
            append(host.baseUrl)
            append("/api/events?ticket=")
            append(encodedTicket)
            if (lastEventSeq > 0L) {
                append("&lastEventId=")
                append(lastEventSeq)
            }
        }

        var conn: HttpURLConnection? = null
        var connected = false
        try {
            conn = (URL(streamUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 10_000
                // Server sends SSE heartbeat pings periodically; 75s read timeout catches half-open drops cleanly.
                readTimeout = 75_000
                instanceFollowRedirects = false
                setRequestProperty("Accept", "text/event-stream")
                setRequestProperty("X-CalCode-Protocol", REMOTE_PROTOCOL_VERSION)
            }
            activeConnection.set(conn)
            val status = conn.responseCode
            if (status == 401 || status == 426) {
                return StreamOutcome.AUTH_OR_PROTOCOL_STOP
            }
            if (status !in 200..299) {
                return StreamOutcome.FAILED
            }

            connected = true
            updateServiceStatus(host.label, "已实时连接 · 等待待决策提醒")

            BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
                var eventName = ""
                var eventId = ""
                val dataBuf = StringBuilder()

                while (running.get()) {
                    val line = reader.readLine() ?: break
                    if (line.isEmpty()) {
                        if (eventName.isNotEmpty() || dataBuf.isNotEmpty()) {
                            val shouldStop = handleSseEvent(host, eventName, eventId, dataBuf.toString())
                            eventName = ""
                            eventId = ""
                            dataBuf.setLength(0)
                            if (shouldStop) return StreamOutcome.AUTH_OR_PROTOCOL_STOP
                        }
                        continue
                    }
                    if (line.startsWith(":")) continue
                    when {
                        line.startsWith("event:") -> eventName = line.substring(6).trim()
                        line.startsWith("id:") -> eventId = line.substring(3).trim()
                        line.startsWith("data:") -> {
                            if (dataBuf.isNotEmpty()) dataBuf.append('\n')
                            dataBuf.append(line.substring(5).trim())
                        }
                    }
                }
            }
        } catch (_: Throwable) {
            return if (connected) StreamOutcome.CONNECTED_THEN_DROPPED else StreamOutcome.FAILED
        } finally {
            activeConnection.compareAndSet(conn, null)
            try {
                conn?.disconnect()
            } catch (_: Throwable) {
                // Ignore
            }
        }
        return if (connected) StreamOutcome.CONNECTED_THEN_DROPPED else StreamOutcome.FAILED
    }

    @Volatile
    private var lastTicketOutcome = StreamOutcome.FAILED

    private fun requestSseTicket(host: ActiveRemoteHostConfig): String? {
        lastTicketOutcome = StreamOutcome.FAILED
        var conn: HttpURLConnection? = null
        try {
            conn = (URL("${host.baseUrl}/api/events/ticket").openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 10_000
                readTimeout = 10_000
                instanceFollowRedirects = false
                doOutput = false
                setRequestProperty("Authorization", "Bearer ${host.token}")
                setRequestProperty("X-CalCode-Protocol", REMOTE_PROTOCOL_VERSION)
            }
            val code = conn.responseCode
            if (code == 401 || code == 426) {
                lastTicketOutcome = StreamOutcome.AUTH_OR_PROTOCOL_STOP
                return null
            }
            if (code !in 200..299) return null
            val body = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            val json = JSONObject(body)
            if (!json.optBoolean("ok", false)) return null
            val ticket = json.optString("ticket", "").trim()
            return ticket.ifEmpty { null }
        } catch (_: Throwable) {
            return null
        } finally {
            try {
                conn?.disconnect()
            } catch (_: Throwable) {
                // Ignore
            }
        }
    }

    private fun handleSseEvent(
        host: ActiveRemoteHostConfig,
        eventName: String,
        eventId: String,
        data: String
    ): Boolean {
        eventId.toLongOrNull()?.let { seq ->
            if (seq > lastEventSeq) lastEventSeq = seq
        }
        when (eventName) {
            "calcode:connected" -> {
                try {
                    val seq = JSONObject(data).optLong("seq", 0L)
                    if (seq > lastEventSeq) lastEventSeq = seq
                } catch (_: Throwable) {
                    // Ignore malformed payload
                }
                syncTriageSnapshot(host)
            }
            "calcode:revoked" -> return true
            "triage:updated", "calcode:resync" -> {
                syncTriageSnapshot(host)
            }
        }
        return false
    }

    private fun syncTriageSnapshot(host: ActiveRemoteHostConfig): Boolean {
        var conn: HttpURLConnection? = null
        try {
            conn = (URL("${host.baseUrl}/api/rpc/triage%3Alist").openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 10_000
                readTimeout = 12_000
                instanceFollowRedirects = false
                doOutput = true
                setRequestProperty("Authorization", "Bearer ${host.token}")
                setRequestProperty("Content-Type", "application/json")
                setRequestProperty("X-CalCode-Protocol", REMOTE_PROTOCOL_VERSION)
            }
            conn.outputStream.use { out ->
                out.write("{\"args\":[]}".toByteArray(Charsets.UTF_8))
            }
            val code = conn.responseCode
            if (code !in 200..299) return false
            val body = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            val json = JSONObject(body)
            if (!json.optBoolean("ok", false)) return false
            val items = json.optJSONArray("result") ?: JSONArray()
            DecisionNotificationManager.processTriageSnapshot(this, host.id, host.label, items)
            return true
        } catch (_: Throwable) {
            return false
        } finally {
            try {
                conn?.disconnect()
            } catch (_: Throwable) {
                // Ignore
            }
        }
    }

    companion object {
        private const val REMOTE_PROTOCOL_VERSION = "1"

        fun syncServiceState(context: Context) {
            val appCtx = context.applicationContext
            val store = SecureRemoteStore(appCtx)
            val host = store.loadActiveMonitorHost()
            val shouldRun = DecisionNotificationManager.isNotificationsEnabled(appCtx) &&
                DecisionNotificationManager.isBackgroundMonitorEnabled(appCtx) &&
                DecisionNotificationManager.hasNotificationPermission(appCtx) &&
                host != null

            val intent = Intent(appCtx, TriageMonitorService::class.java)
            if (shouldRun) {
                try {
                    ContextCompat.startForegroundService(appCtx, intent)
                } catch (_: Throwable) {
                    // Android 12+ may restrict background starts in rare edge cases; foreground activity will retry.
                }
            } else {
                appCtx.stopService(intent)
                DecisionNotificationManager.setServiceRunning(appCtx, false)
            }
        }
    }
}
