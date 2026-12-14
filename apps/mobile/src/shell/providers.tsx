/**
 * 应用级 Provider 组合 —— 03 §2「Application Shell 负责全局错误边界、全局主题」。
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
    throw new Error('useReadingSettings 必须在 MobileProviders 内使用')
  }
  return value
}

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
  readonly inheritMissReported?: 'absent' | 'unreadable' | null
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

const reportedRenderFailures = new Set<string>()
const MAX_REPORTED_RENDER_FAILURES = 20
const COMPONENT_STACK_MAX_CHARS = 600
const COMPONENT_STACK_MAX_FRAMES = 6

const firstStackFrame = (error: unknown): string => {
  const stack = error instanceof Error ? error.stack : undefined
  if (typeof stack !== 'string') {
    return ''
  }
  const line = stack.split('\n').find((item) => item.trim() !== '')
  return (line ?? '').trim().slice(0, 120)
}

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

class GlobalErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { message: undefined }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { message: error instanceof Error ? error.message : 'unknown error' }
  }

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
