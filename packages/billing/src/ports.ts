/**
 * `@jingluo/billing` 注入端口契约。
 *
 * 所有 IO（外部支付页拉起、哈希、时钟、账单本地缓存、鉴权 HTTP 通道）均通过端口注入。
 */
import type {
  BalanceProjection,
  CompensationRecord,
  IdempotencyKind,
  IdempotencyRecord,
  OrderSnapshot,
} from './types.js'

export type {
  AuthSessionProvider,
  CancelSignal,
  HttpClientPort,
} from '@jingluo/account/ports'
export type { AuthenticatedTransport } from '@jingluo/account'

export type CheckoutOpenResult =
  | { readonly opened: true }
  | {
      readonly opened: false
      readonly reason: 'cancelled' | 'unavailable' | 'invalidUrl'
    }

export interface CheckoutPort {
  readonly isFake?: boolean
  openCheckout(url: string, onReturn: () => void): Promise<CheckoutOpenResult>
}

export interface CryptoHashPort {
  sha256Hex(input: string): string
}

export interface ClockPort {
  nowMs(): number
}

export interface BillingStoragePort {
  readBalanceCache(accountId: string): Promise<BalanceProjection | null>
  writeBalanceCache(accountId: string, projection: BalanceProjection): Promise<void>
  listCachedOrders(accountId: string): Promise<readonly OrderSnapshot[]>
  upsertOrders(accountId: string, orders: readonly OrderSnapshot[]): Promise<void>
  readIdempotency(accountId: string, idemKey: string): Promise<IdempotencyRecord | null>
  writeIdempotency(accountId: string, record: IdempotencyRecord): Promise<void>
  listIdempotencyByKind(
    accountId: string,
    kind: IdempotencyKind,
  ): Promise<readonly IdempotencyRecord[]>
  listCompensations(accountId: string): Promise<readonly CompensationRecord[]>
  writeCompensation(accountId: string, record: CompensationRecord): Promise<void>
  clearAccountBillingCache(accountId: string): Promise<void>
}
