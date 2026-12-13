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
/** 认证页与账号卡片共用基础零件与登录/注册共享平滑过渡表单主体（自适应 Flex 布局 + 键盘避让 + 中性液态玻璃）。 */
import type { ComponentRef, ReactElement, ReactNode, RefObject } from 'react'
import { Children, cloneElement, forwardRef, isValidElement, useCallback, useEffect, useRef, useState } from 'react'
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
  liquidGlassRimStyle,
  pickTokens,
  elevationStyle,
  useGlassControlSheen,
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
  eyeTouchMin: 36,
  codeButtonMinHeight: 34,
  submitHeight: 48,
  submitRadius: 999,
} as const

const FORM_MORPH_SPRING = {
  damping: 25,
  stiffness: 255,
  mass: 0.82,
} as const

const FORM_MORPH_SETTLE_MS = 280

function LiquidGlassAuthGateCard(props: { readonly children: ReactNode; readonly testID?: string }): ReactNode {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  return (
    <View
      testID={props.testID ?? BASELINE_AUTH_TEST_IDS.card}
      style={[
        styles.card,
        {
          backgroundColor: isDark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(255, 255, 255, 0.94)',
          paddingHorizontal: GATE.cardPaddingH,
          paddingTop: GATE.cardPaddingTop,
          paddingBottom: GATE.cardPaddingBottom,
        },
        liquidGlassRimStyle(isDark, 'card'),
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

/** 认证滚动容器：结合弹层实时未补偿键盘高度自适应扩充底部可滚区间，确保软键盘弹出时任意输入框与提交按钮均可滚动至可视区。 */
function LiquidGlassAuthScrollContainer(props: {
  readonly testID: string
  readonly insets: { readonly top: number; readonly bottom: number }
  readonly legacy?: boolean
  readonly children: ReactNode
}): ReactNode {
  const tokens = useTokens()
  const sheetScroll = useSettingsSheetScrollBinding()
  const hug = sheetScroll.fitContent
  const extraKeyboardPad = hug ? 0 : sheetScroll.keyboardInset
  const baseBottomPad = hug
    ? 8
    : props.legacy
      ? tokens.space.xxl
      : Math.max(props.insets.bottom, tokens.space.xxl)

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
      automaticallyAdjustKeyboardInsets
      contentContainerStyle={{
        ...(hug ? {} : { flexGrow: 1 }),
        paddingHorizontal: presentation.pageGutter,
        paddingTop: props.legacy ? 4 : 6,
        paddingBottom: baseBottomPad + extraKeyboardPad,
      }}
      keyboardShouldPersistTaps="handled"
    >
      {props.children}
    </ScrollView>
  )
}

/** 认证整屏壳：共享 SettingsPageFrame 一体式半透明液态玻璃面板。 */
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
              backgroundColor: isDark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(255, 255, 255, 0.94)',
              borderRadius: 26,
              ...liquidGlassRimStyle(isDark, 'card'),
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
  readonly trailing?: ReactNode
}

export type AuthInputRef = ComponentRef<typeof TextInput>

/**
 * 通用自适应 Flex 认证输入框：
 *   - 边框与水平内边距统一由外层 Flex 容器持有（内向 borderWidth 而非溢出盒外的 boxShadow），彻底杜绝父容器裁剪顶部聚焦框与 Android ReactEditText 聚焦时重置 paddingLeft=0；
 *   - 尾部操作控件（密码显隐眼标、获取验证码胶囊）通过 Flex `trailing` 槽位同行自适应排布，零绝对定位硬编码坐标、零字号缩放遮挡。
 */
const LiquidGlassAuthGateInput = forwardRef<AuthInputRef, AuthGateInputProps>(function LiquidGlassAuthGateInput(props, ref) {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const [focused, setFocused] = useState(false)
  const blurOnSubmit = props.blurOnSubmit ?? (props.returnKeyType === 'next' ? false : undefined)
  const isField = props.variant === 'field'
  const hasTrailing = props.trailing !== undefined && props.trailing !== null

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

  const idleFill = isDark ? 'rgba(255, 255, 255, 0.062)' : 'rgba(0, 0, 0, 0.042)'
  const focusedFill = isDark ? 'rgba(255, 255, 255, 0.098)' : '#ffffff'
  const rimStyle = liquidGlassRimStyle(isDark, props.invalid === true ? 'danger' : 'field', {
    focused,
    borderWidth: props.invalid === true || focused ? 1 : StyleSheet.hairlineWidth,
    borderColor: props.invalid === true ? tokens.color.danger : undefined,
  })
  const padLeft = isField ? 14 : GATE.inputPaddingH
  const padRight = hasTrailing ? 6 : (isField ? 14 : (props.paddingRight ?? GATE.inputPaddingH))

  return (
    <View
      style={[
        styles.inputBox,
        {
          minHeight: isField ? presentation.fieldHeight : GATE.inputHeight,
          borderRadius: GATE.inputRadius,
          paddingLeft: padLeft,
          paddingRight: padRight,
          backgroundColor: focused ? focusedFill : idleFill,
        },
        rimStyle,
        props.fillWidth === true ? styles.inputFill : null,
        props.containerStyle,
      ]}
    >
      <TextInput
        ref={ref}
        {...commonProps}
        placeholderTextColor={isField ? tokens.color.textMuted : tokens.color.labelCaption}
        style={[
          isField ? styles.fieldInputText : styles.gateInputText,
          { color: tokens.color.text },
        ]}
      />
      {hasTrailing ? <View style={styles.inputTrailingSlot}>{props.trailing}</View> : null}
    </View>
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
  const iconToggle = isLinkToggle ? null : (
    <Pressable
      testID={props.toggleTestID}
      accessibilityRole="button"
      accessibilityLabel={props.visible ? props.hideLabel : props.showLabel}
      accessibilityState={{ disabled: props.editable === false }}
      aria-pressed={props.visible}
      disabled={props.editable === false}
      onPress={props.onToggleVisible}
      hitSlop={4}
      style={styles.passwordToggle}
    >
      {props.visible ? <IconEyeOutline16 color={tokens.color.textSecondary} /> : <IconEyeOffOutline16 color={tokens.color.textSecondary} />}
    </Pressable>
  )

  const fieldBody = isLinkToggle ? (
    <View style={styles.legacyPasswordRow}>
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
        variant="field"
        invalid={invalid}
        containerStyle={styles.inputFill}
      />
      <AuthGateLink
        testID={props.toggleTestID}
        label={props.visible ? props.hideLabel : props.showLabel}
        onPress={props.onToggleVisible}
        disabled={props.editable === false}
        tone="brand"
      />
    </View>
  ) : (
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
      variant="gate"
      trailing={iconToggle}
    />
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
  const isDark = tokens.scheme === 'dark'
  const sheen = useGlassControlSheen(isDark, 'clear')
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.codeButton,
        {
          overflow: 'hidden',
          backgroundColor: pressed && !props.disabled
            ? (isDark ? 'rgba(255, 255, 255, 0.15)' : 'rgba(0, 0, 0, 0.095)')
            : (isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(255, 255, 255, 0.92)'),
          opacity: props.disabled ? 0.55 : 1,
        },
        liquidGlassRimStyle(isDark, 'control'),
      ]}
    >
      {sheen}
      <Text
        numberOfLines={1}
        style={[
          styles.codeButtonText,
          { color: props.disabled ? tokens.color.labelCaption : tokens.color.text },
        ]}
      >
        {props.label}
      </Text>
    </Pressable>
  )
}

/**
 * 验证码自适应同行容器：自动将尾部按钮（如 `AuthGateSendCodeButton`）注入首个输入框的 `trailing` Flex 槽位，
 * 彻底淘汰固定 `width: 96` / `paddingRight: 108` 的绝对定位覆盖写法，兼容中英文倒计时与大字号缩放。
 */
function LiquidGlassAuthGateCodeRow(props: { readonly children: ReactNode }): ReactNode {
  const items = Children.toArray(props.children)
  if (items.length >= 2 && isValidElement<AuthGateInputProps>(items[0])) {
    const first = items[0] as ReactElement<AuthGateInputProps>
    const trailingNodes = items.slice(1)
    return (
      <View style={styles.codeRow}>
        {cloneElement(first, {
          fillWidth: true,
          paddingRight: undefined,
          trailing: trailingNodes.length === 1 ? trailingNodes[0] : <>{trailingNodes}</>,
        })}
      </View>
    )
  }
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
  const sheen = useGlassControlSheen(isDark, 'tinted')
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
          overflow: 'hidden',
          backgroundColor: pressed && !props.disabled
            ? (isDark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(0, 0, 0, 0.132)')
            : (isDark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(0, 0, 0, 0.088)'),
          opacity: props.disabled ? 0.46 : 1,
          transform: [{ scale: pressed && !props.disabled ? 0.985 : 1 }],
        },
        liquidGlassRimStyle(isDark, 'active'),
      ]}
    >
      {sheen}
      <Text numberOfLines={1} style={[styles.submitText, { color: tokens.color.text }]}>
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
        : tokens.color.text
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
          <Text style={[tokens.type.caption, { color: tokens.color.text }]}>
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
 * 登录与注册共用自适应表单主体：
 * 仅在「登录 ↔ 注册」切换的短暂弹簧过渡期平滑插值高度，静止态完全释放为自适应自然高度与无裁剪边界，
 * 彻底防止动态校验提示、字号缩放或聚焦描边被固定像素高度裁切遮盖。
 */
function LiquidGlassSharedAuthCard(props: SharedAuthCardProps): ReactNode {
  const reducedMotion = useReducedMotion() === true
  const tokens = useTokens()
  const verifyRef = useRef<AuthInputRef>(null)
  const passwordRef = useRef<AuthInputRef>(null)
  const confirmRef = useRef<AuthInputRef>(null)
  const invitationRef = useRef<AuthInputRef>(null)

  const [isMorphing, setIsMorphing] = useState(false)
  const measuredHeightRef = useRef(0)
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
      setIsMorphing(false)
      stageSlideX.value = 0
      stageOpacity.value = 1
      return
    }
    if (measuredHeightRef.current > 0) {
      stageHeight.value = measuredHeightRef.current
      setIsMorphing(true)
    }
    stageSlideX.value = dir * 18
    stageOpacity.value = 0.52
    stageSlideX.value = withSpring(0, FORM_MORPH_SPRING)
    stageOpacity.value = withTiming(1, { duration: 190 })
    const timer = setTimeout(() => {
      setIsMorphing(false)
    }, FORM_MORPH_SETTLE_MS)
    return () => clearTimeout(timer)
  }, [props.mode, reducedMotion, stageHeight, stageOpacity, stageSlideX])

  const handleStageLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const nextH = Math.ceil(event.nativeEvent.layout.height)
      if (nextH <= 0) {
        return
      }
      measuredHeightRef.current = nextH
      if (!isMorphing || reducedMotion) {
        stageHeight.value = nextH
        return
      }
      stageHeight.value = withSpring(nextH, FORM_MORPH_SPRING)
    },
    [isMorphing, reducedMotion, stageHeight],
  )

  const stageClipStyle = useAnimatedStyle(() => {
    'worklet'
    if (!isMorphing || reducedMotion || stageHeight.value <= 0) {
      return {}
    }
    return {
      height: stageHeight.value,
      overflow: 'hidden' as const,
    }
  }, [isMorphing, reducedMotion, stageHeight])

  const stageMotionStyle = useAnimatedStyle(() => {
    'worklet'
    return {
      opacity: stageOpacity.value,
      transform: [{ translateX: stageSlideX.value }],
    }
  }, [stageOpacity, stageSlideX])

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
                { backgroundColor: tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.22)' : 'rgba(0, 0, 0, 0.18)' },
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
  card: { flexDirection: 'column', width: '100%', borderRadius: GATE.cardRadius, gap: 14 },
  formStageClip: { width: '100%' },
  formStageInner: { flexDirection: 'column', width: '100%', flexShrink: 0, gap: GATE.cardGap },
  field: { flexDirection: 'column', gap: 6, minWidth: 0 },
  inputBox: {
    flexDirection: 'row',
    alignItems: 'center',
    width: '100%',
    minWidth: 0,
    gap: 8,
  },
  gateInputText: {
    flex: 1,
    minWidth: 0,
    paddingVertical: 11,
    paddingHorizontal: 0,
    fontSize: 15,
    lineHeight: 22,
    outlineWidth: 0,
    outlineStyle: 'none' as 'solid',
  },
  fieldInputText: {
    flex: 1,
    minWidth: 0,
    paddingVertical: 11,
    paddingHorizontal: 0,
    fontSize: metrics.type.ui.fontSize,
    lineHeight: 20,
    outlineWidth: 0,
    outlineStyle: 'none' as 'solid',
  },
  inputTrailingSlot: {
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  inputFill: { flex: 1, minWidth: 0 },
  legacyPasswordRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  passwordToggle: {
    minWidth: GATE.eyeTouchMin,
    minHeight: GATE.eyeTouchMin,
    paddingHorizontal: 8,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  codeRow: { flexDirection: 'row', alignItems: 'center', width: '100%', minWidth: 0 },
  codeButton: {
    minHeight: GATE.codeButtonMinHeight,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  codeButtonText: { fontSize: 13, lineHeight: 18, fontWeight: '500' },
  submit: {
    minHeight: GATE.submitHeight,
    paddingHorizontal: 16,
    paddingVertical: 11,
    borderRadius: GATE.submitRadius,
    alignItems: 'center',
    justifyContent: 'center',
  },
  submitText: { fontSize: 15, lineHeight: 22, fontWeight: '600' },
  secondaryActionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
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
