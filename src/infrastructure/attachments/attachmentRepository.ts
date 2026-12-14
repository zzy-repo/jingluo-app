/**
 * 附件的 SQLite 仓储（W13-04 子项 D）—— 纯**映射 + SQL**，不含任何业务判断。
 *
 * 覆盖三张表（W13-04 明确划定的范围）：
 *   · `attachment_meta`  → `AttachmentPorts.readMeta / writeMeta / readServerId / saveServerId / deleteMeta`
 *   · `file_objects`     → `readOriginal / writeOriginal / deleteOriginal`
 *   · `attachment_texts` → `readParseProgress / saveParseProgress` + 解析文本缓存（`ParserCachePort`）
 *
 * 引用关系（`message_attachments`）**不在**本文件范围：它属于「消息 ↔ 附件」的引用面，
 * 已由 `storage/sqlite/repository.ts` 与 features 的 `refCounts.ts` 负责，这里再写一份就是第二套计数。
 *
 * 三条实现纪律：
 *  1. **保真靠 payload**：`attachment_meta` 的具名列是可查询投影，完整元数据另存 `payload` JSON。
 *     读回时以 `payload` 为准（认不出的字段一个都不丢），具名列只做交叉核对。
 *  2. **坏行不静默**：`payload` 不是合法 JSON、或缺必要字段 → **抛错**。把它当成空元数据继续
 *     渲染会让界面显示「未命名附件」，用户会以为文件没了。
 *  3. **写不覆盖别的列**：`INSERT OR REPLACE` 会先删行再插，`server_id` 这类由别的入口写的列
 *     必须**先读再带上**，否则一次 `writeMeta` 就把上传结果抹掉（这是最容易漏的一处）。
 *
 * 原件（`file_objects`，P0-02）：**不再直接读写 `bytes` 列**，一律走
 * `storage/sqlite/repository.ts` 导出的 `publishFileObject` / `writeFileObjectRow` /
 * `readFileObjectBytes` —— 那三个函数是「内容寻址仓 × 兼容窗口」的唯一口径：
 * 绑了仓（`options.objects`）→ 原件落仓、行里只有 `storage_path + sha256 + byte_length`；
 * 没绑仓 → 兼容窗口内的老路径，原件仍进 `bytes` 列。两条分支的判定只写在一处，
 * 这里再写一份就会出现「附件仓储认为在仓里、会话仓储认为在列里」这种撕裂。
 *
 * 已知的表结构局限（写在这里，避免下一个人以为是 bug）：
 *  · `attachment_texts` 没有 `cursor` / `carry_hex` 列。`ParseProgress` 的这两个字段是实现
 *    「取消后可继续」的关键，但 W13-04 不许改 `storage/**` 的 schema，所以这里把它们序列化进
 *    `content`（`parser_version` 用保留值 `parse-progress@1`，`char_count` 存 `cursor`）。
 *    后续应加真实列（见 `W13-04-REPORT.md` 的未覆盖项）；
 *  · `attachment_texts` 没有 `warnings` 列：缓存的解析结果读回来 `warnings` 为空数组
 *    （正文与版本是准的，只有「跳过了多少处嵌入对象」这类提示会丢）。
 */

import type { ParserCachePort, ParsedDocument } from '../../features/attachments/parserPort.js'
import type {
  AttachmentMeta,
  AttachmentPorts,
  ParseProgress,
  ParseProgressReadOptions,
} from '../../features/attachments/types.js'
import { assertSupportedSchemaVersion, tableSchemaVersion } from '../../../packages/infrastructure/src/storage/sqlite/dbSchema.js'
import { chunksOf, prepareCached, runMultiRowInsert, SQL_BIND_BATCH_LIMIT } from '../../../packages/infrastructure/src/storage/sqlite/batchStatements.js'
import type { SqlParams, SqlRow, SqlValue, SqliteDriverPort } from '../../../packages/infrastructure/src/storage/sqlite/driver.js'
import {
  LEGACY_BYTES_PLACEHOLDER,
  publishFileObject,
  readFileObjectBytes,
  writeFileObjectRow,
} from '../../../packages/infrastructure/src/storage/sqlite/repository.js'
import type { ContentStoreBinding, PublishedFileObject } from '../../../packages/infrastructure/src/storage/sqlite/repository.js'

/**
 * 进度行的 `parser_version`：`parse-progress@<parserVersion>`。
 *
 * 为什么必须带版本（回滚的硬前置）：`attachment_texts` 的主键是
 * `(attachment_id, parser_version)`，只有把「这一行是谁写的」编进键里，新旧解析器才会各占一行。
 * 此前这里是**一个全局常量** `parse-progress@1`，于是每份附件只有一行正文，新解析器一跑就
 * `INSERT OR REPLACE` 原地覆盖旧正文 —— 切回旧实现时读到的是新实现写的正文，而移动端原件
 * 不落 `file_objects`，旧产物没有第二份可恢复。
 *
 * `parser_version` 有 `CHECK (length > 0)`；`parse-progress@` 前缀保证进度行不会和解析结果行
 * （缓存键写进来的 `txt@1` / `docx@1` / `pdf@0`）撞。
 */
/** 进度行键前缀。 */
export const PARSE_PROGRESS_PREFIX = 'parse-progress@'

/** 版本拆分前的历史槽版本号：只有显式认领（`claimLegacySlot`）才读它。 */
export const LEGACY_PARSE_PROGRESS_VERSION = '1'

/** 进度行的 `parser_version` 键：`parse-progress@<版本>`（版本进主键 ⇒ 各版各占一行）。 */
export const parseProgressParserVersion = (parserVersion: string): string =>
  `${PARSE_PROGRESS_PREFIX}${parserVersion}`

/**
 * 拆分前的历史键 `parse-progress@1`（= 默认版本的行）。保留它是为了让「老数据」与
 * 「不带版本的旧调用」落在同一行上，不必迁移；默认版本见 `DEFAULT_PARSE_PROGRESS_VERSION`。
 */
export const PARSE_PROGRESS_PARSER_VERSION = parseProgressParserVersion(LEGACY_PARSE_PROGRESS_VERSION)

/**
 * 调用方没给版本时的默认版本。与 `@jingluo/core/assets` 的 `DEFAULT_PARSE_PROGRESS_VERSION`
 * 必须是同一个值（本文件是端口实现，那里是端口契约；两处一起改）。
 * 实现层也留默认值的唯一理由：`.mjs` 层面的调用（测试 / 手工脚本）不带版本时，行为必须与
 * 拆分前逐字一致，否则历史行会被当成「查不到」。
 */
const DEFAULT_PARSE_PROGRESS_VERSION = '1'

const requireString = (row: SqlRow, column: string, table: string): string => {
  const value = row[column]
  if (typeof value !== 'string') {
    throw new Error(`${table}.${column} 期望 TEXT，实际是 ${typeof value}（行被写坏了，不按空值继续）`)
  }
  return value
}

const optionalString = (row: SqlRow, column: string): string | undefined => {
  const value = row[column]
  return typeof value === 'string' ? value : undefined
}

const requireNumber = (row: SqlRow, column: string, table: string): number => {
  const value = row[column]
  if (typeof value !== 'number') {
    throw new Error(`${table}.${column} 期望 INTEGER，实际是 ${typeof value}`)
  }
  return value
}

const isImageMime = (mimeType: string): number => (mimeType.toLowerCase().startsWith('image/') ? 1 : 0)

/** 缓存键 `<sha256>@<parserVersion>` → (sha256, parserVersion)。注意版本里自己带 `@`（`txt@1`）。 */
const splitCacheKey = (key: string): { sha256: string; parserVersion: string } => {
  const at = key.indexOf('@')
  if (at <= 0 || at === key.length - 1) {
    throw new Error(`解析缓存键格式非法：${key}（应为 <sha256>@<parserVersion>）`)
  }
  return { sha256: key.slice(0, at), parserVersion: key.slice(at + 1) }
}

/** 附件 id 的口径：`att:<sha256>`（与 `add.ts` 一致；缓存键只能反推 id，所以这里必须同一套规则）。 */
const attachmentIdOfSha = (sha256: string): string => `att:${sha256}`

export type SqliteAttachmentRepository = {
  /** `features/attachments` 需要的存储端口 */
  readonly ports: AttachmentPorts
  /** 解析结果缓存（`attachment_texts`） */
  readonly textCache: ParserCachePort
}

export type SqliteAttachmentRepositoryOptions = {
  /** 写入 `created_at` / `updated_at` 的时钟（默认 `Date.now`） */
  readonly now?: () => number
  /**
   * 内容寻址原件仓（P0-02）。注入 → 原件落仓；不注入 → 兼容窗口内老路径（原件仍进 `bytes`）。
   * 必须与 `createSqliteSessionRepository` 绑同一个仓与同一个 `scopeId`，否则同一个附件
   * 会被两个入口写到不同作用域下（读回时找不到）。
   */
  readonly objects?: ContentStoreBinding
  /** 摘要算法（默认与仓储同一份 WebCrypto SHA-256）；只在绑定仓的写路径上用到。 */
  readonly hasher?: (bytes: Uint8Array) => Promise<string>
  /** Used with a transaction that proves the attachment ID has no original mapping. */
  readonly preserveExistingObjects?: boolean
}

export const createSqliteAttachmentRepository = (
  driver: SqliteDriverPort,
  options: SqliteAttachmentRepositoryOptions = {}
): SqliteAttachmentRepository => {
  const now = options.now ?? (() => Date.now())
  const objects = options.objects
  const metaVersion = tableSchemaVersion('attachment_meta')
  const textsVersion = tableSchemaVersion('attachment_texts')
  const attachmentLocks = new Map<string, Promise<void>>()

  /** 同一 attachmentId 的元数据/原件写操作按序串行，避免并发「先查后插」撞主键或交错覆盖。 */
  const serializeByAttachment = async <T>(attachmentId: string, task: () => Promise<T>): Promise<T> => {
    const previous = attachmentLocks.get(attachmentId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current)
    attachmentLocks.set(attachmentId, tail)
    try {
      await previous
      return await task()
    } finally {
      release()
      if (attachmentLocks.get(attachmentId) === tail) {
        attachmentLocks.delete(attachmentId)
      }
    }
  }

  /** `payload` 是保真层：写出时存整份元数据，读回时以它为准。 */
  const encodeMetaPayload = (meta: AttachmentMeta): string =>
    JSON.stringify({
      id: meta.id,
      name: meta.name,
      mimeType: meta.mimeType,
      size: meta.size,
      sha256: meta.sha256,
    })

  const decodeMetaPayload = (row: SqlRow, sha256FromObject: string | undefined): AttachmentMeta => {
    const payloadText = requireString(row, 'payload', 'attachment_meta')
    let parsed: unknown
    try {
      parsed = JSON.parse(payloadText)
    } catch (error) {
      throw new Error(
        `attachment_meta.payload 不是合法 JSON（id=${String(row.id)}）：${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
    if (typeof parsed !== 'object' || parsed === null) {
      throw new Error(`attachment_meta.payload 不是对象（id=${String(row.id)}）`)
    }
    const record = parsed as Record<string, unknown>
    const id = typeof record.id === 'string' && record.id !== '' ? record.id : requireString(row, 'id', 'attachment_meta')
    const name = typeof record.name === 'string' ? record.name : requireString(row, 'name', 'attachment_meta')
    const mimeType =
      typeof record.mimeType === 'string' ? record.mimeType : requireString(row, 'mime_type', 'attachment_meta')
    const size = typeof record.size === 'number' ? record.size : requireNumber(row, 'size', 'attachment_meta')
    // sha256 的权威来源是 `file_objects`；原件被释放后回落到 payload 登记的那份
    const sha256 =
      sha256FromObject ??
      (typeof record.sha256 === 'string' ? record.sha256 : '')
    return { id, name, mimeType, size, sha256 }
  }

  const readMeta = async (attachmentId: string): Promise<AttachmentMeta | undefined> => {
    const metaStatement = await driver.prepare(
      'SELECT id, name, size, is_image, mime_type, server_id, schema_version, payload FROM attachment_meta WHERE id = ?',
    )
    const row = await metaStatement.get([attachmentId])
    if (row === undefined) {
      return undefined
    }
    assertSupportedSchemaVersion('attachment_meta', requireNumber(row, 'schema_version', 'attachment_meta'))
    const objectStatement = await driver.prepare('SELECT sha256 FROM file_objects WHERE attachment_id = ?')
    const objectRow = await objectStatement.get([attachmentId])
    const sha256FromObject = objectRow === undefined ? undefined : requireString(objectRow, 'sha256', 'file_objects')
    return decodeMetaPayload(row, sha256FromObject)
  }

  const writeMeta = (meta: AttachmentMeta): Promise<void> =>
    serializeByAttachment(meta.id, async () => {
      // 先查再写，**不用 `INSERT OR REPLACE`**：REPLACE 先删行再插，行被 `message_attachments` 引用时
      // （外键 ON 的连接上是 `ON DELETE RESTRICT`；撤销时把前像写回来正是这种情形）会直接失败；
      // 同时 `server_id` 这类由别的入口写的列不在 UPDATE 的 SET 里，天然不会被抹掉。
      const existingStatement = await driver.prepare('SELECT id FROM attachment_meta WHERE id = ?')
      const existing = await existingStatement.get([meta.id])
      if (existing === undefined) {
        const insert = await driver.prepare(
          `INSERT INTO attachment_meta
           (id, name, size, is_image, mime_type, server_id, schema_version, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        await insert.run([
          meta.id,
          meta.name,
          meta.size,
          isImageMime(meta.mimeType),
          meta.mimeType,
          null,
          metaVersion,
          encodeMetaPayload(meta),
        ])
        return
      }
      const update = await driver.prepare(
        `UPDATE attachment_meta
            SET name = ?, size = ?, is_image = ?, mime_type = ?, schema_version = ?, payload = ?
          WHERE id = ?`,
      )
      await update.run([
        meta.name,
        meta.size,
        isImageMime(meta.mimeType),
        meta.mimeType,
        metaVersion,
        encodeMetaPayload(meta),
        meta.id,
      ])
    })

  /**
   * 读原件：`storage_path` 非空 → 内容寻址仓；为空 → 兼容窗口内的 `bytes` 列（老行）。
   * 分流判定只在 `readFileObjectBytes` 一处（见文件头）；这里拿到的已经是独立副本。
   */
  const readOriginal = async (attachmentId: string): Promise<Uint8Array | undefined> => {
    const stored = await readFileObjectBytes(driver, objects, attachmentId)
    return stored === undefined ? undefined : stored.bytes
  }

  /**
   * 写原件。**摘要口径**：`sha256` 仍以调用方给的元数据为准（这里不另立第二套算法）；但绑了仓
   * 之后落盘必然要算一次摘要，于是顺手核对「仓算出来的摘要」与「元数据登记的摘要」是否一致 ——
   * 不一致就是元数据与字节对不上，登记下去只会产生一条永远读不对的坏行，必须当场失败。
   *
   * 写入顺序照 P0-02：**先落盘后提交引用**（`publishFileObject` 内部含回读校验），
   * 行里只写 `storage_path`；未绑仓时行为与 v1 逐字一致（原件进 `bytes`）。
   */
  const writeOriginal = (attachmentId: string, bytes: Uint8Array): Promise<void> =>
    serializeByAttachment(attachmentId, async () => {
      const metaStatement = await driver.prepare('SELECT name, mime_type, payload FROM attachment_meta WHERE id = ?')
      const metaRow = await metaStatement.get([attachmentId])
      if (metaRow === undefined) {
        // 外键会拦，但报错信息远不如这一句清楚（缺元数据时先写元数据是有序要求的）
        throw new Error(`writeOriginal：attachment_meta 里没有 ${attachmentId}（必须先写元数据再写原件）`)
      }
      const mimeType = requireString(metaRow, 'mime_type', 'attachment_meta')
      const payload = JSON.parse(requireString(metaRow, 'payload', 'attachment_meta')) as Record<string, unknown>
      const sha256 = typeof payload.sha256 === 'string' ? payload.sha256 : ''
      if (sha256 === '') {
        throw new Error(`writeOriginal：${attachmentId} 的 payload 里没有 sha256，无法登记原件摘要`)
      }
      let publication: { preserveExisting: true; requireExisting: boolean } | undefined
      if (options.preserveExistingObjects === true) {
        const mappings = await (await driver.prepare('SELECT storage_path FROM file_objects WHERE sha256 = ?')).all([sha256])
        publication = {
          preserveExisting: true,
          requireExisting: mappings.some(({ storage_path }) => typeof storage_path === 'string' && storage_path !== ''),
        }
      }
      const published = await publishFileObject(bytes, options.hasher, objects, `附件 ${attachmentId} 的原件`, publication, sha256)
      if (objects !== undefined && published.sha256 !== sha256) {
        throw new Error(
          `writeOriginal：${attachmentId} 的原件摘要 ${published.sha256} 与 payload 登记的 ${sha256} 不符（元数据与字节对不上，拒绝登记）`,
        )
      }
      await writeFileObjectRow(driver, {
        attachmentId,
        mimeType,
        bytes,
        // 未绑仓时以 payload 登记的摘要为准（v1 行为不变）；绑仓时上面已核对两者相等。
        published: objects === undefined ? { ...published, sha256 } : published,
        createdAt: now(),
      })
    })

  const deleteOriginal = async (attachmentId: string): Promise<void> => {
    const statement = await driver.prepare('DELETE FROM file_objects WHERE attachment_id = ?')
    await statement.run([attachmentId])
  }

  /**
   * 删除**本次事务新建的**附件元数据行（撤销「本次新增的记录」）。
   *
   * 顺序是硬约束（与 `schema.ts` 的外键方向一致：`message_attachments` 指向 `attachment_meta`，
   * 且是 `ON DELETE RESTRICT`）：
   *   1. **先看引用**：还有消息引用这份附件（引用计数 > 0）就**拒绝** —— 外键会拦，但更重要的
   *      原因是语义：发出去的消息里那份附件不能凭空消失。撤销只撤「本次新建」的行，
   *      这种行不会带着别人的引用；
   *   2. **再删子行，最后删元数据行**：`file_objects` / `attachment_texts` 虽然写了
   *      `ON DELETE CASCADE`，但**不依赖它**：内存驱动 / 未来换库时级联不生效，
   *      残留行就是「指向不存在元数据的幽灵原件」，读路径会读到一份没有主人的字节；
   *   3. **仓里的对象一个字节都不动**：同一 sha256 可能还被别的行登记，也可能落在
   *      保护窗口内（P0-05：提交后旧原件不提前回收）。无人引用之后由 GC 的
   *      `sweepUnreferenced`（存活集合 = 主库仍被引用的 sha256）统一回收 ——
   *      单条删除路径自己去删仓里的对象，就成了「原件丢失」的另一条入口。
   *
   * 幂等：不存在的 id 视为已删除（撤销可能重试）。
   */
  const deleteMeta = async (attachmentId: string): Promise<void> => {
    // 数引用用 `all()` 而不是 `COUNT(*)`：驱动只管「拿行」，聚合函数在替身驱动上没有保证
    // （真机上 SQLite 当然支持，但这行代码必须两个驱动都跑得出同一个结论）。
    const refStatement = await driver.prepare('SELECT message_key FROM message_attachments WHERE attachment_id = ?')
    const refCount = (await refStatement.all([attachmentId])).length
    if (refCount > 0) {
      throw new Error(
        `deleteMeta：${attachmentId} 仍被 ${refCount} 条消息引用，拒绝删除元数据（先摘引用，否则消息里的附件会凭空消失）`,
      )
    }
    const textsStatement = await driver.prepare('DELETE FROM attachment_texts WHERE attachment_id = ?')
    await textsStatement.run([attachmentId])
    const objectStatement = await driver.prepare('DELETE FROM file_objects WHERE attachment_id = ?')
    await objectStatement.run([attachmentId])
    const metaStatement = await driver.prepare('DELETE FROM attachment_meta WHERE id = ?')
    await metaStatement.run([attachmentId])
  }

  const readServerId = async (attachmentId: string): Promise<string | undefined> => {
    const statement = await driver.prepare('SELECT server_id FROM attachment_meta WHERE id = ?')
    const row = await statement.get([attachmentId])
    if (row === undefined) {
      return undefined
    }
    return optionalString(row, 'server_id')
  }

  const saveServerId = async (attachmentId: string, serverId: string): Promise<void> => {
    const statement = await driver.prepare('UPDATE attachment_meta SET server_id = ? WHERE id = ?')
    const result = await statement.run([serverId, attachmentId])
    if (result.changes === 0) {
      throw new Error(`saveServerId：attachment_meta 里没有 ${attachmentId}（不能给不存在的附件挂服务端 id）`)
    }
  }

  /** 进度行 → `ParseProgress`。`content` 里是 JSON（见文件头的表结构局限）。 */
  const decodeProgressRow = (attachmentId: string, row: SqlRow): ParseProgress => {
    assertSupportedSchemaVersion('attachment_texts', requireNumber(row, 'schema_version', 'attachment_texts'))
    const content = optionalString(row, 'content')
    if (content === undefined) {
      throw new Error(`attachment_texts 的进度行缺 content（attachment_id=${attachmentId}）`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(content)
    } catch (error) {
      throw new Error(
        `attachment_texts 的进度行不是合法 JSON（attachment_id=${attachmentId}）：${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
    const record = parsed as Record<string, unknown>
    return {
      attachmentId,
      cursor: requireNumber(row, 'char_count', 'attachment_texts'),
      text: typeof record.text === 'string' ? record.text : '',
      carryHex: typeof record.carryHex === 'string' ? record.carryHex : '',
      done: record.done === true,
    }
  }

  /**
   * 读进度：**只读精确版本槽** `parse-progress@<parserVersion>`。
   *
   * 为什么不做「查不到就回落任意 parse-progress@% 行」：那是把别的解析器写的正文当成这一版的
   * 缓存命中。两版解码算法不同，正文与游标不能互换 —— 拿 v1 的半截游标去续跑 v2，产出的是
   * 拼接垃圾，而界面上看起来像「解析成功」。缺失就是缺失，调用方自己决定从头解析。
   *
   * 唯一例外是**显式认领历史槽**（`options.claimLegacySlot === true`）：版本拆分之前所有进度
   * 都写在 `parse-progress@1`，只有显式要，才会去读那个旧键，并且返回的 `ParseProgress` 会带上
   * `parserVersion: '1'` —— 让调用方看得见「这段正文来自旧版本」，不会把它写回当前版本的键下。
   * 认领**只读不写**：不搬行、不改键，回切旧实现时旧行原样还在。
   */
  const readParseProgress = async (
    attachmentId: string,
    parserVersion: string = DEFAULT_PARSE_PROGRESS_VERSION,
    options: ParseProgressReadOptions = {},
  ): Promise<ParseProgress | undefined> => {
    const statement = await driver.prepare(
      'SELECT char_count, content, schema_version FROM attachment_texts WHERE attachment_id = ? AND parser_version = ?',
    )
    const exactRow = await statement.get([attachmentId, parseProgressParserVersion(parserVersion)])
    if (exactRow !== undefined) {
      return decodeProgressRow(attachmentId, exactRow)
    }
    if (options.claimLegacySlot !== true || parserVersion === LEGACY_PARSE_PROGRESS_VERSION) {
      return undefined
    }
    const legacyRow = await statement.get([attachmentId, PARSE_PROGRESS_PARSER_VERSION])
    return legacyRow === undefined
      ? undefined
      : { ...decodeProgressRow(attachmentId, legacyRow), parserVersion: LEGACY_PARSE_PROGRESS_VERSION }
  }

  /**
   * 写进度。版本口径与读一致：**不同解析器写不同行，互不覆盖**
   * （主键 `(attachment_id, parser_version)` 本就支持多行并存，见 dbSchema.ts 的 attachment_texts）。
   */
  const saveParseProgress = async (
    progress: ParseProgress,
    parserVersion: string = DEFAULT_PARSE_PROGRESS_VERSION,
  ): Promise<void> => {
    const insert = await driver.prepare(
      `INSERT OR REPLACE INTO attachment_texts
       (attachment_id, parser_version, status, char_count, content, updated_at, schema_version)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    const params: SqlParams = [
      progress.attachmentId,
      parseProgressParserVersion(parserVersion),
      // 'skipped' 是「这行不是解析结果」的准确表达（'ok' 要求 content 非空，语义也不对）
      'skipped',
      progress.cursor,
      JSON.stringify({ text: progress.text, carryHex: progress.carryHex, done: progress.done }),
      now(),
      textsVersion,
    ]
    await insert.run(params)
  }

  const writeMetaBatch = async (metas: readonly AttachmentMeta[]): Promise<void> => {
    if (metas.length === 0) {
      return
    }
    if (metas.length === 1) {
      await writeMeta(metas[0] as AttachmentMeta)
      return
    }
    const deduped = new Map<string, AttachmentMeta>()
    for (const meta of metas) {
      deduped.set(meta.id, meta)
    }
    const ids = [...deduped.keys()]
    const existingIds = new Set<string>()
    for (const chunk of chunksOf(ids, SQL_BIND_BATCH_LIMIT)) {
      const placeholders = chunk.map(() => '?').join(', ')
      const stmt = await prepareCached(driver, `SELECT id FROM attachment_meta WHERE id IN (${placeholders})`)
      for (const row of await stmt.all(chunk)) {
        if (typeof row.id === 'string') {
          existingIds.add(row.id)
        }
      }
    }
    const insertRows: SqlValue[][] = []
    let updateStmt: Awaited<ReturnType<typeof driver.prepare>> | null = null
    for (const meta of deduped.values()) {
      if (!existingIds.has(meta.id)) {
        insertRows.push([
          meta.id,
          meta.name,
          meta.size,
          isImageMime(meta.mimeType),
          meta.mimeType,
          null,
          metaVersion,
          encodeMetaPayload(meta),
        ])
      } else {
        updateStmt ??= await prepareCached(
          driver,
          `UPDATE attachment_meta
              SET name = ?, size = ?, is_image = ?, mime_type = ?, schema_version = ?, payload = ?
            WHERE id = ?`,
        )
        await updateStmt.run([
          meta.name,
          meta.size,
          isImageMime(meta.mimeType),
          meta.mimeType,
          metaVersion,
          encodeMetaPayload(meta),
          meta.id,
        ])
      }
    }
    if (insertRows.length > 0) {
      await runMultiRowInsert(
        driver,
        'INSERT INTO attachment_meta (id, name, size, is_image, mime_type, server_id, schema_version, payload) VALUES',
        8,
        insertRows,
      )
    }
  }

  const prepublishOriginals = async (
    items: readonly { readonly id: string; readonly sha256: string; readonly bytes: Uint8Array }[],
    requireExistingShas?: ReadonlySet<string>,
  ): Promise<Map<string, PublishedFileObject>> => {
    const out = new Map<string, PublishedFileObject>()
    if (items.length === 0) {
      return out
    }
    const bySha = new Map<string, PublishedFileObject>()
    for (const item of items) {
      if (item.sha256 === '') {
        throw new Error(`writeOriginal：${item.id} 的 payload 里没有 sha256，无法登记原件摘要`)
      }
      if (objects !== undefined) {
        const cached = bySha.get(item.sha256)
        if (cached !== undefined && cached.byteLength === item.bytes.byteLength) {
          out.set(item.id, cached)
          continue
        }
      }
      const publication =
        options.preserveExistingObjects === true
          ? { preserveExisting: true as const, requireExisting: requireExistingShas?.has(item.sha256) === true }
          : undefined
      const published = await publishFileObject(item.bytes, options.hasher, objects, `附件 ${item.id} 的原件`, publication, item.sha256)
      if (objects !== undefined && published.sha256 !== item.sha256) {
        throw new Error(
          `writeOriginal：${item.id} 的原件摘要 ${published.sha256} 与 payload 登记的 ${item.sha256} 不符（元数据与字节对不上，拒绝登记）`,
        )
      }
      const finalPublished = objects === undefined ? { ...published, sha256: item.sha256 } : published
      if (objects !== undefined) {
        bySha.set(item.sha256, finalPublished)
      }
      out.set(item.id, finalPublished)
    }
    return out
  }

  const writePublishedOriginalsBatch = async (
    items: readonly {
      readonly attachmentId: string
      readonly mimeType: string
      readonly bytes: Uint8Array
      readonly published: PublishedFileObject
    }[],
  ): Promise<void> => {
    if (items.length === 0) {
      return
    }
    const ids = items.map((item) => item.attachmentId)
    const existingIds = new Set<string>()
    for (const chunk of chunksOf(ids, SQL_BIND_BATCH_LIMIT)) {
      const placeholders = chunk.map(() => '?').join(', ')
      const stmt = await prepareCached(driver, `SELECT attachment_id FROM file_objects WHERE attachment_id IN (${placeholders})`)
      for (const row of await stmt.all(chunk)) {
        if (typeof row.attachment_id === 'string') {
          existingIds.add(row.attachment_id)
        }
      }
    }
    const createdAt = now()
    const insertRows: SqlValue[][] = []
    for (const item of items) {
      const bytesValue = item.published.storagePath === null ? item.bytes : LEGACY_BYTES_PLACEHOLDER
      if (!existingIds.has(item.attachmentId)) {
        insertRows.push([
          item.attachmentId,
          item.published.sha256,
          item.published.byteLength,
          item.mimeType,
          bytesValue,
          item.published.storagePath,
          createdAt,
        ])
      } else {
        await writeFileObjectRow(driver, {
          attachmentId: item.attachmentId,
          mimeType: item.mimeType,
          bytes: item.bytes,
          published: item.published,
          createdAt,
        })
      }
    }
    if (insertRows.length > 0) {
      await runMultiRowInsert(
        driver,
        'INSERT INTO file_objects (attachment_id, sha256, byte_length, mime_type, bytes, storage_path, created_at) VALUES',
        7,
        insertRows,
      )
    }
  }

  const ports: AttachmentPorts = {
    readMeta,
    writeMeta,
    readOriginal,
    writeOriginal,
    deleteOriginal,
    deleteMeta,
    readParseProgress,
    saveParseProgress,
    readServerId,
    saveServerId,
  }
  Object.defineProperties(ports, {
    writeMetaBatch: { value: writeMetaBatch, enumerable: false },
    prepublishOriginals: { value: prepublishOriginals, enumerable: false },
    writePublishedOriginalsBatch: { value: writePublishedOriginalsBatch, enumerable: false },
    __batchWriteMetaOwner: { value: writeMeta, enumerable: false },
    __batchWriteOriginalOwner: { value: writeOriginal, enumerable: false },
    __hasBoundContentStore: { value: objects !== undefined, enumerable: false },
  })

  /**
   * 解析文本缓存：键 `<sha256>@<parserVersion>`，行落在 `attachment_texts`
   * （`attachment_id = att:<sha256>`，`parser_version` = 版本，`status='ok'`，`content` = 正文）。
   */
  const textCache: ParserCachePort = {
    read: async (key) => {
      const { sha256, parserVersion } = splitCacheKey(key)
      const statement = await driver.prepare(
        'SELECT status, char_count, content, schema_version FROM attachment_texts WHERE attachment_id = ? AND parser_version = ?',
      )
      const row = await statement.get([attachmentIdOfSha(sha256), parserVersion])
      if (row === undefined) {
        return undefined
      }
      assertSupportedSchemaVersion('attachment_texts', requireNumber(row, 'schema_version', 'attachment_texts'))
      const status = requireString(row, 'status', 'attachment_texts')
      if (status !== 'ok') {
        // 失败 / 跳过的行不是缓存命中：重试逻辑只看命中与否，把失败读成命中会永久锁死
        return undefined
      }
      const content = optionalString(row, 'content')
      if (content === undefined) {
        throw new Error(`attachment_texts 的 ok 行缺 content（attachment_id=${attachmentIdOfSha(sha256)}）`)
      }
      const document: ParsedDocument = {
        parserId: parserVersion.split('@')[0] ?? parserVersion,
        parserVersion,
        sha256,
        text: content,
        // 表里没有 warnings 列（见文件头）：缓存命中时这一项为空，正文与版本不受影响
        warnings: [],
      }
      return document
    },
    write: async (key, document) => {
      const { sha256, parserVersion } = splitCacheKey(key)
      const insert = await driver.prepare(
        `INSERT OR REPLACE INTO attachment_texts
         (attachment_id, parser_version, status, char_count, content, updated_at, schema_version)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      await insert.run([
        attachmentIdOfSha(sha256),
        parserVersion,
        'ok',
        document.text.length,
        document.text,
        now(),
        textsVersion,
      ])
    },
  }

  return { ports, textCache }
}
