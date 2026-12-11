#!/usr/bin/env node
/**
 * import-bench —— 「设置页 → 旧版鲸落备份导入」的**可测量基准**（只测不改：不碰生产代码）。
 *
 * ## 它回答的问题
 *
 * 用户说「旧版鲸落备份导入太慢」。慢可能来自七段里的任何一段（读文件 / 解 ZIP / 源侧 sha256 /
 * 目标探测 / 写入 / 读回校验 / 提交），四类形态的分布完全不同（全新增 vs 大量已存在 vs 大量
 * 小附件 vs 少量大附件）。本脚本把这七段分开计时，并给出机器可读 JSON，让「优化哪一段」
 * 有证据，而不是凭感觉。
 *
 * 口径与解释见 `docs/perf/import-bench.md`；**不看懂那里的指标含义就不要拿数字下结论**。
 *
 * ## 用法
 *
 *   node scripts/perf/import-bench/index.mjs                       # 默认：memory 驱动，s+m 两档，4 形态
 *   node scripts/perf/import-bench/index.mjs --driver file         # 临时目录里的真库文件（更接近真机，慢）
 *   node scripts/perf/import-bench/index.mjs --scale l --shape mostly-existing
 *   node scripts/perf/import-bench/index.mjs --json out.json       # 机器可读 JSON（stdout 仍打表格）
 *   node scripts/perf/import-bench/index.mjs --json -              # 只输出 JSON（供 CI / 对比脚本吃）
 *   node scripts/perf/import-bench/index.mjs --self-check          # 自检：形状/计数/二次导入全复用
 *
 * 退出码：0 跑完 / 1 某条自检或阶段失败 / 2 用法错误。
 *
 * ## 离线
 *
 * 只用 Node 内置（`node:sqlite` / `node:crypto` / `node:fs`）+ 仓库自己的 `.ts` 源码
 * （由 `tests/helpers/dom-env.mjs` 的解析 hook 加载）。**不装依赖、不联网**：本 worktree 没有
 * `node_modules` 也能跑（第三方包只有 fflate 会用到，基准自己写了 STORE ZIP 写入器绕过它）。
 */
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { writeFile } from 'node:fs/promises'
import { createChecksumProbe, createMemorySampler, durationSummary } from './instrument.mjs'
import { buildSyntheticBackup } from './synth.mjs'
import { createMemoryObjectStore, fileObjectFanout } from './stages.mjs'
import {
  FREE_BYTES,
  createTarget,
  loadBenchModules,
  readBackup,
  resetStats,
  runAttributionPass,
  runEndToEndPass,
  seedTarget,
  targetCounts,
} from './stages.mjs'

/**
 * 被测代码的指纹。
 *
 * 这个仓库有多个工作包并行改同一批桥接文件，**只有同一批文件**下测出的数字才可比。
 * 每个文件取 sha256 前 8 位，再加一个合并指纹；比较两次运行先比这串东西，别比时间。
 */
const FINGERPRINT_FILES = [
  'apps/mobile/src/shell/adapters/legacyBackupArchive.ts',
  'apps/mobile/src/shell/adapters/legacyBackupImport.ts',
  'packages/infrastructure/src/migration/bridge/exporter.ts',
  'packages/infrastructure/src/migration/bridge/staging.ts',
  'packages/infrastructure/src/migration/bridge/mergedApply.ts',
  'packages/infrastructure/src/migration/bridge/targetApply.ts',
  'packages/infrastructure/src/migration/bridge/readBack.ts',
  'packages/infrastructure/src/migration/bridge/sqliteTargetPorts.ts',
]

const codeSnapshot = async () => {
  const files = {}
  const parts = []
  for (const relativePath of FINGERPRINT_FILES) {
    try {
      const bytes = await readFile(relativePath)
      const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 8)
      files[relativePath.split('/').pop()] = digest
      parts.push(`${relativePath}:${digest}`)
    } catch {
      files[relativePath.split('/').pop()] = 'missing'
      parts.push(`${relativePath}:missing`)
    }
  }
  return { files, combined: createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 12) }
}

const USAGE = `用法：node scripts/perf/import-bench/index.mjs [选项]

  --scale s|m|l|all        分级规模（默认 s,m）
  --shape all|all-new|mostly-existing|many-small|few-large|shared-originals  （默认 all）
  --driver memory|file     目标库驱动（默认 memory；file = 临时目录里的真库文件）
  --samples N              计时样本数（默认 3，下限 1）
  --warmup N               热机次数（默认 1，丢弃）
  --json PATH              写 JSON（'-' = 只输出 JSON）
  --keep-tmp               保留临时目录（排障用；样本全是合成数据）
  --readback-concurrency N 覆盖读回段并发（默认**照生产入口钉 1**；诊断时可试 4）
  --no-objects             不绑内存内容仓（基线树没有内容仓绑定时也可跑；文件行落 bytes 列）
  --reuse-physical-object off  对照组：读回段摘掉物理身份解析器（并发仍钉 1），看复用到底省了什么
  --self-check             跑形状/计数/幂等自检
  --help                   打印本说明

形态：
  all-new          目标库空：全部会话/原件都要新写入
  mostly-existing  同一份备份已经导过一次：全部会话与原件都应复用（重复导入场景）
  many-small       每条会话多个小原件（大量小附件：CPU 哈希与逐条 SQL 主导）
  few-large        每条会话一个大原件（少量大附件：字节搬运与 sha256 主导）
  shared-originals 登记项很多但底层字节只有 20 份（每条会话 4 条 × 8KiB，20 份互不相同）：
                   用来量「同一物理对象被多条登记项引用」时的复用收益`

/** 分级规模。`s` 用来快速冒烟，`m` 是默认口径，`l` 压出一条「大量」的曲线。 */
const SCALES = {
  s: { sessions: 20, messagesPerSession: 20, attachmentsPerSession: 1, attachmentBytes: 256 * 1024 },
  m: { sessions: 100, messagesPerSession: 40, attachmentsPerSession: 2, attachmentBytes: 256 * 1024 },
  l: { sessions: 400, messagesPerSession: 60, attachmentsPerSession: 2, attachmentBytes: 512 * 1024 },
}

const SHAPES = {
  'all-new': { duplicateRatio: 0, overrides: {} },
  'mostly-existing': { duplicateRatio: 1, overrides: {} },
  'many-small': { duplicateRatio: 0, overrides: { attachmentsPerSession: 4, attachmentBytes: 8 * 1024 } },
  'few-large': { duplicateRatio: 0, overrides: { attachmentsPerSession: 1, attachmentBytes: 4 * 1024 * 1024 } },
  /**
   * 「同一份字节被多条登记项引用」：登记项数量照 `many-small`（每会话 4 条、8KiB），
   * 但底层只有 **20 份互不相同的字节**，其余登记项逐字节引用它们中的一份。
   *
   * 为什么必须绑内容仓（`bindObjects`）：`file_objects.storage_path` 非空才允许「按同一个 sha256
   * 指向同一个物理对象」这条推断成立。不绑仓时字节落在 `bytes` 列，物理身份被判 `legacy-bytes`，
   * 跨 id 一律不复用 —— 那样这个形态测的就只是「重复字节没有收益」，而不是复用收益。
   */
  'shared-originals': {
    duplicateRatio: 0,
    overrides: { attachmentsPerSession: 4, attachmentBytes: 8 * 1024 },
    sharedOriginals: 20,
    bindObjects: true,
  },
}

const parseArgs = (argv) => {
  const options = {
    scales: ['s', 'm'],
    shapes: Object.keys(SHAPES),
    driverKind: 'memory',
    samples: 3,
    warmup: 1,
    attributionSamples: 2,
    readbackConcurrency: undefined,
    /** 只对绑仓形态有意义；`null` = 跟形态走（`shape.bindObjects`），`false` = 强制不绑。 */
    bindObjects: null,
    /**
     * 对照矩阵的宽度：
     *   `both`（默认）—— 落位 × 复用 四臂全跑（`content-store`/`legacy-bytes` × on/off）；
     *   `on`/`off`    —— 只跑 `content-store` 落位下的那一臂（排障 / 快速跑）。
     */
    reusePhysicalObject: 'both',
    /** 只跑指定落位（排障用）：`content-store` | `legacy-bytes` | `both`（默认 4 臂）。 */
    storage: 'both',
    json: null,
    keepTmp: false,
    selfCheck: false,
    help: false,
  }
  const next = (index, name) => {
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`${name} 缺少取值`)
    return value
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    switch (arg) {
      case '--scale': {
        const value = next(index, arg)
        options.scales = value === 'all' ? Object.keys(SCALES) : value.split(',').map((item) => item.trim())
        index += 1
        for (const scale of options.scales) if (!(scale in SCALES)) throw new Error(`未知 --scale：${scale}`)
        break
      }
      case '--shape': {
        const value = next(index, arg)
        options.shapes = value === 'all' ? Object.keys(SHAPES) : value.split(',').map((item) => item.trim())
        index += 1
        for (const shape of options.shapes) if (!(shape in SHAPES)) throw new Error(`未知 --shape：${shape}`)
        break
      }
      case '--driver': {
        const value = next(index, arg)
        if (value !== 'memory' && value !== 'file') throw new Error(`未知 --driver：${value}`)
        options.driverKind = value
        index += 1
        break
      }
      case '--samples':
        options.samples = Math.max(1, Number(next(index, arg)) || 1)
        index += 1
        break
      case '--readback-concurrency':
        // 诊断用：钉住读回段并发（生产默认 4）。用来区分「并发读取」与「每次新建字节」各自的影响。
        options.readbackConcurrency = Math.max(1, Number(next(index, arg)) || 1)
        index += 1
        break
      case '--attribution-samples':
        options.attributionSamples = Math.max(1, Number(next(index, arg)) || 1)
        index += 1
        break
      case '--warmup':
        options.warmup = Math.max(0, Number(next(index, arg)) || 0)
        index += 1
        break
      case '--json':
        options.json = next(index, arg)
        index += 1
        break
      case '--keep-tmp':
        options.keepTmp = true
        break
      case '--no-objects':
        options.bindObjects = false
        break
      case '--storage': {
        const value = next(index, arg)
        if (value !== 'content-store' && value !== 'legacy-bytes' && value !== 'both') {
          throw new Error(`--storage 只接受 content-store|legacy-bytes|both：${value}`)
        }
        options.storage = value
        index += 1
        break
      }
      case '--reuse-physical-object': {
        const value = next(index, arg)
        if (value !== 'on' && value !== 'off' && value !== 'both') {
          throw new Error(`--reuse-physical-object 只接受 on|off|both：${value}`)
        }
        options.reusePhysicalObject = value
        index += 1
        break
      }
      case '--self-check':
        options.selfCheck = true
        break
      case '--help':
      case '-h':
        options.help = true
        break
      default:
        throw new Error(`未知参数：${arg}`)
    }
  }
  return options
}

// ───────────────────────────── 统计 ─────────────────────────────

/** nearest-rank 分位数（样本少时不做插值：p50 就是「中间那个真实值」）。 */
export const quantile = (values, q) => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((left, right) => left - right)
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))
  return sorted[rank]
}

export const statsOf = (values) => {
  if (values.length === 0) return { n: 0, min: 0, p50: 0, max: 0, mean: 0, stddev: 0 }
  const mean = values.reduce((total, value) => total + value, 0) / values.length
  const variance = values.length < 2 ? 0 : values.reduce((total, value) => total + (value - mean) ** 2, 0) / (values.length - 1)
  return {
    n: values.length,
    min: Math.min(...values),
    p50: quantile(values, 0.5),
    max: Math.max(...values),
    mean,
    stddev: Math.sqrt(variance),
  }
}

const round = (value, digits = 1) => Number(value.toFixed(digits))
const mib = (bytes) => round(bytes / (1024 * 1024), 2)

/**
 * 把一臂的「读回真校验口径」压成报告字段。数据来源优先级：
 *  1. `readbackVerification`（生产 `onMetrics` 给的真值）；
 *  2. 都没有就全填 `null` —— 报告里出现 `null` 比填 0 诚实（0 会被误读成「真校验了 0 个」）。
 */
const summarizeArm = (run, runs = [run]) => {
  const metrics = run.readbackVerification ?? null
  /**
   * 回读墙钟要给**区间**而不是一个数：`bestOf` 取的是「分段合计最小」那一次的代表值，
   * 单看它会把噪声当成收益（回读段只有几十毫秒，±10ms 很常见）。
   * 这里的 min/max 是该臂所有 `--attribution-samples` 次的真实回读墙钟范围。
   */
  const walls = runs.map((item) => item.readbackMs)
  return {
    readbackWallMs: round(run.readbackMs, 2),
    readbackWallMsRange: { min: round(Math.min(...walls), 2), max: round(Math.max(...walls), 2), n: walls.length },
    /** 读回阶段真算 sha256 的字节数（`byPhase.readback.bytes`）。 */
    hashBytes: run.hash.byPhase?.readback?.bytes ?? 0,
    hashCalls: run.hash.byPhase?.readback?.calls ?? 0,
    hashMs: round(run.hash.byPhase?.readback?.ms ?? 0, 2),
    readBackSessionReads: run.readBackCalls.sessions ?? 0,
    readBackFileReads: run.readBackCalls.files ?? 0,
    /** 期望的原件登记条数（= 400）。 */
    expectedOriginals: metrics?.originals?.expected ?? null,
    /** 经物理身份归并后的不同物理对象数（= 20 才算「归并成功」）。 */
    distinctObjects: metrics?.originals?.distinctObjects ?? null,
    /** 真做了内容校验的物理对象数（复用命中时应 ≈ distinctObjects）。 */
    verified: metrics?.originals?.verified ?? null,
    /** 因同一物理对象被省掉的校验次数（= expected - distinct）。 */
    reused: metrics?.originals?.reused ?? null,
    unreadable: metrics?.originals?.unreadable ?? null,
    reusePhysicalObject: run.reusePhysicalObject === true,
    storage: run.storage,
    objectStore: run.objectStore,
    fileObjects: run.fileObjects ?? null,
  }
}

// ───────────────────────────── 单个用例 ─────────────────────────────

const paramsOf = (shape, scale) => {
  const base = SCALES[scale]
  const shapeDef = SHAPES[shape]
  return {
    sessions: base.sessions,
    messagesPerSession: base.messagesPerSession,
    attachmentsPerSession: shapeDef.overrides.attachmentsPerSession ?? base.attachmentsPerSession,
    attachmentBytes: shapeDef.overrides.attachmentBytes ?? base.attachmentBytes,
    duplicateRatio: shapeDef.duplicateRatio,
    /** 0 = 每条登记项各一份字节（历史形态一律如此）。 */
    sharedOriginals: shapeDef.sharedOriginals ?? 0,
    bindObjects: shapeDef.bindObjects === true,
  }
}

const removeDbFiles = async (dbPath) => {
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    await rm(`${dbPath}${suffix}`, { force: true })
  }
}

/**
 * 跑一个 (形态 × 档位) 用例。
 *
 * 顺序：建样本 → 读一遍（preview，目标无关，只测一次）→ 若干遍「端到端」→ 一遍「分段」。
 * 每一遍都用**新的目标库**（并按需播种），因为导入是写操作：同一库上跑第二遍就变成
 * 「已存在」形态了，那不是同一个用例。
 */
const runCase = async ({ modules, shape, scale, options, tmpRoot, sampler, checksumFactory, now }) => {
  const params = paramsOf(shape, scale)
  /** 实际是否绑内存内容仓：形态要绑（`bindObjects`）且没被 `--no-objects` 强制关掉。 */
  const bindObjects = params.bindObjects && options.bindObjects !== false
  const caseDir = path.join(tmpRoot, `${shape}-${scale}`)
  const mainDir = path.join(caseDir, 'main')
  const built = await buildSyntheticBackup({
    outDir: mainDir,
    sessions: params.sessions,
    messagesPerSession: params.messagesPerSession,
    attachmentsPerSession: params.attachmentsPerSession,
    attachmentBytes: params.attachmentBytes,
    sharedOriginals: params.sharedOriginals,
  })

  // 播种归档：比例 1 = 同一份；0<比例<1 = 前 k 条会话；0 = 不播种。
  const seedSessions = params.duplicateRatio >= 1 ? params.sessions : Math.round(params.sessions * params.duplicateRatio)
  const seedDir = seedSessions > 0 && params.duplicateRatio < 1 ? path.join(caseDir, 'seed') : mainDir
  const seedBuilt =
    seedSessions === 0
      ? null
      : params.duplicateRatio >= 1
        ? built
        : await buildSyntheticBackup({
            outDir: seedDir,
            sessions: seedSessions,
            messagesPerSession: params.messagesPerSession,
            attachmentsPerSession: params.attachmentsPerSession,
            attachmentBytes: params.attachmentBytes,
            sharedOriginals: params.sharedOriginals,
          })

  const preview = await readBackup({ modules, dir: built.dir, files: built.files })
  if (preview.outcome.state !== 'valid') {
    throw new Error(`样本没被生产读取端接受：${JSON.stringify(preview.outcome.reason ?? preview.outcome.state)}`)
  }
  const source = preview.outcome.source
  const seedSource =
    seedBuilt === null
      ? null
      : seedBuilt === built
        ? source
        : await (async () => {
            const read = await readBackup({ modules, dir: seedBuilt.dir, files: seedBuilt.files })
            if (read.outcome.state !== 'valid') throw new Error(`播种样本被拒：${read.outcome.state}`)
            return read.outcome.source
          })()

  const openTarget = async (tag) => {
    const dbPath = options.driverKind === 'file' ? path.join(caseDir, `${tag}.db`) : undefined
    const target = await createTarget({ modules, driverKind: options.driverKind, dbPath, now })
    return {
      ...target,
      async dispose() {
        await target.driver.close()
        if (dbPath !== undefined) await removeDbFiles(dbPath)
      },
    }
  }

  const seedInto = async (target) => {
    if (seedSource === null) return { ms: 0, report: null }
    const seedChecksum = checksumFactory(target.stats)
    const seeded = await seedTarget({
      modules,
      driver: target.driver,
      source: seedSource,
      scopeId: 'bench-scope',
      checksum: seedChecksum,
      now,
      bindObjects,
    })
    resetStats(target.stats)
    return { ms: seeded.ms, report: seeded.report }
  }

  const passes = []
  const setup = []
  let counts = null
  for (let index = 0; index < options.warmup + options.samples; index += 1) {
    const target = await openTarget(`pass-${index}`)
    try {
      const seeded = await seedInto(target)
      if (counts === null) counts = await targetCounts(target.driver)
      const pass = await runEndToEndPass({
        modules,
        driver: target.driver,
        stats: target.stats,
        source,
        scopeId: 'bench-scope',
        checksumFactory,
        now,
        sampler,
        readbackConcurrency: options.readbackConcurrency,
        bindObjects,
      })
      if (index >= options.warmup) passes.push({ ...pass, seedMs: seeded.ms })
      setup.push(seeded.ms)
    } finally {
      await target.dispose()
    }
  }

  /**
   * 分段跑法：每次都用**新的目标库**（同样播种）。
   *
   * 为什么要跑 ≥2 次再取「分段合计最小的那一次」：分段数字本身不是分布统计，但 `--driver file`
   * 下每次都是新库文件，Windows 的杀软扫描 / fsync 抖动能让同一段差出几十个百分点
   * （实测同一用例端到端 min/max 就能差 33%）。取最小代表值 + 报出 min/max，比拿单次干净。
   */
  /**
   * 对照矩阵：**落位 × 复用** 两维。
   *
   *  · 落位 `content-store` —— 传 `stagedObjects`，原件进仓、`storage_path` 非空，物理身份 = sha256+长度；
   *  · 落位 `legacy-bytes`  —— 不传 `stagedObjects`（= 生产 `manualBackupMerge` 今天的行为），
   *                           `storage_path` 为空，物理身份退化成 `id`，跨 id 一律不复用；
   *  · 复用 on/off —— 读回段给不给 `physicalObjectOf` 解析器（并发恒钉生产值 1）。
   *
   * 为什么必须四臂齐跑：只有把「没重复字节」和「没有物理身份可用」这两种原因分开测，
   * 才能说清旧形态收益为 0 的机制；两轴混在一起时任何一组数字都无法归因。
   * 没绑仓（`--no-objects`）时 `content-store` 落位不成立，矩阵退化成只有 `legacy-bytes` 一行。
   */
  const storageArms = bindObjects
    ? (options.storage === 'both' ? ['content-store', 'legacy-bytes'] : [options.storage])
    : ['legacy-bytes']
  const reuseArmsFor = (storage) =>
    options.reusePhysicalObject === 'both' ? [true, false] : [options.reusePhysicalObject !== 'off']
  const attributionByArm = new Map()
  const armKey = (storage, reuse) => `${storage}/${reuse ? 'on' : 'off'}`
  for (const storageArm of storageArms) {
    for (const armReuse of reuseArmsFor(storageArm)) {
      for (let index = 0; index < Math.max(1, options.attributionSamples); index += 1) {
        const attributionTarget = await openTarget(`attribution-${storageArm}-${armReuse ? 'on' : 'off'}-${index}`)
        try {
          const seeded = await seedInto(attributionTarget)
          const run = await runAttributionPass({
            modules,
            driver: attributionTarget.driver,
            stats: attributionTarget.stats,
            source,
            scopeId: 'bench-scope',
            checksumFactory,
            now,
            sampler,
            readbackConcurrency: options.readbackConcurrency,
            bindObjects,
            storage: storageArm,
            reusePhysicalObject: armReuse,
          })
          run.seedMs = seeded.ms
          run.stagedSumMs = run.exportMs + run.probeMs + run.writeMs + run.readbackMs + run.commitMs
          const key = armKey(storageArm, armReuse)
          if (!attributionByArm.has(key)) attributionByArm.set(key, [])
          attributionByArm.get(key).push(run)
          if (counts === null) counts = await targetCounts(attributionTarget.driver)
        } finally {
          await attributionTarget.dispose()
        }
      }
    }
  }
  const bestOf = (runs) => runs.reduce((best, run) => (run.stagedSumMs < best.stagedSumMs ? run : best))
  /** 代表臂：主臂（第一行落位 × 复用开）—— 数字与历史报告同口径，便于对比。 */
  const primaryKey = armKey(storageArms[0], options.reusePhysicalObject !== 'off')
  const attribution = bestOf(attributionByArm.get(primaryKey))
  const armOf = (storage, reuse) => {
    const runs = attributionByArm.get(armKey(storage, reuse))
    return runs === undefined ? null : { best: bestOf(runs), runs }
  }
  const stagedSums = attributionByArm.get(primaryKey).map((run) => run.stagedSumMs)

  const mergeOfPass = passes[0]?.merge ?? null
  const expected = {
    sessions: built.counts.sessions,
    messages: built.counts.messages,
    originals: built.counts.originals,
    seedSessions,
  }
  if (mergeOfPass !== null) {
    const covered = mergeOfPass.sessions.inserted + mergeOfPass.sessions.reused + mergeOfPass.sessions.copied + mergeOfPass.sessions.skippedTombstoned
    if (covered !== expected.sessions) {
      throw new Error(`合并报告覆盖的会话数 ${covered} ≠ 样本会话数 ${expected.sessions}`)
    }
    const originals = mergeOfPass.attachments.written + mergeOfPass.attachments.reused + mergeOfPass.attachments.copied
    if (originals !== expected.originals) {
      throw new Error(`合并报告覆盖的原件数 ${originals} ≠ 样本原件数 ${expected.originals}`)
    }
  }

  const e2e = {
    prepareMs: statsOf(passes.map((pass) => pass.prepareMs)),
    mergeMs: statsOf(passes.map((pass) => pass.mergeMs)),
    totalMs: statsOf(passes.map((pass) => pass.totalMs)),
    seedMs: statsOf(passes.map((pass) => pass.seedMs ?? 0)),
    sqlStatements: statsOf(passes.map((pass) => pass.sql.statements)),
    sqlBytesIn: statsOf(passes.map((pass) => pass.sql.bytesIn)),
    statementMs: statsOf(passes.map((pass) => pass.sql.statementMs)),
    hashMs: statsOf(passes.map((pass) => pass.hash.ms)),
    hashBytes: statsOf(passes.map((pass) => pass.hash.bytes)),
    peakRss: Math.max(...passes.map((pass) => pass.memory.peakRss)),
    peakHeapUsed: Math.max(...passes.map((pass) => pass.memory.peakHeapUsed)),
    peakArrayBuffers: Math.max(...passes.map((pass) => pass.memory.peakArrayBuffers)),
  }

  /**
   * 交叉校验用「最好的一次 vs 最好的一次」：端到端 3 遍取 min，分段 2 遍取 min。
   * 拿 p50（中位）去比 min 会把环境噪声算成「基准漏了一段」——两边必须是同一个统计口径。
   */
  const stagedSum = attribution.stagedSumMs
  const e2eMin = e2e.totalMs.min
  const stagedMin = Math.min(...stagedSums)
  const crossCheck = {
    e2eMinMs: round(e2eMin),
    e2eP50Ms: round(e2e.totalMs.p50),
    stagedSumMs: round(stagedSum),
    stagedSumMinMs: round(stagedMin),
    stagedSumMaxMs: round(Math.max(...stagedSums)),
    attributionRuns: attributionByArm.get(primaryKey).length,
    deltaMs: round(e2eMin - stagedMin),
    deltaPct: stagedMin === 0 ? 0 : round(((e2eMin - stagedMin) / stagedMin) * 100),
    note: 'min vs min（端到端最快一遍 vs 分段合计最小一次）。|差额| > 30% 说明分段漏了某一段，或环境噪声过大（file 驱动在 Windows 上常见）',
  }

  return {
    shape,
    scale,
    driver: options.driverKind,
    params,
    sample: {
      sessions: built.counts.sessions,
      messages: built.counts.messages,
      messagesPerSession: params.messagesPerSession,
      originals: built.counts.originals,
      /** 互不相同的底层字节份数（默认等于 originals；`shared-originals` = 20）。 */
      distinctOriginals: built.counts.distinctOriginals ?? built.counts.originals,
      attachmentsPerSession: params.attachmentsPerSession,
      attachmentBytes: built.counts.originals === 0 ? 0 : Math.round(built.counts.originalBytes / built.counts.originals),
      originalBytes: built.counts.originalBytes,
      archiveBytes: built.zipBytes,
      manifestBytes: built.manifestBytes,
      backupSetBytes: built.zipBytes + built.manifestBytes,
      seedSessions,
    },
    preview: {
      listMs: round(preview.listMs, 2),
      readMs: round(preview.readMs, 2),
      unpackMs: round(preview.unpackMs, 2),
      totalMs: round(preview.totalMs, 2),
      readBytes: preview.readBytes,
      readCalls: preview.readCalls,
      counts: preview.outcome.counts,
    },
    e2e: {
      passes: passes.map((pass) => ({
        prepareMs: round(pass.prepareMs, 2),
        mergeMs: round(pass.mergeMs, 2),
        totalMs: round(pass.totalMs, 2),
        sqlStatements: pass.sql.statements,
        sqlBytesIn: pass.sql.bytesIn,
        statementMs: round(pass.sql.statementMs, 2),
        hashMs: round(pass.hash.ms, 2),
        peakRss: pass.memory.peakRss,
      })),
      summary: {
        prepareMs: roundStats(e2e.prepareMs),
        mergeMs: roundStats(e2e.mergeMs),
        totalMs: roundStats(e2e.totalMs),
        seedMs: roundStats(e2e.seedMs),
        sqlStatements: roundStats(e2e.sqlStatements),
        hashMs: roundStats(e2e.hashMs),
        hashBytes: roundStats(e2e.hashBytes),
        sqlBytesIn: roundStats(e2e.sqlBytesIn),
        statementMs: roundStats(e2e.statementMs),
      },
      peakRssMiB: mib(e2e.peakRss),
      peakHeapUsedMiB: mib(e2e.peakHeapUsed),
      peakArrayBuffersMiB: mib(e2e.peakArrayBuffers),
      /**
       * 端到端遍的**物理对象**地面真值（只在绑仓形态有）：
       * `objectWrites` 真写进仓的对象数、`objectHits` 去重命中数、`fileObjectRows`/`distinctSha` 直接查库。
       * 这三个数一起看：`objectWrites === distinctSha === 20` 且 `objectHits = 380` 即「400 登记 / 20 对象」成立。
       */
      storage: passes[0]?.objectStore == null
        ? null
        : {
            objectWrites: passes[0].objectStore.writes,
            objectHits: passes[0].objectStore.hits,
            objectCount: passes[0].objectStore.objectCount,
            fileObjectRows: passes[0].fileObjects?.rows ?? null,
            fileObjectRowsWithStoragePath: passes[0].fileObjects?.withStoragePath ?? null,
            fileObjectDistinctSha: passes[0].fileObjects?.distinctSha ?? null,
          },
    },
    attribution: {
      exportMs: round(attribution.exportMs, 2),
      probeMs: round(attribution.probeMs, 2),
      writeMs: round(attribution.writeMs, 2),
      readbackMs: round(attribution.readbackMs, 2),
      commitMs: round(attribution.commitMs, 2),
      transactionMs: round(attribution.transactionMs, 2),
      sql: attribution.sql,
      hash: {
        calls: attribution.hash.calls,
        bytes: attribution.hash.bytes,
        ms: round(attribution.hash.ms, 2),
        distribution: durationSummary(attribution.hash.durations ?? []),
        shapes: attribution.hash.shapes ?? {},
        /** 每段都给「次数 / 字节 / 毫秒 / 分布 / 入参形状」：单位字节耗时变了，先看形状。 */
        byPhase: Object.fromEntries(
          Object.entries(attribution.hash.byPhase ?? {}).map(([phase, bucket]) => [
            phase,
            {
              calls: bucket.calls,
              bytes: bucket.bytes,
              ms: round(bucket.ms, 2),
              distribution: durationSummary(bucket.durations ?? []),
              shapes: bucket.shapes ?? {},
            },
          ]),
        ),
      },
      normalizeMs: round(
        Math.max(
          0,
          attribution.writeMs - (attribution.sql.byPhase.apply?.ms ?? 0) - (attribution.hash.byPhase.apply?.ms ?? 0),
        ),
        2,
      ),
      probeCalls: attribution.probeCalls,
      readBackCalls: attribution.readBackCalls,
      /** 读回段**真校验**口径（来自生产 `onMetrics`）：期望条数 / 真物理对象数 / 真校验数 / 复用省掉数。 */
      readbackVerification: attribution.readbackVerification,
      /** 内容仓替身计数：`writes` 真写对象数、`hits` 去重命中数、`objectCount` 仓里现存对象数。 */
      objectStore: attribution.objectStore,
      /** 本代表臂的原件落位（`content-store` 才有 `storage_path`）。 */
      storage: attribution.storage,
      /** 目标库里 `file_objects` 的地面真值：登记行数 / 已迁仓行数 / 不同 sha256 数。 */
      fileObjects: attribution.fileObjects ?? null,
      reusePhysicalObject: attribution.reusePhysicalObject,
      stagingEstimate: attribution.stagingEstimate,
      stagedSumMs: round(attribution.stagedSumMs, 2),
      /**
       * 「验证税」的量化出口：
       *  · probe  —— 探针端口的调用次数与它发出的 SQL 条数（批量改造后应显著下降）；
       *  · write  —— 写入段的往返条数（批量绑定后应显著下降）；
       *  · readback —— 真校验对象数（读回端口调用次数）、真哈希次数/字节；
       * 每一项都给「次数 + 时间」两个面，避免只看时间被环境噪声误导。
       */
      verificationCost: {
        probeCalls: attribution.probeCalls,
        probeSql: attribution.sql.byPhase.probe ?? { statements: 0, ms: 0, bytesIn: 0 },
        writeSql: attribution.sql.byPhase.apply ?? { statements: 0, ms: 0, bytesIn: 0 },
        readback: {
          sessionReads: attribution.readBackCalls.sessions ?? 0,
          fileReads: attribution.readBackCalls.files ?? 0,
          objects: (attribution.readBackCalls.sessions ?? 0) + (attribution.readBackCalls.files ?? 0),
          hashCalls: attribution.hash.byPhase.readback?.calls ?? 0,
          hashBytes: attribution.hash.byPhase.readback?.bytes ?? 0,
          hashMs: round(attribution.hash.byPhase.readback?.ms ?? 0, 2),
          sqlStatements: attribution.sql.byPhase.readback?.statements ?? 0,
          sqlMs: round(attribution.sql.byPhase.readback?.ms ?? 0, 2),
          wallMs: round(attribution.readbackMs, 2),
        },
      },
      verification: attribution.report,
      peakRssMiB: mib(attribution.memory.peakRss),
      /**
       * **落位 × 复用 四臂对照**（核心交付物）。
       *
       * `verified` = 读回段**真做内容校验**的物理对象数；`reused` = 因「证明是同一物理对象」而
       * 省掉的校验次数；`hashBytes` = 读回阶段真算 sha256 的字节数。
       *
       * 读法：
       *  · `content-store/off` → `content-store/on` 的落差 = **复用开了之后省的**；
       *  · `legacy-bytes/on` 的绝对值 = 「有物理身份可复用」这个前提值多少钱 —— 它退化成 id 口径，
       *    400 条登记必然 400 次真校验，复用在代码上是开的、收益为 0。
       */
      reuseComparison: {
        arms: Object.fromEntries(
          ['content-store', 'legacy-bytes'].flatMap((storageArm) =>
            [true, false].map((reuse) => {
              const armRuns = armOf(storageArm, reuse)
              return [
                `${storageArm}/${reuse ? 'on' : 'off'}`,
                armRuns === null ? null : summarizeArm(armRuns.best, armRuns.runs),
              ]
            }),
          ),
        ),
        note: bindObjects
          ? null
          : '未绑内容仓（`--no-objects`）：只有 legacy-bytes 落位成立，物理身份恒为 id 口径，复用不可能命中。',
      },
    },
    merge: mergeOfPass,
    crossCheck,
    targetCounts: counts,
    expected,
  }
}

const roundStats = (stats) => ({
  n: stats.n,
  min: round(stats.min, 2),
  p50: round(stats.p50, 2),
  max: round(stats.max, 2),
  mean: round(stats.mean, 2),
  stddev: round(stats.stddev, 2),
})

// ───────────────────────────── 输出 ─────────────────────────────

const pad = (text, width) => String(text).padEnd(width)
const padStart = (text, width) => String(text).padStart(width)

const printCase = (result) => {
  const { sample, preview, e2e, attribution } = result
  const lines = []
  lines.push(
    `\n■ ${result.shape} / 档位 ${result.scale}（${result.driver}）` +
      `  会话 ${sample.sessions} · 消息 ${sample.messages}（每会话 ${sample.messagesPerSession}）` +
      ` · 原件 ${sample.originals} × ${(sample.attachmentBytes / 1024).toFixed(1)}KiB` +
      (sample.distinctOriginals === sample.originals
        ? ''
        : ` · 其中互不相同的字节只有 ${sample.distinctOriginals} 份（每条 ${sample.originals / sample.distinctOriginals} 条登记引用同一份）`) +
      ` · 备份 ${mib(sample.backupSetBytes)}MiB · 已存在会话 ${sample.seedSessions}`,
  )
  lines.push(
    `  ${pad('阶段', 22)}${padStart('p50 ms', 10)}${padStart('min', 9)}${padStart('max', 9)}` +
      `${padStart('SQL#', 8)}${padStart('SQL ms', 9)}${padStart('写字节', 12)}`,
  )
  const row = (label, p50, min, max, statements, sqlMs, bytes) =>
    lines.push(
      `  ${pad(label, 22)}${padStart(p50, 10)}${padStart(min, 9)}${padStart(max, 9)}` +
        `${padStart(statements, 8)}${padStart(sqlMs, 9)}${padStart(bytes, 12)}`,
    )
  const phase = (name) => attribution.sql.byPhase[name] ?? { statements: 0, ms: 0, bytesIn: 0 }
  row('读取(选档)', preview.readMs, preview.readMs, preview.readMs, '-', '-', '-')
  row('解包解析', preview.unpackMs, preview.unpackMs, preview.unpackMs, '-', '-', '-')
  row(
    '源侧摘要',
    attribution.exportMs,
    attribution.exportMs,
    attribution.exportMs,
    '0',
    '0',
    '-',
  )
  row(
    '目标探测',
    attribution.probeMs,
    attribution.probeMs,
    attribution.probeMs,
    phase('probe').statements,
    round(phase('probe').ms, 1),
    '-',
  )
  row(
    '写入',
    attribution.writeMs,
    attribution.writeMs,
    attribution.writeMs,
    phase('apply').statements,
    round(phase('apply').ms, 1),
    mib(phase('apply').bytesIn),
  )
  row(
    '目标回读',
    attribution.readbackMs,
    attribution.readbackMs,
    attribution.readbackMs,
    phase('readback').statements,
    round(phase('readback').ms, 1),
    mib(phase('readback').bytesIn),
  )
  row('提交(事务)', attribution.commitMs, attribution.commitMs, attribution.commitMs, '-', '-', '-')
  row(
    '端到端(生产入口)',
    e2e.summary.totalMs.p50,
    e2e.summary.totalMs.min,
    e2e.summary.totalMs.max,
    e2e.summary.sqlStatements.p50,
    e2e.summary.statementMs.p50,
    mib(e2e.summary.sqlBytesIn.p50),
  )
  lines.push(
    `  ${pad('  其中 prepare', 22)}${padStart(e2e.summary.prepareMs.p50, 10)}` +
      `  其中 merge ${e2e.summary.mergeMs.p50} ms（样本 ${e2e.summary.totalMs.n}，播种 ${e2e.summary.seedMs.p50} ms 未计入）`,
  )
  lines.push(
    `  写入段拆解：哈希 ${round(result.attribution.hash.byPhase.apply?.ms ?? 0, 1)}ms（${mib(result.attribution.hash.byPhase.apply?.bytes ?? 0)}MiB）` +
      ` + SQL ${round(phase('apply').ms, 1)}ms + 规范化/投影 ${result.attribution.normalizeMs}ms` +
      `  · 全流程哈希 ${result.attribution.hash.calls} 次 / ${mib(result.attribution.hash.bytes)}MiB / ${round(result.attribution.hash.ms, 1)}ms`,
  )
  lines.push(
    `  峰值内存：rss ${e2e.peakRssMiB}MiB / heapUsed ${e2e.peakHeapUsedMiB}MiB / arrayBuffers ${e2e.peakArrayBuffersMiB}MiB` +
      `  · 读取 ${mib(preview.readBytes)}MiB  · 交叉校验 端到端最快 ${result.crossCheck.e2eMinMs}ms vs 分段合计最小 ${result.crossCheck.stagedSumMinMs}ms（${result.crossCheck.deltaPct}%）`,
  )
  const vc = result.attribution.verificationCost
  lines.push(
    `  验证税：探测 ${Object.entries(vc.probeCalls).filter(([k]) => !k.endsWith('Ms')).map(([k, v]) => `${k}×${v}`).join(' ')}` +
      ` （SQL ${vc.probeSql.statements} 条 / ${round(vc.probeSql.ms, 1)}ms）` +
      ` · 写入 SQL ${vc.writeSql.statements} 条 · 回读对象 ${vc.readback.objects}（会话 ${vc.readback.sessionReads} + 原件 ${vc.readback.fileReads}）` +
      ` / 哈希 ${vc.readback.hashCalls} 次 ${mib(vc.readback.hashBytes)}MiB ${vc.readback.hashMs}ms`,
  )
  const merge = result.merge
  lines.push(
    `  合并判定：会话 插入 ${merge.sessions.inserted} / 复用 ${merge.sessions.reused} / 副本 ${merge.sessions.copied}` +
      ` · 原件 写 ${merge.attachments.written} / 复用 ${merge.attachments.reused} / 副本 ${merge.attachments.copied}` +
      ` · 回读 ${result.attribution.verification.ok ? '通过' : '失败'}`,
  )
  const rc = result.attribution.reuseComparison
  const arm = (label, a) => {
    if (a === undefined || a === null) return `${label} 未测`
    const v = a.verified === null ? '不可判' : `${a.verified}`
    const reusedText = a.reused === null ? '不可判' : `${a.reused}`
    return (
      `${label} 真校验 ${v} 个物理对象（登记 ${a.expectedOriginals ?? '不可判'} 条 / 归并 ${a.distinctObjects ?? '不可判'} 个 / 复用省 ${reusedText}）` +
      ` · 回读 ${a.readbackWallMs}ms（${a.readbackWallMsRange.min}~${a.readbackWallMsRange.max}，n=${a.readbackWallMsRange.n}）` +
      ` · 读回哈希 ${a.hashCalls} 次 ${mib(a.hashBytes)}MiB ${a.hashMs}ms`
    )
  }
  lines.push('  复用对照（落位 × 复用）：')
  for (const key of ['content-store/on', 'content-store/off', 'legacy-bytes/on', 'legacy-bytes/off']) {
    if (rc.arms[key] === undefined) continue
    lines.push(`    ${arm(key.padEnd(20), rc.arms[key])}`)
  }
  if (rc.note !== null) lines.push(`  复用对照说明：${rc.note}`)
  const storage = result.e2e.storage
  if (storage !== null) {
    lines.push(
      `  存储落位（端到端）：内容仓真写 ${storage.objectWrites} 个对象 / 去重命中 ${storage.objectHits} 次 / 仓里 ${storage.objectCount} 个` +
        ` · file_objects ${storage.fileObjectRows} 行（已迁仓 ${storage.fileObjectRowsWithStoragePath} / 不同 sha256 ${storage.fileObjectDistinctSha}）`,
    )
  }
  console.log(lines.join('\n'))
}

const formatJson = (report) => `${JSON.stringify(report, null, 2)}\n`

// ───────────────────────────── 自检 ─────────────────────────────

/**
 * 自检：形状真的被生产读取端接受、计数对得上、**同一份备份导第二遍必须全复用**。
 *
 * 这一条守的是「基准本身没跑假链路」：样本格式错了、播种没生效、合并判定被绕过，
 * 都会在这里红，而不是悄悄变成一份好看的数字。
 */
const selfCheck = async ({ modules, tmpRoot, sampler, checksumFactory, now }) => {
  const checks = []
  const assert = (name, condition, detail) => {
    checks.push({ name, ok: condition === true, detail })
    if (condition !== true) throw new Error(`自检失败：${name}（${detail}）`)
  }
  const dir = path.join(tmpRoot, 'self-check')
  const built = await buildSyntheticBackup({
    outDir: dir,
    sessions: 4,
    messagesPerSession: 6,
    attachmentsPerSession: 1,
    attachmentBytes: 1024,
  })
  const preview = await readBackup({ modules, dir: built.dir, files: built.files })
  assert('生产读取端接受合成备份', preview.outcome.state === 'valid', String(preview.outcome.state))
  assert('会话数对得上', preview.outcome.counts.sessions === 4, preview.outcome.counts.sessions)
  assert('消息数对得上', preview.outcome.counts.messages === 24, preview.outcome.counts.messages)
  assert('原件数对得上', preview.outcome.counts.files === 4, preview.outcome.counts.files)

  const target = await createTarget({ modules, driverKind: 'memory', now })
  try {
    const first = await seedTarget({ modules, driver: target.driver, source: preview.outcome.source, scopeId: 'self-check', checksum: checksumFactory(target.stats), now })
    assert('首导全部插入', first.report.sessions.inserted === 4, JSON.stringify(first.report.sessions))
    assert('首导原件全写', first.report.attachments.written === 4, JSON.stringify(first.report.attachments))
    const second = await seedTarget({ modules, driver: target.driver, source: preview.outcome.source, scopeId: 'self-check', checksum: checksumFactory(target.stats), now })
    assert('二次导入全部复用', second.report.sessions.reused === 4, JSON.stringify(second.report.sessions))
    assert('二次导入原件复用', second.report.attachments.reused === 4, JSON.stringify(second.report.attachments))
    assert('二次导入零写入', second.report.attachments.written === 0, String(second.report.attachments.written))
    const counts = await targetCounts(target.driver)
    assert('目标库会话数 = 4', counts.sessions === 4, String(counts.sessions))
    assert('目标库消息数 = 24', counts.messages === 24, String(counts.messages))
    // 模块路径里的文件存在性与导出面：生产入口/分段入口用到的每一项都在
    for (const [key, value] of Object.entries({
      readLegacyBackupSet: modules.archive.readLegacyBackupSet,
      exportLegacySnapshot: modules.exporter.exportLegacySnapshot,
      prepareManualBackupMerge: modules.manual.prepareManualBackupMerge,
      applyMergedStagedToTarget: modules.merged.applyMergedStagedToTarget,
      verifyTargetReadBack: modules.readBack.verifyTargetReadBack,
      createSqliteTargetProbePort: modules.targetPorts.createSqliteTargetProbePort,
      runInTransaction: modules.driver.runInTransaction,
    })) {
      assert(`生产导出面 ${key} 存在`, typeof value === 'function', typeof value)
    }
    assert('FREE_BYTES 够大', FREE_BYTES > 8 * 1024 * 1024, String(FREE_BYTES))
    sampler.reset()
    assert('采样器可用', typeof sampler.sample('self-check').rss === 'number', 'rss')

    // ── 共享原件形态 + 内存内容仓替身 ──────────────────────────────────────
    // 守两件事：(1) `sharedOriginals` 真的让 N 条登记项引用 K 份字节；
    //          (2) 内容仓替身的去重与回读校验真的成立（否则「400→20」无从谈起）。
    const sharedBuilt = await buildSyntheticBackup({
      outDir: path.join(tmpRoot, 'self-check-shared'),
      sessions: 4,
      messagesPerSession: 6,
      attachmentsPerSession: 1,
      attachmentBytes: 1024,
      sharedOriginals: 2,
    })
    assert('共享样本登记数 = 4', sharedBuilt.counts.originals === 4, String(sharedBuilt.counts.originals))
    assert('共享样本物理字节数 = 2', sharedBuilt.counts.distinctOriginals === 2, String(sharedBuilt.counts.distinctOriginals))
    const sharedRead = await readBackup({ modules, dir: sharedBuilt.dir, files: sharedBuilt.files })
    assert('共享样本被生产读取端接受', sharedRead.outcome.state === 'valid', String(sharedRead.outcome.state))
    const sharedChecksum = checksumFactory(target.stats)
    const store = createMemoryObjectStore({ source: sharedRead.outcome.source, checksum: sharedChecksum, scopeId: 'self-check-shared' })
    for (const fileId of ['f-s-0001-1', 'f-s-0002-1', 'f-s-0003-1', 'f-s-0004-1']) {
      await store.store.putObject('self-check-shared', { logicalPath: await store.logicalPathOf(fileId) })
    }
    assert('内容仓替身：4 次写入只落 2 个物理对象', store.objectCount() === 2, String(store.objectCount()))
    assert('内容仓替身：去重命中 2 次', store.counter.hits === 2, String(store.counter.hits))
    const oneSha = (await sharedChecksum.sha256(await sharedRead.outcome.source.readOriginal('f-s-0001-1')))
    assert('内容仓替身：verifyObject 对在仓对象回 ok', (await store.store.verifyObject('self-check-shared', oneSha, 1024)) === 'ok', oneSha)
    assert(
      '内容仓替身：verifyObject 对长度不符回 size-mismatch',
      (await store.store.verifyObject('self-check-shared', oneSha, 1023)) === 'size-mismatch',
      '1023',
    )
    assert(
      '内容仓替身：verifyObject 对不存在的 sha 回 missing',
      (await store.store.verifyObject('self-check-shared', 'f'.repeat(64), 1024)) === 'missing',
      'missing',
    )
  } finally {
    await target.driver.close()
  }
  return checks
}

// ───────────────────────────── main ─────────────────────────────

const main = async () => {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`)
    process.exit(2)
  }
  if (options.help) {
    console.log(USAGE)
    return
  }

  const modules = await loadBenchModules()
  const checksumBase = { sha256: async (bytes) => createHash('sha256').update(bytes).digest('hex') }
  /** 每个 pass 一份哈希探针：统计跟着那一遍的阶段标签走（`seedTarget` 拿自己的）。 */
  const checksumFactory = (stats) => createChecksumProbe(checksumBase, stats)
  const now = () => 1_700_000_000_000
  const sampler = createMemorySampler()
  const tmpRoot = await mkdtemp(path.join(tmpdir(), 'import-bench-'))
  const report = {
    tool: 'scripts/perf/import-bench/index.mjs',
    generatedAt: new Date().toISOString(),
    evidenceLevel: 'L0-node（真 SQLite in Node，非真机）',
    codeSnapshot: await codeSnapshot(),
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: (await import('node:os')).cpus().length,
      totalMemMiB: mib((await import('node:os')).totalmem()),
    },
    options: {
      scales: options.scales,
      shapes: options.shapes,
      driver: options.driverKind,
      samples: options.samples,
      warmup: options.warmup,
      attributionSamples: options.attributionSamples,
    },
    checks: [],
    cases: [],
    notes: [
      '目标库是 Node 的真 SQLite（node:sqlite）；真机 expo-sqlite 的驱动开销、fsync、低端机 CPU 都不在此口径内',
      '峰值内存是阶段边界采样（+25ms 补采，同步段内通常不触发），未强制 GC ⇒ 只当数量级参考',
      '预览（读取/解包）在一次运行里只测一遍，重复跑会因为 OS 页缓存变快',
      '未覆盖：`.attachments.zip` 文档附件通道、加密、真机 IO、UI 渲染',
      '跨运行比较先比 codeSnapshot：并行工作包会改同一批桥接文件，指纹不同则时间不可比',
    ],
  }

  try {
    if (options.selfCheck) {
      report.checks = await selfCheck({ modules, tmpRoot, sampler, checksumFactory, now })
      console.log(`\n自检：${report.checks.filter((check) => check.ok).length} 项全部通过`)
      for (const check of report.checks) console.log(`  ✓ ${check.name}  (${check.detail})`)
      if (options.json !== null) await emitJson(options.json, report)
      return
    }
    for (const scale of options.scales) {
      for (const shape of options.shapes) {
        const result = await runCase({ modules, shape, scale, options, tmpRoot, sampler, checksumFactory, now })
        report.cases.push(result)
        if (options.json !== '-') printCase(result)
      }
    }
  } finally {
    if (!options.keepTmp) await rm(tmpRoot, { recursive: true, force: true })
    else console.log(`\n临时目录保留：${tmpRoot}`)
  }

  report.codeSnapshotEnd = await codeSnapshot()
  if (report.codeSnapshotEnd.combined !== report.codeSnapshot.combined) {
    report.codeSnapshotDrifted = true
    report.notes.push(
      '⚠ 跑的过程中被测源码变了（codeSnapshot.combined 前后不一致）：本次数字跨两个版本的代码，不能当基线',
    )
    if (options.json !== '-') {
      console.log(
        `\n⚠ 被测源码在本轮运行中发生变化（${report.codeSnapshot.combined} → ${report.codeSnapshotEnd.combined}）：` +
          `数字跨版本，作废重跑。`,
      )
    }
  }
  if (options.json === '-') {
    process.stdout.write(formatJson(report))
    return
  }
  if (options.json !== null) await emitJson(options.json, report)
  console.log(
    `\n共 ${report.cases.length} 个用例。口径见 docs/perf/import-bench.md —— 单看一个数字不能下结论，` +
      `要看「形态 × 阶段 × 样本规模」三者的关系。`,
  )
}

const emitJson = async (target, report) => {
  await writeFile(target, formatJson(report))
  console.log(`\nJSON 已写入 ${target}`)
}

main().catch((error) => {
  console.error(`\n[import-bench] 失败：${error?.stack ?? error}`)
  process.exit(1)
})