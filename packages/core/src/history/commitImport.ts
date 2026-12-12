// mod-deps: core/assets（AttachmentMeta 的形状真源）
/**
 * F09 commitImport：在**一个事务**里原子落库，且必须由保护点授权（A10 / B05 / C05）。
 *
 * 三个「不这么做就会出事」的点：
 *   1. **保护点不可省**：`protection` 是必填参数，运行时还会校验「凭据是否由守卫发出」。
 *      删掉/伪造这一步 → `historyImportUnprotected`，一个字节都不写（本文件的写入全部在
 *      `protection.run` 的回调里，模块内没有第二条写路径）。
 *   2. **写前核对摘要**：原件在计划之后被改过（或计划被篡改）时，写进去的字节与归档记录不符；
 *      这在导入后表现为「图片打不开 / 正文是乱码」，且已经落库无法区分。所以先全量核对再写。
 *   3. **失败整体回滚，且不虚报**：半导入（会话有了、原件没写）比失败更糟 —— 用户看到的是
 *      「图片全丢」，而且没有任何提示。任何一步抛错都 rollback，原始错误码如实抛出；而
 *      **回滚本身有残留时**（撤销记录撤不干净），事务停在 `applying`，撤销记录与 journal 都留着，
 *      错误文本里明说「下次启动继续结清」—— 不写成「失败但干净」。
 *
 * 状态机与恢复/迁移/批删**共用一套**（`packages/core/src/data-protection/txn/**`：
 * `staged → applying → committed | rolled-back`，`applying` 未结清前禁止开放写入）。
 * 本模块只管「按计划写」，journal / 撤销记录 / 结清都在 `ImportTransaction` 的实现里，
 * 两者不能各写一套判据（那正是回滚虚报的来源）。
 */

import { isHistoryError, HistoryError, historyFail } from './errors.js'
import { mergeSessions } from './merge.js'
import type { AttachmentMeta } from '../assets/index.js'
import type {
  ArchiveAttachment,
  ArchiveDocument,
  ArchiveSession,
  ImportCommitPorts,
  ImportCommitResult,
  ImportPlan,
  LazyArchiveOriginal,
  ProtectionPort,
} from './types.js'

export type CommitInput = {
  plan: ImportPlan
  document: ArchiveDocument
  originals: ReadonlyMap<string, Uint8Array>
  lazyOriginals?: ReadonlyMap<string, LazyArchiveOriginal>
  readonly onProgress?: (processed: number, total: number) => void | Promise<void>
}

/** 文档里全部附件（按 id 去重），附带它所属会话 id 便于诊断。 */
const collectAttachments = (doc: ArchiveDocument): ReadonlyMap<string, ArchiveAttachment> => {
  const attachments = new Map<string, ArchiveAttachment>()
  for (const session of doc.sessions) {
    for (const message of session.messages) {
      for (const attachment of message.attachments) {
        if (!attachments.has(attachment.id)) {
          attachments.set(attachment.id, attachment)
        }
      }
    }
  }
  return attachments
}

const metaOf = (attachment: ArchiveAttachment): AttachmentMeta => ({
  id: attachment.id,
  name: attachment.name,
  mimeType: attachment.mimeType,
  size: attachment.size,
  // 归档没记录摘要时留空串：宁可让后续 resolve 报「校验失败（按缺失处理）」，
  // 也不要现编一个摘要去骗过校验
  sha256: attachment.sha256 ?? '',
})

const writeAll = async (input: CommitInput, ports: ImportCommitPorts): Promise<ImportCommitResult> => {
  const { plan, document: doc, originals } = input
  const attachments = collectAttachments(doc)
  const planned = new Map(plan.attachments.map((item) => [item.id, item]))

  // 计划与文档必须一一对应：计划被改过就没有「将要发生什么」了，不能按它写库
  for (const item of plan.attachments) {
    if (!attachments.has(item.id)) {
      historyFail('historyImportPlanInvalid', { attachmentId: item.id })
    }
  }
  for (const session of plan.sessions) {
    if (!doc.sessions.some((item) => item.id === session.id)) {
      historyFail('historyImportPlanInvalid', { sessionId: session.id })
    }
  }

  // 写入前核对全部「要写的原件」：摘要不符即整体拒绝（此刻还没有任何写入；懒原件逐条校验后即刻释放缓冲）
  const pendingOriginals = new Map<string, Uint8Array>()
  const pendingLazyOriginals = new Map<string, LazyArchiveOriginal>()
  for (const item of plan.attachments) {
    if (item.action !== 'write') {
      continue
    }
    const attachment = attachments.get(item.id)
    const expected = item.sha256 ?? attachment?.sha256 ?? null
    const lazy = input.lazyOriginals?.get(item.id)
    if (lazy !== undefined) {
      const actual = lazy.sha256 !== undefined ? lazy.sha256 : await ports.hash(await lazy.readBytes())
      if (expected !== null && actual !== expected) {
        historyFail('historyOriginalHashMismatch', { attachmentId: item.id, expected, actual })
      }
      pendingLazyOriginals.set(item.id, lazy.sha256 === actual ? lazy : { ...lazy, sha256: actual })
      continue
    }
    const bytes = originals.get(item.id)
    if (bytes === undefined) {
      historyFail('historyImportPlanInvalid', { attachmentId: item.id, reason: 'missing-bytes' })
    }
    const actual = await ports.hash(bytes)
    if (expected !== null && actual !== expected) {
      historyFail('historyOriginalHashMismatch', { attachmentId: item.id, expected, actual })
    }
    pendingOriginals.set(item.id, bytes)
  }

  const sessionActions = new Map(plan.sessions.map((item) => [item.id, item.action]))
  const written: string[] = []
  const replaced: string[] = []
  const merged: string[] = []
  const skipped: string[] = []
  const missingOriginals: string[] = plan.attachments
    .filter((item) => item.action === 'missing')
    .map((item) => item.id)

  const transaction = await ports.beginTransaction()
  try {
    const attachmentIds = [...planned.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const attachmentWorkCount = attachmentIds.filter((id) => {
      const attachment = attachments.get(id)
      const action = planned.get(id)?.action ?? 'missing'
      return attachment !== undefined && action !== 'keep'
    }).length
    const totalWork = attachmentWorkCount + doc.sessions.length
    let completedWork = 0
    const reportProgress = async (): Promise<void> => {
      await input.onProgress?.(completedWork, totalWork)
    }
    await reportProgress()

    // 先落附件（元数据 + 原件），再落会话：避免出现「会话已存在、附件还没写」的中间态被读到
    const writtenAttachments: string[] = []
    for (const id of attachmentIds) {
      const attachment = attachments.get(id)
      if (attachment === undefined) {
        continue
      }
      const action = planned.get(id)?.action ?? 'missing'
      // keep = 本机已经有这份登记（摘要一致，或本机读不出摘要而同 id 已在）：
      // 既不写原件、也**不写元数据**。写元数据会把本机登记的摘要换成归档里的那份
      // （原件缺失的归档里是空串），等于把好附件降级成「校验失败，按缺失处理」。
      if (action === 'keep') {
        continue
      }
      // 归档里没带原件的附件也要写元数据：否则界面无法显示「原件缺失」的可见降级
      await transaction.putAttachment(metaOf(attachment))
      if (action === 'write') {
        const lazy = pendingLazyOriginals.get(id)
        if (lazy !== undefined) {
          if (transaction.putLazyOriginal !== undefined) {
            await transaction.putLazyOriginal(id, lazy)
          } else {
            await transaction.putOriginal(id, await lazy.readBytes())
          }
          writtenAttachments.push(id)
        } else {
          const bytes = pendingOriginals.get(id)
          if (bytes === undefined) {
            historyFail('historyImportPlanInvalid', { attachmentId: id, reason: 'missing-bytes' })
          }
          await transaction.putOriginal(id, bytes)
          writtenAttachments.push(id)
        }
      }
      completedWork += 1
      await reportProgress()
    }

    for (const session of doc.sessions) {
      const action = sessionActions.get(session.id) ?? 'skip'
      if (action === 'skip') {
        skipped.push(session.id)
        completedWork += 1
        await reportProgress()
        continue
      }
      if (action === 'merge') {
        const local = await transaction.readSession(session.id)
        if (local === undefined) {
          await transaction.putSession(session, 'insert')
          written.push(session.id)
        } else {
          await transaction.putSession(mergeSessions(local, session), 'merge')
          merged.push(session.id)
        }
        completedWork += 1
        await reportProgress()
        continue
      }
      await transaction.putSession(session, action)
      if (action === 'replace') {
        replaced.push(session.id)
      } else {
        written.push(session.id)
      }
      completedWork += 1
      await reportProgress()
    }

    const commitResult: ImportCommitResult = {
      written,
      replaced,
      merged,
      skipped,
      writtenAttachments,
      missingOriginals,
      warnings: plan.warnings,
    }
    await transaction.commit()
    return commitResult
  } catch (error) {
    let rollbackError: unknown
    try {
      await transaction.rollback()
    } catch (thrown) {
      // 回滚失败不能掩盖原始错误：原始错误决定用户看到什么
      rollbackError = thrown
    }
    if (isHistoryError(error)) {
      throw error
    }
    const reason = error instanceof Error ? error.message : String(error)
    /**
     * 「回滚有残留」与「回滚干净」必须分开说（S03 复审第 2 条）。
     *
     * 回滚有残留 = 事务停在 `applying`、撤销记录与 journal 都还在、下次启动会继续结清 ——
     * 这时**不许**把失败讲成「已回到旧数据」。旧实现在这里只记 `rollback: 'failed'`，
     * 而上层/日志很容易读成「失败了，但库是干净的」，正是「回滚虚报」的温床。
     * 所以把残留原文接进 reason：它是用户可读的那句话的一部分，不是日志里的脚注。
     */
    const rollbackFailed = rollbackError !== undefined
    throw new HistoryError('historyTransactionFailed', {
      reason: rollbackFailed
        ? `${reason}；回滚有残留，导入事务仍停在 applying（撤销记录与 journal 已保留，` +
          '下次启动的 settlePending 会继续结清，未结清前不得继续写入）：' +
          (rollbackError instanceof Error ? rollbackError.message : String(rollbackError))
        : reason,
      rollback: rollbackFailed ? 'failed' : 'ok',
    })
  }
}

/**
 * 原子导入。
 *
 * `protection` 为必填：类型上不可省，运行时再挡一次「传了但没发凭据」的实现
 * （例如有人为了省事塞一个 `run: (fn) => fn({verified: true})` 的假端口 —— 那种端口
 * 拿不到守卫的收据形状以外的证据，但至少 `operation` 与 `verified` 必须同时成立，
 * 且本模块不会自己造凭据）。
 */
export const commitImport = async (
  input: CommitInput,
  ports: ImportCommitPorts,
  protection: ProtectionPort
): Promise<ImportCommitResult> => {
  if (protection === undefined || protection === null || typeof protection.run !== 'function') {
    // 保护点被摘掉（或调用方忘了传）：失败关闭，一个字节都不写
    historyFail('historyImportUnprotected', { reason: 'missing-protection-port' })
  }
  return protection.run(async (receipt) => {
    const appendOnly = receipt?.operation === 'import-append-only' && input.plan.strategy === 'skip' &&
      input.plan.sessions.every(({ action }) => action === 'insert' || action === 'skip')
    if (receipt?.verified !== true || (receipt.operation !== 'import-overwrite' && !appendOnly)) {
      historyFail('historyImportUnprotected', { reason: 'receipt-not-verified' })
    }
    return writeAll(input, ports)
  })
}

/** 便于装配侧核对：给定会话列表算出「附件 → 会话」的引用（计划阶段不需要，导出/诊断用）。 */
export const sessionOfAttachment = (session: ArchiveSession, attachmentId: string): string | undefined =>
  session.messages.some((message) => message.attachments.some((attachment) => attachment.id === attachmentId))
    ? session.id
    : undefined
