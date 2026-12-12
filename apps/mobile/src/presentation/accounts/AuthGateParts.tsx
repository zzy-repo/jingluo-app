import { useUiTheme } from '@jingluo/ui-native'
import {
  ClassicAuthGateCard,
  ClassicAuthScrollContainer,
  ClassicAuthPage,
  ClassicAuthTitle,
  ClassicAuthGateInput,
  ClassicAuthFieldFrame,
  ClassicAuthGatePasswordField,
  ClassicAuthGateSendCodeButton,
  ClassicAuthGateCodeRow,
  ClassicAuthGateSubmit,
  ClassicAuthGateLink,
  ClassicAuthGateNotice,
  ClassicAuthGateFieldError,
  ClassicSharedAuthCard,
} from './AuthGatePartsClassic.js'
/** 认证页与账号卡片共用基础零件与登录/注册共享平滑过渡表单主体。 */
import type { ComponentRef, ReactNode, RefObject } from 'react'
import { forwardRef, useCallback, useEffect, useRef, useState } from 'react'
import { presentation } from '@jingluo/design-tokens/presentation'
import type { LayoutChangeEvent, StyleProp, TextInputProps, ViewStyle } from 'react-native'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated'

import {
  IconEyeOffOutline16,
  IconEyeOutline16,
  IconToastError16,
  TEST_IDS,
  pickTokens,
  elevationStyle,
  useTokens,
} from '@jingluo/ui-native'
import { useSettingsSheetScrollBinding } from '@jingluo/ui-native/settings'

import { SettingsPageFrame } from '../settings/SettingsPageFrame.js'
import { AuthSegment } from './AuthSegment.js'
import { copyAccountDiagnosticText } from './accountsRuntime.js'
import { BASELINE_AUTH_TEST_IDS, testId } from '@jingluo/ui-native/testIDs'

const metrics = pickTokens('light')

const GATE = {
  cardPaddingH: 20,
  cardPaddingTop: 18,
  cardPaddingBottom: 16,
  cardRadius: 24,
  cardGap: 12,
  inputHeight: 48,
  inputRadius: 16,
  inputPaddingH: 15,
  eyeSize: 38,
  eyeInset: 5,
  passwordPaddingRight: 46,
  codeButtonWidth: 96,
  codeButtonHeight: 34,
  codeButtonInset: 7,
  submitHeight: 48,
  submitRadius: 999,
} as const

const FORM_MORPH_SPRING = {
  damping: 25,
  stiffness: 255,
  mass: 0.82,
} as const

function LiquidGlassAuthGateCard(props: { readonly children: ReactNode; readonly testID?: string }): ReactNode {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  return (
    <View
      testID={props.testID ?? BASELINE_AUTH_TEST_IDS.card}
      style={[
        styles.card,
        {
          backgroundColor: isDark ? 'rgba(255, 255, 255, 0.055)' : '#ffffff',
          borderWidth: 0,
          paddingHorizontal: GATE.cardPaddingH,
          paddingTop: GATE.cardPaddingTop,
          paddingBottom: GATE.cardPaddingBottom,
        },
        isDark
          ? null
          : elevationStyle({
              color: '#0f172a',
              offsetHeight: 6,
              radius: 20,
              opacity: 0.05,
              elevation: 0,
            }),
      ]}
    >
      {props.children}
    </View>
  )
}

export interface AuthPageProps {
  readonly title: string
  readonly testID: string
  readonly insets: { readonly top: number; readonly bottom: number }
  readonly children: ReactNode
  readonly cardVariant?: 'gate' | 'legacy'
}

/** 认证滚动容器：移除旧版在顶栏下方另起一截的环境渐变（消除水平切线），并将滚动偏移同步给 SettingsDialogShell 以支持任意位置下拉关闭。 */
function LiquidGlassAuthScrollContainer(props: {
  readonly testID: string
  readonly insets: { readonly top: number; readonly bottom: number }
  readonly legacy?: boolean
  readonly children: ReactNode
}): ReactNode {
  const tokens = useTokens()
  const sheetScroll = useSettingsSheetScrollBinding()
  const hug = sheetScroll.fitContent
  return (
    <ScrollView
      testID={props.testID}
      style={hug ? { flexGrow: 0, flexShrink: 1, backgroundColor: 'transparent' } : { flex: 1, backgroundColor: 'transparent' }}
      scrollEnabled={sheetScroll.scrollEnabled}
      overScrollMode={sheetScroll.overScrollMode}
      bounces={sheetScroll.bounces}
      scrollEventThrottle={sheetScroll.scrollEventThrottle}
      onLayout={sheetScroll.onLayout}
      onContentSizeChange={sheetScroll.onContentSizeChange}
      onScroll={sheetScroll.onScroll}
      contentContainerStyle={{
        ...(hug ? {} : { flexGrow: 1 }),
        paddingHorizontal: presentation.pageGutter,
        paddingTop: props.legacy ? 4 : 6,
        paddingBottom: hug ? 8 : (props.legacy ? tokens.space.xxl : Math.max(props.insets.bottom, tokens.space.xxl)),
      }}
      keyboardShouldPersistTaps="handled"
    >
      {props.children}
    </ScrollView>
  )
}

/** 认证整屏壳：共享 SettingsPageFrame 一体式半透明液态玻璃面板，不再铺设死黑/死灰不透明底墙。 */
function LiquidGlassAuthPage(props: AuthPageProps): ReactNode {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const legacy = props.cardVariant === 'legacy'
  return (
    <SettingsPageFrame title={props.title} fitContent>
      <AuthScrollContainer testID={props.testID} insets={props.insets} legacy={legacy}>
        {legacy ? (
          <View
            style={{
              flexDirection: 'column',
              gap: tokens.space.snug,
              width: '100%',
              maxWidth: presentation.contentMaxWidth,
              backgroundColor: isDark ? 'rgba(255, 255, 255, 0.055)' : '#ffffff',
              borderWidth: 0,
              borderRadius: 26,
              overflow: 'hidden',
              paddingHorizontal: presentation.cardPadding,
              paddingTop: metrics.space.half,
              paddingBottom: metrics.space.roomy,
              alignSelf: 'center',
            }}
          >
            <View style={{ width: '100%', alignSelf: 'center', gap: 12 }}>{props.children}</View>
          </View>
        ) : (
          <AuthGateCard>{props.children}</AuthGateCard>
        )}
      </AuthScrollContainer>
    </SettingsPageFrame>
  )
}

function LiquidGlassAuthTitle(props: { readonly children: string }): ReactNode {
  const tokens = useTokens()
  return (
    <Text
      accessibilityRole="header"
      style={{ fontSize: 22, fontWeight: '600', lineHeight: 30, letterSpacing: -0.2, color: tokens.color.text }}
    >
      {props.children}
    </Text>
  )
}

export interface AuthGateInputProps {
  readonly testID: string
  readonly label: string
  readonly placeholder?: string
  readonly value: string
  readonly onChangeText: (value: string) => void
  readonly onFocus?: () => void
  readonly onBlur?: () => void
  readonly onSubmitEditing?: () => void
  readonly editable?: boolean
  readonly secureTextEntry?: boolean
  readonly keyboardType?: TextInputProps['keyboardType']
  readonly autoComplete?: TextInputProps['autoComplete']
  readonly textContentType?: TextInputProps['textContentType']
  readonly autoCapitalize?: 'none' | 'sentences' | 'characters'
  readonly autoCorrect?: boolean
  readonly returnKeyType?: 'next' | 'go' | 'done' | 'default'
  readonly blurOnSubmit?: boolean
  readonly autoFocus?: boolean
  readonly maxLength?: number
  readonly paddingRight?: number
  readonly fillWidth?: boolean
  readonly invalid?: boolean
  readonly variant?: 'gate' | 'field'
  readonly containerStyle?: StyleProp<ViewStyle>
}

export type AuthInputRef = ComponentRef<typeof TextInput>

/** 通用认证输入框（支持 forwardRef、焦点链 `blurOnSubmit`、gate/field 两种柔和冰霜胶囊底框形态）。 */
const LiquidGlassAuthGateInput = forwardRef<AuthInputRef, AuthGateInputProps>(function LiquidGlassAuthGateInput(props, ref) {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const [focused, setFocused] = useState(false)
  const blurOnSubmit = props.blurOnSubmit ?? (props.returnKeyType === 'next' ? false : undefined)
  const commonProps: TextInputProps = {
    testID: props.testID,
    value: props.value,
    onChangeText: props.onChangeText,
    onFocus: () => {
      setFocused(true)
      props.onFocus?.()
    },
    onBlur: () => {
      setFocused(false)
      props.onBlur?.()
    },
    onSubmitEditing: props.onSubmitEditing,
    placeholder: props.placeholder,
    editable: props.editable,
    secureTextEntry: props.secureTextEntry === true,
    keyboardType: props.keyboardType,
    autoComplete: props.autoComplete,
    textContentType: props.textContentType,
    autoCapitalize: props.autoCapitalize ?? 'none',
    autoCorrect: props.autoCorrect ?? false,
    maxLength: props.maxLength,
    autoFocus: props.autoFocus,
    returnKeyType: props.returnKeyType,
    blurOnSubmit,
    accessibilityLabel: props.label,
    accessibilityState: { disabled: props.editable === false },
  }

  const idleFill = isDark ? 'rgba(255, 255, 255, 0.068)' : 'rgba(15, 23, 42, 0.042)'
  const focusedFill = isDark ? 'rgba(86, 134, 254, 0.13)' : 'rgba(255, 255, 255, 0.92)'
  const idleBorder = isDark ? 'rgba(220, 236, 255, 0.11)' : 'rgba(15, 23, 42, 0.065)'

  if (props.variant === 'field') {
    const borderColor =
      props.invalid === true ? tokens.color.danger : focused ? tokens.color.accent : idleBorder
    return (
      <View
        style={[
          styles.fieldInputBox,
          {
            minHeight: presentation.fieldHeight,
            borderRadius: GATE.inputRadius,
            borderColor,
            backgroundColor: focused ? focusedFill : idleFill,
          },
          props.containerStyle,
        ]}
      >
        <TextInput
          ref={ref}
          {...commonProps}
          placeholderTextColor={tokens.color.textMuted}
          style={[styles.fieldInputText, { color: tokens.color.text }]}
        />
      </View>
    )
  }

  return (
    <TextInput
      ref={ref}
      {...commonProps}
      placeholderTextColor={tokens.color.labelCaption}
      style={[
        styles.input,
        {
          backgroundColor: focused ? focusedFill : idleFill,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: focused ? tokens.color.accent : idleBorder,
          color: tokens.color.text,
          paddingRight: props.paddingRight ?? GATE.inputPaddingH,
        },
        props.fillWidth === true ? styles.inputFill : null,
        focused ? { outlineWidth: 0, boxShadow: `0 0 0 2px ${tokens.color.accent}` } : styles.inputBlurred,
      ]}
    />
  )
})



export interface AuthFieldFrameProps {
  readonly label: string
  readonly children: ReactNode
  readonly errorText?: string
  readonly hint?: string
  readonly compactLabel?: boolean
}

function LiquidGlassAuthFieldFrame(props: AuthFieldFrameProps): ReactNode {
  const tokens = useTokens()
  const invalid = props.errorText !== undefined && props.errorText !== ''
  return (
    <View style={styles.field}>
      {props.compactLabel ? null : (
        <Text style={{ color: tokens.color.textSecondary, fontSize: metrics.type.caption.fontSize, lineHeight: 18, userSelect: 'none' }}>
          {props.label}
        </Text>
      )}
      {props.children}
      {invalid ? (
        <Text testID={TEST_IDS.common.inputError} style={[tokens.type.caption, { color: tokens.color.danger }]}>
          {props.errorText}
        </Text>
      ) : null}
      {props.hint === undefined ? null : (
        <Text style={[tokens.type.caption, { color: tokens.color.textMuted }]}>{props.hint}</Text>
      )}
    </View>
  )
}

export interface AuthGatePasswordFieldProps {
  readonly testID: string
  readonly toggleTestID: string
  readonly label: string
  readonly placeholder: string
  readonly value: string
  readonly visible: boolean
  readonly onChangeText: (value: string) => void
  readonly onToggleVisible: () => void
  readonly onBlur?: () => void
  readonly onSubmitEditing?: () => void
  readonly editable?: boolean
  readonly autoComplete: 'current-password' | 'new-password'
  readonly returnKeyType?: 'next' | 'go' | 'done'
  readonly blurOnSubmit?: boolean
  readonly autoFocus?: boolean
  readonly showLabel: string
  readonly hideLabel: string
  readonly externalLabel?: boolean
  readonly errorText?: string
  readonly compactLabel?: boolean
  readonly toggleVariant?: 'icon' | 'link'
}

const LiquidGlassAuthGatePasswordField = forwardRef<AuthInputRef, AuthGatePasswordFieldProps>(function LiquidGlassAuthGatePasswordField(props, ref) {
  const tokens = useTokens()
  const isLinkToggle = props.toggleVariant === 'link'
  const invalid = props.errorText !== undefined && props.errorText !== ''
  const fieldBody = (
    <View style={isLinkToggle ? styles.legacyPasswordRow : styles.passwordRow}>
      <AuthGateInput
        ref={ref}
        testID={props.testID}
        label={props.label}
        placeholder={props.placeholder}
        value={props.value}
        onChangeText={props.onChangeText}
        onBlur={props.onBlur}
        onSubmitEditing={props.onSubmitEditing}
        editable={props.editable}
        secureTextEntry={!props.visible}
        autoComplete={props.autoComplete}
        textContentType={props.autoComplete === 'new-password' ? 'newPassword' : 'password'}
        returnKeyType={props.returnKeyType}
        blurOnSubmit={props.blurOnSubmit}
        autoFocus={props.autoFocus}
        variant={isLinkToggle ? 'field' : 'gate'}
        invalid={isLinkToggle ? invalid : undefined}
        paddingRight={isLinkToggle ? undefined : GATE.passwordPaddingRight}
        fillWidth={!isLinkToggle}
        containerStyle={isLinkToggle ? styles.inputFill : undefined}
      />
      {isLinkToggle ? (
        <AuthGateLink
          testID={props.toggleTestID}
          label={props.visible ? props.hideLabel : props.showLabel}
          onPress={props.onToggleVisible}
          disabled={props.editable === false}
          tone="brand"
        />
      ) : (
        <Pressable
          testID={props.toggleTestID}
          accessibilityRole="button"
          accessibilityLabel={props.visible ? props.hideLabel : props.showLabel}
          accessibilityState={{ disabled: props.editable === false }}
          aria-pressed={props.visible}
          disabled={props.editable === false}
          onPress={props.onToggleVisible}
          style={styles.passwordToggle}
        >
          {props.visible ? <IconEyeOutline16 color={tokens.color.textSecondary} /> : <IconEyeOffOutline16 color={tokens.color.textSecondary} />}
        </Pressable>
      )}
    </View>
  )

  if (props.externalLabel) {
    return (
      <AuthFieldFrame label={props.label} errorText={props.errorText} compactLabel={props.compactLabel}>
        {fieldBody}
      </AuthFieldFrame>
    )
  }
  return fieldBody
})

function LiquidGlassAuthGateSendCodeButton(props: {
  readonly testID: string
  readonly label: string
  readonly disabled: boolean
  readonly onPress: () => void
}): ReactNode {
  const tokens = useTokens()
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={[styles.codeButton, { backgroundColor: tokens.color.interactiveHover }]}
    >
      <Text numberOfLines={1} style={[styles.codeButtonText, { color: props.disabled ? tokens.color.labelCaption : tokens.color.accent }]}>
        {props.label}
      </Text>
    </Pressable>
  )
}

function LiquidGlassAuthGateCodeRow(props: { readonly children: ReactNode }): ReactNode {
  return <View style={styles.codeRow}>{props.children}</View>
}

function LiquidGlassAuthGateSubmit(props: {
  readonly testID: string
  readonly label: string
  readonly disabled: boolean
  readonly onPress: () => void
}): ReactNode {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.submit,
        {
          backgroundColor: isDark ? 'rgba(78, 124, 255, 0.90)' : 'rgba(57, 100, 254, 0.90)',
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: isDark ? 'rgba(186, 214, 255, 0.48)' : 'rgba(162, 196, 255, 0.68)',
          opacity: props.disabled ? 0.46 : pressed ? 0.92 : 1,
          transform: [{ scale: pressed && !props.disabled ? 0.985 : 1 }],
        },
      ]}
    >
      <View
        pointerEvents="none"
        style={[
          styles.submitTopSheen,
          { backgroundColor: isDark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(255, 255, 255, 0.24)' },
        ]}
      />
      <Text numberOfLines={1} style={[styles.submitText, { color: tokens.color.onAccent }]}>
        {props.label}
      </Text>
    </Pressable>
  )
}

function LiquidGlassAuthGateLink(props: {
  readonly testID: string
  readonly label: string
  readonly onPress: () => void
  readonly dim?: boolean
  readonly tone?: 'secondary' | 'dim' | 'brand'
  readonly chevron?: boolean
  readonly alignSelf?: 'center' | 'flex-start'
  readonly disabled?: boolean
}): ReactNode {
  const tokens = useTokens()
  const disabled = props.disabled === true
  const tone = props.tone ?? (props.dim ? 'dim' : 'secondary')
  const isBrand = tone === 'brand'
  const touchPadY = isBrand ? Math.max(0, (tokens.control.minTouchTarget - tokens.control.height.s) / 2) : 0
  const color =
    tone === 'brand'
      ? disabled
        ? tokens.color.labelCaption
        : tokens.color.brandText
      : tone === 'dim'
        ? tokens.color.labelCaption
        : tokens.color.textSecondary
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={props.onPress}
      hitSlop={isBrand ? { top: touchPadY, bottom: touchPadY, left: tokens.control.hitSlop, right: tokens.control.hitSlop } : undefined}
      style={[
        isBrand ? styles.brandLink : tone === 'dim' ? styles.linkDim : styles.link,
        props.alignSelf ? { alignSelf: props.alignSelf } : null,
      ]}
    >
      <Text numberOfLines={1} style={[tone === 'dim' ? styles.linkDimText : isBrand ? tokens.type.chip : styles.linkText, { color }]}>
        {props.chevron === true ? (
          <Text accessibilityElementsHidden importantForAccessibility="no">
            {'‹ '}
          </Text>
        ) : null}
        {props.label}
      </Text>
    </Pressable>
  )
}

function LiquidGlassAuthGateNotice(props: {
  readonly testID?: string
  readonly text: string
  readonly tone: 'error' | 'notice'
  readonly variant?: 'inline' | 'banner'
  readonly requestId?: string | null
  readonly copyTestID?: string
  readonly copyLabel?: string
  readonly copiedLabel?: string
  readonly onCopyRequestId?: (requestId: string) => void | Promise<boolean | void>
}): ReactNode {
  const tokens = useTokens()
  const [copied, setCopied] = useState(false)
  const trimmedRequestId =
    props.tone === 'error' && typeof props.requestId === 'string' && props.requestId.trim() !== ''
      ? props.requestId.trim()
      : null

  useEffect(() => {
    setCopied(false)
  }, [trimmedRequestId])

  useEffect(() => {
    if (!copied) {
      return
    }
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])

  const handleCopy = (): void => {
    if (trimmedRequestId === null) {
      return
    }
    const task =
      typeof props.onCopyRequestId === 'function'
        ? Promise.resolve(props.onCopyRequestId(trimmedRequestId))
        : copyAccountDiagnosticText(null, trimmedRequestId)
    void task.then(
      (ok) => {
        if (ok !== false) {
          setCopied(true)
        }
      },
      () => undefined,
    )
  }

  const diagnosticRow =
    trimmedRequestId === null ? null : (
      <View style={styles.diagnosticRow}>
        <Text selectable style={[tokens.type.caption, { color: tokens.color.textMuted, flexShrink: 1 }]}>
          {`Request ID: ${trimmedRequestId}`}
        </Text>
        <Pressable
          testID={props.copyTestID ?? testId('accounts', 'copyRequestId')}
          accessibilityRole="button"
          onPress={handleCopy}
          style={[styles.diagnosticCopyBtn, { borderColor: tokens.color.border }]}
        >
          <Text style={[tokens.type.caption, { color: tokens.color.brandText }]}>
            {copied ? (props.copiedLabel ?? 'Copied') : (props.copyLabel ?? 'Copy')}
          </Text>
        </Pressable>
      </View>
    )

  if (props.variant === 'banner') {
    const isError = props.tone === 'error'
    return (
      <View
        testID={props.testID}
        accessibilityRole="alert"
        style={[
          styles.banner,
          { backgroundColor: isError ? tokens.color.hoverDanger : tokens.color.interactiveHover },
        ]}
      >
        {isError ? <IconToastError16 color={tokens.color.danger} style={{ marginTop: tokens.space.xxs }} /> : null}
        <View style={isError ? styles.bannerContent : undefined}>
          <Text style={[tokens.type.chip, { color: isError ? tokens.color.danger : tokens.color.textSecondary }]}>
            {props.text}
          </Text>
          {diagnosticRow}
        </View>
      </View>
    )
  }

  if (diagnosticRow !== null) {
    return (
      <View style={styles.inlineErrorBlock}>
        <Text
          testID={props.testID}
          accessibilityRole="alert"
          style={[styles.notice, { color: tokens.color.danger }]}
        >
          {props.text}
        </Text>
        {diagnosticRow}
      </View>
    )
  }

  return (
    <Text
      testID={props.testID}
      accessibilityRole="alert"
      style={[styles.notice, { color: props.tone === 'error' ? tokens.color.danger : tokens.color.textSecondary }]}
    >
      {props.text}
    </Text>
  )
}

function LiquidGlassAuthGateFieldError(props: { readonly text: string; readonly testID?: string }): ReactNode {
  const tokens = useTokens()
  return <Text testID={props.testID} style={[styles.fieldError, { color: tokens.color.danger }]}>{props.text}</Text>
}

export interface AuthTextFieldConfig {
  readonly testID: string
  readonly label: string
  readonly placeholder: string
  readonly value: string
  readonly onChangeText: (value: string) => void
  readonly onBlur: () => void
  readonly error: string | null
}

export interface AuthPasswordFieldConfig extends AuthTextFieldConfig {
  readonly toggleTestID: string
  readonly visible: boolean
  readonly onToggleVisible: () => void
  readonly showLabel: string
  readonly hideLabel: string
  readonly autoFocus?: boolean
}

export interface AuthConfirmFieldConfig extends Omit<AuthTextFieldConfig, 'onToggleVisible'> {
  readonly toggleTestID?: string
  readonly visible?: boolean
  readonly onToggleVisible?: () => void
  readonly errorTestID?: string
  readonly showLabel?: string
  readonly hideLabel?: string
}

export interface AuthVerifyCodeConfig extends AuthTextFieldConfig {
  readonly maxLength: number
  readonly sendCodeTestID: string
  readonly sendCodeLabel: string
  readonly sendCodeDisabled: boolean
  readonly onSendCode: () => void
  readonly sendCodeErrorTestID: string
  readonly sendCodeErrorText: string | null
  readonly sendCodeErrorRequestId?: string | null
  readonly sendCodeCopyTestID?: string
  readonly sendCodeCopyLabel?: string
  readonly sendCodeCopiedLabel?: string
  readonly onCopySendCodeRequestId?: (requestId: string) => void | Promise<boolean | void>
}

export interface AuthInvitationCodeConfig {
  readonly testID: string
  readonly hintTestID: string
  readonly label: string
  readonly placeholder: string
  readonly hint: string
  readonly value: string
  readonly onChangeText: (value: string) => void
}

export interface SharedAuthCardProps {
  readonly cardTestID?: string
  readonly mode: 'login' | 'register'
  readonly registerDisabled?: boolean
  readonly loginLabel: string
  readonly registerLabel: string
  readonly onSelectLogin: () => void
  readonly onSelectRegister: () => void
  readonly segmentTestIDs: { readonly login: string; readonly register: string }
  readonly registrationClosedNotice?: { readonly testID: string; readonly text: string } | null
  readonly busy: boolean
  readonly email: AuthTextFieldConfig
  readonly verifyCode?:
    | AuthVerifyCodeConfig
    | ((ctx: { readonly verifyRef: RefObject<AuthInputRef | null>; readonly focusPassword: () => void }) => ReactNode)
    | null
  readonly password: AuthPasswordFieldConfig
  readonly confirmPassword?: AuthConfirmFieldConfig | null
  readonly invitationCode?: AuthInvitationCodeConfig | null
  readonly submit: { readonly testID: string; readonly label: string; readonly disabled: boolean; readonly onPress: () => void }
  readonly notice?: { readonly testID: string; readonly text: string } | null
  readonly error?: {
    readonly testID: string
    readonly text: string
    readonly requestId?: string | null
    readonly copyTestID?: string
    readonly copyLabel?: string
    readonly copiedLabel?: string
    readonly onCopyRequestId?: (requestId: string) => void | Promise<boolean | void>
  } | null
  readonly skip: { readonly testID: string; readonly label: string; readonly onPress: () => void }
  readonly forgot: { readonly testID: string; readonly label: string; readonly onPress: () => void }
  readonly toLoginLink?: { readonly testID: string; readonly label: string; readonly onPress: () => void } | null
}

/**
 * 登录与注册共用表单主体：
 * 顶部 `AuthSegment` 原地驻留驱动冰晶水滴滑块飞跃；下方表单区通过 Reanimated 弹簧高度插值与方向性微滑入过渡，
 * 彻底消除「登录 ↔ 注册」切换时的页面卸载跳闪、按钮叠影与高度突跳。
 */
function LiquidGlassSharedAuthCard(props: SharedAuthCardProps): ReactNode {
  const reducedMotion = useReducedMotion() === true
  const tokens = useTokens()
  const verifyRef = useRef<AuthInputRef>(null)
  const passwordRef = useRef<AuthInputRef>(null)
  const confirmRef = useRef<AuthInputRef>(null)
  const invitationRef = useRef<AuthInputRef>(null)

  const [heightMeasured, setHeightMeasured] = useState(false)
  const stageHeight = useSharedValue(0)
  const stageSlideX = useSharedValue(0)
  const stageOpacity = useSharedValue(1)
  const prevModeRef = useRef(props.mode)

  useEffect(() => {
    if (prevModeRef.current === props.mode) {
      return
    }
    const dir = props.mode === 'register' ? 1 : -1
    prevModeRef.current = props.mode
    if (reducedMotion) {
      stageSlideX.value = 0
      stageOpacity.value = 1
      return
    }
    stageSlideX.value = dir * 22
    stageOpacity.value = 0.42
    stageSlideX.value = withSpring(0, FORM_MORPH_SPRING)
    stageOpacity.value = withTiming(1, { duration: 190 })
  }, [props.mode, reducedMotion, stageOpacity, stageSlideX])

  const handleStageLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const nextH = Math.ceil(event.nativeEvent.layout.height)
      if (nextH <= 0) {
        return
      }
      if (!heightMeasured || reducedMotion) {
        stageHeight.value = nextH
        if (!heightMeasured) {
          setHeightMeasured(true)
        }
        return
      }
      stageHeight.value = withSpring(nextH, FORM_MORPH_SPRING)
    },
    [heightMeasured, reducedMotion, stageHeight],
  )

  const stageClipStyle = useAnimatedStyle(
    () =>
      !heightMeasured || reducedMotion || stageHeight.value <= 0
        ? {}
        : {
            height: stageHeight.value,
          },
    [heightMeasured, reducedMotion, stageHeight],
  )

  const stageMotionStyle = useAnimatedStyle(() => ({
    opacity: stageOpacity.value,
    transform: [{ translateX: stageSlideX.value }],
  }))

  const { email, verifyCode, password, confirmPassword, invitationCode, submit, notice, error, skip, forgot, toLoginLink } = props

  return (
    <AuthGateCard testID={props.cardTestID}>
      <AuthSegment
        mode={props.mode}
        registerDisabled={props.registerDisabled}
        loginLabel={props.loginLabel}
        registerLabel={props.registerLabel}
        onLogin={props.onSelectLogin}
        onRegister={props.onSelectRegister}
        disabled={props.busy}
        testIDLogin={props.segmentTestIDs.login}
        testIDRegister={props.segmentTestIDs.register}
      />

      <Animated.View style={[styles.formStageClip, stageClipStyle]}>
        <Animated.View onLayout={handleStageLayout} style={[styles.formStageInner, stageMotionStyle]}>
          {props.registrationClosedNotice ? (
            <AuthGateNotice testID={props.registrationClosedNotice.testID} tone="notice" text={props.registrationClosedNotice.text} />
          ) : null}

          <AuthGateInput
            testID={email.testID}
            label={email.label}
            placeholder={email.placeholder}
            value={email.value}
            onChangeText={email.onChangeText}
            onBlur={email.onBlur}
            onSubmitEditing={() => (verifyCode ? verifyRef : passwordRef).current?.focus()}
            editable={!props.busy}
            keyboardType="email-address"
            autoComplete="username"
            returnKeyType="next"
          />
          {email.error === null ? null : <AuthGateFieldError text={email.error} />}

          {typeof verifyCode === 'function'
            ? verifyCode({ verifyRef, focusPassword: () => passwordRef.current?.focus() })
            : verifyCode ? (
            <>
              <AuthGateCodeRow>
                <AuthGateInput
                  ref={verifyRef}
                  testID={verifyCode.testID}
                  label={verifyCode.label}
                  placeholder={verifyCode.placeholder}
                  value={verifyCode.value}
                  onChangeText={verifyCode.onChangeText}
                  onBlur={verifyCode.onBlur}
                  onSubmitEditing={() => passwordRef.current?.focus()}
                  editable={!props.busy}
                  keyboardType="number-pad"
                  autoComplete="one-time-code"
                  maxLength={verifyCode.maxLength}
                  paddingRight={108}
                  returnKeyType="next"
                  fillWidth
                />
                <AuthGateSendCodeButton
                  testID={verifyCode.sendCodeTestID}
                  label={verifyCode.sendCodeLabel}
                  disabled={verifyCode.sendCodeDisabled}
                  onPress={verifyCode.onSendCode}
                />
              </AuthGateCodeRow>
              {verifyCode.error === null ? null : <AuthGateFieldError text={verifyCode.error} />}
              {verifyCode.sendCodeErrorText === null ? null : (
                <AuthGateNotice
                  testID={verifyCode.sendCodeErrorTestID}
                  tone="error"
                  text={verifyCode.sendCodeErrorText}
                  requestId={verifyCode.sendCodeErrorRequestId}
                  copyTestID={verifyCode.sendCodeCopyTestID}
                  copyLabel={verifyCode.sendCodeCopyLabel}
                  copiedLabel={verifyCode.sendCodeCopiedLabel}
                  onCopyRequestId={verifyCode.onCopySendCodeRequestId}
                />
              )}
            </>
          ) : null}

          <AuthGatePasswordField
            ref={passwordRef}
            testID={password.testID}
            toggleTestID={password.toggleTestID}
            label={password.label}
            placeholder={password.placeholder}
            value={password.value}
            visible={password.visible}
            onChangeText={password.onChangeText}
            onToggleVisible={password.onToggleVisible}
            onBlur={password.onBlur}
            onSubmitEditing={confirmPassword ? () => confirmRef.current?.focus() : submit.onPress}
            editable={!props.busy}
            autoComplete={props.mode === 'register' ? 'new-password' : 'current-password'}
            returnKeyType={confirmPassword ? 'next' : 'go'}
            autoFocus={password.autoFocus}
            showLabel={password.showLabel}
            hideLabel={password.hideLabel}
          />
          {password.error === null ? null : <AuthGateFieldError text={password.error} />}

          {confirmPassword ? (
            <>
              {confirmPassword.toggleTestID && confirmPassword.onToggleVisible && confirmPassword.showLabel && confirmPassword.hideLabel ? (
                <AuthGatePasswordField
                  ref={confirmRef}
                  testID={confirmPassword.testID}
                  toggleTestID={confirmPassword.toggleTestID}
                  label={confirmPassword.label}
                  placeholder={confirmPassword.placeholder}
                  value={confirmPassword.value}
                  visible={confirmPassword.visible === true}
                  onChangeText={confirmPassword.onChangeText}
                  onToggleVisible={confirmPassword.onToggleVisible}
                  onBlur={confirmPassword.onBlur}
                  onSubmitEditing={invitationCode ? () => invitationRef.current?.focus() : submit.onPress}
                  editable={!props.busy}
                  autoComplete="new-password"
                  returnKeyType={invitationCode ? 'next' : 'done'}
                  showLabel={confirmPassword.showLabel}
                  hideLabel={confirmPassword.hideLabel}
                />
              ) : (
                <AuthGateInput
                  ref={confirmRef}
                  testID={confirmPassword.testID}
                  label={confirmPassword.label}
                  placeholder={confirmPassword.placeholder}
                  value={confirmPassword.value}
                  onChangeText={confirmPassword.onChangeText}
                  onBlur={confirmPassword.onBlur}
                  onSubmitEditing={invitationCode ? () => invitationRef.current?.focus() : submit.onPress}
                  editable={!props.busy}
                  secureTextEntry
                  autoComplete="new-password"
                  returnKeyType={invitationCode ? 'next' : 'done'}
                />
              )}
              {confirmPassword.error === null ? null : (
                <AuthGateFieldError testID={confirmPassword.errorTestID} text={confirmPassword.error} />
              )}
            </>
          ) : null}

          {invitationCode ? (
            <>
              <AuthGateInput
                ref={invitationRef}
                testID={invitationCode.testID}
                label={invitationCode.label}
                placeholder={invitationCode.placeholder}
                value={invitationCode.value}
                onChangeText={invitationCode.onChangeText}
                onSubmitEditing={submit.onPress}
                editable={!props.busy}
                returnKeyType="done"
              />
              <AuthGateNotice testID={invitationCode.hintTestID} tone="notice" text={invitationCode.hint} />
            </>
          ) : null}

          <AuthGateSubmit testID={submit.testID} label={submit.label} disabled={submit.disabled} onPress={submit.onPress} />
          {notice ? <AuthGateNotice testID={notice.testID} tone="notice" text={notice.text} /> : null}
          {error ? (
            <AuthGateNotice
              testID={error.testID}
              tone="error"
              text={error.text}
              requestId={error.requestId}
              copyTestID={error.copyTestID}
              copyLabel={error.copyLabel}
              copiedLabel={error.copiedLabel}
              onCopyRequestId={error.onCopyRequestId}
            />
          ) : null}

          <View style={styles.secondaryActionsRow}>
            <AuthGateLink testID={skip.testID} label={skip.label} onPress={skip.onPress} disabled={props.busy} />
            <View
              style={[
                styles.secondaryActionDot,
                { backgroundColor: tokens.scheme === 'dark' ? 'rgba(220, 234, 255, 0.24)' : 'rgba(15, 23, 42, 0.18)' },
              ]}
            />
            <AuthGateLink testID={forgot.testID} label={forgot.label} onPress={forgot.onPress} disabled={props.busy} />
          </View>
          {toLoginLink ? (
            <AuthGateLink testID={toLoginLink.testID} label={toLoginLink.label} onPress={toLoginLink.onPress} disabled={props.busy} dim />
          ) : null}
        </Animated.View>
      </Animated.View>
    </AuthGateCard>
  )
}

const styles = StyleSheet.create({
  card: { flexDirection: 'column', width: '100%', borderRadius: GATE.cardRadius, gap: 14, overflow: 'hidden' },
  formStageClip: { marginHorizontal: -2, paddingHorizontal: 2, overflow: 'hidden' },
  formStageInner: { flexDirection: 'column', width: '100%', flexShrink: 0, gap: GATE.cardGap },
  field: { flexDirection: 'column', gap: 6, minWidth: 0 },
  input: {
    height: GATE.inputHeight,
    borderRadius: GATE.inputRadius,
    paddingHorizontal: GATE.inputPaddingH,
    paddingVertical: 0,
    fontSize: 15,
    lineHeight: 22,
  },
  fieldInputBox: { borderWidth: 1, flexDirection: 'row', alignItems: 'center', paddingVertical: 11, paddingHorizontal: 14 },
  fieldInputText: { flex: 1, padding: 0, fontSize: metrics.type.ui.fontSize, lineHeight: 20 },
  inputFill: { flex: 1, minWidth: 0 },
  inputBlurred: { outlineWidth: 0 },
  passwordRow: { flexDirection: 'row', alignItems: 'center' },
  legacyPasswordRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  passwordToggle: {
    position: 'absolute',
    right: GATE.eyeInset,
    width: GATE.eyeSize,
    height: GATE.eyeSize,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  codeRow: { flexDirection: 'row', alignItems: 'center' },
  codeButton: {
    position: 'absolute',
    right: GATE.codeButtonInset,
    width: GATE.codeButtonWidth,
    height: GATE.codeButtonHeight,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  codeButtonText: { fontSize: 13, lineHeight: 34 },
  submit: {
    position: 'relative',
    overflow: 'hidden',
    height: GATE.submitHeight,
    borderRadius: GATE.submitRadius,
    alignItems: 'center',
    justifyContent: 'center',
  },
  submitTopSheen: {
    position: 'absolute',
    top: 0,
    left: 16,
    right: 16,
    height: 1,
  },
  submitText: { fontSize: 15, lineHeight: 22, fontWeight: '600' },
  secondaryActionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    marginTop: 2,
  },
  secondaryActionDot: {
    width: 3,
    height: 3,
    borderRadius: 1.5,
  },
  link: { alignSelf: 'center', paddingVertical: 4, paddingHorizontal: 8 },
  linkText: { fontSize: 14, lineHeight: 20 },
  linkDim: { alignSelf: 'center', paddingVertical: 2, paddingHorizontal: 6 },
  linkDimText: { fontSize: 13, lineHeight: 18 },
  brandLink: { minHeight: 32, paddingVertical: 4, paddingHorizontal: 2, justifyContent: 'center', alignSelf: 'center' },
  notice: { marginTop: -4, fontSize: 13, lineHeight: 18, textAlign: 'center' },
  inlineErrorBlock: { flexDirection: 'column', alignItems: 'center', gap: 6 },
  banner: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, paddingVertical: 10, paddingHorizontal: 12, borderRadius: 12 },
  bannerContent: { flex: 1, flexDirection: 'column', gap: 6 },
  diagnosticRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  diagnosticCopyBtn: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 2 },
  fieldError: { marginTop: -6, fontSize: 13, lineHeight: 18, textAlign: 'left' },
})

export function AuthGateCard(props: Parameters<typeof LiquidGlassAuthGateCard>[0]): ReactNode {
  return useUiTheme() === 'liquid-glass' ? <LiquidGlassAuthGateCard {...props} /> : <ClassicAuthGateCard {...props} />
}
export function AuthScrollContainer(props: Parameters<typeof LiquidGlassAuthScrollContainer>[0]): ReactNode {
  return useUiTheme() === 'liquid-glass' ? <LiquidGlassAuthScrollContainer {...props} /> : <ClassicAuthScrollContainer {...props} />
}
export function AuthPage(props: AuthPageProps): ReactNode {
  return useUiTheme() === 'liquid-glass' ? <LiquidGlassAuthPage {...props} /> : <ClassicAuthPage {...props} />
}
export function AuthTitle(props: Parameters<typeof LiquidGlassAuthTitle>[0]): ReactNode {
  return useUiTheme() === 'liquid-glass' ? <LiquidGlassAuthTitle {...props} /> : <ClassicAuthTitle {...props} />
}
export const AuthGateInput = forwardRef<AuthInputRef, AuthGateInputProps>(function AuthGateInput(props, ref) {
  return useUiTheme() === 'liquid-glass' ? <LiquidGlassAuthGateInput {...props} ref={ref} /> : <ClassicAuthGateInput {...props} ref={ref} />
})
export const AuthInput = AuthGateInput
export function AuthFieldFrame(props: AuthFieldFrameProps): ReactNode {
  return useUiTheme() === 'liquid-glass' ? <LiquidGlassAuthFieldFrame {...props} /> : <ClassicAuthFieldFrame {...props} />
}
export const AuthGatePasswordField = forwardRef<AuthInputRef, AuthGatePasswordFieldProps>(function AuthGatePasswordField(props, ref) {
  return useUiTheme() === 'liquid-glass' ? <LiquidGlassAuthGatePasswordField {...props} ref={ref} /> : <ClassicAuthGatePasswordField {...props} ref={ref} />
})
export function AuthGateSendCodeButton(props: Parameters<typeof LiquidGlassAuthGateSendCodeButton>[0]): ReactNode {
  return useUiTheme() === 'liquid-glass' ? <LiquidGlassAuthGateSendCodeButton {...props} /> : <ClassicAuthGateSendCodeButton {...props} />
}
export function AuthGateCodeRow(props: Parameters<typeof LiquidGlassAuthGateCodeRow>[0]): ReactNode {
  return useUiTheme() === 'liquid-glass' ? <LiquidGlassAuthGateCodeRow {...props} /> : <ClassicAuthGateCodeRow {...props} />
}
export function AuthGateSubmit(props: Parameters<typeof LiquidGlassAuthGateSubmit>[0]): ReactNode {
  return useUiTheme() === 'liquid-glass' ? <LiquidGlassAuthGateSubmit {...props} /> : <ClassicAuthGateSubmit {...props} />
}
export function AuthGateLink(props: Parameters<typeof LiquidGlassAuthGateLink>[0]): ReactNode {
  return useUiTheme() === 'liquid-glass' ? <LiquidGlassAuthGateLink {...props} /> : <ClassicAuthGateLink {...props} />
}
export function AuthGateNotice(props: Parameters<typeof LiquidGlassAuthGateNotice>[0]): ReactNode {
  return useUiTheme() === 'liquid-glass' ? <LiquidGlassAuthGateNotice {...props} /> : <ClassicAuthGateNotice {...props} />
}
export function AuthGateFieldError(props: Parameters<typeof LiquidGlassAuthGateFieldError>[0]): ReactNode {
  return useUiTheme() === 'liquid-glass' ? <LiquidGlassAuthGateFieldError {...props} /> : <ClassicAuthGateFieldError {...props} />
}
export function SharedAuthCard(props: SharedAuthCardProps): ReactNode {
  return useUiTheme() === 'liquid-glass' ? <LiquidGlassSharedAuthCard {...props} /> : <ClassicSharedAuthCard {...props} />
}
