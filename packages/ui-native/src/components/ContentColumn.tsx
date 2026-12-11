import type { ReactNode } from 'react'
import { View, type StyleProp, type ViewStyle } from 'react-native'
import { presentation } from '@jingluo/design-tokens/presentation'
import { useTokens } from '../theme/useTokens.js'

/** Reusable neutral card, with theme and spacing controlled centrally. */
export function SectionCard({ children, style, testID }: { readonly children: ReactNode; readonly style?: StyleProp<ViewStyle>; readonly testID?: string }) {
  const tokens = useTokens()
  return <View testID={testID} style={[{ backgroundColor: tokens.color.bgElevated, borderRadius: presentation.cardRadius, padding: presentation.cardPadding, gap: tokens.space.sm }, style]}>{children}</View>
}

/** Center a readable content column on tablets, never constrain phone widths. */
export const contentColumnStyle: ViewStyle = { width: '100%', maxWidth: presentation.contentMaxWidth, alignSelf: 'center' }
