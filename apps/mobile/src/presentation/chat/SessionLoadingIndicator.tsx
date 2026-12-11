import type { ReactNode } from 'react'
import { useEffect, useState } from 'react'
import { ActivityIndicator, Text, View } from 'react-native'

export const SESSION_LOADING_DELAY_MS = 150

export interface SessionLoadingIndicatorProps {
  readonly label: string
  readonly errorTitle: string
  readonly hasError: boolean
  readonly textColor: string
  readonly delayMs?: number
  readonly compact?: boolean
}

export function SessionLoadingIndicator(props: SessionLoadingIndicatorProps): ReactNode {
  const delayMs = props.delayMs ?? SESSION_LOADING_DELAY_MS
  const [visible, setVisible] = useState(delayMs <= 0)

  useEffect(() => {
    if (props.hasError || delayMs <= 0) {
      setVisible(true)
      return
    }
    setVisible(false)
    const timer = setTimeout(() => setVisible(true), delayMs)
    return () => clearTimeout(timer)
  }, [props.hasError, delayMs])

  if (props.hasError) {
    return (
      <View style={props.compact ? undefined : { flex: 1, alignItems: 'center', justifyContent: 'center' }}>
        <Text accessibilityRole="alert">{props.errorTitle}</Text>
      </View>
    )
  }

  if (!visible) {
    return props.compact ? null : <View style={{ flex: 1 }} />
  }

  if (props.compact) {
    return (
      <View accessibilityRole="progressbar" accessibilityLabel={props.label} style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
        <ActivityIndicator size="small" />
        <Text style={{ color: props.textColor }}>{props.label}</Text>
      </View>
    )
  }

  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
      <View accessibilityRole="progressbar" accessibilityLabel={props.label} style={{ alignItems: 'center', gap: 12 }}>
        <ActivityIndicator />
        <Text style={{ color: props.textColor }}>{props.label}</Text>
      </View>
    </View>
  )
}
