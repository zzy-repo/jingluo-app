/**
 * Lightweight coordinator to reopen ForcedUpdateDialog from chat / wallet guards
 * when the user temporarily minimized the dialog to inspect history or export backups.
 */
const listeners = new Set<() => void>()

export const subscribeForcedUpdatePrompt = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const requestForcedUpdatePrompt = (): void => {
  for (const listener of Array.from(listeners)) {
    try {
      listener()
    } catch {
      // Listeners should never block other prompt subscribers.
    }
  }
}
