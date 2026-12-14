/**
 * F01–F15 的**端口分组** —— composeRoot 装配 15 个 feature 用例容器时需要的全部注入点。
 *
 * 为什么把端口按 feature 分组，而不是把三十几个字段平铺进 MobilePorts：
 *   · 平铺之后「哪个端口喂给哪个 feature」就散在装配代码里，看不出数据归属（03 §2.1 要求归属清楚）；
 *   · 分组之后，一个 feature 的依赖形状**只有一处定义**，装配失败时错误信息也能直接说
 *     「features.sessions.store 缺了」，而不是「某个 repo 是 undefined」。
 *
 * 形状的来源全部用 `Parameters<typeof 公开用例>[n]` 从各模块的**公开入口**推出来（D01：外部只能
 * 从 `src/features/<x>/index.ts` 拿东西），这样 feature 侧加一个必填依赖，这里编译期就红，
 * 不会出现「两边各写一份形状、慢慢漂移」。
 *
 * 失败关闭（公约第 4 条）：本文件只做**检查**，不提供任何默认实现。缺端口就是装配失败，
 * 绝不塞一个空对象让用例跑到运行时才炸。
 */
import type {
  AccountsService,
  AuthSessionProvider,
  AuthenticatedTransport,
  SessionStorePort as AccountSessionStorePort,
  Sub2ApiAuthGateway,
} from '@jingluo/account'
import type {
  ConsumeGateway,
  PayGateway,
  PurchasesServiceView,
  WalletService,
} from '@jingluo/billing'
import type { addAttachment } from '@jingluo/core/assets'
import type { listAnnouncements, markAnnouncementRead } from '../../../../src/features/announcements/index.js'
import type { ChatPorts } from '../../../../src/features/chat/index.js'
import type { backupNow, getProtectionStatus, restoreRecoveryPoint } from '@jingluo/core/data-protection'
import type { RecoveryPointCatalog } from '@jingluo/core/data-protection'
import type { previewFeedback, submitFeedback } from '../../../../src/features/feedback/index.js'
import type { AppendImportInput, AppendImportResult, ExistingTarget, commitImport, exportHistory } from '@jingluo/core/history'
import type { LegacyBackupImportCapability } from './adapters/legacyBackupImport.js'
import type { MemoryDeps } from '../../../../src/features/memory/index.js'
import type { MessageClock, MessageIdPort, SessionExistencePort } from '../../../../src/features/messages/index.js'
import type { ModelsDeps } from '../../../../src/features/models/index.js'
import type {
  SessionClock,
  SessionIdSource,
  SessionMemoryPort,
  SessionStorePort,
} from '../../../../src/features/sessions/index.js'
import type { SettingsDeps } from '../../../../src/features/settings/index.js'
import type { checkForUpdate, openUpdate } from '../../../../src/features/updates/index.js'
import type { InviteAffPort } from '../presentation/wallet/InviteAffPort.js'

/**
 * 15 个 feature 的键。**顺序照 03 §2.1 的 F 编号**，测试与诊断都按这个顺序读。
 * 这里的键就是 `src/features/` 下的 15 个目录，一个不多一个不少（多一个说明有人偷偷加了第 16 个模块）。
 */
export const MOBILE_FEATURE_KEYS = [
  'accounts',
  'announcements',
  'attachments',
  'chat',
  'dataProtection',
  'feedback',
  'history',
  'memory',
  'messages',
  'models',
  'purchases',
  'sessions',
  'settings',
  'updates',
  'wallet',
] as const
export type MobileFeatureKey = (typeof MOBILE_FEATURE_KEYS)[number]

type HistoryCommitInput = Parameters<typeof commitImport>[0]

export type PrepareHistoryImport = (document: HistoryCommitInput['document'], strategy?: HistoryCommitInput['plan']['strategy']) => Promise<{
  readonly existing: ExistingTarget
  readonly commit: (input: Omit<HistoryCommitInput, 'document'>) => ReturnType<typeof commitImport>
}>

export type BackupProgressSnapshot = {
  readonly stage: 'sessions' | 'attachments' | 'verify' | 'commit'
  readonly completed: number
  readonly total: number
}

export type FeaturePorts = {
  /** F01 accounts：`@jingluo/account` 账号服务、认证网关、鉴权传输器、会话读口与托管 Key 写口。 */
  readonly accounts: {
    readonly service: AccountsService
    readonly gateway: Sub2ApiAuthGateway
    readonly transport: AuthenticatedTransport
    readonly sessionProvider: AuthSessionProvider
    /**
     * **托管模型 Key 的写入口** —— 只交出 `SessionStorePort.writeModelKey` 这一项。
     *
     * 为什么端口上有它：托管 Key 的读侧早就在端口面上（`sessionProvider.getModelApiKey()` /
     * 装配层的 `readModelApiKey()`），写侧却只活在适配器里（`adapters/accounts.ts` 的 `store`），
     * 于是「端口面比适配器面窄」：任何要替账号写托管 Key 的地方（v16 真机现场的装配级回归、
     * 将来的「用户自带 Key 转托管」）都只能去摸适配器对象，或者干脆摸不到。
     *
     * 为什么只 pick 一项、而不是把整个 `SessionStorePort` 透出去：端口比实现窄是本仓的既定口径
     * （见 `src/features/sessions/ports/sessionStore.ts` 的头注）。会话读写 `readSession` /
     * `writeSession` / `dropSession` / `listAccountIds` 带上「切号作用域守卫」的语义，归
     * `AccountsService` 自己管；把它们摆到端口面上等于允许任何调用方绕过 epoch 状态机改会话。
     * 装配层按成员逐项转发（`{ writeModelKey: (…) => accounts.store.writeModelKey(…) }`），
     * 所以运行时端口对象上也只有这一个方法，不会漏出适配器对象。
     */
    readonly store: Pick<AccountSessionStorePort, 'writeModelKey'>
  }
  /** F02 announcements：公告端点 + 「已读」标记存储。 */
  readonly announcements: {
    readonly port: Parameters<typeof listAnnouncements>[0]['port']
    readonly store: Parameters<typeof markAnnouncementRead>[1]['store']
    /** 门禁账（强制阅读 5 秒的「已读过」账）的持久读写面；缺省 = 不落盘（仅内存账）。 */
    readonly gateBook?: {
      read(): Readonly<Record<string, number>>
      write(book: Readonly<Record<string, number>>): void
    }
  }
  /** F03 attachments：附件端口组（文件/解析/上传）+ 引用计数 + 内容哈希。 */
  readonly attachments: Parameters<typeof addAttachment>[0]
  /** F04 chat：会话存储 + 轮次注册表 + 传输 + 取消 + 计划端口。 */
  readonly chat: ChatPorts
  /**
   * F05 data-protection（= 03 §2.1 的 F15）：快照目录 + 备份前置守卫 + 恢复端口 + 状态证据端口。
   * 「有没有本地备份 / 有没有异地副本」这类证据缺省时状态只报 `unknown` —— 不猜。
   */
  readonly dataProtection: {
    /** 恢复点目录（list + preview）：F15 的 backup / points / restore 都要它，所以给完整接口。 */
    readonly catalog: RecoveryPointCatalog
    readonly guard: Parameters<typeof backupNow>[0]['guard']
    readonly restore: Parameters<typeof restoreRecoveryPoint>[1]['port']
    readonly status: Omit<Parameters<typeof getProtectionStatus>[0], 'catalog'>
    /** 可选实时备份进度订阅（用于设置页展示会话/附件/校验进度，不阻塞业务逻辑）。 */
    readonly subscribeProgress?: (listener: (progress: BackupProgressSnapshot | null) => void) => () => void
  }
  /** F06 feedback：预览端口（脱敏 + 诊断）与提交端口（运输）。 */
  readonly feedback: {
    readonly preview: Parameters<typeof previewFeedback>[1]
    readonly submit: Omit<Parameters<typeof submitFeedback>[1], 'preview'>
    /** 本地日志维护（可选：缺了就没有「清空本地日志」，不是缺端口）。 */
    readonly logs?: { readonly clear: () => Promise<void> }
  }
  /** F07 history：导出读口 + 导入事务 + 导入保护（限额/预检）。 */
  readonly history: {
    readonly export: Parameters<typeof exportHistory>[0]
    readonly commit: Parameters<typeof commitImport>[1]
    readonly protection: Parameters<typeof commitImport>[2]
    readonly append?: (input: AppendImportInput) => Promise<AppendImportResult>
    readonly prepareImport?: PrepareHistoryImport
  }
  /** Dedicated manual old Jingluo backup-set import; absent on unsupported hosts. */
  readonly legacyBackupImport?: LegacyBackupImportCapability
  /** F08 memory：只读原文端口 + 派生记忆存储 + 时钟 + id。 */
  readonly memory: MemoryDeps
  /** F09 messages：时钟 + id + 「会话是否存在」查询端口。 */
  readonly messages: {
    readonly clock: MessageClock
    readonly ids: MessageIdPort
    readonly sessions: SessionExistencePort
  }
  /** F10 models：渠道目录 + 凭证 + 探活传输 + 当前选择存储。 */
  readonly models: ModelsDeps
  /** F11 purchases：`@jingluo/billing` 持久化订单与支付服务。 */
  readonly purchases: {
    /**
     * 生产路径只给**受限视图**（`PurchasesServiceView` = `Omit<PurchasesService,'applyVerifiedCallback'>`）：
     * `applyVerifiedCallback` 只认调用方的布尔 `signatureVerified`，而移动端没有任何可信 host 验签边界，
     * 所以它不出现在容器上（类型 + 运行时都不出现，运行时由 `purchasesDeps.toPurchasesServiceView()` 逐成员转发保证）。
     * 将来若真有受信 host 回调，必须在该 host 边界验签后经单独命名的受信端口接入。
     */
    readonly service: PurchasesServiceView
    readonly payGateway: PayGateway
  }
  /** F12 sessions：会话仓储 + 时钟 + id + 分组翻译（i18n 由 Presentation 注入）。 */
  readonly sessions: {
    readonly store: SessionStorePort
    readonly writeDeletionTombstones?: (rows: readonly unknown[]) => Promise<unknown>
    readonly clock: SessionClock
    readonly ids: SessionIdSource
    /** 分组标签：只接受字符串键、返回可直接展示的文字（翻译实现属 Presentation）。 */
    readonly translate: (key: string) => string
    /** 删除会话时清该会话的记忆（`deleteSession` 的 `memory` 端口）；缺省 = 不清（`cleared:false`，如实）。 */
    readonly memory?: SessionMemoryPort
    /** 「一天的起点」：缺省按各模块内置的本地日界算。 */
    readonly startOfDay?: (atMs: number) => number
  }
  /** F13 settings：唯一一个键值存储端口（读/写/恢复默认都过它）。 */
  readonly settings: SettingsDeps
  /** F14 updates：清单端口 + 安装器（渠道与验签门禁在 AppUpdatePort 那一层）。 */
  readonly updates: {
    readonly manifest: Parameters<typeof checkForUpdate>[0]['port']
    readonly installer: Parameters<typeof openUpdate>[0]['installer']
  }
  /** F15 wallet：`@jingluo/billing` 钱包服务与消费侧网关。 */
  readonly wallet: {
    readonly service: WalletService
    readonly gateway: ConsumeGateway
  }
  /** 「我的邀请」数据口（`GET /api/v1/user/aff`，JWT，用户维度；可选）。 */
  readonly inviteAff?: InviteAffPort
}

/**
 * 每个分组**必须有**的成员名。检查口径与平台端口一致：函数查 typeof、对象查存在，
 * 一次把全部缺失项列出来再抛（修一个跑一次的循环没人受得住）。
 *
 * 可选成员（`sessions.startOfDay`）刻意不列：缺了就是「用内置日界」，不是缺端口。
 */
export const FEATURE_PORT_REQUIREMENTS: Readonly<Record<MobileFeatureKey, readonly string[]>> = {
  accounts: ['service', 'gateway', 'transport', 'sessionProvider', 'store'],
  announcements: ['port', 'store'],
  attachments: ['port', 'refs', 'hash'],
  chat: ['store', 'registry', 'transport', 'newCancellation', 'plan', 'canContinue'],
  dataProtection: ['catalog', 'guard', 'restore', 'status'],
  feedback: ['preview', 'submit'],
  history: ['export', 'commit', 'protection'],
  memory: ['transcript', 'store', 'clock', 'ids'],
  messages: ['clock', 'ids', 'sessions'],
  models: ['catalog', 'credentials', 'transport', 'selection'],
  purchases: ['service', 'payGateway'],
  sessions: ['store', 'clock', 'ids', 'translate'],
  settings: ['store'],
  updates: ['manifest', 'installer'],
  wallet: ['service', 'gateway'],
}

const isMissing = (value: unknown): boolean => value === undefined || value === null

/**
 * 端口分组完整性检查。**只检查、不兜底**：缺一项就抛，错误信息带上 `features.<模块>.<成员>`，
 * 让「谁该补什么」一眼可读。
 */
export const assertFeaturePorts = (ports: FeaturePorts | undefined): void => {
  if (isMissing(ports)) {
    throw new TypeError('composeRoot：缺少端口 features（F01–F15 的端口分组，装配层不做默认实现兜底）')
  }
  const groups: Record<string, unknown> = ports as unknown as Record<string, unknown>
  const missing: string[] = []
  for (const feature of MOBILE_FEATURE_KEYS) {
    const group = groups[feature]
    if (isMissing(group)) {
      // 整组缺失只报组名：再逐成员报一遍等于同一件事说两次。
      missing.push(feature)
      continue
    }
    const members: Record<string, unknown> = group as Record<string, unknown>
    for (const member of FEATURE_PORT_REQUIREMENTS[feature]) {
      if (isMissing(members[member])) {
        missing.push(`${feature}.${member}`)
      }
    }
  }
  if (missing.length > 0) {
    throw new TypeError(
      `composeRoot：缺少端口 ${missing.join(', ')}（features 分组：装配层不做默认实现兜底）`
    )
  }
}
