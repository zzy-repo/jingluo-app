/**
 * 撤销记录（前像）的读写与执行 —— 恢复 / 导入 / 迁移 / 批删**同一份**。
 *
 * 三条硬口径：
 *   1. **前像读失败必须终止**：{@link collectBeforeImages} 不 catch 读取异常，
 *      也不把异常折成 `existed: false`。折了的话回滚会「成功」地把本来存在的数据删掉。
 *   2. **撤销逐项做、逐项收集问题，绝不早停**（能撤多少撤多少，剩下的如实报出来）。
 *   3. 大对象（原件字节 / 素材字节）落成撤销区里的 blob 文件，不进 JSON。
 *
 * 兼容旧格式（升级路径，别删）：上一个版本把撤销记录写成 `undo/<txId>.json`，
 * 形状是 `{ schema:1, txId, sessions:[{id,existed,session}], attachments:[{id,existed,meta}] }`。
 * 已经装在用户手机上的 journal 就是那个形状 —— 新版本照样要能结清它（读时转换成统一
 * 的 entries 口径），否则升级之后那些半截事务永远不会被收拾。旧格式没有原件前像，
 * 这是那一版的既有缺口，如实留在注释里，不在新事务里重演。
 */
import {
  describeTxnError,
  isHighRiskOperation,
  type HighRiskOperation,
  type UndoEntry,
  type UndoEntryKind,
  type UndoRecord,
} from './types.js'
import type { StagingJournalPort, TxnFileStore } from './journal.js'
import { removeTree } from './journal.js'

const encodeUtf8 = (text: string): Uint8Array => new TextEncoder().encode(text)
const decodeUtf8 = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

export const undoDirOf = (txId: string): string => `undo/${txId}`
export const undoRecordPathOf = (journal: StagingJournalPort, txId: string): string =>
  journal.pathOf(`${undoDirOf(txId)}/record.json`)
/** 旧格式路径（只读兼容 + 结清后清理）。 */
export const legacyUndoPathOf = (journal: StagingJournalPort, txId: string): string =>
  journal.pathOf(`undo/${txId}.json`)

export type UndoBlobRef = {
  readonly path: string
  readonly sha256: string
  readonly byteLength: number
}

/** 读到的撤销记录 + 它是不是旧格式（旧格式缺原件前像，结清时要如实写进 note）。 */
export type LoadedUndoRecord = {
  readonly record: UndoRecord
  readonly legacy: boolean
}

export type UndoStore = {
  readonly dir: string
  readonly recordPath: string
  /** 前像大对象落盘（撤销时按 path 读回）。 */
  putBlob(id: string, bytes: Uint8Array): Promise<UndoBlobRef>
  readBlob(path: string): Promise<Uint8Array>
  writeRecord(record: UndoRecord): Promise<void>
  readRecord(context: { readonly operation: HighRiskOperation; readonly scopeId: string }): Promise<LoadedUndoRecord | undefined>
  /** 结清后清理：`undo/<txId>/` 目录 + 旧格式的 `undo/<txId>.json`。 */
  remove(): Promise<void>
}

const isUndoEntry = (value: unknown): value is UndoEntry => {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const entry = value as Partial<UndoEntry>
  return typeof entry.kind === 'string' && typeof entry.id === 'string' && typeof entry.existed === 'boolean'
}

/** 新格式：`{ schema:1, operation, txId, scopeId, entries:[...] }`。 */
const isUndoRecord = (value: unknown): value is UndoRecord => {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const record = value as Partial<UndoRecord>
  return (
    record.schema === 1 &&
    isHighRiskOperation(record.operation) &&
    typeof record.txId === 'string' &&
    typeof record.scopeId === 'string' &&
    Array.isArray(record.entries) &&
    record.entries.every(isUndoEntry)
  )
}

/**
 * 旧格式 → 统一 entries。旧格式只有「会话 + 附件元数据」两类前像（原件字节没记），
 * 这是上一版的缺口；能撤的照撤，撤不了的不能编。
 */
const convertLegacyUndo = (
  parsed: unknown,
  context: { readonly operation: HighRiskOperation; readonly scopeId: string; readonly txId: string },
): LoadedUndoRecord | undefined => {
  if (typeof parsed !== 'object' || parsed === null) {
    return undefined
  }
  const legacy = parsed as {
    readonly schema?: unknown
    readonly sessions?: unknown
    readonly attachments?: unknown
  }
  if (legacy.schema !== 1) {
    return undefined
  }
  const entries: UndoEntry[] = []
  if (Array.isArray(legacy.sessions)) {
    for (const raw of legacy.sessions) {
      const item = raw as { readonly id?: unknown; readonly existed?: unknown; readonly session?: unknown }
      if (typeof item.id !== 'string' || typeof item.existed !== 'boolean') {
        return undefined
      }
      entries.push({
        kind: 'session',
        id: item.id,
        existed: item.existed,
        before: item.existed ? (item.session ?? null) : null,
      })
    }
  }
  if (Array.isArray(legacy.attachments)) {
    for (const raw of legacy.attachments) {
      const item = raw as { readonly id?: unknown; readonly existed?: unknown; readonly meta?: unknown }
      if (typeof item.id !== 'string' || typeof item.existed !== 'boolean') {
        return undefined
      }
      entries.push({
        kind: 'attachment-meta',
        id: item.id,
        existed: item.existed,
        before: item.existed ? (item.meta ?? null) : null,
      })
    }
  }
  return {
    legacy: true,
    record: {
      schema: 1,
      operation: context.operation,
      txId: context.txId,
      scopeId: context.scopeId,
      createdAt: 0,
      protectUntil: 0,
      entries,
    },
  }
}

export const createUndoStore = (deps: {
  readonly files: TxnFileStore
  readonly journal: StagingJournalPort
  readonly txId: string
  readonly hash: (bytes: Uint8Array) => Promise<string>
}): UndoStore => {
  const dir = deps.journal.pathOf(undoDirOf(deps.txId))
  const recordPath = undoRecordPathOf(deps.journal, deps.txId)
  const legacyPath = legacyUndoPathOf(deps.journal, deps.txId)
  let blobIndex = 0
  return {
    dir,
    recordPath,
    putBlob: async (id, bytes) => {
      blobIndex += 1
      const safe = id.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40)
      const path = `${dir}/blobs/${blobIndex.toString().padStart(4, '0')}-${safe}.bin`
      const sha256 = (await deps.hash(bytes)).toLowerCase()
      await deps.files.writeBytes(path, bytes)
      return { path, sha256, byteLength: bytes.length }
    },
    readBlob: async (path) => deps.files.readBytes(path),
    writeRecord: async (record) => {
      await deps.files.writeBytes(recordPath, encodeUtf8(JSON.stringify(record)))
    },
    readRecord: async (context) => {
      try {
        const parsed: unknown = JSON.parse(decodeUtf8(await deps.files.readBytes(recordPath)))
        if (isUndoRecord(parsed)) {
          return { record: parsed, legacy: false }
        }
        return convertLegacyUndo(parsed, { ...context, txId: deps.txId })
      } catch {
        // 新路径不存在 / 读不出来：再看旧格式（升级路径）。
      }
      try {
        const parsed: unknown = JSON.parse(decodeUtf8(await deps.files.readBytes(legacyPath)))
        return isUndoRecord(parsed) ? { record: parsed, legacy: false } : convertLegacyUndo(parsed, { ...context, txId: deps.txId })
      } catch {
        return undefined
      }
    },
    remove: async () => {
      await removeTree(deps.files, dir)
      try {
        await deps.files.remove(dir)
      } catch {
        // 目录条目本身不存在时不管；真正的清理靠 removeTree。
      }
      try {
        await deps.files.remove(legacyPath)
      } catch {
        // 旧格式不存在 = 正常
      }
    },
  }
}

/** 前像查询：`deleted: true` 表示本次事务**删除**了这条记录（撤销要按前像重建）。 */
export type BeforeImageQuery = {
  readonly kind: UndoEntryKind
  readonly id: string
  readonly deleted?: boolean
}

/** 前像读取结果。`existed` 只能由端口如实给出（拿不到就抛，不许猜）。 */
export type BeforeImageRead = {
  readonly existed: boolean
  /** JSON 安全的前像；`existed: true` 时必须有（可以是 null 值本身）。 */
  readonly before?: unknown
  /** 大对象前像（原件字节等）：落成撤销区 blob。 */
  readonly blob?: Uint8Array
}

/**
 * 采集前像。**任何读取异常原样变成抛错**，调用方据此终止操作（此时主库一个字节都没动）。
 */
export const collectBeforeImages = async (input: {
  readonly queries: readonly BeforeImageQuery[]
  readonly read: (query: BeforeImageQuery) => Promise<BeforeImageRead>
  readonly undo: UndoStore
}): Promise<readonly UndoEntry[]> => {
  const entries: UndoEntry[] = []
  for (const query of input.queries) {
    let read: BeforeImageRead
    try {
      read = await input.read(query)
    } catch (error) {
      // 不折成 existed:false —— 把读异常当「不存在」，回滚就会删掉本来存在的数据。
      throw new Error(
        `读前像失败，终止本次操作（禁止把读取异常当成「记录不存在」）：${query.kind}:${query.id}: ${describeTxnError(error)}`,
      )
    }
    if (typeof read.existed !== 'boolean') {
      throw new Error(`读前像返回形状不认（${query.kind}:${query.id}）：existed 必须是布尔`)
    }
    const hasBefore = read.before !== undefined
    const hasBlob = read.blob !== undefined
    if (read.existed !== (hasBefore || hasBlob)) {
      throw new Error(
        `读前像自相矛盾（${query.kind}:${query.id}）：existed=${String(read.existed)} 但前像${
          hasBefore || hasBlob ? '存在' : '缺失'
        }`,
      )
    }
    if (!read.existed) {
      entries.push({
        kind: query.kind,
        id: query.id,
        existed: false,
        before: null,
        ...(query.deleted === true ? { deleted: true } : {}),
      })
      continue
    }
    const blobRef = read.blob === undefined ? undefined : await input.undo.putBlob(query.id, read.blob)
    entries.push({
      kind: query.kind,
      id: query.id,
      existed: true,
      before: read.before ?? null,
      ...(query.deleted === true ? { deleted: true } : {}),
      ...(blobRef === undefined
        ? {}
        : { blobPath: blobRef.path, sha256: blobRef.sha256, byteLength: blobRef.byteLength }),
    })
  }
  return entries
}

/**
 * 逐项撤销（**逆序**：后写的先撤），一项失败不停其余项。
 * 返回问题清单：空数组 = 全部撤成功（只有这时才允许标 `rolled-back`）。
 */
export const applyUndoRecord = async (
  record: UndoRecord,
  run: (entry: UndoEntry) => Promise<void>,
): Promise<readonly string[]> => {
  const problems: string[] = []
  const entries = [...record.entries].reverse()
  for (const entry of entries) {
    try {
      await run(entry)
    } catch (error) {
      problems.push(`${entry.kind}:${entry.id}: ${describeTxnError(error)}`)
    }
  }
  return problems
}
