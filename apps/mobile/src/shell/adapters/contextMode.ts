/**
 * 移动端读取「上下文增强模式」的**唯一入口**（V1 = 纯窗口，见 `@jingluo/contracts/contextMode`）。
 *
 * ── 为什么要有这一层（而不是让装配层直接读契约常量）──────────────────────────────
 * 装配层（`productionAssembly` / `compactionDeps`）需要知道「要不要装重型依赖」，但**怎么读**这个值
 * 是宿主的私事：V2 要从用户设置里读（异步、可变、还可能是脏数据），V1 则固定为缺省档。
 * 如果把读法写进契约，契约就会反向依赖设置存储；如果写死在各个装配点，
 * 就会出现「同一个开关在三个文件里各读一次、各自缓存一份」的经典漂移。
 * 所以：契约给**类型 + 缺省值**，本文件给**读口**，装配层只调这一个函数。
 *
 * ── 「现读」纪律（这条别改成常量）────────────────────────────────────────────────
 * `readContextEnhancementMode()` **每次调用都重新求值**：V2 用户改了设置、或者降级开关被打开，
 * 下一次装配 / 下一次调度就应当按新值走。装配期把它快照成模块级 `const` 会让它变成
 * 「重启 App 才生效」的假开关 —— 那等于把「能不能关掉增强能力」这件事交给了进程生命周期。
 *
 * ── V2 从哪里读用户设置（**现在刻意留空**）────────────────────────────────────────
 * V2 只需要在装配入口调一次 {@link setContextEnhancementModeReader}，传一个
 * 「读设置表 → 校验 → 返回 `ContextEnhancementMode`」的函数即可，本文件不需要改：
 *
 *     // V2（设置页接线后）：
 *     setContextEnhancementModeReader(() => readCachedEnhancementSetting())
 *
 * 三条约束写在这里，免得 V2 忘记：
 *   1. 读函数**不许抛**（它跑在聊天主链路的水位判定之前，抛一次就等于聊天发不出去）；
 *   2. 读不出来 / 值不认识 ⇒ 返回 `null` 或让本层回落到 `window-only`，
 *      **绝不允许**「读失败就当开着」—— 那会让一个坏设置把压缩请求全放出去；
 *   3. 返回的不是合法模式时本层会打消一条 warn，然后按缺省档处理。
 */
import {
  DEFAULT_CONTEXT_ENHANCEMENT_MODE,
  isContextEnhancementMode,
  type ContextEnhancementMode,
} from '@jingluo/contracts/contextMode'

/** 设置读函数：返回 `null` / `undefined` = 「这一版没有设置可读」（V1 的常态）。 */
export type ContextEnhancementModeReader = () => unknown

let userSettingReader: ContextEnhancementModeReader | null = null

/**
 * 装上 / 拆掉「从用户设置读模式」的口子（V2 装配入口调；V1 谁都不调）。
 *
 * 传 `null` 对应用例的隔离与「回到缺省档」。
 */
export const setContextEnhancementModeReader = (read: ContextEnhancementModeReader | null): void => {
  userSettingReader = read
}

/**
 * 现读当前生效的上下文增强模式。
 *
 * **永不抛**：这是聊天链路上的取值器（`compactionDeps` 入口、Web 引擎装配都会调它），
 * 让它抛等于「一个读不出来的设置把主聊天打死」，与 Fail-Open 红线冲突。
 * 读不到 / 值不合法 ⇒ 回落 `DEFAULT_CONTEXT_ENHANCEMENT_MODE`（= `window-only`，最安全的一档）。
 */
export const readContextEnhancementMode = (): ContextEnhancementMode => {
  const reader = userSettingReader
  if (reader !== null) {
    let raw: unknown
    try {
      raw = reader()
    } catch (error) {
      console.warn('[context] 读上下文增强模式设置失败，按缺省档（window-only）处理', {
        reason: error instanceof Error ? error.message : String(error),
      })
      return DEFAULT_CONTEXT_ENHANCEMENT_MODE
    }
    if (isContextEnhancementMode(raw)) {
      return raw
    }
    if (raw !== null && raw !== undefined) {
      // 脏值只在真读到东西时才报（V1 的 reader 都没装，不该刷屏）
      console.warn('[context] 上下文增强模式取值不合法，按缺省档（window-only）处理', { raw: String(raw) })
    }
  }
  return DEFAULT_CONTEXT_ENHANCEMENT_MODE
}
