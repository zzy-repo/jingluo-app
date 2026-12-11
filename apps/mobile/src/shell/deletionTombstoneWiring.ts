/**
 * W11-08：删除会话的**墓碑写入端**注入口（W10-04 只做了读端）。
 *
 * 现状（W10-04 交付的东西）：落盘后端 `tombstoneStore.recordTombstones / recordObjectDeletion`
 * 已经能写，恢复链路也真的会去读它（`backup.openRestoreRuntime` → `restoreFromIdb`）。缺的是
 * **删除会话那条路径从来没调过写入端** —— 于是「删掉的会话还会被旧快照装回来」这个 B12 失效形态
 * 在真机上依然成立：读端等着一份永远为空的墓碑集。
 *
 * 为什么写入端落在这里而不是直接改 `sessionsSlice.ts` / `features/sessions/application/deleteSession.ts`：
 *   这两处都在本 WP 的写入范围之外（`src/services/**` 与 `src/features/**`）。按 WP-BRIEF 铁律 1，
 *   范围外只提供**注入口**并写进报告，不越界改。所以本文件给出：
 *     · {@link DeletionTombstoneWiring.onSessionDeleted} —— 删除会话后调它（逐对象一条墓碑）；
 *     · {@link DeletionTombstoneWiring.onHistoryCleared} —— 清空历史后调它（**明确不写墓碑**）。
 *   接线点（一行调用）由 Lead 在合并时落到删除路径上，报告里给了精确文件与行号。
 *
 * 两条口径：
 *   1. **删除会话 ⇒ 必须留墓碑**。写失败不许静默（返回 `ok:false` 并把「旧快照可能把它带回来」
 *      说出来）——墓碑写不进去时，这次删除在恢复判定眼里就等于「没删过」。
 *   2. **清空历史 ⇒ 不写墓碑**（这不是疏漏）。`clearHistory()` 是「整包空替换 + 事前拍一代
 *      `clear-history` 快照」，它存在的意义就是让用户能整包退回；若给每个会话都写墓碑，
 *      那一代快照就再也恢复不了 —— 与 DP-2 拍快照的目的直接冲突。逐对象永久删除才写墓碑。
 *
 * 本文件只做「造墓碑 + 调注入的写端口 + 把结果如实带出」，不读时钟（`now` 注入）、
 * 不碰 IndexedDB（写端口注入），因此可在 Node 单测里逐条驱动。
 */
import {
  objectRef,
  objectTombstone,
  parseObjectRef,
  readTombstone,
  type DeletionTombstone,
} from '../../../../src/services/chat/protection/deletionContract.js'
import {
  TOMBSTONE_ROW_SCHEMA_VERSION,
  scopeTombstoneView,
  type ScopeTombstoneView,
  type StoredTombstoneRow,
} from '@jingluo/contracts/storage'
import type { SqliteDriverPort } from '@jingluo/infrastructure/storage/sqlite'
import {
  createSqliteTombstoneRepository,
  migrateLegacyTombstones,
  type LegacyTombstoneSource,
  type TombstoneMigrationReport,
} from '@jingluo/infrastructure/storage/tombstone'

/**
 * 「没有账号体系」时墓碑的归属（与 `protection/activeScope.ts` 的 `DEVICE_SCOPE_ID` 同一个值）。
 *
 * 为什么在这里再写一次字面量：`activeScope.ts` 会连带 import 诊断采集器，把整条 Web 诊断链
 * 拉进移动端启动路径不值得。**值必须相等**由单测钉住（`w11-08` 用例里直接 import
 * `activeScope.DEVICE_SCOPE_ID` 比对），所以这里不是第二份「真源」。
 */
export const SHELL_DEVICE_SCOPE_ID = 'device-global'

/** 落盘写入端口：生产 = `tombstoneStore.recordTombstones`（一次校验后批量写）。返回写入后的记录。 */
export type TombstoneWriterPort = (raw: readonly unknown[]) => Promise<unknown>

export type TombstoneWriteFailureCode =
  | 'writer-not-wired'
  | 'write-failed'
  | 'scope-unknown'
  | 'shape-invalid'

export type TombstoneWriteResult =
  | { readonly ok: true; readonly written: number; readonly objects: readonly string[] }
  | {
      readonly ok: false
      readonly code: TombstoneWriteFailureCode
      /** 给用户看的一句话（明确说「旧快照可能把它带回来」）。 */
      readonly message: string
    }

/** 清空历史的结果：恒 0 条，`skipped` 写明为什么（让审计能区分「删了但没留痕」与「本来就不该留痕」）。 */
export const HISTORY_CLEAR_POLICY = 'history-clear-writes-no-tombstone' as const

export type HistoryClearResult = {
  readonly ok: true
  readonly written: 0
  readonly skipped: typeof HISTORY_CLEAR_POLICY
  readonly reason: string
}

export type SessionDeletionInput = {
  readonly sessionId: string
  /** 闭包回收一并带走的对象（附件 / 资源），形如 `file:<id>` / `asset:<key>`。 */
  readonly collected?: readonly string[]
}

export type DeletionTombstoneDeps = {
  /** 写端口；`null` = 没接线（如实报 `writer-not-wired`，不假装写过了）。 */
  readonly write: TombstoneWriterPort | null
  /** 删除时刻（毫秒）。必须注入 —— 本文件不读 Date。 */
  readonly now: () => number
  /** 当前账号 scope；不给 = 退化到 {@link SHELL_DEVICE_SCOPE_ID}（与恢复侧的退化口径一致）。 */
  readonly scopeId?: unknown
  /** 闭包回收：返回「只被这个会话引用」的对象 id（可选，缺失即不登记 collected）。 */
  readonly collect?: (sessionId: string) => Promise<readonly string[]> | readonly string[]
  /** 允许调用方覆盖退化值（测试用来构造跨 scope 的负向对照）。 */
  readonly deviceScopeId?: string
}

export type DeletionTombstoneWiring = {
  /** 删除会话后调：写一条对象级墓碑（含闭包回收登记）。 */
  readonly onSessionDeleted: (input: SessionDeletionInput) => Promise<TombstoneWriteResult>
  /** 清空历史后调：**不写墓碑**，返回固定口径。 */
  readonly onHistoryCleared: () => Promise<HistoryClearResult>
}

const errorCodeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : ''
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const CODE_BY_CONTRACT_ERROR: Readonly<Record<string, TombstoneWriteFailureCode>> = {
  'scope-unknown': 'scope-unknown',
  'tombstone-shape': 'shape-invalid',
  'tombstone-version': 'shape-invalid',
  'object-ref-invalid': 'shape-invalid',
}

const HISTORY_CLEAR_REASON =
  '清空历史是整包空替换（事先拍了 clear-history 快照），不是逐对象永久删除；写墓碑会让那一代快照再也恢复不了'

/**
 * 造一副删除侧的墓碑写入器。调用方只需要在删除成功后 `await onSessionDeleted({ sessionId })`。
 */
export const createDeletionTombstoneWiring = (deps: DeletionTombstoneDeps): DeletionTombstoneWiring => {
  const onSessionDeleted = async (input: SessionDeletionInput): Promise<TombstoneWriteResult> => {
    if (deps.write === null) {
      return {
        ok: false,
        code: 'writer-not-wired',
        message: '墓碑写入端口未接线：这次删除没有留下墓碑，旧快照可能把这个会话装回来',
      }
    }
    const scopeId = deps.scopeId ?? deps.deviceScopeId ?? SHELL_DEVICE_SCOPE_ID
    let tombstone: DeletionTombstone
    try {
      const collected = deps.collect === undefined ? [] : await deps.collect(input.sessionId)
      tombstone = objectTombstone({
        objectId: objectRef('session', input.sessionId),
        reason: 'session-delete',
        deletedAt: deps.now(),
        scopeId,
        collected: [...(input.collected ?? []), ...collected],
      })
      // 写出去之前先按**读端**的规则校验一遍：读不回来的墓碑等于没写（W10-04 的 readTombstone）。
      readTombstone(tombstone)
    } catch (error) {
      const mapped = CODE_BY_CONTRACT_ERROR[errorCodeOf(error)] ?? 'shape-invalid'
      return {
        ok: false,
        code: mapped,
        message: `墓碑造不出来（${errorCodeOf(error) || 'unknown'}：${errorMessage(error)}），这次删除没有留痕，旧快照可能把它装回来`,
      }
    }
    try {
      await deps.write([tombstone])
    } catch (error) {
      // 写失败不许吞：用户必须知道「删了但没留痕」，否则下次恢复会拿到一个他以为删掉的会话。
      return {
        ok: false,
        code: 'write-failed',
        message: `墓碑写入失败（${errorMessage(error)}）：这次删除在恢复判定眼里等于没删过`,
      }
    }
    const objects = tombstone.objectId === null ? [] : [tombstone.objectId]
    return { ok: true, written: 1, objects }
  }

  return {
    onSessionDeleted,
    // 清空历史：恒 0 条，且**一次都不碰**写端口（负向对照：注入一个会记账的写端口，写完仍是 0 次）。
    onHistoryCleared: async () => ({ ok: true, written: 0, skipped: HISTORY_CLEAR_POLICY, reason: HISTORY_CLEAR_REASON }),
  }
}

// ───────────────────────────────────────────── S06：原生墓碑仓储接线（Web 保留 IDB，双端共用删除契约）

/**
 * 为什么这一段必须存在：上面那套注入式接线在**原生上从来没真正接通** —— 生产入口
 * （`_layout`）注入的 `readPersistedTombstones()` 来自 `tombstoneStore.ts`，底层是浏览器
 * IndexedDB；原生环境没有 IDB，第一次读就 `indexeddb-unavailable`。于是移动端要么启动期就抛、
 * 要么（如果谁把它折成空集）把「本机没删过东西」当成事实 —— 删掉的会话照旧被旧快照装回来。
 *
 * 接法：**原生读 SQLite 墓碑表**（`@jingluo/infrastructure/storage/tombstone`），旧 IDB 墓碑
 * 只以「旧源」身份参与一次迁移（只读、永不删除、主键判重 ⇒ 失败不丢、重跑不重）。Web 侧
 * 仍保留 IDB 实现，两端共用 `@jingluo/contracts/storage` 的行契约与 `deletionContract` 的语义。
 */

/** 恢复判定端口（与 `infrastructure/backup/private-dir` 的 `TombstonePort` 同形）。 */
export type TombstoneReadPort = {
  listDeletedSessionIds(): Promise<ReadonlySet<string>>
}

export type TombstoneScopeViewSource = {
  readForScope(scopeId: string): Promise<ScopeTombstoneView>
}

/**
 * 删除契约（`deletionContract.DeletionTombstone`）→ 存储行。
 *
 * scope 墓碑的 `collected` 会**展开成对象行**：只留一条 scope 行的话，「这个账号到底删了什么」
 * 就只剩一句「整个没了」，审计答不出来；展开之后 scope 级判定仍然由 scope 行负责（双保险）。
 */
export const toStoredTombstoneRows = (
  raw: readonly unknown[],
  options: { readonly revision?: number } = {},
): readonly StoredTombstoneRow[] => {
  const revision = options.revision ?? 1
  const rows: StoredTombstoneRow[] = []
  for (const entry of raw) {
    // 先过契约：形状 / 版本 / scope 缺一不可（缺 scope 的墓碑不许落盘，否则读侧只能拒用）。
    const tombstone = readTombstone(entry)
    if (tombstone.kind === 'scope') {
      rows.push({
        scopeId: tombstone.scopeId,
        objectId: null,
        objectType: null,
        kind: 'scope',
        deletedAt: tombstone.deletedAt,
        revision,
        schemaVersion: TOMBSTONE_ROW_SCHEMA_VERSION,
      })
      for (const collected of tombstone.collected) {
        const parsed = parseObjectRef(collected)
        if (parsed === null) {
          throw new Error(`墓碑 collected 里出现了非法对象引用：${collected}`)
        }
        rows.push({
          scopeId: tombstone.scopeId,
          objectId: collected,
          objectType: parsed.kind,
          kind: 'object',
          deletedAt: tombstone.deletedAt,
          revision,
          schemaVersion: TOMBSTONE_ROW_SCHEMA_VERSION,
        })
      }
      continue
    }
    const objectId = tombstone.objectId
    const parsed = objectId === null ? null : parseObjectRef(objectId)
    if (objectId === null || parsed === null) {
      throw new Error('对象墓碑缺少可解析的 objectId')
    }
    rows.push({
      scopeId: tombstone.scopeId,
      objectId,
      objectType: parsed.kind,
      kind: 'object',
      deletedAt: tombstone.deletedAt,
      revision,
      schemaVersion: TOMBSTONE_ROW_SCHEMA_VERSION,
    })
  }
  return rows
}

export type MobileTombstoneStore = {
  /** 建表 + 一次性迁移旧墓碑（幂等；迁移失败会让读取失败关闭，见下）。 */
  readonly ready: () => Promise<void>
  readonly readForScope: (scopeId: string) => Promise<ScopeTombstoneView>
  readonly appendRaw: (raw: readonly unknown[]) => Promise<readonly StoredTombstoneRow[]>
  readonly readAll: () => Promise<readonly StoredTombstoneRow[]>
  /** 本次进程的迁移结论（没配旧源 = `null`）。 */
  readonly migration: () => Promise<TombstoneMigrationReport | null>
}

/**
 * 原生墓碑仓（SQLite）+ 旧后端迁移。
 *
 * 失败语义：**迁移没完成 ⇒ 读取抛**。理由和「读不出来折成空集」一样：迁移没做完时，
 * 新库里缺的那部分墓碑恰恰是「用户删过、但还没搬过来」的对象，此时放行恢复就是复活它们。
 */
export const createMobileTombstoneStore = (input: {
  readonly driver: SqliteDriverPort
  readonly now: () => number
  /** 旧墓碑源（Web = `openTombstoneStore().readAll()`；不配 = 没有旧后端要迁）。 */
  readonly legacy?: LegacyTombstoneSource
  readonly onMigration?: (report: TombstoneMigrationReport) => void
}): MobileTombstoneStore => {
  const repository = createSqliteTombstoneRepository({ driver: input.driver })
  let readyRun: Promise<void> | null = null
  let migrationReport: TombstoneMigrationReport | null = null

  const migrate = async (): Promise<void> => {
    if (input.legacy === undefined) {
      return
    }
    const legacy = input.legacy
    // 旧源给的是**删除契约**的墓碑（`version/reason/collected`），存储行是另一套形状：
    // 逐条转换，转不动的写一个哨兵让迁移把它记成「拒收」（保住下标，不静默丢记录）。
    const source: LegacyTombstoneSource = {
      sourceId: legacy.sourceId,
      read: async () => {
        const raw = await legacy.read()
        const rows: unknown[] = []
        for (const entry of raw) {
          try {
            rows.push(...toStoredTombstoneRows([entry]))
          } catch {
            rows.push({ __invalidLegacyTombstone: true })
          }
        }
        return rows
      },
    }
    const report = await migrateLegacyTombstones({ source, repository, now: input.now })
    migrationReport = report
    input.onMigration?.(report)
  }

  const ready = (): Promise<void> => {
    if (readyRun === null) {
      readyRun = (async () => {
        await repository.ensureSchema()
        await migrate()
      })()
    }
    return readyRun
  }

  const assertMigrationSettled = (): void => {
    if (migrationReport !== null && !migrationReport.ok) {
      throw new Error(
        `旧墓碑迁移未完成（${migrationReport.detail}）：不知道本机删过什么，拒绝按墓碑判定恢复`,
      )
    }
  }

  return {
    ready,
    migration: async () => {
      await ready()
      return migrationReport
    },
    readForScope: async (scopeId) => {
      await ready()
      assertMigrationSettled()
      return repository.readForScope(scopeId)
    },
    appendRaw: async (raw) => {
      await ready()
      const rows = toStoredTombstoneRows(raw)
      if (rows.length === 0) {
        return []
      }
      return repository.append(rows)
    },
    readAll: async () => {
      await ready()
      return repository.readAll()
    },
  }
}

/**
 * 装配层注入给数据保护层的墓碑端口：**同时**判对象墓碑与 scope 墓碑，且不带账号归属就不判。
 *
 * 四条失败关闭（都抛，绝不返回空集）：
 *   · 活动 scope 判不出来 ⇒ 抛（不知道是谁，就不知道这些墓碑算谁的）；
 *   · 读到的行里有别的 scope ⇒ 抛（拿别人的删除事实判自己的数据 = 双向事故）；
 *   · scope 墓碑命中 ⇒ 抛（整个账号已被注销擦除，任何恢复都不许做）；
 *   · 迁移没完成 ⇒ 由 store 抛（见上）。
 */
export const createScopedTombstoneReadPort = (input: {
  readonly backend: TombstoneScopeViewSource
  readonly readScopeId: () => string
}): TombstoneReadPort => ({
  listDeletedSessionIds: async () => {
    const scopeId = (input.readScopeId() ?? '').trim()
    if (scopeId === '') {
      throw new Error('墓碑判定需要可判定的活动 scope：当前判定不了，拒绝恢复')
    }
    const view = await input.backend.readForScope(scopeId)
    if (view.scopeId !== scopeId) {
      throw new Error(`墓碑视图属于 ${view.scopeId}，与活动 scope ${scopeId} 不一致，拒绝恢复`)
    }
    if (view.foreignScopeRows > 0) {
      throw new Error(`墓碑读取里混入了 ${view.foreignScopeRows} 条别的账号的记录，拒绝按它判定`)
    }
    if (view.scopeErased) {
      throw new Error(`账号 scope ${scopeId} 已被永久删除（scope 墓碑命中）：整 scope 拒绝恢复`)
    }
    return new Set(view.sessionIds)
  },
})

/**
 * 没有 SQLite 的宿主（例如纯 Web 调试壳）只能读旧后端：仍然是**scope 感知**的只读视图，
 * 不是「把数组塞进 Set」。行缺 scopeId 时 `scopeTombstoneView` 会抛（拒用）。
 */
export const createLegacyTombstoneViewSource = (read: () => Promise<readonly unknown[]>): TombstoneScopeViewSource => ({
  readForScope: async (scopeId) => scopeTombstoneView(await read(), scopeId),
})
