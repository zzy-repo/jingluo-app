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
import * as sha256Mod from '@jingluo/infrastructure/crypto/sha256'
const { sha256Hex } = sha256Mod
const createSha256StreamOpt = typeof sha256Mod.createSha256Stream === 'function' ? sha256Mod.createSha256Stream : undefined
import type { LegacyBackupPort, LegacyBackupRestorePort, LegacyBackupState } from '../firstRunChoice.js'
import { listLegacyBackupSets, readLegacyBackupSet } from './legacyBackupArchive.js'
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

const HEX_SHA256 = /^[0-9a-f]{64}$/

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
 * 解析失败会**清掉缓存**（`resolved = null`），让下一次 `inspect()` 真的重试一遍 ——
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
  let resolved: Promise<{ readonly filesDir: string; readonly port: LegacyBackupDirPort }> | null = null

  const resolveDir = async (): Promise<{ readonly filesDir: string; readonly port: LegacyBackupDirPort }> => {
    if (resolved === null) {
      resolved = (async () => {
        const filesDir = await methods.filesDir()
        if (filesDir.trim().length === 0) {
          throw new Error('原生侧给不出 filesDir（空串），无法定位 <filesDir>/backups')
        }
        return {
          filesDir,
          port: createNativeLegacyBackupDirPort({
            filesDir,
            list: methods.list,
            read: methods.read,
            ...(typeof methods.readChunk === 'function' ? { readChunk: methods.readChunk } : {}),
            sha256: methods.sha256,
          }),
        }
      })()
    }
    return resolved
  }

  const verifyFileSha256 = async (
    filesDir: string,
    backupDir: LegacyBackupDirPort,
    fileName: string,
    expectedSha256: string | null | undefined,
  ): Promise<boolean> => {
    if (typeof expectedSha256 !== 'string' || !HEX_SHA256.test(expectedSha256)) {
      return false
    }
    try {
      const nativeDigest = await methods.sha256(filesDir, fileName)
      if (typeof nativeDigest === 'string' && HEX_SHA256.test(nativeDigest)) {
        return nativeDigest === expectedSha256
      }
    } catch {
      // 原生摘要不可用时退回字节读取现算，绝不跳过防篡改核验。
    }
    const bytes = await backupDir.read(fileName)
    return bytes !== undefined && sha256Hex(bytes) === expectedSha256
  }

  return {
    inspect: async () => {
      try {
        const { filesDir, port: backupDir } = await resolveDir()
        const backup = await readLegacyBackupSet({ dir: backupDir, ...(restorer === undefined ? {} : { digest: sha256Hex, ...(createSha256StreamOpt === undefined ? {} : { digestStream: createSha256StreamOpt }) }) })
        const state = toState(backup)
        if (backup.state !== 'valid' || restorer === undefined || restorer.canRestore?.() === false) return state
        const { setId, summary, backupTime } = backup
        return { ...state, restore: {
          describe: () => ({ source: 'legacy-backup-archive', sourceVersion: 1 }),
          restore: async ({ capturedAt }) => {
            if (capturedAt !== backupTime.epochMs || summary.archiveName === null) {
              return { status: 'failed', reason: 'backup-candidate-changed' }
            }
            // 先校验清单与目录文件尺寸未变，再用原生流式 SHA-256（或回退字节哈希）核实归档字节未被替换，
            // 通过后直接复用 inspect 已解析完毕的备份源，消除百 MB 备份包二次跨桥读取、二次解包与全量会话重解析。
            const candidates = await listLegacyBackupSets(backupDir)
            const latest = candidates.find((item) => item.setId === setId)
            if (
              latest === undefined ||
              latest.state !== 'valid' ||
              latest.backupTime?.epochMs !== capturedAt ||
              latest.archiveName !== summary.archiveName ||
              latest.attachmentsName !== summary.attachmentsName ||
              latest.archiveSha256 !== summary.archiveSha256 ||
              latest.attachmentsSha256 !== summary.attachmentsSha256
            ) {
              return { status: 'failed', reason: 'backup-candidate-changed' }
            }
            const archiveIntact = await verifyFileSha256(filesDir, backupDir, summary.archiveName, summary.archiveSha256)
            if (!archiveIntact) {
              return { status: 'failed', reason: 'backup-candidate-changed' }
            }
            if (summary.attachmentsName !== null) {
              const attachmentsIntact = await verifyFileSha256(
                filesDir,
                backupDir,
                summary.attachmentsName,
                summary.attachmentsSha256,
              )
              if (!attachmentsIntact) {
                return { status: 'failed', reason: 'backup-candidate-changed' }
              }
            }
            return restorer.restore(backup)
          },
        } }
      } catch (error) {
        resolved = null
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
