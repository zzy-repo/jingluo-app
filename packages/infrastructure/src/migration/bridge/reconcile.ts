/**
 * W8-12：全量对账（08 §5.2 第 4 步）。
 *
 * 口径只有一句话：**任何一项不一致即失败，不许「大致一致」**。
 * 所以这里没有「容忍阈值」「抽样比例」「warning 级别」——每一类检查逐条给出 ok/detail，
 * 失败信息必须是第一处不一致的具体内容（哪个 store、哪个 id、期望值与实际值）。
 *
 * 检查项（对应 08 §5.2 第 4 步点名的每一件事，W13-01 加了 branch-projection）：
 *   record-counts      每个 store 的记录数
 *   record-ids         主键集合双向相等（条数相同但换了 id 同样是失败）
 *   session-tree       `parentId` / `selectedChildId` / `rootMessageId` 的树形
 *   session-branch     会话级 `branchOf`（父会话分支来源）
 *   attachment-sha256  附件原件字节的 SHA-256（重新算 staging 里那份字节，不信任何存下来的 digest）
 *   branch-projection  会话级 `branchOf` 的投影三分账（W14-08：`sessions` 已加
 *                      `branch_of_session_id` / `branch_of_message_id` 两列 + 索引）：
 *                      已投影 / 源无分支 / 异常，异常必须点名到具体 sessionId；
 *                      同时核对它在 staging 的行里原样还在（投影 ≠ 可以改值）
 *   settings-semantics 设置语义（显式值 + 「缺省 vs 脏值回落」折算）
 *   source-fingerprint staging 记录的源指纹与版本必须等于本次快照
 *
 * 为什么额外有 source-fingerprint：前六项都可能「内部自洽但仍属于另一批数据」
 * （例如 staging 里是上一次迁移的旧快照，条数结构恰好相同）。指纹把它排除掉。
 */
import { canonicalJson } from '../canonical.js'
import { messageOf } from './errors.js'
import type { ReconcileDeps, StagingPort } from './ports.js'
import { summarizeSessionBranchLedger, type BranchOriginRecord } from './sessionBranchProjection.js'
import {
  RECONCILE_CHECKS,
  STAGING_META_KEYS,
  STAGING_TABLES,
  LEGACY_SESSION_BRANCH_FIELDS,
  legacyPrimaryKeyOf,
  legacyStagingTableOf,
  type LegacyRow,
  type ReconcileCheck,
  type ReconcileCheckId,
  type ReconcileReport,
  type SourceSnapshot,
} from './types.js'

const lookupStaged = async (staging: StagingPort, table: string, field: string) => {
  if (staging.findRow) return (key: string) => staging.findRow?.(table, key)
  const rows = await staging.readAll(table)
  const byId = new Map(rows.map((row) => [row[field], row]))
  return (key: string) => byId.get(key)
}

/** 一处具体不一致（只用于在检查体内部抛出，不对外暴露）。 */
class ReconcileMismatch extends Error {
  constructor(detail: string) {
    super(detail)
    this.name = 'ReconcileMismatch'
  }
}

const isRecord = (value: unknown): value is LegacyRow =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const asRows = (value: unknown): LegacyRow[] => (Array.isArray(value) ? value.filter(isRecord) : [])

const textOf = (value: unknown): string | null => (typeof value === 'string' ? value : null)

/** 一条消息的树形事实。`null` 表示「没有这个关系」，与「字段缺失」等价（旧数据两种写法都有）。 */
type MessageFacts = { readonly id: string; readonly parentId: string | null; readonly selectedChildId: string | null }

type SessionFacts = {
  readonly sessionId: string
  readonly rootMessageId: string | null
  readonly messages: readonly MessageFacts[]
}

const sessionIdOf = (session: LegacyRow): string => {
  const id = textOf(session.id)
  if (id === null || id.length === 0) {
    throw new ReconcileMismatch('会话记录缺 id：无法对账')
  }
  return id
}

/**
 * 从会话行里抽出树形事实并**就地校验结构**。
 *
 * 为什么要校验而不是直接比两份文本：`parentId` 指向一条不存在的消息时，
 * 两份数据可以「序列化后完全相同」却都是坏的。对账要判的是关系成立，不是字节对齐。
 */
const sessionFactsOf = (session: LegacyRow): SessionFacts => {
  const sessionId = sessionIdOf(session)
  const raw = session.messages
  if (raw !== undefined && raw !== null && !Array.isArray(raw)) {
    throw new ReconcileMismatch(`会话 ${sessionId} 的 messages 不是数组`)
  }
  const rows: LegacyRow[] = []
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!isRecord(item)) {
      // 静默跳过非对象元素等于「少一条消息也算对上」，那是伪造。
      throw new ReconcileMismatch(`会话 ${sessionId} 有非对象的消息元素`)
    }
    rows.push(item)
  }
  const byId = new Map<string, LegacyRow>()
  for (const message of rows) {
    const id = textOf(message.id)
    if (id === null || id.length === 0) {
      throw new ReconcileMismatch(`会话 ${sessionId} 有消息缺 id`)
    }
    if (byId.has(id)) {
      throw new ReconcileMismatch(`会话 ${sessionId} 里消息 id 重复：${id}`)
    }
    byId.set(id, message)
  }
  const facts: MessageFacts[] = []
  for (const message of rows) {
    const id = textOf(message.id) ?? ''
    const parentId = textOf(message.parentId)
    const selectedChildId = textOf(message.selectedChildId)
    if (parentId !== null && !byId.has(parentId)) {
      throw new ReconcileMismatch(`会话 ${sessionId} 消息 ${id} 的 parentId=${parentId} 指向不存在的消息`)
    }
    if (selectedChildId !== null) {
      const child = byId.get(selectedChildId)
      if (child === undefined) {
        throw new ReconcileMismatch(`会话 ${sessionId} 消息 ${id} 的 selectedChildId=${selectedChildId} 指向不存在的消息`)
      }
      if (textOf(child.parentId) !== id) {
        throw new ReconcileMismatch(
          `会话 ${sessionId} 消息 ${id} 的 selectedChildId=${selectedChildId} 不是它的子节点（该消息 parentId=${String(child.parentId)}）`,
        )
      }
    }
    facts.push({ id, parentId, selectedChildId })
  }
  const rootMessageId = textOf(session.rootMessageId)
  if (rootMessageId !== null && !byId.has(rootMessageId)) {
    throw new ReconcileMismatch(`会话 ${sessionId} 的 rootMessageId=${rootMessageId} 指向不存在的消息`)
  }
  return { sessionId, rootMessageId, messages: facts }
}

const bySessionId = (left: { sessionId: string }, right: { sessionId: string }): number => {
  if (left.sessionId === right.sessionId) {
    return 0
  }
  return left.sessionId < right.sessionId ? -1 : 1
}

/** 会话树签名：**按会话顺序无关**（按 id 排序）。数组内部保持创建顺序——那是分支语义的一部分。 */
const treeSignature = (sessions: readonly LegacyRow[]): string => {
  const facts = sessions.map(sessionFactsOf).sort(bySessionId)
  return canonicalJson(facts)
}

/**
 * 会话级分支来源。`branchOf` 缺省 = 不是分支会话（null），与「写了个空值」等价。
 *
 * 真实形状是对象 `{ sessionId, messageId }`（W13-05 `features/sessions/domain/fork.ts`，上游 #831）。
 * 早期实现用 `textOf(branchOf)` 只认字符串：真实对象被折算成 null，源与 staging 两侧都是 null，
 * 「分支来源被抹掉」在本项里永远对账成功、且计数恒为 0 —— 这一项对真实数据是瞎的。
 * 现在按**原值的规范化 JSON** 比对：任何改写 / 丢失（含 messageId 被改）都会让签名不等。
 *
 * 不在这里判「父会话必须存在」：W13-05 明确「删父会话不会带走子会话」，父会话已删的分支会话是
 * 合法数据；形状是否合法由 `branch-projection`（`parseBranchOrigin` 三分账）负责，失败关闭。
 */
const branchValueOf = (session: LegacyRow): unknown =>
  session.branchOf === undefined || session.branchOf === null ? null : session.branchOf

const branchSignature = (sessions: readonly LegacyRow[]): string => {
  const facts = sessions
    .map((session) => ({ sessionId: sessionIdOf(session), branchOf: branchValueOf(session) }))
    .sort(bySessionId)
  return canonicalJson(facts)
}

const idSetOf = (ids: readonly string[]): string[] => [...new Set(ids)].sort()

type SettingsFact = { readonly explicit: boolean; readonly value: string | null; readonly semantics: string }

const settingsFactsOf = (snapshot: SourceSnapshot): Map<string, SettingsFact> => {
  const facts = new Map<string, SettingsFact>()
  const keys = [...new Set([...Object.keys(snapshot.settings.entries), ...Object.keys(snapshot.settings.semantics)])]
  for (const key of keys.sort()) {
    const explicit = Object.hasOwn(snapshot.settings.entries, key)
    facts.set(key, {
      explicit,
      value: explicit ? (snapshot.settings.entries[key] ?? '') : null,
      semantics: snapshot.settings.semantics[key] ?? 'default',
    })
  }
  return facts
}

const compareSettings = (expected: Map<string, SettingsFact>, actual: Map<string, SettingsFact>): string => {
  const missing = [...expected.keys()].filter((key) => !actual.has(key))
  if (missing.length > 0) {
    throw new ReconcileMismatch(`staging 缺设置项：${missing.join(', ')}`)
  }
  const extra = [...actual.keys()].filter((key) => !expected.has(key))
  if (extra.length > 0) {
    throw new ReconcileMismatch(`staging 多出设置项：${extra.join(', ')}`)
  }
  for (const [key, want] of expected) {
    const got = actual.get(key)
    if (got === undefined) {
      throw new ReconcileMismatch(`staging 缺设置项 ${key}`)
    }
    if (got.explicit !== want.explicit) {
      throw new ReconcileMismatch(`设置 ${key} 的「是否显式设置」变了：${String(want.explicit)} → ${String(got.explicit)}`)
    }
    if (want.explicit && got.value !== want.value) {
      throw new ReconcileMismatch(`设置 ${key} 的值变了：${String(want.value)} → ${String(got.value)}`)
    }
    if (got.semantics !== want.semantics) {
      throw new ReconcileMismatch(`设置 ${key} 的生效语义变了：${want.semantics} → ${got.semantics}`)
    }
  }
  return `设置 ${expected.size} 项：显式/缺省与生效语义逐一相等`
}

const runCheck = async (id: ReconcileCheckId, body: () => Promise<string>): Promise<ReconcileCheck> => {
  try {
    return { id, ok: true, detail: await body() }
  } catch (error) {
    if (error instanceof ReconcileMismatch) {
      return { id, ok: false, detail: error.message }
    }
    // 检查本身读不动 staging 也算失败：不知道有没有一致，就是没一致。
    return { id, ok: false, detail: `${id} 检查无法完成：${messageOf(error)}` }
  }
}

export type ReconcileOptions = {
  /** 可选显示观测回调：每完成一项对账检查通知一次（抛错不影响对账判定）。 */
  readonly onCheckCompleted?: (completedChecks: number, totalChecks: number) => void
}

type StagedSessionDigest = {
  readonly treeSig: string
  readonly branchSig: string
  readonly branchFields: Readonly<Record<string, string | undefined>>
}

/** 对账：快照（基准）vs staging（实际写进去的东西）。 */
export const reconcileStaged = async (
  deps: ReconcileDeps,
  snapshot: SourceSnapshot,
  options: ReconcileOptions = {},
): Promise<ReconcileReport> => {
  const storeOf = (name: string): SourceSnapshot['stores'][number] | undefined =>
    snapshot.stores.find((store) => store.name === name)

  const checks: ReconcileCheck[] = []
  const totalChecks = RECONCILE_CHECKS.length
  const pushCheck = async (id: ReconcileCheckId, body: () => Promise<string>): Promise<ReconcileCheck> => {
    const check = await runCheck(id, body)
    checks.push(check)
    try { options.onCheckCompleted?.(checks.length, totalChecks) } catch { /* observer */ }
    return check
  }

  // 在 `record-ids` 首次流式遍历 staging 表时，对合法行同步提取轻量的会话树签名、分支签名与 files 主键集合，
  // 随即释放庞大的会话 `messages` 对象引用，避免后续 3 项检查对 `sessions` 发起 3N 次重复 SQL 与 3 遍大 JSON 反序列化。
  // 一旦遇到损坏/缺失异常（`digestClean === false`），后续检查自动回退原有的逐键 `lookupStaged` 独立诊断路径。
  const sessionDigests = new Map<string, StagedSessionDigest>()
  const branchFieldDigestsByStore = new Map<string, Map<string, Readonly<Record<string, string | undefined>>>>()
  let sessionDigestsClean = false
  let branchFieldDigestsClean = false
  let cachedStagedFileIds: Set<string> | undefined

  await pushCheck('record-counts', async () => {
      const parts: string[] = []
      for (const store of snapshot.stores) {
        const actual = await deps.staging.count(legacyStagingTableOf(store.name))
        if (actual !== store.count) {
          throw new ReconcileMismatch(`${store.name}: staging ${actual} 条 ≠ 旧库 ${store.count} 条`)
        }
        parts.push(`${store.name}=${actual}`)
      }
      return `逐 store 条数一致（${parts.join(', ')}）`
  })

  await pushCheck('record-ids', async () => {
    let allSessionsClean = true
    let allBranchFieldsClean = true
    for (const store of snapshot.stores) {
      const table = legacyStagingTableOf(store.name)
      const rows = deps.staging.iterateRows?.(table) ?? await deps.staging.readAll(table)
      const key = legacyPrimaryKeyOf(store.name)
      const branchFields = LEGACY_SESSION_BRANCH_FIELDS[store.name] ?? []
      const storeBranchMap = branchFields.length > 0 ? new Map<string, Readonly<Record<string, string | undefined>>>() : undefined
      if (storeBranchMap !== undefined) {
        branchFieldDigestsByStore.set(store.name, storeBranchMap)
      }
      const fileIdsSet = store.name === 'files' ? new Set<string>() : undefined
      const ids: string[] = []
      for await (const row of rows) {
        const rowId = textOf(row[key]) ?? ''
        ids.push(rowId)
        if (fileIdsSet !== undefined) {
          fileIdsSet.add(rowId)
        }
        if (rowId.length > 0 && storeBranchMap !== undefined) {
          if (storeBranchMap.has(rowId)) {
            allBranchFieldsClean = false
          } else {
            try {
              const serializedFields: Record<string, string | undefined> = {}
              for (const field of branchFields) {
                serializedFields[field] = row[field] === undefined ? undefined : canonicalJson(row[field])
              }
              storeBranchMap.set(rowId, serializedFields)
            } catch {
              allBranchFieldsClean = false
            }
          }
        }
        if (store.name === 'sessions') {
          if (rowId.length === 0 || sessionDigests.has(rowId)) {
            allSessionsClean = false
          } else {
            try {
              const serializedFields = storeBranchMap?.get(rowId) ?? {}
              sessionDigests.set(rowId, {
                treeSig: treeSignature([row]),
                branchSig: branchSignature([row]),
                branchFields: serializedFields,
              })
            } catch {
              allSessionsClean = false
            }
          }
        }
      }
      const actualIds = idSetOf(ids)
      if (actualIds.some((id) => id.length === 0)) {
        throw new ReconcileMismatch(`${store.name}: staging 有记录缺主键 ${key}`)
      }
      const expectedIds = idSetOf(store.ids)
      const missing = expectedIds.filter((id) => !actualIds.includes(id))
      if (missing.length > 0) {
        throw new ReconcileMismatch(`${store.name}: staging 缺 ${missing.length} 个主键（首个 ${missing[0] ?? ''}）`)
      }
      const extra = actualIds.filter((id) => !expectedIds.includes(id))
      if (extra.length > 0) {
        throw new ReconcileMismatch(`${store.name}: staging 多出 ${extra.length} 个主键（首个 ${extra[0] ?? ''}）`)
      }
      if (fileIdsSet !== undefined) {
        cachedStagedFileIds = fileIdsSet
      }
    }
    sessionDigestsClean = allSessionsClean
    branchFieldDigestsClean = allBranchFieldsClean
    return '主键集合双向相等'
  })

  await pushCheck('session-tree', async () => {
    const sessions = storeOf('sessions')
    if (sessions === undefined) {
      throw new ReconcileMismatch('快照里没有 sessions，无法对账树形')
    }
    if (sessionDigestsClean) {
      for (const session of sessions.records) {
        const sid = sessionIdOf(session)
        const cached = sessionDigests.get(sid)
        if (cached === undefined || cached.treeSig !== treeSignature([session])) {
          throw new ReconcileMismatch('会话树形不一致：parentId / selectedChildId / rootMessageId 有一处对不上')
        }
      }
    } else {
      const lookup = await lookupStaged(deps.staging, 'sessions', 'id')
      for (const session of sessions.records) {
        const actual = await lookup(sessionIdOf(session))
        if (!actual || treeSignature([actual]) !== treeSignature([session])) {
          throw new ReconcileMismatch('会话树形不一致：parentId / selectedChildId / rootMessageId 有一处对不上')
        }
      }
    }
    const messageCount = sessions.records.reduce((sum, session) => sum + asRows(session.messages).length, 0)
    return `树形一致（${sessions.records.length} 个会话 / ${messageCount} 条消息，含同父多分支）`
  })

  await pushCheck('session-branch', async () => {
    const sessions = storeOf('sessions')
    if (sessions === undefined) {
      throw new ReconcileMismatch('快照里没有 sessions，无法对账 branchOf')
    }
    if (sessionDigestsClean) {
      for (const session of sessions.records) {
        const sid = sessionIdOf(session)
        const cached = sessionDigests.get(sid)
        if (cached === undefined || cached.branchSig !== branchSignature([session])) {
          throw new ReconcileMismatch('会话 branchOf 不一致：分支来源被改写或丢失')
        }
      }
    } else {
      const lookup = await lookupStaged(deps.staging, 'sessions', 'id')
      for (const session of sessions.records) {
        const actual = await lookup(sessionIdOf(session))
        if (!actual || branchSignature([actual]) !== branchSignature([session])) {
          throw new ReconcileMismatch('会话 branchOf 不一致：分支来源被改写或丢失')
        }
      }
    }
    const branches = sessions.records.filter((session) => branchValueOf(session) !== null).length
    return `branchOf 一致（${branches} 个分支会话）`
  })

  await pushCheck('attachment-sha256', async () => {
      const rows = await deps.staging.readAll(STAGING_TABLES.attachments)
      const actual = new Map<string, LegacyRow>()
      for (const row of rows) {
        const id = textOf(row.id)
        if (id === null || id.length === 0) {
          throw new ReconcileMismatch('staging 附件表有记录缺 id')
        }
        actual.set(id, row)
      }
      const expectedIds = new Set(snapshot.attachments.map((attachment) => attachment.fileId))
      const extra = [...actual.keys()].filter((id) => !expectedIds.has(id))
      if (extra.length > 0) {
        throw new ReconcileMismatch(`staging 多出 ${extra.length} 个附件条目（首个 ${extra[0] ?? ''}）`)
      }
      const stagedFileIds =
        cachedStagedFileIds ??
        new Set((await deps.staging.readAll(legacyStagingTableOf('files'))).map((file) => textOf(file.id) ?? ''))
      let originals = 0
      for (const attachment of snapshot.attachments) {
        const row = actual.get(attachment.fileId)
        if (row === undefined) {
          throw new ReconcileMismatch(`staging 缺附件条目 ${attachment.fileId}`)
        }
        if (textOf(row.origin) !== attachment.origin) {
          throw new ReconcileMismatch(
            `附件 ${attachment.fileId} 的来源变了：${attachment.origin} → ${String(row.origin)}`,
          )
        }
        if (attachment.origin !== 'original') {
          continue
        }
        originals += 1
        let digest: string
        if (deps.hashStagedOriginal) {
          const actual = await deps.hashStagedOriginal(attachment.fileId)
          if (!actual || actual.byteLength !== attachment.bytes) {
            throw new ReconcileMismatch(`附件 ${attachment.fileId} 的暂存原件缺失或长度不符`)
          }
          digest = actual.sha256
        } else {
          const bytes = await deps.staging.readOriginal(attachment.fileId)
          if (bytes === undefined) {
            throw new ReconcileMismatch(`附件 ${attachment.fileId} 在 staging 里没有原件字节`)
          }
          digest = await deps.checksum.sha256(bytes)
        }
        if (digest !== attachment.sha256) {
          throw new ReconcileMismatch(
            `附件 ${attachment.fileId} 原件哈希不一致：旧库 ${String(attachment.sha256)} / staging ${digest}`,
          )
        }
        if (!stagedFileIds.has(attachment.fileId)) {
          throw new ReconcileMismatch(`附件 ${attachment.fileId} 有原件，但 staging 的 files 表里没有对应行`)
        }
      }
      // v13+ 才会有的二进制列（`appAssets.blob` 这类，W13-01 B）：字节同样要重算，不信快照里存的 digest。
      // 这一步是「背景图真的搬过去了、没变成一句摘要」的唯一证据。
      let binaries = 0
      for (const binary of snapshot.binaries ?? []) {
        const bytes = await deps.staging.readOriginal(binary.ref)
        if (bytes === undefined) {
          throw new ReconcileMismatch(`${binary.store} 主键 ${binary.key} 的 ${binary.field}：staging 里没有字节`)
        }
        const digest = await deps.checksum.sha256(bytes)
        if (digest !== binary.sha256) {
          throw new ReconcileMismatch(
            `${binary.store} 主键 ${binary.key} 的 ${binary.field} 字节哈希不一致：快照 ${binary.sha256} / staging ${digest}`,
          )
        }
        binaries += 1
      }
      return `附件 ${snapshot.attachments.length} 项：原件 ${originals} 个字节哈希逐一相等，其余为旧数据本来就缺原件；二进制列 ${binaries} 项字节哈希逐一相等`
  })

  await pushCheck('branch-projection', async () => {
      // W14-08：`branchOf` 不再是「没有列可落」的字段。`sessions` 有了
      // `branch_of_session_id` / `branch_of_message_id`（+ 索引），所以这一项从「数出来记账」
      // 升级成**三分账**：已投影 / 源无分支 / 异常，且异常必须点名到 sessionId。
      // 仍然保留 staging 保真核对：投影的前提是「搬过来的值一个字节都没变」。
      const records: BranchOriginRecord[] = []
      for (const store of snapshot.stores) {
        const fields = LEGACY_SESSION_BRANCH_FIELDS[store.name] ?? []
        if (fields.length === 0) {
          continue
        }
        const primaryKey = legacyPrimaryKeyOf(store.name)
        const cachedStoreFields = branchFieldDigestsClean ? branchFieldDigestsByStore.get(store.name) : undefined
        const lookup = cachedStoreFields !== undefined
          ? undefined
          : await lookupStaged(deps.staging, legacyStagingTableOf(store.name), primaryKey)
        for (const record of store.records) {
          const key = textOf(record[primaryKey]) ?? ''
          for (const field of fields) {
            if (record[field] === undefined) {
              continue
            }
            if (cachedStoreFields !== undefined) {
              const stagedFields = cachedStoreFields.get(key)
              if (stagedFields === undefined) {
                throw new ReconcileMismatch(`${store.name} 主键 ${key} 在 staging 里没有行，${field} 无从投影`)
              }
              if (stagedFields[field] !== canonicalJson(record[field])) {
                throw new ReconcileMismatch(
                  `${store.name} 主键 ${key} 的 ${field} 在 staging 里变了：应当原样往返（投影 ≠ 可以改）`,
                )
              }
            } else {
              const stagedRow = await lookup!(key)
              if (stagedRow === undefined) {
                throw new ReconcileMismatch(`${store.name} 主键 ${key} 在 staging 里没有行，${field} 无从投影`)
              }
              if (canonicalJson(stagedRow[field]) !== canonicalJson(record[field])) {
                throw new ReconcileMismatch(
                  `${store.name} 主键 ${key} 的 ${field} 在 staging 里变了：应当原样往返（投影 ≠ 可以改）`,
                )
              }
            }
          }
          records.push({ store: store.name, sessionId: key, branchOf: record[fields[0] as string] })
        }
      }
      const ledger = summarizeSessionBranchLedger(records)
      if (ledger.anomalies.length > 0) {
        // 异常一律失败关闭，并把三分账与每一条的 sessionId 一起写进失败信息：
        // 「有 3 条异常」这种说法在这里不被接受，必须能直接去查那三个会话。
        const located = ledger.anomalies
          .map((anomaly) => `${anomaly.sessionId}（${anomaly.store}：${anomaly.reason}）`)
          .join('；')
        throw new ReconcileMismatch(
          `分支来源有 ${ledger.anomalies.length} 条异常，拒绝提交（总数 ${ledger.total} = 已投影 ${ledger.projected.length} + 源无分支 ${ledger.sourceWithoutBranch.length} + 异常 ${ledger.anomalies.length}）：${located}`,
        )
      }
      return ledger.detail
  })

  await pushCheck('settings-semantics', async () => {
      const expected = settingsFactsOf(snapshot)
      const actual = new Map<string, SettingsFact>()
      for (const row of await deps.staging.readAll(STAGING_TABLES.settings)) {
        const key = textOf(row.key)
        if (key === null || key.length === 0) {
          throw new ReconcileMismatch('staging 设置表有记录缺 key')
        }
        actual.set(key, {
          explicit: row.explicit === true,
          value: textOf(row.value),
          semantics: textOf(row.semantics) ?? 'default',
        })
      }
      return compareSettings(expected, actual)
  })

  await pushCheck('source-fingerprint', async () => {
      const stagedFingerprint = await deps.staging.readMeta(STAGING_META_KEYS.sourceFingerprint)
      if (stagedFingerprint !== snapshot.sourceFingerprint) {
        throw new ReconcileMismatch(
          `staging 记录的源指纹与本次快照不同：${String(stagedFingerprint)} ≠ ${snapshot.sourceFingerprint}`,
        )
      }
      const stagedVersion = await deps.staging.readMeta(STAGING_META_KEYS.sourceVersion)
      if (stagedVersion !== String(snapshot.sourceVersion)) {
        throw new ReconcileMismatch(`staging 记录的来源版本是 ${String(stagedVersion)}，快照是 v${snapshot.sourceVersion}`)
      }
      const stagedTarget = await deps.staging.readMeta(STAGING_META_KEYS.targetSchema)
      if (stagedTarget !== String(snapshot.targetVersion)) {
        throw new ReconcileMismatch(`staging 记录的目标版本是 ${String(stagedTarget)}，应为 v${snapshot.targetVersion}`)
      }
      return `源指纹 v${snapshot.sourceVersion}→v${snapshot.targetVersion} 与 staging 记录一致`
  })

  const ordered = RECONCILE_CHECKS.map((id) => {
    const found = checks.find((check) => check.id === id)
    if (found === undefined) {
      // 少跑一项就是没对账；宁可自报失败，也不让集合悄悄缩水。
      return { id, ok: false, detail: `${id} 未执行` }
    }
    return found
  })

  return { ok: ordered.every((check) => check.ok), checks: ordered }
}
