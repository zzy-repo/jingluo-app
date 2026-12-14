/**
 * `@jingluo/ui-native` 公开入口。
 *
 * 只导出「屏幕能用」的东西：主题、组件、chat 组件、testID 表。
 * `guards.ts` 故意**不**从这里导出 —— 它是静态检查工具（给用例用），
 * 业务代码不该 import 它，避免有人用它做运行期判断（扫描源码永远不该发生在运行期）。
 */
export * from './components/index.js'
export * from './chat/index.js'
export * from './search/index.js'
// 公告栏（旧版 `src/components/announcements/`）：徽标 / 列表 / 强制阅读弹窗 + 5 秒倒计时
export * from './announcements/index.js'
export * from './icons/index.js'
export {
  ACCOUNT_TEST_IDS,
  BACKDROP_IDS,
  BASELINE_AUTH_TEST_IDS,
  CHAT_SETTINGS_IDS,
  CHAT_WORKBENCH_IDS,
  COMPACTION_IDS,
  COMPACTION_MOUNT_IDS,
  COMPOSER_MODEL_PICKER_IDS,
  CONTEXT_TRIM_IDS,
  LEGACY_INHERIT_IDS,
  MESSAGE_TOKEN_USAGE_GRABBER_ID,
  RESCUE_IDS,
  SETTINGS_FEEDBACK_IDS,
  TEST_IDS,
  TEST_ID_PATTERN,
  V1_ERROR_IDS,
  WALLET_IDS,
  chatBackgroundStyleTestId,
  chatInterruptedRowId,
  chatVersionLabelId,
  compactionCorrectionSectionId,
  compactionSectionId,
  itemTestId,
  messageTokenUsageTestIds,
  testId,
  walletCopyCardId,
  walletOrderRowId,
  type TestIdTree,
} from './testIDs.js'
export { useScreenInsets, type ScreenInsets } from './safeArea/screenInsets.js'
export {
  pickTokens,
  normalizeScheme,
  resolveReading,
  type ColorScheme,
  type Tokens,
  type GlassLensOptics,
  type GlassMaterial,
  type GlassTokens,
  type GlassVariant,
  type GlassSurfacePalette,
  type MotionTokens,
  type SpringConfig,
  type ReadingSelection,
  type ReadingSizeName,
  type ReadingWeightName,
  type ReadingLineName,
  type ReadingTypeSet,
} from './theme/tokens.js'
export { useTokens, useUiTheme } from './theme/useTokens.js'
export {
  DEFAULT_UI_THEME,
  getUiTheme,
  isUiTheme,
  setUiTheme,
  subscribeUiTheme,
  type UiTheme,
} from './theme/uiThemePreference.js'
export {
  DEFAULT_READING_SELECTION,
  getReadingSelection,
  resetReadingSelection,
  setReadingSelection,
  subscribeReadingSelection,
} from './theme/readingPreference.js'
export {
  elevationStyle,
  isDomHost,
  shadowStyle,
  type ElevationInput,
  type ElevationStyle,
} from './theme/elevation.js'
export { monoFontFamily, sansFontFamily } from './theme/fontFamily.js'
export {
  calculateComposerMinHeight,
  calculateComposerMaxHeight,
  calculateEffectiveComposerHeight,
  isComposerContentOverMax,
  COMPOSER_LINE_HEIGHT,
  COMPOSER_INPUT_PADDING_VERTICAL,
  COMPOSER_MIN_LINES,
  COMPOSER_MAX_LINES,
  COMPOSER_CHAT_AREA_MAX_RATIO,
} from './chat/index.js'
