/**
 * 预览渲染器：按 page × state 喂给生产 Screen props；ShellRuntimeProvider 显式给 container: null。
 */
import type { ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'
import { SafeAreaProvider } from 'react-native-safe-area-context'

import { ChatWorkbench } from '../../presentation/chat/ChatWorkbench.js'
import { createAuthTranslator } from '../../presentation/accounts/authI18n.js'
import { LoginScreen } from '../../presentation/accounts/LoginScreen.js'
import { SettingsDataPage } from '../../presentation/settings/SettingsScreen.js'
import { WalletScreen } from '../../presentation/wallet/WalletScreen.js'
import { browserClipboardHost } from '../../infrastructure/platform/clipboardAudioPortWeb.js'
import { ShellRuntimeProvider, type ShellRuntime } from '../../shell/providers.js'
import { NO_UPDATE_GATE } from '../../shell/updateGateRuntime.js'
import { MOCK_CHAT_ACTIONS, MOCK_CHAT_LABELS, mockChatView, mockUsagePricing } from '../mock/chat.js'
import { mockLoginView } from '../mock/login.js'
import { mockSettingsTranslate, mockSettingsView } from '../mock/settings.js'
import { mockWalletTranslate, mockWalletView } from '../mock/wallet.js'
import type { PreviewPageId } from './catalog.js'
import type { PreviewState } from './state.js'

const PREVIEW_RUNTIME: ShellRuntime = {
  state: 'ready',
  container: null,
  readOnly: false,
  startupRecovery: null,
  updateGate: NO_UPDATE_GATE,
}
const ZERO_INSETS = { top: 0, bottom: 0 } as const
const noop = (): void => undefined
const authT = createAuthTranslator('zh')
const previewCopy = (text: string): void => {
  void browserClipboardHost()?.writeText(text)
}

const RENDERERS: Record<PreviewPageId, (state: PreviewState) => ReactNode> = {
  login: (state) => (
    <LoginScreen
      view={mockLoginView(state)}
      t={authT}
      onEmailChanged={noop}
      onPasswordChanged={noop}
      onFieldBlur={noop}
      onTogglePasswordVisible={noop}
      onSubmit={noop}
      onForgotPassword={noop}
      onToRegister={noop}
      insets={ZERO_INSETS}
    />
  ),
  wallet: (state) => (
    <WalletScreen
      view={mockWalletView(state)}
      t={mockWalletTranslate}
      onRecharge={noop}
      onOpenTransactions={noop}
      onGoRedeem={async () => false}
      onDismissToast={noop}
      redeemBusy={state === 'loading'}
      redeemWired
    />
  ),
  chat: (state) => (
    <ChatWorkbench
      view={mockChatView(state)}
      usagePricingFor={state === 'normal' ? mockUsagePricing : undefined}
      labels={MOCK_CHAT_LABELS}
      insets={ZERO_INSETS}
      actions={MOCK_CHAT_ACTIONS}
      onOpenSettingsData={noop}
      onOpenWallet={noop}
      onCopyMessage={previewCopy}
    />
  ),
  settings: (state) => (
    <SettingsDataPage
      view={mockSettingsView(state)}
      t={mockSettingsTranslate}
      insets={ZERO_INSETS}
      onSelectTheme={noop}
      onOpenDataProtection={noop}
    />
  ),
}

export const PreviewScreen = ({
  page,
  state,
}: {
  readonly page: PreviewPageId
  readonly state: PreviewState
}): ReactNode => (
  <SafeAreaProvider>
    <ShellRuntimeProvider value={PREVIEW_RUNTIME}>
      <View style={styles.host} testID={`preview-host-${page}-${state}`}>
        {RENDERERS[page](state)}
      </View>
    </ShellRuntimeProvider>
  </SafeAreaProvider>
)

const styles = StyleSheet.create({
  host: { flex: 1, minHeight: 0 },
})
