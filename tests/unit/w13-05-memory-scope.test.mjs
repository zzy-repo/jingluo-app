// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// W13-05 · F11 记忆按会话隔离（上游 #399 / #701）+ 删会话联动清理
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w13-05-memory-scope.test.mjs
//
// 被测对象：
//   [1] 隔离：A 会话写不进 B 会话读（跨会话读取在端口上写不出来，运行时再兜一层）
//   [2] 删会话联动：删除成功 → 该会话记忆清空、其他会话不受影响
//   [3] 容量淘汰：超限清最早写入的 N 条，并如实上报 N 与 key 列表（不静默丢）
//   [4] 单条超限：明确错误类型（entry-too-large），不是静默 null
//   [5] 删会话失败态：记忆清理失败 → 会话不删；会话删除失败 → 明确部分失败
//   [6] 存储端口适配：SQLite（注入 exec/query）与旧 IDB store 走同一套行编解码与作用域断言
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()

const memory = await loadTsModule('src/features/memory/index.ts')
const sessions = await loadTsModule('src/features/sessions/index.ts')

// ───────────────────────── 夹具：假的 SQL 执行器（按 SQL 形态应答） ─────────────────────────

const ROW_SEP = '\u001f'

const byUpdatedAt = (left, right) =>
  left.updated_at - right.updated_at ||
  (left.memory_key < right.memory_key ? -1 : left.memory_key > right.memory_key ? 1 : 0)

const makeSqlExecutor = () => {
  const rows = new Map()
  const log = []
  const rowKey = (sessionId, key) => `${sessionId}${ROW_SEP}${key}`
  const forSession = (sessionId) => [...rows.values()].filter((row) => row.session_id === sessionId)

  return {
    rows,
    log,
    async exec(sql, params = []) {
      log.push({ kind: 'exec', sql, params })
      if (sql.startsWith('DELETE FROM session_memory')) {
        for (const [key, row] of [...rows.entries()]) {
          if (row.session_id === params[0]) {
            rows.delete(key)
          }
        }
        return
      }
      if (sql.startsWith('INSERT INTO session_memory')) {
        const [session_id, memory_key, content, derived_summary, updated_at, schema_version] = params
        const row = { session_id, memory_key, content, derived_summary, updated_at, schema_version }
        rows.set(rowKey(session_id, memory_key), row)
        return
      }
      throw new Error(`未预期的 exec SQL: ${sql}`)
    },
    async query(sql, params = []) {
      log.push({ kind: 'query', sql, params })
      if (sql.includes('COUNT(*) AS n')) {
        return [{ n: forSession(params[0]).length }]
      }
      if (sql.includes('AND memory_key = ?')) {
        const row = rows.get(rowKey(params[0], params[1]))
        return row === undefined ? [] : [row]
      }
      if (sql.startsWith('SELECT ')) {
        return forSession(params[0]).sort(byUpdatedAt)
      }
      throw new Error(`未预期的 query SQL: ${sql}`)
    },
    async transaction(work) {
      log.push({ kind: 'begin' })
      const value = await work()
      log.push({ kind: 'commit' })
      return value
    },
  }
}

// ───────────────────────── 夹具：假的旧 IDB `sessionMemory` store ─────────────────────────

const makeIdbStore = () => {
  const rows = new Map()
  const log = []
  const idbKey = (sessionId, key) => `${sessionId}::${key}`
  const prefix = (sessionId) => `${sessionId}::`

  return {
    rows,
    log,
    async getAll(sessionId) {
      log.push({ kind: 'getAll', sessionId })
      return [...rows.entries()]
        .filter(([key]) => key.startsWith(prefix(sessionId)))
        .map(([, value]) => value)
    },
    async get(sessionId, key) {
      log.push({ kind: 'get', sessionId, key })
      return rows.get(idbKey(sessionId, key))
    },
    async put(row) {
      log.push({ kind: 'put' })
      rows.set(idbKey(row.session_id, row.memory_key), row)
    },
    async delete(sessionId, key) {
      log.push({ kind: 'delete', sessionId, key })
      rows.delete(idbKey(sessionId, key))
    },
    async deleteSession(sessionId) {
      log.push({ kind: 'deleteSession', sessionId })
      const victims = [...rows.keys()].filter((key) => key.startsWith(prefix(sessionId)))
      for (const key of victims) {
        rows.delete(key)
      }
      return victims.length
    },
  }
}

const makeClock = (start = 1_000) => {
  let now = start
  return {
    nowMs: () => now,
    tick: (ms = 10) => {
      now += ms
      return now
    },
  }
}

const sqlStore = () => {
  const executor = makeSqlExecutor()
  return { executor, store: memory.createScopedMemoryStore({ kind: 'sqlite', executor }) }
}

const idbStore = () => {
  const idb = makeIdbStore()
  return { idb, store: memory.createScopedMemoryStore({ kind: 'idb', store: idb }) }
}

/** 会话仓储假实现（只实现 deleteSession 联动需要的两件事，其余按端口补空） */
const makeSessionStore = (ids = []) => {
  const saved = new Map(
    ids.map((id) => [id, { id, title: id, createdAt: 1, updatedAt: 1, messages: [], rootMessageId: null }])
  )
  const calls = []
  return {
    saved,
    calls,
    loadSessionSummaries: async () => [],
    loadSession: async (id) => saved.get(id),
    saveSession: async (session) => {
      saved.set(session.id, session)
    },
    renameSession: async (id, title) => {
      const session = saved.get(id)
      if (session) {
        saved.set(id, { ...session, title })
      }
    },
    deleteSession: async (id) => {
      calls.push(`delete:${id}`)
      if (!saved.has(id)) {
        throw new Error('not found')
      }
      saved.delete(id)
    },
  }
}

const rememberInto = async (store, clock, sessionId, key, content, overrides = {}) => {
  clock.tick()
  return memory.remember(
    { store, clock },
    { sessionId, key, content, capacity: 10, maxEntryChars: 100, ...overrides }
  )
}

// ───────────────────────── [1] 会话隔离 ─────────────────────────

test('#399 记忆隔离：A 会话写入后，B 会话读不到（读全部与读单条都是空）', async () => {
  const { store } = sqlStore()
  const clock = makeClock()
  await rememberInto(store, clock, 'A', 'pref', 'A 的偏好')

  assert.deepEqual(await memory.readSession({ store, clock }, 'B'), [])
  assert.equal(await memory.readKey({ store, clock }, { sessionId: 'B', key: 'pref' }), undefined)

  const own = await memory.readSession({ store, clock }, 'A')
  assert.equal(own.length, 1)
  assert.equal(own[0].sessionId, 'A')
  assert.equal(own[0].content, 'A 的偏好')
})

test('#399 记忆隔离：往 B 的槽里写 A 的记录被拒（cross-session-entry，不是过滤掉）', async () => {
  const { store } = sqlStore()
  const clock = makeClock()
  await rememberInto(store, clock, 'A', 'pref', 'A 的偏好')

  await assert.rejects(
    () =>
      store.writeAll('B', [
        { sessionId: 'A', key: 'pref', content: '串号', derivedSummary: null, updatedAtMs: 1 },
      ]),
    (error) => {
      assert.equal(error.code, 'cross-session-entry')
      return true
    }
  )
  assert.deepEqual(await memory.readSession({ store, clock }, 'B'), [])
})

test('#399 记忆隔离：存储里混进别的会话的记录时，读取抛 cross-session-entry', async () => {
  const { idb, store } = idbStore()
  const clock = makeClock()
  // 直接往 B 的索引里塞一条 A 的记录（模拟实现串号）
  idb.rows.set('B::stray', {
    session_id: 'A',
    memory_key: 'stray',
    content: '这是 A 的记忆',
    derived_summary: null,
    updated_at: 1,
    schema_version: 1,
  })

  await assert.rejects(
    () => memory.readSession({ store, clock }, 'B'),
    (error) => {
      assert.equal(error.code, 'cross-session-entry')
      return true
    }
  )
})

test('#399 跨会话读取在端口层面不可能：没有不带会话的方法，空会话 id 直接拒绝', async () => {
  const { store } = sqlStore()
  assert.equal(store.readAll.length, 1, 'readAll 必须且只能收一个 sessionId')
  assert.equal(store.read.length, 2, 'read 必须收 (sessionId, key)')
  for (const forbidden of ['listAll', 'countAll', 'clearAll', 'readAny']) {
    assert.equal(store[forbidden], undefined, `端口不提供 ${forbidden}（跨会话入口）`)
  }
  await assert.rejects(
    () => store.readAll(),
    (error) => error.code === 'session-id-required'
  )
  await assert.rejects(
    () => store.readAll('   '),
    (error) => error.code === 'session-id-required'
  )
})

// ───────────────────────── [3] 容量淘汰 ─────────────────────────

test('#701 容量超限：清掉最早写入的 N 条，并如实上报 N 与 key 列表', async () => {
  const { store } = sqlStore()
  const clock = makeClock()

  const results = []
  for (const key of ['k1', 'k2', 'k3', 'k4', 'k5']) {
    results.push(await rememberInto(store, clock, 'A', key, `${key} 的内容`, { capacity: 3 }))
  }

  // 容量 3 写 5 条：第 4、5 条各挤掉一条，累计清掉 2 条（没有任何一条是静默消失的）
  const evictedKeys = results.flatMap((result) => result.evictedKeys)
  assert.deepEqual(evictedKeys, ['k1', 'k2'], '清的是最早写入的两条，且每次都上报了具体 key')
  assert.deepEqual(
    results.map((result) => result.evictedCount),
    [0, 0, 0, 1, 1]
  )

  const last = results[4]
  assert.deepEqual(last.notice, {
    scope: 'current-session-only',
    evictedCount: 1,
    evictedKeys: ['k2'],
  })
  assert.equal(last.entryCount, 3)

  const kept = await memory.readSession({ store, clock }, 'A')
  assert.deepEqual(
    kept.map((entry) => entry.key),
    ['k3', 'k4', 'k5']
  )
})

test('#701 容量淘汰只影响当前会话：B 会话的记忆一条不少', async () => {
  const { store } = sqlStore()
  const clock = makeClock()
  await rememberInto(store, clock, 'B', 'b1', 'B 的记忆')
  for (const key of ['k1', 'k2', 'k3', 'k4']) {
    await rememberInto(store, clock, 'A', key, `${key}`, { capacity: 2 })
  }
  const bEntries = await memory.readSession({ store, clock }, 'B')
  assert.deepEqual(
    bEntries.map((entry) => entry.key),
    ['b1']
  )
  assert.deepEqual(
    (await memory.readSession({ store, clock }, 'A')).map((entry) => entry.key),
    ['k3', 'k4']
  )
})

test('#701 没有淘汰时不编造提示（notice 为 null）', async () => {
  const { store } = sqlStore()
  const clock = makeClock()
  const result = await rememberInto(store, clock, 'A', 'only', '唯一一条')
  assert.equal(result.evictedCount, 0)
  assert.equal(result.notice, null)
})

test('#701 同 key 覆盖写在容量内不触发淘汰', async () => {
  const { store } = sqlStore()
  const clock = makeClock()
  await rememberInto(store, clock, 'A', 'k1', '旧内容', { capacity: 2 })
  const updated = await rememberInto(store, clock, 'A', 'k1', '新内容', { capacity: 2 })
  assert.equal(updated.evictedCount, 0)
  assert.equal(updated.entryCount, 1)
  const entries = await memory.readSession({ store, clock }, 'A')
  assert.equal(entries[0].content, '新内容')
})

// ───────────────────────── [4] 单条超限 ─────────────────────────

test('#701 单条超限：抛 entry-too-large（明确错误，不是静默 null）', async () => {
  const { store } = sqlStore()
  const clock = makeClock()
  await assert.rejects(
    () => rememberInto(store, clock, 'A', 'big', 'x'.repeat(11), { maxEntryChars: 10 }),
    (error) => {
      assert.equal(error.name, 'MemoryError')
      assert.equal(error.code, 'entry-too-large')
      assert.match(error.message, /11/, '错误里要带实际长度，用户才知道差多少')
      return true
    }
  )
  assert.deepEqual(await memory.readSession({ store, clock }, 'A'), [], '被拒的条目一个字都不许落盘')
})

test('#701 恰好等于上限可以写入（上限是闭区间）', async () => {
  const { store } = sqlStore()
  const clock = makeClock()
  const result = await rememberInto(store, clock, 'A', 'edge', 'x'.repeat(10), { maxEntryChars: 10 })
  assert.equal(result.entryCount, 1)
})

test('#701 容量留不住一条时显式拒绝，而不是写完就看不见', async () => {
  const { store } = sqlStore()
  const clock = makeClock()
  await assert.rejects(
    () => rememberInto(store, clock, 'A', 'k', 'v', { capacity: 0 }),
    (error) => error.code === 'capacity-invalid'
  )
})

// ───────────────────────── [2] 删会话联动 ─────────────────────────

test('#399 删会话成功：该会话记忆清空，其他会话不受影响', async () => {
  const { store: memoryStore } = sqlStore()
  const clock = makeClock()
  await rememberInto(memoryStore, clock, 'A', 'a1', 'A1')
  await rememberInto(memoryStore, clock, 'A', 'a2', 'A2')
  await rememberInto(memoryStore, clock, 'B', 'b1', 'B1')

  const sessionStore = makeSessionStore(['A', 'B'])
  const result = await sessions.deleteSession(
    { store: sessionStore, memory: memory.sessionMemoryDropper(memoryStore) },
    'A'
  )

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(result.value.memory, { cleared: true, droppedEntries: 2 })
  assert.equal(sessionStore.saved.has('A'), false, '会话已删')
  assert.deepEqual(await memory.readSession({ store: memoryStore, clock }, 'A'), [])
  const bEntries = await memory.readSession({ store: memoryStore, clock }, 'B')
  assert.deepEqual(
    bEntries.map((entry) => entry.key),
    ['b1'],
    '别的会话的记忆一条都不能少'
  )
})

test('#399 记忆清理失败 → 会话不删（不出现「会话没了、记忆还在、再也清不掉」）', async () => {
  const { store: memoryStore } = sqlStore()
  const clock = makeClock()
  await rememberInto(memoryStore, clock, 'A', 'a1', 'A1')

  const sessionStore = makeSessionStore(['A'])
  const result = await sessions.deleteSession(
    {
      store: sessionStore,
      memory: {
        dropSession: async () => {
          throw new Error('memory store offline')
        },
      },
    },
    'A'
  )

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'session-memory-clear-failed')
  assert.equal(sessionStore.saved.has('A'), true, '记忆清不掉时不许删会话')
  assert.deepEqual(sessionStore.calls, [], '连 deleteSession 都不许调')
  assert.equal((await memory.readSession({ store: memoryStore, clock }, 'A')).length, 1)
})

test('#399 记忆清完但会话删除失败 → 明确部分失败（不是 ok，也不是「什么都没发生」）', async () => {
  const { store: memoryStore } = sqlStore()
  const clock = makeClock()
  await rememberInto(memoryStore, clock, 'A', 'a1', 'A1')
  await rememberInto(memoryStore, clock, 'A', 'a2', 'A2')

  const sessionStore = makeSessionStore(['A'])
  sessionStore.deleteSession = async () => {
    sessionStore.calls.push('delete:A')
    throw new Error('disk full')
  }
  const result = await sessions.deleteSession(
    { store: sessionStore, memory: memory.sessionMemoryDropper(memoryStore) },
    'A'
  )

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'session-delete-partial')
  assert.match(result.error.message, /2 entries dropped/, '部分失败要把已清理条数说出来')
  assert.equal(sessionStore.saved.has('A'), true, '会话仍可重试删除')
  assert.deepEqual(await memory.readSession({ store: memoryStore, clock }, 'A'), [], '记忆已清空（可重建）')
})

test('#399 没注入记忆端口时不谎报「清过」', async () => {
  const sessionStore = makeSessionStore(['A'])
  const result = await sessions.deleteSession({ store: sessionStore }, 'A')
  assert.equal(result.ok, true)
  assert.deepEqual(result.value.memory, { cleared: false, droppedEntries: 0 })
})

test('#399 删不存在的会话：报 session-not-found，且记忆端口不会被调', async () => {
  let dropped = 0
  const sessionStore = makeSessionStore([])
  const result = await sessions.deleteSession(
    {
      store: sessionStore,
      memory: {
        dropSession: async () => {
          dropped += 1
          return 1
        },
      },
    },
    'ghost'
  )
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'session-not-found')
  assert.equal(dropped, 0)
})

// ───────────────────────── [5] 存储端口适配（两形态统一） ─────────────────────────

test('#701 SQLite 适配：读/写/删都按 session_id 参数化，writeAll 在事务里删+写', async () => {
  const { executor, store } = sqlStore()
  const clock = makeClock()
  await rememberInto(store, clock, 'A', 'k1', 'v1')

  executor.log.length = 0
  await memory.readSession({ store, clock }, 'A')
  const select = executor.log.find((entry) => entry.kind === 'query')
  assert.match(select.sql, /FROM session_memory WHERE session_id = \?/)
  assert.deepEqual(select.params, ['A'], '会话 id 必须走参数绑定，不许拼进 SQL')

  executor.log.length = 0
  await rememberInto(store, clock, 'A', 'k2', 'v2')
  const kinds = executor.log.map((entry) => entry.kind)
  assert.ok(kinds.includes('begin') && kinds.includes('commit'), '整份替换要走事务')
  assert.ok(
    kinds.indexOf('begin') < kinds.indexOf('exec'),
    '先开事务再删写（中途失败不留半份记忆）'
  )

  executor.log.length = 0
  const dropped = await store.dropSession('A')
  assert.equal(dropped, 2)
  const deletes = executor.log.filter((entry) => entry.kind === 'exec')
  assert.deepEqual(
    deletes.map((entry) => entry.params),
    [['A']],
    '只按一个会话 id 删，删不到别人的记忆'
  )
  assert.equal(await store.dropSession('A'), 0, '已经空的会话返回 0，不报错')
})

test('#701 两形态统一：同一批写入经 SQLite 与旧 IDB 得到完全相同的条目', async () => {
  const sql = sqlStore()
  const idb = idbStore()
  const write = async (store) => {
    const clock = makeClock()
    await rememberInto(store, clock, 'A', 'k1', '第一')
    await rememberInto(store, clock, 'A', 'k2', '第二')
    return memory.readSession({ store, clock }, 'A')
  }
  const fromSql = await write(sql.store)
  const fromIdb = await write(idb.store)
  assert.deepEqual(fromIdb, fromSql)
  assert.deepEqual(
    fromSql.map((entry) => entry.key),
    ['k1', 'k2']
  )
})

test('#701 旧 IDB 行用驼峰键名也能读出来（两形态的行编解码是同一套）', async () => {
  const { idb, store } = idbStore()
  const clock = makeClock()
  idb.rows.set('B::legacy', {
    sessionId: 'B',
    memoryKey: 'legacy',
    content: '旧 IDB 形态',
    derivedSummary: '摘要',
    updatedAt: 5,
  })
  const entries = await memory.readSession({ store, clock }, 'B')
  assert.equal(entries.length, 1)
  assert.deepEqual(entries[0], {
    sessionId: 'B',
    key: 'legacy',
    content: '旧 IDB 形态',
    derivedSummary: '摘要',
    updatedAtMs: 5,
  })
})

test('#701 行读不出来时报损坏，不猜、不返回空条目', async () => {
  const { idb, store } = idbStore()
  const clock = makeClock()
  idb.rows.set('B::bad', { session_id: 'B', memory_key: 'bad', updated_at: 1 })
  await assert.rejects(
    () => memory.readSession({ store, clock }, 'B'),
    (error) => error.code === 'derived-store-corrupt'
  )
})

test('#701 composite key：sessionId:key 可拆可拼，含分隔符或空段直接拒绝', () => {
  assert.equal(memory.scopedKey('A', 'pref'), 'A:pref')
  assert.deepEqual(memory.parseScopedKey('A:pref'), { sessionId: 'A', key: 'pref' })
  assert.throws(
    () => memory.scopedKey('A:b', 'pref'),
    (error) => error.code === 'composite-key-invalid'
  )
  assert.throws(
    () => memory.parseScopedKey('nocolon'),
    (error) => error.code === 'composite-key-invalid'
  )
  assert.throws(
    () => memory.scopedKey('A', ''),
    (error) => error.code === 'memory-key-required'
  )
})
