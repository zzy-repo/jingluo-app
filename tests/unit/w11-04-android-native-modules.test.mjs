// [layer: unit | 依赖: 无（纯 Node；Config Plugin 只做源码静态检查） | 耗时: <1s]
//
// W11-04：六个 Android 原生能力迁到 Expo 端口侧后的**行为证据**。
//
// 四组断言，每组都带负向对照（把实现改坏必须红）：
//   A. 设备指纹 = sha256(ANDROID_ID.trim().toLowerCase(Locale.US) + 包名) —— 与旧 Java 插件逐字节一致，
//      因为老用户的账号身份就钉在这串十六进制上；
//   B. 应用内更新的三道闸门：验签不过 / 版本不前进（降级）/ 摘要不符，都必须**拒绝安装**；
//   C. 收银台：Custom Tabs 打开了、但服务端查不到订单 ⇒ 绝不返回「支付成功」；
//   D. Config Plugin 骨架：导出函数 + 登记四个模块名（它没被 tsc / oxlint 覆盖，只能这样守）。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const appIdentity = JSON.parse(readFileSync(path.join(ROOT, 'config/appIdentity.json'), 'utf8'))
const fingerprint = await loadTsModule('src/services/invite/fingerprint.ts')
const deviceIdentityNative = await loadTsModule(
  'apps/mobile/src/infrastructure/platform/native/deviceIdentityNative.ts',
)
const appUpdateNative = await loadTsModule('apps/mobile/src/infrastructure/platform/native/appUpdateNative.ts')
const checkoutNative = await loadTsModule('apps/mobile/src/infrastructure/platform/native/checkoutNative.ts')
const lifecycleNative = await loadTsModule('apps/mobile/src/infrastructure/platform/native/lifecycleNative.ts')

/** 测试专用包名：与 `config/appIdentity.json` 无关，避免用例跟着产品配置漂移 */
const PACKAGE_NAME = 'com.example.deepseekchat'
const RAW_ANDROID_ID = 'ABCDEF0123456789'
const LOWERED_ANDROID_ID = 'abcdef0123456789'

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

// ── A. 设备指纹算法 ────────────────────────────────────────────────────────────

test('设备指纹：sha256(小写 ANDROID_ID + 包名) 与旧 Java 插件逐字节一致', () => {
  // 旧 DeviceFingerprintPlugin.deviceFingerprint 的算式，逐行对照：
  //   String raw   = Settings.Secure.getString(cr, Settings.Secure.ANDROID_ID);   → RAW_ANDROID_ID
  //   String id    = raw.trim().toLowerCase(Locale.US);                          → LOWERED_ANDROID_ID
  //   String fp    = sha256Hex(id + getContext().getPackageName());               → 下面 expected
  const expected = sha256(LOWERED_ANDROID_ID + PACKAGE_NAME)
  const actual = deviceIdentityNative.javaDeviceFingerprint(RAW_ANDROID_ID, PACKAGE_NAME)

  assert.equal(actual, expected)
  assert.match(actual, /^[0-9a-f]{64}$/, '必须是小写十六进制：大写会被 DEVICE_FP_PATTERN 当形状错丢掉')

  // 第二道证据链：fingerprint.ts 的两枚常量是**旧实现**对当前 applicationId 算出的固定摘要
  // （空 ANDROID_ID / 老设备常量 ANDROID_ID）。它们不是本文件生成的，所以不会跟着本文件一起漂移。
  const [emptyHash, placeholderHash] = fingerprint.CONSTANT_DEVICE_FP_VALUES
  assert.equal(deviceIdentityNative.javaDeviceFingerprint('', appIdentity.applicationId), emptyHash)
  assert.equal(
    deviceIdentityNative.javaDeviceFingerprint(
      deviceIdentityNative.ANDROID_ID_PLACEHOLDER,
      appIdentity.applicationId,
    ),
    placeholderHash,
  )

  // 负向对照（证明上面那条断言有分辨力）：
  assert.notEqual(actual, sha256(PACKAGE_NAME + LOWERED_ANDROID_ID), '包名拼在前面必须对不上')
  assert.notEqual(actual, sha256(RAW_ANDROID_ID + PACKAGE_NAME), '不做小写归一必须对不上')
  assert.notEqual(actual, sha256(` ${LOWERED_ANDROID_ID}${PACKAGE_NAME}`), '不做 trim 必须对不上')
  // 反向对照（trim 必须发生在哈希**之前**：带空白的 ANDROID_ID 与不带的算成同一枚）
  assert.equal(deviceIdentityNative.javaDeviceFingerprint(`  ${RAW_ANDROID_ID}\t`, PACKAGE_NAME), actual)
})

test('设备身份端口：两条来源必须一致；占位 ID / 缺包名一律拒绝（不猜、不兜底）', async () => {
  const expected = sha256(LOWERED_ANDROID_ID + PACKAGE_NAME)
  const goodPort = deviceIdentityNative.createNativeDeviceIdentityPort({
    packageName: PACKAGE_NAME,
    module: {
      androidId: async () => RAW_ANDROID_ID,
      deviceFingerprint: async () => ({
        available: true,
        deviceFp: expected,
        strength: 'base',
        source: 'Settings.Secure.ANDROID_ID+PackageManager',
      }),
    },
  })
  const identity = await goodPort.read()
  assert.equal(identity.deviceId, expected)
  assert.equal(identity.source, 'platform-keystore')
  assert.equal(identity.scope, 'app-install')
  assert.equal(identity.crossPlatformFingerprint, false)
  assert.equal(goodPort.capability().status, 'available')

  // 负向对照 1：原生侧算法漂移（包名顺序反了）→ 两条来源不一致，必须拒绝而不是二选一
  const drifted = deviceIdentityNative.createNativeDeviceIdentityPort({
    packageName: PACKAGE_NAME,
    module: {
      androidId: async () => RAW_ANDROID_ID,
      deviceFingerprint: async () => ({ available: true, deviceFp: sha256(PACKAGE_NAME + LOWERED_ANDROID_ID) }),
    },
  })
  await assert.rejects(
    () => drifted.read(),
    (error) => error.name === 'DeviceIdentityError' && error.kind === 'invalid-device-id',
  )

  // 负向对照 2：老设备常量 ANDROID_ID（大写形态也要能认出来）→ blocked，绝不当身份用
  const placeholder = deviceIdentityNative.createNativeDeviceIdentityPort({
    packageName: PACKAGE_NAME,
    module: { androidId: async () => '9774D56D682E549C' },
  })
  await assert.rejects(
    () => placeholder.read(),
    (error) => error.name === 'DeviceIdentityError' && error.kind === 'blocked',
  )

  // 负向对照 3：没有包名 → 能力 blocked（猜包名等于把所有老用户换成新用户）
  const noPackage = deviceIdentityNative.createNativeDeviceIdentityPort({
    packageName: '',
    module: { androidId: async () => RAW_ANDROID_ID },
  })
  assert.equal(noPackage.capability().status, 'blocked')
  await assert.rejects(() => noPackage.read(), (error) => error.name === 'CapabilityError')

  // 还原：好端口再读一次仍是同一枚（上面三次拒绝没有污染正常路径）
  assert.equal((await goodPort.read()).deviceId, expected)
})

// ── B. 应用内更新：三道闸门 ────────────────────────────────────────────────────

const CANDIDATE = {
  channel: 'stable',
  version: '1.5.0',
  versionCode: 18,
  url: 'https://dl.example.com/android/app-1.5.0.apk',
  sha256: 'a'.repeat(64),
  size: 1024 * 1024,
}
const INSTALLED = { version: '1.4.0', versionCode: 17 }

/** 假原生模块：记下调用顺序，便于断言「被拒时一次下载都没发生」 */
const makeNativeUpdate = (overrides = {}) => {
  const calls = []
  const module = {
    installed: async () => ({ ...INSTALLED, artifactVariant: 'standard' }),
    download: async (input) => {
      calls.push(['download', input])
      return { cached: false, sha256: CANDIDATE.sha256 }
    },
    install: async (input) => {
      calls.push(['install', input])
      return { status: 'installer-opened' }
    },
    verifySignature: async () => true,
    ...overrides,
  }
  return { module, calls }
}

test('Android updates wait for an explicit retry after unknown-source authorization', async () => {
  let granted = false
  let installCalls = 0
  const native = makeNativeUpdate({
    install: async () => {
      installCalls += 1
      return granted ? { status: 'installer-opened' } : { status: 'permission-required' }
    },
  })
  const port = appUpdateNative.createNativeAppUpdatePort({ module: native.module })
  await assert.rejects(() => port.apply(CANDIDATE), (error) => error.kind === 'blocked')
  granted = true
  assert.equal(installCalls, 1)
  await port.apply(CANDIDATE)
  assert.equal(installCalls, 2)
})

test('应用内更新：验签不过 / 降级 / 摘要不符 一律拒绝安装（且一次下载都不发生）', async () => {
  // 正向基线：四道闸门都过 ⇒ 下载 → 安装，安装入参就是候选那一个包
  const ok = makeNativeUpdate()
  const okPort = appUpdateNative.createNativeAppUpdatePort({ module: ok.module })
  assert.equal(okPort.capability().status, 'available')
  const applied = await okPort.apply(CANDIDATE)
  assert.deepEqual(applied, { installed: true, versionCode: CANDIDATE.versionCode })
  assert.deepEqual(
    ok.calls.map(([name]) => name),
    ['download', 'install'],
  )

  // 闸门 1：验签不过 → signature-invalid，且**没有开始下载**（不花用户流量）
  const badSignature = makeNativeUpdate({ verifySignature: async () => false })
  await assert.rejects(
    () => appUpdateNative.createNativeAppUpdatePort({ module: badSignature.module }).apply(CANDIDATE),
    (error) => error.name === 'AppUpdateError' && error.kind === 'signature-invalid',
  )
  assert.equal(badSignature.calls.length, 0, '验签失败后不许下载，更不许安装')

  // 闸门 1b：没有任何验签实现 → 沿用既有 signature-required（缺能力不等于放行）
  const noVerifier = makeNativeUpdate({ verifySignature: undefined })
  await assert.rejects(
    () => appUpdateNative.createNativeAppUpdatePort({ module: noVerifier.module }).apply(CANDIDATE),
    (error) => error.kind === 'signature-required',
  )
  assert.equal(noVerifier.calls.length, 0)

  // 闸门 2：版本不前进（降级安装，用旧包覆盖新包）→ invalid-candidate
  const downgrade = makeNativeUpdate()
  await assert.rejects(
    () =>
      appUpdateNative
        .createNativeAppUpdatePort({ module: downgrade.module })
        .apply({ ...CANDIDATE, version: '1.3.0', versionCode: INSTALLED.versionCode }),
    (error) => error.kind === 'invalid-candidate',
  )
  assert.equal(downgrade.calls.length, 0, '降级在门禁就该被拦，不许走到下载')

  // 闸门 3：原生交回的摘要与候选不符（缓存里放的是另一个包）→ invalid-candidate，且**不安装**
  const wrongHashCalls = []
  const wrongHash = makeNativeUpdate({
    download: async (input) => {
      wrongHashCalls.push(['download', input])
      return { cached: true, sha256: 'b'.repeat(64) }
    },
  })
  await assert.rejects(
    () => appUpdateNative.createNativeAppUpdatePort({ module: wrongHash.module }).apply(CANDIDATE),
    (error) => error.kind === 'invalid-candidate',
  )
  assert.deepEqual(
    wrongHashCalls.map(([name]) => name),
    ['download'],
    '摘要不符时安装器绝不能被拉起',
  )

  // 闸门 3b：原生直接以 HASH_MISMATCH 失败 → 映射成 invalid-candidate（保留「为什么被拒」）
  await assert.rejects(
    () =>
      appUpdateNative
        .createNativeAppUpdatePort({
          module: makeNativeUpdate({
            download: async () => {
              throw new Error('HASH_MISMATCH')
            },
          }).module,
        })
        .apply(CANDIDATE),
    (error) => error.kind === 'invalid-candidate' && error.message.includes('HASH_MISMATCH'),
  )

  // 闸门 4：安装器没起来（permission-required / 空返回）→ 不许报「已安装」
  await assert.rejects(
    () =>
      appUpdateNative
        .createNativeAppUpdatePort({
          module: makeNativeUpdate({ install: async () => ({ status: 'permission-required', granted: false }) }).module,
        })
        .apply(CANDIDATE),
    (error) => error.kind === 'blocked',
  )
  await assert.rejects(
    () =>
      appUpdateNative
        .createNativeAppUpdatePort({ module: makeNativeUpdate({ install: async () => ({}) }).module })
        .apply(CANDIDATE),
    (error) => error.kind === 'install-failed',
  )

  // 缺 install() 的实现：能力降级（检查仍可用）但安装必须 blocked
  const noInstall = appUpdateNative.createNativeAppUpdatePort({
    module: makeNativeUpdate({ install: undefined }).module,
  })
  assert.equal(noInstall.capability().status, 'degraded')
  await assert.rejects(() => noInstall.apply(CANDIDATE), (error) => error.kind === 'blocked')
})

// ── C. 收银台：结论只认服务端 ─────────────────────────────────────────────────

test('收银台：Custom Tabs 打开了但服务端查不到订单 ⇒ 绝不返回「支付成功」', async () => {
  const port = checkoutNative.createNativeCheckoutPort({
    module: { open: async () => ({ opened: true }) },
    // 订单查不到 = 服务端没给结论（undefined / null 都算）
    lookupOrder: async () => undefined,
  })
  const opened = await port.openPayPage({
    orderId: 'order-1',
    url: 'https://pay.example.com/order-1',
  })
  assert.deepEqual(opened, { opened: true })
  assert.deepEqual(Object.keys(opened), ['opened'], '返回里只允许有 opened，类型上就不存在 paid/success')

  // 核心断言：页面打开了 + 用户自称已支付 + 服务端什么都没有 ⇒ unverified，**不是**成功
  await assert.rejects(
    () => port.verifyPayment({ orderId: 'order-1', clientClaim: 'paid' }),
    (error) => error.name === 'CheckoutError' && error.kind === 'unverified',
  )

  // 服务端说 pending 而客户端自称已支付 → 明确的自报冲突（也不能悄悄返回成功）
  const pendingPort = checkoutNative.createNativeCheckoutPort({
    module: { open: async () => ({ opened: true }) },
    lookupOrder: async () => ({ status: 'pending' }),
  })
  await assert.rejects(
    () => pendingPort.verifyPayment({ orderId: 'order-1', clientClaim: 'paid' }),
    (error) => error.kind === 'client-claim-rejected',
  )

  // 服务端说 paid 才算数（正向对照：证明上面两条不是因为实现永远拒绝）
  const paidPort = checkoutNative.createNativeCheckoutPort({
    module: { open: async () => ({ opened: true }) },
    lookupOrder: async () => ({ status: 'paid' }),
  })
  const verified = await paidPort.verifyPayment({ orderId: 'order-1', clientClaim: 'paid' })
  assert.equal(verified.status, 'paid')

  // 负向对照：没有订单查询接口 ⇒ 连收款页都不许开（宁可点不动，也不许前端判成功）
  const noLookup = checkoutNative.createNativeCheckoutPort({
    module: { open: async () => ({ opened: true }) },
    lookupOrder: null,
  })
  assert.equal(noLookup.capability().status, 'blocked')
  await assert.rejects(
    () => noLookup.openPayPage({ orderId: 'order-1', url: 'https://pay.example.com/order-1' }),
    (error) => error.name === 'CapabilityError',
  )

  // 负向对照：明文收款页必须拒（原生插件也查一次前缀，两道互不替代）
  await assert.rejects(
    () => port.openPayPage({ orderId: 'order-1', url: 'http://pay.example.com/order-1' }),
    (error) => error.kind === 'invalid-url',
  )

  // 回前台订阅：宿主没有这条事件时如实 blocked，而不是给一个永远不响的订阅
  const watcher = checkoutNative.createNativeCheckoutReturnWatcher({ module: {} })
  assert.equal(watcher.capability().status, 'blocked')
})

// ── D. 生命周期 + 渲染进程崩溃上报口 ──────────────────────────────────────────

test('生命周期：AppState → 前后台；渲染进程事件按水位线判重、坏条目可见', async () => {
  let notify = () => {}
  const appState = {
    currentState: () => 'active',
    addListener: (event, listener) => {
      assert.equal(event, 'change')
      notify = listener
      return { remove: () => { notify = () => {} } }
    },
  }
  const port = lifecycleNative.createNativeLifecyclePort({ appState })
  assert.equal(port.snapshot().visibility, 'foreground')
  // 没有 NetInfo（也不许新装）⇒ 连通性未知 → degraded，不许猜 online
  assert.equal(port.capability().status, 'degraded')
  assert.equal(port.capability().reason, 'not-implemented')

  let changes = 0
  const unsubscribe = port.subscribe(() => {
    changes += 1
  })
  assert.equal(changes, 1, '订阅时立即回调一次当前值')
  appState.currentState = () => 'background'
  notify()
  assert.equal(changes, 2)
  unsubscribe()
  notify()
  assert.equal(changes, 2, '退订后不再打扰')

  // 负向对照：认不出来的状态按后台处理（把「不知道」当前台会让后台去抢网络）
  assert.equal(lifecycleNative.appStateLifecycleHost({ currentState: () => 'inactive' }).visibility(), 'background')
  assert.equal(lifecycleNative.appStateLifecycleHost(null), null)

  // 崩溃上报口：只交水位线之后的事件，并把水位线推到最新
  let watermark = 100
  const reporter = lifecycleNative.createNativeRenderProcessReporter({
    module: {
      renderProcessEvents: async () => ({
        source: 'RenderProcessEventStore',
        events: [
          { at: 90, event: 'webview_render_process_crashed', didCrash: true, detail: '旧事件' },
          { at: 120, event: 'webview_render_process_killed', didCrash: false, detail: '' },
          { at: 'oops' },
        ],
      }),
    },
    watermark: {
      read: () => watermark,
      write: (value) => {
        watermark = value
      },
    },
  })
  const drained = await reporter.drain()
  assert.deepEqual(
    drained.events.map((event) => event.at),
    [120],
  )
  assert.equal(drained.dropped, 1, '形状不合格的条目必须数出来，不许静默吞掉')
  assert.equal(watermark, 120)

  // 负向对照：读回来不是 { events: [...] } ⇒ 抛错（接线坏了 != 没有事件）
  await assert.rejects(
    () =>
      lifecycleNative
        .createNativeRenderProcessReporter({ module: { renderProcessEvents: async () => ({}) } })
        .drain(),
    (error) => error.name === 'RenderProcessReportError',
  )
  // 负向对照：没有句柄 ⇒ 能力 blocked
  assert.equal(
    lifecycleNative.createNativeRenderProcessReporter({ module: null }).capability().status,
    'blocked',
  )
})

// ── E. Config Plugin 骨架（不在 tsc / oxlint 覆盖范围内，只能静态查） ────────

const PLUGIN_PATH = 'apps/mobile/plugins/withAndroidNativeModules.ts'
const pluginSource = readFileSync(path.join(ROOT, PLUGIN_PATH), 'utf8')

test('Config Plugin 骨架：导出一个 config plugin 函数，并登记四个原生模块名', () => {
  const head = pluginSource.split('\n').slice(0, 12).join('\n')
  assert.match(head, /骨架/, '文件头第一屏必须写明「这是骨架」')
  assert.match(head, /真实现待迁/, '文件头必须写明真实现待迁，别让读者以为已经接好了')

  assert.match(pluginSource, /export const withAndroidNativeModules: ConfigPlugin/)
  assert.match(pluginSource, /export default withAndroidNativeModules/)
  assert.match(pluginSource, /createRunOncePlugin\(/)

  for (const name of ['AppUpdate', 'CheckoutBrowser', 'DeviceFingerprint', 'DiagnosticsDevice']) {
    assert.match(pluginSource, new RegExp(`'${name}'`), `必须登记模块名 ${name}`)
  }
  // 登记值必须是「未完成」的字面量：真实现搬进来那天会改它，代码里留痕
  assert.match(pluginSource, /SKELETON_VALUE = 'skeleton-pending-migration'/)

  // 负向对照：把任一模块名从源码里删掉，上面的检查必须失败（证明它读的是真源码）
  const mutated = pluginSource.replace(/checkoutBrowser: 'CheckoutBrowser',/, '')
  assert.doesNotMatch(mutated, /'CheckoutBrowser'/)
  assert.notEqual(mutated, pluginSource)
})
