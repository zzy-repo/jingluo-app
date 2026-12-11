import { messages } from '../../../../../src/i18n/index.js'

const zh = messages.zh as Readonly<Record<string, string>>
const en = messages.en as Readonly<Record<string, string>>

const WALLET_LOCAL_KEYS = new Set<string>([
  'wallet.payReturnChecking',
  'wallet.payReturnStillPending',
  'wallet.payReturnConfirmed',
  'wallet.payReturnFailed',
  'wallet.copyDiagnostic',
  'wallet.reportProblem',
  'wallet.refresh',
  'wallet.balanceNeedsLogin',
  'wallet.balanceUnwired',
])

/** 钱包页本地兼容入口（真源已收口至 `src/i18n/fragments/wave2-unify.ts`）。 */
export const walletCopy = (key: string, locale = 'zh-CN'): string | null => {
  if (!WALLET_LOCAL_KEYS.has(key)) {
    return null
  }
  const table = locale === 'zh-CN' ? zh : en
  return Object.prototype.hasOwnProperty.call(table, key) ? (table[key] ?? null) : null
}
