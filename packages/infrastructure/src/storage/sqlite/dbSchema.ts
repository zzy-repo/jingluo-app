/**
 * SQLite schema（08 §5.1）：DDL、索引、CHECK 与外键约束，以及「每表独立的 schemaVersion 演进位」。
 *
 * 设计取舍（为什么长成这样，而不是把 IDB 的 object store 一比一搬过来）：
 *  1. **表清单**照 08 §5.1 的建议表落地，15 张业务表 + `message_attachments`（附件引用关系，
 *     08 把「引用关系」明确划在附件三表里）+ `schema_tables`（版本登记表）。
 *  2. **每张表都有一份 `payload` JSON 列**（messages/message_blocks 除外的是块表本身）。
 *     08 与 C06 都要求「未知字段不得静默丢失」，而 SQLite 的列是强形状的：
 *     把未知字段塞进具名列等于放弃保真，塞进 `payload` 才能原样往返。
 *     其余具名列是**可查询的投影**（时间、状态、关联、计数），写入时从同一个对象派生，
 *     所以两者不可能漂移；约束与索引都建在具名列上，`payload` 只负责「一个字节都不丢」。
 *  3. **每表独立的 schemaVersion**：行上带 `schema_version` 列 + `schema_tables` 登记当前版本。
 *     读到更高版本一律**失败关闭**（`UnsupportedSchemaVersionError`），绝不「先按老的解释再用」——
 *     那会把新版本数据静默改写成旧语义（C02）。
 *  4. `PRAGMA foreign_keys = ON` 是第一条语句：SQLite 默认**不**启用外键，忘了这句外键就只是注释。
 *
 * ── file_objects v2（P0-02）：原件从主库 BLOB 搬到内容寻址仓 ────────────────────────────
 *
 * 1 → 2 改了什么：**只加一列** `storage_path TEXT NULL`。`sha256` / `byte_length` 是既有列，
 * 直接复用 —— 不新增 `object_sha256` 这种「第二份摘要列」（两个哈希列一定会漂，谁是权威就说不清）。
 * `bytes` 列**原样保留**，见下面的兼容窗口。另加一条 `idx_file_objects_storage_path` 索引，
 * 让「还差哪些行没迁」（`WHERE storage_path IS NULL`）不必全表扫。
 *
 * 三步迁移（顺序是硬约束；任一步失败都停在**已校验过的那一步**，下次从那里续跑）：
 *   ① 加列 —— `migrateFileObjectsStoragePathColumn`：`PRAGMA table_info(file_objects)` → 缺列才追加
 *      `storage_path TEXT NULL`。可重入：第二次启动下发 0 条语句（SQLite 没有「加列 if not exists」，
 *      所以必须「先查再补」）。
 *   ② 迁出 —— `repository.ts` 的 `migrateFileObjectsToContentStore`：读 `bytes` →
 *      仓 `putObject(scopeId, bytes)` → 回读 `verifyObject` 校验 sha256 与长度 → 才 `UPDATE storage_path`。
 *      **全部成功才算这行迁完**（一行一个事务 + `migration_journal` 记 `last_completed_step`）；
 *      任一行失败则整批停在那行（该行 `storage_path` 仍为 NULL），下次从 `storage_path IS NULL` 续跑。
 *   ③ 切引用 —— 读写路径按 `storage_path` 是否为空分流：非空走仓，空才回退读 `bytes`。
 *
 * `bytes` 的兼容窗口（P0-02 铁律：**不许删**）：窗口期内，老行的 `bytes` 是唯一副本（②还没跑到它），
 * 新行的 `bytes` 是 0 字节占位 —— SQLite 不能就地放宽既有的 `bytes BLOB NOT NULL`，也不许为了
 * 放宽它重建表，所以新行写空 BLOB，而读路径只认非空 `storage_path`，**永远不会**把这个占位读成原件。
 * 清理动作（`DROP COLUMN bytes` + `VACUUM`）属 Phase 7，前置条件是：所有在用库都跑完 ②，
 * 且不再有任何 1 版二进制需要读这个库文件（老二进制读新行会看到 0 字节原件，这是窗口期的已知代价）。
 *
 * 回滚方式（v2 → v1，窗口期内始终可行，因为 `bytes` 一个字节都没动过）：
 *   · 代码回滚到读 `bytes` 的版本即可 —— 新列只是未被使用的 NULL，老代码不认识它也不受影响；
 *   · 想连列一起清掉：`ALTER TABLE file_objects DROP COLUMN storage_path`（SQLite ≥ 3.35），
 *     再把 `schema_tables` 里 `file_objects` 写回 1。
 *   · **不要**在切换完成前后手动删仓里的对象：引用还在、对象没了 = 原件丢失。对象只由 GC
 *     （`sweepUnreferenced`，存活集合 = 主库里仍被引用的 sha256）回收。
 *
 * ── ④ 生产编排 + ⑤ 冲突审计 + ⑥ 清 BLOB 的独立闸门（S05） ──────────────────────────────
 *
 * ② 的**生产入口**是 `packages/infrastructure/src/storage/sqlite/migrateFileObjects.ts` 的
 * `runFileObjectsMigration`（门面在 `repository.ts`）。它把「检测未迁出行 → 创建并经校验的操作前
 * 保护点 → 读旧 BLOB → 按真实原件重算 SHA-256 → 写临时文件校验 → 发布到 CAS → 事务内提交
 * 路径引用与迁移记录 → 逐字节对账」串成固定顺序；清 BLOB 仍**不在**其中。
 *
 * 因此本文件新增一张 `file_objects_migration_conflicts`：老行的 `sha256` / `byte_length` 可能与
 * 真实 BLOB 不符（上一轮伪摘要在库里的遗留）。迁移以真实原件为准，把不一致**逐条落库**，
 * 既不静默、也不据此删用户原件。它只加表、不动 `file_objects` 的列定义，所以回滚方式不变。
 */
import type { SqliteDriverPort, SqliteTransactionScope, SqlRow } from './driver.js'
import {
  BILLING_IDEMPOTENCY_DDL,
  BILLING_IDEMPOTENCY_INDEX_DDL,
  BILLING_IDEMPOTENCY_TABLE_SCHEMA,
} from './billing.js'

/** 本文件创建的全部表（含登记表与引用关系表）。 */
export type SqlTableName =
  | 'schema_tables'
  | 'session_groups'
  | 'sessions'
  | 'messages'
  | 'message_blocks'
  | 'message_attachments'
  | 'message_attachment_versions'
  | 'attachment_meta'
  | 'file_objects'
  | 'attachment_texts'
  | 'drafts'
  | 'settings'
  | 'session_memory'
  | 'session_compactions'
  | 'app_assets'
  | 'import_jobs'
  | 'migration_journal'
  | 'file_objects_migration_conflicts'
  | 'orders_cache'
  | 'wallet_cache'
  | 'billing_idempotency'

export type TableSchemaEntry = {
  readonly table: SqlTableName
  /** 该表的当前结构版本。改列/加约束必须 +1，并补一条迁移；只加索引不用动它。 */
  readonly version: number
  /** 这张表存什么（给下一个人看，不参与运行）。 */
  readonly purpose: string
}

/**
 * 每表版本登记。**新增表必须同时**：在这里登记、在 DDL 里建表、在 `SqlTableName` 里加名字。
 * 三者缺一，`applySqliteSchema` 写登记或仓储读写时会立刻报错（宁可启动就红，也不要半张表上线）。
 */
export const TABLE_SCHEMAS: readonly TableSchemaEntry[] = [
  { table: 'session_groups', version: 1, purpose: '会话分组（原 ID、名称、排序、时间戳）' },
  { table: 'sessions', version: 1, purpose: '会话主体：标题、时间戳、置顶、根消息、分支来源、未知字段 payload' },
  { table: 'messages', version: 1, purpose: '消息：角色、顺序、父子分支、正文、请求快照、usage 投影 + 完整 payload' },
  { table: 'message_blocks', version: 1, purpose: '消息内容块（思考/文本/工具/引用/未知块），按 ordinal 有序' },
  { table: 'message_attachments', version: 1, purpose: '消息 → 附件的引用关系（带顺序），共用引用只存一份元数据' },
  {
    table: 'message_attachment_versions',
    version: 1,
    purpose: '每条消息引用各自的解析版本槽：同一份文件被不同引擎解析后，旧消息的槽不被新消息覆盖',
  },
  { table: 'attachment_meta', version: 1, purpose: '附件元数据：名称、大小、类别、MIME、serverId、未知字段 payload' },
  { table: 'file_objects', version: 2, purpose: '原件：sha256、字节数、MIME、仓内路径（v2）；兼容窗口内旧行仍有 BLOB 副本' },
  { table: 'attachment_texts', version: 1, purpose: '附件解析文本：解析器版本、字符数、解析状态、正文' },
  { table: 'drafts', version: 1, purpose: '草稿：归属（新对话 / 某个会话）、正文、附件' },
  { table: 'settings', version: 1, purpose: '用户设置：key/value + “缺省还是显式”标记' },
  { table: 'session_memory', version: 1, purpose: '会话记忆：(sessionId, memoryKey) 复合隔离的原文与派生摘要' },
  // B 类派生（上下文压缩纪元）：可重建、可整表丢弃重算，与 A 类原文表的版本节奏**解耦**，
  // 所以它是独立 schema_version = 1，不跟着 sessions/messages 一起升。
  {
    table: 'session_compactions',
    version: 1,
    purpose:
      '上下文压缩纪元（B 类派生）：按 (scopeId, sessionId) 隔离、绑定分支路径哈希 branchPathHash，删会话级联清理',
  },
  { table: 'app_assets', version: 1, purpose: '应用素材（聊天背景等），按固定 key 存取' },
  { table: 'import_jobs', version: 1, purpose: '导入任务：来源指纹、阶段、计数、校验和、最后完成步骤' },
  { table: 'migration_journal', version: 1, purpose: '迁移日志：尝试 ID、版本区间、阶段、结论、失败原因' },
  {
    table: 'file_objects_migration_conflicts',
    version: 1,
    purpose: '迁出冲突审计：登记的摘要/长度与真实原件不符时的证据与处置（以原件为准 / 停在可续跑点）',
  },
  { table: 'orders_cache', version: 1, purpose: '订单缓存（服务端投影，按账号隔离，不新增本地权威余额）' },
  { table: 'wallet_cache', version: 1, purpose: '钱包缓存（同上）' },
  // S1.3：账务幂等账本 + 补偿队列。声明在包内（`packages/infrastructure/.../billing.ts`），这里只登记。
  { ...BILLING_IDEMPOTENCY_TABLE_SCHEMA },
]

const versionOfTable = (table: SqlTableName): number => {
  const entry = TABLE_SCHEMAS.find((candidate) => candidate.table === table)
  if (entry === undefined) {
    throw new Error(`表 ${table} 没有在 TABLE_SCHEMAS 里登记（新增表必须登记，否则版本演进无从谈起）`)
  }
  return entry.version
}

export const tableSchemaVersion = (table: SqlTableName): number => versionOfTable(table)

/**
 * 「读到/要写一份比本版本更新的数据」——必须失败关闭。
 * 为什么不是「降级读取」：新版本可能把旧字段的含义改了（例如把 pinnedAt 从时间戳改成排序位），
 * 按旧语义解释并再写回去，等于把用户的真实数据改写成另一个故事，且不可逆。
 */
export class UnsupportedSchemaVersionError extends Error {
  readonly table: SqlTableName
  readonly found: number
  readonly supported: number

  constructor(table: SqlTableName, found: number, supported: number) {
    super(`拒绝处理表 ${table}：行 schemaVersion=${found} 高于本版本支持的 ${supported}。未知较新版本必须失败关闭，不能降级读取或覆盖写入`)
    this.name = 'UnsupportedSchemaVersionError'
    this.table = table
    this.found = found
    this.supported = supported
  }
}

export const assertSupportedSchemaVersion = (table: SqlTableName, version: number): void => {
  const supported = versionOfTable(table)
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`表 ${table} 的 schemaVersion 非法：${String(version)}（必须是 >= 1 的整数，说明行被写坏了）`)
  }
  if (version > supported) {
    throw new UnsupportedSchemaVersionError(table, version, supported)
  }
}

/**
 * 建库语句，**按顺序**执行。第一条必须是 `PRAGMA foreign_keys = ON`：
 * SQLite 默认关闭外键，而这套 schema 的完整性（删会话清消息、删消息清块、删附件清原件）
 * 全靠外键动作，漏掉这一句所有 ON DELETE 都只是装饰。
 */
export const SQLITE_SCHEMA_STATEMENTS: readonly string[] = [
  'PRAGMA foreign_keys = ON',

  `CREATE TABLE IF NOT EXISTS schema_tables (
    table_name TEXT NOT NULL PRIMARY KEY,
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
  )`,

  `CREATE TABLE IF NOT EXISTS session_groups (
    id TEXT NOT NULL PRIMARY KEY CHECK (length(id) > 0),
    title TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1)
  )`,

  // sessions.payload：除 messages 之外的整份会话对象（保真往返）；具名列是查询/约束投影。
  //
  // 分支来源列（W14-08，上游 #831 会话级分支，领域对象上叫 `branchOf = { sessionId, messageId }`）：
  //   · `branch_of_session_id` / `branch_of_message_id` 是**两列**而不是一段 JSON —— 存 JSON 就只能
  //     「能存能读但查不了」（W13-01 当时的妥协），而「这条会话是从哪条会话分叉来的」是会话列表做
  //     分组/支线展示的查询条件，必须能进索引、能 GROUP BY。
  //   · **不建外键到 sessions(id)**：上游语义是「分支后父会话删了，子会话照样活着」，所以父被删以后
  //     子会话的 `branch_of_session_id` 是一条**故意保留的悬空引用**。建外键只有三种结局
  //     （级联删子会话 = 丢数据、SET NULL = 悄悄抹掉来源、RESTRICT = 父会话删不掉），三种都违反语义。
  //   · 无分支会话两列都是 NULL —— 这是正常语义（不是「缺数据」），所以列必须可空。
  //   · 老库（W13-01 及更早建的 `sessions`）没有这两列：`CREATE TABLE IF NOT EXISTS` 对已存在的表
  //     一个字都不改，所以加列走 `migrateSessionBranchColumns`（幂等 ALTER，见文件下部）。
  //   · `sessions.payload` 里的 `branchOf` 仍然双写（仓储写入时整份对象照旧进 payload），
  //     老读路径不依赖新列，不会因为加列而炸。
  //
  // 尚未接线的字段（如未来的 groupId）留在 payload 里原样往返，不会丢。
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT NOT NULL PRIMARY KEY CHECK (length(id) > 0),
    title TEXT NOT NULL,
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    pinned_at INTEGER NULL CHECK (pinned_at IS NULL OR pinned_at >= 0),
    root_message_id TEXT NULL,
    branch_of_session_id TEXT NULL,
    branch_of_message_id TEXT NULL,
    message_count INTEGER NOT NULL CHECK (message_count >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    payload TEXT NOT NULL
  )`,

  // 主键是 message_key（= session_id + 分隔符 + id）而不是裸 id：消息 id 只保证**会话内**唯一
  // （IDB 里消息挂在会话对象下，跨会话重名是常态，合同 fixture 就是三个会话共用 id 'u'）。
  // 用复合主键 (session_id, id) 也能表达，但 `parent_key` 的 ON DELETE SET NULL 会把两列一起置空，
  // 连 NOT NULL 的 session_id 都会被抹掉 —— 所以引入单列代理键，父子外键只碰 parent_key 一列。
  `CREATE TABLE IF NOT EXISTS messages (
    message_key TEXT NOT NULL PRIMARY KEY CHECK (length(message_key) > 0),
    id TEXT NOT NULL CHECK (length(id) > 0),
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    parent_key TEXT NULL REFERENCES messages(message_key) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED,
    selected_child_id TEXT NULL,
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    content TEXT NULL,
    status TEXT NULL,
    blocks_count INTEGER NOT NULL CHECK (blocks_count >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    payload TEXT NOT NULL,
    UNIQUE (session_id, id),
    UNIQUE (session_id, ordinal),
    CHECK (role <> 'user' OR content IS NOT NULL),
    CHECK (role <> 'assistant' OR status IS NOT NULL)
  )`,

  // kind 不设枚举 CHECK：未知块类型必须能存下来（C06），枚举会把「未来版本的块」挡在门外。
  `CREATE TABLE IF NOT EXISTS message_blocks (
    message_key TEXT NOT NULL REFERENCES messages(message_key) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    kind TEXT NOT NULL CHECK (length(kind) > 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    payload TEXT NOT NULL,
    PRIMARY KEY (message_key, ordinal)
  )`,

  // 引用关系上冗余 session_id：删会话/换会话原件时要一句 SQL 就能取到「本会话引用过哪些附件」，
  // 而替身（与真机合同）都不该被迫为一个后台清理任务引入 JOIN。
  `CREATE TABLE IF NOT EXISTS message_attachments (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    message_key TEXT NOT NULL REFERENCES messages(message_key) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    attachment_id TEXT NOT NULL REFERENCES attachment_meta(id) ON DELETE RESTRICT,
    PRIMARY KEY (message_key, ordinal)
  )`,

  // 每条引用自己的解析版本槽。为什么不放在 `attachment_meta.payload` 里：那是**共享**行，
  // 同一份文件被另一条消息/另一个会话按新引擎重解析时会整份覆盖，旧消息读回就变成新版本
  // （正文槽还在，只是指向丢了）。所以版本跟着「消息 × 序号」存，互不影响。
  `CREATE TABLE IF NOT EXISTS message_attachment_versions (
    message_key TEXT NOT NULL REFERENCES messages(message_key) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    parser_version TEXT NOT NULL CHECK (length(parser_version) > 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    PRIMARY KEY (message_key, ordinal)
  )`,

  `CREATE TABLE IF NOT EXISTS attachment_meta (
    id TEXT NOT NULL PRIMARY KEY CHECK (length(id) > 0),
    name TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size >= 0),
    is_image INTEGER NOT NULL CHECK (is_image IN (0, 1)),
    mime_type TEXT NOT NULL,
    server_id TEXT NULL,
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    payload TEXT NOT NULL
  )`,

  // v2（P0-02）：原件搬到内容寻址仓，本表只留 `storage_path + sha256 + byte_length`。
  // `storage_path` 为空 = 兼容窗口内**还没迁出**的老行（原件仍在 `bytes` 里）：读路径据此分流，
  // 不靠版本号猜、也不靠「bytes 是不是空」猜（0 字节原件是合法数据）。
  // 列序说明：新库里 `storage_path` 在 `created_at` 之前，老库（`ALTER` 追加）在最后。
  // 所有读写都按列名、不按位置，所以两种列序等价。
  `CREATE TABLE IF NOT EXISTS file_objects (
    attachment_id TEXT NOT NULL PRIMARY KEY REFERENCES attachment_meta(id) ON DELETE CASCADE,
    sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
    byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
    mime_type TEXT NOT NULL,
    -- 兼容窗口：Phase 7 清理。窗口期内老行只有这一份副本；新行写 0 字节占位。
    -- 不能改列定义（NOT NULL 无法就地放宽，重建表又违反窗口期约定），读路径永不读它。
    bytes BLOB NOT NULL,
    storage_path TEXT NULL,
    created_at INTEGER NOT NULL CHECK (created_at >= 0)
  )`,

  `CREATE TABLE IF NOT EXISTS attachment_texts (
    attachment_id TEXT NOT NULL REFERENCES attachment_meta(id) ON DELETE CASCADE,
    parser_version TEXT NOT NULL CHECK (length(parser_version) > 0),
    status TEXT NOT NULL CHECK (status IN ('ok', 'failed', 'skipped')),
    char_count INTEGER NOT NULL CHECK (char_count >= 0),
    content TEXT NULL,
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    PRIMARY KEY (attachment_id, parser_version),
    CHECK (status <> 'ok' OR content IS NOT NULL)
  )`,

  `CREATE TABLE IF NOT EXISTS drafts (
    draft_key TEXT NOT NULL PRIMARY KEY,
    session_id TEXT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    attachments TEXT NOT NULL,
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    CHECK (draft_key = '' OR session_id IS NOT NULL)
  )`,

  // is_default：区分「用户显式选了默认值」与「从没设置过」——两者在 UI 上语义不同（08 第 5.1 节）。
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT NOT NULL PRIMARY KEY CHECK (length(key) > 0),
    value TEXT NOT NULL,
    is_default INTEGER NOT NULL CHECK (is_default IN (0, 1)),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1)
  )`,

  `CREATE TABLE IF NOT EXISTS session_memory (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    memory_key TEXT NOT NULL CHECK (length(memory_key) > 0),
    content TEXT NOT NULL,
    derived_summary TEXT NULL,
    vector BLOB NULL,
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    PRIMARY KEY (session_id, memory_key)
  )`,

  // B 类派生：上下文压缩纪元（CompactionEpoch，方案 §4.1）。与 A 类原文（sessions/messages）**零耦合**：
  // 本表只被压缩链路读写，删会话时由 `deleteSession` 显式清（外键 `ON DELETE CASCADE` 在外键 off 的事务连接上不触发，#174，不可依赖）。
  //   · `scope_id` 是每行强制列（S06 / DS06）：查询与写入都必须带 scope 断言，跨 scope 抛错而不是过滤；
  //   · `branch_path_hash` 绑定「这条摘要属于哪条消息分支路径」，切分支/改历史后旧纪元自动不匹配；
  //   · `covered_turn_ids` / `summary` 存 JSON：摘要形状随 algorithmVersion 演进，拆成列等于每次升级都要迁移表结构；
  //   · `rendered_block` 是**已锁定字节**的固定文本块，保护上游前缀缓存（#345），所以按 TEXT 原样存、不改写。
  `CREATE TABLE IF NOT EXISTS session_compactions (
    scope_id TEXT NOT NULL CHECK (length(scope_id) > 0),
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    epoch_id TEXT NOT NULL CHECK (length(epoch_id) > 0),
    branch_path_hash TEXT NOT NULL CHECK (length(branch_path_hash) > 0),
    covered_turn_ids TEXT NOT NULL,
    start_message_id TEXT NOT NULL,
    end_message_id TEXT NOT NULL,
    level INTEGER NOT NULL CHECK (level IN (1, 2)),
    algorithm_version TEXT NOT NULL CHECK (length(algorithm_version) > 0),
    summary TEXT NOT NULL,
    rendered_block TEXT NOT NULL,
    source_tokens_est INTEGER NOT NULL CHECK (source_tokens_est >= 0),
    compressed_tokens_est INTEGER NOT NULL CHECK (compressed_tokens_est >= 0),
    status TEXT NOT NULL CHECK (status IN ('ready', 'superseded', 'invalidated')),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    PRIMARY KEY (scope_id, session_id, epoch_id)
  )`,

  `CREATE TABLE IF NOT EXISTS app_assets (
    key TEXT NOT NULL PRIMARY KEY CHECK (length(key) > 0),
    bytes BLOB NOT NULL,
    mime_type TEXT NOT NULL,
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1)
  )`,

  `CREATE TABLE IF NOT EXISTS import_jobs (
    id TEXT NOT NULL PRIMARY KEY CHECK (length(id) > 0),
    source_fingerprint TEXT NOT NULL CHECK (length(source_fingerprint) > 0),
    phase TEXT NOT NULL CHECK (phase IN ('staging', 'verifying', 'committed', 'failed')),
    session_count INTEGER NOT NULL CHECK (session_count >= 0),
    file_count INTEGER NOT NULL CHECK (file_count >= 0),
    checksum TEXT NOT NULL CHECK (length(checksum) > 0),
    last_completed_step TEXT NULL,
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1)
  )`,

  // 失败必须留下原因：phase='failed' 而 failure 为空 = 事后无法判断为什么失败（08 第 2 步的 journal 要求）。
  `CREATE TABLE IF NOT EXISTS migration_journal (
    attempt_id TEXT NOT NULL PRIMARY KEY CHECK (length(attempt_id) > 0),
    from_version INTEGER NOT NULL CHECK (from_version >= 0),
    to_version INTEGER NOT NULL CHECK (to_version >= 0),
    phase TEXT NOT NULL CHECK (phase IN ('running', 'committed', 'failed')),
    outcome TEXT NOT NULL CHECK (outcome IN ('running', 'succeeded', 'failed')),
    failure TEXT NULL,
    last_completed_step TEXT NULL,
    started_at INTEGER NOT NULL CHECK (started_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    CHECK (to_version >= from_version),
    CHECK (phase <> 'failed' OR failure IS NOT NULL)
  )`,

  // 迁出冲突的**审计表**（S05）：`file_objects.bytes` 是用户原件，登记列的摘要/长度可能与真实
  // BLOB 不符（上一轮伪 SHA-256 的遗留）。迁移按真实原件重算后，把「登记值 vs 实际值 vs 处置」
  // 逐条落库 —— 记录冲突、不静默；**也绝不因为列对不上就删用户文件**。
  // 刻意不加 `attachment_id` 外键：审计记录不该随附件删除而级联消失（事后追责要看得到它）。
  // 主键含 `kind`：同一行的摘要冲突与长度冲突是两条证据，不能互相覆盖。
  `CREATE TABLE IF NOT EXISTS file_objects_migration_conflicts (
    attempt_id TEXT NOT NULL CHECK (length(attempt_id) > 0),
    attachment_id TEXT NOT NULL CHECK (length(attachment_id) > 0),
    kind TEXT NOT NULL CHECK (kind IN ('digest-mismatch', 'length-mismatch', 'reconcile-mismatch')),
    recorded_sha256 TEXT NOT NULL,
    actual_sha256 TEXT NOT NULL,
    recorded_byte_length INTEGER NOT NULL CHECK (recorded_byte_length >= 0),
    actual_byte_length INTEGER NOT NULL CHECK (actual_byte_length >= 0),
    resolution TEXT NOT NULL CHECK (resolution IN ('adopted-original', 'halted')),
    detected_at INTEGER NOT NULL CHECK (detected_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    PRIMARY KEY (attempt_id, attachment_id, kind)
  )`,

  // 只缓存服务端投影，按账号隔离；不新增本地权威余额（08 表末一行的硬约束）。
  `CREATE TABLE IF NOT EXISTS orders_cache (
    account_id TEXT NOT NULL CHECK (length(account_id) > 0),
    order_id TEXT NOT NULL CHECK (length(order_id) > 0),
    payload TEXT NOT NULL,
    fetched_at INTEGER NOT NULL CHECK (fetched_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    PRIMARY KEY (account_id, order_id)
  )`,

  `CREATE TABLE IF NOT EXISTS wallet_cache (
    account_id TEXT NOT NULL PRIMARY KEY CHECK (length(account_id) > 0),
    payload TEXT NOT NULL,
    fetched_at INTEGER NOT NULL CHECK (fetched_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1)
  )`,

  // 账务幂等账本（按 account_id 隔离，主键 (account_id, idem_key)；DDL 真源在包内 billing.ts）
  BILLING_IDEMPOTENCY_DDL,

  // 索引：都建在「读会话列表 / 读消息 / 清理孤儿原件」这三条热路径用到的列上。
  'CREATE INDEX IF NOT EXISTS idx_sessions_updated_at ON sessions(updated_at DESC)',
  // idx_sessions_branch_of_session_id 不在这里：它建在**迁移才会补的列**上，必须晚于加列迁移，
  // 见下方 `SQLITE_POST_MIGRATION_INDEX_STATEMENTS`。
  'CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, ordinal)',
  'CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(parent_key)',
  'CREATE INDEX IF NOT EXISTS idx_messages_role_status ON messages(role, status, session_id)',
  'CREATE INDEX IF NOT EXISTS idx_message_attachments_session ON message_attachments(session_id)',
  'CREATE INDEX IF NOT EXISTS idx_message_attachments_attachment ON message_attachments(attachment_id)',
  'CREATE INDEX IF NOT EXISTS idx_attachment_meta_server ON attachment_meta(server_id)',
  'CREATE INDEX IF NOT EXISTS idx_import_jobs_phase ON import_jobs(phase)',
  'CREATE INDEX IF NOT EXISTS idx_migration_journal_phase ON migration_journal(phase)',
  BILLING_IDEMPOTENCY_INDEX_DDL,
  // 冲突按行查（「这个附件到底为什么没迁」/ 「哪些行是以原件为准迁过去的」）。
  'CREATE INDEX IF NOT EXISTS idx_file_objects_migration_conflicts_attachment ON file_objects_migration_conflicts(attachment_id)',
  // idx_file_objects_storage_path 同理不在这里（建在迁移才会补的 storage_path 列上），
  // 见下方 `SQLITE_POST_MIGRATION_INDEX_STATEMENTS`。
  // 压缩纪元的四条热路径：按账号圈定（回收/切换）、按会话取整批（装配）、按分支路径校验（防串戏），
  // 外加一条**单列** session_id（下面单独解释）。
  'CREATE INDEX IF NOT EXISTS idx_session_compactions_scope ON session_compactions(scope_id)',
  'CREATE INDEX IF NOT EXISTS idx_session_compactions_session ON session_compactions(scope_id, session_id)',
  // 这条看起来和 `(scope_id, session_id)` 重复，其实不是：**跨作用域串号检测**走的是
  // `WHERE session_id = ?`（`packages/infrastructure/src/storage/sqlite/compactionStore.ts` 的
  // `SELECT_SESSION_SQL` **刻意不带 scope_id**，只有看见别的 scope 的行才能抛 `cross-scope`）。
  // 复合索引以 `scope_id` 为前导列，`session_id` 单列条件用不上它的前缀 → 没有这条就每次全表扫，
  // 而这是每次读写前的必经查询。IDB 侧的 `by_session_id` 就是同一条（对齐即可）。
  'CREATE INDEX IF NOT EXISTS idx_session_compactions_session_only ON session_compactions(session_id)',
  'CREATE INDEX IF NOT EXISTS idx_session_compactions_branch ON session_compactions(branch_path_hash)',
]

/**
 * **必须晚于加列迁移**才能执行的两条索引（老库升级修复）。
 *
 * 为什么单独拎出来：它们建在**后来才加的列**上（`sessions.branch_of_session_id`，W14-08；
 * `file_objects.storage_path`，P0-02 v2）。老库里 `CREATE TABLE IF NOT EXISTS` 不改既有表，这两列
 * 在加列迁移（`migrateSessionBranchColumns` / `migrateFileObjectsStoragePathColumn`）跑完之前并不存在；
 * 以前这两条夹在 `SQLITE_SCHEMA_STATEMENTS` 里先于迁移执行，老库上真 SQLite 报
 * `no such column: branch_of_session_id` / `no such column: storage_path`，抛出后加列迁移根本没机会执行
 * （内存替身不支持 ALTER / PRAGMA table_info，所以既有用例覆盖不到这条路径）。
 *
 * 索引名、列、语句文本与迁移前**逐字相同**，只是执行时机后移：`applySqliteSchema` 的顺序现在是
 * DDL → 加列迁移 → 本数组 → 版本登记。新库路径（列已在 CREATE TABLE 里）结果不变。
 *
 *   · idx_sessions_branch_of_session_id —— 「这条会话分叉出了哪些子会话」= 会话列表的分支分组，
 *     W14-08 的加列必须配这条索引，否则新列只能存不能查；
 *   · idx_file_objects_storage_path —— v2 迁出进度扫描（`WHERE storage_path IS NULL`）与 GC 对账都按这一列过滤，
 *     未迁的行占绝大多数时这条索引让「还差多少」不再全表扫 BLOB 行。
 */
export const SQLITE_POST_MIGRATION_INDEX_STATEMENTS: readonly string[] = [
  'CREATE INDEX IF NOT EXISTS idx_sessions_branch_of_session_id ON sessions(branch_of_session_id)',
  'CREATE INDEX IF NOT EXISTS idx_file_objects_storage_path ON file_objects(storage_path)',
]

/**
 * 会话级分支来源的两列（W14-08）。**列名与理由**：
 *   · `branch_of_session_id` / `branch_of_message_id` 逐字对应领域对象的 `branchOf.sessionId` /
 *     `branchOf.messageId`（上游 #831 / W13-05 `src/features/sessions/domain/fork.ts`），
 *     仓里 grep 一个词就能把「领域字段 → 列 → 索引 → 对账项」串起来；
 *   · 不用 `parent_session_id`：`parent` 在 `messages` 里已经专指消息父节点，
 *     同名不同义会让「会话父链」与「消息父链」两套语义互相污染；
 *   · 不用 `branch_source`：那个名字读起来像「分支策略/来源类型」（枚举），而这里存的是 id。
 *
 * **NULL 是合法状态，不是「数据缺失」（读取方不得把它当成错误）**：
 *   · 两列为 NULL 只表示「这条会话不是从某个会话 / 某条消息分支出来的」——这是无分支会话的常态。
 *   · 旧库（加列之前建的 `sessions`）由 `migrateSessionBranchColumns` 补列，补出来的值全是 NULL：
 *     那是「这些老会话没有分支来源」，**与「迁移把数据弄丢了」不是一回事**。对账侧的分类叫
 *     「源无分支」（见 `migration/bridge/sessionBranchProjection.ts` 的三分账），不是异常。
 *   · `branch_of_message_id` 单独为 NULL 还有第二层语义：从**空白会话**分叉（W13-05 允许），
 *     即 `branchOf.messageId === null`，见 `repository.ts#branchColumnsOf`。
 *   · **不做历史回填**：回填要往用户盘上的库里写数据，收益只是「看起来整齐」，风险是动到既有数据；
 *     读取方一律按「NULL = 不是分支出来的」处理即可，`WHERE branch_of_session_id = ?` 天然不命中 NULL，
 *     语义正好是「不属于任何父会话」。
 */
export const SESSION_BRANCH_COLUMNS = {
  sessionId: 'branch_of_session_id',
  messageId: 'branch_of_message_id',
} as const

/** 「查某会话的所有分支」用的索引名（对账与用例都按名字核对，不靠猜）。 */
export const SESSION_BRANCH_INDEX = 'idx_sessions_branch_of_session_id'

/** 加列迁移的产物：缺哪几列、对应哪几条 ALTER。已存在的列**不重复下发**。 */
export type SessionBranchColumnPlan = {
  readonly missing: readonly string[]
  readonly statements: readonly string[]
}

/**
 * 幂等加列的**纯规划**部分：给一份现有列名，返回还缺的列与 ALTER 语句。
 *
 * 为什么把「规划」与「执行」拆开：规划是纯函数，可以在没有数据库的地方逐条断言
 * 「第二次执行不产生任何语句」（幂等的机器证据），而执行侧只剩「读列清单 → 下发」。
 * 列名比较一律小写：SQLite 的列名大小写不敏感，`Branch_Of_Session_Id` 不能算「缺」。
 */
export const planSessionBranchColumnMigration = (existingColumns: readonly string[]): SessionBranchColumnPlan => {
  const present = new Set(existingColumns.map((column) => column.toLowerCase()))
  const missing: string[] = []
  const statements: string[] = []
  for (const column of [SESSION_BRANCH_COLUMNS.sessionId, SESSION_BRANCH_COLUMNS.messageId]) {
    if (present.has(column)) {
      continue
    }
    missing.push(column)
    // 只加列、不改既有列：`ADD COLUMN` 是 SQLite 的常数时间操作（不重写表），老行读出来就是 NULL。
    statements.push(`ALTER TABLE sessions ADD COLUMN ${column} TEXT NULL`)
  }
  return { missing, statements }
}

/** 加列迁移的执行结果（给对账/报告用：到底加了什么、为什么没加）。 */
export type SessionBranchColumnMigration = {
  /** 驱动是否真的回读了列清单。false = 无法内省，本次**没有**下发任何 ALTER。 */
  readonly introspected: boolean
  readonly existing: readonly string[]
  readonly added: readonly string[]
  readonly statements: readonly string[]
  readonly note: string
}

/**
 * 幂等加列迁移：**先查、再补**。
 *
 * 为什么不直接无条件 `ALTER TABLE ... ADD COLUMN`：第二次启动必然撞
 * `duplicate column name`（SQLite 没有 `ADD COLUMN IF NOT EXISTS`）。所以顺序必须是
 * `PRAGMA table_info(sessions)` → 缺才 `ALTER`，重复执行第二次下发 0 条语句、也不报错。
 *
 * 两种「查不到」都**不改表**，并且如实写进 `note`：
 *   · 驱动不支持列内省（`PRAGMA table_info` 不支持 / 解析不了）—— 内存替身就是这样，
 *     它的表由全量 DDL 一次建全，本来也没有「老库」可迁；
 *   · `PRAGMA table_info(sessions)` 返回 0 行 —— 说明这个连接上看不到该表的列清单
 *     （例如刚建表且驱动不回读），此时猜着 ALTER 只会在真机上炸「duplicate column」。
 * 注意：**ALTER 本身的失败不会被吞掉**（只有内省阶段容错），真机上它是真错误，必须冒出来。
 */
export const migrateSessionBranchColumns = async (
  driver: SqliteTransactionScope,
): Promise<SessionBranchColumnMigration> => {
  let infoRows: readonly SqlRow[]
  try {
    const statement = await driver.prepare('PRAGMA table_info(sessions)')
    infoRows = await statement.all()
  } catch (error) {
    return {
      introspected: false,
      existing: [],
      added: [],
      statements: [],
      note: `驱动无法内省列清单（${error instanceof Error ? error.message : String(error)}）：跳过加列（表由全量 DDL 建立）`,
    }
  }
  const existing = infoRows
    .map((row) => (typeof row.name === 'string' ? row.name : ''))
    .filter((name) => name.length > 0)
  if (existing.length === 0) {
    return {
      introspected: false,
      existing: [],
      added: [],
      statements: [],
      note: 'PRAGMA table_info(sessions) 没有回读任何列：无法判断缺哪列，跳过加列（不猜、不盲 ALTER）',
    }
  }
  const plan = planSessionBranchColumnMigration(existing)
  for (const statement of plan.statements) {
    await driver.exec(statement)
  }
  return {
    introspected: true,
    existing,
    added: plan.missing,
    statements: plan.statements,
    note:
      plan.statements.length === 0
        ? `两列都已存在（现有 ${existing.length} 列）：本次下发 0 条 ALTER`
        : `补了 ${plan.missing.length} 列：${plan.missing.join('、')}`,
  }
}

/**
 * `file_objects` v2 新增的列（P0-02）：原件在内容寻址仓里的落点
 * （`objects/<scopeHash>/<sha256[0..1]>/<sha256>`）。
 */
export const FILE_OBJECTS_STORAGE_PATH_COLUMN = 'storage_path'

/** 加列迁移的产物：缺哪几列、对应哪几条 ALTER。已存在的列**不重复下发**。 */
export type FileObjectsColumnPlan = {
  readonly missing: readonly string[]
  readonly statements: readonly string[]
}

/**
 * 幂等加列的**纯规划**部分（与 `planSessionBranchColumnMigration` 同构）。
 *
 * 只加 `storage_path`，**不动** `bytes`：把它改成可空、或删掉，都要求重建整张表
 * （SQLite 不支持就地改约束），而那既违反兼容窗口的约定，也会在真机上重写整库。
 *
 * 列名比较一律小写：SQLite 的列名大小写不敏感，`Storage_Path` 不能算「缺」。
 */
export const planFileObjectsStoragePathColumn = (existingColumns: readonly string[]): FileObjectsColumnPlan => {
  const present = new Set(existingColumns.map((column) => column.toLowerCase()))
  if (present.has(FILE_OBJECTS_STORAGE_PATH_COLUMN)) {
    return { missing: [], statements: [] }
  }
  return {
    missing: [FILE_OBJECTS_STORAGE_PATH_COLUMN],
    // 只加列、不改既有列：`ADD COLUMN` 是 SQLite 的常数时间操作（不重写表），老行读出来就是 NULL。
    statements: [`ALTER TABLE file_objects ADD COLUMN ${FILE_OBJECTS_STORAGE_PATH_COLUMN} TEXT NULL`],
  }
}

/** 加列迁移的执行结果（与 `SessionBranchColumnMigration` 同口径：补了什么、为什么没补）。 */
export type FileObjectsColumnMigration = {
  /** 驱动是否真的回读了列清单。false = 无法内省，本次**没有**下发任何 ALTER。 */
  readonly introspected: boolean
  readonly existing: readonly string[]
  readonly added: readonly string[]
  readonly statements: readonly string[]
  readonly note: string
}

/**
 * v2 第 ① 步：给老库补 `storage_path`（**先查、再补**，重复执行下发 0 条语句）。
 *
 * 两种「查不到」都**不改表**且如实写进 `note`：驱动不支持列内省（内存替身只支持
 * `PRAGMA foreign_keys`，它的表由全量 DDL 建全，本来也没有「老库」）、或 `PRAGMA table_info`
 * 回了 0 行（猜着 ALTER 只会在真机上炸 `duplicate column`）。
 * 注意：**ALTER 本身的失败不会被吞掉**（只有内省阶段容错），真机上它是真错误，必须冒出来。
 */
export const migrateFileObjectsStoragePathColumn = async (
  driver: SqliteTransactionScope,
): Promise<FileObjectsColumnMigration> => {
  let infoRows: readonly SqlRow[]
  try {
    const statement = await driver.prepare('PRAGMA table_info(file_objects)')
    infoRows = await statement.all()
  } catch (error) {
    return {
      introspected: false,
      existing: [],
      added: [],
      statements: [],
      note: `驱动无法内省 file_objects 的列清单（${error instanceof Error ? error.message : String(error)}）：跳过加列（表由全量 DDL 建立）`,
    }
  }
  const existing = infoRows
    .map((row) => (typeof row.name === 'string' ? row.name : ''))
    .filter((name) => name.length > 0)
  if (existing.length === 0) {
    return {
      introspected: false,
      existing: [],
      added: [],
      statements: [],
      note: 'PRAGMA table_info(file_objects) 没有回读任何列：无法判断缺哪列，跳过加列（不猜、不盲 ALTER）',
    }
  }
  const plan = planFileObjectsStoragePathColumn(existing)
  for (const statement of plan.statements) {
    await driver.exec(statement)
  }
  return {
    introspected: true,
    existing,
    added: plan.missing,
    statements: plan.statements,
    note:
      plan.statements.length === 0
        ? `${FILE_OBJECTS_STORAGE_PATH_COLUMN} 已存在（现有 ${existing.length} 列）：本次下发 0 条 ALTER`
        : `补了 ${plan.missing.length} 列：${plan.missing.join('、')}`,
  }
}

export type ApplySchemaOptions = {
  /** 时间注入（默认 `Date.now`）；用例注入固定时钟才能断言 schema_tables.updated_at。 */
  readonly now?: () => number
  /**
   * 启动快速通道（默认 `false`）：当未注入 `now` 且检测到 `schema_tables` 全部表版本一致、
   * `sqlite_master` 中所有表与索引物理齐备、且关键迁移列均已存在时，直接只读放行，
   * 省去每次冷启动 70+ 次跨 Worker DDL 往返与无变更写事务提交。
   */
  readonly fastIfCurrent?: boolean
}

const extractCreatedObjectNames = (
  statements: readonly string[],
  kind: 'table' | 'index',
): readonly string[] => {
  const pattern =
    kind === 'table'
      ? /^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i
      : /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i
  const names: string[] = []
  for (const raw of statements) {
    const match = raw.trim().match(pattern)
    if (match?.[1]) {
      names.push(match[1])
    }
  }
  return names
}

const EXPECTED_PHYSICAL_TABLES: readonly string[] = Array.from(
  new Set([
    ...extractCreatedObjectNames(SQLITE_SCHEMA_STATEMENTS, 'table'),
    ...TABLE_SCHEMAS.map((entry) => entry.table),
  ]),
)

const EXPECTED_PHYSICAL_INDEXES: readonly string[] = Array.from(
  new Set([
    ...extractCreatedObjectNames(SQLITE_SCHEMA_STATEMENTS, 'index'),
    ...extractCreatedObjectNames(SQLITE_POST_MIGRATION_INDEX_STATEMENTS, 'index'),
  ]),
)

const probeSchemaAlreadyCurrent = async (driver: SqliteDriverPort): Promise<ApplySchemaResult | null> => {
  try {
    const versionRows = await (await driver.prepare('SELECT table_name, schema_version FROM schema_tables')).all()
    const versionMap = new Map<string, number>()
    for (const row of versionRows) {
      if (typeof row.table_name === 'string' && typeof row.schema_version === 'number') {
        versionMap.set(row.table_name, row.schema_version)
      }
    }
    if (TABLE_SCHEMAS.some((entry) => versionMap.get(entry.table) !== entry.version)) {
      return null
    }

    const masterRows = await (
      await driver.prepare(
        "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%'",
      )
    ).all()
    const presentTables = new Set<string>()
    const presentIndexes = new Set<string>()
    for (const row of masterRows) {
      if (typeof row.name !== 'string') continue
      if (row.type === 'table') presentTables.add(row.name)
      else if (row.type === 'index') presentIndexes.add(row.name)
    }
    if (EXPECTED_PHYSICAL_TABLES.some((t) => !presentTables.has(t))) {
      return null
    }
    if (EXPECTED_PHYSICAL_INDEXES.some((idx) => !presentIndexes.has(idx))) {
      return null
    }

    const sessionInfo = await (await driver.prepare('PRAGMA table_info(sessions)')).all()
    const sessionCols = sessionInfo
      .map((r) => (typeof r.name === 'string' ? r.name : ''))
      .filter((n) => n.length > 0)
    const lowerSessionCols = new Set(sessionCols.map((c) => c.toLowerCase()))
    if (
      !lowerSessionCols.has(SESSION_BRANCH_COLUMNS.sessionId) ||
      !lowerSessionCols.has(SESSION_BRANCH_COLUMNS.messageId)
    ) {
      return null
    }

    const fileObjInfo = await (await driver.prepare('PRAGMA table_info(file_objects)')).all()
    const fileObjCols = fileObjInfo
      .map((r) => (typeof r.name === 'string' ? r.name : ''))
      .filter((n) => n.length > 0)
    if (!fileObjCols.some((c) => c.toLowerCase() === FILE_OBJECTS_STORAGE_PATH_COLUMN)) {
      return null
    }

    return {
      introspected: true,
      existing: sessionCols,
      added: [],
      statements: [],
      note: `两列均已存在（现有 ${sessionCols.length} 列）：快速只读校验放行`,
      fileObjects: {
        introspected: true,
        existing: fileObjCols,
        added: [],
        statements: [],
        note: `${FILE_OBJECTS_STORAGE_PATH_COLUMN} 已存在（现有 ${fileObjCols.length} 列）：快速只读校验放行`,
      },
    }
  } catch {
    return null
  }
}

/**
 * 建库结果：分支列迁移（W14-08）**外加**一个 `fileObjects` 字段（P0-02 v2 的加列结果）。
 * 只增字段：既有调用方读 `.added` / `.note` 的口径不变。
 */
export type ApplySchemaResult = SessionBranchColumnMigration & {
  readonly fileObjects: FileObjectsColumnMigration
}

/**
 * 建库 + 写版本登记。幂等：DDL 都是 `IF NOT EXISTS`，登记表用 `INSERT OR REPLACE`。
 * 每次启动都跑（真机上还要与 08 §5.2 的迁移流程串起来，那是 W8-16/W8-17 的事）。
 *
 * **顺序是硬约束**：DDL（`PRAGMA foreign_keys = ON` 开头）→ 加列迁移 → 依赖新列的索引
 * （`SQLITE_POST_MIGRATION_INDEX_STATEMENTS`）→ 版本登记。
 * 加列迁移夹在中间的理由：`CREATE TABLE IF NOT EXISTS` 对**已存在的**表不改结构，
 * 老库的 `sessions` 缺分支来源两列、`file_objects` 缺 `storage_path`，必须先补上列，
 * 后续仓储写入/索引使用才有列可用。两处加列都幂等（先查再补），连跑多次只下发一次 ALTER。
 * 返回加列迁移的结果，让调用方能把「补了什么/为什么没补」写进报告（不吞证据）。
 */
export const applySqliteSchema = async (
  driver: SqliteDriverPort,
  options: ApplySchemaOptions = {},
): Promise<ApplySchemaResult> => {
  // 外键开关是连接级属性，必须在事务外开启；若已打开则跳过写入，避免无谓触发快照脏标记。
  let foreignKeysEnabled = false
  try {
    const fkStatement = await driver.prepare('PRAGMA foreign_keys')
    const fkRow = await fkStatement.get()
    foreignKeysEnabled = fkRow?.foreign_keys === 1
  } catch {
    foreignKeysEnabled = false
  }
  if (!foreignKeysEnabled) {
    await driver.exec('PRAGMA foreign_keys = ON')
  }

  if (options.fastIfCurrent === true && options.now === undefined) {
    const fastHit = await probeSchemaAlreadyCurrent(driver)
    if (fastHit !== null) {
      return fastHit
    }
  }

  // 把幂等 DDL、加列迁移、后置索引与版本登记合入单个事务：
  // Web 端从 58 次整库序列化/20 次 IDB 覆写降为最多 1 次，Native 端消除 20 次隐式 WAL 提交。
  return await driver.transaction(async (tx) => {
    const existingVersions = new Map<string, number>()
    try {
      const readVersions = await tx.prepare('SELECT table_name, schema_version FROM schema_tables')
      for (const row of await readVersions.all()) {
        if (typeof row.table_name === 'string' && typeof row.schema_version === 'number') {
          existingVersions.set(row.table_name, row.schema_version)
        }
      }
    } catch {
      // 首次建库时 schema_tables 尚不存在，走全量建表与登记。
    }

    for (const statement of SQLITE_SCHEMA_STATEMENTS) {
      if (statement === 'PRAGMA foreign_keys = ON') {
        continue
      }
      await tx.exec(statement)
    }
    const branchMigration = await migrateSessionBranchColumns(tx)
    const fileObjectsMigration = await migrateFileObjectsStoragePathColumn(tx)
    for (const statement of SQLITE_POST_MIGRATION_INDEX_STATEMENTS) {
      await tx.exec(statement)
    }

    const entriesToWrite =
      options.now !== undefined
        ? TABLE_SCHEMAS
        : TABLE_SCHEMAS.filter((entry) => existingVersions.get(entry.table) !== entry.version)
    if (entriesToWrite.length > 0) {
      const now = options.now === undefined ? Date.now() : options.now()
      const upsert = await tx.prepare(
        'INSERT OR REPLACE INTO schema_tables (table_name, schema_version, updated_at) VALUES (?, ?, ?)',
      )
      for (const entry of entriesToWrite) {
        await upsert.run([entry.table, entry.version, now])
      }
    }
    return { ...branchMigration, fileObjects: fileObjectsMigration }
  })
}
