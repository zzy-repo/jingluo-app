import { createElement, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react'
import { AppState, Platform, Pressable, StyleSheet, Text, useColorScheme, useWindowDimensions, View } from 'react-native'
import { WebView } from 'react-native-webview'
import { IconCheckOutline16, IconCopyOutline16, itemTestId, useTokens } from '@jingluo/ui-native'

import { nativeSlotTestId, useNativeWebViewSlot, useSharedViewerSlot } from '../math-mermaid/shared-worker-slot.js'
import { CodeBlockFallback } from '../CodeBlockFallback.js'
import { WebViewSnapshotGuard } from '../WebViewSnapshotGuard.js'
import { isAdmittedControlledDocument } from './admission.mjs'
import { bindControlledImages } from './images.mjs'
import { createHeightCache, imageReply, measureReply, renderDocument } from './runtime.mjs'
import { allowControlledPreviewNavigation, controlledPreviewWebViewProps } from './webview-policy.mjs'

let sequence = 0
const heights = createHeightCache()
const blockHeights = createHeightCache()
const SafeWebView = WebView as unknown as ComponentType<Record<string, any>>

function splitHtmlFragment(fragment: unknown): { readonly styles: string; readonly body: string } {
  const source = typeof fragment === 'string' ? fragment : ''
  const match = /^<style>([\s\S]*?)<\/style>([\s\S]*)$/.exec(source)
  if (match) {
    return { styles: match[1] ?? '', body: match[2] ?? '' }
  }
  return { styles: '', body: source }
}

interface PreviewProps {
  readonly html: string
  readonly hasAuthorizedImage: boolean
  readonly theme: 'light' | 'dark'
  readonly width: number
  readonly heightKey: string
  readonly blockHeightKey: string
  readonly onFailure: (reason: string) => void
  readonly blockId: string
  readonly slot: number | null
  readonly onMountEvent?: ((kind: 'mount' | 'unmount', blockId: string) => void) | undefined
}

function Preview({
  html,
  hasAuthorizedImage,
  theme,
  width,
  heightKey,
  blockHeightKey,
  onFailure,
  blockId,
  slot,
  onMountEvent,
}: PreviewProps): ReactNode {
  const token = useMemo(() => {
    sequence += 1
    return sequence
  }, [])
  const initialSourceRef = useRef<{ readonly html: string; readonly baseUrl: string } | null>(null)
  if (initialSourceRef.current === null) {
    const rendered = renderDocument(html, token, hasAuthorizedImage, false, theme)
    if (rendered !== null) {
      initialSourceRef.current = { html: rendered, baseUrl: 'about:blank' }
    }
  }

  const webviewRef = useRef<{ injectJavaScript?: (script: string) => void } | null>(null)
  const loadedRef = useRef(false)
  const appliedHtmlRef = useRef(html)
  const latestHtmlRef = useRef(html)
  latestHtmlRef.current = html

  const [height, setHeight] = useState(() => heights.get(heightKey) ?? blockHeights.get(blockHeightKey) ?? 72)
  const liveRef = useRef(false)
  const measuredRef = useRef(false)

  useLayoutEffect(() => {
    liveRef.current = true
    onMountEvent?.('mount', blockId)
    return () => {
      liveRef.current = false
      loadedRef.current = false
      onMountEvent?.('unmount', blockId)
    }
  }, [blockId, onMountEvent])

  const pushInPlaceUpdate = (nextHtml: string) => {
    if (!loadedRef.current || webviewRef.current === null || appliedHtmlRef.current === nextHtml) return
    const { styles, body } = splitHtmlFragment(nextHtml)
    webviewRef.current.injectJavaScript?.(
      `window.__wfUpdateRoot && window.__wfUpdateRoot(${JSON.stringify(styles)}, ${JSON.stringify(body)}); true;`,
    )
    appliedHtmlRef.current = nextHtml
  }

  useEffect(() => {
    pushInPlaceUpdate(html)
  }, [html])

  useEffect(() => {
    if (initialSourceRef.current === null) {
      onFailure('HTML_DOCUMENT_EMPTY')
      return undefined
    }
    const timer = setTimeout(() => {
      if (liveRef.current && !measuredRef.current) onFailure('HTML_MEASURE_TIMEOUT')
    }, 4000)
    return () => clearTimeout(timer)
  }, [onFailure])

  if (initialSourceRef.current === null) {
    return null
  }

  const fail = (reason: string) => {
    if (liveRef.current) onFailure(reason)
  }

  return (
    <WebViewSnapshotGuard pointerEvents="none" style={{ height }}>
      <SafeWebView
        ref={webviewRef}
        testID={slot === null ? 'controlled-html-webview' : nativeSlotTestId('controlled-html-webview', slot)}
        style={{ flex: 1, backgroundColor: 'transparent' }}
        containerStyle={{ flex: 1, backgroundColor: 'transparent' }}
        androidLayerType="none"
        source={initialSourceRef.current}
        {...controlledPreviewWebViewProps}
        onShouldStartLoadWithRequest={allowControlledPreviewNavigation}
        onLoadEnd={() => {
          loadedRef.current = true
          pushInPlaceUpdate(latestHtmlRef.current)
        }}
        onError={() => fail('HTML_LOAD_FAILED')}
        onRenderProcessGone={() => fail('HTML_RENDERER_GONE')}
        onMessage={(event: { readonly nativeEvent: { readonly data: unknown } }) => {
          if (!liveRef.current) return
          const data = typeof event.nativeEvent.data === 'string' ? event.nativeEvent.data : ''
          if (hasAuthorizedImage && imageReply(data, token)) return
          const measuredHeight = measureReply(data, token, width)
          if (measuredHeight === null) return
          measuredRef.current = true
          heights.set(heightKey, measuredHeight)
          blockHeights.set(blockHeightKey, measuredHeight)
          setHeight(measuredHeight)
        }}
      />
    </WebViewSnapshotGuard>
  )
}

interface WebPreviewProps {
  readonly html: string
  readonly hasAuthorizedImage: boolean
  readonly theme: 'light' | 'dark'
  readonly width: number
  readonly heightKey: string
  readonly blockHeightKey: string
  readonly onFailure: (reason: string) => void
  readonly blockId: string
  readonly onMountEvent?: ((kind: 'mount' | 'unmount', blockId: string) => void) | undefined
}

function WebPreview({
  html,
  hasAuthorizedImage,
  theme,
  width,
  heightKey,
  blockHeightKey,
  onFailure,
  blockId,
  onMountEvent,
}: WebPreviewProps): ReactNode {
  const token = useMemo(() => {
    sequence += 1
    return sequence
  }, [])
  const initialDocRef = useRef<string | null>(null)
  if (initialDocRef.current === null) {
    initialDocRef.current = renderDocument(html, token, hasAuthorizedImage, false, theme)
  }
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const loadedRef = useRef(false)
  const appliedHtmlRef = useRef(html)
  const latestHtmlRef = useRef(html)
  latestHtmlRef.current = html
  const widthRef = useRef(width)
  widthRef.current = width

  const [height, setHeight] = useState(() => heights.get(heightKey) ?? blockHeights.get(blockHeightKey) ?? 72)
  const liveRef = useRef(false)
  const measuredRef = useRef(false)

  useLayoutEffect(() => {
    liveRef.current = true
    onMountEvent?.('mount', blockId)
    return () => {
      liveRef.current = false
      loadedRef.current = false
      onMountEvent?.('unmount', blockId)
    }
  }, [blockId, onMountEvent])

  const pushWebInPlaceUpdate = (nextHtml: string) => {
    const win = iframeRef.current?.contentWindow
    if (!loadedRef.current || win == null || appliedHtmlRef.current === nextHtml) return
    const { styles, body } = splitHtmlFragment(nextHtml)
    win.postMessage({ type: 'wf-update-root', token, styles, body }, '*')
    appliedHtmlRef.current = nextHtml
  }

  useEffect(() => {
    pushWebInPlaceUpdate(html)
  }, [html])

  useEffect(() => {
    if (initialDocRef.current === null || typeof window === 'undefined') {
      onFailure('HTML_DOCUMENT_EMPTY')
      return undefined
    }
    const onWindowMessage = (event: MessageEvent) => {
      if (!liveRef.current) return
      if (iframeRef.current !== null && event.source !== iframeRef.current.contentWindow) return
      const data = typeof event.data === 'string' ? event.data : ''
      if (hasAuthorizedImage && imageReply(data, token)) return
      const measuredHeight = measureReply(data, token, widthRef.current)
      if (measuredHeight === null) return
      measuredRef.current = true
      heights.set(heightKey, measuredHeight)
      blockHeights.set(blockHeightKey, measuredHeight)
      setHeight(measuredHeight)
    }
    window.addEventListener('message', onWindowMessage)
    const timer = setTimeout(() => {
      if (liveRef.current && !measuredRef.current) onFailure('HTML_MEASURE_TIMEOUT')
    }, 4000)
    return () => {
      window.removeEventListener('message', onWindowMessage)
      clearTimeout(timer)
    }
  }, [hasAuthorizedImage, heightKey, onFailure, token])

  if (initialDocRef.current === null) {
    return null
  }

  return (
    <View pointerEvents="none" style={{ height }}>
      {createElement('iframe', {
        ref: iframeRef,
        'data-testid': 'controlled-html-webview',
        sandbox: 'allow-scripts',
        srcDoc: initialDocRef.current,
        title: `controlled-html-${blockId}`,
        onLoad: () => {
          loadedRef.current = true
          pushWebInPlaceUpdate(latestHtmlRef.current)
        },
        style: {
          width: '100%',
          height: '100%',
          border: '0',
          display: 'block',
          backgroundColor: 'transparent',
          pointerEvents: 'none',
        },
      })}
    </View>
  )
}

export interface ControlledHtmlProps {
  readonly kind?: 'html' | 'svg'
  readonly document: unknown
  readonly visible: boolean
  readonly sessionId: string
  readonly epoch: string
  readonly blockId: string
  readonly revision?: number
  readonly sourceText: string
  readonly theme?: 'light' | 'dark'
  readonly onContentRef?: ((ref: View | null) => void) | undefined
  readonly onContentLayout?: (() => void) | undefined
  readonly authorizeImage?: unknown
  readonly streamingOpen?: boolean
  readonly onMountEvent?: ((kind: 'mount' | 'unmount', blockId: string) => void) | undefined
  readonly onCopy?: ((text: string) => void) | undefined
  readonly onDownloadCode?: ((payload: { readonly fileName: string; readonly text: string }) => void) | undefined
}

const ControlledHtmlCard = memo(function ControlledHtmlCard({
  kind = 'html',
  document,
  visible,
  sessionId: _sessionId,
  epoch,
  blockId,
  sourceText,
  theme,
  onContentRef,
  onContentLayout,
  authorizeImage,
  streamingOpen = false,
  onMountEvent,
  onCopy,
  onDownloadCode,
}: ControlledHtmlProps): ReactNode {
  const tokens = useTokens()
  const [viewMode, setViewMode] = useState<'preview' | 'source'>('preview')
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const { fontScale, scale } = useWindowDimensions()
  const [failure, setFailure] = useState<string | null>(null)
  const [width, setWidth] = useState(0)
  const updateMeasuredWidth = (rawWidth: number) => {
    const next = Math.round(rawWidth)
    if (next <= 0) return
    setWidth((prev) => (prev > 0 && Math.abs(prev - next) <= 2 ? prev : next))
  }
  type VisibilityDoc = {
    readonly visibilityState?: string
    readonly addEventListener?: (type: string, listener: () => void) => void
    readonly removeEventListener?: (type: string, listener: () => void) => void
  }
  const webHost = Platform.OS === 'web'
  const getWebDoc = (): VisibilityDoc | null =>
    (globalThis as { readonly document?: VisibilityDoc | null }).document ?? null
  const [appForeground, setAppForeground] = useState<boolean>(() => {
    if (webHost) {
      const doc = getWebDoc()
      return doc === null || doc.visibilityState !== 'hidden'
    }
    return AppState.currentState !== 'background'
  })

  useEffect(() => {
    if (webHost) {
      const doc = getWebDoc()
      if (doc === null || typeof doc.addEventListener !== 'function') {
        return () => {
          if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
        }
      }
      const onVis = () => setAppForeground(getWebDoc()?.visibilityState !== 'hidden')
      doc.addEventListener('visibilitychange', onVis)
      return () => {
        doc.removeEventListener?.('visibilitychange', onVis)
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
      }
    }
    const sub = AppState.addEventListener('change', (nextState) => {
      setAppForeground(nextState !== 'background')
    })
    return () => {
      sub.remove()
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    }
  }, [webHost])
  const scheme = useColorScheme()
  const [binding, setBinding] = useState<{
    readonly document: unknown
    readonly authorizeImage: unknown
    readonly value: { readonly html?: string; readonly hasAuthorizedImage?: boolean; readonly release?: () => void } | null
  } | null>(null)

  const hasBeenVisibleRef = useRef(visible)
  if (visible) {
    hasBeenVisibleRef.current = true
  }
  const stickyVisible = visible || hasBeenVisibleRef.current

  const lastAdmittedRef = useRef<unknown>(null)
  const rawAdmitted = isAdmittedControlledDocument(document)
  if (rawAdmitted && failure === null) {
    lastAdmittedRef.current = document
  }
  const effectiveDocument = rawAdmitted
    ? document
    : (streamingOpen && lastAdmittedRef.current !== null ? lastAdmittedRef.current : document) as {
      readonly html?: string
      readonly images?: readonly unknown[]
      readonly diagnostic?: string | null
    } | null

  const admitted = isAdmittedControlledDocument(effectiveDocument) && failure === null
  const webPlatform = webHost
  const canUseWebIframe = webPlatform && typeof window !== 'undefined' && typeof document !== 'undefined'
  const eligible =
    stickyVisible &&
    viewMode === 'preview' &&
    appForeground &&
    admitted &&
    width > 0

  const effectiveDocObj = effectiveDocument as {
    readonly html?: string
    readonly images?: readonly unknown[]
    readonly diagnostic?: string | null
  } | null
  const imageDocument = Array.isArray(effectiveDocObj?.images) && effectiveDocObj.images.length > 0

  useEffect(() => {
    if (!imageDocument || !eligible) return undefined
    const controller = new AbortController()
    let releasedValue: { readonly release?: () => void } | undefined
    bindControlledImages(effectiveDocObj, authorizeImage, controller.signal).then((value) => {
      if (controller.signal.aborted) {
        value?.release?.()
        return
      }
      releasedValue = value ?? undefined
      setBinding({ document: effectiveDocObj, authorizeImage, value })
    })
    return () => {
      controller.abort()
      releasedValue?.release?.()
      setBinding(null)
    }
  }, [effectiveDocObj, authorizeImage, imageDocument, eligible])

  const bound =
    binding !== null && binding.document === effectiveDocObj && binding.authorizeImage === authorizeImage
      ? binding.value
      : null
  const html = imageDocument ? bound?.html : effectiveDocObj?.html
  const hasVisibleHtml = typeof html === 'string' && html.trim().length > 0
  const nativeEntitled = !webPlatform && eligible && hasVisibleHtml
  const hasAuthorizedImage = bound?.hasAuthorizedImage === true

  const resolvedTheme: 'light' | 'dark' =
    theme === 'dark' || theme === 'light'
      ? theme
      : tokens.scheme === 'dark' || scheme === 'dark'
        ? 'dark'
        : 'light'

  const blockHeightKey = JSON.stringify([epoch, blockId, resolvedTheme])
  // Exclude screenHeight/screenWidth & transient new-sessionId so keyboard resize / first-round save
  // never destroys and reloads mounted WebViews when content width is unchanged.
  const identity = JSON.stringify([
    epoch,
    blockId,
    width,
    fontScale,
    scale,
    resolvedTheme,
    hasAuthorizedImage,
  ])
  const slot = useNativeWebViewSlot(nativeEntitled, 'viewer', identity)
  const legacy = useSharedViewerSlot(nativeEntitled && Platform.OS !== 'android')
  const granted = webPlatform ? (canUseWebIframe && eligible && hasVisibleHtml) : (slot !== null || legacy)
  const labelUpper = kind === 'svg' ? 'SVG' : 'HTML'

  const handleCopySource = () => {
    onCopy?.(sourceText)
    setCopied(true)
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null
      setCopied(false)
    }, 1500)
  }

  // 未准入且仍在开放流式初始缓冲阶段：保持安静占位，不闪烁顶栏或报错
  if (!admitted && streamingOpen) {
    return (
      <View
        onLayout={(event) => updateMeasuredWidth(event.nativeEvent.layout.width)}
        style={[styles.streamingPlaceholder, { backgroundColor: tokens.color.markdownCodeBlock }]}
        testID={itemTestId('chat', 'htmlBuffer', blockId)}
      />
    )
  }

  // 非准入 / WebView 失败 / 无 DOM 宿主降级：无报错文案直接平滑退化为客户端标准代码块卡片
  if (!admitted || (webPlatform && !canUseWebIframe)) {
    return (
      <View onLayout={(event) => updateMeasuredWidth(event.nativeEvent.layout.width)} style={styles.container}>
        <CodeBlockFallback
          testID={itemTestId('chat', 'htmlFallback', blockId)}
          source={sourceText}
          language={kind}
          onCopy={onCopy}
          onDownloadCode={onDownloadCode}
        />
      </View>
    )
  }

  const showToolbar = hasVisibleHtml && (!streamingOpen || rawAdmitted)

  return (
    <View
      onLayout={(event) => updateMeasuredWidth(event.nativeEvent.layout.width)}
      style={[
        styles.card,
        {
          borderColor: tokens.color.border,
          backgroundColor: tokens.color.markdownCodeBlock,
          borderRadius: tokens.radius.panel,
        },
      ]}
      testID={itemTestId('chat', 'htmlCard', blockId)}
    >
        {showToolbar ? (
          <View style={[styles.topBar, { backgroundColor: tokens.color.markdownCodeBlockBanner }]}>
            <Text style={[styles.kindLabel, { color: tokens.color.textSecondary }]}>{labelUpper}</Text>
            <View style={styles.actions}>
            <View
              style={[
                styles.segmented,
                { backgroundColor: tokens.color.bg, borderColor: tokens.color.border },
              ]}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: viewMode === 'preview' }}
                testID={itemTestId('chat', 'htmlModePreview', blockId)}
                onPress={() => setViewMode('preview')}
                style={[
                  styles.segmentButton,
                  viewMode === 'preview' ? { backgroundColor: tokens.color.interactiveHover } : null,
                ]}
              >
                <Text
                  style={[
                    styles.segmentText,
                    { color: viewMode === 'preview' ? tokens.color.text : tokens.color.textSecondary },
                  ]}
                >
                  预览
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: viewMode === 'source' }}
                testID={itemTestId('chat', 'htmlModeSource', blockId)}
                onPress={() => setViewMode('source')}
                style={[
                  styles.segmentButton,
                  viewMode === 'source' ? { backgroundColor: tokens.color.interactiveHover } : null,
                ]}
              >
                <Text
                  style={[
                    styles.segmentText,
                    { color: viewMode === 'source' ? tokens.color.text : tokens.color.textSecondary },
                  ]}
                >
                  源码
                </Text>
              </Pressable>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`复制 ${labelUpper} 源码`}
              testID={itemTestId('chat', 'htmlCopy', blockId)}
              onPress={handleCopySource}
              hitSlop={tokens.control.hitSlop}
              style={({ pressed }) => [
                styles.copyButton,
                { backgroundColor: pressed ? tokens.color.interactiveHover : 'transparent' },
              ]}
            >
              {copied ? (
                <IconCheckOutline16 size={14} color={tokens.color.accent} />
              ) : (
                <IconCopyOutline16 size={14} color={tokens.color.textSecondary} />
              )}
              <Text style={[styles.copyText, { color: tokens.color.textSecondary }]}>
                {copied ? '已复制' : '复制'}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {viewMode === 'source' ? (
        <CodeBlockFallback
          testID={itemTestId('chat', 'htmlSource', blockId)}
          source={sourceText}
          language={kind}
          onCopy={onCopy}
          onDownloadCode={onDownloadCode}
        />
      ) : (
        <View
          ref={onContentRef as any}
          collapsable={false}
          onLayout={onContentLayout}
          pointerEvents="none"
          style={styles.previewBody}
        >
          {granted && typeof html === 'string' ? (
            webPlatform ? (
              <WebPreview
                key={identity}
                html={html}
                hasAuthorizedImage={hasAuthorizedImage}
                theme={resolvedTheme}
                width={width}
                heightKey={identity}
                blockHeightKey={blockHeightKey}
                onFailure={setFailure}
                blockId={blockId}
                onMountEvent={onMountEvent}
              />
            ) : (
              <Preview
                key={identity}
                html={html}
                hasAuthorizedImage={hasAuthorizedImage}
                theme={resolvedTheme}
                width={width}
                heightKey={identity}
                blockHeightKey={blockHeightKey}
                onFailure={setFailure}
                blockId={blockId}
                slot={slot}
                onMountEvent={onMountEvent}
              />
            )
          ) : (
            <View
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              style={{ height: heights.get(identity) ?? blockHeights.get(blockHeightKey) ?? 72 }}
            />
          )}
        </View>
      )}
    </View>
  )
})

export function ControlledHtml(props: ControlledHtmlProps): ReactNode {
  return (
    <ControlledHtmlCard
      key={JSON.stringify([props.epoch, props.blockId])}
      {...props}
    />
  )
}

export default ControlledHtml

const styles = StyleSheet.create({
  container: {
    marginVertical: 4,
  },
  streamingPlaceholder: {
    minHeight: 36,
    borderRadius: 12,
    marginVertical: 4,
  },
  card: {
    marginVertical: 6,
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  kindLabel: {
    fontSize: 12,
    lineHeight: 18,
    fontWeight: '500',
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  segmented: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 2,
    gap: 2,
  },
  segmentButton: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
  segmentText: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '500',
  },
  copyButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
  },
  copyText: {
    fontSize: 12,
    lineHeight: 16,
  },
  previewBody: {
    overflow: 'hidden',
  },
})
