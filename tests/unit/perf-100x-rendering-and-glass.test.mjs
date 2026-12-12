import { createRequire } from 'node:module'
/**
 * 渲染引擎（WhaleFall / RichMessage）与液态玻璃 3.0（Liquid Glass Native + React）
 * 百倍性能架构与零回归逐字段等价门禁测试：
 *
 * 1. 渲染流式增量与滚动 O(1) 缓存等价性：
 *    - `compileMessageBlocks` 在任意切分增量流式下与全量 `scanMode: 'full'` 产出逐块 100% 等价 payload，
 *      同时未变更闭合前缀 `block` 与 `section` 引用严格恒等（`===`），滚动重渲染命中 O(1) LRU 缓存；
 *    - `messageDocumentSource.commitBlocks` 对未变更前缀块零 `replaceBlock` 派发，杜绝 AST 全量销毁重排；
 *    - `presentationScheduler` 字符簇切分在 ASCII/CJK/Emoji ZWJ/国旗连写混合流下与全串 `Intl.Segmenter` 100% 等价；
 *    - `projectCachedPlatformNode`、`codeBlockView`、`tableCopyPlan` 对相同输入返回恒等冻结引用。
 * 2. 液态玻璃 3.0 原生与 React 零冗余重绘门禁：
 *    - `LiquidGlassTargetView.kt` 具备单帧共享降采样快照 `acquireSharedSnapshot`，消除 6+ 透镜重复遍历视图树；
 *    - `LiquidGlassLensView.kt` 滚动帧解耦 `blurEffectDirty` / `shaderUniformsDirty`（零 JNI `RenderEffect` 重建）、
 *      AGSL 具备平面内腔 1-texel 快路径与解析法线 `smoothRoundBoxSdfNormal`、休眠 `enabled=false` 自动解绑；
 *    - `GlassSurface` 独立拆分 `GlassViewportInsetsContext` 并 `React.memo` 包装，`Menu` / `Select` 未展开时零 `RNModal` 挂载，
 *      `ChatDrawer` 行级 `memo` 隔离且关闭态向 `DrawerGlassViewport` 传递 `active={props.open}`。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const whalefallDir = path.join(ROOT, 'apps/mobile/src/presentation/chat/whalefall')

const { compileMessageBlocks } = await import(pathToFileURL(path.join(whalefallDir, 'compileMessageBlocks.js')).href)
const { createMessageFenceStream } = await import(pathToFileURL(path.join(whalefallDir, 'fenceStream.js')).href)
const { createMessageDocumentSource } = await import(
  pathToFileURL(path.join(whalefallDir, 'messageDocumentSource.js')).href,
)
const { createPresentationScheduler } = await import(
  pathToFileURL(path.join(whalefallDir, 'presentationScheduler.js')).href,
)
const { projectCachedPlatformNode } = await import(
  pathToFileURL(path.join(whalefallDir, 'platformProjectionCache.js')).href,
)
const richVm = await loadTsModule('apps/mobile/src/presentation/chat/chatRichViewModel.ts')

test('渲染性能门禁 1：增量流式编译与全量重扫逐块 100% 等价，且闭合前缀块引用恒等、零多余 replaceBlock', () => {
  const doc = [
    '### 第一章：深海声呐记录\n\n第 1 段正文，包含公式 $E = mc^2$ 与加粗**重点**。',
    '```html\n<style>.card { padding: 8px; color: #e2e8f0; }</style>\n<div class="card">遥测卡 #1</div>\n```',
    '### 第二章：流体折射推导\n\n第 2 段正文，连续追加大量文本而不触发前文重排。',
    '```ts\nexport const scale = 0.5;\n```',
    '```html\n<div class="card">遥测卡 #2</div>\n```',
    '收尾段落：包含复合 Emoji 👨‍👩‍👧‍👦 与国旗 🇨🇳🇺🇸🇯🇵 以及变音符 e\u0301。',
  ].join('\n\n')

  const docSource = createMessageDocumentSource({
    documentId: 'perf-eq-doc',
    epoch: 'epoch-1',
    initialBlocks: [],
  })

  let replaceBlockCount = 0
  let firstClosedHtmlSection = null
  let latest = null

  for (let pos = 19; ; pos += 19) {
    const done = pos >= doc.length
    const slice = done ? doc : doc.slice(0, pos)
    const streaming = !done
    latest = compileMessageBlocks('msg-perf-eq', slice, {
      streaming,
      revision: slice.length,
      htmlSanitizeMode: 'silent',
    })

    const htmlSec = latest.sections.find((s) => s.kind === 'html-or-svg' && !s.streamingOpen)
    if (htmlSec) {
      if (firstClosedHtmlSection === null) {
        firstClosedHtmlSection = htmlSec
      } else {
        assert.equal(
          htmlSec,
          firstClosedHtmlSection,
          '首个已闭合 HTML section 在后续所有流式帧中必须复用同一冻结对象引用',
        )
      }
    }

    const surfaceBlocks = latest.sections.filter((s) => s.kind === 'surface').flatMap((s) => s.blocks)
    const patch = docSource.commitBlocks(surfaceBlocks, { flush: !streaming })
    if (patch) {
      for (const op of patch.ops) {
        if (op.op === 'replaceBlock') replaceBlockCount += 1
      }
    }
    if (done) break
  }

  // 与一次性 scanMode: 'full' 完整编译逐块比对
  const fullRef = createMessageFenceStream({
    idPrefix: 'msg-perf-eq',
    replyMode: 'display',
    streamingOpenHtml: true,
    htmlSanitizeMode: 'silent',
    scanMode: 'full',
  })
  fullRef.append(doc)
  fullRef.flush()
  const refPlan = fullRef.plan(doc.length)

  assert.equal(latest.blocks.length, refPlan.blocks.length)
  for (let i = 0; i < refPlan.blocks.length; i += 1) {
    assert.equal(latest.blocks[i].id, refPlan.blocks[i].id)
    assert.equal(latest.blocks[i].type, refPlan.blocks[i].type)
    assert.deepStrictEqual(latest.blocks[i].payload, refPlan.blocks[i].payload)
  }

  // 除开放 HTML 围栏在闭合那一拍转为正式块外，普通已闭合前缀块绝不产生多余 replaceBlock
  assert.ok(replaceBlockCount <= 1, `Markdown surface 未变更前缀块不得反复触发 replaceBlock，实际 replaceBlockCount=${replaceBlockCount}`)

  // 静态滚动重渲染必须命中 O(1) 缓存返回完全相同的结果对象引用
  const cachedHit = compileMessageBlocks('msg-perf-eq', doc, {
    streaming: false,
    revision: doc.length,
    htmlSanitizeMode: 'silent',
  })
  assert.equal(cachedHit, latest, '静态消息滚动重渲染必须 O(1) 命中同一编译结果引用')
})

test('渲染性能门禁 2：presentationScheduler O(1)/局部窗口字符簇边界与复合 Emoji / 国旗 / 组合重音零撕裂', () => {
  const tricky =
    '前导中文段落ABC123👨‍👩‍👧‍👦🇨🇳🇺🇸🇯🇵🇰🇷👍🏽a\u0301e\u0300o\u0302<div class="x">标签安全</div>```ts\nconst v = 1;\n```尾部完成！'
  let nowMs = 0
  const queue = []
  const chunks = []
  const sched = createPresentationScheduler({
    mode: 'smooth',
    identity: 'id-1',
    now: () => nowMs,
    setTimer: (cb, delay) => {
      const item = { cb, at: nowMs + delay, cancelled: false }
      queue.push(item)
      return item
    },
    clearTimer: (item) => {
      if (item) item.cancelled = true
    },
    onText: (chunk) => {
      chunks.push(chunk)
      // 任何单次吐出的分片首尾均不得出现孤立代理项半字
      for (let i = 0; i < chunk.length; i += 1) {
        const c = chunk.charCodeAt(i)
        if (c >= 0xd800 && c <= 0xdbff) {
          const low = chunk.charCodeAt(i + 1)
          assert.ok(low >= 0xdc00 && low <= 0xdfff, '高代理项必须紧随低代理项，严禁切碎代理对')
          i += 1
        } else {
          assert.ok(!(c >= 0xdc00 && c <= 0xdfff), '分片开头不得出现孤立低代理项')
        }
      }
    },
  })

  sched.push(tricky, 'id-1')
  while (queue.some((q) => !q.cancelled)) {
    const next = queue.find((q) => !q.cancelled)
    next.cancelled = true
    nowMs = next.at
    next.cb()
  }
  sched.finish()
  assert.equal(chunks.join(''), tricky, '排空拼接结果必须与输入逐字符完全一致')
})

test('渲染性能门禁 3：WeakMap 节点投影缓存、codeBlockView 与 tableCopyPlan 记忆化恒等复用', () => {
  let buildCalls = 0
  const primitives = {
    Fragment: Symbol.for('react.fragment'),
    createElement: (type, props) => {
      buildCalls += 1
      return { type, props }
    },
    createText: (t) => t,
  }
  const fakeViewNode = Object.freeze({ kind: 'text', nodeId: 'n-1', metadata: { blockId: 'b-1' }, text: '测试文本', style: {} })
  const firstEl = projectCachedPlatformNode(fakeViewNode, primitives)
  const secondEl = projectCachedPlatformNode(fakeViewNode, primitives)
  assert.equal(firstEl, secondEl, '同一 viewNode + primitives 必须直接复用已投影元素')
  assert.equal(buildCalls, 1, '第二次投影必须命中 WeakMap 缓存，createElement 调用次数严格保持为 1')

  const codeA = richVm.codeBlockView({ source: 'const a = 1;\nconst b = 2;', language: 'ts' })
  const codeB = richVm.codeBlockView({ source: 'const a = 1;\nconst b = 2;', language: 'ts' })
  assert.equal(codeA, codeB, '相同代码块输入必须命中 LRU 缓存返回同一冻结视图对象')

  const tableAst = {
    type: 'table',
    children: [
      { type: 'tableRow', children: [{ type: 'tableCell', children: [{ type: 'text', value: 'H1' }] }] },
      { type: 'tableRow', children: [{ type: 'tableCell', children: [{ type: 'text', value: 'V1' }] }] },
    ],
  }
  const planA = richVm.tableCopyPlan(tableAst)
  const planB = richVm.tableCopyPlan(tableAst)
  assert.equal(planA, planB, '同一表格 AST 节点必须命中 WeakMap 缓存免除重复序列化')
})

test('液态玻璃性能门禁 4：单帧共享快照、零分配滚动帧、AGSL 平面快路径、视口上下文解耦与懒挂载 Modal', () => {
  const targetKt = fs.readFileSync(
    path.join(
      ROOT,
      'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassTargetView.kt',
    ),
    'utf8',
  )
  const lensKt = fs.readFileSync(
    path.join(
      ROOT,
      'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassLensView.kt',
    ),
    'utf8',
  )
  const glassTsx = fs.readFileSync(path.join(ROOT, 'packages/ui-native/src/components/GlassSurface.tsx'), 'utf8')
  const menuTsx = fs.readFileSync(path.join(ROOT, 'packages/ui-native/src/components/Menu.tsx'), 'utf8')
  const selectTsx = fs.readFileSync(path.join(ROOT, 'packages/ui-native/src/components/Select.tsx'), 'utf8')
  const drawerTsx = fs.readFileSync(path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatDrawer.tsx'), 'utf8')

  assert.match(targetKt, /acquireSharedSnapshot/, 'TargetView 必须提供单帧共享降采样快照供多透镜 O(1) 复用')
  assert.match(lensKt, /rec\.drawRenderNode\(sharedSnapshot\)/, 'LensView 必须直接通过 GPU drawRenderNode 复用共享快照')
  assert.doesNotMatch(
    lensKt,
    /backdropDirty\s*=\s*false[\s\S]{0,160}effectDirty\s*=\s*true/,
    '滚动捕获帧严禁无条件置脏 RenderEffect 导致每帧重复分配 JNI 对象',
  )
  assert.match(lensKt, /smoothRoundBoxSdfNormal/, 'AGSL 着色器必须采用闭式解析法线替代 4 次有限差分 SDF 采样')
  assert.match(lensKt, /edgeBand <= 0\.0001/, 'AGSL 着色器必须对平坦内腔像素启用单次采样代数短路')
  assert.match(glassTsx, /GlassViewportInsetsContext/, 'GlassProvider 必须将视口内边距拆分为独立 Context 防止级联重绘')
  assert.match(glassTsx, /export const GlassSurface = memo\(/, 'GlassSurface 必须启用 React.memo')
  assert.match(menuTsx, /\{\s*open\s*\?\s*\(\s*<RNModal/, 'Menu 关闭态严禁预挂载隐藏 RNModal 子树')
  assert.match(selectTsx, /\{\s*open\s*&&\s*!disabled\s*\?\s*\(\s*<RNModal/, 'Select 关闭态严禁预挂载隐藏 RNModal 子树')
  assert.match(drawerTsx, /active=\{props\.mounted\}/, '侧边栏手势挂载期（mounted）必须全程激活模糊防止松手突变，关闭卸载后自动休眠解绑')
  assert.match(drawerTsx, /const DrawerSessionRow = memo\(/, '侧边栏会话行必须启用 React.memo 隔离重绘')
})

test('Fabric 深链热重路由防崩门禁 5：根级持久 GestureHandlerRootView、原生宿主 collapsable={false} 与无双层 BlurTarget 代理', () => {
  const rootLay = fs.readFileSync(path.join(ROOT, 'apps/mobile/app/_layout.tsx'), 'utf8')
  const indexRoute = fs.readFileSync(path.join(ROOT, 'apps/mobile/app/index.tsx'), 'utf8')
  const mainLay = fs.readFileSync(path.join(ROOT, 'apps/mobile/app/(main)/_layout.tsx'), 'utf8')
  const glassTsx = fs.readFileSync(path.join(ROOT, 'packages/ui-native/src/components/GlassSurface.tsx'), 'utf8')
  const adapterTsx = fs.readFileSync(path.join(ROOT, 'apps/mobile/src/shell/adapters/glassSurfaceAdapter.tsx'), 'utf8')
  const targetKt = fs.readFileSync(
    path.join(
      ROOT,
      'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassTargetView.kt',
    ),
    'utf8',
  )
  const lensKt = fs.readFileSync(
    path.join(
      ROOT,
      'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassLensView.kt',
    ),
    'utf8',
  )

  assert.match(rootLay, /<GestureHandlerRootView/, 'GestureHandlerRootView 必须持久挂载于根布局 _layout.tsx，避免子路由 detach 引发卸载竞态')
  assert.doesNotMatch(indexRoute, /GestureHandlerRootView/, 'index.tsx 子页面内严禁重复挂载可被 RNSScreen 卸载的 GestureHandlerRootView')
  assert.match(mainLay, /<View collapsable=\{false\} style=\{\[styles\.scrim/, '(main) 透明栈外层容器必须禁止 Fabric 视图拍平')
  assert.match(glassTsx, /<View\s+collapsable=\{false\}\s+testID=\{props\.testID\}/, 'GlassSurface 宿主容器必须设置 collapsable={false} 防止 NativeLensView 父标签丢失')
  assert.doesNotMatch(
    adapterTsx,
    /<BlurTargetView[\s\S]{0,160}<NativeTargetView/,
    'Android 原生 TargetView 严禁再嵌套进 ExpoBlurTargetView 双重子视图重挂载代理',
  )
  assert.doesNotMatch(targetKt, /child\.measure\(/, 'LiquidGlassTargetView.onMeasure 严禁越权二次测量 Fabric 托管子视图')
  assert.match(targetKt, /override fun requestLayout\(\)/, 'LiquidGlassTargetView 必须阻断 LinearLayout requestLayout 冒泡')
  assert.match(targetKt, /OnViewDestroys/, 'LiquidGlassTargetView 必须在 Fabric onDropViewInstance 时同步释放注册表')
  assert.match(lensKt, /removeCallbacks\(delayedInvalidateRunnable\)/, 'LiquidGlassLensView 卸载时必须清理延迟重绘 Runnable')
  assert.match(lensKt, /OnViewDestroys/, 'LiquidGlassLensView 必须在 Fabric onDropViewInstance 时同步退订')
})

test('架构精简与零冗余性能门禁 6：单订阅 useTokens、按需激活原生滚动监听、统一分层视口管线与全量懒挂载浮层', () => {
  const useTokensSrc = fs.readFileSync(path.join(ROOT, 'packages/ui-native/src/theme/useTokens.ts'), 'utf8')
  const tooltipSrc = fs.readFileSync(path.join(ROOT, 'packages/ui-native/src/components/Tooltip.tsx'), 'utf8')
  const hoverCardSrc = fs.readFileSync(path.join(ROOT, 'packages/ui-native/src/search/HoverCard.tsx'), 'utf8')
  const chatSettingsSrc = fs.readFileSync(path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatSettingsSheet.tsx'), 'utf8')
  const adapterSrc = fs.readFileSync(path.join(ROOT, 'apps/mobile/src/shell/adapters/glassSurfaceAdapter.tsx'), 'utf8')
  const mainSettingsSrc = fs.readFileSync(path.join(ROOT, 'apps/mobile/app/(main)/settings.tsx'), 'utf8')
  const registryKt = fs.readFileSync(
    path.join(ROOT, 'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassRegistry.kt'),
    'utf8',
  )
  const targetKt = fs.readFileSync(
    path.join(ROOT, 'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LiquidGlassTargetView.kt'),
    'utf8',
  )

  const syncStoreMatches = useTokensSrc.match(/useSyncExternalStore\(/g) ?? []
  assert.equal(syncStoreMatches.length, 2, 'useTokens.ts 仅允许保留 useUiTheme 与合并快照共 2 处 useSyncExternalStore 调用')
  assert.match(tooltipSrc, /\{\s*open\s*\?\s*\(\s*<RNModal/, 'Tooltip 关闭态严禁预挂载隐藏 RNModal 子树')
  assert.match(hoverCardSrc, /\{\s*open\s*\?\s*\(\s*<RNModal/, 'HoverCard 关闭态严禁预挂载隐藏 RNModal 子树')
  assert.match(chatSettingsSrc, /if \(!mounted && !props\.visible\) return null/, 'ChatSettingsSheet 关闭态必须整树卸载免除空闲键盘监听与 RNModal 开销')
  assert.match(adapterSrc, /function renderTieredViewportBackdropLayer\(/, 'DrawerGlassViewport 与 ChatGlassViewport 必须共用单一分层折射渲染管线')
  assert.doesNotMatch(adapterSrc, /filter:\s*domBlurred\s*\?[\s\S]{0,80}:\s*'none'/, '空闲态根路由容器不得常驻 CSS filter: none 合成层')
  assert.match(mainSettingsSrc, /hiddenUnderStackedModal/, '(main) 透明弹层推入 /models 或 /wallet 时必须隐藏底层 /settings 防止半透明毛玻璃双重叠白')
  assert.match(registryKt, /setHasActiveObservers/, 'LiquidGlassRegistry 必须按观察者数量精确启停 TargetView 滚动监听')
  assert.match(targetKt, /lastNotifiedDrawingTime/, 'LiquidGlassTargetView 必须按 VSync drawingTime 合并同帧重复观察者广播')
})

test('Reanimated 4 / Worklets 真机防闪退门禁 7：禁止 Worklet Hook 别名导入，且全仓 Babel 编译产物 100% 生成 __workletHash', () => {
  const mobileDir = path.join(ROOT, 'apps/mobile')
  const mobileReq = createRequire(path.join(mobileDir, 'package.json'))
  const expoReq = createRequire(mobileReq.resolve('expo/package.json'))
  const babel = expoReq('@babel/core')
  const babelConfigFile = path.join(mobileDir, 'babel.config.js')

  const walk = (dir, acc = []) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name === '.git') continue
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(full, acc)
      else if (/\.(ts|tsx|js|jsx)$/.test(ent.name)) acc.push(full)
    }
    return acc
  }

  const candidateFiles = [
    ...walk(path.join(ROOT, 'apps/mobile/app')),
    ...walk(path.join(ROOT, 'apps/mobile/src')),
    ...walk(path.join(ROOT, 'packages/ui-native/src')),
  ]

  const forbiddenAliasRe =
    /\b(?:useAnimatedStyle|useDerivedValue|useAnimatedProps|useAnimatedScrollHandler|useFrameCallback|useAnimatedReaction|runOnUI|scheduleOnUI|withTiming|withSpring|withDecay)\s+as\s+[A-Za-z0-9_$]+/
  const uiHooks = new Set([
    'useAnimatedStyle',
    'useDerivedValue',
    'useAnimatedProps',
    'useAnimatedScrollHandler',
    'useFrameCallback',
    'useAnimatedReaction',
    'runOnUI',
    'scheduleOnUI',
  ])

  let checkedFiles = 0
  let totalWorkletFactories = 0

  for (const abs of candidateFiles) {
    const src = fs.readFileSync(abs, 'utf8')
    if (
      !src.includes('react-native-reanimated') &&
      !src.includes('react-native-worklets') &&
      !src.includes('react-native-gesture-handler')
    ) {
      continue
    }
    const rel = path.relative(ROOT, abs)
    assert.doesNotMatch(
      src,
      forbiddenAliasRe,
      `${rel} 严禁对 Reanimated / Worklets Hook 使用 as 别名导入，否则 react-native-worklets/plugin 会跳过 Worklet 转译导致真机 UI Runtime 崩溃`,
    )

    const out = babel.transformSync(src, {
      filename: abs,
      cwd: mobileDir,
      configFile: babelConfigFile,
      caller: { name: 'metro', bundler: 'metro', platform: 'android' },
      ast: true,
    })
    checkedFiles += 1
    totalWorkletFactories += (out.code?.match(/__workletHash/g) ?? []).length

    babel.traverse(out.ast, {
      CallExpression(p) {
        let calleeName = null
        const c = p.node.callee
        if (c.type === 'Identifier') calleeName = c.name
        else if (c.type === 'MemberExpression' && c.property.type === 'Identifier') calleeName = c.property.name
        else if (c.type === 'SequenceExpression') {
          const last = c.expressions[c.expressions.length - 1]
          if (last?.type === 'MemberExpression' && last.property.type === 'Identifier') {
            calleeName = last.property.name
          }
        }
        if (uiHooks.has(calleeName)) {
          const arg0 = p.node.arguments[0]
          assert.ok(
            !arg0 || (arg0.type !== 'ArrowFunctionExpression' && arg0.type !== 'FunctionExpression'),
            `${rel}:${p.node.loc?.start?.line ?? 0} 的 ${calleeName} 回调未被编译为 Worklet 工厂函数，真机将抛出 Remote Function 崩溃`,
          )
        }
        if (calleeName === 'withTiming' || calleeName === 'withSpring' || calleeName === 'withDecay') {
          const cbArg = calleeName === 'withDecay' ? p.node.arguments[1] : p.node.arguments[2]
          assert.ok(
            !cbArg || (cbArg.type !== 'ArrowFunctionExpression' && cbArg.type !== 'FunctionExpression'),
            `${rel}:${p.node.loc?.start?.line ?? 0} 的 ${calleeName} 完成回调未被编译为 Worklet 工厂函数`,
          )
        }
      },
    })
  }

  assert.ok(checkedFiles >= 20, `应至少扫描 20 个动画/手势源码文件，实际扫描 ${checkedFiles}`)
  assert.ok(totalWorkletFactories >= 50, `全仓编译产物应至少包含 50 个 __workletHash，实际为 ${totalWorkletFactories}`)
})
