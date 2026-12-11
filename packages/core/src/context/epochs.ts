/**
 * `selectEpochs`：在**当前活跃祖先链**上选出一串可挂载的压缩纪元（防串戏的唯一闸门）。
 *
 * 选片规则（方案 §6.1，逐条都必须满足，缺一条即拒）：
 *   1. `status === 'ready'` —— 已被归并取代 / 已作废的纪元不挂载；
 *   2. 作用域与会话一致（`scopeId` / `sessionId`）—— 跨账号、跨会话绝不共用；
 *   3. **算法 / 结构版本受支持**（`algorithmVersion` / `schemaVersion`，缺陷 3）——
 *      算法换版后旧的 `renderedBlock` 字节与新版不一致，继续挂载等于让上游前缀缓存逐字节崩掉；
 *      方案 §4.1 与契约注释都要求「算法升级后旧派生作废重建」；
 *   4. `coveredTurnIds` 必须是 `activeTurnIds` 的**连续片段**（逐 id 相等，不是子序列），
 *      且首尾与 `startMessageId` / `endMessageId` 自洽；
 *   5. `sha256(coveredTurnIds) === epoch.branchPathHash` —— 一条消息被编辑 / 重新生成 / 换分支，
 *      祖先链就变了，指纹对不上，旧纪元自动失效（留在表里，切回原分支时零成本复用）。
 *
 * 而且**必须连续**：链条从祖先链第 0 条开始，下一枚必须紧接上一枚的末尾。
 * 跳段（中间漏掉若干轮）一律拒绝 —— 那意味着中间那段原文既没进 Epoch 也没进原文窗口，
 * 等于静默丢掉一段历史，比「不压缩」严重得多。
 *
 * 两条记账不变量（缺陷 2 / 缺陷 4 的修法）：
 *   · **没有任何纪元能凭空消失**：`selected.length + rejected.length === input.length`，
 *     每一枚输入纪元要么被挂载，要么带着机器可读的 reason 进 `rejected`；
 *   · **区间不重叠**：按 `start` 升序逐条与当前 `cursor` 比较，落在已覆盖区间内的记 `covered`、
 *     跨过边界的记 `overlap`。旧实现只按「起点完全相同」判重叠，于是 A=[0..3]、B=[2..5] 时
 *     B 既不进 `selected` 也不进 `rejected`，调用方根本不知道有东西被丢了。
 *
 * 层级（level）语义：`level: 2` 是二级归并产物，它覆盖的区间视为**已覆盖**，
 * 被它盖住的 level-1 不得重复挂载；同起点冲突时 level-2 永远赢（它就是那些 level-1 的替代物）。
 * 本函数只做选片，不执行归并（归并请求走 `CompactionPort`，属 infrastructure 侧）。
 */

import {
  COMPACTION_ALGORITHM_VERSION,
  COMPACTION_SCHEMA_VERSION,
  type CompactionEpoch,
} from '@jingluo/contracts/context'
import type { BranchPathHasher } from './hash.js'

/** 拒绝原因（机器码，便于诊断与测试断言）。 */
export type EpochRejectReason =
  | 'status'
  | 'scope'
  | 'session'
  | 'schema-version'
  | 'algorithm-version'
  | 'boundary-mismatch'
  | 'not-contiguous'
  | 'hash-mismatch'
  | 'overlap'
  | 'covered'
  | 'gap'

export type EpochRejection = {
  readonly epochId: string
  readonly reason: EpochRejectReason
}

export type EpochSelection = {
  /** 实际可挂载的纪元（按 Segment 1 顺序，即祖先链顺序） */
  readonly selected: readonly CompactionEpoch[]
  /** 被这些纪元覆盖的 turnId（有序，等于 `activeTurnIds` 的前缀） */
  readonly coveredTurnIds: readonly string[]
  readonly rejected: readonly EpochRejection[]
}

export type SelectEpochsInput = {
  readonly epochs: readonly CompactionEpoch[]
  /** 当前活跃祖先链（`rootMessageId → selectedChildId` 走出来的有序消息 id） */
  readonly activeTurnIds: readonly string[]
  readonly hasher: BranchPathHasher
  /**
   * 当前代码支持的**结构版本**（通常传 `COMPACTION_SCHEMA_VERSION`）。
   * **必填、不设默认值**：缺省就用「当前版本」会把这道校验悄悄关掉，
   * 于是算法 / 结构换版后旧派生照旧被挂载、前缀缓存逐字节崩掉。宁可 fail-closed 报错。
   */
  readonly supportedSchemaVersion: number
  /** 当前代码支持的**算法版本**（通常传 `COMPACTION_ALGORITHM_VERSION`）。必填，理由同上。 */
  readonly supportedAlgorithmVersion: string
  readonly scopeId?: string
  readonly sessionId?: string
}

/** 通过静态校验、待落位的候选（`start` 已折算成祖先链下标）。 */
type Candidate = {
  readonly epoch: CompactionEpoch
  /** 输入顺序：`rejected` 按它输出，结果因此与入参顺序无关、可逐字断言 */
  readonly index: number
  readonly start: number
  /** 不含：覆盖 `[start, end)` 这段祖先链 */
  readonly end: number
}

/** 在祖先链里找 `covered` 的**连续**出现位置（找不到返回 -1）。 */
const findSlice = (activeTurnIds: readonly string[], covered: readonly string[]): number => {
  if (covered.length === 0 || covered.length > activeTurnIds.length) {
    return -1
  }
  const last = activeTurnIds.length - covered.length
  for (let start = 0; start <= last; start += 1) {
    let matched = true
    for (let offset = 0; offset < covered.length; offset += 1) {
      if (activeTurnIds[start + offset] !== covered[offset]) {
        matched = false
        break
      }
    }
    if (matched) {
      return start
    }
  }
  return -1
}

export const selectEpochs = (input: SelectEpochsInput): EpochSelection => {
  // 每枚输入纪元的裁决（null = 尚未裁决）。最终按输入顺序摊成 `rejected`，
  // 于是「有没有纪元凭空消失」这件事可以被 `selected.length + rejected.length` 一眼验出来。
  const reasons: (EpochRejectReason | null)[] = input.epochs.map(() => null)
  const reject = (index: number, reason: EpochRejectReason): void => {
    reasons[index] = reason
  }

  // ── 第一遍：逐条静态校验（不合格的直接裁决，不参与区间扫描）────────────────────
  const candidates: Candidate[] = []
  input.epochs.forEach((epoch, index) => {
    if (epoch.status !== 'ready') {
      return reject(index, 'status')
    }
    if (input.scopeId !== undefined && epoch.scopeId !== input.scopeId) {
      return reject(index, 'scope')
    }
    if (input.sessionId !== undefined && epoch.sessionId !== input.sessionId) {
      return reject(index, 'session')
    }
    // 缺陷 3：算法 / 结构版本必须与当前代码一致。算法换版 → renderedBlock 字节变了，
    // 旧纪元继续挂载会让请求前缀从第一块摘要起就与上一轮不同，前缀缓存全废；按方案 §4.1 作废重建。
    if (epoch.schemaVersion !== input.supportedSchemaVersion) {
      return reject(index, 'schema-version')
    }
    if (epoch.algorithmVersion !== input.supportedAlgorithmVersion) {
      return reject(index, 'algorithm-version')
    }
    // 首尾边界必须与覆盖段自洽：`startMessageId` 是 `coveredTurnIds[0]`、`endMessageId` 是最后一条。
    // 不自洽说明这枚纪元的落盘行被改过 / 拼装错误，按它算出来的覆盖区间不可信。
    const covered = epoch.coveredTurnIds
    if (
      covered.length === 0 ||
      epoch.startMessageId !== covered[0] ||
      epoch.endMessageId !== covered[covered.length - 1]
    ) {
      return reject(index, 'boundary-mismatch')
    }
    const start = findSlice(input.activeTurnIds, covered)
    if (start < 0) {
      return reject(index, 'not-contiguous')
    }
    if (input.hasher.hashTurnIds(covered) !== epoch.branchPathHash) {
      return reject(index, 'hash-mismatch')
    }
    candidates.push({ epoch, index, start, end: start + covered.length })
  })

  // 至此「每枚输入纪元恰好被裁决一次」这条不变量由三段扫描共同保证：
  // 第一遍裁决静态不合格的，第二遍裁决同起点冲突的，第三遍裁决相对链条的位置，
  // 剩下的才进 `selected` —— 没有任何路径能让一枚纪元既不挂载也不留原因。

  // ── 第二遍：同起点消歧（区间扫描只处理起点唯一的候选）─────────────────────────
  const byStart = new Map<number, Candidate[]>()
  for (const candidate of candidates) {
    const bucket = byStart.get(candidate.start)
    if (bucket === undefined) {
      byStart.set(candidate.start, [candidate])
    } else {
      bucket.push(candidate)
    }
  }

  const chain: Candidate[] = []
  for (const bucket of byStart.values()) {
    if (bucket.length === 1) {
      chain.push(bucket[0])
      continue
    }
    // 同起点冲突时 level-2 优先：它就是被这些 level-1 归并出来的替代物，
    // 让 level-1 赢会把「已归并」的历史又摊回一堆碎片块。
    const meta = bucket.filter((candidate) => candidate.epoch.level === 2)
    if (meta.length === 1) {
      chain.push(meta[0])
      for (const other of bucket) {
        if (other !== meta[0]) {
          reject(other.index, 'covered')
        }
      }
      continue
    }
    // 同起点、同层级（或两枚 level-2）：不猜哪一枚对，全部不挂载（宁可多发 token，也不过期串戏）
    for (const candidate of bucket) {
      reject(candidate.index, 'overlap')
    }
  }

  // ── 第三遍：按区间扫（缺陷 2）───────────────────────────────────────────────
  // 起点已唯一，升序逐条与 cursor 比较：正好接上就挂载；落在后面 = 跳段；落在已覆盖区间内 = 覆盖/重叠。
  chain.sort((left, right) => left.start - right.start)
  const selected: CompactionEpoch[] = []
  let cursor = 0
  for (const candidate of chain) {
    if (candidate.start < cursor) {
      // 终点也没越出已覆盖区间 → 完全被覆盖；跨过边界 → 部分重叠。
      // 两种都不挂载，但都必须留下机器可读的原因，不允许静默丢弃。
      reject(candidate.index, candidate.end <= cursor ? 'covered' : 'overlap')
      continue
    }
    if (candidate.start > cursor) {
      // 中间那段没人覆盖：它既不会进 Segment 1 也不会被这里摘掉，由热窗口照常发送
      reject(candidate.index, 'gap')
      continue
    }
    // 挂上链条：这就是它的裁决（已选中），不需要再记 reason
    selected.push(candidate.epoch)
    cursor = candidate.end
  }

  const rejected: EpochRejection[] = []
  reasons.forEach((reason, index) => {
    if (reason !== null) {
      rejected.push({ epochId: input.epochs[index].epochId, reason })
    }
  })

  return {
    selected,
    coveredTurnIds: selected.flatMap((epoch) => epoch.coveredTurnIds),
    rejected,
  }
}

/**
 * 「这枚纪元此刻真的生效吗」的**唯一判定**（契约注释指定的落点；合并自 C4 镜像的同名函数）。
 *
 * 为什么不能只看 `status`：库里躺着一枚 `ready` 的旧纪元，也可能因为**分支切换 / 算法换版**
 * 而完全不该被当成「已压缩到第 N 轮」展示 —— 界面上的折叠条会声称压了 40 轮，实际一枚都没挂。
 *
 * 语义：`status === 'ready'` ∧ 分支指纹一致 ∧ 算法 / 结构版本受支持。
 *   · `ctx.branchPathHash` 缺省时**不校验分支**：界面层手里常常没有当前分支链
 *     （分支归属由 `selectEpochs` 在装配侧判定），传了就严格比对；
 *   · 版本缺省值取契约里的**当前**版本（不是「不校验」）：旧版本纪元一律判为不生效，
 *     所以单参调用 `isEpochEffective(epoch)` 依然是 fail-closed 的。
 */
export type EpochEffectivenessContext = {
  /** 当前活跃分支路径指纹（`hasher.hashTurnIds(activeTurnIds)`）；不给则跳过分支校验 */
  readonly branchPathHash?: string
  /** 受支持的结构版本；缺省 = `COMPACTION_SCHEMA_VERSION` */
  readonly supportedSchemaVersion?: number
  /** 受支持的算法版本；缺省 = `COMPACTION_ALGORITHM_VERSION` */
  readonly supportedAlgorithmVersion?: string
}

export const isEpochEffective = (
  epoch: CompactionEpoch | null | undefined,
  ctx: EpochEffectivenessContext = {}
): boolean => {
  if (epoch === null || epoch === undefined) {
    return false
  }
  if (epoch.status !== 'ready') {
    return false
  }
  if (ctx.branchPathHash !== undefined && epoch.branchPathHash !== ctx.branchPathHash) {
    return false
  }
  const supportedSchemaVersion = ctx.supportedSchemaVersion ?? COMPACTION_SCHEMA_VERSION
  const supportedAlgorithmVersion = ctx.supportedAlgorithmVersion ?? COMPACTION_ALGORITHM_VERSION
  if (epoch.schemaVersion !== supportedSchemaVersion) {
    return false
  }
  return epoch.algorithmVersion === supportedAlgorithmVersion
}
