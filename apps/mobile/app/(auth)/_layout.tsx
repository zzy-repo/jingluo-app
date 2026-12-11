/** 账号分组 Stack 布局（淡入淡出转场，尊重系统减弱动态效果）。 */
import { Stack } from 'expo-router'
import type { ReactNode } from 'react'
import { useReducedMotion } from 'react-native-reanimated'

export default function AuthLayout(): ReactNode {
  const reducedMotion = useReducedMotion()
  return <Stack screenOptions={{ headerShown: false, animation: reducedMotion ? 'none' : 'fade', animationDuration: 180 }} />
}
