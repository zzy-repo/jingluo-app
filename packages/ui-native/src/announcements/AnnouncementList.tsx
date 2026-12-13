/**
 * 「公告栏」列表（旧版 `AnnouncementList.tsx` + `Announcements.module.css:7-160 / 232-265`）。
 *
 * 每条：**未读红点 + 重要感叹号 + 标题（未读 600）+ 相对时间 + 正文摘要（3 行截断，可展开）
 * + 未读条目底部右对齐的「已读」胶囊按钮**。
 *
 * 旧版的左右内边距不在这里写：卡片由设置页的 `.card`（`padding: 0 16px`）给，条目只在卡片内排布
 * （`Announcements.module.css:1-5` 的注释就是这个意思）。所以本组件的 `list` 只有上下 4。
 *
 * 状态只有「展开 / 收起」这一份纯视图状态；已读与否由 `item.read` 给，点「已读」回调给调用方
 * （业务层的 `features/announcements.markRead`），组件不自己改数据。
 */
import { useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native'

import { liquidGlassRimStyle, useGlassControlSheen } from '../components/GlassSurface.js'
import { IconWarningOutline16 } from '../icons/index.js'
import { itemTestId, testId } from '../testIDs.js'
import { useTokens, useUiTheme } from '../theme/useTokens.js'
import {
  ANNOUNCEMENT_LABELS_ZH,
  COLLAPSIBLE_MIN_LENGTH,
  formatAnnouncementTime,
  type AnnouncementLabels,
  type AnnouncementView,
} from './types.js'

import { pickTokens } from '../theme/tokens.js'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

const LIST_ID = testId('announcements', 'list')
const EMPTY_ID = testId('announcements', 'empty')
const UNREAD_DOT_ID = testId('announcements', 'unreadDot')
const MARK_READ_ID = testId('announcements', 'markRead')

export interface AnnouncementListProps {
  readonly items: readonly AnnouncementView[]
  readonly labels?: AnnouncementLabels
  /** 相对时间的基准（默认 `Date.now()`；用例里传固定值可断言） */
  readonly now?: number
  /** 点某条「已读」 */
  readonly onMarkRead?: (id: string) => void
  readonly testID?: string
}

export function AnnouncementList(props: AnnouncementListProps) {
  const tokens = useTokens()
  const labels = props.labels ?? ANNOUNCEMENT_LABELS_ZH
  const now = props.now ?? Date.now()
  // 空态：远程列表「今天没有公告」是常态（首次拉取在飞 / 拉取失败且无缓存时也会短暂命中），
  // 所以这一支必须画「暂无公告」，而不是一张空卡片（旧 `AnnouncementList.tsx:54-64`）。
  if (props.items.length === 0) {
    return (
      <View testID={props.testID ?? LIST_ID} style={styles.list}>
        <Text testID={EMPTY_ID} style={[styles.empty, { color: tokens.color.textMuted }]}>
          {labels.empty}
        </Text>
      </View>
    )
  }
  return (
    <View testID={props.testID ?? LIST_ID} style={styles.list}>
      {props.items.map((item, index) => (
        <AnnouncementRow
          key={item.id}
          item={item}
          labels={labels}
          now={now}
          // 旧版 `.item + .item`（`:26-28`）只给后面的条目加分隔线
          dividerBefore={index > 0}
          {...(props.onMarkRead === undefined ? {} : { onMarkRead: props.onMarkRead })}
        />
      ))}
    </View>
  )
}

/** 单条公告：标题行（红点 / 重要标记 / 标题 / 相对时间）+ 正文摘要 + 未读时的「已读」按钮 */
function AnnouncementRow(props: {
  readonly item: AnnouncementView
  readonly labels: AnnouncementLabels
  readonly now: number
  readonly dividerBefore: boolean
  readonly onMarkRead?: (id: string) => void
}) {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const readSheen = useGlassControlSheen(isDark, 'clear')
  const { item, labels } = props
  // 太长的正文 / 带换行的正文才给「展开全文」——短公告三行就放得下，多一个开关只是噪音
  // （旧 `AnnouncementList.tsx:78`）。
  const collapsible = item.body.length > COLLAPSIBLE_MIN_LENGTH || item.body.includes('\n')
  return (
    <View
      testID={itemTestId('announcements', 'item', item.id)}
      style={[
        styles.item,
        props.dividerBefore ? { borderTopWidth: 1, borderTopColor: tokens.color.borderThin } : null,
      ]}
    >
      {/* 旧版 `.itemHead`（`:30-33`）：`display: flex; align-items: flex-start` */}
      <View style={styles.itemHead}>
        {item.read ? null : (
          // 旧版 `.unreadDot`（`:36-45`）：8×8 实心圆、`margin-top: 7px`（与 22px 行高的首行居中）、
          // `margin-right: 6px`、色 `--dsw-alias-state-error-primary`
          <View
            testID={UNREAD_DOT_ID}
            accessibilityRole="image"
            accessibilityLabel={labels.unread}
            style={[styles.unreadDot, { backgroundColor: tokens.color.danger }]}
          />
        )}
        {item.level === 'important' ? (
          // 旧版 `.importantMark`（`:48-63`）：16×16 内联盒、`margin-top: 3px`、`margin-right: 4px`、
          // 颜色与红点同源，内部 `svg { width: 16px; height: 16px }`
          <View
            accessibilityRole="image"
            accessibilityLabel={labels.important}
            style={styles.importantMark}
          >
            <IconWarningOutline16 size={16} color={tokens.color.danger} />
          </View>
        ) : null}
        {/* 旧版 `.itemTitle`（`:65-75`）+ `.itemTitleUnread`（`:78-80`）：
            `flex: 1 1 auto; min-width: 0; font-weight: 400; font-size: 15px; line-height: 22px`；
            未读时字重 600。`word-break / overflow-wrap` 由 RN 的 Text 默认换行承担。 */}
        <Text
          style={[
            styles.itemTitle,
            { color: tokens.color.text, fontWeight: item.read ? '400' : '600' },
          ]}
        >
          {item.title}
        </Text>
        {/* 旧版 `.itemTime`（`:82-91`）：`margin-left: 8px; font-size: 12px; line-height: 18px;
            margin-top: 2px; white-space: nowrap`，色 `--dsw-alias-label-tertiary` */}
        <Text style={[styles.itemTime, { color: tokens.color.textMuted }]}>
          {formatAnnouncementTime(item.publishedAt, props.now, labels)}
        </Text>
      </View>

      <AnnouncementBody body={item.body} collapsible={collapsible} labels={labels} />

      {item.read ? null : (
        // 旧版 `.itemActions`（`:233-237`）：`display: flex; justify-content: flex-end; margin-top: 6px`
        <View style={styles.itemActions}>
          <Pressable
            testID={MARK_READ_ID}
            accessibilityRole="button"
            accessibilityLabel={labels.markRead}
            onPress={() => props.onMarkRead?.(item.id)}
            style={({ pressed }) => [
              styles.itemReadButton,
              isLiquidGlass
                ? [
                    {
                      overflow: 'hidden',
                      backgroundColor: pressed
                        ? (isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.085)')
                        : (isDark ? 'rgba(255, 255, 255, 0.075)' : 'rgba(0, 0, 0, 0.045)'),
                    },
                    liquidGlassRimStyle(isDark, 'control'),
                  ]
                : {
                    borderColor: tokens.color.border,
                    backgroundColor: pressed ? tokens.color.interactiveHover : tokens.color.bgElevated,
                  },
            ]}
          >
            {isLiquidGlass ? readSheen : null}
            <Text style={[styles.itemReadButtonText, { color: tokens.color.text }]}>{labels.markRead}</Text>
          </Pressable>
        </View>
      )}
    </View>
  )
}

/** 正文摘要：默认 3 行截断（旧版靠 `-webkit-line-clamp: 3`，RN 用 `numberOfLines`） */
function AnnouncementBody(props: {
  readonly body: string
  readonly collapsible: boolean
  readonly labels: AnnouncementLabels
}) {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const [expanded, setExpanded] = useState(false)
  const { height } = useWindowDimensions()
  // 展开后自己滚，别把整页顶长：旧版 `.itemBodyExpanded`（`:147-152`）`max-height: 40vh`
  const expandedMaxHeight = Math.round(height * 0.4)
  const bodyStyle = [styles.itemBody, { color: tokens.color.textSecondary }]

  if (!props.collapsible) {
    return <Text style={bodyStyle}>{props.body}</Text>
  }
  return (
    // 旧版 `.itemBodyButton`（`:94-122`）：整块就是一个按钮（`width: 100%; margin-top: 4px;
    // padding: 0; border: 0; background: none; text-align: left`）。它那三段
    // `:focus / :focus-visible` 的 2px 焦点环（`:107-121`）在 RN 没有键盘焦点 —— 见 gaps。
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      onPress={() => setExpanded((prev) => !prev)}
      style={styles.itemBodyButton}
    >
      {expanded ? (
        <ScrollView
          style={{ maxHeight: expandedMaxHeight }}
          nestedScrollEnabled
          scrollEnabled
          // `overscroll-behavior-y: contain` / `touch-action: pan-y` 由 RN 的 ScrollView 行为承接
        >
          <Text style={bodyStyle}>{props.body}</Text>
        </ScrollView>
      ) : (
        <Text numberOfLines={3} style={bodyStyle}>
          {props.body}
        </Text>
      )}
      {/* 旧版 `.itemToggle`（`:154-160`）：`margin-top: 2px; font-size: 12px; line-height: 18px`，
          色 `--dsw-alias-brand-text` */}
      <Text style={[styles.itemToggle, { color: isLiquidGlass ? tokens.color.text : tokens.color.brandText, fontWeight: isLiquidGlass ? '500' : '400' }]}>
        {expanded ? props.labels.collapse : props.labels.expand}
      </Text>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  /** 对应旧版 `Announcements.module.css:7-11` `.list`：`display: flex; flex-direction: column; padding: 4px 0` */
  list: { flexDirection: 'column', paddingVertical: metrics.space.xs },
  /** 对应旧版 `:13-19` `.empty`：`padding: 18px 0; font-size: 14px; line-height: 22px; text-align: center` */
  empty: { paddingVertical: metrics.space.snug, fontSize: metrics.type.ui.fontSize, lineHeight: 22, textAlign: 'center' },
  /** 对应旧版 `:21-23` `.item`：`padding: 14px 0`（`:26-28` 的分隔线在渲染处按序号加） */
  item: { paddingVertical: metrics.space.tight },
  /** 对应旧版 `:30-33` `.itemHead` */
  itemHead: { flexDirection: 'row', alignItems: 'flex-start' },
  /** 对应旧版 `:36-45` `.unreadDot` */
  unreadDot: { flexShrink: 0, width: 8, height: 8, marginTop: 7, marginRight: metrics.space.half, borderRadius: 4 },
  /** 对应旧版 `:48-63` `.importantMark` */
  importantMark: {
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    width: 16,
    height: 16,
    marginTop: 3,
    marginRight: metrics.space.xs,
  },
  /** 对应旧版 `:65-75` `.itemTitle`（字重按已读/未读在渲染处取 400 / 600） */
  itemTitle: { flex: 1, minWidth: 0, fontSize: metrics.type.table.fontSize, lineHeight: 22 },
  /** 对应旧版 `:82-91` `.itemTime` */
  itemTime: { flexShrink: 0, marginLeft: metrics.space.sm, marginTop: metrics.space.xxs, fontSize: metrics.type.micro.fontSize, lineHeight: 18 },
  /** 对应旧版 `:94-122` `.itemBodyButton`（宽度 100% / 上边距 4 / 无内边距无边框无底色） */
  itemBodyButton: { width: '100%', marginTop: metrics.space.xs, padding: 0 },
  /** 对应旧版 `:124-134` `.itemBody`：`font-size: 13px; line-height: 20px`，`pre-wrap` 由 Text 自然保留换行 */
  itemBody: { fontSize: metrics.type.caption.fontSize, lineHeight: 20 },
  /** 对应旧版 `:154-160` `.itemToggle` */
  itemToggle: { marginTop: metrics.space.xxs, fontSize: metrics.type.micro.fontSize, lineHeight: 18 },
  /** 对应旧版 `:233-237` `.itemActions` */
  itemActions: { flexDirection: 'row', justifyContent: 'flex-end', marginTop: metrics.space.half },
  /**
   * 对应旧版 `:241-256` `.itemReadButton`：`display: inline-flex; align-items: center;
   * justify-content: center; min-height: 32px; padding: 0 14px; border: 1px solid;
   * border-radius: 999px; font-size: 13px; line-height: 18px`。
   * `transition: background-color .15s ease, border-color .15s ease`（`:255`）RN 没有过渡态 —— 见 gaps。
   */
  itemReadButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 32,
    paddingHorizontal: metrics.space.tight,
    borderWidth: 1,
    borderRadius: 999,
  },
  itemReadButtonText: { fontSize: metrics.type.caption.fontSize, lineHeight: 18 },
})
