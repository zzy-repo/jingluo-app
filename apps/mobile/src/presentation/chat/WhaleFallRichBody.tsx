import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Pressable, StyleSheet, useWindowDimensions, View } from 'react-native'
import { SvgXml } from 'react-native-svg'
import { createContentSurface } from '@whalefall/renderer/native'
import { itemTestId, useTokens } from '@jingluo/ui-native'

import type { RichCopyPayload } from './RichMessageBody.js'
import { openExternalUrl } from './chatPlatformAdapter.js'
import { compileMessageBlocks } from './whalefall/compileMessageBlocks.js'
import { projectCachedPlatformNode } from './whalefall/platformProjectionCache.js'
import { stripTrailingMarginBottom } from './whalefall/trimTrailingMargin.mjs'
import { ControlledHtml } from './whalefall/controlled-html/ControlledHtml.js'
import { computeContainBox } from './whalefall/fitLayoutMath.mjs'
import { FullscreenZoomModal } from './whalefall/FullscreenZoomModal.js'
import { createMessageDocumentSource } from './whalefall/messageDocumentSource.js'
import { createClientPrimitives } from './whalefall/rnPrimitives.js'
import { ChatGraphic } from './whalefall/math-mermaid/ChatGraphic.js'
import { chatGraphicsRoute } from './whalefall/math-mermaid/chat-graphics-policy.mjs'
import {
  getNormalChatGraphicsRuntime,
  subscribeNormalChatGraphicsRuntime,
} from './whalefall/math-mermaid/normal-chat-graphics-runtime.js'

export interface WhaleFallRichBodyProps {
  readonly messageId: string
  readonly sessionId?: string
  readonly text: string
  readonly streaming: boolean
  readonly visible?: boolean
  readonly initialContentWidth?: number
  readonly onCopy: (payload: RichCopyPayload) => void
  readonly onDownloadCode: (payload: { readonly fileName: string; readonly text: string }) => void
}

interface SurfaceSliceGroupProps {
  readonly documentId: string
  readonly blocks: readonly Record<string, unknown>[]
  readonly streaming: boolean
  readonly contentWidth: number
  readonly widthReady: boolean
  readonly themeMode: 'light' | 'dark'
  readonly visible: boolean
  readonly trimTrailingMargin: boolean
  readonly onCopy: (payload: RichCopyPayload) => void
  readonly onDownloadCode: (payload: { readonly fileName: string; readonly text: string }) => void
}

function isDarkHexColor(color: string): boolean {
  const match = /^#([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(color.trim())
  if (!match) return false
  const hex =
    match[1].length === 3
      ? match[1]
          .split('')
          .map((ch) => ch + ch)
          .join('')
      : match[1]
  const value = Number.parseInt(hex, 16)
  const r = (value >> 16) & 0xff
  const g = (value >> 8) & 0xff
  const b = value & 0xff
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128
}

const SurfaceSliceGroup = memo(function SurfaceSliceGroup({
  documentId,
  blocks,
  streaming,
  contentWidth,
  widthReady,
  themeMode,
  visible,
  trimTrailingMargin,
  onCopy,
  onDownloadCode,
}: SurfaceSliceGroupProps): ReactNode {
  const tokens = useTokens()
  const [graphicsRuntime, setGraphicsRuntime] = useState(() => getNormalChatGraphicsRuntime())

  useEffect(() => {
    const current = getNormalChatGraphicsRuntime()
    if (current !== graphicsRuntime) {
      setGraphicsRuntime(current)
    }
    return subscribeNormalChatGraphicsRuntime((next) => {
      setGraphicsRuntime(next)
    })
  }, [graphicsRuntime])
  const revisionRef = useRef(0)
  const sourceRef = useRef<ReturnType<typeof createMessageDocumentSource> | null>(null)
  const bundleRef = useRef<{
    readonly documentId: string
    readonly source: ReturnType<typeof createMessageDocumentSource>
    readonly handle: ReturnType<typeof createContentSurface>
  } | null>(null)
  const latestBlocksRef = useRef(blocks)
  latestBlocksRef.current = blocks
  const bodyFontWeight = tokens.type.body.fontWeight
  const bodyFontKey = `${tokens.type.body.fontSize}|${tokens.type.body.lineHeight}|${String(bodyFontWeight ?? '')}`
  const isRenderingRef = useRef(false)
  isRenderingRef.current = true
  const latestEnvRef = useRef({
    themeMode,
    widthPx: contentWidth,
    fontScale: 1,
    bodyFontWeight,
  })
  latestEnvRef.current = {
    themeMode,
    widthPx: contentWidth,
    fontScale: 1,
    bodyFontWeight,
  }

  const copyTextHandler = useCallback(
    (copiedText: string) => {
      onCopy({ kind: 'code', text: copiedText })
    },
    [onCopy],
  )

  const primitives = useMemo(
    () =>
      createClientPrimitives({
        getEnvironment: () => latestEnvRef.current,
        onCopy: copyTextHandler,
        onDownloadCode,
        onIntent: (intent: unknown) => {
          const action = intent as { readonly type?: string; readonly blockId?: string; readonly url?: string } | null
          if (action?.type === 'open-link' && typeof action.url === 'string' && /^https?:\/\//i.test(action.url)) {
            void openExternalUrl(action.url).catch(() => {})
            return
          }
          if (action?.type === 'copy-source' && typeof action.blockId === 'string') {
            const matched = sourceRef.current
              ?.getBlocks()
              .find((entry) => entry.id === action.blockId) as { readonly payload?: { readonly text?: unknown } } | undefined
            if (typeof matched?.payload?.text === 'string') {
              onCopy({ kind: 'code', text: matched.payload.text })
            }
          }
        },
      }),
    [copyTextHandler, onCopy, onDownloadCode],
  )

  const surfaceTheme = useMemo(
    () => ({
      mode: themeMode,
      text: tokens.color.text,
      background: tokens.color.bg,
      muted: tokens.color.textSecondary,
      accent: tokens.color.accent,
      codeBackground: tokens.color.markdownCodeBlock,
    }),
    [themeMode, tokens.color.text, tokens.color.bg, tokens.color.textSecondary, tokens.color.accent, tokens.color.markdownCodeBlock],
  )
  const latestThemeRef = useRef(surfaceTheme)
  latestThemeRef.current = surfaceTheme
  const latestTypeRef = useRef(tokens.type.body)
  latestTypeRef.current = tokens.type.body
  const latestGraphicsRuntimeRef = useRef(graphicsRuntime)
  latestGraphicsRuntimeRef.current = graphicsRuntime

  const [, setRenderVersion] = useState(0)

  const createSurfaceBundle = useCallback((targetDocumentId: string) => {
    const initialBlocks = latestBlocksRef.current
    const initialEnv = latestEnvRef.current
    const bodyType = latestTypeRef.current
    const runtime = latestGraphicsRuntimeRef.current
    const source = createMessageDocumentSource({
      scopeKey: targetDocumentId,
      documentId: targetDocumentId,
      epoch: 'epoch-1',
      initialBlocks,
      initialRevision: 0,
    })
    const handle = createContentSurface(
      {
        documentKey: source.key,
        epoch: 'epoch-1',
        source,
        options: {
          theme: latestThemeRef.current,
          fontSize: bodyType.fontSize,
          lineHeight: bodyType.lineHeight,
          fontScale: 1,
          locale: 'zh-CN',
          selectable: true,
          enableUiActions: true,
          allowedUiActionIds: [],
          latexProfile: 'chat-beautify',
        },
        onEvent: () => {},
      },
      {
        primitives,
        resources: {
          pagingContract: 'opaque-anchor',
          ...(runtime ? { graphicsHost: runtime.host, chatGraphicsRoute } : {}),
        },
      },
    )
    handle.setViewportWidth(initialEnv.widthPx)
    const rawPreRenderHandle = handle as unknown as {
      readonly renderBlocks?: (items: readonly Record<string, unknown>[]) => unknown
    }
    if (initialBlocks.length > 0 && typeof rawPreRenderHandle.renderBlocks === 'function') {
      rawPreRenderHandle.renderBlocks(initialBlocks)
    }
    return { documentId: targetDocumentId, source, handle }
  }, [primitives])

  if (bundleRef.current === null || bundleRef.current.documentId !== documentId) {
    const nextBundle = createSurfaceBundle(documentId)
    bundleRef.current = nextBundle
    sourceRef.current = nextBundle.source
  }

  useEffect(() => {
    let activeBundle = bundleRef.current
    let recreated = false
    if (activeBundle === null || activeBundle.documentId !== documentId) {
      activeBundle = createSurfaceBundle(documentId)
      bundleRef.current = activeBundle
      sourceRef.current = activeBundle.source
      recreated = true
    }
    const { handle, source } = activeBundle
    sourceRef.current = source
    const unsubscribe = handle.subscribe(() => {
      if (!isRenderingRef.current) {
        setRenderVersion(handle.getRenderVersion())
      }
    })
    if (recreated) {
      setRenderVersion((version) => version + 1)
    }
    void handle.mount().then(() => {
      setRenderVersion(handle.getRenderVersion())
    })
    return () => {
      unsubscribe()
      handle.dispose()
      if (bundleRef.current === activeBundle) {
        bundleRef.current = null
      }
      if (sourceRef.current === source) {
        sourceRef.current = null
      }
    }
  }, [documentId, createSurfaceBundle])

  const appliedSurfaceOptionsRef = useRef<{
    handle: unknown
    contentWidth: number
    surfaceTheme: unknown
    fontSize: number
    lineHeight: number
  }>({
    handle: null,
    contentWidth: -1,
    surfaceTheme: null,
    fontSize: -1,
    lineHeight: -1,
  })

  const syncSurfaceOptionsNow = () => {
    const active = bundleRef.current
    if (active === null || active.documentId !== documentId) return
    const applied = appliedSurfaceOptionsRef.current
    if (
      applied.handle === active.handle &&
      applied.contentWidth === contentWidth &&
      applied.surfaceTheme === surfaceTheme &&
      applied.fontSize === tokens.type.body.fontSize &&
      applied.lineHeight === tokens.type.body.lineHeight
    ) {
      return
    }
    applied.handle = active.handle
    applied.contentWidth = contentWidth
    applied.surfaceTheme = surfaceTheme
    applied.fontSize = tokens.type.body.fontSize
    applied.lineHeight = tokens.type.body.lineHeight
    active.handle.setViewportWidth(contentWidth)
    active.handle.updateProps({
      documentKey: active.source.key,
      epoch: 'epoch-1',
      source: active.source,
      options: {
        theme: surfaceTheme,
        fontSize: tokens.type.body.fontSize,
        lineHeight: tokens.type.body.lineHeight,
        fontScale: 1,
        locale: 'zh-CN',
        selectable: true,
        enableUiActions: true,
        allowedUiActionIds: [],
        latexProfile: 'chat-beautify',
      },
      onEvent: () => {},
    })
  }

  // 在读取 renderSliceItem / 写入 rowCache 之前同步推送最新主题与字号，杜绝首帧把旧配色写入新主题缓存槽导致黑白字死锁
  syncSurfaceOptionsNow()

  useLayoutEffect(() => {
    isRenderingRef.current = false
    syncSurfaceOptionsNow()
  })

  const committedSourceRef = useRef<ReturnType<typeof createMessageDocumentSource> | null>(null)
  useEffect(() => {
    const activeBundle = bundleRef.current
    if (activeBundle === null || activeBundle.documentId !== documentId) return
    const { source } = activeBundle
    if (committedSourceRef.current !== source) {
      committedSourceRef.current = source
      if (streaming) return
    }
    revisionRef.current += 1
    source.commitBlocks(blocks, { flush: !streaming })
  }, [documentId, blocks, streaming])

  const activeBundle = bundleRef.current
  const handle = activeBundle !== null && activeBundle.documentId === documentId ? activeBundle.handle : null
  const rawHandle = handle as unknown as {
    readonly setViewportRange?: (start: number, end: number, overscan?: number) => void
    readonly setSliceViewportRange?: (start: number, end: number, overscan?: number) => void
    readonly renderSliceItem?: (sliceId: string, opts: Record<string, unknown>) => unknown
    readonly renderBlockItem?: (blockId: string, opts: Record<string, unknown>) => unknown
  } | null

  const appliedRangeRef = useRef<{ handle: unknown; blockCount: number; sliceCount: number }>({
    handle: null,
    blockCount: -1,
    sliceCount: -1,
  })

  const blockIds = handle === null ? [] : handle.getBlockIds()
  const sliceItems = handle === null ? [] : handle.getSliceRowItems()
  const blockCount = blockIds.length
  const sliceCount = sliceItems.length

  useLayoutEffect(() => {
    if (handle === null || rawHandle === null) return
    if (blockCount > 0 && typeof rawHandle.setViewportRange === 'function') {
      if (appliedRangeRef.current.handle !== handle || appliedRangeRef.current.blockCount !== blockCount) {
        rawHandle.setViewportRange(0, blockCount - 1, 4)
        appliedRangeRef.current.blockCount = blockCount
      }
    }
    if (sliceCount > 0 && typeof rawHandle.setSliceViewportRange === 'function') {
      if (appliedRangeRef.current.handle !== handle || appliedRangeRef.current.sliceCount !== sliceCount) {
        rawHandle.setSliceViewportRange(0, sliceCount - 1, 8)
        appliedRangeRef.current.sliceCount = sliceCount
      }
    }
    appliedRangeRef.current.handle = handle
  }, [handle, rawHandle, blockCount, sliceCount])

  const rowPrimitives = useMemo(
    () =>
      graphicsRuntime
        ? {
            ...primitives,
            __themeKey: `${themeMode}|${bodyFontKey}`,
            renderChatGraphic: (candidate: Record<string, any>) =>
              React.createElement(ChatGraphic, {
                key: candidate.nodeId,
                type: candidate.type,
                active: visible,
                prepaint: visible && widthReady,
                host: graphicsRuntime.host,
                stage: graphicsRuntime.stage,
                cacheIndex: graphicsRuntime.cache,
                source: candidate.source,
                keyIdentity: candidate.keyIdentity,
                epoch: candidate.epoch,
                blockId: candidate.blockId,
                revision: candidate.revision,
                theme: candidate.theme,
                widthPx: candidate.widthPx,
                heightPx: candidate.heightPx,
                fontScale: 1,
                onCopy: copyTextHandler,
                onDownloadCode,
              }),
          }
        : { ...primitives, __themeKey: `${themeMode}|${bodyFontKey}` },
    [primitives, graphicsRuntime, visible, widthReady, copyTextHandler, onDownloadCode, themeMode, bodyFontKey],
  )

  const projectionOptions = useMemo(
    () => ({ viewport: 'host' as const, requestAssets: visible }),
    [visible],
  )

  const blockRowsCacheRef = useRef<{
    handle: unknown
    rowPrimitives: unknown
    contentWidth: number
    surfaceTheme: unknown
    bodyFontKey: string
    visible: boolean
    entries: Map<string, { block: Record<string, unknown>; sliceCount: number; rows: readonly ReactNode[] }>
  }>({
    handle: null,
    rowPrimitives: null,
    contentWidth: -1,
    surfaceTheme: null,
    bodyFontKey: '',
    visible: false,
    entries: new Map(),
  })

  if (handle === null || rawHandle === null) {
    isRenderingRef.current = false
    return null
  }

  const rowCache = blockRowsCacheRef.current
  if (
    rowCache.handle !== handle ||
    rowCache.rowPrimitives !== rowPrimitives ||
    rowCache.contentWidth !== contentWidth ||
    rowCache.surfaceTheme !== surfaceTheme ||
    rowCache.bodyFontKey !== bodyFontKey ||
    rowCache.visible !== visible
  ) {
    rowCache.handle = handle
    rowCache.rowPrimitives = rowPrimitives
    rowCache.contentWidth = contentWidth
    rowCache.surfaceTheme = surfaceTheme
    rowCache.bodyFontKey = bodyFontKey
    rowCache.visible = visible
    rowCache.entries.clear()
  }

  const inputBlockById = new Map<string, Record<string, unknown>>()
  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i]!
    if (typeof blk.id === 'string') {
      inputBlockById.set(blk.id, blk)
    }
  }


  const slicesByBlockId = new Map<string, typeof sliceItems[number][]>()
  for (let i = 0; i < sliceItems.length; i += 1) {
    const sliceItem = sliceItems[i]!
    const group = slicesByBlockId.get(sliceItem.blockId)
    if (group !== undefined) {
      group.push(sliceItem)
    } else {
      slicesByBlockId.set(sliceItem.blockId, [sliceItem])
    }
  }

  const renderedRows: ReactNode[] = []
  for (let b = 0; b < blockIds.length; b += 1) {
    const blockId = blockIds[b]!
    const isTrimmedTailBlock = trimTrailingMargin && b === blockIds.length - 1
    const inputBlock = inputBlockById.get(blockId)
    const blockSlices = slicesByBlockId.get(blockId)
    const sliceCount = blockSlices?.length ?? 0
    const cachedBlockRows =
      !isTrimmedTailBlock && inputBlock !== undefined ? rowCache.entries.get(blockId) : undefined
    if (
      cachedBlockRows !== undefined &&
      cachedBlockRows.block === inputBlock &&
      cachedBlockRows.sliceCount === sliceCount &&
      cachedBlockRows.rows.length > 0
    ) {
      for (let r = 0; r < cachedBlockRows.rows.length; r += 1) {
        renderedRows.push(cachedBlockRows.rows[r]!)
      }
      continue
    }

    const blockRows: ReactNode[] = []
    if (blockSlices !== undefined && sliceCount > 0 && typeof rawHandle.renderSliceItem === 'function') {
      for (let s = 0; s < sliceCount; s += 1) {
        const sliceItem = blockSlices[s]!
        const sliceNode = rawHandle.renderSliceItem(sliceItem.sliceId, projectionOptions)
        if (sliceNode !== null && sliceNode !== undefined) {
          const targetNode =
            isTrimmedTailBlock && s === sliceCount - 1 ? stripTrailingMarginBottom(sliceNode) : sliceNode
          blockRows.push(
            <View key={sliceItem.sliceId}>{projectCachedPlatformNode(targetNode, rowPrimitives)}</View>,
          )
        }
      }
    } else {
      const viewNode =
        typeof rawHandle.renderBlockItem === 'function'
          ? rawHandle.renderBlockItem(blockId, projectionOptions)
          : handle.getBlockNode(blockId)
      if (viewNode !== null && viewNode !== undefined) {
        const targetNode = isTrimmedTailBlock ? stripTrailingMarginBottom(viewNode) : viewNode
        blockRows.push(
          <View key={blockId}>{projectCachedPlatformNode(targetNode, rowPrimitives)}</View>,
        )
      }
    }
    if (!isTrimmedTailBlock && inputBlock !== undefined && blockRows.length > 0) {
      rowCache.entries.set(blockId, { block: inputBlock, sliceCount, rows: blockRows })
    }
    for (let r = 0; r < blockRows.length; r += 1) {
      renderedRows.push(blockRows[r]!)
    }
  }

  isRenderingRef.current = false
  return <View style={styles.surfaceGroup}>{renderedRows}</View>
})

const NativeSvgCard = memo(function NativeSvgCard({
  testID,
  fullscreenTestID,
  xml,
  drawW,
  drawH,
  themeMode,
}: {
  readonly testID: string
  readonly fullscreenTestID: string
  readonly xml: string
  readonly drawW: number
  readonly drawH: number
  readonly themeMode: 'light' | 'dark'
}): ReactNode {
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const [zoomVisible, setZoomVisible] = useState(false)
  const maxModalW = Math.max(240, Math.round(windowWidth * 0.9))
  const maxModalH = Math.max(200, Math.round(windowHeight * 0.8))
  const modalBox = computeContainBox(drawW, drawH, maxModalW, maxModalH, {
    minScale: 0.25,
    maxScale: Math.max(1, maxModalW / Math.max(1, drawW)),
  })
  const fitModalW = modalBox.width
  const modalH = modalBox.height

  return (
    <View style={styles.svgWrap} testID={testID}>
      <Pressable
        testID={fullscreenTestID}
        accessibilityRole="button"
        accessibilityLabel="点击全屏查看 SVG 图形"
        onPress={() => setZoomVisible(true)}
        style={{ width: drawW, height: drawH }}
      >
        <View pointerEvents="box-only" style={{ width: drawW, height: drawH }}>
          <SvgXml xml={xml} width={drawW} height={drawH} />
        </View>
      </Pressable>
      {zoomVisible ? (
        <FullscreenZoomModal visible={zoomVisible} onClose={() => setZoomVisible(false)}>
          <View
            style={{
              padding: 16,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: themeMode === 'dark' ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.12)',
              backgroundColor: themeMode === 'dark' ? '#121316' : '#FFFFFF',
            }}
          >
            <SvgXml xml={xml} width={fitModalW} height={modalH} />
          </View>
        </FullscreenZoomModal>
      ) : null}
    </View>
  )
})

/**
 * 真实客户端 G02-R6 富文本正文渲染入口：
 * - 单气泡内接管 Markdown / 受控静态 HTML / `@keyframes` 动效卡片 / 离线 KaTeX & MathJax / Mermaid 图形；
 * - 支持开放 `<style>` 流式防闪与原地增量刷新；
 * - 突破 50 切片分页限制，保证 80+ 自然段超长小说完整展示。
 */
export const WhaleFallRichBody = memo(function WhaleFallRichBody({
  messageId,
  sessionId = 'active-session',
  text,
  streaming,
  visible = true,
  initialContentWidth,
  onCopy,
  onDownloadCode,
}: WhaleFallRichBodyProps): ReactNode {
  const tokens = useTokens()
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const [measuredWidth, setMeasuredWidth] = useState(0)
  const fallbackWidth =
    typeof initialContentWidth === 'number' && initialContentWidth > 0
      ? initialContentWidth
      : Math.max(240, Math.round(windowWidth - 48))
  const contentWidth = measuredWidth > 0 ? measuredWidth : fallbackWidth
  const maxInlineSvgHeight = Math.round(Math.min(480, Math.max(240, windowHeight * 0.54)))

  const themeMode: 'light' | 'dark' =
    tokens.scheme === 'dark' || tokens.scheme === 'light'
      ? tokens.scheme
      : isDarkHexColor(tokens.color.bg)
        ? 'dark'
        : 'light'

  const compiled = useMemo(
    () =>
      compileMessageBlocks(messageId, text, {
        streaming,
        revision: text.length,
        htmlSanitizeMode: 'silent',
      }),
    [messageId, text, streaming],
  )

  const handleCopyHtmlSource = useCallback(
    (source: string) => {
      onCopy({ kind: 'code', text: source })
    },
    [onCopy],
  )

  return (
    <View
      style={styles.root}
      onLayout={(event) => {
        const w = Math.round(event.nativeEvent.layout.width)
        if (w > 0 && Math.abs(w - measuredWidth) > 1) {
          setMeasuredWidth(w)
        }
      }}
      testID={itemTestId('chat', 'whalefallBody', messageId)}
    >
      {compiled.sections.map((section: any, sectionIndex: number) => {
        if (section.kind === 'html-or-svg') {
          const doc = section.document as {
            readonly html?: string
            readonly nativeSvg?: { readonly intrinsicWidth?: number; readonly ratio: number } | null
          }
          if (doc?.nativeSvg && typeof doc.html === 'string' && contentWidth > 0) {
            const rawW = doc.nativeSvg.intrinsicWidth ?? contentWidth
            const rawH = Math.max(1, Math.round(rawW * doc.nativeSvg.ratio))
            const inlineBox = computeContainBox(rawW, rawH, contentWidth, maxInlineSvgHeight, {
              minScale: 0.25,
              maxScale: 1,
            })
            const drawW = inlineBox.width
            const drawH = inlineBox.height
            return (
              <NativeSvgCard
                key={section.key}
                testID={itemTestId('chat', 'nativeSvg', section.key)}
                fullscreenTestID={itemTestId('chat', 'nativeSvgFullscreen', section.key)}
                xml={doc.html}
                drawW={drawW}
                drawH={drawH}
                themeMode={themeMode}
              />
            )
          }
          return (
            <ControlledHtml
              key={section.key}
              kind={section.block?.type === 'svg' ? 'svg' : 'html'}
              document={section.document}
              sourceText={section.sourceText ?? section.rawText}
              visible={visible}
              sessionId={sessionId}
              epoch="epoch-1"
              blockId={section.block.id}
              revision={section.block.revision}
              theme={themeMode}
              streamingOpen={section.streamingOpen}
              onCopy={handleCopyHtmlSource}
              onDownloadCode={onDownloadCode}
            />
          )
        }

        return (
          <SurfaceSliceGroup
            key={`surface-${sectionIndex}`}
            documentId={`${sessionId}:${section.key}`}
            blocks={section.blocks}
            streaming={streaming}
            contentWidth={contentWidth}
            widthReady={measuredWidth > 0 || (typeof initialContentWidth === 'number' && initialContentWidth > 0)}
            themeMode={themeMode}
            visible={visible}
            trimTrailingMargin={sectionIndex === compiled.sections.length - 1}
            onCopy={onCopy}
            onDownloadCode={onDownloadCode}
          />
        )
      })}
    </View>
  )
})

const styles = StyleSheet.create({
  root: {
    flexDirection: 'column',
    width: '100%',
  },
  surfaceGroup: {
    flexDirection: 'column',
  },
  svgWrap: {
    marginVertical: 6,
  },
})
