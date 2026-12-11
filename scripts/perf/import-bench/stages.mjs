/**
 * `scripts/perf/import-bench` 的**阶段编排**：把「设置页 → 旧版鲸落备份导入」这条链路按生产代码
 * 切成可分别计时的一段段，**不改生产代码、也不另写一份等价实现**。
 *
 * ## 量与生产一一对应（每一段都指向真实导出，不是仿写）
 *
 * | 阶段（报告里的名字） | 生产代码 | 本文件怎么拿到 |
 * |---|---|---|
 * | `read`（选档/读取） | `dirPort.list()` / `dirPort.read()`（真机是原生备份目录） | 自己的 fs 端口，按调用计时 |
 * | `unpack`（解包解析） | `legacyBackupArchive.ts:readLegacyBackupSet` | 整段耗时 − `read` |
 * | `export`（源侧摘要） | `exporter.ts:exportLegacySnapshot`（canonicalJson + 每个原件 sha256 + 指纹） | 单独调一次（见「两遍跑」） |
 * | `probe`（目标探测） | `merge.ts:planMerge` 经 `sqliteTargetPorts.ts:createSqliteTargetProbePort` | 包一层探针端口计时 |
 * | `write`（写入） | `mergedApply.ts:applyMergedStagedToTarget` → `targetApply.ts:applyStagedToTarget` | apply 总耗时 − probe |
 * | `readback`（目标回读） | `readBack.ts:verifyTargetReadBack`（7 项校验，逐会话 + 原件 sha256） | 包一层读回端口计时 |
 * | `commit`（提交） | `runInTransaction` 的 BEGIN…COMMIT | `instrument.mjs` 的 `commitMsOf` |
 *
 * 端到端（`prepare` + `merge`）直接调**生产入口** `manualBackupMerge.ts:prepareManualBackupMerge`：
 * 它内部自己再导一次快照（导出 → 内存 staging 视图 → 事务里 apply + 读回），所以
 * `export` 阶段会出现两次（一次是我们的分段口径，一次是生产入口里的那次）。两遍的关系是：
 * **端到端数字是权威的**，分段数字用来解释「时间花在哪」，`crossCheck` 字段给出两者的差额。
 *
 * ## 目标库
 *
 * 真 SQLite（`node:sqlite`，Node ≥ 22.5）：`--driver memory` 是 `:memory:`，`--driver file`
 * 是临时目录里的真库文件（有 journal / fsync，更接近真机，但慢且受磁盘影响）。
 * schema 由生产 `applySqliteSchema` 建、墓碑表由 `applyTombstoneSchema` 建 —— 与
 * `sqliteHost.ts:101` 的装配顺序一致；不建墓碑表的话 `preserveExisting` 会拒绝（`scope-unavailable`）。
 */
import { createHash } from 'node:crypto'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { installTsResolve, moduleUrl } from '../../../tests/helpers/dom-env.mjs'
import { createNodeSqliteDriver } from '../../../tests/helpers/node-sqlite-driver.mjs'
import { createChecksumProbe, createDriverProbe, emptyStats, measure, nowMs, setPhase } from './instrument.mjs'

/** 基准里假装「磁盘够用」的字节数（不是真实磁盘测量：`ensureStagingSpace` 只用它做一次比较）。 */
export const FREE_BYTES = 64 * 1024 * 1024 * 1024

/** 假原件逻辑路径的前缀：内容仓替身靠它把 `logicalPath` 还原成 `fileId`。 */
const BENCH_ORIGINAL_SCHEME = 'bench-original://'

/**
 * **内存内容寻址仓**（`ContentAddressedStorePort` 的替身，只在基准里用）。
 *
 * ## 为什么基准必须自己提供一个
 *
 * 生产里 `file_objects.storage_path` 非空才意味着「字节在内容仓里」。而 `storage_path` 只有
 * 走 `stagedObjects` 那条写入分支（`targetApply.ts` §④）才会被写上；那条分支把字节交给
 * `store.putObject(scopeId, {logicalPath})`，并由仓返回 `storagePath`。
 *
 * 不绑仓 ⇒ 每一行都写 `bytes` 列 ⇒ 物理身份被判成 `legacy-bytes` ⇒ 读回阶段**跨 id 一律不
 * 复用**。于是就出现了「基准在旧形态上复用收益恒为 0」这个观测 —— 但那既可能是样本没有
 * 重复字节，也可能是根本没绑仓，两者必须能分开测。这个替身就是用来把「绑仓」这件事变成
 * 一个可开关的实验条件。
 *
 * ## 替身与生产实现的对齐点（只对齐**可观测语义**）
 *
 * · **地址 = sha256**：同一份字节两次 `putObject` 得到同一个 `storagePath`，第二次
 *   `deduplicated: true`。这正是「N 条登记 / K 个物理对象」的机制。
 * · **发布后回读校验**：`verifyObject` 真的把仓里的字节重新算一遍 sha256，不凭「键在」就回
 *   `'ok'`（生产 `verifyAtPath` 同口径）；长度不符先报 `'size-mismatch'`。
 * · **`scopeId` 参与路径**：`storagePath` 里只有 `scopeHash`（对 scopeId 取 sha256 前 16 位），
 *   与原实现同构。
 * · **哈希走落进来的 `checksum`**：生产 `createContentAddressedStore` 的 `hash` 是被注入的，
 *   所以替身用同一个探针算摘要，哈希成本照旧归到当前阶段，不会被漏记。
 *
 * **没有**对齐的部分（本基准不声称覆盖）：staging 临时文件 / 原子 rename / fsync / 真实磁盘
 * 容量。这些是内容仓的持久化强度问题，不是「去重命中」这件事的机制，本基准不量它们。
 *
 * @param {object} input
 * @param {{ readOriginal: (fileId: string) => Promise<Uint8Array | undefined> }} input.source 原件字节来源（真备份读取端）
 * @param {{ sha256: (bytes: Uint8Array) => Promise<string> }} input.checksum 摘要器（探针）
 * @param {string} input.scopeId 作用域（与写入/读回端口同一份）
 */
export const createMemoryObjectStore = ({ source, checksum, scopeId }) => {
  /** key = `${scopeHash}/${sha256}`；真实对象数 = `objects.size`（这就是「物理对象数」的地面真值）。 */
  const objects = new Map()
  const counter = {
    putCalls: 0,
    /** 真写了字节的次数（去重未命中）。 */
    writes: 0,
    /** 命中已有对象的次数（`deduplicated: true`）。 */
    hits: 0,
    putBytes: 0,
    verifyCalls: 0,
    getCalls: 0,
    /** 见过的不同 sha256 数（= 真被写进仓的物理对象数）。 */
    distinctSha: new Set(),
  }
  const scopeHashOf = (id) => createHash('sha256').update(`import-bench\u001f${id}`).digest('hex').slice(0, 16)
  const storagePathOf = (id, sha256) => `objects/${scopeHashOf(id)}/${sha256.slice(0, 2)}/${sha256}`
  const keyOf = (id, sha256) => `${scopeHashOf(id)}/${sha256}`

  const verifyObject = async (id, sha256, expectedBytes) => {
    counter.verifyCalls += 1
    const stored = objects.get(keyOf(id, sha256))
    if (stored === undefined) return 'missing'
    if (stored.byteLength !== expectedBytes) return 'size-mismatch'
    // **真回读重算**：不能因为「键在」就判 ok（生产 `verifyAtPath` 就是这样，长度只是廉价前置筛子）。
    const digest = await checksum.sha256(stored.slice())
    return digest === sha256 ? 'ok' : 'hash-mismatch'
  }

  const store = {
    /**
     * 只支持路径源：字节源在这里用不到（写入分支给的就是 `{ logicalPath }`），
     * 而故意不支持能保证「基准量到的一定是 production 那条分块通道的等价物」。
     */
    putObject: async (id, from, options) => {
      counter.putCalls += 1
      let bytes
      if (from instanceof Uint8Array) {
        bytes = from
      } else {
        const logicalPath = from?.logicalPath
        if (typeof logicalPath !== 'string' || !logicalPath.startsWith(BENCH_ORIGINAL_SCHEME)) {
          throw new Error(`内容仓替身只认得 ${BENCH_ORIGINAL_SCHEME} 前缀的逻辑路径（收到 ${String(logicalPath)}）`)
        }
        const fileId = logicalPath.slice(BENCH_ORIGINAL_SCHEME.length)
        bytes = await source.readOriginal(fileId)
        if (bytes === undefined) {
          throw new Error(`内容仓替身：备份里读不到原件字节（${fileId}）`)
        }
      }
      const sha256 = await checksum.sha256(bytes)
      const key = keyOf(id, sha256)
      const storagePath = storagePathOf(id, sha256)
      const existing = objects.get(key)
      if (existing !== undefined) {
        // 去重命中：**不重写字节**，但要真校验一遍（生产同样回读重算，不能凭键在就发收据）。
        if (options?.preserveExisting === true || options?.requireExisting === true) {
          const state = await verifyObject(id, sha256, existing.byteLength)
          if (state !== 'ok') throw new Error(`内容仓替身：去重命中但对象校验失败（${state}）`)
        }
        counter.hits += 1
        return { sha256, byteLength: existing.byteLength, storagePath, deduplicated: true }
      }
      objects.set(key, Uint8Array.from(bytes))
      counter.writes += 1
      counter.putBytes += bytes.byteLength
      counter.distinctSha.add(sha256)
      return { sha256, byteLength: bytes.byteLength, storagePath, deduplicated: false }
    },
    getObjectBytes: async (id, sha256) => {
      counter.getCalls += 1
      const stored = objects.get(keyOf(id, sha256))
      return stored === undefined ? undefined : Uint8Array.from(stored)
    },
    verifyObject,
    sweepUnreferenced: async (id, activeSha256) => {
      let removed = 0
      let freedBytes = 0
      for (const [key, bytes] of [...objects.entries()]) {
        const sha256 = key.slice(key.lastIndexOf('/') + 1)
        if (activeSha256.has(sha256)) continue
        objects.delete(key)
        removed += 1
        freedBytes += bytes.byteLength
      }
      return { removed, freedBytes }
    },
  }

  return {
    store,
    scopeId,
    counter,
    /** 仓里现存对象数（真物理对象数，不是登记数）。 */
    objectCount: () => objects.size,
    /**
     * 写入分支要的 `logicalPathOf`：把 `fileId` 编成逻辑路径。
     * 与 `putObject` 解析用的前缀是同一个常量 —— 两边不会漂。
     */
    logicalPathOf: async (fileId) => `${BENCH_ORIGINAL_SCHEME}${fileId}`,
    /** 交给 `sqliteTargetPorts` 的口径（`ContentStoreBinding`）。 */
    binding: () => ({ store, scopeId }),
  }
}

/**
 * `file_objects` 的「登记数 vs 物理对象数」地面真值（不信任何报告字段，直接查表）。
 *
 * · `rows`             —— 登记项行数（每条附件一条）；
 * · `withStoragePath`  —— 其中已迁到内容仓的行数（写 `bytes` 占位的那批）；
 * · `distinctSha`      —— 互不相同的 sha256 个数 = 真物理对象数。
 *
 * 这三个数就是「复用到底有没有发生」的判据：`withStoragePath === rows` 且
 * `distinctSha < rows` 才说明「多条登记指向同一对象」这件事真的落在库里了。
 */
export const fileObjectFanout = async (driver) => {
  const row = await (
    await driver.prepare(
      `SELECT COUNT(*) AS rows,
              SUM(CASE WHEN storage_path IS NOT NULL AND storage_path <> '' THEN 1 ELSE 0 END) AS withStoragePath,
              COUNT(DISTINCT sha256) AS distinctSha,
              SUM(byte_length) AS byteLength
         FROM file_objects`,
    )
  ).get()
  return {
    rows: Number(row.rows),
    withStoragePath: Number(row.withStoragePath ?? 0),
    distinctSha: Number(row.distinctSha),
    byteLength: Number(row.byteLength ?? 0),
  }
}

const MODULES = {
  archive: 'apps/mobile/src/shell/adapters/legacyBackupArchive.ts',
  exporter: 'packages/infrastructure/src/migration/bridge/exporter.ts',
  manual: 'packages/infrastructure/src/migration/bridge/manualBackupMerge.ts',
  merged: 'packages/infrastructure/src/migration/bridge/mergedApply.ts',
  readBack: 'packages/infrastructure/src/migration/bridge/readBack.ts',
  targetPorts: 'packages/infrastructure/src/migration/bridge/sqliteTargetPorts.ts',
  staging: 'packages/infrastructure/src/migration/bridge/staging.ts',
  types: 'packages/infrastructure/src/migration/bridge/types.ts',
  driver: 'packages/infrastructure/src/storage/sqlite/driver.ts',
  schema: 'packages/infrastructure/src/storage/sqlite/dbSchema.ts',
  tombstone: 'packages/infrastructure/src/storage/tombstone/schema.ts',
}

/**
 * 可选模块：**基线树里可能根本不存在**。
 *
 * `verificationReuse.ts`（物理对象复用 + 并发读回）是当前工作树新增的文件；把它列进必选表会让
 * 「基线 vs 当前」的对照跑不起来。这里逐个 try，缺失就当成「这个版本没有该能力」，
 * 调用侧据此**原样退回该版本的生产写法**（`reuse` 整个不传），而不是伪造一个。
 */
const OPTIONAL_MODULES = {
  verificationReuse: 'packages/infrastructure/src/migration/bridge/verificationReuse.ts',
}

/** 只在第一次调用时装 hook 并动态 import（`.js → .ts` 解析由 `tests/helpers/dom-env.mjs` 统一提供）。 */
export const loadBenchModules = async () => {
  installTsResolve({ nativeHosts: false })
  const required = await Promise.all(
    Object.entries(MODULES).map(async ([key, repositoryPath]) => [key, await import(moduleUrl(repositoryPath))]),
  )
  const optional = await Promise.all(
    Object.entries(OPTIONAL_MODULES).map(async ([key, repositoryPath]) => {
      try {
        return [key, await import(moduleUrl(repositoryPath))]
      } catch {
        return [key, undefined]
      }
    }),
  )
  return Object.fromEntries([...required, ...optional].filter(([, value]) => value !== undefined))
}

/** 原地清零（探针持有同一个对象引用，换新对象会丢掉引用）。 */
export const resetStats = (stats) => {
  const fresh = emptyStats()
  for (const key of Object.keys(stats)) delete stats[key]
  Object.assign(stats, fresh)
}

/**
 * 真 SQLite 目标库 + 生产 schema。
 *
 * @param {object} input
 * @param {Awaited<ReturnType<typeof loadBenchModules>>} input.modules
 * @param {'memory'|'file'} input.driverKind
 * @param {string} [input.dbPath] `driverKind==='file'` 时必填
 * @param {() => number} input.now
 */
export const createTarget = async ({ modules, driverKind, dbPath, now }) => {
  const raw = driverKind === 'file' ? createNodeSqliteDriver(new DatabaseSync(dbPath)) : createNodeSqliteDriver()
  const stats = emptyStats()
  const { driver } = createDriverProbe(raw, stats)
  await modules.schema.applySqliteSchema(driver, { now })
  await modules.tombstone.applyTombstoneSchema(driver)
  resetStats(stats)
  return { driver, raw, stats }
}

/** 读备份目录的 fs 端口（与 `LegacyBackupDirPort` 同形），顺带记读取次数与字节数。 */
export const createDirPort = ({ dir, files }) => {
  const counter = { listCalls: 0, listMs: 0, readCalls: 0, readMs: 0, readBytes: 0, names: [] }
  return {
    counter,
    port: {
      list: async () => {
        const started = nowMs()
        counter.listCalls += 1
        try {
          return files
        } finally {
          counter.listMs += nowMs() - started
        }
      },
      read: async (name) => {
        const started = nowMs()
        counter.readCalls += 1
        try {
          const bytes = new Uint8Array(await readFile(path.join(dir, name)))
          counter.readBytes += bytes.byteLength
          counter.names.push(name)
          return bytes
        } catch {
          return undefined
        } finally {
          counter.readMs += nowMs() - started
        }
      },
    },
  }
}

/** `select-accept`：读一遍备份并确认生产读取端判 `valid`。返回 `{ state, counts, source, dirCounter }`。 */
export const readBackup = async ({ modules, dir, files }) => {
  const started = nowMs()
  const { port, counter } = createDirPort({ dir, files })
  const outcome = await modules.archive.readLegacyBackupSet({ dir: port })
  const totalMs = nowMs() - started
  return {
    outcome,
    totalMs,
    dirMs: counter.listMs + counter.readMs,
    listMs: counter.listMs,
    readMs: counter.readMs,
    unpackMs: Math.max(0, totalMs - counter.listMs - counter.readMs),
    readBytes: counter.readBytes,
    readCalls: counter.readCalls,
  }
}

/** staging 视图：与 `manualBackupMerge.ts` 里那段内存 staging **逐条同构**（只读、无事务）。 */
export const stagingViewOf = ({ modules, snapshot, source }) => {
  const tables = new Map(
    snapshot.stores.map((store) => [modules.types.legacyStagingTableOf(store.name), store.records]),
  )
  tables.set('attachments', snapshot.attachments.map(modules.staging.attachmentRow))
  // 解析全文是可再生缓存：生产口径是「不覆盖主库里已有的解析文本」，所以视图里直接删掉这张表。
  tables.delete('legacy_attachment_texts')
  return {
    tables,
    port: {
      transaction: async () => {
        throw new Error('legacy-import-staging-is-read-only')
      },
      count: async (table) => tables.get(table)?.length ?? 0,
      readAll: async (table) => tables.get(table) ?? [],
      readOriginal: (id) => source.readOriginal(id),
      readMeta: async () => undefined,
      close: async () => undefined,
    },
  }
}

/**
 * 包一层探针端口：把「目标探测」的调用次数与耗时单独记出来，**并在调用期间把 SQL 阶段切成 `probe`**。
 *
 * 为什么要切阶段：生产里探针是 `applyMergedStagedToTarget` 内部调的（`merge.ts:planMerge`），
 * 不切的话它那些 `SELECT` 会全部记在 `apply` 桶里，看起来像「写入很贵」。
 */
const instrumentProbe = (stats, probe, calls) => {
  const wrap = (name, fn) => async (...args) => {
    const started = nowMs()
    const previous = stats.phase
    stats.phase = 'probe'
    calls[name] = (calls[name] ?? 0) + 1
    try {
      return await fn(...args)
    } finally {
      stats.phase = previous
      calls[`${name}Ms`] = (calls[`${name}Ms`] ?? 0) + (nowMs() - started)
    }
  }
  const out = { existingSessions: wrap('existingSessions', probe.existingSessions), existingFileDigests: wrap('existingFileDigests', probe.existingFileDigests) }
  if (probe.tombstonedSessions) out.tombstonedSessions = wrap('tombstonedSessions', probe.tombstonedSessions)
  if (probe.scopeErased) out.scopeErased = wrap('scopeErased', probe.scopeErased)
  if (probe.existingAttachmentMeta) out.existingAttachmentMeta = wrap('existingAttachmentMeta', probe.existingAttachmentMeta)
  return out
}

/** 读回端口的调用拆分（会话读 vs 原件字节读）。 */
const instrumentReadBack = (readBack, calls) => ({
  /**
   * **必须把原端口的可选能力透传下去**（`loadFileDigest` / `hashOriginal` 等）。
   * 早先这层只写了 `loadSession` / `loadFileBytes` 两个方法，等于把 `loadFileDigest` 删掉了：
   * 生产代码里 `port.loadFileDigest?.(id)` 于是恒为 `undefined`，每一次都退化成「读整份字节 + 现算 sha256」，
   * 那条被优化的快路径在基准里**一次都没跑到**。这种「量具改变了被测行为」的错最难发现，所以在这里写明。
   */
  ...readBack,
  loadSession: async (id) => {
    const started = nowMs()
    calls.sessions = (calls.sessions ?? 0) + 1
    try {
      return await readBack.loadSession(id)
    } finally {
      calls.sessionMs = (calls.sessionMs ?? 0) + (nowMs() - started)
    }
  },
  loadFileBytes: async (id) => {
    const started = nowMs()
    calls.files = (calls.files ?? 0) + 1
    try {
      return await readBack.loadFileBytes(id)
    } finally {
      calls.fileMs = (calls.fileMs ?? 0) + (nowMs() - started)
    }
  },
  ...(typeof readBack.loadFileDigest === 'function'
    ? {
        loadFileDigest: async (id) => {
          const started = nowMs()
          calls.digests = (calls.digests ?? 0) + 1
          try {
            return await readBack.loadFileDigest(id)
          } finally {
            calls.digestMs = (calls.digestMs ?? 0) + (nowMs() - started)
          }
        },
      }
    : {}),
})

/**
 * **端到端一遍**：完全走生产入口。
 *
 * `prepareManualBackupMerge(...)` 里已经包含「导出快照 + 内存 staging + 磁盘余量检查」，
 * 它返回的闭包「跑一次事务（apply + 回读）」就是用户按下「合并」之后真正等的那一段。
 */
export const runEndToEndPass = async ({
  modules,
  driver,
  stats,
  source,
  scopeId,
  checksumFactory,
  now,
  sampler,
  /** `true` = 绑内存内容仓（原件写进仓、`storage_path` 非空）。 */
  bindObjects = false,
}) => {
  resetStats(stats)
  const checksum = checksumFactory(stats)
  // 内容仓替身用**本遍同一个**哈希探针：它算的 sha256 必须记在本遍的 `byPhase` 里，
  // 否则「写入段真正哈希了多少字节」「回读段真校验多少字节」都会显示 0（看漏成本）。
  const objects = bindObjects ? createMemoryObjectStore({ source, checksum, scopeId }) : undefined
  sampler.reset()
  sampler.start()
  sampler.sample('start')
  setPhase(stats, 'prepare')
  const prepared = await measure(() =>
    modules.manual.prepareManualBackupMerge({
      driver,
      source,
      scopeId,
      assertScope: () => {},
      checksum,
      freeBytes: async () => FREE_BYTES,
      now,
      // 绑仓 = 原件写进内容仓（`storage_path` 非空、`bytes` 写 0 字节占位）。
      // 不绑 = 老路径，字节留在 `bytes` 列。这正是「复用能不能命中」的前置条件。
      ...(objects === undefined ? {} : { objects: objects.binding() }),
    }),
  )
  sampler.sample('prepared')
  setPhase(stats, 'merge')
  const merged = await measure(() => prepared.value())
  sampler.sample('merged')
  sampler.stop()
  const memory = sampler.report()
  return {
    prepareMs: prepared.ms,
    mergeMs: merged.ms,
    totalMs: prepared.ms + merged.ms,
    merge: merged.value,
    sql: {
      statements: stats.statements,
      byKind: stats.byKind,
      byPhase: stats.byPhase,
      bytesIn: stats.bytesIn,
      transactions: stats.transactions,
      statementMs: Object.values(stats.byKind).reduce((total, bucket) => total + bucket.ms, 0),
    },
    hash: { calls: checksum.calls, bytes: checksum.bytes, ms: checksum.ms, byPhase: checksum.byPhase },
    /** 内容仓替身计数（没绑仓时为 null）。 */
    objectStore: objects === undefined
      ? null
      : { putCalls: objects.counter.putCalls, writes: objects.counter.writes, hits: objects.counter.hits, objectCount: objects.objectCount() },
    /** `file_objects` 地面真值（没绑仓时为 null）：登记行数 / 已迁仓行数 / 不同 sha256 数。 */
    fileObjects: objects === undefined ? null : await fileObjectFanout(driver),
    /**
     * 读回段真校验口径：**端到端这条路径拿不到**。
     *
     * `prepareManualBackupMerge` 把 `verifyTargetReadBack` 的 `reuse` 参数写死在闭包里，
     * 没有 `onMetrics` 出口。真校验对象数只能从分段跑法（`runAttributionPass`）读。
     * 写 `null` 而不是 0：0 会被读成「真校验了 0 个」。
     */
    readbackVerification: null,
    memory: {
      peakRss: memory.peaks.rss,
      peakHeapUsed: memory.peaks.heapUsed,
      peakArrayBuffers: memory.peaks.arrayBuffers,
      marks: memory.marks,
    },
  }
}

/**
 * **分段一遍**（解释用）：按生产顺序分片调用同一批生产函数，逐段计时。
 *
 * 与端到端的关系：这条跑法自己再导一次快照（和 `prepareManualBackupMerge` 内部做的是同一件事），
 * 所以它的 `export` 段才是「源侧摘要」的数字；端到端的 `prepareMs` 里含了同样的工作但没有拆开。
 */
export const runAttributionPass = async ({
  modules,
  driver,
  stats,
  source,
  scopeId,
  checksumFactory,
  now,
  sampler,
  readbackConcurrency,
  /** `true` = 绑内存内容仓（写入分支走 `putObject`、`storage_path` 非空）。 */
  bindObjects = false,
  /**
   * 行落位方式（决定 `storage_path` 有没有值，也就决定读写两侧能不能按物理身份归并）：
   *
   * · `'content-store'` —— 给 `applyMergedStagedToTarget` 传 `stagedObjects`：原件写进内容仓，
   *   `storage_path` 非空，`bytes` 列写 0 字节占位。物理身份 = sha256+长度。
   * · `'legacy-bytes'` —— **不**传 `stagedObjects`（= 生产 `manualBackupMerge` 今天的实际做法）：
   *   原件落 `bytes` 列，`storage_path` 为空。物理身份退化成 `id`，跨 id 一律不复用。
   *
   * 这一维与 `reusePhysicalObject` 正交：前者决定「有没有可复用的物理身份」，后者决定
   * 「读回段用不用它」。两组对照拼起来才能说清收益来自哪里。
   */
  storage = 'content-store',
  reusePhysicalObject = true,
}) => {
  resetStats(stats)
  const checksum = checksumFactory(stats)
  // 内容仓替身与写入/读回共用**同一个**哈希探针：`putObject` 与 `verifyObject` 算的 sha256
  // 必须归到本遍的 `byPhase.apply` / `byPhase.readback`，否则这两段会显示「哈希 0 字节」。
  const objects = bindObjects ? createMemoryObjectStore({ source, checksum, scopeId }) : undefined
  sampler.reset()
  sampler.start()
  sampler.sample('start')
  setPhase(stats, 'export')
  const exported = await measure(() =>
    modules.exporter.exportLegacySnapshot({
      source,
      settings: { readAll: async () => ({}) },
      checksum,
      clock: { now },
    }),
  )
  const snapshot = exported.value
  sampler.sample('exported')

  const staging = stagingViewOf({ modules, snapshot, source })
  const estimate = modules.staging.estimateStagingBytes(snapshot)
  await modules.staging.ensureStagingSpace({ disk: { freeBytes: async () => FREE_BYTES } }, estimate.requiredBytes)

  const probeCalls = {}
  const readBackCalls = {}
  let applyMs = 0
  let readbackMs = 0
  /** 读回段的真校验口径；由生产 `onMetrics` 回调写进来（没回调/没模块时保持 undefined）。 */
  let readbackMetrics
  resetStats(stats)
  setPhase(stats, 'transaction')
  const result = await modules.driver.runInTransaction(driver, async (tx) => {
    // 生产写法（`manualBackupMerge.ts:47-52`）：事务连接上的 scoped driver + 关闭嵌套事务。
    const scoped = {
      exec: (sql) => tx.exec(sql),
      prepare: (sql) => tx.prepare(sql),
      transaction: (work) => work(tx),
      close: async () => {
        throw new Error('legacy-import-transaction-close')
      },
    }
    const options = {
      now,
      hasher: checksum.sha256,
      // 绑仓（只有一个对象字面量，省略键而不是给 undefined：`SqliteTargetPortsOptions` 是精确可选）。
      ...(objects === undefined ? {} : { objects: objects.binding() }),
    }
    setPhase(stats, 'probe')
    const probe = instrumentProbe(
      stats,
      modules.targetPorts.createSqliteTargetProbePort(scoped, { ...options, checksum }),
      probeCalls,
    )
    setPhase(stats, 'apply')
    const applied = await measure(() =>
      modules.merged.applyMergedStagedToTarget({
        driver: scoped,
        staging: staging.port,
        checksum,
        now,
        scopeId,
        preserveExisting: true,
        probe,
        // 与生产入口同一条写入分支（`targetApply.ts` §④）：绑了仓就走 `putObject({logicalPath})`。
        // `storage: 'legacy-bytes'` 时**刻意不给**，复现生产 `manualBackupMerge` 今天的实际落位。
        ...(objects === undefined || storage === 'legacy-bytes'
          ? {}
          : {
              stagedObjects: {
                store: objects.store,
                scopeId,
                logicalPathOf: objects.logicalPathOf,
              },
            }),
      }),
    )
    applyMs = applied.ms
    sampler.sample('applied')
    setPhase(stats, 'readback')
    /**
     * 读回阶段的**真校验对象数**从这里取，不从报告文案里抠。
     *
     * `verifyTargetReadBack` 的 `onMetrics` 是唯一如实说明「期望多少条 / 真校验几个物理对象 /
     * 复用省掉几个」的出口。之前报告里只有「回读端口调用次数」，那个数在绑仓之后**不再等于**
     * 真哈希次数（`loadFileDigest` 只按摘要校验仓里的对象，不搬字节），拿它当「校验对象数」会
     * 把复用收益看漏。
     */
    const verified = await measure(() => {
      const readBack = instrumentReadBack(
        modules.targetPorts.createSqliteTargetReadBackPort(scoped, options),
        readBackCalls,
      )
      /**
       * **照生产入口的参数来，不自作主张**（`manualBackupMerge.ts:59-61`）：
       *   · 并发：生产钉成 **1**（整段导入在一个事务里，单连接上的并发读没有 IO 并行，只把排队搬进 JS）；
       *   · 物理身份：生产给 `createFileObjectIdentityResolver(scopedDriver)`（它省的是「同一对象重复真算 sha256」）。
       * 早先这里既没给身份解析器、又用了默认并发 4 —— 量具和被测量对象不是同一个东西，
       * 读回段既量不到 F 线的复用，又把哈希墙钟按并发倍数累加。现在缺什么就退回什么：
       * `verificationReuse` 模块不存在（基线树）= 生产那边同样不传 `reuse`，两树口径一致。
       *
       * `reusePhysicalObject: false` 是**对照实验**：并发仍钉 1，只把物理身份解析器摘掉。
       * 于是「同一份字节被 N 条登记项引用」这件事在读回阶段回到 N 次真校验 ——
       * 这一对数字（摘掉前 / 摘掉后）是复用收益的唯一证据，别拿两种不同的并发去比。
       */
      const identityOf = modules.verificationReuse?.createFileObjectIdentityResolver
      /** 复用只可能在「该版本有这个模块」且「本轮没被要求关掉」时打开。 */
      const reuseOn = identityOf !== undefined && reusePhysicalObject === true
      const onMetrics = (value) => {
        readbackMetrics = value
      }
      const reuse = reuseOn
        ? { reuse: { concurrency: readbackConcurrency ?? 1, physicalObjectOf: identityOf(scoped), onMetrics } }
        : // 对照臂：并发仍钉生产值 1，只摘掉物理身份解析器。
          { reuse: { concurrency: readbackConcurrency ?? 1, onMetrics } }
      return modules.readBack.verifyTargetReadBack({
        readBack,
        checksum,
        ...reuse,
        expected: {
          sessions: applied.value.expectedSessions,
          originals: applied.value.originals.map(({ id, sha256, bytes }) => ({
            id,
            sha256,
            ...(bytes === null ? {} : { bytes }),
          })),
        },
      })
    })
    readbackMs = verified.ms
    if (!verified.value.ok) throw new Error('legacy-import-verification-failed')
    return { merged: applied.value, verified: verified.value }
  })
  sampler.sample('committed')
  sampler.stop()

  const probeMs = (probeCalls.existingSessionsMs ?? 0) + (probeCalls.existingFileDigestsMs ?? 0) +
    (probeCalls.tombstonedSessionsMs ?? 0) + (probeCalls.scopeErasedMs ?? 0)
  const memory = sampler.report()
  /**
   * 提交开销 = 事务墙钟 − apply − readback。
   *
   * 不能用「事务总时长 − 语句时长」：事务体里除了 SQL 还有大量 JS（canonicalJson、摘要、行投影），
   * 那部分会被算成「提交」——内存库上会凭空出现几十毫秒的「提交」。这里剩下的才是
   * BEGIN + COMMIT（`--driver file` 下还包含 journal 写入与 fsync）。
   */
  const commitMs = Math.max(0, stats.transactionMs - applyMs - readbackMs)
  return {
    exportMs: exported.ms,
    probeMs,
    applyMs,
    writeMs: Math.max(0, applyMs - probeMs),
    readbackMs,
    commitMs,
    transactionMs: stats.transactionMs,
    stagingEstimate: estimate,
    probeCalls,
    readBackCalls,
    /**
     * 读回段的**真校验口径**（`readbackMetrics` 由生产的 `onMetrics` 回调给出）。
     * `verified` 才是「真做了内容校验的物理对象数」，`reused` 是「被证明同一对象而省掉的次数」。
     * 绑仓与否、复用开与否，都直接体现在这两个数上。
     */
    readbackVerification: readbackMetrics ?? null,
    /** 内容仓替身的计数（没绑仓时为 null）：`writes` / `hits` / `objectCount` 就是「真写了几个对象」。 */
    objectStore: objects === undefined
      ? null
      : { putCalls: objects.counter.putCalls, writes: objects.counter.writes, hits: objects.counter.hits, verifyCalls: objects.counter.verifyCalls, objectCount: objects.objectCount() },
    reusePhysicalObject: reusePhysicalObject === true,
    /** 本臂的原件落位：`content-store` 才有 `storage_path`，物理身份才可能归并。 */
    storage,
    ...(objects === undefined ? {} : { fileObjects: await fileObjectFanout(driver) }),
    sql: {
      statements: stats.statements,
      byKind: stats.byKind,
      byPhase: stats.byPhase,
      bytesIn: stats.bytesIn,
      transactions: stats.transactions,
      statementMs: Object.values(stats.byKind).reduce((total, bucket) => total + bucket.ms, 0),
    },
    hash: { calls: checksum.calls, bytes: checksum.bytes, ms: checksum.ms, byPhase: checksum.byPhase },
    memory: {
      peakRss: memory.peaks.rss,
      peakHeapUsed: memory.peaks.heapUsed,
      peakArrayBuffers: memory.peaks.arrayBuffers,
      marks: memory.marks,
    },
    merge: result.merged.merge,
    report: { ok: result.verified.ok, checks: result.verified.checks.length },
  }
}

/** 直接导一次（用于**播种**目标库：构造「已存在 / 部分已存在」的现场）。 */
export const seedTarget = async ({ modules, driver, source, scopeId, checksum, now, bindObjects = false }) => {
  const started = nowMs()
  const objects = bindObjects ? createMemoryObjectStore({ source, checksum, scopeId }) : undefined
  const run = await modules.manual.prepareManualBackupMerge({
    driver,
    source,
    scopeId,
    assertScope: () => {},
    checksum,
    freeBytes: async () => FREE_BYTES,
    now,
    // 播种这一遍与主遍走同一个口径：绑仓就一起绑，否则「已存在」形态下的原件分布会和主遍不一致。
    ...(objects === undefined ? {} : { objects: objects.binding() }),
  })
  const report = await run()
  return { ms: nowMs() - started, report }
}

/** 目标库落盘后的表计数（只数数，不读内容）。 */
export const targetCounts = async (driver) => {
  const tables = ['sessions', 'messages', 'message_blocks', 'attachment_meta', 'file_objects']
  const counts = {}
  for (const table of tables) {
    const row = await (await driver.prepare(`SELECT COUNT(*) AS n FROM ${table}`)).get()
    counts[table] = Number(row.n)
  }
  return counts
}