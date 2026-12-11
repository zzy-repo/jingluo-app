/**
 * S06：主库的**归属登记**（单库强制 scope 的判定材料）。
 *
 * 为什么需要它：主库（`sessions` / `messages` …）在物理上是**同一个库、同一批表**，没有按账号
 * 分库也没有 scope 列（那两条轴各自要 bump 主库版本，代价与风险都不在本切片里）。于是「这条会话
 * 属于谁」只能靠另一样东西回答：一张只为归属而存在的登记表。
 *
 * 口径（三条，都是失败关闭）：
 *   1. **写入即登记**：一切写入都发生在某个已判定的活动 scope 之下，写完立刻登记
 *      `(kind, objectId) → scopeId`。判不出活动 scope 的写入根本不发生（上层拒绝，不是这里猜）。
 *   2. **登记不可改归属**：同一个对象被另一个 scope 再次登记时**抛错**，不静默改写 ——
 *      改写归属的后果是「把 A 的会话悄悄算成 B 的」，之后所有备份/墓碑/恢复判定都跟着错。
 *   3. **没有登记 = 归属未确认**：读侧据此**不把它归入当前账号**（不是「归给默认账号」）。
 *      升级前写下的历史数据正是这一档：可以留给游客视图，但绝不许自动并进登录后的账号。
 *
 * 与墓碑同一处、同一个库：两者都是「这条数据属于谁、还在不在」的判定材料，分开放会让
 * 「删了但归属还在 / 归属没了但墓碑还在」这种半截状态出现两次。
 */
import type { SqliteDriverPort } from '../sqlite/driver.js'

export const SCOPE_OWNERSHIP_TABLE = 'account_object_ownership'

export const SCOPE_OWNERSHIP_SCHEMA_STATEMENTS: readonly string[] = Object.freeze([
  `CREATE TABLE IF NOT EXISTS ${SCOPE_OWNERSHIP_TABLE} (
    object_kind TEXT NOT NULL,
    object_id TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    assigned_at INTEGER NOT NULL,
    PRIMARY KEY (object_kind, object_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_account_object_ownership_scope ON ${SCOPE_OWNERSHIP_TABLE}(scope_id)`,
])

export type ScopeOwnershipCode = 'claim-conflict' | 'claim-shape'

export class ScopeOwnershipError extends Error {
  readonly code: ScopeOwnershipCode

  constructor(code: ScopeOwnershipCode, detail: string) {
    super(`scope ownership (${code}): ${detail}`)
    this.name = 'ScopeOwnershipError'
    this.code = code
  }
}

export type ScopeOwnershipClaim = {
  readonly kind: string
  readonly objectId: string
  readonly scopeId: string
  readonly at: number
}

export type ScopeOwnershipPort = {
  readonly ensureSchema: () => Promise<void>
  /** 登记归属。同一个 scope 重复登记 = 幂等；换成另一个 scope 登记 = 抛错（不改归属）。 */
  readonly claim: (input: ScopeOwnershipClaim) => Promise<{ readonly created: boolean }>
  /** 某对象的归属（`null` = 归属未确认）。 */
  readonly ownerOf: (kind: string, objectId: string) => Promise<string | null>
  /** 批量归属（列表过滤用；查不到的键不出现在返回的 Map 里）。 */
  readonly ownersOf: (kind: string, objectIds: readonly string[]) => Promise<ReadonlyMap<string, string>>
}

const requireText = (raw: unknown, what: string): string => {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ScopeOwnershipError('claim-shape', `${what} must be a non-empty string`)
  }
  return raw.trim()
}

export const createSqliteScopeOwnership = (deps: { readonly driver: SqliteDriverPort }): ScopeOwnershipPort => {
  let schemaReady: Promise<void> | null = null
  const ensureSchema = (): Promise<void> => {
    if (schemaReady === null) {
      schemaReady = (async () => {
        for (const sql of SCOPE_OWNERSHIP_SCHEMA_STATEMENTS) {
          await deps.driver.exec(sql)
        }
      })()
    }
    return schemaReady
  }

  const ownerOf = async (kind: string, objectId: string): Promise<string | null> => {
    await ensureSchema()
    const statement = await deps.driver.prepare(
      `SELECT scope_id FROM ${SCOPE_OWNERSHIP_TABLE} WHERE object_kind = ? AND object_id = ?`,
    )
    const row = await statement.get([requireText(kind, 'kind'), requireText(objectId, 'objectId')])
    const scopeId = row?.scope_id
    return typeof scopeId === 'string' && scopeId !== '' ? scopeId : null
  }

  return {
    ensureSchema,
    ownerOf,
    claim: async (input) => {
      const kind = requireText(input.kind, 'kind')
      const objectId = requireText(input.objectId, 'objectId')
      const scopeId = requireText(input.scopeId, 'scopeId')
      const existing = await ownerOf(kind, objectId)
      if (existing !== null) {
        if (existing !== scopeId) {
          throw new ScopeOwnershipError(
            'claim-conflict',
            `${kind}:${objectId} 已归属 ${existing}，不允许被 ${scopeId} 改写归属`,
          )
        }
        return { created: false }
      }
      const insert = await deps.driver.prepare(
        `INSERT INTO ${SCOPE_OWNERSHIP_TABLE} (object_kind, object_id, scope_id, assigned_at) VALUES (?, ?, ?, ?)`,
      )
      await insert.run([kind, objectId, scopeId, input.at])
      return { created: true }
    },
    ownersOf: async (kind, objectIds) => {
      const wanted = objectIds.map((id) => requireText(id, 'objectId'))
      const found = new Map<string, string>()
      if (wanted.length === 0) {
        return found
      }
      await ensureSchema()
      // 逐个查而不是拼 IN (...)：参数化 SQL 是硬要求，拼接 id 列表等于把注入面重新打开。
      const statement = await deps.driver.prepare(
        `SELECT object_id, scope_id FROM ${SCOPE_OWNERSHIP_TABLE} WHERE object_kind = ? AND object_id = ?`,
      )
      for (const objectId of wanted) {
        const row = await statement.get([requireText(kind, 'kind'), objectId])
        const scopeId = row?.scope_id
        if (typeof scopeId === 'string' && scopeId !== '') {
          found.set(objectId, scopeId)
        }
      }
      return found
    },
  }
}
