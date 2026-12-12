const DEFAULT_DELAYS_MS: readonly number[] = [150, 300, 600]

const TRANSIENT_SQLITE_MESSAGE_RE =
  /database is locked|sqlite_busy|sqlite_locked|cannot start a transaction|access to closed resource|\bbusy\b/i

export const isTransientSqliteAssembleError = (error: unknown): boolean => {
  if (error === null || typeof error !== 'object') return false
  const record = error as {
    readonly name?: unknown
    readonly code?: unknown
    readonly stage?: unknown
    readonly message?: unknown
  }
  if (record.name === 'BootDatabaseRefusedError') return false
  const message = typeof record.message === 'string' ? record.message : ''
  if (TRANSIENT_SQLITE_MESSAGE_RE.test(message)) return true
  if ((record.name === 'ExpoSqliteOpenError' || record.name === 'WaSqliteOpenError') && (record.stage === 'open' || record.stage === 'pragma')) {
    return /locked|busy|closed|unavailable|in use/i.test(message)
  }
  return record.code === 'sqlite-busy' || record.code === 'sqlite-locked'
}

const defaultDelay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

export const runWithTransientSqliteRetry = async <T>(
  operation: () => Promise<T>,
  options?: {
    readonly delaysMs?: readonly number[]
    readonly delay?: (ms: number) => Promise<void>
    readonly shouldRetry?: (error: unknown) => boolean
  },
): Promise<T> => {
  const delays = options?.delaysMs ?? DEFAULT_DELAYS_MS
  const wait = options?.delay ?? defaultDelay
  const shouldRetry = options?.shouldRetry ?? isTransientSqliteAssembleError
  let attempt = 0
  for (;;) {
    try {
      return await operation()
    } catch (error) {
      const delayMs = delays[attempt]
      if (delayMs === undefined || !shouldRetry(error)) {
        throw error
      }
      attempt += 1
      await wait(delayMs)
    }
  }
}
