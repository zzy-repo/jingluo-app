/** Per-driver serialization. Web Locks still only provide cross-instance mutual exclusion. */
export type WritePriority = 'urgent' | 'background'
export const createWriteQueue = () => {
  type Waiter = { priority: WritePriority; resolve: (release: () => void) => void }
  const pending: Waiter[] = []
  const drained: Array<() => void> = []
  let running = false
  let closed = false
  let urgentStreak = 0
  const next = (): void => {
    if (running) return
    if (pending.length === 0) { for (const resolve of drained.splice(0)) resolve(); return }
    const urgent = pending.findIndex((item) => item.priority === 'urgent')
    const background = pending.findIndex((item) => item.priority === 'background')
    // At most eight urgent transactions may bypass a waiting background transaction.
    const index = background >= 0 && (urgent < 0 || urgentStreak >= 8) ? background : urgent
    const item = pending.splice(index, 1)[0]
    urgentStreak = item.priority === 'urgent' ? urgentStreak + 1 : 0
    running = true
    let released = false
    item.resolve(() => { if (released) return; released = true; running = false; next() })
  }
  return {
    acquire(priority: WritePriority = 'urgent'): Promise<() => void> {
      if (closed) return Promise.reject(new Error('write-queue-closed'))
      return new Promise((resolve) => { pending.push({ priority, resolve }); next() })
    },
    async close(): Promise<void> {
      closed = true
      if (!running && pending.length === 0) return
      await new Promise<void>((resolve) => drained.push(resolve))
    },
  }
}
