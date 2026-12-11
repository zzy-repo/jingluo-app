/**
 * 诊断 adapter 的端口定义（P3-e）：**只有类型 + 纯小函数**，不 import 任何平台 / 采集层代码。
 *
 * 三个端口：
 *   - RedactorPort：把文本 / 结构化对象脱敏后返回（不改入参、不抛错、循环引用安全）；
 *   - LogRingBufferPort：固定容量环形缓冲，满了丢最旧一条并累计 dropped 计数；
 *   - DiagnosticsSinkPort：record 进缓冲 / flush 交给外部写入器 / export 出脱敏后的文本包。
 * 时间一律经注入的 clock（`() => number`），本层不读系统时钟。
 * 现有 collector / transport 的调用路径不动，接线在第二批。
 *
 * 为什么归 contracts（解耦切片 decouple/w1-lane-a-infra）：本文件本来就是「只有类型 + 纯小函数、
 * 零 import」的契约文件 —— 脱敏、环形缓冲、sink 三个端口都说好了形状，没有任何平台 / 采集层代码。
 * 它原先住在根 `src/services/diagnostics/`，移动壳只能相对路径穿透引用；搬到 contracts 之后
 * 移动端走 `@jingluo/contracts/diagnosticsPorts`。旧路径保留一行 `export *` 门面。
 */

export type DiagnosticsLevel = 'debug' | 'info' | 'warn' | 'error'
export type DiagnosticsMetaValue = string | number | boolean

export type DiagnosticsEvent = {
  t: number
  level: DiagnosticsLevel
  msg: string
  meta?: Record<string, DiagnosticsMetaValue>
}

/** record 的入参：t 可省，由 sink 用注入的 clock 补 */
export type DiagnosticsEventInput = Omit<DiagnosticsEvent, 't'> & { t?: number }

export type DiagnosticsExportBundle = {
  format: 'diagnostics-text-bundle'
  /** 已脱敏的文本（每行一条 JSON） */
  text: string
  count: number
  /** 缓冲溢出累计丢弃的条数 */
  dropped: number
}

export type RedactorPort = {
  redact(text: string): string
  redact<T extends object>(value: T): T
}

export type LogRingBufferPort<T> = {
  readonly capacity: number
  readonly size: number
  readonly droppedCount: number
  /** 满了则丢最旧一条（droppedCount + 1） */
  push(item: T): void
  /** 最旧 → 最新 */
  toArray(): T[]
  /** 从最旧端移除 n 条（flush 成功后用），返回实际移除数；不计入 droppedCount */
  removeOldest(count: number): number
  clear(): void
}

export type FlushResult = { ok: boolean; flushed: number }

export type DiagnosticsSinkPort = {
  record(event: DiagnosticsEventInput): void
  /** 把缓冲交给外部写入器；写入失败返回 ok=false 且缓冲原样保留，不抛错 */
  flush(): Promise<FlushResult>
  export(): DiagnosticsExportBundle
}

const SECRET_KEY = /(?:api.?key|token|secret|password|authorization|cookie|signature|credential)/i
const MAX_DEPTH = 8

const walk = (
  redactText: (text: string) => string,
  value: unknown,
  path: object[]
): unknown => {
  if (typeof value === 'string') {
    return redactText(value)
  }
  if (typeof value !== 'object' || value === null) {
    return value
  }
  if (path.includes(value)) {
    return '[Circular]'
  }
  if (path.length >= MAX_DEPTH) {
    return '[Truncated]'
  }
  const next = [...path, value]
  if (Array.isArray(value)) {
    return value.map((item) => walk(redactText, item, next))
  }
  let entries: [string, unknown][]
  try {
    entries = Object.entries(value)
  } catch {
    return '[Unreadable]'
  }
  const out: Record<string, unknown> = {}
  for (const [key, item] of entries) {
    out[key] =
      typeof item === 'string' && SECRET_KEY.test(key) ? '[REDACTED]' : walk(redactText, item, next)
  }
  return out
}

/** 结构化脱敏：返回新值，不改入参；循环引用 / 过深 / 不可读都降级成占位串，不抛错 */
export const redactDeep = <T>(redactText: (text: string) => string, value: T): T =>
  walk(redactText, value, []) as T

/** 用「文本脱敏函数」装配 RedactorPort：字符串走 redactText，对象走 redactDeep */
export const createRedactorPort = (redactText: (text: string) => string): RedactorPort => ({
  redact: ((input: unknown) =>
    typeof input === 'string' ? redactText(input) : redactDeep(redactText, input)) as RedactorPort['redact'],
})
