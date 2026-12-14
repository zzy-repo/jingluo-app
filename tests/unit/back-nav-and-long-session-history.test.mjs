// [layer: unit | dependency: Node SQLite + React DOM/hooks]
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
installTsResolve()

const { dismissModalStack, parentSettingsPage } = await loadTsModule(
  'apps/mobile/src/presentation/settings/settingsNavigation.ts',
)
const { getVisibleMessages } = await loadTsModule('src/services/chat/pureMessages.ts')
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { mobileChatCopyZh, mobileChatCopyEn } = await loadTsModule('src/i18n/fragments/mobile-chat-copy.ts')

test('Plan A: dismissModalStack pops enclosing modal group without wiping root sessionId', () => {
  const calls = []
  const router = {
    canGoBack: () => true,
    back: () => calls.push('router.back'),
    replace: (href) => calls.push(`router.replace:${href}`),
  }

  // Case 1: Nested modal route (e.g. /wallet inside (main) stack over /?sessionId=abc)
  const parentNav = {
    canGoBack: () => true,
    goBack: () => calls.push('parent.goBack'),
  }
  const childNav = {
    canGoBack: () => true,
    goBack: () => calls.push('child.goBack'),
    getParent: () => parentNav,
  }
  dismissModalStack(childNav, router)
  assert.deepEqual(calls, ['parent.goBack'])

  // Case 2: Parent cannot go back, child can go back
  calls.length = 0
  dismissModalStack(
    {
      canGoBack: () => true,
      goBack: () => calls.push('child.goBack'),
      getParent: () => ({ canGoBack: () => false, goBack: () => calls.push('parent.goBack') }),
    },
    router,
  )
  assert.deepEqual(calls, ['child.goBack'])

  // Case 3: Neither navigator can go back, router can go back
  calls.length = 0
  dismissModalStack({ canGoBack: () => false, getParent: () => undefined }, router)
  assert.deepEqual(calls, ['router.back'])

  // Case 4: Cold deep-link with no back stack falls back to replace('/')
  calls.length = 0
  dismissModalStack(null, {
    canGoBack: () => false,
    back: () => calls.push('router.back'),
    replace: (href) => calls.push(`router.replace:${href}`),
  })
  assert.deepEqual(calls, ['router.replace:/'])

  assert.equal(parentSettingsPage('account'), 'home')
  assert.equal(parentSettingsPage('profile'), 'account')
  assert.equal(parentSettingsPage('auth'), 'account')
})

test('Plan A: SettingsPageFrame / settings / SettingsDialogShell back & dismiss source contracts', () => {
  const frameSrc = readFileSync(path.join(ROOT, 'apps/mobile/src/presentation/settings/SettingsPageFrame.tsx'), 'utf8')
  const settingsSrc = readFileSync(path.join(ROOT, 'apps/mobile/app/(main)/settings.tsx'), 'utf8')
  const shellSrc = readFileSync(path.join(ROOT, 'packages/ui-native/src/settings/SettingsDialogShell.tsx'), 'utf8')

  assert.doesNotMatch(frameSrc, /dismissTo\(['"]\/['"]\)/, 'SettingsPageFrame.onClose 严禁使用会清空 sessionId 的 dismissTo("/")')
  assert.match(frameSrc, /dismissModalStack\(navigation,\s*router\)/, 'SettingsPageFrame.onClose 必须通过 dismissModalStack 保留底层会话')
  assert.match(frameSrc, /!isDomHost\(\)[\s\S]{0,80}backNavigation\.subscribe\(onBack\)/, '原生端独立路由根页必须接管物理/手势返回逐级回到完整上一页')
  assert.match(settingsSrc, /dismissModalStack\(navigation,\s*router\)/, 'settings.tsx close 必须通过 dismissModalStack 保留底层会话')
  assert.match(
    shellSrc,
    /const canPullNonScrollingBody =\s*fitContentRef\.current && !contentOverflowsRef\.current && uncompensatedKeyboardInsetRef\.current <= 0/,
    '全高设置/钱包子页（如历史消费）正文区在内容未溢出时严禁触发整栈下拉关闭',
  )
})

test('Plan B: getVisibleMessages heals dangling rootMessageId and cyclic selectedChildId while preserving explicit stops', () => {
  // 1. Dangling rootMessageId falls back to root node (parentId === null)
  const danglingRootSession = {
    id: 'long-dangling-root',
    title: '长会话',
    createdAt: 1,
    updatedAt: 2,
    rootMessageId: 'deleted-root',
    messages: [
      { id: 'm1', role: 'user', content: 'q1', files: [], createdAt: 1, parentId: null, selectedChildId: 'm2' },
      { id: 'm2', role: 'assistant', status: 'done', createdAt: 2, parentId: 'm1', selectedChildId: 'm3', blocks: [{ type: 'text', text: 'a1' }] },
      { id: 'm3', role: 'user', content: 'q2', files: [], createdAt: 3, parentId: 'm2', selectedChildId: 'm1' }, // cycle back to m1
      { id: 'm4', role: 'assistant', status: 'done', createdAt: 4, parentId: 'm3', blocks: [{ type: 'text', text: 'a2' }] },
    ],
  }
  assert.deepEqual(
    getVisibleMessages(danglingRootSession).map((m) => m.id),
    ['m1', 'm2', 'm3', 'm4'],
  )

  // 2. Explicit stopping point (selectedChildId: undefined) is still respected (official ZIP contract)
  const stoppedSession = {
    id: 'official-stop',
    title: '归档',
    createdAt: 1,
    updatedAt: 2,
    rootMessageId: 'm1',
    messages: [
      { id: 'm1', role: 'user', content: 'q1', files: [], createdAt: 1, parentId: null, selectedChildId: 'm2' },
      { id: 'm2', role: 'assistant', status: 'done', createdAt: 2, parentId: 'm1', selectedChildId: undefined, blocks: [{ type: 'text', text: 'a1' }] },
      { id: 'm3', role: 'user', content: 'q2', files: [], createdAt: 3, parentId: 'm2', blocks: [] },
    ],
  }
  assert.deepEqual(
    getVisibleMessages(stoppedSession).map((m) => m.id),
    ['m1', 'm2'],
  )
})

test('Plan B: loadRecentHistoryPage falls back to full tree healing across page 1 and page 2 when mid-chain selected_child_id drifted', async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await applySqliteSchema(driver)
  const repo = createSqliteSessionRepository(driver)

  const total = 90
  const messages = Array.from({ length: total }, (_, index) => ({
    id: `m${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    createdAt: index + 1,
    parentId: index === 0 ? null : `m${index - 1}`,
    ...(index === total - 1 ? {} : { selectedChildId: `m${index + 1}` }),
    ...(index % 2 === 0
      ? { content: `提问 ${index}`, files: [] }
      : { status: 'done', blocks: [{ type: 'text', text: `回答 ${index}` }] }),
  }))

  await repo.saveSession({
    id: 'long-chat',
    title: '90 条长会话',
    createdAt: 1,
    updatedAt: 100,
    rootMessageId: 'm0',
    messages,
  })

  // Corrupt selected_child_id on m35 (in page 2) to a dangling id so fast CTE backward walk fails on page 2
  const m35Key = `long-chat\u001fm35`
  const m35Row = await (await driver.prepare('SELECT payload FROM messages WHERE message_key = ?')).get([m35Key])
  const m35Payload = { ...JSON.parse(m35Row.payload), selectedChildId: 'missing-child' }
  await (
    await driver.prepare('UPDATE messages SET selected_child_id = ?, payload = ? WHERE message_key = ?')
  ).run(['missing-child', JSON.stringify(m35Payload), m35Key])

  // Page 1 (m50..m89) uses fast CTE and succeeds
  const page1 = await repo.loadRecentHistoryPage('long-chat', 40)
  assert.ok(page1)
  assert.equal(page1.messages.length, 40)
  assert.equal(page1.messages[0].id, 'm50')
  assert.equal(page1.messages.at(-1).id, 'm89')
  assert.ok(page1.beforeMessageId)

  // Page 2 (m10..m49) hits corrupted m35 during fast CTE, falls back to full tree healing with cursor[1]='m50'
  const page2 = await repo.loadRecentHistoryPage('long-chat', 40, page1.beforeMessageId)
  assert.ok(page2, '第 2 页遇到历史指针漂移时应回落全树自愈，而不是返回 undefined 锁死上滑翻页')
  assert.equal(page2.messages.length, 40)
  assert.equal(page2.messages[0].id, 'm10')
  assert.equal(page2.messages.at(-1).id, 'm49')
  assert.ok(page2.beforeMessageId)

  // Page 3 (m0..m9) completes the entire 90-message history
  const page3 = await repo.loadRecentHistoryPage('long-chat', 40, page2.beforeMessageId)
  assert.ok(page3)
  assert.deepEqual(
    page3.messages.map((m) => m.id),
    ['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9'],
  )
  assert.equal(page3.beforeMessageId, null)
})

test('Plan B: ChatWorkbench & ChatWorkbenchClassic provide loadOlderHistory header, retry/count copy, and correct fallbackVisible index', () => {
  for (const key of [
    'mobileChat.workbench.label.loadOlderMessages',
    'mobileChat.workbench.label.loadOlderMessagesRemaining',
    'mobileChat.workbench.label.loadingOlderMessages',
    'mobileChat.workbench.label.loadOlderMessagesRetry',
  ]) {
    assert.ok(typeof mobileChatCopyZh[key] === 'string' && mobileChatCopyZh[key].length > 0, `missing zh key ${key}`)
    assert.ok(typeof mobileChatCopyEn[key] === 'string' && mobileChatCopyEn[key].length > 0, `missing en key ${key}`)
  }

  for (const relPath of [
    'apps/mobile/src/presentation/chat/ChatWorkbench.tsx',
    'apps/mobile/src/presentation/chat/ChatWorkbenchClassic.tsx',
  ]) {
    const src = readFileSync(path.join(ROOT, relPath), 'utf8')
    assert.match(src, /ListHeaderComponent=/, `${relPath} 必须渲染顶部加载更早消息提示`)
    assert.match(src, /testId\('chat',\s*'loadOlderHistory'\)/, `${relPath} 必须暴露 loadOlderHistory 可点击入口`)
    assert.match(src, /visibleMessages\.length <= 4 \|\|\s*\n\s*info\.index >= visibleMessages\.length - 2/, `${relPath} fallbackVisible 必须按 visibleMessages.length 计算`)
    assert.match(src, /onStartReachedThreshold=\{0\.25\}/, `${relPath} 上滑预加载阈值应提升至 0.25`)
  }
})
