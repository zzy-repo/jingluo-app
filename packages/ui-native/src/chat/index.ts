// 模块复刻 4：助手回答的「回复区」——思考 / 工具步骤时间线、首字等待占位、断流与错误提示条、
// 来源摘要胶囊、底部动作行。逐属性对表旧版三份 CSS：
// `messages/ReplyArea.module.css`(322) + `messages/thinking.markdown.css`(99) +
// `messages/AssistantMessage.module.css`(305)。全部**受控**（折叠态 / 上游原文折叠可由 props 覆盖），
// 因此 ChatWorkbench 侧仍然零 `useState`。
export {
  ReplyArea,
  AssistantWait,
  AssistantNotice,
  AssistantSourceSummary,
  AssistantActionRow,
  CopyActionButton,
  resolveThinkingMarkdown,
  type ReplyAreaProps,
  type ReplyAreaStep,
  type ReplyAreaTitle,
  type ReplyPageLink,
  type ReplyPatternChip,
  type ReplyToolStatus,
  type ReplyNoticeTone,
  type ReplyNoticeAction,
  type AssistantWaitProps,
  type AssistantNoticeProps,
  type AssistantSourceSummaryProps,
  type AssistantActionRowProps,
  type AssistantActionButton,
  type ThinkingMarkdownTokens,
} from './ReplyArea.js'
export { MessageList, type MessageListProps, type MessageListItem, type MessageScrollState } from './MessageList.js'
// 朗读按钮 loading / playing 两态的动画竖条（旧版 `messages/ReadingBars.tsx` + 同名 CSS 复刻）。
// Issue #78 的动作行「朗读」要用它，之前只在本包内部被 `VoiceButton` 用到、没有对外导出。
export { ReadingBars, type ReadingBarsProps } from './ReadingBars.js'
// 输入框上方的「回到底部」小圆钮（旧版 `session/ScrollToBottomButton.module.css`(73) 逐属性复刻）
export { ScrollToBottomButton, type ScrollToBottomButtonProps } from './ScrollToBottomButton.js'
export { MessageBubble, type MessageBubbleProps, type MessageRole, type MessageStatus } from './MessageBubble.js'
export { StreamCursor, type StreamCursorProps } from './StreamCursor.js'
export { Composer, type ComposerProps } from './Composer.js'
// 模块复刻 6：输入区三件——语音键三态（`chatInput/VoiceButton.module.css`(186) 逐属性复刻）、
// 录音频谱（`chatInput/Spectrum.module.css`(34)）、拖拽遮罩（`chatInput/DragMask.module.css`(42)）。
export { VoiceButton, type VoiceButtonProps, type VoiceInputStatus } from './VoiceButton.js'
export { Spectrum, type SpectrumProps } from './Spectrum.js'
export { DragMask, type DragMaskProps } from './DragMask.js'
export {
  JUMP_TO_BOTTOM_THRESHOLD_PX,
  distanceFromBottom,
  isAnchoredToBottom,
  readScrollMetrics,
  type ScrollEventLike,
  type ScrollMetrics,
} from './scrollLock.js'
// W14-04：聊天富内容的工具条与入口（代码块行号 / 换行 / 复制 / 下载、公式复制、附件三态、分支确认弹层）。
// 这些组件全部**受控**：状态在 `apps/mobile/src/presentation/chat/chatRichViewModel.ts` 里算，
// 组件只画，避免「界面显示开、实际按关渲染」的错位。
export { CopyChip, type CopyChipProps } from './CopyChip.js'
export {
  CodeBlockCard,
  type CodeBlockCardProps,
  type CodeBlockLabels,
  type CodeBlockLine,
} from './CodeBlockCard.js'
export { InlineMathText, type InlineMathTextProps } from './InlineMathText.js'
export { AttachmentChip, type AttachmentChipPhase, type AttachmentChipProps } from './AttachmentChip.js'
// 模块复刻 5：文档附件卡片 + 文件类型图标。逐属性对表旧版
// `files/FileCard.module.css`(255) + `files/FileIcon.tsx`(133)，角标来自
// `attachments/Attachments.module.css:52-73` `.warnCorner`。
export {
  FileCard,
  FileCardWarnCorner,
  fileCardDescription,
  formatFileSize,
  FILE_CARD_MIN_HEIGHT,
  FILE_CARD_WIDTH,
  type FileCardProps,
  type FileCardStatus,
} from './FileCard.js'
export {
  FileIcon,
  fileExtensionOf,
  fileIconKindOf,
  FILE_ICON_SIZE,
  type FileIconKind,
  type FileIconProps,
} from './FileIcon.js'
export { useComposerVisualState, type ComposerVisualState } from './useComposerVisualState.js'
export { BranchFromHereSheet, type BranchFromHereSheetProps } from './BranchFromHereSheet.js'
export { CHAT_TOOL_IDS, attachmentPanelPhotoId, codeGutterId, codeLineId } from './chatToolIds.js'
export {
  calculateComposerMinHeight,
  calculateComposerMaxHeight,
  calculateEffectiveComposerHeight,
  isComposerContentOverMax,
  COMPOSER_LINE_HEIGHT,
  COMPOSER_INPUT_PADDING_VERTICAL,
  COMPOSER_MIN_LINES,
  COMPOSER_MAX_LINES,
  COMPOSER_CHAT_AREA_MAX_RATIO,
} from './composerHeight.js'
