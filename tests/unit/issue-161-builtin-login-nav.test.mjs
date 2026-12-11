// [layer: unit | 依赖: 无（纯 Node + 内存桩，无 RN 渲染、无真实网络） | 耗时: <2s]
//
// Issue #161：未登录点「内置服务」= toast（自动消失、带「去登录」、无「取消」）+ 立即跳到
// 「账户与消费 → 账号」页 + 不发领取请求 + 记下登录后自动续领。
// 基准：92b87a24:src/components/consume/AccountConsumePage.tsx:338-428、
//       src/components/settings/sourceAccordion.ts / sourceAccordionRuntime.ts。
//
//   node --test tests/unit/issue-161-builtin-login-nav.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()

const vm = await loadTsModule('apps/mobile/src/presentation/models/modelsViewModel.ts')
const rt = await loadTsModule('apps/mobile/src/presentation/models/modelsRuntime.ts')
const notice = await loadTsModule('apps/mobile/src/presentation/settings/settingsNotice.ts')
const zh = (await loadTsModule('src/i18n/zh.ts')).zh
const en = (await loadTsModule('src/i18n/en.ts')).en

const sourceOf = (relative) => readFileSync(path.join(ROOT, relative), 'utf8')
const codeOf = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

const harness = () => {
  let state = vm.createModelsState()
  const events = []
  return {
    get state() {
      return state
    },
    events,
    dispatch: (event) => {
      events.push(event)
      state = vm.reduceModels(state, event)
    },
  }
}

const countingDeps = (result) => {
  const calls = { issue: 0, save: [] }
  return {
    calls,
    deps: {
      issueManagedKey: async () => {
        calls.issue += 1
        return result
      },
      saveSource: async (input) => {
        calls.save.push(input)
        return { ok: true }
      },
      nowMs: () => 1,
    },
  }
}

test('#161-1 未登录点内置行：一个领取请求都不发，记下登录后续领，状态 need-login', async () => {
  rt.resetPendingBuiltinClaim()
  const h = harness()
  const { deps, calls } = countingDeps({ ok: true, apiKey: 'k', keyTail: 'abcd' })
  assert.deepEqual(rt.planBuiltinClick({ signedIn: false, hasKey: false }), { action: 'need-login', resume: true })
  const outcome = await rt.runBuiltinClaim(h.dispatch, deps, { signedIn: false })
  assert.deepEqual(outcome, { kind: 'need-login' })
  assert.equal(calls.issue, 0, '未登录不许发领取请求')
  assert.equal(calls.save.length, 0, '未登录不许改当前来源')
  assert.equal(rt.hasPendingBuiltinClaim(), true, '必须记下「登录后自动继续领取」')
  assert.equal(h.state.claim.phase, 'need-login')
  assert.equal(h.state.accordion.activeRow ?? null, null, '未登录不选中内置行')
})

test('#161-3/4 已登录领取：领取中 → 成功才选中（✓），待办被消费', async () => {
  rt.resetPendingBuiltinClaim()
  rt.markPendingBuiltinClaim()
  assert.equal(rt.takePendingBuiltinClaim(), true)
  assert.equal(rt.hasPendingBuiltinClaim(), false, 'take 只消费一次')
  const h = harness()
  const { deps, calls } = countingDeps({ ok: true, apiKey: 'sk-test-only', keyTail: 'abcd', source: 'issued' })
  const outcome = await rt.runBuiltinClaim(h.dispatch, deps, { signedIn: true })
  assert.deepEqual(outcome, { kind: 'claimed' })
  assert.equal(calls.issue, 1)
  const types = h.events.map((e) => e.type)
  assert.deepEqual(types, ['claim-started', 'issue-succeeded', 'select-row', 'claim-ok'], '✓ 只能落在拿到 Key 之后')
  assert.deepEqual(calls.save, [{ sourceId: 'builtin' }])
  const view = vm.modelsScreenView(h.state)
  assert.equal(view.rows.find((r) => r.id === 'builtin').isActive, true)
  assert.equal(view.claim.phase, 'idle')
})

test('#161-3 领取失败：不选中，行内原因 + 可重试', async () => {
  const h = harness()
  const { deps, calls } = countingDeps({ ok: false, reason: 'network' })
  const outcome = await rt.runBuiltinClaim(h.dispatch, deps, { signedIn: true })
  assert.deepEqual(outcome, { kind: 'failed', reason: 'network' })
  assert.equal(calls.save.length, 0, '失败不许切来源')
  assert.deepEqual(h.state.claim, { phase: 'failed', reason: 'network' })
  assert.equal(vm.modelsScreenView(h.state).rows.find((r) => r.id === 'builtin').isActive, false)
})

test('#161-4 领取中整行禁用（渲染源码）', () => {
  const code = codeOf(sourceOf('apps/mobile/src/presentation/models/ModelsScreen.tsx'))
  assert.match(code, /disabled=\{row\.id === 'builtin' && claiming\}/)
  assert.match(code, /settingsSourceStatusClaiming/)
  assert.match(code, /settingsManagedKeyClaimFailed/)
  assert.match(code, /MODELS_IDS\.builtinClaimRetry/)
})

test('#161-2 模型来源页不渲染常驻提示卡，也不内嵌登录表单', () => {
  for (const file of ['apps/mobile/src/presentation/models/ModelsScreen.tsx', 'apps/mobile/app/(main)/models.tsx']) {
    const code = codeOf(sourceOf(file))
    assert.doesNotMatch(code, /AccountAuthCard/, `${file} 不许内嵌登录表单`)
    assert.doesNotMatch(code, /signedOutPrompt|signedOutToast/, `${file} 不许保留常驻提示卡 / 页内 toast`)
    assert.doesNotMatch(code, /'取消'|settingsSourceCancel/, `${file} 不许有「取消」`)
  }
})

test('#161-1 跳转落点 = 账户与消费 → 账号页，并带上那条 toast', () => {
  assert.equal(notice.BUILTIN_CLAIM_NEED_LOGIN_HREF, '/settings?page=auth&notice=builtinClaimNeedLogin')
  const n = notice.settingsNoticeOf('builtinClaimNeedLogin')
  assert.deepEqual(n, {
    messageKey: 'settingsSourceClaimNeedLogin',
    actionKey: 'settingsSourceClaimNeedLoginAction',
    durationMs: 8000,
  })
  assert.equal(notice.settingsNoticeOf('anything-else'), null, '非白名单不弹')
  assert.equal(notice.settingsNoticeOf(undefined), null)
  // 文案逐字取自基准 92b87a24:src/i18n/zh.ts:1217-1218 / en.ts:1199-1200
  assert.equal(zh.settingsSourceClaimNeedLogin, '内置服务的凭证需要登录后领取，请先登录或注册。')
  assert.equal(zh.settingsSourceClaimNeedLoginAction, '去登录')
  assert.equal(en.settingsSourceClaimNeedLoginAction, 'Sign in')
  const route = codeOf(sourceOf('apps/mobile/app/(main)/settings.tsx'))
  assert.match(route, /setTimeout\(\(\) => setNotice\(null\), notice\.notice\.durationMs\)/, 'toast 必须自动消失')
  assert.match(route, /<Toast/)
  const models = codeOf(sourceOf('apps/mobile/app/(main)/models.tsx'))
  assert.match(models, /router\.push\(BUILTIN_CLAIM_NEED_LOGIN_HREF\)/, '未登录立即导航到账号页')
  assert.match(models, /takePendingBuiltinClaim\(\)/, '登录回来自动续领')
})
