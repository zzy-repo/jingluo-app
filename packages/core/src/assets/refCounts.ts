/**
 * 引用计数的纯逻辑（无 IO、无时钟）：附件「还有没有人用」只有这一处判定。
 *
 * 为什么单独成文件而不是散在 add/release 里：跨分支安全是这条链路最容易写错的性质，
 * 它必须能被穷举测试（同一消息属于多个分支、同父兄弟子树共享祖先、整会话删除）。纯函数
 * 让这些情形不需要任何存储即可断言。
 *
 * 口径（也是跨分支安全的定义）：
 *   - 计数单位是 (sessionId, messageId)，**不是分支路径**。一条消息在消息树里只有一个位置，
 *     但它可以被多条从根到叶的路径经过（每个子分支都共享它）；若按分支路径计数，
 *     用户切换 / 删除一个分支就会把仍在别的分支上使用的原件删掉。
 *   - 因此「删除一个分支」只能缩减到「树里仍然存在的消息」这一层，永远缩不到 0 以下。
 */

import type { AttachmentRef } from './types.js'

/** 附件 id → 引用列表（按 (sessionId, messageId) 去重并稳定排序）。 */
export type RefState = ReadonlyMap<string, readonly AttachmentRef[]>

export const EMPTY_REF_STATE: RefState = new Map<string, readonly AttachmentRef[]>()

/** 引用坐标的唯一键；用 \u0000 分隔，避免 id 里出现分隔符时拼接歧义。 */
export const refKey = (ref: AttachmentRef): string => `${ref.sessionId}\u0000${ref.messageId}`

const compareRefs = (a: AttachmentRef, b: AttachmentRef): number => {
  if (a.sessionId !== b.sessionId) {
    return a.sessionId < b.sessionId ? -1 : 1
  }
  if (a.messageId !== b.messageId) {
    return a.messageId < b.messageId ? -1 : 1
  }
  return 0
}

/** 规范化：去重 + 稳定排序。为什么排序：引用表要能逐字节比较（导入前后 / 测试断言）。 */
const normalize = (refs: readonly AttachmentRef[]): readonly AttachmentRef[] => {
  const seen = new Set<string>()
  const unique: AttachmentRef[] = []
  for (const ref of refs) {
    const key = refKey(ref)
    if (!seen.has(key)) {
      seen.add(key)
      unique.push(ref)
    }
  }
  return unique.sort(compareRefs)
}

/** 从扁平引用列表构造状态。 */
export const fromRefs = (refs: readonly AttachmentRef[]): RefState => {
  const grouped = new Map<string, AttachmentRef[]>()
  for (const ref of refs) {
    const list = grouped.get(ref.attachmentId)
    if (list === undefined) {
      grouped.set(ref.attachmentId, [ref])
    } else {
      list.push(ref)
    }
  }
  const state = new Map<string, readonly AttachmentRef[]>()
  for (const [attachmentId, list] of grouped) {
    state.set(attachmentId, normalize(list))
  }
  return state
}

/** 状态摊平回引用列表（稳定顺序：先附件 id，再引用坐标）。 */
export const toRefs = (state: RefState): readonly AttachmentRef[] => {
  const ids = [...state.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const out: AttachmentRef[] = []
  for (const id of ids) {
    out.push(...(state.get(id) ?? []))
  }
  return out
}

const setEntry = (state: RefState, attachmentId: string, refs: readonly AttachmentRef[]): RefState => {
  const next = new Map(state)
  const normalized = normalize(refs)
  if (normalized.length === 0) {
    // 计数归零就把键删掉：留下空数组会让「这条附件还有人用吗」出现第三种状态
    next.delete(attachmentId)
    return next
  }
  next.set(attachmentId, normalized)
  return next
}

/** 新增引用（幂等：同一 (附件, 会话, 消息) 重复登记不涨计数）。 */
export const addRefs = (state: RefState, refs: readonly AttachmentRef[]): RefState => {
  let next = state
  const grouped = fromRefs(refs)
  for (const [attachmentId, list] of grouped) {
    next = setEntry(next, attachmentId, [...(next.get(attachmentId) ?? []), ...list])
  }
  return next
}

/** 删除指定引用（幂等）。 */
export const removeRefs = (state: RefState, refs: readonly AttachmentRef[]): RefState => {
  let next = state
  const grouped = fromRefs(refs)
  for (const [attachmentId, list] of grouped) {
    const drop = new Set(list.map(refKey))
    const kept = (next.get(attachmentId) ?? []).filter((ref) => !drop.has(refKey(ref)))
    next = setEntry(next, attachmentId, kept)
  }
  return next
}

/** 删除一条消息的全部引用（编辑 / 重新生成会替换消息正文与附件）。 */
export const removeMessageRefs = (state: RefState, sessionId: string, messageId: string): RefState => {
  const refs: AttachmentRef[] = []
  for (const list of state.values()) {
    for (const ref of list) {
      if (ref.sessionId === sessionId && ref.messageId === messageId) {
        refs.push(ref)
      }
    }
  }
  return removeRefs(state, refs)
}

/** 删除整个会话的引用（删会话必须一次算清，不能依赖逐条删除的顺序）。 */
export const removeSessionRefs = (state: RefState, sessionId: string): RefState => {
  const refs: AttachmentRef[] = []
  for (const list of state.values()) {
    for (const ref of list) {
      if (ref.sessionId === sessionId) {
        refs.push(ref)
      }
    }
  }
  return removeRefs(state, refs)
}

export const countRefs = (state: RefState, attachmentId: string): number => state.get(attachmentId)?.length ?? 0

export const refsOf = (state: RefState, attachmentId: string): readonly AttachmentRef[] => state.get(attachmentId) ?? []

/** 状态里出现过的附件 id（稳定顺序）。 */
export const attachmentIds = (state: RefState): readonly string[] =>
  [...state.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

/**
 * 两次状态之间的差异：新增 / 移除的引用，以及「计数从 >0 变成 0」的附件（可回收）。
 * release 只按这个差集动手，避免「先读一遍再猜一遍」。
 */
export type RefDiff = {
  added: readonly AttachmentRef[]
  removed: readonly AttachmentRef[]
  /** 计数降到 0 的附件 id（稳定顺序） */
  drained: readonly string[]
  /** 计数已经为 0 但仍然有字节的附件由存储层负责，这里只报出「降为 0」 */
}

export const diffRefs = (before: RefState, after: RefState): RefDiff => {
  const beforeKeys = new Set(toRefs(before).map((ref) => `${ref.attachmentId}\u0000${refKey(ref)}`))
  const afterKeys = new Set(toRefs(after).map((ref) => `${ref.attachmentId}\u0000${refKey(ref)}`))
  const added: AttachmentRef[] = []
  const removed: AttachmentRef[] = []
  for (const ref of toRefs(after)) {
    if (!beforeKeys.has(`${ref.attachmentId}\u0000${refKey(ref)}`)) {
      added.push(ref)
    }
  }
  for (const ref of toRefs(before)) {
    if (!afterKeys.has(`${ref.attachmentId}\u0000${refKey(ref)}`)) {
      removed.push(ref)
    }
  }
  const drained: string[] = []
  for (const id of attachmentIds(before)) {
    if (countRefs(before, id) > 0 && countRefs(after, id) === 0) {
      drained.push(id)
    }
  }
  return { added, removed, drained }
}

/** 不变量：状态里不得留下计数为 0 的条目（否则 GC 判定会被空数组骗过）。 */
export const assertRefInvariants = (state: RefState): void => {
  for (const [attachmentId, refs] of state) {
    if (refs.length === 0) {
      throw new Error(`ref state must not keep empty entries (${attachmentId})`)
    }
    const keys = new Set(refs.map(refKey))
    if (keys.size !== refs.length) {
      throw new Error(`ref state must not keep duplicate references (${attachmentId})`)
    }
  }
}
