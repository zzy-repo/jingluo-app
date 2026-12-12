/**
 * 移动端壳的**日志环形缓冲**（Issue #151 缺口二：日志源）。
 *
 * 为什么需要这个文件：`features.feedback` 的 `preview` 会把 `diagnostics.collect()` 的结果脱敏后交给界面，
 * 但 `feedbackDeps.ts` 原来在没有注入 `collectSnapshot` 时只回 `{ runtime, collected }` —— 没有 `logs` 字段，
 * 于是「共 N 条」永远只能是 0（`readLogCount` 把「没有 logs 字段」按 0 条算，那条注释也是这么写的）。
 * 界面上看起来是「一条日志都没采到」，实际上**是没有任何地方在采**。
 *
 * 这里不做旧的 `src/services/diagnostics/collector.ts` 那套（它连带 IndexedDB、`__ENDPOINTS__`、
 * 体积统计，移动端壳不跑它）。只做最小的一本账：
 *   · `record()` 收一条 `LogEntry`，超出容量就丢最旧的；
 *   · `snapshot()` 交出 `{ runtime, collected, logs }`，形状对齐 `LogSnapshot` 的 `logs` 字段；
 *   · `clear()` 清空（对应「清空本地日志」）。
 *
 * 边界：**纯内存**，刷新/重启即空。持久化不在本单范围（真机走 settings 表是另一件事，见 #116）。
 */
import type { EventKind, LogEntry, LogLevel } from '../logging.js'
import type { NetworkPort } from '../../../../../src/services/net/port.js'

/** 环形缓冲容量：够覆盖一次反馈会话，又不至于把 Web 端内存吃掉。 */
export const MOBILE_LOG_CAPACITY = 300

export type MobileLogInput = {
  readonly kind: EventKind
  readonly level?: LogLevel
  readonly msg: string
  readonly meta?: LogEntry['meta']
}

export type MobileLogBuffer = {
  readonly record: (entry: MobileLogInput) => void
  readonly snapshot: () => Promise<Record<string, unknown>>
  readonly count: () => number
  readonly clear: () => void
}

export const createMobileLogBuffer = (
  options: { capacity?: number; now?: () => number } = {},
): MobileLogBuffer => {
  const capacity = Math.max(1, Math.floor(options.capacity ?? MOBILE_LOG_CAPACITY))
  const now = options.now ?? Date.now
  let entries: LogEntry[] = []

  const record = (input: MobileLogInput): void => {
    const entry: LogEntry = {
      t: now(),
      kind: input.kind,
      level: input.level ?? 'info',
      msg: input.msg,
      ...(input.meta === undefined ? {} : { meta: input.meta }),
    }
    entries.push(entry)
    if (entries.length > capacity) {
      entries = entries.slice(entries.length - capacity)
    }
  }

  return {
    record,
    /**
     * 交出**真实**快照。`logs` 一定是数组（空数组也是真值 0 条），
     * 让界面能区分「采到了 0 条」与「压根没有日志源」——后者是 `collectDiagnostics` 没注入。
     */
    snapshot: async () => ({
      runtime: 'mobile-shell',
      collected: true,
      logs: entries.map((entry) => ({ ...entry })),
    }),
    count: () => entries.length,
    clear: () => {
      entries = []
    },
  }
}

// ──────────────────────────────────────────────────────────────────────────
// 真实事件源（#151 缺口二的补全：缓冲此前只有一条 app_launch，导出的日志等于空）
// 基准的采集器（`collector.ts`）会记 net_request / net_response / net_error、error、app_pause / app_resume 等；
// 移动端壳只接下面三类**自己确实能观测到**的，不撒点、不编数据：
//   · 网络：包一层 `NetworkPort`（所有业务请求都经它），记方法 / 路径 / 状态 / 耗时；
//   · 异常：全局未捕获异常 / 未处理的 Promise 拒绝；
//   · 前后台：RN `AppState`。
// 隐私：只记 `url.host` + `url.path`（**不记 query、headers、body**）；错误信息截断。导出边界还会再过
// `redactExportText()`（见 `buildFeedbackExport`），这里不是唯一一道防线，但源头先不收敏感内容。
// ──────────────────────────────────────────────────────────────────────────
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text)

/** 把 URL 收成 `{ host, path }`：丢弃 query / hash / 账号口令；解析不了就不记地址，只记「未知」。 */
export const describeUrl = (raw: string): { readonly host: string; readonly path: string } => {
  const matched = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#@]*@)?([^/?#:]*)(?::\d+)?([^?#]*)/i.exec(raw.trim())
  if (matched === null) {
    return { host: 'unknown', path: 'unknown' }
  }
  return { host: matched[1] ?? 'unknown', path: clip(matched[2] === undefined || matched[2] === '' ? '/' : matched[2], 200) }
}

const errorKindOf = (error: unknown): string => {
  const kind = typeof error === 'object' && error !== null ? (error as { kind?: unknown }).kind : undefined
  return typeof kind === 'string' ? kind : 'unknown'
}

const statusOf = (error: unknown): number | undefined => {
  const status = typeof error === 'object' && error !== null ? (error as { status?: unknown }).status : undefined
  return typeof status === 'number' && Number.isFinite(status) ? status : undefined
}

const isConditionalCacheHit = (method: string, status: number | undefined): boolean =>
  status === 304 && (method === 'GET' || method === 'HEAD')

/**
 * 包一层 `NetworkPort`，把每次调用记成 `net_request` →（`net_response` | `net_error`）。
 * 行为零改动：返回值 / 抛出的错误原样透传；记日志本身绝不抛（缓冲写入失败不能连累业务请求）。
 */
export const withNetworkLog = (network: NetworkPort, buffer: MobileLogBuffer, now: () => number = Date.now): NetworkPort => {
  const safeRecord = (entry: MobileLogInput): void => {
    try {
      buffer.record(entry)
    } catch {
      /* 诊断不许影响业务 */
    }
  }
  const trace = async <T>(
    kind: 'json' | 'stream',
    request: { readonly url: string; readonly method?: string },
    run: () => Promise<T>,
    statusFrom: (value: T) => number,
  ): Promise<T> => {
    const { host, path } = describeUrl(request.url)
    const method = (request.method ?? 'GET').toUpperCase()
    const startedAt = now()
    safeRecord({ kind: 'net_request', msg: `${method} ${path}`, meta: { method, 'url.host': host, 'url.path': path, stage: kind } })
    try {
      const value = await run()
      const status = statusFrom(value)
      safeRecord({
        kind: 'net_response',
        level: status >= 400 ? 'warn' : 'info',
        msg: `${method} ${path} → ${status}`,
        meta: { method, 'url.host': host, 'url.path': path, 'http.status': status, durationMs: now() - startedAt },
      })
      return value
    } catch (error) {
      const status = statusOf(error)
      if (isConditionalCacheHit(method, status)) {
        safeRecord({
          kind: 'net_response',
          level: 'info',
          msg: `${method} ${path} → 304`,
          meta: { method, 'url.host': host, 'url.path': path, 'http.status': 304, durationMs: now() - startedAt },
        })
        throw error
      }
      safeRecord({
        kind: 'net_error',
        level: 'error',
        msg: `${method} ${path} 失败：${errorKindOf(error)}`,
        meta: {
          method,
          'url.host': host,
          'url.path': path,
          reason: errorKindOf(error),
          ...(status === undefined ? {} : { 'http.status': status }),
          durationMs: now() - startedAt,
        },
      })
      throw error
    }
  }
  return {
    fetchStream: (request, options) => trace('stream', request, () => network.fetchStream(request, options), (response) => response.status),
    fetchJson: <T>(request: Parameters<NetworkPort['fetchJson']>[0], options?: Parameters<NetworkPort['fetchJson']>[1]) =>
      trace('json', request, () => network.fetchJson<T>(request, options), (response) => response.status),
  }
}

type GlobalErrorHost = {
  readonly ErrorUtils?: {
    readonly getGlobalHandler?: () => (error: unknown, isFatal?: boolean) => void
    readonly setGlobalHandler?: (handler: (error: unknown, isFatal?: boolean) => void) => void
  }
  readonly addEventListener?: (type: string, listener: (event: unknown) => void) => void
}

const describeError = (value: unknown): { readonly msg: string; readonly stack?: string } => {
  if (value instanceof Error) {
    return { msg: clip(`${value.name}: ${value.message}`, 300), ...(typeof value.stack === 'string' ? { stack: clip(value.stack, 1200) } : {}) }
  }
  return { msg: clip(typeof value === 'string' ? value : 'non-error value', 300) }
}

/**
 * 全局未捕获异常 → `error` 日志。RN 用 `ErrorUtils`（链式保留原 handler，不吞红屏 / 崩溃上报）；
 * Web 宿主另听 `error` / `unhandledrejection`。返回卸载函数仅供测试；重复安装由调用方避免。
 */
export const installGlobalErrorLog = (buffer: MobileLogBuffer, host: GlobalErrorHost = globalThis as unknown as GlobalErrorHost): void => {
  const record = (value: unknown, source: string, fatal?: boolean): void => {
    const info = describeError(value)
    try {
      buffer.record({
        kind: 'error',
        level: 'error',
        msg: fatal === true ? `[fatal] ${info.msg}` : info.msg,
        meta: { stage: source, ...(info.stack === undefined ? {} : { 'error.stack': info.stack }) },
      })
    } catch {
      /* 诊断不许影响业务 */
    }
  }
  const utils = host.ErrorUtils
  if (typeof utils?.getGlobalHandler === 'function' && typeof utils.setGlobalHandler === 'function') {
    const previous = utils.getGlobalHandler()
    utils.setGlobalHandler((error, isFatal) => {
      record(error, 'ErrorUtils', isFatal === true)
      previous(error, isFatal)
    })
  }
  if (typeof host.addEventListener === 'function') {
    host.addEventListener('error', (event) => record((event as { error?: unknown; message?: unknown }).error ?? (event as { message?: unknown }).message, 'window.error'))
    host.addEventListener('unhandledrejection', (event) => record((event as { reason?: unknown }).reason, 'unhandledrejection'))
  }
}

/** RN `AppState` → `app_pause` / `app_resume`（只在状态真的变化时记） */
export const installAppStateLog = (
  buffer: MobileLogBuffer,
  appState: { readonly currentState: string | null | undefined; readonly addEventListener: (type: 'change', listener: (state: string) => void) => unknown },
): void => {
  let last: string = appState.currentState ?? 'unknown'
  appState.addEventListener('change', (next) => {
    const wasActive = last === 'active'
    const isActive = next === 'active'
    last = next
    if (wasActive && !isActive) {
      buffer.record({ kind: 'app_pause', msg: `app → ${next}` })
    } else if (!wasActive && isActive) {
      buffer.record({ kind: 'app_resume', msg: 'app → active' })
    }
  })
}
