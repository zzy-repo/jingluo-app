/** 钱包页 Mock 场景（复用 createWalletState 与 walletScreenView，仅固定样本，不发请求）。 */
import { isTranslationKey, translateUntrusted } from '../../../../../src/i18n/index.js'
import {
  createWalletState,
  walletScreenView,
  type WalletOrderLike,
  type WalletScreenView,
  type WalletState,
} from '../../presentation/wallet/walletViewModel.js'
import type { PreviewState } from '../preview/state.js'

export const mockWalletTranslate = (key: string): string =>
  isTranslationKey(key) ? translateUntrusted(key) : key

const fixedTimestamp = (ms: number | null): string => {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return ''
  const d = new Date(ms)
  const pad2 = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

const ORDERS: readonly WalletOrderLike[] = Object.freeze([
  { orderId: 'ord-preview-0001', status: 'paid', amountYuan: 6, createdAtMs: 1735660800000 },
  { orderId: 'ord-preview-0000', status: 'fulfilled', amountYuan: 30, createdAtMs: 1735574400000 },
])

const mockWalletState = (state: PreviewState): WalletState => {
  if (state === 'empty') return createWalletState({ balanceUsd: 0, balanceUpdatedAtMs: 1735660800000 })
  if (state === 'loading') {
    return createWalletState({
      balanceUsd: null,
      orders: ORDERS,
      redeem: { kind: 'processing', noticeKey: 'consumeRedeemProcessing' },
    })
  }
  const base = { balanceUsd: 128.5, balanceUpdatedAtMs: 1735660800000, cardMasked: '••••3456', orders: ORDERS }
  return createWalletState(
    state === 'error' ? { ...base, redeem: { kind: 'error', noticeKey: 'wallet.noticeRedeemFailed' } } : base,
  )
}

export const mockWalletView = (state: PreviewState): WalletScreenView =>
  walletScreenView(mockWalletState(state), fixedTimestamp)
