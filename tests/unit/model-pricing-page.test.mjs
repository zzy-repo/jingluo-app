// [layer: unit | 依赖: 无（纯数据 + 网络端口替身 + 源码静态门禁） | 耗时: <1s]
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { createRoot, findAll, settle, textOf, unmount } from '../fixtures/domain06-07/mini-react.mjs'
import { fixtureUrl, inlineModule, installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve({
  stubs: {
    react: fixtureUrl('domain06-07/mini-react.mjs'),
    'react/jsx-runtime': fixtureUrl('domain06-07/mini-react.mjs'),
    'react/jsx-dev-runtime': fixtureUrl('domain06-07/mini-react.mjs'),
    'react-native': inlineModule(
      'export const ActivityIndicator = "ActivityIndicator"; export const StyleSheet = { create: (x) => x }; export const Text = "Text"; export const View = "View"',
    ),
    'react-native-svg': inlineModule('export const Circle = "Circle"; export const Path = "Path"; export const Svg = "Svg"'),
    '@jingluo/ui-native': inlineModule(
      'export const Button = (props) => ({ type: "Button", props, key: null }); export const itemTestId = (a,b,c) => `${a}.${b}.${c}`; export const testId = (a,b) => `${a}.${b}`; export const useTokens = () => ({ scheme: "light", uiTheme: "classic", color: { text: "#111111", textSecondary: "#666666", textMuted: "#888888", danger: "#CC0000", bgElevated: "#FFFFFF" } })',
    ),
  },
})

const navMod = await loadTsModule('apps/mobile/src/presentation/settings/settingsNavigation.ts')
const portMod = await loadTsModule('src/services/net/port.ts')
const pricingNetMod = await loadTsModule('src/services/net/modelPricingDirectory.ts')
const pricingPageMod = await loadTsModule('apps/mobile/src/presentation/settings/ModelPricingPage.tsx')
const guardsMod = await loadTsModule('packages/ui-native/src/guards.ts')
const zhMod = await loadTsModule('src/i18n/zh.ts')
const enMod = await loadTsModule('src/i18n/en.ts')

test('账户与消费 › 模型价格表：导航返回路径与切页方向契约', () => {
  assert.equal(navMod.parentSettingsPage('pricing'), 'account')
  assert.equal(navMod.settingsPageDirection('account', 'pricing'), 1)
  assert.equal(navMod.settingsPageDirection('pricing', 'account'), -1)
  assert.equal(navMod.settingsPageDirection('pricing', 'home'), -1)
})

test('模型价格表接口解析：完整支持信封结构、按 token / 按次、可空原价/角标、排序与品牌图标复用兜底', () => {
  const parsed = pricingNetMod.parseModelPricingDirectory({
    code: 0,
    data: {
      updated_at: 1797258000000,
      currency: 'CNY',
      footnote: '动态注脚文案',
      items: [
        {
          id: 'neko-3.8-flash-per-call',
          display_name: '小猫 3.8 Flash (按次)',
          brand: 'neko',
          billing: 'per_call',
          sort_order: 20,
          badge: { kind: 'per_call', label: '按次计费', rate: null },
          input: null,
          output: null,
          per_call: { current: 0.05, official: null },
        },
        {
          id: 'future-new-model',
          display_name: '新品牌模型',
          brand: 'future-brand',
          billing: 'per_1m_tokens',
          sort_order: 5,
          badge: null,
          input: { current: '1.5', official: null },
          output: { current: '4.0', official: 4.0 },
        },
        {
          id: 'deepseek-v4.1-flash',
          display_name: 'DeepSeek-V4.1-Flash',
          brand: 'deepseek',
          billing: 'per_1m_tokens',
          sort_order: 1,
          badge: { kind: 'discount', label: '限时4折', rate: 0.4 },
          input: { current: 0.8, official: 2.0 },
          output: { current: 3.2, official: 8.0 },
        },
      ],
    },
  })

  assert.equal(parsed.status, 'ready')
  assert.equal(parsed.footnote, '动态注脚文案')
  assert.deepEqual(
    parsed.items.map((item) => item.id),
    ['deepseek-v4.1-flash', 'future-new-model', 'neko-3.8-flash-per-call'],
  )
  assert.equal(parsed.items[0].badge.label, '限时4折')
  assert.equal(parsed.items[1].brand, 'neko', '未知品牌复用现有 neko 图标兜底')
  assert.equal(parsed.items[1].badge, null, '无折扣角标时不渲染')
  assert.equal(parsed.items[1].input.current, 1.5, '兼容后端字符串数字价格')
  assert.equal(parsed.items[1].input.official, null)
  assert.equal(parsed.items[2].billing, 'per_call')
  assert.equal(parsed.items[2].perCall.current, 0.05)

  const bizErr = pricingNetMod.parseModelPricingDirectory({ code: 500, msg: '定价维护中' })
  assert.equal(bizErr.status, 'failed')
  assert.match(bizErr.detail, /定价维护中/)

  assert.equal(pricingPageMod.formatPriceValue('CNY', 0.8), '¥0.80')
  assert.equal(pricingPageMod.formatPriceValue('USD', 2), '$2.00')
  assert.equal(pricingPageMod.formatPriceValue('CNY', 0.005), '¥0.005')
  assert.equal(pricingPageMod.pairModelPricingRows(parsed.items).length, 2)
})

test('模型价格表接口读取器：免鉴权拉取、15s 缓存命中、refresh 强制刷新及异常诚实失败（不返回假价格）', async () => {
  let calls = 0
  let now = 1_000_000
  let nextResponse = {
    data: {
      code: 0,
      data: {
        currency: 'CNY',
        items: [
          {
            id: 'deepseek-v3.2',
            display_name: 'DeepSeek-V3.2',
            brand: 'deepseek',
            billing: 'per_1m_tokens',
            badge: { kind: 'discount', rate: 0.4 },
            input: { current: 1.6, official: 4.0 },
            output: { current: 2.4, official: 6.0 },
          },
        ],
      },
    },
  }
  const seenUrls = []
  const reader = pricingNetMod.createModelPricingDirectory({
    baseUrl: 'https://pricing.example.test/',
    now: () => now,
    network: {
      async fetchJson(req) {
        calls += 1
        seenUrls.push(req.url)
        if (nextResponse instanceof Error) throw nextResponse
        return nextResponse
      },
    },
  })

  const first = await reader()
  assert.equal(first.status, 'ready')
  assert.equal(first.items[0].badge.label, '限时4折')
  assert.equal(seenUrls[0], 'https://pricing.example.test/api/v1/models/pricing')

  const cachedHit = await reader()
  assert.equal(cachedHit.status, 'ready')
  assert.equal(calls, 1)

  // refresh=true 必须穿透缓存拿最新下架/改价结果
  nextResponse = { data: { code: 0, data: { items: [] } } }
  const emptyAfterRefresh = await reader({ refresh: true })
  assert.equal(calls, 2)
  assert.equal(emptyAfterRefresh.status, 'empty')

  // 失败必须诚实返回 failed，绝不退回假价格
  nextResponse = new portMod.NetworkError('http-status', 'HTTP 404', { status: 404 })
  const failed = await reader({ refresh: true })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.reason, 'http-status')
  assert.equal(failed.httpStatus, 404)
})

test('模型价格表：组件零 DOM 泄漏、合规 testID 且已接入实时端口与路由容器', () => {
  const pricingFile = 'apps/mobile/src/presentation/settings/ModelPricingPage.tsx'
  const pricingSrc = readFileSync(path.join(ROOT, pricingFile), 'utf8')
  const accountSrc = readFileSync(
    path.join(ROOT, 'apps/mobile/src/presentation/settings/SettingsScreen.tsx'),
    'utf8',
  )
  const routeSrc = readFileSync(path.join(ROOT, 'apps/mobile/app/(main)/settings.tsx'), 'utf8')

  assert.deepEqual(guardsMod.scanForbiddenDomApis([{ file: pricingFile, source: pricingSrc }]), [])
  assert.deepEqual(guardsMod.scanTestIdSources([{ file: pricingFile, source: pricingSrc }]), [])
  assert.deepEqual(guardsMod.scanInteractiveTestIds([{ file: pricingFile, source: pricingSrc }]), [])

  assert.doesNotMatch(pricingSrc, /MODEL_PRICING_ITEMS/)
  assert.match(pricingSrc, /testId\('settings',\s*'modelPricingLoading'\)/)
  assert.match(pricingSrc, /testId\('settings',\s*'modelPricingRetry'\)/)
  assert.match(accountSrc, /testId\('settings',\s*'openModelPricing'\)/)
  assert.match(accountSrc, /openSettingsPage\('pricing'\)/)
  assert.match(routeSrc, /runtime\.container\?\.ports\.readModelPricing/)
  assert.equal(zhMod.zh.accountConsumeModelPricing, '模型价格表')
  assert.equal(enMod.en.accountConsumeModelPricing, 'Model pricing')
})

test('模型价格表组件渲染：进页复用缓存、异常报错点击重试强刷并完整渲染动态卡片/空态', async () => {
  const t = (key, params) => {
    let text = zhMod.zh[key] ?? key
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v))
      }
    }
    return text
  }

  const refreshFlags = []
  let callIndex = 0
  const loadPricing = async (options = {}) => {
    refreshFlags.push(options.refresh === true)
    callIndex += 1
    if (callIndex === 1) {
      return { status: 'failed', reason: 'http-status', httpStatus: 503, detail: 'HTTP 503' }
    }
    if (callIndex === 2) {
      return {
        status: 'ready',
        currency: 'USD',
        footnote: '实时下发单位说明',
        updatedAt: 1797258000000,
        items: [
          {
            id: 'model-a',
            displayName: 'Model-A',
            brand: 'deepseek',
            currency: 'USD',
            billing: 'per_1m_tokens',
            sortOrder: 1,
            badge: null,
            input: { current: 1.2, official: null },
            output: { current: 3.6, official: 5.0 },
          },
          {
            id: 'model-b',
            displayName: 'Model-B',
            brand: 'neko',
            currency: 'USD',
            billing: 'per_call',
            sortOrder: 2,
            badge: { kind: 'per_call', label: '按次计费', rate: null },
            perCall: { current: 0.05, official: null },
          },
        ],
      }
    }
    return { status: 'empty', footnote: null, updatedAt: null }
  }

  const root = createRoot(pricingPageMod.SettingsModelPricingPage, { t, loadPricing })
  await settle(root)

  assert.deepEqual(refreshFlags, [false], '首次进页不强刷，优先走 15s 短缓存')
  const errorNode = findAll(root.tree, (n) => n.props?.testID === 'settings.modelPricingError')[0]
  assert.ok(errorNode, '失败态显示错误容器')
  assert.match(textOf(errorNode), /HTTP 503/)

  const retryBtn = findAll(root.tree, (n) => n.props?.testID === 'settings.modelPricingRetry')[0]
  assert.ok(retryBtn, '失败态存在重试按钮')
  retryBtn.props.onPress()
  await settle(root)

  assert.deepEqual(refreshFlags, [false, true], '点击重试按钮触发 refresh=true 穿透缓存')
  const gridNode = findAll(root.tree, (n) => n.props?.testID === 'settings.modelPricingGrid')[0]
  assert.ok(gridNode, '重试成功后渲染价格表网格')
  const gridText = textOf(gridNode)
  assert.match(gridText, /Model-A/)
  assert.match(gridText, /\$1\.20/)
  assert.match(gridText, /—/)
  assert.match(gridText, /Model-B/)
  assert.match(gridText, /\$0\.05\/次/)
  assert.match(gridText, /实时下发单位说明/)
  unmount(root)

  const emptyRoot = createRoot(pricingPageMod.SettingsModelPricingPage, { t, loadPricing })
  await settle(emptyRoot)
  const emptyNode = findAll(emptyRoot.tree, (n) => n.props?.testID === 'settings.modelPricingEmpty')[0]
  assert.ok(emptyNode, '空列表渲染空态提示')
  assert.match(textOf(emptyNode), /暂无可展示的模型价格/)
  unmount(emptyRoot)
})
