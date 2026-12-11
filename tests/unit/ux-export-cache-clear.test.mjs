// [layer: unit | 依赖: 内存 SQL 替身 + 内存缓存目录替身 | 耗时: <3s]
//
// 「清理临时缓存」把应用缓存目录里的导出残留（jingluo-archive-*.jlpk）一并回收并计入 freedBytes：
//   · 只回收「名字匹配 + 过宽限期 + 有 mtime」的；其它缓存、未过期的、拿不到 mtime 的一个字节不动；
//   · freedBytes = 私有目录缓存回读 + 导出残留回读之和，不是预估；
//   · 删不掉（删后仍在）不计入，且抛 clear-failed 带原因。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/ux-export-cache-clear.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { inlineModule, installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve({
  stubs: {
    'expo-file-system': inlineModule(
      'export const Paths = { document: "file:///stub-doc", cache: "file:///stub-cache" };' +
        'export class File { constructor(uri) { this.uri = uri } }' +
        'export class Directory { constructor(uri) { this.uri = uri } }',
    ),
  },
})
installEndpointsGlobals()

const { createMobileStorageSummaryDeps, StorageSummaryError } = await loadTsModule(
  'apps/mobile/src/shell/adapters/storageSummaryDeps.ts',
)
const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const { FilePortError } = await loadTsModule('packages/contracts/src/files.ts')

const T0 = 1_800_000_000_000
const MIN = 60 * 1000

/** 私有目录的最小 FilePort（只有 `cache/**` 可清的东西）。 */
const createPrivateFiles = (initial) => {
  const files = new Map(Object.entries(initial))
  return {
    files,
    async readBytes(p) {
      const bytes = files.get(p)
      if (bytes === undefined) throw new FilePortError('not_found', p)
      return bytes.slice()
    },
    async writeBytes(p, bytes) {
      files.set(p, new Uint8Array(bytes))
    },
    async exists(p) {
      return files.has(p)
    },
    async remove(p) {
      files.delete(p)
    },
    async list(prefix = '') {
      return [...files.keys()].filter((k) => prefix === '' || k.startsWith(`${prefix}/`)).sort()
    },
  }
}

const createExportCache = (initial) => {
  const files = new Map(Object.entries(initial))
  const stuck = new Set()
  const removed = []
  return {
    files,
    stuck,
    removed,
    io: {
      async list() {
        return [...files.entries()].map(([name, f]) => ({ name, byteLength: f.bytes, mtimeMs: f.mtimeMs }))
      },
      async remove(name) {
        removed.push(name)
        if (!stuck.has(name)) files.delete(name)
      },
    },
  }
}

const build = async ({ exportFiles, privateFiles = {} }) => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => T0 })
  const repo = createSqliteSessionRepository(driver, { now: () => T0 })
  const priv = createPrivateFiles(privateFiles)
  const cache = createExportCache(exportFiles)
  const port = createMobileStorageSummaryDeps({
    driver,
    sessionStore: repo,
    files: priv,
    now: () => T0,
    exportCache: cache.io,
  })
  return { port, priv, cache }
}

test('CLEAR-EXPORT | 清理临时缓存一并回收过期导出残留；freedBytes = 私有缓存 + 导出残留的回读之和', async () => {
  const { port, priv, cache } = await build({
    privateFiles: { 'cache/thumb-a.bin': new Uint8Array(300), 'cache/thumb-b.bin': new Uint8Array(50) },
    exportFiles: {
      'jingluo-archive-20260101-0001.jlpk': { bytes: 700, mtimeMs: T0 - 61 * MIN },
      'jingluo-archive-20260101-0002.jlpk': { bytes: 1000, mtimeMs: T0 - 5000 * MIN },
      'jingluo-archive-20261201-0100.jlpk': { bytes: 710, mtimeMs: T0 - 59 * MIN }, // 未过期
      'jingluo-archive-20260101-0003.jlpk': { bytes: 720, mtimeMs: null }, // 拿不到 mtime
      'picked-import.zip': { bytes: 9999, mtimeMs: T0 - 9999 * MIN }, // 同目录其它缓存
      'jingluo-archive-20260101-0004.jlpk.bak': { bytes: 5, mtimeMs: T0 - 9999 * MIN },
    },
  })
  const result = await port.clearTempCache()
  assert.equal(result.freedBytes, 300 + 50 + 700 + 1000)
  assert.deepEqual([...priv.files.keys()], [])
  assert.deepEqual(
    [...cache.files.keys()].sort(),
    [
      'jingluo-archive-20260101-0003.jlpk',
      'jingluo-archive-20260101-0004.jlpk.bak',
      'jingluo-archive-20261201-0100.jlpk',
      'picked-import.zip',
    ],
    '只删了两份过期匹配的',
  )
  assert.deepEqual([...cache.removed].sort(), ['jingluo-archive-20260101-0001.jlpk', 'jingluo-archive-20260101-0002.jlpk'])
  // 再清一次：没东西可清
  assert.deepEqual(await port.clearTempCache(), { freedBytes: 0 })
})

test('CLEAR-EXPORT | 只有导出残留时同样生效；删后仍在的不计入 freedBytes，并以 clear-failed 报原因', async () => {
  const only = await build({
    exportFiles: { 'jingluo-archive-20260101-0001.jlpk': { bytes: 700, mtimeMs: T0 - 2 * 60 * MIN } },
  })
  assert.deepEqual(await only.port.clearTempCache(), { freedBytes: 700 })

  const stuck = await build({
    exportFiles: {
      'jingluo-archive-20260101-0001.jlpk': { bytes: 700, mtimeMs: T0 - 2 * 60 * MIN },
      'jingluo-archive-20260101-0002.jlpk': { bytes: 40, mtimeMs: T0 - 2 * 60 * MIN },
    },
  })
  stuck.cache.stuck.add('jingluo-archive-20260101-0001.jlpk')
  await assert.rejects(stuck.port.clearTempCache(), (error) => {
    assert.ok(error instanceof StorageSummaryError)
    assert.equal(error.kind, 'clear-failed')
    assert.equal(error.freedBytes, 40, '700 那份回读还在，不计入')
    assert.match(error.message, /0001.*仍存在/)
    return true
  })
})

test('CLEAR-EXPORT | 缓存目录读不了：其它清理照常完成，并如实报 clear-failed（不是默默 0）', async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => T0 })
  const repo = createSqliteSessionRepository(driver, { now: () => T0 })
  const priv = createPrivateFiles({ 'cache/a.bin': new Uint8Array(123) })
  const port = createMobileStorageSummaryDeps({
    driver,
    sessionStore: repo,
    files: priv,
    now: () => T0,
    exportCache: {
      list: async () => {
        throw new Error('EACCES cache dir')
      },
      remove: async () => {},
    },
  })
  await assert.rejects(port.clearTempCache(), (error) => {
    assert.equal(error.kind, 'clear-failed')
    assert.equal(error.freedBytes, 123)
    assert.match(error.message, /EACCES cache dir/)
    return true
  })
  assert.equal(priv.files.size, 0)
})
