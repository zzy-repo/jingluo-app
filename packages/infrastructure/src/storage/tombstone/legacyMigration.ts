/**
 * S06：旧墓碑迁移（IndexedDB → SQLite）。
 *
 * 迁移的敌人不是「迁不完」，而是「迁丢」和「迁重」：
 *   · **迁丢**：旧后端里的墓碑没搬过来，而读取侧已经只读新后端了 ⇒ 用户删掉的会话在恢复时
 *     重新变成「没删过」，旧快照一装就复活（B12）。
 *   · **迁重**：每次启动都搬一遍，同一对象长出 N 条墓碑（判定被拖成线性扫描，revision 还会漂）。
 *
 * 因此本模块的口径是：
 *   1. **旧源只读、永不删除**。迁移失败（源读不出来 / 有条目形状不认识）时，旧记录原样留在
 *      旧后端里，下一次启动重试即可 —— 「失败不丢记录」靠的是不删源，不是靠备份。
 *   2. **写新库靠主键判重**：`(scope_id, kind, object_id)` 是主键，写入走「有则更新、无则插入」，
 *      所以即便迁移被重跑，也只会更新同一个键，不会长出第二条。
 *   3. **登记与写入同事务**：整批全部合格时，「墓碑 + 迁移登记」在一个事务里提交，
 *      崩在中间就一起回滚（不会出现「记了迁过但其实没写进去」）。
 *   4. **有拒收就不登记**：只写合格的那批（仍然幂等），但不落登记 —— 下一轮启动会重试，
 *      直到旧源里那些坏记录被人工处理或修好。宁可多搬几次，也不许把「没迁完」说成「迁完了」。
 *
 * 本模块不读时钟（`now` 注入）、不碰 IDB（旧源是端口）。
 */
import { normalizeStoredTombstone, tombstoneRowKeyOf, type StoredTombstoneRow } from '@jingluo/contracts/storage'

import type { SqliteTombstoneRepository } from './sqliteTombstoneRepository.js'

/** 旧墓碑源（Web = `tombstoneStore.openTombstoneStore().readAll()`，测试 = 内存数组）。 */
export type LegacyTombstoneSource = {
  /** 稳定标识（用于幂等登记）。同一个后端必须给同一个 id。 */
  readonly sourceId: string
  /** 读出全部旧墓碑。**读不出来必须抛**（抛了就什么都不写，等下次重试）。 */
  readonly read: () => Promise<readonly unknown[]>
}

export type LegacyTombstoneRejection = {
  /** 旧源里的下标（定位哪一条，不猜内容）。 */
  readonly index: number
  readonly reason: string
}

export type TombstoneMigrationReport = {
  readonly ok: boolean
  readonly sourceId: string
  /** 本次是否因为「已经迁过」而跳过。 */
  readonly skipped: boolean
  /** 本次真正写进新库的条数（已去重）。 */
  readonly accepted: number
  readonly rejected: readonly LegacyTombstoneRejection[]
  /** 给日志/诊断看的一句话（失败时说明是哪一类失败）。 */
  readonly detail: string
}

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** 批次摘要（只用于登记比对，不做安全用途）。稳定、零依赖即可。 */
export const digestOfRows = (rows: readonly StoredTombstoneRow[]): string => {
  let hash = 0x811c9dc5
  const text = [...rows.map((row) => tombstoneRowKeyOf(row))].sort().join('\n')
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${(hash >>> 0).toString(16).padStart(8, '0')}-${rows.length}`
}

/**
 * 把旧后端的墓碑搬进 SQLite 仓储。幂等：已登记过的源直接跳过；没登记过的源重跑只会更新同一批键。
 */
export const migrateLegacyTombstones = async (input: {
  readonly source: LegacyTombstoneSource
  readonly repository: SqliteTombstoneRepository
  readonly now: () => number
}): Promise<TombstoneMigrationReport> => {
  const { source, repository } = input
  const sourceId = source.sourceId.trim()
  if (sourceId === '') {
    return { ok: false, sourceId: '', skipped: false, accepted: 0, rejected: [], detail: '旧墓碑源没有稳定标识（sourceId），无法登记，拒绝迁移' }
  }

  await repository.ensureSchema()
  const existing = await repository.readMigration(sourceId)
  if (existing !== null) {
    return {
      ok: true,
      sourceId,
      skipped: true,
      accepted: 0,
      rejected: [],
      detail: `旧墓碑已经迁过（${existing.accepted} 条，${new Date(existing.migratedAt).toISOString()}），本次跳过`,
    }
  }

  let raw: readonly unknown[]
  try {
    raw = await source.read()
  } catch (error) {
    // 源读不出来：一个字节都不写、登记也不落 —— 旧记录留在原处，下次启动重试。
    return { ok: false, sourceId, skipped: false, accepted: 0, rejected: [], detail: `旧墓碑读不出来：${describe(error)}（旧记录保持原样，下次重试）` }
  }

  const accepted: StoredTombstoneRow[] = []
  const rejected: LegacyTombstoneRejection[] = []
  const seen = new Set<string>()
  raw.forEach((entry, index) => {
    try {
      const row = normalizeStoredTombstone(entry)
      const key = tombstoneRowKeyOf(row)
      if (!seen.has(key)) {
        seen.add(key)
        accepted.push(row)
      }
    } catch (error) {
      rejected.push({ index, reason: describe(error) })
    }
  })

  if (accepted.length === 0 && rejected.length === 0) {
    // 旧后端本来就是空的：登记一条「迁过」避免每次启动都去读它（读 IDB 在原生上是失败路径）。
    await repository.writeMigration({ sourceId, migratedAt: input.now(), accepted: 0, rejected: 0, digest: digestOfRows([]) })
    return { ok: true, sourceId, skipped: false, accepted: 0, rejected: [], detail: '旧后端没有墓碑（空源），登记后不再重试' }
  }

  if (rejected.length > 0) {
    // 有拒收：合格的那批照常写入（幂等），但**不登记** —— 下次启动重试，旧记录一条不删。
    const applied = await repository.append(accepted)
    return {
      ok: false,
      sourceId,
      skipped: false,
      accepted: applied.length,
      rejected,
      detail: `旧墓碑有 ${rejected.length} 条不合格（已写入 ${applied.length} 条合格记录，未登记迁移，下次重试）`,
    }
  }

  const applied = await repository.appendAndMarkMigration(accepted, {
    sourceId,
    migratedAt: input.now(),
    accepted: accepted.length,
    rejected: 0,
    digest: digestOfRows(accepted),
  })
  return {
    ok: true,
    sourceId,
    skipped: false,
    accepted: applied.length,
    rejected: [],
    detail: `旧墓碑迁移完成：${applied.length} 条（与登记同事务提交）`,
  }
}
