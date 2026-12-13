/**
 * 应用级 Provider 组合 —— 03 §2「Application Shell 负责全局错误边界、全局主题」。
 *
 * 三件事，按嵌套顺序（外 → 内）：错误边界 → 主题 → 阅读设置。
 *   1. **错误边界在最外层**：主题/阅读设置的渲染炸了也要能显示一句可读的失败，否则用户看到的是白屏。
 *   2. **主题只给语义色，不给原始色值**：页面写 `theme.color.text` 之类的语义名，换皮/暗色只改这一处
 *      （语义色的真源是 `@jingluo/design-tokens`；本文件只做 RN 侧形状转换，避免页面直接写 '#111'）。
 *   3. **阅读设置与 Web 的 reading.ts 同语义**：字号/行高/页宽是用户资产，随壳迁移不随实现变。
 *
 * 边界说明：本文件是**唯一**允许 import react-native 的装配文件（页面在 w8-18 才会有更多）。
 * 它不在根 tsconfig 内、也没有安装依赖，所以**从未被类型检查、从未在真机运行**（真机 NOT_RUN）。
 */
import type { ErrorInfo, ReactNode } from 'react'
import { Component, createContext, useContext, useMemo, useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'

import { pickTokens, type Tokens } from '@jingluo/ui-native'
import { useTokens } from '@jingluo/ui-native'

import { buildMeta, recordError } from './logging.js'

import type { RootContainer } from './composeRoot.js'
import type { ShellState } from './bootController.js'
import type { StartupRecoveryReport } from './startupRecovery.js'
import type { ShellUpdateGate } from './updateGateRuntime.js'

/** 语义色板（最小集合）。key 是语义名，不是颜色名——暗色/高对比只改这里。 */
export type MobileTheme = {
  readonly color: {
    readonly background: string
    readonly surface: string
    readonly text: string
    readonly textMuted: string
    readonly border: string
    readonly danger: string
  }
  readonly space: (step: number) => number
  readonly radius: { readonly sm: number; readonly md: number }
}

const themeFromTokens = (tokens: Tokens): MobileTheme => ({
  color: {
    background: tokens.color.bg,
    surface: tokens.color.sidebarFill,
    text: tokens.color.text,
    textMuted: tokens.color.textMuted,
    border: tokens.color.border,
    danger: tokens.color.danger,
  },
  space: (step) => step * tokens.space.xs,
  radius: { sm: tokens.radius.sm, md: tokens.radius.panel },
})

/** Static fallback for error boundaries; normal screens should use the reactive theme. */
export const MOBILE_THEME = themeFromTokens(pickTokens('light'))
export const useMobileTheme = (): MobileTheme => themeFromTokens(useTokens())

/**
 * 阅读设置。`fontScale` 是倍数而不是像素：系统字号（无障碍大字号）与用户选择应当相乘叠加，
 * 直接存 px 会在系统字号变化时把用户的选择吃掉。
 */
export type ReadingSettings = {
  readonly fontScale: number
  readonly lineHeightScale: number
  readonly maxContentWidth: number
}

const DEFAULT_READING: ReadingSettings = { fontScale: 1, lineHeightScale: 1.5, maxContentWidth: 720 }

type ReadingContextValue = {
  readonly settings: ReadingSettings
  readonly setSettings: (next: Partial<ReadingSettings>) => void
}

const ReadingContext = createContext<ReadingContextValue | undefined>(undefined)

export const useReadingSettings = (): ReadingContextValue => {
  const value = useContext(ReadingContext)
  if (value === undefined) {
    // 失败关闭：没有 Provider 就报错，而不是给一份「看起来能用」的默认值——
    // 否则用户改的字号会被静默丢弃，而界面看起来一切正常。
    throw new Error('useReadingSettings 必须在 MobileProviders 内使用')
  }
  return value
}

/**
 * 壳运行时（W11-08）：把 `startShell` 的**结果**交给页面，而不是让页面自己去装配。
 *
 * 三样东西各有用途，缺一件都会让页面走歪：
 *   · `container`  —— 装配好的 F01–F15 用例（`recovery` / `unavailable` 时仍是 null，
 *                    因为那时 composeRoot 没成功；页面据此把写动作全禁用，而不是 new 一份假的）；
 *   · `readOnly`   —— 只读安全模式。**由壳判定**，页面只读它，不自己判（否则两处判定迟早不一致）；
 *   · `startupRecovery` —— 启动恢复报告（几条、每条多少字、失败原因）。数据保护屏把它显示出来，
 *                    失败时那句「未保存内容可能丢失」必须原样出现，不许被吞。
 *   · `updateGate` —— 强制更新门禁的结果（含目标版本号 `requiredVersionCode`）。
 *                    `readOnly` 的语义不变：它只回答「现在要不要锁」；门禁命中时壳把 `readOnly`
 *                    置为 true，同时把「为什么锁、要升到哪一版」放在这里给弹窗与设置页读。
 *                    未检查完 / 检查失败 / 不强制 = `NO_UPDATE_GATE`（放行，绝不因拉取失败锁人）。
 *
 * 与 `useReadingSettings` 同一口径：没有 Provider 就抛错，不给「看起来能用」的默认值。
 */
export type ShellBootFailure = {
  readonly outcome: string
  readonly code: string | null
  readonly subStage?: string | null
  readonly reason: string | null
  readonly steps?: readonly string[]
  readonly gaps?: readonly string[]
}

export type LegacyAutoBackupSummary = {
  readonly name: string
  readonly sizeBytes: number
  readonly mtimeMs: number
}

export type ShellLegacyRecovery = {
  readonly isolatedWorkspace: boolean
  readonly retryPrimaryRecovery: () => Promise<void>
  readonly listLegacyAutoBackups: () => Promise<readonly LegacyAutoBackupSummary[]>
  readonly exportLegacyAutoBackup: (
    name?: string,
  ) => Promise<{ readonly shared: boolean; readonly fileName: string; readonly sizeBytes: number }>
}

export type ShellRuntime = {
  readonly state: ShellState
  readonly container: RootContainer | null
  readonly readOnly: boolean
  readonly startupRecovery: StartupRecoveryReport | null
  readonly updateGate: ShellUpdateGate
  readonly retryBoot?: () => void
  readonly platform?: string
  readonly bootFailure?: ShellBootFailure | null
  readonly failure?: { readonly code: string; readonly message: string } | null
  readonly legacyRecovery?: ShellLegacyRecovery | null
}

const ShellRuntimeContext = createContext<ShellRuntime | undefined>(undefined)

export const useShellRuntime = (): ShellRuntime => {
  const value = useContext(ShellRuntimeContext)
  if (value === undefined) {
    throw new Error('useShellRuntime 必须在 ShellRuntimeProvider 内使用')
  }
  return value
}

export const ShellRuntimeProvider = ({
  value,
  children,
}: {
  readonly value: ShellRuntime
  readonly children: ReactNode
}): ReactNode => <ShellRuntimeContext.Provider value={value}>{children}</ShellRuntimeContext.Provider>

type ErrorBoundaryProps = { readonly children: ReactNode }
type ErrorBoundaryState = { readonly message: string | undefined }

/**
 * 同一次会话里已经报过的渲染错误（`error.message` + 首个栈帧）。
 * 错误边界最怕「出错 → 重渲染 → 又出错」的循环，不封顶就会把日志环形缓冲刷满，
 * 反而把更早的现场挤掉。
 */
const reportedRenderFailures = new Set<string>()
/** 去重集合的上限（兜底，防集合无限增长）：到顶后不再新增键 */
const MAX_REPORTED_RENDER_FAILURES = 20
/** `componentStack` 摘要上限：整棵树写进日志只会挤掉别的字段 */
const COMPONENT_STACK_MAX_CHARS = 600
/** 摘要取前几帧：栈顶几帧就够定位「哪个组件炸的」 */
const COMPONENT_STACK_MAX_FRAMES = 6

/** `error.stack` 的第一帧（去重键的一半）：只取一行，且截断 */
const firstStackFrame = (error: unknown): string => {
  const stack = error instanceof Error ? error.stack : undefined
  if (typeof stack !== 'string') {
    return ''
  }
  const line = stack.split('\n').find((item) => item.trim() !== '')
  return (line ?? '').trim().slice(0, 120)
}

/** React 的组件树栈 → 前几帧摘要（截断）：够定位，不把整棵树灌进日志 */
const summarizeComponentStack = (componentStack: string | null | undefined): string | undefined => {
  if (typeof componentStack !== 'string') {
    return undefined
  }
  const frames = componentStack
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  if (frames.length === 0) {
    return undefined
  }
  return frames.slice(0, COMPONENT_STACK_MAX_FRAMES).join(' <- ').slice(0, COMPONENT_STACK_MAX_CHARS)
}

/**
 * 全局错误边界。React 只支持 class 组件做边界，这是唯一一处 class。
 * 不展示 error.stack：真机上那是给诊断用的，不该出现在用户可见区域（10 §5.9 脱敏）。
 */
class GlobalErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { message: undefined }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { message: error instanceof Error ? error.message : 'unknown error' }
  }

  /**
   * 渲染兜底必须留痕：崩了却没有任何记录，等于「线上什么都没发生」，排查时只剩用户一句「白屏」。
   *
   * 三条硬约束（这一处是启动路径，写坏了两头都完）：
   *   1. 整体 try/catch —— 诊断出口自己抛错时绝不能让错误边界二次崩溃；
   *   2. `componentStack` 截断成前几帧摘要，`error.stack` 由采集层 `errorMeta` 统一截断；
   *   3. 同一条错误（message + 首个栈帧）一次会话只记一条，避免错误循环刷屏。
   * 只写诊断，**不改渲染结论**：state 仍由 `getDerivedStateFromError` 决定，children 包装层级不变。
   */
  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    try {
      const message = error instanceof Error ? error.message : String(error)
      const dedupeKey = `${message}::${firstStackFrame(error)}`
      if (reportedRenderFailures.size >= MAX_REPORTED_RENDER_FAILURES || reportedRenderFailures.has(dedupeKey)) {
        return
      }
      reportedRenderFailures.add(dedupeKey)
      const componentStack = summarizeComponentStack(info.componentStack)
      recordError(
        'ui: render failed (error boundary)',
        {
          ...buildMeta({ flow: 'ui', stage: 'ui.render', attempt: 1, status: 'error', retryable: false }),
          didCrash: true,
          ...(componentStack === undefined ? {} : { componentStack }),
        },
        error,
      )
    } catch {
      // 宁可少一条日志，也不能因为写日志而二次崩溃
    }
  }

  override render(): ReactNode {
    const { message } = this.state
    if (message === undefined) {
      return this.props.children
    }
    return (
      <View style={styles.centered}>
        <Text style={styles.title}>界面加载失败</Text>
        <Text style={styles.body}>{message}</Text>
        <Text style={styles.hint}>已保存的数据没有受影响；请重启应用或从「数据保护」导出备份。</Text>
      </View>
    )
  }
}

export const MobileProviders = ({ children }: { readonly children: ReactNode }): ReactNode => {
  const [settings, setSettingsState] = useState<ReadingSettings>(DEFAULT_READING)
  const reading = useMemo<ReadingContextValue>(
    () => ({
      settings,
      setSettings: (next) => setSettingsState((current) => ({ ...current, ...next })),
    }),
    [settings],
  )
  return (
    <GlobalErrorBoundary>
      <ReadingContext.Provider value={reading}>{children}</ReadingContext.Provider>
    </GlobalErrorBoundary>
  )
}

const styles = StyleSheet.create({
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: MOBILE_THEME.space(6) },
  title: { fontSize: 18, fontWeight: '600', color: MOBILE_THEME.color.text, marginBottom: MOBILE_THEME.space(2) },
  body: { fontSize: 14, color: MOBILE_THEME.color.textMuted, textAlign: 'center' },
  hint: { fontSize: 13, color: MOBILE_THEME.color.textMuted, marginTop: MOBILE_THEME.space(4), textAlign: 'center' },
})
