import { useUiTheme } from '@jingluo/ui-native'
import { ClassicChatComposer, type ChatComposerEditingProps } from './ChatComposerClassic.js'
export type { ChatComposerEditingProps }
import type { ComponentRef, ReactNode } from 'react'
import { useCallback, useEffect, useRef } from 'react'
import {
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native'
import Reanimated, {
  interpolateColor,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated'
import {
  AppText,
  CHAT_TOOL_IDS,
  DragMask,
  GlassSurface,
  Spectrum,
  liquidGlassInsetRimShadow,
  liquidGlassRimBorderColor,
  liquidGlassRimStyle,
  TEST_IDS,
  VoiceButton,
  calculateComposerMaxHeight,
  calculateComposerMinHeight,
  shadowStyle,
  testId,
  useComposerVisualState,
  useGlassControlSheen,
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
const NARROW_BREAKPOINT = 440
const MOBILE_BREAKPOINT = 768
const MOBILE_MAX_HEIGHT_INSET = 120
const TEXTAREA_MAX_HEIGHT = 336
const CONTROL_SIZE = 44
const COMPACT_CONTROL_SIZE = 34
const SEND_ORB_SIZE = 38
const COMPACT_SEND_ORB_SIZE = 36
const SEND_ORB_RADIUS = SEND_ORB_SIZE / 2

export type ChatComposerAttachmentPanelProps = Omit<AttachmentPanelProps, 'visible' | 'onClose'> & {
  readonly visible: boolean
  readonly onToggle: () => void
  readonly onClose: () => void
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

const COMPACT_TOOLBAR_BREAKPOINT = 400

function ToggleChip(props: {
  readonly compact?: boolean
  readonly fontSize?: number
  readonly label: string
  readonly icon: ReactNode
  readonly selected: boolean
  readonly expanded?: boolean
  readonly onPress: () => void
  readonly onLongPress?: () => void
  readonly hint?: string
  readonly testID?: string
}): ReactNode {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const reducedMotion = useReducedMotion() === true
  const pressScale = useSharedValue(1)
  const charge = useSharedValue(props.selected ? 1 : 0)

  useEffect(() => {
    charge.value = reducedMotion
      ? (props.selected ? 1 : 0)
      : withSpring(props.selected ? 1 : 0, tokens.motion.springLiquid)
  }, [charge, props.selected, reducedMotion, tokens.motion.springLiquid])

  const idleFill = isDark ? 'rgba(255, 255, 255, 0.072)' : 'rgba(0, 0, 0, 0.045)'
  const activeFill = isDark ? 'rgba(255, 255, 255, 0.168)' : 'rgba(0, 0, 0, 0.092)'
  const idleBorder = liquidGlassRimBorderColor(isDark, 'control')
  const activeBorder = liquidGlassRimBorderColor(isDark, 'active')

  const chipAnimatedStyle = useAnimatedStyle(() => {
    'worklet'
    const p = Math.min(1, Math.max(0, charge.value))
    // 切换途中的液滴微膨胀充能感（4*p*(1-p)）
    const pulse = 1 + 4 * p * (1 - p) * 0.036
    return {
      backgroundColor: interpolateColor(p, [0, 1], [idleFill, activeFill]),
      borderColor: interpolateColor(p, [0, 1], [idleBorder, activeBorder]),
      transform: [{ scale: pressScale.value * pulse }],
    }
  }, [activeBorder, activeFill, charge, idleBorder, idleFill, pressScale])

  const selectedLabelColor = tokens.color.text
  const compact = props.compact === true
  const chipSheen = useGlassControlSheen(isDark, props.selected ? 'tinted' : 'clear')
  const chipRimShadow = {
    boxShadow: liquidGlassInsetRimShadow(isDark, props.selected ? 'active' : 'control'),
  }

  return (
    <Pressable
      testID={props.testID}
      accessibilityRole={props.expanded === undefined ? 'switch' : 'button'}
      accessibilityState={props.expanded === undefined ? { checked: props.selected } : { expanded: props.expanded }}
      accessibilityLabel={props.label}
      accessibilityHint={props.hint}
      style={{ flexShrink: 1, minWidth: 0, minHeight: CONTROL_SIZE, justifyContent: 'center' }}
      onPress={props.onPress}
      onLongPress={props.onLongPress}
      onPressIn={() => {
        pressScale.value = reducedMotion ? 0.97 : withSpring(0.97, tokens.motion.springPress)
      }}
      onPressOut={() => {
        pressScale.value = reducedMotion ? 1 : withSpring(1, tokens.motion.springPress)
      }}
    >
      <Reanimated.View
        style={[
          styles.chip,
          {
            minHeight: compact ? 36 : 38,
            borderRadius: tokens.radius.pill,
            borderWidth: StyleSheet.hairlineWidth,
            paddingHorizontal: compact ? 9.5 : 13.5,
            paddingVertical: compact ? 6 : 7,
            gap: compact ? 4 : 5.5,
          },
          chipRimShadow,
          chipAnimatedStyle,
        ]}
      >
        {chipSheen}
        <View pointerEvents="none" style={styles.chipIconWrap}>
          {props.icon}
        </View>
        <Text
          numberOfLines={1}
          adjustsFontSizeToFit
          minimumFontScale={0.72}
          maxFontSizeMultiplier={1.15}
          style={[
            tokens.type.chipStrong,
            {
              fontSize: props.fontSize ?? (compact ? 12.5 : 14),
              lineHeight: compact ? 17 : 18,
              includeFontPadding: false,
              flexShrink: 1,
              fontWeight: props.selected ? '600' : '500',
              color: props.selected ? selectedLabelColor : tokens.color.text,
            },
          ]}
        >
          {props.label}
        </Text>
      </Reanimated.View>
    </Pressable>
  )
}

function CircleIconButton(props: {
  readonly compact?: boolean
  readonly active?: boolean
  readonly keepAttachmentPanelOpen?: boolean
  readonly icon: ReactNode
  readonly testID?: string
  readonly accessibilityLabel: string
  readonly accessibilityHint?: string
  readonly muted?: boolean
  readonly onPress: () => void
}): ReactNode {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const reducedMotion = useReducedMotion() === true
  const scale = useSharedValue(1)
  const keepOpenProps = useAttachmentPanelKeepOpenProps(props.keepAttachmentPanelOpen === true)
  const animatedStyle = useAnimatedStyle(() => {
    'worklet'
    return {
      transform: [{ scale: scale.value }],
    }
  }, [scale])
  const size = props.compact === true ? COMPACT_CONTROL_SIZE : 40
  const radius = size / 2
  const isActive = props.active === true
  const orbSheen = useGlassControlSheen(isDark, isActive ? 'tinted' : 'clear')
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
      onPressIn={() => {
        scale.value = reducedMotion
          ? tokens.motion.pressScale
          : withSpring(0.95, tokens.motion.springPress)
      }}
      onPressOut={() => {
        scale.value = reducedMotion ? 1 : withSpring(1, tokens.motion.springPress)
      }}
      hitSlop={8}
    >
      {({ pressed }) => (
        <Reanimated.View
          style={[
            styles.circleButton,
            {
              width: size,
              height: size,
              borderRadius: radius,
              backgroundColor: isActive || pressed
                ? (isDark ? 'rgba(255, 255, 255, 0.165)' : 'rgba(0, 0, 0, 0.092)')
                : (isDark ? 'rgba(255, 255, 255, 0.072)' : 'rgba(0, 0, 0, 0.045)'),
              opacity: props.muted === true ? 0.4 : 1,
            },
            liquidGlassRimStyle(isDark, isActive ? 'active' : 'control'),
            animatedStyle,
          ]}
        >
          {orbSheen}
          {props.icon}
        </Reanimated.View>
      )}
    </Pressable>
  )
}

function SendGlassOrb(props: {
  readonly testID: string
  readonly accessibilityLabel: string
  readonly compact?: boolean
  readonly disabled?: boolean
  readonly pressable?: boolean
  readonly onPress: () => void
  readonly children: ReactNode
}): ReactNode {
  const tokens = useTokens()
  const reducedMotion = useReducedMotion() === true
  const scale = useSharedValue(1)
  const isDisabled = props.disabled === true
  const canPress = props.pressable !== false
  const orbSize = props.compact === true ? COMPACT_SEND_ORB_SIZE : SEND_ORB_SIZE
  const orbRadius = orbSize / 2

  const orbAnimatedStyle = useAnimatedStyle(() => {
    'worklet'
    return {
      transform: [{ scale: scale.value }],
    }
  }, [scale])

  const isDark = tokens.scheme === 'dark'
  // 舱内嵌统一中性液态玻璃发送球：满幅扁平玻璃底 + 360° 边缘折射亮边，禁用态自然降透，激活态高对比亮白/珍珠玻璃
  const orbBodyTint = isDisabled
    ? (isDark ? 'rgba(255, 255, 255, 0.072)' : 'rgba(0, 0, 0, 0.045)')
    : (isDark ? 'rgba(255, 255, 255, 0.175)' : 'rgba(0, 0, 0, 0.095)')

  return (
    <Reanimated.View
      style={[
        styles.sendOrbWrap,
        { width: orbSize, height: orbSize, borderRadius: orbRadius },
        { opacity: isDisabled ? 0.48 : 1 },
        orbAnimatedStyle,
      ]}
    >
      <Pressable
        testID={props.testID}
        accessibilityRole="button"
        accessibilityLabel={props.accessibilityLabel}
        {...(props.disabled === undefined ? {} : { accessibilityState: { disabled: isDisabled } })}
        disabled={!canPress}
        onPress={props.onPress}
        onPressIn={() => {
          if (!isDisabled && canPress) {
            scale.value = reducedMotion ? 0.95 : withSpring(0.95, tokens.motion.springPress)
          }
        }}
        onPressOut={() => {
          scale.value = reducedMotion ? 1 : withSpring(1, tokens.motion.springPress)
        }}
        hitSlop={tokens.control.hitSlop}
        style={[styles.sendOrbTouch, { width: orbSize, height: orbSize, borderRadius: orbRadius }]}
      >
        {({ pressed }) => (
          <GlassSurface
            variant="control"
            material={isDisabled ? 'clear' : 'tinted'}
            surfaceScope="nested"
            interactive
            pressed={pressed && !isDisabled}
            radius={orbRadius}
            tintColor={orbBodyTint}
            fallbackBackgroundColor={orbBodyTint}
            bordered
            style={[styles.sendButton, { width: orbSize, height: orbSize, borderRadius: orbRadius }]}
          >
            <View pointerEvents="none" style={styles.sendOrbGlyph}>
              {props.children}
            </View>
          </GlassSurface>
        )}
      </Pressable>
    </Reanimated.View>
  )
}

export function ChatComposer(props: ChatComposerProps): ReactNode {
  return useUiTheme() === 'liquid-glass' ? <LiquidGlassChatComposer {...props} /> : <ClassicChatComposer {...props} />
}

function LiquidGlassChatComposer(props: ChatComposerProps): ReactNode {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const reducedMotion = useReducedMotion() === true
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
  const voiceRecordingActive = voiceStatus === 'recording'
  const voiceButtonLabel =
    voiceStatus === 'recording'
      ? (props.voiceStopLabel ?? props.voiceLabel ?? '语音')
      : voiceStatus === 'transcribing'
        ? (props.voiceTranscribingLabel ?? props.voiceLabel ?? '语音')
        : (props.voiceLabel ?? '语音')

  const cardShadow = isDark ? { borderRadius: tokens.glass.radius.card } : { borderRadius: tokens.glass.radius.card, ...shadowStyle(tokens.shadow.glassCapsule) }
  const isNarrow = windowWidth < NARROW_BREAKPOINT
  const isCompactToolbar = windowWidth < COMPACT_TOOLBAR_BREAKPOINT
  const composerVisual = useComposerVisualState({
    draft: activeDraft,
    isNarrow,
    availableChatHeight: props.availableChatHeight,
    onHeightChange: props.onComposerHeightChange,
  })
  const { focused, setFocused } = composerVisual
  const focusSv = useSharedValue(0)
  useEffect(() => {
    focusSv.value = reducedMotion
      ? (focused ? 1 : 0)
      : withTiming(focused ? 1 : 0, { duration: tokens.motion.fadeMs })
  }, [focusSv, focused, reducedMotion, tokens.motion.fadeMs])

  const focusTint = isDark ? 'rgba(255, 255, 255, 0.025)' : 'rgba(0, 0, 0, 0.015)'
  const cardAnimatedStyle = useAnimatedStyle(() => {
    'worklet'
    return {
      backgroundColor: interpolateColor(focusSv.value, [0, 1], ['rgba(0, 0, 0, 0)', focusTint]),
    }
  }, [focusSv, focusTint])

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

  const capsuleRadius = tokens.glass.radius.card
  const selectedChipIconColor = tokens.color.text
  const chipFontSize = windowWidth < 372 ? 12.5 : windowWidth < 408 ? 13 : 14
  const chipIconSize = isCompactToolbar ? 14 : 15

  const editBannerRadius = 14
  const editBannerShadow = isDark ? null : shadowStyle(tokens.shadow.glassCapsule)

  return (
    <View testID={TEST_IDS.chat.composer} style={[styles.bar, { gap: editingMode ? 8 : 6, paddingTop: editingMode ? 2 : tokens.space.xs, paddingBottom: attachmentPanelVisible ? 0 : props.insetsBottom }]}>
      {editing === undefined ? null : (
        <View style={[{ width: '100%', borderRadius: editBannerRadius }, editBannerShadow]}>
          <View
            testID={TEST_IDS.chat.composerEditHeader}
            style={{
              position: 'relative',
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              minHeight: 38,
              paddingLeft: 14,
              paddingRight: 6,
              paddingVertical: 5,
              borderRadius: editBannerRadius,
              overflow: 'hidden',
            }}
          >
            <GlassSurface
              variant="capsule"
              material="regular"
              radius={editBannerRadius}
              style={StyleSheet.absoluteFill}
              pointerEvents="none"
            />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text
                numberOfLines={2}
                style={{
                  fontSize: 12.5,
                  lineHeight: 17,
                  fontWeight: '400',
                  color: tokens.color.textSecondary,
                }}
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
                {
                  height: 27,
                  paddingHorizontal: 12,
                  borderRadius: 9,
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                  backgroundColor: pressed
                    ? (isDark ? 'rgba(255, 255, 255, 0.18)' : 'rgba(0, 0, 0, 0.08)')
                    : (isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(255, 255, 255, 0.94)'),
                },
                liquidGlassRimStyle(isDark, 'control'),
              ]}
            >
              <Text style={{ fontSize: 12.5, lineHeight: 16, fontWeight: '500', color: tokens.color.text }}>
                {editing.cancelLabel}
              </Text>
            </Pressable>
          </View>
        </View>
      )}
      <View style={[styles.cardShadow, cardShadow]}>
        <Reanimated.View style={[styles.card, { borderRadius: capsuleRadius, overflow: 'hidden', maxHeight: cardMaxHeight }, cardAnimatedStyle]}>
          <GlassSurface
            variant="capsule"
            material="regular"
            radius={capsuleRadius}
            {...(focused ? { borderColor: tokens.glass.surface.tintedBorderHighlight } : {})}
            style={StyleSheet.absoluteFill}
            pointerEvents="none"
          />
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
              cursorColor={tokens.color.text}
              selectionColor={isDark ? 'rgba(255, 255, 255, 0.24)' : 'rgba(0, 0, 0, 0.16)'}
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
          <View style={[styles.toolbar, { paddingVertical: 7, paddingHorizontal: isCompactToolbar ? 8 : 11, gap: isCompactToolbar ? 4 : 6 }]}>
            <View ref={togglesKeepOpenProps.ref} onTouchStart={togglesKeepOpenProps.onTouchStart} collapsable={false} style={[styles.toggles, { gap: isCompactToolbar ? 5 : 8 }]}>
              <ToggleChip
                testID={THINKING_CHIP_ID}
                label={props.thinkingLabel ?? translateUntrusted('thinkingSwitch')}
                icon={<IconThinkOutline14 size={chipIconSize} color={props.thinkingOn === true ? selectedChipIconColor : tokens.color.text} />}
                selected={props.thinkingOn === true}
                compact={isCompactToolbar}
                fontSize={chipFontSize}
                hint={props.thinkingHint}
                onLongPress={() => { if (props.thinkingHint !== undefined) props.onNotice?.(props.thinkingHint) }}
                onPress={() => props.onToggleThinking?.(props.thinkingOn !== true)}
              />
              {props.onToggleSearch === undefined ? null : (
                <ToggleChip
                  testID={testId('chat', 'composerSearch')}
                  label={props.searchLabel ?? t('search')}
                  icon={<IconGlobeLanguageOutline14 size={chipIconSize} color={props.searchOn === true ? selectedChipIconColor : tokens.color.text} />}
                  selected={props.searchOn === true}
                  compact={isCompactToolbar}
                  fontSize={chipFontSize}
                  hint={props.searchHint}
                  onLongPress={() => { if (props.searchHint !== undefined) props.onNotice?.(props.searchHint) }}
                  onPress={() => props.onToggleSearch?.(props.searchOn !== true)}
                />
              )}
            </View>
            <View style={[styles.right, { gap: isCompactToolbar ? 3 : 6 }]}>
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
                    compact={isCompactToolbar}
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
                  compact={isCompactToolbar}
                  active={attachmentPanelVisible}
                  icon={attachmentPanelVisible ? <IconCloseOutline16 size={16} color={tokens.color.text} /> : <IconPlusOutline16 size={16} color={tokens.color.text} />}
                  accessibilityLabel={attachmentPanelVisible ? t('chat.attachment.panel.close') : t('chat.attachment.panel.open')}
                  onPress={toggleAttachmentPanel}
                />
              )}
              {props.streaming ? (
                <SendGlassOrb
                  testID={TEST_IDS.chat.composerStop}
                  accessibilityLabel={props.stopLabel}
                  compact={isCompactToolbar}
                  onPress={props.onStop}
                >
                  <IconStopFill16 size={16} color={tokens.color.text} />
                </SendGlassOrb>
              ) : (
                <SendGlassOrb
                  testID={TEST_IDS.chat.composerSend}
                  accessibilityLabel={props.sendLabel}
                  compact={isCompactToolbar}
                  disabled={sendDisabled}
                  pressable={sendPressable}
                  onPress={handleSubmit}
                >
                  <IconSendOutline16 size={16} color={tokens.color.text} />
                </SendGlassOrb>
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
        </Reanimated.View>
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
                    backgroundColor: isDark ? 'rgba(34, 34, 36, 0.88)' : 'rgba(255, 255, 255, 0.90)',
                    ...liquidGlassRimStyle(isDark, 'control'),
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
                    backgroundColor: isDark ? 'rgba(34, 34, 36, 0.88)' : 'rgba(255, 255, 255, 0.90)',
                    ...liquidGlassRimStyle(isDark, 'control'),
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
  textareaWrapper: { width: '100%' },
  mirror: { opacity: 0 },
  inputOverlay: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, height: '100%' },
  input: { width: '100%', textAlignVertical: 'top', outlineWidth: 0, outlineStyle: 'none' as 'solid' },
  toolbar: { flexDirection: 'row', alignItems: 'center' },
  toggles: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center' },
  right: { flexDirection: 'row', alignItems: 'center', flexShrink: 0, marginLeft: 'auto' },
  chip: { position: 'relative', flexDirection: 'row', alignItems: 'center', justifyContent: 'center', minHeight: 36, overflow: 'hidden' },

  chipIconWrap: { flexShrink: 0, alignItems: 'center', justifyContent: 'center' },
  circleButton: { position: 'relative', overflow: 'hidden', alignItems: 'center', justifyContent: 'center' },

  sendOrbWrap: { width: SEND_ORB_SIZE, height: SEND_ORB_SIZE, borderRadius: SEND_ORB_RADIUS, flexShrink: 0 },
  sendOrbTouch: { width: SEND_ORB_SIZE, height: SEND_ORB_SIZE, borderRadius: SEND_ORB_RADIUS },
  sendButton: { width: SEND_ORB_SIZE, height: SEND_ORB_SIZE, alignItems: 'center', justifyContent: 'center', borderRadius: SEND_ORB_RADIUS, flexShrink: 0 },
  sendOrbGlyph: { zIndex: 1, alignItems: 'center', justifyContent: 'center' },
  floatingBannerStack: { position: 'absolute', left: 0, right: 0, bottom: '100%', zIndex: 2, flexDirection: 'column', alignItems: 'center' },
  floatingBannerItem: { maxWidth: '100%', alignItems: 'center' },
  floatingPill: { maxWidth: '100%' },
})
