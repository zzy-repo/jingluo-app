/**
 * 设置 →「数据管理」页的运行时（导入 / 导出）。
 *
 * 这一页以前**四颗按钮全是 `disabled` + `onPress={() => undefined}`** —— 也就是界面写着
 * 「上传 / 导入 / 下载」，点下去什么都不会发生，用户看到的就是「这一块全都用不了」。
 * 底层能力其实早就装配好了（`assembleFeatures.ts` 的 `features.history.{export,inspect,plan,commit}`
 * 与 `features.sessions.list`），缺的只是「按钮 → 链路」这一段接线，本文件补的就是它。
 *
 * 分工：
 *   · `archiveZip.ts`：字节 ↔ 条目（Hermes 里没有能用的 File/Blob，换 fflate 直连）
 *   · 本文件：条目录入 → `inspectArchive` → `planImport` → `commitImport`，以及导出反向
 *   · `useDataManagement.ts`：React 侧状态（选文件 / 选方式 / 进度 / 结果文案）
 *
 * 普通导入通过 `features.history.prepareImport` 获取目标视图及受保护的提交入口，官方 ZIP 走 append。
 */
import { MANIFEST_PATH, historyFail, type AppendImportInput, type AppendImportResult, type ArchiveInspection } from '@jingluo/core/history'
import type {
  ArchiveEntry,
  ExistingTarget,
  ExportStreamResult,
  ExportStreamSink,
  ImportPlan,
  LazyArchiveOriginal,
} from '@jingluo/core/history'

import { receiptCountsOf } from '../data-protection/existingSessions.js'
import type { PrepareHistoryImport } from '../../shell/featurePorts.js'
// 导入包大小上限的**单一来源**（#34）：旧链路（`backup.ts` 的 `file.size > maxBytes`）用的就是它。
// 设置页这条链路以前完全没有闸门 —— 同一个数字，三个入口都得用同一把尺子。
import { DEFAULT_MAX_IMPORT_BYTES } from '@jingluo/contracts/limits'
import { formatImportBytes } from '../../../../../src/services/chat/history/importLimit.js'
import { translate } from './settingsI18n.js'
import { HistoryLinkHttpError } from './historyZipLink.js'
import { deepSeekHistoryManifest, normalizeDeepSeekHistory } from './deepSeekHistoryZipAdapter.js'

export const isOfficialHistoryArchive = (entries: readonly ArchiveEntry[]): boolean => {
  const manifest = entries.find(({ path }) => path === MANIFEST_PATH)
  return manifest !== undefined && deepSeekHistoryManifest(manifest.bytes) !== null
}

/** 导入方式（旧版三选：合并 / 跳过已存在 / 整包覆盖） */
export type ImportMode = 'merge' | 'skip' | 'replace'

export const IMPORT_MODE_LABEL: Readonly<Record<ImportMode, string>> = Object.freeze({
  merge: '合并（同会话取并集）',
  skip: '跳过已存在',
  replace: '整包覆盖（同 ID 会话被替换）',
})

/** 容器里 history / sessions 两份能力的最小形状（鸭子类型，和壳装配的产出一致） */
export interface DataManagementPorts {
  readonly history: {
    readonly export: (options?: { sessionIds?: readonly string[] }) => Promise<{
      readonly entries: readonly ArchiveEntry[]
      readonly stats?: { readonly sessions?: number; readonly messages?: number }
      readonly warnings?: readonly { readonly code: string }[]
    }>
    readonly exportStream?: (
      sink: ExportStreamSink,
      options?: { sessionIds?: readonly string[] },
    ) => Promise<ExportStreamResult>
    readonly inspect: (entries: readonly ArchiveEntry[]) => ArchiveInspection
    readonly append?: (input: AppendImportInput) => Promise<AppendImportResult>
    readonly plan: (inspection: ArchiveInspection, existing: ExistingTarget, options: { strategy: ImportMode }) => ImportPlan
    readonly prepareImport?: PrepareHistoryImport
    readonly commit: (input: {
      plan: ImportPlan
      document: ArchiveInspection['document']
      originals: ReadonlyMap<string, Uint8Array>
      lazyOriginals?: ReadonlyMap<string, LazyArchiveOriginal>
      onProgress?: (processed: number, total: number) => void | Promise<void>
    }) => Promise<unknown>
  }
  readonly sessions: {
    readonly list: () => Promise<unknown>
  }
}

/**
 * 导入包超过 200MiB 上限。**在读字节之前**就能判（选文件看 `asset.size`、下载看 `content-length`），
 * 所以这里只带数字，不带字节 —— 拒绝时内存里一个字节都还没进来。
 */
export class ImportTooLargeError extends Error {
  readonly actualBytes: number
  readonly limitBytes: number

  constructor(actualBytes: number, limitBytes: number) {
    super(`import-too-large: ${actualBytes} > ${limitBytes}`)
    this.name = 'ImportTooLargeError'
    this.actualBytes = actualBytes
    this.limitBytes = limitBytes
  }
}

/**
 * 包大小闸门（IE-2）：与旧链路 `backup.ts` 的 `file.size > maxBytes` 用同一个数字。
 *
 * `undefined`（宿主没给体积）放行，由「读完之后按实际字节再判一次」兜底 ——
 * 拿不到声明体积不等于「没有上限」。
 */
export const assertImportArchiveSize = (
  bytes: number | undefined,
  limitBytes: number = DEFAULT_MAX_IMPORT_BYTES,
): void => {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) {
    return
  }
  if (bytes > limitBytes) {
    throw new ImportTooLargeError(bytes, limitBytes)
  }
}

/**
 * 下载前的判定（IE-2）：`content-length` 一读出来就能拒绝，不必把正文读进内存。
 * 返回 `ok:false` 时调用方必须**在读完正文之前**抛出，否则「先下载 500MB 再提示太大」还是崩。
 */
export const planDownloadGate = (
  declaredBytes: number | undefined,
  limitBytes: number = DEFAULT_MAX_IMPORT_BYTES,
): { readonly ok: boolean; readonly limitBytes: number; readonly actualBytes: number | undefined } => ({
  ok: declaredBytes === undefined || declaredBytes <= limitBytes,
  limitBytes,
  actualBytes: declaredBytes,
})

export interface ImportOutcome {
  readonly sessions: number
  readonly attachments: number
  readonly skipped: number
  /** 计划里 action=insert 的会话数（本机原本没有） */
  readonly added: number
  /** 计划里 action=merge 的会话数（本机已有、做并集） */
  readonly merged: number
  /** 计划里 action=replace 的会话数（本机已有、整条覆盖） */
  readonly replaced: number
}

/** 条目 → 校验 → 计划 → 写入。任一步失败都抛错，由调用方显示原因（不吞异常）。 */
export const runArchiveImport = async (
  ports: DataManagementPorts,
  entries: readonly ArchiveEntry[],
  mode: ImportMode = 'skip',
  beforeWrite?: () => Promise<void>,
  onSessionProcessed?: AppendImportInput['onSessionProcessed'],
  onWorkProgress?: AppendImportInput['onWorkProgress'],
): Promise<ImportOutcome> => {
  const official = isOfficialHistoryArchive(entries)
  const inspection = ports.history.inspect(normalizeDeepSeekHistory(entries))
  if (official) {
    if (ports.history.append === undefined) historyFail('historyImportUnprotected', { reason: 'missing-append-transaction' })
    await beforeWrite?.()
    const outcome = await ports.history.append({
      document: inspection.document,
      originals: inspection.originals,
      ...(inspection.lazyOriginals === undefined ? {} : { lazyOriginals: inspection.lazyOriginals }),
      ...(onSessionProcessed === undefined ? {} : { onSessionProcessed }),
      ...(onWorkProgress === undefined ? {} : { onWorkProgress }),
    })
    return { ...outcome, sessions: inspection.document.sessions.length, merged: 0, replaced: 0 }
  }
  if (ports.history.prepareImport === undefined) {
    historyFail('historyImportUnprotected', { reason: 'missing-target-check' })
  }
  const prepared = await ports.history.prepareImport(inspection.document, mode)
  const plan = ports.history.plan(inspection, prepared.existing, { strategy: mode })
  await beforeWrite?.()
  await prepared.commit({
    plan,
    originals: inspection.originals,
    ...(inspection.lazyOriginals === undefined ? {} : { lazyOriginals: inspection.lazyOriginals }),
    ...(onWorkProgress === undefined ? {} : { onProgress: onWorkProgress }),
  })
  const skipped = plan.sessions.filter((session) => session.action === 'skip').length
  const replaced = plan.sessions.filter((session) => session.action === 'replace').length
  const { added, merged } = receiptCountsOf(plan)
  return {
    sessions: inspection.document.sessions.length,
    attachments: inspection.originals.size,
    skipped,
    added,
    merged,
    replaced,
  }
}

export interface ExportOutcome {
  readonly entries: readonly ArchiveEntry[]
  readonly sessions: number
  readonly missingAttachments: number
}

/** 导出全部会话（返回条目，落盘交给调用方；方便单测直接断言条目而不碰文件系统） */
export const runArchiveExport = async (ports: DataManagementPorts): Promise<ExportOutcome> => {
  const result = await ports.history.export()
  const warnings = result.warnings ?? []
  return {
    entries: result.entries,
    sessions: result.stats?.sessions ?? 0,
    missingAttachments: warnings.filter((warning) => warning.code === 'original-missing').length,
  }
}

export interface StreamingExportOutcome {
  readonly entryCount: number
  readonly sessions: number
  readonly missingAttachments: number
}

/** 流式有界内存导出：逐条向 `sink` 推送条目，不在 JS 堆构造整份 `ArchiveEntry[]`。 */
export const runStreamingArchiveExport = async (
  ports: DataManagementPorts,
  sink: ExportStreamSink,
  options?: { readonly sessionIds?: readonly string[] },
): Promise<StreamingExportOutcome> => {
  if (ports.history.exportStream === undefined) {
    const fallback = await ports.history.export(options)
    for (const entry of fallback.entries) {
      await sink({
        path: entry.path,
        bytes: entry.bytes,
        byteLength: entry.bytes.byteLength,
        compress: !entry.path.startsWith('originals/'),
      })
    }
    const warnings = fallback.warnings ?? []
    return {
      entryCount: fallback.entries.length,
      sessions: fallback.stats?.sessions ?? 0,
      missingAttachments: warnings.filter((warning) => warning.code === 'original-missing').length,
    }
  }
  const result = await ports.history.exportStream(sink, options)
  return {
    entryCount: result.stats.entryCount,
    sessions: result.stats.sessions,
    missingAttachments: result.warnings.filter((warning) => warning.code === 'original-missing').length,
  }
}

/** 导出文件名：固定前缀 + 本地日期，便于用户在多份备份之间辨认 */
export const exportFileName = (now: Date): string => {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `jingluo-history-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.zip`
}

/** 人话错误文案：把已知错误类别翻译成用户能判断的句子，未知错误原样给 message */
export const describeArchiveError = (error: unknown): string => {
  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof ImportTooLargeError) {
    // 限额拒绝发生在任何读取/写入之前，「本机数据没有被改动」是事实而不是安慰话
    return translate('import.archiveTooLarge', {
      actual: formatImportBytes(error.actualBytes), size: formatImportBytes(error.limitBytes),
    })
  }
  if (name === 'ArchiveZipError') {
    if (message.includes('not-zip')) {
      return '这个文件不是 ZIP 备份包（DeepSeek 导出的压缩包应以 .zip 结尾）。'
    }
    if (message.includes('too-many-entries') || message.includes('too-large')) {
      return '这个备份包太大或条目过多，本机拒绝解压。'
    }
    return '这个备份包已损坏，无法解压。换一份再试；本机数据没有被改动。'
  }
  if (name === 'HistoryError') {
    const { code, detail } = error as Error & { code?: unknown; detail?: { reason?: unknown } }
    switch (code) {
      case 'historyImportPlanInvalid':
        if (detail?.reason === 'original-mapping-without-metadata') {
          return '本机已有附件原件记录，但缺少对应的附件信息。已停止导入以保留本机数据。'
        }
        if (detail?.reason === 'original-store-unverified') {
          return '无法验证导入所需的附件原件。已停止导入以保留本机数据。'
        }
        return detail?.reason === 'target-changed'
          ? '导入期间相关对话或附件已变化，已停止导入。请重新发起导入。'
          : translate('backupUnrecognized')
      case 'archiveManifestNotFirst': return translate('backupUnrecognized')
      case 'archiveFormatUnsupported': return translate('backupInvalidVersion')
      case 'archiveSessionInvalid': return translate('backupInvalidBranches')
      case 'archiveAttachmentReferenceInvalid':
      case 'historyOriginalHashMismatch': return translate('backupInvalidFiles')
      case 'archiveUnreadable': return translate('backupIncomplete')
      case 'historyImportUnprotected': return '导入保护点不可用，已中止；本机数据没有被改动。'
      default: return translate('backupUnrecognized')
    }
  }
  if (message.includes('historyImportUnprotected')) {
    return '导入保护点不可用，已中止；本机数据没有被改动。'
  }
  if (message.includes('archive')) {
    return `备份包内容不符合要求：${message}`
  }
  return message
}

export const describeShareImportKey = (
  key:
    | 'shareInvalid'
    | 'shareUnofficial'
    | 'shareUnavailable'
    | 'shareUnreadable'
    | 'shareFetchFailed'
    | 'shareRateLimited'
    | 'shareSaveFailed'
    | 'historyImportedOne'
    | 'shareAlreadyImported',
): string => translate(key)

/** Link failures use approved localized copy; never expose URLs or raw exceptions. */
export const describeHistoryLinkImportError = (error: unknown): string => {
  if (error instanceof HistoryLinkHttpError) {
    const detail = error.status === 401 || error.status === 403
      ? `服务器拒绝下载（HTTP ${error.status}）。请确认链接完整，若已过期请重新导出。`
      : `服务器返回 HTTP ${error.status}，未下载 ZIP。`
    return translate('historyImportLinkFailed', { message: detail })
  }
  const safe = error instanceof ImportTooLargeError || (error instanceof Error &&
    (error.name === 'HistoryError' || error.name === 'ArchiveZipError'))
  const detail = safe ? describeArchiveError(error) : translate('backupUnrecognized')
  return translate('historyImportLinkFailed', { message: detail })
}
