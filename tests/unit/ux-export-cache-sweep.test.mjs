// [layer: unit | 依赖: 内存缓存目录替身 + expo-file-system 空壳 | 耗时: <3s]
//
// 「导出备份文件」缓存残留（cache/jingluo-archive-YYYYMMDD-HHmm.jlpk）的宽限期清扫。
// Android 的 `Sharing.shareAsync` 拉起面板就 resolve，所以只能事后清扫：
//   · 匹配文件名 + mtime 早于 60 分钟 ⇒ 删；未过期 / 不匹配 / 拿不到 mtime ⇒ 一律保留；
//   · `freedBytes` = 删之前的现量，且删后回读确认已不存在才计入；
//   · 导出开始前清扫，不会碰本次文件；
//   · DocumentPicker 的导入副本，读成功与读失败两条路径都被删。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/ux-export-cache-sweep.test.mjs
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { inlineModule, installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve({
  stubs: {
    'expo-file-system': inlineModule(
      'export const Paths = { document: "file:///stub-doc", cache: "file:///stub-cache" };' +
        'export class File { constructor(uri) { this.uri = uri } }' +
        'export class Directory { constructor(uri) { this.uri = uri } }',
    ),
  },
})

const sweep = await loadTsModule('apps/mobile/src/presentation/data-protection/exportCacheSweep.ts')
const nativeIo = await loadTsModule('apps/mobile/src/presentation/data-protection/exportCacheNativeIo.ts')
const native = await loadTsModule('packages/infrastructure/src/filesystem/native.ts')

const MIN = 60 * 1000
const NOW = 1_800_000_000_000
const OLD = 'jingluo-archive-20260101-0930.jlpk'
const FRESH = 'jingluo-archive-20261201-0100.jlpk'

/** 内存缓存目录：IO 形状与 `ExportCacheIo` 一致，删除可注入「假删除」。 */
const createIo = (initial = {}) => {
  const files = new Map(Object.entries(initial)) // name → { bytes, mtimeMs }
  const log = []
  const stuck = new Set()
  return {
    files,
    log,
    stuck,
    io: {
      async list() {
        return [...files.entries()].map(([name, f]) => ({ name, byteLength: f.bytes, mtimeMs: f.mtimeMs }))
      },
      async remove(name) {
        log.push(`remove:${name}`)
        if (stuck.has(name)) return
        files.delete(name)
      },
    },
  }
}

test('SWEEP-STALE | 匹配文件名且过期（>60 分钟）的被删，并计入 freedBytes', async () => {
  const cache = createIo({
    [OLD]: { bytes: 700, mtimeMs: NOW - 61 * MIN },
    'jingluo-archive-20260102-0001.jlpk': { bytes: 650, mtimeMs: NOW - 3 * 24 * 60 * MIN },
  })
  const result = await sweep.sweepExportCache({ io: cache.io, now: () => NOW })
  assert.deepEqual([...result.removed].sort(), [OLD, 'jingluo-archive-20260102-0001.jlpk'].sort())
  assert.equal(result.freedBytes, 1350)
  assert.equal(cache.files.size, 0)
  assert.equal(sweep.EXPORT_CACHE_GRACE_MS, 60 * MIN, '宽限期常量是 60 分钟')
})

test('SWEEP-FRESH | 匹配但未过期的保留（59 分钟保留，边界 60 分钟可删）', async () => {
  const cache = createIo({
    [FRESH]: { bytes: 700, mtimeMs: NOW - 59 * MIN },
    'jingluo-archive-20261201-0101.jlpk': { bytes: 700, mtimeMs: NOW - 1000 },
    'jingluo-archive-20261201-0102.jlpk': { bytes: 700, mtimeMs: NOW + 5 * MIN }, // 时钟漂移：mtime 在未来
  })
  const result = await sweep.sweepExportCache({ io: cache.io, now: () => NOW })
  assert.deepEqual(result.removed, [])
  assert.equal(result.freedBytes, 0)
  assert.equal(cache.files.size, 3)
  assert.deepEqual(cache.log, [], '一次 remove 都不该发生')

  const edge = createIo({ [OLD]: { bytes: 10, mtimeMs: NOW - 60 * MIN } })
  assert.deepEqual((await sweep.sweepExportCache({ io: edge.io, now: () => NOW })).removed, [OLD])
})

test('SWEEP-NAME | 同目录里不匹配文件名的缓存一律不动，哪怕很旧', async () => {
  const ancient = NOW - 400 * 24 * 60 * MIN
  const others = [
    'jingluo-archive-20260101-0930.jlpk.bak',
    'x-jingluo-archive-20260101-0930.jlpk',
    'jingluo-archive-2026-01-01.jlpk',
    'jingluo-archive-20260101-0930.zip',
    'jingluo-archive-20260101-093.jlpk',
    'jingluo-backup-20260101-0930.jlpk',
    'report.jlpk',
    'picked-copy.zip',
    'image_picker_123.jpg',
  ]
  const initial = { [OLD]: { bytes: 700, mtimeMs: ancient } }
  for (const name of others) initial[name] = { bytes: 111, mtimeMs: ancient }
  const cache = createIo(initial)
  const result = await sweep.sweepExportCache({ io: cache.io, now: () => NOW })
  assert.deepEqual(result.removed, [OLD])
  for (const name of others) assert.ok(cache.files.has(name), `${name} 必须保留`)
  assert.deepEqual(cache.log, [`remove:${OLD}`], '只对匹配的那一个发过 remove')

  // 即使 io.list 把不匹配的文件也列出来，removeExportCacheEntries 也拒删（防御层）
  const guard = createIo({ 'report.jlpk': { bytes: 5, mtimeMs: ancient } })
  const refused = await sweep.removeExportCacheEntries(guard.io, [{ name: 'report.jlpk', byteLength: 5, mtimeMs: ancient }])
  assert.deepEqual(refused.removed, [])
  assert.equal(refused.failures.length, 1)
  assert.ok(guard.files.has('report.jlpk'))
})

test('SWEEP-NO-MTIME | 拿不到 mtime（null / 0 / NaN）的匹配文件一律不删', async () => {
  const cache = createIo({
    'jingluo-archive-20260101-0001.jlpk': { bytes: 700, mtimeMs: null },
    'jingluo-archive-20260101-0002.jlpk': { bytes: 700, mtimeMs: 0 },
    'jingluo-archive-20260101-0003.jlpk': { bytes: 700, mtimeMs: Number.NaN },
  })
  const result = await sweep.sweepExportCache({ io: cache.io, now: () => NOW })
  assert.deepEqual(result.removed, [])
  assert.equal(cache.files.size, 3)
  assert.deepEqual(cache.log, [])
})

test('SWEEP-FREED | freedBytes = 删后回读确认已不存在的字节之和；删不掉的不算且报失败', async () => {
  const cache = createIo({
    'jingluo-archive-20260101-0001.jlpk': { bytes: 700, mtimeMs: NOW - 2 * 60 * MIN },
    'jingluo-archive-20260101-0002.jlpk': { bytes: 1234, mtimeMs: NOW - 3 * 60 * MIN },
    'jingluo-archive-20260101-0003.jlpk': { bytes: 5000, mtimeMs: NOW - 4 * 60 * MIN },
  })
  cache.stuck.add('jingluo-archive-20260101-0003.jlpk') // remove 返回成功但文件还在（假删除）
  const result = await sweep.sweepExportCache({ io: cache.io, now: () => NOW })
  assert.equal(result.freedBytes, 700 + 1234, '5000 那份回读还在，不能计入')
  assert.equal(result.removed.length, 2)
  assert.equal(result.failures.length, 1)
  assert.match(result.failures[0], /0003.*仍存在/)

  // remove 抛错：同样不计入，且不影响其它文件
  const broken = createIo({
    'jingluo-archive-20260101-0001.jlpk': { bytes: 10, mtimeMs: NOW - 2 * 60 * MIN },
    'jingluo-archive-20260101-0002.jlpk': { bytes: 20, mtimeMs: NOW - 2 * 60 * MIN },
  })
  const realRemove = broken.io.remove
  broken.io.remove = async (name) => {
    if (name.endsWith('0001.jlpk')) throw new Error('EACCES')
    return realRemove(name)
  }
  const partial = await sweep.sweepExportCache({ io: broken.io, now: () => NOW })
  assert.equal(partial.freedBytes, 20)
  assert.match(partial.failures[0], /EACCES/)
})

test('DELIVER | 导出开始前清扫旧残留，不删本次文件；分享之后也不立刻删', async () => {
  const stale = 'jingluo-archive-20260101-0001.jlpk'
  const cache = createIo({
    [stale]: { bytes: 700, mtimeMs: NOW - 5 * 60 * MIN },
    // 同一分钟内重复导出：同名旧文件刚生成（未过期），清扫不能动它
    [FRESH]: { bytes: 700, mtimeMs: NOW - 30 * 1000 },
  })
  const order = []
  const result = await sweep.deliverExportFile({
    fileName: FRESH,
    bytes: new Uint8Array(700),
    io: cache.io,
    now: () => NOW,
    writeCache: async (name, bytes) => {
      order.push(`write:${name}:${bytes.length}|staleStillThere=${cache.files.has(stale)}`)
      cache.files.set(name, { bytes: bytes.length, mtimeMs: NOW })
      return `file:///stub-cache/${name}`
    },
    shareAvailable: async () => true,
    share: async (uri) => {
      order.push(`share:${uri}`)
    },
  })
  assert.deepEqual(result, { ok: true, uri: `file:///stub-cache/${FRESH}` })
  assert.deepEqual(order, [`write:${FRESH}:700|staleStillThere=false`, `share:file:///stub-cache/${FRESH}`], '先清扫、再写、再分享')
  assert.ok(!cache.files.has(stale), '旧残留被清掉')
  assert.ok(cache.files.has(FRESH), '本次文件在分享 resolve 之后仍在')
  assert.deepEqual(cache.log, [`remove:${stale}`], '只删了过期那一个')
})

test('DELIVER | 清扫失败不挡导出；没有分享面板时如实返回原因', async () => {
  const warn = console.warn
  console.warn = () => {}
  try {
    const exploding = { list: async () => { throw new Error('cache dir unreadable') }, remove: async () => {} }
    assert.equal(await sweep.sweepExportCacheQuietly({ io: exploding, now: () => NOW }), null)

    let written = 0
    const ok = await sweep.deliverExportFile({
      fileName: FRESH,
      bytes: new Uint8Array(3),
      io: exploding,
      now: () => NOW,
      writeCache: async () => ((written += 1), 'file:///x'),
      shareAvailable: async () => true,
      share: async () => {},
    })
    assert.equal(ok.ok, true)
    assert.equal(written, 1)

    const noShare = await sweep.deliverExportFile({
      fileName: FRESH,
      bytes: new Uint8Array(3),
      io: createIo().io,
      now: () => NOW,
      writeCache: async () => 'file:///x',
      shareAvailable: async () => false,
      share: async () => assert.fail('不该调用分享'),
    })
    assert.equal(noShare.ok, false)
    assert.match(noShare.reason, /分享面板/)
  } finally {
    console.warn = warn
  }
})

test('IMPORT-COPY | 导入副本：读取成功与读取失败两条路径都被清理，且不吞读取结果/错误', async () => {
  const warn = console.warn
  console.warn = () => {}
  try {
    const uri = 'file:///stub-cache/DocumentPicker/abc/backup.jlpk'
    const removed = []

    // 成功路径
    const bytes = await sweep.readImportCopyThenDiscard(uri, {
      read: async () => new Uint8Array([1, 2, 3]),
      remove: async (u) => void removed.push(u),
    })
    assert.deepEqual([...bytes], [1, 2, 3])
    assert.deepEqual(removed, [uri], '成功后副本被删')

    // 失败路径：读取抛错，错误原样上抛，副本照删
    removed.length = 0
    await assert.rejects(
      sweep.readImportCopyThenDiscard(uri, {
        read: async () => {
          throw new Error('corrupt copy')
        },
        remove: async (u) => void removed.push(u),
      }),
      /corrupt copy/,
    )
    assert.deepEqual(removed, [uri], '失败后副本也被删')

    // 删除本身失败：不覆盖读取结果
    const survived = await sweep.readImportCopyThenDiscard(uri, {
      read: async () => new Uint8Array([9]),
      remove: async () => {
        throw new Error('EBUSY')
      },
    })
    assert.deepEqual([...survived], [9])
  } finally {
    console.warn = warn
  }
})

/** expo-file-system 替身：一棵内存目录树，File/Directory 形状与 `NativeFileSystemModule` 一致。 */
const createExpoModule = (entries, { subdirs = [] } = {}) => {
  const store = new Map(Object.entries(entries)) // uri → { size, mtime?, lastModified? }
  const CACHE = 'file:///cache'
  class File {
    constructor(uri) {
      this.uri = uri
      this.name = uri.slice(uri.lastIndexOf('/') + 1)
    }
    get exists() {
      return store.has(this.uri)
    }
    get size() {
      return store.get(this.uri)?.size ?? 0
    }
    get modificationTime() {
      return store.get(this.uri)?.mtime
    }
    get lastModified() {
      return store.get(this.uri)?.lastModified
    }
    delete() {
      store.delete(this.uri)
    }
  }
  class Directory {
    constructor(uri) {
      this.uri = uri.replace(/\/+$/, '')
    }
    get exists() {
      return this.uri === CACHE
    }
    list() {
      const children = []
      for (const uri of store.keys()) {
        if (uri.startsWith(`${this.uri}/`) && !uri.slice(this.uri.length + 1).includes('/')) {
          children.push({ uri, name: uri.slice(uri.lastIndexOf('/') + 1) })
        }
      }
      for (const dir of subdirs) {
        children.push({ uri: `${this.uri}/${dir}`, name: dir, list: () => [] })
      }
      return children
    }
  }
  return { store, module: { File, Directory, Paths: { document: 'file:///doc', cache: { uri: `${CACHE}/` } } } }
}

test('NATIVE-PORT | 缓存目录端口：只列直接子文件、mtime 读不到是 null、删除只收缓存内的目标', async () => {
  const host = createExpoModule(
    {
      [`file:///cache/${OLD}`]: { size: 700, mtime: NOW - 90 * MIN },
      [`file:///cache/${FRESH}`]: { size: 710, lastModified: NOW - 10 * MIN },
      'file:///cache/jingluo-archive-20260101-0002.jlpk': { size: 720 }, // 宿主没给 mtime
      'file:///cache/other.bin': { size: 50, mtime: NOW },
      'file:///cache/DocumentPicker/abc/pick.jlpk': { size: 99, mtime: NOW }, // 子目录里的：不在直接子文件之列
      'file:///outside/secret.txt': { size: 1, mtime: NOW },
    },
    { subdirs: ['DocumentPicker'] },
  )
  const listed = await native.listCacheFiles({ module: host.module, nameFilter: sweep.EXPORT_CACHE_NAME_PATTERN })
  assert.deepEqual(
    listed.map((f) => [f.name, f.byteLength, f.mtimeMs]).sort(),
    [
      [FRESH, 710, NOW - 10 * MIN],
      [OLD, 700, NOW - 90 * MIN],
      ['jingluo-archive-20260101-0002.jlpk', 720, null],
    ].sort(),
  )
  const all = await native.listCacheFiles({ module: host.module })
  assert.ok(all.some((f) => f.name === 'other.bin'), '不带过滤时能列出其它文件')
  assert.ok(!all.some((f) => f.name === 'pick.jlpk' || f.name === 'DocumentPicker'), '不递归、不列目录')

  await native.removeCacheFile(OLD, { module: host.module })
  assert.ok(!host.store.has(`file:///cache/${OLD}`))
  await native.removeCacheFile(OLD, { module: host.module }) // 不存在视为成功
  await assert.rejects(() => native.removeCacheFile('../doc/x', { module: host.module }), TypeError)

  await native.removeCacheUri('file:///cache/DocumentPicker/abc/pick.jlpk', { module: host.module })
  assert.ok(!host.store.has('file:///cache/DocumentPicker/abc/pick.jlpk'))
  await assert.rejects(() => native.removeCacheUri('file:///outside/secret.txt', { module: host.module }), /refuse to delete/)
  await assert.rejects(() => native.removeCacheUri('file:///cache/../outside/secret.txt', { module: host.module }), /refuse to delete/)
  assert.ok(host.store.has('file:///outside/secret.txt'), '缓存之外的文件没被动')

  // 真实实现 `createNativeExportCacheIo` 形状正确（缓存目录在这个空壳宿主上不存在 ⇒ 空列表，不抛）
  assert.deepEqual(await nativeIo.createNativeExportCacheIo().list(), [])
  // 端到端：真实端口之上的 io，同样只回收过期的匹配文件
  const io = {
    list: async () =>
      (await native.listCacheFiles({ module: host.module, nameFilter: sweep.EXPORT_CACHE_NAME_PATTERN })).map((f) => ({
        name: f.name, byteLength: f.byteLength, mtimeMs: f.mtimeMs,
      })),
    remove: (name) => native.removeCacheFile(name, { module: host.module }),
  }
  host.store.set(`file:///cache/${OLD}`, { size: 700, mtime: NOW - 90 * MIN })
  const swept = await sweep.sweepExportCache({ io, now: () => NOW })
  assert.deepEqual(swept.removed, [OLD])
  assert.ok(host.store.has(`file:///cache/${FRESH}`) && host.store.has('file:///cache/jingluo-archive-20260101-0002.jlpk'))
  assert.ok(host.store.has('file:///cache/other.bin'))
})

test('WIRING | 表现层不直接碰 expo-file-system；纯清扫逻辑与原生端口分离（#199 后页面与 hook 已删除）', () => {
  const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8')
  const sweepSrc = read('apps/mobile/src/presentation/data-protection/exportCacheSweep.ts')
  // Issue #199（用户裁决）：`/data-protection`「聊天记录与备份」整屏页整页删除，它的 hook
  // `useProtectionArchive.ts` 一并删除 —— 原来钉「hook 里 deliver 先清扫再写」「页面挂载时清扫」的两条
  // 断言失去了对象，改为钉「两者都不在了」；清扫逻辑本身仍在（存储空间数据口 / 原生导出缓存仍在用它）。
  assert.equal(existsSync(path.join(ROOT, 'apps/mobile/src/presentation/data-protection/useProtectionArchive.ts')), false)
  assert.equal(existsSync(path.join(ROOT, 'apps/mobile/app/(main)/data-protection.tsx')), false)
  assert.ok(!/from 'expo-file-system/.test(sweepSrc), '表现层不得 import expo-file-system')
  assert.ok(!/^import .*filesystem\/native/m.test(sweepSrc), '纯清扫逻辑不 import 平台端口（拆给 exportCacheNativeIo.ts）')
  // deliverExportFile 内部顺序：清扫 → 写入 → 分享
  const body = sweepSrc.slice(sweepSrc.indexOf('export const deliverExportFile'))
  assert.ok(body.indexOf('sweepExportCacheQuietly(') < body.indexOf('input.writeCache(') && body.indexOf('input.writeCache(') < body.indexOf('input.share('))
})
