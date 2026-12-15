import { useUiTheme } from '@jingluo/ui-native'
import { ClassicChatWorkbench } from './ChatWorkbenchClassic.js'
import { ChatGlassViewport } from '../../shell/adapters/glassSurfaceAdapter.js'
import Reanimated, { Easing as ReanimatedEasing, useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from 'react-native-reanimated'
import type { ReactElement, ReactNode } from 'react'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { ActivityIndicator, Animated, LayoutAnimation, Platform, Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native'
import { GestureDetector } from 'react-native-gesture-handler'
import { FlashList, type FlashListRef, type ListRenderItemInfo } from '@shopify/flash-list'
import {
  AppText,
  AssistantActionRow,
  AssistantNotice,
  AssistantSourceSummary,
  AssistantWait,
  ChatBubble,
  CopyActionButton,
  IconButton,
  IconEditOutline16,
  ReplyArea,
  ScrollToBottomButton,
  TEST_IDS,
  isDomHost,
  itemTestId,
  pickTokens,
  testId,
  useChatPreferences,
  liquidGlassRimStyle,
  useTokens,
  type ChatBubbleProps,
  type ChatPreferences,
  type ErrorStateAction,
  type ErrorStateUpstream,
  type ReplyAreaStep,
  type ReplyAreaTitle,
  type ReplyNoticeAction,
  type ReplyNoticeTone,
} from '@jingluo/ui-native'
import { Toast } from '@jingluo/ui-native/components'
import { DEFAULT_CONTEXT_ENHANCEMENT_MODE, type ContextEnhancementMode } from '@jingluo/contracts/contextMode'
import { translateUntrusted } from './chatI18n.js'
import { createMessageScrollFollow } from './messageScrollFollow.js'
import { recentBugDiagnostics } from '../../shell/recentBugDiagnostics.js'
import type { AttachmentTrayProps } from './AttachmentTray.js'
import { BranchFromHereDialog, BranchFromHereEntry, type BranchCreationResult } from './BranchFromHereDialog.js'
import { BranchSwitcher } from './BranchSwitcher.js'
import { ChatCompactionBarHost } from './ChatCompactionBarHost.js'
import { AttachmentPanelDismissRegion } from './attachmentPanelOutsideDismiss.js'
import { ChatComposer, type ChatComposerAttachmentPanelProps, type ChatComposerProps } from './ChatComposer.js'
import { ChatKeyboardViewport } from './ChatKeyboardViewport.js'
import { ContextTrimNotice, type ContextTrimNoticeProps } from './ContextTrimNotice.js'
import {
  createMessageTokenUsageSheetController,
  MessageTokenUsageSheetHost,
  MessageTokenUsageTrigger,
  type MessageTokenUsageEntryProps,
} from './MessageTokenUsageEntry.js'
import {
  ForcedUpdateEmptyCard,
  ForcedUpdateSessionBanner,
  type ForcedUpdateUiState,
} from './ForcedUpdatePrompt.js'
import { RichMessageBody, type RichCopyPayload } from './RichMessageBody.js'
import { SessionLoadingIndicator } from './SessionLoadingIndicator.js'
import { ChatErrorLine, StructuredErrorBanner, type ChatWorkbenchStructuredError } from './StructuredErrorBanner.js'
import { ThinkingPreview } from './ThinkingPreview.js'
import { WhaleFallRichBody } from './WhaleFallRichBody.js'
import { copyChatTextWithoutPort } from './chatClipboard.js'
import { humanizeChatError, type ChatErrorText, type ChatErrorTier } from './chatErrorText.js'
import { caveatBottomPadding, uncoveredBottomInset } from './chatKeyboardInset.js'
import { dismissKeyboard, isSoftwareKeyboardVisible, listKeyboardDismissMode, supportsNativeDrawerSwipe, usesWebChatRenderer } from './chatPlatformAdapter.js'
import type { ChatScreenActions, ChatScreenCore } from './chatScreenCore.js'
import { branchChipOf, type ChatSession, type ComposerBlockedReason, type WorkbenchView } from './chatScreenModel.js'
import { CHAT_WORKBENCH_IDS, chatInterruptedRowId } from '@jingluo/ui-native/testIDs'
import type { MessageItemView } from './chatViewModel.js'
import { useVoiceEntryVisible } from './chatVoiceEntry.js'
import { interruptedCharsOf } from './checkpointRecovery.js'
import { computeEditingEnsureVisibleOffset } from './editingViewportAnchor.js'
import { createKeyboardViewportFollow } from './keyboardViewportFollow.js'
import type { useChatDrawerTransition } from './useChatDrawerTransition.js'
import { useAvailableChatHeight, useChatHistoryWindow } from './useChatHistoryWindow.js'
import { BOTTOM_REVEAL_FADE_MS, useBottomAnchorEligibility, useInitialBottomReady, useSessionListResetKey } from './useInitialBottomReady.js'
import { useChatReplyExtras, type UseChatReplyExtrasInput } from './useChatReplyExtras.js'
import type { CompactionBarPorts } from './useCompactionBar.js'
import { V1_UI_COPY } from './v1UiCopy.js'
import { isWhaleFallRendererEnabled } from './whalefall/rendererFeatureFlag.js'

const WHALEFALL_VIEWABILITY_CONFIG = {
  viewAreaCoveragePercentThreshold: 0.1,
  minimumViewTime: 0,
} as const
const metrics = pickTokens('light')

const SEND_BLOCK_TOAST_MS = 3000
const SEND_BLOCK_TOAST_ACTION_MS = 8000

const toastDurationOf = (message: string, hasAction: boolean): number => {
  if (hasAction) return SEND_BLOCK_TOAST_ACTION_MS
  const byLength = Math.max(SEND_BLOCK_TOAST_MS, message.trim().length * 90)
  return Math.min(SEND_BLOCK_TOAST_ACTION_MS, byLength)
}

export interface ChatWorkbenchLabels {
  readonly placeholder: string
  readonly send: string
  readonly stop: string
  readonly streaming: string
  readonly empty: string
  readonly emptyHint: string
  readonly jumpToBottom: string
  readonly scrollToBottomHasNew?: string
  readonly blockedIme: string
  readonly blockedStreaming: string
  readonly blockedEmpty: string
  readonly blockedAssembly: string
  readonly blockedSession: string
  readonly errorTitle: string
  readonly retry: string
  readonly branchPrev: string
  readonly branchNext: string
  readonly failed: string
  readonly interruptedPrefix: string
  readonly interruptedSuffix: string
  readonly tokenUsage?: string
  readonly tokenUsageUnavailable?: string
  readonly tokenUsagePending?: string
  readonly tokenUsageInput?: string
  readonly tokenUsageOutput?: string
  readonly tokenUsageTotal?: string
  readonly tokenUsageCacheRead?: string
  readonly tokenUsageCacheWrite?: string
  readonly tokenUsageClose?: string
  readonly greeting?: string
  readonly caveat?: string
  readonly thinking?: string
  readonly search?: string
  readonly attachLabel?: string
  readonly voiceLabel?: string
  readonly attachUnavailable?: string
  readonly voiceUnavailable?: string
  readonly thinkingHint?: string
  readonly searchHint?: string
  readonly copyMessage?: string
  readonly editMessage?: string
  readonly regenerate?: string
  readonly continueGenerating?: string
  readonly cancelEdit?: string
  readonly editInput?: string
  readonly loadOlderMessages?: string
  readonly loadOlderMessagesRemaining?: string
  readonly loadingOlderMessages?: string
  readonly loadOlderMessagesRetry?: string
}

export interface ChatWorkbenchBranchDialogProps {
  readonly visible: boolean
  readonly session: ChatSession
  readonly atMessageId: string
  readonly createBranch: (input: { readonly sessionId: string; readonly atMessageId: string }) => Promise<BranchCreationResult>
  readonly onCreated: (sessionId: string) => void
  readonly onCancel: () => void
}

const ChatDrawerDragRegion = ({ pan, children, onHeightChange }: {
  pan: ReturnType<ReturnType<typeof useChatDrawerTransition>['makePan']> | undefined
  children: ReactNode
  onHeightChange: (height: number) => void
}) => {
  const surface = <View collapsable={false} style={styles.listWrap} onLayout={(event) => onHeightChange(event.nativeEvent.layout.height)}>{children}</View>
  return pan === undefined || !supportsNativeDrawerSwipe() ? surface : <GestureDetector gesture={pan}>{surface}</GestureDetector>
}

export interface ChatErrorFeedbackContext {
  readonly messageId?: string | null
  readonly requestId: string | null
  readonly errorTier: ChatErrorTier | null
  readonly errorCode?: string | null
  readonly upstreamSummary?: string | null
}

export interface ChatWorkbenchProps {
  readonly backdropSlot?: ReactNode
  readonly headerSlot?: ReactNode
  readonly core?: ChatScreenCore
  readonly liveReplyOptions?: Pick<UseChatReplyExtrasInput, 'thinkingDisplay' | 'noticeHandlers'>
  readonly availableWidth?: number
  readonly enterKeyMode?: ChatComposerProps['enterKeyMode']
  readonly drawerPan?: ReturnType<typeof useChatDrawerTransition>['makePan']
  readonly drawerSwipeEnabled?: boolean
  readonly view: WorkbenchView
  readonly historySessionId?: string | null
  readonly loadOlderHistoryPage?: () => Promise<readonly MessageItemView[]>
  readonly historyTargetMessageId?: string | null
  readonly readRecordedUsage?: import('./MessageTokenUsageEntry.js').MessageTokenUsageEntryProps['readRecordedUsage']
  readonly usagePricingFor?: (messageId: string) => import('./MessageTokenUsageEntry.js').MessageTokenUsageEntryProps['pricing']
  readonly labels: ChatWorkbenchLabels
  readonly insets: { readonly top: number; readonly bottom: number }
  readonly keyboardVisible?: boolean
  readonly actions: ChatScreenActions
  readonly richText?: boolean
  readonly onCopyText?: (payload: RichCopyPayload) => void
  readonly onCopyMessage?: (text: string) => void
  readonly onCopyDiagnostics?: (text: string) => void
  readonly preferences?: ChatPreferences
  readonly onDownloadCode?: (payload: { readonly fileName: string; readonly text: string }) => void
  readonly onRequestBranchFromHere?: (messageId: string) => void
  readonly branchDialog?: ChatWorkbenchBranchDialogProps | null
  readonly attachmentTray?: AttachmentTrayProps
  readonly modelPicker?: ReactNode
  readonly resolveImagePreview?: ChatBubbleProps['resolveImagePreview']
  readonly attachmentPanel?: ChatComposerAttachmentPanelProps
  readonly replyExtras?: (messageId: string) => ChatWorkbenchReplyExtras | null
  readonly onToggleReplyExpanded?: (messageId: string, next: boolean) => void
  readonly transparentBackground?: boolean
  readonly renderReadAloud?: (messageId: string, text: string) => ReactNode
  readonly voice?: ChatWorkbenchVoiceProps | null
  readonly onOpenSettingsAccount?: () => void
  readonly onOpenModels?: () => void
  readonly onOpenModelPicker?: () => void
  readonly onOpenSettingsData?: () => void
  readonly onOpenWallet?: () => void
  readonly onOpenFeedback?: (context: ChatErrorFeedbackContext) => void
  readonly managedBillingChannel?: boolean
  readonly onTelemetry?: (event: string, detail: Readonly<Record<string, unknown>>) => void
  readonly scrollToFirstToken?: number
  readonly compaction?: CompactionBarPorts | null
  readonly enhancementMode?: ContextEnhancementMode
  readonly contextTrim?: ContextTrimNoticeProps | null
  readonly structuredError?: ChatWorkbenchStructuredError | null
  readonly forcedUpdate?: ForcedUpdateUiState | null
}

export type { ChatWorkbenchStructuredError } from './StructuredErrorBanner.js'

export interface ChatWorkbenchReplyExtras {
  readonly title?: ReplyAreaTitle | null
  readonly steps?: readonly ReplyAreaStep[] | null
  readonly wait?: {
    readonly phaseLabel?: string
    readonly startedAtMs?: number
    readonly formatElapsed?: (seconds: number) => string
    readonly tierLabel?: string
  } | null
  readonly notice?: {
    readonly tone: ReplyNoticeTone
    readonly text: string
    readonly actions?: readonly ReplyNoticeAction[]
    readonly upstreamLabel?: string
    readonly upstream?: string
  } | null
  readonly sources?: {
    readonly label: string
    readonly thumbs?: ReactNode
    readonly active?: boolean
    readonly onPress?: () => void
  } | null
  readonly expanded?: boolean
}

export interface ChatWorkbenchVoiceProps {
  readonly status: 'idle' | 'recording' | 'transcribing'
  readonly seconds?: number
  readonly timerLabel?: string
  readonly stopLabel?: string
  readonly transcribingLabel?: string
  readonly unavailableHint?: string
  readonly onToggle: () => void
  readonly getLevel?: () => number
}

const NO_REPLY_STEPS: readonly ReplyAreaStep[] = Object.freeze([])

const WELCOME_DESKTOP_MIN_WIDTH = 768
const WELCOME_MAX_WIDTH = 840
const WELCOME_MAX_WIDTH_NARROW = 712
const WELCOME_NARROW_MAX_WIDTH = 1023
const GREETING_COMPACT_MAX_WIDTH = 440
const CAVEAT_TYPE = { fontSize: 11, lineHeight: 16, fontWeight: '400' as const }
const CAVEAT_PADDING_VERTICAL = 6
const CAVEAT_BOTTOM_PADDING = CAVEAT_PADDING_VERTICAL
const INPUT_COLUMN_MAX_WIDTH = 840 - 64
const INPUT_COLUMN_MAX_WIDTH_NARROW = 712 - 64
const INPUT_COLUMN_VIEWPORT_GUTTER = 16

const COPY_ID = testId('chat', 'messageCopy')
const EDIT_ID = testId('chat', 'messageEdit')
const REGENERATE_ID = testId('chat', 'messageRegenerate')
const FEEDBACK_ID = TEST_IDS.chat.messageFeedback
const CONTINUE_ID = testId('chat', 'messageContinue')

const NOTICE_SETTINGS_ID = testId('chat', 'noticeSettings')
const NOTICE_MODELS_ID = testId('chat', 'noticeModels')
const NOTICE_TOP_UP_ID = testId('chat', 'noticeTopUp')
const NOTICE_QUOTA_ID = testId('chat', 'noticeQuota')
const NOTICE_UPSTREAM_ID = testId('chat', 'noticeUpstream')

const extractRequestIdFromText = (text: string | undefined): string | null => {
  if (typeof text !== 'string' || text === '') return null
  const match = /(?:请求\s*ID|请求编号|requestId)[：:\s]+([A-Za-z0-9._-]+)/i.exec(text)
  return match?.[1] ?? null
}

interface ChatErrorExitHandlers {
  readonly openModels?: () => void
  readonly openModelPicker?: () => void
  readonly openSettingsData?: () => void
  readonly openWallet?: () => void
}

const chatErrorActionsOf = (card: ChatErrorText, handlers: ChatErrorExitHandlers): readonly ErrorStateAction[] => {
  if (card.action === 'modelPicker' && handlers.openModelPicker !== undefined) {
    return [{ label: '选择其他模型', testID: 'chat-error-select-model', onPress: handlers.openModelPicker }]
  }
  const primary: ErrorStateAction | null =
    card.action === 'models' && handlers.openModels !== undefined
      ? { label: translateUntrusted('openModelsEntry'), testID: NOTICE_MODELS_ID, onPress: handlers.openModels }
      : card.action === 'settings' && handlers.openSettingsData !== undefined
        ? { label: translateUntrusted('openSettingsEntry'), testID: NOTICE_SETTINGS_ID, onPress: handlers.openSettingsData }
        : card.action === 'wallet' && handlers.openWallet !== undefined
          ? { label: translateUntrusted('quotaTopUpEntry'), testID: NOTICE_TOP_UP_ID, onPress: handlers.openWallet }
          : null
  if (primary !== null) return [primary]
  if (card.quotaAction === true && handlers.openWallet !== undefined) {
    return [{ label: translateUntrusted('openQuotaPanel'), testID: NOTICE_QUOTA_ID, onPress: handlers.openWallet }]
  }
  return []
}

const chatErrorUpstreamOf = (card: ChatErrorText): ErrorStateUpstream | undefined => {
  const text = card.upstream ?? card.diagnostics
  if (!text) return undefined
  return { label: V1_UI_COPY.error.technicalToggle, text, testID: NOTICE_UPSTREAM_ID }
}

const blockedLabelOf = (view: WorkbenchView, labels: ChatWorkbenchLabels): string | undefined => {
  const reason: ComposerBlockedReason | null = view.blockedReason
  switch (reason) {
    case 'ime-composing': return labels.blockedIme
    case 'streaming': return labels.blockedStreaming
    case 'empty': return labels.blockedEmpty
    case 'assembly-missing': return labels.blockedAssembly
    case 'session-missing': return view.error === null ? undefined : labels.blockedSession
    default: return undefined
  }
}

export const _useBottomRevealOpacity = (
  bottomReady: boolean,
  reducedMotion = false,
  useNativeDriver = true,
): Animated.Value => {
  const animRef = useRef<Animated.Value | null>(null)
  if (animRef.current === null) {
    animRef.current = new Animated.Value(bottomReady ? 1 : 0)
  }
  const wasReadyRef = useRef(bottomReady)
  if (!bottomReady && wasReadyRef.current) {
    animRef.current.stopAnimation()
    animRef.current.setValue(0)
    wasReadyRef.current = false
  }
  useEffect(() => {
    const anim = animRef.current
    if (!anim) return
    if (!bottomReady) {
      anim.stopAnimation()
      anim.setValue(0)
      wasReadyRef.current = false
      return
    }
    if (!wasReadyRef.current) {
      wasReadyRef.current = true
      if (reducedMotion) {
        anim.setValue(1)
        return
      }
      Animated.timing(anim, {
        toValue: 1,
        duration: BOTTOM_REVEAL_FADE_MS,
        useNativeDriver,
      }).start()
    }
  }, [bottomReady, reducedMotion, useNativeDriver])
  return animRef.current
}

const statusLabelOf = (item: MessageItemView, labels: ChatWorkbenchLabels): string | null => {
  if (item.statusLabel === null || item.status === 'stopped') return null
  return item.status === 'error' ? labels.failed : null
}

interface ViewabilityStore {
  readonly setViewableIds: (next: ReadonlySet<string>, observed?: ReadonlySet<string>) => void
  readonly isRowVisible: (messageId: string, fallbackVisible: boolean) => boolean
  readonly subscribe: (listener: () => void) => () => void
}

const createViewabilityStore = (): ViewabilityStore => {
  let ids: ReadonlySet<string> = new Set()
  const seen = new Set<string>()
  const listeners = new Set<() => void>()
  return {
    setViewableIds(next, observed) {
      let seenChanged = false
      for (const id of next) {
        if (!seen.has(id)) {
          seen.add(id)
          seenChanged = true
        }
      }
      if (observed !== undefined) {
        for (const id of observed) {
          if (!seen.has(id)) {
            seen.add(id)
            seenChanged = true
          }
        }
      }
      if (!seenChanged && ids.size === next.size) {
        let same = true
        for (const id of next) {
          if (!ids.has(id)) {
            same = false
            break
          }
        }
        if (same) return
      }
      ids = next
      for (const listener of Array.from(listeners)) listener()
    },
    isRowVisible: (messageId, fallbackVisible) => (!seen.has(messageId) ? fallbackVisible : ids.has(messageId)),
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

const WhaleFallBodySlot = memo(function WhaleFallBodySlot(props: {
  readonly store: ViewabilityStore
  readonly fallbackVisible: boolean
  readonly messageId: string
  readonly sessionId: string | undefined
  readonly text: string
  readonly streaming: boolean
  readonly initialContentWidth?: number
  readonly onCopy: (payload: RichCopyPayload) => void
  readonly onDownloadCode: (payload: { readonly fileName: string; readonly text: string }) => void
}): ReactElement {
  const getVisible = useCallback(
    () => props.store.isRowVisible(props.messageId, props.fallbackVisible),
    [props.store, props.messageId, props.fallbackVisible],
  )
  const visible = useSyncExternalStore(props.store.subscribe, getVisible, getVisible)
  return (
    <WhaleFallRichBody
      messageId={props.messageId}
      sessionId={props.sessionId}
      text={props.text}
      streaming={props.streaming}
      visible={props.streaming || visible}
      initialContentWidth={props.initialContentWidth}
      onCopy={props.onCopy}
      onDownloadCode={props.onDownloadCode}
    />
  )
})

interface HistoryRowDeps {
  readonly item: MessageItemView
  readonly target: string
  readonly isFirst: boolean
  readonly fallbackVisible: boolean
  readonly chipKey: string
  readonly savedChars: number | null
  readonly extras: ChatWorkbenchReplyExtras | null
  readonly errorBelongsHere: boolean
  readonly failedError: WorkbenchView['error']
  readonly structuredError: ChatWorkbenchStructuredError | null
  readonly canContinueThis: boolean
  readonly streaming: boolean
  readonly streamingThis: boolean
  readonly offline: boolean
  readonly messageRowPadding: number
  readonly useRichBody: boolean
  readonly useWhaleFall: boolean
  readonly sessionId: string | undefined
  readonly managedBillingChannel: boolean | undefined
  readonly hasBranchAction: boolean
  readonly hasFeedbackAction: boolean
  readonly hasReadAloud: boolean
  readonly labels: ChatWorkbenchLabels
  readonly themeSignature: string
  readonly renderRow: () => ReactElement
}

const MemoHistoryRow = memo(
  function HistoryRow(props: HistoryRowDeps): ReactElement {
    return props.renderRow()
  },
  (prev, next) =>
    prev.item === next.item &&
    prev.target === next.target &&
    prev.isFirst === next.isFirst &&
    prev.fallbackVisible === next.fallbackVisible &&
    prev.chipKey === next.chipKey &&
    prev.savedChars === next.savedChars &&
    prev.extras === next.extras &&
    prev.errorBelongsHere === next.errorBelongsHere &&
    (!next.errorBelongsHere || (prev.failedError === next.failedError && prev.structuredError === next.structuredError)) &&
    prev.canContinueThis === next.canContinueThis &&
    prev.streaming === next.streaming &&
    prev.streamingThis === next.streamingThis &&
    prev.offline === next.offline &&
    prev.messageRowPadding === next.messageRowPadding &&
    prev.useRichBody === next.useRichBody &&
    prev.useWhaleFall === next.useWhaleFall &&
    prev.sessionId === next.sessionId &&
    prev.managedBillingChannel === next.managedBillingChannel &&
    prev.hasBranchAction === next.hasBranchAction &&
    prev.hasFeedbackAction === next.hasFeedbackAction &&
    prev.hasReadAloud === next.hasReadAloud &&
    prev.labels === next.labels &&
    prev.themeSignature === next.themeSignature,
)

const ActiveReplyRow = ({ core, item, view, options, render }: {
  core: ChatScreenCore
  item: MessageItemView
  view: WorkbenchView
  options: ChatWorkbenchProps['liveReplyOptions']
  render: (item: MessageItemView, extras: (ChatWorkbenchReplyExtras & { onToggleLiveExpanded?: (next: boolean) => void }) | null) => ReactElement
}): ReactElement => {
  const live = useSyncExternalStore(core.subscribeLiveMessage, core.getLiveMessage, core.getLiveMessage)
  const reasoning = useSyncExternalStore(core.subscribeLiveMessage, core.getLiveReasoning, core.getLiveReasoning)
  const message = live?.id === item.id ? live : item
  const messages = useMemo(() => [message], [message])
  const { replyExtras, onToggleExpanded } = useChatReplyExtras({
    session: view.session,
    streamingMessageId: item.id,
    messages,
    liveReasoning: reasoning,
    ...options,
  })
  const extras = replyExtras(item.id)
  const prevExpandedRef = useRef<boolean | undefined>(extras?.expanded)
  useLayoutEffect(() => {
    if (prevExpandedRef.current !== undefined && extras?.expanded !== undefined && prevExpandedRef.current !== extras.expanded && !usesWebChatRenderer()) {
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut)
    }
    prevExpandedRef.current = extras?.expanded
  }, [extras?.expanded])
  return render(message, extras === null ? null : { ...extras, onToggleLiveExpanded: (next: boolean) => onToggleExpanded(item.id, next) })
}

export function ChatWorkbench(props: ChatWorkbenchProps): ReactNode {
  return useUiTheme() === 'liquid-glass' ? <LiquidGlassChatWorkbench {...props} /> : <ClassicChatWorkbench {...props} />
}

function LiquidGlassChatWorkbench(props: ChatWorkbenchProps): ReactNode {
  const { onCopyText, onDownloadCode } = props
  const richActions = useRef({ onCopyText, onDownloadCode })
  useLayoutEffect(() => {
    richActions.current = { onCopyText, onDownloadCode }
  }, [onCopyText, onDownloadCode])
  const copyRichText = useCallback((payload: RichCopyPayload) => {
    richActions.current.onCopyText?.(payload)
  }, [])
  const downloadRichCode = useCallback((payload: { readonly fileName: string; readonly text: string }) => {
    richActions.current.onDownloadCode?.(payload)
  }, [])
  const tokens = useTokens()
  const view = props.view
  const labels = props.labels
  const listRef = useRef<FlashListRef<MessageItemView> | null>(null)
  const pinned = view.scroll.pinnedToBottom
  const messageCount = view.messages.length
  const editingId = view.editing.messageId
  const editing = editingId !== null
  const editingRef = useRef(editing)
  editingRef.current = editing
  const editingIdRef = useRef<string | null>(editingId)
  editingIdRef.current = editingId
  const usageSheetController = useMemo(() => createMessageTokenUsageSheetController(), [])
  const usagePricingForRef = useRef(props.usagePricingFor)
  usagePricingForRef.current = props.usagePricingFor
  const openUsageSheet = useCallback(
    (target: MessageTokenUsageEntryProps) => {
      const resolvedPricing = target.pricing ?? usagePricingForRef.current?.(target.messageId)
      usageSheetController.open(
        resolvedPricing === undefined ? target : { ...target, pricing: resolvedPricing },
      )
    },
    [usageSheetController],
  )
  const {
    historyStart,
    visibleMessages,
    loadOlderHistory,
    revealAllHistory,
    revealingAll,
    hasMoreHistory,
    loadingOlder,
    olderLoadError,
    hiddenOlderCount,
  } = useChatHistoryWindow(
    view.messages,
    props.historySessionId,
    props.loadOlderHistoryPage,
    !view.historyPreview,
  )
  const visibleMessagesRef = useRef(visibleMessages)
  visibleMessagesRef.current = visibleMessages
  const listKey = useSessionListResetKey(props.historySessionId, messageCount)
  const { visible: bottomReady, notifyBottomSettled } = useInitialBottomReady(
    listKey,
    pinned && !revealingAll,
    visibleMessages.length,
  )
  const visibleReplies = useRef(new Map<string, {
    read: () => string
    wait: (canonicalText: string) => Promise<void>
  }>())
  const registerVisibleReply = useCallback((
    messageId: string,
    read: () => string,
    _isDraining: () => boolean,
    wait: (canonicalText: string) => Promise<void>,
  ) => {
    const entry = { read, wait }
    visibleReplies.current.set(messageId, entry)
    return () => {
      if (visibleReplies.current.get(messageId) === entry) visibleReplies.current.delete(messageId)
    }
  }, [])
  const setPresentationWaiter = props.actions.setPresentationWaiter
  const streamingMessageId = view.streamingMessageId
  const activePresentationMessageId = useRef<string | null>(streamingMessageId)
  activePresentationMessageId.current = streamingMessageId
  useLayoutEffect(() => {
    if (streamingMessageId === null || setPresentationWaiter === undefined) return
    setPresentationWaiter((canonicalText) =>
      visibleReplies.current.get(streamingMessageId)?.wait(canonicalText) ?? Promise.resolve(),
    )
    return () => {
      if (activePresentationMessageId.current === streamingMessageId) setPresentationWaiter(null)
    }
  }, [setPresentationWaiter, streamingMessageId])
  const stop = () => {
    const visible = streamingMessageId === null ? undefined : visibleReplies.current.get(streamingMessageId)
    if (visible === undefined) props.actions.stop()
    else props.actions.stop(visible.read())
  }
  const draggingRef = useRef(false)
  const momentumRef = useRef(false)
  const lastScrollOffsetRef = useRef<number | null>(null)
  const scrollNativeEnd = useCallback(() => {
    const scroller = listRef.current?.getNativeScrollRef() as
      | {
          readonly scrollToEnd?: (params?: { readonly animated?: boolean }) => void
          scrollTop?: number
          readonly scrollHeight?: number
          readonly clientHeight?: number
        }
      | null
      | undefined
    if (!scroller) return
    if (typeof scroller.scrollToEnd === 'function') {
      scroller.scrollToEnd({ animated: false })
    } else if (typeof scroller.scrollTop === 'number' && typeof scroller.scrollHeight === 'number') {
      scroller.scrollTop = Math.max(0, scroller.scrollHeight - (scroller.clientHeight ?? 0))
    }
  }, [])
  const scrollToBottomImmediate = useCallback(() => {
    listRef.current?.scrollToEnd({ animated: false })
    scrollNativeEnd()
  }, [scrollNativeEnd])
  const messageFollow = useMemo(() => createMessageScrollFollow(
    (callback) => requestAnimationFrame(callback),
    (frame) => cancelAnimationFrame(frame),
    () => {
      if (!editingRef.current && !draggingRef.current && !momentumRef.current && !scrollingToFirstRef.current) {
        scrollToBottomImmediate()
      }
    },
  ), [scrollToBottomImmediate])
  useLayoutEffect(() => messageFollow.cancel, [messageFollow])
  useLayoutEffect(() => {
    messageFollow.syncPinned(pinned && !editing)
    if (!editing) messageFollow.request()
  }, [messageFollow, pinned, editing, messageCount])
  const keyboardFollow = useMemo(() => createKeyboardViewportFollow(() => {
    listRef.current?.scrollToEnd({ animated: false })
  }), [])
  useLayoutEffect(() => keyboardFollow.cancel, [keyboardFollow, props.historySessionId])
  useEffect(() => {
    if (messageCount === 0) keyboardFollow.cancel()
  }, [keyboardFollow, messageCount])
  const onInputActivate = () => {
    if (editingRef.current) return
    if (messageCount > 0 && !isSoftwareKeyboardVisible()) keyboardFollow.request(pinned)
  }
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const width = props.availableWidth ?? windowWidth
  const reducedMotion = useReducedMotion() === true
  const isSessionMissingLoading = view.blockedReason === 'session-missing' && !view.historyPreview
  const listReadyToShow = !isSessionMissingLoading && (visibleMessages.length > 0 || bottomReady)
  const listOpacity = useSharedValue(listReadyToShow ? 1 : 0)
  const prevListKeyRef = useRef(listKey)
  useLayoutEffect(() => {
    const keyChanged = prevListKeyRef.current !== listKey
    prevListKeyRef.current = listKey
    if (!listReadyToShow) {
      listOpacity.value = 0
      return
    }
    if (!editingRef.current && pinnedRef.current && visibleMessages.length > 0) {
      scrollToBottomImmediate()
    }
    if (reducedMotion) {
      listOpacity.value = 1
      return
    }
    if ((keyChanged && visibleMessages.length > 0) || listOpacity.value < 0.88) {
      listOpacity.value = 0.88
    }
    listOpacity.value = withTiming(1, {
      duration: BOTTOM_REVEAL_FADE_MS,
      easing: ReanimatedEasing.out(ReanimatedEasing.cubic),
    })
  }, [listKey, listOpacity, listReadyToShow, reducedMotion, scrollToBottomImmediate, visibleMessages.length])
  const listRevealStyle = useAnimatedStyle(() => {
    'worklet'
    return {
      opacity: listOpacity.value,
    }
  }, [listOpacity])
  const viewportInsetsRef = useRef({ top: 0, bottom: 0 })
  const listBottomPadEstimate = view.empty ? 0 : (viewportInsetsRef.current.bottom > 0 ? viewportInsetsRef.current.bottom : 134) + tokens.space.xl
  const { canAnchorFromBottom, reportListMetrics } = useBottomAnchorEligibility(
    listKey,
    visibleMessages.length,
    windowHeight,
    listBottomPadEstimate,
  )
  const prevEditingLayoutRef = useRef(editing)
  useLayoutEffect(() => {
    if (prevEditingLayoutRef.current !== editing) {
      prevEditingLayoutRef.current = editing
      if (!reducedMotion && !usesWebChatRenderer()) {
        LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut)
      }
    }
  }, [editing, reducedMotion])
  const fallbackChatHeight = Math.max(300, windowHeight - (props.insets?.top ?? 0) - (props.insets?.bottom ?? 0) - 120)
  const { availableChatHeight, onRegionHeightChange } = useAvailableChatHeight(fallbackChatHeight)
  const regionHeightRef = useRef(0)
  const ensureEditingFrameRef = useRef<number | null>(null)
  const lastComposerHeightRef = useRef<number>(0)
  const pinnedRef = useRef(pinned)
  pinnedRef.current = pinned
  const ensureEditingVisible = useCallback(() => {
    const targetId = editingIdRef.current
    if (targetId === null || draggingRef.current || momentumRef.current) return
    const list = listRef.current
    if (list === null || list === undefined) return
    const index = visibleMessagesRef.current.findIndex((item) => item.id === targetId)
    if (index < 0) return
    const layout = list.getLayout(index)
    if (layout === undefined) return
    const windowHeight = list.getWindowSize().height
    const insetsNow = viewportInsetsRef.current
    const usableWindowHeight = Math.max(120, windowHeight - insetsNow.top - insetsNow.bottom)
    const viewportHeight = regionHeightRef.current > 0 ? Math.min(usableWindowHeight, regionHeightRef.current) : usableWindowHeight
    const nextOffset = computeEditingEnsureVisibleOffset({
      itemTop: Math.max(0, layout.y + list.getFirstItemOffset() - insetsNow.top),
      itemHeight: layout.height,
      scrollOffset: list.getAbsoluteLastScrollOffset(),
      viewportHeight,
    })
    if (nextOffset !== null) {
      list.scrollToOffset({ offset: nextOffset, animated: false })
    }
  }, [])
  const scheduleEnsureEditingVisible = useCallback(() => {
    if (editingIdRef.current === null) return
    if (ensureEditingFrameRef.current !== null) cancelAnimationFrame(ensureEditingFrameRef.current)
    ensureEditingFrameRef.current = requestAnimationFrame(() => {
      ensureEditingFrameRef.current = null
      ensureEditingVisible()
    })
  }, [ensureEditingVisible])
  useEffect(() => () => {
    if (ensureEditingFrameRef.current !== null) {
      cancelAnimationFrame(ensureEditingFrameRef.current)
      ensureEditingFrameRef.current = null
    }
  }, [])
  useEffect(() => {
    if (editing) {
      keyboardFollow.cancel()
      scheduleEnsureEditingVisible()
    } else if (ensureEditingFrameRef.current !== null) {
      cancelAnimationFrame(ensureEditingFrameRef.current)
      ensureEditingFrameRef.current = null
    }
  }, [editing, keyboardFollow, scheduleEnsureEditingVisible])
  useEffect(() => {
    if (editing && props.keyboardVisible === true) scheduleEnsureEditingVisible()
  }, [editing, props.keyboardVisible, scheduleEnsureEditingVisible])
  const handleDragRegionHeightChange = (rawHeight: number) => {
    reportListMetrics({ viewportHeight: rawHeight })
    const insetsNow = viewportInsetsRef.current
    const height = Math.max(240, rawHeight - insetsNow.top - insetsNow.bottom)
    regionHeightRef.current = height
    onRegionHeightChange(height)
    if (editingRef.current) {
      keyboardFollow.cancel()
      scheduleEnsureEditingVisible()
      return
    }
    keyboardFollow.layout(height)
  }
  const handleListContentSizeChange = (_width: number, height: number): void => {
    reportListMetrics({ contentHeight: height })
    if (editingRef.current) {
      notifyBottomSettled()
      scheduleEnsureEditingVisible()
      return
    }
    if (pinnedRef.current && !draggingRef.current && !momentumRef.current && !scrollingToFirstRef.current) {
      scrollNativeEnd()
      notifyBottomSettled()
    }
    messageFollow.contentSizeChanged(height)
  }
  const handleComposerHeightChange = (height: number) => {
    const grew = height > lastComposerHeightRef.current
    lastComposerHeightRef.current = height
    if (editingRef.current) {
      scheduleEnsureEditingVisible()
      return
    }
    if (grew && pinnedRef.current && !draggingRef.current && !momentumRef.current) {
      requestAnimationFrame(() => {
        if (!editingRef.current && pinnedRef.current && !draggingRef.current && !momentumRef.current) {
          listRef.current?.scrollToEnd({ animated: false })
        }
      })
    }
  }
  const caveatSafeArea = caveatBottomPadding(props.keyboardVisible === true, props.insets.bottom)
  const domBottomSafeArea = uncoveredBottomInset(props.keyboardVisible === true, props.insets.bottom)
  const canDragDrawer = props.drawerSwipeEnabled === true && view.editing.messageId === null
  const pan = useMemo(() => props.drawerPan?.(1, canDragDrawer), [props.drawerPan, canDragDrawer])
  const voiceEntry = useVoiceEntryVisible()

  const sendBlock = view.sendBlock
  const dismissSendBlock = props.actions.dismissSendBlock
  const submitComposer = (): void => {
    props.actions.submit(() => { dismissKeyboard() })
  }
  useEffect(() => {
    if (sendBlock === null) return
    const ms = toastDurationOf(sendBlock.message, sendBlock.actionLabel !== null)
    const timer = setTimeout(dismissSendBlock, ms)
    return () => clearTimeout(timer)
  }, [sendBlock, dismissSendBlock])

  const messageRowPadding =
    width <= tokens.layout.messageListNarrowMaxWidth
      ? tokens.layout.messageListPaddingHorizontalNarrow
      : tokens.layout.messageListPaddingHorizontal
  const ownPreferences = useChatPreferences()
  const prefs = props.preferences ?? ownPreferences

  const copyMessage = (text: string): void => {
    if (props.onCopyMessage !== undefined) {
      props.onCopyMessage(text)
      return
    }
    void copyChatTextWithoutPort(text)
  }
  const copyDiagnosticDetail = (text: string): void => {
    if (props.onCopyDiagnostics !== undefined) {
      props.onCopyDiagnostics(text)
      return
    }
    if (props.onCopyMessage !== undefined) {
      props.onCopyMessage(text)
      prefs.showNotice(translateUntrusted('copied'))
      return
    }
    void copyChatTextWithoutPort(text).then((copied) => {
      if (copied) prefs.showNotice(translateUntrusted('copied'))
    })
  }

  const inputColumnMaxWidth = width <= tokens.layout.messageListNarrowMaxWidth ? INPUT_COLUMN_MAX_WIDTH_NARROW : INPUT_COLUMN_MAX_WIDTH
  const enhancementMode: ContextEnhancementMode = props.enhancementMode ?? DEFAULT_CONTEXT_ENHANCEMENT_MODE
  const contextTrim = props.contextTrim ?? null
  const structuredError = view.streaming ? null : (props.structuredError ?? null)

  useLayoutEffect(() => {
    if (!editingRef.current && pinnedRef.current && !draggingRef.current && !momentumRef.current && visibleMessages.length > 0) {
      scrollToBottomImmediate()
    }
  }, [messageCount, props.historySessionId, visibleMessages.length, scrollToBottomImmediate])

  const handledScrollToFirst = useRef(0)
  const scrollingToFirstRef = useRef(false)
  useEffect(() => {
    const token = props.scrollToFirstToken ?? 0
    if (token <= handledScrollToFirst.current) return
    handledScrollToFirst.current = token
    let cancelled = false
    let frame1: number | undefined
    let frame2: number | undefined
    let releaseTimer: ReturnType<typeof setTimeout> | undefined
    scrollingToFirstRef.current = true
    void Promise.resolve(revealAllHistory()).finally(() => {
      if (cancelled) return
      frame1 = requestAnimationFrame(() => {
        frame2 = requestAnimationFrame(() => {
          if (cancelled) return
          listRef.current?.scrollToOffset({ offset: 0, animated: !reducedMotion })
          releaseTimer = setTimeout(() => { scrollingToFirstRef.current = false }, 300)
        })
      })
    })
    return () => {
      cancelled = true
      scrollingToFirstRef.current = false
      if (frame1 !== undefined) cancelAnimationFrame(frame1)
      if (frame2 !== undefined) cancelAnimationFrame(frame2)
      if (releaseTimer !== undefined) clearTimeout(releaseTimer)
    }
  }, [props.scrollToFirstToken, revealAllHistory])

  const assemblyReady = view.assembly.ready
  const recoveryKind = view.recovery.kind
  useEffect(() => {
    if (!assemblyReady) recentBugDiagnostics.record('chatAssemblyUnavailable')
  }, [assemblyReady])
  useEffect(() => {
    if (recoveryKind === 'failed') recentBugDiagnostics.record('chatCheckpointReadFailed')
  }, [recoveryKind])

  const isEmpty = view.empty
  const failedMessageId = (() => {
    for (let index = view.messages.length - 1; index >= 0; index -= 1) {
      const message = view.messages[index]
      if (message?.role === 'assistant') {
        return message.status === 'error' ? message.id : null
      }
    }
    return null
  })()
  const failedError = view.streaming ? null : (
    view.error ?? (failedMessageId === null ? null : (view.messages.find((message) => message.id === failedMessageId)?.error ?? null))
  )
  const errorBelongsToMessage = failedMessageId !== null && (failedError !== null || structuredError !== null)
  const errorCard = failedError === null ? null : humanizeChatError(failedError)
  const errorRetryable = errorCard?.tier === 'insufficientBalance' ? false : (failedError?.retryable ?? false)
  let activeErrorMessageId: string | null = failedMessageId
  const errorActions = (card: ChatErrorText | null): readonly ErrorStateAction[] => {
    const targetMessageId = activeErrorMessageId ?? failedMessageId ?? null
    const base = card === null
      ? []
      : chatErrorActionsOf(card, {
          ...(props.onOpenModels === undefined ? {} : { openModels: props.onOpenModels }),
          ...(props.onOpenModelPicker === undefined ? {} : { openModelPicker: props.onOpenModelPicker }),
          ...(props.onOpenSettingsData === undefined ? {} : { openSettingsData: props.onOpenSettingsData }),
          ...(props.onOpenWallet === undefined ? {} : { openWallet: props.onOpenWallet }),
        })
    if (props.onOpenFeedback === undefined) return base
    const feedbackHandler = props.onOpenFeedback
    const requestId =
      structuredError?.requestId ??
      extractRequestIdFromText(card?.upstream ?? card?.diagnostics ?? failedError?.detail)
    const feedbackAction: ErrorStateAction = {
      label: translateUntrusted('wallet.reportProblem'),
      testID: CHAT_WORKBENCH_IDS.errorFeedback,
      onPress: () =>
        feedbackHandler({
          messageId: targetMessageId,
          requestId,
          errorTier: card?.tier ?? structuredError?.errorTier ?? null,
          errorCode: failedError?.code ?? null,
          upstreamSummary: structuredError?.upstreamSummary ?? card?.upstream ?? card?.diagnostics ?? null,
        }),
    }
    return [...base, feedbackAction]
  }
  const renderChatError = (messageId?: string, card = errorCard, retryable = errorRetryable, useStructured = true): ReactNode => {
    const previousTargetId = activeErrorMessageId
    activeErrorMessageId = messageId ?? failedMessageId ?? null
    try {
      const onRetry = () => props.actions.retry(messageId)
      const resumable = messageId !== undefined && view.canContinueMessageId === messageId
      const retryLabel = resumable ? (labels.continueGenerating ?? translateUntrusted('continueGenerating')) : labels.retry
      if (useStructured && structuredError !== null) {
        return <StructuredErrorBanner error={structuredError} title={labels.errorTitle} retryLabel={retryLabel} onRetry={onRetry} actions={errorActions(card)} onCopyDetail={copyDiagnosticDetail} />
      }
      if (card === null) return null
      const upstream = chatErrorUpstreamOf(card)
      return (
        <ChatErrorLine
          key={upstream?.text}
          title={card.title}
          description={card.description}
          retryable={resumable || retryable}
          retryLabel={retryLabel}
          onRetry={onRetry}
          actions={errorActions(card)}
          upstream={upstream}
          onCopyDetail={copyDiagnosticDetail}
        />
      )
    } finally {
      activeErrorMessageId = previousTargetId
    }
  }

  const greetingType = width < GREETING_COMPACT_MAX_WIDTH ? tokens.type.greetingCompact : tokens.type.greeting
  const welcomeFrame =
    width >= WELCOME_DESKTOP_MIN_WIDTH
      ? { maxWidth: width <= WELCOME_NARROW_MAX_WIDTH ? WELCOME_MAX_WIDTH_NARROW : WELCOME_MAX_WIDTH, paddingHorizontal: metrics.space.xxl, paddingBottom: 64 }
      : { paddingHorizontal: metrics.space.lg, paddingBottom: 0, paddingTop: metrics.space.sm }
  const greeting = labels.greeting ?? labels.empty
  const caveat = labels.caveat ?? labels.emptyHint
  const copyLabel = labels.copyMessage ?? translateUntrusted('copy')
  const editLabel = labels.editMessage ?? translateUntrusted('editMessage')
  const cancelLabel = labels.cancelEdit ?? translateUntrusted('cancel')
  const regenerateLabel = labels.regenerate ?? translateUntrusted('regenerate')
  const feedbackLabel = translateUntrusted('chat.modelFeedback.actionLabel')
  const continueLabel = labels.continueGenerating ?? translateUntrusted('continueGenerating')

  const useRichBody =
    props.richText === true || props.onCopyText !== undefined || props.onDownloadCode !== undefined
  const useWhaleFall = useRichBody && isWhaleFallRendererEnabled()
  const viewabilityStore = useMemo(() => createViewabilityStore(), [])
  const handleViewableItemsChanged = useCallback(
    ({
      viewableItems,
      changed,
    }: {
      readonly viewableItems: readonly { readonly item?: MessageItemView | null }[]
      readonly changed?: readonly { readonly item?: MessageItemView | null }[]
    }) => {
      const next = new Set<string>()
      const observed = new Set<string>()
      for (const entry of viewableItems) {
        if (entry.item?.id !== undefined) {
          next.add(entry.item.id)
          observed.add(entry.item.id)
        }
      }
      if (changed !== undefined) {
        for (const entry of changed) {
          if (entry.item?.id !== undefined) {
            observed.add(entry.item.id)
          }
        }
      }
      viewabilityStore.setViewableIds(next, observed)
    },
    [viewabilityStore],
  )
  const assistantContentWidth = Math.max(240, Math.round(width - messageRowPadding * 2))
  const renderTextCacheRef = useRef(
    new Map<string, { sig: string; fn: (markdown: string) => ReactElement }>(),
  )
  const getStableRenderText = (input: {
    readonly messageId: string
    readonly role: MessageItemView['role']
    readonly sessionId: string | undefined
    readonly streamingThis: boolean
    readonly streamingLabel: string
    readonly interrupted: boolean
    readonly isCell: boolean
    readonly fallbackVisible: boolean
  }): ((markdown: string) => ReactElement) => {
    const cacheKey = `${input.messageId}:${input.isCell ? 'cell' : 'meas'}`
    const sig = `${useWhaleFall ? 1 : 0}|${input.role}|${input.sessionId ?? ''}|${input.streamingThis ? 1 : 0}|${input.streamingLabel}|${input.interrupted ? 1 : 0}|${input.isCell ? 1 : 0}|${input.fallbackVisible ? 1 : 0}|${assistantContentWidth}|${tokens.scheme}|${tokens.type.body.fontSize}|${tokens.type.body.lineHeight}|${String(tokens.type.body.fontWeight ?? '')}`
    const cache = renderTextCacheRef.current
    const existing = cache.get(cacheKey)
    if (existing !== undefined && existing.sig === sig) {
      cache.delete(cacheKey)
      cache.set(cacheKey, existing)
      return existing.fn
    }
    const fn = (markdown: string): ReactElement =>
      useWhaleFall && input.role === 'assistant' ? (
        <WhaleFallBodySlot
          store={viewabilityStore}
          fallbackVisible={input.fallbackVisible}
          messageId={input.messageId}
          sessionId={input.sessionId}
          text={markdown}
          streaming={input.streamingThis}
          initialContentWidth={assistantContentWidth}
          onCopy={copyRichText}
          onDownloadCode={downloadRichCode}
        />
      ) : (
        <RichMessageBody
          key={input.messageId}
          text={markdown}
          streaming={input.streamingThis}
          streamingLabel={input.streamingLabel}
          messageId={input.messageId}
          interrupted={input.interrupted}
          pacing={input.isCell}
          registerVisibleReply={input.isCell ? registerVisibleReply : undefined}
          onCopy={copyRichText}
          onDownloadCode={downloadRichCode}
        />
      )
    cache.delete(cacheKey)
    if (cache.size >= 512) {
      const oldestKey = cache.keys().next().value
      if (oldestKey !== undefined) cache.delete(oldestKey)
    }
    cache.set(cacheKey, { sig, fn })
    return fn
  }

  const editingTargetInList = editingId !== null && visibleMessages.some((message) => message.id === editingId)
  useEffect(() => {
    if (editingId !== null && !editingTargetInList && !revealingAll && view.messages.some((message) => message.id === editingId)) {
      void revealAllHistory()
    }
  }, [editingId, editingTargetInList, revealAllHistory, revealingAll, view.messages])

  const renderComposerElement = (isCell = true): ReactElement => (
    <ChatComposer
      autoFocusEditing={isCell}
      editing={
        editingId === null
          ? undefined
          : {
              messageId: editingId,
              title: labels.editInput ?? translateUntrusted('editInput'),
              cancelLabel,
              draft: view.editing.draft,
              canSend: view.editing.canSend,
              onChangeDraft: props.actions.changeEditDraft,
              onCancel: () => {
                dismissKeyboard()
                props.actions.cancelEdit()
              },
              onSubmit: () => {
                props.actions.commitEdit(editingId, view.editing.draft)
                dismissKeyboard()
              },
            }
      }
      availableChatHeight={availableChatHeight}
      onComposerHeightChange={handleComposerHeightChange}
      enterKeyMode={props.enterKeyMode}
      modelPicker={props.modelPicker}
      onInputActivate={onInputActivate}
      onInputBlur={keyboardFollow.cancel}
      draft={view.composer.draft}
      composing={view.composer.composing}
      streaming={view.streaming}
      guardChecking={view.guardChecking}
      blockedReason={view.blockedReason}
      blockedLabel={blockedLabelOf(view, labels)}
      placeholder={labels.placeholder}
      sendLabel={labels.send}
      stopLabel={labels.stop}
      insetsBottom={0}
      homeMode={isEmpty}
      onSubmit={submitComposer}
      onStop={stop}
      onChangeDraft={props.actions.draftChange}
      onCompositionStart={props.actions.compositionStart}
      onCompositionEnd={props.actions.compositionEnd}
      attachmentTray={
        isCell
          ? props.attachmentTray
          : (props.attachmentTray === undefined ? undefined : { ...props.attachmentTray, pickerRef: undefined, ingestRef: undefined })
      }
      attachmentPanel={isCell ? props.attachmentPanel : undefined}
      thinkingOn={prefs.thinkingOn}
      onToggleThinking={prefs.setThinkingOn}
      searchOn={prefs.searchOn}
      onToggleSearch={prefs.setSearchOn}
      thinkingLabel={labels.thinking}
      searchLabel={labels.search}
      thinkingHint={labels.thinkingHint ?? translateUntrusted('deactivatedThinkTooltip')}
      searchHint={labels.searchHint ?? translateUntrusted('deactivatedSearchTooltip')}
      attachLabel={labels.attachLabel}
      voiceLabel={labels.voiceLabel}
      attachUnavailableHint={labels.attachUnavailable}
      voiceEnabled={voiceEntry}
      voiceStatus={props.voice?.status ?? 'idle'}
      voiceSeconds={props.voice?.seconds}
      voiceTimerLabel={props.voice?.timerLabel}
      voiceStopLabel={props.voice?.stopLabel ?? labels.stop}
      voiceTranscribingLabel={props.voice?.transcribingLabel}
      onVoiceToggle={props.voice?.onToggle}
      getVoiceLevel={props.voice?.getLevel}
      voiceUnavailableHint={props.voice == null ? labels.voiceUnavailable : props.voice.unavailableHint}
      notice={prefs.notice}
      onNotice={prefs.showNotice}
      onDismissNotice={() => prefs.showNotice(null)}
    />
  )

  const themeSignature = `${tokens.scheme}|${tokens.type.body.fontSize}|${tokens.type.body.lineHeight}|${String(tokens.type.body.fontWeight ?? '')}`
  const editingDraft = editing ? view.editing.draft : ''
  const editingCanSend = editing ? view.editing.canSend : false
  const editingThinkingOn = editing ? prefs.thinkingOn : false
  const editingSearchOn = editing ? prefs.searchOn : false
  const editingNotice = editing ? prefs.notice : null
  const editingBlockedReason = editing ? view.blockedReason : null
  const editingGuardChecking = editing ? view.guardChecking : false
  const editingVoiceStatus = editing ? (props.voice?.status ?? 'idle') : 'idle'
  const editingVoiceSeconds = editing ? (props.voice?.seconds ?? 0) : 0
  const editingModelPicker = editing ? props.modelPicker : null
  const editingAttachmentPanelVisible = editing ? (props.attachmentPanel?.visible ?? false) : false
  const editingAttachmentPanelBusy = editing ? (props.attachmentPanel?.busy ?? false) : false
  const editingAttachmentPanelNotice = editing ? (props.attachmentPanel?.notice ?? null) : null
  const editingAttachmentDrafts = editing ? (props.attachmentTray?.drafts ?? null) : null
  const editingAttachmentProviderKind = editing ? (props.attachmentTray?.providerKind ?? '') : ''
  const rowExtraData = useMemo(() => ({
    branches: view.branches,
    recovery: view.recovery,
    connectivity: view.connectivity,
    streaming: view.streaming,
    streamingMessageId: view.streamingMessageId,
    canContinueMessageId: view.canContinueMessageId,
    failedMessageId,
    failedError,
    structuredError,
    replyExtras: props.replyExtras,
    themeSignature,
    editingId,
    editingDraft,
    editingCanSend,
    editingThinkingOn,
    editingSearchOn,
    editingNotice,
    editingBlockedReason,
    editingGuardChecking,
    editingVoiceStatus,
    editingVoiceSeconds,
    editingModelPicker,
    editingAttachmentPanelVisible,
    editingAttachmentPanelBusy,
    editingAttachmentPanelNotice,
    editingAttachmentDrafts,
    editingAttachmentProviderKind,
  }), [
    view.branches, view.recovery, view.connectivity, view.streaming, view.streamingMessageId, view.canContinueMessageId,
    failedMessageId, failedError, structuredError, props.replyExtras, themeSignature,
    editingId, editingDraft, editingCanSend, editingThinkingOn, editingSearchOn, editingNotice,
    editingBlockedReason, editingGuardChecking, editingVoiceStatus, editingVoiceSeconds, editingModelPicker,
    editingAttachmentPanelVisible, editingAttachmentPanelBusy, editingAttachmentPanelNotice,
    editingAttachmentDrafts, editingAttachmentProviderKind,
  ])
  const anchorOptions = useMemo(() => {
    if (revealingAll) return { disabled: true }
    if (pinned && canAnchorFromBottom) return { startRenderingFromBottom: true }
    return undefined
  }, [canAnchorFromBottom, pinned, revealingAll])

  const renderItem = (info: ListRenderItemInfo<MessageItemView>): ReactElement => {
    const item = info.item
    if (item.role === 'user' && item.id === editingId) {
      return renderItemContent(info, null)
    }
    if (props.core !== undefined && item.id === view.streamingMessageId) {
      return (
        <ActiveReplyRow
          core={props.core}
          item={item}
          view={view}
          options={props.liveReplyOptions}
          render={(liveItem, extras) => renderItemContent({ ...info, item: liveItem }, extras)}
        />
      )
    }
    const chip = branchChipOf(view, item.id)
    const savedChars = interruptedCharsOf(view.recovery, item.id)
    const extras = item.role === 'assistant' && props.replyExtras !== undefined ? props.replyExtras(item.id) : null
    const fallbackVisible =
      item.id === view.streamingMessageId ||
      visibleMessages.length <= 4 ||
      info.index >= visibleMessages.length - 2
    return (
      <MemoHistoryRow
        item={item}
        target={info.target}
        isFirst={historyStart === 0 && info.index === 0}
        fallbackVisible={fallbackVisible}
        chipKey={chip === null ? '' : `${chip.index}/${chip.total}:${chip.siblingIds.join(',')}`}
        savedChars={savedChars}
        extras={extras}
        errorBelongsHere={errorBelongsToMessage && item.id === failedMessageId}
        failedError={failedError}
        structuredError={structuredError}
        canContinueThis={view.canContinueMessageId === item.id}
        streaming={view.streaming}
        streamingThis={view.streamingMessageId === item.id}
        offline={view.connectivity === 'offline'}
        messageRowPadding={messageRowPadding}
        useRichBody={useRichBody}
        useWhaleFall={useWhaleFall}
        sessionId={view.session?.id}
        managedBillingChannel={props.managedBillingChannel}
        hasBranchAction={props.onRequestBranchFromHere !== undefined}
        hasFeedbackAction={props.onOpenFeedback !== undefined}
        hasReadAloud={props.renderReadAloud !== undefined}
        labels={labels}
        themeSignature={themeSignature}
        renderRow={() => renderItemContent(info, extras)}
      />
    )
  }

  const renderItemContent = (info: ListRenderItemInfo<MessageItemView>, liveExtras?: (ChatWorkbenchReplyExtras & { onToggleLiveExpanded?: (next: boolean) => void }) | null): ReactElement => {
    const item = info.item
    const chip = branchChipOf(view, item.id)
    const savedChars = interruptedCharsOf(view.recovery, item.id)
    const showBranchFromHere = props.onRequestBranchFromHere !== undefined
    const extras = liveExtras !== undefined ? liveExtras : props.replyExtras === undefined ? null : props.replyExtras(item.id)
    const replyTitle: ReplyAreaTitle | null = extras?.title ?? null
    const replySteps: readonly ReplyAreaStep[] = extras?.steps ?? NO_REPLY_STEPS
    const errorCardOwnsFailure = errorBelongsToMessage && item.id === failedMessageId
    const savedError = !errorCardOwnsFailure && item.role === 'assistant' && item.status === 'error' ? item.error : null
    const failureNotice = errorCardOwnsFailure
      ? renderChatError(item.id)
      : savedError === null ? null : renderChatError(item.id, humanizeChatError(savedError), savedError.retryable && !view.streaming, false)
    const replyNotice = failureNotice === null ? (extras?.notice ?? null) : null
    const replySources = extras?.sources ?? null
    const waiting =
      item.role === 'assistant' &&
      item.status !== 'error' &&
      item.id === view.streamingMessageId &&
      item.text === '' &&
      replySteps.length === 0
    const isEditingThis = item.role === 'user' && item.id === editingId
    const hasUserFiles = item.role === 'user' && (item.files?.length ?? 0) > 0
    const isFirstRow = historyStart === 0 && info.index === 0
    return (
      <View collapsable={Platform.OS !== 'android'} style={styles.messageRow}>
        {item.role !== 'assistant' || (replyTitle === null && replySteps.length === 0) ? null : (
          <View style={[styles.rowBlock, { paddingHorizontal: messageRowPadding }]}>
            <ReplyArea
              title={replyTitle}
              steps={replySteps}
              renderThinking={(thinkingText) => (
                <ThinkingPreview text={thinkingText} active={item.id === view.streamingMessageId && item.text === ''} />
              )}
              {...(extras?.expanded === undefined ? {} : { expanded: extras.expanded })}
              {...(props.onToggleReplyExpanded === undefined
                ? {}
                : {
                    onToggleExpanded: (next: boolean) => {
                      if (!reducedMotion && !usesWebChatRenderer()) {
                        LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut)
                      }
                      if (liveExtras?.onToggleLiveExpanded) liveExtras.onToggleLiveExpanded(next)
                      else props.onToggleReplyExpanded?.(item.id, next)
                    },
                  })}
            />
          </View>
        )}
        {isEditingThis && !hasUserFiles ? null : (
          <ChatBubble
            id={item.id}
            role={item.role}
            text={item.text}
            status={item.status}
            statusLabel={failureNotice === null ? statusLabelOf(item, labels) : null}
            streamingLabel={labels.streaming}
            externalWaitIndicator
            files={item.files}
            resolveImagePreview={info.target === 'Cell' ? props.resolveImagePreview : undefined}
            topInset={props.insets.top}
            isFirst={isFirstRow}
            hideTextBubble={isEditingThis}
            renderText={
              useRichBody
                ? getStableRenderText({
                    messageId: item.id,
                    role: item.role,
                    sessionId: view.session?.id,
                    streamingThis: view.streamingMessageId === item.id,
                    streamingLabel: labels.streaming,
                    interrupted: item.status === 'stopped' || item.status === 'error' || savedChars !== null,
                    isCell: info.target === 'Cell',
                    fallbackVisible:
                      item.id === view.streamingMessageId ||
                      view.messages.length <= 4 ||
                      info.index >= view.messages.length - 2,
                  })
                : undefined
            }
          />
        )}
        {isEditingThis ? (
          <View
            testID={hasUserFiles ? undefined : itemTestId('chat', 'bubble', item.id)}
            style={[styles.inlineEditRow, !hasUserFiles && isFirstRow ? styles.inlineEditRowFirst : null]}
          >
            <View style={[styles.composerAnchor, { maxWidth: inputColumnMaxWidth }]}>
              {renderComposerElement(info.target === 'Cell')}
            </View>
          </View>
        ) : null}
        {failureNotice === null ? null : (
          <View style={[styles.rowBlock, { paddingHorizontal: messageRowPadding }]}>{failureNotice}</View>
        )}
        {savedChars === null ? null : (
          <View style={[styles.meta, { paddingHorizontal: messageRowPadding }]}>
            <AppText variant="caption" tone="warning" testID={chatInterruptedRowId(item.id)}>
              {`${labels.interruptedPrefix}${savedChars}${labels.interruptedSuffix}`}
            </AppText>
          </View>
        )}
        {item.role === 'user' ? (
          isEditingThis ? null : (
          <View style={[styles.userBottom, { paddingHorizontal: messageRowPadding }]}>
            <View style={[styles.actions, { gap: tokens.space.gap }]}>
              {item.text === '' ? null : (
                <CopyActionButton testID={COPY_ID} label={copyLabel} onPress={() => copyMessage(item.text)} />
              )}
              <IconButton
                testID={EDIT_ID}
                size="xs"
                disabled={view.streaming}
                accessibilityLabel={editLabel}
                onPress={() => props.actions.beginEdit(item.id)}
              >
                <IconEditOutline16 color={tokens.color.textMuted} />
              </IconButton>
            </View>
            {chip === null ? null : (
              <BranchSwitcher
                chip={chip}
                previousLabel={labels.branchPrev}
                nextLabel={labels.branchNext}
                disabled={view.streaming}
                onSelect={props.actions.switchVersion}
              />
            )}
          </View>
          )
        ) : (
          <>
            {waiting ? (
              <View style={[styles.rowBlock, { paddingHorizontal: messageRowPadding }]}>
                <AssistantWait
                  indicatorLabel={labels.streaming}
                  phaseLabel={extras?.wait?.phaseLabel ?? translateUntrusted(prefs.thinkingOn ? 'waitStageThinking' : 'waitStageConnecting')}
                  startedAtMs={extras?.wait?.startedAtMs ?? item.optimisticStartedAtMs}
                  formatElapsed={extras?.wait?.formatElapsed ?? ((seconds: number): string => translateUntrusted('waitElapsed', { seconds }))}
                  tierLabel={extras?.wait?.tierLabel}
                />
              </View>
            ) : null}
            {replyNotice === null ? null : (
              <View style={[styles.rowBlock, { paddingHorizontal: messageRowPadding }]}>
                <AssistantNotice
                  tone={replyNotice.tone}
                  text={replyNotice.text}
                  actions={replyNotice.actions}
                  upstreamLabel={replyNotice.upstreamLabel}
                  upstream={replyNotice.upstream}
                />
              </View>
            )}
            {replySources === null ? null : (
              <View style={[styles.rowBlock, { paddingHorizontal: messageRowPadding }]}>
                <AssistantSourceSummary
                  label={replySources.label}
                  thumbs={replySources.thumbs}
                  active={replySources.active}
                  onPress={replySources.onPress}
                />
              </View>
            )}
            <View style={[styles.rowBlock, { paddingHorizontal: messageRowPadding }]}>
              <AssistantActionRow
                leading={
                  <>
                    {chip === null ? null : (
                      <BranchSwitcher
                        chip={chip}
                        previousLabel={labels.branchPrev}
                        nextLabel={labels.branchNext}
                        disabled={view.streaming}
                        onSelect={props.actions.switchVersion}
                      />
                    )}
                    {showBranchFromHere ? (
                      <BranchFromHereEntry disabled={view.streaming} onPress={() => props.onRequestBranchFromHere?.(item.id)} />
                    ) : null}
                  </>
                }
                copy={item.text === '' ? undefined : { label: copyLabel, testID: COPY_ID, onPress: () => copyMessage(item.text) }}
                readAloud={item.text === '' || props.renderReadAloud === undefined ? undefined : props.renderReadAloud(item.id, item.text)}
                usage={
                  <MessageTokenUsageTrigger
                    messageId={item.id}
                    status={item.status}
                    usage={item.usage}
                    managedBillingChannel={props.managedBillingChannel}
                    onTelemetry={props.onTelemetry}
                    readRecordedUsage={props.readRecordedUsage}
                    pricing={props.usagePricingFor?.(item.id)}
                    labels={labels}
                    onOpenSheet={openUsageSheet}
                  />
                }
                regenerate={
                  item.status === 'error' || (savedChars !== null && view.canContinueMessageId === item.id)
                    ? undefined
                    : {
                        label: regenerateLabel,
                        testID: REGENERATE_ID,
                        disabled: view.streaming,
                        onPress: () => props.actions.retry(item.id),
                      }
                }
                feedback={
                  (item.status === 'done' || item.status === 'stopped' || item.status === 'error') &&
                  !(view.streaming && view.streamingMessageId === item.id) &&
                  props.onOpenFeedback !== undefined
                    ? {
                        label: feedbackLabel,
                        testID: FEEDBACK_ID,
                        onPress: () => {
                          const itemCard = item.error == null ? null : humanizeChatError(item.error)
                          props.onOpenFeedback?.({
                            messageId: item.id,
                            requestId: extractRequestIdFromText(
                              itemCard?.upstream ?? itemCard?.diagnostics ?? item.error?.detail,
                            ),
                            errorTier: itemCard?.tier ?? null,
                            errorCode: item.error?.code ?? null,
                            upstreamSummary: itemCard?.upstream ?? itemCard?.diagnostics ?? null,
                          })
                        },
                      }
                    : undefined
                }
                continueButton={
                  view.canContinueMessageId === item.id && failureNotice === null
                    ? {
                        label: continueLabel,
                        testID: CONTINUE_ID,
                        disabled: view.streaming || view.connectivity === 'offline',
                        onPress: () => props.actions.continueGeneration(item.id),
                      }
                    : undefined
                }
              />
            </View>
          </>
        )}
      </View>
    )
  }

  return (
    <AttachmentPanelDismissRegion
      visible={props.attachmentPanel?.visible === true}
      onDismiss={props.attachmentPanel?.onClose}
      style={styles.wrap}
    >
    <ChatKeyboardViewport
      testID={TEST_IDS.chat.screen}
      keyboardVerticalOffset={props.insets.top}
      style={[styles.wrap, { backgroundColor: props.transparentBackground === true ? 'transparent' : tokens.color.bg }]}
    >
      <ChatGlassViewport
        backgroundColor={props.transparentBackground === true && props.backdropSlot === undefined ? 'transparent' : tokens.color.bg}
        edgeFadeColor={props.transparentBackground === true || props.backdropSlot !== undefined ? 'transparent' : tokens.color.bg}
        backdrop={props.backdropSlot}
        header={
          <>
            {props.headerSlot}
            {!isEmpty && props.forcedUpdate != null ? <ForcedUpdateSessionBanner state={props.forcedUpdate} /> : null}
            {contextTrim === null ? null : <ContextTrimNotice droppedRounds={contextTrim.droppedRounds} reason={contextTrim.reason} />}
            {enhancementMode === 'window-only' ? null : <ChatCompactionBarHost ports={props.compaction ?? null} />}
          </>
        }
        topNotice={
          sendBlock === null ? null : (
            <Toast
              message={sendBlock.message}
              topInset={props.insets.top}
              {...(sendBlock.actionLabel === null
                ? {}
                : {
                    actionLabel: sendBlock.actionLabel,
                    onAction: () => {
                      switch (sendBlock.action) {
                        case 'modelPicker': (props.onOpenModelPicker ?? props.onOpenModels)?.(); break
                        case 'models': (props.onOpenModels ?? props.onOpenSettingsAccount)?.(); break
                        case 'settings': (props.onOpenSettingsData ?? props.onOpenSettingsAccount)?.(); break
                        case 'wallet': (props.onOpenWallet ?? props.onOpenSettingsAccount)?.(); break
                        default: props.onOpenSettingsAccount?.()
                      }
                      props.actions.dismissSendBlock()
                    },
                  })}
            />
          )
        }
        renderList={(viewportInsets) => {
          viewportInsetsRef.current = viewportInsets
          return (
            <ChatDrawerDragRegion pan={pan} onHeightChange={handleDragRegionHeightChange}>
              {isSessionMissingLoading ? (
                <View pointerEvents="box-none" style={[StyleSheet.absoluteFill, { paddingTop: viewportInsets.top, paddingBottom: viewportInsets.bottom }]}>
                  <SessionLoadingIndicator
                    label={labels.blockedSession}
                    errorTitle={labels.errorTitle}
                    hasError={view.error !== null}
                    textColor={tokens.color.text}
                  />
                </View>
              ) : view.historyPreview && visibleMessages.length === 0 && view.error === null ? (
                <View pointerEvents="box-none" style={{ paddingTop: viewportInsets.top }}>
                  <SessionLoadingIndicator
                    compact
                    label={labels.blockedSession}
                    errorTitle={labels.errorTitle}
                    hasError={false}
                    textColor={tokens.color.text}
                  />
                </View>
              ) : null}
              <Reanimated.View
                collapsable={false}
                pointerEvents={isSessionMissingLoading ? 'none' : 'auto'}
                style={[styles.listWrap, listRevealStyle]}
              >
                <FlashList
                  ref={listRef}
                  testID={TEST_IDS.chat.messageList}
                  data={visibleMessages}
                  getItemType={(item: MessageItemView) => (item.role === 'user' && item.id === editingId ? 'user-editing' : item.role)}
                  initialScrollIndex={pinned && canAnchorFromBottom && visibleMessages.length > 0 ? visibleMessages.length - 1 : undefined}
                  onLoad={() => {
                    if (!editingRef.current && pinnedRef.current && !draggingRef.current && !momentumRef.current && !scrollingToFirstRef.current) {
                      scrollToBottomImmediate()
                    }
                    notifyBottomSettled()
                  }}
                  onStartReached={() => { if (!scrollingToFirstRef.current) void loadOlderHistory() }}
                  onStartReachedThreshold={0.25}
                  keyExtractor={(item: MessageItemView) => view.messageRenderKeys?.get(item.id) ?? item.id}
                  renderItem={renderItem}
                  onContentSizeChange={handleListContentSizeChange}
                  extraData={rowExtraData}
                  maintainVisibleContentPosition={anchorOptions}
                  ListHeaderComponent={
                    !isEmpty && hasMoreHistory ? (() => {
                      const olderHistoryLabel =
                        loadingOlder || revealingAll
                          ? (labels.loadingOlderMessages ?? translateUntrusted('mobileChat.workbench.label.loadingOlderMessages'))
                          : olderLoadError
                            ? (labels.loadOlderMessagesRetry ?? translateUntrusted('mobileChat.workbench.label.loadOlderMessagesRetry'))
                            : hiddenOlderCount !== null && hiddenOlderCount > 0
                              ? (labels.loadOlderMessagesRemaining ?? translateUntrusted('mobileChat.workbench.label.loadOlderMessagesRemaining')).replace('{count}', String(hiddenOlderCount))
                              : (labels.loadOlderMessages ?? translateUntrusted('mobileChat.workbench.label.loadOlderMessages'))
                      return (
                        <View style={styles.historyHeader}>
                          <Pressable
                            testID={testId('chat', 'loadOlderHistory')}
                            accessibilityRole="button"
                            accessibilityLabel={olderHistoryLabel}
                            disabled={loadingOlder || revealingAll}
                            onPress={() => {
                              void loadOlderHistory()
                            }}
                            style={({ pressed }) => [
                              styles.historyHeaderPill,
                              {
                                backgroundColor: tokens.scheme === 'dark' ? 'rgba(36, 36, 38, 0.78)' : 'rgba(255, 255, 255, 0.86)',
                                opacity: pressed ? 0.72 : 1,
                              },
                              liquidGlassRimStyle(tokens.scheme === 'dark', 'control'),
                            ]}
                          >
                            {loadingOlder || revealingAll ? (
                              <ActivityIndicator size="small" color={tokens.color.textSecondary} />
                            ) : null}
                            <Text style={[styles.historyHeaderText, { color: olderLoadError ? tokens.color.danger : tokens.color.textSecondary }]}>
                              {olderHistoryLabel}
                            </Text>
                          </Pressable>
                        </View>
                      )
                    })() : null
                  }
                  ListFooterComponent={
                    !errorBelongsToMessage && (structuredError !== null || errorCard !== null) ? (
                      <View style={[styles.errorFooter, { paddingHorizontal: messageRowPadding }]}>{renderChatError()}</View>
                    ) : null
                  }
                  ListEmptyComponent={
                    isEmpty ? (
                      <View testID={CHAT_WORKBENCH_IDS.emptyState} style={[styles.welcome, welcomeFrame]}>
                        {props.forcedUpdate != null ? (
                          <ForcedUpdateEmptyCard state={props.forcedUpdate} />
                        ) : (
                          <View style={styles.welcomeHero}>
                            <Text style={[greetingType, styles.greeting, { color: tokens.color.text }]}>
                              {greeting}
                            </Text>
                          </View>
                        )}
                      </View>
                    ) : null
                  }
                  contentContainerStyle={{
                    flexGrow: 1,
                    paddingTop: viewportInsets.top + (isEmpty ? 0 : 10),
                    paddingBottom: viewportInsets.bottom + (isEmpty ? 0 : tokens.space.xl) + (editingTargetInList ? (isDomHost() ? domBottomSafeArea : caveatSafeArea) : 0),
                  }}
                  keyboardShouldPersistTaps="handled"
                  keyboardDismissMode={listKeyboardDismissMode()}
                  viewabilityConfig={WHALEFALL_VIEWABILITY_CONFIG}
                  onViewableItemsChanged={handleViewableItemsChanged}
                  onScrollBeginDrag={() => {
                    draggingRef.current = true
                    keyboardFollow.cancel()
                    messageFollow.cancel()
                    if (props.attachmentPanel?.visible === true) props.attachmentPanel.onClose()
                  }}
                  onScrollEndDrag={() => {
                    draggingRef.current = false
                    if (!scrollingToFirstRef.current && hasMoreHistory && lastScrollOffsetRef.current !== null && lastScrollOffsetRef.current <= 120) {
                      void loadOlderHistory()
                    }
                  }}
                  onMomentumScrollBegin={() => {
                    momentumRef.current = true
                  }}
                  onMomentumScrollEnd={() => {
                    draggingRef.current = false
                    momentumRef.current = false
                    if (!scrollingToFirstRef.current && hasMoreHistory && lastScrollOffsetRef.current !== null && lastScrollOffsetRef.current <= 120) {
                      void loadOlderHistory()
                    }
                  }}
                  scrollEventThrottle={16}
                  onScroll={(event) => {
                    const offsetY = event.nativeEvent.contentOffset.y
                    const contentHeight = event.nativeEvent.contentSize.height
                    const viewportHeight = event.nativeEvent.layoutMeasurement.height
                    lastScrollOffsetRef.current = offsetY
                    reportListMetrics({ contentHeight, viewportHeight })
                    if (!scrollingToFirstRef.current && offsetY <= 120) void loadOlderHistory()
                    if (!messageFollow.shouldDispatchScroll(offsetY)) return
                    props.actions.scroll({
                      offsetY,
                      contentHeight,
                      viewportHeight,
                    })
                  }}
                />
              </Reanimated.View>
            </ChatDrawerDragRegion>
          )
        }}
        bottomOverlay={
          editingTargetInList ? (
            view.connectivity === 'offline' ? (
              <View style={[styles.inputGutter, { paddingBottom: Math.max(8, isDomHost() ? domBottomSafeArea : caveatSafeArea) }]}>
                <View
                  accessibilityLiveRegion="polite"
                  style={[
                    {
                      alignSelf: 'center',
                      alignItems: 'center',
                      paddingHorizontal: 12,
                      paddingVertical: 3,
                      borderRadius: 999,
                      backgroundColor: tokens.scheme === 'dark' ? 'rgba(36, 36, 38, 0.86)' : 'rgba(255, 255, 255, 0.90)',
                    },
                    liquidGlassRimStyle(tokens.scheme === 'dark', 'control'),
                  ]}
                >
                  <AppText variant="caption" tone="warning">{translateUntrusted('waitingForNetwork')}</AppText>
                </View>
              </View>
            ) : null
          ) : (
            <>
              <View style={styles.inputGutter}>
                <View style={[styles.composerAnchor, { maxWidth: inputColumnMaxWidth }]}>
                  <ScrollToBottomButton
                    testID={TEST_IDS.chat.jumpToBottom}
                    visible={view.scroll.showJumpToBottom}
                    editing={editing}
                    hasNew={view.streaming}
                    accessibilityLabel={labels.jumpToBottom || translateUntrusted('scrollToBottom')}
                    accessibilityLabelHasNew={labels.scrollToBottomHasNew ?? translateUntrusted('scrollToBottomHasNew')}
                    onPress={() => {
                      props.actions.jumpToBottom()
                      listRef.current?.scrollToEnd({ animated: !reducedMotion })
                    }}
                  />
                  {view.connectivity === 'offline' ? (
                    <View
                      accessibilityLiveRegion="polite"
                      style={[
                        {
                          alignSelf: 'center',
                          alignItems: 'center',
                          marginBottom: 4,
                          paddingHorizontal: 12,
                          paddingVertical: 3,
                          borderRadius: 999,
                          backgroundColor: tokens.scheme === 'dark' ? 'rgba(36, 36, 38, 0.86)' : 'rgba(255, 255, 255, 0.90)',
                        },
                        liquidGlassRimStyle(tokens.scheme === 'dark', 'control'),
                      ]}
                    >
                      <AppText variant="caption" tone="warning">{translateUntrusted('waitingForNetwork')}</AppText>
                    </View>
                  ) : null}
                  {renderComposerElement(true)}
                </View>
              </View>

              <View
                pointerEvents="none"
                style={[
                  styles.caveat,
                  {
                    paddingBottom: CAVEAT_BOTTOM_PADDING + (isDomHost() ? domBottomSafeArea : caveatSafeArea),
                    opacity: view.scroll.showJumpToBottom ? 0 : 0.88,
                  },
                ]}
              >
                <Text style={[CAVEAT_TYPE, styles.caveatText, { color: tokens.color.groupTitle }]}>{caveat}</Text>
              </View>
            </>
          )
        }
        modalOverlay={
          <>
            {props.branchDialog == null ? null : (
              <BranchFromHereDialog
                visible={props.branchDialog.visible}
                session={props.branchDialog.session}
                atMessageId={props.branchDialog.atMessageId}
                createBranch={props.branchDialog.createBranch}
                onCreated={props.branchDialog.onCreated}
                onCancel={props.branchDialog.onCancel}
              />
            )}
            <MessageTokenUsageSheetHost controller={usageSheetController} />
          </>
        }
      />
    </ChatKeyboardViewport>
    </AttachmentPanelDismissRegion>
  )
}

const styles = StyleSheet.create({
  wrap: { flex: 1, flexDirection: 'column', minWidth: 0, minHeight: 0 },
  listWrap: { flex: 1, minHeight: 0 },
  listHidden: { opacity: 0 },
  inputGutter: { width: '100%', paddingHorizontal: INPUT_COLUMN_VIEWPORT_GUTTER, flexShrink: 0 },
  inlineEditRow: { width: '100%', paddingHorizontal: INPUT_COLUMN_VIEWPORT_GUTTER, paddingTop: 2, paddingBottom: 16 },
  inlineEditRowFirst: { paddingTop: 26 },
  composerAnchor: { position: 'relative', zIndex: 10, flexShrink: 0, width: '100%', alignSelf: 'center', flexDirection: 'column', alignItems: 'center' },
  errorFooter: { marginTop: metrics.space.sm },
  historyHeader: { alignItems: 'center', justifyContent: 'center', paddingTop: 4, paddingBottom: 12 },
  historyHeaderPill: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingHorizontal: 14, paddingVertical: 6, borderRadius: 999 },
  historyHeaderText: { fontSize: 12.5, lineHeight: 18, fontWeight: '500' },
  welcome: { flex: 1, width: '100%', alignSelf: 'center', alignItems: 'center', justifyContent: 'center' },
  greeting: { textAlign: 'center' },
  caveat: { flexShrink: 0, width: '100%', paddingTop: CAVEAT_PADDING_VERTICAL, paddingHorizontal: INPUT_COLUMN_VIEWPORT_GUTTER },
  caveatText: { textAlign: 'center' },
  meta: { paddingBottom: metrics.space.xs },
  userBottom: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 10, height: 28, marginTop: metrics.space.half },
  actions: { flexDirection: 'row', alignItems: 'center', opacity: 1 },
  branchRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap' },
  messageRow: { flexDirection: 'column', paddingBottom: metrics.space.lg },
  rowBlock: { width: '100%' },
  welcomeHero: { width: '100%', alignItems: 'center' },
  composerFade: { position: 'absolute', left: 0, right: 0, top: '30%', bottom: 0 },
})

export const ZERO_INSETS = Object.freeze({ top: 0, bottom: 0 })
