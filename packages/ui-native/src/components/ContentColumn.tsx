import type { ReactNode } from 'react'
import { View, type StyleProp, type ViewStyle } from 'react-native'
import { presentation } from '@jingluo/design-tokens/presentation'
import { useTokens, useUiTheme } from '../theme/useTokens.js'
import { liquidGlassRimStyle } from './GlassSurface.js'

/** Reusable section card supporting both Classic (main) and neutral Liquid Glass 3.1 themes. */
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
          backgroundColor: isDark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(255, 255, 255, 0.94)',
          borderRadius: 24,
          padding: presentation.cardPadding,
          gap: tokens.space.sm,
          overflow: 'hidden',
        },
        liquidGlassRimStyle(isDark, 'card'),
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
