/**
 * P0-06（fix-D）：**真实**旧库存在性探测端口（移动端壳的适配器）。
 *
 * 为什么需要它：迁移状态机要区分「确认全新装」和「无法确认」，而这两者的差别只在**探测结论**。
 * 以前壳层没有探测能力时，装配层就把旧库当成「空的」，于是 `sourceSnapshot` 恒等于
 * `{ available: true, recordCount: 0 }` —— 那正好是判成 `confirmed-fresh` 的输入，
 * 一台装着老数据的机器会被建一个空库顶掉。本端口的存在就是为了让「没探到」和「没有」
 * 在类型上就是两个值。
 *
 * 本文件的三条硬口径：
 *   1. **绝不新建空库**：探测只允许「列出旧库清单 + 只读打开已存在的库读版本/计数」
 *      （桥接侧对应 `IDBFactory.databases()` + 带版本号的只读 open）。任何「先打开再说」的写法
 *      在库不存在时会**凭空造一个空库**，那正是「旧数据不见了」的第一现场，因此本端口不做。
 *   2. **失败返回 `probe-failed`，不返回 `not-found`**：桥超时 / 抛错 / 返回体不合契约都属于
 *      「探测本身失败」。`not-found` 是一个**正面结论**（我们真的看过清单，里面没有这个库），
 *      只允许由桥在探测成功后给出。把失败报成 `not-found`，等于替用户回答「你没有旧数据」。
 *   3. **能力缺失返回 `capability-blocked`**：当前运行环境根本没有探测通道（Expo 侧尚未接桥、
 *      或者跑在 Node 单测里）时，如实说「这台机器没有这个能力」，绝不返回「旧库是空的」。
 *      上层据此判 `unknown` 并拒启动（10 §5.8），而不是继续启动。
 *
 * 依赖：本文件**零 import**（不引 expo / react-native / 桥接实现）。真实桥接通过构造参数注入，
 * 所以它既能被 Node 单测直接驱动，也不会把平台库带进装配层（MONO-PLATFORM-ISOLATION）。
 * 探测状态的字面量与 `packages/infrastructure/src/migration/boot/bootStates.ts` 的
 * `LEGACY_PROBE_STATUSES` 是同一套（跨包不可相对 import，故此处逐字复制；改一处必须改另一处，
 * `tests/unit/fixD-boot-states.test.mjs` 钉住对齐）。
 */

/** 探测状态（与 boot 切片 `LEGACY_PROBE_STATUSES` 逐字相同）。 */
export const LEGACY_IDB_PROBE_STATUSES = [
  /** 探测成功：旧库存在且可读，版本与记录数都已拿到。 */
  'ok',
  /** 探测成功：旧库确实不存在（**只有探测真的跑完**才允许给这个值）。 */
  'not-found',
  /** 旧库存在，但打开失败 / 被占用 / 结构读不懂。 */
  'unreadable',
  /** 旧库存在，但版本号读不出来（不知道能不能迁）。 */
  'version-unknown',
  /** 当前运行环境没有探测能力（未接桥）。 */
  'capability-blocked',
  /** 探测动作失败（桥超时 / 抛错 / 返回体不合契约）。 */
  'probe-failed',
  /** 明确没有探测过。 */
  'not-probed',
] as const
export type LegacyIdbProbeStatus = (typeof LEGACY_IDB_PROBE_STATUSES)[number]

/**
 * 能力三档里本端口只用到两档：`available`（有桥）/ `blocked`（没桥）。
 * 词汇与 `apps/mobile/src/infrastructure/platform/capability.ts` 的 `CapabilityStatus` 同口径
 * （跨包相对 import 被 MONO-CROSS-PKG-REL 拦死，故此处只复刻用到的两档）。
 */
export type LegacyIdbProbeCapability = {
  readonly status: 'available' | 'blocked'
  /** 原因码，不是文案（`missing-bridge` / `not-implemented` / `supported`）。 */
  readonly reason: string
  /** 给用户/日志看的一句原因；空串表示无需解释。 */
  readonly detail: string
}

/** 探测结果。`ok` 必须带证据（版本 + 记录数），缺证据就不算探到 —— 上层会判 `unknown`。 */
export type LegacyIdbProbeResult = {
  readonly status: LegacyIdbProbeStatus
  /** 旧库 schema 版本（`ok` / `unreadable` 之外的态可以为空）。 */
  readonly version?: number
  /** 旧库业务记录总数（`ok` 必填）。 */
  readonly recordCount?: number
  /** 失败/降级的具体原因（原样上报，不做脱敏以外的加工）。 */
  readonly reason?: string
}

/** 桥接通道：把一次探测请求交给宿主（WebView / 原生桥）。**抛错就是探测失败**，不许吞。 */
export type LegacyIdbProbeChannel = {
  readonly request: (request: LegacyIdbProbeRequest) => Promise<unknown>
}

export type LegacyIdbProbeRequest = {
  readonly op: 'probe-legacy-idb'
  /** 旧库名（缺省由桥用自己的默认名，例如 `jingluo-chat`）。 */
  readonly dbName?: string
}

export type LegacyIdbProbeOptions = {
  readonly dbName?: string
}

/** 端口方法清单（与其它适配器的 `*_METHODS` 同口径：装配层用它核「实现是不是这个端口」）。 */
export const LEGACY_IDB_PROBE_METHODS = ['capability', 'probe'] as const

export type LegacyIdbProbePort = {
  readonly capability: () => LegacyIdbProbeCapability
  readonly probe: (options?: LegacyIdbProbeOptions) => Promise<LegacyIdbProbeResult>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

const isStatus = (value: unknown): value is LegacyIdbProbeStatus =>
  typeof value === 'string' && (LEGACY_IDB_PROBE_STATUSES as readonly string[]).includes(value)

const reasonOf = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message === '' ? error.name : `${error.name}: ${error.message}`
  }
  return String(error)
}

/**
 * 把桥的返回体翻成探测结果。**宽松的只有 `ok` 之外的解释，宽松绝不发生在失败路径上**：
 * 返回体读不懂 → `probe-failed`（而不是 `not-found`）；`ok` 缺版本/计数 → `probe-failed`
 * （没有证据就不能声称「探到了」）。
 */
const toResult = (raw: unknown): LegacyIdbProbeResult => {
  if (!isRecord(raw)) {
    return { status: 'probe-failed', reason: 'malformed-response:not-an-object' }
  }
  const status = raw['status']
  if (!isStatus(status)) {
    // 关键一行：不认识的 status 绝不能退化成 not-found（那会一路流向「建空库」）。
    return { status: 'probe-failed', reason: `malformed-response:unknown-status:${String(status)}` }
  }
  const reason = typeof raw['reason'] === 'string' && raw['reason'] !== '' ? raw['reason'] : undefined
  const version = isFiniteNumber(raw['version']) ? raw['version'] : undefined
  const recordCount = isFiniteNumber(raw['recordCount']) ? raw['recordCount'] : undefined
  if (status === 'ok') {
    if (version === undefined || recordCount === undefined) {
      return { status: 'probe-failed', reason: 'malformed-response:ok-without-evidence' }
    }
    return { status, version, recordCount, ...(reason === undefined ? {} : { reason }) }
  }
  if (status === 'not-found') {
    return { status, ...(reason === undefined ? {} : { reason }) }
  }
  return {
    status,
    ...(version === undefined ? {} : { version }),
    ...(recordCount === undefined ? {} : { recordCount }),
    ...(reason === undefined ? {} : { reason }),
  }
}

/**
 * 造一个探测端口。
 *
 * `channel` 缺省 = **这台运行环境没有探测能力**（例如 Expo 侧还没接桥、或跑在 Node 单测里）：
 * 此时 `capability()` 报 `blocked`，`probe()` 返回 `capability-blocked`（**不是** `not-found`，
 * 也**不是**空库）。
 */
export const createLegacyIdbProbe = (channel?: LegacyIdbProbeChannel): LegacyIdbProbePort => {
  if (channel === undefined) {
    return {
      capability: () => ({
        status: 'blocked',
        reason: 'missing-bridge',
        detail: '旧库探测通道没接上：无法确认旧数据是否存在',
      }),
      probe: async () => ({
        status: 'capability-blocked',
        reason: 'missing-bridge:no-probe-channel',
      }),
    }
  }
  return {
    capability: () => ({ status: 'available', reason: 'supported', detail: '' }),
    probe: async (options = {}) => {
      try {
        const raw = await channel.request({
          op: 'probe-legacy-idb',
          ...(options.dbName === undefined ? {} : { dbName: options.dbName }),
        })
        return toResult(raw)
      } catch (error) {
        // 桥抛错/超时：探测**失败**。绝不在这里写 not-found —— 「看不到」不等于「没有」。
        return { status: 'probe-failed', reason: `probe-channel-failed:${reasonOf(error)}` }
      }
    },
  }
}
