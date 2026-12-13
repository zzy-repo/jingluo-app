package expo.modules.jingluonative

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.RenderNode
import android.graphics.Shader
import android.os.Build
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import androidx.core.view.ScrollingView
import com.facebook.react.uimanager.PointerEvents
import com.facebook.react.uimanager.ReactPointerEventsView
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.views.ExpoView
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Wraps the background and scrolling message list (`FlashList` / `SectionList`) that refracts through
 * sibling [LiquidGlassLensView] controls. Never place a lens targeting `targetId` inside
 * this view's own subtree; mount lenses as outer siblings.
 *
 * 100x Multi-Lens Capture Architecture:
 *  - Lazily allocates [sharedSnapshotNode] (`RenderNode`) only when a lens actually samples this target
 *    (so blur-only route containers and Classic `默认` mode allocate 0 snapshot `RenderNode`s).
 *  - Attaches [ViewTreeObserver.OnScrollChangedListener] ONLY while [hasActiveObservers] is true,
 *    scopes window-global scroll callbacks strictly to scroll offset changes inside the enclosing
 *    route subtree (ignoring unrelated overlay `ScrollView`s such as `/settings`, `/models`, `/wallet`),
 *    and suspends observer invalidations whenever an enclosing route root has an active backdrop blur.
 *  - Coalesces observer notifications to at most 1 fan-out per VSync traversal (`drawingTime`) and
 *    eliminates unconditional `dispatchDraw -> notifyObservers` feedback loops.
 */
class LiquidGlassTargetView(
    context: Context,
    appContext: AppContext,
) : ExpoView(context, appContext), ReactPointerEventsView {

    private var reactPointerEvents: PointerEvents = PointerEvents.AUTO

    override val pointerEvents: PointerEvents
        get() = reactPointerEvents

    fun setReactPointerEvents(value: String?) {
        reactPointerEvents =
            if (value == null) {
                PointerEvents.AUTO
            } else {
                runCatching { PointerEvents.parsePointerEvents(value) }.getOrDefault(PointerEvents.AUTO)
            }
    }

    private var targetId: String = "chat-primary"
    @Volatile internal var activeCaptureDepth: Int = 0
    @Volatile internal var frameGeneration: Long = 1L
    @Volatile private var hasActiveObservers: Boolean = false

    private var recordedGeneration: Long = 0L
    private var recordedScale: Float = 0f
    private var recordedWidth: Int = 0
    private var recordedHeight: Int = 0
    private var lastNotifiedDrawingTime: Long = -1L
    private var lastScopeScrollDigest: Long = Long.MIN_VALUE
    private var pendingPostDrawNotify: Boolean = true
    private var scrollListenerRegistered: Boolean = false
    private val density: Float = resources.displayMetrics.density.coerceAtLeast(1f)
    private var topFadeClearDp: Float = 0f
    private var topFadeEndDp: Float = 0f
    private var bottomFadeStartDp: Float = 0f
    private var bottomFadeClearDp: Float = 0f

    private val edgeLayerPaint = Paint()
    private val topMaskPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        xfermode = PorterDuffXfermode(PorterDuff.Mode.DST_IN)
    }
    private val bottomMaskPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        xfermode = PorterDuffXfermode(PorterDuff.Mode.DST_IN)
    }
    private var maskShadersDirty: Boolean = true
    private var lastMaskHeight: Int = -1
    private var cachedTopEndPx: Float = 0f
    private var cachedBottomStartY: Float = 0f

    private var sharedSnapshotNode: RenderNode? = null

    internal fun currentTargetId(): String = targetId

    private fun findEnclosingScopeRoot(): View {
        var topTarget: View = this
        var p = parent
        while (p is View) {
            if (p is LiquidGlassTargetView) {
                topTarget = p
            }
            p = p.parent
        }
        return topTarget
    }

    /**
     * Zero-allocation recursive scroll digest across scrollable descendants of [root] (capped at depth 14).
     * Filters out window-global [ViewTreeObserver.OnScrollChangedListener] events originating from sibling
     * modal sheets (`SettingsDialogShell`, `ModelsScreen`, `WalletScreen`, `Select`, `Menu`).
     */
    private fun accumulateScrollDigest(view: View, depth: Int, acc: Long): Long {
        var h = acc
        val sx = view.scrollX
        val sy = view.scrollY
        if (sx != 0 || sy != 0) {
            h = h * 31L + (sx.toLong() shl 16) + sy.toLong()
        }
        if (view is ScrollingView) {
            val vx = view.computeHorizontalScrollOffset()
            val vy = view.computeVerticalScrollOffset()
            val firstTop = if (view is ViewGroup && view.childCount > 0) view.getChildAt(0).top else 0
            h = h * 31L + (vx.toLong() shl 20) + (vy.toLong() shl 4) + firstTop.toLong()
        }
        if (depth < 14 && view is ViewGroup && view.visibility == VISIBLE) {
            val count = view.childCount
            for (i in 0 until count) {
                val child = view.getChildAt(i) ?: continue
                if (child.visibility == VISIBLE) {
                    h = accumulateScrollDigest(child, depth + 1, h)
                }
            }
        }
        return h
    }

    private val scrollChangedListener = ViewTreeObserver.OnScrollChangedListener {
        if (!hasActiveObservers || activeCaptureDepth != 0 || !isAttachedToWindow || width <= 0 || height <= 0) {
            return@OnScrollChangedListener
        }
        if (LiquidGlassRegistry.isTargetUnderBlurredAncestor(this)) {
            return@OnScrollChangedListener
        }
        val scopeRoot = findEnclosingScopeRoot()
        val digest = accumulateScrollDigest(scopeRoot, 0, 17L)
        if (digest != lastScopeScrollDigest) {
            lastScopeScrollDigest = digest
            onTargetContentUpdated()
        }
    }

    private fun syncScrollListener() {
        val shouldListen = isAttachedToWindow && hasActiveObservers
        if (shouldListen && !scrollListenerRegistered && viewTreeObserver.isAlive) {
            lastScopeScrollDigest = Long.MIN_VALUE
            viewTreeObserver.addOnScrollChangedListener(scrollChangedListener)
            scrollListenerRegistered = true
        } else if (!shouldListen && scrollListenerRegistered) {
            if (viewTreeObserver.isAlive) {
                viewTreeObserver.removeOnScrollChangedListener(scrollChangedListener)
            }
            scrollListenerRegistered = false
        }
    }

    internal fun setHasActiveObservers(active: Boolean) {
        if (hasActiveObservers == active) return
        hasActiveObservers = active
        syncScrollListener()
        if (active) {
            frameGeneration += 1L
            lastNotifiedDrawingTime = -1L
            lastScopeScrollDigest = Long.MIN_VALUE
            pendingPostDrawNotify = true
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            sharedSnapshotNode?.discardDisplayList()
            recordedGeneration = 0L
            lastNotifiedDrawingTime = -1L
            pendingPostDrawNotify = false
        }
    }

    internal fun resumeAfterAncestorUnblur() {
        if (!hasActiveObservers || !isAttachedToWindow) return
        pendingPostDrawNotify = true
        lastScopeScrollDigest = Long.MIN_VALUE
        onTargetContentUpdated()
    }

    private fun onTargetContentUpdated() {
        frameGeneration += 1L
        if (LiquidGlassRegistry.isTargetUnderBlurredAncestor(this)) {
            return
        }
        val drawTime = drawingTime
        if (drawTime <= 0L || drawTime != lastNotifiedDrawingTime) {
            lastNotifiedDrawingTime = drawTime
            LiquidGlassRegistry.notifyObservers(targetId)
        }
    }

    fun setTopFadeClearDp(value: Float) {
        val next = value.coerceAtLeast(0f)
        if (next != topFadeClearDp) {
            topFadeClearDp = next
            maskShadersDirty = true
            pendingPostDrawNotify = true
            invalidate()
        }
    }

    fun setTopFadeEndDp(value: Float) {
        val next = value.coerceAtLeast(0f)
        if (next != topFadeEndDp) {
            topFadeEndDp = next
            maskShadersDirty = true
            pendingPostDrawNotify = true
            invalidate()
        }
    }

    fun setBottomFadeStartDp(value: Float) {
        val next = value.coerceAtLeast(0f)
        if (next != bottomFadeStartDp) {
            bottomFadeStartDp = next
            maskShadersDirty = true
            pendingPostDrawNotify = true
            invalidate()
        }
    }

    fun setBottomFadeClearDp(value: Float) {
        val next = value.coerceAtLeast(0f)
        if (next != bottomFadeClearDp) {
            bottomFadeClearDp = next
            maskShadersDirty = true
            pendingPostDrawNotify = true
            invalidate()
        }
    }

    private fun ensureEdgeMaskShaders(h: Int) {
        if (!maskShadersDirty && h == lastMaskHeight) return
        lastMaskHeight = h
        maskShadersDirty = false
        val hf = h.toFloat().coerceAtLeast(1f)

        val topEndPx = (topFadeEndDp * density).coerceIn(0f, hf)
        val topClearPx = (topFadeClearDp * density).coerceIn(0f, (topEndPx - 1f).coerceAtLeast(0f))
        cachedTopEndPx = topEndPx
        if (topEndPx > 1f) {
            val cFrac = (topClearPx / topEndPx).coerceIn(0f, 0.92f)
            val m1 = cFrac + (1f - cFrac) * 0.35f
            val m2 = cFrac + (1f - cFrac) * 0.70f
            topMaskPaint.shader = LinearGradient(
                0f, 0f, 0f, topEndPx,
                intArrayOf(
                    Color.argb(0, 0, 0, 0),
                    Color.argb(0, 0, 0, 0),
                    Color.argb(72, 0, 0, 0),
                    Color.argb(188, 0, 0, 0),
                    Color.argb(255, 0, 0, 0),
                ),
                floatArrayOf(0f, cFrac, m1, m2, 1f),
                Shader.TileMode.CLAMP,
            )
        } else {
            topMaskPaint.shader = null
        }

        val botStartDistPx = (bottomFadeStartDp * density).coerceIn(0f, hf)
        val botClearDistPx = (bottomFadeClearDp * density).coerceIn(0f, (botStartDistPx - 1f).coerceAtLeast(0f))
        val botStartY = hf - botStartDistPx
        cachedBottomStartY = botStartY
        if (botStartDistPx > 1f) {
            val clearY = hf - botClearDistPx
            val span = (hf - botStartY).coerceAtLeast(1f)
            val cFrac = ((clearY - botStartY) / span).coerceIn(0.08f, 1f)
            val m1 = cFrac * 0.32f
            val m2 = cFrac * 0.68f
            bottomMaskPaint.shader = LinearGradient(
                0f, botStartY, 0f, hf,
                intArrayOf(
                    Color.argb(255, 0, 0, 0),
                    Color.argb(184, 0, 0, 0),
                    Color.argb(68, 0, 0, 0),
                    Color.argb(0, 0, 0, 0),
                    Color.argb(0, 0, 0, 0),
                ),
                floatArrayOf(0f, m1, m2, cFrac, 1f),
                Shader.TileMode.CLAMP,
            )
        } else {
            bottomMaskPaint.shader = null
        }
    }

    fun setTargetId(nextId: String?) {
        val normalized = nextId?.trim().takeUnless { it.isNullOrEmpty() } ?: "chat-primary"
        if (normalized == targetId) return
        if (isAttachedToWindow) {
            LiquidGlassRegistry.unregisterTarget(targetId, this)
            targetId = normalized
            LiquidGlassRegistry.registerTarget(targetId, this)
        } else {
            targetId = normalized
        }
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        frameGeneration += 1L
        lastNotifiedDrawingTime = -1L
        lastScopeScrollDigest = Long.MIN_VALUE
        pendingPostDrawNotify = true
        LiquidGlassRegistry.registerTarget(targetId, this)
        syncScrollListener()
    }

    internal fun cleanupResources() {
        hasActiveObservers = false
        pendingPostDrawNotify = false
        syncScrollListener()
        LiquidGlassRegistry.unregisterTarget(targetId, this)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            sharedSnapshotNode?.discardDisplayList()
        }
        recordedGeneration = 0L
        lastNotifiedDrawingTime = -1L
    }

    override fun onDetachedFromWindow() {
        cleanupResources()
        super.onDetachedFromWindow()
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        if (w != oldw || h != oldh) {
            pendingPostDrawNotify = true
        }
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        // Fabric SurfaceMountingManager.updateLayout owns all child measure() & layout() passes;
        // never re-measure RN children inside parent onMeasure during stack transitions.
        setMeasuredDimension(
            MeasureSpec.getSize(widthMeasureSpec),
            MeasureSpec.getSize(heightMeasureSpec),
        )
    }

    override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
        // No-op: React Native Yoga / Fabric directly assigns child bounds.
    }

    @SuppressLint("MissingSuperCall")
    override fun requestLayout() {
        // No-op: terminate Android LinearLayout requestLayout bubbling so Fabric owns all layout commits.
    }

    override fun onDescendantInvalidated(child: View, target: View) {
        super.onDescendantInvalidated(child, target)
        if (hasActiveObservers && activeCaptureDepth == 0) {
            pendingPostDrawNotify = true
            onTargetContentUpdated()
        }
    }

    override fun dispatchDraw(canvas: Canvas) {
        val w = width
        val h = height
        val hasEdgeFade = (topFadeEndDp > 0.5f || bottomFadeStartDp > 0.5f) && w > 0 && h > 0
        if (hasEdgeFade) {
            ensureEdgeMaskShaders(h)
            val wf = w.toFloat()
            val hf = h.toFloat()
            val saveCount = canvas.saveLayer(0f, 0f, wf, hf, edgeLayerPaint)
            try {
                super.dispatchDraw(canvas)
                if (cachedTopEndPx > 1f && topMaskPaint.shader != null) {
                    canvas.drawRect(0f, 0f, wf, cachedTopEndPx, topMaskPaint)
                }
                if (bottomFadeStartDp > 0.5f && bottomMaskPaint.shader != null) {
                    canvas.drawRect(0f, cachedBottomStartY, wf, hf, bottomMaskPaint)
                }
            } finally {
                canvas.restoreToCount(saveCount)
            }
        } else {
            super.dispatchDraw(canvas)
        }
        if (pendingPostDrawNotify && hasActiveObservers && activeCaptureDepth == 0) {
            pendingPostDrawNotify = false
            onTargetContentUpdated()
        }
    }

    /**
     * Lazily records and returns the shared downsampled hardware [RenderNode] for the current [frameGeneration].
     * All sibling lenses sampling this target on the same frame reuse this single display list in O(1).
     */
    internal fun acquireSharedSnapshot(scale: Float): RenderNode? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return null
        val w = width
        val h = height
        if (w <= 0 || h <= 0) return null

        val node = sharedSnapshotNode ?: RenderNode("JingluoTargetSharedSnapshot").also {
            sharedSnapshotNode = it
        }

        val snapW = max(1, (w * scale).roundToInt())
        val snapH = max(1, (h * scale).roundToInt())
        val gen = frameGeneration

        if (
            recordedGeneration != gen ||
            recordedScale != scale ||
            recordedWidth != snapW ||
            recordedHeight != snapH ||
            !node.hasDisplayList()
        ) {
            node.setPosition(0, 0, snapW, snapH)
            val rec = node.beginRecording(snapW, snapH)
            activeCaptureDepth += 1
            try {
                rec.clipRect(0, 0, snapW, snapH)
                rec.scale(scale, scale)
                draw(rec)
            } finally {
                activeCaptureDepth = max(0, activeCaptureDepth - 1)
                node.endRecording()
            }
            recordedGeneration = gen
            recordedScale = scale
            recordedWidth = snapW
            recordedHeight = snapH
        }
        return node
    }
}

class LiquidGlassTargetModule : Module() {
    override fun definition() = ModuleDefinition {
        Name("JingluoLiquidGlassTarget")

        View(LiquidGlassTargetView::class) {
            Prop("pointerEvents") { view: LiquidGlassTargetView, value: String? ->
                view.setReactPointerEvents(value)
            }
            Prop("targetId") { view: LiquidGlassTargetView, targetId: String? ->
                view.setTargetId(targetId)
            }
            Prop("topFadeClearDp") { view: LiquidGlassTargetView, v: Float? ->
                view.setTopFadeClearDp(v ?: 0f)
            }
            Prop("topFadeEndDp") { view: LiquidGlassTargetView, v: Float? ->
                view.setTopFadeEndDp(v ?: 0f)
            }
            Prop("bottomFadeStartDp") { view: LiquidGlassTargetView, v: Float? ->
                view.setBottomFadeStartDp(v ?: 0f)
            }
            Prop("bottomFadeClearDp") { view: LiquidGlassTargetView, v: Float? ->
                view.setBottomFadeClearDp(v ?: 0f)
            }
            OnViewDestroys { view: LiquidGlassTargetView ->
                view.cleanupResources()
            }
        }
    }
}
