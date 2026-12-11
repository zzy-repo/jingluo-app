/**
 * Web 侧的 CSS 变量生成器（把 `tokens.ts` 的平台无关值还原成现有 CSS 自定义属性）。
 *
 * 为什么需要它：token 是 RN 侧的唯一真源，但 Web 侧现在靠 `src/app/theme.css` 等三份 CSS
 * 供值。两边必须同源，否则「Web 改了一个色、App 没跟上」永远查不出来。
 * 这个生成器就是那座桥：**同一个 token 值 → 同一个 CSS 变量名 + 同一个字面值**。
 *
 * 「保证 Web 观感不变」怎么落地（不是口头承诺）：
 *   - 映射表里每个变量名都是 CSS 里**已经存在**的名字（`--dsw-alias-bg-base` 等），
 *     不是新起一套并行变量；
 *   - 生成的值是 var() 链解析后的字面值，与浏览器里实际算出来的值逐字相等；
 *   - tests/unit/w8-15-design-tokens-ast.test.mjs 会真的解析那三份 CSS、解析 var() 链，
 *     再逐条比对生成结果；本文件自己不做断言，也不 import 任何 DOM / 浏览器 API。
 *
 * 少数变量是**新增**的（间距 / 圆角 / 代码字号）：Web 侧现状没有这些 token，
 * 生成它们不会覆盖任何既有声明（测试里有一条「新名字不得与既有变量重名」的断言）。
 * 这些名字统一带 `--ds-space-` / `--ds-radius-` / `--ds-code-` / `--ds-inline-code-` 前缀，一眼能认出是新刻度。
 */

import type { DesignTokens, ThemeMode } from './tokens.js'
import { darkTokens, lightTokens } from './tokens.js'

/** 一条 CSS 声明（变量名 + 最终字面值）。生成与比对都走这一种表示，避免两边各写一套字符串拼接。 */
export interface CssVariableEntry {
  readonly name: string
  readonly value: string
}

const px = (value: number): string => `${value}px`
const ms = (value: number): string => `${value}ms`
/** 秒：`--ds-transition-duration` 在 CSS 里是 `0.2s`，生成时必须还是 `0.2s`（写成 200ms 会字面不相等）。 */
const seconds = (valueMs: number): string => `${valueMs / 1000}s`

/** 默认选择器：浅色落在 `:root`，深色落在现有的属性选择器上（与 CSS 现状同名，接上即可生效）。 */
export const DEFAULT_SELECTOR: Readonly<Record<ThemeMode, string>> = {
  light: ':root',
  dark: 'body[data-ds-dark-theme]',
}

/**
 * 语义色 → 既有 CSS 变量名。
 *
 * 名字对应关系就是 Web 侧现在的用法：`--dsw-alias-*` 是别名层，`--dsw-specific-*` 是业务特化层。
 */
export const colorVariables = (tokens: DesignTokens): CssVariableEntry[] => [
  { name: '--dsw-alias-bg-base', value: tokens.color.background },
  { name: '--dsw-alias-bg-layer-2', value: tokens.color.backgroundRaised },
  { name: '--dsw-alias-bg-layer-3', value: tokens.color.backgroundOverlay },
  { name: '--dsw-alias-label-primary', value: tokens.color.foreground },
  { name: '--dsw-alias-label-secondary', value: tokens.color.foregroundMuted },
  { name: '--dsw-alias-label-caption', value: tokens.color.foregroundSubtle },
  { name: '--dsw-alias-border-l1', value: tokens.color.borderSubtle },
  { name: '--dsw-alias-border-l2', value: tokens.color.border },
  { name: '--dsw-alias-border-l3', value: tokens.color.borderStrong },
  { name: '--dsw-alias-brand-primary', value: tokens.color.accent },
  { name: '--dsw-alias-brand-text', value: tokens.color.accentText },
  { name: '--dsw-alias-state-error-primary', value: tokens.color.danger },
  { name: '--dsw-alias-markdown-code-block', value: tokens.color.codeBlockBackground },
  { name: '--dsw-alias-markdown-inline-code', value: tokens.color.inlineCodeBackground },
  { name: '--dsw-specific-bubble', value: tokens.color.userBubbleBackground },
]

/**
 * 主题无关的变量（排版 / 控件高度 / 动效 / 刻度）。
 *
 * 复合字体简写（`--dsw-font-markdown-base` 之类）**不生成**：它们在 CSS 里是
 * `var()` 拼出来的 `weight size/line family`，生成字面值会丢掉可读性，也会让
 * 「改一档阅读设置」失去单点入口。RN 侧直接用 `fontSize / lineHeight / fontWeight` 三个字段。
 */
export const sharedVariables = (tokens: DesignTokens): CssVariableEntry[] => {
  const { typography: t, controlHeight: h, motion: m, spacing: sp, radius: r } = tokens
  return [
    { name: '--dsw-font-family', value: t.fontFamily },
    { name: '--ds-font-family-code', value: t.codeFontFamily },
    { name: '--ds-font-size-m', value: px(t.uiFontSize) },

    { name: '--ds-reading-size-body', value: px(t.body.fontSize) },
    { name: '--ds-reading-line-body', value: px(t.body.lineHeight) },
    { name: '--ds-reading-weight-body', value: `${t.body.fontWeight}` },
    { name: '--ds-reading-weight-strong', value: `${t.strongFontWeight}` },
    { name: '--ds-reading-weight-heading', value: `${t.headingFontWeight}` },
    { name: '--ds-reading-weight-table-head', value: `${t.tableHead.fontWeight}` },

    { name: '--ds-reading-size-secondary', value: px(t.secondary.fontSize) },
    { name: '--ds-reading-line-secondary', value: px(t.secondary.lineHeight) },
    { name: '--ds-reading-size-table', value: px(t.table.fontSize) },
    { name: '--ds-reading-line-table', value: px(t.table.lineHeight) },
    { name: '--ds-reading-size-h1', value: px(t.heading1.fontSize) },
    { name: '--ds-reading-line-h1', value: px(t.heading1.lineHeight) },
    { name: '--ds-reading-size-h2', value: px(t.heading2.fontSize) },
    { name: '--ds-reading-line-h2', value: px(t.heading2.lineHeight) },
    { name: '--ds-reading-size-h3', value: px(t.heading3.fontSize) },
    { name: '--ds-reading-line-h3', value: px(t.heading3.lineHeight) },
    { name: '--ds-reading-size-h4', value: px(t.heading4.fontSize) },
    { name: '--ds-reading-line-h4', value: px(t.heading4.lineHeight) },
    { name: '--ds-reading-line-bubble', value: px(t.userBubbleLineHeight) },

    // 新增：代码字号在 CSS 里只有复合简写（13px/22px、14px/22px），单独拆成变量给 RN 侧同源取值
    { name: '--ds-code-font-size', value: px(t.codeBlock.fontSize) },
    { name: '--ds-code-line-height', value: px(t.codeBlock.lineHeight) },
    { name: '--ds-inline-code-font-size', value: px(t.inlineCode.fontSize) },
    { name: '--ds-inline-code-line-height', value: px(t.inlineCode.lineHeight) },

    { name: '--ds-control-height-xl', value: px(h.xl) },
    { name: '--ds-control-height-l', value: px(h.l) },
    { name: '--ds-control-height-m', value: px(h.m) },
    { name: '--ds-control-height-s', value: px(h.s) },
    { name: '--ds-control-height-xs', value: px(h.xs) },

    { name: '--ds-transition-duration', value: seconds(m.transitionMs) },
    { name: '--ds-transition-duration-slow', value: seconds(m.transitionSlowMs) },
    { name: '--ds-ease-in-out', value: m.easeInOut },
    { name: '--motion-ease-ios', value: m.easePress },
    { name: '--motion-ease-drawer', value: m.easeDrawer },
    { name: '--motion-duration-press', value: ms(m.pressMs) },
    { name: '--motion-duration-fade', value: ms(m.fadeMs) },
    { name: '--motion-duration-drawer', value: ms(m.drawerMs) },
    { name: '--motion-duration-base', value: ms(m.baseMs) },
    { name: '--motion-duration-slow', value: ms(m.slowMs) },

    { name: '--ds-space-xxs', value: px(sp.xxs) },
    { name: '--ds-space-xs', value: px(sp.xs) },
    { name: '--ds-space-s', value: px(sp.s) },
    { name: '--ds-space-m', value: px(sp.m) },
    { name: '--ds-space-l', value: px(sp.l) },
    { name: '--ds-space-xl', value: px(sp.xl) },
    { name: '--ds-space-xxl', value: px(sp.xxl) },
    { name: '--ds-space-xxxl', value: px(sp.xxxl) },

    { name: '--ds-radius-xs', value: px(r.xs) },
    { name: '--ds-radius-s', value: px(r.s) },
    { name: '--ds-radius-m', value: px(r.m) },
    { name: '--ds-radius-l', value: px(r.l) },
    { name: '--ds-radius-round', value: px(r.round) },
  ]
}

/** 一个主题的完整声明表（颜色在前、共用在后；顺序稳定，便于产物 diff 与快照比对）。 */
export const cssVariableEntries = (tokens: DesignTokens): CssVariableEntry[] => [
  ...colorVariables(tokens),
  ...sharedVariables(tokens),
]

/**
 * 渲染成一段 CSS。`selector` 缺省按主题取 `DEFAULT_SELECTOR`。
 *
 * 输出格式固定两空格缩进 + 末尾换行：这是给人读、给 diff 看的产物，不是压缩产物。
 */
export const generateCssVariables = (tokens: DesignTokens, selector?: string): string => {
  const head = selector ?? DEFAULT_SELECTOR[tokens.mode]
  const body = cssVariableEntries(tokens)
    .map((entry) => `  ${entry.name}: ${entry.value};`)
    .join('\n')
  return `${head} {\n${body}\n}\n`
}

/** 深 + 浅两段合在一份样式表里（方便对照检查，也方便将来放进构建产物）。 */
export const generateWebStylesheet = (): string =>
  `${generateCssVariables(lightTokens)}\n${generateCssVariables(darkTokens)}`
