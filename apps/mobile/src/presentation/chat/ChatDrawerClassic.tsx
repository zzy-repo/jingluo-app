import * as ReactNamespace from 'react'
import type { ComponentRef, ReactNode } from 'react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Animated, Easing, Pressable, SectionList, StyleSheet, Text, TextInput, View, useWindowDimensions } from 'react-native'
import { GestureDetector } from 'react-native-gesture-handler'
import {
  AnnouncementBadge,
  Button,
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
  elevationStyle,
  testId,
  useTokens,
} from '@jingluo/ui-native'
import { translateUntrusted } from './chatI18n.js'
import type { SessionSummary } from './chatScreenModel.js'
import type { ChatDrawerProps } from './ChatDrawer.js'
import { LegacyRecoveryBanner } from './LegacyRecoveryBanner.js'
import { PINNED_GROUP_KEY, drawerPlaceholderKey, sessionRowTitle } from './chatDrawerViewModel.js'
import { dismissKeyboard, listKeyboardDismissMode, supportsNativeDrawerSwipe, usesWebChatRenderer } from './chatPlatformAdapter.js'
import { useWorkbenchI18n } from './chatScreenLabels.js'
import { captureDrawerScrollAnchor, restoreDrawerScrollOffset, type DrawerScrollAnchor, type DrawerScrollRow } from './drawerScrollAnchor.js'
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
  readonly sessionId: string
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
  readonly onPress: () => void
  readonly onToggleSelected: () => void
  readonly onTogglePin: () => void
  readonly onRename: () => void
  readonly onDelete: () => void
}) {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const pinnedLabel = translateUntrusted('sessionPinnedLabel')
  const activeTextColor = isDark ? tokens.palette.bluish00 : tokens.color.accent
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
    if (!props.active) { fade.setValue(1); return }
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

  const menuOptions = useMemo(
    () => [
      {
        key: 'pin',
        label: props.pinned ? translateUntrusted('sessionItemMenuUnpinOption') : translateUntrusted('sessionItemMenuPinOption'),
        icon: <IconPinOutline16 size={16} color={tokens.color.textSecondary} />,
        onSelect: props.onTogglePin,
      },
      {
        key: 'rename',
        label: translateUntrusted('sessionItemMenuRenameOption'),
        icon: <IconEditOutline16 size={16} color={tokens.color.textSecondary} />,
        onSelect: props.onRename,
      },
      {
        key: 'delete',
        label: translateUntrusted('delete'),
        icon: <IconTrashOutline16 size={16} color={tokens.color.danger} />,
        danger: true,
        onSelect: props.onDelete,
      },
    ],
    [props.onDelete, props.onRename, props.onTogglePin, props.pinned, tokens.color.danger, tokens.color.textSecondary],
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
      <View style={[styles.renameRow, { borderColor: tokens.color.accent, backgroundColor: tokens.color.inputBg }]}>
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
            { backgroundColor: pressed ? tokens.color.interactiveHover : 'transparent' },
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
        onPress={props.onToggleSelected}
        style={({ pressed }) => [styles.sessionRow, { opacity: pressed ? 0.7 : 1 }]}
      >
        <View style={[styles.sessionCheck, props.selected ? { backgroundColor: tokens.color.accent, borderColor: tokens.color.accent } : { borderColor: tokens.color.borderSoft }]}>
          {props.selected ? <IconCheckOutline16 size={16} color={tokens.palette.bluish00} /> : null}
        </View>
        <Text style={[styles.sessionTitle, styles.sessionTitleAfterCheck, { color: tokens.color.text }]} numberOfLines={1}>{props.title}</Text>
      </Pressable>
    )
  }

  const titleNode = (
    <Text style={[styles.sessionTitle, { color: props.active ? activeTextColor : tokens.color.text }]} numberOfLines={1}>
      {props.title}
    </Text>
  )

  const actionSlot = (
    <View style={styles.sessionAction}>
      <Menu options={menuOptions}>
        {({ toggle }) => (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={translateUntrusted('more')}
            onPress={toggle}
            hitSlop={8}
            style={({ pressed }) => [styles.sessionActionButton, { backgroundColor: pressed ? tokens.color.interactiveHover : 'transparent' }]}
          >
            <IconEllipsisOutline16 size={16} color={tokens.color.textSecondary} />
          </Pressable>
        )}
      </Menu>
    </View>
  )

  const rowContainerStyle = [
    styles.sessionRowSplit,
    { backgroundColor: props.active ? tokens.color.sidebarNavActiveAccent : 'transparent' },
  ]

  if (props.pinned && props.pinnedDrag !== undefined) {
    return (
      <PinnedSessionRowShell
        sessionId={props.sessionId}
        controller={props.pinnedDrag}
        fade={fade}
        active={props.active}
        mainAccessibilityLabel={`${props.title}（${pinnedLabel}）`}
        pressedMainOpacity={0.7}
        onPressMain={props.onPress}
        rowContainerStyle={rowContainerStyle}
        draggingBackdropStyle={isDark ? styles.sessionRowDraggingDark : styles.sessionRowDraggingLight}
        mainStyle={styles.sessionRowMain}
        mainContent={titleNode}
        pinWrapStyle={styles.sessionPin}
        pinIcon={<IconPinOutline16 size={16} color={tokens.color.textSecondary} />}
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
          onPress={props.onPress}
          style={({ pressed }) => [styles.sessionRowMain, { opacity: pressed ? 0.7 : 1 }]}
        >
          {titleNode}
        </Pressable>
        {actionSlot}
      </View>
    </Animated.View>
  )
})

const DrawerHistoryDragRegion = ({ pan, children }: {
  pan: ReturnType<ReturnType<typeof useChatDrawerTransition>['makePan']> | undefined
  children: ReactNode
}) => {
  const surface = <View collapsable={false} style={styles.historyDragRegion}>{children}</View>
  return pan === undefined || !supportsNativeDrawerSwipe() ? surface : <GestureDetector gesture={pan}>{surface}</GestureDetector>
}

const historyAnchors = new WeakMap<object, DrawerScrollAnchor>()

export function ClassicChatDrawer(props: ChatDrawerProps): ReactNode {
  const tokens = useTokens()
  const i18n = useWorkbenchI18n()
  const exporter = useChatDrawerExport()
  const [searchFocused, setSearchFocused] = useState(false)
  const newChatLabel = translateUntrusted('newChat')
  const isDark = tokens.scheme === 'dark'
  const { onCommitRename, renamingSessionId } = props
  const flushActiveRename = useCallback(() => {
    if (renamingSessionId !== null) {
      dismissKeyboard()
      onCommitRename()
    }
  }, [onCommitRename, renamingSessionId])
  const deferredVisibleGroups = useDeferredOrImmediate(props.visibleGroups)
  const deferredQuery = useDeferredOrImmediate(props.query)
  const effectiveVisibleGroups = props.query.trim() === '' ? props.visibleGroups : deferredVisibleGroups
  const sections = useMemo(() => effectiveVisibleGroups.map((group, index) => ({
    key: group.key, label: group.label, data: group.sessions, last: index === effectiveVisibleGroups.length - 1,
  })), [effectiveVisibleGroups])
  const { fontScale } = useWindowDimensions()
  const sectionHeaderHeight = Math.ceil(sectionHeaderLineHeight * fontScale) + sectionHeaderVerticalPadding
  const { cellLayouts, scrollRows } = useMemo(() => {
    const layouts: { index: number; length: number; offset: number }[] = []
    const rows: DrawerScrollRow[] = []
    let offset = sessionListTopPadding
    const append = (length: number) => {
      layouts.push({ index: layouts.length, length, offset })
      offset += length
    }
    for (const section of sections) {
      append(sectionHeaderHeight)
      for (const session of section.data) {
        rows.push({ id: session.id, offset, length: sessionRowHeight })
        append(sessionRowHeight)
      }
      append(section.last ? 0 : sectionGap)
    }
    return { cellLayouts: layouts, scrollRows: rows }
  }, [sectionHeaderHeight, sections])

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
  const listMount = useRef<{ filter: string; hasRows: boolean; offset: { x: number; y: number }; restoredOnWeb: boolean } | undefined>(undefined)
  const hasRows = scrollRows.length > 0
  if (!props.mounted) {
    listMount.current = undefined
  } else if (listMount.current?.filter !== filter || listMount.current.hasRows !== hasRows) {
    const anchor = filter === ''
      ? (props.historyScope ? historyAnchors.get(props.historyScope) : historyAnchor.current)
      : (searchAnchor.current?.filter === filter ? searchAnchor.current.anchor : undefined)
    listMount.current = { filter, hasRows, offset: { x: 0, y: restoreDrawerScrollOffset(scrollRows, anchor) }, restoredOnWeb: false }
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
    } else if (targetOffset.y === 0 && sections.length > 0 && (sections[0]?.data.length ?? 0) > 0) {
      try {
        list.current?.scrollToLocation({ sectionIndex: 0, itemIndex: 0, viewOffset: sessionListTopPadding, animated: false })
      } catch {
        // Ignore transient unmeasured frame during rapid search clear.
      }
    }
  }, [filter, hasRows, props.mounted, sections])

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

  return (
    <View
      style={StyleSheet.absoluteFill}
      pointerEvents={props.open ? 'box-none' : 'none'}
      importantForAccessibility={props.open ? 'auto' : 'no-hide-descendants'}
      accessibilityElementsHidden={!props.open}
    >
      <View
        testID={DRAWER_ID}
        pointerEvents={props.open ? 'auto' : 'none'}
        accessibilityViewIsModal={props.open && !props.persistent}
        onAccessibilityEscape={props.persistent ? undefined : props.onClose}
        accessibilityElementsHidden={!props.open}
        importantForAccessibility={props.open ? 'auto' : 'no-hide-descendants'}
        aria-hidden={!props.open}
        style={[
          styles.drawer,
          { width: props.width, left: props.leftInset ?? 0, backgroundColor: tokens.color.sidebarFill, borderRightColor: tokens.color.borderSoft, paddingTop: props.topInset + 6, paddingBottom: props.bottomInset },
        ]}
      >
        <View style={styles.top}>
          <Text style={[styles.appName, { color: tokens.color.accent }]} numberOfLines={1}>{i18n.appTitle}</Text>
          {!props.persistent && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={translateUntrusted('collapseSiderbarButton')}
              onPress={() => { flushActiveRename(); props.onClose() }}
              hitSlop={8}
              style={({ pressed }) => [styles.collapseButton, { backgroundColor: pressed ? tokens.color.interactiveHover : 'transparent' }]}
            >
              <IconPanelLeftOutline16 size={16} color={tokens.color.textMuted} />
            </Pressable>
          )}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={newChatLabel}
          onPress={() => { flushActiveRename(); props.onStartNewChat() }}
          style={({ pressed }) => [
            styles.newChatButton,
            {
              backgroundColor: tokens.color.elevatedFill,
              borderColor: 'transparent',
              ...elevationStyle({ color: tokens.palette.bluish700, offsetHeight: 2, radius: isDark ? 2 : 1, opacity: isDark ? 0.08 : 0.09, elevation: 2 }),
              transform: [{ scale: pressed ? 0.97 : 1 }],
            },
          ]}
        >
          <View style={styles.newChatIcon}><NewChatIcon size={16} color={tokens.color.text} /></View>
          <Text style={[styles.newChatLabel, { color: tokens.color.text }]} numberOfLines={1}>{newChatLabel}</Text>
        </Pressable>

        {props.allSessionIds.length === 0 ? null : (
          <View style={[styles.searchRow, { backgroundColor: searchFocused ? tokens.color.bgPressed : tokens.color.inputFill }]}>
            <View style={styles.searchIcon}><IconSearchOutline16 size={16} color={tokens.color.textMuted} /></View>
            <TextInput
              testID={DRAWER_SEARCH_ID}
              value={props.query}
              onChangeText={props.onQueryChange}
              placeholder={translateUntrusted('sessionSearchPlaceholder')}
              placeholderTextColor={tokens.color.textMuted}
              accessibilityLabel={translateUntrusted('sessionSearchPlaceholder')}
              style={[styles.searchInput, { color: tokens.color.text }]}
              inputMode="search"
              returnKeyType="search"
              autoCorrect={false}
              autoCapitalize="none"
              onFocus={() => setSearchFocused(true)}
              onBlur={() => setSearchFocused(false)}
            />
            {props.query.length > 0 ? (
              <Pressable testID={DRAWER_SEARCH_CLEAR_ID} accessibilityRole="button" accessibilityLabel={translateUntrusted('sessionSearchClear')} onPress={() => props.onQueryChange('')} hitSlop={4} style={styles.searchClear}>
                <IconCloseOutline16 size={14} color={tokens.color.textMuted} />
              </Pressable>
            ) : null}
          </View>
        )}

        {!props.sessionsLoaded || props.loadFailed || props.allSessionIds.length === 0 ? null : (
          <View style={styles.listHeader}>
            {props.selecting ? (
              <View style={styles.listHeaderActions}>
                <Pressable testID={SELECTION_ALL_ID} accessibilityRole="button" hitSlop={tokens.control.hitSlop} onPress={props.onSelectAll} style={({ pressed }) => [styles.listHeaderAction, pressed && { opacity: 0.6 }]}>
                  <Text style={[styles.listHeaderActionText, { color: tokens.color.brandText }]}>{translateUntrusted('historySelectAll')}</Text>
                </Pressable>
                <Pressable testID={SELECTION_CANCEL_ID} accessibilityRole="button" hitSlop={tokens.control.hitSlop} onPress={props.onExitSelection} style={({ pressed }) => [styles.listHeaderAction, pressed && { opacity: 0.6 }]}>
                  <Text style={[styles.listHeaderActionText, { color: tokens.color.brandText }]}>{translateUntrusted('cancel')}</Text>
                </Pressable>
              </View>
            ) : (
              <>
                <Text style={[styles.listHeaderTitle, { color: tokens.color.textMuted }]} numberOfLines={1}>{translateUntrusted('historySiderTitle')}</Text>
                <Pressable
                  testID={SELECTION_ENTER_ID}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: props.allSessionIds.length === 0 }}
                  accessibilityHint={props.allSessionIds.length === 0 ? i18n.drawer.selectUnavailable : undefined}
                  hitSlop={tokens.control.hitSlop}
                  disabled={props.allSessionIds.length === 0}
                  onPress={() => { flushActiveRename(); props.onEnterSelection() }}
                  style={({ pressed }) => [styles.listHeaderAction, pressed && { opacity: 0.6 }]}
                >
                  <Text style={[styles.listHeaderActionText, { color: tokens.color.brandText }]}>{translateUntrusted('historySelectModeEnter')}</Text>
                </Pressable>
              </>
            )}
          </View>
        )}

        <LegacyRecoveryBanner surface="drawer" recovery={props.legacyRecovery} />

        <PinnedDraggingScope value={pinnedDrag.activeCellId}>
          <DrawerHistoryDragRegion pan={closePan}>
            <SectionList
              ref={list}
              key={hasRows ? 'rows' : 'empty'}
              style={styles.sessionList}
              contentContainerStyle={styles.sessionListContent}
              sections={sections}
              extraData={listExtraData}
              CellRendererComponent={PinnedAwareCellRenderer}
              getItemLayout={(_, index) => cellLayouts[index]!}
              initialNumToRender={12}
              maxToRenderPerBatch={10}
              windowSize={7}
              stickySectionHeadersEnabled
              keyExtractor={(session) => session.id}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode={listKeyboardDismissMode()}
              contentOffset={listMount.current?.offset}
              onContentSizeChange={restoreWebOffset}
              scrollEventThrottle={32}
              onScroll={(event) => {
                if (!props.open || !hasRows) return
                const anchor = captureDrawerScrollAnchor(scrollRows, event.nativeEvent.contentOffset.y, sectionHeaderHeight)
                if (filter === '') {
                  historyAnchor.current = anchor
                  if (props.historyScope && anchor) historyAnchors.set(props.historyScope, anchor)
                } else searchAnchor.current = { filter, anchor }
              }}
              ListEmptyComponent={props.query.trim() !== '' ? (
                <Text style={[styles.searchEmpty, { color: tokens.color.textMuted }]}>{translateUntrusted('sessionSearchEmpty')}</Text>
              ) : placeholderKey === 'sessionListLoadFailed' && props.onRetryLoad !== undefined ? (
                <View style={styles.drawerEmptyWrap}>
                  <Text style={[styles.drawerEmptyText, { color: tokens.color.textMuted }]}>{translateUntrusted(placeholderKey)}</Text>
                  <Button
                    testID={DRAWER_RETRY_ID}
                    label={translateUntrusted('retry')}
                    variant="secondary"
                    size="s"
                    onPress={props.onRetryLoad}
                  />
                </View>
              ) : (
                <Text style={[styles.drawerEmpty, { color: tokens.color.textMuted }]}>{placeholderKey === null ? null : translateUntrusted(placeholderKey)}</Text>
              )}
              renderSectionHeader={({ section }) => (
                <Pressable
                  disabled={props.renamingSessionId === null}
                  onPress={flushActiveRename}
                  style={{ height: sectionHeaderHeight, backgroundColor: tokens.color.sidebarFill }}
                >
                  <Text style={[styles.sectionHeader, { color: tokens.color.textMuted }]} numberOfLines={1}>{section.label}</Text>
                </Pressable>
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
                const isPinned = typeof session.pinnedAt === 'number'
                return (
                <DrawerSessionRow
                  sessionId={session.id}
                  title={sessionRowTitle(session.title, translateUntrusted('untitledChat'))}
                  originalTitle={session.title}
                  pinned={isPinned}
                  pinnedDrag={isPinned ? pinnedDrag : undefined}
                  active={session.id === props.activeSessionId}
                  selecting={props.selecting}
                  selected={props.selectedSet.has(session.id)}
                  renaming={props.renamingSessionId === session.id}
                  renameDraft={props.renamingSessionId === session.id ? props.renameDraft : ''}
                  onRenameDraftChange={props.onRenameDraftChange}
                  onCommitRename={props.onCommitRename}
                  onCancelRename={props.onCancelRename}
                  onPress={() => { flushActiveRename(); props.onSwitchSession(session.id) }}
                  onToggleSelected={() => props.onToggleSelected(session.id)}
                  onTogglePin={() => props.onTogglePin(session)}
                  onRename={() => props.onRename(session)}
                  onDelete={() => props.onDelete([session.id])}
                />
                )
              }}
            />
          </DrawerHistoryDragRegion>
        </PinnedDraggingScope>

        {props.selecting ? (
          <View style={[styles.selectionBar, { borderTopColor: tokens.color.borderSoft }]}>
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
                style={[styles.selectionStatus, { color: exporter.status.tone === 'error' ? tokens.color.danger : tokens.color.textMuted }]}
              >
                {exporter.status.text}
              </Text>
            )}
          </View>
        ) : null}

        <View style={styles.bottom}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={i18n.nav.settings}
            onPress={() => { flushActiveRename(); props.onOpenSettings() }}
            style={({ pressed }) => [styles.settingsRow, { backgroundColor: pressed ? tokens.color.sidebarNavItemHover : 'transparent', transform: [{ scale: pressed ? 0.97 : 1 }] }]}
          >
            <View style={styles.settingsIcon}><IconSettingsOutline16 size={20} color={tokens.color.text} /></View>
            <Text style={[styles.settingsLabel, { color: tokens.color.text }]} numberOfLines={1}>{i18n.nav.settings}</Text>
            <View style={styles.settingsBadge}><AnnouncementBadge count={props.unreadAnnouncements} /></View>
          </Pressable>
        </View>
      </View>
    </View>
  )
}

const sessionRowHeight = 44
const sessionListTopPadding = 4
const sectionGap = 20
const sectionHeaderLineHeight = 22
const sectionHeaderVerticalPadding = 7

const styles = StyleSheet.create({
  historyDragRegion: { flex: 1, minHeight: 0 },
  drawer: { position: 'absolute', top: 0, bottom: 0, left: 0, zIndex: 0, flexShrink: 0, flexDirection: 'column', paddingHorizontal: 12, borderRightWidth: 1 },
  top: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, height: 48, marginBottom: 16, paddingTop: 15, paddingBottom: 10, paddingLeft: 4, flexShrink: 0 },
  appName: { minWidth: 0, flexShrink: 1, paddingLeft: 4, fontSize: 20, lineHeight: 22, fontWeight: '600' },
  collapseButton: { width: 34, height: 34, borderRadius: 17, flexShrink: 0, alignItems: 'center', justifyContent: 'center' },
  newChatButton: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', flexShrink: 0, width: '100%', height: 40, paddingHorizontal: 16, borderRadius: 100, borderWidth: 1 },
  newChatIcon: { flexDirection: 'row', marginRight: 6 },
  newChatLabel: { fontSize: 14, fontWeight: '500' },
  searchRow: { flexDirection: 'row', flexShrink: 0, alignItems: 'center', width: '100%', height: 40, marginTop: 8, paddingLeft: 10, paddingRight: 4, borderRadius: 100, gap: 6 },
  searchIcon: { width: 16, height: 16, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  searchInput: { flex: 1, minWidth: 0, height: '100%', padding: 0, fontSize: 16, lineHeight: 22 },
  searchClear: { width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  searchEmpty: { paddingTop: 10, paddingBottom: 12, paddingHorizontal: 10, fontSize: 14, lineHeight: 22 },
  listHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexShrink: 0, height: 48, paddingTop: 20, paddingBottom: 6, paddingLeft: 10 },
  listHeaderTitle: { minWidth: 0, flexShrink: 1, fontSize: 16, lineHeight: 24, fontWeight: '500', letterSpacing: 0.32 },
  listHeaderAction: { flexDirection: 'row', alignItems: 'center', flexShrink: 0, height: 22, paddingHorizontal: 6, borderRadius: 8 },
  listHeaderActions: { flexDirection: 'row', alignItems: 'center', flexShrink: 0, gap: 2 },
  listHeaderActionText: { fontSize: 14, lineHeight: 22, fontWeight: '400' },
  renameRow: { width: '100%', height: sessionRowHeight, flexDirection: 'row', alignItems: 'center', paddingLeft: 12, paddingRight: 4, borderRadius: 16, borderWidth: 1 },
  renameInput: { flex: 1, minWidth: 0, height: '100%', paddingHorizontal: 0, paddingVertical: 0, fontSize: 16 },
  renameConfirmButton: { width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center', flexShrink: 0, marginLeft: 4 },
  renameBlankDismissZone: { minHeight: 120, width: '100%' },
  sessionList: { flex: 1, marginTop: 8, marginHorizontal: -2, paddingHorizontal: 2 },
  sessionListContent: { paddingTop: sessionListTopPadding },
  sectionRows: { height: sectionGap },
  sectionHeader: { paddingTop: 4, paddingBottom: 3, paddingHorizontal: 10, fontSize: 14, lineHeight: 22, fontWeight: '500' },
  sessionRow: { flexDirection: 'row', alignItems: 'center', height: sessionRowHeight, paddingTop: 11, paddingBottom: 11, paddingLeft: 12, paddingRight: 6, borderRadius: 16 },
  sessionRowSplit: { flexDirection: 'row', alignItems: 'center', height: sessionRowHeight, borderRadius: 16, paddingRight: 6 },
  sessionRowDraggingDark: {
    backgroundColor: 'rgba(42, 46, 56, 0.96)',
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
  sessionRowMain: { flex: 1, minWidth: 0, alignSelf: 'stretch', flexDirection: 'row', alignItems: 'center', paddingLeft: 12, paddingVertical: 11 },
  sessionTitle: { flex: 1, minWidth: 0, fontSize: 16, lineHeight: 22 },
  sessionPin: { alignSelf: 'stretch', flexDirection: 'row', alignItems: 'center', justifyContent: 'center', flexShrink: 0, paddingLeft: 4, paddingRight: 2 },
  sessionAction: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', flexShrink: 0, width: 40, minWidth: 40, marginLeft: 4 },
  sessionActionButton: { width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  sessionCheck: { width: 20, height: 20, borderRadius: 10, borderWidth: 2, alignItems: 'center', justifyContent: 'center', marginRight: 10, flexShrink: 0 },
  sessionTitleAfterCheck: { flex: 1, minWidth: 0 },
  selectionBar: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, flexShrink: 0, paddingVertical: 10, paddingHorizontal: 10, borderTopWidth: 1 },
  selectionCount: { flexShrink: 1, minWidth: 0, fontSize: 13, lineHeight: 20 },
  selectionStatus: { flexBasis: '100%', fontSize: 12, lineHeight: 18 },
  drawerEmptyWrap: { alignItems: 'flex-start', paddingHorizontal: 10, paddingTop: 10, paddingBottom: 12, gap: 10 },
  drawerEmpty: { paddingTop: 10, paddingBottom: 12, paddingHorizontal: 10, fontSize: 14, lineHeight: 22 },
  drawerEmptyText: { fontSize: 14, lineHeight: 22 },
  bottom: { flexShrink: 0, paddingVertical: 12 },
  settingsRow: { flexDirection: 'row', alignItems: 'center', width: '100%', paddingVertical: 9, paddingHorizontal: 10, borderRadius: 12 },
  settingsIcon: { width: 20, height: 20, alignItems: 'center', justifyContent: 'center' },
  settingsLabel: { minWidth: 0, flexShrink: 1, marginLeft: 10, fontSize: 16, lineHeight: 22 },
  settingsBadge: { flexDirection: 'row', alignItems: 'center', marginLeft: 'auto', marginRight: 6 },
})
