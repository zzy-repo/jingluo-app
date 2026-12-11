/**
 * #93：http（非安全上下文）下 `navigator.clipboard` 不存在时，Web 剪贴板端口必须退回
 * 隐藏 textarea + `execCommand('copy')`（基准 92b87a24 `src/utils/clipboard.ts:16-31`）。
 *
 * 负向对照：execCommand 返回 false → writeText 必须 reject（不许假成功，#93 根因就是假成功）；
 * 连 execCommand 都没有 → 能力 blocked。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const clipboardWeb = await loadTsModule('apps/mobile/src/infrastructure/platform/clipboardAudioPortWeb.ts')

const withFakeDocument = async (execResult, fn) => {
  const saved = { document: globalThis.document, navigator: globalThis.navigator }
  const log = { copied: [], appended: 0, removed: 0 }
  const doc = {
    body: { appendChild: () => { log.appended += 1 } },
    createElement: () => {
      const el = {
        value: '',
        readOnly: false,
        style: { cssText: '' },
        focus: () => {},
        select: () => {},
        setSelectionRange: () => {},
        remove: () => { log.removed += 1 },
      }
      log.last = el
      return el
    },
    execCommand: execResult === undefined ? undefined : (cmd) => {
      if (cmd === 'copy') log.copied.push(log.last.value)
      return execResult
    },
  }
  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true })
  try {
    await fn(log)
  } finally {
    Object.defineProperty(globalThis, 'document', { value: saved.document, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'navigator', { value: saved.navigator, configurable: true, writable: true })
  }
}

test('无 navigator.clipboard：writeText 走 execCommand，写入原文且清理节点', async () => {
  await withFakeDocument(true, async (log) => {
    const port = clipboardWeb.createWebClipboardAudioPort({ insecure: true, audio: null })
    assert.equal(port.capability().clipboard.status, 'degraded')
    await port.writeText('shiro_0824')
    assert.deepEqual(log.copied, ['shiro_0824'])
    assert.equal(log.appended, 1)
    assert.equal(log.removed, 1)
    await assert.rejects(port.readText())
  })
})

test('负向对照：execCommand 返回 false → writeText reject（不许假成功）', async () => {
  await withFakeDocument(false, async (log) => {
    const port = clipboardWeb.createWebClipboardAudioPort({ insecure: true, audio: null })
    await assert.rejects(port.writeText('shiro_0824'))
    assert.equal(log.removed, 1, '失败也要移除 textarea')
  })
})

test('负向对照：连 execCommand 都没有 → 能力 blocked', async () => {
  await withFakeDocument(undefined, async () => {
    const port = clipboardWeb.createWebClipboardAudioPort({ insecure: true, audio: null })
    assert.equal(port.capability().clipboard.status, 'blocked')
    assert.equal(port.capability().clipboard.reason, 'insecure-context')
  })
})
