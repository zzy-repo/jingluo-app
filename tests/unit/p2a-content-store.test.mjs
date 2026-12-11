// [layer: unit | 纯 Node（内存版 DurableFilePort + node:crypto 注入哈希），零浏览器零网络 | 耗时: <2s]
//
// P2-a：内容寻址原件仓（`ContentAddressedStorePort` 的实现）。
// 覆盖：落盘后可验证 / 内容寻址去重不重复写字节 / 篡改检出 / 缺失检出 / 长度不符检出 /
// **跨账号物理隔离**（同字节两个 scope = 两条独立对象、互不可见）/ GC 只删非存活对象且不越界到别的 scope。
//
// 为什么 Fake 写在用例里而不是 packages/testing：`@jingluo/testing` 的 fakes/file-port.ts 属别的工作项，
// 本单只需要一个「够用的」内存 DurableFilePort（能记写入次数、能篡改、能懒 stat），放在此处不引外部依赖。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installResolveHooks } from '../helpers/contract.mjs'
import { createMemoryDurablePort } from '../helpers/memory-durable-port.mjs'

installResolveHooks()

const { createContentAddressedStore } = await import(
  '../../packages/infrastructure/src/filesystem/content-store.ts'
)
const { FilePortError } = await import('../../packages/contracts/src/files.ts')

const sha256Hex = (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')
const utf8 = (text) => new TextEncoder().encode(text)
const scopeHashOf = (scopeId) => sha256Hex(utf8(scopeId)).slice(0, 16)
const bytesOf = (...values) => Uint8Array.from(values)
const same = (a, b) => a instanceof Uint8Array && Buffer.from(a).equals(Buffer.from(b))

const createStore = ({ now = () => 1700000000000 } = {}) => {
  const memory = createMemoryDurablePort()
  const store = createContentAddressedStore({
    files: memory.port,
    now,
    hash: async (bytes) => sha256Hex(bytes),
  })
  return { memory, store }
}

test('P2-a 写入后 verifyObject = ok，收据带 sha256/长度/对象路径', async () => {
  const { store } = createStore()
  const bytes = bytesOf(1, 2, 3, 250)
  const receipt = await store.putObject('acct-1', bytes)

  assert.equal(receipt.deduplicated, false)
  assert.equal(receipt.sha256, sha256Hex(bytes))
  assert.equal(receipt.byteLength, 4)
  assert.equal(receipt.storagePath, `objects/${scopeHashOf('acct-1')}/${receipt.sha256.slice(0, 2)}/${receipt.sha256}`)
  assert.equal(await store.verifyObject('acct-1', receipt.sha256, 4), 'ok')
  assert.ok(same(await store.getObjectBytes('acct-1', receipt.sha256), bytes))
})

test('P2-a 同内容二次写入 = 去重命中，且不再写字节（写入计数器作证）', async () => {
  const { memory, store } = createStore()
  const bytes = bytesOf(9, 9, 9)

  const first = await store.putObject('acct-1', bytes)
  const writesAfterFirst = { ...memory.writes }
  const second = await store.putObject('acct-1', bytesOf(9, 9, 9))

  assert.equal(first.deduplicated, false)
  assert.equal(second.deduplicated, true)
  assert.equal(second.sha256, first.sha256)
  assert.equal(second.storagePath, first.storagePath)
  // 去重分支不得再原子写一次对象字节
  assert.equal(memory.writes.atomic, writesAfterFirst.atomic)
  // staging 临时文件也不许留（否则 GC 会一直看到垃圾事务）
  assert.deepEqual(memory.keysUnder('staging'), [])
})

test('P2-a 字节被篡改 → hash-mismatch', async () => {
  const { memory, store } = createStore()
  const bytes = bytesOf(4, 5, 6)
  const receipt = await store.putObject('acct-1', bytes)

  memory.tamper(receipt.storagePath, (copy) => {
    copy[0] = 0xff
  })

  assert.equal(await store.verifyObject('acct-1', receipt.sha256, bytes.byteLength), 'hash-mismatch')
})

test('P2-a 对象被删 → missing（读字节也返回 undefined）', async () => {
  const { memory, store } = createStore()
  const receipt = await store.putObject('acct-1', bytesOf(7))

  await memory.port.remove(receipt.storagePath)

  assert.equal(await store.verifyObject('acct-1', receipt.sha256, 1), 'missing')
  assert.equal(await store.getObjectBytes('acct-1', receipt.sha256), undefined)
})

test('P2-a 长度与期望不符 → size-mismatch（长度先于哈希判定）', async () => {
  const { store } = createStore()
  const receipt = await store.putObject('acct-1', bytesOf(1, 2))

  assert.equal(await store.verifyObject('acct-1', receipt.sha256, 3), 'size-mismatch')
})

test('P2-a 跨账号隔离：同字节两个 scope = 两条独立对象、路径不同、互不可见', async () => {
  const { memory, store } = createStore()
  const bytes = bytesOf(0x41, 0x42, 0x43)

  const a = await store.putObject('acct-a', bytes)
  const b = await store.putObject('acct-b', bytes)

  // 同内容同哈希，但落点不同（scopeHash 参与物理路径），且第二次**不是**去重命中
  assert.equal(a.sha256, b.sha256)
  assert.notEqual(a.storagePath, b.storagePath)
  assert.equal(b.deduplicated, false)
  assert.match(a.storagePath, new RegExp(`^objects/${scopeHashOf('acct-a')}/`))
  assert.match(b.storagePath, new RegExp(`^objects/${scopeHashOf('acct-b')}/`))
  // 账号 id 绝不出现在磁盘路径里（DS06）
  assert.ok(!a.storagePath.includes('acct-a'))

  // 删掉 A 的对象，B 完全不受影响
  await memory.port.remove(a.storagePath)
  assert.equal(await store.getObjectBytes('acct-a', a.sha256), undefined)
  assert.ok(same(await store.getObjectBytes('acct-b', b.sha256), bytes))
  assert.equal(await store.verifyObject('acct-b', b.sha256, bytes.byteLength), 'ok')
})

test('P2-a sweepUnreferenced 只删不在 active 集合里的，且不越界到别的 scope', async () => {
  const { store } = createStore()
  const keep = await store.putObject('acct-a', bytesOf(1, 1))
  const drop = await store.putObject('acct-a', bytesOf(2, 2, 2))
  const other = await store.putObject('acct-b', bytesOf(3, 3, 3, 3))

  const swept = await store.sweepUnreferenced('acct-a', new Set([keep.sha256]))

  assert.deepEqual(swept, { removed: 1, freedBytes: 3 })
  assert.equal(await store.verifyObject('acct-a', keep.sha256, 2), 'ok')
  assert.equal(await store.verifyObject('acct-a', drop.sha256, 3), 'missing')
  // 别的 scope 的对象不在本 scope 的 active 集合里，但**也不该被删**（物理隔离）
  assert.equal(await store.verifyObject('acct-b', other.sha256, 4), 'ok')
})

test('P2-a 也接受 { logicalPath } 源；sha256 形态非法时拒绝（防路径穿越）', async () => {
  const { memory, store } = createStore()
  const bytes = bytesOf(5, 5, 5, 5, 5)
  await memory.port.writeBytes('inbox/up.bin', bytes)

  const receipt = await store.putObject('acct-1', { logicalPath: 'inbox/up.bin' })

  assert.equal(receipt.sha256, sha256Hex(bytes))
  assert.equal(await store.verifyObject('acct-1', receipt.sha256, 5), 'ok')
  await assert.rejects(() => store.getObjectBytes('acct-1', '../../etc/passwd'), /sha256/)
})
