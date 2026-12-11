import { sha256Hex } from '@jingluo/infrastructure/crypto/sha256'
import { readLegacyBackupSet, type LegacyBackupReadOutcome } from './legacyBackupArchive.js'

export type LegacyBackupImportPreview = Readonly<{
  previewId: string
  createdAt: string
  sessions: number
  messages: number
  attachments: number
}>
export type LegacyBackupImportResult = Readonly<{ added: number; merged: number; skipped: number }>

/**
 * 真实阶段（**适配器只报事实**，界面的阶段词在 `presentation/settings/importProgress.ts`）。
 *
 * - `reading`：等系统文件选择器 + 读文件字节（`deps.pick` 整段，原生侧一个调用，拆不开）；
 * - `unpacking`：打开归档、解包、解析清单（`readLegacyBackupSet`）；
 * - `verifying-manifest`：清单与本机拿到的文件对账（件数 / 告警 / 降级条数）；
 * - `comparing`：`deps.prepare` —— 导出旧快照、估算落位、与本机已有数据比对；
 * - `committing`：`merge` —— 写入 + 回读核验。桥层把这两件事放在**同一个事务**里
 *   （`manualBackupMerge.ts`：`runInTransaction` 里先 `applyMergedStagedToTarget` 再
 *   `verifyTargetReadBack`），中间没有可观察的分界点，所以**不拆成两阶段**——
 *   拆出来只能是编的「正在核验」。
 * - `prepared`：准备阶段正常结束（预览就绪，还没写任何东西）；
 * - `done` / `failed` / `cancelled`：终态。
 */
export type LegacyImportPhase =
  | 'reading'
  | 'unpacking'
  | 'verifying-manifest'
  | 'comparing'
  | 'committing'
  | 'prepared'
  | 'done'
  | 'failed'
  | 'cancelled'

/**
 * 一条进度事实。`completed` / `total` 是本适配器**真的知道**的条数（目前整段导入拿不到
 * 逐条计数，所以一律 null —— 界面据此画不确定进度，绝不拿 0 冒充 0%）。
 * 以后 B/E 从归档层或桥层拿到逐条 / 逐字节计数时，只要在这里填数，界面自动切成确定进度。
 */
export type LegacyImportProgressEvent = Readonly<{
  phase: LegacyImportPhase
  completed: number | null
  total: number | null
  /** 事件发生时刻（毫秒），用于界面算「已用 N 秒」 */
  at: number
}>

/** 进度订阅口（`presentation/settings/importProgress.ts` 的 store 挂在这上面） */
export type LegacyImportProgressPort = Readonly<{
  subscribe(listener: (event: LegacyImportProgressEvent) => void): () => void
}>

export type LegacyBackupImportCapability = {
  /**
   * 选档 + 读字节 + 校验清单 + 准备提交（**只读**，不写主库）。
   *
   * `signal` 是准备阶段的取消令牌：一 abort，本调用立刻拒绝（`LEGACY_IMPORT_CANCELLED`），
   * 预览态清空，`merge` 不可能再被调用。底层 work 没有取消口（原生读文件 / 桥层快照导出
   * 都不接受 signal），所以是「逻辑取消 + 迟到结果丢弃」，不是「打断 IO」。
   */
  pickPreview(options?: { readonly signal?: AbortSignal }): Promise<LegacyBackupImportPreview | null>
  merge(previewId: string): Promise<LegacyBackupImportResult>
  discard(previewId: string): void
  /** 真实阶段进度（可选：没有它，界面就只显示静态「处理中」，不会瞎编阶段） */
  readonly progress?: LegacyImportProgressPort
}
export type PickedLegacyBackupFile = Readonly<{ name: string; bytes: Uint8Array }>
export type VerifiedLegacyImport = Extract<LegacyBackupReadOutcome, { state: 'valid' }>
export const LEGACY_MANUAL_MAX_BYTES = 200 * 1024 * 1024
export const LEGACY_MANUAL_MAX_MANIFEST_BYTES = 4 * 1024 * 1024
const filePattern = /^(b-\d{8}T\d{9}Z)\.(manifest\.json|zip|attachments\.zip)$/
const invalid = () => new Error('请选择同一份支持的旧版鲸落备份的清单、主 ZIP 和清单声明的附件 ZIP。')

/** 准备阶段被取消（不是失败：不留失败文案，也不写任何数据） */
export const LEGACY_IMPORT_CANCELLED = 'legacy-import-cancelled'
const cancelled = () => new Error(LEGACY_IMPORT_CANCELLED)
export const wasLegacyImportCancelled = (error: unknown): boolean =>
  error instanceof Error && error.message === LEGACY_IMPORT_CANCELLED

/**
 * 让「取消」立刻可见：不打断底层 work（deps 没有取消口），但调用方马上拿到拒绝，
 * 迟到的结果在 `then` 里被丢弃（不会有人再用它）。
 */
const raceAbort = <T,>(work: Promise<T>, signal: AbortSignal): Promise<T> => {
  if (signal.aborted) return Promise.reject(cancelled())
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(cancelled())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

export const verifyPickedLegacyBackup = async (
  selected: readonly PickedLegacyBackupFile[],
  options: { readonly report?: (phase: LegacyImportPhase) => void } = {},
): Promise<VerifiedLegacyImport> => {
  if (selected.length < 2 || selected.length > 3) throw invalid()
  const files = new Map<string, Uint8Array>()
  let total = 0
  let setId: string | undefined
  for (const { name, bytes } of selected) {
    const suffix = filePattern.exec(name)
    total += bytes.byteLength
    if (suffix === null || files.has(name) || (setId !== undefined && setId !== suffix[1]) ||
        total > LEGACY_MANUAL_MAX_BYTES || (name.endsWith('.manifest.json') && bytes.byteLength > LEGACY_MANUAL_MAX_MANIFEST_BYTES)) {
      throw invalid()
    }
    setId = suffix[1]
    files.set(name, bytes)
  }
  // 这一段是真正的解包 + 解析清单（`readLegacyBackupSet` 不回调，所以只能标起止）
  options.report?.('unpacking')
  const result = await readLegacyBackupSet({
    dir: {
      list: async () => [...files].map(([name, bytes]) => ({ name, sizeBytes: bytes.byteLength, mtimeMs: 0 })),
      read: async (name) => files.get(name),
    },
    ...(setId === undefined ? {} : { setId }),
    digest: sha256Hex,
    limits: { maxTotalBytes: LEGACY_MANUAL_MAX_BYTES, maxManifestBytes: LEGACY_MANUAL_MAX_MANIFEST_BYTES },
  })
  if (result.state !== 'valid') throw new Error(invalid().message, { cause: result.state === 'corrupt' ? result.reason : 'no-backup-set' })
  // 清单与本机拿到的文件对账：件数、告警、降级条数三样都要对上才放行
  options.report?.('verifying-manifest')
  if (result.warnings.length !== 0 || result.skips.length !== 0 || result.counts.sessions === 0 ||
      files.size !== (result.summary.attachmentsName === null ? 2 : 3)) {
    await result.source.close()
    throw invalid()
  }
  return result
}

export const createLegacyBackupImport = (deps: {
  /**
   * `signal`：准备阶段取消令牌。原生实现目前忽略它（文件选择器与逐文件读取没有取消口），
   * 但**契约**在这里：能取消的实现（B 线后续的分片读取）可以照它提前收手。
   */
  pick: (options: { readonly signal: AbortSignal }) => Promise<readonly PickedLegacyBackupFile[] | null>
  /** 同上：`signal` 已 abort 时应当尽快放弃准备（当前原生实现忽略，由本适配器保证逻辑取消） */
  prepare: (
    backup: VerifiedLegacyImport,
    options: { readonly signal: AbortSignal },
  ) => Promise<() => Promise<LegacyBackupImportResult>>
}): LegacyBackupImportCapability => {
  let current: { id: string; run: () => Promise<LegacyBackupImportResult> } | undefined
  let revision = 0
  let busy = false
  const listeners = new Set<(event: LegacyImportProgressEvent) => void>()

  /**
   * 推一条真实阶段。**订阅方抛错不许改写导入结果**（进度是旁路，不是控制流）。
   * 只推新事件、不做回放：界面在开始准备之前就订阅，回放反而会把上一轮的终态重新点亮。
   */
  const emit = (phase: LegacyImportPhase, completed: number | null = null, total: number | null = null): void => {
    const event: LegacyImportProgressEvent = Object.freeze({ phase, completed, total, at: Date.now() })
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch {
        // 见上：进度订阅坏了也不能影响导入
      }
    }
  }
  const progress: LegacyImportProgressPort = {
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  const unavailable = () => new Error('这份预览已失效，请重新选择旧版备份。')
  return {
    progress,
    async pickPreview(options = {}) {
      if (busy) throw unavailable()
      const signal = options.signal ?? new AbortController().signal
      if (signal.aborted) {
        // 还没开始就被取消：与「取消了一次进行中的准备」同一结论，不报失败
        emit('cancelled')
        throw cancelled()
      }
      current = undefined
      const id = `legacy-${++revision}`
      busy = true
      let verified: VerifiedLegacyImport | undefined
      const releaseVerified = (): void => {
        const target = verified
        verified = undefined
        if (target !== undefined) void target.source.close().catch(() => undefined)
      }
      try {
        emit('reading')
        const selected = await raceAbort(deps.pick({ signal }), signal)
        // 用户在系统选择器里点了取消：流程结束，但没有「失败」，也没写任何东西
        if (selected === null) {
          emit('cancelled')
          return null
        }
        const checked = await verifyPickedLegacyBackup(selected, { report: emit })
        verified = checked
        emit('comparing')
        const prepared = deps.prepare(checked, { signal })
        let run: () => Promise<LegacyBackupImportResult>
        try {
          run = await raceAbort(prepared, signal)
        } catch (error) {
          // 取消（或 prepare 自己失败）：prepare 可能还在跑，迟到的 run 必须丢弃并释放 source，
          // 否则归档句柄留在那里、而且谁也不会再调它。
          void prepared.then(releaseVerified, releaseVerified)
          throw error
        }
        if (signal.aborted) {
          // 竞速赢在 abort 之前的极小窗口：结论仍然是「取消」
          releaseVerified()
          throw cancelled()
        }
        current = { id, run }
        verified = undefined
        emit('prepared')
        const { counts, backupTime } = checked
        return { previewId: id, createdAt: backupTime.iso, sessions: counts.sessions, messages: counts.messages, attachments: counts.files }
      } catch (error) {
        releaseVerified()
        emit(wasLegacyImportCancelled(error) ? 'cancelled' : 'failed')
        throw error
      } finally {
        busy = false
      }
    },
    async merge(id) {
      if (busy || current?.id !== id) throw unavailable()
      const { run } = current
      current = undefined
      busy = true
      // 进入提交阶段：`committing` 同时覆盖写入与回读核验（同一事务，中间没有分界点）。
      // 从这里开始**不可取消**，界面必须显示「正在核验/提交」，不许说成已取消。
      emit('committing')
      try {
        const result = await run()
        emit('done', result.added + result.merged + result.skipped, result.added + result.merged + result.skipped)
        return result
      } catch (error) {
        emit('failed')
        throw error
      } finally {
        busy = false
      }
    },
    discard(id) {
      if (current?.id === id) current = undefined
    },
  }
}