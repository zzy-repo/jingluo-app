import type { Cancellation } from '../ports/chatTransport.js'

export const ROUND_STAGE_TIMEOUT_MS = 15_000
export const ROUND_TOTAL_TIMEOUT_MS = 600_000
export const ROUND_CLEANUP_TIMEOUT_MS = 5_000

export class RoundInterrupted extends Error {
  readonly stage: string
  readonly stopped: boolean

  constructor(stage: string, stopped: boolean) {
    super(stopped ? '发送已停止，草稿已保留。' : `${stage}超时，请重试。`)
    this.stage = stage
    this.stopped = stopped
  }
}

export function createRoundCancellation(deadlineAt = Date.now() + ROUND_TOTAL_TIMEOUT_MS, startedAt = Date.now()): Cancellation & { abort(): void; dispose(): void; tighten(timeoutMs: number): void } {
  const listeners = new Set<() => void>()
  let cancelled = false
  const abort = () => {
    if (cancelled) {
      return
    }
    cancelled = true
    for (const listener of listeners) {
      try {
        listener()
      } catch {
        // Cancellation listener errors must not prevent remaining listeners from firing.
      }
    }
    listeners.clear()
  }
  const expire = () => {
    if (Date.now() < deadlineAt) {
      timer = setTimeout(expire, deadlineAt - Date.now())
      return
    }
    abort()
  }
  let timer = setTimeout(expire, Math.max(0, deadlineAt - Date.now()))
  return {
    startedAt,
    get deadlineAt() { return deadlineAt },
    tighten(timeoutMs) {
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new RangeError('Invalid round budget')
      }
      deadlineAt = Math.min(deadlineAt, startedAt + timeoutMs)
      clearTimeout(timer)
      timer = setTimeout(expire, Math.max(0, deadlineAt - Date.now()))
    },
    get expired() { return Date.now() >= deadlineAt },
    dispose() { clearTimeout(timer); listeners.clear() },
    get cancelled() { return cancelled },
    onCancel(listener) {
      if (cancelled) {
        listener()
      } else {
        listeners.add(listener)
      }
      return () => { listeners.delete(listener) }
    },
    abort,
  }
}

export async function withinRoundStage<T>(
  stage: string,
  work: (canWrite: () => boolean) => Promise<T>,
  cancel?: Cancellation,
  timeoutMs = ROUND_STAGE_TIMEOUT_MS,
): Promise<T> {
  let live = true
  const expires = Math.min(Date.now() + timeoutMs, cancel?.deadlineAt ?? Infinity)
  const remaining = Math.max(0, expires - Date.now())
  let timer: ReturnType<typeof setTimeout> | undefined
  let unsubscribe: (() => void) | undefined
  try {
    const interruption = new Promise<never>((_, reject) => {
      const interrupt = (stopped: boolean) => {
        live = false
        reject(new RoundInterrupted(stage, stopped && !cancel?.expired))
      }
      timer = setTimeout(() => interrupt(false), remaining)
      if (typeof cancel?.onCancel === 'function') {
        unsubscribe = cancel.onCancel(() => interrupt(true))
      } else if (cancel?.cancelled === true) {
        interrupt(true)
      }
    })
    const canWrite = () => live && !cancel?.cancelled && Date.now() < expires
    return await Promise.race([interruption, Promise.resolve().then(async () => {
      if (!canWrite()) {
        throw new RoundInterrupted(stage, cancel?.cancelled === true && !cancel?.expired)
      }
      const result = await work(canWrite)
      if (!canWrite()) {
        throw new RoundInterrupted(stage, cancel?.cancelled === true && !cancel?.expired)
      }
      return result
    })])
  } finally {
    live = false
    clearTimeout(timer)
    unsubscribe?.()
  }
}
