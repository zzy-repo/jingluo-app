/**
 * W8-14：永久删除 / 注销擦除合同 —— 墓碑、引用闭包回收、密钥材料密码学擦除、恢复不复活。
 *
 * 依据：jingluo-refactor-v1.3 10 §5.6（永久删除 / 注销）、DS06（墓碑与回收）、DS07（密码学擦除）、
 * B12（注销后恢复旧归档不得复活正文）。
 *
 * 为什么是「墓碑 + 判定」而不是「删完就完事」：删除只让当前视图看不到数据，备份 / 归档 / 缓存里仍有
 * 同一份字节。只要恢复路径还按「归档里有什么就恢复什么」执行，一次「注销 → 恢复旧备份」就能把刚擦掉的
 * 正文装回来 —— 这正是 B12 的失效形态。所以删除必须留下**可判定的记录**（墓碑），恢复前必须先过
 * 墓碑判定才允许写回。
 *
 * 三层防护各管一段，缺一段就有洞：
 *   1. 墓碑（{@link DeletionTombstone} + {@link evaluateRestoreGate}）：对象级 / scope 级删除留痕，
 *      恢复前逐对象判定。一切「判定不了」的情况（墓碑版本未知、scope 缺失、密钥环读不到）一律按
 *      「已删」处理 —— 失败关闭：宁可拒绝恢复，也不复活。
 *   2. 引用闭包回收（{@link planReferenceClosureReclaim}）：删会话时把「只被它引用」的附件 / 资源
 *      一并回收。否则会话删了、附件字节还在库里，墓碑只能挡视图挡不住字节。
 *   3. 密钥材料擦除（{@link eraseKeyVersions} + 代可读性判定）：删掉某代密钥版本后该代密文在密码学上
 *      不可解，即使有人在存储层把整代字节复制到别处也读不出正文。这是唯一能穿透「备份副本已经在别处」
 *      的防护，前两层只对「我们自己的存储」有效。
 *
 * 本模块不读时钟、不读随机源、不碰任何存储：删除时刻由调用方注入（`deletedAt`），端口由调用方装配。
 */

import { normalizeScopeId } from './scopeIsolation.js'

/** 墓碑格式版本。新增字段要 bump 它；读取时版本不符一律拒绝（见 {@link readTombstone}）。 */
export const DELETION_TOMBSTONE_VERSION = 1

export type ObjectKind = 'session' | 'file' | 'asset'

const OBJECT_KINDS: readonly ObjectKind[] = ['session', 'file', 'asset']

/**
 * 删除原因。`account-delete` 是注销（scope 级 + 对象级都写），`reference-collect` 是闭包回收 ——
 * 它必须和「用户主动删了这个附件」区分开：审计时要能回答「这份字节为什么没了」。
 */
export type DeletionReason = 'session-delete' | 'account-delete' | 'reference-collect'

const DELETION_REASONS: readonly DeletionReason[] = ['session-delete', 'account-delete', 'reference-collect']

/**
 * 失败关闭的原因码。恢复路径把这些码翻译成用户能理解的拒绝理由；
 * `key-erase-unverified` 是「端口谎报擦除」—— 唯一一个在擦除**之后**才可能出现的码。
 */
export type DeletionContractCode =
  | 'tombstone-shape'
  | 'tombstone-version'
  | 'object-ref-invalid'
  | 'scope-unknown'
  | 'scope-mismatch'
  | 'scope-erased'
  | 'restore-point-erased'
  | 'restore-point-empty'
  | 'key-ring-unreadable'
  | 'key-erased'
  | 'generation-missing'
  | 'key-erase-unverified'
  | 'empty-batch'

export class DeletionContractError extends Error {
  readonly code: DeletionContractCode

  constructor(code: DeletionContractCode, detail: string) {
    super(`deletion contract (${code}): ${detail}`)
    this.name = 'DeletionContractError'
    this.code = code
  }
}

const uniqSorted = (values: readonly string[]): string[] => [...new Set(values)].sort()

const requireNonEmpty = (raw: unknown, what: string): string => {
  if (typeof raw !== 'string') {
    throw new DeletionContractError('tombstone-shape', `${what} must be a string`)
  }
  const trimmed = raw.trim()
  if (trimmed === '') {
    throw new DeletionContractError('tombstone-shape', `${what} must not be empty`)
  }
  return trimmed
}

/**
 * scope 必须已知才允许写墓碑 / 判恢复。未知（缺字段、空串、非字符串）时不能「随便挑一个默认账号」：
 * 那会把 A 的删除记成 B 的，或者把 A 的正文恢复进 B 的库 —— 两种都是数据事故。
 */
const requireScopeId = (raw: unknown, what: string): string => {
  const scope = normalizeScopeId(raw)
  if (scope === null) {
    throw new DeletionContractError('scope-unknown', `${what} does not identify an account scope`)
  }
  return scope
}

const requireTime = (raw: unknown): number => {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new DeletionContractError('tombstone-shape', 'deletedAt must be a finite number')
  }
  return raw
}

const requireReason = (raw: unknown): DeletionReason => {
  if (typeof raw !== 'string' || !DELETION_REASONS.includes(raw as DeletionReason)) {
    throw new DeletionContractError('tombstone-shape', 'unknown deletion reason')
  }
  return raw as DeletionReason
}

/** 对象 id 的唯一定义：`session:<id>` / `file:<id>` / `asset:<key>`（与快照 manifest 的 objects 同口径）。 */
export const objectRef = (kind: ObjectKind, id: string): string => `${kind}:${requireNonEmpty(id, `${kind}.id`)}`

export const parseObjectRef = (raw: unknown): { kind: ObjectKind; id: string } | null => {
  if (typeof raw !== 'string') {
    return null
  }
  const at = raw.indexOf(':')
  if (at <= 0 || at === raw.length - 1) {
    return null
  }
  const kind = raw.slice(0, at)
  if (!OBJECT_KINDS.includes(kind as ObjectKind)) {
    return null
  }
  return { kind: kind as ObjectKind, id: raw.slice(at + 1) }
}

const requireObjectRef = (raw: unknown, what: string): string => {
  const parsed = parseObjectRef(raw)
  if (parsed === null) {
    throw new DeletionContractError('object-ref-invalid', `${what} is not a session:/file:/asset: ref`)
  }
  return objectRef(parsed.kind, parsed.id)
}

/**
 * 一条墓碑记录。
 *
 * `kind: 'scope'` 是注销墓碑：整个账号 scope 视为已擦除，判定时不必逐对象命中；
 * `collected` 记录「这一条墓碑带走了哪些对象」，让审计能回答「到底删了什么」——
 * 光有 scope 墓碑只能说「某个账号没了」，说不出丢了哪些正文。
 */
export type DeletionTombstone = {
  version: number
  kind: 'object' | 'scope'
  /** `kind === 'object'` 时的对象 id；`kind === 'scope'` 时为 `null`。 */
  objectId: string | null
  reason: DeletionReason
  /** 删除时刻（毫秒），由调用方注入。 */
  deletedAt: number
  /** 墓碑只在自己所属的账号内生效；跨账号不共享（否则一个账号删东西会毁掉另一个账号的备份）。 */
  scopeId: string
  collected: readonly string[]
}

export type ObjectTombstoneInput = {
  objectId: unknown
  reason: unknown
  deletedAt: unknown
  scopeId: unknown
  collected?: readonly unknown[]
}

export const objectTombstone = (input: ObjectTombstoneInput): DeletionTombstone => ({
  version: DELETION_TOMBSTONE_VERSION,
  kind: 'object',
  objectId: requireObjectRef(input.objectId, 'objectId'),
  reason: requireReason(input.reason),
  deletedAt: requireTime(input.deletedAt),
  scopeId: requireScopeId(input.scopeId, 'scopeId'),
  collected: uniqSorted((input.collected ?? []).map((entry) => requireObjectRef(entry, 'collected'))),
})

export type ScopeTombstoneInput = {
  deletedAt: unknown
  scopeId: unknown
  collected?: readonly unknown[]
}

export const scopeTombstone = (input: ScopeTombstoneInput): DeletionTombstone => ({
  version: DELETION_TOMBSTONE_VERSION,
  kind: 'scope',
  objectId: null,
  reason: 'account-delete',
  deletedAt: requireTime(input.deletedAt),
  scopeId: requireScopeId(input.scopeId, 'scopeId'),
  collected: uniqSorted((input.collected ?? []).map((entry) => requireObjectRef(entry, 'collected'))),
})

/**
 * 从存储读回的墓碑必须重新校验：落盘字节可能来自旧版本、被截断、或被手改。
 * 版本不认识就拒绝，而不是「按现有字段尽量读」—— 猜字段等于给复活留后门。
 */
export const readTombstone = (raw: unknown): DeletionTombstone => {
  if (raw === null || typeof raw !== 'object') {
    throw new DeletionContractError('tombstone-shape', 'tombstone must be an object')
  }
  const source = raw as {
    version?: unknown
    kind?: unknown
    objectId?: unknown
    reason?: unknown
    deletedAt?: unknown
    scopeId?: unknown
    collected?: unknown
  }
  if (source.version !== DELETION_TOMBSTONE_VERSION) {
    throw new DeletionContractError('tombstone-version', 'unsupported tombstone version')
  }
  if (source.collected !== undefined && !Array.isArray(source.collected)) {
    throw new DeletionContractError('tombstone-shape', 'collected must be an array')
  }
  const collected: readonly unknown[] = Array.isArray(source.collected) ? (source.collected as readonly unknown[]) : []
  if (source.kind === 'scope') {
    if (source.objectId !== null && source.objectId !== undefined) {
      throw new DeletionContractError('tombstone-shape', 'scope tombstone must not carry an object id')
    }
    return scopeTombstone({ deletedAt: source.deletedAt, scopeId: source.scopeId, collected })
  }
  if (source.kind !== 'object') {
    throw new DeletionContractError('tombstone-shape', 'tombstone kind must be object or scope')
  }
  return objectTombstone({
    objectId: source.objectId,
    reason: source.reason,
    deletedAt: source.deletedAt,
    scopeId: source.scopeId,
    collected,
  })
}

export type TombstoneIndex = {
  /** 整账号被注销的 scope。 */
  erasedScopes: ReadonlySet<string>
  /** scope → 已删对象 id 集合。 */
  objects: ReadonlyMap<string, ReadonlySet<string>>
}

export const tombstoneIndex = (raw: readonly unknown[]): TombstoneIndex => {
  const erasedScopes = new Set<string>()
  const objects = new Map<string, Set<string>>()
  const addObjects = (scopeId: string, ids: readonly string[]): void => {
    if (ids.length === 0) {
      return
    }
    const bucket = objects.get(scopeId) ?? new Set<string>()
    for (const id of ids) {
      bucket.add(id)
    }
    objects.set(scopeId, bucket)
  }
  for (const entry of raw) {
    const tombstone = readTombstone(entry)
    if (tombstone.kind === 'scope') {
      erasedScopes.add(tombstone.scopeId)
      // scope 墓碑上的 collected 也登记成对象级：即使 scope 级判定将来被放宽，对象级仍然挡着（双保险）。
      addObjects(tombstone.scopeId, tombstone.collected)
      continue
    }
    addObjects(tombstone.scopeId, tombstone.objectId === null ? [] : [tombstone.objectId])
  }
  return { erasedScopes, objects }
}

/** 判定某 scope 下某对象是否已删。scope 必须由调用方给出（不在这里猜）。 */
export const isObjectTombstoned = (index: TombstoneIndex, scopeId: string, objectId: string): boolean => {
  if (index.erasedScopes.has(scopeId)) {
    return true
  }
  return index.objects.get(scopeId)?.has(objectId) === true
}

export type SessionRef = {
  id: string
  files?: readonly string[]
  assets?: readonly string[]
}

export type ReclaimInput = {
  sessions: readonly SessionRef[]
  fileIds: readonly string[]
  assetIds: readonly string[]
  deleteSessionIds: readonly string[]
  scopeId: unknown
  deletedAt: unknown
}

export type ReclaimPlan = {
  removedSessions: readonly string[]
  removedFiles: readonly string[]
  removedAssets: readonly string[]
  /** 被删会话引用过、但存活会话仍引用 ⇒ 必须保留（不能因为「它挂在被删会话上」就删掉别人的数据）。 */
  retainedFiles: readonly string[]
  retainedAssets: readonly string[]
  /** 要求删除但图里根本没有的会话 id：照样留墓碑，避免将来恢复旧归档把它带回来。 */
  unknownSessionIds: readonly string[]
  tombstones: readonly DeletionTombstone[]
}

/**
 * 按引用闭包回收（DS06）。
 *
 * 口径：**先算出「删除之后还有谁可达」，不可达的对象一律回收**。只删「被删会话引用过的」是不够的 ——
 * 会话之间共享附件时那会误删别人的数据；只删会话不删附件则会留下孤儿字节（墓碑挡得住视图，
 * 挡不住 `files` 表里那份真实字节）。
 */
export const planReferenceClosureReclaim = (input: ReclaimInput): ReclaimPlan => {
  const scopeId = requireScopeId(input.scopeId, 'scopeId')
  const deletedAt = requireTime(input.deletedAt)
  if (input.deleteSessionIds.length === 0) {
    throw new DeletionContractError('empty-batch', 'deleteSessionIds is empty')
  }

  const seen = new Set<string>()
  const sessions = input.sessions.map((session) => {
    const id = requireNonEmpty(session.id, 'session.id')
    if (seen.has(id)) {
      throw new DeletionContractError('tombstone-shape', 'duplicate session id in object graph')
    }
    seen.add(id)
    return {
      id,
      files: (session.files ?? []).map((entry) => requireNonEmpty(entry, 'session.files[]')),
      assets: (session.assets ?? []).map((entry) => requireNonEmpty(entry, 'session.assets[]')),
    }
  })

  const targets = uniqSorted(input.deleteSessionIds.map((entry) => requireNonEmpty(entry, 'deleteSessionIds[]')))
  const targetSet = new Set(targets)
  const removed = sessions.filter((session) => targetSet.has(session.id))
  const survivors = sessions.filter((session) => !targetSet.has(session.id))

  const liveFiles = new Set<string>()
  const liveAssets = new Set<string>()
  for (const session of survivors) {
    for (const id of session.files) {
      liveFiles.add(id)
    }
    for (const id of session.assets) {
      liveAssets.add(id)
    }
  }

  const allFiles = uniqSorted(input.fileIds.map((entry) => requireNonEmpty(entry, 'fileIds[]')))
  const allAssets = uniqSorted(input.assetIds.map((entry) => requireNonEmpty(entry, 'assetIds[]')))
  const removedFiles = allFiles.filter((id) => !liveFiles.has(id))
  const removedAssets = allAssets.filter((id) => !liveAssets.has(id))

  const referencedFiles = uniqSorted(removed.flatMap((session) => session.files))
  const referencedAssets = uniqSorted(removed.flatMap((session) => session.assets))
  const retainedFiles = referencedFiles.filter((id) => liveFiles.has(id))
  const retainedAssets = referencedAssets.filter((id) => liveAssets.has(id))

  const tombstones: DeletionTombstone[] = []
  for (const id of targets) {
    const session = removed.find((candidate) => candidate.id === id)
    tombstones.push(
      objectTombstone({
        objectId: objectRef('session', id),
        reason: 'session-delete',
        deletedAt,
        scopeId,
        collected: session === undefined
          ? []
          : [...session.files.map((f) => objectRef('file', f)), ...session.assets.map((a) => objectRef('asset', a))],
      })
    )
  }
  for (const id of removedFiles) {
    tombstones.push(objectTombstone({ objectId: objectRef('file', id), reason: 'reference-collect', deletedAt, scopeId }))
  }
  for (const id of removedAssets) {
    tombstones.push(objectTombstone({ objectId: objectRef('asset', id), reason: 'reference-collect', deletedAt, scopeId }))
  }

  return {
    removedSessions: removed.map((session) => session.id).sort(),
    removedFiles,
    removedAssets,
    retainedFiles,
    retainedAssets,
    unknownSessionIds: targets.filter((id) => !seen.has(id)),
    tombstones: [...tombstones].sort((a, b) => (a.objectId ?? '').localeCompare(b.objectId ?? '')),
  }
}

export type AccountErasureInput = {
  scopeId: unknown
  deletedAt: unknown
  objectIds: readonly unknown[]
  keyVersions: readonly unknown[]
}

export type AccountErasurePlan = {
  scopeId: string
  tombstones: readonly DeletionTombstone[]
  /** 需要就地擦除的密钥版本（空数组 = 该账号没有加密材料，只有明文对象）。 */
  keyVersions: readonly string[]
}

/** 注销擦除计划：scope 墓碑 + 逐对象墓碑（审计要能说出「丢了哪些正文」）+ 待擦密钥版本。 */
export const planAccountErasure = (input: AccountErasureInput): AccountErasurePlan => {
  const scopeId = requireScopeId(input.scopeId, 'scopeId')
  const deletedAt = requireTime(input.deletedAt)
  const objectIds = uniqSorted(input.objectIds.map((entry) => requireObjectRef(entry, 'objectIds[]')))
  const keyVersions = uniqSorted(input.keyVersions.map((entry) => requireNonEmpty(entry, 'keyVersions[]')))
  if (objectIds.length === 0 && keyVersions.length === 0) {
    // 空注销是调用方的 bug。静默成功会让人以为数据已经没了，这是最坏的一种「伪成功」。
    throw new DeletionContractError('empty-batch', 'account erasure lists neither objects nor key versions')
  }
  return {
    scopeId,
    tombstones: [
      scopeTombstone({ scopeId, deletedAt, collected: objectIds }),
      ...objectIds.map((id) => objectTombstone({ objectId: id, reason: 'account-delete', deletedAt, scopeId })),
    ],
    keyVersions,
  }
}

/**
 * 密钥材料端口。实现必须**就地覆写后删除**（真机后端见 `platform/secureStore`）：
 * 只把索引项标记成「已删除」而材料还在，等于没擦 —— 复制走材料的人照样能解开备份。
 */
export interface KeyMaterialPort {
  listKeyVersions(): Promise<readonly string[]>
  eraseKeyVersion(keyVersion: string): Promise<void>
  /** 材料不存在返回 `undefined`（或空串）；端口故障照原样上抛，不吞成「已擦除」。 */
  readKeyMaterial(keyVersion: string): Promise<string | undefined>
}

export type KeyErasureResult = {
  erased: readonly string[]
  remaining: readonly string[]
}

/**
 * 擦除密钥版本，并**验证真的擦掉了**。
 *
 * 为什么要读回验证：擦除是唯一不可逆的一步，端口「说擦了但没擦」必须当失败处理 ——
 * 否则用户看到「已注销」，备份却还能被同一台设备上的旧版本密钥解开。
 */
export const eraseKeyVersions = async (
  port: KeyMaterialPort,
  keyVersions: readonly unknown[]
): Promise<KeyErasureResult> => {
  const wanted = uniqSorted(keyVersions.map((entry) => requireNonEmpty(entry, 'keyVersions[]')))
  if (wanted.length === 0) {
    throw new DeletionContractError('empty-batch', 'no key version to erase')
  }
  for (const version of wanted) {
    await port.eraseKeyVersion(version)
    const left = await port.readKeyMaterial(version)
    if (typeof left === 'string' && left.length > 0) {
      throw new DeletionContractError('key-erase-unverified', 'key material still readable after erase')
    }
  }
  const remaining = [...(await port.listKeyVersions())]
  if (wanted.some((version) => remaining.includes(version))) {
    throw new DeletionContractError('key-erase-unverified', 'key version still listed after erase')
  }
  return { erased: wanted, remaining }
}

/** 快照代及其密钥版本声明。`null` = 未加密的明文代；`undefined` = 归档没声明 ⇒ 判定不了。 */
export type SealedGenerationRef = {
  backupId: string
  keyVersion: string | null | undefined
}

const isGenerationReadable = (ref: SealedGenerationRef, available: ReadonlySet<string>): boolean => {
  if (ref.keyVersion === null) {
    // 明文代（迁移期）不依赖密钥材料，但它的正文本来也没被擦除保护，只能靠墓碑挡。
    return true
  }
  if (typeof ref.keyVersion !== 'string' || ref.keyVersion === '') {
    return false
  }
  return available.has(ref.keyVersion)
}

export type RestoreGateInput = {
  /** 当前活动账号 scope；未知就不许恢复。 */
  activeScopeId: unknown
  /** 归档自带的 scope 声明；旧备份没有该字段 ⇒ 不可判定 ⇒ 拒绝。 */
  archiveScopeId: unknown
  /** 归档里准备写回的对象 id。 */
  objectIds: readonly unknown[]
  generations: readonly SealedGenerationRef[]
  /** 用户选定的代；给出时必须可解。 */
  chosenBackupId?: string
  /** 从存储读回的墓碑（`unknown[]`：落盘字节一律重新校验）。 */
  tombstones: readonly unknown[]
  /** 当前密钥环里的版本。`undefined` = 读不到 ⇒ 无法排除「已被擦除」，一律拒绝。 */
  availableKeyVersions: readonly string[] | undefined
}

export type RestoreGateVerdict = {
  allowed: boolean
  reasons: readonly DeletionContractCode[]
  scopeId: string | null
  restoredObjectIds: readonly string[]
  droppedObjectIds: readonly string[]
  droppedGenerations: readonly string[]
}

/**
 * 恢复前判定（B12 的核心）。返回判定而不抛错，是为了让 UI 能一次列出**全部**拒绝理由；
 * 真正执行恢复的一方必须调 {@link assertRestoreAllowed}，否则就等于没有这道门。
 */
export const evaluateRestoreGate = (input: RestoreGateInput): RestoreGateVerdict => {
  const reasons: DeletionContractCode[] = []
  const activeScope = normalizeScopeId(input.activeScopeId)
  const archiveScope = normalizeScopeId(input.archiveScopeId)

  if (activeScope === null) {
    reasons.push('scope-unknown')
  }
  if (archiveScope === null) {
    reasons.push('scope-unknown')
  }
  if (activeScope !== null && archiveScope !== null && activeScope !== archiveScope) {
    reasons.push('scope-mismatch')
  }

  // 墓碑解析放在判定最前面：版本未知时这里直接抛（无法判定 = 不能恢复），不做任何降级。
  const index = tombstoneIndex(input.tombstones)
  if (activeScope !== null && index.erasedScopes.has(activeScope)) {
    reasons.push('scope-erased')
  }

  const requested: string[] = []
  for (const raw of input.objectIds) {
    if (parseObjectRef(raw) === null) {
      reasons.push('object-ref-invalid')
      continue
    }
    requested.push(requireObjectRef(raw, 'objectIds[]'))
  }
  const uniqueRequested = uniqSorted(requested)

  const restoredObjectIds: string[] = []
  const droppedObjectIds: string[] = []
  for (const id of uniqueRequested) {
    if (activeScope !== null && isObjectTombstoned(index, activeScope, id)) {
      droppedObjectIds.push(id)
    } else {
      restoredObjectIds.push(id)
    }
  }
  if (uniqueRequested.length === 0) {
    // 空归档恢复会清空现场：没有对象可恢复的「恢复」一律拒绝，不静默写空库。
    reasons.push('restore-point-empty')
  } else if (restoredObjectIds.length === 0) {
    reasons.push('restore-point-erased')
  }

  const available = input.availableKeyVersions
  if (available === undefined) {
    reasons.push('key-ring-unreadable')
  }
  const availableSet = new Set((available ?? []).map((entry) => requireNonEmpty(entry, 'availableKeyVersions[]')))
  if (input.generations.length === 0) {
    reasons.push('generation-missing')
  }
  const droppedGenerations = input.generations
    .filter((generation) => available === undefined || !isGenerationReadable(generation, availableSet))
    .map((generation) => generation.backupId)
  if (available !== undefined && input.generations.length > 0 && droppedGenerations.length === input.generations.length) {
    // 每一代都用已擦除的密钥加密 ⇒ 归档里的字节仍在，但已经不可解 —— 这正是密码学擦除要的效果。
    reasons.push('key-erased')
  }
  if (input.chosenBackupId !== undefined) {
    const chosen = input.generations.find((generation) => generation.backupId === input.chosenBackupId)
    if (chosen === undefined) {
      reasons.push('generation-missing')
    } else if (available === undefined || !isGenerationReadable(chosen, availableSet)) {
      reasons.push('key-erased')
    }
  }

  const uniqueReasons = [...new Set(reasons)]
  return {
    allowed: uniqueReasons.length === 0,
    reasons: uniqueReasons,
    scopeId: activeScope,
    restoredObjectIds: uniqueReasons.length === 0 ? restoredObjectIds : [],
    droppedObjectIds,
    droppedGenerations,
  }
}

/** 真正执行恢复的一方必须过这道门：未通过就抛错，任何「先写一半再说」的路径都不成立。 */
export const assertRestoreAllowed = (verdict: RestoreGateVerdict): RestoreGateVerdict => {
  if (!verdict.allowed) {
    const code = verdict.reasons[0] ?? 'scope-unknown'
    throw new DeletionContractError(code, `restore refused: ${verdict.reasons.join(',')}`)
  }
  return verdict
}
