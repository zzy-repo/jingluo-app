package expo.modules.jingluonative

import android.content.Context
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import java.io.File
import java.security.MessageDigest
import java.util.Locale

/** Read-only platform evidence collector for legacy browser storage; never mutates filesystem state. */
object LegacyIdbEvidence {

    const val LOCATION_APP_WEBVIEW_DEFAULT = "app-webview-default"
    const val LOCATION_APP_WEBVIEW_ROOT = "app-webview-root"
    const val LOCATION_APP_WEBVIEW_PROCESS_SUFFIXED = "app-webview-process-suffixed"
    private const val MAX_ENTRIES_PER_LOCATION = 32
    private const val MAX_SIBLING_DIRS = 8
    private const val MAX_DYNAMIC_PRIMARY_DIRS = 8

    // Default-process WebView roots across standard Android / GMS, Huawei System WebView, and Honor MagicOS WebView.
    private val PRIMARY_WEBVIEW_ROOTS = listOf("app_webview", "app_hws_webview")
    private val HONOR_PRIMARY_WEBVIEW_ROOTS = listOf("app_hihonor_webview", "app_honor_webview")
    internal val ALL_PRIMARY_WEBVIEW_ROOTS = PRIMARY_WEBVIEW_ROOTS + HONOR_PRIMARY_WEBVIEW_ROOTS
    internal val EXTRA_CUSTOM_WEBVIEW_DIRS = setOf("app_xwalkcore", "app_tbs", "app_ucmsdk")
    // Vendor-customized default-process WebView roots such as app_magic_webview, app_miui_webview, app_coloros_webview, app_vivo_webview.
    private val VENDOR_PRIMARY_WEBVIEW_REGEX = Regex("^app_[a-z0-9]+_webview$")

    internal fun isDynamicPrimaryWebViewDir(name: String): Boolean {
        if (name in ALL_PRIMARY_WEBVIEW_ROOTS) return false
        val lower = name.lowercase(Locale.US)
        return lower in EXTRA_CUSTOM_WEBVIEW_DIRS || VENDOR_PRIMARY_WEBVIEW_REGEX.matches(lower)
    }

    fun collect(context: Context?): Map<String, Any?> {
        if (context == null) return mapOf("available" to false, "reason" to "no-react-context")
        val app = context.applicationContext ?: context
        val dataDir = try { File(app.applicationInfo.dataDir) } catch (_: Exception) {
            return mapOf("available" to false, "reason" to "data-dir-unavailable")
        }
        if (!dataDir.isDirectory) return mapOf("available" to false, "reason" to "data-dir-unavailable")
        val canonicalDataPrefix = try { dataDir.canonicalPath + File.separator } catch (_: Exception) {
            return mapOf("available" to false, "reason" to "data-dir-unavailable")
        }
        val packageName = app.packageName

        val siblings = try { dataDir.listFiles() } catch (_: SecurityException) { null }
        val primaryRoots = LinkedHashSet<String>(ALL_PRIMARY_WEBVIEW_ROOTS)
        var dynamicPrimaryOverflow = false
        if (siblings != null) {
            var dynamicPrimaryCount = 0
            for (sibling in siblings) {
                if (!isDynamicPrimaryWebViewDir(sibling.name)) continue
                if (dynamicPrimaryCount == MAX_DYNAMIC_PRIMARY_DIRS) {
                    dynamicPrimaryOverflow = true
                    break
                }
                dynamicPrimaryCount += 1
                primaryRoots.add(sibling.name)
            }
        }

        var anyPrimaryExists = false
        var anyPrimaryUncertain = false
        var earliestPrimaryMtime = 0L
        for (rootName in primaryRoots) {
            val rootDir = File(dataDir, rootName)
            val rootIsDir: Boolean? = inspectDirectoryWithinSandbox(rootDir, canonicalDataPrefix)
            when (rootIsDir) {
                true -> {
                    anyPrimaryExists = true
                    val mtime = try { rootDir.lastModified() } catch (_: SecurityException) { 0L }
                    if (mtime > 0L && (earliestPrimaryMtime == 0L || mtime < earliestPrimaryMtime)) {
                        earliestPrimaryMtime = mtime
                    }
                }
                false -> Unit
                null -> anyPrimaryUncertain = true
            }
        }
        val webviewExists: Boolean? = when {
            anyPrimaryUncertain -> null
            anyPrimaryExists -> true
            else -> false
        }
        val webviewLastModifiedMs = if (webviewExists == true) earliestPrimaryMtime else 0L

        val locations = mutableListOf<Map<String, Any?>>()
        for (rootName in primaryRoots) {
            locations += locationOf(LOCATION_APP_WEBVIEW_DEFAULT, File(dataDir, "$rootName/Default/IndexedDB"), canonicalDataPrefix)
            locations += locationOf(LOCATION_APP_WEBVIEW_ROOT, File(dataDir, "$rootName/IndexedDB"), canonicalDataPrefix)
        }
        if (dynamicPrimaryOverflow) {
            locations += uninspected(LOCATION_APP_WEBVIEW_DEFAULT, "dynamic-primary-limit")
        }

        var siblingCount = 0
        if (siblings == null) {
            locations += uninspected(LOCATION_APP_WEBVIEW_PROCESS_SUFFIXED, "data-dir-unlistable")
        } else {
            for (sibling in siblings) {
                if (!isSecondaryWebViewDir(sibling.name)) continue
                if (siblingCount == MAX_SIBLING_DIRS) {
                    locations += uninspected(LOCATION_APP_WEBVIEW_PROCESS_SUFFIXED, "sibling-limit")
                    break
                }
                siblingCount += 1
                locations += locationOf(LOCATION_APP_WEBVIEW_PROCESS_SUFFIXED, File(sibling, "Default/IndexedDB"), canonicalDataPrefix)
                locations += locationOf(LOCATION_APP_WEBVIEW_PROCESS_SUFFIXED, File(sibling, "IndexedDB"), canonicalDataPrefix)
            }
            if (siblingCount == 0) locations += unreadableLayout(LOCATION_APP_WEBVIEW_PROCESS_SUFFIXED, "no-such-layout")
        }

        return mapOf(
            "available" to true,
            "reportsScanLimits" to true,
            "packageName" to packageName,
            "certSha256" to certSha256(app, packageName),
            "firstInstallTimeMs" to packageTimeMs(app, packageName, first = true),
            "lastUpdateTimeMs" to packageTimeMs(app, packageName, first = false),
            "appWebviewExists" to webviewExists,
            "appWebviewLastModifiedMs" to webviewLastModifiedMs,
            "locations" to locations
        )
    }

    private fun isInsideCanonicalDataDir(target: File, canonicalDataPrefix: String): Boolean = try {
        target.canonicalPath.startsWith(canonicalDataPrefix)
    } catch (_: Exception) {
        false
    }

    /**
     * Allow HarmonyOS NEXT / container intra-sandbox directory symlinks whose canonical target stays
     * strictly inside `dataDir`, while rejecting external symlinks as uncertain (`null`).
     */
    private fun inspectDirectoryWithinSandbox(target: File, canonicalDataPrefix: String): Boolean? = try {
        val lstat = Os.lstat(target.path)
        when {
            OsConstants.S_ISDIR(lstat.st_mode) -> if (isInsideCanonicalDataDir(target, canonicalDataPrefix)) true else null
            OsConstants.S_ISLNK(lstat.st_mode) -> {
                if (!isInsideCanonicalDataDir(target, canonicalDataPrefix)) {
                    null
                } else {
                    val resolved = Os.stat(target.path)
                    if (OsConstants.S_ISDIR(resolved.st_mode)) true else null
                }
            }
            else -> null
        }
    } catch (error: ErrnoException) {
        if (error.errno == OsConstants.ENOENT) false else null
    } catch (_: SecurityException) {
        null
    }

    private fun isSecondaryWebViewDir(name: String): Boolean {
        if (name in ALL_PRIMARY_WEBVIEW_ROOTS || isDynamicPrimaryWebViewDir(name)) return false
        val lower = name.lowercase(Locale.US)
        return lower.startsWith("app_webview_") ||
            lower.startsWith("app_hws_webview_") ||
            lower.startsWith("app_hihonor_webview_") ||
            lower.startsWith("app_honor_webview_") ||
            (lower.startsWith("app_") && lower.contains("webview"))
    }

    private fun locationOf(locationId: String, dir: File, canonicalDataPrefix: String): Map<String, Any?> {
        val inside = isInsideCanonicalDataDir(dir, canonicalDataPrefix)
        val rawStat = try {
            Os.lstat(dir.path)
        } catch (error: ErrnoException) {
            if (error.errno != OsConstants.ENOENT) return uninspected(locationId, "stat-failed")
            null
        } catch (_: SecurityException) {
            return uninspected(locationId, "stat-denied")
        }
        val stat = if (rawStat != null && OsConstants.S_ISLNK(rawStat.st_mode) && inside) {
            try {
                Os.stat(dir.path)
            } catch (error: ErrnoException) {
                if (error.errno != OsConstants.ENOENT) return uninspected(locationId, "stat-failed")
                null
            } catch (_: SecurityException) {
                return uninspected(locationId, "stat-denied")
            }
        } else {
            rawStat
        }
        val exists = stat != null
        val isDirectory = stat != null && OsConstants.S_ISDIR(stat.st_mode)
        if (!exists || !isDirectory || !inside) {
            return mapOf(
                "locationId" to locationId, "path" to dir.path, "insideOwnDataDir" to inside,
                "exists" to exists, "isDirectory" to isDirectory, "readable" to false, "idbDirs" to emptyList<Map<String, Any?>>()
            )
        }
        val children = try { dir.listFiles() } catch (_: Exception) { null } ?: return unreadableAt(locationId, dir, inside)
        if (children.size > MAX_ENTRIES_PER_LOCATION) return uninspected(locationId, "entry-limit")
        val entries = ArrayList<Map<String, Any?>>(children.size)
        for (child in children) {
            val files = try {
                if (!isInsideCanonicalDataDir(child, canonicalDataPrefix)) return unreadableAt(locationId, dir, inside)
                child.listFiles()
            } catch (_: Exception) {
                null
            } ?: return unreadableAt(locationId, dir, inside)
            var leveldbFiles = 0
            var totalBytes = 0L
            for (file in files) {
                val fileStat = try { Os.lstat(file.path) } catch (_: Exception) { return unreadableAt(locationId, dir, inside) }
                val effectiveStat = if (OsConstants.S_ISLNK(fileStat.st_mode)) {
                    if (!isInsideCanonicalDataDir(file, canonicalDataPrefix)) return unreadableAt(locationId, dir, inside)
                    try { Os.stat(file.path) } catch (_: Exception) { return unreadableAt(locationId, dir, inside) }
                } else {
                    fileStat
                }
                if (OsConstants.S_ISREG(effectiveStat.st_mode)) {
                    leveldbFiles += 1
                    totalBytes += effectiveStat.st_size
                }
            }
            entries.add(mapOf("name" to child.name, "leveldbFiles" to leveldbFiles, "totalBytes" to totalBytes))
        }
        return mapOf(
            "locationId" to locationId, "path" to dir.path, "insideOwnDataDir" to inside,
            "exists" to true, "isDirectory" to true, "readable" to true, "idbDirs" to entries
        )
    }

    private fun unreadableAt(locationId: String, dir: File, inside: Boolean): Map<String, Any?> = mapOf(
        "locationId" to locationId, "path" to dir.path, "insideOwnDataDir" to inside,
        "exists" to true, "isDirectory" to true, "readable" to false, "idbDirs" to emptyList<Map<String, Any?>>()
    )

    private fun unreadableLayout(locationId: String, reason: String): Map<String, Any?> = mapOf(
        "locationId" to locationId, "path" to "", "insideOwnDataDir" to true,
        "exists" to false, "isDirectory" to false, "readable" to false, "idbDirs" to emptyList<Map<String, Any?>>(), "detail" to reason
    )

    private fun uninspected(locationId: String, reason: String): Map<String, Any?> = mapOf(
        "locationId" to locationId, "path" to "", "insideOwnDataDir" to true,
        "exists" to true, "isDirectory" to true, "readable" to false, "inspected" to false,
        "idbDirs" to emptyList<Map<String, Any?>>(), "detail" to reason
    )

    private fun certSha256(context: Context, packageName: String): String = try {
        val manager = context.packageManager
        val info: PackageInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            manager.getPackageInfo(packageName, PackageManager.GET_SIGNING_CERTIFICATES)
        } else {
            @Suppress("DEPRECATION") manager.getPackageInfo(packageName, PackageManager.GET_SIGNATURES)
        }
        val signatures = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val signing = info.signingInfo ?: return ""
            if (signing.hasMultipleSigners()) signing.apkContentsSigners else signing.signingCertificateHistory
        } else {
            @Suppress("DEPRECATION") info.signatures
        }
        val first = signatures?.firstOrNull() ?: return ""
        val digest = MessageDigest.getInstance("SHA-256").digest(first.toByteArray())
        digest.joinToString("") { byte -> String.format(Locale.US, "%02x", byte) }
    } catch (_: Exception) {
        ""
    }

    private fun packageTimeMs(context: Context, packageName: String, first: Boolean): Long = try {
        val info = context.packageManager.getPackageInfo(packageName, 0)
        if (first) info.firstInstallTime else info.lastUpdateTime
    } catch (_: Exception) {
        0L
    }
}
