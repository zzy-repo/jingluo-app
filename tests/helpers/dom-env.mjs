// 测试侧模块装配的**唯一入口**：`.js→.ts` 解析 hook + 模块桩 + 浏览器全局。
//
// 为什么要有它（Issue #366 第一批）：90/121 个文件各自抄了一遍同一套装配 ——
// `import { registerHooks } from 'node:module'` + 本地 `asTypescript()` + 逐个 `stub(...)` 分支，
// 每个文件 40~60 行、合计约 3000 行样板。样板本身没有断言，却把「Node 的 loader 约定」
// 复制了 90 份：换一次解析规则就要改 90 处，漏一处就是一条假红或一条假绿。
//
// 现在收成一个入口，新用例只需要：
//
//   import { installTsResolve, loadTsModule, fixtureUrl, setupDom } from '../helpers/dom-env.mjs'
//
//   installTsResolve({
//     stubs: {
//       '@capacitor/core': fixtureUrl('url-import-stubs/capacitor.mjs'),
//       './errors.js': fixtureUrl('url-import-stubs/errors.mjs'),
//     },
//   })
//   const { importHistoryFromUrl } = await loadTsModule('src/services/chat/history/urlImport.ts')
//
// **顺序要求**：hook 必须在*动态* `import()` 被测源码之前装好 —— 静态 import 会被提升到 hook
// 之前求值（那时 hook 还不存在，`.js` 说明符依然解析不到 `.ts`）。
//
// 分工：`helpers/env.mjs` 管集成层「环境守卫」（端口 / 产物 / variant），`helpers/runtime.mjs`
// 管「跑一个用例进程」，本文件只管「把 `.js` 说明符解析到 `.ts` + 换掉进程边界」。
//
// **适用范围不是只有 L0**（W8-19 订正）：`tests/regression/` 的用例、`tests/helpers/contract.mjs`
// （契约层）、`tests/fixtures/domain05/hooks.mjs`（域 5）、`tests/helpers/chat-host-stubs.mjs`（聊天层）
// 以及 `scripts/check-redact.mjs` / `scripts/perf-bench.mjs` / `tests/tools/log-313-probe.mjs`
// 这些门禁与基准脚本，装的都是同一套解析规则。以前每处手抄一份，改一处漏一处不会有任何门禁变红 ——
// 所以现在这些地方一律 import 本文件，`tests/unit/w8-19-hygiene.test.mjs` 守着别再抄回去。
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { chatBaseUrl, legacyHosts } from '../../scripts/lib/endpoints.mjs'
import { transformJsx } from '../fixtures/domain06-07/jsx-transform.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** 仓库根（tests/helpers/ → ../..） */
export const ROOT = path.resolve(HERE, '../..')

/** 仓库内相对路径 → file:// URL（`moduleUrl('src/services/limits.ts')`） */
export const moduleUrl = (repositoryPath) => pathToFileURL(path.join(ROOT, repositoryPath)).href

/** tests/fixtures/ 下的替身 → file:// URL（`fixtureUrl('chat-stubs/capacitor.mjs')`） */
export const fixtureUrl = (relativePath) => pathToFileURL(path.join(ROOT, 'tests', 'fixtures', relativePath)).href

/** `data:text/javascript,...` 内联模块（一行桩，不用为它建 fixture 文件） */
export const inlineModule = (source) => `data:text/javascript,${encodeURIComponent(source)}`

/**
 * 打包器口径的说明符 → 真实文件（NodeNext 约定：源码里写 `./providers.js`，实际文件是
 * `providers.ts` / `providers.tsx`；裸 node 不会自己换后缀，也不会补目录 `index`）。
 *
 * 覆盖的两种写法（W17 补 `.tsx`：重构把共享组件从 `.ts` 改成 `.tsx` 后，`components/index.ts`
 * 里的 `./Text.js` 只映射到 `.ts` 就断了 —— `Text.ts` 不存在，实际是 `Text.tsx`）：
 *
 *   `.js` / `.jsx` 结尾   → 同名 `.ts` → 同名 `.tsx` → `<名>/index.ts` → `<名>/index.tsx`
 *   完全省略扩展名        → 同名 `.ts` → 同名 `.tsx` → `<名>/index.ts` → `<名>/index.tsx`
 *
 * 明确带其它后缀（`.ts` / `.tsx` / `.mjs` / `.json` / `.css` …）一律不管，交回 Node：
 * `.ts` 由 Node 的 type-stripping 直接吃，`.tsx` 只要文件在就能命中路径（内容由下面的
 * `load` 钩子编译）。返回 null = 不归这条规则管（裸包名 / 非相对路径 / 候选文件都不存在）。
 */
const JS_LIKE_EXTENSION = /\.(?:js|jsx)$/
const TYPESCRIPT_EXTENSIONS = ['.ts', '.tsx']

export const resolveTypescript = (specifier, parentURL) => {
  if (!parentURL || !specifier.startsWith('.')) {
    return null
  }
  let absolute
  try {
    absolute = fileURLToPath(new URL(specifier, parentURL))
  } catch {
    return null
  }
  // 候选真身，按优先级排列：先同名换后缀（`.tsx` 排在 `.ts` 之后，保持原有 `.ts` 解析不变），
  // 再退到目录形式的 `index.ts(x)`。
  const candidates = []
  if (JS_LIKE_EXTENSION.test(absolute)) {
    const stem = absolute.replace(JS_LIKE_EXTENSION, '')
    candidates.push(...TYPESCRIPT_EXTENSIONS.map((extension) => `${stem}${extension}`))
    candidates.push(...TYPESCRIPT_EXTENSIONS.map((extension) => path.join(stem, `index${extension}`)))
  } else if (path.extname(absolute) === '') {
    candidates.push(...TYPESCRIPT_EXTENSIONS.map((extension) => `${absolute}${extension}`))
    candidates.push(...TYPESCRIPT_EXTENSIONS.map((extension) => path.join(absolute, `index${extension}`)))
  } else {
    return null
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return pathToFileURL(candidate).href
    }
  }
  return null
}

/**
 * `.tsx` 的源码编译：JSX 先改写成语义等价的 `jsx()` 调用，类型再交给 Node 自带的
 * `stripTypeScriptTypes()`。
 *
 * 为什么不能只靠 runner 的 `--experimental-transform-types`：它只剥类型 / 转 enum，**不处理 JSX**
 * （`.tsx` 连后缀都不认，直接 `ERR_UNKNOWN_FILE_EXTENSION`）。JSX → 调用这一步复用
 * `fixtures/domain06-07/jsx-transform.mjs`（本仓库 typescript 是 7.x 原生版，没有
 * `transpileModule`，esbuild / swc / babel 都不在依赖里），不新引依赖、不碰生产源码。
 */
const compileTsx = (filename) => stripTypeScriptTypes(transformJsx(readFileSync(filename, 'utf8')), { mode: 'transform' })

/** `stripTypeScriptTypes` 首次调用会打一条 Experimental 警告；测试输出里不该有噪音（只挡这一条） */
const silenceStripTypesWarning = () => {
  const original = process.emitWarning
  process.emitWarning = (warning, ...rest) => {
    const text = typeof warning === 'string' ? warning : (warning?.message ?? '')
    if (text.includes('stripTypeScriptTypes')) {
      return
    }
    return original.call(process, warning, ...rest)
  }
}

/**
 * `@jingluo/<pkg>[/<sub>]` → `packages/<pkg>/src/<sub|index>.ts`（返回 null = 不归这条规则管）。
 * Phase 6 例外：`@jingluo/design-tokens/*` 的源码在**包根**（`packages/design-tokens/<sub>.ts`，没有 src/ 层），
 * 所以候选路径多试一遍包根；`@jingluo/ui-native/settings` 的入口是 `.tsx` 且文件名 ≠ 子路径名，逐条登记在下面。
 *
 * 为什么需要（Phase 2 起）：仓库**没有 workspace 链接**（不许 install），所以 `@jingluo/*` 这种
 * 裸包名只在 tsc 的 `paths` 下能解析；运行期（`node --test` 直接 import `packages/**` 里的实现）
 * 没有任何解析器认它 —— 一 import 就是 ERR_MODULE_NOT_FOUND。包边界门禁 `MONO-CROSS-PKG-REL`
 * 又禁止用相对路径逃出包根去够兄弟包，于是「裸包名」是唯一合法写法，这里必须补上同口径映射。
 * 映射为 null 时不接管，真实 node_modules 里的同名包照常生效。
 */
export const resolveWorkspacePackage = (specifier) => {
  const match = /^@jingluo\/([a-z0-9][a-z0-9-]*)(?:\/(.+))?$/.exec(specifier)
  if (match === null) {
    return null
  }
  const [, pkg, sub] = match
  const relative = (sub === undefined ? 'index' : sub).replace(/\.ts$/, '')
  // Phase 5：子路径有两种落地形态，必须都试 —— ① 直接是文件（contracts/files → src/files.ts、
  // infrastructure/filesystem/native → src/filesystem/native.ts）；② 是目录入口
  // （core/assets → src/assets/index.ts、infrastructure/storage/sqlite → src/storage/sqlite/index.ts）。
  // 原来只试 ①，于是 ② 一律返回 null 掉回 Node 的真实 node_modules —— 那是 ERR_MODULE_NOT_FOUND。
  const candidates = [
    path.join(ROOT, 'packages', pkg, 'src', `${relative}.ts`),
    path.join(ROOT, 'packages', pkg, 'src', relative, 'index.ts'),
    // ③ design-tokens：源码在包根，没有 src/ 层（见该包 package.json 的 exports）。其余包这条落空即跳过。
    path.join(ROOT, 'packages', pkg, `${relative}.ts`),
  ]
  // ③ exports 表里子路径名 ≠ 目录/文件名的少数例外，只能逐条登记（与 tsconfig paths 同一份清单）。
  const irregular = {
    'infrastructure/backup/private-dir': `packages/infrastructure/src/backup/private-dir-adapter.ts`,
    // M8/M6：`@jingluo/infrastructure/storage/sqlite/compaction` 的包 exports 指向 compactionStore.ts
    // （文件名 ≠ 子路径名），tsconfig paths 里已显式登记；运行期解析必须同口径，否则
    // 任何 import productionAssembly 的 e2e 都会 ERR_MODULE_NOT_FOUND。
    'infrastructure/storage/sqlite/compaction': `packages/infrastructure/src/storage/sqlite/compactionStore.ts`,
    // Phase 6：ui-native 的 `./settings` 入口是 SettingsDialogShell.tsx —— 目录名 ≠ 文件名，且是 .tsx。
    // S1.3：account / billing 的子路径入口文件名 ≠ 子路径名（与各自 package.json exports、tsconfig paths 同一份清单）
    'account/transport': `packages/account/src/transport/authTransport.ts`,
    'billing/security': `packages/billing/src/security/idempotencyKey.ts`,
    'billing/wallet': `packages/billing/src/wallet/service.ts`,
    'billing/purchases': `packages/billing/src/purchases/service.ts`,
    'ui-native/settings': `packages/ui-native/src/settings/SettingsDialogShell.tsx`,
  }[pkg + '/' + relative]
  if (irregular !== undefined) candidates.push(path.join(ROOT, irregular))
  for (const target of candidates) {
    if (existsSync(target)) return pathToFileURL(target).href
  }
  return null
}

const isUrl = (value) => /^[a-z][a-z0-9+.-]*:/i.test(value)

// ---------------------------------------------------------------------------
// 原生宿主边界：`react-native` 这一族的替身（默认装，`{ nativeHosts: false }` 可关）
//
// 为什么必须换掉而不是真加载：`react-native/index.js` 是 **Flow**（第 27 行 `import typeof * as
// ReactNativePublicAPI from './index.js.flow'`），Node 的解析器读不了，`packages/ui-native` 一旦
// 被 import 就 `SyntaxError: Unexpected token 'typeof'`。而这一层的用例断言的是「装配」（端口 /
// 槽位 / 网关分支），不是「组件长什么样」，所以组件本体只需要「能被 import、指针属性齐全」。
//
// 与 `installChatEnv` 里 `@capacitor/core` 替身同一性质：换掉进程边界，不改变被测逻辑。
// ---------------------------------------------------------------------------

/** 原生宿主包名 → 全部换成同一份替身（组件 + 平台常量 + 动画/存储 API 的空实现） */
const NATIVE_HOST_MODULES = [
  /^react-native$/,
  /^react-native-[a-z-]+$/, // svg / reanimated / gesture-handler …
  /^@shopify\/flash-list$/,
  /^expo(-[a-z-]+)?$/,
]

let nativeHostStubUrl = null

/** 原生宿主替身模块（`data:` 内联；进程内只建一份，多处安装共用同一个模块实例） */
export const nativeHostStub = () =>
  (nativeHostStubUrl ??= inlineModule(`
const component = (name) => {
  const Component = () => null
  Object.defineProperty(Component, 'name', { value: name })
  Component.displayName = name
  return Component
}
const named = (names) => Object.fromEntries(names.map((name) => [name, component(name)]))
const CHAIN = (value = 0) => {
  const node = { value, interpolate: () => node, addListener: () => 'native-stub', removeListener() {}, stopAnimation(callback) { callback?.(value) }, setValue(next) { node.value = next } }
  return node
}
const animation = () => ({ start: (callback) => callback?.({ finished: true }), stop() {}, reset() {}, isRunning: () => false })
const EASING = new Proxy({}, { get: (_, key) => (typeof key === 'string' ? (t) => t : undefined) })

export const Platform = { OS: 'ios', Version: 18, isPad: false, isTV: false, select: (options) => options.ios ?? options.default ?? options.android ?? options.native }
export const StyleSheet = { create: (styles) => styles, flatten: (style) => style, compose: (a, b) => [a, b], absoluteFill: {}, hairlineWidth: 1 }
export const Dimensions = { get: () => ({ width: 390, height: 844, scale: 2, fontScale: 1 }), addEventListener: () => ({ remove() {} }) }
export const PixelRatio = { get: () => 2, getPixelSizeForLayoutSize: (size) => size * 2, roundToNearestPixel: (size) => size }
export const useWindowDimensions = () => ({ width: 390, height: 844, scale: 2, fontScale: 1 })
export const useColorScheme = () => 'light'
export const Appearance = { getColorScheme: () => 'light', addChangeListener: () => ({ remove() {} }) }
export const Keyboard = { dismiss() {}, addListener: () => ({ remove() {} }) }
export const BackHandler = { addEventListener: () => ({ remove() {} }), removeEventListener() {}, exitApp() {} }
export const AccessibilityInfo = { isScreenReaderEnabled: async () => false, isReduceMotionEnabled: async () => false, announceForAccessibility() {}, addEventListener: () => ({ remove() {} }) }
export const Linking = { openURL: async () => true, canOpenURL: async () => true, getInitialURL: async () => null, addEventListener: () => ({ remove() {} }) }
export const Alert = { alert() {} }
export const Share = { share: async () => ({ action: 'sharedAction' }), dismissedAction: 'dismissedAction' }
export const StatusBar = { setBarStyle() {}, setHidden() {}, currentHeight: 0 }
export const AppState = { currentState: 'active', addEventListener: () => ({ remove() {} }) }
export const I18nManager = { isRTL: false, getConstants: () => ({ isRTL: false }) }
export const NativeModules = {}
// react-native-safe-area-context：Issue #41 把 safe-area 真源搬进 @jingluo/ui-native 后，
// 只要 import 一次 ui-native 就会触达这个 hook。单测只断言装配，不需要真布局，给一份零值实现。
export const useSafeAreaInsets = () => ({ top: 0, bottom: 0, left: 0, right: 0 })
export const useSafeAreaFrame = () => ({ x: 0, y: 0, width: 393, height: 851 })
const SafeAreaPassthrough = ({ children }) => children
export const SafeAreaProvider = SafeAreaPassthrough
export const SafeAreaInsetsContext = { Consumer: ({ children }) => children?.({ top: 0, bottom: 0, left: 0, right: 0 }) }
export const findNodeHandle = () => null
export const Animated = {
  ...named(['View', 'Text', 'Image', 'ScrollView', 'FlatList']),
  Value: function Value(value) { return CHAIN(value) },
  timing: animation,
  spring: animation,
  decay: animation,
  sequence: animation,
  parallel: animation,
  loop: animation,
  delay: animation,
  createAnimatedComponent: (target) => target,
  event: () => () => {},
  add: (a, b) => (Number(a) || 0) + (Number(b) || 0),
  multiply: (a, b) => (Number(a) || 0) * (Number(b) || 0),
  divide: (a, b) => (Number(a) || 0) / (Number(b) || 1),
  Extrapolate: { CLAMP: 'clamp', EXTEND: 'extend', IDENTITY: 'identity' },
}
export const Easing = EASING
export const useSharedValue = (initial) => ({ value: initial })
export const useAnimatedStyle = (factory) => (typeof factory === 'function' ? {} : {})
export const useAnimatedRef = () => ({ current: null })
export const useDerivedValue = (factory) => ({ value: typeof factory === 'function' ? factory() : undefined })
export const useReducedMotion = () => false
export const withTiming = (value, _config, callback) => { callback?.(true); return value }
export const withSpring = withTiming
export const withDelay = (_delay, value) => value
export const withRepeat = (value) => value
export const withSequence = (...values) => values[values.length - 1]
export const withDecay = withTiming
export const cancelAnimation = () => {}
export const runOnJS = (fn) => fn
export const runOnUI = (fn) => fn
export const getDocumentAsync = async () => ({ canceled: true, assets: null })
export const shareAsync = async () => {}
export const isAvailableAsync = async () => true
export const getItemAsync = async () => null
export const setItemAsync = async () => {}
export const deleteItemAsync = async () => {}
export const isAvailable = async () => true
export const useRouter = () => ({ push() {}, replace() {}, back() {}, dismiss() {}, navigate() {}, setParams() {}, canGoBack: () => true })
export const usePathname = () => '/'
export const useSegments = () => []
export const useLocalSearchParams = () => ({})
export const useGlobalSearchParams = () => ({})
export const useFocusEffect = () => {}
export const useNavigation = () => ({ navigate() {}, goBack() {}, setOptions() {} })
export const router = { push() {}, replace() {}, back() {}, navigate() {} }
export const PanResponder = { create: (config = {}) => ({ panHandlers: config }) }
const createGestureChain = () => {
  const chain = new Proxy({}, { get: () => () => chain })
  return chain
}
export const Gesture = {
  Pan: createGestureChain,
  Tap: createGestureChain,
  Pinch: createGestureChain,
  LongPress: createGestureChain,
  Native: createGestureChain,
  Simultaneous: (..._g) => createGestureChain(),
  Exclusive: (..._g) => createGestureChain(),
  Race: (..._g) => createGestureChain(),
}
export const GestureDetector = SafeAreaPassthrough
export const GestureHandlerRootView = SafeAreaPassthrough
${[
  'View', 'Text', 'Pressable', 'TextInput', 'ScrollView', 'Image', 'Modal', 'KeyboardAvoidingView',
  'ActivityIndicator', 'SafeAreaView', 'FlatList', 'SectionList', 'VirtualizedList', 'RefreshControl',
  'Switch', 'TouchableOpacity', 'TouchableWithoutFeedback', 'FlashList', 'Link', 'Redirect', 'Slot',
  'Stack', 'Tabs', 'Screen', 'Snackbar',
  // react-native-svg（图标集用）：只有 `Svg` + 各种图元名，画不画得出来不影响装配断言
  'Svg', 'Path', 'Circle', 'Rect', 'G', 'Defs', 'ClipPath', 'Line', 'Polygon', 'Polyline', 'Ellipse',
  'LinearGradient', 'RadialGradient', 'Stop', 'Pattern', 'Use', 'Symbol', 'TSpan', 'TextPath',
].map((name) => `export const ${name} = component('${name}')`).join('\n')}
export default new Proxy({}, { get: (_, key) => (typeof key === 'string' ? component(key) : undefined) })
`))

/**
 * 装 `.js→.ts` 解析 hook（进程级，装一次即可；重复调用会叠加，别在循环里调）。
 *
 *   stubs    说明符替换：`{ '说明符原文': 目标 }` 精确匹配，或 `[[/正则/, 目标]]` 按模式匹配
 *            （`./db.js`、`diagnostics/collector.js` 这类按父模块 / 按路径后缀区分的必须用后者）。
 *            目标是 `fixtureUrl()` / `inlineModule()` / 仓库相对路径，命中即 short-circuit。
 *   onResolve  兜底钩子：处理「按父模块区分」这类一次性规则（例：只有 store.ts 里的 `./db.js`
 *            才换成内存库）。返回 URL / `{ url, shortCircuit }` 表示接管，返回 undefined 表示放行。
 *
 * 判定顺序：stubs → onResolve → `.js(x)→.ts(x)`（含省略扩展名 / 目录 `index`）→ `@jingluo/*` 包名（见 resolveWorkspacePackage）
 * → 原样交给 Node（裸包名照常走 node_modules）。`.tsx` 的编译在同一个 hook 的 `load` 里。
 */
export const installTsResolve = ({ stubs = {}, onResolve, nativeHosts = true } = {}) => {
  const entries = (Array.isArray(stubs) ? stubs : Object.entries(stubs)).map(([key, target]) => [
    key instanceof RegExp ? key : new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`),
    typeof target === 'string' && !isUrl(target) ? moduleUrl(target) : target,
  ])
  const stubOf = (specifier) => {
    for (const [pattern, target] of entries) {
      if (pattern.test(specifier)) {
        return target
      }
    }
    return undefined
  }
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const stub = stubOf(specifier)
      if (stub !== undefined) {
        return { url: stub, shortCircuit: true }
      }
      const custom = onResolve?.(specifier, context)
      if (custom !== undefined) {
        return typeof custom === 'string' ? { url: custom, shortCircuit: true } : custom
      }
      // 原生宿主包（react-native 一族）→ 内联替身：它们的源码是 Flow，Node 读不了。
      // 放在调用方 stubs 之后，用例仍可用 `stubs` 精确覆盖其中某个包（如 `@capacitor/*` 风格）。
      if (nativeHosts && NATIVE_HOST_MODULES.some((pattern) => pattern.test(specifier))) {
        return { url: nativeHostStub(), shortCircuit: true }
      }
      const typescript = resolveTypescript(specifier, context.parentURL)
      if (typescript !== null) {
        return { url: typescript, shortCircuit: true }
      }
      const workspace = resolveWorkspacePackage(specifier)
      if (workspace !== null) {
        return { url: workspace, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    // `.tsx` 光能解析到路径还不够：Node 不认识这个后缀（ERR_UNKNOWN_FILE_EXTENSION），
    // 得在这里把 JSX 翻成 `jsx()` 调用 + 剥类型后再交给模块编译器。`.ts` 不用管，Node 自己会。
    load(url, context, nextLoad) {
      if (!url.startsWith('file:') || !url.endsWith('.tsx')) {
        return nextLoad(url, context)
      }
      silenceStripTypesWarning()
      return { format: 'module', source: compileTsx(fileURLToPath(url)), shortCircuit: true }
    },
  })
}

/** 仓库相对路径的源码动态加载（hook 装好之后再调）：`loadTsModule('src/services/chat/store.ts')` */
export const loadTsModule = (repositoryPath) => import(moduleUrl(repositoryPath.replace(/^\.\//, '')))

/**
 * 浏览器全局的最小替身：单测要的只有「被测源码启动时不炸」，不需要真 DOM 实现
 * （真布局 / 真排版归 L1 集成层，那里有 Playwright）。
 *
 *   const dom = setupDom()        // localStorage / document / window / requestAnimationFrame
 *   dom.localStorage.setItem('k', 'v')
 *   t.after(() => dom.restore())  // 同一进程里还有别的文件时还原干净
 */
export const setupDom = ({ visibilityState = 'visible' } = {}) => {
  const storage = new Map()
  const installed = [
    [
      'localStorage',
      {
        getItem: (key) => (storage.has(key) ? storage.get(key) : null),
        setItem: (key, value) => {
          storage.set(key, String(value))
        },
        removeItem: (key) => {
          storage.delete(key)
        },
        clear: () => storage.clear(),
      },
    ],
    ['document', { visibilityState, addEventListener() {}, removeEventListener() {} }],
    ['window', { addEventListener() {}, removeEventListener() {} }],
    // rAF 用 setImmediate 而不是 setTimeout(cb, 0)：两者都是「下一个宏任务」，
    // 但 setTimeout 有 ~1ms 的钳制，逐帧刷新的用例（如 420 轮长会话，每轮好几帧）会白等几分钟之一。
    ['requestAnimationFrame', (callback) => setImmediate(callback)],
    ['cancelAnimationFrame', (id) => clearImmediate(id)],
  ]
  const had = installed.map(([key]) => [key, Object.hasOwn(globalThis, key)])
  for (const [key, value] of installed) {
    globalThis[key] = value
  }
  return {
    localStorage: globalThis.localStorage,
    restore: () => {
      for (const [key, existed] of had) {
        if (existed) {
          continue
        }
        delete globalThis[key]
      }
    },
  }
}

// ---------------------------------------------------------------------------
// 构建期注入值 + 端点全局 —— Issue #408 收尾批
//
// 为什么补这一段：`globalThis.__ENDPOINTS__ ??= Object.freeze({...})` + `__API_ORIGIN__` +
// `__INTERNAL_BUILD__` + `__log` 这 8 行，在 6 个 L0 文件里逐字相同（`check:test-duplication`
// 抓到 3 组），而且**数值必须和 config/endpoints.json 一致** —— 抄错一位就是连错环境。
//
// 端点值全部经 scripts/lib/endpoints.mjs（唯一事实来源）取，与 `tests/helpers/injected.mjs`
// 的 `--import` 预加载同一份；这里再做一次 `??=` 只是为了让文件单独跑（不经 run-layer）也不炸。
//
//   installEndpointsGlobals()                    // 默认 api.deepseek.com / 非内部构建
//   installEndpointsGlobals({ resetLogRecords: false }) // 保留同进程里别的文件留下的 __log
// ---------------------------------------------------------------------------

/** `__log` 的初始形状：诊断替身往 records 里 push，用例读它做断言 */
export const resetLog = () => {
  globalThis.__log = { records: [], events: [], actions: [] }
}

/**
 * 挂构建期注入值。`??=` 语义保持原样：同进程（合并批次）里别的文件已经设过就不覆盖 ——
 * **只有 `__log` 默认清空**，因为那是每个文件自己的记账本。
 */
export const installEndpointsGlobals = ({
  apiOrigin = 'https://api.deepseek.com',
  internalBuild = false,
  resetLogRecords = true,
} = {}) => {
  globalThis.__ENDPOINTS__ ??= Object.freeze({
    chatBaseUrl,
    inviteBaseUrl: 'https://invite.test.invalid',
    feedbackUrl: 'https://feedback.test.invalid',
    legacyHosts: Object.freeze([...legacyHosts]),
    allowedHosts: Object.freeze([]),
  })
  globalThis.__API_ORIGIN__ ??= apiOrigin
  globalThis.__INTERNAL_BUILD__ ??= internalBuild
  if (resetLogRecords) resetLog()
}

/**
 * 会话矩阵（N4-A 增删改 / N4-B 加载三态）的整段装配：原生桥 + 诊断 + **按父模块**换掉
 * `chat/store.ts` 的 `./db.js` + 构建期注入值。
 *
 * 这两条用例的被测对象是真 `chat/store.ts`，装配逐字相同（28 行），差别只在 db 替身的行为，
 * 所以装配收成一处；`setupDom()` 仍由各文件自己调（加载矩阵还要额外桩 fetch）。
 */
export const installSessionMatrixEnv = () => {
  installTsResolve({
    stubs: [
      [/^@capacitor\/core$/, fixtureUrl('domain03-04/capacitor.mjs')],
      [/diagnostics\/collector\.js$/, fixtureUrl('domain03-04/collector.mjs')],
    ],
    onResolve: (specifier, context) => (
      specifier === './db.js' && String(context.parentURL ?? '').endsWith('/chat/store.ts')
        ? fixtureUrl('domain03-04/session-db.mjs')
        : undefined
    ),
  })
  installEndpointsGlobals()
}

// ---------------------------------------------------------------------------
// chat 一族（chat-stubs + 真 store）的公共装配 —— Issue #408
//
// 为什么补这一段：`installTsResolve` 收掉了 `.js→.ts` 那一层，但「chat 一族的替身表」还是
// 5 个文件各抄一份 —— 每个文件 41 行里，17 行的假 db、5 行的诊断写入口替身、6 行的 install
// 调用逐字相同（check:test-duplication 一次就能抓到 6 组）。换一个导出就要改 5 处。
//
//   import { installChatEnv } from '../helpers/dom-env.mjs'
//   const { stub } = installChatEnv()                       // 原生桥 / 诊断 / 存储替身一次装好
//   const { stub } = installChatEnv({ stubs: [[/^x$/, y]] }) // 需要额外替身时按 installTsResolve 的口径追加
//
// 需要换一套存储语义（例如读持久化失败）就传 `db`：
//   installChatEnv({ db: chatFakeDb({ reportStorageError: 'async () => () => {}' }) })
// ---------------------------------------------------------------------------

/** chat-stubs 下的替身 → file:// URL（`chatStub('capacitor.mjs')`） */
export const chatStub = (name) => fixtureUrl(`chat-stubs/${name}`)

/**
 * 会话读写这三个导出的默认替身；要断言「落盘了什么 / 恢复读到什么」的用例用 `chatFakeDb({ sessionBody })`
 * 只换这一段，其余 14 个导出仍用默认空实现 —— 原先那 14 行被两个用例逐字各抄了一份
 * （check:test-duplication R1 的 21 行块），换一个导出就要改两处。
 */
const CHAT_FAKE_DB_SESSION_BODY = `
export const loadSessionSummaries = async () => []
export const loadSession = async () => undefined
export const saveSession = async () => {}`

/**
 * `chat/db.ts` 的存储层替身：只要「被 import 时不炸」，断言都打在 `chat/store.ts` 的状态上。
 * `reportStorageError` 给两种形状：默认返回一个空的上报函数；`async` 形状用于「落盘失败要等」的用例。
 * `sessionBody` 换掉「会话读写」那三条导出（默认是「读写都空转」），用来造「记录每次落盘 / 按 id 存进 Map」的假库。
 */
export const chatFakeDb = ({
  reportStorageError = '() => () => {}',
  sessionBody = CHAT_FAKE_DB_SESSION_BODY,
} = {}) => inlineModule(`
${sessionBody.trim()}
export const saveFiles = async () => {}
export const loadFile = async () => undefined
export const deleteSession = async () => {}
export const pinSession = async () => {}
export const renameSession = async () => {}
export const clearStaging = async () => {}
export const addStagingSession = async () => {}
export const saveStagingFiles = async () => {}
export const updateStagingFileTypes = async () => {}
export const commitStaging = async () => []
export const reportStorageError = ${reportStorageError}
export const loadAppAsset = async () => undefined
export const saveAppAsset = async () => {}
export const deleteAppAsset = async () => {}
`)

/** 诊断写入口替身：包住真实 collector，`recordError` 落到 `globalThis.__log.records`（用例自己初始化） */
export const chatCollectorStub = () => inlineModule(`
export * from '${chatStub('collector.mjs')}'
export const recordError = (message, fields = {}) => {
  globalThis.__log.records.push({ kind: 'error', level: 'error', message, fields })
}
`)

/**
 * 只要「原生桥 + 诊断入口」，**不换存储**的那一档装配（auto-title / chat-stream 一族）。
 *
 * 为什么不直接复用 `installChatEnv`：那些用例根本不 import `chat/store.ts`，换上假 db 属于
 * 无谓地改变装配面。这一段原先也是 3 个文件各抄一份 23 行 `registerHooks`（#408 收尾批收掉）。
 *
 *   import { installChatBridge } from '../helpers/dom-env.mjs'
 *   installChatBridge()
 */
export const installChatBridge = () =>
  installTsResolve({
    stubs: [
      [/^@capacitor\/core$/, chatStub('capacitor.mjs')],
      [/diagnostics\/collector\.js$/, chatStub('collector.mjs')],
    ],
  })

/**
 * chat 一族的装配：原生桥 `@capacitor/core` + 诊断写入口 + **按父模块**把 `chat/store.ts` 的
 * `./db.js` 换成假库（其余 `./db.js` 照旧解析回真文件）。
 *
 * `@capacitor/*` 里只有 core 是整族共用；其他能力（filesystem / clipboard…）由调用方用 `stubs` 追加，
 * 避免这里替所有用例决定它们的行为。
 */
export const installChatEnv = ({ db = chatFakeDb(), collector = chatCollectorStub(), stubs = [] } = {}) => {
  installTsResolve({
    stubs: [
      [/^@capacitor\/core$/, chatStub('capacitor.mjs')],
      [/diagnostics\/collector\.js$/, collector],
      ...(Array.isArray(stubs) ? stubs : Object.entries(stubs)),
    ],
    onResolve: (specifier, context) => (
      specifier === './db.js' && String(context.parentURL ?? '').endsWith('/chat/store.ts') ? db : undefined
    ),
  })
  return { stub: chatStub, db, collector }
}
