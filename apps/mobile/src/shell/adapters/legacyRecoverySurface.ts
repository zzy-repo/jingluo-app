/**
 * 旧版（2.0.2）自动备份直出逃生舱与隔离工作区一键重探恢复适配层。
 */
import type { SecureStorePort } from '@jingluo/contracts/security'
import type { LegacyAutoBackupSummary, ShellLegacyRecovery } from '../providers.js'
import { LEGACY_FAILED_AUTO_BACKUP_KEY } from './legacyBackupRestoreNative.js'
import { clearRecoveryReprobeCooldown } from './recoveryWorkspace.js'

export type LegacyAutoBackupExportBridge = {
  filesDir(): Promise<string>
  list(filesDir: string): Promise<readonly unknown[] | null | undefined>
  exportToCache?(
    filesDir: string,
    name: string,
  ): Promise<{ readonly uri: string; readonly name: string; readonly sizeBytes: number } | null>
}

export type ShareExportedZipPort = (input: {
  readonly uri: string
  readonly fileName: string
}) => Promise<boolean>

let manualLegacyReprobePending = false

export const requestManualLegacyReprobe = (): void => {
  manualLegacyReprobePending = true
}

export const consumeManualLegacyReprobePending = (): boolean => {
  const pending = manualLegacyReprobePending
  manualLegacyReprobePending = false
  return pending
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const isMainLegacyAutoBackupZipName = (name: string): boolean =>
  name.startsWith('b-') &&
  name.endsWith('.zip') &&
  !name.endsWith('.attachments.zip') &&
  !name.endsWith('.part')

const parseMainBackupSummaries = (raw: readonly unknown[] | null | undefined): readonly LegacyAutoBackupSummary[] => {
  if (!Array.isArray(raw)) {
    return []
  }
  const items: LegacyAutoBackupSummary[] = []
  for (const item of raw) {
    if (!isRecord(item)) {
      continue
    }
    const name = item.name
    const sizeBytes = item.sizeBytes
    const mtimeMs = item.mtimeMs
    if (
      typeof name === 'string' &&
      isMainLegacyAutoBackupZipName(name) &&
      typeof sizeBytes === 'number' &&
      Number.isFinite(sizeBytes) &&
      sizeBytes > 0 &&
      typeof mtimeMs === 'number' &&
      Number.isFinite(mtimeMs)
    ) {
      items.push({ name, sizeBytes, mtimeMs })
    }
  }
  items.sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : b.name.localeCompare(a.name)))
  return items
}

const defaultShareExportedZip: ShareExportedZipPort = async ({ uri }) => {
  const Sharing = await import('expo-sharing')
  if (!(await Sharing.isAvailableAsync())) {
    return false
  }
  await Sharing.shareAsync(uri, {
    mimeType: 'application/zip',
    UTI: 'public.zip-archive',
    dialogTitle: '导出旧版自动备份',
  })
  return true
}

export const createLegacyRecoverySurface = (input: {
  readonly isolatedWorkspace: boolean
  readonly inheritMissReported?: 'absent' | 'unreadable' | null
  readonly retryBoot: () => void
  readonly controlStore: SecureStorePort
  readonly primaryStore?: SecureStorePort
  readonly resolveNativeBackup: () => LegacyAutoBackupExportBridge | undefined
  readonly shareFile?: ShareExportedZipPort
}): ShellLegacyRecovery => {
  const shareFile = input.shareFile ?? defaultShareExportedZip

  const listLegacyAutoBackups = async (): Promise<readonly LegacyAutoBackupSummary[]> => {
    const bridge = input.resolveNativeBackup()
    if (bridge === undefined) {
      return []
    }
    const filesDir = (await bridge.filesDir()).trim()
    if (filesDir.length === 0) {
      return []
    }
    const raw = await bridge.list(filesDir)
    return parseMainBackupSummaries(raw)
  }

  const exportLegacyAutoBackup: ShellLegacyRecovery['exportLegacyAutoBackup'] = async (requestedName) => {
    const bridge = input.resolveNativeBackup()
    if (bridge === undefined || typeof bridge.exportToCache !== 'function') {
      throw new Error('当前环境不支持导出旧版自动备份。')
    }
    const filesDir = (await bridge.filesDir()).trim()
    if (filesDir.length === 0) {
      throw new Error('未能定位本机旧版自动备份目录。')
    }
    let targetName = typeof requestedName === 'string' ? requestedName.trim() : ''
    if (targetName.length === 0) {
      const candidates = parseMainBackupSummaries(await bridge.list(filesDir))
      const latest = candidates[0]
      if (latest === undefined) {
        throw new Error('本机未找到可导出的旧版自动备份（b-*.zip）。')
      }
      targetName = latest.name
    }
    if (!isMainLegacyAutoBackupZipName(targetName)) {
      throw new Error('所选旧版备份文件名不合法。')
    }
    const exported = await bridge.exportToCache(filesDir, targetName)
    if (exported === null || typeof exported.uri !== 'string' || exported.uri.length === 0) {
      throw new Error(`无法读取旧版备份文件（${targetName}）。`)
    }
    const shared = await shareFile({ uri: exported.uri, fileName: exported.name })
    return {
      shared,
      fileName: exported.name,
      sizeBytes: exported.sizeBytes,
    }
  }

  const retryPrimaryRecovery = async (): Promise<void> => {
    requestManualLegacyReprobe()
    await clearRecoveryReprobeCooldown(input.controlStore)
    if (input.primaryStore !== undefined) {
      try {
        await input.primaryStore.remove(LEGACY_FAILED_AUTO_BACKUP_KEY)
      } catch {
        // Advisory cleanup only.
      }
    }
    input.retryBoot()
  }

  return {
    isolatedWorkspace: input.isolatedWorkspace,
    inheritMissReported: input.inheritMissReported ?? null,
    retryPrimaryRecovery,
    listLegacyAutoBackups,
    exportLegacyAutoBackup,
  }
}
