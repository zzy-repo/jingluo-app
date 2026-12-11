/**
 * Web 端支付跳页回前台对账观察器：
 * 补齐 Web 版 `window.location.assign` / 新标签页打开收银台后，用户切回网页时的自动查单核验闭环。
 */
export interface WebPayReturnSession {
  readonly orderId: string
  readonly openedAt: number
}

const PENDING_ORDER_STORAGE_KEY = 'jingluo:web:pending-checkout-order'

export const rememberPendingWebPayOrder = (orderId: string): void => {
  if (!orderId || orderId.trim() === '') return
  try {
    const storage = (globalThis as { sessionStorage?: Storage }).sessionStorage
    storage?.setItem(
      PENDING_ORDER_STORAGE_KEY,
      JSON.stringify({ orderId: orderId.trim(), openedAt: Date.now() } satisfies WebPayReturnSession),
    )
  } catch {
    // sessionStorage 被隐私策略禁用时不阻塞跳页
  }
}

export const consumePendingWebPayOrder = (maxAgeMs = 30 * 60 * 1000): string | null => {
  try {
    const storage = (globalThis as { sessionStorage?: Storage }).sessionStorage
    const raw = storage?.getItem(PENDING_ORDER_STORAGE_KEY)
    if (!raw) return null
    storage?.removeItem(PENDING_ORDER_STORAGE_KEY)
    const parsed = JSON.parse(raw) as Partial<WebPayReturnSession>
    if (typeof parsed.orderId !== 'string' || parsed.orderId === '') return null
    if (typeof parsed.openedAt === 'number' && Date.now() - parsed.openedAt > maxAgeMs) return null
    return parsed.orderId
  } catch {
    return null
  }
}

export const installWebPayReturnObserver = (
  onOrderReturn: (orderId: string) => void,
): (() => void) => {
  const doc = (globalThis as {
    document?: {
      visibilityState?: string
      addEventListener?: (type: string, fn: () => void) => void
      removeEventListener?: (type: string, fn: () => void) => void
    }
    window?: {
      location?: { search?: string }
      addEventListener?: (type: string, fn: () => void) => void
      removeEventListener?: (type: string, fn: () => void) => void
    }
  }).document
  const win = (globalThis as { window?: { location?: { search?: string }; addEventListener?: (type: string, fn: () => void) => void; removeEventListener?: (type: string, fn: () => void) => void } }).window

  const checkNow = (): void => {
    const search = win?.location?.search ?? ''
    if (search.includes('orderId=') || search.includes('order_id=')) {
      const params = new URLSearchParams(search)
      const queryOrder = (params.get('orderId') ?? params.get('order_id') ?? '').trim()
      if (queryOrder !== '') {
        consumePendingWebPayOrder()
        onOrderReturn(queryOrder)
        return
      }
    }
    if (doc?.visibilityState === 'hidden') return
    const pending = consumePendingWebPayOrder()
    if (pending !== null) {
      onOrderReturn(pending)
    }
  }

  checkNow()
  doc?.addEventListener?.('visibilitychange', checkNow)
  win?.addEventListener?.('pageshow', checkNow)
  win?.addEventListener?.('focus', checkNow)

  return () => {
    doc?.removeEventListener?.('visibilitychange', checkNow)
    win?.removeEventListener?.('pageshow', checkNow)
    win?.removeEventListener?.('focus', checkNow)
  }
}
