import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentRef, type ReactNode } from 'react'
import { Animated, Easing, Modal, Pressable, ScrollView, StyleSheet, Text, View, type LayoutChangeEvent, type ViewStyle } from 'react-native'
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler'
import Reanimated, {
  cancelAnimation,
  Easing as ReanimatedEasing,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated'

import {
  GlassSurface,
  IconButton,
  elevationStyle,
  useGlassControlSheen,
  useGlassModalBackdropEffect,
  useTokens,
  useUiTheme,
} from '@jingluo/ui-native'
import { IconCloseOutline16, IconDataOutline16 } from '@jingluo/ui-native/icons'

import { usesWebChatRenderer } from './chatPlatformAdapter.js'
import { MESSAGE_TOKEN_USAGE_GRABBER_ID, messageTokenUsageTestIds } from '@jingluo/ui-native/testIDs'
import { attachUsagePanelDrag } from './chatWebHostAdapter.js'
import type { MessageTokenUsageLabels, MessageTokenUsageView, MessageStatus } from './chatViewModel.js'

import { formatSignificantDecimal } from '@jingluo/contracts/consumeEndpoints'
import { formatUsageAmount, type RecordedUsage, type RecordedUsageLookup, type UsageCurrency } from '../../shell/adapters/recordedUsage.js'

export interface MessageTokenUsageEntryProps {
  readonly readRecordedUsage?: RecordedUsageLookup | undefined
  readonly messageId: string
  readonly status: MessageStatus
  readonly usage?: MessageTokenUsageView | null
  readonly managedBillingChannel?: boolean
  readonly onTelemetry?: (event: string, detail: Readonly<Record<string, unknown>>) => void
  readonly labels: MessageTokenUsageLabels

  readonly pricing?: {
    readonly inputPricePerMillion: number
    readonly outputPricePerMillion: number
    readonly tierLabel: string
    readonly currency?: UsageCurrency
    readonly cacheReadPricePerMillion?: number
    readonly cacheWritePricePerMillion?: number
    readonly contextPercent?: number
    readonly free?: boolean

    readonly previewNote?: string
  }
}

export interface MessageTokenUsageSheetController {
  readonly open: (target: MessageTokenUsageEntryProps) => void
  readonly close: () => void
  readonly getActive: () => MessageTokenUsageEntryProps | null
  readonly subscribe: (listener: () => void) => () => void
}

export const createMessageTokenUsageSheetController = (): MessageTokenUsageSheetController => {
  let active: MessageTokenUsageEntryProps | null = null
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const listener of Array.from(listeners)) listener()
  }
  return {
    open(target) {
      active = target
      notify()
    },
    close() {
      if (active === null) return
      active = null
      notify()
    },
    getActive: () => active,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

const copyOf = (labels: MessageTokenUsageLabels) => ({
  title: labels.tokenUsage ?? 'Actual usage',
  unavailable: labels.tokenUsageUnavailable ?? 'Usage unavailable',
  pending: labels.tokenUsagePending ?? 'Available when generation finishes',
  input: labels.tokenUsageInput ?? 'Input',
  output: labels.tokenUsageOutput ?? 'Output',
  total: labels.tokenUsageTotal ?? 'Total',
  cacheRead: labels.tokenUsageCacheRead ?? 'Cache read',
  close: labels.tokenUsageClose ?? '关闭',
})

const amount = (value: number): string => formatSignificantDecimal(value) ?? '0'

const formatFallbackCost = (value: number, currency?: UsageCurrency): string =>
  currency === undefined ? `${amount(value)} 元` : formatUsageAmount(value, currency)

const formatFallbackUnitPrice = (price: number, currency?: UsageCurrency): string =>
  currency === undefined
    ? `${formatUnitPrice(price)} 元 / 百万 tokens`
    : `${formatUsageAmount(formatUnitPrice(price), currency)} / 百万 tokens`

const formatUnitPrice = (value: string | number): string =>
  formatSignificantDecimal(value, { maxFractionForGteOne: 2, significantDigits: 3 }) ?? String(value)

const PanelText = ({
  children,
  muted = false,
  strong = false,
  title = false,
  total = false,
  numeric = false,
  noWrap = false,
  primaryColor = '#f4f4f5',
  mutedColor = '#b8b8bd',
  testID,
}: {
  readonly children: ReactNode
  readonly muted?: boolean
  readonly strong?: boolean
  readonly title?: boolean
  readonly total?: boolean
  readonly numeric?: boolean
  readonly noWrap?: boolean
  readonly primaryColor?: string
  readonly mutedColor?: string
  readonly testID?: string
}) => (
  <Text
    testID={testID}
    numberOfLines={numeric || total || noWrap ? 1 : undefined}
    adjustsFontSizeToFit={numeric || total}
    minimumFontScale={numeric || total ? 0.78 : undefined}
    ellipsizeMode={numeric ? 'tail' : undefined}
    style={{
      color: muted ? mutedColor : primaryColor,
      fontSize: total ? 26 : title ? 19 : 17,
      fontWeight: total ? '700' : title || strong ? '600' : '400',
      fontVariant: numeric || total ? ['tabular-nums'] : undefined,
      textAlign: numeric ? 'right' : undefined,
      flexShrink: noWrap ? 0 : numeric ? 1 : 0,
    }}
  >
    {children}
  </Text>
)

const reportedUsageMissingByHandler = new WeakMap<
  (event: string, detail: Readonly<Record<string, unknown>>) => void,
  Set<string>
>()

const emitUsageMissingOnce = (
  props: Pick<MessageTokenUsageEntryProps, 'messageId' | 'status' | 'usage' | 'managedBillingChannel' | 'onTelemetry'>,
  trigger: 'settled' | 'panel_open',
  localReportedIds: Set<string>,
): void => {
  const usage = props.usage ?? null
  if (props.status !== 'done' || props.managedBillingChannel !== true || usage !== null) return
  if (props.onTelemetry === undefined) {
    localReportedIds.add(props.messageId)
    return
  }
  let seen = reportedUsageMissingByHandler.get(props.onTelemetry)
  if (seen === undefined) {
    seen = new Set<string>()
    reportedUsageMissingByHandler.set(props.onTelemetry, seen)
  }
  if (seen.has(props.messageId)) return
  seen.add(props.messageId)
  try {
    props.onTelemetry('billing.client.usage_missing', {
      messageId: props.messageId,
      status: props.status,
      managedChannel: true,
      trigger,
    })
  } catch {
    // Telemetry failures must never disrupt rendering the usage sheet.
  }
}

const panelInset = 8
const gestureSlop = 6
const flingSpeed = 0.65

/**
 * 行内轻量触发按钮：每条助手消息只渲染一颗 IconButton 与终态缺用量遥测检查，
 * 不在列表行内挂载隐藏 Modal、Animated.Value 或双 PanResponder（P0-1）。
 */
export function MessageTokenUsageTrigger(
  props: MessageTokenUsageEntryProps & { readonly onOpenSheet: (target: MessageTokenUsageEntryProps) => void },
) {
  const { messageId, status, managedBillingChannel, onTelemetry, onOpenSheet } = props
  const usage = props.usage ?? null
  const localReportedIds = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (status === 'done' && managedBillingChannel === true && usage === null) {
      emitUsageMissingOnce(
        { messageId, status, usage, managedBillingChannel, onTelemetry },
        'settled',
        localReportedIds.current,
      )
    }
  }, [managedBillingChannel, messageId, onTelemetry, status, usage])
  const tokens = useTokens()
  const copy = copyOf(props.labels)
  const testIds = messageTokenUsageTestIds(props.messageId)

  return (
    <IconButton
      size="xs"
      accessibilityLabel={copy.title}
      onPress={() => onOpenSheet(props)}
      testID={testIds.button}
    >
      <IconDataOutline16 size={16} color={tokens.color.textMuted} />
    </IconButton>
  )
}

/**
 * 工作台级单例 Token 用量浮层宿主：整个聊天页仅挂载 1 个实例，未打开时零 Modal / PanResponder 开销。
 */
export function MessageTokenUsageSheetHost({ controller }: { readonly controller: MessageTokenUsageSheetController }) {
  const active = useSyncExternalStore(controller.subscribe, controller.getActive, controller.getActive)
  if (active === null) return null
  return <MessageTokenUsageSheetModal target={active} onClose={controller.close} />
}

function MessageTokenUsageSheetModal({
  target,
  onClose,
}: {
  readonly target: MessageTokenUsageEntryProps
  readonly onClose: () => void
}) {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const closeOrbSheen = useGlassControlSheen(isDark, 'clear')
  useGlassModalBackdropEffect(isLiquidGlass)

  const primaryTextColor = isLiquidGlass ? tokens.color.text : '#f4f4f5'
  const mutedTextColor = isLiquidGlass ? tokens.color.textSecondary : '#b8b8bd'

  const { messageId, readRecordedUsage, status, managedBillingChannel, onTelemetry } = target
  const usage = target.usage ?? null
  const [recorded, setRecorded] = useState<RecordedUsage | null>(null)
  const [lookupPending, setLookupPending] = useState(false)
  const localReportedIds = useRef<Set<string>>(new Set())
  const translateY = useRef(new Animated.Value(0)).current
  const dragY = useSharedValue(0)
  const panelH = useSharedValue(0)
  const scrollTop = useSharedValue(0)
  const isClosing = useSharedValue(false)
  const pullBaseline = useSharedValue(-1)
  const web = usesWebChatRenderer()
  const panelHeight = useRef(0)
  const scrollOffset = useRef(0)
  const closing = useRef(false)

  useEffect(() => {
    closing.current = false
    scrollOffset.current = 0
    translateY.setValue(0)
    cancelAnimation(dragY)
    dragY.value = 0
    panelH.value = 0
    scrollTop.value = 0
    isClosing.value = false
    pullBaseline.value = -1
  }, [dragY, isClosing, messageId, panelH, pullBaseline, scrollTop, translateY])

  useEffect(() => {
    setRecorded(null)
    const lookup = readRecordedUsage?.(messageId)
    setLookupPending(lookup !== undefined)
    if (!lookup) {
      if (status === 'done' && managedBillingChannel === true && usage === null) {
        emitUsageMissingOnce(
          { messageId, status, usage, managedBillingChannel, onTelemetry },
          'panel_open',
          localReportedIds.current,
        )
      }
      return
    }
    let alive = true
    void lookup.then((result) => {
      if (!alive) return
      setRecorded(result)
      if (result === null && status === 'done' && managedBillingChannel === true && usage === null) {
        emitUsageMissingOnce(
          { messageId, status, usage, managedBillingChannel, onTelemetry },
          'panel_open',
          localReportedIds.current,
        )
      }
    }).finally(() => {
      if (alive) setLookupPending(false)
    })
    return () => { alive = false }
  }, [managedBillingChannel, messageId, onTelemetry, readRecordedUsage, status, usage])

  const movePanel = useCallback((dy: number) => {
    translateY.setValue(dy >= 0 ? dy : Math.max(-12, dy * 0.18))
  }, [translateY])
  const startDrag = useCallback(() => {
    if (closing.current) return false
    translateY.stopAnimation()
    return true
  }, [translateY])
  const close = useCallback(() => {
    if (closing.current) return
    closing.current = true
    isClosing.value = true
    translateY.stopAnimation()
    cancelAnimation(dragY)
    onClose()
  }, [dragY, isClosing, onClose, translateY])
  const closeFromWorklet = useCallback(() => {
    if (closing.current) return
    closing.current = true
    onClose()
  }, [onClose])
  const finishDrag = useCallback((dy: number | null, velocity = 0) => {
    if (closing.current) return
    const distance = panelHeight.current + panelInset + 32
    const dismiss = dy !== null && dy > 0 && (
      dy >= Math.max(gestureSlop, panelHeight.current * 0.25) || (dy >= 12 && velocity >= flingSpeed)
    )
    if (dismiss) {
      closing.current = true
      movePanel(dy)
      const remaining = Math.max(1, distance - dy)
      const speed = Math.max(velocity, 0.65)
      const duration = Math.min(280, Math.max(90, remaining / speed))
      const easing = Easing.bezier(0.3, Math.min(0.85, 0.3 * speed * duration / remaining), 0.75, 1)
      Animated.timing(translateY, { toValue: Math.max(distance, dy), duration, easing, useNativeDriver: !web }).start(({ finished }) => {
        if (finished) onClose()
      })
    } else {
      Animated.spring(translateY, { toValue: 0, speed: 22, bounciness: 0, useNativeDriver: !web }).start()
    }
  }, [movePanel, onClose, translateY, web])
  const attachWebDrag = useCallback((node: ComponentRef<typeof View> | null) =>
    attachUsagePanelDrag(node, MESSAGE_TOKEN_USAGE_GRABBER_ID, {
      isContentAtTop: () => scrollOffset.current <= 1,
      onStart: startDrag,
      onMove: movePanel,
      onEnd: finishDrag,
    }), [finishDrag, movePanel, startDrag])
  const { handleGesture, contentGesture } = useMemo(() => {
    const snapSpring = { damping: 24, stiffness: 320, mass: 0.75 }
    const clampPull = (dy: number): number => {
      'worklet'
      return dy >= 0 ? dy : Math.max(-12, dy * 0.18)
    }
    const settleDrag = (dy: number, vyPxPerSec: number): void => {
      'worklet'
      const height = panelH.value
      const dismiss = dy > 0 && (
        dy >= Math.max(gestureSlop, height * 0.25) || (dy >= 12 && vyPxPerSec >= flingSpeed * 1000)
      )
      if (dismiss) {
        isClosing.value = true
        const distance = height + panelInset + 32
        const remaining = Math.max(1, distance - dy)
        const speedPx = Math.max(vyPxPerSec, flingSpeed * 1000)
        const duration = Math.min(280, Math.max(90, Math.round((remaining / speedPx) * 1000)))
        dragY.value = withTiming(
          Math.max(distance, dy),
          { duration, easing: ReanimatedEasing.bezier(0.3, Math.min(0.85, 0.3 * speedPx * (duration / 1000) / remaining), 0.75, 1) },
          (finished?: boolean) => {
            if (finished) runOnJS(closeFromWorklet)()
          },
        )
      } else {
        dragY.value = withSpring(0, snapSpring)
      }
    }
    const handlePan = Gesture.Pan()
      .minDistance(gestureSlop)
      .failOffsetX([-24, 24])
      .onBegin(() => {
        'worklet'
        if (isClosing.value) return
        cancelAnimation(dragY)
      })
      .onUpdate((event) => {
        'worklet'
        if (isClosing.value) return
        dragY.value = clampPull(event.translationY)
      })
      .onEnd((event) => {
        'worklet'
        if (isClosing.value) return
        settleDrag(dragY.value, event.velocityY)
      })
      .onFinalize((_event, success) => {
        'worklet'
        if (!success && !isClosing.value && dragY.value !== 0) {
          dragY.value = withSpring(0, snapSpring)
        }
      })
    const handleTap = Gesture.Tap()
      .maxDistance(gestureSlop)
      .onEnd((_event, ok) => {
        'worklet'
        if (ok && !isClosing.value) {
          runOnJS(close)()
        }
      })
    const nativeScroll = Gesture.Native()
    const contentPan = Gesture.Pan()
      .activeOffsetY(gestureSlop)
      .failOffsetY(-gestureSlop)
      .failOffsetX([-24, 24])
      .onBegin(() => {
        'worklet'
        pullBaseline.value = -1
        if (!isClosing.value && scrollTop.value <= 1) {
          cancelAnimation(dragY)
        }
      })
      .onUpdate((event) => {
        'worklet'
        if (isClosing.value) return
        if (pullBaseline.value < 0) {
          if (scrollTop.value > 1 || event.translationY <= 0) return
          pullBaseline.value = event.translationY
        }
        const pullDy = event.translationY - pullBaseline.value
        if (pullDy <= 0) {
          if (dragY.value !== 0) dragY.value = 0
          return
        }
        dragY.value = pullDy
      })
      .onEnd((event) => {
        'worklet'
        if (isClosing.value) {
          pullBaseline.value = -1
          return
        }
        if (pullBaseline.value >= 0 && dragY.value > 0) {
          settleDrag(dragY.value, event.velocityY)
        }
        pullBaseline.value = -1
      })
      .onFinalize((_event, success) => {
        'worklet'
        pullBaseline.value = -1
        if (!success && !isClosing.value && dragY.value !== 0) {
          dragY.value = withSpring(0, snapSpring)
        }
      })
    return {
      handleGesture: Gesture.Race(handlePan, handleTap),
      contentGesture: Gesture.Simultaneous(contentPan, nativeScroll),
    }
  }, [close, closeFromWorklet, dragY, isClosing, panelH, pullBaseline, scrollTop])
  const nativePanelAnimStyle = useAnimatedStyle(() => {
    'worklet'
    return {
      transform: [{ translateY: dragY.value }],
    }
  }, [dragY])

  const copy = copyOf(target.labels)
  const pending = target.status === 'pending' || target.status === 'streaming'
  const fallbackCurrency = target.pricing?.currency
  const hasExplicitCacheRates =
    target.pricing?.cacheReadPricePerMillion !== undefined ||
    target.pricing?.cacheWritePricePerMillion !== undefined
  const input = usage === null
    ? 0
    : hasExplicitCacheRates
      ? usage.inputTokens
      : usage.inputTokens + usage.cacheCreationInputTokens + usage.cacheReadInputTokens
  const inputCost = usage === null || target.pricing === undefined ? null : input * target.pricing.inputPricePerMillion / 1_000_000
  const outputCost = usage === null || target.pricing === undefined ? null : usage.outputTokens * target.pricing.outputPricePerMillion / 1_000_000
  const cacheReadCost =
    usage === null || target.pricing === undefined || !hasExplicitCacheRates
      ? null
      : usage.cacheReadInputTokens * (target.pricing.cacheReadPricePerMillion ?? target.pricing.inputPricePerMillion) / 1_000_000
  const cacheWriteCost =
    usage === null || target.pricing === undefined || !hasExplicitCacheRates
      ? null
      : usage.cacheCreationInputTokens * (target.pricing.cacheWritePricePerMillion ?? target.pricing.inputPricePerMillion) / 1_000_000
  const totalCost =
    inputCost === null || outputCost === null
      ? null
      : inputCost + outputCost + (cacheReadCost ?? 0) + (cacheWriteCost ?? 0)
  const gatewayCurrency = recorded?.currency ?? 'CNY'
  const catalogRates = recorded?.catalogEstimate ? recorded.rates : undefined
  const catalogRows = usage === null ? [] : [usage.inputTokens, usage.outputTokens, usage.cacheReadInputTokens, usage.cacheCreationInputTokens]
    .map((tokenCount, index) => {
      const rate = catalogRates?.[index]
      return { tokens: tokenCount, rate, cost: rate == null ? null : tokenCount * Number(rate) / 1_000_000 }
    })
  const catalogTotal = catalogRows.length > 0 && catalogRows.every(({ tokens: rowTokens, cost }) => rowTokens === 0 || cost !== null)
    ? catalogRows.reduce((total, { cost }) => total + (cost ?? 0), 0)
    : null
  const testIds = messageTokenUsageTestIds(target.messageId)

  const summaryDividerStyle: ViewStyle = isLiquidGlass
    ? { borderColor: isDark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.055)' }
    : { borderColor: '#45454a' }

  const detailsCardStyle: ViewStyle = isLiquidGlass
    ? {
        backgroundColor: isDark ? 'rgba(255, 255, 255, 0.055)' : '#ffffff',
        borderWidth: 0,
      }
    : { backgroundColor: '#262626' }

  const detailRow = (label: string, value: string, testId?: string) => (
    <View style={styles.row} key={label}>
      <PanelText muted noWrap primaryColor={primaryTextColor} mutedColor={mutedTextColor}>{label}</PanelText>
      <PanelText numeric testID={testId} primaryColor={primaryTextColor} mutedColor={mutedTextColor}>{value}</PanelText>
    </View>
  )

  const tokenBlock = (title: string, count: number | string | null, price: string | null, cost: string | null, ids?: typeof testIds.input, billing?: string | null) => (
    <View key={title} style={[styles.group, title !== '输入' ? [styles.summary, summaryDividerStyle] : null]}>
      <PanelText strong primaryColor={primaryTextColor} mutedColor={mutedTextColor}>{title}</PanelText>
      <View style={styles.groupRows}>
        {detailRow('单价', price ?? '未提供', ids?.price)}
        {detailRow('用量', count === null ? '—' : `${count} tokens`, ids?.tokens)}
        {billing != null ? detailRow('计费 Token', billing) : null}
        {detailRow('金额', cost ?? '—', ids?.cost)}
      </View>
    </View>
  )

  const detailLabels = ['输入', '输出', copy.cacheRead]
  const contextPercent = target.pricing?.contextPercent

  const grabberColor = isLiquidGlass
    ? (isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.10)')
    : '#66666b'

  const panelStyle = [
    styles.panel,
    isLiquidGlass
      ? {
          backgroundColor: 'transparent',
          borderWidth: 0,
          ...elevationStyle({
            color: isDark ? '#000000' : '#0f172a',
            offsetHeight: -10,
            radius: 30,
            opacity: isDark ? 0.42 : 0.13,
            elevation: 0,
          }),
        }
      : styles.panelClassic,
  ]

  const scrollNode = (
    <ScrollView
      style={styles.scroll}
      onScroll={(event) => {
        const offsetY = event.nativeEvent.contentOffset.y
        scrollOffset.current = offsetY
        scrollTop.value = offsetY
      }}
      scrollEventThrottle={16}
      contentContainerStyle={styles.content}
      bounces={false}
      overScrollMode="never"
      nestedScrollEnabled
    >
      <View style={styles.header}>
        <View style={styles.titleLine}>
          <IconDataOutline16 size={16} color={primaryTextColor} />
          <PanelText title primaryColor={primaryTextColor} mutedColor={mutedTextColor}>本轮消耗额度</PanelText>
          {target.pricing?.free === true ? (
            <View
              style={[
                styles.badge,
                isLiquidGlass
                  ? {
                      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(15, 23, 42, 0.06)',
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: isDark ? 'rgba(255, 255, 255, 0.18)' : 'rgba(0, 0, 0, 0.10)',
                    }
                  : { backgroundColor: '#36363a' },
              ]}
            >
              <PanelText muted primaryColor={primaryTextColor} mutedColor={mutedTextColor}>免费</PanelText>
            </View>
          ) : null}
        </View>
        <PanelText total testID={testIds.cost} primaryColor={primaryTextColor} mutedColor={mutedTextColor}>
          {catalogRates ? (catalogTotal === null ? '—' : formatUsageAmount(catalogTotal, gatewayCurrency)) : recorded?.totalCost != null ? formatUsageAmount(recorded.totalCost, gatewayCurrency) : recorded || lookupPending || totalCost === null ? '—' : formatFallbackCost(totalCost, fallbackCurrency)}
        </PanelText>
        <PanelText muted primaryColor={primaryTextColor} mutedColor={mutedTextColor}>{catalogRates ? '按模型目录基础费率估算' : recorded ? '网关记录总额' : lookupPending ? '正在查询网关记录' : target.pricing === undefined ? '费率信息未提供' : `按「${target.pricing.tierLabel}」价格估算`}</PanelText>
        {!lookupPending && recorded?.actualCost == null ? <PanelText muted primaryColor={primaryTextColor} mutedColor={mutedTextColor}>实际费用暂未取得</PanelText> : null}
        {target.pricing?.previewNote && !pending ? <PanelText muted primaryColor={primaryTextColor} mutedColor={mutedTextColor}>{target.pricing.previewNote}</PanelText> : null}
      </View>
      {catalogRates ? (
        <View style={[styles.details, detailsCardStyle]}>
          {detailLabels.map((label, index) => {
            const rate = catalogRates[index]
            const row = catalogRows[index]
            if (index > 1 && !row?.tokens) return null
            return tokenBlock(label, row?.tokens ?? null, rate == null ? null : `${formatUsageAmount(formatUnitPrice(rate), gatewayCurrency)} / 百万 tokens`, row?.cost == null ? null : formatUsageAmount(row.cost, gatewayCurrency))
          })}
        </View>
      ) : recorded ? (
        <View style={[styles.details, detailsCardStyle]}>
          {detailLabels.map((label, index) => {
            const count = recorded.tokens[index]
            const cost = recorded.costs[index]
            const billing = recorded.billingTokens[index]
            const rate = recorded.rates[index]
            if (index > 1 && !count && !billing && (cost == null || Number(cost) === 0)) return null
            return tokenBlock(label, count, rate == null ? null : `${formatUsageAmount(formatUnitPrice(rate), gatewayCurrency)} / 百万 tokens`, cost == null ? null : formatUsageAmount(cost, gatewayCurrency), undefined, billing)
          })}
          {recorded.tokenCost !== null || recorded.actualCost !== null ? (
            <View style={[styles.summary, summaryDividerStyle]}>
              {recorded.tokenCost !== null ? detailRow('Token 费用合计', formatUsageAmount(recorded.tokenCost, gatewayCurrency)) : null}
              {recorded.actualCost !== null ? detailRow('实际费用', formatUsageAmount(recorded.actualCost, gatewayCurrency)) : null}
            </View>
          ) : null}
        </View>
      ) : pending || usage === null ? (
        <View style={[styles.details, detailsCardStyle]}>
          <PanelText muted primaryColor={primaryTextColor} mutedColor={mutedTextColor}>{pending ? copy.pending : copy.unavailable}</PanelText>
        </View>
      ) : (
        <View style={[styles.details, detailsCardStyle]}>
          {tokenBlock('输入', input, target.pricing ? formatFallbackUnitPrice(target.pricing.inputPricePerMillion, fallbackCurrency) : null, inputCost === null ? null : formatFallbackCost(inputCost, fallbackCurrency), testIds.input)}
          {tokenBlock('输出', usage.outputTokens, target.pricing ? formatFallbackUnitPrice(target.pricing.outputPricePerMillion, fallbackCurrency) : null, outputCost === null ? null : formatFallbackCost(outputCost, fallbackCurrency), testIds.output)}
          {usage.cacheReadInputTokens > 0
            ? hasExplicitCacheRates && target.pricing
              ? tokenBlock(copy.cacheRead, usage.cacheReadInputTokens, formatFallbackUnitPrice(target.pricing.cacheReadPricePerMillion ?? target.pricing.inputPricePerMillion, fallbackCurrency), cacheReadCost === null ? null : formatFallbackCost(cacheReadCost, fallbackCurrency))
              : detailRow(copy.cacheRead, `${usage.cacheReadInputTokens} tokens`)
            : null}
          {hasExplicitCacheRates && usage.cacheCreationInputTokens > 0 && target.pricing
            ? tokenBlock('缓存写入', usage.cacheCreationInputTokens, formatFallbackUnitPrice(target.pricing.cacheWritePricePerMillion ?? target.pricing.inputPricePerMillion, fallbackCurrency), cacheWriteCost === null ? null : formatFallbackCost(cacheWriteCost, fallbackCurrency))
            : null}
          {target.pricing === undefined ? <PanelText muted primaryColor={primaryTextColor} mutedColor={mutedTextColor}>费率信息未提供，无法估算金额</PanelText> : null}
        </View>
      )}
      {typeof contextPercent === 'number' && Number.isFinite(contextPercent) ? (
        <View style={styles.context}>
          <View
            style={[
              styles.contextRing,
              {
                borderColor: isLiquidGlass
                  ? (isDark ? 'rgba(255, 255, 255, 0.36)' : 'rgba(0, 0, 0, 0.28)')
                  : '#49494e',
              },
            ]}
          />
          <PanelText muted primaryColor={primaryTextColor} mutedColor={mutedTextColor}>上下文已占用 {contextPercent}%</PanelText>
        </View>
      ) : null}
    </ScrollView>
  )

  const panelInner = (
    <>
      {isLiquidGlass ? (
        <GlassSurface
          variant="dialog"
          material="regular"
          surfaceScope="modal-window"
          radius={36}
          fallbackBackgroundColor={isDark ? 'rgba(30, 30, 30, 0.92)' : 'rgba(248, 248, 248, 0.92)'}
          borderColor={isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(255, 255, 255, 0.88)'}
          style={StyleSheet.absoluteFill}
          pointerEvents="none"
        />
      ) : null}
      {isLiquidGlass ? (
        <Pressable
          testID={testIds.close}
          accessibilityRole="button"
          accessibilityLabel={copy.close}
          hitSlop={8}
          onPress={close}
          style={({ pressed }) => ({
            position: 'absolute',
            top: 14,
            right: 14,
            zIndex: 4,
            width: 34,
            height: 34,
            borderRadius: 17,
            overflow: 'hidden',
            alignItems: 'center',
            justifyContent: 'center',
            borderWidth: isDark ? 1 : StyleSheet.hairlineWidth,
            borderColor: isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.04)',
            backgroundColor: pressed
              ? (isDark ? 'rgba(54, 54, 56, 0.96)' : 'rgba(238, 238, 240, 0.96)')
              : (isDark ? 'rgba(38, 38, 38, 0.94)' : 'rgba(255, 255, 255, 0.96)'),
            transform: [{ scale: pressed ? 0.95 : 1 }],
          })}
        >
          {closeOrbSheen}
          <IconCloseOutline16 size={15} color={primaryTextColor} />
        </Pressable>
      ) : null}
      {web ? (
        <View testID={MESSAGE_TOKEN_USAGE_GRABBER_ID}>
          <Pressable accessibilityRole="button" accessibilityLabel={copy.close} onPress={close} style={[styles.grabberTarget, webGrabber as unknown as ViewStyle]}>
            <View style={[styles.grabber, { backgroundColor: grabberColor }]} />
          </Pressable>
        </View>
      ) : (
        <GestureDetector gesture={handleGesture}>
          <View
            accessible
            accessibilityRole="button"
            accessibilityLabel={copy.close}
            accessibilityActions={[{ name: 'activate' }]}
            onAccessibilityAction={({ nativeEvent }) => {
              if (nativeEvent.actionName === 'activate') close()
            }}
            testID={MESSAGE_TOKEN_USAGE_GRABBER_ID}
            style={styles.grabberTarget}
          >
            <View pointerEvents="none" style={[styles.grabber, { backgroundColor: grabberColor }]} />
          </View>
        </GestureDetector>
      )}
      {web ? (
        <View style={styles.scroll}>{scrollNode}</View>
      ) : (
        <GestureDetector gesture={contentGesture}>{scrollNode}</GestureDetector>
      )}
    </>
  )

  return (
    <Modal transparent visible animationType="slide" onRequestClose={close}>
      <GestureHandlerRootView style={styles.gestureRoot}>
        <View style={styles.overlay}>
          <Pressable
            style={[
              styles.backdrop,
              isLiquidGlass
                ? { backgroundColor: isDark ? 'rgba(0, 0, 0, 0.44)' : 'rgba(0, 0, 0, 0.16)' }
                : null,
            ]}
            accessible={false}
            onPress={close}
            testID={testIds.backdrop}
          />
          {web ? (
            <Animated.View
              ref={attachWebDrag}
              onLayout={({ nativeEvent: { layout } }: LayoutChangeEvent) => {
                panelHeight.current = layout.height
                panelH.value = layout.height
              }}
              style={[...panelStyle, { transform: [{ translateY }] }]}
              accessibilityLabel={copy.title}
              accessibilityViewIsModal
              onAccessibilityEscape={close}
              testID={testIds.panel}
            >
              {panelInner}
            </Animated.View>
          ) : (
            <Reanimated.View
              onLayout={({ nativeEvent: { layout } }: LayoutChangeEvent) => {
                panelHeight.current = layout.height
                panelH.value = layout.height
              }}
              style={[...panelStyle, nativePanelAnimStyle]}
              accessibilityLabel={copy.title}
              accessibilityViewIsModal
              onAccessibilityEscape={close}
              testID={testIds.panel}
            >
              {panelInner}
            </Reanimated.View>
          )}
        </View>
      </GestureHandlerRootView>
    </Modal>
  )
}

/**
 * 独立挂载兼容入口（供单独测试或非列表场景直接渲染）。
 * 列表场景由 `ChatWorkbench` 组合 `MessageTokenUsageTrigger` + 单例 `MessageTokenUsageSheetHost`。
 */
export function MessageTokenUsageEntry(props: MessageTokenUsageEntryProps) {
  const controller = useMemo(() => createMessageTokenUsageSheetController(), [])
  return (
    <>
      <MessageTokenUsageTrigger {...props} onOpenSheet={controller.open} />
      <MessageTokenUsageSheetHost controller={controller} />
    </>
  )
}

const webGrabber = { touchAction: 'none' }

const styles = StyleSheet.create({
  gestureRoot: { flex: 1 },
  overlay: {
    flex: 1,
    justifyContent: 'flex-end',
    paddingHorizontal: 8,
    paddingBottom: panelInset,
  },
  backdrop: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
  panel: {
    width: '100%',
    maxWidth: 620,
    maxHeight: '86%',
    alignSelf: 'center',
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 36,
    paddingHorizontal: 15,
  },
  panelClassic: {
    backgroundColor: '#151515',
    borderColor: '#333338',
  },
  scroll: { flexGrow: 0, flexShrink: 1 },
  content: { gap: 23, paddingBottom: 29, paddingTop: 17 },
  grabberTarget: { alignItems: 'center', justifyContent: 'flex-start', minHeight: 32, paddingTop: 5 },
  grabber: { width: 36, height: 5, borderRadius: 3 },
  header: { gap: 7, paddingHorizontal: 16 },
  titleLine: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  badge: { borderRadius: 9, paddingHorizontal: 10, paddingVertical: 5 },
  details: { borderRadius: 22, paddingHorizontal: 27, paddingVertical: 30, gap: 22 },
  group: { gap: 14 },
  groupRows: { gap: 12, paddingBottom: 2 },
  summary: { gap: 12, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 16 },
  context: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 10 },
  contextRing: { width: 16, height: 16, borderRadius: 8, borderWidth: 3 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 12 },
})
