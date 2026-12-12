/**
 * InvitePanel：「我的邀请」面板的**纯渲染**复刻（旧版 `src/components/consume/InvitePanel.tsx` 容器
 * + `invitePanelModel.ts:228 InvitePanelView` 的结构）。
 *
 * 样式真源是 `src/components/consume/panels.module.css`（四个面板共用的那份），每个样式块都标了
 * 「对应旧版 panels.module.css:<行号> <选择器>」，颜色一律追到 `src/app/theme.css` 的别名令牌再落
 * `tokens.color.*`（禁止字面 hex）。
 *
 * 结构按旧版还原：
 *   `hidden`（还没拿到 aff 数据）→ 什么都不渲染；
 *   未登录 → 灰底引导块 + 「去登录」；加载中 → 一行灰字；失败 → 红底错误块（可重试才给重试）；
 *   有数据 → 邀请码「值 + 复制」行 → 两格统计（邀请人数 / 返利余额）→ 若干说明行
 *   （冻结金额 / 名额已满）→ 划转返利按钮 + 划转结果 / 失败 → 「填写邀请人」区块（由调用方给节点）。
 *
 * 只做 UI：邀请码、计数、余额、复制与划转动作全部由 props 传入；旧版容器的 `consume.aff` 调用、
 * 复制计时器、补读重试一律不搬（那是路由层的事）。
 */
import type { ReactNode } from 'react'
import { StyleSheet, Text as RNText, View } from 'react-native'

import { Button, pickTokens, useTokens, useUiTheme } from '@jingluo/ui-native'
import { monoFontFamily } from '@jingluo/ui-native'

const metrics = pickTokens('light')

/** 一格「标签 + 值」（旧版 `panels.ts:345 statRow`） */
export interface InviteStat {
  readonly label: string
  readonly value: string
}

/** 一个动作按钮 */
export interface InviteAction {
  readonly label: string
  readonly testID: string
  readonly onPress: () => void
  readonly disabled?: boolean
  readonly variant?: 'primary' | 'secondary' | 'danger' | 'dangerOutlined'
  readonly size?: 's' | 'm'
}

/** 上屏错误（文案由调用方按 `error.i18nKey` 取好） */
export interface InviteErrorView {
  readonly text: string
  readonly detail?: string
  readonly needLogin?: boolean
  readonly retry?: { readonly testID: string; readonly onPress: () => void }
}

/** 返利划转区块（旧版 `invitePanelModel.ts:291-318`） */
export interface InviteTransferView {
  /** 只在返利余额 > 0 时给（基准 `invitePanelModel.ts:291-293`）；其余态只可能有 doneText / error */
  readonly action?: InviteAction
  readonly doneText?: string
  readonly error?: InviteErrorView
}

/** 面板五态（`hidden` = 还没拿到数据，由调用方决定挂不挂载，这里也兜一层） */
export type InvitePanelState =
  | { readonly kind: 'hidden' }
  | { readonly kind: 'loading' }
  | {
      readonly kind: 'guide'
      readonly title: string
      readonly body: string
      readonly action?: InviteAction
    }
  | { readonly kind: 'failed'; readonly error: InviteErrorView }
  | {
      readonly kind: 'ready'
      /** 邀请码（空串时调用方传 `—`，旧版 `invitePanelModel.ts:262`） */
      readonly code: string
      readonly stats: readonly InviteStat[]
      /** 说明行：冻结金额 / 名额已满等（旧版 `.hint`） */
      readonly hints: readonly string[]
      readonly transfer?: InviteTransferView
    }

export interface InvitePanelProps {
  /** i18n 取值函数：key 沿用旧版（`inviteTitle` / `inviteCode` / `inviteCopyCode` / `copied` /
   *  `consumeLoadingMore` / `retry` / `consumeNeedLogin`） */
  readonly t: (key: string) => string
  readonly state: InvitePanelState
  /** 复制按钮的 testID（由调用方给，组件内不内联字面量） */
  readonly copyTestID: string
  readonly copied: boolean
  readonly onCopy: () => void
  /** 「填写邀请人」区块（旧版 `InviteBindView`）；开关关或没有就不传 */
  readonly bindSlot?: ReactNode
  readonly testID?: string
}

/** 动作行：对应旧版 `panels.module.css:336-345` `.actions` / `.actions > *` */
const ActionRow = (props: { readonly actions: readonly InviteAction[] }): ReactNode => {
  if (props.actions.length === 0) {
    return null
  }
  return (
    <View style={styles.actions}>
      {props.actions.map((action) => (
        <View key={action.testID} style={styles.actionSlot}>
          <Button
            label={action.label}
            testID={action.testID}
            onPress={action.onPress}
            size={action.size ?? 's'}
            variant={action.variant ?? 'secondary'}
            disabled={action.disabled === true}
          />
        </View>
      ))}
    </View>
  )
}

/** 失败块：对应旧版 `panels.module.css:111-129` `.error` / `.errorText` / `.error > * + *` */
const ErrorBlock = (props: { readonly error: InviteErrorView; readonly t: (key: string) => string }): ReactNode => {
  const tokens = useTokens()
  return (
    <View style={[styles.error, { backgroundColor: tokens.color.hoverDanger }]}>
      <RNText style={[metrics.type.chip, styles.errorText, { color: tokens.color.danger }]}>
        {props.error.text}
      </RNText>
      {props.error.detail === undefined ? null : (
        <RNText style={[metrics.type.caption, { color: tokens.color.textMuted }]}>{props.error.detail}</RNText>
      )}
      {props.error.needLogin === true ? (
        <RNText style={[metrics.type.caption, { color: tokens.color.textMuted }]}>
          {props.t('consumeNeedLogin')}
        </RNText>
      ) : null}
      {props.error.retry === undefined ? null : (
        <View style={styles.actionSlot}>
          <Button
            label={props.t('retry')}
            testID={props.error.retry.testID}
            onPress={props.error.retry.onPress}
            size="s"
            variant="secondary"
          />
        </View>
      )}
    </View>
  )
}

/** 两格统计：对应旧版 `panels.module.css:42-81` `.stats` / `.stat` / `.statLabel` / `.statValue` */
const StatCells = (props: { readonly stats: readonly InviteStat[] }): ReactNode => {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  return (
    <View style={styles.stats}>
      {props.stats.map((stat, index) => (
        <View
          key={stat.label}
          style={[
            styles.stat,
            index === props.stats.length - 1 ? styles.statLast : null,
            isLiquidGlass
              ? {
                  backgroundColor: isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(255, 255, 255, 0.62)',
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: isDark ? 'rgba(216, 230, 255, 0.14)' : 'rgba(15, 23, 42, 0.07)',
                }
              : { backgroundColor: tokens.color.bgLayer3 },
          ]}
        >
          <RNText style={[metrics.type.caption, { color: tokens.color.textMuted }]}>{stat.label}</RNText>
          <RNText style={[styles.statValue, { color: tokens.color.text }]}>{stat.value}</RNText>
        </View>
      ))}
    </View>
  )
}

export function InvitePanel(props: InvitePanelProps): ReactNode {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const { t, state } = props
  if (state.kind === 'hidden') {
    return null
  }
  return (
    <View
      testID={props.testID}
      style={[
        styles.panel,
        isLiquidGlass
          ? {
              borderWidth: StyleSheet.hairlineWidth,
              borderRadius: 20,
              borderColor: isDark ? 'rgba(216, 230, 255, 0.14)' : 'rgba(15, 23, 42, 0.08)',
              backgroundColor: isDark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(255, 255, 255, 0.74)',
            }
          : { borderColor: tokens.color.border, backgroundColor: tokens.color.bg },
      ]}
    >
      <RNText style={[styles.panelTitle, { color: tokens.color.text }]} accessibilityRole="header">
        {t('inviteTitle')}
      </RNText>

      {state.kind === 'guide' ? (
        <>
          <View style={[styles.guide, isLiquidGlass ? { backgroundColor: isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(255, 255, 255, 0.62)', borderWidth: StyleSheet.hairlineWidth, borderColor: isDark ? 'rgba(216, 230, 255, 0.14)' : 'rgba(15, 23, 42, 0.07)' } : { backgroundColor: tokens.color.bgLayer3 }]}>
            <RNText style={[styles.guideTitle, { color: tokens.color.text }]}>{state.title}</RNText>
            <RNText style={[metrics.type.caption, styles.hint, { color: tokens.color.textMuted }]}>
              {state.body}
            </RNText>
          </View>
          <ActionRow actions={state.action === undefined ? [] : [state.action]} />
        </>
      ) : null}

      {state.kind === 'loading' ? (
        <RNText style={[metrics.type.caption, styles.hint, { color: tokens.color.textMuted }]}>
          {t('consumeLoadingMore')}
        </RNText>
      ) : null}

      {state.kind === 'failed' ? <ErrorBlock error={state.error} t={t} /> : null}

      {state.kind === 'ready' ? (
        <>
          {/* 「值 + 复制」行：对应旧版 `panels.module.css:243-270` `.copyRow` / `.label` / `.copyValue`，
              渲染逻辑见 `panels.ts:316 copyRow` */}
          <View style={styles.copyRow}>
            <RNText style={[styles.label, { color: tokens.color.textSecondary }]}>{t('inviteCode')}</RNText>
            <RNText style={[styles.copyValue, isLiquidGlass ? { backgroundColor: tokens.glass.surface.recessedTrackBg, color: tokens.color.text } : { backgroundColor: tokens.color.bgLayer3, color: tokens.color.text }]}>
              {state.code}
            </RNText>
            <Button
              label={props.copied ? t('copied') : t('inviteCopyCode')}
              testID={props.copyTestID}
              onPress={props.onCopy}
              size="s"
              variant="secondary"
            />
          </View>
          <StatCells stats={state.stats} />
          {state.hints.map((hint) => (
            <RNText key={hint} style={[metrics.type.caption, styles.hint, { color: tokens.color.textMuted }]}>
              {hint}
            </RNText>
          ))}
          {state.transfer === undefined ? null : (
            <>
              <ActionRow actions={state.transfer.action === undefined ? [] : [state.transfer.action]} />
              {state.transfer.doneText === undefined ? null : (
                <RNText style={[metrics.type.caption, styles.hint, { color: tokens.color.textMuted }]}>
                  {state.transfer.doneText}
                </RNText>
              )}
              {state.transfer.error === undefined ? null : <ErrorBlock error={state.transfer.error} t={t} />}
            </>
          )}
          {props.bindSlot === undefined ? null : props.bindSlot}
        </>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  // 面板外壳：对应旧版 panels.module.css:11-24 `.panel`（column / 100% 宽 / padding 16 14 /
  // 1px 描边 border-l2 / 圆角 16 / 底 bg-base / 字 14px-22px）
  panel: {
    flexDirection: 'column',
    width: '100%',
    paddingVertical: metrics.space.lg, // 16
    paddingHorizontal: metrics.space.tight, // 14
    borderWidth: 1,
    borderRadius: metrics.radius.lg, // 16
  },
  // 标题：对应旧版 :26-31 `.panelTitle`（margin 0 0 4px / 16px / 24px / 600）
  panelTitle: {
    marginBottom: metrics.space.xs,
    fontSize: metrics.type.body.fontSize,
    lineHeight: 24,
    fontWeight: '600',
  },
  // 引导块：对应旧版 :97-102 `.guide`（margin-top 8 / padding 12 / 圆角 12 / 底 bg-layer-3）
  guide: {
    marginTop: metrics.space.sm,
    padding: metrics.space.md,
    borderRadius: metrics.radius.panel,
  },
  // 引导标题：对应旧版 :104-109 `.guideTitle`（margin 0 / 14px / 22px / 600）
  guideTitle: {
    fontSize: metrics.type.ui.fontSize,
    lineHeight: 22,
    fontWeight: '600',
  },
  // 说明行：对应旧版 :83-88 `.hint`（margin 6px 0 0 / 12px / 18px / 三级色）
  hint: {
    marginTop: metrics.space.half,
  },
  // 失败块：对应旧版 :111-118 `.error` + `:127-129` `.error > * + *`
  error: {
    marginTop: metrics.space.sm,
    paddingVertical: metrics.space.gap, // 10
    paddingHorizontal: metrics.space.md, // 12
    borderRadius: metrics.radius.panel,
    gap: metrics.space.sm,
  },
  // 错误文案：对应旧版 :120-125 `.errorText`（margin 0 / 13px / 20px / state-error-primary）
  errorText: {
    margin: 0,
  },
  // 统计容器：对应旧版 :42-46 `.stats`（可换行 / margin-top 6）
  stats: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginTop: metrics.space.half,
  },
  // 统计格：对应旧版 :48-57 `.stat`
  stat: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    flexDirection: 'column',
    minWidth: 0,
    marginTop: metrics.space.xs,
    marginRight: metrics.space.sm,
    marginBottom: metrics.space.xs,
    paddingVertical: metrics.space.sm,
    paddingHorizontal: metrics.space.gap,
    borderRadius: metrics.radius.panel,
  },
  // 最后一格去右外边距：对应旧版 :59-61 `.stat:last-child`
  statLast: {
    marginRight: 0,
  },
  // 统计值：对应旧版 :75-81 `.statValue`（15px / 22px / 600 / 主文字色）
  statValue: {
    fontSize: metrics.type.table.fontSize,
    lineHeight: 22,
    fontWeight: '600',
  },
  // 「值 + 复制」整行：对应旧版 :244-249 `.copyRow`（可换行 / 居中 / margin-top 8）
  copyRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    marginTop: metrics.space.sm,
  },
  // 行内标签：对应旧版 :251-256 `.label`（margin-right 8 / 次级色 / 12px / 18px）
  label: {
    marginRight: metrics.space.sm,
    fontSize: metrics.type.micro.fontSize,
    lineHeight: 18,
  },
  // 值：对应旧版 :258-270 `.copyValue`（flex 1 1 auto / min-width 0 / margin-right 8 / padding 6 8 /
  // 圆角 8 / 底 bg-layer-3 / 等宽 12px-18px）
  copyValue: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 'auto',
    minWidth: 0,
    marginRight: metrics.space.sm,
    paddingVertical: metrics.space.half,
    paddingHorizontal: metrics.space.sm,
    borderRadius: metrics.radius.item, // 8
    fontFamily: monoFontFamily,
    fontSize: metrics.type.micro.fontSize,
    lineHeight: 18,
  },
  // 动作行容器：对应旧版 :336-341 `.actions`
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    marginTop: metrics.space.sm,
  },
  // 动作子项：对应旧版 :343-345 `.actions > *`（margin 6px 8px 0 0）
  actionSlot: {
    marginTop: metrics.space.half,
    marginRight: metrics.space.sm,
  },
})
