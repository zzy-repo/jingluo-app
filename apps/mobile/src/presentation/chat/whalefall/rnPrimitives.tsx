import React, { useCallback, useEffect, useMemo, useState, type ReactElement, type ReactNode } from 'react'
import {
  Image,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type TextStyle,
} from 'react-native'
import RNSlider from '@react-native-community/slider'
import { LinearGradient } from 'expo-linear-gradient'
import { Svg, Path, Text as SvgText } from 'react-native-svg'
import { WebView } from 'react-native-webview'
import { itemTestId } from '@jingluo/ui-native'
import { toPlatformElement } from '@whalefall/renderer/native'

import { CodeBlockFallback } from './CodeBlockFallback.js'
import { WebViewSnapshotGuard } from './WebViewSnapshotGuard.js'
import { FullscreenZoomModal } from './FullscreenZoomModal.js'
import { computeContainBox, computeScaledBox, TABLE_INLINE_MIN_SCALE } from './fitLayoutMath.mjs'
import { MATH_ROUTE, createMathBridge } from './math-mermaid/index.js'
import { collectInlineMathFlow } from './math-mermaid/inline-math-flow.mjs'
import { getMathHostManager } from './math-mermaid/math-host-manager.js'
import { MathVectorFigure } from './math-mermaid/math-vector-native.js'
import { isMathAssetsReady, preloadMathAssets } from './math-mermaid/offline-assets-loader.js'
import { nativeSlotTestId, useNativeWebViewSlot, useSharedViewerSlot, useSharedWorkerSlot } from './math-mermaid/shared-worker-slot.js'
import { useWebviewBudget } from './math-mermaid/webview-budget-react.js'
import { WEBVIEW_KIND } from './math-mermaid/webview-budget.js'

export interface RnEnvironmentSnapshot {
  readonly themeMode: 'light' | 'dark'
  readonly widthPx: number
  readonly fontScale: number
  readonly bodyFontWeight?: TextStyle['fontWeight']
}

export interface ClientPrimitivesHandlers {
  readonly getEnvironment?: () => RnEnvironmentSnapshot
  readonly onIntent?: (intent: unknown) => void
  readonly onTextInput?: (node: unknown, value: string) => void
  readonly onSliderChange?: (node: unknown, value: number) => void
  readonly onCopy?: ((text: string) => void) | undefined
  readonly onDownloadCode?: ((payload: { readonly fileName: string; readonly text: string }) => void) | undefined
}

const COMPONENT_MAP: Record<string, React.ComponentType<any>> = {
  View,
  Text,
  TextInput,
  Slider: RNSlider,
  ScrollView,
  Pressable,
  Image,
  WebView,
}

const VIEW_ONLY_KEYS = new Set([
  'testID',
  'style',
  'accessible',
  'accessibilityLabel',
  'accessibilityRole',
  'nativeID',
  'children',
  'onPress',
  'source',
  'resizeMode',
  'horizontal',
  'scrollEventThrottle',
  'nestedScrollEnabled',
  'showsHorizontalScrollIndicator',
  'showsVerticalScrollIndicator',
  'value',
  'placeholder',
  'keyboardType',
  'maxLength',
  'editable',
  'onChangeText',
  'minimumValue',
  'maximumValue',
  'step',
  'onValueChange',
  'disabled',
  'selectable',
])

function horizontalScrollKey(props: Record<string, any>): string {
  const width = props.style && typeof props.style.width === 'number' ? props.style.width : 'auto'
  return `${String(props.testID ?? 'scroll')}/w=${String(width)}`
}

const TEXT_ANCHORS = new Set(['start', 'middle', 'end'])

function finitePositive(value: unknown): number | undefined {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  return Number.isFinite(num) && num > 0 ? num : undefined
}

function finiteNumber(value: unknown): number | undefined {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  return Number.isFinite(num) ? num : undefined
}

function fontWeightOf(value: unknown): number | string | undefined {
  const num = finiteNumber(value)
  if (num !== undefined) return num
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function normalizeVectorTexts(texts: unknown) {
  if (!Array.isArray(texts)) return []
  const out = []
  for (let index = 0; index < texts.length; index += 1) {
    const raw = texts[index] as Record<string, unknown> | null
    if (raw === null || typeof raw !== 'object') continue
    const rawText = raw.text
    const content =
      typeof rawText === 'string'
        ? rawText
        : typeof rawText === 'number' && Number.isFinite(rawText)
          ? String(rawText)
          : null
    if (content === null || content.length === 0) continue
    const anchor = typeof raw.textAnchor === 'string' && TEXT_ANCHORS.has(raw.textAnchor) ? raw.textAnchor : undefined
    out.push({
      index,
      content,
      x: finiteNumber(raw.x),
      y: finiteNumber(raw.y),
      fill: typeof raw.fill === 'string' && raw.fill.trim() !== '' ? raw.fill : undefined,
      fontSize: finitePositive(raw.fontSize),
      textAnchor: anchor,
      fontWeight: fontWeightOf(raw.fontWeight),
    })
  }
  return out
}

function createVectorElement(props: Record<string, any>): ReactElement | null {
  const paths = Array.isArray(props.paths) ? props.paths : []
  const texts = normalizeVectorTexts(props.texts)
  if (paths.length === 0 && texts.length === 0) return null
  const viewBox =
    typeof props.viewBox === 'string'
      ? props.viewBox
      : `0 0 ${String(Number(props.viewBoxWidth) || 1)} ${String(Number(props.viewBoxHeight) || 1)}`
  const width = Number.isFinite(props.widthPx) && props.widthPx > 0 ? (props.widthPx as number) : undefined
  const height = Number.isFinite(props.heightPx) && props.heightPx > 0 ? (props.heightPx as number) : undefined
  const pathChildren = paths.map((item: Record<string, any>, index: number) =>
    React.createElement(Path, {
      key: `${String(props.testID ?? 'vector')}/path/${index}`,
      testID: `${String(props.testID ?? 'vector')}/path/${index}`,
      d: item.d,
      fill: item.fill === null || item.fill === undefined ? 'none' : item.fill,
      stroke: item.stroke === null || item.stroke === undefined ? 'none' : item.stroke,
      strokeWidth: Number.isFinite(item.strokeWidth) && item.strokeWidth > 0 ? item.strokeWidth : undefined,
    }),
  )
  const textChildren = texts.map((item) =>
    React.createElement(
      SvgText,
      {
        key: `${String(props.testID ?? 'vector')}/text/${item.index}`,
        testID: `${String(props.testID ?? 'vector')}/text/${item.index}`,
        x: item.x,
        y: item.y,
        fill: item.fill,
        fontSize: item.fontSize,
        textAnchor: item.textAnchor as 'start' | 'middle' | 'end' | undefined,
        fontWeight: item.fontWeight as TextStyle['fontWeight'],
      },
      item.content,
    ),
  )
  return React.createElement(
    Svg,
    {
      key: props.testID,
      testID: props.testID,
      width,
      height,
      viewBox,
      style: props.style,
      accessibilityRole: 'image',
      ...(typeof props.accessibilityLabel === 'string' ? { accessibilityLabel: props.accessibilityLabel } : {}),
    },
    [...pathChildren, ...textChildren],
  )
}

function transformArrayOf(style: unknown): unknown[] | null {
  if (style === null || typeof style !== 'object' || Array.isArray(style)) return null
  const transform = (style as { readonly transform?: unknown }).transform
  return Array.isArray(transform) && transform.length > 0 ? transform : null
}

function withoutTransform(style: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...style }
  delete copy.transform
  return copy
}

function extractSdkCodeBlock(props: Record<string, any>): { readonly language: string; readonly source: string } | null {
  if (typeof props.testID !== 'string' || !props.testID.includes('/code/')) return null
  const children = Array.isArray(props.children) ? props.children : []
  let language: string | null = null
  let source: string | null = null
  for (const child of children) {
    if (!React.isValidElement(child)) continue
    const childProps = child.props as { readonly testID?: unknown; readonly children?: unknown }
    if (typeof childProps?.testID !== 'string') continue
    if (childProps.testID.includes('/code-language/') && typeof childProps.children === 'string') {
      language = childProps.children
    } else if (childProps.testID.includes('/code-source/') && typeof childProps.children === 'string') {
      source = childProps.children
    }
  }
  if (source === null) return null
  return { language: language ?? 'text', source }
}

const mathBridge = createMathBridge()

function environmentOf(handlers?: ClientPrimitivesHandlers): RnEnvironmentSnapshot {
  const read = typeof handlers?.getEnvironment === 'function' ? handlers.getEnvironment() : null
  const themeMode = read?.themeMode === 'dark' ? 'dark' : 'light'
  const widthPx = Number.isFinite(read?.widthPx) && (read?.widthPx ?? 0) > 0 ? Math.floor(read!.widthPx) : 340
  const fontScale = Number.isFinite(read?.fontScale) && (read?.fontScale ?? 0) > 0 ? read!.fontScale : 1
  return {
    themeMode,
    widthPx,
    fontScale,
    ...(read?.bodyFontWeight !== undefined ? { bodyFontWeight: read.bodyFontWeight } : {}),
  }
}

function MathSourceFallback({
  node,
  dark,
}: {
  readonly node: Record<string, any>
  readonly dark: boolean
}): ReactElement {
  const foreground = dark ? '#E6E8EC' : '#18191C'
  const rawLatex = typeof node.rawLatex === 'string' ? node.rawLatex : ''
  return React.createElement(
    Text,
    {
      selectable: true,
      testID: `${String(node.nodeId)}/math-fallback`,
      style: { color: foreground, fontFamily: 'monospace', fontSize: 13 },
    },
    rawLatex,
  )
}

const subscribeUnowned = () => () => {}
const alwaysEligible = () => true

function MathStaticWebView({
  build,
  node,
  dark,
  leaseTestID,
}: {
  readonly build: () => Record<string, any>
  readonly node: Record<string, any>
  readonly dark: boolean
  readonly leaseTestID: string
}): ReactElement {
  const [failed, setFailed] = useState(false)
  const built = useMemo(() => {
    try {
      return build()
    } catch {
      return null
    }
  }, [build])
  useWebviewBudget(WEBVIEW_KIND.MATH_STATIC, leaseTestID)
  const degraded = built === null || failed
  const web = React.createElement(WebView, {
    ...(built ?? {
      source: { uri: 'about:blank' },
      javaScriptEnabled: false,
      originWhitelist: ['about:blank'],
      allowFileAccess: false,
      domStorageEnabled: false,
    }),
    androidLayerType: 'none',
    testID: leaseTestID,
    onError: () => setFailed(true),
    onRenderProcessGone: () => setFailed(true),
  })
  return React.createElement(
    WebViewSnapshotGuard,
    { style: built?.containerStyle },
    React.createElement(
      View,
      {
        style: degraded ? { position: 'absolute', opacity: 0, width: 1, height: 1 } : { flex: 1 },
        pointerEvents: degraded ? 'none' : 'auto',
        importantForAccessibility: degraded ? 'no-hide-descendants' : 'auto',
      },
      web,
    ),
    degraded ? React.createElement(MathSourceFallback, { node, dark }) : null,
  )
}

function LeasedRichWebView({
  platformLease,
  platformFallback,
  build,
  node,
  dark,
  ...props
}: Record<string, any>): ReactElement | null {
  const eligible = React.useSyncExternalStore<boolean>(
    platformLease?.subscribe ?? subscribeUnowned,
    platformLease?.getSnapshot ?? alwaysEligible,
  )
  const worker = platformLease?.role === 'background-worker'
  const isAndroid = Platform.OS === 'android'
  const ticket = useNativeWebViewSlot(isAndroid && eligible, worker ? 'worker' : 'viewer', props.testID)
  const viewerGranted = useSharedViewerSlot(!isAndroid && Platform.OS !== 'web' && eligible && !worker)
  const workerGranted = useSharedWorkerSlot(!isAndroid && Platform.OS !== 'web' && eligible && worker)
  const mounted = eligible && Platform.OS !== 'web' && (isAndroid ? ticket !== null : worker ? workerGranted : viewerGranted)
  useWebviewBudget(WEBVIEW_KIND.RICH_HOST_STATIC, props.testID, mounted && !build)
  if (build) {
    return mounted
      ? React.createElement(MathStaticWebView, {
          key: ticket ?? undefined,
          build,
          node,
          dark,
          leaseTestID: ticket === null ? props.testID : nativeSlotTestId(props.testID, ticket),
        })
      : platformFallback?.() ?? null
  }
  return mounted
    ? React.createElement(
        WebViewSnapshotGuard,
        { key: ticket ?? undefined, style: props.style },
        React.createElement(WebView, {
          ...props,
          androidLayerType: 'none',
          testID: ticket === null ? props.testID : nativeSlotTestId(props.testID ?? 'rich-webview', ticket),
        }),
      )
    : platformFallback?.() ?? null
}

function MathFormulaSlot({
  node,
  decision,
  handlers,
}: {
  readonly node: Record<string, any>
  readonly decision: { readonly rawLatex?: string; readonly markup?: string; readonly route: string }
  readonly handlers: ClientPrimitivesHandlers
}): ReactElement {
  const host = getMathHostManager()
  const environment = environmentOf(handlers)
  const [assetsReady, setAssetsReady] = useState<boolean>(() => isMathAssetsReady())
  const request = useMemo(
    () => ({
      latex: decision.rawLatex ?? node.rawLatex ?? '',
      displayMode: node.display === 'block',
      widthPx: environment.widthPx,
      fontScale: environment.fontScale,
      theme: environment.themeMode,
    }),
    [node.display, decision.rawLatex, node.rawLatex, environment.widthPx, environment.fontScale, environment.themeMode],
  )
  const [status, setStatus] = useState<any>(() => host.peek(request))

  useEffect(() => {
    if (assetsReady) return undefined
    let active = true
    void preloadMathAssets().then(() => {
      if (active) setAssetsReady(true)
    })
    return () => {
      active = false
    }
  }, [assetsReady])

  useEffect(() => {
    if (!assetsReady) return undefined
    const refresh = () =>
      setStatus((current: any) => {
        const next = host.peek(request) as any
        if (current.key === next.key && current.status === 'ready' && next.status === 'pending') return current
        return current.key === next.key &&
          current.status === next.status &&
          current.measurement === next.measurement &&
          current.diagnosticCode === next.diagnosticCode
          ? current
          : next
      })
    const unsubscribe = host.subscribe(refresh)
    const release = host.retain(request)
    refresh()
    return () => {
      unsubscribe()
      release()
    }
  }, [host, request, assetsReady])

  const peek = host.peek(request) as any
  const current = peek.status === 'ready' || status.key !== peek.key ? peek : status
  const measurement = current.status === 'ready' ? current.measurement : null

  const width =
    node.display === 'block'
      ? environment.widthPx
      : Math.min(
          environment.widthPx,
          Math.max(1, Math.ceil(Math.max(measurement?.naturalWidthPx || 0, measurement?.widthPx || 0)) + 1),
        )
  const height = Math.ceil(measurement?.heightPx ?? 0)
  const { nodeId, display } = node
  const { markup, route } = decision

  const build = useCallback(() => {
    const { mathMeasurement: _m, mathDocBytes: _b, mathFontsUsed: _f, ...web } = mathBridge.buildHostProps(
      { nodeId, display },
      { markup, route },
      {
        theme: environment.themeMode,
        widthPx: width,
        measurement,
        fontScale: environment.fontScale,
      },
    ) as Record<string, any>
    return {
      ...web,
      style: { ...(web.style ?? {}), width, flex: 0 },
      containerStyle: { width, height, flex: 0 },
      textZoom: 100,
      nestedScrollEnabled: true,
      showsHorizontalScrollIndicator: true,
      thirdPartyCookiesEnabled: false,
      allowFileAccessFromFileURLs: false,
      onShouldStartLoadWithRequest: (req: { readonly url?: string }) => req.url === 'about:blank',
    }
  }, [nodeId, display, markup, route, environment.themeMode, environment.fontScale, width, height, measurement])

  const dark = environment.themeMode === 'dark'

  if (Platform.OS === 'web' || current.status === 'error') {
    return React.createElement(MathSourceFallback, { node, dark })
  }
  if (!assetsReady || current.status === 'pending') {
    return React.createElement(
      View,
      {
        key: node.nodeId,
        testID: `${String(node.nodeId)}/measuring`,
        style: node.display === 'block' ? { paddingVertical: 2 } : { maxWidth: '100%' },
      },
      React.createElement(
        Text,
        { style: { fontSize: 12, color: dark ? '#9AA1AB' : '#6B7280' } },
        typeof node.rawLatex === 'string' ? node.rawLatex : '公式排版中…',
      ),
    )
  }

  if (measurement?.vector) {
    return React.createElement(MathVectorFigure, {
      vector: measurement.vector,
      displayMode: node.display === 'block',
      widthPx: environment.widthPx,
      fontScale: environment.fontScale,
      theme: environment.themeMode,
      testID: `${String(node.nodeId)}/math-vector`,
      defer: false,
    })
  }

  const identity = `${String(current.key)}|${environment.themeMode}`
  return React.createElement(LeasedRichWebView, {
    key: identity,
    testID: node.nodeId,
    build,
    node,
    dark,
    platformFallback: () => React.createElement(MathSourceFallback, { node, dark }),
  })
}

function legacyMathElement(node: Record<string, any>, primitives: any): ReactElement {
  const children = Array.isArray(node.children)
    ? node.children.map((child) => toPlatformElement(child, primitives))
    : []
  const props: Record<string, any> = { testID: node.nodeId, style: node.style, children }
  if (typeof node.accessibilityLabel === 'string' && node.accessibilityLabel.length > 0) {
    props.accessible = true
    props.accessibilityLabel = node.accessibilityLabel
  }
  return primitives.createElement('View', props)
}

function MathElementNode({
  node,
  primitives,
  handlers,
}: {
  readonly node: Record<string, any>
  readonly primitives: any
  readonly handlers: ClientPrimitivesHandlers
}): ReactElement {
  const [assetsReady, setAssetsReady] = useState<boolean>(() => isMathAssetsReady())

  useEffect(() => {
    if (assetsReady) return undefined
    let active = true
    void preloadMathAssets().then(() => {
      if (active) setAssetsReady(true)
    })
    return () => {
      active = false
    }
  }, [assetsReady])

  const decision = useMemo(
    () => mathBridge.decide(node),
    [node, assetsReady],
  )

  if (decision.route === MATH_ROUTE.KATEX_STANDARD) {
    return primitives.createElement('View', {
      testID: `${String(node.nodeId)}/math-slot`,
      style:
        node.display === 'block'
          ? { alignSelf: 'stretch', maxWidth: '100%' }
          : { alignSelf: 'center', flexShrink: 0, maxWidth: '100%' },
      children: React.createElement(MathFormulaSlot, {
        key: node.nodeId,
        node,
        decision,
        handlers,
      }),
    })
  }
  if (!assetsReady && decision.route === MATH_ROUTE.SOURCE_FALLBACK && decision.diagnosticCode === 'STANDARD_MATH_ENGINE_NOT_CONFIGURED') {
    const dark = environmentOf(handlers).themeMode === 'dark'
    return React.createElement(
      View,
      {
        key: node.nodeId,
        testID: `${String(node.nodeId)}/measuring`,
        style: node.display === 'block' ? { paddingVertical: 2 } : { maxWidth: '100%' },
      },
      React.createElement(
        Text,
        { style: { fontSize: 12, color: dark ? '#9AA1AB' : '#6B7280' } },
        typeof node.rawLatex === 'string' ? node.rawLatex : '公式排版中…',
      ),
    )
  }
  if (decision.route === MATH_ROUTE.SOURCE_FALLBACK || node.status === 'fallback-source') {
    return React.createElement(MathSourceFallback, {
      key: node.nodeId,
      node,
      dark: environmentOf(handlers).themeMode === 'dark',
    })
  }
  return legacyMathElement(node, primitives)
}

function ZoomableMarkdownTable({
  testID,
  contentExtentPx,
  environment,
  children,
}: {
  readonly testID?: string
  readonly contentExtentPx?: number
  readonly environment: RnEnvironmentSnapshot
  readonly children?: ReactNode
}): ReactElement {
  const [rawHeight, setRawHeight] = useState(0)
  const [zoomVisible, setZoomVisible] = useState(false)
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const dark = environment.themeMode === 'dark'
  const viewportWidth = environment.widthPx
  const intrinsicWidth =
    typeof contentExtentPx === 'number' && Number.isFinite(contentExtentPx) && contentExtentPx > 0
      ? contentExtentPx
      : viewportWidth
  const box = computeScaledBox(intrinsicWidth, rawHeight > 0 ? rawHeight : 140, viewportWidth, {
    minScale: TABLE_INLINE_MIN_SCALE,
    minHeight: 36,
  })
  const measured = rawHeight > 0
  const scaledInner = (
    <View
      style={{
        width: box.visualWidth,
        height: measured ? box.visualHeight : undefined,
        overflow: measured ? 'hidden' : 'visible',
      }}
    >
      <View
        onLayout={(event: LayoutChangeEvent) => {
          const nextH = Math.ceil(event.nativeEvent.layout.height)
          if (nextH > 0 && Math.abs(nextH - rawHeight) > 1) {
            setRawHeight(nextH)
          }
        }}
        style={{
          width: intrinsicWidth,
          transform: measured
            ? [{ translateX: box.offsetX }, { translateY: box.offsetY }, { scale: box.scale }]
            : undefined,
        }}
      >
        {children}
      </View>
    </View>
  )

  const tableTrigger = (
    <Pressable
      testID={itemTestId('chat', 'tableFullscreen', testID ?? '0')}
      accessibilityRole="button"
      accessibilityLabel="点击全屏缩放查看表格"
      onPress={() => setZoomVisible(true)}
    >
      <View pointerEvents="box-only">{scaledInner}</View>
    </Pressable>
  )

  const tableCardWidth = intrinsicWidth + 24
  const tableCardHeight = (rawHeight > 0 ? rawHeight : 140) + 24
  const modalBox = computeContainBox(
    tableCardWidth,
    tableCardHeight,
    Math.max(240, Math.round(windowWidth * 0.92)),
    Math.max(220, Math.round(windowHeight * 0.80)),
    { minScale: 0.35, maxScale: 1 },
  )

  return (
    <View style={{ width: viewportWidth, marginVertical: 4 }} testID={testID}>
      {box.needsHorizontalScroll && measured ? (
        <ScrollView
          horizontal
          nestedScrollEnabled
          showsHorizontalScrollIndicator
          style={{ width: viewportWidth, height: box.visualHeight }}
        >
          {tableTrigger}
        </ScrollView>
      ) : (
        tableTrigger
      )}
      {zoomVisible ? (
        <FullscreenZoomModal
          visible={zoomVisible}
          onClose={() => setZoomVisible(false)}
          minScale={Math.min(0.35, modalBox.scale)}
          maxScale={4}
          initialScale={modalBox.scale}
        >
          <View
            style={{
              width: tableCardWidth,
              padding: 12,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: dark ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.12)',
              backgroundColor: dark ? '#181A20' : '#FFFFFF',
            }}
          >
            {children}
          </View>
        </FullscreenZoomModal>
      ) : null}
    </View>
  )
}

function renderMathElement(node: Record<string, any>, primitives: any, handlers: ClientPrimitivesHandlers): ReactElement {
  return React.createElement(MathElementNode, {
    key: node.nodeId,
    node,
    primitives,
    handlers,
  })
}

export function createClientPrimitives(handlers: ClientPrimitivesHandlers = {}) {
  const primitives: Record<string, any> = {
    onIntent: handlers.onIntent,
    createElement(component: string, props: Record<string, any>): ReactNode {
      if (component === 'View') {
        if (Array.isArray(props.paths) || Array.isArray(props.texts)) {
          const vector = createVectorElement(props)
          if (vector !== null) return vector
        }
        const codeBlock = extractSdkCodeBlock(props)
        if (codeBlock !== null) {
          return React.createElement(
            View,
            { key: props.testID, style: { marginVertical: 4 } },
            React.createElement(CodeBlockFallback, {
              testID: props.testID,
              source: codeBlock.source,
              language: codeBlock.language === 'text' ? null : codeBlock.language,
              onCopy: handlers.onCopy,
              onDownloadCode: handlers.onDownloadCode,
            }),
          )
        }
      }

      const Target = COMPONENT_MAP[component] ?? View
      if (component === 'WebView') {
        return React.createElement(LeasedRichWebView, {
          platformLease: props.platformLease,
          platformFallback: props.platformFallback,
          key: props.testID,
          testID: props.testID,
          style: props.style,
          source: props.source,
          originWhitelist: props.originWhitelist,
          javaScriptEnabled: props.javaScriptEnabled,
          domStorageEnabled: props.domStorageEnabled,
          thirdPartyCookiesEnabled: props.thirdPartyCookiesEnabled,
          sharedCookiesEnabled: props.sharedCookiesEnabled,
          allowFileAccess: props.allowFileAccess,
          allowFileAccessFromFileURLs: props.allowFileAccessFromFileURLs,
          allowUniversalAccessFromFileURLs: props.allowUniversalAccessFromFileURLs,
          geolocationEnabled: props.geolocationEnabled,
          setSupportMultipleWindows: props.setSupportMultipleWindows,
          onShouldStartLoadWithRequest: props.onShouldStartLoadWithRequest,
          onMessage: props.onMessage,
          incognito: props.incognito,
          cacheEnabled: props.cacheEnabled,
          mixedContentMode: props.mixedContentMode,
        })
      }

      const safeProps: Record<string, any> = { key: props.testID, testID: props.testID }
      for (const key in props) {
        if (VIEW_ONLY_KEYS.has(key)) {
          safeProps[key] = props[key]
        }
      }
      if (component === 'Text') {
        safeProps.selectable = props.selectable !== false
        const bodyWeight = environmentOf(handlers).bodyFontWeight
        if (
          bodyWeight !== undefined &&
          bodyWeight !== '400' &&
          bodyWeight !== 'normal' &&
          props.style !== null &&
          typeof props.style === 'object' &&
          !Array.isArray(props.style) &&
          (props.style.fontWeight === undefined || props.style.fontWeight === '400' || props.style.fontWeight === 'normal')
        ) {
          safeProps.style = { ...props.style, fontWeight: bodyWeight }
        }
      }
      if (component === 'ScrollView') {
        if (typeof props.testID === 'string' && props.testID.includes('/table-scroll/')) {
          const firstChild = Array.isArray(props.children) ? props.children[0] : props.children
          const tableWidth =
            React.isValidElement(firstChild) &&
            typeof (firstChild.props as { readonly style?: { readonly width?: unknown } })?.style?.width === 'number'
              ? (firstChild.props as { readonly style: { readonly width: number } }).style.width
              : undefined
          return React.createElement(
            ZoomableMarkdownTable,
            {
              key: props.testID,
              testID: props.testID,
              contentExtentPx: tableWidth,
              environment: environmentOf(handlers),
            },
            props.children,
          )
        }
        safeProps.nestedScrollEnabled = true
        if (props.horizontal === true) {
          safeProps.key = horizontalScrollKey(props)
          safeProps.showsHorizontalScrollIndicator = true
        }
      }
      if (component === 'Text') {
        const transform = transformArrayOf(props.style)
        if (transform !== null) {
          return React.createElement(
            View,
            {
              key: props.testID,
              style: { transform: transform as any, flexDirection: 'row', alignItems: 'baseline' },
            },
            React.createElement(
              Target,
              { ...safeProps, key: undefined, style: withoutTransform(props.style) },
              props.children,
            ),
          )
        }
      }
      return React.createElement(Target, safeProps, props.children)
    },
  }

  primitives.renderMath = (node: Record<string, any>) => renderMathElement(node, primitives, handlers)
  primitives.renderInlineFlow = (node: Record<string, any>) => {
    const parts = collectInlineMathFlow(node)
    if (!parts) return null
    const textPart = (parts.find((part: any) => part.style.fontSize !== undefined && part.style.backgroundColor === undefined) ??
      parts.find((part: any) => part.style.fontSize !== undefined))?.style as
      | { readonly fontSize?: number; readonly lineHeight?: number; readonly color?: string }
      | undefined
    const safeOuterStyle: Record<string, unknown> = { width: '100%', maxWidth: '100%' }
    if (textPart?.fontSize !== undefined) safeOuterStyle.fontSize = textPart.fontSize
    if (textPart?.lineHeight !== undefined) safeOuterStyle.lineHeight = textPart.lineHeight
    if (textPart?.color !== undefined) safeOuterStyle.color = textPart.color
    const flowBodyWeight = environmentOf(handlers).bodyFontWeight
    if (flowBodyWeight !== undefined && flowBodyWeight !== '400' && flowBodyWeight !== 'normal') {
      safeOuterStyle.fontWeight = flowBodyWeight
    }
    return React.createElement(
      Text,
      {
        key: node.nodeId,
        testID: node.nodeId,
        style: safeOuterStyle,
        selectable: parts.every((part: any) => part.selectable !== false),
      },
      parts.map((part: any) =>
        React.createElement(
          Text,
          {
            key: part.id,
            style: part.style,
            ...(part.intent
              ? {
                  accessibilityRole: 'link',
                  onPress: () => handlers.onIntent?.(part.intent),
                }
              : {}),
          },
          part.text,
        ),
      ),
    )
  }
  primitives.createGradient = (props: Record<string, any>) =>
    React.createElement(
      LinearGradient,
      {
        key: props.testID,
        testID: props.testID,
        style: props.style,
        colors: props.colors,
        locations: props.locations,
        start: props.start,
        end: props.end,
      },
      props.children,
    )
  primitives.onTextInput = handlers.onTextInput
  primitives.onSliderChange = handlers.onSliderChange

  return primitives
}
