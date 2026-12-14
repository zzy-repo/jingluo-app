package expo.modules.jingluonative

import android.animation.ValueAnimator
import android.app.Activity
import android.graphics.RenderEffect
import android.graphics.Shader
import android.os.Build
import android.view.View
import android.view.WindowManager
import android.view.animation.DecelerateInterpolator
import java.lang.ref.WeakReference
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.abs

/**
 * Weak-reference registry connecting [LiquidGlassTargetView] backdrop roots with
 * sibling [LiquidGlassLensView] refracting lenses in the same window.
 *
 * Performance optimizations:
 *  - Pushes `hasActiveObservers` state directly onto [LiquidGlassTargetView] whenever observer count
 *    crosses `0 <-> >0`, so targets with zero active lenses (all of Classic `默认` mode, `chat-route-root`,
 *    `main-route-root`, and closed drawers) detach `OnScrollChangedListener` and perform 0 per-frame work.
 *  - Tracks global UI-thread [offscreenCaptureDepth] across nested [LiquidGlassTargetView] snapshots so
 *    embedded hardware-accelerated `WebView` containers (`skipDuringSnapshot`) short-circuit `dispatchDraw`
 *    during `0.5x` offscreen `RenderNode` capture without corrupting Chromium `HardwareRendererViz` (`AwDrawFn`).
 *  - Suspends background target snapshot invalidations whenever an enclosing route root (`chat-route-root`,
 *    `main-route-root`, or `android.R.id.content`) is occluded under an active modal backdrop `RenderEffect`
 *    blur, preventing overlay `ScrollView`s (e.g. `/settings`, `/models`, `/wallet`, `/login`) from triggering
 *    60px full-screen background blur recompositions on every scroll frame.
 *  - Pixel-quantized `RenderEffect` updates (`0.35px` step threshold) eliminate redundant JNI
 *    `RenderEffect.createBlurEffect` allocations during 120Hz `ValueAnimator` transitions.
 */
internal object LiquidGlassRegistry {
    internal interface LensObserver {
        fun onTargetInvalidated()
    }

    private val targets = ConcurrentHashMap<String, WeakReference<LiquidGlassTargetView>>()
    private val observers = ConcurrentHashMap<String, CopyOnWriteArraySet<LensObserver>>()
    private val offscreenCaptureDepth = AtomicInteger(0)

    private var currentBackdropBlurDp: Float = 0f
    private var lastAppliedRootBlurPx: Float = 0f
    private var backdropBlurAnimator: ValueAnimator? = null
    private val targetBlurDpMap = ConcurrentHashMap<String, Float>()
    private val targetAppliedBlurPxMap = ConcurrentHashMap<String, Float>()
    private val targetBlurAnimators = ConcurrentHashMap<String, ValueAnimator>()
    private val blurInterpolator = DecelerateInterpolator(1.6f)

    fun beginOffscreenCapture() {
        offscreenCaptureDepth.incrementAndGet()
    }

    fun endOffscreenCapture() {
        while (true) {
            val cur = offscreenCaptureDepth.get()
            if (cur <= 0) return
            if (offscreenCaptureDepth.compareAndSet(cur, cur - 1)) return
        }
    }

    fun isOffscreenCapturing(): Boolean = offscreenCaptureDepth.get() > 0

    fun registerTarget(targetId: String, view: LiquidGlassTargetView) {
        if (targetId.isEmpty()) return
        targets[targetId] = WeakReference(view)
        val activeDp = targetBlurDpMap[targetId] ?: 0f
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && activeDp > 0.4f) {
            val density = view.resources.displayMetrics.density.coerceAtLeast(1f)
            val px = (activeDp * density).coerceIn(1f, 84f)
            targetAppliedBlurPxMap[targetId] = px
            runCatching {
                view.setRenderEffect(RenderEffect.createBlurEffect(px, px, Shader.TileMode.CLAMP))
            }
        }
        val activeObservers = hasObservers(targetId)
        view.setHasActiveObservers(activeObservers)
        if (activeObservers) {
            notifyObservers(targetId)
        }
    }

    fun unregisterTarget(targetId: String, view: LiquidGlassTargetView) {
        if (targetId.isEmpty()) return
        view.setHasActiveObservers(false)
        val current = targets[targetId]?.get()
        if (current === view || current == null) {
            targetBlurAnimators.remove(targetId)?.cancel()
            targetAppliedBlurPxMap.remove(targetId)
            targets.remove(targetId)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            runCatching { view.setRenderEffect(null) }
        }
    }

    fun resolveTarget(targetId: String): LiquidGlassTargetView? =
        if (targetId.isEmpty()) null else targets[targetId]?.get()

    fun hasObservers(targetId: String): Boolean {
        if (targetId.isEmpty()) return false
        val set = observers[targetId] ?: return false
        return set.isNotEmpty()
    }

    fun subscribe(targetId: String, observer: LensObserver) {
        if (targetId.isEmpty()) return
        val set = observers.computeIfAbsent(targetId) { CopyOnWriteArraySet() }
        if (set.add(observer) && set.isNotEmpty()) {
            targets[targetId]?.get()?.setHasActiveObservers(true)
        }
    }

    fun unsubscribe(targetId: String, observer: LensObserver) {
        if (targetId.isEmpty()) return
        val set = observers[targetId] ?: return
        set.remove(observer)
        if (set.isEmpty()) {
            observers.remove(targetId, set)
            if (!hasObservers(targetId)) {
                targets[targetId]?.get()?.setHasActiveObservers(false)
            }
        }
    }

    fun notifyObservers(targetId: String) {
        if (targetId.isEmpty()) return
        val set = observers[targetId] ?: return
        if (set.isEmpty()) return
        for (observer in set) {
            observer.onTargetInvalidated()
        }
    }

    /**
     * Returns true when [targetView] sits inside a background subtree currently covered by an active
     * modal backdrop blur (`android.R.id.content` or an ancestor route container like `chat-route-root`).
     * O(depth) pointer walk (~6–10 hops), zero allocations.
     */
    fun isTargetUnderBlurredAncestor(targetView: View): Boolean {
        if (lastAppliedRootBlurPx > 0.5f) return true
        if (targetAppliedBlurPxMap.isEmpty()) return false
        var p = targetView.parent
        while (p is View) {
            if (p is LiquidGlassTargetView) {
                val ancestorBlurPx = targetAppliedBlurPxMap[p.currentTargetId()] ?: 0f
                if (ancestorBlurPx > 0.5f) return true
            }
            p = p.parent
        }
        return false
    }

    private fun refreshAllActiveTargetsAfterUnblur() {
        for ((id, ref) in targets) {
            val view = ref.get() ?: continue
            if (hasObservers(id) && !isTargetUnderBlurredAncestor(view)) {
                view.resumeAfterAncestorUnblur()
            }
        }
    }

    fun capabilities(activity: Activity?): Map<String, Any> {
        val sdk = Build.VERSION.SDK_INT
        val crossWindowBlur = if (sdk >= Build.VERSION_CODES.S) {
            runCatching {
                activity?.windowManager?.isCrossWindowBlurEnabled ?: false
            }.getOrDefault(false)
        } else {
            false
        }
        return mapOf(
            "apiLevel" to sdk,
            "supportsRenderEffect" to (sdk >= Build.VERSION_CODES.S),
            "supportsAgsl" to (sdk >= Build.VERSION_CODES.TIRAMISU),
            "supportsCrossWindowBlur" to crossWindowBlur,
        )
    }

    /**
     * Smoothly animates Android 12+ RenderEffect backdrop blur on the main Activity content
     * (`0dp <-> radiusDp`) so opening/closing sheets and modals never snaps in a single frame.
     */
    fun setMainContentBackdropBlur(activity: Activity?, radiusDp: Float) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || activity == null || activity.isFinishing || activity.isDestroyed) return
        val targetDp = radiusDp.coerceIn(0f, 36f)
        activity.runOnUiThread {
            if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
            runCatching {
                val root = activity.findViewById<View>(android.R.id.content) ?: return@runOnUiThread
                if (!root.isAttachedToWindow) return@runOnUiThread
                val density = activity.resources.displayMetrics.density.coerceAtLeast(1f)
                backdropBlurAnimator?.cancel()
                backdropBlurAnimator = null

                if (abs(currentBackdropBlurDp - targetDp) < 0.35f) {
                    applyRootBlurDp(root, targetDp, density, force = true)
                    return@runOnUiThread
                }

                val durationMs = if (targetDp > currentBackdropBlurDp) 210L else 170L
                backdropBlurAnimator = ValueAnimator.ofFloat(currentBackdropBlurDp, targetDp).apply {
                    duration = durationMs
                    interpolator = blurInterpolator
                    addUpdateListener { anim ->
                        if (activity.isFinishing || activity.isDestroyed || !root.isAttachedToWindow) {
                            anim.cancel()
                            return@addUpdateListener
                        }
                        val value = (anim.animatedValue as? Float) ?: targetDp
                        applyRootBlurDp(root, value, density, force = anim.animatedFraction >= 0.999f)
                    }
                    start()
                }
            }
        }
    }

    /**
     * Smoothly animates Android 12+ RenderEffect blur ONLY on a specific registered [LiquidGlassTargetView]
     * (e.g. `chat-route-root` wrapping `app/index.tsx`), so in-window Expo Router `transparentModal` routes
     * (`(main)`: `/settings`, `/models`, `/wallet`) blur the underlying chat/drawer without blurring themselves.
     */
    fun setTargetBackdropBlur(activity: Activity?, targetId: String, radiusDp: Float) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || activity == null || activity.isFinishing || activity.isDestroyed || targetId.isEmpty()) return
        val targetDp = radiusDp.coerceIn(0f, 36f)
        activity.runOnUiThread {
            if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
            runCatching {
                val density = activity.resources.displayMetrics.density.coerceAtLeast(1f)
                targetBlurAnimators.remove(targetId)?.cancel()
                val startDp = targetBlurDpMap[targetId] ?: 0f
                val view = targets[targetId]?.get()
                if (view == null || !view.isAttachedToWindow || abs(startDp - targetDp) < 0.35f) {
                    applyTargetBlurDp(targetId, view, targetDp, density, force = true)
                    return@runOnUiThread
                }
                val durationMs = if (targetDp > startDp) 210L else 170L
                val animator = ValueAnimator.ofFloat(startDp, targetDp).apply {
                    duration = durationMs
                    interpolator = blurInterpolator
                    addUpdateListener { anim ->
                        if (activity.isFinishing || activity.isDestroyed) {
                            anim.cancel()
                            return@addUpdateListener
                        }
                        val liveView = targets[targetId]?.get()
                        if (liveView == null || !liveView.isAttachedToWindow) {
                            targetBlurAnimators.remove(targetId)
                            anim.cancel()
                            return@addUpdateListener
                        }
                        val value = (anim.animatedValue as? Float) ?: targetDp
                        applyTargetBlurDp(
                            targetId,
                            liveView,
                            value,
                            density,
                            force = anim.animatedFraction >= 0.999f,
                        )
                    }
                    start()
                }
                targetBlurAnimators[targetId] = animator
            }
        }
    }

    private fun applyTargetBlurDp(targetId: String, view: View?, dp: Float, density: Float, force: Boolean = false) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
        val attachedView = if (view != null && view.isAttachedToWindow) view else null
        if (dp <= 0.4f) {
            targetBlurDpMap[targetId] = 0f
            val prevPx = targetAppliedBlurPxMap.remove(targetId) ?: 0f
            if (force || prevPx > 0f) {
                attachedView?.setRenderEffect(null)
                if (prevPx > 0f) {
                    refreshAllActiveTargetsAfterUnblur()
                }
            }
        } else {
            targetBlurDpMap[targetId] = dp
            if (attachedView == null) return
            val px = (dp * density).coerceIn(1f, 84f)
            val prevPx = targetAppliedBlurPxMap[targetId] ?: -10f
            if (force || abs(px - prevPx) >= 1.5f) {
                targetAppliedBlurPxMap[targetId] = px
                attachedView.setRenderEffect(RenderEffect.createBlurEffect(px, px, Shader.TileMode.CLAMP))
            }
        }
    }

    private fun applyRootBlurDp(root: View, dp: Float, density: Float, force: Boolean = false) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || !root.isAttachedToWindow) return
        currentBackdropBlurDp = dp
        if (dp <= 0.4f) {
            currentBackdropBlurDp = 0f
            val wasBlurred = lastAppliedRootBlurPx > 0f
            if (force || wasBlurred) {
                lastAppliedRootBlurPx = 0f
                root.setRenderEffect(null)
                if (wasBlurred) {
                    refreshAllActiveTargetsAfterUnblur()
                }
            }
        } else {
            val px = (dp * density).coerceIn(1f, 84f)
            if (force || abs(px - lastAppliedRootBlurPx) >= 1.5f) {
                lastAppliedRootBlurPx = px
                root.setRenderEffect(RenderEffect.createBlurEffect(px, px, Shader.TileMode.CLAMP))
            }
        }
    }

    fun applyDialogWindowBlur(window: android.view.Window?, radiusPx: Int) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || window == null) return
        runCatching {
            if (radiusPx > 0) {
                window.addFlags(WindowManager.LayoutParams.FLAG_BLUR_BEHIND)
                val attrs = window.attributes
                attrs.blurBehindRadius = radiusPx
                window.attributes = attrs
            } else {
                window.clearFlags(WindowManager.LayoutParams.FLAG_BLUR_BEHIND)
            }
        }
    }
}
