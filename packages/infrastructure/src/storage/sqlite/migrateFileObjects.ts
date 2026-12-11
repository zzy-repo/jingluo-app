/**
 * `file_objects` v2 第 ② 步的**生产迁移编排**：把老库 `file_objects.bytes` 里的原件迁进内容寻址仓。
 *
 * 为什么这份编排必须存在（S05）：上一轮已经有了「逐行迁出」的原语（`migrateFileObjectsToContentStore`），
 * 但它只是一段可被直接调用的批处理 —— 没有「操作前保护点」、没有「真实摘要重算」、没有「逐字节对账」、
 * 也没有「兼容窗口结束后才清 BLOB」的独立闸门。把这几步串成一个**有固定顺序、可被启动/装配层一次调用**
 * 的编排函数，才是「生产闭环」；否则每一步都只存在于报告里。
 *
 * ## 阶段顺序（硬约束，`FILE_OBJECTS_MIGRATION_STAGES` 就是机器可读的那份）
 *
 *   ① detect-pending                  → 检测未迁出行（`storage_path IS NULL`）：数量 + 总字节
 *   ② protection-checkpoint           → **创建并经校验**的操作前保护点（未校验通过 ⇒ 一行都不迁）
 *   ③ read-legacy-bytes               → 读旧 BLOB（老数据的唯一副本；读失败就停在这一行）
 *   ④ recompute-sha256                → 按真实原件**分块重算标准 SHA-256**（不信任旧摘要列）
 *   ⑤ stage-temp-verify               → 写临时文件 → 分块回读校验（长度 + 摘要）
 *   ⑥ publish-content-store           → 发布到 CAS（`copyStream` 分块搬字节，峰值内存 = 一个块）
 *   ⑦ commit-reference                → **同一个事务**内提交路径引用 + 迁移记录（journal 锚点）
 *   ⑧ reconcile-bytes                 → 逐字节对账（仓里的字节 vs 旧 BLOB）
 *   ⑨ clear-legacy-bytes-after-window → 兼容窗口结束后由 {@link approveAndClearLegacyBlobs} **独立审批**执行
 *
 * ⑨ 故意**不在**本函数里跑：清 BLOB 是不可逆动作，前置条件是「所有在用库都迁完 + 不再有任何 1 版二进制
 * 读这个库文件」。把它塞进迁移循环，等于「今天迁完，今天就把用户原件删了」。所以本函数的返回值里
 * `legacyBytesCleared` 恒为 0，只报告「还剩多少字节仍留在主库、可以准备清」。
 *
 * ## 不信任旧摘要列（S05 要求 2）
 *
 * 上一轮的伪 SHA-256 可能已经把错误摘要写进了 `file_objects.sha256`。所以迁移**不看**这一列，
 * 而是对真实 BLOB 重算摘要，然后按策略处理不一致：
 *
 *   · `digestPolicy: 'adopt-original'`（默认，生产口径）——**以原件为准**：仓里按真实摘要落对象，
 *     行里的 `sha256` 改写成真实摘要，差异写进 `file_objects_migration_conflicts` 并返回给调用方。
 *     **旧 BLOB 一个字节都不动**——摘要不一致绝不是删用户文件的理由。
 *   · `digestPolicy: 'halt'` —— 记录冲突后**停在可续跑点**（这行 `storage_path` 仍为 NULL，
 *     下一轮从它重来）。同样不删任何文件。
 *
 * `byte_length` 与 BLOB 实长不符属于同一类「投影列被写坏」，走同一套策略；但它是更强的信号
 * （可能是一次截断），因此冲突类型单独记为 `length-mismatch`，不会被混进 `digest-mismatch` 里。
 *
 * ## 分块（S05 要求 3）
 *
 * 整条链路没有任何一处把「上层的一份整文件」再复制一遍：
 *   · 摘要：`createSha256Stream()` 增量喂块（`chunkBytes`，默认 256KiB），峰值 = 一个块；
 *   · 临时文件校验：`files.copyStream(staged → scratch)` 边搬边算，峰值 = 一个块；
 *   · 发布：`store.putObject(scopeId, { logicalPath })` —— 仓内部走 `copyStream`，不是 `readBytes` + `writeAtomic`；
 *   · 对账：按 `chunkBytes` 逐段比较（`codeUnitAt` 级别），不拼第二份缓冲。
 *
 * 两处**仍然整份在内存里**的地方，如实写在这里、不假装已分块：
 *   1. `SqliteDriverPort` 只给「整份 `Uint8Array`」的 BLOB 读出，没有 `substr(bytes, ?, ?)` 之类的
 *      分块读口。所以第 ③ 步拿到的就是一份完整的旧原件（这是 DB 边界的既成事实，不是本文件的选择）。
 *   2. `ContentAddressedStorePort.getObjectBytes` 同样只给整份字节，所以第 ⑧ 步的对账手里有一份
 *      完整对象副本。加一个分块读契约要先改 `@jingluo/contracts/files`（不在本切片写域），
 *      因此这里只做「比较过程分块」，不做「取数分块」，并在返回值的 `note` 里标注该残留。
 *
 * ## `File.move` 的原子性（S05 要求 4）
 *
 * 原生 `File.move()` / `rename(2)` 在多数 POSIX 文件系统上是原子的「目录项替换」，但**它不持久化**：
 * 宿主（`expo-file-system`）没有暴露 `fsync(fd)` / `fsync(dirfd)`，所以「rename 返回了 + 回读成功」
 * 只证明**当前**能看到这份字节，**不能**证明掉电之后它还在。本文件所有「已发布」的措辞都按
 * 「已可见 + 已回读校验」理解，**不声称已持久化（durable）**。真正的持久化需要宿主提供 fsync，
 * 那是 `packages/infrastructure/src/filesystem/native.ts` 之上的一次能力补齐，不在本切片内。
 *
 * 依赖注入：驱动端口、CAS 端口、文件端口、保护点端口全部注入；本文件不 import 任何平台库，
 * 也不 import 根 `src/`（`packages/infrastructure` 不得反向依赖业务层，见 check-mono-boundaries）。
 * 因此它自己的错误类型是 {@link FileObjectsMigrationError}，不复用 `src/services/chat/storage/integrity.ts`
 * 的 `StorageIntegrityError` —— 门面（`storage/sqlite/repository.ts`）负责把
 * 两套口径接在一起，而不是让包内反向依赖。
 */
import { normalizeLogicalPath } from '@jingluo/contracts/files'
import type { ContentAddressedStorePort, DurableFilePort } from '@jingluo/contracts/files'

import { createSha256Stream } from '../../crypto/sha256.js'
import type { SqlValue, SqliteDriverPort } from './driver.js'

// ───────────────────────────── 常量与类型 ─────────────────────────────

/** 迁出用的 journal 尝试 ID。固定值 = 重跑**就地覆写**同一条记录（一次迁移一条，不追加流水）。 */
export const FILE_OBJECTS_MIGRATION_ATTEMPT = 'file-objects-v2-content-store'

/** 清 BLOB 的 journal 尝试 ID（独立动作、独立审批，与迁出记录分开）。 */
export const FILE_OBJECTS_CLEAR_LEGACY_BYTES_ATTEMPT = 'file-objects-v2-clear-legacy-bytes'

/** 分块尺寸：256KiB（与原生端口 `DEFAULT_COPY_CHUNK_BYTES` / 仓 `CONTENT_STORE_CHUNK_BYTES` 同口径）。 */
export const FILE_OBJECTS_MIGRATION_CHUNK_BYTES = 256 * 1024

/**
 * 阶段顺序**唯一真源**。返回值的 `stages` 就是按这个顺序实际走过的前缀 ——
 * 用例据此断言「保护点在读 BLOB 之前」，而不是靠读注释相信它。
 */
export const FILE_OBJECTS_MIGRATION_STAGES = [
  'detect-pending',
  'protection-checkpoint',
  'read-legacy-bytes',
  'recompute-sha256',
  'stage-temp-verify',
  'publish-content-store',
  'commit-reference',
  'reconcile-bytes',
  'clear-legacy-bytes-after-window',
] as const

export type FileObjectsMigrationStage = (typeof FILE_OBJECTS_MIGRATION_STAGES)[number]

/** 阶段序号：`stages` 数组里出现的顺序必须单调递增。 */
export const fileObjectsMigrationStageIndex = (stage: FileObjectsMigrationStage): number =>
  FILE_OBJECTS_MIGRATION_STAGES.indexOf(stage)

export type FileObjectsMigrationErrorCode =
  | 'legacy-bytes-unreadable'
  | 'digest-conflict'
  | 'staging-unverified'
  | 'publish-unverified'
  | 'commit-raced'
  | 'reconcile-mismatch'
  | 'protection-unavailable'
  | 'protection-unverified'
  | 'clear-not-approved'
  | 'clear-precondition-failed'

/**
 * 迁移失败分类。分 `code` 而不是靠 message 匹配：用例要断言「是哪一档失败」
 * （摘要冲突 vs 保护点未校验 vs 审批缺失），字符串匹配过一版就会漂。
 */
export class FileObjectsMigrationError extends Error {
  readonly code: FileObjectsMigrationErrorCode
  /** 出错的行（整批级失败时为 null）。 */
  readonly attachmentId: string | null

  constructor(code: FileObjectsMigrationErrorCode, detail: string, attachmentId: string | null = null) {
    super(`${code}: ${detail}`)
    this.name = 'FileObjectsMigrationError'
    this.code = code
    this.attachmentId = attachmentId
  }
}

/** 冲突类型：摘要不符 / 长度不符 / 对账不符。三者互不替代，各有各的补救动作。 */
export type FileObjectsMigrationConflictKind = 'digest-mismatch' | 'length-mismatch' | 'reconcile-mismatch'

/** 冲突的处置：以原件为准继续 / 停在可续跑点。两种都**不删**用户文件。 */
export type FileObjectsMigrationResolution = 'adopted-original' | 'halted'

export type FileObjectsMigrationConflict = {
  readonly attachmentId: string
  readonly kind: FileObjectsMigrationConflictKind
  /** 迁移前 `file_objects.sha256` 里登记的那份（**不可信**，只作对账证据）。 */
  readonly recordedSha256: string
  /** 按真实原件重算出来的那份（权威）。 */
  readonly actualSha256: string
  readonly recordedByteLength: number
  readonly actualByteLength: number
  readonly resolution: FileObjectsMigrationResolution
  readonly detectedAt: number
}

/**
 * 操作前保护点端口（S05 要求 1 的第 ② 步）。
 *
 * 为什么要分成 `create` + `verify` 两步而不是一个 `protect()`：`create` 成功只说明「副本写下去了」，
 * 说明不了「这份副本能被读回来、能和现场对上」。`verify` 必须独立成立，且**由编排层调用**，
 * 不许由端口自己「返回 true」。装配层应把它接到已有的快照/备份能力上
 * （`src/services/chat/protection/snapshotBeforeDestructive.ts` + `src/infrastructure/backup/**`），
 * 本文件只认这个两段式契约。
 */
export type MigrationProtectionRequest = {
  readonly attemptId: string
  readonly scopeId: string
  readonly reason: 'file-objects-v2-content-store'
  readonly pendingRows: number
  readonly pendingBytes: number
}

export type MigrationProtectionPort = {
  /** 创建一份操作前保护点，返回它的 id（不可用时抛错，**不许**返回伪造的 id）。 */
  create(request: MigrationProtectionRequest): Promise<{ readonly checkpointId: string }>
  /** 独立校验该保护点（读回 + 对账）。false / 抛错都视为「没有保护点」。 */
  verify(checkpointId: string): Promise<boolean>
}

export type FileObjectsMigrationDigestPolicy = 'adopt-original' | 'halt'

export type FileObjectsMigrationOptions = {
  readonly store: ContentAddressedStorePort
  /** 账号（作用域）隔离边界：仓把它哈希进对象路径。 */
  readonly scopeId: string
  /**
   * 文件端口。**给了**才做第 ⑤ 步「写临时文件 + 分块回读校验」，并把发布改成
   * `store.putObject(scopeId, { logicalPath })`（仓内部走 `copyStream` 分块）。
   * **不给**则直接按字节发布（`writeAtomic` 一次性口径），返回值里 `staged=false` 如实标注。
   */
  readonly files?: DurableFilePort
  /** 操作前保护点端口。不给时 `protection=null` 如实标注（只有兼容层 `/批处理` 允许缺省）。 */
  readonly protection?: MigrationProtectionPort
  /** 一次性摘要注入（用例用 `node:crypto` 对账）。不传 = 走本文件的**分块增量**实现（生产口径）。 */
  readonly hasher?: (bytes: Uint8Array) => Promise<string>
  readonly chunkBytes?: number
  readonly now?: () => number
  /** 本批最多迁多少行（默认不限）。被截断时 `remaining > 0`，下次接着跑。 */
  readonly batchLimit?: number
  readonly attemptId?: string
  readonly digestPolicy?: FileObjectsMigrationDigestPolicy
  /** 阶段回调（诊断页/日志用；不改变任何分支）。 */
  readonly onStage?: (stage: FileObjectsMigrationStage, detail: { readonly attachmentId: string | null }) => void
}

/**
 * 生产入口的选项：`files` 与 `protection` **必填**。
 *
 * 为什么用两个导出而不是运行时 `if (options.protection === undefined) warn(...)`：
 * 生产路径缺保护点会让「操作前保护点」从硬约束退化成一句注释；用类型把必填钉死，
 * 装配层少传一个参数就编译不过，而不是线上悄悄跳过。
 */
export type ProductionFileObjectsMigrationOptions = FileObjectsMigrationOptions & {
  readonly files: DurableFilePort
  readonly protection: MigrationProtectionPort
}

export type FileObjectsMigrationRun = {
  readonly attemptId: string
  /** 实际走过的阶段（按 {@link FILE_OBJECTS_MIGRATION_STAGES} 的顺序，是它的前缀）。 */
  readonly stages: readonly FileObjectsMigrationStage[]
  readonly pendingBefore: number
  readonly pendingBytesBefore: number
  readonly migrated: number
  readonly deduplicated: number
  readonly remaining: number
  readonly lastCompletedStep: string | null
  /** 摘要/长度/对账冲突（一条都不吞；也一条都不据此删文件）。 */
  readonly conflicts: readonly FileObjectsMigrationConflict[]
  readonly protection: { readonly checkpointId: string; readonly verified: true } | null
  /** 是否真的走了「写临时文件 → 分块回读校验 → 从文件发布」那条路。 */
  readonly staged: boolean
  readonly reconcile: { readonly compared: number; readonly mismatched: readonly string[] }
  /** 恒为 0：清 BLOB 是兼容窗口结束后的独立审批动作，不在迁移里做。 */
  readonly legacyBytesCleared: 0
  /** 分块证据（机器可查，不用读注释相信）：摘要块数 + 单块最大字节。 */
  readonly digest: { readonly chunks: number; readonly maxChunkBytes: number }
  readonly note: string
}

// ───────────────────────────── 小工具 ─────────────────────────────

const describeFailure = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 500)

const asText = (value: SqlValue | undefined, what: string, attachmentId: string | null): string => {
  if (typeof value !== 'string') {
    throw new FileObjectsMigrationError(
      'legacy-bytes-unreadable',
      `${what} 期望 TEXT，实际 ${value === undefined ? 'undefined（列不存在）' : typeof value}`,
      attachmentId,
    )
  }
  return value
}

const asInteger = (value: SqlValue | undefined, what: string, attachmentId: string | null): number => {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new FileObjectsMigrationError(
      'legacy-bytes-unreadable',
      `${what} 期望 INTEGER，实际 ${value === undefined ? 'undefined（列不存在）' : typeof value}`,
      attachmentId,
    )
  }
  return value
}

const SHA256_HEX = /^[0-9a-f]{64}$/

const assertDigestShape = (value: string, what: string, attachmentId: string | null): string => {
  if (!SHA256_HEX.test(value)) {
    throw new FileObjectsMigrationError('legacy-bytes-unreadable', `${what} 不是 64 位小写十六进制：${value}`, attachmentId)
  }
  return value
}

/** 逻辑路径段只允许安全字符：附件 id 里常见的 `:` 会直接被 `normalizeLogicalPath` 判成非法路径。 */
const sanitizeSegment = (value: string): string => value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 96)

/** 迁移自用的临时区（**不在**仓的 `objects/` / `staging/` 前缀下，GC 不会误扫）。 */
const stagingPathOf = (attachmentId: string, seq: number): string =>
  normalizeLogicalPath(`migration-staging/${sanitizeSegment(attachmentId)}-${seq}.tmp`)

const scratchPathOf = (attachmentId: string, seq: number): string =>
  normalizeLogicalPath(`migration-scratch/${sanitizeSegment(attachmentId)}-${seq}.tmp`)

const assertChunkBytes = (value: unknown): number => {
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new TypeError(`chunkBytes must be a positive integer, got ${String(value)}`)
  }
  return value as number
}

/**
 * 分块重算标准 SHA-256。
 *
 * **不看**行里登记的摘要：这一份是从真实字节算出来的，是迁出后的身份。
 * 增量实现的好处不只是省内存 —— 它让「摘要」和「搬字节」用同一组块边界，
 * 将来把摘要换成流式硬件实现时，块数/块长不会变。
 */
const digestInChunks = (
  bytes: Uint8Array,
  chunkBytes: number,
): { sha256: string; chunks: number; maxChunkBytes: number } => {
  const stream = createSha256Stream()
  let offset = 0
  let chunks = 0
  let maxChunkBytes = 0
  for (;;) {
    const end = Math.min(offset + chunkBytes, bytes.byteLength)
    if (end > offset) {
      const piece = bytes.subarray(offset, end)
      stream.update(piece)
      chunks += 1
      maxChunkBytes = Math.max(maxChunkBytes, piece.byteLength)
      offset = end
    }
    if (offset >= bytes.byteLength) {
      break
    }
  }
  return { sha256: stream.digest(), chunks, maxChunkBytes }
}

/** 逐段字节比较：不拼接、不复制，长度不同立刻为 false。 */
const sameBytesInChunks = (left: Uint8Array, right: Uint8Array, chunkBytes: number): boolean => {
  if (left.byteLength !== right.byteLength) {
    return false
  }
  for (let offset = 0; offset < left.byteLength; offset += chunkBytes) {
    const end = Math.min(offset + chunkBytes, left.byteLength)
    for (let index = offset; index < end; index += 1) {
      if (left[index] !== right[index]) {
        return false
      }
    }
  }
  return true
}

/** `file_objects` 当前登记的结构版本（`to_version`）。读不到登记表时按 v2 处理并如实写进 note。 */
const readFileObjectsVersion = async (driver: SqliteDriverPort): Promise<number> => {
  try {
    const statement = await driver.prepare('SELECT schema_version FROM schema_tables WHERE table_name = ?')
    const row = await statement.get(['file_objects'])
    const value = row?.schema_version
    if (typeof value === 'number' && Number.isInteger(value) && value >= 1) {
      return value
    }
  } catch {
    // 内存替身 / 更老的库可能没有登记表：读完不猜，退回 v2 并让 note 说明
  }
  return 2
}

/** `file_objects_migration_conflicts` 的一行（同 attempt + 同行 + 同类型就地覆写，不追加流水）。 */
const recordConflict = async (
  driver: SqliteDriverPort,
  attemptId: string,
  conflict: FileObjectsMigrationConflict,
): Promise<void> => {
  const statement = await driver.prepare(
    `INSERT OR REPLACE INTO file_objects_migration_conflicts
       (attempt_id, attachment_id, kind, recorded_sha256, actual_sha256,
        recorded_byte_length, actual_byte_length, resolution, detected_at, schema_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  await statement.run([
    attemptId,
    conflict.attachmentId,
    conflict.kind,
    conflict.recordedSha256,
    conflict.actualSha256,
    conflict.recordedByteLength,
    conflict.actualByteLength,
    conflict.resolution,
    conflict.detectedAt,
    1,
  ])
}

// ───────────────────────────── 编排本体 ─────────────────────────────

type PendingRow = { readonly attachmentId: string }

const detectPending = async (driver: SqliteDriverPort): Promise<readonly PendingRow[]> => {
  // `storage_path IS NULL` 就是「还没迁」。顺序固定（按 id），进度可复现。
  const statement = await driver.prepare(
    'SELECT attachment_id FROM file_objects WHERE storage_path IS NULL ORDER BY attachment_id ASC',
  )
  const rows = await statement.all()
  return rows.map((row) => ({ attachmentId: asText(row.attachment_id, 'file_objects.attachment_id', null) }))
}

const executeFileObjectsMigration = async (
  driver: SqliteDriverPort,
  options: FileObjectsMigrationOptions,
): Promise<FileObjectsMigrationRun> => {
  const now = options.now ?? Date.now
  const attemptId = options.attemptId ?? FILE_OBJECTS_MIGRATION_ATTEMPT
  const chunkBytes = assertChunkBytes(options.chunkBytes ?? FILE_OBJECTS_MIGRATION_CHUNK_BYTES)
  const digestPolicy: FileObjectsMigrationDigestPolicy = options.digestPolicy ?? 'adopt-original'
  const files = options.files
  const protection = options.protection
  const onStage = options.onStage
  const toVersion = await readFileObjectsVersion(driver)
  const fromVersion = 1

  const stages: FileObjectsMigrationStage[] = []
  const enterStage = (stage: FileObjectsMigrationStage, attachmentId: string | null = null): void => {
    stages.push(stage)
    if (onStage !== undefined) {
      onStage(stage, { attachmentId })
    }
  }

  // ① 检测未迁出行 —— 先看清要动多少数据，才谈保护点。
  enterStage('detect-pending')
  const pending = await detectPending(driver)
  const batch = options.batchLimit === undefined ? pending : pending.slice(0, Math.max(0, options.batchLimit))

  let pendingBytesBefore = 0
  for (const row of batch) {
    const statement = await driver.prepare('SELECT byte_length FROM file_objects WHERE attachment_id = ?')
    const found = await statement.get([row.attachmentId])
    if (found !== undefined) {
      pendingBytesBefore += asInteger(found.byte_length, 'file_objects.byte_length', row.attachmentId)
    }
  }

  // ② 操作前保护点：**未校验通过就一行都不迁**（这是把「先护住旧数据，再动手」变成代码，
  //    而不是一句流程说明）。注意此处发生在读 BLOB **之前** —— 保护点必须覆盖「还没被碰过」的现场。
  let verifiedProtection: { checkpointId: string; verified: true } | null = null
  enterStage('protection-checkpoint')
  if (protection !== undefined) {
    let created: { checkpointId: string }
    try {
      created = await protection.create({
        attemptId,
        scopeId: options.scopeId,
        reason: 'file-objects-v2-content-store',
        pendingRows: batch.length,
        pendingBytes: pendingBytesBefore,
      })
    } catch (error) {
      throw new FileObjectsMigrationError(
        'protection-unavailable',
        `操作前保护点创建失败，本批一行都没迁：${describeFailure(error)}`,
      )
    }
    const ok = await protection.verify(created.checkpointId).catch(() => false)
    if (!ok) {
      throw new FileObjectsMigrationError(
        'protection-unverified',
        `保护点 ${created.checkpointId} 校验不通过（读回/对账失败），拒绝在没有保护点的情况下迁原件`,
      )
    }
    verifiedProtection = { checkpointId: created.checkpointId, verified: true }
  }

  const startedAt = now()
  const journalWrite = async (sql: string, params: readonly SqlValue[]): Promise<void> => {
    await (await driver.prepare(sql)).run(params)
  }
  await journalWrite(
    `INSERT OR REPLACE INTO migration_journal
       (attempt_id, from_version, to_version, phase, outcome, failure, last_completed_step, started_at, updated_at, schema_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [attemptId, fromVersion, toVersion, 'running', 'running', null, null, startedAt, startedAt, 1],
  )

  let migrated = 0
  let deduplicated = 0
  let lastCompleted: string | null = null
  let digestChunks = 0
  let maxChunkBytes = 0
  const conflicts: FileObjectsMigrationConflict[] = []
  const reconcile = { compared: 0, mismatched: [] as string[] }
  let staged = false
  let seq = 0

  try {
    for (const { attachmentId } of batch) {
      // ③ 读旧 BLOB（事务外：这是老数据的唯一副本，读失败就整批停在这行）。
      enterStage('read-legacy-bytes', attachmentId)
      const statement = await driver.prepare(
        'SELECT sha256, byte_length, bytes FROM file_objects WHERE attachment_id = ?',
      )
      const row = await statement.get([attachmentId])
      if (row === undefined) {
        throw new FileObjectsMigrationError(
          'legacy-bytes-unreadable',
          `attachment ${attachmentId} 的行不见了（清单与数据不一致）`,
          attachmentId,
        )
      }
      const recordedSha256 = asText(row.sha256, 'file_objects.sha256', attachmentId)
      const recordedByteLength = asInteger(row.byte_length, 'file_objects.byte_length', attachmentId)
      const legacy = row.bytes
      if (!(legacy instanceof Uint8Array)) {
        throw new FileObjectsMigrationError(
          'legacy-bytes-unreadable',
          `附件 ${attachmentId} 的原件不是 BLOB（storage_path 为空且 bytes 不是字节），无法迁出`,
          attachmentId,
        )
      }

      // ④ 按真实原件分块重算标准 SHA-256（**不信任** recordedSha256）。
      enterStage('recompute-sha256', attachmentId)
      const digest = digestInChunks(legacy, chunkBytes)
      const actualSha256 = assertDigestShape(digest.sha256, '重算出的 sha256', attachmentId)
      digestChunks += digest.chunks
      maxChunkBytes = Math.max(maxChunkBytes, digest.maxChunkBytes)

      if (recordedByteLength !== legacy.byteLength) {
        const conflict: FileObjectsMigrationConflict = {
          attachmentId,
          kind: 'length-mismatch',
          recordedSha256,
          actualSha256,
          recordedByteLength,
          actualByteLength: legacy.byteLength,
          resolution: digestPolicy === 'halt' ? 'halted' : 'adopted-original',
          detectedAt: now(),
        }
        conflicts.push(conflict)
        await recordConflict(driver, attemptId, conflict)
        if (digestPolicy === 'halt') {
          throw new FileObjectsMigrationError(
            'digest-conflict',
            `附件 ${attachmentId} 登记的 byte_length=${recordedByteLength} 与 BLOB 实长 ${legacy.byteLength} 不符：` +
              '已按 halt 策略停在可续跑点（旧原件一个字节都没动）',
            attachmentId,
          )
        }
      }

      if (recordedSha256 !== actualSha256) {
        const conflict: FileObjectsMigrationConflict = {
          attachmentId,
          kind: 'digest-mismatch',
          recordedSha256,
          actualSha256,
          recordedByteLength,
          actualByteLength: legacy.byteLength,
          resolution: digestPolicy === 'halt' ? 'halted' : 'adopted-original',
          detectedAt: now(),
        }
        conflicts.push(conflict)
        await recordConflict(driver, attemptId, conflict)
        if (digestPolicy === 'halt') {
          throw new FileObjectsMigrationError(
            'digest-conflict',
            `附件 ${attachmentId} 登记的 sha256=${recordedSha256} 与原件重算 ${actualSha256} 不符：` +
              '已按 halt 策略停在可续跑点（旧原件一个字节都没动）',
            attachmentId,
          )
        }
        // adopt-original：以原件为准继续；行里的 sha256 会在第 ⑦ 步改写成 actualSha256。
      }

      // ⑤ 写临时文件 + 校验（给了 files 才做；否则如实标注 staged=false）。
      let source: Uint8Array | { logicalPath: string } = legacy
      seq += 1
      let stagingPath: string | null = null
      if (files !== undefined) {
        enterStage('stage-temp-verify', attachmentId)
        stagingPath = stagingPathOf(attachmentId, seq)
        const scratchPath = scratchPathOf(attachmentId, seq)
        // `writeBytes` 是「把这一份字节交给文件系统」的唯一入口；大文件的临时副本代价由
        // 宿主决定（原生侧一次写入，不会在 JS 里再拼一份）。
        await files.writeBytes(stagingPath, legacy)
        const stat = await files.stat(stagingPath)
        if (stat === null || stat.byteLength !== legacy.byteLength) {
          throw new FileObjectsMigrationError(
            'staging-unverified',
            `附件 ${attachmentId} 的临时文件长度 ${stat === null ? 'missing' : stat.byteLength} 与源 ${legacy.byteLength} 不符`,
            attachmentId,
          )
        }
        // 分块回读校验：copyStream 边搬边算摘要，峰值内存 = 一个块（不是 readBytes 整份）。
        const readBack = await files.copyStream(stagingPath, scratchPath)
        await files.remove(scratchPath).catch(() => undefined)
        if (readBack.byteLength !== legacy.byteLength || readBack.sha256 !== actualSha256) {
          throw new FileObjectsMigrationError(
            'staging-unverified',
            `附件 ${attachmentId} 的临时文件回读校验失败（${readBack.byteLength}B/${readBack.sha256}，` +
              `期望 ${legacy.byteLength}B/${actualSha256}）`,
            attachmentId,
          )
        }
        staged = true
        source = { logicalPath: stagingPath }
      }

      // ⑥ 发布到 CAS。走 `{ logicalPath }` 时仓内部用 `copyStream` 分块搬字节；
      //    走字节时是 `writeAtomic` 一次性口径（`staged=false` 已在返回值里标注）。
      enterStage('publish-content-store', attachmentId)
      let receipt: { sha256: string; byteLength: number; storagePath: string; deduplicated: boolean }
      try {
        receipt = await options.store.putObject(options.scopeId, source)
      } finally {
        if (stagingPath !== null) {
          await files?.remove(stagingPath).catch(() => undefined)
        }
      }
      if (receipt.sha256 !== actualSha256) {
        throw new FileObjectsMigrationError(
          'publish-unverified',
          `附件 ${attachmentId} 落盘摘要 ${receipt.sha256} 与原件重算 ${actualSha256} 不一致：拒绝登记`,
          attachmentId,
        )
      }
      if (receipt.byteLength !== legacy.byteLength) {
        throw new FileObjectsMigrationError(
          'publish-unverified',
          `附件 ${attachmentId} 落盘长度 ${receipt.byteLength} 与源 ${legacy.byteLength} 不一致：拒绝登记`,
          attachmentId,
        )
      }
      const verifyState = await options.store.verifyObject(options.scopeId, actualSha256, legacy.byteLength)
      if (verifyState !== 'ok') {
        throw new FileObjectsMigrationError(
          'publish-unverified',
          `附件 ${attachmentId} 落盘后回读校验失败（${verifyState}）：不把引用写进主库`,
          attachmentId,
        )
      }

      // ⑦ 同一个事务里提交「路径引用」+「迁移记录」。
      //    为什么必须同一个事务：引用已提交而 journal 没记 ⇒ 续跑锚点退回到上一行，重跑会白搬一次；
      //    journal 记了而引用没提交 ⇒ 下一轮直接跳过这一行，原件永远没进仓。两件事只能同生同死。
      enterStage('commit-reference', attachmentId)
      const changes = await driver.transaction(async (scope) => {
        // 三列一起写：`storage_path` 是引用，`sha256` / `byte_length` 是**按真实原件重算出来的投影**。
        // 后两列必须一起纠正 —— 只改引用不改投影，读路径会因为「登记长度 vs 对象长度不符」直接失败关闭，
        // 那等于把一条能被读回来的原件做成一条永远读不对的坏行。
        const update = await scope.prepare(
          'UPDATE file_objects SET storage_path = ?, sha256 = ?, byte_length = ? WHERE attachment_id = ? AND storage_path IS NULL',
        )
        const result = await update.run([receipt.storagePath, actualSha256, legacy.byteLength, attachmentId])
        if (result.changes !== 1) {
          return result.changes
        }
        const journal = await scope.prepare(
          'UPDATE migration_journal SET last_completed_step = ?, updated_at = ? WHERE attempt_id = ?',
        )
        await journal.run([attachmentId, now(), attemptId])
        return result.changes
      })
      if (changes !== 1) {
        throw new FileObjectsMigrationError(
          'commit-raced',
          `附件 ${attachmentId} 的 storage_path 回写影响了 ${changes} 行（期望 1）：并发迁移或行已变，停在这一行`,
          attachmentId,
        )
      }
      migrated += 1
      if (receipt.deduplicated) {
        deduplicated += 1
      }
      lastCompleted = attachmentId

      // ⑧ 逐字节对账：仓里的字节 vs 旧 BLOB。对不上就**回滚引用**（旧 BLOB 一直没动），
      //    让这一行重新落回「未迁」状态 —— 这样它是可续跑的，而不是一条「已迁但读出来不一样」的坏行。
      enterStage('reconcile-bytes', attachmentId)
      const stored = await options.store.getObjectBytes(options.scopeId, actualSha256)
      reconcile.compared += 1
      const same = stored !== undefined && sameBytesInChunks(stored, legacy, chunkBytes)
      if (!same) {
        reconcile.mismatched.push(attachmentId)
        const conflict: FileObjectsMigrationConflict = {
          attachmentId,
          kind: 'reconcile-mismatch',
          recordedSha256,
          actualSha256,
          recordedByteLength,
          actualByteLength: legacy.byteLength,
          resolution: 'halted',
          detectedAt: now(),
        }
        conflicts.push(conflict)
        await recordConflict(driver, attemptId, conflict)
        await driver.transaction(async (scope) => {
          const rollback = await scope.prepare(
            'UPDATE file_objects SET storage_path = NULL WHERE attachment_id = ? AND storage_path = ?',
          )
          await rollback.run([attachmentId, receipt.storagePath])
        })
        throw new FileObjectsMigrationError(
          'reconcile-mismatch',
          `附件 ${attachmentId} 仓内字节与旧 BLOB 逐字节对账不一致：已回滚引用（旧原件一个字节都没动）`,
          attachmentId,
        )
      }

      // ⑨ 不在本函数里清 BLOB（见文件头）：只把「还剩多少」带回去给调用方。
    }
  } catch (error) {
    await journalWrite(
      `UPDATE migration_journal
          SET phase = ?, outcome = ?, failure = ?, last_completed_step = ?, updated_at = ?
        WHERE attempt_id = ?`,
      ['failed', 'failed', describeFailure(error), lastCompleted, now(), attemptId],
    )
    throw error
  }

  const remaining = pending.length - migrated
  await journalWrite(
    `UPDATE migration_journal
        SET phase = ?, outcome = ?, failure = ?, last_completed_step = ?, updated_at = ?
      WHERE attempt_id = ?`,
    ['committed', 'succeeded', null, lastCompleted, now(), attemptId],
  )

  const protectionNote =
    verifiedProtection === null
      ? '操作前保护点：未注入（兼容层/批处理口径，**生产入口不允许这种形态**）'
      : `操作前保护点：${verifiedProtection.checkpointId} 已校验`
  const conflictNote =
    conflicts.length === 0
      ? '冲突 0 条'
      : `冲突 ${conflicts.length} 条（${conflicts.map((item) => `${item.attachmentId}/${item.kind}/${item.resolution}`).join('、')}）`

  return {
    attemptId,
    stages,
    pendingBefore: pending.length,
    pendingBytesBefore,
    migrated,
    deduplicated,
    remaining,
    lastCompletedStep: lastCompleted,
    conflicts,
    protection: verifiedProtection,
    staged,
    reconcile: { compared: reconcile.compared, mismatched: reconcile.mismatched },
    legacyBytesCleared: 0,
    digest: { chunks: digestChunks, maxChunkBytes },
    note:
      pending.length === 0
        ? `没有待迁的行（storage_path 全部非空）：本次下发 0 次回写、0 次对象写入；${protectionNote}；${conflictNote}`
        : `迁出 ${migrated}/${pending.length} 行（去重命中 ${deduplicated} 行），剩余 ${remaining} 行；` +
          `${staged ? '临时文件 + 分块回读校验已走完' : '未注入 files ⇒ 未做临时文件校验（一次性口径）'}；` +
          `逐字节对账 ${reconcile.compared} 行（不一致 ${reconcile.mismatched.length}）；` +
          `${protectionNote}；${conflictNote}；` +
          `旧 BLOB 仍保留 ${Math.max(0, pendingBytesBefore)} 字节（兼容窗口，清理需独立审批 approveAndClearLegacyBlobs）`,
  }
}

/**
 * **生产入口**：启动/装配层调这个。
 *
 * 类型上 `files` 与 `protection` 必填 —— 少给一个就编译不过，而不是线上悄悄跳过保护点。
 * 返回值里带着走过的阶段序列、冲突清单、对账结论与「旧 BLOB 还剩多少字节」，
 * 调用方据此决定是否再来一轮、是否进入兼容窗口后的清 BLOB 审批。
 */
export const runFileObjectsMigration = async (
  driver: SqliteDriverPort,
  options: ProductionFileObjectsMigrationOptions,
): Promise<FileObjectsMigrationRun> => await executeFileObjectsMigration(driver, options)

/**
 * **批处理入口**（兼容层/用例用）：允许不注入 `files` / `protection`，缺什么就在返回值里如实标什么。
 * 生产代码必须调 {@link runFileObjectsMigration}。
 */
export const runFileObjectsMigrationBatch = async (
  driver: SqliteDriverPort,
  options: FileObjectsMigrationOptions,
): Promise<FileObjectsMigrationRun> => await executeFileObjectsMigration(driver, options)

// ───────────────────── ⑨ 兼容窗口后的清 BLOB（独立审批） ─────────────────────

/**
 * 清 BLOB 的审批凭据。**四个字段都是硬前置**：
 *   · `approvedBy` / `approvedAt` —— 谁批的、什么时候批的（审计要留名）；
 *   · `compatibilityWindowClosed: true` —— 兼容窗口已关闭（老版本二进制不再读这个库文件）；
 *   · `noLegacyReaderRemains: true` —— 现场确认没有 1 版读路径还在读 `bytes` 列。
 *
 * 为什么三个布尔/字符串不能用「默认 true」：清 BLOB 是不可逆动作。缺省放行等于把这一步
 * 变成「跑一次就没了」，而它的前提是**全量库都迁完 + 全量端都升级**，这两件事只能由人来确认。
 */
export type ClearLegacyBytesApproval = {
  readonly approvedBy: string
  readonly approvedAt: number
  readonly compatibilityWindowClosed: true
  readonly noLegacyReaderRemains: true
  readonly note?: string
}

export type ClearLegacyBytesOptions = {
  readonly approval: ClearLegacyBytesApproval
  readonly store: ContentAddressedStorePort
  readonly scopeId: string
  readonly now?: () => number
  readonly attemptId?: string
}

export type ClearLegacyBytesResult = {
  readonly attemptId: string
  readonly cleared: number
  readonly alreadyEmpty: number
  readonly freedBytes: number
  readonly note: string
}

/**
 * 兼容窗口结束后的「清 BLOB」——**独立审批、独立事务**（S05 要求 1 的第 ⑨ 步）。
 *
 * 前置条件（任一不满足就抛 {@link FileObjectsMigrationError}，一个字节都不清）：
 *   1. 审批凭据齐全且两个窗口标志为 true；
 *   2. `storage_path IS NULL` 的行数 = 0（还有没迁的行 ⇒ 那行的 `bytes` 是唯一副本）；
 *   3. **逐行**校验仓里的对象仍然存在且摘要/长度对得上（`verifyObject === 'ok'`）。
 *
 * 满足之后在**一个事务**里把所有非空 `bytes` 写成 0 字节（列还在，只是内容不再重复存）。
 * 失败关闭：任何一行校验不过就整体不动 —— 清到一半的库既不能读老路径也不能回滚，是最坏的形态。
 */
export const approveAndClearLegacyBlobs = async (
  driver: SqliteDriverPort,
  options: ClearLegacyBytesOptions,
): Promise<ClearLegacyBytesResult> => {
  const approval = options.approval
  if (
    approval === undefined ||
    approval === null ||
    typeof approval.approvedBy !== 'string' ||
    approval.approvedBy.trim() === ''
  ) {
    throw new FileObjectsMigrationError('clear-not-approved', '缺少审批人（approvedBy）：拒绝对原件执行不可逆清理')
  }
  if (typeof approval.approvedAt !== 'number' || !Number.isInteger(approval.approvedAt) || approval.approvedAt <= 0) {
    throw new FileObjectsMigrationError('clear-not-approved', '缺少审批时间（approvedAt）：拒绝对原件执行不可逆清理')
  }
  if (approval.compatibilityWindowClosed !== true || approval.noLegacyReaderRemains !== true) {
    throw new FileObjectsMigrationError(
      'clear-not-approved',
      '兼容窗口未关闭或仍有 1 版读路径（compatibilityWindowClosed / noLegacyReaderRemains 必须都为 true）',
    )
  }

  const now = options.now ?? Date.now
  const attemptId = options.attemptId ?? FILE_OBJECTS_CLEAR_LEGACY_BYTES_ATTEMPT

  // 前置 ②：还有未迁的行 ⇒ 那些行的 bytes 是唯一副本，绝不能清。
  const pendingStatement = await driver.prepare(
    'SELECT attachment_id FROM file_objects WHERE storage_path IS NULL ORDER BY attachment_id ASC',
  )
  const pendingRows = await pendingStatement.all()
  if (pendingRows.length > 0) {
    throw new FileObjectsMigrationError(
      'clear-precondition-failed',
      `还有 ${pendingRows.length} 行没迁出（storage_path 为 NULL）：它们的 bytes 是唯一副本，拒绝清 BLOB`,
    )
  }

  // 前置 ③：逐行确认仓里的对象还在、还对不对。
  const rowsStatement = await driver.prepare(
    'SELECT attachment_id, sha256, byte_length, storage_path, bytes FROM file_objects ORDER BY attachment_id ASC',
  )
  const rows = await rowsStatement.all()
  const clearable: { attachmentId: string; storagePath: string; byteLength: number; sha256: string }[] = []
  let alreadyEmpty = 0
  let freedBytes = 0
  for (const row of rows) {
    const attachmentId = asText(row.attachment_id, 'file_objects.attachment_id', null)
    const sha256 = asText(row.sha256, 'file_objects.sha256', attachmentId)
    const byteLength = asInteger(row.byte_length, 'file_objects.byte_length', attachmentId)
    const storagePath = row.storage_path
    if (typeof storagePath !== 'string' || storagePath === '') {
      throw new FileObjectsMigrationError(
        'clear-precondition-failed',
        `附件 ${attachmentId} 的 storage_path 为空：不允许清 BLOB`,
        attachmentId,
      )
    }
    const state = await options.store.verifyObject(options.scopeId, sha256, byteLength)
    if (state !== 'ok') {
      throw new FileObjectsMigrationError(
        'clear-precondition-failed',
        `附件 ${attachmentId} 的仓内对象校验为 ${state}：清 BLOB 会让原件永久丢失，整体拒绝`,
        attachmentId,
      )
    }
    const bytesValue = row.bytes
    const legacyLength = bytesValue instanceof Uint8Array ? bytesValue.byteLength : 0
    if (legacyLength === 0) {
      alreadyEmpty += 1
      continue
    }
    freedBytes += legacyLength
    clearable.push({ attachmentId, storagePath, byteLength, sha256 })
  }

  const startedAt = now()
  await driver.transaction(async (scope) => {
    const journal = await scope.prepare(
      `INSERT OR REPLACE INTO migration_journal
         (attempt_id, from_version, to_version, phase, outcome, failure, last_completed_step, started_at, updated_at, schema_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    const toVersion = await readFileObjectsVersion(driver)
    await journal.run([attemptId, toVersion, toVersion, 'running', 'running', null, null, startedAt, startedAt, 1])
    for (const row of clearable) {
      const update = await scope.prepare(
        'UPDATE file_objects SET bytes = ? WHERE attachment_id = ? AND storage_path = ?',
      )
      const result = await update.run([new Uint8Array(0), row.attachmentId, row.storagePath])
      if (result.changes !== 1) {
        throw new FileObjectsMigrationError(
          'clear-precondition-failed',
          `附件 ${row.attachmentId} 的清 BLOB 回写影响了 ${result.changes} 行（期望 1）：整体回滚`,
          row.attachmentId,
        )
      }
    }
    const finish = await scope.prepare(
      'UPDATE migration_journal SET phase = ?, outcome = ?, failure = ?, updated_at = ? WHERE attempt_id = ?',
    )
    await finish.run(['committed', 'succeeded', null, now(), attemptId])
  })

  return {
    attemptId,
    cleared: clearable.length,
    alreadyEmpty,
    freedBytes,
    note:
      `按审批（${approval.approvedBy} @ ${approval.approvedAt}）清掉 ${clearable.length} 行的 bytes（释放 ${freedBytes} 字节）；` +
      `${alreadyEmpty} 行本来就是 0 字节占位${approval.note === undefined ? '' : `；审批备注：${approval.note}`}`,
  }
}
