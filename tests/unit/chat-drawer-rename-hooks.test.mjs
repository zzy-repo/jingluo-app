// [layer: unit | 依赖: node:sqlite + TypeScript 转译 + 严格组件级 Hook 顺序校验器 | 耗时: <3s]
//
// 侧栏会话重命名崩溃修复、未回车收起自动保存、Modal 瞬态失焦防护与 O(1) 单行校验回归测试：
//   1. 验证 useChatDrawerSessions 对无标题「新对话」（title = ''）、已有标题会话、中文输入法同帧提交、
//      抽屉关闭/切换会话自动保存未提交改名草稿、同帧并发提交幂等去重及显式取消零写库；
//   2. 验证双主题 DrawerSessionRow Hook 调用序列恒定、行内确认勾号按钮、空白收起提交与 450ms Modal 失焦防护；
//   3. 全量静态扫描 presentation 与 ui-native 组件源码，永久禁止提前 return 后调用 Hook 或 JSX 属性内联调用 Hook；
//   4. 验证 renameSession 用例与 createScopedSessionStore 生产包装层完整透传并优先使用 loadSessionMeta O(1) 单行校验，
//      重命名长篇大对话时 loadSession 调用次数严格为 0（零消息树反序列化）。
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { fixtureUrl, inlineModule, installTsResolve, loadTsModule, moduleUrl } from '../helpers/dom-env.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'
import { createRoot, markDirty, settle, unmount } from '../fixtures/domain06-07/mini-react.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

installTsResolve({
  stubs: {
    react: fixtureUrl('domain06-07/mini-react.mjs'),
    '../../../../../src/features/sessions/index.js': moduleUrl('src/features/sessions/application/groupSessions.ts'),
    '../../../../../src/i18n/index.js': inlineModule('export const translateUntrusted = String'),
    '../../i18n/index.js': inlineModule('export const translate = String'),
    './chatScreenLabels.js': inlineModule(
      "export const useWorkbenchI18n = () => ({ appTitle: '鲸落', nav: { settings: '设置' }, drawer: { renameFailed: 'renameFailed', selectUnavailable: 'selectUnavailable' } })",
    ),
    '../../shell/adapters/autoTitleDeps.js': inlineModule('export const isUntouchedSessionTitle = () => false'),
  },
})

const { useChatDrawerSessions } = await loadTsModule('apps/mobile/src/presentation/chat/useChatDrawerSessions.ts')
const { renameSession } = await loadTsModule('src/features/sessions/application/renameSession.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createMobileSessionStore } = await loadTsModule('apps/mobile/src/shell/adapters/sessionStore.ts')
const { createScopedSessionStore } = await loadTsModule('apps/mobile/src/shell/accountScopeGuard.ts')

test('1. useChatDrawerSessions 支持无标题改名、输入法同帧提交、抽屉收起/切目标自动保存草稿、幂等防双发与显式取消', async (t) => {
  const now = Date.now()
  const records = new Map([
    ['s-untitled', { id: 's-untitled', title: '', createdAt: now, updatedAt: now }],
    ['s-named', { id: 's-named', title: '原始标题', createdAt: now - 1000, updatedAt: now - 1000 }],
  ])
  const renameCalls = []
  const ports = {
    listSummaries: async () => [...records.values()],
    renameSession: async (id, nextTitle) => {
      renameCalls.push([id, nextTitle])
      const existing = records.get(id)
      if (!existing) return false
      records.set(id, { ...existing, title: nextTitle, updatedAt: now + renameCalls.length })
      return true
    },
  }

  let drawerOpen = true
  let api
  const root = createRoot(() => {
    api = useChatDrawerSessions({
      ports,
      drawerOpen,
      viewedSessionId: 's-untitled',
      onViewedSessionRemoved: () => {},
    })
    return null
  }, {})
  t.after(() => unmount(root))
  await settle(root)

  // (a) 无标题「新对话」（title = ''）：同帧连续调用 setRenameDraft + commitRename（模拟中文输入法选词后同帧点完成）
  const untitledSummary = api.sessions.find((s) => s.id === 's-untitled')
  api.openRename(untitledSummary)
  await settle(root)
  assert.equal(api.renaming?.id, 's-untitled')
  assert.equal(api.renameDraft, '')

  api.setRenameDraft('  第一章：深海回响  ')
  // 同帧并发触发两次 commitRename（如确认按钮 + onBlur），幂等保护必须只写库 1 次
  await Promise.all([api.commitRename(), api.commitRename()])
  await settle(root)
  assert.equal(api.renaming, null)
  assert.equal(renameCalls.length, 1)
  assert.deepEqual(renameCalls[0], ['s-untitled', '第一章：深海回响'])
  assert.equal(api.sessions.find((s) => s.id === 's-untitled')?.title, '第一章：深海回响')

  // (b) onSubmitEditing 直接传入 nativeEvent.text（overrideDraft）时无需等待受控状态回流即可落库
  const namedSummary = api.sessions.find((s) => s.id === 's-named')
  api.openRename(namedSummary)
  await settle(root)
  await api.commitRename('  角色设定集  ')
  await settle(root)
  assert.equal(api.renaming, null)
  assert.deepEqual(renameCalls[1], ['s-named', '角色设定集'])
  assert.equal(api.sessions.find((s) => s.id === 's-named')?.title, '角色设定集')

  // (c) 未修改或纯空白时直接收起编辑框，不触发冗余写库
  const updatedNamed = api.sessions.find((s) => s.id === 's-named')
  api.openRename(updatedNamed)
  await settle(root)
  api.setRenameDraft('   ')
  await api.commitRename()
  await settle(root)
  assert.equal(api.renaming, null)
  assert.equal(renameCalls.length, 2)

  // (d) 输入新名字后未按键盘回车，直接点遮罩关闭侧边栏或切换会话（drawerOpen -> false）：自动保存草稿不丢字
  api.openRename(api.sessions.find((s) => s.id === 's-named'))
  await settle(root)
  api.setRenameDraft('  第二章：珊瑚迷宫  ')
  drawerOpen = false
  markDirty()
  await settle(root)
  await new Promise((resolve) => setTimeout(resolve, 20))
  await settle(root)
  assert.equal(api.renaming, null)
  assert.equal(renameCalls.length, 3)
  assert.deepEqual(renameCalls[2], ['s-named', '第二章：珊瑚迷宫'])
  assert.equal(api.sessions.find((s) => s.id === 's-named')?.title, '第二章：珊瑚迷宫')

  // (e) 重新打开侧边栏，正在重命名会话 A 时直接点击会话 B 的「重命名」，A 的未提交修改自动落库
  drawerOpen = true
  markDirty()
  await settle(root)
  api.openRename(api.sessions.find((s) => s.id === 's-untitled'))
  await settle(root)
  api.setRenameDraft('第一章：深海回响（修订版）')
  api.openRename(api.sessions.find((s) => s.id === 's-named'))
  await settle(root)
  await new Promise((resolve) => setTimeout(resolve, 20))
  await settle(root)
  assert.equal(api.renaming?.id, 's-named')
  assert.equal(renameCalls.length, 4)
  assert.deepEqual(renameCalls[3], ['s-untitled', '第一章：深海回响（修订版）'])

  // (f) 用户按返回键/Escape 显式调用 cancelRename 后再关闭抽屉，不会误提交已放弃的草稿
  api.setRenameDraft('不该保存的草稿')
  api.cancelRename()
  drawerOpen = false
  markDirty()
  await settle(root)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(renameCalls.length, 4)
})

test('2. DrawerSessionRow 在常态 / 重命名态 / 多选态之间切换时 Hook 调用序列恒定，且双主题具备行内确认按钮与 Modal 失焦防护', () => {
  for (const relPath of [
    'apps/mobile/src/presentation/chat/ChatDrawer.tsx',
    'apps/mobile/src/presentation/chat/ChatDrawerClassic.tsx',
  ]) {
    const src = readFileSync(path.join(ROOT, relPath), 'utf8')
    const startIdx = src.indexOf('function DrawerSessionRow(')
    assert.ok(startIdx >= 0, `${relPath} 必须包含 DrawerSessionRow`)
    const endIdx = src.indexOf('const DrawerHistoryDragRegion', startIdx)
    assert.ok(endIdx > startIdx)
    const rowBody = src.slice(startIdx, endIdx)

    const firstEarlyReturn = rowBody.indexOf('\n  if (props.renaming) {')
    assert.ok(firstEarlyReturn > 0, `${relPath} 应存在 if (props.renaming) 分支`)
    const afterEarlyReturn = rowBody.slice(firstEarlyReturn)

    // 确认 if (props.renaming) 之后没有任何 React Hook 调用（排除 useNativeDriver 属性名）
    const hookMatches = [...afterEarlyReturn.matchAll(/\b(use[A-Z][A-Za-z0-9_]*)\s*\(/g)].map((m) => m[1])
    assert.deepEqual(
      hookMatches,
      [],
      `${relPath} 的 DrawerSessionRow 在 if (props.renaming) 提前返回之后严禁调用任何 Hook，实际发现: ${hookMatches.join(', ')}`,
    )

    assert.match(rowBody, /placeholder=\{props\.title\}/, `${relPath} 无标题会话重命名应展示当前显示标题占位提示`)
    assert.match(rowBody, /onSubmitEditing=\{\(event\)\s*=>/, `${relPath} 应读取 onSubmitEditing 事件文本防输入法丢字`)
    assert.match(rowBody, /testID=\{RENAME_CONFIRM_ID\}/, `${relPath} 应提供行内显式确认勾号按钮`)
    assert.match(rowBody, /RENAME_MODAL_BLUR_GUARD_MS/, `${relPath} 应具备 Modal 关闭焦点切换瞬态失焦保护`)
    assert.match(src, /const RENAME_MODAL_BLUR_GUARD_MS = 450\b/, `${relPath} 瞬态失焦保护窗口应覆盖国产 ROM 450ms 动画`)
    assert.match(src, /flushActiveRename/, `${relPath} 点击侧栏空白区/标题头或其他操作前应自动收起并提交在途改名`)
    assert.match(src, /extraData=\{listExtraData\}/, `${relPath} SectionList 必须绑定 extraData 确保行重绘`)
  }
})

test('3. 全仓 presentation 与 ui-native 组件源码零「提前返回后调 Hook」与零「JSX 属性内联调 Hook」违规', () => {
  const collectTsx = (dir, acc = []) => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === 'dist') continue
      const full = path.join(dir, entry)
      const st = statSync(full)
      if (st.isDirectory()) collectTsx(full, acc)
      else if (entry.endsWith('.tsx')) acc.push(full)
    }
    return acc
  }

  const tsxFiles = [
    ...collectTsx(path.join(ROOT, 'apps/mobile/src')),
    ...collectTsx(path.join(ROOT, 'apps/mobile/app')),
    ...collectTsx(path.join(ROOT, 'packages/ui-native/src')),
  ]
  assert.ok(tsxFiles.length > 50)

  const stripCommentsAndStrings = (text) => {
    const out = []
    let i = 0
    while (i < text.length) {
      const c = text[i]
      if (c === '/' && text[i + 1] === '/') {
        while (i < text.length && text[i] !== '\n') i += 1
      } else if (c === '/' && text[i + 1] === '*') {
        i += 2
        while (i + 1 < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
          if (text[i] === '\n') out.push('\n')
          i += 1
        }
        i += 2
      } else if (c === "'" || c === '"' || c === '`') {
        const q = c
        out.push(' ')
        i += 1
        while (i < text.length && text[i] !== q) {
          if (text[i] === '\\') {
            i += 1
            if (i < text.length && text[i] === '\n') out.push('\n')
          } else if (text[i] === '\n') {
            out.push('\n')
          }
          i += 1
        }
        i += 1
      } else {
        out.push(c)
        i += 1
      }
    }
    return out.join('')
  }

  const violations = []
  for (const fullPath of tsxFiles) {
    const rel = path.relative(ROOT, fullPath)
    const raw = readFileSync(fullPath, 'utf8')
    const code = stripCommentsAndStrings(raw)
    const lines = code.split('\n')

    // 检查 JSX 属性内联 Hook（如 options={useMemo(...)}）
    lines.forEach((line, idx) => {
      const trimmed = line.trim()
      if (/^(?:const|let|var|return|export)\b/.test(trimmed)) return
      const inlineMatch = line.match(/=\s*\{\s*(use[A-Z][A-Za-z0-9_]*)\s*(?:<[^>]+>)?\s*\(/)
      if (inlineMatch) {
        violations.push(`${rel}:${idx + 1} JSX 内联调用 ${inlineMatch[1]}()`)
      }
    })

    // 检查同一函数体内提前 return 之后调用 Hook
    const stack = []
    let ln = 1
    let prevSig = ''
    const tokenRe = /\n|\{|\}|=>|\bfunction\b|\breturn\b|\b(use[A-Z][A-Za-z0-9_]*)\s*(?:<[^>{};]+>)?\s*\(/g
    for (const tok of code.matchAll(tokenRe)) {
      const s = tok[0]
      if (s === '\n') {
        ln += 1
        continue
      }
      if (s === '=>' || s === 'function') {
        prevSig = s
        continue
      }
      if (s === '{') {
        const origLine = (lines[ln - 1] ?? '').trim()
        const isFn =
          prevSig === '=>' ||
          /\bfunction\b[^{]*\{$/.test(origLine) ||
          (/\)\s*(?::\s*[^{=]+)?\{$/.test(origLine) && !/^(?:if|for|while|switch|catch)\b/.test(origLine))
        stack.push({ openLine: ln, isFn, earlyReturnLine: null })
        prevSig = ''
        continue
      }
      if (s === '}') {
        stack.pop()
        prevSig = ''
        continue
      }
      if (s === 'return') {
        for (let k = stack.length - 1; k >= 0; k -= 1) {
          if (stack[k].isFn) {
            if (k < stack.length - 1 || /\bif\s*\(/.test(lines[ln - 1] ?? '')) {
              if (stack[k].earlyReturnLine === null) stack[k].earlyReturnLine = ln
            }
            break
          }
        }
        prevSig = ''
        continue
      }
      const hookName = tok[1]
      if (hookName && hookName !== 'useNativeDriver') {
        for (let k = stack.length - 1; k >= 0; k -= 1) {
          if (stack[k].isFn) {
            if (stack[k].earlyReturnLine !== null && stack[k].earlyReturnLine < ln) {
              violations.push(
                `${rel}:${ln} 在第 ${stack[k].earlyReturnLine} 行提前 return 后调用了 ${hookName}()`,
              )
            }
            break
          }
        }
        prevSig = ''
      }
    }
  }

  assert.deepEqual(violations, [], `发现 Rules-of-Hooks 违规:\n${violations.join('\n')}`)
})

test('4. renameSession 与 createScopedSessionStore 生产链路走 loadSessionMeta O(1) 单行校验，零消息树反序列化', async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(async () => {
    await driver.close()
  })
  await applySqliteSchema(driver)
  const rawMobileStore = createMobileSessionStore(driver)

  let loadSessionCalls = 0
  let loadSessionMetaCalls = 0
  const instrumentedMobileStore = {
    ...rawMobileStore,
    loadSession: async (id) => {
      loadSessionCalls += 1
      return rawMobileStore.loadSession(id)
    },
    loadSessionMeta: async (id) => {
      loadSessionMetaCalls += 1
      return rawMobileStore.loadSessionMeta(id)
    },
  }

  // 包上生产环境的 createScopedSessionStore，确认 loadSessionMeta 不会被包装层丢失
  const scopedStore = createScopedSessionStore({
    store: instrumentedMobileStore,
    readScopeId: () => 'device-local',
    ownership: {
      claim: async () => {},
      ownerOf: async () => 'device-local',
      ownersOf: async () => new Map(),
    },
  })
  assert.equal(typeof scopedStore.loadSessionMeta, 'function', 'createScopedSessionStore 必须透传 loadSessionMeta')

  const baseNow = 1_765_000_000_000
  await scopedStore.saveSession({
    id: 's-long-novel',
    title: '旧卷名',
    createdAt: baseNow,
    updatedAt: baseNow + 5000,
    rootMessageId: 'm1',
    messages: [
      { id: 'm1', role: 'user', content: '开启长篇剧情', createdAt: baseNow, parentId: null, selectedChildId: 'm2', files: [] },
      { id: 'm2', role: 'assistant', content: '正文内容', createdAt: baseNow + 1000, parentId: 'm1', status: 'done', blocks: [{ type: 'text', text: '正文内容' }] },
    ],
  })

  loadSessionCalls = 0
  loadSessionMetaCalls = 0

  const okRes = await renameSession({ store: scopedStore }, 's-long-novel', '  第一卷：苍穹篇  ')
  assert.deepEqual(okRes, { ok: true, value: { id: 's-long-novel', title: '第一卷：苍穹篇' } })
  assert.equal(loadSessionMetaCalls, 1, 'renameSession 应走 loadSessionMeta 单行存在性校验')
  assert.equal(loadSessionCalls, 0, 'renameSession 严禁触发全量 loadSession 反序列化整棵消息树')

  const updatedMeta = await scopedStore.loadSessionMeta('s-long-novel')
  assert.equal(updatedMeta?.title, '第一卷：苍穹篇')

  // 不存在的会话仍精准拒绝并返回 session-not-found（不造孤儿行）
  const missingRes = await renameSession({ store: scopedStore }, 's-non-existent', '幽灵标题')
  assert.equal(missingRes.ok, false)
  assert.equal(missingRes.error.code, 'session-not-found')
  assert.equal(loadSessionCalls, 0)

  // 未实现 loadSessionMeta 的旧式仓储仍平滑回退 loadSession
  let legacyLoadCalls = 0
  const legacyStore = {
    loadSessionSummaries: async () => [],
    loadSession: async (id) => {
      legacyLoadCalls += 1
      return id === 'legacy-1'
        ? { id: 'legacy-1', title: '旧标题', createdAt: 1, updatedAt: 1, rootMessageId: null, messages: [] }
        : undefined
    },
    saveSession: async () => {},
    renameSession: async () => {},
    deleteSession: async () => {},
  }
  const legacyRes = await renameSession({ store: legacyStore }, 'legacy-1', '新标题')
  assert.equal(legacyRes.ok, true)
  assert.equal(legacyLoadCalls, 1)
})
