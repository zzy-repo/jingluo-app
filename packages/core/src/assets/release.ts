/**
 * F08 release：解除引用，并在**确实没人用**时回收原件。
 *
 * 两个都会被踩的坑：
 *   1. 按分支路径计数会在切换/删除分支时误删别的分支还在用的原件 —— 所以这里只按
 *      (sessionId, messageId) 缩减（见 refCounts.ts 的口径说明）；
 *   2. 解析没跑完就删字节，「恢复解析」会从中间读到不存在的数据 —— 有未完成进度的附件
 *      **保留原件**并报 `deferred`，等解析完成后再回收。
 *
 * 元数据刻意**不删**：删掉之后，任何残留引用都会变成「无法展示的未知附件」（resolve 抛错）；
 * 留着元数据则降级成「原件缺失」的可见状态，且体积很小。
 */

import { isUploading } from './upload.js'
import { diffRefs, fromRefs, refsOf, removeMessageRefs, removeRefs, removeSessionRefs } from './refCounts.js'
import type { AttachmentDeps, AttachmentRef } from './types.js'
import { DEFAULT_PARSE_PROGRESS_VERSION } from './types.js'

export type ReleaseInput =
  | { kind: 'references'; refs: readonly AttachmentRef[] }
  /** 编辑 / 重新生成替换了一条消息：只按这条消息缩减 */
  | { kind: 'message'; sessionId: string; messageId: string }
  /** 删除整个会话：一次算清，不依赖逐条删除的顺序 */
  | { kind: 'session'; sessionId: string }

export type ReleaseResult = {
  /** 实际被删除的引用（稳定顺序） */
  removed: readonly AttachmentRef[]
  /** 原件已回收的附件 id */
  collected: readonly string[]
  /** 计数仍 > 0、原件保留的附件 */
  retained: readonly { attachmentId: string; remainingRefs: number }[]
  /** 计数已归零但原件暂时保留（解析未完成 / 上传在途） */
  deferred: readonly { attachmentId: string; reason: 'parse-in-progress' | 'upload-in-flight' }[]
}

export const releaseAttachments = async (deps: AttachmentDeps, input: ReleaseInput): Promise<ReleaseResult> => {
  const before = fromRefs(await deps.refs.readAll())
  const after =
    input.kind === 'references'
      ? removeRefs(before, input.refs)
      : input.kind === 'message'
        ? removeMessageRefs(before, input.sessionId, input.messageId)
        : removeSessionRefs(before, input.sessionId)
  const diff = diffRefs(before, after)

  const retained: { attachmentId: string; remainingRefs: number }[] = []
  const deferred: { attachmentId: string; reason: 'parse-in-progress' | 'upload-in-flight' }[] = []
  const collected: string[] = []

  for (const attachmentId of diff.drained) {
    // 「解析没跑完」按默认版本行判断；实现层会回落到任意 `parse-progress@%` 的行，所以
    // 别的版本留下的未完成进度也拦得住（宁可保留原件，也不在半截数据上删字节）。
    const progress = await deps.port.readParseProgress(attachmentId, DEFAULT_PARSE_PROGRESS_VERSION, {
      // 回收判据要保守：旧槽里留着未完成进度，也先别删字节。认领 ≠ 当成缓存命中（这里只判断「有没有」）。
      claimLegacySlot: true,
    })
    if (progress !== undefined && !progress.done) {
      deferred.push({ attachmentId, reason: 'parse-in-progress' })
      continue
    }
    if (isUploading(attachmentId)) {
      deferred.push({ attachmentId, reason: 'upload-in-flight' })
      continue
    }
    await deps.port.deleteOriginal(attachmentId)
    collected.push(attachmentId)
  }

  // 计数仍 > 0 的附件（含本次未被触碰的）：只报出本次受影响的那些
  for (const attachmentId of new Set([...diff.removed.map((ref) => ref.attachmentId), ...diff.drained])) {
    const remaining = refsOf(after, attachmentId).length
    if (remaining > 0) {
      retained.push({ attachmentId, remainingRefs: remaining })
    }
  }

  if (diff.removed.length > 0) {
    await deps.refs.remove(diff.removed)
  }
  return { removed: diff.removed, collected, retained, deferred }
}
