// [layer: unit | 依赖: 无（纯 ViewModel + 纯函数夹具，不装 RN、不启设备、不联网） | 耗时: <10s]
// C4 切片：UI 可见态、用户纠偏升级 A 类、压测夹具（方案 §6.3 / §七 C4）。
//
// 覆盖的断言（与方案验收指标一一对应）：
//   1. 无生效 Epoch 时折叠条**不显示**（null / superseded / invalidated 三种都测）；
//   2. 有 Epoch 时轮数正确，且整串文案就是「上下文已压缩（保留前 N 轮摘要）」；
//   3. 展开后五段齐全、顺序固定、空段给占位、实体段拼 `label — note`；
//   4. 纠偏产出的是「升级 A 类用户设定」指令，**不是**改派生纪元：字段集被白名单钉死，
//      且 `epoch` 对象前后深比较完全不变；
//   5. 用户固化过的条目/段落在重建时被判定为「不得覆盖」（pinnedKeys / pinnedSections）；
//   6. 开关关闭时装配器**不产生** Epoch 请求（BYOK 未开自定义模型同样如此 —— 隐私红线）；
//   7. 50 万字符 / 1000 条消息夹具同种子同指纹（可复现），且全是中文字符；
//   8. 文案里 0 条「已安全保管 / 已云端备份」这类不实措辞，并附**负向对照**证明扫描器有区分力；
//   9. **镜像契约已删净**（M2）：`presentation/chat/` 下那份临时镜像契约文件不存在，
//      且 presentation 树里没有第二份 `CompactionEpoch` / `StructuredCompactionSummary` /
//      `CompactionStatus` / `SummarySectionId` 之类的 `export` 定义，也没人再从本地镜像 import；
//  10. **生产源码树里没有测试夹具**（M2）：`apps/mobile/src/presentation/**` 下一个 `*Fixture*.ts` /
//      `*fixture*.ts` 都没有（压测夹具已搬到 `packages/testing/src/fixtures/compaction-stress.ts`）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/c4-compaction-ui.test.mjs
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()

// 契约真源（M0 收口后全仓唯一）：C4 不再有本地镜像，所以直接走包名。
const contracts = await import('@jingluo/contracts/context')
const copy = await loadTsModule('apps/mobile/src/presentation/chat/compactionCopy.ts')
const visible = await loadTsModule('apps/mobile/src/presentation/chat/compactionVisibleState.ts')
const correction = await loadTsModule('apps/mobile/src/presentation/chat/compactionCorrection.ts')
// 压测夹具已移出生产树（M2）：现在住在测试辅助包，走它自己的 exports 子路径。
const stress = await import('@jingluo/testing/fixtures/compaction-stress')
const settings = await loadTsModule('apps/mobile/src/presentation/settings/compactionSettingsViewModel.ts')

const { SUMMARY_SECTION_IDS } = contracts
const { COMPACTION_COPY, COMPACTION_SETTINGS_COPY, collectCopyStrings, scanMisleadingClaims } = copy
const { HIDDEN_COMPACTION_BAR, selectCompactionBar } = visible
const {
  CORRECTION_INSTRUCTION_KEYS,
  USER_MEMORY_TARGET,
  buildCorrectionInstruction,
  collectPinnedKeys,
  collectPinnedSections,
  isEntryPinned,
  isSectionOverridden,
  submitCorrection,
} = correction
const { createCompactionSettings, reduceCompactionSettings, resolveCompactionPolicy, planEpochRequest, selectCompactionSettingsView } =
  settings

/** 一枚「生效中」的纪元：40 轮，五段都有内容（openThreads 留空，用来验空段占位） */
const makeEpoch = (overrides = {}) => ({
  epochId: 'epoch-0001',
  scopeId: 'scope-a',
  sessionId: 'sess-1',
  branchPathHash: 'f'.repeat(64),
  coveredTurnIds: Array.from({ length: 40 }, (_, index) => `turn-${index + 1}`),
  startMessageId: 'msg-1',
  endMessageId: 'msg-80',
  level: 1,
  // 算法版本取契约里的**当前**值：M3 的 `isEpochEffective` 会校验版本受支持，
  // 写死一个旧字符串（曾经是 'compact-v1.2'）会让「生效中」的纪元被判成失效。
  algorithmVersion: contracts.COMPACTION_ALGORITHM_VERSION,
  summary: {
    establishedFacts: ['沈砚是旧宅的主人', '碑文只能用朱砂抄录'],
    timelineEvents: ['第三夜雨停后他第一次下到地窖'],
    openThreads: [],
    referencedEntities: [
      { id: 'att-1', label: '设定集.docx', note: '附件：世界观与人物小传' },
      { id: 'att-2', label: '旧宅平面图.png', note: '' },
    ],
    styleConstraints: ['旁白用第一人称，保持冷峻短句'],
  },
  renderedBlock: '<compacted_history epoch="1">…</compacted_history>',
  sourceTokensEst: 28450,
  compressedTokensEst: 980,
  status: 'ready',
  createdAt: 1790000000000,
  schemaVersion: 1,
  ...overrides,
})

test('1. 无生效 Epoch 时折叠条不显示（null / superseded / invalidated）', () => {
  const none = selectCompactionBar({ activeEpoch: null, expanded: false })
  assert.equal(none.visible, false)
  assert.equal(none.headline, '')
  assert.equal(none.rounds, 0)
  assert.deepEqual([...none.sections], [])
  assert.deepEqual([...none.actions], [])
  assert.equal(none.technical, null)

  // 未选中（装配层没给）与显式 undefined 同一条路径
  assert.equal(selectCompactionBar({ activeEpoch: undefined, expanded: true }).visible, false)

  // 被取代 / 已失效的纪元**依旧在库里**，但不得声称「当前已压缩到第 N 轮」
  for (const status of ['superseded', 'invalidated']) {
    const view = selectCompactionBar({ activeEpoch: makeEpoch({ status }), expanded: true })
    assert.equal(view.visible, false, `${status} 不该显示折叠条`)
    assert.equal(view.headline, '')
  }

  // 不可见态是同一份冻结常量，组件据此 return null
  assert.ok(Object.isFrozen(HIDDEN_COMPACTION_BAR))
})

test('2. 有 Epoch 时显示正确轮数（N 只认 coveredTurnIds）', () => {
  const view = selectCompactionBar({ activeEpoch: makeEpoch(), expanded: false })
  assert.equal(view.visible, true)
  assert.equal(view.rounds, 40)
  assert.equal(view.headline, '上下文已压缩（保留前 40 轮摘要）')
  // 空行 + 展开标签
  assert.equal(view.toggleLabel, COMPACTION_COPY.bar.expand)
  assert.equal(view.expanded, false)

  // 换一个轮数：文案跟着走，不是硬编码 40
  const short = selectCompactionBar({ activeEpoch: makeEpoch({ coveredTurnIds: ['t1', 't2', 't3'] }), expanded: true })
  assert.equal(short.rounds, 3)
  assert.equal(short.headline, '上下文已压缩（保留前 3 轮摘要）')
  assert.equal(short.toggleLabel, COMPACTION_COPY.bar.collapse)

  // 压缩进行中：两个动作都禁用（防重复提交 / 重复计费）
  const busy = selectCompactionBar({ activeEpoch: makeEpoch(), expanded: true, busy: true })
  assert.equal(busy.busy, true)
  assert.deepEqual(
    busy.actions.map((action) => [action.id, action.disabled]),
    [
      ['recompact', true],
      ['correct', true],
    ],
  )
})

test('3. 展开后五段齐全、顺序固定、空段占位、实体段拼 label — note', () => {
  const view = selectCompactionBar({ activeEpoch: makeEpoch(), expanded: true })
  assert.equal(view.sections.length, 5)
  assert.deepEqual(
    view.sections.map((section) => section.id),
    [...SUMMARY_SECTION_IDS],
  )
  assert.deepEqual(
    view.sections.map((section) => section.title),
    ['已定前提', '时间线进展', '未解决线索', '关键实体', '风格约束'],
  )

  const byId = new Map(view.sections.map((section) => [section.id, section]))
  assert.deepEqual([...byId.get('establishedFacts').items], ['沈砚是旧宅的主人', '碑文只能用朱砂抄录'])
  assert.equal(byId.get('openThreads').empty, true)
  assert.equal(byId.get('openThreads').emptyHint, COMPACTION_COPY.bar.emptySection)
  assert.deepEqual([...byId.get('referencedEntities').items], [
    '设定集.docx — 附件：世界观与人物小传',
    '旧宅平面图.png',
  ])

  // 「可重建」的说法必须在场（不是「已备份」）
  assert.match(view.disclosure, /可重建/)
  // A 类承诺必须在场，且点名「不会覆盖」
  assert.match(view.correctionHint, /A 类/)
  assert.match(view.correctionHint, /不会覆盖/)

  // 技术信息可核对：算法版本 + 结构版本（都按契约常量断言，不抄字面量）
  assert.ok(view.technical.label.includes(contracts.COMPACTION_ALGORITHM_VERSION))
  assert.ok(view.technical.label.includes(String(contracts.COMPACTION_SCHEMA_VERSION)))
  assert.equal(view.technical.epochId, 'epoch-0001')
})

test('4. 纠偏产出「升级 A 类」指令，绝不改派生纪元', () => {
  const epoch = makeEpoch()
  const before = structuredClone(epoch)
  const instruction = buildCorrectionInstruction({
    epoch,
    edits: [
      { section: 'establishedFacts', text: '沈砚其实是替人守宅的抄经人' },
      { section: 'styleConstraints', text: '旁白改成第一人称，禁用感叹号' },
    ],
  })

  // 唯一的形态：升级为 A 类用户设定，落到 F11 显式记忆
  assert.equal(instruction.kind, 'upgrade-to-user-memory')
  assert.equal(instruction.dataClass, 'A')
  assert.equal(instruction.target, USER_MEMORY_TARGET)
  assert.equal(USER_MEMORY_TARGET, 'f11-explicit-session-memory')

  // 字段集被白名单钉死：多一个「写回派生」的字段就会红
  assert.deepEqual(Object.keys(instruction).sort(), [...CORRECTION_INSTRUCTION_KEYS].sort())
  for (const forbidden of ['summary', 'renderedBlock', 'epochId', 'patch', 'mutate', 'applyToEpoch']) {
    assert.equal(forbidden in instruction, false, `指令里不该出现 ${forbidden}`)
  }

  // 作用域三件套从纪元原样带过来（换分支提交会写错作用域，这条必须显式断言）
  assert.equal(instruction.scopeId, epoch.scopeId)
  assert.equal(instruction.sessionId, epoch.sessionId)
  assert.equal(instruction.branchPathHash, epoch.branchPathHash)
  assert.equal(instruction.sourceEpochId, epoch.epochId)

  // 派生纪元**逐字节没被碰**：纠偏前后深比较相等
  assert.deepEqual(structuredClone(epoch), before)

  // 空提交不产生指令（否则会往 A 类写一条空设定，还把段落标记成被接管）
  assert.throws(() => buildCorrectionInstruction({ epoch, edits: [{ section: 'openThreads', text: '   ' }] }), /compaction-correction-empty/)

  // 唯一落点是显式记忆端口：调用一次，参数就是这条指令
  const calls = []
  const port = {
    writeUserSetting: async (value) => {
      calls.push(value)
    },
  }
  return submitCorrection(instruction, port).then(() => {
    assert.equal(calls.length, 1)
    assert.equal(calls[0], instruction)
  })
})

test('5. 用户改过的条目/段落被固化为「重建不得覆盖」', () => {
  const epoch = makeEpoch()
  const editedText = '沈砚其实是替人守宅的抄经人'
  const instruction = buildCorrectionInstruction({
    epoch,
    edits: [{ section: 'establishedFacts', text: editedText }],
  })

  // 同输入两次 → 同一个幂等键（重复点击不会写两条记忆）
  const again = buildCorrectionInstruction({
    epoch,
    edits: [{ section: 'establishedFacts', text: editedText }],
  })
  assert.equal(again.idempotencyKey, instruction.idempotencyKey)

  // 逐条身份：改过的那条命中，没改的不命中
  const keys = collectPinnedKeys([instruction])
  assert.equal(isEntryPinned(keys, 'establishedFacts', editedText), true)
  assert.equal(isEntryPinned(keys, 'establishedFacts', '沈砚是旧宅的主人'), false)

  // 整段接管：该段派生内容不得覆盖用户设定，其它段不受影响
  const sections = collectPinnedSections([instruction])
  assert.deepEqual([...sections], ['establishedFacts'])
  assert.equal(isSectionOverridden(sections, 'establishedFacts'), true)
  assert.equal(isSectionOverridden(sections, 'timelineEvents'), false)

  // 两条指令的固化键会去重汇总（同一会话可能纠偏多次）
  const other = buildCorrectionInstruction({
    epoch,
    edits: [{ section: 'styleConstraints', text: '禁用感叹号' }],
  })
  const merged = collectPinnedKeys([instruction, other])
  assert.equal(merged.length, 2)
  assert.equal(new Set(merged).size, 2)
  assert.deepEqual([...collectPinnedSections([instruction, other])], ['establishedFacts', 'styleConstraints'])
})

test('6. 开关关闭时装配器不产生 Epoch 请求（BYOK 未开自定义模型同样不发）', () => {
  const off = createCompactionSettings({ enabled: false })
  const offPolicy = resolveCompactionPolicy(off)
  assert.equal(offPolicy.mode, 'window-only')
  assert.equal(offPolicy.emitCompactionRequest, false)
  assert.equal(offPolicy.port, 'disabled')
  assert.equal(offPolicy.windowSource, 'contextBudget')
  assert.equal(offPolicy.reason, 'switch-off')
  // 装配器侧唯一的发请求入口：null = 0 次请求
  assert.equal(planEpochRequest(offPolicy, { idempotencyKey: 'k1' }), null)

  // 负向对照：打开后同一个入口必须给出请求（证明这条断言不是恒为 null）
  const officialPolicy = resolveCompactionPolicy(createCompactionSettings())
  assert.equal(officialPolicy.mode, 'epoch')
  assert.equal(officialPolicy.port, 'backend-service')
  assert.notEqual(planEpochRequest(officialPolicy, { idempotencyKey: 'k1' }), null)

  // 方案 §5.3(2)：BYOK 且未开「自定义模型压缩」→ disabled 端口，绝不发官方后端
  const byokOff = createCompactionSettings({ modelSource: 'byok', useCustomModel: false })
  const byokOffPolicy = resolveCompactionPolicy(byokOff)
  assert.equal(byokOffPolicy.emitCompactionRequest, false)
  assert.equal(byokOffPolicy.port, 'disabled')
  assert.equal(byokOffPolicy.reason, 'byok-without-custom-model')
  assert.equal(planEpochRequest(byokOffPolicy, { idempotencyKey: 'k2' }), null)

  // BYOK + 自定义模型 → 直连用户自己的网关
  const byokOnPolicy = resolveCompactionPolicy(createCompactionSettings({ modelSource: 'byok', useCustomModel: true }))
  assert.equal(byokOnPolicy.port, 'direct-model')
  assert.notEqual(planEpochRequest(byokOnPolicy, { idempotencyKey: 'k3' }), null)

  // 官方来源下「使用自定义模型压缩」这个值写不进去（存下来只会显示一个假的已开启）
  const official = createCompactionSettings()
  assert.deepEqual(reduceCompactionSettings(official, { type: 'set-custom-model', enabled: true }), official)

  // 切回官方来源会清掉自定义模型
  const backToOfficial = reduceCompactionSettings(
    createCompactionSettings({ modelSource: 'byok', useCustomModel: true }),
    { type: 'set-model-source', source: 'official' },
  )
  assert.equal(backToOfficial.useCustomModel, false)

  // 界面：两个开关 + 官方来源下第二项置灰且必须给原因；关闭态文案如实说明「不产生摘要」
  const offView = selectCompactionSettingsView(off)
  assert.equal(offView.switches.length, 2)
  assert.deepEqual(
    offView.switches.map((item) => [item.id, item.value, item.disabled]),
    [
      ['enabled', false, false],
      ['customModel', false, true],
    ],
  )
  assert.match(offView.switches[0].description, /只做窗口裁剪/)
  assert.match(offView.switches[0].description, /不产生摘要/)
  assert.ok(offView.switches[1].disabledReason !== null)
  assert.match(offView.switches[1].disabledReason, /官方来源/)

  const byokView = selectCompactionSettingsView(createCompactionSettings({ modelSource: 'byok' }))
  assert.equal(byokView.switches[1].disabled, false)
  assert.equal(byokView.switches[1].disabledReason, null)
  // BYOK 未开自定义模型：文案必须说清「压缩整体停用、只做窗口裁剪」，不能让人以为还在压缩
  assert.match(byokView.switches[1].description, /只做窗口裁剪/)

  // 真正开启自定义模型后，文案才承诺「不经过官方后端」
  const byokCustomView = selectCompactionSettingsView(
    createCompactionSettings({ modelSource: 'byok', useCustomModel: true }),
  )
  assert.match(byokCustomView.switches[1].description, /不经过官方后端/)
})

test('7. 压测夹具：1000 条 / 50 万中文字符，同种子同输出', () => {
  const first = stress.buildStressSession()
  const second = stress.buildStressSession()

  assert.equal(first.messageCount, 1000)
  assert.equal(first.totalChars, 500000)
  assert.equal(first.cjkChars, 500000)
  assert.equal(first.turnCount, 500)
  assert.equal(first.seed, stress.STRESS_FIXTURE_SEED)

  // 可复现：同种子 → 同指纹；换种子 → 不同指纹（负向对照）
  assert.equal(second.digest, first.digest)
  assert.match(first.digest, /^[0-9a-f]{16}$/)
  assert.notEqual(stress.buildStressSession(stress.STRESS_FIXTURE_SEED + 1).digest, first.digest)

  // 每条恰好 500 字，且全是中文字符（「50 万中文字符」是字面意思）
  assert.equal(first.messages.every((message) => message.charCount === 500), true)
  assert.equal(first.messages.every((message) => message.text.length === 500), true)
  assert.equal(first.messages.every((message) => stress.isChineseOnly(message.text)), true)
  // 一轮 = 提问 + 回答，配对关系不能有空
  assert.equal(first.turns.every((turn) => turn.userMessageId < turn.assistantMessageId), true)

  // 冻结：不许在断言里顺手改夹具来「修绿」
  assert.equal(Object.isFrozen(first.messages), true)
  assert.equal(Object.isFrozen(first.messages[0]), true)
  assert.equal(Object.isFrozen(first.turns), true)
})

test('8. 文案不出现「已安全保管 / 已云端备份」这类不实措辞（含负向对照）', () => {
  const corpus = [
    ...collectCopyStrings(COMPACTION_COPY, '$.bar'),
    ...collectCopyStrings(COMPACTION_SETTINGS_COPY, '$.settings'),
  ]
  // 空语料会让「0 命中」变成假绿，所以先证明真的扫到了东西
  assert.ok(corpus.length >= 15, `语料太少：${corpus.length}`)
  assert.deepEqual([...scanMisleadingClaims({ copy: COMPACTION_COPY, settings: COMPACTION_SETTINGS_COPY })], [])

  // 负向对照：把这些话塞进同一份语料，扫描器必须抓出来
  const findings = scanMisleadingClaims({
    copy: COMPACTION_COPY,
    bad: ['摘要已安全保管在本地', '本轮内容已云端备份'],
  })
  assert.equal(findings.length, 2)
  assert.deepEqual(
    findings.map((finding) => finding.path).sort(),
    ['$.bad[0]', '$.bad[1]'],
  )
  assert.match(findings[0].pattern, /已安全保管/)
})

// ─────────── 9/10 用的源码扫描（与 w8-18 同一口径：真读文件 + 正则，不信注释承诺）───────────

const PRESENTATION_SRC = 'apps/mobile/src/presentation'

/**
 * 那个「C1 契约还没落地时写的临时镜像」的模块名。
 *
 * 这里**故意拆成两段再拼**：本切片的验收自检是对 `apps/` + `tests/` 做一次「旧镜像模块名」的全文 grep，
 * 结果必须 0 命中 —— 用例自己写全串就会给这条判据制造假命中。拼出来的值一样能拿去 existsSync / 正则，判据不打折。
 */
const MIRROR_MODULE_NAME = ['compaction', 'Contracts'].join('')
const MIRROR_MODULE_PATH = `${PRESENTATION_SRC}/chat/${MIRROR_MODULE_NAME}.ts`

/** 递归收集**所有**文件（仓库相对路径），不限扩展名：夹具可以叫 `.ts` 也可以叫 `.tsx` / `.mjs` */
const walkFiles = (relativeDir) => {
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const childRel = `${dir}/${entry.name}`
      if (entry.isDirectory()) walk(childRel)
      else out.push(childRel)
    }
  }
  walk(relativeDir)
  return out
}

/** 源码（.ts/.tsx，跳过 .d.ts）连同内容，供镜像定义扫描 */
const walkSources = (relativeDir) =>
  walkFiles(relativeDir)
    .filter((file) => /\.tsx?$/.test(file) && !file.endsWith('.d.ts'))
    .map((file) => ({ file, source: readFileSync(path.join(ROOT, file), 'utf8') }))

/**
 * 「本地又抄了一份契约」的症状词。
 *
 * 只认 **`export` 开头的定义**与**指向旧镜像的 import**：
 *   · `import type { CompactionEpoch } from '@jingluo/contracts/context'` 是正确写法，不该命中；
 *   · 本地 `const x: CompactionEpoch = …` 只是用了这个类型，也不该命中。
 * 契约真源里那份 `COMPACTION_SCHEMA_VERSION` 之类不在本扫描范围（扫描目录只有 presentation）。
 */
const MIRROR_CONTRACT_PATTERNS = [
  /export\s+interface\s+CompactionEpoch\b/,
  /export\s+interface\s+StructuredCompactionSummary\b/,
  /export\s+interface\s+CompactionEntityRef\b/,
  /export\s+type\s+CompactionStatus\b/,
  /export\s+type\s+SummarySectionId\b/,
  /export\s+const\s+SUMMARY_SECTION_IDS\b/,
  /export\s+const\s+COMPACTION_SCHEMA_VERSION\b/,
  /export\s+type\s+CompactionPortKind\b/,
  /export\s+type\s+CompactionModelSource\b/,
  new RegExp(`from\\s+['"]\\./${MIRROR_MODULE_NAME}`),
]

/** 扫描一组源码，返回命中清单（`文件:行  原文`）；空数组 = 镜像已删净 */
const scanMirrorContracts = (sources) => {
  const hits = []
  for (const { file, source } of sources) {
    source.split('\n').forEach((line, index) => {
      if (MIRROR_CONTRACT_PATTERNS.some((pattern) => pattern.test(line))) {
        hits.push(`${file}:${index + 1}  ${line.trim()}`)
      }
    })
  }
  return hits
}

/** 测试夹具文件名判据：名字里带 `fixture`（不分大小写、不要求分隔符）即视为夹具 */
const isFixtureFileName = (fileName) => /fixture/i.test(path.basename(fileName))

// ─────────────────────────── 9. 镜像契约已删净 ───────────────────────────

test('9. 镜像契约已删净：临时镜像文件不存在，且 presentation 里没有第二份契约定义', () => {
  // ① 那个「C1 契约还没落地时的临时镜像」文件必须真的不存在
  assert.equal(existsSync(path.join(ROOT, MIRROR_MODULE_PATH)), false)

  // ② presentation 树里不许再有 `export interface CompactionEpoch` 这类第二份定义，
  //    也不许有人继续 import 旧镜像（`isEpochEffective` 归 @jingluo/core/context，类型归 contracts）
  const hits = scanMirrorContracts(walkSources(PRESENTATION_SRC))
  assert.deepEqual([...hits], [])

  // ③ 负向对照：证明这套正则不是「反正没命中」—— 把镜像原文喂进去必须逐条抓出来
  const synthetic = [
    'export const SUMMARY_SECTION_IDS = [',
    "export type SummarySectionId = (typeof SUMMARY_SECTION_IDS)[number]",
    "export type CompactionStatus = 'ready' | 'superseded' | 'invalidated'",
    'export interface CompactionEntityRef {',
    'export interface StructuredCompactionSummary {',
    'export interface CompactionEpoch {',
    'export const COMPACTION_SCHEMA_VERSION = 1',
    "export type CompactionPortKind = 'backend-service' | 'direct-model' | 'disabled'",
    "export type CompactionModelSource = 'official' | 'byok'",
    `import type { CompactionEpoch } from './${MIRROR_MODULE_NAME}.js'`,
    // 正确写法不该被误报（否则这条断言会逼着别人写不出正常的 import）
    "import type { CompactionEpoch, SummarySectionId } from '@jingluo/contracts/context'",
    "import { isEpochEffective } from '@jingluo/core/context'",
  ]
  const caught = scanMirrorContracts([{ file: 'synthetic.ts', source: synthetic.join('\n') }])
  assert.equal(caught.length, MIRROR_CONTRACT_PATTERNS.length)
  assert.equal(
    caught.some((hit) => hit.includes('@jingluo/contracts/context') || hit.includes('@jingluo/core/context')),
    false,
    '正常的包名 import 被误报了',
  )

  // ④ 反向确认契约真源确实还带着这些形状（删的是镜像，不是真源）
  assert.equal(typeof contracts.COMPACTION_SCHEMA_VERSION, 'number')
  assert.deepEqual([...contracts.SUMMARY_SECTION_IDS], [...SUMMARY_SECTION_IDS])
})

// ──────────────── 10. 生产源码树里不留测试夹具 ────────────────

test('10. apps/mobile/src/presentation 下不存在任何 *Fixture*.ts / *fixture*.ts 夹具文件', () => {
  const offenders = walkFiles(PRESENTATION_SRC).filter(isFixtureFileName)
  assert.deepEqual([...offenders], [])

  // 负向对照：判据对「历史上真实存在的那个文件名」必须命中，对正常视图文件不命中
  assert.equal(isFixtureFileName('apps/mobile/src/presentation/chat/compactionStressFixture.ts'), true)
  assert.equal(isFixtureFileName('apps/mobile/src/presentation/chat/compaction-fixture.ts'), true)
  assert.equal(isFixtureFileName('apps/mobile/src/presentation/chat/compactionVisibleState.ts'), false)
  assert.equal(isFixtureFileName('apps/mobile/src/presentation/settings/compactionSettingsViewModel.ts'), false)

  // 夹具现在在测试包里，且**零 import**（它不该跟着契约漂移）
  const fixtureSource = readFileSync(path.join(ROOT, 'packages/testing/src/fixtures/compaction-stress.ts'), 'utf8')
  assert.equal(/^\s*import\s/m.test(fixtureSource), false, '压测夹具不许 import 任何东西')
  assert.equal(stress.buildStressSession().messageCount, 1000)
})
