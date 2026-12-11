// [layer: unit | 依赖: 无（stub 掉生产装配的 sha256） | 耗时: <300ms]
// 回滚可控性：证明 `isAttachmentSdkEnabled() === false` 时，客户端装配点拿到的**就是**
// `DEFAULT_PARSERS`（docx / pdf / txt），而且这个动作是可逆的。
//
// 被测对象是客户端薄适配层本体（apps/mobile/src/shell/adapters/chatAttachmentParser.ts），
// 不是 SDK 自测 —— SDK 自己绿了不代表装配点回到了旧路径，这条用例专门堵这个缺口。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/attachment-sdk-rollback-toggle.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

// productionAssembly 会拉进整个生产装配（react-native / expo），单测里必须替身掉
installTsResolve({
  stubs: {
    './productionAssembly.js': 'packages/attachment-sdk/__tests__/stub-productionAssembly.mjs',
  },
})

const toggle = await loadTsModule('apps/mobile/src/shell/adapters/attachmentSdkToggle.ts')
const adapter = await loadTsModule('apps/mobile/src/shell/adapters/chatAttachmentParser.ts')
const parsersModule = await loadTsModule('packages/infrastructure/src/parsers/index.ts')

const { DEFAULT_PARSERS } = parsersModule
const {
  isAttachmentSdkEnabled,
  registerNativeAttachmentHost,
  resetAttachmentSdkToggle,
  setAttachmentSdkEnabled,
  subscribeAttachmentSdkToggle,
} = toggle
const { createPickedFileParser, lastAttachmentParserMode, lastAttachmentParserSnapshot, parsedFileOf } = adapter

const fakeHost = {
  engineVersion: 'xberg-1.5.5',
  formats: ['pdf'],
  parse: async () => ({ ok: true, format: 'pdf', text: '假原生正文', warnings: [] }),
}

test('RBT-A1 默认开：初值与 reset 后的值一致（都是 true），无宿主时装配出的仍是 DEFAULT_PARSERS 那三件', () => {
  resetAttachmentSdkToggle()
  // 默认值与 reset 回落值必须是同一个：曾经初值 true、reset 设 false，复位后行为就变了。
  assert.equal(isAttachmentSdkEnabled(), true)
  createPickedFileParser()
  const snapshot = lastAttachmentParserSnapshot()
  // 默认「开」不等于「走原生」：没有宿主时 auto 自己降级，对外仍是旧路径（逐字节一致）。
  assert.equal(lastAttachmentParserMode(), 'fallback')
  assert.equal(snapshot.mode, 'fallback')
  assert.equal(snapshot.engineVersion, 'repo-js@1')
  assert.deepEqual(snapshot.parserIds, DEFAULT_PARSERS.map((entry) => entry.parserId))
  assert.deepEqual(snapshot.parserIds, ['docx', 'doc', 'pdf', 'txt'])
  assert.deepEqual(snapshot.parserVersions, ['docx@1', 'doc@1', 'pdf@0', 'txt@1'])
})

test('RBT-A2 打开但无宿主：仍是旧路径（auto 自行降级），不会凭空多出一个端口', () => {
  resetAttachmentSdkToggle()
  setAttachmentSdkEnabled(true)
  createPickedFileParser()
  const snapshot = lastAttachmentParserSnapshot()
  assert.equal(snapshot.mode, 'fallback')
  assert.deepEqual(snapshot.parserIds, ['docx', 'doc', 'pdf', 'txt'])
})

test('RBT-A3 打开 + 登记宿主：原生端口排在最前，降级端口仍在表里兜底', () => {
  resetAttachmentSdkToggle()
  setAttachmentSdkEnabled(true)
  registerNativeAttachmentHost(fakeHost)
  createPickedFileParser()
  const snapshot = lastAttachmentParserSnapshot()
  assert.equal(snapshot.mode, 'native')
  assert.equal(snapshot.engineVersion, 'xberg-1.5.5')
  assert.deepEqual(snapshot.parserIds, ['xberg-pdf', 'docx', 'doc', 'pdf', 'txt'])
})

test('RBT-A4 关回去：立刻回到旧路径（回滚不需要重打包，也不用改调用点）', () => {
  resetAttachmentSdkToggle()
  setAttachmentSdkEnabled(true)
  registerNativeAttachmentHost(fakeHost)
  createPickedFileParser()
  assert.equal(lastAttachmentParserMode(), 'native')

  setAttachmentSdkEnabled(false)
  createPickedFileParser()
  const snapshot = lastAttachmentParserSnapshot()
  assert.equal(snapshot.mode, 'fallback')
  assert.deepEqual(snapshot.parserIds, ['docx', 'doc', 'pdf', 'txt'])
  assert.deepEqual(snapshot.parserVersions, ['docx@1', 'doc@1', 'pdf@0', 'txt@1'])
})

test('RBT-A4b 关回去后实际读取文件也不能触发仍登记的宿主', async () => {
  resetAttachmentSdkToggle()
  let calls = 0
  registerNativeAttachmentHost({
    engineVersion: 'builtin-text-1',
    formats: ['txt'],
    parse: async () => { calls++; return { ok: true, format: 'txt', text: 'native only', warnings: [] } },
  })
  const file = { uri: 'blob:rollback', file: new Blob(['rollback text']), name: 'a.txt', mimeType: 'text/plain' }
  try {
    setAttachmentSdkEnabled(true)
    assert.equal((await createPickedFileParser()(file)).text, 'native only')
    setAttachmentSdkEnabled(false)
    const parsed = await createPickedFileParser()(file)
    assert.equal(parsed.text, 'rollback text')
    assert.equal(parsed.parserVersion, 'txt@1')
    assert.equal(calls, 1)
  } finally {
    resetAttachmentSdkToggle()
  }
})

test('RBT-A4c Markdown: BOM、CRLF、标题和代码块在开/关两路都保留正文语义', async () => {
  resetAttachmentSdkToggle()
  const markdown = '# 标题\n\n```ts\nconst value = 1\n```\n'
  const file = { uri: 'blob:markdown', file: new Blob([`\uFEFF${markdown.replaceAll('\n', '\r\n')}`]), name: 'a.md', mimeType: 'application/octet-stream' }
  try {
    for (const enabled of [false, true]) {
      setAttachmentSdkEnabled(enabled)
      const parsed = await createPickedFileParser()(file)
      assert.equal(parsed.text, markdown)
      assert.equal(parsed.parserVersion, 'txt@1')
    }
  } finally {
    resetAttachmentSdkToggle()
  }
})

test('RBT-A6 订阅契约：只在值真的变化时通知、复位也能被听见、退订后不再收到', () => {
  // 这条守的是「关开关能不能当场生效」：解析器只在构造时读开关，所以 UI 必须靠这个广播
  // 才知道要重建（`useChatAttachments.ts` 的 useMemo 依赖）。广播不发 = 回滚不生效。
  resetAttachmentSdkToggle()
  assert.equal(isAttachmentSdkEnabled(), true)

  const seen = []
  const unsubscribe = subscribeAttachmentSdkToggle(() => {
    seen.push(isAttachmentSdkEnabled())
  })

  setAttachmentSdkEnabled(false) // true → false：通知
  setAttachmentSdkEnabled(false) // 无变化：不通知（否则白刷一遍渲染）
  setAttachmentSdkEnabled(true) // false → true：通知
  assert.deepEqual(seen, [false, true])

  resetAttachmentSdkToggle() // 已经是默认值：不通知
  assert.deepEqual(seen, [false, true])

  unsubscribe()
  setAttachmentSdkEnabled(false) // 退订后不再收到
  assert.deepEqual(seen, [false, true])
  resetAttachmentSdkToggle()
})

test('RBT-A5 解析器工厂返回形状：text/sha256 逐字节不变，parserVersion 是显式可选第三键', async () => {
  resetAttachmentSdkToggle()
  const file = new Blob(['回滚路径正文'])
  try {
    const parsePickedFile = createPickedFileParser()
    const parsed = await parsePickedFile({ uri: 'blob:document', file, name: 'a.txt', mimeType: 'text/plain' })
    // 正例：回滚路径的 txt 解析器会自报版本 → 三键，且版本就是**该解析器自己的**版本
    //（不写死常量：直接对着 DEFAULT_PARSERS 里那条比，免得两处各记一份）。
    const txt = DEFAULT_PARSERS.find((entry) => entry.parserId === 'txt')
    assert.deepEqual(Object.keys(parsed).sort(), ['parserVersion', 'sha256', 'text'])
    assert.equal(parsed.parserVersion, txt?.parserVersion)

    // 两个老键的口径一个字节都没变：调用方照旧只读它们
    assert.equal(parsed.text, '回滚路径正文')
    assert.equal(typeof parsed.sha256, 'string')
    assert.equal(parsed.sha256.length, 64)
  } finally {
    resetAttachmentSdkToggle()
  }
})

test('RBT-A5b 反例：解析器不报版本时**不加**第三键，形状回到 text + sha256', () => {
  const document = { text: '正文', sha256: 'a'.repeat(64) }

  // 没报版本：老形状（两键），调用方走默认槽
  assert.deepEqual(Object.keys(parsedFileOf(document)).sort(), ['sha256', 'text'])
  // 空串也不算“有版本”：不许塞一个空键进去
  assert.deepEqual(Object.keys(parsedFileOf({ ...document, parserVersion: '' })).sort(), ['sha256', 'text'])
  // 报了版本才加键，且原样搬运
  assert.deepEqual(parsedFileOf({ ...document, parserVersion: 'txt@1' }), {
    text: '正文',
    sha256: 'a'.repeat(64),
    parserVersion: 'txt@1',
  })
})
