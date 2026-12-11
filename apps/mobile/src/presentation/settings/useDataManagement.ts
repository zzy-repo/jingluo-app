/**
 * 「数据管理」页的 React 侧状态机（**Controller**）：选文件 / 选方式 / 进度 / 结果文案。
 *
 * 分层（Issue #21 第 3 条）：本文件只做**流程编排与错误翻译**。
 *   · 平台能力（选文件 / 读写缓存 / 系统分享 / 从链接下载）一律经
 *     `dataManagementAdapter.ts` 的 `DataManagementIo` 端口，本文件**不再 import 任何 expo-*，
 *     也不直接 `fetch(`** —— 那四行 import 与那一个 `fetch(` 是 UI-PRES-LEAK 的原始命中点；
 *   · 校验与写入在 `dataManagementRuntime.ts` 与 `features.history.*`
 *     （保护点、限额、事务都在那边，UI 不重复判断）；
 *   · 文案拼装（「导入完成：N 个会话…」）留在这里：它是控制器对结果的翻译，不是渲染。
 *
 * 语义与接线前完全一致：先选文件再问导入方式、导出走缓存 + 系统分享、分享面板不可用时
 * 如实说明「文件在缓存目录」。没有端口时 `ready:false`，按钮置灰并说清原因。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { sessionIdsOf } from '../data-protection/existingSessions.js'
import { useShellRuntime } from '../../shell/providers.js'
import { unzipArchive, zipArchive } from './archiveZip.js'
import { createExpoDataManagementIo } from './dataManagementAdapter.js'
import type { DataManagementIo } from './dataManagementAdapter.js'
import type { DataManagementPorts, ImportMode } from './dataManagementRuntime.js'
import {
  describeArchiveError,
  describeHistoryLinkImportError,
  exportFileName,
  isOfficialHistoryArchive,
  runArchiveExport,
  runArchiveImport,
} from './dataManagementRuntime.js'

/** 结果横幅：`tone` 决定颜色，`text` 已经是给人读的整句 */
export interface DataActionStatus {
  readonly tone: 'ok' | 'error' | 'busy'
  readonly text: string
}

import { parseHistoryZipLink } from './historyZipLink.js'

export type ArchiveImportStage = 'read' | 'download' | 'unzip' | 'chooseMode' | 'validate' | 'write'

// Let React commit the modal before synchronous ZIP work takes over the JS thread.
const paintImportStage = (): Promise<void> =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))

export interface DataManagementApi {
  readonly importStage: ArchiveImportStage | null
  readonly importWriteProgress: { readonly processed: number; readonly total: number } | null
  readonly selectImportMode: (mode: ImportMode | null) => void
  /** 容器里两份能力都在才为 true；缺了按钮该置灰并说清原因 */
  readonly ready: boolean
  readonly busy: boolean
  readonly status: DataActionStatus | null
  /** 上传 ZIP 导入 */
  readonly importFromFile: () => void
  /** 从链接导入（URL 指向 ZIP） */
  readonly importFromLink: (url: string) => void
  /** 导出全部会话并调用系统分享 / 保存 */
  readonly exportAll: () => void
  readonly clearStatus: () => void
  /** 当前会话条数（页面用来判断「有没有东西可导出」） */
  readonly sessionCount: number | null
  /** 重新读一次会话条数（导入 / 删除全部之后调用） */
  readonly refreshSessions: () => void
}

type ContainerLike = {
  readonly features?: {
    readonly history?: Partial<DataManagementPorts['history']>
    readonly sessions?: Partial<DataManagementPorts['sessions']>
  } | null
}

export const asPorts = (container: unknown): DataManagementPorts | null => {
  const features = (container as ContainerLike | null)?.features
  const history = features?.history
  const sessions = features?.sessions
  if (history === undefined || history === null || sessions === undefined || sessions === null) {
    return null
  }
  if (
    typeof history.export !== 'function' ||
    typeof history.inspect !== 'function' ||
    typeof history.plan !== 'function' ||
    typeof history.commit !== 'function' ||
    typeof sessions.list !== 'function'
  ) {
    return null
  }
  return { history: history as DataManagementPorts['history'], sessions: sessions as DataManagementPorts['sessions'] }
}

/**
 * @param overrides.io 平台适配器（测试注入用）。缺省是 expo 实现；
 *   放在参数里而不是模块顶层常量，是为了让单测能在裸 Node 里换上一个假的 IO。
 */
export const useDataManagement = (overrides: { readonly io?: DataManagementIo } = {}): DataManagementApi => {
  const runtime = useShellRuntime()
  const io = useMemo<DataManagementIo>(() => overrides.io ?? createExpoDataManagementIo(), [overrides.io])
  const ports = useMemo(() => asPorts(runtime.container), [runtime.container])
  const [busy, setBusy] = useState(false)
  const [importStage, setImportStage] = useState<ArchiveImportStage | null>(null)
  const [importWriteProgress, setImportWriteProgress] = useState<DataManagementApi['importWriteProgress']>(null)
  const active = useRef(false)
  const mounted = useRef(false)
  const modeResolver = useRef<((mode: ImportMode | null) => void) | null>(null)

  const selectImportMode = useCallback((mode: ImportMode | null) => {
    const resolve = modeResolver.current
    modeResolver.current = null
    resolve?.(mode)
  }, [])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      selectImportMode(null)
    }
  }, [selectImportMode])
  const [status, setStatus] = useState<DataActionStatus | null>(null)
  const [sessionCount, setSessionCount] = useState<number | null>(null)

  const clearStatus = useCallback(() => setStatus(null), [])

  /**
   * 「有没有东西可导出」是导出区块禁用态的**唯一**判据（旧版 `ExportHistory`：`sessions.length === 0`
   * 时 `下载` 置灰、说明位写「当前没有可导出的对话」）。
   *
   * 这个值以前没有任何写入点（只有导入分支调过一次 `setSessionCount(null)`），于是界面只能把
   * 「当前没有可导出的对话」写死成常驻说明、并把 `下载` 一直点亮 —— 空态没有禁用。
   * 现在按真实会话列表读一次，导入 / 删除全部之后再刷新。
   */
  const refreshSessions = useCallback(() => {
    setSessionCount(null)
    if (ports === null) {
      return
    }
    void ports.sessions
      .list()
      // `list()` 的返回形状在壳里被包过一层（`unknown`），`sessionIdsOf` 两种都认
      .then((listed) => {
        setSessionCount(sessionIdsOf(listed).length)
        return undefined
      })
      .catch(() => setSessionCount(null))
  }, [ports])

  useEffect(() => {
    refreshSessions()
  }, [refreshSessions])

  const doImport = useCallback(
    async (bytes: Uint8Array, fromLink = false) => {
      if (ports === null) {
        return
      }
      try {
        setImportWriteProgress(null)
        setImportStage('unzip')
        await paintImportStage()
        const entries = await unzipArchive(bytes)
        const official = isOfficialHistoryArchive(entries)
        if (!mounted.current) return
        const mode = official ? 'skip' : await new Promise<ImportMode | null>((resolve) => {
          modeResolver.current = resolve
          setImportStage('chooseMode')
        })
        if (mode === null) {
          setStatus(null)
          return
        }
        setImportStage('validate')
        await paintImportStage()
        const outcome = await runArchiveImport(ports, entries, mode, async () => {
          setImportStage('write')
          await paintImportStage()
        }, (processed, total) => {
          if (mounted.current) setImportWriteProgress({ processed, total })
        })
        // 计数一律取自计划的 action（新增 = insert，合并 = merge，覆盖 = replace），不拿「包里有几个会话」冒充「新增了几个」。
        setStatus({
          tone: 'ok',
          text: official
            ? `100% · 导入完成：新增 ${outcome.added} 个会话，跳过 ${outcome.skipped} 个已存在会话，保存 ${outcome.attachments} 个附件原件。`
            : `100% · 导入完成：新增 ${outcome.added} 个会话、合并 ${outcome.merged} 个、覆盖 ${outcome.replaced} 个、跳过 ${outcome.skipped} 个已存在会话；${outcome.attachments} 个附件原件。`,
        })
        setSessionCount(null)
      } catch (error) {
        setStatus({ tone: 'error', text: fromLink ? describeHistoryLinkImportError(error) : `导入失败：${describeArchiveError(error)}` })
      } finally {
        refreshSessions()
      }
    },
    [ports, refreshSessions],
  )

  const importFromFile = useCallback(() => {
    if (ports === null || active.current) {
      return
    }
    active.current = true
    setBusy(true)
    setStatus(null)
    setImportStage('read')
    void (async () => {
      try {
        const bytes = await io.pickZip()
        if (bytes !== null) await doImport(bytes)
      } catch (error) {
        setStatus({ tone: 'error', text: `读取文件失败：${describeArchiveError(error)}` })
      } finally {
        setImportStage(null)
        active.current = false
        setBusy(false)
      }
    })()
  }, [doImport, io, ports])

  const importFromLink = useCallback(
    (url: string) => {
      if (ports === null || active.current) {
        return
      }
      const trimmed = parseHistoryZipLink(url)
      if (trimmed === null) {
        setStatus({ tone: 'error', text: '请只粘贴完整的 http:// 或 https:// 下载链接，确认链接后没有附带说明文字。' })
        return
      }
      active.current = true
      setBusy(true)
      setStatus(null)
      setImportStage('download')
      void (async () => {
        try {
          const bytes = await io.downloadZip(trimmed)
          await doImport(bytes, true)
        } catch (error) {
          setStatus({ tone: 'error', text: describeHistoryLinkImportError(error) })
        } finally {
          setImportStage(null)
          active.current = false
          setBusy(false)
        }
      })()
    },
    [doImport, io, ports],
  )

  const exportAll = useCallback(() => {
    if (ports === null || active.current) {
      return
    }
    active.current = true
    setBusy(true)
    setStatus({ tone: 'busy', text: '正在打包全部会话…' })
    void (async () => {
      try {
        const outcome = await runArchiveExport(ports)
        if (outcome.entries.length === 0) {
          setStatus({ tone: 'error', text: '当前没有可导出的对话。' })
          return
        }
        const zipBytes = await zipArchive(outcome.entries)
        const name = exportFileName(new Date())
        const { shared, fileName = name } = await io.saveZip({ bytes: zipBytes, fileName: name })
        // 缺原件是合法状态，但必须说明，不能让人以为「全部导出了」
        const missing =
          outcome.missingAttachments > 0 ? `；${outcome.missingAttachments} 个附件原件缺失，只写了元数据` : ''
        setStatus({
          tone: 'ok',
          text: shared
            ? `导出完成：${outcome.sessions} 个会话${missing}。`
            : `导出完成并已保存到应用缓存：${fileName}${missing}（本机没有可用的分享面板，文件在缓存目录）。`,
        })
      } catch (error) {
        setStatus({ tone: 'error', text: `导出失败：${describeArchiveError(error)}` })
      } finally {
        active.current = false
        setBusy(false)
      }
    })()
  }, [io, ports])

  return {
    ready: ports !== null,
    importStage,
    importWriteProgress,
    selectImportMode,
    busy,
    status,
    importFromFile,
    importFromLink,
    exportAll,
    clearStatus,
    sessionCount,
    refreshSessions,
  }
}
