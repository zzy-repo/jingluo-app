/**
 * 分支路径哈希（`BranchPathHasher`）：把「这条 Epoch 覆盖了分支祖先链的哪一段」压成一个指纹。
 *
 * 为什么必须有它：一条压缩摘要只有绑定到**具体的消息路径**才安全。用户在分支 A 上冻结了
 * 「第 1..40 轮」的摘要，之后切到分支 B（或编辑第 20 轮重新生成）—— 祖先链变了，
 * `sha256(coveredTurnIds)` 立刻不等于旧 Epoch 记下的 `branchPathHash`，旧 Epoch 自动不被挂载。
 * 没有这层校验，分支 A 的剧情摘要会被塞进分支 B，就是「串戏」。
 *
 * 算法本身**不在这里实现**：本包零平台依赖（不能 import node 内置，也摸不到 WebCrypto），
 * 标准 SHA-256 由调用方注入 —— 生产用 `@jingluo/infrastructure/crypto/sha256` 的 `sha256Hex`，
 * 测试用 `node:crypto`。内核只负责「拼接口径」这一件必须全仓一致的事。
 */

import { BRANCH_PATH_TURN_SEPARATOR } from '@jingluo/contracts/context'

/** 摘要函数端口：输入要哈希的文本，输出十六进制摘要（小写）。**必须**是同步纯函数。 */
export type ContextHashFn = (text: string) => string

/** 分支路径哈希器：`pathText` 暴露拼接口径，便于日志 / 诊断时复现指纹。 */
export type BranchPathHasher = {
  /** 拼接口径：`turnIds.join(BRANCH_PATH_TURN_SEPARATOR)`（NUL 分隔，保证拼接是单射） */
  pathText(turnIds: readonly string[]): string
  /** 指纹：`sha256(pathText(turnIds))` */
  hashTurnIds(turnIds: readonly string[]): string
}

/**
 * 拼接口径的**唯一实现**：谁想自己 join 一遍就会和这里漂移，所以只导出这一个函数，
 * 其余地方一律经 `createBranchPathHasher` 取。
 */
export const branchPathText = (turnIds: readonly string[]): string =>
  turnIds.join(BRANCH_PATH_TURN_SEPARATOR)

export const createBranchPathHasher = (hash: ContextHashFn): BranchPathHasher => ({
  pathText: branchPathText,
  hashTurnIds: (turnIds) => hash(branchPathText(turnIds)),
})
