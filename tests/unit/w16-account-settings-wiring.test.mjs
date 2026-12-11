// [layer: unit | 依赖: 无（纯函数 + 注入端口，不装 RN、不启设备） | 耗时: <5s]
//
// fix-account：账户 / 设置侧「写了没接」的接线守卫。
//   A. 主题三态：`resolveScheme`（light/dark 显式选择压过系统，system 跟系统，系统 null 按浅色）+ 外部 store 订阅；
//   B. /models「确认」：Key 先写进该来源自己的槽、再切当前选择（聊天 `selection.read()` 读到同一份）；
//      没填 Key 且槽里没有 → 拒绝保存、选择不动；Key 明文不进 dispatch 的草稿（成功后被清空）；
//   C. 钱包：兑换只走领域服务，`ports.features.wallet.gateway` 的鸭子分支已删除。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w16-account-settings-wiring.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()

const pref = await loadTsModule('packages/ui-native/src/theme/themePreference.ts')
const runtime = await loadTsModule('apps/mobile/src/presentation/models/modelsRuntime.ts')
const vm = await loadTsModule('apps/mobile/src/presentation/models/modelsViewModel.ts')

test('A 主题：显式选择压过系统，system 跟系统，系统 null 按浅色', () => {
  assert.equal(pref.resolveScheme('dark', 'light'), 'dark')
  assert.equal(pref.resolveScheme('light', 'dark'), 'light')
  assert.equal(pref.resolveScheme('system', 'dark'), 'dark')
  assert.equal(pref.resolveScheme('system', 'light'), 'light')
  assert.equal(pref.resolveScheme('system', null), 'light')
})

test('A 主题：偏好 store 通知订阅者，重复值不通知，非法值被忽略', () => {
  let calls = 0
  const off = pref.subscribeThemePreference(() => {
    calls += 1
  })
  pref.setThemePreference('dark')
  assert.equal(pref.getThemePreference(), 'dark')
  pref.setThemePreference('dark')
  pref.setThemePreference('bogus')
  assert.equal(calls, 1)
  assert.equal(pref.getThemePreference(), 'dark')
  off()
  pref.setThemePreference('system')
  assert.equal(calls, 1)
})

const makeContainer = (opts = {}) => {
  const slots = new Map(Object.entries(opts.slots ?? {}))
  const log = []
  let selection = null
  const container = {
    features: {
      models: {
        select: async (input) => {
          log.push(['select', input.sourceId])
          selection = { ...input }
        },
        current: async () => selection,
      },
    },
    ports: {
      features: {
        models: {
          credentials: {
            read: async (id) => slots.get(id) ?? null,
            write: async (id, secret) => {
              log.push(['write', id])
              slots.set(id, secret)
            },
          },
        },
      },
    },
  }
  return { container, slots, log, selection: () => selection }
}

const openedState = (row, patch) => {
  let state = vm.createModelsState()
  state = vm.reduceModels(state, { type: 'open-row', row })
  state = vm.reduceModels(state, { type: 'edit-draft', row, patch })
  return state
}

test('B 确认：先写 Key 再切选择，成功后草稿里的明文被清空', async () => {
  const { container, slots, log, selection } = makeContainer()
  const deps = runtime.createModelsRuntimeDeps(container)
  const state = openedState('thirdparty', { baseUrl: 'https://example.test/v1', model: 'm-1', apiKey: 'sk-secret-123' })
  const events = []
  const outcome = await runtime.runModelsConfirm(state, (e) => events.push(e), deps)
  assert.equal(outcome.status, 'saved')
  assert.deepEqual(log, [['write', 'thirdparty'], ['select', 'thirdparty']])
  assert.equal(slots.get('thirdparty'), 'sk-secret-123')
  assert.equal(selection().baseUrl, 'https://example.test/v1')
  assert.equal(selection().model, 'm-1')
  // 先清明文草稿，再 select-row：保存成功 = 用户确认采用这一行，标记落到这里（#145，527c6f3；基准「展开 ≠ 生效」）
  assert.deepEqual(events, [
    { type: 'edit-draft', row: 'thirdparty', patch: { apiKey: '' } },
    { type: 'select-row', row: 'thirdparty' },
  ])
  assert.equal(JSON.stringify(outcome).includes('sk-secret'), false)
})

test('B 确认：没填 Key 且该来源槽里没有 → 拒绝保存，当前选择不动', async () => {
  const { container, log } = makeContainer({ slots: { other: 'x' } })
  const deps = runtime.createModelsRuntimeDeps(container)
  const state = openedState('thirdparty', { baseUrl: 'https://example.test/v1', model: 'm-1', apiKey: '' })
  const outcome = await runtime.runModelsConfirm(state, () => undefined, deps)
  assert.deepEqual(outcome, { status: 'failed', reason: 'credential-missing' })
  assert.deepEqual(log, [])
})

test('B 确认：槽里已有 Key 时可只改地址 / 模型；地址或模型缺失 → invalid', async () => {
  const { container, log } = makeContainer({ slots: { thirdparty: 'old' } })
  const deps = runtime.createModelsRuntimeDeps(container)
  const ok = await runtime.runModelsConfirm(
    openedState('thirdparty', { baseUrl: 'https://example.test/v1', model: 'm-2', apiKey: '' }),
    () => undefined,
    deps,
  )
  assert.equal(ok.status, 'saved')
  assert.deepEqual(log, [['select', 'thirdparty']])
  const bad = await runtime.runModelsConfirm(openedState('thirdparty', { baseUrl: '', model: '', apiKey: 'k' }), () => undefined, deps)
  assert.deepEqual(bad, { status: 'failed', reason: 'invalid' })
})

test('B 确认：容器没装配 → unwired（不假装已保存）', async () => {
  const deps = runtime.createModelsRuntimeDeps(null)
  const outcome = await runtime.runModelsConfirm(openedState('thirdparty', { baseUrl: 'u', model: 'm', apiKey: 'k' }), () => undefined, deps)
  assert.deepEqual(outcome, { status: 'unwired' })
})

test('C 钱包与资料页：不再有 ports.features.wallet.gateway 鸭子分支，钱包按 USD 且无自动兑换', () => {
  const walletSrc = readFileSync(path.join(ROOT, 'apps/mobile/src/presentation/wallet/walletRuntime.ts'), 'utf8')
  assert.equal(/walletGateway|wallet\?\.gateway/.test(walletSrc), false)
  assert.equal(/\bexecuteAutoRedeem\b|\bcreateGatewayAutoRedeem\b/.test(walletSrc), false)
  assert.match(walletSrc, /\bbalanceUsd\b/)

  const statusSrc = readFileSync(path.join(ROOT, 'apps/mobile/src/presentation/accounts/accountStatusViewModel.ts'), 'utf8')
  assert.match(statusSrc, /\bbalanceUsd\b/)
  assert.match(statusSrc, /\bformatUsd\b/)
})
