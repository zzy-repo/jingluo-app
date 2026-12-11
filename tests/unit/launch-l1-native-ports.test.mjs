// [layer: unit | 纯 Node（端口调用 + 源码静态查），零浏览器零网络 | 耗时: <2s]
//
// L1：Android 三大原生能力迁入后的**装配口径**。
//
// 守三件事（`docs/fast-launch-parallel-plan.md` L1 的验收口径）：
//
//   ① **没有原生句柄时，行为与迁入之前逐字相同**：`checkout / deviceIdentity / appUpdate`
//      三个端口仍是 `blocked/not-implemented`，每个方法都抛 —— 不返回 `{ok:true}` / 空串 /
//      假 id / 假版本。这条是最重要的：迁入过程里最容易发生的退化，就是「先让它看起来可用」。
//   ② **有原生句柄时，能力如实变成 available**，并且端口的返回值来自注入的句柄（不是前面那套
//      不可用实现换了层皮）。用注入的替身句柄验证，因为真机验证属 Wave C。
//   ③ **收银台是两层的**：原生模块到位 ≠ 可用。缺「服务端订单查询」时端口必须继续 blocked，
//      理由要说 **missing-bridge + 服务端订单查询**（禁止客户端自报支付成功）。
//
// 为什么值得单独一个文件：这三条都是**静默**失效 —— 把 `createUnavailable*` 留着不换，什么都
// 不报错（行为看起来「诚实」）；反过来把没有实现的路径接成 available，界面也照样渲染。
// 只有把「有句柄 / 没句柄」两种输入都钉住，才拦得住两头。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

const productionPorts = await loadTsModule('apps/mobile/src/shell/adapters/productionPorts.ts')
const nativeHandles = await loadTsModule('apps/mobile/modules/jingluo-native/src/index.ts')

/** 一枚形状合法、既不是常量也不是占位值的摘要（64 位小写十六进制） */
const DIGEST = '3f1c0a9d8b7e6f5a4c3b2d1e0f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a'

const NO_HANDLES = { deviceIdentity: null, checkout: null, appUpdate: null }

/** 注入用的替身句柄：形状对齐 `JingluoNative` 原生模块，返回值也是原生那套形状 */
const stubHandles = () => {
  const calls = []
  return {
    calls,
    handles: {
      deviceIdentity: {
        deviceFingerprint: async () => {
          calls.push('deviceFingerprint')
          return { available: true, deviceFp: DIGEST, strength: 'base', source: 'Settings.Secure.ANDROID_ID+PackageManager' }
        },
      },
      checkout: {
        open: async (input) => {
          calls.push(`open:${input.url}`)
          return { opened: true }
        },
        resolveLocation: async () => ({ status: 302, location: 'https://pay.example.com/x' }),
      },
      appUpdate: {
        installed: async () => {
          calls.push('installed')
          return { version: '1.2.3', versionCode: 10300, artifactVariant: 'standard' }
        },
        download: async () => ({ cached: false, sha256: DIGEST }),
        install: async () => ({ status: 'installer-opened' }),
        verifySignature: async () => true,
      },
    },
  }
}

/* ── ① 没有句柄：与迁入之前逐字相同（明确不可用，不假成功） ─────────────────── */

test('没有原生句柄：三个端口仍 blocked/not-implemented，方法一律抛（不返回假成功）', async () => {
  const ports = productionPorts.createProductionPlatformPorts({
    appState: null,
    loadNative: () => NO_HANDLES,
  })
  for (const key of ['checkout', 'deviceIdentity', 'appUpdate']) {
    const capability = ports[key].capability()
    assert.equal(capability.status, 'blocked', `${key} 没有句柄时必须 blocked`)
    assert.equal(capability.reason, 'not-implemented', `${key} 没有句柄时理由必须是 not-implemented`)
  }
  await assert.rejects(() => ports.checkout.openPayPage({ orderId: 'o-1', url: 'https://pay.example.com/x' }))
  await assert.rejects(() => ports.checkout.verifyPayment({ orderId: 'o-1' }))
  await assert.rejects(() => ports.deviceIdentity.read())
  await assert.rejects(() => ports.deviceIdentity.rotate())
  await assert.rejects(() => ports.appUpdate.installed())
  await assert.rejects(() => ports.appUpdate.check({ channel: 'stable' }))
  await assert.rejects(() => ports.appUpdate.apply({ version: '1.2.4', versionCode: 10400, channel: 'stable' }))
})

/* ── ② 有句柄：能力如实变成 available，值来自注入的句柄 ───────────────────── */

test('有原生句柄：设备指纹 / 更新端口变 available，且返回值来自注入的句柄', async () => {
  const { handles, calls } = stubHandles()
  const ports = productionPorts.createProductionPlatformPorts({
    appState: null,
    loadNative: () => handles,
    // ESM 宿主里读不到 config/appIdentity.json（`require` 不存在），按「端口要的那个包名」显式注入；
    // 缺包名时端口会如实报 blocked —— 见下一条用例。
    packageName: 'com.example.deepseekchat',
  })

  assert.equal(ports.deviceIdentity.capability().status, 'available')
  const identity = await ports.deviceIdentity.read()
  assert.ok(calls.includes('deviceFingerprint'), '设备身份必须来自原生 deviceFingerprint()')
  assert.match(JSON.stringify(identity), new RegExp(DIGEST), '端口必须交出原生那枚摘要，不能自己造一个')

  assert.equal(ports.appUpdate.capability().status, 'available')
  const installed = await ports.appUpdate.installed()
  assert.equal(installed.version, '1.2.3')
  assert.equal(installed.versionCode, 10300)
})

/* ── ③ 收银台是两层的：有原生模块但缺服务端订单查询，仍然 blocked ─────────── */

test('收银台：原生模块到位但缺服务端订单查询时仍 blocked，理由是 missing-bridge', () => {
  const { handles } = stubHandles()
  const blocked = productionPorts.createProductionPlatformPorts({
    appState: null,
    loadNative: () => handles,
  })
  const capability = blocked.checkout.capability()
  assert.equal(capability.status, 'blocked')
  assert.equal(capability.reason, 'missing-bridge')
  assert.match(capability.detail ?? '', /订单查询/, '理由必须点名「服务端订单查询」，不能只说「未实现」')

  const wired = productionPorts.createProductionPlatformPorts({
    appState: null,
    loadNative: () => handles,
    checkoutOrderLookup: async () => ({ status: 'pending' }),
  })
  assert.equal(wired.checkout.capability().status, 'available', '注入订单查询后必须变 available')
})

/* ── ④ 句柄加载器：裸 Node 里没有宿主 ⇒ 三个 null（不抛） ──────────────────── */

test('loadJingluoNativeHandles：没有原生宿主时返回三个 null，绝不抛', () => {
  const handles = nativeHandles.loadJingluoNativeHandles()
  assert.deepEqual(handles, {
    deviceIdentity: null,
    checkout: null,
    appUpdate: null,
  })
  assert.equal(handles.photoPicker, undefined, '非原生宿主不能伪造相册能力')
  assert.equal(nativeHandles.JINGLUO_NATIVE_MODULE_NAME, 'JingluoNative')
})

/* ── ⑤ Config Plugin：三个模块的登记值已从骨架值升级 ─────────────────────── */

test('Config Plugin：三个已迁模块用 LINKED_VALUE 登记，DiagnosticsDevice 仍是骨架值', () => {
  const source = fs.readFileSync(path.join(ROOT, 'apps/mobile/plugins/withAndroidNativeModules.ts'), 'utf8')
  assert.match(source, /SKELETON_VALUE = 'skeleton-pending-migration'/)
  assert.match(source, /LINKED_VALUE = 'expo-module@0\.1\.0'/)
  for (const name of ['appUpdate', 'checkoutBrowser', 'deviceIdentity']) {
    assert.match(
      source,
      new RegExp(`withModuleMetaData\\(NATIVE_MODULE_NAMES\\.${name}, LINKED_VALUE\\)`),
      `${name} 必须用 LINKED_VALUE 登记（实现已迁入 modules/jingluo-native）`
    )
  }
  assert.match(source, /withModuleMetaData\(NATIVE_MODULE_NAMES\.renderProcessGuard, SKELETON_VALUE\)/)
  // 变体标记：缺了它应用内更新的原生校验恒为 VARIANT_MISMATCH（更新永远装不上）
  assert.match(source, /ARTIFACT_VARIANT_KEY = `\$\{MODULE_META_PREFIX\}ARTIFACT_VARIANT`/)
  assert.match(source, /withArtifactVariant,/)
})
