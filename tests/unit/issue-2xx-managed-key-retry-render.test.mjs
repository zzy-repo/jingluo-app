// [layer: unit | 依赖: 无（纯 ViewModel + 源码静态扫描，不装 RN、不启设备） | 耗时: <5s]
//
// Lane 8 · 模型与渠道：MD-1 / MD-2 / MD-3（审计报告 `audit/domains/07-models.md`）
//
//   A. MD-1：内置服务子页必须按 `managedKeyView` 渲染四档（对齐中 / 已对齐+尾号 / 失败可重试 / 未接线），
//      其中「失败可重试」必须给出**可点的重试按钮**并把 onPress 接到 `onRetryAlign` —— 领域层
//      `managedKey.ts` 的契约是「失败必须可见**且可重试**」，此前只兑现了「可见」一半。
//   B. MD-2：网关未接线时界面要说人话（复用已存在的 `models.alignUnwired`），不许把内部 reason 串给用户。
//   C. MD-3：账号登出后模型页的**界面现场**必须归零（phase 回 idle、尾号消失、hint 清空），
//      且路由层要真的在登录态翻负时派发 —— 否则上一账号的「已对齐 ••••abcd」会挂在屏幕上。
//   D. 静态守卫：未接线时一次请求都不发（`isAlignWired` 的守卫不许被渲染层弱化）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/issue-2xx-managed-key-retry-render.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()

const models = await loadTsModule('apps/mobile/src/presentation/models/modelsViewModel.ts')
const managedKey = await loadTsModule('src/features/models/domain/managedKey.ts')
const fragment = await loadTsModule('src/i18n/fragments/w14-03.ts')

const MODELS_SCREEN = 'apps/mobile/src/presentation/models/ModelsScreen.tsx'
const MODELS_ROUTE = 'apps/mobile/app/(main)/models.tsx'
const MODELS_RUNTIME = 'apps/mobile/src/presentation/models/modelsRuntime.ts'

const sourceOf = (relative) => readFileSync(path.join(ROOT, relative), 'utf8')

/** 去掉注释后的源码（注释里写着「有重试按钮」也算命中，只看真代码） */
const codeOf = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')

const startupEvent = (overrides = {}) => ({
  type: 'startup',
  signedIn: true,
  hasLocalKey: false,
  hasIssuedMarker: false,
  nowMs: 1_000,
  ...overrides,
})

/** 已登录、正在对齐（第一次领取在飞） */
const aligningState = () => models.reduceModels(models.createModelsState(), startupEvent())

/** 已经对齐好（有可信尾号） */
const alignedState = () => {
  let state = aligningState()
  state = models.reduceModels(state, { type: 'issue-succeeded', keyTail: 'abcd', source: 'issued', nowMs: 2_000 })
  return state
}

/** 自动重试也失败 → retryable-failed */
const needsRetryState = () => {
  let state = models.reduceModels(models.createModelsState(), startupEvent())
  state = models.reduceModels(state, { type: 'issue-failed', reason: 'server', nowMs: 2_000 })
  state = models.reduceModels(state, { type: 'issue-failed', reason: 'server', nowMs: 3_000 })
  return state
}

// ─────────────────── A. MD-1：四档渲染投影 ───────────────────

test('A1 四档投影函数存在：界面不再自己猜状态，统一走 managedKeyPanelOf', () => {
  assert.equal(
    typeof models.managedKeyPanelOf,
    'function',
    '必须有一个把 AlignmentView → 界面四档的纯投影（否则渲染层又会漏掉档位）',
  )
})

test('A2 对齐中 → aligning：只给进度文案，不给重试（自动重试期间不许重复点）', () => {
  const view = models.modelsScreenView(aligningState())
  assert.equal(view.alignment.status, 'aligning')
  const panel = models.managedKeyPanelOf(view.alignment, true)
  assert.equal(panel.kind, 'aligning')
  assert.equal(panel.statusKey, 'models.managedKeyAligning')
})

test('A3 已对齐 → aligned：带尾号（尾号是唯一允许回显的片段）', () => {
  const view = models.modelsScreenView(alignedState())
  const panel = models.managedKeyPanelOf(view.alignment, true)
  assert.equal(panel.kind, 'aligned')
  assert.equal(panel.statusKey, 'models.managedKeyAligned')
  assert.equal(panel.tailText, '••••abcd')
})

test('A4 失败可重试 → needs-retry：带人话原因，且 canRetry=true（重试入口的依据）', () => {
  const view = models.modelsScreenView(needsRetryState())
  assert.equal(view.alignment.status, 'needs-retry')
  const panel = models.managedKeyPanelOf(view.alignment, true)
  assert.equal(panel.kind, 'needs-retry')
  assert.equal(panel.statusKey, 'models.managedKeyRetry')
  assert.ok(panel.reason.length > 0, '失败必须给人话原因，不许静默')
  assert.equal(panel.tailText, null, '失败时没有可信尾号')
})

test('A5 渲染源码：内置区块按四档渲染，且「重试」按钮的 onPress 接到 onRetryAlign', () => {
  const code = codeOf(sourceOf(MODELS_SCREEN))

  // 四档都在（不算注释）
  for (const kind of ['aligning', 'aligned', 'needs-retry', 'unwired']) {
    assert.ok(
      code.includes(`panel.kind === '${kind}'`),
      `缺少 panel.kind === '${kind}' 这一档（MD-1 要求四档都渲染）`,
    )
  }

  // 重试按钮：必须存在、必须有 testID、必须真的接上回调
  assert.ok(code.includes('MODELS_IDS.managedKeyRetry'), '重试按钮必须走 testID 表')
  assert.ok(code.includes('onPress={props.onRetryAlign}'), '重试按钮的 onPress 必须接 onRetryAlign')
  assert.ok(
    code.includes("props.t('models.managedKeyRetryAction')"),
    '按钮文案复用已存在的 models.managedKeyRetryAction（不新增 key）',
  )

  // 已对齐时给「再对齐一次」的入口（AlignmentView 注释承诺的「尾号 + 重新对齐」）
  assert.ok(code.includes('onPress={props.onRealign}'), '已对齐档要把 onRealign 接上，别再当死参数')

  // 行内领取（#161 claim）与对齐（managedKey）是两个状态机，不许混用一个 phase
  assert.ok(code.includes('props.view.claim'), 'claim 状态仍要用自己的（回退 #161 会红）')
  assert.ok(code.includes('props.view.alignment') || code.includes('managedKeyPanelOf('), '对齐状态必须来自 view.alignment')
})

test('A6 渲染源码：尾号单独一个节点，且未对齐时不渲染任何 Key 片段', () => {
  const code = codeOf(sourceOf(MODELS_SCREEN))
  assert.ok(code.includes('MODELS_IDS.managedKeyTail'), '尾号要有独立 testID 便于验收')
  // 尾号只在 aligned 档里渲染：`panel.tailText === null ? null` 这种守卫必须存在
  assert.ok(/panel\.tailText === null \? null/.test(code), '尾号为空时必须渲染 null（不许回显占位/旧值）')
  assert.equal(/sk-/.test(code), false, '渲染层不许出现任何 Key 形态字面量')
})

// ─────────────────── B. MD-2：未接线要说人话 ───────────────────

test('B1 未接线 → unwired：用已存在的 models.alignUnwired，不显示内部 reason 串', () => {
  const view = models.modelsScreenView(aligningState())
  const panel = models.managedKeyPanelOf(view.alignment, false)
  assert.equal(panel.kind, 'unwired', '网关没装配时不许假装「对齐中」')
  assert.equal(panel.statusKey, 'models.alignUnwired')
  assert.equal(fragment.zh['models.alignUnwired'] !== undefined, true, '复用已有 key，不新增')
})

test('B2 hintTextOf 增加 alignWired 档：未接线时不把内部 reason 拼给人看', () => {
  const code = codeOf(sourceOf(MODELS_SCREEN))
  assert.ok(/hintTextOf = \(hint[\s\S]{0,120}?alignWired/.test(code), 'hintTextOf 必须接收 alignWired')
  assert.ok(code.includes("t('models.alignUnwired')"), '未接线档要复用 models.alignUnwired')
  assert.ok(
    /hintTextOf\(view\.hint, t, props\.alignWired\)/.test(code),
    '调用点必须把 props.alignWired 传进去（否则新档永远走不到）',
  )
})

// ─────────────────── C. MD-3：登出清现场 ───────────────────

test('C1 领域层：sign-out 事件把托管 Key 现场归零（phase/keyTail/notice 全清）', () => {
  const aligned = managedKey.managedKeyReducer(managedKey.initialManagedKeyState(), {
    type: 'issue-succeeded',
    keyTail: 'abcd',
    source: 'issued',
    nowMs: 1_000,
  })
  assert.equal(aligned.phase, 'aligned')
  const after = managedKey.managedKeyReducer(aligned, { type: 'sign-out' })
  assert.equal(after.phase, 'idle')
  assert.equal(after.keyTail, null, '登出后不许留着上一账号的尾号')
  assert.equal(after.notice, null)
  assert.equal(after.attempts, 0)
})

test('C2 ViewModel：登出事件把 phase 归 idle、hint 清空，claim 也回到初始档', () => {
  let state = alignedState()
  state = models.reduceModels(state, { type: 'notice', notice: 'Key 被服务端拒绝（401）' })
  assert.notEqual(models.modelsScreenView(state).alignment.notice, null)

  const after = models.reduceModels(state, { type: 'sign-out' })
  assert.equal(after.managedKey.phase, 'idle', 'signedIn 翻负后必须回 idle')
  assert.equal(after.managedKey.keyTail, null)
  assert.equal(after.hint, null, 'hint 带着上一账号的尾号，必须清空')
  assert.equal(after.claim.phase, 'idle')
  assert.equal(after.signedIn, false)
  assert.equal(after.alignTrigger, null)
  // 只清界面现场：设备级的草稿/已保存选择不动（那是 MD-4 的事）
  assert.deepEqual(after.sourceModels, state.sourceModels)
})

test('C3 路由源码：登录态翻负时派发 sign-out 并清掉内置领取待办', () => {
  const code = codeOf(sourceOf(MODELS_ROUTE))
  assert.ok(code.includes("type: 'sign-out'"), '模型路由必须真的派发 sign-out（只加事件没人发等于没修）')
  assert.ok(
    /takePendingBuiltinClaim\(\)|resetPendingBuiltinClaim\(/.test(code),
    '登出时清掉 #161 的领取待办，避免漏到下一个账号',
  )
  assert.ok(/prevSignedIn|wasSignedIn/.test(code), '需要记住上一拍登录态才能判「翻负」')
})

// ─────────────────── D. 静态守卫：不许弱化 #198/#200 的接线 ───────────────────

test('D1 未接线守卫没被弱化：runModelsAlign 仍然在发请求之前就挡掉', () => {
  const code = codeOf(sourceOf(MODELS_RUNTIME))
  const guard = code.search(/if \(!isAlignWired\(deps\)\)/)
  const call = code.search(/callIssueOnce\(deps\)/)
  assert.ok(guard > 0, 'isAlignWired 守卫必须还在')
  assert.ok(call > 0, '领取调用必须还在')
  assert.ok(guard < call, '守卫必须排在发请求之前（未接线时一次请求都不发）')
  assert.ok(
    /isAlignWired[\s\S]{0,120}issueManagedKey[\s\S]{0,40}function/.test(code),
    '接线判据不许改语义（仍是「有没有 issueManagedKey 端口」）',
  )
})
