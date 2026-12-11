/**
 * 热态增量同步（Delta Sync）契约 —— V1「10 分钟热态镜像」的请求头与常量**唯一真源**。
 *
 * 背景：长对话每轮都重复上传全部历史，公网上行很浪费。方案是 App 仍是唯一真相源，
 * 网关本机保存 10 分钟热态镜像：热态内 App 只发本轮新消息（`delta`），网关还原成完整请求
 * 转发上游；热态失效网关回 `409 context_resync_required`，App 静默用 `full` 重发一次。
 *
 * 本文件只有纯类型与纯常量，必须保持**零 import**（门禁 MONO-CONTRACTS-ZERO）。
 * 头名 / 错误类型的取值必须与网关逐字一致，客户端不改写、不本地化。
 */

/** 请求 / 响应上与热态同步相关的头名（HTTP 头名大小写不敏感，这里取网关文档里的写法）。 */
export const CONTEXT_SYNC_HEADERS = {
  mode: 'X-Context-Mode',
  sessionId: 'X-Session-Id',
  stateId: 'X-Context-State-Id',
  baseSeq: 'X-Context-Base-Seq',
  seq: 'X-Context-Seq',
} as const

/** 请求模式：full = 完整历史；delta = 只带本轮新消息。 */
export type ContextSyncMode = 'full' | 'delta'

/** 本地有效期 9 分钟：比网关 10 分钟 TTL 少 1 分钟，减少撞 409。 */
export const CONTEXT_SYNC_CLIENT_TTL_MS = 9 * 60 * 1000

/** 与网关 apierr.TypeContextResyncRequired 逐字一致。 */
export const CONTEXT_RESYNC_REQUIRED_TYPE = 'context_resync_required'
