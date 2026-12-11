/**
 * 设置页 **12 个区块的最终状态映射**（子项 A 的核心）。
 *
 * 上一版这里是一句 `const SETTINGS_PORTS: SettingsScreenPorts = {}` —— 空对象意味着每个区块都
 * 显示「未接线：缺少 X」并且按钮 disabled。那对用户是**最坏**的一种告知：它说明「坏了」，
 * 却不说「本版根本不打算做这件事，原因是什么」。本文件把这件事变成一张**机械可核对**的表：
 *
 *   · 每个区块的最终状态只有两种：`wired`（已接真实实现）或 `unsupported`（本版不支持 + 原因）；
 *   · `unsupported` 的 `reasonKey` 在类型层面**不能为 null**（写成联合类型，不是运行时检查）——
 *     「不支持但不说为什么」在编译期就写不出来；
 *   · 状态由**能力是否装配**推出来（`requires` × 注入的 ports），不是硬编码的 if 链：
 *     将来接线时只要把端口放进对象，对应区块自动变 `wired`，不需要改这个文件。
 *
 * 为什么 `appearance` / `dataProtection` / `storage` 是 `wired`：它们**没有外部端口依赖**——
 * 第一个是本地偏好（`settingsViewModel` 的 reducer 已有真实现），第二个是路由跳转意图，
 * 第三个是「读事实并把读不到如实显示」的纯展示（读不到 ≠ 已接失败，见 `storageMigrationStatus`）。
 * 其余九个区块依赖 SecureStore 槽 / 网关 / 传输 / 采集 / 会话库清空入口，全部属 P4 装配点。
 *
 * #96：原来这张表里还有一个 `streamFlush`（「流式刷新节奏」）区块，标成 `wired`。基准 `92b87a24`
 * 没有这个控件，设置页也从没渲染过它（`SettingsScreen` 只按 id 取 `feedback` / `sessions` 这些），
 * 所以那是一行只在表里存在、用户看不见的死区块 —— 连同它背后的夹取/落盘管道一起删掉。
 *
 * 本文件纯函数、零 import 副作用（只 import 危险动作表与类型），可 node:test 直接加载。
 */
import type { DangerousActionId } from './dangerousAction.js'

/** 12 个区块，顺序即界面顺序（先「能用的」，再「要外部能力的」，最后「破坏性动作」）。 */
export const SETTINGS_BLOCK_IDS = [
  'models',
  'accounts',
  'redeem',
  'ledger',
  'orders',
  'updates',
  'feedback',
  'appearance',
  'dataProtection',
  'storage',
  'history',
  'sessions',
] as const
export type SettingsBlockId = (typeof SETTINGS_BLOCK_IDS)[number]

/** 12。写成常量并断言（用例会核对），避免将来增删区块时「报告说 12 个、界面有 13 个」。 */
export const SETTINGS_BLOCK_COUNT = SETTINGS_BLOCK_IDS.length

/** 区块依赖的能力名（= `SettingsPorts` 的键）。写字符串而不是类型，是为了能直接进文案与错误清单。 */
export type SettingsCapability =
  | 'models'
  | 'accounts'
  | 'wallet'
  | 'ids'
  | 'purchases'
  | 'appUpdate'
  | 'feedbackPreview'
  | 'feedbackSubmit'
  | 'historyStore'
  | 'sessionsStore'

/**
 * 端口集合。**本层只检查「在不在」，不调用它们** —— 调用发生在屏幕把 `ok` 交给装配层时。
 * 类型写成 `unknown`：声明成具体接口就意味着本包要 import 那些 feature 的内部类型，
 * 而「本包只认识合同」正是这条纪律（也正是上一版 `{}` 的由来；区别只在于现在**说得清**）。
 */
export type SettingsPorts = Readonly<Partial<Record<SettingsCapability, unknown>>>

export interface SettingsBlockSpec {
  readonly id: SettingsBlockId
  readonly labelKey: string
  /** 需要的全部能力；空数组 = 不依赖外部装配 */
  readonly requires: readonly SettingsCapability[]
  /** 该区块里是否有凭据输入（Key / 卡密）：有则界面只能显示尾号 */
  readonly credentialField: boolean
  /** 该区块携带的危险动作（二次确认门见 dangerousAction.ts） */
  readonly dangerousAction: DangerousActionId | null
}

export const SETTINGS_BLOCK_SPECS: readonly SettingsBlockSpec[] = Object.freeze([
  {
    id: 'models',
    labelKey: 'settings.block.models.label',
    requires: ['models'],
    credentialField: true,
    dangerousAction: 'resetKey',
  },
  { id: 'accounts', labelKey: 'settings.block.accounts.label', requires: ['accounts'], credentialField: false, dangerousAction: null },
  // 兑换必须有幂等键来源：缺它就把「重试」与「第二次兑换」混成一件事
  { id: 'redeem', labelKey: 'settings.block.redeem.label', requires: ['wallet', 'ids'], credentialField: true, dangerousAction: null },
  { id: 'ledger', labelKey: 'settings.block.ledger.label', requires: ['wallet'], credentialField: false, dangerousAction: null },
  { id: 'orders', labelKey: 'settings.block.orders.label', requires: ['purchases'], credentialField: false, dangerousAction: null },
  { id: 'updates', labelKey: 'settings.block.updates.label', requires: ['appUpdate'], credentialField: false, dangerousAction: null },
  {
    id: 'feedback',
    labelKey: 'settings.block.feedback.label',
    requires: ['feedbackPreview', 'feedbackSubmit'],
    credentialField: false,
    dangerousAction: null,
  },
  { id: 'appearance', labelKey: 'settings.block.appearance.label', requires: [], credentialField: false, dangerousAction: null },
  { id: 'dataProtection', labelKey: 'settings.block.dataProtection.label', requires: [], credentialField: false, dangerousAction: null },
  { id: 'storage', labelKey: 'settings.block.storage.label', requires: [], credentialField: false, dangerousAction: null },
  {
    id: 'history',
    labelKey: 'settings.block.history.label',
    requires: ['historyStore'],
    credentialField: false,
    dangerousAction: null,
  },
  {
    id: 'sessions',
    labelKey: 'settings.block.sessions.label',
    requires: ['sessionsStore'],
    credentialField: false,
    dangerousAction: null,
  },
] as const)

/** 能力 → 「本版为什么不支持」的原因 key。缺能力却没有原因 key 的能力在这里编译期就漏不掉。 */
const REASON_BY_CAPABILITY: Readonly<Record<SettingsCapability, string>> = Object.freeze({
  models: 'settings.reason.modelsNotWired',
  accounts: 'settings.reason.accountsNotWired',
  wallet: 'settings.reason.walletNotWired',
  ids: 'settings.reason.idsNotWired',
  purchases: 'settings.reason.purchasesNotWired',
  appUpdate: 'settings.reason.appUpdateNotWired',
  feedbackPreview: 'settings.reason.feedbackNotWired',
  feedbackSubmit: 'settings.reason.feedbackNotWired',
  historyStore: 'settings.reason.historyStoreNotWired',
  sessionsStore: 'settings.reason.sessionsStoreNotWired',
})

export const reasonKeyOfCapability = (capability: SettingsCapability): string => REASON_BY_CAPABILITY[capability]

interface SettingsBlockBase {
  readonly id: SettingsBlockId
  readonly labelKey: string
  /** 便于旧调用方按布尔判断（等价于 status === 'wired'） */
  readonly wired: boolean
  readonly credentialField: boolean
  readonly dangerousAction: DangerousActionId | null
}

export interface WiredSettingsBlock extends SettingsBlockBase {
  readonly status: 'wired'
  readonly wired: true
  /** 已接：没有「原因」可说 */
  readonly reasonKey: null
  readonly missingCapabilities: readonly []
}

export interface UnsupportedSettingsBlock extends SettingsBlockBase {
  readonly status: 'unsupported'
  readonly wired: false
  /** 本版不支持的**具体原因**；类型层面不允许 null */
  readonly reasonKey: string
  readonly missingCapabilities: readonly SettingsCapability[]
}

export type SettingsBlockView = WiredSettingsBlock | UnsupportedSettingsBlock

const isPresent = (value: unknown): boolean => value !== undefined && value !== null

/**
 * 把「注入了哪些端口」映射成 12 个区块的最终状态。
 *
 * 空对象 `{}`（当前装配点）得到：4 个 `wired` + 9 个 `unsupported`（各带自己的原因）。
 * 注意 `unsupported` 不是「未接线」的同义词：文案说的是「本版不提供 + 缺哪个能力 + 为什么不能做」。
 */
export const resolveSettingsBlocks = (ports: SettingsPorts = {}): readonly SettingsBlockView[] =>
  SETTINGS_BLOCK_SPECS.map((spec): SettingsBlockView => {
    const missing = spec.requires.filter((capability) => !isPresent(ports[capability]))
    if (missing.length === 0) {
      return {
        id: spec.id,
        labelKey: spec.labelKey,
        status: 'wired',
        wired: true,
        reasonKey: null,
        missingCapabilities: [],
        credentialField: spec.credentialField,
        dangerousAction: spec.dangerousAction,
      }
    }
    return {
      id: spec.id,
      labelKey: spec.labelKey,
      status: 'unsupported',
      wired: false,
      // 单一能力缺失 → 报那个能力的专门原因；多个缺失 → 一条总原因 + 下方清单
      reasonKey: missing.length === 1 ? reasonKeyOfCapability(missing[0]) : 'settings.reason.multipleNotWired',
      missingCapabilities: missing,
      credentialField: spec.credentialField,
      dangerousAction: spec.dangerousAction,
    }
  })

/**
 * 上一版的占位口径。**不允许**再出现在任何区块上（用例逐条核对，屏幕也据此断言）。
 * 留成常量是为了「禁止」这件事可被机器读取，而不是只留在注释里。
 */
export const FORBIDDEN_PLACEHOLDER_KEYS: readonly string[] = Object.freeze([
  'settings.reason.unwired',
  'settings.unwired',
  'settings.block.unwiredNote',
])

/** 这块视图的最终状态是确定的：`wired` 或 `unsupported`（带原因）。占位一律算不合格。 */
export const isFinalState = (block: SettingsBlockView): boolean => {
  if (block.status === 'wired') {
    return block.reasonKey === null
  }
  return block.reasonKey !== null && block.reasonKey !== '' && !FORBIDDEN_PLACEHOLDER_KEYS.includes(block.reasonKey)
}

/** 整屏是否已经没有占位：13 条全部 `isFinalState` 且数量与 `SETTINGS_BLOCK_IDS` 一致。 */
export const hasOnlyFinalStates = (blocks: readonly SettingsBlockView[]): boolean =>
  blocks.length === SETTINGS_BLOCK_COUNT && blocks.every(isFinalState)

/** 按状态分组（报告与用例都用它：几个已接、几个明确不支持）。 */
export const summarizeBlocks = (
  blocks: readonly SettingsBlockView[],
): { readonly wired: number; readonly unsupported: number } => ({
  wired: blocks.filter((block) => block.status === 'wired').length,
  unsupported: blocks.filter((block) => block.status === 'unsupported').length,
})
