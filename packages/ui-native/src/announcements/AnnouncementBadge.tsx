/**
 * 「公告栏」这一行右侧的**未读徽标**：一个红点 + 未读条数（旧版 `AnnouncementBadge.tsx:10-25`）。
 *
 * 只有 `count > 0` 时才画（旧版由调用方控制「没有未读就不渲染」，这里把同一条判断收进组件，
 * 免得每个调用点各写一遍）。无障碍语义给在整块上（`role="img"` + 「有 N 条未读公告」），
 * 里面的圆点和数字对读屏是装饰 —— 对应旧版 `role="img"` + `aria-label` + `aria-hidden`。
 */
import { StyleSheet, Text, View } from 'react-native'

import { testId } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'
import { ANNOUNCEMENT_LABELS_ZH, type AnnouncementLabels } from './types.js'

import { pickTokens } from '../theme/tokens.js'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

/** `w8.announcements.badge`（`testIDs.ts` 的形状约定 `w8.<area>.<element>`，area 用业务域） */
const BADGE_ID = testId('announcements', 'badge')

export interface AnnouncementBadgeProps {
  readonly count: number
  readonly labels?: AnnouncementLabels
  readonly testID?: string
}

export function AnnouncementBadge(props: AnnouncementBadgeProps) {
  const tokens = useTokens()
  const labels = props.labels ?? ANNOUNCEMENT_LABELS_ZH
  if (!(props.count > 0)) {
    return null
  }
  return (
    <View
      testID={props.testID ?? BADGE_ID}
      accessibilityRole="image"
      accessibilityLabel={labels.unreadCount(props.count)}
      style={styles.badge}
    >
      {/* 对应旧版 `Announcements.module.css:169-175` `.badgeDot`：
          `flex-shrink: 0; width: 8px; height: 8px; border-radius: 50%;
           background-color: var(--dsw-alias-state-error-primary, #ff3b30)` */}
      <View style={[styles.badgeDot, { backgroundColor: tokens.color.danger }]} />
      {/* 对应旧版 `.badgeCount`（`:177-183`）：`margin-left: 4px; font-size: 13px; line-height: 18px;
          font-variant-numeric: tabular-nums`，颜色同红点（`--dsw-alias-state-error-primary`） */}
      <Text
        style={[styles.badgeCount, { color: tokens.color.danger }]}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        {props.count}
      </Text>
    </View>
  )
}

const styles = StyleSheet.create({
  /** 对应旧版 `Announcements.module.css:164-167` `.badge`：`display: inline-flex; align-items: center` */
  badge: { flexDirection: 'row', alignItems: 'center' },
  /** `Announcements.module.css:169-175` `.badgeDot` */
  badgeDot: { flexShrink: 0, width: 8, height: 8, borderRadius: 4 },
  /** `Announcements.module.css:177-183` `.badgeCount`（`tabular-nums` → RN `fontVariant`） */
  badgeCount: { marginLeft: metrics.space.xs, fontSize: metrics.type.caption.fontSize, lineHeight: 18, fontVariant: ['tabular-nums'] },
})
