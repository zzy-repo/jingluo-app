// [layer: unit | 依赖: 无（纯 Node；替身宿主，不架真 WebView） | 耗时: <2s]
//
// 安卓候选包「只读访问旧 WebView / IndexedDB 聊天数据」的三态接口（found / absent / unknown）。
//
// 这份用例钉住的是**数据安全口径**，不是实现细节。每条都配一个负向对照：
//
//   A. 旧库身份（库名 / v12 基线 store / 版本白名单）与真源逐字对齐 —— 现场读 `db.ts` 与
//      `webviewIdbExtractor.ts` 源码比对，改一处漏另一处当场红；
//   B. 目录身份：四条证据（包名 / 签名 / 目录继承 / 内部残留）**同时**成立才算 confirmed，
//      少一条就 uncertain —— 因为 `absent` 是给用户的正面结论；
//   C. 三态判定：`absent` 只允许「每个已知位置都检查过 + 身份确认」；`checked-found` 但身份不确定
//      或没拿到可校验数据 ⇒ `unknown`；读取失败**优先**于别的位置的 `checked-absent`；
//   D. 解析失败关闭：缺 v12 store / 未知结构版本 / 非 JSON / 附件批不完整 / 内存上限全是 `unknown`，
//      一个都不能退化成「空库」；
//   E. 读取器行为：**一个位置都没找到时根本不开 WebView**（空 WebView 只能得 `unknown`）、
//      超时要 abort、`close()` 之后不再碰宿主、并发第二次被拒；
//   F. 接线：没有原生证据 ⇒ 端口 blocked（不是 absent）；缺 origin 名单 ⇒ 位置一律
//      `identity-uncertain`（认不出 ≠ 没有）；
//   G. 原生侧静态只读：`LegacyIdbEvidence.kt` 里没有任何写操作，且已知布局 id 与 TS 侧逐字一致。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const core = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbReadOnly.ts')
const wiring = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbReadOnlyWiring.ts')

const DB = 'chat-demo'
const KIND = 'legacy-idb-readonly'

const readRepoFile = (relativePath) => readFileSync(path.join(ROOT, relativePath), 'utf8')

/* ── 替身：超时端口 ─────────────────────────────────────────────────────────── */

/** 永不触发（正常路径用） */
const neverTimeout = () => ({ after: () => ({ cancel() {} }) })

/** 立刻触发（超时用例用）；`cancelled` 记录是否被 finally 取消 */
const immediateTimeout = () => {
  const state = { fired: 0, cancelled: 0 }
  return {
    state,
    port: {
      after: (_ms, onTimeout) => {
        state.fired += 1
        onTimeout()
        return {
          cancel: () => {
            state.cancelled += 1
          },
        }
      },
    },
  }
}

/* ── 替身：旧库快照消息（头消息 + N 批附件） ────────────────────────────────── */

const STORES = [
  { name: 'sessions', keyPath: 'id' },
  { name: 'sessionSummaries', keyPath: 'id' },
  { name: 'files', keyPath: 'id' },
  { name: 'sessionsStaging', keyPath: 'id' },
  { name: 'filesStaging', keyPath: 'id' },
  { name: 'appAssets', keyPath: 'key' },
]

const base64Of = (text) => Buffer.from(text, 'utf8').toString('base64')

/** 造一整串页面消息（头消息 seq 0 + 附件分批 seq 1..N）。`overrides` 用来把某一处改坏。 */
const snapshotMessages = (overrides = {}) => {
  const blobs = overrides.blobs ?? [
    { store: 'files', field: 'blob', key: 'f1', bytes: 3, base64: base64Of('abc') },
    { store: 'files', field: 'blob', key: 'f2', bytes: 2, base64: base64Of('de') },
  ]
  const blobsPerBatch = overrides.blobsPerBatch ?? 1
  const batches = []
  for (let index = 0; index < blobs.length; index += blobsPerBatch) {
    batches.push(blobs.slice(index, index + blobsPerBatch))
  }
  const total = batches.length + 1
  const header = {
    kind: KIND,
    ok: true,
    seq: 0,
    total,
    dbName: overrides.dbName ?? DB,
    version: overrides.version ?? 15,
    storeNames: overrides.storeNames ?? STORES.map((store) => store.name),
    stores:
      overrides.stores ??
      STORES.map((store) => ({ name: store.name, keyPath: store.keyPath, rows: [{ [store.keyPath]: 'r1' }] })),
    settings: overrides.settings ?? { 'theme.mode': 'dark' },
    blobCount: overrides.blobCount ?? blobs.length,
    blobs: [],
  }
  const messages = [JSON.stringify(header)]
  batches.forEach((batch, index) => {
    messages.push(JSON.stringify({ kind: KIND, ok: true, seq: index + 1, total, blobs: batch }))
  })
  return messages
}

const allLocations = (status, detail) =>
  core.LEGACY_IDB_KNOWN_LOCATION_IDS.map((locationId) => ({ locationId, status, detail }))

const CONFIRMED = {
  packageNameMatchesLegacy: true,
  signingCertMatchesLegacy: true,
  dataDirInheritedFromEarlierInstall: true,
  legacyResidue: 'present',
}

const confirmedIdentity = () => core.evaluateDataDirIdentity(CONFIRMED)

const limitsWith = (overrides = {}) => ({ ...core.LEGACY_IDB_DEFAULT_LIMITS, ...overrides })

/* ── A. 与真源逐字对齐 ─────────────────────────────────────────────────────── */

test('A. 旧库身份与 db.ts / webviewIdbExtractor.ts 逐字对齐（改一处漏另一处就红）', () => {
  const dbSource = readRepoFile('src/services/chat/db.ts')
  const idbSource = readRepoFile('packages/infrastructure/src/storage/idb/idbSessionRepository.ts')
  const extractorSource = readRepoFile('packages/infrastructure/src/migration/bridge/webviewIdbExtractor.ts')

  // 库名与版本的唯一来源（db.ts 是从这个包 re-export / import 的）
  assert.equal(core.LEGACY_IDB_DB_NAME, 'chat-demo')
  assert.match(idbSource, new RegExp(`export const CHAT_DB_NAME = '${core.LEGACY_IDB_DB_NAME}'`))

  const versionMatch = /export const DB_VERSION = (\d+)/.exec(idbSource)
  assert.ok(versionMatch !== null, 'idbSessionRepository.ts 里必须有 `export const DB_VERSION = <n>`')
  const dbVersion = Number(versionMatch[1])
  assert.equal(core.LEGACY_IDB_BASELINE_SCHEMA_VERSION, dbVersion, 'baseline 版本必须等于真源的 DB_VERSION')
  assert.ok(
    core.LEGACY_IDB_KNOWN_SCHEMA_VERSIONS.includes(dbVersion),
    '当前真源版本必须在白名单里（否则连本仓库自己的库都读不了）',
  )

  // store 清单：从提取器源码里把两份清单抠出来逐字比对（不 import 那个文件 —— 它不在本次可写范围，
  // 但「抄了两份必须同步」这件事必须被钉住）
  const listIn = (source, constantName) => {
    const block = new RegExp(`export const ${constantName}[^=]*= \\[([\\s\\S]*?)\\]`).exec(source)
    assert.ok(block !== null, `提取器源码里必须还有 ${constantName}`)
    return [...block[1].matchAll(/'([^']+)'/g)].map((match) => match[1])
  }
  assert.deepEqual([...core.LEGACY_IDB_REQUIRED_STORES], listIn(extractorSource, 'LEGACY_IDB_REQUIRED_STORES'))
  assert.deepEqual([...core.LEGACY_IDB_OPTIONAL_STORES], listIn(extractorSource, 'LEGACY_IDB_OPTIONAL_STORES'))
  for (const name of core.LEGACY_IDB_REQUIRED_STORES) {
    assert.ok(dbSource.includes(`'${name}'`), `db.ts 里必须还有 store ${name}`)
  }
  // 负向对照：v12 基线里不该混进 v13+ 才有的表（那会把每台 v12 设备判成「没读完」）
  for (const later of core.LEGACY_IDB_OPTIONAL_STORES) {
    assert.ok(
      !core.LEGACY_IDB_REQUIRED_STORES.includes(later),
      `可选层 ${later} 绝不能进强制层：v12 设备本来就没有这张表`,
    )
  }
})

/* ── B. 目录身份 ───────────────────────────────────────────────────────────── */

test('B. 目录身份：四条证据同时成立才 confirmed，缺一条就是 uncertain', () => {
  assert.equal(confirmedIdentity().status, 'confirmed')

  const negative = [
    { ...CONFIRMED, packageNameMatchesLegacy: false },
    { ...CONFIRMED, signingCertMatchesLegacy: false },
    { ...CONFIRMED, dataDirInheritedFromEarlierInstall: false },
    { ...CONFIRMED, legacyResidue: 'unknown' },
  ]
  for (const evidence of negative) {
    const identity = core.evaluateDataDirIdentity(evidence)
    assert.equal(identity.status, 'uncertain', `少一条证据就不能 confirm：${JSON.stringify(evidence)}`)
    assert.ok(identity.detail.length > 0, '不确定时必须给出原因（进日志）')
  }

  // 反向对照：残留 absent（真的看进去了、里面没有旧壳的东西）＋其余三条成立 ⇒ 仍可 confirm
  assert.equal(core.evaluateDataDirIdentity({ ...CONFIRMED, legacyResidue: 'absent' }).status, 'confirmed')
})

/* ── C. 三态判定 ───────────────────────────────────────────────────────────── */

test('C1. absent 只允许「每个已知位置都 checked-absent + 身份确认」', () => {
  const result = core.decideLegacyReadOutcome({
    identity: confirmedIdentity(),
    locations: allLocations('checked-absent'),
    attempt: { kind: 'not-attempted' },
  })
  assert.equal(result.state, 'absent')
  assert.equal(result.reason, 'all-known-locations-checked-empty')
  assert.deepEqual([...result.checkedLocationIds], [...core.LEGACY_IDB_KNOWN_LOCATION_IDS])
  assert.equal('source' in result, false, 'absent 不许带数据源')

  // 负向对照 1：身份不确定 ⇒ unknown（不是 absent）
  const uncertain = core.decideLegacyReadOutcome({
    identity: core.evaluateDataDirIdentity({ ...CONFIRMED, signingCertMatchesLegacy: false }),
    locations: allLocations('checked-absent'),
    attempt: { kind: 'not-attempted' },
  })
  assert.equal(uncertain.state, 'unknown')
  assert.equal(uncertain.reason, 'identity-uncertain')

  // 负向对照 2：少查一个已知布局 ⇒ unknown（少查一个就说没有 = 替用户回答）
  const partial = core.decideLegacyReadOutcome({
    identity: confirmedIdentity(),
    locations: core.LEGACY_IDB_KNOWN_LOCATION_IDS.slice(0, 2).map((locationId) => ({
      locationId,
      status: 'checked-absent',
    })),
    attempt: { kind: 'not-attempted' },
  })
  assert.equal(partial.state, 'unknown')
  assert.equal(partial.reason, 'location-not-inspected')
  assert.match(partial.detail, /app-webview-process-suffixed/)
})

test('C2. checked-found 也要身份确认 + 可校验数据，否则 unknown', () => {
  const locations = [
    { locationId: 'app-webview-default', status: 'checked-found' },
    { locationId: 'app-webview-root', status: 'checked-absent' },
    { locationId: 'app-webview-process-suffixed', status: 'checked-absent' },
  ]
  const parsed = core.parseLegacyReadOnlyMessages(snapshotMessages(), {
    dbName: DB,
    limits: limitsWith(),
    locationId: 'app-webview-default',
  })
  assert.equal(parsed.kind, 'snapshot')

  const found = core.decideLegacyReadOutcome({ identity: confirmedIdentity(), locations, attempt: parsed })
  assert.equal(found.state, 'found')
  assert.equal(found.source.dbName, DB)
  assert.equal(found.source.schemaVersion, 15)
  assert.equal(found.source.attachments.length, 2)
  assert.equal(found.source.locationId, 'app-webview-default')

  // 有库但身份不确定 ⇒ unknown（读到了也不敢说这是旧壳那份）
  const uncertain = core.decideLegacyReadOutcome({
    identity: core.evaluateDataDirIdentity({ ...CONFIRMED, dataDirInheritedFromEarlierInstall: false }),
    locations,
    attempt: parsed,
  })
  assert.equal(uncertain.state, 'unknown')
  assert.equal(uncertain.reason, 'identity-uncertain')

  // 有库但没拿到快照 ⇒ unknown（有库无数据 ≠ 空库）
  const noData = core.decideLegacyReadOutcome({
    identity: confirmedIdentity(),
    locations,
    attempt: { kind: 'not-attempted' },
  })
  assert.equal(noData.state, 'unknown')
  assert.equal(noData.reason, 'read-failed')

  // 读取失败优先于别的位置的 checked-absent
  const failed = core.decideLegacyReadOutcome({
    identity: confirmedIdentity(),
    locations: allLocations('checked-absent'),
    attempt: { kind: 'failure', reason: 'timeout', detail: '超时' },
  })
  assert.equal(failed.state, 'unknown')
  assert.equal(failed.reason, 'timeout')
})

test('C3. 未解决的位置 / 不认识的位置 id 一律 unknown', () => {
  const unreadable = core.decideLegacyReadOutcome({
    identity: confirmedIdentity(),
    locations: [
      { locationId: 'app-webview-default', status: 'unreadable' },
      { locationId: 'app-webview-root', status: 'checked-absent' },
      { locationId: 'app-webview-process-suffixed', status: 'checked-absent' },
    ],
    attempt: { kind: 'not-attempted' },
  })
  assert.equal(unreadable.state, 'unknown')
  assert.equal(unreadable.reason, 'read-failed')

  const notInspected = core.decideLegacyReadOutcome({
    identity: confirmedIdentity(),
    locations: [
      { locationId: 'app-webview-default', status: 'not-inspected' },
      { locationId: 'app-webview-root', status: 'checked-absent' },
      { locationId: 'app-webview-process-suffixed', status: 'checked-absent' },
    ],
    attempt: { kind: 'not-attempted' },
  })
  assert.equal(notInspected.state, 'unknown')
  assert.equal(notInspected.reason, 'location-not-inspected')

  const unknownId = core.decideLegacyReadOutcome({
    identity: confirmedIdentity(),
    locations: [...allLocations('checked-absent'), { locationId: 'some-new-layout', status: 'checked-found' }],
    attempt: { kind: 'not-attempted' },
  })
  assert.equal(unknownId.state, 'unknown', '不认识的位置 id 不许静默忽略')
  assert.equal(unknownId.reason, 'location-not-inspected')
})

/* ── D. 解析失败关闭 ───────────────────────────────────────────────────────── */

const parseOf = (messages, limits = limitsWith()) =>
  core.parseLegacyReadOnlyMessages(messages, { dbName: DB, limits, locationId: 'app-webview-default' })

test('D1. 缺 v12 store / 未知结构版本 / 非 JSON / 库名不符 → 各自带码失败，不退化成空库', () => {
  const missingStore = parseOf(
    snapshotMessages({ storeNames: STORES.slice(0, 5).map((store) => store.name), stores: STORES.slice(0, 5).map((s) => ({ name: s.name, keyPath: s.keyPath, rows: [{ [s.keyPath]: 'r1' }] })) }),
  )
  assert.equal(missingStore.kind, 'failure')
  assert.equal(missingStore.reason, 'missing-required-store')
  assert.match(missingStore.detail, /appAssets/)

  const futureVersion = parseOf(snapshotMessages({ version: 16 }))
  assert.equal(futureVersion.kind, 'failure')
  assert.equal(futureVersion.reason, 'unknown-schema-version')

  const notJson = parseOf(['this is not json'])
  assert.equal(notJson.kind, 'failure')
  assert.equal(notJson.reason, 'payload-not-json')

  const empty = parseOf([])
  assert.equal(empty.kind, 'failure', '空消息不等于「旧库没有数据」')
  assert.equal(empty.reason, 'payload-not-json')

  const otherDb = parseOf(snapshotMessages({ dbName: 'chat-demo-copy' }))
  assert.equal(otherDb.kind, 'failure')
  assert.equal(otherDb.reason, 'db-name-mismatch')

  const wrongKind = parseOf([JSON.stringify({ kind: 'something-else', ok: true })])
  assert.equal(wrongKind.kind, 'failure')
  assert.equal(wrongKind.reason, 'payload-shape')
})

test('D2. 页面报错：db-not-found 映射成 unknown（不是 absent），未知码按形状错处理', () => {
  const notFound = parseOf([JSON.stringify({ kind: KIND, ok: false, code: 'db-not-found', detail: 'legacy-db-not-found' })])
  assert.equal(notFound.kind, 'failure')
  assert.equal(notFound.reason, 'db-not-observed', '「这个 WebView 里看不到」只能说明看不到')

  const wouldCreate = parseOf([JSON.stringify({ kind: KIND, ok: false, code: 'db-would-be-created' })])
  assert.equal(wouldCreate.kind, 'failure')
  assert.equal(wouldCreate.reason, 'db-would-be-created')

  const weird = parseOf([JSON.stringify({ kind: KIND, ok: false, code: 'made-up-code' })])
  assert.equal(weird.kind, 'failure')
  assert.equal(weird.reason, 'payload-shape', '不认识的页面失败码不许猜着映射')
})

test('D3. 附件：批不完整 / 单批超限 / 单附件超限 / 累计超限 全是失败关闭', () => {
  const incomplete = parseOf([snapshotMessages()[0]])
  assert.equal(incomplete.kind, 'failure')
  assert.equal(incomplete.reason, 'attachment-batch-incomplete', '页面说 2 条只收到 1 条 = 读一半')

  const blobCountWrong = parseOf(snapshotMessages({ blobCount: 3 }))
  assert.equal(blobCountWrong.kind, 'failure')
  assert.equal(blobCountWrong.reason, 'attachment-batch-incomplete')

  const truncatedBase64 = parseOf(
    snapshotMessages({
      blobs: [{ store: 'files', field: 'blob', key: 'f1', bytes: 99, base64: base64Of('abc') }],
    }),
  )
  assert.equal(truncatedBase64.kind, 'failure')
  assert.equal(truncatedBase64.reason, 'payload-shape', '声明字节数与 base64 不自洽必须拒')

  const singleBatchTooBig = parseOf(snapshotMessages(), limitsWith({ maxBatchBytes: 1 }))
  assert.equal(singleBatchTooBig.kind, 'failure')
  assert.equal(singleBatchTooBig.reason, 'attachment-memory-cap')

  const singleAttachmentTooBig = parseOf(snapshotMessages(), limitsWith({ maxSingleAttachmentBytes: 1 }))
  assert.equal(singleAttachmentTooBig.kind, 'failure')
  assert.equal(singleAttachmentTooBig.reason, 'attachment-too-large')

  const accumulatedTooBig = parseOf(snapshotMessages(), limitsWith({ maxAccumulatedBytes: 4 }))
  assert.equal(accumulatedTooBig.kind, 'failure')
  assert.equal(accumulatedTooBig.reason, 'attachment-memory-cap', '3 + 2 = 5 > 4：拒绝继续往内存里堆')

  // 正向对照（证明上面的红不是「一律失败」）：同样两份附件在上限够用时必须成功
  const ok = parseOf(snapshotMessages())
  assert.equal(ok.kind, 'snapshot')
  assert.equal(ok.source.attachments.length, 2)
})

/* ── E. 读取器行为 ─────────────────────────────────────────────────────────── */

const makeHost = (options = {}) => {
  const calls = { inspect: 0, identity: 0, exchange: 0, abort: [], release: 0 }
  const host = {
    inspectLocations: async () => {
      calls.inspect += 1
      return options.locations ?? allLocations('checked-absent')
    },
    identity: async () => {
      calls.identity += 1
      return options.identity ?? CONFIRMED
    },
    exchange: async (request) => {
      calls.exchange += 1
      calls.lastRequest = request
      if (options.exchangeError !== undefined) {
        throw options.exchangeError
      }
      return options.messages ?? snapshotMessages()
    },
    abort: (reason) => {
      calls.abort.push(reason)
    },
    release: () => {
      calls.release += 1
    },
  }
  return { host, calls }
}

test('E1. 没有宿主 / 没有超时端口 ⇒ blocked + unknown（不是 absent）', async () => {
  const noHost = core.createLegacyIdbReadOnlyAccess({ host: null, timeout: neverTimeout() })
  assert.equal(noHost.capability().status, 'blocked')
  assert.equal(noHost.capability().reason, 'no-host')
  const result = await noHost.read()
  assert.equal(result.state, 'unknown')
  assert.equal(result.reason, 'capability-blocked')

  const noTimeout = core.createLegacyIdbReadOnlyAccess({ host: makeHost().host, timeout: null })
  assert.equal(noTimeout.capability().status, 'blocked')
  assert.equal(noTimeout.capability().reason, 'no-timeout-port')
  assert.equal((await noTimeout.read()).reason, 'capability-blocked')
})

test('E2. 一个位置都没找到时**根本不开 WebView**；身份确认才 absent', async () => {
  const absentHost = makeHost()
  const access = core.createLegacyIdbReadOnlyAccess({ host: absentHost.host, timeout: neverTimeout() })
  const result = await access.read()
  assert.equal(result.state, 'absent')
  assert.equal(absentHost.calls.exchange, 0, '空 WebView 只能得出 unknown，所以这条路径不许开 WebView')

  // 同一个宿主、身份不确认 ⇒ unknown（而不是 absent）
  const uncertainHost = makeHost({ identity: { ...CONFIRMED, legacyResidue: 'unknown' } })
  const uncertainAccess = core.createLegacyIdbReadOnlyAccess({
    host: uncertainHost.host,
    timeout: neverTimeout(),
  })
  const uncertain = await uncertainAccess.read()
  assert.equal(uncertain.state, 'unknown')
  assert.equal(uncertain.reason, 'identity-uncertain')
  assert.equal(uncertainHost.calls.exchange, 0)
})

test('E3. found 路径：开一次 WebView，把库名与位置交给宿主', async () => {
  const foundHost = makeHost({
    locations: [
      { locationId: 'app-webview-default', status: 'checked-found' },
      { locationId: 'app-webview-root', status: 'checked-absent' },
      { locationId: 'app-webview-process-suffixed', status: 'checked-absent' },
    ],
  })
  const access = core.createLegacyIdbReadOnlyAccess({ host: foundHost.host, timeout: neverTimeout() })
  const result = await access.read()
  assert.equal(result.state, 'found')
  assert.equal(foundHost.calls.exchange, 1)
  assert.equal(foundHost.calls.lastRequest.locationId, 'app-webview-default')
  assert.ok(foundHost.calls.lastRequest.html.includes(DB), '页面里必须带着旧库名')
  assert.ok(
    foundHost.calls.lastRequest.html.includes('databases'),
    '页面必须先查 databases()：open() 一个不存在的库会新建空库',
  )
  assert.ok(foundHost.calls.lastRequest.html.includes('onupgradeneeded'), '页面必须有「会新建就 abort」的守卫')
  assert.ok(
    foundHost.calls.lastRequest.html.includes("transaction(names, 'readonly')"),
    '读库必须只用只读事务',
  )
})

test('E4. 页面在这个 WebView 里看不到旧库 ⇒ unknown(db-not-observed)', async () => {
  const host = makeHost({
    locations: [
      { locationId: 'app-webview-default', status: 'checked-found' },
      { locationId: 'app-webview-root', status: 'checked-absent' },
      { locationId: 'app-webview-process-suffixed', status: 'checked-absent' },
    ],
    messages: [JSON.stringify({ kind: KIND, ok: false, code: 'db-not-found', detail: 'legacy-db-not-found' })],
  })
  const access = core.createLegacyIdbReadOnlyAccess({ host: host.host, timeout: neverTimeout() })
  const result = await access.read()
  assert.equal(result.state, 'unknown')
  assert.equal(result.reason, 'db-not-observed')
})

test('E5. 超时 ⇒ unknown(timeout) 且必须 abort 卸载 WebView', async () => {
  const clock = immediateTimeout()
  const host = makeHost()
  host.host.inspectLocations = () => new Promise(() => {})
  const access = core.createLegacyIdbReadOnlyAccess({ host: host.host, timeout: clock.port })
  const result = await access.read()
  assert.equal(result.state, 'unknown')
  assert.equal(result.reason, 'timeout')
  assert.deepEqual(host.calls.abort, ['timeout'], '超时后必须卸载 WebView，别留半个连接')
  assert.ok(clock.state.fired >= 1)
})

test('E6. exchange 抛错 ⇒ unknown(webview-load-failed)，不猜成空库', async () => {
  const host = makeHost({
    locations: [
      { locationId: 'app-webview-default', status: 'checked-found' },
      { locationId: 'app-webview-root', status: 'checked-absent' },
      { locationId: 'app-webview-process-suffixed', status: 'checked-absent' },
    ],
    exchangeError: new Error('webview crashed'),
  })
  const access = core.createLegacyIdbReadOnlyAccess({ host: host.host, timeout: neverTimeout() })
  const result = await access.read()
  assert.equal(result.state, 'unknown')
  assert.equal(result.reason, 'webview-load-failed')
})

test('E7. close() 幂等、释放一次，之后 read() 是 unknown(closed) 且不再碰宿主', async () => {
  const host = makeHost()
  const access = core.createLegacyIdbReadOnlyAccess({ host: host.host, timeout: neverTimeout() })
  await access.read()
  const inspectsBefore = host.calls.inspect
  await access.close()
  await access.close()
  assert.equal(host.calls.release, 1, 'release 只许调一次')
  assert.equal(access.capability().status, 'blocked')
  assert.equal(access.capability().reason, 'closed')
  const after = await access.read()
  assert.equal(after.state, 'unknown')
  assert.equal(after.reason, 'closed')
  assert.equal(host.calls.inspect, inspectsBefore, '关闭后不许再碰宿主')
})

test('E8. 并发 read()：第二次被拒（不排队、不共享半个连接）', async () => {
  let release = null
  const host = makeHost()
  const gate = new Promise((resolve) => {
    release = resolve
  })
  host.host.inspectLocations = async () => {
    await gate
    return allLocations('checked-absent')
  }
  const access = core.createLegacyIdbReadOnlyAccess({ host: host.host, timeout: neverTimeout() })
  const first = access.read()
  const second = await access.read()
  assert.equal(second.state, 'unknown')
  assert.equal(second.reason, 'concurrent-read')
  release()
  const firstResult = await first
  assert.equal(firstResult.state, 'absent')
})

/* ── F. 接线（原生证据 → 宿主） ─────────────────────────────────────────────── */

const nativeEvidence = (overrides = {}) => ({
  available: true,
  packageName: 'com.example.candidate',
  certSha256: 'A'.repeat(64),
  firstInstallTimeMs: 2000,
  appWebviewLastModifiedMs: 1000,
  locations: core.LEGACY_IDB_KNOWN_LOCATION_IDS.map((locationId) => ({
    locationId,
    insideOwnDataDir: true,
    exists: true,
    isDirectory: true,
    readable: true,
    idbDirs: [],
  })),
  ...overrides,
})

const EXPECTED = {
  packageName: 'com.example.candidate',
  signingCertSha256: 'a'.repeat(64),
  origins: ['legacy_shell_0'],
}

test('F1. 没有原生证据 ⇒ 端口 blocked、read 是 unknown（绝不是 absent）', async () => {
  const access = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: null,
    expected: EXPECTED,
    exchange: null,
    timeout: neverTimeout(),
  })
  assert.equal(access.capability().status, 'blocked')
  assert.equal(access.capability().reason, 'no-host')
  const result = await access.read()
  assert.equal(result.state, 'unknown')
  assert.equal(result.reason, 'capability-blocked')
})

test('F2. 证据齐全 + 所有布局为空 ⇒ absent（不需要 WebView）；缺 origin 名单 ⇒ unknown', async () => {
  const access = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: { evidence: async () => nativeEvidence() },
    expected: EXPECTED,
    exchange: null,
    timeout: neverTimeout(),
  })
  const result = await access.read()
  assert.equal(result.state, 'absent', `期望 absent，实际 ${JSON.stringify(result)}`)

  const noOrigins = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: { evidence: async () => nativeEvidence() },
    expected: { packageName: EXPECTED.packageName, signingCertSha256: EXPECTED.signingCertSha256 },
    exchange: null,
    timeout: neverTimeout(),
  })
  const unknown = await noOrigins.read()
  assert.equal(unknown.state, 'unknown')
  assert.equal(unknown.reason, 'identity-uncertain', '认不出 IDB 目录属于哪个 origin ≠ 这里没有旧库')
})

test('F3. 旧 origin 的库目录有 leveldb 文件 ⇒ checked-found，走 WebView 读出 found', async () => {
  let exchangeCalls = 0
  const access = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: {
      evidence: async () =>
        nativeEvidence({
          locations: core.LEGACY_IDB_KNOWN_LOCATION_IDS.map((locationId) => ({
            locationId,
            insideOwnDataDir: true,
            exists: true,
            isDirectory: true,
            readable: true,
            idbDirs:
              locationId === 'app-webview-default'
                ? [{ name: 'legacy_shell_0.indexeddb.leveldb', leveldbFiles: 7 }]
                : [{ name: 'candidate_app_0.indexeddb.leveldb', leveldbFiles: 2 }],
          })),
        }),
    },
    expected: EXPECTED,
    exchange: async () => {
      exchangeCalls += 1
      return snapshotMessages()
    },
    timeout: neverTimeout(),
  })
  const result = await access.read()
  assert.equal(result.state, 'found', `期望 found，实际 ${JSON.stringify(result)}`)
  assert.equal(exchangeCalls, 1)
  assert.equal(result.source.locationId, 'app-webview-default')
})

test('F4. 目录不在本应用数据目录内 / 证据采集抛错 都失败关闭', async () => {
  const outside = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: {
      evidence: async () =>
        nativeEvidence({
          locations: core.LEGACY_IDB_KNOWN_LOCATION_IDS.map((locationId) => ({
            locationId,
            insideOwnDataDir: false,
            exists: true,
            isDirectory: true,
            readable: true,
            idbDirs: [],
          })),
        }),
    },
    expected: EXPECTED,
    exchange: null,
    timeout: neverTimeout(),
  })
  const outsideResult = await outside.read()
  assert.equal(outsideResult.state, 'unknown')
  assert.equal(outsideResult.reason, 'identity-uncertain')

  const failing = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: {
      evidence: async () => {
        throw new Error('native exploded')
      },
    },
    expected: EXPECTED,
    exchange: null,
    timeout: neverTimeout(),
  })
  const failingResult = await failing.read()
  assert.equal(failingResult.state, 'unknown')
  assert.equal(failingResult.reason, 'read-failed')

  // 签名不一致 ⇒ 身份确认不了（即使位置全空也不许说 absent）
  const wrongCert = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: { evidence: async () => nativeEvidence({ certSha256: 'b'.repeat(64) }) },
    expected: EXPECTED,
    exchange: null,
    timeout: neverTimeout(),
  })
  const wrongCertResult = await wrongCert.read()
  assert.equal(wrongCertResult.state, 'unknown')
  assert.equal(wrongCertResult.reason, 'identity-uncertain')
})

test('F5. 位置状态白名单：原生给出不认识的字面量 ⇒ unreadable，绝不混成 absent', async () => {
  const access = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: {
      evidence: async () =>
        nativeEvidence({
          locations: core.LEGACY_IDB_KNOWN_LOCATION_IDS.map((locationId) => ({
            locationId,
            insideOwnDataDir: true,
            exists: true,
            isDirectory: true,
            readable: undefined,
            idbDirs: [],
          })),
        }),
    },
    expected: EXPECTED,
    exchange: null,
    timeout: neverTimeout(),
  })
  const result = await access.read()
  assert.equal(result.state, 'unknown')
  assert.equal(result.reason, 'read-failed')
})

test('F6. 坏条目、缺数组、截断或互相矛盾的证据不能报 absent', async () => {
  const name = 'legacy_shell_0.indexeddb.leveldb'
  for (const patch of [
    { idbDirs: undefined }, { idbDirs: {} }, { idbDirs: [null] }, { idbDirs: [{ name }] },
    ...[-1, 0.5, '0', NaN, Infinity].map(leveldbFiles => ({ idbDirs: [{ name, leveldbFiles }] })),
    { truncated: true }, { inspected: 'false' }, { exists: false, isDirectory: true },
  ]) {
    const raw = nativeEvidence()
    Object.assign(raw.locations[0], patch)
    let reads = 0
    const access = wiring.createLegacyIdbReadOnlyAccessFromNative({ native: { evidence: async () => raw },
      expected: EXPECTED, exchange: async () => { reads++; return snapshotMessages() }, timeout: neverTimeout() })
    assert.equal((await access.read()).state, 'unknown', JSON.stringify(patch))
    assert.equal(reads, 0)
  }
  const raw = nativeEvidence()
  raw.locations.push(null)
  const malformed = wiring.createLegacyIdbReadOnlyAccessFromNative({ native: { evidence: async () => raw },
    expected: EXPECTED, exchange: null, timeout: neverTimeout() })
  assert.equal((await malformed.read()).state, 'unknown', '坏布局不能静默丢弃')
})

test('F7. 无有效首装时间、目录晚于升级或只有安装时刻相等，都不是目录继承证据', async () => {
  for (const [firstInstallTimeMs, lastUpdateTimeMs, appWebviewLastModifiedMs] of [
    [0, 3000, 2500], [-1, 3000, 2500], [2000, 3000, 0], [2000, 3000, 3500], [2000, 2000, 2000],
    [2000, 1500, 1000], [1000, 3000, 3000], [2000.5, 3000, 2500],
  ]) {
    const raw = nativeEvidence({ firstInstallTimeMs, lastUpdateTimeMs, appWebviewLastModifiedMs })
    const evidence = await wiring.readLegacyNativeEvidence({ evidence: async () => raw }, EXPECTED)
    assert.equal(evidence.identity.dataDirInheritedFromEarlierInstall, false,
      JSON.stringify({ firstInstallTimeMs, lastUpdateTimeMs, appWebviewLastModifiedMs }))
  }
})

test('F8. 只有原生证明全新安装且各布局都不存在才允许无 mtime 的 absent', async () => {
  for (const mode of ['fresh', 'update', 'unverified-scan', 'missing-layout', 'truncated', 'empty-dir', 'cert', 'bad-time']) {
    const raw = nativeEvidence({ reportsScanLimits: true, appWebviewExists: false, firstInstallTimeMs: 1000,
      lastUpdateTimeMs: 1000, appWebviewLastModifiedMs: 0 })
    for (const layout of raw.locations) Object.assign(layout, { exists: false, isDirectory: false, readable: false })
    if (mode === 'update') raw.lastUpdateTimeMs++
    if (mode === 'unverified-scan') delete raw.reportsScanLimits
    if (mode === 'missing-layout') raw.locations.pop()
    if (mode === 'truncated') raw.locations[2].inspected = false
    if (mode === 'empty-dir') Object.assign(raw.locations[0], { exists: true, isDirectory: true, readable: true })
    if (mode === 'cert') raw.certSha256 = 'b'.repeat(64)
    if (mode === 'bad-time') raw.lastUpdateTimeMs = raw.firstInstallTimeMs = 0
    let reads = 0
    const access = wiring.createLegacyIdbReadOnlyAccessFromNative({ native: { evidence: async () => raw }, expected: EXPECTED,
      exchange: async () => { reads++; return snapshotMessages() }, timeout: neverTimeout() })
    assert.equal((await access.read()).state, mode === 'fresh' ? 'absent' : 'unknown', mode)
    assert.equal(reads, 0, mode)
  }
})

test('F9. 旧原生恰好达到静默限额不可判 absent；新原生显式保证溢出上报', async () => {
  for (const reportsScanLimits of [undefined, true]) {
    for (const field of ['entries', 'siblings']) {
      const raw = nativeEvidence({ reportsScanLimits })
      if (field === 'entries') raw.locations[0].idbDirs = Array.from({ length: 32 }, (_, i) => ({
        name: `https_other${i}_0.indexeddb.leveldb`, leveldbFiles: 1,
      }))
      else raw.locations.push(...Array(15).fill(raw.locations[2]))
      const access = wiring.createLegacyIdbReadOnlyAccessFromNative({ native: { evidence: async () => raw },
        expected: EXPECTED, exchange: null, timeout: neverTimeout() })
      assert.equal((await access.read()).state, reportsScanLimits ? 'absent' : 'unknown', field)
    }
  }
})

/* ── G. 原生侧静态只读 + 布局 id 对齐 ─────────────────────────────────────── */

const KOTLIN_EVIDENCE = 'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LegacyIdbEvidence.kt'
const KOTLIN_MODULE = 'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/JingluoNativeModule.kt'

test('G1. 证据采集 Kotlin 里没有任何写操作（只读纪律的负向对照）', () => {
  // 先剥掉注释再扫：这段纪律本身要在注释里写出「不许 FileOutputStream」这几个字，
  // 不剥注释的话扫描命中的是说明文字，而不是代码（假红）。
  const source = readRepoFile(KOTLIN_EVIDENCE)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
  const writePatterns = [
    /FileOutputStream/,
    /createNewFile/,
    /\.mkdir/,
    /\.delete\(/,
    /deleteRecursively/,
    /FileWriter/,
    /RandomAccessFile/,
    /writeText|appendText/,
    /setLastModified/,
    /setWritable/,
    /renameTo/,
    /openOrCreate/,
  ]
  for (const pattern of writePatterns) {
    assert.equal(pattern.test(source), false, `LegacyIdbEvidence.kt 里不许出现写操作：${pattern}`)
  }
  // 正向对照（证明上面那个扫描真的在读这个文件，而不是空文件通过）
  assert.match(source, /fun collect\(/)
  assert.match(source, /dataDir/)
})

test('G2. 已知布局 id 在 TS 与 Kotlin 两侧逐字一致，且模块里真的有 legacyIdbEvidence()', () => {
  const kotlin = readRepoFile(KOTLIN_EVIDENCE)
  for (const locationId of core.LEGACY_IDB_KNOWN_LOCATION_IDS) {
    const kotlinConstant = locationId.replace(/-/g, '_').toUpperCase()
    assert.match(
      kotlin,
      new RegExp(`LOCATION_${kotlinConstant} = "${locationId}"`),
      `Kotlin 侧必须逐字声明 ${locationId}`,
    )
  }
  const moduleSource = readRepoFile(KOTLIN_MODULE)
  assert.match(moduleSource, /AsyncFunction\("legacyIdbEvidence"\)/)
  assert.match(moduleSource, /LegacyIdbEvidence\.collect\(/)

  // TS 侧句柄加载器只认原生真有的方法（名字对不上 = 永远拿不到证据，且是静默失败）
  const handlesSource = readRepoFile('apps/mobile/modules/jingluo-native/src/JingluoNativeHandles.ts')
  assert.match(handlesSource, /legacyIdbEvidence/)
})

test('G4. Kotlin 静态：第 33 个目录或第 9 个兄弟均上报未检查，只有 ENOENT 表示缺失', () => {
  const source = readRepoFile(KOTLIN_EVIDENCE)
  assert.match(source, /MAX_ENTRIES_PER_LOCATION = 32\b/)
  assert.match(source, /if \(children.size > MAX_ENTRIES_PER_LOCATION\) return uninspected\(locationId, "entry-limit"\)/)
  assert.match(source, /MAX_SIBLING_DIRS = 8\b/)
  assert.match(source, /if \(siblingCount == MAX_SIBLING_DIRS\) \{\s*locations \+= uninspected\(LOCATION_APP_WEBVIEW_PROCESS_SUFFIXED, "sibling-limit"\)\s*break/)
  assert.match(source, /if \(error.errno != OsConstants.ENOENT\) return uninspected\(locationId, "stat-failed"\)/)
  assert.match(source, /"inspected" to false/)
})

test('G3. 新增文件里没有写死的主机 / IP（check:endpoints / check:ip 的口径）', () => {
  const files = [
    'apps/mobile/src/shell/adapters/legacyIdbReadOnly.ts',
    'apps/mobile/src/shell/adapters/legacyIdbReadOnlyWiring.ts',
    KOTLIN_EVIDENCE,
  ]
  for (const file of files) {
    const source = readRepoFile(file)
    assert.equal(/https?:\/\//.test(source), false, `${file} 不许出现 http(s) 字面地址`)
    assert.equal(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/.test(source), false, `${file} 不许出现点分十进制地址`)
  }
})
