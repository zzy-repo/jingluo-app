import { useSyncExternalStore } from 'react'
import { useColorScheme } from 'react-native'

import { getReadingSelection, subscribeReadingSelection } from './readingPreference.js'
import { getThemePreference, resolveScheme, subscribeThemePreference, type ThemePreference } from './themePreference.js'
import { getUiTheme, subscribeUiTheme, type UiTheme } from './uiThemePreference.js'
import { normalizeScheme, pickTokens, type ColorScheme, type ReadingSelection, type Tokens } from './tokens.js'

interface CombinedTokenPreferences {
  readonly preference: ThemePreference
  readonly reading: ReadingSelection
  readonly uiTheme: UiTheme
}

let cachedSnapshot: CombinedTokenPreferences | null = null
const combinedListeners = new Set<() => void>()
let teardownUpstream: (() => void) | null = null

const readCombinedSnapshot = (): CombinedTokenPreferences => {
  const preference = getThemePreference()
  const reading = getReadingSelection()
  const uiTheme = getUiTheme()
  if (
    cachedSnapshot !== null &&
    cachedSnapshot.preference === preference &&
    cachedSnapshot.reading === reading &&
    cachedSnapshot.uiTheme === uiTheme
  ) {
    return cachedSnapshot
  }
  cachedSnapshot = Object.freeze({ preference, reading, uiTheme })
  return cachedSnapshot
}

const notifyCombinedListeners = (): void => {
  const prev = cachedSnapshot
  const next = readCombinedSnapshot()
  if (prev === next) return
  for (const listener of combinedListeners) {
    listener()
  }
}

const subscribeCombinedPreferences = (listener: () => void): (() => void) => {
  if (combinedListeners.size === 0 && teardownUpstream === null) {
    readCombinedSnapshot()
    const unsubTheme = subscribeThemePreference(notifyCombinedListeners)
    const unsubReading = subscribeReadingSelection(notifyCombinedListeners)
    const unsubUiTheme = subscribeUiTheme(notifyCombinedListeners)
    teardownUpstream = () => {
      unsubUiTheme()
      unsubReading()
      unsubTheme()
    }
  }
  combinedListeners.add(listener)
  return () => {
    combinedListeners.delete(listener)
    if (combinedListeners.size === 0 && teardownUpstream !== null) {
      const cleanup = teardownUpstream
      teardownUpstream = null
      cleanup()
    }
  }
}

export function useUiTheme(): UiTheme {
  return useSyncExternalStore(subscribeUiTheme, getUiTheme, getUiTheme)
}

export function useTokens(): Tokens {
  const system = useColorScheme()
  const prefs = useSyncExternalStore(subscribeCombinedPreferences, readCombinedSnapshot, readCombinedSnapshot)
  return pickTokens(
    resolveScheme(prefs.preference, system === 'dark' || system === 'light' ? system : null),
    prefs.reading,
    prefs.uiTheme,
  )
}

export { pickTokens, normalizeScheme }
export type { ColorScheme, Tokens, UiTheme }
