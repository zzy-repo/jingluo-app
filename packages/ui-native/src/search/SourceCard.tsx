/**
 * 搜索结果卡片：站点图标 + 站点名 + 分隔线 + 日期（元数据行）、标题（2 行截断）、摘要（2 行截断）。
 *
 * 旧 Web 版只读真源：`src/components/search/SourceCard.tsx`（29 行）+ `SourceCard.module.css`（72 行）。
 * 逐属性搬运，每个样式块注明「对应旧版 <文件>:<行号> <选择器>」。
 *
 * 两处必须说清的结构差异：
 *   1. **元数据行在标题上方**，不在底部。真源 `SourceCard.tsx:19-24` 先渲染 `.meta`，
 *      再 `:25` 的 `.title`、`:26` 的 `.snippet`。（任务描述写的是「底部站点行」，按真源搬。）
 *   2. **卡片本身没有 padding / 圆角 / 边框**。真源 `.card`（`SourceCard.module.css:5-9`）只有
 *      `display: flex; flex-direction: column; cursor: pointer`；`padding: 12px` /
 *      `border-radius: 12px` / `margin-bottom: 6px` 来自 SearchPanel 的 `.item`
 *      （`SearchPanel.module.css:46-55`），这里落成 `variant='panelItem'`，由 SearchPanel 使用。
 *      真源整套卡片没有任何描边（旧版 #47「无边设计」），所以「卡片边框」无属性可搬。
 *
 * 面板里字体会被压一档：SearchPanel 的 `.content` 通过 CSS 变量覆写（`SearchPanel.module.css:34-44`）：
 *   `--search-view-card-meta-font: var(--dsw-font-xs-13)` → 13px/20px（**字重回落 400**：
 *   `font` 简写里没写 weight，按 CSS 规则重置为 normal）
 *   `--search-view-card-meta-padding-top: 2px`
 *   `--search-view-card-secondary-color: var(--dsw-alias-label-tertiary)`
 *   `--search-view-card-title-font: 500 14px/22px`
 * 所以 dense 与 standalone 是两套字号 + 两档次级色，不是同一个样式换个尺寸。
 */
import { useState } from 'react'
import { Linking, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native'

import { SiteLogo } from './SiteLogo.js'
import { itemTestId } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'

import { pickTokens } from '../theme/tokens.js'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

/**
 * 旧版 `Source`（`src/services/chat/view.ts:17-28`）里 SourceCard 消费的那 6 个字段。
 *
 * 为什么不直接 import 旧版的类型：那是 Web 树的模块（`services/chat/view.js`），RN 侧没有它；
 * 这里只保留渲染需要的字段，字段名逐字对齐，屏幕层可以直接把领域对象透传进来。
 */
export interface SourceCardSource {
  readonly url: string
  readonly title: string
  /** 服务端站点名，缺失时旧版用域名兜底（`view.ts:22` 注释） */
  readonly siteName?: string | null
  /** RFC 3339 或爬虫原始日期；`null` 不显示（`view.ts:23`） */
  readonly publishedAt?: string | null
  /** 明文摘要；`null` 时整块不渲染（`SourceCard.tsx:26`） */
  readonly snippet?: string | null
  readonly siteIcon?: string | null
}

export type SourceCardVariant = 'standalone' | 'panelItem'

export interface SourceCardProps {
  readonly source: SourceCardSource
  /**
   * `standalone`（默认）= 旧版 `.card` 的裸卡片，间距/底色由调用方决定；
   * `panelItem` = 叠上 SearchPanel 的 `.item`（padding 12 / 圆角 12 / 下边距 6 / hover 底）
   * + `.content` 的字体覆写（13/20 元数据、14/22 标题、tertiary 次级色）。
   */
  readonly variant?: SourceCardVariant
  /** 点卡片。旧版是 `<a href target="_blank">`（`SourceCard.tsx:17`）；不给就用 Linking 打开 */
  readonly onPress?: (url: string) => void
  readonly style?: StyleProp<ViewStyle>
  readonly testID?: string
}

const pad2 = (value: number): string => String(value).padStart(2, '0')

/**
 * 日期 → `YYYY/MM/DD`；解析不了就原样显示（旧版 `SourceCard.tsx:8`：
 * `formatDate(value, '/') ?? value`，`formatDate` 见 `src/utils/format.ts:8-17`）。
 */
const formatPublishedAt = (value: string | null | undefined): string => {
  if (value == null || value === '') {
    return ''
  }
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return value
  }
  return `${pad2(date.getFullYear())}/${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}`
}

/** 元数据行字号：旧版 `.meta` 的 `font` 兜底值 `500 12px/17px`（`SourceCard.module.css:16`） */
const META_STANDALONE = { fontSize: metrics.type.micro.fontSize, lineHeight: 17, fontWeight: '500' as const }
/** 标题字号：旧版 `.title` 的 `font` 兜底值 `500 16px/25px`（`SourceCard.module.css:49`） */
const TITLE_STANDALONE = { fontSize: metrics.type.body.fontSize, lineHeight: 25, fontWeight: '500' as const }

/** 旧版 `.siteIcon { width: 18px; height: 18px }`（`SourceCard.module.css:19-23`） */
const SITE_ICON_SIZE = 18

/** 旧版 `.meta { gap: 6px }`（`SourceCard.module.css:14`） */
const META_GAP = 6
/** 旧版 `.title { margin-top: 6px }`（`SourceCard.module.css:47`） */
const TITLE_MARGIN_TOP = 6
/** 旧版 `.snippet { margin-top: 6px }`（`SourceCard.module.css:58`） */
const SNIPPET_MARGIN_TOP = 6
/** 旧版 `.divider { width: 1px; height: 12px; margin: 0 3px }`（`SourceCard.module.css:32-37`） */
const DIVIDER_WIDTH = 1
const DIVIDER_HEIGHT = 12
const DIVIDER_MARGIN = 3
/** 旧版 `.item { margin-bottom: 6px; padding: 12px; border-radius: 12px }`（`SearchPanel.module.css:47-49`） */
const ITEM_MARGIN_BOTTOM = 6
const ITEM_PADDING = 12
const ITEM_RADIUS = 12

export function SourceCard(props: SourceCardProps) {
  const tokens = useTokens()
  const [hovered, setHovered] = useState(false)
  const dense = props.variant === 'panelItem'
  const source = props.source
  const date = formatPublishedAt(source.publishedAt)

  // `.content` 把次级色覆写成 `--dsw-alias-label-tertiary`（`SearchPanel.module.css:37`），
  // 裸卡片用 `.meta` / `.date` 自己的 `--dsw-alias-label-secondary`（`SourceCard.module.css:29` / `:42`）
  const secondaryColor = dense ? tokens.color.textMuted : tokens.color.textSecondary
  const metaType = dense ? tokens.type.chip : META_STANDALONE
  const titleType = dense ? tokens.type.uiStrong : TITLE_STANDALONE

  const open = () => {
    if (props.onPress !== undefined) {
      props.onPress(source.url)
      return
    }
    // 旧版 `<a href={source.url} target="_blank" rel="noreferrer">`：RN 交给系统浏览器
    void Linking.openURL(source.url).catch(() => undefined)
  }

  return (
    <Pressable
      testID={props.testID ?? itemTestId('search', 'sourceCard', source.url)}
      onPress={open}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      accessibilityRole="link"
      accessibilityLabel={source.title}
      style={[
        // 对应旧版 `SourceCard.module.css:5-9` `.card`：
        //   display: flex / flex-direction: column / cursor: pointer
        // （`cursor: pointer` 在 RN 无对应属性；按压反馈由 Pressable 承担）
        styles.card,
        dense
          ? [
              // 对应旧版 `SearchPanel.module.css:46-55` `.item`：
              // margin-bottom: 6px / padding: 12px / border-radius: 12px /
              // transition: background-color var(--ds-transition-duration) var(--ds-ease-in-out)
              // （**gap**：RN 无 CSS transition，按下/悬停即时切换，200ms 缓入缓出走 tokens.motion）
              {
                padding: ITEM_PADDING,
                borderRadius: ITEM_RADIUS,
                marginBottom: ITEM_MARGIN_BOTTOM,
                // `&:hover { background: var(--dsw-alias-interactive-bg-hover) }`（`:52-54`）
                // 触屏没有 hover → 按下态给同一档底色（RN-Web / 指针设备仍走 onHoverIn）
                backgroundColor: hovered ? tokens.color.interactiveHover : 'transparent',
              },
            ]
          : null,
        props.style,
      ]}
    >
      {/* 对应旧版 `SourceCard.module.css:11-17` `.meta`：
          display: flex / align-items: center / gap: 6px /
          padding-top: <面板里 2px，裸卡片 0> / font: 500 12px/17px */}
      <View
        style={[
          styles.meta,
          {
            gap: META_GAP,
            // `--search-view-card-meta-padding-top: 2px`（`SearchPanel.module.css:36`）
            paddingTop: dense ? 2 : 0,
          },
        ]}
      >
        <SiteLogo url={source.siteIcon ?? null} size={SITE_ICON_SIZE} />
        {source.siteName != null && source.siteName !== '' ? (
          /* 对应旧版 `.siteName`（`SourceCard.module.css:25-30`）：
             overflow: hidden / text-overflow: ellipsis / white-space: nowrap / color: secondary
             旧版靠 flex 默认的 `flex-shrink: 1` 让站点名先被压缩，RN 默认是 0 → 必须显式给 1，
             否则长站点名会把日期挤出卡片。 */
          <Text numberOfLines={1} ellipsizeMode="tail" style={[metaType, styles.siteName, { color: secondaryColor }]}>
            {source.siteName}
          </Text>
        ) : null}
        {source.siteName != null && source.siteName !== '' && date !== '' ? (
          /* 对应旧版 `.divider`（`SourceCard.module.css:32-37`）：1×12、margin 0 3px、
             底色 `--dsw-alias-border-l3`（theme.css:129 / 暗色 theme.css:182） */
          <View
            style={{
              width: DIVIDER_WIDTH,
              height: DIVIDER_HEIGHT,
              marginHorizontal: DIVIDER_MARGIN,
              backgroundColor: tokens.color.borderStrong,
            }}
          />
        ) : null}
        {date !== '' ? (
          /* 对应旧版 `.date`（`SourceCard.module.css:39-43`）：flex-shrink: 0 / font-weight: 400 /
             color: secondary（这个 400 会盖掉 `.meta` 的 500） */
          <Text style={[metaType, styles.date, { fontWeight: '400', color: secondaryColor }]}>{date}</Text>
        ) : null}
      </View>

      {/* 对应旧版 `.title`（`SourceCard.module.css:45-54`）：
          margin-top: 6px / font: 500 16px/25px / color: --dsw-alias-label-primary /
          -webkit-line-clamp: 2 → RN `numberOfLines={2}`
          （旧版 `display: -webkit-box` 只为 line-clamp 服务，RN 用原生截断等价替换） */}
      <Text
        numberOfLines={2}
        ellipsizeMode="tail"
        style={[titleType, { marginTop: TITLE_MARGIN_TOP, color: tokens.color.text }]}
      >
        {source.title}
      </Text>

      {source.snippet != null && source.snippet !== '' ? (
        /* 对应旧版 `.snippet`（`SourceCard.module.css:56-66`）：
           margin-top: 6px / font-size: 13px / line-height: 20px /
           color: secondary / line-clamp: 2 */
        <Text
          numberOfLines={2}
          ellipsizeMode="tail"
          style={[
            tokens.type.chip,
            {
              marginTop: SNIPPET_MARGIN_TOP,
              color: secondaryColor,
            },
          ]}
        >
          {source.snippet}
        </Text>
      ) : null}
    </Pressable>
  )
}

const styles = StyleSheet.create({
  // 对应旧版 `SourceCard.module.css:5-9` `.card`
  card: {
    flexDirection: 'column',
  },
  // 对应旧版 `SourceCard.module.css:25-30` `.siteName`：可收缩（否则日期被挤出）
  siteName: {
    flexShrink: 1,
  },
  // 对应旧版 `SourceCard.module.css:39-43` `.date`：`flex-shrink: 0`
  date: {
    flexShrink: 0,
  },
  // 对应旧版 `SourceCard.module.css:11-17` `.meta`：flex 行 + 垂直居中
  meta: {
    flexDirection: 'row',
    alignItems: 'center',
  },
})
