/**
 * 安卓候选包：旧 WebView / IndexedDB 只读访问的**装配层**（原生证据 → 三态读取器的宿主）。
 *
 * ## 分工
 *
 *   · 判定口径（三态、失败关闭、附件批账）全在 `legacyIdbReadOnly.ts`，它是纯逻辑、零依赖；
 *   · 本文件只做两件事：把原生证据（`JingluoLegacyIdbModule.kt` 的 `legacyIdbEvidence()`）翻成
 *     `LegacyLocationReport[]` + `LegacyDataDirIdentityEvidence`，再把它们塞进一个
 *     `LegacyIdbReadHost`；以及**缺什么就报什么**（没有原生证据 ⇒ 宿主为 null ⇒ 端口 blocked）。
 *
 * ## 为什么证据在原生、判定在 TS
 *
 * 「目录存不存在、有多少个 leveldb 文件、webview 目录的 mtime 是多少」是平台事实；
 * 「这算不算旧壳那一份数据、能不能说 absent」是数据安全口径。前者放 Kotlin，后者放这里，
 * 单测就能在没有真机的情况下把后者逐条打出边界。
 *
 * ## 三条失败关闭的接线口径
 *
 *  1. **原生证据取不到 ⇒ 宿主 null**：`capability()` = blocked，`read()` = `unknown`。
 *     绝不因为「原生说没有」就说「用户没有旧数据」。
 *  2. **认不出是哪个 origin ⇒ `identity-uncertain`**：`expected.origins` 是旧壳当年的
 *     origin 名单（由装配处从配置注入，**本文件不写任何主机字面量**）；没注入时一律
 *     `identity-uncertain`，因为「目录名认不出来」不等于「这里没有旧库」。
 *  3. **没有 WebView 通道 ⇒ 仍能给 `absent`/`unknown`，只是给不出 `found`**：`exchange` 缺失时
 *     一旦真的需要读就失败关闭成 `unknown('webview-load-failed')`，不假装读到了空库。
 *
 * ## 真机上 `found` 是从哪来的（B 线补的那一段）
 *
 * `exchange` 现在有生产注入：原生模块的 `legacyIdbRead`（`LegacyIdbWebViewReader.kt`，自己造一个
 * **完全离线**的系统 WebView，在旧 origin 下跑 `buildLegacyReadOnlyHtml` 的页面）→ 本文件把它包成
 * `createLegacyIdbWebViewExchange` → 三态读取器。所以只要满足下面四条，`read()` 就能出 `found`：
 *
 *   · 位置报告里至少有一个 `checked-found`（= 数据目录里真有旧 origin 的 leveldb 文件）；
 *   · 目录身份四条证据齐全（包名 / 签名 / 目录继承 / 残留可读）；
 *   · `webViewOrigin`（装配处注入 `LEGACY_IDB_WEBVIEW_ORIGIN`，旧壳那份 https + localhost 的 origin）可解析；
 *   · 原生句柄带 `read`（= APK 里编进了 `legacyIdbRead`）。
 *
 * 任何一条不满足都仍然是 `unknown`（失败关闭），**不会**因为「这次没读到」就说「没有旧数据」。
 *
 * 本文件**不 import 平台库**（不碰 `expo-modules-core` / `react-native-webview`）：原生句柄与
 * WebView 通道都由装配处注入，所以它能被裸 Node 单测直接驱动。
 */
import { allowLegacyNativeBridgeCode } from '../startupRescueEvidence.js'
import {
  LEGACY_IDB_DB_NAME,
  LEGACY_IDB_DEFAULT_LIMITS,
  LEGACY_IDB_KNOWN_LOCATION_IDS,
  createLegacyIdbReadOnlyAccess,
  LegacyNativeBridgeFailure,
  evaluateDataDirIdentity,
  type LegacyDataDirIdentityEvidence,
  type LegacyIdbReadHost,
  type LegacyIdbReadOnlyAccess,
  type LegacyIdbReadOnlyLimits,
  type LegacyLocationReport,
  type LegacyLocationStatus,
  type LegacyReadOnlyTimeoutPort,
} from './legacyIdbReadOnly.js'

/* ── WebView 通道的数据契约（与 `jingluo-native` 的 `legacyIdbRead` 逐字对应） ──────────── */

/**
 * 旧库只读读取的**请求**。字段名与 Kotlin 侧 `LegacyIdbWebViewReader.OPTION_*` 逐字对应
 * （用例静态比对两侧，改一处漏另一处当场红）。
 *
 * 为什么上限要从上层传下去：原生侧是**唯一**知道「这条消息有多大」的地方，它必须在入账时就拒掉
 * 超限的批次；而上限的语义（单批 / 头消息 / 累计 / 条数）属于数据安全口径，留在 TS 侧定义。
 */
export type LegacyWebViewReadRequest = {
  readonly html: string
  readonly origin: string
  readonly dbName: string
  readonly locationId: string
  readonly timeoutMs: number
  readonly maxBatchBytes: number
  readonly maxHeaderBytes: number
  readonly maxAccumulatedBytes: number
  readonly maxBatchCount: number
}

/**
 * 旧库只读读取的**响应**。
 *
 * `ok: true` = 「宿主把页面发出的消息按批交回来了」，**不是**「读到了旧库」：消息真伪一律由
 * `parseLegacyReadOnlyMessages` 判。`ok: false` = 宿主层面没读到（超时 / 装载失败 / 超上限…），
 * 一律折成 `unknown('webview-load-failed')`，**绝不**折成「空库」。
 */
export type LegacyWebViewReadResponse =
  | {
      readonly ok: true
      readonly messages: readonly string[]
      readonly detail: string
      readonly batches: number
      readonly bytes: number
      readonly attached: boolean
      readonly durationMs: number
    }
  | {
      readonly ok: false
      readonly code: string
      readonly observedBytes?: number
      readonly limitBytes?: number
      readonly detail: string
      readonly attached: boolean
      readonly durationMs: number
    }

/** 原生句柄的最小形状（与 `JingluoNativeHandles.legacyIdb` 相容；`read` 缺项 = 读不了）。 */
export type LegacyIdbEvidenceSource = {
  readonly evidence: () => Promise<unknown>
  readonly read?: (request: LegacyWebViewReadRequest) => Promise<LegacyWebViewReadResponse>
}

/** WebView 通道：由壳侧提供（原生 `legacyIdbRead` / 演练环境）。缺省 = 这台机器没有该通道。 */
export type LegacyWebViewExchange = LegacyIdbReadHost['exchange']

/**
 * 原生自终止比上层超时**早**这么多毫秒。
 *
 * 理由（不是随手加的余量）：上层的超时只负责给出结论，它**不能**替原生把 WebView 拆掉
 * （`abort` 在本装配里没有实现）。若两边同时到点，原生那条 Promise 会在上层已经返回之后才 settle
 * —— 那是一个没人观察的 rejection，而 WebView 还要再活一会儿。让原生先到点，收场（销毁）就落在
 * 上层返回之前。
 */
const NATIVE_TIMEOUT_HEADROOM_MS = 2000

/** 原生超时的下限（上层给的时间再小，也别把原生压到 0/负数）。 */
const NATIVE_TIMEOUT_FLOOR_MS = 1000

/** 批消息的 JSON 外壳余量：页面按 base64 长度分批，UTF-8 字节 = base64 长度 + 字段名与引号。 */
const BATCH_MESSAGE_OVERHEAD_BYTES = 4096

/** LevelDB 磁盘体积超过 2 MiB 且已接入流式通道时，直接走 10 分钟流式游标提取，省去中等/带图库首轮 getAll() 耗时。 */
export const LEGACY_IDB_PREFER_STAGED_BYTES = 2 * 1024 * 1024

/** 已接入流式游标兜底（onStagedFallbackCandidate）时的首轮单页快读预算（8s → 原生 6s），超时即切流式通道，避免白等 58s。 */
export const LEGACY_IDB_STAGED_FAST_READ_TIMEOUT_MS = 8000

/**
 * 把原生 `legacyIdbRead` 包成 `exchange`：**这是让 `read()` 能出 `found` 的那一段**。
 *
 * 合同（逐条对应宿主端口的要求）：
 *   · 页面发出的**每一条**消息按顺序交回；条数/单条大小/累计字节由这里再核一遍（原生已核，这里是第二道）；
 *   · 装载失败 / 超时 / 页面报错 / 形状不符 ⇒ **reject**（上层折成 `unknown('webview-load-failed')`）；
 *   · 连 origin 都不是的字符串 ⇒ 只 reject，**不发请求**：开在错的 origin 上只会读到另一个空库。
 *
 * origin 的**协议与形状**校验在原生一侧（`LegacyIdbWebViewReader.ORIGIN_PATTERN`）：只有那里才知道
 * 「要不要开 WebView」，也只有那里能保证「校验不过就不开」。本层只管一件事 —— 不做任何**改写**
 * （不改大小写、不补/去尾斜杠、不换 scheme），逐字交下去；被原生判 `bad-options` 一样是失败关闭。
 */
export const createLegacyIdbWebViewExchange = (options: {
  readonly read: (request: LegacyWebViewReadRequest) => Promise<LegacyWebViewReadResponse>
  /** 旧壳 origin（形如 scheme://host 的**完整** origin），由装配处注入 —— **本文件不写字面量**。 */
  readonly origin: string
  readonly dbName: string
  readonly limits: LegacyIdbReadOnlyLimits
  readonly onOversize?: (source: Readonly<{ dbName: string; origin: string; locationId: string }>) => void
  readonly onStagedFallbackCandidate?: (source: Readonly<{ dbName: string; origin: string; locationId: string }>) => void
}): LegacyWebViewExchange => {
  const { read, dbName, limits } = options
  return async (request) => {
    const origin = options.origin
    if (!origin.includes('://')) {
      throw new Error(
        `legacy-idb-origin-invalid：旧壳 origin 必须是完整的 origin（scheme://host[:port]），收到「${origin}」；` +
          '开在错的 origin 上只会读到另一个空库，故拒绝读取',
      )
    }
    const timeoutMs = Math.max(
      NATIVE_TIMEOUT_FLOOR_MS,
      Math.floor(request.timeoutMs) - NATIVE_TIMEOUT_HEADROOM_MS,
    )
    const response = await read({
      html: request.html,
      origin,
      dbName,
      locationId: request.locationId,
      timeoutMs,
      // 页面按 base64 长度分批（≤ maxBatchBytes），所以一条批消息的 UTF-8 字节数只多出 JSON 外壳。
      maxBatchBytes: limits.maxBatchBytes + BATCH_MESSAGE_OVERHEAD_BYTES,
      // 头消息装着全部行：它的上限只能是「累计上限」这一个数（不许静默截断）。
      maxHeaderBytes: limits.maxAccumulatedBytes,
      maxAccumulatedBytes: limits.maxAccumulatedBytes,
      maxBatchCount: limits.maxBatchCount,
    })
    if (!response.ok) {
      const code = allowLegacyNativeBridgeCode(response.code)
      if (code === 'header-too-large' || code === 'batch-too-large' || code === 'accumulated-cap' || code === 'batch-count-cap') {
        try { options.onOversize?.({ dbName, origin, locationId: request.locationId }) } catch { /* observational */ }
      } else if (code === 'timeout' || code === 'render-process-gone' || code === 'load-failed' || code === 'page-error') {
        try { options.onStagedFallbackCandidate?.({ dbName, origin, locationId: request.locationId }) } catch { /* observational */ }
      }
      throw new LegacyNativeBridgeFailure(
        code,
        `legacy-idb-webview-failed：原生没能交付消息（${code ?? 'unknown'}）`,
        response.observedBytes !== undefined && response.limitBytes !== undefined
          ? { observedBytes: response.observedBytes, limitBytes: response.limitBytes } : undefined,
      )
    }
    if (response.messages.length === 0) {
      throw new Error('legacy-idb-webview-failed：原生说交付成功，却一条消息都没有')
    }
    if (response.messages.length > limits.maxBatchCount) {
      throw new Error(
        `legacy-idb-batch-count：消息条数 ${response.messages.length} 超过上限 ${limits.maxBatchCount}`,
      )
    }
    let bytes = 0
    for (const [index, message] of response.messages.entries()) {
      if (typeof message !== 'string' || message.trim().length === 0) {
        throw new Error(`legacy-idb-message-shape：第 ${index} 条消息不是非空字符串`)
      }
      bytes += message.length
      if (bytes > limits.maxAccumulatedBytes) {
        throw new Error(
          `legacy-idb-memory-cap：消息累计 ${bytes} 字符，超过上限 ${limits.maxAccumulatedBytes}（拒绝继续往内存里堆）`,
        )
      }
    }
    return response.messages
  }
}

export type LegacyIdbReadOnlyWiringOptions = {
  /** `loadJingluoNativeHandles().legacyIdb ?? null`。null = 没有原生证据采集能力。 */
  readonly native: LegacyIdbEvidenceSource | null
  /**
   * 旧壳的身份真源（从 `config/appIdentity.json` 与旧签名证书注入，**不在代码里写字面量**）：
   *   · `packageName`      —— 旧壳的 applicationId；
   *   · `signingCertSha256` —— 旧壳签名证书摘要（小写十六进制）；不给 ⇒ 身份永远 confirm 不了；
   *   · `origins`          —— 旧壳 WebView 用过的 origin 名单（用于认出 IDB 目录属于哪个 origin）；
   *                           不给 ⇒ 位置一律 `identity-uncertain`。
   */
  readonly expected: {
    readonly packageName: string
    readonly signingCertSha256?: string
    readonly origins?: readonly string[]
  }
  /** WebView 通道；null = 未接（`found` 拿不到，其余两态照常判）。 */
  readonly exchange: LegacyWebViewExchange | null
  /**
   * 旧壳 WebView 的 origin（装配处从 `LEGACY_IDB_WEBVIEW_ORIGIN` 注入；形如 scheme://host 的完整 origin）。
   *
   * 给了它、且 `exchange === null` 时，本文件会用**原生句柄的 `read`** 现造一个 WebView 通道 ——
   * 这是「不额外接线也能出 `found`」的那条路。
   *
   * 注意它和 `expected.origins` **不是一回事**：后者是 IDB 目录名的匹配片段（WebView 把 origin
   * 编码成 `https_localhost_0.indexeddb.leveldb` 这种名字），拿它当 URL 传给 WebView 只会打开另一个
   * 空库。缺省时只在 `expected.origins[0]` 本身就是一个 origin 形状的字符串时才兜底使用。
   */
  readonly webViewOrigin?: string
  /** 超时端口（注入时钟）。null ⇒ 端口 blocked。 */
  readonly timeout: LegacyReadOnlyTimeoutPort | null
  readonly limits?: Partial<LegacyIdbReadOnlyLimits>
  readonly dbName?: string
  readonly knownLocationIds?: readonly string[]
  readonly onIdentityEvidence?: (evidence: LegacyDataDirIdentityEvidence, locations: readonly LegacyLocationReport[]) => void
  readonly onOversize?: NonNullable<Parameters<typeof createLegacyIdbWebViewExchange>[0]['onOversize']>
  /** 首轮快读超时、渲染进程被系统回收或首次装载抖动时通知流式游标候选源，供上层自动切换 10 分钟流式通道重试。 */
  readonly onStagedFallbackCandidate?: NonNullable<Parameters<typeof createLegacyIdbWebViewExchange>[0]['onStagedFallbackCandidate']>
  /** 当目标位置 LevelDB 字节数超过该阈值且配置了 onOversize 时，直接触发流式降级而不先开 getAll() WebView。 */
  readonly preferStagedAboveBytes?: number
  /**
   * 本机是否已建立过 2.0 安装（已有历史全新安装收据或已核验存在 `jingluo-main.db`）。
   * 仅在全部已知 WebView 布局均完整扫描且确认无任何旧壳残留（`legacyResidue === 'absent'`）时，
   * 允许覆盖升级（`lastUpdateTimeMs > firstInstallTimeMs`）或后建空 `app_webview` 目录确认目录身份，
   * 绝不影响 `checked-found`（如华为 `app_hws_webview` 补查）或任何 `unreadable`/`not-inspected` 的失败关闭。
   */
  readonly priorInstallEstablished?: () => Promise<boolean> | boolean
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const timestamp = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined

const booleanOrUndefined = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined)

/** 原生报的「数据目录里有哪些 IDB 目录」的一条。 */
type NativeIdbDirEntry = {
  /** 目录名（WebView 的 origin 编码，例如 `https_example_0.indexeddb.leveldb` 这一层）。 */
  readonly name: string
  readonly leveldbFiles: number
  readonly totalBytes?: number
}

const idbEntriesOf = (value: unknown): readonly NativeIdbDirEntry[] | null => {
  if (!Array.isArray(value)) return null
  const out: NativeIdbDirEntry[] = []
  for (const entry of value) {
    if (!isRecord(entry)) return null
    const name = entry['name']
    const count = entry['leveldbFiles']
    const rawBytes = entry['totalBytes']
    if (typeof name !== 'string' || !name.trim() || /[/\\]/.test(name) || name.includes('\0')) return null
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return null
    const totalBytes = typeof rawBytes === 'number' && Number.isSafeInteger(rawBytes) && rawBytes >= 0 ? rawBytes : undefined
    out.push({ name, leveldbFiles: count, ...(totalBytes === undefined ? {} : { totalBytes }) })
  }
  return out
}

/**
 * 单个位置 → 位置报告。判定顺序：
 *   1. 不在本应用数据目录内 / 路径形状不合 ⇒ `identity-uncertain`（读到的是别人家的目录，绝不采信）；
 *   2. 不存在 ⇒ `checked-absent`（**我们检查过这个布局**，没有就是没有）；
 *   3. 存在但不是目录 / 读不出来 ⇒ `unreadable`；
 *   4. 没有 origin 名单 ⇒ `identity-uncertain`（认不出这些 IDB 目录是谁的）；
 *   5. origin 命中且该目录里有 leveldb 文件 ⇒ `checked-found`；命中但空 ⇒ `checked-absent`；
 *      一个都没命中 ⇒ `checked-absent`（这个布局里没有旧壳的库）。
 */
const toLocationReport = (
  raw: unknown,
  expectedOrigins: readonly string[] | undefined,
  nativeReadOrigin?: string,
): LegacyLocationReport | null => {
  if (!isRecord(raw)) {
    return null
  }
  const locationId = raw['locationId']
  if (typeof locationId !== 'string' || locationId.length === 0) {
    return null
  }
  const insideOwnDataDir = booleanOrUndefined(raw['insideOwnDataDir'])
  if (insideOwnDataDir !== true) {
    return {
      locationId,
      status: 'identity-uncertain',
      detail: '原生证据没有证明该目录在本应用数据目录内（可能读到别人的目录）',
    }
  }
  const exists = booleanOrUndefined(raw['exists'])
  if (exists === undefined) {
    return { locationId, status: 'not-inspected', detail: '原生证据缺 exists 字段' }
  }
  if (('inspected' in raw && raw['inspected'] !== true) || ('truncated' in raw && raw['truncated'] !== false)) {
    return { locationId, status: 'not-inspected', detail: '目录证据未检查完整或已截断' }
  }
  const entries = idbEntriesOf(raw['idbDirs'])
  if (entries === null) return { locationId, status: 'unreadable', detail: '原生目录条目缺失或文件数无效' }
  const tokens = expectedOrigins?.map(originDirFragments)
  if (!tokens?.length || tokens.some(names => names.length === 0)) {
    return { locationId, status: 'identity-uncertain', detail: '旧壳 origin 名单缺失或无法识别' }
  }
  if (!exists) {
    if (raw['isDirectory'] !== false || raw['readable'] !== false || entries.length !== 0) {
      return { locationId, status: 'not-inspected', detail: '不存在的布局却带有目录证据' }
    }
    return { locationId, status: 'checked-absent', detail: '该布局的 IDB 目录不存在' }
  }
  const isDirectory = booleanOrUndefined(raw['isDirectory'])
  if (isDirectory !== true) {
    return { locationId, status: 'identity-uncertain', detail: '该路径存在但不是目录（结构不认识）' }
  }
  const readable = booleanOrUndefined(raw['readable'])
  if (readable !== true) {
    return { locationId, status: 'unreadable', detail: '目录存在但读不出来（权限 / 结构损坏）' }
  }
  const names = new Set(tokens.flat().map(token => `${token}.indexeddb.leveldb`))
  const matched = entries.filter(entry => names.has(entry.name))
  if (matched.length === 0) {
    return { locationId, status: 'checked-absent', detail: '该布局里没有旧壳 origin 的 IDB 目录' }
  }
  const nonEmpty = matched.filter((entry) => entry.leveldbFiles > 0)
  if (nonEmpty.length === 0) {
    return {
      locationId,
      status: 'checked-absent',
      detail: `旧壳 origin 的 IDB 目录存在但没有任何 leveldb 文件（${matched.length} 个空目录）`,
    }
  }
  if (nativeReadOrigin !== undefined) {
    // 系统 WebView 没有选择 profile 的接口；仅主进程默认 profile 与老版平铺根目录可由默认 WebView 打开，禁止拿多进程/异构目录背书。
    const [token] = originDirFragments(nativeReadOrigin)
    const readableByDefaultWebView = locationId === 'app-webview-default' || locationId === 'app-webview-root'
    if (!readableByDefaultWebView || !nonEmpty.some(entry => entry.name === `${token}.indexeddb.leveldb`)) {
      return { locationId, status: 'identity-uncertain', detail: '发现的目录与原生 WebView 的 origin / profile 不一致' }
    }
  }
  const hasTotalBytes = nonEmpty.some((entry) => entry.totalBytes !== undefined)
  const totalBytes = hasTotalBytes ? nonEmpty.reduce((sum, entry) => sum + (entry.totalBytes ?? 0), 0) : undefined
  return {
    locationId,
    status: 'checked-found',
    detail: `${nonEmpty.length} 个旧壳 origin 的 IDB 目录、共 ${nonEmpty.reduce((sum, entry) => sum + entry.leveldbFiles, 0)} 个 leveldb 文件`,
    ...(totalBytes === undefined ? {} : { totalBytes }),
  }
}

export type LegacyNativeEvidenceRead = {
  /** 原生证据可用吗（false = 这台机器没有采集能力，或采集失败）。 */
  readonly available: boolean
  /** 不可用时的原因码（`no-native-module` / `evidence-failed` / `malformed`）。 */
  readonly reason: string
  readonly detail: string
  readonly locations: readonly LegacyLocationReport[]
  readonly identity: LegacyDataDirIdentityEvidence
}

const UNAVAILABLE_IDENTITY: LegacyDataDirIdentityEvidence = {
  packageNameMatchesLegacy: false,
  signingCertMatchesLegacy: false,
  dataDirInheritedFromEarlierInstall: false,
  legacyResidue: 'unknown',
}

/**
 * 读原生证据并翻成（位置报告, 身份证据）。**任何一步读不懂都退化成「不可用」**，
 * 不做字段补齐：`available:false` 时四个身份证据位全是 false / `unknown`，判定必然 `uncertain`。
 */
export const readLegacyNativeEvidence = async (
  native: LegacyIdbEvidenceSource | null,
  expected: LegacyIdbReadOnlyWiringOptions['expected'],
  nativeReadOrigin?: string,
  options?: { readonly priorInstallEstablished?: boolean },
): Promise<LegacyNativeEvidenceRead> => {
  if (native === null) {
    return {
      available: false,
      reason: 'no-native-module',
      detail: '这台运行环境没有旧库证据采集模块（未链接原生 / 不是 Android）',
      locations: [],
      identity: UNAVAILABLE_IDENTITY,
    }
  }
  let raw: unknown
  try {
    raw = await native.evidence()
  } catch (error) {
    return {
      available: false,
      reason: 'evidence-failed',
      detail: `原生证据采集失败：${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
      locations: [],
      identity: UNAVAILABLE_IDENTITY,
    }
  }
  if (!isRecord(raw) || raw['available'] !== true) {
    const reasonFromNative = isRecord(raw) && typeof raw['reason'] === 'string' ? raw['reason'] : ''
    return {
      available: false,
      reason: reasonFromNative === '' ? 'malformed' : reasonFromNative,
      detail: '原生没有给出可用的旧库证据',
      locations: [],
      identity: UNAVAILABLE_IDENTITY,
    }
  }

  const packageName = typeof raw['packageName'] === 'string' ? raw['packageName'] : ''
  const certSha256 = typeof raw['certSha256'] === 'string' ? raw['certSha256'].toLowerCase() : ''
  const expectedCert = expected.signingCertSha256 === undefined ? '' : expected.signingCertSha256.toLowerCase()
  const firstInstallTimeMs = timestamp(raw['firstInstallTimeMs'])
  const appWebviewLastModifiedMs = timestamp(raw['appWebviewLastModifiedMs'])

  const rawLocations = Array.isArray(raw['locations']) ? raw['locations'] : []
  const locations: LegacyLocationReport[] = []
  // 旧原生恰好报到 32 项（或 8 个进程 × 2 个布局）时无法区分「正好」和「静默截断」。
  const oldLimits = raw['reportsScanLimits'] !== true
  const suffixReports = rawLocations.filter(entry => isRecord(entry) && entry['locationId'] === 'app-webview-process-suffixed').length
  for (const entry of rawLocations) {
    let report = toLocationReport(entry, expected.origins, nativeReadOrigin)
    if (report === null) {
      return { available: false, reason: 'malformed', detail: '原生位置报告缺失或没有标识',
        locations: [], identity: UNAVAILABLE_IDENTITY }
    }
    if (oldLimits && isRecord(entry) && ((Array.isArray(entry['idbDirs']) && entry['idbDirs'].length >= 32) ||
        (report.locationId === 'app-webview-process-suffixed' && suffixReports >= 16))) {
      report = { locationId: report.locationId, status: 'not-inspected', detail: '旧原生枚举达到限额，无法排除截断' }
    }
    locations.push(report)
  }

  // 残留：只要有一个布局里出现了旧壳 origin 的 IDB 目录就算 present；全部布局都可读且都没有 ⇒ absent；
  // 只要有一个布局读不出来 ⇒ unknown（看不到 ≠ 没有）。
  const anyUnreadable = locations.length === 0 || locations.some(report =>
    report.status !== 'checked-found' && report.status !== 'checked-absent')
  const anyLegacyOrigin = locations.some((report) => report.status === 'checked-found')
  const legacyResidue: LegacyDataDirIdentityEvidence['legacyResidue'] = anyUnreadable
    ? 'unknown'
    : anyLegacyOrigin
      ? 'present'
      : 'absent'

  // 覆盖升级并不证明 WebView 目录也被继承（目录可在升级后才创建）。要求它严格早于
  // 本次安装；老模块没有升级时间时，只沿用目录严格早于首次安装这一更窄的证据。
  const lastUpdateTimeMs = timestamp(raw['lastUpdateTimeMs'])
  const webviewMayExist = !('appWebviewExists' in raw) || raw['appWebviewExists'] === true
  const predatesInstall = firstInstallTimeMs !== undefined && appWebviewLastModifiedMs !== undefined && webviewMayExist &&
    (lastUpdateTimeMs === undefined
      ? appWebviewLastModifiedMs < firstInstallTimeMs
      : lastUpdateTimeMs >= firstInstallTimeMs && appWebviewLastModifiedMs < lastUpdateTimeMs)
  // 分开正负证据：升级后 WebView 可触碰顶层目录。仅确有旧 origin 文件时允许验证具名库与 schema；
  // 页面若看不到库仍只会 unknown。这个例外不能用来确认 absent。
  const canVerifyExistingDb = legacyResidue === 'present' && webviewMayExist && firstInstallTimeMs !== undefined &&
    lastUpdateTimeMs !== undefined && lastUpdateTimeMs > firstInstallTimeMs
  // 反过来，全新安装还没有 WebView 目录，自然没有 mtime。只接受已逐一查明的“不存在”，
  // 不把空数组、存在但空的目录、或升级后丢失的布局当作全新安装。
  const pristineInstall = raw['reportsScanLimits'] === true && firstInstallTimeMs !== undefined &&
    lastUpdateTimeMs === firstInstallTimeMs && raw['appWebviewExists'] === false && raw['appWebviewLastModifiedMs'] === 0 &&
    legacyResidue === 'absent' && rawLocations.every(entry => isRecord(entry) && entry['exists'] === false) &&
    LEGACY_IDB_KNOWN_LOCATION_IDS.every(id => locations.some(report => report.locationId === id)) &&
    locations.every(report => LEGACY_IDB_KNOWN_LOCATION_IDS.includes(report.locationId))
  // 已落有 2.0 安装收据或已核验存在 `jingluo-main.db` 的老用户覆盖升级到新版时：
  // 只要全部已知 WebView 布局（含华为 `app_hws_webview`）均已完整扫描且确认 `checked-absent`，
  // 不因覆盖升级推进了 `lastUpdateTimeMs` 或系统后建了空 `app_webview` 目录而误判 `identity-uncertain`。
  const establishedWithoutLegacyResidue =
    options?.priorInstallEstablished === true &&
    raw['reportsScanLimits'] === true &&
    firstInstallTimeMs !== undefined &&
    (lastUpdateTimeMs === undefined || lastUpdateTimeMs >= firstInstallTimeMs) &&
    (raw['appWebviewExists'] === false || raw['appWebviewExists'] === true) &&
    legacyResidue === 'absent' &&
    LEGACY_IDB_KNOWN_LOCATION_IDS.every(id => locations.some(report => report.locationId === id)) &&
    locations.every(report => LEGACY_IDB_KNOWN_LOCATION_IDS.includes(report.locationId) && report.status === 'checked-absent')

  const identity: LegacyDataDirIdentityEvidence = {
    packageNameMatchesLegacy: packageName !== '' && packageName === expected.packageName,
    signingCertMatchesLegacy: /^[0-9a-f]{64}$/.test(certSha256) && certSha256 === expectedCert,
    // 消费方以这一位判断「能否确认目录身份」；全新安装例外只在全部布局确实不存在时成立。
    dataDirInheritedFromEarlierInstall:
      predatesInstall || canVerifyExistingDb || pristineInstall || establishedWithoutLegacyResidue,
    legacyResidue,
  }

  return {
    available: true,
    reason: 'supported',
    detail: `原生证据：${locations.length} 个位置报告，残留 ${legacyResidue}`,
    locations,
    identity,
  }
}

/**
 * Chromium 目录身份是整个 `<scheme>_<host>_<port>`，默认端口编码为 0。
 * 旧式配置可直接给完整 token；不接受半个 host、缺端口的猜测、URL 路径或查询参数。
 * 原生 WebView 的 origin 校验另行执行，绝不把这里的目录标识当 URL 打开。
 */
export const originDirFragments = (origin: string): readonly string[] => {
  if (/^[a-z][a-z0-9+-]*_[a-z0-9.-]+_\d+$/.test(origin)) return [origin]
  const match = /^(https?):\/\/([a-z0-9.-]+)(?::([0-9]{1,5}))?$/i.exec(origin)
  if (!match) return []
  const scheme = match[1].toLowerCase()
  const defaultPort = scheme === 'https' ? 443 : 80
  const port = match[3] === undefined ? defaultPort : Number(match[3])
  if (port < 1 || port > 65535) return []
  return [`${scheme}_${match[2].toLowerCase()}_${port === defaultPort ? 0 : port}`]
}

/** 位置报告里出现「本端口不认识」的 status 时的兜底（宁可 `unreadable` 也不当成 absent）。 */
const normalizeStatus = (status: string): LegacyLocationStatus | null => {
  if (status === 'checked-found' || status === 'checked-absent') {
    return status
  }
  if (status === 'not-inspected' || status === 'identity-uncertain' || status === 'unreadable') {
    return status
  }
  return null
}

/**
 * 造一个「原生证据 + WebView 通道」驱动的三态只读访问器。
 *
 * 缺省行为（= 本仓库当前状态，WebView 通道尚未接线）：
 *   · `exchange === null` ⇒ 端口仍然 available（能给 `absent` / `unknown`），但一旦位置报告说
 *     `checked-found`，读取失败关闭成 `unknown('webview-load-failed')`；
 *   · `native === null` ⇒ 宿主为 null ⇒ `capability()` = blocked、`read()` = `unknown`。
 */
export const createLegacyIdbReadOnlyAccessFromNative = (
  options: LegacyIdbReadOnlyWiringOptions,
): LegacyIdbReadOnlyAccess => {
  const dbName = options.dbName ?? LEGACY_IDB_DB_NAME
  const knownLocationIds = options.knownLocationIds ?? LEGACY_IDB_KNOWN_LOCATION_IDS
  const defaultTimeoutMs =
    options.onStagedFallbackCandidate !== undefined
      ? LEGACY_IDB_STAGED_FAST_READ_TIMEOUT_MS
      : LEGACY_IDB_DEFAULT_LIMITS.timeoutMs
  const limits: LegacyIdbReadOnlyLimits = {
    ...LEGACY_IDB_DEFAULT_LIMITS,
    timeoutMs: defaultTimeoutMs,
    ...(options.limits ?? {}),
  }

  // WebView 通道：显式注入的优先；没有就用「原生句柄的 read + 旧壳 origin」现造一个。
  // 造不出来（原生模块没有读取能力 / 不知道 origin）就是 null —— 那时读不到只会落 `unknown`，
  // 不会假装读到空库。
  const nativeRead = options.native?.read
  // `expected.origins` 是**目录名匹配片段**（WebView 把 origin 编码进目录名，例如
  // `https_localhost_0.indexeddb.leveldb`），它不是可以塞给 `loadDataWithBaseURL` 的 URL。
  // 所以只有「看起来就是一个 origin」时才拿它兜底；否则宁可没有通道（失败关闭），
  // 也绝不把一个片段当 origin 塞进 WebView —— 那会打开另一个空库，把「读错地方」伪装成「没有旧数据」。
  const originCandidate = options.webViewOrigin ?? options.expected.origins?.[0]
  const webViewOrigin =
    originCandidate !== undefined && originCandidate.includes('://') ? originCandidate : undefined
  const resolvedExchange: LegacyWebViewExchange | null =
    options.exchange !== null
      ? options.exchange
      : typeof nativeRead === 'function' && webViewOrigin !== undefined
        ? createLegacyIdbWebViewExchange({ read: nativeRead, origin: webViewOrigin, dbName, limits,
            ...(options.onOversize ? { onOversize: options.onOversize } : {}),
            ...(options.onStagedFallbackCandidate ? { onStagedFallbackCandidate: options.onStagedFallbackCandidate } : {}),
          })
        : null

  let cached: LegacyNativeEvidenceRead | null = null
  let released = false

  const evidence = async (): Promise<LegacyNativeEvidenceRead> => {
    if (cached === null) {
      let established = false
      if (options.priorInstallEstablished !== undefined) {
        try {
          established = (await options.priorInstallEstablished()) === true
        } catch {
          established = false
        }
      }
      cached = await readLegacyNativeEvidence(
        options.native,
        options.expected,
        options.exchange === null && typeof nativeRead === 'function' ? webViewOrigin : undefined,
        established ? { priorInstallEstablished: true } : undefined,
      )
    }
    return cached
  }

  const host: LegacyIdbReadHost | null =
    options.native === null
      ? null
      : {
          inspectLocations: async () => {
            const read = await evidence()
            if (!read.available) {
              // 证据采集不可用 = 这次读取**失败**，不是「位置都是空的」：抛出后由读取器折成 unknown。
              throw new Error(`${read.reason}：${read.detail}`)
            }
            // 位置报告一律过一遍状态白名单：原生给出不认识的字面量时按 `unreadable` 处理，
            // 绝不让它混成 `checked-absent`。
            try { options.onIdentityEvidence?.(read.identity, read.locations) } catch { /* observational */ }
            const identity = evaluateDataDirIdentity(read.identity)
            return read.locations.map((report) => {
              if (report.status === 'checked-found' && identity.status !== 'confirmed') {
                return { locationId: report.locationId, status: 'identity-uncertain' as const, detail: identity.detail }
              }
              const status = normalizeStatus(report.status)
              return status === null
                ? { locationId: report.locationId, status: 'unreadable' as const, detail: '位置状态不认识' }
                : { ...report, status }
            })
          },
          identity: async () => (await evidence()).identity,
          exchange: async (request) => {
            if (released) {
              throw new Error('host-released')
            }
            const stageThreshold = options.preferStagedAboveBytes
            if (
              stageThreshold !== undefined &&
              stageThreshold > 0 &&
              options.exchange === null &&
              options.onOversize !== undefined &&
              webViewOrigin !== undefined
            ) {
              const read = await evidence()
              const location = read.locations.find(
                (item) => item.locationId === request.locationId && item.status === 'checked-found',
              )
              if (location?.totalBytes !== undefined && location.totalBytes > stageThreshold) {
                try {
                  options.onOversize({ dbName, origin: webViewOrigin, locationId: request.locationId })
                } catch {
                  /* observational */
                }
                throw new LegacyNativeBridgeFailure(
                  'accumulated-cap',
                  `legacy-idb-precheck-oversize：位置 ${request.locationId} 的 LevelDB 体积 ${location.totalBytes} 字节超过单页快读阈值 ${stageThreshold}，直接转入流式游标通道`,
                  { observedBytes: location.totalBytes, limitBytes: stageThreshold },
                )
              }
            }
            if (resolvedExchange === null) {
              throw new Error('webview-host-missing：这台机器没有接旧库 WebView 通道（原生缺 legacyIdbRead 或没有 origin）')
            }
            return resolvedExchange(request)
          },
          release: () => {
            released = true
            cached = null
          },
        }

  return createLegacyIdbReadOnlyAccess({
    host,
    timeout: options.timeout,
    ...(webViewOrigin && options.onOversize ? { onAttachmentOversize: (locationId: string) => {
      options.onOversize?.({ dbName, origin: webViewOrigin, locationId })
    } } : {}),
    ...(webViewOrigin && options.onStagedFallbackCandidate ? { onStagedFallbackCandidate: (locationId: string) => {
      options.onStagedFallbackCandidate?.({ dbName, origin: webViewOrigin, locationId })
    } } : {}),
    limits,
    dbName,
    knownLocationIds,
  })
}
