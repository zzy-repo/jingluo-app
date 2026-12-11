/**
 * 站点图标（圆形）与「前 4 个站点重叠缩略图」。
 *
 * 旧 Web 版只读真源：`src/components/search/SiteLogo.tsx`（51 行）+ `SiteLogo.module.css`（51 行）。
 * 三态行为照抄旧版 `FallbackImage`（`src/components/search/FallbackImage.tsx:7-48`）：
 * loading 显示骨架层 → loaded 显示 `<img>` → error / src 为空显示 fallback。
 * 旧版靠 `key={url ?? ''}`（`SiteLogo.tsx:19`）在 url 变化时**重挂载**以重置三态，
 * 这里用同一个技巧：外层壳只负责 `key`，状态在 `SiteLogoImage` 里。
 *
 * 与任务描述有一处偏差（按真源实现，已写进 gaps）：真源的兜底内容是**链接图标**
 * `IconLinkOutline14`（`SiteLogo.tsx:21`），不是首字母。两种都实现了：
 *   · 不传 `fallbackLabel` → 走真源的链接图标；
 *   · 传了 `fallbackLabel`（一般传站点名）→ 渲染首字母占位，字号/上色沿用 `.fallback` 的
 *     `--dsw-alias-label-tertiary` 与 70% 占位比例。
 */
import { useState } from 'react'
import { Image, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native'

import { IconLinkOutline14 } from '../icons/index.js'
import { itemTestId, testId } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'

/**
 * 默认直径 18：旧版 `SiteLogo.module.css` 自己**不设尺寸**，尺寸来自调用方类名 ——
 * SourceCard 的 `.siteIcon`（`SourceCard.module.css:19-23` = 18×18）是最常见的那一处。
 */
const DEFAULT_SIZE = 18

/** 兜底图标 / 占位内容占圆的 70%：旧版 `.fallback svg { width: 70%; height: 70% }`（`SiteLogo.module.css:26-29`） */
const FALLBACK_RATIO = 0.7

/**
 * 首字母占位的字号比例（**RN 侧新增，旧版无此态**）：按圆的 60% 给，比图标 70% 略小，
 * 否则单字会顶满圆边。
 */
const LETTER_RATIO = 0.6

/** 缩略图重叠量：旧版 `.thumbnail { margin-left: -4px }`（`SiteLogo.module.css:41`） */
const THUMBNAIL_OVERLAP = -4

/** 缩略图直径 16：旧版 `.thumbnail { width/height: 16px }`（`SiteLogo.module.css:40-41`） */
const THUMBNAIL_SIZE = 16

/** 旧版 `.group { margin-left: 6px }`（`SiteLogo.module.css:33-36`） */
const GROUP_MARGIN_LEFT = 6

/** 旧版 `.thumbnail` 的 1px 描边环（`box-shadow: 0 0 0 1px …`，`SiteLogo.module.css:44-46`） */
const RING_WIDTH = 1

export interface SiteLogoProps {
  /** 图标地址；`null` / 空串走兜底（旧版 `src: url ?? ''`，`SiteLogo.tsx:20`） */
  readonly url: string | null
  /** 直径（px）。旧版由调用方类名给：SourceCard 18 / SiteThumbnails 16 */
  readonly size?: number
  /**
   * 兜底首字母的来源（一般传站点名）。给了就渲染首字母，
   * 不给就走真源的链接图标兜底 —— 见文件头「与任务描述有一处偏差」。
   */
  readonly fallbackLabel?: string | null
  /** 缩略图模式：叠一档 1px 描边环（旧版 `.thumbnail` 的双层 `box-shadow`） */
  readonly thumbnail?: boolean
  readonly style?: StyleProp<ViewStyle>
  readonly testID?: string
}

/** 首字母：取第一个码点，转大写（与旧版无对应态，只为「首字母占位」这条需求） */
const firstLetter = (label: string): string => {
  const trimmed = label.trim()
  return trimmed.length === 0 ? '' : Array.from(trimmed)[0].toUpperCase()
}

export function SiteLogo(props: SiteLogoProps) {
  // 旧版 `key={url ?? ''}`（`SiteLogo.tsx:19`）：url 一变就重挂载，三态归零
  return <SiteLogoImage key={props.url ?? ''} {...props} />
}

/** 三态图标本体（旧版 `FallbackImage`，`FallbackImage.tsx:7-48`） */
function SiteLogoImage(props: SiteLogoProps) {
  const tokens = useTokens()
  const size = props.size ?? DEFAULT_SIZE
  const [loadResult, setLoadResult] = useState<'loading' | 'error' | 'loaded'>(
    props.url != null && props.url !== '' ? 'loading' : 'error',
  )

  /*
   * 对应旧版 `SiteLogo.module.css:1-6` `.logo`：
   *   display: inline-flex / overflow: hidden / border-radius: 50% /
   *   background-color: var(--dsw-alias-markdown-citation)
   * RN 没有百分比圆角 → 直径的一半；没有 inline-flex → 由调用方在行内摆放。
   */
  const container: StyleProp<ViewStyle> = [
    styles.logo,
    {
      width: size,
      height: size,
      borderRadius: size / 2,
      // `--dsw-alias-markdown-citation`（theme.css:151 → bluish-100 / 暗色 theme.css:204 → bluish-800）
      backgroundColor: tokens.color.markdownCitation,
    },
    props.thumbnail === true
      ? {
          // 旧版 `.thumbnail`：`box-shadow: 0 0 0 1px var(--search-row-site-logo-color, bg-base)`（`:44-46`）
          // **gap**：RN 的 boxShadow 没有 spread，画不出「向外扩 1px」的环；用同色 1px 边框近似，
          // 代价是那 1px 吃进盒内（旧版向外扩，实拍差 2px 直径）。
          borderWidth: RING_WIDTH,
          borderColor: tokens.color.bg,
        }
      : null,
    props.style,
  ]

  const fallbackSize = Math.round(size * FALLBACK_RATIO)
  const letter = props.fallbackLabel == null ? '' : firstLetter(props.fallbackLabel)

  return (
    <View style={container} testID={props.testID ?? testId('search', 'siteLogo')}>
      {loadResult !== 'error' ? (
        /* 对应旧版 `.img { width: 100%; height: 100%; object-fit: cover }`（`SiteLogo.module.css:8-12`） */
        <Image
          source={{ uri: props.url ?? '' }}
          style={styles.img}
          resizeMode="cover"
          onLoad={() => setLoadResult('loaded')}
          onError={() => setLoadResult('error')}
          // 旧版 `<img alt="" />`（`FallbackImage.tsx:37`）：图标是装饰，不读屏
          accessible={false}
        />
      ) : null}
      {loadResult === 'error' ? (
        /*
         * 对应旧版 `.placeholder`（`SiteLogo.module.css:14-21`）：
         * display flex / align-items center / justify-content center / 100% × 100% /
         * background-color: var(--dsw-alias-markdown-citation)
         * + `.fallback { color: var(--dsw-alias-label-tertiary) }`（`:23-25`）
         */
        <View style={[styles.placeholder, { backgroundColor: tokens.color.markdownCitation }]}>
          {letter !== '' ? (
            <Text
              style={{
                fontSize: Math.round(size * LETTER_RATIO),
                // `--dsw-alias-label-tertiary`（theme.css:150 / 暗色 theme.css:203）
                color: tokens.color.textMuted,
                fontWeight: '500',
              }}
            >
              {letter}
            </Text>
          ) : (
            <IconLinkOutline14 size={fallbackSize} color={tokens.color.textMuted} />
          )}
        </View>
      ) : null}
      {loadResult === 'loading' ? (
        /* 对应旧版 `.placeholder` 作为骨架层（`SiteLogo.tsx:24` 传的 skeletonClassName 就是它）：
           与 `.logo` 同底色，所以视觉上只是「还没图」的一层占位。 */
        <View style={[styles.placeholder, { backgroundColor: tokens.color.markdownCitation }]} />
      ) : null}
    </View>
  )
}

export interface SiteThumbnailsProps {
  /** 取前 4 个站点（旧版 `sources.slice(0, 4)`，`SiteLogo.tsx:33`） */
  readonly sources: readonly { readonly url: string; readonly siteIcon: string | null }[]
  readonly style?: StyleProp<ViewStyle>
  readonly testID?: string
}

/**
 * 搜索结果前 4 个站点的重叠缩略图（旧版 `SiteThumbnails`，`SiteLogo.tsx:31-37`）。
 *
 * 对应旧版 `.group`（`SiteLogo.module.css:32-36`）：display inline-flex / margin-left: 6px /
 * user-select: none（RN 无选中概念，忽略）；以及 `.thumbnail`（`:38-51`）：
 * width/height 16、flex-shrink 0、margin-left -4、`:first-of-type { margin-left: 0 }`。
 * **gap**：`.thumbnail { transition: box-shadow 0.2s }`（`:43`）在 RN 没有可动的属性可转
 * （见 SiteLogo 里那 1px 描边环的说明）。
 */
export function SiteThumbnails(props: SiteThumbnailsProps) {
  const visible = props.sources.slice(0, 4)
  return (
    <View style={[styles.group, { marginLeft: GROUP_MARGIN_LEFT }, props.style]} testID={props.testID ?? testId('search', 'siteThumbnails')}>
      {visible.map((source, index) => (
        <SiteLogo
          key={source.url}
          url={source.siteIcon}
          size={THUMBNAIL_SIZE}
          thumbnail
          // `:first-of-type { margin-left: 0 }`（`SiteLogo.module.css:48-50`）：首个不吃重叠负边距
          style={index === 0 ? null : { marginLeft: THUMBNAIL_OVERLAP }}
          testID={itemTestId('search', 'siteThumbnail', source.url)}
        />
      ))}
    </View>
  )
}

const styles = StyleSheet.create({
  // 对应旧版 `SiteLogo.module.css:1-6` `.logo`（几何部分，颜色在运行期铺）
  logo: {
    overflow: 'hidden',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // 对应旧版 `SiteLogo.module.css:8-12` `.img`（100% × 100% + object-fit: cover）
  img: {
    width: '100%',
    height: '100%',
  },
  // 对应旧版 `SiteLogo.module.css:14-21` `.placeholder`（absolute 铺满圆）
  placeholder: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // 对应旧版 `SiteLogo.module.css:32-36` `.group`（inline-flex → 横向排；无 gap）
  group: {
    flexDirection: 'row',
    alignItems: 'center',
  },
})
