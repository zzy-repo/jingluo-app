// [layer: unit | 依赖: 无（端口替身全部内置） | 耗时: <2s]
// W8-07：F04 models / F10 settings / F11 memory 三个业务模块的门禁用例。
//
// 覆盖任务书点名的四条：
//   1. A24：两会话相同 key 记忆不串号（负向对照 = 给会话 A 写记忆后读会话 B 必须为空）
//   2. 清理派生记忆不删用户原文，且派生记忆可重建
//   3. 凭证按来源隔离，不串槽
//   4. D06：能力矩阵只读目录真源，模块里没有常量副本（附故意违规样例的负向对照）
//
// 所有模块都经端口替身跑（ports/fake.ts），不打网络、不碰 localStorage/IndexedDB。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/w8-07-feat-models-settings-memory.test.mjs
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()

const models = await loadTsModule('src/features/models/index.ts')
const settings = await loadTsModule('src/features/settings/index.ts')
const memory = await loadTsModule('src/features/memory/index.ts')

// ─────────────────────────── F04 models ───────────────────────────

/** 来源事实由目录提供（真源 = providers.ts + config/），用例这里只扮演「目录」 */
const SOURCE_LOCKED = {
  sourceId: 'src-a',
  protocol: 'anthropic',
  auth: 'x-api-key',
  userFields: [],
  defaults: { baseUrl: 'https://a.example', model: 'model-a' },
  capabilities: { chat: true, thinking: true },
  locked: true,
}

const SOURCE_EDITABLE = {
  sourceId: 'src-b',
  protocol: 'openai',
  auth: 'bearer',
  userFields: ['baseUrl', 'model'],
  defaults: {},
  capabilities: { chat: true, thinking: false },
  locked: false,
}

test('F04 凭证按来源隔离：只给 A 存 Key，探测 B 必须 fail-closed 而不是借用 A 的', async () => {
  const fake = models.createModelsFake([SOURCE_LOCKED, SOURCE_EDITABLE])
  fake.secrets.set('src-a', 'key-A-secret')

  const ok = await models.probe(fake.deps, { sourceId: 'src-a' })
  assert.equal(ok.ok, true)
  assert.equal(ok.sourceId, 'src-a')

  await assert.rejects(
    () => models.probe(fake.deps, { sourceId: 'src-b', model: 'm-b', baseUrl: 'https://b.example' }),
    (err) => {
      assert.equal(err.code, 'credential-missing')
      return true
    }
  )

  // 传输层只见过一次请求，且带的是 A 自己的槽里的 Key
  assert.equal(fake.probeCalls.length, 1)
  assert.equal(fake.probeCalls[0].sourceId, 'src-a')
  assert.equal(fake.probeCalls[0].secret, 'key-A-secret')
  // 返回值里不允许出现 Key 真值
  assert.equal(JSON.stringify(ok).includes('key-A-secret'), false)
})

test('F04 listSources 不回传 Key 真值，能力位名字来自目录', async () => {
  const fake = models.createModelsFake([SOURCE_LOCKED, SOURCE_EDITABLE])
  fake.secrets.set('src-a', 'key-A-secret')

  const list = await models.listSources(fake.deps)
  assert.deepEqual(
    list.map((item) => [item.sourceId, item.hasCredential]),
    [
      ['src-a', true],
      ['src-b', false],
    ]
  )
  assert.equal(JSON.stringify(list).includes('key-A-secret'), false)
  assert.deepEqual(list[0].enabledCapabilities, ['chat', 'thinking'])
  assert.deepEqual(list[1].enabledCapabilities, ['chat'])
})

test('F04 能力矩阵原样回传目录：不补默认键，未知来源拒绝', async () => {
  const fake = models.createModelsFake([SOURCE_LOCKED])
  const snapshot = await models.resolveCapabilities(fake.deps, 'src-a')
  assert.deepEqual(Object.keys(snapshot.capabilities).sort(), ['chat', 'thinking'])
  // 缺键 = 不支持（不乐观假设）
  assert.equal(models.capabilityOf(snapshot, 'search'), false)
  assert.equal(models.capabilityOf(snapshot, 'chat'), true)

  await assert.rejects(
    () => models.resolveCapabilities(fake.deps, 'src-nope'),
    (err) => {
      assert.equal(err.code, 'source-unknown')
      return true
    }
  )
})

test('F04 select：内置钉死来源拒绝自填，当前选择只落一份', async () => {
  const fake = models.createModelsFake([SOURCE_LOCKED, SOURCE_EDITABLE])

  const picked = await models.select(fake.deps, { sourceId: 'src-a' })
  assert.deepEqual(picked, {
    sourceId: 'src-a',
    baseUrl: 'https://a.example',
    model: 'model-a',
    explicitModel: false,
  })

  await assert.rejects(
    () => models.select(fake.deps, { sourceId: 'src-a', model: 'self-written' }),
    (err) => {
      assert.equal(err.code, 'field-not-allowed')
      return true
    }
  )
  // 该来源要求用户填的字段没有内置缺省 → 明确拒绝，而不是发一个空模型出去
  await assert.rejects(
    () => models.select(fake.deps, { sourceId: 'src-b' }),
    (err) => {
      assert.equal(err.code, 'field-required')
      return true
    }
  )

  const editable = await models.select(fake.deps, {
    sourceId: 'src-b',
    model: 'm-b',
    baseUrl: 'https://b.example',
  })
  assert.equal(editable.explicitModel, true)
  const current = await models.currentSelection(fake.deps)
  assert.deepEqual(current, editable)
  assert.equal(fake.savedSelections.length, 2)
})

/** 目录常量的副本长什么样：渠道名、caps 字面表、「某能力位 = true」 */
const COPIED_CONSTANT_PATTERNS = [
  /['"](deepseek|anthropic|openai|ours)['"]/u,
  /\bcaps\s*:\s*\{/u,
  /\bthinking\s*:\s*(?:true|false)/u,
]

const stripComments = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/\/\/[^\n]*/gu, '')

const scanCopiedConstants = (source) => {
  const code = stripComments(source)
  return COPIED_CONSTANT_PATTERNS.filter((pattern) => pattern.test(code)).map((pattern) =>
    String(pattern)
  )
}

/**
 * 唯一例外：`domain/protocolDetect.ts`（W13-03 协议自动适配）。
 *
 * 那里的 `'anthropic'` 是**线协议名**（与 `'openai-compatible'` 二选一，决定请求体格式），
 * 不是渠道名。渠道清单（deepseek / anthropic / openai / ours 这些来源）仍只能来自目录端口；
 * 协议判定本身就是这两个协议值的真源，没有别处可以 import（models 模块按 D06 不许 import providers.ts）。
 *
 * 例外是**按文件 + 按字面量**的精确放行，不是整文件豁免：
 *   · 只抹掉 `'anthropic'` 这一个协议名，其余三种渠道名（deepseek / openai / ours）与另外两条规则照样扫；
 *   · 只对这一个文件生效，别的文件写 `'anthropic'` 仍然命中。
 */
const PROTOCOL_LITERAL_EXCEPTIONS = new Map([
  // #187（pool/gates）：protocolDetect.ts 已改引渠道常量，不再出现 'anthropic' 字面量，原例外条目按本测试要求删除
])

const scanCopiedConstantsIn = (relative, source) => {
  const exceptions = PROTOCOL_LITERAL_EXCEPTIONS.get(relative) ?? []
  const masked = exceptions.reduce((text, pattern) => text.replace(pattern, "'__protocol__'"), source)
  return scanCopiedConstants(masked)
}

const listTsFiles = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) {
      return listTsFiles(full)
    }
    return full.endsWith('.ts') ? [full] : []
  })

test('D06 features/models 里没有渠道常量副本（负向对照：违规样例必须被报出）', () => {
  const files = listTsFiles(path.join(ROOT, 'src/features/models'))
  assert.equal(files.length > 0, true)
  for (const file of files) {
    const relative = path.relative(ROOT, file).split(path.sep).join('/')
    assert.deepEqual(scanCopiedConstantsIn(relative, readFileSync(file, 'utf8')), [], `${file} 出现了目录常量的副本`)
  }

  // 例外条目不能虚挂：列出的文件必须存在，且确实还在用那个协议名（不用了就该删条目）
  for (const [relative, patterns] of PROTOCOL_LITERAL_EXCEPTIONS) {
    const source = readFileSync(path.join(ROOT, relative), 'utf8')
    for (const pattern of patterns) {
      assert.equal(new RegExp(pattern.source, 'u').test(source), true, `${relative} 已不再使用 ${pattern}，请删除这条例外`)
    }
  }

  // 例外只放行协议名：同一个文件里若出现别的渠道名，必须照样报出
  const leaked = "export const P = 'anthropic'\nconst fallback = 'deepseek'"
  assert.equal(
    scanCopiedConstantsIn('src/features/models/domain/protocolDetect.ts', leaked).length,
    1,
    '负向对照失败：例外文件里的其它渠道名没被报出（例外放得太宽）',
  )
  // 例外只对这一个文件：别的文件写 anthropic 必须照样命中
  assert.equal(
    scanCopiedConstantsIn('src/features/models/domain/other.ts', "const p = 'anthropic'").length,
    1,
    '负向对照失败：例外泄漏到了别的文件',
  )

  // 负向对照：同一套判定喂一段故意违规的源码，必须命中
  const violating = [
    "const kind = 'deepseek'",
    'const spec = { sourceId: "x", caps: { chat: true }, thinking: true }',
  ].join('\n')
  assert.equal(scanCopiedConstants(violating).length >= 2, true)
  // 注释里提到渠道名不算违规（否则文档就不得不含糊其辞）
  assert.deepEqual(scanCopiedConstants('// 协议标识 anthropic / openai 由目录给'), [])
})

// ─────────────────────────── F10 settings ───────────────────────────

test('F10 缺省 vs 显式：未写过是 default，update 后是 explicit，恢复默认是删键', async () => {
  const fake = settings.createSettingsFake()
  const spec = { key: 'ui.theme', defaultValue: 'system', codec: settings.jsonCodec(), owner: 'settings' }

  assert.deepEqual(await settings.get(fake.deps, spec), { status: 'default', value: 'system' })

  assert.deepEqual(await settings.update(fake.deps, spec, 'dark'), { status: 'explicit', value: 'dark' })
  assert.equal(fake.raw.has('ui.theme'), true)
  assert.deepEqual(await settings.get(fake.deps, spec), { status: 'explicit', value: 'dark' })

  assert.deepEqual(await settings.restoreDefault(fake.deps, spec), {
    status: 'default',
    value: 'system',
  })
  // 恢复默认 = 删键，不是把缺省值写回去（否则「没动过」和「显式等于缺省」又混在一起）
  assert.equal(fake.raw.has('ui.theme'), false)
})

test('F10 不重复保存：模型 / 账户拥有的键必须拒绝写入', async () => {
  const fake = settings.createSettingsFake()
  for (const owner of ['models', 'accounts']) {
    const spec = { key: `${owner}.current`, defaultValue: '', codec: settings.jsonCodec(), owner }
    await assert.rejects(
      () => settings.update(fake.deps, spec, 'x'),
      (err) => {
        assert.equal(err.code, 'not-owned')
        return true
      }
    )
  }
  assert.equal(fake.raw.size, 0)
})

test('F10 损坏值不静默降级：get 返回 corrupt，resolvePrompt 抛错而不是顶掉用户指令', async () => {
  const fake = settings.createSettingsFake([['chat.customInstruction', '{not json']])
  const spec = { key: 'chat.customInstruction', defaultValue: '', codec: settings.jsonCodec(), owner: 'settings' }

  const state = await settings.get(fake.deps, spec)
  assert.equal(state.status, 'corrupt')

  assert.throws(
    () => settings.resolvePrompt({ builtinInstruction: '内置文案', customInstruction: state }),
    (err) => {
      assert.equal(err.code, 'corrupt-value')
      return true
    }
  )

  // 正常路径：显式指令优先，追加片段接在后面
  assert.deepEqual(
    settings.resolvePrompt({
      builtinInstruction: '内置文案',
      customInstruction: { status: 'explicit', value: '你是一名校对' },
      appendInstruction: { status: 'explicit', value: '回答保持简洁' },
    }),
    { text: '你是一名校对\n\n回答保持简洁', usesBuiltin: false }
  )
  // 没显式写过 → 用调用方给的内置文案（模块里不写文案常量）
  assert.deepEqual(
    settings.resolvePrompt({
      builtinInstruction: '内置文案',
      customInstruction: { status: 'default', value: '' },
    }),
    { text: '内置文案', usesBuiltin: true }
  )
})

// ─────────────────────────── F11 memory ───────────────────────────

const turn = (turnId, sessionId, text) => ({ turnId, sessionId, text })

const TRANSCRIPTS = [
  ['s-a', [turn('t1', 's-a', '雪原上的信号'), turn('t2', 's-a', '往北走')]],
  ['s-b', [turn('t3', 's-b', '海边的灯塔')]],
]

test('A24 记忆按会话隔离：给 A 写记忆后读 B 必须为空', async () => {
  const fake = memory.createMemoryFake(TRANSCRIPTS)
  fake.setNow(1_000)

  const written = await memory.update(fake.deps, { sessionId: 's-a', budgetChars: 100 })
  assert.equal(written.written, 1)
  assert.equal(fake.derived.has('s-a'), true)

  const hitsA = await memory.recall(fake.deps, { sessionId: 's-a', query: '雪原 信号' })
  assert.equal(hitsA.hits.length, 1)
  assert.deepEqual(hitsA.hits[0].sourceTurnIds, ['t1', 't2'])

  // 负向对照：同一个键名（summary）在 B 会话必须读不到任何东西
  const hitsB = await memory.recall(fake.deps, { sessionId: 's-b', query: '雪原 信号' })
  assert.deepEqual(hitsB, { sessionId: 's-b', scanned: 0, hits: [] })
  assert.equal(fake.derived.has('s-b'), false)

  // 反向也成立：只给 B 写，A 不受影响
  await memory.update(fake.deps, { sessionId: 's-b', budgetChars: 100 })
  assert.equal((await memory.recall(fake.deps, { sessionId: 's-b', query: '灯塔' })).hits.length, 1)
  assert.equal((await memory.recall(fake.deps, { sessionId: 's-a', query: '灯塔' })).hits.length, 0)
})

test('A24 串号必须显性失败：别人的记录不能被悄悄过滤掉', async () => {
  const fake = memory.createMemoryFake(TRANSCRIPTS)
  fake.derived.set('s-b', [
    {
      entryId: 'mem-1',
      sessionId: 's-a',
      kind: 'summary',
      sourceTurnIds: ['t1'],
      text: '雪原上的信号',
      revision: 1,
      builtAtMs: 0,
    },
  ])
  await assert.rejects(
    () => memory.recall(fake.deps, { sessionId: 's-b', query: '雪原' }),
    (err) => {
      assert.equal(err.code, 'cross-session-entry')
      return true
    }
  )

  // 原文端口返回别人的消息同样拒绝
  const crossed = memory.createMemoryFake([['s-a', [turn('t9', 's-b', '别人的消息')]]])
  await assert.rejects(
    () => memory.update(crossed.deps, { sessionId: 's-a', budgetChars: 100 }),
    (err) => {
      assert.equal(err.code, 'transcript-cross-session')
      return true
    }
  )
})

test('A24 清理派生记忆不删原文，且派生记忆可重建', async () => {
  const fake = memory.createMemoryFake(TRANSCRIPTS)
  fake.setNow(1_000)
  fake.resetIds()

  const first = await memory.update(fake.deps, { sessionId: 's-a', budgetChars: 100 })
  const before = (await memory.recall(fake.deps, { sessionId: 's-a', query: '雪原' })).hits[0]

  const cleared = await memory.clearSession(fake.deps, 's-a')
  assert.equal(cleared.droppedEntries, first.written)
  // 原文一条不少：清理只动派生
  assert.equal(cleared.originalTurnsIntact, 2)
  assert.deepEqual(await memory.recall(fake.deps, { sessionId: 's-a', query: '雪原' }), {
    sessionId: 's-a',
    scanned: 0,
    hits: [],
  })

  // 重建得到的派生内容必须与清理前等价（同输入同预算 → 同文本同来源 turn）
  fake.resetIds()
  await memory.rebuild(fake.deps, { sessionId: 's-a', budgetChars: 100 })
  const after = (await memory.recall(fake.deps, { sessionId: 's-a', query: '雪原' })).hits[0]
  assert.equal(after.text, before.text)
  assert.deepEqual(after.sourceTurnIds, before.sourceTurnIds)
  // 清理过 B 一次也不该影响 A 的原文
  assert.equal(cleared.sessionId, 's-a')
})

test('F11 派生存储实现：键按会话分开、跨会话写入拒绝、损坏值不静默当空', async () => {
  const backing = new Map()
  const storage = {
    getItem: (key) => backing.get(key) ?? null,
    setItem: (key, value) => {
      backing.set(key, value)
    },
    removeItem: (key) => {
      backing.delete(key)
    },
  }
  const store = memory.createDerivedMemoryStore(storage)
  const entryA = {
    entryId: 'mem-1',
    sessionId: 's-a',
    kind: 'summary',
    sourceTurnIds: ['t1'],
    text: '雪原',
    revision: 1,
    builtAtMs: 5,
  }

  await store.replace('s-a', [entryA])
  await store.replace('s-b', [{ ...entryA, entryId: 'mem-2', sessionId: 's-b', text: '灯塔' }])
  assert.notEqual(memory.derivedKey('s-a'), memory.derivedKey('s-b'))
  assert.equal(backing.size, 2)
  assert.equal((await store.read('s-a')).length, 1)

  // 清 B 不影响 A
  assert.equal(await store.drop('s-b'), 1)
  assert.equal((await store.read('s-a')).length, 1)
  assert.equal(await store.drop('s-b'), 0)

  // 负向对照：跨会话写入必须拒绝
  await assert.rejects(
    () => store.replace('s-c', [entryA]),
    (err) => {
      assert.equal(err.code, 'cross-session-entry')
      return true
    }
  )

  // 损坏值抛错，而不是当成空数组（当成空 = 下一轮把整份记忆覆盖掉）
  backing.set(memory.derivedKey('s-a'), '{oops')
  await assert.rejects(
    () => store.read('s-a'),
    (err) => {
      assert.equal(err.code, 'derived-store-corrupt')
      return true
    }
  )

  assert.throws(
    () => memory.derivedKey('   '),
    (err) => {
      assert.equal(err.code, 'session-id-required')
      return true
    }
  )
})
