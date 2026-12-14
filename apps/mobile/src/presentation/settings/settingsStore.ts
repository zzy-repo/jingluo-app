/**
 * 设置偏好的**进程级外部 store**（追踪线 A 主项）。
 *
 * 为什么必须抽出来：`useSettingsRouteModel()` 被主页（`/settings`）与 6 个子页
 * （`/settings/{general,account,appearance,voice,data,announce}`）各自调用，而它原先是
 * `useReducer(reduceSettings, undefined, () => createSettingsState())` —— 每一次调用都是一份
 * **独立的内存状态**。于是真机上出现过这样的事实：
 *   · 主页点「外观」→ 进 `/settings/appearance`，子页看到的是另一份 `theme`（还是 `system`）；
 *   · 在子页点「深色」→ 回主页，主页那份 `theme` 没变，于是界面上看起来「又变回去了」。
 * 这不是渲染 bug，是「装配被复制了 7 份」。偏好是**一台设备一份**的事实，承载它的东西也就
 * 只能是进程级单例，不能是某个路由页的局部 state。
 *
 * 承载方式：仓库的 `apps/mobile/package.json` 已经依赖 `zustand@^5.1.0`，所以用 zustand 的
 * `create`（自带 `useSyncExternalStore` 订阅，React 19 下无需额外胶水）。**reducer 语义一字未改**：
 * 状态迁移仍然只走 `settingsViewModel.reduceSettings`，`navigationIntent` 照旧；
 * 本文件只把「谁持有 state」从 React 组件搬到模块作用域。
 *
 * 落盘：`apps/mobile/src/shell/adapters/settingsDeps.ts` 早就把 F13 的键值端口接到了真实介质
 * （`createSqlSettingsStore` → SQLite 的 `settings` 表；`createStorageSettingsStore` → 键值介质），
 * 装配后从容器 `ports.features.settings.store` 拿得到。所以这里接上「写入落盘 + 冷启动读回」：
 *   · 主题、阅读字号/字重/行高及常规偏好在原生宿主走 SQLite；Web 的 SQLite 是内存实现，继续走内核 localStorage；
 *   · `attachSettingsPersistence` 按宿主提供的模式订阅写入并读回一次，读不到保持缺省；
 *   · `resetSettingsToDefault()` —— 恢复默认时**删键**而不是把缺省值写回（F10 的口径：
 *     写回缺省等于「用户显式选了缺省」，键集合只会越滚越大）。
 * 没有端口（容器还没装配完 / 独立挂载页面）时退化为纯进程内单例：跨路由共享仍然成立，
 * 跨冷启动则在报告里如实标注「未落盘」。
 */
import { create } from 'zustand'

import { setReadingSelection } from '@jingluo/ui-native/theme/readingPreference'
import { setThemePreference as applyThemeToUiKit } from '@jingluo/ui-native/theme/themePreference'
import { setUiTheme as applyUiThemeToUiKit } from '@jingluo/ui-native/theme/uiThemePreference'

import {
  setThemePreference as persistThemePreference,
  setUiTheme as persistUiTheme,
  useSettings as useKernelSettings,
  type EnterKeyMode,
  type Locale,
  type ReadingFontSize,
  type ReadingFontWeight,
  type ReadingLineHeight,
  type ThinkingDisplay,
} from '../../../../../src/services/settings.js'
type TtsVoice = ReturnType<typeof useKernelSettings.getState>['ttsVoice']

import type { CompactionModelSource } from '@jingluo/contracts/context'

import {
  createCompactionSettings,
  reduceCompactionSettings,
  resolveCompactionPolicy,
  type CompactionRuntimePolicy,
  type CompactionSettingsEvent,
  type CompactionSettingsState,
} from './compactionSettingsViewModel.js'
import type { SettingsEvent, SettingsState, ThemePreference, UiTheme } from './settingsViewModel.js'
import { createSettingsState, reduceSettings } from './settingsViewModel.js'

/**
 * 键名。`SettingKey` 在 F13 里就是 `string`（`src/features/settings/domain/settingRecord.ts`），
 * 所以这里不需要往内核里加类型；键名带 `settings.` 前缀，与其它模块的键不撞。
 *
 * 原生宿主的持久行，也是旧库 `chat-demo:*` 的迁移落点（读回时优先读 `settings.preference.*`，
 * 未命中时只读回退旧库 `chat-demo:*` 存档行）。
 * Web 上主题键只用于兼容改造期的设置（读一次、迁到 localStorage 后清理）。
 */
export const SETTINGS_THEME_KEY = 'settings.preference.theme'
export const SETTINGS_UI_THEME_KEY = 'settings.preference.uiTheme'
export const SETTINGS_READING_FONT_SIZE_KEY = 'settings.preference.readingFontSize'
export const SETTINGS_READING_FONT_WEIGHT_KEY = 'settings.preference.readingFontWeight'
export const SETTINGS_READING_LINE_HEIGHT_KEY = 'settings.preference.readingLineHeight'
export const SETTINGS_LOCALE_KEY = 'settings.preference.locale'
export const SETTINGS_TTS_VOICE_KEY = 'settings.preference.ttsVoice'
export const SETTINGS_THINKING_DISPLAY_KEY = 'settings.preference.thinkingDisplay'
export const SETTINGS_ENTER_KEY_MODE_KEY = 'settings.preference.enterKeyMode'

const LEGACY_READING_FONT_SIZE_KEY = 'chat-demo:reading-font-size'
const LEGACY_READING_FONT_WEIGHT_KEY = 'chat-demo:reading-font-weight'
const LEGACY_READING_LINE_HEIGHT_KEY = 'chat-demo:reading-line-height'
const LEGACY_LOCALE_KEY = 'chat-demo:locale'
const LEGACY_TTS_VOICE_KEY = 'chat-demo:tts-voice'
const LEGACY_THINKING_DISPLAY_KEY = 'chat-demo:thinking-display'
const LEGACY_ENTER_KEY_MODE_KEY = 'chat-demo:enter-key-mode'

/**
 * 落盘端口的**结构**形状，与 `src/features/settings/ports` 的 `SettingsStorePort`
 * （`read` / `write` / `erase`）逐项兼容。写成结构类型而不是 import 内核类型：
 * presentation 侧只认识「我要什么」，`erase` 故意留成可选（只做读写的介质也能用）。
 */
export interface SettingsPreferencePort {
  read(key: string): Promise<string | null>
  write(key: string, raw: string): Promise<void>
  erase?(key: string): Promise<void>
}

interface SettingsStoreShape {
  readonly state: SettingsState
  readonly dispatch: (event: SettingsEvent) => void
}

/** 唯一的进程级实例：主页与 6 个子页订阅的都是这一份。 */
export const useSettingsStore = create<SettingsStoreShape>((set) => ({
  state: createSettingsState({
    theme: useKernelSettings.getState().themePreference,
    uiTheme: useKernelSettings.getState().uiTheme,
  }),
  dispatch: (event) => {
    set((prev) => ({ state: reduceSettings(prev.state, event) }))
  },
}))

/**
 * 偏好变化立即同步给 UI Kit 和内核 store。内核的 localStorage 写入仅对 Web 持久；
 * 原生宿主没有浏览器存储，所以由下面的端口订阅写入 SQLite。
 *
 * 阅读字号/字重/行高必须在此处（冷启动由 `rootLayoutWiring` 直接加载）桥接到 UI Kit `readingPreference`，
 * 不能只放在 `SettingsScreen` 懒加载的 `usePreferenceSettings.ts` 中，否则冷启动进入聊天页而未点开设置页时，
 * `useTokens()` 拿不到已恢复的字号档位。
 */
const syncTheme = (theme: ThemePreference): void => {
  applyThemeToUiKit(theme)
  persistThemePreference(theme)
}

const syncUiTheme = (uiTheme: UiTheme): void => {
  applyUiThemeToUiKit(uiTheme)
  persistUiTheme(uiTheme)
}

const syncReadingToUiKit = (state: {
  readonly readingFontSize: ReadingFontSize
  readonly readingFontWeight: ReadingFontWeight
  readonly readingLineHeight: ReadingLineHeight
}): void => {
  setReadingSelection({
    size: state.readingFontSize,
    weight: state.readingFontWeight,
    line: state.readingLineHeight,
  })
}

syncTheme(useSettingsStore.getState().state.theme)
syncUiTheme(useSettingsStore.getState().state.uiTheme)
syncReadingToUiKit(useKernelSettings.getState())
useSettingsStore.subscribe((next, prev) => {
  if (next.state.theme !== prev.state.theme) {
    syncTheme(next.state.theme)
  }
  if (next.state.uiTheme !== prev.state.uiTheme) {
    syncUiTheme(next.state.uiTheme)
  }
})
useKernelSettings.subscribe((next, prev) => {
  if (
    next.readingFontSize !== prev.readingFontSize ||
    next.readingFontWeight !== prev.readingFontWeight ||
    next.readingLineHeight !== prev.readingLineHeight
  ) {
    syncReadingToUiKit(next)
  }
})

/** 非 hook 取值（持久化 / 自检用）：拿到的是当前快照，不是副本。 */
export const settingsStateNow = (): SettingsState => useSettingsStore.getState().state

/** 非 hook 派发（危险动作回调、持久化读回都走它）。 */
export const dispatchSettings = (event: SettingsEvent): void => {
  useSettingsStore.getState().dispatch(event)
}

/* ── 上下文压缩的两个开关（M7 挂载）─────────────────────────────────────────── */

/**
 * 三个键名（与上面两个同前缀，互不撞）。
 *
 * 为什么这两个开关必须落盘、不能只留在这个模块的内存里：它们直接决定**注入哪一个压缩端口**
 * （`resolveCompactionPolicy()`：关掉 → `port: 'disabled'`，一条请求都不发）。不落盘就意味着
 * 「冷启动之后，用户以为关掉了、实际又发了」或者反过来 —— 隐私红线上不能有随重启漂移的开关。
 */
export const COMPACTION_SETTINGS_ENABLED_KEY = 'settings.compaction.enabled'
export const COMPACTION_SETTINGS_CUSTOM_MODEL_KEY = 'settings.compaction.useCustomModel'
export const COMPACTION_SETTINGS_MODEL_SOURCE_KEY = 'settings.compaction.modelSource'

interface CompactionSettingsStoreShape {
  readonly state: CompactionSettingsState
  readonly dispatch: (event: CompactionSettingsEvent) => void
}

/**
 * 压缩设置的进程级单例（与 `useSettingsStore` 同一手法、同一理由：主页与各子页各自
 * `useReducer` 会让「改了一个开关、另一个页面还是旧值」变成常态）。
 *
 * 状态迁移只走 `reduceCompactionSettings`：官方来源下写「自定义模型」会被它拒绝，
 * 于是界面永远显示不出一个假的「已开启」。
 */
export const useCompactionSettingsStore = create<CompactionSettingsStoreShape>((set) => ({
  state: createCompactionSettings(),
  dispatch: (event) => {
    set((prev) => ({ state: reduceCompactionSettings(prev.state, event) }))
  },
}))

/** 非 hook 取值：装配层要读的就是这一份（当前快照，不是副本） */
export const compactionSettingsNow = (): CompactionSettingsState => useCompactionSettingsStore.getState().state

/** 非 hook 派发（设置页开关、装配层上报模型来源都走它） */
export const dispatchCompactionSettings = (event: CompactionSettingsEvent): void => {
  useCompactionSettingsStore.getState().dispatch(event)
}

/**
 * **这一刻该注入哪个压缩端口** —— 装配层只需要这一个函数，不必自己再判两个开关。
 * 判定（含「BYOK + 关着自定义模型 → disabled」这条最容易写错的）在 viewmodel 里由用例钉住，
 * 这里只是把它接到进程级状态上。
 */
export const compactionPolicyNow = (): CompactionRuntimePolicy => resolveCompactionPolicy(compactionSettingsNow())

/**
 * 模型来源（`official` / `byok`）是**运行期事实**而非用户手选项：它由当前凭据来源决定，
 * 所以由装配层在拿到凭据后上报。上报值与两个开关一起参与 `resolveCompactionPolicy()`。
 */
export const setCompactionModelSource = (source: CompactionModelSource): void => {
  dispatchCompactionSettings({ type: 'set-model-source', source })
}

const isBooleanRaw = (raw: string): raw is 'true' | 'false' => raw === 'true' || raw === 'false'
const isModelSourceRaw = (raw: string): raw is CompactionModelSource => raw === 'official' || raw === 'byok'

/**
 * 把三条原始值还原成一份压缩设置。**解不出来就保持缺省，绝不猜**：
 *   · 一条都没有 → 返回 null（用户从没设过；缺省 ≠ 显式值，这是 F10 的第一条纪律）；
 *   · `enabled` 不是 `'true'`/`'false'`、来源不是两档之一 → 忽略这一条，不编。
 *
 * 顺序有意义：**先落来源、再落两个开关** —— 官方来源下 reducer 会拒绝写「自定义模型」，
 * 先落来源才不会把一个 BYOK 时期留下的旧值带进官方来源的状态里（那会显示成一个假的「已开启」）。
 */
const decodeCompactionSettings = (raw: {
  readonly enabled: string | null
  readonly customModel: string | null
  readonly modelSource: string | null
}): CompactionSettingsState | null => {
  if (raw.enabled === null && raw.customModel === null && raw.modelSource === null) {
    return null
  }
  let state = createCompactionSettings()
  if (raw.modelSource !== null && isModelSourceRaw(raw.modelSource)) {
    state = reduceCompactionSettings(state, { type: 'set-model-source', source: raw.modelSource })
  }
  if (raw.enabled !== null && isBooleanRaw(raw.enabled)) {
    state = reduceCompactionSettings(state, { type: 'set-enabled', enabled: raw.enabled === 'true' })
  }
  if (raw.customModel !== null && isBooleanRaw(raw.customModel)) {
    state = reduceCompactionSettings(state, { type: 'set-custom-model', enabled: raw.customModel === 'true' })
  }
  return state
}

/**
 * 直接读一次**已落盘**的压缩设置（给装配层用）。
 *
 * 为什么单独开这个口：`attachSettingsPersistence()` 是异步的，装配层建端口时可能还没等它跑完。
 * 想在「注入哪个端口」这一步就用上用户上次的选择，就在建端口之前先调一次这里。
 * 返回 null = 存储里一条都没有（用缺省值即可）。
 */
export const readPersistedCompactionSettings = async (
  port: SettingsPreferencePort,
): Promise<CompactionSettingsState | null> => {
  const [enabled, customModel, modelSource] = await Promise.all([
    port.read(COMPACTION_SETTINGS_ENABLED_KEY),
    port.read(COMPACTION_SETTINGS_CUSTOM_MODEL_KEY),
    port.read(COMPACTION_SETTINGS_MODEL_SOURCE_KEY),
  ])
  return decodeCompactionSettings({ enabled, customModel, modelSource })
}

/* ── 落盘（可选）───────────────────────────────────────────────────────────── */

const isThemePreference = (raw: string): raw is ThemePreference =>
  raw === 'system' || raw === 'light' || raw === 'dark'

const isUiThemePreference = (raw: string): raw is UiTheme =>
  raw === 'classic' || raw === 'liquid-glass'

const READING_FONT_SIZE_VALUES: readonly ReadingFontSize[] = [
  'xsmall',
  'small',
  'standard',
  'large',
  'xlarge',
  'xxlarge',
]
const isReadingFontSize = (raw: string): raw is ReadingFontSize =>
  (READING_FONT_SIZE_VALUES as readonly string[]).includes(raw)

const isReadingFontWeight = (raw: string): raw is ReadingFontWeight =>
  raw === 'regular' || raw === 'medium' || raw === 'bold'

const isReadingLineHeight = (raw: string): raw is ReadingLineHeight =>
  raw === 'compact' || raw === 'standard' || raw === 'relaxed'

const isLocalePreference = (raw: string): raw is Locale => raw === 'zh-CN' || raw === 'en-US'

const isTtsVoicePreference = (raw: string): raw is TtsVoice => raw === 'stella' || raw === 'tide'

const isThinkingDisplayPreference = (raw: string): raw is ThinkingDisplay =>
  raw === 'collapsed' || raw === 'expanded' || raw === 'hidden'

const isEnterKeyModePreference = (raw: string): raw is EnterKeyMode =>
  raw === 'enter-send' || raw === 'modifier-send' || raw === 'button-only'

/** 已经订阅的端口：容器每次启动是同一个对象，换端口（独立挂载 / 测试）时重订一次。 */
let boundPort: SettingsPreferencePort | null = null
/** 正在进行或已完成的按端口回放 Promise（同步占位防并发重入，INV-10）。 */
const hydratePromises = new WeakMap<SettingsPreferencePort, Promise<void>>()
let unsubscribePersistence: (() => void) | null = null
/** 单调修改版本号：读盘回放期间用户新修改过的字段不被迟到的旧磁盘快照覆盖（INV-10）。 */
let themeRevision = 0
let uiThemeRevision = 0
let readingFontSizeRevision = 0
let readingFontWeightRevision = 0
let readingLineHeightRevision = 0
let localeRevision = 0
let ttsVoiceRevision = 0
let thinkingDisplayRevision = 0
let enterKeyModeRevision = 0
let compactionEnabledRevision = 0
let compactionCustomModelRevision = 0
let compactionModelSourceRevision = 0
/**
 * 「这次状态变化不是用户改的」——仅覆盖同步状态回写，绝不跨越 await 边界（INV-10）。
 */
let suppressPersistence = false
/** 最近一次写/删失败的原因；null = 没失败过。失败不打断界面，但留痕供报告与诊断读。 */
let lastPersistenceError: string | null = null

/** 落盘失败的原因（`null` = 没失败过）。 */
export const settingsPersistenceError = (): string | null => lastPersistenceError

const describeError = (error: unknown): string =>
  error instanceof Error && error.message.trim() !== '' ? error.message.trim() : String(error)

// 单条串行落盘队列：当空闲时同步发起首步 I/O（保持微任务时序零延迟），有在途操作时严格排队，避免 write 与 erase 乱序竞态（INV-10）。
let inflightPersistence: Promise<void> | null = null
const enqueuePersistence = (run: () => Promise<void>): Promise<void> => {
  const exec = (): Promise<void> =>
    run().catch((error: unknown) => {
      lastPersistenceError = describeError(error)
    })
  const task = (inflightPersistence === null ? exec() : inflightPersistence.then(exec, exec)).finally(() => {
    if (inflightPersistence === task) {
      inflightPersistence = null
    }
  })
  inflightPersistence = task
  return task
}

/** 等待当前在途的设置落盘事务全部完成（供退后台 / 杀进程前在 WAL 检查点之前冲刷）。 */
export const flushSettingsPersistence = (): Promise<void> => inflightPersistence ?? Promise.resolve()

const writeQuietly = (port: SettingsPreferencePort, key: string, raw: string): void => {
  void enqueuePersistence(() => port.write(key, raw))
}

type ThemePersistence = 'native-store' | 'web-local-storage'

export const themePersistenceForPlatform = (platform: unknown): ThemePersistence =>
  platform === 'android' || platform === 'ios' ? 'native-store' : 'web-local-storage'

const subscribePersistence = (port: SettingsPreferencePort, themePersistence: ThemePersistence): (() => void) => {
  const offSettings = useSettingsStore.subscribe((next, prev) => {
    if (suppressPersistence || boundPort !== port) {
      return
    }
    if (next.state.theme !== prev.state.theme) {
      themeRevision += 1
      if (themePersistence === 'native-store') {
        writeQuietly(port, SETTINGS_THEME_KEY, next.state.theme)
      }
    }
    if (next.state.uiTheme !== prev.state.uiTheme) {
      uiThemeRevision += 1
      if (themePersistence === 'native-store') {
        writeQuietly(port, SETTINGS_UI_THEME_KEY, next.state.uiTheme)
      }
    }
  })
  const offKernelPreferences = useKernelSettings.subscribe((next, prev) => {
    if (suppressPersistence || boundPort !== port) {
      return
    }
    if (next.readingFontSize !== prev.readingFontSize) {
      readingFontSizeRevision += 1
      if (themePersistence === 'native-store') {
        writeQuietly(port, SETTINGS_READING_FONT_SIZE_KEY, next.readingFontSize)
      }
    }
    if (next.readingFontWeight !== prev.readingFontWeight) {
      readingFontWeightRevision += 1
      if (themePersistence === 'native-store') {
        writeQuietly(port, SETTINGS_READING_FONT_WEIGHT_KEY, next.readingFontWeight)
      }
    }
    if (next.readingLineHeight !== prev.readingLineHeight) {
      readingLineHeightRevision += 1
      if (themePersistence === 'native-store') {
        writeQuietly(port, SETTINGS_READING_LINE_HEIGHT_KEY, next.readingLineHeight)
      }
    }
    if (next.locale !== prev.locale) {
      localeRevision += 1
      if (themePersistence === 'native-store') {
        writeQuietly(port, SETTINGS_LOCALE_KEY, next.locale)
      }
    }
    if (next.ttsVoice !== prev.ttsVoice) {
      ttsVoiceRevision += 1
      if (themePersistence === 'native-store') {
        writeQuietly(port, SETTINGS_TTS_VOICE_KEY, next.ttsVoice)
      }
    }
    if (next.thinkingDisplay !== prev.thinkingDisplay) {
      thinkingDisplayRevision += 1
      if (themePersistence === 'native-store') {
        writeQuietly(port, SETTINGS_THINKING_DISPLAY_KEY, next.thinkingDisplay)
      }
    }
    if (next.enterKeyMode !== prev.enterKeyMode) {
      enterKeyModeRevision += 1
      if (themePersistence === 'native-store') {
        writeQuietly(port, SETTINGS_ENTER_KEY_MODE_KEY, next.enterKeyMode)
      }
    }
  })
  // 压缩设置走同一个端口、同一面「别回写」的旗子：写 `true`/`false` 而不是 JSON，
  // 读回来只认这两档（别的值一律当「没设过」，不猜）
  const offCompaction = useCompactionSettingsStore.subscribe((next, prev) => {
    if (suppressPersistence || boundPort !== port) {
      return
    }
    if (next.state.enabled !== prev.state.enabled) {
      compactionEnabledRevision += 1
      writeQuietly(port, COMPACTION_SETTINGS_ENABLED_KEY, next.state.enabled ? 'true' : 'false')
    }
    if (next.state.useCustomModel !== prev.state.useCustomModel) {
      compactionCustomModelRevision += 1
      writeQuietly(port, COMPACTION_SETTINGS_CUSTOM_MODEL_KEY, next.state.useCustomModel ? 'true' : 'false')
    }
    if (next.state.modelSource !== prev.state.modelSource) {
      compactionModelSourceRevision += 1
      writeQuietly(port, COMPACTION_SETTINGS_MODEL_SOURCE_KEY, next.state.modelSource)
    }
  })
  return () => {
    offSettings()
    offKernelPreferences()
    offCompaction()
  }
}

const readNativeWithLegacyFallback = async (
  port: SettingsPreferencePort,
  canonicalKey: string,
  legacyKey: string,
): Promise<string | null> => {
  const canonical = await port.read(canonicalKey)
  if (canonical !== null) {
    return canonical
  }
  return port.read(legacyKey)
}

/**
 * 冷启动读回。三种失败都必须**保持缺省**，绝不编值：
 *   · 端口读抛错 → 清除占位允许下次重试；
 *   · 值为空 / 非法 → 保持缺省；
 *   · 读盘期间用户若已修改某项（revision 推进），绝不用迟到的磁盘旧值回滚（INV-10）。
 */
const hydrateOnce = (port: SettingsPreferencePort, themePersistence: ThemePersistence): Promise<void> => {
  const existing = hydratePromises.get(port)
  if (existing !== undefined) {
    return existing
  }
  let run: Promise<void> | null = null
  const execute = async (): Promise<void> => {
    const startThemeRev = themeRevision
    const startUiThemeRev = uiThemeRevision
    const startFontSizeRev = readingFontSizeRevision
    const startFontWeightRev = readingFontWeightRevision
    const startLineHeightRev = readingLineHeightRevision
    const startLocaleRev = localeRevision
    const startTtsVoiceRev = ttsVoiceRevision
    const startThinkingDisplayRev = thinkingDisplayRevision
    const startEnterKeyModeRev = enterKeyModeRevision
    const startEnabledRev = compactionEnabledRevision
    const startCustomRev = compactionCustomModelRevision
    const startSourceRev = compactionModelSourceRevision

    let themeRaw: string | null
    let uiThemeRaw: string | null
    let compactionEnabledRaw: string | null
    let compactionCustomModelRaw: string | null
    let compactionModelSourceRaw: string | null
    let readingFontSizeRaw: string | null = null
    let readingFontWeightRaw: string | null = null
    let readingLineHeightRaw: string | null = null
    let localeRaw: string | null = null
    let ttsVoiceRaw: string | null = null
    let thinkingDisplayRaw: string | null = null
    let enterKeyModeRaw: string | null = null
    try {
      const baseReads = Promise.all([
        port.read(SETTINGS_THEME_KEY),
        port.read(SETTINGS_UI_THEME_KEY),
        port.read(COMPACTION_SETTINGS_ENABLED_KEY),
        port.read(COMPACTION_SETTINGS_CUSTOM_MODEL_KEY),
        port.read(COMPACTION_SETTINGS_MODEL_SOURCE_KEY),
      ])
      const nativePrefReads =
        themePersistence === 'native-store'
          ? Promise.all([
              readNativeWithLegacyFallback(port, SETTINGS_READING_FONT_SIZE_KEY, LEGACY_READING_FONT_SIZE_KEY),
              readNativeWithLegacyFallback(port, SETTINGS_READING_FONT_WEIGHT_KEY, LEGACY_READING_FONT_WEIGHT_KEY),
              readNativeWithLegacyFallback(port, SETTINGS_READING_LINE_HEIGHT_KEY, LEGACY_READING_LINE_HEIGHT_KEY),
              readNativeWithLegacyFallback(port, SETTINGS_LOCALE_KEY, LEGACY_LOCALE_KEY),
              readNativeWithLegacyFallback(port, SETTINGS_TTS_VOICE_KEY, LEGACY_TTS_VOICE_KEY),
              readNativeWithLegacyFallback(port, SETTINGS_THINKING_DISPLAY_KEY, LEGACY_THINKING_DISPLAY_KEY),
              readNativeWithLegacyFallback(port, SETTINGS_ENTER_KEY_MODE_KEY, LEGACY_ENTER_KEY_MODE_KEY),
            ])
          : Promise.resolve(null)
      const [baseResult, nativePrefResult] = await Promise.all([baseReads, nativePrefReads])
      ;[themeRaw, uiThemeRaw, compactionEnabledRaw, compactionCustomModelRaw, compactionModelSourceRaw] = baseResult
      if (nativePrefResult !== null) {
        ;[
          readingFontSizeRaw,
          readingFontWeightRaw,
          readingLineHeightRaw,
          localeRaw,
          ttsVoiceRaw,
          thinkingDisplayRaw,
          enterKeyModeRaw,
        ] = nativePrefResult
      }
    } catch (error: unknown) {
      lastPersistenceError = describeError(error)
      if (run !== null && hydratePromises.get(port) === run) {
        hydratePromises.delete(port)
      }
      return
    }

    let eraseWebTheme = false
    let eraseWebUiTheme = false
    // 严格同步包裹 suppressPersistence，绝不跨越任何 await 边界，防止吞写或覆盖并发用户修改（INV-10）。
    suppressPersistence = true
    try {
      if (themeRaw !== null && isThemePreference(themeRaw)) {
        if (themeRevision === startThemeRev) {
          if (themePersistence === 'native-store') {
            dispatchSettings({ type: 'setTheme', theme: themeRaw })
          } else {
            if (useKernelSettings.getState().themePreference === 'system') {
              dispatchSettings({ type: 'setTheme', theme: themeRaw })
            }
            eraseWebTheme = true
          }
        } else if (themePersistence !== 'native-store') {
          eraseWebTheme = true
        }
      }
      if (uiThemeRaw !== null && isUiThemePreference(uiThemeRaw)) {
        if (uiThemeRevision === startUiThemeRev) {
          if (themePersistence === 'native-store') {
            dispatchSettings({ type: 'setUiTheme', uiTheme: uiThemeRaw })
          } else {
            if (useKernelSettings.getState().uiTheme === 'liquid-glass') {
              dispatchSettings({ type: 'setUiTheme', uiTheme: uiThemeRaw })
            }
            eraseWebUiTheme = true
          }
        } else if (themePersistence !== 'native-store') {
          eraseWebUiTheme = true
        }
      }
      if (themePersistence === 'native-store') {
        const kernelPatch: Partial<ReturnType<typeof useKernelSettings.getState>> = {
          ...(readingFontSizeRaw !== null &&
          isReadingFontSize(readingFontSizeRaw) &&
          readingFontSizeRevision === startFontSizeRev
            ? { readingFontSize: readingFontSizeRaw }
            : {}),
          ...(readingFontWeightRaw !== null &&
          isReadingFontWeight(readingFontWeightRaw) &&
          readingFontWeightRevision === startFontWeightRev
            ? { readingFontWeight: readingFontWeightRaw }
            : {}),
          ...(readingLineHeightRaw !== null &&
          isReadingLineHeight(readingLineHeightRaw) &&
          readingLineHeightRevision === startLineHeightRev
            ? { readingLineHeight: readingLineHeightRaw }
            : {}),
          ...(localeRaw !== null && isLocalePreference(localeRaw) && localeRevision === startLocaleRev
            ? { locale: localeRaw }
            : {}),
          ...(ttsVoiceRaw !== null && isTtsVoicePreference(ttsVoiceRaw) && ttsVoiceRevision === startTtsVoiceRev
            ? { ttsVoice: ttsVoiceRaw }
            : {}),
          ...(thinkingDisplayRaw !== null &&
          isThinkingDisplayPreference(thinkingDisplayRaw) &&
          thinkingDisplayRevision === startThinkingDisplayRev
            ? { thinkingDisplay: thinkingDisplayRaw }
            : {}),
          ...(enterKeyModeRaw !== null &&
          isEnterKeyModePreference(enterKeyModeRaw) &&
          enterKeyModeRevision === startEnterKeyModeRev
            ? { enterKeyMode: enterKeyModeRaw }
            : {}),
        }
        if (Object.keys(kernelPatch).length > 0) {
          useKernelSettings.setState(kernelPatch)
          syncReadingToUiKit(useKernelSettings.getState())
        }
      }
      const compaction = decodeCompactionSettings({
        enabled: compactionEnabledRevision === startEnabledRev ? compactionEnabledRaw : null,
        customModel: compactionCustomModelRevision === startCustomRev ? compactionCustomModelRaw : null,
        modelSource: compactionModelSourceRevision === startSourceRev ? compactionModelSourceRaw : null,
      })
      if (compaction !== null) {
        const current = useCompactionSettingsStore.getState().state
        const merged = {
          enabled: compactionEnabledRevision === startEnabledRev ? compaction.enabled : current.enabled,
          useCustomModel: compactionCustomModelRevision === startCustomRev ? compaction.useCustomModel : current.useCustomModel,
          modelSource: compactionModelSourceRevision === startSourceRev ? compaction.modelSource : current.modelSource,
        }
        useCompactionSettingsStore.setState({ state: merged })
      }
    } finally {
      suppressPersistence = false
    }

    if (eraseWebTheme && typeof port.erase === 'function') {
      await enqueuePersistence(() => port.erase!(SETTINGS_THEME_KEY))
    }
    if (eraseWebUiTheme && typeof port.erase === 'function') {
      await enqueuePersistence(() => port.erase!(SETTINGS_UI_THEME_KEY))
    }
  }
  run = execute()
  hydratePromises.set(port, run)
  return run
}

/**
 * 接上落盘端口：订阅变更 + 读回上次的值。
 *
 * 幂等：同一个端口重复调用只订一次、只读回一次（路由每次挂载都会调一遍，不能因此多写一轮）。
 * `port` 为空 = 没有可用的键值端口（容器未装配），此时只保留进程内状态。
 */
export const attachSettingsPersistence = async (
  port: SettingsPreferencePort | null | undefined,
  themePersistence: ThemePersistence,
): Promise<void> => {
  if (port === null || port === undefined) {
    return
  }
  if (boundPort !== port) {
    if (unsubscribePersistence !== null) {
      unsubscribePersistence()
    }
    boundPort = port
    unsubscribePersistence = subscribePersistence(port, themePersistence)
  }
  await hydrateOnce(port, themePersistence)
}

/**
 * 恢复默认：状态回缺省 + **全量删掉落盘的键**（INV-10）。
 *
 * 顺序经统一串行队列调度，并使用 Promise.allSettled 确保单个键删除失败不跳过后续隐私/压缩键清理。
 */
export const resetSettingsToDefault = async (): Promise<void> => {
  const port = boundPort
  suppressPersistence = true
  try {
    themeRevision += 1
    uiThemeRevision += 1
    readingFontSizeRevision += 1
    readingFontWeightRevision += 1
    readingLineHeightRevision += 1
    ttsVoiceRevision += 1
    thinkingDisplayRevision += 1
    compactionEnabledRevision += 1
    compactionCustomModelRevision += 1
    compactionModelSourceRevision += 1
    dispatchSettings({ type: 'reset' })
    useKernelSettings.setState({
      readingFontSize: 'standard',
      readingFontWeight: 'regular',
      readingLineHeight: 'standard',
      ttsVoice: 'stella',
      thinkingDisplay: 'collapsed',
    })
    syncReadingToUiKit(useKernelSettings.getState())
    // 压缩设置一起回缺省；回缺省 = 删键，不是把缺省值写回去
    useCompactionSettingsStore.setState({ state: createCompactionSettings() })
  } finally {
    suppressPersistence = false
  }
  if (port === null || typeof port.erase !== 'function') {
    return
  }
  const eraseAll = port.erase.bind(port)
  await enqueuePersistence(async () => {
    const results = await Promise.allSettled([
      eraseAll(SETTINGS_THEME_KEY),
      eraseAll(SETTINGS_UI_THEME_KEY),
      eraseAll(SETTINGS_READING_FONT_SIZE_KEY),
      eraseAll(SETTINGS_READING_FONT_WEIGHT_KEY),
      eraseAll(SETTINGS_READING_LINE_HEIGHT_KEY),
      eraseAll(SETTINGS_TTS_VOICE_KEY),
      eraseAll(SETTINGS_THINKING_DISPLAY_KEY),
      eraseAll(LEGACY_READING_FONT_SIZE_KEY),
      eraseAll(LEGACY_READING_FONT_WEIGHT_KEY),
      eraseAll(LEGACY_READING_LINE_HEIGHT_KEY),
      eraseAll(COMPACTION_SETTINGS_ENABLED_KEY),
      eraseAll(COMPACTION_SETTINGS_CUSTOM_MODEL_KEY),
      eraseAll(COMPACTION_SETTINGS_MODEL_SOURCE_KEY),
    ])
    for (const outcome of results) {
      if (outcome.status === 'rejected') {
        lastPersistenceError = describeError(outcome.reason)
        break
      }
    }
  })
}
