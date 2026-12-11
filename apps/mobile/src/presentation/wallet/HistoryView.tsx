/**
 * HistoryView：「历史消费」列表的**纯渲染**复刻（旧版 `src/components/consume/HistoryView.tsx`）。
 *
 * 旧版这一页的排版真源是 `src/components/consume/AccountConsume.module.css`（记录行 / 日期分组标题 /
 * 分隔线 / 空态都在那份文件里；`panels.module.css` 只覆盖四个面板的公共块），所以本文件的样式块
 * 按 `AccountConsume.module.css` 的行号逐条标注，错误块与动作行沿用 `panels.module.css` 的口径。
 *
 * 结构按旧版顺序还原（`HistoryView.tsx`）：
 *   加载中一行灰字 → 失败（文案 + 仅可重试时出现的重试按钮）→ 空态（主文案 + 副文案）→
 *   按日期分组：分组标题 → 记录行（左：模型名 + 时间；右：`−¥0.12`），组与组之间一条通栏分隔线，
 *   组内行与行之间一条内缩分隔线 → 追加失败一行红字 → 「加载更多」按钮。
 *
 * 只做 UI：分组、分页、去重一律由调用方的纯函数算好（旧版是 `quotaPanelModel.ts` 的
 * `groupByDay` / `appendUsagePage` / `hasMoreUsage`），这里不做任何判断 —— 也不发请求。
 *
 * 旧版里 RN 表达不了的（`:hover`、`overflow-wrap: anywhere`）记在交付 gaps 里，不在这里假装做了。
 */
import type { ReactNode } from 'react'
import { StyleSheet, Text as RNText, View } from 'react-native'

import { Button, pickTokens, useTokens } from '@jingluo/ui-native'

const metrics = pickTokens('light')

/** 一条消费记录（旧版 `QuotaUsageRow` 的呈现子集：模型名 / 时间 / 金额，都已格式化好） */
export interface HistoryRowView {
  readonly id: string
  /** 模型名（空的话调用方传 `accountConsumeHistory` 的文案） */
  readonly name: string
  /** 时间那一截（`2026-11-20 16:05` → `16:05`） */
  readonly time: string
  /** 已带符号的金额（旧版是 `−` + `formatCurrency`） */
  readonly amount: string
}

/** 一天一组（旧版 `groupByDay` 的结果：保序切段，不重排） */
export interface HistoryGroupView {
  readonly day: string
  readonly rows: readonly HistoryRowView[]
}

/** 上屏错误（与 QuotaPanel 同一形状，文案由调用方按 `error.i18nKey` 取好） */
export interface HistoryErrorView {
  readonly text: string
  readonly detail?: string
  readonly needLogin?: boolean
  readonly retry?: { readonly testID: string; readonly onPress: () => void }
  readonly diagnosticAction?: {
    readonly testID: string
    readonly label?: string
    readonly hasFeedback?: boolean
    readonly onPress: () => void
  }
}

/** 「加载更多」按钮（旧版 `accountConsumeHistoryMore` / 加载中换 `consumeLoadingMore`） */
export interface HistoryLoadMore {
  readonly testID: string
  readonly onPress: () => void
  readonly loading?: boolean
}

/** 列表四态：加载中 / 失败 / 空列表 / 有记录（空列表是「有数据」，不是失败） */
export type HistoryState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly error: HistoryErrorView }
  | { readonly kind: 'empty' }
  | {
      readonly kind: 'rows'
      readonly groups: readonly HistoryGroupView[]
      readonly loadMore?: HistoryLoadMore
      readonly moreError?: HistoryErrorView
    }

export interface HistoryViewProps {
  /** i18n 取值函数：key 沿用旧版（`consumeLoadingMore` / `accountConsumeHistoryEmpty` /
   *  `accountConsumeHistoryEmptyHint` / `accountConsumeHistoryMore` / `retry` / `consumeNeedLogin`） */
  readonly t: (key: string) => string
  readonly state: HistoryState
  readonly testID?: string
}

/** 失败块：同旧版 `panels.module.css:111-129` `.error` / `.errorText`（红底 + 红字 + 可重试按钮） */
const ErrorBlock = (props: { readonly error: HistoryErrorView; readonly t: (key: string) => string }): ReactNode => {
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
      {props.error.retry === undefined && props.error.diagnosticAction === undefined ? null : (
        <View style={styles.actions}>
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
          {props.error.diagnosticAction === undefined ? null : (
            <View style={styles.actionSlot}>
              <Button
                label={
                  props.error.diagnosticAction.label ??
                  props.t(props.error.diagnosticAction.hasFeedback === true ? 'wallet.reportProblem' : 'wallet.copyDiagnostic')
                }
                testID={props.error.diagnosticAction.testID}
                onPress={props.error.diagnosticAction.onPress}
                size="s"
                variant="secondary"
              />
            </View>
          )}
        </View>
      )}
    </View>
  )
}

export function HistoryView(props: HistoryViewProps): ReactNode {
  const tokens = useTokens()
  const { t, state } = props

  if (state.kind === 'loading') {
    // 对应旧版 HistoryView.tsx 加载分支 → `AccountConsume.module.css:908-914` `.recTime`
    return (
      <RNText testID={props.testID} style={[metrics.type.chip, styles.loadingText, { color: tokens.color.textSecondary }]}>
        {t('consumeLoadingMore')}
      </RNText>
    )
  }

  if (state.kind === 'failed') {
    return (
      <View testID={props.testID}>
        <ErrorBlock error={state.error} t={t} />
      </View>
    )
  }

  if (state.kind === 'empty') {
    // 空态：对应旧版 `AccountConsume.module.css:925-945` `.empty` / `.emptyMain` / `.emptySub`
    return (
      <View testID={props.testID} style={styles.empty}>
        <RNText style={[styles.emptyMain, { color: tokens.color.text }]}>{t('accountConsumeHistoryEmpty')}</RNText>
        <RNText style={[styles.emptySub, { color: tokens.color.textSecondary }]}>
          {t('accountConsumeHistoryEmptyHint')}
        </RNText>
      </View>
    )
  }

  return (
    <View testID={props.testID} style={styles.groups}>
      {state.groups.map((group, index) => (
        <View key={group.day}>
          {/* 组与组之间：通栏分隔线（`AccountConsume.module.css:438-441` `.dividerFull`） */}
          {index > 0 ? (
            <View style={[styles.dividerFull, { backgroundColor: tokens.color.borderSoft }]} />
          ) : null}
          {/* 日期分组标题（`:354-359` `.ghead`：13px/500/18px、次级色、padding 18 20 6） */}
          <RNText style={[styles.ghead, { color: tokens.color.textSecondary }]}>{group.day}</RNText>
          {group.rows.map((row, rowIndex) => (
            <View key={row.id}>
              {/* 组内行间：内缩 20 的细线（`:432-436` `.divider`） */}
              {rowIndex > 0 ? (
                <View style={[styles.divider, { backgroundColor: tokens.color.borderSoft }]} />
              ) : null}
              {/* 记录行（`:891-922` `.rec` / `.recMain` / `.recName` / `.recTime` / `.recAmount`） */}
              <View style={styles.rec}>
                <View style={styles.recMain}>
                  <RNText numberOfLines={1} ellipsizeMode="tail" style={[styles.recName, { color: tokens.color.text }]}>{row.name}</RNText>
                  <RNText numberOfLines={1} style={[styles.recTime, { color: tokens.color.textSecondary }]}>{row.time}</RNText>
                </View>
                <RNText numberOfLines={1} style={[styles.recAmount, { color: tokens.color.text }]}>{row.amount}</RNText>
              </View>
            </View>
          ))}
        </View>
      ))}
      {state.moreError === undefined ? null : <ErrorBlock error={state.moreError} t={t} />}
      {state.loadMore === undefined ? null : (
        // 动作行：沿用旧版 `panels.module.css:336-341` `.actions`（flex-wrap + margin-top 8）
        <View style={styles.actions}>
          <View style={styles.actionSlot}>
            <Button
              label={state.loadMore.loading === true ? t('consumeLoadingMore') : t('accountConsumeHistoryMore')}
              testID={state.loadMore.testID}
              onPress={state.loadMore.onPress}
              size="s"
              variant="secondary"
              disabled={state.loadMore.loading === true}
            />
          </View>
        </View>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  // 分组容器：旧版不额外给间距（分组之间只靠通栏分隔线），这里只把轴向写死
  groups: {
    flexDirection: 'column',
  },
  // 加载中一行：对应旧版 `AccountConsume.module.css:908-914` `.recTime`（13px / 18px / 次级色）
  loadingText: {
    marginTop: metrics.space.sm,
  },
  // 失败块：对应旧版 `panels.module.css:111-129` `.error` / `.errorText` / `.error > * + *`
  error: {
    marginTop: metrics.space.sm,
    paddingVertical: metrics.space.gap, // 10
    paddingHorizontal: metrics.space.md, // 12
    borderRadius: metrics.radius.panel, // 12
    gap: metrics.space.sm, // `.error > * + *` 的 8
  },
  errorText: {
    margin: 0,
  },
  // 空态容器：对应旧版 `AccountConsume.module.css:925-932` `.empty`（column / 居中 / padding 48 24）
  empty: {
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 48, // 48（无 token，旧版字面值）
    paddingHorizontal: metrics.space.xl, // 24
  },
  // 空态主文案：对应旧版 :934-938 `.emptyMain`（15px / 22px / 500）
  emptyMain: {
    fontSize: metrics.type.table.fontSize,
    lineHeight: 22,
    fontWeight: '500',
    textAlign: 'center',
  },
  // 空态副文案：对应旧版 :940-945 `.emptySub`（margin-top 6 / 13px / 18px / 次级色）
  emptySub: {
    marginTop: metrics.space.half,
    fontSize: metrics.type.caption.fontSize,
    lineHeight: 18,
    textAlign: 'center',
  },
  // 日期分组标题：对应旧版 :354-359 `.ghead`（padding 18 20 6 / 13px / 500 / 18px / 次级色）
  ghead: {
    paddingTop: metrics.space.snug, // 18
    paddingHorizontal: metrics.space.roomy, // 20
    paddingBottom: metrics.space.half,
    fontSize: metrics.type.caption.fontSize,
    lineHeight: 18,
    fontWeight: '500',
  },
  // 通栏分隔线：对应旧版 :438-441 `.dividerFull`（高 1px / 无外边距 / border-l1）
  dividerFull: {
    height: 1,
  },
  // 内缩分隔线：对应旧版 :432-436 `.divider`（高 1px / margin-left 20 / border-l1）
  divider: {
    height: 1,
    marginLeft: metrics.space.roomy, // 20
  },
  // 记录行：对应旧版 :891-897 `.rec`（居中 / space-between / padding 13px 20px）
  rec: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 13, // 13（无 token，旧版字面值）
    paddingHorizontal: metrics.space.roomy, // 20
  },
  // 左列：对应旧版 :898-900 `.recMain`（min-width 0）
  recMain: {
    flexShrink: 1,
    minWidth: 0,
  },
  // 模型名：对应旧版 :902-906 `.recName`（16px / 22px）
  recName: {
    fontSize: metrics.type.body.fontSize,
    lineHeight: 22,
  },
  // 时间：对应旧版 :908-913 `.recTime`（margin-top 2 / 13px / 18px / 次级色）
  recTime: {
    marginTop: metrics.space.xxs, // 2
    fontSize: metrics.type.caption.fontSize,
    lineHeight: 18,
  },
  // 金额：对应旧版 :915-922 `.recAmount`（不收缩 / margin-left 10 / 16px / 22px / 500）
  recAmount: {
    flexShrink: 0,
    marginLeft: metrics.space.gap, // 10
    fontSize: metrics.type.body.fontSize,
    lineHeight: 22,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
  },
  // 动作行：对应旧版 `panels.module.css:336-341` `.actions`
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
