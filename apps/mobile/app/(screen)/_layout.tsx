/** `(screen)` 整屏路由组布局（不透明底 + 淡入淡出转场）。 */
import { Stack } from 'expo-router'
import type { ReactNode } from 'react'
import { useReducedMotion } from 'react-native-reanimated'

import { useMobileTheme } from '../../src/shell/providers.js'

export default function ScreenGroupLayout(): ReactNode {
  const reducedMotion = useReducedMotion()
  const theme = useMobileTheme()
  return (
    <Stack
      screenOptions={{
        contentStyle: { backgroundColor: theme.color.surface },
        headerShown: false,
        animation: reducedMotion ? 'none' : 'fade',
        animationDuration: 180,
      }}
    >
      <Stack.Screen name="sessions" options={{ headerShown: false }} />
      <Stack.Screen name="ours-services" options={{ headerShown: false }} />
    </Stack>
  )
}
