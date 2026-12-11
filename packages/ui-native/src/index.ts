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
/**
 * 平台安全区的**唯一真源**（Issue #41）。组件取不到 `env(safe-area-inset-*)`（RN 没有 env），
 * 只能由调用方 `const insets = useScreenInsets()` 后把 `insets.top` / `insets.bottom` 传下去。
 *
 * 先把 hook 从这里导出的原因：不导出时，`Toast` / `ImagePreview` 这类组件的调用方**拿不到**真值，
 * 只能不传（组件退化为「不叠 inset」）—— 于是「漏传」和「宿主 inset 就是 0」长得一模一样。
 * 导出之后，`apps/mobile` 侧一律 `import { useScreenInsets } from '@jingluo/ui-native'`，
 * 不许再在应用层各写一套 `useSafeAreaInsets()` 包装（那就是第二套真源）。
 */
export { useScreenInsets, type ScreenInsets } from './safeArea/screenInsets.js'
export {
  pickTokens,
  normalizeScheme,
  resolveReading,
  type ColorScheme,
  type Tokens,
  type ReadingSelection,
  type ReadingSizeName,
  type ReadingWeightName,
  type ReadingLineName,
  type ReadingTypeSet,
} from './theme/tokens.js'
export { useTokens } from './theme/useTokens.js'
// 消息区阅读设置的外部 store：设置页写、`useTokens` 读（见 `theme/readingPreference.ts` 文件头）
export {
  DEFAULT_READING_SELECTION,
  getReadingSelection,
  resetReadingSelection,
  setReadingSelection,
  subscribeReadingSelection,
} from './theme/readingPreference.js'
// `isDomHost`：宿主能力探测（浏览器 / react-native-web），屏幕层判「宿主有没有这个能力」用它，
// 不要再用 `Platform.OS === 'web'`（见 `check:ui-layers` 的 UI-PLATFORM-CAPABILITY）。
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
