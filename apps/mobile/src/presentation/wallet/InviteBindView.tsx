/**
 * 「填写邀请人」区块的**纯渲染**（基准 `inviteBindModel.ts` 的 `InviteBindView`，#183）。
 *
 * 三态由 `inviteBindModel.inviteBindMode` 给：
 *   · `hidden` → 一个节点都不渲染（DOM 里没有任何 `invite-bind-*`）；
 *   · `bound`  → 只读：「已绑定邀请人」+ 「邀请关系已建立，不能修改」，**不显示邀请人任何个人信息**；
 *   · `form`   → 说明句 + 输入框 + 「提交」（提交中文案换「提交中…」且置灰）+ 失败红块（`role=alert`）。
 *
 * 样式沿用同目录 `InvitePanel.tsx` / `EmailBindPanel.tsx` 已对着基准 `panels.module.css` 还原好的那几块
 * （`.guide` / `.hint` / `.createRow` / `.input` / `.error`），不另起一套。
 */
import type { ReactNode } from 'react'
import { StyleSheet, Text as RNText, TextInput, View } from 'react-native'

import { Button, pickTokens, useTokens, useUiTheme } from '@jingluo/ui-native'

import type { InviteBindMode, InviteBindState } from './inviteBindModel.js'

const metrics = pickTokens('light')

/** testID 用基准字面量（对外契约） */
export const INVITE_BIND_FORM_TEST_ID = 'invite-bind-form'
export const INVITE_BIND_DONE_TEST_ID = 'invite-bind-done'
export const INVITE_BIND_INPUT_TEST_ID = 'invite-bind-input'
export const INVITE_BIND_SUBMIT_TEST_ID = 'invite-bind-submit'
export const INVITE_BIND_ERROR_TEST_ID = 'invite-bind-error'

export interface InviteBindViewProps {
  readonly t: (key: string) => string
  readonly mode: InviteBindMode
  readonly state: InviteBindState
  readonly onDraft: (value: string) => void
  readonly onSubmit: () => void
}

export function InviteBindView(props: InviteBindViewProps): ReactNode {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const { t, mode, state } = props
  if (mode === 'hidden') {
    return null
  }
  if (mode === 'bound') {
    return (
      <View
        testID={INVITE_BIND_DONE_TEST_ID}
        style={[
          styles.guide,
          isLiquidGlass
            ? {
                backgroundColor: isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(255, 255, 255, 0.62)',
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: isDark ? 'rgba(216, 230, 255, 0.14)' : 'rgba(15, 23, 42, 0.07)',
              }
            : { backgroundColor: tokens.color.bgLayer3 },
        ]}
      >
        <RNText style={[styles.guideTitle, { color: tokens.color.text }]}>{t('inviteBindDone')}</RNText>
        <RNText style={[metrics.type.caption, styles.hint, { color: tokens.color.textMuted }]}>
          {t('inviteBindDoneHint')}
        </RNText>
      </View>
    )
  }
  return (
    <View testID={INVITE_BIND_FORM_TEST_ID}>
      <RNText style={[metrics.type.caption, styles.hint, { color: tokens.color.textMuted }]}>
        {t('inviteBindHint')}
      </RNText>
      <View style={styles.createRow}>
        <TextInput
          testID={INVITE_BIND_INPUT_TEST_ID}
          value={state.draft}
          onChangeText={props.onDraft}
          placeholder={t('inviteBindPlaceholder')}
          placeholderTextColor={tokens.color.textMuted}
          accessibilityLabel={t('inviteBindLabel')}
          autoCapitalize="characters"
          autoComplete="off"
          autoCorrect={false}
          spellCheck={false}
          editable={!state.busy}
          style={[
            styles.input,
            isLiquidGlass
              ? {
                  borderWidth: StyleSheet.hairlineWidth,
                  borderRadius: 12,
                  borderColor: isDark ? 'rgba(216, 230, 255, 0.18)' : 'rgba(15, 23, 42, 0.10)',
                  backgroundColor: isDark ? 'rgba(255, 255, 255, 0.065)' : 'rgba(255, 255, 255, 0.78)',
                  color: tokens.color.text,
                }
              : { borderColor: tokens.color.border, backgroundColor: tokens.color.bg, color: tokens.color.text },
          ]}
        />
        <View style={styles.actionSlot}>
          <Button
            label={t(state.busy ? 'inviteBindSubmitting' : 'inviteBindSubmit')}
            testID={INVITE_BIND_SUBMIT_TEST_ID}
            onPress={props.onSubmit}
            size="s"
            variant="primary"
            disabled={state.busy}
          />
        </View>
      </View>
      {state.errorKey === null ? null : (
        <View
          testID={INVITE_BIND_ERROR_TEST_ID}
          accessibilityRole="alert"
          style={[styles.error, { backgroundColor: tokens.color.hoverDanger }]}
        >
          <RNText style={[metrics.type.chip, styles.errorText, { color: tokens.color.danger }]}>
            {t(state.errorKey)}
          </RNText>
        </View>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  // 引导块：对应 `InvitePanel.tsx` `.guide`（基准 panels.module.css:97-102）
  guide: {
    marginTop: metrics.space.sm,
    padding: metrics.space.md,
    borderRadius: metrics.radius.panel,
  },
  guideTitle: {
    fontSize: metrics.type.ui.fontSize,
    lineHeight: 22,
    fontWeight: '600',
  },
  // 说明行：`.hint`（:83-88）
  hint: {
    marginTop: metrics.space.half,
  },
  // 输入行：`.createRow`（:273-280）
  createRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    marginTop: metrics.space.sm,
  },
  // 输入框：`.input`（:296-311）+ 行内 `flex: 1 1 140px`（:282-284）
  input: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 140,
    minWidth: 0,
    minHeight: metrics.control.height.l,
    marginVertical: metrics.space.xs,
    marginRight: metrics.space.sm,
    paddingVertical: metrics.space.sm,
    paddingHorizontal: metrics.space.gap,
    borderWidth: 1,
    borderRadius: metrics.radius.md,
    fontSize: metrics.type.ui.fontSize,
  },
  // 提交按钮：行内最后一项，不带右外边距（基准 `.createRow` 里按钮紧贴行尾；实测带 8px 会把输入框挤窄 8px）
  actionSlot: {
    marginTop: metrics.space.half,
  },
  // 失败块：`.error` / `.errorText`（:111-125）
  error: {
    marginTop: metrics.space.sm,
    paddingVertical: metrics.space.gap,
    paddingHorizontal: metrics.space.md,
    borderRadius: metrics.radius.panel,
  },
  errorText: {
    margin: 0,
  },
})
