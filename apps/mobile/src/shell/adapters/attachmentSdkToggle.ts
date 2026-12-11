/**
 * Attachment SDK 的开关 + 原生宿主登记处。
 *
 * 范式照抄 `nativeCryptoHostRegistry.ts`（register / get / null 回落）：登记了就可用，没登记
 * 就是「本平台没有原生实现」，**绝不**挂一个假宿主冒充可用（Phase 5 病灶 4）。
 *
 * 两个开关是**两件事**，故意分开：
 *   · `enabled`     —— 功能是否启用。`false` 时客户端把 SDK 请求成 `mode:'fallback'`，
 *                      走的是同一套 `createParserRegistry` 与同一批 `ParserPort`（docx/pdf/txt），
 *                      也就是「和没有本 SDK 时逐字节一致」；**不是**「关掉某个优化」。
 *   · `host` 登记   —— 原生抽取实现是否到场。`enabled:true` 但宿主为 null ⇒ `auto` 会降级并发诊断。
 *
 * 默认值只有 `DEFAULT_ENABLED` 一处（**开**）：初值、`resetAttachmentSdkToggle()` 的回落、
 * 以及本注释的口径全部引用它。以前初值是 `true`、注释写「默认关闭」、reset 又设成 `false`，
 * 三者互相矛盾 —— 冷启动与单测/热重载复位后的行为不同，注释还会把排障带偏。
 *
 * 回滚 = `setAttachmentSdkEnabled(false)`，本模块**会通知订阅者**，所以 UI 侧
 * （`useChatAttachments.ts`）当场重建解析器、回到旧路径，无需重打包、无需重启。
 * 只调 setter 而不重建解析器是没效果的：`createPickedFileParser()` 只在**构造时**读一次开关
 * （`chatAttachmentParser.ts:150`），这也是本模块必须提供订阅的原因。
 */
import type { NativeAttachmentHost } from '@jingluo/attachment-sdk/ports'

/** 默认开：有原生宿主就走原生、没有就 `auto` 自行降级；回滚只改这里（或调 setter）。 */
const DEFAULT_ENABLED = true

let enabled: boolean = DEFAULT_ENABLED
let registeredHost: NativeAttachmentHost | null = null
/** 开关的订阅者（`useSyncExternalStore`）；复位也要能被听见，否则 UI 仍握着旧解析器。 */
const listeners = new Set<() => void>()

/** 当前是否允许走原生抽取路径。 */
export const isAttachmentSdkEnabled = (): boolean => enabled

/**
 * 改开关并通知订阅者。
 *
 * 值没变就不通知：`useSyncExternalStore` 的快照在这条链路上就是个 boolean，
 * 无变化也广播只会白刷一遍渲染（`resetAttachmentSdkToggle()` 常态就是「已经是默认值」）。
 */
export const setAttachmentSdkEnabled = (next: boolean): void => {
  if (enabled === next) {
    return
  }
  enabled = next
  // 复制一份再遍历：监听器里退订/再订阅都不会打乱本次广播。
  for (const listener of [...listeners]) {
    listener()
  }
}

/** 订阅开关变化（给 `useSyncExternalStore` 用）。返回退订函数。 */
export const subscribeAttachmentSdkToggle = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return (): void => {
    listeners.delete(listener)
  }
}

export const getNativeAttachmentHost = (): NativeAttachmentHost | null => registeredHost

/** 传 `null` = 清空（Web / 单测隔离 / 原生模块缺失时如实表达「没有」）。 */
export const registerNativeAttachmentHost = (next: NativeAttachmentHost | null): void => {
  registeredHost = next
}

/**
 * 单测与热重载用：把两个状态都恢复到**默认**（`DEFAULT_ENABLED` + 无宿主），并通知订阅者。
 *
 * 走 setter 而不是直接赋值：复位同样是一次「开关变了」，界面必须跟着换回默认解析器。
 */
export const resetAttachmentSdkToggle = (): void => {
  setAttachmentSdkEnabled(DEFAULT_ENABLED)
  registeredHost = null
}
