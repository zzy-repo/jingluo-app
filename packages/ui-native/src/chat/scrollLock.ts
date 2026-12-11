/**
 * 「上滑脱离底部锁定」的**阈值判断**（纯函数，零依赖、零时钟、零滚动 API）。
 *
 * 为什么单独一个文件、而且不 import react-native：
 *   1. 这条判断决定了「新消息要不要把视野一起带走」，是聊天页最容易做错的一件事 ——
 *      做错的两种样子都很难看：用户在读历史，一个 token 就把他弹回底部；或者用户明明在底部，
 *      新消息却堆在下面不跟。所以它必须是**能被 node:test 直接覆盖**的纯函数，而不是散在
 *      组件回调里的一行魔法数字。
 *   2. 滚动库（FlashList / 屏幕侧的 scrollToEnd）不归本包写：本包只把「现在算不算在底部」
 *      算出来交出去。谁滚、滚多少、要不要动画，是 shell 的事。
 *
 * 阈值取 64px（`JUMP_TO_BOTTOM_THRESHOLD_PX`，与 R5.1/R6 `BOTTOM_THRESHOLD` 及 ViewModel 同口径）：
 * 手指按下时列表会先位移几像素、橡皮筋回弹与高刷新惯性滚动也会有偏差，64px 既能避免按钮抖动，
 * 又能确保用户上滑脱离底部后立即锁住阅读锚点，绝不被下方流式吐字抢夺焦点。
 *
 * 判据是 `contentHeight - viewportHeight - offsetY <= threshold`（剩余可滚距离），不是
 * `offsetY`，也不是「最后一条是否可见」：内容高度随流式文本增长，只有相对底部的**距离**是稳定的。
 */

/** 距底多少像素仍算「在底部」。与 apps/mobile 的 ViewModel 同口径，改这里要同步改那边。 */
export const JUMP_TO_BOTTOM_THRESHOLD_PX = 64
export const BOTTOM_THRESHOLD = JUMP_TO_BOTTOM_THRESHOLD_PX

export interface ScrollMetrics {
  readonly offsetY: number
  readonly contentHeight: number
  readonly viewportHeight: number
}

/**
 * RN 滚动事件里本包用到的**结构子集**。
 * 故意用结构类型而不是 `NativeSyntheticEvent<NativeScrollEvent>`：这样本文件不 import
 * react-native，node:test 能直接喂一个普通对象；而 FlashList/ScrollView 的真实事件在
 * 结构上就能赋值进来（不需要断言）。
 */
export interface ScrollEventLike {
  readonly nativeEvent: {
    readonly contentOffset: { readonly y: number }
    readonly contentSize: { readonly height: number }
    readonly layoutMeasurement: { readonly height: number }
  }
}

/** 剩余可滚距离（到底部还差多少像素）。负数（橡皮筋过滚）一律归零。 */
export const distanceFromBottom = (metrics: ScrollMetrics): number =>
  Math.max(0, metrics.contentHeight - metrics.viewportHeight - metrics.offsetY)

/** 是否贴底：距底 ≤ 阈值（含刚好贴底）。内容比视口还短时恒为 true。 */
export const isAnchoredToBottom = (
  metrics: ScrollMetrics,
  threshold: number = JUMP_TO_BOTTOM_THRESHOLD_PX,
): boolean => distanceFromBottom(metrics) <= threshold

/** 从 RN 的 scroll 事件里取出三个数（其余字段一律不往下传，避免把事件对象泄漏到 UI 层） */
export const readScrollMetrics = (event: ScrollEventLike): ScrollMetrics => ({
  offsetY: event.nativeEvent.contentOffset.y,
  contentHeight: event.nativeEvent.contentSize.height,
  viewportHeight: event.nativeEvent.layoutMeasurement.height,
})
