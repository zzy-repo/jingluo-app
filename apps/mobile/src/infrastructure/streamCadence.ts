/** Aggregate sizes and monotonic times without retaining any stream content. */
export function createStreamCadence(now: () => number = () => performance.now()) {
  const startedAtMs = now()
  let firstAtMs: number | null = null
  let lastAtMs: number | null = null
  let count = 0
  let totalSize = 0
  let maxSize = 0
  let maxBacklog = 0
  return {
    record(size: number, backlog = 0) {
      if (backlog > maxBacklog) {
        maxBacklog = backlog
      }
      if (size <= 0) {
        return
      }
      lastAtMs = now()
      firstAtMs ??= lastAtMs
      count += 1
      totalSize += size
      maxSize = Math.max(maxSize, size)
    },
    snapshot() {
      return { startedAtMs, firstAtMs, lastAtMs, endedAtMs: now(), count, totalSize, maxSize, maxBacklog }
    },
  }
}

export function logStreamCadence(stage: string, metrics: Readonly<Record<string, number | boolean | null>>) {
  try {
    console.info(`[stream-cadence] ${stage}`, metrics)
  } catch {
    // A diagnostic should never change delivery or settlement.
  }
}
