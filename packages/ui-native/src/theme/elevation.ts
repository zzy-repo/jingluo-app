/**
 * 阴影的唯一派生口：同一份「阴影参数」按**宿主阴影能力**派生出**一套**该宿主能正确渲染的 style。
 *
 * 为什么需要它：`shadow*` 五件套（shadowColor / shadowOffset / shadowOpacity / shadowRadius）与
 * `elevation` 属于 RN 原生管线，CSS 的 `boxShadow` 属于 Web（DOM）管线 —— 调用方只写一份参数
 * （偏移 / 不透明度 / 半径 / Android 档位），由本模块决定当前宿主该拿哪一套。约 20 处调用
 * （`ChatDrawer` 的「开启新对话」、`ChatSettingsSheet` 的弹层与缩略图、`Toast`、`Tooltip`、
 * `Menu` / `Select` / `Modal` / `HoverCard` 的浮层……）。
 *
 * ── 为什么是「只给一套」而不是「两套一起给」（双层阴影事故，2026-11 实测） ──
 * 上一轮的本文件同时产出五件套与 `boxShadow`，理由写在当时的注释里：「`react-native-web` **不渲染**
 * shadow* 五件套」。这句话是错的。`react-native-web@0.21.4` 的
 * `dist/exports/StyleSheet/preprocess.js` 会把五件套**翻译成同一条 `box-shadow`**，而且在同一个
 * 属性上把自己翻译出来的那段**拼在调用方给的值后面**：
 *     `nextStyle.boxShadow = boxShadow ? value + ", " + nextStyle.boxShadow : value`
 * 于是浏览器里同一个元素拿到两段投影（实测「开启新对话」按钮）：
 *     `rgba(97,102,107,0.09) 0px 2px 2px 0px, rgba(97,102,107,0.09) 0px 2px 1px 0px`
 * 前者是派生口给的 `boxShadow`（blur = radius × 2），后者是 RNW 拿 `shadowRadius` 1:1 翻译的 ——
 * 也就是「Web 双层阴影」。结论：两套写法在同一个宿主上**会互相叠加**，派生口必须先问清
 * 「这个宿主吃哪一套」，只给一套。
 *
 * ── 四种宿主 → 三档能力（判定见 `shadowHostCapability()`，一律是**能力探测**，不是平台身份） ──
 *   1. 浏览器 / react-native-web（DOM 宿主）：五件套被翻译成 `box-shadow` 拼进 `boxShadow`
 *      → 两套是同一条属性的两段 → **只给 `boxShadow`**（给五件套 = 双层）。
 *   2. 原生新架构 RN ≥ 0.76（Fabric）：`boxShadow` 会画，新架构下的 shadow* / `elevation` 也会画
 *      → 同样只能留一套 → 留 RN 自己那套（五件套 + `elevation`）、**不给 `boxShadow`**。
 *   3. 旧架构原生 / RN < 0.76：`boxShadow` 属性被直接忽略 → 给五件套 + `elevation`，无叠加。
 *   4. iOS 原生：只认五件套，`elevation` 是 no-op → 给五件套 + `elevation`（与 2/3 同形）。
 * 三档语义：`css-box-shadow` / `native-dual-model` / `native-legacy`。后两档产物相同，差别只在
 * 「为什么不给 `boxShadow`」：一个是「给了就叠第二层」，一个是「根本不认」。把理由分开记在判定口上，
 * 是为了将来若要给某一档单独裁属性（例如担心 Android 新架构 shadow* 与 elevation 双画）有现成位置，
 * 而不是在两个分支里各写一句悄悄话。
 *
 * ── 为什么不用 `Platform.OS` 分叉 ──
 * `Platform.OS === 'web' ? … : …` 是拿**平台身份**代理**宿主能力**：跑在浏览器里的 Android 模拟端
 * 长着 Android 的身份、宿主却是 DOM，按身份分叉就会让它拿到 `elevation`（RNW 忽略）却丢
 * `boxShadow`（DOM 认）—— 阴影整档消失。同理这里也不列「iOS 用什么、Android 用什么」的名单，
 * 判定只读两个运行时特征：
 *   · 全局有没有 `document` 句柄 → 宿主是 DOM（浏览器 / RNW），走 CSS 管线（判定口 `isDomHost()`）；
 *   · `globalThis.nativeFabricUIManager` 存在 + `Platform.constants.reactNativeVersion ≥ 0.76`
 *     → 宿主是能画 `boxShadow` 的原生新架构渲染器。
 * 零 DOM 口径没破：这里只**读** `globalThis` 上有没有那个句柄，不调用任何 DOM API、不 import
 * `react-dom` / `react-native-web`，`guards.ts` 的 `scanForbiddenDomApis` 仍然通过；
 * `packages/ui-native/tsconfig.json` 的 `lib` 也不含 DOM（句柄类型是本文件自己声明的形状）。
 *
 * CSS 的 blur 与 RN 的 `shadowRadius` 不是同一个量：仓库既有换算口径是 `shadowRadius ≈ blur / 2`
 * （见 `tokens.shadow.popover` 的注释，`0 12px 32px` → radius 16）。这里沿用它，反向还原
 * `blur = shadowRadius × 2`，所以 Web 上的投影与旧版 CSS 同源（`0 2px 2px` → radius 1）。
 */
import { Platform } from 'react-native'

import type { ShadowToken } from './tokens.js'

/** CSS 管线宿主（浏览器 / react-native-web）的产物：**只有** `boxShadow`，不给五件套。 */
export interface CssShadowStyle {
  readonly boxShadow: string
}

/**
 * RN 原生管线的产物：`shadow*` 五件套 + `elevation`。
 * 两者不是「两套阴影」而是 RN 自己的一对：iOS 认五件套、Android 认 `elevation`，各平台取自己那个。
 */
export interface NativeShadowStyle {
  readonly shadowColor: string
  readonly shadowOffset: { readonly width: number; readonly height: number }
  readonly shadowOpacity: number
  readonly shadowRadius: number
  readonly elevation: number
}

/**
 * 一条阴影的可渲染产物：两套写法**互斥**，派生口按宿主能力二选一。
 * 契约不变：仍是「可以直接展开进 style 的对象」，所以调用方一行都不用改。
 */
export type ElevationStyle = CssShadowStyle | NativeShadowStyle

/** 一条阴影的输入参数（`shadowRadius` 语义与 RN 一致：CSS blur 的一半）。 */
export interface ElevationInput {
  /** `#rrggbb` 或 `rgba(...)`；只影响投影颜色，不影响本体 */
  readonly color: string
  readonly offsetWidth?: number
  readonly offsetHeight: number
  /** RN 的 `shadowRadius`（= CSS blur / 2） */
  readonly radius: number
  readonly opacity: number
  /** Android 的 elevation 档位，必须显式给（Android 不认 `shadowOpacity`） */
  readonly elevation: number
}

/** `#rrggbb` → `rgba(r, g, b, a)`；已是 `rgba(...)` 的按传入 alpha 重写（保持同一份真源）。 */
const withAlpha = (color: string, alpha: number): string => {
  const hex = /^#([0-9a-fA-F]{6})$/.exec(color)
  if (hex !== null) {
    const value = hex[1] as string
    const r = Number.parseInt(value.slice(0, 2), 16)
    const g = Number.parseInt(value.slice(2, 4), 16)
    const b = Number.parseInt(value.slice(4, 6), 16)
    return `rgba(${r}, ${g}, ${b}, ${alpha})`
  }
  const rgba = /^rgba?\(([^)]+)\)$/.exec(color)
  if (rgba !== null) {
    const [r, g, b] = (rgba[1] as string).split(',').map((part) => part.trim())
    return `rgba(${r}, ${g}, ${b}, ${alpha})`
  }
  return color
}

/** RN 从 0.76 起在新架构上认 `boxShadow`；更早的渲染器 / 旧架构会直接忽略它。 */
const BOX_SHADOW_MIN_RN_MINOR = 76

/**
 * 宿主阴影能力三档（`shadowHostCapability()` 的取值）。
 *
 *   · `css-box-shadow`    —— 宿主用 CSS 管线画阴影（浏览器 / RNW）：五件套被翻译成 `box-shadow`，
 *                            与派生口给的 `boxShadow` 是**同一条属性的两段** → 只给 `boxShadow`。
 *   · `native-dual-model` —— 原生新架构 RN ≥ 0.76：`boxShadow` 与 RN 自己的 shadow* / `elevation`
 *                            都会画 → 只留 RN 自己那套，不给 `boxShadow`。
 *   · `native-legacy`     —— 旧架构 / RN < 0.76 原生 / iOS：`boxShadow` 被忽略或本来就只认五件套
 *                            → 五件套 + `elevation`。
 */
export type ShadowHostCapability = 'css-box-shadow' | 'native-dual-model' | 'native-legacy'

/** `globalThis` 上可能存在的宿主句柄（本包 `lib` 不含 DOM，所以形状由这里自己声明）。 */
type HostGlobals = {
  /** DOM 宿主才有；只看有没有，不调用 */
  readonly document?: { readonly createElement?: unknown }
  /** RN 新架构原生渲染器才有 */
  readonly nativeFabricUIManager?: unknown
}

const hostGlobals = (): HostGlobals => globalThis as unknown as HostGlobals

/**
 * 宿主是不是「DOM 渲染器」（浏览器 / react-native-web）？
 *
 * 只看全局有没有 `document` 句柄 —— 这是「渲染/布局/阴影由 DOM + CSS 管线负责」的必要条件，
 * 与平台身份无关（浏览器里的“Android 模拟端”身份是 android，但这里返回 true，正是我们要的结果）。
 *
 * 这是本仓库**宿主能力探测的唯一真源**：`shadowHostCapability()` 用它区分「阴影走 CSS 还是原生」，
 * 屏幕层（`ChatWorkbench` 的底部安全区兜底、`WalletScreen` 的「在哪儿打开」文案）也直接问它 ——
 * 那些分支真正需要知道的是「宿主是不是浏览器」，而不是「`Platform.OS` 等于哪个字符串」。
 */
export const isDomHost = (): boolean => hostGlobals().document !== undefined

/** `Platform.constants.reactNativeVersion`（Web 上没有常量表，取不到即视为旧版渲染器）。 */
const reactNativeVersion = (): { readonly major: number; readonly minor: number } | undefined => {
  const constants = Platform.constants as unknown as
    | { readonly reactNativeVersion?: { readonly major?: number; readonly minor?: number } }
    | undefined
  const version = constants?.reactNativeVersion
  if (version === undefined) return undefined
  return { major: version.major ?? 0, minor: version.minor ?? 0 }
}

/**
 * 当前宿主的阴影能力（派生口唯一的判定函数）。
 *
 * 顺序有意义：先问 DOM（CSS 管线），再问原生新架构，剩下的都是旧架构原生。
 * 三个分支的产物见 `elevationStyle()`；这里是**能力探测**，不读 `Platform.OS`。
 */
export const shadowHostCapability = (): ShadowHostCapability => {
  if (isDomHost()) return 'css-box-shadow'
  const fabric = hostGlobals().nativeFabricUIManager
  if (fabric === undefined || fabric === null) return 'native-legacy'
  const version = reactNativeVersion()
  if (version === undefined) return 'native-legacy'
  const recognizesBoxShadow = version.major > 0 || version.minor >= BOX_SHADOW_MIN_RN_MINOR
  return recognizesBoxShadow ? 'native-dual-model' : 'native-legacy'
}

/**
 * 同一组参数还原成 CSS 的 `box-shadow`（blur = `radius` × 2，与 tokens 注释的换算相反）；
 * `opacity` / 偏移 / 半径全为 0 时按「无阴影」给 `none`。
 */
const toBoxShadow = (input: ElevationInput): string => {
  const width = input.offsetWidth ?? 0
  const { color, opacity, radius, offsetHeight } = input
  if (opacity === 0 && width === 0 && offsetHeight === 0 && radius === 0) return 'none'
  return `${width}px ${offsetHeight}px ${radius * 2}px ${withAlpha(color, opacity)}`
}

/**
 * 一条阴影 → 当前宿主能正确渲染的**一套** style 片段。
 *
 * 同一份参数只输出一条阴影：CSS 宿主（浏览器 / RNW）拿 `boxShadow`，其余宿主拿 RN 自己那套
 * （五件套 + `elevation`）。两套同时给就是双层阴影，见文件头。
 */
export const elevationStyle = (input: ElevationInput): ElevationStyle => {
  if (shadowHostCapability() === 'css-box-shadow') {
    return { boxShadow: toBoxShadow(input) }
  }
  const { color, opacity, radius, elevation } = input
  return {
    shadowColor: color,
    shadowOffset: { width: input.offsetWidth ?? 0, height: input.offsetHeight },
    shadowOpacity: opacity,
    shadowRadius: radius,
    elevation,
  }
}

/** token 里的阴影档（`tokens.shadow.popover` 等）→ 当前宿主能正确渲染的一套 style 片段。 */
export const shadowStyle = (token: ShadowToken): ElevationStyle =>
  elevationStyle({
    color: token.shadowColor,
    offsetWidth: token.shadowOffset.width,
    offsetHeight: token.shadowOffset.height,
    radius: token.shadowRadius,
    opacity: token.shadowOpacity,
    elevation: token.elevation,
  })
