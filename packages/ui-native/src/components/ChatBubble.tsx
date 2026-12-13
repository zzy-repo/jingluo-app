/**
 * 消息气泡（**旧版视觉**，WP-E）：用户消息浅蓝气泡靠右，助手消息是**裸文本**（无底色/圆角/内边距）。
 *
 * 与 `chat/MessageBubble.tsx` 的分工：那个组件是「流式提交 / 增量渲染」的性能契约实现
 * （`CommittedText` + `StreamTail` 两层 memo），外观是工程版的深蓝实心 + 白字；本组件保留
 * **同一套 props 面与 testID 契约**，只把外观换成旧版 Capacitor 版的样子。
 *
 * 本轮（MODULE-3）复刻真源：`src/components/messages/UserMessage.module.css`（181 行）
 * + `src/components/messages/UserMessage.tsx`。本文件承载旧版 DOM 的这三块：
 *   · `.container`（`UserMessage.module.css:1-14`）：纵向列、`align-items: flex-end`、
 *     `padding-bottom: 16px`、首条 `.isFirst { padding-top: 34px }`；
 *   · `.bubble`（`:33-47`）+ 窄屏覆盖（`:49-53`）：`padding: 10px 16px`、`border-radius: 22px`、
 *     `max-width: calc(100% - 88px)`（窄屏 `<440` 时 `calc(100% - 68px)`）、
 *     `background-color: var(--dsw-specific-bubble)`、`color: var(--dsw-alias-label-primary)`、
 *     `line-height: calc(var(--ds-reading-line-bubble) * var(--ds-reading-line-scale))`、
 *     `white-space: pre-wrap` / `word-break: break-word`；
 *   · `.editor` / `.textarea` / `.editorActions`（`:79-115`）：就地编辑态的整块外观。
 * `.bottom` / `.actions`（`:55-80`）由调用方 `ChatWorkbench` 渲染（它持有分支切换器与文案），
 * 属性在本文件导出给调用方的注释里逐条对表。
 *
 * L3 消息附件（本轮接线）：`.files`（`UserMessage.module.css:16-24`）、`.filesWithDocuments`
 * （`:25-31`）、`.unavailable`（`UserMessage.module.css:119-131`）、`.attachmentDetails`
 * （`:133-152`），加上图片缩略图与文档卡片两块最小组件：
 *   · 图片缩略图 = `MessageFile.module.css` `.image`（`width/height: min(120px, 27vw)`、
 *     `border-radius: 16px`、`border: 1px solid --dsw-alias-border-l2`、底
 *     `--dsw-alias-markdown-placeholder`），与文档混排时按 `.filesWithDocuments` 收成 64px；
 *   · 文档卡片 = `FileCard.module.css` `.card`（240×min64、`border-radius: 16px`、
 *     `padding: 0 12px 0 14px`、底 `--dsw-alias-bg-base`）+ `.icon` / `.content` /
 *     `.caption` / `.subCaption`。
 * 视觉与结构在这里，**数据**由调用方从 `MessageItemView.files` 传下来（`props.files`）。
 * 原件的本地地址（旧版 `useFileUrl` 读 IndexedDB 建 objectURL）在 RN 侧没有读取端口，
 * 所以没有 `uri` 时按旧版「原件还没加载出来」那一态渲染占位块，不编一张假图（见 gaps）。
 *
 * 为什么仍然拆两层 memo：`streamTail` 每次 chunk 都会变，正文 `text` 只在 flush 窗口才变。
 * 两者放在同一个 `Text` 里但不拆组件的话，一条 8k 字的消息每 30ms 会重排整段文本 ——
 * 那是中低端机上肉眼可见的掉帧（chat/MessageBubble.tsx 头部有完整推导，这里不再重复）。
 */
import { memo, useEffect, useRef, useState, type ReactElement } from 'react'
import { watchImagePreview, type ImagePreview, type ResolveImagePreview } from './messageImagePreviewLifecycle.js'
import {
  ActivityIndicator,
  Image,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
  type ViewStyle,
} from 'react-native'

import { Button } from './Button.js'
import { GlassSurface } from './GlassSurface.js'
import { ImagePreview as ImagePreviewOverlay } from './ImagePreview.js'
import { IconCloseOutline16, IconDocumentOutline16, IconPhotoErrorFill20 } from '../icons/index.js'
import { StreamCursor } from '../chat/StreamCursor.js'
import { itemTestId, testId, TEST_IDS } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'
import { useUiTheme } from '../theme/useTokens.js'
import type { Tokens } from '../theme/tokens.js'

import { pickTokens } from '../theme/tokens.js'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

export type ChatBubbleRole = 'user' | 'assistant'
export type ChatBubbleStatus = 'pending' | 'streaming' | 'done' | 'stopped' | 'error'

/** 就地编辑框的三条文案（旧版 `UserMessage.tsx:219` / `:242` / `:245` 的 `t()` 调用） */
export interface ChatBubbleEditLabels {
  /** 编辑框无障碍名：旧版 `aria-label={t('editMessage')}`（`UserMessage.tsx:219`） */
  readonly edit: string
  /** 取消按钮：旧版 `t('cancel')`（`UserMessage.tsx:242`） */
  readonly cancel: string
  /** 发送按钮：旧版 `t('send')`（`UserMessage.tsx:245`） */
  readonly send: string
}

/**
 * 就地编辑态（旧版 `UserMessage.tsx:216-247` 的 `editing` 分支）。
 *
 * 为什么是**受控** props 而不是本组件内部 `useReducer`：旧版那是这条消息自己的
 * `useState`（`UserMessage.tsx:77-78`），而 RN 侧的「哪条消息正在编辑」必须由持有消息列表的
 * 那一层决定（旧版还要靠 `onEditingChange` 让虚拟列表保留这条消息，`UserMessage.tsx:120-128`）。
 * 把状态摁进气泡里会让「同一时刻只能编辑一条」没法表达，所以这里只搬外观与事件出口。
 *
 * 接线（L4）：「哪条正在编辑 + 草稿」由 `ChatScreenCore`（`chatScreenCore.ts` 的
 * `editingMessageId` / `beginEdit` / `cancelEdit` / `commitEdit`）持有，经 `WorkbenchView.editing`
 * 传到 `ChatWorkbench`，再由它**逐项透传**成本 props —— 调用方仍然零 `useState`。
 */
export interface ChatBubbleEditing {
  /** 当前被编辑的消息 ID（用于虚拟列表 cell 原地复用时重置本地草稿） */
  readonly messageId?: string
  /** 编辑中的草稿（旧版 `draft`，`UserMessage.tsx:78`） */
  readonly draft: string
  /** 行内输入草稿同步回调（供宿主以零重渲染 ref 暂存，防止虚拟列表滑出回收丢失已敲文本） */
  readonly onDraftChange?: (text: string) => void
  /** 能否发送：旧版 `canSend = !busy && (draft.trim() !== '' || files.length > 0)`（`UserMessage.tsx:117`） */
  readonly canSend: boolean
  /** 忙碌（旧版 `disabled={busy}`，`UserMessage.tsx:224`） */
  readonly disabled?: boolean
  readonly labels: ChatBubbleEditLabels
  /** 提交**编辑器自己那份**文本；父层不必再去 ViewModel 读可能已经过期的草稿 */
  readonly onSubmit: (text: string) => void
  readonly onCancel: () => void
  /** 内联编辑框获焦时通知外层容器，确保其保持在软键盘上方可视区内 */
  readonly onEditorFocus?: () => void
  /** 内联编辑框因换行或初次挂载发生高度变化时通知外层容器 */
  readonly onEditorSizeChange?: () => void
}

/**
 * 消息附件在界面上的最小形状（L3）。
 *
 * 为什么不是领域实体：旧版 `FileAttachment`（`src/services/chat/types.ts:20-29`）只有
 * `{ id, serverId, name, size, isImage, mimeType }`，**没有**上传/补传状态与本地地址 ——
 * 那两样在旧版是运行期从 IndexedDB 与 uploads store 里现查的。RN 侧把「要显示什么」
 * 收进这一个结构，由调用方（`chatScreenModel.toMessageFiles()`）从领域实体映射：
 *   · `kind` = 旧版的 `isImage`（图片 / 文档两档，对应 `UserMessage.tsx:90-91` 的拆分）；
 *   · `state` / `failureReason` = 补传三态（旧版 `useUploadState`，`MessageFile.tsx:39-48`）；
 *   · `uri` = 旧版 `useFileUrl` 的 objectURL（RN 侧由装配层给，没有就是占位，不编假图）。
 *
 * 字段与 `apps/mobile` 的 `MessageFileView` **结构相同**，屏幕层直接透传，不做转换。
 */
export interface ChatBubbleFile {
  readonly id: string
  readonly name: string
  /** 原文字节数（旧版 `FileAttachment.size`）；不给就不显示大小 */
  readonly sizeBytes?: number
  readonly kind: 'image' | 'doc'
  /** 可显示的原件地址（file:// / content:// / 缓存 URL）；缺省 = 原件还没拿到 */
  readonly uri?: string
  /** The persisted attachment key; absent on optimistic messages. */
  readonly previewAttachmentId?: string
  readonly state: 'pending' | 'done' | 'failed'
  /** `state === 'failed'` 时的原因（旧版 `upload.error` 文案，已过 i18n） */
  readonly failureReason?: string
}

/** `.attachmentDetails` 里的一组文件名（旧版是 `<strong>` + `<ul>`） */
export interface ChatBubbleUnavailableGroup {
  /** 分组标题（旧版 `attachAvailableList` / `attachMissingList` / `attachUnreadableList`） */
  readonly title: string
  /** 这一组的文件名 */
  readonly names: readonly string[]
  /** 组尾的一句说明（旧版 `attachUnreadableHint` / `attachOlderNotice`） */
  readonly hint?: string
}

/**
 * 「发送时被跳过的附件」提示（旧版 `UserMessage.module.css:119-152` `.unavailable` +
 * `<details>` + `.attachmentDetails`，文案在 `UserMessage.tsx:162-186`）。
 *
 * ⚠️ 当前**没有数据来源**：领域契约 `src/services/contracts/chat.ts` 的 `UserMessage`
 * 迁移时只保留了 `archiveExtras`，旧版的 `unavailable` / `availableAtSend` 两个字段没搬过来，
 * 所以调用方永远不传这个 prop，这块严格按旧版样式落地但不渲染（见本模块 gaps）。
 */
export interface ChatBubbleUnavailable {
  /** 折叠标题（旧版 `<summary>`：`attachUnavailableSent`） */
  readonly summary: string
  readonly groups: readonly ChatBubbleUnavailableGroup[]
}

export interface ChatBubbleProps {
  readonly id: string
  readonly role: ChatBubbleRole
  /** 已提交的正文（只在 ViewModel 的 flush 窗口到达时变化） */
  readonly text: string
  /** 窗口内还在增长的最后一小块；缺省表示当前没有未提交增量 */
  readonly streamTail?: string
  readonly status: ChatBubbleStatus
  /** 终态原因（stopped / error 时展示）；null 与 undefined 都表示不展示 */
  readonly statusLabel?: string | null
  readonly streamingLabel: string
  readonly externalWaitIndicator?: boolean
  /**
   * L3：这条消息的附件（旧版 `MessageFile` / `FileCard`）。
   * 空数组或 undefined = 没有附件，整块 `.files` 不渲染（旧版 `uploads.length > 0` 同一口径）。
   */
  readonly files?: readonly ChatBubbleFile[]
  readonly resolveImagePreview?: ResolveImagePreview | undefined
  /** 顶部安全区高度（由调用方传 `insets.top`，用于全屏看图浮层避开状态栏/刘海，U10） */
  readonly topInset?: number
  /** L3：发送时被跳过的附件提示（旧版 `.unavailable`）；缺省 = 不渲染 */
  readonly unavailable?: ChatBubbleUnavailable
  /** 需要 Markdown/富文本渲染时注入（W15-04 的 RichMessageBody 走这条口） */
  readonly renderText?: (text: string) => ReactElement
  /**
   * 是否是列表里的第一条消息（MSG-06）。旧版 `UserMessage.module.css:7-9`
   * `.container { &.isFirst { padding-top: 34px } }`：第一条消息上方有 34px 呼吸区，
   * 而不是靠列表的 `paddingTop: insets.top` 顶出来（后者在页面已经吃过一次安全区时会翻倍，
   * 见 SHELL-01）。可选，不给等于 0，调用方（`ChatWorkbench` 按 `index === 0`）自己决定。
   */
  readonly isFirst?: boolean
  /**
   * 就地编辑态（旧版 `UserMessage.tsx:216-247`）。给了它、气泡位就整块换成 `.editor`
   * （旧版是三元互斥：编辑态**不渲染**气泡与动作行）。不给 = 正常气泡。
   */
  readonly editing?: ChatBubbleEditing
  /** 原位复用完整对话框编辑时仅保留消息原有附件与顶部间距，隐藏旧文字气泡 */
  readonly hideTextBubble?: boolean
}

/**
 * 用户气泡最大宽的口径（旧版 `UserMessage.module.css:35` / `:49-53`）：
 * 旧版是「屏宽减固定值」而不是百分比 —— 百分比在屏宽变化时与旧版不同步。
 * 440 是旧版窄屏断点（`@media not all and (min-width: 440px)`）。
 */
const NARROW_BREAKPOINT = 440
/** 宽屏：`calc(100% - 88px)`（`UserMessage.module.css:35`） */
const MINE_MAX_INSET_WIDE = 88
/** 窄屏：`calc(100% - 68px)`（`UserMessage.module.css:49-53`） */
const MINE_MAX_INSET_NARROW = 68

/**
 * 消息行左右行内边距（= 消息列容器的 `padding-horizontal`，旧版消息列的行内 padding）。
 * MSG-04：旧版 `max-width: calc(100% - 88px)` 里的 `100%` 是**消息列的内容宽**，
 * 不是屏宽（`UserMessage.module.css:34-35`）。所以要先拿「屏宽 − 左右行内 padding 之和」
 * 得到内容宽，再减 88 / 68；直接拿屏宽减 88 会让 390pt 的机器上长句只有约 40px 宽。
 *
 * L1：真源是列表的 `--message-list-padding-horizontal: 44px`（`src/app/global.css:3`；
 * 窄屏 `@media (max-width: 1023px)` 时 36px，`global.css:7-12`），旧实现这里写死 16 导致
 * 气泡比旧版宽 56px（2×(44−16)）。现在改读 `tokens.layout`，与 `ChatWorkbench` 渲染消息行时
 * 用的同一个值，不再有第二个真源。
 * 注意：这里的窄屏断点是 1023（列表 padding），与下面 440（气泡 max-width 的 88/68）不同源。
 */
const rowPaddingOf = (tokens: Tokens, windowWidth: number): number =>
  windowWidth <= tokens.layout.messageListNarrowMaxWidth
    ? tokens.layout.messageListPaddingHorizontalNarrow
    : tokens.layout.messageListPaddingHorizontal

/** 首条消息的顶部留白（MSG-06）。旧版 `UserMessage.module.css:7-9` `&.isFirst { padding-top: 34px }` */
const FIRST_MESSAGE_PADDING_TOP = 34

/**
 * 容器底部留白（与操作行分离后归零，消息间 16px 底距统一由外部 messageRow 承担，
 * 避免正文与底部动作图标之间被夹出一块空白）。
 */
const CONTAINER_PADDING_BOTTOM = 0

/**
 * 气泡内边距 `padding: 10px 16px`（`UserMessage.module.css:36`）—— 四边分别抄：
 * 上/下 10、左/右 16。16 就是 `tokens.space.lg`，10 是 `tokens.space.gap`；
 * 这里写常量是因为 `StyleSheet.create` 只吃静态值（颜色才必须走 `useTokens()`）。
 */
const BUBBLE_PADDING_VERTICAL = 10
const BUBBLE_PADDING_HORIZONTAL = 16

/**
 * 助手正文区底部微距 4（紧贴下方动作图标行；图标按钮本身仍含上下各 6px 点击内距）。
 */
const ASSISTANT_BODY_PADDING_BOTTOM = 4

/* ── 就地编辑（`.editor` / `.textarea` / `.editorActions`，`UserMessage.module.css:79-115`） ── */
/** `.editor { border-radius: 22px }`（`UserMessage.module.css:83`）= `tokens.radius.bubble` */
const EDITOR_RADIUS = 22
/**
 * `.editor` 的焦点环宽度（#202）
 *
 * 旧版此刻的真源是 `UserMessage.module.css:79-86`：`border: 1px solid var(--dsw-alias-brand-primary)`
 * + `background-color: var(--dsw-alias-bg-base)` + `border-radius: 22px`。
 * （本文件原先抄的是更早一版的 `:85` `box-shadow: 0 0 0 2px var(--dsw-alias-interactive-bg-active)`，
 * 那一版已经不在了 —— 而「2px 灰环」在 Web 上还会和浏览器默认聚焦框叠成两层，见 #202。）
 *
 * RN 没有 `:focus` 伪类，所以这里用「聚焦时才挂环」表达同一件事：
 *   · 未聚焦：只有 `tokens.color.inputFill` 底色，**零描边** —— 与同页「请输入消息」输入框同口径；
 *   · 聚焦：`0 0 0 1px tokens.color.accent`（品牌色，不是黑），键盘用户仍有可见定位。
 */
const EDITOR_FOCUS_RING_WIDTH = 1
/** `.textarea { min-height: 44px; max-height: 202px }`（`UserMessage.module.css:96-97`） */
const TEXTAREA_MIN_HEIGHT = 44
const TEXTAREA_MAX_HEIGHT = 202
/** `.textarea { padding: 10px 16px }`（`UserMessage.module.css:98`），同气泡口径 */
const TEXTAREA_PADDING_VERTICAL = 10
const TEXTAREA_PADDING_HORIZONTAL = 16
/** `.editorActions { gap: 8px }`（`UserMessage.module.css:113`）与 `margin: 6px 10px 10px`（`:114`） */
const EDITOR_ACTIONS_GAP = 8
const EDITOR_ACTIONS_MARGIN_TOP = 6
const EDITOR_ACTIONS_MARGIN_HORIZONTAL = 10
const EDITOR_ACTIONS_MARGIN_BOTTOM = 10

/* ── 消息附件（`.files` / `.filesWithDocuments` / `MessageFile.module.css` / `FileCard.module.css`） ── */

/**
 * 图片缩略图边长：`width: var(--message-file-image-size, min(120px, 27vw))`
 * （`MessageFile.module.css:20-21` 的 `#818` 说明）：宽屏维持 120 上限，窄屏按屏宽缩一档。
 */
const IMAGE_SIZE_MAX = 120
/** `27vw` 里的 vw 系数（`MessageFile.module.css:20`） */
const IMAGE_SIZE_VIEWPORT_RATIO = 0.27
/**
 * 与文档混排时的边长：`.filesWithDocuments { --message-file-image-size: 64px }`
 * （`UserMessage.module.css:25-31`），口径不变、只是缩一档。
 */
const IMAGE_SIZE_WITH_DOCS = 64
/** `.image { border-radius: 16px; border: 1px solid var(--dsw-alias-border-l2) }`（`MessageFile.module.css:24-26`） */
const FILE_IMAGE_RADIUS = 16
const FILE_IMAGE_BORDER_WIDTH = 1
/** `.files { gap: 10px; margin-bottom: 8px }`（`UserMessage.module.css:16-24`） */
const FILES_GAP = 10
const FILES_MARGIN_BOTTOM = 8
/** `.failedIcon { width: 36px; height: 36px }`（`MessageFile.module.css:55-60`） */
const FILE_FAILED_ICON_SIZE = 36
/**
 * `.reason` 的 11px / 14px / 500（`MessageFile.module.css:100-103`）。
 * tokens 的 `micro` 是 12/18，比它大一号 —— 这里是**盖在缩略图底部的辅助文案**，
 * 换成 12/18 会溢出 64px 档，所以按旧版数值就地给。
 */
const FILE_REASON_FONT_SIZE = 11
const FILE_REASON_LINE_HEIGHT = 14
const FILE_REASON_FONT_WEIGHT = '500' as const

/**
 * 文档卡片（旧版 `FileCard.module.css:1-17` `.card`）：
 * `width: 240px; max-width: 100%; min-height: 64px; padding: 0 12px 0 14px;
 *  border-radius: 16px; background-color: var(--dsw-alias-bg-base)`。
 */
const FILE_CARD_WIDTH = 240
const FILE_CARD_MIN_HEIGHT = 64
const FILE_CARD_PADDING_LEFT = 14
const FILE_CARD_PADDING_RIGHT = 12
const FILE_CARD_RADIUS = 16
/** `.icon { width: 28px; height: 28px; margin-right: 10px }`（`FileCard.module.css:72-81`） */
const FILE_CARD_ICON_SIZE = 28
const FILE_CARD_ICON_MARGIN_RIGHT = 10
/** `.content { padding: 10px 0 }`（`FileCard.module.css:96-100`） */
const FILE_CARD_CONTENT_PADDING_VERTICAL = 10

/** `.unavailable summary { padding: 5px 0 }`（`UserMessage.module.css:131-134`） */
const UNAVAILABLE_SUMMARY_PADDING_VERTICAL = 5
/** `.attachmentDetails { padding: 8px 12px; border-radius: 10px; max-height: 40vh }`（`:136-143`） */
const DETAILS_PADDING_VERTICAL = 8
const DETAILS_PADDING_HORIZONTAL = 12
const DETAILS_RADIUS = 10
/** `max-height: 40vh`：RN 没有 vh，按屏高乘同一比例 */
const DETAILS_MAX_HEIGHT_RATIO = 0.4
/** `.attachmentDetails ul { margin: 4px 0 8px; padding-inline-start: 1.4em }`（`:150-155`），1.4em × 12px */
const DETAILS_LIST_MARGIN_TOP = 4
const DETAILS_LIST_MARGIN_BOTTOM = 8
const DETAILS_LIST_INDENT = 17
/** `.attachmentDetails strong` 是浏览器默认的 `bold`（`:146-148` 只加了 `display: block`） */
const DETAILS_STRONG_WEIGHT = '700' as const

/** 文件大小：与旧版 `formatSize`（`src/services/attachments.ts:396-408`）同一口径 */
const formatFileSize = (bytes: number): string => {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

/** 扩展名（旧版 `getExtension`）：没有扩展名就返回空串，不编一个 */
const extensionOf = (name: string): string => {
  const dot = name.lastIndexOf('.')
  return dot <= 0 || dot === name.length - 1 ? '' : name.slice(dot + 1).toUpperCase()
}

/** 已提交正文：memo 的，`text` 不变就不重渲染（嵌套 `Text` 才能与尾巴同处一行） */
const CommittedBody = memo(function CommittedBody(props: {
  readonly text: string
  readonly fontSize: number
  readonly lineHeight: number
  readonly color: string
}) {
  return (
    <Text
      selectable
      style={{ fontSize: props.fontSize, lineHeight: props.lineHeight, color: props.color }}
    >
      {props.text}
    </Text>
  )
})

/** 未提交的尾巴：props 只有这一小块，chunk 追加时只有它重渲染 */
const StreamTail = memo(function StreamTail(props: {
  readonly chunk: string
  readonly fontSize: number
  readonly lineHeight: number
  readonly color: string
}) {
  return (
    <Text style={{ fontSize: props.fontSize, lineHeight: props.lineHeight, color: props.color }}>
      {props.chunk}
    </Text>
  )
})

/**
 * 就地编辑块。整块外观逐条对表 `UserMessage.module.css:79-115`：
 *   · `.editor`：`width: 100%` / `box-sizing: border-box`（RN 布局天然是 border-box）/
 *     `border-radius: 22px` / `background-color: var(--dsw-alias-bg-skeleton)` /
 *     `box-shadow: 0 0 0 2px var(--dsw-alias-interactive-bg-active)` / `overflow: hidden`；
 *   · `.textarea`：`min-height: 44px` / `max-height: 202px` / `padding: 10px 16px` /
 *     `background: transparent` / 字号行高字重与气泡同档（`--ds-reading-*` 的 body/bubble 组合）；
 *   · `.editorActions`：`justify-content: flex-end` / `gap: 8px` / `margin: 6px 10px 10px`，
 *     内容是两个 `Button size="s"`（取消 = 旧版 `variant="outlined"` → 本仓 `ghost`；发送 = 默认 primary）。
 *
 * 已知差异（RN 无法表达，见 gaps）：old `<textarea rows={1}>` 的高度是 JS 按
 * `min(scrollHeight, 202)` 现算的（`UserMessage.tsx:133-140`），RN 需要 `onContentSizeChange`
 * 才能做到同样的事 —— 那是状态，本组件对**域状态**保持受控（draft 只由调用方给），所以只给
 * `min/maxHeight` 边界；组件内唯一的本地状态是 #202 加的聚焦布尔（纯视觉，见下）。
 */
const LIGHT_GLASS_BUBBLE_SHADOW: ViewStyle = {
  shadowColor: '#000000',
  shadowOffset: { width: 0, height: 3 },
  shadowOpacity: 0.055,
  shadowRadius: 10,
  elevation: 0,
}

export function ChatBubbleEditor(props: ChatBubbleEditing): ReactElement {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  /**
   * #202：聚焦态用**本地**布尔表达，不进 ViewModel —— 它是纯视觉态，与 draft / 分支等域状态无关。
   * 为什么要这个布尔：旧版靠 CSS `:focus-within` 出焦点环，RN（含 Web）没有伪类可挂。
   */
  const [focused, setFocused] = useState(false)
  /**
   * 编辑缓冲放在**本地**。原来是 `value={props.draft}` + `onChangeText={props.onChangeDraft}`，
   * 每敲一个字都要 dispatch 到 `ChatScreenCore` 顶层的 reducer ⇒ 整个消息列表重渲染一遍
   * （`ChatWorkbench` 的 `renderItem` 是内联函数、消息行没有 memo），字越多越卡。
   *
   * 现在：进入编辑时从 props 取一次初值，输入过程**零上抛**，提交时把文本交给 `onSubmit`。
   * 初值不会串 —— 同一时刻最多一条消息处于编辑态（ViewModel 保证），每条消息各有自己的实例。
   */
  const [text, setText] = useState(props.draft)
  const editingMessageIdRef = useRef(props.messageId)
  if (editingMessageIdRef.current !== props.messageId) {
    editingMessageIdRef.current = props.messageId
    if (text !== props.draft) {
      setText(props.draft)
    }
  }
  /** 旧版 `canSend = !busy && draft.trim() !== ''`（`UserMessage.tsx:117`），这里的 draft 是本地这份 */
  const canSend = props.disabled !== true && text.trim() !== ''
  // 字号 / 行高 / 字重：旧版 `.textarea` 与 `.bubble` 用同一组 `--ds-reading-*`（`:103-105`）
  const body = tokens.type.bubble
  const editorInner = (
    <>
      <TextInput
        style={[
          styles.textarea,
          {
            fontSize: body.fontSize,
            lineHeight: body.lineHeight,
            fontWeight: body.fontWeight,
            color: tokens.color.text,
          },
        ]}
        multiline
        /*
         * 进编辑态就直接聚焦：原来点了「编辑」键盘不弹、光标不在框里，用户还得再点一次输入框，
         * 交互断一拍。忙碌时（`disabled`）不抢焦点 —— 那一档本来就不许提交。
         */
        autoFocus={props.disabled !== true}
        value={text}
        editable={props.disabled !== true}
        onChangeText={(nextText) => {
          setText(nextText)
          props.onDraftChange?.(nextText)
        }}
        onContentSizeChange={props.onEditorSizeChange}
        onFocus={() => {
          setFocused(true)
          props.onEditorFocus?.()
        }}
        onBlur={() => setFocused(false)}
        accessibilityLabel={props.labels.edit}
        // 旧版 textarea 文本从顶部起排（`display: block` + 无垂直居中），Android 需显式声明
        textAlignVertical="top"
      />
      <View style={[styles.editorActions, { gap: EDITOR_ACTIONS_GAP }]}>
        <Button
          testID={testId('chat', 'messageEditCancel')}
          label={props.labels.cancel}
          size="s"
          // 旧版 `variant="outlined"`（`UserMessage.tsx:242`）= 无可见边 + hover 底，本仓对应 `ghost`
          variant="ghost"
          onPress={props.onCancel}
        />
        <Button
          testID={testId('chat', 'messageEditSend')}
          label={props.labels.send}
          size="s"
          // 能不能发按**本地**这份文本算：`props.canSend` 读的是 ViewModel 里的草稿，
          // 而那份草稿现在不再逐字更新了
          disabled={!canSend}
          onPress={() => props.onSubmit(text)}
        />
      </View>
    </>
  )
  if (isLiquidGlass) {
    return (
      <View onLayout={props.onEditorSizeChange} style={[styles.editorWrap, isDark ? null : LIGHT_GLASS_BUBBLE_SHADOW]}>
        <GlassSurface
          variant="capsule"
          material="regular"
          radius={EDITOR_RADIUS}
          tintColor={isDark ? 'rgba(42, 42, 46, 0.76)' : 'rgba(246, 246, 249, 0.76)'}
          fallbackBackgroundColor={isDark ? 'rgba(40, 40, 44, 0.86)' : 'rgba(248, 248, 250, 0.88)'}
          borderColor={
            focused
              ? (isDark ? 'rgba(255, 255, 255, 0.34)' : 'rgba(0, 0, 0, 0.24)')
              : isDark
                ? 'rgba(255, 255, 255, 0.14)'
                : 'rgba(0, 0, 0, 0.075)'
          }
          style={[
            styles.editor,
            focused ? { borderWidth: 1, borderColor: isDark ? 'rgba(255, 255, 255, 0.34)' : 'rgba(0, 0, 0, 0.24)' } : null,
          ]}
        >
          <View style={styles.liquidBubbleContent}>{editorInner}</View>
        </GlassSurface>
      </View>
    )
  }
  return (
    <View
      onLayout={props.onEditorSizeChange}
      style={[
        styles.editor,
        {
          backgroundColor: tokens.color.inputFill,
          boxShadow: focused ? `0 0 0 ${EDITOR_FOCUS_RING_WIDTH}px ${tokens.color.accent}` : undefined,
        },
      ]}
    >
      {editorInner}
    </View>
  )
}

/**
 * 一张图片附件（旧版 `MessageFile.tsx` 的图片分支，外观在 `MessageFile.module.css`）。
 *
 * 逐条对表：
 *   · `.image`（`:1-31`）：`width/height = min(120px, 27vw)`（混排 64px）、`border-radius: 16px`、
 *     `border: 1px solid --dsw-alias-border-l2`、底 `--dsw-alias-markdown-placeholder`、
 *     `overflow: hidden`、内容居中、`img { width/height: 100%; object-fit: cover }`；
 *   · `.failedIcon`（`:55-60`）：36×36 居中、色 `--dsw-alias-label-secondary`；
 *   · `.overlay`（`:68-77`）：`inset: 0` 居中、底色 `rgba(0,0,0,.3)`（这里取 token
 *     `color.overlay`，旧版 0.3 / token 0.36，差一档见 gaps）；
 *   · `.reason`（`:95-110`）：贴底居中、11px/14px/500、白字、两行截断；
 *     底色是 `linear-gradient(to bottom, transparent, rgba(0,0,0,.65))`，RN 表达不了渐变，
 *     这里退化成 token 的半透明黑条（见 gaps）。
 * `--message-file-reason-display: none`（`.filesWithDocuments`，`UserMessage.module.css:25-31`）
 * 的收起规则照搬：64px 档不显示原因，避免盖住缩略图。
 */
function MessageImageThumb(props: {
  readonly file: ChatBubbleFile
  readonly size: number
  readonly resolveImagePreview?: ResolveImagePreview | undefined
  readonly topInset?: number
}): ReactElement {
  const tokens = useTokens()
  const { previewAttachmentId: id } = props.file
  const resolve = props.resolveImagePreview
  const [preview, setPreview] = useState<{ id: string; resolve: ResolveImagePreview; result: ImagePreview } | null>(null)
  const [decodeFailure, setDecodeFailure] = useState<string | null>(null)
  const [originalOpen, setOriginalOpen] = useState(false)
  const [original, setOriginal] = useState<ImagePreview | null>(null)
  const [originalFailed, setOriginalFailed] = useState(false)
  useEffect(() => {
    setOriginalOpen(false)
    setPreview(null)
    setDecodeFailure(null)
    if (id === undefined || resolve === undefined || props.file.uri !== undefined) return
    return watchImagePreview(id, resolve, (result) => setPreview({ id, resolve, result }))
  }, [id, resolve, props.file.uri])
  // Never render the previous cell's URI while React is replacing its effect.
  const result = preview !== null && preview.id === id && preview.resolve === resolve ? preview.result : undefined
  const uri = props.file.uri ?? (result?.state === 'ready' ? result.uri : undefined)
  const openOriginal = result?.state === 'ready' ? result.openOriginal : undefined
  useEffect(() => {
    setOriginal(null)
    setOriginalFailed(false)
    if (!originalOpen || id === undefined || openOriginal === undefined) return
    return watchImagePreview(id, openOriginal, setOriginal)
  }, [id, openOriginal, originalOpen])
  const Thumbnail = openOriginal === undefined ? View : Pressable
  const loading = id !== undefined && resolve !== undefined && uri === undefined && result === undefined
  const previewFailure = result?.state === 'unavailable' ? result.label :
    uri !== undefined && uri === decodeFailure ? '无法预览此图片' : undefined
  const failed = props.file.state === 'failed' || previewFailure !== undefined
  const reason = previewFailure ?? props.file.failureReason
  const showReason = failed && reason !== undefined && props.size > IMAGE_SIZE_WITH_DOCS
  return (
    <Thumbnail
      testID={itemTestId('chat', 'file', props.file.id)}
      accessibilityLabel={reason === undefined ? props.file.name : `${props.file.name}，${reason}`}
      accessibilityRole={openOriginal === undefined ? 'image' : 'button'}
      {...(openOriginal === undefined ? {} : { onPress: () => setOriginalOpen(true) })}
      accessibilityState={{ busy: loading || props.file.state === 'pending' }}
      style={[
        styles.fileImage,
        {
          width: props.size,
          height: props.size,
          borderRadius: FILE_IMAGE_RADIUS,
          borderWidth: FILE_IMAGE_BORDER_WIDTH,
          // `.retryImage { border-color: --dsw-alias-state-error-primary }`（`:62-64`）：
          // 失败态保留缩略图，只用描边标出「这一张没传上去」
          borderColor: failed ? tokens.color.danger : tokens.color.border,
          backgroundColor: tokens.color.markdownPlaceholder,
        },
      ]}
    >
      {uri === undefined || previewFailure !== undefined ? (
        failed ? (
          <View style={styles.fileFailedIcon}>
            <IconPhotoErrorFill20 color={tokens.color.textSecondary} />
          </View>
        ) : null
      ) : (
        <Image
          key={uri === props.file.uri ? 'supplied' : 'resolved'}
          source={{ uri }}
          style={styles.fileImageCover}
          resizeMode="cover"
          onError={() => setDecodeFailure(uri)}
        />
      )}
      {loading || props.file.state === 'pending' ? (
        // 上传中蒙层（旧版 `.overlay` + `.spinner`）：RN 侧用系统转圈替代 20px 双色环
        <View style={[styles.fileOverlay, { backgroundColor: tokens.color.overlay }]}>
          <ActivityIndicator color={tokens.color.onAccent} />
        </View>
      ) : null}
      {showReason ? (
        <View style={[styles.fileReason, { backgroundColor: tokens.color.overlay }]}>
          <Text
            numberOfLines={2}
            style={[
              styles.fileReasonText,
              { color: tokens.color.onAccent },
            ]}
          >
            {reason}
          </Text>
        </View>
      ) : null}
      {originalOpen && openOriginal !== undefined ? (
        original !== null && original.state === 'ready' && !originalFailed ? (
          <ImagePreviewOverlay
            src={original.uri}
            alt={props.file.name}
            topInset={props.topInset ?? 0}
            testID={itemTestId('chat', 'file', `${props.file.id}-close`)}
            onClose={() => setOriginalOpen(false)}
          />
        ) : (
          <Modal transparent statusBarTranslucent animationType="fade" onRequestClose={() => setOriginalOpen(false)}>
            <Pressable
              onPress={() => setOriginalOpen(false)}
              style={{
                flex: 1,
                backgroundColor: 'rgba(15, 17, 21, 0.88)',
                alignItems: 'center',
                justifyContent: 'center',
                padding: 16,
              }}
            >
              <Pressable
                testID={itemTestId('chat', 'file', `${props.file.id}-close`)}
                accessibilityRole="button"
                accessibilityLabel="关闭图片"
                onPress={() => setOriginalOpen(false)}
                style={{
                  position: 'absolute',
                  top: Math.max(8, props.topInset ?? 0),
                  right: 8,
                  width: 44,
                  height: 44,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <IconCloseOutline16 size={20} color={tokens.color.onAccent} />
              </Pressable>
              {original === null ? (
                <ActivityIndicator color={tokens.color.onAccent} />
              ) : (
                <Text style={{ color: tokens.color.onAccent }}>
                  {original.state === 'unavailable' ? original.label : '无法打开此图片'}
                </Text>
              )}
            </Pressable>
          </Modal>
        )
      ) : null}
    </Thumbnail>
  )
}

/**
 * 一份文档附件（旧版 `FileCard.tsx` 的 `status="done" | "error" | "uploading"` 三档），
 * 外观逐条对表 `FileCard.module.css`：
 *   · `.card`（`:1-17`）：横向、居中、240×min64、`padding: 0 12px 0 14px`、圆角 16、底 `bg-base`；
 *   · `.icon`（`:72-81`）：28×28、`margin-right: 10px`、色 `--dsw-alias-label-tertiary`；
 *   · `.content`（`:96-100`）：`flex: 1`、`min-width: 0`、`padding: 10px 0`；
 *   · `.caption`（`:102-110`）：14px/22px/400、主文字色、单行省略；
 *   · `.subCaption`（`:112-119`）：12px/18px、`--dsw-alias-label-tertiary`、单行省略；
 *     失败态换 `--dsw-alias-state-error-primary`（`.failed .subCaption`，`:48-58`）；
 *   · `.pending`（`:157-166`）：底换 `--dsw-alias-bg-skeleton`。
 * 消息里的卡片不可点（旧版 `onOpen` 要 objectURL），所以没有 hover / focus 两档。
 */
function MessageDocCard(props: { readonly file: ChatBubbleFile }): ReactElement {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const failed = props.file.state === 'failed'
  const pending = props.file.state === 'pending'
  const detail = failed
    ? (props.file.failureReason ?? '')
    : [
        extensionOf(props.file.name),
        props.file.sizeBytes === undefined ? '' : formatFileSize(props.file.sizeBytes),
      ]
        .filter((part) => part !== '')
        .join(' ')
  const docInner = (
    <>
      <View style={styles.fileCardIcon}>
        <IconDocumentOutline16 color={tokens.color.textMuted} />
      </View>
      <View style={styles.fileCardContent}>
        <Text
          numberOfLines={1}
          style={[tokens.type.ui, { color: tokens.color.text }]}
        >
          {props.file.name}
        </Text>
        {detail === '' ? null : (
          <Text
            numberOfLines={1}
            style={[tokens.type.micro, { color: failed ? tokens.color.danger : tokens.color.textMuted }]}
          >
            {detail}
          </Text>
        )}
      </View>
    </>
  )
  if (isLiquidGlass) {
    return (
      <View accessibilityLabel={props.file.name} style={isDark ? null : LIGHT_GLASS_BUBBLE_SHADOW}>
        <GlassSurface
          testID={itemTestId('chat', 'file', props.file.id)}
          variant="capsule"
          material="clear"
          radius={FILE_CARD_RADIUS}
          tintColor={isDark ? 'rgba(44, 44, 48, 0.66)' : 'rgba(243, 244, 247, 0.68)'}
          fallbackBackgroundColor={isDark ? 'rgba(42, 42, 46, 0.78)' : 'rgba(245, 245, 248, 0.82)'}
          borderColor={
            failed
              ? tokens.color.danger
              : isDark
                ? 'rgba(255, 255, 255, 0.14)'
                : 'rgba(0, 0, 0, 0.075)'
          }
          style={styles.fileCard}
        >
          <View style={styles.fileCardLiquidRow}>{docInner}</View>
        </GlassSurface>
      </View>
    )
  }
  return (
    <View
      testID={itemTestId('chat', 'file', props.file.id)}
      accessibilityLabel={props.file.name}
      style={[
        styles.fileCard,
        { backgroundColor: pending ? tokens.color.inputFill : tokens.color.bg },
      ]}
    >
      {docInner}
    </View>
  )
}

/**
 * `.files` 容器（`UserMessage.module.css:16-24`）：
 * `display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: flex-end;
 *  gap: 10px; max-width: 100%; margin-bottom: 8px`。
 *
 * 图片边长在两档之间切换：只混排图片时 `min(120, 27vw)`，一旦有文档就整体收到 64px
 * （`.filesWithDocuments`，`:25-31`）—— 判据是「这一行里有没有文档」，不是张数。
 */
function MessageFiles(props: {
  readonly files: readonly ChatBubbleFile[]
  readonly windowWidth: number
  readonly resolveImagePreview?: ResolveImagePreview | undefined
  readonly topInset?: number
}): ReactElement | null {
  if (props.files.length === 0) {
    return null
  }
  const mixedWithDocs = props.files.some((file) => file.kind === 'doc')
  const imageSize = mixedWithDocs
    ? IMAGE_SIZE_WITH_DOCS
    : Math.min(IMAGE_SIZE_MAX, props.windowWidth * IMAGE_SIZE_VIEWPORT_RATIO)
  return (
    <View style={styles.files}>
      {props.files.map((file, index) =>
        file.kind === 'image' ? (
          <MessageImageThumb key={`${file.id}:${index}`} file={file} size={imageSize} resolveImagePreview={props.resolveImagePreview} topInset={props.topInset} />
        ) : (
          <MessageDocCard key={`${file.id}:${index}`} file={file} />
        )
      )}
    </View>
  )
}

/**
 * 「发送时被跳过的附件」提示（旧版 `UserMessage.module.css:119-155`）：
 *   · `.unavailable`：`max-width: calc(100% - 88px)`（窄屏 `:158-161` 的 `- 68px`）、
 *     `margin-bottom: 6px`、12px/18px、`--dsw-alias-label-secondary`、`text-align: right`；
 *   · `.unavailable summary`：`padding: 5px 0`；
 *   · `.attachmentDetails`：`padding: 8px 12px`、`border: 1px solid currentColor`
 *     （= 文字色，`tokens.color.textSecondary`）、`border-radius: 10px`、`text-align: start`、
 *     `max-height: 40vh`、可滚动；`strong` 独占一行、`ul/p` 上下 `4px / 8px`、
 *     `ul` 左缩进 `1.4em`。
 * RN 没有 `<details>` 开合，这里一次展开（见 gaps）。
 */
function UnavailableNotice(props: {
  readonly notice: ChatBubbleUnavailable
  readonly maxWidth: number
  readonly windowHeight: number
}): ReactElement {
  const tokens = useTokens()
  const color = tokens.color.textSecondary
  return (
    <View style={[styles.unavailable, { maxWidth: props.maxWidth }]}>
      <Text style={[tokens.type.micro, styles.unavailableSummary, { color }]}>
        {props.notice.summary}
      </Text>
      <View
        style={[
          styles.attachmentDetails,
          { borderColor: color, maxHeight: props.windowHeight * DETAILS_MAX_HEIGHT_RATIO },
        ]}
      >
        {props.notice.groups.map((group) => (
          <View key={group.title}>
            <Text style={[tokens.type.micro, styles.detailsStrong, { color }]}>{group.title}</Text>
            {group.names.length === 0 ? null : (
              <View style={styles.detailsList}>
                {group.names.map((name, index) => (
                  // RN 没有 `<li>` 的自动项目符号，用「• + 文件名」保住这一行的语义
                  <Text
                    key={`${name}-${index}`}
                    style={[tokens.type.micro, { color }]}
                  >
                    {`• ${name}`}
                  </Text>
                ))}
              </View>
            )}
            {group.hint === undefined ? null : (
              <Text style={[tokens.type.micro, styles.detailsParagraph, { color }]}>{group.hint}</Text>
            )}
          </View>
        ))}
      </View>
    </View>
  )
}

function ChatBubbleImpl(props: ChatBubbleProps) {
  const tokens = useTokens()
  const { width, height } = useWindowDimensions()
  const mine = props.role === 'user'
  /**
   * MSG-05：用户气泡正文行高是 **24**，不是正文的 28。
   * 旧版 `UserMessage.module.css:40-41` 用 `line-height: calc(var(--ds-reading-line-bubble) * …)`
   * （`reading.css` 里 `--ds-reading-line-bubble: 24px`），而助手正文走 `--ds-reading-line-body: 28px`
   * （`AssistantMessage.module.css` 的正文）。所以两侧不能共用 `type.body`：用户取 `type.bubble`(16/24)。
   */
  const body = mine ? tokens.type.bubble : tokens.type.body
  // 两侧都用正文主色：旧版用户气泡是浅蓝底 + 深字（不是深底白字），助手侧本来就是正文色。
  // 用户侧出处 `UserMessage.module.css:42` `color: var(--dsw-alias-label-primary)`。
  const textColor = tokens.color.text
  const tail = props.streamTail !== undefined && props.streamTail !== '' ? props.streamTail : undefined
  const waiting = !props.externalWaitIndicator && !mine && (props.status === 'streaming' || props.status === 'pending') && !props.text.trim() && tail === undefined
  const content = props.renderText !== undefined ? props.renderText(props.text) : null
  /**
   * MSG-04：先算**消息列内容宽**，再减固定值。
   * 旧版 `UserMessage.module.css:34-35` `max-width: calc(100% - 88px)` 的 100% 是列内容宽
   * （列本身左右各有 `--message-list-padding-horizontal` 的行内 padding），窄屏
   * （`@media not all and (min-width: 440px)`，`:49-53`）换成 `calc(100% - 68px)`。
   * 这里对应成「屏宽 − 左右行内 padding 之和 − 88/68」。
   * `rowPadding` 与 `ChatWorkbench` 用的同一个 token 值（44 / 窄屏 36，L1）。
   */
  const rowPadding = rowPaddingOf(tokens, width)
  const columnWidth = width - rowPadding * 2
  const mineMaxWidth = Math.max(
    0,
    columnWidth - (width < NARROW_BREAKPOINT ? MINE_MAX_INSET_NARROW : MINE_MAX_INSET_WIDE)
  )
  /**
   * 两个分支的「面」完全不同，分别组装：
   *   · 用户（`UserMessage.module.css:33-47`）：浅蓝底 + 圆角 22 + `padding: 10px 16px`，
   *     最大宽按上面的列内容宽口径算（RN 的 `maxWidth` 与 CSS 一样含内边距）；
   *   · 助手（`AssistantMessage.module.css:1-12`）：裸文本 —— 不设底色/圆角/左右内边距，
   *     只保留正文区 `padding-bottom: 6px`。别再给助手加底色，旧版没有。
   */
  const isDark = tokens.scheme === 'dark'
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const surface: ViewStyle = mine
    ? {
        maxWidth: mineMaxWidth,
        backgroundColor: tokens.color.bubbleMine,
        borderRadius: tokens.radius.bubble,
        paddingVertical: BUBBLE_PADDING_VERTICAL,
        paddingHorizontal: BUBBLE_PADDING_HORIZONTAL,
      }
    : { paddingBottom: ASSISTANT_BODY_PADDING_BOTTOM }
  const bubbleInnerNodes = (
    <>
      {waiting ? (
        <View style={[styles.cursorRow, { height: body.lineHeight }]}>
          <StreamCursor accessibilityLabel={props.streamingLabel} />
        </View>
      ) : content ?? (mine ? (
        <Text selectable style={[styles.textMine, { fontSize: body.fontSize, lineHeight: body.lineHeight, color: textColor }]}>
          {props.text}
        </Text>
      ) : (
        <Text selectable style={{ fontSize: body.fontSize, lineHeight: body.lineHeight, color: textColor }}>
          <CommittedBody
            text={props.text}
            fontSize={body.fontSize}
            lineHeight={body.lineHeight}
            color={textColor}
          />
          {tail === undefined ? null : (
            <StreamTail chunk={tail} fontSize={body.fontSize} lineHeight={body.lineHeight} color={textColor} />
          )}
        </Text>
      ))}
      {props.statusLabel != null && props.status !== 'done' ? (
        <Text
          testID={TEST_IDS.chat.messageStatus}
          style={[
            tokens.type.caption,
            { color: props.status === 'error' ? tokens.color.danger : tokens.color.textMuted },
          ]}
        >
          {props.statusLabel}
        </Text>
      ) : null}
    </>
  )
  return (
    <View
      testID={itemTestId('chat', 'bubble', props.id)}
      style={[
        // `.container`（`UserMessage.module.css:1-5`）：纵向列 + 右对齐 + 底部 16
        styles.container,
        // 行内 padding = 消息列 padding（`src/app/global.css:3` 44 / 窄屏 `:9` 36），随屏宽取
        { paddingHorizontal: rowPadding },
        // `.container.isFirst { padding-top: 34px }`（`:7-9`）
        props.isFirst === true ? styles.isFirst : null,
        props.hideTextBubble === true ? { paddingBottom: 6 } : null,
      ]}
    >
      {/*
       * L3：附件在气泡**之前**，且与编辑态无关 —— 旧版 `UserMessage.tsx:143-186` 的
       * 文档块 / `.files` / `.unavailable` 都在 `editing ? editor : bubble` 那个三元之外，
       * 进编辑态时附件照旧显示。顺序：文档+图片 → 被跳过的附件 → 气泡/编辑器。
       */}
      {mine ? (
        <MessageFiles
          files={props.files ?? []}
          windowWidth={width}
          resolveImagePreview={props.resolveImagePreview}
          topInset={props.topInset}
        />
      ) : null}
      {mine && props.unavailable !== undefined ? (
        <UnavailableNotice
          notice={props.unavailable}
          maxWidth={mineMaxWidth}
          windowHeight={height}
        />
      ) : null}
      {props.hideTextBubble === true ? null : props.editing === undefined ? (
        mine && isLiquidGlass ? (
          <View
            style={[
              styles.liquidBubbleShadowWrap,
              { maxWidth: mineMaxWidth, borderRadius: tokens.radius.bubble },
              isDark ? null : LIGHT_GLASS_BUBBLE_SHADOW,
            ]}
          >
            <GlassSurface
              variant="capsule"
              material="clear"
              radius={tokens.radius.bubble}
              tintColor={isDark ? 'rgba(44, 44, 48, 0.66)' : 'rgba(241, 242, 246, 0.66)'}
              fallbackBackgroundColor={isDark ? 'rgba(42, 42, 46, 0.80)' : 'rgba(243, 244, 247, 0.84)'}
              borderColor={isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.075)'}
              style={{
                paddingVertical: BUBBLE_PADDING_VERTICAL,
                paddingHorizontal: BUBBLE_PADDING_HORIZONTAL,
              }}
            >
              <View style={[styles.liquidBubbleContent, { gap: tokens.space.xxs }]}>
                {bubbleInnerNodes}
              </View>
            </GlassSurface>
          </View>
        ) : (
          <View style={[mine ? null : styles.textTheirs, surface, { gap: tokens.space.xxs }]}>
            {bubbleInnerNodes}
          </View>
        )
      ) : (
        // 旧版是三元互斥（`UserMessage.tsx:216` `editing ? <editor> : <>bubble + bottom</>`）
        <ChatBubbleEditor {...props.editing} />
      )}
    </View>
  )
}

/** 浅比较即可：未变化的历史消息在列表重渲染时整行跳过（与 chat/MessageBubble 同口径） */
export const ChatBubble = memo(ChatBubbleImpl)

const styles = StyleSheet.create({
  /**
   * 对应旧版 `UserMessage.module.css:1-5` `.container`
   * （`display: flex; flex-direction: column; align-items: flex-end; padding-bottom: 16px`）。
   * `paddingHorizontal` 不在静态表里：它是消息列的行内 padding（`src/app/global.css:3` 44 /
   * 窄屏 `:9` 36），随屏宽在渲染处内联给（见 `rowPaddingOf`）。
   */
  container: {
    flexDirection: 'column',
    alignItems: 'flex-end',
    paddingBottom: CONTAINER_PADDING_BOTTOM,
  },
  /** 对应旧版 `UserMessage.module.css:7-9` `.container.isFirst`（`padding-top: 34px`） */
  isFirst: {
    paddingTop: FIRST_MESSAGE_PADDING_TOP,
  },
  /** 用户正文用单层 Text 测量，短句随内容收窄，长句受气泡内宽约束。 */
  textMine: {
    minWidth: 0,
    maxWidth: '100%',
    textAlign: 'left',
  },
  /** 助手侧吃满消息列宽度（旧版没有气泡，正文自然占满一列） */
  textTheirs: {
    alignSelf: 'stretch',
  },
  /** RN 侧新增：流式光标单独一行（旧版无此元素） */
  cursorRow: {
    flexDirection: 'row',
  },
  /**
   * 对应旧版 `UserMessage.module.css:16-24` `.files`：
   * `display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: flex-end;
   *  gap: 10px; max-width: 100%; margin-bottom: 8px`。
   */
  files: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'flex-end',
    justifyContent: 'flex-end',
    gap: FILES_GAP,
    maxWidth: '100%',
    marginBottom: FILES_MARGIN_BOTTOM,
  },
  /**
   * 对应旧版 `MessageFile.module.css:1-20` `.image` 的排布部分
   * （`display: flex; align-items: center; justify-content: center; flex-shrink: 0;
   *  overflow: hidden`）。尺寸 / 圆角 / 描边 / 底色随屏宽与状态在渲染处给。
   */
  fileImage: {
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    overflow: 'hidden',
  },
  /** 对应 `MessageFile.module.css:33-38` `img { width: 100%; height: 100%; object-fit: cover }` */
  fileImageCover: {
    width: '100%',
    height: '100%',
  },
  /** 对应 `MessageFile.module.css:55-60` `.failedIcon`（36×36 居中） */
  fileFailedIcon: {
    width: FILE_FAILED_ICON_SIZE,
    height: FILE_FAILED_ICON_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** 对应 `MessageFile.module.css:68-77` `.overlay`（`position: absolute; inset: 0` + 居中） */
  fileOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** 对应 `MessageFile.module.css:95-110` `.reason`（贴底居中、`padding: 0 4px 8px`） */
  fileReason: {
    position: 'absolute',
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'flex-end',
    justifyContent: 'center',
    paddingHorizontal: metrics.space.xs,
    paddingBottom: metrics.space.sm,
  },
  /** 对应 `MessageFile.module.css:100-105`：11px / 14px / 500、居中、两行截断 */
  fileReasonText: {
    fontSize: FILE_REASON_FONT_SIZE,
    lineHeight: FILE_REASON_LINE_HEIGHT,
    fontWeight: FILE_REASON_FONT_WEIGHT,
    textAlign: 'center',
  },
  /**
   * 对应旧版 `FileCard.module.css:1-17` `.card`：横向 + 居中、
   * `width: 240px; max-width: 100%; min-height: 64px; padding: 0 12px 0 14px;
   *  border-radius: 16px`（底色按 pending / 常态在渲染处给）。
   */
  fileCard: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 0,
    width: FILE_CARD_WIDTH,
    maxWidth: '100%',
    minHeight: FILE_CARD_MIN_HEIGHT,
    paddingLeft: FILE_CARD_PADDING_LEFT,
    paddingRight: FILE_CARD_PADDING_RIGHT,
    borderRadius: FILE_CARD_RADIUS,
  },
  /** 对应 `FileCard.module.css:72-81` `.icon`（28×28、右间距 10） */
  fileCardIcon: {
    width: FILE_CARD_ICON_SIZE,
    height: FILE_CARD_ICON_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: FILE_CARD_ICON_MARGIN_RIGHT,
  },
  /** 对应 `FileCard.module.css:96-100` `.content`（`flex: 1; min-width: 0; padding: 10px 0`） */
  fileCardContent: {
    flex: 1,
    minWidth: 0,
    paddingVertical: FILE_CARD_CONTENT_PADDING_VERTICAL,
  },
  /**
   * 对应旧版 `UserMessage.module.css:119-131` `.unavailable`
   * （`margin-bottom: 6px`、12px/18px、`--dsw-alias-label-secondary`、`text-align: right`；
   *  `max-width: calc(100% - 88px)` 由渲染处按消息列内容宽给，窄屏同 `- 68px`）。
   */
  unavailable: {
    alignSelf: 'flex-end',
    marginBottom: metrics.space.half,
  },
  /** 对应 `UserMessage.module.css:131-134` `.unavailable summary { padding: 5px 0 }` + 右对齐 */
  unavailableSummary: {
    paddingVertical: UNAVAILABLE_SUMMARY_PADDING_VERTICAL,
    textAlign: 'right',
  },
  /**
   * 对应旧版 `UserMessage.module.css:136-148` `.attachmentDetails`：
   * `padding: 8px 12px; border: 1px solid currentColor; border-radius: 10px;
   *  text-align: start; max-height: 40vh; overflow-y: auto`
   * （`borderColor` / `maxHeight` 在渲染处按文字色与屏高给）。
   */
  attachmentDetails: {
    alignSelf: 'stretch',
    paddingVertical: DETAILS_PADDING_VERTICAL,
    paddingHorizontal: DETAILS_PADDING_HORIZONTAL,
    borderWidth: 1,
    borderRadius: DETAILS_RADIUS,
  },
  /** 对应 `UserMessage.module.css:146-148` `.attachmentDetails strong { display: block }`（外加默认 bold） */
  detailsStrong: {
    fontWeight: DETAILS_STRONG_WEIGHT,
  },
  /** 对应 `UserMessage.module.css:150-155` `.attachmentDetails ul { margin: 4px 0 8px; padding-inline-start: 1.4em }` */
  detailsList: {
    marginTop: DETAILS_LIST_MARGIN_TOP,
    marginBottom: DETAILS_LIST_MARGIN_BOTTOM,
    paddingLeft: DETAILS_LIST_INDENT,
  },
  /** 同上 `.attachmentDetails p { margin: 4px 0 8px }` */
  detailsParagraph: {
    marginTop: DETAILS_LIST_MARGIN_TOP,
    marginBottom: DETAILS_LIST_MARGIN_BOTTOM,
  },
  /**
   * 对应旧版 `UserMessage.module.css:79-89` `.editor`：
   * `width: 100%` / `box-sizing: border-box` / `border-radius: 22px` / `overflow: hidden`
   * （底色与 `box-shadow` 由 token 在渲染时给）。
   */
  liquidBubbleShadowWrap: {
    flexShrink: 1,
  },
  liquidBubbleContent: {
    zIndex: 1,
  },
  fileCardLiquidRow: {
    zIndex: 1,
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
  },
  editorWrap: {
    width: '100%',
    borderRadius: EDITOR_RADIUS,
  },
  editor: {
    width: '100%',
    borderRadius: EDITOR_RADIUS,
    overflow: 'hidden',
  },
  /**
   * 对应旧版 `UserMessage.module.css:88-107` `.textarea`：
   * `display: block; width: 100%; box-sizing: border-box; min-height: 44px; max-height: 202px;
   *  padding: 10px 16px; border: none; outline: none; resize: none; background: transparent`
   *
   * `border` / `resize` 在 RN 的 `TextInput` 上不存在；但 **`outline` 不是**（#202 更正）：
   * react-native-web 把 `TextInput` 落成 `<textarea>`，浏览器默认聚焦框照画
   * （Chrome 的 `outline: auto` 是 1px 黑 `rgb(16,16,16)`，且对 `auto` 忽略宽度）——
   * 这就是用户截图里那圈黑色实线的来源。同一个坑 `ChatComposer` 踩过（#169），
   * 那边已经是 `outlineWidth: 0` + `outlineStyle: 'none'`，这里补齐同两条，口径一致。
   * 原生端没有 outline，两条属性不生效。
   */
  textarea: {
    width: '100%',
    minHeight: TEXTAREA_MIN_HEIGHT,
    maxHeight: TEXTAREA_MAX_HEIGHT,
    paddingVertical: TEXTAREA_PADDING_VERTICAL,
    paddingHorizontal: TEXTAREA_PADDING_HORIZONTAL,
    backgroundColor: 'transparent',
    // 见上：RNW 聚焦时 `outline-style: auto`，只写宽度不够，必须显式 `none`
    outlineWidth: 0,
    outlineStyle: 'none' as 'solid',
  },
  /**
   * 对应旧版 `UserMessage.module.css:109-115` `.editorActions`：
   * `display: flex; justify-content: flex-end; gap: 8px; margin: 6px 10px 10px`
   */
  editorActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    marginTop: EDITOR_ACTIONS_MARGIN_TOP,
    marginHorizontal: EDITOR_ACTIONS_MARGIN_HORIZONTAL,
    marginBottom: EDITOR_ACTIONS_MARGIN_BOTTOM,
  },
})
