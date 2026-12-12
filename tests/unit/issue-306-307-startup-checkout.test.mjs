import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { resolveSignedIn, subscribeWalletAccount } = await loadTsModule('apps/mobile/src/presentation/wallet/oursServicesPorts.ts')
const { createNativeCheckoutPort } = await loadTsModule('apps/mobile/src/infrastructure/platform/native/checkoutNative.ts')
const { canUseRecoveryWorkspaceFor, openSelectedWorkspace } = await loadTsModule('apps/mobile/src/shell/adapters/recoveryWorkspace.ts')
const { createStartupFeedbackDiagnostics } = await loadTsModule('apps/mobile/src/shell/startupFeedbackDiagnostics.ts')
const read = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')
const layout = read('apps/mobile/app/_layout.tsx')
const endpoints = JSON.parse(read('config/endpoints.json'))

test('#306 known migration failures only persist redacted feedback and activate the independent workspace', async () => {
  const records = new Map()
  const control = {
    get: async (key) => records.get(key) ?? null,
    set: async (key, value) => records.set(key, value),
  }
  const code = 'legacy-migration-failed'
  const diagnostics = createStartupFeedbackDiagnostics()
  await diagnostics.attach(control)
  let primaryCalls = 0
  const isolatedRows = []
  const options = {
    control,
    primary: async () => { primaryCalls++; throw Object.assign(new Error('private migration detail'), { code }) },
    isolated: async () => isolatedRows,
    onPrimaryFailure: (error) => {
      void diagnostics.record({ outcome: 'blocked', stage: 'assemble', failureCode: error.code, detail: error.message })
      return canUseRecoveryWorkspaceFor(error.code)
    },
  }
  const boot = await openSelectedWorkspace(options)
  assert.equal(boot.isolated, true)
  boot.value.push('new conversation')
  assert.deepEqual((await openSelectedWorkspace(options)).value, ['new conversation'])
  assert.equal(primaryCalls, 1)
  const restoredDiagnostics = createStartupFeedbackDiagnostics()
  await restoredDiagnostics.attach(control)
  assert.equal(restoredDiagnostics.entries()[0].failureCode, code)
  assert.doesNotMatch(JSON.stringify(restoredDiagnostics.entries()), /private migration detail/)
  assert.doesNotMatch(layout, /<RescueScreen|<LegacyRecordsNotice|<DiagnosticsFold|<ReadOnlyBanner/)
  assert.match(layout, /<VersionTooNewScreen onRetry=/)
  assert.match(layout, /container: isReady \? result\.container : null/)
})

test('#307 wallet consumes sign-in and sign-out changes on the same container', () => {
  let snapshot = { identity: null, token: null }
  const listeners = new Set()
  const container = { features: { accounts: { service: {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
  } } } }
  const values = [resolveSignedIn(container)]
  const unsubscribe = subscribeWalletAccount(container, () => values.push(resolveSignedIn(container)))
  snapshot = { identity: { accountId: 'example' }, token: { accessToken: 'test-placeholder' } }
  for (const notify of listeners) notify()
  snapshot = { identity: null, token: null }
  for (const notify of listeners) notify()
  unsubscribe()
  assert.deepEqual(values, [false, true, false])
  assert.equal(listeners.size, 0)
  assert.match(read('apps/mobile/app/(main)/wallet.tsx'), /useSyncExternalStore\(subscribeAccount, readSignedIn, readSignedIn\)/)
})

test('#307 Android opens an allowlisted HTTPS destination without claiming payment', async () => {
  const url = `https://${endpoints.pay.checkoutAllowedHosts[0]}/checkout`
  const openedUrls = []
  const queries = []
  const port = createNativeCheckoutPort({
    module: { open: async (input) => { openedUrls.push(input.url); return { opened: true } } },
    allowedHosts: endpoints.pay.checkoutAllowedHosts,
    lookupOrder: async (id) => { queries.push(id); return id === 'server-paid' ? { status: 'paid' } : undefined },
  })
  assert.deepEqual(await port.openPayPage({ orderId: 'pay-link', url }), { opened: true })
  assert.deepEqual(queries, [], 'launch does not verify or change order state')
  await assert.rejects(port.openPayPage({ orderId: 'pay-link', url: 'https://wrong.example/checkout' }))
  await assert.rejects(port.openPayPage({ orderId: 'pay-link', url: url.replace('https:', 'http:') }))
  assert.deepEqual(openedUrls, [url])
  await assert.rejects(port.verifyPayment({ orderId: 'not-found', clientClaim: 'paid' }))
  const verified = await port.verifyPayment({ orderId: 'server-paid' })
  assert.equal(verified.status, 'paid')
  assert.match(layout, /checkoutAllowedHosts: endpointsConfig\.pay\.checkoutAllowedHosts/)
  assert.match(layout, /directCheckoutUrl: endpointsConfig\.pay\.cardShopUrl/)
  assert.match(read('apps/mobile/src/shell/adapters/productionAssembly.ts'), /result\.data\.orders\.find\(\(order\) => order\.orderId === orderId\)/)

  assert.equal(endpoints.pay.cardShopUrl, 'https://wzyp.cn/shop/DIWOOHLR')
  const shopParsed = new URL(endpoints.pay.cardShopUrl)
  assert.equal(shopParsed.protocol, 'https:')
  assert.ok(endpoints.pay.checkoutAllowedHosts.includes(shopParsed.host))
  assert.deepEqual(await port.openPayPage({ orderId: 'pay-link', url: endpoints.pay.cardShopUrl }), { opened: true })
  assert.equal(openedUrls.at(-1), endpoints.pay.cardShopUrl)
})
