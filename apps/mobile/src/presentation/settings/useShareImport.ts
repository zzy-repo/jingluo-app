/**
 * 「导入分享会话」行的状态机（基准 `SettingsDialog.tsx:1734-1800` 的 `ImportShare`）。
 *
 * 只做编排：链接 → `importSharedConversation`（`shareLinkImport.ts`）→ 状态文案 key。
 * 抓取走 `shareFetchAdapter.ts`，写入走与 ZIP 导入**同一条** `runArchiveImport`（inspect → plan('skip') → commit，
 * 保护点在 commit 里）。基准用 `'skip'` 策略：同一条分享重复导入不会产生第二份。
 *
 * 状态只存 i18n key（成功 `historyImportedOne`，失败是 `ShareFailKey`），由屏幕按当前语言取词。
 * 基准另有 `shareBusy`（回复进行中 / 历史导入中不许导入）：本层拿不到聊天流状态，只在「本页另一个导入在跑」
 * 时同样给 `shareBusy`；聊天流进行中的互斥属于 chat 域，未接。
 * 跨流程互斥（旧版备份导入 vs 分享导入）由 `importProgress.ts` 的 `importLatch` 兜底：
 * `submit` 进门、`finally` 出门，拿不到门就照旧给 `shareBusy`（不排队、不假装开始）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useShellRuntime } from '../../shell/providers.js'
import { buildMeta, record, recordAction } from '../../shell/logging.js'
import { runArchiveImport } from './dataManagementRuntime.js'
import { SHARE_IMPORT_FLOW, importLatch } from './importProgress.js'
import { fetchDeepSeekShare } from './shareFetchAdapter.js'
import { importSharedConversation, type ShareFailKey, type ShareFetchResponse } from './shareLinkImport.js'
import { asPorts } from './useDataManagement.js'

/**
 * 链接的域名级来源（#313 的「来源」字段）：**只取 host**，
 * 路径 / share_id / 查询串一律不进日志（那些能反推出是哪一条分享）。
 * 链接本身非法时返回 undefined —— 不写空串冒充「来源为空」。
 */
const shareSourceHost = (link: string): string | undefined => {
  try {
    return new URL(link.trim()).host || undefined
  } catch {
    return undefined
  }
}

export type ShareImportStatus = { readonly key: ShareFailKey | 'historyImportedOne' | 'shareAlreadyImported' | 'shareBusy'; readonly error: boolean }

export interface ShareImportApi {
  readonly ready: boolean
  readonly busy: boolean
  readonly stage: 'validate' | 'write'
  readonly status: ShareImportStatus | null
  readonly clearStatus: () => void
  readonly submit: (link: string, response?: ShareFetchResponse, onSettled?: () => void) => void
}

export const useShareImport = (options: { readonly otherBusy: boolean; readonly onImported?: () => void }): ShareImportApi => {
  const runtime = useShellRuntime()
  const openSession = runtime.container?.features?.sessions?.open
  const ports = useMemo(() => asPorts(runtime.container), [runtime.container])
  const [busy, setBusy] = useState(false)
  const [stage, setStage] = useState<'validate' | 'write'>('validate')
  const [status, setStatus] = useState<ShareImportStatus | null>(null)
  const { otherBusy, onImported } = options
  const live = useRef(false)
  const inFlight = useRef(false)
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])

  const submit = useCallback(
    (link: string, response?: ShareFetchResponse, onSettled?: () => void) => {
      if (ports === null || inFlight.current || link.trim() === '') {
        onSettled?.()
        return
      }
      if (otherBusy) {
        setStatus({ key: 'shareBusy', error: true })
        onSettled?.()
        return
      }
      // 全 App 一道导入门（工作包 G）：旧版备份导入正在进行时也不许这里再写一次主库。
      // 屏幕的 `otherBusy` 只是「本页另一个导入」的视图信号，跨流程（备份导入 vs 分享导入）
      // 只有这道门能保证 —— 两条同时写同一个库就是并发重复导入。
      if (!importLatch.tryAcquire(SHARE_IMPORT_FLOW)) {
        setStatus({ key: 'shareBusy', error: true })
        onSettled?.()
        return
      }
      inFlight.current = true
      setStage('validate')
      setBusy(true)
      let added = 0
      setStatus(null)
      const startedAt = Date.now()
      const sourceHost = shareSourceHost(link)
      try {
        recordAction('import_start', 'import-share-link', {
          source: 'share-link',
          ...(sourceHost === undefined ? {} : { host: sourceHost }),
          ...buildMeta({ flow: 'import', stage: 'import.check', attempt: 1, status: 'ok' }),
        })
      } catch {
        // 日志写入失败不影响导入主流程
      }
      void importSharedConversation(
        {
          fetchShare: response === undefined ? fetchDeepSeekShare : async () => response,
          writeEntries: async (entries) => {
            try {
              record('import_stage', 'info', 'import: write share entries', {
                source: 'share-link',
                ...buildMeta({ flow: 'import', stage: 'import.stage', attempt: 1, status: 'ok' }),
              })
            } catch {}
            const result = await runArchiveImport(ports, entries, 'skip', async () => {
              if (!live.current) throw new Error('share-import-closed')
              setStage('write')
            })
            added = result.added
          },
          now: Date.now,
        },
        link,
      )
        .then(async (outcome) => {
          if (!live.current) return
          if (outcome.ok) {
            const reopened = await openSession?.(outcome.sessionId)
            if (!reopened?.ok) throw new Error('share-import-readback-failed')
            if (!live.current) return
            // #313：链接导入只有 import_start / import_stage / import_error，唯独**成功没有结论日志** ——
            // 线上分不清「导入成功」和「用户中途走了」。这条落在真正的收尾处（成功分支），
            // 带来源域名 / 导入条数 / 整段耗时；失败仍由既有 import_error 覆盖，不在这里重复一条。
            try {
              recordAction('import_done', 'import-share-link', {
                source: 'share-link',
                ...(sourceHost === undefined ? {} : { host: sourceHost }),
                count: outcome.messageCount,
                ...buildMeta({
                  flow: 'import',
                  stage: 'import.commit',
                  attempt: 1,
                  status: 'ok',
                  durationMs: Date.now() - startedAt,
                }),
              })
            } catch {
              // 写日志失败不许把「导入成功」改判成失败（.catch 会把它记成 shareSaveFailed）
            }
          }
          if (!live.current) return undefined
          setStatus(outcome.ok ? { key: added > 0 ? 'historyImportedOne' : 'shareAlreadyImported', error: false } : { key: outcome.key, error: true })
          if (outcome.ok && added > 0) {
            onImported?.()
          }
          return undefined
        })
        .catch((err) => {
          try {
            record('import_error', 'error', 'share import failed', {
              source: 'share-link',
              ...(sourceHost === undefined ? {} : { host: sourceHost }),
              reason: err instanceof Error ? err.message : 'unknown',
            })
          } catch {}
          if (live.current) setStatus({ key: 'shareSaveFailed', error: true })
        })
        .finally(() => {
          inFlight.current = false
          importLatch.release(SHARE_IMPORT_FLOW)
          if (live.current) { setBusy(false); onSettled?.() }
        })
    },
    [onImported, openSession, otherBusy, ports],
  )

  return { ready: ports !== null, busy, stage, status, clearStatus: () => setStatus(null), submit }
}
