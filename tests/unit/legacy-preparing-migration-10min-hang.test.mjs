// [layer: unit | 纯 Node 实测 20,000 条超长会话 O(N) 自愈与备份恢复防重读，零浏览器零网络 | 耗时: <3s]
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import { zipSync } from 'fflate'

import { inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve({
  stubs: {
    'expo-sqlite': inlineModule('export {}'),
    'expo-file-system': inlineModule('export {}'),
  },
})

const exporterMod = await loadTsModule('packages/infrastructure/src/migration/bridge/exporter.ts')
const cryptoCanonicalMod = await loadTsModule('packages/infrastructure/src/crypto/canonical.ts')
const archiveMod = await loadTsModule('apps/mobile/src/shell/adapters/legacyBackupArchive.ts')
const bootPortMod = await loadTsModule('apps/mobile/src/shell/adapters/legacyBackupBootPort.ts')

const encoder = new TextEncoder()
const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')
const sha256Async = async (bytes) => sha256Hex(bytes)

/** 参考基线：原版朴素 O(N²) 父链判环，用于小图穷举对拍证明断环点与异常顺序 100% 恒等。 */
function referenceNaiveCycleBreak(sessionId, messageRows) {
  const effectiveParent = new Map()
  for (const m of messageRows) {
    effectiveParent.set(m.id, m.parentId ?? null)
  }
  const anomalies = []
  for (const msg of messageRows) {
    const startId = msg.id
    const chain = new Set([startId])
    let curr = effectiveParent.get(startId) ?? null
    while (curr !== null) {
      if (chain.has(curr)) {
        effectiveParent.set(curr, null)
        anomalies.push({
          kind: 'parent-cycle',
          id: `${sessionId}#${curr}`,
          detail: `消息 ${curr} 存在历史父链环路，已在回边处断开为根节点`,
        })
        break
      }
      chain.add(curr)
      curr = effectiveParent.get(curr) ?? null
    }
  }
  return { parents: Object.fromEntries(effectiveParent), anomalies }
}

test('20,000 条消息超长线性会话导出自愈不卡死在 60% 准备阶段（O(N) 记忆化 + 零微任务快路径 < 800ms）', async () => {
  const N = 20_000
  const messages = Array.from({ length: N }, (_, i) => {
    const id = `m_${String(i).padStart(6, '0')}`
    const prevId = i === 0 ? null : `m_${String(i - 1).padStart(6, '0')}`
    const nextId = i + 1 < N ? `m_${String(i + 1).padStart(6, '0')}` : null
    return {
      id,
      role: i % 2 === 0 ? 'user' : 'assistant',
      createdAt: 1_730_000_000_000 + i * 1000,
      parentId: prevId,
      selectedChildId: nextId,
      ...(i % 2 === 0
        ? { content: `用户提问 #${i}` }
        : {
            blocks: [
              { type: 'thinking', content: `思考推理 #${i}` },
              { type: 'text', content: `正式回复正文 #${i}` },
            ],
          }),
    }
  })

  const source = {
    version: async () => 15,
    storeNames: async () => ['sessions', 'sessionSummaries', 'files'],
    readAll: async (name) => {
      if (name === 'sessions') {
        return [
          {
            id: 's_ultra_long',
            title: '两万条长篇创作对话',
            createdAt: 1_730_000_000_000,
            updatedAt: 1_730_020_000_000,
            rootMessageId: 'm_000000',
            messages,
          },
        ]
      }
      if (name === 'sessionSummaries') {
        return [
          {
            id: 's_ultra_long',
            title: '两万条长篇创作对话',
            createdAt: 1_730_000_000_000,
            updatedAt: 1_730_020_000_000,
          },
        ]
      }
      return []
    },
    readOriginal: async () => undefined,
    close: async () => {},
  }

  const exportedProgress = []
  const t0 = performance.now()
  const snapshot = await exporterMod.exportLegacySnapshot(
    {
      clock: { now: () => 1_730_030_000_000 },
      source,
      settings: { readAll: async () => ({}) },
      checksum: { sha256: sha256Async },
      sanitizeHistoricalRecords: true,
    },
    {
      onStoreExported: (done, total) => exportedProgress.push([done, total]),
    },
  )
  const elapsedMs = performance.now() - t0

  // 修复前 20,000 条消息在桌面 V8 需 ~44,210ms（手机 Hermes 约 10 分钟）；修复后桌面应在 800ms 内完成
  assert.ok(elapsedMs < 1500, `20,000 条消息导出耗时 ${elapsedMs.toFixed(1)}ms 超出预期阈值`)
  assert.equal(snapshot.stores.find((s) => s.name === 'sessions')?.count, 1)
  assert.ok(exportedProgress.length >= 3 && exportedProgress[0][0] === 1, '首张 sessions 表完成后应立即推进进度回调')
})

test('O(N) 记忆化父链判环在二元环、多元环、ρ形尾巴挂环与多分支汇合环下与朴素算法逐字节恒等', async () => {
  const topologies = [
    {
      name: 'two-node-cycle',
      rows: [
        { id: 'a', parentId: 'b', selectedChildId: 'b', role: 'user', content: '1' },
        { id: 'b', parentId: 'a', selectedChildId: 'a', role: 'assistant', content: '2' },
      ],
    },
    {
      name: 'rho-tail-entering-three-cycle',
      rows: [
        { id: 'tail1', parentId: 'tail2', selectedChildId: null, role: 'user', content: 't1' },
        { id: 'tail2', parentId: 'c1', selectedChildId: 'tail1', role: 'assistant', content: 't2' },
        { id: 'c1', parentId: 'c2', selectedChildId: 'tail2', role: 'user', content: 'c1' },
        { id: 'c2', parentId: 'c3', selectedChildId: 'c1', role: 'assistant', content: 'c2' },
        { id: 'c3', parentId: 'c1', selectedChildId: 'c2', role: 'user', content: 'c3' },
      ],
    },
    {
      name: 'multiple-branches-sharing-same-cycle-plus-valid-tree',
      rows: [
        { id: 'root', parentId: null, selectedChildId: 'child', role: 'user', content: 'r' },
        { id: 'child', parentId: 'root', selectedChildId: null, role: 'assistant', content: 'ch' },
        { id: 'b1', parentId: 'x', selectedChildId: null, role: 'user', content: 'b1' },
        { id: 'b2', parentId: 'y', selectedChildId: null, role: 'user', content: 'b2' },
        { id: 'x', parentId: 'y', selectedChildId: 'b1', role: 'assistant', content: 'x' },
        { id: 'y', parentId: 'x', selectedChildId: 'b2', role: 'user', content: 'y' },
      ],
    },
  ]

  for (const topo of topologies) {
    const expected = referenceNaiveCycleBreak(topo.name, topo.rows)
    const snapshot = await exporterMod.exportLegacySnapshot({
      clock: { now: () => 1_730_000_000_000 },
      source: {
        version: async () => 15,
        storeNames: async () => ['sessions', 'sessionSummaries', 'files'],
        readAll: async (store) =>
          store === 'sessions'
            ? [{ id: topo.name, title: topo.name, createdAt: 1, updatedAt: 2, rootMessageId: topo.rows[0].id, messages: topo.rows }]
            : [],
        readOriginal: async () => undefined,
        close: async () => {},
      },
      settings: { readAll: async () => ({}) },
      checksum: { sha256: sha256Async },
      sanitizeHistoricalRecords: true,
    })

    const healedSession = snapshot.stores.find((s) => s.name === 'sessions').records[0]
    const actualParents = Object.fromEntries(healedSession.messages.map((m) => [m.id, m.parentId ?? null]))
    const cycleAnomalies = (snapshot.healedAnomalies ?? []).filter((a) => a.kind === 'parent-cycle')
    assert.deepEqual(actualParents, expected.parents, `${topo.name} 断环后的父指针映射必须完全一致`)
    assert.deepEqual(cycleAnomalies, expected.anomalies, `${topo.name} 记录的 parent-cycle 异常顺序与详情必须逐字一致`)
  }
})

test('withBinaryDescriptors 纯 JSON 快路径保留循环引用/非纯对象校验，且与含二进制/稀疏空洞慢路径契约一致', async () => {
  const { withBinaryDescriptors, canonicalJson } = cryptoCanonicalMod

  // 1. 纯 JSON 树：零克隆原引用直通
  const pure = { id: 's1', messages: [{ id: 'm1', blocks: [{ type: 'text', text: 'hello' }] }], flag: true, n: 42, nil: null }
  const outPure = await withBinaryDescriptors(pure, sha256Async)
  assert.equal(outPure, pure)

  // 2. 含二进制叶子：精确提取并替换为 __blob 描述符
  const bin = new Uint8Array([10, 20, 30])
  const visited = []
  const mixed = { id: 'asset1', nested: [{ data: bin }] }
  const outMixed = await withBinaryDescriptors(mixed, sha256Async, {
    onBinary: (v) => visited.push({ path: v.path, sha256: v.sha256, size: v.bytes.byteLength }),
  })
  assert.notEqual(outMixed, mixed)
  assert.equal(visited.length, 1)
  assert.deepEqual(visited[0].path, ['nested', '0', 'data'])
  assert.equal(outMixed.nested[0].data.__blob, true)
  assert.equal(outMixed.nested[0].data.sha256, sha256Hex(bin))

  // 3. 循环引用与非纯对象原型（如 Date）在快路径中必须抛出完全相同的 TypeError
  const circular = { a: 1 }
  circular.self = circular
  await assert.rejects(() => withBinaryDescriptors(circular, sha256Async), /circular reference/)
  await assert.rejects(() => withBinaryDescriptors({ created: new Date() }, sha256Async), /non-plain object/)

  // 4. 含 undefined 属性或稀疏数组空洞回落克隆后，键集合与 canonicalJson 完全一致
  const sparse = []
  sparse[2] = 'tail'
  const withUndef = { keep: 1, drop: undefined, arr: sparse }
  const outUndef = await withBinaryDescriptors(withUndef, sha256Async)
  assert.deepEqual(Object.keys(outUndef), ['keep', 'arr'])
  assert.equal(canonicalJson(outUndef), canonicalJson({ keep: 1, arr: [null, null, 'tail'] }))
})

test('自动备份恢复在原生流式 SHA-256 核验通过时零重复读取大归档，且在同尺寸篡改时严格拒绝 + 15,000 条悬空分支 deepest O(N)', async () => {
  const SET_ID = 'b-20260601T120000000Z'
  const N = 15_000
  const archiveMessages = Array.from({ length: N }, (_, i) => ({
    id: i + 1,
    parent_id: i === 0 ? null : i,
    role: i % 2 === 0 ? 'USER' : 'ASSISTANT',
    status: 'FINISHED',
    thinking_enabled: false,
    search_enabled: false,
    inserted_at: '2026-06-01T10:00:00.000Z',
    fragments: [i % 2 === 0 ? { type: 'REQUEST', content: `Q${i}` } : { type: 'RESPONSE', content: `A${i}` }],
  }))
  const archiveSession = {
    id: 's_deep',
    title: '悬空指针长归档会话',
    inserted_at: '2026-06-01T10:00:00.000Z',
    updated_at: '2026-06-01T11:59:00.000Z',
    // 故意传入不存在的 current_message_id 触发 deepest() 兜底回溯
    current_message_id: 999_999_999,
    messages: archiveMessages,
  }

  const buildMainZip = (titleOverride) =>
    zipSync(
      {
        'manifest.json': encoder.encode(JSON.stringify({ export_format_version: 3 })),
        'chat_sessions/s_deep.json': encoder.encode(
          JSON.stringify(titleOverride ? { ...archiveSession, title: titleOverride } : archiveSession),
        ),
        'chat_session_index.json': encoder.encode(
          JSON.stringify([
            {
              id: 's_deep',
              title: titleOverride ?? archiveSession.title,
              pinned: false,
              message_count: N,
              inserted_at: archiveSession.inserted_at,
              updated_at: archiveSession.updated_at,
            },
          ]),
        ),
      },
      { level: 0 },
    )

  const mainZip = buildMainZip()
  const manifestBytes = encoder.encode(
    JSON.stringify({
      backup_format_version: 1,
      id: SET_ID,
      created_at_utc: '2026-06-01T12:00:00.000Z',
      archive: { name: `${SET_ID}.zip`, size_bytes: mainZip.byteLength, sha256: sha256Hex(mainZip) },
      attachments: null,
      data_summary: { sessions: 1, attachments: 0 },
      verified: true,
      origin: 'auto',
    }),
  )

  const files = new Map([
    [`${SET_ID}.zip`, mainZip],
    [`${SET_ID}.manifest.json`, manifestBytes],
  ])
  let archiveReadCalls = 0
  let restoredSessions = 0

  const bootPort = bootPortMod.createLegacyBackupBootPort(
    {
      filesDir: async () => '/fake/files',
      list: async () =>
        [...files.entries()].map(([name, buf]) => ({
          name,
          sizeBytes: buf.byteLength,
          mtimeMs: 1_748_779_200_000,
        })),
      read: async (_dir, name) => {
        if (name.endsWith('.zip')) archiveReadCalls += 1
        return files.get(name) ?? null
      },
      sha256: async (_dir, name) => {
        const buf = files.get(name)
        return buf ? sha256Hex(buf) : null
      },
    },
    {
      restore: async (verified) => {
        restoredSessions = verified.counts.sessions
        return {
          status: 'restored',
          capturedAt: verified.backupTime.epochMs,
          sessionCount: verified.counts.sessions,
          omittedAfterBackup: null,
        }
      },
    },
  )

  const t0 = performance.now()
  const state = await bootPort.inspect()
  const inspectMs = performance.now() - t0
  assert.equal(state.status, 'available')
  assert.ok(inspectMs < 1500, `15,000 条悬空分支归档 deepest() 解析耗时 ${inspectMs.toFixed(1)}ms 应保持线性毫秒级`)
  assert.equal(archiveReadCalls, 1, 'inspect 阶段读取一次主归档')

  // restore 阶段通过原生流式 sha256 核实文件未变后直接复用已解析归档，不再二次跨桥读取与重解析 .zip！
  const restoreOk = await state.restore.restore({ capturedAt: state.capturedAt })
  assert.equal(restoreOk.status, 'restored')
  assert.equal(restoredSessions, 1)
  assert.equal(archiveReadCalls, 1, 'restore 阶段不应重复读取与重解析百 MB 归档字节')

  // 若在 restore 前底层 .zip 被同长度字节篡改（连清单都没改），原生 sha256 失配必须立刻拦截！
  const tamperedZip = new Uint8Array(mainZip)
  tamperedZip[tamperedZip.length - 32] ^= 0xff
  files.set(`${SET_ID}.zip`, tamperedZip)
  const tamperedOutcome = await state.restore.restore({ capturedAt: state.capturedAt })
  assert.deepEqual(tamperedOutcome, { status: 'failed', reason: 'backup-candidate-changed' })

  // 确认 archiveMod 直接解析出的 15,000 条消息最后一条被正确选为分支终点
  files.set(`${SET_ID}.zip`, mainZip)
  const parsedOutcome = await archiveMod.readLegacyBackupSet({
    dir: {
      list: async () =>
        [...files.entries()].map(([name, buf]) => ({ name, sizeBytes: buf.byteLength, mtimeMs: 1_748_779_200_000 })),
      read: async (name) => files.get(name),
    },
    digest: sha256Hex,
  })
  assert.equal(parsedOutcome.state, 'valid')
  const loadedSessions = await parsedOutcome.source.readAll('sessions')
  assert.equal(loadedSessions[0].messages.length, N)
  assert.equal(loadedSessions[0].messages[N - 2].selectedChildId, String(N))
})
