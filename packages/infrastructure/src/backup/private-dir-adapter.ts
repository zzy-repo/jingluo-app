/**
 * Phase 4 / 备份切片：基于注入 `FilePort` 的跨平台私有目录备份适配器（原
 * `src/infrastructure/backup/privateDirBackupAdapter.ts`，迁入 `@jingluo/infrastructure`）。
 *
 * 产物形态（照抄上游 2.0.2，不自创）：
 *
 * ```
 * backups/b-<timestamp>.zip               主归档（会话 / 文档正文；新写入为 JBK1 密文容器）
 * backups/b-<timestamp>.attachments.zip   附件原件（同上）
 * backups/b-<timestamp>.manifest.json     清单（**最后原子提交**；认证加密后是一段密文容器）
 * backups/status.json                     状态（提示性，不是有效性的判据）
 * ```
 *
 * ── 五条不能省的保证，以及为什么 ───────────────────────────────────────────────
 *
 * 1. **清单最后写，且是原子的**。清单是「这份备份有效」的唯一凭据（= COMMITTED 标记）。
 *    若先写清单再写数据，中断会留下一份「有清单、没数据」的备份：列表里看得见、点恢复才发现是空的
 *    —— 那就是伪造成功。所以顺序固定为 主归档 → 附件归档 → 状态 → **清单**，每件都先写 `<名>.tmp`
 *    再改名，清单是最后一个完成改名的文件。
 *
 * 2. **有效性由「清单存在 + 各分片与清单对得上」判定，不由文件存在判定**。`listBackupSets`
 *    只枚举能解析（加密时：能解密且 tag 通过）、且主 / 附件归档的字节数与清单一致（可选逐字节
 *    sha256）的清单；`.tmp` 残留、缺清单的半成品一律进 `rejected`（说清楚为什么），不会被算成有效备份。
 *
 * 3. **认证加密（FILE-ENGINE-LAYER §4.3 / §4.5、DS05）**。摘要不是认证：攻击者改完对象重算
 *    sha256、再改清单重算 `mainArchive.sha256`，纯 sha256 校验一点都发现不了。所以：
 *    · 归档与**清单本身**都过 `BackupCryptoPort`（AES-256-GCM，随机唯一 nonce，密钥由装配层注入）；
 *    · 清单头登记 `crypto: { algo, keyVersion, kdf: { kdf: 'pbkdf2-sha256', iterations, version } }`，
 *      解密时按登记版本选 KDF 参数（见 `crypto.ts`）；
 *    · **新写入默认加密**：注入了 `crypto` + `keyRef` 就写密文；两者都没注入才写明文（过渡态）。
 *    · **明文历史格式保留只读兼容**：`encrypted` 字段（缺省视为 false）区分两种形态，明文老备份照样
 *      能列、能恢复，但**不会被当成新格式重写**。
 *
 * 4. **commit 前的三道门（DS05 / B05·B06）**。写清单 = 提交。提交前依次：
 *    ① 全量对象闭包 sha256 校验（清单里每条 vs 归档里每条，多一条少一条都算不一致）；
 *    ② 清单认证（GCM AEAD tag 往返校验；明文格式没有 tag，只能靠 ③ 的读回比对）；
 *    ③ 读回校验（把刚写的字节从 `FilePort` 读回来，长度 + sha256 + 解密/解压 + 条目摘要一起核）。
 *    ①②严格在写清单之前；③只能发生在字节落地之后，因此实现为「写归档 → 读回校验 → 写清单 →
 *    读回校验清单」，**任一步失败都不留下清单**（= 没有 COMMITTED 代次），并把已写的分片撤回。
 *
 * 5. **恢复只回读内容，不写现场；且拒绝复活已永久删除的会话（DS07 / B12）**。`restoreFromSet`
 *    先查墓碑：清单里 `deletedSessions` 标记过的、以及注入的 `TombstonePort` 里存在的会话 id，
 *    一律拒绝整次恢复（不是「跳过那几条」—— 跳过等于静默丢数据，用户看到的是「恢复成功但少了会话」）。
 *    墓碑读不出来**必须失败关闭**，绝不折成「本机没删过东西」。落盘 / 换库归
 *    `services/chat/protection/**` 的原子恢复入口，本适配器没有任何「改一条会话」的能力。
 *
 * 平台无关：全部经注入的 `FilePort`（`@jingluo/contracts/files`），不 import
 * `expo-file-system` / `react-native` / `@capacitor/*`。摘要经注入的 checksum 端口（sha256 hex），
 * 不 import `node:crypto`（WebView 里没有）。ZIP 用仓内已有的 `fflate`。
 */
import type { FilePort, FilePortReader } from '@jingluo/contracts/files'
import {
  Unzip,
  UnzipInflate,
  UnzipPassThrough,
  Zip,
  ZipDeflate,
  ZipPassThrough,
  strFromU8,
  strToU8,
  unzipSync,
  zipSync,
} from 'fflate'

import { createSha256Stream } from '../crypto/sha256.js'
import {
  BACKUP_CIPHER_ALGO,
  BACKUP_GCM_TAG_BYTES,
  BACKUP_STREAM_FRAME_HEADER_BYTES,
  BACKUP_STREAM_HEADER_BYTES,
  BackupCryptoError,
  DEFAULT_BACKUP_STREAM_CHUNK_BYTES,
  isBackupCipherContainer,
  isBackupStreamContainer,
  parseBackupCipherText,
  parseBackupStreamHeader,
  serializeBackupCipherText,
  type BackupCryptoPort,
  type BackupKdfParams,
  type BackupKeyRef,
  type BackupStreamEncryptor,
} from './crypto.js'

/** 备份根目录（逻辑路径，`FilePort` 口径）。 */
export const DEFAULT_BACKUP_DIR = 'backups'
/** 清单结构版本。新增字段（`encrypted` / `crypto` / `deletedSessions`）是**加性**的，不 bump：
 *  能读旧清单、旧代码读不认新字段也不会崩（它只校验自己认识的字段）。 */
export const MANIFEST_SCHEMA_VERSION = 1

/**
 * 清单**结构**版本（S07）。加字段是**加性**的、不 bump `MANIFEST_SCHEMA_VERSION`
 * （旧代码读新清单不会崩：它只校验自己认识的字段）；只有**结构语义**变了才升这里。
 *
 * 与 `@jingluo/core/data-protection/manifestCommit.ts` 的 `BACKUP_MANIFEST_FORMAT_VERSION` 同值
 * —— `MONO-INFRA-NO-DOMAIN` 不许 infrastructure import core，所以两处各写一份常量，
 * 由 `tests/unit/s07-five-layers.test.mjs` 做等值断言，防止两边悄悄漂移。
 */
export const MANIFEST_FORMAT_VERSION = 1

/**
 * 没有账号体系时的归属占位符（与 core 的 `DEVICE_SCOPE_ID` 同值，理由同上一条）。
 * 调用方没给 `identity.scopeId` 时才用它 —— 并且**照实写进清单**，不伪装成某个账号。
 */
export const DEFAULT_SCOPE_ID = 'device-global'

/** 清单的提交状态。只有**所有门都过了**才允许写 `COMMITTED`。 */
export type ManifestCommitState = 'STAGING' | 'COMMITTED'

/** 摘要端口：`sha256Hex(bytes)` → 小写十六进制。生产 = 平台摘要实现；用例 = 本地替身。 */
export type ChecksumPort = {
  sha256Hex(bytes: Uint8Array): Promise<string>
}

/**
 * 原子改名端口。
 *
 * `FilePort` 只有读写 / 存在 / 删除 / 列举，**没有 rename**，而「清单最后原子提交」正需要它。
 * 所以单独注入：宿主有原生 rename（SAF `renameTo` / POSIX `rename(2)`）就传原生的；
 * 没有就用 {@link createFilePortRename}（读→写→删，非原子，但**不影响**「不会被算成有效备份」，
 * 因为有效性由清单 + 分片对账判定）。故意做成必填：不注入就编译不过，而不是悄悄降级成
 * 「直接写最终名」那种留下半截清单的做法。
 */
export type AtomicRenamePort = {
  rename(from: string, to: string): Promise<void>
}

export type Clock = () => number

/**
 * 墓碑端口（DS07 / B12）—— **由装配层接** `src/services/chat/protection/tombstoneStore.ts`
 * （`readPersistedTombstones()` / `openTombstoneStore().readAll()`）。
 *
 * 为什么在本包只定义接口、不直接 import 那个模块：墓碑的落盘后端是 IDB（`idb` 依赖，
 * 且属于 `src/services/chat/protection/**`，本单作用域不允许碰）。端口化之后：
 *   · 基础设施层只认「已永久删除的会话 id 集合」，不认 IDB；
 *   · 装配层（`apps/mobile/src/shell/adapters/**`）一行 adapter 把 `readPersistedTombstones()`
 *     的结果映射成 `Set<string>` 注进来，Web / Mobile 共用同一份恢复判定。
 * 语义要求：**读不出来必须抛**，不得返回空集 —— 折成空集就是「本机没删过东西」，随即复活数据。
 */
export type TombstonePort = {
  listDeletedSessionIds(): Promise<ReadonlySet<string>>
}

/** 原生流式备份引擎密钥规格（由装配层传入，仅用于在后台原生线程执行 JBK1 v3 加密/校验）。 */
export type NativeBackupArchiveKeySpec = {
  readonly passphrase: string
  readonly saltHex: string
  readonly keyVersion: number
  readonly kdfVersion: number
  readonly iterations: number
  readonly createdAt?: number
  readonly chunkPlaintextBytes?: number
}

export type NativeBackupArchiveVerifyEntry = {
  readonly entry: string
  readonly bytes: number
  readonly sha256: string
}

export type NativeBackupArchiveVerifyOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly reason: 'missing-archive' | 'checksum-mismatch' | 'auth-failed' | 'unsupported-legacy'
      readonly detail: string
    }

/**
 * 可选原生流式归档加速端口（Android 后台 `Dispatchers.IO` 线程实现；iOS/Web/Node 省略则自动走纯 TS 路径）。
 * 产物与 `JBK1 v3` + 标准 ZIP 协议逐字节兼容，不含任何平台特定 import。
 */
export type NativeBackupArchivePort = {
  openWriter(logicalPath: string, keySpec: NativeBackupArchiveKeySpec | null): Promise<string>
  addTextEntry(
    handle: string,
    entryName: string,
    text: string,
    storeOnly: boolean,
  ): Promise<{ readonly bytes: number; readonly sha256: string }>
  addBinaryEntry(
    handle: string,
    entryName: string,
    bytes: Uint8Array,
    storeOnly: boolean,
  ): Promise<{ readonly bytes: number; readonly sha256: string }>
  finalizeWriter(handle: string): Promise<{ readonly bytes: number; readonly sha256: string }>
  discardWriter(handle: string): Promise<void>
  verifyArchive(input: {
    readonly logicalPath: string
    readonly expectedBytes: number
    readonly expectedSha256: string
    readonly expectedEntries: readonly NativeBackupArchiveVerifyEntry[]
    readonly label: string
    readonly keySpec: NativeBackupArchiveKeySpec | null
  }): Promise<NativeBackupArchiveVerifyOutcome>
  hashFile?(logicalPath: string): Promise<{ readonly byteLength: number; readonly sha256: string }>
}

export type BackupAdapterDeps = {
  /** 私有目录文件端口（写不出去就失败，不假装成功）。 */
  readonly files: FilePort
  /** 摘要端口：每个归档与其内每个条目都按它核过才认。 */
  readonly checksum: ChecksumPort
  /** 时钟（`b-<timestamp>` 的时间戳来源；本模块不自己读 Date）。 */
  readonly now: Clock
  /** 原子改名（见 {@link AtomicRenamePort}）。 */
  readonly rename: AtomicRenamePort
  /** 备份根目录，缺省 `backups`。 */
  readonly dir?: string
  /** 可选原生流式归档引擎：将 ZIP 压缩、JBK1 v3 加密、SHA-256 与读回校验卸载到原生后台线程。 */
  readonly nativeArchive?: NativeBackupArchivePort
  /**
   * 认证加密端口（§4.3 / §4.5）。**生产装配必须注入**（与 `keyRef` 成对）。
   * 两者都不注入 = 明文过渡态（只为让尚未接线的调用方与历史用例继续工作），此时清单记
   * `encrypted: false`，`listBackupSets` 会把这类备份标出来 —— 不静默当作「已加密」。
   */
  readonly crypto?: BackupCryptoPort
  /** 写入用的密钥引用（口令 / 盐 / 版本）。密钥只能注入，不得从设备绑定密钥硬推（§4.5）。 */
  readonly keyRef?: BackupKeyRef
  /**
   * 按 `keyVersion` 取密钥引用（恢复 / 列表时用）。缺省：
   * `keyRef.keyVersion === 传入版本` 就返回 `keyRef`。多版本密钥环由装配层实现。
   */
  readonly resolveKey?: (keyVersion: number) => BackupKeyRef | undefined
  /** 墓碑端口（恢复时防复活）。未注入 = 不做墓碑判定（并会在 restore 注释里标出这是弱化态）。 */
  readonly tombstones?: TombstonePort
  /**
   * 直接给出「本份备份里已被永久删除的会话 id」（覆盖 `tombstones` 的读取结果）。
   * 主要给「从旧备份再封装一份」这类调用方用。
   */
  readonly deletedSessions?: readonly string[]
}

export type BackupDocumentInput = {
  readonly id: string
  /** 文档正文（UTF-8）。 */
  readonly body: string
}

export type BackupAttachmentInput = {
  readonly id: string
  /** 原件 MIME —— 恢复时必须原样还原，缺了就是「恢复回来打不开」。 */
  readonly mime: string
  readonly bytes: Uint8Array
}

/**
 * 一份备份的**归属身份**（S07）：谁的数据、第几代、从哪一代增量、覆盖到哪一条已确认写入。
 *
 * 为什么必须由调用方显式给出、而不是本层自己编：`scopeId` 决定「换账号后能不能用」，
 * `generation` / `parentBackupId` 决定增量链完不完整，`lastDurableSequence` 决定「这份备份到底
 * 覆盖了多少写入」—— 任何一个靠猜，恢复侧都会拿着一份来路不明的备份当权威。
 * 不注入时按「未接线的退化口径」写：`device-global` / 第 1 代 / 无父代 / 修订 0 / 未覆盖任何写入，
 * 并且**照实写进清单**（不伪装成已接线）。
 */
export type BackupSetIdentity = {
  readonly scopeId: string
  readonly generation: number
  readonly parentBackupId: string | null
  readonly snapshotRevision: number
  readonly lastDurableSequence: number | null
}

/** 对象间依赖关系（`session:s-1 → file:f-1`）。写进清单顶层，供恢复侧做关联完整性判定。 */
export type ManifestDependency = {
  readonly from: string
  readonly to: string
}

/** 清单里的一个对象：id + 归档内条目名 + 字节数 + sha256 + 它依赖的对象。 */
export type ManifestObjectRef = {
  readonly id: string
  readonly kind: 'document' | 'attachment'
  readonly entry: string
  readonly bytes: number
  readonly sha256: string
  readonly dependsOn: readonly string[]
}

/** 流式写入接收端：每次只接收单条文档或单个附件并立刻压缩加密落盘，避免整库常驻内存。 */
export type BackupStreamSink = {
  writeDocument(doc: BackupDocumentInput): Promise<void>
  writeAttachment(attachment: BackupAttachmentInput): Promise<void>
}

/**
 * 流式备份数据源（O(1) 内存路径）：
 * 调用方在 `produce(sink)` 内逐条写出文档与附件，写出完即可释放单条对象；
 * 若中途抛错（如 revision 变化或附件缺失），适配器会自动丢弃所有 `.tmp` 且不落清单。
 */
export type BackupSetStreamSource = {
  produce(sink: BackupStreamSink): Promise<{ readonly dependencies?: readonly ManifestDependency[] } | void>
}

export type BackupSetInput = {
  /** Reserve a distinct ID namespace for rolling, app-managed immediate backups. */
  readonly immediate?: boolean
  /** 文档归档使用标准 ZIP STORE（无压缩直通），默认 false（启用压缩） */
  readonly storeOnlyDocuments?: boolean
  /** 可选阶段回调（用于 UI 展示「正在校验备份…」等实时状态） */
  readonly onStage?: (stage: 'write' | 'verify' | 'commit') => void
  readonly documents: readonly BackupDocumentInput[]
  readonly attachments?: readonly BackupAttachmentInput[]
  /** 可选流式数据源；提供时优先走 O(1) 内存流式管线，调用方无需把整库堆进 documents/attachments 数组。 */
  readonly stream?: BackupSetStreamSource
  /** 归属身份（S07）。缺省 = 未接线退化口径，见 {@link BackupSetIdentity}。 */
  readonly identity?: BackupSetIdentity
  /**
   * 对象间依赖（`from` / `to` 必须是本次备份里的文档或附件 id）。
   * 指向不存在的对象 = 悬空引用，**直接拒单**（不写出一份「引用了一个不在包里的附件」的备份）。
   */
  readonly dependencies?: readonly ManifestDependency[]
}

export type ManifestDocument = {
  readonly id: string
  /** 主归档内的条目名（`documents/0001.txt`），不用 id 拼条目名（id 里可能有 `/`）。 */
  readonly entry: string
  readonly bytes: number
  readonly sha256: string
}

export type ManifestAttachment = {
  readonly id: string
  readonly mime: string
  readonly entry: string
  readonly bytes: number
  readonly sha256: string
}

export type ManifestArchive = {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}

/**
 * 清单头里的加密登记（§4.5「记录算法与参数版本」）。
 * `kdf.version` 是解密时选参数的唯一依据；`iterations` 是写出时用的实际值（受版本区间约束）。
 */
export type ManifestCrypto = {
  readonly algo: string
  readonly keyVersion: number
  readonly kdf: BackupKdfParams
}

export type BackupManifest = {
  /** 清单结构版本（S07）。新增字段的语义边界，与 `schemaVersion`（数据存储版本）分开。 */
  readonly formatVersion: number
  readonly schemaVersion: number
  /** 备份 id（= `id`；新字段用契约里的名字，旧字段保留只为读取方兼容）。 */
  readonly backupId: string
  readonly id: string
  /** 父备份 id：增量链的上一代；第一代必须显式 `null`。 */
  readonly parentBackupId: string | null
  readonly generation: number
  /** 数据归属（`device-global` 或账号 scope）。 */
  readonly scopeId: string
  readonly createdAt: number
  /** 快照时现场的数据修订号。 */
  readonly snapshotRevision: number
  /** 这份备份覆盖到的最后一个**已确认落盘**的写入序号（L2 操作日志）；没有就是 `null`。 */
  readonly lastDurableSequence: number | null
  /** 各类记录数 + 总字节数（对象级别的真值，与 `documents` / `attachments` 对得上才算一致）。 */
  readonly recordCounts: { readonly documents: number; readonly attachments: number; readonly bytes: number }
  /** 兼容旧读取方的老字段（= `recordCounts` 的前两项）。 */
  readonly counts: { readonly documents: number; readonly attachments: number }
  /** 统一的对象摘要表（每条都带 sha256 与依赖）。 */
  readonly objects: readonly ManifestObjectRef[]
  /** 对象间依赖（顶层汇总，方便恢复侧一次取全）。 */
  readonly dependencies: readonly ManifestDependency[]
  /**
   * 提交状态。**只有逐对象读回核验 + 认证都过了才写 `COMMITTED`**（写清单本身就是提交动作，
   * 所以本适配器写下的清单一律是 COMMITTED；`STAGING` 只可能来自半成品/外部写入，读到即拒）。
   */
  readonly commitState: ManifestCommitState
  /** 加密登记（算法 + **密钥版本**）；明文历史格式为 `{ algorithm: 'none', keyVersion: null }`。 */
  readonly encryption: { readonly algorithm: string; readonly keyVersion: number | null }
  /**
   * 本份备份是否认证加密。
   * `false`（或旧清单里根本没有这个字段）= 明文历史格式 ⇒ 走向后兼容读取分支。
   */
  readonly encrypted: boolean
  /** 加密参数登记；明文格式为 null。 */
  readonly crypto: ManifestCrypto | null
  /**
   * 备份时已标记为**永久删除**的会话 id（DS07）。恢复时这些 id 一律不得复活。
   * 记进清单而不是只查实时墓碑，是为了让「备份 → 删除 → 换机恢复」这条路上的删除事实跟着备份走。
   */
  readonly deletedSessions: readonly string[]
  readonly mainArchive: ManifestArchive
  /** 没有附件时为 null（不写一个空归档假装「有附件」）。 */
  readonly attachmentsArchive: ManifestArchive | null
  readonly documents: readonly ManifestDocument[]
  readonly attachments: readonly ManifestAttachment[]
}

export type CreateBackupSetResult =
  | {
      readonly ok: true
      readonly id: string
      readonly manifest: BackupManifest
      /** 本次是否写了密文（false = 明文过渡态，清单里同样记 `encrypted: false`）。 */
      readonly encrypted: boolean
      /** 流式提交阶段是否已完成全量归档与清单读回校验（避免调用方立即重复全包二次验算）。 */
      readonly verifiedOnCreate?: boolean
      readonly paths: {
        readonly main: string
        readonly attachments: string | null
        readonly manifest: string
        readonly status: string
      }
    }
  | {
      readonly ok: false
      readonly reason:
        | 'invalid-input'
        | 'write-failed'
        | 'checksum-failed'
        /** DS05 三道门没过：已撤回清单，**没有** COMMITTED 代次。 */
        | 'verify-failed'
        /** 宿主没有 WebCrypto subtle / 密钥没注入：加密备份不可用（fail-closed）。 */
        | 'crypto-unavailable'
        /** 墓碑读不出来：无法如实记录删除事实（不折成空集）。 */
        | 'tombstone-unreadable'
      readonly detail: string
    }

export type BackupSetSummary = {
  readonly id: string
  readonly scopeId: string
  readonly createdAt: number
  readonly manifestPath: string
  /** 这份备份是不是密文（明文老备份为 false）。UI 据此显示「未加密」，不静默混同。 */
  readonly encrypted: boolean
  readonly documents: number
  /**
   * 清单里每个文档对象的 id（与 documents 条数一致）。
   * 为什么要带出来：上层会往同一份备份里写自己的内部文档（meta / 草稿 / 设置 …），
   * 只有 id 才能把「会话」和「内部文档」分开数；只给条数就会把 1 个会话报成 5 个。
   */
  readonly documentIds?: readonly string[]
  readonly attachments: number
  readonly bytes: number
  /**
   * 主 / 附件归档都在（默认口径）；`verifyBytes: true` 时还要求字节数与 sha256 都与清单吻合。
   * 深度校验（含解密）在 `restoreFromSet` 里无论如何都会做一遍 —— 列表不该读几十上百 MB。
   */
  readonly complete: boolean
  readonly problems: readonly string[]
}

export type RejectedManifest = { readonly path: string; readonly detail: string }

export type ListBackupSetsResult = {
  readonly ok: boolean
  readonly sets: readonly BackupSetSummary[]
  /** 看得见但不能算有效备份的清单 / 半成品（说清原因，不静默丢）。 */
  readonly rejected: readonly RejectedManifest[]
  readonly detail?: string
}

export type RestoreFromSetResult =
  | {
      readonly ok: true
      readonly id: string
      readonly createdAt: number
      readonly documents: readonly { readonly id: string; readonly body: string }[]
      readonly attachments: readonly {
        readonly id: string
        readonly mime: string
        readonly bytes: Uint8Array
      }[]
    }
  | {
      readonly ok: false
      readonly reason:
        | 'not-found'
        | 'corrupt-manifest'
        | 'missing-archive'
        | 'checksum-mismatch'
        /** 认证失败：错密钥 / 被篡改 / 找不到对应密钥版本（fail-closed，不给半截数据）。 */
        | 'auth-failed'
        /** 命中墓碑：拒绝复活已永久删除的会话（DS07 / B12）。 */
        | 'tombstone-blocked'
        /** 墓碑读不出来：无法判定是否该拒绝（不折成「没删过」）。 */
        | 'tombstone-unreadable'
      readonly detail: string
    }

export type PruneRetentionInput = {
  /** 要删的备份 id（来自 `planRetention(...).remove`）。 */
  readonly remove: readonly string[]
  /** 绝不删除的 id（本次恢复目标）—— 防御性再挡一次，即使调用方把 ids 传错。 */
  readonly protectIds?: readonly string[]
}

export type PruneResult = {
  readonly removed: readonly string[]
  /** 命中 `protectIds` 而拒绝删除的 id。 */
  readonly skippedProtected: readonly string[]
  /** 目录里本来就没有的 id（幂等，不算失败）。 */
  readonly notFound: readonly string[]
  readonly failed: readonly { readonly id: string; readonly detail: string }[]
}

export type BackupStatus = {
  readonly schemaVersion: number
  readonly updatedAt: number
  /** 最近一次尝试（成功的与中断的都记，中断就是靠它留证据）。 */
  readonly lastAttempt: { readonly operation: string; readonly id: string | null; readonly at: number } | null
  readonly sets: readonly { readonly id: string; readonly createdAt: number; readonly manifestPath: string }[]
}

export type VerifyBackupSetResult =
  | { readonly ok: true; readonly id: string; readonly createdAt: number }
  | {
      readonly ok: false
      readonly reason:
        | 'not-found'
        | 'corrupt-manifest'
        | 'missing-archive'
        | 'checksum-mismatch'
        | 'auth-failed'
        | 'tombstone-blocked'
        | 'tombstone-unreadable'
      readonly detail: string
    }

export type ReadDocumentFromSetResult =
  | { readonly ok: true; readonly id: string; readonly createdAt: number; readonly body: string }
  | {
      readonly ok: false
      readonly reason:
        | 'not-found'
        | 'corrupt-manifest'
        | 'missing-archive'
        | 'checksum-mismatch'
        | 'auth-failed'
        | 'tombstone-blocked'
        | 'tombstone-unreadable'
      readonly detail: string
    }

export type PrivateDirBackupAdapter = {
  createBackupSet(input: BackupSetInput): Promise<CreateBackupSetResult>
  listBackupSets(options?: { readonly verifyBytes?: boolean; readonly onlyId?: string }): Promise<ListBackupSetsResult>
  restoreFromSet(id: string): Promise<RestoreFromSetResult>
  /** 低内存全量核验（流式解密 + 流式解压 + 逐条目 sha256 闭环 + 墓碑判定），不把全量内容装进内存。 */
  verifyBackupSet?(id: string): Promise<VerifyBackupSetResult>
  /** 流式读取备份集中的单个文档（如仅核对 `__jl_snapshot_meta`），不缓存其余条目。 */
  readDocumentFromSet?(id: string, docId: string): Promise<ReadDocumentFromSetResult>
  pruneByRetention(input: PruneRetentionInput): Promise<PruneResult>
  /** 清掉中断留下的 `*.tmp`（永远不算有效备份，但会一直占空间）。返回删掉的文件数。 */
  sweepTemporaries(): Promise<number>
  readStatus(): Promise<BackupStatus | null>
}

// ───────────────────────────────────────────────────────── 内部工具

const errorKind = (error: unknown): string | undefined => {
  const kind = (error as { kind?: unknown } | null)?.kind
  return typeof kind === 'string' ? kind : undefined
}

const isNotFound = (error: unknown): boolean => errorKind(error) === 'not_found'
const describe = (error: unknown): string => String(error).slice(0, 200)

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isNonNegInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value !== ''

const isArchiveRef = (value: unknown): value is ManifestArchive =>
  isPlainObject(value) &&
  isNonEmptyString(value.path) &&
  isNonNegInt(value.bytes) &&
  isNonEmptyString(value.sha256)

const isKdfParams = (value: unknown): value is BackupKdfParams =>
  isPlainObject(value) &&
  value.kdf === 'pbkdf2-sha256' &&
  isNonNegInt(value.iterations) &&
  value.iterations > 0 &&
  isNonNegInt(value.version)

const isManifestCrypto = (value: unknown): value is ManifestCrypto =>
  isPlainObject(value) && isNonEmptyString(value.algo) && isNonNegInt(value.keyVersion) && isKdfParams(value.kdf)

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, index) => byte === b[index])

const pad4 = (index: number): string => String(index + 1).padStart(4, '0')

const sharedTextEncoder = typeof TextEncoder === 'function' ? new TextEncoder() : null
const encodeTextUtf8 = (text: string): Uint8Array =>
  sharedTextEncoder !== null ? sharedTextEncoder.encode(text) : strToU8(text)

const bytesToHex = (bytes: Uint8Array): string => {
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0')
  }
  return out
}

/**
 * 用 `FilePort` 原语拼一个 rename（读→写→删）。
 *
 * **非原子**：中间那一小段里目标名已经存在但内容可能还没写完。可以接受的原因是有效性
 * 从不由「文件存在」判定 —— 清单是最后改名的，且 `listBackupSets` 会核对字节数与 sha256。
 * 宿主若有原生 rename（SAF / POSIX），优先注入原生的，别用这个。
 */
export const createFilePortRename = (files: FilePort): AtomicRenamePort => ({
  rename: async (from, to) => {
    const bytes = await files.readBytes(from)
    await files.writeBytes(to, bytes)
    await files.remove(from)
  },
})

// ───────────────────────────────────────────────────────── 流式分块工具

const STREAM_SLICE_BYTES = DEFAULT_BACKUP_STREAM_CHUNK_BYTES
const YIELD_EVERY_BYTES = 256 * 1024
const YIELD_BUDGET_MS = 12
const yieldEventLoop = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 4))

/** 时间片 + 字节双阈值让步器：每连续占用 JS 线程 ≥12ms 或处理 ≥256KiB 主动让出渲染帧，避免大库备份饿死 UI。 */
const createYieldPacer = () => {
  let lastYieldAt = Date.now()
  let bytesSinceYield = 0
  return async (deltaBytes: number): Promise<void> => {
    bytesSinceYield += deltaBytes
    if (bytesSinceYield >= YIELD_EVERY_BYTES || Date.now() - lastYieldAt >= YIELD_BUDGET_MS) {
      bytesSinceYield = 0
      await yieldEventLoop()
      lastYieldAt = Date.now()
    }
  }
}

const PRECOMPRESSED_MIME_PREFIXES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
  'image/avif',
  'video/',
  'audio/',
  'application/pdf',
  'application/zip',
  'application/gzip',
  'application/x-7z-compressed',
  'application/vnd.openxmlformats-',
] as const

const isPrecompressedMime = (mime: string): boolean => {
  const lower = mime.toLowerCase()
  return PRECOMPRESSED_MIME_PREFIXES.some((prefix) => lower.startsWith(prefix))
}

const concatUint8Arrays = (parts: readonly Uint8Array[]): Uint8Array => {
  let total = 0
  for (const part of parts) total += part.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

type BufferedExactReader = {
  readExact(length: number): Promise<Uint8Array>
  readUpTo(maxLength: number): Promise<Uint8Array>
  hasMore(): Promise<boolean>
}

/** 在 `FilePortReader` 之上提供精确字节数读取与全盘密文 SHA-256 同步累计（每次只缓存 ≤256 KiB）。 */
const createBufferedExactReader = (
  reader: FilePortReader,
  onDiskChunk: (chunk: Uint8Array) => void,
  readChunkBytes = STREAM_SLICE_BYTES,
): BufferedExactReader => {
  let buffer: Uint8Array = new Uint8Array(0)
  let offset = 0
  let eof = false

  const fill = async (): Promise<boolean> => {
    if (eof) return false
    const chunk = await reader.read(readChunkBytes)
    if (chunk.length === 0) {
      eof = true
      return false
    }
    onDiskChunk(chunk)
    buffer = chunk
    offset = 0
    return true
  }

  return {
    async readExact(length: number): Promise<Uint8Array> {
      if (length === 0) return new Uint8Array(0)
      if (offset < buffer.length && buffer.length - offset >= length) {
        const out = buffer.slice(offset, offset + length)
        offset += length
        return out
      }
      const out = new Uint8Array(length)
      let filled = 0
      while (filled < length) {
        if (offset >= buffer.length) {
          if (!(await fill())) {
            return out.subarray(0, filled)
          }
        }
        const take = Math.min(length - filled, buffer.length - offset)
        out.set(buffer.subarray(offset, offset + take), filled)
        offset += take
        filled += take
      }
      return out
    },
    async readUpTo(maxLength: number): Promise<Uint8Array> {
      if (offset >= buffer.length) {
        if (!(await fill())) return new Uint8Array(0)
      }
      const take = Math.min(maxLength, buffer.length - offset)
      const out = buffer.subarray(offset, offset + take)
      offset += take
      return out
    },
    async hasMore(): Promise<boolean> {
      if (offset < buffer.length) return true
      return fill()
    },
  }
}

class StreamInputValidationError extends Error {
  constructor(detail: string) {
    super(detail)
    this.name = 'StreamInputValidationError'
  }
}

// ───────────────────────────────────────────────────────── 适配器

// 适配器实例可能共用物理仓库和逻辑路径。按路径协调同一 JS 运行时的临时文件操作。
const temporaryOperations = new Map<string, Promise<void>>()
const activeStreamingTempPaths = new Set<string>()

const runTemporaryOperation = async (path: string, operation: () => Promise<void>): Promise<void> => {
  const previous = temporaryOperations.get(path)
  const pending = (previous?.catch(() => {}) ?? Promise.resolve()).then(operation)
  temporaryOperations.set(path, pending)
  try {
    await pending
  } finally {
    if (temporaryOperations.get(path) === pending) temporaryOperations.delete(path)
  }
}

export const createPrivateDirBackupAdapter = (deps: BackupAdapterDeps): PrivateDirBackupAdapter => {
  const root = deps.dir ?? DEFAULT_BACKUP_DIR
  const pathOf = (name: string): string => `${root}/${name}`
  const mainPathOf = (id: string): string => pathOf(`${id}.zip`)
  const attachmentsPathOf = (id: string): string => pathOf(`${id}.attachments.zip`)
  const manifestPathOf = (id: string): string => pathOf(`${id}.manifest.json`)
  const statusPath = pathOf('status.json')

  /** 先写 `<名>.tmp` 再改名：中断只会留下 `.tmp`，不会留下「半个最终文件」。 */
  const commitFile = async (path: string, bytes: Uint8Array): Promise<void> => {
    const tmp = `${path}.tmp`
    await runTemporaryOperation(tmp, async () => {
      await deps.files.writeBytes(tmp, bytes)
      await deps.rename.rename(tmp, path)
    })
  }

  const digest = async (bytes: Uint8Array): Promise<string> => {
    const hex = await deps.checksum.sha256Hex(bytes)
    if (!isNonEmptyString(hex)) {
      throw new Error('checksum port returned an empty digest')
    }
    return hex.toLowerCase()
  }

  /** 按密钥版本取密钥引用：默认单密钥口径（装配层注入了多版本密钥环就自己实现）。 */
  const resolveKey = (keyVersion: number): BackupKeyRef | undefined => {
    const injected = deps.resolveKey
    if (injected !== undefined) {
      return injected(keyVersion)
    }
    const current = deps.keyRef
    return current !== undefined && current.keyVersion === keyVersion ? current : undefined
  }

  /** 明文 → 落盘字节（注入了密钥就加密，否则原样）。 */
  const sealBytes = async (plain: Uint8Array): Promise<Uint8Array> => {
    const cryptoPort = deps.crypto
    const keyRef = deps.keyRef
    if (cryptoPort === undefined || keyRef === undefined) {
      return plain
    }
    return serializeBackupCipherText(await cryptoPort.encrypt(plain, keyRef))
  }

  /**
   * 落盘字节 → 明文。**明文历史格式直接放行**（向后兼容分支），密文走认证解密：
   * 支持单块 JBK1 v1/v2 与分块流式 JBK1 v3；认证在解压之前，篡改/错密钥一律失败关闭。
   */
  const openBytes = async (bytes: Uint8Array): Promise<Uint8Array> => {
    if (!isBackupCipherContainer(bytes)) {
      return bytes
    }
    const cryptoPort = deps.crypto
    if (cryptoPort === undefined) {
      throw new BackupCryptoError('unavailable', '内容已加密，但本实例没有注入 BackupCryptoPort')
    }
    if (isBackupStreamContainer(bytes)) {
      if (typeof cryptoPort.openStreamDecryptor !== 'function') {
        throw new BackupCryptoError('unavailable', '内容为 JBK1 v3 流式密文，但当前加密端口不支持流式解密')
      }
      const header = parseBackupStreamHeader(bytes.subarray(0, BACKUP_STREAM_HEADER_BYTES))
      const keyRef = resolveKey(header.keyVersion)
      if (keyRef === undefined) {
        throw new BackupCryptoError(
          'auth-failed',
          `本机没有 keyVersion=${header.keyVersion} 的备份密钥（密钥遗失就只能诚实失败，§4.5）`,
        )
      }
      const decryptor = await cryptoPort.openStreamDecryptor(header, keyRef)
      const chunks: Uint8Array[] = []
      let pos = BACKUP_STREAM_HEADER_BYTES
      while (!decryptor.finished) {
        if (pos + BACKUP_STREAM_FRAME_HEADER_BYTES > bytes.length) {
          throw new BackupCryptoError('auth-failed', '流式密文容器被截断（缺少帧头）')
        }
        const frameHeader = bytes.subarray(pos, pos + BACKUP_STREAM_FRAME_HEADER_BYTES)
        pos += BACKUP_STREAM_FRAME_HEADER_BYTES
        const plainLen = new DataView(frameHeader.buffer, frameHeader.byteOffset, frameHeader.byteLength).getUint32(0)
        const bodyLen = plainLen + BACKUP_GCM_TAG_BYTES
        if (pos + bodyLen > bytes.length) {
          throw new BackupCryptoError('auth-failed', '流式密文容器被截断（帧体不完整）')
        }
        const cipherAndTag = bytes.subarray(pos, pos + bodyLen)
        pos += bodyLen
        const opened = await decryptor.openFrame(frameHeader, cipherAndTag)
        if (opened.plaintext.length > 0) {
          chunks.push(opened.plaintext)
        }
      }
      if (pos !== bytes.length) {
        throw new BackupCryptoError('auth-failed', '流式密文容器终结块后存在尾随字节')
      }
      return concatUint8Arrays(chunks)
    }
    const parsed = parseBackupCipherText(bytes)
    const keyRef = resolveKey(parsed.keyVersion)
    if (keyRef === undefined) {
      throw new BackupCryptoError(
        'auth-failed',
        `本机没有 keyVersion=${parsed.keyVersion} 的备份密钥（密钥遗失就只能诚实失败，§4.5）`,
      )
    }
    return cryptoPort.decrypt(parsed, keyRef)
  }

  const readManifest = async (
    path: string
  ): Promise<{ ok: true; manifest: BackupManifest } | { ok: false; detail: string }> => {
    let bytes: Uint8Array
    try {
      bytes = await deps.files.readBytes(path)
    } catch (err) {
      return { ok: false, detail: `读不到清单：${describe(err)}` }
    }
    let text: string
    try {
      text = strFromU8(await openBytes(bytes))
    } catch (err) {
      return { ok: false, detail: `清单解密/认证失败：${describe(err)}` }
    }
    const parsed = parseManifest(text)
    return parsed.ok ? parsed : { ok: false, detail: parsed.detail }
  }

  const listManifestPaths = async (): Promise<string[]> => {
    let all: string[]
    try {
      all = await deps.files.list(root)
    } catch (err) {
      throw new Error(`备份目录读不到（${root}）：${describe(err)}`)
    }
    return all
      .filter((path) => path.endsWith('.manifest.json'))
      .filter((path) => {
        const base = path.slice(path.lastIndexOf('/') + 1)
        return base.startsWith('b-')
      })
      .sort()
  }

  const writeStatus = async (
    operation: string,
    id: string | null,
    at: number
  ): Promise<void> => {
    const sets: { id: string; createdAt: number; manifestPath: string }[] = []
    try {
      const paths = await listManifestPaths()
      for (const path of paths) {
        const read = await readManifest(path)
        if (read.ok) {
          sets.push({ id: read.manifest.id, createdAt: read.manifest.createdAt, manifestPath: path })
        }
      }
    } catch {
      // 状态文件是提示性的：扫不到就只记 lastAttempt，绝不因为状态写不出而让备份判失败。
    }
    sets.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
    const status: BackupStatus = {
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      updatedAt: at,
      lastAttempt: { operation, id, at },
      sets,
    }
    await commitFile(statusPath, strToU8(JSON.stringify(status, null, 2)))
  }

  const allocateId = async (timestamp: number, immediate: boolean): Promise<string> => {
    if (immediate) {
      for (const path of await listManifestPaths()) {
        const match = /\/b-immediate-(\d+)\.manifest\.json$/.exec(path)
        if (match !== null) {
          const held = Number(match[1])
          if (Number.isSafeInteger(held) && held < Number.MAX_SAFE_INTEGER) timestamp = Math.max(timestamp, held + 1)
        }
      }
    }
    for (let offset = 0; offset < 10_000; offset += 1) {
      const id = `b-${immediate ? 'immediate-' : ''}${timestamp + offset}`
      if (!(await deps.files.exists(mainPathOf(id))) && !(await deps.files.exists(manifestPathOf(id))) && !(await deps.files.exists(attachmentsPathOf(id)))) {
        return id
      }
    }
    throw new Error('同一毫秒内的备份太多，无法分配 id')
  }

  /**
   * 备份时点上的「已永久删除」清单（DS07 的第一道）：显式给出的优先，否则读注入的墓碑端口。
   * 读不出来**必须抛** —— 折成空集等于「本机没删过东西」，正是 B12 的失效形态。
   */
  const collectDeletedSessions = async (): Promise<string[]> => {
    if (deps.deletedSessions !== undefined) {
      return [...deps.deletedSessions].filter(isNonEmptyString).sort()
    }
    const port = deps.tombstones
    if (port === undefined) {
      return []
    }
    const ids = await port.listDeletedSessionIds()
    return [...ids].filter(isNonEmptyString).sort()
  }

  /**
   * 恢复时点的墓碑判定（DS07 的第二道）。两个来源取并集：
   *   · 清单里 `deletedSessions`（备份时就已删除的会话，删除事实跟备份走）；
   *   · 实时墓碑端口（备份之后才删掉的会话 —— 这才是「旧备份复活」的主战场）。
   * 端口抛错 → 整次恢复失败关闭，绝不当成「没有删除记录」。
   */
  const blockedSessions = async (
    manifest: BackupManifest,
  ): Promise<{ ok: true; ids: string[] } | { ok: false; detail: string }> => {
    let live: ReadonlySet<string> = new Set<string>()
    const port = deps.tombstones
    if (port !== undefined) {
      try {
        live = await port.listDeletedSessionIds()
      } catch (err) {
        return { ok: false, detail: `墓碑读不出来，无法判定是否该拒绝恢复：${describe(err)}` }
      }
    }
    const marked = new Set(manifest.deletedSessions)
    const ids = manifest.documents
      .filter((doc) => marked.has(doc.id) || live.has(doc.id))
      .map((doc) => doc.id)
    return { ok: true, ids }
  }

  // ── DS05 三道门 ──────────────────────────────────────────────────────────

  /**
   * 门①：**全量对象闭包** sha256 校验（DS05 / B05·B06）。
   *
   * 判据是「清单 ↔ 归档」双向一致：清单里每一条都要在归档里、字节数与 sha256 对得上；
   * 归档里也不能有清单没记的条目（多出来的对象不是备份的一部分，却会占空间、也会让
   * 「清单是唯一真源」这条不变量失效）。返回 null = 通过。
   */
  const verifyObjectClosure = async (
    plainMain: Uint8Array,
    plainAttachments: Uint8Array | null,
    manifest: BackupManifest,
  ): Promise<string | null> => {
    let mainEntries: Record<string, Uint8Array>
    try {
      mainEntries = unzipSync(plainMain)
    } catch (err) {
      return `主归档解不开：${describe(err)}`
    }
    const expectedMain = new Set<string>()
    for (const doc of manifest.documents) {
      expectedMain.add(doc.entry)
      const entry = mainEntries[doc.entry]
      if (entry === undefined) {
        return `主归档缺条目 ${doc.entry}（悬空引用）`
      }
      if (entry.length !== doc.bytes) {
        return `条目 ${doc.entry} 字节数 ${entry.length} ≠ 清单 ${doc.bytes}`
      }
      if ((await digest(entry)) !== doc.sha256) {
        return `条目 ${doc.entry} sha256 与清单不符`
      }
    }
    for (const name of Object.keys(mainEntries)) {
      if (!expectedMain.has(name)) {
        return `主归档里有清单外的条目 ${name}`
      }
    }
    if (manifest.attachments.length === 0) {
      return manifest.attachmentsArchive === null ? null : '清单没有附件条目，却记了附件归档'
    }
    if (plainAttachments === null) {
      return '清单说有附件，但附件归档不存在'
    }
    let attachmentEntries: Record<string, Uint8Array>
    try {
      attachmentEntries = unzipSync(plainAttachments)
    } catch (err) {
      return `附件归档解不开：${describe(err)}`
    }
    const expectedAttachments = new Set<string>()
    for (const item of manifest.attachments) {
      expectedAttachments.add(item.entry)
      const entry = attachmentEntries[item.entry]
      if (entry === undefined) {
        return `附件归档缺条目 ${item.entry}`
      }
      if (entry.length !== item.bytes) {
        return `附件条目 ${item.entry} 字节数 ${entry.length} ≠ 清单 ${item.bytes}`
      }
      if ((await digest(entry)) !== item.sha256) {
        return `附件条目 ${item.entry} sha256 与清单不符`
      }
    }
    for (const name of Object.keys(attachmentEntries)) {
      if (!expectedAttachments.has(name)) {
        return `附件归档里有清单外的条目 ${name}`
      }
    }
    return null
  }

  /**
   * 门②：**清单认证**（§4.3「manifest 本身必须被认证加密或签名/认证」）。
   *
   * 密文格式：把要落盘的清单字节解密回明文并与明文比对 —— GCM tag 通过就说明
   * 「这份清单是本机密钥产出的、且一个字节没被改过」。明文历史格式没有 tag，
   * 这里只能返回 null，认证交给门③的读回比对（并在 `encrypted: false` 上如实标注弱化）。
   */
  const verifyManifestAuthentication = async (
    sealed: Uint8Array,
    plain: Uint8Array,
    encrypted: boolean,
  ): Promise<string | null> => {
    if (!encrypted) {
      return null
    }
    try {
      const opened = await openBytes(sealed)
      return bytesEqual(opened, plain) ? null : '清单认证往返不一致'
    } catch (err) {
      return `清单认证失败：${describe(err)}`
    }
  }

  /**
   * 门③：**读回校验**。把刚落盘的字节从 `FilePort` 读回来，四样一起核：
   * 长度、sha256（对照写出的字节）、解密（认证）、以及调用方再往下的解压/解析。
   */
  const readBackAndCheck = async (
    path: string,
    expected: Uint8Array,
    plain: Uint8Array | null,
  ): Promise<{ ok: true; opened: Uint8Array } | { ok: false; detail: string }> => {
    let bytes: Uint8Array
    try {
      bytes = await deps.files.readBytes(path)
    } catch (err) {
      return { ok: false, detail: `${path} 读回失败：${describe(err)}` }
    }
    if (bytes.length !== expected.length) {
      return { ok: false, detail: `${path} 读回长度 ${bytes.length} ≠ 写出 ${expected.length}` }
    }
    if (!bytesEqual(bytes, expected) || (await digest(bytes)) !== (await digest(expected))) {
      return { ok: false, detail: `${path} 读回字节与写出的不一致（sha256 不符）` }
    }
    if (plain === null) {
      return { ok: true, opened: bytes }
    }
    let opened: Uint8Array
    try {
      opened = await openBytes(bytes)
    } catch (err) {
      return { ok: false, detail: `${path} 读回后认证/解密失败：${describe(err)}` }
    }
    if (!bytesEqual(opened, plain)) {
      return { ok: false, detail: `${path} 读回后解密内容与明文不一致` }
    }
    return { ok: true, opened }
  }

  /** 撤回已写的分片（失败就留给 sweep / prune，绝不因为删不掉而改判成功）。 */
  const rollbackArtifacts = async (paths: readonly (string | null)[]): Promise<void> => {
    for (const path of paths) {
      if (path === null) {
        continue
      }
      try {
        if (await deps.files.exists(path)) {
          await deps.files.remove(path)
        }
      } catch {
        // 删不掉不影响结论：清单没了就不是 COMMITTED 代次。
      }
    }
  }

  // ── O(1) 内存流式归档写手与读回校验器 ──────────────────────────────────────

  type StreamArchiveWriterHandle = {
    readonly tmpPath: string
    addTextEntry?(name: string, text: string, options?: { readonly storeOnly?: boolean }): Promise<{ readonly bytes: number; readonly sha256: string }>
    addEntry(name: string, bytes: Uint8Array, options?: { readonly storeOnly?: boolean }): Promise<{ readonly bytes: number; readonly sha256: string }>
    finalize(): Promise<{ readonly bytes: number; readonly sha256: string }>
    discard(): Promise<void>
  }

  const buildNativeKeySpec = (
    keyRef: BackupKeyRef,
    kdf: BackupKdfParams,
    createdAt?: number,
  ): NativeBackupArchiveKeySpec => ({
    passphrase: keyRef.passphrase,
    saltHex: bytesToHex(keyRef.salt),
    keyVersion: keyRef.keyVersion,
    kdfVersion: kdf.version,
    iterations: kdf.iterations,
    ...(createdAt === undefined ? {} : { createdAt }),
    chunkPlaintextBytes: DEFAULT_BACKUP_STREAM_CHUNK_BYTES,
  })

  const openNativeArchiveWriter = async (
    nativeArchive: NativeBackupArchivePort,
    targetPath: string,
    keySpec: NativeBackupArchiveKeySpec | null,
  ): Promise<StreamArchiveWriterHandle> => {
    const tmpPath = `${targetPath}.tmp`
    activeStreamingTempPaths.add(tmpPath)
    let handle = ''
    try {
      await runTemporaryOperation(tmpPath, async () => {
        if (await deps.files.exists(tmpPath)) {
          await deps.files.remove(tmpPath)
        }
        handle = await nativeArchive.openWriter(tmpPath, keySpec)
      })
    } catch (err) {
      activeStreamingTempPaths.delete(tmpPath)
      throw err
    }

    let closed = false
    const discard = async (): Promise<void> => {
      if (closed) {
        activeStreamingTempPaths.delete(tmpPath)
        return
      }
      closed = true
      try {
        await nativeArchive.discardWriter(handle)
      } catch {
        // best-effort cleanup
      } finally {
        activeStreamingTempPaths.delete(tmpPath)
      }
    }

    return {
      tmpPath,
      async addTextEntry(name, text, options) {
        return nativeArchive.addTextEntry(handle, name, text, options?.storeOnly === true)
      },
      async addEntry(name, bytes, options) {
        return nativeArchive.addBinaryEntry(handle, name, bytes, options?.storeOnly === true)
      },
      async finalize() {
        if (closed) {
          throw new Error('stream archive writer already finalized')
        }
        closed = true
        return nativeArchive.finalizeWriter(handle)
      },
      discard,
    }
  }

  const openStreamedArchiveWriter = async (
    targetPath: string,
    encryptor: BackupStreamEncryptor | null,
  ): Promise<StreamArchiveWriterHandle> => {
    const openNewWriter = deps.files.openNewWriter
    if (typeof openNewWriter !== 'function') {
      throw new Error('FilePort does not support openNewWriter')
    }
    const tmpPath = `${targetPath}.tmp`
    activeStreamingTempPaths.add(tmpPath)
    let writer: Awaited<ReturnType<NonNullable<FilePort['openNewWriter']>>> | null = null
    try {
      await runTemporaryOperation(tmpPath, async () => {
        if (await deps.files.exists(tmpPath)) {
          await deps.files.remove(tmpPath)
        }
        writer = await openNewWriter(tmpPath)
      })
    } catch (err) {
      activeStreamingTempPaths.delete(tmpPath)
      throw err
    }

    const activeWriter = writer!
    const cipherSha = createSha256Stream()
    let cipherBytes = 0
    const writeDisk = async (chunk: Uint8Array): Promise<void> => {
      if (chunk.length === 0) return
      await activeWriter.write(chunk)
      cipherSha.update(chunk)
      cipherBytes += chunk.length
    }

    let closed = false
    const discard = async (): Promise<void> => {
      if (closed) {
        activeStreamingTempPaths.delete(tmpPath)
        return
      }
      closed = true
      try {
        await activeWriter.discard()
      } catch {
        // best-effort cleanup
      } finally {
        activeStreamingTempPaths.delete(tmpPath)
      }
    }

    try {
      if (encryptor !== null) {
        await writeDisk(encryptor.header)
      }
    } catch (err) {
      await discard()
      throw err
    }

    const chunkLimit = encryptor?.chunkPlaintextBytes ?? STREAM_SLICE_BYTES
    const pendingPlain = new Uint8Array(chunkLimit)
    let pendingLen = 0
    let zipError: unknown = null
    let queuedZipChunks: Uint8Array[] = []
    const maybeYield = createYieldPacer()

    const zip = new Zip((err, data) => {
      if (err) {
        zipError = err
        return
      }
      if (data.length > 0) {
        queuedZipChunks.push(data)
      }
    })

    const drainZipOutput = async (isFinalFlush: boolean): Promise<void> => {
      if (zipError !== null) {
        throw zipError
      }
      const chunks = queuedZipChunks
      queuedZipChunks = []
      for (const piece of chunks) {
        if (encryptor === null) {
          await writeDisk(piece)
          continue
        }
        let offset = 0
        while (offset < piece.length) {
          const take = Math.min(chunkLimit - pendingLen, piece.length - offset)
          pendingPlain.set(piece.subarray(offset, offset + take), pendingLen)
          pendingLen += take
          offset += take
          if (pendingLen === chunkLimit) {
            const frame = await encryptor.sealChunk(pendingPlain, false)
            await writeDisk(frame)
            pendingLen = 0
            await maybeYield(chunkLimit)
          }
        }
      }
      if (isFinalFlush && encryptor !== null) {
        const tail = pendingPlain.subarray(0, pendingLen)
        const frame = await encryptor.sealChunk(tail, true)
        await writeDisk(frame)
        pendingLen = 0
      }
    }

    return {
      tmpPath,
      async addEntry(name, bytes, options) {
        const entry = options?.storeOnly === true ? new ZipPassThrough(name) : new ZipDeflate(name, { level: 1 })
        zip.add(entry)
        const entrySha = createSha256Stream()
        if (bytes.length === 0) {
          entry.push(new Uint8Array(0), true)
          await drainZipOutput(false)
        } else {
          for (let offset = 0; offset < bytes.length; offset += STREAM_SLICE_BYTES) {
            const end = Math.min(bytes.length, offset + STREAM_SLICE_BYTES)
            const slice = bytes.subarray(offset, end)
            entrySha.update(slice)
            entry.push(slice, end === bytes.length)
            await drainZipOutput(false)
            await maybeYield(slice.length)
          }
        }
        return { bytes: bytes.length, sha256: entrySha.digest() }
      },
      async finalize() {
        if (closed) {
          throw new Error('stream archive writer already finalized')
        }
        zip.end()
        await drainZipOutput(true)
        await activeWriter.close()
        closed = true
        return { bytes: cipherBytes, sha256: cipherSha.digest() }
      },
      discard,
    }
  }

  type StreamReadMode =
    | {
        readonly kind: 'verify'
        readonly expected: ReadonlyMap<string, { readonly bytes: number; readonly sha256: string }>
        readonly label: string
      }
    | {
        readonly kind: 'collect-all'
      }
    | {
        readonly kind: 'single-entry'
        readonly targetEntry: string
      }

  type StreamReadOutcome =
    | { readonly ok: true; readonly entries?: Record<string, Uint8Array>; readonly single?: Uint8Array | null }
    | { readonly ok: false; readonly reason: 'missing-archive' | 'checksum-mismatch' | 'auth-failed'; readonly detail: string }

  /**
   * 单遍流式读回归档（O(1) 内存用于 `verify` 与 `single-entry`）：
   * 同时核对磁盘长度 + 密文 SHA-256 + JBK1 v3 逐帧 GCM 认证 + 流式 Unzip 解压与条目摘要闭包。
   * 遇到历史单块 JBK1 v1/v2 时回落原单块解密路径，100% 兼容旧备份。
   */
  const streamReadArchive = async (
    archive: ManifestArchive,
    mode: StreamReadMode,
  ): Promise<StreamReadOutcome> => {
    const openReader = deps.files.openReader
    if (typeof openReader !== 'function') {
      return { ok: false, reason: 'checksum-mismatch', detail: 'FilePort 未提供 openReader' }
    }
    let reader: FilePortReader
    try {
      reader = await openReader(archive.path)
    } catch (err) {
      return { ok: false, reason: isNotFound(err) ? 'missing-archive' : 'checksum-mismatch', detail: describe(err) }
    }

    const diskSha = createSha256Stream()
    let diskBytes = 0
    const buffered = createBufferedExactReader(reader, (chunk) => {
      diskSha.update(chunk)
      diskBytes += chunk.length
    })

    let fallbackLegacySingleBlob = false
    try {
      const magicProbe = await buffered.readExact(5)
      const isCipher = isBackupCipherContainer(magicProbe)
      const isStreamV3 = isBackupStreamContainer(magicProbe)
      if (isCipher && !isStreamV3) {
        fallbackLegacySingleBlob = true
      } else {
        // 建立流式 Unzip 管线
        let unzipError: string | null = null
        const seenEntries = new Set<string>()
        const collectedAll: Record<string, Uint8Array> = {}
        let singleEntryBytes: Uint8Array | null = null

        const unzip = new Unzip((file) => {
          if (unzipError !== null) return
          if (seenEntries.has(file.name)) {
            unzipError = `归档内存在重复条目 ${file.name}`
            return
          }
          seenEntries.add(file.name)

          if (mode.kind === 'verify') {
            const expected = mode.expected.get(file.name)
            if (expected === undefined) {
              unzipError = `${mode.label}里有清单外的条目 ${file.name}`
              return
            }
            const entrySha = createSha256Stream()
            let entryBytes = 0
            file.ondata = (err, chunk, final) => {
              if (unzipError !== null) return
              if (err) {
                unzipError = `解压条目 ${file.name} 失败：${describe(err)}`
                return
              }
              if (chunk.length > 0) {
                entrySha.update(chunk)
                entryBytes += chunk.length
              }
              if (final) {
                if (entryBytes !== expected.bytes) {
                  unzipError = `条目 ${file.name} 字节数 ${entryBytes} ≠ 清单 ${expected.bytes}`
                } else if (entrySha.digest() !== expected.sha256) {
                  unzipError = `条目 ${file.name} sha256 与清单不符`
                }
              }
            }
            file.start()
            return
          }

          if (mode.kind === 'single-entry') {
            if (file.name !== mode.targetEntry) {
              return
            }
            const parts: Uint8Array[] = []
            file.ondata = (err, chunk, final) => {
              if (unzipError !== null) return
              if (err) {
                unzipError = `解压条目 ${file.name} 失败：${describe(err)}`
                return
              }
              if (chunk.length > 0) {
                parts.push(chunk.slice())
              }
              if (final) {
                singleEntryBytes = concatUint8Arrays(parts)
              }
            }
            file.start()
            return
          }

          // collect-all
          const parts: Uint8Array[] = []
          file.ondata = (err, chunk, final) => {
            if (unzipError !== null) return
            if (err) {
              unzipError = `解压条目 ${file.name} 失败：${describe(err)}`
              return
            }
            if (chunk.length > 0) {
              parts.push(chunk.slice())
            }
            if (final) {
              collectedAll[file.name] = concatUint8Arrays(parts)
            }
          }
          file.start()
        })
        unzip.register(UnzipPassThrough)
        unzip.register(UnzipInflate)

        const maybeYield = createYieldPacer()
        const pushPlain = async (chunk: Uint8Array, final: boolean): Promise<void> => {
          try {
            unzip.push(chunk, final)
          } catch (err) {
            if (unzipError === null) {
              unzipError = `归档解不开：${describe(err)}`
            }
          }
          await maybeYield(chunk.length)
        }

        if (isStreamV3) {
          const restHeader = await buffered.readExact(BACKUP_STREAM_HEADER_BYTES - magicProbe.length)
          if (magicProbe.length + restHeader.length < BACKUP_STREAM_HEADER_BYTES) {
            return { ok: false, reason: 'auth-failed', detail: `${archive.path} 流式容器头被截断` }
          }
          const fullHeader = concatUint8Arrays([magicProbe, restHeader])
          const cryptoPort = deps.crypto
          if (cryptoPort === undefined || typeof cryptoPort.openStreamDecryptor !== 'function') {
            return { ok: false, reason: 'auth-failed', detail: `${archive.path} 为 JBK1 v3 流式密文，但加密端口不支持流式解密` }
          }
          let header: ReturnType<typeof parseBackupStreamHeader>
          try {
            header = parseBackupStreamHeader(fullHeader)
          } catch (err) {
            return {
              ok: false,
              reason: err instanceof BackupCryptoError && err.kind === 'unsupported-version' ? 'checksum-mismatch' : 'auth-failed',
              detail: `${archive.path} 容器头解析失败：${describe(err)}`,
            }
          }
          const keyRef = resolveKey(header.keyVersion)
          if (keyRef === undefined) {
            return {
              ok: false,
              reason: 'auth-failed',
              detail: `${archive.path} 认证失败：本机没有 keyVersion=${header.keyVersion} 的备份密钥`,
            }
          }
          let decryptor: Awaited<ReturnType<NonNullable<BackupCryptoPort['openStreamDecryptor']>>>
          try {
            decryptor = await cryptoPort.openStreamDecryptor(header, keyRef)
          } catch (err) {
            return { ok: false, reason: 'auth-failed', detail: `${archive.path} 初始化解密器失败：${describe(err)}` }
          }

          while (!decryptor.finished) {
            const frameHeader = await buffered.readExact(BACKUP_STREAM_FRAME_HEADER_BYTES)
            if (frameHeader.length !== BACKUP_STREAM_FRAME_HEADER_BYTES) {
              return { ok: false, reason: 'auth-failed', detail: `${archive.path} 流式密文被截断（缺少帧头）` }
            }
            const plainLen = new DataView(frameHeader.buffer, frameHeader.byteOffset, frameHeader.byteLength).getUint32(0)
            if (plainLen > header.chunkPlaintextBytes) {
              return { ok: false, reason: 'auth-failed', detail: `${archive.path} 流式分块声明长度非法：${plainLen}` }
            }
            const bodyLen = plainLen + BACKUP_GCM_TAG_BYTES
            const cipherAndTag = await buffered.readExact(bodyLen)
            if (cipherAndTag.length !== bodyLen) {
              return { ok: false, reason: 'auth-failed', detail: `${archive.path} 流式密文被截断（帧体不完整）` }
            }
            let opened: { readonly plaintext: Uint8Array; readonly isFinal: boolean }
            try {
              opened = await decryptor.openFrame(frameHeader, cipherAndTag)
            } catch (err) {
              return { ok: false, reason: 'auth-failed', detail: `${archive.path} 认证失败：${describe(err)}` }
            }
            await pushPlain(opened.plaintext, opened.isFinal)
          }
          if (await buffered.hasMore()) {
            return { ok: false, reason: 'auth-failed', detail: `${archive.path} 认证失败：终结帧后存在尾随字节` }
          }
        } else {
          // 明文历史归档：分块直通 Unzip
          if (magicProbe.length > 0) {
            await pushPlain(magicProbe, false)
          }
          for (;;) {
            const piece = await buffered.readUpTo(STREAM_SLICE_BYTES)
            if (piece.length === 0) {
              await pushPlain(new Uint8Array(0), true)
              break
            }
            await pushPlain(piece, false)
          }
        }

        if (diskBytes !== archive.bytes) {
          return {
            ok: false,
            reason: 'checksum-mismatch',
            detail: `${archive.path} 字节数 ${diskBytes} ≠ 清单 ${archive.bytes}`,
          }
        }
        if (diskSha.digest() !== archive.sha256) {
          return {
            ok: false,
            reason: 'checksum-mismatch',
            detail: `${archive.path} sha256 与清单不符`,
          }
        }
        if (unzipError !== null) {
          return { ok: false, reason: 'checksum-mismatch', detail: unzipError }
        }
        if (mode.kind === 'verify') {
          for (const entryName of mode.expected.keys()) {
            if (!seenEntries.has(entryName)) {
              return { ok: false, reason: 'checksum-mismatch', detail: `${mode.label}缺条目 ${entryName}（悬空引用）` }
            }
          }
          return { ok: true }
        }
        if (mode.kind === 'single-entry') {
          return { ok: true, single: singleEntryBytes }
        }
        return { ok: true, entries: collectedAll }
      }
    } finally {
      try {
        await reader.close()
      } catch {
        // ignore close errors
      }
    }

    if (fallbackLegacySingleBlob) {
      // 历史单块 JBK1 v1/v2：走兼容整包解密路径
      const legacy = await readArchiveLegacy(archive)
      if (!legacy.ok) return legacy
      if (mode.kind === 'verify') {
        for (const [entryName, expected] of mode.expected.entries()) {
          const got = legacy.entries[entryName]
          if (got === undefined) {
            return { ok: false, reason: 'checksum-mismatch', detail: `${mode.label}缺条目 ${entryName}（悬空引用）` }
          }
          if (got.length !== expected.bytes || (await digest(got)) !== expected.sha256) {
            return { ok: false, reason: 'checksum-mismatch', detail: `条目 ${entryName} 与清单不符` }
          }
        }
        for (const name of Object.keys(legacy.entries)) {
          if (!mode.expected.has(name)) {
            return { ok: false, reason: 'checksum-mismatch', detail: `${mode.label}里有清单外的条目 ${name}` }
          }
        }
        return { ok: true }
      }
      if (mode.kind === 'single-entry') {
        return { ok: true, single: legacy.entries[mode.targetEntry] ?? null }
      }
      return { ok: true, entries: legacy.entries }
    }

    return { ok: false, reason: 'checksum-mismatch', detail: `${archive.path} 未能完成读取` }
  }

  /**
   * 校验单个归档文件：优先走原生 `Dispatchers.IO` 流式校验（毫秒级、零 JS 线程阻塞），
   * 若遇到历史单块 JBK1 v1/v2 容器或未注入原生引擎则无缝回落至 `streamReadArchive`。
   */
  const verifyArchiveStream = async (
    archive: ManifestArchive,
    expected: ReadonlyMap<string, { readonly bytes: number; readonly sha256: string }>,
    label: string,
    manifestCrypto: ManifestCrypto | null,
  ): Promise<StreamReadOutcome> => {
    const nativeArchive = deps.nativeArchive
    if (nativeArchive !== undefined) {
      let keySpec: NativeBackupArchiveKeySpec | null = null
      if (manifestCrypto !== null) {
        const keyRef = resolveKey(manifestCrypto.keyVersion)
        if (keyRef === undefined) {
          return {
            ok: false,
            reason: 'auth-failed',
            detail: `${archive.path} 认证失败：本机没有 keyVersion=${manifestCrypto.keyVersion} 的备份密钥`,
          }
        }
        keySpec = buildNativeKeySpec(keyRef, manifestCrypto.kdf)
      }
      const expectedEntries: NativeBackupArchiveVerifyEntry[] = []
      for (const [entry, info] of expected.entries()) {
        expectedEntries.push({ entry, bytes: info.bytes, sha256: info.sha256 })
      }
      try {
        const nativeRes = await nativeArchive.verifyArchive({
          logicalPath: archive.path,
          expectedBytes: archive.bytes,
          expectedSha256: archive.sha256,
          expectedEntries,
          label,
          keySpec,
        })
        if (nativeRes.ok) {
          return { ok: true }
        }
        if (nativeRes.reason !== 'unsupported-legacy') {
          return { ok: false, reason: nativeRes.reason, detail: nativeRes.detail }
        }
      } catch {
        // 原生校验不可用时回落至纯 TS 流式校验（不放宽任何安全门）
      }
    }
    return streamReadArchive(archive, { kind: 'verify', expected, label })
  }

  const createBackupSet = async (input: BackupSetInput): Promise<CreateBackupSetResult> => {
    const streamSource = input?.stream
    const documents = input?.documents ?? []
    const attachments = input?.attachments ?? []

    // ── S07：归属身份先验一遍（缺一不备份，别写出一份说不清来路的包）──────────
    const identity: BackupSetIdentity = input?.identity ?? {
      scopeId: DEFAULT_SCOPE_ID,
      generation: 1,
      parentBackupId: null,
      snapshotRevision: 0,
      lastDurableSequence: null,
    }
    if (!isNonEmptyString(identity.scopeId)) {
      return { ok: false, reason: 'invalid-input', detail: 'identity.scopeId 必须是非空字符串（不得默认成某个账号）' }
    }
    if (!isNonNegInt(identity.generation) || identity.generation < 1) {
      return { ok: false, reason: 'invalid-input', detail: `identity.generation 必须是 >= 1 的整数（收到 ${String(identity.generation)}）` }
    }
    if (identity.parentBackupId !== null && !isNonEmptyString(identity.parentBackupId)) {
      return { ok: false, reason: 'invalid-input', detail: 'identity.parentBackupId 必须是 null 或非空字符串' }
    }
    if (!isNonNegInt(identity.snapshotRevision)) {
      return { ok: false, reason: 'invalid-input', detail: `identity.snapshotRevision 必须是 >= 0 的整数（收到 ${String(identity.snapshotRevision)}）` }
    }
    if (identity.lastDurableSequence !== null && (!isNonNegInt(identity.lastDurableSequence) || identity.lastDurableSequence < 1)) {
      return { ok: false, reason: 'invalid-input', detail: 'identity.lastDurableSequence 必须是 null 或 >= 1 的整数' }
    }

    // 加密口径：crypto 与 keyRef 必须成对注入。只注入一半是装配错误，不能猜。
    const cryptoPort = deps.crypto
    const keyRef = deps.keyRef
    if ((cryptoPort === undefined) !== (keyRef === undefined)) {
      return {
        ok: false,
        reason: 'crypto-unavailable',
        detail: 'BackupCryptoPort 与 keyRef 必须成对注入：密钥只能由装配层注入，不得从设备绑定密钥硬推（§4.5）',
      }
    }
    const encrypted = cryptoPort !== undefined && keyRef !== undefined

    const canStreamFiles =
      deps.nativeArchive !== undefined ||
      (typeof deps.files.openNewWriter === 'function' && typeof deps.files.openReader === 'function')
    const canStreamCrypto =
      !encrypted ||
      deps.nativeArchive !== undefined ||
      (typeof cryptoPort.openStreamEncryptor === 'function' &&
        typeof cryptoPort.openStreamDecryptor === 'function')

    if (canStreamFiles && canStreamCrypto) {
      return createBackupSetStreamed(input, identity, encrypted, cryptoPort, keyRef)
    }

    // 非流式宿主（如 Web / 内存 FakeFilePort）回落：若传入 stream，先收集到数组后走既有逻辑
    let eagerDocuments: readonly BackupDocumentInput[] = documents
    let eagerAttachments: readonly BackupAttachmentInput[] = attachments
    let extraDependencies: readonly ManifestDependency[] | undefined
    if (streamSource !== undefined) {
      const collectedDocs: BackupDocumentInput[] = [...documents]
      const collectedAttachments: BackupAttachmentInput[] = [...attachments]
      try {
        const produced = await streamSource.produce({
          writeDocument: async (doc) => {
            collectedDocs.push(doc)
          },
          writeAttachment: async (attachment) => {
            collectedAttachments.push(attachment)
          },
        })
        extraDependencies = produced?.dependencies
      } catch (err) {
        return { ok: false, reason: 'write-failed', detail: `流式采集失败：${describe(err)}` }
      }
      eagerDocuments = collectedDocs
      eagerAttachments = collectedAttachments
    }

    return createBackupSetEager(
      {
        ...input,
        documents: eagerDocuments,
        attachments: eagerAttachments,
        ...(extraDependencies === undefined
          ? {}
          : { dependencies: [...(input?.dependencies ?? []), ...extraDependencies] }),
      },
      identity,
      encrypted,
      cryptoPort,
      keyRef,
    )
  }

  const createBackupSetStreamed = async (
    input: BackupSetInput,
    identity: BackupSetIdentity,
    encrypted: boolean,
    cryptoPort: BackupCryptoPort | undefined,
    keyRef: BackupKeyRef | undefined,
  ): Promise<CreateBackupSetResult> => {
    const initialDocs = input?.documents ?? []
    const initialAttachments = input?.attachments ?? []
    const streamSource = input?.stream

    // 静态数组先做轻量入参校验（若非流式输入，非法输入在碰盘之前直接拒单）
    if (streamSource === undefined) {
      const checkSeenDoc = new Set<string>()
      for (const doc of initialDocs) {
        if (!doc || !isNonEmptyString(doc.id) || typeof doc.body !== 'string') {
          return { ok: false, reason: 'invalid-input', detail: '文档需要非空 id 与字符串正文' }
        }
        if (checkSeenDoc.has(doc.id)) {
          return { ok: false, reason: 'invalid-input', detail: `文档 id 重复：${doc.id}` }
        }
        checkSeenDoc.add(doc.id)
      }
      const checkSeenAttachment = new Set<string>()
      for (const attachment of initialAttachments) {
        if (!attachment || !isNonEmptyString(attachment.id) || !isNonEmptyString(attachment.mime)) {
          return { ok: false, reason: 'invalid-input', detail: '附件需要非空 id 与 MIME' }
        }
        if (!(attachment.bytes instanceof Uint8Array)) {
          return { ok: false, reason: 'invalid-input', detail: `附件 ${attachment.id} 的字节不是 Uint8Array` }
        }
        if (checkSeenAttachment.has(attachment.id)) {
          return { ok: false, reason: 'invalid-input', detail: `附件 id 重复：${attachment.id}` }
        }
        checkSeenAttachment.add(attachment.id)
      }
      if (initialDocs.length === 0 && initialAttachments.length === 0) {
        return { ok: false, reason: 'invalid-input', detail: '文档与附件不能同时为空（空备份不算有效备份）' }
      }
      const known = new Set<string>([...checkSeenDoc, ...checkSeenAttachment])
      for (const dependency of input?.dependencies ?? []) {
        if (!dependency || !isNonEmptyString(dependency.from) || !isNonEmptyString(dependency.to)) {
          return { ok: false, reason: 'invalid-input', detail: '依赖条目必须是 { from, to } 非空字符串' }
        }
        if (!known.has(dependency.from) || !known.has(dependency.to)) {
          return {
            ok: false,
            reason: 'invalid-input',
            detail: `依赖 ${dependency.from} → ${dependency.to} 引用了本次备份里不存在的对象（悬空引用）`,
          }
        }
      }
    }

    const nativeArchive = deps.nativeArchive
    // 先验证加密器可用性（fail-closed：加密不可用时 0 字节落盘）
    let mainEncryptor: BackupStreamEncryptor | null = null
    if (encrypted && nativeArchive === undefined) {
      try {
        mainEncryptor = await cryptoPort!.openStreamEncryptor!(keyRef!)
      } catch (err) {
        return {
          ok: false,
          reason: 'crypto-unavailable',
          detail: `归档加密失败（未写任何字节）：${describe(err)}`,
        }
      }
    } else if (encrypted && nativeArchive !== undefined) {
      if (
        !isNonEmptyString(keyRef!.passphrase) ||
        !(keyRef!.salt instanceof Uint8Array) ||
        keyRef!.salt.length < 16 ||
        !isNonNegInt(keyRef!.keyVersion) ||
        keyRef!.keyVersion < 1
      ) {
        return {
          ok: false,
          reason: 'crypto-unavailable',
          detail: '归档加密失败（未写任何字节）：备份密钥参数不完整',
        }
      }
    }

    const createdAt = deps.now()
    const nativeKeySpec =
      encrypted && nativeArchive !== undefined
        ? buildNativeKeySpec(keyRef!, cryptoPort!.kdf, createdAt)
        : null
    const immediate = input.immediate === true
    let id: string
    try {
      id = await allocateId(createdAt, immediate)
    } catch (err) {
      return { ok: false, reason: 'write-failed', detail: describe(err) }
    }

    try {
      await sweepTemporaries(immediate)
      if (immediate) {
        for (const path of await deps.files.list(root)) {
          const match = /^b-immediate-\d+(?=\.(?:attachments\.)?zip$)/.exec(path.slice(root.length + 1))
          if (match !== null && !(await deps.files.exists(manifestPathOf(match[0])))) {
            await deps.files.remove(path)
          }
        }
      }
    } catch {
      // 清不掉不影响本次提交。
    }

    let deletedSessions: string[]
    try {
      deletedSessions = await collectDeletedSessions()
    } catch (err) {
      return { ok: false, reason: 'tombstone-unreadable', detail: `读不到删除墓碑：${describe(err)}（不折成空集）` }
    }

    const mainPath = mainPathOf(id)
    const manifestPath = manifestPathOf(id)
    let attachmentsPath: string | null = null

    input.onStage?.('write')
    let mainWriter: StreamArchiveWriterHandle
    try {
      mainWriter =
        nativeArchive !== undefined
          ? await openNativeArchiveWriter(nativeArchive, mainPath, nativeKeySpec)
          : await openStreamedArchiveWriter(mainPath, mainEncryptor)
    } catch (err) {
      return { ok: false, reason: 'write-failed', detail: `创建主归档临时文件失败：${describe(err)}` }
    }

    const attachState: { writer: StreamArchiveWriterHandle | null } = { writer: null }
    const cleanupWriters = async (): Promise<void> => {
      await mainWriter.discard()
      if (attachState.writer !== null) {
        await attachState.writer.discard()
      }
    }

    const seenDoc = new Set<string>()
    const seenAttachment = new Set<string>()
    const manifestDocuments: ManifestDocument[] = []
    const manifestAttachments: ManifestAttachment[] = []
    let docIndex = 0
    let attachmentIndex = 0

    const writeDoc = async (doc: BackupDocumentInput): Promise<void> => {
      if (!doc || !isNonEmptyString(doc.id) || typeof doc.body !== 'string') {
        throw new StreamInputValidationError('文档需要非空 id 与字符串正文')
      }
      if (seenDoc.has(doc.id)) {
        throw new StreamInputValidationError(`文档 id 重复：${doc.id}`)
      }
      seenDoc.add(doc.id)
      const entry = `documents/${pad4(docIndex)}.txt`
      docIndex += 1
      const storeOnly = input.storeOnlyDocuments === true
      const written =
        typeof mainWriter.addTextEntry === 'function'
          ? await mainWriter.addTextEntry(entry, doc.body, { storeOnly })
          : await mainWriter.addEntry(entry, encodeTextUtf8(doc.body), { storeOnly })
      manifestDocuments.push({ id: doc.id, entry, bytes: written.bytes, sha256: written.sha256 })
    }

    const writeAttachment = async (attachment: BackupAttachmentInput): Promise<void> => {
      if (!attachment || !isNonEmptyString(attachment.id) || !isNonEmptyString(attachment.mime)) {
        throw new StreamInputValidationError('附件需要非空 id 与 MIME')
      }
      if (!(attachment.bytes instanceof Uint8Array)) {
        throw new StreamInputValidationError(`附件 ${attachment.id} 的字节不是 Uint8Array`)
      }
      if (seenAttachment.has(attachment.id)) {
        throw new StreamInputValidationError(`附件 id 重复：${attachment.id}`)
      }
      seenAttachment.add(attachment.id)
      if (attachState.writer === null) {
        attachmentsPath = attachmentsPathOf(id)
        if (nativeArchive !== undefined) {
          attachState.writer = await openNativeArchiveWriter(nativeArchive, attachmentsPath, nativeKeySpec)
        } else {
          const attachEncryptor = encrypted ? await cryptoPort!.openStreamEncryptor!(keyRef!) : null
          attachState.writer = await openStreamedArchiveWriter(attachmentsPath, attachEncryptor)
        }
      }
      const entry = `attachments/${pad4(attachmentIndex)}.bin`
      attachmentIndex += 1
      const written = await attachState.writer.addEntry(entry, attachment.bytes, {
        storeOnly: isPrecompressedMime(attachment.mime),
      })
      manifestAttachments.push({
        id: attachment.id,
        mime: attachment.mime,
        entry,
        bytes: written.bytes,
        sha256: written.sha256,
      })
    }

    let extraDeps: readonly ManifestDependency[] | undefined
    let mainArchiveRef: ManifestArchive
    let attachmentsArchiveRef: ManifestArchive | null = null
    try {
      for (const doc of initialDocs) {
        await writeDoc(doc)
      }
      for (const attachment of initialAttachments) {
        await writeAttachment(attachment)
      }
      if (streamSource !== undefined) {
        const produced = await streamSource.produce({
          writeDocument: writeDoc,
          writeAttachment: writeAttachment,
        })
        extraDeps = produced?.dependencies
      }
      if (manifestDocuments.length === 0 && manifestAttachments.length === 0) {
        throw new StreamInputValidationError('文档与附件不能同时为空（空备份不算有效备份）')
      }
      const finalizedMain = await mainWriter.finalize()
      mainArchiveRef = { path: mainPath, bytes: finalizedMain.bytes, sha256: finalizedMain.sha256 }
      if (attachState.writer !== null && attachmentsPath !== null) {
        const finalizedAttach = await attachState.writer.finalize()
        attachmentsArchiveRef = {
          path: attachmentsPath,
          bytes: finalizedAttach.bytes,
          sha256: finalizedAttach.sha256,
        }
      }
    } catch (err) {
      await cleanupWriters()
      if (err instanceof StreamInputValidationError) {
        return { ok: false, reason: 'invalid-input', detail: err.message }
      }
      if (err instanceof BackupCryptoError) {
        return { ok: false, reason: 'crypto-unavailable', detail: `归档加密失败：${describe(err)}` }
      }
      return { ok: false, reason: 'write-failed', detail: `流式写入备份失败：${describe(err)}` }
    }

    // 校验依赖关系闭环（在发布改名之前）
    const knownObjectIds = new Set<string>([...seenDoc, ...seenAttachment])
    const dependencies: ManifestDependency[] = []
    const seenDependency = new Set<string>()
    for (const dependency of [...(input?.dependencies ?? []), ...(extraDeps ?? [])]) {
      if (!dependency || !isNonEmptyString(dependency.from) || !isNonEmptyString(dependency.to)) {
        await cleanupWriters()
        return { ok: false, reason: 'invalid-input', detail: '依赖条目必须是 { from, to } 非空字符串' }
      }
      if (!knownObjectIds.has(dependency.from) || !knownObjectIds.has(dependency.to)) {
        await cleanupWriters()
        return {
          ok: false,
          reason: 'invalid-input',
          detail: `依赖 ${dependency.from} → ${dependency.to} 引用了本次备份里不存在的对象（悬空引用）`,
        }
      }
      const mapKey = `${dependency.from}\u0000${dependency.to}`
      if (seenDependency.has(mapKey)) continue
      seenDependency.add(mapKey)
      dependencies.push({ from: dependency.from, to: dependency.to })
    }

    let manifest: BackupManifest
    let manifestPlain: Uint8Array
    let manifestBytes: Uint8Array
    try {
      const dependsOnOf = (objectId: string): readonly string[] =>
        dependencies.filter((dependency) => dependency.from === objectId).map((dependency) => dependency.to).sort()
      const objects: ManifestObjectRef[] = [
        ...manifestDocuments.map((doc) => ({
          id: doc.id,
          kind: 'document' as const,
          entry: doc.entry,
          bytes: doc.bytes,
          sha256: doc.sha256,
          dependsOn: dependsOnOf(doc.id),
        })),
        ...manifestAttachments.map((attachment) => ({
          id: attachment.id,
          kind: 'attachment' as const,
          entry: attachment.entry,
          bytes: attachment.bytes,
          sha256: attachment.sha256,
          dependsOn: dependsOnOf(attachment.id),
        })),
      ]
      const totalBytes = objects.reduce((sum, object) => sum + object.bytes, 0)
      manifest = {
        formatVersion: MANIFEST_FORMAT_VERSION,
        schemaVersion: MANIFEST_SCHEMA_VERSION,
        backupId: id,
        id,
        parentBackupId: identity.parentBackupId,
        generation: identity.generation,
        scopeId: identity.scopeId,
        createdAt,
        snapshotRevision: identity.snapshotRevision,
        lastDurableSequence: identity.lastDurableSequence,
        recordCounts: {
          documents: manifestDocuments.length,
          attachments: manifestAttachments.length,
          bytes: totalBytes,
        },
        counts: { documents: manifestDocuments.length, attachments: manifestAttachments.length },
        objects,
        dependencies,
        commitState: 'COMMITTED',
        encryption: {
          algorithm: encrypted ? BACKUP_CIPHER_ALGO : 'none',
          keyVersion: encrypted ? keyRef!.keyVersion : null,
        },
        encrypted,
        crypto: encrypted
          ? { algo: BACKUP_CIPHER_ALGO, keyVersion: keyRef!.keyVersion, kdf: cryptoPort!.kdf }
          : null,
        deletedSessions,
        mainArchive: mainArchiveRef,
        attachmentsArchive: attachmentsArchiveRef,
        documents: manifestDocuments,
        attachments: manifestAttachments,
      }
      manifestPlain = encodeTextUtf8(JSON.stringify(manifest, null, 2))
      manifestBytes = await sealBytes(manifestPlain)
    } catch (err) {
      await rollbackArtifacts([mainWriter.tmpPath, attachState.writer?.tmpPath ?? null])
      activeStreamingTempPaths.delete(mainWriter.tmpPath)
      if (attachState.writer !== null) activeStreamingTempPaths.delete(attachState.writer.tmpPath)
      return { ok: false, reason: 'write-failed', detail: `清单组装 / 加密失败：${describe(err)}` }
    }

    // 门②：清单认证（严格在写清单之前）
    const authentication = await verifyManifestAuthentication(manifestBytes, manifestPlain, encrypted)
    if (authentication !== null) {
      await rollbackArtifacts([mainWriter.tmpPath, attachState.writer?.tmpPath ?? null])
      activeStreamingTempPaths.delete(mainWriter.tmpPath)
      if (attachState.writer !== null) activeStreamingTempPaths.delete(attachState.writer.tmpPath)
      return { ok: false, reason: 'verify-failed', detail: `${authentication}（未写任何字节，无 COMMITTED 代次）` }
    }

    // 原子改名发布主归档与附件归档（不经内存拷贝）
    try {
      await runTemporaryOperation(mainWriter.tmpPath, async () => {
        await deps.rename.rename(mainWriter.tmpPath, mainPath)
      })
      activeStreamingTempPaths.delete(mainWriter.tmpPath)
      if (attachState.writer !== null && attachmentsPath !== null) {
        const attachTmp = attachState.writer.tmpPath
        const attachDest = attachmentsPath
        await runTemporaryOperation(attachTmp, async () => {
          await deps.rename.rename(attachTmp, attachDest)
        })
        activeStreamingTempPaths.delete(attachTmp)
      }
      if (!immediate) await writeStatus('create', id, createdAt)
    } catch (err) {
      activeStreamingTempPaths.delete(mainWriter.tmpPath)
      if (attachState.writer !== null) activeStreamingTempPaths.delete(attachState.writer.tmpPath)
      return { ok: false, reason: 'write-failed', detail: `写入备份失败：${describe(err)}` }
    }

    // 门① + 门③（流式单遍读回校验归档：磁盘长度 + 密文 SHA-256 + 逐帧 GCM 认证 + 全量对象闭包 SHA-256，O(1) 内存）
    input.onStage?.('verify')
    const mainExpected = new Map(manifestDocuments.map((doc) => [doc.entry, { bytes: doc.bytes, sha256: doc.sha256 }]))
    const mainVerified = await verifyArchiveStream(manifest.mainArchive, mainExpected, '主归档', manifest.crypto)
    if (!mainVerified.ok) {
      await rollbackArtifacts([mainPath, attachmentsPath])
      return {
        ok: false,
        reason: 'verify-failed',
        detail: `归档读回校验失败：${mainVerified.detail}（已撤回，无 COMMITTED 代次）`,
      }
    }
    if (manifest.attachmentsArchive !== null) {
      const attachExpected = new Map(
        manifestAttachments.map((item) => [item.entry, { bytes: item.bytes, sha256: item.sha256 }]),
      )
      const attachVerified = await verifyArchiveStream(
        manifest.attachmentsArchive,
        attachExpected,
        '附件归档',
        manifest.crypto,
      )
      if (!attachVerified.ok) {
        await rollbackArtifacts([mainPath, attachmentsPath])
        return {
          ok: false,
          reason: 'verify-failed',
          detail: `附件归档读回校验失败：${attachVerified.detail}（已撤回，无 COMMITTED 代次）`,
        }
      }
    }

    // 清单最后原子提交
    input.onStage?.('commit')
    try {
      await commitFile(manifestPath, manifestBytes)
    } catch (err) {
      await rollbackArtifacts([mainPath, attachmentsPath])
      return { ok: false, reason: 'write-failed', detail: `写入清单失败：${describe(err)}` }
    }

    // 门③（清单侧）：读回 + 认证 + 重新解析
    const manifestCheck = await readBackAndCheck(manifestPath, manifestBytes, manifestPlain)
    let manifestProblem: string | null = manifestCheck.ok ? null : manifestCheck.detail
    if (manifestCheck.ok) {
      const reparsed = parseManifest(strFromU8(manifestCheck.opened))
      if (!reparsed.ok) {
        manifestProblem = `读回的清单解析失败：${reparsed.detail}`
      } else if (reparsed.manifest.id !== manifest.id) {
        manifestProblem = `读回的清单 id ${reparsed.manifest.id} ≠ ${manifest.id}`
      }
    }
    if (manifestProblem !== null) {
      await rollbackArtifacts([manifestPath, mainPath, attachmentsPath])
      try {
        if (!immediate) await writeStatus('create-verify-failed', id, deps.now())
      } catch {
        // 状态写不出不影响「没有 COMMITTED 代次」这个结论。
      }
      return {
        ok: false,
        reason: 'verify-failed',
        detail: `清单读回校验失败：${manifestProblem}（已撤回清单，不产生 COMMITTED 代次）`,
      }
    }

    return {
      ok: true,
      id,
      encrypted,
      verifiedOnCreate: true,
      manifest,
      paths: { main: mainPath, attachments: attachmentsPath, manifest: manifestPath, status: statusPath },
    }
  }

  const createBackupSetEager = async (
    input: BackupSetInput,
    identity: BackupSetIdentity,
    encrypted: boolean,
    cryptoPort: BackupCryptoPort | undefined,
    keyRef: BackupKeyRef | undefined,
  ): Promise<CreateBackupSetResult> => {
    const documents = input?.documents ?? []
    const attachments = input?.attachments ?? []
    const seenDoc = new Set<string>()
    for (const doc of documents) {
      if (!doc || !isNonEmptyString(doc.id) || typeof doc.body !== 'string') {
        return { ok: false, reason: 'invalid-input', detail: '文档需要非空 id 与字符串正文' }
      }
      if (seenDoc.has(doc.id)) {
        return { ok: false, reason: 'invalid-input', detail: `文档 id 重复：${doc.id}` }
      }
      seenDoc.add(doc.id)
    }
    const seenAttachment = new Set<string>()
    for (const attachment of attachments) {
      if (!attachment || !isNonEmptyString(attachment.id) || !isNonEmptyString(attachment.mime)) {
        return { ok: false, reason: 'invalid-input', detail: '附件需要非空 id 与 MIME' }
      }
      if (!(attachment.bytes instanceof Uint8Array)) {
        return { ok: false, reason: 'invalid-input', detail: `附件 ${attachment.id} 的字节不是 Uint8Array` }
      }
      if (seenAttachment.has(attachment.id)) {
        return { ok: false, reason: 'invalid-input', detail: `附件 id 重复：${attachment.id}` }
      }
      seenAttachment.add(attachment.id)
    }

    const knownObjectIds = new Set<string>([...seenDoc, ...seenAttachment])
    const dependencies: ManifestDependency[] = []
    const seenDependency = new Set<string>()
    for (const dependency of input?.dependencies ?? []) {
      if (!dependency || !isNonEmptyString(dependency.from) || !isNonEmptyString(dependency.to)) {
        return { ok: false, reason: 'invalid-input', detail: '依赖条目必须是 { from, to } 非空字符串' }
      }
      if (!knownObjectIds.has(dependency.from) || !knownObjectIds.has(dependency.to)) {
        return {
          ok: false,
          reason: 'invalid-input',
          detail: `依赖 ${dependency.from} → ${dependency.to} 引用了本次备份里不存在的对象（悬空引用）`,
        }
      }
      const mapKey = `${dependency.from}\u0000${dependency.to}`
      if (seenDependency.has(mapKey)) {
        continue
      }
      seenDependency.add(mapKey)
      dependencies.push({ from: dependency.from, to: dependency.to })
    }

    const createdAt = deps.now()
    const immediate = input.immediate === true
    let id: string
    try {
      id = await allocateId(createdAt, immediate)
    } catch (err) {
      return { ok: false, reason: 'write-failed', detail: describe(err) }
    }

    // 先清掉上一次中断留下的 .tmp（它们永远不会被当成有效备份，但会一直占地方）。
    try {
      await sweepTemporaries(immediate)
      if (immediate) {
        // Archive bodies published before the manifest are not committed. Under
        // the immediate-backup writer lock only, reap files from interrupted writes.
        for (const path of await deps.files.list(root)) {
          const match = /^b-immediate-\d+(?=\.(?:attachments\.)?zip$)/.exec(path.slice(root.length + 1))
          if (match !== null && !(await deps.files.exists(manifestPathOf(match[0])))) {
            await deps.files.remove(path)
          }
        }
      }
    } catch {
      // 清不掉不影响本次提交。
    }

    let deletedSessions: string[]
    try {
      deletedSessions = await collectDeletedSessions()
    } catch (err) {
      return { ok: false, reason: 'tombstone-unreadable', detail: `读不到删除墓碑：${describe(err)}（不折成空集）` }
    }

    const mainPath = mainPathOf(id)
    const attachmentsPath = attachments.length > 0 ? attachmentsPathOf(id) : null
    const manifestPath = manifestPathOf(id)

    let plainMain: Uint8Array
    let plainAttachments: Uint8Array | null = null
    let manifest: BackupManifest
    let manifestDocuments: ManifestDocument[] = []
    let manifestAttachments: ManifestAttachment[] = []
    let mainBytes: Uint8Array
    let attachmentsBytes: Uint8Array | null = null
    let manifestPlain: Uint8Array
    let manifestBytes: Uint8Array

    // ① 先按**明文**组装归档：清单记的条目长度与 sha256 是明文条目的，
    //    恢复时解密后再逐条核 —— 这样同一份内容换密钥重备，条目摘要不变。
    try {
      const docEntries: Record<string, Uint8Array> = {}
      for (const [index, doc] of documents.entries()) {
        const entry = `documents/${pad4(index)}.txt`
        const bytes = strToU8(doc.body)
        docEntries[entry] = bytes
        manifestDocuments.push({ id: doc.id, entry, bytes: bytes.length, sha256: await digest(bytes) })
      }
      plainMain = zipSync(docEntries)

      if (attachments.length > 0) {
        const attachmentEntries: Record<string, Uint8Array> = {}
        for (const [index, attachment] of attachments.entries()) {
          const entry = `attachments/${pad4(index)}.bin`
          const bytes = attachment.bytes.slice()
          attachmentEntries[entry] = bytes
          manifestAttachments.push({
            id: attachment.id,
            mime: attachment.mime,
            entry,
            bytes: bytes.length,
            sha256: await digest(bytes),
          })
        }
        plainAttachments = zipSync(attachmentEntries)
      }
    } catch (err) {
      return { ok: false, reason: 'checksum-failed', detail: `压缩 / 摘要失败：${describe(err)}` }
    }

    // ② 加密：**新写入默认加密**（注入了密钥就是密文）。加密失败 = fail-closed，一个字节都不落。
    try {
      mainBytes = await sealBytes(plainMain)
      if (plainAttachments !== null) {
        attachmentsBytes = await sealBytes(plainAttachments)
      }
    } catch (err) {
      return {
        ok: false,
        reason: 'crypto-unavailable',
        detail: `归档加密失败（未写任何字节）：${describe(err)}`,
      }
    }

    try {
      // 对象摘要表：documents / attachments 的 sha256 与依赖在这里各出现一次，
      // 顶层 `dependencies` 是同一批关系的汇总视图（两处必须一致，否则恢复侧会各读一份）。
      const dependsOnOf = (id: string): readonly string[] =>
        dependencies.filter((dependency) => dependency.from === id).map((dependency) => dependency.to).sort()
      const objects: ManifestObjectRef[] = [
        ...manifestDocuments.map((doc) => ({
          id: doc.id,
          kind: 'document' as const,
          entry: doc.entry,
          bytes: doc.bytes,
          sha256: doc.sha256,
          dependsOn: dependsOnOf(doc.id),
        })),
        ...manifestAttachments.map((attachment) => ({
          id: attachment.id,
          kind: 'attachment' as const,
          entry: attachment.entry,
          bytes: attachment.bytes,
          sha256: attachment.sha256,
          dependsOn: dependsOnOf(attachment.id),
        })),
      ]
      const totalBytes = objects.reduce((sum, object) => sum + object.bytes, 0)
      manifest = {
        formatVersion: MANIFEST_FORMAT_VERSION,
        schemaVersion: MANIFEST_SCHEMA_VERSION,
        backupId: id,
        id,
        parentBackupId: identity.parentBackupId,
        generation: identity.generation,
        scopeId: identity.scopeId,
        createdAt,
        snapshotRevision: identity.snapshotRevision,
        lastDurableSequence: identity.lastDurableSequence,
        recordCounts: {
          documents: manifestDocuments.length,
          attachments: manifestAttachments.length,
          bytes: totalBytes,
        },
        counts: { documents: manifestDocuments.length, attachments: manifestAttachments.length },
        objects,
        dependencies,
        // 清单是**提交动作本身**：它的字节只在门①（对象闭包）/ 门②（清单认证）/ 门③（读回校验）
        // 全部通过之后才原子落地（见下面的 commit 顺序）。任一门失败就走不到落地这一步，
        // 所以「读到一份 COMMITTED 清单」与「所有门都过了」是同一件事的两面 ——
        // 标签不是许愿，而是对已发生事实的陈述。
        commitState: 'COMMITTED',
        encryption: {
          algorithm: encrypted ? BACKUP_CIPHER_ALGO : 'none',
          keyVersion: encrypted ? keyRef!.keyVersion : null,
        },
        encrypted,
        crypto: encrypted
          ? { algo: BACKUP_CIPHER_ALGO, keyVersion: keyRef!.keyVersion, kdf: cryptoPort!.kdf }
          : null,
        deletedSessions,
        mainArchive: { path: mainPath, bytes: mainBytes.length, sha256: await digest(mainBytes) },
        attachmentsArchive:
          attachmentsBytes !== null && attachmentsPath !== null
            ? { path: attachmentsPath, bytes: attachmentsBytes.length, sha256: await digest(attachmentsBytes) }
            : null,
        documents: manifestDocuments,
        attachments: manifestAttachments,
      }
      manifestPlain = strToU8(JSON.stringify(manifest, null, 2))
      // 清单自己也过同一个 AEAD：GCM tag 就是「manifest 认证」。
      manifestBytes = await sealBytes(manifestPlain)
    } catch (err) {
      return { ok: false, reason: 'write-failed', detail: `清单组装 / 加密失败：${describe(err)}` }
    }

    // ── DS05：commit 前依次过门 ①②③（①②严格在写清单之前；③跨提交点，失败则撤回）
    const closure = await verifyObjectClosure(plainMain, plainAttachments, manifest)
    if (closure !== null) {
      return { ok: false, reason: 'verify-failed', detail: `全量对象闭包校验失败：${closure}（未写任何字节，无 COMMITTED 代次）` }
    }
    const authentication = await verifyManifestAuthentication(manifestBytes, manifestPlain, encrypted)
    if (authentication !== null) {
      return { ok: false, reason: 'verify-failed', detail: `${authentication}（未写任何字节，无 COMMITTED 代次）` }
    }

    try {
      // ③ 主归档 → 附件归档 → 状态（提示性）→ 读回校验归档 → **清单（最后一个，提交）**
      await commitFile(mainPath, mainBytes)
      if (attachmentsBytes !== null && attachmentsPath !== null) {
        await commitFile(attachmentsPath, attachmentsBytes)
      }
      if (!immediate) await writeStatus('create', id, createdAt)

      const mainCheck = await readBackAndCheck(mainPath, mainBytes, plainMain)
      if (!mainCheck.ok) {
        await rollbackArtifacts([mainPath, attachmentsPath])
        return { ok: false, reason: 'verify-failed', detail: `归档读回校验失败：${mainCheck.detail}（已撤回，无 COMMITTED 代次）` }
      }
      if (attachmentsBytes !== null && attachmentsPath !== null && plainAttachments !== null) {
        const attachmentsCheck = await readBackAndCheck(attachmentsPath, attachmentsBytes, plainAttachments)
        if (!attachmentsCheck.ok) {
          await rollbackArtifacts([mainPath, attachmentsPath])
          return {
            ok: false,
            reason: 'verify-failed',
            detail: `附件归档读回校验失败：${attachmentsCheck.detail}（已撤回，无 COMMITTED 代次）`,
          }
        }
      }

      // 清单一落地就是 COMMITTED：它之前所有门都已经过了。
      await commitFile(manifestPath, manifestBytes)
    } catch (err) {
      return { ok: false, reason: 'write-failed', detail: `写入备份失败：${describe(err)}` }
    }

    // 门③（清单侧）：读回 + 认证 + 重新解析。失败 ⇒ 撤回清单 ⇒ 回到「未提交」态。
    const manifestCheck = await readBackAndCheck(manifestPath, manifestBytes, manifestPlain)
    let manifestProblem: string | null = manifestCheck.ok ? null : manifestCheck.detail
    if (manifestCheck.ok) {
      const reparsed = parseManifest(strFromU8(manifestCheck.opened))
      if (!reparsed.ok) {
        manifestProblem = `读回的清单解析失败：${reparsed.detail}`
      } else if (reparsed.manifest.id !== manifest.id) {
        manifestProblem = `读回的清单 id ${reparsed.manifest.id} ≠ ${manifest.id}`
      }
    }
    if (manifestProblem !== null) {
      await rollbackArtifacts([manifestPath, mainPath, attachmentsPath])
      try {
        if (!immediate) await writeStatus('create-verify-failed', id, deps.now())
      } catch {
        // 状态写不出不影响「没有 COMMITTED 代次」这个结论。
      }
      return {
        ok: false,
        reason: 'verify-failed',
        detail: `清单读回校验失败：${manifestProblem}（已撤回清单，不产生 COMMITTED 代次）`,
      }
    }

    return {
      ok: true,
      id,
      encrypted,
      verifiedOnCreate: true,
      manifest,
      paths: { main: mainPath, attachments: attachmentsPath, manifest: manifestPath, status: statusPath },
    }
  }

  const listBackupSets = async (options?: {
    readonly verifyBytes?: boolean
    readonly onlyId?: string
  }): Promise<ListBackupSetsResult> => {
    const verifyBytes = options?.verifyBytes === true
    const onlyId = typeof options?.onlyId === 'string' && options.onlyId.trim() !== '' ? options.onlyId.trim() : undefined
    let paths: string[]
    try {
      paths = await listManifestPaths()
    } catch (err) {
      return { ok: false, sets: [], rejected: [], detail: describe(err) }
    }
    const sets: BackupSetSummary[] = []
    const rejected: RejectedManifest[] = []
    for (const path of paths) {
      if (onlyId !== undefined) {
        const fileName = path.slice(path.lastIndexOf('/') + 1)
        if (fileName !== `${onlyId}.manifest.json`) {
          continue
        }
      }
      const read = await readManifest(path)
      if (!read.ok) {
        rejected.push({ path, detail: read.detail })
        continue
      }
      const manifest = read.manifest
      if (onlyId !== undefined && manifest.id !== onlyId) {
        continue
      }
      const problems: string[] = []
      let bytes = 0
      const archives: (ManifestArchive | null)[] = [manifest.mainArchive, manifest.attachmentsArchive]
      for (const archive of archives) {
        if (!archive) {
          continue
        }
        let present = false
        try {
          present = await deps.files.exists(archive.path)
        } catch (err) {
          problems.push(`${archive.path} 无法确认：${describe(err)}`)
          continue
        }
        if (!present) {
          problems.push(`缺少归档：${archive.path}`)
          continue
        }
        if (verifyBytes) {
          // 优先走原生后台线程 `nativeArchive.hashFile`，其次流式 `files.hashFile`（O(1) 256 KiB 内存），最后回落 `readBytes`。
          try {
            const hashFn =
              typeof deps.nativeArchive?.hashFile === 'function'
                ? deps.nativeArchive.hashFile.bind(deps.nativeArchive)
                : typeof deps.files.hashFile === 'function'
                  ? deps.files.hashFile.bind(deps.files)
                  : null
            if (hashFn !== null) {
              const actual = await hashFn(archive.path)
              if (actual.byteLength !== archive.bytes) {
                problems.push(`${archive.path} 字节数 ${actual.byteLength} ≠ 清单 ${archive.bytes}`)
              } else if (actual.sha256.toLowerCase() !== archive.sha256) {
                problems.push(`${archive.path} sha256 与清单不符`)
              }
            } else {
              const content = await deps.files.readBytes(archive.path)
              if (content.length !== archive.bytes) {
                problems.push(`${archive.path} 字节数 ${content.length} ≠ 清单 ${archive.bytes}`)
              } else if ((await digest(content)) !== archive.sha256) {
                problems.push(`${archive.path} sha256 与清单不符`)
              }
            }
          } catch (err) {
            problems.push(`${archive.path} 读不出来：${describe(err)}`)
          }
        }
        bytes += archive.bytes
      }
      sets.push({
        id: manifest.id,
        scopeId: manifest.scopeId,
        createdAt: manifest.createdAt,
        manifestPath: path,
        encrypted: manifest.encrypted,
        documents: manifest.counts.documents,
        documentIds: manifest.documents.map((doc) => doc.id),
        attachments: manifest.counts.attachments,
        bytes,
        complete: problems.length === 0,
        problems,
      })
    }
    sets.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
    return { ok: true, sets, rejected }
  }

  const readArchiveLegacy = async (
    archive: ManifestArchive
  ): Promise<
    | { ok: true; entries: Record<string, Uint8Array> }
    | { ok: false; reason: 'missing-archive' | 'checksum-mismatch' | 'auth-failed'; detail: string }
  > => {
    let bytes: Uint8Array
    try {
      bytes = await deps.files.readBytes(archive.path)
    } catch (err) {
      return { ok: false, reason: isNotFound(err) ? 'missing-archive' : 'checksum-mismatch', detail: describe(err) }
    }
    if (bytes.length !== archive.bytes) {
      return {
        ok: false,
        reason: 'checksum-mismatch',
        detail: `${archive.path} 字节数 ${bytes.length} ≠ 清单 ${archive.bytes}`,
      }
    }
    if ((await digest(bytes)) !== archive.sha256) {
      return { ok: false, reason: 'checksum-mismatch', detail: `${archive.path} sha256 与清单不符` }
    }
    // 认证在解压之前：先过 GCM tag（错密钥 / 篡改在这里就失败关闭，不给任何明文片段）。
    let plain: Uint8Array
    try {
      plain = await openBytes(bytes)
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof BackupCryptoError && err.kind === 'unsupported-version' ? 'checksum-mismatch' : 'auth-failed',
        detail: `${archive.path} 认证失败：${describe(err)}`,
      }
    }
    try {
      return { ok: true, entries: unzipSync(plain) }
    } catch (err) {
      return { ok: false, reason: 'checksum-mismatch', detail: `解压失败：${describe(err)}` }
    }
  }

  const readArchive = async (
    archive: ManifestArchive,
  ): Promise<
    | { ok: true; entries: Record<string, Uint8Array> }
    | { ok: false; reason: 'missing-archive' | 'checksum-mismatch' | 'auth-failed'; detail: string }
  > => {
    if (typeof deps.files.openReader === 'function') {
      const streamed = await streamReadArchive(archive, { kind: 'collect-all' })
      if (!streamed.ok) return streamed
      return { ok: true, entries: streamed.entries ?? {} }
    }
    return readArchiveLegacy(archive)
  }

  const verifyBackupSet = async (id: string): Promise<VerifyBackupSetResult> => {
    if (!isNonEmptyString(id)) {
      return { ok: false, reason: 'not-found', detail: '备份 id 为空' }
    }
    const manifestPath = manifestPathOf(id)
    const read = await readManifest(manifestPath)
    if (!read.ok) {
      const missing = !(await deps.files.exists(manifestPath).catch(() => false))
      return { ok: false, reason: missing ? 'not-found' : 'corrupt-manifest', detail: read.detail }
    }
    const manifest = read.manifest
    const blocked = await blockedSessions(manifest)
    if (!blocked.ok) {
      return { ok: false, reason: 'tombstone-unreadable', detail: blocked.detail }
    }
    if (blocked.ids.length > 0) {
      return {
        ok: false,
        reason: 'tombstone-blocked',
        detail: `拒绝复活已永久删除的会话（DS07）：${blocked.ids.join(', ')}`,
      }
    }
    if (deps.nativeArchive !== undefined || typeof deps.files.openReader === 'function') {
      const mainExpected = new Map(manifest.documents.map((doc) => [doc.entry, { bytes: doc.bytes, sha256: doc.sha256 }]))
      const mainRes = await verifyArchiveStream(manifest.mainArchive, mainExpected, '主归档', manifest.crypto)
      if (!mainRes.ok) return mainRes
      if (manifest.attachmentsArchive !== null) {
        const attachExpected = new Map(
          manifest.attachments.map((item) => [item.entry, { bytes: item.bytes, sha256: item.sha256 }]),
        )
        const attachRes = await verifyArchiveStream(
          manifest.attachmentsArchive,
          attachExpected,
          '附件归档',
          manifest.crypto,
        )
        if (!attachRes.ok) return attachRes
      }
      return { ok: true, id: manifest.id, createdAt: manifest.createdAt }
    }
    const fallback = await restoreFromSet(id)
    return fallback.ok
      ? { ok: true, id: fallback.id, createdAt: fallback.createdAt }
      : { ok: false, reason: fallback.reason, detail: fallback.detail }
  }

  const readDocumentFromSet = async (id: string, docId: string): Promise<ReadDocumentFromSetResult> => {
    if (!isNonEmptyString(id) || !isNonEmptyString(docId)) {
      return { ok: false, reason: 'not-found', detail: '备份 id 或文档 id 为空' }
    }
    const manifestPath = manifestPathOf(id)
    const read = await readManifest(manifestPath)
    if (!read.ok) {
      const missing = !(await deps.files.exists(manifestPath).catch(() => false))
      return { ok: false, reason: missing ? 'not-found' : 'corrupt-manifest', detail: read.detail }
    }
    const manifest = read.manifest
    const blocked = await blockedSessions(manifest)
    if (!blocked.ok) {
      return { ok: false, reason: 'tombstone-unreadable', detail: blocked.detail }
    }
    if (blocked.ids.length > 0) {
      return {
        ok: false,
        reason: 'tombstone-blocked',
        detail: `拒绝复活已永久删除的会话（DS07）：${blocked.ids.join(', ')}`,
      }
    }
    const target = manifest.documents.find((doc) => doc.id === docId)
    if (target === undefined) {
      return { ok: false, reason: 'not-found', detail: `清单中不存在文档 ${docId}` }
    }
    let entryBytes: Uint8Array | null
    if (typeof deps.files.openReader === 'function') {
      const streamed = await streamReadArchive(manifest.mainArchive, {
        kind: 'single-entry',
        targetEntry: target.entry,
      })
      if (!streamed.ok) return streamed
      entryBytes = streamed.single ?? null
    } else {
      const legacy = await readArchiveLegacy(manifest.mainArchive)
      if (!legacy.ok) return legacy
      entryBytes = legacy.entries[target.entry] ?? null
    }
    if (entryBytes === null) {
      return { ok: false, reason: 'checksum-mismatch', detail: `主归档里没有 ${target.entry}` }
    }
    if (entryBytes.length !== target.bytes || (await digest(entryBytes)) !== target.sha256) {
      return { ok: false, reason: 'checksum-mismatch', detail: `条目 ${target.entry} 与清单不符` }
    }
    return { ok: true, id: manifest.id, createdAt: manifest.createdAt, body: strFromU8(entryBytes) }
  }

  const restoreFromSet = async (id: string): Promise<RestoreFromSetResult> => {
    if (!isNonEmptyString(id)) {
      return { ok: false, reason: 'not-found', detail: '备份 id 为空' }
    }
    const manifestPath = manifestPathOf(id)
    const read = await readManifest(manifestPath)
    if (!read.ok) {
      const missing = !(await deps.files.exists(manifestPath).catch(() => false))
      return {
        ok: false,
        reason: missing ? 'not-found' : 'corrupt-manifest',
        detail: read.detail,
      }
    }
    const manifest = read.manifest

    // DS07 / B12：墓碑先行 —— 已永久删除的会话绝不允许被旧备份复活。
    // 整次拒绝而不是「跳过那几条」：跳过等于静默丢，用户看到的是「恢复成功但会话少了」。
    const blocked = await blockedSessions(manifest)
    if (!blocked.ok) {
      return { ok: false, reason: 'tombstone-unreadable', detail: blocked.detail }
    }
    if (blocked.ids.length > 0) {
      return {
        ok: false,
        reason: 'tombstone-blocked',
        detail: `拒绝复活已永久删除的会话（DS07）：${blocked.ids.join(', ')}`,
      }
    }

    const main = await readArchive(manifest.mainArchive)
    if (!main.ok) {
      return { ok: false, reason: main.reason, detail: main.detail }
    }
    let attachmentEntries: Record<string, Uint8Array> = {}
    if (manifest.attachmentsArchive) {
      const attachments = await readArchive(manifest.attachmentsArchive)
      if (!attachments.ok) {
        return { ok: false, reason: attachments.reason, detail: attachments.detail }
      }
      attachmentEntries = attachments.entries
    }

    const documents: { id: string; body: string }[] = []
    for (const doc of manifest.documents) {
      const entry = main.entries[doc.entry]
      if (!entry) {
        return { ok: false, reason: 'checksum-mismatch', detail: `主归档里没有 ${doc.entry}` }
      }
      if (entry.length !== doc.bytes || (await digest(entry)) !== doc.sha256) {
        return { ok: false, reason: 'checksum-mismatch', detail: `条目 ${doc.entry} 与清单不符` }
      }
      documents.push({ id: doc.id, body: strFromU8(entry) })
    }

    const attachments: { id: string; mime: string; bytes: Uint8Array }[] = []
    for (const item of manifest.attachments) {
      const entry = attachmentEntries[item.entry]
      if (!entry) {
        return { ok: false, reason: 'checksum-mismatch', detail: `附件归档里没有 ${item.entry}` }
      }
      if (entry.length !== item.bytes || (await digest(entry)) !== item.sha256) {
        return { ok: false, reason: 'checksum-mismatch', detail: `条目 ${item.entry} 与清单不符` }
      }
      attachments.push({ id: item.id, mime: item.mime, bytes: entry.slice() })
    }

    return { ok: true, id: manifest.id, createdAt: manifest.createdAt, documents, attachments }
  }

  const pruneByRetention = async (input: PruneRetentionInput): Promise<PruneResult> => {
    const protect = new Set((input?.protectIds ?? []).filter(isNonEmptyString))
    const removed: string[] = []
    const skippedProtected: string[] = []
    const notFound: string[] = []
    const failed: { id: string; detail: string }[] = []
    for (const id of input?.remove ?? []) {
      if (!isNonEmptyString(id)) {
        continue
      }
      if (protect.has(id)) {
        // 防御性再挡一次：删掉本次恢复目标，等于把用户下一次恢复的入口删掉（#1005）。
        skippedProtected.push(id)
        continue
      }
      const immediate = /^b-immediate-\d+$/.test(id)
      // Once superseded by a verified generation, withdraw the receipt first. An
      // interruption leaves uncommitted bodies that the next immediate run reaps.
      const targets = immediate
        ? [manifestPathOf(id), mainPathOf(id), attachmentsPathOf(id)]
        : [mainPathOf(id), attachmentsPathOf(id), manifestPathOf(id)]
      let present = 0
      let failure: string | null = null
      for (const target of targets) {
        try {
          if (await deps.files.exists(target)) {
            present += 1
            await deps.files.remove(target)
          }
        } catch (err) {
          failure = `${target}: ${describe(err)}`
          if (immediate) break
        }
      }
      if (failure) {
        failed.push({ id, detail: failure })
      } else if (present === 0) {
        notFound.push(id)
      } else {
        // 清单最后写，也最后删：只要清单还在，这份备份就还是「有效」的。
        removed.push(id)
      }
    }
    try {
      if (input.remove.some((id) => !/^b-immediate-\d+$/.test(id))) {
        await writeStatus('prune', null, deps.now())
      }
    } catch {
      // 状态文件写不出不影响已经删掉的结论。
    }
    return { removed, skippedProtected, notFound, failed }
  }

  const sweepTemporaries = async (immediate = false): Promise<number> => {
    let all: string[]
    try {
      all = await deps.files.list(root)
    } catch {
      return 0
    }
    let removed = 0
    for (const path of all) {
      if (
        !path.endsWith('.tmp') ||
        path.startsWith(`${root}/b-immediate-`) !== immediate ||
        temporaryOperations.has(path) ||
        activeStreamingTempPaths.has(path)
      ) {
        continue
      }
      try {
        await runTemporaryOperation(path, () => deps.files.remove(path))
        removed += 1
      } catch {
        // 删不掉就留给下一次。
      }
    }
    return removed
  }

  const readStatus = async (): Promise<BackupStatus | null> => {
    let bytes: Uint8Array
    try {
      bytes = await deps.files.readBytes(statusPath)
    } catch {
      return null
    }
    try {
      const parsed: unknown = JSON.parse(strFromU8(bytes))
      return isPlainObject(parsed) ? (parsed as unknown as BackupStatus) : null
    } catch {
      return null
    }
  }

  return {
    createBackupSet,
    listBackupSets,
    restoreFromSet,
    verifyBackupSet,
    readDocumentFromSet,
    pruneByRetention,
    sweepTemporaries,
    readStatus,
  }
}

// ───────────────────────────────────────────────────────── 清单解析

/**
 * 清单解析与**结构校验**：字段缺一个就不算有效备份。
 * 故意不用 `as` 硬转 —— 一份被截断的清单（半截 JSON 或少了 `documents`）必须走 `ok: false`，
 * 而不是带着 `undefined` 往下走、最后在恢复时崩掉。
 *
 * 向后兼容口径（明文历史格式）：`encrypted` / `crypto` / `deletedSessions` 是加性字段，
 * 旧清单里没有它们 —— `encrypted` 缺省按 `false`、`crypto` 缺省按 `null`、`deletedSessions` 缺省按空数组。
 * 反过来，`encrypted: true` 却没有合法的 `crypto` 登记 ⇒ 拒绝（不能拿一份说不清自己怎么加密的清单去恢复）。
 */
export const parseManifest = (
  text: string
): { ok: true; manifest: BackupManifest } | { ok: false; detail: string } => {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (err) {
    return { ok: false, detail: `清单不是合法 JSON：${describe(err)}` }
  }
  if (!isPlainObject(raw)) {
    return { ok: false, detail: '清单不是一个对象' }
  }
  if (raw.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    return { ok: false, detail: `清单版本不支持：${String(raw.schemaVersion)}` }
  }
  if (!isNonEmptyString(raw.id) || typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt)) {
    return { ok: false, detail: '清单缺少 id / createdAt' }
  }
  if (raw.encrypted !== undefined && typeof raw.encrypted !== 'boolean') {
    return { ok: false, detail: '清单的 encrypted 字段不是布尔值' }
  }
  const encrypted = raw.encrypted === true
  if (encrypted && !isManifestCrypto(raw.crypto)) {
    return { ok: false, detail: '清单声称已加密，但缺少合法的 crypto 登记（algo / keyVersion / kdf）' }
  }
  if (!encrypted && raw.crypto !== undefined && raw.crypto !== null) {
    return { ok: false, detail: '清单未加密却带 crypto 登记（形态自相矛盾）' }
  }
  const crypto: ManifestCrypto | null = encrypted ? (raw.crypto as ManifestCrypto) : null
  if (raw.deletedSessions !== undefined) {
    if (!Array.isArray(raw.deletedSessions) || raw.deletedSessions.some((item) => !isNonEmptyString(item))) {
      return { ok: false, detail: '清单的 deletedSessions 必须是非空字符串数组' }
    }
  }
  const deletedSessions: string[] = Array.isArray(raw.deletedSessions) ? [...(raw.deletedSessions as string[])] : []
  if (!isArchiveRef(raw.mainArchive)) {
    return { ok: false, detail: '清单缺少主归档信息' }
  }
  if (raw.attachmentsArchive !== null && !isArchiveRef(raw.attachmentsArchive)) {
    return { ok: false, detail: '清单的附件归档信息不合法' }
  }
  if (!Array.isArray(raw.documents) || !Array.isArray(raw.attachments) || !isPlainObject(raw.counts)) {
    return { ok: false, detail: '清单缺少 documents / attachments / counts' }
  }
  const documents: ManifestDocument[] = []
  for (const item of raw.documents) {
    if (
      !isPlainObject(item) ||
      !isNonEmptyString(item.id) ||
      !isNonEmptyString(item.entry) ||
      !isNonNegInt(item.bytes) ||
      !isNonEmptyString(item.sha256)
    ) {
      return { ok: false, detail: '清单里的文档条目不合法' }
    }
    documents.push({ id: item.id, entry: item.entry, bytes: item.bytes, sha256: item.sha256 })
  }
  const attachments: ManifestAttachment[] = []
  for (const item of raw.attachments) {
    if (
      !isPlainObject(item) ||
      !isNonEmptyString(item.id) ||
      !isNonEmptyString(item.mime) ||
      !isNonEmptyString(item.entry) ||
      !isNonNegInt(item.bytes) ||
      !isNonEmptyString(item.sha256)
    ) {
      return { ok: false, detail: '清单里的附件条目不合法（MIME 是必填项）' }
    }
    attachments.push({
      id: item.id,
      mime: item.mime,
      entry: item.entry,
      bytes: item.bytes,
      sha256: item.sha256,
    })
  }
  if (raw.counts.documents !== documents.length || raw.counts.attachments !== attachments.length) {
    return { ok: false, detail: '清单里的计数与实际条目数不符' }
  }
  if (documents.length === 0 && attachments.length === 0) {
    return { ok: false, detail: '清单里什么都没有（空备份不算有效备份）' }
  }
  // ── S07 新增字段 ─────────────────────────────────────────────────────────────
  // 兼容口径与老字段一致：**旧清单里没有这些字段**时按「当时那套语义」读（结构版本 1、无父代、
  // 第 1 代、设备全局、修订 0、未覆盖任何写入、COMMITTED），但**只要写了就必须合法**：
  // 半截 / 自相矛盾的新字段一律拒单，绝不带着 `undefined` 往下走。
  if (raw.formatVersion !== undefined && raw.formatVersion !== MANIFEST_FORMAT_VERSION) {
    return { ok: false, detail: `清单结构版本不支持：${String(raw.formatVersion)}（只认 ${MANIFEST_FORMAT_VERSION}）` }
  }
  const formatVersion = MANIFEST_FORMAT_VERSION
  if (raw.backupId !== undefined && raw.backupId !== raw.id) {
    return { ok: false, detail: `清单的 backupId（${String(raw.backupId)}）与 id（${String(raw.id)}）不一致` }
  }
  const backupId = raw.id
  const parentBackupId = raw.parentBackupId === undefined ? null : raw.parentBackupId
  if (parentBackupId !== null && !isNonEmptyString(parentBackupId)) {
    return { ok: false, detail: '清单的 parentBackupId 必须是 null 或非空字符串' }
  }
  const generation = raw.generation === undefined ? 1 : raw.generation
  if (!isNonNegInt(generation) || generation < 1) {
    return { ok: false, detail: `清单的 generation 必须是 >= 1 的整数（收到 ${String(raw.generation)}）` }
  }
  const scopeId = raw.scopeId === undefined ? DEFAULT_SCOPE_ID : raw.scopeId
  if (!isNonEmptyString(scopeId)) {
    return { ok: false, detail: '清单的 scopeId 必须是非空字符串' }
  }
  const snapshotRevision = raw.snapshotRevision === undefined ? 0 : raw.snapshotRevision
  if (!isNonNegInt(snapshotRevision)) {
    return { ok: false, detail: `清单的 snapshotRevision 必须是 >= 0 的整数（收到 ${String(raw.snapshotRevision)}）` }
  }
  const lastDurableSequence = raw.lastDurableSequence === undefined ? null : raw.lastDurableSequence
  if (lastDurableSequence !== null && (!isNonNegInt(lastDurableSequence) || lastDurableSequence < 1)) {
    return { ok: false, detail: '清单的 lastDurableSequence 必须是 null 或 >= 1 的整数' }
  }
  // 提交状态：读到的清单必须是 COMMITTED。写了 STAGING（或任何别的值）= 半成品，
  // 「文件在」不算完成 —— 这正是不能用「ZIP 存在」宣称备份完成的机械实现。
  const commitState: ManifestCommitState = raw.commitState === undefined ? 'COMMITTED' : (raw.commitState as ManifestCommitState)
  if (commitState !== 'COMMITTED') {
    return { ok: false, detail: `清单还没提交（commitState=${String(raw.commitState)}）：半成品不许当有效备份` }
  }
  const knownObjectIds = new Set<string>([...documents.map((doc) => doc.id), ...attachments.map((item) => item.id)])
  const dependencies: ManifestDependency[] = []
  if (raw.dependencies !== undefined) {
    if (!Array.isArray(raw.dependencies)) {
      return { ok: false, detail: '清单的 dependencies 必须是数组' }
    }
    for (const item of raw.dependencies) {
      if (!isPlainObject(item) || !isNonEmptyString(item.from) || !isNonEmptyString(item.to)) {
        return { ok: false, detail: '清单里的依赖条目必须是 { from, to } 非空字符串' }
      }
      if (!knownObjectIds.has(item.from) || !knownObjectIds.has(item.to)) {
        return { ok: false, detail: `清单里的依赖 ${item.from} → ${item.to} 指向清单外的对象（悬空引用）` }
      }
      dependencies.push({ from: item.from, to: item.to })
    }
  }
  const dependsOnOf = (id: string): readonly string[] =>
    dependencies.filter((dependency) => dependency.from === id).map((dependency) => dependency.to).sort()
  const derivedObjects: ManifestObjectRef[] = [
    ...documents.map((doc) => ({
      id: doc.id,
      kind: 'document' as const,
      entry: doc.entry,
      bytes: doc.bytes,
      sha256: doc.sha256,
      dependsOn: dependsOnOf(doc.id),
    })),
    ...attachments.map((item) => ({
      id: item.id,
      kind: 'attachment' as const,
      entry: item.entry,
      bytes: item.bytes,
      sha256: item.sha256,
      dependsOn: dependsOnOf(item.id),
    })),
  ]
  const derivedBytes = derivedObjects.reduce((sum, object) => sum + object.bytes, 0)
  if (raw.objects !== undefined) {
    if (!Array.isArray(raw.objects) || raw.objects.length !== derivedObjects.length) {
      return { ok: false, detail: '清单的 objects 表与 documents / attachments 条目数不一致' }
    }
    const declared = new Map<string, Record<string, unknown>>()
    for (const item of raw.objects) {
      if (!isPlainObject(item) || !isNonEmptyString(item.id) || !isNonEmptyString(item.sha256)) {
        return { ok: false, detail: '清单 objects 表里的条目缺少 id / sha256' }
      }
      declared.set(item.id, item)
    }
    for (const object of derivedObjects) {
      const entry = declared.get(object.id)
      if (entry === undefined) {
        return { ok: false, detail: `清单 objects 表缺对象 ${object.id}` }
      }
      if (entry.sha256 !== object.sha256 || entry.bytes !== object.bytes || entry.entry !== object.entry) {
        return { ok: false, detail: `清单 objects 表里 ${object.id} 的摘要/长度/条目名与 documents 或 attachments 不一致` }
      }
      const declaredDeps = Array.isArray(entry.dependsOn) ? [...(entry.dependsOn as unknown[])].map(String).sort() : []
      if (declaredDeps.join('\u0000') !== object.dependsOn.join('\u0000')) {
        return { ok: false, detail: `清单 objects 表里 ${object.id} 的依赖与顶层 dependencies 不一致` }
      }
    }
  }
  const recordCounts = { documents: documents.length, attachments: attachments.length, bytes: derivedBytes }
  if (raw.recordCounts !== undefined) {
    if (!isPlainObject(raw.recordCounts)) {
      return { ok: false, detail: '清单的 recordCounts 必须是对象' }
    }
    const declared = raw.recordCounts as Record<string, unknown>
    if (
      declared.documents !== recordCounts.documents ||
      declared.attachments !== recordCounts.attachments ||
      declared.bytes !== recordCounts.bytes
    ) {
      return { ok: false, detail: '清单的 recordCounts 与实际条目数 / 总字节数不符' }
    }
  }
  const encryption =
    raw.encryption === undefined
      ? { algorithm: encrypted ? BACKUP_CIPHER_ALGO : 'none', keyVersion: encrypted ? (crypto as ManifestCrypto).keyVersion : null }
      : raw.encryption
  if (
    !isPlainObject(encryption) ||
    !isNonEmptyString((encryption as Record<string, unknown>).algorithm) ||
    ((encryption as Record<string, unknown>).keyVersion !== null &&
      !isNonNegInt((encryption as Record<string, unknown>).keyVersion))
  ) {
    return { ok: false, detail: '清单的 encryption 必须是 { algorithm, keyVersion }（keyVersion 可为 null）' }
  }
  const manifest: BackupManifest = {
    formatVersion,
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    backupId,
    id: raw.id,
    parentBackupId,
    generation,
    scopeId,
    createdAt: raw.createdAt,
    snapshotRevision,
    lastDurableSequence,
    recordCounts,
    counts: { documents: recordCounts.documents, attachments: recordCounts.attachments },
    objects: derivedObjects,
    dependencies,
    commitState,
    encryption: {
      algorithm: (encryption as { algorithm: string }).algorithm,
      keyVersion: (encryption as { keyVersion: number | null }).keyVersion,
    },
    encrypted,
    crypto,
    deletedSessions,
    mainArchive: raw.mainArchive,
    attachmentsArchive: (raw.attachmentsArchive as ManifestArchive | null) ?? null,
    documents,
    attachments,
  }
  return { ok: true, manifest }
}
