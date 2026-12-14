/**
 * F05 dataProtection（= 03 §2.1 的 F15）真实端口接线 —— P0-03 / P0-04 / P0-05 / P0-07 收口版。
 *
 * 底座能力（`packages/infrastructure/src/backup/**`、`packages/core/src/data-protection/**`）**不改**，
 * 本文件只做三件事：**把 A 类数据采集齐**、**把密钥/墓碑/scope 真接上**、**把恢复做成
 * staging → 校验 → 激活（带 journal 与撤销记录）**。
 *
 * ── P0-03：快照必须覆盖 A 类不可重建数据，且不得「自检通过但数据不全」 ────────────────
 *   覆盖面（逐类注入，缺一类就是缺项）：会话 + 消息 + 分支（一整份 `Session`）、草稿、用户设置
 *   （含自定义指令）、用户单独素材（appAssets）、**附件原件字节**、会话记忆。
 *   附件走注入的 `AttachmentPorts.readMeta / readOriginal`（生产 = 内容寻址原件仓那张表），
 *   逐对象记 `sha256` + `byteLength`，与引用方（消息里的 `files[]`）形成**完整引用闭包**：
 *   任何一条被引用的原件读不出来 ⇒ 整次快照失败关闭，**不生成**一份「少了字节但看起来完整」的备份。
 *   采集在任何一类读不出来、不可序列化（例如漏出来一个 Blob）、或被引用的原件缺失时，
 *   都把缺项逐条列进 {@link SnapshotCaptureError}.problems 并抛出 —— 语义是「缺项」不是「警告」。
 *
 * ── 一致性读（revision 冻结）───────────────────────────────────────────────────────
 *   底座没有现成的「读快照点」API（`SessionStorePort` 只有 CRUD），所以按「采集前记 revision →
 *   采集 → 采集后校验 revision 未变」实现：变则**重采**（默认最多 3 轮），每轮的重采次数写进
 *   清单 meta；仍不稳定就抛 `stale`，**绝不静默接受一份可能撕裂的快照**。revision 端口由装配层
 *   注入（生产 = SQLite `PRAGMA data_version` / 写入序号）。
 *
 * ── P0-04：新写入必须加密，明文只能是显式 opt-in ───────────────────────────────────
 *   `crypto` + `keyRef` 在**类型层面**必填；要写明文必须显式 `allowPlaintext: true` **并**给出
 *   `plaintextReason`，此时 {@link MobileDataProtectionWiring.encryption} 如实报「未加密」，
 *   UI 只能按它显示（不许硬编码成已加密）。运行期再校验一遍（防 `as any` 绕过类型）。
 *
 * ── P0-05：恢复 = staging → 校验 → 激活（不是「逐条改主库」）────────────────────────
 *   1. 把要恢复的每个对象先写进**暂存区**（`<stagingDir>/<scopeKey>/obj/**`），再逐对象回读算
 *      sha256 与字节数比对；
 *   2. 暂存区全量校验通过后写 journal（`staged`），把受影响对象的**前像**写成撤销记录，
 *      再转 `applying` 并开始写主库；写完全量回读核对，通过才标 `committed`；
 *   3. 任一步失败 ⇒ 按撤销记录**真的把已落盘的写入撤回去**（不是清内存 Map），主库回到旧数据；
 *   4. 中途进程被杀 ⇒ journal 停在 `applying`，下一次进入恢复（或显式 `recoverPending()`）
 *      先按撤销记录结清，主库不会留下半截。**没有假装有数据库事务**：真事务要底座给端口
 *      （见报告「底座缺什么能力」），这里给的是 journal + 撤销记录 + 幂等（按 id upsert）。
 *
 * ── P0-07：账号隔离与墓碑闭环 ────────────────────────────────────────────────────
 *   · 快照 meta 文档（`__jl_snapshot_meta`）带 `scopeId`，恢复前**逐字比对当前账号 scope**，
 *     不一致整次拒绝（A 账号的备份不能被 B 恢复）；meta 缺失 = 归属不可判定 ⇒ 失败关闭；
 *   · 恢复前取「清单侧 deletedSessions（备份时点的墓碑并集）∪ 实时墓碑」并集，命中即整次拒绝；
 *     墓碑读不出来 ⇒ 失败关闭（不折成空集）；
 *   · journal / 暂存区路径都带 `scopeKey`（scope 参与路径），恢复点回收 `prune()` 逐份核对
 *     scope，跨账号一律不删；
 *   · 游客 → 正式用户：`scopeId` 由装配层给出；本文件**不迁移**任何数据，scope 不同就直接拒绝
 *     并在 detail 里说明（显式处理，不是静默混库）。
 *
 * 只读现场：`catalog` 只有 list / preview；写现场的唯一入口是 `restore`，且它内部只有
 * 「staging → 校验 → 激活」一条路径。
 */
import type { AttachmentMeta, AttachmentPorts } from '@jingluo/core/assets'
import {
  applyUndoRecord,
  collectBeforeImages,
  createHighRiskTxn,
  createStagingJournal,
  DEFAULT_PROTECT_WINDOW_MS,
  registerSettlementParticipant,
  scopeKeyOf,
  settlePendingJournal,
  TxnProtocolError,
  type BeforeImageQuery,
  type BeforeImageRead,
  type ExternalCopyPort,
  type HighRiskTxn,
  type RecoveryPointCatalog,
  type RecoveryPointPreview,
  type RecoveryPointRow,
  type RestorePort,
  type RestorePortResult,
  type SavedEvidencePort,
  type SnapshotGuardFn,
  type StagedObject,
  type TxnHook,
  type UndoEntry,
  type UndoRecord,
} from '@jingluo/core/data-protection'
import {
  DEFAULT_BACKUP_DIR,
  createFilePortRename,
  createPrivateDirBackupAdapter,
  type AtomicRenamePort,
  type BackupAdapterDeps,
  type BackupSetInput,
  type BackupSetStreamSource,
  type ChecksumPort,
  type NativeBackupArchivePort,
  type PrivateDirBackupAdapter,
  type PruneResult,
  type TombstonePort,
} from '@jingluo/infrastructure/backup/private-dir'
import {
  BackupCryptoError,
  createBackupCrypto,
  refreshBackupCryptoCapability,
  type BackupCryptoCapability,
  type BackupCryptoEngine,
} from '@jingluo/infrastructure/backup/crypto'
import {
  createNativeAesGcmEngine,
  createNativeBackupCrypto,
  type NativeAesGcmHost,
} from '@jingluo/infrastructure/crypto/native'
import type { FilePort } from '@jingluo/contracts/files'
import type { SessionStorePort } from '../../../../../src/features/sessions/index.js'
import type { Session } from '../../../../../src/services/contracts/chat.js'
import type { BackupProgressSnapshot, FeaturePorts } from '../featurePorts.js'

/**
 * 加密端口的类型从**适配器依赖**里取（`@jingluo/infrastructure/backup/crypto` 没有在
 * `apps/mobile/tsconfig.json` 的 paths 里登记，直接 import 子路径会是 TS2307）。
 * 取法不改语义：这两个类型就是适配器真正吃的那个形状。
 */
export type BackupCryptoPort = NonNullable<BackupAdapterDeps['crypto']>
export type BackupKeyRef = NonNullable<BackupAdapterDeps['keyRef']>

// ───────────────────────────────────────────────────────── 常量

/**
 * 快照内部文档的 id 前缀。恢复时凡带这个前缀的文档都**不是会话**，
 * 而是本层的清单（meta / 草稿 / 设置 / 素材 / 记忆 / 附件目录）。
 * 与历史格式的 `__empty_snapshot__` 一并归为「内部文档」。
 */
const INTERNAL_DOC_PREFIX = '__jl_'
export const SNAPSHOT_META_DOC = '__jl_snapshot_meta'
export const SNAPSHOT_DRAFTS_DOC = '__jl_drafts'
export const SNAPSHOT_SETTINGS_DOC = '__jl_settings'
export const SNAPSHOT_SESSION_PROMPTS_DOC = '__jl_session_prompts'
export const SNAPSHOT_APP_ASSETS_DOC = '__jl_app_assets'
export const SNAPSHOT_MEMORIES_DOC = '__jl_memories'
export const SNAPSHOT_ATTACHMENTS_DOC = '__jl_attachments'
const LEGACY_EMPTY_DOC = '__empty_snapshot__'

/** 内部文档判定（恢复时必须跳过，否则会被当成一条 id 奇形怪状的会话）。 */
export const isInternalSnapshotDoc = (id: string): boolean =>
  id.startsWith(INTERNAL_DOC_PREFIX) || id === LEGACY_EMPTY_DOC

/** 默认暂存区根目录（逻辑路径；`scopeKey` 会拼在它下面）。 */
export const DEFAULT_RESTORE_STAGING_DIR = 'restore-staging'
/** 一致性读的重采上限：3 轮之内还没稳定，就报 stale 而不是继续赌。 */
export const DEFAULT_MAX_REVISION_RETRIES = 3

/** A 类数据覆盖面标签 —— 写进 meta 的 `coverage`，让「这份备份到底包含什么」可以被机器读。 */
export const SNAPSHOT_COVERAGE = Object.freeze([
  'sessions',
  'messages',
  'branches',
  'drafts',
  'settings',
  'custom-instructions',
  'app-assets',
  'attachments-bytes',
  'session-memories',
] as const)

// ───────────────────────────────────────────────────────── 错误

export type SnapshotCaptureErrorKind =
  /** 有类别采不到（缺项）—— 失败关闭，不生成备份 */
  | 'incomplete'
  /** 采集期间有新写入（revision 变了），重采到上限仍未稳定 */
  | 'stale'
  /** 备份集写入失败（底座返回 not-ok） */
  | 'write-failed'

export class SnapshotCaptureError extends Error {
  readonly kind: SnapshotCaptureErrorKind
  /** 逐条缺项 / 失败原因（给用户与日志看，不含正文） */
  readonly problems: readonly string[]

  constructor(kind: SnapshotCaptureErrorKind, detail: string, problems: readonly string[] = []) {
    super(`snapshot (${kind}): ${detail}`)
    this.name = 'SnapshotCaptureError'
    this.kind = kind
    this.problems = problems
  }
}

// ───────────────────────────────────────────────────────── 注入端口

/** 用户单独素材（appAssets）：`bytes` 会进附件区，其余字段进 JSON —— 不把二进制塞进 JSON。 */
export type SnapshotAppAsset = {
  readonly key: string
  readonly mime?: string
  readonly updatedAt?: number
  /** 素材字节（背景图等）。缺字节是缺项，不是「空素材」。 */
  readonly bytes?: Uint8Array
}

/**
 * A 类不可重建数据源：**五类全部必填**（类型层面不给默认实现，缺一类就装配不过）。
 * 每一项都返回「原始数据」，序列化与校验归本文件（不把编解码散到各处）。
 */
export type MobileSnapshotSources = {
  /**
   * 附件原件端口（生产 = `createMobileAttachmentDeps().port`：读元数据 + 读/写原件）。
   * `deleteMeta` / `deleteOriginal` 是**撤销「本次新增的记录」**要用的：少了它们，
   * 该撤销项就撤不掉 —— 那时协议保留 `applying`（如实报残留），不假装回滚成功。
   * 生产原件端口自带 `deleteOriginal`（内容寻址仓），`deleteMeta` 底座还没有（见报告）。
   */
  readonly attachments: Pick<AttachmentPorts, 'readMeta' | 'readOriginal' | 'writeMeta' | 'writeOriginal'> & {
    readonly deleteMeta?: (attachmentId: string) => Promise<void>
    readonly deleteOriginal?: (attachmentId: string) => Promise<void>
  }
  /** 草稿（用户写了但没发出去的内容）。 */
  readonly readDrafts: () => Promise<readonly unknown[]>
  /** 用户设置（**含自定义指令**）。 */
  readonly readSettings: () => Promise<unknown>
  /** 用户单独素材 appAssets。 */
  readonly readAppAssets: () => Promise<readonly SnapshotAppAsset[]>
  /** 会话记忆。 */
  readonly readMemories: () => Promise<readonly unknown[]>
  /** 每会话自定义系统提示词（`sessionId -> prompt`，全量与即时会话备份均保存）。 */
  readonly readSessionPrompts?: () => Promise<Readonly<Record<string, string>>>
}

/**
 * 恢复侧的写入端口（与 {@link MobileSnapshotSources} 对称）。
 *
 * 为什么不给默认实现：恢复一份「含设置/草稿」的备份却不写回去，等于恢复成功但数据少了 ——
 * 那正是 P0 要拦的伪造成功。所以：备份里非空的类别如果拿不到写端口，整次恢复**失败关闭**
 * （`phase: 'restore-sections'`），并逐条说明缺哪个写口。
 */
export type MobileSnapshotWriters = {
  readonly writeDrafts: (drafts: readonly unknown[]) => Promise<void>
  readonly writeSettings: (settings: unknown) => Promise<void>
  readonly writeAppAssets: (assets: readonly SnapshotAppAsset[]) => Promise<void>
  readonly writeMemories: (memories: readonly unknown[]) => Promise<void>
  readonly writeSessionPrompts?: (
    prompts: Readonly<Record<string, string>>,
    targetSessionIds: readonly string[],
  ) => Promise<void>
}

/**
 * 一致性读的 revision 端口：返回**单调不减**的版本记号（字符串比较即可）。
 * 生产 = SQLite `PRAGMA data_version` 或本机写入序号；用例 = 计数器。
 */
export type SnapshotRevisionPort = {
  read(): Promise<string>
}

/** 加密口径（P0-04）：要么给齐 crypto + keyRef，要么显式声明明文并说明理由。 */
export type MobileDataProtectionEncryption =
  | {
      readonly crypto: BackupCryptoPort
      readonly keyRef: BackupKeyRef
      readonly allowPlaintext?: false
      readonly plaintextReason?: undefined
    }
  | {
      readonly crypto?: undefined
      readonly keyRef?: undefined
      /** 显式 opt-in 的明文分支：不给它就不许写明文。 */
      readonly allowPlaintext: true
      /** 为什么允许明文（写进 UI 与日志，不允许空串）。 */
      readonly plaintextReason: string
    }

export type MobileDataProtectionDepsInput = MobileDataProtectionEncryption & {
  readonly files: FilePort
  readonly sessionStore: SessionStorePort
  readonly sha256Hex: (bytes: Uint8Array) => Promise<string>
  /** 当前账号 scope（快照与恢复都带它；游客/正式用户的归属由装配层决定）。 */
  readonly scopeId: string | (() => string)
  /** 墓碑端口（生产 = `tombstoneStore.readPersistedTombstones` 映射成 id 集合）。 */
  readonly tombstones: TombstonePort
  /** 一致性读的 revision 端口（见 {@link SnapshotRevisionPort}）。 */
  readonly revision: SnapshotRevisionPort
  /** A 类数据源（P0-03）。 */
  readonly snapshot: MobileSnapshotSources
  /** 恢复侧写端口（有非空草稿/设置/素材/记忆时必填，否则恢复失败关闭）。 */
  readonly restoreSections?: MobileSnapshotWriters
  readonly now?: () => number
  readonly rename?: AtomicRenamePort
  readonly dir?: string
  /** 可选原生流式备份引擎（Android 后台 Dispatchers.IO 线程压缩/加密/校验） */
  readonly nativeArchive?: NativeBackupArchivePort
  /** 即时备份（按 scope 分区）的可选原生流式备份引擎 */
  readonly immediateNativeArchive?: (scopeId: string) => NativeBackupArchivePort | undefined
  /** Physical, scope-pinned view; intentionally has no legacy read/delete fallback. */
  readonly immediateStorage?: (scopeId: string) => { readonly files: FilePort; readonly dir: string }
  /** Web hosts can serialize across tabs, in addition to the local queue. */
  readonly lockImmediate?: <T>(run: () => Promise<T>) => Promise<T>
  /** 暂存区根目录（恢复的 staging / journal / 撤销记录都在它下面）。 */
  readonly stagingDir?: string
  readonly saved?: SavedEvidencePort
  readonly externalCopy?: ExternalCopyPort
  /** 一致性读最多重采几轮（默认 {@link DEFAULT_MAX_REVISION_RETRIES}）。 */
  readonly maxRevisionRetries?: number
  /**
   * 关键步骤注入点（生产不注入）：单测用它模拟「进程死在第 N 步之后」，
   * 断言现场只能是完整旧态或完整新态。
   */
  readonly txnHook?: TxnHook
}

/** 写入侧的加密实况：UI 只能按它显示「已加密 / 未加密」，不许硬编码。 */
export type MobileEncryptionState = {
  readonly encrypted: boolean
  readonly algo: 'aes-256-gcm' | null
  readonly keyVersion: number | null
  /** 明文分支的理由（加密时为 null）。 */
  readonly plaintextReason: string | null
  /** 给用户看的一句话。 */
  readonly label: string
}

export type RecoveryNote = {
  /** none = 没有未结事务；rolled-back = 上次未提交已被撤销；committed = 上次已提交 */
  readonly state: 'none' | 'rolled-back' | 'committed'
  readonly note: string
}

export type MobileDataProtectionWiring = FeaturePorts['dataProtection'] & {
  readonly immediateGuard: SnapshotGuardFn
  readonly captureMigrationCheckpoint: () => Promise<{ readonly checkpointId: string }>
  readonly verifyMigrationCheckpoint: (checkpointId: string) => Promise<boolean>
  readonly adapter: PrivateDirBackupAdapter
  readonly buildScheduledSnapshot: (scopeId: string, at: number) => Promise<BackupSetInput>
  /** 与手动备份共用串行写入队列，防止自动备份与手动立即备份并发抢锁 / 饿死主线程。 */
  readonly runExclusive: <T>(run: () => Promise<T>) => Promise<T>
  /** 实时订阅当前备份进度（无备份在进行时回调 null）。 */
  readonly subscribeProgress: (listener: (progress: BackupProgressSnapshot | null) => void) => () => void
  /** 写入侧加密实况（P0-04）。 */
  readonly encryption: MobileEncryptionState
  /** 恢复点回收（P0-07：scope 参与，跨账号一律不删）。 */
  readonly prune: (ids: readonly string[], protectIds?: readonly string[]) => Promise<PruneResult>
  /** 断点续作：读 journal 判定上次事务是否已提交（`restore` 内部也会先调它）。 */
  readonly recoverPending: () => Promise<RecoveryNote>
}

// ───────────────────────────────────────────────────────── 快照 meta

export type SnapshotCoverageCounts = {
  readonly sessions: number
  readonly messages: number
  readonly drafts: number
  readonly settings: number
  readonly appAssets: number
  readonly memories: number
  readonly attachments: number
  readonly attachmentBytes: number
}

/**
 * 快照清单（`__jl_snapshot_meta`）：备份**属于谁、包含什么、在哪个 revision 上采集**。
 * 恢复前必须先读它：没有它 = 归属不可判定 = 拒绝恢复（不猜）。
 */
export type SnapshotMetaBody = {
  readonly schema: 1
  readonly scopeId: string
  readonly revisionBefore: string
  readonly revisionAfter: string
  /** 一致性读重采了几轮才稳定（0 = 一次就稳） */
  readonly revisionRetries: number
  readonly capturedAt: number
  readonly counts: SnapshotCoverageCounts
  readonly coverage: readonly string[]
  /** 备份时点的「已永久删除」并集（恢复侧与实时墓碑再取并集）。 */
  readonly deletedSessions: readonly string[]
}

/** 附件目录（`__jl_attachments`）：逐对象 sha256 + byteLength，构成引用闭包。 */
export type SnapshotAttachmentEntry = {
  readonly id: string
  readonly name: string
  readonly mimeType: string
  readonly size: number
  readonly sha256: string
  readonly byteLength: number
  /** `message` = 会话里的附件；`app-asset` = 用户素材（同一个原件区，便于一次校验）。 */
  readonly origin: 'message' | 'app-asset'
}

type SnapshotAppAssetEntry = {
  readonly key: string
  readonly mime: string | null
  readonly updatedAt: number | null
  readonly attachmentId: string
  readonly sha256: string
  readonly byteLength: number
}

// ───────────────────────────────────────────────────────── staging / journal（恢复与导入共用）

/**
 * 高风险事务协议（`packages/core/src/data-protection/txn/**`）在 core 里只有**一份**实现，
 * 本文件继续按历史路径导出它：`createStagingJournal` / `removeTree` / `scopeKeyOf` /
 * `JournalRecord` 过去定义在这里，导入侧（`historyDeps.ts`）与既有用例按这个路径取用。
 * 重新导出而不是再写一份，正是为了让「恢复一套、导入另一套」不再可能发生。
 */
export {
  applyUndoRecord,
  collectBeforeImages,
  createHighRiskTxn,
  createStagingJournal,
  DEFAULT_PROTECT_WINDOW_MS,
  removeTree,
  scopeKeyOf,
  settlePendingJournal,
} from '@jingluo/core/data-protection'
export type {
  HighRiskJournalRecord as JournalRecord,
  TxnState as JournalState,
  TxnStep,
} from '@jingluo/core/data-protection'

const decodeUtf8 = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)
const encodeUtf8 = (text: string): Uint8Array => new TextEncoder().encode(text)

// ───────────────────────────────────────────────────────── 小工具

const describeError = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 200)

const parseBackupNumber = (id: string, index: number): number => {
  const match = /^b-(\d+)$/.exec(id)
  if (match && match[1]) {
    const num = Number(match[1])
    if (Number.isSafeInteger(num)) {
      return num
    }
  }
  return index + 1
}

/**
 * 只接受「纯 JSON」的值：对象必须是 `Object.prototype` / null 原型，数组逐项递归。
 *
 * 为什么不在出错时才崩：`JSON.stringify(new Uint8Array([1,2]))` 会得到 `{"0":1,"1":2}`，
 * `JSON.stringify(blob)` 会得到 `{}` —— 两者都**静默丢数据**，然后备份看起来「成功」。
 * 所以进 JSON 之前先走一遍这个校验，把「不可序列化」变成明确的缺项。
 */
const formatJsonPath = (root: string, stack: readonly (string | number)[]): string => {
  let path = root
  for (let i = 0; i < stack.length; i += 1) {
    const seg = stack[i]!
    path += typeof seg === 'number' ? `[${seg}]` : `.${seg}`
  }
  return path
}

const assertJsonSafe = (value: unknown, where: string): void => {
  const pathStack: (string | number)[] = []
  const visit = (node: unknown): void => {
    if (node === null) {
      return
    }
    const kind = typeof node
    if (kind === 'string' || kind === 'boolean') {
      return
    }
    if (kind === 'number') {
      if (!Number.isFinite(node as number)) {
        throw new Error(`${formatJsonPath(where, pathStack)}: 非有限数字（JSON 会写成 null）`)
      }
      return
    }
    if (kind === 'undefined') {
      throw new Error(`${formatJsonPath(where, pathStack)}: undefined 不可序列化`)
    }
    if (kind === 'bigint' || kind === 'function' || kind === 'symbol') {
      throw new Error(`${formatJsonPath(where, pathStack)}: ${kind} 不可序列化`)
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        pathStack.push(i)
        visit(node[i])
        pathStack.pop()
      }
      return
    }
    const proto = Object.getPrototypeOf(node as object) as { constructor?: { name?: string } } | null
    if (proto !== Object.prototype && proto !== null) {
      const name = proto?.constructor?.name ?? 'unknown'
      throw new Error(`${formatJsonPath(where, pathStack)}: 不是纯 JSON 对象（${name}）—— 二进制请走附件区，不要塞进 JSON`)
    }
    const record = node as Record<string, unknown>
    for (const key in record) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) continue
      pathStack.push(key)
      visit(record[key])
      pathStack.pop()
    }
  }
  visit(value)
}

const jsonBodyOf = (label: string, value: unknown): string => {
  assertJsonSafe(value, label)
  const text = JSON.stringify(value)
  if (text === undefined) {
    throw new Error(`${label}: JSON.stringify 无输出`)
  }
  return text
}

/** 采集路径上的序列化包装：不可序列化 = 缺项（失败关闭），不是「写个空对象继续」。 */
const bodyOf = (label: string, value: unknown): string => {
  try {
    return jsonBodyOf(label, value)
  } catch (error) {
    throw new SnapshotCaptureError('incomplete', `${label}: ${describeError(error)}`, [`${label}: ${describeError(error)}`])
  }
}

const parseJsonBody = (label: string, body: string): unknown => {
  try {
    return JSON.parse(body) as unknown
  } catch (error) {
    throw new Error(`${label}: 内容不是合法 JSON（${describeError(error)}）`)
  }
}

const countMessages = (session: Session): number => (Array.isArray(session.messages) ? session.messages.length : 0)

const countUnavailableReferences = (sessions: readonly Session[], available: ReadonlySet<string>): number => {
  const missing = new Set<string>()
  for (const session of sessions) {
    for (const message of session.messages ?? []) {
      if (message.role !== 'user') continue
      for (const file of message.files ?? []) {
        if (!available.has(file.id)) missing.add(file.id)
      }
    }
  }
  return missing.size
}

// ───────────────────────────────────────────────────────── 目录计数索引

/**
 * 每代备份的**真实计数**（会话数 / 消息数 / 文件数）。
 *
 * 为什么需要它：底座的清单只记「文档条目数」，而本层还会往同一份备份里写自己的清单文档
 * （meta / 草稿 / 设置 / 素材 / 记忆 / 附件目录）。若直接拿条目数当「N 个会话」，
 * 界面上会出现「1 个会话显示成 7 个」这种谎报 —— 那违反「状态必须如实」。
 * 所以采集时把真实计数写进一份 **scope 隔离**的索引（`<dir>.index/<scopeKey>.json`），
 * 列表按索引报数；索引缺失（旧备份、或索引写失败）时退回底座条目数并在注释里说明。
 * 索引只是**显示口径**：它不参与有效性判定，备份有效性始终由清单 + 逐对象校验决定。
 */
export type SnapshotIndexEntry = {
  readonly sessions: number
  readonly messages: number
  readonly files: number
  readonly bytes: number
  readonly capturedAt: number
  readonly encrypted: boolean
}

type SnapshotIndexFile = {
  readonly schema: 1
  readonly scopeId: string
  readonly sets: Record<string, SnapshotIndexEntry>
}

// ───────────────────────────────────────────────────────── 主体

export const createMobileDataProtectionDeps = (
  input: MobileDataProtectionDepsInput,
): MobileDataProtectionWiring => {
  const now = input.now ?? Date.now
  const maxRetries = Math.max(1, input.maxRevisionRetries ?? DEFAULT_MAX_REVISION_RETRIES)
  const scopeOf = typeof input.scopeId === 'function' ? input.scopeId : () => input.scopeId as string
  const stagingRoot = input.stagingDir ?? DEFAULT_RESTORE_STAGING_DIR

  // ── P0-04：加密口径（类型必填 + 运行期再校验一遍，防 `as any` 绕过）
  const cryptoPort = input.crypto
  const keyRef = input.keyRef
  if (input.allowPlaintext === true) {
    if (typeof input.plaintextReason !== 'string' || input.plaintextReason.trim() === '') {
      throw new Error('明文备份必须给出 plaintextReason：不允许「无声明文」')
    }
  } else if (cryptoPort === undefined || keyRef === undefined) {
    throw new Error(
      '备份加密参数缺失：createMobileDataProtectionDeps 必须注入 crypto + keyRef（或显式 allowPlaintext + plaintextReason）。拒绝静默明文备份（P0-04）',
    )
  }
  const encryption: MobileEncryptionState =
    cryptoPort !== undefined && keyRef !== undefined
      ? {
          encrypted: true,
          algo: 'aes-256-gcm',
          keyVersion: keyRef.keyVersion,
          plaintextReason: null,
          label: '已加密（AES-256-GCM，清单与归档都过认证）',
        }
      : {
          encrypted: false,
          algo: null,
          keyVersion: null,
          plaintextReason: input.plaintextReason ?? '',
          label: `未加密（显式明文备份：${input.plaintextReason ?? ''}）`,
        }

  const checksum: ChecksumPort = { sha256Hex: (bytes) => input.sha256Hex(bytes) }
  const resolveRenameFor = (files: FilePort, preferred?: AtomicRenamePort): AtomicRenamePort => {
    if (preferred !== undefined) return preferred
    const maybeDurable = files as Partial<{ renameAtomic(from: string, to: string): Promise<void> }>
    if (typeof maybeDurable.renameAtomic === 'function') {
      return { rename: (from, to) => maybeDurable.renameAtomic!(from, to) }
    }
    return createFilePortRename(files)
  }
  const rename = resolveRenameFor(input.files, input.rename)
  const newAdapter = (
    files: FilePort,
    dir: string | undefined,
    atomicRename: AtomicRenamePort,
    nativeArchive?: NativeBackupArchivePort,
  ) =>
    createPrivateDirBackupAdapter({
      files,
      checksum,
      now,
      rename: atomicRename,
      tombstones: input.tombstones,
      ...(dir === undefined ? {} : { dir }),
      ...(nativeArchive === undefined ? {} : { nativeArchive }),
      ...(cryptoPort === undefined ? {} : { crypto: cryptoPort }),
      ...(keyRef === undefined ? {} : { keyRef }),
    })
  const adapter = newAdapter(input.files, input.dir, rename, input.nativeArchive)

  // 实时备份进度订阅（120ms 节流，不阻塞采集流，仅驱动设置页反馈）
  const progressListeners = new Set<(progress: BackupProgressSnapshot | null) => void>()
  let activeProgress: BackupProgressSnapshot | null = null
  let lastProgressEmitAt = 0
  const emitBackupProgress = (next: BackupProgressSnapshot | null, force = false): void => {
    const nowAt = Date.now()
    if (!force && next !== null && activeProgress !== null && next.stage === activeProgress.stage && nowAt - lastProgressEmitAt < 120) {
      return
    }
    activeProgress = next
    lastProgressEmitAt = nowAt
    for (const listener of progressListeners) {
      try {
        listener(next)
      } catch {
        // ignore UI listener errors
      }
    }
  }
  const subscribeProgress = (listener: (progress: BackupProgressSnapshot | null) => void): (() => void) => {
    progressListeners.add(listener)
    try {
      listener(activeProgress)
    } catch {
      // ignore
    }
    return () => {
      progressListeners.delete(listener)
    }
  }

  /**
   * 暂存 journal 的路径是 `<stagingRoot>/<scopeKey(scopeId)>/restore.journal.json`。
   *
   * **绝不能在构造时求值**：`scopeOf()` 只冻结一次的话，切号之后 journal 仍指向旧 scope 的键，
   * 于是切号后写下的暂存记录 / 撤销记录会落进上一个账号的恢复路径（P0-06 的串味路径之一）。
   * 所以这里按「调用时解析当前 scope」实现（与同文件其它 `scopeOf()` 调用点同一口径），
   * 按 scopeKey 缓存：同一 scope 复用同一份 journal，scope 一变立刻换成新 scope 的 journal。
   */
  let journalCache: { scopeKey: string; journal: ReturnType<typeof createStagingJournal> } | null = null
  const journalOf = (): ReturnType<typeof createStagingJournal> => {
    const scopeId = scopeOf()
    const key = scopeKeyOf(scopeId)
    if (journalCache === null || journalCache.scopeKey !== key) {
      journalCache = {
        scopeKey: key,
        journal: createStagingJournal({ files: input.files, rename, root: stagingRoot, scopeId, name: 'restore' }),
      }
    }
    return journalCache.journal
  }

  let lastWriteAt: number | null = null
  let txCounter = 0

  const nextTxId = (): string => {
    txCounter += 1
    return `tx-${now()}-${txCounter}`
  }

  // ── 目录计数索引（scope 参与路径：A 账号的索引文件不会与 B 的混在一起）
  const indexPath = (): string => `${input.dir ?? DEFAULT_BACKUP_DIR}.index/${scopeKeyOf(scopeOf())}.json`

  const readIndex = async (): Promise<SnapshotIndexFile> => {
    const scopeId = scopeOf()
    try {
      const parsed: unknown = JSON.parse(decodeUtf8(await input.files.readBytes(indexPath())))
      if (typeof parsed === 'object' && parsed !== null) {
        const file = parsed as Partial<SnapshotIndexFile>
        if (file.schema === 1 && typeof file.sets === 'object' && file.sets !== null) {
          return { schema: 1, scopeId, sets: file.sets as Record<string, SnapshotIndexEntry> }
        }
      }
    } catch {
      // 索引不存在 / 读不出来：回退到底座条目数（不影响备份有效性）
    }
    return { schema: 1, scopeId, sets: {} }
  }

  const writeIndex = async (id: string, entry: SnapshotIndexEntry): Promise<void> => {
    try {
      const file = await readIndex()
      const sets = { ...file.sets, [id]: entry }
      await input.files.writeBytes(indexPath(), encodeUtf8(JSON.stringify({ ...file, sets }, null, 2)))
    } catch {
      // 索引写不进去只影响列表里的计数口径（会退回条目数），不影响这份备份是否有效。
    }
  }

  const dropIndexEntry = async (id: string): Promise<void> => {
    try {
      const file = await readIndex()
      if (file.sets[id] === undefined) {
        return
      }
      const sets = { ...file.sets }
      delete sets[id]
      await input.files.writeBytes(indexPath(), encodeUtf8(JSON.stringify({ ...file, sets }, null, 2)))
    } catch {
      // 同上：索引是显示口径
    }
  }

  const readRevision = async (): Promise<string> => {
    const value = await input.revision.read()
    if (typeof value !== 'string' || value === '') {
      throw new Error('revision 端口返回空值：无法判定一致性读是否稳定')
    }
    return value
  }

  type Captured = { readonly id: string; readonly meta: SnapshotMetaBody }

  /**
   * 创建 O(1) 内存流式快照数据源：
   *   · 逐条加载会话（每次仅 1 条，避开 Android SQLite 2 MiB CursorWindow 批量溢出与全库 JSON 堆常驻）；
   *   · 每条会话序列化后立刻写入流式 ZIP 接收端并释放引用，仅保留标量计数与引用附件 ID；
   *   · 逐个读取附件原件字节并立刻写入流式附件归档后释放；
   *   · 主体写完后再核对 revision 未变且零缺项，最后追加写入小型元数据文档（meta / attachments / drafts / settings 等）。
   */
  const createStreamingSnapshotSource = (
    scopeId: string,
    conversationOnly: boolean,
    scheduledAt?: number,
    options?: {
      readonly tolerateLegacyAttachmentGaps?: boolean
      readonly skipAttachmentBinaryPayloads?: boolean
      readonly revisionRetries?: number
    },
  ): {
    readonly stream: BackupSetStreamSource
    readonly readMeta: () => SnapshotMetaBody | null
    readonly readFailure: () => SnapshotCaptureError | null
    readonly readStaleTransition: () => string | null
  } => {
    const tolerateLegacyAttachmentGaps = options?.tolerateLegacyAttachmentGaps === true
    const skipAttachmentBinaryPayloads = options?.skipAttachmentBinaryPayloads === true
    const revisionRetries = options?.revisionRetries ?? 0
    let producedMeta: SnapshotMetaBody | null = null
    let captureFailure: SnapshotCaptureError | null = null
    let staleTransition: string | null = null

    const failCapture = (err: SnapshotCaptureError): never => {
      captureFailure = err
      throw err
    }

    const stream: BackupSetStreamSource = {
      async produce(sink) {
        if (typeof scopeId !== 'string' || scopeId === '') {
          failCapture(new SnapshotCaptureError('incomplete', 'scopeId 为空：快照必须带账号归属（P0-07）'))
        }
        const revisionBefore = await readRevision().catch((error: unknown) =>
          failCapture(new SnapshotCaptureError('incomplete', `采集起点读不到 revision：${describeError(error)}`)),
        )

        const problems: string[] = []
        const sessionIds = new Set<string>()
        let sessionCount = 0
        let totalMessageCount = 0
        let charsSinceYield = 0
        let lastSessionYieldAt = Date.now()
        const referencedFiles: { readonly id: string; readonly mimeType: string; readonly name: string }[] = []
        const seenRefIds = new Set<string>()
        const attachmentDocs: SnapshotAttachmentEntry[] = []
        const seenAttachments = new Set<string>()
        let attachmentBytes = 0

        // ① 逐条加载并流式写出每个会话（单次仅持 1 条会话对象与 JSON，写完即释放）
        let summaries: readonly { id: string }[] = []
        try {
          summaries = await input.sessionStore.loadSessionSummaries()
        } catch (error) {
          problems.push(`sessions: 读不到会话清单（${describeError(error)}）`)
        }
        const totalSessions = summaries.length
        emitBackupProgress({ stage: 'sessions', completed: 0, total: totalSessions }, true)
        for (const summary of summaries) {
          if (scopeOf() !== scopeId) {
            failCapture(new SnapshotCaptureError('stale', '备份期间账号已切换'))
          }
          let session: Session | undefined
          try {
            session = await input.sessionStore.loadSession(summary.id)
          } catch (error) {
            problems.push(`sessions:${summary.id}: 读取失败（${describeError(error)}）`)
            continue
          }
          if (session === undefined) {
            problems.push(`sessions:${summary.id}: 清单里有、读不出来（并发删除或存储损坏）`)
            continue
          }
          sessionCount += 1
          totalMessageCount += countMessages(session)
          sessionIds.add(session.id)
          if (!skipAttachmentBinaryPayloads) {
            for (const message of session.messages ?? []) {
              if (message.role !== 'user') continue
              for (const file of message.files ?? []) {
                if (!seenRefIds.has(file.id)) {
                  seenRefIds.add(file.id)
                  referencedFiles.push({ id: file.id, mimeType: file.mimeType, name: file.name })
                }
              }
            }
          }
          let serialized: string
          try {
            serialized = bodyOf(`session:${session.id}`, session)
          } catch (error) {
            if (error instanceof SnapshotCaptureError) {
              failCapture(error)
            }
            throw error
          }
          const serializedLen = serialized.length
          await sink.writeDocument({ id: session.id, body: serialized })
          emitBackupProgress({ stage: 'sessions', completed: sessionCount, total: totalSessions })
          charsSinceYield += serializedLen
          if (charsSinceYield >= 256 * 1024 || Date.now() - lastSessionYieldAt >= 16) {
            charsSinceYield = 0
            await new Promise((resolve) => setTimeout(resolve, 0))
            lastSessionYieldAt = Date.now()
          }
        }

        // ② 逐个流式写出被引用的附件原件（单个读入、校验、写流、立刻释放）
        if (referencedFiles.length > 0) {
          emitBackupProgress({ stage: 'attachments', completed: 0, total: referencedFiles.length }, true)
        }
        let processedAttachments = 0
        for (const file of referencedFiles) {
          if (seenAttachments.has(file.id)) continue
          seenAttachments.add(file.id)
          if (scopeOf() !== scopeId) {
            failCapture(new SnapshotCaptureError('stale', '备份期间账号已切换'))
          }
          try {
            const meta = await input.snapshot.attachments.readMeta(file.id)
            const bytes = await input.snapshot.attachments.readOriginal(file.id)
            if (conversationOnly && meta !== undefined && bytes === undefined) {
              continue
            }
            if (meta === undefined) {
              if (tolerateLegacyAttachmentGaps) continue
              problems.push(`attachments:${file.id}: 没有元数据（无法确认原件大小与摘要）`)
              continue
            }
            if (!(bytes instanceof Uint8Array)) {
              if (tolerateLegacyAttachmentGaps) continue
              problems.push(`attachments:${file.id}: 原件字节缺失（附件是不可重建数据，备份必须含原件）`)
              continue
            }
            const sha256 = (await input.sha256Hex(bytes)).toLowerCase()
            if (!tolerateLegacyAttachmentGaps && bytes.length !== meta.size) {
              problems.push(`attachments:${file.id}: 字节数 ${bytes.length} ≠ 元数据 ${meta.size}（原件被截断或元数据过期）`)
              continue
            }
            if (!tolerateLegacyAttachmentGaps && meta.sha256 !== '' && sha256 !== meta.sha256.toLowerCase()) {
              problems.push(`attachments:${file.id}: sha256 与元数据不符（原件已被替换）`)
              continue
            }
            const mime =
              meta.mimeType !== '' ? meta.mimeType : file.mimeType !== '' ? file.mimeType : 'application/octet-stream'
            await sink.writeAttachment({ id: file.id, mime, bytes })
            attachmentDocs.push({
              id: file.id,
              name: meta.name !== '' ? meta.name : file.name,
              mimeType: mime,
              size: tolerateLegacyAttachmentGaps ? bytes.length : meta.size,
              sha256,
              byteLength: bytes.length,
              origin: 'message',
            })
            attachmentBytes += bytes.length
            processedAttachments += 1
            emitBackupProgress({ stage: 'attachments', completed: processedAttachments, total: referencedFiles.length })
            await new Promise((resolve) => setTimeout(resolve, 0))
          } catch (error) {
            if (tolerateLegacyAttachmentGaps) continue
            problems.push(`attachments:${file.id}: 读取失败（${describeError(error)}）`)
          }
        }

        // ③ 用户设置（含自定义指令）
        let settings: unknown
        let settingsCount = 0
        try {
          if (!conversationOnly) {
            settings = await input.snapshot.readSettings()
            if (settings === undefined) {
              problems.push('settings: 读不到用户设置（含自定义指令）')
            } else {
              assertJsonSafe(settings, 'settings')
              settingsCount = 1
            }
          }
        } catch (error) {
          problems.push(`settings: 不可用（${describeError(error)}）`)
        }

        // ④ 草稿
        let drafts: readonly unknown[] = []
        try {
          drafts = await input.snapshot.readDrafts()
          assertJsonSafe(drafts, 'drafts')
        } catch (error) {
          problems.push(`drafts: 不可用（${describeError(error)}）`)
          drafts = []
        }

        // ⑤ 会话记忆与每会话系统提示词
        let memories: readonly unknown[] = []
        try {
          memories = await input.snapshot.readMemories()
          assertJsonSafe(memories, 'memories')
        } catch (error) {
          problems.push(`memories: 不可用（${describeError(error)}）`)
          memories = []
        }

        let sessionPrompts: Readonly<Record<string, string>> | undefined
        if (input.snapshot.readSessionPrompts !== undefined && !skipAttachmentBinaryPayloads) {
          try {
            const rawPrompts = await input.snapshot.readSessionPrompts()
            assertJsonSafe(rawPrompts, 'session-prompts')
            const scopedPrompts: Record<string, string> = {}
            for (const [sessionId, promptText] of Object.entries(rawPrompts)) {
              if (sessionIds.has(sessionId) && typeof promptText === 'string' && promptText !== '') {
                scopedPrompts[sessionId] = promptText
              }
            }
            sessionPrompts = scopedPrompts
          } catch (error) {
            problems.push(`session-prompts: 不可用（${describeError(error)}）`)
          }
        }

        // ⑥ 用户单独素材（逐个流式写入附件归档）
        const appAssets: SnapshotAppAssetEntry[] = []
        try {
          const raw = conversationOnly ? [] : await input.snapshot.readAppAssets()
          for (const asset of raw) {
            const id = `asset:${asset.key}`
            if (seenAttachments.has(id)) {
              problems.push(`app-assets:${asset.key}: 重复 key`)
              continue
            }
            seenAttachments.add(id)
            if (!(asset.bytes instanceof Uint8Array)) {
              if (tolerateLegacyAttachmentGaps) continue
              problems.push(`app-assets:${asset.key}: 缺少素材字节（不可重建）`)
              continue
            }
            const sha256 = (await input.sha256Hex(asset.bytes)).toLowerCase()
            const mime = asset.mime ?? 'application/octet-stream'
            await sink.writeAttachment({ id, mime, bytes: asset.bytes })
            attachmentDocs.push({
              id,
              name: asset.key,
              mimeType: mime,
              size: asset.bytes.length,
              sha256,
              byteLength: asset.bytes.length,
              origin: 'app-asset',
            })
            appAssets.push({
              key: asset.key,
              mime: asset.mime ?? null,
              updatedAt: asset.updatedAt ?? null,
              attachmentId: id,
              sha256,
              byteLength: asset.bytes.length,
            })
            attachmentBytes += asset.bytes.length
          }
        } catch (error) {
          problems.push(`app-assets: 不可用（${describeError(error)}）`)
        }

        const revisionAfter = await readRevision().catch((error: unknown) =>
          failCapture(new SnapshotCaptureError('incomplete', `采集终点读不到 revision：${describeError(error)}`)),
        )
        if (revisionBefore !== revisionAfter) {
          staleTransition = `${revisionBefore}→${revisionAfter}`
          failCapture(
            new SnapshotCaptureError(
              'stale',
              `采集期间有新写入（${staleTransition}），拒绝生成撕裂快照`,
              [staleTransition],
            ),
          )
        }
        if (problems.length > 0) {
          failCapture(
            new SnapshotCaptureError(
              'incomplete',
              `快照缺项 ${problems.length} 处，拒绝生成不完整的备份：${problems[0]}`,
              problems,
            ),
          )
        }
        if (scopeOf() !== scopeId) {
          failCapture(new SnapshotCaptureError('stale', '备份期间账号已切换'))
        }

        let deletedSessions: string[] = []
        try {
          deletedSessions = [...(await input.tombstones.listDeletedSessionIds())].sort()
        } catch (error) {
          failCapture(
            new SnapshotCaptureError('incomplete', `墓碑读不出来：${describeError(error)}（不折成空集）`, [
              `tombstones: ${describeError(error)}`,
            ]),
          )
        }

        const counts: SnapshotCoverageCounts = {
          sessions: sessionCount,
          messages: totalMessageCount,
          drafts: drafts.length,
          settings: settingsCount,
          appAssets: appAssets.length,
          memories: memories.length,
          attachments: attachmentDocs.length,
          attachmentBytes,
        }
        const meta: SnapshotMetaBody = {
          schema: 1,
          scopeId,
          revisionBefore,
          revisionAfter,
          revisionRetries,
          capturedAt: scheduledAt ?? now(),
          counts,
          coverage: conversationOnly
            ? SNAPSHOT_COVERAGE.filter(
                (category) => category !== 'settings' && category !== 'custom-instructions' && category !== 'app-assets',
              )
            : SNAPSHOT_COVERAGE,
          deletedSessions,
        }
        producedMeta = meta

        // ⑦ 最后写入小型元数据文档（meta / attachments / drafts / memories / settings / app-assets / session-prompts）
        await sink.writeDocument({ id: SNAPSHOT_META_DOC, body: bodyOf('snapshot-meta', meta) })
        await sink.writeDocument({ id: SNAPSHOT_ATTACHMENTS_DOC, body: bodyOf('snapshot-attachments', attachmentDocs) })
        await sink.writeDocument({ id: SNAPSHOT_DRAFTS_DOC, body: bodyOf('snapshot-drafts', drafts) })
        await sink.writeDocument({ id: SNAPSHOT_MEMORIES_DOC, body: bodyOf('snapshot-memories', memories) })
        if (sessionPrompts !== undefined) {
          await sink.writeDocument({
            id: SNAPSHOT_SESSION_PROMPTS_DOC,
            body: bodyOf('snapshot-session-prompts', sessionPrompts),
          })
        }
        if (!conversationOnly) {
          await sink.writeDocument({
            id: SNAPSHOT_SETTINGS_DOC,
            body: bodyOf('snapshot-settings', { settings }),
          })
          await sink.writeDocument({
            id: SNAPSHOT_APP_ASSETS_DOC,
            body: bodyOf('snapshot-app-assets', appAssets),
          })
        }
      },
    }

    return {
      stream,
      readMeta: () => producedMeta,
      readFailure: () => captureFailure,
      readStaleTransition: () => staleTransition,
    }
  }

  const captureOne = async (
    mode: 'full' | 'conversation' | 'immediate' | 'migration-checkpoint',
    scopeId: string,
  ): Promise<Captured> => {
    const storage = mode === 'immediate' ? input.immediateStorage?.(scopeId) : undefined
    const target = storage === undefined
      ? adapter
      : newAdapter(
          storage.files,
          storage.dir,
          resolveRenameFor(storage.files),
          input.immediateNativeArchive?.(scopeId),
        )
    const conversationOnly = mode === 'conversation' || mode === 'immediate' || mode === 'migration-checkpoint'
    const streamOpts =
      mode === 'migration-checkpoint'
        ? { tolerateLegacyAttachmentGaps: true, skipAttachmentBinaryPayloads: true }
        : undefined

    let staleRevisions: string[] = []
    let created: Awaited<ReturnType<PrivateDirBackupAdapter['createBackupSet']>> | null = null
    let meta: SnapshotMetaBody | null = null

    try {
      for (let attempt = 0; attempt < maxRetries; attempt += 1) {
        if (scopeOf() !== scopeId) {
          throw new SnapshotCaptureError('stale', '备份期间账号已切换')
        }
        const source = createStreamingSnapshotSource(scopeId, conversationOnly, undefined, {
          ...streamOpts,
          revisionRetries: attempt,
        })
        const result = await target.createBackupSet({
          documents: [],
          stream: source.stream,
          immediate: mode === 'immediate',
          onStage: (stage) => {
            if (stage === 'verify') {
              emitBackupProgress({ stage: 'verify', completed: 0, total: 1 }, true)
            } else if (stage === 'commit') {
              emitBackupProgress({ stage: 'commit', completed: 1, total: 1 }, true)
            }
          },
          ...(mode === 'immediate'
            ? {
                identity: {
                  scopeId,
                  generation: 1,
                  parentBackupId: null,
                  snapshotRevision: 0,
                  lastDurableSequence: null,
                },
              }
            : {}),
        })
        const failure = source.readFailure()
        if (failure !== null) {
          const transition = source.readStaleTransition()
          if (failure.kind === 'stale' && transition !== null) {
            staleRevisions = [...staleRevisions, transition]
            continue
          }
          throw failure
        }
        created = result
        meta = source.readMeta()
        break
      }

      if (created !== null && !created.ok) {
        throw new SnapshotCaptureError(
          'write-failed',
          `创建恢复点失败（${created.reason}）：${created.detail}`,
          [created.detail],
        )
      }
      if (created === null || meta === null) {
        throw new SnapshotCaptureError(
          'stale',
          `采集期间持续有新写入（重采 ${maxRetries} 轮仍不稳定：${staleRevisions.join('; ')}），拒绝生成撕裂快照`,
          staleRevisions,
        )
      }
      if (scopeOf() !== scopeId) {
        throw new SnapshotCaptureError('stale', '备份提交期间账号已切换')
      }
      const createdId = created.id
      if (mode === 'immediate') {
        // 流式 createBackupSet 内部已在提交前完成门①+门②+门③全量读回校验；未标记 verifiedOnCreate 时才补跑二次校验
        if (created.verifiedOnCreate !== true) {
          emitBackupProgress({ stage: 'verify', completed: 0, total: 1 }, true)
          const verified =
            typeof target.verifyBackupSet === 'function'
              ? await target.verifyBackupSet(createdId)
              : await target.restoreFromSet(createdId)
          if (!verified.ok) {
            throw new SnapshotCaptureError('write-failed', `新备份回读校验失败（${verified.reason}）：${verified.detail}`)
          }
        }
        const listed = await target.listBackupSets()
        if (!listed.ok) {
          throw new SnapshotCaptureError('write-failed', `回收旧备份前无法读取目录：${listed.detail ?? 'unknown'}`)
        }
        const previous = listed.sets.filter((set) =>
          set.scopeId === scopeId && /^b-immediate-\d+$/.test(set.id) && set.id !== createdId,
        )
        if (previous.length > 0) {
          const retired = await target.pruneByRetention({ remove: previous.map((set) => set.id), protectIds: [createdId] })
          for (const id of retired.removed) await dropIndexEntry(id)
          if (retired.failed.length > 0) {
            throw new SnapshotCaptureError('write-failed', '新备份已验证，旧备份回收未完成', retired.failed.map((entry) => entry.detail))
          }
        }
      }
      lastWriteAt = created.manifest.createdAt
      invalidateVerifiedCatalogCache()
      await writeIndex(created.id, {
        sessions: meta.counts.sessions,
        messages: meta.counts.messages,
        files: meta.counts.attachments,
        bytes:
          created.manifest.mainArchive.bytes + (created.manifest.attachmentsArchive?.bytes ?? 0),
        capturedAt: meta.capturedAt,
        encrypted: created.encrypted,
      })
      return { id: created.id, meta }
    } finally {
      emitBackupProgress(null, true)
    }
  }

  // One writer per live assembly: archive IDs, temporary cleanup and retention must not race.
  let captureTail: Promise<unknown> = Promise.resolve()
  const runExclusive = <T>(run: () => Promise<T>): Promise<T> => {
    const next = captureTail.then(() => run())
    captureTail = next.catch(() => undefined)
    return next
  }
  const captureCurrentSnapshot = (
    mode: 'full' | 'conversation' | 'immediate' | 'migration-checkpoint' = 'full',
  ): Promise<Captured> => {
    const scopeId = scopeOf()
    const capture = () => {
      if (scopeOf() !== scopeId) {
        throw new SnapshotCaptureError('stale', '备份开始前账号已切换')
      }
      return captureOne(mode, scopeId)
    }
    return runExclusive(() =>
      mode === 'immediate' && input.lockImmediate !== undefined
        ? input.lockImmediate(capture)
        : capture(),
    )
  }

  // ── 恢复：staging → 校验 → 激活（共用高风险事务协议 staged → applying → committed | rolled-back）

  /** 分区撤销项的固定 id（写端口是整份替换，所以前像是「那一类数据的整体」）。 */
  const DRAFTS_UNDO_ID = '__restore_drafts__'
  const SETTINGS_UNDO_ID = '__restore_settings__'
  const SESSION_PROMPTS_UNDO_ID = '__restore_session_prompts__'
  const APP_ASSETS_UNDO_ID = '__restore_app_assets__'
  const MEMORIES_UNDO_ID = '__restore_memories__'

  type AppAssetUndoManifestItem = {
    readonly key: string
    readonly mime: string | null
    readonly updatedAt: number | null
    readonly blobPath: string | null
    readonly sha256: string | null
  }

  const requireRestoreSections = (what: string): MobileSnapshotWriters => {
    const writers = input.restoreSections
    if (writers === undefined) {
      throw new Error(`撤销${what}需要 restoreSections 写端口，但装配层没有注入：撤不掉就不能说「已回滚」`)
    }
    return writers
  }

  /**
   * 恢复的撤销执行器：**每一类数据**都要能写回前像（会话 / 附件元数据 / 附件原件 /
   * 草稿 / 设置 / 素材 / 记忆）。撤不掉的那一项必须抛错 —— 由协议保留 `applying`，
   * 绝不「跳过然后宣布回滚成功」。
   */
  const applyRestoreUndo = async (record: UndoRecord): Promise<readonly string[]> =>
    applyUndoRecord(record, async (entry) => {
      switch (entry.kind) {
        case 'session': {
          if (entry.existed && entry.before !== null) {
            await input.sessionStore.saveSession(entry.before as Session)
            return
          }
          await input.sessionStore.deleteSession(entry.id)
          return
        }
        case 'attachment-meta': {
          if (entry.existed && entry.before !== null) {
            await input.snapshot.attachments.writeMeta(entry.before as AttachmentMeta)
            return
          }
          const deleteMeta = input.snapshot.attachments.deleteMeta
          if (deleteMeta === undefined) {
            // 底座 AttachmentPorts 没有 deleteMeta：本次新增的元数据行撤不掉。
            // 这时必须**如实报失败**（协议会保留 applying），不能悄悄放过。
            throw new Error('本次新增的附件元数据无法删除（附件端口缺 deleteMeta）')
          }
          await deleteMeta(entry.id)
          return
        }
        case 'attachment-original': {
          if (entry.existed) {
            if (entry.blobPath === undefined) {
              throw new Error('前像里没有旧原件字节（blobPath 缺失）')
            }
            const bytes = await input.files.readBytes(entry.blobPath)
            if (entry.sha256 !== undefined && (await input.sha256Hex(bytes)).toLowerCase() !== entry.sha256) {
              throw new Error('撤销区里的旧原件摘要不符：拒绝写回被篡改的字节')
            }
            const previousMeta = record.entries.find((item) => item.kind === 'attachment-meta' && item.id === entry.id)
            if (previousMeta?.existed && previousMeta.before !== null) {
              await input.snapshot.attachments.writeMeta(previousMeta.before as AttachmentMeta)
            }
            await input.snapshot.attachments.writeOriginal(entry.id, bytes)
            return
          }
          const deleteOriginal = input.snapshot.attachments.deleteOriginal
          if (deleteOriginal === undefined) {
            throw new Error('本次新增的原件无法删除（附件端口缺 deleteOriginal）')
          }
          await deleteOriginal(entry.id)
          return
        }
        case 'draft': {
          const drafts = Array.isArray(entry.before) ? (entry.before as readonly unknown[]) : []
          await requireRestoreSections('草稿').writeDrafts(drafts)
          return
        }
        case 'settings': {
          if (entry.id === SESSION_PROMPTS_UNDO_ID) {
            const writePrompts = requireRestoreSections('会话系统提示词').writeSessionPrompts
            if (writePrompts === undefined) {
              throw new Error('撤销会话系统提示词需要 restoreSections.writeSessionPrompts 写端口')
            }
            const payload = (entry.before ?? {}) as {
              readonly prompts?: Readonly<Record<string, string>>
              readonly targetSessionIds?: readonly string[]
            }
            await writePrompts(payload.prompts ?? {}, payload.targetSessionIds ?? [])
            return
          }
          await requireRestoreSections('设置').writeSettings(entry.before)
          return
        }
        case 'session-memory': {
          const memories = Array.isArray(entry.before) ? (entry.before as readonly unknown[]) : []
          await requireRestoreSections('会话记忆').writeMemories(memories)
          return
        }
        case 'app-asset': {
          const manifest = Array.isArray(entry.before) ? (entry.before as readonly AppAssetUndoManifestItem[]) : []
          const assets: SnapshotAppAsset[] = []
          for (const item of manifest) {
            const bytes = item.blobPath === null ? undefined : await input.files.readBytes(item.blobPath)
            if (bytes !== undefined && item.sha256 !== null && (await input.sha256Hex(bytes)).toLowerCase() !== item.sha256) {
              throw new Error(`撤销区里的素材 ${item.key} 摘要不符：拒绝写回被篡改的字节`)
            }
            assets.push({
              key: item.key,
              ...(item.mime === null ? {} : { mime: item.mime }),
              ...(item.updatedAt === null ? {} : { updatedAt: item.updatedAt }),
              ...(bytes === undefined ? {} : { bytes }),
            })
          }
          await requireRestoreSections('用户素材').writeAppAssets(assets)
          return
        }
        case 'record': {
          throw new Error('恢复事务不应出现 record 类撤销项')
        }
      }
    })

  const jsonSafeOf = (label: string, value: unknown): unknown => {
    assertJsonSafe(value, label)
    return value
  }

  /**
   * 采集恢复的**全部前像**：会话（含消息与分支）、附件元数据、附件原件字节、
   * 草稿、设置（含自定义指令）、素材、会话记忆。
   *
   * 读失败即抛（由调用方转成「终止且零写入」）—— 这里**没有** `catch { before = undefined }`：
   * 把读取异常折成「记录不存在」，回滚时就会「成功」地删掉本来存在的数据。
   */
  const readRestoreBeforeImages = async (txn: HighRiskTxn, plan: RestorePlan): Promise<UndoRecord> => {
    const queries: BeforeImageQuery[] = [
      ...plan.attachments.map((attachment): BeforeImageQuery => ({ kind: 'attachment-meta', id: attachment.id })),
      ...plan.attachments.map((attachment): BeforeImageQuery => ({ kind: 'attachment-original', id: attachment.id })),
      ...plan.sessions.map((session): BeforeImageQuery => ({ kind: 'session', id: session.id })),
    ]
    const entries: UndoEntry[] = [
      ...(await collectBeforeImages({
        queries,
        undo: txn.undo,
        read: async (query): Promise<BeforeImageRead> => {
          if (query.kind === 'session') {
            const session = await input.sessionStore.loadSession(query.id)
            return session === undefined ? { existed: false } : { existed: true, before: session }
          }
          if (query.kind === 'attachment-meta') {
            const meta = await input.snapshot.attachments.readMeta(query.id)
            return meta === undefined ? { existed: false } : { existed: true, before: meta }
          }
          if (query.kind === 'attachment-original') {
            const bytes = await input.snapshot.attachments.readOriginal(query.id)
            return bytes === undefined ? { existed: false } : { existed: true, before: null, blob: bytes }
          }
          throw new Error(`恢复事务不采这类前像：${query.kind}`)
        },
      })),
    ]

    const sectionsNeeded =
      plan.drafts.length > 0 ||
      plan.settingsPresent ||
      plan.sessionPromptsPresent ||
      plan.appAssets.length > 0 ||
      plan.memories.length > 0
    if (sectionsNeeded) {
      requireRestoreSections('草稿/设置/素材/记忆')
      entries.push({
        kind: 'draft',
        id: DRAFTS_UNDO_ID,
        existed: true,
        before: jsonSafeOf('undo-drafts', await input.snapshot.readDrafts()),
      })
      if (plan.settingsPresent) {
        entries.push({
          kind: 'settings',
          id: SETTINGS_UNDO_ID,
          existed: true,
          before: jsonSafeOf('undo-settings', await input.snapshot.readSettings()),
        })
      }
      if (plan.sessionPromptsPresent) {
        const beforePrompts =
          input.snapshot.readSessionPrompts === undefined ? {} : await input.snapshot.readSessionPrompts()
        const targetSessionIds = [
          ...new Set([...plan.sessions.map((session) => session.id), ...Object.keys(beforePrompts)]),
        ]
        entries.push({
          kind: 'settings',
          id: SESSION_PROMPTS_UNDO_ID,
          existed: true,
          before: jsonSafeOf('undo-session-prompts', { prompts: beforePrompts, targetSessionIds }),
        })
      }
      entries.push({
        kind: 'session-memory',
        id: MEMORIES_UNDO_ID,
        existed: true,
        before: jsonSafeOf('undo-memories', await input.snapshot.readMemories()),
      })
      if (plan.appAssets.length > 0) {
        const manifest: AppAssetUndoManifestItem[] = []
        for (const asset of await input.snapshot.readAppAssets()) {
          const blob = asset.bytes
          const ref = blob === undefined ? null : await txn.undo.putBlob(`asset-${asset.key}`, blob)
          manifest.push({
            key: asset.key,
            mime: asset.mime ?? null,
            updatedAt: asset.updatedAt ?? null,
            blobPath: ref?.path ?? null,
            sha256: ref?.sha256 ?? null,
          })
        }
        entries.push({ kind: 'app-asset', id: APP_ASSETS_UNDO_ID, existed: true, before: manifest })
      }
    }

    return {
      schema: 1,
      operation: 'restore',
      txId: txn.txId,
      scopeId: scopeOf(),
      createdAt: now(),
      protectUntil: now() + DEFAULT_PROTECT_WINDOW_MS,
      entries,
    }
  }

  type RestorePlan = {
    readonly sessions: readonly Session[]
    readonly attachments: readonly { id: string; mime: string; bytes: Uint8Array; meta: AttachmentMeta | null }[]
    readonly drafts: readonly unknown[]
    readonly settings: unknown
    readonly settingsPresent: boolean
    readonly sessionPrompts: Readonly<Record<string, string>>
    readonly sessionPromptsPresent: boolean
    readonly appAssets: readonly { key: string; mime: string | null; updatedAt: number | null; bytes: Uint8Array }[]
    readonly memories: readonly unknown[]
  }

  const failure = (
    phase: string,
    code: string,
    detail: string,
    rollbackPointIds: readonly string[],
  ): RestorePortResult => ({ ok: false, phase, code, detail, rollbackPointIds })

  // 会话和附件是本机共享资源，所有账号的恢复与结算共用同一个队列。
  let restoreTail: Promise<void> = Promise.resolve()
  const enqueueRestore = <T>(run: () => Promise<T>): Promise<T> => {
    const result = restoreTail.then(run)
    restoreTail = result.then(() => undefined, () => undefined)
    return result
  }

  /**
   * 断点续作（**恢复与导入共用同一个结清实现** `settlePendingJournal`）：
   *   · `staged` ⇒ 主库没动过，标 `rolled-back`；
   *   · `applying` ⇒ 按撤销记录撤回；**任一项失败就保留 applying + 撤销记录 + journal 并抛错**
   *     （标 `rolled-back` 等于对下次启动谎报「干净」，那才是静默放行半截数据）；
   *   · 撤销记录缺失 ⇒ 抛错（主库状态未知，不许假装已回滚）；
   *   · `committed` / `rolled-back` ⇒ 幂等 no-op（重复结清不改数据）。
   */
  const settleRestoreJournal = () => settlePendingJournal({
    journal: journalOf(),
    files: input.files,
    hash: input.sha256Hex,
    now,
    applyUndo: applyRestoreUndo,
  })

  const recoverPending = async (): Promise<RecoveryNote> => {
    const settled = await enqueueRestore(settleRestoreJournal)
    return {
      state: settled.state,
      note: settled.state === 'none' ? '没有未完成的恢复事务' : settled.note,
    }
  }

  const planDigestOf = async (targetId: string, objects: readonly { id: string; sha256: string }[]): Promise<string> => {
    const canonical = JSON.stringify({
      targetId,
      objects: [...objects].sort((a, b) => a.id.localeCompare(b.id)).map((item) => `${item.id}:${item.sha256}`),
    })
    return input.sha256Hex(encodeUtf8(canonical))
  }

  /**
   * 恢复的「staging → 校验 → 前像 → 激活 → 回读 → 提交」。**唯一**写现场的路径。
   *
   * 逻辑原子提交的顺序（没有第二套在线数据库，也不假装有 SQLite 单事务端口）：
   *   CAS 原件先发布并校验哈希 → 附件元数据 / 分区 / 会话（含文件引用）顺序写入
   *   → 回读核对 → 写提交标记（committed）。旧原件在整个事务与保护窗口
   *   （`protectUntil`，见 journal）内**不回收**。
   */
  const applyRestore = async (
    targetId: string,
    plan: RestorePlan,
    rollbackPointIds: readonly string[],
  ): Promise<RestorePortResult> => {
    const scopeId = scopeOf()
    const txId = nextTxId()

    const sectionsNeeded =
      plan.drafts.length > 0 ||
      plan.settingsPresent ||
      plan.sessionPromptsPresent ||
      plan.appAssets.length > 0 ||
      plan.memories.length > 0
    // 备份里有分区数据却没写端口 ⇒ 失败关闭，且此刻还没有动任何字节。
    if (
      (sectionsNeeded && input.restoreSections === undefined) ||
      (plan.sessionPromptsPresent && input.restoreSections?.writeSessionPrompts === undefined)
    ) {
      return failure(
        'restore-sections',
        'sections-not-wired',
        '备份包含草稿/设置/会话提示词/素材/记忆，但装配层没有注入完整的 restoreSections 写端口：恢复会少数据，拒绝继续',
        rollbackPointIds,
      )
    }

    const txn = createHighRiskTxn({
      operation: 'restore',
      scopeId,
      txId,
      targetId,
      journal: journalOf(),
      files: input.files,
      hash: input.sha256Hex,
      now,
      applyUndo: applyRestoreUndo,
      ...(input.txnHook === undefined ? {} : { hook: input.txnHook }),
    })

    // ── ① 暂存：所有要写进主库的对象先落暂存区（此时主库一个字节都没动）
    let staged: readonly StagedObject[]
    try {
      staged = await txn.stageObjects([
        ...plan.sessions.map((session: Session) => ({
          id: `session:${session.id}`,
          bytes: encodeUtf8(JSON.stringify(session)),
        })),
        ...plan.attachments.map((attachment) => ({ id: `attachment:${attachment.id}`, bytes: attachment.bytes })),
      ])
    } catch (error) {
      return failure('staging', 'staging-write-failed', `暂存区写入失败：${describeError(error)}`, rollbackPointIds)
    }

    // ── ② journal `staged`（计划摘要 = 对象 id + sha256 的摘要）
    try {
      await txn.markStaged({
        objectCount: staged.length,
        planDigest: await planDigestOf(
          targetId,
          staged.map((item) => ({ id: item.id, sha256: item.sha256 })),
        ),
      })
    } catch (error) {
      await txn.discardStaging()
      return failure('staging', 'journal-write-failed', `恢复 journal 写入失败：${describeError(error)}`, rollbackPointIds)
    }

    // ── ③ 暂存校验：逐对象回读、比 sha256 与字节数（不通过就不许激活）
    try {
      await txn.verifyStaged(staged)
    } catch (error) {
      await txn.rollback('暂存区校验失败，主库未动')
      return failure('staging-verify', 'staging-verify-failed', `暂存区校验失败：${describeError(error)}`, rollbackPointIds)
    }

    // ── ④ 前像：读失败 ⇒ **终止**（零写入；此时主库仍未被碰过）
    let undoRecord: UndoRecord
    try {
      undoRecord = await readRestoreBeforeImages(txn, plan)
      await txn.point('before-images')
    } catch (error) {
      await txn.rollback('读前像失败，终止恢复')
      return failure(
        'before-images',
        'before-image-unreadable',
        `读前像失败，已终止且没有写主库：${describeError(error)}`,
        rollbackPointIds,
      )
    }

    // ── ⑤ 撤销记录 + journal `applying`（必须在写主库之前都落盘）
    try {
      await txn.markApplying(undoRecord)
    } catch (error) {
      await txn.rollback('撤销记录写入失败，主库未动')
      return failure('undo', 'undo-write-failed', `撤销记录写入失败：${describeError(error)}`, rollbackPointIds)
    }

    /**
     * 失败处理：按撤销记录回滚。**回滚有残留就抛错**（保留 applying + 撤销记录 + journal），
     * 不返回一个「看起来干净的失败」—— 那会让下次启动以为已经收拾干净。
     */
    const failAndRollback = async (phase: string, code: string, detail: string): Promise<RestorePortResult> => {
      const outcome = await txn.rollback(detail)
      if (!outcome.ok) {
        throw new TxnProtocolError(
          'rollback-incomplete',
          `恢复失败且回滚有 ${outcome.problems.length} 项残留（journal 保留 applying，下次启动继续结清）：${outcome.problems.join('; ')}`,
          { txId, problems: outcome.problems },
        )
      }
      return failure(phase, code, `${detail}（已按撤销记录回滚，主库仍是旧数据）`, rollbackPointIds)
    }

    let restoredSessions = 0
    let restoredFiles = 0

    // SQLite's original-byte writer uses the metadata row for its digest and FK.
    // Both changes are journaled and rolled back together before any session refers to them.
    try {
      for (const attachment of plan.attachments) {
        if (attachment.meta !== null) {
          await input.snapshot.attachments.writeMeta(attachment.meta)
        }
        const sha256 = (await input.sha256Hex(attachment.bytes)).toLowerCase()
        await input.snapshot.attachments.writeOriginal(attachment.id, attachment.bytes)
        const back = await input.snapshot.attachments.readOriginal(attachment.id)
        if (!(back instanceof Uint8Array)) {
          throw new Error(`原件 ${attachment.id} 写完读不回来`)
        }
        if ((await input.sha256Hex(back)).toLowerCase() !== sha256) {
          throw new Error(`原件 ${attachment.id} 回读 sha256 不符`)
        }
        restoredFiles += 1
      }
      await txn.point('publish-originals')
    } catch (error) {
      return await failAndRollback(
        'apply-attachments',
        'attachment-write-failed',
        `附件原件写入失败：${describeError(error)}`,
      )
    }

    // ── ⑦ Restore section rows only after their referenced sessions exist.
    try {
      for (const session of plan.sessions) {
        await input.sessionStore.saveSession(session)
        restoredSessions += 1
      }
    } catch (error) {
      return await failAndRollback('apply-sessions', 'session-write-failed', `会话写入失败：${describeError(error)}`)
    }

    if (sectionsNeeded) {
      const writers = input.restoreSections
      if (writers === undefined) {
        return await failAndRollback('restore-sections', 'sections-not-wired', '分区写端口缺失，拒绝继续')
      }
      try {
        if (plan.drafts.length > 0) {
          await writers.writeDrafts(plan.drafts)
        }
        if (plan.settingsPresent) {
          await writers.writeSettings(plan.settings)
        }
        if (plan.sessionPromptsPresent) {
          if (writers.writeSessionPrompts === undefined) {
            throw new Error('缺少 restoreSections.writeSessionPrompts 写端口')
          }
          await writers.writeSessionPrompts(
            plan.sessionPrompts,
            plan.sessions.map((session) => session.id),
          )
        }
        if (plan.appAssets.length > 0) {
          await writers.writeAppAssets(
            plan.appAssets.map((asset) => ({
              key: asset.key,
              ...(asset.mime === null ? {} : { mime: asset.mime }),
              ...(asset.updatedAt === null ? {} : { updatedAt: asset.updatedAt }),
              bytes: asset.bytes,
            })),
          )
        }
        if (plan.memories.length > 0) {
          await writers.writeMemories(plan.memories)
        }
      } catch (error) {
        return await failAndRollback('restore-sections', 'section-write-failed', `分区写入失败：${describeError(error)}`)
      }
    }

    try {
      await txn.point('apply-structured')
    } catch (error) {
      return await failAndRollback('apply-sessions', 'session-write-failed', `会话写入失败：${describeError(error)}`)
    }

    // ── ⑧ 回读核对：写进去的东西必须读得回来（否则等于没恢复）
    const verifyProblems: string[] = []
    for (const session of plan.sessions) {
      try {
        const back = await input.sessionStore.loadSession(session.id)
        if (back === undefined) {
          verifyProblems.push(`session:${session.id}: 写完读不回来`)
        } else if (countMessages(back) !== countMessages(session)) {
          verifyProblems.push(`session:${session.id}: 消息数 ${countMessages(back)} ≠ ${countMessages(session)}`)
        }
      } catch (error) {
        verifyProblems.push(`session:${session.id}: 回读失败（${describeError(error)}）`)
      }
    }
    for (const attachment of plan.attachments) {
      try {
        const bytes = await input.snapshot.attachments.readOriginal(attachment.id)
        if (!(bytes instanceof Uint8Array)) {
          verifyProblems.push(`attachment:${attachment.id}: 原件写完读不回来`)
          continue
        }
        if ((await input.sha256Hex(bytes)).toLowerCase() !== (await input.sha256Hex(attachment.bytes)).toLowerCase()) {
          verifyProblems.push(`attachment:${attachment.id}: 回读 sha256 不符`)
        }
      } catch (error) {
        verifyProblems.push(`attachment:${attachment.id}: 回读失败（${describeError(error)}）`)
      }
    }
    if (verifyProblems.length > 0) {
      return await failAndRollback('verify', 'apply-verify-failed', `恢复后回读核对失败：${verifyProblems.join('; ')}`)
    }
    try {
      await txn.point('verify-readback')
    } catch (error) {
      return await failAndRollback('verify', 'verify-readback-failed', `回读核对注入点失败：${describeError(error)}`)
    }

    // ── ⑨ 提交标记：唯一代表「本次恢复成立」的标记（写它就等于切换现场）
    const committed = await txn.markCommitted(
      `已提交：会话 ${restoredSessions}、附件 ${restoredFiles}；旧原件保护窗口到 ${now() + DEFAULT_PROTECT_WINDOW_MS} 之前不回收`,
    )
    lastWriteAt = committed.committedAt
    return {
      ok: true,
      rollbackPointIds,
      restored: {
        sessions: restoredSessions,
        files: restoredFiles,
        missingFiles: countUnavailableReferences(plan.sessions, new Set(plan.attachments.map((item) => item.id))),
      },
    }
  }

  // ── 从备份集内容还原出恢复计划（含 scope / 墓碑判定）

  const readSnapshotMeta = (documents: readonly { id: string; body: string }[]): SnapshotMetaBody | undefined => {
    const doc = documents.find((item) => item.id === SNAPSHOT_META_DOC)
    if (doc === undefined) {
      return undefined
    }
    try {
      const parsed = parseJsonBody('snapshot-meta', doc.body)
      if (typeof parsed !== 'object' || parsed === null) {
        return undefined
      }
      const meta = parsed as Partial<SnapshotMetaBody>
      if (meta.schema !== 1 || typeof meta.scopeId !== 'string') {
        return undefined
      }
      return meta as SnapshotMetaBody
    } catch {
      return undefined
    }
  }

  const buildPlan = (
    documents: readonly { id: string; body: string }[],
    attachments: readonly { id: string; mime: string; bytes: Uint8Array }[],
  ): { ok: true; plan: RestorePlan } | { ok: false; detail: string } => {
    const bytesById = new Map(attachments.map((item) => [item.id, item]))
    const attachmentDocs = (() => {
      const doc = documents.find((item) => item.id === SNAPSHOT_ATTACHMENTS_DOC)
      if (doc === undefined) {
        return new Map<string, SnapshotAttachmentEntry>()
      }
      try {
        const parsed = parseJsonBody('snapshot-attachments', doc.body)
        return Array.isArray(parsed)
          ? new Map<string, SnapshotAttachmentEntry>(
              (parsed as SnapshotAttachmentEntry[]).map((entry) => [entry.id, entry]),
            )
          : new Map<string, SnapshotAttachmentEntry>()
      } catch {
        return new Map<string, SnapshotAttachmentEntry>()
      }
    })()

    const sessions: Session[] = []
    for (const doc of documents) {
      if (isInternalSnapshotDoc(doc.id)) {
        continue
      }
      try {
        sessions.push(parseJsonBody(`session:${doc.id}`, doc.body) as Session)
      } catch (error) {
        return { ok: false, detail: `会话 ${doc.id} 解析失败：${describeError(error)}` }
      }
    }

    const planAttachments: { id: string; mime: string; bytes: Uint8Array; meta: AttachmentMeta | null }[] = []
    for (const entry of attachmentDocs.values()) {
      if (entry.origin !== 'message') {
        continue
      }
      const stored = bytesById.get(entry.id)
      if (stored === undefined) {
        return { ok: false, detail: `附件 ${entry.id} 在归档里没有字节（引用悬空）` }
      }
      planAttachments.push({
        id: entry.id,
        mime: entry.mimeType,
        bytes: stored.bytes,
        meta: {
          id: entry.id,
          name: entry.name,
          mimeType: entry.mimeType,
          size: entry.size,
          sha256: entry.sha256,
        },
      })
    }
    // 归档里有字节但目录里没有登记：说明闭包被破坏（宁可失败，不静默丢掉）
    for (const stored of attachments) {
      const declared = attachmentDocs.get(stored.id)
      if (declared === undefined) {
        return { ok: false, detail: `归档里的附件 ${stored.id} 不在附件目录中（闭包被破坏）` }
      }
    }

    let drafts: readonly unknown[] = []
    let settings: unknown
    let settingsPresent = false
    let sessionPrompts: Record<string, string> = {}
    let sessionPromptsPresent = false
    let memories: readonly unknown[] = []
    let appAssets: { key: string; mime: string | null; updatedAt: number | null; bytes: Uint8Array }[] = []

    const draftsDoc = documents.find((item) => item.id === SNAPSHOT_DRAFTS_DOC)
    if (draftsDoc !== undefined) {
      const parsed = parseJsonBody('snapshot-drafts', draftsDoc.body)
      drafts = Array.isArray(parsed) ? (parsed as readonly unknown[]) : []
    }
    const settingsDoc = documents.find((item) => item.id === SNAPSHOT_SETTINGS_DOC)
    if (settingsDoc !== undefined) {
      const parsed = parseJsonBody('snapshot-settings', settingsDoc.body) as { settings?: unknown } | null
      if (parsed !== null && typeof parsed === 'object' && 'settings' in parsed && parsed.settings !== undefined) {
        settings = parsed.settings
        settingsPresent = true
      }
    }
    const sessionPromptsDoc = documents.find((item) => item.id === SNAPSHOT_SESSION_PROMPTS_DOC)
    if (sessionPromptsDoc !== undefined) {
      const parsed = parseJsonBody('snapshot-session-prompts', sessionPromptsDoc.body)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const normalized: Record<string, string> = {}
        for (const [sessionId, promptText] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof promptText === 'string' && promptText !== '') {
            normalized[sessionId] = promptText
          }
        }
        sessionPrompts = normalized
        sessionPromptsPresent = true
      }
    }
    const memoriesDoc = documents.find((item) => item.id === SNAPSHOT_MEMORIES_DOC)
    if (memoriesDoc !== undefined) {
      const parsed = parseJsonBody('snapshot-memories', memoriesDoc.body)
      memories = Array.isArray(parsed) ? (parsed as readonly unknown[]) : []
    }
    const assetsDoc = documents.find((item) => item.id === SNAPSHOT_APP_ASSETS_DOC)
    if (assetsDoc !== undefined) {
      const parsed = parseJsonBody('snapshot-app-assets', assetsDoc.body)
      if (Array.isArray(parsed)) {
        appAssets = (parsed as SnapshotAppAssetEntry[]).map((entry) => {
          const stored = bytesById.get(entry.attachmentId)
          if (stored === undefined) {
            throw new Error(`素材 ${entry.key} 在归档里没有字节（引用悬空）`)
          }
          return { key: entry.key, mime: entry.mime, updatedAt: entry.updatedAt, bytes: stored.bytes }
        })
      }
    }

    return {
      ok: true,
      plan: {
        sessions,
        attachments: planAttachments,
        drafts,
        settings,
        settingsPresent,
        sessionPrompts,
        sessionPromptsPresent,
        appAssets,
        memories,
      },
    }
  }

  // ── 目录 / 预览
  // 同一轮备份操作中 backupNow / status / points 会在数秒内连调多次 catalog.list()：
  // 复用 8 秒内已验过且元信息指纹（scope + 备份集合 ID 与字节数）未变的校验结果，避免对 150MB 备份连续全盘哈希 5 遍。
  const CATALOG_VERIFY_CACHE_MS = 8_000
  let verifiedCatalogCache: {
    readonly scopeId: string
    readonly fingerprint: string
    readonly verifiedAt: number
    readonly rows: readonly RecoveryPointRow[]
  } | null = null
  function invalidateVerifiedCatalogCache(): void {
    verifiedCatalogCache = null
  }
  const catalogFingerprintOf = (sets: readonly { readonly id: string; readonly createdAt: number; readonly bytes: number; readonly complete: boolean }[]): string =>
    sets.map((s) => `${s.id}:${s.createdAt}:${s.bytes}:${s.complete ? 1 : 0}`).join('|')

  const catalog: RecoveryPointCatalog = {
    list: async (): Promise<readonly RecoveryPointRow[]> => {
      const currentScope = scopeOf()
      const currentTime = now()
      if (
        verifiedCatalogCache !== null &&
        verifiedCatalogCache.scopeId === currentScope &&
        currentTime - verifiedCatalogCache.verifiedAt >= 0 &&
        currentTime - verifiedCatalogCache.verifiedAt < CATALOG_VERIFY_CACHE_MS
      ) {
        const quick = await adapter.listBackupSets({ verifyBytes: false }).catch(() => null)
        if (quick !== null && quick.ok && catalogFingerprintOf(quick.sets) === verifiedCatalogCache.fingerprint) {
          return verifiedCatalogCache.rows
        }
      }
      const listed = await adapter.listBackupSets({ verifyBytes: true })
      if (!listed.ok) {
        throw new Error(listed.detail ?? '无法读取恢复点目录')
      }
      const chronological = [...listed.sets].sort(
        (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
      )
      const genById = new Map<string, number>()
      chronological.forEach((set, idx) => {
        genById.set(set.id, idx + 1)
      })
      const index = await readIndex()
      const rows = listed.sets.map((set, idx): RecoveryPointRow => {
        const counted = index.sets[set.id]
        return {
          id: set.id,
          generation: genById.get(set.id) ?? parseBackupNumber(set.id, idx),
          createdAt: set.createdAt,
          operation: 'backup',
          state: 'committed',
          valid: set.complete,
          invalidReasons: set.complete ? [] : set.problems,
          // 有索引就报真实会话数；没有索引（自动备份路径不写索引 / 旧备份 / 索引写失败）时，
          // 按清单里的文档 id 剔除内部文档后再数 —— 直接拿条目数会把「1 个会话 + 4 个内部文档」报成 5。
          // 连文档 id 都没有（极旧清单）才退回条目数。
          sessions:
            counted !== undefined
              ? counted.sessions
              : set.documentIds === undefined
                ? set.documents
                : set.documentIds.filter((id) => !isInternalSnapshotDoc(id)).length,
          files: counted === undefined ? set.attachments : counted.files,
          missing: set.complete ? 0 : set.problems.length,
          bytes: set.bytes,
        }
      })
      verifiedCatalogCache = {
        scopeId: currentScope,
        fingerprint: catalogFingerprintOf(listed.sets),
        verifiedAt: now(),
        rows,
      }
      return rows
    },
    preview: async (id: string): Promise<RecoveryPointPreview> => {
      const restored = await adapter.restoreFromSet(id)
      if (!restored.ok) {
        throw new Error(`预览恢复点 ${id} 失败（${restored.reason}）：${restored.detail}`)
      }
      let sessionCount = 0
      let messageCount = 0
      for (const doc of restored.documents) {
        if (isInternalSnapshotDoc(doc.id)) {
          continue
        }
        sessionCount += 1
        try {
          const parsed = JSON.parse(doc.body) as { messages?: unknown[] }
          if (Array.isArray(parsed.messages)) {
            messageCount += parsed.messages.length
          }
        } catch {
          // 保持计数为已解析部分
        }
      }
      const declared = (() => {
        const doc = restored.documents.find((item) => item.id === SNAPSHOT_ATTACHMENTS_DOC)
        if (doc === undefined) {
          return restored.attachments.length
        }
        try {
          const parsed: unknown = JSON.parse(doc.body)
          return Array.isArray(parsed) ? parsed.length : restored.attachments.length
        } catch {
          return restored.attachments.length
        }
      })()
      return {
        id: restored.id,
        counts: {
          sessions: sessionCount,
          files: declared,
          missing: Math.max(0, declared - restored.attachments.length),
          messages: messageCount,
        },
        diff: null,
      }
    },
  }

  const guard: SnapshotGuardFn = async <T>(run: () => Promise<T>): Promise<T> => {
    await captureCurrentSnapshot()
    return run()
  }

  const immediateGuard: SnapshotGuardFn = async <T>(run: () => Promise<T>): Promise<T> => {
    await captureCurrentSnapshot('immediate')
    return run()
  }

  const captureMigrationCheckpoint = async (): Promise<{ readonly checkpointId: string }> => {
    const captured = await captureCurrentSnapshot('migration-checkpoint')
    return { checkpointId: captured.id }
  }

  const verifyMigrationCheckpoint = async (checkpointId: string): Promise<boolean> => {
    if (typeof checkpointId !== 'string' || checkpointId.trim() === '') {
      return false
    }
    const listed = await adapter.listBackupSets({ verifyBytes: true, onlyId: checkpointId })
    if (!listed.ok) {
      throw new Error(listed.detail ?? '无法读取恢复点目录')
    }
    const point = listed.sets.find((row) => row.id === checkpointId)
    return point !== undefined && point.complete === true
  }

  const restore: RestorePort = {
    restore: (id: string) => enqueueRestore(async (): Promise<RestorePortResult> => {
      // 0) 已在队列内，直接结清上次未提交的事务。
      try {
        await settleRestoreJournal()
      } catch (error) {
        return failure('recover-pending', 'journal-unresolved', `上次恢复事务无法结清：${describeError(error)}`, [])
      }

      // 1) 墓碑先行（P0-07）：读不出来就失败关闭 —— 不能折成「本机没删过东西」
      let live: ReadonlySet<string>
      try {
        live = await input.tombstones.listDeletedSessionIds()
      } catch (error) {
        return failure(
          'tombstone',
          'tombstone-unreadable',
          `墓碑读不出来，无法判定是否该拒绝恢复：${describeError(error)}（不折成空集）`,
          [],
        )
      }

      // 2) 读归档（解密 + 逐对象 sha256 + 底座墓碑判定都在里面）
      const restored = await adapter.restoreFromSet(id)
      if (!restored.ok) {
        return failure('read-archive', restored.reason, restored.detail, [])
      }

      // 3) scope 比对（P0-07 第 1 条）
      const scopeId = scopeOf()
      const meta = readSnapshotMeta(restored.documents)
      if (meta === undefined) {
        return failure(
          'scope',
          'scope-unknown',
          '备份里没有 scope 标记（旧格式或清单被改过）：无法判定归属，拒绝恢复',
          [],
        )
      }
      if (meta.scopeId !== scopeId) {
        return failure(
          'scope',
          'scope-mismatch',
          `备份属于 scope=${meta.scopeId}，当前账号 scope=${scopeId}：拒绝跨账号恢复（游客数据请按批准的迁移流程处理）`,
          [],
        )
      }

      // 4) 墓碑并集（清单侧 deletedSessions ∪ 实时墓碑）：命中即整次拒绝复活
      const deletedInList = new Set(meta.deletedSessions ?? [])
      const blocked = restored.documents
        .filter((doc) => !isInternalSnapshotDoc(doc.id))
        .map((doc) => doc.id)
        .filter((sessionId) => live.has(sessionId) || deletedInList.has(sessionId))
      if (blocked.length > 0) {
        return failure(
          'tombstone',
          'tombstone-blocked',
          `拒绝复活已永久删除的会话（DS07/B12）：${blocked.join(', ')}`,
          [],
        )
      }

      // 5) 组装计划
      let built: { ok: true; plan: RestorePlan } | { ok: false; detail: string }
      try {
        built = buildPlan(restored.documents, restored.attachments)
      } catch (error) {
        return failure('build-plan', 'archive-inconsistent', `归档内容不自洽：${describeError(error)}`, [])
      }
      if (!built.ok) {
        return failure('build-plan', 'archive-inconsistent', built.detail, [])
      }

      // 6) 恢复前拍一代（回滚点）：到这一步「该拒绝的都拒绝完了」，才允许动现场
      let rollbackPointId: string
      try {
        const touchesConfig = built.plan.settingsPresent || built.plan.appAssets.length > 0
        rollbackPointId = (await captureCurrentSnapshot(touchesConfig ? 'full' : 'conversation')).id
      } catch (error) {
        const problems = error instanceof SnapshotCaptureError ? error.problems : [describeError(error)]
        return failure('pre-restore-snapshot', 'snapshot-incomplete', `恢复前快照失败：${describeError(error)}`, problems)
      }

      // 7) staging → 校验 → 激活
      return applyRestore(id, built.plan, [rollbackPointId])
    }),
  }

  // ── 回收：scope 参与（跨账号一律不删）

  const prune = async (ids: readonly string[], protectIds?: readonly string[]): Promise<PruneResult> => {
    const scopeId = scopeOf()
    const deletable: string[] = []
    const failed: { id: string; detail: string }[] = []
    for (const id of ids) {
      try {
        let meta: SnapshotMetaBody | undefined
        if (typeof adapter.readDocumentFromSet === 'function') {
          const docRead = await adapter.readDocumentFromSet(id, SNAPSHOT_META_DOC)
          if (!docRead.ok) {
            failed.push({ id, detail: `归属无法核对（${docRead.reason}）：${docRead.detail}` })
            continue
          }
          meta = readSnapshotMeta([{ id: SNAPSHOT_META_DOC, body: docRead.body }])
        } else {
          const read = await adapter.restoreFromSet(id)
          if (!read.ok) {
            failed.push({ id, detail: `归属无法核对（${read.reason}）：${read.detail}` })
            continue
          }
          meta = readSnapshotMeta(read.documents)
        }
        if (meta === undefined) {
          failed.push({ id, detail: '备份没有 scope 标记：归属不可判定，拒绝回收' })
          continue
        }
        if (meta.scopeId !== scopeId) {
          failed.push({ id, detail: `备份属于 scope=${meta.scopeId}：拒绝跨账号回收` })
          continue
        }
        deletable.push(id)
      } catch (error) {
        failed.push({ id, detail: `核对失败：${describeError(error)}` })
      }
    }
    const pruned = await adapter.pruneByRetention({
      remove: deletable,
      ...(protectIds === undefined ? {} : { protectIds }),
    })
    invalidateVerifiedCatalogCache()
    for (const id of pruned.removed) {
      await dropIndexEntry(id)
    }
    return {
      removed: pruned.removed,
      skippedProtected: pruned.skippedProtected,
      notFound: pruned.notFound,
      failed: [...pruned.failed, ...failed],
    }
  }

  const defaultSaved: SavedEvidencePort = {
    lastAcknowledgedWrite: async () => (lastWriteAt === null ? null : { at: lastWriteAt }),
  }

  /**
   * 启动闸门登记（复审第 4 条）：恢复事务**也必须**被结清。
   * 登记进 core 的 settlement 表后，装配层的同一个 `settlePending()` 会连它一起跑；
   * 结清失败 ⇒ 抛错 ⇒ 装配失败 ⇒ 不进入正常模式（不静默放行半截数据）。
   */
  registerSettlementParticipant({
    name: 'restore',
    stagingRoot,
    settle: () => enqueueRestore(settleRestoreJournal),
  })

  return {
    adapter,
    buildScheduledSnapshot: async (scopeId, at) => ({
      documents: [],
      stream: createStreamingSnapshotSource(scopeId, false, at).stream,
    }),
    runExclusive,
    subscribeProgress,
    encryption,
    prune,
    recoverPending,
    catalog,
    guard,
    immediateGuard,
    captureMigrationCheckpoint,
    verifyMigrationCheckpoint,
    restore,
    status: {
      now,
      saved: input.saved ?? defaultSaved,
      ...(input.externalCopy === undefined ? {} : { externalCopy: input.externalCopy }),
    },
  }
}

// ───────────────────── 备份加密的引擎选择（S02-2：Hermes 没有 crypto.subtle）

export type MobileBackupCryptoInput = {
  /**
   * 原生加密宿主（生产 = `apps/mobile/src/infrastructure/platform/native/quickCryptoNative.ts`
   * 交出来的 `react-native-quick-crypto`）。缺省 / `null` = 这台宿主没有原生加密实现。
   */
  readonly nativeHost?: NativeAesGcmHost | null
}

export type MobileBackupCrypto = {
  /** 交给备份适配器的加密端口（格式与校验口径与 WebCrypto 那条路**逐字相同**）。 */
  readonly crypto: BackupCryptoPort
  readonly kind: 'native' | 'webcrypto'
  /** 原生路径下才有（探测闸门要与端口用**同一个**引擎自检，否则会出现「闸门绿、加密红」）。 */
  readonly engine?: BackupCryptoEngine
  /** 启动闸门用的能力探测：原生路径按引擎自检，WebCrypto 路径按宿主 `crypto.subtle`。 */
  readonly probe: () => Promise<BackupCryptoCapability>
  /** 一句话说明这次选的是谁（进日志 / 诊断；不含任何密钥材料）。 */
  readonly detail: string
}

/**
 * 选备份加密的引擎。**只做选择，不做降级**：
 *
 *   · 有原生宿主 ⇒ 原生引擎（`createNativeAesGcmEngine`：缺方法当场抛、自检不过时
 *     `ensureAvailable()` 抛 `unavailable`）。备份端口也用同一份引擎，
 *     所以「闸门通过」与「真能加密」不会各说一套；
 *   · 没有原生宿主 ⇒ WebCrypto（与引入本函数之前**逐字相同**的行为）。在 Hermes 上它会在
 *     装配期如实报 `no-subtle` 并失败关闭 —— 绝不因为「WebCrypto 不可用」就写明文备份。
 */
export const createMobileBackupCrypto = (input: MobileBackupCryptoInput = {}): MobileBackupCrypto => {
  const host = input.nativeHost
  if (host !== undefined && host !== null) {
    const engine = createNativeAesGcmEngine(host)
    return {
      crypto: createNativeBackupCrypto({ host }),
      kind: 'native',
      engine,
      probe: () => refreshBackupCryptoCapability({ engine }),
      detail: `原生引擎 ${host.id}（Hermes 没有 crypto.subtle，AES-256-GCM / PBKDF2 走原生实现；格式与容器头不变）`,
    }
  }
  return {
    crypto: createBackupCrypto(),
    kind: 'webcrypto',
    probe: () => refreshBackupCryptoCapability(),
    detail: 'WebCrypto 引擎（宿主必须提供 crypto.subtle，否则装配失败关闭，绝不降级明文）',
  }
}

/**
 * 「明确不可用」的备份加密端口（仅 Web 非安全上下文使用：http 非 localhost 没有 `crypto.subtle`）。
 *
 * 不是降级：`encrypt` / `decrypt` 一律抛 `BackupCryptoError('unavailable')`，适配器据此返回
 * `crypto-unavailable`，**绝不写明文、绝不返回假密文**。它与占位 keyRef 成对注入，
 * 是为了让适配器仍处于「加密口径」（crypto + keyRef 成对）而不是落入明文过渡分支。
 */
export const createUnavailableBackupCrypto = (capability: BackupCryptoCapability): BackupCryptoPort => {
  const reason = `本机不支持加密备份（${capability.reason ?? 'unknown'}）：${capability.detail ?? '自检未通过'}；拒绝降级为明文`
  return {
    kdf: createBackupCrypto().kdf,
    encrypt: async () => {
      throw new BackupCryptoError('unavailable', reason)
    },
    decrypt: async () => {
      throw new BackupCryptoError('unavailable', reason)
    },
    openStreamEncryptor: async () => {
      throw new BackupCryptoError('unavailable', reason)
    },
    openStreamDecryptor: async () => {
      throw new BackupCryptoError('unavailable', reason)
    },
  }
}

/** 占位 keyRef：只用来凑「crypto + keyRef 成对」；不含任何真实密钥材料，且永远到不了加密调用。 */
export const UNAVAILABLE_BACKUP_KEY_REF: BackupKeyRef = Object.freeze({
  keyVersion: 0,
  passphrase: 'backup-crypto-unavailable',
  salt: new Uint8Array(16),
})
