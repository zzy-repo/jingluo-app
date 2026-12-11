/**
 * 会话存储的**三方共用序列化口径**（W10-06：统一 W9-06 登记的 D1 / D2 / D3）。
 * 真源在本文件；根 `src/services/chat/storage/integrity.ts` 只是一行 `export *` 门面。
 *
 * 为什么要有这个文件：Fake（`tests/helpers/fake-repository.mjs`）、IDB（`chat/db.ts`）、
 * SQLite（`infrastructure/storage/sqlite/repository.ts`）三个后端各自序列化同一份会话，
 * 历史上对下面三件事的口径不同 —— 同一份数据存进去，读回来的**键形状**不一样：
 *
 *  · **D1 显式 `undefined` 属性**：SQLite 的 `payload` 是 JSON 文本，`JSON.stringify` 会丢 undefined 键；
 *    Fake / IDB 走 structured clone，会把 `{ a: 1, b: undefined }` 原样存成带 `b` 键的对象。
 *  · **D2 `SessionSummary.pinnedAt: null`**：Fake / IDB 的摘要保留 `pinnedAt: null`，SQLite 省略该键。
 *    这不只是「键形状」问题：列表 UI 用 `'pinnedAt' in summary` / `!== undefined` 判定置顶，
 *    有 `null` 的一侧会把**未置顶**的会话画成置顶、排序按 `?? 0` 挪到顶上。
 *  · **D3 非整数时间戳**：SQLite 的具名列是 INTEGER，写入前 `asInteger` 校验 → 抛 `StorageIntegrityError`
 *    （失败关闭，不静默截断）；Fake / IDB 不做列投影，把 `1_700_000_000_123.5` 原样收下。
 *
 * 现在三件事各自只有一个答案，并且**只有这一处写法**（三方都调这里的函数，不许各写一份）：
 *
 *  D1 显式 `undefined` **不落盘** —— `withoutUndefined` 深剥 `undefined` 键。
 *     不引入假数据（不把 undefined 补成 null）：剥掉之后「没有这个键」才是真相。
 *  D2 可选字段**缺键即未置顶** —— 摘要只写数字，`null` / `undefined` 一律不出键（见 `toSessionSummary`）。
 *     会话**详情**仍原样保留显式 `null`（payload 保真是详情的第一要求）；
 *     不对称是刻意的：详情是「存进去什么读回什么」，摘要是投影。
 *  D3 时间戳**必须是非负整数毫秒** —— 非整数 / 负数 / NaN 一律 `StorageIntegrityError` 失败关闭。
 *
 * ## 零依赖约束（别顺手加 import）
 *
 * `tests/helpers/fake-repository.mjs` 会被用例**静态** import，而 `.js→.ts` 解析 hook 是之后才装的。
 * 本模块一旦 import 任何东西（哪怕 `../types.js`），helper 就变成「必须先装 hook 才能 import」的脆弱件。
 * 所以这里只用 TS 类型 + 标准库，零 import；需要类型时用 `import type`（编译期擦除，运行时无依赖）。
 */

/**
 * 载荷不自洽（不是「查不到」）：payload 不是合法 JSON、时间戳不是整数、附件 id 不是字符串……
 * 这些只可能来自写坏的库、被别的东西改过的库，或调用方传了不合法数据，必须立刻停，
 * 不能当成空数据继续渲染，也不能静默截断成「看起来对」的值。
 *
 * 定义在 storage 层（而不是 SQLite 适配器里）是因为**三方都要抛同一个类**：
 * 用例的断言是 `error instanceof StorageIntegrityError`，三方各抛各的类就等于三方不一致。
 */
export class StorageIntegrityError extends Error {
  constructor(detail: string) {
    super(`存储内容不自洽：${detail}`)
    this.name = 'StorageIntegrityError'
  }
}

const describeValue = (value: unknown): string => {
  if (value === undefined) {
    return 'undefined（缺键）'
  }
  if (value === null) {
    return 'null'
  }
  if (typeof value === 'number') {
    return Number.isInteger(value) ? `number(${value})` : `非整数 number(${String(value)})`
  }
  if (typeof value === 'string') {
    return `string(${value.length} 字)`
  }
  return typeof value
}

/** 只认 `{}` / `Object.create(null)` 这种平面记录：Date / Blob / Uint8Array 等有原型的东西原样留着。 */
const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const prototype = Object.getPrototypeOf(value) as object | null
  return prototype === Object.prototype || prototype === null
}

const stripUndefinedDeep = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === 'object' && item !== null ? stripUndefinedDeep(item) : item))
  }
  if (!isPlainRecord(value)) {
    return value
  }
  const copy: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) {
      continue
    }
    copy[key] = typeof item === 'object' && item !== null ? stripUndefinedDeep(item) : item
  }
  return copy
}

/**
 * D1：深拷贝并剥掉值为 `undefined` 的对象键（`null` / `false` / `0` / `''` 一律保留 —— 那是真实取值）。
 *
 * 与 JSON 语义的差别（刻意，且比 JSON 更保守）：数组里的 `undefined` **元素**不改成 `null`，
 * 有原型的东西（Date / Blob / Uint8Array）不拆成平面对象。会话数据是 JSON 形状的树，
 * 这两类形状都不出现在合同里；真要出现，宁可留着原值让三方比对当场变红，也不要悄悄改写数据。
 */
export const withoutUndefined = <T>(value: T): T =>
  typeof value === 'object' && value !== null ? (stripUndefinedDeep(value) as T) : value

/** D3：时间戳必须是非负整数毫秒（`pinnedAt: 0` 合法：那是「置顶于 1970」这个真实取值）。 */
export const requireIntegerTimestamp = (value: unknown, what: string): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new StorageIntegrityError(`${what} 必须是非负整数毫秒时间戳，实际 ${describeValue(value)}`)
  }
  return value
}

/**
 * D3 的落点：写入前校验会话上所有会被具名列接住的时间戳。
 *
 * 校验的范围与 SQLite 的列一一对应（`sessions.created_at` / `updated_at` / `pinned_at`、
 * `messages.created_at`），这样「SQLite 会拒的数据」在 Fake / IDB 上也一样被拒 ——
 * 否则同一份数据在某一侧合法、另一侧非法，会变成「迁移到 SQLite 时才炸」的隐性数据债。
 * 其余字段（role / content / status / blocks / files）的形状校验仍只由 SQLite 侧做，
 * 那部分不在 W10-06 的统一范围内（见 W10-06-REPORT.md 的「未做的事」）。
 */
export const assertSessionTimestamps = (session: unknown): void => {
  if (typeof session !== 'object' || session === null) {
    throw new StorageIntegrityError(`会话不是对象（收到 ${describeValue(session)}）`)
  }
  const record = session as Record<string, unknown>
  requireIntegerTimestamp(record.createdAt, '会话 createdAt')
  requireIntegerTimestamp(record.updatedAt, '会话 updatedAt')
  const pinnedAt = record.pinnedAt
  if (pinnedAt !== undefined && pinnedAt !== null) {
    requireIntegerTimestamp(pinnedAt, '会话 pinnedAt')
  }
  const messages = record.messages
  if (!Array.isArray(messages)) {
    // 非数组 messages 的形状错误归 SQLite 侧的 asObject 校验；这里只认「数组就逐条查时间戳」。
    return
  }
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index] as unknown
    if (typeof message !== 'object' || message === null) {
      continue
    }
    const fields = message as Record<string, unknown>
    requireIntegerTimestamp(fields.createdAt, `会话 ${String(record.id)} 的第 ${index} 条消息 createdAt`)
  }
}
