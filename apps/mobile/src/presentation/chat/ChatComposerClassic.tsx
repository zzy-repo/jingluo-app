import type { ComponentRef, ReactNode } from 'react'
import { useCallback, useEffect, useRef } from 'react'
import {
  Animated,
  Easing,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native'
import {
  AppText,
  CHAT_TOOL_IDS,
  DragMask,
  Spectrum,
  TEST_IDS,
  VoiceButton,
  calculateComposerMaxHeight,
  calculateComposerMinHeight,
  shadowStyle,
  testId,
  useComposerVisualState,
  useTokens,
  type VoiceInputStatus,
} from '@jingluo/ui-native'
import {
  IconCloseOutline16,
  IconGlobeLanguageOutline14,
  IconPaperclipOutline16,
  IconSendOutline16,
  IconStopFill16,
  IconThinkOutline14,
} from '@jingluo/ui-native/icons'
import { translateUntrusted, useTranslate } from './chatI18n.js'
import type { EnterKeyMode } from '../settings/usePreferenceSettings.js'
import { AttachmentPanel, IconPlusOutline16, type AttachmentPanelProps } from './AttachmentPanel.js'
import { useAttachmentPanelKeepOpenProps } from './attachmentPanelOutsideDismiss.js'
import { AttachmentTray, type AttachmentTrayProps } from './AttachmentTray.js'
import { bindWebComposerKeyboard, dismissKeyboard, multilineInputNeedsMirror } from './chatPlatformAdapter.js'
import type { ComposerBlockedReason } from './chatScreenModel.js'

const THINKING_CHIP_ID = testId('chat', 'composerThinking')
const VOICE_BUTTON_ID = testId('chat', 'composerVoice')
const NOTICE_ID = testId('chat', 'composerNotice')

const LINE_HEIGHT_INPUT = 24
const INPUT_PADDING_TOP = 12
const COMPACT_TOOLBAR_BREAKPOINT = 390
const NARROW_BREAKPOINT = 440
const MOBILE_BREAKPOINT = 768
const MOBILE_MAX_HEIGHT_INSET = 120
const TEXTAREA_MAX_HEIGHT = 336
const CONTROL_SIZE = 44
const CONTROL_RADIUS = CONTROL_SIZE / 2
const PRESS_SCALE = 0.92
const CARD_FILL = Object.freeze({ light: 'rgba(0, 0, 0, 0.04)', dark: 'rgba(255, 255, 255, 0.08)' })
const CARD_FILL_ACTIVE = Object.freeze({ light: 'rgba(38, 49, 72, 0.1)', dark: 'rgba(255, 255, 255, 0.14)' })
const EASE_CSS_DEFAULT: readonly [number, number, number, number] = [0.25, 0.1, 0.25, 1]

export type ChatComposerAttachmentPanelProps = Omit<AttachmentPanelProps, 'visible' | 'onClose'> & {
  readonly visible: boolean
  readonly onToggle: () => void
  readonly onClose: () => void
}

export interface ChatComposerEditingProps {
  readonly messageId: string
  readonly title: string
  readonly cancelLabel: string
  readonly draft: string
  readonly canSend: boolean
  readonly onChangeDraft: (text: string) => void
  readonly onCancel: () => void
  readonly onSubmit: () => void
}

export interface ChatComposerProps {
  readonly editing?: ChatComposerEditingProps | undefined
  readonly autoFocusEditing?: boolean | undefined
  readonly availableChatHeight?: number | undefined
  readonly onComposerHeightChange?: ((height: number) => void) | undefined
  readonly enterKeyMode?: EnterKeyMode | undefined
  readonly onInputActivate?: () => void
  readonly onInputBlur?: () => void
  readonly draft: string
  readonly composing: boolean
  readonly streaming: boolean
  readonly blockedReason: ComposerBlockedReason | null
  readonly blockedLabel: string | undefined
  readonly placeholder: string
  readonly sendLabel: string
  readonly stopLabel: string
  readonly insetsBottom: number
  readonly onSubmit: () => void
  readonly onStop: () => void
  readonly onChangeDraft: (text: string) => void
  readonly onCompositionStart: () => void
  readonly onCompositionEnd: () => void
  readonly attachmentTray?: AttachmentTrayProps
  readonly modelPicker?: ReactNode
  readonly attachmentPanel?: ChatComposerAttachmentPanelProps
  readonly thinkingOn?: boolean
  readonly onToggleThinking?: (on: boolean) => void
  readonly searchOn?: boolean
  readonly onToggleSearch?: (on: boolean) => void
  readonly thinkingLabel?: string
  readonly searchLabel?: string
  readonly thinkingHint?: string
  readonly searchHint?: string
  readonly attachLabel?: string
  readonly voiceLabel?: string
  readonly attachUnavailableHint?: string
  readonly voiceUnavailableHint?: string
  readonly voiceEnabled?: boolean
  readonly notice?: string | null
  readonly guardChecking?: boolean
  readonly onNotice?: (text: string) => void
  readonly onDismissNotice?: () => void
  readonly homeMode?: boolean
  readonly voiceRecording?: boolean
  readonly voiceStatus?: VoiceInputStatus
  readonly voiceSeconds?: number
  readonly voiceTimerLabel?: string
  readonly voiceStopLabel?: string
  readonly voiceTranscribingLabel?: string
  readonly onVoiceToggle?: () => void
  readonly getVoiceLevel?: () => number
  readonly dragActive?: boolean
  readonly dragMaskTitle?: string
  readonly dragMaskDescription?: string
}

function ToggleChip(props: {
  readonly label: string
  readonly icon: ReactNode
  readonly selected: boolean
  readonly compact?: boolean
  readonly expanded?: boolean
  readonly onPress: () => void
  readonly onLongPress?: () => void
  readonly hint?: string
  readonly testID?: string
}): ReactNode {
  const tokens = useTokens()
  const press = useRef(new Animated.Value(0)).current
  const idleColor = props.selected ? tokens.color.ghostActiveFill : tokens.color.interactiveHover
  const activeColor = props.selected ? tokens.color.ghostActiveHover : tokens.color.bgPressed
  const backgroundColor = press.interpolate({ inputRange: [0, 1], outputRange: [idleColor, activeColor], extrapolate: 'clamp' })
  const animateTo = useCallback(
    (toValue: number) => {
      Animated.timing(press, { toValue, duration: tokens.motion.transitionMs, easing: Easing.bezier(...EASE_CSS_DEFAULT), useNativeDriver: false }).start()
    },
    [press, tokens.motion.transitionMs],
  )
  const compact = props.compact === true
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole={props.expanded === undefined ? 'switch' : 'button'}
      accessibilityState={props.expanded === undefined ? { checked: props.selected } : { expanded: props.expanded }}
      accessibilityLabel={props.label}
      accessibilityHint={props.hint}
      style={{ flexBasis: compact ? 68 : 84, flexShrink: 1, minWidth: 0, minHeight: CONTROL_SIZE, justifyContent: 'center' }}
      onPress={props.onPress}
      onLongPress={props.onLongPress}
      onPressIn={() => animateTo(1)}
      onPressOut={() => animateTo(0)}
    >
      <Animated.View style={[styles.chip, { backgroundColor, borderRadius: 12, paddingHorizontal: compact ? 5 : 6, gap: compact ? 2 : 3, justifyContent: 'center' }]}>
        {props.icon}
        <Text numberOfLines={1} style={[tokens.type.chipStrong, { fontSize: compact ? 12 : 13, flexShrink: 1, color: props.selected ? tokens.color.brandText : tokens.color.text }]}>{props.label}</Text>
      </Animated.View>
    </Pressable>
  )
}

function CircleIconButton(props: {
  readonly keepAttachmentPanelOpen?: boolean
  readonly icon: ReactNode
  readonly testID?: string
  readonly accessibilityLabel: string
  readonly accessibilityHint?: string
  readonly muted?: boolean
  readonly onPress: () => void
}): ReactNode {
  const tokens = useTokens()
  const scale = useRef(new Animated.Value(1)).current
  const keepOpenProps = useAttachmentPanelKeepOpenProps(props.keepAttachmentPanelOpen === true)
  const animateScale = useCallback(
    (toValue: number) => {
      Animated.timing(scale, { toValue, duration: tokens.motion.pressMs, easing: Easing.bezier(...tokens.motion.easeIosBezier), useNativeDriver: true }).start()
    },
    [scale, tokens.motion.pressMs, tokens.motion.easeIosBezier],
  )
  return (
    <Pressable
      ref={keepOpenProps.ref}
      onTouchStart={keepOpenProps.onTouchStart}
      testID={props.testID}
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={props.accessibilityHint}
      accessibilityState={{ disabled: props.muted === true }}
      onPress={props.onPress}
      onPressIn={() => animateScale(PRESS_SCALE)}
      onPressOut={() => animateScale(1)}
      hitSlop={tokens.control.hitSlop}
    >
      {({ pressed }) => (
        <Animated.View style={[styles.circleButton, { backgroundColor: pressed ? tokens.color.interactiveHover : 'transparent', opacity: props.muted === true ? 0.4 : 1, transform: [{ scale }] }]}>
          {props.icon}
        </Animated.View>
      )}
    </Pressable>
  )
}

export function ClassicChatComposer(props: ChatComposerProps): ReactNode {
  const tokens = useTokens()
  const editing = props.editing
  const editingMode = editing !== undefined
  const activeDraft = editing?.draft ?? props.draft
  const handleDraftChange = editing?.onChangeDraft ?? props.onChangeDraft
  const handleSubmit = editing?.onSubmit ?? props.onSubmit
  const blocked = props.blockedReason
  const sendDisabled = editingMode
    ? props.streaming || props.guardChecking === true || !editing.canSend
    : props.streaming || props.guardChecking === true || blocked === 'empty' || blocked === 'assembly-missing' || blocked === 'session-missing'
  const sendPressable = editingMode
    ? !sendDisabled
    : blocked !== 'assembly-missing' && props.guardChecking !== true
  const showBlockedHint = !editingMode && blocked !== null && blocked !== 'empty' && blocked !== 'streaming' && props.blockedLabel !== undefined && props.blockedLabel !== ''
  const notice = props.notice ?? null
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()

  const t = useTranslate()
  const attachmentPanel = props.attachmentPanel
  const attachmentPanelVisible = attachmentPanel !== undefined && attachmentPanel.visible
  const closeAttachmentPanel = useCallback(() => {
    attachmentPanel?.onClose()
  }, [attachmentPanel])
  const toggleAttachmentPanel = useCallback(() => {
    if (attachmentPanel === undefined) return
    if (!attachmentPanel.visible) {
      inputRef.current?.blur()
      dismissKeyboard()
    }
    attachmentPanel.onToggle()
  }, [attachmentPanel])
  const trayKeepOpenProps = useAttachmentPanelKeepOpenProps(attachmentPanelVisible)
  const togglesKeepOpenProps = useAttachmentPanelKeepOpenProps(attachmentPanelVisible)

  const voiceStatus: VoiceInputStatus = props.voiceStatus ?? (props.voiceRecording === true ? 'recording' : 'idle')
  const voiceRecordingActive = !editingMode && voiceStatus === 'recording'
  const voiceButtonLabel =
    voiceStatus === 'recording'
      ? (props.voiceStopLabel ?? props.voiceLabel ?? '语音')
      : voiceStatus === 'transcribing'
        ? (props.voiceTranscribingLabel ?? props.voiceLabel ?? '语音')
        : (props.voiceLabel ?? '语音')

  const cardShadow = shadowStyle(props.homeMode === true ? tokens.shadow.inputHome : tokens.shadow.inputSession)
  const isNarrow = windowWidth < NARROW_BREAKPOINT
  const isCompactToolbar = windowWidth < COMPACT_TOOLBAR_BREAKPOINT
  const composerVisual = useComposerVisualState({
    draft: activeDraft,
    isNarrow,
    availableChatHeight: props.availableChatHeight,
    onHeightChange: props.onComposerHeightChange,
  })
  const { focused, setFocused } = composerVisual
  const focusProgress = useRef(new Animated.Value(0)).current
  useEffect(() => {
    Animated.timing(focusProgress, { toValue: focused ? 1 : 0, duration: tokens.motion.fadeMs, easing: Easing.bezier(...EASE_CSS_DEFAULT), useNativeDriver: false }).start()
  }, [focusProgress, focused, tokens.motion.fadeMs])
  const cardBackgroundColor = focusProgress.interpolate({
    inputRange: [0, 1],
    outputRange: [CARD_FILL[tokens.scheme], CARD_FILL_ACTIVE[tokens.scheme]],
    extrapolate: 'clamp',
  })

  const textareaMinHeight = calculateComposerMinHeight(isNarrow)
  const textareaMaxHeight = calculateComposerMaxHeight({ isNarrow, availableChatHeight: props.availableChatHeight })
  const cardMaxHeight = windowWidth < MOBILE_BREAKPOINT ? windowHeight - MOBILE_MAX_HEIGHT_INSET : undefined
  const isWeb = multilineInputNeedsMirror()

  const inputRef = useRef<ComponentRef<typeof TextInput>>(null)
  const enterKeyMode = props.enterKeyMode ?? (isWeb ? 'enter-send' : 'button-only')
  const nativeSubmit = !isWeb && enterKeyMode === 'enter-send'
  const keyboardActions = useRef({ ...props, onSubmit: handleSubmit, enterKeyMode })
  useEffect(() => {
    keyboardActions.current = { ...props, onSubmit: handleSubmit, enterKeyMode }
  }, [enterKeyMode, handleSubmit, props])
  useEffect(() => bindWebComposerKeyboard(inputRef.current, () => keyboardActions.current), [])
  const focusInput = useCallback(() => {
    if (attachmentPanel?.visible === true) attachmentPanel.onClose()
    inputRef.current?.focus()
  }, [attachmentPanel])
  const attachmentPanelRef = useRef(attachmentPanel)
  attachmentPanelRef.current = attachmentPanel
  const editingMessageId = editing?.messageId ?? null
  const shouldAutoFocusEditing = props.autoFocusEditing !== false
  useEffect(() => {
    if (editingMessageId === null) return
    if (attachmentPanelRef.current?.visible === true) attachmentPanelRef.current.onClose()
    if (!shouldAutoFocusEditing) return
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [editingMessageId, shouldAutoFocusEditing])

  return (
    <View testID={TEST_IDS.chat.composer} style={[styles.bar, { paddingTop: editingMode ? 2 : tokens.space.sm, paddingBottom: attachmentPanelVisible ? 0 : props.insetsBottom }]}>
      {editing === undefined ? null : (
        <View
          testID={TEST_IDS.chat.composerEditHeader}
          style={[
            styles.editHeader,
            {
              paddingLeft: 14,
              paddingRight: 6,
              paddingVertical: 5,
              borderRadius: 12,
              backgroundColor: CARD_FILL[tokens.scheme],
              borderWidth: tokens.control.hairlineFallback,
              borderColor: tokens.color.borderSoft,
            },
          ]}
        >
          <View style={styles.editHeaderTitle}>
            <Text
              numberOfLines={2}
              style={{ fontSize: 12.5, lineHeight: 17, fontWeight: '400', color: tokens.color.textSecondary }}
            >
              {editing.title}
            </Text>
          </View>
          <Pressable
            testID={TEST_IDS.chat.composerEditCancel}
            accessibilityRole="button"
            accessibilityLabel={editing.cancelLabel}
            onPress={editing.onCancel}
            hitSlop={tokens.control.hitSlop}
            style={({ pressed }) => [
              styles.editCloseButton,
              {
                backgroundColor: pressed ? tokens.color.bgPressed : tokens.color.bgElevated,
                borderWidth: tokens.control.hairlineFallback,
                borderColor: tokens.color.borderSoft,
              },
            ]}
          >
            <Text style={{ fontSize: 12.5, lineHeight: 16, fontWeight: '500', color: tokens.color.text }}>
              {editing.cancelLabel}
            </Text>
          </Pressable>
        </View>
      )}
      <View style={[styles.cardShadow, cardShadow]}>
        <Animated.View style={[styles.card, { borderRadius: tokens.radius.card, backgroundColor: cardBackgroundColor, overflow: 'hidden', maxHeight: cardMaxHeight }]}>
          {props.attachmentTray !== undefined ? (
            <View ref={trayKeepOpenProps.ref} onTouchStart={trayKeepOpenProps.onTouchStart} collapsable={false} style={{ flexDirection: 'row', alignItems: 'flex-end', gap: tokens.space.gap, paddingTop: props.attachmentTray.drafts.length === 0 ? 0 : tokens.space.md, paddingRight: tokens.space.md, paddingBottom: 0, paddingLeft: tokens.space.md }}>
              <AttachmentTray key={editing === undefined ? 'compose' : `edit:${editing.messageId}`} {...props.attachmentTray} hideAttachButton />
            </View>
          ) : null}
          <Pressable onPress={focusInput} style={styles.textareaWrapper}>
            {isWeb ? (
              <Text
                accessible={false}
                pointerEvents="none"
                style={[styles.input, styles.mirror, { paddingTop: INPUT_PADDING_TOP, paddingRight: tokens.space.md, paddingBottom: 0, paddingLeft: tokens.space.lg, minHeight: textareaMinHeight, maxHeight: TEXTAREA_MAX_HEIGHT, fontSize: tokens.type.body.fontSize, lineHeight: LINE_HEIGHT_INPUT }]}
              >
                {`${activeDraft}\n`}
              </Text>
            ) : null}
            <TextInput
              ref={inputRef}
              testID={TEST_IDS.chat.composerInput}
              value={activeDraft}
              onChangeText={handleDraftChange}
              onPressIn={props.onInputActivate}
              onFocus={() => {
                props.onInputActivate?.()
                setFocused(true)
                if (attachmentPanel?.visible === true) attachmentPanel.onClose()
              }}
              onBlur={() => {
                setFocused(false)
                props.onInputBlur?.()
              }}
              onSubmitEditing={nativeSubmit ? handleSubmit : undefined}
              placeholder={props.placeholder}
              placeholderTextColor={tokens.color.labelCaption}
              cursorColor={tokens.color.brandText}
              selectionColor={tokens.color.brandText}
              multiline
              onContentSizeChange={composerVisual.onContentSizeChange}
              scrollEnabled={isWeb ? undefined : true}
              submitBehavior={nativeSubmit ? 'submit' : 'newline'}
              returnKeyType={nativeSubmit ? 'send' : 'default'}
              editable={editingMode ? !props.streaming : blocked !== 'assembly-missing'}
              style={[
                styles.input,
                {
                  paddingTop: INPUT_PADDING_TOP,
                  paddingRight: tokens.space.md,
                  paddingBottom: 0,
                  paddingLeft: tokens.space.lg,
                  minHeight: textareaMinHeight,
                  maxHeight: textareaMaxHeight,
                  fontSize: tokens.type.body.fontSize,
                  lineHeight: LINE_HEIGHT_INPUT,
                  color: tokens.color.text,
                  backgroundColor: 'transparent',
                  opacity: voiceRecordingActive ? 0 : 1,
                },
                isWeb ? styles.inputOverlay : null,
              ]}
            />
            {voiceRecordingActive ? <Spectrum getLevel={props.getVoiceLevel} /> : null}
          </Pressable>
          <View style={[styles.toolbar, { paddingVertical: tokens.space.xs, paddingHorizontal: tokens.space.xs, gap: 2 }]}>
            <View ref={togglesKeepOpenProps.ref} onTouchStart={togglesKeepOpenProps.onTouchStart} collapsable={false} style={[styles.toggles, { gap: isCompactToolbar ? 4 : 6 }]}>
              <ToggleChip
                testID={THINKING_CHIP_ID}
                label={props.thinkingLabel ?? translateUntrusted('thinkingSwitch')}
                icon={<IconThinkOutline14 size={12} color={props.thinkingOn === true ? tokens.color.brandText : tokens.color.text} />}
                selected={props.thinkingOn === true}
                compact={isCompactToolbar}
                hint={props.thinkingHint}
                onLongPress={() => { if (props.thinkingHint !== undefined) props.onNotice?.(props.thinkingHint) }}
                onPress={() => props.onToggleThinking?.(props.thinkingOn !== true)}
              />
              {props.onToggleSearch === undefined ? null : (
                <ToggleChip
                  testID={testId('chat', 'composerSearch')}
                  label={props.searchLabel ?? t('search')}
                  icon={<IconGlobeLanguageOutline14 size={12} color={props.searchOn === true ? tokens.color.brandText : tokens.color.text} />}
                  selected={props.searchOn === true}
                  compact={isCompactToolbar}
                  hint={props.searchHint}
                  onLongPress={() => { if (props.searchHint !== undefined) props.onNotice?.(props.searchHint) }}
                  onPress={() => props.onToggleSearch?.(props.searchOn !== true)}
                />
              )}
            </View>
            <View style={[styles.right, { gap: isCompactToolbar ? 0 : 2 }]}>
              {props.modelPicker}
              {props.voiceEnabled === true ? (
                <VoiceButton
                  testID={VOICE_BUTTON_ID}
                  status={voiceStatus}
                  seconds={props.voiceSeconds ?? 0}
                  disabled={props.voiceUnavailableHint !== undefined}
                  accessibilityLabel={voiceButtonLabel}
                  accessibilityHint={props.voiceUnavailableHint}
                  timerLabel={props.voiceTimerLabel}
                  onPress={() => props.onVoiceToggle?.()}
                  onDisabledPress={() => { if (props.voiceUnavailableHint !== undefined) props.onNotice?.(props.voiceUnavailableHint) }}
                />
              ) : null}
              {attachmentPanel === undefined ? (
                props.attachmentTray?.pickerRef !== undefined || props.attachUnavailableHint !== undefined ? (
                  <CircleIconButton
                    testID={testId('chat', 'composerAttach')}
                    icon={<IconPaperclipOutline16 size={16} color={tokens.color.text} />}
                    accessibilityLabel={props.attachLabel ?? '附件'}
                    accessibilityHint={props.attachUnavailableHint}
                    muted={props.attachUnavailableHint !== undefined}
                    onPress={() => {
                      const pickFile = props.attachmentTray?.pickerRef?.current
                      if (pickFile != null) pickFile()
                      else if (props.attachUnavailableHint !== undefined) props.onNotice?.(props.attachUnavailableHint)
                    }}
                  />
                ) : null
              ) : (
                <CircleIconButton
                  testID={CHAT_TOOL_IDS.chatToolAttachmentPanel}
                  keepAttachmentPanelOpen={attachmentPanelVisible}
                  icon={attachmentPanelVisible ? <IconCloseOutline16 size={16} color={tokens.color.text} /> : <IconPlusOutline16 size={16} color={tokens.color.text} />}
                  accessibilityLabel={attachmentPanelVisible ? t('chat.attachment.panel.close') : t('chat.attachment.panel.open')}
                  onPress={toggleAttachmentPanel}
                />
              )}
              {props.streaming ? (
                <Pressable
                  testID={TEST_IDS.chat.composerStop}
                  accessibilityRole="button"
                  accessibilityLabel={props.stopLabel}
                  onPress={props.onStop}
                  hitSlop={tokens.control.hitSlop}
                  style={({ pressed }) => [styles.sendButton, { backgroundColor: pressed ? tokens.color.primaryHover : tokens.color.accent }]}
                >
                  <IconStopFill16 size={16} color={tokens.color.onAccent} />
                </Pressable>
              ) : (
                <Pressable
                  testID={TEST_IDS.chat.composerSend}
                  accessibilityRole="button"
                  accessibilityLabel={props.sendLabel}
                  accessibilityState={{ disabled: sendDisabled }}
                  disabled={!sendPressable}
                  onPress={handleSubmit}
                  hitSlop={tokens.control.hitSlop}
                  style={({ pressed }) => [
                    styles.sendButton,
                    { backgroundColor: sendDisabled ? tokens.color.accent : pressed ? tokens.color.primaryHover : tokens.color.accent, opacity: sendDisabled ? 0.4 : 1 },
                  ]}
                >
                  <IconSendOutline16 size={16} color={tokens.color.onAccent} />
                </Pressable>
              )}
            </View>
          </View>
          {attachmentPanel !== undefined ? (
            <AttachmentPanel
              visible={attachmentPanelVisible}
              onPickFromLibrary={attachmentPanel.onPickFromLibrary}
              onPickFile={attachmentPanel.onPickFile}
              onClose={closeAttachmentPanel}
              busy={attachmentPanel.busy}
              notice={attachmentPanel.notice}
              suppressBottomInset={editingMode}
              onWebDirectFilesPicked={attachmentPanel.onWebDirectFilesPicked}
              disableWebDirectLibraryInput={attachmentPanel.disableWebDirectLibraryInput}
            />
          ) : null}
        </Animated.View>
      </View>
      {notice === null && !showBlockedHint ? null : (
        <View pointerEvents="box-none" style={[styles.floatingBannerStack, { paddingHorizontal: tokens.space.lg, paddingBottom: tokens.space.sm, gap: tokens.space.xs }]}>
          {notice === null ? null : (
            <Pressable
              onPress={props.onDismissNotice}
              accessibilityRole="button"
              accessibilityLabel={notice}
              style={styles.floatingBannerItem}
            >
              <View
                style={[
                  styles.floatingPill,
                  {
                    backgroundColor: tokens.color.bgElevated,
                    borderColor: tokens.color.borderSoft,
                    borderWidth: tokens.control.hairlineFallback,
                    borderRadius: tokens.radius.panel,
                    paddingHorizontal: tokens.space.sm,
                    paddingVertical: tokens.space.xs,
                  },
                ]}
              >
                <AppText variant="caption" tone="secondary" testID={NOTICE_ID}>{notice}</AppText>
              </View>
            </Pressable>
          )}
          {showBlockedHint ? (
            <View pointerEvents="none" style={styles.floatingBannerItem}>
              <View
                style={[
                  styles.floatingPill,
                  {
                    backgroundColor: tokens.color.bgElevated,
                    borderColor: tokens.color.borderSoft,
                    borderWidth: tokens.control.hairlineFallback,
                    borderRadius: tokens.radius.panel,
                    paddingHorizontal: tokens.space.sm,
                    paddingVertical: tokens.space.xs,
                  },
                ]}
              >
                <AppText variant="caption" tone="muted" testID={TEST_IDS.chat.composerBlocked}>{props.blockedLabel}</AppText>
              </View>
            </View>
          ) : null}
        </View>
      )}
      {props.dragActive === true ? (
        <DragMask title={props.dragMaskTitle ?? '拖入文件即可上传'} description={props.dragMaskDescription} />
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  bar: { gap: 6, width: '100%' },
  cardShadow: { width: '100%' },
  card: { width: '100%', flexDirection: 'column' },
  editHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, minHeight: 37, width: '100%' },
  editHeaderTitle: { flex: 1, minWidth: 0 },
  editCloseButton: { height: 27, paddingHorizontal: 12, borderRadius: 9, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  textareaWrapper: { width: '100%' },
  mirror: { opacity: 0 },
  inputOverlay: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, height: '100%' },
  input: { width: '100%', textAlignVertical: 'top', outlineWidth: 0, outlineStyle: 'none' as 'solid' },
  toolbar: { flexDirection: 'row', alignItems: 'center' },
  toggles: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center' },
  right: { flexDirection: 'row', alignItems: 'center', flexShrink: 0, marginLeft: 'auto' },
  chip: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', flexShrink: 1, minHeight: 24, maxWidth: '100%' },
  circleButton: { width: CONTROL_SIZE, height: CONTROL_SIZE, alignItems: 'center', justifyContent: 'center', borderRadius: CONTROL_RADIUS },
  sendButton: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center', borderRadius: 18, flexShrink: 0 },
  floatingBannerStack: { position: 'absolute', left: 0, right: 0, bottom: '100%', zIndex: 2, flexDirection: 'column', alignItems: 'center' },
  floatingBannerItem: { maxWidth: '100%', alignItems: 'center' },
  floatingPill: { maxWidth: '100%' },
})
