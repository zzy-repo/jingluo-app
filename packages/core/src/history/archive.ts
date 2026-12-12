/**
 * F09 归档文档的编码 / 解码（纯计算，无 IO、无时钟）。
 *
 * 为什么自己定一层「文档」而不是直接读写 v3 ZIP 结构：本层要守的是**往返无损**与
 * **未知内容留位**（C06 / E10），这与具体容器（ZIP 条目名、图片路径规则）无关；容器
 * 适配（ZIP 读写与加密信封）已下沉到 `@jingluo/infrastructure/archive`，
 * 本层只吃「一串有序条目 + 字节」。
 *
 * 「清单必须在首位」这条防线由本文件的 `decodeArchive` 判定：读字节的那一层不认识
 * manifest.json 的含义，所以这条结构防线天然属于文档语义。
 *
 * 条目布局：
 *   manifest.json            必须第一个：里 archive 的格式版本与必需能力（C05 的判定依据）
 *   archive.json             文档本体（会话树 + 附件元数据 + 未知字段旁路槽）
 *   originals/<attachment_id>  原件字节（一个附件一条，路径由编码器派生，不接受外部指定）
 *
 * 规范化（键排序）让同一份文档的两次编码逐字节相等 —— 否则「导出 → 导入 → 再导出」
 * 的固定点断言只能靠 deepEqual 兜着，字节层面的漂移（键序、数字格式）会漏过去。
 */

import { historyFail } from './errors.js'
import type {
  ArchiveAttachment,
  ArchiveDocument,
  ArchiveEntry,
  ArchiveManifest,
  ArchiveMessage,
  ArchiveSession,
  JsonObject,
  LazyArchiveOriginal,
} from './types.js'

export const ARCHIVE_FORMAT_VERSION = 1
export const MANIFEST_PATH = 'manifest.json'
export const DOCUMENT_PATH = 'archive.json'
export const ORIGINAL_DIR = 'originals/'

/**
 * 本版认识的能力名。归档声明了这里没有的能力 = 未知**关键**格式 → 拒绝恢复（C05）。
 * 新增能力时必须同时提升 `ARCHIVE_FORMAT_VERSION`，否则旧客户端会把新归档当成可导入。
 */
export const SUPPORTED_FEATURES: readonly string[] = ['sessions', 'message-tree', 'attachments']

export const originalPathFor = (attachmentId: string): string => `${ORIGINAL_DIR}${attachmentId}`

const KNOWN_DOCUMENT_KEYS = ['formatVersion', 'requiredFeatures', 'sessions']
const KNOWN_SESSION_KEYS = ['id', 'title', 'rootMessageId', 'createdAt', 'updatedAt', 'messages']
const KNOWN_MESSAGE_KEYS = ['id', 'role', 'parentId', 'content', 'createdAt', 'attachments']
const KNOWN_ATTACHMENT_KEYS = ['id', 'name', 'mimeType', 'size', 'sha256', 'originalPath']

/** 规范化 JSON：对象键排序、数组保序、拒绝非有限数字（JSON 里不允许，写进去会变成 null）。 */
export const canonicalJson = (value: unknown): string => {
  if (value === null) {
    return 'null'
  }
  if (typeof value === 'string') {
    return JSON.stringify(value)
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      historyFail('archiveUnreadable', { reason: 'non-finite-number' })
    }
    return JSON.stringify(value)
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false'
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
  }
  return historyFail('archiveUnreadable', { reason: typeof value })
}

const encoder = new TextEncoder()

const bytesOf = (text: string): Uint8Array => encoder.encode(text)

const asRecord = (value: unknown, at: string): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    historyFail('archiveUnreadable', { at })
  }
  return value as Record<string, unknown>
}

const asArray = (value: unknown, at: string): readonly unknown[] => {
  if (!Array.isArray(value)) {
    historyFail('archiveUnreadable', { at })
  }
  return value
}

const asString = (value: unknown, at: string): string => {
  if (typeof value !== 'string') {
    historyFail('archiveUnreadable', { at })
  }
  return value
}

const asNumber = (value: unknown, at: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    historyFail('archiveUnreadable', { at })
  }
  return value
}

const asNullableString = (value: unknown, at: string): string | null => {
  if (value === null || value === undefined) {
    return null
  }
  return asString(value, at)
}

/** 取出「除已知字段外的键」，没有未知键时返回 undefined（干净的归档字节不变）。 */
const extrasOf = (record: Record<string, unknown>, known: readonly string[]): JsonObject | undefined => {
  const extraKeys = Object.keys(record).filter((key) => !known.includes(key))
  if (extraKeys.length === 0) {
    return undefined
  }
  const extras: JsonObject = {}
  for (const key of extraKeys) {
    extras[key] = record[key]
  }
  return extras
}

/** 把旁路槽摊回同层级：写回时未知键与其原位置一致，导出字节因此可复现。 */
const spreadExtras = (target: Record<string, unknown>, extras: JsonObject | undefined): Record<string, unknown> => {
  if (extras === undefined) {
    return target
  }
  for (const [key, value] of Object.entries(extras)) {
    if (!(key in target)) {
      target[key] = value
    }
  }
  return target
}

const attachmentToJson = (attachment: ArchiveAttachment): Record<string, unknown> =>
  spreadExtras(
    {
      id: attachment.id,
      name: attachment.name,
      mimeType: attachment.mimeType,
      size: attachment.size,
      sha256: attachment.sha256,
      ...(attachment.originalPath === undefined ? {} : { originalPath: attachment.originalPath }),
    },
    attachment.extras
  )

const messageToJson = (message: ArchiveMessage): Record<string, unknown> =>
  spreadExtras(
    {
      id: message.id,
      role: message.role,
      parentId: message.parentId,
      content: message.content,
      createdAt: message.createdAt,
      attachments: message.attachments.map(attachmentToJson),
    },
    message.extras
  )

const sessionToJson = (session: ArchiveSession): Record<string, unknown> =>
  spreadExtras(
    {
      id: session.id,
      title: session.title,
      rootMessageId: session.rootMessageId,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      messages: session.messages.map(messageToJson),
    },
    session.extras
  )

/**
 * 编码文档 → 有序条目。
 *
 * 原件路径**由编码器派生**（`originals/<id>`）：文档里残留的 `originalPath` 一律忽略重建，
 * 这样不可能产出「声明了路径却没有条目」的归档（那种包只有读取侧才发现自己是坏的）。
 * `originals` 里没有的附件就是缺原件（合法状态），不写条目、也不伪造空字节。
 */
export const encodeArchiveMetadataEntries = (
  doc: ArchiveDocument,
  presentOriginals: ReadonlySet<string>,
): readonly [ArchiveEntry, ArchiveEntry] => {
  const manifest: Record<string, unknown> = {
    formatVersion: ARCHIVE_FORMAT_VERSION,
    requiredFeatures: doc.requiredFeatures,
    ...(doc.extras ?? {}),
  }
  const sessions = doc.sessions.map((session) => ({
    ...session,
    messages: session.messages.map((message) => ({
      ...message,
      attachments: message.attachments.map((attachment) =>
        presentOriginals.has(attachment.id)
          ? { ...attachment, originalPath: originalPathFor(attachment.id) }
          : attachment
      ),
    })),
  }))
  const body: Record<string, unknown> = {
    formatVersion: ARCHIVE_FORMAT_VERSION,
    requiredFeatures: doc.requiredFeatures,
    sessions: sessions.map(sessionToJson),
  }
  if (doc.extras !== undefined) {
    for (const [key, value] of Object.entries(doc.extras)) {
      if (!(key in body)) {
        body[key] = value
      }
    }
  }
  return [
    { path: MANIFEST_PATH, bytes: bytesOf(canonicalJson(manifest)) },
    { path: DOCUMENT_PATH, bytes: bytesOf(canonicalJson(body)) },
  ]
}

export const encodeArchive = (
  doc: ArchiveDocument,
  originals: ReadonlyMap<string, Uint8Array> = new Map<string, Uint8Array>(),
  lazyOriginals?: ReadonlyMap<string, LazyArchiveOriginal>,
): readonly ArchiveEntry[] => {
  const present = new Set<string>([...originals.keys(), ...(lazyOriginals?.keys() ?? [])])
  const entries: ArchiveEntry[] = [...encodeArchiveMetadataEntries(doc, present)]
  const ids = [...present].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const id of ids) {
    const lazy = lazyOriginals?.get(id)
    if (lazy !== undefined) {
      entries.push({ path: originalPathFor(id), bytes: originals.get(id) ?? new Uint8Array(0), lazy })
      continue
    }
    const bytes = originals.get(id)
    if (bytes !== undefined) {
      entries.push({ path: originalPathFor(id), bytes })
    }
  }
  return entries
}

export type DecodedArchive = {
  manifest: ArchiveManifest
  document: ArchiveDocument
  /** 原件字节（按附件 id） */
  originals: ReadonlyMap<string, Uint8Array>
  /** 大包落盘懒读取原件（存在时导入事务按需单条读取，不在内存中同时展开全部原件） */
  lazyOriginals?: ReadonlyMap<string, LazyArchiveOriginal>
}

const parseJsonEntry = (entry: ArchiveEntry, at: string): unknown => {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(entry.bytes)
  } catch {
    return historyFail('archiveUnreadable', { at, reason: 'not-utf8' })
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    return historyFail('archiveUnreadable', { at, reason: 'invalid-json' })
  }
}

const checkManifest = (raw: unknown): ArchiveManifest => {
  const record = asRecord(raw, MANIFEST_PATH)
  const formatVersion = asNumber(record.formatVersion, `${MANIFEST_PATH}.formatVersion`)
  if (formatVersion !== ARCHIVE_FORMAT_VERSION) {
    // 高版本 = 本版不认识的必需格式（拒绝）；低版本 = 没有迁移路径（同样拒绝，不给「凑合读」的机会）
    historyFail('archiveFormatUnsupported', {
      found: formatVersion,
      supported: ARCHIVE_FORMAT_VERSION,
      kind: formatVersion > ARCHIVE_FORMAT_VERSION ? 'newer' : 'older',
    })
  }
  const features = asArray(record.requiredFeatures ?? [], `${MANIFEST_PATH}.requiredFeatures`).map((item, index) =>
    asString(item, `${MANIFEST_PATH}.requiredFeatures[${index}]`)
  )
  const unknown = features.filter((feature) => !SUPPORTED_FEATURES.includes(feature))
  if (unknown.length > 0) {
    historyFail('archiveFormatUnsupported', { unknown: unknown.join(','), supported: SUPPORTED_FEATURES.join(',') })
  }
  return { formatVersion, requiredFeatures: features }
}

const parseAttachment = (raw: unknown, at: string): ArchiveAttachment => {
  const record = asRecord(raw, at)
  const originalPath = record.originalPath
  return {
    id: asString(record.id, `${at}.id`),
    name: asString(record.name, `${at}.name`),
    mimeType: asString(record.mimeType, `${at}.mimeType`),
    size: asNumber(record.size, `${at}.size`),
    sha256: asNullableString(record.sha256, `${at}.sha256`),
    ...(originalPath === undefined ? {} : { originalPath: asString(originalPath, `${at}.originalPath`) }),
    extras: extrasOf(record, KNOWN_ATTACHMENT_KEYS),
  }
}

const parseMessage = (raw: unknown, at: string): ArchiveMessage => {
  const record = asRecord(raw, at)
  const role = asString(record.role, `${at}.role`)
  if (role !== 'user' && role !== 'assistant') {
    historyFail('archiveSessionInvalid', { at, reason: 'role' })
  }
  const typedRole: ArchiveMessage['role'] = role
  return {
    id: asString(record.id, `${at}.id`),
    role: typedRole,
    parentId: asNullableString(record.parentId, `${at}.parentId`),
    content: asString(record.content, `${at}.content`),
    createdAt: asNumber(record.createdAt, `${at}.createdAt`),
    attachments: asArray(record.attachments ?? [], `${at}.attachments`).map((item, index) =>
      parseAttachment(item, `${at}.attachments[${index}]`)
    ),
    extras: extrasOf(record, KNOWN_MESSAGE_KEYS),
  }
}

const parseSession = (raw: unknown, at: string): ArchiveSession => {
  const record = asRecord(raw, at)
  return {
    id: asString(record.id, `${at}.id`),
    title: asNullableString(record.title, `${at}.title`),
    rootMessageId: asNullableString(record.rootMessageId, `${at}.rootMessageId`),
    createdAt: asNumber(record.createdAt, `${at}.createdAt`),
    updatedAt: asNumber(record.updatedAt, `${at}.updatedAt`),
    messages: asArray(record.messages ?? [], `${at}.messages`).map((item, index) =>
      parseMessage(item, `${at}.messages[${index}]`)
    ),
    extras: extrasOf(record, KNOWN_SESSION_KEYS),
  }
}

/**
 * 解码条目 → 文档 + 原件字节。
 *
 * 这里只做**结构**判定（manifest 首位、版本/能力、JSON 形状）；路径安全与体积上限在
 * `inspectArchive` 里做 —— 那一步必须在解码之前跑，才能在「读进内存」之前拒绝炸弹。
 */
export const decodeArchive = (entries: readonly ArchiveEntry[]): DecodedArchive => {
  if (entries.length === 0) {
    historyFail('archiveUnreadable', { reason: 'empty' })
  }
  const first = entries[0]
  if (first === undefined || first.path !== MANIFEST_PATH) {
    historyFail('archiveManifestNotFirst', { found: first?.path ?? '', expected: MANIFEST_PATH })
  }
  const manifest = checkManifest(parseJsonEntry(first, MANIFEST_PATH))
  const documentEntry = entries.find((entry) => entry.path === DOCUMENT_PATH)
  if (documentEntry === undefined) {
    historyFail('archiveUnreadable', { missing: DOCUMENT_PATH })
  }
  const body = asRecord(parseJsonEntry(documentEntry, DOCUMENT_PATH), DOCUMENT_PATH)
  const sessions = asArray(body.sessions ?? [], `${DOCUMENT_PATH}.sessions`).map((item, index) =>
    parseSession(item, `${DOCUMENT_PATH}.sessions[${index}]`)
  )
  const doc: ArchiveDocument = {
    formatVersion: manifest.formatVersion,
    requiredFeatures: manifest.requiredFeatures,
    sessions,
    extras: extrasOf(body, KNOWN_DOCUMENT_KEYS),
  }
  const originals = new Map<string, Uint8Array>()
  const lazyOriginals = new Map<string, LazyArchiveOriginal>()
  const byPath = new Map(entries.map((entry) => [entry.path, entry]))
  for (const session of sessions) {
    for (const message of session.messages) {
      for (const attachment of message.attachments) {
        if (attachment.originalPath === undefined) {
          continue
        }
        if (attachment.originalPath !== originalPathFor(attachment.id)) {
          // 附件只能引用自己 id 对应的条目：允许任意路径就等于允许「借」别人的原件
          historyFail('archiveAttachmentReferenceInvalid', {
            attachmentId: attachment.id,
            path: attachment.originalPath,
          })
        }
        const entry = byPath.get(attachment.originalPath)
        if (entry === undefined) {
          // 声明了路径却没有条目 = 归档被截断，而不是「缺原件」（缺原件不写路径）
          historyFail('archiveUnreadable', { missing: attachment.originalPath })
        }
        originals.set(attachment.id, entry.bytes)
        if (entry.lazy !== undefined) {
          lazyOriginals.set(attachment.id, entry.lazy)
        }
      }
    }
  }
  return {
    manifest,
    document: doc,
    originals,
    ...(lazyOriginals.size === 0 ? {} : { lazyOriginals }),
  }
}
