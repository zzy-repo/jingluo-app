/** `(dev)` 预览分组布局：入口落在 `/preview` 避免与 `app/index.tsx` `/` 冲突。 */
import type { ReactNode } from 'react'
import { Stack } from 'expo-router'

export default function DevPreviewLayout(): ReactNode {
  return <Stack screenOptions={{ headerShown: false, animation: 'none' }} />
}
