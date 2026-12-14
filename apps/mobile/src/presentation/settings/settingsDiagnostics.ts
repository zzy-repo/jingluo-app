/**
 * 设置页诊断面包屑与轻量 JS 主线程卡顿看门狗（Issue #413）。
 *
 * 设计约束：
 *  - 零用户隐私：只记录枚举级子页名、路由名、模糊开关与卡顿毫秒数；
 *  - 零平时噪声：正常操作只写 `nav` 级离线遥测环；仅在前台检测到 JS 主线程阻塞 ≥ 2000ms 时
 *    写入 `warn` 级脱敏事件与 `recentBugDiagnostics.record('settingsUiStall')`，使其进入用户反馈 `recentEvents`；
 *  - 切后台自动暂停计数，恢复前台重置基线，杜绝后台挂起导致的假卡顿误报。
 */
import { AppState } from 'react-native'
import { record, recordAction } from '../../shell/logging.js'
import { recentBugDiagnostics } from '../../shell/recentBugDiagnostics.js'

export const SETTINGS_STALL_TICK_MS = 1000
export const SETTINGS_STALL_THRESHOLD_MS = 2000

export interface SettingsStallEvent {
  readonly page: string
  readonly lastAction: string
  readonly stallMs: number
}

export interface SettingsStallMonitorOptions {
  readonly initialPage: string
  readonly tickMs?: number
  readonly thresholdMs?: number
  readonly now?: () => number
  readonly setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>
  readonly clearIntervalFn?: (handle: ReturnType<typeof setInterval>) => void
  readonly onBreadcrumb?: (action: string, meta: Readonly<Record<string, string>>) => void
  readonly onStall?: (event: SettingsStallEvent) => void
}

export interface SettingsStallMonitor {
  markBreadcrumb(action: string, page?: string): void
  setForeground(active: boolean): void
  tick(): void
  dispose(): void
  readonly lastState: () => { readonly page: string; readonly lastAction: string }
}

const SAFE_TOKEN = /^[a-zA-Z0-9._:/=-]{1,64}$/
const sanitizeToken = (raw: string, fallback: string): string => {
  const trimmed = raw.trim()
  return SAFE_TOKEN.test(trimmed) ? trimmed : fallback
}

export function createSettingsStallMonitor(options: SettingsStallMonitorOptions): SettingsStallMonitor {
  const tickMs = options.tickMs ?? SETTINGS_STALL_TICK_MS
  const thresholdMs = options.thresholdMs ?? SETTINGS_STALL_THRESHOLD_MS
  const now = options.now ?? Date.now
  const setIntervalFn = options.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms))
  const clearIntervalFn = options.clearIntervalFn ?? ((handle) => clearInterval(handle))

  let currentPage = sanitizeToken(options.initialPage, 'home')
  let lastAction = 'settings:open'
  let foreground = true
  let lastTickAt = now()
  let disposed = false

  const emitBreadcrumb = (action: string, page: string): void => {
    const safeAction = sanitizeToken(action, 'settings:action')
    const safePage = sanitizeToken(page, 'home')
    currentPage = safePage
    lastAction = safeAction
    try {
      options.onBreadcrumb?.(safeAction, { page: safePage })
    } catch {
      // 观测失败不得影响主交互
    }
  }

  const tick = (): void => {
    if (disposed) return
    const current = now()
    const elapsed = current - lastTickAt
    lastTickAt = current
    if (!foreground) return
    const stallMs = elapsed - tickMs
    if (stallMs >= thresholdMs) {
      try {
        options.onStall?.({
          page: currentPage,
          lastAction,
          stallMs: Math.round(stallMs),
        })
      } catch {
        // 观测失败不得影响主交互
      }
    }
  }

  const timer = setIntervalFn(tick, tickMs)
  if (typeof (timer as { unref?: () => void }).unref === 'function') {
    ;(timer as { unref: () => void }).unref()
  }

  return {
    markBreadcrumb(action: string, page?: string): void {
      if (disposed) return
      emitBreadcrumb(action, page ?? currentPage)
    },
    setForeground(active: boolean): void {
      if (disposed || foreground === active) return
      foreground = active
      lastTickAt = now()
    },
    tick,
    dispose(): void {
      if (disposed) return
      disposed = true
      clearIntervalFn(timer)
    },
    lastState: () => ({ page: currentPage, lastAction }),
  }
}

export function recordSettingsBreadcrumb(action: string, page?: string): void {
  const safeAction = sanitizeToken(action, 'settings:action')
  const safePage = page === undefined ? undefined : sanitizeToken(page, 'home')
  try {
    recordAction('nav', safeAction, {
      stage: 'settings',
      ...(safePage === undefined ? {} : { page: safePage }),
    })
  } catch {
    // 观测失败不得影响主交互
  }
}

export function startRuntimeSettingsStallMonitor(initialPage: string): SettingsStallMonitor {
  const monitor = createSettingsStallMonitor({
    initialPage,
    onBreadcrumb: (action, meta) => {
      recordSettingsBreadcrumb(action, meta.page)
    },
    onStall: (event) => {
      recentBugDiagnostics.record('settingsUiStall')
      try {
        record(
          'error',
          'warn',
          `settings.ui.stall page=${event.page} last=${event.lastAction} stallMs=${event.stallMs}`,
          {
            stage: 'settings',
            reason: `stall_${event.page}`,
            page: event.page,
            lastAction: event.lastAction,
            stallMs: event.stallMs,
          },
        )
      } catch {
        // 观测失败不得影响主交互
      }
    },
  })

  const initialState = AppState?.currentState
  if (typeof initialState === 'string' && initialState !== 'active') {
    monitor.setForeground(false)
  }
  const sub =
    typeof AppState?.addEventListener === 'function'
      ? AppState.addEventListener('change', (nextState) => {
          monitor.setForeground(nextState === 'active')
        })
      : null

  return {
    markBreadcrumb: monitor.markBreadcrumb,
    setForeground: monitor.setForeground,
    tick: monitor.tick,
    lastState: monitor.lastState,
    dispose(): void {
      sub?.remove?.()
      monitor.dispose()
    },
  }
}
