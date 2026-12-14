import type { ReactElement, ReactNode } from 'react'
import { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, StyleSheet, Text as RNText, View } from 'react-native'
import { Circle, Path, Svg } from 'react-native-svg'

import { Button, itemTestId, testId, useTokens } from '@jingluo/ui-native'

export type ModelBrand = 'deepseek' | 'glm' | 'minimax' | 'neko'

export type ModelPricingBadge = {
  readonly kind: 'discount' | 'per_call'
  readonly label: string
  readonly rate: number | null
}

export type ModelPricingQuote = {
  readonly current: number
  readonly official: number | null
}

export type ModelPricingItem =
  | {
      readonly id: string
      readonly displayName: string
      readonly brand: ModelBrand
      readonly currency: string
      readonly billing: 'per_1m_tokens'
      readonly sortOrder: number
      readonly badge: ModelPricingBadge | null
      readonly input: ModelPricingQuote
      readonly output: ModelPricingQuote
    }
  | {
      readonly id: string
      readonly displayName: string
      readonly brand: ModelBrand
      readonly currency: string
      readonly billing: 'per_call'
      readonly sortOrder: number
      readonly badge: ModelPricingBadge | null
      readonly perCall: ModelPricingQuote
    }

export type ModelPricingLoadResult =
  | {
      readonly status: 'ready'
      readonly items: readonly ModelPricingItem[]
      readonly currency: string
      readonly footnote: string | null
      readonly updatedAt: number | null
    }
  | {
      readonly status: 'empty'
      readonly footnote: string | null
      readonly updatedAt: number | null
    }
  | {
      readonly status: 'failed'
      readonly reason: 'network' | 'http-status' | 'timeout' | 'protocol' | 'unconfigured'
      readonly httpStatus?: number
      readonly detail: string
    }

export type LoadModelPricingFn = (options?: {
  readonly refresh?: boolean
}) => Promise<ModelPricingLoadResult>

export function currencySymbolOf(currency: string): string {
  switch (currency.trim().toUpperCase()) {
    case 'CNY':
    case 'RMB':
      return '¥'
    case 'USD':
      return '$'
    case 'EUR':
      return '€'
    default:
      return `${currency.trim().toUpperCase()} `
  }
}

export function formatPriceValue(currency: string, value: number): string {
  const symbol = currencySymbolOf(currency)
  if (!Number.isFinite(value) || value < 0) {
    return '—'
  }
  if (value === 0) {
    return `${symbol}0.00`
  }
  const rounded = Math.round(value * 10_000) / 10_000
  if (Math.abs(rounded * 100 - Math.round(rounded * 100)) < 1e-6) {
    return `${symbol}${rounded.toFixed(2)}`
  }
  return `${symbol}${String(rounded)}`
}

export function pairModelPricingRows(
  items: readonly ModelPricingItem[],
): readonly (readonly [ModelPricingItem, ModelPricingItem | null])[] {
  const rows: [ModelPricingItem, ModelPricingItem | null][] = []
  for (let i = 0; i < items.length; i += 2) {
    const left = items[i]
    if (left !== undefined) {
      rows.push([left, items[i + 1] ?? null])
    }
  }
  return rows
}

/** 账户与消费「模型价格表」一级入口行 16×16 描边价签图标（线宽 1.3，与钱包/设置图标一致） */
export function IconModelPricingOutline16(props: { size?: number; color?: string }): ReactElement {
  const { size = 16, color = '#000000' } = props
  return (
    <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <Path
        d="M2.25 7.55V3.55C2.25 2.83 2.83 2.25 3.55 2.25H7.55C7.89 2.25 8.22 2.39 8.47 2.63L13.37 7.53C13.88 8.04 13.88 8.86 13.37 9.37L9.37 13.37C8.86 13.88 8.04 13.88 7.53 13.37L2.63 8.47C2.39 8.22 2.25 7.89 2.25 7.55Z"
        stroke={color}
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <Circle cx="5.35" cy="5.35" r="1.05" fill={color} />
      <Path d="M7.65 9.85L9.85 7.65" stroke={color} strokeWidth="1.25" strokeLinecap="round" />
    </Svg>
  )
}

function ModelBrandBadge(props: { readonly brand: ModelBrand; readonly dark: boolean }): ReactElement {
  const { brand, dark } = props
  if (brand === 'deepseek') {
    const fg = dark ? '#60A5FA' : '#3B82F6'
    const bg = dark ? 'rgba(96, 165, 250, 0.16)' : 'rgba(59, 130, 246, 0.12)'
    return (
      <View style={[styles.brandBadge, { backgroundColor: bg }]}>
        <Svg width={13} height={13} viewBox="0 0 16 16" fill="none">
          <Path
            d="M2.2 9.2C2.2 5.9 4.8 3.4 8.2 3.4C10.7 3.4 12.6 4.7 13.4 6.5C13.9 5.9 14.5 5.4 15.1 5.2C14.9 6.6 14.2 7.6 13.3 8.2C13.1 11.1 10.8 13.1 7.7 13.1C4.6 13.1 2.2 11.4 2.2 9.2Z"
            fill={fg}
          />
          <Circle cx="9.6" cy="6.9" r="0.9" fill={dark ? '#181A20' : '#FFFFFF'} />
        </Svg>
      </View>
    )
  }
  if (brand === 'glm') {
    const fg = dark ? '#818CF8' : '#4F46E5'
    const bg = dark ? 'rgba(129, 140, 248, 0.16)' : 'rgba(79, 70, 229, 0.11)'
    return (
      <View style={[styles.brandBadge, { backgroundColor: bg }]}>
        <Svg width={13} height={13} viewBox="0 0 16 16" fill="none">
          <Circle cx="8" cy="8" r="1.7" fill={fg} />
          <Circle cx="8" cy="3.1" r="1.15" fill={fg} />
          <Circle cx="8" cy="12.9" r="1.15" fill={fg} />
          <Circle cx="3.1" cy="8" r="1.15" fill={fg} />
          <Circle cx="12.9" cy="8" r="1.15" fill={fg} />
          <Circle cx="4.5" cy="4.5" r="0.95" fill={fg} opacity={0.78} />
          <Circle cx="11.5" cy="4.5" r="0.95" fill={fg} opacity={0.78} />
          <Circle cx="4.5" cy="11.5" r="0.95" fill={fg} opacity={0.78} />
          <Circle cx="11.5" cy="11.5" r="0.95" fill={fg} opacity={0.78} />
        </Svg>
      </View>
    )
  }
  if (brand === 'minimax') {
    const fg = dark ? '#FB7185' : '#E11D48'
    const bg = dark ? 'rgba(251, 113, 133, 0.16)' : 'rgba(225, 29, 72, 0.11)'
    return (
      <View style={[styles.brandBadge, { backgroundColor: bg }]}>
        <Svg width={13} height={13} viewBox="0 0 16 16" fill="none">
          <Path
            d="M2.4 11.6V5.2L5.5 9.1L8 5.4L10.5 9.1L13.6 5.2V11.6"
            stroke={fg}
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </Svg>
      </View>
    )
  }
  const fg = dark ? '#C084FC' : '#7C3AED'
  const bg = dark ? 'rgba(192, 132, 252, 0.16)' : 'rgba(124, 58, 237, 0.11)'
  return (
    <View style={[styles.brandBadge, { backgroundColor: bg }]}>
      <Svg width={13} height={13} viewBox="0 0 16 16" fill="none">
        <Path
          d="M3.2 6.4L3.8 2.8L6.5 4.9H9.5L12.2 2.8L12.8 6.4C13.3 7.2 13.5 8.1 13.5 9.1C13.5 11.7 11.1 13.4 8 13.4C4.9 13.4 2.5 11.7 2.5 9.1C2.5 8.1 2.7 7.2 3.2 6.4Z"
          fill={fg}
        />
        <Circle cx="6.2" cy="8.9" r="0.85" fill={dark ? '#181A20' : '#FFFFFF'} />
        <Circle cx="9.8" cy="8.9" r="0.85" fill={dark ? '#181A20' : '#FFFFFF'} />
      </Svg>
    </View>
  )
}

export interface SettingsModelPricingPageProps {
  readonly t: (key: string, params?: Readonly<Record<string, string | number>>) => string
  readonly loadPricing?: LoadModelPricingFn | undefined
}

type PricingViewState =
  | { readonly phase: 'loading' }
  | { readonly phase: 'ready'; readonly items: readonly ModelPricingItem[]; readonly footnote: string | null }
  | { readonly phase: 'empty'; readonly footnote: string | null }
  | { readonly phase: 'error'; readonly detail: string }

export function SettingsModelPricingPage(props: SettingsModelPricingPageProps): ReactNode {
  const { t, loadPricing } = props
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const isLiquidGlass = tokens.uiTheme === 'liquid-glass'

  const [state, setState] = useState<PricingViewState>(() =>
    loadPricing === undefined
      ? { phase: 'error', detail: t('modelPricingUnconfigured') }
      : { phase: 'loading' },
  )
  const [reloadNonce, setReloadNonce] = useState(0)

  const onRetry = useCallback(() => {
    setReloadNonce((n) => n + 1)
  }, [])

  useEffect(() => {
    if (loadPricing === undefined) {
      setState({ phase: 'error', detail: t('modelPricingUnconfigured') })
      return undefined
    }
    let alive = true
    setState({ phase: 'loading' })
    // 正常进页走 15s 短缓存（refresh=false），仅点击「重新加载」重试时强制穿透缓存
    void loadPricing({ refresh: reloadNonce > 0 })
      .then((result) => {
        if (!alive) return
        if (result.status === 'ready') {
          setState({ phase: 'ready', items: result.items, footnote: result.footnote })
        } else if (result.status === 'empty') {
          setState({ phase: 'empty', footnote: result.footnote })
        } else {
          setState({ phase: 'error', detail: result.detail })
        }
      })
      .catch((error: unknown) => {
        if (!alive) return
        setState({ phase: 'error', detail: error instanceof Error ? error.message : String(error) })
      })
    return () => {
      alive = false
    }
  }, [loadPricing, reloadNonce, t])

  const cardSurface = isLiquidGlass
    ? isDark
      ? { backgroundColor: 'rgba(255, 255, 255, 0.055)', borderColor: 'rgba(255, 255, 255, 0.12)', borderRadius: 18 }
      : { backgroundColor: 'rgba(255, 255, 255, 0.86)', borderColor: 'rgba(15, 23, 42, 0.085)', borderRadius: 18 }
    : isDark
      ? { backgroundColor: tokens.color.bgElevated, borderColor: 'rgba(255, 255, 255, 0.09)', borderRadius: 14 }
      : { backgroundColor: '#FFFFFF', borderColor: 'rgba(15, 23, 42, 0.085)', borderRadius: 14 }

  const subBoxSurface = isDark
    ? { backgroundColor: 'rgba(0, 0, 0, 0.24)', borderColor: 'rgba(255, 255, 255, 0.065)' }
    : { backgroundColor: 'rgba(15, 23, 42, 0.032)', borderColor: 'rgba(15, 23, 42, 0.055)' }

  const discountPillStyle = isDark
    ? { backgroundColor: '#112921', borderColor: 'rgba(52, 211, 153, 0.40)' }
    : { backgroundColor: '#E9FBF2', borderColor: 'rgba(16, 185, 129, 0.34)' }
  const discountTextColor = isDark ? '#34D399' : '#059669'

  const perCallPillStyle = isDark
    ? { backgroundColor: '#162337', borderColor: 'rgba(96, 165, 250, 0.38)' }
    : { backgroundColor: '#EDF4FF', borderColor: 'rgba(59, 130, 246, 0.30)' }
  const perCallTextColor = isDark ? '#60A5FA' : '#2563EB'

  const currentPriceColor = isDark ? '#34D399' : '#059669'
  const officialPriceColor = isDark ? 'rgba(255, 255, 255, 0.44)' : 'rgba(15, 23, 42, 0.44)'
  const labelColor = isDark ? 'rgba(255, 255, 255, 0.56)' : 'rgba(15, 23, 42, 0.54)'

  const inputHeader = t('modelPricingInputHeader')
  const outputHeader = t('modelPricingOutputHeader')
  const officialLabel = t('modelPricingOfficialLabel')
  const currentLabel = t('modelPricingCurrentLabel')
  const perCallHeader = t('modelPricingPerCallBadge')

  const renderOfficialValue = (official: number | null, currency: string): ReactElement =>
    official === null ? (
      <RNText numberOfLines={1} style={[styles.officialValueNoStrike, { color: officialPriceColor }]}>
        —
      </RNText>
    ) : (
      <RNText numberOfLines={1} style={[styles.officialValue, { color: officialPriceColor }]}>
        {formatPriceValue(currency, official)}
      </RNText>
    )

  const renderCard = (item: ModelPricingItem): ReactElement => {
    const isPerCallBadge = item.badge?.kind === 'per_call' || (item.badge === null && item.billing === 'per_call')
    const pillStyle = isPerCallBadge ? perCallPillStyle : discountPillStyle
    const pillText = isPerCallBadge ? perCallTextColor : discountTextColor

    return (
      <View
        key={item.id}
        testID={itemTestId('settings', 'modelPricingCard', item.id)}
        style={[styles.card, cardSurface]}
      >
        {item.badge !== null ? (
          <View style={[styles.discountPill, pillStyle]}>
            <RNText numberOfLines={1} style={[styles.discountText, { color: pillText }]}>
              {item.badge.label}
            </RNText>
          </View>
        ) : null}

        <View style={styles.cardHeader}>
          <ModelBrandBadge brand={item.brand} dark={isDark} />
          <RNText numberOfLines={1} style={[styles.modelName, { color: tokens.color.text }]}>
            {item.displayName}
          </RNText>
        </View>

        {item.billing === 'per_1m_tokens' ? (
          <View style={styles.subBoxRow}>
            <View style={[styles.subBox, subBoxSurface]}>
              <RNText numberOfLines={1} style={[styles.subBoxTitle, { color: labelColor }]}>
                {inputHeader}
              </RNText>
              <View style={styles.priceLine}>
                <RNText numberOfLines={1} style={[styles.priceTag, { color: labelColor }]}>
                  {officialLabel}
                </RNText>
                {renderOfficialValue(item.input.official, item.currency)}
              </View>
              <View style={styles.priceLine}>
                <RNText numberOfLines={1} style={[styles.priceTag, { color: labelColor }]}>
                  {currentLabel}
                </RNText>
                <RNText numberOfLines={1} style={[styles.currentValue, { color: currentPriceColor }]}>
                  {formatPriceValue(item.currency, item.input.current)}
                </RNText>
              </View>
            </View>

            <View style={[styles.subBox, subBoxSurface]}>
              <RNText numberOfLines={1} style={[styles.subBoxTitle, { color: labelColor }]}>
                {outputHeader}
              </RNText>
              <View style={styles.priceLine}>
                <RNText numberOfLines={1} style={[styles.priceTag, { color: labelColor }]}>
                  {officialLabel}
                </RNText>
                {renderOfficialValue(item.output.official, item.currency)}
              </View>
              <View style={styles.priceLine}>
                <RNText numberOfLines={1} style={[styles.priceTag, { color: labelColor }]}>
                  {currentLabel}
                </RNText>
                <RNText numberOfLines={1} style={[styles.currentValue, { color: currentPriceColor }]}>
                  {formatPriceValue(item.currency, item.output.current)}
                </RNText>
              </View>
            </View>
          </View>
        ) : (
          <View style={styles.subBoxRow}>
            <View style={[styles.subBox, subBoxSurface]}>
              <RNText numberOfLines={1} style={[styles.subBoxTitle, { color: labelColor }]}>
                {perCallHeader}
              </RNText>
              <View style={styles.priceLine}>
                <RNText numberOfLines={1} style={[styles.priceTag, { color: labelColor }]}>
                  {officialLabel}
                </RNText>
                {renderOfficialValue(item.perCall.official, item.currency)}
              </View>
              <View style={styles.priceLine}>
                <RNText numberOfLines={1} style={[styles.priceTag, { color: labelColor }]}>
                  {currentLabel}
                </RNText>
                <RNText numberOfLines={1} style={[styles.currentValue, { color: currentPriceColor }]}>
                  {t('modelPricingPerCallPriceTemplate', {
                    price: formatPriceValue(item.currency, item.perCall.current),
                  })}
                </RNText>
              </View>
            </View>
          </View>
        )}
      </View>
    )
  }

  if (state.phase === 'loading') {
    return (
      <View testID={testId('settings', 'modelPricingLoading')} style={[styles.stateCard, cardSurface]}>
        <ActivityIndicator size="small" color={tokens.color.textSecondary} />
        <RNText style={[styles.stateText, { color: tokens.color.textSecondary }]}>
          {t('modelPricingLoading')}
        </RNText>
      </View>
    )
  }

  if (state.phase === 'error') {
    return (
      <View testID={testId('settings', 'modelPricingError')} style={[styles.stateCard, cardSurface]}>
        <RNText selectable style={[styles.stateText, { color: tokens.color.danger }]}>
          {t('modelPricingLoadFailed', { detail: state.detail })}
        </RNText>
        <Button
          testID={testId('settings', 'modelPricingRetry')}
          label={t('modelPricingRetry')}
          variant="secondary"
          size="m"
          onPress={onRetry}
        />
      </View>
    )
  }

  if (state.phase === 'empty') {
    return (
      <View testID={testId('settings', 'modelPricingEmpty')} style={[styles.stateCard, cardSurface]}>
        <RNText style={[styles.stateText, { color: tokens.color.textSecondary }]}>
          {t('modelPricingEmpty')}
        </RNText>
      </View>
    )
  }

  const rows = pairModelPricingRows(state.items)
  return (
    <View testID={testId('settings', 'modelPricingGrid')} style={styles.container}>
      {rows.map(([left, right]) => (
        <View key={left.id} style={styles.gridRow}>
          {renderCard(left)}
          {right !== null ? renderCard(right) : <View style={styles.emptySlot} pointerEvents="none" />}
        </View>
      ))}
      <RNText style={[styles.footnote, { color: tokens.color.textMuted }]}>
        {state.footnote ?? t('modelPricingUnitFootnote')}
      </RNText>
    </View>
  )
}

const styles = StyleSheet.create({
  container: {
    paddingTop: 10,
    paddingBottom: 12,
    gap: 16,
  },
  gridRow: {
    flexDirection: 'row',
    gap: 8,
  },
  emptySlot: {
    flex: 1,
    flexBasis: 0,
    minWidth: 0,
    borderWidth: 1,
    borderColor: 'transparent',
    paddingHorizontal: 7,
  },
  card: {
    flex: 1,
    flexBasis: 0,
    minWidth: 0,
    borderWidth: 1,
    paddingTop: 15,
    paddingBottom: 9,
    paddingHorizontal: 7,
    overflow: 'visible',
  },
  discountPill: {
    position: 'absolute',
    top: -10,
    right: 10,
    zIndex: 2,
    height: 20,
    paddingHorizontal: 8,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  discountText: {
    fontSize: 10.5,
    lineHeight: 14,
    fontWeight: '700',
    letterSpacing: 0.1,
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5.5,
    marginBottom: 8.5,
  },
  brandBadge: {
    width: 20,
    height: 20,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  modelName: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '700',
    letterSpacing: -0.25,
  },
  subBoxRow: {
    flexDirection: 'row',
    gap: 5,
  },
  subBox: {
    flex: 1,
    flexBasis: 0,
    minWidth: 0,
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 5,
    paddingVertical: 6.5,
    gap: 3.5,
  },
  subBoxTitle: {
    fontSize: 9.5,
    lineHeight: 13,
    fontWeight: '500',
    marginBottom: 1.5,
  },
  priceLine: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 2,
  },
  priceTag: {
    fontSize: 9.5,
    lineHeight: 13,
    flexShrink: 1,
  },
  officialValue: {
    fontSize: 10,
    lineHeight: 13,
    fontVariant: ['tabular-nums'],
    textDecorationLine: 'line-through',
    flexShrink: 0,
  },
  officialValueNoStrike: {
    fontSize: 10.5,
    lineHeight: 13,
    fontVariant: ['tabular-nums'],
    flexShrink: 0,
  },
  currentValue: {
    fontSize: 10.5,
    lineHeight: 14,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
    flexShrink: 0,
  },
  footnote: {
    fontSize: 11.5,
    lineHeight: 17,
    paddingHorizontal: 4,
    marginTop: -2,
  },
  stateCard: {
    borderWidth: 1,
    paddingVertical: 28,
    paddingHorizontal: 18,
    marginTop: 10,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
  },
  stateText: {
    fontSize: 13.5,
    lineHeight: 20,
    textAlign: 'center',
  },
})
