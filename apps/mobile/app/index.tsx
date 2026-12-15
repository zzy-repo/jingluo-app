/** 聊天工作台路由：参数与页面级状态、端口消费、控制器编排与视图装配。 */
import { useFocusEffect, useIsFocused, useLocalSearchParams, useRouter, type Href } from 'expo-router'
import type { ComponentRef, ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AppState, Platform, Pressable, StyleSheet, View, useWindowDimensions } from 'react-native'
import { GestureDetector } from 'react-native-gesture-handler'
import Animated from 'react-native-reanimated'
import {
  ANNOUNCEMENT_LABELS_EN,
  ANNOUNCEMENT_LABELS_ZH,
  AnnouncementPopup,
  AppText,
  Modal,
  formatAnnouncementTime,
  useScreenInsets,
  useTokens,
  useUiTheme,
} from '@jingluo/ui-native'

import { translateUntrusted } from '../../../src/i18n/index.js'
import { useSettings } from '../../../src/services/settings.js'
import { stopReadAloud } from '../../../src/services/speech/readAloud.js'
import { ChatBackdrop } from '../src/presentation/chat/ChatBackgroundLayer.js'
import type { ChatComposerAttachmentPanelProps } from '../src/presentation/chat/ChatComposer.js'
import { ChatDrawer, DRAWER_MASK_ID } from '../src/presentation/chat/ChatDrawer.js'
import { ChatDrawerDialogs } from '../src/presentation/chat/ChatDrawerDialogs.js'
import { ChatHeader } from '../src/presentation/chat/ChatHeader.js'
import { ChatRouteBlurTarget, RootModalGlassProvider } from '../src/shell/adapters/glassSurfaceAdapter.js'
import { useChatKeyboardVisible } from '../src/presentation/chat/ChatKeyboardViewport.js'
import { ChatReadAloudButton } from '../src/presentation/chat/ChatReadAloudButton.js'
import { ChatSettingsSheet } from '../src/presentation/chat/ChatSettingsSheet.js'
import { AttachmentPanelDismissRegion } from '../src/presentation/chat/attachmentPanelOutsideDismiss.js'
import { ChatWorkbench, type ChatErrorFeedbackContext, type ChatWorkbenchLabels } from '../src/presentation/chat/ChatWorkbench.js'
import type { MessageTokenUsageEntryProps } from '../src/presentation/chat/MessageTokenUsageEntry.js'
import { normalizeUsageCurrency } from '../src/shell/adapters/recordedUsage.js'
import { ModelFeedbackSheet } from '../src/presentation/chat/ModelFeedbackSheet.js'
import { copyChatTextWithoutPort } from '../src/presentation/chat/chatClipboard.js'
import type { RoundDiagnosticChannel } from '../src/presentation/chat/roundDiagnosticMeta.js'
import { ComposerModelPicker } from '../src/presentation/chat/ComposerModelPicker.js'
import { CreativeBranchSource } from '../src/presentation/chat/CreativeBranchSource.js'
import { LegacyRecoveryBanner } from '../src/presentation/chat/LegacyRecoveryBanner.js'
import { createChatDrawerPorts, type ComposerModelCatalog } from '../src/presentation/chat/chatDrawerPorts.js'
import { getCachedSessionSummary } from '../src/presentation/chat/chatSessionCache.js'
import { realSessionId } from '../src/presentation/chat/chatDrawerViewModel.js'
import { subscribeToDrawerHardwareBack, webFileToPickedDocument } from '../src/presentation/chat/chatPlatformAdapter.js'
import type { ChatScreenActions } from '../src/presentation/chat/chatScreenCore.js'
import { useWorkbenchI18n } from '../src/presentation/chat/chatScreenLabels.js'
import {
  useChatScreenPortsOptional,
  useOptimisticSessionSwitch,
  type ChatScreenPortsWithExtras,
} from '../src/presentation/chat/chatScreenPortsContext.js'
import { resolveChatWindowLayout } from '../src/presentation/chat/chatWindowLayout.js'
import { updateRequiredVerdict } from '../src/presentation/chat/sendGuard.js'
import { requestForcedUpdatePrompt } from '../src/shell/forcedUpdatePrompt.js'
import { pickSessionBackgroundImage } from '../src/presentation/chat/sessionBackgroundPickAdapter.js'
import { useChatAnnouncements } from '../src/presentation/chat/useChatAnnouncements.js'
import { useChatAttachments } from '../src/presentation/chat/useChatAttachments.js'
import { useChatAutoTitle } from '../src/presentation/chat/useChatAutoTitle.js'
import { useChatBackdrop } from '../src/presentation/chat/useChatBackdrop.js'
import { useChatDrawerSessions } from '../src/presentation/chat/useChatDrawerSessions.js'
import { useChatDrawerTransition } from '../src/presentation/chat/useChatDrawerTransition.js'
import { useChatReplyExtras } from '../src/presentation/chat/useChatReplyExtras.js'
import { useChatRequestPreferences } from '../src/presentation/chat/useChatRequestPreferences.js'
import { useChatRichContent } from '../src/presentation/chat/useChatRichContent.js'
import { useChatScreen } from '../src/presentation/chat/useChatScreen.js'
import { useChatSessionBackground } from '../src/presentation/chat/useChatSessionBackground.js'
import { useChatSessionPrompt } from '../src/presentation/chat/useChatSessionPrompt.js'
import { useReadAloudCapability } from '../src/presentation/chat/useReadAloudCapability.js'
import { createSessionSwitchController } from '../src/presentation/sessions/sessionSwitchController.js'
import { useRouteAction } from '../src/presentation/settings/useRouteAction.js'
import { readContextEnhancementMode } from '../src/shell/adapters/contextMode.js'
import { loadJingluoNativeHandles } from '../src/shell/adapters/productionPorts.js'
import {
  blendRgbWithBackdropMask,
  resolveSyncBackdropTopColor,
  sampleWebBackdropImageTopRgb,
  setWebRouteSurfaceChromeOverride,
} from '../src/infrastructure/platform/webViewportPort.js'
import { useShellRuntime } from '../src/shell/providers.js'

export default function ChatWorkbenchRoute(): ReactNode {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const router = useRouter()
  const runRouteAction = useRouteAction()
  const { width: windowWidth } = useWindowDimensions()

  const runtime = useShellRuntime()
  const basePorts = useChatScreenPortsOptional() as ChatScreenPortsWithExtras | null
  const optimisticSwitchSession = useOptimisticSessionSwitch()
  const [newChatNonce, setNewChatNonce] = useState(0)
  const sessionMissingRef = useRef<(missingId: string) => void>(() => undefined)
  const requestSessionSwitchRef = useRef<((target: string) => void) | null>(null)
  const [scrollToFirstToken, setScrollToFirstToken] = useState(0)
  const requestScrollToFirstMessage = (): void => {
    setScrollToFirstToken((prev) => prev + 1)
  }

  const shellPorts = useMemo(
    () => createChatDrawerPorts(runtime.container, runtime.container?.ports.readManagedModelDirectory),
    [runtime.container],
  )
  const composerModels = shellPorts?.composerModels
  const [modelPickerRequest, setModelPickerRequest] = useState(0)
  const [composerCatalog, setComposerCatalog] = useState<ComposerModelCatalog | null>(null)
  const [imageCapable, setImageCapable] = useState<boolean | null>(null)
  const composerCatalogRevision = useRef(0)
  const updateComposerCatalog = useCallback((catalog: ComposerModelCatalog) => {
    composerCatalogRevision.current += 1
    setComposerCatalog(catalog)
    void shellPorts?.readResponsesImageCapability?.().then(
      (capable) => setImageCapable(capable),
      () => setImageCapable(null),
    )
  }, [shellPorts])
  const refreshComposerCatalog = useCallback((refresh = false) => {
    if (composerModels === undefined) return
    const revision = ++composerCatalogRevision.current
    void composerModels.read({
      refresh,
      onCached: (cached) => { if (revision === composerCatalogRevision.current) setComposerCatalog(cached) },
    }).then((catalog) => {
      if (revision === composerCatalogRevision.current) setComposerCatalog(catalog)
    }, () => undefined)
  }, [composerModels])
  useFocusEffect(useCallback(() => {
    refreshComposerCatalog(true)
    let alive = true
    void shellPorts?.readResponsesImageCapability?.().then(
      (capable) => { if (alive) setImageCapable(capable) },
      () => { if (alive) setImageCapable(null) },
    )
    return () => { alive = false; composerCatalogRevision.current += 1 }
  }, [refreshComposerCatalog, shellPorts]))

  // App 从后台切回前台时立即同步服务器最新模型列表，确保上下架变更快速可见
  useEffect(() => {
    if (typeof AppState?.addEventListener !== 'function') return undefined
    let lastState = AppState.currentState
    const sub = AppState.addEventListener('change', (nextState) => {
      const becameActive = nextState === 'active' && lastState !== 'active'
      lastState = nextState
      if (becameActive) {
        refreshComposerCatalog(true)
      }
    })
    return () => sub.remove()
  }, [refreshComposerCatalog])

  const readOnlyRef = useRef(runtime.readOnly)
  readOnlyRef.current = runtime.readOnly
  const ports = useMemo<ChatScreenPortsWithExtras | null>(
    () =>
      basePorts === null
        ? null
        : {
            ...basePorts,
            onSessionMissing: (missingId: string) => sessionMissingRef.current(missingId),
            sendGuard: {
              check: async () => {
                if (readOnlyRef.current) {
                  requestForcedUpdatePrompt()
                  return updateRequiredVerdict()
                }
                return basePorts.sendGuard === undefined ? { ok: true } : await basePorts.sendGuard.check()
              },
            },
            beforeMutate: () => {
              if (!readOnlyRef.current) {
                return { ok: true }
              }
              requestForcedUpdatePrompt()
              return updateRequiredVerdict()
            },
            log: (event: string, detail: Readonly<Record<string, unknown>>) => {
              console.warn(`[chat] ${event}`, detail)
            },
          },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- newChatNonce forces fresh core identity on reset
    [basePorts, newChatNonce],
  )
  const { view, actions, core } = useChatScreen(ports)
  useFocusEffect(useCallback(() => () => actions.cancelQueuedHistoryAction?.(), [actions]))
  const resolveImagePreview = useMemo(() => {
    const resolve = ports?.resolveImagePreview
    return resolve === undefined ? undefined : (id: string) => resolve(id)
  }, [ports])
  const rich = ports?.rich ?? null
  const preferences = useChatRequestPreferences()
  const screenInsets = useScreenInsets()
  const { persistentSidebar, drawerWidth, chatWidth } = resolveChatWindowLayout(windowWidth, screenInsets)
  const insets = ports?.insets ?? screenInsets
  const { sessionId: routeSessionId } = useLocalSearchParams<{ sessionId?: string | string[] }>()
  const routeSessionToken = typeof routeSessionId === 'string' ? routeSessionId.trim() : routeSessionId?.[0]?.trim() ?? null
  const routedSessionId = realSessionId(routeSessionToken)
  const knownSessionId = realSessionId(ports?.currentSessionId?.() ?? ports?.sessionId ?? null)
  const activeSessionId = knownSessionId ?? routedSessionId

  const screenFocused = useIsFocused()
  const drawer = useChatDrawerTransition(persistentSidebar ? 0 : drawerWidth, windowWidth, screenFocused && !persistentSidebar, false)
  const { dismissNow, closeDrawer } = drawer
  useEffect(() => {
    if (
      (!persistentSidebar && (drawer.open || drawer.mounted)) ||
      switchControllerRef.current.pendingTarget !== null ||
      departingRouteRef.current !== null
    ) {
      return
    }
    if (knownSessionId === null || routedSessionId !== null || view.streaming) return
    requestSessionSwitchRef.current?.(knownSessionId)
  }, [knownSessionId, routedSessionId, view.streaming, persistentSidebar, drawer.open, drawer.mounted])


  useEffect(() => {
    if (persistentSidebar) dismissNow()
  }, [persistentSidebar, dismissNow])
  const keyboardVisible = useChatKeyboardVisible()
  const chatSurfaceRef = useRef<ComponentRef<typeof View>>(null)
  useEffect(() => {
    const surface = chatSurfaceRef.current
    if (Platform.OS !== 'web' || surface === null) return
    if ('inert' in surface) surface.inert = drawer.open && !persistentSidebar
    if (!drawer.open || persistentSidebar) return
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) closeDrawer()
    }
    window.addEventListener('keydown', dismiss)
    return () => window.removeEventListener('keydown', dismiss)
  }, [drawer.open, closeDrawer, persistentSidebar])

  const switchControllerRef = useRef(createSessionSwitchController())
  const departingRouteRef = useRef<{ readonly source: string | null } | null>(null)
  const drawerSettingsPending = useRef(false)
  const [switchTick, setSwitchTick] = useState(0)
  const requestSessionSwitch = useCallback(
    (target: string): void => {
      if (departingRouteRef.current?.source === routeSessionToken) return
      if (!switchControllerRef.current.request(target)) return
      drawer.dismissNow()
      optimisticSwitchSession?.(target)
      setSwitchTick((tick) => tick + 1)
    },
    [drawer.dismissNow, optimisticSwitchSession, routeSessionToken],
  )
  useEffect(() => {
    if (drawer.mounted) return
    const target = switchControllerRef.current.takeReady()
    if (target === null) return
    if (target === routeSessionToken) {
      if (target === 'new') {
        if (view.streaming) actions.stop()
        ports?.resetSession?.()
        setNewChatNonce((n) => n + 1)
      }
      return
    }
    departingRouteRef.current = { source: routeSessionToken }
    try {
      router.setParams({ sessionId: target })
    } catch (error) {
      departingRouteRef.current = null
      throw error
    }
  }, [switchTick, drawer.mounted, knownSessionId, routedSessionId, routeSessionToken, router, view.streaming, actions, ports])
  useEffect(() => {
    if (departingRouteRef.current?.source !== routeSessionToken) departingRouteRef.current = null
  }, [routeSessionToken])
  requestSessionSwitchRef.current = requestSessionSwitch

  const [settingsOpen, setSettingsOpen] = useState(false)
  const [feedbackContext, setFeedbackContext] = useState<ChatErrorFeedbackContext | null>(null)
  const [channelDiagnosticHint, setChannelDiagnosticHint] = useState<{
    readonly channel: RoundDiagnosticChannel
    readonly managedBilling: boolean
    readonly model?: string
  } | null>(null)
  useEffect(() => {
    if (feedbackContext === null) return
    let alive = true
    void ports?.readChannelDiagnosticHint?.().then(
      (hint) => {
        if (alive) setChannelDiagnosticHint(hint)
      },
      () => undefined,
    )
    return () => {
      alive = false
    }
  }, [feedbackContext, ports])
  useFocusEffect(useCallback(() => {
    if (!drawerSettingsPending.current) return
    drawerSettingsPending.current = false
  }, []))

  const openDrawerSettings = (): void => {
    runRouteAction(() => {
      if (drawerSettingsPending.current || switchControllerRef.current.pendingTarget !== null || departingRouteRef.current !== null) return
      drawerSettingsPending.current = true
      try {
        router.push('/settings')
      } catch (error) {
        drawerSettingsPending.current = false
        throw error
      }
    })
  }

  const go = (href: Href): void => {
    runRouteAction(() => {
      if (switchControllerRef.current.pendingTarget !== null || departingRouteRef.current !== null) return
      if (!persistentSidebar && drawer.mounted) drawer.dismissNow()
      router.push(href)
    })
  }
  const alreadyOnNewConversation = (): boolean => ports !== null && routedSessionId === null
  const resetToNewConversation = (): void => {
    if (view.streaming) actions.stop()
    ports?.resetSession?.()
    setNewChatNonce((n) => n + 1)
  }
  const openNewConversation = (): void => {
    if (ports !== null && alreadyOnNewConversation()) { resetToNewConversation(); return }
    requestSessionSwitch('new')
  }
  const startNewChat = (): void => {
    if (alreadyOnNewConversation()) { drawer.closeDrawer(); resetToNewConversation(); return }
    requestSessionSwitch('new')
  }
  const switchSession = (sessionId: string): void => {
    if (drawerSettingsPending.current) return
    if (sessionId === activeSessionId && sessionId !== 'new' && !persistentSidebar) {
      drawer.closeDrawer()
      return
    }
    requestSessionSwitch(sessionId)
  }

  const announcements = useChatAnnouncements({ ports: shellPorts, drawerOpen: drawer.open && !persistentSidebar })
  const prompt = useChatSessionPrompt({ ports: shellPorts, sessionId: knownSessionId, routedSessionId, nonce: newChatNonce })
  const background = useChatSessionBackground({ ports: shellPorts, sessionId: knownSessionId, nonce: newChatNonce, pickImage: pickSessionBackgroundImage })
  const backdrop = useChatBackdrop(background.applied, background.appliedImageUri)
  sessionMissingRef.current = (missingId: string): void => {
    prompt.clearPending()
    requestSessionSwitch('new')
    void missingId
  }

  const sessions = useChatDrawerSessions({
    ports: shellPorts,
    cacheScope: runtime.container,
    drawerOpen: drawer.mounted || persistentSidebar,
    viewedSessionId: knownSessionId,
    onViewedSessionRemoved: () => {
      ports?.resetSession?.()
      prompt.clearPending()
      prompt.clearLocal()
      background.clearLocal()
      openNewConversation()
    },
  })
  useChatAutoTitle({
    ports: shellPorts,
    streaming: view.streaming,
    messages: view.messages,
    sessionId: knownSessionId,
    sessions: sessions.sessions,
    reload: sessions.reload,
  })
  const { pickImage, pickImages } = useMemo(() => {
    const photoPicker = loadJingluoNativeHandles().photoPicker
    if (photoPicker === undefined) {
      return { pickImage: undefined, pickImages: undefined }
    }
    return {
      pickImage: () => photoPicker.pick(),
      pickImages:
        typeof photoPicker.pickMultiple === 'function'
          ? () => photoPicker.pickMultiple!()
          : async () => {
              const single = await photoPicker.pick()
              return single === null ? null : [single]
            },
    }
  }, [])
  const [unsupportedImageModalOpen, setUnsupportedImageModalOpen] = useState(false)
  const [attachmentPanelOpen, setAttachmentPanelOpen] = useState(false)
  const closeAttachmentPanel = useCallback(() => {
    setAttachmentPanelOpen(false)
  }, [])
  const attachments = useChatAttachments({
    rich,
    ports: shellPorts,
    submit: () => {
      setAttachmentPanelOpen(false)
      actions.submit()
    },
    submitEdit: () => {
      setAttachmentPanelOpen(false)
      if (view.editing.messageId !== null) {
        actions.commitEdit(view.editing.messageId, view.editing.draft)
      }
    },
    ...(pickImage === undefined ? {} : { pickImage }),
    ...(pickImages === undefined ? {} : { pickImages }),
    onNotice: (message) => preferences.showNotice(message),
    onImageUnsupported: () => {
      setAttachmentPanelOpen(false)
      setUnsupportedImageModalOpen(true)
    },
  })

  const drawerRenamingActive = drawer.open && !persistentSidebar && sessions.renaming !== null
  const drawerSelectingActive = drawer.open && !persistentSidebar && sessions.selecting
  const drawerOverlayOpen = drawer.open && !persistentSidebar
  const editingActive = view.editing.messageId !== null
  const activeAttachmentTray = editingActive ? attachments.editTray : attachments.tray
  useEffect(() => {
    setAttachmentPanelOpen(false)
  }, [view.editing.messageId, activeSessionId])
  useEffect(() => {
    if (drawer.open || settingsOpen) setAttachmentPanelOpen(false)
  }, [drawer.open, settingsOpen])
  useEffect(() => {
    if (!screenFocused || settingsOpen) return
    if (!drawerOverlayOpen && !attachmentPanelOpen && !editingActive) return
    return subscribeToDrawerHardwareBack(() => {
      if (drawerRenamingActive) { sessions.cancelRename(); return }
      if (drawerSelectingActive) { sessions.exitSelection(); return }
      if (drawerOverlayOpen) { drawer.closeDrawer(); return }
      if (attachmentPanelOpen) { setAttachmentPanelOpen(false); return }
      if (editingActive) actions.cancelEdit()
    })
  }, [screenFocused, settingsOpen, drawerRenamingActive, drawerSelectingActive, drawerOverlayOpen, attachmentPanelOpen, editingActive, sessions, drawer, actions])

  const selectedModelDetails = composerCatalog?.modelDetails?.get(composerCatalog.current)
  const replyModelById = useMemo(() => {
    const map = new Map<string, string>()
    for (const msg of view.session?.messages ?? []) {
      if (msg.role === 'assistant' && typeof msg.model === 'string' && msg.model.trim() !== '') {
        map.set(msg.id, msg.model.trim())
      }
    }
    return map
  }, [view.session?.messages])
  const usagePricingFor = useCallback(
    (messageId: string): MessageTokenUsageEntryProps['pricing'] => {
      const model = replyModelById.get(messageId)
      if (!model) return undefined
      const details = composerCatalog?.modelDetails?.get(model)
      const pricing = details?.pricing
      if (pricing?.unit !== 'per_1m_tokens' || pricing.input === undefined || pricing.output === undefined) {
        return undefined
      }
      const currency = normalizeUsageCurrency(pricing.currency ?? 'CNY')
      if (currency === null) return undefined
      return {
        inputPricePerMillion: pricing.input,
        outputPricePerMillion: pricing.output,
        tierLabel: details?.displayName?.trim() || model,
        currency,
        ...(pricing.cacheRead === undefined ? {} : { cacheReadPricePerMillion: pricing.cacheRead }),
        ...(pricing.cacheWrite === undefined ? {} : { cacheWritePricePerMillion: pricing.cacheWrite }),
      }
    },
    [replyModelById, composerCatalog?.modelDetails],
  )
  const modelImageKnownUnsupported =
    (selectedModelDetails?.supportsImageInput === false && imageCapable !== true) || imageCapable === false
  const attachmentPanel = useMemo<ChatComposerAttachmentPanelProps>(
    () => ({
      visible: attachmentPanelOpen,
      onToggle: () => {
        setAttachmentPanelOpen((open) => {
          const next = !open
          if (next && (composerCatalog === null || composerCatalog.status !== 'ready')) refreshComposerCatalog(false)
          return next
        })
      },
      onClose: closeAttachmentPanel,
      onPickFromLibrary: () => {
        if (modelImageKnownUnsupported) {
          setAttachmentPanelOpen(false)
          setUnsupportedImageModalOpen(true)
          return
        }
        if (Platform.OS === 'web') setAttachmentPanelOpen(false)
        activeAttachmentTray?.pickerRef?.current?.('image/*')
      },
      onPickFile: () => {
        if (Platform.OS === 'web') setAttachmentPanelOpen(false)
        activeAttachmentTray?.pickerRef?.current?.()
      },
      onWebDirectFilesPicked: (files, filter) => {
        if (filter === 'image/*' && modelImageKnownUnsupported) {
          setAttachmentPanelOpen(false)
          setUnsupportedImageModalOpen(true)
          return
        }
        if (files.length === 0) return
        setAttachmentPanelOpen(false)
        const pickedDocs = files.map((file) => webFileToPickedDocument(file))
        activeAttachmentTray?.ingestRef?.current?.(pickedDocs, filter)
      },
      disableWebDirectLibraryInput: modelImageKnownUnsupported,
      busy: false,
      notice: null,
    }),
    [activeAttachmentTray, attachmentPanelOpen, closeAttachmentPanel, composerCatalog, modelImageKnownUnsupported, refreshComposerCatalog],
  )
  const richProps = useChatRichContent({
    rich,
    ports: shellPorts,
    sessionId: knownSessionId,
    attachmentTray: activeAttachmentTray,
    onBranchCreated: requestSessionSwitch,
    onNotice: (message) => preferences.showNotice(message),
  })

  const { labels: localLabels } = useWorkbenchI18n()
  const locale = useSettings((state) => state.locale)
  const enterKeyMode = useSettings((state) => state.enterKeyMode)
  const announcementLabels = useMemo(
    () => (locale === 'zh-CN' ? ANNOUNCEMENT_LABELS_ZH : ANNOUNCEMENT_LABELS_EN),
    [locale],
  )
  const { attachUnavailable: attachUnavailableLabel, ...localLabelsRest } = localLabels
  const hasRichActions = rich !== null
  const labels = useMemo<ChatWorkbenchLabels>(() => ({
    ...localLabelsRest,
    ...(!hasRichActions ? { attachUnavailable: attachUnavailableLabel } : {}),
    greeting: translateUntrusted('welcomeMessageChat250808'),
    caveat: translateUntrusted('contentCaveat'),
    thinking: translateUntrusted('thinkingSwitch'),
    search: translateUntrusted('search'),
    placeholder: runtime.updateGate.forced ? '请更新至最新版本后继续对话' : translateUntrusted('chatInputPlaceholderChat'),
  }), [localLabelsRest, hasRichActions, attachUnavailableLabel, locale, runtime.updateGate.forced])

  const thinkingDisplay = useSettings((state) => state.thinkingDisplay)
  const extrasNoticeHandlers = useMemo(() => ({
    openSettings: () => go('/settings/data'),
    openServices: () => go('/wallet'),
    copyDiagnostics: (text: string) => {
      if (richProps.onCopyDiagnostics !== undefined) {
        richProps.onCopyDiagnostics(text)
        return
      }
      if (richProps.onCopyMessage === undefined) {
        preferences.showNotice(translateUntrusted('copyFailed'))
        return
      }
      richProps.onCopyMessage(text)
      preferences.showNotice(translateUntrusted('copied'))
    },
  }), [go, richProps.onCopyDiagnostics, richProps.onCopyMessage, preferences.showNotice])
  const liveReplyOptions = useMemo(() => ({
    thinkingDisplay,
    noticeHandlers: { openSettings: () => go('/settings/data'), openServices: () => go('/wallet') },
  }), [thinkingDisplay, go])
  const { replyExtras, onToggleExpanded } = useChatReplyExtras({
    session: view.session,
    streamingMessageId: core !== null ? null : view.streamingMessageId,
    liveReasoning: core !== null ? undefined : view.liveReasoning,
    messages: view.messages,
    thinkingDisplay,
    noticeHandlers: extrasNoticeHandlers,
  })

  const readAloudCapability = useReadAloudCapability(basePorts?.modelCapabilities ?? null)
  const readAloudAvailable = Platform.OS === 'web' && (readAloudCapability.known ? readAloudCapability.tts : true)
  const renderReadAloud = readAloudAvailable
    ? (messageId: string, text: string): ReactNode => (
        <ChatReadAloudButton
          messageId={messageId}
          text={text}
          onError={(message: string) => {
            console.warn(`[read-aloud] ${message}`)
          }}
        />
      )
    : undefined

  const enhancementMode = readContextEnhancementMode()
  const workbenchActions = useMemo<ChatScreenActions>(
    () => ({
      ...actions,
      continueGeneration: (messageId: string): void => {
        stopReadAloud()
        actions.continueGeneration(messageId)
      },
    }),
    [actions],
  )

  const sidebarMounted = persistentSidebar
    && (switchControllerRef.current.pendingTarget === null || switchControllerRef.current.pendingTarget === routeSessionToken)
    && departingRouteRef.current?.source !== routeSessionToken
  const overlayDrawerOpen = drawer.open && !persistentSidebar

  const headerSessionId = activeSessionId
  const cachedHeaderTitle = headerSessionId === null
    ? ''
    : sessions.sessions?.find((session) => session.id === headerSessionId)?.title
      || getCachedSessionSummary(runtime.container, headerSessionId)?.title
      || ''
  const resolvedHeaderTitle = headerSessionId === null
    ? view.title
    : cachedHeaderTitle
      || (view.session?.id === headerSessionId ? view.title : '')
      || (view.blockedReason === 'session-missing' ? '' : translateUntrusted('untitledChat'))
  useEffect(() => {
    if (Platform.OS !== 'web') return undefined
    const isDark = tokens.scheme === 'dark'
    if (backdrop.kind === 'none') {
      setWebRouteSurfaceChromeOverride(null)
      return undefined
    }
    setWebRouteSurfaceChromeOverride(resolveSyncBackdropTopColor(backdrop, isDark, tokens.color.bg))
    if (backdrop.kind !== 'default' && backdrop.kind !== 'custom') {
      return () => setWebRouteSurfaceChromeOverride(null)
    }
    let alive = true
    const maskAlpha =
      backdrop.kind === 'default'
        ? (isDark ? 0.6 : 0.75)
        : 1 - Math.min(100, Math.max(0, backdrop.opacity)) / 100
    void sampleWebBackdropImageTopRgb(backdrop.url).then((rgb) => {
      if (alive && rgb !== null) {
        setWebRouteSurfaceChromeOverride(blendRgbWithBackdropMask(rgb, isDark, maskAlpha))
      }
    })
    return () => {
      alive = false
      setWebRouteSurfaceChromeOverride(null)
    }
  }, [backdrop, tokens.color.bg, tokens.scheme])
  const backdropElement = <ChatBackdrop resolved={backdrop} dark={tokens.scheme === 'dark'} />
  const headerWithBranchElement = (
    <>
      <ChatHeader
        topInset={insets.top}
        title={resolvedHeaderTitle}
        {...(persistentSidebar ? {} : { onOpenMenu: () => drawer.openDrawer() })}
        onOpenSettings={() => setSettingsOpen(true)}
        onStartNewChat={startNewChat}
        onTitleDoubleTap={requestScrollToFirstMessage}
      />
      {!persistentSidebar && !drawer.mounted ? (
        <LegacyRecoveryBanner surface="home" recovery={runtime.legacyRecovery} bootFailure={runtime.bootFailure} onRetryBoot={runtime.retryBoot} />
      ) : null}
      {view.branchOrigin && view.branchOrigin.sessionId !== knownSessionId && shellPorts ? (
        <CreativeBranchSource
          key={view.branchOrigin.sessionId}
          sourceId={view.branchOrigin.sessionId}
          ports={shellPorts}
          summaries={sessions.sessions}
          onReturn={requestSessionSwitch}
        />
      ) : null}
    </>
  )

  return (
    <RootModalGlassProvider>
    <ChatRouteBlurTarget style={styles.page}>
    <AttachmentPanelDismissRegion
      visible={attachmentPanelOpen}
      onDismiss={closeAttachmentPanel}
      style={[styles.page, { backgroundColor: !persistentSidebar && drawer.mounted ? (tokens.scheme === 'dark' ? '#0f1116' : '#fdfefe') : tokens.color.bg }]}
    >
      <ChatDrawer
        legacyRecovery={runtime.legacyRecovery}
        historyScope={runtime.container ?? undefined}
        open={sidebarMounted || overlayDrawerOpen}
        mounted={sidebarMounted || (!persistentSidebar && drawer.mounted)}
        persistent={persistentSidebar}
        panelStyle={persistentSidebar ? undefined : drawer.drawerPanelStyle}
        leftInset={screenInsets.left}
        makeClosePan={drawer.makePan}
        width={drawerWidth}
        topInset={insets.top}
        bottomInset={insets.bottom}
        groups={sessions.groups}
        visibleGroups={sessions.visibleGroups}
        query={sessions.query}
        onQueryChange={sessions.setQuery}
        sessionsLoaded={sessions.sessions !== null}
        loadFailed={sessions.loadFailed}
        activeSessionId={activeSessionId}
        selecting={sessions.selecting}
        selectedIds={sessions.selectedIds}
        selectedSet={sessions.selectedSet}
        allSessionIds={sessions.allSessionIds}
        renamingSessionId={sessions.renaming === null ? null : sessions.renaming.id}
        renameDraft={sessions.renameDraft}
        onRenameDraftChange={sessions.setRenameDraft}
        onCommitRename={(draft) => void sessions.commitRename(draft)}
        onCancelRename={sessions.cancelRename}
        unreadAnnouncements={announcements.unread}
        sessionBusy={sessions.busy}
        onRetryLoad={() => {
          if (shellPorts === null) {
            runtime.retryBoot?.()
            return
          }
          void sessions.reload()
        }}
        onClose={drawer.closeDrawer}
        onStartNewChat={startNewChat}
        onOpenSettings={openDrawerSettings}
        onEnterSelection={sessions.enterSelection}
        onExitSelection={sessions.exitSelection}
        onSelectAll={sessions.selectAll}
        onToggleSelected={sessions.toggleSelected}
        onSwitchSession={switchSession}
        onPrefetchSession={sessions.prefetchSession}
        onTogglePin={sessions.togglePinned}
        onReorderPinned={sessions.reorderPinned}
        onRename={sessions.openRename}
        onDelete={sessions.openDelete}
      />

      <Animated.View pointerEvents={overlayDrawerOpen ? 'none' : 'auto'} style={[styles.chatSurface, {
        backgroundColor: tokens.color.bg,
        ...(isLiquidGlass ? {} : { paddingTop: insets.top }),
        ...(isLiquidGlass && !persistentSidebar && drawer.mounted
          ? (tokens.scheme === 'dark' ? styles.floatingChatCardDark : styles.floatingChatCardLight)
          : null),
        marginLeft: screenInsets.left + (persistentSidebar ? drawerWidth : 0),
        marginRight: screenInsets.right,
      }, drawer.chatStyle]}>
        <Animated.View collapsable={false} style={[styles.page, drawer.chatClipStyle]}>
        <View collapsable={false} ref={chatSurfaceRef} style={styles.page} accessibilityElementsHidden={overlayDrawerOpen} importantForAccessibility={overlayDrawerOpen ? 'no-hide-descendants' : 'auto'} aria-hidden={overlayDrawerOpen}>
          {isLiquidGlass ? null : (
            <>
              {backdropElement}
              {headerWithBranchElement}
            </>
          )}
          <ChatWorkbench
            backdropSlot={isLiquidGlass && backdrop.kind !== 'none' ? backdropElement : undefined}
            headerSlot={isLiquidGlass ? headerWithBranchElement : undefined}
            core={core}
            liveReplyOptions={liveReplyOptions}
            enterKeyMode={enterKeyMode}
            readRecordedUsage={runtime.container?.ports.readRecordedUsage}
            usagePricingFor={usagePricingFor}
            managedBillingChannel={composerCatalog?.managed === true}
            onTelemetry={ports?.telemetry?.record}
            modelPicker={composerModels ? <ComposerModelPicker port={composerModels} chinese={locale === 'zh-CN'} initialCatalog={composerCatalog} channelKey={composerCatalog?.channelFingerprint} onCatalog={updateComposerCatalog} openRequest={modelPickerRequest} /> : undefined}
            {...(composerModels ? { onOpenModelPicker: () => setModelPickerRequest((request) => request + 1) } : {})}
            drawerPan={drawer.makePan}
            availableWidth={chatWidth}
            drawerSwipeEnabled={!persistentSidebar && !settingsOpen && !drawer.open && !keyboardVisible}
            keyboardVisible={keyboardVisible}
            transparentBackground={backdrop.kind !== 'none'}
            view={view}
            historySessionId={activeSessionId}
            loadOlderHistoryPage={actions.loadOlderHistoryPage}
            labels={labels}
            insets={insets}
            actions={workbenchActions}
            preferences={preferences}
            enhancementMode={enhancementMode}
            attachmentPanel={attachmentPanel}
            resolveImagePreview={resolveImagePreview}
            contextTrim={null}
            scrollToFirstToken={scrollToFirstToken}
            replyExtras={replyExtras}
            onToggleReplyExpanded={onToggleExpanded}
            renderReadAloud={renderReadAloud}
            onOpenSettingsAccount={() => go('/settings?page=account')}
            onOpenModels={() => go('/models')}
            onOpenSettingsData={() => go('/settings/data')}
            onOpenWallet={() => go('/wallet')}
            onOpenFeedback={(context) => setFeedbackContext(context)}
            forcedUpdate={
              runtime.updateGate.forced
                ? {
                    badgeLabel: '版本需升级',
                    versionLabel: runtime.updateGate.requiredVersionName,
                    title: '当前版本需要更新后使用',
                    subtitle:
                      runtime.updateGate.reason ??
                      '升级至最新版本即可恢复对话；当前仍可浏览历史记录或去设置导出备份',
                    actionLabel: '立即更新',
                    onPressUpdate: requestForcedUpdatePrompt,
                  }
                : null
            }
            {...richProps}
          />
        </View>
        {!persistentSidebar && drawer.mounted && (
          <Animated.View
            pointerEvents="none"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            aria-hidden
            style={[
              StyleSheet.absoluteFill,
              {
                backgroundColor: isLiquidGlass ? (tokens.scheme === 'dark' ? 'rgba(10, 14, 22, 0.48)' : 'rgba(255, 255, 255, 0.78)') : tokens.color.overlay,
              },
              drawer.maskStyle,
            ]}
          />
        )}
        </Animated.View>
      </Animated.View>
      {!persistentSidebar && drawer.open && (
        <GestureDetector gesture={drawer.makePan(-1, drawer.open)}>
          <Pressable
            testID={DRAWER_MASK_ID}
            focusable={false}
            tabIndex={-1}
            onPress={drawer.closeDrawer}
            style={[StyleSheet.absoluteFill, { left: screenInsets.left + drawerWidth, zIndex: 2 }]}
          />
        </GestureDetector>
      )}

      <ChatDrawerDialogs
        deleting={sessions.deletingIds !== null}
        confirmDelete={sessions.confirmDelete}
        cancelDelete={sessions.cancelDelete}
        busy={sessions.busy}
        actionError={sessions.actionError}
        clearActionError={sessions.clearActionError}
      />

      <ModelFeedbackSheet
        visible={feedbackContext !== null}
        context={feedbackContext}
        session={view.session}
        channel={channelDiagnosticHint?.channel ?? (composerCatalog?.managed === true ? 'builtin' : null)}
        managedBilling={channelDiagnosticHint?.managedBilling ?? (composerCatalog?.managed ?? null)}
        fallbackModel={channelDiagnosticHint?.model ?? composerCatalog?.current ?? null}
        connectivity={view.connectivity}
        platform={Platform.OS === 'ios' ? 'ios' : Platform.OS === 'android' ? 'android' : 'web'}
        previewPort={runtime.container?.ports.feedbackReport?.preview ?? null}
        submitPort={runtime.container?.ports.feedbackReport?.submit ?? null}
        onCopyText={async (text) => {
          if (runtime.container !== null) {
            await runtime.container.ports.adapters.clipboardAudio.writeText(text)
            return true
          }
          return copyChatTextWithoutPort(text)
        }}
        onNotice={(message) => preferences.showNotice(message)}
        onClose={() => setFeedbackContext(null)}
      />

      <Modal
        visible={unsupportedImageModalOpen}
        title={translateUntrusted('chat.attachment.imageUnsupportedTitle')}
        confirmLabel={translateUntrusted('chat.attachment.imageUnsupportedConfirm')}
        confirmButtonSize="m"
        showCancelButton={false}
        dismissible
        onConfirm={() => setUnsupportedImageModalOpen(false)}
        onRequestClose={() => setUnsupportedImageModalOpen(false)}
      >
        <AppText variant="body" tone="secondary">{translateUntrusted('chat.attachment.imageUnsupportedBody')}</AppText>
      </Modal>

      {announcements.popupItem === null ? null : (
        <AnnouncementPopup
          visible={announcements.popupOpen}
          title={announcements.popupItem.title}
          level={announcements.popupItem.level}
          metaText={formatAnnouncementTime(announcements.popupItem.publishedAt, Date.now(), announcementLabels)}
          body={announcements.popupItem.body}
          labels={announcementLabels}
          remainingSeconds={announcements.countdown.remainingSeconds}
          ready={announcements.countdown.ready}
          onConfirm={() => { announcements.closePopup(true) }}
          onRequestClose={() => { announcements.closePopup(false) }}
        />
      )}
    </AttachmentPanelDismissRegion>
    </ChatRouteBlurTarget>

    <ChatSettingsSheet
      visible={settingsOpen}
      hasSession={activeSessionId !== null && activeSessionId !== 'new'}
      onClose={() => setSettingsOpen(false)}
      bottomInset={insets.bottom}
      prompt={{
        draft: prompt.draft,
        saved: prompt.saved,
        onChange: prompt.setDraft,
        busy: prompt.busy,
        failed: prompt.failed,
        onSave: prompt.save,
        onCancel: prompt.cancel,
      }}
      background={{
        style: background.draft.style,
        opacity: background.draft.opacity,
        blur: background.draft.blur,
        imageUri: background.previewImageUri,
        busy: background.busy,
        failed: background.status === 'failed',
        onSelectStyle: background.setStyle,
        onOpacityChange: background.setOpacity,
        onBlurChange: background.setBlur,
        ...(background.upload === undefined ? {} : { onUpload: () => void background.upload?.() }),
        onSave: background.save,
        onReset: background.reset,
        onDiscard: background.revertDraft,
      }}
    />
    </RootModalGlassProvider>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1, overflow: 'hidden' },
  chatSurface: { flex: 1, zIndex: 1 },
  floatingChatCardLight: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(15, 23, 42, 0.048)',
    shadowColor: '#0f172a',
    shadowOffset: { width: -4, height: 6 },
    shadowOpacity: 0.078,
    shadowRadius: 24,
    elevation: 10,
  },
  floatingChatCardDark: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255, 255, 255, 0.09)',
    shadowColor: '#000000',
    shadowOffset: { width: -6, height: 8 },
    shadowOpacity: 0.52,
    shadowRadius: 28,
    elevation: 14,
  },
})
