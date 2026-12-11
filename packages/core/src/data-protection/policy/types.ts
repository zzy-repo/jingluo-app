/**
 * 阶段 DP / DP-1：破坏性操作前的一致性快照——类型与端口（纯逻辑，零 UI、零 db.js 依赖）。
 *
 * 设计依据：jingluo-refactor-v1.3 09 §5.3（L5 变更前保护）、§5.5（manifest 字段与端口草案）、10 的 DS02/DS05。
 * 本模块只定义“快照长什么样、怎么对账、对账失败怎么拦”；快照存哪里（端口实现）由调用方注入。
 *
 * 不做的事（见 refactor-deliverables/evidence/dp-1-report.md）：
 *   - manifest 认证（签名/加密）：`manifestSha256` 只是完整性自检，攻击者可重算，**不是认证**；
 *   - 恢复（RecoveryPort）、升级前快照、备份密钥；
 *   - 任何 class S 数据（token、API Key）都不得进入快照对象。
 */

/** 十六进制小写 SHA-256 摘要的计算函数；可注入，便于测试与不同运行时。 */
export type HashFn = (data: Uint8Array) => Promise<string>

export const SNAPSHOT_FORMAT_VERSION = 1

/**
 * 本切片守护的破坏性操作（覆盖导入、清空历史、覆盖型增量导入 D4、恢复前回滚点）。
 *
 * P3-i 补上 `'pre-restore'`：P3-f 的恢复链路第 2 阶段（`restoreSnapshot` 的 guard）与 T4 链路 3
 * 一直用这个操作名留回滚点，但它此前不在联合类型里 —— 生产代码真要接恢复入口时会被类型拦住，
 * 只能写成 `as unknown as DestructiveOperation` 之类的谎话。现在它是合法成员。
 */
export type DestructiveOperation =
  | 'import-overwrite'
  | 'clear-history'
  | 'import-merge'
  | 'pre-restore'

/**
 * 旧代记录的 `operation` 回落值（P3-i）。
 *
 * DP-2 时期的 guard 只写 `state` / `generation` / `manifest`，**没有** `operation` 字段；
 * 那时列表页把这些点显示成 `unknown` —— 用户看到的是「未知的东西」，而不是「这是一代守卫点」。
 * 换成这个可读值：不伪造具体操作名（那时确实没记，编一个就是撒谎），但说明它是什么。
 */
export const SNAPSHOT_OPERATION_UNLABELED = 'guard-snapshot'

/**
 * 代记录的 `operation` → 展示值（回落口径，不是 UI 文案）。
 * 缺字段 / 空串 / 非字符串 / 旧版写下的字面量 `'unknown'` 一律回落成 `SNAPSHOT_OPERATION_UNLABELED`，
 * 保证「旧记录不再显示 unknown」。纯函数、无 IO。
 */
export const snapshotOperationLabel = (operation: unknown): string => {
  if (typeof operation === 'string') {
    const trimmed = operation.trim()
    if (trimmed !== '' && trimmed !== 'unknown') {
      return trimmed
    }
  }
  return SNAPSHOT_OPERATION_UNLABELED
}

export type SnapshotObjectKind = 'session' | 'file' | 'asset'

/** 对象 id 形如 `session:<id>` / `file:<id>` / `asset:<key>`。 */
export type SnapshotObjectEntry = {
  id: string
  kind: SnapshotObjectKind
  byteLength: number
  /** 小写十六进制 SHA-256，64 位。 */
  sha256: string
  /** 依赖的对象 id（session 依赖它引用的 file）；用于关联完整性对账。 */
  dependsOn: readonly string[]
}

export type RecordCounts = {
  sessions: number
  messages: number
  files: number
  assets: number
  /** D6/F1：会话引用但本地不存在的附件数（= missingObjects.length）；旧 manifest 无此字段，按 0 处理。 */
  missingFiles?: number
}

/** D6/F1：capture 时就不存在的被引用附件（导入时「缺图只显示文件名」是合法状态），显式登记而不是拦截。 */
export type SnapshotMissingEntry = {
  /** 形如 `file:<id>`；只允许 file 类型。 */
  id: string
  /** 引用它的会话对象 id（`session:<id>`），升序。 */
  referencedBy: readonly string[]
}

/** 现场计数（readLiveCounts 的返回）；missingFiles 缺省表示调用方不提供该项对账。 */
export type LiveCounts = { sessions: number; files: number; assets: number; missingFiles?: number }

export type SnapshotVerificationState = 'unverified' | 'verified' | 'failed'

export type SnapshotManifest = {
  formatVersion: number
  /** 被快照数据的存储结构版本（IDB DB_VERSION，当前 12）。 */
  schemaVersion: number
  backupId: string
  parentBackupId: string | null
  generation: number
  /** 旧客户端没有账号概念，数据是设备全局的；由调用方显式给出，不得默认为某个账号。 */
  scopeId: string
  sourceAppVersion: string
  createdAt: number
  snapshotRevision: number
  lastDurableSequence: number | null
  recordCounts: RecordCounts
  objects: readonly SnapshotObjectEntry[]
  /** D6/F1：显式 missing 条目；旧 manifest 无此字段按空处理。 */
  missingObjects?: readonly SnapshotMissingEntry[]
  encryption: { algorithm: string; keyVersion: string | null }
  /** 端口写入的声明值；`verifySnapshot` 从不信任它，一律重新对账。 */
  verification: { state: SnapshotVerificationState }
  /** 对其余全部字段的 canonical 序列化求的摘要。仅防意外损坏，不防恶意篡改。 */
  manifestSha256: string
}

export type SnapshotRequest = {
  operation: DestructiveOperation
}

/**
 * 快照端口。实现负责：把当前数据一致地写入“暂存代”（capture），
 * 按对象读回（readObject）供独立对账，通过后提交（commit），失败时丢弃整代（discard）。
 * 未 commit 的代不得被任何恢复路径当作可用快照。
 */
export interface SnapshotPort {
  capture(request: SnapshotRequest): Promise<SnapshotManifest>
  /** D6/F5：从存储读回已落盘的 manifest（commit 前再校验）；读不到返回 undefined。 */
  readManifest(backupId: string): Promise<SnapshotManifest | undefined>
  /** 读回已写入暂存代的对象字节；对象不存在返回 undefined（对账按“损坏”处理，不是成功）。 */
  readObject(backupId: string, objectId: string): Promise<Uint8Array | undefined>
  commit(backupId: string): Promise<void>
  discard(backupId: string): Promise<void>
}

export type SnapshotLimits = {
  maxObjects: number
  maxObjectBytes: number
  maxTotalBytes: number
}

export const DEFAULT_SNAPSHOT_LIMITS: SnapshotLimits = {
  maxObjects: 100_000,
  maxObjectBytes: 256 * 1024 * 1024,
  maxTotalBytes: 2 * 1024 * 1024 * 1024,
}

export type VerifyFailureCode =
  | 'manifest-shape'
  | 'format-version'
  | 'manifest-digest'
  | 'encryption-unsupported'
  | 'limit-objects'
  | 'limit-object-bytes'
  | 'limit-total-bytes'
  | 'object-id-invalid'
  | 'object-duplicate'
  | 'object-missing'
  | 'object-read-error'
  | 'length-mismatch'
  | 'hash-error'
  | 'hash-mismatch'
  | 'dangling-reference'
  | 'count-mismatch'
  | 'live-mismatch'
  | 'missing-invalid'
  | 'manifest-unreadable'
  | 'manifest-divergent'

export type VerifyFailure = {
  code: VerifyFailureCode
  /** 不含任何正文内容，只放对象 id / 数字，可以安全进日志。 */
  detail: string
}

export type VerifyResult = {
  ok: boolean
  failures: readonly VerifyFailure[]
  checkedObjects: number
}

export type VerifyOptions = {
  hash: HashFn
  limits?: Partial<SnapshotLimits>
  /** 快照之后立即读到的现场计数；提供的字段必须与 manifest 一致，否则说明捕获期间数据变了。 */
  expectedLive?: Partial<RecordCounts>
  /**
   * canonical 序列化端口（Phase 4 注入点）。
   *
   * manifest 摘要必须按 canonical 字节算，而 canonical 序列化原本住在
   * `services/chat/protection/canonical.ts`（应用层文件，core 不得反向依赖）。
   * 所以这里**不内置实现**，由装配方注入（app 侧门面注入 `canonicalBytes`）。
   * 宁可调用方漏传时报错，也不在这里复制第二份序列化规则。
   */
  canonicalize: (value: unknown) => Uint8Array
}

/** 密封代次的算法名（与 `snapshotCrypto.ts` 同值；p4d 用例做等值断言，防止两边漂移）。 */
export const SNAPSHOT_SEALED_ALGORITHM = 'AES-256-GCM'

/**
 * `manifest.encryption.algorithm` 的合法集合：明文 `none` 与密封 `AES-256-GCM`。
 * 与 `snapshotCrypto.SNAPSHOT_ENCRYPTION_ALGORITHMS` 同值（同上：p4d 用例断言等值）。
 */
export const SNAPSHOT_ENCRYPTION_ALGORITHMS: readonly string[] = ['none', SNAPSHOT_SEALED_ALGORITHM]

/**
 * 快照库里一代的展示视图（`restoreList.ts` 的口径）。
 *
 * 只有 `restoreSafeMode` 需要它（判断「有没有一代可恢复的已提交快照」），所以按纯结构复制过来 ——
 * 原定义在 `services/chat/protection/restoreTypes.ts`，那里还带着恢复端口，整份搬进来会把 IO 拖进 core。
 */
export type SnapshotInfo = {
  snapshotId: string
  generation: number
  createdAt: number
  operation: string
  state: 'staging' | 'committed'
  protected: boolean
  sessions: number
  files: number
  objects: number
  missing: number
  bytes: number
  valid: boolean
  invalidReasons: readonly string[]
}
