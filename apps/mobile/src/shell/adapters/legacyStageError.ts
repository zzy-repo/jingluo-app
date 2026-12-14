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
  'original-verify' | 'transport-commit' | 'business-metadata' | 'business-binary' | 'business-asset' |
  'insufficient-space'

export class LegacyInsufficientSpaceError extends Error {
  readonly code = 'insufficient-space' as const
  readonly availableBytes: number
  readonly requiredBytes: number

  constructor(availableBytes: number, requiredBytes: number, detail?: string) {
    super(
      detail ??
        `手机剩余存储空间不足（当前可用 ${availableBytes} 字节，安全继承至少需要 ${requiredBytes} 字节）`,
    )
    this.name = 'LegacyInsufficientSpaceError'
    this.availableBytes = Math.max(0, Math.floor(availableBytes))
    this.requiredBytes = Math.max(0, Math.floor(requiredBytes))
  }
}

export type LegacyInsufficientSpaceSummary = {
  readonly availableBytes: number | null
  readonly requiredBytes: number | null
}

/**
 * Extract structured `{ availableBytes, requiredBytes }` from any native staging error,
 * `LegacyNativeBridgeFailure`, `BridgeRefusedError('insufficient-space')`, or wrapped `BootDatabaseRefusedError`.
 */
export function extractLegacyInsufficientSpace(error: unknown): LegacyInsufficientSpaceSummary | null {
  const queue: unknown[] = [error]
  const seen = new Set<unknown>()
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === null || current === undefined || typeof current !== 'object' || seen.has(current)) continue
    seen.add(current)

    if (current instanceof LegacyInsufficientSpaceError) {
      return { availableBytes: current.availableBytes, requiredBytes: current.requiredBytes }
    }

    const rec = current as Record<string, unknown>
    const code = typeof rec.code === 'string' ? rec.code : ''
    const bridgeCode = typeof rec.bridgeCode === 'string' ? rec.bridgeCode : ''
    const rescueEvidence =
      typeof rec.rescueEvidence === 'object' && rec.rescueEvidence !== null
        ? (rec.rescueEvidence as Record<string, unknown>)
        : null

    if (rescueEvidence?.nativeBridgeCode === 'insufficient-space') {
      const obs = typeof rescueEvidence.observedBytes === 'number' ? rescueEvidence.observedBytes : null
      const lim = typeof rescueEvidence.limitBytes === 'number' ? rescueEvidence.limitBytes : null
      return { availableBytes: obs, requiredBytes: lim }
    }

    if (bridgeCode === 'insufficient-space') {
      const sizes = typeof rec.sizes === 'object' && rec.sizes !== null ? (rec.sizes as Record<string, unknown>) : null
      const obs = typeof sizes?.observedBytes === 'number' ? sizes.observedBytes : null
      const lim = typeof sizes?.limitBytes === 'number' ? sizes.limitBytes : null
      return { availableBytes: obs, requiredBytes: lim }
    }

    const msg = typeof rec.message === 'string' ? rec.message : typeof rec.reason === 'string' ? rec.reason : ''
    if (
      code === 'insufficient-space' ||
      code.includes('insufficient-space') ||
      /insufficient-space|磁盘余量\s*\d+\s*字节\s*<\s*需要\s*\d+\s*字节|剩余(?:存储)?空间不足/u.test(msg)
    ) {
      const match = /(?:磁盘余量|可用)\s*(\d+)\s*字节[^\d]+(?:需要|至少需要)\s*(\d+)\s*字节/u.exec(msg)
      if (match) {
        return {
          availableBytes: Number(match[1]),
          requiredBytes: Number(match[2]),
        }
      }
      return { availableBytes: null, requiredBytes: null }
    }

    if ('cause' in rec && rec.cause !== undefined) queue.push(rec.cause)
  }
  return null
}

export async function legacyStageStep<T>(code: LegacyStageCode, fn: () => T | Promise<T>): Promise<T> {
  try { return await fn() } catch (cause) {
    if (cause instanceof LegacyInsufficientSpaceError) {
      throw new LegacyStageError('insufficient-space', cause)
    }
    if (cause instanceof LegacyStageError) throw cause
    const primary = cause instanceof AggregateError ? cause.errors[0] : undefined
    if (primary instanceof LegacyInsufficientSpaceError) {
      throw new LegacyStageError('insufficient-space', primary)
    }
    throw new LegacyStageError(primary instanceof LegacyStageError ? primary.code : code, cause)
  }
}
