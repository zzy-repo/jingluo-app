/** 账号分组布局：统一保持 transparentModal 容器，默认主题铺实底，液态玻璃主题透出底层实时毛玻璃。 */
import { Stack, usePathname } from 'expo-router'
import type { ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'
import { useReducedMotion } from 'react-native-reanimated'

import { useTokens, useUiTheme } from '@jingluo/ui-native'
import {
  RootModalGlassProvider,
  useInWindowAuthBackdropBlur,
} from '../../src/shell/adapters/glassSurfaceAdapter.js'

const isAuthModalPathname = (pathname: string): boolean =>
  pathname === '/login' ||
  pathname === '/register' ||
  pathname === '/forgot-password' ||
  pathname === '/two-factor'

function AuthStackBlurBridge(props: { readonly enabled: boolean }): null {
  const pathname = usePathname()
  useInWindowAuthBackdropBlur(props.enabled && isAuthModalPathname(pathname))
  return null
}

export default function AuthLayout(): ReactNode {
  const reducedMotion = useReducedMotion()
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const scrimBg = isLiquidGlass
    ? (isDark ? 'rgba(6, 10, 18, 0.24)' : 'rgba(15, 23, 42, 0.12)')
    : tokens.color.bg
  return (
    <RootModalGlassProvider>
      <AuthStackBlurBridge enabled={isLiquidGlass} />
      <View collapsable={false} style={[styles.scrim, { backgroundColor: scrimBg }]}>
        <Stack
          screenOptions={{
            headerShown: false,
            animation: reducedMotion ? 'none' : 'fade',
            animationDuration: 180,
            presentation: 'transparentModal',
            contentStyle: { backgroundColor: isLiquidGlass ? 'transparent' : tokens.color.bg },
          }}
        />
      </View>
    </RootModalGlassProvider>
  )
}

const styles = StyleSheet.create({
  scrim: { flex: 1 },
})
