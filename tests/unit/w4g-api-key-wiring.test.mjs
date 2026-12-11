// [layer: unit | 真 apiConfig 模块 + 老用户现状（明文 Key 先在 localStorage） | 零浏览器、零真实网络 | 耗时: <2s]
//
// W4-G：把 `apiConfig.ts` 的 API Key 读写接到 `SecureStorePort` 之后，**对外 API 一个字没变**。
//
// 这个文件锁的是「接线」而不是「迁移算法」（算法在 w4g-secure-credential.test.mjs）：
//   [B1] 升级瞬间同步可读：模块加载就能拿到旧明文 Key（老用户不会「Key 不见了」）
//   [B2] 迁移完成：介质里有值、`chat-demo:api-key` 的明文残留被清、`getApiKey()` 仍是同一把
//   [B3] 对外 API 不变 + 状态如实暴露「Web 是退化」（后端名 / protection / 镜像仍在写）
//   [B4] setApiKey：介质与镜像一致、trim 行为与身份记录位置都不变
//   [B5] setApiKey('') = 清除：两头都不留 Key
//
// 关于 `chat-demo:api-key` 为什么还在（镜像）：介质是 `plain-storage`（WebView localStorage 换 key），
// 本模块据此**继续写一份明文本地镜像**以保住旧读点 / 回退旧版本的能力 —— 它不降低安全性，也不提供
// 安全性。[B3] 里的 `protection: 'plain-storage'` / `mirrorsPlaintext: true` 就是不许把退化讲成加固。
import '../helpers/injected.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { installChatBridge, installEndpointsGlobals, setupDom } from '../helpers/dom-env.mjs'

installChatBridge()
installEndpointsGlobals()
const dom = setupDom()

const LEGACY_KEY = 'chat-demo:api-key'
const SECURE_KEY = 'chat-demo:secure:api-key'
const IDENTITY_KEY = 'chat-demo:key-identity'
const OLD_KEY = 'sk-live-legacy-0123456789abcd'
const NEW_KEY = 'sk-live-rotated-0123456789wxyz'

// 升级前的现状：明文 Key 已经在 localStorage 里（老版本写的），没有 provider-kind（老用户那样）
dom.localStorage.setItem(LEGACY_KEY, OLD_KEY)

const cfg = await import('../../src/services/api/apiConfig.ts')

test.after(() => dom.restore())

test('[B1] 升级瞬间：模块加载就能同步读到明文 Key', () => {
  assert.equal(cfg.useApiConfig.getState().apiKey, OLD_KEY, 'store 初值来自同步读，不是等异步迁移')
  assert.equal(cfg.getApiKey(), OLD_KEY)
})

test('[B2] 迁移完成：介质里有值、明文残留被清、Key 不变', async () => {
  const result = await cfg.migrateApiKeyToSecureStore()

  assert.equal(result.status, 'migrated')
  assert.equal(cfg.getApiKey(), OLD_KEY, '迁移不许改变 Key 本身')
  assert.equal(dom.localStorage.getItem(LEGACY_KEY), null, '迁移成功后明文残留必须清掉')
  assert.notEqual(dom.localStorage.getItem(SECURE_KEY), null, '介质里确实落了一份')
  assert.equal(cfg.useApiConfig.getState().apiKey, OLD_KEY, '界面 state 也同步成介质里的值')
})

test('[B3] 对外 API 不变；状态如实暴露 Web 退化', () => {
  assert.equal(cfg.CONFIG_KEYS.apiKey, LEGACY_KEY, '旧键名保留：它现在是迁移来源 + 兼容镜像')
  assert.equal(typeof cfg.getApiKey(), 'string', 'getApiKey 仍然同步')
  assert.equal(typeof cfg.setApiKey, 'function')

  const status = cfg.getApiKeyStoreStatus()
  assert.equal(status.backend, 'web-local-storage')
  assert.equal(status.protection, 'plain-storage', '今天没有原生介质 —— 这就是退化，不许写成加固')
  assert.equal(status.mirrorsPlaintext, true, '明文本地镜像仍在写：真实提升要等原生 Keystore/Keychain（BLOCKED）')
  assert.equal(status.last.status, 'migrated')
})

test('[B4] setApiKey：介质与镜像一致，trim 与身份记录位置都不变', async () => {
  cfg.setApiKey(`  ${NEW_KEY}  `)

  assert.equal(cfg.getApiKey(), NEW_KEY, 'trim 行为不变')
  assert.equal(cfg.useApiConfig.getState().apiKey, NEW_KEY)
  assert.equal(dom.localStorage.getItem(LEGACY_KEY), NEW_KEY, '退化介质下的兼容镜像（不是加固）')

  await cfg.flushApiKeyStore()
  const raw = dom.localStorage.getItem(SECURE_KEY)
  assert.ok(raw !== null && raw.includes(NEW_KEY), '介质里是明文换位置 —— 如实断言，不当加密讲')

  const identity = dom.localStorage.getItem(IDENTITY_KEY)
  assert.ok(identity !== null, 'Key 身份记录仍在原来的键上（W4-G 没动它：它不是凭据）')
  assert.equal(identity.includes(NEW_KEY), false, '身份记录只有指纹，不许出现 Key 原文')
})

test('[B5] setApiKey("") = 清除：介质与镜像都不留 Key', async () => {
  cfg.setApiKey('')
  await cfg.flushApiKeyStore()

  assert.equal(cfg.getApiKey(), '')
  assert.equal(cfg.useApiConfig.getState().apiKey, '')
  assert.equal(dom.localStorage.getItem(LEGACY_KEY), null)
  assert.equal(dom.localStorage.getItem(SECURE_KEY), null)
})
