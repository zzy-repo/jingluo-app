// [layer: unit | 依赖: 无（纯函数 + fake 宿主） | 耗时: <300ms]
// 原生身份：端口 id 与 parserVersion 必须**如实**说出是哪个引擎产出的。
// 历史实现把所有原生端口都叫 `xberg-<format>`，于是 Calamine 解的 xlsx 也被记成 Xberg —— 这类
// 误记会直接进 `attachment_texts.parser_version` 与缓存键，事后无法分辨。
//
//   node --test tests/unit/attachment-sdk-native-identity.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const engineModule = await loadTsModule('packages/attachment-sdk/src/internal/engineVersion.ts')
const nativeModule = await loadTsModule('packages/attachment-sdk/src/adapters/native.ts')
const routeModule = await loadTsModule('packages/attachment-sdk/src/internal/routeTable.ts')
const sdkIndex = await loadTsModule('packages/attachment-sdk/src/index.ts')

const { engineFamilyOf, parseEngineVersionTable, engineVersionOf, requireEngineVersionOf } = engineModule
const { NATIVE_PARSER_ID_PREFIX, nativeParserIdOf, nativeParserVersionOf, createNativeParserPorts } = nativeModule
const { buildRouteTable, routeOf, isSilentCrossEngine } = routeModule
const { createAttachmentParser } = sdkIndex

const CALAMINE = 'calamine-0.39.0'
const BUILTIN = 'builtin-text-1'
/** native-build 给的 android 矩阵（xls 已撤回），按「格式=版本」编码进公有字段 engineVersion。 */
const ANDROID_MAP = `xlsx=${CALAMINE};txt=${BUILTIN};md=${BUILTIN}`

const hostOf = (engineVersion, formats) => ({
  formats,
  engineVersion,
  parse: async (request) => ({ ok: true, format: 'xlsx', text: '正文', warnings: [], request }),
})

test('ID-01 | 家族名从版本推：去尾部语义版本段，推不出就退成 native', () => {
  assert.equal(engineFamilyOf('xberg-1.5.5'), 'xberg')
  assert.equal(engineFamilyOf('calamine-0.39.0'), 'calamine')
  assert.equal(engineFamilyOf('builtin-text-1'), 'builtin-text')
  assert.equal(engineFamilyOf('anydoc-0.1.9'), 'anydoc')
  assert.equal(engineFamilyOf('xberg-1.5.5-rc.1'), 'xberg')
  // 推不出合法标识符 / 是原生错误串 ⇒ 中性名，绝不猜成某个具体引擎
  assert.equal(engineFamilyOf('ERR:no-capability:engine-not-built'), 'native')
  assert.equal(engineFamilyOf('   '), 'native')
})

test('ID-02 | 编码：标量向后兼容，映射逐格式取值，坏项直接抛', () => {
  // 标量 = 老 Xberg 形态
  assert.equal(parseEngineVersionTable('xberg-1.5.5'), undefined)
  assert.equal(engineVersionOf('xberg-1.5.5', 'pdf'), 'xberg-1.5.5')

  const table = parseEngineVersionTable(ANDROID_MAP)
  assert.equal(table.get('xlsx'), CALAMINE)
  assert.equal(engineVersionOf(ANDROID_MAP, 'txt'), BUILTIN)
  assert.equal(engineVersionOf(ANDROID_MAP, 'pdf'), undefined, '表里没有 pdf 就是没有')

  // ERR: 前缀算「没有版本」，绝不拼进 parserVersion
  assert.equal(engineVersionOf('pdf=ERR:no-capability:engine-not-built', 'pdf'), undefined)
  // 标量形式给了空串：同样视为没有版本（不猜成任何引擎）
  assert.equal(engineVersionOf('   ', 'txt'), undefined)

  assert.throws(() => parseEngineVersionTable('xlsx=calamine-0.39.0;garbage'), /解析不了|缺格式/)
  // 映射里写了 key 却不给版本 = 坏项，直接抛（不许当成「没有版本」糊过去）
  assert.throws(() => parseEngineVersionTable('txt= '), /缺格式或缺版本/)
})

test('ID-08 | 映射表拒重复键与不认识的格式名：歧义必须炸，不许后者悄悄覆盖', () => {
  // 重复 key：两个版本谁覆盖谁都是静默丢信息
  assert.throws(
    () => parseEngineVersionTable('txt=builtin-text-1;txt=builtin-text-2'),
    /出现了两次|重复即歧义/,
  )
  // 拼错的格式名：会让某个格式「看起来配了版本」，必须报错而不是默默忽略
  assert.throws(() => parseEngineVersionTable('xlsx2=calamine-0.39.0'), /不认识/)
  // 合法映射仍然照常（对照组，证明上面两条不是把所有表都拒了）
  assert.equal(parseEngineVersionTable('xlsx=calamine-0.39.0;txt=builtin-text-1').get('txt'), BUILTIN)
})

test('ID-03 | Calamine 的 xlsx 与 builtin-text 的 txt/md：id 与版本都如实', () => {
  const host = hostOf(ANDROID_MAP, ['xlsx', 'txt', 'md'])
  const ports = createNativeParserPorts(host)
  const byFormat = Object.fromEntries(ports.map((port) => [port.parserId, port.parserVersion]))

  assert.deepEqual(byFormat, {
    'calamine-xlsx': `calamine-xlsx@${CALAMINE}`,
    'builtin-text-txt': `builtin-text-txt@${BUILTIN}`,
    'builtin-text-md': `builtin-text-md@${BUILTIN}`,
  })
  // 一个 xberg 的影子都不许有
  assert.ok(ports.every((port) => !port.parserId.startsWith(NATIVE_PARSER_ID_PREFIX)))
})

test('ID-04 | Xberg 遗留路径仍逐字节一致（只在 engineVersion 说 xberg 时）', () => {
  const host = hostOf('xberg-1.5.5', ['pdf'])
  const [port] = createNativeParserPorts(host)

  assert.equal(port.parserId, 'xberg-pdf')
  assert.equal(port.parserVersion, 'xberg-pdf@xberg-1.5.5')
  // 历史常量与推导结果一致（这正是「保留 xberg id」的意思，不是继续写死）
  assert.equal(port.parserId, `${NATIVE_PARSER_ID_PREFIX}pdf`)
  assert.equal(nativeParserIdOf('pdf', 'xberg-1.5.5'), 'xberg-pdf')
  assert.equal(nativeParserVersionOf('pdf', 'xberg-1.5.5'), 'xberg-pdf@xberg-1.5.5')
})

test('ID-05 | 声明即承诺：声明了却不给该格式的版本 ⇒ 抛，不猜', () => {
  assert.throws(() => requireEngineVersionOf(ANDROID_MAP, 'pdf'), /声明了 pdf/)
  assert.throws(() => createNativeParserPorts(hostOf(ANDROID_MAP, ['xlsx', 'pdf'])), /声明了 pdf/)
  // ERR 值同样视为没有版本
  assert.throws(() => requireEngineVersionOf('pdf=ERR:no-engine', 'pdf'), /声明了 pdf/)
})

test('ID-06 | 跨引擎判定改为精确比较 route.parserId（不再前缀嗅探）', () => {
  const table = buildRouteTable({ platform: 'android', host: hostOf(ANDROID_MAP, ['xlsx']), fallbackPorts: [] })
  const route = routeOf(table, 'xlsx')

  assert.equal(route.parserId, 'calamine-xlsx')
  assert.equal(route.expectedParserVersion, `calamine-xlsx@${CALAMINE}`)
  // 预期端口产出的不算跨引擎（旧前缀嗅探会把 calamine-xlsx 误判成「非原生」）
  assert.equal(isSilentCrossEngine(route, 'calamine-xlsx'), false)
  // 换成任何别的引擎产出的都算跨引擎，包括 xberg
  assert.equal(isSilentCrossEngine(route, 'xberg-xlsx'), true)
  assert.equal(isSilentCrossEngine(route, 'xlsx'), true)
})

test('ID-07 | 工厂端到端：同一张 android 表产出的端口名如实，xberg 表仍是 xberg', () => {
  const android = createAttachmentParser({ host: hostOf(ANDROID_MAP, ['xlsx', 'txt', 'md']) })
  const ids = android.parsers.map((port) => port.parserId)
  assert.ok(ids.includes('calamine-xlsx'))
  assert.ok(ids.includes('builtin-text-txt'))
  assert.ok(!ids.includes('xberg-xlsx'))
  assert.equal(android.mode, 'native')

  const legacy = createAttachmentParser({ host: hostOf('xberg-1.5.5', ['pdf']) })
  assert.ok(legacy.parsers.some((port) => port.parserId === 'xberg-pdf'))
})
