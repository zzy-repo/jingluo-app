/**
 * 跨平台「分享 / 复制」—— `Share.share` 的**唯一落点**（原生 / DOM 两条实现，DOM 再降一层）。
 *
 * ## 为什么必须这一层
 *
 * react-native-web 的 `Share` **不是**空实现（与同批修的 `Alert` 不同，那个整份只有
 * `class Alert { static alert() {} }`）。RNW 0.21.4 的实现是真的调浏览器 API：
 *
 * ```js
 * if (window.navigator.share !== undefined) {
 *   return window.navigator.share({ title, text, url })
 * } else {
 *   return Promise.reject(new Error('Share is not supported in this browser'))
 * }
 * ```
 *
 * 也就是说它是「**有实现、但依赖 `navigator.share`**」这一类：Web Share API 只在**移动端浏览器**
 * （Chrome for Android、Safari iOS）与 ChromeOS 上有；**桌面 Chrome / Edge（Windows、Linux）、
 * 桌面 Firefox 一律没有** `navigator.share`。于是桌面 Web 上：
 *
 *   1. 设置页「开发团队社媒」（抖音号）复制；
 *   2. 「我的邀请」邀请码复制（`wallet/inviteCopyAdapter.ts`）；
 *   3. 聊天气泡的复制兜底（`chat/chatClipboard.ts`，那条链在 DOM 宿主上先试剪贴板端口，本来就不会走到 Share）；
 *      这两处历史写法都是 `Share.share(...).catch(() => undefined)` —— reject 被吞掉，
 *      界面因此**完全静默**：点了没反应、没提示、也什么都没复制。
 *
 * 这**不是功能回归**：基准（Capacitor 原生 App）里 `Share` 走真系统分享面板，本来就好用；
 * 是「同一套源码跑进 RN Web」这个部署形态新引入的坑。所以修法是「让 Web 也能用」。
 *
 * ## 口径（与 `appAlert.tsx` 同一套范式：原生原样透传，DOM 自建降级）
 *
 *   · **原生**：原样交给 RN 的 `Share.share(content)` —— 入参、返回的 `action` 一字不改。
 *     原生端不会走到降级：那里 `isDomHost()` 为 `false`，`copyToClipboard` 直接返回 `false`。
 *   · **DOM 宿主**：先照旧交给 `Share.share`（RNW 会转给 `navigator.share`，移动端浏览器上就是
 *     真正的系统分享面板）。它 reject（桌面浏览器没有该 API 的正常情况）或抛错时，
 *     **降级为「写剪贴板 + 轻提示」**：剪贴板复用壳里同一个真实现 `browserClipboardHost()`
 *     （`src/infrastructure/platform/clipboardAudioPortWeb.ts`，内部已含
 *     `navigator.clipboard` → `document.execCommand('copy')` 的退档），不另造一套。
 *     两层都不通才报「复制失败」轻提示 —— **绝不什么都不做**。
 *   · 用户在系统面板里**主动取消**（`AbortError` / `dismissedAction`）不算失败：不降级、不复制、不弹提示。
 *   · **不用** `window.alert` / `window.prompt`，也不自拼一个假分享面板。
 *
 * ## 轻提示为什么挂根部
 *
 * `showShareToast` 是模块级单例（同一时刻只有一条），由根部 `<AppShareToastHost />` 渲染 ——
 * 一份即可，多挂一份会把同一句提示画两遍。自动消失的定时器写在宿主里
 * （取 `tokens.motion.toastVisibleMs`），因为 `ui-native` 的 `Toast` 是**纯展示**组件（自带定时器的是宿主）。
 *
 * ## 与历史 worktree 的差异（`D:/repos/jingluo-s3` 的 `08c698b5`，本文件是手工移植）
 *
 * 那份 patch 的基线比当前 HEAD 老，几处路径与能力名当时还不存在，本次按当前 HEAD 重接：
 *   · 剪贴板端口路径：那份写的是 `../../../../src/infrastructure/platform/…`（它叠在更老的树上），
 *     当前 HEAD 的真实位置是 `apps/mobile/src/infrastructure/platform/…` ⇒ `../infrastructure/…`；
 *   · `document` 判据：那份自己声明 `LegacyDocument` 形状并手写 `execCommand('copy')` 兜底；
 *     当前 HEAD 的 `browserClipboardHost()` 已经把这两件事做完了（含非安全上下文退档），
 *     所以这里**删掉整段自造 DOM 兜底**，只调端口 —— 少一份第二实现，也多一份门禁可审计；
 *   · 平台判据：那份用「有没有 `document`」，这里用 ui-native 的 `isDomHost()`（同义，但全仓一个真源）。
 */
import type { ReactNode } from 'react'
import { useEffect, useSyncExternalStore } from 'react'
import { Share } from 'react-native'

import { isDomHost, TEST_IDS, Toast, useTokens } from '@jingluo/ui-native'

import { browserClipboardHost } from '../infrastructure/platform/clipboardAudioPortWeb.js'

/** RN `Share.share` 的入参形状（`{url}` 或 `{message}` 至少给一个），直接从 RN 的类型取，避免重复声明 */
type ShareContent = Parameters<typeof Share.share>[0]

export interface AppShareContent {
  readonly title?: string
  readonly message?: string
  readonly url?: string
}

/**
 * 分享的最终结果。调用方按 `kind` 判断「到底发生了什么」，不要靠猜：
 *   · `shared`    —— 系统分享面板完成；
 *   · `dismissed` —— 用户在系统面板里主动取消（不是失败，不该报错）；
 *   · `copied`    —— 宿主没有系统面板，已降级为「写进剪贴板 + 轻提示」；
 *   · `failed`    —— 两条路都不通（附原因）。
 */
export type AppShareOutcome =
  | { readonly kind: 'shared' }
  | { readonly kind: 'dismissed' }
  | { readonly kind: 'copied' }
  | { readonly kind: 'failed'; readonly reason: string }

export interface AppShareOptions {
  /** 降级复制成功时的轻提示文案。不给用默认（与 `src/i18n/zh.ts` 的 `copied` 同文案） */
  readonly copiedMessage?: string
  /** 复制失败时的轻提示文案。不给用默认（与 `src/i18n/zh.ts` 的 `copyFailed` 同文案） */
  readonly failedMessage?: string
}

/** 与 `src/i18n/zh.ts:43` 的 `copied` 同文案：本层拿不到 `t`，调用方能给就给（推荐显式传 `t('copied')`） */
const DEFAULT_COPIED_TEXT = '已复制'
/** 与 `src/i18n/zh.ts:44` 的 `copyFailed` 同文案 */
const DEFAULT_COPY_FAILED_TEXT = '复制失败，请长按或选中文本后复制'

/* ── 轻提示：模块级单例（只有一条，后来者顶掉前者） ─────────────────────────── */

export interface AppShareToast {
  readonly id: number
  readonly message: string
  readonly tone: 'info' | 'danger'
}

let toastSeq = 1
let currentToast: AppShareToast | null = null
const toastListeners = new Set<() => void>()

const notifyToast = (): void => {
  for (const listener of toastListeners) {
    listener()
  }
}

/** 供 `useSyncExternalStore` 订阅（宿主组件用；业务代码不需要它） */
export const subscribeAppShareToast = (listener: () => void): (() => void) => {
  toastListeners.add(listener)
  return () => {
    toastListeners.delete(listener)
  }
}

/** 当前要显示的提示（没有就是 `null`）。引用稳定，可直接当 `useSyncExternalStore` 的快照 */
export const peekAppShareToast = (): AppShareToast | null => currentToast

/**
 * 按 id 关掉一条提示：用户在 `toastVisibleMs` 内又分享了一次时，旧的定时器不该把新的那条清掉
 * —— 所以清空必须带 id，对不上就不动。
 */
export const dismissAppShareToast = (id: number): void => {
  if (currentToast === null || currentToast.id !== id) {
    return
  }
  currentToast = null
  notifyToast()
}

const showShareToast = (message: string, tone: 'info' | 'danger'): void => {
  currentToast = { id: toastSeq, message, tone }
  toastSeq += 1
  notifyToast()
}

/* ── 剪贴板降级：走壳里那一个真剪贴板端口，不自造第二份 ────────────────────── */

/** 写进剪贴板：`browserClipboardHost()` 为 `null`（宿主没有剪贴板能力）或写入被拒都算失败 */
const copyToClipboard = async (text: string): Promise<boolean> => {
  if (text === '') {
    return false
  }
  const host = browserClipboardHost()
  if (host === null) {
    return false
  }
  try {
    await host.writeText(text)
    return true
  } catch {
    return false
  }
}

/* ── 分享主体 ──────────────────────────────────────────────────────────── */

/** 剪贴板要写的正文：`message` 与 `url` 按顺序各占一行，至少一个非空（绝不放空串或 `[object Object]`） */
const clipboardTextOf = (content: AppShareContent): string => {
  const parts: string[] = []
  if (typeof content.message === 'string' && content.message.length > 0) {
    parts.push(content.message)
  }
  if (typeof content.url === 'string' && content.url.length > 0) {
    parts.push(content.url)
  }
  return parts.join('\n')
}

/**
 * 用户在系统分享面板里**主动取消**时浏览器给的信号（`navigator.share` reject 一个 `AbortError`
 * 的 DOMException）。取消不是失败：既不该报错，也不该顺手把内容塞进剪贴板。
 */
const isDismissal = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null) {
    return false
  }
  return (error as { name?: unknown }).name === 'AbortError'
}

/** 交给 RN `Share.share` 的那份内容（`ShareContent` 是联合类型：`url` / `message` 至少一个必填） */
const systemContentOf = (content: AppShareContent): ShareContent | null => {
  const hasMessage = typeof content.message === 'string' && content.message.length > 0
  const hasUrl = typeof content.url === 'string' && content.url.length > 0
  if (hasMessage && hasUrl) {
    return { title: content.title, message: content.message, url: content.url }
  }
  if (hasMessage) {
    return { title: content.title, message: content.message }
  }
  if (hasUrl) {
    return { title: content.title, url: content.url }
  }
  return null
}

/** 第一层：系统分享面板（原生 = 真原生；DOM 宿主 = RNW 转给 `navigator.share`） */
const shareWithSystem = async (content: ShareContent): Promise<AppShareOutcome> => {
  try {
    const result = await Share.share(content)
    /**
     * RNW 的实现是把 `navigator.share` 的 promise **原样透传**，成功时 resolve 的是 `undefined`
     * （原生端才是 `{ action, activityType }`）。所以这里不能直接读 `result.action`。
     */
    const action = (result as { action?: string } | null | undefined)?.action
    return action === Share.dismissedAction ? { kind: 'dismissed' } : { kind: 'shared' }
  } catch (error) {
    if (isDismissal(error)) {
      return { kind: 'dismissed' }
    }
    const reason = error instanceof Error ? error.message : String(error)
    return { kind: 'failed', reason }
  }
}

/**
 * 分享一段内容 —— **全仓唯一落点**，调用方不要直接 `Share.share`。
 *
 * 流程：系统面板 → （不通时）写剪贴板 + 轻提示。返回 {@link AppShareOutcome} 说明到底发生了什么，
 * 调用方按 `kind` 决定后续（例如 `failed` 时再给一次「手动复制」入口）。
 */
export const shareContent = async (
  content: AppShareContent,
  options: AppShareOptions = {},
): Promise<AppShareOutcome> => {
  const systemContent = systemContentOf(content)
  if (systemContent === null) {
    // 调用方的错：没有内容就没有可分享的东西，fail fast，不静默
    return { kind: 'failed', reason: 'message 与 url 至少要有一个非空字符串' }
  }
  const attempted = await shareWithSystem(systemContent)
  if (attempted.kind !== 'failed') {
    return attempted
  }
  // 非 DOM 宿主 = 原生端：保持改造前行为（只返回失败，不擅自改交互），降级只在 DOM 宿主生效
  if (!isDomHost()) {
    return attempted
  }
  if (await copyToClipboard(clipboardTextOf(content))) {
    showShareToast(options.copiedMessage ?? DEFAULT_COPIED_TEXT, 'info')
    return { kind: 'copied' }
  }
  showShareToast(options.failedMessage ?? DEFAULT_COPY_FAILED_TEXT, 'danger')
  return attempted
}

/**
 * 轻提示宿主。挂在 `app/_layout.tsx` 的根上（与 `ForcedUpdateDialog` / `SessionExpiredNotice` 同级）——
 * 一份即可：`showShareToast` 是模块级单例，多挂一份就会把同一句提示渲染两遍。
 *
 * 原生端也会挂：原生走系统面板、不会触发提示，但挂在那里也无害，不必做平台分支。
 */
export function AppShareToastHost(): ReactNode {
  const tokens = useTokens()
  const toast = useSyncExternalStore(subscribeAppShareToast, peekAppShareToast, peekAppShareToast)
  const visibleMs = tokens.motion.toastVisibleMs
  useEffect(() => {
    if (toast === null) {
      return
    }
    // `ui-native` 的 `Toast` 是纯展示组件（不带定时器），消失时机归宿主
    const timer = setTimeout(() => {
      dismissAppShareToast(toast.id)
    }, visibleMs)
    return () => clearTimeout(timer)
  }, [toast, visibleMs])
  if (toast === null) {
    return null
  }
  return <Toast message={toast.message} tone={toast.tone} testID={TEST_IDS.common.toast} />
}
