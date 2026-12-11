/**
 * S08：磁盘空间与文件生命周期管理 —— **操作前空间预算**（纯函数：体积来源与剩余空间全部注入）。
 *
 * 为什么需要它（审查指出的缺陷）：备份 / 导入 / 恢复 / 迁移前的空间判断此前吃的是
 * `payloadBytes: 0` —— 也就是「这次要写 0 字节」。零值过闸当然永远放行，等于根本没做预算。
 * 本文件把那个 0 换成一份**按真实数据体积算出来的明细表**：每一项都写清楚「算了几份、乘了什么」，
 * 并给出与剩余空间的**差额**，让界面能说「还差 12.4 MB」而不是「空间不足」这种没有数字的判决。
 *
 * 口径（不可退让的三条）：
 *
 * 1. **算的是「主库外的额外空间」**，按操作类型区分倍数（备份 ≠ 导入 ≠ 恢复 ≠ 迁移）：
 *    `主库大小 + 附件与素材大小 + 待创建保护点 + 恢复/导入暂存 + 撤销与工作空间 + 安全余量`。
 *    每一项的份数来自 {@link OPERATION_PROFILES}，改倍数必须改那张表并说明依据。
 * 2. **算不出来就说算不出来**：主库体积或附件体积未知（null / NaN / 负数）时，
 *    `status = 'unknown'`、`requiredBytes = null`、`deltaBytes = null`、**`allow = false`**。
 *    绝不把未知当 0 —— 那正是审查指出的那个 bug 的另一种写法。
 * 3. **「空间不足」与「无法确认」是两条互斥的结论**：前者有数字（`free < required`），
 *    后者没有数字（体积未知 / 余量未知）。两句话不能合并成「可能不足」，
 *    因为「不足」会让人去删别人的文件，「无法确认」不会。
 *
 * 去重与加密开销：
 *   · 附件原件是**内容寻址**的（`att:<sha256>`），同一份原件在多条会话里只存一次 —— 采集侧已经
 *     按 id 去重；跨代之间仍可能重复打包，所以再给一条 `dedupe-credit`（负项）让调用方注入
 *     实测的复用比例（{@link DEFAULT_DEDUPE_RATIO} 保守取 0：没有实测就**不**假设省了空间）。
 *   · 加密（AES-256-GCM 分块 + 清单 base64）会让落盘字节比明文多，
 *     按 {@link DEFAULT_ENCRYPTION_OVERHEAD_RATIO} 只对「新写出的字节」加，
 *     不加到「主库已有字节」上（那部分不重新加密）。
 */

/** 四种会额外占盘的操作。倍数各不相同（见 {@link OPERATION_PROFILES}）。 */
export type SpaceOperation = 'backup' | 'restore' | 'import' | 'migration'

/**
 * 注入的真实体积来源（字节）。
 *
 * `mainStoreBytes` = 会话 / 消息正文实际字节（主库）；
 * `assetBytes`    = 附件原件 + 用户单独素材的实际字节（**已按内容 id 去重后的和**）。
 * 字段缺失 / null / NaN / 负数一律视为「未知」，不是 0。
 */
export type DataVolume = {
  readonly mainStoreBytes?: number | null
  readonly assetBytes?: number | null
}

/** 已知体积时要求的安全余量：15%（与 `writeSpaceJudge` 同一口径，给临时文件并存 / 压缩中间态留量）。 */
export const DEFAULT_BUDGET_HEADROOM_RATIO = 0.15
/**
 * 加密开销：AES-256-GCM 每块 16 字节认证标签 + 清单 JSON 的 base64 膨胀，实测在 0.1%~1% 量级；
 * 取 2% 是**上界口径**（宁可多留一点，也不要在真机上差几 KB 中途失败）。
 */
export const DEFAULT_ENCRYPTION_OVERHEAD_RATIO = 0.02
/** 去重复用比例的保守默认值：没有实测就不假设「省了」，一律 0。 */
export const DEFAULT_DEDUPE_RATIO = 0

export type OperationProfile = {
  /** 主库在新旧位置同时存在的份数：备份 1（原地不搬）、迁移 2（源库保留 + 目标库新建）。 */
  readonly mainCopies: number
  /** 附件与素材要写出的整份副本数（迁移同样是源 + 目标两份）。 */
  readonly assetCopies: number
  /** 本次要新建的保护点份数（备份 1；恢复前安全备份 1；导入不额外建点）。 */
  readonly newPointCopies: number
  /** 暂存区份数（恢复 / 导入 / 迁移都要先落到 staging 校验，再激活）。 */
  readonly stagingCopies: number
  /** 撤销记录 / 工作空间份数（写回前像，失败要真的退回去）。 */
  readonly undoCopies: number
}

/**
 * 每个操作的份数表（**倍数的唯一真源**）。合计份数：
 *
 * | 操作 | 合计 | 为什么是这个数 |
 * |---|---|---|
 * | `backup` | 3 | 主库在、附件在、再加一份新保护点；没有暂存与撤销 |
 * | `import` | 4 | 主库 + 附件 + 暂存 + 撤销前像；导入不另建保护点 |
 * | `restore` | 5 | 主库 + 附件 + 恢复前安全备份 + 暂存 + 撤销前像 |
 * | `migration` | 7 | 源库与目标库各一份（主库 + 附件 ×2）+ 安全点 + 暂存 + 撤销 |
 *
 * 迁移最贵不是保守，而是事实：迁移期间**两份数据必须同时在盘上**（旧库在新库校验通过前不许删）。
 */
export const OPERATION_PROFILES: Readonly<Record<SpaceOperation, OperationProfile>> = Object.freeze({
  backup: { mainCopies: 1, assetCopies: 1, newPointCopies: 1, stagingCopies: 0, undoCopies: 0 },
  import: { mainCopies: 1, assetCopies: 1, newPointCopies: 0, stagingCopies: 1, undoCopies: 1 },
  restore: { mainCopies: 1, assetCopies: 1, newPointCopies: 1, stagingCopies: 1, undoCopies: 1 },
  migration: { mainCopies: 2, assetCopies: 2, newPointCopies: 1, stagingCopies: 1, undoCopies: 1 },
})

export const SPACE_OPERATIONS: readonly SpaceOperation[] = Object.freeze([
  'backup',
  'restore',
  'import',
  'migration',
])

const isOperation = (value: unknown): value is SpaceOperation =>
  value === 'backup' || value === 'restore' || value === 'import' || value === 'migration'

/** 操作合计份数（不含安全余量）：备份 3 / 导入 4 / 恢复 5 / 迁移 7。 */
export const operationCopies = (operation: SpaceOperation): number => {
  const profile = OPERATION_PROFILES[isOperation(operation) ? operation : 'backup']
  return (
    profile.mainCopies + profile.assetCopies + profile.newPointCopies + profile.stagingCopies + profile.undoCopies
  )
}

export type SpaceBudgetLineId =
  | 'main-store'
  | 'assets'
  | 'dedupe-credit'
  | 'new-points'
  | 'staging'
  | 'undo-workspace'
  | 'encryption'
  | 'headroom'

/** 一项明细：`bytes` 为 null = 这一项算不出来（该行参与 `unknownParts`）。 */
export type SpaceBudgetLine = {
  readonly id: SpaceBudgetLineId
  readonly bytes: number | null
  /** 这一项乘了几份（去重抵扣与安全余量为 0；加密开销为比例）。 */
  readonly copies: number
  /** 给人看的说明（含数字口径），直接可进日志与诊断。 */
  readonly note: string
}

export type SpaceBudgetStatus =
  /** 剩余空间 ≥ 需要（含安全余量） */
  | 'sufficient'
  /** 够写但低于安全余量：放行，警告 */
  | 'low-headroom'
  /** 剩余空间连「不带余量」的需要都不够：**有数字的**结论 */
  | 'insufficient'
  /** 体积或余量未知：**没有数字的**结论（拒绝高风险操作，但绝不说「不足」） */
  | 'unknown'

export type SpaceBudget = {
  readonly operation: SpaceOperation
  readonly status: SpaceBudgetStatus
  /** 是否有确定结论（`unknown` 为 false：结论是「不知道」）。 */
  readonly conclusive: boolean
  /** 是否放行：`sufficient` / `low-headroom` 才 true；`insufficient` 与 `unknown` 都是 false。 */
  readonly allow: boolean
  readonly lines: readonly SpaceBudgetLine[]
  readonly mainStoreBytes: number | null
  readonly assetBytes: number | null
  /** 本次操作涉及的真实数据体积（主库 + 附件）；任一未知则 null。 */
  readonly payloadBytes: number | null
  /** 需要的总空间（含安全余量）；任一未知则 null。 */
  readonly requiredBytes: number | null
  readonly freeBytes: number | null
  /** 差额 = `freeBytes − requiredBytes`（负数 = 还差多少）；任一未知则 null。 */
  readonly deltaBytes: number | null
  /** 操作合计份数（不含安全余量），备份 3 / 导入 4 / 恢复 5 / 迁移 7。 */
  readonly operationMultiplier: number
  /** 未知项列表：`main-store` / `assets` / `free-bytes`（空数组 = 没缺项）。 */
  readonly unknownParts: readonly string[]
}

export type SpaceBudgetInput = {
  readonly operation?: SpaceOperation | string | null
  readonly volume?: DataVolume | null
  /** 原生剩余空间；未知传 null（**不要**传 quota）。 */
  readonly freeBytes?: number | null
  /** 去重复用比例（0~1）；缺省 {@link DEFAULT_DEDUPE_RATIO}，非法值回落默认。 */
  readonly dedupeRatio?: number | null
  /** 本次写出的字节是否加密（决定是否加 {@link DEFAULT_ENCRYPTION_OVERHEAD_RATIO}）。 */
  readonly encrypted?: boolean | null
  /** 加密开销比例；缺省 {@link DEFAULT_ENCRYPTION_OVERHEAD_RATIO}。 */
  readonly encryptionOverheadRatio?: number | null
  /** 安全余量比例；缺省 {@link DEFAULT_BUDGET_HEADROOM_RATIO}。 */
  readonly headroomRatio?: number | null
}

const usableBytes = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

const usableRatio = (value: unknown, fallback: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fallback
  }
  return value > 1 ? 1 : value
}

const ceilBytes = (value: number): number => Math.ceil(value)

/**
 * 操作前空间预算。**总函数**（任何输入都有结果，不抛错）。
 *
 * 判定表：
 * ```
 * 体积未知（main / assets 任一 null） ─→ unknown（allow:false，unknownParts 列出缺哪项）
 * 余量未知（freeBytes null）          ─→ unknown（allow:false，unknownParts: ['free-bytes']）
 * free ≥ required                     ─→ sufficient
 * free ≥ subtotal（不含余量）         ─→ low-headroom（放行 + 警告）
 * free <  subtotal                    ─→ insufficient（有数字的「不足」）
 * ```
 */
export const planSpaceBudget = (input: SpaceBudgetInput): SpaceBudget => {
  const operation: SpaceOperation = isOperation(input?.operation)
    ? (input.operation as SpaceOperation)
    : 'backup'
  const profile = OPERATION_PROFILES[operation]
  const dedupeRatio = usableRatio(input?.dedupeRatio, DEFAULT_DEDUPE_RATIO)
  const headroomRatio = usableRatio(input?.headroomRatio, DEFAULT_BUDGET_HEADROOM_RATIO)
  const encryptionRatio = usableRatio(input?.encryptionOverheadRatio, DEFAULT_ENCRYPTION_OVERHEAD_RATIO)
  const encrypted = input?.encrypted === true

  const rawMain = input?.volume?.mainStoreBytes
  const rawAssets = input?.volume?.assetBytes
  const mainStoreBytes = usableBytes(rawMain) ? rawMain : null
  const assetBytes = usableBytes(rawAssets) ? rawAssets : null
  const freeBytes = usableBytes(input?.freeBytes) ? (input.freeBytes as number) : null

  const unknownParts: string[] = []
  if (mainStoreBytes === null) {
    unknownParts.push('main-store')
  }
  if (assetBytes === null) {
    unknownParts.push('assets')
  }

  // 体积未知：所有依赖体积的行都只能是 null —— 不拿 0 顶替。
  const known = mainStoreBytes !== null && assetBytes !== null
  const dedupedAsset = known ? (assetBytes as number) * (1 - dedupeRatio) : null
  const payloadBytes = known ? (mainStoreBytes as number) + (dedupedAsset as number) : null

  const mainLine = known ? ceilBytes((mainStoreBytes as number) * profile.mainCopies) : null
  const assetLine = known ? ceilBytes((assetBytes as number) * profile.assetCopies) : null
  // 注意 `-0`：抵扣为 0 时 `-Math.ceil(0)` 会得到 -0（`Object.is(-0, 0)` 为 false），
  // 用例按严格相等断言 0，所以这里把 -0 归一成 0，别让一个符号坑了明细表。
  const dedupeRaw = known ? -ceilBytes((assetBytes as number) * dedupeRatio * profile.assetCopies) : null
  const dedupeCredit = dedupeRaw === 0 ? 0 : dedupeRaw
  const pointPayload = payloadBytes
  const newPointsLine =
    known && pointPayload !== null ? ceilBytes(pointPayload * profile.newPointCopies) : null
  const stagingLine =
    known && pointPayload !== null ? ceilBytes(pointPayload * profile.stagingCopies) : null
  const undoLine = known && pointPayload !== null ? ceilBytes(pointPayload * profile.undoCopies) : null
  const encryptionLine =
    encrypted && newPointsLine !== null && stagingLine !== null
      ? ceilBytes((newPointsLine + stagingLine) * encryptionRatio)
      : known
        ? 0
        : null

  const parts = [mainLine, assetLine, dedupeCredit, newPointsLine, stagingLine, undoLine, encryptionLine]
  const subtotal = parts.every((value) => value !== null)
    ? parts.reduce<number>((sum, value) => sum + (value as number), 0)
    : null
  const headroomLine = subtotal === null ? null : ceilBytes(subtotal * headroomRatio)
  const requiredBytes = subtotal === null || headroomLine === null ? null : subtotal + headroomLine

  if (freeBytes === null) {
    unknownParts.push('free-bytes')
  }

  const lines: SpaceBudgetLine[] = [
    {
      id: 'main-store',
      bytes: mainLine,
      copies: profile.mainCopies,
      note: `主库（会话/消息）${String(profile.mainCopies)} 份`,
    },
    {
      id: 'assets',
      bytes: assetLine,
      copies: profile.assetCopies,
      note: `附件与素材${String(profile.assetCopies)} 份（内容寻址，采集侧已按 id 去重）`,
    },
    {
      id: 'dedupe-credit',
      bytes: dedupeCredit,
      copies: 0,
      note: `跨代复用抵扣（比例 ${String(Math.round(dedupeRatio * 100))}%，没有实测就是 0）`,
    },
    {
      id: 'new-points',
      bytes: newPointsLine,
      copies: profile.newPointCopies,
      note: `待创建保护点${String(profile.newPointCopies)} 份`,
    },
    {
      id: 'staging',
      bytes: stagingLine,
      copies: profile.stagingCopies,
      note: `恢复/导入/迁移暂存${String(profile.stagingCopies)} 份`,
    },
    {
      id: 'undo-workspace',
      bytes: undoLine,
      copies: profile.undoCopies,
      note: `撤销与工作空间${String(profile.undoCopies)} 份（写回前像）`,
    },
    {
      id: 'encryption',
      bytes: encryptionLine,
      copies: 0,
      note: encrypted
        ? `加密开销（${String(Math.round(encryptionRatio * 100))}%，只加在新写出的字节上）`
        : '加密开销（本次不加密：0）',
    },
    {
      id: 'headroom',
      bytes: headroomLine,
      copies: 0,
      note: `安全余量（${String(Math.round(headroomRatio * 100))}%）`,
    },
  ]

  const operationMultiplier = operationCopies(operation)

  if (requiredBytes === null || freeBytes === null) {
    return {
      operation,
      status: 'unknown',
      conclusive: false,
      // 无法确认也**拒绝**高风险操作：宁可让用户先去确认余量，也不拿猜测当放行。
      allow: false,
      lines,
      mainStoreBytes,
      assetBytes,
      payloadBytes,
      requiredBytes,
      freeBytes,
      deltaBytes: null,
      operationMultiplier,
      unknownParts,
    }
  }

  const deltaBytes = freeBytes - requiredBytes
  if (subtotal !== null && freeBytes >= requiredBytes) {
    return {
      operation,
      status: 'sufficient',
      conclusive: true,
      allow: true,
      lines,
      mainStoreBytes,
      assetBytes,
      payloadBytes,
      requiredBytes,
      freeBytes,
      deltaBytes,
      operationMultiplier,
      unknownParts,
    }
  }
  if (subtotal !== null && freeBytes >= subtotal) {
    return {
      operation,
      status: 'low-headroom',
      conclusive: true,
      allow: true,
      lines,
      mainStoreBytes,
      assetBytes,
      payloadBytes,
      requiredBytes,
      freeBytes,
      deltaBytes,
      operationMultiplier,
      unknownParts,
    }
  }
  return {
    operation,
    status: 'insufficient',
    conclusive: true,
    allow: false,
    lines,
    mainStoreBytes,
    assetBytes,
    payloadBytes,
    requiredBytes,
    freeBytes,
    deltaBytes,
    operationMultiplier,
    unknownParts,
  }
}

/** 阻断 = `insufficient`（有数字）或 `unknown`（没数字）；两者都不能被调用方忽略。 */
export const isBudgetBlocked = (budget: SpaceBudget): boolean =>
  budget.status === 'insufficient' || budget.status === 'unknown'

/** 预算被阻断时的错误：带 status，调用方无法把「无法确认」误当「空间不足」。 */
export class SpaceBudgetBlockedError extends Error {
  readonly status: SpaceBudgetStatus
  readonly operation: SpaceOperation
  readonly requiredBytes: number | null
  readonly freeBytes: number | null
  readonly unknownParts: readonly string[]

  constructor(budget: SpaceBudget) {
    super(
      budget.status === 'insufficient'
        ? `空间不足：${budget.operation} 需要 ${String(budget.requiredBytes)} 字节，只剩 ${String(
            budget.freeBytes,
          )} 字节（差额 ${String(budget.deltaBytes)}）`
        : `无法确认空间是否足够：${budget.operation} 的未知项 = ${budget.unknownParts.join(' / ')}`
    )
    this.name = 'SpaceBudgetBlockedError'
    this.status = budget.status
    this.operation = budget.operation
    this.requiredBytes = budget.requiredBytes
    this.freeBytes = budget.freeBytes
    this.unknownParts = budget.unknownParts
  }
}

/** 「先判预算再干活」的机械版：阻断就抛，放行就原样返回。 */
export const assertSpaceBudgetAllows = (budget: SpaceBudget): SpaceBudget => {
  if (isBudgetBlocked(budget)) {
    throw new SpaceBudgetBlockedError(budget)
  }
  return budget
}
