// [layer: unit | 依赖: 无（纯静态扫描 + 一次 tsc 类型门禁；不启设备、不跑 RN 运行时） | 耗时: <20s]
// W11-05：`packages/ui-native` 去掉假类型桩，接真 React Native + FlashList + Reanimated。
//
// 本文件守四件事（每件都配负向对照：注入违规必须红、还原必须绿）：
//   1. **桩是真的没了**：`src/types/react-native.d.ts` 不再存在，全包也没有 `declare module 'react-native'`
//      这种本地环境声明 —— 有它就会**遮蔽**官方类型（tsc 优先用环境声明），类型检查退回空跑。
//   2. **零 DOM**：真 RN 类型在场之后，DOM 类型/Web 渲染器可以"编译得过"（根 tsconfig 带 DOM lib、
//      react-dom 在 node_modules 里解析得到），所以 `guards.ts` 的引用面规则必须真的挡住它们。
//   3. **列表是 FlashList**：`@shopify/flash-list` 出现在唯一实现点的 import 里，且全包没有退回 FlatList。
//   4. **类型门禁**：`tsc -p packages/ui-native/tsconfig.json --noEmit` exit 0（这份配置能解析到
//      apps/mobile/node_modules 里的真 RN / FlashList / Reanimated 类型）。
//
// 为什么把 tsc 放进用例而不是只写在 WP-BRIEF 的命令清单里：桩删掉以后，本包的类型检查从
// 「永远红（找不到模块）」变成「真的检查」——这一步没有断言守着，下次谁把 paths 删了就会
// 静默回到"一行都不检查"。用例跑不动就是红，不允许 skip。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w11-05-ui-native-real.test.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()

const guards = await loadTsModule('packages/ui-native/src/guards.ts')
const scrollLock = await loadTsModule('packages/ui-native/src/chat/scrollLock.ts')

const { scanForbiddenDomApis, scanListImplementation } = guards
const { isAnchoredToBottom, distanceFromBottom, readScrollMetrics, JUMP_TO_BOTTOM_THRESHOLD_PX } = scrollLock

const UI_NATIVE = 'packages/ui-native'
const SRC = `${UI_NATIVE}/src`
/** 真依赖装在这里（pnpm 按 importer 装；本仓库不 install、不建 workspace 链接） */
const MOBILE_MODULES = 'apps/mobile/node_modules'

/** 递归读 `packages/ui-native/src` 下的 .ts/.tsx（不读 .d.ts：本轮正是要它消失） */
const readComponentSources = () =>
  readdirSync(path.join(ROOT, SRC), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts'))
    .map((entry) => {
      const absolute = path.join(entry.parentPath, entry.name)
      return { file: path.relative(ROOT, absolute).split(path.sep).join('/'), source: readFileSync(absolute, 'utf8') }
    })

const componentSources = readComponentSources()
const sourceOf = (file) => componentSources.find((entry) => entry.file === file)?.source

// ───────────────────────── A. 假桩必须真的消失 ─────────────────────────

test('W11-05 假类型桩已删除：src 下没有 react-native.d.ts，也没有本地 declare module', () => {
  assert.ok(componentSources.length >= 15, `组件源码太少（${componentSources.length}），扫描集合本身可能错了`)
  assert.equal(existsSync(path.join(ROOT, SRC, 'types/react-native.d.ts')), false, '桩文件必须删除：它会遮蔽 RN 官方类型')
  const localDeclaration = componentSources.filter(({ source }) => /declare module ['"]react-native['"]/.test(source))
  assert.deepEqual(
    localDeclaration.map(({ file }) => file),
    [],
    '还有文件在本地声明 react-native 模块：真实类型一律来自 apps/mobile/node_modules',
  )
  // 负向对照：同一台扫描器对"桩里那种声明"必须报出来（否则上面那条是空断言）
  const caught = [{ file: 'Fake.d.ts', source: "declare module 'react-native' { export const View: never }" }].filter(
    ({ source }) => /declare module ['"]react-native['"]/.test(source),
  )
  assert.equal(caught.length, 1, '扫描器对本地 declare module 必须敏感')
})

// ───────────────────────── B. 零 DOM（含引用面） ─────────────────────────

test('零 DOM：真实组件零 document/window/localStorage，且引用面规则已覆盖真 RN 类型场景', () => {
  assert.deepEqual(scanForbiddenDomApis(componentSources), [], '组件里出现了 DOM API')
  // 调用点（A 组）：文档里最典型的搬 Web 写法
  const callSite = scanForbiddenDomApis([
    { file: 'Bad.tsx', source: "const el = document.createElement('div')\nconst w = window.innerWidth\nlocalStorage.setItem('k', 'v')" },
  ])
  assert.deepEqual(
    callSite.map((finding) => finding.detail.split(':')[0]),
    ['document', 'window', 'localStorage'],
    `A 组三条调用点必须全被扫出：${JSON.stringify(callSite)}`,
  )
  // 引用面（B 组）：真 RN 类型在场之后这几条"编译得过"，必须由守卫挡住。
  // 一条规则一个样本文件：扫描器每个文件对每条规则只报第一处命中，混在一个文件里就分不清谁命中谁。
  const referenceSurface = scanForbiddenDomApis([
    { file: 'Web1.tsx', source: "import { render } from 'react-dom/client'" },
    { file: 'Web2.tsx', source: "import { View } from 'react-native-web'" },
    { file: 'Web3.tsx', source: 'const host: HTMLElement | null = null' },
    { file: 'Web4.tsx', source: 'const onMove = (e: MouseEvent) => e.clientX' },
    { file: 'Web5.tsx', source: 'const root = document.body' },
    { file: 'Web6.tsx', source: 'const w: Window = window' },
  ])
  assert.deepEqual(
    referenceSurface.map((finding) => finding.detail.split(':')[0]).sort(),
    ['document', 'dom-event-type', 'dom-global-type', 'dom-global-type', 'rn-web-shim', 'web-renderer'],
    `B 组五条规则必须全命中：${JSON.stringify(referenceSurface)}`,
  )
  // #187：RN同名API必须按导入来源区分，不能把原生辅助功能订阅误报成DOM。
  assert.deepEqual(scanForbiddenDomApis([
    { file: 'Native.tsx', source: "import { AccessibilityInfo, type KeyboardEvent } from 'react-native'\nAccessibilityInfo.addEventListener('reduceMotionChanged', () => {})\nconst onShow = (event: KeyboardEvent) => event.endCoordinates.height" },
  ]), [])
  for (const source of [
    "import { AccessibilityInfo } from 'other-package'\nAccessibilityInfo.addEventListener('resize', () => {})",
    "const onKey = (event: KeyboardEvent) => event.key",
  ]) {
    assert.ok(scanForbiddenDomApis([{ file: 'StillDom.tsx', source }]).length > 0, '同名原生API修正不得放过真实DOM')
  }
  // 假红对照：注释与文案里提到这些词不算违规（否则真正的红线会被当成噪音关掉）
  assert.deepEqual(
    scanForbiddenDomApis([
      { file: 'Note.tsx', source: '// 这里不许用 document/window/HTMLElement\nconst label = "document window MouseEvent"' },
    ]),
    [],
    '注释与字符串里的同名词不得误判',
  )
})

// ───────────────────────── C. 列表必须是 FlashList ─────────────────────────

test('列表是 FlashList：@shopify/flash-list 出现在唯一实现点的 import 里，全包没有 FlatList', () => {
  const listFile = `${SRC}/components/List.tsx`
  const listSource = sourceOf(listFile)
  assert.ok(listSource !== undefined, `找不到列表实现点 ${listFile}`)
  assert.match(listSource, /from '@shopify\/flash-list'/, '列表实现点必须 import @shopify/flash-list')
  assert.match(listSource, /<FlashList\b/, '列表实现点必须渲染 <FlashList />')
  assert.deepEqual(scanListImplementation(componentSources), [], `列表实现违规：${JSON.stringify(scanListImplementation(componentSources), null, 2)}`)
  // 收口：FlashList 是唯一替换点，所以全包只有这一个文件认识列表实现
  const packages = componentSources.filter(({ source }) => /from '@shopify\/flash-list'/.test(source))
  assert.deepEqual(packages.map(({ file }) => file), [listFile], 'FlashList 只允许在 List.tsx 里被 import（上层不得认识列表实现）')
})

test('列表是 FlashList：负向对照 —— 塞回 FlatList/删掉 flash-list import 必须红', () => {
  const listSource = sourceOf(`${SRC}/components/List.tsx`)
  const reverted = listSource
    .replace("import { FlashList } from '@shopify/flash-list'", "import { FlatList } from 'react-native'")
    .replace(/<FlashList\b/g, '<FlatList')
  assert.notEqual(reverted, listSource, '对照样本必须真的改到了 import（否则这条负向对照无效）')
  const findings = scanListImplementation([{ file: `${SRC}/components/List.tsx`, source: reverted }])
  // flashlist-missing 会为「没 import」与「没渲染 <FlashList」各报一条，这里只关心命中了哪些种
  const kinds = [...new Set(findings.map((finding) => finding.kind))].sort()
  assert.deepEqual(kinds, ['flashlist-missing', 'flatlist-instead-of-flashlist'], `退回 FlatList 必须同时命中两条：${JSON.stringify(findings)}`)
  // 还原样本必须绿（证明红的成因就是那一处改动）
  assert.deepEqual(scanListImplementation([{ file: `${SRC}/components/List.tsx`, source: listSource }]), [])
})

// ───────────────────────── D. 上滑解锁的阈值是真逻辑 ─────────────────────────

test('上滑脱离底部锁定：阈值判定是纯函数，64px 内算贴底、65px 起算脱离', () => {
  assert.equal(JUMP_TO_BOTTOM_THRESHOLD_PX, 64, '阈值必须与 ViewModel 的 JUMP_TO_BOTTOM_THRESHOLD_PX 同口径')
  const bottom = { offsetY: 936, contentHeight: 2000, viewportHeight: 1000 }
  assert.equal(distanceFromBottom(bottom), 64)
  assert.equal(isAnchoredToBottom(bottom), true, '距底 64px 仍算在底部（防手指微抖弹按钮）')
  assert.equal(isAnchoredToBottom({ ...bottom, offsetY: 935 }), false, '距底 65px 必须算脱离（否则"回到底部"永远不出现）')
  assert.equal(isAnchoredToBottom({ offsetY: 0, contentHeight: 400, viewportHeight: 1000 }), true, '内容比视口短＝贴底')
  assert.equal(distanceFromBottom({ offsetY: 1200, contentHeight: 2000, viewportHeight: 1000 }), 0, '橡皮筋过滚不得产生负距离')
  // 事件 → 三个数字：只取用到的字段，事件对象不外泄
  const metrics = readScrollMetrics({
    nativeEvent: { contentOffset: { y: 500 }, contentSize: { height: 1600 }, layoutMeasurement: { height: 900 } },
  })
  assert.deepEqual(metrics, { offsetY: 500, contentHeight: 1600, viewportHeight: 900 })
  assert.equal(isAnchoredToBottom(metrics), false)
})

// ───────────────────────── E. 类型门禁真的在检查 ─────────────────────────

test('类型门禁：tsc -p packages/ui-native 用真 RN/FlashList/Reanimated 类型，exit 0', () => {
  for (const required of ['react-native', '@shopify/flash-list', 'react-native-reanimated']) {
    assert.equal(
      existsSync(path.join(ROOT, MOBILE_MODULES, required, 'package.json')),
      true,
      `真依赖缺失：${MOBILE_MODULES}/${required}。本包的类型检查依赖它（不 install，只读 Lead 装好的树）`,
    )
  }
  const tsc = path.join(ROOT, 'node_modules/typescript/bin/tsc')
  assert.equal(existsSync(tsc), true, '找不到本地 typescript')
  let stdout = ''
  try {
    stdout = execFileSync(process.execPath, [tsc, '-p', `${UI_NATIVE}/tsconfig.json`, '--noEmit'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    assert.fail(`tsc -p ${UI_NATIVE} 必须 exit 0：\n${error.stdout ?? ''}${error.stderr ?? ''}`)
  }
  assert.equal(/error TS/.test(stdout), false, `tsc 输出里还有类型错误：\n${stdout}`)
})
