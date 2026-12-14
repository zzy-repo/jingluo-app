/**
 * testID 规范与**唯一稳定 ID**的单一真源。
 *
 * 为什么要一个集中表：11-platform-chat §6.1 要求「关键动作可被读屏识别，并通过唯一且稳定的
 * testID 定位」。以前（Web 树）testID 是各组件里的内联字面量，E2E 与截图脚本靠字符串搜索，
 * 改一个字就断一批脚本，而且没人能回答「这个 testID 有没有被用过第二次」。这里把三件事变成
 * 机械可查：
 *   1. 形状：`w8.<area>.<element>`，area/element 只用 ASCII 字母数字（中文/空格/下划线会把
 *      各类选择器与脚本历史搞乱）；
 *   2. 唯一：所有静态 testID 必须由 `TEST_IDS` 提供，值全表唯一（`collectTestIds` 可查）；
 *   3. 不内联：组件/屏幕源码里禁止 `testID="..."` 字面量（`scanTestIdSources` 可查）。
 *
 * 列表项（消息气泡、恢复点行）无法预先生成，用 `itemTestId(area, element, key)` 按业务主键派生：
 * 它的唯一性由列表 keyExtractor 用同一个主键保证（见 chat/MessageList.tsx 的稳定 ID 契约）。
 *
 * 本文件是纯函数 + 冻结数据，不 import react-native，能被 node:test 直接覆盖。
 */

export const TEST_ID_PREFIX = 'w8'

/** `w8.<area>.<element>`；两段都必须是 ASCII 字母开头的驼峰/短标识 */
export const TEST_ID_PATTERN = /^w8\.[a-z][a-zA-Z0-9]*\.[a-zA-Z][a-zA-Z0-9]*$/

/** 派生 ID 的附加段：只允许 ASCII 字母数字与 `-`（业务主键里的其它字符一律替换成 `-`） */
const ID_SEGMENT_UNSAFE = /[^a-zA-Z0-9-]/g

export const testId = (area: string, element: string): string => {
  const value = `${TEST_ID_PREFIX}.${area}.${element}`
  if (!TEST_ID_PATTERN.test(value)) {
    throw new Error(`testID 形状非法：${value}（要求 w8.<area>.<element>）`)
  }
  return value
}

/** 列表项 testID：`itemTestId('chat', 'bubble', 'm-42')` → `w8.chat.bubble.m-42` */
export const itemTestId = (area: string, element: string, key: string): string => {
  const base = testId(area, element)
  const segment = key.replace(ID_SEGMENT_UNSAFE, '-')
  if (segment.length === 0) {
    throw new Error(`列表项 testID 的主键为空：${area}.${element}`)
  }
  return `${base}.${segment}`
}

/**
 * 静态 testID 全表。命名规则：area 用业务域（common / chat / dataProtection / settings），
 * element 用「动词 + 名词」或「名词 + 用途」，**不出现行号/序号**（序号会随需求变动漂移）。
 */
export const TEST_IDS = Object.freeze({
  common: Object.freeze({
    button: testId('common', 'button'),
    text: testId('common', 'text'),
    input: testId('common', 'input'),
    inputCounter: testId('common', 'inputCounter'),
    inputError: testId('common', 'inputError'),
    modal: testId('common', 'modal'),
    modalBackdrop: testId('common', 'modalBackdrop'),
    modalConfirm: testId('common', 'modalConfirm'),
    modalCancel: testId('common', 'modalCancel'),
    toast: testId('common', 'toast'),
    toastAction: testId('common', 'toastAction'),
    list: testId('common', 'list'),
    emptyState: testId('common', 'emptyState'),
    emptyStateAction: testId('common', 'emptyStateAction'),
    errorState: testId('common', 'errorState'),
    errorStateRetry: testId('common', 'errorStateRetry'),
  }),
  chat: Object.freeze({
    screen: testId('chat', 'screen'),
    messageList: testId('chat', 'messageList'),
    messageBubble: testId('chat', 'messageBubble'),
    messageStatus: testId('chat', 'messageStatus'),
    streamCursor: testId('chat', 'streamCursor'),
    composer: testId('chat', 'composer'),
    composerInput: testId('chat', 'composerInput'),
    composerSend: testId('chat', 'composerSend'),
    composerStop: testId('chat', 'composerStop'),
    composerBlocked: testId('chat', 'composerBlocked'),
    composerEditHeader: testId('chat', 'composerEditHeader'),
    composerEditCancel: testId('chat', 'composerEditCancel'),
    jumpToBottom: testId('chat', 'jumpToBottom'),
    restorePreview: testId('chat', 'restorePreview'),
    restoreConfirm: testId('chat', 'restoreConfirm'),
    restoreCancel: testId('chat', 'restoreCancel'),
    restoreTruncatedWarn: testId('chat', 'restoreTruncatedWarn'),
    errorBanner: testId('chat', 'errorBanner'),
    messageFeedback: testId('chat', 'messageFeedback'),
    modelFeedbackModal: testId('chat', 'modelFeedbackModal'),
    modelFeedbackNote: testId('chat', 'modelFeedbackNote'),
    modelFeedbackSend: testId('chat', 'modelFeedbackSend'),
    modelFeedbackExportFile: testId('chat', 'modelFeedbackExportFile'),
    modelFeedbackCopy: testId('chat', 'modelFeedbackCopy'),
    modelFeedbackClose: testId('chat', 'modelFeedbackClose'),
    modelFeedbackStatus: testId('chat', 'modelFeedbackStatus'),
    modelFeedbackSuccessModal: testId('chat', 'modelFeedbackSuccessModal'),
    modelFeedbackReceipt: testId('chat', 'modelFeedbackReceipt'),
    modelFeedbackSuccessConfirm: testId('chat', 'modelFeedbackSuccessConfirm'),
  }),
  dataProtection: Object.freeze({
    screen: testId('dataProtection', 'screen'),
    statusBadge: testId('dataProtection', 'statusBadge'),
    lastSavedRow: testId('dataProtection', 'lastSavedRow'),
    snapshotRow: testId('dataProtection', 'snapshotRow'),
    pendingRow: testId('dataProtection', 'pendingRow'),
    limitationRow: testId('dataProtection', 'limitationRow'),
    failureRow: testId('dataProtection', 'failureRow'),
    failureDetail: testId('dataProtection', 'failureDetail'),
    claimWarning: testId('dataProtection', 'claimWarning'),
    backupNow: testId('dataProtection', 'backupNow'),
    exportEncrypted: testId('dataProtection', 'exportEncrypted'),
    restoreEntry: testId('dataProtection', 'restoreEntry'),
    restorePreview: testId('dataProtection', 'restorePreview'),
    restoreConfirm: testId('dataProtection', 'restoreConfirm'),
    dismissFailure: testId('dataProtection', 'dismissFailure'),
  }),
  settings: Object.freeze({
    screen: testId('settings', 'screen'),
    sectionChat: testId('settings', 'sectionChat'),
    sectionAppearance: testId('settings', 'sectionAppearance'),
    sectionDataProtection: testId('settings', 'sectionDataProtection'),
    themeOption: testId('settings', 'themeOption'),
    resetButton: testId('settings', 'resetButton'),
  }),
} as const)

export type TestIdTree = typeof TEST_IDS

export interface TestIdFinding {
  readonly kind: 'duplicate' | 'malformed'
  readonly path: string
  readonly detail: string
}

export interface TestIdCollection {
  readonly ids: readonly string[]
  readonly findings: readonly TestIdFinding[]
}

/**
 * 遍历 testID 树：查重复与形状。
 * 入参用 unknown 而不是 TestIdTree，是为了让用例能喂一棵**故意违规**的树（负向对照）。
 */
export const collectTestIds = (tree: unknown): TestIdCollection => {
  const ids: string[] = []
  const findings: TestIdFinding[] = []
  const walk = (node: unknown, path: string): void => {
    if (typeof node === 'string') {
      ids.push(node)
      if (!TEST_ID_PATTERN.test(node)) {
        findings.push({ kind: 'malformed', path, detail: node })
      }
      return
    }
    if (node && typeof node === 'object') {
      for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
        walk(child, path === '' ? key : `${path}.${key}`)
      }
    }
  }
  walk(tree, '')
  const seen = new Map<string, string>()
  for (const id of ids) {
    const first = seen.get(id)
    if (first !== undefined) {
      findings.push({ kind: 'duplicate', path: first, detail: id })
    } else {
      seen.set(id, id)
    }
  }
  return { ids, findings }
}

export const BACKDROP_IDS = Object.freeze({
  id1: 'w8.chat.backdrop',
})

export const COMPACTION_IDS = Object.freeze({
  bar: testId('chat', 'compactionBar'),
  toggle: testId('chat', 'compactionToggle'),
  recompact: testId('chat', 'compactionRecompact'),
  correct: testId('chat', 'compactionCorrect'),
  technical: testId('chat', 'compactionTechnical'),
  enabledSwitch: testId('settings', 'compactionEnabledSwitch'),
  customModelSwitch: testId('settings', 'compactionCustomModelSwitch'),
})

export const compactionSectionId = (sectionId: string): string =>
  itemTestId('chat', 'compactionSection', sectionId)

export const COMPACTION_MOUNT_IDS = Object.freeze({
  correction: testId('chat', 'compactionCorrection'),
  correctionInput: testId('chat', 'compactionCorrectionInput'),
  correctionSubmit: testId('chat', 'compactionCorrectionSubmit'),
  correctionCancel: testId('chat', 'compactionCorrectionCancel'),
  status: testId('chat', 'compactionStatus'),
})

export const compactionCorrectionSectionId = (sectionId: string): string =>
  itemTestId('chat', 'compactionCorrectionSection', sectionId)

export const CONTEXT_TRIM_IDS = Object.freeze({
  notice: testId('chat', 'contextTrimNotice'),
})

export const CHAT_SETTINGS_IDS = Object.freeze({
  open: testId('chat', 'settingsOpen'),
  sheet: testId('chat', 'settingsSheet'),
  close: testId('chat', 'settingsClose'),
  back: testId('chat', 'settingsBack'),
  promptRow: testId('chat', 'settingsPromptRow'),
  backgroundRow: testId('chat', 'settingsBackgroundRow'),
  promptInput: testId('chat', 'settingsPromptInput'),
  promptCount: testId('chat', 'settingsPromptCount'),
  promptTooLong: testId('chat', 'settingsPromptTooLong'),
  promptFailed: testId('chat', 'settingsPromptFailed'),
  promptSave: testId('chat', 'settingsPromptSave'),
  promptCancel: testId('chat', 'settingsPromptCancel'),
  preview: testId('chat', 'settingsBackgroundPreview'),
  upload: testId('chat', 'settingsBackgroundUpload'),
  opacity: testId('chat', 'settingsBackgroundOpacity'),
  blur: testId('chat', 'settingsBackgroundBlur'),
  reset: testId('chat', 'settingsBackgroundReset'),
  save: testId('chat', 'settingsBackgroundSave'),
  status: testId('chat', 'settingsBackgroundStatus'),
  scopeNote: testId('chat', 'settingsScopeNote'),
})

export const chatBackgroundStyleTestId = (style: string): string =>
  itemTestId('chat', 'settingsBackgroundStyle', style)

export const V1_ERROR_IDS = Object.freeze({
  technicalToggle: testId('chat', 'errorTechnicalToggle'),
  technicalDetail: testId('chat', 'errorTechnicalDetail'),
})

export const CHAT_WORKBENCH_IDS = Object.freeze({
  branchSwitcher: testId('chat', 'branchSwitcher'),
  branchPrev: testId('chat', 'branchPrev'),
  branchNext: testId('chat', 'branchNext'),
  recoveryBanner: testId('chat', 'recoveryBanner'),
  recoveryDetail: testId('chat', 'recoveryDetail'),
  assemblyBanner: testId('chat', 'assemblyBanner'),
  scrollAnchor: testId('chat', 'scrollAnchor'),
  emptyState: testId('chat', 'emptyState'),
  errorFeedback: testId('chat', 'errorFeedback'),
})

export const chatInterruptedRowId = (messageId: string): string => itemTestId('chat', 'interruptedRow', messageId)

export const chatVersionLabelId = (messageId: string): string => itemTestId('chat', 'versionLabel', messageId)

export const COMPOSER_MODEL_PICKER_IDS = Object.freeze({
  menu: 'composer-model-menu',
  selected: 'composer-model-selected',
})

export const MESSAGE_TOKEN_USAGE_GRABBER_ID = 'chat-token-usage-grabber'

export const messageTokenUsageTestIds = (messageId: string) => ({
  button: `chat-token-usage-button-${messageId}`,
  backdrop: `chat-token-usage-backdrop-${messageId}`,
  panel: `chat-token-usage-panel-${messageId}`,
  close: `chat-token-usage-close-${messageId}`,
  cost: `chat-token-usage-cost-${messageId}`,
  input: {
    price: `chat-token-usage-input-price-${messageId}`,
    tokens: `chat-token-usage-input-tokens-${messageId}`,
    cost: `chat-token-usage-input-cost-${messageId}`,
  },
  output: {
    price: `chat-token-usage-output-price-${messageId}`,
    tokens: `chat-token-usage-output-tokens-${messageId}`,
    cost: `chat-token-usage-output-cost-${messageId}`,
  },
})

export const ACCOUNT_TEST_IDS = Object.freeze({
  loginScreen: testId('accounts', 'loginScreen'),
  loginEmail: testId('accounts', 'loginEmail'),
  loginPassword: testId('accounts', 'loginPassword'),
  loginPasswordToggle: testId('accounts', 'loginPasswordToggle'),
  loginSubmit: testId('accounts', 'loginSubmit'),
  loginError: testId('accounts', 'loginError'),
  loginNotice: testId('accounts', 'loginNotice'),
  loginForgot: testId('accounts', 'loginForgot'),
  loginToRegister: testId('accounts', 'loginToRegister'),
  loginSkip: testId('accounts', 'loginSkip'),
  authSegment: testId('accounts', 'authSegment'),
  authSegmentLogin: testId('accounts', 'authSegmentLogin'),
  authSegmentRegister: testId('accounts', 'authSegmentRegister'),
  registrationClosed: testId('accounts', 'registrationClosed'),
  registerScreen: testId('accounts', 'registerScreen'),
  registerEmail: testId('accounts', 'registerEmail'),
  registerPassword: testId('accounts', 'registerPassword'),
  registerPasswordToggle: testId('accounts', 'registerPasswordToggle'),
  registerConfirmPasswordToggle: testId('accounts', 'registerConfirmPasswordToggle'),
  registerConfirmPassword: testId('accounts', 'registerConfirmPassword'),
  registerInvitationCode: testId('accounts', 'registerInvitationCode'),
  registerInvitationCodeHint: testId('accounts', 'registerInvitationCodeHint'),
  registerVerifyCode: testId('accounts', 'registerVerifyCode'),
  registerSendCode: testId('accounts', 'registerSendCode'),
  registerSubmit: testId('accounts', 'registerSubmit'),
  registerError: testId('accounts', 'registerError'),
  registerSendCodeError: testId('accounts', 'registerSendCodeError'),
  registerToLogin: testId('accounts', 'registerToLogin'),
  registerToLoginLink: testId('accounts', 'registerToLoginLink'),
  registerSkip: testId('accounts', 'registerSkip'),
  registerForgot: testId('accounts', 'registerForgot'),
  twoFactorScreen: testId('accounts', 'twoFactorScreen'),
  twoFactorCode: testId('accounts', 'twoFactorCode'),
  twoFactorSubmit: testId('accounts', 'twoFactorSubmit'),
  twoFactorBack: testId('accounts', 'twoFactorBack'),
  twoFactorError: testId('accounts', 'twoFactorError'),
  forgotScreen: testId('accounts', 'forgotScreen'),
  forgotEmail: testId('accounts', 'forgotEmail'),
  forgotSubmit: testId('accounts', 'forgotSubmit'),
  forgotError: testId('accounts', 'forgotError'),
  resetScreen: testId('accounts', 'resetScreen'),
  resetCode: testId('accounts', 'resetCode'),
  resetPassword: testId('accounts', 'resetPassword'),
  resetPasswordToggle: testId('accounts', 'resetPasswordToggle'),
  resetBack: testId('accounts', 'resetBack'),
  resetSubmit: testId('accounts', 'resetSubmit'),
  resetError: testId('accounts', 'resetError'),
  profileScreen: testId('accounts', 'profileScreen'),
  profileStatus: testId('accounts', 'profileStatus'),
  profileEmail: testId('accounts', 'profileEmail'),
  profileBinding: testId('accounts', 'profileBinding'),
  profileBalance: testId('accounts', 'profileBalance'),
  profileBindingButton: testId('accounts', 'profileBindingButton'),
  profileLogout: testId('accounts', 'profileLogout'),
  profileLogoutAll: testId('accounts', 'profileLogoutAll'),
  quotaNotice: testId('accounts', 'quotaNotice'),
  quotaNoticeDismiss: testId('accounts', 'quotaNoticeDismiss'),
})

export const BASELINE_AUTH_TEST_IDS = Object.freeze({
  card: 'settings-auth-card',
  email: 'settings-auth-email',
  code: 'settings-auth-code',
  sendCode: 'settings-auth-send-code',
  password: 'settings-auth-password',
  confirm: 'settings-auth-confirm',
  confirmError: 'settings-auth-confirm-error',
  submit: 'settings-auth-submit',
  notice: 'settings-auth-notice',
})

export const SETTINGS_FEEDBACK_IDS = Object.freeze({
  sheet: testId('settings', 'feedbackSheet'),
  previewBox: testId('settings', 'feedbackPreviewBox'),
  nextStep: testId('settings', 'feedbackNextStep'),
  prevStep: testId('settings', 'feedbackPrevStep'),
  categoryBug: testId('settings', 'feedbackCategoryBug'),
  categoryFeature: testId('settings', 'feedbackCategoryFeature'),
  categoryOther: testId('settings', 'feedbackCategoryOther'),
  noteInput: testId('settings', 'feedbackNoteInput'),
  sendButton: testId('settings', 'feedbackSendButton'),
  copyBundle: testId('settings', 'feedbackCopyBundle'),
  successModal: testId('settings', 'feedbackSuccessModal'),
  successConfirm: testId('settings', 'feedbackSuccessConfirm'),
  receipt: testId('settings', 'feedbackReceipt'),
  error: testId('settings', 'feedbackError'),
})

export const RESCUE_IDS = Object.freeze({
  feedbackOpen: testId('rescue', 'feedbackOpen'),
  retry: testId('rescue', 'retry'),
})

export const WALLET_IDS = Object.freeze({
  screen: testId('wallet', 'screen'),
  balanceCard: testId('wallet', 'balanceCard'),
  balanceAmount: testId('wallet', 'balanceAmount'),
  balanceUnit: testId('wallet', 'balanceUnit'),
  recharge: testId('wallet', 'recharge'),
  transactions: testId('wallet', 'transactions'),
  redeemBlock: testId('wallet', 'redeemBlock'),
  redeemNotice: testId('wallet', 'redeemNotice'),
  goRedeem: testId('wallet', 'goRedeem'),
  toast: testId('wallet', 'toast'),
  cardMasked: testId('wallet', 'cardMasked'),
  openCards: testId('wallet', 'openCards'),
  cardsError: testId('wallet', 'cardsError'),
  cardsErrorText: testId('wallet', 'cardsErrorText'),
  cardsRetry: 'account-consume-cards-retry',
  cardsLogin: 'account-consume-cards-login',
  orderList: testId('wallet', 'orderList'),
  emptyState: testId('wallet', 'emptyState'),
  buyOpen: 'account-consume-buy-open',
  buyLoginAction: 'account-consume-buy-login',
  buyLoginCancel: 'account-consume-buy-login-cancel',
  buyLoginPrompt: 'account-consume-buy-login-prompt',
  buyLoginDialog: testId('wallet', 'payLoginDialog'),
  historyEntry: 'account-consume-history',
  historyPage: testId('wallet', 'historyPage'),
  sourceMask: 'account-consume-source-mask',
  sourceSheet: 'account-consume-source-sheet',
  sourceBuiltin: 'account-consume-source-builtin',
  sourceThird: 'account-consume-source-third',
  sourceDeepseek: 'account-consume-source-deepseek',
  sourceAnthropic: 'account-consume-source-anthropic',
  sourceSave: 'account-consume-source-save',
  sourceCancel: 'account-consume-source-cancel',
  payReturnStatus: testId('wallet', 'payReturnStatus'),
  payReturnRefresh: testId('wallet', 'payReturnRefresh'),
  payReturnDiagnostic: testId('wallet', 'payReturnDiagnostic'),
  redeemDiagnostic: testId('wallet', 'redeemDiagnostic'),
  historyDiagnostic: testId('wallet', 'historyDiagnostic'),
})

export const walletOrderRowId = (orderId: string): string => itemTestId('wallet', 'orderRow', orderId)

export const walletCopyCardId = (orderId: string): string => itemTestId('wallet', 'copyCard', orderId)

export const LEGACY_INHERIT_IDS = Object.freeze({
  choiceCard: testId('boot', 'legacyInheritChoiceCard'),
  confirmButton: testId('boot', 'legacyInheritConfirm'),
  skipButton: testId('boot', 'legacyInheritSkip'),
  foregroundHint: testId('boot', 'legacyKeepForegroundHint'),
  spaceBlockedCard: testId('boot', 'legacySpaceBlockedCard'),
  spaceRetryButton: testId('boot', 'legacySpaceRetry'),
  spaceSkipButton: testId('boot', 'legacySpaceSkip'),
  homeBanner: testId('chat', 'legacyRecoveryHomeBanner'),
  homeRetryButton: testId('chat', 'legacyRecoveryHomeRetry'),
  homeDismissButton: testId('chat', 'legacyRecoveryHomeDismiss'),
  drawerBanner: testId('chat', 'legacyRecoveryDrawerBanner'),
  drawerRetryButton: testId('chat', 'legacyRecoveryDrawerRetry'),
  drawerDismissButton: testId('chat', 'legacyRecoveryDrawerDismiss'),
})
