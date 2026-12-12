import {
  channelKindOf,
  degradeUnavailable,
  gateAttachmentSend,
  isAttachmentParseError,
  removeBlockedAttachments,
  supportsDocumentAttachments,
  type ChannelKind,
  type DegradedAttachmentItem,
  type DraftAttachment,
  type GateResult,
  type ParserErrorCode,
} from '@jingluo/core/assets'
import { branchPointOf, type BranchSession } from '../../../../../src/features/sessions/index.js'
import { formatMessage, messages, translateUntrusted, type TranslationKey } from './chatI18n.js'
import type { Session } from '../../../../../src/services/chat/index.js'
import {
  computeCodeLines,
  guessExtensionByLanguage,
  numberVisualLines,
  type VisualLine,
} from '../../../../../src/services/markdown/codeLines.js'
import { collectMathBlocks, extractMathSource } from '../../../../../src/services/markdown/mathSource.js'
import { tableToGfm } from '../../../../../src/services/markdown/toGfm.js'

import { pickTokens } from '@jingluo/ui-native'

const metrics = pickTokens('light')

type W14_04Key = Extract<TranslationKey, `chat.${string}`>

const zh = (key: W14_04Key, params?: Readonly<Record<string, string | number>>): string =>
  formatMessage(messages.zh[key], params)

export const chatRichText = (
  key: W14_04Key,
  params?: Readonly<Record<string, string | number>>
): string => zh(key, params)

export const branchOriginOf = (session: BranchSession | null) => session?.branchOf

export const creativeBranchSourceLabel = (title: string | null) => title === null
  ? translateUntrusted('creativeBranchSourceUnavailable')
  : translateUntrusted('creativeBranchSource', { title: title || translateUntrusted('untitledChat') })

export const creativeBranchLabels = () => ({
  returnToSource: translateUntrusted('creativeBranchReturn'),
  name: translateUntrusted('creativeBranchName'),
  creationFailed: translateUntrusted('chatBranchFromHereFailed'),
})

export interface CodeToolbarState {
  readonly showLineNumbers: boolean
  readonly wrap: boolean
}

export const DEFAULT_CODE_TOOLBAR_STATE: CodeToolbarState = Object.freeze({
  showLineNumbers: false,
  wrap: true,
})

export type CodeToolbarKey = 'lineNumbers' | 'wrap'

export const toggleCodeToolbar = (state: CodeToolbarState, key: CodeToolbarKey): CodeToolbarState =>
  key === 'lineNumbers'
    ? { showLineNumbers: !state.showLineNumbers, wrap: state.wrap }
    : { showLineNumbers: state.showLineNumbers, wrap: !state.wrap }

export interface CodeBlockRenderLine {
  readonly no: number | null
  readonly text: string
}

export interface CodeBlockView {
  readonly languageLabel: string

  readonly language: string | null
  readonly toolbar: CodeToolbarState
  readonly lines: readonly CodeBlockRenderLine[]

  readonly lineCount: number

  readonly copyText: string

  readonly downloadFileName: string

  readonly gutterWidth: number
}

export interface CodeBlockViewInput {
  readonly source: string
  readonly language?: string | null

  readonly toolbar?: CodeToolbarState

  readonly visualLines?: readonly VisualLine[]
}

const normalizeLanguage = (language: string | null | undefined): string | null => {
  const first = (language ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? ''
  return first === '' ? null : first
}

const CODE_BLOCK_VIEW_CACHE_LIMIT = 96
const codeBlockViewCache = new Map<string, CodeBlockView>()
let hotCodeViewHit: {
  readonly source: string
  readonly rawLang: string | null | undefined
  readonly showLineNumbers: boolean
  readonly wrap: boolean
  readonly result: CodeBlockView
} | null = null

export const codeBlockView = (input: CodeBlockViewInput): CodeBlockView => {
  const toolbar = input.toolbar ?? DEFAULT_CODE_TOOLBAR_STATE
  const canCache = input.visualLines === undefined
  if (
    canCache &&
    hotCodeViewHit !== null &&
    hotCodeViewHit.source === input.source &&
    hotCodeViewHit.rawLang === input.language &&
    hotCodeViewHit.showLineNumbers === toolbar.showLineNumbers &&
    hotCodeViewHit.wrap === toolbar.wrap
  ) {
    return hotCodeViewHit.result
  }
  const language = normalizeLanguage(input.language)
  const cacheKey = canCache
    ? `${language ?? ''}\0${toolbar.showLineNumbers ? 1 : 0}\0${toolbar.wrap ? 1 : 0}\0${input.source}`
    : ''
  if (canCache) {
    const hit = codeBlockViewCache.get(cacheKey)
    if (hit !== undefined) {
      hotCodeViewHit = {
        source: input.source,
        rawLang: input.language,
        showLineNumbers: toolbar.showLineNumbers,
        wrap: toolbar.wrap,
        result: hit,
      }
      return hit
    }
  }
  const { lines: sourceLines, lineCount } = computeCodeLines(input.source)
  const visuals = toolbar.wrap ? input.visualLines : undefined

  let lines: readonly CodeBlockRenderLine[]
  if (!toolbar.showLineNumbers) {
    const texts = visuals === undefined ? sourceLines.map((line) => line.text) : visuals.map((visual) => visual.text)
    lines = texts.map((text) => ({ no: null, text }))
  } else if (visuals !== undefined && visuals.length > 0) {
    lines = numberVisualLines(visuals).map((line) => ({ no: line.no, text: line.text }))
  } else {
    lines = sourceLines.map((line) => ({ no: line.no, text: line.text }))
  }

  const result: CodeBlockView = Object.freeze({
    languageLabel: language === null ? zh('chat.code.toolbar.plainText') : language,
    language,
    toolbar,
    lines,
    lineCount,
    // 复制给的是源码原文 —— 带行号的渲染文本粘到编辑器里无法编译，那是最烦人的一种「复制」
    copyText: input.source,
    downloadFileName: `${zh('chat.code.toolbar.downloadName')}${guessExtensionByLanguage(language)}`,
    gutterWidth: toolbar.showLineNumbers ? String(lineCount).length : 0,
  })
  if (canCache) {
    codeBlockViewCache.set(cacheKey, result)
    if (codeBlockViewCache.size > CODE_BLOCK_VIEW_CACHE_LIMIT) {
      const oldest = codeBlockViewCache.keys().next().value
      if (oldest !== undefined) codeBlockViewCache.delete(oldest)
    }
    hotCodeViewHit = {
      source: input.source,
      rawLang: input.language,
      showLineNumbers: toolbar.showLineNumbers,
      wrap: toolbar.wrap,
      result,
    }
  }
  return result
}

export interface MathCopyTarget {
  readonly index: number
  readonly kind: 'inline' | 'block'
  readonly copyText: string
  readonly closed: boolean
  readonly copyable: boolean
}

export const mathCopyTargets = (ast: unknown, source?: string): readonly MathCopyTarget[] =>
  collectMathBlocks(ast, source).map((item) => ({
    index: item.index,
    kind: item.kind,
    copyText: item.source,
    closed: item.closed,
    copyable: item.closed,
  }))

export const inlineMathCopyText = (node: unknown): string | null => extractMathSource(node)

export type MathPresentation =
  | {
      readonly mode: 'math'
      readonly kind: 'inline' | 'block'

      readonly copyText: string
    }
  | {
      readonly mode: 'plain-text'

      readonly text: string
      readonly reason: 'unclosed' | 'not-math'

      readonly notice: string | null
    }

export interface MathPresentationInput {
  readonly node: unknown

  readonly source?: string

  readonly raw?: string
}

export const mathPresentationOf = (input: MathPresentationInput): MathPresentation => {
  const [item] = collectMathBlocks(input.node, input.source)
  if (item === undefined) {
    return { mode: 'plain-text', text: input.raw ?? '', reason: 'not-math', notice: null }
  }
  if (item.closed) {
    return { mode: 'math', kind: item.kind, copyText: item.source }
  }
  const delimited = item.kind === 'block' ? `$$${item.source}$$` : `$${item.source}$`
  return {
    mode: 'plain-text',
    text: input.raw ?? delimited,
    reason: 'unclosed',
    notice: zh('chat.math.unclosed'),
  }
}

export interface TableCopyPlan {
  readonly gfm: string
  readonly copyable: boolean

  readonly preview: readonly (readonly string[])[]
  readonly rows: number
  readonly columns: number
  readonly emptyNotice: string | null
}

type UnknownRecord = Readonly<Record<string, unknown>>

const asRecord = (value: unknown): UnknownRecord | null =>
  typeof value === 'object' && value !== null ? (value as UnknownRecord) : null

const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])

const inlineTextOf = (node: unknown): string => {
  const record = asRecord(node)
  if (record === null) {
    return typeof node === 'string' ? node : ''
  }
  const value = typeof record.value === 'string' ? record.value : ''
  switch (record.type) {
    case 'inlineMath':
      return `$${value}$`
    case 'math':
    case 'mathBlock':
      return `$$${value}$$`
    case 'break':
      return '\n'
    default:
      break
  }
  const children = asArray(record.children)
  return children.length > 0 ? children.map(inlineTextOf).join('') : value
}

const tableRows = (record: UnknownRecord): readonly unknown[] => {
  const children = asArray(record.children)
  if (children.length > 0) {
    return children
  }
  const head = record.head === null || record.head === undefined ? [] : [record.head]
  return [...head, ...asArray(record.rows)]
}

const rowCells = (row: unknown): readonly unknown[] => {
  const record = asRecord(row)
  if (record === null) {
    return []
  }
  const children = asArray(record.children)
  return children.length > 0 ? children : asArray(record.cells)
}

const tableCopyPlanCache = new WeakMap<object, TableCopyPlan>()

export const tableCopyPlan = (node: unknown): TableCopyPlan => {
  if (typeof node === 'object' && node !== null) {
    const cached = tableCopyPlanCache.get(node)
    if (cached !== undefined) return cached
  }
  const gfm = tableToGfm(node)
  const record = asRecord(node)
  const rows = record === null ? [] : tableRows(record).map(rowCells)
  const columns = Math.max(0, ...rows.map((cells) => cells.length))
  const preview = rows.map((cells) =>
    Array.from({ length: columns }, (_, index) => inlineTextOf(cells[index]))
  )
  const result: TableCopyPlan = Object.freeze({
    gfm,
    copyable: gfm !== '',
    preview,
    rows: rows.length,
    columns,
    emptyNotice: gfm === '' ? zh('chat.table.empty') : null,
  })
  if (typeof node === 'object' && node !== null) {
    tableCopyPlanCache.set(node, result)
  }
  return result
}

export type AttachmentPhase = 'parsing' | 'parsed' | 'partial' | 'failed'

export type AttachmentFailureCategory = ParserErrorCode

const ATTACHMENT_ERROR_KEYS: Readonly<Record<AttachmentFailureCategory, W14_04Key>> = {
  encrypted: 'chat.attachment.error.encrypted',
  corrupt: 'chat.attachment.error.corrupt',
  unsupported: 'chat.attachment.error.unsupported',
  'too-large': 'chat.attachment.error.tooLarge',
  'no-capability': 'chat.attachment.error.noCapability',
}

export interface AttachmentFailure {
  readonly category: AttachmentFailureCategory
  readonly messageKey: W14_04Key
  readonly message: string
}

const limitLabelOf = (detail: Readonly<Record<string, string | number>> | undefined): string => {
  const maxBytes = detail?.maxBytes
  if (typeof maxBytes === 'number' && maxBytes > 0) {
    const mb = maxBytes / (1024 * 1024)
    return `${Number.isInteger(mb) ? mb : mb.toFixed(1)}MB`
  }
  const maxChars = detail?.maxChars
  if (typeof maxChars === 'number' && maxChars > 0) {
    return `${maxChars} 字符`
  }
  return '上限值未知'
}

export const attachmentFailureOf = (error: unknown): AttachmentFailure | null => {
  if (!isAttachmentParseError(error)) {
    return null
  }
  const category = error.code
  const messageKey = ATTACHMENT_ERROR_KEYS[category]
  const params =
    category === 'too-large' ? { limit: limitLabelOf(error.detail) } : undefined
  return { category, messageKey, message: zh(messageKey, params) }
}

export interface AttachmentView {
  readonly name: string
  readonly phase: AttachmentPhase

  readonly label: string
  readonly tone: 'muted' | 'ok' | 'warn' | 'danger'
  readonly category: AttachmentFailureCategory | null
  readonly messageKey: W14_04Key
}

export interface AttachmentViewInput {
  readonly name: string
  readonly phase: AttachmentPhase

  readonly chars?: number

  readonly kind?: 'document' | 'image'

  readonly error?: unknown
  readonly errorCode?: 'empty-text' | 'budget-exhausted'
}

export const attachmentView = (input: AttachmentViewInput): AttachmentView => {
  if (input.phase === 'parsing') {
    // 图片这一档不是「解析」而是「上传」：文案必须说实话，用户才知道在等网络
    if (input.kind === 'image') {
      return {
        name: input.name,
        phase: 'parsing',
        label: zh('chat.attachment.imageUploading'),
        tone: 'muted',
        category: null,
        messageKey: 'chat.attachment.imageUploading',
      }
    }
    return {
      name: input.name,
      phase: 'parsing',
      label: zh('chat.attachment.parsing'),
      tone: 'muted',
      category: null,
      messageKey: 'chat.attachment.parsing',
    }
  }
  if (input.phase === 'partial') {
    return {
      name: input.name,
      phase: 'partial',
      label: zh('chat.attachment.truncatedCard', { chars: input.chars ?? 0 }),
      tone: 'warn',
      category: null,
      messageKey: 'chat.attachment.truncatedCard',
    }
  }
  if (input.phase === 'parsed') {
    // 图片不走「已解析 0 字」：它本来就没有正文，那行字只会让人以为解析出了问题
    if (input.kind === 'image') {
      return {
        name: input.name,
        phase: 'parsed',
        label: zh('chat.attachment.imageReady'),
        tone: 'ok',
        category: null,
        messageKey: 'chat.attachment.imageReady',
      }
    }
    return {
      name: input.name,
      phase: 'parsed',
      label: zh('chat.attachment.parsed', { chars: input.chars ?? 0 }),
      tone: 'ok',
      category: null,
      messageKey: 'chat.attachment.parsed',
    }
  }
  if (input.errorCode === 'empty-text') {
    return {
      name: input.name,
      phase: 'failed',
      label: zh('chat.attachment.error.emptyText'),
      tone: 'danger',
      category: null,
      messageKey: 'chat.attachment.error.emptyText',
    }
  }
  if (input.errorCode === 'budget-exhausted') {
    return {
      name: input.name,
      phase: 'failed',
      label: zh('chat.attachment.error.budgetExhausted'),
      tone: 'danger',
      category: null,
      messageKey: 'chat.attachment.error.budgetExhausted',
    }
  }
  const failure = attachmentFailureOf(input.error)
  if (failure === null) {
    return {
      name: input.name,
      phase: 'failed',
      label: zh('chat.attachment.error.unreadable'),
      tone: 'danger',
      category: null,
      messageKey: 'chat.attachment.error.unreadable',
    }
  }
  return {
    name: input.name,
    phase: 'failed',
    label: failure.message,
    tone: 'danger',
    category: failure.category,
    messageKey: failure.messageKey,
  }
}

export interface ComposerAttachmentView {
  readonly channel: ChannelKind

  readonly showAttachButton: boolean
  readonly sendBlocked: boolean
  readonly blockedCode: string | null
  readonly blockedMessage: string | null

  readonly showRemoveAndSend: boolean
  readonly removeAndSendLabel: string
  readonly removableIds: readonly string[]

  readonly degradedIds: readonly string[]

  readonly gate: GateResult
}

export interface ComposerAttachmentInput {
  readonly providerKind: string
  readonly drafts: readonly DraftAttachment[]
}

export const normalizeProviderKind = (providerKind: string): string => {
  switch (providerKind.trim().toLowerCase()) {
    case 'deepseek-official':
      return 'official'
    case 'thirdparty':
      return 'third-party'
    case 'builtin':
      return 'internal'
    default:
      return providerKind
  }
}

export const composerAttachmentView = (input: ComposerAttachmentInput): ComposerAttachmentView => {
  const normalizedKind = normalizeProviderKind(input.providerKind)
  const gate = gateAttachmentSend({ providerKind: normalizedKind, drafts: input.drafts })
  const channel = channelKindOf(normalizedKind)
  const first = gate.blocked[0]
  const blockedMessage =
    first === undefined
      ? null
      : first.code === 'official-no-document-attachment'
        ? zh('chat.attachment.blocked.official')
        : zh('chat.attachment.blocked.unknown')
  return {
    channel,
    showAttachButton: supportsDocumentAttachments(channel),
    sendBlocked: !gate.allowed,
    blockedCode: first?.code ?? null,
    blockedMessage,
    showRemoveAndSend: gate.recovery === 'remove' && gate.removableIds.length > 0,
    removeAndSendLabel: zh('chat.attachment.removeAndSend'),
    removableIds: gate.removableIds,
    degradedIds: gate.degraded.flatMap((reason) => [...reason.attachmentIds]),
    gate,
  }
}

export const removeAndSendDrafts = (
  drafts: readonly DraftAttachment[],
  view: ComposerAttachmentView
): readonly DraftAttachment[] => removeBlockedAttachments(drafts, view.gate)

export interface MessageAttachmentView {
  readonly text: string
  readonly attachments: readonly DegradedAttachmentItem[]
  readonly unavailableIds: readonly string[]
  readonly degraded: boolean

  readonly notice: string | null
}

export interface MessageAttachmentInput {
  readonly text?: string
  readonly attachments: readonly {
    readonly attachmentId: string
    readonly name: string
    readonly readable?: boolean
  }[]

  readonly availableIds: readonly string[]
}

export const messageAttachmentView = (input: MessageAttachmentInput): MessageAttachmentView => {
  const view = degradeUnavailable({
    attachments: input.attachments,
    availableIds: input.availableIds,
    text: input.text,
  })
  return {
    text: view.text,
    attachments: view.attachments,
    unavailableIds: view.unavailableIds,
    degraded: view.degraded,
    notice: view.degraded ? zh('chat.attachment.degradedNotice', { count: view.unavailableIds.length }) : null,
  }
}

export interface BranchConfirmView {
  readonly found: boolean
  readonly kept: number
  readonly dropped: number
  readonly total: number
  readonly actionLabel: string
  readonly title: string
  readonly confirmLabel: string
  readonly cancelLabel: string

  readonly droppedMessage: string
  readonly keptMessage: string

  readonly message: string
  readonly confirmable: boolean
}

export const branchConfirmView = (source: Session, atMessageId?: string): BranchConfirmView => {
  const point = branchPointOf(source, atMessageId)
  const actionLabel = zh('chat.branch.fromHere')
  const title = zh('chat.branch.title')
  const confirmLabel = zh('chat.branch.confirm')
  const cancelLabel = zh('chat.branch.cancel')
  if (!point.found) {
    return {
      found: false,
      kept: 0,
      dropped: 0,
      total: point.total,
      actionLabel,
      title,
      confirmLabel,
      cancelLabel,
      droppedMessage: zh('chat.branch.noneDropped'),
      keptMessage: zh('chat.branch.kept', { kept: 0 }),
      message: zh('chat.branch.notFound'),
      confirmable: false,
    }
  }
  const keptMessage = zh('chat.branch.kept', { kept: point.kept })
  const droppedMessage =
    point.dropped === 0
      ? zh('chat.branch.noneDropped')
      : zh('chat.branch.dropped', { dropped: point.dropped })
  return {
    found: true,
    kept: point.kept,
    dropped: point.dropped,
    total: point.total,
    actionLabel,
    title,
    confirmLabel,
    cancelLabel,
    droppedMessage,
    keptMessage,
    message: `${keptMessage}；${droppedMessage}`,
    confirmable: true,
  }
}

export type MarkdownBlockKind =
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'paragraph'
  | 'list'
  | 'blockquote'
  | 'code'
  | 'table'
  | 'math'
  | 'hr'
  | 'other'

export interface MarkdownBlockSpacing {
  readonly marginTop: number
  readonly marginBottom: number
}

export const markdownBlockKindOf = (node: unknown): MarkdownBlockKind => {
  const record = asRecord(node)
  if (record === null) {
    return 'other'
  }
  switch (record.type) {
    case 'heading': {
      const depth = typeof record.depth === 'number' ? record.depth : 1
      const clamped = Math.min(6, Math.max(1, Math.trunc(depth)))
      return `h${clamped}` as MarkdownBlockKind
    }
    case 'paragraph':
      return 'paragraph'
    case 'list':
      return 'list'
    case 'blockquote':
      return 'blockquote'
    case 'code':
      return 'code'
    case 'table':
      return 'table'
    case 'math':
    case 'mathBlock':
      return 'math'
    case 'thematicBreak':
      return 'hr'
    default:
      return 'other'
  }
}

export type MarkdownHeadingTypeName = 'h1' | 'h2' | 'h3' | 'h4' | 'bodyStrong'

export const markdownHeadingTypeName = (depth: number): MarkdownHeadingTypeName => {
  switch (depth) {
    case 1:
      return 'h1'
    case 2:
      return 'h2'
    case 3:
      return 'h3'
    case 4:
      return 'h4'
    default:
      // `markdown.css:27-30` h5/h6 是 `font: var(--dsw-font-markdown-base-strong)`
      return 'bodyStrong'
  }
}

export const MARKDOWN_BULLET_MARKER = '•'

export const MARKDOWN_LIST_INDENT_PX = 18

export const MARKDOWN_LIST_MARKER_GAP_PX = 6

export const MARKDOWN_LIST_ITEM_SPACING_PX = 6

export const MARKDOWN_LIST_ITEM_PARAGRAPH_PX = 8

export const MARKDOWN_NESTED_LIST_TOP_PX = 4

export const MARKDOWN_TASK_CHECKBOX_PX = 14
export const MARKDOWN_TASK_CHECKBOX_RADIUS_PX = 3

export const MARKDOWN_INLINE_CODE_PADDING_PX = 5

export const MARKDOWN_TABLE_CODE_FONT_PX = 13

export const MARKDOWN_TABLE_CELL_PADDING_VERTICAL_PX = 10
export const MARKDOWN_TABLE_CELL_PADDING_HORIZONTAL_PX = 16

export const MARKDOWN_TABLE_CELL_MIN_WIDTH_PX = 100
export const MARKDOWN_TABLE_CELL_MAX_WIDTH_PX = 320
export const MARKDOWN_TABLE_CELL_MAX_WIDTH_RATIO = 0.3

export const MARKDOWN_QUOTE_BORDER_PX = 2
export const MARKDOWN_QUOTE_PADDING_LEFT_PX = 14

export const MARKDOWN_HR_HEIGHT_PX = 1
export const MARKDOWN_HR_MARGIN_PX = 32

export const MARKDOWN_FLOAT_COPY_SIZE_PX = 24
export const MARKDOWN_FLOAT_COPY_PADDING_PX = 4
export const MARKDOWN_FLOAT_COPY_ICON_PX = 14

export const MARKDOWN_MATH_BLOCK_PADDING_PX = 4

const BLOCK_SPACING: Readonly<Record<MarkdownBlockKind, MarkdownBlockSpacing>> = Object.freeze({
  // `markdown.css:42-48` `h1, h2, h3 { margin: 32px 0 16px 0 }`
  h1: Object.freeze({ marginTop: metrics.space.xxl, marginBottom: metrics.space.lg }),
  h2: Object.freeze({ marginTop: metrics.space.xxl, marginBottom: metrics.space.lg }),
  h3: Object.freeze({ marginTop: metrics.space.xxl, marginBottom: metrics.space.lg }),
  // `markdown.css:49-56` `h4, h5, h6, .ds-markdown-paragraph { margin: 16px 0 }`
  h4: Object.freeze({ marginTop: metrics.space.lg, marginBottom: metrics.space.lg }),
  h5: Object.freeze({ marginTop: metrics.space.lg, marginBottom: metrics.space.lg }),
  h6: Object.freeze({ marginTop: metrics.space.lg, marginBottom: metrics.space.lg }),
  paragraph: Object.freeze({ marginTop: metrics.space.lg, marginBottom: metrics.space.lg }),
  // `markdown.css:123-127` `ul, ol { margin: 16px 0 }`
  list: Object.freeze({ marginTop: metrics.space.lg, marginBottom: metrics.space.lg }),
  // `markdown.css:166-170` `blockquote { margin: 16px 0 0 }` —— 只有上间距
  blockquote: Object.freeze({ marginTop: metrics.space.lg, marginBottom: 0 }),
  // `markdown.css:328-330` `.ds-markdown .md-code-block { margin: 16px 0 }`
  code: Object.freeze({ marginTop: metrics.space.lg, marginBottom: metrics.space.lg }),
  // `markdown.css:251-253` `.ds-markdown > * .ds-markdown-math { margin: 16px 0 }`
  math: Object.freeze({ marginTop: metrics.space.lg, marginBottom: metrics.space.lg }),

  table: Object.freeze({ marginTop: 0, marginBottom: 0 }),
  // `markdown.css:158-164` `hr { margin: 32px 0 }`
  hr: Object.freeze({ marginTop: MARKDOWN_HR_MARGIN_PX, marginBottom: MARKDOWN_HR_MARGIN_PX }),
  other: Object.freeze({ marginTop: 0, marginBottom: 0 }),
})

const isSmallHeading = (kind: MarkdownBlockKind | null): boolean =>
  kind === 'h4' || kind === 'h5' || kind === 'h6'

export interface MarkdownBlockSpacingOptions {
  readonly isFirst?: boolean
  readonly isLast?: boolean
  readonly prevKind?: MarkdownBlockKind | null
  readonly nextKind?: MarkdownBlockKind | null

  readonly inListItem?: boolean

  readonly isNestedList?: boolean
}

export const markdownBlockSpacing = (
  kind: MarkdownBlockKind,
  options: MarkdownBlockSpacingOptions = {}
): MarkdownBlockSpacing => {
  const base = BLOCK_SPACING[kind]
  let marginTop = base.marginTop
  let marginBottom = base.marginBottom

  if (options.inListItem === true && kind === 'paragraph') {
    // `markdown.css:263-265` li > .ds-markdown-paragraph { margin: 8px 0 }
    marginTop = MARKDOWN_LIST_ITEM_PARAGRAPH_PX
    marginBottom = MARKDOWN_LIST_ITEM_PARAGRAPH_PX
  }
  if (options.isNestedList === true) {
    // `markdown.css:118-121` li > ul / li > ol { margin-top: 4px }：只压下上间距，下间距仍是 16
    marginTop = MARKDOWN_NESTED_LIST_TOP_PX
  }
  if (isSmallHeading(kind) && options.nextKind === 'list') {
    // `markdown.css:58-81` h4-h6 紧跟列表：标题下间距 8、列表上间距 8（补状态类的那半边）
    marginBottom = 8
  }
  if (kind === 'list' && isSmallHeading(options.prevKind ?? null)) {
    marginTop = 8
  }
  if (kind === 'code' && options.isLast !== true) {
    // `markdown.css:343-345` `.md-code-block:not(:last-child) { margin-bottom: 11px }`
    marginBottom = 11
  }
  if (options.isFirst === true) {
    // `markdown.css:283-285` `> *:first-child { margin-top: 0 !important }`；
    // 列表项里同口径（`markdown.css:267-269` `li > *:first-child`）
    marginTop = 0
  }
  if (options.isLast === true) {
    // `markdown.css:287-289` `> *:last-child { margin-bottom: 0 !important }`。
    // 唯一例外：`markdown.css:271-273` `li > *:last-child:not(.md-code-block)` ——
    // 列表项里以代码块收尾时，代码块的下间距保留。
    const keepsBottom = options.inListItem === true && kind === 'code'
    if (!keepsBottom) {
      marginBottom = 0
    }
  }
  return Object.freeze({ marginTop, marginBottom })
}

export const markdownBlockMargins = (
  kinds: readonly MarkdownBlockKind[],
  options: { readonly inListItem?: boolean } = {}
): readonly MarkdownBlockSpacing[] => {
  const spacings = kinds.map((kind, index) =>
    markdownBlockSpacing(kind, {
      isFirst: index === 0,
      isLast: index === kinds.length - 1,
      prevKind: index === 0 ? null : kinds[index - 1],
      nextKind: index === kinds.length - 1 ? null : kinds[index + 1],
      inListItem: options.inListItem === true,
      // `markdown.css:118-121` `li > ul, li > ol { margin-top: 4px }`：列表项里的列表就是嵌套列表
      isNestedList: options.inListItem === true && kind === 'list',
    })
  )
  const lastIndex = spacings.length - 1
  return spacings.map((spacing, index) => {
    // 折叠后的下边距只剩「最后一块」那一个（其余都并进下一块的上边距里了）
    const marginBottom = index === lastIndex ? spacing.marginBottom : 0
    if (index === 0) {
      return Object.freeze({ marginTop: spacing.marginTop, marginBottom })
    }
    const previous = spacings[index - 1]
    return Object.freeze({
      marginTop: Math.max(previous.marginBottom, spacing.marginTop),
      marginBottom,
    })
  })
}

export const markdownListMarkerOf = (input: {
  readonly ordered: boolean
  readonly start: number
  readonly index: number
}): string => {
  if (!input.ordered) {
    return MARKDOWN_BULLET_MARKER
  }
  const start = Number.isFinite(input.start) ? Math.trunc(input.start) : 1
  return `${start + input.index}.`
}

export const markdownListStart = (node: unknown): number => {
  const record = asRecord(node)
  const start = record?.start
  return typeof start === 'number' && Number.isFinite(start) ? Math.trunc(start) : 1
}

export const markdownTableCellWidth = (
  viewportWidth: number
): { readonly minWidth: number; readonly maxWidth: number } => {
  const ratioLimit = Number.isFinite(viewportWidth)
    ? viewportWidth * MARKDOWN_TABLE_CELL_MAX_WIDTH_RATIO
    : MARKDOWN_TABLE_CELL_MAX_WIDTH_PX
  return Object.freeze({
    minWidth: MARKDOWN_TABLE_CELL_MIN_WIDTH_PX,
    maxWidth: Math.min(ratioLimit, MARKDOWN_TABLE_CELL_MAX_WIDTH_PX),
  })
}
