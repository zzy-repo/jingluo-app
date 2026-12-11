/** Explicit allowlist: no request content, headers, URLs or arbitrary error strings. */
export const safeResponsesRoundTiming = (value: Readonly<Record<string, unknown>>): Record<string, string | number> | undefined => {
  const phase = value.phase
  if (phase !== 'outbound' && phase !== 'headers' && phase !== 'first-progress') return undefined
  const elapsedMs = value.elapsedMs
  if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs < 0) return undefined
  const uuid = (id: unknown): id is string => typeof id === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(id)
  return {
    flow: 'chat', stage: 'chat.request', event: phase, elapsedMs,
    ...(uuid(value.roundId) ? { correlationId: value.roundId } : {}),
    ...(uuid(value.requestId) ? { requestId: value.requestId } : {}),
  }
}
