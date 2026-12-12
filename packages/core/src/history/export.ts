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

import { encodeArchive, encodeArchiveMetadataEntries, originalPathFor } from './archive.js'
import { historyFail } from './errors.js'
import type {
  ArchiveAttachment,
  ArchiveEntry,
  ArchiveSession,
  ArchiveStats,
  ArchiveWarning,
  ExportPorts,
  ExportResult,
  ExportStreamResult,
  ExportStreamSink,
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

const byIdString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

const yieldExportSlice = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0)
  })

/**
 * 流式有界内存导出：
 *   1. 逐个附件只做摘要核对（优先走 `hashOriginal` 分块算摘要；退化到 `readOriginal` 时算完即刻释放 `Uint8Array`，绝不建全量 `originals Map`）；
 *   2. 先向 `writeEntry` 输出 `manifest.json` 与 `archive.json` 并立即释放文档字节；
 *   3. 再按 `attachmentId` 升序逐条写出 `originals/<id>`，写出时二次核对摘要防止并发改写，峰值内存恒为单个附件或单个分块。
 */
export const exportHistoryStream = async (
  ports: ExportPorts,
  writeEntry: ExportStreamSink,
  options: { sessionIds?: readonly string[] } = {},
): Promise<ExportStreamResult> => {
  const loaded: ArchiveSession[] = []
  if (ports.iterateSessions !== undefined) {
    let count = 0
    for await (const session of ports.iterateSessions(options.sessionIds)) {
      loaded.push(session)
      count += 1
      if (count % 25 === 0) {
        await yieldExportSlice()
      }
    }
  } else {
    loaded.push(...(await ports.readSessions(options.sessionIds)))
  }
  const sessions = [...loaded].sort(byId)
  if (sessions.length === 0) {
    return {
      warnings: [],
      stats: {
        entryCount: 0,
        totalBytes: 0,
        sessions: 0,
        messages: 0,
        attachments: 0,
        originals: 0,
        missingOriginals: 0,
      },
    }
  }

  const warnings: ArchiveWarning[] = []
  const warnedIds = new Set<string>()
  const verifiedSha = new Map<string, string>()
  const verifiedBytes = new Map<string, number>()

  let checkedCount = 0
  for (const session of sessions) {
    for (const message of session.messages) {
      for (const attachment of message.attachments) {
        if (verifiedSha.has(attachment.id) || warnedIds.has(attachment.id)) {
          continue
        }
        let actualSha: string | undefined
        let actualBytes = 0
        if (ports.hashOriginal !== undefined) {
          const hashed = await ports.hashOriginal(attachment.id)
          if (hashed !== undefined) {
            actualSha = hashed.sha256
            actualBytes = hashed.byteLength
          }
        } else {
          const bytes = await ports.readOriginal(attachment.id)
          if (bytes !== undefined) {
            actualSha = await ports.hash(bytes)
            actualBytes = bytes.byteLength
          }
        }
        if (actualSha === undefined) {
          warnedIds.add(attachment.id)
          warnings.push({ code: 'original-missing', attachmentId: attachment.id, name: attachment.name })
          continue
        }
        if (attachment.sha256 !== null && attachment.sha256 !== actualSha) {
          historyFail('historyOriginalHashMismatch', {
            attachmentId: attachment.id,
            expected: attachment.sha256,
            actual: actualSha,
          })
        }
        verifiedSha.set(attachment.id, actualSha)
        verifiedBytes.set(attachment.id, actualBytes)
        checkedCount += 1
        if (checkedCount % 8 === 0) {
          await yieldExportSlice()
        }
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
          sha256: verifiedSha.get(attachment.id) ?? attachment.sha256,
        }),
      ),
    })),
  }))

  const presentIds = new Set(verifiedSha.keys())
  const [manifestEntry, documentEntry] = encodeArchiveMetadataEntries(
    {
      formatVersion: 1,
      requiredFeatures: ['sessions', 'message-tree', 'attachments'],
      sessions: documentSessions,
    },
    presentIds,
  )

  let totalBytes = manifestEntry.bytes.byteLength + documentEntry.bytes.byteLength
  await writeEntry({
    path: manifestEntry.path,
    bytes: manifestEntry.bytes,
    byteLength: manifestEntry.bytes.byteLength,
    compress: true,
  })
  await writeEntry({
    path: documentEntry.path,
    bytes: documentEntry.bytes,
    byteLength: documentEntry.bytes.byteLength,
    compress: true,
  })

  const sortedIds = [...presentIds].sort(byIdString)
  let writtenOriginals = 0
  for (const id of sortedIds) {
    const expectedSha = verifiedSha.get(id) ?? ''
    const expectedLen = verifiedBytes.get(id) ?? 0
    const chunkStream = ports.streamOriginal?.(id)
    if (chunkStream !== undefined) {
      await writeEntry({
        path: originalPathFor(id),
        stream: chunkStream,
        byteLength: expectedLen,
        compress: false,
      })
      totalBytes += expectedLen
    } else {
      const bytes = await ports.readOriginal(id)
      if (bytes === undefined) {
        historyFail('historyOriginalHashMismatch', {
          attachmentId: id,
          expected: expectedSha,
          actual: 'missing-during-export',
        })
      }
      const actualSha = await ports.hash(bytes)
      if (actualSha !== expectedSha) {
        historyFail('historyOriginalHashMismatch', {
          attachmentId: id,
          expected: expectedSha,
          actual: actualSha,
        })
      }
      await writeEntry({
        path: originalPathFor(id),
        bytes,
        byteLength: bytes.byteLength,
        compress: false,
      })
      totalBytes += bytes.byteLength
    }
    writtenOriginals += 1
    if (writtenOriginals % 4 === 0) {
      await yieldExportSlice()
    }
  }

  const stats: ArchiveStats = {
    entryCount: 2 + sortedIds.length,
    totalBytes,
    sessions: documentSessions.length,
    messages: documentSessions.reduce((total, session) => total + session.messages.length, 0),
    attachments: verifiedSha.size + warnings.length,
    originals: sortedIds.length,
    missingOriginals: warnings.filter((warning) => warning.code === 'original-missing').length,
  }
  return { warnings, stats }
}
