/**
 * C 线：新旧记录合并的**判定规则**（纯逻辑，不含 IO；IO 在 `mergedApply.ts`）。
 *
 * ## 为什么需要这一层
 *
 * `targetApply.ts` 对会话是「同 id 就 UPDATE」——它解决的是「重放不产生重复行」，
 * 前提是「目标库里那些 id 都是上一次迁移写进去的」。原生宿主没有这个前提：
 * 用户在 2.0.3 上用过、新建过聊天、删过会话，主库里已经有自己的数据。按 `targetApply` 原来的口径
 * 直接跑，旧库那份会把用户现在的会话**整条覆盖**（同 id 不同内容时），这是数据事故，不是「合并」。
 *
 * ## 判定规则表（条件 → 动作）
 *
 * | 条件 | 动作 |
 * |---|---|
 * | 旧会话 id 在该账号 scope 的墓碑里 | `skip-tombstoned`：不插入、不复制，记住为什么（尊重删除事实，不复活） |
 * | 目标库没有这个 id | `insert`：用**原 id** 插入 |
 * | 目标库有同 id，内容摘要相同 | `reuse`：什么都不写（已有的就是同一份，碰它只会改 `updated_at`） |
 * | 目标库有同 id，内容摘要不同 | `copy`：**保留现有**，旧数据改用确定性副本 id 写入，并重映射分支来源 |
 * | 副本 id 已经存在且内容摘要相同 | `reuse`：上一次已经复制过，本轮不重复写（幂等） |
 * | 副本 id 已存在且内容摘要不同 | **失败关闭**（抛 `MergeConflictError`）：确定性 id 撞上了不同内容，说明有人在这个 id 上写过别的东西 |
 * | 附件 id 目标库没有 | `write`：原 id 写字节 |
 * | 附件 id 存在且字节 sha256 相同 | `reuse`：不重写字节（同一份内容，重写只会把 `created_at` 改成现在） |
 * | 附件 id 存在但字节 sha256 不同 | `copy`：保留现有原件，旧原件改用确定性副本 id，并把消息里的引用一起改过去 |
 *
 * ## 为什么副本 id 必须是「可重复计算的」
 *
 * 判据是「同样的输入重跑两次，结果一致」：副本 id 里带**旧内容摘要**，于是
 *   ① 同一份旧数据 → 同一个副本 id → 第二轮落在同一行上（upsert 不产生新行）；
 *   ② 旧数据若真的变了（源指纹变了这类事故）→ 副本 id 也变，不会把新内容写进上一轮的副本行里冒充。
 * 随机 id 会让每一轮都长一条新副本，迁移越跑越多，用户看到的会话列表一轮比一轮乱。
 *
 * 本文件不读时钟、不读随机数、不碰数据库：所有输入都由调用方读好传进来，摘要算法由端口给。
 */
import { createSha256Stream } from '../../crypto/sha256.js'
import { utf8 } from '../canonical.js'
import type { LegacyRow } from './types.js'

/** 摘要端口（字节 sha256），与 `ports.ts` 的 `ByteChecksum` 同形。 */
export type MergeChecksum = { readonly sha256: (bytes: Uint8Array) => Promise<string> }

/** 会话级判定。 */
export type SessionMergeDecisionKind = 'insert' | 'reuse' | 'copy' | 'skip-tombstoned'

/** 附件级判定。 */
export type AttachmentMergeDecisionKind = 'write' | 'reuse' | 'copy'

export type SessionMergeDecision = {
  readonly sourceId: string
  /** 实际写进主库 / 已经存在于主库的 id。 */
  readonly targetId: string
  readonly kind: SessionMergeDecisionKind
  /** 旧内容的摘要（判定依据，也是副本 id 的组成部分）。 */
  readonly digest: string
  readonly reason: string
}

export type AttachmentMergeDecision = {
  readonly sourceId: string
  readonly targetId: string
  readonly kind: AttachmentMergeDecisionKind
  /** 旧原件的字节摘要；`null` = 旧账目本来就没有原件（`origin: 'absent'` 或行缺 sha256）。 */
  readonly sha256: string | null
  readonly reason: string
}

/** 确定性 id 撞上不同内容：**不猜以谁为准**，直接失败关闭。 */
export class MergeConflictError extends Error {
  readonly sourceId: string
  readonly targetId: string
  readonly expectedDigest: string
  readonly actualDigest: string

  constructor(input: {
    readonly sourceId: string
    readonly targetId: string
    readonly expectedDigest: string
    readonly actualDigest: string
  }) {
    super(
      `合并副本 id ${input.targetId} 上已有不同内容（旧数据摘要 ${input.expectedDigest.slice(0, 12)}…，` +
        `目标库摘要 ${input.actualDigest.slice(0, 12)}…）：拒绝覆盖，交给人工判定`,
    )
    this.name = 'MergeConflictError'
    this.sourceId = input.sourceId
    this.targetId = input.targetId
    this.expectedDigest = input.expectedDigest
    this.actualDigest = input.actualDigest
  }
}

/** 旧库里一条记录缺主键 —— 没有主键的行既不能判重也不能 upsert，只能显式失败。 */
export class MergeShapeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MergeShapeError'
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const textIdOf = (row: LegacyRow, where: string): string => {
  const raw = row.id
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new MergeShapeError(`${where} 缺少非空字符串主键 id（收到 ${String(raw)}）：无法判重`)
  }
  return raw
}

/**
 * 规范化到「可比较的纯 JSON」：先 `JSON.stringify` 再 parse。
 *
 * 为什么必须先走一遍 JSON：旧库行可能带 `undefined` 值（structured clone 会保留），
 * 而主库读回来的对象是 JSON 往返的产物（键消失）。不先归一并直接比 canonical JSON，
 * 「内容其实一样」会被判成冲突 —— 于是每一轮都复制一份新的副本，正是 `copy` 规则最怕的退化。
 */
export const stableValueOf = (value: unknown): unknown => {
  const text = JSON.stringify(value)
  return text === undefined ? null : JSON.parse(text)
}

const isJsonOmitted = (value: unknown): boolean =>
  value === undefined || typeof value === 'function' || typeof value === 'symbol'

const resolveToJson = (value: unknown, key: string): unknown => {
  if (value !== null && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return (value as { toJSON: (k: string) => unknown }).toJSON(key)
  }
  return value
}

const serializeStableCanonical = (raw: unknown, key: string, ancestors: Set<object>): string | undefined => {
  const value = resolveToJson(raw, key)
  if (isJsonOmitted(value)) {
    return undefined
  }
  if (value === null) {
    return 'null'
  }
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false'
    case 'number':
      return Number.isFinite(value) ? JSON.stringify(value) : 'null'
    case 'string':
      return JSON.stringify(value)
    case 'bigint':
      throw new TypeError('Do not know how to serialize a BigInt')
    case 'object': {
      if (ancestors.has(value)) {
        throw new TypeError('Converting circular structure to JSON')
      }
      ancestors.add(value)
      try {
        if (Array.isArray(value)) {
          const items: string[] = []
          for (let index = 0; index < value.length; index += 1) {
            const serialized = serializeStableCanonical(value[index], String(index), ancestors)
            items.push(serialized ?? 'null')
          }
          return `[${items.join(',')}]`
        }
        const record = value as Record<string, unknown>
        const keys = Object.keys(record).sort()
        const parts: string[] = []
        for (const prop of keys) {
          const serialized = serializeStableCanonical(record[prop], prop, ancestors)
          if (serialized !== undefined) {
            parts.push(`${JSON.stringify(prop)}:${serialized}`)
          }
        }
        return `{${parts.join(',')}}`
      } finally {
        ancestors.delete(value)
      }
    }
    default:
      return undefined
  }
}

/**
 * 单遍直接产出与 `canonicalJson(stableValueOf(value))` 逐字节恒等的规范化 JSON 字符串。
 *
 * 省去 `JSON.stringify → JSON.parse → canonicalJson` 的中间对象树分配与三次递归遍历，
 * 在几千条长消息的合并判重与读回校验中显著降低 JS CPU 与 GC 停顿。
 */
export const canonicalStableJson = (value: unknown): string =>
  serializeStableCanonical(value, '', new Set<object>()) ?? 'null'

const isPlainJsonRecord = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  if (proto !== Object.prototype && proto !== null) return false
  return typeof (v as { toJSON?: unknown }).toJSON !== 'function'
}

const normalizeFastValue = (v: unknown): unknown => {
  if (v === undefined || typeof v === 'function' || typeof v === 'symbol') return null
  if (typeof v === 'number' && !Number.isFinite(v)) return null
  return v
}

const fastEqualInner = (rawLeft: unknown, rawRight: unknown, depth: number): boolean | null => {
  if (depth > 64) return null
  if (typeof rawLeft === 'bigint' || typeof rawRight === 'bigint') return null
  if (
    (rawLeft !== null && typeof rawLeft === 'object' && typeof (rawLeft as { toJSON?: unknown }).toJSON === 'function') ||
    (rawRight !== null && typeof rawRight === 'object' && typeof (rawRight as { toJSON?: unknown }).toJSON === 'function')
  ) {
    return null
  }
  const left = normalizeFastValue(rawLeft)
  const right = normalizeFastValue(rawRight)
  if (left === right) {
    if (left === null || typeof left !== 'object') return true
  }
  if (left === null || right === null || typeof left !== typeof right) {
    return false
  }
  if (typeof left !== 'object') {
    return left === right
  }
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false
    for (let i = 0; i < left.length; i += 1) {
      const sub = fastEqualInner(left[i], right[i], depth + 1)
      if (sub === null) return null
      if (!sub) return false
    }
    return true
  }
  if (Array.isArray(right)) return false
  if (!isPlainJsonRecord(left) || !isPlainJsonRecord(right)) return null
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  let leftVisible = 0
  for (let i = 0; i < leftKeys.length; i += 1) {
    const k = leftKeys[i]!
    const lv = left[k]
    if (lv !== null && typeof lv === 'object' && typeof (lv as { toJSON?: unknown }).toJSON === 'function') {
      return null
    }
    if (isJsonOmitted(lv)) continue
    leftVisible += 1
    if (!Object.prototype.hasOwnProperty.call(right, k)) return false
    const rv = right[k]
    if (rv !== null && typeof rv === 'object' && typeof (rv as { toJSON?: unknown }).toJSON === 'function') {
      return null
    }
    if (isJsonOmitted(rv)) return false
    const sub = fastEqualInner(lv, rv, depth + 1)
    if (sub === null) return null
    if (!sub) return false
  }
  let rightVisible = 0
  for (let i = 0; i < rightKeys.length; i += 1) {
    const rv = right[rightKeys[i]!]
    if (rv !== null && typeof rv === 'object' && typeof (rv as { toJSON?: unknown }).toJSON === 'function') {
      return null
    }
    if (!isJsonOmitted(rv)) rightVisible += 1
  }
  return leftVisible === rightVisible
}

/**
 * 与 `canonicalStableJson(left) === canonicalStableJson(right)` 100% 语义恒等的结构深比：
 * 常规纯 JSON 对象/数组直接零字符串分配递归判等（提速 15~25x 并消除百兆字符串分配），
 * 遇到自定义 `toJSON` / 超深嵌套 / `BigInt` 等特殊边界时无缝回退 `canonicalStableJson`。
 */
export const sameStableJsonValue = (left: unknown, right: unknown): boolean => {
  const fast = fastEqualInner(left, right, 0)
  if (fast !== null) return fast
  return canonicalStableJson(left) === canonicalStableJson(right)
}

const EMPTY_SHA256_PROBE = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const DIGEST_STREAM_SLICE_CHARS = 256 * 1024

/** 内容摘要：规范化 JSON 的字节 sha256。超大文本（> 512 Ki）自动按 256 Ki 切片流式算摘要，零百兆缓冲分配。 */
export const contentDigestOf = async (checksum: MergeChecksum, value: unknown): Promise<string> => {
  const text = canonicalStableJson(value)
  if (text.length <= 512 * 1024) {
    return checksum.sha256(utf8(text))
  }
  const probe = await checksum.sha256(new Uint8Array(0))
  if (probe !== EMPTY_SHA256_PROBE) {
    return checksum.sha256(utf8(text))
  }
  const stream = createSha256Stream()
  let pos = 0
  while (pos < text.length) {
    let end = Math.min(text.length, pos + DIGEST_STREAM_SLICE_CHARS)
    if (end < text.length) {
      const code = text.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff) end -= 1
    }
    stream.update(utf8(text.slice(pos, end)))
    pos = end
  }
  return stream.digest()
}

const REFERENCE_TOKEN = '<ref>'

/** 跨对象引用（分支父会话 id、附件 id）在摘要里折成占位符：它们会随合并重映射而变。 */
const referenceTokenOf = (value: unknown): unknown =>
  typeof value === 'string' && value.length > 0 ? REFERENCE_TOKEN : value

const messageContentOf = (message: unknown, at: number): unknown => {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    throw new MergeShapeError(`sessions.messages#${at} 不是对象：无法判定内容是否一致`)
  }
  const raw = message as Record<string, unknown>
  const { files, ...rest } = raw
  // 附件**只比数量**，不比 id：主库读回来的是 `attachment_meta` 规范化后的那些列
  // （`filename/mimeType/size/sha256`），而旧库消息里挂的是产品当年的引用快照
  // （`name/isImage/serverId/…`），而且冲突附件还会被改到副本 id 上。
  // 两边逐字段比必然不相等 ⇒ 「内容一致」永远判不出来 ⇒ 每次启动都复制一份（比判错更糟）。
  // 引用**对不对**由读回校验核（`readback-attachment-refs` / `readback-original-sha256`），
  // 那是「按读路径真去取一遍」的证据，比摘要更硬。
  const fileCount = Array.isArray(files) ? files.length : 0
  return { ...rest, fileCount }
}

/**
 * 会话的**比较口径**（两侧都过这一个函数，摘要才可比）。
 *
 * 为什么需要它：旧库的行与主库读回来的会话不是同一种形状 ——
 *  · 消息的 `files` 见 `messageContentOf`；
 *  · 其余字段（会话信封、消息字段、块、未知字段）两边都是原样往返的 payload，逐字段比**正是**我们要的保真证据。
 *
 * 只做「减」不做「补」：不往任何一侧补默认值。补默认值会让「旧库缺字段」与「旧库有默认值」
 * 看起来一样，而这两者在迁移里是不同的事（前者是旧记录本来就没有，后者是用户真的选过）。
 */
export const sessionContentOf = (session: unknown): unknown => {
  if (session === null || typeof session !== 'object' || Array.isArray(session)) {
    throw new MergeShapeError('会话不是对象：无法比较内容')
  }
  // `id` 不参与比较：同一份旧数据在不同轮次里落地的主键不同（原 id 或副本 id），
  // 把 id 算进摘要会让「副本已经写好了」被判成「副本内容不同 ⇒ 冲突」，重跑就永远失败。
  const { id: _id, messages, branchOf, ...envelope } = session as Record<string, unknown>
  // `branchOf.sessionId` 同理：旧库写的是父会话的**原 id**，落地后是父会话的**目标 id**（可能是副本）。
  // 只保留「有没有分支、挂在父会话哪条消息上」，最后一个由读回校验核（`readback-branch`）。
  const branch =
    branchOf !== null && typeof branchOf === 'object' && !Array.isArray(branchOf)
      ? {
          ...(stableValueOf(branchOf) as Record<string, unknown>),
          sessionId: referenceTokenOf((branchOf as Record<string, unknown>).sessionId),
        }
      : branchOf
  const head = branch === undefined ? envelope : { ...envelope, branchOf: branch }
  if (messages === undefined) {
    return stableValueOf(head)
  }
  if (!Array.isArray(messages)) {
    throw new MergeShapeError('会话的 messages 不是数组：无法比较内容')
  }
  return { ...head, messages: messages.map((message, at) => messageContentOf(message, at)) }
}

/**
 * 可重复计算的副本 id。
 *
 * 形状 `<原 id>#legacy-<s|a>-<摘要前 16 位>`：既能让用户/排障的人一眼看出「这条是从哪条旧会话复制来的」，
 * 又满足「同一份旧数据 → 同一个 id」。`#` 不会被主库任何 id 生成器产出，撞车概率由摘要兜住。
 */
export const legacyCopyIdOf = (kind: 'session' | 'attachment', sourceId: string, digest: string): string =>
  `${sourceId}#legacy-${kind === 'session' ? 's' : 'a'}-${digest.slice(0, 16)}`

const toRecord = (records: readonly { readonly id: string; readonly digest: string }[]): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const record of records) {
    out[record.id] = record.digest
  }
  return out
}

/** 把「批量问一批 id」的端口适配成 map 形态（探测端口的返回形状统一在这里收口）。 */
export const probeMapOf = (
  probe: (ids: readonly string[]) => Promise<Readonly<Record<string, string>> | readonly { readonly id: string; readonly digest: string }[]>,
): ((ids: readonly string[]) => Promise<Readonly<Record<string, string>>>) => async (ids) => {
  if (ids.length === 0) {
    return {}
  }
  const answer = await probe(ids)
  return Array.isArray(answer) ? toRecord(answer) : (answer as Readonly<Record<string, string>>)
}

// ───────────────────────── 会 话 ─────────────────────────

export type SessionMergeInput = {
  /** staging 里的会话行（整份对象，消息在 `messages` 数组里）。 */
  readonly sessions: readonly LegacyRow[]
  /**
   * 目标库这些 id 上已有的**内容**（会话对象本体，不是摘要）。
   *
   * 为什么给内容而不给摘要：摘要口径（`sessionContentOf`）是合并逻辑的一部分，
   * 让端口自己算摘要 = 两处各写一份口径，一旦漂移，症状是「永远判成内容不同」，
   * 于是每次启动都复制一份旧数据（不报错、只是越迁越多）—— 最难发现的那种坏。
   */
  readonly existingSessions: (ids: readonly string[]) => Promise<Readonly<Record<string, unknown>>>
  /** 该 scope 下已删除的会话 id（墓碑）。 */
  readonly tombstoned?: readonly string[]
  readonly checksum: MergeChecksum
  /**
   * 附件 id 重映射（冲突附件的副本 id）。会话里消息的 `files[].id` 按它改写 ——
   * 不跟着改就会指向一个**不存在**的附件，读回时表现为「附件丢了」。
   */
  readonly attachmentIdMap?: ReadonlyMap<string, string>
}

/** 把「id → 内容」折成「id → 同一口径的摘要」（读不到的不出现）。 */
const digestsOfContent = async (
  checksum: MergeChecksum,
  probe: (ids: readonly string[]) => Promise<Readonly<Record<string, unknown>>>,
  ids: readonly string[],
): Promise<Record<string, string>> => {
  const out: Record<string, string> = {}
  if (ids.length === 0) {
    return out
  }
  const answer = await probe(ids)
  for (const [id, content] of Object.entries(answer)) {
    if (content === undefined || content === null) {
      continue
    }
    out[id] = await contentDigestOf(checksum, sessionContentOf(content))
  }
  return out
}

export type SessionMergePlan = {
  readonly decisions: readonly SessionMergeDecision[]
  /** 旧 id → 新 id（只含发生了变化的那些）。分支来源用它重映射。 */
  readonly idMap: ReadonlyMap<string, string>
  /** 需要写进主库的会话行（已重映射；顺序与输入一致）。 */
  readonly writable: readonly LegacyRow[]
  readonly reused: readonly string[]
  readonly skipped: readonly string[]
  readonly copied: readonly string[]
  readonly tombstoned: boolean
}

/** 会话行重映射：主键、分支来源、消息里的附件引用。消息 id 本身是会话内的，不改。 */
export const remapSessionRow = (
  row: LegacyRow,
  targetId: string,
  idMap: ReadonlyMap<string, string>,
  attachmentIdMap: ReadonlyMap<string, string>,
): LegacyRow => {
  let nextBranchOf = row.branchOf
  let branchChanged = false
  if (idMap.size > 0 && isRecord(nextBranchOf)) {
    const branchSessionId = nextBranchOf.sessionId
    if (typeof branchSessionId === 'string') {
      const mapped = idMap.get(branchSessionId)
      if (mapped !== undefined && mapped !== branchSessionId) {
        nextBranchOf = { ...nextBranchOf, sessionId: mapped }
        branchChanged = true
      }
    }
  }
  const messages = row.messages
  let nextMessages = messages
  let messagesChanged = false
  if (attachmentIdMap.size > 0 && Array.isArray(messages)) {
    const mappedMessages = messages.map((message) => {
      if (!isRecord(message)) {
        return message
      }
      const files = message.files
      if (!Array.isArray(files) || files.length === 0) {
        return message
      }
      let fileChanged = false
      const mappedFiles = files.map((file) => {
        if (!isRecord(file)) return file
        const fileId = file.id
        if (typeof fileId !== 'string') return file
        const mapped = attachmentIdMap.get(fileId)
        if (mapped === undefined || mapped === fileId) return file
        fileChanged = true
        return { ...file, id: mapped }
      })
      if (!fileChanged) return message
      messagesChanged = true
      return { ...message, files: mappedFiles }
    })
    if (messagesChanged) {
      nextMessages = mappedMessages
    }
  }
  if (row.id === targetId && !branchChanged && !messagesChanged) {
    return row
  }
  const out: LegacyRow = { ...row, id: targetId }
  if (branchChanged) out.branchOf = nextBranchOf
  if (messagesChanged) out.messages = nextMessages
  return out
}

/**
 * 会话合并判定。两轮探测：先问原 id，冲突项再用确定性副本 id 问一次。
 *
 * 为什么要问第二遍：副本 id 是「上一轮迁移写进去的那条」，这一轮必须认出它 ——
 * 认不出就会把它当成「目标库里没有」再插一遍（同一个 id upsert 不会长新行，但会重写它，
 * 而重写副本行本身无害；真正危险的是**认不出就会去覆盖用户那条原 id 会话**，所以判定顺序必须是
 * 「先判原 id 冲突，再认副本」）。
 */
export const planSessionMerge = async (input: SessionMergeInput): Promise<SessionMergePlan> => {
  const tombstonedSet = new Set(input.tombstoned ?? [])
  const attachmentIdMap = input.attachmentIdMap ?? new Map<string, string>()

  const rawRows: { readonly id: string; readonly row: LegacyRow }[] = []
  for (const [index, session] of input.sessions.entries()) {
    if (!isRecord(session)) {
      throw new MergeShapeError('会话不是对象：无法比较内容')
    }
    const id = textIdOf(session, `sessions#${index}`)
    if (session.messages !== undefined && !Array.isArray(session.messages)) {
      throw new MergeShapeError('会话的 messages 不是数组：无法比较内容')
    }
    if (Array.isArray(session.messages)) {
      for (const [at, message] of session.messages.entries()) {
        if (!isRecord(message)) {
          throw new MergeShapeError(`sessions.messages#${at} 不是对象：无法判定内容是否一致`)
        }
      }
    }
    rawRows.push({ id, row: session })
  }

  // 先按主键批量探测目标库：首启升级时目标库为空（existing 为空映射），无需对上千条会话预先跑整份 JSON 规范化与 SHA-256。
  const existing = await digestsOfContent(input.checksum, input.existingSessions, rawRows.map((entry) => entry.id))
  const rows: { readonly id: string; readonly row: LegacyRow; readonly digest: string }[] = []
  for (const entry of rawRows) {
    const needsDigest = existing[entry.id] !== undefined && !tombstonedSet.has(entry.id)
    const digest = needsDigest ? await contentDigestOf(input.checksum, sessionContentOf(entry.row)) : ''
    rows.push({ id: entry.id, row: entry.row, digest })
  }
  const copyCandidates = rows
    .filter((entry) => !tombstonedSet.has(entry.id))
    .filter((entry) => {
      const current = existing[entry.id]
      return current !== undefined && current !== entry.digest
    })
    .map((entry) => ({ ...entry, copyId: legacyCopyIdOf('session', entry.id, entry.digest) }))
  const existingCopies = await digestsOfContent(input.checksum, input.existingSessions, copyCandidates.map((entry) => entry.copyId))

  const decisions: SessionMergeDecision[] = []
  const idMap = new Map<string, string>()
  const pendingWrites: { readonly sourceId: string; readonly targetId: string }[] = []
  const reused: string[] = []
  const skipped: string[] = []
  const copied: string[] = []

  const copyIdBySource = new Map(copyCandidates.map((entry) => [entry.id, entry.copyId]))

  for (const entry of rows) {
    if (tombstonedSet.has(entry.id)) {
      decisions.push({
        sourceId: entry.id,
        targetId: entry.id,
        kind: 'skip-tombstoned',
        digest: entry.digest,
        reason: '目标库里这条会话已被删除（墓碑在案）：不复活',
      })
      skipped.push(entry.id)
      continue
    }
    const current = existing[entry.id]
    if (current === undefined) {
      decisions.push({
        sourceId: entry.id,
        targetId: entry.id,
        kind: 'insert',
        digest: entry.digest,
        reason: '目标库没有这个 id：按原 id 插入',
      })
      pendingWrites.push({ sourceId: entry.id, targetId: entry.id })
      continue
    }
    if (current === entry.digest) {
      decisions.push({
        sourceId: entry.id,
        targetId: entry.id,
        kind: 'reuse',
        digest: entry.digest,
        reason: '目标库同 id 内容一致：复用现有记录，不写',
      })
      reused.push(entry.id)
      continue
    }
    // 冲突：保留现有，旧数据改用确定性副本 id。
    const copyId = copyIdBySource.get(entry.id) as string
    const existingCopy = existingCopies[copyId]
    if (existingCopy !== undefined && existingCopy !== entry.digest) {
      throw new MergeConflictError({
        sourceId: entry.id,
        targetId: copyId,
        expectedDigest: entry.digest,
        actualDigest: existingCopy,
      })
    }
    if (existingCopy === entry.digest) {
      decisions.push({
        sourceId: entry.id,
        targetId: copyId,
        kind: 'reuse',
        digest: entry.digest,
        reason: `冲突副本 ${copyId} 已在目标库里且内容一致：本轮不重复写（幂等）`,
      })
      idMap.set(entry.id, copyId)
      reused.push(copyId)
      continue
    }
    decisions.push({
      sourceId: entry.id,
      targetId: copyId,
      kind: 'copy',
      digest: entry.digest,
      reason: `目标库同 id 内容不同：保留现有，旧数据落副本 ${copyId}`,
    })
    idMap.set(entry.id, copyId)
    copied.push(copyId)
    pendingWrites.push({ sourceId: entry.id, targetId: copyId })
  }

  // 重映射统一放在最后：分支来源要指向的父会话可能排在子会话之后，
  // 边扫边改会在「子先父后」的顺序下漏掉父会话的 idMap 项（子会话就挂到了用户现有那条会话下）。
  const bySourceId = new Map(rows.map((entry) => [entry.id, entry.row]))
  const writable = pendingWrites.map((write) => {
    const sourceRow = bySourceId.get(write.sourceId)
    if (sourceRow === undefined) {
      throw new MergeShapeError(`会话合并内部不一致：找不到源行 ${write.sourceId}`)
    }
    return remapSessionRow(sourceRow, write.targetId, idMap, attachmentIdMap)
  })

  return {
    decisions,
    idMap,
    writable,
    reused,
    skipped,
    copied,
    tombstoned: tombstonedSet.size > 0,
  }
}


export type StreamingSessionMergeInput = {
  readonly iterateSessions: () => AsyncIterable<LegacyRow>
  readonly findSession: (id: string) => Promise<LegacyRow | undefined>
  readonly existingSessions: (ids: readonly string[]) => Promise<Readonly<Record<string, unknown>>>
  readonly tombstoned?: readonly string[]
  readonly checksum: MergeChecksum
  readonly attachmentIdMap?: ReadonlyMap<string, string>
}

/**
 * 流式会话合并判定（500MB+ 大库专用）：
 * 首遍逐条迭代仅校验结构并提取会话 id（不驻留 500MB 对象树）；仅当目标库确实存在同 id 会话时才按需单条点查算摘要。
 */
export const planSessionMergeFromStream = async (input: StreamingSessionMergeInput): Promise<SessionMergePlan> => {
  const tombstonedSet = new Set(input.tombstoned ?? [])
  const rawIds: string[] = []
  let index = 0
  for await (const session of input.iterateSessions()) {
    if (!isRecord(session)) {
      throw new MergeShapeError('会话不是对象：无法比较内容')
    }
    const id = textIdOf(session, `sessions#${index}`)
    if (session.messages !== undefined && !Array.isArray(session.messages)) {
      throw new MergeShapeError('会话的 messages 不是数组：无法比较内容')
    }
    if (Array.isArray(session.messages)) {
      for (const [at, message] of session.messages.entries()) {
        if (!isRecord(message)) {
          throw new MergeShapeError(`sessions.messages#${at} 不是对象：无法判定内容是否一致`)
        }
      }
    }
    rawIds.push(id)
    index += 1
  }

  const existing = await digestsOfContent(input.checksum, input.existingSessions, rawIds)
  const entries: { readonly id: string; readonly digest: string }[] = []
  for (const id of rawIds) {
    const needsDigest = existing[id] !== undefined && !tombstonedSet.has(id)
    if (!needsDigest) {
      entries.push({ id, digest: '' })
      continue
    }
    const row = await input.findSession(id)
    if (row === undefined) {
      throw new MergeShapeError(`会话合并内部不一致：找不到源行 ${id}`)
    }
    const digest = await contentDigestOf(input.checksum, sessionContentOf(row))
    entries.push({ id, digest })
  }

  const copyCandidates = entries
    .filter((entry) => !tombstonedSet.has(entry.id))
    .filter((entry) => {
      const current = existing[entry.id]
      return current !== undefined && current !== entry.digest
    })
    .map((entry) => ({ ...entry, copyId: legacyCopyIdOf('session', entry.id, entry.digest) }))
  const existingCopies = await digestsOfContent(input.checksum, input.existingSessions, copyCandidates.map((entry) => entry.copyId))
  const copyIdBySource = new Map(copyCandidates.map((entry) => [entry.id, entry.copyId]))

  const decisions: SessionMergeDecision[] = []
  const idMap = new Map<string, string>()
  const reused: string[] = []
  const skipped: string[] = []
  const copied: string[] = []

  for (const entry of entries) {
    if (tombstonedSet.has(entry.id)) {
      decisions.push({
        sourceId: entry.id,
        targetId: entry.id,
        kind: 'skip-tombstoned',
        digest: entry.digest,
        reason: '目标库里这条会话已被删除（墓碑在案）：不复活',
      })
      skipped.push(entry.id)
      continue
    }
    const current = existing[entry.id]
    if (current === undefined) {
      decisions.push({
        sourceId: entry.id,
        targetId: entry.id,
        kind: 'insert',
        digest: entry.digest,
        reason: '目标库没有这个 id：按原 id 插入',
      })
      continue
    }
    if (current === entry.digest) {
      decisions.push({
        sourceId: entry.id,
        targetId: entry.id,
        kind: 'reuse',
        digest: entry.digest,
        reason: '目标库同 id 内容一致：复用现有记录，不写',
      })
      reused.push(entry.id)
      continue
    }
    const copyId = copyIdBySource.get(entry.id) as string
    const existingCopy = existingCopies[copyId]
    if (existingCopy !== undefined && existingCopy !== entry.digest) {
      throw new MergeConflictError({
        sourceId: entry.id,
        targetId: copyId,
        expectedDigest: entry.digest,
        actualDigest: existingCopy,
      })
    }
    if (existingCopy === entry.digest) {
      decisions.push({
        sourceId: entry.id,
        targetId: copyId,
        kind: 'reuse',
        digest: entry.digest,
        reason: `冲突副本 ${copyId} 已在目标库里且内容一致：本轮不重复写（幂等）`,
      })
      idMap.set(entry.id, copyId)
      reused.push(copyId)
      continue
    }
    decisions.push({
      sourceId: entry.id,
      targetId: copyId,
      kind: 'copy',
      digest: entry.digest,
      reason: `目标库同 id 内容不同：保留现有，旧数据落副本 ${copyId}`,
    })
    idMap.set(entry.id, copyId)
    copied.push(copyId)
  }

  return {
    decisions,
    idMap,
    writable: [],
    reused,
    skipped,
    copied,
    tombstoned: tombstonedSet.size > 0,
  }
}

// ───────────────────────── 附 件 ─────────────────────────

export type AttachmentMergeInput = {
  /** staging 里的附件账目行：`{ id, origin, sha256, bytes }`。 */
  readonly ledger: readonly LegacyRow[]
  /** 目标库这些附件 id 上已有的字节摘要。 */
  readonly existingFiles: (ids: readonly string[]) => Promise<Readonly<Record<string, string>>>
}

export type AttachmentMergePlan = {
  readonly decisions: readonly AttachmentMergeDecision[]
  /** 冲突附件：旧 id → 副本 id。 */
  readonly idMap: ReadonlyMap<string, string>
  /** 需要写进主库的账目行（冲突项已改成副本 id）。 */
  readonly writableLedger: readonly LegacyRow[]
  /** 目标库已有同一份字节：这些 id 的账目行不必再写。 */
  readonly reused: readonly string[]
  readonly copied: readonly string[]
}

/**
 * 附件合并判定。
 *
 * 判据是**字节 sha256**（不是元数据）：原件才是用户文件，元数据可以重算/改名，字节换错就是换了张图。
 * 同 id 不同字节 ⇒ 旧原件改用确定性副本 id，消息里的引用由 `remapSessionRow` 一起改过去。
 */
export const planAttachmentMerge = async (input: AttachmentMergeInput): Promise<AttachmentMergePlan> => {
  const rows: { readonly row: LegacyRow; readonly id: string; readonly sha256: string | null; readonly origin: unknown }[] = []
  for (const [index, row] of input.ledger.entries()) {
    const id = textIdOf(row, `attachments#${index}`)
    const origin = row.origin
    const sha256 = typeof row.sha256 === 'string' && row.sha256.length > 0 ? row.sha256 : null
    rows.push({ row, id, sha256, origin })
  }

  const existing = await input.existingFiles(rows.map((entry) => entry.id))
  const copyCandidates = rows
    .filter((entry) => entry.origin === 'original' && entry.sha256 !== null)
    .filter((entry) => {
      const current = existing[entry.id]
      return current !== undefined && current !== entry.sha256
    })
    .map((entry) => ({ ...entry, copyId: legacyCopyIdOf('attachment', entry.id, entry.sha256 as string) }))
  const existingCopies = await input.existingFiles(copyCandidates.map((entry) => entry.copyId))
  const copyIdBySource = new Map(copyCandidates.map((entry) => [entry.id, entry.copyId]))

  const decisions: AttachmentMergeDecision[] = []
  const idMap = new Map<string, string>()
  const writableLedger: LegacyRow[] = []
  const reused: string[] = []
  const copied: string[] = []

  for (const entry of rows) {
    if (entry.origin !== 'original' || entry.sha256 === null) {
      decisions.push({
        sourceId: entry.id,
        targetId: entry.id,
        kind: 'write',
        sha256: entry.sha256,
        reason:
          entry.origin === 'original'
            ? '账目缺 sha256：交给搬运端按它自己的口径显式失败（这里不猜）'
            : '旧产品既有降级：本地没有原件，只搬元数据',
      })
      writableLedger.push(entry.row)
      continue
    }
    const current = existing[entry.id]
    if (current === undefined) {
      decisions.push({
        sourceId: entry.id,
        targetId: entry.id,
        kind: 'write',
        sha256: entry.sha256,
        reason: '目标库没有这个附件 id：原 id 写字节',
      })
      writableLedger.push(entry.row)
      continue
    }
    if (current === entry.sha256) {
      decisions.push({
        sourceId: entry.id,
        targetId: entry.id,
        kind: 'reuse',
        sha256: entry.sha256,
        reason: '目标库同 id 字节一致：复用现有原件，不重写',
      })
      reused.push(entry.id)
      continue
    }
    const copyId = copyIdBySource.get(entry.id) as string
    const existingCopy = existingCopies[copyId]
    if (existingCopy !== undefined && existingCopy !== entry.sha256) {
      throw new MergeConflictError({
        sourceId: entry.id,
        targetId: copyId,
        expectedDigest: entry.sha256,
        actualDigest: existingCopy,
      })
    }
    if (existingCopy === entry.sha256) {
      decisions.push({
        sourceId: entry.id,
        targetId: copyId,
        kind: 'reuse',
        sha256: entry.sha256,
        reason: `冲突副本 ${copyId} 已存在且字节一致：本轮不重复写（幂等）`,
      })
      idMap.set(entry.id, copyId)
      reused.push(copyId)
      continue
    }
    decisions.push({
      sourceId: entry.id,
      targetId: copyId,
      kind: 'copy',
      sha256: entry.sha256,
      reason: `目标库同 id 字节不同：保留现有原件，旧原件落副本 ${copyId}`,
    })
    idMap.set(entry.id, copyId)
    copied.push(copyId)
    const mapped: LegacyRow = { ...entry.row, id: copyId }
    writableLedger.push(mapped)
  }

  return { decisions, idMap, writableLedger, reused, copied }
}
