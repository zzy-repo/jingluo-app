/**
 * `@jingluo/account` 注入端口契约。
 *
 * 所有 IO（HTTP、安全 KV、缓存、时钟）均通过端口注入，保持包内纯 ESNext 零平台依赖。
 */
import type { RefreshOutcome, SessionChangeEvent, StoredSession } from './types.js'

export interface CancelSignal {
  readonly cancelled: boolean
  onCancel(listener: () => void): () => void
}

export interface CancelScope extends CancelSignal {
  cancel(): void
}

export const createCancelScope = (): CancelScope => {
  const listeners: (() => void)[] = []
  let cancelled = false
  return {
    get cancelled(): boolean {
      return cancelled
    },
    onCancel(listener: () => void): () => void {
      if (cancelled) {
        listener()
        return () => undefined
      }
      listeners.push(listener)
      return (): void => {
        const at = listeners.indexOf(listener)
        if (at >= 0) {
          listeners.splice(at, 1)
        }
      }
    },
    cancel(): void {
      if (cancelled) {
        return
      }
      cancelled = true
      const pending = listeners.splice(0, listeners.length)
      for (const listener of pending) {
        listener()
      }
    },
  }
}

export interface HttpRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  readonly url: string
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: unknown
  readonly timeoutMs: number
  readonly signal?: CancelSignal
}

export interface HttpResponse {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: unknown
}

export type HttpOutcome =
  | { readonly kind: 'response'; readonly response: HttpResponse }
  | { readonly kind: 'network' }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'protocol' }

export interface HttpClientPort {
  requestJson(req: HttpRequest): Promise<HttpOutcome>
}

export interface SecureKvPort {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  remove(key: string): Promise<void>
}

export interface SessionStorePort {
  readSession(accountId: string): Promise<StoredSession | null>
  writeSession(session: StoredSession): Promise<void>
  dropSession(accountId: string): Promise<void>
  readModelKey(accountId: string): Promise<string | null>
  writeModelKey(accountId: string, key: string | null): Promise<void>
  listAccountIds(): Promise<readonly string[]>
}

export interface AccountCachePort {
  clearAccount(accountId: string): Promise<number>
  clearAll(): Promise<number>
}

export interface ClockPort {
  nowMs(): number
}

export interface AuthSessionProvider {
  getAccountId(): string | null
  getAccessToken(): string | null
  getRefreshToken(): string | null
  getModelApiKey(): Promise<string | null>
  refreshOnce(): Promise<RefreshOutcome>
  onSessionChanged(listener: (event: SessionChangeEvent) => void): () => void
}
