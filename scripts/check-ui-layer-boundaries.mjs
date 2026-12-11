#!/usr/bin/env node
/**
 * check-ui-layer-boundaries.mjs —— UI 三层职责边界门禁（Issue #18 的「门禁」部分）。
 *
 * 为什么是**新脚本**而不是往 scripts/check-architecture.mjs 里再加三条规则：
 *   1. 扫描根不同。check-architecture 的 scan() 唯一根是根项目的 `src/`，并依赖
 *      minPureFiles / minContractsFiles 的计数断言；本条三条规则的目标全在
 *      `apps/mobile/`（另一个 tsconfig / 另一个 package 的 Expo 工程）里，塞进去要改它的
 *      扫描范围与故障口径 —— 那会让既有 11 条规则的可审计性一起动。
 *   2. 记账口径不同。check-architecture 的 allowlist 按 (rule,file,detail,max) 逐处消费，
 *      且「条目数上限只减不增」；UI 这三条的存量红点正在被 ui-split / ui-clean 两个代理清理，
 *      放在同一张 allowlist 里会让「新规则清零」与「旧规则只减不增」互相牵制。
 *   3. 文件域不同。三条规则分别是「presentation/** 减去适配器」「presentation/**\/*ViewModel.ts」
 *      「app/**」——不是 check-architecture 那种按目录名分层（pure/kernel/contracts/services）的模型。
 *
 * 三条规则（与 Issue #18 一一对应）：
 *   · UI-PRES-LEAK       `apps/mobile/src/presentation/**` 不得直接 import
 *                         expo-file-system / expo-document-picker / expo-sharing /
 *                         expo-secure-store / expo-sqlite，也不得直接用 fetch( / localStorage /
 *                         indexedDB。这些都该经 ports 注入（实现留在适配器里）。
 *   · UI-VM-PURE         `apps/mobile/src/presentation/**\/*ViewModel.ts`（纯函数 ViewModel）不得出现
 *                         react-native / expo / Platform.OS / Date.now / Math.random / fetch(。
 *                         时间由事件携带 nowMs、副作用由注入的 runner 驱动。
 *   · UI-ROUTE-NO-STORE  `apps/mobile/app/**`（expo-router 路由）不得直接取
 *                         `container.ports.features.*`：路由只渲染屏幕，复合根里的 store/用例图
 *                         只许在装配层（composeRoot/adapters）与屏幕内部使用。
 *   · UI-PLATFORM-API    `apps/mobile/src/presentation/**` + `packages/ui-native/src/**` 不得裸调平台 API
 *                        （react-native 的 BackHandler / Alert / Share / Linking / Keyboard / StatusBar /
 *                        Vibration / PermissionsAndroid / ToastAndroid / Dimensions / PixelRatio，以及
 *                        expo-sharing / expo-clipboard / expo-haptics / expo-notifications /
 *                        expo-device / expo-application）：宿主能力必须经 port 注入，实现留在适配器里。
 *   · UI-PLATFORM-CAPABILITY  theme/style 类文件里不得把 `Platform.OS` 与平台身份字面量
 *                        （'web' / 'ios' / 'android'）比较来决定样式或兜底值。这是「用平台身份代理
 *                        宿主能力」的形态：分支问的是「我在哪个平台」，代码真正需要问的是「宿主有没有
 *                        这个能力」；在 web 上它不报错，只是静默走错分支，所以必须机器化挡住。
 *
 * ─────────────────── 适配器实现文件（UI-PRES-LEAK 的唯一豁免口径） ───────────────────
 * 端口背后总要有人真的去碰 expo-*，所以必须能把「适配器实现文件」与「普通视图文件」分开。口径是
 * **只看文件名**（不看路径、不用通配，避免豁免随目录搬家而漂移）：
 *   1) 基名（去掉扩展名）以 `Port` / `Ports` / `Adapter` / `Adapters` 结尾 —— 端口合同与端口适配器；
 *      区分大小写：`sessions/ports.ts` 是小写 `ports`，**不**算适配器（端口合同里 import 实现同样是错的）。
 *   2) CONFIG.explicitAdapters 显式列出：当前只有 `expoSecureStoreKv.ts`（其文件头自述为
 *      「SecureKv 的 expo-secure-store 唯一绑定处」，名字不符合 1) 的形状但语义上就是适配器）。
 *      这一条只能加在「文件头自述为某个 Port 的唯一绑定处」时，并且要在 PR 里写明理由。
 * **不豁免**：`use*.ts` 钩子、`*Store.ts` 实现、任何 `*.tsx` 视图 —— 它们要碰平台必须经注入的 ports。
 * 豁免掉的命中不会静默消失：脚本把 `适配器豁免 N 处` 与文件清单打到 stdout（看得见，改得动）。
 *
 * 判定细节（都是为了少误报，实测过）：
 *   · 先去掉注释（`stripComments`）再看 import 说明符；再抹掉字符串/正则字面量内容（`codeOnly`，
 *     模板字符串里的 `${…}` 表达式保留）后看全局 API。所以注释里写 `expo-file-system`、
 *     文案里写 `'fetch('` 都不算违规。
 *   · `fetch(` 用 `(?<![\w$.])` 前置断言：`refetch(` / `prefetch(` / `psp.fetch(`（端口对象上的方法）
 *     不判红 —— 后者恰恰是「经端口」的正确写法。
 *   · `localStorage` / `indexedDB` 只认裸标识符（属性访问 `foo.localStorage` 不算宿主全局）。
 *   · UI-ROUTE-NO-STORE 的正则是 `ports?.features`（含可选链），覆盖 `container.ports.features.`、
 *     `container?.ports.features.`、`environment.ports.features.`、`runtime.container?.ports.features.`
 *     四种真实写法；单个端口（`container.ports.clock` / `generateSessionTitle`）不判红 —— 题面口径是
 *     「直接取 features 复合图」，收紧到「任何 container.ports」属于另一条规则，另开 Issue。
 *   · 已知未覆盖（写在这里免得被当成已覆盖）：`const { features } = container.ports` 之后再
 *     `features.sessions`、`app/` 里 `const c = container; c.ports.features…` 这类二次赋值的绕法。
 *
 * ─────────── 平台 API 裸调 / 能力误判（UI-PLATFORM-API / UI-PLATFORM-CAPABILITY） ───────────
 * 为什么加这两条：上面三条管的是「import 了哪个模块」与「谁在装配复合根」，管不到「UI 代码直接
 * 调宿主 API」这种最常见的回退 —— 它不报错、不改类型、在原生上还跑得通，只在 web 端与测试里
 * 悄悄换成另一条路径。两条规则分别对应「别裸调平台 API」与「别用平台身份代理宿主能力」。
 *
 * UI-PLATFORM-API 的判定分两类，取的文本**不一样**（照 packages/ui-native/src/guards.ts 里
 * DOM_IMPORT_RULES 的教训定的）：
 *   · import 类读**原文**：import 说明符本身是字符串字面量，`blankCommentsAndStrings` / `codeOnly`
 *     会把它抹成空白 —— 规则写了却永不命中，比没有规则更糟（它给出一条假的「已挡住」）。
 *     命中形态：`from 'react-native'` 且 import 子句含 CONFIG.rnHostSymbols 里任一个符号；
 *     `from 'expo-sharing' | 'expo-clipboard' | 'expo-haptics' | 'expo-notifications' |
 *     'expo-device' | 'expo-application'`（含 `<pkg>/子路径`）。type-only import 同样算（它也是依赖边）。
 *   · 调用点类读 `codeOnly(...)` 之后的文本（= guards.ts 里 blankCommentsAndStrings 的同口径实现：
 *     抹注释与字面量内容、逐字符等长替换、行号不变）：BackHandler. / Alert.alert( / Alert.prompt( /
 *     Share.share( / Linking.openURL( / Linking.canOpenURL( / ToastAndroid / Vibration。
 *     注释里写「不许用 BackHandler」不算（有用例守着）。
 *
 * UI-PLATFORM-API 的豁免口径（沿用 UI-PRES-LEAK「只看文件名」两条，外加一条目录口径）：
 *   1) 基名以 Port / Ports / Adapter / Adapters 结尾（区分大小写，`ports.ts` 不算）；
 *   2) CONFIG.explicitAdapters 显式列出（当前 `expoSecureStoreKv.ts`）；
 *   3) `apps/mobile/src/infrastructure/platform/**`：平台适配层，按设计就是碰 BackHandler /
 *      StatusBar / Toast 的地方。这条是**目录**口径（前两条是文件名口径），因为该层的文件名不必
 *      以 Adapter 结尾（`backGesture.ts`、`toast.ts`）。它必须真被打进扫描集、命中数打到 stdout
 *      （`平台适配层豁免 N 处`），否则「豁免」会退化成「看不见」。
 * 所有被豁免的命中一律进 stdout 的豁免清单（`适配器豁免 N 处：<file>:<line> <detail>`），不静默消失。
 *
 * UI-PLATFORM-CAPABILITY：「theme/style 类文件」的口径是三选一 —— 路径含 `/theme/`；基名含
 *   Style / Theme / Tokens / Elevation / Palette / Shadow；文件里出现 style/token 装配标记
 *   （`StyleSheet.create(` / `useTokens(` / `styles.xxx`）。只在这些文件里判，是因为这些分支的后果
 *   就是**样式值**：平台身份被当成能力用时，web 端不抛错，只是静默少一个阴影 / 少一段安全区。
 *   比较字面量取 'web' / 'ios' / 'android'（题面主形态是 `!== 'web'`；`Platform.OS === 'android' ?
 *   StatusBar.currentHeight : 0` 是同一形态的另一半 —— 用平台身份猜「有没有状态栏」）。
 *
 * ─────────────────────── 棘轮（ratchet）基线：只对**新增**命中报错 ───────────────────────
 * 两条规则上线时，库里已有 11 处平台 API 裸调与 4 处能力误判（其中 3 处正是并行修复的目标）。
 * 一次性爆红等于让门禁不允许「代码处于被清理的过程中」，所以做法照
 * `refactor/build-modularization` 的 feec1a1（未声明依赖与模块边界改基线棘轮）：
 *   · 基线文件 `scripts/baselines/ui-layer-boundaries.json`，与 scripts/baselines/ 下既有两份同构
 *     （version / kind / updatedAt / owner / note / matchKey / entries）。
 *   · 匹配键 = rule + file + detail（**不含行号**：同文件里插删行时行号会漂，按行号匹配会把
 *     「挪了一行」误判成新增）；count = 该文件该 detail 允许的命中处数，多一处即失败；lines 仅供参考。
 *   · 命中基线 = 通过（打印「基线内（已知存量）」）；基线外新条目 = 失败 exit 1；
 *     条目已无对应命中 / count 虚高 = 打「基线过期」提示。**只提示，不改退出码**，避免基线腐化成
 *     永久豁免。
 *   · 条目缺 reason / owner / issue、count 非正整数、同键重复登记 → 工具故障 exit 2（基线不许糊弄）。
 *   · `--root` 指向别的树（负控临时目录）时默认**不带**基线（夹具树里没有 scripts/baselines/，
 *     也不该自带豁免）；`--no-baseline` 显式忽略基线 = 严格档（所有命中都算新增）。
 *
 * 已知未覆盖（写在这里免得被当成已覆盖）：
 *   · 别名导入：`const { BackHandler } = require('react-native')`、`import * as RN from 'react-native'`
 *     之后写 `RN.Alert.alert(...)` —— 调用点规则只认字面写法，别名与命名空间前缀都漏。用例里有一条
 *     断言这个「当前漏报」，不假装完备。
 *   · re-export 子规则只管 `export *`（re-export 壳：import 侧只有相对路径，不触发 import 规则，
 *     却让 presentation 间接拿到 expo-*）；具名 `export { kv } from '../../shell/adapters/…'` 同样漏。
 *   · `Platform.OS` 之外的能力误判（`Platform.select({ web: … })`、`navigator.userAgent` 判断）
 *     不在本规则内。
 *
 * 退出码：0 通过；1 有违规；2 工具故障（目录缺失 / 读不到 / 扫描集为空 / ViewModel 数量骤降）。
 * 违规输出：`<file>:<line>  <RULE-ID>  <说明>`（file 相对仓库根）。
 *
 * 用法：node scripts/check-ui-layer-boundaries.mjs [--root <dir>] [--no-stats]
 *   --root      指向另一棵树（负控测试用临时目录；缺省为本脚本所在仓库）
 *   --no-stats  不打印统计行（只留违规）
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { codeOnly, stripComments } from './check-architecture.mjs'

// ───────────────────────── 规则清单（可审：ID / 规范条款 / 含义） ─────────────────────────
export const RULES = [
  // 5 条：3 条职责边界（Issue #18）+ 2 条平台 API 裸调 / 能力误判（UI 主线防回流）。
  {
    id: 'UI-PRES-LEAK',
    spec: 'Issue #18 / D02 D05',
    text: 'presentation/ 不得直接 import expo-file-system / expo-document-picker / expo-sharing / expo-secure-store / expo-sqlite，也不得直接用 fetch( / localStorage / indexedDB（须经 ports 注入；适配器实现文件除外）',
  },
  {
    id: 'UI-VM-PURE',
    spec: 'Issue #18 / D02',
    text: 'presentation 的 *ViewModel.ts（纯函数）不得出现 react-native / expo / Platform.OS / Date.now / Math.random / fetch(（时间与副作用一律由事件和端口注入）',
  },
  {
    id: 'UI-ROUTE-NO-STORE',
    spec: 'Issue #18',
    text: 'app/**（路由）不得直接取 container.ports.features.*（复合根只许在装配层与屏幕内部使用，路由只渲染）',
  },
  {
    id: 'UI-PLATFORM-API',
    spec: 'UI 主线 / 平台适配收口',
    text: 'presentation/ 与 packages/ui-native/src/ 不得裸调平台 API（BackHandler / Alert / Share / Linking / Keyboard / StatusBar / Vibration / PermissionsAndroid / ToastAndroid / Dimensions / PixelRatio 与 expo-sharing / -clipboard / -haptics / -notifications / -device / -application），也不得 export * 自 shell/adapters（宿主能力须经 port 注入；*Port*.ts / *Adapter*.ts 与 infrastructure/platform/** 豁免，豁免清单打到 stdout）',
  },
  {
    id: 'UI-PLATFORM-CAPABILITY',
    spec: 'UI 主线 / 平台身份 vs 宿主能力',
    text: 'theme/style 类文件里不得用 Platform.OS 与平台身份字面量（web / ios / android）比较来决定样式或兜底值（要问「宿主有没有这个能力」，不要问「我在哪个平台」）',
  },
]

export const CONFIG = {
  presentationDir: 'apps/mobile/src/presentation',
  appDir: 'apps/mobile/app',
  viewModelName: /ViewModel\.tsx?$/,
  // UI-PRES-LEAK：presentation 里禁止直接引用的平台模块（前缀匹配，含 `expo-file-system/legacy` 这类子路径）
  platformModules: ['expo-file-system', 'expo-document-picker', 'expo-sharing', 'expo-secure-store', 'expo-sqlite'],
  // UI-PRES-LEAK：presentation 里禁止直接使用的全局/副作用 API（在「去注释 + 抹字面量」的代码上匹配）
  leakGlobals: [
    ['fetch(', /(?<![\w$.])fetch\s*\(/],
    ['localStorage', /(?<![\w$.])localStorage(?![\w$])/],
    ['indexedDB', /(?<![\w$.])indexedDB(?![\w$])/],
  ],
  // UI-VM-PURE：禁止的平台/框架依赖与直接副作用
  vmForbiddenModules: [
    ['react-native', (s) => s === 'react-native' || s.startsWith('react-native/')],
    ['expo', (s) => s === 'expo' || s.startsWith('expo/') || /^expo-/.test(s)],
  ],
  vmGlobals: [
    ['Platform.OS', /(?<![\w$.])Platform\s*\??\.\s*OS(?![\w$])/],
    ['Platform[', /(?<![\w$.])Platform\s*\??\.?\s*\[/],
    ['Date.now', /(?<![\w$.])Date\s*\.\s*now(?![\w$])/],
    ['Math.random', /(?<![\w$.])Math\s*\.\s*random(?![\w$])/],
    ['fetch(', /(?<![\w$.])fetch\s*\(/],
  ],
  // UI-ROUTE-NO-STORE：`ports.features`（含可选链 ports?.features）
  routeStore: /(?<![\w$])ports\s*\??\.\s*features(?![\w$])/,
  // 适配器实现文件：基名以 Port/Ports/Adapter/Adapters 结尾（区分大小写），或显式清单
  adapterName: /(?:Port|Ports|Adapter|Adapters)$/,
  explicitAdapters: [],
  // UI-PLATFORM-API：第二个扫描根（组件库）+ 口径 3 的平台适配层（存在才扫，命中全部按豁免记）
  uiNativeDir: 'packages/ui-native/src',
  platformInfraDir: 'apps/mobile/src/infrastructure/platform',
  // UI-PLATFORM-API / import 类（读原文）：react-native 里「裸调 = 把宿主能力写进 UI」的符号
  rnHostSymbols: [
    'BackHandler', 'Alert', 'Share', 'Linking', 'Keyboard', 'StatusBar',
    'Vibration', 'PermissionsAndroid', 'ToastAndroid', 'Dimensions', 'PixelRatio',
  ],
  // UI-PLATFORM-API / import 类（读原文）：expo-* 宿主能力包（整包引用即违规，含子路径）
  expoHostModules: [
    'expo-sharing', 'expo-clipboard', 'expo-haptics',
    'expo-notifications', 'expo-device', 'expo-application',
  ],
  // UI-PLATFORM-API / 调用点类（读 codeOnly 之后的文本）
  platformCallSites: [
    ['BackHandler', /(?<![\w$])BackHandler\s*\./],
    ['Alert.alert', /(?<![\w$])Alert\s*\.\s*alert\s*\(/],
    ['Alert.prompt', /(?<![\w$])Alert\s*\.\s*prompt\s*\(/],
    ['Share.share', /(?<![\w$])Share\s*\.\s*share\s*\(/],
    ['Linking.openURL', /(?<![\w$])Linking\s*\.\s*openURL\s*\(/],
    ['Linking.canOpenURL', /(?<![\w$])Linking\s*\.\s*canOpenURL\s*\(/],
    ['ToastAndroid', /(?<![\w$])ToastAndroid(?![\w$])/],
    ['Vibration', /(?<![\w$])Vibration(?![\w$])/],
  ],
  // UI-PLATFORM-API / 子规则：presentation 不得用 `export *` 把 shell/adapters 的实现整体转出去
  exportStarFrom: /\bexport\s+(?:type\s+)?\*\s*(?:as\s+[\w$]+\s*)?from\s*['"]([^'"]+)['"]/g,
  shellAdaptersPath: /(?:^|\/)shell\/adapters\//,
  // UI-PLATFORM-CAPABILITY：theme/style 类文件的判定（三选一）与 Platform.OS 比较形态
  themeStylePath: /(?:^|\/)theme\//,
  themeStyleName: /(?:^|[\\/])[^\\/]*(?:Style|Theme|Tokens?|Elevation|Palette|Shadow)[^\\/]*\.[cm]?[jt]sx?$/,
  styleMarkers: [/StyleSheet\s*\.\s*create\s*\(/, /useTokens\s*\(/, /(?<![\w$])styles\s*\./],
  platformIdentity: [
    /(?<![\w$])Platform\s*\??\.\s*OS\s*(?:===|!==|==|!=)\s*(['"])(web|ios|android)\1/g,
    /(['"])(web|ios|android)\1\s*(?:===|!==|==|!=)\s*Platform\s*\??\.\s*OS(?![.\w$])/g,
  ],
  // 扫描集下限：只防「目录改名 / 扫描空转导致门禁静默变绿」，不是为了卡文件数
  min: { presentation: 5, viewModel: 3, app: 2, uiNative: 2 },
}

// ───────────────────────── 源码解析 ─────────────────────────
const lineOf = (code, index) => {
  let n = 1
  for (let i = 0; i < index; i += 1) if (code.charCodeAt(i) === 10) n += 1
  return n
}

/** import / re-export / 动态 import / require 的字面量说明符（去注释后再匹配） */
const SPEC_PATTERNS = [
  /\bimport\s+(?:type\s+)?[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\bexport\s+(?:type\s+)?[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
]

/** 返回 [{ spec, line }]。注释里的示例 import 不算（type-only 也算，它同样是依赖边）。 */
export const parseImports = (source) => {
  const code = stripComments(source)
  const specs = []
  const seen = new Set()
  for (const re of SPEC_PATTERNS) {
    for (const m of code.matchAll(re)) {
      const specAt = m.index + m[0].lastIndexOf(m[1])
      if (seen.has(specAt)) continue
      seen.add(specAt)
      specs.push({ spec: m[1], line: lineOf(code, specAt) })
    }
  }
  return specs
}

// ───────────────────────── 仓库扫描 ─────────────────────────
class ToolFault extends Error {}

const toPosix = (p) => p.split(path.sep).join('/')

const walk = (dir, out = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full)
  }
  return out
}

export const scan = (root) => {
  const rel = (abs) => toPosix(path.relative(root, abs))
  const collect = (dir, { optional = false } = {}) => {
    const abs = path.join(root, dir)
    if (!fs.existsSync(abs)) {
      // 只有「口径 3 的平台适配层」允许不存在（别的树里可以还没有这一层）；
      // 其它扫描根缺失一律按工具故障，绝不在空集上跑绿。
      if (optional) return []
      throw new ToolFault(`扫描根缺少 ${dir}/：${root}`)
    }
    const files = walk(abs).map((full) => {
      let text
      try { text = fs.readFileSync(full, 'utf8') } catch (e) { throw new ToolFault(`读不到 ${rel(full)}：${e.message}`) }
      return { file: rel(full), text }
    })
    if (files.length === 0 && !optional) throw new ToolFault(`${dir}/ 下没有任何 ts/tsx 文件：守卫会在空集上跑绿`)
    return files
  }
  return {
    presentation: collect(CONFIG.presentationDir),
    app: collect(CONFIG.appDir),
    uiNative: collect(CONFIG.uiNativeDir),
    platformInfra: collect(CONFIG.platformInfraDir, { optional: true }),
  }
}

/** 适配器实现文件判定（口径见文件头） */
export const isAdapterFile = (file) => {
  const base = path.posix.basename(file)
  const stem = base.replace(/\.[cm]?[jt]sx?$/, '')
  return CONFIG.adapterName.test(stem) || CONFIG.explicitAdapters.includes(base)
}

// ───────────────────────── 规则实现 ─────────────────────────
const v = (rule, file, line, detail, msg) => ({ rule, file, line, detail, msg })

const globalHits = (code, list) => {
  const hits = []
  for (const [name, re] of list) {
    for (const m of code.matchAll(new RegExp(re.source, 'g'))) hits.push({ name, line: lineOf(code, m.index) })
  }
  return hits
}

const presentationRule = (files) => {
  const out = []
  const exempt = []
  for (const { file, text } of files) {
    const hits = []
    for (const { spec, line } of parseImports(text)) {
      const mod = CONFIG.platformModules.find((m) => spec === m || spec.startsWith(`${m}/`))
      if (mod) hits.push({ line, detail: mod, msg: `presentation 直接 import '${spec}'（平台能力须经端口注入，实现留在 *Port*.ts / *Adapter*.ts）` })
    }
    const code = codeOnly(text)
    for (const g of globalHits(code, CONFIG.leakGlobals)) {
      hits.push({ line: g.line, detail: g.name, msg: `presentation 直接使用 ${g.name}（须经端口注入 / 由调用方传入）` })
    }
    if (hits.length === 0) continue
    if (isAdapterFile(file)) {
      for (const h of hits) exempt.push(`${file}:${h.line} ${h.detail}`)
      continue
    }
    for (const h of hits) out.push(v('UI-PRES-LEAK', file, h.line, h.detail, h.msg))
  }
  return { out, exempt }
}

const viewModelRule = (files) => {
  const out = []
  const vms = files.filter(({ file }) => CONFIG.viewModelName.test(file))
  for (const { file, text } of vms) {
    for (const { spec, line } of parseImports(text)) {
      const hit = CONFIG.vmForbiddenModules.find(([, test]) => test(spec))
      if (hit) out.push(v('UI-VM-PURE', file, line, hit[0], `ViewModel 不得 import '${spec}'（纯函数：平台能力由调用方注入）`))
    }
    for (const g of globalHits(codeOnly(text), CONFIG.vmGlobals)) {
      out.push(v('UI-VM-PURE', file, g.line, g.name, `ViewModel 不得使用 ${g.name}（时间由事件携带 nowMs，随机/网络由端口注入）`))
    }
  }
  return { out, count: vms.length }
}

const routeRule = (files) => {
  const out = []
  for (const { file, text } of files) {
    const code = codeOnly(text)
    for (const m of code.matchAll(new RegExp(CONFIG.routeStore.source, 'g'))) {
      out.push(v('UI-ROUTE-NO-STORE', file, lineOf(code, m.index), 'container.ports.features', '路由直接取复合根的 features（store/用例图）：应交给屏幕或装配层，路由只渲染'))
    }
  }
  return out
}

// ───────────────── UI-PLATFORM-API / UI-PLATFORM-CAPABILITY ─────────────────
/** 口径 3：平台适配层（目录口径豁免，见文件头） */
export const isPlatformInfraFile = (file) => file.startsWith(`${CONFIG.platformInfraDir}/`)

/** theme/style 类文件判定（三选一，见文件头）：路径 /theme/、基名含样式词、文件内有 style/token 装配标记 */
export const isThemeStyleFile = (file, text) => {
  if (CONFIG.themeStylePath.test(file)) return true
  if (CONFIG.themeStyleName.test(file)) return true
  const code = codeOnly(text)
  return CONFIG.styleMarkers.some((re) => re.test(code))
}

/**
 * import 类必须读**原文**：说明符是字符串字面量，`codeOnly` / `blankCommentsAndStrings` 会把
 * `'react-native'` 抹成空白 —— 那种规则永不命中（guards.ts 的 DOM_IMPORT_RULES 就是为这个教训写的）。
 * 这里匹配整个 import 语句，再在子句（group 1）里找宿主符号。
 */
const RN_IMPORT = /\bimport\s+(?:type\s+)?([^'"`;]*?)\s*from\s*['"]react-native['"]/g

const symbolInClause = (clause, symbol) => new RegExp(`(?:^|[\\s{,])${symbol}(?![\\w$])`).test(clause)

const platformApiRule = ({ files, presentation }) => {
  const out = []
  const exempt = []
  const infraExempt = []
  const presSet = new Set(presentation.map((f) => f.file))
  for (const { file, text } of files) {
    const hits = []
    // ① import 类（原文）：react-native 的宿主符号
    for (const m of text.matchAll(new RegExp(RN_IMPORT.source, 'g'))) {
      const clause = m[1]
      const sym = CONFIG.rnHostSymbols.find((s) => symbolInClause(clause, s))
      if (sym) hits.push({ line: lineOf(text, m.index), detail: sym, msg: `直接 import { ${sym} } from 'react-native'（宿主能力须经端口注入，实现留在 *Port*.ts / *Adapter*.ts）` })
    }
    // ① import 类（原文）：expo-* 宿主能力包（含子路径 / type-only / require / 动态 import）
    for (const { spec, line } of parseImports(text)) {
      const mod = CONFIG.expoHostModules.find((m) => spec === m || spec.startsWith(`${m}/`))
      if (mod) hits.push({ line, detail: mod, msg: `直接 import '${spec}'（expo 宿主能力须经端口注入，实现留在 *Port*.ts / *Adapter*.ts）` })
    }
    // ② 调用点类（codeOnly 之后的文本：注释与字符串内容已抹成空白，行号不变）
    for (const g of globalHits(codeOnly(text), CONFIG.platformCallSites)) {
      hits.push({ line: g.line, detail: g.name, msg: `直接调用 ${g.name}（宿主能力须经端口注入，实现在适配器里）` })
    }
    // ③ 子规则：presentation 里 `export *` 自 shell/adapters（re-export 壳：import 侧只有相对路径）
    if (presSet.has(file)) {
      const code3 = stripComments(text)
      for (const m of code3.matchAll(new RegExp(CONFIG.exportStarFrom.source, 'g'))) {
        const spec = m[1]
        if (!CONFIG.shellAdaptersPath.test(spec)) continue
        hits.push({
          line: lineOf(code3, m.index),
          detail: 'export-star-shell-adapters',
          msg: `presentation 用 export * from '${spec}' 把适配器实现整体转出去（间接拿到宿主能力；改用具名导出或回到注入的 port）`,
        })
      }
    }
    if (hits.length === 0) continue
    // 豁免：口径 1/2（文件名）挂 UI-PRES-LEAK 的那张清单；口径 3（目录）单独一张
    if (isPlatformInfraFile(file)) {
      for (const h of hits) infraExempt.push(`${file}:${h.line} ${h.detail}`)
      continue
    }
    if (isAdapterFile(file)) {
      for (const h of hits) exempt.push(`${file}:${h.line} ${h.detail}`)
      continue
    }
    for (const h of hits) out.push(v('UI-PLATFORM-API', file, h.line, h.detail, h.msg))
  }
  return { out, exempt, infraExempt }
}

/**
 * UI-PLATFORM-CAPABILITY：这里必须读 `stripComments` 之后的文本 —— 要拿的是**字面量的值**
 * （'web' / 'ios' / 'android'），而 codeOnly 会把字面量内容抹空，规则就永不命中。
 */
const capabilityRule = (files) => {
  const out = []
  for (const { file, text } of files) {
    if (!isThemeStyleFile(file, text)) continue
    const code = stripComments(text)
    for (const re of CONFIG.platformIdentity) {
      for (const m of code.matchAll(new RegExp(re.source, 'g'))) {
        const lit = m[m.length - 1]
        out.push(v(
          'UI-PLATFORM-CAPABILITY',
          file,
          lineOf(code, m.index),
          `Platform.OS vs '${lit}'`,
          `theme/style 文件用平台身份（'${lit}'）代理宿主能力：该问「宿主有没有这个能力」，不是「我在哪个平台」`,
        ))
      }
    }
  }
  return out
}

// ───────────────────────── 棘轮（ratchet）基线 ─────────────────────────
/** 默认基线文件（相对仓库根）。见文件头「棘轮（ratchet）基线」。 */
export const BASELINE_PATH = 'scripts/baselines/ui-layer-boundaries.json'
/** 匹配键：rule + file + detail（不含行号 —— 同文件里插删行时行号会漂）。 */
const baselineKeyOf = (x) => `${x.rule}\u0000${x.file}\u0000${x.detail ?? ''}`

/**
 * 读并校验基线。任何「糊弄」都按工具故障抛错（exit 2）：
 * 缺 reason / owner / issue、count 不是正整数、同键重复登记 —— 都会让棘轮退化成永久豁免。
 */
export const loadBaseline = (root, file = BASELINE_PATH) => {
  const abs = path.isAbsolute(file) ? file : path.join(root, file)
  const relRaw = toPosix(path.relative(root, abs))
  const rel = relRaw.startsWith('..') ? toPosix(abs) : relRaw
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new ToolFault(`基线文件不存在：${rel}。棘轮要靠基线区分「存量」与「新增」，没有基线就判不出红线；恢复该文件，或显式加 --no-baseline（此时所有命中都算新增）`)
  }
  let data
  try { data = JSON.parse(fs.readFileSync(abs, 'utf8')) } catch (error) {
    throw new ToolFault(`基线文件 ${rel} 解析失败：${error.message}`)
  }
  const entries = Array.isArray(data.entries) ? data.entries : []
  const seen = new Set()
  entries.forEach((e, i) => {
    const at = `${rel} 第 ${i + 1} 条`
    if (!e.rule) throw new ToolFault(`${at} 缺 rule`)
    if (!e.file || /[*?]/.test(e.file)) throw new ToolFault(`${at} file 必须是精确路径（禁止通配）`)
    if (!Number.isInteger(e.count) || e.count < 1) throw new ToolFault(`${at} count 必须是正整数（允许的命中处数）`)
    if (typeof e.reason !== 'string' || e.reason.trim().length < 4) throw new ToolFault(`${at} 缺 reason（为什么允许这条存量）`)
    if (!e.owner) throw new ToolFault(`${at} 缺 owner（谁负责清）`)
    if (!e.issue) throw new ToolFault(`${at} 缺 issue（关联单号）`)
    const key = baselineKeyOf(e)
    if (seen.has(key)) throw new ToolFault(`${at} 重复条目（同一 rule+file+detail 只能登记一次，用 count 表示处数）`)
    seen.add(key)
  })
  return { file: rel, entries }
}

/**
 * 把命中集合与基线比对：known（基线内）/ fresh（基线外新增）/ stale（过期条目）。
 * 只决定「哪几处算新增」，不改任何规则。
 */
export const applyBaseline = (violations, entries) => {
  const slots = new Map()
  for (const e of entries) slots.set(baselineKeyOf(e), { entry: e, max: e.count, used: 0 })
  const known = []
  const fresh = []
  for (const x of violations) {
    const slot = slots.get(baselineKeyOf(x))
    if (slot && slot.used < slot.max) {
      slot.used += 1
      known.push(x)
      continue
    }
    fresh.push(x)
  }
  const stale = []
  for (const [, slot] of slots) {
    if (slot.used === 0) stale.push({ ...slot.entry, actual: 0, note: '已无对应命中（那处改掉了 / 文件挪走了）→ 请删除该条目' })
    else if (slot.used < slot.max) stale.push({ ...slot.entry, actual: slot.used, note: `声明 count=${slot.max} 但实际只剩 ${slot.used} 处 → 请把 count 下调到 ${slot.used}` })
  }
  return { known, fresh, stale, entries: entries.length }
}

// ───────────────────────── 主流程 ─────────────────────────
export const runCheck = (root) => {
  const { presentation, app, uiNative, platformInfra } = scan(root)
  const vm = viewModelRule(presentation)
  if (presentation.length < CONFIG.min.presentation) throw new ToolFault(`presentation 只有 ${presentation.length} 个文件（< ${CONFIG.min.presentation}）：扫描范围异常`)
  if (vm.count < CONFIG.min.viewModel) throw new ToolFault(`*ViewModel.ts 只有 ${vm.count} 个（< ${CONFIG.min.viewModel}）：扫描范围异常，守卫可能在空转`)
  if (app.length < CONFIG.min.app) throw new ToolFault(`app 只有 ${app.length} 个文件（< ${CONFIG.min.app}）：扫描范围异常`)
  if (uiNative.length < CONFIG.min.uiNative) throw new ToolFault(`${CONFIG.uiNativeDir}/ 只有 ${uiNative.length} 个文件（< ${CONFIG.min.uiNative}）：UI-PLATFORM-API 的组件库扫描根异常`)
  const prs = presentationRule(presentation)
  const route = routeRule(app)
  // UI-PLATFORM-API 扫三个根：presentation + 组件库 + 平台适配层（后者命中全部进豁免清单）
  const api = platformApiRule({ files: [...presentation, ...uiNative, ...platformInfra], presentation })
  const capability = capabilityRule([...presentation, ...uiNative])
  const violations = [...prs.out, ...vm.out, ...route, ...api.out, ...capability]
  const perRule = Object.fromEntries(RULES.map((r) => [r.id, violations.filter((x) => x.rule === r.id).length]))
  return {
    violations,
    stats: {
      files: presentation.length + app.length + uiNative.length + platformInfra.length,
      presentation: presentation.length,
      viewModel: vm.count,
      app: app.length,
      uiNative: uiNative.length,
      platformInfra: platformInfra.length,
      perRule,
      exempt: prs.exempt,
      apiExempt: api.exempt,
      infraExempt: api.infraExempt,
    },
  }
}

export const main = (args = process.argv.slice(2), io = { out: console.log, err: console.error }) => {
  const at = args.indexOf('--root')
  const root = path.resolve(at === -1 ? path.join(path.dirname(fileURLToPath(import.meta.url)), '..') : (args[at + 1] ?? ''))
  const noStats = args.includes('--no-stats')
  // 棘轮：--root 指向别的树（负控夹具）时默认不带基线（夹具树里没有 scripts/baselines/，也不该自带豁免）
  const baselineAt = args.indexOf('--baseline')
  const explicitBaseline = baselineAt === -1 ? null : path.resolve(args[baselineAt + 1] ?? '')
  const useBaseline = !args.includes('--no-baseline') && (explicitBaseline !== null || at === -1)
  let result
  try {
    result = runCheck(root)
  } catch (error) {
    if (error instanceof ToolFault) { io.err(`check:ui-layers 工具故障（exit 2）：${error.message}`); return 2 }
    throw error
  }
  const { violations, stats } = result
  let baseline = { file: null, entries: [] }
  let applied = { known: [], fresh: violations, stale: [], entries: 0 }
  if (useBaseline) {
    try {
      baseline = loadBaseline(root, explicitBaseline ?? BASELINE_PATH)
    } catch (error) {
      if (error instanceof ToolFault) { io.err(`check:ui-layers 工具故障（exit 2）：${error.message}`); return 2 }
      throw error
    }
    applied = applyBaseline(violations, baseline.entries)
  }
  const fresh = applied.fresh
  const byPos = (a, b) => a.file.localeCompare(b.file) || a.line - b.line
  // 违规行（只打基线外的新增）：`<file>:<line>  <RULE>  <说明>`
  for (const x of [...fresh].sort(byPos)) io.err(`${x.file}:${x.line}  ${x.rule}  ${x.msg}`)
  if (!noStats) {
    io.out(`check:ui-layers 规则 ${RULES.length} 条；扫描 ${stats.files} 个文件（presentation ${stats.presentation}，ViewModel ${stats.viewModel}，app ${stats.app}，ui-native ${stats.uiNative}，platform ${stats.platformInfra}）`)
    io.out(`  各规则命中（含基线内）：${JSON.stringify(stats.perRule)}`)
    io.out(`  适配器豁免 ${stats.exempt.length + stats.apiExempt.length} 处：${stats.exempt.length + stats.apiExempt.length === 0 ? '无' : [...stats.exempt, ...stats.apiExempt].join(', ')}`)
    io.out(`  平台适配层豁免 ${stats.infraExempt.length} 处：${stats.infraExempt.length === 0 ? '无' : stats.infraExempt.join(', ')}`)
    if (useBaseline) io.out(`  棘轮基线 ${baseline.file}：条目 ${baseline.entries.length} 条，命中 ${applied.known.length} 处，过期 ${applied.stale.length} 条`)
    else io.out('  棘轮基线：未启用（--no-baseline 或 --root 指向别的树）—— 所有命中都按新增判')
  }
  // 基线内（已知存量）只列位置 + owner，不混进「违规行」，免得被当成红线误读。
  if (applied.known.length > 0) {
    io.out(`  基线内（已知存量，见 ${baseline.file}）：${applied.known.length} 处`)
    for (const x of [...applied.known].sort(byPos)) io.out(`    ~ ${x.rule} @ ${x.file}:${x.line}（${x.detail}，owner=${(baseline.entries.find((e) => baselineKeyOf(e) === baselineKeyOf(x)) ?? {}).owner ?? '-'}）`)
  }
  if (applied.stale.length > 0) {
    io.out(`⚠ 基线过期 ${applied.stale.length} 条（只提示，不改判定）：这些条目已经对不上现状，请删掉或下调 count，否则基线会腐化成永久豁免`)
    for (const s of applied.stale) io.out(`    ${s.rule} @ ${s.file}（${s.detail}）：${s.note}`)
  }
  if (fresh.length > 0) { io.err(`check:ui-layers FAIL：基线外新增 ${fresh.length} 处违规（共命中 ${violations.length} 处，其中基线内 ${applied.known.length} 处）—— exit 1`); return 1 }
  if (!noStats) io.out('check:ui-layers PASS')
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main() } catch (error) { console.error(`check:ui-layers 工具故障（exit 2）：${error.stack ?? error}`); process.exitCode = 2 }
}
