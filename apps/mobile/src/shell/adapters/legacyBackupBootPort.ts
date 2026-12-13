/**
 * 旧版自动备份（`<filesDir>/backups` 里的 `b-*.zip`）→ 首启闸门 `LegacyBackupPort` 的适配层。
 *
 * 三件事：解析 `filesDir`（只有原生知道）、调 `readLegacyBackupSet` 判三态、把
 * `LegacyBackupReadOutcome` 折成闸门认的 `LegacyBackupState`（`available` / `absent` / `unknown`）。
 *
 * ## 为什么 `corrupt` 折成 `unknown` 而不是 `absent`
 *
 * `absent` 的含义是「一份清单都没有，旧壳从来没备份过」—— 界面据此告诉用户「没有可恢复的备份」，
 * 用户会放弃。而 `corrupt` 是**有东西但读不懂**（归档缺了、字节数对不上、清单没经过落盘校验）。
 * 这两件事对用户完全不同：后者还能去找旧版本重试、还能从别处捞，前者只能认了。
 * 把 `corrupt` 说成 `absent` 等于替用户提前放弃。
 *
 * ## 为什么失败也折成 `unknown`
 *
 * 读备份出错（权限 / IO / 原生抛）说明「这次没查成」，不是「没有备份」。闸门见到 `unknown`
 * 会保留旧库原状、不建空库 —— 这是失败关闭的正确方向。
 *
 * ## 为什么不用 `import type` 引原生模块
 *
 * 那会多一条「shell-adapters → 原生包」的跨包相对依赖（`MONO-CROSS-PKG-REL` 会如实记账）。
 * 这个文件只需要四个方法的结构，用本地最小形状即可，装配层把真句柄传进来时结构自然兼容。
 */
import { sha256Hex } from '@jingluo/infrastructure/crypto/sha256'
import type { LegacyBackupPort, LegacyBackupRestorePort, LegacyBackupState } from '../firstRunChoice.js'
import { readLegacyBackupSet } from './legacyBackupArchive.js'
import type { LegacyBackupDirPort, LegacyBackupReadOutcome } from './legacyBackupArchive.js'
import { createNativeLegacyBackupDirPort } from './legacyBackupArchiveNative.js'

/** 原生侧四个只读方法的最小形状（与 `JingluoLegacyBackupHandle` 结构兼容）。 */
export type LegacyBackupNativeMethods = {
  filesDir(): Promise<string>
  list(filesDir: string): Promise<readonly unknown[] | null | undefined>
  read(filesDir: string, name: string): Promise<Uint8Array | ArrayBuffer | null | undefined>
  readChunk?(filesDir: string, name: string, offset: number, length: number): Promise<Uint8Array | ArrayBuffer | null | undefined>
  sha256(filesDir: string, name: string): Promise<string | null | undefined>
}

const toState = (outcome: LegacyBackupReadOutcome): LegacyBackupState => {
  if (outcome.state === 'none') {
    return {
      status: 'absent',
      capturedAt: null,
      detail: '手机里没有旧版自动备份（一份备份清单都没有）',
      source: null,
    }
  }
  if (outcome.state === 'corrupt') {
    return {
      status: 'unknown',
      capturedAt: null,
      detail: `找到一份旧备份但读不懂（${outcome.reason}）：${outcome.detail}`,
      source: outcome.backupTime === null ? null : outcome.backupTime.source,
    }
  }
  return {
    status: 'available',
    capturedAt: outcome.backupTime.epochMs,
    detail: `备份于 ${outcome.backupTime.iso}（时间来源：${outcome.backupTime.source}）`,
    source: outcome.backupTime.source,
  }
}

/**
 * 造一个闸门可用的备份检查口。
 *
 * `filesDir` 只在第一次 `inspect()` 时解析并缓存：它是异步的原生调用，而
 * `createNativeLegacyBackupDirPort` 需要同步的非空字符串。
 *
 * 解析失败会**清掉缓存**（`dir = null`），让下一次 `inspect()` 真的重试一遍 ——
 * 而不是把一个失败的 Promise 永久缓存下去，让用户连点「重试」都只能拿到同一个错。
 */
export type VerifiedLegacyBackup = Extract<LegacyBackupReadOutcome, { state: 'valid' }>
export type LegacyBackupRestorer = {
  canRestore?(): boolean
  restore(backup: VerifiedLegacyBackup): ReturnType<LegacyBackupRestorePort['restore']>
}

export const createLegacyBackupBootPort = (
  methods: LegacyBackupNativeMethods,
  restorer?: LegacyBackupRestorer,
): LegacyBackupPort => {
  let dir: Promise<LegacyBackupDirPort> | null = null

  const resolveDir = async (): Promise<LegacyBackupDirPort> => {
    if (dir === null) {
      dir = (async () => {
        const filesDir = await methods.filesDir()
        if (filesDir.trim().length === 0) {
          throw new Error('原生侧给不出 filesDir（空串），无法定位 <filesDir>/backups')
        }
        return createNativeLegacyBackupDirPort({
          filesDir,
          list: methods.list,
          read: methods.read,
          ...(typeof methods.readChunk === 'function' ? { readChunk: methods.readChunk } : {}),
          sha256: methods.sha256,
        })
      })()
    }
    return dir
  }

  return {
    inspect: async () => {
      try {
        const backupDir = await resolveDir()
        const backup = await readLegacyBackupSet({ dir: backupDir, ...(restorer === undefined ? {} : { digest: sha256Hex }) })
        const state = toState(backup)
        if (backup.state !== 'valid' || restorer === undefined || restorer.canRestore?.() === false) return state
        const { setId, summary, backupTime } = backup
        return { ...state, restore: {
          describe: () => ({ source: 'legacy-backup-archive', sourceVersion: 1 }),
          restore: async ({ capturedAt }) => {
            if (capturedAt !== backupTime.epochMs) return { status: 'failed', reason: 'backup-candidate-changed' }
            const current = await readLegacyBackupSet({ dir: backupDir, setId, digest: sha256Hex })
            if (current.state !== 'valid' || current.backupTime.epochMs !== capturedAt ||
              current.summary.archiveSha256 !== summary.archiveSha256 ||
              current.summary.attachmentsSha256 !== summary.attachmentsSha256) {
              return { status: 'failed', reason: 'backup-candidate-changed' }
            }
            return restorer.restore(current)
          },
        } }
      } catch (error) {
        dir = null
        return {
          status: 'unknown',
          capturedAt: null,
          detail: `检查旧版备份时出错：${
            error instanceof Error ? `${error.name}: ${error.message}` : String(error)
          }`,
          source: null,
        }
      }
    },
  }
}
