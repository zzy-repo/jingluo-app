import { useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useRef } from 'react'
import { createNavigationGate } from './settingsNavigation.js'

/** Prevent duplicate native navigation, but never wait for a timer to start navigation.
 * Focus return unlocks immediately; timeout is only a fallback for a no-op router action.
 */
export function useRouteAction(): (action: () => void) => void {
  const gate = useRef(createNavigationGate()).current
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearTimer = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = null
  }, [])
  useEffect(() => () => {
    clearTimer()
    gate.release()
  }, [clearTimer, gate])
  useFocusEffect(useCallback(() => {
    clearTimer()
    gate.release()
    return clearTimer
  }, [clearTimer, gate]))
  return useCallback((action: () => void) => {
    if (!gate.acquire()) return
    clearTimer()
    timer.current = setTimeout(() => { timer.current = null; gate.release() }, 800)
    try { action() } catch (error) { clearTimer(); gate.release(); throw error }
  }, [clearTimer, gate])
}
