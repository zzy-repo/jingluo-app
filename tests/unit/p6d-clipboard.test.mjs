// [layer: unit | 纯 Node（端口行为 + 源码扫描），零浏览器零网络 | 耗时: <1s]
//
// P6-d：剪贴板从「明确不可用」接成真实现（复制），并修掉「点复制没反应」的吞错。
//
// 守三件事：
//   ① 生产装配里 `clipboardAudio` 的两个能力**分开报**：复制 available、提示音 blocked。
//      合成「都不可用」会把 `chatScreenWiring.copyText` 这个真调用点错标成停用；合成「都可用」
//      是 Phase 5 要堵的假成功（点了没声音还显示已播放）。
//   ② 复制失败**不许静默**：`app/index.tsx` 以前写的是 `rich.copyText(payload).catch(() => undefined)`，
//      用户点复制、端口抛错，界面一点反应都没有。这里注入一个会抛错的剪贴板，断言失败路径真的
//      走到「提示被调用」这一步。
//   ③ 失败语义照端口合同：写成功才 resolve、失败抛（`CapabilityError`，归一档 `Capability` 原因码：
//      权限被拒 → `permission-denied`、模块缺 → `missing-bridge`、其余 → `not-implemented`）；
//      `setStringAsync` 回 `false`（Web 端「没写成」）也算失败 —— 端口合同里没有 boolean 这条路。
//
// 为什么在生产装配里注入替身而不是真的调 expo-clipboard：expo 系原生模块的 JS 入口在裸 node 里
// 一加载就炸（`expo/build/Expo.fx` 不存在，实测），所以 `productionPorts.ts` 用动态 import 把解析
// 推迟到真调用；本文件把 `loadClipboard` 换掉，跑的是同一条端口逻辑，只是剪贴板换成假的。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

const productionPorts = await loadTsModule('apps/mobile/src/shell/adapters/productionPorts.ts')
const { copyTextWithFeedback } = await loadTsModule('apps/mobile/src/presentation/chat/chatPlatformAdapter.ts')

/** 主词典里现成的复制失败文案（`src/i18n/zh.ts`）—— 不在这里另抄一份新的中文 */
const COPY_FAILED_TEXT = '复制失败，请长按或选中文本后复制'

const denial = () => Object.assign(new Error('clipboard permission denied'), { name: 'NotAllowedError' })

/** 注入一只假剪贴板：`setStringAsync` 的实现由用例决定 */
const fakeClipboard = (setStringAsync, getStringAsync) => () =>
  Promise.resolve(getStringAsync === undefined ? { setStringAsync } : { setStringAsync, getStringAsync })

/* ── ① 两个能力分开报 ─────────────────────────────────────────────────────── */

test('P6-d ①：生产装配里复制=available、提示音=blocked（两个能力分别上报）', () => {
  const ports = productionPorts.createProductionPlatformPorts({ appState: null })
  const capability = ports.clipboardAudio.capability()

  assert.equal(capability.clipboard.status, 'available', '复制必须报 available（expo-clipboard 已装）')
  assert.equal(capability.clipboard.reason, 'supported')
  assert.ok(capability.clipboard.detail.length > 0, 'available 也要交代走的是哪条实现')

  assert.equal(capability.audio.status, 'blocked', '提示音仍然没实现，必须如实报 blocked')
  assert.equal(capability.audio.reason, 'not-implemented')
  assert.ok(capability.audio.detail.length > 0, 'blocked 必须给一句可展示的原因')
})

test('P6-d ②：提示音仍明确不可用（playCue 抛 CapabilityError，不回假成功）', async () => {
  const port = productionPorts.createProductionClipboardAudioPort({ loadClipboard: fakeClipboard(async () => true) })
  await assert.rejects(
    () => port.playCue('copy-done'),
    (error) => {
      assert.equal(error.name, 'CapabilityError')
      assert.equal(error.port, 'clipboardAudioPort')
      assert.equal(error.capability.reason, 'not-implemented')
      return true
    }
  )
})

/* ── ② 复制真写进去了 ──────────────────────────────────────────────────────── */

test('P6-d ③：writeText 走 setStringAsync，成功就 resolve（端口合同里没有 boolean）', async () => {
  const written = []
  const port = productionPorts.createProductionClipboardAudioPort({
    loadClipboard: fakeClipboard(async (text) => {
      written.push(text)
      return true
    }),
  })

  const outcome = await port.writeText('要复制的文本')
  assert.deepEqual(written, ['要复制的文本'], '文本必须原样交给系统剪贴板')
  assert.equal(outcome, undefined, '成功只 resolve，不许回一个 true 让上层自己解释')
})

test('P6-d ④：readText 走 getStringAsync（空串是合法结果，不是失败）', async () => {
  const port = productionPorts.createProductionClipboardAudioPort({
    loadClipboard: fakeClipboard(async () => true, async () => ''),
  })
  assert.equal(await port.readText(), '')
})

/* ── ③ 失败不许静默：注入会抛错的剪贴板 ─────────────────────────────────────── */

test('P6-d ⑤：剪贴板写失败 → 抛 permission-denied，且复制失败产生可见提示', async () => {
  const notices = []
  const port = productionPorts.createProductionClipboardAudioPort({
    loadClipboard: fakeClipboard(async () => {
      throw denial()
    }),
  })

  // 端口这一侧：失败必须抛（不是 resolve，也不是回 false）
  await assert.rejects(
    () => port.writeText('要复制的文本'),
    (error) => {
      assert.equal(error.name, 'CapabilityError', '失败必须抛：既不 resolve，也不回 false')
      assert.equal(
        error.capability.reason,
        'permission-denied',
        'NotAllowedError 必须归到 permission-denied（用户能去开权限）'
      )
      return true
    }
  )

  // 界面这一侧与富内容复制共用失败处理。
  const ok = await copyTextWithFeedback(
    () => port.writeText('要复制的文本'),
    (message) => notices.push(message),
    COPY_FAILED_TEXT
  )
  assert.equal(ok, false)
  assert.deepEqual(notices, [COPY_FAILED_TEXT], '复制失败必须弹一次提示 —— 静默吞掉就是本次要修的 bug')
})

test('P6-d ⑥：复制成功时不弹提示（反馈只挂在失败分支上）', async () => {
  const notices = []
  const port = productionPorts.createProductionClipboardAudioPort({ loadClipboard: fakeClipboard(async () => true) })

  const ok = await copyTextWithFeedback(
    () => port.writeText('要复制的文本'),
    (message) => notices.push(message),
    COPY_FAILED_TEXT
  )
  assert.equal(ok, true)
  assert.deepEqual(notices, [], '成功不该弹失败提示')
})

test('P6-d ⑦：setStringAsync 回 false（Web 端没写成）也当失败，且同样产生提示', async () => {
  const notices = []
  const port = productionPorts.createProductionClipboardAudioPort({ loadClipboard: fakeClipboard(async () => false) })

  await assert.rejects(
    () => port.writeText('要复制的文本'),
    (error) => {
      assert.equal(error.name, 'CapabilityError')
      assert.equal(error.capability.reason, 'not-implemented', '回 false = 没写成，归到 not-implemented')
      return true
    }
  )
  assert.equal(
    await copyTextWithFeedback(
      () => port.writeText('要复制的文本'),
      (message) => notices.push(message),
      COPY_FAILED_TEXT
    ),
    false
  )
  assert.deepEqual(notices, [COPY_FAILED_TEXT], '回 false 等于没写成，界面必须说失败')
})

test('P6-d ⑧：剪贴板模块加载失败 → 复制能力翻 blocked/missing-bridge，之后的调用是 CapabilityError', async () => {
  const port = productionPorts.createProductionClipboardAudioPort({
    loadClipboard: async () => {
      throw new Error('Cannot find module expo-clipboard')
    },
  })

  await assert.rejects(
    () => port.writeText('要复制的文本'),
    (error) => {
      assert.equal(error.name, 'CapabilityError')
      assert.equal(error.capability.reason, 'missing-bridge', '模块加载失败就是 missing-bridge')
      return true
    }
  )
  const capability = port.capability()
  assert.equal(capability.clipboard.status, 'blocked', '加载失败之后能力报告必须跟着翻，不许继续报 available')
  assert.equal(capability.clipboard.reason, 'missing-bridge')

  await assert.rejects(
    () => port.writeText('要复制的文本'),
    (error) => {
      assert.equal(error.name, 'CapabilityError')
      assert.equal(error.port, 'clipboardAudioPort')
      return true
    }
  )
})

/* ── ④ 界面接线：不许再 `.catch(() => undefined)` ──────────────────────────── */

test('P6-d ⑨：富内容复制接到失败提示，成功保持安静', () => {
  const hook = fs.readFileSync(path.join(ROOT, 'apps/mobile/src/presentation/chat/useChatRichContent.ts'), 'utf8')
  const page = fs.readFileSync(path.join(ROOT, 'apps/mobile/app/index.tsx'), 'utf8')
  const copy = hook.slice(hook.indexOf('const copyToClipboard ='), hook.indexOf('const requestBranchFromHere ='))
  assert.match(hook, /import\s*\{\s*copyTextWithFeedback\s*\}\s*from '\.\/chatPlatformAdapter\.js'/)
  assert.match(copy, /copyTextWithFeedback\(\s*\(\) => rich\.copyText\(payload\),\s*report,\s*translateUntrusted\('copyFailed'\)\s*\)/)
  assert.match(hook, /onCopyText:\s*copyToClipboard,\s*onCopyMessage:\s*\(text\) => copyToClipboard\(text\)/)
  assert.match(page, /const richProps = useChatRichContent\(\{[\s\S]*?onNotice: \(message\) => preferences\.showNotice\(message\),\s*\}\)/)
})
