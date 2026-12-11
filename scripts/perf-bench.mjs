#!/usr/bin/env node
/**
 * perf-bench.mjs —— G-PERF 的 **L0 数据面**基准（17 §11.2 `test:perf` / 16 §10）。
 *
 * ## 这个脚本量的是什么、不量什么
 *
 * 16 §10 的门槛（冷启动 P95、首屏可交互、≥55 FPS、SSE 首段到 UI、停止响应、锚点偏移、内存、
 * 迁移时长……）全部是**真机 + release 构建**指标，需要固定设备、温度/电量、真实渲染与真实 IO。
 * 本仓库此刻没有设备、没有 release 包，因此那些项一律 `NOT_RUN`，**不许估、不许拿本文件的数据顶替**。
 *
 * 能诚实地在纯 Node（L0）里量的是「数据面的算法/序列化开销」：同一份固定样本，跑在同一个进程里，
 * 只测被测函数自身的时间。这些数字能回答「这块实现有没有明显的数量级问题」「缓存到底省了多少」，
 * 但**不能**换算成帧率、也不能代表低端机。因此：
 *   - 每个结果都标 `evidenceLevel: 'L0-node'`；
 *   - `notCovered` 显式列出真机项（真机 UI 帧率 / 真机 IO / 低端机 PBKDF2 / 真机 WebCrypto）；
 *   - 真机项写 `NOT_RUN`，不给任何数字，也不给「预计」。
 *
 * ## 五条路径（全部走仓库里**真实**的实现，不是另写一份等价物）
 *
 *   ① archive-package        归档打包 + 中央目录扫描
 *                            `history/zipWriter.ts:writeArchive`（fflate STORE）
 *                            `history/toArchive.ts:toSessionFile`（1000 条消息 / 50 万中文字符）
 *                            `history/zipReader.ts:listArchivePaths` + `readArchive`（逐条 CRC 校验）
 *   ② snapshot-reconcile     快照创建 + sha256 全对象对账
 *                            `protection/snapshotBeforeDestructive.ts`（capture → verify → commit 闭环）
 *                            → `protection/verifySnapshot.ts` 逐个对象 readObject + sha256
 *                            → `protection/canonical.ts:canonicalBytes` + `webCryptoSha256`
 *                            端口是内存实现（真 IDB 在裸 Node 里不存在；`verifySnapshot` 本身不碰存储）
 *   ③ pbkdf2-kek-cache       PBKDF2 600k 首次派生 vs 同代 KEK 缓存命中
 *                            `protection/snapshotCrypto.ts:sealSnapshotBlob` + `createSnapshotKekCache`
 *                            CryptoPort 用 node:crypto（**不是**浏览器 SubtleCrypto，见 notCovered）
 *   ④ sse-decode             SSE 分片解码吞吐
 *                            `api/sse.ts:readServerSentEvents`（WHATWG 口径的真实解析器）
 *                            200KB 正文、**7 片**，切点故意落在 CJK 3 字节字符中间（跨片解码）
 *   ⑤ context-window-trim    上下文预算窗口裁剪
 *                            `chat/pure/contextBudget.ts:selectRoundWindow`（含低水位 + 锚点冻结两支）
 *
 * ## 可重复性
 *
 * 固定种子（mulberry32）+ 固定样本：数据全部由种子生成，**不用 `Math.random`**，不用时钟造数据；
 * `writeArchive` 的 mtime 固定 1980-01-01；盐/密钥材料是固定字节。同机同 Node 版本重复跑，
 * 样本内容逐字节一致（时间当然会抖，这正是要采样的东西）。
 *
 * ## 样本口径
 *
 * 每条路径先热机 **3 次丢弃**（不要 JIT 冷启动），再采 `--samples`（默认 20，下限 20）次；
 * 统计 P50 / P95（nearest-rank）/ max / min / mean / stddev（样本标准差 n-1），并记 heapUsed 增量
 * （**未强制 GC**，只是数量级参考，不是 RSS/PSS 口径的内存基线）。
 *
 * ## 用法
 *
 *   node scripts/perf-bench.mjs                       # 全量，人读表格
 *   node scripts/perf-bench.mjs --json                # 机器可读 JSON（stdout 只有 JSON）
 *   node scripts/perf-bench.mjs --samples 30          # 样本数（≥20）
 *   node scripts/perf-bench.mjs --only sse-decode     # 只跑一条（可重复给多次）
 *
 * 退出码：0 跑完（**不代表 G-PERF 通过**，真机项仍是 NOT_RUN）/ 1 某条路径跑挂或自检失败 / 2 用法错误。
 *
 * 脚本自身会以 `--experimental-transform-types` 重新拉起自己一次（`src` 里有参数属性等非可擦语法，
 * 裸 strip-only 会抛 ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX）。父进程只负责转发退出码。
 */

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { installTsResolve } from '../tests/helpers/dom-env.mjs'

const SELF = fileURLToPath(import.meta.url)
const ROOT = path.resolve(path.dirname(SELF), '..')
const SRC = path.join(ROOT, 'src')

// ───────────────────────────── 运行时不变量 ─────────────────────────────

/** 固定种子：样本内容与切片位置都由它派生，换它等于换样本，所以写成常量而不是参数。 */
const SEED = 0x5eed_1e55
/** 热机次数：丢弃，不进入统计（要求写死 3，见文件头）。 */
const WARMUP_RUNS = 3
/** 样本数下限：17 §11.3 要求「原始指标」可分位数，<20 的样本量报 P95 没有意义。 */
const MIN_SAMPLES = 20
const DEFAULT_SAMPLES = 20
/** 归档样本：1000 条消息 / 50 万中文字符（16 §10「长会话」口径）。 */
const ARCHIVE_MESSAGES = 1000
const ARCHIVE_TOTAL_CJK = 500_000
/** SSE 样本：正文约 200KB、7 片。 */
const SSE_TARGET_BYTES = 200 * 1024
const SSE_CHUNKS = 7
/** 快照样本：24 个会话对象 + 48 个附件对象。 */
const SNAPSHOT_SESSIONS = 24
const SNAPSHOT_MESSAGES_PER_SESSION = 24
const SNAPSHOT_FILES = 48
const SNAPSHOT_FILE_BYTES = 16 * 1024
/** 上下文裁剪样本：1500 轮历史（远超预算），每样本内 200 次调用取平均（单次在微秒级，直接计时全是抖动）。 */
const TRIM_ROUNDS = 1500
const TRIM_INNER_ITERATIONS = 200

const NOT_COVERED = Object.freeze(['真机 UI 帧率', '真机 IO', '低端机 PBKDF2'])

/**
 * 真机 / 环境相关项：一律 `NOT_RUN`，不给数字、不给预测。
 * 这是本脚本最重要的一个字段 —— 下面那些毫秒数不能拿来填它们。
 */
const NOT_RUN_ITEMS = Object.freeze([
  {
    item: '真机 UI 帧率（16 §10 持续流式/滚动 ≥55 FPS）',
    status: 'NOT_RUN',
    reason: '需要 release 构建 + 真机 + 帧耗时采集（Surface/Choreographer），Node 进程里没有渲染管线',
  },
  {
    item: '真机 IO（真实 IndexedDB / SQLite / 文件系统读写）',
    status: 'NOT_RUN',
    reason: '本脚本的存储端口是内存实现；真机 IDB 事务开销与 GC 行为不在此口径内',
  },
  {
    item: '低端机 PBKDF2 600k 派生耗时',
    status: 'NOT_RUN',
    reason: '桌面 Node（node:crypto）与低端 Android/iOS 的差异可达一个数量级，不可外推',
  },
  {
    item: '真实 WebCrypto（浏览器 / WebView SubtleCrypto）',
    status: 'NOT_RUN',
    reason: '本脚本用 node:crypto 端口；浏览器 SubtleCrypto 的 PBKDF2/AES-GCM 实现与调度不同',
  },
  {
    item: '冷启动至可操作首页 / 首屏可交互 / SSE 首段到 UI / 停止响应 / 滚动锚点 / 内存稳定性',
    status: 'NOT_RUN',
    reason: '全部依赖真机渲染与交互路径；16 §10 的门槛值未在本仓库获得任何设备样本',
  },
])

// ───────────────────────────── 小工具 ─────────────────────────────

/** mulberry32：确定性 PRNG。性能脚本不受 ARCH-PURE-NONDET 管，但可重复性要求一致 —— 不碰 Math.random。 */
const makeRng = (seed) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 常用汉字池：只用来造「像中文」的固定样本，不构成任何语料声明。 */
const CJK_POOL =
  '的一是不了人我在有他这中大来上国个到说们为子和你地出道也时年到得就那要下以生会自着去之过家学对可她里后小么心多天而能好都然没日于起还发成事只作当想看文无开手十用主行方又如前所本见经头面公同三已老从动两长知民样现分将外但身些与高意进把法此实回二理美点月明其种声全工己话儿者向情部正名定女问力机给等几很业最间新什打便位因重被走电四第门相次东政海口使教西再平真听世气信北少关并内加化由却代军产入先山五太水万市眼体别处总才场师书比住员九笑性通目华报立马命张活难神数件安表原车白应路期叫死常提感金何更反合放做系计或司利受光王果亲界及今京务制解各任至清物台象记边共风战干接它许八特觉望直服毛林题建南度统色字请交爱让认算论百吃义科怎元社术结六功指思非流每青管夫连远资队跟带花快条院变联言权往展该领传近留红治决周保达办运武半候七必城父强步完革深区即求品士转量空甚众技轻程告江语英基派满式李息写识极令黄德收脸钱党倒未持取设始版双历越史商千片容研像找友孩站广改议形委早房音火际则首单据导影失拿网香似斯专石若兵弟谁校读志飞观争究包组造落视济喜离虽坐集编宝谈府拉黑且随格尽讲布杀微怕母调局根曾准团段终乐切级克精哪官示冷约企罪假密巴宁考皇坏讨牌伟哈择跳衣执简脚抗苏唱模胜游哥养素剧乱'

/** 按种子造 n 个汉字（确定性）。 */
const cjkText = (rng, n) => {
  let out = ''
  for (let i = 0; i < n; i += 1) {
    out += CJK_POOL[Math.floor(rng() * CJK_POOL.length)]
  }
  return out
}

const nowMs = () => performance.now()

/** 一条样本序列的统计口径：nearest-rank 分位数 + 样本标准差（n-1）。 */
const summarize = (samples) => {
  const sorted = [...samples].sort((a, b) => a - b)
  const n = sorted.length
  const total = sorted.reduce((sum, value) => sum + value, 0)
  const mean = total / n
  const variance = n > 1 ? sorted.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1) : 0
  const at = (p) => sorted[Math.min(Math.max(Math.ceil((p / 100) * n) - 1, 0), n - 1)]
  return {
    samples: n,
    p50: at(50),
    p95: at(95),
    max: sorted[n - 1],
    min: sorted[0],
    mean,
    stddev: Math.sqrt(variance),
    total,
    unit: 'ms',
    percentileMethod: 'nearest-rank on ascending samples（P95 = 升序第 ceil(0.95n) 个）',
    raw: sorted,
  }
}

const round = (value, digits = 3) => {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/** 有效位数跟着量级走：微秒级的路径（上下文裁剪）用 3 位小数会被截成 0.001。 */
const digitsFor = (max) => (max < 0.01 ? 6 : max < 1 ? 5 : max < 100 ? 3 : 1)

const roundStats = (stats) => {
  const digits = digitsFor(stats.max)
  const trim = (value) => round(value, digits)
  return {
    ...stats,
    p50: trim(stats.p50),
    p95: trim(stats.p95),
    max: trim(stats.max),
    min: trim(stats.min),
    mean: trim(stats.mean),
    stddev: trim(stats.stddev),
    total: trim(stats.total),
    decimals: digits,
    raw: stats.raw.map(trim),
  }
}

const heapSnapshot = () => {
  const usage = process.memoryUsage()
  return { heapUsed: usage.heapUsed, rss: usage.rss }
}

const formatMs = (value) =>
  value >= 100 ? value.toFixed(1) : value >= 10 ? value.toFixed(2) : value >= 1 ? value.toFixed(3) : value >= 0.01 ? value.toFixed(4) : value.toFixed(6)

const parseArgs = (argv) => {
  const options = { json: false, samples: DEFAULT_SAMPLES, only: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') {
      options.json = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    const [key, inline] = arg.replace(/^--/u, '').split('=')
    const take = () => (inline === undefined ? argv[(index += 1)] : inline)
    if (key === 'samples') {
      const value = Number(take())
      if (!Number.isInteger(value) || value < MIN_SAMPLES) {
        throw new UsageError(`--samples 必须是不小于 ${MIN_SAMPLES} 的整数（样本量再小，P95 就没有意义）`)
      }
      options.samples = value
      continue
    }
    if (key === 'only') {
      const value = String(take() ?? '')
      if (value === '') {
        throw new UsageError('--only 需要一个路径 id')
      }
      options.only.push(value)
      continue
    }
    throw new UsageError(`未知参数：${arg}`)
  }
  return options
}

class UsageError extends Error {}

// ───────────────────────────── 被测源码的加载 ─────────────────────────────

/**
 * `.js → .ts` 解析钩子：直接复用 `tests/helpers/dom-env.mjs:installTsResolve`。
 *
 * 这里原先手抄了一份「只认 /src/ 下的父模块」的等价实现（W8-19 收掉）：两份规则一旦漂移，
 * 表现是「基准脚本能量、单测加载不了」或反过来 —— 而漂移本身不会让任何一条用例变红。
 * 源码里写的是构建产物名，裸 Node 直接 import 会把 `./errors.js` 当成不存在的文件。
 */
const installSourceResolve = () => installTsResolve()

/** 仓库相对源码的动态加载（钩子装好之后才 import）。 */
const loadSource = (relativePath) => import(pathToFileURL(path.join(SRC, relativePath)).href)

// ───────────────────────────── 确定性样本 ─────────────────────────────

/**
 * 一条线性（无分支）会话，`messageCount` 条消息，正文汉字总数尽量贴近 `totalCjk`。
 * 形状照 `contracts/chat.ts` 的 Session/UserMessage/AssistantMessage 最小合法集。
 */
const makeSession = (rng, id, messageCount, totalCjk, createdAt) => {
  const perMessage = Math.max(1, Math.floor(totalCjk / messageCount))
  const messages = []
  let parentId = null
  for (let index = 0; index < messageCount; index += 1) {
    const messageId = `${id}-m${String(index).padStart(4, '0')}`
    const createdAtMessage = createdAt + index * 1000
    if (index % 2 === 0) {
      messages.push({
        id: messageId,
        role: 'user',
        content: cjkText(rng, perMessage),
        files: [],
        createdAt: createdAtMessage,
        parentId,
      })
    } else {
      messages.push({
        id: messageId,
        role: 'assistant',
        createdAt: createdAtMessage,
        model: 'deepseek-chat',
        prefix: false,
        status: 'done',
        blocks: [{ type: 'text', text: cjkText(rng, perMessage) }],
        parentId,
      })
    }
    parentId = messageId
  }
  return {
    id,
    title: `基准会话 ${id}`,
    createdAt,
    updatedAt: createdAt + messageCount * 1000,
    messages,
  }
}

/** 统计一段会话里所有正文字符数（用于核对「50 万中文字符」这个前提真的成立）。 */
const countSessionChars = (session) =>
  session.messages.reduce((sum, message) => {
    if (message.role === 'user') {
      return sum + message.content.length
    }
    return sum + message.blocks.reduce((inner, block) => inner + (typeof block.text === 'string' ? block.text.length : 0), 0)
  }, 0)

// ───────────────────────────── ① 归档打包与扫描 ─────────────────────────────

const benchArchivePackage = async (mods, options) => {
  const { writeArchive } = await loadSource('services/chat/history/zipWriter.ts')
  const { listArchivePaths, readArchive, readEntry, skipEntry } = await loadSource('services/chat/history/zipReader.ts')
  const { toSessionFile, toIndexEntry } = await loadSource('services/chat/history/toArchive.ts')
  const { EXPORT_FORMAT_VERSION } = await loadSource('services/chat/history/format.ts')
  const { INDEX_PATH, MANIFEST_PATH } = await loadSource('services/chat/history/paths.ts')

  const rng = makeRng(SEED ^ 0x01)
  const session = makeSession(rng, 'perf-long', ARCHIVE_MESSAGES, ARCHIVE_TOTAL_CJK, 1_700_000_000_000)
  const actualChars = countSessionChars(session)
  if (actualChars < ARCHIVE_TOTAL_CJK * 0.95) {
    throw new Error(`归档样本字符数不足：${actualChars} < ${ARCHIVE_TOTAL_CJK}`)
  }

  // 走真实的导出序列化（normalizeSession / numberMessages / 分支树都在里面）。
  const sessionFile = toSessionFile(session, () => null)
  const sessionJson = JSON.stringify(sessionFile)
  const imageBytes = (() => {
    const bytes = new Uint8Array(48 * 1024)
    const imageRng = makeRng(SEED ^ 0x1a)
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(imageRng() * 256)
    }
    return bytes
  })()
  const entries = [
    { name: MANIFEST_PATH, blob: new Blob([JSON.stringify({ export_format_version: EXPORT_FORMAT_VERSION })]) },
    { name: `chat_sessions/${session.id}.json`, blob: new Blob([sessionJson]) },
    { name: INDEX_PATH, blob: new Blob([JSON.stringify([toIndexEntry(sessionFile)])]) },
    { name: `chat_sessions/${session.id}_files/f-perf-img_bench.png`, blob: new Blob([imageBytes]) },
  ]

  // 计时前先确认「真实导出实现」产出的样本能被真实读取实现完整读回（正确性门，不计时）。
  {
    const probe = new File([new Uint8Array(await (await writeArchive(entries)).arrayBuffer())], 'probe.zip')
    const paths = await listArchivePaths(probe)
    if (paths.length !== entries.length) {
      throw new Error(`归档自检失败：条目数 ${paths.length} ≠ ${entries.length}`)
    }
    let matched = false
    for await (const entry of readArchive(probe)) {
      if (entry.path.endsWith(`${session.id}.json`)) {
        const text = await (await readEntry(entry)).text()
        matched = text === sessionJson
        continue
      }
      await skipEntry(entry)
    }
    if (!matched) {
      throw new Error('归档自检失败：会话条目读回与写入不一致')
    }
  }

  const run = async () => {
    const t0 = nowMs()
    const blob = await writeArchive(entries)
    const t1 = nowMs()
    const bytes = new Uint8Array(await blob.arrayBuffer())
    const file = new File([bytes], 'perf-export.zip', { type: 'application/zip' })
    const paths = await listArchivePaths(file)
    const t2 = nowMs()
    let readEntries = 0
    let readBytes = 0
    for await (const entry of readArchive(file)) {
      readEntries += 1
      readBytes += entry.size
      await skipEntry(entry)
    }
    const t3 = nowMs()
    if (paths.length !== entries.length || readEntries !== entries.length) {
      throw new Error(`条目数不符：目录=${paths.length} 读完=${readEntries} 期望=${entries.length}`)
    }
    return {
      ms: t3 - t0,
      detail: {
        zipWriteMs: t1 - t0,
        centralDirectoryScanMs: t2 - t1,
        fullReadWithCrcMs: t3 - t2,
        zipBytes: bytes.byteLength,
        entries: entries.length,
      },
    }
  }

  return {
    id: 'archive-package',
    title: '① 归档打包与中央目录扫描',
    spec: '16 §10「长会话 1000 条消息 / 约 50 万中文字符」的**数据面**子集（打包 + 扫描，不含渲染）',
    implementation: [
      'src/services/chat/history/zipWriter.ts:writeArchive（fflate STORE）',
      'src/services/chat/history/toArchive.ts:toSessionFile',
      'src/services/chat/history/zipReader.ts:listArchivePaths / readArchive（逐条 CRC 校验）',
    ],
    workload: {
      messages: session.messages.length,
      cjkChars: actualChars,
      sessionJsonBytes: Buffer.byteLength(sessionJson, 'utf8'),
      imageBytes: imageBytes.byteLength,
      entries: entries.length,
      note: '样本由固定种子生成；mtime 固定 1980-01-01（writeArchive 内部口径）',
    },
    run,
  }
}

// ───────────────────────────── ② 快照创建 + sha256 全对象对账 ─────────────────────────────

/**
 * 内存 SnapshotPort：语义照 `protection/idbAdapter.ts:createIdbSnapshotPort`（同一套 canonicalBytes +
 * 逐对象 sha256 + manifest 摘要），只是把「暂存代」放内存 Map。真 IDB 在裸 Node 里不存在，
 * 而 `verifySnapshot` 本身**不碰存储**（它只经端口 readObject 拿字节），所以这条路径的对账逻辑是真的。
 */
const createMemorySnapshotPort = ({ fixtures, hash, canonicalBytesRef, schemaVersion, scopeId, formatVersion }) => {
  const generations = new Map()
  let counter = 0
  return {
    async capture() {
      counter += 1
      const backupId = `bk-perf-${counter}`
      const objects = new Map()
      const entries = []
      let messages = 0
      for (const fixture of fixtures.sessions) {
        const bytes = canonicalBytesRef(fixture.session)
        objects.set(fixture.id, bytes)
        messages += fixture.session.messages.length
        entries.push({
          id: fixture.id,
          kind: 'session',
          byteLength: bytes.byteLength,
          sha256: await hash(bytes),
          dependsOn: fixture.dependsOn,
        })
      }
      for (const fixture of fixtures.files) {
        objects.set(fixture.id, fixture.bytes)
        entries.push({
          id: fixture.id,
          kind: 'file',
          byteLength: fixture.bytes.byteLength,
          sha256: await hash(fixture.bytes),
          dependsOn: [],
        })
      }
      const unsealed = {
        formatVersion,
        schemaVersion,
        backupId,
        parentBackupId: null,
        generation: counter,
        scopeId,
        sourceAppVersion: 'perf-bench',
        createdAt: 1_700_000_000_000,
        snapshotRevision: counter,
        lastDurableSequence: null,
        recordCounts: {
          sessions: fixtures.sessions.length,
          messages,
          files: fixtures.files.length,
          assets: 0,
          missingFiles: 0,
        },
        objects: entries,
        missingObjects: [],
        encryption: { algorithm: 'none', keyVersion: null },
        verification: { state: 'unverified' },
        manifestSha256: '',
      }
      const manifest = { ...unsealed, manifestSha256: await hash(canonicalBytesRef(unsealed)) }
      generations.set(backupId, { objects, manifest, committed: false })
      return manifest
    },
    async readManifest(backupId) {
      return generations.get(backupId)?.manifest
    },
    async readObject(backupId, objectId) {
      return generations.get(backupId)?.objects.get(objectId)
    },
    async commit(backupId) {
      const generation = generations.get(backupId)
      if (generation === undefined) {
        throw new Error(`commit 未暂存代：${backupId}`)
      }
      generation.committed = true
    },
    async discard(backupId) {
      generations.delete(backupId)
    },
  }
}

const benchSnapshotReconcile = async () => {
  const { snapshotBeforeDestructive } = await loadSource('services/chat/protection/snapshotBeforeDestructive.ts')
  const { canonicalBytes, webCryptoSha256 } = await loadSource('services/chat/protection/canonical.ts')
  const { SNAPSHOT_FORMAT_VERSION } = await loadSource('services/chat/protection/types.ts')
  const { IDB_SCHEMA_VERSION, DEVICE_SCOPE_ID } = await loadSource('services/chat/protection/idbAdapter.ts')

  const rng = makeRng(SEED ^ 0x02)
  const sessions = []
  const files = []
  for (let index = 0; index < SNAPSHOT_SESSIONS; index += 1) {
    const session = makeSession(
      rng,
      `snap-${index}`,
      SNAPSHOT_MESSAGES_PER_SESSION,
      600 * SNAPSHOT_MESSAGES_PER_SESSION,
      1_700_000_000_000 + index * 1000
    )
    // 每个会话引 2 个附件（对象间 dependsOn 真的被走到，不是空数组摆设）。
    const dependsOn = []
    for (let slot = 0; slot < 2; slot += 1) {
      const fileId = `file:snap-${index}-${slot}`
      dependsOn.push(fileId)
      const bytes = new Uint8Array(SNAPSHOT_FILE_BYTES)
      for (let at = 0; at < bytes.length; at += 1) {
        bytes[at] = Math.floor(rng() * 256)
      }
      files.push({ id: fileId, bytes })
    }
    sessions.push({ id: `session:snap-${index}`, session, dependsOn })
  }
  const totalBytes = sessions.reduce((sum, item) => sum + canonicalBytes(item.session).byteLength, 0) +
    files.reduce((sum, item) => sum + item.bytes.byteLength, 0)

  const port = createMemorySnapshotPort({
    fixtures: { sessions, files },
    hash: webCryptoSha256,
    canonicalBytesRef: canonicalBytes,
    schemaVersion: IDB_SCHEMA_VERSION,
    scopeId: DEVICE_SCOPE_ID,
    formatVersion: SNAPSHOT_FORMAT_VERSION,
  })
  const liveCounts = { sessions: SNAPSHOT_SESSIONS, files: files.length, assets: 0, missingFiles: 0 }

  let observed
  const run = async () => {
    observed = undefined
    const t0 = nowMs()
    await snapshotBeforeDestructive(
      'clear-history',
      {
        port,
        hash: webCryptoSha256,
        readLiveCounts: async () => liveCounts,
        onVerified: (manifest) => {
          observed = { objects: manifest.objects.length, checked: manifest.objects.length }
        },
      },
      async () => {}
    )
    const t1 = nowMs()
    if (observed === undefined) {
      throw new Error('快照自检失败：capture→verify→commit 未走到 onVerified')
    }
    return { ms: t1 - t0, detail: { ...observed, totalObjectBytes: totalBytes } }
  }

  return {
    id: 'snapshot-reconcile',
    title: '② 快照创建 + sha256 全对象对账',
    spec: '17 G-BACKUP / G-DATA 的数据面子集：capture → verifySnapshot（逐对象 sha256）→ commit',
    implementation: [
      'src/services/chat/protection/snapshotBeforeDestructive.ts:snapshotBeforeDestructive',
      'src/services/chat/protection/verifySnapshot.ts:verifySnapshot',
      'src/services/chat/protection/canonical.ts:canonicalBytes / webCryptoSha256',
      '端口：内存 SnapshotPort（语义同 protection/idbAdapter.ts，不含真 IDB 事务开销）',
    ],
    workload: {
      sessionObjects: sessions.length,
      fileObjects: files.length,
      totalObjects: sessions.length + files.length,
      messagesPerSession: SNAPSHOT_MESSAGES_PER_SESSION,
      totalObjectBytes: totalBytes,
      note: '每个样本都是完整的「新建一代 → 全对象对账 → 提交」；哈希是每次重算，不复用',
    },
    run,
  }
}

// ───────────────────────────── ③ PBKDF2 600k 派生 vs KEK 缓存命中 ─────────────────────────────

const benchPbkdf2KekCache = async () => {
  const {
    sealSnapshotBlob,
    createSnapshotKekCache,
    SNAPSHOT_KEY_VERSION_STORE_KEY,
    SNAPSHOT_KEY_MATERIAL_PREFIX,
  } = await loadSource('services/chat/protection/snapshotCrypto.ts')
  const { DEFAULT_PBKDF2_ITERATIONS } = await loadSource('services/chat/history/encryptedArchive.ts')

  const { createCipheriv, createDecipheriv, createHash, pbkdf2, randomBytes } = await import('node:crypto')
  const u8 = (buffer) => new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  /**
   * node:crypto 的 CryptoPort —— **不做 KDF 结果缓存**：本路径要量的就是真跑 60 万次迭代的代价，
   * 缓存一层就等于把被测对象换掉了。
   */
  const crypto = {
    getRandomBytes: (length) => u8(randomBytes(length)),
    pbkdf2Sha256: (passphrase, salt, iterations, length) =>
      new Promise((resolve, reject) => {
        pbkdf2(passphrase, salt, iterations, length, 'sha256', (error, derived) => {
          if (error) {
            reject(error)
            return
          }
          resolve(u8(derived))
        })
      }),
    aesGcmEncrypt: async (key, nonce, plain, aad) => {
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      cipher.setAAD(aad)
      const body = Buffer.concat([cipher.update(plain), cipher.final()])
      return u8(Buffer.concat([body, cipher.getAuthTag()]))
    },
    aesGcmDecrypt: async (key, nonce, data, aad) => {
      const decipher = createDecipheriv('aes-256-gcm', key, nonce)
      decipher.setAAD(aad)
      decipher.setAuthTag(data.subarray(data.length - 16))
      return u8(Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]))
    },
    sha256: async (data) => u8(createHash('sha256').update(data).digest()),
  }

  const keyVersion = 'kv-perf-1'
  const materialRng = makeRng(SEED ^ 0x03)
  const material = Array.from({ length: 64 }, () => Math.floor(materialRng() * 16).toString(16)).join('')
  const store = (() => {
    const memory = new Map([
      [SNAPSHOT_KEY_VERSION_STORE_KEY, keyVersion],
      [`${SNAPSHOT_KEY_MATERIAL_PREFIX}${keyVersion}`, material],
    ])
    return {
      get: async (key) => (memory.has(key) ? memory.get(key) : null),
      set: async (key, value) => {
        memory.set(key, value)
      },
      remove: async (key) => {
        memory.delete(key)
      },
      keys: async () => [...memory.keys()],
    }
  })()

  const payload = new TextEncoder().encode(`snapshot-object-${'x'.repeat(4096)}`)
  const subject = 'session:perf-object'
  /** 同代共用盐：缓存命中分支必须用固定盐，否则每样本都是新条目（缓存永远 miss）。 */
  const sharedSalt = (() => {
    const bytes = new Uint8Array(16)
    const saltRng = makeRng(SEED ^ 0x13)
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(saltRng() * 256)
    }
    return bytes
  })()

  // 缓存命中分支的缓存只热一次（这正是「同代复用」要证明的东西），之后每次封装都在命中路径上。
  const primedCache = createSnapshotKekCache()
  const primedDeps = { store, crypto, kekCache: primedCache }
  await sealSnapshotBlob(payload, subject, {
    generation: 1,
    keyVersion,
    iterations: DEFAULT_PBKDF2_ITERATIONS,
    salt: sharedSalt,
  }, primedDeps)
  const primedStats = primedCache.stats()
  if (primedStats.derived !== 1) {
    throw new Error(`KEK 缓存预热点未派生：derived=${primedStats.derived}`)
  }

  /** 首次派生：每样本一个全新缓存 ⇒ 必然真跑一次 PBKDF2 600k。 */
  const runDerive = async () => {
    const cache = createSnapshotKekCache()
    const deps = { store, crypto, kekCache: cache }
    const t0 = nowMs()
    const sealed = await sealSnapshotBlob(payload, subject, {
      generation: 1,
      keyVersion,
      iterations: DEFAULT_PBKDF2_ITERATIONS,
      salt: sharedSalt,
    }, deps)
    const t1 = nowMs()
    const stats = cache.stats()
    if (stats.derived !== 1 || stats.hits !== 0) {
      throw new Error(`首次派生分支统计不符：derived=${stats.derived} hits=${stats.hits}`)
    }
    return { ms: t1 - t0, detail: { sealedBytes: sealed.byteLength, derives: stats.derived, iterations: DEFAULT_PBKDF2_ITERATIONS } }
  }

  /** 缓存命中：同一个 cache + 同一个盐 ⇒ 0 次 PBKDF2。 */
  const runHit = async () => {
    const before = primedCache.stats()
    const t0 = nowMs()
    const sealed = await sealSnapshotBlob(payload, subject, {
      generation: 1,
      keyVersion,
      iterations: DEFAULT_PBKDF2_ITERATIONS,
      salt: sharedSalt,
    }, primedDeps)
    const t1 = nowMs()
    const after = primedCache.stats()
    if (after.hits <= before.hits) {
      throw new Error('缓存命中分支未命中：hits 没有增加')
    }
    return { ms: t1 - t0, detail: { sealedBytes: sealed.byteLength, hits: after.hits, derived: after.derived } }
  }

  return {
    id: 'pbkdf2-kek-cache',
    title: '③ PBKDF2 600k 首次派生 vs 同代 KEK 缓存命中',
    spec: '16 §10「备份与恢复记录开销」的数据面子集：把 W6-A 的 KEK 缓存收益量化成可复验数字',
    implementation: [
      'src/services/chat/protection/snapshotCrypto.ts:sealSnapshotBlob',
      'src/services/chat/protection/snapshotCrypto.ts:createSnapshotKekCache',
      'src/services/chat/history/encryptedArchive.ts:DEFAULT_PBKDF2_ITERATIONS（600000，单一来源）',
      'CryptoPort：node:crypto（不带 KDF 结果缓存，否则等于换掉被测对象）',
    ],
    workload: {
      iterations: DEFAULT_PBKDF2_ITERATIONS,
      payloadBytes: payload.byteLength,
      keyVersion,
      saltSharing: '同代共用固定盐（缓存键 = keyVersion|iterations|salt）',
      note: 'derive 系列每样本新建缓存（必跑 PBKDF2）；cacheHit 系列复用预热缓存（0 次 PBKDF2）',
    },
    series: [
      { name: 'derive（首次派生，cold cache）', run: runDerive, primary: true, note: '每样本真跑一次 PBKDF2-HMAC-SHA256 600k' },
      { name: 'cacheHit（同代 KEK 缓存命中）', run: runHit, primary: false, note: '同一代第二次封装的代价' },
    ],
    finish: (report) => {
      const derive = report.series.find((series) => series.name.startsWith('derive'))
      const hit = report.series.find((series) => series.name.startsWith('cacheHit'))
      if (derive === undefined || hit === undefined) {
        return
      }
      const hitFloor = Math.max(hit.stats.p50, 1e-6)
      report.derived = {
        speedupP50: round(derive.stats.p50 / hitFloor, 1),
        savedMsPerSeal: round(derive.stats.p50 - hit.stats.p50, 3),
        oneGenerationOf20Objects: {
          derivesWithoutCache: 20,
          derivesWithCache: 1,
          measuredMsWithoutCache: round(derive.stats.p50 * 20, 1),
          measuredMsWithCache: round(derive.stats.p50 + hit.stats.p50 * 19, 1),
          computedFromMeasuredPerCall: true,
          note: '由实测单次耗时算术推导，不是单独采样的样本；真机数字仍是 NOT_RUN',
        },
        kekCacheStats: primedCache.stats(),
      }
    },
  }
}

// ───────────────────────────── ④ SSE 分片解码吞吐 ─────────────────────────────

const benchSseDecode = async () => {
  const { readServerSentEvents } = await loadSource('services/api/sse.ts')
  const encoder = new TextEncoder()
  const rng = makeRng(SEED ^ 0x04)

  // 造到刚好过 200KB：每条事件 ~1.4KB 的 data 行，事件之间空行分隔。
  const lines = []
  let bodyText = ''
  let expectedEvents = 0
  while (encoder.encode(bodyText).byteLength < SSE_TARGET_BYTES) {
    const data = JSON.stringify({
      id: `evt-${expectedEvents}`,
      delta: cjkText(rng, 420),
      // 混一个 ASCII 尾巴，避免样本变成「纯 CJK」这种特例
      tail: `turn=${expectedEvents};finish=false`,
    })
    const chunkText = `event: message\ndata: ${data}\nid: ${expectedEvents}\n\n`
    bodyText += chunkText
    lines.push(chunkText)
    expectedEvents += 1
  }
  const bodyBytes = encoder.encode(bodyText)

  /**
   * 切点：先等分 7 份，再把每个切点挪到「确实是某个多字节字符的中间」（后一字节是 0x80–0xBF 续字节），
   * 于是每一片边界都跨字符 —— 这是 TextDecoder({stream:true}) 是否被正确使用的真实压力点。
   */
  const cutPoints = []
  for (let index = 1; index < SSE_CHUNKS; index += 1) {
    let cut = Math.floor((bodyBytes.byteLength * index) / SSE_CHUNKS)
    let guard = 0
    while (cut < bodyBytes.byteLength - 1 && (bodyBytes[cut] & 0xc0) !== 0x80 && guard < 64) {
      cut += 1
      guard += 1
    }
    cutPoints.push(cut)
  }
  const bounds = [0, ...cutPoints, bodyBytes.byteLength]
  const chunks = []
  for (let index = 1; index < bounds.length; index += 1) {
    chunks.push(bodyBytes.subarray(bounds[index - 1], bounds[index]))
  }
  if (chunks.length !== SSE_CHUNKS) {
    throw new Error(`分片数不符：${chunks.length} ≠ ${SSE_CHUNKS}`)
  }

  const run = async () => {
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(chunk)
        }
        controller.close()
      },
    })
    const t0 = nowMs()
    let events = 0
    let dataChars = 0
    for await (const event of readServerSentEvents(stream)) {
      events += 1
      dataChars += event.data.length
    }
    const t1 = nowMs()
    if (events !== expectedEvents) {
      throw new Error(`SSE 事件数不符：${events} ≠ ${expectedEvents}（分片边界解码出错？）`)
    }
    const ms = t1 - t0
    return {
      ms,
      detail: {
        events,
        dataChars,
        bytes: bodyBytes.byteLength,
        chunks: chunks.length,
        throughputMbps: round((bodyBytes.byteLength / (1024 * 1024)) / (ms / 1000), 2),
      },
    }
  }

  return {
    id: 'sse-decode',
    title: '④ SSE 分片解码吞吐',
    spec: '16 §10「SSE」的数据面子集：只量「字节流 → 事件」，不含 UI 显示（SSE 首段到 UI 仍 NOT_RUN）',
    implementation: ['src/services/api/sse.ts:readServerSentEvents（WHATWG 事件流解析）'],
    workload: {
      bytes: bodyBytes.byteLength,
      events: expectedEvents,
      chunks: SSE_CHUNKS,
      chunkBoundaries: cutPoints,
      boundaryNote: '每个切点的后一字节都是 UTF-8 续字节 ⇒ 边界确实落在 CJK 3 字节字符中间',
      maxLineBytes: Math.max(...lines.map((line) => line.length)),
    },
    run,
  }
}

// ───────────────────────────── ⑤ 上下文预算窗口裁剪 ─────────────────────────────

const benchContextWindowTrim = async () => {
  const {
    selectRoundWindow,
    DEFAULT_CONTEXT_BUDGET,
    CHARS_PER_TOKEN,
    lowWatermarkBudget,
    estimateTokens,
  } = await loadSource('services/chat/pure/contextBudget.ts')
  const rng = makeRng(SEED ^ 0x05)

  // 1500 轮，每轮 800–3600 字符（长会话量级），外加固定系统前缀。
  const roundChars = Array.from({ length: TRIM_ROUNDS }, () => 800 + Math.floor(rng() * 2800))
  const fixedChars = 6000
  const totalChars = roundChars.reduce((sum, value) => sum + value, 0) + fixedChars

  const budget = DEFAULT_CONTEXT_BUDGET
  // 一次「越线」调用与一次「低水位」调用各占一半：锚点冻结支（第 2 支）与重裁支（第 3 支）都被覆盖。
  const firstKeep = selectRoundWindow(roundChars, budget, fixedChars)
  const plan = Array.from({ length: TRIM_INNER_ITERATIONS }, (_, index) => (
    index % 2 === 0 ? { anchor: firstKeep.kept } : { anchor: undefined }
  ))

  const run = async () => {
    const t0 = nowMs()
    let lastKept = 0
    let lastChars = 0
    let anchoredHits = 0
    for (const step of plan) {
      const result = selectRoundWindow(roundChars, budget, fixedChars, step.anchor)
      lastKept = result.kept
      lastChars = result.chars
      if (step.anchor !== undefined && result.kept === step.anchor) {
        anchoredHits += 1
      }
    }
    const t1 = nowMs()
    const perCall = (t1 - t0) / plan.length
    if (lastKept <= 0 || lastKept > TRIM_ROUNDS) {
      throw new Error(`裁剪自检失败：kept=${lastKept}`)
    }
    if (lastChars > budget.maxTokens * CHARS_PER_TOKEN) {
      throw new Error(`裁剪后仍越线：chars=${lastChars} > ${budget.maxTokens * CHARS_PER_TOKEN}`)
    }
    return {
      ms: perCall,
      detail: {
        innerIterations: plan.length,
        totalMs: t1 - t0,
        kept: lastKept,
        dropped: TRIM_ROUNDS - lastKept,
        charsAfter: lastChars,
        anchoredHits,
      },
    }
  }

  return {
    id: 'context-window-trim',
    title: '⑤ 上下文预算窗口裁剪',
    spec: '16 §10「长会话」的数据面子集：每轮请求前对历史窗口的裁剪开销（不含请求与渲染）',
    implementation: ['src/services/chat/pure/contextBudget.ts:selectRoundWindow'],
    workload: {
      rounds: TRIM_ROUNDS,
      roundCharsRange: [800, 3600],
      totalChars,
      fixedChars,
      budget,
      lowWatermarkBudget: lowWatermarkBudget(budget),
      tokensBefore: estimateTokens(totalChars),
      innerIterationsPerSample: TRIM_INNER_ITERATIONS,
      note: '单位是**单次调用**（每样本 200 次调用取平均）；单次在微秒级，直接计时的抖动会盖住信号',
    },
    run,
  }
}

// ───────────────────────────── 运行器 ─────────────────────────────

const PATHS = [benchArchivePackage, benchSseDecode, benchContextWindowTrim]
const PATH_IDS = ['archive-package', 'sse-decode', 'context-window-trim']

const runPath = async (bench, samples) => {
  const series = bench.series ?? [{ name: 'main', run: bench.run, primary: true, note: undefined }]
  const results = []
  for (const item of series) {
    // 热机：丢弃，不进统计（不要测 JIT 冷启动）。
    for (let index = 0; index < WARMUP_RUNS; index += 1) {
      await item.run()
    }
    const heapBefore = heapSnapshot()
    const values = []
    let lastDetail = {}
    for (let index = 0; index < samples; index += 1) {
      const result = await item.run()
      if (!Number.isFinite(result.ms) || result.ms <= 0) {
        throw new Error(`${bench.id}/${item.name} 第 ${index + 1} 次样本耗时非法：${result.ms}`)
      }
      values.push(result.ms)
      lastDetail = result.detail
    }
    const heapAfter = heapSnapshot()
    results.push({
      name: item.name,
      primary: item.primary === true,
      note: item.note,
      stats: roundStats(summarize(values)),
      detail: lastDetail,
      warmupRuns: WARMUP_RUNS,
      heapUsedDeltaBytes: heapAfter.heapUsed - heapBefore.heapUsed,
      rssDeltaBytes: heapAfter.rss - heapBefore.rss,
    })
  }
  const primary = results.find((item) => item.primary) ?? results[0]
  const report = {
    id: bench.id,
    title: bench.title,
    spec: bench.spec,
    evidenceLevel: 'L0-node',
    implementation: bench.implementation,
    workload: bench.workload,
    stats: primary.stats,
    series: results,
    heap: {
      method: 'process.memoryUsage() 采样前后差值；未强制 GC（未开 --expose-gc）',
      heapUsedDeltaBytes: primary.heapUsedDeltaBytes,
      rssDeltaBytes: primary.rssDeltaBytes,
    },
    notCovered: [...NOT_COVERED],
  }
  bench.finish?.(report)
  return report
}

const renderTable = (report) => {
  const lines = []
  const pad = (value, width) => String(value).padEnd(width)
  lines.push('')
  lines.push('G-PERF 数据面基准（evidenceLevel=L0-node；真机项 NOT_RUN，本表数字不可换算成帧率）')
  lines.push(`node ${report.environment.node} / ${report.environment.platform} / ${report.environment.arch}` +
    ` · 样本 ${report.options.samples} · 热机 ${report.options.warmupRuns} 次丢弃 · seed 0x${report.options.seed.toString(16)}`)
  lines.push('')
  lines.push(`${pad('路径', 30)}${pad('样本', 6)}${pad('P50(ms)', 12)}${pad('P95(ms)', 12)}${pad('max(ms)', 12)}${pad('min(ms)', 12)}${pad('mean(ms)', 12)}${pad('±stddev', 12)}${pad('heapΔ', 12)}`)
  lines.push('-'.repeat(122))
  for (const item of report.paths) {
    for (const series of item.series) {
      const label = series.primary ? item.id : `${item.id} / ${series.name.split('（')[0].trim()}`
      lines.push(
        pad(label, 30) +
        pad(series.stats.samples, 6) +
        pad(formatMs(series.stats.p50), 12) +
        pad(formatMs(series.stats.p95), 12) +
        pad(formatMs(series.stats.max), 12) +
        pad(formatMs(series.stats.min), 12) +
        pad(formatMs(series.stats.mean), 12) +
        pad(`±${formatMs(series.stats.stddev)}`, 12) +
        pad(`${Math.round(series.heapUsedDeltaBytes / 1024)}KB`, 12)
      )
    }
    if (item.derived?.speedupP50 !== undefined) {
      lines.push(`  ↳ 缓存收益：P50 ${item.derived.speedupP50}× · 单次省 ${item.derived.savedMsPerSeal}ms` +
        ` · 一代 20 个对象 ${item.derived.oneGenerationOf20Objects.measuredMsWithoutCache}ms → ${item.derived.oneGenerationOf20Objects.measuredMsWithCache}ms`)
    }
  }
  lines.push('')
  lines.push('NOT_RUN（真机 / 低端机 / 真实 WebCrypto，一律不给数字）：')
  for (const item of report.notRun) {
    lines.push(`  - ${item.item}`)
  }
  lines.push('')
  lines.push(`总耗时 ${formatMs(report.durationMs)}ms`)
  return lines.join('\n')
}

const main = async () => {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`perf-bench: ${error.message}\n`)
      process.exit(2)
    }
    throw error
  }
  if (options.help === true) {
    process.stdout.write('用法：node scripts/perf-bench.mjs [--json] [--samples N>=20] [--only <path-id>]\n' +
      `路径 id：${PATH_IDS.join(' / ')}\n`)
    return
  }
  for (const id of options.only) {
    if (!PATH_IDS.includes(id)) {
      process.stderr.write(`perf-bench: 未知路径 id "${id}"，可选：${PATH_IDS.join(' / ')}\n`)
      process.exit(2)
    }
  }

  // 构建期注入值的兜底（与 tests/helpers/injected.mjs 同一处来源）：部分 src 模块顶层就读它们。
  // 值只影响「模块能不能加载」，不参与任何被测逻辑；地址来自 config/endpoints.json，脚本里不写字面量。
  const endpoints = await import(pathToFileURL(path.join(ROOT, 'scripts/lib/endpoints.mjs')).href)
  globalThis.__ENDPOINTS__ ??= Object.freeze({
    chatBaseUrl: endpoints.chatBaseUrl,
    inviteBaseUrl: endpoints.inviteBaseUrl,
    feedbackUrl: endpoints.feedbackUrl,
    legacyHosts: Object.freeze([...endpoints.legacyHosts]),
    allowedHosts: Object.freeze([...endpoints.allowedHosts]),
    dlPrimaryBase: endpoints.downloadPrimaryBase,
    dlFallbackBase: endpoints.downloadFallbackBase,
  })
  globalThis.__API_ORIGIN__ ??= endpoints.chatBaseUrl
  globalThis.__INTERNAL_BUILD__ ??= false
  globalThis.__APP_VERSION__ ??= '0.0.0-perf-bench'
  globalThis.__APP_VERSION_CODE__ ??= 0
  installSourceResolve()

  const startedAt = Date.now()
  const started = nowMs()
  const selected = PATHS.filter((bench) => {
    const id = PATH_IDS[PATHS.indexOf(bench)]
    return options.only.length === 0 || options.only.includes(id)
  })

  const paths = []
  for (const factory of selected) {
    const bench = await factory()
    if (!options.json) {
      process.stderr.write(`… ${bench.id}（热机 ${WARMUP_RUNS} + 采样 ${options.samples}）\n`)
    }
    paths.push(await runPath(bench, options.samples))
  }
  const durationMs = nowMs() - started

  const report = {
    tool: 'perf-bench',
    schemaVersion: 1,
    generatedAt: new Date(startedAt).toISOString(),
    specVersion: 'jingluo-refactor-v1.3',
    specClause: '16-performance.md §10 + 17 §11.2 test:perf / §11.3 G-PERF',
    evidenceLevel: 'L0-node',
    evidenceLevelNote:
      '纯 Node 进程内的数据面基准：固定样本、固定种子、同一进程，量的是被测函数的自身开销。' +
      '不是真机、不是 release 构建、不含渲染与真实 IO，因此**不能**用于判定 16 §10 的任何门槛。',
    notCovered: [...NOT_COVERED],
    notRun: NOT_RUN_ITEMS.map((item) => ({ ...item })),
    conclusion: {
      gate: 'G-PERF',
      status: 'NOT_RUN',
      reason:
        '17 §11.3 要求「真实 release 设备原始指标与复测条件」；本脚本只产出 L0 数据面数字，' +
        '真机 UI 帧率 / 真机 IO / 低端机 PBKDF2 / 真实 WebCrypto 全部 NOT_RUN，故 G-PERF 不因本脚本变绿。',
    },
    environment: {
      node: process.version,
      v8: process.versions.v8,
      platform: process.platform,
      arch: process.arch,
      cpus: (await import('node:os')).cpus().length,
      totalMemBytes: (await import('node:os')).totalmem(),
      execArgv: process.execArgv,
      cwd: process.cwd(),
    },
    options: {
      samples: options.samples,
      warmupRuns: WARMUP_RUNS,
      seed: SEED,
      only: options.only,
      percentile: 'nearest-rank（升序第 ceil(p·n) 个）',
      stddev: '样本标准差（n-1）',
    },
    durationMs: round(durationMs, 1),
    paths,
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    return
  }
  process.stdout.write(`${renderTable(report)}\n`)
}

// ───────────────────────────── 入口 ─────────────────────────────

const TRANSFORM_FLAG = '--experimental-transform-types'
if (!process.execArgv.includes(TRANSFORM_FLAG)) {
  // src 里有参数属性（`errors.ts`）等非可擦语法：strip-only 会在 import 期抛错。
  // 父进程只转发子进程的退出码，不重复任何工作。
  const child = spawnSync(
    process.execPath,
    [TRANSFORM_FLAG, ...process.execArgv, SELF, ...process.argv.slice(2)],
    { stdio: 'inherit', env: process.env }
  )
  process.exit(child.status ?? 1)
}

try {
  await main()
} catch (error) {
  process.stderr.write(`perf-bench 失败：${error?.stack ?? String(error)}\n`)
  process.exit(1)
}
