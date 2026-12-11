/**
 * W13-07 / 子项 B：写盘空间分级预判（纯函数：只吃数字，不查任何 API）。
 *
 * 上游 #1002 / #1003 的口径，以及三条「不许撒谎」的硬约束：
 *
 * 1. **以原生 `freeBytes` 为准**（经端口注入）。`navigator.storage.estimate()` 返回的是
 *    **quota**（本站点被允许用多少），不是**设备的剩余空间**：一个 8 GB 的配额可以在只剩
 *    200 MB 的磁盘上原样返回。用它来判「够不够写」会得到「空间充足」的假绿灯 —— 用户看到
 *    「已备份」，文件其实是 0 字节。所以本函数只接受一个数字，绝不自己去问浏览器。
 * 2. **空间未知时不谎报「空间不足」**：查不到空间有两种情况，必须分开说 ——
 *       · 小负载 → **放行**（为了一点点数据把用户堵死，代价远大于一次可重试的写失败）；
 *       · 超大负载 → **阻断**，但文案必须是「**无法确认**空间是否足够」，不是「空间不足」。
 *         后者是拿猜测当事实：我们根本不知道还剩多少。
 * 3. **先判空间再落盘**：URL 导入 / 附件落盘这类操作必须先过这道闸。判定结果可以被
 *    忽略，所以另给 {@link assertWriteSpaceAllows} —— 调用方要么用返回值分支，要么调它就抛，
 *    没有「拿到 block 还继续写」的中间态。
 *
 * 阈值为什么是这几个数字（改动必须改这里并说明依据）：
 *
 * · `UNKNOWN_SPACE_SMALL_PAYLOAD_MAX_BYTES = 8 MiB`
 *   这是「空间查不到也敢写」的上限。取 8 MiB 的依据：本仓单条会话正文 / 一页附件 /
 *   一份设置快照的量级都在 KB 到几 MB；8 MiB 以内的一次写入，即使设备只剩几十 MB 也能过，
 *   而把这一档堵死会让「存一条笔记」在拿不到 freeBytes 的宿主上永久失败（#1003 报的就是它）。
 *   再往上（一次导入一份历史归档可能到几十上百 MB）就不该赌了。
 *
 * · `DEFAULT_HEADROOM_RATIO = 0.15`
 *   已知剩余空间时，要求「写入量 × 1.15」都放得下才算干净放行。15% 是给写盘过程中的
 *   额外开销留的余量：ZIP 压缩中间态、临时文件与最终文件同时存在的那一段（本适配器就是
 *   `x.tmp` + `x` 并存）、以及同一时刻别的进程在吃盘。差一点（够写但不足 15%）不是失败 ——
 *   那会变成「明明写得下却不让写」，所以给 `allow-with-warning`：放行，但把「余量不足、
 *   可能中途失败」讲清楚。
 */

/** 未知空间下仍敢放行的负载上限：8 MiB（依据见文件头）。 */
export const UNKNOWN_SPACE_SMALL_PAYLOAD_MAX_BYTES = 8 * 1024 * 1024
/** 已知空间时要求的余量比例：15%（依据见文件头）。 */
export const DEFAULT_HEADROOM_RATIO = 0.15

const BYTES_PER_MIB = 1024 * 1024

/**
 * 字节数 → 给人看的短串 —— **注入端口**（Phase 4）。
 *
 * 分档规则（含 GB 档、KB 档写 `KiB`）原住在 `src/utils/formatBytes.ts`，那是应用层文件，
 * core 不得反向依赖，也不许在这里复制第二份分档规则。所以判定函数把格式化器当参数收：
 * 生产装配（`src/features/data-protection/writeSpaceJudge.ts` 门面）注入真实实现；
 * 不注入时用下面这个**只加单位、不做换算**的兜底 —— 文案会难看，但绝不编造一个错误的数字。
 */
export type ByteSizeFormatter = (bytes: number) => string

/** 未注入时的兜底：原样数字 + 「字节」，不做 1024 换算（算错比难看更糟）。 */
const rawByteFormatter: ByteSizeFormatter = (bytes) => `${String(bytes)} 字节`

export type WriteSpaceKind = 'allow' | 'allow-with-warning' | 'block-insufficient' | 'block-unknown-large'

export type WriteSpaceVerdict = {
  readonly kind: WriteSpaceKind
  /** 给人看的说明；`allow` 且空间已知时为 undefined（没什么可说的就别打扰）。 */
  readonly message?: string
  /** 注入的剩余空间；未知（null / NaN / 负数 / 未提供）时为 null。 */
  readonly freeBytes: number | null
  /** 本次要写的字节数；输入非法时为 null。 */
  readonly payloadBytes: number | null
  /** 需要的总空间（含余量）；空间已知且负载合法时才有值。 */
  readonly requiredBytes: number | null
}

export type WriteSpaceInput = {
  /** 原生剩余字节数。未知就传 `null` / `undefined`（**不要**传 `navigator.storage.estimate()` 的 quota）。 */
  readonly freeBytes?: number | null
  /** 这次要写的负载字节数。 */
  readonly payloadBytes?: number | null
  /** 余量比例，缺省 {@link DEFAULT_HEADROOM_RATIO}；负数 / NaN 回落默认值。 */
  readonly headroomRatio?: number | null
}

const isUsableFree = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

const isUsablePayload = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

const normalizeRatio = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return DEFAULT_HEADROOM_RATIO
  }
  return value
}

/**
 * 写盘空间预判。**总函数**（任何输入都有结果，不抛错），返回值只有四种 kind：
 *
 * ```
 * 空间已知 ─ free >= payload×(1+余量) ─→ allow                 （干净放行）
 *          ├ free >= payload          ─→ allow-with-warning    （写得下，但余量不足）
 *          └ free <  payload          ─→ block-insufficient    （真的不够：文案说「空间不足」）
 * 空间未知 ─ payload <= 8 MiB         ─→ allow                 （小负载放行，不堵死用户）
 *          └ payload >  8 MiB         ─→ block-unknown-large   （文案说「无法确认」，不说「不足」）
 * ```
 */
export const judgeWriteSpace = (
  input: WriteSpaceInput,
  formatBytes: ByteSizeFormatter = rawByteFormatter
): WriteSpaceVerdict => {
  const rawFree = input?.freeBytes
  const rawPayload = input?.payloadBytes
  const freeBytes = isUsableFree(rawFree) ? rawFree : null
  const payloadBytes = isUsablePayload(rawPayload) ? rawPayload : null
  const ratio = normalizeRatio(input?.headroomRatio)

  // 负载大小本身是脏值：连「要写多少」都不知道，任何「够 / 不够」的结论都是编的。
  if (payloadBytes === null) {
    return {
      kind: 'block-unknown-large',
      message: '无法确认空间是否足够：这次写入的字节数没有算出来（负载大小未知），不冒然落盘。',
      freeBytes,
      payloadBytes: null,
      requiredBytes: null,
    }
  }

  if (freeBytes === null) {
    if (payloadBytes <= UNKNOWN_SPACE_SMALL_PAYLOAD_MAX_BYTES) {
      return {
        kind: 'allow',
        message: `系统没有返回剩余空间信息；本次写入 ${formatBytes(payloadBytes)}（低于 ${
          UNKNOWN_SPACE_SMALL_PAYLOAD_MAX_BYTES / BYTES_PER_MIB
        } MB 的安全放行阈值），照常写入。`,
        freeBytes: null,
        payloadBytes,
        requiredBytes: null,
      }
    }
    return {
      kind: 'block-unknown-large',
      message:
        `无法确认空间是否足够：系统没有返回剩余空间信息，而这次要写入 ${formatBytes(payloadBytes)}` +
        `（超过 ${UNKNOWN_SPACE_SMALL_PAYLOAD_MAX_BYTES / BYTES_PER_MIB} MB 的安全放行阈值）。` +
        '请先在系统设置里确认设备余量，或改用更小的导入包后重试。',
      freeBytes: null,
      payloadBytes,
      requiredBytes: null,
    }
  }

  const requiredBytes = Math.ceil(payloadBytes * (1 + ratio))
  if (freeBytes >= requiredBytes) {
    return { kind: 'allow', freeBytes, payloadBytes, requiredBytes }
  }
  if (freeBytes >= payloadBytes) {
    return {
      kind: 'allow-with-warning',
      message:
        `剩余空间 ${formatBytes(freeBytes)} 够写下 ${formatBytes(payloadBytes)}，` +
        `但低于 ${Math.round(ratio * 100)}% 的安全余量（建议 ${formatBytes(requiredBytes)}）。` +
        '写入过程中若其它程序占用空间，可能会中途失败，请稍后再确认备份是否完整。',
      freeBytes,
      payloadBytes,
      requiredBytes,
    }
  }
  return {
    kind: 'block-insufficient',
    message:
      `空间不足：本次需要 ${formatBytes(payloadBytes)}，设备只剩 ${formatBytes(freeBytes)}。` +
      '请先清理出空间（或换一个小一点的导入包）再试。',
    freeBytes,
    payloadBytes,
    requiredBytes,
  }
}

/** 阻断类失败：带 kind 与文案，调用方只能 catch，不能拿返回值当成功继续写。 */
export class WriteSpaceBlockedError extends Error {
  readonly kind: WriteSpaceKind
  readonly freeBytes: number | null
  readonly payloadBytes: number | null

  constructor(verdict: WriteSpaceVerdict) {
    super(verdict.message ?? '写盘空间预判未通过')
    this.name = 'WriteSpaceBlockedError'
    this.kind = verdict.kind
    this.freeBytes = verdict.freeBytes
    this.payloadBytes = verdict.payloadBytes
  }
}

export const isWriteBlocked = (verdict: WriteSpaceVerdict): boolean =>
  verdict.kind === 'block-insufficient' || verdict.kind === 'block-unknown-large'

/**
 * 「先判空间再落盘」的机械版：阻断就抛，放行就原样返回。
 * 给 URL 导入 / 附件落盘这类**不能漏**的入口用 —— 判定结果可以被 `void` 掉，
 * 抛错不会。
 */
export const assertWriteSpaceAllows = (verdict: WriteSpaceVerdict): WriteSpaceVerdict => {
  if (isWriteBlocked(verdict)) {
    throw new WriteSpaceBlockedError(verdict)
  }
  return verdict
}
