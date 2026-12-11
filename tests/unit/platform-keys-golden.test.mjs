// [layer: unit | 依赖: 无（纯 Node，SecureStore 用假模块） | 耗时: <1s]
//
// 特征化（golden）：platform 层与「旧用户数据 / 登录态」直接相关的**持久化键名、前缀、属性**逐字钉死。
//
// 背景：用户硬约束 —— 之前版本把用户数据存本地，新版本必须兼容旧存储结构并能读出。
// platform 搬迁（src/infrastructure/platform → apps/mobile/src/infrastructure/platform）期间，
// 任何一个下列字面量变了，老用户升级后就会：读不到登录态 / 重走迁移预检 / 被账号侧当成新设备。
//
// 纪律：搬迁时**只允许改下面 PATHS 里的加载路径**，所有断言（字面量）一律不许动。
// 两份原生 SecureStore 适配器键空间不同、属性不同、存的是不同数据，不得合并 ——
// 本文件对它们各有一条「落到假模块上的物理键名」用例。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

// ── 仅此处允许随搬迁改动：被测模块的加载路径 ─────────────────────────────────
const PATHS = {
  secureStoreNative: 'apps/mobile/src/infrastructure/platform/native/secureStoreNative.ts',
  deviceIdentityWeb: 'apps/mobile/src/infrastructure/platform/deviceIdentityPortWeb.ts',
}
// ────────────────────────────────────────────────────────────────────────────

const deviceMod = await loadTsModule('src/services/invite/device.ts')
const secureNative = await loadTsModule(PATHS.secureStoreNative)
const deviceWeb = await loadTsModule(PATHS.deviceIdentityWeb)
const pkgNative = await loadTsModule('packages/infrastructure/src/security/native.ts')
const migrationBridge = await loadTsModule('apps/mobile/src/shell/adapters/legacyMigrationBridge.ts')
const firstRun = await loadTsModule('apps/mobile/src/shell/firstRunChoice.ts')
const accountPkg = await loadTsModule('packages/account/src/index.ts')

/** 假的 expo-secure-store 模块：只记录「物理键名 + 选项」，值放 Map。 */
const fakeExpoModule = () => {
  const calls = []
  const data = new Map()
  return {
    calls,
    data,
    module: {
      async getItemAsync(key, options) {
        calls.push({ op: 'get', key, options })
        return data.has(key) ? data.get(key) : null
      },
      async setItemAsync(key, value, options) {
        calls.push({ op: 'set', key, value, options })
        data.set(key, value)
      },
      async deleteItemAsync(key, options) {
        calls.push({ op: 'delete', key, options })
        data.delete(key)
      },
    },
  }
}

// ── 字面量 ────────────────────────────────────────────────────────────────────

test('设备码存储键：DEVICE_ID_STORAGE_KEY 逐字不变（localStorage 键）', () => {
  assert.equal(deviceMod.DEVICE_ID_STORAGE_KEY, 'chat-demo:ours-device-id')
})

test('迁移完成标记 / 全新安装标记的 SecureStore 逻辑键逐字不变', () => {
  assert.equal(migrationBridge.LEGACY_MIGRATION_MARKER_KEY, 'jingluo.legacy-migration.marker.v1')
  assert.equal(firstRun.FRESH_INSTALL_MARKER_KEY, 'jingluo.first-run.fresh-install.v1')
})

test('平台版 SecureStore：字节上限 2048、默认 accessible = WHEN_UNLOCKED_THIS_DEVICE_ONLY、允许值三选一', () => {
  assert.equal(secureNative.NATIVE_SECURE_VALUE_MAX_BYTES, 2048)
  assert.equal(secureNative.DEFAULT_KEYCHAIN_ACCESSIBLE, 'WHEN_UNLOCKED_THIS_DEVICE_ONLY')
  assert.deepEqual([...secureNative.NATIVE_KEYCHAIN_ACCESSIBLE_VALUES], [
    'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
    'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY',
    'WHEN_PASSCODE_SET_THIS_DEVICE_ONLY',
  ])
})

// ── 物理键名：平台版（迁移标记 / 全新安装标记所在的那份） ──────────────────────

test('平台版 SecureStore：默认前缀 jingluo.secure，composeKey = `${prefix}.${key}`，落到假模块的物理键名', async () => {
  const fake = fakeExpoModule()
  const store = secureNative.createNativeSecureStore({ module: fake.module })

  await store.set(migrationBridge.LEGACY_MIGRATION_MARKER_KEY, 'M')
  await store.set(firstRun.FRESH_INSTALL_MARKER_KEY, 'F')

  assert.deepEqual([...fake.data.keys()].sort(), [
    'jingluo.secure.jingluo.first-run.fresh-install.v1',
    'jingluo.secure.jingluo.legacy-migration.marker.v1',
  ])
  // 读：同一物理键读得出
  assert.equal(await store.get(migrationBridge.LEGACY_MIGRATION_MARKER_KEY), 'M')
  assert.equal(await store.get(firstRun.FRESH_INSTALL_MARKER_KEY), 'F')
  // 每次调用都带默认 keychain 属性，且没有多余选项
  for (const call of fake.calls) {
    assert.deepEqual(call.options, { keychainAccessible: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY' })
  }
  // 删：物理键同样是带前缀的那个
  await store.remove(firstRun.FRESH_INSTALL_MARKER_KEY)
  assert.deepEqual(fake.calls.at(-1), {
    op: 'delete',
    key: 'jingluo.secure.jingluo.first-run.fresh-install.v1',
    options: { keychainAccessible: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY' },
  })
})

test('平台版 SecureStore：自定义前缀 / accessible 生效，超 2048 字节显式抛错且不落盘', async () => {
  const fake = fakeExpoModule()
  const store = secureNative.createNativeSecureStore({
    module: fake.module,
    prefix: 'x.y',
    keychainAccessible: 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY',
  })
  await store.set('k', 'v')
  assert.deepEqual(fake.calls[0], {
    op: 'set',
    key: 'x.y.k',
    value: 'v',
    options: { keychainAccessible: 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY' },
  })
  const defaults = secureNative.createNativeSecureStore({ module: fake.module })
  await assert.rejects(() => defaults.set('big', 'a'.repeat(2049)), (error) => {
    assert.equal(error.name, 'SecureValueTooLargeError')
    return true
  })
  assert.equal(fake.data.has('jingluo.secure.big'), false)
  await defaults.set('edge', 'a'.repeat(2048))
  assert.equal(fake.data.has('jingluo.secure.edge'), true)
})

// ── 物理键名：包版（登录会话所在的那份，无前缀、无选项） ────────────────────────

test('包版 native.ts：无前缀、不带任何选项，逻辑键 = 物理键', async () => {
  const fake = fakeExpoModule()
  const kv = pkgNative.createNativeSecureStore({ module: fake.module })

  await kv.set('jingluo.auth.session.acc_1', 'S')
  assert.equal(await kv.get('jingluo.auth.session.acc_1'), 'S')
  await kv.remove('jingluo.auth.session.acc_1')

  assert.deepEqual(
    fake.calls.map((call) => ({ ...call })),
    [
      { op: 'set', key: 'jingluo.auth.session.acc_1', value: 'S', options: undefined },
      { op: 'get', key: 'jingluo.auth.session.acc_1', options: undefined },
      { op: 'delete', key: 'jingluo.auth.session.acc_1', options: undefined },
    ],
  )
  // 注意：包版没有前缀，也不会替调用方加 jingluo.secure.
  assert.equal(fake.calls.some((call) => String(call.key).startsWith('jingluo.secure.')), false)
})

test('登录会话经 createSecureSessionStore + 包版 kv 落到的物理键：jingluo:acct:v1:session:<id> / modelkey / index', async () => {
  const fake = fakeExpoModule()
  const kv = pkgNative.createNativeSecureStore({ module: fake.module })
  const store = accountPkg.createSecureSessionStore(kv)
  await store.writeSession({
    identity: { accountId: 'acc_1', email: 'a@b.c', displayName: 'A' },
    token: { accessToken: 'tok', refreshToken: null, expiresAtMs: 1 },
  })
  await store.writeModelKey('acc_1', 'sk-model')
  assert.deepEqual([...fake.data.keys()].sort(), [
    'jingluo:acct:v1:index',
    'jingluo:acct:v1:modelkey:acc_1',
    'jingluo:acct:v1:session:acc_1',
  ])
  // 读回（旧数据可读出）
  const back = await store.readSession('acc_1')
  assert.equal(back.identity.accountId, 'acc_1')
  assert.equal(back.token.accessToken, 'tok')
  assert.equal(await store.readModelKey('acc_1'), 'sk-model')
  assert.deepEqual([...(await store.listAccountIds())], ['acc_1'])
  // 包版不设任何 keychain 选项
  assert.ok(fake.calls.every((call) => call.options === undefined))
})

// ── 设备身份存储键 ───────────────────────────────────────────────────────────

test('设备身份（Web 适配器）读写 localStorage 的物理键 = chat-demo:ours-device-id，值就是设备码本身', async () => {
  const backing = new Map()
  const original = globalThis.localStorage
  globalThis.localStorage = {
    getItem: (key) => (backing.has(key) ? backing.get(key) : null),
    setItem: (key, value) => void backing.set(key, String(value)),
  }
  try {
    const storage = deviceWeb.browserIdentityStorage()
    assert.notEqual(storage, null)
    assert.equal(storage.read(), null)
    storage.write('abcdefgh-12345678')
    assert.deepEqual([...backing.entries()], [['chat-demo:ours-device-id', 'abcdefgh-12345678']])

    // 老用户已存的设备码：端口读回同一个值，不重建
    const port = deviceWeb.createWebDeviceIdentityPort({ storage })
    const identity = await port.read()
    assert.equal(identity.deviceId, 'abcdefgh-12345678')
    assert.deepEqual([...backing.keys()], ['chat-demo:ours-device-id'])

    // 旧入口 ensureDeviceId（services/invite/device.ts）读同一把键
    assert.equal(deviceMod.ensureDeviceId(), 'abcdefgh-12345678')
  } finally {
    if (original === undefined) delete globalThis.localStorage
    else globalThis.localStorage = original
  }
})
