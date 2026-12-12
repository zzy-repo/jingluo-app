/** `(screen)` 整屏路由组布局（提供液态玻璃上下文与淡入淡出转场）。 */
import { Stack } from 'expo-router'
import type { ReactNode } from 'react'
import { useReducedMotion } from 'react-native-reanimated'

import { RootModalGlassProvider } from '../../src/shell/adapters/glassSurfaceAdapter.js'
import { useMobileTheme } from '../../src/shell/providers.js'

export default function ScreenGroupLayout(): ReactNode {
  const reducedMotion = useReducedMotion()
  const theme = useMobileTheme()
  return (
    <RootModalGlassProvider>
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
    </RootModalGlassProvider>
  )
}
