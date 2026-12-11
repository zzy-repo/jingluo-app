/**
 * F09 合并计划里「merge」这一步的纯函数：把归档会话并进本地会话。
 *
 * 规则（与现有合并语义同向，避免同一份数据两条链路给出两种结果）：
 *   - 消息按 id 合并：本地已有的消息**不覆盖**（用户可能已在本机编辑过），只引入归档里多出来的；
 *   - 子分支（`parentId`）保持归档里的原值，因此合并后分支数只会变多、不会把已有分支改向；
 *   - 附件记录按 id 并集（同一份原件不会出现两次）；
 *   - 标题与时间：取归档的值（导入意味着用户接受这份归档的元数据），保留本地 `rootMessageId`
 *     以免把用户当前停留的分支切走；本地没有时用归档的。
 */

import type { ArchiveAttachment, ArchiveMessage, ArchiveSession } from './types.js'

const attachmentKey = (attachment: ArchiveAttachment): string => attachment.id

const unionAttachments = (
  local: readonly ArchiveAttachment[],
  incoming: readonly ArchiveAttachment[]
): readonly ArchiveAttachment[] => {
  const merged = new Map<string, ArchiveAttachment>()
  for (const attachment of local) {
    merged.set(attachmentKey(attachment), attachment)
  }
  for (const attachment of incoming) {
    if (!merged.has(attachmentKey(attachment))) {
      merged.set(attachmentKey(attachment), attachment)
    }
  }
  return [...merged.values()]
}

const mergeMessages = (
  local: readonly ArchiveMessage[],
  incoming: readonly ArchiveMessage[]
): readonly ArchiveMessage[] => {
  const merged = new Map<string, ArchiveMessage>()
  for (const message of local) {
    merged.set(message.id, message)
  }
  for (const message of incoming) {
    const existing = merged.get(message.id)
    if (existing === undefined) {
      merged.set(message.id, message)
    } else if (existing.parentId === message.parentId) {
      // 同一条消息：保留本地正文，但把归档里多出来的附件记录并进来
      merged.set(message.id, { ...existing, attachments: unionAttachments(existing.attachments, message.attachments) })
    }
    // parentId 不同：说明两边是不同分支上的同名消息（不应发生，id 全局唯一），保守地保留本地
  }
  // 稳定顺序：归档顺序 + 本地新增（保证两次合并结果一致）
  const order = new Map<string, number>()
  let index = 0
  for (const message of incoming) {
    order.set(message.id, index++)
  }
  for (const message of local) {
    if (!order.has(message.id)) {
      order.set(message.id, index++)
    }
  }
  return [...merged.values()].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
}

export const mergeSessions = (local: ArchiveSession, incoming: ArchiveSession): ArchiveSession => ({
  id: local.id,
  title: incoming.title,
  rootMessageId: local.rootMessageId ?? incoming.rootMessageId,
  createdAt: local.createdAt,
  updatedAt: Math.max(local.updatedAt, incoming.updatedAt),
  messages: mergeMessages(local.messages, incoming.messages),
  ...(local.extras === undefined && incoming.extras === undefined
    ? {}
    : { extras: { ...(local.extras ?? {}), ...(incoming.extras ?? {}) } }),
})
