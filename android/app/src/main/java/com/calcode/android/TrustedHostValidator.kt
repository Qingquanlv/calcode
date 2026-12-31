package com.calcode.android

import android.net.Uri

/**
 * Validates remote host URLs using the same private-network rules as MainActivity WebView:
 * HTTPS is permitted for any valid host; plaintext HTTP is restricted to loopback,
 * Android emulator host alias, RFC1918 private subnets, and Tailscale CGNAT (100.64.0.0/10).
 */
object TrustedHostValidator {
    private val STRICT_OCTET_REGEX = Regex("^(?:0|[1-9]\\d{0,2})$")

    fun isTrustedPrivateHost(host: String?): Boolean {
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

    fun isAllowedRemoteUrl(rawUrl: String?): Boolean {
        val clean = rawUrl?.trim().orEmpty()
        if (clean.isEmpty()) return false
        val uri = try {
            Uri.parse(clean)
        } catch (_: Throwable) {
            return false
        }
        val scheme = uri.scheme?.lowercase() ?: return false
        val host = uri.host ?: return false
        if (scheme == "https") return host.isNotBlank()
        if (scheme == "http") return isTrustedPrivateHost(host)
        return false
    }
}
