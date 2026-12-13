import { BACKDROP_IDS } from '@jingluo/ui-native/testIDs'
import { useState, type ReactNode } from 'react'
import { Image, StyleSheet, View, type LayoutChangeEvent } from 'react-native'
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg'

import { isDomHost, useGlassAmbientBackdrop } from '@jingluo/ui-native'

import type { ResolvedChatBackdrop } from '../../shell/adapters/sessionBackground.js'

export type PresetBackgroundStyle = 'mountain' | 'sunset' | 'forest' | 'aurora'
export type BackgroundStyleKey = 'default' | PresetBackgroundStyle | 'custom'

export const isPresetBackgroundStyle = (style: string): style is PresetBackgroundStyle =>
  style === 'mountain' || style === 'sunset' || style === 'forest' || style === 'aurora'

const PRESET_GRADIENT_STOPS: Readonly<Record<PresetBackgroundStyle, { readonly angle: number; readonly stops: ReadonlyArray<readonly [number, string]> }>> = {
  mountain: { angle: 180, stops: [[0, '#dce8f4'], [0.34, '#eef4fa'], [0.55, '#cddcea'], [0.78, '#a8bed2'], [1, '#8ba5bd']] },
  sunset: { angle: 160, stops: [[0, '#fdf1e7'], [0.28, '#fadfd0'], [0.52, '#f5c4ab'], [0.76, '#eda9a4'], [1, '#d98fa0']] },
  forest: { angle: 180, stops: [[0, '#eef4e9'], [0.3, '#dbe8d3'], [0.58, '#bcd3b1'], [0.8, '#9cbb90'], [1, '#7f9f73']] },
  aurora: { angle: 138, stops: [[0, '#cfe3ff'], [0.28, '#dcd9ff'], [0.54, '#e9d8fd'], [0.8, '#bfd7ff'], [1, '#8db9ff']] },
}

const cssGradientLine = (angleDeg: number, w: number, h: number): { x1: number; y1: number; x2: number; y2: number } => {
  const rad = (angleDeg * Math.PI) / 180
  const dx = Math.sin(rad)
  const dy = -Math.cos(rad)
  const half = (Math.abs(w * dx) + Math.abs(h * dy)) / 2
  const cx = w / 2
  const cy = h / 2
  return { x1: cx - dx * half, y1: cy - dy * half, x2: cx + dx * half, y2: cy + dy * half }
}

export function GradientArt(props: {
  readonly style: BackgroundStyleKey
  readonly width: number
  readonly height: number
  readonly defaultFrom: string
  readonly defaultTo: string
  readonly radius: number
  readonly fillContainer?: boolean
}): ReactNode {
  const safeW = Math.max(1, Math.round(props.width))
  const safeH = Math.max(1, Math.round(props.height))
  const { style } = props
  const spec = style === 'default' || style === 'custom' ? null : PRESET_GRADIENT_STOPS[style]
  const angle = spec === null ? 135 : spec.angle
  const stops: ReadonlyArray<readonly [number, string]> =
    spec === null ? [[0, props.defaultFrom], [1, props.defaultTo]] : spec.stops
  const line = cssGradientLine(angle, safeW, safeH)
  const id = `bgtile-${style}-${safeW}x${safeH}`
  return (
    <Svg
      width={props.fillContainer === true ? '100%' : safeW}
      height={props.fillContainer === true ? '100%' : safeH}
      viewBox={`0 0 ${safeW} ${safeH}`}
      preserveAspectRatio={props.fillContainer === true ? 'none' : undefined}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Defs>
        <LinearGradient id={id} gradientUnits="userSpaceOnUse" x1={line.x1} y1={line.y1} x2={line.x2} y2={line.y2}>
          {stops.map(([offset, color]) => (
            <Stop key={offset} offset={offset} stopColor={color} />
          ))}
        </LinearGradient>
      </Defs>
      <Rect
        x={0}
        y={0}
        width={safeW}
        height={safeH}
        rx={props.fillContainer === true ? 0 : props.radius}
        ry={props.fillContainer === true ? 0 : props.radius}
        fill={`url(#${id})`}
      />
    </Svg>
  )
}

export const maskAlphaOf = (opacityPercent: number): number =>
  Math.round((1 - Math.min(100, Math.max(0, opacityPercent)) / 100) * 1000) / 1000

export const blurStyleOf = (px: number): object | null =>
  px > 0 && isDomHost() ? { filter: `blur(${px}px)` } : null

export function ChatBackgroundLayer(props: {
  readonly testID?: string
  readonly style: PresetBackgroundStyle
  readonly opacity: number
  readonly blur: number
  readonly maskColor: string
}): ReactNode {
  const [size, setSize] = useState<{ readonly w: number; readonly h: number }>({ w: 0, h: 0 })
  const onLayout = (event: LayoutChangeEvent): void => {
    const { width, height } = event.nativeEvent.layout
    setSize((current) => (current.w === width && current.h === height ? current : { w: width, h: height }))
  }
  const blur = blurStyleOf(props.blur)
  return (
    <View
      testID={props.testID}
      pointerEvents="none"
      onLayout={onLayout}
      style={[StyleSheet.absoluteFill, { overflow: 'hidden' }]}
    >
      {size.w > 0 && size.h > 0 ? (
        <View style={[StyleSheet.absoluteFill, blur]}>
          <GradientArt
            style={props.style}
            width={size.w}
            height={size.h}
            radius={0}
            fillContainer
            defaultFrom={props.maskColor}
            defaultTo={props.maskColor}
          />
        </View>
      ) : null}
      <View
        style={[StyleSheet.absoluteFill, { backgroundColor: props.maskColor, opacity: maskAlphaOf(props.opacity) }]}
      />
    </View>
  )
}

const GLOBAL_MASK_ALPHA = { light: 0.75, dark: 0.6 } as const

export function ChatBackdrop(props: { readonly resolved: ResolvedChatBackdrop; readonly dark: boolean }): ReactNode {
  const { resolved, dark } = props
  const ambientBackdrop = useGlassAmbientBackdrop(dark)
  const maskColor = dark ? '#000000' : '#ffffff'
  if (resolved.kind === 'none') {
    void ambientBackdrop
    return null
  }
  if (resolved.kind === 'custom') {
    return (
      <View testID={BACKDROP_IDS.id1} pointerEvents="none" style={[StyleSheet.absoluteFill, { overflow: 'hidden' }]}>
        <Image
          source={{ uri: resolved.url }}
          resizeMode="cover"
          blurRadius={resolved.blur}
          style={[StyleSheet.absoluteFill, blurStyleOf(resolved.blur)]}
        />
        <View style={[StyleSheet.absoluteFill, { backgroundColor: maskColor, opacity: maskAlphaOf(resolved.opacity) }]} />
      </View>
    )
  }
  if (resolved.kind === 'preset') {
    return (
      <ChatBackgroundLayer
        testID={BACKDROP_IDS.id1}
        style={resolved.style}
        opacity={resolved.opacity}
        blur={resolved.blur}
        maskColor={maskColor}
      />
    )
  }
  return (
    <View testID={BACKDROP_IDS.id1} pointerEvents="none" style={StyleSheet.absoluteFill}>
      <Image source={{ uri: resolved.url }} resizeMode="cover" style={StyleSheet.absoluteFill} />
      <View
        style={[
          StyleSheet.absoluteFill,
          { backgroundColor: maskColor, opacity: dark ? GLOBAL_MASK_ALPHA.dark : GLOBAL_MASK_ALPHA.light },
        ]}
      />
    </View>
  )
}
