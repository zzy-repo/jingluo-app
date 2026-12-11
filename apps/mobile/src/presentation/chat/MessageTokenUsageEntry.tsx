import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode } from 'react'
import { Animated, Easing, Modal, PanResponder, Pressable, ScrollView, StyleSheet, Text, View, type ViewStyle } from 'react-native'

import { IconButton, useTokens } from '@jingluo/ui-native'
import { IconDataOutline16 } from '@jingluo/ui-native/icons'

import { usesWebChatRenderer } from './chatPlatformAdapter.js'
import { MESSAGE_TOKEN_USAGE_GRABBER_ID, messageTokenUsageTestIds } from '@jingluo/ui-native/testIDs'
import { attachUsagePanelDrag } from './chatWebHostAdapter.js'
import type { MessageTokenUsageLabels, MessageTokenUsageView, MessageStatus } from './chatViewModel.js'

import { formatSignificantDecimal } from '@jingluo/contracts/consumeEndpoints'
import { formatUsageAmount, type RecordedUsage, type RecordedUsageLookup } from '../../shell/adapters/recordedUsage.js'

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
    readonly contextPercent?: number
    readonly free?: boolean

    readonly previewNote?: string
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

const formatUnitPrice = (value: string | number): string =>
  formatSignificantDecimal(value, { maxFractionForGteOne: 2, significantDigits: 3 }) ?? String(value)

const PanelText = ({ children, muted = false, strong = false, title = false, total = false, numeric = false, noWrap = false, testID }: {
  readonly children: ReactNode
  readonly muted?: boolean
  readonly strong?: boolean
  readonly title?: boolean
  readonly total?: boolean
  readonly numeric?: boolean
  readonly noWrap?: boolean
  readonly testID?: string
}) => (
  <Text
    testID={testID}
    numberOfLines={numeric || total || noWrap ? 1 : undefined}
    adjustsFontSizeToFit={numeric || total}
    minimumFontScale={numeric || total ? 0.78 : undefined}
    ellipsizeMode={numeric ? 'tail' : undefined}
    style={{ color: muted ? '#b8b8bd' : '#f4f4f5', fontSize: total ? 26 : title ? 19 : 17, fontWeight: total ? '700' : title || strong ? '600' : '400', fontVariant: numeric || total ? ['tabular-nums'] : undefined, textAlign: numeric ? 'right' : undefined, flexShrink: noWrap ? 0 : numeric ? 1 : 0 }}
  >
    {children}
  </Text>
)

const reportedUsageMissingByHandler = new WeakMap<
  (event: string, detail: Readonly<Record<string, unknown>>) => void,
  Set<string>
>()

const panelInset = 8
const gestureSlop = 6
const flingSpeed = 0.65

export function MessageTokenUsageEntry(props: MessageTokenUsageEntryProps) {
  const [open, setOpen] = useState(false)
  const { messageId, readRecordedUsage, status, managedBillingChannel, onTelemetry } = props
  const usage = props.usage ?? null
  const [recorded, setRecorded] = useState<RecordedUsage | null>(null)
  const [lookupPending, setLookupPending] = useState(false)
  const localReportedIds = useRef<Set<string>>(new Set())
  const reportUsageMissingOnce = useCallback(
    (trigger: 'settled' | 'panel_open') => {
      if (status !== 'done' || managedBillingChannel !== true || usage !== null) return
      if (onTelemetry === undefined) {
        if (localReportedIds.current.has(messageId)) return
        localReportedIds.current.add(messageId)
        return
      }
      let seen = reportedUsageMissingByHandler.get(onTelemetry)
      if (seen === undefined) {
        seen = new Set<string>()
        reportedUsageMissingByHandler.set(onTelemetry, seen)
      }
      if (seen.has(messageId)) return
      seen.add(messageId)
      try {
        onTelemetry('billing.client.usage_missing', {
          messageId,
          status,
          managedChannel: true,
          trigger,
        })
      } catch {
        // Telemetry failures must never disrupt rendering the usage sheet.
      }
    },
    [managedBillingChannel, messageId, onTelemetry, status, usage],
  )
  useEffect(() => {
    if (status === 'done' && managedBillingChannel === true && usage === null) {
      reportUsageMissingOnce('settled')
    }
  }, [managedBillingChannel, reportUsageMissingOnce, status, usage])
  useEffect(() => {
    setRecorded(null)
    const lookup = open ? readRecordedUsage?.(messageId) : undefined
    setLookupPending(lookup !== undefined)
    if (!lookup) {
      if (open && status === 'done' && managedBillingChannel === true && usage === null) {
        reportUsageMissingOnce('panel_open')
      }
      return
    }
    let active = true
    void lookup.then((result) => {
      if (!active) return
      setRecorded(result)
      if (result === null && status === 'done' && managedBillingChannel === true && usage === null) {
        reportUsageMissingOnce('panel_open')
      }
    }).finally(() => {
      if (active) setLookupPending(false)
    })
    return () => { active = false }
  }, [managedBillingChannel, messageId, open, readRecordedUsage, reportUsageMissingOnce, status, usage])
  const translateY = useRef(new Animated.Value(0)).current
  const web = usesWebChatRenderer()
  const panelHeight = useRef(0)
  const scrollOffset = useRef(0)
  const closing = useRef(false)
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
    setOpen(false)
    translateY.stopAnimation()
  }, [translateY])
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
        if (finished) setOpen(false)
      })
    } else {
      Animated.spring(translateY, { toValue: 0, speed: 22, bounciness: 0, useNativeDriver: !web }).start()
    }
  }, [movePanel, translateY, web])
  const attachWebDrag = useCallback((node: ComponentRef<typeof View> | null) =>
    attachUsagePanelDrag(node, MESSAGE_TOKEN_USAGE_GRABBER_ID, {
      isContentAtTop: () => scrollOffset.current <= 1,
      onStart: startDrag,
      onMove: movePanel,
      onEnd: finishDrag,
    }), [finishDrag, movePanel, startDrag])
  const nativeDrag = useMemo(() => {
    const dragHandlers = (handle: boolean) => {
      let active = false
      return PanResponder.create({
        onStartShouldSetPanResponder: () => handle && !closing.current,
        onMoveShouldSetPanResponderCapture: (_event, { dx, dy }) =>
          !handle && !closing.current && scrollOffset.current <= 1 && dy > Math.max(gestureSlop, Math.abs(dx)),
        onPanResponderGrant: () => { active = startDrag() },
        onPanResponderMove: (_event, { dy }) => { if (active) movePanel(dy) },
        onPanResponderRelease: (_event, { dx, dy, vy }) => {
          if (!active) return
          active = false
          if (handle && Math.abs(dx) < gestureSlop && Math.abs(dy) < gestureSlop) close()
          else finishDrag(dy, vy)
        },
        onPanResponderTerminationRequest: () => false,
        onPanResponderTerminate: () => {
          if (active) finishDrag(null)
          active = false
        },
      }).panHandlers
    }
    return { handle: dragHandlers(true), content: dragHandlers(false) }
  }, [close, finishDrag, movePanel, startDrag])
  const tokens = useTokens()
  const copy = copyOf(props.labels)
  const pending = props.status === 'pending' || props.status === 'streaming'
  const input = usage === null ? 0 : usage.inputTokens + usage.cacheCreationInputTokens + usage.cacheReadInputTokens
  const inputCost = usage === null || props.pricing === undefined ? null : input * props.pricing.inputPricePerMillion / 1_000_000
  const outputCost = usage === null || props.pricing === undefined ? null : usage.outputTokens * props.pricing.outputPricePerMillion / 1_000_000
  const totalCost = inputCost === null || outputCost === null ? null : inputCost + outputCost
  const gatewayCurrency = recorded?.currency ?? 'CNY'
  const catalogRates = recorded?.catalogEstimate ? recorded.rates : undefined
  const catalogRows = usage === null ? [] : [usage.inputTokens, usage.outputTokens, usage.cacheReadInputTokens, usage.cacheCreationInputTokens]
    .map((tokens, index) => {
      const rate = catalogRates?.[index]
      return { tokens, rate, cost: rate == null ? null : tokens * Number(rate) / 1_000_000 }
    })
  const catalogTotal = catalogRows.length > 0 && catalogRows.every(({ tokens, cost }) => tokens === 0 || cost !== null)
    ? catalogRows.reduce((total, { cost }) => total + (cost ?? 0), 0)
    : null
  const testIds = messageTokenUsageTestIds(props.messageId)

  const detailRow = (label: string, value: string, testId?: string) => (
    <View style={styles.row} key={label}>
      <PanelText muted noWrap>{label}</PanelText>
      <PanelText numeric testID={testId}>{value}</PanelText>
    </View>
  )

  const tokenBlock = (title: string, count: number | string | null, price: string | null, cost: string | null, ids?: typeof testIds.input, billing?: string | null) => (
    <View key={title} style={[styles.group, title !== '输入' && styles.summary]}>
      <PanelText strong>{title}</PanelText>
      <View style={styles.groupRows}>
        {detailRow('单价', price ?? '未提供', ids?.price)}
        {detailRow('用量', count === null ? '—' : `${count} tokens`, ids?.tokens)}
        {billing != null ? detailRow('计费 Token', billing) : null}
        {detailRow('金额', cost ?? '—', ids?.cost)}
      </View>
    </View>
  )

  const detailLabels = ['输入', '输出', copy.cacheRead]
  const contextPercent = props.pricing?.contextPercent

  return (
    <>
      <IconButton
        size="xs"
        accessibilityLabel={copy.title}
        onPress={() => {
          closing.current = false
          scrollOffset.current = 0
          translateY.setValue(0)
          setOpen(true)
        }}
        testID={testIds.button}
      >
        <IconDataOutline16 size={16} color={tokens.color.textMuted} />
      </IconButton>
      <Modal transparent visible={open} animationType="slide" onRequestClose={close}>
        <View style={styles.overlay}>
          <Pressable style={styles.backdrop} accessible={false} onPress={close} testID={testIds.backdrop} />
          <Animated.View
            ref={web && open ? attachWebDrag : undefined}
            onLayout={({ nativeEvent: { layout } }) => {
              panelHeight.current = layout.height
            }}
            style={[styles.panel, { transform: [{ translateY }] }]}
            accessibilityLabel={copy.title}
            accessibilityViewIsModal
            onAccessibilityEscape={close}
            testID={testIds.panel}
          >
            {web ? (
              <View testID={MESSAGE_TOKEN_USAGE_GRABBER_ID}>
                <Pressable accessibilityRole="button" accessibilityLabel={copy.close} onPress={close} style={[styles.grabberTarget, webGrabber as unknown as ViewStyle]}>
                  <View style={styles.grabber} />
                </Pressable>
              </View>
            ) : (
              <View
                {...nativeDrag.handle}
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
                <View pointerEvents="none" style={styles.grabber} />
              </View>
            )}
            <View {...(!web ? nativeDrag.content : undefined)} style={styles.scroll}>
            <ScrollView
              style={styles.scroll}
              onScroll={(event) => { scrollOffset.current = event.nativeEvent.contentOffset.y }}
              scrollEventThrottle={16}
              contentContainerStyle={styles.content}
              bounces={false}
            >
              <View style={styles.header}>
                <View style={styles.titleLine}>
                  <IconDataOutline16 size={16} color="#f4f4f5" />
                  <PanelText title>本轮消耗额度</PanelText>
                  {props.pricing?.free === true ? <View style={styles.badge}><PanelText muted>免费</PanelText></View> : null}
                </View>
                <PanelText total testID={testIds.cost}>
                  {catalogRates ? (catalogTotal === null ? '—' : formatUsageAmount(catalogTotal, gatewayCurrency)) : recorded?.totalCost != null ? formatUsageAmount(recorded.totalCost, gatewayCurrency) : recorded || lookupPending || totalCost === null ? '—' : `${amount(totalCost)} 元`}
                </PanelText>
                <PanelText muted>{catalogRates ? '按模型目录基础费率估算' : recorded ? '网关记录总额' : lookupPending ? '正在查询网关记录' : props.pricing === undefined ? '费率信息未提供' : `按「${props.pricing.tierLabel}」价格估算`}</PanelText>
                {!lookupPending && recorded?.actualCost == null ? <PanelText muted>实际费用暂未取得</PanelText> : null}
                {props.pricing?.previewNote && !pending ? <PanelText muted>{props.pricing.previewNote}</PanelText> : null}
              </View>
              {catalogRates ? (
                <View style={styles.details}>
                  {detailLabels.map((label, index) => {
                    const rate = catalogRates[index]
                    const row = catalogRows[index]
                    if (index > 1 && !row?.tokens) return null
                    return tokenBlock(label, row?.tokens ?? null, rate == null ? null : `${formatUsageAmount(formatUnitPrice(rate), gatewayCurrency)} / 百万 tokens`, row?.cost == null ? null : formatUsageAmount(row.cost, gatewayCurrency))
                  })}
                </View>
              ) : recorded ? (
                <View style={styles.details}>
                  {detailLabels.map((label, index) => {
                    const count = recorded.tokens[index]
                    const cost = recorded.costs[index]
                    const billing = recorded.billingTokens[index]
                    const rate = recorded.rates[index]
                    if (index > 1 && !count && !billing && (cost == null || Number(cost) === 0)) return null
                    return tokenBlock(label, count, rate == null ? null : `${formatUsageAmount(formatUnitPrice(rate), gatewayCurrency)} / 百万 tokens`, cost == null ? null : formatUsageAmount(cost, gatewayCurrency), undefined, billing)
                  })}
                  {recorded.tokenCost !== null || recorded.actualCost !== null ? (
                    <View style={styles.summary}>
                      {recorded.tokenCost !== null ? detailRow('Token 费用合计', formatUsageAmount(recorded.tokenCost, gatewayCurrency)) : null}
                      {recorded.actualCost !== null ? detailRow('实际费用', formatUsageAmount(recorded.actualCost, gatewayCurrency)) : null}
                    </View>
                  ) : null}
                </View>
              ) : pending || usage === null ? (
                <View style={styles.details}>
                  <PanelText muted>{pending ? copy.pending : copy.unavailable}</PanelText>
                </View>
              ) : (
                <View style={styles.details}>
                  {tokenBlock('输入', input, props.pricing ? `${formatUnitPrice(props.pricing.inputPricePerMillion)} 元 / 百万 tokens` : null, inputCost === null ? null : `${amount(inputCost)} 元`, testIds.input)}
                  {tokenBlock('输出', usage.outputTokens, props.pricing ? `${formatUnitPrice(props.pricing.outputPricePerMillion)} 元 / 百万 tokens` : null, outputCost === null ? null : `${amount(outputCost)} 元`, testIds.output)}
                  {usage.cacheReadInputTokens > 0 ? detailRow(copy.cacheRead, `${usage.cacheReadInputTokens} tokens`) : null}
                  {props.pricing === undefined ? <PanelText muted>费率信息未提供，无法估算金额</PanelText> : null}
                </View>
              )}
              {typeof contextPercent === 'number' && Number.isFinite(contextPercent) ? (
                <View style={styles.context}>
                  <View style={styles.contextRing} />
                  <PanelText muted>上下文已占用 {contextPercent}%</PanelText>
                </View>
              ) : null}
            </ScrollView>
            </View>
          </Animated.View>
        </View>
      </Modal>
    </>
  )
}

const webGrabber = { touchAction: 'none' }

const styles = StyleSheet.create({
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
    backgroundColor: '#151515',
    borderColor: '#333338',
  },
  scroll: { flexGrow: 0, flexShrink: 1 },
  content: { gap: 23, paddingBottom: 29, paddingTop: 17 },
  grabberTarget: { alignItems: 'center', justifyContent: 'flex-start', minHeight: 32, paddingTop: 5 },
  grabber: { width: 36, height: 5, borderRadius: 3, backgroundColor: '#66666b' },
  header: { gap: 7, paddingHorizontal: 16 },
  titleLine: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  badge: { backgroundColor: '#36363a', borderRadius: 9, paddingHorizontal: 10, paddingVertical: 5 },
  details: { backgroundColor: '#262626', borderRadius: 22, paddingHorizontal: 27, paddingVertical: 30, gap: 22 },
  group: { gap: 14 },
  groupRows: { gap: 12, paddingBottom: 2 },
  summary: { gap: 12, borderTopWidth: StyleSheet.hairlineWidth, borderColor: '#45454a', paddingTop: 16 },
  context: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 10 },
  contextRing: { width: 16, height: 16, borderRadius: 8, borderWidth: 3, borderColor: '#49494e' },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 12 },
})
