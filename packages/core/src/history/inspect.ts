/**
 * F09 inspect：归档的「先限制资源、再判定内容」入口（B21 / A11 / C05）。
 *
 * 顺序是这个模块的全部价值，写反就白做：
 *   1. **条目层面**：数量、单条目体积、总体积、路径安全 —— 全部在解码前算，
 *      这样「压缩炸弹 / 十万个条目 / 60 万字节的条目名」在读进内存之前就被拒；
 *   2. **结构层面**：manifest 必须第一个，格式版本与必需能力必须认识（C05：未知关键格式拒绝）；
 *   3. **内容层面**：会话树自洽（父指针悬空、id 重复、角色非法都拒绝）、附件声明与条目一一对应；
 *   4. **可见降级**：引用但没有原件 → 记 `original-missing` 警告，**不报错也不伪造**（E10）。
 *
 * 路径安全的口径（Zip Slip）：拒绝绝对路径、盘符、反斜杠、NUL/控制字符、空段、`.`/`..` 段、
 * 以及超过长度上限的路径。这里不做「规范化后再比较」——那等于承认 `a/../b` 可以进包。
 */

import { decodeArchive } from './archive.js'
import { historyFail } from './errors.js'
import type {
  ArchiveDocument,
  ArchiveEntry,
  ArchiveLimits,
  ArchiveManifest,
  ArchiveSession,
  ArchiveStats,
  ArchiveWarning,
  LazyArchiveOriginal,
} from './types.js'
import { DEFAULT_ARCHIVE_LIMITS } from './types.js'

export type ArchiveInspection = {
  manifest: ArchiveManifest
  document: ArchiveDocument
  originals: ReadonlyMap<string, Uint8Array>
  lazyOriginals?: ReadonlyMap<string, LazyArchiveOriginal>
  stats: ArchiveStats
  warnings: readonly ArchiveWarning[]
}

const isControlCode = (code: number): boolean => code < 0x20 || code === 0x7f

const hasControlChar = (text: string): boolean => {
  for (const char of text) {
    if (isControlCode(char.codePointAt(0) ?? 0)) {
      return true
    }
  }
  return false
}

/** 用于失败详情：控制字符原样打进日志会把整行日志截断/伪造，显示成 `?`。 */
const scrubControlChars = (text: string): string =>
  [...text].map((char) => (isControlCode(char.codePointAt(0) ?? 0) ? '?' : char)).join('')

/**
 * 条目路径是否安全。返回值只用于 detail，判定即「不安全就抛」。
 *
 * 注意 `..` 只按**段**判定：文件名 `a..b.json` 是合法的，`a/../b` 不是。
 */
export const assertPathSafe = (path: string, maxPathBytes: number): void => {
  if (path === '' || path === '.' || path === '..') {
    historyFail('archivePathUnsafe', { path, reason: 'empty-or-dot' })
  }
  if (path.includes('\\')) {
    historyFail('archivePathUnsafe', { path, reason: 'backslash' })
  }
  if (path.startsWith('/') || /^[a-zA-Z]:/.test(path)) {
    historyFail('archivePathUnsafe', { path, reason: 'absolute' })
  }
  if (hasControlChar(path)) {
    // 控制字符可以在某些平台被解释成分隔符 / 截断点，用于绕过上层检查
    historyFail('archivePathUnsafe', { path: scrubControlChars(path), reason: 'control-char' })
  }
  if (path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    historyFail('archivePathUnsafe', { path, reason: 'unsafe-segment' })
  }
  const pathBytes = new TextEncoder().encode(path).byteLength
  if (pathBytes > maxPathBytes) {
    historyFail('archivePathUnsafe', { path: path.slice(0, 64), bytes: pathBytes, limit: maxPathBytes })
  }
}

const countMessages = (sessions: readonly ArchiveSession[]): number =>
  sessions.reduce((total, session) => total + session.messages.length, 0)

const countAttachments = (sessions: readonly ArchiveSession[]): number => {
  const ids = new Set<string>()
  for (const session of sessions) {
    for (const message of session.messages) {
      for (const attachment of message.attachments) {
        ids.add(attachment.id)
      }
    }
  }
  return ids.size
}

/** 会话树自洽：id 唯一、父指针存在、根在集合内、附件记录完整。 */
const assertSessionTree = (session: ArchiveSession, limits: ArchiveLimits): void => {
  if (session.messages.length > limits.maxMessagesPerSession) {
    historyFail('archiveSessionInvalid', { sessionId: session.id, reason: 'too-many-messages', messages: session.messages.length })
  }
  const ids = new Set<string>()
  for (const message of session.messages) {
    if (ids.has(message.id)) {
      historyFail('archiveSessionInvalid', { sessionId: session.id, reason: 'duplicate-message', messageId: message.id })
    }
    ids.add(message.id)
  }
  for (const message of session.messages) {
    if (message.parentId !== null && !ids.has(message.parentId)) {
      // 悬空父指针 = 分支断了：导入后这条消息会掉出当前分支，等于静默丢内容
      historyFail('archiveSessionInvalid', {
        sessionId: session.id,
        reason: 'dangling-parent',
        messageId: message.id,
        parentId: message.parentId,
      })
    }
    if (message.parentId === message.id) {
      historyFail('archiveSessionInvalid', { sessionId: session.id, reason: 'self-parent', messageId: message.id })
    }
    for (const attachment of message.attachments) {
      if (attachment.id === '' || attachment.name.trim() === '') {
        historyFail('archiveSessionInvalid', {
          sessionId: session.id,
          messageId: message.id,
          reason: 'attachment-incomplete',
          attachmentId: attachment.id,
        })
      }
      if (attachment.size < 0) {
        historyFail('archiveSessionInvalid', { attachmentId: attachment.id, reason: 'negative-size' })
      }
    }
  }
  if (session.rootMessageId !== null && !ids.has(session.rootMessageId)) {
    historyFail('archiveSessionInvalid', {
      sessionId: session.id,
      reason: 'root-missing',
      rootMessageId: session.rootMessageId,
    })
  }
}

/** 归档格式路径（`chat_id` 之类）不在这里判：条目路径一律走 `assertPathSafe`。 */
export const inspectArchive = (
  entries: readonly ArchiveEntry[],
  limits: Partial<ArchiveLimits> = {}
): ArchiveInspection => {
  const resolved: ArchiveLimits = { ...DEFAULT_ARCHIVE_LIMITS, ...limits }
  if (entries.length === 0) {
    historyFail('archiveUnreadable', { reason: 'empty' })
  }
  if (entries.length > resolved.maxEntries) {
    historyFail('archiveTooManyEntries', { count: entries.length, limit: resolved.maxEntries })
  }
  const seen = new Set<string>()
  let totalBytes = 0
  for (const entry of entries) {
    assertPathSafe(entry.path, resolved.maxPathBytes)
    if (seen.has(entry.path)) {
      historyFail('archiveEntryDuplicated', { path: entry.path })
    }
    seen.add(entry.path)
    const entryBytes = entry.lazy?.byteLength ?? entry.bytes.byteLength
    if (entryBytes > resolved.maxEntryBytes) {
      // 先拒绝，不先读进内存：`bytes` 已经是读好的（或懒原件仅带元数据），这里保证「绝不继续解码」
      historyFail('archiveEntryTooLarge', {
        path: entry.path,
        bytes: entryBytes,
        limit: resolved.maxEntryBytes,
      })
    }
    totalBytes += entryBytes
    if (totalBytes > resolved.maxTotalBytes) {
      historyFail('archiveTooLarge', { bytes: totalBytes, limit: resolved.maxTotalBytes })
    }
  }

  const decoded = decodeArchive(entries)
  const { document: doc, originals } = decoded
  if (doc.sessions.length > resolved.maxSessions) {
    historyFail('archiveTooManySessions', { count: doc.sessions.length, limit: resolved.maxSessions })
  }
  const sessionIds = new Set<string>()
  for (const session of doc.sessions) {
    if (session.id === '') {
      historyFail('archiveSessionInvalid', { reason: 'empty-session-id' })
    }
    if (sessionIds.has(session.id)) {
      historyFail('archiveSessionInvalid', { reason: 'duplicate-session', sessionId: session.id })
    }
    sessionIds.add(session.id)
    assertSessionTree(session, resolved)
  }

  const warnings: ArchiveWarning[] = []
  const warned = new Set<string>()
  const attachmentIds = new Set<string>()
  for (const session of doc.sessions) {
    for (const message of session.messages) {
      for (const attachment of message.attachments) {
        attachmentIds.add(attachment.id)
        if (warned.has(attachment.id)) {
          // 同一份附件被多条消息引用：提示只报一次（界面按附件列一次即可）
          continue
        }
        if (!originals.has(attachment.id)) {
          warned.add(attachment.id)
          warnings.push({ code: 'original-missing', attachmentId: attachment.id, name: attachment.name })
        } else if (attachment.sha256 === null) {
          warned.add(attachment.id)
          warnings.push({ code: 'original-unverified', attachmentId: attachment.id, name: attachment.name })
        }
      }
    }
  }

  const stats: ArchiveStats = {
    entryCount: entries.length,
    totalBytes,
    sessions: doc.sessions.length,
    messages: countMessages(doc.sessions),
    attachments: countAttachments(doc.sessions),
    originals: originals.size,
    missingOriginals: warnings.filter((warning) => warning.code === 'original-missing').length,
  }
  return {
    manifest: decoded.manifest,
    document: doc,
    originals,
    ...(decoded.lazyOriginals === undefined ? {} : { lazyOriginals: decoded.lazyOriginals }),
    stats,
    warnings,
  }
}
