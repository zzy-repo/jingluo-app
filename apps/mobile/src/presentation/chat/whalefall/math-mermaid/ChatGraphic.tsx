import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react'
import { AppState, DeviceEventEmitter, Platform, Pressable, Text, useWindowDimensions, View } from 'react-native'
import { WebView } from 'react-native-webview'
import { itemTestId, useTokens } from '@jingluo/ui-native'

import { CodeBlockFallback } from '../CodeBlockFallback.js'
import { FullscreenZoomModal } from '../FullscreenZoomModal.js'
import {
  computeContainBox,
  MERMAID_MAX_INLINE_FIT_RATIO,
  MERMAID_MAX_INLINE_UPSCALE,
} from '../fitLayoutMath.mjs'
import {
  createGraphicCacheIndex,
  currentGraphicViewer,
  GRAPHICS_ENVELOPE_LIMIT,
  isolatedGraphicsProps,
} from './chat-graphics-policy.mjs'
import { parseGraphicsHostMessage, verifyLockedMermaidAsset } from './mermaid-stage.js'
import { isMermaidAssetReady, preloadMermaidAsset } from './offline-assets-loader.js'
import { WebViewSnapshotGuard } from '../WebViewSnapshotGuard.js'
import { nativeSlotTestId, useNativeWebViewSlot } from './shared-worker-slot.js'
import { useWebviewBudget } from './webview-budget-react.js'
import { WEBVIEW_KIND } from './webview-budget.js'

const VIEWER_GRACE_MS = 500
const retainedViewers = new WeakMap<object, () => boolean>()
const SafeWebView = WebView as unknown as ComponentType<Record<string, any>>

export interface ChatGraphicProps {
  readonly type?: string
  readonly host: {
    readonly drawCached: (cacheKey: string, req: Record<string, unknown>) => {
      readonly ok: boolean
      readonly document: { readonly html: string }
      readonly node: { readonly platformLease?: { readonly release?: () => void } }
      readonly diagnosticCode?: string
    }
    readonly getCachedEntry: (cacheKey: string) => unknown
  }
  readonly stage: {
    readonly prepare: (req: Record<string, unknown>) => {
      readonly ok: boolean
      readonly documentHtml?: string
      readonly lease?: { readonly release?: () => void }
      readonly diagnosticCode?: string
    }
    readonly ingest: (work: Record<string, unknown>, raw: string) => {
      readonly ok: boolean
      readonly sanitizedSvg?: string
      readonly cacheKey?: string
      readonly diagnosticCode?: string
    }
    readonly draw: (work: Record<string, unknown>, ingested: Record<string, unknown>, req: Record<string, unknown>) => {
      readonly ok: boolean
      readonly viewerHtml?: string
      readonly node: { readonly platformLease?: { readonly release?: () => void } }
      readonly diagnosticCode?: string
    }
  }
  readonly cacheIndex?: ReturnType<typeof createGraphicCacheIndex>
  readonly source: string
  readonly keyIdentity: { readonly documentId: string; readonly scopeKey?: string }
  readonly epoch: string
  readonly blockId: string
  readonly revision?: number
  readonly theme?: 'light' | 'dark'
  readonly widthPx?: number
  readonly heightPx?: number
  readonly fontScale?: number
  readonly active?: boolean
  readonly prepaint?: boolean
  readonly onCopy?: ((text: string) => void) | undefined
  readonly onDownloadCode?: ((payload: { readonly fileName: string; readonly text: string }) => void) | undefined
}

function injectResponsiveSvgCss(html: string, targetWidthPx: number | null, centered = true): string {
  const marginRule = centered ? 'margin:0 auto' : 'margin:0'
  const rule =
    targetWidthPx === null
      ? `.wf-graph-static{overflow:hidden !important}.wf-graph-static svg{width:100% !important;min-width:0 !important;max-width:100% !important;height:auto !important;display:block;${marginRule}}`
      : `.wf-graph-static{overflow:hidden !important}.wf-graph-static svg{width:${Math.round(targetWidthPx)}px !important;min-width:0 !important;max-width:none !important;height:auto !important;display:block;${marginRule}}`
  const styleTag = `<style>${rule}</style>`
  const closeHead = html.indexOf('</head>')
  return closeHead >= 0 ? `${html.slice(0, closeHead)}${styleTag}${html.slice(closeHead)}` : `${styleTag}${html}`
}

export function ChatGraphic({
  type = 'mermaid',
  host,
  stage,
  cacheIndex,
  source,
  keyIdentity,
  epoch,
  blockId,
  revision = 0,
  theme = 'light',
  widthPx = 320,
  heightPx = 280,
  fontScale = 1,
  active = true,
  prepaint = true,
  onCopy,
  onDownloadCode,
}: ChatGraphicProps): ReactNode {
  const tokens = useTokens()
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const actualHost = host
  const fallbackCache = useMemo(() => createGraphicCacheIndex(actualHost), [actualHost])
  const cache = cacheIndex ?? fallbackCache
  const identity = useMemo(
    () => ({ key: keyIdentity, epoch, blockId, source, theme, widthPx, heightPx, fontScale }),
    [keyIdentity, epoch, blockId, source, theme, widthPx, heightPx, fontScale],
  )

  const [mermaidReady, setMermaidReady] = useState<boolean>(() => type !== 'mermaid' || isMermaidAssetReady())
  const [preparedWork, setWork] = useState<Record<string, unknown> | null>(null)
  const [zoomVisible, setZoomVisible] = useState(false)
  const [viewer, setReady] = useState<{
    readonly identity: typeof identity
    readonly html: string
    readonly lease?: { readonly release?: () => void }
    readonly cacheKey?: string
    readonly intrinsicWidth?: number
    readonly intrinsicHeight?: number
  } | null>(null)
  const [committedViewer, setCommittedViewer] = useState<typeof viewer>(null)
  const [foreground, setForeground] = useState(() => AppState.currentState !== 'background')
  const [error, setError] = useState<string | null>(null)

  const visible = active && foreground && prepaint && Platform.OS !== 'web'
  const work = visible && preparedWork?.identity === identity ? preparedWork : null
  const retain = VIEWER_GRACE_MS > 0 && committedViewer === viewer
  const ready = currentGraphicViewer(viewer, identity, { visible, foreground, prepaint, retain }) as typeof viewer

  useEffect(() => {
    const sub = AppState.addEventListener('change', (status) => setForeground(status === 'active'))
    if (AppState.currentState !== null) setForeground(AppState.currentState === 'active')
    return () => sub.remove()
  }, [])

  useEffect(() => {
    if (type !== 'mermaid' || mermaidReady || !visible) return undefined
    let mounted = true
    void preloadMermaidAsset()
      .then(() => {
        if (mounted) setMermaidReady(true)
      })
      .catch(() => {
        if (mounted) setError('MERMAID_ASSET_LOAD_FAILED')
      })
    return () => {
      mounted = false
    }
  }, [type, mermaidReady, visible])

  const leaseIdentity = JSON.stringify([keyIdentity, epoch, blockId, source, theme, widthPx, heightPx, fontScale])
  const defaultHeight = Math.min(480, Math.max(120, heightPx))
  const currentWork = useRef<Record<string, unknown> | null>(null)
  const currentViewer = useRef<{ readonly ready: typeof viewer; readonly viewerId: number | null } | null>(null)

  const inlineMetrics = useMemo(() => {
    const iw = ready?.intrinsicWidth ?? 0
    const ih = ready?.intrinsicHeight ?? 0
    const maxInlineHeight = Math.round(Math.min(480, Math.max(260, windowHeight * 0.54)))
    if (iw > 0 && ih > 0 && widthPx > 0) {
      const contained = computeContainBox(iw, ih, widthPx, maxInlineHeight, {
        minScale: 1 / MERMAID_MAX_INLINE_FIT_RATIO,
        maxScale: MERMAID_MAX_INLINE_UPSCALE,
      })
      const displayH = Math.max(88, Math.min(maxInlineHeight, contained.height + 8))
      return {
        fitToWidth: !contained.overflowsWidth,
        displayHeight: displayH,
        targetWidthPx: contained.width,
      }
    }
    return { fitToWidth: true, displayHeight: Math.min(maxInlineHeight, defaultHeight), targetWidthPx: null as number | null }
  }, [ready?.intrinsicWidth, ready?.intrinsicHeight, widthPx, windowHeight, defaultHeight])

  const height = inlineMetrics.displayHeight
  const viewerSource = useMemo(
    () => (ready ? { html: injectResponsiveSvgCss(ready.html, inlineMetrics.targetWidthPx, true), baseUrl: 'about:blank' } : null),
    [ready, inlineMetrics.targetWidthPx],
  )
  const zoomStageMetrics = useMemo(() => {
    const maxZoomW = Math.max(240, Math.round(windowWidth * 0.92))
    const maxZoomH = Math.max(220, Math.round(windowHeight * 0.80))
    const iw = ready?.intrinsicWidth ?? widthPx
    const ih = ready?.intrinsicHeight ?? height
    const contained = computeContainBox(iw, ih, maxZoomW, maxZoomH, {
      minScale: 0.25,
      maxScale: Math.max(1, maxZoomW / Math.max(1, iw)),
    })
    return {
      canvasW: contained.width * 2,
      canvasH: contained.height * 2 + 12,
    }
  }, [windowWidth, windowHeight, ready?.intrinsicWidth, ready?.intrinsicHeight, widthPx, height])
  const zoomSource = useMemo(
    () => (zoomVisible && ready ? { html: injectResponsiveSvgCss(ready.html, zoomStageMetrics.canvasW, true), baseUrl: 'about:blank' } : null),
    [zoomVisible, ready, zoomStageMetrics.canvasW],
  )

  useLayoutEffect(() => {
    currentWork.current = work
    return () => {
      currentWork.current = null
    }
  }, [work])

  const workerId = useNativeWebViewSlot(work !== null, 'worker', leaseIdentity)
  const viewerId = useNativeWebViewSlot(ready !== null, 'viewer', leaseIdentity)
  const zoomViewerId = useNativeWebViewSlot(zoomVisible && ready !== null, 'viewer', `${leaseIdentity}:zoom`)
  useWebviewBudget(WEBVIEW_KIND.GRAPHICS_WORK_HOST, work === null || workerId === null ? 'none' : leaseIdentity)
  useWebviewBudget(WEBVIEW_KIND.GRAPHICS_VIEWER, ready === null || viewerId === null ? 'none' : leaseIdentity)

  useLayoutEffect(() => {
    if (VIEWER_GRACE_MS > 0) setCommittedViewer(viewerId === null ? null : ready)
    if (!ready || viewerId === null) return undefined
    currentViewer.current = { ready, viewerId }
    return () => {
      currentViewer.current = null
    }
  }, [ready, viewerId])

  const failViewer = (code: string) => {
    const mounted = currentViewer.current
    if (!mounted || mounted.ready !== ready || mounted.viewerId !== viewerId) return
    currentViewer.current = null
    setReady(null)
    setError(code)
  }

  useEffect(() => {
    if (!work || workerId === null) return undefined
    const timeout = setTimeout(() => {
      setError('GRAPHICS_WORKER_TIMEOUT')
      setWork(null)
    }, 12000)
    return () => clearTimeout(timeout)
  }, [work, workerId])

  useLayoutEffect(() => {
    if (visible || !ready || viewerId === null) return undefined
    let revoked = false
    const revoke = () => {
      if (revoked) return false
      revoked = true
      setReady((value) => (value === ready ? null : value))
      return true
    }
    retainedViewers.get(actualHost)?.()
    retainedViewers.set(actualHost, revoke)
    const pressure =
      Platform.OS === 'android'
        ? DeviceEventEmitter.addListener('WFGraphicMemoryPressure', revoke)
        : AppState.addEventListener('memoryWarning', revoke)
    const expires = setTimeout(revoke, VIEWER_GRACE_MS)
    return () => {
      pressure.remove()
      clearTimeout(expires)
      if (retainedViewers.get(actualHost) === revoke) retainedViewers.delete(actualHost)
    }
  }, [actualHost, ready, visible, viewerId])

  useLayoutEffect(() => {
    if (viewer && !ready) setReady(null)
  }, [viewer, ready])

  useEffect(() => {
    if (!visible) {
      setWork(null)
      return
    }
    setError(null)
    if (ready) return
    retainedViewers.get(actualHost)?.()
    setReady(null)

    if (type === 'mermaid') {
      if (!mermaidReady) return
      const check = verifyLockedMermaidAsset({ requireLoaded: true })
      if (check.ok !== true) {
        setError('MERMAID_ASSET_MISMATCH')
        return
      }
    }

    const entry = cache.get(identity) as { readonly cacheKey: string } | null
    if (entry) {
      const drawn = actualHost.drawCached(entry.cacheKey, {
        key: keyIdentity,
        epoch,
        blockId,
        blockRevision: revision,
        nodeId: `chat-graphics-viewer-${String(blockId)}`,
        role: 'active-viewer',
        theme,
        viewportWidth: widthPx,
        widthPx,
        heightPx,
      })
      if (drawn.ok) {
        const cached = actualHost.getCachedEntry(entry.cacheKey) as { readonly width?: number; readonly height?: number } | null
        setReady({
          identity,
          html: drawn.document.html,
          lease: drawn.node.platformLease,
          cacheKey: entry.cacheKey,
          intrinsicWidth: cached?.width,
          intrinsicHeight: cached?.height,
        })
      } else {
        setError(drawn.diagnosticCode ?? 'GRAPHICS_VIEWER_UNAVAILABLE')
      }
      return
    }

    const prepared = stage.prepare({
      key: keyIdentity,
      epoch,
      blockId,
      blockRevision: revision,
      nodeId: `chat-graphics-${String(blockId)}`,
      source,
      theme,
      viewportWidth: widthPx,
      widthPx,
      heightPx,
    })
    if (!prepared.ok) {
      setError(prepared.diagnosticCode ?? 'GRAPHICS_PREPARE_FAILED')
      return
    }
    setWork({ ...prepared, identity })
  }, [identity, actualHost, stage, cache, source, theme, widthPx, heightPx, keyIdentity, epoch, blockId, revision, visible, type, mermaidReady])

  const onMessage = useCallback(
    (event: { readonly nativeEvent?: { readonly data?: unknown } }) => {
      const current = work
      if (!current || currentWork.current !== current || current.identity !== identity) return
      const raw = event?.nativeEvent?.data
      if (typeof raw !== 'string' || raw.length > GRAPHICS_ENVELOPE_LIMIT) {
        setError('GRAPHICS_ENVELOPE_LIMIT')
        setWork(null)
        return
      }
      const parsed = parseGraphicsHostMessage(raw)
      if (!parsed.ok) {
        if (parsed.progress) return
        setError(parsed.diagnosticCode ?? 'GRAPHICS_MESSAGE_REJECTED')
        setWork(null)
        return
      }
      const ingested = stage.ingest(current, raw)
      setWork(null)
      if (!ingested.ok || typeof ingested.sanitizedSvg !== 'string') {
        setError(ingested.diagnosticCode ?? 'GRAPHICS_SVG_REJECTED')
        return
      }
      cache.remember(identity, ingested)
      const drawn = stage.draw(current, ingested, {
        key: keyIdentity,
        epoch,
        blockId,
        blockRevision: revision,
        nodeId: `chat-graphics-viewer-${String(blockId)}`,
        role: 'active-viewer',
        theme,
        viewportWidth: widthPx,
        widthPx,
        heightPx,
      })
      if (!drawn.ok || typeof drawn.viewerHtml !== 'string') {
        setError(drawn.diagnosticCode ?? 'GRAPHICS_VIEWER_UNAVAILABLE')
        return
      }
      const cached = ingested.cacheKey
        ? (actualHost.getCachedEntry(ingested.cacheKey) as { readonly width?: number; readonly height?: number } | null)
        : null
      setReady({
        identity,
        html: drawn.viewerHtml,
        lease: drawn.node.platformLease,
        cacheKey: ingested.cacheKey,
        intrinsicWidth: cached?.width,
        intrinsicHeight: cached?.height,
      })
    },
    [work, identity, actualHost, stage, cache, keyIdentity, epoch, blockId, revision, theme, widthPx, heightPx],
  )

  useLayoutEffect(() => () => (preparedWork?.lease as { readonly release?: () => void } | undefined)?.release?.(), [preparedWork])
  useLayoutEffect(() => () => viewer?.lease?.release?.(), [viewer])

  if (Platform.OS === 'web' || error !== null) {
    return (
      <CodeBlockFallback
        testID={itemTestId('chat', 'graphicFallback', blockId)}
        source={source}
        language={type === 'mermaid' ? 'mermaid' : 'text'}
        onCopy={onCopy}
        onDownloadCode={onDownloadCode}
      />
    )
  }

  const viewerKey = ready?.cacheKey ?? leaseIdentity

  return (
    <View style={{ width: '100%', minHeight: height, overflow: 'hidden' }} testID={itemTestId('chat', 'graphic', blockId)}>
      {work && workerId !== null && typeof work.documentHtml === 'string' ? (
        <SafeWebView
          testID={nativeSlotTestId(`chat-graphic-worker-${blockId}`, workerId)}
          style={{ position: 'absolute', left: -4096, top: 0, width: Math.min(4096, widthPx), height: Math.min(4096, heightPx), opacity: 0.01 }}
          {...isolatedGraphicsProps}
          source={{ html: work.documentHtml, baseUrl: 'about:blank' }}
          javaScriptEnabled
          domStorageEnabled={false}
          onMessage={onMessage}
          onError={() => {
            ;(work.lease as { readonly release?: () => void } | undefined)?.release?.()
            setWork(null)
            setError('GRAPHICS_WORKER_LOAD_FAILED')
          }}
          onRenderProcessGone={() => {
            ;(work.lease as { readonly release?: () => void } | undefined)?.release?.()
            setWork(null)
            setError('GRAPHICS_WORKER_GONE')
          }}
        />
      ) : null}
      {ready && viewerSource !== null && viewerId !== null ? (
        <Pressable
          testID={itemTestId('chat', 'graphicFullscreen', blockId)}
          accessibilityRole="button"
          accessibilityLabel="点击全屏查看 Mermaid 图表"
          onPress={() => setZoomVisible(true)}
          style={{ width: '100%', height }}
        >
          <WebViewSnapshotGuard pointerEvents="box-only" style={{ width: '100%', height }}>
            <SafeWebView
              key={viewerKey}
              testID={nativeSlotTestId(`chat-graphic-viewer-${blockId}`, viewerId)}
              style={{ width: '100%', height, backgroundColor: theme === 'dark' ? '#121316' : '#FFFFFF' }}
              androidLayerType="none"
              source={viewerSource}
              {...isolatedGraphicsProps}
              javaScriptEnabled={false}
              scrollEnabled={false}
              pointerEvents="none"
              importantForAccessibility={visible ? 'auto' : 'no-hide-descendants'}
              nestedScrollEnabled={false}
              onError={() => failViewer('GRAPHICS_VIEWER_LOAD_FAILED')}
              onRenderProcessGone={() => failViewer('GRAPHICS_VIEWER_GONE')}
            />
          </WebViewSnapshotGuard>
        </Pressable>
      ) : null}
      {visible && (!ready || viewerId === null) ? (
        <Text
          testID={itemTestId('chat', 'graphicWait', blockId)}
          style={{ color: tokens.color.textSecondary, fontSize: 12, paddingVertical: 8 }}
        >
          图表绘制中…
        </Text>
      ) : null}
      {zoomVisible && zoomSource !== null && zoomViewerId !== null ? (
        <FullscreenZoomModal
          visible={zoomVisible}
          onClose={() => setZoomVisible(false)}
          initialScale={0.48}
          minScale={0.25}
          maxScale={2.0}
        >
          <View
            style={{
              width: zoomStageMetrics.canvasW,
              height: zoomStageMetrics.canvasH,
              backgroundColor: theme === 'dark' ? '#121316' : '#FFFFFF',
              borderRadius: 12,
              borderWidth: 1,
              borderColor: theme === 'dark' ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.12)',
              overflow: 'hidden',
            }}
          >
            <SafeWebView
              key={`${viewerKey}:zoom`}
              testID={nativeSlotTestId(`chat-graphic-zoom-${blockId}`, zoomViewerId)}
              style={{ width: zoomStageMetrics.canvasW, height: zoomStageMetrics.canvasH, backgroundColor: theme === 'dark' ? '#121316' : '#FFFFFF' }}
              source={zoomSource}
              {...isolatedGraphicsProps}
              javaScriptEnabled={false}
              scrollEnabled={false}
              pointerEvents="none"
            />
          </View>
        </FullscreenZoomModal>
      ) : null}
    </View>
  )
}
