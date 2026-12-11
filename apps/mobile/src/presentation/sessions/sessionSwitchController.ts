/**
 * 会话切换的**原子闸门**（E 线：安卓上点会话就闪退）。
 *
 * ## 它守的是什么
 *
 * 2.0.3（versionCode 51）在 04:44:41/45/51/57 连续四次 `APP CRASH(EXCEPTION)`，栈是
 * `SurfaceMountingManager.addViewAt: failed to insert view [...] into parent [...] at index 0`
 * → `ReactClippingViewManager.addView` → `The specified child already has a parent`。
 * 也就是说：Fabric 在挂载阶段被要求把一个**还挂在旧父节点上**的视图插进新的 ScrollView，
 * 安卓主线程直接抛 `IllegalStateException`，JS 层 `try/catch` 根本接不住（异常在 native 抛）。
 *
 * 触发路径已用真机（`fc987824`，2.0.3 / versionCode 51）逐步排除确认，见 `tests/unit/e-line-*.test.mjs`
 * 与交付报告：**只有「抽屉还挂在树上（退场动画在飞）」+「同一条路由被 `router.replace` 换掉」**
 * 同时成立才崩；单纯关抽屉、单纯换路由、关抽屉后 `push` 到别的路由都不崩。
 *
 * ## 为什么闸门能消除它
 *
 * 把「切换会话」从「两步互相赛跑的动作」变成**一次原子操作**：
 *
 *   1. `request(target)` —— 同步占位。已经在飞就返回 `false`，**连续快速点击只认第一次**
 *      （以前每点一次就 `replace` 一次，多次 `replace` 叠加会把两条路由树同时往挂载队列里塞）；
 *   2. 调用方拿到 `true` 之后先把抽屉**退出挂载**（`useChatDrawerTransition.dismissNow()`）；
 *   3. 抽屉确认不再挂载（`mounted === false` 的那次提交之后）才调 `takeReady()` 放出**一次**导航。
 *
 * 顺序固定、且每一步只放一次 —— 到 `router.replace` 发生时，抽屉子树（含它的 ScrollView
 * 与那条原生驱动动画）已经整体消失，没有「挂在旧父节点上的视图」可以再被插一次。
 *
 * ## 为什么是纯函数对象
 *
 * 本目录零平台依赖（见 `index.ts` 文件头），闸门不碰 React、不碰路由、不看时钟：
 * 「连续点击只触发一次切换」这条不变量因此可以脱离真机与渲染器直接单测。
 */

/** 会话切换闸门。`'new'` 是「开启新对话」这个目标的哨兵值（与路由 `?sessionId=new` 同口径）。 */
export interface SessionSwitchController {
  /** 正在切换的目标；`null` = 没有在飞的切换。 */
  readonly pendingTarget: string | null
  /**
   * 请求切到 `target`。
   *
   * @returns `true` = 本次被接受（调用方必须让抽屉退出挂载）；`false` = 已经有一次在飞，本次丢弃。
   */
  readonly request: (target: string) => boolean
  /**
   * 抽屉确认不再挂载后调用：放行**一次**导航。
   *
   * @returns 被放行的目标；没有在飞的切换则 `null`（重复调用第二次一定拿到 `null`）。
   */
  readonly takeReady: () => string | null
  /** 放弃在飞的切换（导航失败、页面卸载）。 */
  readonly reset: () => void
}

/**
 * 新建一个闸门。每次「页面实例」持有一个（`useRef`），不要跨实例共享 ——
 * 共享会让 A 页面的在飞占位把 B 页面的点击吃掉。
 */
export const createSessionSwitchController = (): SessionSwitchController => {
  let pending: string | null = null
  return {
    get pendingTarget(): string | null {
      return pending
    },
    request(target: string): boolean {
      if (pending !== null) return false
      pending = target
      return true
    },
    takeReady(): string | null {
      const target = pending
      pending = null
      return target
    },
    reset(): void {
      pending = null
    },
  }
}
