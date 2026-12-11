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

    fun collect(context: Context?): Map<String, Any?> {
        if (context == null) return mapOf("available" to false, "reason" to "no-react-context")
        val app = context.applicationContext ?: context
        val dataDir = try { File(app.applicationInfo.dataDir) } catch (_: Exception) {
            return mapOf("available" to false, "reason" to "data-dir-unavailable")
        }
        if (!dataDir.isDirectory) return mapOf("available" to false, "reason" to "data-dir-unavailable")
        val packageName = app.packageName
        val webviewDir = File(dataDir, "app_webview")
        val webviewExists: Boolean? = try {
            if (OsConstants.S_ISDIR(Os.lstat(webviewDir.path).st_mode)) true else null
        } catch (error: ErrnoException) {
            if (error.errno == OsConstants.ENOENT) false else null
        } catch (_: SecurityException) {
            null
        }
        val webviewLastModifiedMs = try {
            if (webviewExists == true) webviewDir.lastModified() else 0L
        } catch (_: SecurityException) {
            0L
        }

        val locations = mutableListOf<Map<String, Any?>>()
        locations += locationOf(LOCATION_APP_WEBVIEW_DEFAULT, File(dataDir, "app_webview/Default/IndexedDB"), dataDir)
        locations += locationOf(LOCATION_APP_WEBVIEW_ROOT, File(dataDir, "app_webview/IndexedDB"), dataDir)

        var siblingCount = 0
        val siblings = try { dataDir.listFiles() } catch (_: SecurityException) { null }
        if (siblings == null) {
            locations += uninspected(LOCATION_APP_WEBVIEW_PROCESS_SUFFIXED, "data-dir-unlistable")
        } else {
            for (sibling in siblings) {
                if (!sibling.name.startsWith("app_webview_")) continue
                if (siblingCount == MAX_SIBLING_DIRS) {
                    locations += uninspected(LOCATION_APP_WEBVIEW_PROCESS_SUFFIXED, "sibling-limit")
                    break
                }
                siblingCount += 1
                locations += locationOf(LOCATION_APP_WEBVIEW_PROCESS_SUFFIXED, File(sibling, "Default/IndexedDB"), dataDir)
                locations += locationOf(LOCATION_APP_WEBVIEW_PROCESS_SUFFIXED, File(sibling, "IndexedDB"), dataDir)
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

    private fun locationOf(locationId: String, dir: File, dataDir: File): Map<String, Any?> {
        val inside = try {
            dir.canonicalFile == File(dataDir.canonicalFile, dir.relativeTo(dataDir).path) &&
                dir.canonicalPath.startsWith(dataDir.canonicalPath + File.separator)
        } catch (_: Exception) {
            false
        }
        val stat = try {
            Os.lstat(dir.path)
        } catch (error: ErrnoException) {
            if (error.errno != OsConstants.ENOENT) return uninspected(locationId, "stat-failed")
            null
        } catch (_: SecurityException) {
            return uninspected(locationId, "stat-denied")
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
                if (child.canonicalFile != File(dir.canonicalFile, child.name)) return unreadableAt(locationId, dir, inside)
                child.listFiles()
            } catch (_: Exception) {
                null
            } ?: return unreadableAt(locationId, dir, inside)
            var leveldbFiles = 0
            var totalBytes = 0L
            for (file in files) {
                val fileStat = try { Os.lstat(file.path) } catch (_: Exception) { return unreadableAt(locationId, dir, inside) }
                if (OsConstants.S_ISLNK(fileStat.st_mode)) return unreadableAt(locationId, dir, inside)
                if (OsConstants.S_ISREG(fileStat.st_mode)) {
                    leveldbFiles += 1
                    totalBytes += fileStat.st_size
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
