// [layer: unit | 依赖: 无（fake 端口 + 记录型缓存） | 耗时: <300ms]
// 内部解析路由：**按格式选一个端口，只跑那一个**。这里钉的是路由行为本身：
// 平台分开裁决、引擎覆盖、缓存隔离、失败绝不往下掉、未声明格式保持既有行为。
//
//   node --test tests/unit/attachment-sdk-routed-registry.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const routeModule = await loadTsModule('packages/attachment-sdk/src/internal/routeTable.ts')
const routedModule = await loadTsModule('packages/attachment-sdk/src/internal/routedRegistry.ts')
const nativeModule = await loadTsModule('packages/attachment-sdk/src/adapters/native.ts')
const sdkIndex = await loadTsModule('packages/attachment-sdk/src/index.ts')

const { buildRouteTable, routeOf } = routeModule
const { createRoutedParserRegistry } = routedModule
const { NATIVE_PARSER_ID_PREFIX, nativeParserIdOf, nativeParserVersionOf } = nativeModule
const { createAttachmentParser } = sdkIndex

const SHA = 'd'.repeat(64)
const utf8 = (text) => new TextEncoder().encode(text)
const inputOf = (name, mimeType = 'text/plain') => ({ bytes: utf8('内容'), name, mimeType, sha256: SHA })

/** 记录型缓存：能和真缓存一样读/写，还能断言「写了几条、键是什么」。 */
const recordingCache = () => {
  const store = new Map()
  return {
    get keys() {
      return [...store.keys()]
    },
    read: async (key) => store.get(key),
    write: async (key, document) => {
      store.set(key, document)
    },
  }
}

/** fake 端口：只按扩展名接，记调用次数，可选地抛指定错误。 */
const fakePort = ({ parserId, parserVersion, ext, text = '正文', fail }) => {
  const port = {
    parserId,
    parserVersion,
    calls: 0,
    accepts: (file) => file.name.toLowerCase().endsWith(`.${ext}`),
    parse: async () => {
      port.calls += 1
      if (fail !== undefined) throw fail
      return { text }
    },
  }
  return port
}
const nativePortOf = (format, engineVersion, extra = {}) =>
  fakePort({
    parserId: nativeParserIdOf(format, engineVersion),
    parserVersion: nativeParserVersionOf(format, engineVersion),
    ext: format,
    ...extra,
  })

test('RR-01 | Android / iOS 分开注册：同一装配里两种能力表各按各的裁决', () => {
  const hosts = {
    ios: { formats: ['md'], engineVersion: 'xberg-ios-1' },
    android: { formats: ['pdf'], engineVersion: 'xberg-android-1' },
  }
  const nativePorts = [nativePortOf('md', 'xberg-ios-1'), nativePortOf('pdf', 'xberg-android-1')]
  const mdFallback = fakePort({ parserId: 'txt', parserVersion: 'txt@1', ext: 'md' })

  const ios = buildRouteTable({ platform: 'ios', hosts, nativePorts, fallbackPorts: [mdFallback] })
  const android = buildRouteTable({ platform: 'android', hosts, nativePorts, fallbackPorts: [mdFallback] })

  // 同一个 md：iOS 有原生实现 ⇒ 归原生；Android 没声明 ⇒ 保持降级
  assert.equal(routeOf(ios, 'md').engine, 'native')
  assert.equal(routeOf(android, 'md').engine, 'fallback')
  assert.equal(routeOf(android, 'md').parserId, 'txt')

  // 同一个 pdf：Android 归原生；iOS 没声明且没有降级端口 ⇒ 明确 unsupported
  assert.equal(routeOf(android, 'pdf').engine, 'native')
  assert.equal(routeOf(ios, 'pdf'), undefined)
  assert.ok(ios.unsupported.includes('pdf'))
})

test('RR-02 | 引擎覆盖 + 缓存隔离：换引擎换键，切回来还能命中', async () => {
  const cache = recordingCache()
  const input = inputOf('a.md', 'text/markdown')
  const mdFallback = fakePort({ parserId: 'txt', parserVersion: 'txt@1', ext: 'md' })

  const build = (engineVersion) => {
    const port = nativePortOf('md', engineVersion, { text: `正文-${engineVersion}` })
    const table = buildRouteTable({
      platform: 'ios',
      host: { formats: ['md'], engineVersion },
      nativePorts: [port],
      fallbackPorts: [mdFallback],
    })
    return { port, routed: createRoutedParserRegistry({ table, legacyParsers: [mdFallback], cache }) }
  }

  const engineA = build('xberg-a')
  const engineB = build('xberg-b')

  const first = await engineA.routed.parse(input)
  assert.equal(first.cached, false)
  assert.equal(engineA.port.calls, 1)

  // 同一引擎再解析：命中，端口不再被调用
  const again = await engineA.routed.parse(input)
  assert.equal(again.cached, true)
  assert.equal(again.cacheKey, first.cacheKey)
  assert.equal(engineA.port.calls, 1)

  // 换引擎：版本变 ⇒ 键变 ⇒ 不命中，也不污染上一个引擎的缓存
  const other = await engineB.routed.parse(input)
  assert.equal(other.cached, false)
  assert.notEqual(other.cacheKey, first.cacheKey)
  assert.equal(engineB.port.calls, 1)
  assert.equal(cache.keys.length, 2)
  assert.equal(other.document.parserVersion, nativeParserVersionOf('md', 'xberg-b'))

  // 切回引擎 A：键没变 ⇒ 仍然命中，正文还是 A 那次的结果
  const back = await engineA.routed.parse(input)
  assert.equal(back.cached, true)
  assert.equal(back.cacheKey, first.cacheKey)
  assert.equal(back.document.text, '正文-xberg-a')
  assert.equal(engineA.port.calls, 1)
})

test('RR-03 | 失败不 silently cascade：路由端口抛错就原样上抛，降级端口一次都不许被调用', async () => {
  const cache = recordingCache()
  const boom = new Error('native-boom')
  const nativeTxt = nativePortOf('txt', 'xberg-1.5.5', { fail: boom })
  const fallbackTxt = fakePort({ parserId: 'txt', parserVersion: 'txt@1', ext: 'txt' })

  const table = buildRouteTable({
    platform: 'ios',
    host: { formats: ['txt'], engineVersion: 'xberg-1.5.5' },
    nativePorts: [nativeTxt],
    fallbackPorts: [fallbackTxt],
  })
  const routed = createRoutedParserRegistry({ table, legacyParsers: [fallbackTxt], cache })

  await assert.rejects(routed.parse(inputOf('a.txt')), (error) => error === boom)
  assert.equal(nativeTxt.calls, 1)
  assert.equal(fallbackTxt.calls, 0, '失败不许悄悄换降级引擎')
  assert.equal(cache.keys.length, 0, '失败不许写缓存')
})

test('RR-04 | 未声明的格式保持既有行为：原样交给旧扁平表（含它的错误语义）', async () => {
  const cache = recordingCache()
  const sentinel = new Error('legacy-flat-table')
  const legacyPort = {
    parserId: 'docx',
    parserVersion: 'docx@1',
    calls: 0,
    accepts: () => true,
    parse: async () => {
      legacyPort.calls += 1
      throw sentinel
    },
  }
  // 一个原生格式都没登记：整张表都是 unsupported
  const table = buildRouteTable({ host: null, fallbackPorts: [] })
  assert.equal(table.routes.length, 0)

  const routed = createRoutedParserRegistry({ table, legacyParsers: [legacyPort], cache })
  await assert.rejects(routed.parse(inputOf('a.txt')), (error) => error === sentinel)
  assert.equal(legacyPort.calls, 1)
})

test('RR-05 | 路由与端口能力矛盾：报名字错误，绝不改判给降级端口', async () => {
  const cache = recordingCache()
  // 宿主声明 txt，但它的端口实际只接 .md —— 表和端口对不上
  const liar = fakePort({ parserId: `${NATIVE_PARSER_ID_PREFIX}txt`, parserVersion: 'native-txt@1', ext: 'md' })
  const fallbackTxt = fakePort({ parserId: 'txt', parserVersion: 'txt@1', ext: 'txt' })

  const table = buildRouteTable({
    platform: 'ios',
    host: { formats: ['txt'], engineVersion: 'xberg-1.5.5' },
    nativePorts: [liar],
    fallbackPorts: [fallbackTxt],
  })
  const routed = createRoutedParserRegistry({ table, legacyParsers: [fallbackTxt], cache })

  await assert.rejects(routed.parse(inputOf('a.txt')), /不接收这个文件|不允许静默换端口/)
  assert.equal(liar.calls, 0)
  assert.equal(fallbackTxt.calls, 0)
})

test('RR-06 | 公共工厂不变：无宿主时仍然逐字节走旧路径，缓存键取端口自己的版本', async () => {
  const parser = createAttachmentParser()
  assert.equal(parser.mode, 'fallback')
  assert.ok(parser.parsers.some((port) => port.parserId === 'txt'))

  const out = await parser.parse({ bytes: utf8('你好'), name: 'a.txt', mimeType: 'text/plain', sha256: SHA })
  assert.equal(out.document.text, '你好')
  assert.equal(out.document.parserId, 'txt')
  assert.equal(out.document.parserVersion, 'txt@1')
  assert.equal(out.via, 'fallback')
  assert.equal(out.cached, false)
  assert.ok(out.cacheKey.startsWith(`${SHA}@`), '缓存键 = sha256@版本')
  assert.ok(out.cacheKey.includes('txt@1'))
})
