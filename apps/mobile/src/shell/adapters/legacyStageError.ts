/** Fixed vocabulary only: do not log native messages, source keys, or paths. */
export class LegacyStageError extends Error {
  readonly code: LegacyStageCode
  constructor(code: LegacyStageCode, cause: unknown) {
    super(`Legacy staging failed (${code})`, { cause })
    this.code = code
  }
}

export type LegacyStageCode = 'native-open' | 'native-receipt' | 'native-pull' | 'native-release' | 'frame-validation' |
  'unit-decode' | 'wire-digest' | 'unit-finish' | 'row-budget' | 'original-open' | 'original-write' |
  'original-verify' | 'transport-commit' | 'business-metadata' | 'business-binary' | 'business-asset'

export async function legacyStageStep<T>(code: LegacyStageCode, fn: () => T | Promise<T>): Promise<T> {
  try { return await fn() } catch (cause) {
    if (cause instanceof LegacyStageError) throw cause
    const primary = cause instanceof AggregateError ? cause.errors[0] : undefined
    throw new LegacyStageError(primary instanceof LegacyStageError ? primary.code : code, cause)
  }
}
