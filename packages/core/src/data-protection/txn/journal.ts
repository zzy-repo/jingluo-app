/**
 * 文件级 journal（`<root>/<scopeKey>/<name>.journal.json`）—— 恢复与导入**同一份实现**。
 *
 * 写法与备份清单同一口径：先写 `.tmp` 再原子改名；读不出来 / 形状不认 ⇒ 返回 null。
 * 但**撤销记录缺失时不许假装已回滚**（见 protocol.ts 的 settle）。
 *
 * 注意 `scopeKey` 必须**在调用时**解析（不能构造时冻死）：切号之后 journal 要指向新 scope，
 * 否则暂存记录与撤销记录会落进上一个账号的目录（P0-06 的串味路径）。
 */
import { describeTxnError, isHighRiskOperation, TXN_STATES, type HighRiskJournalRecord } from './types.js'

/** journal / 暂存区 / 撤销记录所需的文件能力（`FilePort` 的结构子集，core 不认平台实现）。 */
export type TxnFileStore = {
  readBytes(path: string): Promise<Uint8Array>
  writeBytes(path: string, bytes: Uint8Array): Promise<void>
  remove(path: string): Promise<void>
  list(prefix?: string): Promise<readonly string[]>
  hashFile?(path: string): Promise<{ readonly byteLength: number; readonly sha256: string }>
}

/** 原子改名端口（生产 = `createFilePortRename`）。 */
export type TxnRenamePort = {
  rename(from: string, to: string): Promise<void>
}

export type StagingJournalPort = {
  read(): Promise<HighRiskJournalRecord | null>
  write(record: HighRiskJournalRecord): Promise<void>
  clear(): Promise<void>
  /** 暂存区路径（同一事务的对象都写在这下面，scope 已参与路径）。 */
  pathOf(name: string): string
  /** 暂存区根（清理用）。 */
  readonly root: string
}

/**
 * scope → 路径段：逻辑路径不认 `:` / `@` 等字符，所以做净化 + 短哈希后缀，
 * 避免 `a:b` 与 `a_b` 撞同一个目录（撞了就是跨账号共用暂存区）。
 */
export const scopeKeyOf = (scopeId: string): string => {
  let clean = ''
  for (const ch of scopeId) {
    clean += /[A-Za-z0-9._-]/.test(ch) ? ch : '_'
  }
  let hash = 0x811c9dc5
  for (let index = 0; index < scopeId.length; index += 1) {
    hash ^= scopeId.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  const suffix = (hash >>> 0).toString(16).padStart(8, '0')
  const head = clean.slice(0, 48)
  return head === '' ? `scope-${suffix}` : `${head}-${suffix}`
}

const decodeUtf8 = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)
const encodeUtf8 = (text: string): Uint8Array => new TextEncoder().encode(text)

/**
 * 形状校验：字段缺失/取值不认 ⇒ false（调用方按「没有 journal」处理）。
 * `operation` 必须是共用协议登记的高风险操作，`state` 必须是四态之一 ——
 * 认不出的状态不允许被静默当成「已提交」或「已回滚」。
 */
export const isJournalRecord = (value: unknown): value is HighRiskJournalRecord => {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const record = value as Partial<HighRiskJournalRecord>
  return (
    record.schema === 1 &&
    isHighRiskOperation(record.operation) &&
    typeof record.scopeId === 'string' &&
    typeof record.txId === 'string' &&
    typeof record.targetId === 'string' &&
    typeof record.state === 'string' &&
    (TXN_STATES as readonly string[]).includes(record.state) &&
    typeof record.planDigest === 'string'
  )
}

export const createStagingJournal = (deps: {
  readonly files: TxnFileStore
  readonly rename: TxnRenamePort
  readonly root: string
  readonly scopeId: string
  /** journal 文件名（恢复与导入、迁移与批删各一份，互不覆盖）。 */
  readonly name: string
  /** For witness-backed operations, corruption and read failures must block settlement. */
  readonly isMissing?: (error: unknown) => boolean
}): StagingJournalPort => {
  const base = `${deps.root}/${scopeKeyOf(deps.scopeId)}`
  const journalPath = `${base}/${deps.name}.journal.json`
  return {
    root: base,
    pathOf: (name) => `${base}/${name}`,
    read: async () => {
      let bytes: Uint8Array
      try {
        bytes = await deps.files.readBytes(journalPath)
      } catch (error) {
        if (deps.isMissing !== undefined && !deps.isMissing(error)) throw error
        return null
      }
      try {
        const parsed: unknown = JSON.parse(decodeUtf8(bytes))
        if (isJournalRecord(parsed)) return parsed
      } catch (error) {
        if (deps.isMissing !== undefined) throw error
      }
      if (deps.isMissing !== undefined) throw new Error(`导入 journal 格式无效（${journalPath}）`)
      return null
    },
    write: async (record) => {
      const tmp = `${journalPath}.tmp`
      try {
        await deps.files.writeBytes(tmp, encodeUtf8(JSON.stringify(record, null, 2)))
        await deps.rename.rename(tmp, journalPath)
      } catch (error) {
        throw new Error(`journal 写入失败（${journalPath}）：${describeTxnError(error)}`)
      }
    },
    clear: async () => {
      try {
        await deps.files.remove(journalPath)
      } catch {
        // 删不掉就留着：下次仍能读到上一次的状态，不影响正确性。
      }
    },
  }
}

/** 清一棵逻辑目录（暂存区/撤销区回收）。删不掉的留给下一次，不阻塞正确性。 */
export const removeTree = async (files: TxnFileStore, prefix: string): Promise<number> => {
  let entries: readonly string[]
  try {
    entries = await files.list(prefix)
  } catch {
    return 0
  }
  let removed = 0
  for (const path of entries) {
    try {
      await files.remove(path)
      removed += 1
    } catch {
      // 留给下一次清理
    }
  }
  return removed
}
