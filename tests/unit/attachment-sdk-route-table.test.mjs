// [layer: unit | 依赖: 无（纯函数 + 仓内既有解析器端口） | 耗时: <300ms]
// 组合路由表：**(平台 × 格式) → 由哪个引擎产出正文**。这里钉的是四条裁决规则，
// 不是「某个解析器能不能抽对正文」（那是各端口自己的测试）。
//
//   node --test tests/unit/attachment-sdk-route-table.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const routeModule = await loadTsModule('packages/attachment-sdk/src/internal/routeTable.ts')
const nativeModule = await loadTsModule('packages/attachment-sdk/src/adapters/native.ts')
const parsersModule = await loadTsModule('packages/infrastructure/src/parsers/index.ts')

const { buildRouteTable, routeOf, isSilentCrossEngine, ALL_NATIVE_FORMATS } = routeModule
const { NATIVE_PARSER_ID_PREFIX, nativeParserVersionOf } = nativeModule
const { DEFAULT_PARSERS } = parsersModule

const ENGINE = 'xberg-1.5.5'
const hostOf = (formats) => ({ formats, engineVersion: ENGINE })
const fallbackTable = () => buildRouteTable({ host: null, fallbackPorts: DEFAULT_PARSERS })
const nativeTable = () => buildRouteTable({ host: hostOf(['pdf', 'md', 'txt']), fallbackPorts: DEFAULT_PARSERS })
const versionOf = (parserId) => DEFAULT_PARSERS.find((port) => port.parserId === parserId)?.parserVersion

test('ROUTE-01 | 没有宿主：一切归降级端口，版本取该端口自己的 parserVersion', () => {
  const table = fallbackTable()
  assert.equal(table.nativeFormats.length, 0)

  for (const format of ['txt', 'pdf', 'docx', 'doc']) {
    const decision = routeOf(table, format)
    assert.ok(decision !== undefined, `${format} 应当有路由`)
    assert.equal(decision.engine, 'fallback')
    // 版本必须与**那个端口自己**声明的一致（不是引擎版本，也不是猜的）
    assert.equal(decision.expectedParserVersion, versionOf(decision.parserId))
    assert.ok(DEFAULT_PARSERS.some((port) => port.parserId === decision.parserId))
  }
})

test('ROUTE-02 | 宿主声明了某格式：该格式归原生，未声明的仍走降级（按格式裁决，不按顺序碰运气）', () => {
  const table = nativeTable()

  for (const format of ['pdf', 'md', 'txt']) {
    const decision = routeOf(table, format)
    assert.equal(decision.engine, 'native', `${format} 宿主已声明`)
    assert.equal(decision.parserId, `${NATIVE_PARSER_ID_PREFIX}${format}`)
    // 原生版本随宿主引擎走：引擎升级 ⇒ 版本变 ⇒ 旧缓存自然失效
    assert.equal(decision.expectedParserVersion, nativeParserVersionOf(format, ENGINE))
  }

  const docx = routeOf(table, 'docx')
  assert.equal(docx.engine, 'fallback', '宿主没声明 docx，不许硬塞给原生')
  assert.equal(docx.expectedParserVersion, versionOf(docx.parserId))
})

test('ROUTE-03 | 独立替换 + 版本隔离：换引擎缓存键就变，换回原引擎又能命中原来的键', () => {
  const sha256 = 'b'.repeat(64)
  const keyOf = (parserVersion) => `${sha256}@${parserVersion}`

  const nativeTxt = routeOf(nativeTable(), 'txt')
  const fallbackTxt = routeOf(fallbackTable(), 'txt')

  // 同一份字节、同一格式，两个引擎版本不同 ⇒ 两个不同的缓存键（互不污染）
  assert.notEqual(nativeTxt.expectedParserVersion, fallbackTxt.expectedParserVersion)
  assert.notEqual(keyOf(nativeTxt.expectedParserVersion), keyOf(fallbackTxt.expectedParserVersion))

  // 切回旧路径：版本相同 ⇒ 键相同 ⇒ 旧的降级正文照旧能命中，不会被原生那次覆盖
  assert.equal(keyOf(fallbackTxt.expectedParserVersion), keyOf(routeOf(fallbackTable(), 'txt').expectedParserVersion))

  // 引擎版本变了但端口版本没变时，键**不该**跟着变（engineVersion 不进键）
  const bumpedEngine = buildRouteTable({
    host: { formats: ['txt'], engineVersion: `${ENGINE}-next` },
    fallbackPorts: DEFAULT_PARSERS,
  })
  assert.notEqual(routeOf(bumpedEngine, 'txt').expectedParserVersion, nativeTxt.expectedParserVersion)
  assert.equal(routeOf(bumpedEngine, 'docx').expectedParserVersion, routeOf(nativeTable(), 'docx').expectedParserVersion)
})

test('ROUTE-04 | 失败不静默跨引擎：原生路由一律不声明跨引擎，跨了必须可判定', () => {
  const table = nativeTable()
  // 全表（含降级路由）都不允许「失败后换引擎接手」
  for (const decision of table.routes) {
    assert.equal(decision.crossEngineOnFailure, false, `${decision.format} 不许静默跨引擎`)
  }

  const nativeTxt = routeOf(table, 'txt')
  // 路由说归原生，正文却出自降级端口 ⇒ 判定为跨引擎（工厂据此发诊断）
  assert.equal(isSilentCrossEngine(nativeTxt, 'txt'), true)
  assert.equal(isSilentCrossEngine(nativeTxt, `${NATIVE_PARSER_ID_PREFIX}txt`), false)

  const fallbackDocx = routeOf(table, 'docx')
  assert.equal(isSilentCrossEngine(fallbackDocx, 'docx'), false, '本来就该降级，不算跨引擎')
})

test('ROUTE-05 | 切回旧原路径：宿主缺席时同一格式的裁决与（降级分支）逐项一致', () => {
  const withHost = nativeTable()
  const withoutHost = fallbackTable()

  // docx 两种情况都该归降级，且端口与版本完全相同 —— 「关掉 SDK 就是旧路径」在同一张表里可读
  const a = routeOf(withHost, 'docx')
  const b = routeOf(withoutHost, 'docx')
  assert.equal(a.parserId, b.parserId)
  assert.equal(a.expectedParserVersion, b.expectedParserVersion)

  assert.ok(withoutHost.routes.every((decision) => decision.engine === 'fallback'))
})

test('ROUTE-06 | 不漏格式：每个格式要么有路由、要么明确列进 unsupported（md 缺口按实况记录）', () => {
  for (const table of [fallbackTable(), nativeTable()]) {
    const covered = new Set([...table.routes.map((decision) => decision.format), ...table.unsupported])
    for (const format of ALL_NATIVE_FORMATS) {
      assert.ok(covered.has(format), `${format} 既没路由也没进 unsupported`)
    }
    // 不兜底成 txt：unsupported 的格式不许偷偷有路由
    for (const format of table.unsupported) {
      assert.equal(routeOf(table, format), undefined)
    }
  }
})
