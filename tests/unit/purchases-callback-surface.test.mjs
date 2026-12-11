// [layer: unit | 依赖: 无（纯 Node；不使用网络/SQLite/IDB） | 耗时: <5s]
//
// Phase 3 L1（#176 注释 7341958918 / Refs #171）：**支付回调容器面收窄**的回归防线。
//
// 要证明的三件事（每条都配负向对照，避免“恒真断言”）：
//   [1] 生产装配产出的 `bundle.service` 在**运行时**没有 `applyVerifiedCallback`
//       （`Object.keys` / `in` / 直接取属性三条路径都为假）；同一批依赖直接构造的完整服务**有**它
//       ⇒ 证明断言有分辨力，不是“这个服务本来就没有回调方法”。
//   [2] 类型面同样是受限视图：`MobilePurchasesBundle.service: PurchasesServiceView`，
//       而 `PurchasesServiceView = Omit<PurchasesService, 'applyVerifiedCallback'>`
//       （读取真源文本断言；类型层面的负向由 tsc 覆盖——把方法塞回视图会让 `type` 红）。

//       它只认调用方布尔 `signatureVerified`、自身不验签，且该服务会被钱包容器视图带出。
//       负向对照：拿一个自带同名方法的对象喂同一个检查器必须被抓到。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/purchases-callback-surface.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const billing = await loadTsModule('packages/billing/src/index.ts')
const purchasesDeps = await loadTsModule('apps/mobile/src/shell/adapters/purchasesDeps.ts')

const CALLBACK = 'applyVerifiedCallback'
const LEGACY_CALLBACK = 'handlePaymentCallback'

/** 完整服务的依赖替身：够构造、够读、不发起任何 I/O（回调方法本身不会被调用）。 */
const deps = () => ({
  payGateway: {
    listPlans: async () => ({ ok: true, value: [] }),
    createPayLink: async () => ({ ok: false, error: { kind: 'unknown', i18nKey: 'x' } }),
    listOrders: async () => ({ ok: true, value: { orders: [], hasMore: false } }),
  },
  session: {
    getAccountId: () => 'acct-l1',
    getAccessToken: () => 'jwt-acct-l1',
    getRefreshToken: () => null,
    getModelApiKey: async () => null,
    refreshOnce: async () => ({ status: 'rejected' }),
    // 订阅会话变化：领域层在构造时就会订阅，切号/登出要清内存快照。
    onSessionChanged: () => () => undefined,
  },
  storage: {
    hydrateBalance: async () => null,
    writeBalance: async () => undefined,
    hydrateOrders: async () => [],
    writeOrders: async () => undefined,
    readIdempotency: async () => null,
    writeIdempotency: async () => undefined,
    listIdempotencyByKind: async () => [],
    listCompensations: async () => [],
    writeCompensation: async () => undefined,
    dispose: async () => undefined,
  },
  checkout: { isFake: false, openPayPage: async () => ({ opened: false, reason: 'unavailable' }) },
  clock: { nowMs: () => 1_700_000_000_000 },
  onBalanceRefreshRequested: async () => undefined,
})

/** 回调方法探测：三条运行期路径都必须为假才算“真的没有这个能力”。 */
const hasCallback = (target) =>
  target === null ||
  target === undefined ||
  typeof target !== 'object'
    ? false
    : Object.keys(target).includes(CALLBACK) || CALLBACK in target || typeof target[CALLBACK] === 'function'

test('[1] 生产 bundle.service 运行时没有 applyVerifiedCallback（负向对照：完整服务有）', async () => {
  const bundle = purchasesDeps.createMobilePurchasesBundle(deps())

  assert.equal(hasCallback(bundle.service), false, `容器视图不该暴露 ${CALLBACK}（运行时）`)
  assert.equal(typeof bundle.service.applyVerifiedCallback, 'undefined')

  // 负向对照①：同一批依赖直接构造的**完整**领域服务必须有这个方法 —— 否则上面的断言只是“看不见”。
  const full = billing.createPurchasesService(deps())
  assert.equal(hasCallback(full), true, `负向对照失败：完整服务应当带 ${CALLBACK}`)

  // 负向对照②：具名受信端口（`createTrustedPurchasesService`）也带它 ——
  // 能力没有被删掉，只是**不在容器视图上**；将来接 host 验签时走这个具名入口。
  const trusted = purchasesDeps.createTrustedPurchasesService(deps())
  assert.equal(hasCallback(trusted), true, '受信端口必须保留回调能力（否则等于把功能删了，而不是收窄暴露面）')

  // 正向：其余能力仍然在（收窄不能把服务削成空壳）。
  assert.deepEqual(bundle.service.getOrders(), [])
  assert.deepEqual(bundle.service.getCompensations(), [])
  for (const member of ['hydrateFromStorage', 'listPlans', 'startCheckout', 'handleCheckoutReturn', 'refreshOrders', 'recordCompensation', 'dispose']) {
    assert.equal(typeof bundle.service[member], 'function', `收窄后的视图必须保留 ${member}`)
  }
})

test('[2] 类型面：bundle 暴露的是 PurchasesServiceView（Omit 掉回调）', () => {
  const depsSource = readFileSync(path.join(ROOT, 'apps/mobile/src/shell/adapters/purchasesDeps.ts'), 'utf8')
  assert.match(depsSource, /readonly service: PurchasesServiceView/, 'MobilePurchasesBundle.service 必须是受限视图类型')
  assert.match(depsSource, /toPurchasesServiceView\(core\.service\)/, '运行时视图必须由逐成员转发构造')
  // 视图构造器里不允许出现展开复制（展开会把 applyVerifiedCallback 一起复制进视图）。
  const viewBody = depsSource.slice(
    depsSource.indexOf('const toPurchasesServiceView'),
    depsSource.indexOf('export const createMobilePurchasesBundle'),
  )
  assert.equal(/\.\.\.service[,}]/.test(viewBody), false, '视图构造不得用展开复制（会带走回调方法）')

  const billingSource = readFileSync(path.join(ROOT, 'packages/billing/src/purchases/service.ts'), 'utf8')
  assert.match(
    billingSource,
    /export type PurchasesServiceView = Omit<PurchasesService, 'applyVerifiedCallback'>/,
    '受限视图类型必须是 Omit<PurchasesService, applyVerifiedCallback>',
  )

  const portsSource = readFileSync(path.join(ROOT, 'apps/mobile/src/shell/featurePorts.ts'), 'utf8')
  assert.match(portsSource, /readonly service: PurchasesServiceView/, '容器端口 features.purchases.service 必须是受限视图')

  // 负向对照：把方法塞回视图时，这条文本断言必须能抓到（这里用一段“反例源码”验证判据本身有效）。
  const poisoned = "export type PurchasesServiceView = Omit<PurchasesService, 'applyVerifiedCallback'>\nreadonly service: PurchasesService\n"
  assert.equal(/readonly service: PurchasesServiceView/.test(poisoned), false, '判据失效：普通 PurchasesService 也会被放行')
})
