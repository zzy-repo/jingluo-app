/** 设置弹层容器：settings / models / wallet 共用透明蒙版栈。 */
import { Stack } from 'expo-router'
import type { ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'
import { useReducedMotion } from 'react-native-reanimated'

import { useTokens } from '@jingluo/ui-native'

export default function MainGroupLayout(): ReactNode {
  const reducedMotion = useReducedMotion()
  const tokens = useTokens()
  return (
    <View style={[styles.scrim, { backgroundColor: tokens.color.overlay }]}>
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
  )
}

const styles = StyleSheet.create({
  scrim: { flex: 1 },
})
