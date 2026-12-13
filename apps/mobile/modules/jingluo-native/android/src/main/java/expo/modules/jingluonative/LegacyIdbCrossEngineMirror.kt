package expo.modules.jingluonative

import android.content.Context
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.URI
import java.util.Locale

/**
 * Ephemeral cross-engine IndexedDB mirror between Huawei System WebView (`app_hws_webview`) and
 * standard Android / HarmonyOS NEXT container AOSP WebView (`app_webview`).
 *
 * When a user migrates via Huawei Phone Clone from an EMUI / HarmonyOS 2-4 device (`app_hws_webview`)
 * into a HarmonyOS NEXT container or AOSP WebView runtime (`app_webview`) — or vice versa — the active
 * system `WebView(context)` only mounts its own engine root and returns `db-not-found` even though the
 * legacy LevelDB files are intact in the sibling WebView root.
 *
 * Safety invariants:
 *  1. Never mutates or deletes any file in the source WebView directory.
 *  2. Only mirrors into a target `<originToken>.indexeddb.leveldb` (and optional `.indexeddb.blob`)
 *     when that target directory does NOT already exist (or is completely empty).
 *  3. Skips transient `LOCK` files during copy so read-only open never inherits a stale lock.
 *  4. Every path is verified to remain strictly inside `dataDir.canonicalPath + File.separator`.
 *  5. `cleanup()` removes only the directories created by this mirror lease on teardown.
 */
internal object LegacyIdbCrossEngineMirror {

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

    private fun discoverCandidatePairs(dataDir: File, canonicalDataPrefix: String): List<Pair<String, String>> {
        val pairs = LinkedHashSet<Pair<String, String>>(ENGINE_PAIRS)
        val discoveredSources = LinkedHashSet<String>(LegacyIdbEvidence.ALL_PRIMARY_WEBVIEW_ROOTS)
        val siblings = runCatching { dataDir.listFiles() }.getOrNull().orEmpty()
        for (sibling in siblings) {
            if (!sibling.isDirectory || !isStrictlyInsideSandbox(sibling, canonicalDataPrefix)) continue
            val lower = sibling.name.lowercase(Locale.US)
            if (lower.startsWith("app_") && lower.contains("webview")) {
                discoveredSources.add(sibling.name)
            }
        }
        val activeTargets = LinkedHashSet<String>()
        activeTargets.add("app_webview")
        for (primaryRoot in LegacyIdbEvidence.ALL_PRIMARY_WEBVIEW_ROOTS) {
            val dir = File(dataDir, primaryRoot)
            if (dir.isDirectory && isStrictlyInsideSandbox(dir, canonicalDataPrefix)) {
                activeTargets.add(primaryRoot)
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

        for (subPath in subPathForLocation(locationId)) {
            for ((sourceRoot, targetRoot) in candidatePairs) {
                val sourceIdbBase = File(dataDir, "$sourceRoot/$subPath")
                val sourceLevelDb = File(sourceIdbBase, leveldbDirName)
                if (!hasRegularLevelDbFiles(sourceLevelDb, canonicalDataPrefix)) continue

                val targetIdbBase = File(dataDir, "$targetRoot/$subPath")
                val targetLevelDb = File(targetIdbBase, leveldbDirName)
                if (!isAbsentOrEmptyDir(targetLevelDb)) continue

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

                    val sourceBlob = File(sourceIdbBase, blobDirName)
                    val targetBlob = File(targetIdbBase, blobDirName)
                    if (sourceBlob.isDirectory && isStrictlyInsideSandbox(sourceBlob, canonicalDataPrefix) && isAbsentOrEmptyDir(targetBlob)) {
                        val blobPreExisted = targetBlob.exists()
                        if (!blobPreExisted) {
                            check(targetBlob.mkdirs() || targetBlob.isDirectory)
                            created.add(targetBlob)
                        }
                        check(isStrictlyInsideSandbox(targetBlob, canonicalDataPrefix))
                        copiedBytes += copyDirectoryRecursive(sourceBlob, targetBlob, canonicalDataPrefix, copiedBytes)
                    }
                    true
                }.getOrDefault(false)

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
