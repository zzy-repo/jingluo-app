/**
 * 本机已有会话 → 导入计划的 `existing.sessionIds`，以及回执里的「新增 / 合并」计数。
 *
 * 真源：`features.sessions.list()`（`assembleFeatures.ts`）返回 `SessionResult<SessionSummary[]>`，
 * 即 `{ ok: true, value: [{ id, title, ... }] }` 或 `{ ok: false, error }`。
 * 旧实现只认「数组」与「`{ sessions: [...] }`」，认不出 `value`，于是 `existing.sessionIds` 恒为空，
 * 重复导入的会话全被计划成 `insert`，回执谎报「新增 N 个对话」。
 *
 * 失败关闭：读不出来（`ok: false`）或形状认不出，一律抛错，**不回退成空列表** ——
 * 空列表会把「本机已有」说成「本机没有」，回执与预览都会虚报。
 */
import type { ExistingTarget, ImportPlan } from '@jingluo/core/history'

const rowsOf = (value: unknown): readonly unknown[] | null => {
  if (Array.isArray(value)) {
    return value
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as { ok?: unknown; value?: unknown; sessions?: unknown }
    if (record.ok === false) {
      return null
    }
    // `SessionResult` 成功形：{ ok: true, value: SessionSummary[] }（也容忍 value 里再包一层 { sessions }）
    if (record.ok === true) {
      return rowsOf(record.value)
    }
    if (Array.isArray(record.sessions)) {
      return record.sessions
    }
  }
  return null
}

/** 会话 id 列表。认不出形状 / 列表读取失败 → 抛错（不返回空表）。 */
export const sessionIdsOf = (value: unknown): readonly string[] => {
  const rows = rowsOf(value)
  if (rows === null) {
    throw new Error('sessions.list 返回了无法识别的结果，无法判断哪些对话已在本机')
  }
  const ids: string[] = []
  for (const row of rows) {
    const id = typeof row === 'object' && row !== null ? (row as { id?: unknown }).id : undefined
    if (typeof id !== 'string' || id === '') {
      throw new Error('sessions.list 的某一行没有字符串 id，无法判断哪些对话已在本机')
    }
    ids.push(id)
  }
  return ids
}

/** 本机附件摘要的一行（`sha256: null` = 本机有登记但读不出摘要）。 */
export type AttachmentSummary = { readonly id: string; readonly sha256: string | null }

/** 读本机附件摘要的端口（壳侧实现 = `attachmentPorts.readMeta`）。 */
export type AttachmentRead = (ids: readonly string[]) => Promise<readonly AttachmentSummary[]>

/** 附件探针：要查哪些 id + 用什么读。`read` 缺席 = 这条链路还没接摘要端口。 */
export type AttachmentProbe = { readonly ids: readonly string[]; readonly read?: AttachmentRead }

/** 归档文档里出现过的全部附件 id（去重、排序；顺序稳定便于断言与诊断）。 */
export const attachmentIdsOf = (doc: {
  readonly sessions: readonly {
    readonly messages: readonly { readonly attachments: readonly { readonly id: string }[] }[]
  }[]
}): readonly string[] => {
  const ids = new Set<string>()
  for (const session of doc.sessions) {
    for (const message of session.messages) {
      for (const attachment of message.attachments) {
        ids.add(attachment.id)
      }
    }
  }
  return [...ids].sort()
}

/**
 * 导入计划用的「目标库现状」。
 *
 * `attachments` 以前恒为 `[]`（装配时没有摘要端口），于是 `planImport` 认不出「本机已有这份附件」：
 * 「跳过已存在」照样覆盖本机原件，`historyAttachmentConflict` 成了死代码（IE-3）。
 * 现在按归档里出现的附件 id 查一次本机摘要 —— **读失败就抛**，不静默退化成「本机没有」。
 */
export const existingTargetOf = async (
  list: () => Promise<unknown>,
  probe?: AttachmentProbe,
): Promise<ExistingTarget> => {
  const sessionIds = sessionIdsOf(await list())
  if (probe === undefined || probe.read === undefined || probe.ids.length === 0) {
    return { sessionIds, attachments: [] }
  }
  const ids = [...new Set(probe.ids)].sort()
  return { sessionIds, attachments: await probe.read(ids) }
}

/** 回执计数：全部来自计划里每个会话的 action，不另算。 */
export const receiptCountsOf = (
  plan: Pick<ImportPlan, 'sessions'>,
): { readonly added: number; readonly merged: number } => ({
  added: plan.sessions.filter((session) => session.action === 'insert').length,
  merged: plan.sessions.filter((session) => session.action === 'merge').length,
})
