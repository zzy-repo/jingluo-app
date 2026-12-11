/**
 * 启动入口的端口决策（R2 boot entry）：`durableFiles`（P0-01）/ `legacyProbe`（P0-02）/
 * `readTombstones`（P0-03）三件安全能力**在这里决定「是什么、缺了怎么说」**。
 *
 * 为什么判断放在这里、而不是写在 `app/_layout.tsx` 里：
 *   · 根布局只认识 react-native / expo，Node 单测 import 不动它；把「端口是什么、缺了怎么算、
 *     什么时候才允许碰新库」搬到一个零平台依赖的纯 TS 模块，`tests/unit/r2boot-entry.test.mjs`
 *     才能逐条钉住（含调用序列）。
 *   · 三条口径需要一个唯一出处，否则下一个作者又会在某个分支里忘记传参数。
 *
 * 四条硬口径：
 *   1. **能拿到真实现就给真实现**：`durableFiles` 只在宿主文件端口真的具备原子发布能力
 *      （`writeAtomic` / `renameAtomic` / `copyStream` / `stat` / `availableDiskBytes`）时才注入。
 *      拿不到就**不注入**（装配层据此走兼容窗口内的老 BLOB 路径），绝不把普通 `FilePort`
 *      硬凑成 `DurableFilePort` —— 那等于「假装原子落盘」。
 *      「具备」不是「有这个名字就行」：十个方法都要是函数，五个原子发布方法还要**过形状核验**
 *      （必填参数个数与契约一致、不是拿整份读写顶替的别名），能拿到异步能力的地方再走一遍
 *      {@link probeDurableFiles} 的真实往返（写 → 回读 → 复制 → 改名 → 清理）。
 *      形状不能证明「写下去真的原子」，行为探针不能同步跑（启动入口是同步的）—— 所以结论上
 *      明确标 `evidence: 'structural' | 'behavioral'`，不把「只看形状」说成「验证过行为」。
 *   2. **拿不到就给真实原因**：每个端口都产出一条 `BootPortDecision`（wired / blocked + 原因），
 *      根布局把原因原样打到日志；启动被拒时原因原样进 `blocked.reason`（不是「加载失败，请重试」）。
 *   3. **先探测、后初始化**：`openDatabaseAfterLegacyProbe()` 是「打开 SQLite / 执行 schema 初始化」
 *      的唯一入口，顺序写死在 `trace` 里 —— 先探测旧库，只有结论允许才 open + initSchema。
 *      理由见该函数注释：先 init 会用空库覆盖判定依据。
 *   4. **unknown 不许变成「空的」**：没有探测通道时 `probe()` 返回 `capability-blocked`
 *      （`createLegacyIdbProbe(undefined)` 的既有口径），预检据此**拒绝打开**新库，
 *      而不是建一个空库把「不知道」洗成「全新安装」。
 *   5. **「不自动建库」不等于「永远开不了机」**：`capability-blocked` 是**已知事实**
 *      （WebView 探测路线已整套删除），它只否决「自动判定」，不再单独否决启动 ——
 *      已经迁完的机器靠迁移完成标记直接放行（{@link LegacyMigrationMarkerStore}），
 *      首次启动的机器靠「全新安装」标记放行
 *      （{@link FreshInstallMarkerPort}；由 `firstRunChoice.ts` 的闸门在首次启动时**自动**写入，不问用户）。
 *      两条标记都在这里被 `preflightLegacyStore()` **先于探测**问到；
 *      标记都不命中 ⇒ 预检如实报 `capability-blocked`，由首启闸门决定（先写标记、再开库；不在这里猜）。
 */
import type { DurableFilePort, FilePort } from '@jingluo/contracts/files'

import type { FirstRunBootRefused } from '../firstRunChoice.js'
import { isLegacyProbeFailure, sanitizeStartupRescueEvidence } from '../startupRescueEvidence.js'
import type { StartupRescueEvidence } from '../startupRescueEvidence.js'
import type { LegacyReadOnlyResult } from './legacyIdbReadOnly.js'
import { createLegacyIdbProbe } from './legacyIdbProbe.js'
import type { LegacyIdbProbeChannel, LegacyIdbProbePort } from './legacyIdbProbe.js'
import type { LegacyMigrationMarkerRead, LegacyMigrationMarkerStore } from './legacyMigrationBridge.js'

// ─────────── ②b 「全新安装」标记（本机首次启动已自动创建空库的收据；写入端在 `firstRunChoice.ts`） ───────────

/** 「全新安装」标记的读数（与 `firstRunChoice.parseFreshInstallMarker` 的返回值同一套状态）。 */
export type FreshInstallMarkerStatus = 'confirmed' | 'absent' | 'invalid' | 'read-failed'

export type FreshInstallMarkerPin = {
  readonly status: FreshInstallMarkerStatus
  /** 一句话原因（进日志；不含用户内容）。 */
  readonly detail: string
}

/**
 * 本层只需要**读**它（判定「这台机器是否已自动创建过空库」）。
 * 写入（`commit`）只在首次启动时由 `firstRunChoice.ts` 的闸门发生 ——
 * 所以这里是一个结构化的窄口，不把写入能力带进预检。
 */
export type FreshInstallMarkerPort = {
  readonly read: () => Promise<FreshInstallMarkerPin>
}

const reasonOf = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error)

// ───────────────────────────── ① durableFiles（P0-01） ─────────────────────────────

/**
 * `DurableFilePort` 必须齐备的方法（逐条对应 `@jingluo/contracts/files` 的接口）。
 *
 * 为什么要逐条核、而不是 `instanceof` / 看端口名字：`createNativeFilePort()` 返回的是
 * `NativeArchiveFilePort`（`FilePort` + 归档三件套），**没有**原子发布能力 —— 但它确实叫「文件端口」。
 * 按能力核是唯一诚实的判据，也正好是内容寻址仓 `putObject` 真正需要的那几个方法。
 */
export const DURABLE_FILE_METHODS = [
  'readBytes',
  'writeBytes',
  'exists',
  'remove',
  'list',
  'writeAtomic',
  'renameAtomic',
  'copyStream',
  'stat',
  'availableDiskBytes',
] as const

/**
 * 五个原子发布方法的签名（只钉**必填参数个数**）。
 *
 * 为什么钉这一条：`() => {}` / `async () => undefined` 这类 stub 有名字、是函数、能被
 * `typeof === 'function'` 放过去，但元数是 0 —— 它们执行起来永远是「什么都没写」。
 * 契约要求 `writeAtomic(target, bytes)`、`stat(path)` 这些参数必须由调用方给，
 * 少一个就说明这个实现不是按契约写的。`copyStream` 的第三个 `onProgress` 是可选的，
 * 所以 2..3 都算合规。
 */
export const DURABLE_FILE_SIGNATURES = [
  { method: 'writeAtomic', minArgs: 2, maxArgs: 2 },
  { method: 'renameAtomic', minArgs: 2, maxArgs: 2 },
  { method: 'copyStream', minArgs: 2, maxArgs: 3 },
  { method: 'stat', minArgs: 1, maxArgs: 1 },
  { method: 'availableDiskBytes', minArgs: 0, maxArgs: 0 },
] as const

/** `FilePort` 自身的整份读写方法：原子发布方法**不得**与它们是同一个函数（别名伪造）。 */
const PLAIN_FILE_METHODS = ['readBytes', 'writeBytes', 'exists', 'remove', 'list'] as const

export type DurableFilesResolution = {
  readonly status: 'wired' | 'blocked'
  /** 只有 `wired` 才有：**同一个**宿主端口实例（再造一个 = 原件被写进两处作用域）。 */
  readonly port: DurableFilePort | null
  /** `blocked` 时列出宿主端口确实没有的方法名（真实原因，不是「不支持」这种空话）。 */
  readonly missing: readonly string[]
  /** 有这个方法、但形状与契约不符（stub 元数不对 / 整份读写冒充原子写）。 */
  readonly nonConforming: readonly string[]
  /** 结论依据：`structural` = 只有形状证据；`behavioral` = 另有探针往返证据。 */
  readonly evidence: 'structural' | 'behavioral'
  readonly reason: string
}

/** 形状核验：元数与别名。返回空数组 = 五个原子发布方法「看起来」是按契约写的。 */
const durableShapeFaults = (files: FilePort): string[] => {
  const port = files as unknown as Record<string, unknown>
  const faults: string[] = []
  for (const signature of DURABLE_FILE_SIGNATURES) {
    const candidate = port[signature.method]
    // 缺方法的由 `missing` 点名，这里不重复报
    if (typeof candidate !== 'function') {
      continue
    }
    if (candidate.length < signature.minArgs || candidate.length > signature.maxArgs) {
      faults.push(
        `${signature.method}（元数 ${candidate.length}，契约要 ${signature.minArgs}..${signature.maxArgs}）`
      )
    }
    const aliased = PLAIN_FILE_METHODS.find((plain) => port[plain] === candidate)
    if (aliased !== undefined) {
      // `writeAtomic: this.writeBytes` 这种「拿整份写冒充原子写」会被这里抓住
      faults.push(`${signature.method} 与 ${aliased} 是同一个函数（整份读写冒充原子发布）`)
    }
  }
  for (let index = 0; index < DURABLE_FILE_SIGNATURES.length; index += 1) {
    for (let other = index + 1; other < DURABLE_FILE_SIGNATURES.length; other += 1) {
      const left = DURABLE_FILE_SIGNATURES[index] as { readonly method: string }
      const right = DURABLE_FILE_SIGNATURES[other] as { readonly method: string }
      const leftFn = port[left.method]
      if (typeof leftFn === 'function' && leftFn === port[right.method]) {
        faults.push(`${left.method} 与 ${right.method} 是同一个函数（一个实现顶两个能力）`)
      }
    }
  }
  return faults
}

/**
 * 判据：宿主文件端口是不是一个真的 `DurableFilePort`。是 → 原样交出去；不是 → 明确 blocked。
 * **绝不改造 / 包裹**传进来的端口：包一层「看起来像原子写」的实现就是伪造 durable 语义。
 *
 * 两级：形状（十个方法是函数 + 五个原子方法元数对上、不是别名）+ 可选的行为探针
 * （`options.probe`，由 {@link probeDurableFiles} 真实往返得出）。启动入口是同步的，
 * 拿不到探针结论时结论标 `evidence: 'structural'`，不冒称「验证过行为」。
 */
export const resolveBootDurableFiles = (
  files: FilePort | null | undefined,
  options: { readonly probe?: DurableFilesProbe } = {},
): DurableFilesResolution => {
  const probe = options.probe
  if (files === null || files === undefined) {
    return {
      status: 'blocked',
      port: null,
      missing: [...DURABLE_FILE_METHODS],
      nonConforming: [],
      evidence: 'structural',
      reason:
        '宿主文件端口未提供（files = null）：没有原子发布能力 ⇒ 不注入 durableFiles，' +
        '装配走兼容窗口内的老 BLOB 路径（原件仍进 file_objects.bytes）',
    }
  }
  const missing = DURABLE_FILE_METHODS.filter(
    (method) => typeof (files as unknown as Record<string, unknown>)[method] !== 'function',
  )
  const nonConforming = missing.length === 0 ? durableShapeFaults(files) : []
  if (missing.length > 0) {
    return {
      status: 'blocked',
      port: null,
      missing,
      nonConforming,
      evidence: 'structural',
      reason:
        `宿主文件端口缺少原子发布能力（缺 ${missing.join(' / ')}）：不注入 durableFiles ` +
        '⇒ 装配走兼容窗口内的老 BLOB 路径（不伪造 DurableFilePort 让装配「看起来成功」）',
    }
  }
  if (nonConforming.length > 0) {
    return {
      status: 'blocked',
      port: null,
      missing: [],
      nonConforming,
      evidence: 'structural',
      reason:
        `宿主文件端口的原子发布方法形状与契约不符（${nonConforming.join('；')}）：` +
        '名字齐不等于能力齐全 ⇒ 不注入 durableFiles',
    }
  }
  if (probe !== undefined && !probe.conforming) {
    return {
      status: 'blocked',
      port: null,
      missing: [],
      nonConforming: [],
      evidence: 'behavioral',
      reason: `宿主文件端口经行为探针判定不符合 DurableFilePort 契约（${probe.reason}）：不注入 durableFiles`,
    }
  }
  return {
    status: 'wired',
    port: files as unknown as DurableFilePort,
    missing: [],
    nonConforming: [],
    evidence: probe === undefined ? 'structural' : 'behavioral',
    reason:
      `宿主文件端口具备原子发布能力（${DURABLE_FILE_METHODS.length}/${DURABLE_FILE_METHODS.length} 个方法` +
      `${probe === undefined ? '，形状核验通过' : '，行为探针往返一致'}）` +
      ' ⇒ 会话与附件两个仓储共用同一份内容寻址仓',
  }
}

// ──────────────────── ①b 行为探针（能 await 的地方才跑得起来） ────────────────────

/** 行为探针的结论：真的写、真的读回、真的复制、真的改名，最后清理干净。 */
export type DurableFilesProbe = {
  readonly conforming: boolean
  /** 实际跑过的动作（按执行顺序）—— 给日志定位用，不替代结论。 */
  readonly checked: readonly string[]
  readonly reason: string
}

/**
 * 探针写下的固定字节。摘要写死成常量：只用「收据与拷贝结果互相一致」当判据的话，
 * 一个恒返回同一串 hex 的实现照样能过 —— 那正好是「长度够就算」的翻版。
 */
const PROBE_PAYLOAD = Uint8Array.from([...'jingluo-durable-probe:v1'].map((ch) => ch.charCodeAt(0)))
/** `sha256('jingluo-durable-probe:v1')`（FIPS 180-4；由 `crypto/sha256` 的向量测试守着） */
const PROBE_SHA256 = 'd11382142e563582530279219a46979503cde085d3e68cf12cda2077e981e9bf'
const PROBE_SHA256_HEX = /^[0-9a-f]{64}$/
/** 探针在仓的 staging 前缀下做，跑完自己删干净（仓的 GC 也只扫 staging/） */
const PROBE_PREFIX = 'staging/durable-probe'

/**
 * 行为探针：把 `DurableFilePort` 的五个方法**真的跑一遍**。
 *
 * 为什么要有它：形状核验只能证明「这些方法长得像契约」，证明不了「写下去真的原子、复制真的
 * 算对哈希、改名真的只改一次」。所以这里在 `staging/durable-probe/` 下走一圈：
 * `writeAtomic`（收据 vs 落盘字节）→ `readBytes`（字节逐个比）→ `stat`（长度）→
 * `copyStream`（摘要必须与 `writeAtomic` 收据逐字相等）→ `renameAtomic`（源消失、目标在）
 * → `availableDiskBytes`（只接受 null 或非负有限数）→ 清理。
 *
 * 任何一步抛错都算不合约（含「跨设备改名报 unavailable」这类诚实实现 —— 那说明这块介质上
 * 原子发布真的不可用，本来就不该注入）。跑完无论成败都清理探针文件。
 */
export const probeDurableFiles = async (
  files: FilePort | null | undefined,
  options: { readonly scratchPrefix?: string } = {},
): Promise<DurableFilesProbe> => {
  const shape = resolveBootDurableFiles(files)
  if (shape.status !== 'wired' || shape.port === null) {
    return { conforming: false, checked: [], reason: `形状核验未通过：${shape.reason}` }
  }
  const port = shape.port
  const prefix = options.scratchPrefix ?? PROBE_PREFIX
  const writtenPath = `${prefix}/a.bin`
  const copiedPath = `${prefix}/b.bin`
  const movedPath = `${prefix}/moved.bin`
  const checked: string[] = []
  const fail = (why: string): DurableFilesProbe => ({
    conforming: false,
    checked: [...checked],
    reason: why,
  })
  try {
    const receipt = await port.writeAtomic(writtenPath, PROBE_PAYLOAD)
    checked.push('writeAtomic')
    if (receipt.byteLength !== PROBE_PAYLOAD.byteLength) {
      return fail(`writeAtomic 收据长度 ${receipt.byteLength} ≠ 写入字节数 ${PROBE_PAYLOAD.byteLength}`)
    }
    if (!PROBE_SHA256_HEX.test(receipt.sha256)) {
      return fail(`writeAtomic 收据 sha256 不是 64 位小写十六进制：${receipt.sha256}`)
    }
    if (receipt.sha256 !== PROBE_SHA256) {
      return fail(`writeAtomic 收据 sha256 ${receipt.sha256} 不是真 SHA-256（期望 ${PROBE_SHA256}）`)
    }

    const readBack = await port.readBytes(writtenPath)
    checked.push('readBytes')
    if (readBack.byteLength !== PROBE_PAYLOAD.byteLength) {
      return fail(`回读长度 ${readBack.byteLength} ≠ ${PROBE_PAYLOAD.byteLength}`)
    }
    for (let index = 0; index < PROBE_PAYLOAD.byteLength; index += 1) {
      if (readBack[index] !== PROBE_PAYLOAD[index]) {
        return fail(`回读字节在第 ${index} 个位置不一致（写下去的不是写进来的那份）`)
      }
    }

    const stat = await port.stat(writtenPath)
    checked.push('stat')
    if (stat === null) {
      return fail('stat 对刚发布的路径返回 null（原子写之后文件应当存在）')
    }
    if (stat.byteLength !== PROBE_PAYLOAD.byteLength) {
      return fail(`stat 长度 ${stat.byteLength} ≠ ${PROBE_PAYLOAD.byteLength}`)
    }
    if (typeof stat.mtimeMs !== 'number' || !Number.isFinite(stat.mtimeMs)) {
      return fail(`stat.mtimeMs 不是有限数字：${String(stat.mtimeMs)}`)
    }
    if ((await port.stat(`${prefix}/absent.bin`)) !== null) {
      return fail('stat 对不存在的路径没有返回 null（契约：缺失就是 null，不是抛错也不是编一个长度）')
    }

    const copied = await port.copyStream(writtenPath, copiedPath)
    checked.push('copyStream')
    if (copied.byteLength !== PROBE_PAYLOAD.byteLength) {
      return fail(`copyStream 长度 ${copied.byteLength} ≠ ${PROBE_PAYLOAD.byteLength}`)
    }
    if (copied.sha256 !== receipt.sha256) {
      return fail(`copyStream 摘要 ${copied.sha256} 与 writeAtomic 收据 ${receipt.sha256} 不一致`)
    }

    await port.renameAtomic(copiedPath, movedPath)
    checked.push('renameAtomic')
    if (await port.exists(copiedPath)) {
      return fail('renameAtomic 之后源路径还在（改名没发生）')
    }
    if (!(await port.exists(movedPath))) {
      return fail('renameAtomic 之后目标路径不存在（内容可能已经丢了）')
    }
    if ((await port.stat(copiedPath)) !== null) {
      return fail('renameAtomic 之后源路径仍能 stat（改名不彻底）')
    }

    const disk = await port.availableDiskBytes()
    checked.push('availableDiskBytes')
    if (disk !== null && !(typeof disk === 'number' && Number.isFinite(disk) && disk >= 0)) {
      return fail(`availableDiskBytes 返回了合不了契约的值：${String(disk)}（只能是 null 或非负有限数）`)
    }

    return {
      conforming: true,
      checked: [...checked],
      reason:
        `行为探针通过（${checked.join(' → ')}）：写入-回读-复制-改名-清理往返一致` +
        `（剩余空间报 ${disk === null ? 'null（不知道）' : `${disk}B`}）`,
    }
  } catch (error) {
    return fail(`行为探针抛错（已完成：${checked.join(' → ') || '无'}）：${reasonOf(error)}`)
  } finally {
    // 探针自己收拾干净：任何残留都会变成仓 GC 嘴里「没人引用的 staging 垃圾」
    await port.remove(writtenPath).catch(() => undefined)
    await port.remove(copiedPath).catch(() => undefined)
    await port.remove(movedPath).catch(() => undefined)
  }
}

// ──────────────────────────── ② readTombstones（P0-03） ────────────────────────────

/** 墓碑仓储一条记录（只取本层要用的列，与 `deletionContract.DeletionTombstone` 同源）。 */
export type BootTombstoneRow = {
  readonly kind: string
  readonly objectId?: string | null
}

/** 装配层认的形状（与 `productionAssembly.ts` 的 `TombstoneRecord` 逐字段一致）。 */
export type BootTombstoneRecord = {
  readonly kind: string
  readonly objectId: string | null
}

/**
 * 仓储行 → 装配层记录。**只做形状投影，不过滤**：过滤就等于替用户判断「这条不算删除」。
 * 读不出来时调用方（`tombstoneStore.readPersistedTombstones`）会抛，本函数不吞异常。
 */
export const toAssemblyTombstones = (
  rows: readonly BootTombstoneRow[],
): readonly BootTombstoneRecord[] =>
  rows.map((row) => ({
    kind: row.kind,
    objectId: typeof row.objectId === 'string' && row.objectId !== '' ? row.objectId : null,
  }))

/**
 * 旧墓碑源（IndexedDB 后端）在**没有 IndexedDB 的宿主**上的读法。
 *
 * 真机实测（release、API 30）：点「立即备份」被 `旧墓碑迁移未完成（… indexeddb-unavailable …）`
 * 永久拒绝 —— 原生 RN 宿主根本没有 IDB，旧源读第一条语句就抛，迁移于是永远「未完成」，
 * 失败关闭把**每一次备份**都挡死。
 *
 * 口径（只放行一种情况）：错误码**恰好**是 `indexeddb-unavailable`（宿主没有这种存储）⇒
 * 这台宿主上不可能存在没迁走的旧墓碑 ⇒ 旧源按「空」处理。真正的墓碑在 SQLite 墓碑表里，
 * 恢复判定照常读它。其余一切错误（IDB 在但读坏、记录不合法……）**原样抛出**，仍然失败关闭。
 */
export const readLegacyTombstonesForHost = async <Row>(
  read: () => Promise<readonly Row[]>,
  warn: (message: string) => void = (message) => console.warn(message),
): Promise<readonly Row[]> => {
  try {
    return await read()
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    if (code === 'indexeddb-unavailable') {
      warn('[protection] 宿主没有 IndexedDB：旧墓碑源按空处理（原生墓碑读 SQLite 墓碑表，不受影响）')
      return []
    }
    throw error
  }
}

// ───────────────────────────── ③ legacyProbe（P0-02） ─────────────────────────────

/** 宿主把探测桥注册到哪（壳 / 原生桥接层只需要放一个 `{ request }` 在这里）。 */
export const LEGACY_PROBE_BRIDGE_GLOBAL = '__jingluoLegacyIdbProbeBridge'

/**
 * 当前运行环境能不能真去探旧库。
 *
 * **Expo 侧现在拿不到**：真探测要 `createWebViewIdbExtractor`（W11-02）那个「在旧 origin 下打开
 * 旧 IDB」的 WebView host，而全仓还没有一处构造那个 host（`react-native-webview` 在
 * `apps/mobile` 里零调用点）。所以这里如实返回 `undefined`，交给
 * `createLegacyIdbProbe(undefined)` 报 `capability-blocked`（**不是** `not-found`、**不是**空库）。
 *
 * 桥接落地时把它包成 `{ request: (req) => host.exchange(...) }` 注册到
 * `LEGACY_PROBE_BRIDGE_GLOBAL`，这里就会把通道交出去，其它代码一行都不用改。
 */
export const resolveLegacyProbeBridge = (
  globalObject: Record<string, unknown> = globalThis as unknown as Record<string, unknown>,
): LegacyIdbProbeChannel | undefined => {
  const candidate = globalObject[LEGACY_PROBE_BRIDGE_GLOBAL]
  if (candidate === null || candidate === undefined || typeof candidate !== 'object') {
    return undefined
  }
  const request = (candidate as { request?: unknown }).request
  if (typeof request !== 'function') {
    return undefined
  }
  return {
    request: (req) => (request as (this: unknown, r: unknown) => Promise<unknown>).call(candidate, req),
  }
}

// ───────────────────────────── 端口决策（三件一起报） ─────────────────────────────

export const BOOT_PORT_KINDS = ['durableFiles', 'readTombstones', 'legacyProbe'] as const
export type BootPortKind = (typeof BOOT_PORT_KINDS)[number]
export type BootPortStatus = 'wired' | 'blocked'

/** 一个端口的实情：接上了没有、缺什么、为什么。**三个端口各一条，一条都不许省**。 */
export type BootPortDecision = {
  readonly port: BootPortKind
  readonly status: BootPortStatus
  /** 是否已作为装配入参交出去（`legacyProbe` 即使能力 blocked 也照传：装配据它判 unknown）。 */
  readonly injected: boolean
  readonly reason: string
}

export type BootPortsInput = {
  /** 宿主文件端口（生产 = `createNativeFilePort()`）。只做能力探测，不改造。 */
  readonly files: FilePort | null | undefined
  /** 旧库探测桥通道。缺省 = 这台运行环境没有探测能力（Expo 侧尚未接桥）。 */
  readonly legacyProbeChannel?: LegacyIdbProbeChannel
  /** The same probe used by the first-run gate, when the native host is assembled. */
  readonly legacyProbe?: LegacyIdbProbePort
  /** 墓碑持久化读口（生产 = `tombstoneStore.readPersistedTombstones`）。缺省 = 拒绝恢复。 */
  readonly readTombstones?: () => Promise<readonly BootTombstoneRow[]>
  /**
   * 迁移完成标记存储（S01-3）。缺省 = 每台机器都要真探测一次 —— 老行为，不是错，
   * 只是「已迁完的用户」也得等 WebView 通道，通道不在就启动不了。
   */
  readonly legacyMigrationMarker?: LegacyMigrationMarkerStore
  /**
   * `durableFiles` 的行为证据（`await probeDurableFiles(files)` 的结果）。
   * 给了就按它判（不合约 → blocked）；没给就只做形状核验，并在决策原因里如实标注。
   */
  readonly durableProbe?: DurableFilesProbe
}

/** 直接摊进 `FullMobileHostInput` 的三件（缺的键不出现，装配因此走它自己的 fail-closed 分支）。 */
export type BootHostInputs = {
  readonly legacyProbe: LegacyIdbProbePort
  readonly durableFiles?: DurableFilePort
  readonly readTombstones?: () => Promise<readonly BootTombstoneRecord[]>
}

export type BootPorts = {
  readonly legacyProbe: LegacyIdbProbePort
  readonly decisions: readonly BootPortDecision[]
  readonly hostInputs: BootHostInputs
  /**
   * 迁移完成标记存储（没接时**不出现**这个键）。
   *
   * 它**不进** `hostInputs`：装配层的入参契约里没有「标记」这一项，硬塞一个键等于
   * 悄悄改装配层的行为。根布局把 `openDatabaseAfterLegacyProbe` 的第三个参数交给它。
   */
  readonly legacyMigrationMarker?: LegacyMigrationMarkerStore
}

/**
 * 造三件端口的实情 + 装配入参片段。
 *
 * `legacyProbe` **永远注入**：装配层拿不到它就只能报 `legacy-store-unprobed`（一句不含事实的
 * 「没探测过」）；拿到它就能报出真实结论（`capability-blocked:missing-bridge:no-probe-channel`），
 * 诊断和用户看到的都变成「谁没接上」，而不是「启动失败」。
 */
export const createBootPorts = (input: BootPortsInput): BootPorts => {
  const durable = resolveBootDurableFiles(
    input.files,
    input.durableProbe === undefined ? {} : { probe: input.durableProbe },
  )
  const legacyProbe = input.legacyProbe ?? createLegacyIdbProbe(input.legacyProbeChannel)
  const capability = legacyProbe.capability()
  const tombstones = input.readTombstones

  const decisions: readonly BootPortDecision[] = [
    {
      port: 'durableFiles',
      status: durable.status,
      injected: durable.status === 'wired',
      reason: durable.reason,
    },
    {
      port: 'readTombstones',
      status: tombstones === undefined ? 'blocked' : 'wired',
      injected: tombstones !== undefined,
      reason:
        tombstones === undefined
          ? '墓碑持久化读口未提供（readTombstones）：装配层的保护操作会拒绝并给出真实原因（P0-07），不折成空集'
          : '墓碑读口已接 tombstoneStore 的持久化读（读不出来就抛，装配层不折成空集）',
    },
    {
      port: 'legacyProbe',
      status: capability.status === 'available' ? 'wired' : 'blocked',
      injected: true,
      reason:
        capability.status === 'available'
          ? '旧库探测桥已接：probe() 给出 ok / not-found 等真实结论'
          : `旧库探测桥未接（${capability.reason}${capability.detail === '' ? '' : `：${capability.detail}`}）：` +
            'probe() 返回 capability-blocked（不返回空库），预检据此拒绝打开新库' +
            (input.legacyMigrationMarker === undefined
              ? '（未接迁移完成标记：已迁完的机器也要真探测一次）'
              : '（迁移完成标记已接：标记命中的机器跳过探测直接启动）'),
    },
  ]

  const hostInputs: BootHostInputs = {
    legacyProbe,
    ...(durable.port === null ? {} : { durableFiles: durable.port }),
    ...(tombstones === undefined ? {} : { readTombstones: async () => toAssemblyTombstones(await tombstones()) }),
  }

  return {
    legacyProbe,
    decisions,
    hostInputs,
    ...(input.legacyMigrationMarker === undefined ? {} : { legacyMigrationMarker: input.legacyMigrationMarker }),
  }
}

/** 供根布局逐条打日志用的单行文案（原样输出，不改写成安慰话）。 */
export const describeBootPortDecisions = (decisions: readonly BootPortDecision[]): readonly string[] =>
  decisions.map(
    (decision) =>
      `${decision.port}: ${decision.status}${decision.injected ? '（已注入）' : '（未注入）'} —— ${decision.reason}`,
  )

// ───────────────────── 先探测、后初始化的启动闸门（P0-02 的顺序） ─────────────────────

export const LEGACY_PREFLIGHT_STATUSES = [
  'ok',
  'not-found',
  'unreadable',
  'version-unknown',
  'capability-blocked',
  'probe-failed',
  // 探测口可能自报「明确没探过」：同样不许碰新库（`mayOpenDatabase` 只看 ok / not-found）
  'not-probed',
  /**
   * 迁移完成标记命中：这台机器**已经迁完**（S01-3）。
   *
   * 它的存在是为了让「已完成迁移的用户」不再依赖旧 WebView 探测：覆盖安装之后
   * WebView 通道未必还能用（内核/缓存/origin 都可能变），而「我迁过」这件事有 journal
   * 与标记双重证据。它**只**能由真实提交过的迁移写出（见 `legacyMigrationBridge.ts` 的
   * `createLegacyMigrationMarkerStore`），不是「探不到就当是它」。
   */
  'already-migrated',
  /**
   * 「全新安装」标记命中：本机首次启动时已自动创建过空库（闸门先写标记、后开库）。
   *
   * 与 `already-migrated` 并列、但语义不同：前者是「我迁过」，这条是「首次启动已建过空库」。
   * 两条都由**提交过的标记**放行，都不是「探不到就当是它」；`unreadable` / `version-unknown` / `probe-failed`
   * 永远走不到这里（闸门不为它们写标记）。
   */
  'fresh-install-confirmed',
] as const
export type LegacyPreflightStatus = (typeof LEGACY_PREFLIGHT_STATUSES)[number]

/** 探测结论 + 「能不能碰新库」的判定（`mayOpenDatabase` 是这里唯一允许的准入开关）。 */
export type LegacyPreflight = {
  readonly status: LegacyPreflightStatus
  readonly version: number | null
  readonly recordCount: number | null
  readonly reason: string | null
  /**
   * 只有 `ok`（有旧库，得迁）/ `not-found`（确认全新）/ `already-migrated`（迁过，见标记）/
   * `fresh-install-confirmed`（首次启动已自动创建过空库，见「全新安装」标记）为 true。
   * 后两条之所以能放行，靠的是**提交过的标记**，不是「探不到」。
   */
  readonly mayOpenDatabase: boolean
  /** 只有 `ok`（确认有旧数据可迁）为 true；两条标记命中反而**不许**再迁一次。 */
  readonly mustMigrate: boolean
  /** 本次是否**跳过**了旧库探测（只可能因为某条标记命中）。 */
  readonly probeSkipped: boolean
  /** 标记的读取结论（没接标记存储时为 null）。原样带出去，供日志/诊断复核。 */
  readonly marker: LegacyMigrationMarkerRead | null
  readonly detail: string
}

const preflightBase = (
  status: LegacyPreflightStatus,
  detail: string,
  extra: {
    readonly version?: number | null
    readonly recordCount?: number | null
    readonly reason?: string | null
    readonly probeSkipped?: boolean
    readonly marker?: LegacyMigrationMarkerRead | null
  } = {},
): LegacyPreflight => ({
  status,
  version: extra.version ?? null,
  recordCount: extra.recordCount ?? null,
  reason: extra.reason ?? null,
  mayOpenDatabase:
    status === 'ok' || status === 'not-found' || status === 'already-migrated' || status === 'fresh-install-confirmed',
  mustMigrate: status === 'ok',
  probeSkipped: extra.probeSkipped ?? false,
  marker: extra.marker ?? null,
  detail,
})

/**
 * 探测旧库并给出准入结论。
 *
 * **两条标记都先于探测问**：
 *   · 迁移完成标记（S01-3）命中 ⇒ `already-migrated`：已迁完的用户不该因为 WebView 通道没了
 *     就被拒启动。标记缺失 / 坏 / 读不出来 ⇒ **不认**，继续往下判断；
 *   · 「全新安装」标记（首次启动自动写入的收据）命中 ⇒ `fresh-install-confirmed`：启动据此放行。
 *     标记只由首启闸门按「先写标记、后开库」的顺序写下；预检本身只读它，不写。
 *
 * 标记都不命中才问 `capability()`：没有探测通道时连 `probe()` 都不必发，
 * 结论就是 `capability-blocked` —— 这条口子不能滑到 `not-found`（那会成为「建空库」的依据）。
 * 没有标记存储时行为与引入标记之前**逐字相同**。
 */
export const preflightLegacyStore = async (
  probe: LegacyIdbProbePort,
  options: {
    readonly marker?: LegacyMigrationMarkerStore
    readonly freshInstall?: FreshInstallMarkerPort
  } = {},
): Promise<LegacyPreflight> => {
  if (options.marker !== undefined) {
    let marked: LegacyMigrationMarkerRead
    try {
      marked = await options.marker.read()
    } catch (error) {
      // 标记读口自己抛错 = 读不出证据，不是「没有标记」：照旧去探测，不在这里放行。
      marked = { status: 'read-failed', detail: `迁移标记读口抛错：${reasonOf(error)}` }
    }
    if (marked.status === 'migrated') {
      return preflightBase(
        'already-migrated',
        '迁移完成标记命中：这台机器已经迁到当前结构 ⇒ 跳过旧 WebView 探测，直接打开新库',
        { reason: marked.detail, probeSkipped: true, marker: marked },
      )
    }
  }
  if (options.freshInstall !== undefined) {
    let pinned: FreshInstallMarkerPin
    try {
      pinned = await options.freshInstall.read()
    } catch (error) {
      pinned = { status: 'read-failed', detail: `「全新安装」标记读口抛错：${reasonOf(error)}` }
    }
    if (pinned.status === 'confirmed') {
      return preflightBase(
        'fresh-install-confirmed',
        '「全新安装」标记命中：本机首次启动已自动创建过空库 ⇒ 跳过旧库探测，直接打开新库',
        { reason: pinned.detail, probeSkipped: true },
      )
    }
  }
  let capability
  try {
    capability = probe.capability()
  } catch (error) {
    return preflightBase('capability-blocked', `探测能力自述读不出来：${reasonOf(error)}`)
  }
  if (capability.status !== 'available') {
    return preflightBase(
      'capability-blocked',
      '这台运行环境没有旧库探测通道：不知道旧数据在不在 ⇒ 禁止打开新库、禁止初始化空库',
      { reason: `${capability.reason}${capability.detail === '' ? '' : `：${capability.detail}`}` },
    )
  }
  let result
  try {
    result = await probe.probe()
  } catch (error) {
    return preflightBase('probe-failed', '探测动作本身失败（不是「没有旧库」）', {
      reason: reasonOf(error),
    })
  }
  if (result.status === 'ok') {
    return preflightBase('ok', '旧库存在且可读：必须先迁移，绝不许建空库', {
      version: result.version ?? null,
      recordCount: result.recordCount ?? null,
      reason: result.reason ?? null,
    })
  }
  if (result.status === 'not-found') {
    return preflightBase('not-found', '探测真的跑完且清单里没有旧库：确认全新安装，允许初始化空库', {
      reason: result.reason ?? null,
    })
  }
  return preflightBase(result.status, `旧库状态无法确认（${result.status}）：禁止建空库`, {
    version: result.version ?? null,
    recordCount: result.recordCount ?? null,
    reason: result.reason ?? null,
  })
}

/** 启动时「碰数据库」的步骤，**顺序即事实**（`openDatabaseAfterLegacyProbe` 的 trace）。 */
export const BOOT_DATABASE_STEPS = [
  /** 只有接了迁移完成标记存储才出现（命中即跳过随后的探测）。 */
  'check-migration-marker',
  /** 只有接了「全新安装」标记存储才出现（命中即跳过随后的探测）。 */
  'check-fresh-install-marker',
  'probe-legacy-store',
  /**
   * 只有实际探测确认没有旧库且需要记录核验结果时才会出现：
   * 先自动落「全新安装」标记，再 `open-sqlite`。**顺序在这条路上是硬要求** ——
   * 标记没写成功就不开库（`firstRunChoice.runFirstRunGatedBoot` 的第三条保证）。
   */
  'write-fresh-install-marker',
  'open-sqlite',
  'init-schema',
] as const
export type BootDatabaseStep = (typeof BOOT_DATABASE_STEPS)[number]

export type BootDatabaseIo<Driver> = {
  /** 打开（可能新建文件）SQLite，并返回驱动。 */
  readonly open: (options?: { readonly expectInitialized: boolean }) => Promise<Driver>
  /** 执行 schema 初始化（建表 / 版本推进）。 */
  readonly initSchema: (driver: Driver) => Promise<void>
}

export type BootDatabaseOutcome<Driver> =
  | {
      readonly kind: 'opened'
      readonly driver: Driver
      readonly preflight: LegacyPreflight
      readonly trace: readonly BootDatabaseStep[]
    }
  | {
      readonly kind: 'refused'
      readonly code: string
      readonly reason: string
      readonly preflight: LegacyPreflight
      readonly trace: readonly BootDatabaseStep[]
    }

/**
 * 启动闸门：**先探测旧库，只有结论允许才打开 SQLite 并执行 schema 初始化**。
 *
 * 为什么顺序不能反过来（P0-02 的审查原文）：先 `open` + `applySqliteSchema` 会在磁盘上留下一个
 * **结构完整、内容为空的新库**，那正好把「旧数据到底在不在」这一判定依据覆盖掉 —— 下一次启动
 * 看到的是一个「可用的新库」，于是「不知道」被静默洗成「全新安装」。所以：
 *   · `capability-blocked` / `probe-failed` / `unreadable` / `version-unknown` → 返回 `refused`，
 *     `open` 与 `initSchema` **一次都不调**（trace 里只有 `probe-legacy-store`）；
 *   · `ok` → 允许打开（随后由迁移判定 `require-migration`）；
 *   · `not-found` → 允许打开（唯一允许初始化空库的探测结论）；
 *   · `already-migrated` / `fresh-install-confirmed` → 允许打开，且**连探测都不发**
 *     （放行依据是「提交过的标记」：前者=我迁过，后者=首次启动已自动创建过空库）。
 *
 * 本函数不抛：拒绝是一种结论，由调用方翻译成 `BootDatabaseRefusedError` 交给启动序列的 `blocked`。
 */
export const openDatabaseAfterLegacyProbe = async <Driver>(
  probe: LegacyIdbProbePort,
  io: BootDatabaseIo<Driver>,
  options: {
    readonly marker?: LegacyMigrationMarkerStore
    readonly freshInstall?: FreshInstallMarkerPort
  } = {},
): Promise<BootDatabaseOutcome<Driver>> => {
  const trace: BootDatabaseStep[] = []

  // ①a 只有接了迁移完成标记存储，才多这一步；命中则**跳过**探测（S01-3）。
  if (options.marker !== undefined) {
    trace.push('check-migration-marker')
  }
  // ①b 同上：接了「全新安装」标记存储才多这一步；命中同样跳过探测（首次启动自动写入的标记）。
  if (options.freshInstall !== undefined) {
    trace.push('check-fresh-install-marker')
  }

  // ① 只探测：这一步不碰 SQLite，也不建任何文件。
  trace.push('probe-legacy-store')
  const preflight = await preflightLegacyStore(probe, options)
  if (!preflight.mayOpenDatabase) {
    return {
      kind: 'refused',
      code: `legacy-store-${preflight.status}`,
      reason: describeBootRefusal(preflight),
      preflight,
      trace,
    }
  }

  // ② 结论允许，才打开数据库文件。
  trace.push('open-sqlite')
  const driver = await io.open()

  // ③ 再初始化 schema（建表 / 版本推进）。
  trace.push('init-schema')
  await io.initSchema(driver)

  return { kind: 'opened', driver, preflight, trace }
}

/** 拒绝时给用户/日志看的一句话：结论 + 真实原因 + 为什么不能先 init。 */
export const describeBootRefusal = (preflight: LegacyPreflight): string =>
  `旧库状态无法确认（${preflight.status}${preflight.reason === null ? '' : `：${preflight.reason}`}）：` +
  `${preflight.detail}。启动顺序是「先探测后初始化」—— 一旦先执行 schema 初始化，空库会覆盖判定依据` +
  '（下次启动只会看到一个可用的新库），因此本次拒绝打开数据库。'

/**
 * 启动被拒。带 `code` 是为了让 `runStartupSequence` 的 `blocked.code` 是
 * `legacy-store-capability-blocked` 这种**说得出是哪一步**的值，而不是 `unknown`。
 */
export type RescueBackupCapability = {
  readonly capturedAt: number
  readonly restore: NonNullable<FirstRunBootRefused['restoreBackup']>
}

export class BootDatabaseRefusedError extends Error {
  static fromFirstRunGate(gate: FirstRunBootRefused, read: LegacyReadOnlyResult | null): BootDatabaseRefusedError {
    return new BootDatabaseRefusedError({
      code: gate.code,
      reason: gate.reason,
      preflight: gate.preflight,
      trace: gate.trace,
      ...(gate.restoreBackup !== undefined && gate.backupCapturedAt !== null ? {
        backupRestore: { capturedAt: gate.backupCapturedAt, restore: gate.restoreBackup },
      } : {}),
      ...(isLegacyProbeFailure(gate.code) ? {
        rescueEvidence: sanitizeStartupRescueEvidence({
          nativeReason: read?.state === 'unknown' ? read.reason : null,
          nativeBridgeCode: read?.state === 'unknown' ? read.nativeBridgeCode : null,
          observedBytes: read?.state === 'unknown' ? read.observedBytes : null,
          limitBytes: read?.state === 'unknown' ? read.limitBytes : null,
          nativeStage: read?.state === 'unknown' ? read.failureStage : null,
          gatePhase: gate.preflight.status,
          gateTrace: gate.trace,
          backupStatus: gate.backupStatus,
          targetStatus: gate.targetStatus,
        }),
      } : {}),
    })
  }

  readonly code: string
  readonly preflight: LegacyPreflight
  readonly trace: readonly BootDatabaseStep[]
  readonly rescueEvidence: StartupRescueEvidence | undefined
  readonly backupRestore: RescueBackupCapability | undefined

  constructor(outcome: {
    readonly code: string
    readonly reason: string
    readonly preflight: LegacyPreflight
    readonly trace: readonly BootDatabaseStep[]
    readonly rescueEvidence?: StartupRescueEvidence
    readonly backupRestore?: RescueBackupCapability
  }) {
    super(outcome.reason)
    this.name = 'BootDatabaseRefusedError'
    this.code = outcome.code
    this.preflight = outcome.preflight
    this.trace = outcome.trace
    this.rescueEvidence = outcome.rescueEvidence
    this.backupRestore = outcome.backupRestore
  }
}
