// [layer: unit | 依赖: node:sqlite（真库）+ 内容寻址仓替身 | 耗时: <10s]
//
// F 工作包：**读回校验提速，但不降低校验强度**。
//
// `readBack.ts` 现在按批读会话、按可证明的物理身份去重原件摘要。提速的部分必须能被证明
// 「没少查」，所以这里全部写成对抗性用例 —— 每一条都先造坏数据，再看它有没有照样被拒：
//
//   [1] 同内容不同 id（内容寻址仓里是同一个对象文件）⇒ 只真校验一次，两份登记都通过；
//   [2] 同一物理对象、两条期望不同 ⇒ 复用的是**观察值**不是结论：错的那条照样失败；
//   [3] 对象文件被换掉（登记摘要是工整的）⇒ 一次校验就抓到，两条都失败；
//   [4] 老路径（字节躺在各自行里）：登记摘要相同也**不许**跨 id 复用 ⇒ 被换掉的那份照样失败；
//   [5] 同摘要但登记长度不同 ⇒ 分开校验（长度进 key），长度不符那条照样失败；
//   [6] 同一 id 被列两次 ⇒ 只读一次（定义上同一对象）；
//   [7] 真库：打乱消息顺序 ⇒ `readback-message-content` 失败（复用开着也一样）；
//   [8] 真库：原件字节被换 + 真物理身份解析器 ⇒ `readback-original-sha256` 失败，且一条都没被复用；
//   [9] 真库：制造悬空附件引用（删 `attachment_meta` 行）⇒ 判失败、指名会话、**不抛**、其余项照跑；
//  [10] 并发有上限（不因为提速把内存/连接压爆）、结果与并发度无关（1 vs 16 逐字相同）；
//  [11] 观测回调抛错不影响报告；源码不用 `console`（观测只走回调）。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createNativeEnv } from '../helpers/native-migration-env.mjs'

installTsResolve()

const READBACK_SRC = 'packages/infrastructure/src/migration/bridge/readBack.ts'
const REUSE_SRC = 'packages/infrastructure/src/migration/bridge/verificationReuse.ts'

const readBackModule = await loadTsModule(READBACK_SRC)
const reuseModule = await loadTsModule(REUSE_SRC)

const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')
const bytesOf = (text) => new TextEncoder().encode(text)
const checksum = { sha256: async (bytes) => sha256Hex(bytes) }

const originalCheckOf = (report) => report.checks.find((check) => check.id === 'readback-original-sha256')

/**
 * 内容寻址仓 + `file_objects` 行的替身（口径照 `readFileObjectBytes` / `loadDiskFileDigest` 写）：
 *
 *  · `addressBy: 'content-store'` 的行：`storage_path` 非空 ⇒ 读路径**按 sha256** 取对象文件；
 *  · `addressBy: 'legacy-bytes'` 的行：字节就躺在这一行自己的 `bytes` 里，谁也证明不了它跟别行同源。
 */
const contentAddressedEnv = ({ rows, objects }) => {
  const calls = { digest: 0, bytes: 0 }
  const port = {
    loadSession: async () => undefined,
    loadFileDigest: async (id) => {
      calls.digest += 1
      const row = rows.get(id)
      if (row === undefined || row.addressBy !== 'content-store') {
        return undefined
      }
      const bytes = objects.get(row.sha256)
      if (bytes === undefined) {
        throw new Error(`对象 ${row.sha256} 在仓里不存在`)
      }
      if (bytes.byteLength !== row.byteLength) {
        throw new Error(`对象长度 ${bytes.byteLength} ≠ 登记 ${row.byteLength}`)
      }
      if (sha256Hex(bytes) !== row.sha256) {
        throw new Error(`对象内容与登记摘要 ${row.sha256.slice(0, 12)}… 不符`)
      }
      return { sha256: row.sha256, byteLength: row.byteLength }
    },
    loadFileBytes: async (id) => {
      calls.bytes += 1
      const row = rows.get(id)
      if (row === undefined) {
        return undefined
      }
      if (row.addressBy === 'legacy-bytes') {
        return row.bytes === undefined ? undefined : Uint8Array.from(row.bytes)
      }
      const bytes = objects.get(row.sha256)
      return bytes === undefined ? undefined : Uint8Array.from(bytes)
    },
  }
  const physicalObjectOf = async (ids) => {
    const out = new Map()
    for (const id of ids) {
      const row = rows.get(id)
      if (row === undefined) {
        continue
      }
      out.set(id, {
        sha256: row.sha256,
        byteLength: row.byteLength,
        addressBy: row.addressBy,
        ...(row.storagePath === undefined ? {} : { storagePath: row.storagePath }),
      })
    }
    return out
  }
  return { port, calls, physicalObjectOf }
}

const contentRow = (bytes, sha = sha256Hex(bytes)) => ({
  sha256: sha,
  byteLength: bytes.byteLength,
  addressBy: 'content-store',
  storagePath: `objects/${sha}`,
})

/** 迁移一次，再按 staging 里实际写下的那些行组成「期望」（与 w17-lane-c 同一口径）。 */
const migratedEnv = async () => {
  const env = await createNativeEnv()
  const outcome = await env.modules.nativeRuntime.migrateLegacySourceToMain(await env.createRuntime())
  assert.equal(outcome.status, 'migrated', JSON.stringify(outcome))
  return {
    env,
    expected: {
      sessions: env.staging.rowsOf('sessions'),
      originals: env.staging.rowsOf('attachments').map((row) => ({ id: row.id, sha256: row.sha256, bytes: row.bytes })),
    },
  }
}

// 真库用例一律用**助手已经装好的那个模块实例**（与迁移运行时同一份），
// 免得两处各 load 一次、类对象对不上还看不出差别。
const verify = (env, expected, reuse) =>
  env.modules.readBack.verifyTargetReadBack({
    readBack: env.readBack,
    checksum: env.checksum,
    expected,
    ...(reuse === undefined ? {} : { reuse }),
  })

test('[1] 同内容不同 id：同一物理对象只真校验一次，两份登记都通过', async () => {
  const bytes = bytesOf('同一张图，被两条消息各挂一次')
  const sha = sha256Hex(bytes)
  const rows = new Map([
    ['a1', contentRow(bytes, sha)],
    ['a2', contentRow(bytes, sha)],
  ])
  const objects = new Map([[sha, bytes]])
  const { port, calls, physicalObjectOf } = contentAddressedEnv({ rows, objects })
  const metrics = []
  const report = await readBackModule.verifyTargetReadBack({
    readBack: port,
    checksum,
    expected: {
      sessions: [],
      originals: [
        { id: 'a1', sha256: sha, bytes: bytes.byteLength },
        { id: 'a2', sha256: sha, bytes: bytes.byteLength },
      ],
    },
    reuse: { physicalObjectOf, onMetrics: (entry) => metrics.push(entry) },
  })

  assert.equal(report.ok, true, JSON.stringify(report))
  const check = originalCheckOf(report)
  assert.equal(check.ok, true)
  assert.match(check.detail, /2 份/)
  assert.match(check.detail, /1 份被证明与其它登记项是同一物理对象，只校验一次/)
  assert.equal(calls.digest, 1, '同一物理对象必须只真校验一次（这才是提速的来源）')
  assert.equal(calls.bytes, 0, '有摘要端时不该退回去搬整份字节')

  const latest = metrics.at(-1)
  assert.equal(latest.originals.expected, 2)
  assert.equal(latest.originals.distinctObjects, 1)
  assert.equal(latest.originals.verified, 1)
  assert.equal(latest.originals.reused, 1)
  assert.equal(latest.originals.unreadable, 0)
  assert.ok(Number.isFinite(latest.elapsedMs), '耗时必须是数')
})

test('[2] 同一物理对象、两条期望不同：复用的是观察值，错的那条照样失败', async () => {
  const bytes = bytesOf('真正躺在仓里的那份')
  const sha = sha256Hex(bytes)
  const otherSha = sha256Hex(bytesOf('旧库账目里写的另一份（这次迁移丢了）'))
  const rows = new Map([
    ['a1', contentRow(bytes, sha)],
    ['a2', contentRow(bytes, sha)],
  ])
  const { port, calls, physicalObjectOf } = contentAddressedEnv({ rows, objects: new Map([[sha, bytes]]) })
  const report = await readBackModule.verifyTargetReadBack({
    readBack: port,
    checksum,
    expected: {
      sessions: [],
      originals: [
        { id: 'a1', sha256: sha, bytes: bytes.byteLength },
        { id: 'a2', sha256: otherSha, bytes: bytes.byteLength },
      ],
    },
    reuse: { physicalObjectOf },
  })

  assert.equal(report.ok, false, '有一条期望对不上 ⇒ 必须整体失败')
  const check = originalCheckOf(report)
  assert.equal(check.ok, false)
  assert.match(check.detail, /a2/, `必须指名对不上的那条：${check.detail}`)
  assert.doesNotMatch(check.detail, /a1（/, `期望对得上的那条不许被牵连：${check.detail}`)
  assert.equal(calls.digest, 1, '复用的是那个对象的观察值，不是「两条都通过」这个结论')
})

test('[3] 对象文件被换掉（登记摘要依旧工整）：一次校验就抓到，两条都失败', async () => {
  const registered = bytesOf('原件')
  const sha = sha256Hex(registered)
  const tampered = Uint8Array.from(registered)
  tampered[0] = tampered[0] ^ 0xff
  assert.equal(tampered.byteLength, registered.byteLength, '长度一样，只能靠摘要抓')
  assert.notEqual(sha256Hex(tampered), sha, '内容确实变了')
  const rows = new Map([
    ['a1', contentRow(registered, sha)],
    ['a2', contentRow(registered, sha)],
  ])
  const { port, calls, physicalObjectOf } = contentAddressedEnv({ rows, objects: new Map([[sha, tampered]]) })
  const report = await readBackModule.verifyTargetReadBack({
    readBack: port,
    checksum,
    expected: {
      sessions: [],
      originals: [
        { id: 'a1', sha256: sha, bytes: registered.byteLength },
        { id: 'a2', sha256: sha, bytes: registered.byteLength },
      ],
    },
    reuse: { physicalObjectOf },
  })

  assert.equal(report.ok, false)
  const check = originalCheckOf(report)
  assert.equal(check.ok, false)
  assert.match(check.detail, /a1/)
  assert.match(check.detail, /a2/)
  assert.equal(calls.digest, 1, '坏对象也要在第一次校验时被抓到')
})

test('[4] 老路径（字节在各自行里）：登记摘要相同也不许跨 id 复用，被换掉的那份照样失败', async () => {
  const bytes = bytesOf('旧路径的原件')
  const sha = sha256Hex(bytes)
  const tampered = bytesOf('旧路径里被换掉的那份')
  const rows = new Map([
    ['a1', { sha256: sha, byteLength: bytes.byteLength, addressBy: 'legacy-bytes', bytes }],
    ['a2', { sha256: sha, byteLength: bytes.byteLength, addressBy: 'legacy-bytes', bytes: tampered }],
  ])
  const { port, calls, physicalObjectOf } = contentAddressedEnv({ rows, objects: new Map() })
  const report = await readBackModule.verifyTargetReadBack({
    readBack: port,
    checksum,
    expected: {
      sessions: [],
      originals: [
        { id: 'a1', sha256: sha, bytes: bytes.byteLength },
        { id: 'a2', sha256: sha, bytes: bytes.byteLength },
      ],
    },
    reuse: { physicalObjectOf },
  })

  assert.equal(report.ok, false, '登记摘要相同不等于字节相同：必须逐条真读')
  const check = originalCheckOf(report)
  assert.equal(check.ok, false)
  assert.match(check.detail, /a2/)
  assert.doesNotMatch(check.detail, /a1（/, `好的那条不许被牵连：${check.detail}`)
  assert.equal(calls.bytes, 2, '老路径两条都要真读字节，一次都不许省')
})

test('[5] 同摘要但登记长度不同：分开校验（长度进 key），长度不符那条照样失败', async () => {
  const bytes = bytesOf('原件')
  const sha = sha256Hex(bytes)
  const rows = new Map([
    ['a1', contentRow(bytes, sha)],
    ['a2', { ...contentRow(bytes, sha), byteLength: bytes.byteLength + 1 }],
  ])
  const { port, calls, physicalObjectOf } = contentAddressedEnv({ rows, objects: new Map([[sha, bytes]]) })
  const report = await readBackModule.verifyTargetReadBack({
    readBack: port,
    checksum,
    expected: {
      sessions: [],
      originals: [
        { id: 'a1', sha256: sha, bytes: bytes.byteLength },
        { id: 'a2', sha256: sha, bytes: bytes.byteLength + 1 },
      ],
    },
    reuse: { physicalObjectOf },
  })

  assert.equal(report.ok, false)
  assert.match(originalCheckOf(report).detail, /a2/)
  assert.equal(calls.digest, 2, '登记长度不同 ⇒ 不是同一个可复用的对象（长度不符必须单独暴露）')
})

test('[6] 同一 id 被列两次：只读一次（定义上的同一对象）', async () => {
  const bytes = bytesOf('一份原件')
  const sha = sha256Hex(bytes)
  const rows = new Map([['a1', contentRow(bytes, sha)]])
  const { port, calls, physicalObjectOf } = contentAddressedEnv({ rows, objects: new Map([[sha, bytes]]) })
  const metrics = []
  const report = await readBackModule.verifyTargetReadBack({
    readBack: port,
    checksum,
    expected: {
      sessions: [],
      originals: [
        { id: 'a1', sha256: sha, bytes: bytes.byteLength },
        { id: 'a1', sha256: sha, bytes: bytes.byteLength },
      ],
    },
    reuse: { physicalObjectOf, onMetrics: (entry) => metrics.push(entry) },
  })

  assert.equal(report.ok, true, JSON.stringify(report))
  assert.equal(calls.digest, 1)
  assert.equal(metrics.at(-1).originals.reused, 1)
})

test('[7] 真库：打乱消息顺序 ⇒ 消息内容失败（复用开着也一样）', async () => {
  const { env, expected } = await migratedEnv()
  const baseline = await verify(env, expected, { concurrency: 4 })
  assert.equal(baseline.ok, true, JSON.stringify(baseline.checks))
  assert.deepEqual(
    baseline.checks.map((check) => check.id),
    [
      'readback-session-present',
      'readback-session-envelope',
      'readback-message-content',
      'readback-branch',
      'readback-attachment-refs',
      'readback-original-sha256',
      'readback-session-summaries',
    ],
    '7 项 check 的 id 与顺序不许变',
  )

  const rows = await (await env.driver.prepare('SELECT id, ordinal FROM messages ORDER BY ordinal')).all()
  assert.equal(rows.length, 2)
  const swap = await env.driver.prepare('UPDATE messages SET ordinal = ? WHERE id = ?')
  await swap.run([999, rows[0].id])
  await swap.run([rows[0].ordinal, rows[1].id])
  await swap.run([rows[1].ordinal, rows[0].id])

  const report = await verify(env, expected, {
    concurrency: 4,
    physicalObjectOf: reuseModule.createFileObjectIdentityResolver(env.driver),
  })
  assert.equal(report.ok, false)
  assert.equal(report.checks.find((check) => check.id === 'readback-message-content').ok, false)
  assert.equal(originalCheckOf(report).ok, true, '只有顺序坏了，原件不该被牵连')
})

test('[8] 真库：原件字节被换 + 真物理身份解析器 ⇒ 原件失败，一条都没被复用', async () => {
  const { env, expected } = await migratedEnv()
  const columns = await (await env.driver.prepare('PRAGMA table_info(file_objects)')).all()
  const tampered = new Uint8Array([4, 5, 7])
  if (columns.some((column) => column.name === 'bytes')) {
    await (await env.driver.prepare('UPDATE file_objects SET bytes = ? WHERE attachment_id = ?')).run([tampered, 'att1'])
  } else {
    await (await env.driver.prepare('UPDATE file_objects SET byte_length = ? WHERE attachment_id = ?')).run([
      tampered.byteLength + 1,
      'att1',
    ])
  }

  // 真解析器：一条批量查询 `file_objects`（老路径的行 storage_path 为空 ⇒ 给不出「同一对象」的证明）
  const physicalObjectOf = reuseModule.createFileObjectIdentityResolver(env.driver)
  const metrics = []
  const report = await verify(env, expected, { physicalObjectOf, concurrency: 2, onMetrics: (entry) => metrics.push(entry) })

  assert.equal(report.ok, false)
  const check = originalCheckOf(report)
  assert.equal(check.ok, false)
  assert.match(check.detail, /att1/)
  const latest = metrics.at(-1)
  assert.equal(latest.originals.reused, 0, '老路径给不出「同一物理对象」的证明 ⇒ 一条都不许复用')
  assert.equal(latest.originals.verified, expected.originals.length, '每条都要真校验一次')
})

test('[9] 真库：悬空附件引用 ⇒ 判失败、指名会话、不抛，其它项照跑', async () => {
  const { env, expected } = await migratedEnv()
  // 造「引用还在、元数据没了」：外键会挡住这条 DELETE（那正是它在生产里的作用），
  // 这里显式关掉外键只为造坏数据 —— 校验必须能抓住这种「库里已经不自洽」的状态。
  await env.driver.exec('PRAGMA foreign_keys = OFF')
  await (await env.driver.prepare('DELETE FROM attachment_meta WHERE id = ?')).run(['att1'])
  await env.driver.exec('PRAGMA foreign_keys = ON')
  const refs = await (await env.driver.prepare('SELECT attachment_id FROM message_attachments WHERE attachment_id = ?')).all([
    'att1',
  ])
  assert.ok(refs.length >= 1, '前提：引用行还在（这才是悬空引用，而不是「没挂过这个附件」')

  const report = await verify(env, expected, { concurrency: 4 })
  assert.ok(Array.isArray(report.checks), '悬空引用不许把整份报告带走（不许抛）')
  assert.equal(report.checks.length, 7)
  assert.equal(report.ok, false)
  const present = report.checks.find((check) => check.id === 'readback-session-present')
  assert.equal(present.ok, false)
  assert.match(present.detail, /s1/, `必须指名读不出来的会话：${present.detail}`)
  assert.match(present.detail, /att1/, `必须说明是哪个附件让 hydrate 炸了：${present.detail}`)
  // 其它项照跑：字节还在的那份原件仍是好的，报告要能一次说清坏了几处
  assert.equal(originalCheckOf(report).ok, true)
  assert.equal(report.checks.find((check) => check.id === 'readback-session-summaries').ok, true)
})

test('[10] 并发有上限、且结果与并发度无关（1 vs 16 逐字相同）', async () => {
  const { env, expected } = await migratedEnv()
  const serial = await verify(env, expected, { concurrency: 1 })
  const parallel = await verify(env, expected, { concurrency: 16 })
  assert.deepEqual(parallel, serial, '并发只改「怎么等」，不许改报告内容')

  let inFlight = 0
  let maxInFlight = 0
  const sessionOf = (id) => ({
    id,
    title: `标题 ${id}`,
    createdAt: 1,
    updatedAt: 2,
    branchOf: null,
    messages: [{ id: `${id}-m`, role: 'user', content: 'hi', files: [{ id: 'f1' }], parentId: null, selectedChildId: null }],
  })
  const ids = Array.from({ length: 12 }, (_, index) => `s${index}`)
  const expectedSessions = ids.map(sessionOf)
  const port = {
    loadSession: async (id) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      // 让出一次微任务：**不靠 sleep**，只证明「同时在飞的调用数 ≤ 上限」。
      await Promise.resolve()
      inFlight -= 1
      return sessionOf(id)
    },
    loadFileBytes: async () => undefined,
  }
  const metrics = []
  const report = await readBackModule.verifyTargetReadBack({
    readBack: port,
    checksum,
    expected: { sessions: expectedSessions },
    reuse: { concurrency: 3, onMetrics: (entry) => metrics.push(entry) },
  })
  assert.equal(report.ok, true, JSON.stringify(report))
  assert.ok(maxInFlight <= 3, `并发上限必须生效：实测同时在飞 ${maxInFlight}`)
  assert.ok(maxInFlight >= 2, `并发要真的用上（否则等于没提速）：实测 ${maxInFlight}`)
  assert.equal(metrics.at(-1).sessions.distinctReads, 12)
  assert.equal(metrics.at(-1).concurrency, 3)

  // 同一 id 被列两次只读一次
  const dupMetrics = []
  const dupReport = await readBackModule.verifyTargetReadBack({
    readBack: port,
    checksum,
    expected: { sessions: [sessionOf('x'), sessionOf('x')] },
    reuse: { concurrency: 4, onMetrics: (entry) => dupMetrics.push(entry) },
  })
  assert.equal(dupReport.ok, true)
  assert.equal(dupMetrics.at(-1).sessions.distinctReads, 1)
  assert.equal(dupMetrics.at(-1).sessions.loaded, 2)
})

test('[11] 观测回调抛错不影响报告；源码不用 console', async () => {
  const { env, expected } = await migratedEnv()
  const report = await verify(env, expected, {
    onMetrics: () => {
      throw new Error('显示层炸了不该影响校验结果')
    },
  })
  assert.equal(report.ok, true, JSON.stringify(report.checks))

  for (const file of [READBACK_SRC, REUSE_SRC]) {
    const text = readFileSync(file, 'utf8')
    assert.equal(/console\.(log|warn|error|info|debug)/.test(text), false, `${file} 不许用 console（观测走回调）`)
    assert.equal(/eslint-disable|@ts-ignore/.test(text), false, `${file} 不许靠禁用规则过 lint`)
  }
})
test('[12] 规模口径可复现：250 条期望（200 条会话）只读 200 次；200 份原件（60 个物理对象）只真校验 60 次', async () => {
  // 这条不是「更快的证据」，而是**省了多少活儿的口径**：把「200 会话 / 200 原件、其中 60 个物理对象」
  // 这一组数字钉在用例里，改完随时能用 `--only readback` 复现，不必依赖基准脚本。
  const DISTINCT_SESSIONS = 200
  const DUPLICATED_SESSIONS = 50
  const ORIGINALS = 200
  const DISTINCT_OBJECTS = 60

  const sessionOf = (index) => ({
    id: `s${index}`,
    title: `会话 ${index}`,
    createdAt: index,
    updatedAt: index + 1,
    branchOf: null,
    messages: [
      { id: `m${index}`, role: 'user', content: `内容 ${index}`, parentId: null, selectedChildId: null, files: [{ id: 'f1' }] },
    ],
  })
  const sessionCalls = { count: 0 }
  const objectOf = (index) => bytesOf(`obj-${index % DISTINCT_OBJECTS}`)
  const rows = new Map()
  for (let index = 0; index < ORIGINALS; index += 1) {
    rows.set(`a${index}`, contentRow(objectOf(index)))
  }
  const objects = new Map([...new Set([...rows.values()].map((row) => row.sha256))].map((sha) => [sha, null]))
  for (const [id, row] of rows) {
    objects.set(row.sha256, Uint8Array.from(objectOf(Number(id.slice(1)))))
  }
  const { port, calls, physicalObjectOf } = contentAddressedEnv({ rows, objects })
  port.loadSession = async (id) => {
    sessionCalls.count += 1
    return sessionOf(Number(id.slice(1)))
  }

  const expectedSessions = Array.from({ length: DISTINCT_SESSIONS }, (_, index) => sessionOf(index))
  for (let index = 0; index < DUPLICATED_SESSIONS; index += 1) {
    expectedSessions.push(sessionOf(index))
  }
  const expectedOriginals = Array.from({ length: ORIGINALS }, (_, index) => ({
    id: `a${index}`,
    sha256: sha256Hex(objectOf(index)),
    bytes: objectOf(index).byteLength,
  }))

  const metrics = []
  const report = await readBackModule.verifyTargetReadBack({
    readBack: port,
    checksum,
    expected: { sessions: expectedSessions, originals: expectedOriginals },
    reuse: { physicalObjectOf, onMetrics: (entry) => metrics.push(entry) },
  })

  assert.equal(report.ok, true, JSON.stringify(report.checks))
  assert.equal(report.checks.length, 7)
  // ① 批量读取：250 条期望项、200 个不同 id ⇒ 只发 200 次 loadSession。
  assert.equal(sessionCalls.count, DISTINCT_SESSIONS, '同 id 不许重复读')
  // ② 重复摘要消除：200 份原件、60 个物理对象 ⇒ 只 60 次真内容校验。
  assert.equal(calls.digest, DISTINCT_OBJECTS, '同一物理对象只许真校验一次')
  assert.equal(calls.bytes, 0)

  const latest = metrics.at(-1)
  assert.deepEqual(latest.sessions, {
    expected: DISTINCT_SESSIONS + DUPLICATED_SESSIONS,
    loaded: DISTINCT_SESSIONS + DUPLICATED_SESSIONS,
    distinctReads: DISTINCT_SESSIONS,
    readErrors: 0,
  })
  assert.deepEqual(latest.originals, {
    expected: ORIGINALS,
    distinctObjects: DISTINCT_OBJECTS,
    verified: DISTINCT_OBJECTS,
    reused: ORIGINALS - DISTINCT_OBJECTS,
    unreadable: 0,
  })
  assert.match(originalCheckOf(report).detail, /200 份/)
  assert.match(originalCheckOf(report).detail, /其中 140 份被证明与其它登记项是同一物理对象/)
})
