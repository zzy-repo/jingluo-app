import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Pressable, ScrollView, StyleSheet, Text as RNText, View, useWindowDimensions, type TextStyle } from 'react-native'
import { CHAT_TOOL_IDS, CodeBlockCard, IconCopyOutline16, monoFontFamily, pickTokens, useTokens } from '@jingluo/ui-native'
import {
  MARKDOWN_MAX_TOTAL_CHARS,
  isOpenableLinkUrl,
  parseStreamingMarkdown,
  planMarkdownRender,
  toMdAst,
  type MarkdownRenderPlan,
  type StreamingMarkdownSnapshot,
} from '../../../../../src/services/markdown/parse.js'
import { w17Lane6Zh } from '../../../../../src/i18n/fragments/w17-lane6.js'
import { record } from '../../../../../src/services/diagnostics/collector.js'
import { createStreamCadence, logStreamCadence } from '../../infrastructure/streamCadence.js'
import { openExternalUrl, showNotice } from './chatPlatformAdapter.js'
import {
  DEFAULT_CODE_TOOLBAR_STATE,
  MARKDOWN_FLOAT_COPY_ICON_PX,
  MARKDOWN_FLOAT_COPY_PADDING_PX,
  MARKDOWN_FLOAT_COPY_SIZE_PX,
  MARKDOWN_HR_HEIGHT_PX,
  MARKDOWN_INLINE_CODE_PADDING_PX,
  MARKDOWN_LIST_INDENT_PX,
  MARKDOWN_LIST_ITEM_SPACING_PX,
  MARKDOWN_LIST_MARKER_GAP_PX,
  MARKDOWN_MATH_BLOCK_PADDING_PX,
  MARKDOWN_QUOTE_BORDER_PX,
  MARKDOWN_QUOTE_PADDING_LEFT_PX,
  MARKDOWN_TABLE_CELL_PADDING_HORIZONTAL_PX,
  MARKDOWN_TABLE_CELL_PADDING_VERTICAL_PX,
  MARKDOWN_TABLE_CODE_FONT_PX,
  MARKDOWN_TASK_CHECKBOX_PX,
  MARKDOWN_TASK_CHECKBOX_RADIUS_PX,
  chatRichText,
  codeBlockView,
  inlineMathCopyText,
  markdownBlockKindOf,
  markdownBlockMargins,
  markdownHeadingTypeName,
  markdownListMarkerOf,
  markdownListStart,
  markdownTableCellWidth,
  mathPresentationOf,
  tableCopyPlan,
  toggleCodeToolbar,
  type CodeToolbarKey,
  type CodeToolbarState,
  type MarkdownBlockSpacing,
} from './chatRichViewModel.js'
import { createMarkdownCommitter } from './markdownCommitter.js'
import { StreamingParagraph } from './StreamingParagraph.js'
import { useReplyPlayback, type RegisterVisibleReply } from './useReplyPlayback.js'

/** Active, paced reply only: 16ms aligns Markdown incremental tail commits with 60fps rAF frame budget. */
const ACTIVE_MARKDOWN_PARSE_WINDOW_MS = 16
const metrics = pickTokens('light')
const PLAIN_CHUNK_CHARS = 2000
const EMPTY_SPACING: MarkdownBlockSpacing = Object.freeze({ marginTop: 0, marginBottom: 0 })

export type RichCopyKind = 'code' | 'math-inline' | 'math-block' | 'table'

export interface RichCopyPayload {
  readonly kind: RichCopyKind
  readonly text: string
}

export interface RichMessageBodyProps {
  readonly streaming?: boolean
  readonly streamingLabel?: string
  /** Recycled list row identity and stop/failure state for visible-prefix playback. */
  readonly messageId?: string
  readonly interrupted?: boolean
  /** Disable per-frame playback for non-visible measurement rows. */
  readonly pacing?: boolean
  readonly registerVisibleReply?: RegisterVisibleReply
  /** 消息正文（Markdown 原文） */
  readonly text: string
  readonly onCopy: (payload: RichCopyPayload) => void
  readonly onDownloadCode: (payload: { readonly fileName: string; readonly text: string }) => void
  readonly onOpenLink?: (url: string) => void
}

interface RichNode {
  readonly type: string
  readonly value?: string
  readonly lang?: string | null
  readonly depth?: number
  readonly ordered?: boolean
  readonly start?: number | null
  readonly checked?: boolean | null
  readonly url?: string
  readonly alt?: string | null
  readonly children?: readonly RichNode[]
  readonly position?: {
    readonly start?: { readonly offset?: number }
    readonly end?: { readonly offset?: number }
  }
}

type MarkdownTokens = ReturnType<typeof useTokens>

interface InlineScope {
  readonly fontSize: number
  readonly lineHeight: number
  readonly fontWeight: '400' | '500' | '600' | '700'
  readonly context: 'body' | 'heading' | 'table'
}

const childrenOf = (node: RichNode): readonly RichNode[] => node.children ?? []

const rawOf = (node: RichNode, source: string): string | undefined => {
  const start = node.position?.start?.offset
  const end = node.position?.end?.offset
  if (typeof start !== 'number' || typeof end !== 'number' || end < start) return undefined
  return source.slice(start, end)
}

const chunkPlainText = (text: string): readonly string[] => {
  const chunks: string[] = []
  for (const line of text.split('\n')) {
    if (line.length <= PLAIN_CHUNK_CHARS) {
      chunks.push(line)
      continue
    }
    for (let index = 0; index < line.length; index += PLAIN_CHUNK_CHARS) {
      chunks.push(line.slice(index, index + PLAIN_CHUNK_CHARS))
    }
  }
  return chunks
}

const hostOfUrl = (url: string): string => /^https?:\/\/([^/?#]+)/i.exec(url)?.[1] ?? ''

function FloatCopyButton(props: {
  readonly label: string
  readonly testID: string
  readonly onPress: () => void
}): ReactNode {
  const tokens = useTokens()
  return (
    <Pressable
      testID={props.testID}
      onPress={props.onPress}
      hitSlop={tokens.control.hitSlop}
      accessibilityRole="button"
      accessibilityLabel={props.label}
      style={({ pressed }) => [
        styles.floatCopy,
        {
          height: MARKDOWN_FLOAT_COPY_SIZE_PX,
          minWidth: MARKDOWN_FLOAT_COPY_SIZE_PX,
          paddingHorizontal: MARKDOWN_FLOAT_COPY_PADDING_PX,
          borderRadius: tokens.radius.item,
          backgroundColor: tokens.color.markdownCodeBlockBanner,
          opacity: pressed ? 0.6 : 1,
        },
      ]}
    >
      <IconCopyOutline16 size={MARKDOWN_FLOAT_COPY_ICON_PX} color={tokens.color.textSecondary} />
    </Pressable>
  )
}

const renderInline = (
  nodes: readonly RichNode[],
  scope: InlineScope,
  tokens: MarkdownTokens,
  openLink: (url: string) => void,
  onCopy: (payload: RichCopyPayload) => void,
): ReactNode[] =>
  nodes.map((node, index) => {
    const key = `i${index}`
    const children = childrenOf(node)
    switch (node.type) {
      case 'text':
        return node.value ?? ''
      case 'strong':
        return (
          <RNText
            key={key}
            style={{ fontWeight: scope.context === 'heading' ? scope.fontWeight : tokens.reading.weights.regular.strong }}
          >
            {renderInline(children, scope, tokens, openLink, onCopy)}
          </RNText>
        )
      case 'emphasis':
        return (
          <RNText key={key} style={styles.italic}>
            {renderInline(children, scope, tokens, openLink, onCopy)}
          </RNText>
        )
      case 'inlineCode': {
        const size = scope.context === 'table'
          ? { fontSize: MARKDOWN_TABLE_CODE_FONT_PX, lineHeight: tokens.type.table.lineHeight }
          : scope.context === 'heading'
            ? { fontSize: scope.fontSize, lineHeight: scope.lineHeight }
            : { fontSize: tokens.type.monoInline.fontSize, lineHeight: tokens.type.monoInline.lineHeight }
        return (
          <RNText
            key={key}
            style={[
              styles.inlineCode,
              size,
              {
                fontFamily: monoFontFamily,
                backgroundColor: tokens.color.markdownInlineCode,
                borderRadius: tokens.radius.sm,
                paddingHorizontal: MARKDOWN_INLINE_CODE_PADDING_PX,
              },
            ]}
          >
            {node.value ?? ''}
          </RNText>
        )
      }
      case 'inlineMath': {
        const tex = inlineMathCopyText(node)
        if (tex === null) return node.value ?? ''
        // 行内公式仅支持长按复制，避免上下滑动阅读长文时误触写入剪贴板。
        return (
          <RNText
            key={key}
            testID={CHAT_TOOL_IDS.mathInline}
            onLongPress={() => onCopy({ kind: 'math-inline', text: tex })}
            suppressHighlighting
            accessibilityRole="button"
            accessibilityLabel={chatRichText('chat.math.copyInline')}
          >
            <RNText
              style={{
                fontSize: tokens.type.body.fontSize,
                lineHeight: tokens.type.body.lineHeight,
                fontFamily: monoFontFamily,
                color: tokens.color.text,
              }}
            >
              {`$${tex}$`}
            </RNText>
          </RNText>
        )
      }
      case 'break':
        return '\n'
      case 'link': {
        const url = node.url ?? ''
        if (!isOpenableLinkUrl(url)) {
          return (
            <RNText key={key} style={{ color: tokens.color.text }}>
              {renderInline(children, scope, tokens, openLink, onCopy)}
            </RNText>
          )
        }
        return (
          <RNText
            key={key}
            accessibilityRole="link"
            onPress={() => openLink(url)}
            style={{ color: tokens.color.brandText, textDecorationLine: 'underline' }}
          >
            {renderInline(children, scope, tokens, openLink, onCopy)}
          </RNText>
        )
      }
      case 'image':
        return node.alt ?? ''
      default:
        return children.length > 0 ? renderInline(children, scope, tokens, openLink, onCopy) : (node.value ?? '')
    }
  })

interface BlockRenderContext {
  readonly tokens: MarkdownTokens
  readonly viewportWidth: number
  readonly openLink: (url: string) => void
  readonly onCopy: (payload: RichCopyPayload) => void
  readonly onDownloadCode: (payload: { readonly fileName: string; readonly text: string }) => void
  readonly onToggleToolbar: (key: string, toggle: CodeToolbarKey) => void
}

const renderBlockNode = (
  node: RichNode,
  blockKey: string,
  spacing: MarkdownBlockSpacing,
  ctx: BlockRenderContext,
  options: {
    readonly toolbarState?: CodeToolbarState
    readonly toolbars?: Readonly<Record<string, CodeToolbarState>>
    readonly sourceText: string
    readonly raw?: string
    readonly streamingLabel?: string
    readonly inListItem?: boolean
  },
): ReactNode => {
  const { tokens, viewportWidth, openLink, onCopy, onDownloadCode, onToggleToolbar } = ctx
  const children = childrenOf(node)
  const spacingStyle: TextStyle = { marginTop: spacing.marginTop, marginBottom: spacing.marginBottom }
  const bodyScope: InlineScope = {
    fontSize: tokens.type.body.fontSize,
    lineHeight: tokens.type.body.lineHeight,
    fontWeight: tokens.type.body.fontWeight,
    context: 'body',
  }

  switch (node.type) {
    case 'code': {
      const state = options.toolbarState ?? options.toolbars?.[blockKey] ?? DEFAULT_CODE_TOOLBAR_STATE
      const view = codeBlockView({ source: node.value ?? '', language: node.lang ?? null, toolbar: state })
      return (
        <View style={spacingStyle}>
          <CodeBlockCard
            languageLabel={view.languageLabel}
            lines={view.lines}
            gutterWidth={view.gutterWidth}
            showLineNumbers={view.toolbar.showLineNumbers}
            wrap={view.toolbar.wrap}
            labels={{
              lineNumbers: chatRichText('chat.code.toolbar.lineNumbers'),
              wrap: chatRichText('chat.code.toolbar.wrap'),
              copy: chatRichText('chat.code.toolbar.copy'),
              download: chatRichText('chat.code.toolbar.download'),
            }}
            onToggleLineNumbers={() => onToggleToolbar(blockKey, 'lineNumbers')}
            onToggleWrap={() => onToggleToolbar(blockKey, 'wrap')}
            onCopy={() => onCopy({ kind: 'code', text: view.copyText })}
            onDownload={() => onDownloadCode({ fileName: view.downloadFileName, text: view.copyText })}
          />
        </View>
      )
    }
    case 'table': {
      const plan = tableCopyPlan(node)
      const rows = children.map((row) => childrenOf(row))
      const cell = markdownTableCellWidth(viewportWidth)
      const columns = Math.max(0, ...rows.map((cells) => cells.length))
      return (
        <View style={[spacingStyle, styles.tableBlock]}>
          {plan.copyable ? (
            <View style={styles.floatRow}>
              <FloatCopyButton
                testID={CHAT_TOOL_IDS.tableCopyGfm}
                label={chatRichText('chat.table.copyGfm')}
                onPress={() => onCopy({ kind: 'table', text: plan.gfm })}
              />
            </View>
          ) : null}
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            {rows.map((cells, rowIndex) => (
              <View key={`r${rowIndex}`} style={styles.tableRow}>
                {cells.map((cellNode, cellIndex) => {
                  const isHead = rowIndex === 0
                  const type = isHead ? tokens.type.tableHead : tokens.type.table
                  return (
                    <View
                      key={`c${cellIndex}`}
                      style={[
                        styles.tableCell,
                        {
                          minWidth: cell.minWidth,
                          maxWidth: cell.maxWidth,
                          paddingTop: MARKDOWN_TABLE_CELL_PADDING_VERTICAL_PX,
                          paddingBottom: MARKDOWN_TABLE_CELL_PADDING_VERTICAL_PX,
                          paddingLeft: cellIndex === 0 ? 0 : MARKDOWN_TABLE_CELL_PADDING_HORIZONTAL_PX,
                          paddingRight: cellIndex === columns - 1 ? 0 : MARKDOWN_TABLE_CELL_PADDING_HORIZONTAL_PX,
                          borderBottomWidth: 1,
                          borderBottomColor: isHead ? tokens.color.borderStrong : tokens.color.border,
                        },
                      ]}
                    >
                      <RNText
                        selectable
                        style={{ fontSize: type.fontSize, lineHeight: type.lineHeight, fontWeight: type.fontWeight, color: tokens.color.text }}
                      >
                        {childrenOf(cellNode).length === 0
                          ? ' '
                          : renderInline(childrenOf(cellNode), {
                              fontSize: type.fontSize,
                              lineHeight: type.lineHeight,
                              fontWeight: type.fontWeight,
                              context: 'table',
                            }, tokens, openLink, onCopy)}
                      </RNText>
                    </View>
                  )
                })}
              </View>
            ))}
          </ScrollView>
          {plan.emptyNotice === null ? null : (
            <RNText style={[styles.mutedNote, { color: tokens.color.textMuted }]}>{plan.emptyNotice}</RNText>
          )}
        </View>
      )
    }
    case 'math':
    case 'mathBlock': {
      const raw = options.raw ?? rawOf(node, options.sourceText)
      const presentation = mathPresentationOf({ node, source: options.sourceText, raw })
      if (presentation.mode === 'plain-text') {
        return (
          <View style={spacingStyle}>
            <RNText style={[styles.mathSource, { fontFamily: monoFontFamily, color: tokens.color.text }]}>
              {presentation.text}
            </RNText>
            {presentation.notice === null ? null : (
              <RNText style={[styles.mutedNote, { color: tokens.color.warning }]}>{presentation.notice}</RNText>
            )}
          </View>
        )
      }
      return (
        <View style={[spacingStyle, styles.mathBlock, { padding: MARKDOWN_MATH_BLOCK_PADDING_PX }]}>
          <View style={styles.mathCopy}>
            <FloatCopyButton
              testID={CHAT_TOOL_IDS.mathCopy}
              label={chatRichText('chat.math.copyBlock')}
              onPress={() => onCopy({ kind: 'math-block', text: presentation.copyText })}
            />
          </View>
          <RNText
            selectable
            style={[
              styles.mathSource,
              styles.center,
              { fontFamily: monoFontFamily, color: tokens.color.text, fontSize: tokens.type.mono.fontSize, lineHeight: tokens.type.mono.lineHeight },
            ]}
          >
            {`$$${presentation.copyText}$$`}
          </RNText>
        </View>
      )
    }
    case 'paragraph':
      return (
        <StreamingParagraph
          spacing={spacingStyle}
          label={options.streamingLabel}
          style={{ ...tokens.type.body, color: tokens.color.text }}
        >
          {renderInline(children, bodyScope, tokens, openLink, onCopy)}
        </StreamingParagraph>
      )
    case 'heading': {
      const type = tokens.type[markdownHeadingTypeName(typeof node.depth === 'number' ? node.depth : 1)]
      return (
        <RNText
          accessibilityRole="header"
          selectable
          style={[spacingStyle, { fontSize: type.fontSize, lineHeight: type.lineHeight, fontWeight: type.fontWeight, color: tokens.color.text }]}
        >
          {renderInline(children, { fontSize: type.fontSize, lineHeight: type.lineHeight, fontWeight: type.fontWeight, context: 'heading' }, tokens, openLink, onCopy)}
        </RNText>
      )
    }
    case 'list': {
      const ordered = node.ordered === true
      const start = markdownListStart(node)
      const listPadding = options.inListItem === true && ordered ? 0 : MARKDOWN_LIST_INDENT_PX
      return (
        <View style={[spacingStyle, { paddingLeft: listPadding, gap: MARKDOWN_LIST_ITEM_SPACING_PX }]}>
          {children.map((item, itemIndex) => {
            const itemChildren = childrenOf(item)
            const margins = markdownBlockMargins(itemChildren.map(markdownBlockKindOf), { inListItem: true })
            const isTask = typeof item.checked === 'boolean'
            return (
              <View key={`li${itemIndex}`} style={styles.listRow}>
                {isTask ? (
                  <View
                    style={[
                      styles.taskCheckbox,
                      {
                        width: MARKDOWN_TASK_CHECKBOX_PX,
                        height: MARKDOWN_TASK_CHECKBOX_PX,
                        borderRadius: MARKDOWN_TASK_CHECKBOX_RADIUS_PX,
                        borderColor: tokens.color.border,
                        backgroundColor: item.checked === true ? tokens.color.accent : 'transparent',
                      },
                    ]}
                  />
                ) : (
                  <RNText
                    selectable
                    style={[
                      styles.listMarker,
                      { fontSize: tokens.type.body.fontSize, lineHeight: tokens.type.body.lineHeight, color: tokens.color.textSecondary, marginRight: MARKDOWN_LIST_MARKER_GAP_PX },
                    ]}
                  >
                    {markdownListMarkerOf({ ordered, start, index: itemIndex })}
                  </RNText>
                )}
                <View style={styles.listBody}>
                  {itemChildren.map((child, childIndex) => (
                    <View key={`lc${childIndex}`}>
                      {renderBlockNode(child, `${blockKey}.li${itemIndex}.${childIndex}`, margins[childIndex] ?? EMPTY_SPACING, ctx, {
                        toolbars: options.toolbars,
                        sourceText: options.sourceText,
                        inListItem: true,
                      })}
                    </View>
                  ))}
                </View>
              </View>
            )
          })}
        </View>
      )
    }
    case 'blockquote': {
      const margins = markdownBlockMargins(children.map(markdownBlockKindOf), { inListItem: false })
      return (
        <View style={[spacingStyle, styles.quote, { borderLeftWidth: MARKDOWN_QUOTE_BORDER_PX, borderLeftColor: tokens.color.labelCaption, paddingLeft: MARKDOWN_QUOTE_PADDING_LEFT_PX }]}>
          {children.map((child, childIndex) => (
            <View key={`bq${childIndex}`}>
              {renderBlockNode(child, `${blockKey}.bq${childIndex}`, margins[childIndex] ?? EMPTY_SPACING, ctx, {
                toolbars: options.toolbars,
                sourceText: options.sourceText,
              })}
            </View>
          ))}
        </View>
      )
    }
    case 'thematicBreak':
      return <View style={[spacingStyle, { height: MARKDOWN_HR_HEIGHT_PX, backgroundColor: tokens.color.border }]} />
    case 'html':
      return (
        <RNText selectable style={[spacingStyle, { fontFamily: monoFontFamily, fontSize: tokens.type.body.fontSize, lineHeight: tokens.type.body.lineHeight, color: tokens.color.text }]}>
          {node.value ?? ''}
        </RNText>
      )
    default:
      return children.length > 0 ? (
        <RNText style={[spacingStyle, { fontSize: tokens.type.body.fontSize, lineHeight: tokens.type.body.lineHeight, color: tokens.color.text }]}>
          {renderInline(children, bodyScope, tokens, openLink, onCopy)}
        </RNText>
      ) : (
        <RNText selectable style={[spacingStyle, { color: tokens.color.text }]}>
          {node.value ?? ''}
        </RNText>
      )
  }
}

const MemoMarkdownBlock = memo(function MemoMarkdownBlock(props: {
  readonly node: RichNode
  readonly blockKey: string
  readonly spacing: MarkdownBlockSpacing
  readonly ctx: BlockRenderContext
  readonly toolbarState: CodeToolbarState
  readonly sourceText: string
}): ReactNode {
  return renderBlockNode(props.node, props.blockKey, props.spacing, props.ctx, {
    toolbarState: props.toolbarState,
    sourceText: props.sourceText,
  })
}, (prev, next) =>
  prev.node === next.node &&
  prev.blockKey === next.blockKey &&
  prev.spacing.marginTop === next.spacing.marginTop &&
  prev.spacing.marginBottom === next.spacing.marginBottom &&
  prev.ctx === next.ctx &&
  prev.toolbarState === next.toolbarState
)

const FrozenPrefixBlocks = memo(function FrozenPrefixBlocks(props: {
  readonly entries: readonly { readonly key: string; readonly node: RichNode; readonly spacing: MarkdownBlockSpacing }[]
  readonly ctx: BlockRenderContext
  readonly toolbars: Readonly<Record<string, CodeToolbarState>>
  readonly sourceText: string
}): ReactNode {
  return props.entries.map((entry) => (
    <MemoMarkdownBlock
      key={entry.key}
      node={entry.node}
      blockKey={entry.key}
      spacing={entry.spacing}
      ctx={props.ctx}
      toolbarState={props.toolbars[entry.key] ?? DEFAULT_CODE_TOOLBAR_STATE}
      sourceText={props.sourceText}
    />
  ))
}, (prev, next) =>
  prev.entries === next.entries &&
  prev.ctx === next.ctx &&
  prev.toolbars === next.toolbars
)

export const RichMessageBody = memo(function RichMessageBody(props: RichMessageBodyProps): ReactNode {
  const paced = useReplyPlayback(props)
  const [renderedText, setRenderedText] = useState(paced.text)
  const unmountedRef = useRef(false)
  const committerRef = useRef<ReturnType<typeof createMarkdownCommitter> | null>(null)
  if (committerRef.current === null) {
    committerRef.current = createMarkdownCommitter(
      paced.text,
      (next) => {
        if (!unmountedRef.current) setRenderedText((prev) => (prev === next ? prev : next))
      },
      (callback, delay) => {
        const timer = setTimeout(callback, delay)
        return () => clearTimeout(timer)
      },
      props.pacing === true ? ACTIVE_MARKDOWN_PARSE_WINDOW_MS : undefined,
    )
  }
  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
      committerRef.current?.dispose()
      committerRef.current = null
    }
  }, [])

  const wasTerminal = useRef(!paced.streaming)
  const liveCadence = useRef<{ metrics: ReturnType<typeof createStreamCadence>; length: number } | null>(null)
  useLayoutEffect(() => {
    paced.commit(renderedText)
  }, [renderedText, paced])
  useLayoutEffect(() => {
    if (props.streaming === true) {
      const live = liveCadence.current ??= { metrics: createStreamCadence(), length: 0 }
      live.metrics.record(renderedText.length - live.length, Math.max(0, props.text.length - renderedText.length))
      live.length = renderedText.length
    } else if (liveCadence.current !== null) {
      logStreamCadence('markdown-live-text', { ...liveCadence.current.metrics.snapshot(), finalSize: props.text.length })
      liveCadence.current = null
    }
  }, [renderedText, props.streaming, props.text.length])

  useLayoutEffect(() => {
    const terminal = !paced.streaming
    if (terminal) {
      committerRef.current?.settle(paced.text)
      setRenderedText((prev) => (prev === paced.text ? prev : paced.text))
    } else if (wasTerminal.current) {
      committerRef.current?.settle(paced.text)
      setRenderedText(paced.text)
    }
    wasTerminal.current = terminal
  }, [paced.text, paced.streaming])

  useEffect(() => {
    if (paced.streaming) committerRef.current?.update(paced.text, true)
  }, [paced.text, paced.streaming])

  return <CommittedRichMessageBody {...props} text={!paced.streaming ? paced.text : renderedText} streaming={paced.streaming} />
})

const CommittedRichMessageBody = memo(function CommittedRichMessageBody(props: RichMessageBodyProps): ReactNode {
  const tokens = useTokens()
  const { width: viewportWidth } = useWindowDimensions()
  const [toolbars, setToolbars] = useState<Readonly<Record<string, CodeToolbarState>>>({})
  const committedText = props.text
  const streaming = props.streaming === true

  const previousMarkdown = useRef<StreamingMarkdownSnapshot<RichNode> | null>(null)
  const previousPlanRef = useRef<{ readonly text: string; readonly plan: MarkdownRenderPlan } | null>(null)
  const plan = useMemo<MarkdownRenderPlan>(() => {
    const prevPlan = previousPlanRef.current
    const prevSnap = previousMarkdown.current
    if (streaming && prevPlan?.plan.mode === 'rich' && prevSnap !== null && committedText.startsWith(prevPlan.text)) {
      if (committedText.length > MARKDOWN_MAX_TOTAL_CHARS) {
        return { mode: 'plain', reason: 'too-long', size: committedText.length }
      }
      return planMarkdownRender(committedText.slice(prevSnap.tailOffset))
    }
    return planMarkdownRender(committedText)
  }, [committedText, streaming])

  const markdown = useMemo(() => plan.mode === 'plain' ? null : parseStreamingMarkdown(
    committedText,
    streaming,
    previousMarkdown.current,
    (source) => childrenOf(toMdAst(source, { sources: undefined, disableLink: false, skipPlanCheck: true }) as unknown as RichNode),
  ), [committedText, plan.mode, streaming])

  useLayoutEffect(() => {
    previousMarkdown.current = markdown
    previousPlanRef.current = { text: committedText, plan }
  }, [committedText, markdown, plan])

  const plainChunks = useMemo(() => (plan.mode === 'plain' ? chunkPlainText(committedText) : []), [committedText, plan.mode])

  const callbacksRef = useRef({ onCopy: props.onCopy, onDownloadCode: props.onDownloadCode, onOpenLink: props.onOpenLink })
  callbacksRef.current = { onCopy: props.onCopy, onDownloadCode: props.onDownloadCode, onOpenLink: props.onOpenLink }

  const onCopy = useCallback((payload: RichCopyPayload) => callbacksRef.current.onCopy(payload), [])
  const onDownloadCode = useCallback((payload: { readonly fileName: string; readonly text: string }) => callbacksRef.current.onDownloadCode(payload), [])
  const openLink = useCallback((rawUrl: string) => {
    if (!isOpenableLinkUrl(rawUrl)) return
    const url = rawUrl.trim()
    if (callbacksRef.current.onOpenLink !== undefined) {
      callbacksRef.current.onOpenLink(url)
      return
    }
    void openExternalUrl(url).catch(() => {
      record('warning', 'warn', 'ui: open link failed', { result: 'open-failed', host: hostOfUrl(url) })
      showNotice(w17Lane6Zh.linkOpenFailed)
    })
  }, [])
  const onToggleToolbar = useCallback((key: string, toggle: CodeToolbarKey) => {
    setToolbars((current) => ({
      ...current,
      [key]: toggleCodeToolbar(current[key] ?? DEFAULT_CODE_TOOLBAR_STATE, toggle),
    }))
  }, [])

  const blockCtx = useMemo<BlockRenderContext>(
    () => ({ tokens, viewportWidth, openLink, onCopy, onDownloadCode, onToggleToolbar }),
    [tokens, viewportWidth, openLink, onCopy, onDownloadCode, onToggleToolbar],
  )

  const blocks = markdown?.blocks ?? []
  const stableCount = streaming ? (markdown?.stableCount ?? 0) : 0
  const prefixCacheRef = useRef<{
    readonly stableCount: number
    readonly firstBlock: RichNode | undefined
    readonly entries: readonly { readonly key: string; readonly node: RichNode; readonly spacing: MarkdownBlockSpacing }[]
  }>({ stableCount: 0, firstBlock: undefined, entries: [] })

  const prefixEntries = useMemo(() => {
    if (stableCount === 0) {
      prefixCacheRef.current = { stableCount: 0, firstBlock: undefined, entries: [] }
      return prefixCacheRef.current.entries
    }
    const cache = prefixCacheRef.current
    if (cache.stableCount === stableCount && cache.firstBlock === blocks[0]) {
      return cache.entries
    }
    const existing = cache.firstBlock === blocks[0] && stableCount >= cache.stableCount ? cache.entries : []
    const prefixBlocks = blocks.slice(0, stableCount + 1)
    const computedMargins = markdownBlockMargins(prefixBlocks.map(markdownBlockKindOf))
    const entries = blocks.slice(0, stableCount).map((node, index) => {
      const prev = existing[index]
      const spacing = computedMargins[index] ?? EMPTY_SPACING
      if (prev && prev.node === node && prev.spacing.marginTop === spacing.marginTop && prev.spacing.marginBottom === spacing.marginBottom) {
        return prev
      }
      const offset = node.position?.start?.offset ?? index
      return { key: `p:${offset}`, node, spacing }
    })
    prefixCacheRef.current = { stableCount, firstBlock: blocks[0], entries }
    return entries
  }, [blocks, stableCount])

  const tailBlocks = stableCount === 0 ? blocks : blocks.slice(stableCount)
  const tailMargins = useMemo(() => {
    if (tailBlocks.length === 0) return []
    if (stableCount === 0) return markdownBlockMargins(blocks.map(markdownBlockKindOf))
    const windowBlocks = blocks.slice(stableCount - 1)
    return markdownBlockMargins(windowBlocks.map(markdownBlockKindOf)).slice(1)
  }, [blocks, stableCount, tailBlocks.length])

  if (plan.mode === 'plain') {
    return (
      <View style={styles.root}>
        <RNText selectable style={[styles.mutedNote, { color: tokens.color.textSecondary }]}>
          {w17Lane6Zh.markdownTooLongNotice}
        </RNText>
        {plainChunks.map((chunk, index) => (
          <RNText
            key={`p${index}`}
            selectable
            style={{ fontSize: tokens.type.body.fontSize, lineHeight: tokens.type.body.lineHeight, fontWeight: tokens.type.body.fontWeight, color: tokens.color.text }}
          >
            {chunk}
          </RNText>
        ))}
      </View>
    )
  }

  return (
    <View style={styles.root}>
      {prefixEntries.length > 0 ? <FrozenPrefixBlocks entries={prefixEntries} ctx={blockCtx} toolbars={toolbars} sourceText={committedText} /> : null}
      {tailBlocks.map((node, tailIndex) => {
        const offset = node.position?.start?.offset
        const key = streaming && offset !== undefined ? `t:${offset}` : `b${stableCount + tailIndex}`
        const isStreamingTailParagraph = streaming && tailIndex === tailBlocks.length - 1 && node.type === 'paragraph'
        return (
          <View key={key}>
            {renderBlockNode(node, key, tailMargins[tailIndex] ?? EMPTY_SPACING, blockCtx, {
              toolbars,
              sourceText: committedText,
              streamingLabel: isStreamingTailParagraph ? props.streamingLabel : undefined,
            })}
          </View>
        )
      })}
    </View>
  )
})

const styles = StyleSheet.create({
  root: { flexDirection: 'column' },
  italic: { fontStyle: 'italic' },
  center: { textAlign: 'center' },
  inlineCode: { overflow: 'hidden' },
  listRow: { flexDirection: 'row', alignItems: 'flex-start' },
  listMarker: { flexShrink: 0 },
  listBody: { flex: 1 },
  taskCheckbox: { marginLeft: -MARKDOWN_LIST_INDENT_PX, marginRight: MARKDOWN_LIST_MARKER_GAP_PX, marginTop: 7, borderWidth: 1 },
  quote: { flexDirection: 'column' },
  tableBlock: { flexDirection: 'column' },
  tableRow: { flexDirection: 'row', alignItems: 'flex-start' },
  tableCell: { flexDirection: 'column' },
  floatRow: { flexDirection: 'row', justifyContent: 'flex-end' },
  floatCopy: { alignItems: 'center', justifyContent: 'center' },
  mathBlock: { flexDirection: 'column', alignItems: 'center' },
  mathCopy: { position: 'absolute', top: 0, right: 0, zIndex: 1 },
  mathSource: { fontSize: metrics.type.caption.fontSize, lineHeight: 22 },
  mutedNote: { fontSize: metrics.type.micro.fontSize, lineHeight: 18 },
})
