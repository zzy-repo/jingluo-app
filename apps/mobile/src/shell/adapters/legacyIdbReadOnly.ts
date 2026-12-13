/**
 * 安卓候选包：**只读**访问旧 WebView / IndexedDB 聊天数据（`found` / `absent` / `unknown` 三态）。
 *
 * ## 为什么是「三态」，而不是「有旧数据 / 没有旧数据」
 *
 * 早先壳侧有一整套「注入脚本去旧壳 origin 读旧 IndexedDB」的实现，后来**整套删除**（理由见
 * `legacyMigrationBridge.ts` 文件头）：新包内 WebView 的数据目录与旧 Capacitor 壳未必是同一份，
 * 覆盖安装后照样读不到旧库 —— 那时探出来的 `not-found` 是**假结论**（把「看不到」说成
 * 「用户没有旧数据」）。本文件把那个教训写进类型：
 *
 *   · `found`   —— 真的读到了旧库，且带一份**只读数据源**（下表：库版本 / store 清单 / 行 / 设置 / 附件字节）；
 *   · `absent`  —— **该版本所有已知位置都检查过并确认没有**，且目录身份已证明是旧壳那一份；
 *   · `unknown` —— 目录身份不确定、超时、读取失败、未知结构版本、附件批不完整……**一律失败关闭**。
 *
 * 三条不许违反的口径（每一条都对应一次「数据凭空消失」）：
 *
 *  1. **打开一个空 WebView 只能返回 `unknown`**：证明不了「这个 WebView 看的就是旧壳那份数据目录」
 *     时，`databases()` 里查不到旧库只说明「这个 origin 在这个数据目录里没有库」，绝不能说
 *     「用户没有旧数据」。所以 `read()` 只在**位置报告里已经 `checked-found`** 时才去开 WebView；
 *     一个位置都没找到时**根本不开 WebView**，直接按目录身份判 `absent` / `unknown`。
 *  2. **绝不创建空库、绝不升级旧库、绝不写回**：页面侧先查 `indexedDB.databases()`，查不到就报
 *     `db-not-found`（映射成 `unknown`）；万一路进 `onupgradeneeded`（= 库其实不存在）当场 abort；
 *     事务一律 `readonly`；本文件全文没有一处写操作。
 *  3. **附件按批传输、有内存上限**：二进制（`files.blob` / 应用内背景图）不能进 `postMessage` 的
 *     JSON，页面转 base64 后**按 `maxBatchBytes` 分批**发；RN 侧边收边计账，单个附件超上限、
 *     单批超上限、累计超上限、批不完整（少一条 / 序号跳号 / `blobCount` 对不上）—— 全部失败关闭。
 *
 * ## 分层
 *
 * 本文件**零平台依赖**、零 import：解析、三态判定、失败关闭全是纯函数，超时只经注入的
 * `LegacyReadOnlyTimeoutPort`，访问旧库只发生在注入的 `LegacyIdbReadHost` 里（页面脚本是字符串，
 * 不在本进程执行）。真 WebView 不进单测：`tests/unit/legacy-idb-readonly-three-state.test.mjs`
 * 全用替身宿主驱动。
 *
 * 与既有实现的口径对齐（**不 import**，因为 `packages/infrastructure/src/migration/**` 不在本次
 * 可写范围、且 mobile 的类型 program 未登记 `@jingluo/infrastructure/migration` 子路径）：
 *   · 库名 / v12 基线 store / 可选 store / 版本白名单逐字抄自
 *     `packages/infrastructure/src/migration/bridge/webviewIdbExtractor.ts`，那个文件再逐字抄自
 *     `src/services/chat/db.ts`；三者由用例现场读源码比对（改一处漏另一处当场红）。
 *   · 页面脚本的失败关闭顺序（先 `databases()`、绝不在不存在的库上 `open()`、`onupgradeneeded`
 *     立即 abort）与那份提取器一致。
 */

// ───────────────────── 旧库身份（抄自 db.ts / webviewIdbExtractor.ts，用例现场比对） ─────────────────────

/** 旧库名（`src/services/chat/db.ts` 的 `openDB<ChatDB>('chat-demo', …)`）。 */
export const LEGACY_IDB_DB_NAME = 'chat-demo'

/** 本仓库当前建库是第几版（`db.ts` 的 `DB_VERSION`）。只用于展示，不用来拒绝真机读数。 */
export const LEGACY_IDB_BASELINE_SCHEMA_VERSION = 15

/**
 * 允许出现的旧库 schema 版本白名单。
 *
 * 为什么要有白名单而不是「≥12 都行」：结构版本决定行语义。版本不在白名单里 ⇒ 我们**不知道**
 * 这张表里是什么，按 `unknown-schema-version` 失败关闭，比按老语义硬读安全。
 */
export const LEGACY_IDB_KNOWN_SCHEMA_VERSIONS: readonly number[] = Object.freeze([12, 13, 14, 15])

/** **v12 就有的 6 个 store —— 强制层**：少一个就说明「没读完」，不许当成 0 条。 */
export const LEGACY_IDB_REQUIRED_STORES: readonly string[] = Object.freeze([
  'sessions',
  'sessionSummaries',
  'files',
  'sessionsStaging',
  'filesStaging',
  'appAssets',
])

/** **v13–v15 才有的 3 个 store —— 可选层**：v12 设备本来就没有，缺失不是错误。 */
export const LEGACY_IDB_OPTIONAL_STORES: readonly string[] = Object.freeze([
  'attachments',
  'attachmentTexts',
  'sessionMemory',
])

/** 页面 → RN 侧的唯一消息种类。对不上就是「页面脚本不是这一版」，不许猜着解析。 */
export const LEGACY_IDB_MESSAGE_KIND = 'legacy-idb-readonly'

/** 端口方法清单（装配层用它核「注入的宿主是不是这个端口」）。 */
export const LEGACY_IDB_READ_ONLY_METHODS: readonly string[] = Object.freeze(['capability', 'read', 'close'])

/**
 * **已知位置清单**（旧壳 WebView 数据目录的几种布局）。
 *
 * 为什么是「位置 id」而不是绝对路径：绝对路径含包名与 Android 私有目录结构，属平台细节，
 * 由原生证据采集侧（`JingluoLegacyIdbModule.kt`）按同一组 id 展开；本文件只认 id。
 *
 * `absent` 的判据是「**每一个** id 都有 `checked-absent` 报告」：少检查一个布局就说没有，
 * 等于替用户回答「你没有旧数据」。
 */
export const LEGACY_IDB_KNOWN_LOCATION_IDS: readonly string[] = Object.freeze([
  /** `<应用数据目录>/app_webview/Default/IndexedDB` —— 最常见的 WebView 默认 profile */
  'app-webview-default',
  /** `<应用数据目录>/app_webview/IndexedDB` —— 老版本 WebView 的平铺布局 */
  'app-webview-root',
  /** `<应用数据目录>/app_webview_<进程名>/Default/IndexedDB` —— 多进程 / 独立进程 WebView 的布局 */
  'app-webview-process-suffixed',
])

/** 缺省上限。**本文件不写死任何阈值**：调用方必须能覆盖它们，单测靠小值把边界打出来。 */
export type LegacyIdbReadOnlyLimits = {
  /** 一次读取的总期限（注入 `LegacyReadOnlyTimeoutPort`，本文件不出现 `setTimeout`）。 */
  readonly timeoutMs: number
  /** 单条消息里附件 base64 的上限。 */
  readonly maxBatchBytes: number
  /** 累计附件字节上限（= RN 侧内存上限的显式记账口径）。 */
  readonly maxAccumulatedBytes: number
  /** 消息条数上限（批数 + 1 条头消息），防「无限分批」把内存与事件循环拖死。 */
  readonly maxBatchCount: number
  /** 单个附件字节上限：超了就不可能是聊天附件，按失败关闭处理，不偷偷截断。 */
  readonly maxSingleAttachmentBytes: number
}

export const LEGACY_IDB_DEFAULT_LIMITS: LegacyIdbReadOnlyLimits = Object.freeze({
  timeoutMs: 60000,
  maxBatchBytes: 256 * 1024,
  maxAccumulatedBytes: 8 * 1024 * 1024,
  maxBatchCount: 256,
  maxSingleAttachmentBytes: 2 * 1024 * 1024,
})

// ───────────────────────────────── 三态结果 ─────────────────────────────────

/** 旧库某 store 的一行（旧库原样；Blob 已摘到 `attachments` 里，见 `LegacyReadOnlyAttachment`）。 */
export type LegacyReadOnlyRow = Readonly<Record<string, unknown>>

export type LegacyReadOnlyStore = {
  readonly name: string
  readonly keyPath: string
  readonly rows: readonly LegacyReadOnlyRow[]
}

/** 旧库里某个二进制字段的字节（base64 原文 + 声明的字节数，两者必须自洽）。 */
export type LegacyReadOnlyAttachment = {
  readonly store: string
  readonly field: string
  readonly key: string
  readonly bytes: number
  readonly base64: string
  readonly mimeType?: string
}

/** `found` 携带的**只读数据源**。没有它就没有 `found`（有库但没有可校验数据 = `unknown`）。 */
export type LegacyReadOnlySource = {
  readonly dbName: string
  readonly schemaVersion: number
  /** 这份数据是从哪个已知位置读出来的（进日志/进待决项，不含用户内容）。 */
  readonly locationId: string
  readonly storeNames: readonly string[]
  readonly stores: readonly LegacyReadOnlyStore[]
  readonly attachments: readonly LegacyReadOnlyAttachment[]
  readonly settings: Readonly<Record<string, string>>
}

export type LegacyReadOnlyFound = {
  readonly state: 'found'
  readonly reason: 'legacy-idb-present'
  readonly detail: string
  readonly source: LegacyReadOnlySource
}

export type LegacyReadOnlyAbsent = {
  readonly state: 'absent'
  readonly reason: 'all-known-locations-checked-empty'
  readonly detail: string
  /** 真的检查过（并确认没有）的位置 id 清单 —— 这是 `absent` 的全部证据。 */
  readonly checkedLocationIds: readonly string[]
}

export type LegacyReadOnlyUnknownReason =
  /** 没有宿主（未接 WebView / 未接原生证据）—— 这台机器没有这个能力，不是「没有旧数据」。 */
  | 'capability-blocked'
  | 'host-unavailable'
  /** 读取超时（已尝试卸载 WebView）。 */
  | 'timeout'
  /** 宿主没能装载/交付消息。 */
  | 'webview-load-failed'
  /** 消息不是 JSON / 空串。 */
  | 'payload-not-json'
  /** 消息是 JSON 但形状不符（kind / 行 / 键 / 设置任一处）。 */
  | 'payload-shape'
  /** 页面读到的库名不是我们要的那个。 */
  | 'db-name-mismatch'
  /** 旧库 schema 版本不在白名单：结构读不懂，不许按老语义硬读。 */
  | 'unknown-schema-version'
  /** 缺 v12 基线 store（没读完，或者根本不是 chat-demo 库）。 */
  | 'missing-required-store'
  /** 页面里读库过程本身失败 / 位置目录读不出来。 */
  | 'read-failed'
  /** 页面的 `open()` 走进了 `onupgradeneeded` = 库不存在、再open就会新建空库。 */
  | 'db-would-be-created'
  /** 页面在**这个** WebView 里看不到旧库 —— 不等于「用户没有旧数据」，所以是 `unknown`。 */
  | 'db-not-observed'
  /** 目录身份不确定（包名/签名/数据目录继承/内部残留任一条给不出证据）。 */
  | 'identity-uncertain'
  /** 有位置没被检查（原生证据缺项 / 出现不认识的 location id）。 */
  | 'location-not-inspected'
  /** 附件分批不完整（条数、序号、`blobCount` 对不上）。 */
  | 'attachment-batch-incomplete'
  /** 附件超出内存上限（单批 / 累计）。 */
  | 'attachment-memory-cap'
  /** 单个附件超上限：不截断、不猜。 */
  | 'attachment-too-large'
  /** 读取器已关闭。 */
  | 'closed'
  /** 并发调用（先到的那次还没结束）。 */
  | 'concurrent-read'

// A typed bridge failure carries its code and optional size limits, never raw host details.
export class LegacyNativeBridgeFailure extends Error {
  readonly bridgeCode: string | null
  readonly sizes: { readonly observedBytes: number; readonly limitBytes: number } | undefined

  constructor(bridgeCode: string | null, message: string, sizes?: { readonly observedBytes: number; readonly limitBytes: number }) {
    super(message)
    this.bridgeCode = bridgeCode
    this.sizes = sizes
  }
}

export type LegacyReadFailureStage = 'inspect-locations' | 'inspect-identity' | 'webview-exchange' | 'parse-messages'

export type LegacyReadOnlyUnknown = {
  readonly failureStage?: LegacyReadFailureStage
  readonly nativeBridgeCode?: string | null
  readonly observedBytes?: number
  readonly limitBytes?: number
  readonly state: 'unknown'
  readonly reason: LegacyReadOnlyUnknownReason
  readonly detail: string
}

/** 三态只读结果。`found` 之外的两个态**都不带数据源** —— 不让上层有「空就空着用」的机会。 */
export type LegacyReadOnlyResult = LegacyReadOnlyFound | LegacyReadOnlyAbsent | LegacyReadOnlyUnknown

/** 三态字面量（装配层/用例用它核状态机没有第四种出口）。 */
export const LEGACY_IDB_READ_ONLY_STATES: readonly string[] = Object.freeze(['found', 'absent', 'unknown'])

// ───────────────────────────────── 目录身份 ─────────────────────────────────
//
// 「这个 WebView 数据目录是不是旧壳那一份」是整套能力的**唯一前提**。四个证据位全部由宿主给出，
// 判定留在这里（纯函数），因为它是数据安全口径，不是平台细节。

export type LegacyDataDirIdentityEvidence = {
  /** 运行期包名 == 旧壳 applicationId（同一份 `/data/data/<pkg>/`）。 */
  readonly packageNameMatchesLegacy: boolean
  /** 当前安装包签名证书摘要 == 旧壳证书摘要（换个签名就是另一个应用，数据目录同名也不同源）。 */
  readonly signingCertMatchesLegacy: boolean
  /**
   * WebView 数据目录早于「本次安装」就存在（目录 mtime < `firstInstallTime`）。
   * 这条排掉的是「刚建出来的空目录」：新包首次启动时 WebView 会立刻建目录，
   * 于是「查不到旧库」变成事实，而不是身份问题。
   */
  readonly dataDirInheritedFromEarlierInstall: boolean
  /** 目录内部有没有旧壳留下的东西（旧 origin 的 IndexedDB 目录）。`unknown` = 没看进去。 */
  readonly legacyResidue: 'present' | 'absent' | 'unknown'
}

export type LegacyDataDirIdentity = {
  readonly status: 'confirmed' | 'uncertain'
  /** 一句话原因（进日志；不含用户内容）。 */
  readonly detail: string
}

/**
 * 目录身份判定。四条**同时**成立才算 `confirmed`：
 *   包名同 → 同一个数据目录路径；签名同 → 同一个应用身份；目录继承 → 目录里有旧安装的数据；
 *   残留可读（`present` / `absent`，不是 `unknown`）→ 我们真的看进去了。
 *
 * 任一条给不出证据 ⇒ `uncertain`。**没有「大概率是」这一档**：`absent` 是给用户的正面结论，
 * 只允许建立在能给出证据的前提下。
 */
export const evaluateDataDirIdentity = (evidence: LegacyDataDirIdentityEvidence): LegacyDataDirIdentity => {
  const missing: string[] = []
  if (!evidence.packageNameMatchesLegacy) {
    missing.push('运行期包名与旧壳 applicationId 不同')
  }
  if (!evidence.signingCertMatchesLegacy) {
    missing.push('签名证书与旧壳不一致（或取不到）')
  }
  if (!evidence.dataDirInheritedFromEarlierInstall) {
    missing.push('WebView 数据目录不能证明早于本次安装（可能刚建出来）')
  }
  if (evidence.legacyResidue === 'unknown') {
    missing.push('看不到旧壳在数据目录里的残留（目录不可读）')
  }
  if (missing.length > 0) {
    return { status: 'uncertain', detail: `目录身份无法确认：${missing.join('；')}` }
  }
  return {
    status: 'confirmed',
    detail: `目录身份已确认（残留：${evidence.legacyResidue}）`,
  }
}

// ───────────────────────────────── 位置报告 ─────────────────────────────────

export const LEGACY_LOCATION_STATUSES: readonly string[] = Object.freeze([
  /** 检查过，这里有旧 origin 的库目录（可以开 WebView 读了）。 */
  'checked-found',
  /** 检查过，这里没有旧 origin 的库。 */
  'checked-absent',
  /** 没检查到（原生证据缺项）。 */
  'not-inspected',
  /** 身份不确定（目录在别处 / 结构不认识 / 认不出是哪个 origin）。 */
  'identity-uncertain',
  /** 目录存在但读不出来（权限、损坏、非目录）。 */
  'unreadable',
])

export type LegacyLocationStatus = (typeof LEGACY_LOCATION_STATUSES)[number]

export type LegacyLocationReport = {
  readonly locationId: string
  readonly status: LegacyLocationStatus
  readonly detail?: string
  readonly totalBytes?: number
}

/** 每个 id 的聚合结果：`checked-found` 优先，其次未解决，最后才是 `checked-absent`。 */
type LocationAggregate = {
  readonly locationId: string
  readonly found: boolean
  readonly unresolved: LegacyReadOnlyUnknownReason | null
  readonly checkedAbsent: boolean
  readonly details: readonly string[]
}

const aggregateLocations = (
  locations: readonly LegacyLocationReport[],
): { readonly aggregates: readonly LocationAggregate[]; readonly unknownIds: readonly string[] } => {
  const byId = new Map<string, LegacyLocationReport[]>()
  const unknownIds: string[] = []
  for (const report of locations) {
    if (typeof report.locationId !== 'string' || report.locationId.length === 0) {
      unknownIds.push(String(report.locationId))
      continue
    }
    const list = byId.get(report.locationId) ?? []
    list.push(report)
    byId.set(report.locationId, list)
  }
  const aggregates: LocationAggregate[] = []
  for (const [locationId, reports] of byId) {
    let found = false
    let checkedAbsent = false
    let unresolved: LegacyReadOnlyUnknownReason | null = null
    const details: string[] = []
    for (const report of reports) {
      if (report.detail !== undefined && report.detail !== '') {
        details.push(report.detail)
      }
      if (report.status === 'checked-found') {
        found = true
        continue
      }
      if (report.status === 'checked-absent') {
        checkedAbsent = true
        continue
      }
      if (report.status === 'identity-uncertain') {
        unresolved = unresolved ?? 'identity-uncertain'
        continue
      }
      if (report.status === 'unreadable') {
        unresolved = unresolved ?? 'read-failed'
        continue
      }
      unresolved = unresolved ?? 'location-not-inspected'
    }
    aggregates.push({ locationId, found, unresolved, checkedAbsent, details })
  }
  return { aggregates, unknownIds }
}

// ───────────────────────────────── 三态判定 ─────────────────────────────────

export type LegacyReadAttempt =
  /** 拿到并校验过一份快照。 */
  | { readonly kind: 'snapshot'; readonly source: LegacyReadOnlySource }
  /** 尝试过但失败（超时 / 形状 / 缺 store / 版本 / 批不完整 …）。 */
  | { readonly kind: 'failure'; readonly reason: LegacyReadOnlyUnknownReason; readonly detail: string }
  /** 没有尝试读（位置里没找到旧库，或身份不确定到不该开 WebView）。 */
  | { readonly kind: 'not-attempted' }

export type LegacyReadDecisionInput = {
  readonly identity: LegacyDataDirIdentity
  readonly locations: readonly LegacyLocationReport[]
  readonly attempt: LegacyReadAttempt
  /** 已知位置 id 清单，缺省 `LEGACY_IDB_KNOWN_LOCATION_IDS`。 */
  readonly knownLocationIds?: readonly string[]
}

const unknownOf = (reason: LegacyReadOnlyUnknownReason, detail: string): LegacyReadOnlyUnknown => ({
  state: 'unknown',
  reason,
  detail,
})

/**
 * 三态判定（纯函数，顺序即失败关闭的优先级）：
 *
 *  1. 读取尝试失败 ⇒ `unknown`（**先看失败**：一次失败的读取不能被别的位置的 `checked-absent` 盖掉）；
 *  2. 出现不认识的 location id ⇒ `unknown`（说明原生证据与我们对不上，不许静默忽略）；
 *  3. 有位置没被检查 / 身份不确定 / 读不出来 ⇒ `unknown`；
 *  4. 有位置 `checked-found`：
 *      · 身份未确认 ⇒ `unknown`（读到了也不敢说这是旧壳那份数据）；
 *      · 没有可校验快照 ⇒ `unknown`（有库没数据 = 失败，不是「空库」）；
 *      · 否则 ⇒ `found`；
 *  5. 没有任何位置 `checked-found`（全部 `checked-absent`）：
 *      · 缺少某个已知位置 id 的报告 ⇒ `unknown`（少查一个布局就说没有，等于替用户回答）；
 *      · 身份未确认 ⇒ `unknown`；
 *      · 否则 ⇒ `absent`。
 */
export const decideLegacyReadOutcome = (input: LegacyReadDecisionInput): LegacyReadOnlyResult => {
  if (input.attempt.kind === 'failure') {
    return unknownOf(input.attempt.reason, input.attempt.detail)
  }
  const known = input.knownLocationIds ?? LEGACY_IDB_KNOWN_LOCATION_IDS
  const { aggregates, unknownIds: unknownIdsFromReports } = aggregateLocations(input.locations)
  const unknownIds = aggregates
    .filter((entry) => !known.includes(entry.locationId))
    .map((entry) => entry.locationId)
    .concat(unknownIdsFromReports)
  if (unknownIds.length > 0) {
    return unknownOf('location-not-inspected', `位置报告里有不认识/空的 location id：${unknownIds.join(', ')}`)
  }
  const unresolved = aggregates.filter((entry) => entry.unresolved !== null)
  if (unresolved.length > 0) {
    const first = unresolved[0]
    const details = unresolved
      .map((entry) => `${entry.locationId}:${entry.unresolved}${entry.details.length > 0 ? `(${entry.details.join(';')})` : ''}`)
      .join(' | ')
    return unknownOf(first.unresolved ?? 'read-failed', `有位置没被检查完：${details}`)
  }
  const found = aggregates.filter((entry) => entry.found)
  if (found.length > 0) {
    if (input.identity.status !== 'confirmed') {
      return unknownOf(
        'identity-uncertain',
        `位置里看到了旧库（${found.map((entry) => entry.locationId).join(', ')}），但${input.identity.detail}`,
      )
    }
    if (input.attempt.kind !== 'snapshot') {
      return unknownOf(
        'read-failed',
        '位置报告说这里有旧库，但没有拿到可校验的数据（有库无数据不等于空库）',
      )
    }
    return {
      state: 'found',
      reason: 'legacy-idb-present',
      detail: `${input.identity.detail}；数据来自位置 ${input.attempt.source.locationId}，库版本 v${input.attempt.source.schemaVersion}`,
      source: input.attempt.source,
    }
  }
  const missingKnown = known.filter((id) => !aggregates.some((entry) => entry.locationId === id))
  if (missingKnown.length > 0) {
    return unknownOf('location-not-inspected', `以下已知位置没有任何检查报告：${missingKnown.join(', ')}`)
  }
  if (input.identity.status !== 'confirmed') {
    return unknownOf('identity-uncertain', `所有已知位置都是空的，但${input.identity.detail}`)
  }
  if (input.attempt.kind !== 'not-attempted') {
    return unknownOf('payload-shape', '所有位置都报空，却拿到了读取结果：证据自相矛盾，按失败处理')
  }
  return {
    state: 'absent',
    reason: 'all-known-locations-checked-empty',
    detail: `${input.identity.detail}；${known.length} 个已知位置全部检查过且没有旧库（${known.join(', ')}）`,
    checkedLocationIds: [...known],
  }
}

// ───────────────────────────────── 消息解析（逐字段校验） ─────────────────────────────────

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

const isFiniteInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value)

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
// 与 legacyIdbReadOnlyWiring 的原生单批 JSON 外壳余量相同；不是附件预算。
const BATCH_MESSAGE_OVERHEAD_BYTES = 4096

/** 只算长度不真解码：核对页面声明的 `bytes` 与 base64 是否自洽（截断的 base64 JSON 解析不会报错）。 */
const declaredBase64Bytes = (text: string, where: string): number => {
  if (!BASE64_PATTERN.test(text)) {
    throw new LegacyReadOnlyParseError('payload-shape', `${where} 的 base64 含非法字符`)
  }
  const pad = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0
  const length = text.length - pad
  const remainder = length % 4
  // 兼容旧的不带填充的完整值；有填充时必须恰好补齐，末尾未用位必须为零。
  const last = BASE64_ALPHABET.indexOf(text.charAt(length - 1))
  if (remainder === 1 || (pad > 0 && text.length % 4 !== 0) ||
      (remainder === 2 && (last & 15) !== 0) || (remainder === 3 && (last & 3) !== 0)) {
    throw new LegacyReadOnlyParseError('payload-shape', `${where} 的 base64 长度或填充不合法`)
  }
  return Math.floor((length * 3) / 4)
}

/** 解析阶段的失败（内部用异常做短路，出口一律折成 `failure` 结果，不外泄异常类型）。 */
class LegacyReadOnlyParseError extends Error {
  readonly reason: LegacyReadOnlyUnknownReason

  constructor(reason: LegacyReadOnlyUnknownReason, message: string) {
    super(message)
    this.name = 'LegacyReadOnlyParseError'
    this.reason = reason
  }
}

/** 页面允许上报的失败码（其余「页面说失败」一律按形状不符处理，不猜它的码）。 */
const PAGE_FAILURE_CODES: Readonly<Record<string, LegacyReadOnlyUnknownReason>> = Object.freeze({
  'db-not-found': 'db-not-observed',
  'idb-unavailable': 'capability-blocked',
  'idb-databases-unavailable': 'capability-blocked',
  'db-would-be-created': 'db-would-be-created',
  'read-failed': 'read-failed',
  'blob-read-failed': 'read-failed',
  'attachment-memory-cap': 'attachment-memory-cap',
  'attachment-too-large': 'attachment-too-large',
  'untransmittable-value': 'payload-shape',
})

type ParsedHeader = {
  readonly dbName: string
  readonly schemaVersion: number
  readonly storeNames: readonly string[]
  readonly stores: readonly LegacyReadOnlyStore[]
  readonly settings: Readonly<Record<string, string>>
  readonly blobCount: number
}

const parseHeader = (raw: Record<string, unknown>, expectedDbName: string): ParsedHeader => {
  const dbName = nonEmptyString(raw['dbName'])
  if (dbName === undefined) {
    throw new LegacyReadOnlyParseError('payload-shape', '头消息缺 dbName')
  }
  if (dbName !== expectedDbName) {
    throw new LegacyReadOnlyParseError(
      'db-name-mismatch',
      `页面读到的库名 ${dbName} 不是 ${expectedDbName}：拿到的是另一个库，不能当旧库用`,
    )
  }
  const version = raw['version']
  if (!isFiniteInteger(version) || version <= 0) {
    throw new LegacyReadOnlyParseError('payload-shape', `页面报的库版本不是正整数：${String(version)}`)
  }
  if (!LEGACY_IDB_KNOWN_SCHEMA_VERSIONS.includes(version)) {
    throw new LegacyReadOnlyParseError(
      'unknown-schema-version',
      `旧库结构版本 v${version} 不在白名单 [${LEGACY_IDB_KNOWN_SCHEMA_VERSIONS.join(', ')}] 内：不认识的结构不许硬读`,
    )
  }
  const rawStoreNames = raw['storeNames']
  if (!Array.isArray(rawStoreNames) || rawStoreNames.length === 0) {
    throw new LegacyReadOnlyParseError(
      'payload-shape',
      '页面没有报出任何 object store：空清单不等于「旧库没有数据」',
    )
  }
  const storeNames: string[] = []
  for (const entry of rawStoreNames) {
    const name = nonEmptyString(entry)
    if (name === undefined) {
      throw new LegacyReadOnlyParseError('payload-shape', 'store 名里有非空字符串以外的值')
    }
    if (storeNames.includes(name)) {
      throw new LegacyReadOnlyParseError('payload-shape', `store 名重复：${name}`)
    }
    storeNames.push(name)
  }
  const missingRequired = LEGACY_IDB_REQUIRED_STORES.filter((name) => !storeNames.includes(name))
  if (missingRequired.length > 0) {
    throw new LegacyReadOnlyParseError(
      'missing-required-store',
      `提取结果缺少 v12 基线的 object store：${missingRequired.join(', ')}（没读完的 store 不许当成 0 条）`,
    )
  }
  if (!Array.isArray(raw['stores'])) {
    throw new LegacyReadOnlyParseError('payload-shape', '头消息里没有 stores 数组')
  }
  const stores: LegacyReadOnlyStore[] = []
  for (const entry of raw['stores']) {
    if (!isRecord(entry)) {
      throw new LegacyReadOnlyParseError('payload-shape', 'stores 里有一项不是对象')
    }
    const name = nonEmptyString(entry['name'])
    if (name === undefined) {
      throw new LegacyReadOnlyParseError('payload-shape', 'stores 里有一项缺 name')
    }
    const keyPath = nonEmptyString(entry['keyPath'])
    if (keyPath === undefined) {
      throw new LegacyReadOnlyParseError(
        'payload-shape',
        `store ${name} 缺 keyPath：没有主键就无法对账（形似读完，实际没法验）`,
      )
    }
    if (!Array.isArray(entry['rows'])) {
      throw new LegacyReadOnlyParseError('payload-shape', `store ${name} 的 rows 不是数组`)
    }
    const rows: LegacyReadOnlyRow[] = []
    for (const row of entry['rows']) {
      if (!isRecord(row)) {
        throw new LegacyReadOnlyParseError('payload-shape', `store ${name} 里有一行不是对象`)
      }
      const key = row[keyPath]
      const keyOk = (typeof key === 'string' && key.length > 0) || isFiniteInteger(key)
      if (!keyOk) {
        throw new LegacyReadOnlyParseError(
          'payload-shape',
          `store ${name} 有一行缺主键 ${keyPath}（条数对得上也没有意义）`,
        )
      }
      rows.push(row)
    }
    stores.push({ name, keyPath, rows })
  }
  const dumped = stores.map((store) => store.name)
  if (new Set(dumped).size !== dumped.length) {
    throw new LegacyReadOnlyParseError('payload-shape', 'stores 里同一个 store 出现了两次')
  }
  const undumped = storeNames.filter((name) => !dumped.includes(name))
  if (undumped.length > 0) {
    throw new LegacyReadOnlyParseError(
      'payload-shape',
      `页面报了 store 但没有读出内容：${undumped.join(', ')}（读一半不许当读完）`,
    )
  }
  const unreported = dumped.filter((name) => !storeNames.includes(name))
  if (unreported.length > 0) {
    throw new LegacyReadOnlyParseError('payload-shape', `读出了没有报过的 store：${unreported.join(', ')}`)
  }
  if (!isRecord(raw['settings'])) {
    throw new LegacyReadOnlyParseError('payload-shape', '头消息里的 settings 不是对象')
  }
  const settings: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw['settings'])) {
    if (typeof value !== 'string') {
      throw new LegacyReadOnlyParseError('payload-shape', `设置项 ${key} 的值不是字符串`)
    }
    settings[key] = value
  }
  const blobCount = raw['blobCount'] === undefined ? 0 : raw['blobCount']
  if (!isFiniteInteger(blobCount) || blobCount < 0) {
    throw new LegacyReadOnlyParseError('payload-shape', `头消息的 blobCount 不是非负整数：${String(blobCount)}`)
  }
  return { dbName, schemaVersion: version, storeNames, stores, settings, blobCount }
}

// 仅分片项有 partIndex（从 0 起）/ partCount / totalBytes；bytes 总是本项字节数。
// 非末片按三字节对齐，校验过的 base64 可以直接拼接，不需要整件解码再编码。
const parseBlobEntries = (
  raw: unknown,
  dumpedStores: readonly string[],
  limits: LegacyIdbReadOnlyLimits,
  where: string,
  accept: (entry: LegacyReadOnlyAttachment, wire: Record<string, unknown>) => void,
): void => {
  if (!Array.isArray(raw)) {
    throw new LegacyReadOnlyParseError('payload-shape', `${where} 里的 blobs 不是数组`)
  }
  let batchBytes = 0
  for (const entry of raw) {
    if (!isRecord(entry)) {
      throw new LegacyReadOnlyParseError('payload-shape', `${where} 里有一项不是对象`)
    }
    const store = nonEmptyString(entry['store'])
    const field = nonEmptyString(entry['field'])
    const key = nonEmptyString(entry['key'])
    if (store === undefined || field === undefined || key === undefined) {
      throw new LegacyReadOnlyParseError('payload-shape', `${where} 里有一项缺 store/field/key`)
    }
    if (!dumpedStores.includes(store)) {
      throw new LegacyReadOnlyParseError('payload-shape', `${where} 的 blobs 指向没有读出来的 store：${store}`)
    }
    const bytes = entry['bytes']
    if (!isFiniteInteger(bytes) || bytes < 0) {
      throw new LegacyReadOnlyParseError('payload-shape', `${where} ${store}.${field}@${key} 的字节数不是非负整数`)
    }
    const base64 = entry['base64']
    if (typeof base64 !== 'string') {
      throw new LegacyReadOnlyParseError('payload-shape', `${where} ${store}.${field}@${key} 缺 base64`)
    }
    batchBytes += base64.length
    if (batchBytes > limits.maxBatchBytes) {
      throw new LegacyReadOnlyParseError('attachment-memory-cap', `${where} 的 base64 超过单批上限`)
    }
    const declared = declaredBase64Bytes(base64, `${where} ${store}.${field}@${key}`)
    if (declared !== bytes) {
      throw new LegacyReadOnlyParseError(
        'payload-shape',
        `${where} ${store}.${field}@${key} 自相矛盾：声明 ${bytes} 字节，base64 解出 ${declared} 字节（可能被截断）`,
      )
    }
    if (bytes > limits.maxSingleAttachmentBytes) {
      throw new LegacyReadOnlyParseError(
        'attachment-too-large',
        `附件 ${store}.${field}@${key} 有 ${bytes} 字节，超过单附件上限 ${limits.maxSingleAttachmentBytes}：不截断、不猜`,
      )
    }
    const rawCorrupt = entry['corrupt']
    if (rawCorrupt !== undefined && rawCorrupt !== true) {
      throw new LegacyReadOnlyParseError('payload-shape', `${where} ${store}.${field}@${key} 的 corrupt 标记非法`)
    }
    if (rawCorrupt === true && (store !== 'files' || field !== 'blob' || bytes !== 0 || base64 !== '')) {
      throw new LegacyReadOnlyParseError('payload-shape', `${where} ${store}.${field}@${key} 仅允许损坏 files.blob 携带空隔离占位`)
    }
    const mimeType = entry['mimeType']
    if (mimeType !== undefined && typeof mimeType !== 'string') {
      throw new LegacyReadOnlyParseError('payload-shape', `${where} 的附件 MIME 类型不是字符串`)
    }
    accept({ store, field, key, bytes, base64, ...(mimeType === undefined ? {} : { mimeType }) }, entry)
  }
}

/** 一次只接受一个连续分片序列；绝不按消息自报的片数预分配数组。 */
const collectAttachments = (limits: LegacyIdbReadOnlyLimits) => {
  const attachments: LegacyReadOnlyAttachment[] = []
  const seen = new Set<string>()
  let accumulated = 0
  let quarantined = 0
  let active: {
    id: string
    total: number
    count: number
    mimeType?: string
    parts: string[]
    received: number
    corrupt: boolean
  } | undefined
  const incomplete = (detail: string): never => {
    throw new LegacyReadOnlyParseError('attachment-batch-incomplete', detail)
  }
  const accept = (entry: LegacyReadOnlyAttachment, wire: Record<string, unknown>) => {
    const id = JSON.stringify([entry.store, entry.field, entry.key])
    const index = wire['partIndex'], count = wire['partCount'], total = wire['totalBytes']
    const isCorrupt = wire['corrupt'] === true
    accumulated += entry.bytes
    if (accumulated > limits.maxAccumulatedBytes) {
      throw new LegacyReadOnlyParseError('attachment-memory-cap', '附件累计字节超过内存上限')
    }
    if (index === undefined && count === undefined && total === undefined) {
      if (active || seen.has(id)) incomplete('附件重复或跨批附件中断')
      seen.add(id)
      if (isCorrupt) quarantined += 1
      else attachments.push(entry)
      return
    }
    if (!isFiniteInteger(index) || !isFiniteInteger(count) || !isFiniteInteger(total) ||
        count < 2 || count >= limits.maxBatchCount || index < 0 || index >= count ||
        total < count || entry.base64.length % 4 !== 0 ||
        (!isCorrupt && (entry.bytes <= 0 || (index < count - 1 && entry.bytes % 3 !== 0)))) {
      throw new LegacyReadOnlyParseError('attachment-batch-incomplete', '附件分片序号、总数、字节或编码边界无效')
    }
    if (total > limits.maxSingleAttachmentBytes) throw new LegacyReadOnlyParseError('attachment-too-large', '分片总长超过单附件上限')
    if (index === 0) {
      if (active || seen.has(id)) incomplete('首片重复或上一附件缺片')
      seen.add(id)
      active = {
        id,
        total,
        count,
        ...(entry.mimeType === undefined ? {} : { mimeType: entry.mimeType }),
        parts: [],
        received: 0,
        corrupt: isCorrupt,
      }
    }
    if (!active || active.id !== id || active.parts.length !== index || active.total !== total ||
        active.count !== count || active.mimeType !== entry.mimeType || active.corrupt !== isCorrupt) {
      return incomplete('附件缺片、重复、乱序或元数据不一致')
    }
    if (isCorrupt) {
      active.parts.push('')
      if (index === count - 1) {
        quarantined += 1
        active = undefined
      }
      return
    }
    active.received += entry.bytes
    if (active.received > total || (index === count - 1) !== (active.received === total)) incomplete('附件实际字节与分片总长不符')
    active.parts.push(entry.base64)
    if (index === count - 1) {
      attachments.push({ ...entry, bytes: total, base64: active.parts.join('') })
      active = undefined
    }
  }
  return {
    accept,
    finish(expectedCount: number) {
      if (active || attachments.length + quarantined !== expectedCount) incomplete('附件缺片或数量与头消息不符')
      return attachments
    },
  }
}

export type LegacySnapshotParse =
  | { readonly kind: 'snapshot'; readonly source: LegacyReadOnlySource }
  | { readonly kind: 'failure'; readonly reason: LegacyReadOnlyUnknownReason; readonly detail: string }

/**
 * 把宿主交回的**一整串**消息解析成快照，或者一个带码的失败。
 *
 * 单独导出是刻意的：真机出错时最省事的复现方式是**拿那串原始消息离线跑这个函数**
 * （用例就是这么负向对照的），不用再架一次 WebView。任何一处读不懂都按失败返回，
 * 保证这条路径上不存在「解析失败 → 空导出」的岔路。
 */
export const parseLegacyReadOnlyMessages = (
  messages: readonly string[],
  expected: { readonly dbName: string; readonly limits: LegacyIdbReadOnlyLimits; readonly locationId: string },
): LegacySnapshotParse => {
  const fail = (reason: LegacyReadOnlyUnknownReason, detail: string): LegacySnapshotParse => ({
    kind: 'failure',
    reason,
    detail,
  })
  if (!Array.isArray(messages) || messages.length === 0) {
    return fail('payload-not-json', '宿主没有交付任何消息：空消息不等于「旧库没有数据」')
  }
  if (messages.length > expected.limits.maxBatchCount) {
    return fail(
      'attachment-memory-cap',
      `消息条数 ${messages.length} 超过上限 ${expected.limits.maxBatchCount}：分批协议没被遵守`,
    )
  }
  let head: ParsedHeader | undefined
  let total: number | undefined
  const collector = collectAttachments(expected.limits)
  for (const [index, text] of messages.entries()) {
    if (typeof text !== 'string' || text.trim().length === 0) {
      return fail('payload-not-json', `第 ${index} 条消息是空串`)
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (error) {
      return fail(
        'payload-not-json',
        `第 ${index} 条消息不是 JSON：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (!isRecord(raw)) {
      return fail('payload-shape', `第 ${index} 条消息不是对象`)
    }
    if (raw['kind'] !== LEGACY_IDB_MESSAGE_KIND) {
      return fail(
        'payload-shape',
        `第 ${index} 条消息的 kind 不是 ${LEGACY_IDB_MESSAGE_KIND}（页面脚本版本不符，拒绝猜着解析）`,
      )
    }
    if (raw['ok'] === false) {
      const code = typeof raw['code'] === 'string' ? raw['code'] : ''
      const detail = typeof raw['detail'] === 'string' && raw['detail'].length > 0 ? raw['detail'] : '（页面没有给 detail）'
      const reason = PAGE_FAILURE_CODES[code] ?? 'payload-shape'
      return fail(reason, `旧库读取失败（页面报告 ${code === '' ? 'unknown' : code}）：${detail}`)
    }
    if (raw['ok'] !== true) {
      return fail('payload-shape', `第 ${index} 条消息没有 ok 标记（既不是成功也不是失败）`)
    }
    const reported = raw['total']
    if (!isFiniteInteger(reported) || reported <= index || reported > expected.limits.maxBatchCount ||
        raw['seq'] !== index || (index > 0 && reported !== total)) {
      return fail('attachment-batch-incomplete', `第 ${index} 条消息的序号或总数不符`)
    }
    total = reported
    try {
      if (index === 0) head = parseHeader(raw, expected.dbName)
      if (!head) return fail('attachment-batch-incomplete', '缺头消息')
      parseBlobEntries(raw['blobs'] === undefined ? [] : raw['blobs'], head.storeNames, expected.limits, `批 ${index}`, collector.accept)
    } catch (error) {
      if (error instanceof LegacyReadOnlyParseError) return fail(error.reason, error.message)
      return fail('payload-shape', `第 ${index} 条消息解析失败`)
    }
  }
  if (!head || total !== messages.length) return fail('attachment-batch-incomplete', '缺头消息或未收齐所有批次')
  let attachments: readonly LegacyReadOnlyAttachment[]
  try {
    attachments = collector.finish(head.blobCount)
  } catch (error) {
    return fail('attachment-batch-incomplete', messageOf(error))
  }

  return {
    kind: 'snapshot',
    source: {
      dbName: head.dbName,
      schemaVersion: head.schemaVersion,
      locationId: expected.locationId,
      storeNames: head.storeNames,
      stores: head.stores,
      attachments,
      settings: head.settings,
    },
  }
}

// ───────────────────────────────── 页面脚本（真的在 WebView 里跑的那份） ─────────────────────────────────

/**
 * 生成**只读**读取旧库的内联 HTML。
 *
 * 页面职责（顺序即失败关闭的顺序，与 `webviewIdbExtractor.ts` 同口径）：
 *   1. 没有 `indexedDB` / 没有 `indexedDB.databases()` → 报 `idb-unavailable`（不猜、不开库）；
 *   2. `databases()` 里没有旧库 → 报 `db-not-found`（**绝不** `open()` 一个不存在的库——
 *      那会新建空库，把「旧数据不见了」伪装成「旧数据是空的」）；
 *   3. `open(dbName)` 走进 `onupgradeneeded`（= 库其实不存在）→ 当场 abort 并报 `db-would-be-created`；
 *   4. 一个 `readonly` 事务读全部 objectStore（同一时点），行照抄；Blob 走 base64 单独记账；
 *      ArrayBuffer / TypedArray / Date 这类无法无损 JSON 传输的值 → 报 `untransmittable-value`；
 *   5. `localStorage` 全量**只读**抄下来（前缀筛选是上层口径，页面不管）；
 *   6. 头消息（seq 0）+ 附件分批消息（seq 1..N）发完即 `db.close()`。
 *
 * 页面里刻意不用 `console`（WebView 的 console 在 RN 侧收不到），状态写进 `<pre id="status">`，
 * 方便真机取证截图。页面**不设置 origin**：origin 由宿主给（`baseUrl`），本文件不写任何主机字面量。
 */
export const buildLegacyReadOnlyHtml = (options: {
  readonly dbName: string
  readonly maxBatchBytes: number
  readonly maxSingleAttachmentBytes?: number
  readonly maxAccumulatedBytes?: number
  readonly maxBatchCount?: number
  readonly diskEvidenceConfirmed?: boolean
}): string => {
  const dbName = JSON.stringify(options.dbName)
  const limits = { ...LEGACY_IDB_DEFAULT_LIMITS, ...options }
  for (const n of [limits.maxBatchBytes, limits.maxBatchCount, limits.maxSingleAttachmentBytes, limits.maxAccumulatedBytes]) {
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error('LegacyIdbReadOnly: 附件限额必须是正整数')
  }
  const kind = JSON.stringify(LEGACY_IDB_MESSAGE_KIND)
  const diskConfirmed = options.diskEvidenceConfirmed === true ? 'true' : 'false'
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>legacy-idb-readonly</title>
</head>
<body>
<pre id="status">reading legacy-indexeddb (readonly)…</pre>
<script>
(function () {
  var KIND = ${kind};
  var DB_NAME = ${dbName};
  var DISK_CONFIRMED = ${diskConfirmed};
  var MAX_BATCH_BYTES = ${limits.maxBatchBytes};
  var MAX_PART_BYTES = 3 * Math.floor(MAX_BATCH_BYTES / 4);
  var MAX_SINGLE = ${limits.maxSingleAttachmentBytes};
  var MAX_ACCUMULATED = ${limits.maxAccumulatedBytes};
  var MAX_MESSAGES = ${limits.maxBatchCount};
  var MAX_WIRE = MAX_BATCH_BYTES + ${BATCH_MESSAGE_OVERHEAD_BYTES};
  var status = typeof document !== 'undefined' && document && typeof document.getElementById === 'function'
    ? document.getElementById('status')
    : null;
  var settled = false;

  function note(text) {
    if (status) { status.textContent = String(text); }
  }

  function post(message) {
    var bridge = window.ReactNativeWebView;
    if (!bridge || typeof bridge.postMessage !== 'function') {
      note('no-react-native-webview-bridge');
      return false;
    }
    bridge.postMessage(JSON.stringify(message));
    return true;
  }

  function fail(code, detail) {
    if (settled) { return; }
    settled = true;
    note(code + ': ' + String(detail));
    post({ kind: KIND, ok: false, code: code, detail: String(detail === undefined || detail === null ? '' : detail) });
  }

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('error', function (event) {
      fail('read-failed', 'uncaught:' + (event && event.message ? event.message : 'unknown'));
    });
    window.addEventListener('unhandledrejection', function (event) {
      var reason = event && event.reason;
      fail('read-failed', 'unhandled:' + (reason && reason.message ? reason.message : String(reason || 'unknown')));
    });
  }

  function isBlob(value) {
    return typeof Blob !== 'undefined' && value instanceof Blob;
  }

  function isBinaryLike(value) {
    if (typeof ArrayBuffer === 'undefined') { return false; }
    return value instanceof ArrayBuffer || (typeof ArrayBuffer.isView === 'function' && ArrayBuffer.isView(value));
  }

  function isDateLike(value) {
    return typeof Date !== 'undefined' && value instanceof Date;
  }

  function toTopLevelBlob(value) {
    if (isBlob(value)) { return value; }
    if (typeof ArrayBuffer !== 'undefined' && typeof Blob !== 'undefined') {
      if (value instanceof ArrayBuffer) { return new Blob([new Uint8Array(value)]); }
      if (typeof ArrayBuffer.isView === 'function' && ArrayBuffer.isView(value)) {
        return new Blob([new Uint8Array(value.buffer, value.byteOffset, value.byteLength)]);
      }
    }
    return null;
  }

  function assertTransmittableTree(storeName, field, value) {
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'number' && !Number.isFinite(value)) {
        throw new Error('untransmittable-value:' + storeName + '.' + field);
      }
      return;
    }
    if (isBlob(value) || isBinaryLike(value) || isDateLike(value)) {
      throw new Error('untransmittable-value:' + storeName + '.' + field);
    }
    if (Array.isArray(value)) {
      for (var i = 0; i < value.length; i += 1) {
        assertTransmittableTree(storeName, field, value[i]);
      }
      return;
    }
    var proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error('untransmittable-value:' + storeName + '.' + field);
    }
    var keys = Object.keys(value);
    for (var k = 0; k < keys.length; k += 1) {
      assertTransmittableTree(storeName, field, value[keys[k]]);
    }
  }

  function blobToBase64(blob) {
    if (typeof FileReader !== 'undefined') {
      return new Promise(function (resolve, reject) {
        var reader = new FileReader();
        reader.onerror = function () {
          var err = new Error('blob-read-failed');
          err.domName = reader.error && reader.error.name ? String(reader.error.name) : '';
          reject(err);
        };
        reader.onload = function () {
          var url = String(reader.result);
          var comma = url.indexOf(',');
          if (comma < 0) { reject(new Error('blob-read-shape')); return; }
          resolve({ base64: url.slice(comma + 1), bytes: blob.size });
        };
        reader.readAsDataURL(blob);
      });
    }
    if (blob && typeof blob.arrayBuffer === 'function' && typeof btoa === 'function') {
      return blob.arrayBuffer().then(function (buf) {
        var bytes = new Uint8Array(buf);
        var bin = '';
        for (var i = 0; i < bytes.length; i += 8192) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
        }
        return { base64: btoa(bin), bytes: bytes.byteLength };
      }, function (cause) {
        var err = new Error('blob-read-failed');
        err.domName = cause && cause.name ? String(cause.name) : '';
        throw err;
      });
    }
    return Promise.reject(new Error('blob-reader-unavailable'));
  }

  function collectField(storeName, key, field, value, out, jobs) {
    var binary = toTopLevelBlob(value);
    if (binary !== null) {
      jobs.push({ store: storeName, field: field, key: String(key), blob: binary });
      return;
    }
    if (isBinaryLike(value) || isDateLike(value)) {
      throw new Error('untransmittable-value:' + storeName + '.' + field);
    }
    assertTransmittableTree(storeName, field, value);
    out[field] = value;
  }

  function normalizeRow(storeName, keyPath, row, jobs) {
    var out = {};
    var key = row === null || row === undefined ? null : row[keyPath];
    var fields = row === null || row === undefined ? [] : Object.keys(row);
    for (var i = 0; i < fields.length; i += 1) {
      collectField(storeName, key, fields[i], row[fields[i]], out, jobs);
    }
    return out;
  }

  function readStore(tx, name) {
    return new Promise(function (resolve, reject) {
      var store = tx.objectStore(name);
      var keyPath = typeof store.keyPath === 'string' ? store.keyPath : null;
      if (keyPath === null) { reject(new Error('key-path-unsupported:' + name)); return; }
      var request = store.getAll();
      request.onerror = function () { reject(new Error('get-all-failed:' + name)); };
      request.onsuccess = function () {
        var rows = [];
        var jobs = [];
        var all = request.result === undefined || request.result === null ? [] : request.result;
        try {
          for (var i = 0; i < all.length; i += 1) {
            rows.push(normalizeRow(name, keyPath, all[i], jobs));
          }
        } catch (error) {
          reject(error);
          return;
        }
        resolve({ store: { name: name, keyPath: keyPath, rows: rows }, blobs: jobs });
      };
    });
  }

  function readSettings() {
    var entries = {};
    var storage = window.localStorage;
    for (var i = 0; i < storage.length; i += 1) {
      var key = storage.key(i);
      if (typeof key !== 'string') { continue; }
      var value = storage.getItem(key);
      if (value === null || value === undefined) { continue; }
      entries[key] = String(value);
    }
    return entries;
  }

  function frame(seq, total, blobs) {
    return { kind: KIND, ok: true, seq: seq, total: total, blobs: blobs };
  }

  // 只计划 Blob 范围，不保存编码。4096 是既有 native wiring 给 JSON 外壳的余量，
  // 单独计 UTF-8 元数据，否则大量零字节/小附件也会撑破宿主整包上限。
  function planBatches(blobs) {
    var batches = [], batch, encoded = 0, wire = 0, accumulated = 0;
    var envelope = JSON.stringify(frame(MAX_MESSAGES, MAX_MESSAGES, [])).length;
    var wireTotal = 0;
    var encoder = new TextEncoder();
    for (var i = 0; i < blobs.length; i++) {
      var item = blobs[i], size = item.blob.size;
      if (size > MAX_SINGLE) throw new Error('attachment-too-large');
      accumulated += size;
      if (accumulated > MAX_ACCUMULATED || (size && !MAX_PART_BYTES)) throw new Error('attachment-memory-cap');
      var count = size === 0 ? 1 : Math.ceil(size / MAX_PART_BYTES);
      for (var p = 0; p < count; p++) {
        var offset = p * MAX_PART_BYTES, bytes = Math.min(size - offset, MAX_PART_BYTES);
        var entry = { store: item.store, field: item.field, key: item.key, bytes: bytes, mimeType: item.blob.type, base64: '' };
        if (count > 1) { entry.partIndex = p; entry.partCount = count; entry.totalBytes = size; }
        var chars = 4 * Math.ceil(bytes / 3);
        var entrySize = chars + encoder.encode(JSON.stringify(entry)).length;
        if (!batch || encoded + chars > MAX_BATCH_BYTES || wire + 1 + entrySize > MAX_WIRE) {
          if (batches.length + 2 > MAX_MESSAGES || envelope + entrySize > MAX_WIRE) throw new Error('attachment-memory-cap');
          batch = []; batches.push(batch); wire = envelope; encoded = 0;
        }
        // 仅用不可省略的负载作累计传输的下界：宿主另按准确的 UTF-8 字节（含头）计账。
        wireTotal += entrySize;
        if (wireTotal > MAX_ACCUMULATED) throw new Error('attachment-memory-cap');
        wire += entrySize + (batch.length ? 1 : 0); encoded += chars;
        batch.push({ blob: item.blob, offset: offset, entry: entry });
      }
    }
    return batches;
  }

  async function sendBatches(batches) {
    var corruptFileKeys = Object.create(null);
    for (var b = 0; b < batches.length; b += 1) {
      var entries = [];
      var group = batches[b];
      for (var idx = 0; idx < group.length; idx += 1) {
        var part = group[idx];
        var entry = part.entry;
        var isFilesBlob = entry.store === 'files' && entry.field === 'blob';
        if (isFilesBlob && corruptFileKeys[entry.key] === true) {
          entries.push(Object.assign({}, entry, { bytes: 0, base64: '', corrupt: true }));
          continue;
        }
        var piece = part.blob.slice(part.offset, part.offset + entry.bytes);
        var encoded;
        try {
          encoded = await blobToBase64(piece);
        } catch (readErr) {
          var domName = readErr && typeof readErr.domName === 'string' ? readErr.domName : '';
          if (isFilesBlob && part.offset === 0 && (domName === 'NotFoundError' || domName === 'NotReadableError')) {
            corruptFileKeys[entry.key] = true;
            entries.push(Object.assign({}, entry, { bytes: 0, base64: '', corrupt: true }));
            continue;
          }
          throw readErr;
        }
        if (encoded.bytes !== entry.bytes || encoded.base64.length !== 4 * Math.ceil(entry.bytes / 3)) throw new Error('blob-read-failed');
        entries.push(Object.assign({}, entry, { base64: encoded.base64 }));
      }
      if (b + 1 === batches.length) {
        settled = true;
        note('done');
      }
      post(frame(b + 1, batches.length + 1, entries));
    }
  }

  function readAllStores(db) {
    var names = [];
    for (var i = 0; i < db.objectStoreNames.length; i += 1) {
      names.push(db.objectStoreNames.item ? db.objectStoreNames.item(i) : db.objectStoreNames[i]);
    }
    if (names.length === 0) { fail('db-not-found', 'no-object-store'); try { db.close(); } catch (e) {} return; }
    var settings;
    try {
      settings = readSettings();
    } catch (error) {
      fail('read-failed', 'local-storage:' + (error && error.message ? error.message : 'unknown'));
      try { db.close(); } catch (e) {}
      return;
    }
    var tx;
    try {
      tx = db.transaction(names, 'readonly');
    } catch (error) {
      fail('read-failed', 'transaction:' + (error && error.message ? error.message : 'unknown'));
      try { db.close(); } catch (e) {}
      return;
    }
    var jobs = [];
    for (var j = 0; j < names.length; j += 1) {
      jobs.push(readStore(tx, names[j]));
    }
    Promise.all(jobs).then(function (list) {
      var stores = [];
      var blobs = [];
      for (var k = 0; k < list.length; k += 1) {
        stores.push(list[k].store);
        blobs = blobs.concat(list[k].blobs);
      }
      try { db.close(); } catch (ignored) { /* 已经关了 */ }
      var batches = planBatches(blobs);
      var total = batches.length + 1;
      if (batches.length === 0) { settled = true; note('done'); }
      post({
        kind: KIND, ok: true, seq: 0, total: total,
        dbName: DB_NAME, version: db.version, storeNames: names,
        stores: stores, settings: settings,
        blobCount: blobs.length, blobBytes: 0,
        blobs: []
      });
      return sendBatches(batches);
    }).catch(function (error) {
      try { db.close(); } catch (ignored) {}
      var reason = error && error.message;
      if (typeof reason === 'string' && reason.indexOf('untransmittable-value:') === 0) {
        fail('untransmittable-value', reason);
        return;
      }
      fail(reason === 'attachment-too-large' || reason === 'attachment-memory-cap' ? reason : 'read-failed', reason || 'read failed');
    });
  }

  function openExisting() {
    if (typeof window.indexedDB === 'undefined' || window.indexedDB === null) {
      fail('idb-unavailable', 'indexeddb-unavailable');
      return;
    }
    var hasDatabases = typeof window.indexedDB.databases === 'function';
    if (!hasDatabases && !DISK_CONFIRMED) {
      fail('idb-databases-unavailable', 'idb-databases-unavailable');
      return;
    }
    function openConfirmedDb() {
      var abortedUpgrade = false;
      var request = window.indexedDB.open(DB_NAME);
      request.onupgradeneeded = function () {
        abortedUpgrade = true;
        if (request.transaction) {
          try { request.transaction.abort(); } catch (ignored) {}
        }
        fail('db-would-be-created', 'legacy-db-would-be-created:' + DB_NAME);
      };
      request.onerror = function () {
        if (abortedUpgrade) { return; }
        fail('read-failed', 'open-failed:' + (request.error && request.error.name ? request.error.name : 'unknown'));
      };
      request.onblocked = function () { fail('read-failed', 'open-blocked'); };
      request.onsuccess = function () { readAllStores(request.result); };
    }
    if (!hasDatabases) {
      openConfirmedDb();
      return;
    }
    window.indexedDB.databases().then(function (list) {
      var found = false;
      var all = list === undefined || list === null ? [] : list;
      for (var i = 0; i < all.length; i += 1) {
        if (all[i] && all[i].name === DB_NAME) { found = true; }
      }
      if (!found) { fail('db-not-found', 'legacy-db-not-found:' + DB_NAME); return; }
      openConfirmedDb();
    }, function (error) {
      if (DISK_CONFIRMED) {
        openConfirmedDb();
        return;
      }
      fail('read-failed', 'databases-rejected:' + (error && error.message ? error.message : 'unknown'));
    });
  }

  openExisting();
})();
</script>
</body>
</html>
`
}

// ───────────────────────────────── 宿主端口 + 读取器 ─────────────────────────────────

export type LegacyReadOnlyTimeoutHandle = {
  cancel(): void
}

export type LegacyReadOnlyTimeoutPort = {
  after(ms: number, onTimeout: () => void): LegacyReadOnlyTimeoutHandle
}

/**
 * WebView 宿主端口：**只**负责「按这个位置开一个 WebView、交付页面发出的全部消息」。
 *
 * 合同：
 *   · `exchange` 必须把页面发出的**每一条**消息按顺序交回（多批 + 头消息）；装载失败/被拦/宿主放弃 → reject；
 *   · `abort` 负责超时或失败后卸载 WebView（实现不得吞异常，也不许掩盖原始失败）；
 *   · `release` 负责关掉这一次打开的东西（WebView / 连接）。`close()` 必调它。
 */
export type LegacyIdbReadHost = {
  inspectLocations(): Promise<readonly LegacyLocationReport[]>
  identity(): Promise<LegacyDataDirIdentityEvidence>
  exchange(request: {
    readonly html: string
    readonly timeoutMs: number
    readonly locationId: string
  }): Promise<readonly string[]>
  abort?(reason: string): void
  release?(): Promise<void> | void
}

export type LegacyIdbReadOnlyCapability = {
  readonly status: 'available' | 'blocked'
  /** 原因码（`supported` / `no-host` / `no-timeout-port` / `closed`），不是文案。 */
  readonly reason: string
  readonly detail: string
}

export type LegacyIdbReadOnlyAccess = {
  capability(): LegacyIdbReadOnlyCapability
  /** 读一次。**不抛**：任何失败都折成 `unknown`（失败关闭），成功只有 `found` 一种。 */
  read(): Promise<LegacyReadOnlyResult>
  /** 释放宿主（WebView / 连接）。幂等；释放失败不改写已得出的结论，只记在 capability 里。 */
  close(): Promise<void>
}

export type LegacyIdbReadOnlyOptions = {
  /** null = 这台运行环境没有宿主（未接 WebView / 未接原生证据）—— 报 blocked，读 ⇒ unknown。 */
  readonly host: LegacyIdbReadHost | null
  readonly onAttachmentOversize?: (locationId: string) => void
  /** 首轮快读超时或渲染受限时登记候选位置，供上层自动切换长预算流式游标重试（不改变既有 onAttachmentOversize 契约）。 */
  readonly onStagedFallbackCandidate?: (locationId: string) => void
  /** 注入时钟端口；缺省/为 null 时读 ⇒ `unknown('capability-blocked')`（本文件不写 `setTimeout`）。 */
  readonly timeout: LegacyReadOnlyTimeoutPort | null
  readonly limits?: Partial<LegacyIdbReadOnlyLimits>
  readonly dbName?: string
  readonly knownLocationIds?: readonly string[]
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error)

/** 超时信号（内部类型，出口折成 `unknown('timeout')`）。 */
class LegacyReadOnlyTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LegacyReadOnlyTimeoutError'
  }
}

/**
 * 造一个三态只读读取器。
 *
 * 关键行为（每条都有对应用例）：
 *   · `host === null` / `timeout === null` ⇒ `capability().status = 'blocked'`，`read()` ⇒ `unknown`；
 *   · 位置报告里**没有任何 `checked-found`** 时**根本不开 WebView**（空 WebView 只能得出 `unknown`，
 *     不能得出 `absent`）；
 *   · 超时 ⇒ `host.abort('timeout')` + `unknown('timeout')`；
 *   · `close()` 之后 `read()` ⇒ `unknown('closed')`，且不再碰宿主；
 *   · 并发 `read()` ⇒ 后到的 `unknown('concurrent-read')`（不排队、不共享半个连接）。
 */
export const createLegacyIdbReadOnlyAccess = (options: LegacyIdbReadOnlyOptions): LegacyIdbReadOnlyAccess => {
  const limits: LegacyIdbReadOnlyLimits = { ...LEGACY_IDB_DEFAULT_LIMITS, ...(options.limits ?? {}) }
  if (!Number.isFinite(limits.timeoutMs) || limits.timeoutMs <= 0) {
    throw new Error(`LegacyIdbReadOnly: timeoutMs 必须是正的有限毫秒数，收到 ${String(limits.timeoutMs)}`)
  }
  for (const key of ['maxBatchBytes', 'maxAccumulatedBytes', 'maxBatchCount', 'maxSingleAttachmentBytes'] as const) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] <= 0) {
      throw new Error(`LegacyIdbReadOnly: ${key} 必须是正数，收到 ${String(limits[key])}`)
    }
  }
  const dbName = options.dbName ?? LEGACY_IDB_DB_NAME
  let closed = false
  let reading = false
  let releaseFailure: string | null = null

  const withTimeout = async <T>(work: Promise<T>, what: string): Promise<T> => {
    const timeout = options.timeout
    if (timeout === null) {
      throw new LegacyReadOnlyTimeoutError(`没有注入超时端口（${what}）`)
    }
    let handle: LegacyReadOnlyTimeoutHandle | undefined
    const guard = new Promise<never>((_resolve, reject) => {
      handle = timeout.after(limits.timeoutMs, () => {
        try {
          options.host?.abort?.('timeout')
        } catch (abortError) {
          // 卸载 WebView 失败不许掩盖「超时」这个真正的结论。
          reject(
            new LegacyReadOnlyTimeoutError(
              `超时后卸载 WebView 失败：${messageOf(abortError)}（原始结论仍是超时）`,
            ),
          )
          return
        }
        reject(
          new LegacyReadOnlyTimeoutError(
            `${what} 超时（${limits.timeoutMs}ms）：旧库没有在限期内交付（不按「没有旧数据」处理）`,
          ),
        )
      })
    })
    try {
      return await Promise.race([work, guard])
    } finally {
      handle?.cancel()
    }
  }

  const capability = (): LegacyIdbReadOnlyCapability => {
    if (closed) {
      return { status: 'blocked', reason: 'closed', detail: '读取器已关闭（WebView 与连接已释放）' }
    }
    if (options.host === null) {
      return {
        status: 'blocked',
        reason: 'no-host',
        detail: '没有旧库读取宿主（未接 WebView / 未接原生证据）：无法确认旧数据是否存在',
      }
    }
    if (options.timeout === null) {
      return {
        status: 'blocked',
        reason: 'no-timeout-port',
        detail: '没有注入超时端口：无法保证「读不到就失败关闭」，故不提供该能力',
      }
    }
    if (releaseFailure !== null) {
      return { status: 'blocked', reason: 'release-failed', detail: releaseFailure }
    }
    return { status: 'available', reason: 'supported', detail: '' }
  }

  const read = async (): Promise<LegacyReadOnlyResult> => {
    if (closed) {
      return unknownOf('closed', '读取器已关闭：不再碰旧库（要先 close() 再 read() 是错误用法）')
    }
    if (options.host === null) {
      return unknownOf('capability-blocked', '没有旧库读取宿主：这台机器没有这个能力（不是「没有旧数据」）')
    }
    if (options.timeout === null) {
      return unknownOf('capability-blocked', '没有注入超时端口：不能在没有期限的情况下读旧库')
    }
    if (reading) {
      return unknownOf('concurrent-read', '上一次 read() 还没结束：不排队、不共享半个连接')
    }
    reading = true
    try {
      let locations: readonly LegacyLocationReport[]
      let identity: LegacyDataDirIdentity
      let failureStage: LegacyReadFailureStage = 'inspect-locations'
      try {
        locations = await withTimeout(options.host.inspectLocations(), '检查旧库位置')
        failureStage = 'inspect-identity'
        identity = evaluateDataDirIdentity(await withTimeout(options.host.identity(), '采集数据目录身份'))
      } catch (error) {
        const reason: LegacyReadOnlyUnknownReason =
          error instanceof LegacyReadOnlyTimeoutError ? 'timeout' : 'read-failed'
        return { ...unknownOf(reason, `读取位置/身份证据失败：${messageOf(error)}`), failureStage }
      }

      const foundLocations = locations.filter((report) => report.status === 'checked-found')
      if (foundLocations.length === 0) {
        // 一个位置都没找到：**不开 WebView**。空 WebView 只能得出 unknown，
        // 所以 absent 只能由「位置报告 + 目录身份」给出。
        return decideLegacyReadOutcome({
          identity,
          locations,
          attempt: { kind: 'not-attempted' },
          ...(options.knownLocationIds === undefined ? {} : { knownLocationIds: options.knownLocationIds }),
        })
      }

      const locationId = foundLocations[0].locationId
      const html = buildLegacyReadOnlyHtml({ dbName, ...limits, diskEvidenceConfirmed: true })
      let messages: readonly string[]
      try {
        messages = await withTimeout(
          options.host.exchange({ html, timeoutMs: limits.timeoutMs, locationId }),
          `读取位置 ${locationId} 的旧库`,
        )
      } catch (error) {
        const reason: LegacyReadOnlyUnknownReason =
          error instanceof LegacyReadOnlyTimeoutError ? 'timeout' : 'webview-load-failed'
        if (reason === 'timeout') {
          try { options.onStagedFallbackCandidate?.(locationId) } catch { /* observational */ }
        }
        return {
          ...unknownOf(reason, `WebView 宿主没有交付消息：${messageOf(error)}`),
          failureStage: 'webview-exchange',
          ...(error instanceof LegacyNativeBridgeFailure ? { nativeBridgeCode: error.bridgeCode, ...error.sizes } : {}),
        }
      }

      const parsed = parseLegacyReadOnlyMessages(messages, { dbName, limits, locationId })
      if (parsed.kind === 'failure') {
        if (parsed.reason === 'attachment-too-large' || parsed.reason === 'attachment-memory-cap') {
          try { options.onAttachmentOversize?.(locationId) } catch { /* observational */ }
        }
        return { ...unknownOf(parsed.reason, parsed.detail), failureStage: 'parse-messages' }
      }
      return decideLegacyReadOutcome({
        identity,
        locations,
        attempt: parsed,
        ...(options.knownLocationIds === undefined ? {} : { knownLocationIds: options.knownLocationIds }),
      })
    } finally {
      reading = false
    }
  }

  const close = async (): Promise<void> => {
    if (closed) {
      return
    }
    closed = true
    const release = options.host?.release
    if (typeof release !== 'function') {
      return
    }
    try {
      await release.call(options.host)
    } catch (error) {
      releaseFailure = `释放旧库读取宿主失败：${messageOf(error)}`
    }
  }

  return { capability, read, close }
}
