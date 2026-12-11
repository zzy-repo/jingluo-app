/**
 * 失败状态。必须给「错误码 + 是否可重试」，不许只给一句「出错了」。
 *
 * 为什么：
 *   1. 可重试与不可重试要长得不一样 —— 不可重试时重试按钮**不渲染**（而不是点了没反应）；
 *   2. 错误码要能选中复制，用户反馈问题时的第一手证据就在这里；
 *   3. 文案由上层（i18n + ViewModel）给，组件不拼中文句子，否则双端文案必然分叉。
 *
 * 可操作出口与折叠区（Issue #118 后续）：
 *   基准那条红色提示条上，除了「重试」还按失败档位给「打开设置 / 更换 API Key / 去充值 /
 *   复制诊断信息」，并把上游原文折在 `<details>` 里（`AssistantMessage.tsx:154-289`）。
 *   本组件只负责**画**：给什么出口、什么条件下给，全部由上层（`chatErrorText.ts` 那张表）决定；
 *   一个都不传时不渲染任何按钮，与改前的卡片完全一致（既有调用方零影响）。
 */
import { useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'

import { TEST_IDS } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'
import { Button } from './Button.js'
import { AppText } from './Text.js'

/** 卡片上的一个可操作出口（文案由上层给，这里只画按钮） */
export interface ErrorStateAction {
  readonly label: string
  readonly onPress: () => void
  /** 稳定 testID（验收脚本按它点，不比文案；`Button` 要求必填） */
  readonly testID: string
}

/** 折叠区里的上游原文（默认收起，用户主动展开才看到） */
export interface ErrorStateUpstream {
  /** 开关文案（旧版 `upstreamDetailToggle`「查看上游原文」） */
  readonly label: string
  /** 上游原文（服务层已截断并脱敏） */
  readonly text: string
  /** 开关的稳定 testID（验收脚本按它展开折叠区） */
  readonly testID: string
}

export interface ErrorStateProps {
  readonly title: string
  readonly description?: string
  /** 稳定错误码（如 DATA_PROTECTION_BACKUP_FAILED），给用户和工单用 */
  readonly code?: string
  readonly retryable: boolean
  readonly retryLabel?: string
  readonly onRetry?: () => void
  /** 可操作出口（打开设置 / 更换 API Key / 去充值 / 复制诊断信息…），一个都不给就不渲染 */
  readonly actions?: readonly ErrorStateAction[]
  /** 上游原文折叠区；不给就不渲染 */
  readonly upstream?: ErrorStateUpstream
  readonly testID?: string
}

export function ErrorState(props: ErrorStateProps) {
  const tokens = useTokens()
  // 折叠开合：基准是 `<details>` 自己持状态（无受控方），这里同口径自持
  const [upstreamOpen, setUpstreamOpen] = useState(false)
  const canRetry = props.retryable && props.onRetry !== undefined
  const actions = props.actions ?? []
  const upstream = props.upstream
  return (
    <View
      testID={props.testID ?? TEST_IDS.common.errorState}
      accessibilityRole="alert"
      style={[
        styles.wrap,
        {
          backgroundColor: tokens.color.dangerBg,
          borderColor: tokens.color.danger,
          borderRadius: tokens.radius.md,
          padding: tokens.space.lg,
          gap: tokens.space.sm,
        },
      ]}
    >
      <AppText variant="bodyStrong" tone="danger" accessibilityRole="header">
        {props.title}
      </AppText>
      {props.description !== undefined ? (
        <AppText variant="body" tone="secondary" selectable>
          {props.description}
        </AppText>
      ) : null}
      {props.code !== undefined ? (
        <AppText variant="mono" tone="muted" selectable>
          {props.code}
        </AppText>
      ) : null}
      {actions.length === 0 ? null : (
        <View style={[styles.actions, { gap: tokens.space.sm }]}>
          {actions.map((action) => (
            <Button
              key={action.testID}
              testID={action.testID}
              label={action.label}
              variant="secondary"
              onPress={action.onPress}
            />
          ))}
        </View>
      )}
      {upstream === undefined ? null : (
        <View style={[styles.upstream, { gap: tokens.space.xs }]}>
          <Pressable
            testID={upstream.testID}
            accessibilityRole="button"
            accessibilityState={{ expanded: upstreamOpen }}
            onPress={() => setUpstreamOpen((previous) => !previous)}
          >
            <AppText variant="caption" tone="secondary">
              {upstream.label}
            </AppText>
          </Pressable>
          {upstreamOpen ? (
            <AppText variant="mono" tone="muted" selectable>
              {upstream.text}
            </AppText>
          ) : null}
        </View>
      )}
      {canRetry ? (
        <Button
          testID={TEST_IDS.common.errorStateRetry}
          label={props.retryLabel ?? 'retry'}
          variant="secondary"
          onPress={props.onRetry ?? (() => undefined)}
        />
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: {
    borderWidth: 1,
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
  },
  upstream: {
    width: '100%',
  },
})
