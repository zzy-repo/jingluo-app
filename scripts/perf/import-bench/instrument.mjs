/**
 * `scripts/perf/import-bench` 的埋点工具：**只在基准侧**包裹端口，不改生产代码。
 *
 * 三件事：
 *  1. `createDriverProbe()` —— 包一层 `SqliteDriverPort`，统计 SQL 语句次数 / 按语句种类与阶段
 *     归集耗时 / 统计写进去的 blob 字节数 / 事务本身（BEGIN…COMMIT）的耗时。
 *     生产侧所有 SQL 都走这个端口（仓储、目标搬运、读回，连 `runInTransaction` 的 BEGIN/COMMIT
 *     也在内），所以不需要在生产代码里加任何计时。
 *  2. `createMemorySampler()` —— `process.memoryUsage()` 采样；**阶段边界必采 + 定时补采**。
 *     定时器只在 await 让出到事件循环时才跑得到；`node:sqlite` 是同步 API，一段长写入里补采
 *     很可能一次都不触发 —— 这一点写在 `docs/perf/import-bench.md` 的「指标含义」里，不许
 *     把「边界采样」当成「真峰值」。
 *  3. `nowMs` / `measure` 小工具。
 *
 * `bytesIn`（写入 blob 字节）不是文件系统层的写入量：真机还有 journal / WAL / fsync 放大，
 * 本基准只能量到「经 SQLite 绑定进去的那部分」。
 */
import { performance } from 'node:perf_hooks'

export const nowMs = () => performance.now()

/** 一条 SQL 的首个关键字 → 种类。回答「这次导入发了多少条语句、读多还是写多」。 */
export const kindOfSql = (sql) => {
  const text = sql.trimStart().toLowerCase()
  if (text.startsWith('select')) return 'select'
  if (text.startsWith('insert')) return 'insert'
  if (text.startsWith('update')) return 'update'
  if (text.startsWith('delete')) return 'delete'
  if (text.startsWith('create')) return 'create'
  if (text.startsWith('pragma')) return 'pragma'
  return 'other'
}

const WRITE_KINDS = new Set(['insert', 'update', 'delete'])

/** 统计对象：JSON 输出直接用它，字段名就是给人读的。 */
export const emptyStats = () => ({
  statements: 0,
  byKind: {},
  byPhase: {},
  bytesIn: 0,
  transactions: 0,
  transactionMs: 0,
  phase: 'setup',
})

/**
 * 包一层 driver。
 *
 * @param {object} base  `SqliteDriverPort`
 * @param {ReturnType<typeof emptyStats>} stats 由调用方持有（跨阶段累加 / 清零 / 切 phase）
 */
export const createDriverProbe = (base, stats = emptyStats()) => {
  const record = (kind, ms, bytes) => {
    stats.statements += 1
    const kindBucket = stats.byKind[kind] ?? { statements: 0, ms: 0, bytesIn: 0 }
    kindBucket.statements += 1
    kindBucket.ms += ms
    kindBucket.bytesIn += bytes
    stats.byKind[kind] = kindBucket
    const phaseBucket = stats.byPhase[stats.phase] ?? { statements: 0, ms: 0, bytesIn: 0 }
    phaseBucket.statements += 1
    phaseBucket.ms += ms
    phaseBucket.bytesIn += bytes
    stats.byPhase[stats.phase] = phaseBucket
    if (WRITE_KINDS.has(kind)) stats.bytesIn += bytes
  }
  const paramsBytes = (params) => {
    let total = 0
    for (const value of params ?? []) {
      if (value instanceof Uint8Array) total += value.byteLength
      else if (value instanceof ArrayBuffer) total += value.byteLength
    }
    return total
  }
  const wrapStatement = (statement, kind) => ({
    run: async (params = []) => {
      const started = nowMs()
      try {
        return await statement.run(params)
      } finally {
        record(kind, nowMs() - started, paramsBytes(params))
      }
    },
    all: async (params = []) => {
      const started = nowMs()
      try {
        return await statement.all(params)
      } finally {
        record(kind, nowMs() - started, paramsBytes(params))
      }
    },
    get: async (params = []) => {
      const started = nowMs()
      try {
        return await statement.get(params)
      } finally {
        record(kind, nowMs() - started, paramsBytes(params))
      }
    },
  })
  /** 事务体内部拿到的是 `SqliteTransactionScope`，也要包一层，否则事务里的语句一条都统计不到。 */
  const wrapScope = (scope) => ({
    exec: async (sql) => {
      const started = nowMs()
      try {
        return await scope.exec(sql)
      } finally {
        record(kindOfSql(sql), nowMs() - started, 0)
      }
    },
    prepare: async (sql) => {
      const kind = kindOfSql(sql)
      const statement = await scope.prepare(sql)
      return { ...statement, ...wrapStatement(statement, kind) }
    },
  })
  const driver = {
    exec: async (sql) => {
      const started = nowMs()
      try {
        return await base.exec(sql)
      } finally {
        // `exec` 可能塞多条语句（建表语句逐条 exec，实际一条一次）；按分号数摊平计时。
        const count = Math.max(1, sql.split(';').filter((part) => part.trim().length > 0).length)
        const kind = kindOfSql(sql)
        for (let index = 0; index < count; index += 1) {
          record(kind, (nowMs() - started) / count, 0)
        }
      }
    },
    prepare: async (sql) => {
      const kind = kindOfSql(sql)
      const statement = await base.prepare(sql)
      return { ...statement, ...wrapStatement(statement, kind) }
    },
    transaction: async (work) => {
      const started = nowMs()
      try {
        return await base.transaction(async (scope) => work(wrapScope(scope)))
      } finally {
        stats.transactions += 1
        stats.transactionMs += nowMs() - started
      }
    },
    close: async () => base.close(),
  }
  return { driver, stats }
}

/**
 * 包一层 `checksum`（sha256）探针：数调用次数、字节数、耗时，并按当前 SQL 阶段归集。
 *
 * 为什么值得单独量：导入链路的「源侧摘要」「目标探测」「写入」「回读」四段都在算 sha256——
 * 导出器逐原件哈希、探针重算既有原件摘要、写入时登记列摘要、回读时再算一遍。把哈希从
 * 阶段墙钟里扣出来后，剩下的就是规范化（canonical-JSON）与行投影的 JS 成本，
 * 于是「写入 421ms」可以拆成「SQL 107ms + 哈希 X ms + 规范化 Y ms」。
 *
 * @param {{ sha256: (bytes: Uint8Array) => Promise<string> }} base
 * @param {ReturnType<typeof emptyStats>} stats 用来读当前阶段标签
 */
export const createChecksumProbe = (base, stats) => {
  /**
   * 除了「次数 / 字节 / 毫秒」，还记两样东西，因为**同样的字节量可能算出完全不同的耗时**：
   *  · `durations`：每次调用的耗时，用来出 p50 / p90 / max（一个慢调用 vs 一堆正常调用，分布长得不一样）；
   *  · `shapes`：入参的「构造器 + 长度 + 底层 buffer 大小」。`Uint8Array` 视图、`Buffer`、
   *    以及从 `ArrayBuffer` 里切出来的一块，字节数一样但拷贝成本不一样；单位字节耗时变了，
   *    先看这个键变没变。
   */
  const probe = {
    calls: 0,
    bytes: 0,
    ms: 0,
    byPhase: {},
    durations: [],
    shapes: {},
    sha256: async (bytes) => {
      const started = nowMs()
      const phase = stats.phase
      const length = bytes?.byteLength ?? 0
      const shape = `${bytes?.constructor?.name ?? 'none'}|len=${length}|buf=${bytes?.buffer?.byteLength ?? 0}`
      probe.calls += 1
      probe.bytes += length
      probe.shapes[shape] = (probe.shapes[shape] ?? 0) + 1
      try {
        return await base.sha256(bytes)
      } finally {
        const ms = nowMs() - started
        probe.ms += ms
        probe.durations.push(ms)
        const bucket = probe.byPhase[phase] ?? { calls: 0, bytes: 0, ms: 0, durations: [], shapes: {} }
        bucket.calls += 1
        bucket.bytes += length
        bucket.ms += ms
        bucket.durations.push(ms)
        bucket.shapes[shape] = (bucket.shapes[shape] ?? 0) + 1
        probe.byPhase[phase] = bucket
      }
    },
  }
  return probe
}

/** 把 `durations` 收敛成分布摘要（原始数组太长，不进 JSON 报告）。 */
export const durationSummary = (durations) => {
  if (durations.length === 0) return { n: 0, p50: 0, p90: 0, max: 0, sum: 0 }
  const sorted = [...durations].sort((left, right) => left - right)
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]
  return {
    n: sorted.length,
    p50: Number(at(0.5).toFixed(3)),
    p90: Number(at(0.9).toFixed(3)),
    max: Number(sorted[sorted.length - 1].toFixed(3)),
    sum: Number(sorted.reduce((total, value) => total + value, 0).toFixed(2)),
  }
}

/** 阶段标签：切分只影响统计桶，不影响执行顺序。 */
export const setPhase = (stats, phase) => {
  stats.phase = phase
}

/**
 * 内存采样。`sample(label)` 在阶段边界调用；`start()/stop()` 是补采（可能一次都不触发，见文件头）。
 *
 * 记录 rss / heapUsed / external / arrayBuffers，取各字段最大值当「峰值」。
 * **不强制 GC**（没开 `--expose-gc`）：峰值只当数量级参考，不能当内存基线。
 */
export const createMemorySampler = () => {
  const peaks = { rss: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }
  const marks = []
  let baseline = null
  let timer = null
  const take = () => {
    const usage = process.memoryUsage()
    const point = {
      rss: usage.rss,
      heapUsed: usage.heapUsed,
      external: usage.external,
      arrayBuffers: usage.arrayBuffers ?? 0,
    }
    if (baseline === null) baseline = point
    for (const key of Object.keys(peaks)) {
      if (point[key] > peaks[key]) peaks[key] = point[key]
    }
    return point
  }
  return {
    reset() {
      for (const key of Object.keys(peaks)) peaks[key] = 0
      marks.length = 0
      baseline = null
    },
    start(intervalMs = 25) {
      take()
      timer = setInterval(take, intervalMs)
      timer.unref?.()
    },
    stop() {
      if (timer !== null) clearInterval(timer)
      timer = null
    },
    sample(label) {
      const point = take()
      marks.push({ label, ...point })
      return point
    },
    report() {
      return {
        peaks,
        baseline,
        marks,
        note: '阶段边界采样 + 25ms 补采；node:sqlite 同步段内补采通常不触发，峰值是下界',
      }
    },
  }
}

/** 一段代码的计时包装。 */
export const measure = async (work) => {
  const started = nowMs()
  const value = await work()
  return { ms: nowMs() - started, value }
}