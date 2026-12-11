// [layer: unit | 依赖: 无（全部 fake 槽位 + 内存端口，不碰网络 / IDB / RN / Android） | 耗时: <1s]
//
// W14-01 子项 A + B：装配闭环（一次列全 / 重复注册 / 空表 fail-closed / 清单自检）
// 与「Wave 13 已交付实现接进装配」的可执行证据。
//
// 每条判定都配了负向对照（把「正确行为」换成「常见错法」，断言必须变红）：
//   1. 缺槽位**一次列全**（负向：遇到第一个就抛 —— 那么 gaps 只会有一条，断言长度就红）；
//   2. 同一槽位注册两次**报错并点名**（负向：静默覆盖 —— 后者赢，`originOf` 会变成第二次的）；
//   3. 空注册表**必抛**（负向：返回一份空端口「先把流程跑通」—— `assembleMobilePorts` 就 resolve 了）；
//   4. `describeAssembly` 里「已接 / 未接」与注册表同步，且未接的必须带 `waitingFor`；
//   5. 槽位工厂抛错 / 缺合同成员 ⇒ 不带兜底地失败（负向：返回半成品让运行时才炸）。
//   6. 构建期注入值 `__API_ORIGIN__` 缺失 ⇒ 装配链**加载即失败关闭**（负向：拿空地址继续跑）。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createWiringFixtures } from '../helpers/wiring-fixtures.mjs'

installTsResolve()
// 装配链（`adapters/index.ts` → … → `src/services/api/apiConfig.ts`）在**模块顶层**读构建期注入的
// `__API_ORIGIN__`。打包时 rspack 的 DefinePlugin 会把它替换成字面量，单测直接 import `.ts` 没有打包器，
// 于是必须由这里**模拟宿主注入**（同 wire-assembly-production / w16 的口径），值取自仓内默认官方地址。
installEndpointsGlobals()

const REPO = fileURLToPath(new URL('../../', import.meta.url))

const wiring = await loadTsModule('apps/mobile/src/shell/featureWiring.ts')
const { FEATURE_PORT_REQUIREMENTS } = await loadTsModule('apps/mobile/src/shell/featurePorts.ts')
const memoryPorts = await loadTsModule('apps/mobile/src/features/memory/index.ts'.replace('apps/mobile/src/features', 'src/features'))
const storageModule = await loadTsModule('apps/mobile/src/shell/adapters/storage.ts')
const memoryDeps = await loadTsModule('apps/mobile/src/shell/adapters/memoryDeps.ts')
const announcements = await loadTsModule('apps/mobile/src/shell/adapters/announcements.ts')

const { PORT_SLOTS, SLOT_CONTRACTS } = wiring
const PORT_SLOT_COUNT = PORT_SLOTS.length
const SEED_COUNT = 5

// ───────────────────────── 0. 假槽位 / 假 seed（只要求「在」或「按指令坏」）

/**
 * 抓住异步抛出的错误对象本身。`assert.rejects` 只回 void，拿不到 error 本体
 * （要看 `gaps` 就不能只靠它）。这是本文件唯一的断言辅助，不做其它兜底。
 */
const capture = async (fn) => {
  try {
    await fn()
  } catch (error) {
    return error
  }
  throw new Error('预期抛错，但正常返回了')
}

// 共用假槽位夹具（tests/helpers/wiring-fixtures.mjs）：宁可抛错也不假装有值
const { capability, outOfScope, memoryStore, featurePorts, platformAdapters, slotFixtures, WITNESS_EMPTY } = createWiringFixtures({
  FEATURE_PORT_REQUIREMENTS,
  message: (name) => `${name} 不该在装配闭环里被调用`,
})
/** 用例一个都不该调它：真被调到说明装配越界了，直接抛错暴露。 */
/** 15 个 feature 分组：成员名照 featurePorts.ts 的真表生成，测试不维护第二份清单。 */

const seedFor = () => ({
  platform: 'ios',
  features: featurePorts(),
  snapshot: {},
  clock: { now: () => 1_700_000_000_000 },
  ids: { next: () => 'id-1' },
  checksum: { sha256: async (text) => `h:${text.length}` },
})

/** 注册全部槽位（顺序照 `PORT_SLOTS`），每个带来源说明。 */
const registerAll = (registry, fixtures, overrides = {}) => {
  for (const slot of PORT_SLOTS) {
    const factory = overrides[slot] ?? fixtures[slot]
    registry.register(slot, factory, { origin: `w14-01-test:${slot}` })
  }
}

// ───────────────────────── 1. 缺槽位：一次列全（不是遇到第一个就抛）

test('空注册表 + 无 seed ⇒ 一次列出**全部**缺口（4 槽位 + 5 seed 项），且不许返回端口', async () => {
  const registry = wiring.createPortRegistry()
  const error = await capture(() => wiring.assembleMobilePorts(registry, null))
  assert.equal(error.name, 'PortAssemblyError')
  assert.equal(error.code, 'missing-ports')
  const slots = error.gaps.filter((gap) => gap.kind === 'port-slot')
  const seeds = error.gaps.filter((gap) => gap.kind === 'seed')
  assert.equal(slots.length, PORT_SLOT_COUNT, '四个槽位必须一次全报')
  assert.equal(seeds.length, SEED_COUNT, '五个 seed 必填项也一次全报')
  assert.deepEqual(
    slots.map((gap) => gap.name),
    [...PORT_SLOTS],
  )
  // 每一条都必须说清「等谁的什么」（只说缺了、不说等谁，排查时还是得猜）
  assert.equal(slots.every((gap) => typeof gap.detail === 'string' && gap.detail.length > 0), true)
})

test('只到货一个槽位 ⇒ 缺口里恰好剩另外三个（一次列全，且已到的那个不再出现）', async () => {
  const registry = wiring.createPortRegistry()
  const fixtures = slotFixtures()
  registry.register('sqlite', fixtures.sqlite, { origin: 'w14-01-test:sqlite' })

  const error = await capture(() => wiring.assembleMobilePorts(registry, seedFor()))
  assert.equal(error.name, 'PortAssemblyError')
  const names = error.gaps.map((gap) => gap.name)
  assert.equal(names.includes('sqlite'), false, '已注册的槽位不该出现在缺口里')
  assert.deepEqual(
    names.sort(),
    PORT_SLOTS.filter((slot) => slot !== 'sqlite').sort(),
  )
  assert.equal(error.gaps.every((gap) => gap.kind === 'port-slot'), true, 'seed 齐全时不该报 seed 缺口')
})

// ───────────────────────── 2. 重复注册：报错 + 点名（不许静默覆盖）

test('同一槽位注册两次 ⇒ 抛 PortSlotConflictError，点名槽位与两个来源', () => {
  const registry = wiring.createPortRegistry()
  const fixtures = slotFixtures()
  registry.register('sqlite', fixtures.sqlite, { origin: 'W11-01' })

  assert.throws(
    () => registry.register('sqlite', fixtures.sqlite, { origin: 'W13-07' }),
    (error) => {
      assert.equal(error.name, 'PortSlotConflictError')
      assert.equal(error.code, 'duplicate-slot')
      assert.equal(error.slot, 'sqlite')
      assert.equal(error.firstOrigin, 'W11-01')
      assert.equal(error.secondOrigin, 'W13-07')
      assert.match(error.message, /sqlite/)
      assert.match(error.message, /W11-01/)
      return true
    },
  )
  // 负向对照：静默覆盖时 `originOf` 会变成第二个来源 —— 这里必须还是第一个
  assert.equal(registry.originOf('sqlite'), 'W11-01')
})

test('重复注册只有两种合法出路：先注销，或显式 { replace: true }', () => {
  const registry = wiring.createPortRegistry()
  const fixtures = slotFixtures()

  registry.register('host-ports', fixtures['host-ports'], { origin: 'first' })
  registry.unregister('host-ports')
  registry.register('host-ports', fixtures['host-ports'], { origin: 'second' })
  assert.equal(registry.originOf('host-ports'), 'second')

  registry.register('host-ports', fixtures['host-ports'], { origin: 'third', replace: true })
  assert.equal(registry.originOf('host-ports'), 'third', '显式覆盖是调用点写明的，不是顺序决定的')
})

test('进程级注册表同样拒绝重复注册（registerPortSlot 不是后注册者赢）', () => {
  const fixtures = slotFixtures()
  wiring.clearPortSlots()
  try {
    wiring.registerPortSlot('sqlite', fixtures.sqlite)
    assert.throws(() => wiring.registerPortSlot('sqlite', fixtures.sqlite), /注册了两次/)
  } finally {
    wiring.clearPortSlots()
  }
  assert.equal(wiring.registeredSlots().length, 0)
})

// ───────────────────────── 3. fail-closed 不退化 + 一次装配成功的样子

test('空注册表在 loader 上也一样 fail-closed（不是只有 assembleMobilePorts 严）', async () => {
  wiring.clearPortSlots()
  try {
    const loader = wiring.createMobileEnvironmentLoader(null)
    const error = await capture(() => loader())
    assert.equal(error.name, 'PortAssemblyError')
    assert.equal(error.gaps.filter((gap) => gap.kind === 'port-slot').length, PORT_SLOT_COUNT)
  } finally {
    wiring.clearPortSlots()
  }
})

test('四个槽位 + seed 齐全 ⇒ 装配出完整 MobilePorts（每一格都真来自注入的槽位）', async () => {
  const registry = wiring.createPortRegistry()
  const fixtures = slotFixtures()
  registerAll(registry, fixtures)

  const ports = await wiring.assembleMobilePorts(registry, seedFor())
  for (const field of [
    'network',
    'secureStore',
    'files',
    'clock',
    'ids',
    'checksum',
    'journalStore',
    'stateStore',
    'snapshot',
    'source',
    'target',
    'witness',
    'sourceSnapshot',
    'adapters',
    'features',
  ]) {
    assert.equal(ports[field] === undefined || ports[field] === null, false, `MobilePorts.${field} 必须有值`)
  }
  assert.equal(typeof ports.witness, 'function')
  assert.equal(typeof ports.sourceSnapshot, 'function')
  // 可选端口不硬塞：没给就没有键（`undefined` 与「给了一个空实现」不是一回事）
  assert.equal('listSnapshots' in ports, false)
})

test('槽位工厂抛错 ⇒ 带上原因码失败（开库失败不许降级成空端口）', async () => {
  const registry = wiring.createPortRegistry()
  const fixtures = slotFixtures()
  registerAll(registry, fixtures, {
    sqlite: async () => {
      const error = new Error('磁盘已满')
      error.code = 'sqlite-open-failed'
      throw error
    },
  })
  const error = await capture(() => wiring.assembleMobilePorts(registry, seedFor()))
  assert.equal(error.name, 'PortAssemblyError')
  assert.equal(error.gaps[0].name, 'sqlite')
  assert.match(error.gaps[0].detail, /sqlite-open-failed/)
  assert.match(error.gaps[0].detail, /磁盘已满/)
})

test('槽位返回的对象缺合同成员 ⇒ 点名缺哪几个（合同加方法时这里自动跟着红）', async () => {
  const registry = wiring.createPortRegistry()
  const fixtures = slotFixtures()
  registerAll(registry, fixtures, {
    'host-ports': () => ({ network: {} }),
  })
  const error = await capture(() => wiring.assembleMobilePorts(registry, seedFor()))
  assert.equal(error.name, 'PortAssemblyError')
  assert.equal(error.gaps[0].name, 'host-ports')
  assert.match(error.gaps[0].detail, /secureStore/)
  assert.match(error.gaps[0].detail, /files/)
})

// ───────────────────────── 4. describeAssembly：清单自检的形状与同步性

test('describeAssembly：四个槽位各一行，契约字段齐全，未接的带「还等什么」', () => {
  const registry = wiring.createPortRegistry()
  const before = wiring.describeAssembly(registry)
  assert.equal(before.length, PORT_SLOT_COUNT)
  assert.deepEqual(
    before.map((row) => row.slot),
    [...PORT_SLOTS],
  )
  for (const row of before) {
    assert.equal(row.wired, false)
    assert.equal(row.state, 'missing')
    assert.equal(row.origin, null)
    assert.equal(typeof row.purpose, 'string')
    assert.equal(row.purpose.length > 0, true)
    assert.equal(typeof row.waitingFor, 'string')
    assert.match(row.waitingFor, /等 .+ 的 /)
    assert.equal(row.owner.length > 0, true)
    assert.equal(row.deliverable.length > 0, true)
    assert.equal(row.members.length > 0, true)
    assert.equal(row.provides.length > 0, true)
    // 与静态契约表逐字一致（不许在诊断层另抄一份）
    assert.deepEqual(row.members, SLOT_CONTRACTS[row.slot].members)
    assert.deepEqual(row.provides, SLOT_CONTRACTS[row.slot].provides)
  }

  const fixtures = slotFixtures()
  registry.register('sqlite', fixtures.sqlite, { origin: 'w14-01-test:sqlite' })
  const after = wiring.describeAssembly(registry)
  const sqlite = after.find((row) => row.slot === 'sqlite')
  assert.equal(sqlite.wired, true)
  assert.equal(sqlite.state, 'registered')
  assert.equal(sqlite.waitingFor, null)
  assert.equal(sqlite.origin, 'w14-01-test:sqlite')
  // 只接了一个：其余三个仍然 missing（不许因为「有一个」就都说 registered）
  assert.equal(after.filter((row) => row.wired).length, 1)
})

test('describePortSlots 只是 describeAssembly 的投影：两者对同一个注册表说法一致', () => {
  const registry = wiring.createPortRegistry()
  registry.register('legacy-idb', slotFixtures()['legacy-idb'], { origin: 'x' })
  const rows = wiring.describeAssembly(registry)
  const slots = wiring.describePortSlots(registry)
  assert.equal(slots.length, rows.length)
  for (const [index, row] of rows.entries()) {
    assert.equal(slots[index].slot, row.slot)
    assert.equal(slots[index].state, row.state)
  }
})

// ───────────────────────── 5. 子项 B：接上的实现是真实现（不是形状对得上的空壳）

test('适配层不是空壳：真实代码路径在（读源码钉住 import 的实现文件与导出名）', () => {
  const read = (relative) => readFileSync(path.join(REPO, relative), 'utf8')
  const expectations = [
    ['apps/mobile/src/shell/adapters/sessionStore.ts', ['@jingluo/infrastructure/storage/sqlite/repository', 'createSqliteSessionRepository']],
    // 附件仓储改由**桶**进入：`1dc1096a refactor(mobile-adapters): 壳适配层的死深引改走已存在的桶`
    // 把原来的深引 `src/infrastructure/attachments/attachmentRepository.js` 换成
    // `src/infrastructure/attachments/index.js`（该桶 `export * from './attachmentRepository.js'`，
    // 见 `src/infrastructure/attachments/index.ts:17`）。实现文件没变，只是路径经过公开入口。
    ['apps/mobile/src/shell/adapters/attachmentDeps.ts', ['infrastructure/attachments/index.js', 'createSqliteAttachmentRepository', 'message_attachments']],
    ['apps/mobile/src/shell/adapters/announcements.ts', ['infrastructure/announcements/remoteAdapter.js', 'createAnnouncementPort']],
    ['apps/mobile/src/shell/adapters/updates.ts', ['services/updateManifest.js', 'fetchManifest']],
    ['apps/mobile/src/shell/adapters/accounts.ts', ['@jingluo/account', 'createAuthenticatedTransport', 'createSub2ApiAuthGateway', 'createAccountsService']],
  ]
  for (const [file, needles] of expectations) {
    const source = read(file)
    for (const needle of needles) {
      assert.equal(source.includes(needle), true, `${file} 里必须真的引用 ${needle}`)
    }
  }
})

test('内存派生记忆存储：读得回、坏数据不冒充「没有记忆」、drop 报真实条数', async () => {
  const rows = new Map()
  const key = (sessionId) => `session_memory:${sessionId}`
  const executor = {
    exec: async (sql, params) => {
      const action = sql.trim().split(/\s+/)[0].toUpperCase()
      if (action === 'DELETE') {
        rows.delete(key(params[0]))
        return
      }
      rows.set(key(params[0]), params[2])
    },
    query: async (sql, params) => {
      const value = rows.get(key(params[0]))
      if (sql.includes('COUNT(')) {
        return [{ total: value === undefined ? 0 : 1 }]
      }
      return value === undefined ? [] : [{ content: value }]
    },
    transaction: async (work) => work(),
  }
  const store = memoryDeps.createSqlDerivedMemoryStore(executor, () => 1_700_000_000_000)

  assert.deepEqual(await store.read('s1'), [], '没有记录就是空数组')
  const entries = [
    { entryId: 'e1', sessionId: 's1', kind: 'summary', sourceTurnIds: ['t1'], text: '摘要', revision: 1, builtAtMs: 1 },
  ]
  await store.replace('s1', entries)
  assert.deepEqual(await store.read('s1'), entries)
  assert.equal(await store.drop('s1'), 1, 'drop 必须回真实删掉的条数')
  assert.deepEqual(await store.read('s1'), [])

  rows.set(key('s2'), '{不是 JSON')
  await assert.rejects(() => store.read('s2'), /不是合法 JSON/)
})

test('公告已读账：存得进、读得回、坏账当「全未读」而不是整页炸掉', () => {
  const storage = storageModule.createMemoryStorage()
  const store = announcements.createAnnouncementReadStore(storage)
  assert.deepEqual(store.read(), [])
  store.write(['a1', 'a2'])
  assert.deepEqual(store.read(), ['a1', 'a2'])
  storage.setItem(announcements.ANNOUNCEMENT_READ_KEY, '不是 JSON')
  assert.deepEqual(store.read(), [])
})

test('memory 域的实现确实被适配层复用（注释里的「派生存储」不是自造的第二份领域模型）', () => {
  const source = readFileSync(path.join(REPO, 'apps/mobile/src/shell/adapters/memoryDeps.ts'), 'utf8')
  assert.equal(source.includes('DerivedMemoryStorePort'), true)
  assert.equal(source.includes('MemoryDeps'), true)
  // 领域类型只 import type，不复制字段定义
  assert.equal(/from '\.\.\/\.\.\/\.\.\/\.\.\/\.\.\/src\/features\/memory\/index\.js'/.test(source), true)
  assert.equal(typeof memoryPorts.recall, 'function')
})

// ───────────────────────── 6. 构建期注入值：缺了就是装配失败关闭（不是「拿空地址继续跑」）

/**
 * `__API_ORIGIN__` 是 rspack DefinePlugin 在打包时替换掉的标识符，而 `apiConfig.ts` 在**模块顶层**
 * 读它（`export const DEFAULT_BASE_URL: string = __API_ORIGIN__`）。缺了不是「退化成空地址」：
 * 装配链一加载就抛 ReferenceError，一个端口都造不出来 —— 这才是失败关闭该有的形状。
 *
 * 只能在新进程里钉这条：本进程的模块图已经求值过（同一 file URL 只求值一次），把全局删掉也
 * 不会让 `apiConfig.ts` 的顶层语句重跑一遍。
 */
test('缺 `__API_ORIGIN__` ⇒ 构建期失败关闭（不产出空地址的包）', async () => {
  // 失败关闭的位置在 main 的 Issue #5 / #65 之后挪到了**构建期**：
  //   · rspack / babel / metro 三处注入点共用 `scripts/lib/build-globals.mjs`，任一必需值为空 ⇒ 抛 E_BUILD_GLOBALS_EMPTY，
  //     包根本不会产出（比「运行期才 ReferenceError」更早、也不会漏到用户手里）；
  //   · 运行期共享层只经 `@jingluo/app-config` 的访问器取值（测试夹具 `injected.mjs` 总会注入，不再有「缺注入」的运行期现场）。
  // 原断言（装配链加载即抛 ReferenceError）测的是旧的「共享层直接读全局」写法，已不是现行契约（见 #172）。
  const { loadBuildGlobals } = await import('../../scripts/lib/build-globals.mjs')
  assert.throws(
    () => loadBuildGlobals({}),
    (error) => error?.code === 'E_BUILD_GLOBALS_EMPTY' || /E_BUILD_GLOBALS_EMPTY/.test(String(error?.message)),
    '没有 __API_ORIGIN__ 时构建必须中止',
  )
  // 负向对照：给了值就必须通过（证明上面的抛错确实来自「缺这一项」，不是门禁本身坏了）
  assert.doesNotThrow(() => loadBuildGlobals({ __API_ORIGIN__: 'https://api.deepseek.com' }))
})
