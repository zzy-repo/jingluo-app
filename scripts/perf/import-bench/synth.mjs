/**
 * `scripts/perf/import-bench` 的**样本生成器**：造一份旧版鲸落备份（三件套里的两件：主归档 + 清单）。
 *
 * ## 造的是「格式真的那份」，不是自造格式
 *
 * 样本必须能被**生产读取端**判成 `state:'valid'`（`legacyBackupArchive.ts:readLegacyBackupSet`），
 * 否则后面所有阶段量的都是一条假链路。所以形状逐条照该文件头部的格式说明：
 *
 * ```text
 * b-YYYYMMDDTHHMMSSmmmZ.zip               主归档（STORE）：第一个条目必须是 manifest.json
 *   manifest.json                          {"export_format_version":3}
 *   chat_sessions/<sessionId>.json        每条会话一个文件
 *   chat_session_index.json               SessionIndexEntry[]
 *   chat_sessions/<sid>_files/<fid>_<n>   消息里 is_image:true 的原件字节
 * b-YYYYMMDDTHHMMSSmmmZ.manifest.json     清单（backup_format_version:1 / verified:true / sha256）
 * ```
 *
 * 本基准**不生成** `.attachments.zip`（文档附件包）：主归档里的图片原件走的是同一条字节通道
 * （`files.blob` → 导出器 sha256 → `file_objects` 写入 → 读回再 sha256），而文档包的元数据行
 * 还要跨「附件 id / 内容寻址 localPath」两条主键，属于另一个待定位维度，见
 * `docs/perf/import-bench.md` 的「未覆盖」一节。
 *
 * ## 合成内容一律是占位符
 *
 * 会话标题 `session-0001`、文件名 `sample-0001.png`、正文 `lorem ipsum 基准样本 ` 重复填充。
 * **没有任何真实数据**：这里不读用户的备份、不落正文、报告里也不出现任何内容或文件名
 * （JSON 只有计数与字节数）。
 *
 * ## 确定性
 *
 * 全部由固定种子（mulberry32）与固定参数派生，**不碰 `Math.random` / `Date.now`**：
 * 同一组参数重复生成，字节逐字节相同（时间戳都钉在 `T0`）。
 */
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { writeStoreZip } from './zip-store.mjs'

/** 所有合成时间都钉在这里（不是 `Date.now()`：样本必须可复现）。 */
export const T0 = 1_700_000_000_000

/** 备份 id 的形态由旧壳决定（`b-YYYYMMDDTHHMMSSmmmZ`）。id 固定 = 样本固定。 */
export const BACKUP_ID = 'b-20240102T030405006Z'

const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')
const iso = (ms) => new Date(ms).toISOString()

/** mulberry32：确定性 PRNG（基准脚本不受 ARCH-PURE-NONDET 管，但可复现性是硬要求）。 */
export const mulberry32 = (seed) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 正文填充物：固定片段的重复，长度可调（评的是「消息条数 × 每条约多少字符」的成本，不是文案）。 */
const fillerOf = (chars) => {
  const unit = 'lorem ipsum 基准样本 '
  let text = ''
  while (text.length < chars) {
    text += unit
  }
  return text.slice(0, chars)
}

/** 原件字节：确定性填充（不是随机数、不是真实文件）。 */
const bytesOf = (length, seedByte) => {
  const bytes = new Uint8Array(length)
  const rng = mulberry32(0x51ed_0000 ^ (seedByte >>> 0))
  for (let index = 0; index < length; index += 1) {
    bytes[index] = (index * 31 + seedByte + Math.floor(rng() * 8)) & 0xff
  }
  return bytes
}

/**
 * 生成一份合成备份并落盘（落盘是为了让「选档/读取」阶段量的是真 fs 读，而不是内存里搬运）。
 *
 * ## 为什么附件按「每会话条数」而不是「总数」分配
 *
 * 「大量已存在」这个形态靠**先导一份前缀归档再导全量**来构造（重复导入比例）。前缀归档里的
 * 第 1..k 条会话必须与全量归档里同名会话**逐字节同内容**，否则合并判定会判成 `copy` 而不是
 * `reuse`，形态就不是「已存在」了。所以每条会话的分到的原件只取决于**会话序号**：
 * 第 i 条会话的第 j 条原件 id 是 `f-s-00i-j`、字节由 `(i, j)` 播种 —— 与前缀长度无关。
 *
 * 于是总原件数 = `sessions × attachmentsPerSession`（`attachmentsPerSession` 会被
 * 「每会话用户消息数」截断），报告里两个数都写出来。
 *
 * ## `sharedOriginals`：让多条登记项指向同一份字节
 *
 * 默认播种（`seedByte + i*31 + j`）让**每条登记项都是不同字节**，于是 `file_objects` 里
 * 有多少行就有多少个互不相同的物理对象 —— 内容寻址的去重、读回阶段的「同一物理对象只真校验
 * 一次」全部拿不到任何收益。这不是实现问题，是**样本里根本没有重复**。
 *
 * 给了 `sharedOriginals = K > 0` 时，第 (i,j) 条登记项的字节改由
 * `(i*perSession + j) % K` 播种：全样本只有 **K 份互不相同的字节**，其余登记项逐字节引用它们
 * 中的一份。登记项 id / 文件名仍然各不相同（`file_objects` 仍是 N 行），只是内容重复。
 * 这样「N 条登记 / K 个物理对象」才是被测量对象。
 *
 * @param {object} input
 * @param {string} input.outDir             写到哪个目录（调用方给临时目录）
 * @param {number} input.sessions           会话数
 * @param {number} input.messagesPerSession 每会话消息数（偶数、≥2）
 * @param {number} input.attachmentsPerSession 每条会话挂几个原件（0 = 不带原件）
 * @param {number} input.attachmentBytes    单个原件的字节数
 * @param {number} [input.contentChars]     每条消息正文约多少字符
 * @param {number} [input.seedByte]         原件字节的种子
 * @param {number} [input.sharedOriginals]  只生成这么多份互不相同的字节（0 = 每条登记项各一份）
 * @returns {Promise<{ dir: string, files: readonly {name: string, sizeBytes: number, mtimeMs: number}[], archiveName: string,
 *   manifestName: string, setId: string, counts: { sessions: number, messages: number, originals: number, originalBytes: number },
 *   zipBytes: number, manifestBytes: number, originalsBytes: number }>}
 */
export const buildSyntheticBackup = async ({
  outDir,
  sessions,
  messagesPerSession,
  attachmentsPerSession = 0,
  attachmentBytes = 0,
  contentChars = 64,
  seedByte = 7,
  sharedOriginals = 0,
}) => {
  if (sessions < 1) throw new Error('sessions 必须 ≥ 1')
  if (messagesPerSession < 2 || messagesPerSession % 2 !== 0) throw new Error('messagesPerSession 必须是偶数且 ≥ 2')
  if (!Number.isInteger(sharedOriginals) || sharedOriginals < 0) throw new Error('sharedOriginals 必须是非负整数')
  const sessionIds = Array.from({ length: sessions }, (_, index) => `s-${String(index + 1).padStart(4, '0')}`)
  const perSession = Math.min(attachmentsPerSession, Math.ceil(messagesPerSession / 2))
  const text = fillerOf(contentChars)

  /** 每条会话的组织：第 j 个 user 消息挂第 j 条原件（j < perSession）。 */
  const archiveEntries = []
  const indexEntries = []
  let messageCount = 0
  let originalsSeen = 0
  let originalBytes = 0

  /**
   * `sharedOriginals > 0`：预先生成 K 份互不相同的字节，登记项按**全局序号**取用。
   *
   * 一次生成（而不是每次现算）是为了能在生成时就断言「K 份真的互不相同」：
   * `bytesOf` 的填充函数带一点 PRNG 噪声，理论上不排除两两撞上；真撞上就当场抛错，
   * 而不是让「物理对象数」在报告里悄悄多出几个、把复用率算错。
   */
  const sharedBlobs =
    sharedOriginals > 0 ? Array.from({ length: sharedOriginals }, (_, k) => bytesOf(attachmentBytes, seedByte + k * 31)) : null
  if (sharedBlobs !== null && attachmentBytes > 0 && new Set(sharedBlobs.map((bytes) => sha256Hex(bytes))).size !== sharedOriginals) {
    throw new Error(`sharedOriginals：生成的 ${sharedOriginals} 份字节里有重复`)
  }
  /** 第 (sessionIndex, attachedHere) 条登记项的字节：默认每条各一份，`sharedOriginals` 模式下轮流引用 K 份。 */
  const bytesAt = (sessionIndex, attachedHere, ordinal) =>
    sharedBlobs === null ? bytesOf(attachmentBytes, seedByte + sessionIndex * 31 + attachedHere) : sharedBlobs[ordinal % sharedOriginals]

  const manifestEntry = { path: 'manifest.json', bytes: new TextEncoder().encode('{"export_format_version":3}') }

  for (const [sessionIndex, sessionId] of sessionIds.entries()) {
    const messages = []
    let attachedHere = 0
    for (let ordinal = 0; ordinal < messagesPerSession; ordinal += 1) {
      const messageId = ordinal + 1
      const isUser = ordinal % 2 === 0
      const insertedAt = iso(T0 + sessionIndex * 1_000_000 + ordinal * 1_000)
      const fragments = []
      if (isUser) {
        fragments.push({ type: 'REQUEST', content: text })
        if (attachedHere < perSession) {
          const fileId = `f-${sessionId}-${attachedHere + 1}`
          const fileName = `sample-${sessionId}-${attachedHere + 1}.png`
          // 全局序号（跨会话连续）决定引用哪一份共享字节；`sharedOriginals===0` 时退化为逐条各一份。
          const bytes = bytesAt(sessionIndex, attachedHere, sessionIndex * perSession + attachedHere)
          const exportPath = `chat_sessions/${sessionId}_files/${fileId}_${fileName}`
          archiveEntries.push({ path: exportPath, bytes })
          originalsSeen += 1
          originalBytes += bytes.byteLength
          attachedHere += 1
          fragments.push({
            type: 'FILE',
            files: [{ id: fileId, file_name: fileName, file_size: bytes.byteLength, is_image: true, export_path: exportPath }],
          })
        }
      } else {
        fragments.push({ type: 'RESPONSE', content: text })
      }
      messages.push({
        id: messageId,
        parent_id: messageId === 1 ? null : messageId - 1,
        role: isUser ? 'USER' : 'ASSISTANT',
        status: 'FINISHED',
        thinking_enabled: false,
        search_enabled: false,
        inserted_at: insertedAt,
        fragments,
      })
      messageCount += 1
    }
    archiveEntries.push({
      path: `chat_sessions/${sessionId}.json`,
      bytes: new TextEncoder().encode(
        JSON.stringify({
          id: sessionId,
          title: `session-${String(sessionIndex + 1).padStart(4, '0')}`,
          current_message_id: messagesPerSession,
          inserted_at: iso(T0 + sessionIndex * 1_000_000),
          updated_at: iso(T0 + sessionIndex * 1_000_000 + messagesPerSession * 1_000),
          messages,
          branch_of: null,
        }),
      ),
    })
    indexEntries.push({
      id: sessionId,
      title: `session-${String(sessionIndex + 1).padStart(4, '0')}`,
      updated_at: iso(T0 + sessionIndex * 1_000_000 + messagesPerSession * 1_000),
    })
  }
  archiveEntries.push({
    path: 'chat_session_index.json',
    bytes: new TextEncoder().encode(JSON.stringify(indexEntries)),
  })

  // 生产读取端要求主归档第一个条目就是 manifest.json（`readArchiveContent` 硬校验）。
  const zip = writeStoreZip([manifestEntry, ...archiveEntries])
  const manifest = {
    backup_format_version: 1,
    id: BACKUP_ID,
    created_at_utc: iso(T0),
    archive: { name: `${BACKUP_ID}.zip`, size_bytes: zip.byteLength, sha256: sha256Hex(zip) },
    data_summary: { sessions, attachments: originalsSeen, messages: messageCount },
    attachments: null,
    origin: 'auto',
    verified: true,
  }
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest))

  await mkdir(outDir, { recursive: true })
  const archiveName = manifest.archive.name
  const manifestName = `${BACKUP_ID}.manifest.json`
  await writeFile(path.join(outDir, archiveName), zip)
  await writeFile(path.join(outDir, manifestName), manifestBytes)

  return {
    dir: outDir,
    setId: BACKUP_ID,
    archiveName,
    manifestName,
    files: [
      { name: manifestName, sizeBytes: manifestBytes.byteLength, mtimeMs: T0 },
      { name: archiveName, sizeBytes: zip.byteLength, mtimeMs: T0 },
    ],
    counts: {
      sessions,
      messages: messageCount,
      originals: originalsSeen,
      originalBytes,
      /**
       * 互不相同的底层字节份数。默认形态下等于 `originals`（每条登记项各一份）；
       * `sharedOriginals>0` 时等于 K —— 报告据此说清「N 条登记 / K 个物理对象」。
       */
      distinctOriginals: sharedBlobs === null ? originalsSeen : Math.min(sharedOriginals, originalsSeen),
    },
    zipBytes: zip.byteLength,
    manifestBytes: manifestBytes.byteLength,
    originalsBytes: originalBytes,
  }
}