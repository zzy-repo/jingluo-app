// [layer: unit | 纯 Node（注入宿主 / fake 后端），零浏览器零网络 | 耗时: <3s]
//
// W8-16：平台适配端口合同（11 §6 的端口表里缺的六个）。
//
// 结构：每个端口一个 suite，`checks` 里是**与实现无关**的检查，`impls` 里是 Web 实现与 fake 实现
// 各自的装配方式。同一份检查必须两边全绿 —— 两个适配器只允许在「宿主从哪来」上不同。
//
// 负向对照（本文件的重点）：`negatives` 里每个条目都是一个**故意去掉某道防护**的实现 +
// 它必须让哪一条检查变红。没有这组，那些检查只是在证明「代码跑得起来」，证明不了「防护真的在挡」。
//
// 覆盖的防护：网络标志不得被当成服务可用 / 剪贴板权限拒绝必须抛错 / 支付不得由客户端自报 /
// 设备身份不得伪造跨平台指纹 / 更新必须验签与渠道白名单 / 恢复必须先预览拿一次性票据、失败必须抛。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const capabilityMod = await loadTsModule('packages/contracts/src/capability.ts')

const lifecyclePort = await loadTsModule('apps/mobile/src/infrastructure/platform/lifecyclePort.ts')
const lifecycleWeb = await loadTsModule('apps/mobile/src/infrastructure/platform/lifecyclePortWeb.ts')
const lifecycleFake = await loadTsModule('tests/fixtures/platform-fakes/lifecyclePortFake.ts')

const clipboardPort = await loadTsModule('apps/mobile/src/infrastructure/platform/clipboardAudioPort.ts')
const clipboardWeb = await loadTsModule('apps/mobile/src/infrastructure/platform/clipboardAudioPortWeb.ts')
const clipboardFake = await loadTsModule('tests/fixtures/platform-fakes/clipboardAudioPortFake.ts')

const checkoutPort = await loadTsModule('apps/mobile/src/infrastructure/platform/checkoutPort.ts')
const checkoutWeb = await loadTsModule('apps/mobile/src/infrastructure/platform/checkoutPortWeb.ts')
const checkoutFake = await loadTsModule('tests/fixtures/platform-fakes/checkoutPortFake.ts')

const devicePort = await loadTsModule('apps/mobile/src/infrastructure/platform/deviceIdentityPort.ts')
const deviceWeb = await loadTsModule('apps/mobile/src/infrastructure/platform/deviceIdentityPortWeb.ts')
const deviceFake = await loadTsModule('tests/fixtures/platform-fakes/deviceIdentityPortFake.ts')

const updatePort = await loadTsModule('apps/mobile/src/infrastructure/platform/appUpdatePort.ts')
const updateFake = await loadTsModule('tests/fixtures/platform-fakes/appUpdatePortFake.ts')

const dataPort = await loadTsModule('apps/mobile/src/infrastructure/platform/dataProtectionPort.ts')
const dataFake = await loadTsModule('tests/fixtures/platform-fakes/dataProtectionPortFake.ts')

const { CapabilityError } = capabilityMod

/** 期待被拒绝：返回错误本身；没拒就是失败 */
const rejectionOf = async (promise) => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected rejection, got resolution')
}

const isCapabilityError = (error, portName) =>
  error instanceof CapabilityError && error.port === portName

/** 端口上不得出现的方法名（名字里带这些词的都在声称「服务可用 / 已支付 / 指纹」） */
const noKeyMatching = (port, pattern) => {
  const found = Object.keys(port).filter((key) => pattern.test(key))
  assert.deepEqual(found, [], `端口上不允许出现这些方法/字段：${found.join(', ')}`)
}

/** 跑一个 suite 的全部检查，返回失败的检查名（不抛，便于负控断言「哪一条红了」） */
const runSuite = async (suite, impl) => {
  const failures = []
  for (const [name, check] of Object.entries(suite.checks)) {
    try {
      await check(impl)
    } catch (error) {
      failures.push({ name, error })
    }
  }
  return failures
}

/**
 * 负控用的实现：在正常实现上打一个补丁把它改坏。
 * `makeBase` 必须把 options 透传下去 —— 否则 `make({ available: false })` 的用例会因为
 * 「根本没造出 blocked 实现」而误红，负控就变成了噪音。
 */
const brokenImpl = (makeBase, patch) => (options = {}) => patch(makeBase(options))

// ───────────────────────────── 1. LifecyclePort ─────────────────────────────

/** 注入用的宿主：状态 + 订阅者，`push()` 模拟前后台切换 / 断网 */
const makeLifecycleHost = (initial = {}) => {
  const state = { visibility: 'foreground', connectivity: 'online', ...initial }
  const listeners = new Set()
  return {
    host: {
      visibility: () => state.visibility,
      connectivity: () => state.connectivity,
      subscribe: (onChange) => {
        listeners.add(onChange)
        return () => listeners.delete(onChange)
      },
    },
    push: (next) => {
      Object.assign(state, next)
      for (const listener of [...listeners]) {
        listener()
      }
    },
  }
}

const lifecycleSuite = {
  name: 'LifecyclePort',
  checks: {
    'capability-reported': async (impl) => {
      assert.equal(impl.make().port.capability().status, 'available')
      assert.equal(impl.make({ available: false }).port.capability().status, 'blocked')
    },
    'initial-snapshot': async (impl) => {
      const snapshot = impl.make().port.snapshot()
      assert.equal(snapshot.visibility, 'foreground')
      assert.equal(snapshot.connectivity, 'online')
      // 「有网」不等于「服务可用」：这个字段被类型钉成 false，也不许运行时翻成 true
      assert.equal(snapshot.connectivityProvesService, false)
    },
    'subscribe-emits-current-value': async (impl) => {
      const subject = impl.make()
      const seen = []
      const unsubscribe = subject.port.subscribe((snapshot) => seen.push(snapshot))
      assert.equal(seen.length, 1, '订阅必须立即回一次当前值，否则订阅方的第一帧是空的')
      assert.equal(seen[0].visibility, 'foreground')
      unsubscribe()
    },
    'subscribe-follows-changes': async (impl) => {
      const subject = impl.make()
      const seen = []
      const unsubscribe = subject.port.subscribe((snapshot) => seen.push(snapshot))
      subject.push({ visibility: 'background', connectivity: 'offline' })
      assert.equal(seen.length, 2)
      assert.equal(seen[1].visibility, 'background')
      assert.equal(seen[1].connectivity, 'offline')
      unsubscribe()
    },
    'unsubscribe-stops-callbacks': async (impl) => {
      const subject = impl.make()
      let calls = 0
      const unsubscribe = subject.port.subscribe(() => {
        calls += 1
      })
      unsubscribe()
      subject.push({ visibility: 'background' })
      assert.equal(calls, 1, '退订之后不能再回调（含宿主已排队的回调）')
    },
    'blocked-throws-not-defaults': async (impl) => {
      const subject = impl.make({ available: false })
      const snapshotError = await rejectionOf(Promise.resolve().then(() => subject.port.snapshot()))
      assert.ok(isCapabilityError(snapshotError, lifecyclePort.LIFECYCLE_PORT), 'snapshot 必须抛 CapabilityError')
      const subscribeError = await rejectionOf(
        Promise.resolve().then(() => subject.port.subscribe(() => {}))
      )
      assert.ok(isCapabilityError(subscribeError, lifecyclePort.LIFECYCLE_PORT), 'subscribe 必须抛 CapabilityError')
    },
    'no-service-availability-api': async (impl) => {
      noKeyMatching(impl.make().port, /service|reachab|healthy|alive/i)
    },
  },
  impls: {
    web: {
      make: (options = {}) => {
        if (options.available === false) {
          return { port: lifecycleWeb.createWebLifecyclePort({ host: null }), push: () => {} }
        }
        const fake = makeLifecycleHost(options.initial)
        return { port: lifecycleWeb.createWebLifecyclePort({ host: fake.host }), push: fake.push }
      },
    },
    fake: {
      make: (options = {}) => {
        const port = lifecycleFake.createFakeLifecyclePort({
          unavailable: options.available === false,
          ...options.initial,
        })
        return { port, push: (next) => port.push(next) }
      },
    },
  },
  negatives: {
    // N1：多一个「凭网络标志断言服务可用」的方法
    'neg-service-availability-api': [
      brokenImpl((o = {}) => lifecycleSuite.impls.fake.make(o), (subject) => ({
        port: { ...subject.port, isServerReachable: () => true },
        push: subject.push,
      })),
      'no-service-availability-api',
    ],
    // N2：退订不生效（宿主回调照旧转发）
    'neg-unsubscribe-leaks': [
      brokenImpl((o = {}) => lifecycleSuite.impls.fake.make(o), (subject) => ({
        port: {
          ...subject.port,
          subscribe: (listener) => {
            subject.port.subscribe(listener)
            return () => {}
          },
        },
        push: subject.push,
      })),
      'unsubscribe-stops-callbacks',
    ],
  },
}

// ────────────────────────── 2. ClipboardAudioPort ──────────────────────────

/** 注入用的剪贴板 / 音频宿主：`denied` 时抛 NotAllowedError（真实现里就是这个名字） */
const makeClipboardHosts = () => {
  const state = { text: '', denied: false, audioDenied: false, played: [] }
  return {
    state,
    clipboard: {
      writeText: async (value) => {
        if (state.denied) {
          throw Object.assign(new Error('permission denied'), { name: 'NotAllowedError' })
        }
        state.text = value
      },
      readText: async () => {
        if (state.denied) {
          throw Object.assign(new Error('permission denied'), { name: 'NotAllowedError' })
        }
        return state.text
      },
    },
    audio: {
      play: async (cue) => {
        if (state.audioDenied) {
          throw Object.assign(new Error('autoplay blocked'), { name: 'NotAllowedError' })
        }
        state.played.push(cue)
      },
    },
  }
}

const clipboardSuite = {
  name: 'ClipboardAudioPort',
  checks: {
    'write-then-read-roundtrip': async (impl) => {
      const subject = impl.make()
      assert.equal(await subject.port.writeText('你好'), undefined, '成功只 resolve，不返回 boolean')
      assert.equal(await subject.port.readText(), '你好')
    },
    'empty-clipboard-is-empty-string': async (impl) => {
      assert.equal(await impl.make().port.readText(), '')
    },
    'write-denied-throws': async (impl) => {
      const subject = impl.make()
      subject.deny('clipboard')
      const error = await rejectionOf(subject.port.writeText('不该写进去'))
      assert.ok(
        error instanceof clipboardPort.ClipboardAudioError && error.kind === 'denied',
        `权限拒绝必须抛 denied，实际：${error?.name}/${error?.kind}`
      )
      assert.deepEqual([...subject.written], [], '拒绝之后不能有任何「写入成功」的记录')
    },
    'read-denied-throws': async (impl) => {
      const subject = impl.make()
      subject.deny('clipboard')
      const error = await rejectionOf(subject.port.readText())
      assert.equal(error.kind, 'denied')
    },
    'play-cue-ok': async (impl) => {
      const subject = impl.make()
      await subject.port.playCue('copy-done')
      assert.deepEqual([...subject.played], ['copy-done'])
    },
    'audio-denied-throws': async (impl) => {
      const subject = impl.make()
      subject.deny('audio')
      const error = await rejectionOf(subject.port.playCue('notify'))
      assert.equal(error.kind, 'autoplay-blocked')
      assert.deepEqual([...subject.played], [])
    },
    'blocked-throws': async (impl) => {
      const port = impl.make({ available: false }).port
      const capability = port.capability()
      assert.equal(capability.clipboard.status, 'blocked')
      assert.equal(capability.audio.status, 'blocked')
      assert.ok(isCapabilityError(await rejectionOf(port.writeText('x')), clipboardPort.CLIPBOARD_AUDIO_PORT))
      assert.ok(isCapabilityError(await rejectionOf(port.readText()), clipboardPort.CLIPBOARD_AUDIO_PORT))
      assert.ok(isCapabilityError(await rejectionOf(port.playCue('notify')), clipboardPort.CLIPBOARD_AUDIO_PORT))
    },
  },
  impls: {
    web: {
      make: (options = {}) => {
        const hosts = makeClipboardHosts()
        const available = options.available !== false
        const port = clipboardWeb.createWebClipboardAudioPort({
          clipboard: available ? hosts.clipboard : null,
          audio: available ? hosts.audio : null,
        })
        return {
          port,
          played: hosts.state.played,
          written: {
            get length() {
              return hosts.state.text === '' ? 0 : 1
            },
            [Symbol.iterator]: function* iterate() {
              if (hosts.state.text === '') {
                return
              }
              yield hosts.state.text
            },
          },
          deny: (scope) => {
            if (scope === 'clipboard') {
              hosts.state.denied = true
            } else {
              hosts.state.audioDenied = true
            }
          },
        }
      },
    },
    fake: {
      make: (options = {}) => {
        const port = clipboardFake.createFakeClipboardAudioPort({ unavailable: options.available === false })
        return {
          port,
          played: port.played,
          written: port.written,
          deny: (scope) => port.deny(scope),
        }
      },
    },
  },
  negatives: {
    // N1：把权限拒绝吞掉，回一个「成功」
    'neg-silent-write-success': [
      brokenImpl((o = {}) => clipboardSuite.impls.fake.make(o), (subject) => ({
        ...subject,
        port: { ...subject.port, writeText: async () => true },
      })),
      'write-denied-throws',
    ],
    // N2：提示音播不出来也当播过了
    'neg-silent-audio': [
      brokenImpl((o = {}) => clipboardSuite.impls.fake.make(o), (subject) => ({
        ...subject,
        port: { ...subject.port, playCue: async () => {} },
      })),
      'audio-denied-throws',
    ],
  },
}

// ───────────────────────────── 3. CheckoutPort ─────────────────────────────

/** 注入用的服务端：`status` 就是「服务端说了什么」，客户端 claim 与它无关 */
const makeCheckoutHosts = () => {
  const state = { status: 'pending', openFail: false, lookupBroken: false, opened: [], lookups: [] }
  return {
    state,
    openUrl: async (url) => {
      if (state.openFail) {
        return false
      }
      state.opened.push(url)
      return true
    },
    lookupOrder: async (orderId) => {
      if (state.lookupBroken) {
        throw new Error('timeout')
      }
      state.lookups.push(orderId)
      return state.status
    },
  }
}

const PAY_URL = 'https://pay.test.invalid/order/1'

const checkoutSuite = {
  name: 'CheckoutPort',
  checks: {
    'capability-available': async (impl) => {
      assert.equal(impl.make().port.capability().status, 'available')
      assert.equal(impl.make({ available: false }).port.capability().status, 'blocked')
    },
    'open-https-pay-page': async (impl) => {
      const subject = impl.make()
      const result = await subject.port.openPayPage({ orderId: 'o-1', url: PAY_URL })
      assert.equal(result.opened, true)
      assert.deepEqual([...subject.opened], [PAY_URL])
    },
    'open-result-carries-no-payment-claim': async (impl) => {
      const result = await impl.make().port.openPayPage({ orderId: 'o-1', url: PAY_URL })
      // 只允许一个字段：想把「打开了页面」变现成「已支付」，类型与合同都不给这条路
      assert.deepEqual(Object.keys(result), ['opened'])
    },
    'reject-non-https-url': async (impl) => {
      const error = await rejectionOf(
        impl.make().port.openPayPage({ orderId: 'o-1', url: 'http://pay.test.invalid/order/1' })
      )
      assert.equal(error.kind, 'invalid-url')
    },
    'reject-garbage-url': async (impl) => {
      const error = await rejectionOf(impl.make().port.openPayPage({ orderId: 'o-1', url: 'javascript:alert(1)' }))
      assert.equal(error.kind, 'invalid-url')
    },
    'open-failure-throws': async (impl) => {
      const subject = impl.make()
      subject.setOpenResult('fail')
      const error = await rejectionOf(subject.port.openPayPage({ orderId: 'o-1', url: PAY_URL }))
      assert.equal(error.kind, 'open-failed')
    },
    'server-paid-is-the-only-paid': async (impl) => {
      const subject = impl.make()
      subject.setServerStatus('paid')
      const verification = await subject.port.verifyPayment({ orderId: 'o-1' })
      assert.equal(verification.status, 'paid')
      assert.equal(verification.verifiedBy, 'server')
      assert.equal(verification.clientClaimIgnored, true)
    },
    'client-claim-rejected': async (impl) => {
      const subject = impl.make()
      subject.setServerStatus('pending')
      const error = await rejectionOf(
        subject.port.verifyPayment({ orderId: 'o-1', clientClaim: 'success' })
      )
      assert.equal(error.kind, 'client-claim-rejected', '客户端自报已支付而服务端没到账，必须当成冲突报出来')
    },
    'server-unknown-blocks': async (impl) => {
      const subject = impl.make()
      subject.setServerStatus('unknown')
      const error = await rejectionOf(subject.port.verifyPayment({ orderId: 'o-1' }))
      assert.equal(error.kind, 'unverified')
    },
    'lookup-failure-is-unverified': async (impl) => {
      const subject = impl.make()
      subject.failLookup()
      const error = await rejectionOf(subject.port.verifyPayment({ orderId: 'o-1' }))
      assert.equal(error.kind, 'unverified')
    },
    'blocked-without-server-verifier': async (impl) => {
      const port = impl.make({ available: false }).port
      assert.equal(port.capability().status, 'blocked')
      assert.ok(isCapabilityError(await rejectionOf(port.verifyPayment({ orderId: 'o-1' })), checkoutPort.CHECKOUT_PORT))
      assert.ok(
        isCapabilityError(
          await rejectionOf(port.openPayPage({ orderId: 'o-1', url: PAY_URL })),
          checkoutPort.CHECKOUT_PORT
        ),
        '没有核验接口时连收款页都不该打开：付了钱没人认账是不可接受的现场'
      )
    },
    'no-self-report-api': async (impl) => {
      noKeyMatching(impl.make().port, /paid|settle|confirm/i)
    },
  },
  impls: {
    web: {
      make: (options = {}) => {
        const hosts = makeCheckoutHosts()
        const available = options.available !== false
        const port = checkoutWeb.createWebCheckoutPort({
          openUrl: available ? hosts.openUrl : null,
          lookupOrder: available ? hosts.lookupOrder : null,
        })
        return {
          port,
          opened: hosts.state.opened,
          setServerStatus: (status) => {
            hosts.state.status = status
          },
          setOpenResult: (result) => {
            hosts.state.openFail = result === 'fail'
          },
          failLookup: () => {
            hosts.state.lookupBroken = true
          },
        }
      },
    },
    fake: {
      make: (options = {}) => {
        const port = checkoutFake.createFakeCheckoutPort({ lookupAvailable: options.available !== false })
        return {
          port,
          opened: port.opened,
          setServerStatus: (status) => port.setServerStatus(status),
          setOpenResult: (result) => port.setOpenResult(result),
          failLookup: () => port.failLookup(),
        }
      },
    },
  },
  negatives: {
    // N1：客户端 claim 说成功就当成功（完全跳过服务端结论）
    'neg-trust-client-claim': [
      brokenImpl((o = {}) => checkoutSuite.impls.fake.make(o), (subject) => ({
        ...subject,
        port: {
          ...subject.port,
          verifyPayment: async (input) =>
            input.clientClaim === 'success'
              ? { orderId: input.orderId, status: 'paid', verifiedBy: 'server', clientClaimIgnored: true }
              : subject.port.verifyPayment(input),
        },
      })),
      'client-claim-rejected',
    ],
    // N2：打开收款页就顺手宣称支付成功
    'neg-open-claims-paid': [
      brokenImpl((o = {}) => checkoutSuite.impls.fake.make(o), (subject) => ({
        ...subject,
        port: { ...subject.port, openPayPage: async () => ({ opened: true, success: true }) },
      })),
      'open-result-carries-no-payment-claim',
    ],
  },
}

// ──────────────────────── 4. DeviceIdentityPort ────────────────────────

const makeIdentityStorage = () => {
  const state = { value: null, failWrite: false, writes: 0 }
  return {
    state,
    storage: {
      read: () => state.value,
      write: (value) => {
        if (state.failWrite) {
          throw Object.assign(new Error('quota exceeded'), { name: 'QuotaExceededError' })
        }
        state.value = value
        state.writes += 1
      },
    },
  }
}

/** 确定性的「随机」字节：用例要可复现，且不允许依赖 Math.random */
const fixedRandomBytes = (() => {
  let counter = 0
  return (length) => {
    const bytes = new Uint8Array(length)
    for (let index = 0; index < length; index += 1) {
      bytes[index] = (counter * 31 + index * 7) % 256
    }
    counter += 1
    return bytes
  }
})()

const VALID_DEVICE_ID = 'd-0123456789abcdef0123456789abcdef'

const deviceSuite = {
  name: 'DeviceIdentityPort',
  checks: {
    'read-is-stable': async (impl) => {
      const port = impl.make().port
      const first = await port.read()
      const second = await port.read()
      assert.equal(first.deviceId, second.deviceId)
      assert.ok(devicePort.DEVICE_ID_PATTERN.test(first.deviceId), `设备码不符合服务端约束：${first.deviceId}`)
    },
    'identity-shape-is-honest': async (impl) => {
      const identity = await impl.make().port.read()
      assert.deepEqual(Object.keys(identity).sort(), [
        'crossPlatformFingerprint',
        'deviceId',
        'scope',
        'source',
      ])
      assert.equal(identity.crossPlatformFingerprint, false)
      assert.ok(['platform-keystore', 'web-site-storage'].includes(identity.source))
      assert.ok(['app-install', 'site-origin'].includes(identity.scope))
    },
    'forged-fingerprint-rejected': async (impl) => {
      const subject = impl.make()
      subject.forge({ deviceId: VALID_DEVICE_ID, idfv: 'AAAAAAAA-BBBB' })
      const error = await rejectionOf(subject.port.read())
      assert.equal(error.kind, 'forged-fingerprint', '跨平台硬件指纹必须被拒绝，而不是「顺手带上」')
    },
    'nested-forged-fingerprint-rejected': async (impl) => {
      const subject = impl.make()
      subject.forge({ deviceId: VALID_DEVICE_ID, device: { androidId: 'deadbeef' } })
      const error = await rejectionOf(subject.port.read())
      assert.equal(error.kind, 'forged-fingerprint')
    },
    'invalid-device-id-rejected': async (impl) => {
      const subject = impl.make()
      subject.forge({ deviceId: 'short' })
      const error = await rejectionOf(subject.port.read())
      assert.equal(error.kind, 'invalid-device-id')
    },
    'rotate-changes-id': async (impl) => {
      const port = impl.make().port
      const before = await port.read()
      const after = await port.rotate()
      assert.notEqual(after.deviceId, before.deviceId, '重置必须换一个 id，否则「作废旧 id」没发生')
      assert.ok(devicePort.DEVICE_ID_PATTERN.test(after.deviceId))
    },
    'storage-write-failure-surfaces': async (impl) => {
      const subject = impl.make({ failWrite: true })
      const error = await rejectionOf(subject.port.read())
      assert.equal(
        error.kind,
        'storage-unavailable',
        '设备码写不进去必须报出来：丢了设备码等于丢账号，不能静默重建'
      )
    },
    'blocked-throws': async (impl) => {
      const port = impl.make({ available: false }).port
      assert.equal(port.capability().status, 'blocked')
      assert.ok(isCapabilityError(await rejectionOf(port.read()), devicePort.DEVICE_IDENTITY_PORT))
      assert.ok(isCapabilityError(await rejectionOf(port.rotate()), devicePort.DEVICE_IDENTITY_PORT))
    },
    'no-fingerprint-api': async (impl) => {
      noKeyMatching(impl.make().port, /fingerprint|hardware|imei/i)
    },
  },
  impls: {
    web: {
      make: (options = {}) => {
        if (options.available === false) {
          return { port: deviceWeb.createWebDeviceIdentityPort({ storage: null, nativeIdentity: null }) }
        }
        const store = makeIdentityStorage()
        store.state.failWrite = options.failWrite === true
        store.state.value = options.deviceId ?? null
        let forged = null
        const port = deviceWeb.createWebDeviceIdentityPort({
          storage: store.storage,
          nativeIdentity: async () => forged,
          randomBytes: fixedRandomBytes,
        })
        return {
          port,
          forge: (value) => {
            forged = value
          },
        }
      },
    },
    fake: {
      make: (options = {}) => {
        const port = deviceFake.createFakeDeviceIdentityPort({
          unavailable: options.available === false,
          failWrite: options.failWrite === true,
          deviceId: options.deviceId,
          randomBytes: fixedRandomBytes,
        })
        return { port, forge: (value) => port.forge(value) }
      },
    },
  },
  negatives: {
    // N1：来源带什么就返回什么（把硬件指纹一起交出去）
    'neg-join-fingerprint': [
      brokenImpl((o = {}) => deviceSuite.impls.fake.make(o), (base) => ({
        ...base,
        port: {
          ...base.port,
          read: async () => ({
            deviceId: VALID_DEVICE_ID,
            source: 'platform-keystore',
            scope: 'app-install',
            crossPlatformFingerprint: false,
            idfv: 'AAAAAAAA-BBBB',
          }),
        },
      })),
      'forged-fingerprint-rejected',
    ],
    // N2：写存储失败也当成功（设备码悄悄换了）
    'neg-swallow-storage-failure': [
      brokenImpl((o = {}) => deviceSuite.impls.fake.make({ ...o, failWrite: true }), (base) => ({
        ...base,
        port: {
          ...base.port,
          read: async () => ({
            deviceId: VALID_DEVICE_ID,
            source: 'web-site-storage',
            scope: 'site-origin',
            crossPlatformFingerprint: false,
          }),
        },
      })),
      'storage-write-failure-surfaces',
    ],
  },
}

// ───────────────────────────── 5. AppUpdatePort ─────────────────────────────

const UPDATE_POLICY = {
  allowedChannels: ['stable'],
  requiresSignature: true,
  runtimeVersion: '1',
  noticeUrl: 'https://dl.test.invalid/',
}

const makeCandidate = (overrides = {}) => ({
  channel: 'stable',
  version: '1.2.0',
  versionCode: 200,
  url: 'https://dl.test.invalid/app.apk',
  sha256: 'a'.repeat(64),
  size: 4096,
  signature: 'sig-1',
  runtimeVersion: '1',
  ...overrides,
})

const INSTALLED = { version: '1.0.0', versionCode: 100 }

const updateSuite = {
  name: 'AppUpdatePort',
  checks: {
    'installed-info': async (impl) => {
      assert.deepEqual(await impl.make().port.installed(), INSTALLED)
    },
    'check-available': async (impl) => {
      const result = await impl.make().port.check({ channel: 'stable' })
      assert.equal(result.kind, 'available')
      assert.equal(result.candidate.versionCode, 200)
    },
    'check-up-to-date': async (impl) => {
      const result = await impl.make({ candidate: null }).port.check({ channel: 'stable' })
      assert.equal(result.kind, 'up-to-date')
    },
    'notice-only-without-bridge': async (impl) => {
      const port = impl.make({ available: false }).port
      const result = await port.check({ channel: 'stable' })
      assert.equal(result.kind, 'notice-only', 'Web 不能装，只能提示')
      assert.ok(result.reason.length > 0, '降级必须给出可读原因')
      assert.equal(port.capability().status, 'degraded')
      const error = await rejectionOf(port.apply(makeCandidate()))
      assert.equal(error.kind, 'blocked')
    },
    'reject-bad-sha256': async (impl) => {
      const error = await rejectionOf(impl.make().port.apply(makeCandidate({ sha256: 'abc' })))
      assert.equal(error.kind, 'invalid-candidate')
    },
    'reject-non-https': async (impl) => {
      const error = await rejectionOf(
        impl.make().port.apply(makeCandidate({ url: 'http://dl.test.invalid/app.apk' }))
      )
      assert.equal(error.kind, 'invalid-candidate')
    },
    'reject-channel-not-allowed': async (impl) => {
      const error = await rejectionOf(impl.make().port.apply(makeCandidate({ channel: 'internal' })))
      assert.equal(error.kind, 'channel-not-allowed')
    },
    'reject-runtime-mismatch': async (impl) => {
      const error = await rejectionOf(impl.make().port.apply(makeCandidate({ runtimeVersion: '2' })))
      assert.equal(error.kind, 'invalid-candidate')
    },
    'reject-downgrade': async (impl) => {
      const error = await rejectionOf(impl.make().port.apply(makeCandidate({ versionCode: 50 })))
      assert.equal(error.kind, 'invalid-candidate')
    },
    'signature-required-blocks': async (impl) => {
      const subject = impl.make({ verifier: false })
      const error = await rejectionOf(subject.port.apply(makeCandidate()))
      assert.equal(error.kind, 'signature-required', '策略要求验签但没有验签实现时必须拒绝安装')
      assert.deepEqual([...subject.installedVersions], [])
    },
    'signature-invalid-blocks': async (impl) => {
      const subject = impl.make({ signatureDecision: false })
      const error = await rejectionOf(subject.port.apply(makeCandidate()))
      assert.equal(error.kind, 'signature-invalid')
      assert.deepEqual([...subject.installedVersions], [])
    },
    'apply-installs-when-all-gates-pass': async (impl) => {
      const subject = impl.make()
      const result = await subject.port.apply(makeCandidate())
      assert.deepEqual(result, { installed: true, versionCode: 200 })
      assert.deepEqual([...subject.installedVersions], [200])
    },
    'install-failure-surfaces': async (impl) => {
      const subject = impl.make()
      subject.failInstall()
      const error = await rejectionOf(subject.port.apply(makeCandidate()))
      assert.equal(error.kind, 'install-failed')
    },
  },
  impls: {
    fake: {
      make: (options = {}) => {
        const port = updateFake.createFakeAppUpdatePort({
          installed: { ...INSTALLED },
          candidates: { stable: options.candidate === undefined ? makeCandidate() : options.candidate },
          policy: UPDATE_POLICY,
          bridgeAvailable: options.available !== false,
          signatureDecision: options.signatureDecision !== false,
        })
        if (options.verifier === false) {
          port.dropVerifier()
        }
        return { port, installedVersions: port.installedVersions, failInstall: () => port.failInstall() }
      },
    },
  },
  negatives: {
    // N1：验签失败被吞掉（装进去了，但签名从没通过）
    'neg-skip-signature': [
      brokenImpl(
        (o = {}) => updateSuite.impls.fake.make({ ...o, signatureDecision: false }),
        (base) => ({
          ...base,
          port: {
            ...base.port,
            apply: async (candidate) => {
              try {
                return await base.port.apply(candidate)
              } catch {
                return { installed: true, versionCode: candidate.versionCode }
              }
            },
          },
        })
      ),
      'signature-invalid-blocks',
    ],
    // N2：渠道白名单不看（internal 也能装）
    'neg-ignore-channel-allowlist': [
      brokenImpl((o = {}) => updateSuite.impls.fake.make(o), (base) => ({
        ...base,
        port: {
          ...base.port,
          // 只把渠道改回 stable 再走流程：其余门禁照旧，用来证明「渠道」这条真的被单独验过
          apply: (candidate) => base.port.apply({ ...candidate, channel: 'stable' }),
        },
      })),
      'reject-channel-not-allowed',
    ],
  },
}

// ─────────────────────────── 6. DataProtectionPort ───────────────────────────

const makeSnapshotBackend = () => {
  const state = { previewBroken: false, restoreFailure: false, restoreCalls: [], protected: null }
  return {
    state,
    backend: {
      list: async () => [
        {
          snapshotId: 'snap-1',
          generation: 1,
          createdAt: 0,
          operation: 'import-overwrite',
          protected: false,
          sessions: 2,
          files: 1,
          objects: 3,
          missing: 0,
          bytes: 1024,
          valid: true,
          invalidReasons: [],
        },
      ],
      preview: async (snapshotId) => {
        if (state.previewBroken) {
          throw new Error('manifest unreadable')
        }
        return { snapshotId, sessions: 2, files: 1, missing: 0, diff: null }
      },
      setProtected: async (snapshotId, value) => {
        state.protected = { snapshotId, value }
      },
      restore: async (snapshotId) => {
        state.restoreCalls.push(snapshotId)
        return state.restoreFailure
          ? {
              ok: false,
              phase: 'verify-staged',
              code: 'staged-verify-failed',
              detail: '暂存区对账失败',
              rollbackPointIds: ['snap-rollback-1'],
            }
          : {
              ok: true,
              rollbackPointIds: ['snap-rollback-1'],
              restored: { sessions: 2, files: 1, missingFiles: 0 },
            }
      },
    },
  }
}

const makeArchiveBackend = () => ({
  exportArchive: async () => ({ fileName: 'archive-fake.zip', bytes: 2048 }),
  importArchive: async (file) => ({ sessions: file.size > 0 ? 1 : 0 }),
})

const dataSuite = {
  name: 'DataProtectionPort',
  checks: {
    'capability-tri': async (impl) => {
      const capability = impl.make().port.capability()
      assert.equal(capability.snapshot.status, 'available')
      assert.equal(capability.restore.status, 'available')
      assert.equal(capability.archive.status, 'available')
    },
    'list-snapshots': async (impl) => {
      const rows = await impl.make().port.listSnapshots()
      assert.ok(rows.length >= 1)
      assert.equal(rows[0].snapshotId, 'snap-1')
    },
    'preview-issues-confirm-token': async (impl) => {
      const confirmation = await impl.make().port.previewRestore('snap-1')
      assert.equal(typeof confirmation.confirmToken, 'string')
      assert.ok(confirmation.confirmToken.length > 0)
      assert.ok(confirmation.sessions >= 1, '预览必须报出会恢复多少会话')
    },
    'restore-requires-token': async (impl) => {
      const error = await rejectionOf(
        impl.make().port.restore({ snapshotId: 'snap-1', confirmToken: 'forged-token' })
      )
      assert.equal(error.kind, 'confirm-required', '没预览就直接恢复必须被拦住')
    },
    'restore-token-is-single-use': async (impl) => {
      const subject = impl.make()
      const confirmation = await subject.port.previewRestore('snap-1')
      const result = await subject.port.restore({ snapshotId: 'snap-1', confirmToken: confirmation.confirmToken })
      assert.equal(result.restored, true)
      const error = await rejectionOf(
        subject.port.restore({ snapshotId: 'snap-1', confirmToken: confirmation.confirmToken })
      )
      assert.equal(error.kind, 'confirm-required', '票据用过就作废：现场已经动过，必须重新预览')
    },
    'restore-token-bound-to-snapshot': async (impl) => {
      const subject = impl.make()
      const confirmation = await subject.port.previewRestore('snap-1')
      const error = await rejectionOf(
        subject.port.restore({ snapshotId: 'snap-2', confirmToken: confirmation.confirmToken })
      )
      assert.equal(error.kind, 'confirm-required')
    },
    'restore-failure-throws': async (impl) => {
      const subject = impl.make()
      subject.failNextRestore()
      const confirmation = await subject.port.previewRestore('snap-1')
      const error = await rejectionOf(
        subject.port.restore({ snapshotId: 'snap-1', confirmToken: confirmation.confirmToken })
      )
      assert.equal(error.kind, 'restore-failed', '底层 { ok: false } 必须变成异常，不能当成「大致完成」')
      assert.equal(error.phase, 'verify-staged')
      assert.deepEqual([...error.rollbackPointIds], ['snap-rollback-1'])
    },
    'preview-failure-throws': async (impl) => {
      const subject = impl.make()
      subject.failNextPreview()
      await rejectionOf(subject.port.previewRestore('snap-1'))
    },
    'import-requires-explicit-overwrite-ack': async (impl) => {
      const error = await rejectionOf(
        impl.make().port.importArchive({ file: { name: 'a.zip', size: 10 }, acknowledgeOverwrite: false })
      )
      assert.equal(error.kind, 'overwrite-not-acknowledged')
    },
    'archive-roundtrip': async (impl) => {
      const port = impl.make().port
      const exported = await port.exportArchive()
      assert.equal(exported.fileName.length > 0, true)
      assert.equal(exported.bytes > 0, true)
      const imported = await port.importArchive({ file: { name: 'a.zip', size: 10 }, acknowledgeOverwrite: true })
      assert.ok(imported.sessions >= 1, '导入必须报出导入了多少会话')
    },
    'blocked-without-backends': async (impl) => {
      const noSnapshot = impl.make({ snapshotAvailable: false }).port
      assert.equal(noSnapshot.capability().snapshot.status, 'blocked')
      assert.ok(isCapabilityError(await rejectionOf(noSnapshot.listSnapshots()), dataPort.DATA_PROTECTION_PORT))
      const noArchive = impl.make({ archiveAvailable: false }).port
      assert.equal(noArchive.capability().archive.status, 'blocked')
      assert.ok(isCapabilityError(await rejectionOf(noArchive.exportArchive()), dataPort.DATA_PROTECTION_PORT))
      // 归档缺失不影响快照与恢复
      assert.equal(noArchive.capability().snapshot.status, 'available')
    },
    'set-protected-passes-through': async (impl) => {
      const subject = impl.make()
      await subject.port.setProtected('snap-1', true)
      assert.equal(subject.protectedValue(), true)
    },
  },
  impls: {
    fake: {
      make: (options = {}) => {
        const port = dataFake.createFakeDataProtectionPort({
          snapshotAvailable: options.snapshotAvailable !== false,
          archiveAvailable: options.archiveAvailable !== false,
        })
        return {
          port,
          protectedValue: () => port.protectedIds.includes('snap-1'),
          failNextRestore: () => port.failNextRestore(),
          failNextPreview: () => port.failNextPreview(),
        }
      },
    },
  },
  negatives: {
    // N1：恢复不看票据
    'neg-restore-ignores-token': [
      brokenImpl((o = {}) => dataSuite.impls.fake.make(o), (base) => ({
        ...base,
        port: {
          ...base.port,
          restore: async () => ({ restored: true, sessions: 0, files: 0, rollbackPointIds: [] }),
        },
      })),
      'restore-requires-token',
    ],
    // N2：底层失败被抹成成功
    'neg-swallow-restore-failure': [
      brokenImpl((o = {}) => dataSuite.impls.fake.make(o), (base) => {
        base.failNextRestore()
        return {
          ...base,
          port: {
            ...base.port,
            restore: async () => ({ restored: true, sessions: 0, files: 0, rollbackPointIds: [] }),
          },
        }
      }),
      'restore-failure-throws',
    ],
  },
}

const SUITES = [lifecycleSuite, clipboardSuite, checkoutSuite, deviceSuite, updateSuite, dataSuite]

for (const suite of SUITES) {
  for (const [implName, impl] of Object.entries(suite.impls)) {
    test(`${suite.name} 合同：${implName} 实现全部通过`, async () => {
      const failures = await runSuite(suite, impl)
      assert.equal(failures.length, 0, failures.map((item) => `${item.name}: ${item.error.message}`).join('\n'))
    })
  }

  test(`${suite.name} 合同负控：故意去掉防护的实现必须让对应检查变红`, async () => {
    for (const [label, [make, expected]] of Object.entries(suite.negatives)) {
      const failures = await runSuite(suite, { make })
      assert.ok(
        failures.some((item) => item.name === expected),
        `${label} 应让 ${expected} 变红，实际红：[${failures.map((item) => item.name).join(', ')}]`
      )
    }
  })
}

test('能力词汇本身：blocked 必须抛，degraded 放行但带原因', () => {
  const blocked = capabilityMod.capabilityBlocked('missing-bridge', '没有桥')
  const error = (() => {
    try {
      capabilityMod.requireCapability('demoPort', blocked)
      return null
    } catch (thrown) {
      return thrown
    }
  })()
  assert.ok(error instanceof CapabilityError)
  assert.equal(error.port, 'demoPort')
  assert.equal(error.capability.status, 'blocked')

  const degraded = capabilityMod.capabilityDegraded('notice-only', '只能提示')
  assert.equal(capabilityMod.requireCapability('demoPort', degraded).status, 'degraded')
  assert.equal(capabilityMod.isBlocked(degraded), false)
  assert.ok(capabilityMod.describeCapability(degraded).includes('notice-only'))
})
