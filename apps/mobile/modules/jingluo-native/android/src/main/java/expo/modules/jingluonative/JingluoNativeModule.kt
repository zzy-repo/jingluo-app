package expo.modules.jingluonative

import android.app.Activity
import android.app.Application
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.database.DatabaseErrorHandler
import android.database.sqlite.SQLiteDatabase
import android.media.MediaDrm
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.provider.Settings
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.content.FileProvider
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.Locale
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Android native bridge (L1): device fingerprint (raw ANDROID_ID stays native),
 * Custom Tabs checkout + return event, verified APK update, pickers, and read-only legacy probes.
 */
class JingluoNativeModule : Module() {

    private companion object {
        val WIDEVINE_UUID: UUID = UUID.fromString("edef8ba9-79d6-4ace-a3c8-27dcd51d21ed")
        const val ANDROID_ID_PLACEHOLDER = "9774d56d682e549c"
        const val MAX_BYTES = 150L * 1024 * 1024
        const val PROGRESS_INTERVAL_MS = 100L
        const val VARIANT_KEY = "com.jingluo.native-module.ARTIFACT_VARIANT"
        const val PHOTO_PICKER_REQUEST_CODE = 51731
        const val FOLDER_PICKER_REQUEST_CODE = 51732
        const val PHOTO_PICKER_MULTI_REQUEST_CODE = 51733
        const val MAX_PICKED_IMAGE_BYTES = 20L * 1024 * 1024
        val HEIC_BRANDS = setOf("heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1")
        val IMAGE_MIME_BY_EXT = mapOf(
            "jpg" to "image/jpeg", "jpeg" to "image/jpeg", "png" to "image/png",
            "webp" to "image/webp", "gif" to "image/gif", "heic" to "image/heic",
            "heif" to "image/heic", "bmp" to "image/bmp", "avif" to "image/avif"
        )
    }

    private class Transfer(val id: String) {
        @Volatile var cancelled: Boolean = false
        @Volatile var connection: HttpURLConnection? = null
    }

    private data class VerifiedApkCredential(
        val canonicalPath: String, val length: Long, val lastModified: Long,
        val expectedSha256: String, val verifiedVersionCode: Long?,
    )

    private val active = AtomicReference<Transfer?>(null)
    private val installerBusy = AtomicBoolean(false)
    @Volatile private var checkoutReturnPending = false
    private val photoPickerPromise = AtomicReference<Promise?>(null)
    private val folderPickerPromise = AtomicReference<Promise?>(null)
    @Volatile private var lifecycleRegistered = false
    @Volatile private var verifiedApk: VerifiedApkCredential? = null

    override fun definition() = ModuleDefinition {
        Name("JingluoNative")

        Function("networkHint") {
            try {
                val manager = appContext.reactContext?.getSystemService(ConnectivityManager::class.java) ?: return@Function "unknown"
                val network = manager.activeNetwork ?: return@Function "offline"
                val caps = manager.getNetworkCapabilities(network) ?: return@Function "unknown"
                if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) "online" else "unknown"
            } catch (_: SecurityException) { "unknown" }
        }

        Events("onDownloadProgress", "onCheckoutReturn")
        OnCreate { registerCheckoutReturnWatcher() }

        AsyncFunction("deviceFingerprint") { deviceFingerprint() }
        AsyncFunction("checkoutOpen") { url: String -> checkoutOpen(url) }
        AsyncFunction("checkoutResolveLocation") { url: String -> resolveLocation(url) }
        AsyncFunction("appInstalled") { installed() }
        AsyncFunction("appDownload") { id: String, url: String, sha256: String, size: Double, versionCode: Double ->
            download(id, url, sha256, requiredLong(size, "size"), requiredLong(versionCode, "versionCode"))
        }
        AsyncFunction("appCancel") { id: String -> cancel(id) }
        AsyncFunction("appInstall") { sha256: String, size: Double, versionCode: Double ->
            install(sha256, requiredLong(size, "size"), requiredLong(versionCode, "versionCode"))
        }
        AsyncFunction("appVerifySignature") { url: String, sha256: String -> verifySignature(url, sha256) }

        AsyncFunction("photoPick") { promise: Promise ->
            launchPicker(promise, photoPickerPromise, "PHOTO_PICKER_BUSY", "照片选择器正在使用中", PHOTO_PICKER_REQUEST_CODE,
                onNullActivity = { promise.reject("PHOTO_PICKER_UNAVAILABLE", "当前没有可用的 Activity", null) },
                onMissing = { _, err -> promise.reject("PHOTO_PICKER_UNAVAILABLE", "系统没有可用的图片选择器", err) },
                onError = { _, err -> promise.reject("PHOTO_PICKER_UNAVAILABLE", "无法打开系统图片选择器", err) }) {
                try {
                    it.startActivityForResult(Intent("android.provider.action.PICK_IMAGES").apply { type = "image/*" }, PHOTO_PICKER_REQUEST_CODE)
                } catch (_: ActivityNotFoundException) {
                    it.startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT).apply { addCategory(Intent.CATEGORY_OPENABLE); type = "image/*" }, PHOTO_PICKER_REQUEST_CODE)
                }
            }
        }

        AsyncFunction("photoPickMultiple") { maxItems: Int, promise: Promise ->
            val requestedMax = maxItems.coerceIn(2, 20)
            launchPicker(promise, photoPickerPromise, "PHOTO_PICKER_BUSY", "照片选择器正在使用中", PHOTO_PICKER_MULTI_REQUEST_CODE,
                onNullActivity = { promise.reject("PHOTO_PICKER_UNAVAILABLE", "当前没有可用的 Activity", null) },
                onMissing = { _, err -> promise.reject("PHOTO_PICKER_UNAVAILABLE", "系统没有可用的图片选择器", err) },
                onError = { _, err -> promise.reject("PHOTO_PICKER_UNAVAILABLE", "无法打开系统图片选择器", err) }) {
                val systemMax = if (Build.VERSION.SDK_INT >= 33) {
                    runCatching { MediaStore.getPickImagesMaxLimit() }.getOrDefault(requestedMax)
                } else {
                    requestedMax
                }
                val effectiveMax = minOf(requestedMax, systemMax)
                try {
                    if (effectiveMax < 2) throw ActivityNotFoundException("PICK_IMAGES_MAX < 2")
                    it.startActivityForResult(Intent("android.provider.action.PICK_IMAGES").apply {
                        type = "image/*"
                        putExtra("android.provider.extra.PICK_IMAGES_MAX", effectiveMax)
                    }, PHOTO_PICKER_MULTI_REQUEST_CODE)
                } catch (_: ActivityNotFoundException) {
                    it.startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "image/*"
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    }, PHOTO_PICKER_MULTI_REQUEST_CODE)
                } catch (_: IllegalArgumentException) {
                    it.startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "image/*"
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    }, PHOTO_PICKER_MULTI_REQUEST_CODE)
                }
            }
        }

        AsyncFunction("attachmentFolderAccess") { request: Boolean, promise: Promise ->
            val activity = appContext.currentActivity
            if (activity == null) { promise.resolve("unavailable"); return@AsyncFunction }
            if (!request) { promise.resolve(if (AttachmentFolderAccess.current(activity) == null) "denied" else "granted"); return@AsyncFunction }
            launchPicker(promise, folderPickerPromise, "ATTACHMENT_PICKER_BUSY", "文件夹选择器正在使用中", FOLDER_PICKER_REQUEST_CODE,
                onNullActivity = { promise.resolve("unavailable") },
                onMissing = { p, _ -> p.resolve("unavailable") },
                onError = { p, err -> p.reject("ATTACHMENT_FOLDER_FAILED", "无法选择文件夹", err) }) {
                it.startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
                }, FOLDER_PICKER_REQUEST_CODE)
            }
        }

        AsyncFunction("attachmentLibraryList") { kind: String, offset: Int, limit: Int, parentId: String? ->
            AttachmentFolderAccess.list(checkNotNull(appContext.reactContext).applicationContext, kind, offset, limit, parentId)
        }

        AsyncFunction("attachmentLibrarySelect") { kind: String, id: String, maxBytes: Double, promise: Promise ->
            try {
                val context = checkNotNull(appContext.reactContext).applicationContext
                val uri = AttachmentFolderAccess.itemUri(context, kind, id)
                promise.resolve(copyPickedPhotoToCache(context, uri, imageOnly = kind == "photos", maxBytes = requiredLong(maxBytes, "maxBytes")))
            } catch (_: PickedImageTooLargeException) { promise.reject("ATTACHMENT_TOO_LARGE", "所选附件超过大小限制", null) }
            catch (error: Exception) { promise.reject("ATTACHMENT_READ_FAILED", "无法读取所选附件", error) }
        }

        OnActivityResult { activity, payload ->
            if (payload.requestCode == FOLDER_PICKER_REQUEST_CODE) {
                val promise = folderPickerPromise.getAndSet(null) ?: return@OnActivityResult
                try {
                    val uri = payload.data?.data
                    if (payload.resultCode == Activity.RESULT_OK && uri != null) AttachmentFolderAccess.remember(activity, uri)
                    promise.resolve(if (AttachmentFolderAccess.current(activity) == null) "denied" else "granted")
                } catch (error: Exception) { promise.reject("ATTACHMENT_FOLDER_FAILED", "无法保存文件夹授权", error) }
                return@OnActivityResult
            }
            if (payload.requestCode == PHOTO_PICKER_MULTI_REQUEST_CODE) {
                val promise = photoPickerPromise.getAndSet(null) ?: return@OnActivityResult
                if (payload.resultCode == Activity.RESULT_CANCELED) { promise.resolve(null); return@OnActivityResult }
                val result = payload.data
                val uris = LinkedHashSet<Uri>()
                result?.clipData?.let { clip ->
                    for (index in 0 until clip.itemCount) {
                        clip.getItemAt(index)?.uri?.let { uris.add(it) }
                    }
                }
                result?.data?.let { uris.add(it) }
                if (payload.resultCode != Activity.RESULT_OK || uris.isEmpty()) {
                    promise.reject("PHOTO_PICKER_INVALID_RESULT", "图片选择器未返回有效图片", null); return@OnActivityResult
                }
                val context = appContext.reactContext?.applicationContext ?: run {
                    promise.reject("PHOTO_PICKER_UNAVAILABLE", "当前没有可用的应用上下文", null); return@OnActivityResult
                }
                appContext.backgroundCoroutineScope.launch {
                    val copiedItems = ArrayList<Map<String, Any>>(uris.size)
                    try {
                        for (itemUri in uris) {
                            copiedItems.add(copyPickedPhotoToCache(context, itemUri))
                        }
                        promise.resolve(copiedItems)
                    } catch (error: Exception) {
                        for (item in copiedItems) {
                            val fileUri = item["uri"] as? String ?: continue
                            runCatching { Uri.parse(fileUri).path?.let { File(it).delete() } }
                        }
                        when (error) {
                            is PickedImageTooLargeException -> promise.reject("PHOTO_PICKER_TOO_LARGE", "所选图片超过 20 MiB", null)
                            else -> promise.reject("PHOTO_PICKER_READ_FAILED", "无法读取所选图片", error)
                        }
                    }
                }
                return@OnActivityResult
            }
            if (payload.requestCode != PHOTO_PICKER_REQUEST_CODE) return@OnActivityResult
            val promise = photoPickerPromise.getAndSet(null) ?: return@OnActivityResult
            if (payload.resultCode == Activity.RESULT_CANCELED) { promise.resolve(null); return@OnActivityResult }
            val result = payload.data
            val uri = result?.data ?: result?.clipData?.let { if (it.itemCount == 1) it.getItemAt(0).uri else null }
            if (payload.resultCode != Activity.RESULT_OK || uri == null) {
                promise.reject("PHOTO_PICKER_INVALID_RESULT", "图片选择器未返回有效图片", null); return@OnActivityResult
            }
            val context = appContext.reactContext?.applicationContext ?: run {
                promise.reject("PHOTO_PICKER_UNAVAILABLE", "当前没有可用的应用上下文", null); return@OnActivityResult
            }
            appContext.backgroundCoroutineScope.launch {
                try { promise.resolve(copyPickedPhotoToCache(context, uri)) }
                catch (_: PickedImageTooLargeException) { promise.reject("PHOTO_PICKER_TOO_LARGE", "所选图片超过 20 MiB", null) }
                catch (error: Exception) { promise.reject("PHOTO_PICKER_READ_FAILED", "无法读取所选图片", error) }
            }
        }

        AsyncFunction("legacyIdbEvidence") { LegacyIdbEvidence.collect(appContext.reactContext?.applicationContext) }
        AsyncFunction("legacyIdbRead") { options: Map<String, Any?>, promise: Promise ->
            LegacyIdbWebViewReader.read(appContext.reactContext?.applicationContext, { appContext.currentActivity }, options) { promise.resolve(it) }
        }
        AsyncFunction("legacyIdbSpoolBytes") { LegacyIdbWebViewReader.stagedSpoolBytes() }
        AsyncFunction("legacyIdbPullFrame") { handle: String, seq: Int -> LegacyIdbWebViewReader.pullStagedFrame(handle, seq) }
        AsyncFunction("legacyIdbReleaseFrames") { handle: String -> LegacyIdbWebViewReader.releaseStagedFrames(handle) }

        // #209: read-only verification of the production startup target; Android's default handler may delete on read-only open.
        AsyncFunction("inspectMainDatabase") { path: String, schemaVersion: Int ->
            val file = File(path)
            require(file.isAbsolute && file.name == "jingluo-main.db")
            LegacyBackupPublication.checkpointOrphanWalIfPresent(file)
            val flags = SQLiteDatabase.OPEN_READONLY or SQLiteDatabase.NO_LOCALIZED_COLLATORS
            SQLiteDatabase.openDatabase(path, null, flags, DatabaseErrorHandler { _ -> }).use { db ->
                db.rawQuery("PRAGMA quick_check(1)", null).use { c -> check(c.moveToFirst() && c.getString(0) == "ok" && !c.moveToNext()) }
                db.rawQuery("PRAGMA user_version", null).use { c -> check(c.moveToFirst() && c.getInt(0) == schemaVersion) }
                db.rawQuery("SELECT count(id), count(payload) FROM sessions", null).use { c -> check(c.moveToFirst()); c.getInt(0) }
            }
        }

        AsyncFunction("inspectBackupRestoreTarget") { path: String, version: Int -> LegacyBackupPublication.inspect(requireContext(), path, version) }
        AsyncFunction("createBackupRestoreStage") { path: String -> LegacyBackupPublication.create(requireContext(), path) }
        AsyncFunction("publishBackupRestoreStage") { path: String, stage: String, version: Int -> LegacyBackupPublication.publish(requireContext(), path, stage, version) }
        AsyncFunction("discardBackupRestoreStage") { path: String, stage: String -> LegacyBackupPublication.discard(requireContext(), path, stage) }
        AsyncFunction("legacyFilesDir") { requireContext().filesDir.absolutePath }
        AsyncFunction("legacyUsableSpaceBytes") {
            val dir = appContext.reactContext?.applicationContext?.filesDir ?: requireContext().filesDir
            val usable = dir.usableSpace
            if (usable >= 0L) usable.toDouble() else null
        }
        AsyncFunction("legacyBackupList") { filesDir: String -> LegacyBackupArchiveReader.list(filesDir) }
        AsyncFunction("legacyBackupRead") { filesDir: String, name: String -> LegacyBackupArchiveReader.read(filesDir, name) }
        AsyncFunction("legacyBackupReadChunk") { filesDir: String, name: String, offset: Double, length: Int ->
            LegacyBackupArchiveReader.readChunk(filesDir, name, nonNegativeLong(offset, "offset"), length)
        }
        AsyncFunction("legacyBackupExportToCache") { filesDir: String, name: String ->
            exportLegacyBackupToCache(filesDir, name)
        }
        AsyncFunction("legacyBackupSha256") { filesDir: String, name: String -> LegacyBackupArchiveReader.sha256(filesDir, name) }

        // Native streaming backup archive engine (Dispatchers.IO, JBK1 v3 wire-compatible)
        AsyncFunction("backupArchiveOpenWriter") { logicalPath: String, keySpecJson: String?, promise: Promise ->
            val context = appContext.reactContext?.applicationContext ?: run {
                promise.reject("NO_CONTEXT", "NO_CONTEXT", null); return@AsyncFunction
            }
            appContext.backgroundCoroutineScope.launch(Dispatchers.IO) {
                try {
                    promise.resolve(NativeBackupArchiveEngine.openWriter(context, logicalPath, keySpecJson))
                } catch (err: Exception) {
                    promise.reject("BACKUP_WRITER_OPEN_FAILED", err.message ?: err.javaClass.simpleName, err)
                }
            }
        }
        AsyncFunction("backupArchiveAddTextEntry") { handle: String, entryName: String, text: String, storeOnly: Boolean, promise: Promise ->
            appContext.backgroundCoroutineScope.launch(Dispatchers.IO) {
                try {
                    promise.resolve(NativeBackupArchiveEngine.addTextEntry(handle, entryName, text, storeOnly))
                } catch (err: Exception) {
                    promise.reject("BACKUP_WRITE_ENTRY_FAILED", err.message ?: err.javaClass.simpleName, err)
                }
            }
        }
        AsyncFunction("backupArchiveAddBinaryEntry") { handle: String, entryName: String, bytes: ByteArray, storeOnly: Boolean, promise: Promise ->
            appContext.backgroundCoroutineScope.launch(Dispatchers.IO) {
                try {
                    promise.resolve(NativeBackupArchiveEngine.addBinaryEntry(handle, entryName, bytes, storeOnly))
                } catch (err: Exception) {
                    promise.reject("BACKUP_WRITE_ENTRY_FAILED", err.message ?: err.javaClass.simpleName, err)
                }
            }
        }
        AsyncFunction("backupArchiveFinalizeWriter") { handle: String, promise: Promise ->
            appContext.backgroundCoroutineScope.launch(Dispatchers.IO) {
                try {
                    promise.resolve(NativeBackupArchiveEngine.finalizeWriter(handle))
                } catch (err: Exception) {
                    promise.reject("BACKUP_FINALIZE_FAILED", err.message ?: err.javaClass.simpleName, err)
                }
            }
        }
        AsyncFunction("backupArchiveDiscardWriter") { handle: String, promise: Promise ->
            appContext.backgroundCoroutineScope.launch(Dispatchers.IO) {
                try {
                    promise.resolve(NativeBackupArchiveEngine.discardWriter(handle))
                } catch (err: Exception) {
                    promise.reject("BACKUP_DISCARD_FAILED", err.message ?: err.javaClass.simpleName, err)
                }
            }
        }
        AsyncFunction("backupArchiveVerify") { logicalPath: String, expectedBytes: Double, expectedSha256: String, expectedEntriesJson: String, label: String, keySpecJson: String?, promise: Promise ->
            val context = appContext.reactContext?.applicationContext ?: run {
                promise.reject("NO_CONTEXT", "NO_CONTEXT", null); return@AsyncFunction
            }
            appContext.backgroundCoroutineScope.launch(Dispatchers.IO) {
                try {
                    promise.resolve(
                        NativeBackupArchiveEngine.verifyArchive(
                            context = context,
                            logicalPath = logicalPath,
                            expectedBytes = nonNegativeLong(expectedBytes, "expectedBytes"),
                            expectedSha256 = expectedSha256,
                            expectedEntriesJson = expectedEntriesJson,
                            label = label,
                            keySpecJson = keySpecJson,
                        ),
                    )
                } catch (err: Exception) {
                    promise.reject("BACKUP_VERIFY_FAILED", err.message ?: err.javaClass.simpleName, err)
                }
            }
        }
        AsyncFunction("backupArchiveHashFile") { logicalPath: String, promise: Promise ->
            val context = appContext.reactContext?.applicationContext ?: run {
                promise.reject("NO_CONTEXT", "NO_CONTEXT", null); return@AsyncFunction
            }
            appContext.backgroundCoroutineScope.launch(Dispatchers.IO) {
                try {
                    promise.resolve(NativeBackupArchiveEngine.hashFile(context, logicalPath))
                } catch (err: Exception) {
                    promise.reject("BACKUP_HASH_FAILED", err.message ?: err.javaClass.simpleName, err)
                }
            }
        }
    }

    private fun launchPicker(
        promise: Promise, slot: AtomicReference<Promise?>, busyCode: String, busyMsg: String,
        @Suppress("UNUSED_PARAMETER") requestCode: Int,
        onNullActivity: () -> Unit, onMissing: (Promise, Exception) -> Unit, onError: (Promise, Exception) -> Unit,
        starter: (Activity) -> Unit
    ) {
        if (!slot.compareAndSet(null, promise)) { promise.reject(busyCode, busyMsg, null); return }
        val activity = appContext.currentActivity
        if (activity == null) { slot.compareAndSet(promise, null); onNullActivity(); return }
        activity.runOnUiThread {
            try { starter(activity) }
            catch (err: ActivityNotFoundException) { slot.compareAndSet(promise, null); onMissing(promise, err) }
            catch (err: Exception) { slot.compareAndSet(promise, null); onError(promise, err) }
        }
    }

    private fun requireContext(): Context = appContext.reactContext ?: throw IllegalStateException("NO_CONTEXT")

    /** Exact legacy fingerprint formula: sha256(ANDROID_ID.trim().lowercase(US) + packageName). */
    private fun deviceFingerprint(): Map<String, Any> {
        val context = requireContext()
        val raw = runCatching { Settings.Secure.getString(context.contentResolver, Settings.Secure.ANDROID_ID) }.getOrNull()
        val androidId = raw?.trim()?.lowercase(Locale.US) ?: ""
        if (androidId.isEmpty()) return mapOf("available" to false, "reason" to "android_id_missing")
        if (ANDROID_ID_PLACEHOLDER == androidId) return mapOf("available" to false, "reason" to "android_id_placeholder")
        return try {
            mapOf(
                "available" to true, "deviceFp" to sha256Hex(androidId + context.packageName),
                "strength" to if (hasWidevineDeviceId()) "strong" else "base",
                "source" to "Settings.Secure.ANDROID_ID+PackageManager"
            )
        } catch (_: Exception) { mapOf("available" to false, "reason" to "hash_failed") }
    }

    private fun sha256Hex(text: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8))
        return buildString(digest.size * 2) {
            for (value in digest) {
                val u = value.toInt() and 0xFF
                append(Character.forDigit(u ushr 4, 16)); append(Character.forDigit(u and 0x0F, 16))
            }
        }
    }

    private fun hasWidevineDeviceId(): Boolean {
        var drm: MediaDrm? = null
        return try {
            drm = MediaDrm(WIDEVINE_UUID)
            drm.getPropertyByteArray(MediaDrm.PROPERTY_DEVICE_UNIQUE_ID).isNotEmpty()
        } catch (_: Exception) { false } finally {
            runCatching { if (Build.VERSION.SDK_INT >= 28) drm?.close() else @Suppress("DEPRECATION") drm?.release() }
        }
    }

    private fun checkoutOpen(url: String): Map<String, Any> {
        if (!url.startsWith("https://")) throw IllegalStateException("checkout-url-must-be-https")
        val context = requireContext()
        val uri = Uri.parse(url)
        checkoutReturnPending = true
        try {
            val customTabs = resolveCustomTabsPackage(context, uri)
            if (customTabs != null) {
                val intent = CustomTabsIntent.Builder().setShowTitle(true).build().intent.apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK); `package` = customTabs; data = uri
                }
                try { context.startActivity(intent); return mapOf("opened" to true) }
                catch (_: ActivityNotFoundException) {} catch (_: SecurityException) {}
            }
            context.startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: Exception) {
            checkoutReturnPending = false
            throw IllegalStateException("no-browser-available")
        }
        return mapOf("opened" to true)
    }

    private fun resolveCustomTabsPackage(context: Context, uri: Uri): String? = runCatching {
        val probe = Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)
        val providers = context.packageManager.queryIntentServices(Intent("android.support.customtabs.action.CustomTabsService"), PackageManager.MATCH_DEFAULT_ONLY)
            .mapNotNull { it.serviceInfo?.packageName }.toSet()
        context.packageManager.queryIntentActivities(probe, PackageManager.MATCH_DEFAULT_ONLY)
            .mapNotNull { it.activityInfo?.packageName }.firstOrNull { it in providers }
    }.getOrNull()

    private fun resolveLocation(url: String): Map<String, Any> {
        if (!url.startsWith("https://") && !url.startsWith("http://")) throw IllegalStateException("invalid-url")
        var connection: HttpURLConnection? = null
        return try {
            connection = (URL(url).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"; instanceFollowRedirects = false; connectTimeout = 10000; readTimeout = 10000
                setRequestProperty("Accept", "text/html")
            }
            mapOf("status" to connection.responseCode, "location" to (connection.headerFields["Location"]?.firstOrNull() ?: ""))
        } catch (_: Exception) { throw IllegalStateException("location-unavailable") } finally { connection?.disconnect() }
    }

    private fun registerCheckoutReturnWatcher() {
        if (lifecycleRegistered) return
        val application = appContext.reactContext?.applicationContext as? Application ?: return
        application.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
            override fun onActivityResumed(activity: Activity) {
                if (checkoutReturnPending) { checkoutReturnPending = false; sendEvent("onCheckoutReturn", emptyMap<String, Any>()) }
            }
            override fun onActivityCreated(a: Activity, s: Bundle?) = Unit
            override fun onActivityStarted(a: Activity) = Unit
            override fun onActivityPaused(a: Activity) = Unit
            override fun onActivityStopped(a: Activity) = Unit
            override fun onActivitySaveInstanceState(a: Activity, o: Bundle) = Unit
            override fun onActivityDestroyed(a: Activity) = Unit
        })
        lifecycleRegistered = true
    }

    private fun installed(): Map<String, Any> {
        val context = requireContext()
        val manager = context.packageManager
        val info = try { manager.getPackageInfo(context.packageName, 0) } catch (_: Exception) { throw IllegalStateException("INSTALLED_VERSION") }
        val appInfo = runCatching { manager.getApplicationInfo(context.packageName, PackageManager.GET_META_DATA) }.getOrNull()
        return mapOf("version" to (info.versionName ?: ""), "versionCode" to code(info).toDouble(), "artifactVariant" to artifactVariantOf(appInfo?.metaData, context.packageName))
    }

    private fun artifactVariantOf(metaData: Bundle?, packageName: String): String =
        metaData?.getString(VARIANT_KEY, null)?.takeIf { it.isNotEmpty() }
            ?: metaData?.getString("$packageName.ARTIFACT_VARIANT", null)?.takeIf { it.isNotEmpty() }
            ?: "unknown"

    private fun code(info: PackageInfo): Long =
        if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else @Suppress("DEPRECATION") info.versionCode.toLong()

    private fun cache(hash: String): File {
        if (!hash.matches(Regex("[a-f0-9]{64}"))) throw IllegalStateException("INVALID_HASH")
        val directory = File(requireContext().cacheDir, "updates")
        if (!directory.isDirectory && !directory.mkdirs()) throw IllegalStateException("CACHE_DIRECTORY")
        return File(directory, "$hash.apk")
    }

    private fun partCache(hash: String, versionCode: Long?): File {
        val target = cache(hash)
        val prefix = if (versionCode != null) "v$versionCode-${hash.take(16)}" else "verify-${hash.take(16)}"
        return File(target.parentFile, "$prefix.part")
    }

    private fun computeFileSha256(file: File, transfer: Transfer?): String {
        val fileLength = file.length()
        if (transfer != null && fileLength > 0L) {
            val capped = (fileLength * UpdateEndpointPolicy.VERIFY_HASH_START).toLong().coerceAtMost((fileLength - 1L).coerceAtLeast(0L))
            reportProgress(transfer.id, capped, fileLength, UpdateEndpointPolicy.PHASE_VERIFYING, UpdateEndpointPolicy.VERIFY_HASH_START)
        }
        val digest = MessageDigest.getInstance("SHA-256")
        var hashed = 0L
        var lastEvent = 0L
        FileInputStream(file).use { input ->
            val bytes = ByteArray(32768)
            while (true) {
                val count = input.read(bytes)
                if (count == -1) break
                if (transfer != null && transfer.cancelled) throw IllegalStateException("CANCELLED")
                digest.update(bytes, 0, count)
                hashed += count
                if (transfer != null && fileLength > 0L && hashed < fileLength) {
                    val now = SystemClock.elapsedRealtime()
                    if (now - lastEvent >= PROGRESS_INTERVAL_MS) {
                        val progress = UpdateEndpointPolicy.verifyingHashProgress(hashed, fileLength)
                        val mappedBytes = (fileLength * progress).toLong().coerceAtMost((fileLength - 1L).coerceAtLeast(0L))
                        reportProgress(transfer.id, mappedBytes, fileLength, UpdateEndpointPolicy.PHASE_VERIFYING, progress)
                        lastEvent = now
                    }
                }
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it.toInt() and 255) }
    }

    private fun verifyApkPackageAndSignatures(file: File, expectedVersionCode: Long?) {
        val context = requireContext()
        val manager = context.packageManager
        val flags = PackageManager.GET_META_DATA or
            (if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else @Suppress("DEPRECATION") PackageManager.GET_SIGNATURES)
        val apk = manager.getPackageArchiveInfo(file.absolutePath, flags) ?: throw IllegalStateException("PACKAGE_MISMATCH")
        val current = manager.getPackageInfo(context.packageName, flags)
        if (current.packageName != apk.packageName) throw IllegalStateException("PACKAGE_MISMATCH")
        if (expectedVersionCode != null) {
            val installedVariant = artifactVariantOf(current.applicationInfo?.metaData, current.packageName)
            val apkVariant = artifactVariantOf(apk.applicationInfo?.metaData, apk.packageName)
            if ((installedVariant != "internal" && installedVariant != "standard") || installedVariant != apkVariant) throw IllegalStateException("VARIANT_MISMATCH")
            if (code(apk) != expectedVersionCode || code(apk) <= code(current)) throw IllegalStateException("VERSION_MISMATCH")
        }
        val expected = if (Build.VERSION.SDK_INT >= 28) current.signingInfo?.apkContentsSigners?.toList().orEmpty() else @Suppress("DEPRECATION") current.signatures?.toList().orEmpty()
        val actual = if (Build.VERSION.SDK_INT >= 28) apk.signingInfo?.apkContentsSigners?.toList().orEmpty() else @Suppress("DEPRECATION") apk.signatures?.toList().orEmpty()
        if (expected.isEmpty() || expected.size != actual.size || !expected.containsAll(actual)) throw IllegalStateException("SIGNATURE_MISMATCH")
    }

    private fun matchesCredential(file: File, hash: String): VerifiedApkCredential? {
        val cred = verifiedApk ?: return null
        val mtime = file.lastModified()
        val path = runCatching { file.canonicalPath }.getOrNull() ?: return null
        return if (mtime > 0L && cred.canonicalPath == path && cred.length == file.length() && cred.lastModified == mtime && cred.expectedSha256 == hash) cred else null
    }

    private fun recordCredential(file: File, hash: String, versionCode: Long?) {
        val mtime = file.lastModified()
        val path = runCatching { file.canonicalPath }.getOrNull() ?: return
        if (mtime > 0L) verifiedApk = VerifiedApkCredential(path, file.length(), mtime, hash, versionCode)
    }

    private fun verifyDigest(file: File, hash: String, transfer: Transfer?) {
        val hex = computeFileSha256(file, transfer)
        if (!MessageDigest.isEqual(hex.toByteArray(Charsets.US_ASCII), hash.toByteArray(Charsets.US_ASCII))) throw IllegalStateException("HASH_MISMATCH")
    }

    private fun verify(file: File, hash: String, size: Long, versionCode: Long, transfer: Transfer?) {
        if (size <= 0 || size > MAX_BYTES || file.length() != size) throw IllegalStateException("SIZE_MISMATCH")
        val cred = matchesCredential(file, hash)
        if (cred == null) {
            verifiedApk = null
            verifyDigest(file, hash, transfer)
            verifyApkPackageAndSignatures(file, versionCode)
            recordCredential(file, hash, versionCode)
        } else if (cred.verifiedVersionCode != versionCode) {
            verifyApkPackageAndSignatures(file, versionCode)
            recordCredential(file, hash, versionCode)
        }
        if (transfer != null && size > 0L) {
            val almostDone = (size * UpdateEndpointPolicy.VERIFY_CERT_DONE).toLong().coerceAtMost((size - 1L).coerceAtLeast(0L))
            reportProgress(transfer.id, almostDone, size, UpdateEndpointPolicy.PHASE_VERIFYING, UpdateEndpointPolicy.VERIFY_CERT_DONE)
        }
    }

    private fun reportProgress(id: String, received: Long, total: Long, phase: String = UpdateEndpointPolicy.PHASE_DOWNLOADING, progress: Double = UpdateEndpointPolicy.downloadProgress(received, total)) {
        sendEvent("onDownloadProgress", mapOf("id" to id, "received" to received.toDouble(), "total" to total.toDouble(), "phase" to phase, "progress" to progress))
    }

    private fun download(id: String, url: String, hash: String, size: Long, versionCode: Long): Map<String, Any> {
        if (id.isEmpty() || id.length > 100) throw IllegalStateException("INVALID_ID")
        if (size <= 0L || size > MAX_BYTES) throw IllegalStateException("INVALID_SIZE")
        val transfer = Transfer(id)
        if (!active.compareAndSet(null, transfer)) throw IllegalStateException("BUSY")
        val partFile = partCache(hash, versionCode)
        try {
            val target = cache(hash)
            if (target.exists()) {
                try {
                    verify(target, hash, size, versionCode, transfer)
                    if (transfer.cancelled) throw IllegalStateException("CANCELLED")
                    partFile.delete()
                    reportProgress(id, size, size, UpdateEndpointPolicy.PHASE_READY, UpdateEndpointPolicy.READY_PROGRESS)
                    return mapOf("cached" to true, "sha256" to hash)
                } catch (invalid: Exception) {
                    verifiedApk = null
                    if (transfer.cancelled) throw invalid
                    if (!target.delete()) throw IllegalStateException("CACHE_CLEANUP")
                }
            }
            if (partFile.exists() && partFile.length() == size) {
                try {
                    verify(partFile, hash, size, versionCode, transfer)
                    if (transfer.cancelled) throw IllegalStateException("CANCELLED")
                    if (!partFile.renameTo(target)) {
                        partFile.delete()
                        throw IllegalStateException("CACHE_RENAME")
                    }
                    recordCredential(target, hash, versionCode)
                    reportProgress(id, size, size, UpdateEndpointPolicy.PHASE_READY, UpdateEndpointPolicy.READY_PROGRESS)
                    return mapOf("cached" to false, "sha256" to hash)
                } catch (invalid: Exception) {
                    verifiedApk = null
                    if (transfer.cancelled) throw invalid
                    partFile.delete()
                }
            }
            fetchToCache(url, hash, size, versionCode, transfer)
            try {
                verify(partFile, hash, size, versionCode, transfer)
            } catch (invalid: Exception) {
                verifiedApk = null
                if (!transfer.cancelled) partFile.delete()
                throw invalid
            }
            if (transfer.cancelled) throw IllegalStateException("CANCELLED")
            if (!partFile.renameTo(target)) {
                partFile.delete()
                throw IllegalStateException("CACHE_RENAME")
            }
            recordCredential(target, hash, versionCode)
            reportProgress(id, size, size, UpdateEndpointPolicy.PHASE_READY, UpdateEndpointPolicy.READY_PROGRESS)
            return mapOf("cached" to false, "sha256" to hash)
        } finally {
            transfer.connection?.disconnect()
            active.compareAndSet(transfer, null)
        }
    }

    private fun openDownloadConnection(parsed: URL, transfer: Transfer, rangeStart: Long?): HttpURLConnection =
        (parsed.openConnection() as HttpURLConnection).apply {
            transfer.connection = this
            instanceFollowRedirects = false
            connectTimeout = 15000
            readTimeout = 15000
            setRequestProperty("Accept-Encoding", "identity")
            if (rangeStart != null && rangeStart > 0L) {
                setRequestProperty("Range", "bytes=$rangeStart-")
            }
        }

    private fun validateContentRange(connection: HttpURLConnection, expectedStart: Long, expectedSize: Long?) {
        val header = connection.getHeaderField("Content-Range")?.trim() ?: return
        val match = Regex("^bytes\\s+(\\d+)-(\\d+)/(\\d+|\\*)$", RegexOption.IGNORE_CASE).find(header)
            ?: throw IllegalStateException("SIZE_MISMATCH")
        val start = match.groupValues[1].toLongOrNull() ?: throw IllegalStateException("SIZE_MISMATCH")
        val total = match.groupValues[3].toLongOrNull()
        if (start != expectedStart || (expectedSize != null && total != null && total != expectedSize)) {
            throw IllegalStateException("SIZE_MISMATCH")
        }
    }

    private fun fetchToCache(url: String, hash: String, size: Long?, versionCode: Long?, transfer: Transfer): File {
        val parsed = try { URL(url) } catch (_: Exception) { throw IllegalStateException("INVALID_URL") }
        if (!UpdateEndpointPolicy.allowsDownloadUrl(parsed)) throw IllegalStateException("INVALID_URL")
        val partFile = partCache(hash, versionCode)
        var existingBytes = if (size != null && partFile.exists()) partFile.length() else 0L
        if (size != null && (existingBytes < 0L || existingBytes >= size)) {
            partFile.delete()
            existingBytes = 0L
        }
        var connection = openDownloadConnection(parsed, transfer, if (existingBytes > 0L) existingBytes else null)
        if (transfer.cancelled) throw IllegalStateException("CANCELLED")
        var code = connection.responseCode
        if (code == 416 && existingBytes > 0L) {
            connection.disconnect()
            partFile.delete()
            existingBytes = 0L
            connection = openDownloadConnection(parsed, transfer, null)
            if (transfer.cancelled) throw IllegalStateException("CANCELLED")
            code = connection.responseCode
        }
        val append = code == HttpURLConnection.HTTP_PARTIAL && existingBytes > 0L
        if (!append && code != HttpURLConnection.HTTP_OK) {
            throw IllegalStateException("DOWNLOAD_HTTP")
        }
        val declared = connection.contentLengthLong
        if (append) {
            try {
                validateContentRange(connection, existingBytes, size)
                if (size != null && declared >= 0L && existingBytes + declared != size) {
                    throw IllegalStateException("SIZE_MISMATCH")
                }
            } catch (error: Exception) {
                partFile.delete()
                throw error
            }
        } else {
            if (existingBytes > 0L) {
                partFile.delete()
                existingBytes = 0L
            }
            if (size != null && declared >= 0L && declared != size) {
                partFile.delete()
                throw IllegalStateException("SIZE_MISMATCH")
            }
        }
        val total = size ?: if (append && declared >= 0L) existingBytes + declared else declared
        var received = if (append) existingBytes else 0L
        var lastEvent = 0L
        if (append && total > 0L && received < total) {
            reportProgress(transfer.id, received, total, UpdateEndpointPolicy.PHASE_DOWNLOADING, UpdateEndpointPolicy.downloadProgress(received, total))
            lastEvent = SystemClock.elapsedRealtime()
        }
        connection.inputStream.use { input ->
            FileOutputStream(partFile, append).use { output ->
                val buffer = ByteArray(32768)
                try {
                    while (true) {
                        val count = input.read(buffer)
                        if (count == -1) break
                        if (transfer.cancelled) throw IllegalStateException("CANCELLED")
                        received += count
                        if (size != null && received > size) {
                            partFile.delete()
                            throw IllegalStateException("SIZE_MISMATCH")
                        }
                        if (received > MAX_BYTES) {
                            partFile.delete()
                            throw IllegalStateException("INVALID_SIZE")
                        }
                        output.write(buffer, 0, count)
                        val now = SystemClock.elapsedRealtime()
                        if (now - lastEvent >= PROGRESS_INTERVAL_MS) {
                            if (total > 0 && received < total) {
                                reportProgress(transfer.id, received, total, UpdateEndpointPolicy.PHASE_DOWNLOADING, UpdateEndpointPolicy.downloadProgress(received, total))
                                lastEvent = now
                            } else if (total <= 0) {
                                reportProgress(transfer.id, received, -1L, UpdateEndpointPolicy.PHASE_DOWNLOADING, -1.0)
                                lastEvent = now
                            }
                        }
                    }
                } finally {
                    runCatching { output.flush(); output.fd.sync() }
                }
            }
        }
        return partFile
    }

    private fun cancel(id: String): Boolean {
        val transfer = active.get()
        if (transfer != null && transfer.id == id) { transfer.cancelled = true; transfer.connection?.disconnect() }
        return true
    }

    private fun install(hash: String, size: Long, versionCode: Long): Map<String, Any> {
        if (!installerBusy.compareAndSet(false, true)) throw IllegalStateException("BUSY")
        try {
            val context = requireContext()
            val file = cache(hash)
            verify(file, hash, size, versionCode, null)
            if (Build.VERSION.SDK_INT >= 26 && !context.packageManager.canRequestPackageInstalls()) {
                val settings = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + context.packageName)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                try { context.startActivity(settings) } catch (_: Exception) { throw IllegalStateException("INSTALL_FAILED") }
                return mapOf("status" to "permission-required")
            }
            val uri = FileProvider.getUriForFile(context, context.packageName + ".fileprovider", file)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            try { context.startActivity(intent) } catch (_: Exception) { throw IllegalStateException("INSTALL_FAILED") }
            return mapOf("status" to "installer-opened")
        } finally { installerBusy.set(false) }
    }

    private fun verifySignature(url: String, hash: String): Boolean {
        val transfer = Transfer("verify")
        if (!active.compareAndSet(null, transfer)) throw IllegalStateException("BUSY")
        var temporary: File? = null
        try {
            val target = cache(hash)
            if (!target.exists()) {
                verifiedApk = null
                temporary = fetchToCache(url, hash, null, null, transfer)
                if (!temporary.renameTo(target)) {
                    temporary.delete()
                    throw IllegalStateException("CACHE_RENAME")
                }
            }
            if (matchesCredential(target, hash) == null) {
                verifyDigest(target, hash, transfer)
                verifyApkPackageAndSignatures(target, null)
                recordCredential(target, hash, null)
            }
            val total = target.length()
            if (total > 0L) {
                val almostDone = (total * UpdateEndpointPolicy.VERIFY_CERT_DONE).toLong().coerceAtMost((total - 1L).coerceAtLeast(0L))
                reportProgress(transfer.id, almostDone, total, UpdateEndpointPolicy.PHASE_VERIFYING, UpdateEndpointPolicy.VERIFY_CERT_DONE)
            }
            return true
        } finally {
            temporary?.let { if (it.exists()) it.delete() }
            transfer.connection?.disconnect()
            active.compareAndSet(transfer, null)
        }
    }

    private class PickedImageTooLargeException : IOException()

    private fun sniffPickedImageMime(head: ByteArray, length: Int): String? {
        if (length >= 3 && head[0] == 0xFF.toByte() && head[1] == 0xD8.toByte() && head[2] == 0xFF.toByte()) return "image/jpeg"
        if (length >= 24 && head[0] == 0x89.toByte() && head[1] == 0x50.toByte() && head[2] == 0x4E.toByte() &&
            head[3] == 0x47.toByte() && head[4] == 0x0D.toByte() && head[5] == 0x0A.toByte() && head[6] == 0x1A.toByte() && head[7] == 0x0A.toByte()) return "image/png"
        if (length >= 16 && String(head, 0, 4, Charsets.US_ASCII) == "RIFF" && String(head, 8, 7, Charsets.US_ASCII) == "WEBPVP8") return "image/webp"
        if (length >= 6 && String(head, 0, 6, Charsets.US_ASCII).let { it == "GIF87a" || it == "GIF89a" }) return "image/gif"
        if (length >= 12 && String(head, 4, 4, Charsets.US_ASCII) == "ftyp") {
            val major = String(head, 8, 4, Charsets.US_ASCII)
            if (major == "avif" || major == "avis") return "image/avif"
            val rawBoxSize = ((head[0].toInt() and 0xFF) shl 24) or ((head[1].toInt() and 0xFF) shl 16) or
                ((head[2].toInt() and 0xFF) shl 8) or (head[3].toInt() and 0xFF)
            val boxLimit = if (rawBoxSize in 16..length) rawBoxSize else length
            var offset = 16
            while (offset + 4 <= boxLimit) {
                val brand = String(head, offset, 4, Charsets.US_ASCII)
                if (brand == "avif" || brand == "avis") return "image/avif"
                offset += 4
            }
            if (major in HEIC_BRANDS) return "image/heic"
        }
        if (length >= 26 && head[0] == 0x42.toByte() && head[1] == 0x4D.toByte()) return "image/bmp"
        return null
    }

    private fun suffixForPickedMime(mime: String, imageOnly: Boolean): String = when (mime.lowercase(Locale.US)) {
        "image/jpeg", "image/jpg" -> ".jpg"
        "image/png" -> ".png"
        "image/webp" -> ".webp"
        "image/gif" -> ".gif"
        "image/heic", "image/heif" -> ".heic"
        "image/avif" -> ".avif"
        "image/bmp" -> ".bmp"
        else -> if (imageOnly) ".jpg" else ".bin"
    }

    private fun copyPickedPhotoToCache(context: Context, uri: Uri, imageOnly: Boolean = true, maxBytes: Long = MAX_PICKED_IMAGE_BYTES): Map<String, Any> {
        val resolver = context.contentResolver
        var displayName: String? = null
        var reportedSize = -1L
        runCatching {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    c.getColumnIndex(OpenableColumns.DISPLAY_NAME).takeIf { it >= 0 && !c.isNull(it) }?.let { displayName = c.getString(it) }
                    c.getColumnIndex(OpenableColumns.SIZE).takeIf { it >= 0 && !c.isNull(it) }?.let { reportedSize = c.getLong(it) }
                }
            }
        }
        val name = displayName?.takeIf { it.isNotBlank() } ?: if (imageOnly) "photo-${UUID.randomUUID()}" else "document"
        val providerType = runCatching { resolver.getType(uri) }.getOrNull()
        val mimeType = if (!imageOnly) providerType ?: "application/octet-stream"
        else providerType?.takeIf { it.startsWith("image/") } ?: IMAGE_MIME_BY_EXT[name.substringAfterLast('.', "").lowercase(Locale.US)] ?: "image/*"
        if (reportedSize > maxBytes) throw PickedImageTooLargeException()

        val directory = File(context.cacheDir, "picked-images")
        if (!directory.mkdirs() && !directory.isDirectory) throw IOException("PHOTO_PICKER_CACHE_FAILED")
        val initialSuffix = suffixForPickedMime(mimeType, imageOnly)
        val cached = File.createTempFile("photo-", initialSuffix, directory)
        var copied = 0L
        val header = ByteArray(32)
        var headerLen = 0
        try {
            (resolver.openInputStream(uri) ?: throw IOException("PHOTO_PICKER_READ_FAILED")).use { source ->
                FileOutputStream(cached).use { target ->
                    val buffer = ByteArray(32 * 1024)
                    while (true) {
                        val remaining = maxBytes - copied
                        val count = source.read(buffer, 0, minOf(buffer.size.toLong(), remaining + 1).toInt())
                        if (count < 0) break
                        if (count == 0) throw IOException("PHOTO_PICKER_READ_FAILED")
                        if (count.toLong() > remaining) throw PickedImageTooLargeException()
                        if (headerLen < header.size) {
                            val take = minOf(count, header.size - headerLen)
                            System.arraycopy(buffer, 0, header, headerLen, take)
                            headerLen += take
                        }
                        target.write(buffer, 0, count)
                        copied += count
                    }
                }
            }
            if (copied == 0L) throw IOException("PHOTO_PICKER_READ_FAILED")
            val resolvedMime = if (imageOnly || mimeType.startsWith("image/")) sniffPickedImageMime(header, headerLen) ?: mimeType else mimeType
            val finalSuffix = suffixForPickedMime(resolvedMime, imageOnly)
            val outputFile = if (finalSuffix != initialSuffix) {
                val renamed = File.createTempFile("photo-", finalSuffix, directory)
                if (cached.renameTo(renamed)) {
                    renamed
                } else {
                    renamed.delete()
                    cached
                }
            } else {
                cached
            }
            return mapOf("uri" to Uri.fromFile(outputFile).toString(), "name" to name, "mimeType" to resolvedMime, "size" to copied.toDouble())
        } catch (error: Exception) { cached.delete(); throw error }
    }

    private fun exportLegacyBackupToCache(filesDirPath: String, name: String): Map<String, Any>? {
        val source = LegacyBackupArchiveReader.resolveArchiveFile(filesDirPath, name) ?: return null
        val length = source.length()
        if (length <= 0L) return null
        val exportDir = File(requireContext().cacheDir, "legacy-backup-exports")
        if (!exportDir.isDirectory && !exportDir.mkdirs()) throw IOException("LEGACY_BACKUP_EXPORT_CACHE_DIR")
        runCatching {
            exportDir.listFiles()?.forEach { existing ->
                if (existing.isFile) runCatching { existing.delete() }
            }
        }
        val dest = File(exportDir, source.name)
        try {
            FileInputStream(source).use { input ->
                FileOutputStream(dest).use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val count = input.read(buffer)
                        if (count <= 0) break
                        output.write(buffer, 0, count)
                    }
                    runCatching { output.flush(); output.fd.sync() }
                }
            }
            if (dest.length() != length) {
                dest.delete()
                return null
            }
            return mapOf(
                "uri" to Uri.fromFile(dest).toString(),
                "name" to dest.name,
                "sizeBytes" to dest.length().toDouble()
            )
        } catch (error: Exception) {
            runCatching { dest.delete() }
            throw error
        }
    }

    private fun nonNegativeLong(value: Double, field: String): Long {
        if (!value.isFinite() || value < 0 || value > 9007199254740991.0 || value != Math.floor(value)) {
            throw IllegalStateException("INVALID_" + field.uppercase(Locale.US))
        }
        return value.toLong()
    }

    private fun requiredLong(value: Double, field: String): Long {
        if (!value.isFinite() || value <= 0 || value > 9007199254740991.0 || value != Math.floor(value)) {
            throw IllegalStateException("INVALID_" + field.uppercase(Locale.US))
        }
        return value.toLong()
    }
}
