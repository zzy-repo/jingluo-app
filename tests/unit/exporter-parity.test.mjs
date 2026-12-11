// [layer: unit | 依赖: 无（合成旧库端口 + 内存 staging 替身） | 耗时: <1s]
//
// C 工作包（导入提速）：**等价性对拍**。
//
// 口径只有一条：`concurrency: 1` —— 也就是改动前那条「读一张、处理一张」的纯串行路径 —— 与默认
// （`DEFAULT_IMPORT_CONCURRENCY = 2`）产出的结果必须**逐字段相同**。任何「提速顺手改了语义」的
// 改动都应该在这里红掉，而不是等到真机迁移之后靠用户看到的空白界面才发现。
//
// 覆盖的等价面（每一项都曾经是真实缺陷的候选）：
//   1. `stores` 的顺序 / 条数 / 主键序列 / 规范化 sha256 —— 顺序参与哈希，错序等于换口径；
//   2. 缺表的必选 store 登记 0 条、缺表的可选 store 不进快照（v12 旧库与 v13+ 旧库形状不同）；
//   3. `attachments`：`origin` / `sha256` / `bytes` / `referencedBy`，以及「同一附件被多条消息
//      引用只算一次摘要」（`hashOriginal` 调用次数就是证据）；
//   4. `corruptAttachments`：条数与**顺序**（首元素会被写进错误消息里点名）；
//   5. `binaries`（`appAssets.blob` 这类）：`ref` / 摘要 / 字节数；
//   6. `sourceFingerprint` 与 `settings` 的 entries / semantics；
//   7. staging 侧：`staged` / `batches` / 空间估算 / 每张表的行内容 / 原件字节。
//
// 另外三条与「等价」直接相关的守门用例（都在本工作包改动过的文件里）：
//   · 缓存**不跨导入**：同一个端口对象重跑一次时，缓存不能把上一批的摘要当成这一批的事实；
//   · `prefetchOrdered` 的窗口：`limit: 1` 必须真的串行（内存上界 = 1 份在飞负载）；
//   · `contentCache` 的上界：条数与旁存字节数都必须真生效，且 `clear()` 之后迟到的计算结果
//     不许回填。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { memoryStaging } from '../helpers/bridge-staging.mjs'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const exporter = await loadTsModule('packages/infrastructure/src/migration/bridge/exporter.ts')
const stagingModule = await loadTsModule('packages/infrastructure/src/migration/bridge/staging.ts')
const pipeline = await loadTsModule('packages/infrastructure/src/migration/bridge/boundedPipeline.ts')
const cacheModule = await loadTsModule('packages/infrastructure/src/migration/bridge/contentCache.ts')

const { exportLegacySnapshot } = exporter
const { stageSnapshot, estimateStagingBytes, STAGED_BINARIES_KEY } = stagingModule
const { STAGING_TABLES } = await loadTsModule('packages/infrastructure/src/migration/bridge/types.ts')
const { prefetchOrdered, mapOrdered, resolveConcurrency, DEFAULT_IMPORT_CONCURRENCY, MAX_IMPORT_CONCURRENCY } = pipeline
const { createSourceContentCache, sourceFileDigestKey } = cacheModule
const canonical = await loadTsModule('packages/infrastructure/src/migration/canonical.ts')
const bytesModule = await loadTsModule('packages/infrastructure/src/migration/bridge/bytes.ts')

const T0 = 1700000000000
const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')

const ATT1 = new Uint8Array([1, 2, 3])
const ATT2 = new Uint8Array([9, 9, 9, 9, 9])
const BG = new Uint8Array([7, 7, 7, 7])

/** 旧库 v15 的 store 清单。`attachmentTexts` **故意缺席**：可选 store 缺席不进快照。 */
const STORE_NAMES = ['sessions', 'sessionSummaries', 'files', 'appAssets', 'attachments', 'sessionMemory']

const bytesOf = async (value) => {
  if (value instanceof Uint8Array) {
    return new Uint8Array(value)
  }
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return new Uint8Array(await value.arrayBuffer())
  }
  return undefined
}

/**
 * 一份合成旧库。形状照线上落盘写：会话整份对象、消息挂在 `messages` 里、附件元数据挂
 * `files`、背景图挂 `appAssets.blob`。
 */
const legacyRows = ({ att1Bytes = ATT1, extraFiles = [] } = {}) => ({
  sessions: [
    {
      id: 's1',
      title: '第一段',
      updatedAt: 3,
      messages: [
        { id: 'm1', role: 'user', text: '看图', files: [{ id: 'att1', name: 'a.png' }, { id: 'att2', name: 'b.png' }] },
        // 同一个附件被两条 user 消息引用：摘要只能算一次（`referencedBy` 去重保序）。
        { id: 'm2', role: 'user', text: '再看一次', files: [{ id: 'att1', name: 'a.png' }] },
        // assistant 消息里的 files **不**计入 `referencedBy`（改动前就是这样）。
        { id: 'm3', role: 'assistant', text: '收到', files: [{ id: 'att1', name: 'a.png' }] },
      ],
    },
    { id: 's2', title: '第二段', updatedAt: 4, messages: [] },
  ],
  sessionSummaries: [{ id: 's1', title: '第一段' }, { id: 's2', title: '第二段' }],
  files: [
    { id: 'att1', name: 'a.png', size: att1Bytes.byteLength, blob: new Blob([att1Bytes]) },
    // Uint8Array 形态也要认（部分升级路径 / 测试夹具直接存字节）。
    { id: 'att2', name: 'b.png', size: ATT2.byteLength, blob: ATT2 },
    ...extraFiles,
  ],
  appAssets: [{ key: 'chat-background', mime: 'image/png', blob: new Blob([BG], { type: 'image/png' }) }],
  attachments: [{ id: 'doc1', sha256: 'legacy-shape', parsedTextPath: null }],
  sessionMemory: [{ id: 's1:pref', sessionId: 's1', key: 'pref', value: '简短' }],
})

/**
 * 合成 `LegacySourcePort`。
 *
 * `sealed: true` 时额外提供 `hashOriginal`（封存传输源：字节不在旧库里，只能算摘要），
 * 这是导出器两条通道里的另一条，必须同样对拍。
 */
const makeSource = ({ sealed = false, data = legacyRows() } = {}) => {
  const reads = []
  const originalReads = []
  const hashReads = []
  const findRow = (fileId) => data.files.find((row) => row.id === fileId)
  const source = {
    version: async () => 15,
    storeNames: async () => STORE_NAMES,
    readAll: async (store) => {
      reads.push(store)
      return data[store] ?? []
    },
    readOriginal: async (fileId) => {
      originalReads.push(fileId)
      const row = findRow(fileId)
      return row === undefined ? undefined : await bytesOf(row.blob)
    },
    close: async () => {},
  }
  if (sealed) {
    source.hashOriginal = async (fileId) => {
      hashReads.push(fileId)
      const row = findRow(fileId)
      const bytes = row === undefined ? undefined : await bytesOf(row.blob)
      return bytes === undefined ? undefined : { sha256: sha256Hex(bytes), byteLength: bytes.byteLength }
    }
  }
  return { source, reads, originalReads, hashReads }
}

const makeChecksum = () => {
  const calls = []
  return {
    calls,
    port: {
      sha256: async (bytes) => {
        calls.push(bytes.byteLength)
        return sha256Hex(bytes)
      },
    },
  }
}

const exportDeps = (source, checksum) => ({
  clock: { now: () => T0 },
  checksum: checksum.port,
  source,
  settings: {
    readAll: async () => ({
      'chat-demo:theme': 'dark',
      // 未知取值：旧壳的读法是「脏值回落缺省」，对账要保留「显式但无效」这个原始事实。
      'chat-demo:locale': 'purple',
      // 不是 chat-demo 前缀的键：不进快照。
      unrelated: 'x',
    }),
  },
})

const stageDeps = (source, checksum, staging) => ({
  clock: { now: () => T0 + 1 },
  checksum: checksum.port,
  source,
  staging: staging.port,
  disk: { freeBytes: async () => 1024 * 1024 * 1024 },
})

const runExport = async (options = {}) => {
  const handle = makeSource(options)
  const checksum = makeChecksum()
  const snapshot = await exportLegacySnapshot(exportDeps(handle.source, checksum), options.exportOptions)
  return { snapshot, checksum, handle }
}

const runStage = async (snapshot, options = {}) => {
  const { source } = makeSource(options)
  const checksum = makeChecksum()
  const staging = memoryStaging()
  const result = await stageSnapshot(stageDeps(source, checksum, staging), snapshot, options)
  return { result, staging, checksum }
}

const sortedKeys = (map) => [...map.keys()].sort()

// ───────────────────────── (a) 导出产物等价 ─────────────────────────

test('导出一致性：concurrency=1 与默认（2）产出的快照逐字段相同', async () => {
  const one = await runExport({ exportOptions: { concurrency: 1 } })
  const dflt = await runExport({})

  // 整份快照深比：顺序、id、摘要、计数一次说清。
  assert.deepEqual(dflt.snapshot, one.snapshot, 'concurrency=1 与默认产出的快照必须逐字段相同')
  // 摘要**工作量**必须相同（次数与每份入参的长度）；先后次序不参与口径 ——
  // 并发下「第 2 个文件的哈希先完成」是提速本意，不是语义变化。
  assert.equal(dflt.checksum.calls.length, one.checksum.calls.length, '两种并发度下的 sha256 调用次数必须相同')
  assert.deepEqual(
    [...dflt.checksum.calls].sort((left, right) => left - right),
    [...one.checksum.calls].sort((left, right) => left - right),
    '每份被哈希的字节数必须一一对上（同一份内容不许算两遍，也不许少算）',
  )

  const { snapshot } = one
  assert.deepEqual(
    snapshot.stores.map((store) => store.name),
    STORE_NAMES,
    'stores 的顺序必须是「v12 那四张（缺表也登记 0 条）→ 有就搬的可选 store」',
  )
  assert.deepEqual(
    snapshot.stores.map((store) => store.count),
    [2, 2, 2, 1, 1, 1],
  )
  assert.deepEqual(
    snapshot.stores.find((store) => store.name === 'files').ids,
    ['att1', 'att2'],
  )
  assert.ok(
    !snapshot.stores.some((store) => store.name === 'attachmentTexts'),
    '旧库没有的可选 store 不许登记成 0 条（那会把「这张表不存在」写成「表里 0 条数据」）',
  )
  for (const store of snapshot.stores) {
    assert.match(store.sha256, /^[0-9a-f]{64}$/)
  }
  assert.match(snapshot.sourceFingerprint, /^[0-9a-f]{64}$/)

  // 附件：`fileId` 升序、`referencedBy` 去重保序、assistant 的引用不计。
  assert.deepEqual(
    snapshot.attachments.map((attachment) => ({
      fileId: attachment.fileId,
      origin: attachment.origin,
      sha256: attachment.sha256,
      bytes: attachment.bytes,
      referencedBy: attachment.referencedBy,
    })),
    [
      { fileId: 'att1', origin: 'original', sha256: sha256Hex(ATT1), bytes: 3, referencedBy: ['m1', 'm2'] },
      { fileId: 'att2', origin: 'original', sha256: sha256Hex(ATT2), bytes: 5, referencedBy: ['m1'] },
    ],
  )
  assert.deepEqual(snapshot.corruptAttachments, [])

  // 二进制（背景图）：描述进规范化行、字节进清单，`ref` 命名空间与附件分开。
  assert.deepEqual(snapshot.binaries, [
    {
      ref: 'asset:appAssets:chat-background:blob',
      store: 'appAssets',
      key: 'chat-background',
      field: 'blob',
      sha256: sha256Hex(BG),
      bytes: BG.byteLength,
      type: 'image/png',
    },
  ])
  const asset = snapshot.stores.find((store) => store.name === 'appAssets')
  assert.deepEqual(asset.records[0].blob, {
    __blob: true,
    size: BG.byteLength,
    type: 'image/png',
    sha256: sha256Hex(BG),
  })

  // 设置：只留 chat-demo 前缀，且「显式但无效」与「缺省」都保留原始事实。
  assert.deepEqual(Object.keys(snapshot.settings.entries).sort(), ['chat-demo:locale', 'chat-demo:theme'])
  assert.equal(snapshot.settings.entries['chat-demo:locale'], 'purple')
  assert.equal(snapshot.settings.semantics['chat-demo:locale'], 'default')
  assert.equal(snapshot.settings.entries['chat-demo:theme'], 'dark')
})

test('导出一致性：sealed 源（只用 hashOriginal）同样逐字段相同，且同一附件只算一次摘要', async () => {
  const one = await runExport({ sealed: true, exportOptions: { concurrency: 1 } })
  const dflt = await runExport({ sealed: true })

  assert.deepEqual(dflt.snapshot, one.snapshot)
  // sealed 通道不该去读原件字节（字节不在旧库里）。
  assert.deepEqual(one.handle.originalReads, [])
  assert.deepEqual(one.handle.hashReads, ['att1', 'att2'], 'att1 被 m1/m2 引用了两次，但摘要只能算一次')

  // 换一条并发度更高的旋钮，摘要次数不许跟着涨，产物不许变。
  const wide = await runExport({ sealed: true, exportOptions: { concurrency: 8 } })
  assert.deepEqual(wide.snapshot, one.snapshot)
  assert.deepEqual(wide.handle.hashReads, ['att1', 'att2'])
})

test('导出一致性：损坏附件在两种并发度下同形，且顺序按行序（首元素会被点名）', async () => {
  const extraFiles = [
    { id: 'att3', name: 'c.bin', size: 1, blob: '这不是字节' },
    // 行在、blob 这一格根本没有：`blob-missing`（与「有但是认不出来」区分开）。
    { id: 'att4', name: 'd.bin', size: 1 },
  ]
  const one = await runExport({ data: legacyRows({ extraFiles }), exportOptions: { concurrency: 1 } })
  const dflt = await runExport({ data: legacyRows({ extraFiles }) })

  assert.deepEqual(dflt.snapshot, one.snapshot)
  assert.deepEqual(one.snapshot.corruptAttachments, [
    { fileId: 'att3', reason: 'blob-unreadable:string' },
    { fileId: 'att4', reason: 'blob-missing' },
  ])
  // 损坏的 `files` 行仍然进快照（只摘掉 blob），原件账上没有它。
  assert.deepEqual(
    one.snapshot.attachments.map((attachment) => attachment.origin),
    ['original', 'original'],
  )
})

test('缓存不跨导入：同一端口重跑时，源被改写后的摘要必须跟着变', async () => {
  // 同一个 source 对象连跑两次（真机上「迁移失败后重试」就是这条路径）。
  let bytes = ATT1
  const data = legacyRows()
  const source = {
    version: async () => 15,
    storeNames: async () => STORE_NAMES,
    readAll: async (store) => data[store] ?? [],
    readOriginal: async (fileId) => {
      const row = data.files.find((candidate) => candidate.id === fileId)
      return row === undefined ? undefined : await bytesOf(row.blob)
    },
    close: async () => {},
  }
  source.hashOriginal = async (fileId) => {
    const row = data.files.find((candidate) => candidate.id === fileId)
    const value = row === undefined ? undefined : await bytesOf(row.blob)
    return value === undefined ? undefined : { sha256: sha256Hex(value), byteLength: value.byteLength }
  }
  const deps = () => exportDeps(source, makeChecksum())

  const first = await exportLegacySnapshot(deps(), { concurrency: 1 })
  assert.equal(first.attachments.find((attachment) => attachment.fileId === 'att1').sha256, sha256Hex(ATT1))

  // 旧壳在这两次之间把附件内容换了（正是 `source-changed` 要抓的形态）。
  bytes = new Uint8Array([4, 5, 6])
  data.files[0] = { id: 'att1', name: 'a.png', size: bytes.byteLength, blob: new Blob([bytes]) }

  const second = await exportLegacySnapshot(deps(), { concurrency: 1 })
  assert.equal(
    second.attachments.find((attachment) => attachment.fileId === 'att1').sha256,
    sha256Hex(bytes),
    '第二次导出必须看见新内容：缓存不许跨导入复用（否则会把旧摘要当成本批的事实）',
  )
  assert.notEqual(second.sourceFingerprint, first.sourceFingerprint)
})

// ───────────────────────── 与改动前口径的直接对拍 ─────────────────────────

test('store 的 sha256 仍等于「整批 records 走 canonicalJson」的摘要（逐条拼接不改口径）', async () => {
  const { snapshot } = await runExport({})
  const encoder = new TextEncoder()
  for (const store of snapshot.stores) {
    // 改动前的公式就是这一行：sha256(utf8(canonicalJson(records)))。
    // 改成逐条拼接 canonicalJson 之后，结果必须逐字相同 —— 包括空数组的 `'[]'`。
    const legacyText = canonical.canonicalJson(store.records)
    const legacySha256 = sha256Hex(encoder.encode(legacyText))
    assert.equal(store.sha256, legacySha256, `store ${store.name} 的哈希口径不能被「逐条拼接」改掉`)
    if (store.records.length === 0) {
      assert.equal(legacyText, '[]')
    }
  }
})

test('规范化记录的字节数旁存 == 现场重新序列化（估算不会因旁存而漂移）', async () => {
  const { snapshot } = await runExport({})
  const encoder = new TextEncoder()
  let checked = 0
  for (const store of snapshot.stores) {
    for (const record of store.records) {
      const memoized = bytesModule.canonicalByteLengthOf(record)
      const fresh = encoder.encode(canonical.canonicalJson(record)).byteLength
      assert.equal(memoized, fresh, '旁存的字节数必须等于 utf8Bytes(canonicalJson(record)).byteLength')
      checked += 1
    }
  }
  assert.ok(checked > 0, '至少检查到一条记录，否则这条断言等于没跑')
})

// ───────────────────────── 顺序与并发无关 ─────────────────────────

test('多文件 / 多二进制的记账顺序：并发 8 与串行逐字一致（不按完成时刻重排）', async () => {
  // 让「后发的先算完」：文件字节数递减，前几条明显更慢；若实现按完成时刻记账，顺序立刻错。
  const big = new Uint8Array(200).fill(7)
  const files = [
    { id: 'f1', name: '1.bin', size: 200, blob: big },
    { id: 'f2', name: '2.bin', size: 5, blob: new Uint8Array([1, 2, 3, 4, 5]) },
    { id: 'f3', name: '3.bin', size: 2, blob: new Uint8Array([8, 9]) },
  ]
  const assets = [
    { key: 'bg-a', mime: 'image/png', blob: new Blob([new Uint8Array(120).fill(1)]) },
    { key: 'bg-b', mime: 'image/png', blob: new Blob([new Uint8Array(2).fill(2)]) },
    { key: 'bg-c', mime: 'image/png', blob: new Blob([new Uint8Array(60).fill(3)]) },
  ]
  const data = { ...legacyRows({ extraFiles: [] }), files, appAssets: assets }

  const serial = await runExport({ data, exportOptions: { concurrency: 1 } })
  const wide = await runExport({ data, exportOptions: { concurrency: 8 } })

  assert.deepEqual(wide.snapshot, serial.snapshot, '并发 8 的产物必须与串行逐字段相同')
  // 记账顺序 = 行顺序（files 的 `originals` 影响 `attachments` 排序；binaries 顺序参与日志/对账）。
  assert.deepEqual(
    serial.snapshot.attachments.map((attachment) => attachment.fileId),
    // 会话里引用的 `att1` / `att2` 也在（`attachments` 是「原件 ∪ 被引用」的并集，按 fileId 升序）。
    ['att1', 'att2', 'f1', 'f2', 'f3'],
  )
  assert.deepEqual(
    serial.snapshot.binaries.map((binary) => binary.ref),
    ['asset:appAssets:bg-a:blob', 'asset:appAssets:bg-b:blob', 'asset:appAssets:bg-c:blob'],
  )
  assert.deepEqual(
    wide.snapshot.binaries.map((binary) => binary.ref),
    serial.snapshot.binaries.map((binary) => binary.ref),
  )
})

// ───────────────────────── 异常 / 取消时的清理 ─────────────────────────

test('导出失败：窗口里排在后面的读取拒绝，不许变成 unhandledRejection，且自动缓存被释放', async () => {
  const unhandled = []
  const onUnhandled = (error) => unhandled.push(error)
  process.on('unhandledRejection', onUnhandled)
  try {
    /**
     * 时序要卡准才能验到这条清理：让 `sessions`（第 0 张）**读得到但处理很慢**，
     * 而 `sessionSummaries`（第 1 张，已排进窗口）在「处理第 0 张」期间被拒绝。
     * 那一刻没人 await 它 —— 只有 `startReads` 里那个空拒绝处理器能兜住。
     * 少了它，Node 会在当前宏任务结束时抛 `unhandledRejection`（进程可能直接崩）。
     */
    let rejectSummaries
    const slowChecksum = {
      port: {
        sha256: async (bytes) => {
          // 处理第 0 张表时把时间拉开，足够让第 1 张的拒绝发生。
          for (let index = 0; index < 4; index += 1) {
            await new Promise((resolve) => setImmediate(resolve))
          }
          return createHash('sha256').update(bytes).digest('hex')
        },
      },
    }
    const source = {
      version: async () => 15,
      storeNames: async () => STORE_NAMES,
      readAll: (store) => {
        if (store === 'sessionSummaries') {
          return new Promise((_, reject) => {
            rejectSummaries = () => reject(new Error('模拟：这张表读到一半旧壳把库关了'))
          })
        }
        return Promise.resolve(legacyRows()[store] ?? [])
      },
      readOriginal: async () => undefined,
      close: async () => {},
    }
    const running = exportLegacySnapshot(exportDeps(source, slowChecksum), { concurrency: 2 })
    // 等第 0 张进入处理（哈希开始）后再让第 1 张的读取失败。
    await settle(2)
    rejectSummaries()
    await assert.rejects(() => running, /这张表读到一半/)
    await settle()
    assert.deepEqual(unhandled, [], '失败时窗口里的预读拒绝不许变成 unhandledRejection')
    // 自动分配的那份缓存必须随失败释放：下一次导入拿到的是全新空缓存，而不是这一轮的残留。
    assert.equal(cacheModule.sourceContentCacheFor(source).stats().entries, 0)
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('staging 失败：自动缓存一定在 finally 里释放（成功失败都收口）', async () => {
  // 造一份「导出时对不上」的快照：直接改指纹里的附件摘要，让 staging 核验时判 source-changed。
  const { snapshot } = await runExport({ sealed: true })
  const broken = {
    ...snapshot,
    attachments: snapshot.attachments.map((attachment) => ({
      ...attachment,
      sha256: 'f'.repeat(64),
    })),
  }
  const { source } = makeSource({ sealed: true })
  const staging = memoryStaging()
  await assert.rejects(
    () => stageSnapshot(stageDeps(source, makeChecksum(), staging), broken, {}),
    /source-changed|封存附件与导出登记不符/,
  )
  // 释放 = 登记被删掉：`sourceContentCacheFor` 会重建一份新的空缓存。
  assert.equal(cacheModule.sourceContentCacheFor(source).stats().entries, 0)
})

// ───────────────────────── 读窗口：并发 1 == 旧实现时序 ─────────────────────────

test('读窗口：concurrency=1 时「读」与「处理」不重叠（逐字复现旧实现的读一张、处理一张）', async () => {
  /**
   * 判据：同一时刻「有表在读」与「有记录在摘要/规范化」能不能同时发生。
   *
   * 这正是那次修复要守住的东西 —— 改动前是字面上的「读一张、处理一张」；如果补位发生在
   * 处理之前，`concurrency=1` 也会在处理第 i 张时让第 i+1 张在飞（峰值多一份整表）。
   */
  const instrument = () => {
    const state = { reads: 0, hashing: 0, overlapped: false, peakReads: 0, order: [] }
    const data = legacyRows()
    const mark = () => {
      if (state.reads > 0 && state.hashing > 0) {
        state.overlapped = true
      }
    }
    const source = {
      version: async () => 15,
      storeNames: async () => STORE_NAMES,
      readAll: async (store) => {
        state.reads += 1
        state.peakReads = Math.max(state.peakReads, state.reads)
        state.order.push(store)
        mark()
        try {
          await new Promise((resolve) => setImmediate(resolve))
          return data[store] ?? []
        } finally {
          state.reads -= 1
        }
      },
      readOriginal: async () => undefined,
      close: async () => {},
    }
    const checksum = {
      port: {
        sha256: async (bytes) => {
          state.hashing += 1
          mark()
          try {
            await new Promise((resolve) => setImmediate(resolve))
            return createHash('sha256').update(bytes).digest('hex')
          } finally {
            state.hashing -= 1
          }
        },
      },
    }
    return { state, deps: () => exportDeps(source, checksum) }
  }

  const serial = instrument()
  await exportLegacySnapshot(serial.deps(), { concurrency: 1 })
  assert.equal(serial.state.overlapped, false, 'concurrency=1 必须零重叠：处理第 i 张时不许有第 i+1 张在读')
  assert.equal(serial.state.peakReads, 1, '任何时刻最多 1 张表在读')
  assert.deepEqual(serial.state.order, STORE_NAMES, '读取顺序必须与 plan 一致（顺序即快照里 stores 的顺序）')

  const wide = instrument()
  await exportLegacySnapshot(wide.deps(), { concurrency: 2 })
  assert.equal(wide.state.overlapped, true, 'concurrency=2 就是要重叠：处理第 i 张时第 i+1 张应在读')
  assert.deepEqual(wide.state.order, STORE_NAMES)
})

// ───────────────────────── staging 侧等价 ─────────────────────────
test('staging 一致性：concurrency=1 与默认落盘的表内容/原件/计数逐字相同', async () => {
  const { snapshot } = await runExport({})
  const one = await runStage(snapshot, { concurrency: 1 })
  const dflt = await runStage(snapshot, {})

  assert.deepEqual(dflt.result, one.result, 'staged / batches / estimate 必须逐字段相同')
  assert.equal(dflt.result.staged[STAGED_BINARIES_KEY], 1)
  assert.equal(dflt.result.staged[STAGING_TABLES.attachments], 2)

  // 表内容：逐表逐行比较（行序也一致 —— memory 替身按主键 upsert 后保持首次插入顺序）。
  assert.deepEqual([...dflt.staging.tables.keys()].sort(), [...one.staging.tables.keys()].sort())
  for (const table of one.staging.tables.keys()) {
    assert.deepEqual(dflt.staging.rowsOf(table), one.staging.rowsOf(table), `表 ${table} 的行内容必须相同`)
  }
  // 原件字节：附件 + 背景图。
  assert.deepEqual(sortedKeys(dflt.staging.originals), sortedKeys(one.staging.originals))
  assert.deepEqual(sortedKeys(one.staging.originals), ['asset:appAssets:chat-background:blob', 'att1', 'att2'])
  for (const key of one.staging.originals.keys()) {
    assert.deepEqual(dflt.staging.originals.get(key), one.staging.originals.get(key), `原件 ${key} 必须逐字节相同`)
  }
  assert.deepEqual(one.staging.originals.get('att1'), ATT1)
  assert.deepEqual(one.staging.originals.get('asset:appAssets:chat-background:blob'), BG)
  // meta：source fingerprint 两种并发度一致。
  assert.equal(dflt.staging.meta.get('source_fingerprint'), one.staging.meta.get('source_fingerprint'))
})

test('staging 的 cached 核验不改变产物，且复用导出阶段已经算过的那份摘要', async () => {
  const cache = createSourceContentCache()
  const rehashSource = makeSource({ sealed: true })
  const rehashSnapshot = await exportLegacySnapshot(exportDeps(rehashSource.source, makeChecksum()), { cache })
  const rehashStaging = memoryStaging()
  const rehash = await stageSnapshot(
    stageDeps(rehashSource.source, makeChecksum(), rehashStaging),
    rehashSnapshot,
    { cache, verifySource: 'rehash' },
  )

  const cachedSource = makeSource({ sealed: true })
  const cachedSnapshot = await exportLegacySnapshot(exportDeps(cachedSource.source, makeChecksum()), { cache })
  const cachedStaging = memoryStaging()
  const cached = await stageSnapshot(
    stageDeps(cachedSource.source, makeChecksum(), cachedStaging),
    cachedSnapshot,
    { cache, verifySource: 'cached' },
  )

  // 产物一模一样：核验口径是「省不省一次计算」，不是「换一套判定」。
  assert.deepEqual(cached, rehash)
  assert.deepEqual(cachedStaging.rowsOf('attachments'), rehashStaging.rowsOf('attachments'))
  // 代价差异就在这里：rehash 对每个附件做第二遍文件级哈希，cached 只做导出那一遍。
  assert.deepEqual(rehashSource.hashReads, ['att1', 'att2', 'att1', 'att2'])
  assert.deepEqual(cachedSource.hashReads, ['att1', 'att2'])
})

test('空间估算：旁存的字节数与重新序列化算出来的完全一致', async () => {
  const { snapshot } = await runExport({})
  // JSON 往返会丢掉 `WeakMap` 旁存（`canonicalByteLengthOf` 全 miss），于是走「自己算」那条路。
  const plain = JSON.parse(JSON.stringify(snapshot))
  assert.deepEqual(estimateStagingBytes(plain), estimateStagingBytes(snapshot))
  assert.ok(estimateStagingBytes(snapshot).rows > 0)
})

// ───────────────────────── 流水线与缓存的上界 ─────────────────────────

test('resolveConcurrency：默认 2，传 1 就是 1，越界一律夹紧（不许把迁移弄失败）', () => {
  assert.equal(DEFAULT_IMPORT_CONCURRENCY, 2, '并发默认值必须是 2')
  assert.equal(resolveConcurrency(undefined, DEFAULT_IMPORT_CONCURRENCY), 2)
  assert.equal(resolveConcurrency(1, DEFAULT_IMPORT_CONCURRENCY), 1)
  assert.equal(resolveConcurrency(0, DEFAULT_IMPORT_CONCURRENCY), 1)
  assert.equal(resolveConcurrency(-3, DEFAULT_IMPORT_CONCURRENCY), 1)
  assert.equal(resolveConcurrency(Number.NaN, DEFAULT_IMPORT_CONCURRENCY), DEFAULT_IMPORT_CONCURRENCY)
  assert.equal(resolveConcurrency(99, DEFAULT_IMPORT_CONCURRENCY), MAX_IMPORT_CONCURRENCY)
  assert.equal(resolveConcurrency(2.9, DEFAULT_IMPORT_CONCURRENCY), 2)
})

const settle = async (times = 6) => {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

test('prefetchOrdered：limit=1 真的串行（峰值只有 1 份在飞负载），limit=2 才重叠', async () => {
  const drive = async (limit) => {
    const log = []
    const gates = new Map()
    const generator = prefetchOrdered([0, 1, 2], limit, async (item) => {
      log.push(`start:${item}`)
      await new Promise((resolve) => gates.set(item, resolve))
      return item
    })
    const consumer = (async () => {
      for await (const value of generator) {
        log.push(`use:${value}`)
      }
    })()
    await settle()
    const beforeAnyGate = [...log]
    // 逐个放行「当前应该在飞的那一个」：`limit` 不同，「下一个该开跑的」时刻也不同 ——
    // 这个循环本身就在断言窗口的宽度（还没开跑就去放行，等于窗口提前开了）。
    const afterEachGate = []
    for (const item of [0, 1, 2]) {
      const gate = gates.get(item)
      assert.equal(typeof gate, 'function', `第 ${item} 个任务此刻应该已在飞（日志：${log.join(',') || '（空）'}）`)
      gate()
      await settle()
      afterEachGate.push([...log])
    }
    await consumer
    return { beforeAnyGate, afterEachGate, log }
  }

  const serial = await drive(1)
  assert.deepEqual(serial.beforeAnyGate, ['start:0'], 'limit=1 时第 0 个没有产出之前，第 1 个不许开跑')
  assert.deepEqual(serial.afterEachGate[0], ['start:0', 'use:0', 'start:1'], 'limit=1 必须是「用一个、发一个」')
  assert.deepEqual(serial.log, ['start:0', 'use:0', 'start:1', 'use:1', 'start:2', 'use:2'])

  const overlap = await drive(2)
  assert.deepEqual(overlap.beforeAnyGate, ['start:0', 'start:1'], 'limit=2 的窗口就是 2 份在飞负载')
  assert.deepEqual(overlap.afterEachGate[0], ['start:0', 'start:1', 'use:0', 'start:2'])
})

test('prefetchOrdered：窗口内的拒绝不会变成 unhandledRejection；提前 break 会把引用放掉', async () => {
  const unhandled = []
  const onUnhandled = (error) => unhandled.push(error)
  process.on('unhandledRejection', onUnhandled)
  try {
    const seen = []
    // 第 0 个成功；第 1、2 个立刻拒绝（它们排在窗口里，永远不会被消费）。
    const generator = prefetchOrdered([0, 1, 2], 2, async (item) => {
      if (item === 0) {
        return 0
      }
      throw new Error(`第 ${item} 个任务失败`)
    })
    for await (const value of generator) {
      seen.push(value)
      break
    }
    await settle()
    assert.deepEqual(seen, [0], '成功的结果照常交付')
    assert.deepEqual(unhandled, [], '被丢弃的窗口内任务的拒绝不许变成 unhandledRejection')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('mapOrdered：结果顺序与输入一致（并发不重排）', async () => {
  // 故意让「后发的先完成」：顺序要是靠完成时刻，这里立刻就能看出来。
  const out = await mapOrdered([3, 1, 2], 3, async (item) => {
    for (let index = 0; index < item; index += 1) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    return item * 10
  })
  assert.deepEqual(out, [30, 10, 20])
})

test('contentCache：同键并发只算一次，clear 之后迟到的结果不许回填', async () => {
  const cache = createSourceContentCache()
  let calls = 0
  const digest = { sha256: 'a'.repeat(64), byteLength: 3 }
  const [left, right] = await Promise.all([
    cache.digest('files:att1', async () => {
      calls += 1
      return digest
    }),
    cache.digest('files:att1', async () => {
      calls += 1
      return digest
    }),
  ])
  assert.equal(calls, 1, '同一个 key 的并发请求必须共用一次计算（同一附件多次引用只算一次摘要）')
  assert.deepEqual(left, digest)
  assert.deepEqual(right, digest)
  assert.deepEqual(cache.peek('files:att1'), digest)

  // clear 之后才会有结果的计算：发起方拿得到自己那一代的事实，但**不许**写进新一批缓存。
  const gate = {}
  const late = cache.digest(sourceFileDigestKey('att9'), async () => {
    await new Promise((resolve) => {
      gate.resolve = resolve
    })
    return { sha256: 'b'.repeat(64), byteLength: 9 }
  })
  cache.clear('export-start')
  gate.resolve()
  assert.deepEqual(await late, { sha256: 'b'.repeat(64), byteLength: 9 })
  assert.equal(cache.peek(sourceFileDigestKey('att9')), undefined, 'clear 之后回填的旧摘要会让本批命中上一批的内容')
})

test('contentCache：条数上界与旁存字节上界都真生效', () => {
  const cache = createSourceContentCache({ maxEntries: 2, maxRetainedBytes: 8, maxEntryBytes: 4 })
  const digestOf = (seed) => ({ sha256: String(seed).repeat(64).slice(0, 64), byteLength: 4 })
  for (const seed of ['a', 'b', 'c']) {
    cache.remember(`files:${seed}`, digestOf(seed), new Uint8Array([1, 2, 3, 4]))
  }
  const stats = cache.stats()
  assert.equal(stats.entries, 2, '条数上界：第 3 条必须把最旧的挤掉')
  assert.equal(cache.peek('files:a'), undefined)
  assert.deepEqual(cache.peek('files:c'), digestOf('c'))
  assert.ok(stats.retainedBytes <= 8, `旁存字节总量必须守住上界，实际 ${stats.retainedBytes}`)
  assert.ok(stats.evictions >= 1)

  // 单条超过 `maxEntryBytes`：只留摘要，不留字节（内存上界优先于「省一次读」）。
  const cache2 = createSourceContentCache({ maxEntryBytes: 2 })
  cache2.remember('files:big', { sha256: 'd'.repeat(64), byteLength: 5 }, new Uint8Array([1, 2, 3, 4, 5]))
  assert.deepEqual(cache2.peek('files:big'), { sha256: 'd'.repeat(64), byteLength: 5 })
  assert.equal(cache2.bytesOf('files:big'), undefined)
  assert.equal(cache2.stats().retainedBytes, 0)
})