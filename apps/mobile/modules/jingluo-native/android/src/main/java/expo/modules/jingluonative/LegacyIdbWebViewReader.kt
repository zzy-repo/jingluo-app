package expo.modules.jingluonative

import android.app.Activity
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.util.concurrent.atomic.AtomicBoolean

/** Offline, read-only system WebView reader for legacy browser IDB snapshots. */
object LegacyIdbWebViewReader {

    const val BRIDGE_NAME = "ReactNativeWebView"
    const val OPTION_HTML = "html"
    const val OPTION_ORIGIN = "origin"
    const val OPTION_DB_NAME = "dbName"
    const val OPTION_LOCATION_ID = "locationId"
    const val OPTION_TIMEOUT_MS = "timeoutMs"
    const val OPTION_MAX_BATCH_BYTES = "maxBatchBytes"
    const val OPTION_MAX_HEADER_BYTES = "maxHeaderBytes"
    const val OPTION_MAX_ACCUMULATED_BYTES = "maxAccumulatedBytes"
    const val OPTION_MAX_BATCH_COUNT = "maxBatchCount"

    const val CODE_OK = "ok"
    const val CODE_TIMEOUT = "timeout"
    const val CODE_WEBVIEW_UNAVAILABLE = "webview-unavailable"
    const val CODE_BRIDGE_MISSING = "bridge-missing"
    const val CODE_PAGE_ERROR = "page-error"
    const val CODE_LOAD_FAILED = "load-failed"
    const val CODE_RENDER_PROCESS_GONE = "render-process-gone"
    const val CODE_BATCH_TOO_LARGE = "batch-too-large"
    const val CODE_HEADER_TOO_LARGE = "header-too-large"
    const val CODE_BATCH_COUNT_CAP = "batch-count-cap"
    const val CODE_ACCUMULATED_CAP = "accumulated-cap"
    const val CODE_INSUFFICIENT_SPACE = "insufficient-space"
    const val CODE_PROTOCOL = "protocol"
    const val CODE_CONCURRENT_READ = "concurrent-read"
    const val CODE_BAD_OPTIONS = "bad-options"

    private val busy = AtomicBoolean(false)
    private val ORIGIN_PATTERN = Regex("^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?$")
    private val PAGE_FAILURE_PREFIXES = listOf(
        "idb-unavailable:", "idb-databases-unavailable:", "db-not-found:", "db-would-be-created:",
        "read-failed:", "blob-read-failed:", "untransmittable-value:", "no-react-native-webview-bridge"
    )
    private const val PROBE_SCRIPT =
        "(function(){try{var e=document.getElementById('status');return e===null||e===undefined?'':String(e.textContent);}catch(err){return '';}})()"
    private const val PROBE_INTERVAL_MS = 700L
    private const val LOAD_ERROR_GRACE_MS = 500L
    private const val ACTIVITY_ATTACH_WAIT_MS = 5000L
    private const val ACTIVITY_ATTACH_POLL_MS = 50L
    private const val MIRROR_RETRY_MIN_REMAINING_MS = 2500L
    // Non-zero alpha prevents HyperOS / ColorOS / OriginOS RenderThread from marking the 1x1 container invisible and throttling Chromium timers/IDB.
    private const val MIN_VISIBLE_ALPHA = 0.01f
    private const val STAGED_HARD_MAX_MS = 30 * 60_000L

    private val stageLock = Any()
    private val leaseHandler = Handler(Looper.getMainLooper())
    private class StageLease(val stage: LegacyIdbNativeStage, val limit: Long) {
        val deadlines = LegacyIdbLeaseDeadline(SystemClock.elapsedRealtime())
        val expiryTask = Runnable { expireLease(this) }
    }
    private var leasedStage: StageLease? = null
    @Volatile private var activeSpoolBytes: Long? = null

    private fun clearLease(lease: StageLease) {
        check(leasedStage === lease)
        leasedStage = null
        leaseHandler.removeCallbacks(lease.expiryTask)
        lease.stage.discard()
    }

    private fun expireLease(lease: StageLease): Unit = synchronized(stageLock) {
        if (leasedStage !== lease) return@synchronized
        val remaining = lease.deadlines.remaining(SystemClock.elapsedRealtime())
        if (remaining > 0L) leaseHandler.postDelayed(lease.expiryTask, remaining) else runCatching { clearLease(lease) }
        Unit
    }

    fun pullStagedFrame(handle: String, seq: Int): String = synchronized(stageLock) {
        val lease = checkNotNull(leasedStage?.takeIf { it.stage.handle == handle })
        try {
            check(lease.deadlines.remaining(SystemClock.elapsedRealtime()) > 0L) { "Legacy stage lease expired" }
            val frame = lease.stage.pull(seq, lease.limit)
            check(lease.deadlines.renewAfterPull(SystemClock.elapsedRealtime())) { "Legacy stage lease expired" }
            frame
        } catch (error: Exception) {
            try { clearLease(lease) } catch (cleanup: Exception) { if (cleanup !== error) error.addSuppressed(cleanup) }
            throw error
        }
    }

    fun releaseStagedFrames(handle: String): Boolean = synchronized(stageLock) {
        val lease = leasedStage?.takeIf { it.stage.handle == handle } ?: return@synchronized false
        clearLease(lease)
        true
    }

    private fun lease(stage: LegacyIdbNativeStage, limit: Long) = synchronized(stageLock) {
        check(leasedStage == null)
        val lease = StageLease(stage, limit)
        leasedStage = lease
        leaseHandler.postDelayed(lease.expiryTask, lease.deadlines.remaining(SystemClock.elapsedRealtime()))
    }

    fun stagedSpoolBytes(): Long? = activeSpoolBytes

    fun read(context: Context?, activity: Activity?, options: Map<String, Any?>, onResult: (String) -> Unit) =
        read(context, { activity }, options, onResult)

    fun read(
        context: Context?,
        activityProvider: () -> Activity?,
        options: Map<String, Any?>,
        onResult: (String) -> Unit
    ) {
        val origin = options.text(OPTION_ORIGIN) ?: ""
        val dbName = options.text(OPTION_DB_NAME) ?: ""
        val locationId = options.text(OPTION_LOCATION_ID) ?: ""
        val html = options.text(OPTION_HTML) ?: ""
        fun failFast(code: String, detail: String) =
            onResult(envelope(false, code, detail, emptyList(), 0L, false, origin, 0L, dbName, locationId))

        if (context == null) return failFast(CODE_WEBVIEW_UNAVAILABLE, "没有可用的应用上下文（模块上下文未就绪）")
        if (html.isEmpty()) return failFast(CODE_BAD_OPTIONS, "缺少 html：页面脚本必须由装配层生成，原生侧不内联任何读库脚本")
        if (!ORIGIN_PATTERN.matches(origin)) return failFast(CODE_BAD_OPTIONS, "origin 必须是 https://host[:port] 形态且不含路径/尾斜杠：收到「$origin」")
        val timeoutMs = options.positiveLong(OPTION_TIMEOUT_MS)
        val maxBatchBytes = options.positiveLong(OPTION_MAX_BATCH_BYTES)
        val maxHeaderBytes = options.positiveLong(OPTION_MAX_HEADER_BYTES)
        val maxAccumulatedBytes = options.positiveLong(OPTION_MAX_ACCUMULATED_BYTES)
        val maxBatchCount = options.positiveLong(OPTION_MAX_BATCH_COUNT)
        if (timeoutMs == null || maxBatchBytes == null || maxHeaderBytes == null || maxAccumulatedBytes == null || maxBatchCount == null) {
            return failFast(CODE_BAD_OPTIONS, "timeoutMs / maxBatchBytes / maxHeaderBytes / maxAccumulatedBytes / maxBatchCount 必须是正整数")
        }
        if (!busy.compareAndSet(false, true)) return failFast(CODE_CONCURRENT_READ, "上一次旧库读取还没结束：不排队、不共享半个 WebView")

        val stage = if (options["stageFrames"] == true) {
            try {
                synchronized(stageLock) {
                    check(leasedStage == null)
                    require(maxBatchBytes <= 512 * 1024L && maxBatchCount <= 32768L && maxAccumulatedBytes <= 2L * 1024 * 1024 * 1024)
                    LegacyIdbNativeStage.create(context.cacheDir)
                }
            } catch (_: Exception) {
                val usable = context.cacheDir.usableSpace.coerceAtLeast(0L)
                busy.set(false)
                if (usable < LegacyIdbNativeStage.MIN_STAGE_FREE_BYTES) {
                    val spaceFailure = JSONObject(envelope(false, CODE_INSUFFICIENT_SPACE, "手机剩余空间不足，无法创建旧库暂存缓冲区", emptyList(), 0L, false, origin, 0L, dbName, locationId))
                        .put("observedBytes", usable)
                        .put("limitBytes", LegacyIdbNativeStage.MIN_STAGE_FREE_BYTES)
                        .toString()
                    return onResult(spaceFailure)
                }
                return failFast(CODE_PROTOCOL, "旧库暂存当前不可用")
            }
        } else null
        if (stage != null) activeSpoolBytes = 0L
        val session = Session(context, activityProvider, html, origin, dbName, locationId, timeoutMs,
            maxBatchBytes, maxHeaderBytes, maxAccumulatedBytes, maxBatchCount.toInt().coerceAtLeast(1), stage, onResult) {
            if (stage != null) activeSpoolBytes = null
            busy.set(false)
        }
        session.handler.post { session.start() }
    }

    private class Session(
        val context: Context, val activityProvider: () -> Activity?, val html: String, val origin: String, val dbName: String,
        val locationId: String, val timeoutMs: Long, val maxBatchBytes: Long, val maxHeaderBytes: Long,
        val maxAccumulatedBytes: Long, val maxBatchCount: Int, val stage: LegacyIdbNativeStage?,
        val onResult: (String) -> Unit, val onRelease: () -> Unit
    ) {
        val handler = Handler(Looper.getMainLooper())
        private val lock = Any()
        private val finished = AtomicBoolean(false)
        private val waitEnteredAt = SystemClock.elapsedRealtime()
        @Volatile private var startedAt = waitEnteredAt
        @Volatile private var effectiveTimeoutMs = timeoutMs
        private var view: WebView? = null
        private var container: ViewGroup? = null
        private var keepScreenOnActivity: Activity? = null
        private var mirrorLease: LegacyIdbCrossEngineMirror.MirrorLease? = null
        @Volatile private var mirrorAttempted = false
        @Volatile private var attached = false
        private val messages = ArrayList<String>()
        private var stagedResult: String? = null
        private var stagedCount = 0
        private val receivedCount: Int get() = if (stage == null) messages.size else stagedCount
        private var bytes = 0L
        private var expectedTotal = -1
        @Volatile private var lastLoadError = ""

        private val deadline = Runnable { finish(failure(CODE_TIMEOUT, "旧库没有在 ${timeoutMs}ms 内交付完所有批次（超时一律失败）")) }

        private val probe = object : Runnable {
            override fun run() {
                if (finished.get()) return
                val webView = view ?: return
                try {
                    webView.evaluateJavascript(PROBE_SCRIPT) { value ->
                        if (finished.get()) return@evaluateJavascript
                        val status = decodeJsString(value)
                        if (synchronized(lock) { receivedCount } == 0 && isPageFailureStatus(status)) {
                            if ((status.startsWith("db-not-found:") || status.startsWith("db-would-be-created:")) && canAttemptCrossEngineMirror()) {
                                attemptCrossEngineMirrorOr {
                                    finish(failure(CODE_PAGE_ERROR, "页面报告失败但消息没有送达：$status"))
                                }
                            } else {
                                finish(failure(CODE_PAGE_ERROR, "页面报告失败但消息没有送达：$status"))
                            }
                        } else handler.postDelayed(this, PROBE_INTERVAL_MS)
                    }
                } catch (_: Throwable) { handler.postDelayed(this, PROBE_INTERVAL_MS) }
            }
        }

        private fun canAttemptCrossEngineMirror(): Boolean =
            !mirrorAttempted && (effectiveTimeoutMs - elapsed() > MIRROR_RETRY_MIN_REMAINING_MS)

        private fun renewStagedDeadline() {
            if (stage == null || finished.get()) return
            val remainingHard = (STAGED_HARD_MAX_MS - elapsed()).coerceAtLeast(1000L)
            val nextWindow = minOf(effectiveTimeoutMs, remainingHard)
            handler.removeCallbacks(deadline)
            handler.postDelayed(deadline, nextWindow)
        }

        private fun isCrossEngineMissingPayload(payload: String): Boolean {
            if (!canAttemptCrossEngineMirror()) return false
            return try {
                val obj = JSONObject(payload)
                if (obj.opt("ok") != false) return false
                val code = obj.optString("code", "")
                val reason = obj.optString("reason", "")
                code.startsWith("db-not-found") || reason.startsWith("db-not-found") ||
                    code == "db-would-be-created" || reason == "db-would-be-created"
            } catch (_: Exception) {
                false
            }
        }

        private fun insufficientSpaceFailure(availableBytes: Long, requiredBytes: Long, detail: String): String =
            JSONObject(failure(CODE_INSUFFICIENT_SPACE, detail))
                .put("observedBytes", availableBytes)
                .put("limitBytes", requiredBytes)
                .toString()

        private fun attemptCrossEngineMirrorOr(onUnavailable: () -> Unit) {
            if (finished.get() || mirrorAttempted) {
                onUnavailable()
                return
            }
            mirrorAttempted = true
            handler.post {
                if (finished.get()) return@post
                val prepared = try {
                    LegacyIdbCrossEngineMirror.tryPrepare(context, origin, locationId)
                } catch (spaceError: LegacyIdbCrossEngineMirror.InsufficientMirrorSpaceException) {
                    finish(insufficientSpaceFailure(
                        spaceError.availableBytes,
                        spaceError.requiredBytes,
                        "手机剩余空间不足，无法建立跨内核旧库只读镜像（可用 ${spaceError.availableBytes} 字节，至少需要 ${spaceError.requiredBytes} 字节）"
                    ))
                    return@post
                } catch (_: Throwable) {
                    null
                }
                if (prepared == null) {
                    onUnavailable()
                    return@post
                }
                mirrorLease = prepared
                handler.removeCallbacks(probe)
                detachAndDestroyCurrentView()
                synchronized(lock) {
                    messages.clear()
                    bytes = 0L
                    expectedTotal = -1
                    lastLoadError = ""
                }
                val hostActivity = resolveAttachableActivity()
                val nextView = try { createView(hostActivity) } catch (error: Throwable) {
                    finish(failure(CODE_WEBVIEW_UNAVAILABLE, "创建跨内核镜像读取 WebView 失败：${describe(error)}"))
                    return@post
                }
                view = nextView
                runCatching { nextView.dispatchWindowVisibilityChanged(View.VISIBLE) }
                runCatching { nextView.onResume() }
                runCatching { nextView.resumeTimers() }
                try { nextView.loadDataWithBaseURL(origin, html, "text/html", "UTF-8", null) }
                catch (error: Throwable) { finish(failure(CODE_LOAD_FAILED, "跨内核镜像装载页面失败：${describe(error)}")) }
            }
        }

        private fun resolveAttachableActivity(): Activity? {
            val candidate = runCatching { activityProvider() }.getOrNull() ?: return null
            if (candidate.isFinishing || candidate.isDestroyed) return null
            return if (candidate.window?.decorView is ViewGroup) candidate else null
        }

        fun start() {
            if (finished.get()) return
            val readyActivity = resolveAttachableActivity()
            if (readyActivity == null && SystemClock.elapsedRealtime() - waitEnteredAt < ACTIVITY_ATTACH_WAIT_MS) {
                handler.postDelayed({ start() }, ACTIVITY_ATTACH_POLL_MS)
                return
            }
            launchWebView(readyActivity)
        }

        private fun launchWebView(hostActivity: Activity?) {
            if (finished.get()) return
            val now = SystemClock.elapsedRealtime()
            val waitedMs = (now - waitEnteredAt).coerceAtLeast(0L)
            startedAt = now
            // Deduct Activity wait time on bounded quick-reads so native teardown always finishes before the JS outer timeout releases the busy lock.
            effectiveTimeoutMs = if (stage != null) timeoutMs else (timeoutMs - waitedMs).coerceAtLeast(1000L)
            handler.postDelayed(deadline, effectiveTimeoutMs)
            val webView = try { createView(hostActivity) } catch (error: Throwable) {
                finish(failure(CODE_WEBVIEW_UNAVAILABLE, "创建 WebView 失败：${describe(error)}")); return
            }
            view = webView
            runCatching { webView.dispatchWindowVisibilityChanged(View.VISIBLE) }
            runCatching { webView.onResume() }
            runCatching { webView.resumeTimers() }
            try { webView.loadDataWithBaseURL(origin, html, "text/html", "UTF-8", null) }
            catch (error: Throwable) { finish(failure(CODE_LOAD_FAILED, "装载页面失败：${describe(error)}")) }
        }

        private fun createView(hostActivity: Activity?): WebView {
            val webView = WebView(hostActivity ?: context)
            webView.settings.apply {
                javaScriptEnabled = true; blockNetworkLoads = true; cacheMode = WebSettings.LOAD_NO_CACHE
                domStorageEnabled = true; javaScriptCanOpenWindowsAutomatically = false; setSupportMultipleWindows(false)
                allowFileAccess = false; allowContentAccess = false
                @Suppress("DEPRECATION") allowFileAccessFromFileURLs = false
                @Suppress("DEPRECATION") allowUniversalAccessFromFileURLs = false
                loadsImagesAutomatically = false; setGeolocationEnabled(false); mediaPlaybackRequiresUserGesture = true
                runCatching { @Suppress("DEPRECATION") setDatabaseEnabled(true) }
            }
            webView.isVerticalScrollBarEnabled = false; webView.isHorizontalScrollBarEnabled = false
            webView.isFocusable = false; webView.isFocusableInTouchMode = false; webView.isClickable = false
            webView.setBackgroundColor(0)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                runCatching { webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false) }
            }
            webView.addJavascriptInterface(Bridge { onBridgeMessage(it) }, BRIDGE_NAME)
            webView.webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView, url: String?) {
                    runCatching { view.onResume() }
                    runCatching { view.resumeTimers() }
                    handler.removeCallbacks(probe); handler.postDelayed(probe, PROBE_INTERVAL_MS)
                }
                override fun onReceivedError(view: WebView, request: WebResourceRequest?, error: WebResourceError?) {
                    if (request == null || !request.isForMainFrame) return
                    val code = runCatching { error?.errorCode ?: 0 }.getOrDefault(0)
                    val desc = runCatching { error?.description?.toString() ?: "" }.getOrDefault("")
                    lastLoadError = "$desc(code $code)"
                    handler.postDelayed({
                        if (!finished.get() && synchronized(lock) { receivedCount } == 0) {
                            finish(failure(CODE_LOAD_FAILED, "主框架装载失败且页面没有交付任何消息：$lastLoadError"))
                        }
                    }, LOAD_ERROR_GRACE_MS)
                }
                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail?): Boolean {
                    val crashed = runCatching { detail?.didCrash() ?: false }.getOrDefault(false)
                    finish(failure(CODE_RENDER_PROCESS_GONE, "WebView 渲染进程消失（didCrash=$crashed）"))
                    return true
                }
            }
            attach(webView, hostActivity)
            return webView
        }

        private fun attach(webView: WebView, hostActivity: Activity?) {
            val current = hostActivity ?: resolveAttachableActivity() ?: return
            if (current.isFinishing || current.isDestroyed) return
            try {
                val win = current.window ?: return
                val decor = win.decorView as? ViewGroup ?: return
                val hadKeepScreenOn = (win.attributes.flags and WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) != 0
                if (!hadKeepScreenOn) {
                    runCatching {
                        win.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                        keepScreenOnActivity = current
                    }
                }
                val frame = FrameLayout(current).apply {
                    alpha = MIN_VISIBLE_ALPHA; visibility = View.VISIBLE; isClickable = false; isFocusable = false
                    keepScreenOn = true
                    importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
                    addView(webView, FrameLayout.LayoutParams(1, 1))
                }
                decor.addView(frame, ViewGroup.LayoutParams(1, 1))
                container = frame; attached = true
            } catch (_: Throwable) {
                releaseKeepScreenOn()
                container = null; attached = false
            }
        }

        private fun releaseKeepScreenOn() {
            val host = keepScreenOnActivity
            keepScreenOnActivity = null
            if (host != null && !host.isFinishing && !host.isDestroyed) {
                runCatching { host.window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) }
            }
        }

        private fun onBridgeMessage(payload: String?) {
            if (finished.get()) return
            if (payload == null) { finish(failure(CODE_BRIDGE_MISSING, "桥回传了 null：页面与宿主的通道不可用")); return }
            val size = payload.toByteArray(Charsets.UTF_8).size.toLong()
            val tryMirror = synchronized(lock) {
                !finished.get() && receivedCount == 0 && size <= maxBatchBytes && isCrossEngineMissingPayload(payload)
            }
            if (tryMirror) {
                attemptCrossEngineMirrorOr {
                    deliverRawBridgeMessage(size, payload)
                }
                return
            }
            deliverRawBridgeMessage(size, payload)
        }

        private fun deliverRawBridgeMessage(size: Long, payload: String) {
            var keepWaiting = true
            var result: String? = null
            synchronized(lock) {
                if (finished.get()) return
                evaluateMessage(size, payload).also { keepWaiting = it.first; result = it.second }
            }
            if (!keepWaiting) result?.let { finish(it) }
        }

        private fun evaluateMessage(size: Long, payload: String): Pair<Boolean, String?> {
            val index = receivedCount
            val isHeader = index == 0
            val limit = if (isHeader && stage == null) maxHeaderBytes else maxBatchBytes
            if (size > limit) {
                val msg = "${if (isHeader) "头消息" else "第 $index 批"}有 $size 字节，超过上限 $limit：分批协议没被遵守"
                return false to JSONObject(failure(if (isHeader) CODE_HEADER_TOO_LARGE else CODE_BATCH_TOO_LARGE, msg))
                    .put("observedBytes", size).put("limitBytes", limit).toString()
            }
            if (index >= maxBatchCount) return false to failure(CODE_BATCH_COUNT_CAP, "消息条数超过上限 $maxBatchCount")
            if (bytes + size > maxAccumulatedBytes) return false to failure(CODE_ACCUMULATED_CAP, "累计 ${bytes + size} 字节，超过上限 $maxAccumulatedBytes")
            if (stage != null) return evaluateStagedMessage(stage, index, size, payload)

            var isJson = false; var ok = false; var total = -1
            try {
                val obj = JSONObject(payload)
                isJson = true; ok = obj.optBoolean("ok", false); total = if (obj.has("total")) obj.optInt("total", -1) else -1
            } catch (_: Exception) { isJson = false }
            messages.add(payload); bytes += size
            if (!isJson || !ok) return false to delivered()
            if (expectedTotal < 0) {
                if (total <= 0 || total > maxBatchCount) return false to failure(CODE_PROTOCOL, "页面报的批数不合法：$total（上限 $maxBatchCount）")
                expectedTotal = total
            }
            return if (messages.size >= expectedTotal) false to delivered() else true to null
        }

        private fun evaluateStagedMessage(stage: LegacyIdbNativeStage, index: Int, size: Long, payload: String): Pair<Boolean, String?> {
            try {
                val obj = JSONObject(payload)
                if (obj.opt("ok") == false && index == 0) { messages.add(payload); bytes = size; return false to delivered() }
                if (obj.opt("ok") == false) {
                    val code = obj.optString("code", "read-failed")
                    return false to failure(CODE_PAGE_ERROR, "旧库流式读取中途报告失败：$code")
                }
                val seq = obj.opt("seq") as? Number
                val streaming = obj.opt("kind") == "legacy-idb-stage-v1"
                check(obj.opt("ok") == true && seq?.toDouble() == index.toDouble())
                if (streaming && obj.opt("final") == true) {
                    check(expectedTotal == -1 && index > 0 && !obj.has("units") && !obj.has("total"))
                    return sealed(stage, index, true)
                }
                if (streaming) {
                    check(expectedTotal == -1 && !obj.has("total") && !obj.has("final") && (obj.optJSONArray("units")?.length() ?: 0) > 0)
                } else {
                    val total = obj.opt("total") as? Number
                    val count = total?.toInt() ?: -1
                    check(total?.toDouble() == count.toDouble() && count in (index + 1)..maxBatchCount)
                    check(expectedTotal == count || (index == 0 && expectedTotal == -1))
                    expectedTotal = count
                }
                stage.append(index, payload.toByteArray(Charsets.UTF_8), maxBatchBytes)
                stagedCount++; bytes += size; activeSpoolBytes = bytes
                renewStagedDeadline()
                return if (!streaming && stagedCount == expectedTotal) sealed(stage, expectedTotal, false) else true to null
            } catch (spaceError: LegacyIdbNativeStage.InsufficientStageSpaceException) {
                return false to insufficientSpaceFailure(
                    spaceError.availableBytes,
                    spaceError.requiredBytes,
                    "手机剩余存储空间不足，无法继续暂存旧库数据（可用 ${spaceError.availableBytes} 字节，至少需要 ${spaceError.requiredBytes} 字节）"
                )
            } catch (_: Exception) {
                return false to failure(CODE_PROTOCOL, "旧库暂存批次不完整或写入失败")
            }
        }

        private fun sealed(stage: LegacyIdbNativeStage, count: Int, streaming: Boolean): Pair<Boolean, String?> {
            val result = JSONObject(delivered()).put("stageHandle", stage.handle).put("stageDigest", stage.seal(count))
                .put("batches", count).put("stageProtocol", if (streaming) "units-v1" else "fixed-v1").toString()
            stagedResult = result
            return false to result
        }

        private fun delivered(): String = envelope(
            true, CODE_OK, "宿主交付了 ${messages.size} 条消息", messages, bytes, attached, origin, elapsed(), dbName, locationId
        )

        private fun failure(code: String, detail: String): String =
            envelope(false, code, detail, emptyList(), 0L, attached, origin, elapsed(), dbName, locationId)

        private fun elapsed(): Long = (SystemClock.elapsedRealtime() - startedAt).coerceAtLeast(0L)

        private fun finish(json: String) {
            if (!finished.compareAndSet(false, true)) return
            handler.removeCallbacksAndMessages(null)
            handler.post { teardown(json) }
        }

        private fun detachAndDestroyCurrentView() {
            val webView = view; view = null
            val holder = container; container = null
            runCatching { holder?.keepScreenOn = false }
            releaseKeepScreenOn()
            runCatching { webView?.stopLoading() }
            runCatching { webView?.removeJavascriptInterface(BRIDGE_NAME) }
            runCatching { (webView?.parent as? ViewGroup)?.removeView(webView) }
            runCatching { (holder?.parent as? ViewGroup)?.removeView(holder) }
            runCatching { holder?.removeAllViews() }
            runCatching { webView?.destroy() }
        }

        private fun teardown(json: String) {
            detachAndDestroyCurrentView()
            val mirror = mirrorLease
            mirrorLease = null
            runCatching { mirror?.cleanup() }
            var result = json
            if (stage != null) {
                try {
                    synchronized(lock) { if (json === stagedResult) lease(stage, maxBatchBytes) else stage.discard() }
                } catch (_: Exception) {
                    runCatching { stage?.discard() }
                    result = failure(CODE_PROTOCOL, "无法发布旧库暂存")
                }
            }
            onRelease(); onResult(result)
        }
    }

    /** Public bridge class required by WebView reflection. */
    class Bridge(private val onMessage: (String?) -> Unit) {
        @JavascriptInterface fun postMessage(payload: String?) = onMessage(payload)
    }

    private fun Map<String, Any?>.text(key: String): String? = this[key] as? String

    private fun Map<String, Any?>.positiveLong(key: String): Long? {
        val raw = this[key] ?: return null
        val number = when (raw) { is Number -> raw.toDouble(); is String -> raw.toDoubleOrNull(); else -> null } ?: return null
        if (!number.isFinite() || number <= 0 || number != Math.floor(number) || number > 9007199254740991.0) return null
        return number.toLong()
    }

    private fun isPageFailureStatus(status: String): Boolean = status.isNotEmpty() && PAGE_FAILURE_PREFIXES.any { status.startsWith(it) }

    private fun decodeJsString(value: String?): String {
        val trimmed = value?.trim().orEmpty()
        if (trimmed.isEmpty() || trimmed == "null") return ""
        return runCatching { (JSONTokener(trimmed).nextValue() as? String) ?: "" }.getOrDefault("")
    }

    private fun describe(error: Throwable): String = "${error.javaClass.simpleName}: ${error.message ?: ""}"

    private fun envelope(
        ok: Boolean, code: String, detail: String, messages: List<String>, bytes: Long,
        attached: Boolean, origin: String, durationMs: Long, dbName: String, locationId: String
    ): String {
        val list = JSONArray().apply { messages.forEach { put(it) } }
        return JSONObject().apply {
            put("ok", ok); put("code", code); put("detail", detail); put("messages", list)
            put("batches", messages.size); put("bytes", bytes); put("attached", attached)
            put("origin", origin); put("durationMs", durationMs); put("dbName", dbName); put("locationId", locationId)
        }.toString()
    }
}
