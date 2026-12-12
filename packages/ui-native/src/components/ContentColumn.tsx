import type { ReactNode } from 'react'
import { View, type StyleProp, type ViewStyle } from 'react-native'
import { presentation } from '@jingluo/design-tokens/presentation'
import { useTokens, useUiTheme } from '../theme/useTokens.js'

/** Reusable section card supporting both Classic (main) and neutral iOS 26 Liquid Glass themes. */
export function SectionCard({ children, style, testID }: { readonly children: ReactNode; readonly style?: StyleProp<ViewStyle>; readonly testID?: string }) {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  if (!isLiquidGlass) {
    return (
      <View
        testID={testID}
        style={[
          {
            backgroundColor: tokens.color.bgElevated,
            borderRadius: presentation.cardRadius,
            padding: presentation.cardPadding,
            gap: tokens.space.sm,
            overflow: 'hidden',
          },
          style,
        ]}
      >
        {children}
      </View>
    )
  }
  const isDark = tokens.scheme === 'dark'
  return (
    <View
      testID={testID}
      style={[
        {
          backgroundColor: isDark ? 'rgba(255, 255, 255, 0.055)' : '#ffffff',
          borderRadius: 24,
          padding: presentation.cardPadding,
          gap: tokens.space.sm,
          overflow: 'hidden',
        },
        style,
      ]}
    >
      {children}
    </View>
  )
}

/** Center a readable content column on tablets, never constrain phone widths. */
export const contentColumnStyle: ViewStyle = {
  width: '100%',
  maxWidth: presentation.contentMaxWidth,
  alignSelf: 'center',
}
