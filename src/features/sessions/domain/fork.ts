/**
 * 会话级分支（fork）的纯规则。**只读源会话、只产出新对象**（复制不是移动）。
 *
 * 两种「分支」不要混：
 * 1. **消息级分支**（`src/services/chat/pureMessages.ts` 的 `parentId` / `selectedChildId`，界面上的
 *    `BranchSwitcher`）= 同一条会话里多条回答版本，消息 id 与存储行都属于同一条会话。
 * 2. **会话级分支**（本文件）= **新建一条 Session**：新 id、自己的标题、自己的消息列表与删除生命周期；
 *    只在 `branchOf` 里记下「我从哪条会话的哪条消息处来」。删父会话不会带走子会话的消息，
 *    改父标题也不会改子标题 —— 因为没有任何字段是共享的。
 *
 * 三条不变量：
 * 1. **复制不是移动**：本文件不写、不改、不删 `source` 的任何一个字节，返回值全部是新对象。
 * 2. **不带入分叉点之后的任何消息**：`branchPointOf` 给出 `kept`（带入 N 条）与 `dropped`
 *    （分叉点之后 M 条不带入），`M` 就是确认弹层里「之后的 M 条不会带入」那个数。
 *    完整分支（不指定 `atMessageId`）时 `dropped` 恒为 0。
 * 3. **附件按引用共享**：消息上的附件条目（图片原件 id、文档附件 `att-…` id）原样带过去，
 *    **不复制本体**（本体在 F08 的附件表里）。原件不在本机不是错误，由
 *    `unavailableAttachmentIds` 判出来交给界面降级成「附件不可用」。
 *
 * 本文件保持可被裸 Node 加载：不 import 存储 / DOM / i18n，不读真实时间与随机源
 * （时间与 id 都从参数来），因此分支结果可以被逐字节断言。
 */
import { getVisibleMessages } from '../../../services/chat/pureMessages.js'
import type { Message, Session } from '../../../services/contracts/chat.js'

/** fork 需要的新 id 源；由装配层注入（域不自己造 id，纯层也不许读随机源）。 */
export type SessionIdSource = { next(): string }

/**
 * 会话级分支来源：我从哪条会话的哪条消息处来。
 *
 * 为什么记 `messageId` 而不只记父会话：恢复 / 导出时要能回答「这条分支是从哪个点分出来的」，
 * 只记父会话等于把所有分支压成「同一个祖先」。`messageId` 是**父会话里的原 id**
 * （分叉后子会话的消息 id 全部重新生成，见 `planBranchSession`），所以它不是子会话的指针。
 * `null` 表示「从会话起点分出」（源会话当时还是空的，没有锚点可记）。
 */
export type BranchOrigin = {
  readonly sessionId: string
  readonly messageId: string | null
}

/**
 * 分支会话：会话本体 + 分支来源。
 *
 * 为什么用交叉类型而不是改 `contracts/chat.ts`：`branchOf` 是 F01 自己的概念，
 * 契约文件是多方共用的口径（改它要动 `03-architecture` / `05-feature-contracts` 对照表）。
 * 交叉类型对存储端口仍然可赋值（`BranchSession` 是 `Session` 的结构子类型），
 * 所以 `saveSession(session)` 不需要任何适配。
 */
export type BranchSession = Session & { readonly branchOf?: BranchOrigin }

/**
 * 分叉点计算结果。
 *
 * `kept` / `dropped` 是确认弹层唯一的数字来源：弹层文案「之后的 M 条不会带入」里的 M 就是
 * `dropped`，不做第二次计算（另算一次就会出现「弹层说 3 条、实际带过去 2 条」）。
 */
export type BranchPoint =
  | {
      readonly found: true
      /** 带入的最后一条（父会话里的原 id）；`null` = 空会话的完整分支 */
      readonly anchorId: string | null
      /** 可见路径上带入的消息条数（= N） */
      readonly kept: number
      /** 分叉点之后不带入的条数（= M）；完整分支恒为 0 */
      readonly dropped: number
      /** 源会话可见路径总条数（= kept + dropped） */
      readonly total: number
    }
  | { readonly found: false; readonly reason: 'anchor-not-on-visible-path'; readonly total: number }

const pathSlice = (point: Extract<BranchPoint, { found: true }>): number => point.kept

/**
 * 算分叉点：从**可见路径**（用户此刻看到的那一版）上找锚点。
 *
 * 为什么是可见路径而不是整棵消息树：分支的语义是「从这里另起一条」。把没被选中的兄弟版本
 * 一起搬过去，新会话里就会出现用户从未选过的历史，「我分出来的是我正在看的那一版」就假了。
 *
 * 锚点不在可见路径上 → `found: false`，由用例转成 `fork-point-not-found`（不猜、不降级成末条）。
 */
export const branchPointOf = (source: Session, atMessageId?: string): BranchPoint => {
  const path = getVisibleMessages(source)
  if (atMessageId === undefined) {
    return {
      found: true,
      anchorId: path.length === 0 ? null : (path[path.length - 1] as Message).id,
      kept: path.length,
      dropped: 0,
      total: path.length,
    }
  }
  const index = path.findIndex((message) => message.id === atMessageId)
  if (index < 0) {
    return { found: false, reason: 'anchor-not-on-visible-path', total: path.length }
  }
  return {
    found: true,
    anchorId: atMessageId,
    kept: index + 1,
    dropped: path.length - (index + 1),
    total: path.length,
  }
}

/**
 * 把一条消息接到新 id 上。
 *
 * **`files` 刻意传同一个数组引用**（`files: message.files`）：附件按引用共享，
 * 复制数组会让人以为「子会话有自己的附件副本」，而本体仍然只有一份 —— 那个误解
 * 在下一次「换设备 / 删原件」时就会变成悬空引用。共享同一个数组让这件事在代码里就是明摆着的。
 */
const relinkMessage = (
  message: Message,
  id: string,
  parentId: string | null,
  selectedChildId: string | undefined
): Message =>
  message.role === 'user'
    ? { ...message, id, parentId, selectedChildId, files: message.files }
    : { ...message, id, parentId, selectedChildId }

/** 消息上引用的附件 id（按首次出现顺序去重）。只取提问消息的 `files`：附件只挂在提问上。 */
export const collectAttachmentIds = (messages: readonly Message[]): readonly string[] => {
  const seen = new Set<string>()
  const ids: string[] = []
  for (const message of messages) {
    if (message.role !== 'user') {
      continue
    }
    for (const file of message.files) {
      if (!seen.has(file.id)) {
        seen.add(file.id)
        ids.push(file.id)
      }
    }
  }
  return ids
}

export type BranchPlan = {
  /** 要落盘的新会话（源会话一个字节都没动） */
  readonly session: BranchSession
  /** 分叉点数字（kept / dropped），供确认弹层与诊断用 */
  readonly point: Extract<BranchPoint, { found: true }>
  /** 父会话消息 id → 子会话消息 id；附件与日志关联靠它 */
  readonly messageIdMap: ReadonlyMap<string, string>
  /** 带入的附件 id（去重、按首次出现顺序） */
  readonly attachmentIds: readonly string[]
}

/**
 * 规划一条分支会话：读可见路径 → 切到锚点 → 重新编号 → 产出新会话对象。
 *
 * 为什么消息 id 全部重新生成：消息 id 只在会话内唯一。沿用会让「两个会话里的同一条消息」
 * 在诊断日志、去重口径里无法区分。
 * 为什么 `newIds` 先算一遍：父子指针要指向**新** id，边生成边拼无法回头引用前一条。
 * 返回 `null` 表示锚点不在这条可见路径上（由用例转成 `fork-point-not-found`）。
 */
export const planBranchSession = (
  source: Session,
  atMessageId: string | undefined,
  ids: SessionIdSource,
  now: number
): BranchPlan | null => {
  const point = branchPointOf(source, atMessageId)
  if (!point.found) {
    return null
  }
  const path = getVisibleMessages(source).slice(0, pathSlice(point))
  const newIds = path.map(() => ids.next())
  const messageIdMap = new Map<string, string>()
  const messages = path.map((message, index) => {
    const id = newIds[index] as string
    messageIdMap.set(message.id, id)
    return relinkMessage(
      message,
      id,
      index === 0 ? null : (newIds[index - 1] as string),
      // 末条必须显式清空：`...message` 会把它在源会话里选中的子节点带过来，
      // 留着就成了指向不存在消息的悬空指针（可见路径遍历会在那里断掉）。
      index === path.length - 1 ? undefined : newIds[index + 1]
    )
  })
  const session: BranchSession = {
    id: ids.next(),
    // 标题按值复制：父会话之后改名不会改到这里（用例有双向断言）。
    title: source.title,
    createdAt: now,
    updatedAt: now,
    messages,
    rootMessageId: newIds[0] ?? null,
    branchOf: { sessionId: source.id, messageId: point.anchorId },
    // 故意不复制 pinnedAt：置顶是用户对这个会话在**列表里**的选择，新分支自己决定位置。
    // 同样不复制 archiveExtras：未知归档字段只在归档往返里原样搬运，fork 产出的不是归档。
  }
  return {
    session,
    point,
    messageIdMap,
    attachmentIds: collectAttachmentIds(path),
  }
}

/**
 * 附件可用性判定：**原件真不在本机时出来，不抛错**。
 *
 * 为什么判定放在域里而判定所依赖的事实从参数来：本机有没有那份原件是 F08 的事实，
 * 域不能自己去问存储；但它必须能回答「这条分支里哪些附件会显示成不可用」，
 * 否则界面只能等渲染时才炸。判定函数本身抛错时按「不可用」处理 —— 这里的语义是
 * 「不确定就当不可用」，绝不是把异常升级成失败（缺原件是常态，不是故障）。
 */
export const unavailableAttachmentIds = (
  messages: readonly Message[],
  hasLocalOriginal: (attachmentId: string) => boolean
): readonly string[] => {
  const missing: string[] = []
  for (const id of collectAttachmentIds(messages)) {
    let available = false
    try {
      available = hasLocalOriginal(id) === true
    } catch {
      available = false
    }
    if (!available) {
      missing.push(id)
    }
  }
  return missing
}

/**
 * 兼容旧入口：只要新会话对象、不要分叉点数字的调用方用这个。
 * 实现与 `planBranchSession` 是同一条路径（两份实现就会有两份分叉结果）。
 */
export const forkSessionFrom = (
  source: Session,
  atMessageId: string | undefined,
  ids: SessionIdSource,
  now: number
): Session | null => planBranchSession(source, atMessageId, ids, now)?.session ?? null
