// [layer: unit | 依赖: 无（纯 ViewModel + 源码静态扫描，不装 RN、不启设备） | 耗时: <5s]
// W8-18：RN 共享组件库与核心屏幕 ViewModel（03-architecture §2.1 / 11-platform-chat §6.1 §7.2）
//
// 覆盖四类东西：
//   1. ChatScreen / SettingsScreen 的 ViewModel 状态转换
//      （流式合并、停止、失败、晚到事件、上滑锚点、组合态守门、恢复预览）；
//   2. testID 规范：全表唯一 + 形状合规 + 源码里不许内联字面量（静态扫描，含负向对照）；
//   3. 组件零 DOM + 组件与 ViewModel 的「无时钟、无随机」纯性守卫（静态扫描，含负向对照）；
//   4. 任务书点名的负向对照：**声称「已备份」但清单未校验 → 必须渲染成「未保护」，不许绿**。
//      并且附一条"变异体"断言：把守门去掉后同一份输入会变绿 —— 证明这条断言真的有区分力。
//
// Issue #199（用户裁决）：原第 1 类里的 **DataProtectionScreen ViewModel（F15）** 整段随
// 「聊天记录与备份」整屏页一起删除（`presentation/data-protection/dataProtectionViewModel.ts` 已不存在，
// 基准 `92b87a24` 没有这一页），本文件原来的 F 段（9 条）随之移除。
//
// 每条负向对照都用「故意违规的合成样本」喂给**被测的扫描器/判定函数**，而不是靠注释承诺。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/w8-18-rn-presentation-vm.test.mjs
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()

const chat = await loadTsModule('apps/mobile/src/presentation/chat/chatViewModel.ts')
const settings = await loadTsModule('apps/mobile/src/presentation/settings/settingsViewModel.ts')
const testIDsModule = await loadTsModule('packages/ui-native/src/testIDs.ts')
const guards = await loadTsModule('packages/ui-native/src/guards.ts')
const tokensModule = await loadTsModule('packages/ui-native/src/theme/tokens.ts')

const { TEST_IDS, TEST_ID_PATTERN, collectTestIds, itemTestId, testId } = testIDsModule
const { scanTestIdSources, scanInteractiveTestIds, scanForbiddenDomApis, blankCommentsAndStrings } = guards
const { pickTokens, normalizeScheme } = tokensModule

const UI_NATIVE_SRC = 'packages/ui-native/src'
const PRESENTATION_SRC = 'apps/mobile/src/presentation'

/** 递归收集源码（.ts/.tsx），返回 {file(仓库相对), source} */
const walkSources = (relativeDir) => {
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const childRel = `${dir}/${entry.name}`
      if (entry.isDirectory()) walk(childRel)
      else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
        out.push({ file: childRel, source: readFileSync(path.join(ROOT, childRel), 'utf8') })
      }
    }
  }
  walk(relativeDir)
  return out
}

const uiNativeSources = walkSources(UI_NATIVE_SRC)
const presentationSources = walkSources(PRESENTATION_SRC)
const allSources = [...uiNativeSources, ...presentationSources]

// ───────────────────────────── A. tokens / theme ─────────────────────────────

test('tokens：纯数据、冻结、深色与浅色不同、null 系统外观回落浅色', () => {
  const light = pickTokens('light')
  const dark = pickTokens('dark')
  assert.notEqual(light, dark)
  assert.equal(light.scheme, 'light')
  assert.equal(dark.scheme, 'dark')
  assert.notEqual(light.color.bg, dark.color.bg, '深浅色底色必须不同，否则接错方案看不出来')
  assert.ok(Object.isFrozen(light), 'token 必须冻结：误改要抛错，而不是静默漂移')
  assert.ok(Object.isFrozen(light.color), '嵌套对象也要冻结，否则"只改颜色"这一步会绕过外层冻结')
  assert.equal(normalizeScheme(null), 'light', '系统返回 null 时按浅色，不许崩')
  assert.equal(normalizeScheme(undefined), 'light')
  assert.equal(normalizeScheme('dark'), 'dark')
  assert.ok(light.control.minTouchTarget >= 44, '触控目标下界不得小于 44')
  for (const key of ['xxs', 'xs', 'sm', 'md', 'lg', 'xl', 'xxl']) {
    assert.equal(typeof light.space[key], 'number')
    assert.ok(light.space[key] > 0, `space.${key} 必须为正数`)
  }
  // 同一入参返回同一对象：组件每次渲染都拿新对象会导致 style 比较永远不相等
  assert.equal(pickTokens('light'), pickTokens('light'))
})

// ───────────────────────────── B. testID 规范 ─────────────────────────────

test('testID：全表唯一且形状合规', () => {
  const { ids, findings } = collectTestIds(TEST_IDS)
  assert.deepEqual(findings, [], `testID 全表有问题：${JSON.stringify(findings)}`)
  assert.ok(ids.length >= 30, `testID 数量过少（${ids.length}），说明表没被读全`)
  assert.equal(new Set(ids).size, ids.length, 'testID 必须全局唯一')
  for (const id of ids) assert.match(id, TEST_ID_PATTERN)
  // 派生 ID 也是唯一性的一部分：同一个业务主键派生两次必须得到同一个串
  assert.equal(itemTestId('chat', 'bubble', 'm-42'), itemTestId('chat', 'bubble', 'm-42'))
  assert.equal(itemTestId('chat', 'bubble', 'm 42'), itemTestId('chat', 'bubble', 'm-42'), '非法字符要归一')
  assert.throws(() => testId('Chat', 'bubble'), /testID 形状非法/, '大写 area 必须被拒绝')
  assert.throws(() => itemTestId('chat', 'bubble', ''), /主键为空/)
})

test('testID：负向对照 —— 重复与形状非法都必须被 collectTestIds 抓到', () => {
  const duplicated = collectTestIds({ a: { x: 'w8.a.x' }, b: { y: 'w8.a.x' } })
  assert.equal(duplicated.findings.filter((f) => f.kind === 'duplicate').length, 1, '重复 ID 必须报出')
  const malformed = collectTestIds({ a: { x: 'chat.bubble' }, b: { y: 'w8.Chat.bubble' }, c: { z: 'w8.chat.bub_ble' } })
  assert.equal(malformed.findings.filter((f) => f.kind === 'malformed').length, 3, '三处形状非法必须全部报出')
})

test('testID：真实源码里没有内联字面量，且扫描器确实看到了大量 testID', () => {
  const findings = scanTestIdSources(allSources)
  assert.deepEqual(findings, [], `禁止 testID 内联字面量：${JSON.stringify(findings, null, 2)}`)
  const attrCount = allSources.reduce((sum, { source }) => sum + (source.match(/testID/g) ?? []).length, 0)
  assert.ok(attrCount >= 30, `源码里只数到 ${attrCount} 处 testID —— 太少，先确认扫描范围没漏`)
})

test('testID：负向对照 —— 内联字面量 / 模板字面量 / 交互组件缺 testID 都必须被抓到', () => {
  const inline = scanTestIdSources([{ file: 'X.tsx', source: '<Pressable testID="w8.bad.one" />' }])
  assert.equal(inline.length, 1)
  assert.equal(inline[0].kind, 'testid-inline-literal')
  const templated = scanTestIdSources([{ file: 'Y.tsx', source: '<View testID={`w8.bad.${id}`} />' }])
  assert.equal(templated.length, 1, '模板字面量同样禁止（必须走 itemTestId）')
  const derived = scanTestIdSources([{ file: 'Z.tsx', source: 'testID={itemTestId("chat", "bubble", id)}' }])
  assert.deepEqual(derived, [], '合规写法不得误报')
  const missing = scanInteractiveTestIds([{ file: 'W.tsx', source: '<Pressable onPress={go}><Text /></Pressable>' }])
  assert.equal(missing.length, 1)
  assert.equal(missing[0].kind, 'testid-missing')
})

// ───────────────────────────── C. 零 DOM / 纯性守卫 ─────────────────────────────

test('组件零 DOM：真实组件源码里没有 document/window/localStorage/HTML 标签', () => {
  // #187：组件零DOM不等于平台适配器零DOM。显式*Adapter文件由check:ui-layers守住调用边界；
  // 普通组件/控制器仍全部扫描，不能把宿主实现必须使用的DOM API误当组件泄漏。
  const componentSources = allSources.filter(({ file }) => !/Adapter\.tsx?$/.test(file))
  const findings = scanForbiddenDomApis(componentSources)
  assert.deepEqual(findings, [], `组件里出现了 DOM API：${JSON.stringify(findings, null, 2)}`)
  const tsxFiles = uiNativeSources.filter(({ file }) => file.endsWith('.tsx'))
  assert.ok(tsxFiles.length >= 10, `组件数偏少（${tsxFiles.length}）`)
  for (const { file, source } of tsxFiles) {
    // react-native-svg 也是 RN 原生渲染（FileIcon 用它画图标）；react-native-web 不在此列，由 rn-web-shim 规则另行拦截
    assert.match(source, /from 'react-native(?:-svg)?'/, `${file} 必须是 RN 组件（import react-native 或 react-native-svg）`)
    assert.match(source, /from 'react-native(?:-svg)?'/, `${file} 必须使用原生组件或react-native-svg（DOM调用另有完整扫描，不强迫纯SVG图标导入未使用的RN符号）`)
  }
})

test('组件零 DOM：负向对照 —— DOM 调用必须被扫出，且注释/文案里的同名词不算违规', () => {
  const bad = scanForbiddenDomApis([
    { file: 'A.tsx', source: "const el = document.getElementById('x')\nconst w = window.innerWidth\nlocalStorage.setItem('k','v')" },
    { file: 'B.tsx', source: '<div className="x">hi</div>' },
    { file: 'C.tsx', source: 'const html = { dangerouslySetInnerHTML: { __html: v } }' },
  ])
  assert.equal(bad.filter((f) => f.kind === 'dom-api').length, 6, `应扫出 6 条：${JSON.stringify(bad)}`)
  const benign = scanForbiddenDomApis([
    { file: 'D.tsx', source: '// 这里不许用 document/window\nconst label = "window document localStorage" /* 文案 */' },
  ])
  assert.deepEqual(benign, [], '注释与字符串里的词不得误判')
  assert.deepEqual(scanForbiddenDomApis([{ file: 'Data.ts', source: 'const count = inspection.document.sessions.length' }]), [], '业务对象document字段不是浏览器全局')
  assert.ok(scanForbiddenDomApis([{ file: 'Controller.ts', source: "document.createElement('a')" }]).length > 0, '普通控制器不得直接调用全局document')
})

test('组件零 DOM：按来源判断 —— RN 自己的同名 API 放行，真 DOM 写法仍然报红', () => {
  // 放行：四种 RN / 业务里的同名写法（这四种正是仓库里真实出现过的误报）
  const allowed = scanForbiddenDomApis([
    { file: 'Ok1.ts', source: 'const n = inspection.document.sessions.length' },
    { file: 'Ok2.tsx', source: "import { BackHandler } from 'react-native'\nconst s = BackHandler.addEventListener('hardwareBackPress', () => true)" },
    { file: 'Ok3.ts', source: "import { Keyboard, type KeyboardEvent } from 'react-native'\nexport const f = (e: Pick<KeyboardEvent, 'endCoordinates'>) => e.endCoordinates" },
    { file: 'Ok4.ts', source: "import { Keyboard } from 'react-native'\nKeyboard.addEventListener('keyboardDidShow', () => {})" },
  ])
  assert.deepEqual(allowed, [], `RN 同名 API 与业务字段不得误报：${JSON.stringify(allowed)}`)

  // 仍然必须报红：真 DOM 写法（每个样本一个文件，便于逐条对号）
  const namesOf = (file, source) =>
    scanForbiddenDomApis([{ file, source }]).map((finding) => finding.detail.split(':')[0]).sort()
  assert.deepEqual(namesOf('Bad1.ts', 'const d = document.body'), ['document'], '全局 document 必须报')
  assert.deepEqual(
    namesOf('Bad2.ts', "window.addEventListener('resize', f)"),
    ['addEventListener', 'window'],
    'window.addEventListener 必须报',
  )
  assert.deepEqual(
    namesOf('Bad3.ts', "const el = node\nel.addEventListener('click', f)"),
    ['addEventListener'],
    '接收者不是 RN 订阅 API 时必须报',
  )
  assert.deepEqual(namesOf('Bad4.ts', 'const f = (e: KeyboardEvent) => e.key'), ['dom-event-type'], '没从 react-native 导入的 KeyboardEvent 就是 DOM 类型，必须报')
  assert.deepEqual(
    namesOf('Bad5.ts', "import { Keyboard } from 'react-native'\nconst f = (e: KeyboardEvent) => e.key"),
    ['dom-event-type'],
    '只导入了 Keyboard、没导入 KeyboardEvent：KeyboardEvent 仍是 DOM 类型，必须报',
  )
  assert.deepEqual(namesOf('Bad6.ts', 'const t = window.document.title'), ['window'], 'window.document 经由 window 命中')
  assert.deepEqual(
    namesOf('Bad7.tsx', "import { View } from 'react-native-web'"),
    ['rn-web-shim'],
    'react-native-web 仍被拦截（组件判据只放行 react-native / react-native-svg）',
  )
})

test('ViewModel 纯性：不许出现 Date / 定时器 / 随机（时间由事件携带 nowMs）', () => {
  // 本地的纯性扫描器（守住"喂进去的时间是唯一时间源"这条）
  const scanPurity = (sources) => {
    const rules = [
      ['Date', /\bDate\b/],
      ['Date.now', /\bDate\s*\.\s*now\b/],
      ['setTimeout', /\bsetTimeout\b/],
      ['setInterval', /\bsetInterval\b/],
      ['Math.random', /\bMath\s*\.\s*random\b/],
      ['performance', /\bperformance\s*\.\s*now\b/],
    ]
    const findings = []
    for (const { file, source } of sources) {
      const code = blankCommentsAndStrings(source)
      for (const [name, pattern] of rules) if (pattern.test(code)) findings.push({ file, name })
    }
    return findings
  }
  const vmSources = presentationSources.filter(({ file }) => file.endsWith('ViewModel.ts'))
  assert.ok(vmSources.length >= 4, `VM 文件太少（${vmSources.length}）`)
  assert.deepEqual(scanPurity(vmSources), [], 'ViewModel 里出现了时钟或随机源')
  // 负向对照：故意违规的样本必须被抓到
  const caught = scanPurity([{ file: 'Bad.ts', source: 'const at = Date.now()\nsetTimeout(fn, 30)\nconst r = Math.random()' }])
  assert.deepEqual(
    caught.map((f) => f.name).sort(),
    ['Date', 'Date.now', 'Math.random', 'setTimeout'],
    '纯性扫描器本身必须有效（否则上面那条"零违规"毫无意义）',
  )
})

test('react-native 只在未安装时用 stub：装了真 RN 就必须删掉本地声明', () => {
  // W11-05 订正探针：真 RN 是 pnpm 按 importer 装在 `apps/mobile/node_modules`（apps/mobile 的
  // 依赖矩阵才是版本真源），根 node_modules 里没有 —— 只探根目录会永远回答"没装"，
  // 于是 W11-05 删掉桩之后这条会红在错误的方向上（"未安装就必须有桩"）。两个位置都探。
  const rnInstalled = ['node_modules', 'apps/mobile/node_modules'].some((dir) =>
    existsSync(path.join(ROOT, dir, 'react-native/package.json')),
  )
  const stubPath = path.join(ROOT, `${UI_NATIVE_SRC}/types/react-native.d.ts`)
  if (rnInstalled) {
    assert.equal(existsSync(stubPath), false, 'node_modules 里已有 react-native：必须删除 src/types/react-native.d.ts 并改用官方类型')
  } else {
    assert.equal(existsSync(stubPath), true, '未安装 RN 时必须存在最小声明，否则 tsc 会整片红')
    const stub = readFileSync(stubPath, 'utf8')
    assert.match(stub, /declare module 'react-native'/)
    assert.match(stub, /NOT_RUN/, 'stub 必须写明真机未验证（不许把声明写成"已验证"）')
  }
})

// ───────────────────────────── D. Chat ViewModel ─────────────────────────────

const submitEvent = (overrides = {}) => ({
  type: 'submit',
  nowMs: 1000,
  requestId: 'req-1',
  userMessageId: 'm-user',
  assistantMessageId: 'm-assistant',
  text: '你好',
  ...overrides,
})

const deltaEvent = (overrides = {}) => ({
  type: 'delta',
  nowMs: 1000,
  requestId: 'req-1',
  messageId: 'm-assistant',
  epoch: 1,
  text: 'a',
  ...overrides,
})

test('流式合并：30ms 之前不提交、之后一次提交，且窗口常量落在 [30, 60]', () => {
  assert.ok(chat.STREAM_FLUSH_MIN_MS >= 30)
  assert.ok(chat.STREAM_FLUSH_MAX_MS <= 60)
  assert.ok(chat.STREAM_FLUSH_MIN_MS < chat.STREAM_FLUSH_MAX_MS)

  let state = chat.reduceChat(chat.createChatState(), submitEvent())
  assert.equal(state.activeRequestId, 'req-1')
  assert.equal(state.messages.at(-1).status, 'pending')

  state = chat.reduceChat(state, deltaEvent({ nowMs: 1000, text: '你' }))
  state = chat.reduceChat(state, deltaEvent({ nowMs: 1010, text: '好' }))
  state = chat.reduceChat(state, deltaEvent({ nowMs: 1020, text: '呀' }))
  assert.equal(state.messages.at(-1).text, '', '增量先入 buffer，不许每 token 直接改文本')
  assert.equal(state.messages.at(-1).status, 'streaming')

  state = chat.reduceChat(state, { type: 'tick', nowMs: 1029 })
  assert.equal(state.messages.at(-1).text, '', '29ms 未满一个合并窗口，不许提交')

  state = chat.reduceChat(state, { type: 'tick', nowMs: 1030 })
  assert.equal(state.messages.at(-1).text, '你好呀', '满 30ms 一次提交全部增量')
  assert.equal(state.metrics.flushes, 1, '三次增量只允许产生一次渲染刷新')

  // 第二轮：新增量重新起算窗口
  state = chat.reduceChat(state, deltaEvent({ nowMs: 1100, text: '！' }))
  state = chat.reduceChat(state, { type: 'tick', nowMs: 1129 })
  assert.equal(state.messages.at(-1).text, '你好呀')
  state = chat.reduceChat(state, { type: 'tick', nowMs: 1130 })
  assert.equal(state.messages.at(-1).text, '你好呀！')
  assert.equal(state.metrics.flushes, 2)
})

test('流式合并：终态必须把残留增量立刻刷出（最终片段不许丢字）', () => {
  let state = chat.reduceChat(chat.createChatState(), submitEvent())
  state = chat.reduceChat(state, deltaEvent({ nowMs: 1000, text: '第一段' }))
  state = chat.reduceChat(state, { type: 'finish', nowMs: 1005, requestId: 'req-1', messageId: 'm-assistant', epoch: 1, stopReason: 'end' })
  assert.equal(state.messages.at(-1).text, '第一段', 'finish 前未到合并窗口，也必须提交')
  assert.equal(state.messages.at(-1).status, 'done')
  assert.equal(state.activeRequestId, null)
  assert.equal(state.stream, null)
})

test('停止：保住已收到的内容、落 stopped 终态、之后的事件一律丢弃', () => {
  let state = chat.reduceChat(chat.createChatState(), submitEvent())
  state = chat.reduceChat(state, deltaEvent({ nowMs: 1000, text: '已经收到的' }))
  state = chat.reduceChat(state, { type: 'stop', nowMs: 1006, requestId: 'req-1' })
  const assistant = state.messages.at(-1)
  assert.equal(assistant.status, 'stopped')
  assert.equal(assistant.stopReason, 'user')
  assert.equal(assistant.text, '已经收到的', '停止不等于丢内容')
  assert.equal(state.activeRequestId, null)
  assert.equal(state.error, null, '用户停止不是错误态')

  const before = state.messages.at(-1).text
  state = chat.reduceChat(state, deltaEvent({ nowMs: 1100, text: '晚到的尾巴' }))
  assert.equal(state.messages.at(-1).text, before, '终态后不许再变回 streaming')
  assert.equal(state.metrics.ignoredEvents, 1)
})

test('失败：保留已收到文本、给出错误码与可重试标记，且不回退成 streaming', () => {
  let state = chat.reduceChat(chat.createChatState(), submitEvent())
  state = chat.reduceChat(state, deltaEvent({ nowMs: 1000, text: '半句话' }))
  state = chat.reduceChat(state, {
    type: 'fail',
    nowMs: 1002,
    requestId: 'req-1',
    messageId: 'm-assistant',
    epoch: 1,
    error: { code: 'CHAT_STREAM_BROKEN', retryable: true, message: '连接中断' },
  })
  const assistant = state.messages.at(-1)
  assert.equal(assistant.status, 'error')
  assert.equal(assistant.stopReason, 'CHAT_STREAM_BROKEN')
  assert.equal(assistant.text, '半句话', '失败也要保住已收到的内容')
  assert.equal(state.error.retryable, true)
  assert.equal(state.activeRequestId, null)

  const after = chat.reduceChat(state, deltaEvent({ nowMs: 1003, text: 'x' }))
  assert.equal(after.messages.at(-1).status, 'error')
  assert.equal(after.metrics.ignoredEvents, 1)
})

test('晚到 / 串台事件：requestId、epoch、messageId 三重校验，全都不许污染当前回复', () => {
  let state = chat.reduceChat(chat.createChatState(), submitEvent())
  state = chat.reduceChat(state, deltaEvent({ nowMs: 1000, text: 'A' }))

  const staleEpoch = chat.reduceChat(state, deltaEvent({ nowMs: 1001, epoch: 0, text: '旧世代' }))
  assert.equal(staleEpoch.metrics.ignoredEvents, 1)
  const otherRequest = chat.reduceChat(state, deltaEvent({ nowMs: 1001, requestId: 'req-0', text: '别的请求' }))
  assert.equal(otherRequest.metrics.ignoredEvents, 1)
  const otherMessage = chat.reduceChat(state, deltaEvent({ nowMs: 1001, messageId: 'm-user', text: '错行' }))
  assert.equal(otherMessage.metrics.ignoredEvents, 1)

  assert.equal(state.messages.at(-1).text, '')
  assert.equal(state.messages.at(-1).id, 'm-assistant')
})

test('上滑锚点：新内容不许把视野拽回底部；回到底部入口只在离开底部时出现', () => {
  let state = chat.reduceChat(chat.createChatState(), submitEvent())
  state = chat.reduceChat(state, { type: 'scroll', offsetY: 400, contentHeight: 1000, viewportHeight: 600, nowMs: 1000 })
  assert.equal(state.viewport.pinnedToBottom, true, '距底 0px，属于跟随底部')
  assert.equal(chat.selectScrollView(state).showJumpToBottom, false)

  state = chat.reduceChat(state, { type: 'scroll', offsetY: 100, contentHeight: 1000, viewportHeight: 600, nowMs: 1100 })
  assert.equal(state.viewport.pinnedToBottom, false)
  assert.deepEqual(chat.selectScrollView(state), { pinnedToBottom: false, showJumpToBottom: true })

  // 新内容到达并提交：锚点不许自己回到 true
  state = chat.reduceChat(state, deltaEvent({ nowMs: 1200, text: '新内容' }))
  state = chat.reduceChat(state, { type: 'tick', nowMs: 1230 })
  assert.equal(state.viewport.pinnedToBottom, false, '用户没动，pinnedToBottom 不许被新消息改写')
  assert.equal(chat.selectScrollView(state).showJumpToBottom, true)

  state = chat.reduceChat(state, { type: 'jumpToBottom', nowMs: 1300 })
  assert.equal(state.viewport.pinnedToBottom, true)
  assert.equal(state.viewport.offsetY, 400, '回到底部应把 offset 顶到 contentHeight - viewportHeight')

  // 阈值内的抖动不算离开底部（否则手指一抖就弹按钮）
  state = chat.reduceChat(state, { type: 'scroll', offsetY: 380, contentHeight: 1000, viewportHeight: 600, nowMs: 1400 })
  assert.equal(state.viewport.pinnedToBottom, true)
})

test('中文输入法组合态不误发送（负向对照：同样内容、非组合态时确实会发出）', () => {
  let state = chat.reduceChat(chat.createChatState(), { type: 'draftChange', text: 'nihao', composing: true })
  assert.equal(chat.selectComposerView(state).canSend, false)
  assert.equal(chat.selectComposerView(state).blockedReason, 'ime-composing')

  const blocked = chat.reduceChat(state, submitEvent({ text: 'nihao' }))
  assert.equal(blocked.composer.blockedReason, 'ime-composing', '组合态按发送必须被拒并说明原因')
  assert.equal(blocked.messages.length, 0, '组合态不许产生任何消息（半截拼音不能发出去）')
  assert.equal(blocked.composer.lastSubmitAtMs, null)
  assert.equal(blocked.activeRequestId, null)

  // 对照：组合态结束后同一份输入真的会发出 —— 证明上面的断言不是"永远不发"
  const committed = chat.reduceChat(
    chat.reduceChat(state, { type: 'draftChange', text: '你好', composing: false }),
    submitEvent({ text: '你好' }),
  )
  assert.equal(committed.messages.length, 2)
  assert.equal(committed.messages[0].text, '你好')
  assert.equal(committed.activeRequestId, 'req-1')
  assert.equal(committed.epoch, 1)
})

test('composer：空内容与正在生成时给不同阻断原因', () => {
  const empty = chat.selectComposerView(chat.createChatState())
  assert.equal(empty.blockedReason, 'empty')
  const streaming = chat.selectComposerView(chat.reduceChat(chat.createChatState(), submitEvent()))
  assert.equal(streaming.blockedReason, 'streaming')
  assert.equal(streaming.streaming, true)
  const ready = chat.selectComposerView(
    chat.reduceChat(chat.createChatState(), { type: 'draftChange', text: '在的', composing: false }),
  )
  assert.equal(ready.canSend, true)
  assert.equal(ready.blockedReason, null)
})

test('恢复预览：预览阶段不动消息；确认 + 结果后才换血并推进世代', () => {
  let state = chat.reduceChat(chat.createChatState(), submitEvent())
  state = chat.reduceChat(state, deltaEvent({ nowMs: 1000, text: '旧会话内容' }))
  const before = state.messages

  const preview = { sessionId: 's-1', messageCount: 3, bytesApprox: 4096, checkpointAtMs: 900, truncated: false }
  state = chat.reduceChat(state, { type: 'restorePreview', preview })
  assert.equal(state.restore.phase, 'confirming')
  assert.equal(state.messages, before, '预览阶段一行都不许动（引用相等即可证明）')
  assert.deepEqual(chat.selectRestoreView(state).preview, preview)

  state = chat.reduceChat(state, { type: 'restoreConfirm', acknowledgeTruncation: false })
  assert.equal(state.restore.phase, 'applying')
  assert.equal(state.messages, before, '确认后、结果回来之前也不许动')

  const restored = [{ id: 'r-1', role: 'user', text: '恢复出来的', status: 'done', stopReason: null }]
  state = chat.reduceChat(state, { type: 'restoreResult', messages: restored })
  assert.equal(state.restore.phase, 'applied')
  assert.deepEqual(state.messages, restored)
  assert.equal(state.epoch, 2, '恢复成功要推进世代，旧请求的晚到事件自动作废')

  // 负向对照：截断快照没有显式确认时，必须停在预览阶段
  const truncated = { sessionId: 's-2', messageCount: 9, bytesApprox: 8192, checkpointAtMs: 800, truncated: true }
  let guardState = chat.reduceChat(chat.createChatState(), { type: 'restorePreview', preview: truncated })
  guardState = chat.reduceChat(guardState, { type: 'restoreConfirm', acknowledgeTruncation: false })
  assert.equal(guardState.restore.phase, 'confirming', '截断快照不许被静默恢复')
  assert.equal(guardState.restore.blockedReason, 'truncated-needs-ack')
  assert.equal(chat.selectRestoreView(guardState).needsTruncationAck, true)
  const acked = chat.reduceChat(guardState, { type: 'restoreConfirm', acknowledgeTruncation: true })
  assert.equal(acked.restore.phase, 'applying', '显式承认后才允许继续')
})

test('消息视图：只有终态异常才挂 statusLabel，正常完成不挂噪声', () => {
  let state = chat.reduceChat(chat.createChatState(), submitEvent())
  state = chat.reduceChat(state, { type: 'finish', nowMs: 1001, requestId: 'req-1', messageId: 'm-assistant', epoch: 1, stopReason: 'end' })
  const items = chat.selectMessageItems(state)
  assert.equal(items.length, 2)
  assert.equal(items[0].statusLabel, null)
  assert.equal(items[1].statusLabel, null, 'done 不该有"已完成"这种噪声标签')
  assert.equal(items[1].status, 'done')
})

// ───────────────────────────── G. 设置 ViewModel ─────────────────────────────

// #96：「流式刷新节奏 30–60ms」这条设置管道已整条删除（基准没有这个控件，界面上也没有入口），
// 所以这里那条「夹取 + 留痕」的用例一并删除。聊天侧真正的流式合并节奏仍是
// `chatViewModel.STREAM_FLUSH_MIN_MS`（30ms 定值），属活代码，另有用例覆盖。

test('设置：主题循环、数据保护跳转意图只产生一次、重置回默认', () => {
  let state = settings.createSettingsState()
  state = settings.reduceSettings(state, { type: 'setTheme', theme: 'dark' })
  assert.equal(settings.selectSettingsScreen(state).rows[0].valueKey, 'settings.theme.dark')

  state = settings.reduceSettings(state, { type: 'openDataProtection' })
  assert.equal(state.navigationIntent, 'dataProtection')
  state = settings.reduceSettings(state, { type: 'navigationHandled' })
  assert.equal(state.navigationIntent, null, '意图被消费后必须清空，否则会重复跳转')

  state = settings.reduceSettings(state, { type: 'reset' })
  assert.equal(state.theme, 'system')
})
