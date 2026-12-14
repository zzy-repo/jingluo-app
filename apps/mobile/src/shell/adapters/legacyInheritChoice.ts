/**
 * 首启「是否继承旧版聊天记录」选择机制、未拿到旧数据自动直连 `POST /api/v1/feedback` 后台反馈与空间不足透明暂停协议。
 */
import { createMobileFeedbackContainerPorts } from './feedbackDeps.js'
import type { NetworkPort } from './modelsDeps.js'

export const LEGACY_INHERIT_CHOICE_KEY = 'jingluo.first-run.inherit-choice.v1'
export const LEGACY_INHERIT_CHOICE_SCHEMA = 'jingluo.first-run.inherit-choice' as const
export const LEGACY_INHERIT_CHOICE_VERSION = 1

export type LegacyInheritChoiceKind = 'inherit' | 'skip'
export type LegacyInheritChoiceReason = 'user' | 'fallback'

export type LegacyInheritChoiceRecord = {
  readonly schema: typeof LEGACY_INHERIT_CHOICE_SCHEMA
  readonly version: typeof LEGACY_INHERIT_CHOICE_VERSION
  readonly choice: LegacyInheritChoiceKind
  readonly decidedAt: number
  readonly reason?: LegacyInheritChoiceReason
  readonly buildId?: string
}

export type LegacyInheritChoiceWriteMeta = {
  readonly reason?: LegacyInheritChoiceReason
  readonly buildId?: string
}

export type LegacyInheritChoiceStorePorts = {
  readonly read: () => Promise<string | null>
  readonly write: (value: string) => Promise<void>
  readonly remove?: () => Promise<void>
  readonly now?: () => number
}

export type LegacyInheritChoiceStore = {
  readonly read: () => Promise<LegacyInheritChoiceRecord | null>
  readonly write: (
    choice: LegacyInheritChoiceKind,
    meta?: LegacyInheritChoiceWriteMeta,
  ) => Promise<LegacyInheritChoiceRecord>
  readonly clear: () => Promise<void>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const createLegacyInheritChoiceStore = (
  ports: LegacyInheritChoiceStorePorts,
): LegacyInheritChoiceStore => {
  const clock = ports.now ?? Date.now

  const read = async (): Promise<LegacyInheritChoiceRecord | null> => {
    try {
      const raw = await ports.read()
      if (typeof raw !== 'string' || raw.trim() === '') return null
      const parsed: unknown = JSON.parse(raw)
      if (!isRecord(parsed)) return null
      if (
        parsed.schema !== LEGACY_INHERIT_CHOICE_SCHEMA ||
        parsed.version !== LEGACY_INHERIT_CHOICE_VERSION ||
        (parsed.choice !== 'inherit' && parsed.choice !== 'skip') ||
        typeof parsed.decidedAt !== 'number' ||
        !Number.isSafeInteger(parsed.decidedAt) ||
        parsed.decidedAt <= 0
      ) {
        return null
      }
      const reason = parsed.reason === 'user' || parsed.reason === 'fallback' ? parsed.reason : undefined
      const buildId = typeof parsed.buildId === 'string' && parsed.buildId.length > 0 ? parsed.buildId : undefined
      return {
        schema: LEGACY_INHERIT_CHOICE_SCHEMA,
        version: LEGACY_INHERIT_CHOICE_VERSION,
        choice: parsed.choice,
        decidedAt: parsed.decidedAt,
        ...(reason === undefined ? {} : { reason }),
        ...(buildId === undefined ? {} : { buildId }),
      }
    } catch {
      return null
    }
  }

  const write = async (
    choice: LegacyInheritChoiceKind,
    meta?: LegacyInheritChoiceWriteMeta,
  ): Promise<LegacyInheritChoiceRecord> => {
    const buildId = typeof meta?.buildId === 'string' && meta.buildId.length > 0 ? meta.buildId : undefined
    const record: LegacyInheritChoiceRecord = {
      schema: LEGACY_INHERIT_CHOICE_SCHEMA,
      version: LEGACY_INHERIT_CHOICE_VERSION,
      choice,
      decidedAt: Math.max(1, Math.floor(clock())),
      ...(meta?.reason === undefined ? {} : { reason: meta.reason }),
      ...(buildId === undefined ? {} : { buildId }),
    }
    await ports.write(JSON.stringify(record))
    return record
  }

  const clear = async (): Promise<void> => {
    if (ports.remove !== undefined) {
      await ports.remove()
    } else {
      await ports.write('')
    }
  }

  return { read, write, clear }
}

/**
 * 零 WebView 毫秒级预检：是否应在首次启动（或从旧隔离工作区升级上来但尚未做过选择）时弹出「是否继承旧版聊天记录」选择卡片。
 *
 * 规则：
 *  - 已经做过显式选择（`inherit` 或 `skip`）→ 不再重复打扰；
 *  - 已有核验通过的迁移收据（`migrationMigrated === true`）→ 老用户已迁完，直接进；
 *  - 已有核验通过的新装收据且主库文件正常存在（`empty` 或 `has-sessions`）→ 已在使用中，直接进；
 *  - 主库已有会话（`targetStatus === 'has-sessions'`）或存在备份恢复记录（`hasBackupRecovery === true`）→ 直接进；
 *  - 其余首次打开新版、或此前被旧包暂放入隔离工作区但主库尚未初始化的场景 → 返回 `true`，让用户主动点击选择「继承」或「不继承」。
 */
export const shouldPromptLegacyInheritChoice = (input: {
  readonly recordedChoice: LegacyInheritChoiceKind | null
  readonly migrationMigrated: boolean
  readonly freshInstallConfirmed: boolean
  readonly targetStatus: 'absent' | 'empty' | 'has-sessions' | 'unknown'
  readonly hasBackupRecovery?: boolean
  readonly isolatedSelected?: boolean
}): boolean => {
  if (input.recordedChoice === 'inherit' || input.recordedChoice === 'skip') return false
  if (input.migrationMigrated) return false
  if (input.hasBackupRecovery === true) return false
  if (input.targetStatus === 'has-sessions') return false
  if (input.freshInstallConfirmed && input.targetStatus === 'empty') return false
  return true
}

export type EmptyTargetInheritRecoveryDecision =
  | { readonly action: 'normal' }
  | { readonly action: 'open-fallback-banner' }
  | { readonly action: 'auto-retry-inherit' }
  | { readonly action: 'clear-poisoned-skip-and-prompt' }
  | { readonly action: 'seal-user-skip' }

/**
 * Resolve fallback & poisoned-skip recovery state on unmigrated empty primary databases:
 * - Same-build fallback after an unreadable legacy read opens the primary DB cleanly while surfacing the retry banner.
 * - Cross-build upgrade after a fallback miss automatically retries full legacy migration without locking the user out.
 * - Legacy pre-fix `skip` records lacking `reason: 'user'` on empty DBs re-verify native disk presence once without WebView.
 */
export const resolveEmptyTargetInheritRecovery = async (input: {
  readonly savedRecord: LegacyInheritChoiceRecord | null
  readonly sqliteSettledSkip: boolean
  readonly migrationMigrated: boolean
  readonly freshInstallConfirmed: boolean
  readonly hasBackupRecovery: boolean
  readonly isolatedSelected: boolean
  readonly targetStatus: 'absent' | 'empty' | 'has-sessions' | 'unknown'
  readonly currentBuildId: string
  readonly hasLegacyOnDisk: () => Promise<boolean>
}): Promise<EmptyTargetInheritRecoveryDecision> => {
  if (
    input.migrationMigrated ||
    input.freshInstallConfirmed ||
    input.hasBackupRecovery ||
    input.isolatedSelected ||
    input.targetStatus !== 'empty'
  ) {
    return { action: 'normal' }
  }
  const { savedRecord, sqliteSettledSkip } = input
  if (savedRecord?.choice === 'inherit' && savedRecord.reason === 'fallback') {
    if (savedRecord.buildId !== undefined && savedRecord.buildId === input.currentBuildId) {
      return { action: 'open-fallback-banner' }
    }
    return { action: 'auto-retry-inherit' }
  }
  const hasSkip = savedRecord?.choice === 'skip' || sqliteSettledSkip
  if (hasSkip && savedRecord?.reason !== 'user') {
    let foundOnDisk = false
    try {
      foundOnDisk = await input.hasLegacyOnDisk()
    } catch {
      foundOnDisk = false
    }
    return foundOnDisk ? { action: 'clear-poisoned-skip-and-prompt' } : { action: 'seal-user-skip' }
  }
  return { action: 'normal' }
}

/**
 * 用户点击「继承旧版记录」后因磁盘空间不足暂停，UI 据此透明展示可用/所需空间与断点续传按钮。
 */
export class LegacyInheritSpaceBlockedError extends Error {
  readonly code = 'legacy-inherit-insufficient-space' as const
  readonly availableBytes: number | null
  readonly requiredBytes: number | null

  constructor(input: { readonly availableBytes: number | null; readonly requiredBytes: number | null }) {
    super('手机剩余存储空间不足，已保留旧记录与已暂存进度')
    this.name = 'LegacyInheritSpaceBlockedError'
    this.availableBytes = input.availableBytes
    this.requiredBytes = input.requiredBytes
  }
}

export class LegacyInheritChoiceRequiredError extends Error {
  readonly code = 'legacy-inherit-choice-required' as const
  constructor() {
    super('等待用户选择是否继承旧版聊天记录')
    this.name = 'LegacyInheritChoiceRequiredError'
  }
}

export type LegacyInheritMissReportInput = {
  readonly network: NetworkPort
  readonly baseUrl?: string
  readonly appVersion?: string | null
  readonly versionCode?: number
  readonly platform?: string
  readonly missKind: 'absent' | 'unreadable'
  readonly failureCode?: string | null
  readonly subStage?: string | null
  readonly rescueEvidence?: Readonly<Record<string, unknown>> | null
  readonly backupStatus?: string | null
  readonly now?: () => number
  /** Maximum blocking duration before releasing UI to enter normal use (default 1500ms). */
  readonly maxBlockingMs?: number
}

/**
 * 当用户明确点击「继承旧版记录」但未获取到任何旧版数据时，自动构造脱敏诊断载荷并直连 `POST /api/v1/feedback` 发送问题反馈。
 * 绝不抛出未捕获异常阻塞用户进入正常使用。
 */
export const reportLegacyInheritMissToBackend = async (
  input: LegacyInheritMissReportInput,
): Promise<{ readonly submitted: boolean; readonly receiptId?: string }> => {
  const maxWait = Math.max(0, Math.floor(input.maxBlockingMs ?? 1500))
  const appVersion = typeof input.appVersion === 'string' && input.appVersion.trim() !== ''
    ? input.appVersion.trim()
    : 'unknown'
  const platform = typeof input.platform === 'string' && input.platform.trim() !== ''
    ? input.platform.trim()
    : 'android'

  const sendTask = (async (): Promise<{ readonly submitted: boolean; readonly receiptId?: string }> => {
    try {
      const ports = createMobileFeedbackContainerPorts({
        network: input.network,
        baseUrl: input.baseUrl ?? '',
        capabilities: {
          'archive-share': 'unavailable',
          'files-and-originals': 'unavailable',
          'in-app-update': 'unavailable',
          'secure-credentials': 'unavailable',
          speech: 'unavailable',
          'sqlite-main-store': 'unavailable',
        },
        versionCode: input.versionCode ?? 0,
        ...(input.now === undefined ? {} : { now: input.now }),
        collectBaseSnapshot: () => ({
          appVersion,
          platform,
          bootStatus: `legacy-inherit-miss:${input.missKind}`,
          capabilityStatus: input.failureCode ?? input.missKind,
        }),
      })
      const evidenceSummary = input.rescueEvidence ? JSON.stringify(input.rescueEvidence).slice(0, 240) : 'none'
      const note =
        `[auto-legacy-inherit-miss] 用户选择继承旧版记录但未获取到旧数据` +
        ` | kind=${input.missKind}` +
        ` | code=${input.failureCode ?? 'none'}` +
        ` | stage=${input.subStage ?? 'none'}` +
        ` | backup=${input.backupStatus ?? 'none'}` +
        ` | evidence=${evidenceSummary}`
      const prepared = await ports.feedbackPreview({ category: 'bug', description: note, allowUserContent: true })
      const outcome = await ports.feedbackSubmit({
        preview: prepared,
        category: 'bug',
        note,
        allowUserContent: true,
      })
      if (outcome.ok) {
        return { submitted: true, receiptId: outcome.id }
      }
      return { submitted: false }
    } catch {
      return { submitted: false }
    }
  })()

  if (maxWait === 0) {
    void sendTask
    return { submitted: false }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      sendTask,
      new Promise<{ readonly submitted: boolean }>((resolve) => {
        timer = setTimeout(() => resolve({ submitted: false }), maxWait)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
