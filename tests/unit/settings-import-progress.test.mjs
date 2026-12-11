// [layer: unit | 进度模型 / 导入互斥门 / 适配器阶段与取消语义；不碰 IO、不依赖 node_modules]
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fixtureUrl, inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createRoot, findAll, settle, textOf, unmount } from '../fixtures/domain06-07/mini-react.mjs'

/**
 * 为什么这批用例要「自己造一个归档层」：本包改的是 `legacyBackupImport.ts` 的**阶段上报与取消语义**
 * （真实 IO 在 `legacyBackupArchive.ts` 与桥层，属另一条泳道、也是另一张单的写集）。
 * 这里把归档层的**契约**（`LegacyBackupReadOutcome` 的 valid 形态）按类型原样造出来，
 * 于是「读到几件 / 解包失败 / 取消后 source 有没有被关掉」都能在本层断言，不需要 ZIP 夹具、不跑 SQLite。
 */
const archive = (globalThis.__legacyArchive ??= { calls: [], closes: 0 })

const react = fixtureUrl('domain06-07/mini-react.mjs')
installTsResolve({
  stubs: {
    // 一份 react 替身同时喂两处：`importProgress.ts` 的 hooks 与界面的渲染。
    // 本仓的极简渲染器只提供 useState/useEffect/useMemo/useRef，没有 useSyncExternalStore ——
    // 这正是 `importProgress.ts` 用「订阅 + setState」写 `useImportProgress` 的原因。
    react,
    'react/jsx-runtime': react,
    'react-native': inlineModule("export const View = 'view'; export const StyleSheet = { create: (styles) => styles }"),
    '@jingluo/ui-native': inlineModule(
      "export const Button = 'button', AppText = 'text'; export const testId = (area, element) => `w8.${area}.${element}`",
    ),
    '@jingluo/infrastructure/crypto/sha256': inlineModule(
      "export const sha256Hex = async () => 'digest'\n",
    ),
    './legacyBackupArchive.js': inlineModule(
      "const state = (globalThis.__legacyArchive ??= { calls: [], closes: 0 })\n"
      + 'export const readLegacyBackupSet = async (input) => {\n'
      + '  state.calls.push(input)\n'
      + '  return {\n'
      + "    state: 'valid',\n"
      + "    setId: 'b-20240101T000000000Z',\n"
      + "    backupTime: { iso: '2024-01-01T00:00:00.000Z', epochMs: 1704067200000, source: 'manifest-created-at' },\n"
      + '    summary: { attachmentsName: null },\n'
      + '    source: { close: async () => { state.closes += 1 } },\n'
      + '    scope: {},\n'
      + '    counts: { sessions: 2, messages: 3, files: 0, attachments: 0, attachmentTexts: 0 },\n'
      + '    skips: [],\n'
      + '    warnings: [],\n'
      + '  }\n'
      + '}\n',
    ),
  },
})

const progressModel = await loadTsModule('apps/mobile/src/presentation/settings/importProgress.ts')
const importAdapter = await loadTsModule('apps/mobile/src/shell/adapters/legacyBackupImport.ts')

const MANIFEST = { name: 'b-20240101T000000000Z.manifest.json', bytes: new Uint8Array([1]) }
const ZIP = { name: 'b-20240101T000000000Z.zip', bytes: new Uint8Array([2]) }

/** 一轮轮询的让出间隔（毫秒）；写成变量是为了它不是「固定等待」而是「等终态时的让出」 */
const POLL_MS = 1
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 等到某个条件成立（跨微任务/定时器），上限是**真实墙钟**而不是「轮询次数 × 间隔」。
 * 为什么不是「循环 100 次 × setTimeout(1)」：满载机器上定时器会被拉长，固定次数会先耗尽 ——
 * 那是 `docs/TESTING-POLICY.md` §11.5 点名要禁的「靠时间而不是靠终态」。条件 + 墙钟上限才对。
 */
const until = async (predicate, label, timeoutMs = 5_000) => {
  const deadline = process.hrtime.bigint() + BigInt(timeoutMs) * 1_000_000n
  while (!predicate()) {
    if (process.hrtime.bigint() > deadline) {
      throw new Error(`等待超时（${timeoutMs}ms 墙钟）：${label}`)
    }
    await delay(POLL_MS)
  }
}

// ───────────────────────────── 进度模型（纯逻辑） ─────────────────────────────

test('导入进度：首个阶段立刻可见，同一阶段的计数抖动被限频吸收', () => {
  const timers = []
  let clock = 1000
  const store = progressModel.createImportProgress({
    now: () => clock,
    throttleMs: 100,
    schedule: (run) => {
      timers.push(run)
      return timers.length
    },
    cancelSchedule: () => undefined,
  })
  let notified = 0
  store.subscribe(() => {
    notified += 1
  })
  store.apply({ phase: 'reading', completed: null, total: null, at: 1 })
  assert.equal(notified, 1, '按下按钮就要看到「正在读取」，不能等满一个限频窗口')
  assert.equal(store.getSnapshot().phase, 'reading')
  assert.equal(store.getSnapshot().cancellable, true)
  assert.ok(store.getSnapshot().startedAt !== null)

  clock += 10
  store.apply({ phase: 'reading', completed: 3, total: 10, at: 2 })
  assert.equal(notified, 1, '同阶段计数变化先攒着')
  assert.equal(timers.length, 1)

  clock += 100
  timers[0]()
  assert.equal(notified, 2, '窗口到期才通知一次')
  assert.equal(store.getSnapshot().completed, 3)
  assert.equal(store.getSnapshot().total, 10)
})

test('导入进度：上游没给条数就是 null，不拿 0 冒充 0%', () => {
  const store = progressModel.createImportProgress({ throttleMs: 0 })
  store.apply({ phase: 'unpacking', completed: null, total: null, at: 1 })
  const snapshot = store.getSnapshot()
  assert.equal(snapshot.completed, null)
  assert.equal(snapshot.total, null)
  assert.equal(snapshot.active, true)
})

test('导入进度：提交阶段不可取消，终态清空条数与开始时间', () => {
  const store = progressModel.createImportProgress({ throttleMs: 0 })
  store.apply({ phase: 'committing', completed: null, total: null, at: 1 })
  assert.equal(store.getSnapshot().cancellable, false, '提交阶段如果还说可取消，按钮就是在骗人')
  assert.equal(store.getSnapshot().active, true)

  store.finish('cancelled')
  const snapshot = store.getSnapshot()
  assert.equal(snapshot.phase, 'cancelled')
  assert.equal(snapshot.active, false)
  assert.equal(snapshot.cancellable, false)
  assert.equal(snapshot.startedAt, null, '结束要清空开始时间')
  assert.equal(snapshot.completed, null)

  store.reset()
  assert.equal(store.getSnapshot().phase, 'idle')
})

test('导入进度：陌生阶段一律忽略（不猜、不把界面顶到未知阶段）', () => {
  const store = progressModel.createImportProgress({ throttleMs: 0 })
  store.apply({ phase: 'reading', completed: null, total: null, at: 1 })
  let notified = 0
  store.subscribe(() => {
    notified += 1
  })
  store.apply({ phase: '还没实现的新阶段', completed: 1, total: 2, at: 2 })
  assert.equal(store.getSnapshot().phase, 'reading')
  assert.equal(notified, 0)
})

test('导入进度：端口接通后事件自动落到快照，dispose 之后既不断言也不通知', () => {
  const listeners = new Set()
  const port = {
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const store = progressModel.createImportProgress({ throttleMs: 0 })
  store.connect(port)
  assert.equal(listeners.size, 1)
  for (const listener of listeners) {
    listener({ phase: 'verifying-manifest', completed: null, total: null, at: 1 })
  }
  assert.equal(store.getSnapshot().phase, 'verifyingManifest')

  store.dispose()
  assert.equal(listeners.size, 0, 'dispose 要断开端口')
  let notified = 0
  store.subscribe(() => {
    notified += 1
  })
  store.report({ phase: 'comparing' })
  assert.equal(notified, 0)
})

// ───────────────────────────── 导入互斥门（单飞） ─────────────────────────────

test('导入互斥门：跨流程互斥、同流程可重入、非持有者释放无效', () => {
  const latch = progressModel.createImportLatch()
  let changes = 0
  latch.subscribe(() => {
    changes += 1
  })
  assert.equal(latch.getSnapshot(), null)
  assert.equal(latch.tryAcquire('legacy-backup'), true)
  assert.equal(latch.getSnapshot(), 'legacy-backup')
  assert.equal(changes, 1)
  assert.equal(latch.tryAcquire('share-link'), false, '另一条导入正在写库，这里必须让开')
  assert.equal(latch.tryAcquire('legacy-backup'), true, '同一条流程重入是幂等的')

  latch.release('legacy-backup')
  assert.equal(latch.getSnapshot(), 'legacy-backup', '还有一层没释放')
  latch.release('share-link')
  assert.equal(latch.getSnapshot(), 'legacy-backup', '非持有者释放不许把门打开')
  latch.release('legacy-backup')
  assert.equal(latch.getSnapshot(), null)
  assert.equal(changes, 2)
})

// ───────────────────────────── 适配器：真实阶段与取消 ─────────────────────────────

test('旧版备份导入：准备阶段按真实阶段推进，预览就绪后进度清空', async () => {
  const capability = importAdapter.createLegacyBackupImport({
    pick: async () => [MANIFEST, ZIP],
    prepare: async () => async () => ({ added: 1, merged: 0, skipped: 2 }),
  })
  const phases = []
  capability.progress.subscribe((event) => phases.push(event.phase))
  const preview = await capability.pickPreview()
  assert.deepEqual(phases, ['reading', 'unpacking', 'verifying-manifest', 'comparing', 'prepared'])
  assert.deepEqual(preview, {
    previewId: 'legacy-1',
    createdAt: '2024-01-01T00:00:00.000Z',
    sessions: 2,
    messages: 3,
    attachments: 0,
  })

  phases.length = 0
  const result = await capability.merge(preview.previewId)
  assert.deepEqual(result, { added: 1, merged: 0, skipped: 2 })
  assert.deepEqual(phases, ['committing', 'done'])
})

test('旧版备份导入：pick 还没回来就取消 → 立刻拒绝、不调 prepare、merge 无授权', async () => {
  let prepareCalls = 0
  const signals = []
  const capability = importAdapter.createLegacyBackupImport({
    pick: ({ signal }) => {
      signals.push(signal)
      return new Promise(() => undefined)
    },
    prepare: async () => {
      prepareCalls += 1
      return async () => ({ added: 0, merged: 0, skipped: 0 })
    },
  })
  const phases = []
  capability.progress.subscribe((event) => phases.push(event.phase))
  const controller = new AbortController()
  const pending = capability.pickPreview({ signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, (error) => importAdapter.wasLegacyImportCancelled(error))
  assert.equal(signals.length, 1, 'deps.pick 必须拿到取消令牌（原生实现可以之后再用它收手）')
  assert.equal(prepareCalls, 0, '取消后不许继续往下走 prepare')
  assert.deepEqual(phases, ['reading', 'cancelled'])
  await assert.rejects(capability.merge('legacy-1'), /请重新选择旧版备份/, '取消后 merge 不能再被授权')
})

test('旧版备份导入：已经 abort 的信号连 pick 都不进（不白读大文件）', async () => {
  let pickCalls = 0
  const capability = importAdapter.createLegacyBackupImport({
    pick: async () => {
      pickCalls += 1
      return [MANIFEST, ZIP]
    },
    prepare: async () => async () => ({ added: 0, merged: 0, skipped: 0 }),
  })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    capability.pickPreview({ signal: controller.signal }),
    (error) => importAdapter.wasLegacyImportCancelled(error),
  )
  assert.equal(pickCalls, 0)
})

test('旧版备份导入：取消后迟到的准备结果被丢弃、source 被关掉、仍然不能 merge', async () => {
  const before = archive.closes
  let releasePrepare
  let prepareEntered = false
  const capability = importAdapter.createLegacyBackupImport({
    pick: async () => [MANIFEST, ZIP],
    prepare: () => {
      prepareEntered = true
      return new Promise((resolve) => {
        releasePrepare = () => resolve(async () => ({ added: 9, merged: 9, skipped: 9 }))
      })
    },
  })
  const controller = new AbortController()
  const pending = capability.pickPreview({ signal: controller.signal })
  await until(() => prepareEntered, '准备阶段已进入')
  controller.abort()
  await assert.rejects(pending, (error) => importAdapter.wasLegacyImportCancelled(error))
  releasePrepare()
  await until(() => archive.closes > before, '迟到的 run 关掉了归档 source')
  assert.equal(archive.closes, before + 1, '迟到的 run 没人会调了，归档 source 必须在这里关掉')
  await assert.rejects(capability.merge('legacy-2'), /请重新选择旧版备份/)
})

test('旧版备份导入：prepare 失败 → failed 且释放 source；成功后 discard 让预览失效', async () => {
  const before = archive.closes
  const capability = importAdapter.createLegacyBackupImport({
    pick: async () => [MANIFEST, ZIP],
    prepare: async () => {
      throw new Error('prepare 炸了')
    },
  })
  const phases = []
  capability.progress.subscribe((event) => phases.push(event.phase))
  await assert.rejects(capability.pickPreview(), /prepare 炸了/)
  assert.deepEqual(phases.slice(-1), ['failed'])
  assert.equal(archive.closes, before + 1)

  const ok = importAdapter.createLegacyBackupImport({
    pick: async () => [MANIFEST, ZIP],
    prepare: async () => async () => ({ added: 0, merged: 0, skipped: 0 }),
  })
  const preview = await ok.pickPreview()
  ok.discard(preview.previewId)
  await assert.rejects(ok.merge(preview.previewId), /请重新选择旧版备份/)
})

// ───────────────────────────── 文案与界面口径（静态） ─────────────────────────────

test('导入文案表：zh/en 同键、占位符逐键一致、任何一句都没有假百分比', async () => {
  const { ZH, EN } = await loadTsModule('apps/mobile/src/presentation/settings/legacyImportCopy.ts')
  assert.deepEqual(Object.keys(ZH).sort(), Object.keys(EN).sort())
  const placeholders = (value) => [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()
  for (const key of Object.keys(ZH)) {
    assert.deepEqual(
      placeholders(EN[key]),
      placeholders(ZH[key]),
      `${key} 的中英占位符必须一致`,
    )
    assert.doesNotMatch(ZH[key], /%/, `${key} 不许写百分比（没有真实分母）`)
    assert.doesNotMatch(EN[key], /%/)
    assert.ok(ZH[key].length > 0 && EN[key].length > 0)
  }
  // 接线：文案表必须在 i18n 门禁里登记（否则只是躺在文件里，不受 R1/R2 约束）。
  // 这条同时钉住「不许改回 `src/i18n/**` 的相对 import」—— 那会给 MONO-CROSS-PKG-REL 添边。
  const gate = readFileSync(new URL('../../scripts/check-i18n.mjs', import.meta.url), 'utf8')
  assert.match(gate, /apps\/mobile\/src\/presentation\/settings\/legacyImportCopy\.ts/)
  const section = readFileSync(
    new URL('../../apps/mobile/src/presentation/settings/LegacyJingluoImportSection.tsx', import.meta.url),
    'utf8',
  )
  assert.match(section, /from '\.\/legacyImportCopy\.js'/)
  assert.doesNotMatch(section, /\.\.\/\.\.\/\.\.\/\.\.\/\.\.\/src\/i18n/)
})

test('导入进度界面：真渲染一条取消链路 —— 准备中可取消、取消后不残留假进度、无下一步缺失', async (t) => {
  const section = await loadTsModule('apps/mobile/src/presentation/settings/LegacyJingluoImportSection.tsx')
  const listeners = new Set()
  const port = {
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const emit = (phase, completed = null, total = null) => {
    for (const listener of [...listeners]) listener({ phase, completed, total, at: Date.now() })
  }
  let resolvePick
  let aborted = false
  const capability = {
    progress: port,
    pickPreview: ({ signal }) => new Promise((resolve) => {
      signal.addEventListener('abort', () => {
        aborted = true
        resolve(null)
      })
      resolvePick = resolve
    }),
    merge: async () => ({ added: 0, merged: 0, skipped: 0 }),
    discard: () => undefined,
  }
  const root = createRoot(section.LegacyJingluoImportSection, {
    capability,
    chinese: true,
    disabled: false,
    onImported: () => undefined,
  })
  t.after(() => unmount(root))
  await settle(root)
  const press = (id) => findAll(root.tree, (node) => node.type === 'button' && node.props.testID === id)[0]?.props.onPress()

  press(section.LEGACY_JINGLUO_IMPORT_TEST_IDS.pick)
  await settle(root)
  emit('reading')
  await settle(root)
  const picking = textOf(root.tree)
  assert.match(picking, /正在读取备份文件/, '准备阶段要说清现在在干什么')
  assert.match(picking, /剩余时间无法预估/, '没有分母就不许编剩余时间')
  assert.doesNotMatch(picking, /\d+%/, '没有真实分母时不许出现百分比')
  assert.equal(
    findAll(root.tree, (node) => node.props?.testID === section.LEGACY_JINGLUO_IMPORT_PROGRESS_TEST_IDS.cancelPrepare).length,
    1,
    '准备阶段必须真的能取消',
  )

  press(section.LEGACY_JINGLUO_IMPORT_PROGRESS_TEST_IDS.cancelPrepare)
  await settle(root)
  assert.equal(aborted, true, '取消要走到 AbortSignal，而不是只把界面藏起来')
  const cancelled = textOf(root.tree)
  assert.match(cancelled, /已取消准备，没有写入任何数据/)
  assert.doesNotMatch(cancelled, /正在读取备份文件|正在比对/, '取消之后不许残留「正在…」的假进度')
  assert.doesNotMatch(cancelled, /没有写入任何数据。$/, '取消文案要带下一步（可重新选择），不能只说「取消」')
  resolvePick?.(null)
  await settle(root)
})

test('导入进度界面：无障碍进度条 + 准备阶段可取消 + 不写死百分比', () => {
  const section = readFileSync(
    new URL('../../apps/mobile/src/presentation/settings/LegacyJingluoImportSection.tsx', import.meta.url),
    'utf8',
  )
  assert.match(section, /accessibilityRole="progressbar"/)
  assert.match(section, /legacyImportCancelPrepare/, '准备阶段要有取消入口')
  assert.match(section, /controller\.abort\(\)/, '取消走 AbortSignal，不是假装结束')
  assert.doesNotMatch(section, /\d+\s*%/, '界面不许写死百分比')
  assert.doesNotMatch(section, /[0-9]+ 个会话，[0-9]+ 条消息/, '条数只能来自 preview，不能硬编码')
})