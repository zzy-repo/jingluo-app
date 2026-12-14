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
import * as ArchiveZip from './archiveZip.js'
import { unzipArchive, zipArchive } from './archiveZip.js'
import { createExpoDataManagementIo } from './dataManagementAdapter.js'
import type { DataManagementIo, StagedZipImportHandle } from './dataManagementAdapter.js'
import type { DataManagementPorts, ImportMode } from './dataManagementRuntime.js'
import * as DataRuntime from './dataManagementRuntime.js'
import {
  describeArchiveError,
  describeHistoryLinkImportError,
  exportFileName,
  isOfficialHistoryArchive,
  runArchiveExport,
  runArchiveImport,
} from './dataManagementRuntime.js'
import { classifyHistoryImportLink } from './historyZipLink.js'
import { importSharedConversation, type ShareFetchResponse } from './shareLinkImport.js'

/** 结果横幅：`tone` 决定颜色，`text` 已经是给人读的整句 */
export interface DataActionStatus {
  readonly tone: 'ok' | 'error' | 'busy'
  readonly text: string
}

export type ArchiveImportStage = 'read' | 'download' | 'unzip' | 'chooseMode' | 'validate' | 'write'

// Let React commit the modal before synchronous ZIP work takes over the JS thread.
const paintImportStage = (): Promise<void> =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))

const PROGRESS_YIELD_INTERVAL_MS = 16

const createStageProgressReporter = (
  mounted: { readonly current: boolean },
  setProgress: (value: { readonly processed: number; readonly total: number } | null) => void,
  options: { readonly yieldFrame?: boolean; readonly yieldIntervalMs?: number } = {},
) => {
  const yieldIntervalMs = options.yieldIntervalMs ?? PROGRESS_YIELD_INTERVAL_MS
  let lastPercent = -1
  let lastPaintAt = Date.now()
  let paintedIntermediate = false
  return async (processed: number, total: number): Promise<void> => {
    if (!mounted.current || total <= 0) return
    const clamped = Math.min(total, Math.max(0, processed))
    const percent = Math.floor((clamped * 100) / total)
    const now = Date.now()
    const percentChanged = percent !== lastPercent
    if (!percentChanged && clamped !== total && now - lastPaintAt < PROGRESS_YIELD_INTERVAL_MS) {
      return
    }
    lastPercent = percent
    setProgress({ processed: clamped, total })
    const firstIntermediate = !paintedIntermediate && percent > 0 && percent < 100
    if (options.yieldFrame !== false && percentChanged && (firstIntermediate || now - lastPaintAt >= yieldIntervalMs)) {
      if (percent > 0 && percent < 100) {
        paintedIntermediate = true
      }
      lastPaintAt = now
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
  }
}

export interface DataManagementApi {
  readonly importStage: ArchiveImportStage | null
  readonly importWriteProgress: { readonly processed: number; readonly total: number } | null
  readonly importStageProgress?: { readonly processed: number; readonly total: number } | null
  readonly selectImportMode: (mode: ImportMode | null) => void
  /** 容器里两份能力都在才为 true；缺了按钮该置灰并说清原因 */
  readonly ready: boolean
  readonly busy: boolean
  readonly status: DataActionStatus | null
  /** 上传 ZIP 导入 */
  readonly importFromFile: () => void
  /** 从统一链接入口导入（自动识别 DeepSeek 分享链接 `chat.deepseek.com/share/…` 与备份 ZIP 下载链接） */
  readonly importFromLink: (url: string) => void
  /** 导出全部会话并调用系统分享 / 保存 */
  readonly exportAll: () => void
  readonly clearStatus: () => void
  /** 当前会话条数（页面用来判断「有没有东西可导出」） */
  readonly sessionCount: number | null
  /** 重新读一次会话条数（导入 / 删除全部之后调用） */
  readonly refreshSessions: () => void
}

export interface UseDataManagementOptions {
  readonly io?: DataManagementIo
  /** 链接导入成功落盘后的回调（例如清空输入框；失败时不触发以保留链接供用户修改） */
  readonly onLinkImported?: () => void
  /** 识别到官方会话分享链接时的界面委托处理器（如拉起同源确认弹窗 `ShareBrowserDialog`） */
  readonly onShareLink?: (target: { readonly link: string; readonly shareId: string; readonly page: string }) => void
  /** 无界面直跑分享链接时的抓取端口注入（测试或无 WebView 场景兜底） */
  readonly fetchShare?: (shareId: string) => Promise<ShareFetchResponse>
}

type ContainerLike = {
  readonly features?: {
    readonly history?: Partial<DataManagementPorts['history']>
    readonly sessions?: Partial<DataManagementPorts['sessions']> & {
      readonly open?: (sessionId: string) => Promise<{ readonly ok?: boolean } | undefined>
    }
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
export const useDataManagement = (overrides: UseDataManagementOptions = {}): DataManagementApi => {
  const runtime = useShellRuntime()
  const io = useMemo<DataManagementIo>(() => overrides.io ?? createExpoDataManagementIo(), [overrides.io])
  const ports = useMemo(() => asPorts(runtime.container), [runtime.container])
  const openSession = (runtime.container as ContainerLike | null)?.features?.sessions?.open
  const [busy, setBusy] = useState(false)
  const [importStage, setImportStage] = useState<ArchiveImportStage | null>(null)
  const [importWriteProgress, setImportWriteProgress] = useState<DataManagementApi['importWriteProgress']>(null)
  const [importStageProgress, setImportStageProgress] = useState<DataManagementApi['importWriteProgress']>(null)
  const active = useRef(false)
  const mounted = useRef(false)
  const modeResolver = useRef<((mode: ImportMode | null) => void) | null>(null)
  const onLinkImportedRef = useRef(overrides.onLinkImported)
  const onShareLinkRef = useRef(overrides.onShareLink)
  const fetchShareRef = useRef(overrides.fetchShare)
  onLinkImportedRef.current = overrides.onLinkImported
  onShareLinkRef.current = overrides.onShareLink
  fetchShareRef.current = overrides.fetchShare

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
    async (input: Uint8Array | StagedZipImportHandle, fromLink = false) => {
      if (ports === null) {
        if (!(input instanceof Uint8Array)) await input.cleanup().catch(() => undefined)
        return
      }
      try {
        setImportWriteProgress(null)
        setImportStageProgress(null)
        setImportStage('unzip')
        await paintImportStage()
        const reportUnzipProgress = createStageProgressReporter(mounted, setImportStageProgress)
        const entries =
          input instanceof Uint8Array
            ? await unzipArchive(input, { onProgress: ({ processed, total }) => reportUnzipProgress(processed, total) })
            : typeof ArchiveZip.unzipArchiveSource === 'function'
              ? await ArchiveZip.unzipArchiveSource(
                  input.source,
                  {
                    ...(input.spill === undefined ? {} : { spill: input.spill }),
                    onProgress: ({ processed, total }) => reportUnzipProgress(processed, total),
                  },
                )
              : await unzipArchive(await input.source.readSlice(0, input.source.size), {
                  onProgress: ({ processed, total }) => reportUnzipProgress(processed, total),
                })
        if (!(input instanceof Uint8Array)) {
          // 解压完成后立刻释放源 ZIP 句柄与导入副本，无需陪跑到用户选完策略与写入结束。
          await input.releaseSource().catch(() => undefined)
        }
        const official = isOfficialHistoryArchive(entries)
        if (!mounted.current) return
        setImportStageProgress(null)
        const mode = official ? 'skip' : await new Promise<ImportMode | null>((resolve) => {
          modeResolver.current = resolve
          setImportStage('chooseMode')
        })
        if (mode === null) {
          setStatus(null)
          return
        }
        setImportStageProgress(null)
        setImportStage('validate')
        await paintImportStage()
        // 写入阶段只为首次中间进度或 ≥250ms 间隔让出一帧刷新进度条，避免在事务锁内高频 setTimeout(0) 空转。
        const reportWriteProgress = createStageProgressReporter(mounted, setImportStageProgress, { yieldIntervalMs: 250 })
        const outcome = await runArchiveImport(ports, entries, mode, async () => {
          setImportStageProgress(null)
          setImportStage('write')
          await paintImportStage()
        }, (processed, total) => {
          if (mounted.current) setImportWriteProgress({ processed, total })
        }, (processed, total) => reportWriteProgress(processed, total))
        // 计数一律取自计划的 action（新增 = insert，合并 = merge，覆盖 = replace），不拿「包里有几个会话」冒充「新增了几个」。
        setStatus({
          tone: 'ok',
          text: official
            ? `100% · 导入完成：新增 ${outcome.added} 个会话，跳过 ${outcome.skipped} 个已存在会话，保存 ${outcome.attachments} 个附件原件。`
            : `100% · 导入完成：新增 ${outcome.added} 个会话、合并 ${outcome.merged} 个、覆盖 ${outcome.replaced} 个、跳过 ${outcome.skipped} 个已存在会话；${outcome.attachments} 个附件原件。`,
        })
        setSessionCount(null)
        if (fromLink) {
          onLinkImportedRef.current?.()
        }
      } catch (error) {
        setStatus({ tone: 'error', text: fromLink ? describeHistoryLinkImportError(error) : `导入失败：${describeArchiveError(error)}` })
      } finally {
        if (!(input instanceof Uint8Array)) {
          await input.cleanup().catch(() => undefined)
        }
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
        if (io.pickZipSource !== undefined && typeof ArchiveZip.unzipArchiveSource === 'function') {
          const handle = await io.pickZipSource()
          if (handle !== null) await doImport(handle)
        } else {
          const bytes = await io.pickZip()
          if (bytes !== null) await doImport(bytes)
        }
      } catch (error) {
        setStatus({ tone: 'error', text: `读取文件失败：${describeArchiveError(error)}` })
      } finally {
        setImportStage(null)
        setImportStageProgress(null)
        setImportWriteProgress(null)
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
      const classified = classifyHistoryImportLink(url)
      if (classified.kind === 'invalid') {
        setStatus({
          tone: 'error',
          text: '请只粘贴完整的 DeepSeek 导出 ZIP 下载链接或官方分享链接（https://chat.deepseek.com/share/…），确认链接前后没有附带说明文字。',
        })
        return
      }
      if (classified.kind === 'share-invalid') {
        setStatus({ tone: 'error', text: (typeof DataRuntime.describeShareImportKey === 'function' ? DataRuntime.describeShareImportKey : String)(classified.key) })
        return
      }
      if (classified.kind === 'share') {
        if (onShareLinkRef.current !== undefined) {
          setStatus(null)
          onShareLinkRef.current({ link: classified.link, shareId: classified.shareId, page: classified.page })
          return
        }
        active.current = true
        setBusy(true)
        setStatus(null)
        setImportWriteProgress(null)
        setImportStageProgress(null)
        setImportStage('download')
        void (async () => {
          try {
            let added = 0
            const fetcher =
              fetchShareRef.current ?? (await import('./shareFetchAdapter.js')).fetchDeepSeekShare
            const reportWriteProgress = createStageProgressReporter(mounted, setImportStageProgress)
            const outcome = await importSharedConversation(
              {
                now: Date.now,
                fetchShare: fetcher,
                writeEntries: async (entries) => {
                  setImportStageProgress(null)
                  setImportStage('validate')
                  await paintImportStage()
                  const res = await runArchiveImport(ports, entries, 'skip', async () => {
                    setImportStageProgress(null)
                    setImportStage('write')
                    await paintImportStage()
                  }, (processed, total) => {
                    if (mounted.current) setImportWriteProgress({ processed, total })
                  }, (processed, total) => reportWriteProgress(processed, total))
                  added = res.added
                },
              },
              classified.link,
            )
            if (!mounted.current) return
            if (outcome.ok) {
              if (typeof openSession === 'function') {
                const reopened = await openSession(outcome.sessionId)
                if (!reopened?.ok) {
                  setStatus({ tone: 'error', text: (typeof DataRuntime.describeShareImportKey === 'function' ? DataRuntime.describeShareImportKey : String)('shareSaveFailed') })
                  return
                }
              }
              setStatus({
                tone: 'ok',
                text: (typeof DataRuntime.describeShareImportKey === 'function' ? DataRuntime.describeShareImportKey : String)(added > 0 ? 'historyImportedOne' : 'shareAlreadyImported'),
              })
              setSessionCount(null)
              if (added > 0) {
                onLinkImportedRef.current?.()
              }
            } else {
              setStatus({ tone: 'error', text: (typeof DataRuntime.describeShareImportKey === 'function' ? DataRuntime.describeShareImportKey : String)(outcome.key) })
            }
          } catch {
            if (mounted.current) {
              setStatus({ tone: 'error', text: (typeof DataRuntime.describeShareImportKey === 'function' ? DataRuntime.describeShareImportKey : String)('shareSaveFailed') })
            }
          } finally {
            refreshSessions()
            setImportStage(null)
            setImportStageProgress(null)
            setImportWriteProgress(null)
            active.current = false
            setBusy(false)
          }
        })()
        return
      }

      const trimmed = classified.url
      active.current = true
      setBusy(true)
      setStatus(null)
      setImportWriteProgress(null)
      setImportStageProgress(null)
      setImportStage('download')
      const reportDownloadProgress = createStageProgressReporter(mounted, setImportStageProgress, { yieldFrame: false })
      const onDownloadProgress = (progress: { readonly loaded: number; readonly total: number | undefined }): void => {
        if (progress.total !== undefined && progress.total > 0) {
          void reportDownloadProgress(progress.loaded, progress.total)
        }
      }
      void (async () => {
        try {
          if (io.downloadZipSource !== undefined && typeof ArchiveZip.unzipArchiveSource === 'function') {
            const handle = await io.downloadZipSource(trimmed, undefined, onDownloadProgress)
            await doImport(handle, true)
          } else {
            const bytes = await io.downloadZip(trimmed, undefined, onDownloadProgress)
            await doImport(bytes, true)
          }
        } catch (error) {
          setStatus({ tone: 'error', text: describeHistoryLinkImportError(error) })
        } finally {
          setImportStage(null)
          setImportStageProgress(null)
          setImportWriteProgress(null)
          active.current = false
          setBusy(false)
        }
      })()
    },
    [doImport, io, openSession, ports, refreshSessions],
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
        const name = exportFileName(new Date())
        if (
          io.saveZipStream !== undefined &&
          typeof ArchiveZip.createStreamingZipSink === 'function' &&
          typeof DataRuntime.runStreamingArchiveExport === 'function'
        ) {
          const saved = await io.saveZipStream({
            fileName: name,
            produce: async (onChunk) => {
              const zipSink = ArchiveZip.createStreamingZipSink(onChunk)
              try {
                const outcome = await DataRuntime.runStreamingArchiveExport(ports, (entry) =>
                  zipSink.writeEntry(entry),
                )
                if (outcome.entryCount === 0 || outcome.sessions === 0) {
                  zipSink.terminate()
                  return { empty: true, value: outcome }
                }
                await zipSink.finish()
                return { empty: false, value: outcome }
              } finally {
                zipSink.terminate()
              }
            },
          })
          if (saved.empty) {
            setStatus({ tone: 'error', text: '当前没有可导出的对话。' })
            return
          }
          const { shared, fileName = name, value: outcome } = saved
          const missing =
            outcome.missingAttachments > 0 ? `；${outcome.missingAttachments} 个附件原件缺失，只写了元数据` : ''
          setStatus({
            tone: 'ok',
            text: shared
              ? `导出完成：${outcome.sessions} 个会话${missing}。`
              : `导出完成并已保存到应用缓存：${fileName}${missing}（本机没有可用的分享面板，文件在缓存目录）。`,
          })
          return
        }

        const outcome = await runArchiveExport(ports)
        if (outcome.entries.length === 0) {
          setStatus({ tone: 'error', text: '当前没有可导出的对话。' })
          return
        }
        const zipBytes = await zipArchive(outcome.entries)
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
    importStageProgress,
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
