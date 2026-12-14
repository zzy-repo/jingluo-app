/**
 * 移动端组合根（依赖注入容器）—— 03 §2「Application Shell 负责依赖注入」与 §2.1 目录约定的落点。
 *
 * 为什么必须有这一层，而不是让页面自己 new 一个网络客户端 / 自己 open 一个数据库：
 *   · D02 要求业务与基础设施都不认识宿主平台，D05 要求平台分支只允许出现在装配/适配层。
 *     于是「平台 → 端口实现」的唯一映射点被限定成这个文件：页面拿到的永远是装配好的用例，
 *     拿不到 `Platform.OS === 'ios'` 这种分支（页面在 w8-18）。
 *   · 旧库探测同理：**没有探测能力不等于「旧库是空的」**（P0-06）。探测端口缺失/失败/被阻断时
 *     一律落 `unknown` 并拒启动，旧的「兜底成空库」分支已删除（见 legacyIdbProbe.ts）。
 *   · 装配失败必须**失败关闭**（WP 公约第 4 条）：缺端口、平台拼错一律抛错。这里刻意不提供
 *     「缺什么就用默认实现顶上」的兜底 —— 一个静默降级的 undefined 端点，代价是「保存看起来成功、
 *     其实什么都没写」，那种 bug 在真机上要等到用户发现聊天记录没了才会暴露。
 *   · 端口的实现（expo-sqlite / SecureStore / FileSystem / fetch）当前**没有**：本包只做骨架，
 *     实现与真机验证属 P4。所以本文件只接收端口、不 import 任何 expo/react-native 模块，
 *     这样同一份装配能被 Node 单测用 fake 端口完整驱动（tests/unit/w8-17-mobile-shell-compose.test.mjs）。
 *
 * 依赖方向（临时状态，P4 收敛）：端口的类型与三个 feature 用例的**纯逻辑**仍住在旧 Web 工程
 * `src/services/**`。抽成 `packages/contracts` / `packages/features` 属于 P4，本包不搬代码，
 * 因此这里是 deep import（D01 的临时例外）。跨 WP 依赖已写进 apps/mobile/README.md。
 */
import {
  bootContinuation,
  decideBoot,
  mayInitializeEmptyDatabase,
  readStateFile,
  runMigration,
  type BootContinuation,
  type BootPorts,
  type LaunchDecision,
  type MigrationRunResult,
  type SourceSnapshot,
  type StateRead,
} from '../../../../src/services/chat/storage/migration/index.js'
import type {
  Checksum,
  Clock,
  IdSource,
  MigrationDeps,
  SnapshotPort,
  SourcePort,
  StorageWitness,
  TargetPort,
  TextStore,
} from '@jingluo/contracts/migration'
import {
  detectInconsistentState,
  type IdbConsistencyRead,
  type SafeModeResult,
  type SnapshotInfo,
  type StateFileRead,
} from '@jingluo/core/data-protection'
import type {
  ModelDetails,
  NetworkPort,
  ReadManagedModelDirectory,
  ReadModelPricingDirectory,
} from './adapters/modelsDeps.js'
export type { ModelDetails, ReadManagedModelDirectory, ReadModelPricingDirectory }
import type { FilePort } from '@jingluo/contracts/files'
import type { SecureStorePort } from '@jingluo/contracts/security'
import type { ChatBackgroundUriPort } from '@jingluo/contracts/storage'
import { APP_UPDATE_PORT_METHODS, type AppUpdatePort } from '../infrastructure/platform/appUpdatePort.js'
import type { Capability as PortCapability } from '@jingluo/contracts/capability'
import { CHECKOUT_PORT_METHODS, type CheckoutPort } from '../infrastructure/platform/checkoutPort.js'
import { CLIPBOARD_AUDIO_PORT_METHODS, type ClipboardAudioPort } from '../infrastructure/platform/clipboardAudioPort.js'
import { DEVICE_IDENTITY_PORT_METHODS, type DeviceIdentityPort } from '../infrastructure/platform/deviceIdentityPort.js'
import { LIFECYCLE_PORT_METHODS, type LifecyclePort } from '../infrastructure/platform/lifecyclePort.js'
import { assembleFeatureContainers } from './assembleFeatures.js'
import type { FeatureContainers } from './assembleFeatures.js'
import type { LegacyIdbProbePort, LegacyIdbProbeResult } from './adapters/legacyIdbProbe.js'
import { assertFeaturePorts } from './featurePorts.js'
import type { FeaturePorts } from './featurePorts.js'

/** 平台枚举只有这三档：D05 允许的平台差异面就这么大，多一个值必须先改规范。 */
export const MOBILE_PLATFORMS = ['ios', 'android', 'web'] as const
export type MobilePlatform = (typeof MOBILE_PLATFORMS)[number]

/**
 * 六个原生能力（与 apps/mobile/plugins/README.md 一节一项对应）。
 * 用「能力」而不是「插件名」做键：换实现（Expo 官方模块 / 自研 config plugin）不该改装配层的接口。
 */
export const MOBILE_CAPABILITIES = [
  'sqlite-main-store',
  'secure-credentials',
  'files-and-originals',
  'archive-share',
  'speech',
  'in-app-update',
] as const
export type MobileCapability = (typeof MOBILE_CAPABILITIES)[number]

/**
 * `degraded` 不是「功能可用性打折」的模糊说法，而是三条具体事实之一：
 * 实现存在但介质/权限面与目标基线不同（Web 的 IDB 存储、明文 localStorage）；
 * `unavailable` = 这个平台上根本没有该能力（应用内更新只在签名 Android 包上有）。
 */
export type CapabilityStatus = 'available' | 'degraded' | 'unavailable'
export type CapabilityReport = Readonly<Record<MobileCapability, CapabilityStatus>>

/**
 * 平台端口（11 §6 的统一端口表）。类型全部来自 `apps/mobile/src/infrastructure/platform/index.ts` 的**合同**：
 * 装配层只认识接口，不认识 expo / react-native 的任何实现（D02/D05）。
 *
 * 只列这五个：dataProtection 端口在本仓由 F15 feature 的端口组（catalog / guard / restore）承担，
 * 再挂一个同名的平台端口就是第二份真源。将来若 F15 整体搬到 packages/features，
 * 这个位置才需要多一项。
 */
export type PlatformPorts = {
  readonly lifecycle: LifecyclePort
  readonly clipboardAudio: ClipboardAudioPort
  readonly checkout: CheckoutPort
  readonly deviceIdentity: DeviceIdentityPort
  readonly appUpdate: AppUpdatePort
}

export const PLATFORM_PORT_KEYS = [
  'lifecycle',
  'clipboardAudio',
  'checkout',
  'deviceIdentity',
  'appUpdate',
] as const
export type PlatformPortKey = (typeof PLATFORM_PORT_KEYS)[number]

/**
 * 每个平台端口**必须实现**的方法名，直接取端口自己的 `*_PORT_METHODS` 表：
 * 合同加一个方法，这里自动跟着查，不需要在装配层再抄一遍方法名清单。
 */
const PLATFORM_PORT_METHODS: Readonly<Record<PlatformPortKey, readonly string[]>> = {
  lifecycle: LIFECYCLE_PORT_METHODS,
  clipboardAudio: CLIPBOARD_AUDIO_PORT_METHODS,
  checkout: CHECKOUT_PORT_METHODS,
  deviceIdentity: DEVICE_IDENTITY_PORT_METHODS,
  appUpdate: APP_UPDATE_PORT_METHODS,
}

/**
 * 装配层需要的**全部**端口。字段顺序照启动顺序排：判定 → 迁移 → 保护。
 * 所有端口都是合同（接口），实现由各平台适配器给；本文件不认识任何一个具体实现。
 */
export type MobilePorts = {
  /** 流式网络（SSE）与 JSON 请求：Web 用 net/web.ts，原生用 expo/fetch 包装（P4）。 */
  readonly network: NetworkPort
  /** 凭据存取：原生应给 Keystore/Keychain，Web 只有明文 localStorage（W4-G 已如实登记）。 */
  readonly secureStore: SecureStorePort
  /** 二进制原件（附件、归档）：逻辑路径端口，与宿主文件系统无关。 */
  readonly files: FilePort
  readonly clock: Clock
  readonly ids: IdSource
  readonly checksum: Checksum
  /** 迁移 journal（逐次尝试）与状态文件（最后完成步骤）：两个独立键值存储。 */
  readonly journalStore: TextStore
  readonly stateStore: TextStore
  /** 操作前快照：没有验证通过的快照不得开始破坏性迁移。 */
  readonly snapshot: SnapshotPort
  /** 旧数据源（只读）与迁移目标（staging → 提交）：端口层面都没有 clear/delete 方法。 */
  readonly source: SourcePort
  readonly target: TargetPort
  /** 存储侧第二见证人（目标库的 meta.committed_at 一类事实）。 */
  readonly witness: () => Promise<StorageWitness>
  /**
   * 旧库概况（**老的直连口径**）。读不了必须 `available:false`：读不了 ≠ 没有旧数据。
   * 缺省时由 `legacyProbe` 派生；新接线请给 `legacyProbe` —— 只有探测结论才能区分
   * 「确认没有旧库」和「说不清」。
   */
  readonly sourceSnapshot?: () => Promise<SourceSnapshot>
  /**
   * 真实旧库探测端口（P0-06，见 `adapters/legacyIdbProbe.ts`）。
   *
   * 给了它以它为准。**没有它也不许把旧库当成空的**：探测失败 → `probe-failed`、
   * 环境没有探测能力 → `capability-blocked`，两者都判 `unknown` 并拒启动（10 §5.8）。
   */
  readonly legacyProbe?: LegacyIdbProbePort
  /** 已验证可恢复的快照 id（新→旧）；只用于给出恢复路径，不参与状态判定。 */
  readonly verifiedSnapshots?: () => Promise<readonly string[]>
  /** 恢复入口展示用的快照清单；缺省时恢复页只显示 boot 给出的路径。 */
  readonly listSnapshots?: () => Promise<readonly SnapshotInfo[]>
  /** 只读安全模式的附加一致性读（摘要/会话互指）；缺省时不判这一项，不猜。 */
  readonly idbConsistency?: () => Promise<IdbConsistencyRead>
  /**
   * 平台端口组（11 §6）：生命周期 / 剪贴板音频 / 支付 / 设备身份 / 应用内更新。
   * 缺一个就失败关闭 —— 「这台机器没有这个能力」必须由实现的 `capability()` 如实报
   * blocked/degraded，不许装配层假设「大概能用」。
   */
  readonly adapters: PlatformPorts
  /**
   * F01–F15 的端口分组（见 featurePorts.ts）。缺一项就失败关闭：不塞空对象，
   * 否则用例跑到运行时才炸，爆炸点离缺端口的地方已经很远了。
   */
  readonly features: FeaturePorts
  /**
   * 读本机 SQLite 的库级版本（`PRAGMA user_version`）。
   * 设置页「数据库版本」用这一口拿真值；没注入就如实显示「读不到」，不回退成编造的数字。
   */
  readonly readDatabaseVersion?: () => Promise<number | null>
  /** Native default background for this active workspace, not the legacy browser store. */
  readonly defaultChatBackground?: ChatBackgroundUriPort
  /**
   * 会话自动标题：文本 → 标题。**永远给得出结果**（模型那头不成会回退本地截取首条消息），
   * 空串表示这条文本没有可用文字（例如只发了附件），调用方保持「新对话」不动。
   */
  readonly generateSessionTitle?: (text: string) => Promise<string>
  /** Credential-free capability for the currently selected Responses endpoint/model. */
  readonly readResponsesImageCapability?: () => Promise<boolean>
  /** Optional fire-and-forget CAS pre-upload when an image is picked into the composer tray. */
  readonly preuploadResponsesImageCas?: (draft: {
    readonly sha256: string
    readonly mimeType: string
    readonly bytes: Uint8Array
  }) => Promise<void>
  /** Managed-source API key reader (triggers idempotent bootstrap when logged in with empty key slot). */
  readonly readManagedModelApiKey?: () => Promise<string | null>
  readonly readRecordedUsage?: import('./adapters/recordedUsage.js').RecordedUsageLookup
  readonly readManagedModelDirectory?: ReadManagedModelDirectory
  readonly readModelPricing?: ReadModelPricingDirectory
  readonly feedbackPreview?: import('./adapters/feedbackDeps.js').FeedbackContainerPorts['feedbackPreview']
  readonly feedbackSubmit?: import('./adapters/feedbackDeps.js').FeedbackContainerPorts['feedbackSubmit']
  readonly feedbackReport?: import('./adapters/feedbackDeps.js').FeedbackPanelPortBridge
  readonly telemetry?: {
    readonly record: (event: string, detail?: Readonly<Record<string, unknown>>) => void
    readonly recordPriority?: (event: string, detail?: Readonly<Record<string, unknown>>) => void
  }
  readonly onBillingAnomaly?: (event: {
    readonly kind: string
    readonly orderId?: string | null
    readonly requestId?: string | null
    readonly httpStatus?: number | null
    readonly detail?: string | null
  }) => void
  /**
   * 「存储空间」卡片数据口（形状 = presentation/data-protection/storageSummaryPort.ts 的 `StorageSummaryPort`）：
   * 读占用与去重节省；只清缓存/临时文件/超保留旧备份。读不到会抛错（不返回 0）。
   */
  readonly storageSummary?: {
    readSummary(): Promise<{ readonly usedBytes: number; readonly dedupeSavedBytes: number }>
    clearTempCache(): Promise<{ readonly freedBytes: number }>
  }
}

export type RootEnvironment = {
  readonly platform: MobilePlatform
  readonly ports: MobilePorts
  /**
   * 消费网关基址的**宿主事实**：由装配入口按平台解析好后原样带下来
   * （`app/_layout.tsx` 的 `resolveConsumeBaseUrl()`：**Web 是本页 origin，原生是配置里的绝对地址**）。
   *
   * 为什么必须走环境层：消费网关（`/api/v1/keys` 等）在 Web 上只能同源访问 ——
   * `config/endpoints.json` 的 `consume.baseUrl` 不发 CORS 头、`OPTIONS` 一律 403，
   * 浏览器里拿它发请求会**在预检阶段被挡死，请求根本发不出去**。
   * 用例层（`presentation/models/modelsRuntime`）拿不到页面 origin，只能回落到那个绝对常量，
   * 于是「托管 Key 领不到」；把这条事实显式带下来，才不用在用例层再猜一遍平台。
   *
   * 缺省（旧装配路径 / 单测）不填：调用方保持原口径回落到配置里的绝对地址，不静默换主机。
   */
  readonly consumeBaseUrl?: string
  /** 平台能力覆盖：缺省按平台给基线（见 platformCapabilities），显式给了就逐项覆盖。 */
  readonly capabilities?: Partial<CapabilityReport>
}

/** 装配出来的三个 feature 用例组 + F01–F15 容器（见 assembleFeatures.ts）的并集。 */
export type RootFeatures = {
  /** 启动判定（F15）：唯一允许回答「能不能建空库」的入口。 */
  readonly boot: {
    decide(): Promise<LaunchDecision>
    continuation(decision: LaunchDecision): BootContinuation
    mayInitializeEmptyDatabase(decision: LaunchDecision): boolean
    readonly ports: BootPorts
  }
  /** 迁移编排：可重入、幂等、无清库路径；失败原样抛出（不吞异常）。 */
  readonly migration: {
    run(options?: { readonly label?: string; readonly skipStores?: readonly string[] }): Promise<MigrationRunResult>
    readonly deps: MigrationDeps
  }
  /**
   * 数据保护：F15 的五个用例（backup / points / status / restore …）**加上**只读安全模式的一致性判定。
   * `detect()` 留在这里是因为它要同时读迁移状态文件与存储第二见证人 —— 那是装配层把两套端口接起来，
   * 不是 F15 自己能力（F15 不认识迁移模块）。
   */
  readonly dataProtection: FeatureContainers['dataProtection'] & {
    detect(): Promise<SafeModeResult>
  }
} & Omit<FeatureContainers, 'dataProtection'>

export type RootContainer = {
  readonly platform: MobilePlatform
  readonly capabilities: CapabilityReport
  /**
   * 消费网关基址（宿主事实，见 `RootEnvironment.consumeBaseUrl`）。
   * Web 上是本页 origin（同源反代），原生上是配置里的绝对地址。页面据此装配 `issueManagedKey`。
   */
  readonly consumeBaseUrl?: string
  /**
   * 平台端口自报的能力（11 §6「未支持能力须隐藏或给出可理解的不可用原因」）。
   * 逐项来自各实现的 `capability()`：Web 上剪贴板可能 `degraded/permission-denied`、
   * 应用内更新 `degraded/notice-only`……界面按这一份如实展示，不自己猜平台。
   */
  readonly adapterCapabilities: PlatformCapabilityReport
  readonly ports: MobilePorts
  readonly features: RootFeatures
  /**
   * 释放宿主资源（源库/目标库句柄）。装配层负责生命周期，用例不持有长连接。
   * 两个 close 都要跑：一个失败不能把另一个的句柄留在进程里。
   */
  dispose(): Promise<void>
}

/** 平台端口能力报告：形状跟着各端口 `capability()` 的返回值走（剪贴板是两路能力，不硬拗成一个）。 */
export type PlatformCapabilityReport = {
  readonly lifecycle: PortCapability
  readonly checkout: PortCapability
  readonly deviceIdentity: PortCapability
  readonly appUpdate: PortCapability
  readonly clipboardAudio: ReturnType<ClipboardAudioPort['capability']>
}

/** 原生基线：六个能力都按目标基线提供；任何一项做不到就该在 env.capabilities 里如实登记。 */
const NATIVE_CAPABILITIES: CapabilityReport = {
  'sqlite-main-store': 'available',
  'secure-credentials': 'available',
  'files-and-originals': 'available',
  'archive-share': 'available',
  speech: 'available',
  'in-app-update': 'available',
}

/**
 * Web 基线刻意逐项登记成 degraded：这不是保守估计，而是当前 Web 工程的既有事实
 * （存储是 IDB、凭据是明文 localStorage、没有 SAF/系统分享、应用内更新是 Android 专属）。
 * 把它写成 available 会让恢复页/诊断高估能力，正是 03 §2「平台适配不得随意返回假成功」禁止的。
 */
const WEB_CAPABILITIES: CapabilityReport = {
  'sqlite-main-store': 'degraded',
  'secure-credentials': 'degraded',
  'files-and-originals': 'degraded',
  'archive-share': 'degraded',
  speech: 'degraded',
  'in-app-update': 'unavailable',
}

export const platformCapabilities = (
  platform: MobilePlatform,
  overrides: Partial<CapabilityReport> = {},
): CapabilityReport => {
  const base = platform === 'web' ? WEB_CAPABILITIES : NATIVE_CAPABILITIES
  const merged: Record<MobileCapability, CapabilityStatus> = { ...base }
  for (const capability of MOBILE_CAPABILITIES) {
    const override = overrides[capability]
    if (override !== undefined) {
      merged[capability] = override
    }
  }
  return merged
}

/**
 * 端口完整性检查。列出**全部**缺失项再抛（逐个抛只会让人修一个跑一次）。
 * 判定口径是「能调用」：函数端口查 typeof，对象端口查是否存在。
 */
const assertPorts = (ports: MobilePorts): void => {
  const required: readonly (keyof MobilePorts)[] = [
    'network',
    'secureStore',
    'files',
    'clock',
    'ids',
    'checksum',
    'journalStore',
    'stateStore',
    'snapshot',
    'source',
    'target',
    'witness',
  ]
  const missing = required.filter((name) => ports[name] === undefined || ports[name] === null)
  if (missing.length > 0) {
    // 失败关闭：不塞默认实现，也不继续装配出一个「一半能用」的容器。
    throw new TypeError(`composeRoot：缺少端口 ${missing.join(', ')}（装配层不做默认实现兜底）`)
  }
  // 旧库概况：`legacyProbe` 与 `sourceSnapshot` 必须有其一。两条都没有时**不许**兜成
  // 「旧库是空的」—— 那正好是 `confirmed-fresh` 的输入，会把老用户的库顶掉（P0-06 的核心教训）。
  if (ports.legacyProbe === undefined && ports.sourceSnapshot === undefined) {
    throw new TypeError('composeRoot：缺少旧库探测端口 legacyProbe，也没有 sourceSnapshot（装配层不兜「旧库是空的」）')
  }
}

/**
 * 平台端口完整性检查。口径同 assertPorts：列全再抛。
 *
 * 这里查的是**合同方法**而不是「对象存在」——一个 `checkout: {}` 空对象比缺端口更坏：
 * 它让装配成功、界面正常渲染，直到用户点「支付」才 TypeError。方法名单取自端口自己的
 * `*_PORT_METHODS`，合同变了这里自动跟着变。
 */
const assertAdapters = (adapters: PlatformPorts | undefined): void => {
  if (adapters === undefined || adapters === null) {
    throw new TypeError('composeRoot：缺少端口 adapters（平台端口组：生命周期 / 剪贴板 / 支付 / 设备身份 / 更新）')
  }
  const groups = adapters as unknown as Record<string, unknown>
  const missing: string[] = []
  for (const key of PLATFORM_PORT_KEYS) {
    const port = groups[key]
    if (port === undefined || port === null) {
      missing.push(key)
      continue
    }
    const members = port as Record<string, unknown>
    for (const method of PLATFORM_PORT_METHODS[key]) {
      if (typeof members[method] !== 'function') {
        missing.push(`${key}.${method}`)
      }
    }
  }
  if (missing.length > 0) {
    throw new TypeError(
      `composeRoot：缺少端口 ${missing.join(', ')}（adapters：平台端口必须实现合同里的全部方法）`
    )
  }
}

/** 逐项读平台端口自报的能力。读的时候不再兜底：端口自己抛错就是装配失败（合同要求它返回 Capability）。 */
const reportAdapterCapabilities = (adapters: PlatformPorts): PlatformCapabilityReport => ({
  lifecycle: adapters.lifecycle.capability(),
  checkout: adapters.checkout.capability(),
  deviceIdentity: adapters.deviceIdentity.capability(),
  appUpdate: adapters.appUpdate.capability(),
  clipboardAudio: adapters.clipboardAudio.capability(),
})

/** 状态文件（迁移模块自己的读法）→ 安全模式判定要的粗视图；未知字段不猜。 */const toSafeModeStateFile = (state: StateRead): StateFileRead => {
  if (state.kind === 'absent') {
    return { kind: 'absent' }
  }
  if (state.kind === 'corrupt') {
    return { kind: 'corrupt' }
  }
  return {
    kind: 'ok',
    phase: state.file.phase,
    ...(state.file.sourceFingerprint === undefined ? {} : { sourceFingerprint: state.file.sourceFingerprint }),
  }
}

/**
 * 探测结果 → 旧库概况（`SourceSnapshot`）。**唯一**允许把探测结论翻译成判定输入的地方。
 *
 * 三处刻意的不对称，每处都对应一次真实的数据丢失事故：
 *   · `not-found` 给 `available:true`：`available` 回答的是「概况读到了吗」，而「没有旧库」是一个
 *     读到了的结论（对比 `unreadable`：那才是没读到）。
 *   · `capability-blocked` / `probe-failed` / `not-probed` 一律 `available:false` **并且**带上
 *     `probe` 状态：两道闸各自都能拒启动（判定的第 4、5 条），不靠单一字段兜着。
 *   · `ok` 必须带版本与计数：没有证据的「探到了」不算探到（`recordCount` 缺省按 0 记，
 *     但 `probe:'ok'` 会让判定走 `legacy-readable` —— 空旧库也必须迁移，不许建空库）。
 */
export const legacySnapshotFromProbe = (result: LegacyIdbProbeResult): SourceSnapshot => {
  switch (result.status) {
    case 'ok':
      return {
        available: true,
        ...(result.version === undefined ? {} : { version: result.version }),
        recordCount: result.recordCount ?? 0,
        probe: 'ok',
      }
    case 'not-found':
      return {
        available: true,
        recordCount: 0,
        probe: 'not-found',
        ...(result.reason === undefined ? {} : { unavailableReason: result.reason }),
      }
    case 'version-unknown':
      return {
        available: true,
        recordCount: result.recordCount ?? 0,
        probe: 'version-unknown',
        ...(result.reason === undefined ? {} : { unavailableReason: result.reason }),
      }
    case 'unreadable':
    case 'capability-blocked':
    case 'probe-failed':
    case 'not-probed':
      return {
        available: false,
        recordCount: 0,
        probe: result.status,
        unavailableReason: result.reason ?? result.status,
      }
    default:
      // 状态集合超出契约（上游加了新值却没改这里）→ 按「说不清」处理，绝不当成空库。
      return {
        available: false,
        recordCount: 0,
        probe: 'probe-failed',
        unavailableReason: `unexpected-probe-status:${String((result as { status?: unknown }).status)}`,
      }
  }
}

/**
 * 旧库概况的唯一来源：有真探测就用真探测，否则用调用方给的直连快照。
 * 两者都没有时**抛错**（安装不出来），不退化成 `{ available: true, recordCount: 0 }`。
 */
const resolveSourceSnapshot = (ports: MobilePorts): (() => Promise<SourceSnapshot>) => {
  const probe = ports.legacyProbe
  if (probe !== undefined) {
    return async () => legacySnapshotFromProbe(await probe.probe())
  }
  const direct = ports.sourceSnapshot
  if (direct !== undefined) {
    return direct
  }
  throw new TypeError('composeRoot：缺少旧库探测端口 legacyProbe，也没有 sourceSnapshot（装配层不兜「旧库是空的」）')
}

/**
 * 组合根。**只做装配**：不读盘、不发请求、不判定业务——所有副作用都留在用例与端口里，
 * 这样容器本身可以在任何环境下被构造（单测不必碰真 IDB / 真网络）。
 */
export const composeRoot = (env: RootEnvironment): RootContainer => {
  if (!MOBILE_PLATFORMS.includes(env.platform)) {
    throw new TypeError(`composeRoot：未知平台 ${String(env.platform)}（允许：${MOBILE_PLATFORMS.join(' / ')}）`)
  }
  const { ports } = env
  assertPorts(ports)
  // 平台端口与 F01–F15 的端口分组同样失败关闭：缺一项就不装配，绝不「先跑起来再说」。
  assertAdapters(ports.adapters)
  assertFeaturePorts(ports.features)

  // 旧库概况：探测端口优先。这里**没有**「探测能力缺失 → 当作空库」的分支（P0-06 删除的那条）。
  const sourceSnapshot = resolveSourceSnapshot(ports)

  const bootPorts: BootPorts = {
    clock: ports.clock,
    ids: ports.ids,
    checksum: ports.checksum,
    journalStore: ports.journalStore,
    stateStore: ports.stateStore,
    witness: ports.witness,
    source: sourceSnapshot,
  }

  /**
   * 每次判定前现读一次「已验证快照清单」：它是恢复入口的提示，不是判定输入，
   * 但也不能在容器构造时读死——用户可能刚刚恢复了某一代。读失败不算判定失败：
   * 少一条恢复路径总比拿旧清单画饼好（`verifiedSnapshots` 缺省 = 只给「导出并联系支持」）。
   */
  const bootFacts = async (): Promise<BootPorts> => {
    if (ports.verifiedSnapshots === undefined) {
      return bootPorts
    }
    try {
      return { ...bootPorts, verifiedSnapshots: await ports.verifiedSnapshots() }
    } catch {
      return bootPorts
    }
  }

  const migrationDeps: MigrationDeps = {
    clock: ports.clock,
    ids: ports.ids,
    checksum: ports.checksum,
    journalStore: ports.journalStore,
    stateStore: ports.stateStore,
    snapshot: ports.snapshot,
    source: ports.source,
    target: ports.target,
  }

  // 只装一次：同一份端口分组装出两套容器等于两份真源（accounts/wallet/purchases 的服务类
  // 还各自带内部状态，装两套就会出现「两个缓存、两个台账」）。
  const featureContainers = assembleFeatureContainers(ports.features)

  const features: RootFeatures = {
    // F01–F15：端口分组检查完之后一次性装出来（assembleFeatures.ts 只做转发，不做业务）。
    ...featureContainers,
    boot: {
      decide: async () => decideBoot(await bootFacts()),
      continuation: (decision) => bootContinuation(decision),
      mayInitializeEmptyDatabase: (decision) => mayInitializeEmptyDatabase(decision),
      ports: bootPorts,
    },
    migration: {
      run: (options = {}) => runMigration(migrationDeps, options),
      deps: migrationDeps,
    },
    dataProtection: {
      // F15 的五个用例（backup / points / inspectPoint / restorePoint / status）原样搬过来，
      // 再加壳层的只读安全模式判定 detect()。
      ...featureContainers.dataProtection,
      detect: () =>
        detectInconsistentState({
          readStateFile: async () => toSafeModeStateFile(await readStateFile(ports.stateStore, ports.checksum)),
          readSqliteWitness: () => ports.witness(),
          ...(ports.idbConsistency === undefined ? {} : { readIdbConsistency: ports.idbConsistency }),
          ...(ports.listSnapshots === undefined ? {} : { listSnapshots: ports.listSnapshots }),
        }),
    },
  }

  return {
    platform: env.platform,
    capabilities: platformCapabilities(env.platform, env.capabilities),
    // 宿主事实原样带下去（缺省不带，调用方回落到配置里的绝对地址）
    ...(env.consumeBaseUrl === undefined ? {} : { consumeBaseUrl: env.consumeBaseUrl }),
    adapterCapabilities: reportAdapterCapabilities(ports.adapters),
    ports,
    features,
    dispose: async () => {
      const errors: unknown[] = []
      for (const close of [ports.source, ports.target]) {
        try {
          await close.close()
        } catch (error) {
          errors.push(error)
        }
      }
      if (errors.length > 0) {
        // 句柄没释放是真实故障（下次启动可能撞上锁），不许静默；但两条 close 都已经尝试过了。
        throw errors[0]
      }
    },
  }
}
