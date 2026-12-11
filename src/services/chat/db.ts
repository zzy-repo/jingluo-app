/**
 * 会话仓储门面（Monorepo 解耦 Phase 3 · P3-i 的 IDB 切片）。
 *
 * 真源已迁到 `packages/infrastructure/src/storage/idb/idbSessionRepository.ts`：schema（v12–v15 升级）、
 * 连接单例、以及「读写会话 / 摘要 / 原件」的仓储事务都在那里。本文件只留三样东西：
 *   ① 域口径映射（摘要怎么算、哪些原件被引用、落盘前怎么归一化、置顶键怎么长）—— 注入给
 *      基础设施包的 `IdbSessionMapper`，好让 `packages/infrastructure` 不必知道 `Session` 是什么；
 *   ② 尚未切片的启动闸门 `runChatBoot` 与迁移 journal（下一刀）；
 *   ③ 历史导入暂存（`clearStaging` / `commitStaging` / `mergeStaging`）与应用素材读写（再下一刀）。
 *
 * **导出签名一个都没变**：10 处调用方 + 11 条测试按名字 import 本模块（`src/main.tsx`、`store.ts`、
 * `background.ts`、`backup.ts`、`appAssets.ts`、`runtimeInfoPort.ts` …），且
 * `chat/sessionRepository.ts` 的 `DbModuleSatisfiesSessionRepository` 在编译期钉住整模块形状。
 * 门面写法与 Phase 2 迁解析器时一致（`export *` 转发 + 本地补齐 `export *` 表达不了的部分，
 * 见 `src/infrastructure/attachments/parsers/*.ts`）。
 */
export * from '../../../packages/infrastructure/src/storage/idb/index.js'

import {
  abortChatTransaction as abortTransaction,
  CHAT_DB_NAME,
  createIdbSessionRepository,
  DB_VERSION,
  getChatIdb,
  openChatIdbWithoutVersion,
  type ChatIdb,
  type StoredAsset,
} from '../../../packages/infrastructure/src/storage/idb/index.js'
import { createId } from '../../utils/id.js'
import {
  planMerge,
  type MergePlan,
  type MergePolicy,
  type SessionRef,
} from './history/mergeSessions.js'
import { utf8, webCryptoSha256 } from './protection/canonical.js'
import { currentCompactionScopeId, dropCompactionBySession } from './compaction/compactionScope.js'
import {
  bootContinuation,
  decideBoot,
  mayInitializeEmptyDatabase,
  refuseBoot,
  type BootContinuation,
  type BootPorts,
} from './storage/migration/boot.js'
import { databaseExists } from './storage/migration/idbPorts.js'
import { beginAttempt, emptyJournal, finishAttempt, writeJournal } from './storage/migration/journal.js'
import type { Checksum, StorageWitness, TextStore } from './storage/migration/ports.js'
import { writeStateFile } from './storage/migration/state.js'
import type { LaunchDecision, MigrationFailure } from './storage/migration/types.js'
import { assertSessionTimestamps, requireIntegerTimestamp, withoutUndefined } from './storage/integrity.js'
import type { StoredFile } from './storage/sessionRepository.js'
import { toSessionSummary, type Session, type SessionSummary } from './types.js'


/** 文件原件按附件的本地 id 存储，所有引用同一 id 的消息共用一份；用于缩略图、打开查看，以及没有 serverId 时补传。类型定义迁至 storage/，此处再导出。 */
export type { StoredFile }

/** 文件引用留在摘要中，删除会话时通过索引判断原件是否仍被引用。 */
type StoredSessionSummary = SessionSummary & { fileIds: string[] }

/** 会话引用的本地原件 id（去重）：删除会话时判断原件是否还有主，增量导入时判断要搬哪些原件。 */
const referencedFileIds = (session: Session): string[] => [
  ...new Set(
    session.messages.flatMap((message) =>
      message.role === 'user' ? message.files.map((file) => file.id) : []
    )
  ),
]

const storedSummary = (session: Session): StoredSessionSummary => ({
  ...toSessionSummary(session),
  fileIds: referencedFileIds(session),
})

/**
 * 落盘前的统一归一化（W10-06 D1/D3，口径见 `storage/integrity.ts`，与 SQLite / 内存 fake 同一处实现）：
 *
 *  1. 时间戳必须是非负整数毫秒 —— 非整数直接 `StorageIntegrityError`（不静默截断）；
 *  2. 深剥显式 `undefined` 键 —— structured clone 本来会把 `{ a: 1, b: undefined }` 原样存成带 `b`
 *     的对象，而 SQLite 的 payload 是 JSON 文本（自己就会丢这个键）。两边都按「不落盘」办，
 *     读回来才是同一份形状。
 *
 * 归一化在**开事务之前**做：校验失败时库里一个字节都没动（与 `SAVE-ATOMIC` 同一口径）。
 */
const storableSession = (session: Session): Session => {
  assertSessionTimestamps(session)
  return withoutUndefined(session)
}

/**
 * 域类型收窄后的连接（原 `getDB` 的本地实现）：建库 / 升级 / 进程内单例都在基础设施包里，
 * 本文件这一行只是把值类型钉到 `Session` / `StoredFile` 上，供下面残留的暂存事务使用。
 * 每个操作拿到连接后立即创建事务；IndexedDB 按创建顺序执行范围重叠的事务，读取总能看到之前发起的写入。
 */
const getDB = () => getChatIdb<Session, SessionSummary, StoredFile>()

// ───────────────── 会话仓储（真源在 packages/infrastructure，这里只注入域口径） ─────────────────

/**
 * 域口径映射：`referencedFileIds` / `storedSummary` / `storableSession` 都是业务规则
 * （摘要取哪几个字段、`pinnedAt` 缺键即未置顶、时间戳必须是非负整数毫秒），所以留在业务侧；
 * IDB 事务、`fileIds` 多值索引计数、孤儿原件清理留在基础设施包里
 * （见 `createIdbSessionRepository` 的文档：误删比孤儿严重得多，只删「确认无人引用」的原件）。
 */
const idbRepository = createIdbSessionRepository<Session, SessionSummary, StoredFile>({
  prepareSession: storableSession,
  toStoredSummary: storedSummary,
  readSummary: toSessionSummary,
  referencedFileIds,
  // 与改前同一落库结果，只是不改入参对象：写进 IDB 的是这里返回的那一份。
  withPinnedAt: (session, pinnedAt) => {
    const next: Session = { ...session }
    if (pinnedAt === undefined) {
      delete next.pinnedAt
    } else {
      next.pinnedAt = pinnedAt
    }
    return next
  },
  withTitle: (session, title) => ({ ...session, title }),
}, {
  // 删会话必须显式清 B 类派生（压缩纪元）：IndexedDB 没有外键级联，SQLite 侧那条
  // `ON DELETE CASCADE` 在这里没有等价物。作用域**现读**（切号后不能拿旧作用域去删）。
  readScopeId: () => currentCompactionScopeId(),
  compaction: { dropBySession: (scopeId, sessionId) => dropCompactionBySession(scopeId, sessionId) },
})

/**
 * 逐个按名字再导出（不要改成导出 `idbRepository` 对象）：10 处调用方与 11 条测试按名字
 * import 本模块，`chat/sessionRepository.ts` 的编译期断言也钉在模块形状上。
 *
 * `loadFileBytes` 是本次新增的**字节口径**读取（`Uint8Array`，= `@jingluo/contracts/storage`
 * 的 `BinarySource`）；原有的 `loadFile` 仍返回 `Blob`，签名不变（改它就是破坏调用方）。
 */
export const {
  loadSessionSummaries,
  loadSession,
  saveSession,
  renameSession,
  deleteSession,
  loadFile,
  loadFileBytes,
} = idbRepository

/**
 * W10-06 D3：置顶时间戳与其它时间戳同一口径（非整数失败关闭，不许把 1.5 存成列里的 REAL）。
 * 校验留在业务侧、且在开事务之前：失败时库里一个字节都没动。
 */
export const pinSession = async (id: string, pinnedAt: number | undefined): Promise<void> => {
  if (pinnedAt !== undefined) {
    requireIntegerTimestamp(pinnedAt, 'pinSession 的 pinnedAt')
  }
  await idbRepository.pinSession(id, pinnedAt)
}

const putFiles = async (store: 'files' | 'filesStaging', files: StoredFile[]) => {
  const tx = (await getDB()).transaction(store, 'readwrite')
  await Promise.all([...files.map((file) => tx.store.put(file)), tx.done])
}

export const saveFiles = (files: StoredFile[]): Promise<void> => putFiles('files', files)

/** 清空导入暂存：开始导入前清除上次中断（如关闭页面）遗留的数据，导入失败后清除本次写入。 */
export const clearStaging = async (): Promise<void> => {
  const tx = (await getDB()).transaction(['sessionsStaging', 'filesStaging'], 'readwrite')
  await Promise.all([
    tx.objectStore('sessionsStaging').clear(),
    tx.objectStore('filesStaging').clear(),
    tx.done,
  ])
}

export const addStagingSession = async (session: Session): Promise<void> => {
  await (await getDB()).add('sessionsStaging', session)
}

export const saveStagingFiles = (files: StoredFile[]): Promise<void> =>
  putFiles('filesStaging', files)

/** 图片位于会话 JSON 之后；全部读完后回填具体 MIME，保留归档给出的 isImage 标识。 */
export const updateStagingFileTypes = async (types: ReadonlyMap<string, string>): Promise<void> => {
  const tx = (await getDB()).transaction('sessionsStaging', 'readwrite')
  await Promise.all([
    (async () => {
      for (let cursor = await tx.store.openCursor(); cursor; cursor = await cursor.continue()) {
        const session = cursor.value
        let changed = false
        for (const message of session.messages) {
          if (message.role !== 'user') {
            continue
          }
          for (const file of message.files) {
            const type = types.get(file.id) ?? ''
            if (file.mimeType !== type) {
              file.mimeType = type
              changed = true
            }
          }
        }
        if (changed) {
          await cursor.update(session)
        }
      }
    })(),
    tx.done,
  ])
}

/**
 * 导入完成后用暂存替换正式数据：同一事务中替换会话、摘要和原件，并清空暂存。
 * 逐条游标复制，同一时间只读取一条记录；事务失败时整体回滚，正式数据不变。
 */
export const commitStaging = async (): Promise<SessionSummary[]> => {
  const summaries: SessionSummary[] = []
  const tx = (await getDB()).transaction(
    ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging'],
    'readwrite'
  )
  const move = async (from: 'sessionsStaging' | 'filesStaging', to: 'sessions' | 'files') => {
    try {
      const target = tx.objectStore(to)
      await target.clear()
      if (to === 'sessions') {
        await tx.objectStore('sessionSummaries').clear()
      }
      for (
        let cursor = await tx.objectStore(from).openCursor();
        cursor;
        cursor = await cursor.continue()
      ) {
        // 暂存里的会话搬进正式库同样走落盘归一化（同一套口径，避免「导入回来的数据形状不一样」）。
        const value = to === 'sessions' ? storableSession(cursor.value as Session) : cursor.value
        await target.put(value)
        if (to === 'sessions') {
          const summary = storedSummary(value as Session)
          await tx.objectStore('sessionSummaries').put(summary)
          summaries.push(toSessionSummary(summary))
        }
      }
      await tx.objectStore(from).clear()
    } catch (error) {
      // 同步抛出的错误不会让事务自动回滚，需显式中止，避免只提交清空和部分移入。
      abortTransaction(tx)
      throw error
    }
  }
  await Promise.all([move('sessionsStaging', 'sessions'), move('filesStaging', 'files'), tx.done])
  // 直接返回本次提交的列表，调用方无需在替换成功后再发起可能失败的读取。
  return summaries
}

/** 暂存会话的判定元数据：冲突只看 id 与更新时间，附件 id 用于判断要搬哪些原件。 */
type StagedRef = SessionRef & { files: string[] }

/**
 * 增量导入（#390）：把暂存里的会话**合并**进当前数据，一个本地会话都不清空。
 *
 * 与 `commitStaging` 的区别只在「写哪些」：这里逐条按 `planMerge` 的判定结果写入，
 * 被跳过的会话既不落库，也不搬运它的图片原件（避免留下没人引用的孤儿原件）。
 * 会话、摘要、原件仍然在同一个事务里写，中途失败整体回滚，本地数据保持导入前的样子。
 */
export const mergeStaging = async (policy: MergePolicy): Promise<MergePlan> => {
  const tx = (await getDB()).transaction(
    ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging'],
    'readwrite'
  )
  const run = async (): Promise<MergePlan> => {
    const sessions = tx.objectStore('sessions')
    // 第一遍：只读元数据（一条一条过游标，不把整个包读进内存）
    const staged: StagedRef[] = []
    for (
      let cursor = await tx.objectStore('sessionsStaging').openCursor();
      cursor;
      cursor = await cursor.continue()
    ) {
      const session = cursor.value
      staged.push({
        id: session.id,
        title: session.title,
        updatedAt: session.updatedAt,
        files: referencedFileIds(session),
      })
    }
    // 本地同 id 会话的更新时间先查完（全部是 IDB 请求，事务保持活跃），再纯同步地判定：
    // 事务里不 await 非 IDB 的 Promise。
    const localUpdatedAt = new Map<string, number>()
    for (const item of staged) {
      const local = await sessions.get(item.id)
      if (local !== undefined) {
        localUpdatedAt.set(item.id, local.updatedAt)
      }
    }
    const plan = planMerge(staged, (id) => localUpdatedAt.get(id), policy)
    const written = new Set(plan.written)
    const filesToMove = new Set(staged.filter((item) => written.has(item.id)).flatMap((item) => item.files))
    // 第二遍：只写判定为「新增 / 覆盖」的会话及其摘要
    for (
      let cursor = await tx.objectStore('sessionsStaging').openCursor();
      cursor;
      cursor = await cursor.continue()
    ) {
      const session = cursor.value
      if (!written.has(session.id)) {
        continue
      }
      await sessions.put(session)
      await tx.objectStore('sessionSummaries').put(storedSummary(session))
    }
    for (
      let cursor = await tx.objectStore('filesStaging').openCursor();
      cursor;
      cursor = await cursor.continue()
    ) {
      if (filesToMove.has(cursor.value.id)) {
        await tx.objectStore('files').put(cursor.value)
      }
    }
    await tx.objectStore('sessionsStaging').clear()
    await tx.objectStore('filesStaging').clear()
    return plan
  }
  try {
    const [plan] = await Promise.all([run(), tx.done])
    return plan
  } catch (error) {
    // 同步抛出的错误不会让事务自动回滚，需显式中止，避免只合并了一部分。
    abortTransaction(tx)
    throw error
  }
}

/** 本地存储失败不打断对话，只在控制台留痕 */
export const reportStorageError = (action: string) => (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`[storage] ${action} failed`, error)
}

/** 读取应用素材（如聊天背景）：未设置时返回 undefined。 */
export const loadAppAsset = async (key: string): Promise<StoredAsset | undefined> =>
  (await getDB()).get('appAssets', key)

/** 写入/覆盖应用素材；固定 key 保证全局只有一份背景图。 */
export const saveAppAsset = async (key: string, blob: Blob): Promise<void> => {
  await (await getDB()).put('appAssets', { key, blob, updatedAt: Date.now() })
}

export const deleteAppAsset = async (key: string): Promise<void> => {
  await (await getDB()).delete('appAssets', key)
}

// ───────────────── 启动迁移 journal 与 F15 四态检查（P3-i / W5-3） ─────────────────
//
// 为什么只接在这一个点上：启动初始化是**唯一**「还什么都没碰」的时机。四态判定必须早于任何
// 建库 / 写数据；而 journal 的「开始记录」又必须先于数据改动落盘（08 §5.2 第 1 步），
// 「meta 先于状态文件」是同一条顺序的另一半（窗口方向：先有结果见证，再改进度见证）。
// 本段之外 db.ts 不写 journal、不读状态文件 —— saveSession / loadSession / 附件逻辑不属于本 WP，
// 一行没动。

/** 库名的唯一来源是基础设施包的 `CHAT_DB_NAME`（连接与只读探查必须指向同一个库）。 */
const APP_DB_NAME = CHAT_DB_NAME

/** 旧库概况只看这三张表：staging 是导入中间态、appAssets 是素材，都不算「用户创作」。 */
const LEGACY_DATA_STORES = ['sessions', 'sessionSummaries', 'files'] as const

/** journal / 状态文件在 localStorage 的前缀（单键 setItem 是原子替换，符合 TextStore 合同）。 */
const MIGRATION_KEY_PREFIX = 'chat-demo:migration:'

/**
 * 结果见证（meta）的两个键，写在 `chat-demo.appAssets` 里。
 *
 * 为什么不新建一个 `meta` store：那要动 DB_VERSION，而 v12 升级路径与既有快照按任务书必须
 * 原样保留（W13-01 之前 db.ts 一直是 v12；dp2 曾有一条「DB_VERSION = 12」的静态钉，
 * W13-01 已随 DB_VERSION 一起改成 15）；appAssets 是现成的 key-value store，
 * 往它写两个固定键既不动结构，也不碰会话 / 摘要 / 原件。
 */
const WITNESS_KEYS = {
  committedAt: 'migration.committed_at',
  migratedFrom: 'migration.migrated_from',
} as const

const messageOf = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error)

/** FNV-1a 32 位（十六进制）：WebCrypto 不可用时的确定性弱校验和。 */
const fnv1a32 = (text: string): string => {
  let hash = 0x811c9dc5
  for (const byte of utf8(text)) {
    hash ^= byte
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * 校验和端口：优先 WebCrypto SHA-256（复用 protection/canonical.ts 的同一实现）。
 *
 * 极旧内核 / 非安全上下文没有 `crypto.subtle` 时退化成 FNV-1a —— 它的用途是「发现截断、
 * 半截写入、旧值被覆盖」，不是抗篡改。宁可弱一点也不让首启因为拿不到哈希而永远停在恢复入口。
 */
const bootChecksum: Checksum = {
  sha256: async (text) => {
    if (globalThis.crypto?.subtle === undefined) {
      return `fnv1a32:${fnv1a32(text)}`
    }
    return `sha256:${await webCryptoSha256(utf8(text))}`
  },
}

/** journal / 状态文件的真实存储：localStorage 单键覆盖（读回 undefined = 从没写过）。 */
const migrationTextStore = (prefix: string): TextStore => ({
  read: async (key) => {
    const value = globalThis.localStorage.getItem(prefix + key)
    return value === null ? undefined : value
  },
  write: async (key, text) => {
    globalThis.localStorage.setItem(prefix + key, text)
  },
})

/** 启动判定用到的事实（一次只读探查同时给「旧库概况」与「结果见证」）。 */
type AppDataFacts = {
  readonly exists: boolean
  readonly version?: number
  readonly recordCount: number
  readonly witness: StorageWitness
}

/** 见证值（字符串）：空串按「没有」处理 —— `writeCommitWitness` 从不写空串。 */
/** 域类型收窄后的连接类型（原 `ChatDB` 的等价物；schema 真源在基础设施包）。 */
type ChatIdbAdapter = ChatIdb<Session, SessionSummary, StoredFile>

const readWitnessValue = async (db: ChatIdbAdapter, key: string): Promise<string | undefined> => {
  const row = await db.get('appAssets', key)
  if (row === undefined) {
    return undefined
  }
  const text = await row.blob.text()
  return text.length === 0 ? undefined : text
}

/**
 * 只读探查 chat-demo：**不升级 schema、不建 store、不写任何东西**。
 *
 * 三种结论要分清（launch.ts 的判定全靠它）：
 *  · 库不存在 → `exists:false`：这才是「首次安装」的机器事实；
 *  · 库在但打不开 / 读不了 → `witness.unavailable`：按「读不了 ≠ 没提交」拒启动；
 *  · 库在且读得出 → 版本 + 业务记录数 + 结果见证。
 */
const probeAppDatabase = async (): Promise<AppDataFacts> => {
  const factory = globalThis.indexedDB
  if (factory === undefined || factory === null) {
    return { exists: false, recordCount: 0, witness: { unavailable: true, unavailableReason: 'indexedDB-unavailable' } }
  }
  try {
    const known = await databaseExists(factory, APP_DB_NAME)
    if (known === false) {
      return { exists: false, recordCount: 0, witness: { absent: true } }
    }
    // 不带版本号打开 = 不触发 upgrade，不会就地建 schema。
    // （`IDBFactory.databases()` 不可用的内核上，这一步会建出一个空库；空库的存在不影响判定，
    //   因为下面按「有没有 store」把空库当不存在处理。）
    const db = await openChatIdbWithoutVersion<Session, SessionSummary, StoredFile>()
    try {
      const storeNames = [...db.objectStoreNames]
      if (storeNames.length === 0) {
        return { exists: false, recordCount: 0, witness: { absent: true } }
      }
      let recordCount = 0
      for (const name of LEGACY_DATA_STORES) {
        if (storeNames.includes(name)) {
          recordCount += await db.count(name)
        }
      }
      const hasWitnessStore = storeNames.includes('appAssets')
      const committedAt = hasWitnessStore ? await readWitnessValue(db, WITNESS_KEYS.committedAt) : undefined
      const migratedFrom = hasWitnessStore ? await readWitnessValue(db, WITNESS_KEYS.migratedFrom) : undefined
      // 刻意**不上报** `hasData`：本 WP 里源库与「目标库」是同一个 chat-demo（v15 迁移执行不在本 WP），
      // 所以「库里有会话」只能证明有旧数据，不能像 w4-b 设想的那样当「已提交」的更强证据用。
      // 报了它，一台有数据、从来没有 journal 的旧机器就会被判成 `migrated`（见 launch.ts 第 7 条）。
      return {
        exists: true,
        version: db.version,
        recordCount,
        witness: {
          ...(committedAt === undefined ? {} : { committedAt }),
          ...(migratedFrom === undefined ? {} : { migratedFrom }),
        },
      }
    } finally {
      db.close()
    }
  } catch (error) {
    return { exists: false, recordCount: 0, witness: { unavailable: true, unavailableReason: messageOf(error) } }
  }
}

/** 提交见证（meta）：写进 chat-demo.appAssets 的两个固定键。**必须在写状态文件之前。** */
const writeCommitWitness = async (input: { fromVersion: number; toVersion: number; at: number }): Promise<void> => {
  const db = await getDB()
  const tx = db.transaction('appAssets', 'readwrite')
  await Promise.all([
    tx.store.put({ key: WITNESS_KEYS.committedAt, blob: new Blob([String(input.at)]), updatedAt: input.at }),
    tx.store.put({ key: WITNESS_KEYS.migratedFrom, blob: new Blob([String(input.fromVersion)]), updatedAt: input.at }),
    tx.done,
  ])
}

/** 用例可以从外面换掉端口（时钟 / id / 校验和 / 存储 / 「碰数据」那一步），真实启动一个都不传。 */
export type ChatBootOverrides = {
  readonly clock?: BootPorts['clock']
  readonly ids?: BootPorts['ids']
  readonly checksum?: BootPorts['checksum']
  readonly journalStore?: BootPorts['journalStore']
  readonly stateStore?: BootPorts['stateStore']
  /** 「碰数据」那一步（缺省 = `getDB`，即建立 / 打开 chat-demo 的当前结构）。 */
  readonly openDatabase?: () => Promise<unknown>
}

/** 启动闸门的结果：判定 + 是否真的初始化了空库 + 往哪走。 */
export type ChatBootOutcome = {
  readonly decision: LaunchDecision
  readonly initialized: boolean
  readonly continuation: BootContinuation
}

/**
 * 启动闸门：**先判定四态，再决定是否继续启动**（`src/main.tsx` 唯一的启动入口）。
 *
 * 只有 `fresh-install` 会走到初始化，且顺序被钉死（08 §5.2 第 1 步 / §5.1）：
 *   ① 写 journal 开始记录（running 落盘）→ ② 才碰数据（建 / 开库）→ ③ 写 meta（结果见证）
 *   → ④ journal 记结果 → ⑤ 最后写状态文件。
 * 其余状态一律不建库、不清库、不改写任何文件：`legacy-data-found` 落回既有 v12 启动路径，
 * `state-unknown` / `migration-failed` 由调用方渲染只读恢复入口。
 */
export const runChatBoot = async (overrides: ChatBootOverrides = {}): Promise<ChatBootOutcome> => {
  let probed: Promise<AppDataFacts> | undefined
  const appFacts = async (): Promise<AppDataFacts> => (probed ??= probeAppDatabase())
  const ports: BootPorts = {
    clock: overrides.clock ?? { now: () => Date.now() },
    ids: overrides.ids ?? { next: () => createId() },
    checksum: overrides.checksum ?? bootChecksum,
    journalStore: overrides.journalStore ?? migrationTextStore(MIGRATION_KEY_PREFIX),
    stateStore: overrides.stateStore ?? migrationTextStore(MIGRATION_KEY_PREFIX),
    witness: async () => (await appFacts()).witness,
    source: async () => {
      const facts = await appFacts()
      if (facts.witness.unavailable === true) {
        return { available: false, recordCount: 0, unavailableReason: facts.witness.unavailableReason ?? 'chat-demo-unreadable' }
      }
      return facts.version === undefined
        ? { available: true, recordCount: facts.recordCount }
        : { available: true, version: facts.version, recordCount: facts.recordCount }
    },
  }

  let decision: LaunchDecision
  try {
    decision = await decideBoot(ports)
  } catch (error) {
    // 事实都读不出来就不能猜：拒启动，落只读恢复入口（不建库、不清库、不重试）。
    const failed = refuseBoot(`boot-facts-unreadable:${messageOf(error)}`)
    return { decision: failed, initialized: false, continuation: bootContinuation(failed) }
  }

  // 唯一的初始化分支。`mayInitializeEmptyDatabase()` 同时要求 state === 'fresh-install'，
  // 所以这里不是「按一个布尔开关初始化」，而是「只有首次安装才可能初始化」。
  if (!mayInitializeEmptyDatabase(decision)) {
    return { decision, initialized: false, continuation: bootContinuation(decision) }
  }

  const started = beginAttempt(emptyJournal(), {
    attemptId: ports.ids.next(),
    fromVersion: 0, // 0 = 还没有库（首启没有源 schema）
    toVersion: DB_VERSION, // 真实建立的 schema 版本（v15）；数据搬运不属于本 WP
    at: ports.clock.now(),
  })
  try {
    await writeJournal(ports.journalStore, started.journal) // ① 先记开始
    await (overrides.openDatabase ?? getDB)() // ② 再碰数据
    const committedAt = ports.clock.now()
    await writeCommitWitness({
      fromVersion: started.entry.fromVersion,
      toVersion: started.entry.toVersion,
      at: committedAt,
    }) // ③ meta（结果见证）先于状态文件
    const finished = finishAttempt(started.journal, started.entry.attemptId, {
      outcome: 'succeeded',
      phase: 'committed',
      at: committedAt,
    })
    await writeJournal(ports.journalStore, finished) // ④ journal 记结果
    await writeStateFile(ports.stateStore, ports.checksum, {
      phase: 'committed',
      seq: 1,
      attemptId: started.entry.attemptId,
      fromVersion: started.entry.fromVersion,
      toVersion: started.entry.toVersion,
      updatedAt: committedAt,
    }) // ⑤ 状态文件最后
    return { decision, initialized: true, continuation: bootContinuation(decision) }
  } catch (error) {
    // 初始化失败：如实补一条 failed（写不进去也照样报错，不吞），然后按补记后的事实重新判定 ——
    // 下次启动会看到这条记录，本此启动也落只读恢复入口。绝不清库、绝不「重来一次」。
    const at = ports.clock.now()
    const failure: MigrationFailure = { code: 'unknown', message: messageOf(error), at }
    try {
      const failedJournal = finishAttempt(started.journal, started.entry.attemptId, {
        outcome: 'failed',
        phase: 'failed',
        at,
        failure,
      })
      await writeJournal(ports.journalStore, failedJournal)
      await writeStateFile(ports.stateStore, ports.checksum, {
        phase: 'failed',
        seq: 1,
        attemptId: started.entry.attemptId,
        fromVersion: started.entry.fromVersion,
        toVersion: started.entry.toVersion,
        updatedAt: at,
        failure,
      })
    } catch (recordError) {
      const unrecorded = refuseBoot(
        `boot-initialization-failed:${messageOf(error)};journal-record-failed:${messageOf(recordError)}`,
      )
      return { decision: unrecorded, initialized: false, continuation: bootContinuation(unrecorded) }
    }
    probed = undefined // 事实可能已经变了（库可能建了一半），重新只读探查
    try {
      const after = await decideBoot(ports)
      return { decision: after, initialized: false, continuation: bootContinuation(after) }
    } catch (recheckError) {
      const unverified = refuseBoot(`boot-initialization-failed:${messageOf(error)};recheck:${messageOf(recheckError)}`)
      return { decision: unverified, initialized: false, continuation: bootContinuation(unverified) }
    }
  }
}
