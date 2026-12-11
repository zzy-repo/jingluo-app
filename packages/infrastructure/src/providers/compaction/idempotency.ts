/**
 * 幂等键派生（C3）：服务端在 24h 窗口内靠它「同一分段只扣一次费」。
 *
 * 职责与边界：
 *   · 只做「确定性哈希派生」，不判断「这个分段压过没有」（去重在装配层 `compactionDeps.ts` 的
 *     `completedByKey` / `pending` 两张表里），也不管服务端窗口多长；
 *   · 拼接口径由契约规定（`CompactionExecuteInput.idempotencyKey` 的注释），本文件是它的**唯一实现**：
 *     `sha256(scopeId + sessionId + branchPathHash + algorithmVersion)`，分隔符用 NUL（标识符不含控制字符，
 *     只有 NUL 能保证拼接是单射）。换算法 = 换键，旧算法的 24h 幂等窗口不会串到新算法上。
 *
 * 为什么哈希留在 infrastructure 而不是契约：契约是纯形状 + 协议常量，零 import（连 `TextEncoder` 都不碰）。
 */
import { sha256Hex } from '../../crypto/sha256.js'

/** 拼接分隔符：与 `BRANCH_PATH_TURN_SEPARATOR` 同口径（NUL），换它 = 全库幂等键失配 */
const KEY_SEPARATOR = '\u0000'

/** 幂等键 = `sha256(scopeId + sessionId + branchPathHash + algorithmVersion)`，64 位小写十六进制 */
export const computeCompactionIdempotencyKey = (input: {
  readonly scopeId: string
  readonly sessionId: string
  readonly branchPathHash: string
  readonly algorithmVersion: string
}): string =>
  sha256Hex(
    new TextEncoder().encode(
      [input.scopeId, input.sessionId, input.branchPathHash, input.algorithmVersion].join(KEY_SEPARATOR)
    )
  )

/**
 * 413 二分时**半段**的幂等键。
 *
 * 为什么必须与整段不同：服务端按整段键命中去重，第二半若沿用整段键就会拿回第一半的结果 ——
 * 摘要凭空少一半，而且看不出来。为什么必须确定性：同一半段重试要拿到逐字节相同的键，
 * 否则重试就会被二次扣费。所以由「整段键 + 半段序号 + 半段成员」确定性派生。
 */
export const computeBisectionIdempotencyKey = (input: {
  readonly baseKey: string
  readonly sliceIndex: number
  readonly turnIds: readonly string[]
}): string =>
  sha256Hex(
    new TextEncoder().encode(
      [input.baseKey, `slice-${input.sliceIndex}`, input.turnIds.join(',')].join(KEY_SEPARATOR)
    )
  )
