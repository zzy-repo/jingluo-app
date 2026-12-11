// [layer: integration] 读回段的「同一物理对象只真校验一次」在**真库真解析器**上成立，且少不掉的反向对照也在。
//
// 为什么非要有这一条：`verificationReuse.ts` 的解析器一度只有单测自己在调（手写端口替身），
// 那样「复用」在真机上走不走得到完全没人管。单测证明「解析器好用」，这一条证明
// 「它对着**生产入口真写出来的库**也成立，而且不该复用时一次都不复用」。
//
// ## 为什么不去数 SQL
//
// 一开始想数解析器那条 `SELECT … FROM file_objects WHERE attachment_id IN (?, ?, …)`。
// 做不到：探测段（`sqliteBatching.ts:148`）发的 SQL **逐字相同**（`inPlaceholders` 也是一个 `'?'`
// 拼一个），文本分不开；语句序号又不可靠（有预编译缓存）。实测过：把 `manualBackupMerge.ts` 的
// `reuse` 去掉，那种「数 SQL」的断言照样绿 —— 它是个摆设，所以没有采用。
//
// ## 判据一：数 `ContentAddressedStorePort.verifyObject`
//
// 「同一物理对象只真校验一次」在外部唯一可观测的结果，是读回段对**内容仓**的回读校验次数
// 按物理对象数收敛，而不是按登记条数。同一个库跑两遍：复用开着 = 1 次，不接复用 = 2 次。
//
// ## 判据二：除了原件那一项，其余 6 项判据**逐字相同**
//
// 这条防的是「顺手放宽」：复用允许改的只有「真校验了几次」，不允许改任何判据的结论或文案。
// 所以两遍的 `checks` 除 `readback-original-sha256` 外必须深度相等 —— 谁也不许借着提速
// 去松动别的检查。
//
// ## 关于状态构造（必须说清楚，别读成「离线库里就能省」）
//
// 手动备份导入（`prepareManualBackupMerge`）**不传 `stagedObjects`**，所以 `targetApply.ts:826`
// 走的仍是 `publishFileObject(bytes, undefined, undefined, …)`：字节进 `file_objects.bytes` 列、
// `storage_path` 留 NULL —— 也就是说**这条路径今天不会把原件搬进内容仓**，物理身份是
// `legacy-bytes`，一条都不可复用（这是刻意保守：字节躺在自己那一行时，「同摘要」证明不了
// 「同一份物理文件」）。真机上要走到 `content-store`，得先是「内容仓迁移之后的重导」
// （`migrateFileObjects` 把 `storage_path` 填上、`bytes` 换成 0 字节占位）。
// 本用例就是把库**推进到那个状态**再校验：用真 `putObject` 落对象、按 `migrateFileObjects`
// 的口径改两行 —— 判据本身一点没放宽。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  buildBackupSet,
  createWorkbench,
  localSession,
  sha256Hex,
  simpleSession,
} from '../perf-import/harness.mjs'
import { loadTsModule } from '../helpers/dom-env.mjs'

const stableJson = (value) => JSON.stringify(value)

/** 内存内容仓替身（口径照 `ContentAddressedStorePort`）。`verifyObject` 是「真校验一次」的唯一动作。 */
const contentStoreStub = () => {
  const objects = new Map()
  const calls = { put: 0, verify: 0, get: 0 }
  return {
    objects,
    calls,
    store: {
      putObject: async (_scopeId, source) => {
        calls.put += 1
        const content = source instanceof Uint8Array ? source : new Uint8Array(0)
        const sha256 = sha256Hex(content)
        if (!objects.has(sha256)) objects.set(sha256, Uint8Array.from(content))
        return { sha256, byteLength: content.byteLength, storagePath: `objects/${sha256}`, deduplicated: false }
      },
      getObjectBytes: async (_scopeId, sha256) => {
        calls.get += 1
        const found = objects.get(sha256)
        return found === undefined ? undefined : Uint8Array.from(found)
      },
      verifyObject: async (_scopeId, sha256, expectedBytes) => {
        calls.verify += 1
        const found = objects.get(sha256)
        if (found === undefined) return 'missing'
        if (found.byteLength !== expectedBytes) return 'size-mismatch'
        return sha256Hex(found) === sha256 ? 'ok' : 'hash-mismatch'
      },
      sweepUnreferenced: async () => ({ removed: 0, freedBytes: 0 }),
    },
  }
}

/** 两份附件、**同一份字节**：内容仓按摘要收敛 ⇒ 1 个物理对象、2 条登记行。 */
const sharedOriginalSet = (bytes) =>
  buildBackupSet({
    sessions: [
      simpleSession({ id: 'imp-1', turns: 1, image: { fileId: 'att-a', fileName: 'a.txt', bytes } }),
      simpleSession({ id: 'imp-2', turns: 1, image: { fileId: 'att-b', fileName: 'b.txt', bytes } }),
    ],
    images: [
      { path: 'chat_sessions/imp-1_files/att-a_a.txt', bytes },
      { path: 'chat_sessions/imp-2_files/att-b_b.txt', bytes },
    ],
    attachmentsMeta: [
      { id: 'att-a', localPath: 'attachment-att-a', name: 'a.txt', size: bytes.byteLength, mimeType: 'text/plain', isImage: false },
      { id: 'att-b', localPath: 'attachment-att-b', name: 'b.txt', size: bytes.byteLength, mimeType: 'text/plain', isImage: false },
    ],
    attachmentOriginals: [
      { localPath: 'attachment-att-a', bytes },
      { localPath: 'attachment-att-b', bytes },
    ],
  }).files

/** 生产入口真跑一遍（不绑内容仓，这就是它今天的真实形态）。 */
const importOnce = async (wb, files) => {
  const verified = await wb.modules.importCapability.verifyPickedLegacyBackup(files)
  const run = await wb.modules.manualMerge.prepareManualBackupMerge({
    driver: wb.driver,
    source: verified.source,
    scopeId: wb.scopeId,
    assertScope: () => {},
    checksum: wb.checksum,
    freeBytes: async () => 1e12,
    now: () => Date.now(),
  })
  return await run()
}

/** 按 `migrateFileObjects` 的口径把两行改成内容仓地址：`storage_path` 填上、`bytes` 换 0 字节占位。 */
const bindToContentStore = async (wb, stub, bytes, digest, ids) => {
  // 先把对象真放进仓里（`putObject` 是生产同一个发布口），再把行改成内容仓口径。
  await stub.store.putObject(wb.scopeId, bytes)
  assert.ok(stub.objects.has(digest), '内容仓里没有这份对象：绑定步骤自己就错了')
  for (const id of ids) {
    await (await wb.driver.prepare(
      'UPDATE file_objects SET storage_path = ?, bytes = ? WHERE attachment_id = ?',
    )).run([`objects/${digest}`, new Uint8Array(0), id])
  }
}

const readBackModules = (async () => ({
  readBack: await loadTsModule('packages/infrastructure/src/migration/bridge/readBack.ts'),
  reuse: await loadTsModule('packages/infrastructure/src/migration/bridge/verificationReuse.ts'),
  ports: await loadTsModule('packages/infrastructure/src/migration/bridge/sqliteTargetPorts.ts'),
}))()

/**
 * 在同一个库上跑一次读回校验。
 *
 * `expected.sessions` 故意给空数组：**会话那 6 项判据不是这条用例的主题**（它们由
 * `legacy-import-{rollback-and-reimport,user-edits,scope-isolation}` 覆盖）。这里要的是
 * 「原件那一项」与「其余判据两遍逐字相同」，所以只要两遍喂**同一份**期望就够。
 */
const runReadBack = async (wb, stub, { digest, byteLength, withReuse, attBSha }) => {
  const loaded = await readBackModules
  const expected = {
    sessions: [],
    originals: [
      { id: 'att-a', sha256: digest, bytes: byteLength },
      { id: 'att-b', sha256: attBSha ?? digest, bytes: byteLength },
    ],
  }
  const before = stub.calls.verify
  const report = await loaded.readBack.verifyTargetReadBack({
    readBack: loaded.ports.createSqliteTargetReadBackPort(wb.driver, {
      objects: { store: stub.store, scopeId: wb.scopeId },
    }),
    checksum: wb.checksum,
    expected,
    ...(withReuse
      ? {
          reuse: {
            concurrency: 1,
            // 生产装配点（`manualBackupMerge.ts:63`、`nativeRuntime.ts` 两处）传的就是这个函数。
            physicalObjectOf: loaded.reuse.createFileObjectIdentityResolver(wb.driver),
          },
        }
      : {}),
  })
  return { report, verified: stub.calls.verify - before }
}

test('真库 + 内容仓口径：同一物理对象只真校验一次，其余判据与不复用时逐字相同', async () => {
  const bytes = new TextEncoder().encode('shared-original-bytes')
  const digest = sha256Hex(bytes)
  const wb = await createWorkbench()
  await wb.saveLocalSession(localSession({ id: 'local-1' }))

  const merged = await importOnce(wb, sharedOriginalSet(bytes))
  assert.equal(merged.sessions.inserted, 2, `两条会话都该写入：${stableJson(merged.sessions)}`)
  assert.equal(merged.attachments.written, 2, `两条附件登记都该写入：${stableJson(merged.attachments)}`)

  // 生产路径的实际形态：字节在 `bytes` 列、`storage_path` 为 NULL（这条路径今天不进内容仓）。
  const raw = await (await wb.driver.prepare(
    'SELECT attachment_id, storage_path, length(bytes) AS n FROM file_objects ORDER BY attachment_id',
  )).all([])
  assert.equal(raw.length, 2, `该有 2 行登记：${stableJson(raw)}`)
  for (const row of raw) {
    assert.equal(row.storage_path, null, `生产导入不绑内容仓（storage_path 应为 NULL）：${stableJson(raw)}`)
    assert.ok(row.n > 0, `生产导入把真字节写进 bytes 列：${stableJson(raw)}`)
  }

  const stub = contentStoreStub()
  await bindToContentStore(wb, stub, bytes, digest, ['att-a', 'att-b'])
  assert.equal(stub.objects.size, 1, '两份字节相同 ⇒ 内容仓只该存 1 个对象')

  const shape = { digest, byteLength: bytes.byteLength }
  const off = await runReadBack(wb, stub, { ...shape, withReuse: false })
  const on = await runReadBack(wb, stub, { ...shape, withReuse: true })

  // ★ 判据一：2 条登记（同一个物理对象）→ 1 次真校验；不接复用就是 2 次。
  assert.equal(off.verified, 2, `不接复用就该真校验 2 次（实际 ${off.verified}）`)
  assert.equal(on.verified, 1, `同一物理对象应只真校验 1 次（实际 ${on.verified}）：复用没生效`)

  // ★ 判据二：除原件那一项，其余 6 项判据逐字相同 —— 提速不许顺手松动别的检查。
  const others = (report) => report.checks.filter((check) => check.id !== 'readback-original-sha256')
  assert.deepEqual(others(on.report), others(off.report), '除原件项外，判据结论与文案必须一模一样')
  assert.equal(on.report.checks.length, 7, '7 项判据一项都不许少')

  // 原件项两遍都通过，并且开着复用时报告自己说明了「只校验一次」。
  for (const { report, label } of [{ report: off.report, label: '不复用' }, { report: on.report, label: '复用' }]) {
    const original = report.checks.find((check) => check.id === 'readback-original-sha256')
    assert.equal(original.ok, true, `${label} 时原件项该通过：${stableJson(original)}`)
  }
  const onOriginal = on.report.checks.find((check) => check.id === 'readback-original-sha256')
  assert.match(onOriginal.detail, /2 份/, `原件项该说清校验了几份：${onOriginal.detail}`)
  assert.match(onOriginal.detail, /1 份被证明与其它登记项是同一物理对象/, `复用该被写进报告：${onOriginal.detail}`)
  const offOriginal = off.report.checks.find((check) => check.id === 'readback-original-sha256')
  assert.doesNotMatch(offOriginal.detail, /同一物理对象/, `不复用时不该出现复用字样：${offOriginal.detail}`)
})

test('复用不等于放宽：同一个物理对象、其中一条期望摘要写错 ⇒ 那一项照样失败', async () => {
  const bytes = new TextEncoder().encode('shared-original-bytes')
  const digest = sha256Hex(bytes)
  const wb = await createWorkbench()
  await wb.saveLocalSession(localSession({ id: 'local-1' }))
  await importOnce(wb, sharedOriginalSet(bytes))

  const stub = contentStoreStub()
  await bindToContentStore(wb, stub, bytes, digest, ['att-a', 'att-b'])

  // 两个登记的物理对象是同一个（`objects/<digest>`），但 att-b 这条**期望**写错了 ——
  // 复用的只是观察值，判等仍按各自期望，所以错的那条照样必须失败。
  const { report, verified } = await runReadBack(wb, stub, {
    digest, byteLength: bytes.byteLength, withReuse: true, attBSha: 'f'.repeat(64),
  })

  assert.equal(report.ok, false, '期望对不上必须判失败（复用的是观察值，不是结论）')
  const original = report.checks.find((check) => check.id === 'readback-original-sha256')
  assert.equal(original.ok, false)
  assert.match(original.detail, /att-b/, `失败要点名 att-b：${original.detail}`)
  assert.doesNotMatch(original.detail, /att-a/, `att-a 是对的，不许被牵连：${original.detail}`)
  // 真校验仍然只做 1 次：复用的前提是「同一个物理对象」。
  assert.equal(verified, 1, `真校验仍该只有 1 次（实际 ${verified}）`)
})
/**
 * 装配点的回归闸：**两处**生产调用点都必须把解析器交给读回校验。
 *
 * 为什么这条用源码断言而不是跑一遍：真正会被忘掉的是「传不传这个参数」，而离线 harness
 * 没有内容仓绑定，跑起来两种情况都不复用（见文件头「关于状态构造」），跑不出差别。
 * 读调用点则毫无歧义 —— 这也是这条用例被写出来的起因：
 * `verificationReuse.ts` 曾经只有单测在调，生产一处都没接。
 */
test('装配点：两处生产调用点都把 physicalObjectOf 传给读回校验', async () => {
  const { readFileSync } = await import('node:fs')
  // 去掉注释再匹配：否则一段「说明怎么接」的注释就能把这条闸糊过去。
  const { stripComments } = await import('../helpers/strip-comments.mjs')
  const root = new URL('../../', import.meta.url)
  const cases = [
    { file: 'packages/infrastructure/src/migration/bridge/manualBackupMerge.ts', label: '手动备份导入（单事务）' },
    { file: 'packages/infrastructure/src/migration/bridge/nativeRuntime.ts', label: '原生迁移运行时' },
  ]
  for (const { file, label } of cases) {
    const source = stripComments(readFileSync(new URL(file, root), 'utf8'))
    const callSites = source.match(/verifyTargetReadBack\(\{/g) ?? []
    assert.ok(callSites.length > 0, `${label}：找不到 verifyTargetReadBack 调用点（${file}）`)
    // 每个调用点后面到下一个 `})` 之前的那段必须带 reuse + physicalObjectOf。
    const bodies = source.split(/verifyTargetReadBack\(\{/).slice(1)
    for (const [index, body] of bodies.entries()) {
      const head = body.slice(0, 1200)
      // reuse 块里必须出现 `physicalObjectOf`（直接调解析器或简写变量都算）。
      assert.match(head, /reuse:\s*\{/, `${label} 第 ${index + 1} 处调用没传 reuse（${file}）：复用会静默失效`)
      assert.match(
        head,
        /reuse:\s*\{[^}]*physicalObjectOf/,
        `${label} 第 ${index + 1} 处调用没传 physicalObjectOf（${file}）：复用会静默失效`,
      )
    }
  }
})
