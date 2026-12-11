package expo.modules.jingluonative

import java.net.URL

/** Host-independent APK path & injection guards plus download/verify progress curves. */
internal object UpdateEndpointPolicy {
    private val APK_PATH = Regex("^/apk/[a-zA-Z0-9._-]+\\.apk$")

    fun allowsDownloadUrl(url: URL?): Boolean {
        if (url == null || url.userInfo != null || url.query != null || url.ref != null) return false
        val path = url.path ?: return false
        if (!APK_PATH.matches(path) || path.contains("..")) return false
        return url.protocol == "https" || url.protocol == "http"
    }

    fun manifestUrl(base: String): String = "$base/releases.json"
    fun isTls(url: URL?): Boolean = url != null && url.protocol == "https"

    const val PHASE_DOWNLOADING = "downloading"
    const val PHASE_VERIFYING = "verifying"
    const val PHASE_READY = "ready"
    const val DOWNLOAD_WEIGHT = 0.90
    const val VERIFY_HASH_START = 0.90
    const val VERIFY_HASH_END = 0.98
    const val VERIFY_CERT_DONE = 0.99
    const val READY_PROGRESS = 1.0

    fun downloadProgress(received: Long, total: Long?): Double {
        if (total == null || total <= 0L) return -1.0
        return ((received.toDouble() / total.toDouble()).coerceIn(0.0, 1.0) * DOWNLOAD_WEIGHT).coerceAtMost(0.8999)
    }

    fun verifyingHashProgress(hashed: Long, total: Long): Double {
        if (total <= 0L) return VERIFY_HASH_START
        val ratio = (hashed.toDouble() / total.toDouble()).coerceIn(0.0, 1.0)
        return VERIFY_HASH_START + (VERIFY_HASH_END - VERIFY_HASH_START) * ratio
    }
}
