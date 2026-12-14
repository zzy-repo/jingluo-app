import * as ReactNamespace from 'react'
import { useUiTheme } from '@jingluo/ui-native'
import { ClassicChatDrawer } from './ChatDrawerClassic.js'
import type { ComponentRef, ReactNode } from 'react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Animated,
  Easing,
  Pressable,
  SectionList,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type StyleProp,
  type ViewStyle,
} from 'react-native'
import { GestureDetector } from 'react-native-gesture-handler'
import Reanimated from 'react-native-reanimated'
import {
  AnnouncementBadge,
  Button,
  GlassSurface,
  IconCheckOutline16,
  IconCloseOutline16,
  IconEditOutline16,
  IconEllipsisOutline16,
  IconPanelLeftOutline16,
  IconPinOutline16,
  IconSearchOutline16,
  IconSettingsOutline16,
  IconTrashOutline16,
  Menu,
  NewChatIcon,
  testId,
  useTokens,
} from '@jingluo/ui-native'
import type { SessionGroup } from '../../../../../src/features/sessions/index.js'
import type { SessionSummary } from '../../../../../src/services/chat/index.js'
import { DrawerGlassViewport } from '../../shell/adapters/glassSurfaceAdapter.js'
import type { ShellLegacyRecovery } from '../../shell/providers.js'
import { LegacyRecoveryBanner } from './LegacyRecoveryBanner.js'
import { PINNED_GROUP_KEY, drawerPlaceholderKey, sessionRowTitle } from './chatDrawerViewModel.js'
import { translateUntrusted } from './chatI18n.js'
import { dismissKeyboard, listKeyboardDismissMode, supportsNativeDrawerSwipe, usesWebChatRenderer } from './chatPlatformAdapter.js'
import { useWorkbenchI18n } from './chatScreenLabels.js'
import {
  captureDrawerScrollAnchor,
  restoreDrawerScrollOffset,
  type DrawerScrollAnchor,
  type DrawerScrollRow,
} from './drawerScrollAnchor.js'
import { EXPORT_UNWIRED_HINT, useChatDrawerExport } from './useChatDrawerExport.js'
import type { useChatDrawerTransition } from './useChatDrawerTransition.js'
import {
  PinnedAwareCellRenderer,
  PinnedDraggingScope,
  PinnedSessionRowShell,
  usePinnedDrawerDragController,
  type PinnedDrawerDragController,
} from './usePinnedSessionDrag.js'

const SELECTION_ENTER_ID = testId('chat', 'siderSelectionEnter')
const SELECTION_ALL_ID = testId('chat', 'siderSelectionAll')
const SELECTION_CANCEL_ID = testId('chat', 'siderSelectionCancel')
const SELECTION_DELETE_ID = testId('chat', 'siderSelectionDelete')
const SELECTION_EXPORT_ID = testId('chat', 'siderSelectionExport')
const DRAWER_ID = testId('chat', 'siderDrawer')
export const DRAWER_MASK_ID = testId('chat', 'siderMask')
const RENAME_INPUT_ID = testId('chat', 'siderRenameInput')
const RENAME_CONFIRM_ID = testId('chat', 'siderRenameConfirm')
const RENAME_MODAL_BLUR_GUARD_MS = 450
const DRAWER_SEARCH_ID = testId('chat', 'siderSearch')
const DRAWER_SEARCH_CLEAR_ID = testId('chat', 'siderSearchClear')
const DRAWER_RETRY_ID = testId('chat', 'siderRetry')

const useDeferredOrImmediate = <T,>(value: T): T => {
  const hook = (ReactNamespace as { readonly useDeferredValue?: <V>(v: V) => V }).useDeferredValue
  return typeof hook === 'function' ? hook(value) : value
}

const DrawerSessionRow = memo(function DrawerSessionRow(props: {
  readonly session: SessionSummary
  readonly title: string
  readonly originalTitle: string
  readonly pinned: boolean
  readonly pinnedDrag: PinnedDrawerDragController | undefined
  readonly active: boolean
  readonly selecting: boolean
  readonly selected: boolean
  readonly renaming: boolean
  readonly renameDraft: string
  readonly onRenameDraftChange: (draft: string) => void
  readonly onCommitRename: (overrideDraft?: string) => void
  readonly onCancelRename: () => void
  readonly onSwitchSession: (id: string) => void
  readonly onPrefetchSession?: ((id: string) => void) | undefined
  readonly onToggleSelected: (id: string) => void
  readonly onTogglePin: (summary: SessionSummary) => void
  readonly onRename: (summary: SessionSummary) => void
  readonly onDeleteSingle: (id: string) => void
}) {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const pinnedLabel = translateUntrusted('sessionPinnedLabel')
  const activeTextColor = isDark ? '#f8fafc' : '#111827'
  const rowTextColor = isDark ? '#e6ebf5' : '#181c24'
  const fade = useRef(new Animated.Value(1)).current
  const renameInputRef = useRef<ComponentRef<typeof TextInput>>(null)
  const skipBlurCommitRef = useRef(false)
  const renameOpenedAtRef = useRef(0)
  const transientBlurCountRef = useRef(0)
  const userEditedSinceOpenRef = useRef(false)
  const latestDraftRef = useRef(props.renameDraft)
  latestDraftRef.current = props.renameDraft
  const { fadeMs, themeFadeFromOpacity, easeIosBezier } = tokens.motion

  useEffect(() => {
    if (!props.renaming) {
      skipBlurCommitRef.current = false
      transientBlurCountRef.current = 0
      userEditedSinceOpenRef.current = false
      return
    }
    renameOpenedAtRef.current = Date.now()
    transientBlurCountRef.current = 0
    userEditedSinceOpenRef.current = false
    // Menu 透明 RNModal 在部分 Android ROM 上销毁 Dialog 窗口归还焦点耗时可达 120~350ms，阶梯补焦且已聚焦时不重复触发。
    const ensureFocused = () => {
      const input = renameInputRef.current as (ComponentRef<typeof TextInput> & { isFocused?: () => boolean }) | null
      if (input !== null && input.isFocused?.() !== true) {
        input.focus()
      }
    }
    const focusTimerFast = setTimeout(ensureFocused, 48)
    const focusTimerLate = setTimeout(ensureFocused, 180)
    return () => {
      clearTimeout(focusTimerFast)
      clearTimeout(focusTimerLate)
    }
  }, [props.renaming])

  useEffect(() => {
    if (!props.active) {
      fade.setValue(1)
      return
    }
    fade.setValue(themeFadeFromOpacity)
    const animation = Animated.timing(fade, {
      toValue: 1,
      duration: fadeMs,
      easing: Easing.bezier(easeIosBezier[0], easeIosBezier[1], easeIosBezier[2], easeIosBezier[3]),
      useNativeDriver: true,
    })
    animation.start()
    return () => animation.stop()
  }, [props.active, fade, fadeMs, themeFadeFromOpacity, easeIosBezier])

  // 严禁在 if (props.renaming) / if (props.selecting) 提前返回之后调用 Hook（修复点击重命名/多选崩溃）。
  const menuOptions = useMemo(
    () => [
      {
        key: 'pin',
        label: props.pinned
          ? translateUntrusted('sessionItemMenuUnpinOption')
          : translateUntrusted('sessionItemMenuPinOption'),
        icon: <IconPinOutline16 size={16} color={tokens.color.textSecondary} />,
        onSelect: () => props.onTogglePin(props.session),
      },
      {
        key: 'rename',
        label: translateUntrusted('sessionItemMenuRenameOption'),
        icon: <IconEditOutline16 size={16} color={tokens.color.textSecondary} />,
        onSelect: () => props.onRename(props.session),
      },
      {
        key: 'delete',
        label: translateUntrusted('delete'),
        icon: <IconTrashOutline16 size={16} color={tokens.color.danger} />,
        danger: true,
        onSelect: () => props.onDeleteSingle(props.session.id),
      },
    ],
    [
      props.pinned,
      props.session,
      props.onTogglePin,
      props.onRename,
      props.onDeleteSingle,
      tokens.color.textSecondary,
      tokens.color.danger,
    ],
  )

  const submitOrCancelRename = (overrideDraft?: string) => {
    const candidate = typeof overrideDraft === 'string' ? overrideDraft : latestDraftRef.current
    const trimmed = candidate.trim()
    if (trimmed === '' || trimmed === props.originalTitle) {
      props.onCancelRename()
      return
    }
    props.onCommitRename(trimmed)
  }

  if (props.renaming) {
    return (
      <View
        style={[
          styles.renameRow,
          {
            borderColor: isDark ? 'rgba(255, 255, 255, 0.28)' : 'rgba(0, 0, 0, 0.20)',
            backgroundColor: isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(255, 255, 255, 0.94)',
          },
        ]}
      >
        <TextInput
          ref={renameInputRef}
          testID={RENAME_INPUT_ID}
          accessibilityLabel={translateUntrusted('sessionItemMenuRenameOption')}
          placeholder={props.title}
          placeholderTextColor={tokens.color.textMuted}
          style={[styles.renameInput, { color: tokens.color.text }]}
          value={props.renameDraft}
          onChangeText={(next) => {
            userEditedSinceOpenRef.current = true
            latestDraftRef.current = next
            props.onRenameDraftChange(next)
          }}
          autoFocus
          selectTextOnFocus
          returnKeyType="done"
          onSubmitEditing={(event) => {
            skipBlurCommitRef.current = true
            const submittedText = typeof event?.nativeEvent?.text === 'string' ? event.nativeEvent.text : undefined
            submitOrCancelRename(submittedText)
          }}
          onKeyPress={(event) => {
            if (event.nativeEvent.key === 'Escape') {
              skipBlurCommitRef.current = true
              props.onCancelRename()
            }
          }}
          onBlur={() => {
            if (skipBlurCommitRef.current) {
              skipBlurCommitRef.current = false
              return
            }
            if (
              !userEditedSinceOpenRef.current &&
              transientBlurCountRef.current < 2 &&
              latestDraftRef.current === props.originalTitle &&
              Date.now() - renameOpenedAtRef.current < RENAME_MODAL_BLUR_GUARD_MS
            ) {
              transientBlurCountRef.current += 1
              setTimeout(() => {
                renameInputRef.current?.focus()
              }, 32)
              return
            }
            submitOrCancelRename()
          }}
        />
        <Pressable
          testID={RENAME_CONFIRM_ID}
          accessibilityRole="button"
          accessibilityLabel={translateUntrusted('confirm')}
          hitSlop={8}
          onPressIn={() => {
            skipBlurCommitRef.current = true
          }}
          onPress={() => {
            skipBlurCommitRef.current = true
            dismissKeyboard()
            submitOrCancelRename()
          }}
          style={({ pressed }) => [
            styles.renameConfirmButton,
            {
              backgroundColor: pressed ? tokens.color.interactiveHover : 'transparent',
              opacity: pressed ? 0.72 : 1,
            },
          ]}
        >
          <IconCheckOutline16 size={16} color={tokens.color.accent} />
        </Pressable>
      </View>
    )
  }

  if (props.selecting) {
    return (
      <Pressable
        accessibilityRole="checkbox"
        accessibilityLabel={props.title}
        accessibilityState={{ checked: props.selected }}
        onPress={() => props.onToggleSelected(props.session.id)}
        style={({ pressed }) => [
          styles.sessionRow,
          props.selected
            ? { backgroundColor: isDark ? 'rgba(255, 255, 255, 0.11)' : 'rgba(0, 0, 0, 0.055)' }
            : null,
          { opacity: pressed ? 0.72 : 1 },
        ]}
      >
        <View
          style={[
            styles.sessionCheck,
            props.selected
              ? { backgroundColor: tokens.color.text, borderColor: tokens.color.text }
              : { borderColor: isDark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(0, 0, 0, 0.18)' },
          ]}
        >
          {props.selected ? <IconCheckOutline16 size={16} color={tokens.color.bg} /> : null}
        </View>
        <Text style={[styles.sessionTitle, styles.sessionTitleAfterCheck, { color: rowTextColor }]} numberOfLines={1}>
          {props.title}
        </Text>
      </Pressable>
    )
  }

  const titleNode = (
    <Text
      style={[
        styles.sessionTitle,
        {
          color: props.active ? activeTextColor : rowTextColor,
          fontWeight: props.active ? '500' : '400',
        },
      ]}
      numberOfLines={1}
    >
      {props.title}
    </Text>
  )

  const actionSlot = (
    <View style={styles.sessionAction}>
      <Menu options={menuOptions}>
        {({ open, toggle }) => (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={translateUntrusted('more')}
            onPress={toggle}
            hitSlop={8}
            style={({ pressed }) => [
              styles.sessionActionButton,
              {
                backgroundColor: pressed || open ? tokens.color.interactiveHover : 'transparent',
                opacity: pressed || open || props.active ? 0.88 : 0.34,
              },
            ]}
          >
            <IconEllipsisOutline16 size={15} color={tokens.color.textSecondary} />
          </Pressable>
        )}
      </Menu>
    </View>
  )

  const rowContainerStyle = [
    styles.sessionRowSplit,
    props.active
      ? {
          backgroundColor: isDark ? 'rgba(255, 255, 255, 0.085)' : 'rgba(15, 23, 42, 0.045)',
        }
      : null,
  ]

  if (props.pinned && props.pinnedDrag !== undefined) {
    return (
      <PinnedSessionRowShell
        sessionId={props.session.id}
        controller={props.pinnedDrag}
        fade={fade}
        active={props.active}
        mainAccessibilityLabel={`${props.title}（${pinnedLabel}）`}
        pressedMainOpacity={0.72}
        onPrefetchMain={
          props.onPrefetchSession === undefined
            ? undefined
            : () => props.onPrefetchSession?.(props.session.id)
        }
        onPressMain={() => props.onSwitchSession(props.session.id)}
        rowContainerStyle={rowContainerStyle}
        draggingBackdropStyle={isDark ? styles.sessionRowDraggingDark : styles.sessionRowDraggingLight}
        mainStyle={styles.sessionRowMain}
        mainContent={titleNode}
        pinWrapStyle={styles.sessionPin}
        pinIcon={<IconPinOutline16 size={15} color={tokens.color.textSecondary} />}
        actionSlot={actionSlot}
      />
    )
  }

  return (
    <Animated.View style={{ opacity: fade }}>
      <View style={rowContainerStyle}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={props.title}
          accessibilityState={{ selected: props.active }}
          onPressIn={() => props.onPrefetchSession?.(props.session.id)}
          onPress={() => props.onSwitchSession(props.session.id)}
          style={({ pressed }) => [
            styles.sessionRowMain,
            { opacity: pressed ? 0.72 : 1 },
          ]}
        >
          {titleNode}
        </Pressable>
        {actionSlot}
      </View>
    </Animated.View>
  )
})

const DrawerHistoryDragRegion = ({
  pan,
  children,
}: {
  pan: ReturnType<ReturnType<typeof useChatDrawerTransition>['makePan']> | undefined
  children: ReactNode
}) => {
  const surface = (
    <View collapsable={false} style={styles.historyDragRegion}>
      {children}
    </View>
  )
  return pan === undefined || !supportsNativeDrawerSwipe() ? surface : <GestureDetector gesture={pan}>{surface}</GestureDetector>
}

const historyAnchors = new WeakMap<object, DrawerScrollAnchor>()

export interface ChatDrawerProps {
  readonly onRetryLoad?: (() => void) | undefined
  readonly historyScope?: object | undefined
  readonly open: boolean
  readonly mounted: boolean
  readonly persistent?: boolean
  readonly panelStyle?: StyleProp<ViewStyle>
  readonly leftInset?: number
  readonly makeClosePan?: ReturnType<typeof useChatDrawerTransition>['makePan']
  readonly width: number
  readonly topInset: number
  readonly bottomInset: number
  readonly groups: readonly SessionGroup[]
  readonly visibleGroups: readonly SessionGroup[]
  readonly query: string
  readonly onQueryChange: (query: string) => void
  readonly sessionsLoaded: boolean
  readonly loadFailed: boolean
  readonly activeSessionId: string | null
  readonly selecting: boolean
  readonly selectedIds: readonly string[]
  readonly selectedSet: ReadonlySet<string>
  readonly allSessionIds: readonly string[]
  readonly renamingSessionId: string | null
  readonly renameDraft: string
  readonly onRenameDraftChange: (draft: string) => void
  readonly onCommitRename: (overrideDraft?: string) => void
  readonly onCancelRename: () => void
  readonly unreadAnnouncements: number
  readonly sessionBusy: boolean
  readonly onClose: () => void
  readonly onStartNewChat: () => void
  readonly onOpenSettings: () => void
  readonly onEnterSelection: () => void
  readonly onExitSelection: () => void
  readonly onSelectAll: () => void
  readonly onToggleSelected: (id: string) => void
  readonly onSwitchSession: (id: string) => void
  readonly onPrefetchSession?: (id: string) => void
  readonly onTogglePin: (summary: SessionSummary) => void
  readonly onReorderPinned?: ((orderedPinnedIds: readonly string[]) => void) | undefined
  readonly onRename: (summary: SessionSummary) => void
  readonly onDelete: (ids: readonly string[]) => void
  readonly legacyRecovery?: ShellLegacyRecovery | null | undefined
}

export function ChatDrawer(props: ChatDrawerProps): ReactNode {
  return useUiTheme() === 'liquid-glass' ? <LiquidGlassChatDrawer {...props} /> : <ClassicChatDrawer {...props} />
}

function LiquidGlassChatDrawer(props: ChatDrawerProps): ReactNode {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const i18n = useWorkbenchI18n()
  const exporter = useChatDrawerExport()
  const [searchFocused, setSearchFocused] = useState(false)
  const newChatLabel = translateUntrusted('newChat')
  const { onDelete, onCommitRename, onSwitchSession, renamingSessionId } = props
  const flushActiveRename = useCallback(() => {
    if (renamingSessionId !== null) {
      dismissKeyboard()
      onCommitRename()
    }
  }, [onCommitRename, renamingSessionId])
  const handleSwitchSession = useCallback(
    (id: string) => {
      if (renamingSessionId !== null) {
        dismissKeyboard()
        onCommitRename()
      }
      onSwitchSession(id)
    },
    [onCommitRename, onSwitchSession, renamingSessionId],
  )
  const handleDeleteSingleSession = useCallback(
    (id: string) => {
      onDelete([id])
    },
    [onDelete],
  )

  const showHistoryBar = props.sessionsLoaded && !props.loadFailed && props.allSessionIds.length > 0
  const showInlineHistoryBar = showHistoryBar && !props.selecting
  const hasSearchCapsule = props.allSessionIds.length > 0

  const deferredVisibleGroups = useDeferredOrImmediate(props.visibleGroups)
  const deferredQuery = useDeferredOrImmediate(props.query)
  const effectiveVisibleGroups = props.query.trim() === '' ? props.visibleGroups : deferredVisibleGroups
  const sections = useMemo(
    () =>
      effectiveVisibleGroups.map((group, index) => ({
        key: group.key,
        label: group.label,
        data: group.sessions,
        first: index === 0,
        last: index === effectiveVisibleGroups.length - 1,
      })),
    [effectiveVisibleGroups],
  )

  const { fontScale } = useWindowDimensions()
  const sectionHeaderHeight = Math.ceil(sectionHeaderLineHeight * fontScale) + sectionHeaderVerticalPadding
  const inlineHistoryBarHeight = Math.ceil(22 * fontScale) + 12

  const estimatedTopOverlayHeight =
    props.topInset +
    10 +
    38 +
    (hasSearchCapsule ? 10 + 44 : 0) +
    (showHistoryBar && props.selecting ? 10 + 36 : 0) +
    6
  const estimatedBottomOverlayHeight = Math.max(10, props.bottomInset + 10) + 46 + (props.selecting ? 56 : 0)

  const [measuredTopOverlay, setMeasuredTopOverlay] = useState(0)
  const [measuredBottomOverlay, setMeasuredBottomOverlay] = useState(0)
  const effectiveTopInset = measuredTopOverlay > 0 ? measuredTopOverlay : estimatedTopOverlayHeight
  const effectiveBottomInset = measuredBottomOverlay > 0 ? measuredBottomOverlay : estimatedBottomOverlayHeight
  const listTopPadding = effectiveTopInset + sessionListTopPadding
  const listBottomPadding = effectiveBottomInset + 10

  const { cellLayouts, scrollRows } = useMemo(() => {
    const layouts: { index: number; length: number; offset: number }[] = []
    const rows: DrawerScrollRow[] = []
    let offset = listTopPadding
    const append = (length: number) => {
      layouts.push({ index: layouts.length, length, offset })
      offset += length
    }
    for (const section of sections) {
      const headerLen = sectionHeaderHeight + (section.first && showInlineHistoryBar ? inlineHistoryBarHeight : 0)
      append(headerLen)
      for (const session of section.data) {
        rows.push({ id: session.id, offset, length: sessionRowHeight })
        append(sessionRowHeight)
      }
      append(section.last ? 0 : sectionGap)
    }
    return { cellLayouts: layouts, scrollRows: rows }
  }, [inlineHistoryBarHeight, listTopPadding, sectionHeaderHeight, sections, showInlineHistoryBar])

  const filter = deferredQuery.trim()
  const pinnedSessions = useMemo(
    () => (sections[0]?.key === PINNED_GROUP_KEY ? sections[0].data : []),
    [sections],
  )
  const pinnedDrag = usePinnedDrawerDragController({
    pinnedSessions,
    enabled:
      props.open &&
      !props.selecting &&
      props.renamingSessionId === null &&
      !props.sessionBusy &&
      props.query.trim() === '',
    rowHeight: sessionRowHeight,
    onReorderPinned: props.onReorderPinned,
  })

  const historyAnchor = useRef<DrawerScrollAnchor | undefined>(undefined)
  const searchAnchor = useRef<{ filter: string; anchor: DrawerScrollAnchor | undefined } | undefined>(undefined)
  const list = useRef<SectionList<SessionSummary>>(null)
  const listMount = useRef<
    { filter: string; hasRows: boolean; offset: { x: number; y: number }; restoredOnWeb: boolean } | undefined
  >(undefined)
  const hasRows = scrollRows.length > 0
  if (!props.mounted) {
    listMount.current = undefined
  } else if (listMount.current?.filter !== filter || listMount.current.hasRows !== hasRows) {
    const anchor =
      filter === ''
        ? (props.historyScope ? historyAnchors.get(props.historyScope) : historyAnchor.current)
        : (searchAnchor.current?.filter === filter ? searchAnchor.current.anchor : undefined)
    listMount.current = {
      filter,
      hasRows,
      offset: { x: 0, y: restoreDrawerScrollOffset(scrollRows, anchor) },
      restoredOnWeb: false,
    }
  }
  const appliedFilterRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!props.mounted) {
      appliedFilterRef.current = undefined
      return
    }
    if (appliedFilterRef.current === undefined) {
      appliedFilterRef.current = filter
      return
    }
    if (appliedFilterRef.current === filter) return
    appliedFilterRef.current = filter
    if (!hasRows) return
    const targetOffset = listMount.current?.offset ?? { x: 0, y: 0 }
    const scrollView = list.current?.getScrollResponder() as { scrollTo?: (opts: { x: number; y: number; animated: boolean }) => void } | null | undefined
    if (typeof scrollView?.scrollTo === 'function') {
      if (listMount.current) listMount.current.restoredOnWeb = true
      scrollView.scrollTo({ ...targetOffset, animated: false })
    }
  }, [filter, hasRows, props.mounted])

  const restoreWebOffset = () => {
    const mount = listMount.current
    if (!usesWebChatRenderer() || !mount || mount.restoredOnWeb || mount.offset.y === 0) return
    const scrollView = list.current?.getScrollResponder()
    if (!scrollView) return
    mount.restoredOnWeb = true
    scrollView.scrollTo({ ...mount.offset, animated: false })
  }
  const placeholderKey = drawerPlaceholderKey({ loadFailed: props.loadFailed, loaded: props.sessionsLoaded })
  const dragEnabled =
    !props.persistent &&
    props.open &&
    props.renamingSessionId === null &&
    !props.sessionBusy
  const { makeClosePan } = props
  const closePan = useMemo(
    () => makeClosePan?.(-1, dragEnabled, pinnedDrag.isDraggingShared),
    [makeClosePan, dragEnabled, pinnedDrag.isDraggingShared],
  )
  const listExtraData = useMemo(
    () => ({
      activeSessionId: props.activeSessionId,
      selecting: props.selecting,
      selectedSet: props.selectedSet,
      renamingSessionId: props.renamingSessionId,
      renameDraft: props.renameDraft,
      pinnedCanDrag: pinnedDrag.canDrag,
    }),
    [pinnedDrag.canDrag, props.activeSessionId, props.renameDraft, props.renamingSessionId, props.selectedSet, props.selecting],
  )
  if (!props.mounted) return null

  const drawerCanvasBg = isDark ? '#141414' : '#f8f8f8'
  const capsuleTint = isDark ? 'rgba(38, 38, 38, 0.78)' : 'rgba(255, 255, 255, 0.88)'
  const capsuleFallbackBg = isDark ? 'rgba(38, 38, 38, 0.92)' : 'rgba(255, 255, 255, 0.96)'
  const capsuleBorder = isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.04)'
  const mutedSectionColor = isDark ? '#8e8e93' : '#8e8e93'

  const renderInlineHistoryHeader = () => (
    <View style={[styles.inlineHistoryBar, { height: inlineHistoryBarHeight }]}>
      <Text style={[styles.listHeaderTitle, { color: mutedSectionColor }]} numberOfLines={1}>
        {translateUntrusted('historySiderTitle')}
      </Text>
      <Pressable
        testID={SELECTION_ENTER_ID}
        accessibilityRole="button"
        accessibilityLabel={translateUntrusted('historySelectModeEnter')}
        accessibilityState={{ disabled: props.allSessionIds.length === 0 }}
        accessibilityHint={props.allSessionIds.length === 0 ? i18n.drawer.selectUnavailable : undefined}
        hitSlop={10}
        disabled={props.allSessionIds.length === 0}
        onPress={() => { flushActiveRename(); props.onEnterSelection() }}
        style={({ pressed }) => [
          styles.listHeaderAction,
          {
            backgroundColor: pressed
              ? (isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(0, 0, 0, 0.05)')
              : 'transparent',
          },
        ]}
      >
        <Text style={[styles.listHeaderActionText, { color: tokens.color.textSecondary }]}>
          {translateUntrusted('historySelectModeEnter')}
        </Text>
      </Pressable>
    </View>
  )

  const topOverlay = (
    <View
      pointerEvents="box-none"
      onLayout={(event) => {
        const next = Math.round(event.nativeEvent.layout.height)
        setMeasuredTopOverlay((prev) => (prev === next ? prev : next))
      }}
      style={[styles.topOverlayWrap, { paddingTop: props.topInset + 10 }]}
    >
      <View style={styles.top}>
        <Text style={[styles.appName, { color: tokens.color.text }]} numberOfLines={1}>
          {i18n.appTitle}
        </Text>
        <View style={styles.topRightControls}>
          <View style={[styles.pillShadowWrap, isDark ? null : LIGHT_DRAWER_CAPSULE_SHADOW]}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={newChatLabel}
              onPress={() => { flushActiveRename(); props.onStartNewChat() }}
              style={({ pressed }) => [
                styles.newChatTouch,
                { transform: [{ scale: pressed ? tokens.motion.pressScale : 1 }] },
              ]}
            >
              {({ pressed }) => (
                <GlassSurface
                  variant="control"
                  material="clear"
                  surfaceScope="same-window"
                  interactive
                  pressed={pressed}
                  radius={tokens.radius.pill}
                  tintColor={capsuleTint}
                  fallbackBackgroundColor={capsuleFallbackBg}
                  borderColor={capsuleBorder}
                  style={styles.newChatPill}
                >
                  <View style={styles.newChatIcon}>
                    <NewChatIcon size={15} color={tokens.color.text} />
                  </View>
                  <Text style={[styles.newChatLabel, { color: tokens.color.text }]} numberOfLines={1}>
                    {newChatLabel}
                  </Text>
                </GlassSurface>
              )}
            </Pressable>
          </View>
          {!props.persistent && (
            <View style={[styles.pillShadowWrap, isDark ? null : LIGHT_DRAWER_CAPSULE_SHADOW]}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={translateUntrusted('collapseSiderbarButton')}
                onPress={() => { flushActiveRename(); props.onClose() }}
                hitSlop={6}
                style={({ pressed }) => ({
                  borderRadius: 17,
                  transform: [{ scale: pressed ? tokens.motion.pressScale : 1 }],
                })}
              >
                {({ pressed }) => (
                  <GlassSurface
                    variant="control"
                    material="clear"
                    surfaceScope="same-window"
                    interactive
                    pressed={pressed}
                    radius={17}
                    tintColor={capsuleTint}
                    fallbackBackgroundColor={capsuleFallbackBg}
                    borderColor={capsuleBorder}
                    style={styles.collapseButton}
                  >
                    <View pointerEvents="none" style={styles.collapseIconWrap}><IconPanelLeftOutline16 size={16} color={tokens.color.text} /></View>
                  </GlassSurface>
                )}
              </Pressable>
            </View>
          )}
        </View>
      </View>

      {hasSearchCapsule ? (
        <View style={[styles.searchShadowWrap, isDark ? null : LIGHT_DRAWER_CAPSULE_SHADOW]}>
          <GlassSurface
            variant="control"
            material="clear"
            surfaceScope="same-window"
            radius={tokens.radius.pill}
            tintColor={capsuleTint}
            fallbackBackgroundColor={capsuleFallbackBg}
            borderColor={searchFocused ? tokens.glass.surface.tintedBorderHighlight : capsuleBorder}
            style={styles.searchCapsule}
          >
            <View pointerEvents="none" style={styles.searchIcon}>
              <IconSearchOutline16 size={16} color={mutedSectionColor} />
            </View>
            <View style={styles.searchInputWrap}>
              <TextInput
                testID={DRAWER_SEARCH_ID}
                value={props.query}
                onChangeText={props.onQueryChange}
                placeholder={translateUntrusted('sessionSearchPlaceholder')}
                placeholderTextColor={mutedSectionColor}
                accessibilityLabel={translateUntrusted('sessionSearchPlaceholder')}
                style={[styles.searchInput, { color: tokens.color.text }]}
                inputMode="search"
                returnKeyType="search"
                autoCorrect={false}
                autoCapitalize="none"
                onFocus={() => setSearchFocused(true)}
                onBlur={() => setSearchFocused(false)}
              />
            </View>
            {props.query.length > 0 ? (
              <Pressable
                testID={DRAWER_SEARCH_CLEAR_ID}
                accessibilityRole="button"
                accessibilityLabel={translateUntrusted('sessionSearchClear')}
                onPress={() => props.onQueryChange('')}
                hitSlop={4}
                style={styles.searchClear}
              >
                <IconCloseOutline16 size={14} color={mutedSectionColor} />
              </Pressable>
            ) : null}
          </GlassSurface>
        </View>
      ) : null}

      {showHistoryBar && props.selecting ? (
        <View style={[styles.selectingPillWrap, isDark ? null : LIGHT_DRAWER_CAPSULE_SHADOW]}>
          <GlassSurface
            variant="control"
            material="clear"
            surfaceScope="same-window"
            radius={tokens.radius.pill}
            tintColor={capsuleTint}
            fallbackBackgroundColor={capsuleFallbackBg}
            borderColor={capsuleBorder}
            style={styles.selectingHeaderPill}
          >
            <Text style={[styles.listHeaderTitle, { color: mutedSectionColor }]} numberOfLines={1}>
              {translateUntrusted('historySiderTitle')}
            </Text>
            <View style={styles.listHeaderActions}>
              <Pressable
                testID={SELECTION_ALL_ID}
                accessibilityRole="button"
                accessibilityLabel={translateUntrusted('historySelectAll')}
                hitSlop={10}
                onPress={props.onSelectAll}
                style={({ pressed }) => [styles.listHeaderAction, pressed && { opacity: 0.6 }]}
              >
                <Text style={[styles.listHeaderActionText, { color: tokens.color.text }]}>
                  {translateUntrusted('historySelectAll')}
                </Text>
              </Pressable>
              <Pressable
                testID={SELECTION_CANCEL_ID}
                accessibilityRole="button"
                accessibilityLabel={translateUntrusted('cancel')}
                hitSlop={10}
                onPress={props.onExitSelection}
                style={({ pressed }) => [styles.listHeaderAction, pressed && { opacity: 0.6 }]}
              >
                <Text style={[styles.listHeaderActionText, { color: tokens.color.textSecondary }]}>
                  {translateUntrusted('cancel')}
                </Text>
              </Pressable>
            </View>
          </GlassSurface>
        </View>
      ) : null}
      <LegacyRecoveryBanner surface="drawer" recovery={props.legacyRecovery} />
    </View>
  )

  const bottomOverlay = (
    <View
      pointerEvents="box-none"
      onLayout={(event) => {
        const next = Math.round(event.nativeEvent.layout.height)
        setMeasuredBottomOverlay((prev) => (prev === next ? prev : next))
      }}
      style={[styles.bottomOverlayWrap, { paddingBottom: Math.max(10, props.bottomInset + 10) }]}
    >
      {props.selecting ? (
        <GlassSurface
          variant="capsule"
          material="regular"
          surfaceScope="same-window"
          radius={18}
          tintColor={capsuleTint}
          fallbackBackgroundColor={capsuleFallbackBg}
          borderColor={capsuleBorder}
          style={styles.selectionBar}
        >
          <Text style={[styles.selectionCount, { color: tokens.color.textMuted }]} numberOfLines={1}>
            {translateUntrusted('historyExportSelectedCount', { count: props.selectedIds.length })}
          </Text>
          <Button
            testID={SELECTION_EXPORT_ID}
            label={translateUntrusted('historyExportSelected')}
            variant="secondary"
            size="m"
            disabled={!exporter.available || exporter.exporting}
            busy={exporter.exporting}
            busyLabel={translateUntrusted('historyExportSelected')}
            accessibilityHint={exporter.available ? undefined : EXPORT_UNWIRED_HINT}
            onPress={() => {
              void (async () => {
                if (await exporter.exportSelected(props.selectedIds)) props.onExitSelection()
              })()
            }}
          />
          <Button
            testID={SELECTION_DELETE_ID}
            label={translateUntrusted('delete')}
            variant="danger"
            size="m"
            disabled={props.selectedIds.length === 0 || props.sessionBusy}
            onPress={() => props.onDelete(props.selectedIds)}
          />
          {exporter.status === null ? null : (
            <Text
              accessibilityLiveRegion="polite"
              numberOfLines={2}
              style={[
                styles.selectionStatus,
                { color: exporter.status.tone === 'error' ? tokens.color.danger : tokens.color.textMuted },
              ]}
            >
              {exporter.status.text}
            </Text>
          )}
        </GlassSurface>
      ) : null}

      <View style={[styles.settingsShadowWrap, isDark ? null : LIGHT_DRAWER_CAPSULE_SHADOW]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={i18n.nav.settings}
          onPress={() => { flushActiveRename(); props.onOpenSettings() }}
          style={({ pressed }) => ({
            borderRadius: 22,
            transform: [{ scale: pressed ? 0.975 : 1 }],
          })}
        >
          {({ pressed }) => (
            <GlassSurface
              variant="control"
              material="clear"
              surfaceScope="same-window"
              interactive
              pressed={pressed}
              radius={22}
              tintColor={capsuleTint}
              fallbackBackgroundColor={capsuleFallbackBg}
              borderColor={capsuleBorder}
              style={styles.settingsCapsule}
            >
              <View style={styles.settingsIcon}>
                <IconSettingsOutline16 size={19} color={tokens.color.text} />
              </View>
              <Text style={[styles.settingsLabel, { color: tokens.color.text }]} numberOfLines={1}>
                {i18n.nav.settings}
              </Text>
              <View style={styles.settingsBadge}>
                <AnnouncementBadge count={props.unreadAnnouncements} />
              </View>
            </GlassSurface>
          )}
        </Pressable>
      </View>
    </View>
  )

  return (
    <View
      style={[
        StyleSheet.absoluteFill,
        props.persistent ? null : { backgroundColor: drawerCanvasBg },
      ]}
      pointerEvents={props.open ? 'box-none' : 'none'}
      importantForAccessibility={props.open ? 'auto' : 'no-hide-descendants'}
      accessibilityElementsHidden={!props.open}
    >
      <Reanimated.View
        testID={DRAWER_ID}
        pointerEvents={props.open ? 'auto' : 'none'}
        accessibilityViewIsModal={props.open && !props.persistent}
        onAccessibilityEscape={props.persistent ? undefined : props.onClose}
        accessibilityElementsHidden={!props.open}
        importantForAccessibility={props.open ? 'auto' : 'no-hide-descendants'}
        aria-hidden={!props.open}
        style={[
          styles.drawer,
          props.persistent
            ? {
                width: props.width,
                left: props.leftInset ?? 0,
                backgroundColor: drawerCanvasBg,
                borderRightWidth: StyleSheet.hairlineWidth,
                borderRightColor: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.06)',
              }
            : {
                left: props.leftInset ?? 0,
                right: -Math.ceil(props.width * 0.25),
                backgroundColor: drawerCanvasBg,
              },
          props.panelStyle,
        ]}
      >
        <DrawerGlassViewport
          backgroundColor={drawerCanvasBg}
          active={props.mounted}
          initialTopHeight={effectiveTopInset}
          initialBottomHeight={effectiveBottomInset}
          contentWidth={props.persistent ? undefined : props.width}
          topOverlay={topOverlay}
          bottomOverlay={bottomOverlay}
          renderList={() => (
            <PinnedDraggingScope value={pinnedDrag.activeCellId}>
              <DrawerHistoryDragRegion pan={closePan}>
                <SectionList
                  ref={list}
                  key={hasRows ? 'rows' : 'empty'}
                  style={styles.sessionList}
                  contentContainerStyle={{
                    paddingTop: listTopPadding,
                    paddingBottom: listBottomPadding,
                  }}
                  sections={sections}
                  extraData={listExtraData}
                  CellRendererComponent={PinnedAwareCellRenderer}
                  getItemLayout={(_, index) => cellLayouts[index]!}
                  initialNumToRender={12}
                  maxToRenderPerBatch={10}
                  windowSize={7}
                  stickySectionHeadersEnabled={false}
                  showsVerticalScrollIndicator={false}
                  keyExtractor={(session) => session.id}
                  keyboardShouldPersistTaps="handled"
                  keyboardDismissMode={listKeyboardDismissMode()}
                  contentOffset={listMount.current?.offset}
                  onContentSizeChange={restoreWebOffset}
                  scrollEventThrottle={32}
                  onScroll={(event) => {
                    if (!props.open || !hasRows) return
                    const anchor = captureDrawerScrollAnchor(
                      scrollRows,
                      event.nativeEvent.contentOffset.y,
                      effectiveTopInset,
                    )
                    if (filter === '') {
                      historyAnchor.current = anchor
                      if (props.historyScope && anchor) historyAnchors.set(props.historyScope, anchor)
                    } else searchAnchor.current = { filter, anchor }
                  }}
                  ListEmptyComponent={
                    <View>
                      {showInlineHistoryBar ? renderInlineHistoryHeader() : null}
                      {props.query.trim() !== '' ? (
                        <Text style={[styles.searchEmpty, { color: mutedSectionColor }]}>
                          {translateUntrusted('sessionSearchEmpty')}
                        </Text>
                      ) : (
                        placeholderKey === 'sessionListLoadFailed' && props.onRetryLoad !== undefined ? (
                          <View style={{ alignItems: 'flex-start', paddingHorizontal: 10, paddingTop: 12, paddingBottom: 12, gap: 10 }}>
                            <Text style={{ fontSize: 14, lineHeight: 22, color: mutedSectionColor }}>
                              {translateUntrusted(placeholderKey)}
                            </Text>
                            <Button
                              testID={DRAWER_RETRY_ID}
                              label={translateUntrusted('retry')}
                              variant="secondary"
                              size="s"
                              onPress={props.onRetryLoad}
                            />
                          </View>
                        ) : (
                          <Text style={[styles.drawerEmpty, { color: mutedSectionColor }]}>
                            {placeholderKey === null ? null : translateUntrusted(placeholderKey)}
                          </Text>
                        )
                      )}
                    </View>
                  }
                  renderSectionHeader={({ section }) => (
                    <View
                      style={{
                        height:
                          sectionHeaderHeight +
                          (section.first && showInlineHistoryBar ? inlineHistoryBarHeight : 0),
                        justifyContent: 'flex-end',
                      }}
                    >
                      {section.first && showInlineHistoryBar ? renderInlineHistoryHeader() : null}
                      <Pressable
                        disabled={props.renamingSessionId === null}
                        onPress={flushActiveRename}
                        style={{ height: sectionHeaderHeight, justifyContent: 'center' }}
                      >
                        <Text style={[styles.sectionHeader, { color: mutedSectionColor }]} numberOfLines={1}>
                          {section.label}
                        </Text>
                      </Pressable>
                    </View>
                  )}
                  renderSectionFooter={({ section }) =>
                    section.last ? null : (
                      <Pressable
                        disabled={props.renamingSessionId === null}
                        onPress={flushActiveRename}
                        style={styles.sectionRows}
                      />
                    )
                  }
                  ListFooterComponent={
                    props.renamingSessionId !== null ? (
                      <Pressable
                        accessibilityRole="none"
                        onPress={flushActiveRename}
                        style={styles.renameBlankDismissZone}
                      />
                    ) : undefined
                  }
                  renderItem={({ item: session }) => {
                    const isRenaming = props.renamingSessionId === session.id
                    const isPinned = typeof session.pinnedAt === 'number'
                    return (
                      <DrawerSessionRow
                        session={session}
                        title={sessionRowTitle(session.title, translateUntrusted('untitledChat'))}
                        originalTitle={session.title}
                        pinned={isPinned}
                        pinnedDrag={isPinned ? pinnedDrag : undefined}
                        active={session.id === props.activeSessionId}
                        selecting={props.selecting}
                        selected={props.selectedSet.has(session.id)}
                        renaming={isRenaming}
                        renameDraft={isRenaming ? props.renameDraft : ''}
                        onRenameDraftChange={props.onRenameDraftChange}
                        onCommitRename={props.onCommitRename}
                        onCancelRename={props.onCancelRename}
                        onSwitchSession={handleSwitchSession}
                        onPrefetchSession={props.onPrefetchSession}
                        onToggleSelected={props.onToggleSelected}
                        onTogglePin={props.onTogglePin}
                        onRename={props.onRename}
                        onDeleteSingle={handleDeleteSingleSession}
                      />
                    )
                  }}
                />
              </DrawerHistoryDragRegion>
            </PinnedDraggingScope>
          )}
        />
      </Reanimated.View>
    </View>
  )
}

const LIGHT_DRAWER_CAPSULE_SHADOW: ViewStyle = {
  shadowColor: '#0f172a',
  shadowOffset: { width: 0, height: 5 },
  shadowOpacity: 0.055,
  shadowRadius: 16,
  elevation: 0,
}

const sessionRowHeight = 44
const sessionListTopPadding = 6
const sectionGap = 18
const sectionHeaderLineHeight = 20
const sectionHeaderVerticalPadding = 8

const styles = StyleSheet.create({
  historyDragRegion: { flex: 1, minHeight: 0 },
  drawer: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    zIndex: 0,
    flexShrink: 0,
    flexDirection: 'column',
    overflow: 'hidden',
  },
  topOverlayWrap: {
    paddingHorizontal: 14,
    paddingBottom: 6,
  },
  top: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    height: 38,
    paddingLeft: 4,
    flexShrink: 0,
  },
  appName: {
    minWidth: 0,
    flexShrink: 1,
    paddingLeft: 2,
    fontSize: 19,
    lineHeight: 24,
    fontWeight: '600',
    letterSpacing: 0.2,
  },
  topRightControls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexShrink: 0,
  },
  pillShadowWrap: {
    borderRadius: 999,
  },
  newChatTouch: {
    borderRadius: 999,
  },
  newChatPill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    height: 34,
    paddingHorizontal: 13,
    borderRadius: 999,
  },
  newChatIcon: {
    flexDirection: 'row',
    marginRight: 5,
  },
  newChatLabel: {
    fontSize: 13.5,
    lineHeight: 18,
    fontWeight: '500',
  },
  collapseIconWrap: { alignItems: 'center', justifyContent: 'center' },
  collapseButton: {
    width: 34,
    height: 34,
    borderRadius: 17,
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchShadowWrap: {
    marginTop: 10,
    borderRadius: 999,
  },
  searchCapsule: {
    flexDirection: 'row',
    flexShrink: 0,
    alignItems: 'center',
    width: '100%',
    height: 44,
    paddingLeft: 14,
    paddingRight: 6,
    borderRadius: 999,
    gap: 8,
  },
  searchIcon: {
    zIndex: 1,
    width: 17,
    height: 17,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  searchInputWrap: { flex: 1, minWidth: 0, height: '100%', justifyContent: 'center', zIndex: 1 },
  searchInput: {
    flex: 1,
    minWidth: 0,
    height: '100%',
    padding: 0,
    fontSize: 15,
    lineHeight: 21,
  },
  searchClear: {
    zIndex: 1,
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  selectingPillWrap: {
    marginTop: 10,
    borderRadius: 999,
  },
  selectingHeaderPill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    height: 36,
    paddingHorizontal: 14,
    borderRadius: 999,
  },
  inlineHistoryBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingLeft: 10,
    paddingRight: 4,
  },
  listHeaderTitle: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '600',
    letterSpacing: 0.35,
  },
  listHeaderAction: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    minHeight: 30,
    paddingHorizontal: 10,
    borderRadius: 999,
  },
  listHeaderActions: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 0,
    gap: 4,
  },
  listHeaderActionText: {
    fontSize: 13.5,
    lineHeight: 18,
    fontWeight: '500',
  },
  searchEmpty: {
    paddingTop: 12,
    paddingBottom: 12,
    paddingHorizontal: 10,
    fontSize: 14,
    lineHeight: 22,
  },
  renameRow: {
    width: '100%',
    height: sessionRowHeight,
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 12,
    paddingRight: 4,
    borderRadius: 14,
    borderWidth: 1,
  },
  renameInput: {
    flex: 1,
    minWidth: 0,
    height: '100%',
    paddingHorizontal: 0,
    paddingVertical: 0,
    fontSize: 15.5,
  },
  renameConfirmButton: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    marginLeft: 4,
  },
  renameBlankDismissZone: {
    minHeight: 120,
    width: '100%',
  },
  sessionList: {
    flex: 1,
    paddingHorizontal: 14,
  },
  sectionRows: {
    height: sectionGap,
  },
  sectionHeader: {
    paddingHorizontal: 10,
    fontSize: 13,
    lineHeight: sectionHeaderLineHeight,
    fontWeight: '500',
  },
  sessionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    height: sessionRowHeight,
    paddingVertical: 10,
    paddingLeft: 10,
    paddingRight: 6,
    borderRadius: 14,
  },
  sessionRowSplit: {
    flexDirection: 'row',
    alignItems: 'center',
    height: sessionRowHeight,
    borderRadius: 14,
    paddingRight: 4,
  },
  sessionRowDraggingDark: {
    backgroundColor: 'rgba(40, 40, 40, 0.96)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255, 255, 255, 0.14)',
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.36,
    shadowRadius: 14,
    elevation: 6,
  },
  sessionRowDraggingLight: {
    backgroundColor: 'rgba(255, 255, 255, 0.98)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(15, 23, 42, 0.08)',
    shadowColor: '#0f172a',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.1,
    shadowRadius: 14,
    elevation: 6,
  },
  sessionRowMain: {
    flex: 1,
    minWidth: 0,
    alignSelf: 'stretch',
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 10,
    paddingVertical: 10,
  },
  sessionTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: 15.5,
    lineHeight: 22,
  },
  sessionPin: {
    alignSelf: 'stretch',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    paddingLeft: 6,
    paddingRight: 2,
  },
  sessionAction: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    flexShrink: 0,
    width: 32,
    minWidth: 32,
    marginLeft: 2,
  },
  sessionActionButton: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sessionCheck: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 10,
    flexShrink: 0,
  },
  sessionTitleAfterCheck: {
    flex: 1,
    minWidth: 0,
  },
  bottomOverlayWrap: {
    paddingHorizontal: 14,
    paddingTop: 6,
    gap: 8,
  },
  selectionBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    flexShrink: 0,
    paddingVertical: 10,
    paddingHorizontal: 12,
  },
  selectionCount: {
    flexShrink: 1,
    minWidth: 0,
    fontSize: 13,
    lineHeight: 20,
  },
  selectionStatus: {
    flexBasis: '100%',
    fontSize: 12,
    lineHeight: 18,
  },
  drawerEmpty: {
    paddingTop: 12,
    paddingBottom: 12,
    paddingHorizontal: 10,
    fontSize: 14,
    lineHeight: 22,
  },
  settingsShadowWrap: {
    borderRadius: 22,
  },
  settingsCapsule: {
    flexDirection: 'row',
    alignItems: 'center',
    width: '100%',
    height: 44,
    paddingHorizontal: 14,
    borderRadius: 22,
  },
  settingsIcon: {
    width: 20,
    height: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  settingsLabel: {
    minWidth: 0,
    flexShrink: 1,
    marginLeft: 10,
    fontSize: 15.5,
    lineHeight: 22,
    fontWeight: '500',
  },
  settingsBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    marginLeft: 'auto',
    marginRight: 2,
  },
})
