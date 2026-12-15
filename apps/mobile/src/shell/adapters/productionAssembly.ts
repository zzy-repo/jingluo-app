import { safeResponsesRoundTiming } from './responsesRoundTiming.js'
/**
 * W15-02 子项 C：移动端一键生产级装配器（`assembleFullMobileEnvironment`）。
 *
 * 把 4 个 `PORT_SLOTS`（`sqlite`、`legacy-idb`、`host-ports`、`native-adapters`）
 * 与全部 15 个 `FeaturePorts`（F01–F15）一次性组装成完整的 `RootEnvironment`，
 * 可直接传给 `composeRoot(env)` 或作为 `runStartupSequence({ load })` 的加载器。
 *
 * 边界纪律：
 *   · 零静态宿主依赖（不 import `expo-*` / `react-native`）；
 *   · 所有宿主端口（`driver`、`network`、`secureStore`、`files`、`adapters`、`baseUrl`）
 *     一律由参数注入，因此裸 Node 单测用 `createMemorySqliteDriver()` + 内存端口即可 100% 跑通。
 */
import { getAppConfig, getConsumeConfig, getPayConfig } from '@jingluo/app-config'
import { CONSUME_PATHS } from '@jingluo/contracts/consumeEndpoints'
import type { CheckoutPort as BillingCheckoutPort } from '@jingluo/billing'
import type { UpdateInstallerPort } from '../../../../../src/features/updates/index.js'
import {
  createRevisionStore,
  type RevisionStore,
  type SqliteDriverPort,
  type SqliteTransactionScope,
} from '@jingluo/infrastructure/storage/sqlite'
import type {
  Checksum,
  Clock,
  IdSource,
  SnapshotPort,
  SourcePort,
  StorageWitness,
  TargetPort,
  TextStore,
} from '@jingluo/contracts/migration'
import type { HashFn } from '@jingluo/contracts/attachments'
import type { ContentAddressedStorePort, DurableFilePort, FilePort } from '@jingluo/contracts/files'
import type { SecureStorePort } from '@jingluo/contracts/security'
import type { CapabilityReport, MobilePlatform, PlatformPorts, RootEnvironment } from '../composeRoot.js'
import type { FeaturePorts } from '../featurePorts.js'
import { registerNativeSha256StreamFactory, sha256Hex } from '@jingluo/infrastructure/crypto/sha256'
import { createNativeLegacyBackupImport } from './legacyBackupImportNative.js'
import { createWebLegacyBackupImport } from './legacyBackupImportWeb.js'
import { createWebSqliteSessionBackgroundImageBackend } from './webStoragePorts.js'
// W17-Lane1：旧 IndexedDB（chat-demo v15）→ 主库的桥接迁移（导出 → staging → 对账 → 提交 → 搬运）
import { boot as migrationBoot, bridge as legacyBridge } from '@jingluo/infrastructure/migration'
import { readVerifiedNativeBridgeCommit } from './nativeMigrationReceipt.js'
// 上下文压缩（M6）：B 类派生存储（M4 的 SQLite 实现）+ 分支路径哈希（M3 纯内核）
import { createSqliteCompactionStore } from '@jingluo/infrastructure/storage/sqlite/compaction'
import { createBranchPathHasher } from '@jingluo/core/context'
// V1 热态增量同步（S2 建）：句柄 tracker。装配层是唯一创建者；切号全清、删会话按会话失效
import { createContextSyncTracker, type ContextSyncTracker } from '@jingluo/core/contextSync'
import {
  COMPACTION_ALGORITHM_VERSION,
  COMPACTION_SCHEMA_VERSION,
  type CompactionCompactedResult,
  type CompactionEpoch,
  type CompactionExecuteInput,
  type CompactionStorePort,
} from '@jingluo/contracts/context'
import {
  DEFAULT_BACKUP_KDF_VERSION,
  createBackupCrypto,
  refreshBackupCryptoCapability,
  type BackupCryptoCapability,
} from '@jingluo/infrastructure/backup/crypto'
import {
  BACKUP_KEY_RECORD_SCHEMA,
  createBackupKeyStore,
  keyRefOfRecord,
  stringifyBackupKeyRecord,
} from '@jingluo/infrastructure/backup/key-store'
import {
  BACKUP_KEY_STORE_KEY_V1,
  createMigratingSecureStoreKeyPorts,
  type NativeAesGcmHost,
} from '@jingluo/infrastructure/crypto/native'
import { createContentAddressedStore } from '@jingluo/infrastructure/filesystem/content-store'
import {
  DEFAULT_BACKUP_DIR,
  type AtomicRenamePort,
  type NativeBackupArchivePort,
} from '@jingluo/infrastructure/backup/private-dir'
import {
  assembleMobilePorts,
  createPortRegistry,
  type EnvironmentSeed,
  type LegacyIdbSlotPorts,
  type PortRegistry,
  type PortSlot,
  type SqliteSlotPorts,
} from '../featureWiring.js'
import { createAccountScopeHandles, createScopedSessionStore, requireAccountScopeStorage } from '../accountScopeGuard.js'
import { createSqliteScopeOwnership } from '@jingluo/infrastructure/storage/tombstone'
import { createMobileAccountsBundle } from './accounts.js'
import { createConsumeCommercialGateway, deriveInferenceBaseUrl } from '../../../../../src/infrastructure/providers/consumeCommercialGateway.js'
import {
  isManagedModelSource,
  managedKeyFailureNote,
  type ModelSourceFacts,
  type ModelSourceSelection,
} from './managedKeyPolicy.js'
import {
  DEFAULT_CONTINUATION_MAX_AGE_MS,
  ResponsesContinuationSdk,
  ResponsesGateway,
  type ContinuationKey,
  type ContinuationPoint,
} from '../../../../../src/services/api/responses/index.js'
import {
  createPersistedRecordedUsageStore,
  createRecordedUsageRegistry,
  fetchRecordedUsage,
  normalizeUsageCurrency,
  type PersistedRecordedUsageRecord,
  type RecordedUsage,
  type RecordedUsageLookup,
} from './recordedUsage.js'
import { createDeepSeekOfficialGateway } from './deepseekOfficialGateway.js'
import {
  createOpenAIChatCompletionsGateway,
  createThirdPartyAnthropicGateway,
  createThirdPartyOpenAIGateway,
} from './thirdPartyGateway.js'
import { createResponsesFetch } from './responsesFetch.js'
import { createTestGatewayProtocol, readTestGatewayProfile } from './testGatewayProtocol.js'
import { logStreamCadence } from '../../infrastructure/streamCadence.js'
import { createResponsesRoundPayload } from './responsesRoundRequest.js'
import { getPrepareControls, type RoundCompletionUsageContext } from './responsesTransport.js'
import {
  casPartitionScope,
  compressGzipPayload,
  computeCasExpiresAt,
  createPersistedAttachmentCasCache,
  registerUploadedAttachmentCas,
  rememberCasSourcePayload,
  supportsResponsesImages,
  wrapFetchWithCasMissRecovery,
  type PersistedAttachmentCasCache,
  type UploadAttachmentCasResult,
} from './responsesImages.js'
import { createDefaultChatBackgroundPort, type DefaultBackgroundMedia } from './defaultChatBackground.js'
import {
  createSqliteSessionBackgroundImageBackend,
  setSessionBackgroundImageBackend,
} from './sessionBackground.js'
import {
  createMobileTombstoneStore,
  createScopedTombstoneReadPort,
  type TombstoneReadPort,
} from '../deletionTombstoneWiring.js'
import {
  ANNOUNCEMENT_READ_KEY,
  createAnnouncementGateBookStore,
  createAnnouncementReadStore,
  createRemoteAnnouncementPort,
} from './announcements.js'
import { createMobileAttachmentDeps, type MobileAttachmentDepsInput } from './attachmentDeps.js'
import { createMobileTitleGenerator } from './autoTitleDeps.js'
import {
  DEFAULT_CHAT_MODEL,
  createCompactionAnchorTable,
  createCompactionRoundTable,
  createProductionChatDeps,
  noApiKeyError,
  resolveCustomPromptReader,
  type MobileChatCompactionWiring,
} from './chatDeps.js'
import { createMobileCompactionDeps, type MobileCompactionDeps } from './compactionDeps.js'
// V1 装配级开关：唯一真源是契约的缺省值，本层只经这个读口**现读**一次（装配时读一次，运行期由
// `compactionDeps` 每次入口再读 —— 两层读的是同一个函数，不存在第二份缓存）
import { readContextEnhancementMode } from './contextMode.js'
import {
  createCompactionMemoryBridge,
  createSqlSessionMemoryPinStore,
  type CompactionMemoryBridge,
} from './compactionMemoryBridge.js'
import { swapDerivedScope } from '../accountScopeGuard.js'
import {
  SESSION_PROMPT_KEY_PREFIX,
  SESSION_PROMPT_KEY_RANGE_END,
  chatRequestPreferences,
  notifySessionPromptsChanged,
  sessionPromptSpec,
} from './chatRequestPreferences.js'
import {
  DEFAULT_RESTORE_STAGING_DIR,
  createMobileBackupCrypto,
  createMobileDataProtectionDeps,
  createUnavailableBackupCrypto,
  scopeKeyOf,
  UNAVAILABLE_BACKUP_KEY_REF,
  type BackupKeyRef,
  type MobileBackupCrypto,
  type MobileSnapshotSources,
  type SnapshotRevisionPort,
} from './dataProtectionDeps.js'
import {
  createMobileFeedbackContainerPorts,
  createMobileFeedbackDeps,
  type FeedbackContainerPorts,
} from './feedbackDeps.js'
import {
  createAppendImportTransaction,
  createAtomicHistoryImport,
  createMobileHistoryDeps,
  createSqlSessionPromptStore,
  settlePendingImport as settlePendingImportAtBoot,
  type ImportSettlement,
} from './historyDeps.js'
import {
  createMobileLogBuffer,
  installAppStateLog,
  installGlobalErrorLog,
  withNetworkLog,
  type MobileLogBuffer,
} from './mobileDiagnostics.js'
import { assembleFeedbackSnapshot } from './feedbackSnapshot.js'
import { createMobileMemoryDeps } from './memoryDeps.js'
import { createMobileMessagesDeps } from './messagesDeps.js'
import {
  createManagedModelDirectory,
  createMobileModelsDeps,
  createModelPricingDirectory,
  type NetworkPort,
  type ReadManagedModelDirectory,
  type ReadModelPricingDirectory,
} from './modelsDeps.js'
import { createMobilePurchasesBundle } from './purchasesDeps.js'
import { createSqlBillingStorage } from './sqlBillingStorage.js'
import { createMobileSessionStore } from './sessionStore.js'
// A2：会话常驻设定（Segment 0 的 A 类原文）的读写口。**与压缩开关无关** ——
// 它是用户亲手写的原文，V1 也要照常读写（关掉的是增强能力，不是用户数据）
import { createMobileSettingsDeps, createSqlSettingsStore } from './settingsDeps.js'
import { createMobileStorageSummaryDeps } from './storageSummaryDeps.js'
import type { ExportCacheIo } from '../../presentation/data-protection/exportCacheSweep.js'
import type { StorageSummaryPort } from '../../presentation/data-protection/storageSummaryPort.js'
import { createHostStorage, createMemoryStorage, createWriteThroughStorage, type HostStorageArea, type StorageLike } from './storage.js'
import { GATE_BOOK_STORAGE_KEY } from '../../../../../src/features/announcements/index.js'
import {
  bindTelemetryBatchReporter,
  bindTelemetryPersistence,
  buildMeta,
  flushOfflineTelemetry,
  getLastFailureDiagnostic,
  record,
  recordError,
  restoreOfflineTelemetry,
  TELEMETRY_QUEUE_STORAGE_KEY,
  type LogEntry,
} from '../logging.js'
import { recentBugDiagnostics, RECENT_DIAGNOSTIC_LOG_LIMIT } from '../recentBugDiagnostics.js'
import { runBootStage, tagBootStageError } from '../startupStageError.js'
import { createReleaseManifestPort } from './updates.js'
import { createInviteAffWebPort } from './inviteAff.js'
import { createMobileWalletBundle } from './walletDeps.js'
import type { LegacyIdbProbePort } from './legacyIdbProbe.js'
import { legacySnapshotFromProbe, platformCapabilities, type MobilePorts } from '../composeRoot.js'
import {
  createBackupScheduler,
  decideManifestCommitState,
  type BackupRunnerPort,
  type BackupSchedulerPort,
  type PersistedSchedulerState,
  type ScheduledBackupPoint,
  type SchedulerLifecyclePort,
  type SchedulerTimerPort,
} from '@jingluo/core/data-protection'
import {
  createOperationLog,
  isOperationLogRecoverableError,
  type OperationLog,
  type OperationLogStore,
} from '@jingluo/infrastructure/storage/outbox/operationLogJournal'
import {
  createBackupSchedulerExecutor,
  type BackupIdentityFacts,
  type BackupSchedulerExecutor,
} from '@jingluo/infrastructure/storage/outbox/backupSchedulerExecutor'
import {
  runFileObjectsMigration,
  type FileObjectsMigrationRun,
  type MigrationProtectionPort,
} from '@jingluo/infrastructure/storage/sqlite/migrateFileObjects'
import type {
  BackupManifest,
  BackupSetInput,
  PrivateDirBackupAdapter,
} from '@jingluo/infrastructure/backup/private-dir'

/**
 * BYOK「使用自定义模型压缩」开关（缺省关闭）。
 *
 * 为什么放一个可变持有者而不是读设置表：`MobileCompactionWiring.useCustomCompactionModel` 是**同步**
 * 取值器（端口选择就发生在同步的 `resolvePort()` 里），而设置表是异步读。所以持有一份同步缓存，
 * 由设置页（M7/M8）在读写设置时调用 {@link setCustomCompactionModelEnabled} 同步过来。
 * **缺省 false**：没接线 = 一条压缩请求都不发 —— 隐私红线不给默认值留余地（方案 §5.3）。
 */
const customCompactionModelEnabled = { enabled: false }

export const setCustomCompactionModelEnabled = (enabled: boolean): void => {
  customCompactionModelEnabled.enabled = enabled === true
}

export const isCustomCompactionModelEnabled = (): boolean => customCompactionModelEnabled.enabled

/** 压缩链路的诊断出口：只写 warn 级、带事件名，方便 logcat / 控制台按 `[compaction]` grep */
const compactionLog = (event: string, detail: Record<string, unknown>): void => {
  console.warn(`[compaction] ${event}`, detail)
}

/**
 * scope 绑定的 B 类派生存储句柄（M6 接线点 1）。
 *
 * 两条纪律：
 *   1. **一个 scope 一个实例**：`createSqliteCompactionStore({ driver, scopeId })` 的实例与 `scopeId`
 *      一对一绑定，入参会 `assertBoundScope`，复用旧实例会直接抛 `cross-scope`；
 *   2. **现取 scope、绝不快照**：装配发生在 boot（那时活动 scope 必然是游客），把
 *      `readScopeId()` 在装配期求值成字符串就会在登录 / 切号后继续用旧 scope ——
 *      这正是本仓库 `P0-06` 修过的那类缺陷（内容寻址仓的 `scopeId` getter 是同一处教训）。
 *      `current()` 每次现读，scope 一变立刻撤在途并换实例，所以即使有人绕过切换流程改账号也不会串。
 */
type ScopedCompactionStore = {
  /** 当前绑定的 scope（`null` = 还没有实例）；切换流程用它当 `from` */
  readonly boundScope: string | null
  /** 为 `scopeId` 建实例（失败必须抛：`requireScopeId` 会拒绝空作用域） */
  open(scopeId: string): void
  /** 丢掉旧实例（进程内没有「关闭连接」这回事：连接归 `driver`，这里只丢句柄） */
  close(): void
  /** 现取当前活动 scope 的实例（scope 变了就先切号再给新实例） */
  current(who: string): CompactionStorePort
}

/**
 * `window-only` 下的「零纪元」存储口（V1）。
 *
 * 为什么要有：`chatDeps` 的纪元读口是**失败关闭**的（读纪元失败要抛，因为「读不到当没压过」
 * 会把已经压缩过的原文重新塞回热窗口、越线时静默丢历史）。V1 没有纪元库，如果让那个读口
 * 拿到 `undefined` / 让 `listBySession` 抛，聊天第一轮就发不出去。
 * 所以这里给一个**明确的空实现**：`listBySession()` 返回空数组 ——
 * 「读过，且一枚纪元都没有」，与「读失败」是两件必须分开的事。
 *
 * 写口（`saveEpoch` / `markSuperseded` / `deleteEpochs`）在 V1 结构性不可达：调度器已短路，
 * 不会有任何结果落下来。保留成 no-op 而不是抛错，是为了「万一哪天有人手滑调了一次」也不至于
 * 把主链路炸掉 —— B 类派生数据丢了可以重建，原文丢了不行。
 */
const createZeroEpochStore = (): CompactionStorePort => ({
  listBySession: async () => [],
  saveEpoch: async () => undefined,
  markSuperseded: async () => undefined,
  dropBySession: async () => 0,
  listEvictable: async () => [],
  deleteEpochs: async () => 0,
})

const createScopedCompactionStore = (deps: {
  readonly driver: SqliteDriverPort
  readonly readScopeId: () => string
  /**
   * V1：`window-only` 下**不建** `createSqliteCompactionStore` 实例。
   * 建了也没有一句 `saveEpoch` 会落下来（调度器已短路），只是白占一个句柄 + 白读一次派生库；
   * 但**绑定 scope 这件事必须保留** —— 切号事务（`swapDerivedScope` 的 close/open）和
   * 「现读 scope ≠ 绑定 scope」检测都靠 `bound`，而锚点表清理正挂在那条链上（见 `syncCompactionScope`）。
   */
  readonly windowOnly: boolean
  /** 现读 scope 与绑定 scope 不一致时通知装配层（撤在途 + 清内存表） */
  readonly onScopeLost: (reason: string) => void
  readonly log: (event: string, detail: Record<string, unknown>) => void
}): ScopedCompactionStore => {
  let bound: string | null = null
  let instance: CompactionStorePort | null = null

  const requireScope = (who: string): string => {
    const scope = deps.readScopeId()
    if (typeof scope !== 'string' || scope.trim() === '') {
      throw new Error(
        `context-compaction: ${who} 拿不到活动 scope，拒绝在无作用域下读写 B 类派生数据（纪元没有「无主」这一档）`,
      )
    }
    return scope.trim()
  }

  const open = (scopeId: string): void => {
    const next: CompactionStorePort = deps.windowOnly
      ? createZeroEpochStore()
      : createSqliteCompactionStore({ driver: deps.driver, scopeId })
    bound = scopeId
    instance = next
    deps.log('compaction.store.opened', { scopeId, windowOnly: deps.windowOnly })
  }

  return {
    get boundScope() {
      return bound
    },
    open,
    close(): void {
      if (instance === null) {
        return
      }
      deps.log('compaction.store.closed', { scopeId: bound })
      bound = null
      instance = null
    },
    current(who: string): CompactionStorePort {
      const scope = requireScope(who)
      if (instance !== null && bound === scope) {
        return instance
      }
      if (instance !== null) {
        // 现读的 scope 与绑定不同 = 切号（或有人绕过切换流程改了活动账号）
        deps.onScopeLost('account-switch')
        bound = null
        instance = null
      }
      open(scope)
      const opened = instance
      if (opened === null) {
        throw new Error(`context-compaction: ${who} 打开纪元库失败（scope=${scope}）`)
      }
      return opened
    },
  }
}

/**
 * 装配产物里**装不进 `FeaturePorts`** 的那几件压缩能力（M6 接线点 6 的交付形态）。
 *
 * 为什么不塞进 `features`：`FeaturePorts` 的成员清单在 `featurePorts.ts`（别的切片在改），
 * 加一项要同时改端口断言；而这几件东西的消费者是**呈现层**（折叠条 / 纠偏入口 / 摘要视图），
 * 不是 F01–F15 的用例。所以随 `assembleFullFeaturePorts` 的返回值一起交出去，
 * 并由 {@link readCompactionAssembly} 给只拿得到 `RootEnvironment` 的调用方留一个读取口。
 */
export type MobileCompactionAssembly = {
  /** M5：用户纠偏 → A 类显式记忆的写口 + Pin 反查口（M7 的折叠条 / 纠偏入口消费） */
  readonly memory: CompactionMemoryBridge
  /**
   * 派生句柄的切号事务：取消在途 → 关旧句柄 → 开新句柄（新 scope 的纪元库）→ 清内存表。
   * 顺序纪律在 `accountScopeGuard.swapDerivedScope`；失败抛错，调用方必须 fail-closed。
   */
  readonly syncScope: (reason: string) => void
  /** 删会话时清该会话的 B 类派生（返回实际删除条数，进诊断）；IDB 侧没有外键级联，靠它兜 */
  readonly dropSessionDerived: (sessionId: string) => Promise<number>
  /** BYOK 压缩开关的同步镜像（设置页改完调它；缺省关闭） */
  readonly setCustomModelEnabled: (enabled: boolean) => void
  /**
   * 当前活动 scope（**现取**，与聊天装配用的是同一个函数）。
   * 呈现层按会话读写任何作用域数据时必须用它取 scope ——
   * 自己从账号快照推一个 scope 会在游客 / 切号边界上与装配层不一致，被 `cross-scope` 拒掉。
   */
  readonly readScopeId: () => string
  /**
   * V1 热态增量同步的句柄表（装配层创建，切号 `clearAll`、删会话 `invalidate`）。
   * 只交给呈现层 / 诊断**读**；写口（prepare / commit / invalidate / resync / clear*）只有装配层与 chatDeps 持有，
   * 所以这里的类型只 `Pick` 出 `inspect` —— UI 拿到引用也调不了写口。
   */
  readonly contextSyncTracker: ContextSyncTrackerReadView
  /** 双轨调度器（注入了端点配置才有；没有就是本平台没开压缩能力） */
  readonly deps?: MobileCompactionDeps
  /** 聊天链路用的接线（与 `deps` 同生同灭） */
  readonly wiring?: MobileChatCompactionWiring
}

/** `ContextSyncTracker` 的只读视图：只留诊断快照 `inspect`（不含对话正文），其余写口一律不交出去 */
export type ContextSyncTrackerReadView = Pick<ContextSyncTracker, 'inspect'>

let compactionAssemblyRef: MobileCompactionAssembly | null = null

/**
 * 读压缩装配产物。给「只拿得到 `RootEnvironment`」的调用方用（`RootEnvironment` / `FeaturePorts`
 * 的形状不在本切片写域里，扩不了字段）；`assembleFullMobileEnvironment` 装配完会填进来。
 * 返回 `null` = 还没装配完（调用方必须据此不消费，不许造一个空壳顶上）。
 */
export const readCompactionAssembly = (): MobileCompactionAssembly | null => compactionAssemblyRef

const MIGRATION_TEXT_KEY_PREFIX = 'jingluo.migration.text:'
const MIGRATION_WITNESS_KEY = 'jingluo.migration.witness.v1'

/** 基于 `settings` 表的键值 `TextStore`（用于迁移 journal 与状态文件）。 */
export const createSqlTextStore = (
  driver: SqliteDriverPort,
  namespace: string,
  now: () => number = Date.now,
): TextStore => {
  const settingsStore = createSqlSettingsStore(driver, now)
  const keyOf = (key: string): string => `${MIGRATION_TEXT_KEY_PREFIX}${namespace}:${key}`
  return {
    read: async (key: string): Promise<string | undefined> => {
      const value = await settingsStore.read(keyOf(key))
      return value === null ? undefined : value
    },
    write: async (key: string, text: string): Promise<void> => {
      await settingsStore.write(keyOf(key), text)
    },
  }
}

/** 基于 ` driver` 与 `settings` 表的默认 `SqliteSlotPorts`（含 staging 存储与第二见证人）。 */
export const createDefaultSqliteSlotPorts = (
  driver: SqliteDriverPort,
  now: () => number = Date.now,
): SqliteSlotPorts => {
  const settingsStore = createSqlSettingsStore(driver, now)
  const stagedBuckets = new Map<string, Map<string, Record<string, unknown>>>()

  const readWitness = async (): Promise<StorageWitness> => {
    const raw = await settingsStore.read(MIGRATION_WITNESS_KEY)
    if (raw === null || raw.trim() === '') {
      try {
        const tbl = await driver.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'legacy_backup_recovery_v1'",
        )
        if ((await tbl.get([])) !== undefined) {
          const recStmt = await driver.prepare(
            'SELECT captured_at FROM legacy_backup_recovery_v1 WHERE singleton = 1',
          )
          const rec = await recStmt.get([])
          const capturedAt = Number(rec?.captured_at ?? 0)
          if (Number.isSafeInteger(capturedAt) && capturedAt > 0) {
            return { committedAt: String(capturedAt), migratedFrom: '12', hasData: true }
          }
        }
      } catch {
        // Ignore absence or transient probe errors on non-backup DBs.
      }
      return { committedAt: '', hasData: false }
    }
    try {
      const parsed = JSON.parse(raw) as StorageWitness
      return {
        committedAt: typeof parsed.committedAt === 'string' ? parsed.committedAt : '',
        hasData: parsed.hasData === true,
        ...(typeof parsed.migratedFrom === 'string' ? { migratedFrom: parsed.migratedFrom } : {}),
      }
    } catch {
      return { committedAt: '', hasData: false }
    }
  }

  const target: TargetPort = {
    ensureStore: async (name) => {
      if (!stagedBuckets.has(name)) {
        stagedBuckets.set(name, new Map())
      }
    },
    writeAll: async (name, rows) => {
      const bucket = stagedBuckets.get(name) ?? new Map<string, Record<string, unknown>>()
      for (const row of rows) {
        const id = String(row.id ?? row.key ?? '')
        bucket.set(id, row)
      }
      stagedBuckets.set(name, bucket)
    },
    count: async (name) => stagedBuckets.get(name)?.size ?? 0,
    readIds: async (name) => [...(stagedBuckets.get(name)?.keys() ?? [])],
    witness: () => readWitness(),
    markCommitted: async (input) => {
      await settingsStore.write(
        MIGRATION_WITNESS_KEY,
        JSON.stringify({
          committedAt: String(input.at),
          migratedFrom: String(input.fromVersion),
          hasData: true,
        }),
      )
    },
    close: async () => {
      await driver.close()
    },
  }

  return {
    target,
    witness: readWitness,
    journalStore: createSqlTextStore(driver, 'journal', now),
    stateStore: createSqlTextStore(driver, 'state', now),
  }
}

/**
 * 旧库探测的三态（P0-06）：**只有 `absent` 允许走「建空库」这条路**。
 *
 * 旧实现在「没注入真实旧库端口」时返回 `{ available: true, version: 12, recordCount: 0 }`
 * —— 这是**编造的事实**：把「没人告诉我」说成了「确认没有旧数据」。而
 * `app/_layout.tsx` 当时确实没注入真实端口，于是老用户升到这一版会被判成 `fresh-install`，
 * F15 的初始化路径把空库建起来，旧 IDB 里的会话/消息就此被当成「本来就没有」。
 * 这不是「少迁一次」，是**静默覆盖用户历史**，而且事后无法从新库里看出少过什么。
 *
 * 三态必须区别对待，且**无法确认时失败关闭**：
 *   · `absent`  —— 探测成功且确实为空（有 `available: true` 的真快照）→ 允许初始化空库；
 *   · `present` —— 探测到旧库（任何版本、任何记录数）→ 必须迁移，不许建空库；
 *   · `unknown` —— **无法确认**（没人探测 / 探测抛错 / 宿主不支持）→ 禁止建空库，
 *                  进入安全模式，并把真实原因原样上报（`reason`，同时写进快照的
 *                  `unavailableReason`），不许压成一句「启动失败」。
 *
 * 失败关闭的落点不是「调用方记得别建库」：`SourceSnapshot.available = false` 会让
 * `classifyLaunch` 在**第 4 步**就 refuse（`legacy-store-unreadable`，
 * `mayInitializeEmptyDatabase = false`），boot 状态机因此根本没有「初始化空库」这条边。
 *
 * 口径：宁可让用户看到一句「需要重新验证历史数据」，也不能把老库当空库覆盖。
 */
export type LegacyProbeState =
  | { readonly kind: 'absent'; readonly version: number; readonly recordCount: number }
  | { readonly kind: 'present'; readonly version: number; readonly recordCount: number }
  | { readonly kind: 'unknown'; readonly reason: string }

/** 未知态的原因码：不是「这一次读失败」，而是「这台机器上没人去读过」。 */
export const LEGACY_PROBE_UNPROBED_REASON = 'legacy-store-unprobed'

/** 未验证的快照原因码（`available: true` 但没有探测结论时用）。 */
export const LEGACY_PROBE_UNKNOWN_REASON = 'legacy-store-probe-unknown'

/**
 * 未知态下去读旧库：**必须炸**，绝不返回「空库」的假事实。
 *
 * 为什么 throw 而不是 `return []`：`readAll() → []` 等于告诉迁移器「旧库是空的，迁完收工」，
 * 而 `count() → 0` 会把 `recordCount` 喂成 0 —— 那正是这次要修的那个 bug 的另一种写法。
 * 端口层面拒绝服务，比在调用方逐处记得「先判断未知态」可靠。
 */
export class LegacyProbeUnavailableError extends Error {
  readonly method: string

  constructor(method: string) {
    super(`旧库状态未知（未注入只读探测口）：禁止调用 source.${method}() —— 未探测 ≠ 旧库为空`)
    this.name = 'LegacyProbeUnavailableError'
    this.method = method
  }
}

/**
 * 带三态探测口的旧库端口：在 `LegacyIdbSlotPorts` 之上多加一个 `probe()`。
 *
 * 为什么另开一个字段而不是改 `LegacyIdbSlotPorts` 的形状：那份端口合同在
 * `featureWiring.ts`（别的切片在改）。这里是**结构性扩展**，装配层仍然把它当
 * `LegacyIdbSlotPorts` 用；没实现 `probe()` 的旧端口由 `probeLegacySlot()` 用
 * `sourceSnapshot()` 翻成三态，读不了就是 `unknown`，绝不默认成 `absent`。
 */
export type LegacyIdbSlotPortsWithProbe = LegacyIdbSlotPorts & {
  readonly probe: () => Promise<LegacyProbeState>
}

const unknownLegacySource = (): SourcePort => {
  const refuse = (method: string) => async (): Promise<never> => {
    throw new LegacyProbeUnavailableError(method)
  }
  return {
    version: refuse('version'),
    storeNames: refuse('storeNames'),
    count: refuse('count'),
    readAll: refuse('readAll'),
    // close 不读任何事实，未知态下也允许（装配/释放路径不该因为「没探测」而漏关句柄）。
    close: async () => {},
  }
}

/**
 * 未注入真实旧库端口时的**未知态**占位（P0-06）。
 *
 * 三件事一件都不做：不谎报 `available`、不谎报 `version: 12`、不谎报「0 条记录」。
 * `sourceSnapshot()` 如实回 `available: false` + `legacy-store-unprobed`，于是
 * F15 判定 refuse + 安全模式，用户看到的是「历史数据需要重新验证」，而不是一个
 * 被当成新装的空库。
 *
 * `recordCount` 在 `SourceSnapshot` 合同里是必填 number，这里给 0 只是**形状占位**：
 * `classifyLaunch` 在 `available === false` 的第 4 步就 return，永远读不到它
 * （见 `packages/infrastructure/src/migration/boot/launch.ts`）。别把这里的 0 当成事实。
 */
export const createEmptyLegacyIdbSlotPorts = (): LegacyIdbSlotPortsWithProbe => {
  const source = unknownLegacySource()
  const probe = async (): Promise<LegacyProbeState> => ({
    kind: 'unknown',
    reason: LEGACY_PROBE_UNPROBED_REASON,
  })
  const sourceSnapshot = async (): Promise<migrationBoot.SourceSnapshot> => ({
    available: false,
    recordCount: 0,
    unavailableReason: LEGACY_PROBE_UNPROBED_REASON,
    // 探测结论与 fix-D 的六态词汇（`LEGACY_PROBE_STATUSES`）同一套：`not-probed` 是「说不清」，
    // 只能流向 `unknown` 拒启动；能支撑 `confirmed-fresh` 的只有 `not-found`。两处都写明，
    // 是因为 `available` 与 `probe` 各自都能独立拦住「建空库」（launch.ts 的第 4、5 条）。
    probe: 'not-probed',
  })
  return { source, sourceSnapshot, probe }
}

/**
 * 只有**确认本机没有旧库**时才用这个（例如 Web 端全新安装、或探测口明确回了空库）。
 *
 * 它与 {@link createEmptyLegacyIdbSlotPorts} 的区别就是整个 P0-06：那个是「不知道」，
 * 这个是「知道，而且确实是空的」。调用方必须自己拿到证据才配用这一个 —— 名字里写
 * `Absent` 就是为了让「随手用它让启动跑起来」在 code review 里一眼看见。
 */
export const createAbsentLegacyIdbSlotPorts = (
  version: number,
  storeNames: readonly string[] = ['sessions'],
): LegacyIdbSlotPortsWithProbe => {
  const source: SourcePort = {
    version: async () => version,
    storeNames: async () => storeNames,
    count: async () => 0,
    readAll: async () => [],
    close: async () => {},
  }
  const probe = async (): Promise<LegacyProbeState> => ({ kind: 'absent', version, recordCount: 0 })
  const sourceSnapshot = async (): Promise<migrationBoot.SourceSnapshot> => ({
    available: true,
    version,
    recordCount: 0,
    // `not-found` 是**正面结论**（探测真的跑完、清单里确实没有这个库），也是唯一能支撑
    // `confirmed-fresh` 的取值。这里敢写它，前提是调用方自己拿到了证据。
    probe: 'not-found',
  })
  return { source, sourceSnapshot, probe }
}

/**
 * 把真实探测口包成旧库端口（P0-06）：**探测结论是唯一事实来源**。
 *
 * `sourceSnapshot()` 走 `legacySnapshotFromProbe()`（`composeRoot` 的唯一翻译点），
 * 于是判定看到的是 `probe: 'ok' / 'not-found' / 'capability-blocked' …`，而不是一句「有/没有」：
 *   · `ok`（哪怕 0 条）→ `available: true` + `probe: 'ok'` ⇒ `legacy-readable`，**必须迁移**；
 *   · `not-found` → `available: true` + `probe: 'not-found'` ⇒ 唯一能支撑 `confirmed-fresh` 的取值；
 *   · 其余（探测失败 / 没通道 / 读不懂）→ `available: false` + 真实原因 ⇒ 拒绝建空库。
 *
 * `source` 仍然是「未知态拒绝读取」：探测口不读行，真正的只读源必须由 `legacySource` 给。
 */
const legacySlotFromProbe = (probe: LegacyIdbProbePort): LegacyIdbSlotPortsWithProbe => {
  const probeState = async (): Promise<LegacyProbeState> => {
    const result = await probe.probe()
    const snapshot = legacySnapshotFromProbe(result)
    if (snapshot.available === true) {
      // 探到了（含空旧库）：只有 `not-found` 算「确认没有」，其余一律「有，必须迁」。
      const version = snapshot.version ?? 0
      return snapshot.probe === 'not-found'
        ? { kind: 'absent', version, recordCount: 0 }
        : { kind: 'present', version, recordCount: snapshot.recordCount }
    }
    return { kind: 'unknown', reason: snapshot.unavailableReason ?? result.status }
  }
  return {
    source: unknownLegacySource(),
    sourceSnapshot: async () => legacySnapshotFromProbe(await probe.probe()),
    probe: probeState,
  }
}

const reasonOf = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error)

/**
 * 把任意旧库端口翻成三态（P0-06 的唯一入口）。
 *
 * 顺序即优先级，任何一步拿不到事实都算 `unknown`，**绝不默认成 `absent`**：
 *   1. 端口自己有 `probe()` → 直接用它的结论（真实现应当给这个，别让装配层猜）；
 *   2. 否则读 `sourceSnapshot()`：`available: false` / 抛错 → `unknown`（附真实原因）；
 *      `available: true` 且 `recordCount > 0` → `present`；`available: true` 且 0 条 → `absent`。
 */
export const probeLegacySlot = async (slot: LegacyIdbSlotPorts): Promise<LegacyProbeState> => {
  const withProbe = slot as Partial<LegacyIdbSlotPortsWithProbe>
  if (typeof withProbe.probe === 'function') {
    try {
      return await withProbe.probe()
    } catch (error) {
      return { kind: 'unknown', reason: reasonOf(error) }
    }
  }
  let snapshot: migrationBoot.SourceSnapshot
  try {
    snapshot = await slot.sourceSnapshot()
  } catch (error) {
    return { kind: 'unknown', reason: reasonOf(error) }
  }
  if (snapshot.available !== true) {
    return { kind: 'unknown', reason: snapshot.unavailableReason ?? LEGACY_PROBE_UNKNOWN_REASON }
  }
  const version = snapshot.version ?? 0
  return snapshot.recordCount > 0
    ? { kind: 'present', version, recordCount: snapshot.recordCount }
    : { kind: 'absent', version, recordCount: 0 }
}

/** 三态 → 装配动作。`allow-initialize` 只属于 `absent`，这是 P0-06 的全部要点。 */
export type LegacyProbeAction = 'allow-initialize' | 'require-migration' | 'enter-safe-mode'

export const legacyProbeAction = (state: LegacyProbeState): LegacyProbeAction => {
  if (state.kind === 'absent') {
    return 'allow-initialize'
  }
  return state.kind === 'present' ? 'require-migration' : 'enter-safe-mode'
}

/** 上报用的原因：只有未知态有（`absent` / `present` 都是确认过的事实，没有「读不了」可言）。 */
export const legacyProbeReason = (state: LegacyProbeState): string | null =>
  state.kind === 'unknown' ? state.reason : null

/**
 * 二进制摘要：**标准 SHA-256**（FIPS 180-4）。
 *
 * 为什么不能「长度够就算」：这个摘要被当成用户数据的身份用 —— 迁移对账拿它逐条判断
 * 「源库这条到底迁过去了没有」，备份完整性拿它判断「这个包能不能恢复」，附件去重拿它当
 * 内容寻址主键（`file_objects.sha256`）。算法不等价的后果不是「精度差一点」，而是
 * 对账把没迁的判成迁了、坏包判成好包、两份不同文件被当成同一份（碰撞即数据错乱），
 * 而且全都在用户看不见的地方发生。所以这里只允许两种实现：平台 WebCrypto 的 SHA-256，
 * 或者 `@jingluo/infrastructure/crypto/sha256` 的同一算法纯 TS 实现。**没有任何
 * 「哈希风格」的降级分支** —— 之前那个八路 FNV-1a 分支已经整段删除，别再请回来。
 *
 * 签名保持异步（现有调用方 `HashFn` / `Checksum` / `chatAttachmentParser` 都按 Promise 用），
 * 纯 TS 分支是同步算完直接返回。
 */
const FALLBACK_HEX_TABLE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))

export const fallbackSha256Hex = async (bytes: Uint8Array): Promise<string> => {
  const subtle = globalThis.crypto?.subtle
  if (subtle !== undefined) {
    // 普通 ArrayBuffer 视图直接零拷贝送入 WebCrypto C++ 层，省去最高 20MB 的额外缓冲区复制
    const view =
      bytes.buffer instanceof ArrayBuffer
        ? (bytes as Uint8Array<ArrayBuffer>)
        : (() => {
            const own = new Uint8Array(bytes.byteLength)
            own.set(bytes)
            return own
          })()
    try {
      const digest = new Uint8Array(await subtle.digest('SHA-256', view))
      let hex = ''
      for (let i = 0; i < digest.byteLength; i += 1) {
        hex += FALLBACK_HEX_TABLE[digest[i]!]
      }
      return hex
    } catch {
      // 回落同步 sha256Hex（若已注册原生 quick-crypto 则走原生 JSI，否则走纯 TS）
    }
  }
  return sha256Hex(bytes)
}

const utf8ToBytes = (text: string): Uint8Array => new TextEncoder().encode(text)

/**
 * 宿主的 Web Storage（`localStorage`）。只在 `platform === 'web'` 分支被读一次；
 * 原生上它不存在 → `null`（于是公告两本账继续走 `settings` 表）。
 *
 * 为什么这里允许取全局：`apps/mobile` 是壳，取宿主全局的既有先例就在本文件（`globalThis.crypto`，
 * `src/shell/adapters/accounts.ts` 也由壳注入明文 localStorage）。适配器本身仍只认注入对象。
 */
const webStorageArea = (): HostStorageArea | null =>
  (globalThis as unknown as { localStorage?: HostStorageArea }).localStorage ?? null

/**
 * 内容寻址原件仓的绑定（P0-02）。**会话仓储与附件仓储共用这一份** `{ store, scopeId }`。
 *
 * 为什么必须是同一个对象：`file_objects` 行里记的是「仓内路径 + 作用域摘要」。两个入口各自绑一次，
 * 同一个附件就会被写进两个作用域，读回时找不到（修复前那个 `NO-FALLBACK` 报错就是这条）。
 *
 * 为什么 `scopeId` 是**取值器**而不是字符串（P0-06 串味）：装配发生在 boot，那时活动 scope 必然
 * 还是游客；把 `accounts.readAccountId()` 在装配时求值成字符串，等于把「游客作用域」**冻结**进
 * 两个仓储 —— 用户登录 / 切号之后，内容寻址仓仍按旧的 `scopeHash` 分树，于是同一个附件在不同
 * 账号下会命中同一份对象（跨账号去重命中）。所以这里存的是读取函数，`scopeId` 用 getter
 * **每次取用时现读**：仓的 `putObject` / `getObjectBytes` / `verifyObject` 都是在调用时读
 * `binding.scopeId`，因此两侧拿到的永远是「这一刻的活动 scope」，且是同一个来源
 * （同一个 `accounts.readAccountId()`），不会再出现一侧新建仓、一侧旧 scope 的半迁移。
 *
 * 为什么可能返回 `undefined`：仓的 `putObject` 要求 `DurableFilePort`（`writeAtomic` / `stat`），
 * 而装配入参只有 `FilePort`。拿非原子端口硬凑一个仓，等于「假装落盘」—— 所以没注入
 * `durableFiles` 时**两个仓储一起走兼容窗口内的老路径**（原件仍进 `file_objects.bytes`），
 * 宁可两边都不绑，也不做「一边仓、一边列」的半迁移。
 */
type MobileObjectBinding = NonNullable<NonNullable<MobileAttachmentDepsInput['options']>['objects']>

export const createMobileObjectBinding = (
  input: Pick<FullMobileHostInput, 'durableFiles'>,
  deps: { readonly hash: HashFn; readonly now: () => number; readonly readScopeId: () => string },
): MobileObjectBinding | undefined => {
  const files = input.durableFiles
  if (files === undefined) {
    return undefined
  }
  return {
    store: createContentAddressedStore({ files, now: deps.now, hash: deps.hash }),
    // 刻意用 getter：值在**每次取用**时求值（不是装配时求值），见上面的注释。
    get scopeId(): string {
      return deps.readScopeId()
    },
  }
}

/** 墓碑的一条记录（只取本层要用的两列；形状与 `deletionContract.DeletionTombstone` 对齐）。 */
export type TombstoneRecord = {
  readonly kind: string
  readonly objectId: string | null
}

/**
 * 旧墓碑后端（Web IDB `chat-demo-deletion@v1`）在迁移登记里的稳定标识：
 * 同一个后端必须给同一个 id，否则每次启动都会被当成「没迁过的源」重跑一遍。
 */
export const LEGACY_TOMBSTONE_SOURCE_ID = 'idb:chat-demo-deletion@v1'

/**
 * 备份加密密钥引用在 SecureStore 里的**上一代**键名（只存「口令 + 盐 + 版本号」，不存派生后的 KEK）。
 *
 * S02-3 起**当前代**是 `@jingluo/infrastructure/crypto/native` 的 {@link BACKUP_KEY_STORE_KEY}（v2）。
 * v1 这个名字保留下来有两个用处，都不是「还能写」：
 *   · 装配层做 v1 → v2 迁移时要指名源键；
 *   · 既有用例按 v1 键观测「旧记录**没有被改坏、也没有被删**」。
 * 直接换键不迁移 = 老用户的密钥读不到 = 旧备份永久打不开，所以迁移（复制 + 回读校验 + v1 保留）
 * 是必须的，见 `createMigratingSecureStoreKeyPorts`。
 */
export const BACKUP_KEY_REF_STORE_KEY = BACKUP_KEY_STORE_KEY_V1
/** 首次生成时写入的密钥版本号（轮换 = 换版本号；旧备份按头里记的版本仍可解）。 */
export const BACKUP_KEY_REF_VERSION = 1
const BACKUP_KEY_PASSPHRASE_BYTES = 32
const BACKUP_KEY_SALT_BYTES = 16

const toHex = (bytes: Uint8Array): string => {
  let out = ''
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, '0')
  }
  return out
}

const HEX_PAIR = /^[0-9a-f]{2}$/

/** 十六进制 → 字节；长度为奇数或含非十六进制字符时返回 `null`（不猜、不截断）。 */
const fromHex = (hex: string): Uint8Array | null => {
  if (hex.length === 0 || hex.length % 2 !== 0) {
    return null
  }
  const out = new Uint8Array(hex.length / 2)
  for (let index = 0; index < out.length; index += 1) {
    const pair = hex.slice(index * 2, index * 2 + 2)
    if (!HEX_PAIR.test(pair)) {
      return null
    }
    out[index] = Number.parseInt(pair, 16)
  }
  return out
}

/** 宿主 `crypto.getRandomValues`（缺省随机源；WebCrypto / Web 宿主就是它）。 */
const hostRandomBytes = (byteLength: number): Uint8Array => {
  const host = (globalThis as { crypto?: { getRandomValues?: (target: Uint8Array) => Uint8Array } }).crypto
  if (host === undefined || typeof host.getRandomValues !== 'function') {
    throw new Error('宿主没有 crypto.getRandomValues')
  }
  const bytes = new Uint8Array(byteLength)
  host.getRandomValues(bytes)
  return bytes
}

/**
 * CSPRNG 随机字节（十六进制）。拿不到随机源就**抛**：不许用固定值/时间戳凑一把钥匙（P0-04）。
 *
 * 随机源**由调用方给**（`randomSource`），生产注入的是**本次选中的加密引擎**的 `randomBytes`
 * （原生 `react-native-quick-crypto` / 已自检过的 WebCrypto）。为什么不能只认宿主
 * `globalThis.crypto`：Hermes 上没有这个全局对象，于是「引擎自检通过、密钥却造不出来」——
 * 真机现场（2026-11-30，emulator-5570 / API 30，release 包）表现为
 * `备份加密密钥生成失败（口令）：宿主没有 crypto.getRandomValues` ⇒ 装配失败关闭 ⇒
 * 首启选择之后仍停在救生页。引擎的 CSPRNG 已经在能力自检里验过（两次取样必须不同），
 * 用它生成口令/盐与用它生成 nonce 是同一份可信随机源。
 */
const randomHex = (
  byteLength: number,
  purpose: string,
  randomSource: (length: number) => Uint8Array = hostRandomBytes,
): string => {
  let bytes: Uint8Array
  try {
    bytes = randomSource(byteLength)
  } catch (error) {
    throw new Error(
      `备份加密密钥生成失败（${purpose}）：拿不到 CSPRNG 随机源（${reasonOf(error)}），` +
        '拒绝用非随机值凑密钥，也拒绝降级为明文备份（P0-04）',
    )
  }
  if (bytes.length !== byteLength) {
    throw new Error(
      `备份加密密钥生成失败（${purpose}）：随机源返回 ${bytes.length} 字节（期望 ${byteLength}），` +
        '拒绝截断或补齐（P0-04）',
    )
  }
  return toHex(bytes)
}

/**
 * 备份加密的**密钥来源 + 启动自检**（P0-04）。
 *
 * 三条口径：
 *   · **只存引用**：口令与盐以引用形式落 SecureStore（`jingluo.backup.keyRef.v1`），派生出来的
 *     KEK 不落盘、不进日志；
 *   · **密钥经 `createBackupKeyStore` 读**（`packages/infrastructure/src/backup/key-store.ts`）：
 *     记录带三个版本轴（记录格式 / 密钥轮换 / KDF 参数）。读坏、版本不认识、读不出来 —— 一律
 *     **失败关闭并给真实原因**，绝不「读不到就重建一把」（重建会让已经写出去的备份永久打不开）；
 *   · **能力先自检**（{@link refreshBackupCryptoCapability}）：启动时重探一次宿主是否真能做
 *     PBKDF2 + AES-256-GCM（是跑一遍往返 + 篡改必须被拒，不是 typeof 检查）。不可用 ⇒
 *     装配失败关闭，**绝不降级为明文备份**。
 *
 * 兼容：旧版本写的是**无版本头**的 `{ keyVersion, passphrase, saltHex }`。那不是「损坏」，而是上一代
 * 格式 —— 它的口令与盐都还能用，所以按**同一份材料**补上版本字段后回写（KEK 不变，已经写出去的
 * 备份照样能打开）。只有「材料本身不合法 / 带 schema 却读不出 / JSON 都解不开」才失败关闭。
 *
 * 已知边界（写在代码里，不只写在报告里）：这把密钥是本机生成的；SecureStore 被清掉
 * （换机 / 重装 / 用户清数据）之后**旧备份无法在本机解开**，跨设备恢复需要用户口令（UI 尚未接入）。
 */
export type BackupKeyResolveDeps = {
  readonly secureStore: SecureStorePort
  /** 时钟（首次生成 / 迁移时写 `createdAt`）。缺省 `Date.now`。 */
  readonly now?: () => number
  /**
   * 已解析好的密钥引用（调用方注入）：**仍然要过能力闸门**，只是不读 SecureStore。
   * 给「特殊装机 / 用例显式给密钥」留口，避免出现「绕开闸门」的第二条装配路。
   */
  readonly injected?: BackupKeyRef
  /**
   * CSPRNG 随机源（首次生成口令 / 盐时用）。生产装配注入**本次选中的加密引擎**的`randomBytes`
   * （原生 quick-crypto / 已自检的 WebCrypto）：Hermes 没有 `globalThis.crypto`，
   * 只认宿主 `getRandomValues` 会让「引擎可用、密钥却造不出来」把启动卡在救生页。
   * 缺省 = 宿主 `crypto.getRandomValues`（与引入本字段之前逐字相同的 WebCrypto 行为）。
   */
  readonly randomBytes?: (length: number) => Uint8Array
}

/**
 * 密钥记录存储键的迁移版端口（S02-3）：**读 v2、缺失回退 v1、写 v2**，并额外提供幂等的 `migrate()`。
 *
 * 校验器复用**读侧同一套口径**（`createBackupKeyStore(...).load()`）：只有读得出来的记录才允许
 * 被复制到 v2。读不出来的记录复制过去，等于把「旧记录坏了」洗成「已经迁好了」——
 * 那会把一次可诊断的损坏变成一次静默的损失。
 */
const backupKeyPortsOf = (deps: BackupKeyResolveDeps, now: () => number) =>
  createMigratingSecureStoreKeyPorts({
    store: {
      getItemAsync: (name) => deps.secureStore.get(name),
      setItemAsync: (name, value) => deps.secureStore.set(name, value),
      deleteItemAsync: (name) => deps.secureStore.remove(name),
    },
    now,
    validate: async (record) => {
      const probe = createBackupKeyStore({
        read: async () => record,
        write: async () => {
          throw new Error('密钥记录校验只读：校验路径不许写任何键')
        },
        now,
      })
      const loaded = await probe.load()
      return loaded.ok
        ? { ok: true, detail: '' }
        : { ok: false, detail: `${loaded.issue.code}: ${loaded.issue.detail}` }
    },
  })

const readOrProvisionBackupKeyRef = async (deps: BackupKeyResolveDeps): Promise<BackupKeyRef> => {
  const now = deps.now ?? Date.now
  /**
   * ① 上一代（**无版本头**）记录：原地补头字段。它历史上就写在 v1 键上，所以这一步仍在 v1 上做
   * （换键是第 ② 步的事）—— 口令与盐一个字节都不动，派生出同一把 KEK，旧备份照旧打得开。
   * 记录缺失 / 已是带 schema 的新格式 / 材料不合法时，本函数不写任何东西（返回 `null`）。
   */
  const legacyUpgraded = await migrateLegacyBackupKeyRecord(deps)
  // ② v1 → v2：复制 + 回读校验 + v1 保留（幂等；失败不阻塞下面的读取，读口会回退 v1）。
  const keyPorts = backupKeyPortsOf(deps, now)
  const migration = await keyPorts.migrate()
  if (migration.status === 'source-invalid' || migration.status === 'failed') {
    console.warn(`[boot] 备份密钥键迁移未完成（${migration.status}）：${migration.detail}`)
  }
  // ③ 之后一律按 v2 读（v2 缺失时端口内部回退 v1：旧记录仍然可用）。
  const keyStore = createBackupKeyStore(keyPorts)
  const stored = await keyStore.load()
  if (stored.ok) {
    // 记录合法 ⇒ 按它自己的 `keyVersion` / `kdfVersion` 取引用（不按当前代码的默认值猜）。
    return keyRefOfRecord(stored.record)
  }
  if (stored.issue.code === 'missing') {
    // 只有「存储真的为空」才允许首次生成（`provisionFirstRun` 语义：这不是 ensure）。
    const randomSource = deps.randomBytes
    const passphrase = randomHex(BACKUP_KEY_PASSPHRASE_BYTES, '口令', randomSource ?? hostRandomBytes)
    const saltHex = randomHex(BACKUP_KEY_SALT_BYTES, '盐', randomSource ?? hostRandomBytes)
    const salt = fromHex(saltHex)
    if (salt === null) {
      throw new Error('备份密钥盐编码失败（内部错误）：拒绝带着坏盐继续装配')
    }
    const provisioned = await keyStore.provisionFirstRun({
      passphrase,
      salt,
      keyVersion: BACKUP_KEY_REF_VERSION,
      kdfVersion: DEFAULT_BACKUP_KDF_VERSION,
    })
    if (!provisioned.ok) {
      throw new Error(
        `备份密钥首次生成失败（${provisioned.issue.code}）：${provisioned.issue.detail} —— ${provisioned.issue.remedy}`,
      )
    }
    return keyRefOfRecord(provisioned.record)
  }
  if (legacyUpgraded !== null) {
    // 旧格式升级成功但随后按 v2 / v1 都读不出来（SecureStore 写入即可见性异常）：用刚升级出来的
    // 那份引用继续，别让一次升级把用户挡在启动门外（它本来就指向旧记录里的同一份材料）。
    return legacyUpgraded
  }
  throw new Error(
    `备份密钥不可用（${stored.issue.code}）：${stored.issue.detail} —— ${stored.issue.remedy}`,
  )
}

/**
 * 上一代（无版本头）密钥记录的迁移：**只补版本字段，不换口令、不换盐**。
 *
 * 所以它既不是重建也不是轮换 —— 同一份材料派生同一个 KEK，已经写出去的备份照样能打开。
 * 材料不合法就返回 `null`（交给调用方失败关闭），绝不「顺手生成一把新的」。
 * 写出去之前过一遍 `stringifyBackupKeyRecord`：读取侧与写入侧用同一套校验，坏记录不许落地。
 */
const migrateLegacyBackupKeyRecord = async (deps: BackupKeyResolveDeps): Promise<BackupKeyRef | null> => {
  const raw = await deps.secureStore.get(BACKUP_KEY_REF_STORE_KEY)
  if (typeof raw !== 'string' || raw.trim() === '') {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // JSON 都解不开 ≠ 旧格式：交给调用方失败关闭。
    return null
  }
  if (parsed === null || typeof parsed !== 'object') {
    return null
  }
  const legacy = parsed as { schema?: unknown; keyVersion?: unknown; passphrase?: unknown; saltHex?: unknown }
  if (legacy.schema !== undefined) {
    // 带 schema 说明是新格式（只是读不出来）：不是旧格式，不许迁。
    return null
  }
  const salt = typeof legacy.saltHex === 'string' ? fromHex(legacy.saltHex) : null
  if (
    typeof legacy.keyVersion !== 'number' ||
    !Number.isSafeInteger(legacy.keyVersion) ||
    legacy.keyVersion < 0 ||
    typeof legacy.passphrase !== 'string' ||
    legacy.passphrase === '' ||
    salt === null ||
    salt.length < 8
  ) {
    return null
  }
  /**
   * 写回的是**带版本头的 v1 记录**：这条无版本头记录本来就只描述一代密钥，本次迁移只补
   * `schema` / `version` / `kdfVersion` / `createdAt` 四个头字段，口令与盐一个字节都不动
   * （换口令或换盐 ⇒ 已经写出去的备份永久打不开）。
   *
   * 为什么**不**顺手升级成 v2（`keys[]` + `activeKeyVersion`）：v2 是「按代登记 + 轮换」的
   * 形状，写它要求 `keys` 齐全（缺了 `stringifyBackupKeyRecord` 直接拒写）。把一条刚学会读的
   * 旧记录悄悄改形，既没有新代可登记，也让「迁移 = 只补头字段」这条承诺失真 —— 那一刀属于
   * 密钥轮换切片，不属于这里。v1 仍是登记在册的可读版本（`BACKUP_KEY_RECORD_VERSIONS`）。
   */
  // 仍写回 v1 键：本函数只负责「补头字段」，键名升级由紧随其后的 v1 → v2 迁移统一处理
  // （两步分开做，就不会出现「改形 + 换键」同时发生、失败时说不清哪一步坏了的局面）。
  const record = {
    schema: BACKUP_KEY_RECORD_SCHEMA,
    version: 1,
    keyVersion: legacy.keyVersion,
    kdfVersion: DEFAULT_BACKUP_KDF_VERSION,
    passphrase: legacy.passphrase,
    saltHex: toHex(salt),
    createdAt: (deps.now ?? Date.now)(),
  }
  const serialized = stringifyBackupKeyRecord(record)
  await deps.secureStore.set(BACKUP_KEY_REF_STORE_KEY, serialized)
  return keyRefOfRecord(record)
}

/**
 * 启动闸门：**先重探加密能力，再读密钥**。任一不成立就抛 —— 装配失败关闭并带真实原因
 * （调用方因此拒绝进入正常模式，而不是带着「看起来能备份」的假象跑起来）。
 *
 * `probe` 只为用例留出口（真机 / 生产一律缺省 = 真实自检）。
 */
export const resolveBackupKeyRefAtBoot = async (
  deps: BackupKeyResolveDeps & { readonly probe?: () => Promise<BackupCryptoCapability> },
): Promise<BackupKeyRef> => {
  const capability = await runBootStage(
    'backup-crypto-probe-failed',
    'backup-crypto-probe',
    () => (deps.probe ?? (() => refreshBackupCryptoCapability()))(),
  )
  if (!capability.available) {
    throw tagBootStageError(
      new Error(
        `备份加密能力自检未通过（${capability.reason ?? 'unknown'}）：${capability.detail ?? '宿主没有给出原因'}。` +
          '装配失败关闭 —— 这台机器上「加密」这件事本身不可信，拒绝装配（绝不写明文备份，P0-04）',
      ),
      'backup-crypto-probe-failed',
      'backup-crypto-probe',
    )
  }
  if (deps.injected !== undefined) {
    return deps.injected
  }
  return runBootStage('backup-key-store-failed', 'backup-key-store', () => readOrProvisionBackupKeyRef(deps))
}

/**
 * @deprecated 旧入口：只读/建密钥、**不做能力探测**。生产装配统一走
 * {@link resolveBackupKeyRefAtBoot}，否则会留下「能力不可用但装配照过」的洞。
 */
export const loadOrCreateBackupKeyRef = (secureStore: SecureStorePort): Promise<BackupKeyRef> =>
  readOrProvisionBackupKeyRef({ secureStore })

/**
 * 备份目录的 **scope 分区**（P0-06 串味 / P0-04 备份归属）。
 *
 * 修的是什么：备份根目录原来是**一份平铺目录**，`catalog.list()` 把目录里所有清单都列出来 ——
 * A 账号的恢复点 id 会出现在 B 账号的列表里，`<dir>` 下的文件也没有任何归属信息。
 *
 * 现在的规矩（两条都要，缺一不可）：
 *   · **新写入一律落 `<dir>/<scopeKey>/`**：写路径永远按「这一刻的活动 scope」分区，
 *     切号之后新备份立刻落到新分区（`scopeKey` 由 `scopeKeyOf` 净化 + 短哈希，不会撞目录）；
 *   · **读取先查新路径，找不到再回落旧的平铺路径**：升级前写下的备份必须继续可读 ——
 *     「找不到就报错」等于让既有用户的恢复点凭空消失，比不分区的老毛病更严重。
 *     回落是否发生，由 {@link createScopedRecoveryCatalog} 在目录结果上标 `legacy: true`。
 *
 * 为什么包一层 `FilePort` 而不是改适配器：适配器的 `dir` 是构造时定的字符串，而 scope 是
 * **调用时**才确定的；包一层「按当前 scope 映射路径」的视图，既不用改 `packages/**`，
 * 也不会出现「装配时把游客 scope 冻结进目录名」这种和内容寻址仓同源的缺陷。
 */
export type ScopedBackupFiles = {
  /** 交给备份适配器的文件视图：读/写/存在/删除/列举/流式读写都按当前 scope 分区。 */
  readonly files: FilePort
  /** 若底层端口支持原生原子改名（`renameAtomic`），提供按 scope 映射的零拷贝原子改名端口。 */
  readonly rename?: AtomicRenamePort
  /** 若宿主注入了原生流式备份引擎，提供按当前 scope 映射逻辑路径的原生归档视图。 */
  readonly nativeArchive?: NativeBackupArchivePort
  /** 旧的平铺备份根（= 适配器的 `dir`）。 */
  readonly legacyDir: string
  /** 某个 scope 的分区目录（`<dir>/<scopeKey>`）。 */
  readonly scopedDirOf: (scopeId: string) => string
  /** 当前活动 scope 的分区目录。 */
  readonly currentScopedDir: () => string
}

export const createScopedBackupFiles = (deps: {
  readonly files: FilePort
  /** 备份根目录，缺省 {@link DEFAULT_BACKUP_DIR}（与适配器缺省一致）。 */
  readonly dir?: string
  readonly readScopeId: () => string
  readonly nativeArchive?: NativeBackupArchivePort
}): ScopedBackupFiles => {
  const legacyDir = deps.dir ?? DEFAULT_BACKUP_DIR
  const prefix = `${legacyDir}/`
  const scopedDirOf = (scopeId: string): string => `${legacyDir}/${scopeKeyOf(scopeId)}`
  const currentScopedDir = (): string => scopedDirOf(deps.readScopeId())
  /** 备份根下面的相对部分；不在备份根下面（暂存区 / journal / 原件仓）一律返回 `null` 原样透传。 */
  const insideBackupDir = (path: string): string | null =>
    path.startsWith(prefix) ? path.slice(prefix.length) : null
  const scopedPathOf = (rest: string): string => `${currentScopedDir()}/${rest}`
  const resolveReadPath = async (path: string): Promise<string> => {
    const rest = insideBackupDir(path)
    if (rest === null) return path
    const scoped = scopedPathOf(rest)
    if (await deps.files.exists(scoped)) return scoped
    return path
  }
  const resolveWritePath = (path: string): string => {
    const rest = insideBackupDir(path)
    return rest === null ? path : scopedPathOf(rest)
  }

  const underlyingOpenNewWriter = deps.files.openNewWriter
  const underlyingOpenReader = deps.files.openReader
  const underlyingHashFile = deps.files.hashFile
  const maybeDurable = deps.files as Partial<DurableFilePort>
  const underlyingRenameAtomic = typeof maybeDurable.renameAtomic === 'function' ? maybeDurable.renameAtomic.bind(deps.files) : undefined

  const files: FilePort = {
    async readBytes(path) {
      return deps.files.readBytes(await resolveReadPath(path))
    },
    ...(typeof underlyingOpenReader === 'function'
      ? {
          openReader: async (path: string) => underlyingOpenReader.call(deps.files, await resolveReadPath(path)),
        }
      : {}),
    ...(typeof underlyingHashFile === 'function'
      ? {
          hashFile: async (path: string) => underlyingHashFile.call(deps.files, await resolveReadPath(path)),
        }
      : {}),
    async writeBytes(path, bytes) {
      // 写路径**只**写新分区：回头再写旧平铺目录就等于这份隔离没做。
      await deps.files.writeBytes(resolveWritePath(path), bytes)
    },
    ...(typeof underlyingOpenNewWriter === 'function'
      ? {
          openNewWriter: (path: string) => underlyingOpenNewWriter.call(deps.files, resolveWritePath(path)),
        }
      : {}),
    async exists(path) {
      const rest = insideBackupDir(path)
      if (rest === null) {
        return deps.files.exists(path)
      }
      return (await deps.files.exists(scopedPathOf(rest))) || deps.files.exists(path)
    },
    async remove(path) {
      const rest = insideBackupDir(path)
      if (rest === null) {
        await deps.files.remove(path)
        return
      }
      await deps.files.remove(scopedPathOf(rest))
      // 旧平铺的那份也删：调用方说的是「删这份备份」，与它当年写在哪无关。
      if (await deps.files.exists(path)) {
        await deps.files.remove(path)
      }
    },
    async list(pathPrefix = '') {
      const listed = await deps.files.list(pathPrefix)
      const currentKey = scopeKeyOf(deps.readScopeId())
      const out = new Set<string>()
      for (const path of listed) {
        const rest = insideBackupDir(path)
        if (rest === null) {
          out.add(path)
          continue
        }
        const slash = rest.indexOf('/')
        if (slash === -1) {
          // 备份根下面的平铺文件 = 旧布局写下的那一代：照样列出来（兼容），由目录层标 legacy。
          out.add(path)
          continue
        }
        const head = rest.slice(0, slash)
        if (head !== currentKey) {
          // 别的 scope 的分区：**绝不**列给当前账号（这一条就是「A 的恢复点 id 列给 B」的修复）。
          continue
        }
        // 映射回逻辑扁平路径：适配器只认 `<root>/<name>`，不认多出来的一层 scope 目录。
        out.add(`${legacyDir}/${rest.slice(slash + 1)}`)
      }
      return [...out].sort()
    },
  }
  const rename: AtomicRenamePort | undefined =
    underlyingRenameAtomic === undefined
      ? undefined
      : {
          rename: async (from: string, to: string) => {
            await underlyingRenameAtomic(resolveWritePath(from), resolveWritePath(to))
          },
        }
  const baseNativeArchive = deps.nativeArchive
  const nativeArchive: NativeBackupArchivePort | undefined =
    baseNativeArchive === undefined
      ? undefined
      : {
          openWriter: (logicalPath, keySpec) =>
            baseNativeArchive.openWriter(resolveWritePath(logicalPath), keySpec),
          addTextEntry: (handle, entryName, text, storeOnly) =>
            baseNativeArchive.addTextEntry(handle, entryName, text, storeOnly),
          addBinaryEntry: (handle, entryName, bytes, storeOnly) =>
            baseNativeArchive.addBinaryEntry(handle, entryName, bytes, storeOnly),
          finalizeWriter: (handle) => baseNativeArchive.finalizeWriter(handle),
          discardWriter: (handle) => baseNativeArchive.discardWriter(handle),
          verifyArchive: async (input) =>
            baseNativeArchive.verifyArchive({
              ...input,
              logicalPath: await resolveReadPath(input.logicalPath),
            }),
          ...(typeof baseNativeArchive.hashFile === 'function'
            ? {
                hashFile: async (logicalPath: string) =>
                  baseNativeArchive.hashFile!(await resolveReadPath(logicalPath)),
              }
            : {}),
        }
  return {
    files,
    ...(rename === undefined ? {} : { rename }),
    ...(nativeArchive === undefined ? {} : { nativeArchive }),
    legacyDir,
    scopedDirOf,
    currentScopedDir,
  }
}

/** 恢复点目录端口（`FeaturePorts['dataProtection']['catalog']`）。 */
type RecoveryCatalog = FeaturePorts['dataProtection']['catalog']
type RecoveryCatalogRow = Awaited<ReturnType<RecoveryCatalog['list']>>[number]

/**
 * 恢复点目录的 scope 视图：**当前 scope 分区里没有、但旧平铺路径里有**的那一代标 `legacy: true`。
 *
 * 为什么要在目录这一层标：`legacy` 是给人和诊断看的（「这一代写在新布局之前」），
 * 但**不影响有效性** —— 它照样可列、可预览、可恢复（恢复入口自己还会按清单里的 `scopeId`
 * 再比对一次归属，跨账号一律拒绝）。
 */
export const createScopedRecoveryCatalog = (deps: {
  readonly catalog: RecoveryCatalog
  readonly files: FilePort
  readonly dir?: string
  readonly readScopeId: () => string
}): RecoveryCatalog => {
  const legacyDir = deps.dir ?? DEFAULT_BACKUP_DIR
  return {
    list: async () => {
      const rows = await deps.catalog.list()
      const key = scopeKeyOf(deps.readScopeId())
      const out: RecoveryCatalogRow[] = []
      for (const row of rows) {
        if (await deps.files.exists(`${legacyDir}/${key}/${row.id}.manifest.json`)) {
          out.push(row)
          continue
        }
        const flat = await deps.files.exists(`${legacyDir}/${row.id}.manifest.json`)
        const marked: RecoveryCatalogRow & { readonly legacy?: boolean } = flat ? { ...row, legacy: true } : row
        out.push(marked)
      }
      return out
    },
    preview: (id: string) => deps.catalog.preview(id),
  }
}

/**
 * 一致性读的 revision（P0-05 复审第 1 条：**判据换掉了**）。
 *
 * 旧实现是 `PRAGMA data_version` + 六张表的 `ORDER BY <ts> DESC LIMIT 1`。它有三处结构性漏判，
 * 详见 `packages/infrastructure/src/storage/revision.ts` 的文件头：
 *   · 同连接内的写入**不改** `data_version`（本机所有写入都走同一个连接）；
 *   · 删掉非最新行 / 原地改非时间戳列**不改**最新时间戳；
 *   · 点位只列了六张表 —— `message_blocks` / `message_attachments` / `attachment_meta` /
 *     `file_objects` / `attachment_texts` 这些附件相关表一条都没在判据里。
 *
 * 现在只用一件事：**所有核心写入共用的单调 revision**。装配层交给各 feature 的驱动是
 * `revision.driver`（包装过的），凡经它下发的 INSERT / UPDATE / DELETE（含事务内）都先在
 * 同一连接 / 同一事务里把 `revision` 表 +1；采集前读一次、采集后读一次，不等就重采，
 * 重采到上限仍不等 ⇒ `stale` 失败关闭（重采与失败关闭的策略由 dataProtectionDeps 负责，
 * 这里只负责把判据换掉）。
 */


/**
 * 平台收银台 → `@jingluo/billing` 的 `CheckoutPort`。`isFake` 原样透传：`createPurchasesService`
 * 构造期 `assertProductionCheckoutPort` 会拒绝任何 fake 收银台（生产不许挂假收银台）。
 */
const bridgePlatformCheckout = (platformCheckout: PlatformPorts['checkout']): BillingCheckoutPort => {
  const isFake = (platformCheckout as { readonly isFake?: boolean }).isFake === true
  return {
    ...(isFake ? { isFake: true } : {}),
    openCheckout: async (url) => {
      try {
        const res = await platformCheckout.openPayPage({ orderId: 'pay-link', url })
        // Launch is not a return signal. The wallet reconciles when it regains foreground.
        if (res.opened) return { opened: true }
        return { opened: false, reason: 'unavailable' }
      } catch {
        return { opened: false, reason: 'unavailable' }
      }
    },
  }
}

const isResponsesRouteBase = (url: URL): boolean =>
  ['/', '/v1', '/v1/'].includes(url.pathname) && !url.username && !url.password && !url.search && !url.hash

const isOfficialBuiltinOrigin = (origin: string): boolean => {
  // check-consume-api-allow: 保留已下线官方域与测试代理路由兼容检查
  if (origin === 'https://api.nekoai.com.cn') return true
  try {
    const consumeOrigin = new URL(getConsumeConfig().baseUrl).origin
    return consumeOrigin !== 'null' && origin === consumeOrigin
  } catch {
    return false
  }
}

export const isBuiltinResponsesContinuationRoute = (
  endpoint: { readonly id?: string; readonly managed: boolean },
  url: URL,
  proxy?: { readonly origin: string; readonly upstream: string },
): boolean => {
  if (!endpoint.managed || (endpoint.id !== undefined && endpoint.id !== 'builtin') || !isResponsesRouteBase(url)) return false
  if (isOfficialBuiltinOrigin(url.origin)) return true
  if (proxy === undefined || url.origin !== proxy.origin) return false
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return false
  try {
    const upstream = new URL(proxy.upstream)
    return isOfficialBuiltinOrigin(upstream.origin) && isResponsesRouteBase(upstream)
  } catch {
    return false
  }
}

export type FullMobileHostInput = {
  readonly platform: MobilePlatform
  /** 前后台事件源（RN `AppState`，可选；缺省不记 app_pause / app_resume） */
  readonly appState?: AppStateLike
  readonly driver: SqliteDriverPort
  readonly network: NetworkPort
  readonly secureStore: SecureStorePort
  readonly files: FilePort
  readonly adapters: PlatformPorts
  readonly baseUrl: string
  /** Host-injected Web proxy binding. Model selections cannot declare proxy trust. */
  readonly builtinResponsesProxy?: { readonly origin: string; readonly upstream: string }
  /** 支付侧网关根地址（缺省读取 `getPayConfig().baseUrl`） */
  readonly payBaseUrl?: string
  /** 支付侧收银台端口（缺省由 `adapters.checkout` 桥接；生产严禁传入 `isFake: true` 替身） */
  readonly billingCheckout?: BillingCheckoutPort
  /** 固定卡密购买页直跳 URL（缺省或为空时走 `GET /api/v1/pay-link`） */
  readonly directCheckoutUrl?: string
  readonly bindCheckoutOrderLookup?: (lookup: (orderId: string) => Promise<unknown>) => void
  readonly announcementBaseUrls?: readonly string[]
  readonly legacySource?: LegacyIdbSlotPorts
  /** Expect a committed native bridge on this database. A marker also binds the attempt id. */
  readonly nativeBridge?: { readonly sourceVersion: number; readonly markerAttemptId?: string }
  /**
   * 真实旧库探测口（P0-06，`createLegacyIdbProbe(channel)`）。注入 = 探测结论经
   * `legacySnapshotFromProbe()` 翻成 `sourceSnapshot`（`ok` 的空旧库是 `legacy-readable`，
   * 只有 `not-found` 才是「确认全新」）；不注入 = `unknown`（安全模式，绝不假装空库）。
   *
   * 注意：探测口只回答「有没有 / 能不能读」，不读行。真要迁移还要 `legacySource` 给只读源，
   * 两者可以同时给（`legacySource` 优先）。
   */
  readonly legacyProbe?: LegacyIdbProbePort
  /**
   * 原子发布文件端口（`DurableFilePort`）。注入 = 会话与附件两个仓储共用同一份内容寻址仓
   * （原件落 `objects/**`，`file_objects` 只记路径）；缺失不能豁免原生启动迁移。
   */
  readonly durableFiles?: DurableFilePort
  /** Web 宿主无 CAS 时显式声明：`file_objects.bytes` 是正式持久层，不是待迁的旧副本。 */
  readonly originalStorage?: 'sqlite-blob'
  /**
   * 应用缓存目录里导出备份残留的文件口（`ExportCacheIo`）。真实实现由运行时入口（`app/_layout.tsx`）创建后注入，
   * 本文件不 import native（它会被 Node 单测加载）。不注入 = 「存储空间」清理不碰导出残留。
   */
  readonly exportCache?: ExportCacheIo
  readonly sqliteSlot?: SqliteSlotPorts
  /**
   * 原生加密宿主（S02-2）：生产 = `apps/mobile/src/infrastructure/platform/native/quickCryptoNative.ts`
   * 交出来的 `react-native-quick-crypto`（node:crypto 形状 API）。
   *
   * 注入 ⇒ 备份加密走**原生引擎**（Hermes 没有 `crypto.subtle`，WebCrypto 那条路在这台机器上
   * 第一天就走不通）；不注入 ⇒ 走 WebCrypto（Node 单测 / 真有 subtle 的宿主，行为与引入本字段
   * 之前逐字相同）。两条路都**失败关闭**：缺方法 / 自检不过 ⇒ 装配拒绝，绝不降级明文。
   */
  readonly backupCryptoHost?: NativeAesGcmHost | null
  /** 可选原生流式备份引擎（仅默认沙盒根路径下由 Android 原生模块注入，卸载压缩/加密/校验到 Dispatchers.IO）。 */
  readonly nativeBackupArchive?: NativeBackupArchivePort
  /**
   * 装配层选好的加密端口（`assembleFullMobileEnvironment` 内部注入；直接调
   * `assembleFullFeaturePorts` 时不传 = WebCrypto）。存在是为了让「启动闸门自检的引擎」与
   * 「真正拿去加密的端口」是**同一份实现**，不出现「闸门绿、加密红」。
   */
  readonly backupCrypto?: MobileBackupCrypto
  readonly registry?: PortRegistry
  readonly storage?: StorageLike
  readonly clock?: Clock
  readonly ids?: IdSource
  readonly checksum?: Checksum
  readonly hashBytes?: HashFn
  /**
   * 备份加密密钥引用（P0-04）。生产入口 `assembleFullMobileEnvironment` 会从 SecureStore 读/建；
   * 直接调 `assembleFullFeaturePorts` 必须自己给出，否则装配失败关闭（绝不明文备份）。
   */
  readonly backupKeyRef?: BackupKeyRef
  /**
   * 旧墓碑后端（P0-07 / S06）：生产 = `tombstoneStore.readPersistedTombstones()`（Web 的 IDB 实现）。
   *
   * S06 起它**不再是恢复判定的读口**，只是「旧源」：原生墓碑落在 SQLite
   * （`@jingluo/infrastructure/storage/tombstone`），旧 IDB 记录在这里被一次性迁进去，之后只读新库。
   * 传入的是**原始记录**（`unknown[]`），由 `deletionContract.readTombstone` 重新校验 ——
   * 折成「只取 objectId」的窄形状会让恢复判定丢掉账号归属（谁删的算到谁头上）。
   * 不注入 = 没有旧后端可迁；新库读不出来仍然抛，绝不折成「没删过」。
   */
  readonly readTombstones?: () => Promise<readonly unknown[]>
  /**
   * 会话真失效（refresh token 被服务端拒 / 刷新后仍 401）的壳回调：壳负责清登录态并提示重新登录。
   * 断网等暂时性失败不会触发它。
   */
  readonly onSessionLost?: () => void
  /**
   * 装配期**降级**回调（主词典 key）：装配器跑在 React 之外、也还没有任何屏幕，
   * 所以它不能自己弹提示，只能把「这一轮某项能力没生效」交给壳（`_layout` 挂成根横幅）。
   * 现在唯一的调用点是「当前模型选择」缓存预热失败 —— 那条以前是 `.catch(() => undefined)`，
   * 第一轮请求会悄悄落回默认模型，用户看不到任何东西。
   */
  readonly onDegraded?: (key: string) => void
  readonly translate?: (key: string) => string
  /**
   * 单调 revision 存储（P0-05 复审）。缺省时本函数自己建一个（`createRevisionStore`）。
   * 装配入口 `assembleFullMobileEnvironment` 会自己先建好再传进来 —— 保证全进程**只有一个**
   * 包装驱动，设置预热 / 会话仓储 / 附件仓储走的是同一个计数器。
   */
  readonly revision?: RevisionStore
  readonly installer?: UpdateInstallerPort
  readonly capabilities?: Partial<CapabilityReport>
  /**
   * `config/endpoints.json` 的 `contextCompaction` 域（**原样**传入，校验在
   * `resolveContextCompactionEndpoints` 里做）。不注入 = 本平台不接上下文压缩：
   * 纪元库照常可读写（删会话清派生、切号换实例），但没有任何新纪元产生 —— 如实如此，
   * 不拿空配置硬跑（那会在装配期抛，把整个 App 的装配一起带走）。
   */
  readonly compactionEndpoints?: unknown
  /**
   * 接线期事件出口（S05 / L2 / L3 的观测点）：迁移阶段、保护点、日志落盘、调度 tick、错过窗口都从这里出去。
   * 不注入 = 不记录；**不记录不等于没发生**（这些动作本身照跑）。
   */
  readonly onWireEvent?: WireEventSink
  /** 启动期文件对象迁出（BLOB → CAS）进度回调：仅在确有待迁行时回报，零待迁行时不触发。 */
  readonly onBootFileObjectsProgress?: (progress: { readonly processedItems: number; readonly totalItems: number }) => void
  /** 调度器定时器端口（用例注入假时钟；生产缺省 `setInterval`）。 */
  readonly schedulerTimer?: SchedulerTimerPort
}

/**
 * 全局异常 / 前后台事件是**进程级**监听，装一次就够；每次装配新建的缓冲通过 `activeLogBuffer` 接收
 * （装配会被测试 / 热重载多次调用，重复 `setGlobalHandler` 会把 handler 链越套越长）。
 */
/** RN `AppState` 的最小形状（由宿主入口 `_layout.tsx` 注入；装配层不 import `react-native` / `expo-*`） */
export type AppStateLike = Parameters<typeof installAppStateLog>[1]
let activeLogBuffer: MobileLogBuffer | null = null
let diagnosticsHooksInstalled = false
const backgroundCheckpointHooks = new WeakMap<object, { run: (() => void) | null }>()
const installBackgroundCheckpointHook = (appState: AppStateLike | undefined, run: () => void): void => {
  if (appState === undefined || appState === null || typeof appState !== 'object') return
  const existing = backgroundCheckpointHooks.get(appState)
  if (existing !== undefined) {
    existing.run = run
    return
  }
  const slot: { run: (() => void) | null } = { run }
  backgroundCheckpointHooks.set(appState, slot)
  if (typeof appState.addEventListener === 'function') {
    appState.addEventListener('change', (nextState: string) => {
      if (nextState === 'background' || nextState === 'inactive') {
        slot.run?.()
      }
    })
  }
}
const activeBufferProxy: MobileLogBuffer = {
  record: (entry) => activeLogBuffer?.record(entry),
  snapshot: async () => (activeLogBuffer === null ? { runtime: 'mobile-shell', collected: true, logs: [] } : activeLogBuffer.snapshot()),
  count: () => activeLogBuffer?.count() ?? 0,
  clear: () => activeLogBuffer?.clear(),
}
const installDiagnosticsHooksOnce = (appState: AppStateLike | undefined): void => {
  if (diagnosticsHooksInstalled) {
    return
  }
  diagnosticsHooksInstalled = true
  installGlobalErrorLog(activeBufferProxy)
  if (appState !== undefined) {
    installAppStateLog(activeBufferProxy, appState)
  }
}

export const assembleFullFeaturePorts = (hostInput: FullMobileHostInput): {
  readonly features: FeaturePorts
  readonly clock: Clock
  readonly ids: IdSource
  readonly checksum: Checksum
  readonly snapshot: SnapshotPort
  /** 当前生效的模型端点（来源 / 协议 / 鉴权 / Key / 模型名）：聊天与自动标题共用同一份 */
  readonly readResponsesImageCapability: () => Promise<boolean>
  readonly preuploadResponsesImageCas: (draft: {
    readonly sha256: string
    readonly mimeType: string
    readonly bytes: Uint8Array
  }) => Promise<void>
  readonly isChatCompletionsPreferred: (targetBase: string) => Promise<boolean>
  readonly resolveModelEndpoint: (includeModelDetails?: boolean) => Promise<{
    /** 渠道 id（`models.selection.sourceId`）：续接身份 + 实验 allowlist 的唯一可靠来源 */
    readonly id?: string
    readonly baseUrl: string
    readonly protocol: 'openai' | 'anthropic'
    readonly auth: 'bearer' | 'x-api-key'
    readonly apiKey: string | null
    readonly model?: string
    readonly vision?: boolean
    readonly managed?: boolean
    readonly reasoningControl?: {
      readonly control?: string
      readonly supportsDisable?: boolean
      readonly transports?: readonly string[]
    }
    readonly providerKind?: 'anthropic' | 'deepseek' | 'openai' | 'ours'
  }>
  /** 托管 Key 读口（内置 / 自有来源只认账号的托管 Key） */
  readonly readModelApiKey: () => Promise<string | null>
  readonly readRecordedUsage: RecordedUsageLookup
  readonly readManagedModelDirectory: ReadManagedModelDirectory
  readonly readModelPricing: ReadModelPricingDirectory
  readonly feedbackPreview: FeedbackContainerPorts['feedbackPreview']
  readonly feedbackSubmit: FeedbackContainerPorts['feedbackSubmit']
  readonly feedbackReport: FeedbackContainerPorts['feedbackReport']
  readonly telemetry: NonNullable<MobilePorts['telemetry']>
  readonly onBillingAnomaly: NonNullable<MobilePorts['onBillingAnomaly']>
  /** 「存储空间」卡片数据口（页面取用：`container.ports.storageSummary`）。 */
  readonly storageSummary: StorageSummaryPort
  /**
   * 启动闸门（P0-05 复审第 2 条）：**在开放任何业务写入之前**结清上次停在 `applying` 的导入事务。
   * 结清失败就抛错 —— 调用方必须因此拒绝进入正常模式（不静默继续）。
   */
  readonly settlePendingImport: () => Promise<ImportSettlement>
  /** 单调 revision 存储（装配入口用它替换 `data_version + 时间戳` 那套判据）。 */
  readonly revision: RevisionStore
  /**
   * 上下文压缩的装配产物（M5 记忆桥 + M6 切号事务 / 删会话清派生 / 调度器）。
   * 装不进 `FeaturePorts`（那份成员清单在别处），所以随返回值交出，见 `MobileCompactionAssembly`。
   */
  readonly compactionAssembly: MobileCompactionAssembly
  /**
   * S05 / L2 / L3 接线件（本文件新增）：装配入口按**固定顺序**真正调用它们 ——
   * ① 迁移（schema 之后、任何 session repository 读路径之前）→ ② 结清导入 → ③ 启动备份调度。
   */
  readonly wire: {
    readonly runFileObjectsMigrationAtBoot: () => Promise<FileObjectsMigrationWiringResult>
    readonly ensureScopeOwnershipSchemaAtBoot: () => Promise<void>
    readonly startBackupSchedulerAtBoot: () => Promise<void>
    readonly journalFor: (scopeId: string) => OperationLog
    readonly readDurableWriteSeq: () => Promise<number>
  }
} => {
  const clock: Clock = hostInput.clock ?? { now: () => Date.now() }
  /**
   * 日志缓冲要**最先**建：下面所有业务端口共用的 `network` 都经它包一层（记 net_request / net_response / net_error），
   * 之后才有东西可导出（Issue #151 缺口二：此前缓冲只有一条 app_launch）。
   */
  const logBuffer = createMobileLogBuffer({ now: () => clock.now() })
  const input: FullMobileHostInput = { ...hostInput, network: withNetworkLog(hostInput.network, logBuffer, () => clock.now()) }
  let seq = 0
  const ids: IdSource = input.ids ?? {
    next: () => {
      seq += 1
      return `id-${clock.now()}-${seq}`
    },
  }
  activateNativeCryptoSha256(input.backupCryptoHost)
  const hashBytes: HashFn = input.hashBytes ?? ((bytes) => fallbackSha256Hex(bytes))
  const checksum: Checksum = input.checksum ?? {
    sha256: (text) => hashBytes(utf8ToBytes(text)),
  }
  const storage = input.storage ?? createMemoryStorage()
  const nowMs = () => clock.now()
  /** 接线期事件出口（缺省不记）。 */
  const onWireEvent: WireEventSink = input.onWireEvent ?? noWireEvent

  /**
   * P0-05 复审第 1 条：单调 revision。`driver` 是**包装后**的驱动 —— 经它下发的每条
   * INSERT / UPDATE / DELETE 都会先在同一连接 / 同一事务里把 `revision` 表 +1。
   *
   * 所以本函数里所有 feature 一律用 `driver`，不得再用原始驱动：
   * 绕过包装器的写入对 revision 是隐形的（等于回到「判据看不见这次写入」的老毛病）。
   */
  const revision = input.revision ?? createRevisionStore({ driver: input.driver })
  const driver = revision.driver
  const isolatedDriver = revision.isolatedDriver ?? driver

  /**
   * S06：账号 scope 的**句柄端口**（切号第 2 步的关闭/打开 + 第 4 步的校验都跑在它上面）。
   *
   * 三个落点全部按 `scopeKeyOf(scopeId)` 分区，与真正写盘的地方逐一对应：
   *   · 暂存区  `<DEFAULT_RESTORE_STAGING_DIR>/<scopeKey>`（`dataProtectionDeps` 的 journal 根）
   *   · 快照索引 `<backups>.index/<scopeKey>.json`（目录计数的索引文件）
   *   · 原件仓  `objects/<scopeKey>`（内容寻址仓的 scope 根）
   * 只要其中任意两个 scope 派生出同一处，`createAccountScopeHandles` 会在 open 时直接抛
   * （`scope-shared-storage`）—— 隔离没成立就不许切。
   *
   * `requireAccountScopeStorage` 是**失败关闭**的那一道：拿不到句柄端口时装配直接抛，
   * 而不是让账号层退化成「只取消在途 + 清内存」（那等于半切，且从数据上看不出来）。
   */
  const accountScopeHandles = requireAccountScopeStorage(
    createAccountScopeHandles({
      stagingRoot: (scopeId: string): string => `${DEFAULT_RESTORE_STAGING_DIR}/${scopeKeyOf(scopeId)}`,
      snapshotIndexKey: (scopeId: string): string => `${DEFAULT_BACKUP_DIR}.index/${scopeKeyOf(scopeId)}.json`,
      objectsRoot: (scopeId: string): string => `objects/${scopeKeyOf(scopeId)}`,
    }),
    '暂存区/快照索引/原件仓的 scope 根无法派生',
  )

  // 消费 / 支付端点与超时只认 `@jingluo/app-config` 注入的 `config/endpoints.json`（不在此写死域名）
  const consumeCfg = getConsumeConfig()
  const payCfg = getPayConfig()
  const consumeTimeouts = {
    read: consumeCfg.timeoutMs.read > 0 ? consumeCfg.timeoutMs.read : 10_000,
    write: consumeCfg.timeoutMs.write > 0 ? consumeCfg.timeoutMs.write : 15_000,
    redeem: consumeCfg.timeoutMs.redeem > 0 ? consumeCfg.timeoutMs.redeem : 30_000,
  }
  const payTimeouts = {
    read: payCfg.timeoutMs.read > 0 ? payCfg.timeoutMs.read : 10_000,
    write: payCfg.timeoutMs.write > 0 ? payCfg.timeoutMs.write : 15_000,
  }
  const payBaseUrl = input.payBaseUrl ?? payCfg.baseUrl

  /** 账务持久化（wallet_cache / orders_cache / billing_idempotency，表由 `applySqliteSchema` 建，按 account_id 隔离） */
  const billingStorage = createSqlBillingStorage(isolatedDriver, { nowMs })
  let casCacheRef: PersistedAttachmentCasCache | null = null

  const accounts = createMobileAccountsBundle({
    network: input.network,
    secureStore: input.secureStore,
    baseUrl: input.baseUrl || consumeCfg.baseUrl,
    clock: { nowMs },
    timeouts: consumeTimeouts,
    // 登出 / 切号：只清只读投影缓存；幂等账本刻意保留（见 `clearAccountBillingCache`）
    onClearAccountCache: async (accountId) => {
      await billingStorage.clearAccountBillingCache(accountId)
      if (casCacheRef !== null) {
        casCacheRef.deleteByAccount(accountId)
        await casCacheRef.flush().catch(() => undefined)
      }
    },
    // S06：切号必须真的关/开/校验 scope 句柄（缺了就装配失败关闭，见 requireScopeStorage）。
    scopeStorage: accountScopeHandles,
    requireScopeStorage: true,
    ...(input.onSessionLost === undefined ? {} : { onSessionLost: input.onSessionLost }),
  })

  /**
   * P0-02：会话仓储与附件仓储**必须绑同一个 `{ store, scopeId }`**（同一份引用，只算一次）。
   * 两侧各自算一次就会出现「同一个附件被写到两个作用域」，读回时找不到 → `NO-FALLBACK`。
   */
  /**
   * 活动 scope 的**唯一来源**（P0-06）：内容寻址仓的绑定、备份目录分区、恢复点目录、保护层
   * 全都走这一个函数，且都是**每次取用时现读** —— 装配发生在 boot（那时必然是游客），
   * 任何在装配时求值成字符串的地方，都会在登录 / 切号后继续用旧 scope（串味）。
   */
  const readScopeId = (): string => accounts.readScopeId()


  /**
   * S06：主库归属登记（单库强制 scope 的判定材料）。
   * 主库（`sessions`…）物理上是同一个库，没有 scope 列；「这条会话属于谁」只能靠这张登记表回答，
   * 没有登记 = 归属未确认 = **不归入当前账号**。
   */
  const scopeOwnership = createSqliteScopeOwnership({ driver })

  const objects = createMobileObjectBinding(input, {
    hash: hashBytes,
    now: nowMs,
    readScopeId,
  })

  /**
   * S06：主库会话仓的 **scope 记账层**（方案 B：一台手机一个库，见
   * `docs/DEVICE-DATA-INHERITANCE.md` §5）。
   *
   * 本机只有一份会话数据、多账号隔离有意取消，所以这一层只**登记**归属、不做归属过滤与归属断言：
   *   · 读/改名/删除一律直通底层仓储，不抛 `scope-mismatch`，也不按归属筛掉行；
   *   · `saveSession` 的 `claim()` 仍执行，但 `claim-conflict`（历史行记在旧账号 id 上）视为
   *     「已经登记过」而不上抛 —— 否则旧会话变成只读。
   * 备份目录分区、原件仓 `scopeRoot`、墓碑与删除契约的隔离不在这层，仍然生效。
   */
  /**
   * L2 操作日志（S07）：每个 scope 一份，落在**同一个 sqlite 库**（`settings` 表）里 ——
   * 只有同库同连接，「日志与主记录同事务」才成立（跨库做不到「一起回滚」）。
   */
  let activeJournalScope: SqliteTransactionScope | null = null
  const operationLogStore: OperationLogStore = createSqlOperationLogStore(
    {
      exec: (sql) => (activeJournalScope ?? driver).exec(sql),
      prepare: (sql) => (activeJournalScope ?? driver).prepare(sql),
      transaction: (work) => driver.transaction(work),
      close: () => driver.close(),
    },
    nowMs,
  )
  const journals = new Map<string, OperationLog>()
  const journalFor = (scopeId: string): OperationLog => {
    const cached = journals.get(scopeId)
    if (cached !== undefined) {
      return cached
    }
    const created = createOperationLog(scopeId, {
      store: operationLogStore,
      checksum: sha256OfText,
      // 事务 = 同一个驱动上的事务：主记录与日志一起提交、一起回滚，并确保日志自身先写后读复用当前事务句柄。
      transaction: async (run) =>
        await driver.transaction(async (scope) => {
          const previous = activeJournalScope
          activeJournalScope = scope
          try {
            return await run()
          } finally {
            activeJournalScope = previous
          }
        }),
    })
    journals.set(scopeId, created)
    return created
  }
  /** L2 条目里的 `revision`：取单调 revision 的整数值（读不出来 ⇒ 1，journal 要求 >= 1）。 */
  const readRevision = async (): Promise<number> => {
    const value = await revision.read()
    const parsed = Number(value.split('|')[0] ?? '')
    return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 1
  }

  const baseSessionStore = createScopedSessionStore({
    store: createMobileSessionStore(driver, {
      hasher: hashBytes,
      now: nowMs,
      ...(objects === undefined ? {} : { objects }),
    }),
    readScopeId,
    ownership: scopeOwnership,
    now: nowMs,
  })

  /** 仅读取备份调度器已覆盖的写入序号下界：用于自愈重建时确保 seq 只升不降。 */
  const readBackupCoveredSeq = async (): Promise<number | undefined> => {
    try {
      const raw = await createSqlTextStore(driver, 'backup-scheduler', nowMs).read('state')
      if (raw === undefined || raw.trim() === '') return undefined
      const parsed = JSON.parse(raw) as { coveredWriteSeq?: unknown } | null
      const seqValue = parsed?.coveredWriteSeq
      return typeof seqValue === 'number' && Number.isInteger(seqValue) && seqValue >= 1 ? seqValue : undefined
    } catch {
      return undefined
    }
  }

  /**
   * L2 接线：`saveSession` / `renameSession` / `deleteSession` 一律走
   * `appendWithMainWrite`（主记录与日志同事务）。下游拿到的就是这个包装后的仓储，
   * 所以「生产核心写入不写 L2 日志」不会再从任何一条路径漏过去。
   */
  /** 恢复提交期间把逐条日志挂起（理由见 `JournaledSessionStoreInput.isSuspended`）。 */
  const journalGate = { suspended: false }
  const sessionStore = createJournaledSessionStore({
    store: baseSessionStore,
    journalFor,
    readScopeId,
    readRevision,
    readMinSeq: readBackupCoveredSeq,
    newOpId: () => ids.next(),
    now: nowMs,
    isSuspended: () => journalGate.suspended,
    ...(input.onWireEvent === undefined ? {} : { onEvent: input.onWireEvent }),
  })

  const announcements = {
    port: createRemoteAnnouncementPort({
      network: input.network,
      baseUrls: input.announcementBaseUrls ?? [input.baseUrl],
    }),
    store: createAnnouncementReadStore(storage),
    gateBook: createAnnouncementGateBookStore(storage),
  }

  const attachments = createMobileAttachmentDeps({
    driver: driver,
    hash: hashBytes,
    // 与 `createMobileSessionStore` 同一份 `objects`（同一仓 + 同一 scopeId），见上。
    options: { now: nowMs, hasher: hashBytes, ...(objects === undefined ? {} : { objects }) },
  })

  const settings = createMobileSettingsDeps({
    driver: isolatedDriver,
    now: nowMs,
  })

  const models = createMobileModelsDeps({
    network: input.network,
    secureStore: input.secureStore,
    baseUrl: input.baseUrl,
    // #145：Web SQLite 是内存实现，保留宿主 Web Storage 的选择逻辑。
    // 原生模型选择必须直接写 settings；通用 storage 只持久化公告等白名单键。
    ...(input.platform === 'web'
      ? { storage: input.storage ?? createHostStorage(webStorageArea()) ?? storage }
      : { driver: isolatedDriver }),
    now: nowMs,
  })

  const messages = createMobileMessagesDeps({
    sessionStore,
    clock: { now: nowMs },
    ids: { next: () => ids.next() },
  })

  /**
   * `session_memory` 的 SQL 执行口。**派生记忆（F08）与 M5 的用户纠偏记忆共用这一个**：
   * 两者落在同一张表的不同键空间（`derived:v1` vs `compaction-pin:v1:*`），两条连接、两套包装
   * 只会让「谁覆盖了谁」无从追溯。
   */
  const memorySql: Parameters<typeof createMobileMemoryDeps>[0]['executor'] = {
    exec: async (sql, params) => {
      const stmt = await driver.prepare(sql)
      await stmt.run((params ?? []) as readonly (string | number | Uint8Array | null)[])
    },
    query: async <T,>(sql: string, params?: readonly unknown[]) => {
      const stmt = await driver.prepare(sql)
      return (await stmt.all((params ?? []) as readonly (string | number | Uint8Array | null)[])) as unknown as readonly T[]
    },
    transaction: <T,>(work: () => Promise<T>) => driver.transaction(() => work()),
  }

  const memory = createMobileMemoryDeps({
    executor: memorySql,
    sessionStore,
    clock: { nowMs },
    ids: { next: (prefix) => `${prefix}-${ids.next()}` },
    now: nowMs,
  })

  /**
   * M5 记忆桥（M6 接线点 6）：用户纠偏指令 → **A 类显式记忆**（`session_memory` 的
   * `compaction-pin:v1:*` 键空间）+ M3 的 Pin 反查口。作用域每次调用现取（`readScopeId`），
   * 切号后立刻生效。
   *
   * 刻意**不**注入 `createSqlDerivedMemoryStore`（它把 `memory_key` 写死成 `derived:v1`，
   * 用户原文写进去会被下一次重建覆盖）也**不**注入 `createScopedMemoryStore`（它的 `writeAll`
   * 先 `DELETE ... WHERE session_id = ?`，写一条固化会顺手删掉该会话的派生行）。
   * 完整理由见 `compactionMemoryBridge.ts` 的「装配」一节。
   */
  // V1 保留（**不随压缩一起关**）：纠偏写的是 A 类 `session_memory`，与压缩端口无关 ——
  // `createCompactionMemoryBridge` 只依赖 `memorySql`，所以 window-only 下它没有解耦问题。
  // 用户原文的安全红线在 A 类，增强能力关掉不该顺手把「用户明确纠正过的事」也丢掉。
  // V1 的界面不暴露纠偏入口（由呈现层隐藏），写入口留着，数据不会因此断代。
  const compactionMemory = createCompactionMemoryBridge({
    store: createSqlSessionMemoryPinStore(memorySql),
    readScopeId,
    now: nowMs,
  })

  const recordShellTelemetry = (
    priority: boolean,
    event: string,
    detail: Readonly<Record<string, unknown>> = {},
  ): void => {
    const attempt = typeof detail.attempt === 'number' ? detail.attempt : 1
    const isBilling = event.startsWith('billing.')
    const meta = {
      ...buildMeta({
        flow: isBilling ? 'quota' : 'chat',
        stage: isBilling ? 'quota.pay' : 'chat.settle',
        attempt,
        status: priority || detail.status === 'error' ? 'error' : detail.status === 'stopped' ? 'aborted' : 'ok',
        ...(typeof detail.durationMs === 'number' ? { durationMs: detail.durationMs } : {}),
        ...(typeof detail.totalBytes === 'number' ? { bytes: detail.totalBytes } : {}),
        ...(typeof detail.ttftMs === 'number' ? { firstTokenMs: detail.ttftMs } : {}),
      }),
      event,
      ...(typeof detail.requestId === 'string' ? { requestId: detail.requestId } : {}),
      ...(typeof detail.billingRoundId === 'string' ? { correlationId: detail.billingRoundId } : {}),
      ...(typeof detail.orderId === 'string' ? { detail: detail.orderId } : {}),
      ...(typeof detail.code === 'string' ? { result: detail.code } : typeof detail.errorTier === 'string' ? { result: detail.errorTier } : {}),
      ...(typeof detail.httpStatus === 'number' ? { count: detail.httpStatus } : {}),
    }
    if (priority) {
      recordError(event, meta)
      void flushOfflineTelemetry({ reason: event })
    } else {
      record('state_snapshot', 'info', event, meta)
    }
  }
  const telemetryPort: NonNullable<MobilePorts['telemetry']> = {
    record: (event, detail) => recordShellTelemetry(false, event, detail),
    recordPriority: (event, detail) => recordShellTelemetry(true, event, detail),
  }
  const onBillingAnomaly: NonNullable<MobilePorts['onBillingAnomaly']> = (anomaly) => {
    recordShellTelemetry(true, `billing.${anomaly.kind}`, {
      ...(typeof anomaly.orderId === 'string' && anomaly.orderId !== '' ? { orderId: anomaly.orderId } : {}),
      ...(typeof anomaly.requestId === 'string' && anomaly.requestId !== '' ? { requestId: anomaly.requestId } : {}),
      ...(typeof anomaly.httpStatus === 'number' ? { httpStatus: anomaly.httpStatus } : {}),
      ...(typeof anomaly.detail === 'string' && anomaly.detail !== '' ? { code: anomaly.detail } : {}),
    })
  }

  const wallet = createMobileWalletBundle({
    transport: accounts.transport,
    session: accounts.sessionProvider,
    storage: billingStorage,
    clock: { nowMs },
    onBillingAnomaly,
  })

  const billingCheckout = input.billingCheckout ?? bridgePlatformCheckout(input.adapters.checkout)

  const purchases = createMobilePurchasesBundle({
    network: input.network,
    baseUrl: payBaseUrl,
    session: accounts.sessionProvider,
    storage: billingStorage,
    checkout: billingCheckout,
    clock: { nowMs },
    timeouts: payTimeouts,
    onBillingAnomaly,
    ...(input.directCheckoutUrl === undefined ? {} : { directCheckoutUrl: input.directCheckoutUrl }),
    // 付款回跳 / 对账后只触发服务端余额刷新，不本地加账、不自动兑换
    onBalanceRefreshRequested: async () => {
      await wallet.service.refreshBalance()
    },
  })

  input.bindCheckoutOrderLookup?.(async (orderId) => {
    const epoch = accounts.service.getSnapshot().epoch
    const result = await purchases.payGateway.listOrders({ page: 1, pageSize: 100 })
    if (epoch !== accounts.service.getSnapshot().epoch || !result.ok || result.data.kind !== 'orders') return undefined
    // A missing match in this bounded lookup is unverified, never failed or paid.
    const status = result.data.orders.find((order) => order.orderId === orderId)?.status
    if (status === 'paid' || status === 'fulfilled') return { status: 'paid' }
    if (status === 'created' || status === 'paying') return { status: 'pending' }
    return undefined
  })

  /**
   * 托管 Key 的**自动领取**：登录态在、安全槽是空的时候，替用户领一次。
   *
   * 为什么需要它：托管来源（内置 / 自有后端）的 Key 只能由账号服务下发
   * （`/api/v1/keys`：先取回已有的，服务端还没有就首次下发）。覆盖安装保住了登录 token，
   * 但 **token ≠ Key** —— 槽里是空的，界面显示「内置服务 当前使用」，一发消息就找不到 Key。
   * 以前只有进「模型来源」点一次重试才会领，正常用户不会去点，看起来就是「Key 用不了」。
   *
   * 同一会话（epoch + JWT）的并发读取复用同一个 Promise；成功后写回账号槽。
   * 失败**不抛**：领不到就领不到，让上层照常按「没有 Key」处理（发送前的提示已经改成说真话那版），
   * 不在这里制造第二套错误口径。
   *
   * **只对托管来源发起**（本轮修复）：非托管来源（自填地址 + 自填 Key 的第三方 / 官方渠道）
   * 用自己凭证槽里的 Key，账号的托管 Key 与它们无关，因此**不发**这次请求
   * （判定见 `./managedKeyPolicy.js` 的 `isManagedModelSource`）。
   */
  type ManagedKeySession = {
    epoch: number
    token: string
    inFlight: Promise<void> | null
    retryAfter: number
  }
  let managedKeyBootstrap: ManagedKeySession | null = null
  const isCurrentManagedKeySession = ({ epoch, token }: ManagedKeySession): boolean =>
    accounts.service.getSnapshot().epoch === epoch && accounts.sessionProvider.getAccessToken() === token

  /**
   * 领取失败后的冷却时长。
   *
   * 没有它的话「槽空 + 领不到」会变成**每条消息都去撞一次网关**：一次发送链路里
   * `readModelApiKey()` 会被聊天 transport 与自动标题各调一次，网关再慢一点就是十几秒起步，
   * 用户看到的是「发不出去、还卡」。领不到是服务端事实，短时间内不会变，让它安静五分钟。
   *
   * 冷却只记「真的试过但没成功」，**不记「按规则跳过」**：用户从自填渠道切回内置服务后
   * 必须立刻能领，不能被一条与它无关的跳过拖住五分钟。
   */
  const MANAGED_KEY_RETRY_COOLDOWN_MS = 5 * 60 * 1000
  /**
   * 当前选中的来源是不是托管来源。读不出来就当**不是**（fail-closed，不替身份不明的来源领 Key）。
   * 每次调用都现读：用户随时可能在「模型来源」里切换，缓存下来就是第二个真源。
   */
  const isManagedSourceSelected = async (): Promise<boolean> => {
    const selection: ModelSourceSelection = await models.selection.read()
    if (selection === null) {
      return isManagedModelSource(null, null)
    }
    const facts: ModelSourceFacts = await models.catalog.get(selection.sourceId)
    return isManagedModelSource({ sourceId: selection.sourceId }, facts)
  }
  const ensureManagedKeyBootstrap = async (session: ManagedKeySession): Promise<void> => {
    if (session.inFlight !== null) return session.inFlight
    if (nowMs() < session.retryAfter) return

    session.inFlight = (async (): Promise<void> => {
      let succeeded = false
      let attempted = false
      try {
        if (!(await isManagedSourceSelected())) {
          // 非托管来源：用自己的凭证，不去碰 /api/v1/keys
          return
        }
        if (!isCurrentManagedKeySession(session)) return
        attempted = true
        const gateway = createConsumeCommercialGateway({
          network: input.network,
          baseUrl: input.baseUrl,
          accessToken: () => session.token,
        })
        const fetched = await gateway.fetchManagedKey()
        // 旧会话的 404 不能触发领取，旧会话的密钥也不能交给当前账号写入。
        if (!isCurrentManagedKeySession(session)) return
        const phase = !fetched.ok && fetched.error.kind === 'not-found' ? 'claim' : 'fetch'
        const resolved = phase === 'claim' ? await gateway.claimManagedKey() : fetched
        if (!isCurrentManagedKeySession(session)) return
        if (!resolved.ok) {
          // 领不到不是静默成功：留一行可 grep 的分类（只写 kind / status，绝不写 Key 或服务端原文）
          console.warn(managedKeyFailureNote(phase, resolved.error.kind, resolved.error.status))
          return
        }
        const secret = resolved.value.secret
        if (typeof secret !== 'string' || secret.trim() === '') {
          console.warn(managedKeyFailureNote(phase, 'bad-response', null))
          return
        }
        // 账号服务在首次 await 前同步捕获写入目标账号。
        const persisted = await accounts.service.setModelKey(secret.trim())
        if (!isCurrentManagedKeySession(session)) return
        if (!persisted.ok) {
          // 以前这里的失败被完全吞掉：界面显示「内置服务 当前使用」、发消息却说没 Key，
          // 而日志里一条痕迹都没有。现在至少能分清是领取失败还是写盘失败。
          console.warn(managedKeyFailureNote('persist', persisted.error.kind, null))
          return
        }
        succeeded = true
      } catch (error) {
        if (isCurrentManagedKeySession(session)) {
          console.warn(
            `${managedKeyFailureNote('fetch', error instanceof Error ? error.name : 'unknown', null)} exception`,
          )
        }
      } finally {
        session.inFlight = null
        if (!succeeded && attempted && isCurrentManagedKeySession(session)) {
          session.retryAfter = nowMs() + MANAGED_KEY_RETRY_COOLDOWN_MS
        }
      }
    })()
    return session.inFlight
  }

  /**
   * 托管 Key 读口：内置 / 自有来源只认账号的托管 Key。
   * 提取成变量是因为聊天 transport 与会话自动标题两条链路要用同一份口径。
   */
  const readModelApiKey = async (): Promise<string | null> => {
    const token = accounts.sessionProvider.getAccessToken()
    if (typeof token !== 'string' || token.trim() === '') return null
    const epoch = accounts.service.getSnapshot().epoch
    if (managedKeyBootstrap?.epoch !== epoch || managedKeyBootstrap.token !== token) {
      managedKeyBootstrap = { epoch, token, inFlight: null, retryAfter: 0 }
    }
    const session = managedKeyBootstrap
    const modelKey = await accounts.sessionProvider.getModelApiKey()
    if (!isCurrentManagedKeySession(session)) return null
    if (typeof modelKey === 'string' && modelKey.trim() !== '') {
      return modelKey.trim()
    }
    // 空槽 + 已登录 → 自动领一次再读（见 `ensureManagedKeyBootstrap` 的说明）
    await ensureManagedKeyBootstrap(session)
    if (!isCurrentManagedKeySession(session)) return null
    const issued = await accounts.sessionProvider.getModelApiKey()
    if (!isCurrentManagedKeySession(session)) return null
    if (typeof issued === 'string' && issued.trim() !== '') {
      return issued.trim()
    }
    // 不回落到登录 JWT：契约（docs/sub2api-client-contract.md）里 JWT 打 /v1/** 得 401 INVALID_API_KEY，
    // 没有托管 Key 就应失败关闭（chatDeps 预检抛 noApiKeyError），别拿 JWT 去撞网关。
    return null
  }

  const readManagedModelDirectory = createManagedModelDirectory({
    network: input.network,
    baseUrl: deriveInferenceBaseUrl(input.baseUrl),
    readModelApiKey,
    readScope: () => accounts.service.getSnapshot().epoch,
  })
  const readModelPricing = createModelPricingDirectory({
    network: input.network,
    baseUrl: input.baseUrl,
  })

  const persistedCasCache = createPersistedAttachmentCasCache({
    read: (key) => settings.store.read(key),
    write: (key, value) => settings.store.write(key, value),
    now: nowMs,
  })
  casCacheRef = persistedCasCache

  const casUploader = createManagedCasUploader({
    fetchJson: input.network?.fetchJson,
    readAccessToken: () => accounts.readAccessToken(),
    refreshOnce: () => accounts.sessionProvider.refreshOnce(),
    now: nowMs,
    baseWriteTimeoutMs: consumeTimeouts.write,
    createClientRequestId: () => ids.next(),
  })

  /** 选图完成进入输入托盘时后台静默 CAS 预上传：点击发送时直接命中持久/内存 casRef */
  const preuploadResponsesImageCas = async (draft: {
    readonly sha256: string
    readonly mimeType: string
    readonly bytes: Uint8Array
  }): Promise<void> => {
    if (draft.bytes.byteLength < 16 * 1024) return
    const snap = accounts.service.getSnapshot()
    if (snap.identity === null) return
    const facts = await readModelEndpointFacts(false)
    if (facts === null || !facts.managed) return
    await persistedCasCache.hydrate()
    const casUploadBase = normalizeCasUploadBase(input.baseUrl || consumeCfg.baseUrl)
    const casScope = casPartitionScope(accounts.readAccountId() ?? readScopeId(), casUploadBase)
    if (persistedCasCache.get(casScope, draft.sha256)?.casRef) return
    const apiKey = await readModelApiKey().catch(() => null)
    const sameEpoch = () => accounts.service.getSnapshot().epoch === snap.epoch
    if (!sameEpoch()) return
    const uploaded = await casUploader.upload(
      casUploadBase,
      {
        sha256: draft.sha256,
        mimeType: draft.mimeType,
        size: draft.bytes.byteLength,
        bytes: draft.bytes,
        kind: 'image',
      },
      {
        verifySameAccount: sameEpoch,
        auth: { apiKey, authHeader: facts.auth },
      },
    )
    if (uploaded !== null && sameEpoch()) {
      const currentMs = nowMs()
      registerUploadedAttachmentCas(casScope, {
        sha256: draft.sha256,
        mimeType: draft.mimeType,
        size: draft.bytes.byteLength,
        kind: 'image',
        casRef: uploaded.casRef,
        uploadedAt: currentMs,
        expiresAt: computeCasExpiresAt(currentMs, uploaded.expiresInSec),
      }, persistedCasCache)
      rememberCasSourcePayload(casScope, {
        sha256: draft.sha256,
        mimeType: draft.mimeType,
        kind: 'image',
        bytes: draft.bytes,
      })
    }
  }

  /** Resolve selection (falling back to default builtin managed source when unset) and declared capabilities. */
  const readModelEndpointFacts = async (includeModelDetails = false) => {
    const selection = await models.selection.read()
    const sourceId = selection?.sourceId ?? 'builtin'
    const facts = await models.catalog.get(sourceId)
    if (selection === null && !facts) return null
    const managed = isManagedModelSource(selection === null ? null : { sourceId }, facts)
    const model = selection?.model ?? facts?.defaults.model ?? ''
    const baseUrl = managed ? deriveInferenceBaseUrl(input.baseUrl) : (selection?.baseUrl ?? facts?.defaults.baseUrl ?? '')
    const directory = managed && includeModelDetails ? await readManagedModelDirectory() : undefined
    const details = model !== '' ? directory?.modelDetails?.get(model) : undefined
    return {
      sourceId,
      baseUrl,
      protocol: facts?.protocol === 'anthropic' ? 'anthropic' as const : 'openai' as const,
      auth: facts?.auth === 'x-api-key' ? 'x-api-key' as const : 'bearer' as const,
      vision: managed
        ? details?.supportsImageInput
        : facts?.capabilities.vision === true,
      ...(details?.reasoning === undefined ? {} : { reasoningControl: details.reasoning }),
      model,
      managed,
      selected: selection !== null,
    }
  }
  const readResponsesImageCapability = async (): Promise<boolean> => {
    const facts = await readModelEndpointFacts(true)
    return facts !== null && supportsResponsesImages(facts)
  }

  /** 当前生效的模型端点（来源 / 协议 / 鉴权 / Key / 模型名）：聊天与自动标题共用 */
  const resolveModelEndpoint = async (includeModelDetails = false) => {
    const testProfile = input.platform === 'web' ? readTestGatewayProfile(input.baseUrl) : undefined
    if (testProfile) {
      chatRequestPreferences.set({ model: testProfile.model })
      return {
        id: 'test-gateway', baseUrl: input.baseUrl, protocol: 'openai' as const,
        auth: 'bearer' as const, vision: false, apiKey: 'test-gateway-proxy', managed: false,
        model: testProfile.model, providerKind: 'openai' as const,
      }
    }
    const selection = await readModelEndpointFacts(includeModelDetails)
    if (selection !== null && selection.selected) {
      // 只有托管来源才去读（并顺带触发领取）账号的托管 Key。自填来源在这里**连读口都不碰**：
      // 一旦调用 `readModelApiKey()`，空槽就会引发一次 `/api/v1/keys`（见 `ensureManagedKeyBootstrap`），
      // 而那些来源本来只用自己凭证槽里的 Key。
      const { managed, baseUrl, protocol, auth, vision } = selection
      const managedKey = managed ? await readModelApiKey() : null
      const cred = managed ? null : await models.credentials.read(selection.sourceId)
      // 同步缓存给 `plan.model.current()` 用（它是同步端口，读不了异步的 selection）
      chatRequestPreferences.set({ model: selection.model.trim() === '' ? null : selection.model })
      return {
        id: selection.sourceId,
        baseUrl,
        protocol,
        auth,
        vision,
        ...(selection.reasoningControl === undefined ? {} : { reasoningControl: selection.reasoningControl }),
        // 托管来源（目录里 locked：builtin / ours）只认账号的托管 Key，不读凭证槽：
        // 槽里可能残留别的来源写的 Key（串号）；其余来源用自己槽里的 Key。均不回落到登录 JWT。
        apiKey: managed ? managedKey : cred,
        managed,
        // 请求体里的 model 跟随模型页的选择；空串 = 没选，交给默认
        model: selection.model,
        // 渠道档位决定请求体形状（思考/搜索字段）：官方 DeepSeek 与 deepseek 源走 deepseek 档，
        // 内置与自有后端（builtin / ours）走 ours 档，其余按协议归 anthropic / openai
        providerKind:
          selection.sourceId === 'deepseek-official' || selection.sourceId === 'deepseek'
            ? ('deepseek' as const)
            : selection.sourceId === 'builtin' || selection.sourceId === 'ours'
              ? ('ours' as const)
              : protocol === 'anthropic'
                ? ('anthropic' as const)
                : ('openai' as const),
      }
    }
    chatRequestPreferences.set({ model: null })
    // 没选来源 = 走 `input.baseUrl` 的内置网关，那是托管服务本身，托管 Key 是它唯一凭证，
    // 所以这里（也只有这里）允许领取；`ensureManagedKeyBootstrap` 内部仍会按同一口径复核一次。
    const managedKey = await readModelApiKey()
    return {
      id: undefined,
      model: undefined,
      baseUrl: input.baseUrl,
      protocol: 'openai' as const,
      auth: 'bearer' as const,
      ...(selection?.vision === undefined ? {} : { vision: selection.vision }),
      ...(selection?.reasoningControl === undefined ? {} : { reasoningControl: selection.reasoningControl }),
      apiKey: managedKey,
      managed: true,
    }
  }

  // ═══════════════════ 上下文压缩（M6）：纪元库 + 双轨调度 + 落盘 ═══════════════════

  /**
   * V1 装配级开关（唯一真源 = `@jingluo/contracts/contextMode` 的缺省值，经 `./contextMode` 现读）。
   *
   * 为什么先打一行日志再装配：V1 与 V2 的行为差异是**结构性**的（一个不建派生库、不发请求，
   * 一个全都装），排障时第一件要确认的事就是「这台机器跑的是哪一档」。日志里写死键名
   * `context.enhancement.mode`，logcat / 控制台按它 grep 一条就够，不必去翻装配代码。
   */
  const contextEnhancementMode = readContextEnhancementMode()
  const windowOnly = contextEnhancementMode === 'window-only'
  console.info(`[context] context.enhancement.mode = ${contextEnhancementMode}`)

  const compactionAnchors = createCompactionAnchorTable()
  /**
   * V1 热态增量同步的句柄 tracker：句柄与 `(scopeId, sessionId)` 绑定，**只在内存**。
   * 切号时全清（见 `syncCompactionScope` / `onScopeLost`）：旧账号的句柄绝不能被新账号拿去用 ——
   * 网关按租户隔离会回 409，但本地先清，不靠对端兜底。
   */
  const contextSyncTracker: ContextSyncTracker = createContextSyncTracker({
    hash: (text) => sha256Hex(utf8ToBytes(text)),
    nowMs,
  })
  const compactionRounds = createCompactionRoundTable()
  /** 调度器晚绑定：句柄的「现读 scope ≠ 绑定 scope」回调要撤它，而它自己创建时又要看本层状态 */
  let compactionDepsRef: MobileCompactionDeps | null = null

  const compactionStoreHandle = createScopedCompactionStore({
    driver,
    readScopeId,
    // V1：window-only 下不建 SQLite 派生库实例（零纪元只读口顶上），其余照旧
    windowOnly,
    log: compactionLog,
    onScopeLost: (reason) => {
      // 现读 scope 与绑定 scope 不一致 = 已经切号：先撤在途（旧账号的压缩请求此刻就该 abort，
      // 否则它会带着旧 scope 的原文去写新账号的库），再清掉与 scope 绑定的内存表
      compactionDepsRef?.cancelAll(reason)
      compactionAnchors.clear()
      compactionRounds.clear()
      contextSyncTracker.clearAll()
    },
  })

  /**
   * 切号即撤（M6 接线点 5 的落点）。顺序纪律交给 `accountScopeGuard.swapDerivedScope`
   * （取消在途 → 关旧句柄 → 开新句柄 → 清内存表），因为它与 `onAccountSwitch` 的四步是同一套语义。
   *
   * 为什么失败要冒出去（fail-closed）：派生句柄开不出来时若「记一笔继续」，就会留下
   * 「账号已切、纪元库还挂在旧 scope」的半切现场 —— 下一次读纪元会抛 `cross-scope`，
   * 下一次写盘会把别人的摘要写进错的账号。宁可让这次登录 / 切号失败（`rollback: incomplete`，
   * 不可重试掩盖），也不制造这种事后无法从数据里看出来的状态。
   */
  const syncCompactionScope = (reason: string): void => {
    const to = readScopeId()
    const from = compactionStoreHandle.boundScope
    if (from === to) {
      return
    }
    swapDerivedScope(
      {
        cancel: (why) => {
          compactionDepsRef?.cancelAll(why)
        },
        close: () => {
          compactionStoreHandle.close()
        },
        open: (scopeId) => {
          compactionStoreHandle.open(scopeId)
        },
        clearMemory: () => {
          compactionAnchors.clear()
          compactionRounds.clear()
          contextSyncTracker.clearAll()
        },
      },
      { from, to, reason },
    )
    compactionLog('compaction.scope.swapped', { from, to, reason })
  }

  /**
   * 把一次压缩结果落成 `CompactionEpoch`（M6 接线点 3 的「落盘先于引用」）。
   *
   * 三条判断都在这里做死：
   *   1. **`bisected === true` 绝不落盘**：413 二分后的合并产物只覆盖被冻结段的**一半**
   *      （两半各自单发、摘要合并），冻成纪元等于把后半段信息丢掉，下一轮还会把残缺摘要
   *      当成完整上下文挂上去。它只当降级参考，记一笔日志就结束。
   *   2. **版本不符绝不落盘**：`selectEpochs` 会按当前 `schemaVersion` / `algorithmVersion`
   *      逐条校验，写进去也是一枚永远选不中的行（还占着「同起点」的位置去撞 `overlap`）。
   *   3. **`epochId` 由幂等键决定**：同一分段的后台重试 / 同步兜底会算出同一个键，
   *      于是 `INSERT OR REPLACE` 是幂等重建而不是新增一代（两枚同区间纪元会让
   *      `selectEpochs` 判 `overlap`、双双不挂载）。
   */
  const persistCompactionEpoch = async (event: {
    readonly input: CompactionExecuteInput
    readonly result: CompactionCompactedResult
  }): Promise<void> => {
    const { input, result } = event
    if (result.bisected === true) {
      compactionLog('compaction.epoch.skipped-bisected', {
        sessionId: input.sessionId,
        idempotencyKey: input.idempotencyKey,
      })
      return
    }
    if (
      result.schemaVersion !== COMPACTION_SCHEMA_VERSION ||
      result.algorithmVersion !== COMPACTION_ALGORITHM_VERSION
    ) {
      compactionLog('compaction.epoch.skipped-version', {
        sessionId: input.sessionId,
        schemaVersion: result.schemaVersion,
        algorithmVersion: result.algorithmVersion,
        supportedSchemaVersion: COMPACTION_SCHEMA_VERSION,
        supportedAlgorithmVersion: COMPACTION_ALGORITHM_VERSION,
      })
      return
    }
    const coveredTurnIds = input.turns.map((turn) => turn.turnId)
    const startMessageId = coveredTurnIds[0]
    const endMessageId = coveredTurnIds[coveredTurnIds.length - 1]
    if (startMessageId === undefined || endMessageId === undefined) {
      compactionLog('compaction.epoch.skipped-empty', { sessionId: input.sessionId })
      return
    }
    const epoch: CompactionEpoch = {
      epochId: `epc-${input.idempotencyKey}`,
      scopeId: input.scopeId,
      sessionId: input.sessionId,
      // 与 `selectEpochs` 的校验同口径：`sha256(coveredTurnIds.join(NUL))`
      branchPathHash: input.branchPathHash,
      coveredTurnIds,
      startMessageId,
      endMessageId,
      level: 1,
      algorithmVersion: result.algorithmVersion,
      summary: result.summary,
      renderedBlock: result.renderedBlock,
      // 本地估算缺省时用服务端的权威计数（两者不是一回事，见契约 `CompactionMetrics`）
      sourceTokensEst: result.metrics.sourceTokensEst ?? result.metrics.inputTokens,
      compressedTokensEst: result.metrics.compressedTokensEst ?? result.metrics.outputTokens,
      status: 'ready',
      createdAt: nowMs(),
      schemaVersion: result.schemaVersion,
    }
    // 写失败就抛：调用方（`compactionDeps` 的结果旁路）会记成失败，绝不把「没写进去」当成功。
    // 这里**不**吞异常，因为下一轮装配会去读库 —— 没写进去就等于这段历史没被压缩，必须显性可见。
    await compactionStoreHandle.current('persistCompactionEpoch').saveEpoch(epoch)
    compactionLog('compaction.epoch.persisted', {
      sessionId: input.sessionId,
      epochId: epoch.epochId,
      covered: coveredTurnIds.length,
      sourceTokensEst: epoch.sourceTokensEst,
      compressedTokensEst: epoch.compressedTokensEst,
    })
  }

  /**
   * V1：**仍然装配调度器**，但 `window-only` 下它是一份「全短路」的端口（`kind: 'disabled'`，
   * `afterSettle` / `beforeSend` 立即返回 `port-disabled`）。为什么不干脆不装配：
   * 上层（切号事务、删会话、用例）会**无条件**调 `cancelAll()` / `whenIdle()` / `inFlight`，
   * 少一个对象就是运行期 TypeError；而且「端口存在但被关掉」比「端口不存在」更容易在诊断里读懂。
   * 端点配置没注入时依旧是 `undefined`（本平台压根不接压缩），两条口径不要混。
   */
  const compactionDeps: MobileCompactionDeps | undefined =
    input.compactionEndpoints === undefined
      ? undefined
      : createMobileCompactionDeps({
          network: input.network,
          endpoints: input.compactionEndpoints,
          // 模型来源与聊天同一口径：有账号会话 = 官方账户（走自有后端压缩）；
          // 未登录没有官方压缩凭证；生产不接 BYOK 旧协议压缩。
          modelSource: () => (accounts.readAccessToken() === null ? 'byok' : 'official'),
          readAccessToken: () => accounts.readAccessToken(),
          nowMs,
          log: compactionLog,
          // 结果旁路：`compactionDeps` 会在把结果交回调用方**之前** await 它，
          // 所以「同步兜底压完 → 本轮装配读到新纪元」这条链不需要额外等待
          onCompacted: persistCompactionEpoch,
        })

  if (compactionDeps === undefined) {
    // 不是故障：没注入 `contextCompaction` 端点配置就是本平台没开压缩能力。
    // 如实说清楚，免得下一个人以为「压了半天没效果」是逻辑 bug。
    console.warn(
      '[compaction] 未注入 contextCompaction 端点配置 ⇒ 不接上下文压缩（纪元库仍可读写，只是不会产生新纪元）',
    )
  }
  compactionDepsRef = compactionDeps ?? null

  const compactionWiring: MobileChatCompactionWiring | undefined =
    compactionDeps === undefined
      ? undefined
      : {
          deps: compactionDeps,
          // 取值器（不是实例）：纪元库与 scope 一对一绑定，切号必须换实例
          store: () => compactionStoreHandle.current('chat.assemble'),
          readScopeId,
          // 分支路径哈希只在这里造一次：`sha256(coveredTurnIds.join(NUL))`，与纪元落盘的
          // `branchPathHash` 同一函数 —— 两处各算一遍就会在换行/分隔符上漂移。
          // 用同步的 `sha256Hex`（标准 SHA-256 纯 TS 实现）而不是 `hashBytes`：内核的
          // `ContextHashFn` 要求**同步纯函数**（装配是同步的），而 `hashBytes` 是异步端口
          // （它优先走 WebCrypto 的 `subtle.digest`，某些宿主上还不可用）。
          hasher: createBranchPathHasher((text) => sha256Hex(utf8ToBytes(text))),
          anchors: compactionAnchors,
          rounds: compactionRounds,
          locale: 'zh-CN',
          mode: 'general',
          log: compactionLog,
        }

  /**
   * 删会话时清该会话的 B 类派生（M6 接线点 5 的后半）。
   *
   * SQLite 侧的 `session_compactions.session_id` 带 `ON DELETE CASCADE`，A 类删会话时派生行本来
   * 就会跟着归零；**IndexedDB 侧没有外键级联**，不显式调 `dropBySession` 就会留下孤儿纪元
   * （下一次同 id 会话回来时会挂上上一辈的摘要）。所以两条链路统一显式调用，并拿到删除条数进诊断。
   */
  const dropCompactionDerived = async (sessionId: string): Promise<number> => {
    // V1（window-only）下 `current()` 给的是零纪元只读口：`dropBySession` 返回 0，
    // 但锚点 / 轮次表照样按 scope 清 —— 那是**窗口策略**的状态，不是压缩策略的。
    const scopeId = readScopeId()
    const dropped = await compactionStoreHandle.current('dropBySession').dropBySession(scopeId, sessionId)
    compactionRounds.drop(scopeId, sessionId)
    // 该会话的增量同步句柄一并作废：同 id 会话回来时不许沿用上一辈的服务端缓存
    contextSyncTracker.invalidate({ scopeId, sessionId })
    continuationSessions.delete(sessionId)
    void continuationAnchorStore.remove(sessionId)
    compactionLog('compaction.derived.dropped', { sessionId, dropped })
    return dropped
  }

  /**
   * 仅官方托管 Responses 使用续接；每轮组包、发送与结算使用同一身份快照。
   */
  const readCustomPromptForChat = resolveCustomPromptReader()
  type ContinuationSession = {
    identity: string
    persistIdentity: string
    // Only for in-memory equality on token rotation; never part of a key or diagnostic.
    apiKey: string
    sdk: ResponsesContinuationSdk
    head: readonly string[]
    branch: string | undefined
    generation: number
    /** 分支级上下文版本号：同一分支正常追加/重命名/重试必须恒定，严禁随 generation 每轮递增。 */
    contextVersion: number
  }
  const persistedContinuationStorePlaceholder = createPersistedContinuationAnchorStore({
    read: (key) => settings.store.read(key),
    write: (key, value) => settings.store.write(key, value),
    now: () => clock.now(),
  })
  const continuationAnchorStore = persistedContinuationStorePlaceholder
  const readUsageAccountScope = (): string => accounts.readAccountId() ?? readScopeId()
  const persistedRecordedUsageStore = createPersistedRecordedUsageStore({
    read: (key) => settings.store.read(key),
    write: (key, value) => settings.store.write(key, value),
    now: () => clock.now(),
  })
  const resolveManagedUsageReceipt = async (query: {
    readonly clientRequestId?: string
    readonly requestId?: string
    readonly baseUrl: string
    readonly model: string
    readonly replyStatus?: string
    readonly streamUsage?: RoundCompletionUsageContext['streamUsage']
    readonly apiKeyOverride?: string
    readonly verifyScope: () => boolean
  }): Promise<RecordedUsage | null> => {
    const activeKey = query.apiKeyOverride ?? (await readModelApiKey())
    if (!query.verifyScope()) return null
    const cleanId = query.clientRequestId?.trim() ?? ''
    if (cleanId !== '' && activeKey && activeKey.trim() !== '') {
      const fetchUsage = createResponsesFetch({
        network: input.network,
        readAuthorization: () => (query.verifyScope() ? activeKey : null),
      })
      const usageBase = query.baseUrl.endsWith('/v1') ? query.baseUrl : `${query.baseUrl}/v1`
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 8_000)
      try {
        const receipt = await fetchRecordedUsage(
          (path) =>
            fetchUsage(`${usageBase}${path}`, {
              method: 'GET',
              body: '',
              headers: { accept: 'application/json' },
              signal: controller.signal,
            }),
          cleanId,
          query.verifyScope,
          undefined,
          'CNY',
          {
            requestId: query.requestId ?? `client:${cleanId}`,
            ...(query.replyStatus === undefined ? {} : { replyStatus: query.replyStatus }),
            ...(query.streamUsage === undefined ? {} : { streamUsage: query.streamUsage }),
          },
        )
        if (receipt) return receipt
      } catch {
        // 账单接口查询失败时继续回退到模型目录基础费率估算
      } finally {
        clearTimeout(timer)
      }
    }
    if (!query.verifyScope()) return null
    const directory = await readManagedModelDirectory()
    if (!query.verifyScope()) return null
    const pricing = directory.modelDetails?.get(query.model)?.pricing
    if (pricing?.unit !== 'per_1m_tokens') return null
    const currency = normalizeUsageCurrency(pricing.currency ?? 'CNY')
    if (currency === null) return null
    const rates = [pricing.input, pricing.output, pricing.cacheRead, pricing.cacheWrite].map((value) =>
      value == null ? null : String(value),
    )
    if (rates.every((rate) => rate === null)) return null
    return {
      catalogEstimate: true,
      currency,
      tokenCost: null,
      totalCost: null,
      actualCost: null,
      costs: [],
      billingTokens: [],
      tokens: [],
      rates,
    }
  }
  const recordedUsage = createRecordedUsageRegistry({
    persistence: {
      store: persistedRecordedUsageStore,
      currentAccountScope: readUsageAccountScope,
      currentEpoch: () => accounts.service.getSnapshot().epoch,
      resolvePersisted: (record: PersistedRecordedUsageRecord) =>
        resolveManagedUsageReceipt({
          baseUrl: record.baseUrl,
          model: record.model,
          ...(record.clientRequestId === undefined ? {} : { clientRequestId: record.clientRequestId }),
          ...(record.requestId === undefined ? {} : { requestId: record.requestId }),
          ...(record.replyStatus === undefined ? {} : { replyStatus: record.replyStatus }),
          ...(record.streamUsage === undefined ? {} : { streamUsage: record.streamUsage }),
          verifyScope: () => readUsageAccountScope() === record.accountScope,
        }),
    },
  })
  const continuationSessions = new Map<string, ContinuationSession>()
  const normalizeResponsesBase = (base: string): string => base.trim().replace(/\/+$/, '')
  const CHAT_COMPLETIONS_BASES_KEY = 'jingluo.models.chatCompletionsBases.v1'
  const chatCompletionsBases = new Set<string>()
  let chatCompletionsBasesHydrated = false
  const hydrateChatCompletionsBases = async (): Promise<void> => {
    if (chatCompletionsBasesHydrated) return
    chatCompletionsBasesHydrated = true
    try {
      const raw = await settings.store.read(CHAT_COMPLETIONS_BASES_KEY)
      if (!raw) return
      const parsed: unknown = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim() !== '') {
            chatCompletionsBases.add(normalizeResponsesBase(item))
          }
        }
      }
    } catch {
      // 损坏或不可读缓存不影响在线对话与实时回退
    }
  }
  const isChatCompletionsPreferred = async (targetBase: string): Promise<boolean> => {
    await hydrateChatCompletionsBases()
    return chatCompletionsBases.has(normalizeResponsesBase(targetBase))
  }
  const markChatCompletionsPreferred = async (targetBase: string): Promise<void> => {
    await hydrateChatCompletionsBases()
    const normalized = normalizeResponsesBase(targetBase)
    if (normalized === '') return
    chatCompletionsBases.delete(normalized)
    chatCompletionsBases.add(normalized)
    while (chatCompletionsBases.size > 64) {
      const oldest = chatCompletionsBases.values().next().value
      if (oldest === undefined) break
      chatCompletionsBases.delete(oldest)
    }
    await settings.store.write(CHAT_COMPLETIONS_BASES_KEY, JSON.stringify([...chatCompletionsBases])).catch(() => undefined)
  }
  const chat = createProductionChatDeps({
    store: sessionStore,
    clock,
    ids,
    ...(compactionWiring === undefined ? {} : { compaction: compactionWiring }),
    log: compactionLog,
    responses: (readSessionId) => ({
      subscribeForeground: createHostSchedulerLifecycle(input.adapters.lifecycle).onActive,
      diagnostic: (event, detail) => {
        if (event !== 'round-timing') return
        const meta = safeResponsesRoundTiming(detail)
        if (meta !== undefined) logBuffer.record({ kind: 'chat_send', msg: 'Responses round timing', meta })
      },
      prepare: async (request, signal) => {
        const controls = getPrepareControls(signal)
        const scope = readScopeId()
        const account = accounts.readAccountId()
        const epoch = accounts.service.getSnapshot().epoch
        const sameAccount = () => readScopeId() === scope && accounts.readAccountId() === account &&
          accounts.service.getSnapshot().epoch === epoch
        const hasFiles = Boolean(request.context.question.files?.length || request.context.history.some(
          (message) => message.role === 'user' && message.files?.length,
        ))
        const endpoint = await resolveModelEndpoint(hasFiles || request.switches.reasoning === 'on' || request.switches.reasoning === 'off')
        if (signal.aborted) throw new Error('Responses request aborted')
        const isOfficialDeepSeek = endpoint.id === 'deepseek-official' || endpoint.id === 'deepseek'
        if (endpoint.protocol !== 'openai' && endpoint.protocol !== 'anthropic') throw new Error('responses-endpoint-unsupported')
        const baseUrl = normalizeResponsesBase(endpoint.baseUrl)
        let url: URL
        try {
          url = new URL(baseUrl)
        } catch {
          throw new Error('responses-endpoint-unavailable')
        }
        if (
          (url.protocol !== 'https:' && url.protocol !== 'http:') ||
          url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== ''
        ) {
          throw new Error('responses-endpoint-unavailable')
        }
        if (!endpoint.apiKey?.trim()) throw noApiKeyError(input.translate)
        // 底层兜底拦截（覆盖发送 / 重新生成 / 编辑重发 / 继续生成）：托管模型若已从服务端 /v1/models 下架则直接关闭调用
        if (endpoint.managed === true) {
          const targetModel = (endpoint.model ?? '').trim() || DEFAULT_CHAT_MODEL
          const liveDirectory = await readManagedModelDirectory({ maxAgeMs: 5_000 }).catch(() => undefined)
          if (signal.aborted) throw new Error('Responses request aborted')
          if (liveDirectory?.status === 'ready' && !liveDirectory.options.includes(targetModel)) {
            throw Object.assign(
              new Error(
                liveDirectory.options.length === 0
                  ? '当前暂无可用模型，请稍后再试。'
                  : '当前模型已下架或不可用，请选择其他模型后重试。',
              ),
              {
                kind: 'http' as const,
                status: 404 as const,
                upstreamCode: 'model_not_found' as const,
              },
            )
          }
        }
        const readPerSessionCustomPrompt = async (targetSessionId: string | null): Promise<string> => {
          // 按轮次所属 sessionId 直接读设置表，避免异步 prepare 期间切会话导致全局单例串台（INV-04）。
          if (targetSessionId !== null && targetSessionId.trim() !== '') {
            const spec = sessionPromptSpec(targetSessionId)
            const raw = await settings.store.read(spec.key).catch(() => null)
            if (raw !== null) {
              const decoded = spec.codec.decode(raw)
              if (decoded.ok) return decoded.value
            }
            // 新对话首轮（尚无历史消息）允许回落到待落库内存提示词；已有会话读空即为无提示词。
            if (request.context.history.length > 0) return ''
          }
          return readCustomPromptForChat()
        }
        const casUploadBase = normalizeCasUploadBase(input.baseUrl || consumeCfg.baseUrl)
        const casScope = casPartitionScope(account ?? scope, casUploadBase)
        if (endpoint.managed === true) {
          await persistedCasCache.hydrate()
        }
        const uploadCasForManagedEndpoint =
          endpoint.managed === true &&
          typeof input.network?.fetchJson === 'function' &&
          (casUploadBase.startsWith('https://') || casUploadBase.startsWith('http://'))
            ? async (casInput: {
                readonly sha256: string
                readonly mimeType: string
                readonly size: number
                readonly bytes: Uint8Array
                readonly kind: 'image' | 'document'
              }): Promise<UploadAttachmentCasResult | null> => {
                const uploaded = await casUploader.upload(casUploadBase, casInput, {
                  signal,
                  verifySameAccount: sameAccount,
                  auth: { apiKey: endpoint.apiKey, authHeader: endpoint.auth },
                })
                if (uploaded === null) {
                  compactionLog('responses.attachment_cas.fallback', {
                    kind: casInput.kind,
                    size: casInput.size,
                  })
                }
                return uploaded
              }
            : undefined
        const { full: payload, deltaLength } = await createResponsesRoundPayload({
          attachments: attachments.port,
          readCustomPrompt: readPerSessionCustomPrompt,
          readSessionId,
          resolveEndpoint: async () => endpoint,
          ...(compactionWiring === undefined ? {} : { compaction: compactionWiring }),
          accountScope: casScope,
          casCache: persistedCasCache,
          now: nowMs,
          ...(controls === undefined ? {} : { onUploadStage: controls.onStage, onUploadProgress: controls.onProgress }),
          ...(uploadCasForManagedEndpoint === undefined ? {} : { uploadCas: uploadCasForManagedEndpoint }),
          log: compactionLog,
        })(request)
        // A cancelled preparation must not mutate the live continuation generation.
        if (signal.aborted) throw new Error('Responses request aborted')
        const testProfile = endpoint.id === 'test-gateway' ? readTestGatewayProfile(input.baseUrl) : undefined
        const testProtocol = testProfile?.protocol
        if (testProtocol !== undefined) {
          return {
            gateway: createTestGatewayProtocol(baseUrl, testProtocol),
            request: payload,
            diagnosticMeta: {
              channel: endpoint.managed === true ? 'builtin' : 'third-party',
              managedBilling: endpoint.managed === true,
              model: payload.model,
              ...(request.context.replyId === undefined ? {} : { replyId: request.context.replyId }),
            },
          }
        }
        const currentEndpoint = async () => {
          const current = await resolveModelEndpoint()
          if (!sameAccount() || current.id !== endpoint.id || current.managed !== endpoint.managed ||
            normalizeResponsesBase(current.baseUrl) !== baseUrl || current.auth !== endpoint.auth ||
            current.protocol !== endpoint.protocol || current.model !== endpoint.model || current.apiKey !== endpoint.apiKey) {
            throw new Error('responses-endpoint-changed')
          }
          if (!current.apiKey?.trim()) throw noApiKeyError(input.translate)
          return current.apiKey
        }
        const { sessionId, replyId, history, question, prefix } = request.context
        const isOfficial = isBuiltinResponsesContinuationRoute(
          endpoint, url, input.platform === 'web' && input.builtinResponsesProxy?.origin === input.baseUrl
            ? input.builtinResponsesProxy
            : undefined,
        )
        const configuredContinuationModels: string | undefined = process.env.EXPO_PUBLIC_BUILTIN_RESPONSES_CONTINUATION_MODELS
        const modelAllowedByContinuation = configuredContinuationModels === undefined
          ? payload.model.trim() !== ''
          : configuredContinuationModels.split(',').some((model) => model.trim() === payload.model)
        const supportsOfficialContinuation = isOfficial && endpoint.model === payload.model &&
          payload.model !== '' && modelAllowedByContinuation
        const testContinuation = typeof __DEV__ !== 'undefined' && __DEV__ &&
          input.platform === 'web' && endpoint.id === 'test-gateway' &&
          testProfile !== undefined && testProfile.protocol === undefined && url.origin === input.baseUrl &&
          isResponsesRouteBase(url) && process.env.EXPO_PUBLIC_JINGLUO_TEST_GATEWAY_CONTINUATION === '1'
        const continuationAccount = account ?? (testContinuation ? `test-gateway:${scope}` : undefined)
        let active: ContinuationSession | undefined
        if (continuationAccount && sessionId && replyId && (supportsOfficialContinuation || testContinuation) && sameAccount()) {
          const identity = JSON.stringify([scope, continuationAccount, epoch, endpoint.id, baseUrl, endpoint.auth, payload.model, payload.reasoning])
          const persistIdentity = JSON.stringify([scope, continuationAccount, endpoint.id, baseUrl, endpoint.auth, payload.model, payload.reasoning])
          active = continuationSessions.get(sessionId)
          if (active?.identity !== identity || active.apiKey !== endpoint.apiKey) {
            const sdk = new ResponsesContinuationSdk({ enabled: true })
            const savedAnchor = await continuationAnchorStore.read(sessionId)
            if (
              savedAnchor !== undefined &&
              savedAnchor.persistIdentity === persistIdentity &&
              sdk.hydrate(savedAnchor.key, savedAnchor.point, { now: clock.now() })
            ) {
              active = {
                identity,
                persistIdentity,
                apiKey: endpoint.apiKey,
                sdk,
                head: savedAnchor.head,
                branch: savedAnchor.branch,
                generation: 0,
                contextVersion: savedAnchor.contextVersion,
              }
            } else {
              active = {
                identity,
                persistIdentity,
                apiKey: endpoint.apiKey,
                sdk,
                head: [],
                branch: undefined,
                generation: 0,
                contextVersion: 1,
              }
            }
          }
          continuationSessions.delete(sessionId)
          continuationSessions.set(sessionId, active)
          if (continuationSessions.size > 64) {
            const oldest = continuationSessions.keys().next().value
            if (oldest !== undefined) continuationSessions.delete(oldest)
          }
        } else if (sessionId) continuationSessions.delete(sessionId)
        const endpointProviderKind =
          (endpoint as { readonly providerKind?: 'anthropic' | 'deepseek' | 'openai' | 'ours' }).providerKind
        const isBuiltinBillingEndpoint =
          endpointProviderKind === 'ours' || endpoint.managed === true || request.providerKind === 'ours'
        const resolvedProviderKind = endpointProviderKind ?? (endpoint.managed === true ? 'ours' : undefined)
        const roundTurnId =
          typeof request.billingRoundId === 'string' && request.billingRoundId.trim() !== ''
            ? `${request.billingRoundId.trim()}:${request.attempt ?? 1}`
            : active !== undefined
              ? ids.next()
              : undefined
        let latestOutboundClientRequestId: string | undefined
        const rawResponsesFetch = createResponsesFetch({
          network: input.network,
          readAuthorization: currentEndpoint,
          onBodyCadence: (summary) => logStreamCadence('response-bytes', summary),
          authHeader: endpoint.auth,
          feature: 'chat',
          ...(resolvedProviderKind === undefined ? {} : { providerKind: resolvedProviderKind }),
          ...(isBuiltinBillingEndpoint
            ? {
                compressBody: true,
                createClientRequestId: () => ids.next(),
                onOutboundClientRequestId: (cid) => { latestOutboundClientRequestId = cid },
                ...(request.billingRoundId === undefined ? {} : { billingRoundId: request.billingRoundId }),
                ...(request.attempt === undefined ? {} : { attempt: request.attempt }),
              }
            : {}),
        })
        const responsesFetch =
          endpoint.managed === true
            ? wrapFetchWithCasMissRecovery(rawResponsesFetch, {
                accountScope: casScope,
                casCache: persistedCasCache,
                now: nowMs,
                ...(uploadCasForManagedEndpoint === undefined ? {} : { uploadCas: uploadCasForManagedEndpoint }),
                imageReader: {
                  readMeta: attachments.port.readMeta,
                  readOriginal: attachments.port.readOriginal,
                },
                onRecoveryDiagnostic: (detail) => {
                  compactionLog('responses.attachment_cas.recovery', detail)
                },
              })
            : rawResponsesFetch
        const responsesGateway = new ResponsesGateway({
          baseUrl,
          ...(active === undefined ? {} : { sdk: active.sdk }),
          fetchImpl: responsesFetch,
          stream: true,
        })
        const queryManagedUsage = (id: string | undefined, context?: RoundCompletionUsageContext) => {
          if (!replyId) return
          const accountScope = readUsageAccountScope()
          if (sameAccount()) {
            void persistedRecordedUsageStore.saveDescriptor(replyId, {
              accountScope,
              baseUrl,
              model: payload.model,
              ...(id === undefined || id.trim() === '' ? {} : { clientRequestId: id }),
              ...(context?.requestId === undefined ? {} : { requestId: context.requestId }),
              ...(context?.replyStatus === undefined ? {} : { replyStatus: context.replyStatus }),
              ...(context?.streamUsage === undefined ? {} : { streamUsage: context.streamUsage }),
              updatedAt: nowMs(),
            })
          }
          recordedUsage.register(replyId, sameAccount, async () => {
            const receipt = await resolveManagedUsageReceipt({
              ...(id === undefined ? {} : { clientRequestId: id }),
              ...(context?.requestId === undefined ? {} : { requestId: context.requestId }),
              baseUrl,
              model: payload.model,
              ...(context?.replyStatus === undefined ? {} : { replyStatus: context.replyStatus }),
              ...(context?.streamUsage === undefined ? {} : { streamUsage: context.streamUsage }),
              ...(endpoint.apiKey ? { apiKeyOverride: endpoint.apiKey } : {}),
              verifyScope: sameAccount,
            })
            if (receipt !== null && receipt.catalogEstimate !== true && sameAccount()) {
              await persistedRecordedUsageStore.saveReceipt(replyId, accountScope, receipt)
            }
            return receipt
          })
          // 回合落定后后台静默预热一次回执并锁入本地存储，避免关掉 App 再看时接口已无流水
          if (id !== undefined && sameAccount()) {
            void recordedUsage.read(replyId)
          }
        }
        const onCompleted = endpoint.managed && replyId
          ? (id: string | undefined, context?: RoundCompletionUsageContext) => {
              queryManagedUsage(id, context)
            }
          : undefined
        const onSettled = endpoint.managed && replyId
          ? (id: string | undefined, context: RoundCompletionUsageContext) => {
              queryManagedUsage(id, context)
            }
          : undefined
        const onUserStop =
          endpoint.managed && typeof input.network?.fetchJson === 'function'
            ? async (stopInfo: { readonly stopReason: 'user_stop'; readonly receivedAnswerChars: number }) => {
                const clientReqId = latestOutboundClientRequestId
                const turnKey = roundTurnId ?? clientReqId
                if (!turnKey || !sameAccount()) return
                const apiKey = (await currentEndpoint().catch(() => null))?.trim() ?? ''
                if (apiKey === '') return
                const stopBase = baseUrl.endsWith('/v1') ? baseUrl : `${baseUrl}/v1`
                const stopHeaders: Record<string, string> = {
                  'Content-Type': 'application/json',
                  Accept: 'application/json',
                  ...(endpoint.auth === 'x-api-key'
                    ? { 'x-api-key': apiKey }
                    : { Authorization: `Bearer ${apiKey}` }),
                  ...(clientReqId === undefined ? {} : { 'X-Client-Request-Id': clientReqId }),
                }
                await input.network
                  .fetchJson({
                    url: `${stopBase}/jingluo/rounds/${encodeURIComponent(turnKey)}/stop`,
                    method: 'POST',
                    ...(resolvedProviderKind === undefined ? {} : { providerKind: resolvedProviderKind }),
                    feature: 'chat',
                    compressBody: false,
                    timeoutMs: 2_500,
                    ...(clientReqId === undefined ? {} : { clientRequestId: clientReqId }),
                    headers: stopHeaders,
                    body: JSON.stringify({
                      ...(roundTurnId === undefined ? {} : { turn_id: roundTurnId }),
                      ...(clientReqId === undefined ? {} : { client_request_id: clientReqId }),
                      stop_reason: stopInfo.stopReason,
                      received_answer_chars: stopInfo.receivedAnswerChars,
                    }),
                  })
                  .catch(() => undefined)
              }
            : undefined
        const diagnosticMeta = {
          channel: isBuiltinBillingEndpoint ? 'builtin' as const : resolvedProviderKind === 'deepseek' ? 'official' as const : 'third-party' as const,
          managedBilling: endpoint.managed === true,
          model: payload.model,
          ...(replyId === undefined ? {} : { replyId }),
        }
        const roundUsage = {
          ...(onCompleted === undefined ? {} : { onCompleted, ...(onSettled === undefined ? {} : { onSettled }) }),
          ...(onUserStop === undefined ? {} : { onUserStop }),
          diagnosticMeta,
        }
        const thinkingEnabled =
          request.switches.reasoning === 'on' ||
          (request.switches.reasoning !== 'off' && request.switches.thinking === true)
        if (isOfficialDeepSeek) {
          return {
            gateway: createDeepSeekOfficialGateway({
              baseUrl,
              fetchImpl: responsesFetch,
              thinking: thinkingEnabled,
              search: request.switches.search === true,
              now: () => clock.now(),
            }),
            request: payload,
            ...roundUsage,
          }
        }
        if (endpoint.protocol === 'anthropic') {
          return {
            gateway: createThirdPartyAnthropicGateway({
              baseUrl,
              fetchImpl: responsesFetch,
              thinking: thinkingEnabled,
              platform: input.platform,
              now: () => clock.now(),
            }),
            request: payload,
            ...roundUsage,
          }
        }
        const gateway =
          endpoint.managed || active !== undefined || endpoint.id === 'test-gateway'
            ? responsesGateway
            : createThirdPartyOpenAIGateway({
                baseUrl,
                primaryGateway: responsesGateway,
                chatCompletionsGateway: createOpenAIChatCompletionsGateway({
                  baseUrl,
                  fetchImpl: responsesFetch,
                  now: () => clock.now(),
                }),
                isChatCompletionsPreferred,
                markChatCompletionsPreferred,
              })
        if (active === undefined || !sessionId || !replyId || !continuationAccount) return { gateway, request: payload, ...roundUsage }
        const chain = active
        const generation = ++chain.generation
        const historyIds = history.map((message) => message.id)
        const followsHead = prefix === undefined && chain.branch !== undefined &&
          historyIds.length === chain.head.length && historyIds.every((id, i) => id === chain.head[i])
        const branch = followsHead ? chain.branch! : replyId
        // X-Jingluo-Context-Version 参与网关 ownerHash/identityHash 校验，同一分支续接必须保持恒定，不可用每轮递增的 generation。
        const contextVersion = followsHead ? chain.contextVersion : 1
        const isCurrent = async () => {
          await currentEndpoint()
          return continuationSessions.get(sessionId) === chain && chain.generation === generation && sameAccount()
        }
        const idempotencyKey = roundTurnId ?? ids.next()
        const roundKey: ContinuationKey = {
          accountId: continuationAccount,
          endpointId: baseUrl,
          sessionId,
          branchId: branch,
        }
        return { gateway: responsesGateway, request: payload, ...roundUsage, continuation: {
          gateway: responsesGateway, isCurrent,
          round: {
            key: roundKey,
            full: { ...payload, store: true },
            delta: followsHead && deltaLength > 0 ? payload.input.slice(payload.input.length - deltaLength) : [],
            semantics: { model: payload.model, instructions: payload.instructions, tools: payload.tools },
            lineage: 'continue' as const,
            contextVersion,
            idempotencyKey,
          },
          onCommitted: () => {
            chain.branch = branch
            chain.contextVersion = contextVersion
            const nextHead = [...historyIds, question.id, replyId]
            chain.head = nextHead
            const point = chain.sdk.inspect(roundKey)
            if (point !== undefined) {
              void continuationAnchorStore.save(sessionId, {
                persistIdentity: chain.persistIdentity,
                key: roundKey,
                point,
                head: nextHead,
                branch,
                contextVersion,
              })
            }
          },
        } }
      },
    }),
  })

  const rawRegistryAbort = chat.registry.abort
  const wrappedRegistry = {
    ...chat.registry,
    abort: (sessionId: string): boolean => {
      continuationSessions.delete(sessionId)
      return rawRegistryAbort(sessionId)
    },
  }
  const chatWithContinuationCleanup = {
    ...chat,
    registry: wrappedRegistry,
  }
  installBackgroundCheckpointHook(hostInput.appState, () => {
    void chatWithContinuationCleanup.registry.flushCheckpoints?.()
  })

  // 预热「当前选择的模型」同步缓存：第一轮之前 `plan.model.current()` 就能跟随模型页的选择。
  // 读失败**不许静默**：以前这里 `.catch(() => undefined)`，于是第一轮会悄悄用默认模型、
  // 用户以为用的是自己选的模型。现在经 `onDegraded` 交给壳说一句（根横幅）。
  void models.selection
    .read()
    .then((selection) => {
      if (selection !== null && selection.model.trim() !== '') {
        chatRequestPreferences.set({ model: selection.model })
      }
    })
    .catch(() => {
      input.onDegraded?.('chatModelSelectionReadFailed')
    })

  /**
   * 备份加密（P0-04）：密钥引用由装配入口注入（生产 = SecureStore 里那份引用）。
   * 没有它就不装配 —— 这个组件的默认行为**不是**写明文，而是拒绝服务并说明原因。
   */
  const backupKeyRef = input.backupKeyRef
  if (backupKeyRef === undefined) {
    throw new Error(
      '缺少备份加密密钥引用（backupKeyRef）：createMobileDataProtectionDeps 不接受「无密钥」装配。' +
        '生产入口请用 assembleFullMobileEnvironment（它从 SecureStore 读/建密钥）；拒绝静默写明文（P0-04）',
    )
  }

  /** 读真表：空表 ⇒ 空集合（是「读过且没有」），不是「没读过」。 */
  const queryRows = async (sql: string): Promise<readonly Record<string, unknown>[]> => {
    const stmt = await driver.prepare(sql)
    return (await stmt.all([])) as unknown as readonly Record<string, unknown>[]
  }

  /** 写回同一批真表（恢复侧）。 */
  const writeSql = async (
    sql: string,
    params: readonly (string | number | Uint8Array | null)[],
  ): Promise<void> => {
    const stmt = await driver.prepare(sql)
    await stmt.run(params)
  }

  const snapshotSources: MobileSnapshotSources = {
    // 附件原件：走附件仓储同一套端口（内容寻址仓 / 兼容窗口内的老列都由它决定）。
    attachments: {
      readMeta: (attachmentId) => attachments.port.readMeta(attachmentId),
      readOriginal: (attachmentId) => attachments.port.readOriginal(attachmentId),
      writeMeta: (meta) => attachments.port.writeMeta(meta),
      writeOriginal: (attachmentId, bytes) => attachments.port.writeOriginal(attachmentId, bytes),
      // 撤销「本次新增的记录」（P0-05 恢复侧，与导入侧同一闭环）：
      // 恢复失败回滚时要撤掉本次新建的附件元数据 / 原件行 —— 装配层不转发它们，
      // 回滚就必然残留（journal 卡在 applying，如实报「撤不掉」）。
      deleteMeta: (attachmentId) => attachments.port.deleteMeta(attachmentId),
      deleteOriginal: (attachmentId) => attachments.port.deleteOriginal(attachmentId),
    },
    readDrafts: () =>
      queryRows('SELECT draft_key, session_id, text, attachments, updated_at, schema_version FROM drafts'),
    readSettings: async () => ({
      rows: (await queryRows('SELECT key, value, is_default, updated_at, schema_version FROM settings')).filter(
        (row) => !isLocalRuntimeSettingsKey(String(row.key ?? '')),
      ),
    }),
    readAppAssets: async () => {
      const rows = await queryRows('SELECT key, bytes, mime_type, updated_at FROM app_assets')
      return rows.map((row) => ({
        key: String(row.key),
        mime: String(row.mime_type),
        updatedAt: Number(row.updated_at),
        ...(row.bytes instanceof Uint8Array ? { bytes: row.bytes } : {}),
      }))
    },
    readMemories: () =>
      queryRows('SELECT session_id, memory_key, content, derived_summary, updated_at FROM session_memory'),
    readSessionPrompts: async () => {
      const stmt = await driver.prepare(
        'SELECT key, value, is_default FROM settings WHERE key >= ? AND key < ?',
      )
      const rows = (await stmt.all([
        SESSION_PROMPT_KEY_PREFIX,
        SESSION_PROMPT_KEY_RANGE_END,
      ])) as unknown as readonly Record<string, unknown>[]
      const prompts: Record<string, string> = {}
      for (const row of rows) {
        if (Number(row.is_default ?? 0) !== 0) continue
        const key = String(row.key ?? '')
        if (!key.startsWith(SESSION_PROMPT_KEY_PREFIX)) continue
        const sessionId = key.slice(SESSION_PROMPT_KEY_PREFIX.length)
        if (sessionId === '') continue
        const decoded = sessionPromptSpec(sessionId).codec.decode(String(row.value ?? ''))
        if (decoded.ok && decoded.value !== '') {
          prompts[sessionId] = decoded.value
        }
      }
      return prompts
    },
  }

  const sessionPromptStore = createSqlSessionPromptStore(driver, nowMs)

  /**
   * 恢复侧的写端口（P0-03/P0-05 对称面）：把备份里的草稿 / 设置 / 素材 / 记忆写回**各自的真表**。
   * 没有它们，一份「含设置」的备份恢复时会少数据 —— 装配层缺写口就是失败关闭，不是静默丢。
   * 形状与 {@link snapshotSources} 读出来的逐字段对应（读什么写什么，不做二次解释）。
   */
  const restoreSections = {
    writeDrafts: async (drafts: readonly unknown[]): Promise<void> => {
      for (const raw of drafts) {
        const row = raw as Record<string, unknown>
        const sessionId = row.session_id
        await writeSql(
          'INSERT OR REPLACE INTO drafts (draft_key, session_id, text, attachments, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?)',
          [
            String(row.draft_key),
            sessionId === null || sessionId === undefined ? null : String(sessionId),
            String(row.text ?? ''),
            String(row.attachments ?? '[]'),
            Number(row.updated_at ?? nowMs()),
            Number(row.schema_version ?? 1),
          ],
        )
      }
    },
    writeSettings: async (settings: unknown): Promise<void> => {
      await writeSql('DELETE FROM settings WHERE key >= ? AND key < ?', [
        SESSION_PROMPT_KEY_PREFIX,
        SESSION_PROMPT_KEY_RANGE_END,
      ])
      const body = settings as { rows?: unknown } | null
      const rows = Array.isArray(body?.rows) ? (body.rows as readonly unknown[]) : []
      for (const raw of rows) {
        const row = raw as Record<string, unknown>
        const key = String(row.key ?? '')
        // 旧备份里若混有本机事务日志/备份水位键，还原时跳过，避免把实时设备状态覆写回退或与本地快照失步。
        if (isLocalRuntimeSettingsKey(key)) continue
        await writeSql(
          'INSERT OR REPLACE INTO settings (key, value, is_default, updated_at, schema_version) VALUES (?, ?, ?, ?, ?)',
          [
            key,
            String(row.value ?? ''),
            Number(row.is_default ?? 0),
            Number(row.updated_at ?? nowMs()),
            Number(row.schema_version ?? 1),
          ],
        )
      }
      notifySessionPromptsChanged()
    },
    writeSessionPrompts: async (
      prompts: Readonly<Record<string, string>>,
      targetSessionIds: readonly string[],
    ): Promise<void> => {
      const updates = new Map<string, string | null>()
      for (const sessionId of targetSessionIds) {
        updates.set(sessionId, null)
      }
      for (const [sessionId, promptText] of Object.entries(prompts)) {
        updates.set(sessionId, typeof promptText === 'string' && promptText !== '' ? promptText : null)
      }
      await sessionPromptStore.writeBatch(updates)
      notifySessionPromptsChanged()
    },
    writeAppAssets: async (
      assets: readonly { readonly key: string; readonly mime?: string; readonly updatedAt?: number; readonly bytes?: Uint8Array }[],
    ): Promise<void> => {
      for (const asset of assets) {
        await writeSql(
          'INSERT OR REPLACE INTO app_assets (key, bytes, mime_type, updated_at, schema_version) VALUES (?, ?, ?, ?, ?)',
          [
            asset.key,
            asset.bytes ?? new Uint8Array(0),
            asset.mime ?? 'application/octet-stream',
            asset.updatedAt ?? nowMs(),
            1,
          ],
        )
      }
    },
    writeMemories: async (memories: readonly unknown[]): Promise<void> => {
      for (const raw of memories) {
        const row = raw as Record<string, unknown>
        const summary = row.derived_summary
        await writeSql(
          'INSERT OR REPLACE INTO session_memory (session_id, memory_key, content, derived_summary, vector, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [
            String(row.session_id),
            String(row.memory_key),
            String(row.content ?? ''),
            summary === null || summary === undefined ? null : String(summary),
            null,
            Number(row.updated_at ?? nowMs()),
            Number(row.schema_version ?? 1),
          ],
        )
      }
    },
  }

  /**
   * 一致性读的 revision 端口（P0-05 复审）：采集前记、采集后比，变了就重采，不稳就报 stale。
   * 读的是**单调 revision**（所有核心写入共用的那一个），不是旧的 data_version + 时间戳。
   */
  const revisionPort: SnapshotRevisionPort = {
    // 判据取自 **readConsistent 的读事务**：采集与 revision 同属一代快照，
    // 不再是「事务外读一次 → 采集 → 事务外再读一次」。
    // 恢复提交期间已经处在外层 journal 写事务内，直接复用当前写事务读 revision 避免重入队列死锁。
    read: async () => {
      if (journalGate.suspended) {
        return driver.transaction(async (scope) => {
          const row = await (await scope.prepare('SELECT value FROM revision WHERE id = 1')).get([])
          return row === undefined ? '0' : String((row as Record<string, unknown>).value ?? '0')
        })
      }
      return (await revision.readConsistent(async (_scope, current) => current)).revision
    },
  }

  /**
   * 备份目录的 scope 分区视图（P0-06）：适配器只认一个 `dir` 字符串，但这层可以按**调用时**
   * 的活动 scope 把 `<dir>/<name>` 映射成 `<dir>/<scopeKey>/<name>`，读的时候再回落旧的平铺路径。
   * 暂存区 / journal / 原件仓都不在 `<dir>/` 下面，原样透传。
   */
  const backupFiles = createScopedBackupFiles({
    files: input.files,
    readScopeId,
    ...(input.nativeBackupArchive === undefined ? {} : { nativeArchive: input.nativeBackupArchive }),
  })

  /**
   * S06：原生墓碑仓。Web 的 IDB 后端只作为**旧源**参与一次迁移（只读、判重、登记与写入同事务）；
   * 恢复判定从此读 SQLite 墓碑表 —— 原生环境没有 IDB，旧读口在真机上第一条语句就炸。
   */
  const tombstoneStore = createMobileTombstoneStore({
    driver,
    now: nowMs,
    // 缺 `readTombstones` **不是**「本机没删过东西」：没有旧源可用时给一个**会抛**的旧源，
    // 让既有迁移失败分支接手 —— 迁移未完成 ⇒ 读取抛 ⇒ 恢复判定失败关闭。
    // 反过来（不传 legacy）只会让 SQLite 墓碑表读成空集，把「读不出来」静默当成「没有删除」。
    ...(input.readTombstones === undefined
      ? {
          legacy: {
            sourceId: LEGACY_TOMBSTONE_SOURCE_ID,
            read: async (): Promise<readonly unknown[]> => {
              throw new Error(
                '旧墓碑读口未注入（readTombstones）：无法判定本机删过什么，拒绝按墓碑判定恢复',
              )
            },
          },
        }
      : { legacy: { sourceId: LEGACY_TOMBSTONE_SOURCE_ID, read: input.readTombstones } }),
  })
  const tombstoneReadPort: TombstoneReadPort = createScopedTombstoneReadPort({
    backend: tombstoneStore,
    readScopeId,
  })

  const lockBackupRepository = input.platform === 'web' && typeof document !== 'undefined'
    ? async <T>(run: () => Promise<T>): Promise<T> => {
      const locks = globalThis.navigator?.locks
      if (locks === undefined) {
        throw new Error('当前浏览器不能跨标签页安全地更新本地备份，请使用支持 Web Locks 的安全上下文')
      }
      const scopeId = readScopeId()
      // 沿用即时备份的锁名。同源各 scope 共用旧备份目录，锁覆盖整个仓。
      return locks.request('jingluo:immediate-backup', () => {
        if (readScopeId() !== scopeId) throw new Error('等待备份仓期间账号已切换')
        return run()
      })
    }
    : undefined
  const withBackupRepository = lockBackupRepository ?? (<T>(run: () => Promise<T>): Promise<T> => run())

  // 先拿仓锁，再进入 SQLite 事务或备份内部队列。恢复的隐式保护点使用下方未加锁的端口。
  const dataProtectionWiring = createMobileDataProtectionDeps({
    files: backupFiles.files,
    ...(backupFiles.rename === undefined ? {} : { rename: backupFiles.rename }),
    ...(backupFiles.nativeArchive === undefined ? {} : { nativeArchive: backupFiles.nativeArchive }),
    ...(input.nativeBackupArchive === undefined
      ? {}
      : { immediateNativeArchive: () => input.nativeBackupArchive }),
    immediateStorage: (scopeId) => ({ files: input.files, dir: backupFiles.scopedDirOf(scopeId) }),
    dir: backupFiles.legacyDir,
    sessionStore,
    sha256Hex: hashBytes,
    // 引擎已由 `assembleFullMobileEnvironment` 选好（原生 / WebCrypto）：这里只取端口，
    // 不再就地 `createBackupCrypto()` —— 那会让闸门自检的引擎与实际加密的引擎各是一份。
    crypto: input.backupCrypto?.crypto ?? createBackupCrypto(),
    keyRef: backupKeyRef,
    /**
     * 墓碑（P0-07 / S06）：SQLite 原生墓碑仓 + **scope 感知**的判定口。
     *
     * 四条失败关闭都在端口实现里（`createScopedTombstoneReadPort`）：scope 判不出来、混入别的
     * 账号的记录、scope 墓碑命中（整账号已擦除）、迁移没完成 —— 一律抛，绝不折成空集。
     * 顺带修掉了旧实现的两个真实缺陷：它读的是 IDB（原生没有），且把 `session:<id>` 原样当成
     * 会话 id 去比（清单里的 doc id 是裸 id ⇒ 墓碑从来没命中过）。
     */
    tombstones: tombstoneReadPort,
    // 账号 scope：游客 → 正式用户由账号层给值；备份与恢复都按它比对归属（每次调用时现读）。
    scopeId: readScopeId,
    revision: revisionPort,
    snapshot: snapshotSources,
    restoreSections,
    now: nowMs,
  })

  const historyWriterInput: Parameters<typeof createAtomicHistoryImport>[0] = {
      ...(revision.isolatedTransaction === undefined ? {} : { transaction: revision.isolatedTransaction }),
      driver,
      hash: hashBytes,
      readScopeId,
      options: { now: nowMs, hasher: hashBytes, ...(objects === undefined ? {} : { objects }) },
      wrapSessionStore: (store, transactionDriver, scopeId, counter) => {
        const log = createOperationLog(scopeId, {
          store: createSqlOperationLogStore(transactionDriver, nowMs),
          checksum: sha256OfText,
          transaction: (run) => run(),
        })
        return createJournaledSessionStore({
          store: createScopedSessionStore({
            store, readScopeId: () => scopeId,
            ownership: createSqliteScopeOwnership({ driver: transactionDriver }), now: nowMs,
          }),
          journalFor: () => log,
          readScopeId: () => scopeId,
          readRevision: async () => Math.max(1, Math.floor(counter)),
          newOpId: () => ids.next(),
          now: nowMs,
        })
      },
  }
  const atomicImport = createAtomicHistoryImport(historyWriterInput)
  const history = createMobileHistoryDeps({
    sessionStore,
    attachmentPorts: attachments.port,
    sessionPrompts: sessionPromptStore,
    hash: hashBytes,
    files: input.files,
    scopeId: readScopeId,
    now: nowMs,
    atomicImport,
    coordinateImport: withBackupRepository,
    ...(revision.isolatedTransaction === undefined ? {} : { transactAppend: createAppendImportTransaction(historyWriterInput) }),
    snapshotBeforeImport: async () => {
      await withBackupRepository(() => dataProtectionWiring.guard(async () => {}))
      return { verified: true }
    },
  })

  /**
   * Issue #151 缺口二：日志源。原来没注入 `collectDiagnostics`，`preview` 只回 `{ runtime, collected }`，
   * 没有 `logs` 字段 ⇒ 界面「共 N 条」永远是 0，且无法分辨「采到 0 条」与「没有日志源」。
   * 这里挂一本真实的环形缓冲，并如实记一条启动事件（真事件，不是为了让数字好看而编的）。
   */
  logBuffer.record({
    kind: 'app_launch',
    msg: 'mobile shell assembled',
    meta: { platform: input.platform, ...(getAppConfig().version.version === '' ? {} : { version: getAppConfig().version.version }) },
  })
  activeLogBuffer = logBuffer
  installDiagnosticsHooksOnce(input.appState)

  const telemetrySettingsStore = createSqlSettingsStore(isolatedDriver, nowMs)
  bindTelemetryPersistence({
    read: () => telemetrySettingsStore.read(TELEMETRY_QUEUE_STORAGE_KEY),
    write: (value) => telemetrySettingsStore.write(TELEMETRY_QUEUE_STORAGE_KEY, value),
    erase: () => telemetrySettingsStore.erase(TELEMETRY_QUEUE_STORAGE_KEY),
  })
  bindTelemetryBatchReporter(async (entries, reason) => {
    const base = input.baseUrl.trim().replace(/\/+$/, '')
    if (base === '' || (!base.startsWith('https://') && !base.startsWith('http://'))) return
    if (typeof hostInput.network?.fetchJson !== 'function') return
    const packed = await compressGzipPayload(JSON.stringify({ schemaVersion: 1, reason, entries }))
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Jingluo-Telemetry-Batch': '1',
      'X-Client-Request-Id': ids.next(),
      ...(packed.compressed ? { 'Content-Encoding': 'gzip' } : {}),
    }
    const token = accounts.readAccessToken()
    if (typeof token === 'string' && token.trim() !== '') {
      headers.Authorization = `Bearer ${token.trim()}`
    }
    await hostInput.network.fetchJson({
      url: `${base}/api/v1/telemetry/batch`,
      method: 'POST',
      headers,
      body: packed.body,
      timeoutMs: 5_000,
    })
  })
  const lifecycleCap = typeof input.adapters.lifecycle?.capability === 'function'
    ? input.adapters.lifecycle.capability()
    : undefined
  if (lifecycleCap?.status !== 'blocked' && typeof input.adapters.lifecycle?.subscribe === 'function') {
    createHostSchedulerLifecycle(input.adapters.lifecycle).onInactive(() => {
      void flushOfflineTelemetry({ reason: 'background-suspend' })
    })
  }

  /**
   * Issue #153（`#151` 缺口一）：把日志缓冲补成合法 `LogSnapshot`。
   * `buildFeedbackExport` 要的是 app / device / client / logs 四段，缺任一段都不该导出。
   * 版本号取构建期注入的真源（`@jingluo/app-config`，与 `app.config.ts` 的 version / versionCode 同出根 package.json）：
   * 装配层不 import 任何 `expo-*`（启动路径不急切加载原生模块，见 `ux-no-eager-native`）。
   * 取不到按 `unknown` / 0 降级并在导出文件里可见。
   */
  const injectedVersion = getAppConfig().version
  const appVersion = injectedVersion.version === '' ? 'unknown' : injectedVersion.version
  const versionCode = injectedVersion.versionCode
  const resolvedCapabilities = platformCapabilities(input.platform, input.capabilities)
  const assembleSnapshot = async (): Promise<Record<string, unknown>> => {
    const buffered = await logBuffer.snapshot()
    const rawLogs = (buffered as { logs?: unknown }).logs
    const allLogs = Array.isArray(rawLogs) ? (rawLogs as LogEntry[]) : []
    const priorityLogs = allLogs.filter((entry) => entry.level === 'error' || entry.level === 'warn').slice(-10)
    const tailLogs = allLogs.slice(-20)
    const seenLogs = new Set<LogEntry>()
    const logs: LogEntry[] = []
    for (const entry of [...priorityLogs, ...tailLogs]) {
      if (!seenLogs.has(entry)) {
        seenLogs.add(entry)
        logs.push(entry)
      }
    }
    const trimmedLogs = logs.slice(-20)
    const baseSnapshot = (await assembleFeedbackSnapshot(
      { storage, appVersion, versionCode, buildType: 'standard' },
      trimmedLogs,
    )) as unknown as Record<string, unknown>
    const recentEvents = recentBugDiagnostics.recentSanitizedEvents(RECENT_DIAGNOSTIC_LOG_LIMIT)
    const lastFailure = getLastFailureDiagnostic()
    return {
      ...baseSnapshot,
      capabilities: resolvedCapabilities,
      ...(recentEvents.length === 0 ? {} : { recentEvents }),
      ...(lastFailure === null ? {} : { lastFailure }),
    }
  }

  const feedbackContainer = createMobileFeedbackContainerPorts({
    network: input.network,
    baseUrl: input.baseUrl,
    readAccessToken: () => accounts.readAccessToken(),
    generateClientRequestId: () => ids.next(),
    capabilities: resolvedCapabilities,
    versionCode,
    collectBaseSnapshot: assembleSnapshot,
    now: nowMs,
  })

  const feedback = {
    ...createMobileFeedbackDeps({
      network: input.network,
      baseUrl: input.baseUrl,
      collectDiagnostics: assembleSnapshot,
      now: nowMs,
      readAccessToken: () => accounts.readAccessToken(),
      generateClientRequestId: () => ids.next(),
    }),
    /** 「清空本地日志」（基准 `clearDiagnostics`）：清的就是上面那本环形缓冲，导出 / 预览 / 条数随即归零 */
    logs: { clear: async (): Promise<void> => logBuffer.clear() },
  }

  const installer: UpdateInstallerPort = input.installer ?? {
    install: async (request) => {
      const outcome = await input.adapters.appUpdate.apply({
        version: request.release.version,
        versionCode: request.release.versionCode,
        channel: request.release.buildType,
        url: request.release.file.startsWith('http')
          ? request.release.file
          : `${input.baseUrl.replace(/\/+$/, '')}/${request.release.file.replace(/^\/+/, '')}`,
        sha256: request.release.sha256,
        size: request.release.size,
      })
      return { status: outcome.installed ? 'installer-opened' : 'cancelled' }
    },
  }

  const updates = {
    manifest: createReleaseManifestPort(),
    installer,
  }

  /**
   * 快照采集（L1 一致性读）：采集整个跑在 `revision.readConsistent` 的**同一个读事务**里，
   * 所以「判据与数据同属一代」是结构保证，不靠采集前后两次事务外比对去猜。
   */
  const consistentSnapshot = createConsistentSnapshotPort({
    revision,
    guard: async (run) => {
      await dataProtectionWiring.guard(run)
    },
    listPoints: () => dataProtectionWiring.catalog.list(),
    now: nowMs,
    ...(input.onWireEvent === undefined ? {} : { onEvent: input.onWireEvent }),
  })

  const snapshot: SnapshotPort = {
    capture: (label) =>
      withBackupRepository(async () => {
        // 先完成一次性墓碑迁移检查，避免首次快照在只读一致事务内再发起写事务导致重入排队死锁。
        await tombstoneReadPort.listDeletedSessionIds().catch(() => undefined)
        return consistentSnapshot.capture(label)
      }),
  }

  /** 目录端口：在当前 scope 分区里没有、只在旧平铺路径里的那一代标 `legacy: true`。 */
  const dataProtectionCatalog = createScopedRecoveryCatalog({
    catalog: dataProtectionWiring.catalog,
    files: input.files,
    readScopeId,
  })

  /**
   * L2：**恢复提交**也是核心写入 —— 与日志同事务。
   *
   * 恢复端口用失败结果（`ok: false`）表达「没提交」，那不是一个提交动作：这里抛一个内部标记
   * 让同一个事务把日志一起回滚，再把原始失败结果原样返回（不改变对外语义）。
   */
  const journaledRestore: FeaturePorts['dataProtection']['restore'] = {
    restore: (id) => withBackupRepository(async () => {
      const scopeId = readScopeId()
      const log = journalFor(scopeId)
      let result: Awaited<ReturnType<FeaturePorts['dataProtection']['restore']['restore']>> | undefined
      try {
        const outcome = await appendJournaledMainWrite({
          log,
          scopeId,
          objectId: `session:restore-commit:${id}`,
          readRevision,
          readMinSeq: readBackupCoveredSeq,
          newOpId: () => ids.next(),
          now: nowMs,
          onEvent: onWireEvent,
          runMainWrite: async () => {
            journalGate.suspended = true
            try {
              const restored = await dataProtectionWiring.restore.restore(id)
              result = restored
              if (restored.ok !== true) {
                throw new RestoreNotCommitted()
              }
            } finally {
              journalGate.suspended = false
            }
          },
        })
        onWireEvent('journal:appended', { objectId: 'restore-commit', seq: outcome.entry.seq })
      } catch (error) {
        if (!(error instanceof RestoreNotCommitted)) {
          throw error
        }
        // 恢复没提交 ⇒ 日志与那一半写入一起回滚（不留「日志说提交了」的假记录）。
      }
      if (result === undefined) {
        throw new WireAssemblyError('assembly-unavailable', '恢复端口没有返回结果：无法判断这次提交成没成')
      }
      return result
    }),
  }

  // 「存储空间」卡片：读占用 / 去重节省 / 安全清理临时缓存。缺 driver/store/files 时槽位自己报 capability-blocked。
  const storageSummaryDeps = createMobileStorageSummaryDeps({
    driver,
    sessionStore,
    files: input.files,
    ...(input.durableFiles === undefined ? {} : { durableFiles: input.durableFiles }),
    ...(input.exportCache === undefined ? {} : { exportCache: input.exportCache }),
    backup: {
      adapter: dataProtectionWiring.adapter,
      dir: backupFiles.legacyDir,
      scopedDir: backupFiles.currentScopedDir,
    },
    now: nowMs,
  })

  const storageSummary: StorageSummaryPort = {
    ...storageSummaryDeps,
    clearTempCache: () => withBackupRepository(storageSummaryDeps.clearTempCache),
  }

  accounts.sessionProvider.onSessionChanged((event) => {
    if (event.type === 'signedIn') {
      syncCompactionScope('account-login')
    } else if (event.type === 'switched') {
      syncCompactionScope('account-restore')
    } else if (event.type === 'signedOut') {
      syncCompactionScope('account-logout')
    }
  })

  const features: FeaturePorts = {
    /**
     * 账号切换的**显式**挂点（M6 接线点 5）。
     *
     * 活动 scope 的唯一切换点是 `accounts.ts` 里包住会话存储的三个写口（登录 `writeSession` /
     * 恢复 `readSession` / 注销 `dropSession`）；`@jingluo/account` 在切换提交后派发
     * `signedIn` / `switched` / `signedOut`，下面订阅它们挂「切号即撤」：切换一旦提交，立刻
     * 取消旧账号的在途压缩、关掉旧纪元库实例、按新 scope 建实例、清掉迟滞锚点与候选快照 ——
     * 而不是等到下一次取用才发现 scope 变了。失败让它冒出去（登录/注销因此失败），
     * 理由见 `syncCompactionScope`。
     */
    accounts: {
      service: accounts.service,
      gateway: accounts.gateway,
      transport: accounts.transport,
      sessionProvider: accounts.sessionProvider,
      /**
       * 托管模型 Key 的**写口**：逐成员转发，只交出 `writeModelKey` 一项（见 `FeaturePorts.accounts.store`）。
       * 不直接摆 `accounts.store`：适配层的那个对象上还挂着 `readSession` / `writeSession` / `dropSession`
       * / `listAccountIds`，那些要过 `AccountsService` 的切号作用域守卫，不该出现在端口面上。
       */
      store: {
        writeModelKey: (accountId: string, key: string | null) => accounts.store.writeModelKey(accountId, key),
      },
    },
    announcements,
    attachments,
    chat: chatWithContinuationCleanup,
    dataProtection: {
      catalog: dataProtectionCatalog,
      guard: lockBackupRepository === undefined ? dataProtectionWiring.immediateGuard : async (run) => {
        await lockBackupRepository(() => dataProtectionWiring.immediateGuard(async () => undefined))
        return run()
      },
      restore: journaledRestore,
      status: dataProtectionWiring.status,
      subscribeProgress: dataProtectionWiring.subscribeProgress,
    },
    feedback,
    history,
    ...(input.platform === 'android' || input.platform === 'ios' ? {
      legacyBackupImport: createNativeLegacyBackupImport({
        driver, readScopeId, now: nowMs, checksum: { sha256: hashBytes },
        ...(objects === undefined ? {} : { objects }),
      }),
    } : input.platform === 'web' ? {
      legacyBackupImport: createWebLegacyBackupImport({
        driver, readScopeId, now: nowMs, checksum: { sha256: hashBytes },
        ...(objects === undefined ? {} : { objects }),
      }),
    } : {}),
    memory,
    messages,
    models: {
      ...models,
      readManagedModelIds: async (sourceId) => {
        const facts = await models.catalog.get(sourceId)
        return isManagedModelSource({ sourceId }, facts) ? (await readManagedModelDirectory()).options : []
      },
    },
    purchases: {
      service: purchases.service,
      payGateway: purchases.payGateway,
    },
    sessions: {
      store: sessionStore,
      writeDeletionTombstones: tombstoneStore.appendRaw,
      memory: {
        /**
         * 删会话 → 先清记忆（A 类的 `session_memory`），再显式清 B 类派生（纪元）。
         * 顺序与失败语义沿用 `deleteSession` 的用例：任何一步失败都不返回 ok（会话不删），
         * 于是「会话没了、派生还在、且再也清不掉」这一态结构性地不存在。
         * 返回值仍是**记忆条数**（界面显示「已清理 N 条」的口径不变），纪元条数只进诊断日志。
         */
        dropSession: async (sessionId: string) => {
          const droppedMemory = await memory.store.drop(sessionId)
          await dropCompactionDerived(sessionId)
          return droppedMemory
        },
      },
      clock: { now: nowMs },
      ids: { next: () => ids.next() },
      translate: input.translate ?? ((key) => key),
    },
    settings,
    updates,
    wallet: {
      service: wallet.service,
      gateway: wallet.gateway,
    },
    /**
     * 「我的邀请」（`GET /api/v1/user/aff`，JWT）：用户维度的只读数据口，装配后挂在
     * `container.features.accounts.inviteAff`（见 `assembleFeatures.ts`）。
     * token 现读现发（同一个账号真源 `accounts.readAccessToken()`），401 如实回 `unauthorized`。
     */
    inviteAff: createInviteAffWebPort({
      network: input.network,
      baseUrl: input.baseUrl,
      readAccessToken: () => accounts.readAccessToken(),
    }),
  }

  /**
   * 启动闸门（P0-05 复审第 2 条）：结清上一个进程停在 `applying` 的导入事务。
   * 依赖与上面 `createMobileHistoryDeps` 完全同一份（同一个暂存区 / 同一个 scope 口径）。
   */
  const settlePendingImportForBoot = (): Promise<ImportSettlement> => {
    const readOnlyJournal = lockBackupRepository !== undefined && globalThis.navigator?.locks === undefined
    const settle = () => settlePendingImportAtBoot({
      sessionStore,
      attachmentPorts: attachments.port,
      sessionPrompts: sessionPromptStore,
      atomicImport,
      readOnlyJournal,
      files: input.files,
      scopeId: readScopeId,
      now: nowMs,
    })
    return readOnlyJournal ? settle() : withBackupRepository(settle)
  }

  // ── S05 / L2 / L3 接线件（真正被装配入口在固定顺序上调用） ──

  /**
   * S05 的操作前保护点：复用备份保护层**已有的 guard**（采集一份快照并逐对象核过才算成功）。
   * 保护点 id 从目录**读回**；读不回来就抛 —— 绝不返回一个编出来的 checkpointId。
   */
  const migrationProtection: MigrationProtectionPort = {
    create: () => withBackupRepository(async () => {
      // 与 snapshot.capture 保持同一顺序：先完成墓碑读初始化，再采集迁移前保护点，并直接返回新建的 checkpointId。
      await tombstoneReadPort.listDeletedSessionIds().catch(() => undefined)
      const { checkpointId } = await dataProtectionWiring.captureMigrationCheckpoint()
      onWireEvent('migration:protection', { checkpointId })
      return { checkpointId }
    }),
    /** 独立校验：定向读回当前保护点清单并逐字节对账（不重算历史无关备份集），要求完整且已 committed。 */
    verify: async (checkpointId: string) => await dataProtectionWiring.verifyMigrationCheckpoint(checkpointId),
  }

  /** ① `applySqliteSchema` 之后、任何 session repository 读路径之前调用它。 */
  const runFileObjectsMigrationAtBoot = async (): Promise<FileObjectsMigrationWiringResult> =>
    await wireBootFileObjectsMigration({
      driver,
      store: objects === undefined ? undefined : objects.store,
      files: input.durableFiles,
      protection: migrationProtection,
      scopeId: readScopeId(),
      now: nowMs,
      ...(input.onBootFileObjectsProgress === undefined ? {} : { onProgress: input.onBootFileObjectsProgress }),
      ...(input.onWireEvent === undefined ? {} : { onEvent: input.onWireEvent }),
    })

  /** 自动备份与手动备份使用相同的快照文档和原件格式。 */
  const buildScheduledBackupInput = (identity: BackupIdentityFacts, at: number): Promise<BackupSetInput> =>
    dataProtectionWiring.buildScheduledSnapshot(identity.scopeId, at)

  /** ② 导入结清之后启动（第一 tick 要读「已确认落盘的写入序号」，那正是 L2 日志）。 */
  const startBackupSchedulerAtBoot = async (): Promise<void> => {
    const stateStore = createSqlTextStore(isolatedDriver, 'backup-scheduler', nowMs)
    const schedulerLock = <T>(run: () => Promise<T>): Promise<T> =>
      lockBackupRepository === undefined
        ? dataProtectionWiring.runExclusive(run)
        : lockBackupRepository(() => dataProtectionWiring.runExclusive(run))
    const wired = createProductionBackupScheduler({
      adapter: dataProtectionWiring.adapter,
      readScopeId,
      readRevision,
      journalFor,
      buildInput: buildScheduledBackupInput,
      lockBackupRepository: schedulerLock,
      lifecycle: createHostSchedulerLifecycle(input.adapters.lifecycle),
      timer: input.schedulerTimer ?? createHostSchedulerTimer(),
      readState: async (): Promise<PersistedSchedulerState | null> => {
        const raw = await stateStore.read('state')
        if (raw === undefined || raw.trim() === '') {
          return null
        }
        try {
          return JSON.parse(raw) as PersistedSchedulerState
        } catch (error) {
          throw new Error(
            `备份调度状态损坏（不折成「什么都没发生」）：${error instanceof Error ? error.message : String(error)}`,
          )
        }
      },
      writeState: async (state: PersistedSchedulerState) => {
        await stateStore.write('state', JSON.stringify(state))
      },
      now: nowMs,
      ...(input.onWireEvent === undefined ? {} : { onEvent: input.onWireEvent }),
    })
    await wired.scheduler.start()
    onWireEvent('scheduler:started', {})
  }

  return {
    features,
    clock,
    ids,
    checksum,
    snapshot,
    settlePendingImport: settlePendingImportForBoot,
    revision,
    wire: {
      runFileObjectsMigrationAtBoot,
      ensureScopeOwnershipSchemaAtBoot: () => scopeOwnership.ensureSchema(),
      startBackupSchedulerAtBoot,
      journalFor,
      readDurableWriteSeq: async () => {
        const point = await journalFor(readScopeId()).durableResumePoint()
        return point === null ? 0 : point.seq
      },
    },
    // 端点 / Key 解析口一并交出去：会话自动标题要在同一份来源口径下再发一次很小的请求
    resolveModelEndpoint,
    isChatCompletionsPreferred,
    readResponsesImageCapability,
    readManagedModelDirectory,
    readModelPricing,
    preuploadResponsesImageCas,
    readRecordedUsage: recordedUsage.read,
    readModelApiKey,
    feedbackPreview: feedbackContainer.feedbackPreview,
    feedbackSubmit: feedbackContainer.feedbackSubmit,
    feedbackReport: feedbackContainer.feedbackReport,
    telemetry: telemetryPort,
    onBillingAnomaly,
    compactionAssembly: {
      memory: compactionMemory,
      readScopeId,
      // 运行期也只交 `inspect` 一个方法（不是把完整 tracker 当只读类型交出去）
      contextSyncTracker: { inspect: (ref) => contextSyncTracker.inspect(ref) },
      syncScope: syncCompactionScope,
      dropSessionDerived: dropCompactionDerived,
      setCustomModelEnabled: setCustomCompactionModelEnabled,
      ...(compactionDeps === undefined ? {} : { deps: compactionDeps }),
      ...(compactionWiring === undefined ? {} : { wiring: compactionWiring }),
    },
    storageSummary,
  }
}

// ═════════════ S05 / S07-L2 / S07-L3 / L1 的生产接线（这四件以前写了但没人调） ═════════════

/**
 * 接线期「这一环在这台设备上确实不可得」的错误。
 *
 * 为什么单独一个类、还要带机器码：装配失败必须能回答「哪一环缺了什么」，而不是一句
 * 「启动失败」。`reason` 可 grep，`detail` 说人话。
 */
export type WireAssemblyReason = 'schema-not-applied' | 'assembly-unavailable' | 'restore-not-committed'

export class WireAssemblyError extends Error {
  readonly reason: WireAssemblyReason

  constructor(reason: WireAssemblyReason, detail: string) {
    super(`wire-assembly: ${reason}: ${detail}`)
    this.name = 'WireAssemblyError'
    this.reason = reason
  }
}

/** 接线期事件出口（诊断 / 用例的观测点）。不注入 = 不记；**不注入不等于没发生**。 */
export type WireEventSink = (event: string, fields?: Record<string, unknown>) => void

const noWireEvent: WireEventSink = () => undefined

const bytesOfText = (text: string): Uint8Array => new TextEncoder().encode(text)

/** L2 操作日志的摘要口径：正文 UTF-8 的标准 SHA-256（与 outboxJournal 同一口径）。 */
const sha256OfText = async (text: string): Promise<string> => await sha256Hex(bytesOfText(text))

// ───────────────────────────── ① S05：文件对象迁出（BLOB → 内容寻址仓）

/** 一轮启动最多跑几批（每批由 `remaining > 0` 决定要不要下一轮）。 */
export const FILE_OBJECTS_BOOT_MAX_ROUNDS = 8

export type PendingFileObjects = {
  readonly rows: number
  readonly bytes: number
}

/**
 * 只读探测：`file_objects.storage_path IS NULL` 有多少行、多少字节。
 *
 * 「schema 之后」这件事在这里变成**运行期守卫**而不是注释：`storage_path` 列不存在
 * （= 还没跑 `applySqliteSchema`）就抛 {@link WireAssemblyError}('schema-not-applied')，
 * 迁移绝不会在一个还没建好的库上「顺手」跑一遍。
 */
export const detectPendingFileObjects = async (driver: SqliteDriverPort): Promise<PendingFileObjects> => {
  let rows: readonly Record<string, unknown>[]
  try {
    const statement = await driver.prepare('SELECT byte_length FROM file_objects WHERE storage_path IS NULL')
    rows = (await statement.all()) as unknown as readonly Record<string, unknown>[]
  } catch (error) {
    throw new WireAssemblyError(
      'schema-not-applied',
      `读不到 file_objects.storage_path（${error instanceof Error ? error.message : String(error)}）：` +
        '文件对象迁移必须排在 applySqliteSchema(driver) 之后、任何 session repository 读路径之前',
    )
  }
  let bytes = 0
  for (const row of rows) {
    const value = row.byte_length
    if (typeof value === 'number' && Number.isFinite(value)) {
      bytes += value
    }
  }
  return { rows: rows.length, bytes }
}

export type FileObjectsMigrationWiringInput = {
  readonly driver: SqliteDriverPort
  /** 内容寻址仓（生产 = 附件 / 会话仓储同一份 `objects.store`）。缺 = 没注入 `durableFiles`。 */
  readonly store: ContentAddressedStorePort | undefined
  /** 原子文件端口（临时文件 + 分块回读校验那一步用它）。 */
  readonly files: DurableFilePort | undefined
  /** 经校验的操作前保护点端口。**生产必填**（类型上是可选的，只为了让「缺」能如实报出来）。 */
  readonly protection: MigrationProtectionPort | undefined
  readonly scopeId: string
  readonly now?: () => number
  readonly onStage?: (stage: string, detail: { readonly attachmentId: string | null }) => void
  readonly onProgress?: (progress: { readonly processedItems: number; readonly totalItems: number }) => void
  readonly onEvent?: WireEventSink
}

export type FileObjectsMigrationWiringResult = {
  readonly pendingBefore: number
  readonly pendingBytesBefore: number
  readonly migrated: number
  readonly remaining: number
  readonly rounds: number
  /** 恒为 0：同一次启动绝不清 BLOB（清是兼容窗口结束后的独立审批动作）。 */
  readonly legacyBytesCleared: 0
  /** 没跑的原因（缺依赖且确实没有待迁行）；跑了就是 null。**不静默**。 */
  readonly skippedReason: string | null
  readonly runs: readonly FileObjectsMigrationRun[]
}

/**
 * **启动迁移接线**：`applySqliteSchema(driver)` 之后、任何 session repository 读路径之前调用。
 *
 * 三条硬约束落在代码里：
 *   · 保护点先于读 BLOB —— 由 `runFileObjectsMigration` 的阶段顺序保证（本函数不绕过它）；
 *   · `remaining > 0` 才跑下一轮（同一批迁不完就接着跑，最多 {@link FILE_OBJECTS_BOOT_MAX_ROUNDS} 轮）；
 *   · 同一次启动**不清 BLOB** —— 返回值里 `legacyBytesCleared` 恒为 0，且任何一轮声称清过就当场抛。
 *
 * 「缺 store / 缺 files / 缺 protection」不是静默跳过：
 *   · 有 `pending` 行 ⇒ 装配失败关闭（真实原因），绝不带着未迁的老原件继续跑；
 *   · 没有 `pending` 行 ⇒ 把缺什么如实记进 `skippedReason` 并发出事件（这台设备本来就没有可迁的东西）。
 */
export const wireBootFileObjectsMigration = async (
  input: FileObjectsMigrationWiringInput,
): Promise<FileObjectsMigrationWiringResult> => {
  const onEvent = input.onEvent ?? noWireEvent
  if (typeof input.scopeId !== 'string' || input.scopeId.trim() === '') {
    throw new WireAssemblyError('assembly-unavailable', 'scopeId 为空：迁移必须迁进一个确定的作用域，不许编一个出来')
  }
  /** 顺序守卫：这一步必须在 schema 之后。 */
  const pending = await detectPendingFileObjects(input.driver)
  onEvent('migration:pending', { rows: pending.rows, bytes: pending.bytes })
  if (pending.rows === 0) {
    onEvent('migration:noop', { rows: 0 })
    return {
      pendingBefore: 0,
      pendingBytesBefore: 0,
      migrated: 0,
      remaining: 0,
      rounds: 0,
      legacyBytesCleared: 0,
      skippedReason: null,
      runs: [],
    }
  }
  const store = input.store
  const files = input.files
  const protection = input.protection
  const missing: string[] = []
  if (store === undefined) {
    missing.push('内容寻址仓（没注入 durableFiles ⇒ 没有 CAS）')
  }
  if (files === undefined) {
    missing.push('DurableFilePort（临时文件 + 分块回读校验缺它）')
  }
  if (protection === undefined) {
    missing.push('操作前保护点（protection 必填：迁移前必须已有经校验的保护点）')
  }
  if (store === undefined || files === undefined || protection === undefined) {
    throw new WireAssemblyError(
      'assembly-unavailable',
      `文件对象迁移依赖不可得：${missing.join(' / ')}；而主库里还有 ${pending.rows} 行` +
        `（${pending.bytes} 字节）旧 BLOB 待迁 ⇒ 拒绝在没迁的情况下启动（否则老用户原件永远出不了主库）`,
    )
  }
  input.onProgress?.({ processedItems: 0, totalItems: pending.rows })
  const runs: FileObjectsMigrationRun[] = []
  let remaining = pending.rows
  let migrated = 0
  let rounds = 0
  while (remaining > 0 && rounds < FILE_OBJECTS_BOOT_MAX_ROUNDS) {
    let completedInRound = 0
    const onStage =
      input.onStage === undefined && input.onProgress === undefined
        ? undefined
        : (stage: Parameters<NonNullable<Parameters<typeof runFileObjectsMigration>[1]['onStage']>>[0], detail: { readonly attachmentId: string | null }) => {
            input.onStage?.(stage, detail)
            if (stage === 'reconcile-bytes') {
              completedInRound += 1
              input.onProgress?.({
                processedItems: Math.min(pending.rows, migrated + completedInRound),
                totalItems: pending.rows,
              })
            }
          }
    const run = await runFileObjectsMigration(input.driver, {
      store,
      scopeId: input.scopeId,
      files,
      protection,
      ...(input.now === undefined ? {} : { now: input.now }),
      ...(onStage === undefined ? {} : { onStage }),
    })
    if (run.legacyBytesCleared !== 0) {
      throw new WireAssemblyError(
        'assembly-unavailable',
        `迁移声称清了 ${run.legacyBytesCleared} 字节旧 BLOB：同一次启动绝不允许清 BLOB（兼容窗口还没结束）`,
      )
    }
    runs.push(run)
    migrated += run.migrated
    remaining = run.remaining
    rounds += 1
    input.onProgress?.({
      processedItems: Math.min(pending.rows, migrated),
      totalItems: pending.rows,
    })
    onEvent('migration:round', { round: rounds, migrated: run.migrated, remaining: run.remaining })
    if (run.migrated === 0) {
      // 这一批一行没动（例如 digestPolicy='halt' 停在冲突行）：不空转，把 remaining 如实带回去。
      break
    }
  }
  onEvent('migration:done', { migrated, remaining, rounds, legacyBytesCleared: 0 })
  return {
    pendingBefore: pending.rows,
    pendingBytesBefore: pending.bytes,
    migrated,
    remaining,
    rounds,
    legacyBytesCleared: 0,
    skippedReason: null,
    runs,
  }
}

// ───────────────────────────── ② S07-L2：操作日志与主记录同事务

/** L2 日志在 `settings` 表里的命名空间（与迁移 journal 分开，互不覆盖）。 */
export const OPERATION_LOG_NAMESPACE = 'oplog'

/** 随设备 SQLite 运行态演进的本地键值前缀：绝不随设置快照覆盖还原。 */
const isLocalRuntimeSettingsKey = (key: string): boolean =>
  key.startsWith(`${MIGRATION_TEXT_KEY_PREFIX}${OPERATION_LOG_NAMESPACE}:`) ||
  key.startsWith(`${MIGRATION_TEXT_KEY_PREFIX}backup-scheduler:`)

/**
 * L2 日志的落点：**同一个 sqlite 库**（`settings` 表）。
 *
 * 为什么不在内存 / 不在单独文件：`appendWithMainWrite` 的整个价值就是「日志与主记录同事务」。
 * 只有同库同连接的事务才能让「主记录回滚 ⇒ 日志一起消失」成立（跨库做不到）。
 */
export const createSqlOperationLogStore = (
  driver: SqliteDriverPort,
  now: () => number = Date.now,
): OperationLogStore => {
  const text = createSqlTextStore(driver, OPERATION_LOG_NAMESPACE, now)
  return {
    read: (key: string) => text.read(key),
    write: (key: string, value: string) => text.write(key, value),
  }
}

/** 装配层只依赖 `sessions` 端口这三件事（用 FeaturePorts 里的形状，避免再引一层包外类型）。 */
type JournaledSessionStoreShape = FeaturePorts['sessions']['store']

export type JournaledSessionStoreInput<T extends JournaledSessionStoreShape> = {
  readonly store: T
  readonly journalFor: (scopeId: string) => OperationLog
  readonly readScopeId: () => string
  readonly readRevision: () => Promise<number>
  readonly readMinSeq?: () => Promise<number | undefined>
  readonly newOpId: () => string
  readonly now: () => number
  /**
   * 日志挂起（恢复提交期专用）：**恢复本身就是一次提交**，它内部的逐条 saveSession
   * 若各记一条，会把一次事务拆成十几条「已提交写入」（备份的 lastDurableSequence 会虚高）。
   * 挂起期间写主记录、不追加日志；恢复提交那一层负责写唯一的 commit 条目。
   */
  readonly isSuspended?: () => boolean
  readonly onEvent?: WireEventSink
}

/**
 * 统一执行「主记录 + 操作日志」单事务追加：
 *   - 不传 `seq`，由日志在事务内部根据最新尾部序号 +1 原子分配（消除事务外预读 TOCTOU）；
 *   - 若仍因历史日志损坏 / `seq-regress` / 缺号报错且实现支持 `repair`，单调自愈后重试一次。
 */
const appendJournaledMainWrite = async (input: {
  readonly log: OperationLog
  readonly scopeId: string
  readonly objectId: string
  readonly readRevision: () => Promise<number>
  readonly readMinSeq?: () => Promise<number | undefined>
  readonly newOpId: () => string
  readonly now: () => number
  readonly onEvent?: WireEventSink
  readonly runMainWrite: () => Promise<void>
}) => {
  const revision = await input.readRevision()
  const runOnce = () =>
    input.log.appendWithMainWrite(
      {
        opId: input.newOpId(),
        scopeId: input.scopeId,
        objectId: input.objectId,
        revision,
        at: input.now(),
      },
      input.runMainWrite,
    )
  try {
    return await runOnce()
  } catch (error) {
    if (!isOperationLogRecoverableError(error) || typeof input.log.repair !== 'function') {
      throw error
    }
    const minSeq = await input.readMinSeq?.().catch(() => undefined)
    const repaired = await input.log.repair({
      ...(minSeq === undefined ? {} : { minSeq }),
      opId: input.newOpId(),
      revision,
      at: input.now(),
    })
    console.warn('[operation-log] 检测到序号失步/损坏，已执行单调自愈恢复', {
      scopeId: input.scopeId,
      objectId: input.objectId,
      previousLastSeq: repaired.previousLastSeq,
      recoveredSeq: repaired.recoveredSeq,
      detail: error instanceof Error ? error.message : String(error),
    })
    input.onEvent?.('journal:self-healed', {
      objectId: input.objectId,
      previousLastSeq: repaired.previousLastSeq,
      recoveredSeq: repaired.recoveredSeq,
    })
    return await runOnce()
  }
}

/**
 * **L2 接线**：把核心写入（`saveSession` / `renameSession` / `deleteSession`）包进
 * `appendWithMainWrite` 的**同一个事务**里。
 *
 * 顺序照 journal 的硬约束：先主记录、后日志（反过来会在崩溃时留下「日志说提交了、主记录没有」
 * 的假记录 —— 而备份的 `lastDurableSequence` 正是从日志取的）。
 *
 * `seq` 在事务内由日志自身根据最新尾部 +1 分配，并把整段操作串行化：
 * 同一进程里并发两次写不会抢到同一个 seq，跨写入源或历史残留损坏也能单调自愈。
 */
export const createJournaledSessionStore = <T extends JournaledSessionStoreShape>(
  input: JournaledSessionStoreInput<T>,
): T => {
  let chain: Promise<unknown> = Promise.resolve()
  const serialize = <R,>(run: () => Promise<R>): Promise<R> => {
    const next = chain.then(run, run)
    chain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  const commit = async (objectId: string, runMainWrite: () => Promise<void>): Promise<void> => {
    if (input.isSuspended?.() === true) {
      // 外层已经在一个「同事务的提交」里（恢复提交）：写主记录，但不再另记一条日志。
      await runMainWrite()
      return
    }
    await serialize(async () => {
      const scopeId = input.readScopeId()
      const log = input.journalFor(scopeId)
      const outcome = await appendJournaledMainWrite({
        log,
        scopeId,
        objectId,
        readRevision: input.readRevision,
        ...(input.readMinSeq === undefined ? {} : { readMinSeq: input.readMinSeq }),
        newOpId: input.newOpId,
        now: input.now,
        ...(input.onEvent === undefined ? {} : { onEvent: input.onEvent }),
        runMainWrite,
      })
      input.onEvent?.('journal:appended', { objectId, seq: outcome.entry.seq, kind: outcome.kind })
    })
  }

  const saveRoundChanges = input.store.saveRoundChanges?.bind(input.store)
  const pinSession = input.store.pinSession?.bind(input.store)
  const updateSelectedChild = input.store.updateSelectedChild?.bind(input.store)
  const innerCanBatchLoad =
    typeof input.store.loadSessionsBatch === 'function' &&
    (input.store as { __batchLoadOwner?: unknown }).__batchLoadOwner === input.store.loadSession
  const innerCanBatchSave =
    typeof input.store.saveSessionsBatch === 'function' &&
    (input.store as { __batchSaveOwner?: unknown }).__batchSaveOwner === input.store.saveSession
  const journaledStore = {
    ...input.store,
    ...(innerCanBatchLoad ? { loadSessionsBatch: input.store.loadSessionsBatch!.bind(input.store) } : {}),
    ...(innerCanBatchSave
      ? {
          saveSessionsBatch: async (sessions: Parameters<NonNullable<JournaledSessionStoreShape['saveSessionsBatch']>>[0]) => {
            if (sessions.length === 0) return
            const lastId = sessions[sessions.length - 1]?.id ?? 'batch'
            await commit(`session:${lastId}`, async () => {
              await input.store.saveSessionsBatch!(sessions)
            })
          },
        }
      : {}),
    saveRecoveredSession: async (
      expected: Parameters<JournaledSessionStoreShape['saveSession']>[0],
      recovered: Parameters<JournaledSessionStoreShape['saveSession']>[0],
      canWrite: () => boolean,
    ): Promise<boolean> => {
      const stale = new Error('stale-recovery-snapshot')
      const scopeId = input.readScopeId()
      try {
        await commit(`session:${expected.id}`, async () => {
          const current = await input.store.loadSession(expected.id)
          if (scopeId !== input.readScopeId() || !canWrite() ||
            current === undefined || JSON.stringify(current) !== JSON.stringify(expected)) {
            throw stale
          }
          await input.store.saveSession(recovered)
        })
        return true
      } catch (error) {
        if (error === stale) return false
        throw error
      }
    },
    saveSession: async (...[session, guard]: Parameters<JournaledSessionStoreShape['saveSession']>) =>
      await commit(`session:${session.id}`, async () => {
        if (guard?.() === false) throw new Error('expired-round-write')
        await input.store.saveSession(session, guard)
        if (guard?.() === false) throw new Error('expired-round-write')
      }),
    ...(saveRoundChanges === undefined ? {} : {
      saveRoundChanges: async (...change: Parameters<NonNullable<JournaledSessionStoreShape['saveRoundChanges']>>) =>
        await commit(`session:${change[0].id}`, async () => {
          if (change[3]?.() === false) throw new Error('expired-round-write')
          await saveRoundChanges(...change)
          if (change[3]?.() === false) throw new Error('expired-round-write')
        }),
    }),
    ...(pinSession === undefined ? {} : {
      pinSession: async (id: string, pinnedAt: number | undefined) =>
        await commit(`session:${id}`, async () => {
          await pinSession(id, pinnedAt)
        }),
    }),
    ...(updateSelectedChild === undefined ? {} : {
      updateSelectedChild: async (sessionId: string, parentId: string | null, childId: string, activeTipId: string | null) =>
        await commit(`session:${sessionId}`, async () => {
          await updateSelectedChild(sessionId, parentId, childId, activeTipId)
        }),
    }),
    renameSession: async (id: string, title: string) =>
      await commit(`session:${id}`, async () => {
        await input.store.renameSession(id, title)
      }),
    deleteSession: async (id: string) =>
      await commit(`session:${id}`, async () => {
        await input.store.deleteSession(id)
      }),
  } as unknown as T
  if (innerCanBatchLoad) {
    Object.defineProperty(journaledStore, '__batchLoadOwner', { value: journaledStore.loadSession, enumerable: false })
  }
  if (innerCanBatchSave) {
    Object.defineProperty(journaledStore, '__batchSaveOwner', { value: journaledStore.saveSession, enumerable: false })
  }
  return journaledStore
}

// ───────────────────────────── ③ S07-L3：自动备份调度 + 执行器

/** 生命周期里本层只关心一件事：前台 / 后台。结构类型，免得为一行 import 再破一次包边界。 */
export type AppVisibilityPort = {
  subscribe(listener: (snapshot: { readonly visibility: 'foreground' | 'background' }) => void): () => void
}

/** 生产定时器：`setInterval`（Node 下 unref，别把进程吊住；手机上没有 unref 就跳过）。 */
export const createHostSchedulerTimer = (): SchedulerTimerPort => ({
  every: (ms: number, run: () => void) => {
    const handle = setInterval(run, ms)
    ;(handle as unknown as { unref?: () => void }).unref?.()
    return () => clearInterval(handle)
  },
})

/**
 * 生命周期接线：**前台活跃起 tick、后台停**。
 *
 * 「停」不做成 `stop()`（那会把定时器与订阅一起拆掉，回到前台就再也不会跑）：
 * 调度器自己按 `appActive` 判定，后台的 tick 一律不触发。这里只负责把可见性如实翻过去。
 * 只在**可见性真的变了**时回调（端口的 `subscribe` 会立刻回调一次当前快照，那不是一次「切换」）。
 */
export const createHostSchedulerLifecycle = (port: AppVisibilityPort): SchedulerLifecyclePort => {
  const track = (wanted: 'foreground' | 'background', run: () => void): (() => void) => {
    let last: 'foreground' | 'background' | null = null
    return port.subscribe((snapshot) => {
      const changed = snapshot.visibility !== last
      last = snapshot.visibility
      if (changed && snapshot.visibility === wanted) {
        run()
      }
    })
  }
  return {
    onActive: (run: () => void) => track('foreground', run),
    onInactive: (run: () => void) => track('background', run),
  }
}

export type BackupSchedulerWiringInput = {
  readonly adapter: Pick<PrivateDirBackupAdapter, 'createBackupSet' | 'listBackupSets' | 'pruneByRetention'>
  readonly readScopeId: () => string
  readonly readRevision: () => Promise<number>
  /** 每个 scope 一份 L2 日志；`durableWriteSeq` 就取它的 `durableResumePoint().seq`。 */
  readonly journalFor: (scopeId: string) => OperationLog
  readonly buildInput: (identity: BackupIdentityFacts, at: number) => Promise<BackupSetInput>
  readonly lockBackupRepository?: <T>(run: () => Promise<T>) => Promise<T>
  readonly lifecycle: SchedulerLifecyclePort
  readonly timer: SchedulerTimerPort
  readonly readState: () => Promise<PersistedSchedulerState | null>
  readonly writeState: (state: PersistedSchedulerState) => Promise<void>
  readonly now: () => number
  readonly intervalMs?: number
  readonly onEvent?: WireEventSink
}

export type BackupSchedulerWiring = {
  readonly scheduler: BackupSchedulerPort
  readonly executor: BackupSchedulerExecutor
  readonly runner: BackupRunnerPort
}

/**
 * **L3 接线**：`createBackupScheduler`（什么时候备份）+ `createBackupSchedulerExecutor`（真去备份）。
 *
 * 三件不可退让的事：
 *   · 触发证据是 L2 日志的 `durableWriteSeq`：「有真实写入且已确认落盘」才备份，不是「到点了就备」；
 *   · 失败**不推进** `coveredWriteSeq`（由 core 的状态机保证，本层不另写一份）；
 *   · 错过窗口 / 备份失败都从 `recordEvent` 上报（同时 console.warn，logcat 可 grep），**不静默**。
 */
export const createProductionBackupScheduler = (input: BackupSchedulerWiringInput): BackupSchedulerWiring => {
  const onEvent = input.onEvent ?? noWireEvent

  const readDurableWriteSeq = async (): Promise<number> => {
    const point = await input.journalFor(input.readScopeId()).durableResumePoint()
    return point === null ? 0 : point.seq
  }

  const listSets = async (verifyBytes: boolean, onlyId?: string) => {
    const listed = await input.adapter.listBackupSets({ verifyBytes, ...(onlyId === undefined ? {} : { onlyId }) })
    if (!listed.ok) {
      throw new Error(listed.detail === undefined ? '备份列表读不出来' : listed.detail)
    }
    return listed.sets
  }

  const backupExecutor = createBackupSchedulerExecutor({
    adapter: input.adapter,
    now: input.now,
    /**
     * 归属身份：**读不出来就抛**（执行器据此失败关闭），不编 generation / parentBackupId。
     */
    readIdentity: async (): Promise<BackupIdentityFacts> => {
      const sets = [...(await listSets(false))].sort((a, b) => b.createdAt - a.createdAt)
      return {
        scopeId: input.readScopeId(),
        generation: sets.length + 1,
        parentBackupId: sets.length === 0 ? null : sets[0].id,
        snapshotRevision: await input.readRevision(),
        lastDurableSequence: await readDurableWriteSeq(),
      }
    },
    buildInput: input.buildInput,
    /**
     * 独立对账（core 的口径）：清单 + 归档字节读回 + 逐对象声明数。
     *
     * 「核过几个对象」的证据来自**两处**：适配器在写清单之前已逐对象过闭包 / 认证 / 读回三道门；
     * 这里再做一次清单级读回（解密 + 重新解析 + 归档字节与摘要对账）。两处都过才算核完，
     * 少一个都不许标 COMMITTED —— 这就是 `checkedObjects = declaredObjects` 的成立条件。
     */
    verifyCommitted: async (manifest: BackupManifest) => {
      const declaredObjects =
        manifest.counts.documents + manifest.counts.attachments
      let summary: { readonly complete: boolean; readonly problems: readonly string[] } | undefined
      let problems: string[] = []
      try {
        const sets = await listSets(true, manifest.id)
        summary = sets.find((set) => set.id === manifest.id)
        if (summary === undefined) {
          problems = ['object-missing: 刚写的这一代不在读回的列表里']
        }
      } catch (error) {
        problems = [`list-unreadable: ${error instanceof Error ? error.message : String(error)}`]
      }
      const verified = summary !== undefined && summary.complete === true && problems.length === 0
      const verification = {
        declaredObjects,
        checkedObjects: verified ? declaredObjects : 0,
        failures: problems,
        authenticationPassed: manifest.encrypted === true && summary !== undefined,
      }
      const decision = decideManifestCommitState({
        manifest,
        verification,
        archivesPresent: summary !== undefined && summary.complete === true,
      })
      return {
        ok: decision.state === 'COMMITTED',
        declaredObjects,
        checkedObjects: verification.checkedObjects,
        failures: decision.state === 'COMMITTED' ? [] : decision.refusals.map((refusal) => `${refusal.code}: ${refusal.detail}`),
        authenticationPassed: verification.authenticationPassed,
      }
    },
  })

  const { lockBackupRepository } = input
  const executor: BackupSchedulerExecutor = lockBackupRepository === undefined ? backupExecutor : {
    ...backupExecutor,
    runBackup: () => lockBackupRepository(backupExecutor.runBackup),
    applyRetention: (request) => lockBackupRepository(() => backupExecutor.applyRetention(request)),
  }

  const runner: BackupRunnerPort = {
    runBackup: async (request) => {
      const outcome = await executor.runBackup()
      if (outcome.ok) {
        return {
          ok: true,
          backupId: outcome.backupId,
          verifiedObjects: outcome.verifiedObjects,
          declaredObjects: outcome.declaredObjects,
          detail: `${request.reason}：${outcome.detail}`,
        }
      }
      return {
        ok: false,
        reason: outcome.reason,
        detail: outcome.detail,
        ...(outcome.failures === undefined ? {} : { failures: outcome.failures }),
      }
    },
  }

  const scheduler = createBackupScheduler({
    now: input.now,
    readDurableWriteSeq,
    readState: input.readState,
    writeState: input.writeState,
    runner,
    lifecycle: input.lifecycle,
    timer: input.timer,
    readPoints: async (): Promise<readonly ScheduledBackupPoint[]> => {
      const sets = await listSets(true)
      return sets.filter((set) => !/^b-immediate-\d+$/.test(set.id)).map((set): ScheduledBackupPoint => ({
        backupId: set.id,
        createdAt: Number.isFinite(set.createdAt) ? set.createdAt : null,
        tier: 'auto',
        verified: set.complete === true,
        nonEmpty: set.documents + set.attachments > 0,
      }))
    },
    ...(input.intervalMs === undefined ? {} : { intervalMs: input.intervalMs }),
    recordEvent: (event: string, fields: Record<string, unknown>) => {
      onEvent(event, fields)
      // 不静默：错过窗口 / 备份失败都留一条可 grep 的日志。
      console.warn(`[backup-scheduler] ${event}`, fields)
    },
  })

  return { scheduler, executor, runner }
}

// ───────────────────────────── ④ L1：一致性读（readConsistent）

export type ConsistentSnapshotPortInput = {
  readonly revision: RevisionStore
  /** 真去采集一份快照（生产 = `dataProtectionWiring.guard`）。 */
  readonly guard: (run: () => Promise<void>) => Promise<void>
  readonly listPoints: () => Promise<readonly { readonly id: string }[]>
  readonly now: () => number
  readonly onEvent?: WireEventSink
}

/**
 * **快照采集改走一致性读**：采集动作整个跑在 `revision.readConsistent(work)` 的**同一个读事务**里。
 *
 * 与旧做法的差别：旧的是「事务外读 revision → 采集 → 事务外再读 revision → 比一比」，那是两次
 * 独立读事务之间的比对，采集期间跨代的写入只能靠「碰巧让两端不相等」被发现；现在是
 * 「采集与判据同属一代快照」，撕裂在结构上不可能发生。前后比对**保留**为补充信号
 * （`dataProtectionDeps` 里的 revision 端口也改成了取 readConsistent 的 revision），
 * 读事务内它恒相等 —— 那是这条路径已经不再需要重采的证据，不是「比对没做」。
 */
export const createConsistentSnapshotPort = (input: ConsistentSnapshotPortInput): SnapshotPort => ({
  capture: async (label: string) => {
    const consistent = await input.revision.readConsistent(async (_scope, current) => {
      await input.guard(async () => undefined)
      return current
    })
    const points = await input.listPoints()
    const first = points[0]
    input.onEvent?.('snapshot:consistent-read', {
      label,
      revision: consistent.revision,
      dataVersion: consistent.dataVersion,
      points: points.length,
    })
    return { snapshotId: first === undefined ? `snap-${label}-${input.now()}` : first.id, verified: true }
  },
})

/** 恢复端口用失败结果表达「没提交」时，用这个内部标记把日志一起回滚（不改变对外语义）。 */
class RestoreNotCommitted extends Error {
  constructor() {
    super('restore-not-committed')
    this.name = 'RestoreNotCommitted'
  }
}

/**
 * 读库级版本（`PRAGMA user_version`）：第一列就是版本号，读不出来返回 `null`。
 * 不把失败吞成 0 —— 0 是「库存在但没写过版本」，和「读不到」是两回事。
 */
const readSqliteUserVersion = async (driver: SqliteDriverPort): Promise<number | null> => {
  try {
    const stmt = await driver.prepare('PRAGMA user_version')
    const rows = await stmt.all([])
    const first: unknown = rows[0]
    if (typeof first !== 'object' || first === null) {
      return null
    }
    const value = Object.values(first as Record<string, unknown>)[0]
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  } catch {
    return null
  }
}

/** 统一规范化托管渠道 CAS 上传基址：去除首尾空白、末尾斜杠及尾部 `/v1` 后缀，确保预上传与发送阶段分片键和 PUT 路径一致。 */
export const normalizeCasUploadBase = (baseUrl: string): string =>
  baseUrl.trim().replace(/\/+$/, '').replace(/\/v1$/, '')

export const computeCasUploadTimeoutMs = (sizeBytes: number, baseWriteTimeoutMs = 15_000): number =>
  Math.max(baseWriteTimeoutMs, 30_000, Math.min(120_000, 20_000 + Math.ceil(Math.max(0, sizeBytes) / 16_384) * 1_000))

/** 创建托管渠道 CAS 上传器：支持双轨鉴权（优先托管 API Key，JWT 遇 401 单飞刷新后重试）与自适应写超时。 */
export const createManagedCasUploader = (deps: {
  readonly fetchJson: NetworkPort['fetchJson'] | undefined
  readonly readAccessToken: () => string | null
  readonly refreshOnce: () => Promise<{ readonly status: string }>
  readonly now: () => number
  readonly baseWriteTimeoutMs?: number
  readonly createClientRequestId: () => string
}) => {
  const unsupportedCasUntilByBase = new Map<string, number>()
  const CAS_NEGATIVE_CACHE_TTL_MS = 10 * 60 * 1000
  const baseWriteTimeoutMs = deps.baseWriteTimeoutMs ?? 15_000

  const isUnauthorizedError = (err: unknown): boolean =>
    (err as { readonly status?: unknown } | null)?.status === 401

  const upload = async (
    rawCasUploadBase: string,
    casInput: {
      readonly sha256: string
      readonly mimeType: string
      readonly size: number
      readonly bytes: Uint8Array
      readonly kind: 'image' | 'document'
    },
    options?: {
      readonly signal?: AbortSignal
      readonly verifySameAccount?: () => boolean
      readonly auth?: { readonly apiKey?: string | null; readonly authHeader?: 'bearer' | 'x-api-key' }
    },
  ): Promise<{ readonly casRef: string; readonly expiresInSec?: number } | null> => {
    if (typeof deps.fetchJson !== 'function') return null
    const casUploadBase = normalizeCasUploadBase(rawCasUploadBase)
    if (!casUploadBase.startsWith('https://') && !casUploadBase.startsWith('http://')) return null
    const blockedUntil = unsupportedCasUntilByBase.get(casUploadBase)
    if (blockedUntil !== undefined) {
      if (deps.now() < blockedUntil) return null
      unsupportedCasUntilByBase.delete(casUploadBase)
    }
    const verifySameAccount = options?.verifySameAccount
    if ((verifySameAccount && !verifySameAccount()) || options?.signal?.aborted) return null
    const normalizedSha = casInput.sha256.toLowerCase()
    const timeoutMs = computeCasUploadTimeoutMs(casInput.size, baseWriteTimeoutMs)

    const putOnce = async (
      token: string,
      headerMode: 'bearer' | 'x-api-key',
    ): Promise<{ readonly casRef: string; readonly expiresInSec?: number }> => {
      const res = await deps.fetchJson!<Record<string, unknown>>(
        {
          url: `${casUploadBase}${CONSUME_PATHS.attachmentsCas}/${encodeURIComponent(normalizedSha)}`,
          method: 'PUT',
          body: casInput.bytes,
          compressBody: casInput.kind === 'document',
          timeoutMs,
          feature: 'chat',
          providerKind: 'ours',
          clientRequestId: deps.createClientRequestId(),
          headers: {
            ...(headerMode === 'x-api-key' ? { 'x-api-key': token } : { Authorization: `Bearer ${token}` }),
            'Content-Type': casInput.mimeType || 'application/octet-stream',
            Accept: 'application/json',
            'X-Attachment-Sha256': normalizedSha,
            'X-Attachment-Kind': casInput.kind,
          },
        },
        options?.signal === undefined ? undefined : { signal: options.signal },
      )
      const body = res.data as Record<string, unknown> | undefined
      const nested = (body?.data && typeof body.data === 'object' ? body.data : body) as
        | Record<string, unknown>
        | undefined
      const candidate = nested?.cas_uri ?? nested?.casRef ?? nested?.uri ?? nested?.url
      const casRef = typeof candidate === 'string' && candidate.trim().startsWith('cas://')
        ? candidate.trim()
        : `cas://sha256/${normalizedSha}`
      const rawExpiresIn = nested?.expires_in ?? body?.expires_in
      const expiresInSec =
        typeof rawExpiresIn === 'number' && Number.isFinite(rawExpiresIn) && rawExpiresIn > 0
          ? rawExpiresIn
          : undefined
      return {
        casRef,
        ...(expiresInSec === undefined ? {} : { expiresInSec }),
      }
    }

    const tryWithJwtAndRefresh = async (): Promise<{ readonly casRef: string; readonly expiresInSec?: number } | null> => {
      let jwt = deps.readAccessToken()?.trim() ?? ''
      if (jwt === '') {
        const refreshed = await deps.refreshOnce().catch(() => ({ status: 'error' }))
        if ((verifySameAccount && !verifySameAccount()) || options?.signal?.aborted) return null
        if (refreshed.status !== 'ok') return null
        jwt = deps.readAccessToken()?.trim() ?? ''
        if (jwt === '') return null
      }
      try {
        return await putOnce(jwt, 'bearer')
      } catch (err) {
        if (!isUnauthorizedError(err)) throw err
        if ((verifySameAccount && !verifySameAccount()) || options?.signal?.aborted) return null
        const refreshed = await deps.refreshOnce().catch(() => ({ status: 'error' }))
        if ((verifySameAccount && !verifySameAccount()) || options?.signal?.aborted) return null
        if (refreshed.status !== 'ok') throw err
        const nextJwt = deps.readAccessToken()?.trim() ?? ''
        if (nextJwt === '') throw err
        return await putOnce(nextJwt, 'bearer')
      }
    }

    try {
      const apiKey = options?.auth?.apiKey?.trim() ?? ''
      if (apiKey !== '') {
        try {
          return await putOnce(apiKey, options?.auth?.authHeader === 'x-api-key' ? 'x-api-key' : 'bearer')
        } catch (err) {
          if (isUnauthorizedError(err) && (deps.readAccessToken()?.trim() ?? '') !== '') {
            return await tryWithJwtAndRefresh()
          }
          throw err
        }
      }
      return await tryWithJwtAndRefresh()
    } catch (err) {
      const status = (err as { readonly status?: unknown } | null)?.status
      if (status === 404 || status === 405 || status === 501) {
        unsupportedCasUntilByBase.set(casUploadBase, deps.now() + CAS_NEGATIVE_CACHE_TTL_MS)
      }
      return null
    }
  }

  return { upload }
}

export type PersistedContinuationAnchor = {
  readonly persistIdentity: string
  readonly key: ContinuationKey
  readonly point: ContinuationPoint
  readonly head: readonly string[]
  readonly branch: string
  readonly contextVersion: number
}

export const createPersistedContinuationAnchorStore = (deps: {
  readonly read: (key: string) => Promise<string | null>
  readonly write: (key: string, value: string) => Promise<void>
  readonly now: () => number
  readonly maxAgeMs?: number
  readonly maxEntries?: number
  readonly storageKey?: string
}) => {
  const storageKey = deps.storageKey ?? 'jingluo.responses.continuationAnchors.v1'
  const maxEntries = deps.maxEntries ?? 32
  const maxAgeMs = deps.maxAgeMs ?? DEFAULT_CONTINUATION_MAX_AGE_MS
  const anchors = new Map<string, PersistedContinuationAnchor>()
  let hydratePromise: Promise<void> | null = null
  let flushChain: Promise<void> = Promise.resolve()

  const hydrate = (): Promise<void> => {
    if (hydratePromise !== null) return hydratePromise
    hydratePromise = (async () => {
      try {
        const raw = await deps.read(storageKey)
        if (!raw) return
        const parsed: unknown = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
        const now = deps.now()
        for (const [sid, entry] of Object.entries(parsed as Record<string, unknown>)) {
          if (!sid || !entry || typeof entry !== 'object') continue
          const rec = entry as Partial<PersistedContinuationAnchor>
          if (
            typeof rec.persistIdentity === 'string' &&
            typeof rec.branch === 'string' &&
            typeof rec.contextVersion === 'number' &&
            Array.isArray(rec.head) &&
            rec.key && typeof rec.key === 'object' &&
            rec.point && typeof rec.point === 'object' &&
            typeof rec.point.committedAt === 'number' &&
            now - rec.point.committedAt <= maxAgeMs &&
            !anchors.has(sid)
          ) {
            anchors.set(sid, rec as PersistedContinuationAnchor)
          }
        }
      } catch {
        // 持久化锚点损坏不影响在线回退全量发送
      }
    })()
    return hydratePromise
  }

  const flush = (): Promise<void> => {
    const next = flushChain.then(async () => {
      const now = deps.now()
      for (const [sid, rec] of anchors) {
        if (now - rec.point.committedAt > maxAgeMs) anchors.delete(sid)
      }
      while (anchors.size > maxEntries) {
        const oldest = anchors.keys().next().value
        if (oldest === undefined) break
        anchors.delete(oldest)
      }
      await deps.write(storageKey, JSON.stringify(Object.fromEntries(anchors))).catch(() => undefined)
    })
    flushChain = next.catch(() => undefined)
    return next
  }

  return {
    async read(sessionId: string): Promise<PersistedContinuationAnchor | undefined> {
      await hydrate()
      return anchors.get(sessionId)
    },
    async save(sessionId: string, anchor: PersistedContinuationAnchor): Promise<void> {
      await hydrate()
      anchors.delete(sessionId)
      anchors.set(sessionId, anchor)
      await flush()
    },
    async remove(sessionId: string): Promise<void> {
      await hydrate()
      if (anchors.delete(sessionId)) {
        await flush()
      }
    },
  }
}

/**
 * 一键把宿主底层实例装配成完整的 `RootEnvironment`（W15-02 子项 C）。
 *
 * 内部流程：
 *   1. 在独立的 `PortRegistry`（或传入的 `input.registry`）上注册全部 4 个 `PORT_SLOTS`
 *      （`sqlite`、`legacy-idb`、`host-ports`、`native-adapters`）；
 *   2. 组装全部 15 个 `FeaturePorts`；
 *   3. 构造 `EnvironmentSeed` 并调用 `assembleMobilePorts(registry, seed)` 返回 `RootEnvironment`。
 */
export const assembleFullMobileEnvironment = async (
  input: FullMobileHostInput,
): Promise<RootEnvironment> => {
  const registry = input.registry ?? createPortRegistry()
  /**
   * **先登记、后解析**（顺序是语义，不是风格）：登记只声明「这四个槽位由本函数提供」，
   * 工厂要等到最后的 `assembleMobilePorts(registry, seed)` 才被调用。
   *
   * 为什么提前：诊断页 / 救生页读的必须是**这一份**注册表（装配用的就是它）。以前登记写在
   * 函数末尾，而 `_layout` 的救生页读的是**进程级默认表**（生产从不往里写）——于是`sqlite` /
   * `legacy-idb` / `host-ports` / `native-adapters` 四行永远显示「等 W11-0x 的 apps/mobile/src/platform/*」，
   * 哪怕装配其实已经把真实现接上了；真机上还会把「加密闸门失败」误读成「端口目录缺失」。
   * 提前登记之后：装配在哪一步失败，界面就报那一步的真实原因，端口该显示「已接」就显示已接。
   */
  const pending: { sqlite?: SqliteSlotPorts; legacy?: LegacyIdbSlotPorts } = {}
  const requirePending = <T>(value: T | undefined, slot: PortSlot): T => {
    if (value === undefined) {
      throw new Error(`装配顺序错误：槽位 ${slot} 的工厂在它被赋值之前就被调用了`)
    }
    return value
  }
  registry.register('sqlite', () => requirePending(pending.sqlite, 'sqlite'), {
    origin: 'w15-02:productionAssembly:sqlite',
    replace: true,
  })
  registry.register('legacy-idb', () => requirePending(pending.legacy, 'legacy-idb'), {
    origin: 'w15-02:productionAssembly:legacy-idb',
    replace: true,
  })
  registry.register(
    'host-ports',
    () => ({
      network: input.network,
      secureStore: input.secureStore,
      files: input.files,
    }),
    {
      origin: 'w15-02:productionAssembly:host-ports',
      replace: true,
    },
  )
  registry.register(
    'native-adapters',
    () => ({
      adapters: input.adapters,
    }),
    {
      origin: 'w15-02:productionAssembly:native-adapters',
      replace: true,
    },
  )
  /**
   * P0-05 复审第 1 条：revision 存储必须在**任何读写之前**建好（建表幂等），
   * 并且全进程只有一个包装驱动 —— 下面的设置预热、装配出来的各 feature 都用它。
   */
  const revision = createRevisionStore({ driver: input.driver })
  await runBootStage('sqlite-revision-failed', 'revision-ensure', () => revision.ensure())
  const driver = revision.driver
  const isolatedDriver = revision.isolatedDriver ?? driver
  // 公告已读账 + 门禁账：没注入 storage 就用 `settings` 表做持久层（启动预读，运行期同步读写）。
  // 之前这里缺省是纯内存 ⇒ 冷启动已读状态重置、同一公告反复弹 5 秒强制阅读。
  //
  // main #116：Web 构建的 SQLite 是「内存引擎 + 整库快照」，公告已读 / 门禁账优先直接写宿主 Web Storage；
  // 拿不到 Web Storage 时 `createHostStorage` 返回 null，回落 `settings` 表（真机口径不变）。
  const hostStorage = input.platform === 'web' ? createHostStorage(webStorageArea()) : null
  const storage =
    input.storage ??
    hostStorage ??
    (await createWriteThroughStorage(createSqlSettingsStore(isolatedDriver, () => Date.now()), [
      ANNOUNCEMENT_READ_KEY,
      GATE_BOOK_STORAGE_KEY,
    ]))
  /**
   * 备份加密闸门（P0-04）：启动时**先重探一次能力**（`refreshBackupCryptoCapability`），
   * 再经 `createBackupKeyStore` 读密钥记录（首次运行才生成一把并写回）。
   * 能力不可用 / 密钥记录损坏 / 读不出来 —— 一律抛 ⇒ 装配失败关闭并带真实原因，
   * 绝不「退化成明文备份」，也不「读坏就重建一把」（重建会让已有备份永久打不开）。
   */
  /**
   * 加密引擎的选择发生在**读密钥之前**：闸门（能力自检）与端口（真加密）必须是同一份实现。
   * 原生宿主缺省 = 没有（Node / 没有原生实现的宿主），此时行为与引入本字段之前逐字相同。
   */
  const backupCrypto =
    input.backupCrypto ??
    createMobileBackupCrypto(input.backupCryptoHost == null ? {} : { nativeHost: input.backupCryptoHost })
  /**
   * 口令 / 盐的随机源 = **本次选中的加密引擎**的 `randomBytes`。
   *
   * 这一条是真机硬阻塞的修复：Hermes 没有 `globalThis.crypto`，以前只认宿主 `getRandomValues`，
   * 于是「引擎自检通过（原生 quick-crypto 可用）、密钥却生成失败」⇒ 首启选择之后仍然装配失败。
   * 引擎的 CSPRNG 已在自检里验过（两次取样必须不同），用它造口令/盐与造 nonce 是同一份随机源；
   * WebCrypto 引擎那条路的 `randomBytes` 同样走宿主 `getRandomValues`，行为逐字不变。
   */
  /**
   * Web 非安全上下文（http 非 localhost）没有 `crypto.subtle`：**只有 Web** 允许主界面照常启动，
   * 备份加密能力显式标「不可用」：端口 `encrypt`/`decrypt` 一律抛 `unavailable`（适配器返回
   * `crypto-unavailable`，绝不写明文、不返回假密文），并经 `onDegraded` 给用户一句明确提示。
   * Native（含注入了原生宿主的任何平台）保持 fail-closed：自检不过照旧整页抛错。
   * 能力自检仍然是真探测；只有「probe 明确 unavailable」才走这条，其它异常（密钥槽损坏等）照抛。
   */
  const bootCapability =
    input.platform === 'web' && input.backupKeyRef === undefined && backupCrypto.kind === 'webcrypto'
      ? await backupCrypto.probe()
      : null
  const backupUnavailable = bootCapability !== null && !bootCapability.available ? bootCapability : null
  if (backupUnavailable !== null) {
    console.warn('[boot] 备份加密不可用（Web 非安全上下文），主界面继续启动；备份读写一律失败关闭', {
      reason: backupUnavailable.reason,
    })
    input.onDegraded?.('backupCryptoUnavailableInsecureContext')
  }
  const effectiveBackupCrypto: MobileBackupCrypto =
    backupUnavailable === null
      ? backupCrypto
      : { ...backupCrypto, crypto: createUnavailableBackupCrypto(backupUnavailable) }
  const cryptoEngine = backupCrypto.engine
  const backupKeyRef =
    backupUnavailable !== null
      ? UNAVAILABLE_BACKUP_KEY_REF
      : await resolveBackupKeyRefAtBoot({
        secureStore: input.secureStore,
        // 原生引擎自检走引擎本身（Hermes 没有 subtle 也能过）；Web 路径已在上文完成同轮 probe 时直接复用结论，避免启动期连跑两次 PBKDF2。
        probe: bootCapability !== null ? async () => bootCapability : backupCrypto.probe,
        ...(cryptoEngine === undefined ? {} : { randomBytes: (length: number) => cryptoEngine.randomBytes(length) }),
        ...(input.backupKeyRef === undefined ? {} : { injected: input.backupKeyRef }),
      })
  const built = assembleFullFeaturePorts({ ...input, storage, backupKeyRef, revision, backupCrypto: effectiveBackupCrypto })
  // Ownership checks run inside journaled session writes. Finish their idempotent
  // DDL first: on Web, connection-level exec cannot reacquire a snapshot lock
  // already held by that write. Main records and journal still commit together.
  await runBootStage('sqlite-schema-failed', 'sqlite-schema', () => built.wire.ensureScopeOwnershipSchemaAtBoot())
  /**
   * P0-05 复审第 2 条：**在开放任何业务写入之前**结清上次停在 `applying` 的导入事务。
   *
   * 为什么卡在这里：装配函数已经把全部端口造好（会写主库的口都在里面），但它们此刻还没
   * 交给任何人；再晚一步（交给 UI 之后）就退化成复审批评的「先让用户在半截数据上写，再补偿」。
   * 结清失败 ⇒ 这里抛 ⇒ 装配失败 ⇒ 启动流程拒绝进入正常模式（不静默继续）。
   *
   * 边界：这一步之前唯一发生过的写入是 announcement 已读账的预热（`settings` 表），
   * 它不参与导入 journal，也不在导入激活的目标集合里。
   */
  // ── S05：CAS 宿主必须在 applySqliteSchema 之后、settlePendingImport 第一次仓储读取前迁出。
  // Web 明确选择 SQLite BLOB 时，同一列存的是正式原件；端口缺失本身不是跳过的理由。
  if (input.platform === 'web' && input.originalStorage === 'sqlite-blob' && input.durableFiles === undefined) {
    input.onWireEvent?.('migration:skipped', { reason: 'web-sqlite-blob' })
  } else {
    const migration = await runBootStage('file-objects-migration-failed', 'file-objects-migration', () =>
      built.wire.runFileObjectsMigrationAtBoot(),
    )
    if (migration.remaining > 0) {
      // 迁不完（例如 halt 策略停在冲突行）：如实上报，不假装迁完了；旧 BLOB 一个字节都没清。
      console.warn('[boot] 文件对象迁出未完成', {
        migrated: migration.migrated,
        remaining: migration.remaining,
        rounds: migration.rounds,
      })
    }
  }
  await runBootStage('pending-import-settle-failed', 'pending-import-settle', () => built.settlePendingImport())
  await chatRequestPreferences.bindReasoningStore(createSqlSettingsStore(isolatedDriver, () => built.clock.now()))
  /**
   * 压缩产物的读取口：`RootEnvironment` / `FeaturePorts` 的形状不在本切片写域里（扩不了字段），
   * 而呈现层（折叠条 / 纠偏入口 / 摘要视图）要拿 M5 记忆桥与切号事务。所以装配完就填进模块级持有者，
   * 由 `readCompactionAssembly()` 交给它 —— 与 `chatRequestPreferences` 的持有者同一套做法。
   * 填在这一步（结清导入事务之后、任何界面代码拿到环境之前）：拿不到就是没装配完，消费方必须拒绝。
   */
  compactionAssemblyRef = built.compactionAssembly
  const nowMs = () => built.clock.now()

  /**
   * 会话自动标题：首轮回答结束后由页面触发一次（见 `app/index.tsx`）。
   * 端点与 Key 口径和聊天 transport 完全同一份，避免标题请求打到一个来源、正文打到另一个。
   */
  const generateSessionTitle = createMobileTitleGenerator({
    network: input.network,
    baseUrl: input.baseUrl,
    resolveEndpoint: () => built.resolveModelEndpoint(true),
    readApiKey: built.readModelApiKey,
    isResponsesUnsupported: built.isChatCompletionsPreferred,
    shortCircuitMaxChars: 12,
  })

  const sqliteSlot = input.sqliteSlot ?? createDefaultSqliteSlotPorts(driver, nowMs)

  /**
   * P0-06 消费点：旧库端口「是谁给的」决定这一版能不能建空库。
   *
   * 没注入真实只读探测口时**不编造事实** —— 缺省是 `unknown`（`sourceSnapshot()` 报
   * `available: false` + `legacy-store-unprobed`），F15 判定在第 4 步 refuse，
   * `mayInitializeEmptyDatabase = false`，boot 状态机里因此根本没有「初始化空库」这条边。
   * 三态在这里严格分开，**只有 `absent` 允许初始化空库**：
   *   · `absent`  → allow-initialize（调用方必须显式注入 `createAbsentLegacyIdbSlotPorts()`）；
   *   · `present` → require-migration（有旧库就必须迁，不许建空库）；
   *   · `unknown` → enter-safe-mode（禁止建空库 + 上报**真实原因**，不是一句「启动失败」）。
   */
  const nativeBridge = input.nativeBridge
  let bridgeSource: LegacyIdbSlotPortsWithProbe | undefined
  let bootSqlite = sqliteSlot
  if (nativeBridge !== undefined) {
    const { last, committedAt, staging } = await runBootStage('native-bridge-verify-failed', 'native-bridge-verify', () =>
      readVerifiedNativeBridgeCommit(driver, nativeBridge),
    )
    const witness = async (): Promise<StorageWitness> => {
      const existing = await sqliteSlot.witness()
      if (existing.unavailable || existing.committedAt || existing.hasData) return existing
      // An independent F15 attempt is adjudicated on its own evidence, never repaired by the bridge.
      if (await sqliteSlot.journalStore.read(migrationBoot.JOURNAL_KEY) !== undefined ||
          await sqliteSlot.stateStore.read(migrationBoot.STATE_KEY) !== undefined) return existing
      return { committedAt, migratedFrom: String(last.sourceVersion), hasData: false }
    }
    bootSqlite = { ...sqliteSlot, witness }
    if (nativeBridge.markerAttemptId !== undefined) {
      // No WebView check this launch. Use the verified source snapshot, *not* an absent old DB.
      const recordCount = await staging.count('sessions')
      bridgeSource = {
        source: unknownLegacySource(),
        sourceSnapshot: async () => ({ available: true, version: last.sourceVersion, recordCount, probe: 'ok' }),
        probe: async () => ({ kind: 'present', version: last.sourceVersion, recordCount }),
      }
    }
  }
  const legacySlot: LegacyIdbSlotPorts =
    bridgeSource ??
    input.legacySource ??
    (input.legacyProbe === undefined
      ? createEmptyLegacyIdbSlotPorts()
      : legacySlotFromProbe(input.legacyProbe))
  const legacyState = await probeLegacySlot(legacySlot)
  if (legacyProbeAction(legacyState) === 'enter-safe-mode') {
    // 上报真实原因（logcat 可 grep `[boot] 旧库`）：诊断看到的是「没探测到旧库状态」，
    // 而不是含糊的「启动失败」。用户可见的提示由 F15 的 refuse 决定，两者在说同一件事。
    console.warn('[boot] 旧库状态无法确认 ⇒ 禁止初始化空库，进入安全模式', {
      reason: legacyProbeReason(legacyState),
    })
  }

  // 槽位工厂在 `assembleMobilePorts()` 里才被调用，这里只把「解析好的实现」放进去。
  pending.sqlite = bootSqlite
  pending.legacy = legacySlot

  const seed: EnvironmentSeed = {
    platform: input.platform,
    features: built.features,
    snapshot: built.snapshot,
    clock: built.clock,
    ids: built.ids,
    checksum: built.checksum,
    ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
  }

  const ports = await runBootStage('port-assembly-failed', 'feature-ports', () => assembleMobilePorts(registry, seed))
  // Keep platform image services lazy; startup (including Web and recovery) need not load the decoder.
  const defaultBackgroundMedia: DefaultBackgroundMedia = {
    discardPicked: async (uri) =>
      (await import('./defaultChatBackgroundNative.js')).nativeDefaultBackgroundMedia.discardPicked(uri),
    compressPicked: async (uri, size) =>
      (await import('./defaultChatBackgroundNative.js')).nativeDefaultBackgroundMedia.compressPicked(uri, size),
    preparePreview: async (bytes, mime) =>
      (await import('./defaultChatBackgroundNative.js')).nativeDefaultBackgroundMedia.preparePreview(bytes, mime),
  }
  if (
    input.platform === 'web' &&
    typeof window !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  ) {
    setSessionBackgroundImageBackend(
      createWebSqliteSessionBackgroundImageBackend(driver, nowMs),
    )
  } else if (input.platform === 'web') {
    setSessionBackgroundImageBackend(undefined)
  } else {
    setSessionBackgroundImageBackend(
      createSqliteSessionBackgroundImageBackend(driver, nowMs, {
        preparePreview: async (bytes, mime) =>
          (await import('./defaultChatBackgroundNative.js')).nativeSessionBackgroundPreviewMedia.preparePreview(bytes, mime),
      }),
    )
  }
  await restoreOfflineTelemetry().catch(() => 0)
  // 迁移和导入结清之后注册调度器。首次 tick 可能执行备份和归档验证，让它在后台完成。
  void built.wire.startBackupSchedulerAtBoot().catch((error: unknown) => {
    console.warn('[boot] 自动备份调度启动失败', {
      reason: error instanceof Error ? error.message : String(error),
    })
  })
  return {
    platform: input.platform,
    // 消费网关基址在装配入口就已按平台解析（Web = 本页 origin，原生 = 配置绝对地址），
    // 这里原样交给容器，供 `presentation/models` 装配 `/api/v1/keys` 网关用。
    // 不在这里改写成别的值：解析口径只有 `app/_layout.tsx` 的 `resolveConsumeBaseUrl()` 一处。
    consumeBaseUrl: input.baseUrl,
    // 「数据库版本」读真值：`PRAGMA user_version` 是库级版本，和 `schema_tables` 的每表版本不是一回事。
    // 读失败返回 null，设置页照旧显示「读不到」—— 不拿目标版本冒充当前版本。
    ports: {
      ...ports,
      readDatabaseVersion: () => readSqliteUserVersion(driver),
      ...(input.platform === 'web' ? {} : {
        defaultChatBackground: createDefaultChatBackgroundPort(driver, nowMs, defaultBackgroundMedia),
      }),
      generateSessionTitle,
      readResponsesImageCapability: built.readResponsesImageCapability,
      preuploadResponsesImageCas: built.preuploadResponsesImageCas,
      readManagedModelApiKey: built.readModelApiKey,
      readManagedModelDirectory: built.readManagedModelDirectory,
      readModelPricing: built.readModelPricing,
      readRecordedUsage: built.readRecordedUsage,
      feedbackPreview: built.feedbackPreview,
      feedbackSubmit: built.feedbackSubmit,
      feedbackReport: built.feedbackReport,
      telemetry: built.telemetry,
      onBillingAnomaly: built.onBillingAnomaly,
      storageSummary: built.storageSummary,
    },
    ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
  }
}

// ───────────────────── W17-Lane1：Web 启动期的「旧库 → 主库」迁移 ─────────────────────
//
// 为什么要在这里装配、而不是在 `_layout.tsx` 里就地拼：桥接迁移要 9 个端口（读源、旧设置、
// staging、磁盘余量、journal、时钟、id、校验、搬运端）。壳层只应该决定「用哪个 IDBFactory、
// 哪条 SQLite 连接、哪个文本存储」，其余由 `createBridgeRuntime` 统一给默认实现。
//
// Web 上的三个具体选择：
//   · journal：主库 `settings` 表里的一个键（`createSqlTextStore(driver, 'bridge')`）——
//     与主库同库同事务域，进程被杀不会出现「journal 说成功、主库空」的两本账；
//   · 旧设置：宿主 `localStorage` 里的 `chat-demo:*`（新壳读设置仍是同一批键，所以这些值
//     **不需要**搬迁就已经生效；这里读它们只是为了进快照与对账留证）；
//   · 磁盘余量：`navigator.storage.estimate()`。

/** 旧壳设置键前缀。与 `src/services/settings.ts` 的 `KEYS` 同前缀（那边是逐键常量，没有清单可枚举）。 */
const LEGACY_SETTINGS_KEY_PREFIX = 'chat-demo:'

/** `localStorage` 可枚举形态（`HostStorageArea` 只声明了 get/set/remove）。 */
type EnumerableStorageArea = HostStorageArea & { readonly length?: number; key?(index: number): string | null }

/**
 * 旧壳设置的整批快照。
 *
 * 为什么按前缀扫 `localStorage` 而不是抄一份键清单：旧壳的设置键分散在多个版本里，
 * 抄一份就一定会漏掉别人后来加的键，而漏掉的键在快照里表现为「用户从没设过」——
 * 那是**静默丢失语义**。拿不到可枚举接口时返回空集合（此时快照只少一份证据，
 * 不影响任何用户数据：这些设置本来就还在 localStorage 里、新壳照读不误）。
 */
export const readLegacyWebSettings = (area: EnumerableStorageArea | null): Record<string, string> => {
  const out: Record<string, string> = {}
  if (area === null) {
    return out
  }
  const length = typeof area.length === 'number' ? area.length : 0
  const keyOf = area.key?.bind(area)
  if (keyOf === undefined) {
    return out
  }
  for (let index = 0; index < length; index += 1) {
    const key = keyOf(index)
    if (typeof key !== 'string' || !key.startsWith(LEGACY_SETTINGS_KEY_PREFIX)) {
      continue
    }
    const value = area.getItem(key)
    if (typeof value === 'string') {
      out[key] = value
    }
  }
  return out
}

/**
 * 磁盘余量：`navigator.storage.estimate()`。
 *
 * 为什么查不到时**不**抛错（端口注释的口径是「查不出来要抛」）：这个判断只在 Web 启动路径上，
 * 而抛错的后果是「这台浏览器永远进不了主界面」，用户手里的旧数据就此打不开 —— 比空间不足更糟。
 * 空间真的不够时，写入会以 SQLite 错误的形式失败，走的还是同一条**显式失败 + 整体回滚**的路，
 * 不会静默损坏。原生侧仍由文件系统的真实余量端口负责（那条路径没有「查不出来」的情形）。
 */
const webDiskSpace = (): { freeBytes(): Promise<number> } => ({
  freeBytes: async () => {
    const storage = (globalThis as unknown as { navigator?: { storage?: { estimate?: () => Promise<{ quota?: number; usage?: number }> } } })
      .navigator?.storage
    if (typeof storage?.estimate !== 'function') {
      return Number.MAX_SAFE_INTEGER
    }
    // StorageManager methods require their receiver in browsers.
    const result = await storage.estimate()
    const quota = typeof result.quota === 'number' ? result.quota : Number.MAX_SAFE_INTEGER
    const usage = typeof result.usage === 'number' ? result.usage : 0
    return Math.max(0, quota - usage)
  },
})

export type WebLegacyBridgeBootInput = {
  readonly driver: SqliteDriverPort
  /** 宿主 `indexedDB`（Web）。注入而非取全局：单测与演练可以换成 fake-indexeddb。 */
  readonly indexedDb: IDBFactory
  readonly now?: () => number
}

/**
 * 启动期跑一次「旧 IDB → 主库」的迁移，返回**可判定的结局**（不抛错）。
 *
 * 调用口径（`_layout.tsx`）：
 *   · 只有旧库证据是 `name-present-unproven`（库名在、但不能证明是本壳自己建的）时才调；
 *   · `migrated` / `already-migrated` → 可以让装配把「旧库待导入」当作不存在，进主界面；
 *   · `refused` / `failed` → **什么都不给**，让装配层照旧失败关闭（救援页）。此时旧库原样还在，
 *     用户可以导出备份 —— 这正是「不完整即失败」要保住的那条出路。
 */
export const runWebLegacyBridgeAtBoot = async (
  input: WebLegacyBridgeBootInput,
): Promise<legacyBridge.LegacyMigrationOutcome> => {
  const now = input.now ?? (() => Date.now())
  const runtime = await legacyBridge.createBridgeRuntime({
    driver: input.driver,
    legacyFactory: input.indexedDb,
    journalStore: createSqlTextStore(input.driver, 'bridge', now),
    settings: { readAll: async () => readLegacyWebSettings(webStorageArea() as EnumerableStorageArea | null) },
    verifyCommittedWebReplay: true,
    disk: webDiskSpace(),
    now,
  })
  return legacyBridge.migrateLegacyIdbToMain(runtime)
}

export function activateNativeCryptoSha256(
  host: FullMobileHostInput['backupCryptoHost'] | null | undefined,
): boolean {
  if (host?.api && typeof host.api.createHash === 'function') {
    const createNativeHash = host.api.createHash.bind(host.api)
    return registerNativeSha256StreamFactory(() => {
      const handle = createNativeHash('sha256')
      return {
        update: (chunk) => {
          handle.update(chunk)
        },
        digest: () => String(handle.digest('hex')).toLowerCase(),
      }
    })
  }
  return false
}
