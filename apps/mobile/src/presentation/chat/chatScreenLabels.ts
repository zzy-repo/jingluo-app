import { useSettings } from '../../../../../src/services/settings.js'
import { messages } from './chatI18n.js'
import type { ChatWorkbenchLabels } from './ChatWorkbench.js'

export type LocalWorkbenchLabels = Omit<
  ChatWorkbenchLabels,
  'placeholder' | 'greeting' | 'caveat' | 'thinking' | 'search'
>

const buildWorkbenchI18n = (m: typeof messages.zh | typeof messages.en) => ({
  appTitle: m['mobileChat.workbench.appTitle'],
  nav: {
    sessions: m['mobileChat.workbench.nav.sessions'],
    models: m['mobileChat.workbench.nav.models'],
    wallet: m['mobileChat.workbench.nav.wallet'],
    login: m['mobileChat.workbench.nav.login'],
    profile: m['mobileChat.workbench.nav.profile'],
    settings: m['mobileChat.workbench.nav.settings'],
  },
  drawer: {
    renameFailed: m['mobileChat.workbench.drawer.renameFailed'],
    selectUnavailable: m['mobileChat.workbench.drawer.selectUnavailable'],
    exportUnavailable: m['mobileChat.workbench.drawer.exportUnavailable'],
  },
  labels: {
    send: m['mobileChat.workbench.label.send'],
    stop: m['mobileChat.workbench.label.stop'],
    streaming: m['mobileChat.workbench.label.streaming'],
    empty: m['mobileChat.workbench.label.empty'],
    emptyHint: m['mobileChat.workbench.label.emptyHint'],
    jumpToBottom: m['mobileChat.workbench.label.jumpToBottom'],
    blockedIme: m['mobileChat.workbench.label.blockedIme'],
    blockedStreaming: m['mobileChat.workbench.label.blockedStreaming'],
    blockedEmpty: m['mobileChat.workbench.label.blockedEmpty'],
    blockedAssembly: m['mobileChat.workbench.label.blockedAssembly'],
    blockedSession: m['mobileChat.workbench.label.blockedSession'],
    errorTitle: m['mobileChat.workbench.label.errorTitle'],
    retry: m['mobileChat.workbench.label.retry'],
    branchPrev: m['mobileChat.workbench.label.branchPrev'],
    branchNext: m['mobileChat.workbench.label.branchNext'],
    failed: m['mobileChat.workbench.label.failed'],
    interruptedPrefix: m['mobileChat.workbench.label.interruptedPrefix'],
    interruptedSuffix: m['mobileChat.workbench.label.interruptedSuffix'],
    tokenUsage: m['mobileChat.workbench.label.tokenUsage'],
    tokenUsageUnavailable: m['mobileChat.workbench.label.tokenUsageUnavailable'],
    tokenUsagePending: m['mobileChat.workbench.label.tokenUsagePending'],
    tokenUsageInput: m['mobileChat.workbench.label.tokenUsageInput'],
    tokenUsageOutput: m['mobileChat.workbench.label.tokenUsageOutput'],
    tokenUsageTotal: m['mobileChat.workbench.label.tokenUsageTotal'],
    tokenUsageCacheRead: m['mobileChat.workbench.label.tokenUsageCacheRead'],
    tokenUsageCacheWrite: m['mobileChat.workbench.label.tokenUsageCacheWrite'],
    tokenUsageClose: m['mobileChat.workbench.label.tokenUsageClose'],
    attachLabel: m['mobileChat.workbench.label.attachLabel'],
    voiceLabel: m['mobileChat.workbench.label.voiceLabel'],
    attachUnavailable: m['mobileChat.workbench.label.attachUnavailable'],
    voiceUnavailable: m['mobileChat.workbench.label.voiceUnavailable'],
    loadOlderMessages: m['mobileChat.workbench.label.loadOlderMessages'],
    loadOlderMessagesRemaining: m['mobileChat.workbench.label.loadOlderMessagesRemaining'],
    loadingOlderMessages: m['mobileChat.workbench.label.loadingOlderMessages'],
    loadOlderMessagesRetry: m['mobileChat.workbench.label.loadOlderMessagesRetry'],
  } satisfies LocalWorkbenchLabels,
})

export const WORKBENCH_I18N = {
  zh: buildWorkbenchI18n(messages.zh),
  en: buildWorkbenchI18n(messages.en),
} as const

export interface WorkbenchI18n {
  readonly appTitle: string
  readonly nav: Record<keyof typeof WORKBENCH_I18N.zh.nav, string>
  readonly drawer: Record<keyof typeof WORKBENCH_I18N.zh.drawer, string>
  readonly labels: LocalWorkbenchLabels
}

export const useWorkbenchI18n = (): WorkbenchI18n => {
  const locale = useSettings((state) => state.locale)
  return locale === 'zh-CN' ? WORKBENCH_I18N.zh : WORKBENCH_I18N.en
}
