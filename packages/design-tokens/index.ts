/**
 * `@jingluo/design-tokens` 入口。
 *
 * 两个消费者、一份真源：
 *   - Web（`src/`）：用 `webVars.ts` 的生成器产出 CSS 变量，名字与现有 theme.css /
 *     reading.css / motion.css 完全一致，所以接上不影响观感；
 *   - React Native（未来）：直接读 `lightTokens` / `darkTokens` 的数值，不需要 CSS 层。
 *
 * 本包**零运行时依赖**、不 import React / ReactDOM / 任何 DOM API，也不需要打包器：
 * 纯 ESM + 纯 TS 类型。
 */

export type {
  ControlHeights,
  DesignTokens,
  MotionTokens,
  RadiusScale,
  SemanticColors,
  SpacingScale,
  TextStyle,
  ThemeMode,
  TypographyTokens,
} from './tokens.js'
export { darkTokens, lightTokens, tokensByMode } from './tokens.js'
export type { PaletteColors } from './palette.js'
export { darkPalette, lightPalette, paletteByMode } from './palette.js'
export type { CssVariableEntry } from './webVars.js'
export {
  DEFAULT_SELECTOR,
  colorVariables,
  cssVariableEntries,
  generateCssVariables,
  generateWebStylesheet,
  sharedVariables,
} from './webVars.js'

export { presentation, presentationColors, sheetTopGap } from './presentation.js'
