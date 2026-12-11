/**
 * 组件库的**静态守卫**（只处理源码文本，不碰文件系统、不碰 react-native）。
 *
 * 为什么放在源码里而不是只写在用例里：这几条都是「写代码时最容易破的约定」，
 * 用例里现写一遍扫描器的话，扫描器本身没有负向对照就没人信 —— 所以扫描器是被测代码，
 * 用例给它同时喂合规样本与**故意违规样本**（tests/unit/w8-18-rn-presentation-vm.test.mjs、
 * tests/unit/w11-05-ui-native-real.test.mjs）。
 *
 * 四条：
 *   scanTestIdSources     —— 禁止 testID 内联字面量（必须来自 TEST_IDS，否则全表唯一性无从保证）
 *   scanInteractiveTestIds —— 交互组件（Pressable / TextInput / Button）所在文件必须出现 testID
 *   scanForbiddenDomApis  —— 组件零 DOM：不许 document / window / localStorage / HTML 标签 / innerHTML
 *   scanListImplementation —— 列表必须是 FlashList，不许退回 FlatList（W11-05 新增）
 *
 * W11-05 为什么扩了 scanForbiddenDomApis：删掉 `src/types/react-native.d.ts` 那份假桩以后，
 * 本包检查的是**真 RN 类型**，于是「DOM 是不是漏进来」不再由「模块解析不到」兜底 ——
 * 根 tsconfig 带 DOM lib，`HTMLElement` / `Document` / `MouseEvent` 这些类型过去在真 RN 类型
 * 在场时是可以写进来的（编译期不红、真机 ReferenceError）。所以规则从「调用点」（document.x）
 * 扩到「引用面」（DOM 全局类型、DOM 事件类型、react-dom / react-native-web 这类 Web 渲染器 import）。
 * 类型层还有第二道防线：packages/ui-native/tsconfig.json 的 `lib` 不含 DOM。
 */

import { TEST_ID_PREFIX } from './testIDs.js'

export interface SourceFile {
  readonly file: string
  readonly source: string
}

export interface GuardFinding {
  readonly kind: string
  readonly file: string
  readonly line: number
  readonly detail: string
}

const lineOf = (source: string, index: number): number => {
  let line = 1
  for (let i = 0; i < index; i += 1) {
    if (source.charCodeAt(i) === 10) {
      line += 1
    }
  }
  return line
}

/**
 * 抹掉注释与字符串内容（保留行号）：避掉两类假红 ——
 *   1. 注释里写「这里不许用 window」；
 *   2. 用户可见文案里出现 "document" 之类的词。
 * 字符串里的 `${…}` 不做特殊处理（本包组件不拼字符串表达式）。
 */
export const blankCommentsAndStrings = (source: string): string => {
  let out = ''
  let i = 0
  let quote = ''
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (quote) {
      if (ch === '\\' && i + 1 < source.length) {
        out += '  '
        i += 2
        continue
      }
      if (ch === quote) {
        quote = ''
        out += ch
        i += 1
        continue
      }
      out += ch === '\n' ? '\n' : ' '
      i += 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      const stop = end === -1 ? source.length : end + 2
      out += source.slice(i, stop).replace(/[^\n]/g, ' ')
      i = stop
      continue
    }
    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i)
      const stop = end === -1 ? source.length : end
      out += ' '.repeat(stop - i)
      i = stop
      continue
    }
    out += ch
    i += 1
  }
  return out
}

const TEST_ID_ATTR = /testID\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*([^}]*?)\s*\})/g

/**
 * 只允许 `testID={TEST_IDS.x.y}` / `testID={itemTestId(...)}` / `testID={props.testID}` 这类表达式，
 * 出现字符串字面量（含模板字面量）即违规：字面量一多，全表唯一性就退化成「靠自觉」。
 */
export const scanTestIdSources = (sources: readonly SourceFile[]): GuardFinding[] => {
  const findings: GuardFinding[] = []
  for (const { file, source } of sources) {
    // 先抹掉注释与字符串内容：否则「文档/错误文案里提到 testID="x"」会被误判成违规。
    // 注意 JSX 的 testID="w8.x" 抹完变成 testID="   "（引号保留），仍然会被下面判成内联字面量 ——
    // 也就是说这一步只去假红，不放宽规则（用例里有对应对照）。
    const scanned = blankCommentsAndStrings(source)
    TEST_ID_ATTR.lastIndex = 0
    let match = TEST_ID_ATTR.exec(scanned)
    while (match !== null) {
      const literal = match[1] ?? match[2]
      const expression = match[3]
      if (literal !== undefined) {
        findings.push({
          kind: 'testid-inline-literal',
          file,
          line: lineOf(source, match.index),
          detail: 'testID 是内联字面量，必须改成 TEST_IDS 常量或 itemTestId()',
        })
      } else if (expression !== undefined && expression.startsWith('`')) {
        findings.push({
          kind: 'testid-inline-literal',
          file,
          line: lineOf(source, match.index),
          detail: 'testID 用了模板字面量，必须走 itemTestId()',
        })
      }
      match = TEST_ID_ATTR.exec(scanned)
    }
  }
  return findings
}

/** 交互原语出现在文件里、却整个文件没有 testID → 读屏与脚本都定位不到（11 §6.1） */
const INTERACTIVE_USAGE = /<(Pressable|TextInput)\b|from '(?:\.\.\/)+components\/Button\.js'/

export const scanInteractiveTestIds = (sources: readonly SourceFile[]): GuardFinding[] => {
  const findings: GuardFinding[] = []
  for (const { file, source } of sources) {
    const code = blankCommentsAndStrings(source)
    const usage = INTERACTIVE_USAGE.exec(code)
    if (usage === null) {
      continue
    }
    if (!/testID/.test(code)) {
      findings.push({
        kind: 'testid-missing',
        file,
        line: lineOf(code, usage.index),
        detail: `用到 ${usage[1] ?? 'Button'} 但文件里没有任何 testID`,
      })
    }
  }
  return findings
}

/**
 * 零 DOM：RN 里没有 DOM，出现这些符号说明有人把 Web 组件（或 Web 的写法）搬进来了 ——
 * 那种代码在 RN 上不是"降级"，是直接 ReferenceError。
 *
 * 两组规则：
 *   A. **调用点**（浏览器 API 被真的调用了）：document.getElementById / window.innerWidth /
 *      localStorage.setItem / addEventListener / innerHTML / JSX 里的 HTML 标签。
 *   B. **引用面**（W11-05 补的）：真 RN 类型在场之后，Web 侧的类型与渲染器可以"编译得过"——
 *      `HTMLElement` / `Document` / `Window` / `MouseEvent` 这些类型来自 TypeScript 的 DOM lib，
 *      `react-dom` / `react-native-web` 是能在 node_modules 里解析到的包（Web 树在用）。
 *      A 组管不到它们（它们没有调用点、也不是 HTML 标签），所以必须单独列规则。
 *      这一组的假红风险靠 `blankCommentsAndStrings` 挡：注释与文案里提到这些词不算违规。
 */
const DOM_RULES: readonly (readonly [string, RegExp])[] = [
  // 只认全局裸标识符：前面是 `.` 的是业务对象的 `document` 字段（如 inspection.document），不是 window.document
  ['document', /(?<![.\w$])document\s*[.[]/],
  ['window', /\bwindow\s*[.[]/],
  ['localStorage', /\blocalStorage\b/],
  ['sessionStorage', /\bsessionStorage\b/],
  ['indexedDB', /\bindexedDB\b/],
  ['navigator', /\bnavigator\s*[.[]/],
  ['html-tag', /<\/?(?:div|span|p|section|button|input|ul|li)\b/],
  ['innerHTML', /\bdangerouslySetInnerHTML\b|\binnerHTML\b/],
  ['getElementById', /\bgetElementById\b|\bquerySelector\b/],
  // RN 自己的订阅 API（BackHandler / Keyboard / AppState / Linking / Dimensions 等）也叫 addEventListener，
  // 但不是 DOM；接收者是这些名字时放行，其余（window / document / 元素变量 / 裸调用）仍命中
  [
    'addEventListener',
    /(?<!\b(?:BackHandler|Keyboard|AppState|Linking|Dimensions|NativeEventEmitter|Appearance)\s*\.\s*)\baddEventListener\b/,
  ],
  // ── B 组：引用面（W11-05） ──
  ['web-renderer', /\bfrom\s+['"]react-dom(?:\/(?:client|server))?['"]|\brequire\(\s*['"]react-dom/],
  ['rn-web-shim', /\bfrom\s+['"]react-native-web(?:\/[^'"]*)?['"]/],
  ['react-dom-global', /\bReactDOM\b/],
  [
    'dom-global-type',
    /\b(?:HTMLElement|HTMLDivElement|HTMLInputElement|HTMLTextAreaElement|HTMLButtonElement|HTMLCanvasElement|HTMLLinkElement|CSSStyleDeclaration|NodeList|Document|Window)\b/,
  ],
  ['dom-event-type', /\b(?:MouseEvent|KeyboardEvent|PointerEvent|WheelEvent|DragEvent|InputEvent)\b/],
  ['location', /\blocation\s*[.[]/],
]

/**
 * import 类规则要读**原文**，不能读 `blankCommentsAndStrings` 之后的文本：
 * 说明符本身是字符串字面量，抹掉之后 `react-dom` / `react-native-web` 这两个词就变成空白了
 * —— 那种"规则写了但永远不命中"的守卫比没有守卫更糟（它给了一条假的"已挡住"）。
 */
const DOM_IMPORT_RULES: readonly (readonly [string, RegExp])[] = [
  ['web-renderer', /\bfrom\s+['"]react-dom(?:\/(?:client|server))?['"]|\brequire\(\s*['"]react-dom(?:\/[^'"]*)?['"]/],
  ['rn-web-shim', /\bfrom\s+['"]react-native-web(?:\/[^'"]*)?['"]/],
]

/**
 * 某个源文件里从 `react-native` 显式 import 的名字集合（含 `type X` 与 `X as Y` 的本地名）。
 * 读**原文**（说明符是字符串字面量，blankCommentsAndStrings 会把它抹掉）。
 * 用途：RN 导出了与 DOM lib 同名的类型（KeyboardEvent 等），来源是 RN 时不算 DOM 引用。
 */
const reactNativeImportedNames = (source: string): Set<string> => {
  const names = new Set<string>()
  const importRe = /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]react-native['"]/g
  for (const m of source.matchAll(importRe)) {
    for (const raw of (m[1] ?? '').split(',')) {
      const part = raw.trim().replace(/^type\s+/, '')
      if (part === '') continue
      const local = part.split(/\s+as\s+/)
      names.add((local[1] ?? local[0] ?? '').trim())
    }
  }
  return names
}

export const scanForbiddenDomApis = (sources: readonly SourceFile[]): GuardFinding[] => {
  const findings: GuardFinding[] = []
  for (const { file, source } of sources) {
    let code = blankCommentsAndStrings(source)
    const rnImported = reactNativeImportedNames(source)
    // #187：同名不等于 DOM。仅识别从 react-native 显式导入的绑定，
    // RN KeyboardEvent 是原生类型：仅从 react-native 显式 import 的同名事件/全局类型被排除，未导入全局仍会命中。
    // 其它接收者、裸全局与从别处导入的同名符号仍由原规则检查。
    for (const match of source.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]react-native['"]/g)) {
      for (const field of match[1].split(',')) {
        const binding = field.trim().replace(/^type\s+/, '').split(/\s+as\s+/)
        const original = binding[0]
        const local = binding[1] ?? original
        if (!/^[A-Za-z_$][\w$]*$/.test(local)) continue
        if (original === 'AccessibilityInfo') {
          const eventCall = new RegExp(`\\b${local}\\s*\\.\\s*addEventListener\\b`, 'g')
          code = code.replace(eventCall, (text) => text.replace('addEventListener', 'nativeSubscription'))
        }
      }
    }
    for (const [name, pattern] of DOM_RULES) {
      const match = pattern.exec(code)
      if (match !== null) {
        // 事件/全局类型：名字是从 react-native 显式 import 的，就是 RN 的同名类型，不是 DOM lib 的
        if ((name === 'dom-event-type' || name === 'dom-global-type') && rnImported.has(match[0].trim())) continue
        findings.push({
          kind: 'dom-api',
          file,
          line: lineOf(code, match.index),
          detail: `${name}: ${match[0].trim()}`,
        })
      }
    }
    for (const [name, pattern] of DOM_IMPORT_RULES) {
      const match = pattern.exec(source)
      if (match !== null) {
        findings.push({
          kind: 'dom-api',
          file,
          line: lineOf(source, match.index),
          detail: `${name}: ${match[0].trim()}`,
        })
      }
    }
  }
  return findings
}

/**
 * 列表实现守卫（W11-05）：**唯一允许的列表实现是 `@shopify/flash-list` 的 FlashList**。
 *
 * 为什么它必须是一条守卫而不是 review 里的口头约定：
 *   · 退回 `FlatList` 不会让任何测试变红 —— 它编译得过、跑得起来、行为"看起来一样"，
 *     直到 500 条消息之后掉帧、或者流式更新时滚动位置乱跳，才发现回收与锚点契约没了；
 *   · 反过来，FlashList 的 `maintainVisibleContentPosition` / `drawDistance` 这些参数名与
 *     FlatList 不同形，混着写会出现「参数被静默忽略」——那是最难查的一种。
 * 判定：任何一个源文件里出现 `FlatList` 标识符即违规（注释/字符串先被抹掉，不会假红）；
 * `components/List.tsx` 作为唯一实现点，还必须真的 import 了 `@shopify/flash-list` 并渲染 `<FlashList`。
 */
export const LIST_IMPL_PACKAGE = '@shopify/flash-list'

const FLAT_LIST_SYMBOL = /\bFlatList\b/
const FLASH_LIST_IMPORT = /from\s+['"]@shopify\/flash-list['"]/
const FLASH_LIST_TAG = /<FlashList\b/

export const scanListImplementation = (sources: readonly SourceFile[]): GuardFinding[] => {
  const findings: GuardFinding[] = []
  for (const { file, source } of sources) {
    const code = blankCommentsAndStrings(source)
    const flat = FLAT_LIST_SYMBOL.exec(code)
    if (flat !== null) {
      findings.push({
        kind: 'flatlist-instead-of-flashlist',
        file,
        line: lineOf(code, flat.index),
        detail: `列表实现必须是 ${LIST_IMPL_PACKAGE} 的 FlashList；FlatList 已被取代（回收/锚点契约不同形）`,
      })
    }
    if (file.endsWith('components/List.tsx')) {
      // import 说明符在字符串里，blankCommentsAndStrings 会把它抹掉 —— 这一条读原文
      if (!FLASH_LIST_IMPORT.test(source)) {
        findings.push({
          kind: 'flashlist-missing',
          file,
          line: 1,
          detail: `唯一实现点没有 import ${LIST_IMPL_PACKAGE}`,
        })
      }
      const tag = FLASH_LIST_TAG.exec(code)
      if (tag === null) {
        findings.push({
          kind: 'flashlist-missing',
          file,
          line: 1,
          detail: '唯一实现点没有渲染 <FlashList />',
        })
      }
    }
  }
  return findings
}

/** 组件树的统一前缀检查用：某个字符串是否以本库前缀开头 */
export const isOwnTestId = (value: string): boolean => value.startsWith(`${TEST_ID_PREFIX}.`)
