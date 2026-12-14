/** 设置弹层容器：settings / models / wallet 共用透明蒙版栈 + 仅针对底层 chat-route-root 的精准 GPU 背景模糊。 */
import { Stack, usePathname } from 'expo-router'
import { useEffect, type ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'
import { useReducedMotion } from 'react-native-reanimated'

import { useTokens, useUiTheme } from '@jingluo/ui-native'
import { recordSettingsBreadcrumb } from '../../src/presentation/settings/settingsDiagnostics.js'
import {
  MainRouteBlurTarget,
  RootModalGlassProvider,
  useInWindowRouteBackdropBlur,
} from '../../src/shell/adapters/glassSurfaceAdapter.js'

const isMainModalPathname = (pathname: string): boolean =>
  pathname === '/settings' ||
  pathname.startsWith('/settings/') ||
  pathname === '/models' ||
  pathname === '/wallet'

function MainStackBlurBridge(): null {
  const pathname = usePathname()
  const blurActive = isMainModalPathname(pathname)
  useInWindowRouteBackdropBlur(blurActive)
  useEffect(() => {
    if (!blurActive) return undefined
    recordSettingsBreadcrumb('settings:blur=acquire')
    return () => {
      recordSettingsBreadcrumb('settings:blur=release')
    }
  }, [blurActive])
  return null
}

export default function MainGroupLayout(): ReactNode {
  const reducedMotion = useReducedMotion()
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  return (
    <RootModalGlassProvider>
      <MainStackBlurBridge />
      <MainRouteBlurTarget style={styles.scrim}>
        <View collapsable={false} style={[styles.scrim, { backgroundColor: isLiquidGlass ? (isDark ? 'rgba(6, 10, 18, 0.24)' : 'rgba(15, 23, 42, 0.12)') : tokens.color.overlay }]}>
          <Stack
            screenOptions={{
              headerShown: false,
              animation: reducedMotion ? 'none' : 'fade',
              animationDuration: 180,
              presentation: 'transparentModal',
              contentStyle: { backgroundColor: 'transparent' },
            }}
          >
            <Stack.Screen name="settings" />
            <Stack.Screen name="models" />
            <Stack.Screen name="wallet" />
          </Stack>
        </View>
      </MainRouteBlurTarget>
    </RootModalGlassProvider>
  )
}

const styles = StyleSheet.create({
  scrim: { flex: 1 },
})
