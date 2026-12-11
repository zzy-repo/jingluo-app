import { useCallback, useState } from 'react'

import { translateUntrusted } from './chatI18n.js'
import { useShellRuntime } from '../../shell/providers.js'
import { exportFileName } from '../settings/dataManagementRuntime.js'
import { zipArchive } from '../settings/archiveZip.js'
import { deliverArchiveZip } from './chatArchiveDeliveryAdapter.js'

export type ChatDrawerExportStatus = {
  readonly tone: 'ok' | 'error'
  readonly text: string
} | null

export interface ChatDrawerExportApi {
  readonly available: boolean

  readonly exporting: boolean
  readonly status: ChatDrawerExportStatus

  exportSelected(ids: readonly string[]): Promise<boolean>
  clearStatus(): void
}

export const EXPORT_UNWIRED_HINT = '导出选中：本机装配未完成，导出端口还没接上，暂时不能导出'

const EMPTY_ARCHIVE_TEXT = '当前没有可导出的对话。'

export const useChatDrawerExport = (): ChatDrawerExportApi => {
  const runtime = useShellRuntime()
  const container = runtime.container
  const [exporting, setExporting] = useState(false)
  const [status, setStatus] = useState<ChatDrawerExportStatus>(null)

  const available = container !== null && typeof container.features.history.export === 'function'

  const clearStatus = useCallback(() => {
    setStatus(null)
  }, [])

  const exportSelected = useCallback(
    async (ids: readonly string[]): Promise<boolean> => {
      if (container === null) {
        setStatus({ tone: 'error', text: EXPORT_UNWIRED_HINT })
        return false
      }
      if (ids.length === 0) {
        setStatus({ tone: 'error', text: translateUntrusted('historyExportSelectedEmpty') })
        return false
      }
      setExporting(true)
      setStatus(null)
      try {
        const result = await container.features.history.export({ sessionIds: ids })
        if (result.entries.length === 0) {
          setStatus({ tone: 'error', text: EMPTY_ARCHIVE_TEXT })
          return false
        }
        const bytes = await zipArchive(result.entries)
        await deliverArchiveZip({ bytes, fileName: exportFileName(new Date()) })
        setStatus({
          tone: 'ok',
          text: translateUntrusted('historyExportedSelectedCount', { count: result.stats.sessions }),
        })
        return true
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        setStatus({ tone: 'error', text: translateUntrusted('historyExportFailed', { message }) })
        return false
      } finally {
        setExporting(false)
      }
    },
    [container],
  )

  return { available, exporting, status, exportSelected, clearStatus }
}
