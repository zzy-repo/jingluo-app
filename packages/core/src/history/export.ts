/**
 * F09 export：把本机会话 + 原件编成归档条目（A10 的「再导出」一侧）。
 *
 * 与导入侧对称的两条纪律：
 *   1. **缺原件不编造**：原件读不到就只写元数据，并给出 `original-missing` 警告；
 *   2. **原件先核对再写**：字节的摘要与附件记录的 sha256 不符时整体失败 —— 导出一份
 *      内容对不上的备份，等于让用户以为「备份好了」，恢复时才发现图片是坏的。
 *
 * 输出顺序固定（manifest → 文档 → 原件按 id 升序），会话按 id 升序：同一份数据两次导出
 * 逐字节相等，A10 的固定点断言才有意义。
 */

import { encodeArchive } from './archive.js'
import { historyFail } from './errors.js'
import type {
  ArchiveAttachment,
  ArchiveEntry,
  ArchiveSession,
  ArchiveStats,
  ArchiveWarning,
  ExportPorts,
  ExportResult,
} from './types.js'

const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

export const exportHistory = async (
  ports: ExportPorts,
  options: { sessionIds?: readonly string[] } = {}
): Promise<ExportResult> => {
  const loaded = await ports.readSessions(options.sessionIds)
  const sessions = [...loaded].sort(byId)
  const originals = new Map<string, Uint8Array>()
  const warnings: ArchiveWarning[] = []
  const verifiedSha = new Map<string, string>()

  for (const session of sessions) {
    for (const message of session.messages) {
      for (const attachment of message.attachments) {
        if (verifiedSha.has(attachment.id) || warnings.some((item) => item.attachmentId === attachment.id)) {
          continue
        }
        const bytes = await ports.readOriginal(attachment.id)
        if (bytes === undefined) {
          // 缺原件是合法状态：只写元数据，并把降级说明带给调用方（界面必须显示）
          warnings.push({ code: 'original-missing', attachmentId: attachment.id, name: attachment.name })
          continue
        }
        const actual = await ports.hash(bytes)
        if (attachment.sha256 !== null && attachment.sha256 !== actual) {
          historyFail('historyOriginalHashMismatch', {
            attachmentId: attachment.id,
            expected: attachment.sha256,
            actual,
          })
        }
        verifiedSha.set(attachment.id, actual)
        originals.set(attachment.id, bytes)
      }
    }
  }

  const documentSessions: ArchiveSession[] = sessions.map((session) => ({
    ...session,
    messages: session.messages.map((message) => ({
      ...message,
      attachments: [...message.attachments].map(
        (attachment): ArchiveAttachment => ({
          ...attachment,
          // 原件确认存在时用实测摘要回填（归档未记录摘要的旧数据因此被补齐）；
          // 缺原件的附件保持 null，绝不现编摘要
          sha256: verifiedSha.get(attachment.id) ?? attachment.sha256,
        })
      ),
    })),
  }))

  const entries: readonly ArchiveEntry[] = encodeArchive(
    {
      formatVersion: 1,
      requiredFeatures: ['sessions', 'message-tree', 'attachments'],
      sessions: documentSessions,
    },
    originals
  )

  const stats: ArchiveStats = {
    entryCount: entries.length,
    totalBytes: entries.reduce((total, entry) => total + entry.bytes.byteLength, 0),
    sessions: documentSessions.length,
    messages: documentSessions.reduce((total, session) => total + session.messages.length, 0),
    attachments: verifiedSha.size + warnings.length,
    originals: originals.size,
    missingOriginals: warnings.filter((warning) => warning.code === 'original-missing').length,
  }
  return { entries, warnings, stats }
}
