// [layer: unit | SQLite 内存 SQL 替身 + fake-indexeddb，零浏览器零网络 | 耗时: <30s]
//
// C2 · B 类派生存储 `session_compactions` 的**三端合同**（方案 §七 C2 验收）。
//
// 为什么三端跑同一套断言：C10 的教训是「三方各自的用例都绿」推不出「同一份数据三方读出来一样」。
// `CompactionStorePort` 是五个方法 + 一个 S08 读口（`listEvictable`），口径全都落在细节上
// （谁被过滤、谁被抛错、顺序怎么排、删几条算几条），所以这里**一套 CASES 跑三遍**：
//   · `sqlite`：根 schema 的真 DDL + 内存 SQL 替身（真主键/CHECK/外键/索引，不是真机 SQLite 文件）；
//   · `idb`   ：fake-indexeddb（真 IDB 语义：事务、复合 keyPath、索引）；
//   · `fake`  ：`@jingluo/testing` 的内存替身（供上层单测用）。
//
// 本文件钉的七件事（逐条对应验收标准）：
//   T1 写入读回深相等（含嵌套 summary / 数组顺序 / renderedBlock 字节）+ 同 epochId 覆盖是幂等重建；
//   T2 空会话返回 []，顺序按 (createdAt, epochId) —— 两端排序口径必须逐字一致；
//   T3 跨 scope **入参**读抛 `cross-scope`；
//   T4 跨 scope **行级**（同名 sessionId 在别的 scope 下已有纪元）读/写/删一律抛错，绝不返回空；
//   T5 写入 `scopeId` 与绑定不符 → 抛错且**一行都不落**；
//   T6 `markSuperseded` 之后 `listBySession` 不含该代，其余代原样；重复/未知 id 不抛（幂等）；
//   T7 `dropBySession` 返回值准确（3 → 0）；
//   T8 删会话只清该会话，同 scope 其它会话一条不动；
//   T9 `listEvictable` 只给**非活跃会话**的 epoch id（活跃会话一枚都不给）；
//   T10 空 scopeId 直接 `scope-required`（B 类派生数据没有「无作用域」这一档）；
//   T11 `deleteEpochs`（S08 按 epoch 回收）：空清单 → 0 且不发写；只删本作用域本会话指定的代；
//       返回**实际删除条数**（不存在的 id 不计入，重复删是 0）；删完 `listBySession` 不再返回它们；
//   T12 `deleteEpochs` 跨作用域（入参 / 行级）一律 `cross-scope`，且拒绝后一条都不许少。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/c2-compaction-store-contract.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
await import('fake-indexeddb/auto')

const { createSqliteCompactionStore } = await loadTsModule(
  'packages/infrastructure/src/storage/sqlite/compactionStore.ts',
)
const { createIdbCompactionStore } = await loadTsModule(
  'packages/infrastructure/src/storage/idb/compactionStore.ts',
)
const { createFakeCompactionStore, createFakeCompactionBackend } = await loadTsModule(
  'packages/testing/src/fakes/compaction-store.ts',
)
const { createMemorySqliteDriver } = await loadTsModule(
  'packages/infrastructure/src/storage/sqlite/memoryDriver.ts',
)
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')

const SCOPE_A = 'acc-a'
const SCOPE_B = 'acc-b'
const HASH = 'a'.repeat(64)

/** 一枚结构完整的纪元：嵌套 summary + 有序数组 + 带换行的固定文本块（字节级比对用）。 */
const makeEpoch = (over = {}) => ({
  epochId: 'e1',
  scopeId: SCOPE_A,
  sessionId: 's1',
  branchPathHash: HASH,
  coveredTurnIds: ['t1', 't2', 't3'],
  startMessageId: 'm1',
  endMessageId: 'm3',
  level: 1,
  algorithmVersion: 'compact-v1',
  summary: {
    establishedFacts: ['主角叫林澈', '不许提及现实地名'],
    timelineEvents: ['第1幕：入城', '第2幕：夜谈'],
    openThreads: ['那把钥匙是谁给的'],
    referencedEntities: [{ id: 'att-7', label: '设定集.docx', note: '世界观第 3 条' }],
    styleConstraints: ['克制，不用感叹号'],
  },
  renderedBlock: '[epoch#1 turns 1..3]\n林澈入城；夜谈；钥匙待解。',
  sourceTokensEst: 4200,
  compressedTokensEst: 180,
  status: 'ready',
  createdAt: 1000,
  schemaVersion: 1,
  ...over,
})

const SEED_SESSION_SQL =
  'INSERT OR IGNORE INTO sessions (id, title, created_at, updated_at, message_count, schema_version, payload) VALUES (?, ?, ?, ?, 0, 1, ?)'

let dbSeq = 0

/**
 * 三端适配器：`openAs(scopeId)` 必须在**同一份后端**上开出新实例 —— 只有共享后端才能复现
 * 「账号切换后旧作用域的派生行还留在库里」这个真实现场，跨作用域断言靠的就是它。
 * `seed(sessionId)` 只给 SQLite 用：`session_compactions.session_id` 有真外键
 * （`REFERENCES sessions(id) ON DELETE CASCADE`），没有父行就连插入都过不去。
 */
const ADAPTERS = [
  {
    name: 'sqlite',
    async fresh() {
      const driver = createMemorySqliteDriver()
      await applySqliteSchema(driver)
      return {
        openAs: (scopeId) => createSqliteCompactionStore({ driver, scopeId }),
        seed: async (sessionId) => {
          await driver
            .prepare(SEED_SESSION_SQL)
            .then((statement) => statement.run([sessionId, `会话 ${sessionId}`, 1, 1, '{}']))
        },
        dispose: async () => {},
      }
    },
  },
  {
    name: 'idb',
    async fresh() {
      dbSeq += 1
      const dbName = `c2-contract-${dbSeq}`
      const opened = []
      return {
        openAs: (scopeId) => {
          const store = createIdbCompactionStore({ scopeId, dbName })
          opened.push(store)
          return store
        },
        seed: async () => {},
        dispose: async () => {
          for (const store of opened) {
            await store.close()
          }
        },
      }
    },
  },
  {
    name: 'fake',
    async fresh() {
      const backend = createFakeCompactionBackend()
      return {
        openAs: (scopeId) => createFakeCompactionStore({ scopeId, backend }),
        seed: async () => {},
        dispose: async () => {},
      }
    },
  },
]

/** 三端失败面必须逐字一致：同一个错误名 + 同一个 code（message 不比对，措辞允许各端不同）。 */
const storeError = (code) => (error) => {
  assert.equal(
    error?.name,
    'CompactionStoreError',
    `失败面漂了：期望 CompactionStoreError，实际 ${String(error?.name)}（${String(error?.message)}）`,
  )
  assert.equal(error.code, code, `错误码漂了：期望 ${code}，实际 ${String(error.code)}`)
  return true
}

const ids = (epochs) => epochs.map((epoch) => epoch.epochId)

const CASES = [
  {
    id: 'T1',
    title: '写入读回深相等；同 epochId 再写是幂等重建（不新增一代）',
    async run(ctx) {
      await ctx.seed('s1')
      const store = ctx.openAs(SCOPE_A)
      const epoch = makeEpoch()
      await store.saveEpoch(epoch)

      const readBack = await store.listBySession(SCOPE_A, 's1')
      assert.deepEqual(readBack, [epoch], '读回必须与写入逐字段相等（含嵌套 summary / 数组顺序 / renderedBlock 字节）')

      await store.saveEpoch(epoch)
      assert.equal((await store.listBySession(SCOPE_A, 's1')).length, 1, '同 epochId 重写必须覆盖而不是新增')
    },
  },
  {
    id: 'T2',
    title: '没压缩过的会话返回 []；顺序按 (createdAt, epochId) 升序',
    async run(ctx) {
      await ctx.seed('s1')
      const store = ctx.openAs(SCOPE_A)
      assert.deepEqual(await store.listBySession(SCOPE_A, 's1'), [], '空会话必须是 []')

      await store.saveEpoch(makeEpoch({ epochId: 'e3', createdAt: 3000 }))
      await store.saveEpoch(makeEpoch({ epochId: 'e1', createdAt: 1000 }))
      await store.saveEpoch(makeEpoch({ epochId: 'e9', createdAt: 2000 }))
      await store.saveEpoch(makeEpoch({ epochId: 'e2', createdAt: 2000 }))

      assert.deepEqual(ids(await store.listBySession(SCOPE_A, 's1')), ['e1', 'e2', 'e9', 'e3'], '排序口径漂了')
    },
  },
  {
    id: 'T3',
    title: '跨 scope 入参读 → cross-scope（不是返回空）',
    async run(ctx) {
      await ctx.seed('s1')
      const store = ctx.openAs(SCOPE_A)
      await store.saveEpoch(makeEpoch())

      await assert.rejects(() => store.listBySession(SCOPE_B, 's1'), storeError('cross-scope'))
      await assert.rejects(() => store.dropBySession(SCOPE_B, 's1'), storeError('cross-scope'))
      await assert.rejects(
        () => store.markSuperseded(SCOPE_B, 's1', ['e1']),
        storeError('cross-scope'),
      )
    },
  },
  {
    id: 'T4',
    title: '同名 sessionId 已有别的 scope 的行 → 读/写/删一律抛 cross-scope（绝不静默过滤）',
    async run(ctx) {
      await ctx.seed('s1')
      const storeA = ctx.openAs(SCOPE_A)
      const storeB = ctx.openAs(SCOPE_B)
      await storeA.saveEpoch(makeEpoch())

      await assert.rejects(() => storeB.listBySession(SCOPE_B, 's1'), storeError('cross-scope'))
      await assert.rejects(
        () => storeB.saveEpoch(makeEpoch({ scopeId: SCOPE_B })),
        storeError('cross-scope'),
      )
      await assert.rejects(() => storeB.dropBySession(SCOPE_B, 's1'), storeError('cross-scope'))
      // A 侧不受影响：串作用域的拒绝不能顺手把别人的派生数据弄没。
      assert.deepEqual(ids(await storeA.listBySession(SCOPE_A, 's1')), ['e1'])
    },
  },
  {
    id: 'T5',
    title: '写入 scopeId 与绑定不符 → cross-scope，且一行都不落',
    async run(ctx) {
      await ctx.seed('s1')
      const store = ctx.openAs(SCOPE_A)
      await assert.rejects(
        () => store.saveEpoch(makeEpoch({ scopeId: SCOPE_B })),
        storeError('cross-scope'),
      )
      assert.deepEqual(await store.listBySession(SCOPE_A, 's1'), [], '被拒绝的写入不许留下半行')
    },
  },
  {
    id: 'T6',
    title: 'markSuperseded 后 listBySession 不含该代，其余代原样；重复/未知 id 幂等',
    async run(ctx) {
      await ctx.seed('s1')
      const store = ctx.openAs(SCOPE_A)
      await store.saveEpoch(makeEpoch({ epochId: 'e1', createdAt: 1000 }))
      await store.saveEpoch(makeEpoch({ epochId: 'e2', createdAt: 2000 }))

      await store.markSuperseded(SCOPE_A, 's1', ['e1'])
      assert.deepEqual(ids(await store.listBySession(SCOPE_A, 's1')), ['e2'], '被顶掉的代必须从读口消失')

      await store.markSuperseded(SCOPE_A, 's1', ['e1'])
      await store.markSuperseded(SCOPE_A, 's1', ['根本不存在的代'])
      assert.deepEqual(ids(await store.listBySession(SCOPE_A, 's1')), ['e2'], '幂等重标/未知 id 不许改变结果')
    },
  },
  {
    id: 'T7',
    title: 'dropBySession 返回实际删除条数（3 → 再删 0）',
    async run(ctx) {
      await ctx.seed('s1')
      const store = ctx.openAs(SCOPE_A)
      await store.saveEpoch(makeEpoch({ epochId: 'e1', createdAt: 1000 }))
      await store.saveEpoch(makeEpoch({ epochId: 'e2', createdAt: 2000 }))
      await store.saveEpoch(makeEpoch({ epochId: 'e3', createdAt: 3000 }))

      assert.equal(await store.dropBySession(SCOPE_A, 's1'), 3, '删除条数必须准确')
      assert.equal(await store.dropBySession(SCOPE_A, 's1'), 0, '重复删必须是 0，不是 -1 / 3')
      assert.deepEqual(await store.listBySession(SCOPE_A, 's1'), [])
    },
  },
  {
    id: 'T8',
    title: '删会话归零且不影响同 scope 其它会话',
    async run(ctx) {
      await ctx.seed('s1')
      await ctx.seed('s2')
      const store = ctx.openAs(SCOPE_A)
      await store.saveEpoch(makeEpoch({ sessionId: 's1', epochId: 'e1', createdAt: 1000 }))
      await store.saveEpoch(makeEpoch({ sessionId: 's1', epochId: 'e2', createdAt: 2000 }))
      await store.saveEpoch(makeEpoch({ sessionId: 's2', epochId: 'e-other', createdAt: 1500 }))

      assert.equal(await store.dropBySession(SCOPE_A, 's1'), 2)
      assert.deepEqual(await store.listBySession(SCOPE_A, 's1'), [], '被删会话的派生数据必须归零')
      assert.deepEqual(
        ids(await store.listBySession(SCOPE_A, 's2')),
        ['e-other'],
        '同 scope 其它会话一条都不许动',
      )
    },
  },
  {
    id: 'T9',
    title: 'listEvictable 只给非活跃会话的 epoch id',
    async run(ctx) {
      await ctx.seed('s1')
      await ctx.seed('s2')
      await ctx.seed('s3')
      await ctx.seed('s9')
      const storeA = ctx.openAs(SCOPE_A)
      const storeB = ctx.openAs(SCOPE_B)
      await storeA.saveEpoch(makeEpoch({ sessionId: 's1', epochId: 'e-s1', createdAt: 1000 }))
      await storeA.saveEpoch(makeEpoch({ sessionId: 's2', epochId: 'e-s2', createdAt: 2000 }))
      await storeA.saveEpoch(makeEpoch({ sessionId: 's3', epochId: 'e-s3', createdAt: 3000 }))
      // 别的账号的派生行：回收口径按 scope 圈定，不许把它算进 A 的回收清单。
      await storeB.saveEpoch(
        makeEpoch({ sessionId: 's9', epochId: 'e-b-scope', scopeId: SCOPE_B, createdAt: 4000 }),
      )

      assert.deepEqual(
        await storeA.listEvictable(SCOPE_A, ['s1']),
        ['e-s2', 'e-s3'],
        '活跃会话（s1）一枚都不给，非活跃会话按时间升序给',
      )
      assert.deepEqual(await storeA.listEvictable(SCOPE_A, ['s1', 's2', 's3']), [], '全活跃时必须空清单')
      await assert.rejects(
        () => storeA.listEvictable(SCOPE_B, ['s1']),
        storeError('cross-scope'),
        '回收清单同样不许跨作用域',
      )
    },
  },
  {
    id: 'T10',
    title: '空 scopeId → scope-required（构造即拒绝）',
    run(ctx) {
      assert.throws(() => ctx.openAs(''), (error) => {
        assert.equal(error?.name, 'CompactionStoreError')
        assert.equal(error.code, 'scope-required')
        return true
      })
    },
  },
  {
    id: 'T11',
    title: 'deleteEpochs 只删本作用域本会话指定的代；空清单 → 0；返回实际删除条数',
    async run(ctx) {
      await ctx.seed('s1')
      await ctx.seed('s2')
      const store = ctx.openAs(SCOPE_A)
      await store.saveEpoch(makeEpoch({ sessionId: 's1', epochId: 'e1', createdAt: 1000 }))
      await store.saveEpoch(makeEpoch({ sessionId: 's1', epochId: 'e2', createdAt: 2000 }))
      await store.saveEpoch(makeEpoch({ sessionId: 's1', epochId: 'e3', createdAt: 3000 }))
      await store.saveEpoch(makeEpoch({ sessionId: 's2', epochId: 'e-other', createdAt: 1500 }))

      // ② 空清单：返回 0，且一条都不动（S08 空手而来时不该付一次读写的代价）。
      assert.equal(await store.deleteEpochs(SCOPE_A, 's1', []), 0, '空清单必须返回 0')
      assert.deepEqual(
        ids(await store.listBySession(SCOPE_A, 's1')),
        ['e1', 'e2', 'e3'],
        '空清单不许动任何一行',
      )

      // ① 只删指定的代 + ③ 返回值是**实际**删除条数（不存在的 id 不计入）。
      assert.equal(
        await store.deleteEpochs(SCOPE_A, 's1', ['e1', 'e3', '根本不存在的代']),
        2,
        '删除条数必须只数真的删掉的（不存在的 id 不算，空转也不是删除）',
      )

      // ④ 删完后读口不再返回它们；未指定的代与同 scope 其它会话原样。
      assert.deepEqual(ids(await store.listBySession(SCOPE_A, 's1')), ['e2'], '被删的代必须从读口消失')
      assert.deepEqual(
        ids(await store.listBySession(SCOPE_A, 's2')),
        ['e-other'],
        'deleteEpochs 只作用于给定会话，其它会话一条不动',
      )

      // 再删同一个 id：0（不是 -1 / 1）。
      assert.equal(await store.deleteEpochs(SCOPE_A, 's1', ['e1']), 0, '重复删必须是 0')
    },
  },
  {
    id: 'T12',
    title: 'deleteEpochs 跨作用域（入参 / 行级）→ cross-scope，且拒绝后一行不少',
    async run(ctx) {
      await ctx.seed('s1')
      const storeA = ctx.openAs(SCOPE_A)
      await storeA.saveEpoch(makeEpoch({ epochId: 'e1' }))

      // 入参 scope 与绑定不符。
      await assert.rejects(
        () => storeA.deleteEpochs(SCOPE_B, 's1', ['e1']),
        storeError('cross-scope'),
        '回收口同样不许跨作用域',
      )

      // 行级：B 的实例要删 s1 的派生行（那些行属于 A）—— 必须是抛错，而不是「删 0 条」静默通过。
      const storeB = ctx.openAs(SCOPE_B)
      await assert.rejects(
        () => storeB.deleteEpochs(SCOPE_B, 's1', ['e1']),
        storeError('cross-scope'),
      )

      // A 侧原样：拒绝不许顺手把别人的派生数据弄没。
      assert.deepEqual(ids(await storeA.listBySession(SCOPE_A, 's1')), ['e1'])
    },
  },
]

for (const adapter of ADAPTERS) {
  for (const item of CASES) {
    test(`[${adapter.name}] ${item.id} ${item.title}`, async () => {
      const ctx = await adapter.fresh()
      try {
        await item.run(ctx, adapter)
      } finally {
        await ctx.dispose()
      }
    })
  }
}

// Fake 独有的旁证：`markSuperseded` 是「标状态」而不是「删行」（切回原分支还能零成本复用）。
// SQLite 侧的同一件事由 c2-compaction-schema.test.mjs 直接查表断言。
test('[fake] markSuperseded 只改状态不删行（快照里仍能看到那一代）', async () => {
  const store = createFakeCompactionStore({ scopeId: SCOPE_A })
  await store.saveEpoch(makeEpoch({ epochId: 'e1', createdAt: 1000 }))
  await store.markSuperseded(SCOPE_A, 's1', ['e1'])

  const all = store.snapshot()
  assert.equal(all.length, 1, '被顶掉的纪元必须还在库里')
  assert.equal(all[0].status, 'superseded', '状态必须真的改成了 superseded')
})
