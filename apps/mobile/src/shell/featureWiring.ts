/**
 * W11-08：**装配契约** —— 四个端口槽位「谁提供什么」，以及零实现的注册点。
 *
 * 为什么需要这一层（而不是直接在 `_layout.tsx` 里 new 一排端口）：
 *   W11-01..04 分别在产出 expo-sqlite 驱动、WebView IDB 提取器、原生网络/密钥/文件端口、
 *   四个原生模块适配器。它们与本包**并行开发、互不可见**。如果没有一份「插上就用」的契约，
 *   合并那天才会发现「他给的 `open()` 返回的东西和 composeRoot 要的不是一个形状」。
 *   所以这里先把 **槽位（slot）→ 交付物 → 成员名 → 填进 MobilePorts 的哪个字段** 写死，
 *   再把「填进来」收敛成唯一一个注册函数。W11-01..04 合入后只需在装配入口调
 *   {@link registerPortSlot}，`composeRoot` 一个字都不用改。
 *
 * 三条不可退让的口径：
 *   1. **本文件没有任何实现**：注册表初始为空，`createMobileEnvironmentLoader()` 在空表上
 *      **抛错**（`PortAssemblyError`），并逐一点名缺哪个槽位、该槽位等谁的哪个交付物。
 *      绝不返回「一份看起来能跑的默认端口」—— 那是公约第 4 条禁止的伪成功。
 *   2. **缺一个就整体失败**：不装配「一半能用」的容器。`composeRoot` 也会拦，但那时错误信息
 *      已经变成「缺某个 undefined 成员」；在这里拦，报出来的是「W11-01 的 sqlite 槽位没到」。
 *   3. **成员名用运行时逐个 typeof/存在性检查**：合同加一个方法，槽位的 `members` 清单跟着改，
 *      装配时自动跟着查（不需要在别处再抄一份清单）。
 *
 * 本文件不 import react / react-native / expo / 任何宿主模块，只有 type-only 引用 ——
 * 于是它能在 Node 单测里被完整驱动（tests/unit/w11-08-mobile-f15-boot.test.mjs）。
 */
import type { ShellEnvironmentLoader } from './bootController.js'
import type { CapabilityReport, MobilePlatform, MobilePorts, PlatformPorts, RootEnvironment } from './composeRoot.js'
import type { FeaturePorts } from './featurePorts.js'
import type { boot as MigrationBoot } from '@jingluo/infrastructure/migration'
import type { IdbConsistencyRead, SnapshotInfo } from '@jingluo/core/data-protection'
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
import type { NetworkPort } from './adapters/modelsDeps.js'
import type { FilePort } from '@jingluo/contracts/files'
import type { SecureStorePort } from '@jingluo/contracts/security'

type SourceSnapshot = MigrationBoot.SourceSnapshot

// ───────────────────────────────────────────── 槽位定义

/** 四个槽位。顺序 = 启动时的使用顺序：主库 → 旧数据 → 基础设施 → 平台适配器。 */
export const PORT_SLOTS = ['sqlite', 'legacy-idb', 'host-ports', 'native-adapters'] as const
export type PortSlot = (typeof PORT_SLOTS)[number]

/**
 * W11-01（expo-sqlite 驱动）要交的东西：迁移目标库 + 第二见证人 + 迁移 journal / 状态文件。
 *
 * 为什么 journal 与 state 也归它：它们和 target 在同一个数据库里（写进去要么都在、要么都不在），
 * 分成两个槽位就会出现「target 是新的、state 还是旧的」这种半截装配。
 */
export type SqliteSlotPorts = {
  readonly target: TargetPort
  readonly witness: () => Promise<StorageWitness>
  readonly journalStore: TextStore
  readonly stateStore: TextStore
}

/**
 * W11-02（WebView IDB 提取器）要交的东西：旧数据**只读**源 + 旧库概况。
 * 两者都不得带 clear/delete 方法（端口层面就不给破坏性能力，见 composeRoot 的注释）。
 */
export type LegacyIdbSlotPorts = {
  readonly source: SourcePort
  readonly sourceSnapshot: () => Promise<SourceSnapshot>
}

/** W11-03（原生网络 / 密钥 / 文件）要交的三份基础设施端口。 */
export type HostPortsSlotPorts = {
  readonly network: NetworkPort
  readonly secureStore: SecureStorePort
  readonly files: FilePort
}

/** W11-04（四个原生模块适配器）要交的平台端口组（合同方法由 composeRoot 的 assertAdapters 再查一遍）。 */
export type NativeAdaptersSlotPorts = {
  readonly adapters: PlatformPorts
}

/** 槽位 → 端口形状。新增槽位要同时改 `PORT_SLOTS` 与 `SLOT_CONTRACTS`（两处不一致会立刻编译红）。 */
export type SlotPorts = {
  readonly sqlite: SqliteSlotPorts
  readonly 'legacy-idb': LegacyIdbSlotPorts
  readonly 'host-ports': HostPortsSlotPorts
  readonly 'native-adapters': NativeAdaptersSlotPorts
}

/** 一个槽位的契约条目：谁提供、交付物在哪、必须有哪些成员、填进 MobilePorts 的哪些字段。 */
export type SlotContract = {
  readonly slot: PortSlot
  /** 负责人（工作包编号 + 一句话）。 */
  readonly owner: string
  /** 期望的交付物（**合入前请以该工作包自己的 REPORT 为准**；本字段是契约名，不是既成路径）。 */
  readonly deliverable: string
  /** 必须有、且不能是 undefined/null 的成员名（对象型端口只要存在；函数型在 composeRoot 里再查可调用）。 */
  readonly members: readonly string[]
  /** 填进 `MobilePorts` 的哪些字段（报告与诊断按这份对齐）。 */
  readonly provides: readonly string[]
}

/**
 * 四个槽位的**唯一**契约表。这张表就是「谁提供什么」的答案，报告与错误信息都从这里取，
 * 不在这里另起一份文字说明（两份迟早漂移）。
 */
export const SLOT_CONTRACTS: Readonly<Record<PortSlot, SlotContract>> = {
  sqlite: {
    slot: 'sqlite',
    owner: 'W11-01（expo-sqlite 驱动）—— 已合入的真实实现',
    deliverable:
      'packages/infrastructure/src/storage/sqlite/（createExpoSqliteDriver 一族）' +
      ' + apps/mobile/src/shell/adapters/productionAssembly.ts（createDefaultSqliteSlotPorts：target / witness / journal·state TextStore）',
    members: ['target', 'witness', 'journalStore', 'stateStore'],
    provides: ['target', 'witness', 'journalStore', 'stateStore'],
  },
  /**
   * WebView IDB 提取路线**已整套放弃**（新包内 WebView 的数据目录与旧 Capacitor 壳未必同一份，
   * 覆盖安装后读不到旧库，探出来的 `not-found` 是假结论）。所以这个槽位在生产里有两种**如实**状态：
   *   · `capability-blocked`：本机没有旧库探测能力（`legacyProbe` 恒 `blocked`）——
   *     这是**已知事实**，不是「某个目录还没交付」；
   *   · 已接：迁移完成标记 / 「全新安装」标记命中后由 `createAbsentLegacyIdbSlotPorts()` /
   *     `legacySlotFromProbe()` 提供「结论明确」的 source + sourceSnapshot。
   * 两条都不阻塞启动：首启闸门（`firstRunChoice.ts`）接管了「自动判定」这一环（首次启动自动写标记后建空库）。
   */
  'legacy-idb': {
    slot: 'legacy-idb',
    owner: 'W11-02（WebView IDB 提取器）—— 该路线已放弃 ⇒ 状态是 capability-blocked，不阻塞启动',
    deliverable:
      'apps/mobile/src/shell/adapters/productionAssembly.ts（legacySlotFromProbe / createEmptyLegacyIdbSlotPorts / ' +
      'createAbsentLegacyIdbSlotPorts）；探测桥 apps/mobile/src/shell/adapters/legacyIdbProbe.ts 已如实报 capability-blocked',
    members: ['source', 'sourceSnapshot'],
    provides: ['source', 'sourceSnapshot'],
  },
  'host-ports': {
    slot: 'host-ports',
    owner: 'W11-03（原生网络 / 密钥 / 文件端口）—— 已合入的真实实现',
    deliverable:
      'packages/infrastructure/src/filesystem/native.ts + packages/infrastructure/src/security/native.ts' +
      ' + apps/mobile/src/infrastructure/platform/native/（network / secureStore / files）',
    members: ['network', 'secureStore', 'files'],
    provides: ['network', 'secureStore', 'files'],
  },
  'native-adapters': {
    slot: 'native-adapters',
    owner: 'W11-04（四个原生模块适配器）—— 已合入的真实实现（未迁入的端口自报 blocked）',
    deliverable:
      'apps/mobile/src/shell/adapters/productionPorts.ts（createProductionPlatformPorts：' +
      'lifecycle 接 RN AppState；clipboardAudio / checkout / deviceIdentity / appUpdate 未迁入 ⇒ 自报 blocked，方法抛 CapabilityError）',
    members: ['adapters'],
    provides: ['adapters'],
  },
}

// ───────────────────────────────────────────── 注册点（零实现）

type SlotFactory<S extends PortSlot> = () => SlotPorts[S] | Promise<SlotPorts[S]>
type AnySlotFactory = () => unknown

/**
 * 注册来源说明（「哪个工作包 / 哪个文件注册的」）。冲突与诊断都按这份点名 ——
 * 一句「槽位重复注册」而没有来源，排查时还是只能靠猜。
 */
export type RegisterOrigin = string

export type RegisterOptions = {
  /**
   * 显式覆盖已注册的槽位。**缺省禁止**：两处代码都能悄悄覆盖时，「谁生效」就取决于
   * import 顺序（谁后被求值谁赢）。那种隐性依赖必须在调用点写成 `replace: true` 才成立。
   */
  readonly replace?: boolean
  /** 调用方说明（工作包编号 / 文件名），进冲突消息与 `describeAssembly()`。 */
  readonly origin?: RegisterOrigin
}

/**
 * 同一槽位被注册两次时抛的错误（fail-closed：不许后者静默覆盖前者）。
 *
 * 为什么单独立一个错误类型而不是 TypeError：启动控制器要能把「两个人抢同一个槽位」
 * 与「契约本身写错」分开说 —— 前者是接线事故，后者是代码事故。
 */
export class PortSlotConflictError extends Error {
  readonly code: string = 'duplicate-slot'
  readonly slot: PortSlot
  readonly firstOrigin: RegisterOrigin
  readonly secondOrigin: RegisterOrigin

  constructor(slot: PortSlot, firstOrigin: RegisterOrigin, secondOrigin: RegisterOrigin) {
    super(
      `registerPortSlot：槽位 ${slot} 被注册了两次（先：${firstOrigin}；后：${secondOrigin}）。` +
        '两处代码同时提供同一个槽位时，谁生效只取决于求值顺序 —— 这种隐性依赖必须显式化：' +
        '先 unregisterPortSlot() 换实现，或在明确的接线点传 { replace: true }。'
    )
    this.name = 'PortSlotConflictError'
    this.slot = slot
    this.firstOrigin = firstOrigin
    this.secondOrigin = secondOrigin
  }
}

/** 一个可独立持有的槽位注册表（进程级默认表之外，装配入口也可以自己建一份，便于并行无关地装配）。 */
export type PortRegistry = {
  register<S extends PortSlot>(slot: S, factory: SlotFactory<S>, options?: RegisterOptions): void
  unregister(slot: PortSlot): void
  clear(): void
  has(slot: PortSlot): boolean
  /** 当前已注册的槽位（顺序照 `PORT_SLOTS`）。 */
  registered(): readonly PortSlot[]
  factoryOf(slot: PortSlot): AnySlotFactory | undefined
  originOf(slot: PortSlot): RegisterOrigin | undefined
}

const UNKNOWN_ORIGIN = '未声明来源'

/**
 * 建一份空注册表。工厂可以 async（开库 / 读权限都在里面做：装配层不等它返回就不叫装配成功）。
 *
 * 重复注册**抛错**而不是覆盖：这条是 W14-01 子项 A 的核心 —— 「顺序决定谁赢」是隐性依赖，
 * 必须由调用点显式表达（`unregister` 或 `{ replace: true }`）。
 */
export const createPortRegistry = (): PortRegistry => {
  const factories = new Map<PortSlot, AnySlotFactory>()
  const origins = new Map<PortSlot, RegisterOrigin>()

  const register = <S extends PortSlot>(
    slot: S,
    factory: SlotFactory<S>,
    options: RegisterOptions = {}
  ): void => {
    if (!PORT_SLOTS.includes(slot)) {
      throw new TypeError(`registerPortSlot：未知槽位 ${String(slot)}（允许：${PORT_SLOTS.join(' / ')}）`)
    }
    if (typeof factory !== 'function') {
      throw new TypeError(`registerPortSlot：${slot} 的工厂必须是函数（既可以是同步函数，也可以返回 Promise）`)
    }
    const origin = options.origin ?? UNKNOWN_ORIGIN
    const existing = factories.get(slot)
    if (existing !== undefined && options.replace !== true) {
      throw new PortSlotConflictError(slot, origins.get(slot) ?? UNKNOWN_ORIGIN, origin)
    }
    factories.set(slot, factory as AnySlotFactory)
    origins.set(slot, origin)
  }

  return {
    register,
    unregister: (slot) => {
      factories.delete(slot)
      origins.delete(slot)
    },
    clear: () => {
      factories.clear()
      origins.clear()
    },
    has: (slot) => factories.has(slot),
    registered: () => PORT_SLOTS.filter((slot) => factories.has(slot)),
    factoryOf: (slot) => factories.get(slot),
    originOf: (slot) => origins.get(slot),
  }
}

/**
 * 进程级注册表。**初始为空**，本文件从不往里塞实现 —— W11-01..04 / W13 的实现在装配入口
 * 调 {@link registerPortSlot} 填进来。「今天就能测」靠的是测试自己注册 fake 槽位。
 */
const defaultPortRegistry = createPortRegistry()

/** 注册一个槽位的工厂（默认写入进程级注册表）。重复注册抛 {@link PortSlotConflictError}。 */
export const registerPortSlot = <S extends PortSlot>(
  slot: S,
  factory: SlotFactory<S>,
  options?: RegisterOptions
): void => {
  defaultPortRegistry.register(slot, factory, options)
}

/** 注销一个槽位（切换实现 / 单测清理用）。 */
export const unregisterPortSlot = (slot: PortSlot): void => {
  defaultPortRegistry.unregister(slot)
}

/** 清空注册表。仅供测试与「回到未装配态」，生产路径不该调它。 */
export const clearPortSlots = (): void => {
  defaultPortRegistry.clear()
}

/** 当前已注册的槽位（顺序照 `PORT_SLOTS`）。 */
export const registeredSlots = (): readonly PortSlot[] => defaultPortRegistry.registered()

/** 装配诊断：每个槽位「谁提供 / 交付物 / 到没到」。界面与报告都按这份说人话。 */
export type SlotReport = SlotContract & { readonly state: 'registered' | 'missing' }

/**
 * 装配清单的一行：契约（谁提供 / 交付物 / 成员 / 填进哪些字段）+ 当前状态 + 一句话用途。
 *
 * `wired` 与 `state` 是同一个事实的两种读法（`state: 'registered'` ⇔ `wired: true`），
 * 保留两份是为了让调用点读起来自然：测试断言「wired」，界面读「missing 的还等谁」。
 */
export type AssemblySlotRow = SlotReport & {
  readonly wired: boolean
  /** 这个槽位接上之后 `MobilePorts` 里哪些字段有了实现（用途，人话）。 */
  readonly purpose: string
  /** 已注册时的来源说明（谁注册的）；未注册为 null。 */
  readonly origin: RegisterOrigin | null
  /** 还没接上时「等谁的什么」（已接为 null）。 */
  readonly waitingFor: string | null
}

/** 槽位用途的人话（`provides` 是字段名，报告与诊断页要用一句话说「接了它能干什么」）。 */
const SLOT_PURPOSE: Readonly<Record<PortSlot, string>> = {
  sqlite: '主库：迁移目标库 / 存储第二见证人 / 迁移 journal / 迁移状态文件',
  'legacy-idb': '旧数据只读源与旧库概况（迁移的输入侧）',
  'host-ports': '原生基础设施：网络（SSE/JSON）、凭据存取、原件文件',
  'native-adapters': '平台适配器：生命周期 / 剪贴板音频 / 支付 / 设备身份 / 应用内更新',
}

/**
 * 装配清单自检：每个槽位的「是否已接 / 提供者 / 用途 / 还缺什么」。
 *
 * 供诊断页与单测读：界面拿它逐条列出「还没接上的端口，等谁、交付物在哪」，
 * 测试拿它断言「缺的就是 missing，不许一律 registered」。
 */
export const describeAssembly = (registry: PortRegistry = defaultPortRegistry): readonly AssemblySlotRow[] =>
  PORT_SLOTS.map((slot) => {
    const contract = SLOT_CONTRACTS[slot]
    const wired = registry.has(slot)
    return {
      ...contract,
      state: wired ? 'registered' : 'missing',
      wired,
      purpose: SLOT_PURPOSE[slot],
      origin: wired ? (registry.originOf(slot) ?? UNKNOWN_ORIGIN) : null,
      waitingFor: wired ? null : `等 ${contract.owner} 的 ${contract.deliverable}`,
    }
  })

/** 老口径的投影（`_layout.tsx` 的救急页按 `state` 过滤用）。 */
export const describePortSlots = (registry: PortRegistry = defaultPortRegistry): readonly SlotReport[] =>
  describeAssembly(registry).map(({ slot, owner, deliverable, members, provides, state }) => ({
    slot,
    owner,
    deliverable,
    members,
    provides,
    state,
  }))

// ───────────────────────────────────────────── 装配失败的原因（逐项点名）

export type AssemblyGapKind = 'port-slot' | 'seed'

export type AssemblyGap = {
  readonly kind: AssemblyGapKind
  /** 槽位名，或 seed 的字段名（`features` / `snapshot` / `clock` …）。 */
  readonly name: string
  /** 一句话说明「等谁的什么」，界面上要原样显示。 */
  readonly detail: string
}

/**
 * 装配契约被撕开时抛的错误。带 `code: 'missing-ports'` 与逐条 `gaps`，
 * 让启动控制器把「缺哪个槽位、等谁」原样带到界面上（而不是「加载失败，请重试」）。
 */
export class PortAssemblyError extends Error {
  readonly code: string = 'missing-ports'
  readonly gaps: readonly AssemblyGap[]

  constructor(gaps: readonly AssemblyGap[]) {
    super(
      `装配契约未满足：${gaps.map((gap) => `${gap.name}（${gap.detail}）`).join('；')}`,
    )
    this.name = 'PortAssemblyError'
    this.gaps = gaps
  }
}

// ───────────────────────────────────────────── 装配入口

/**
 * 槽位之外的必填输入。这些**不属于** W11-01..04 的四类端口，而是用例层与壳自己要给的：
 *   · `features`  —— F01–F15 的十五组端口（见 featurePorts.ts），页面层装配后注入；
 *   · `snapshot`  —— 操作前快照（保护子系统，DP-2）；
 *   · `clock` / `ids` / `checksum` —— 业务侧零 Date / 零 Math.random 的注入点。
 * 缺任何一项同样**抛错**：宁可显示「本机装配失败」，也不要让后面的用例在运行时才炸。
 */
export type EnvironmentSeed = {
  readonly platform: MobilePlatform
  readonly features: FeaturePorts
  readonly snapshot: SnapshotPort
  readonly clock: Clock
  readonly ids: IdSource
  readonly checksum: Checksum
  /** 恢复入口的可选证据（缺省 = 恢复页只显示判定给出的路径）。 */
  readonly verifiedSnapshots?: () => Promise<readonly string[]>
  readonly listSnapshots?: () => Promise<readonly SnapshotInfo[]>
  readonly idbConsistency?: () => Promise<IdbConsistencyRead>
  readonly capabilities?: Partial<CapabilityReport>
}

const SEED_REQUIREMENTS: readonly (readonly [keyof EnvironmentSeed, string])[] = [
  ['features', 'F01–F15 端口分组（featurePorts.ts，由用例层装配后注入）'],
  ['snapshot', '操作前快照端口（DP-2 的 capture→对账→commit）'],
  ['clock', '时钟端口（业务侧不读 Date）'],
  ['ids', 'id 端口（业务侧不读随机源）'],
  ['checksum', '校验和端口（快照 / 迁移对账都用它）'],
]

const isMissing = (value: unknown): boolean => value === undefined || value === null

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

// ───────────────────────────────────────────── 装配结果（子项 A：真正的装配闭环）

/** 槽位缺失的逐条清单（不抛错、只陈述，供 `assembleMobilePorts` 一次列全）。 */
const missingSlotGaps = (registry: PortRegistry): AssemblyGap[] =>
  PORT_SLOTS.filter((slot) => !registry.has(slot)).map((slot) => {
    const contract = SLOT_CONTRACTS[slot]
    return { kind: 'port-slot' as const, name: slot, detail: `等 ${contract.owner} 的 ${contract.deliverable}` }
  })

/** seed 必填项的逐条清单。`seed = null` 表示「连用例层的端口都还没有」。 */
const missingSeedGaps = (seed: EnvironmentSeed | null): AssemblyGap[] => {
  if (seed === null) {
    return SEED_REQUIREMENTS.map(([name, detail]) => ({ kind: 'seed' as const, name, detail }))
  }
  const record = seed as unknown as Record<string, unknown>
  return SEED_REQUIREMENTS.filter(([name]) => isMissing(record[name])).map(([name, detail]) => ({
    kind: 'seed' as const,
    name,
    detail,
  }))
}

/**
 * 装配一个槽位：调工厂 → 查成员。
 *
 * 三条失败面都**不带兜底**（开库失败不是「没有数据」，缺成员不是「大概能用」）：
 *   · 工厂抛错 → 原因码原样带上（开库失败 / 权限被拒 / 句柄占用，用户能做的事完全不同）；
 *   · 工厂返回的不是对象 → 抛；
 *   · 返回对象缺合同成员 → 抛，并列出缺的成员名（合同加方法时这里自动跟着红）。
 */
const resolveSlot = async (registry: PortRegistry, slot: PortSlot): Promise<unknown> => {
  const factory = registry.factoryOf(slot)
  if (factory === undefined) {
    // 只可能在「装配过程中被注销」，仍然按缺槽位显式失败，不返回半成品。
    throw new PortAssemblyError([{ kind: 'port-slot', name: slot, detail: '槽位在装配过程中消失' }])
  }
  let ports: unknown
  try {
    ports = await factory()
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    const codeText = typeof code === 'string' && code.length > 0 ? code : 'unknown'
    throw new PortAssemblyError([
      { kind: 'port-slot', name: slot, detail: `槽位工厂抛错（${codeText}）：${errorMessage(error)}` },
    ])
  }
  const contract = SLOT_CONTRACTS[slot]
  const members = (ports ?? null) as Record<string, unknown> | null
  if (members === null || typeof members !== 'object') {
    throw new PortAssemblyError([
      { kind: 'port-slot', name: slot, detail: `槽位工厂返回的不是对象（${typeof ports}）` },
    ])
  }
  const missingMembers = contract.members.filter((member) => isMissing(members[member]))
  if (missingMembers.length > 0) {
    throw new PortAssemblyError([{ kind: 'port-slot', name: slot, detail: `缺成员 ${missingMembers.join(', ')}` }])
  }
  return ports
}

/**
 * 由注册表装配出**完整的** `MobilePorts`（W14-01 子项 A 的落点）。
 *
 * 与 `createMobileEnvironmentLoader` 的区别只是「谁调用」：本函数返回**端口对象本身**，
 * 于是单测与诊断页可以直接检查「装上以后 `ports.network` 是不是真存在」，
 * 而不必先起一整个 `startShell`。
 *
 * 口径（三条，每条都有负向对照在 `tests/unit/w14-01-assembly.test.mjs`）：
 *   1. **一次列全**：缺槽位与缺 seed 项全部收集完再抛 `PortAssemblyError`，
 *      `gaps` 里既有 `kind: 'port-slot'` 也有 `kind: 'seed'`；
 *   2. **空注册表必抛**：`assembleMobilePorts(createPortRegistry(), null)` 一定失败，
 *      不许因为「先把流程跑通」就放行一份空端口；
 *   3. **先查缺再执行**：只要有一个 gap 就不调任何工厂 —— 少一次「开了库又抛错」的副作用。
 */
export const assembleMobilePorts = async (
  registry: PortRegistry = defaultPortRegistry,
  seed: EnvironmentSeed | null = null
): Promise<MobilePorts> => {
  const gaps: AssemblyGap[] = [...missingSlotGaps(registry), ...missingSeedGaps(seed)]
  if (gaps.length > 0) {
    throw new PortAssemblyError(gaps)
  }
  const resolved = seed as EnvironmentSeed
  const built = new Map<PortSlot, unknown>()
  for (const slot of PORT_SLOTS) {
    built.set(slot, await resolveSlot(registry, slot))
  }

  const sqlite = built.get('sqlite') as SqliteSlotPorts
  const legacy = built.get('legacy-idb') as LegacyIdbSlotPorts
  const host = built.get('host-ports') as HostPortsSlotPorts
  const adapters = built.get('native-adapters') as NativeAdaptersSlotPorts

  return {
    network: host.network,
    secureStore: host.secureStore,
    files: host.files,
    clock: resolved.clock,
    ids: resolved.ids,
    checksum: resolved.checksum,
    journalStore: sqlite.journalStore,
    stateStore: sqlite.stateStore,
    snapshot: resolved.snapshot,
    source: legacy.source,
    target: sqlite.target,
    witness: sqlite.witness,
    sourceSnapshot: legacy.sourceSnapshot,
    ...(resolved.verifiedSnapshots === undefined ? {} : { verifiedSnapshots: resolved.verifiedSnapshots }),
    ...(resolved.listSnapshots === undefined ? {} : { listSnapshots: resolved.listSnapshots }),
    ...(resolved.idbConsistency === undefined ? {} : { idbConsistency: resolved.idbConsistency }),
    adapters: adapters.adapters,
    features: resolved.features,
  }
}

/**
 * 造一个 `ShellEnvironmentLoader`（给 `startShell` 用）。
 *
 * 只是把 {@link assembleMobilePorts} 包成 `() => Promise<RootEnvironment>`：
 * 装配口径只有一份真源，loader 不再自己抄一遍缺项判定。
 *
 * `seed = null` 表示「连用例层的端口都还没有」—— 这就是当前的移动端现场。
 */
export const createMobileEnvironmentLoader = (
  seed: EnvironmentSeed | null = null,
  registry: PortRegistry = defaultPortRegistry
): ShellEnvironmentLoader => {
  const inputs = seed
  return async (): Promise<RootEnvironment> => {
    const ports = await assembleMobilePorts(registry, inputs)
    // 上面已经把所有缺失项列完并抛过，走到这里的 `inputs` 一定不是 null。
    const resolved = inputs as EnvironmentSeed
    return {
      platform: resolved.platform,
      ports,
      ...(resolved.capabilities === undefined ? {} : { capabilities: resolved.capabilities }),
    }
  }
}
