import type { ReactNode } from 'react'
import { Platform, View, type StyleProp, type ViewStyle } from 'react-native'
import { loadLiquidGlassNativeSuite } from 'jingluo-native'

export interface WebViewSnapshotGuardProps {
  readonly style?: StyleProp<ViewStyle>
  readonly pointerEvents?: 'auto' | 'none' | 'box-none' | 'box-only'
  readonly children?: ReactNode
}

/**
 * Wraps embedded hardware-accelerated Android `WebView` instances so `LiquidGlassTargetView`'s
 * `0.5x` offscreen `RenderNode` backdrop captures short-circuit `dispatchDraw` before entering
 * `RNCWebView` / Chromium `AwDrawFn`. Prevents single-surface `HardwareRendererViz` `1.0x <-> 0.5x`
 * viewport thrashing and half-card / blank-card flicker without degrading to `LAYER_TYPE_SOFTWARE`.
 */
export function WebViewSnapshotGuard(props: WebViewSnapshotGuardProps): ReactNode {
  const NativeTargetView = Platform.OS === 'android' ? (loadLiquidGlassNativeSuite()?.TargetView ?? null) : null
  if (NativeTargetView !== null) {
    return (
      <NativeTargetView
        skipDuringSnapshot
        pointerEvents={props.pointerEvents}
        style={props.style}
      >
        {props.children}
      </NativeTargetView>
    )
  }
  return (
    <View collapsable={false} pointerEvents={props.pointerEvents} style={props.style}>
      {props.children}
    </View>
  )
}
