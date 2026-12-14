package expo.modules.jingluonative

import android.content.Context
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.URI
import java.util.Locale

/**
 * Ephemeral cross-engine IndexedDB mirror between vendor-customized WebView roots (`app_hws_webview`,
 * `app_hihonor_webview`, `app_<vendor>_webview`, `app_xwalkcore`, `app_tbs`, `app_ucmsdk`, etc.) and
 * the active system WebView runtime (`app_webview` or vendor primary root).
 *
 * Safety invariants:
 *  1. Never mutates or deletes any file in the source WebView directory.
 *  2. Only mirrors into a target `<originToken>.indexeddb.leveldb` (and optional `.indexeddb.blob`)
 *     when that target directory does NOT already exist (or is completely empty).
 *  3. Skips transient `LOCK` files during copy so read-only open never inherits a stale lock.
 *  4. Every path is verified to remain strictly inside `dataDir.canonicalPath + File.separator`.
 *  5. Pre-checks disk free space (`MIN_MIRROR_FREE_BYTES` = 16 MiB headroom) and throws a structured
 *     `InsufficientMirrorSpaceException` rather than failing mid-copy or masking ENOSPC.
 *  6. `cleanup()` removes only the directories created by this mirror lease on teardown.
 */
internal object LegacyIdbCrossEngineMirror {

    const val MIN_MIRROR_FREE_BYTES = 16L * 1024 * 1024

    class InsufficientMirrorSpaceException(
        val availableBytes: Long,
        val requiredBytes: Long,
    ) : IllegalStateException("Insufficient storage space for cross-engine legacy mirror ($availableBytes < $requiredBytes)")

    private val ENGINE_PAIRS = listOf(
        "app_hws_webview" to "app_webview",
        "app_webview" to "app_hws_webview",
        "app_hihonor_webview" to "app_webview",
        "app_webview" to "app_hihonor_webview",
        "app_honor_webview" to "app_webview",
        "app_webview" to "app_honor_webview",
    )
    private const val MAX_MIRROR_BYTES = 512L * 1024 * 1024

    class MirrorLease internal constructor(
        private val createdTargets: List<File>,
        private val canonicalDataPrefix: String,
    ) {
        fun cleanup() {
            for (dir in createdTargets) {
                runCatching {
                    if (isStrictlyInsideSandbox(dir, canonicalDataPrefix)) {
                        dir.deleteRecursively()
                    }
                }
            }
        }
    }

    fun originTokenOf(origin: String): String? {
        return try {
            val uri = URI(origin)
            val scheme = uri.scheme?.lowercase(Locale.US) ?: return null
            val host = uri.host?.lowercase(Locale.US) ?: return null
            if (scheme != "https" && scheme != "http") return null
            val defaultPort = if (scheme == "https") 443 else 80
            val rawPort = uri.port
            val encodedPort = if (rawPort <= 0 || rawPort == defaultPort) 0 else rawPort
            "${scheme}_${host}_${encodedPort}"
        } catch (_: Exception) {
            null
        }
    }

    private fun isStrictlyInsideSandbox(target: File, canonicalDataPrefix: String): Boolean = try {
        target.canonicalPath.startsWith(canonicalDataPrefix)
    } catch (_: Exception) {
        false
    }

    private fun subPathForLocation(locationId: String): List<String> = when (locationId) {
        LegacyIdbEvidence.LOCATION_APP_WEBVIEW_ROOT -> listOf("IndexedDB", "Default/IndexedDB")
        else -> listOf("Default/IndexedDB", "IndexedDB")
    }

    private fun hasRegularLevelDbFiles(dir: File, canonicalDataPrefix: String): Boolean {
        if (!dir.isDirectory || !isStrictlyInsideSandbox(dir, canonicalDataPrefix)) return false
        val children = runCatching { dir.listFiles() }.getOrNull() ?: return false
        return children.any { it.isFile && it.name != "LOCK" && it.length() > 0L }
    }

    private fun isAbsentOrEmptyDir(dir: File): Boolean {
        if (!dir.exists()) return true
        if (!dir.isDirectory) return false
        val children = runCatching { dir.listFiles() }.getOrNull() ?: return false
        return children.isEmpty() || children.all { it.isFile && (it.name == "LOCK" || it.length() == 0L) }
    }

    private fun measureDirectoryBytes(dir: File, canonicalDataPrefix: String): Long {
        if (!dir.isDirectory || !isStrictlyInsideSandbox(dir, canonicalDataPrefix)) return 0L
        val entries = runCatching { dir.listFiles() }.getOrNull() ?: return 0L
        var sum = 0L
        for (entry in entries) {
            if (entry.name == "LOCK") continue
            if (entry.isDirectory) {
                sum += measureDirectoryBytes(entry, canonicalDataPrefix)
            } else if (entry.isFile) {
                sum += entry.length().coerceAtLeast(0L)
            }
        }
        return sum
    }

    private fun discoverCandidatePairs(dataDir: File, canonicalDataPrefix: String): List<Pair<String, String>> {
        val pairs = LinkedHashSet<Pair<String, String>>(ENGINE_PAIRS)
        val discoveredSources = LinkedHashSet<String>(LegacyIdbEvidence.ALL_PRIMARY_WEBVIEW_ROOTS)
        discoveredSources.addAll(LegacyIdbEvidence.EXTRA_CUSTOM_WEBVIEW_DIRS)
        val activeTargets = LinkedHashSet<String>()
        activeTargets.add("app_webview")
        for (primaryRoot in LegacyIdbEvidence.ALL_PRIMARY_WEBVIEW_ROOTS) {
            val dir = File(dataDir, primaryRoot)
            if (dir.isDirectory && isStrictlyInsideSandbox(dir, canonicalDataPrefix)) {
                activeTargets.add(primaryRoot)
            }
        }
        val siblings = runCatching { dataDir.listFiles() }.getOrNull().orEmpty()
        for (sibling in siblings) {
            if (!sibling.isDirectory || !isStrictlyInsideSandbox(sibling, canonicalDataPrefix)) continue
            val lower = sibling.name.lowercase(Locale.US)
            if ((lower.startsWith("app_") && lower.contains("webview")) || lower in LegacyIdbEvidence.EXTRA_CUSTOM_WEBVIEW_DIRS) {
                discoveredSources.add(sibling.name)
                if (LegacyIdbEvidence.isDynamicPrimaryWebViewDir(sibling.name)) {
                    activeTargets.add(sibling.name)
                }
            }
        }
        for (source in discoveredSources) {
            for (target in activeTargets) {
                if (source != target) {
                    pairs.add(source to target)
                }
            }
        }
        return pairs.toList()
    }

    fun tryPrepare(context: Context, origin: String, locationId: String): MirrorLease? {
        val app = context.applicationContext ?: context
        val dataDir = runCatching { File(app.applicationInfo.dataDir) }.getOrNull() ?: return null
        if (!dataDir.isDirectory) return null
        val canonicalDataPrefix = runCatching { dataDir.canonicalPath + File.separator }.getOrNull() ?: return null
        val token = originTokenOf(origin) ?: return null
        val leveldbDirName = "$token.indexeddb.leveldb"
        val blobDirName = "$token.indexeddb.blob"
        val candidatePairs = discoverCandidatePairs(dataDir, canonicalDataPrefix)
        val allCreated = ArrayList<File>(4)
        var totalCopiedBytes = 0L

        try {
            for (subPath in subPathForLocation(locationId)) {
                for ((sourceRoot, targetRoot) in candidatePairs) {
                    val sourceIdbBase = File(dataDir, "$sourceRoot/$subPath")
                    val sourceLevelDb = File(sourceIdbBase, leveldbDirName)
                    if (!hasRegularLevelDbFiles(sourceLevelDb, canonicalDataPrefix)) continue

                    val targetIdbBase = File(dataDir, "$targetRoot/$subPath")
                    val targetLevelDb = File(targetIdbBase, leveldbDirName)
                    if (!isAbsentOrEmptyDir(targetLevelDb)) continue

                    val sourceBlob = File(sourceIdbBase, blobDirName)
                    val targetBlob = File(targetIdbBase, blobDirName)
                    val copyBlob = sourceBlob.isDirectory && isStrictlyInsideSandbox(sourceBlob, canonicalDataPrefix) && isAbsentOrEmptyDir(targetBlob)
                    val estimatedBytes = measureDirectoryBytes(sourceLevelDb, canonicalDataPrefix) +
                        (if (copyBlob) measureDirectoryBytes(sourceBlob, canonicalDataPrefix) else 0L)
                    val usableBytes = dataDir.usableSpace.coerceAtLeast(0L)
                    val requiredBytes = estimatedBytes + MIN_MIRROR_FREE_BYTES
                    if (usableBytes < requiredBytes) {
                        throw InsufficientMirrorSpaceException(usableBytes, requiredBytes)
                    }

                    val created = ArrayList<File>(2)
                    var copiedBytes = totalCopiedBytes
                    val ok = runCatching {
                        val targetPreExisted = targetLevelDb.exists()
                        if (!targetIdbBase.exists()) targetIdbBase.mkdirs()
                        check(isStrictlyInsideSandbox(targetIdbBase, canonicalDataPrefix))
                        if (!targetPreExisted) {
                            check(targetLevelDb.mkdirs() || targetLevelDb.isDirectory)
                            created.add(targetLevelDb)
                        }
                        check(isStrictlyInsideSandbox(targetLevelDb, canonicalDataPrefix))
                        copiedBytes += copyDirectoryRecursive(sourceLevelDb, targetLevelDb, canonicalDataPrefix, copiedBytes)

                        if (copyBlob) {
                            val blobPreExisted = targetBlob.exists()
                            if (!blobPreExisted) {
                                check(targetBlob.mkdirs() || targetBlob.isDirectory)
                                created.add(targetBlob)
                            }
                            check(isStrictlyInsideSandbox(targetBlob, canonicalDataPrefix))
                            copiedBytes += copyDirectoryRecursive(sourceBlob, targetBlob, canonicalDataPrefix, copiedBytes)
                        }
                        true
                    }.getOrElse { err ->
                        if (err is InsufficientMirrorSpaceException) throw err
                        false
                    }

                    if (ok && created.isNotEmpty()) {
                        allCreated.addAll(created)
                        totalCopiedBytes = copiedBytes
                    } else {
                        for (dir in created) {
                            runCatching { if (isStrictlyInsideSandbox(dir, canonicalDataPrefix)) dir.deleteRecursively() }
                        }
                    }
                }
            }
        } catch (err: InsufficientMirrorSpaceException) {
            for (dir in allCreated) {
                runCatching { if (isStrictlyInsideSandbox(dir, canonicalDataPrefix)) dir.deleteRecursively() }
            }
            throw err
        }
        return if (allCreated.isNotEmpty()) MirrorLease(allCreated, canonicalDataPrefix) else null
    }

    private fun copyDirectoryRecursive(
        source: File,
        target: File,
        canonicalDataPrefix: String,
        initialBytes: Long,
    ): Long {
        check(isStrictlyInsideSandbox(source, canonicalDataPrefix))
        check(isStrictlyInsideSandbox(target, canonicalDataPrefix))
        val entries = source.listFiles() ?: throw IllegalStateException("Unreadable legacy IDB source directory")
        var total = initialBytes
        val buffer = ByteArray(64 * 1024)
        for (entry in entries) {
            if (entry.name == "LOCK") continue
            check(isStrictlyInsideSandbox(entry, canonicalDataPrefix))
            val dest = File(target, entry.name)
            if (entry.isDirectory) {
                check(dest.mkdirs() || dest.isDirectory)
                total = copyDirectoryRecursive(entry, dest, canonicalDataPrefix, total)
            } else if (entry.isFile) {
                FileInputStream(entry).use { input ->
                    FileOutputStream(dest).use { output ->
                        while (true) {
                            val read = input.read(buffer)
                            if (read <= 0) break
                            total += read
                            check(total <= MAX_MIRROR_BYTES) { "Legacy IDB mirror exceeds safety cap" }
                            output.write(buffer, 0, read)
                        }
                        runCatching { output.flush(); output.fd.sync() }
                    }
                }
            }
        }
        return total - initialBytes
    }
}
