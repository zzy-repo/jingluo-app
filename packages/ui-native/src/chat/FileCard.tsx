/**
 * 文档文件卡片 —— 逐属性复刻旧版 `src/components/files/FileCard.module.css`(255 行) + `FileCard.tsx`(178 行)。
 *
 * 旧版这张卡片被两套流程共用（Files API 上传态 + #480 文档解析态），RN 侧只承接**文档解析**这一支：
 * `pending` / `parsing` / `partial` / `done` / `cancelled` 五态（外加 `failed`，旧版叫 `error`，
 * 解析失败要用红色那一套视觉，见 `FileCard.module.css:53-64` `.failed`）。
 * 上传态（`uploading` 的转圈、`error` 的可重试）没有调用方，不搬（记进 gaps）。
 *
 * 盒模型口径（`FileCard.module.css:1-21` `.card`）：
 *   · `display:flex; align-items:center` → `flexDirection:'row'` + `alignItems:'center'`
 *   · `flex-shrink:0` / `width:240px` / `max-width:100%` / `min-height:64px`
 *   · `padding: 0 12px 0 14px` → 左 14 / 右 12 / 上下 0
 *   · **无边框**（#47 无边设计：去描边，靠「页面底色 + 16px 圆角」从输入区抬起）
 *   · `border-radius: 16px` → `tokens.radius.lg`
 *   · `background-color: var(--dsw-alias-bg-base)` → `tokens.color.bg`（浅色白、暗色 bluish-950）
 *   · `transition: background-color 0.2s ease-in-out` → `tokens.motion.transitionMs` + `easeStandard`
 *     （RN 侧不做底色过渡动画：底色只随状态整块变，逐帧插值没有收益，时长/曲线仍取 token 备查）
 *
 * 每一处颜色都注明了旧版引的 CSS 变量，值本身来自 `tokens`（不允许字面 hex）。
 */
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { Animated, Easing, Image, Pressable, StyleSheet, Text, View } from 'react-native'

import { useTokens, useUiTheme } from '../theme/useTokens.js'
import { IconCloseFill14, IconRefreshOutline16, IconWarningOutline16 } from '../icons/index.js'
import type { Tokens } from '../theme/tokens.js'
import { CHAT_TOOL_IDS } from './chatToolIds.js'
import { FileIcon, fileExtensionOf } from './FileIcon.js'

import { pickTokens } from '../theme/tokens.js'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

/**
 * 卡片五态（`FileCard.module.css:139-163` 的状态类）+ `failed`（旧版 `FileCard.tsx:8` 的 `error`）。
 * 旧版 `CARD_STATUS`（`AttachmentCard.tsx:37-44`）把视图五态映射到这里：
 * `pending→pending` / `parsing→parsing` / `success→done` / `partial→partial` /
 * `failed→error` / `cancelled→cancelled`。
 */
export type FileCardStatus = 'pending' | 'parsing' | 'partial' | 'done' | 'cancelled' | 'failed'

/** 旧版 `.card` 的定宽（`FileCard.module.css:7` `width: 240px`） */
export const FILE_CARD_WIDTH = 240
/** 旧版 `.card` 的最小高度（`FileCard.module.css:9` `min-height: 64px`） */
export const FILE_CARD_MIN_HEIGHT = 64
/** 旧版 `.card` 左内边距（`FileCard.module.css:10` `padding: 0 12px 0 14px`） */
const PADDING_LEFT = 14
/** 旧版 `.card` 右内边距（同上一行） */
const PADDING_RIGHT = 12
/** 旧版 `.editable` 把右内边距让给删除钮（`FileCard.module.css:49-51` `padding-right: 24px`） */
const PADDING_RIGHT_EDITABLE = 24
/** 图标位 28×28 右侧留白（`FileCard.module.css:71-73` `width/height: 28px; margin-right: 10px`） */
const ICON_SIZE = 28
const ICON_MARGIN_RIGHT = 10
/** `.content` 上下内边距（`FileCard.module.css:99-104` `padding: 10px 0`） */
const CONTENT_PADDING_VERTICAL = 10
/** 进度轨道（`FileCard.module.css:166-173` `.progress`） */
const PROGRESS_HEIGHT = 2
const PROGRESS_MARGIN_TOP = 5
const PROGRESS_RADIUS = 1
/** 进度条过渡 120ms linear（`FileCard.module.css:188` `transition: transform 120ms linear`） */
const PROGRESS_TRANSITION_MS = 120
/** 不确定态来回滑 1.2s（`FileCard.module.css:195` `animation: ... 1.2s ease-in-out infinite`） */
const PROGRESS_INDETERMINATE_MS = 1200
/** 不确定态条子占轨道 40%（`FileCard.module.css:192` `.progressIndeterminate { width: 40% }`） */
const PROGRESS_INDETERMINATE_RATIO = 0.4
/**
 * 不确定态位移：旧版关键帧 `-100% → 250%`（`FileCard.module.css:198-206`）是相对**条子自身**宽度的，
 * 条子占轨道 40%，换算到轨道宽度就是 `-0.4W → +1.0W`。
 */
const PROGRESS_SLIDE_FROM_RATIO = -PROGRESS_INDETERMINATE_RATIO
const PROGRESS_SLIDE_TO_RATIO = 1
/** 删除钮（`FileCard.module.css:232-249` `.remove`）：18×18、右上角内缩 4 */
const REMOVE_SIZE = 18
const REMOVE_OFFSET = 4
/** 角标（`Attachments.module.css:52-67` `.warnCorner`）：高 16、圆角 8、左右 4、右上各 -6 */
const WARN_CORNER_HEIGHT = 16
const WARN_CORNER_RADIUS = 8
const WARN_CORNER_PADDING_HORIZONTAL = 4
const WARN_CORNER_OFFSET = -6
/** 角标字号 11/16：旧版写死，字号阶梯里没有 11 这一档 */
const WARN_CORNER_FONT_SIZE = 11
const WARN_CORNER_ICON_SIZE = 10
const WARN_CORNER_ICON_MARGIN_RIGHT = 1
/** 第三行状态文案 12/16（`FileCard.module.css:128-135` `.statusText`）：行高 16 在阶梯里没有对应档 */
const STATUS_TEXT_LINE_HEIGHT = 16

/** 文件大小：与旧版 `formatSize`（`src/services/attachments.ts:351`）同一口径（见 `ChatBubble.tsx:312`） */
export const formatFileSize = (bytes: number): string => {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

/** 卡片副标题：`扩展名 大小`，缺一项就不留空位（旧版 `FileCard.tsx:34` 同口径） */
export const fileCardDescription = (name: string, size: number | undefined): string =>
  [fileExtensionOf(name), size === undefined ? '' : formatFileSize(size)].filter(Boolean).join(' ')

/**
 * 五态 → 第三行状态文案色（`FileCard.module.css:139-163`）。
 *   · `pending` / `cancelled` → `--dsw-alias-label-tertiary`（`:143-145`）
 *   · `parsing` → `--dsw-alias-brand-text`（`:149-151`）
 *   · `done`    → `--dsw-static-green-500`（`:154-156`）
 *   · `partial` → `--dsw-static-amber-600`（`:159-163`）
 *   · `failed`  → `--dsw-alias-state-error-primary`（`:61-63`）
 */
const statusTextColor = (tokens: Tokens, status: FileCardStatus): string => {
  switch (status) {
    case 'pending':
    case 'cancelled':
      return tokens.color.textMuted
    case 'parsing':
      return tokens.uiTheme === 'liquid-glass' ? tokens.color.textSecondary : tokens.color.brandText
    case 'done':
      return tokens.color.ok
    case 'partial':
      return tokens.color.warning
    case 'failed':
      return tokens.color.danger
  }
}

/**
 * 五态 → 卡片底色。
 *   · 常态 / `parsing` / `partial` / `done` → `--dsw-alias-bg-base`（`FileCard.module.css:14`）
 *   · `pending` / `cancelled` → `--dsw-alias-bg-skeleton`（`:141`）
 *   · `failed` → `--dsw-alias-interactive-bg-hover-danger`（`:55`）
 * 消息内卡片去底（`Attachments.module.css:42-44` `.messageCard`）：气泡自己就是底色；
 * 详情面板打开时给一档「被按住」的底（`Attachments.module.css:47-49` `.opened`）。
 */
const cardBackground = (
  tokens: Tokens,
  status: FileCardStatus,
  variant: 'draft' | 'message',
  opened: boolean
): string => {
  if (variant === 'message') {
    return 'transparent'
  }
  if (opened) {
    return tokens.color.interactiveHover
  }
  switch (status) {
    case 'pending':
    case 'cancelled':
      return tokens.color.inputFill
    case 'failed':
      return tokens.color.hoverDanger
    default:
      return tokens.color.bg
  }
}

/**
 * 右上角告警角标（`Attachments.module.css:52-73` `.warnCorner`）。
 *
 * 只在 `partial` 态出现（`AttachmentCard.tsx:85-95` 由调用方作为 `corner` 传进卡片）。
 * 负偏移 6px 靠列表的 `padding` 收进可视区（`Attachments.module.css:15-16`），所以列表侧必须留 6px。
 */
export function FileCardWarnCorner(props: {
  readonly count: number
  /** 读屏文案（旧版是 `title` 属性：`AttachmentCard.tsx:88`）；不传就只有数字 */
  readonly label?: string
}): ReactElement {
  const tokens = useTokens()
  return (
    <View
      style={[
        styles.warnCorner,
        {
          backgroundColor: tokens.palette.amber500,
          borderRadius: WARN_CORNER_RADIUS,
          paddingHorizontal: WARN_CORNER_PADDING_HORIZONTAL,
        },
      ]}
      accessibilityRole="text"
      accessibilityLabel={props.label}
    >
      <View style={{ marginRight: WARN_CORNER_ICON_MARGIN_RIGHT }}>
        <IconWarningOutline16 size={WARN_CORNER_ICON_SIZE} color={tokens.palette.bluish00} />
      </View>
      <Text
        style={{
          color: tokens.palette.bluish00,
          fontSize: WARN_CORNER_FONT_SIZE,
          lineHeight: WARN_CORNER_HEIGHT,
          fontWeight: '500',
        }}
      >
        {String(props.count)}
      </Text>
    </View>
  )
}

/**
 * 解析进度条（`FileCard.module.css:166-218`）。
 *
 * 旧版口径（#480 / #527 的教训，照抄不偷懒）：**进度只动 transform**。
 * `width` 是布局属性，过渡它每帧重排、卡片还挂在滚动列表里必然掉帧 ——
 * 所以轨道占满，条子固定 100% 宽、用 `scaleX(百分比)` 表达进度（`transform-origin: left center`）；
 * 没有百分比时（`percent === null`）走 40% 宽条子的来回滑动关键帧。
 */
function FileCardProgress(props: { readonly percent: number | null }): ReactElement {
  const tokens = useTokens()
  const indeterminate = props.percent === null
  /** 轨道实测宽度：不确定态的位移量是轨道宽的倍数，拿不到宽度就没法还原 `-100% → 250%` */
  const [trackWidth, setTrackWidth] = useState(0)
  const scale = useRef(new Animated.Value(props.percent === null ? 0 : props.percent / 100)).current
  const slide = useRef(new Animated.Value(0)).current
  const easing = tokens.motion.easeStandardBezier

  // 确定态：`transition: transform 120ms linear`（`FileCard.module.css:188`）
  useEffect(() => {
    if (props.percent === null) {
      return
    }
    const animation = Animated.timing(scale, {
      toValue: props.percent / 100,
      duration: PROGRESS_TRANSITION_MS,
      easing: Easing.linear,
      useNativeDriver: true,
    })
    animation.start()
    return () => animation.stop()
  }, [props.percent, scale])

  // 不确定态：`animation: fileCardProgressSlide 1.2s ease-in-out infinite`（`:195`）
  useEffect(() => {
    if (!indeterminate || trackWidth === 0) {
      return
    }
    slide.setValue(0)
    const loop = Animated.loop(
      Animated.timing(slide, {
        toValue: 1,
        duration: PROGRESS_INDETERMINATE_MS,
        easing: Easing.bezier(easing[0], easing[1], easing[2], easing[3]),
        useNativeDriver: true,
      })
    )
    loop.start()
    return () => loop.stop()
  }, [indeterminate, trackWidth, slide, easing])

  return (
    <View
      style={[
        styles.progressTrack,
        {
          backgroundColor: tokens.color.border,
          borderRadius: PROGRESS_RADIUS,
          marginTop: PROGRESS_MARGIN_TOP,
        },
      ]}
      onLayout={(event) => setTrackWidth(event.nativeEvent.layout.width)}
    >
      {indeterminate ? (
        <Animated.View
          style={[
            styles.progressBarIndeterminate,
            {
              backgroundColor: tokens.uiTheme === 'liquid-glass' ? tokens.color.text : tokens.color.accent,
              borderRadius: PROGRESS_RADIUS,
              transform: [
                {
                  translateX: slide.interpolate({
                    inputRange: [0, 1],
                    outputRange: [
                      trackWidth * PROGRESS_SLIDE_FROM_RATIO,
                      trackWidth * PROGRESS_SLIDE_TO_RATIO,
                    ],
                  }),
                },
              ],
            },
          ]}
        />
      ) : (
        <Animated.View
          style={[
            styles.progressBar,
            {
              backgroundColor: tokens.uiTheme === 'liquid-glass' ? tokens.color.text : tokens.color.accent,
              borderRadius: PROGRESS_RADIUS,
              transformOrigin: 'left center',
              transform: [{ scaleX: scale }],
            },
          ]}
        />
      )}
    </View>
  )
}

export interface FileCardProps {
  readonly thumbnailUri?: string | undefined
  readonly name: string
  /** 副标题：`扩展名 大小`（用 `fileCardDescription()` 算，别在组件里各拼一份） */
  readonly description: string
  /** 五态，默认 `done`（旧版 `FileCard.tsx:75` `status = 'done'`） */
  readonly status?: FileCardStatus
  /** 第三行状态文案；不传就没有第三行（`FileCard.tsx:78`） */
  readonly statusText?: string
  /**
   * 解析进度（0-100）。`undefined` = 整条进度不出；`null` = 不确定态来回滑。
   * 与旧版 `FileCard.tsx:80` `progress?: number | null` 同义。
   */
  readonly progress?: number | null
  /** `partial` 态的告警条数（右上角黄色角标），`0` / 不传 = 不显示 */
  readonly warningsCount?: number
  /** 角标的读屏文案 */
  readonly warningsLabel?: string
  /**
   * 删除钮（右上角小圆点）。旧版靠 `:hover .remove { opacity: 1 }`（`FileCard.module.css:18-20`）
   * 才露出来；RN 触屏没有悬停，所以**常显**（见 gaps）。
   */
  readonly onRemove?: () => void
  /** 删除钮的读屏文案（必填：纯图标按钮） */
  readonly removeLabel?: string
  /** 点卡片（开详情面板）；给了才可点 */
  readonly onPress?: () => void
  /** 详情面板是否展开（`aria-expanded`，也是 `.opened` 底色的开关） */
  readonly expanded?: boolean
  /** 卡片的无障碍名称（旧版 `activator.label`；不传用文件名） */
  readonly accessibilityLabel?: string
  /** `message` = 消息内（去底）；默认 `draft` = 输入区 */
  readonly variant?: 'draft' | 'message'
  /** 失败且可重试时图标位换成刷新图标（`FileCard.tsx:37-45`、`:77-81` `.retry svg`） */
  readonly onRetry?: () => void
  readonly testID?: string
  readonly children?: ReactNode
}

/**
 * 对应旧版 `src/components/files/FileCard.tsx:107-178` 的渲染：`corner` + 图标位 + 三行文字 + 进度条 +
 * 动作位 + 右上删除钮。旧版的 `className` / `activator.onActivate` / 焦点环这些 Web 专有件，
 * 由 RN 的 `style` 与 `onPress` 承接。
 */
export function FileCard(props: FileCardProps): ReactElement {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const status = props.status ?? 'done'
  const [brokenThumbnail, setBrokenThumbnail] = useState<string>()
  const thumbnail = props.thumbnailUri !== brokenThumbnail ? props.thumbnailUri : undefined
  const variant = props.variant ?? 'draft'
  const failed = status === 'failed'
  const accessible = props.onPress !== undefined
  const background = cardBackground(tokens, status, variant, props.expanded === true)
  /*
   * 卡片本体与右上角删除钮**必须是兄弟节点**，不能一个套一个。
   *
   * 原因（issue #118 附带项）：RN Web 把 `accessibilityRole="button"` 的 `Pressable` 渲染成真正的
   * `<button>` 元素。原先删除钮长在卡片 `Pressable` 里面，于是「可点的卡片（`onPress` 给了，
   * 角色是 button）+ 可点的删除钮」变成 `<button>` 套 `<button>`，React 每次渲染都报
   * `In HTML, <button> cannot be a descendant of <button>`，并且键盘焦点 / 读屏层级跟着错乱
   * （输入区附件托盘 `AttachmentTray` 同时传 `onPress` 与 `onRemove`，必现）。
   *
   * 修法：外层容器换成普通 `View`（`styles.slot`，只负责定位与盒子尺寸、不画颜色），卡片
   * `Pressable` 与删除钮 `Pressable` 平级摆在里面。内层两颗可点区域都还是真 button —— 卡片的
   * 「点开详情」与删除钮的 Tab 可达性都原样保留，视觉位置也不变（删除钮本来就是绝对定位到右上角）。
   */
  return (
    <View
      style={[
        styles.slot,
        {
          minHeight: FILE_CARD_MIN_HEIGHT,
          width: FILE_CARD_WIDTH,
        },
      ]}
    >
      <Pressable
        testID={props.testID ?? CHAT_TOOL_IDS.attachmentChip}
        onPress={props.onPress}
        disabled={!accessible}
        accessibilityRole={accessible ? 'button' : 'text'}
        accessibilityLabel={props.accessibilityLabel ?? props.name}
        accessibilityState={accessible ? { expanded: props.expanded === true } : undefined}
        style={[
          styles.card,
          {
            backgroundColor:
              isLiquidGlass
                ? status === 'failed'
                  ? (isDark ? 'rgba(239, 68, 68, 0.16)' : 'rgba(239, 68, 68, 0.09)')
                  : status === 'pending' || status === 'cancelled'
                    ? tokens.glass.surface.recessedTrackBg
                    : props.expanded === true
                      ? (isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(255, 255, 255, 0.88)')
                      : (isDark ? 'rgba(255, 255, 255, 0.075)' : 'rgba(244, 244, 247, 0.78)')
                : background,
            ...(isLiquidGlass
              ? {
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor:
                    status === 'failed'
                      ? (isDark ? 'rgba(255, 122, 122, 0.34)' : 'rgba(239, 68, 68, 0.24)')
                      : (isDark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(0, 0, 0, 0.07)'),
                }
              : {}),
            borderRadius: tokens.radius.lg,
            paddingLeft: PADDING_LEFT,
            paddingRight: props.onRemove === undefined ? PADDING_RIGHT : PADDING_RIGHT_EDITABLE,
            minHeight: FILE_CARD_MIN_HEIGHT,
          },
        ]}
      >
        {/* 对应旧版 FileCard.tsx:130 `{corner}`：右上角告警角标 */}
        {status === 'partial' && (props.warningsCount ?? 0) > 0 ? (
          <FileCardWarnCorner count={props.warningsCount ?? 0} label={props.warningsLabel} />
        ) : null}

        {/* 对应旧版 FileCard.module.css:66-75 `.icon`（28×28、右侧 10、三级文字色） */}
        <View style={[styles.icon, { marginRight: ICON_MARGIN_RIGHT }]}>
          {failed && props.onRetry !== undefined ? (
            <IconRefreshOutline16 size={18} color={tokens.color.textSecondary} />
          ) : thumbnail ? (
            <Image
              testID={CHAT_TOOL_IDS.attachmentDraftThumbnail}
              source={{ uri: thumbnail }}
              resizeMode="cover"
              style={{ width: ICON_SIZE, height: ICON_SIZE, borderRadius: 4 }}
              onError={() => setBrokenThumbnail(thumbnail)}
            />
          ) : (
            <FileIcon ext={fileExtensionOf(props.name)} size={ICON_SIZE} />
          )}
        </View>

        {/* 对应旧版 FileCard.module.css:99-104 `.content`（flex:1、min-width:0、上下 10） */}
        <View style={[styles.content, { paddingVertical: CONTENT_PADDING_VERTICAL }]}>
          {/* 对应旧版 FileCard.module.css:106-114 `.caption`：14px/22px/400，单行截断，主文字色 */}
          <Text numberOfLines={1} style={[tokens.type.ui, { color: tokens.color.text }]}>
            {props.name}
          </Text>
          {/* 对应旧版 FileCard.module.css:116-123 `.subCaption`：12px/18px，三级文字色；失败态转红（`:57-59`） */}
          <Text
            numberOfLines={1}
            style={[
              tokens.type.caption,
              { color: failed ? tokens.color.danger : tokens.color.textMuted },
            ]}
          >
            {props.description}
          </Text>
          {/* 对应旧版 FileCard.module.css:128-135 `.statusText`：12px/16px，颜色由状态类给 */}
          {props.statusText === undefined ? null : (
            <Text
              numberOfLines={1}
              style={{
                fontSize: tokens.type.caption.fontSize,
                lineHeight: STATUS_TEXT_LINE_HEIGHT,
                color: statusTextColor(tokens, status),
              }}
            >
              {props.statusText}
            </Text>
          )}
          {/* 对应旧版 FileCard.tsx:141-152：进度条（只在给了 progress 时出现） */}
          {props.progress === undefined ? null : <FileCardProgress percent={props.progress} />}
        </View>

        {props.children === undefined ? null : <View style={styles.actions}>{props.children}</View>}
      </Pressable>

      {/* 对应旧版 FileCard.module.css:232-255 `.remove` / `.invalidRemove`：右上 18×18 圆钮。
          与上面的卡片 `Pressable` **平级**（不是它的子节点）：两颗都是真 `<button>`，
          嵌套会触发 `validateDOMNesting`，理由见函数开头的注释。 */}
      {props.onRemove === undefined ? null : (
        <Pressable
          onPress={props.onRemove}
          accessibilityRole="button"
          accessibilityLabel={props.removeLabel ?? props.name}
          hitSlop={tokens.control.hitSlop}
          style={[
            styles.remove,
            {
              backgroundColor:
                failed && props.onRetry === undefined
                  ? tokens.color.danger
                  : tokens.color.contrastFill,
            },
          ]}
        >
          <IconCloseFill14
            size={14}
            color={
              failed && props.onRetry === undefined
                ? tokens.color.onAccent
                : tokens.color.labelPrimaryInverted
            }
          />
        </Pressable>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  // 卡片与删除钮的公共定位槽（理由见组件函数开头的注释）：只负责盒子尺寸与相对定位，
  // 不画任何颜色/边框，所以卡片外观与「卡片自己当根节点」时一致。
  slot: {
    position: 'relative',
    flexShrink: 0,
    maxWidth: '100%',
  },
  // 对应旧版 FileCard.module.css:1-21 `.card`
  card: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
  },
  // 对应旧版 FileCard.module.css:66-75 `.icon`
  icon: {
    width: ICON_SIZE,
    height: ICON_SIZE,
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // 对应旧版 FileCard.module.css:99-104 `.content`
  content: { flex: 1, minWidth: 0 },
  // 对应旧版 FileCard.module.css:220-230 `.actions`（末尾动作位；不用 gap —— 逐个子项 margin-left: 2）
  actions: { flexDirection: 'row', flexShrink: 0, alignItems: 'center', marginLeft: metrics.space.xs, gap: 2 },
  // 对应旧版 FileCard.module.css:166-173 `.progress`（轨道：2px、圆角 1、底色 border-l2、裁掉溢出）
  progressTrack: { height: PROGRESS_HEIGHT, overflow: 'hidden' },
  // 对应旧版 FileCard.module.css:179-189 `.progressBar`（条子占满轨道，进度靠 scaleX）
  progressBar: { width: '100%', height: PROGRESS_HEIGHT, maxWidth: '100%' },
  // 对应旧版 FileCard.module.css:191-196 `.progressIndeterminate`（40% 宽，位移交给关键帧）
  progressBarIndeterminate: {
    width: `${PROGRESS_INDETERMINATE_RATIO * 100}%`,
    height: PROGRESS_HEIGHT,
  },
  // 对应旧版 FileCard.module.css:232-249 `.remove`
  remove: {
    position: 'absolute',
    // 与卡片平级后必须自己抬层：两者都定位在右上角，删除钮画在卡片之上才点得到
    zIndex: 1,
    top: REMOVE_OFFSET,
    right: REMOVE_OFFSET,
    width: REMOVE_SIZE,
    height: REMOVE_SIZE,
    borderRadius: REMOVE_SIZE / 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // 对应旧版 Attachments.module.css:52-67 `.warnCorner`
  warnCorner: {
    position: 'absolute',
    top: WARN_CORNER_OFFSET,
    right: WARN_CORNER_OFFSET,
    flexDirection: 'row',
    alignItems: 'center',
    height: WARN_CORNER_HEIGHT,
  },
})
