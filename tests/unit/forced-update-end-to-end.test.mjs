// [layer: unit | 依赖: 无（纯 Node，不连网） | 耗时: <1s]
//
// 强制更新全链路单元测试：
//   1. >50MB 真实包体积支持（70MB APK 可正常解析并生成目标下载信息）；
//   2. 顶层 minRequiredVersionCode 与单条 updateTier="forced" 触发逻辑；
//   3. 无匹配可装包但高于门槛时的兜底强制锁定；
//   4. 前台切换重检节流 & 弹窗拉起协调器；
//   5. 强更只读下保留读旧会话能力，拦截 submit / retry / commitEdit / continueGeneration；
//   6. 原生模块体积上限、主界面中央提示与钱包付费拦截接线断言。

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

const manifestMod = await loadTsModule('src/services/updateManifest.ts')
const startupGateMod = await loadTsModule('src/features/updates/startupGate.ts')
const runtimeMod = await loadTsModule('apps/mobile/src/shell/updateGateRuntime.ts')
const promptMod = await loadTsModule('apps/mobile/src/shell/forcedUpdatePrompt.ts')
const chatCoreMod = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')
const sendGuardMod = await loadTsModule('apps/mobile/src/presentation/chat/sendGuard.ts')

const {
  MAX_APK_BYTES,
  PRIMARY_RELEASE_BASE,
  fetchManifest,
  parseManifest,
} = manifestMod
const { decideGate } = startupGateMod
const {
  checkStartupUpdateGate,
  shouldRecheckUpdateGateOnForeground,
  FOREGROUND_RECHECK_COOLDOWN_MS,
} = runtimeMod
const { subscribeForcedUpdatePrompt, requestForcedUpdatePrompt } = promptMod
const { createChatScreenCore } = chatCoreMod
const { updateRequiredVerdict } = sendGuardMod

const REAL_APK_SIZE = 70 * 1024 * 1024
const SHA = 'c'.repeat(64)
const NOW = 1_797_230_000_000

const releaseRow = (over = {}) => ({
  version: '2.0.3',
  versionCode: 60,
  changes: ['安全升级与强制更新支持'],
  size: REAL_APK_SIZE,
  file: 'apk/deepseek-chat-2.0.3.apk',
  buildType: 'stable',
  artifactVariant: 'standard',
  sha256: SHA,
  updateTier: 'normal',
  ...over,
})

test('§1 真实 APK 体积 (>50MB, 70MB) 可正常通过清单解析并透传 minRequiredVersionCode', async () => {
  assert.ok(MAX_APK_BYTES >= 150 * 1024 * 1024)
  const payload = {
    latest: '2.0.3',
    minRequiredVersionCode: 60,
    releases: [releaseRow()],
  }
  const rows = parseManifest(payload)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].size, REAL_APK_SIZE)

  const fetched = await fetchManifest(new AbortController().signal, async () =>
    new Response(JSON.stringify(payload), { status: 200 }),
  )
  assert.equal(fetched.base, PRIMARY_RELEASE_BASE)
  assert.equal(fetched.minRequiredVersionCode, 60)

  const dirtyMin = await fetchManifest(new AbortController().signal, async () =>
    new Response(JSON.stringify({ ...payload, minRequiredVersionCode: 'bad-value' }), { status: 200 }),
  )
  assert.equal(dirtyMin.minRequiredVersionCode, undefined)
})

test('§2 顶层 minRequiredVersionCode > 本机时触发强制更新，并带出应用内更新所需的 targetRelease', async () => {
  const { gate, checked } = await checkStartupUpdateGate({
    port: {
      fetch: async () => ({
        rows: [releaseRow({ versionCode: 60, updateTier: 'normal' })],
        base: PRIMARY_RELEASE_BASE,
        minRequiredVersionCode: 60,
      }),
    },
    installedVersionCode: 58,
    variant: 'standard',
    channel: 'stable',
    platform: 'android',
    now: () => NOW,
  })
  assert.equal(checked, true)
  assert.equal(gate.forced, true)
  assert.equal(gate.requiredVersionCode, 60)
  assert.equal(gate.size, REAL_APK_SIZE)
  assert.deepEqual(gate.targetRelease, {
    version: '2.0.3',
    versionCode: 60,
    channel: 'stable',
    url: `${PRIMARY_RELEASE_BASE}/apk/deepseek-chat-2.0.3.apk`,
    sha256: SHA,
    size: REAL_APK_SIZE,
  })
})

test('§3 服务端门槛高于本机但当前变体暂无可自动安装包时：Android 仍强制锁定（走网页兜底），非 Android 不锁', async () => {
  const { gate } = await checkStartupUpdateGate({
    port: {
      fetch: async () => ({
        rows: [releaseRow({ versionCode: 60, artifactVariant: undefined, updateTier: 'forced' })],
        base: PRIMARY_RELEASE_BASE,
        minRequiredVersionCode: 60,
      }),
    },
    installedVersionCode: 58,
    variant: 'standard',
    channel: 'stable',
    platform: 'android',
    now: () => NOW,
  })
  assert.equal(gate.forced, true)
  assert.equal(gate.requiredVersionCode, 60)
  assert.equal(gate.targetRelease, null)

  const iosDecision = decideGate({
    manifestRows: [],
    minRequiredVersionCode: 60,
    versionCode: 58,
    variant: 'standard',
    channel: 'stable',
    platform: 'ios',
    now: NOW,
    fromSnapshot: false,
    snapshotAgeMs: null,
  })
  assert.equal(iosDecision.tier, 'none')
})

test('§4 弹窗唤起广播器（requestForcedUpdatePrompt）与前台切换重检节流', () => {
  let count = 0
  const unsub = subscribeForcedUpdatePrompt(() => {
    count += 1
  })
  requestForcedUpdatePrompt()
  requestForcedUpdatePrompt()
  assert.equal(count, 2)
  unsub()
  requestForcedUpdatePrompt()
  assert.equal(count, 2)

  assert.equal(
    shouldRecheckUpdateGateOnForeground({
      nextState: 'active',
      previousState: 'background',
      inFlight: false,
      lastAttemptAt: NOW - FOREGROUND_RECHECK_COOLDOWN_MS,
      now: NOW,
    }),
    true,
  )
  assert.equal(
    shouldRecheckUpdateGateOnForeground({
      nextState: 'active',
      previousState: 'background',
      inFlight: false,
      lastAttemptAt: NOW - 1_000,
      now: NOW,
    }),
    false,
  )
  assert.equal(
    shouldRecheckUpdateGateOnForeground({
      nextState: 'active',
      previousState: 'active',
      inFlight: false,
      lastAttemptAt: null,
      now: NOW,
    }),
    false,
  )
  assert.equal(
    shouldRecheckUpdateGateOnForeground({
      nextState: 'active',
      previousState: 'background',
      inFlight: true,
      lastAttemptAt: null,
      now: NOW,
    }),
    false,
  )
})

test('§5 强制更新只读状态下：可读取历史会话，但 submit / retry / commitEdit / continueGeneration 全部被拦截', async () => {
  const called = { send: 0, retry: 0, edit: 0, cont: 0, prompt: 0 }
  const existingSession = {
    id: 's-1',
    title: '历史记录',
    createdAt: 1000,
    updatedAt: 1001,
    rootMessageId: 'u-1',
    messages: [
      {
        id: 'u-1',
        role: 'user',
        content: '旧提问',
        files: [],
        createdAt: 1000,
        parentId: null,
        selectedChildId: 'a-1',
      },
      {
        id: 'a-1',
        role: 'assistant',
        status: 'error',
        createdAt: 1001,
        model: 'deepseek-v4.1-flash',
        thinking: false,
        search: false,
        blocks: [{ type: 'text', text: '旧回答' }],
        parentId: 'u-1',
        selectedChildId: null,
      },
    ],
  }
  const core = createChatScreenCore({
    sessionId: 's-1',
    clock: { now: () => NOW },
    ids: (() => { let n = 0; return { next: () => `id-${++n}` } })(),
    sendGuard: {
      check: async () => {
        called.prompt += 1
        return updateRequiredVerdict()
      },
    },
    beforeMutate: () => {
      called.prompt += 1
      return updateRequiredVerdict()
    },
    useCases: {
      load: async () => ({ ok: true, session: existingSession }),
      send: async () => { called.send += 1; return { ok: true, session: existingSession } },
      regenerate: async () => { called.retry += 1; return { ok: true, session: existingSession } },
      edit: async () => { called.edit += 1; return { ok: true, session: existingSession } },
      continueGeneration: async () => { called.cont += 1; return { ok: true, session: existingSession } },
      stop: async () => undefined,
      switchVersion: async () => ({ ok: false, code: 'disabled', message: 'disabled' }),
    },
  })

  await core.boot()
  assert.equal(core.getSnapshot().messages.length, 2, '强更期间历史会话仍可正常读取展示')

  core.actions.draftChange('测试强更拦截')
  core.actions.submit()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(core.getSnapshot().sendBlock?.code, 'update_required')
  core.actions.dismissSendBlock()

  core.actions.retry('a-1')
  assert.equal(core.getSnapshot().sendBlock?.code, 'update_required')
  core.actions.dismissSendBlock()

  core.actions.continueGeneration('a-1')
  assert.equal(core.getSnapshot().sendBlock?.code, 'update_required')
  core.actions.dismissSendBlock()

  core.actions.beginEdit('u-1')
  core.actions.commitEdit('u-1', '修改后的提问')
  assert.equal(core.getSnapshot().sendBlock?.code, 'update_required')

  assert.deepEqual(
    { send: called.send, retry: called.retry, edit: called.edit, cont: called.cont },
    { send: 0, retry: 0, edit: 0, cont: 0 },
  )
  assert.equal(called.prompt, 4)
  core.dispose()
})

test('§6 全链路接线检查：原生包上限、主界面中央提示、前后台重检与钱包拦截', () => {
  const nativeKt = read('apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/JingluoNativeModule.kt')
  assert.match(nativeKt, /MAX_BYTES\s*=\s*150L\s*\*\s*1024\s*\*\s*1024/)

  const hook = read('apps/mobile/src/shell/useStartupUpdateGate.ts')
  assert.match(hook, /AppState\.addEventListener/)
  assert.match(hook, /shouldRecheckUpdateGateOnForeground/)

  const dialog = read('apps/mobile/src/shell/ForcedUpdateDialog.tsx')
  assert.match(dialog, /appUpdatePort\s*\.apply/)
  assert.match(dialog, /subscribeForcedUpdatePrompt/)

  const layout = read('apps/mobile/app/_layout.tsx')
  assert.match(layout, /chatPortsReadOnly\s*=/)

  const indexTsx = read('apps/mobile/app/index.tsx')
  assert.match(indexTsx, /当前版本需要更新后使用/)
  assert.match(indexTsx, /立即更新/)
  assert.match(indexTsx, /beforeMutate/)

  for (const wb of ['apps/mobile/src/presentation/chat/ChatWorkbench.tsx', 'apps/mobile/src/presentation/chat/ChatWorkbenchClassic.tsx']) {
    const src = read(wb)
    assert.match(src, /ForcedUpdateEmptyCard/)
    assert.match(src, /ForcedUpdateSessionBanner/)
  }

  const wallet = read('apps/mobile/app/(main)/wallet.tsx')
  assert.match(wallet, /useOptionalForcedUpdate/)
  assert.match(wallet, /requestForcedUpdatePrompt/)
})

test('§7 兼容线上 updatePolicy ({ mode, minSupportedVersionCode, reason, expiresAt }) 协议', async () => {
  const { gate } = await checkStartupUpdateGate({
    port: {
      fetch: async () => ({
        rows: [
          releaseRow({
            versionCode: 61,
            updateTier: undefined,
            updatePolicy: {
              mode: 'forced',
              minSupportedVersionCode: 60,
              reason: '旧版本地址已停服，请更新到最新版本。',
              expiresAt: '2027-02-27T23:59:59+08:00',
            },
          }),
        ],
        base: PRIMARY_RELEASE_BASE,
      }),
    },
    installedVersionCode: 59,
    variant: 'standard',
    channel: 'stable',
    platform: 'android',
    now: () => NOW,
  })
  assert.equal(gate.forced, true)
  assert.equal(gate.requiredVersionCode, 60)
  assert.equal(gate.reason, '旧版本地址已停服，请更新到最新版本。')
  assert.equal(gate.targetRelease?.versionCode, 61)

  // 已达到 minSupportedVersionCode (60 >= 60) 时不强锁
  const { gate: exempted } = await checkStartupUpdateGate({
    port: {
      fetch: async () => ({
        rows: [
          releaseRow({
            versionCode: 61,
            updateTier: undefined,
            updatePolicy: {
              mode: 'forced',
              minSupportedVersionCode: 60,
              reason: '旧版本地址已停服',
              expiresAt: '2027-02-27T23:59:59+08:00',
            },
          }),
        ],
        base: PRIMARY_RELEASE_BASE,
      }),
    },
    installedVersionCode: 60,
    variant: 'standard',
    channel: 'stable',
    platform: 'android',
    now: () => NOW,
  })
  assert.equal(exempted.forced, false)

  // 策略已过期时不强锁
  const { gate: expired } = await checkStartupUpdateGate({
    port: {
      fetch: async () => ({
        rows: [
          releaseRow({
            versionCode: 61,
            updateTier: undefined,
            updatePolicy: {
              mode: 'forced',
              minSupportedVersionCode: 60,
              expiresAt: '2020-01-01T00:00:00+08:00',
            },
          }),
        ],
        base: PRIMARY_RELEASE_BASE,
      }),
    },
    installedVersionCode: 58,
    variant: 'standard',
    channel: 'stable',
    platform: 'android',
    now: () => NOW,
  })
  assert.equal(expired.forced, false)
})

test('§8 后续发布 normal 热修补包 (63) 不会绕过中间的 forced 版本 (62)', async () => {
  const { gate } = await checkStartupUpdateGate({
    port: {
      fetch: async () => ({
        rows: [
          releaseRow({ versionCode: 63, version: '2.0.5', updateTier: 'normal' }),
          releaseRow({
            versionCode: 62,
            version: '2.0.4',
            updateTier: 'forced',
            updatePolicy: { mode: 'forced', minSupportedVersionCode: 62, reason: '必须经过安全基线 62' },
          }),
        ],
        base: PRIMARY_RELEASE_BASE,
      }),
    },
    installedVersionCode: 61,
    variant: 'standard',
    channel: 'stable',
    platform: 'android',
    now: () => NOW,
  })
  assert.equal(gate.forced, true)
  assert.equal(gate.requiredVersionCode, 62)
  assert.equal(gate.reason, '必须经过安全基线 62')
  assert.equal(gate.targetRelease?.versionCode, 63)
})
