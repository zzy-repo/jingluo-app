/**
 * 助手回答的「回复区」渲染件 —— 三份旧版 CSS 逐属性对表落到 RN：
 *   · `src/components/messages/ReplyArea.module.css`(322 行) —— 思考 / 工具步骤时间线；
 *   · `src/components/messages/thinking.markdown.css`(99 行) —— 思考正文的排版（见
 *     `resolveThinkingMarkdown()`：字号 / 边距口径原样搬成常量，渲染由调用方注入）；
 *   · `src/components/messages/AssistantMessage.module.css`(305 行) —— 首字等待占位、断流 /
 *     真错误提示条、来源摘要胶囊、底部动作行。
 *
 * 为什么三份 CSS 收进同一个文件：本模块写域只有 `chat/ReplyArea.tsx` / `chat/index.ts` /
 * `ChatWorkbench.tsx` 三个文件，再拆就得在写域外新建文件。分组用导出名区分：
 * `ReplyArea`（时间线）/ `AssistantWait`（等待）/ `AssistantNotice`（提示条）/
 * `AssistantSourceSummary`（来源胶囊）/ `AssistantActionRow`（动作行），样式块上方注明真源行号。
 *
 * 纪律（与 `chat/` 其它组件同口径）：
 *   1. 组件**只画**。折叠开合、搜索词轮播、等待秒数都可以由 props 传（受控）；`ChatWorkbench`
 *      侧零 `useState`（本模块硬约束）。没传受控值时用组件内部兜底 state —— 对应旧版
 *      `ReplyArea.tsx:72` 的 `useState<boolean | null>(null)` 与 `<details>` 自己持开合状态。
 *   2. 颜色全部来自 `tokens`；圆角 / 间距 / 行高逐条抄 CSS，不取整、不四舍五入。
 *   3. 动效时长逐条抄：三点 0.9s（延迟 0.1/0.2s）、呼吸点 1.5s、标题 shimmer 2s、
 *      搜索词 fadeIn 0.3s、hover 过渡 0.2s / 0.3s。
 *
 * 无 DOM：本文件只有 `View` / `Text` / `Pressable` / `Animated.View` / `react-native-svg` 图标。
 */
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated'

import { StreamCursor } from './StreamCursor.js'
import { Button } from '../components/Button.js'
import { IconButton } from '../components/IconButton.js'
import {
  IconBranchOutline16,
  IconBrowseOutline16,
  IconBrowseWarningOutline16,
  IconCheckOutline16,
  IconCheckedOutline14,
  IconChevronDownOutline14,
  IconChevronRightOutline14,
  IconCloseFill14,
  IconCopyOutline16,
  IconFeedbackOutline16,
  IconLinkOutline16,
  IconRefreshOutline16,
  IconRightUpOutline14,
  IconSearchOutline16,
  IconSearchWarningOutline16,
  IconThinkOutline16,
  IconWarningOutline16,
} from '../icons/index.js'
import type { Tokens } from '../theme/tokens.js'
import { liquidGlassRimStyle } from '../components/GlassSurface.js'
import { useTokens, useUiTheme } from '../theme/useTokens.js'

import { pickTokens } from '../theme/tokens.js'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

/* ══════════════════════════════════════════════════════════════════════════
 * 动效常量：全部取自旧版 CSS 的 animation / transition 声明，不从 tokens 猜。
 * ══════════════════════════════════════════════════════════════════════════ */

/** `AssistantMessage.module.css:74` `animation: fading 0.9s linear infinite` */
const WAITING_DOT_FADE_MS = 900
/** `AssistantMessage.module.css:88-94` `@keyframes fading` 的 0% / 100% 不透明度 */
const WAITING_DOT_MIN_OPACITY = 0.3
/** `ReplyArea.module.css:101` `animation: pulse 1.5s linear infinite` */
const PULSE_MS = 1500
/** `ReplyArea.module.css:47` `animation: shimmer 2s ease-out infinite` */
const SHIMMER_MS = 2000
/** `ReplyArea.tsx:227` `useTicker(wip && step.queries.length > 1, 2000)` —— 搜索词轮播 */
const QUERY_ROTATE_MS = 2000

/** 空步骤表：不给 `steps` 时用它，避免每次渲染造新数组（memo 子组件会被迫重渲染） */
const NO_STEPS: readonly ReplyAreaStep[] = Object.freeze([])

/* ══════════════════════════════════════════════════════════════════════════
 * 类型：旧版 `services/chat/view.ts` 的 Step 的**展示投影**。
 * 为什么不在本包直接吃旧版的 Step：`ui-native` 是纯视觉包，不该知道
 * `server_tool_use` / `ThinkingPart` 这些协议形状；文案（i18n）也在调用方解析成字符串。
 * ══════════════════════════════════════════════════════════════════════════ */

/** 与旧版 `ToolStatus` 同值（`view.ts:31`） */
export type ReplyToolStatus = 'wip' | 'done' | 'failed'

/** 折叠标题（旧版 `getAreaTitle()` 的产物：「正在思考…」「已思考（用时 3 秒）」） */
export interface ReplyAreaTitle {
  readonly text: string
  /** 流式态：旧版 `titleActive` → `.shimmer`（`ReplyArea.tsx:113`） */
  readonly shimmer?: boolean
  /** 已停止且没有正文：旧版 `stopped` → `.stoppedIcon`（`ReplyArea.tsx:110`） */
  readonly stopped?: boolean
}

/** 一条网页链接（旧版 `PageItem`，`view.ts:49-54`） */
export interface ReplyPageLink {
  readonly id: string
  readonly title: string
  readonly status: ReplyToolStatus
  readonly onPress?: () => void
  /** 失败档的 tooltip 文案（旧版 `Tooltip content`，`ReplyArea.tsx:312-314`） */
  readonly failedHint?: string | null
}

/** 一个关键词标签（旧版 `FindStep.patterns`，`view.ts:58-61`） */
export interface ReplyPatternChip {
  readonly id: string
  readonly pattern: string
  readonly status: ReplyToolStatus
}

/** 时间线上的一步。字段是旧版各 Step 的展示投影，文案已由调用方按 i18n 解析。 */
export type ReplyAreaStep =
  | {
      /** 思考块 / 正文前的过程性文字：左侧圆点 + 竖线 + 小号 markdown（`ReplyArea.tsx:154-180`） */
      readonly kind: 'thinking' | 'text'
      readonly key: string
      readonly text: string
      /** 思考块最后一个 block 还没结束（旧版 `thinking`，`ReplyArea.tsx:156-157`）→ 呼吸点 */
      readonly active?: boolean
    }
  | {
      /** 搜索行（`ReplyArea.tsx:213-289`） */
      readonly kind: 'search'
      readonly key: string
      /** wip 档的前缀（「搜索到」），`ReplyArea.tsx:239` */
      readonly intro?: string
      /** wip 档轮播的搜索词，给两个以上才轮播（`ReplyArea.tsx:227`） */
      readonly queries?: readonly string[]
      /** 非 wip 档的整句文案（「已阅读 3 个网页」/「搜索失败」/「未搜索到结果」…） */
      readonly label?: string
      readonly status: ReplyToolStatus
      /** 所在搜索结果面板正展开（旧版 `entry === panelEntry` → `.active`） */
      readonly active?: boolean
      readonly onPress?: () => void
      /** 结果缩略图（旧版 `<SiteThumbnails>`，本包未复刻，调用方注入） */
      readonly thumbs?: ReactNode
    }
  | {
      /** 边想边搜打开的网页（`ReplyArea.tsx:327-371`） */
      readonly kind: 'open'
      readonly key: string
      readonly intro: string
      readonly pages: readonly ReplyPageLink[]
      /** 全部失败：只显示一句失败文案（`ReplyArea.tsx:337`） */
      readonly allFailed: boolean
      readonly failLabel?: string
      readonly overflowLabel?: string
      readonly onOverflowPress?: () => void
    }
  | {
      /** 页内查找（`ReplyArea.tsx:374-406`） */
      readonly kind: 'find'
      readonly key: string
      readonly intro: string
      readonly patterns: readonly ReplyPatternChip[]
      readonly allFailed: boolean
      readonly failLabel?: string
    }
  | {
      /** 阅读用户消息里的链接（`ReplyArea.tsx:409-419`） */
      readonly kind: 'readLink'
      readonly key: string
      readonly label: string
      readonly pages: readonly ReplyPageLink[]
    }

export interface ReplyAreaProps {
  /** 折叠标题；不给就是「未开深度思考」那档：只画工具步骤（`ReplyArea.tsx:89-92`） */
  readonly title?: ReplyAreaTitle | null
  readonly steps?: readonly ReplyAreaStep[]
  /** 受控的折叠态；不给则由组件自持（默认收起，同旧版默认 `collapsed`） */
  readonly expanded?: boolean
  readonly onToggleExpanded?: (next: boolean) => void
  /** 思考正文的 markdown 渲染器（本包没有 markdown 渲染器，不注入就退化成纯文本） */
  readonly renderThinking?: (text: string) => ReactElement
  /** 过程性正文（`Step.type === 'text'`）的 markdown 渲染器 */
  readonly renderStepText?: (markdown: string) => ReactElement
  readonly testID?: string
}

/* ══════════════════════════════════════════════════════════════════════════
 * 叶子动效件
 * ══════════════════════════════════════════════════════════════════════════ */

/**
 * 等待三点中的一颗：`AssistantMessage.module.css:69-83` `.waitingDot`
 * （`6×6` / `border-radius: 50%` / `fading 0.9s linear infinite`，第 2、3 颗延迟 0.1s / 0.2s）。
 * `@keyframes fading`（`:85-95`）：0% 与 100% 不透明度 0.3，33% 与 66% 为 1 —— 三段各 300ms。
 */
function FadingDot(props: { readonly delayMs: number }): ReactElement {
  const tokens = useTokens()
  const reduced = useReducedMotion()
  const opacity = useSharedValue(WAITING_DOT_MIN_OPACITY)
  useEffect(() => {
    if (reduced) {
      // 系统开了「减弱动态效果」：停在常亮，不做闪烁（前庭敏感的读屏用户不该被闪）
      cancelAnimation(opacity)
      opacity.value = 1
      return () => cancelAnimation(opacity)
    }
    const segment = WAITING_DOT_FADE_MS / 3
    opacity.value = withDelay(
      props.delayMs,
      withRepeat(
        withSequence(
          withTiming(1, { duration: segment, easing: Easing.linear }),
          withTiming(1, { duration: segment, easing: Easing.linear }),
          withTiming(WAITING_DOT_MIN_OPACITY, { duration: segment, easing: Easing.linear }),
        ),
        -1,
      ),
    )
    return () => cancelAnimation(opacity)
  }, [reduced, props.delayMs, opacity])
  const animated = useAnimatedStyle(() => ({ opacity: opacity.value }))
  return (
    <Animated.View
      style={[styles.waitingDot, { backgroundColor: tokens.color.labelDimmed }, animated]}
    />
  )
}

/**
 * 时间线左侧的呼吸点：`ReplyArea.module.css:96-125` `.dotInner` + `@keyframes pulse`
 * （`5×5` / 品牌色 / `pulse 1.5s linear infinite`：0% scale 1 → 40% 1.3 → 60% 1.3 → 100% 1）。
 * 不活跃时 `animation: none` + `--dsw-alias-label-tertiary`（`:103-106`）。
 */
function PulseDot(props: { readonly active: boolean }): ReactElement {
  const tokens = useTokens()
  const reduced = useReducedMotion()
  const scale = useSharedValue(1)
  useEffect(() => {
    if (!props.active || reduced) {
      cancelAnimation(scale)
      scale.value = withTiming(1, { duration: 0 })
      return () => cancelAnimation(scale)
    }
    // 1.5s 切成 0→40%(600ms) / 40→60%(300ms 停在 1.3) / 60→100%(600ms) 三段
    scale.value = withRepeat(
      withSequence(
        withTiming(1.3, { duration: PULSE_MS * 0.4, easing: Easing.out(Easing.ease) }),
        withTiming(1.3, { duration: PULSE_MS * 0.2, easing: Easing.linear }),
        withTiming(1, { duration: PULSE_MS * 0.4, easing: Easing.out(Easing.ease) }),
      ),
      -1,
    )
    return () => cancelAnimation(scale)
  }, [props.active, reduced, scale])
  const animated = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }))
  return (
    <Animated.View
      style={[
        styles.dotInner,
        { backgroundColor: props.active ? (tokens.uiTheme === 'liquid-glass' ? tokens.color.text : tokens.color.accent) : tokens.color.textMuted },
        animated,
      ]}
    />
  )
}

/**
 * 标题的 shimmer：`ReplyArea.module.css:35-57` `.shimmer`。
 *
 * 旧版是「渐变 + `background-clip: text` + 背景位移 300% → 0」（2s ease-out infinite）。
 * RN 没有 `background-clip: text`，也没有 CSS 渐变（`expo-linear-gradient` 属新依赖，禁止）——
 * 所以用**同名时长**的不透明度呼吸代替：文字落到 `label-secondary` ↔ `label-caption` 之间
 * （旧版渐变两端正好是这两条 alias，`:40-43`），节奏 2s ease-out。这是本文件唯一一处
 * 「动效语义相同、视觉不同」的降级，已记入 gaps。
 */
function ShimmerText(props: { readonly children: ReactNode; readonly color: string }): ReactElement {
  const reduced = useReducedMotion()
  const fade = useSharedValue(1)
  useEffect(() => {
    if (reduced) {
      cancelAnimation(fade)
      fade.value = 1
      return () => cancelAnimation(fade)
    }
    fade.value = withRepeat(
      withSequence(
        withTiming(0.45, { duration: SHIMMER_MS / 2, easing: Easing.out(Easing.ease) }),
        withTiming(1, { duration: SHIMMER_MS / 2, easing: Easing.in(Easing.ease) }),
      ),
      -1,
    )
    return () => cancelAnimation(fade)
  }, [reduced, fade])
  const animated = useAnimatedStyle(() => ({ opacity: fade.value }))
  return (
    <Animated.Text style={[styles.titleText, { color: props.color }, animated]}>
      {props.children}
    </Animated.Text>
  )
}

/** 「已等待 Ns」的 1Hz 秒表：旧版 `WaitNotice.tsx:14-22` 的 `useElapsedSeconds` 逐行对照。 */
function ElapsedSeconds(props: {
  readonly startedAtMs: number
  readonly format: (seconds: number) => string
  readonly color: string
}): ReactElement {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [props.startedAtMs])
  // `waitSeconds()` 口径：向下取整到秒，最小 0
  const seconds = Math.max(0, Math.floor((now - props.startedAtMs) / 1000))
  return (
    <Text style={[styles.waitingElapsed, { color: props.color }]} accessibilityElementsHidden>
      {`· ${props.format(seconds)}`}
    </Text>
  )
}

/** 搜索词轮播：旧版 `ReplyArea.tsx:41-51` 的 `useTicker(active, 2000)` + `queries[tick % len]`。 */
function RotatingQuery(props: {
  readonly queries: readonly string[]
  readonly color: string
}): ReactElement | null {
  const [tick, setTick] = useState(0)
  const rotating = props.queries.length > 1
  useEffect(() => {
    if (!rotating) {
      return undefined
    }
    const timer = setInterval(() => setTick((value) => value + 1), QUERY_ROTATE_MS)
    return () => clearInterval(timer)
  }, [rotating])
  const text = props.queries[props.queries.length === 0 ? 0 : tick % props.queries.length]
  if (text === undefined) {
    return null
  }
  return (
    <Text style={[styles.query, { color: props.color }]} numberOfLines={1}>
      {text}
    </Text>
  )
}

/* ══════════════════════════════════════════════════════════════════════════
 * 时间线的零件
 * ══════════════════════════════════════════════════════════════════════════ */

/**
 * 步骤左侧的竖线：`ReplyArea.module.css:59-70` `.withLine, .content::after`
 * `left: 7.5px; top: 31px; width: 1px; height: calc(100% - 24px)`。
 * RN 没有 `calc()`，用 `top: 31` + `bottom: -7` 还原（高度 = 100% − 31 + 7 = 100% − 24）；
 * `.content.lastItem::after`（`:79-81`）是 `calc(100% - 32px)`，对应 `bottom: 1`。
 */
function StepLine(props: { readonly last: boolean }): ReactElement {
  const tokens = useTokens()
  return (
    <View
      pointerEvents="none"
      style={[
        styles.stepLine,
        props.last ? styles.stepLineLast : null,
        { backgroundColor: tokens.color.labelDimmed },
      ]}
    />
  )
}

/** 思考 / 过程性正文：`ReplyArea.module.css:72-107` `.content` + `.dot` + `.dotInner`（`ReplyArea.tsx:195-210`） */
function ContentItem(props: {
  readonly children: ReactNode
  readonly active: boolean
  readonly last: boolean
}): ReactElement {
  return (
    <View style={[styles.content, props.last ? styles.contentLast : null]}>
      {/* `:59-70` 的竖线（`.content::after`）：最后一项不放长线，改走 `:79-81` 的短一档 */}
      <StepLine last={props.last} />
      {/* `:85-94` `.dot`：16×16 的居中槽，点本身 5×5 由 `PulseDot` 画 */}
      <View style={styles.dot} pointerEvents="none">
        <PulseDot active={props.active} />
      </View>
      {props.children}
    </View>
  )
}

/** 网页链接：`ReplyArea.module.css:235-278` `.page` / `.pageText` / `.pageIcon` / `.pageDone` / `.pageFailed` */
function PageLink(props: { readonly page: ReplyPageLink }): ReactElement {
  const tokens = useTokens()
  const failed = props.page.status === 'failed'
  return (
    <Pressable
      disabled={failed || props.page.onPress === undefined}
      onPress={props.page.onPress}
      accessibilityRole={props.page.onPress === undefined ? 'text' : 'link'}
      accessibilityLabel={props.page.title}
      accessibilityHint={failed ? (props.page.failedHint ?? undefined) : undefined}
      accessibilityState={{ disabled: failed }}
      style={styles.page}
      testID={props.page.id}
    >
      {({ pressed }) => (
        <>
          {/* `.pageText`（`:243-255`）：13/20、下划线 dotted、下划线色 `label-caption`、偏移 4px（RN 无此属性） */}
          <Text
            numberOfLines={1}
            style={[
              styles.pageText,
              {
                color: failed
                  ? tokens.color.labelCaption
                  : pressed
                    ? tokens.color.text
                    : tokens.color.textSecondary,
                textDecorationColor: pressed && !failed ? tokens.color.textMuted : tokens.color.labelCaption,
              },
            ]}
          >
            {props.page.title}
          </Text>
          {/* `.pageIcon`（`:257-261`）：`bottom: 1px` → translateY(-1)；图标本体是 8×14 的右上方箭头 */}
          <View style={[styles.pageIcon, { opacity: failed ? 0.6 : 1 }]}>
            <IconRightUpOutline14
              size={14}
              color={failed ? tokens.color.labelCaption : tokens.color.textSecondary}
            />
          </View>
        </>
      )}
    </Pressable>
  )
}

/** 工具行外壳：`ReplyArea.module.css:207-227` `.tool` / `.toolIcon` / `.toolBody`（`ReplyArea.tsx:292-305`） */
function ToolRow(props: {
  readonly icon: ReactElement
  readonly children: ReactNode
  readonly last: boolean
}): ReactElement {
  return (
    <View style={styles.tool}>
      <StepLine last={props.last} />
      {/* `.rowIcon`（`:127-137`）：`margin-right: 6px; padding: 1px`，svg 14×14；`.toolIcon` 再 `margin-top: 4px` */}
      <View style={[styles.rowIcon, styles.toolIcon]}>{props.icon}</View>
      {/* `.toolBody`（`:220-227`）：`flex-wrap: wrap; align-items: center; row-gap: 6px; width: calc(100% - 30px)` */}
      <View style={styles.toolBody}>{props.children}</View>
    </View>
  )
}

/** 搜索行本体：`ReplyArea.module.css:139-199` `.row` / `.row.clickable` / `.row.active` / `.prefix` / `.summary` / `.query` */
function SearchRow(props: { readonly step: Extract<ReplyAreaStep, { kind: 'search' }>; readonly last: boolean }): ReactElement {
  const tokens = useTokens()
  const step = props.step
  const wip = step.status === 'wip'
  const failed = step.status === 'failed'
  const clickable = !wip && step.onPress !== undefined
  const queries = step.queries ?? NO_QUERIES
  return (
    <Pressable
      disabled={!clickable}
      onPress={step.onPress}
      accessibilityRole={clickable ? 'button' : 'text'}
      accessibilityState={{ disabled: !clickable, expanded: step.active === true }}
      style={styles.row}
      testID={step.key}
    >
      {({ pressed }) => (
        <>
          {/* `.clickable::before` / `.active::before`（`:153-179`）：左 -10、宽 +20、高 100%−6、圆角 100、
              不透明度 0→1；hover 底 `interactive-bg-hover`、展开态底 `interactive-bg-active`。
              RN 无 hover：按下即等价于旧版 hover（与 IconButton 的按压口径一致）。 */}
          {clickable || step.active === true ? (
            <View
              pointerEvents="none"
              style={[
                styles.rowPill,
                {
                  backgroundColor:
                    step.active === true
                      ? tokens.color.bgPressed
                      : pressed
                        ? tokens.color.interactiveHover
                        : 'transparent',
                  opacity: step.active === true || pressed ? 1 : 0,
                },
              ]}
            />
          ) : null}
          <StepLine last={props.last} />
          <View style={styles.rowIcon}>
            {failed ? (
              <IconSearchWarningOutline16 size={14} color={tokens.color.textSecondary} />
            ) : (
              <IconSearchOutline16 size={14} color={tokens.color.textSecondary} />
            )}
          </View>
          {wip && queries.length > 0 ? (
            <>
              <Text style={[styles.prefix, { color: tokens.color.textSecondary }]}>{step.intro ?? ''}</Text>
              <RotatingQuery queries={queries} color={tokens.color.textSecondary} />
            </>
          ) : step.label !== undefined ? (
            <Text numberOfLines={1} style={[styles.rowSummary, { color: tokens.color.textSecondary }]}>
              {step.label}
            </Text>
          ) : null}
          {step.thumbs === undefined ? null : <View style={styles.rowIcon}>{step.thumbs}</View>}
        </>
      )}
    </Pressable>
  )
}

const NO_QUERIES: readonly string[] = Object.freeze([])

/** 关键词标签：`ReplyArea.module.css:280-316` `.chip` / `.chipFailed` / `.chipIcon` / `.chipText`（`ReplyArea.tsx:387-401`） */
function PatternChip(props: { readonly item: ReplyPatternChip }): ReactElement {
  const tokens = useTokens()
  const failed = props.item.status === 'failed'
  return (
    <View
      style={[
        styles.chip,
        { backgroundColor: tokens.color.markdownTag },
      ]}
    >
      {props.item.status === 'wip' ? null : (
        <View style={styles.chipIcon}>
          {/* `.chipIcon svg { width: 12px; height: 12px }`（`:302-310`） */}
          {failed ? (
            <IconCloseFill14 size={12} color={tokens.color.labelCaption} />
          ) : (
            <IconCheckedOutline14 size={12} color={tokens.color.textSecondary} />
          )}
        </View>
      )}
      <Text
        numberOfLines={1}
        style={[styles.chipText, { color: failed ? tokens.color.labelCaption : tokens.color.textSecondary }]}
      >
        {props.item.pattern}
      </Text>
    </View>
  )
}

/* ══════════════════════════════════════════════════════════════════════════
 * ReplyArea：思考 / 工具步骤的时间线
 * ══════════════════════════════════════════════════════════════════════════ */

/**
 * 旧版 `ReplyArea.tsx:58-133`。
 *
 * 三档显隐（旧版 `thinkingDisplay.ts` 的 `resolveThinkingLayout`，本组件只吃结果）：
 *   · 有标题 + 收起 → 只有标题行；
 *   · 有标题 + 展开 → 标题行 + 步骤；
 *   · 没标题（未开深度思考）→ 只有工具步骤，永不画标题。
 */
export function ReplyArea(props: ReplyAreaProps): ReactElement | null {
  const tokens = useTokens()
  // 受控优先：`expanded` 传了就用它（调用方持状态），没传就组件自持
  const [uncontrolled, setUncontrolled] = useState(false)
  const expanded = props.expanded ?? uncontrolled
  const steps = props.steps ?? NO_STEPS
  const title = props.title ?? null
  const toggle = (): void => {
    const next = !expanded
    if (props.expanded === undefined) {
      setUncontrolled(next)
    }
    props.onToggleExpanded?.(next)
  }
  // 旧版 `:90-92`：一个步骤都没有、也没有标题时整块不出（首字等待交给消息层的 `.waiting`）
  if (title === null && steps.length === 0) {
    return null
  }
  const showSteps = title === null || expanded
  return (
    <View style={styles.area} testID={props.testID}>
      {title === null ? null : (
        <Pressable
          onPress={toggle}
          hitSlop={{ top: 5, bottom: 5 }}
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityLabel={title.text}
          style={({ pressed }) => [styles.title, pressed && { opacity: 0.65 }]}
        >
          {/* `.titleIcon`（`:20-24`）`margin-right: 6px` + `--dsw-alias-brand-primary`；
              `.stoppedIcon`（`:26-28`）换成 `--dsw-alias-label-tertiary`。图标本体 16×16 */}
          <View style={styles.titleIcon}>
            <IconThinkOutline16
              size={16}
              color={title.stopped === true ? tokens.color.textMuted : (tokens.uiTheme === 'liquid-glass' ? tokens.color.text : tokens.color.accent)}
            />
          </View>
          {/* `.titleText`（`:30-33`）`--dsw-font-markdown-base` = 16/28；
              `.shimmer`（`:35-48`）流式态走 ShimmerText */}
          {title.shimmer === true ? (
            <ShimmerText color={tokens.color.textSecondary}>
              {title.text}
            </ShimmerText>
          ) : (
            <Text style={[styles.titleText, { color: tokens.color.textSecondary }]}>{title.text}</Text>
          )}
          {/* `ReplyArea.tsx:114`：展开画向下箭头，收起画向右箭头（14 档，颜色继承 `.title`） */}
          {expanded ? (
            <IconChevronDownOutline14 size={14} color={tokens.color.textSecondary} />
          ) : (
            <IconChevronRightOutline14 size={14} color={tokens.color.textSecondary} />
          )}
        </Pressable>
      )}
      {showSteps
        ? steps.map((step, index) => (
            <StepItem
              key={step.key}
              step={step}
              last={index === steps.length - 1}
              renderThinking={props.renderThinking}
              renderStepText={props.renderStepText}
            />
          ))
        : null}
    </View>
  )
}

const StepItem = (props: {
  readonly step: ReplyAreaStep
  readonly last: boolean
  readonly renderThinking?: (text: string) => ReactElement
  readonly renderStepText?: (markdown: string) => ReactElement
}): ReactElement | null => {
  const tokens = useTokens()
  const step = props.step
  switch (step.kind) {
    case 'thinking':
    case 'text': {
      const active = step.kind === 'thinking' && step.active === true
      const render = step.kind === 'thinking' ? props.renderThinking : props.renderStepText
      return (
        <ContentItem active={active} last={props.last}>
          {/* `thinking.markdown.css:1-3`：思考正文 14/24（`--dsw-font-markdown-small`）+ `label-secondary`。
              注入的渲染器要用同一套字号/边距时取 `resolveThinkingMarkdown(tokens)`。 */}
          {render === undefined ? (
            <Text style={[styles.thinkText, { color: tokens.color.textSecondary }]}>{step.text}</Text>
          ) : (
            render(step.text)
          )}
        </ContentItem>
      )
    }
    case 'search':
      return <SearchRow step={step} last={props.last} />
    case 'open':
      return (
        <ToolRow
          last={props.last}
          icon={
            step.allFailed ? (
              <IconBrowseWarningOutline16 size={14} color={tokens.color.textSecondary} />
            ) : (
              <IconBrowseOutline16 size={14} color={tokens.color.textSecondary} />
            )
          }
        >
          {step.allFailed ? (
            <Text style={[styles.toolText, { color: tokens.color.textSecondary }]}>
              {step.failLabel ?? ''}
            </Text>
          ) : (
            <>
              {/* `.intro`（`:229-233`）：`margin-right: 6px` + `font-variant: tabular-nums` */}
              <Text style={[styles.intro, { color: tokens.color.textSecondary }]}>{step.intro}</Text>
              {step.pages.slice(0, 5).map((page) => (
                <PageLink key={page.id} page={page} />
              ))}
              {/* `.chip`（`:280-295`）：「查看全部」胶囊 */}
              {step.pages.length > 5 && step.overflowLabel !== undefined ? (
                <Pressable
                  onPress={step.onOverflowPress}
                  accessibilityRole="button"
                  style={styles.chip}
                  testID={step.key}
                >
                  {({ pressed }) => (
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.chipText,
                        {
                          color: pressed ? tokens.color.text : tokens.color.textSecondary,
                          backgroundColor: tokens.color.markdownTag,
                        },
                      ]}
                    >
                      {step.overflowLabel ?? ''}
                    </Text>
                  )}
                </Pressable>
              ) : null}
            </>
          )}
        </ToolRow>
      )
    case 'find':
      return (
        <ToolRow
          last={props.last}
          icon={
            step.allFailed ? (
              <IconBrowseWarningOutline16 size={14} color={tokens.color.textSecondary} />
            ) : (
              <IconBrowseOutline16 size={14} color={tokens.color.textSecondary} />
            )
          }
        >
          {step.allFailed ? (
            <Text style={[styles.toolText, { color: tokens.color.textSecondary }]}>
              {step.failLabel ?? ''}
            </Text>
          ) : (
            <>
              <Text style={[styles.intro, { color: tokens.color.textSecondary }]}>{step.intro}</Text>
              {step.patterns.map((item) => (
                <PatternChip key={item.id} item={item} />
              ))}
            </>
          )}
        </ToolRow>
      )
    case 'readLink':
      return (
        <ToolRow last={props.last} icon={<IconLinkOutline16 size={14} color={tokens.color.textSecondary} />}>
          {/* `ReplyArea.tsx:413`：这一行的文案带 `.shimmer`（正在读链接） */}
          <ShimmerText color={tokens.color.textSecondary}>
            {step.label}
          </ShimmerText>
          {step.pages.map((page) => (
            <PageLink key={page.id} page={page} />
          ))}
        </ToolRow>
      )
    default:
      return null
  }
}

/* ══════════════════════════════════════════════════════════════════════════
 * AssistantWait：首字等待占位（`AssistantMessage.module.css:14-95`）
 * ══════════════════════════════════════════════════════════════════════════ */

export interface AssistantWaitProps {
  readonly indicatorLabel?: string
  /** 阶段名（旧版 `waitingText`，`WaitNotice.tsx:31-33`）；不给就只画三点 */
  readonly phaseLabel?: string
  /** 阶段开始时刻：给了才出「已等待 Ns」（旧版 1Hz 叶子，`WaitNotice.tsx:14-22`） */
  readonly startedAtMs?: number
  /** 「已等待 {n}s」的格式化（i18n 归调用方，key = `waitElapsed`） */
  readonly formatElapsed?: (seconds: number) => string
  /** 30s / 60s 的追加行（旧版 `waitTierLine`，`WaitNotice.tsx:37-41`） */
  readonly tierLabel?: string
  readonly testID?: string
}

/**
 * `.waiting`（`:14-22`）：`flex; align-items: center; flex-wrap: wrap; min-height: 34px;
 * column-gap: 6px; row-gap: 2px` —— 两行也不会被裁掉，所以用 `minHeight` 不用 `height`。
 * `.waitingDots`（`:24-28`）`gap: 4px`；`.waitingText` / `.waitingElapsed`（`:31-43`）13/20、
 * `label-secondary`、秒数 `tabular-nums`；`.waitingTier`（`:46-52`）12/18 + `opacity: 0.85`，
 * `flex-basis: 100%` 独占一行；等待区不提供停止操作，统一由输入栏停止键中断本轮。
 */
export function AssistantWait(props: AssistantWaitProps): ReactElement {
  const tokens = useTokens()
  return (
    <View style={styles.waiting} testID={props.testID}>
      {props.indicatorLabel !== undefined ? (
        <StreamCursor accessibilityLabel={props.indicatorLabel} />
      ) : (
        <View style={styles.waitingDots}>
          <FadingDot delayMs={0} />
          <FadingDot delayMs={100} />
          <FadingDot delayMs={200} />
        </View>
      )}
      {props.phaseLabel === undefined ? null : (
        <Text style={[styles.waitingText, { color: tokens.color.textSecondary }]}>{props.phaseLabel}</Text>
      )}
      {props.startedAtMs === undefined || props.formatElapsed === undefined ? null : (
        <ElapsedSeconds
          startedAtMs={props.startedAtMs}
          format={props.formatElapsed}
          color={tokens.color.textSecondary}
        />
      )}
      {props.tierLabel === undefined ? null : (
        <Text style={[styles.waitingTier, { color: tokens.color.textSecondary }]}>{props.tierLabel}</Text>
      )}
    </View>
  )
}

/* ══════════════════════════════════════════════════════════════════════════
 * AssistantNotice：断流 / 真错误提示条（`AssistantMessage.module.css:97-223`）
 * ══════════════════════════════════════════════════════════════════════════ */

/** 三档语气：`error`（真错误，红）/ `soft`（中性）/ `warn`（琥珀，`AssistantMessage.module.css:112-128`） */
export type ReplyNoticeTone = 'error' | 'soft' | 'warn'

export interface ReplyNoticeAction {
  readonly label: string
  readonly onPress: () => void
  readonly testID: string
}

export interface AssistantNoticeProps {
  readonly tone: ReplyNoticeTone
  /** 提示文案（旧版 `notice.text`，已脱敏 / 截断） */
  readonly text: string
  /** 动作：打开设置 / 去充值 / 复制诊断…（旧版 `noticeAction`，≥44×44 命中区） */
  readonly actions?: readonly ReplyNoticeAction[]
  /** 「查看上游原文」的开关文案（旧版 `upstreamDetailToggle`） */
  readonly upstreamLabel?: string
  /** 上游原文（旧版 `notice.upstream`，服务层已截断到 200 字并脱敏） */
  readonly upstream?: string
  /** 受控折叠；不给则组件自持（对应旧版 `<details>`） */
  readonly upstreamExpanded?: boolean
  readonly onToggleUpstream?: (next: boolean) => void
  readonly testID?: string
  /** 「查看上游原文」开关的 testID（同上，不拼字符串） */
  readonly upstreamTestID?: string
}

/**
 * `.notice`（`:97-110`）：`flex; align-items: flex-start; gap: 6px; margin-top: 8px;
 * 14px/22px; --dsw-alias-state-error-primary`；`> svg` 再 `margin-top: 4px` + `flex-shrink: 0`。
 * `.noticeSoft`（`:122-124`）中性；`.noticeWarn`（`:126-128`）`--dsw-static-amber-600`。
 * `.noticeBody`（`:135-145`）列容器 + `min-width: 0`（折叠区才能独占一行）。
 */
export function AssistantNotice(props: AssistantNoticeProps): ReactElement {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const [uncontrolled, setUncontrolled] = useState(false)
  const expanded = props.upstreamExpanded ?? uncontrolled
  const toneColor =
    props.tone === 'soft'
      ? tokens.color.textSecondary
      : props.tone === 'warn'
        ? tokens.palette.amber600
        : tokens.color.danger
  const toggle = (): void => {
    const next = !expanded
    if (props.upstreamExpanded === undefined) {
      setUncontrolled(next)
    }
    props.onToggleUpstream?.(next)
  }
  const actions = props.actions ?? []
  return (
    <View style={styles.notice} testID={props.testID}>
      {/* `:166`：只有真错误（tone 为空那一档）才给 ⚠ 图标，断流两档不画 */}
      {props.tone === 'error' ? (
        <View style={styles.noticeIcon}>
          <IconWarningOutline16 size={16} color={tokens.color.danger} />
        </View>
      ) : null}
      <View style={styles.noticeBody}>
        <Text style={[styles.noticeText, { color: toneColor }]} selectable>
          {props.text}
        </Text>
        {actions.length === 0 ? null : (
          <View style={styles.noticeActions}>
            {actions.map((action) => (
              <Pressable
                key={action.label}
                onPress={action.onPress}
                accessibilityRole="button"
                style={styles.noticeAction}
                testID={action.testID}
              >
                {({ pressed }) => (
                  <Text
                    style={[
                      styles.noticeActionText,
                      {
                        color: tokens.uiTheme === 'liquid-glass' ? tokens.color.text : tokens.color.brandText,
                        textDecorationLine: pressed ? 'underline' : 'none',
                      },
                    ]}
                  >
                    {action.label}
                  </Text>
                )}
              </Pressable>
            ))}
          </View>
        )}
        {props.upstream === undefined || props.upstreamLabel === undefined ? null : (
          <View>
            {/* `.noticeUpstream`（`:185-202`）：12/18 + `label-secondary`，`margin-top: 2px`；
                `<summary>` 的命中区 `min-height: 44px` + `padding: 0 4px` + 品牌色 */}
            <Pressable
              onPress={toggle}
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              style={styles.noticeUpstreamToggle}
              testID={props.upstreamTestID}
            >
              <Text style={[styles.noticeUpstreamToggleText, { color: tokens.uiTheme === 'liquid-glass' ? tokens.color.text : tokens.color.brandText }]}>
                {props.upstreamLabel}
              </Text>
            </Pressable>
            {expanded ? (
              /* `.noticeUpstreamText`（`:210-223`）：`margin: 0 0 4px`、`padding: 6px 8px`、
                 `max-height: 180px`、底 `--dsw-alias-bg-skeleton`、12/18、`font-family: inherit`（不是等宽！） */
              <Text style={[styles.noticeUpstreamText, isLiquidGlass ? { backgroundColor: isDark ? 'rgba(255, 255, 255, 0.065)' : 'rgba(245, 245, 248, 0.76)', borderWidth: StyleSheet.hairlineWidth, borderColor: isDark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(0, 0, 0, 0.07)', borderRadius: 10, color: tokens.color.textSecondary } : { backgroundColor: tokens.color.inputFill, color: tokens.color.textSecondary }]} selectable>
                {props.upstream}
              </Text>
            ) : null}
          </View>
        )}
      </View>
    </View>
  )
}

/* ══════════════════════════════════════════════════════════════════════════
 * AssistantSourceSummary：来源摘要胶囊（`AssistantMessage.module.css:252-281`）
 * ══════════════════════════════════════════════════════════════════════════ */

export interface AssistantSourceSummaryProps {
  /** 右侧文案（旧版 `messageSearchSummary` / `messageSearchSummaries`，已带 count） */
  readonly label: string
  /** 左侧缩略图槽（旧版 `<SiteThumbnails>`；本包未复刻，调用方注入） */
  readonly thumbs?: ReactNode
  /** 面板正展开（旧版 `.summaryActive`） */
  readonly active?: boolean
  readonly onPress?: () => void
  readonly testID?: string
}

/**
 * `.summary`：`flex; align-items: center; width: fit-content; margin-top: 16px;
 * padding: 4px 10px 4px 4px; border-radius: 100px; background: interactive-bg-hover;
 * color: label-primary; font: markdown-small(14/24)`；hover / 展开态底换成
 * `interactive-bg-active`（`:276-280`）。`> span:last-child { margin-left: 6px }`。
 */
export function AssistantSourceSummary(props: AssistantSourceSummaryProps): ReactElement {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.onPress === undefined}
      accessibilityRole="button"
      accessibilityState={{ expanded: props.active === true }}
      accessibilityLabel={props.label}
      style={styles.summary}
      testID={props.testID}
    >
      {({ pressed }) => (
        <>
          <View
            pointerEvents="none"
            style={[
              styles.summaryFill,
              isLiquidGlass
                ? [
                    {
                      backgroundColor:
                        props.active === true || pressed
                          ? (isDark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(0, 0, 0, 0.088)')
                          : (isDark ? 'rgba(255, 255, 255, 0.075)' : 'rgba(0, 0, 0, 0.045)'),
                    },
                    liquidGlassRimStyle(isDark, props.active === true ? 'active' : 'control'),
                  ]
                : { backgroundColor: props.active === true || pressed ? tokens.color.bgPressed : tokens.color.interactiveHover },
            ]}
          />
          {props.thumbs === undefined ? null : <View style={styles.summaryThumbs}>{props.thumbs}</View>}
          <Text style={[styles.summaryText, { color: tokens.color.text }]}>{props.label}</Text>
        </>
      )}
    </Pressable>
  )
}

/* ══════════════════════════════════════════════════════════════════════════
 * AssistantActionRow：回答下方动作行（`AssistantMessage.module.css:225-250`）
 * ══════════════════════════════════════════════════════════════════════════ */

/** 一颗 16px 图标按钮的配置（旧版 `IconButton` + `data-testid`） */
export interface AssistantActionButton {
  readonly label: string
  readonly testID: string
  readonly onPress: () => void
  readonly disabled?: boolean
}

export interface AssistantActionRowProps {
  /** 行首（旧版分支切换器 / 「从这里分支」入口），与 `.bottom` 同一个 `gap: 10px` 排 */
  readonly leading?: ReactNode
  readonly branch?: AssistantActionButton
  readonly copy?: AssistantActionButton
  /** 朗读按钮（旧版 `ReadAloudButton`；本仓库未复刻，交给调用方注入） */
  readonly readAloud?: ReactNode
  /** 回复本轮 token 用量入口（准确数据与详情卡片由调用方注入） */
  readonly usage?: ReactNode
  readonly regenerate?: AssistantActionButton
  readonly feedback?: AssistantActionButton
  /** 「继续生成」（旧版 `<Button variant="outlined" size="s">` + `.continueButton { margin-left: auto }`） */
  readonly continueButton?: AssistantActionButton
  /**
   * `.actions { opacity: 0 }` + `.alwaysShow { opacity: 1 }`（`:236-246`）：旧版除最后一条外
   * hover 才显。RN 没有 hover，按本模块口径**一律常显**（`alwaysShow` 保留给将来做长按显隐）。
   */
  readonly alwaysShow?: boolean
  readonly testID?: string
}

/**
 * `.bottom`（`:225-234`）：`position: relative; left: -6px; flex; align-items: center;
 * flex-wrap: wrap; gap: 10px; padding-top: 12px; padding-bottom: 10px`。
 * `left: -6` → `marginLeft: -6`（负偏移抵掉图标按钮自身的透明内边距，让图标视觉左沿与正文对齐）。
 * `.actions`（`:236-242`）内部 `gap: 10px`。五个 16px 图标按钮全部来自 `../icons`（真 SVG，不是 View 拼形状）。
 */
const COPY_FEEDBACK_MS = 1500

/**
 * 复制动作图标按钮：点击后就地将复制图标切为打勾图标 1.5s 再恢复（零新 UI 元素，U9）。
 * 同时用于助手与用户消息底部动作行，保持 ChatWorkbench 零 useState 约束。
 */
export function CopyActionButton(props: {
  readonly label: string
  readonly onPress: () => void
  readonly disabled?: boolean
  readonly testID?: string
}): ReactElement {
  const tokens = useTokens()
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
      }
    }
  }, [])
  const handlePress = (): void => {
    props.onPress()
    setCopied(true)
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      setCopied(false)
    }, COPY_FEEDBACK_MS)
  }
  return (
    <IconButton
      size="xs"
      accessibilityLabel={props.label}
      disabled={props.disabled === true}
      onPress={handlePress}
      testID={props.testID}
    >
      {copied ? (
        <IconCheckOutline16 size={16} color={tokens.uiTheme === 'liquid-glass' ? tokens.color.text : tokens.color.accent} />
      ) : (
        <IconCopyOutline16 size={16} color={tokens.color.textMuted} />
      )}
    </IconButton>
  )
}

export function AssistantActionRow(props: AssistantActionRowProps): ReactElement {
  const tokens = useTokens()
  const glyph = tokens.color.textMuted
  return (
    <View style={styles.bottom} testID={props.testID}>
      {props.leading}
      <View style={styles.actions}>
        {props.branch === undefined ? null : (
          <IconButton
            size="xs"
            accessibilityLabel={props.branch.label}
            disabled={props.branch.disabled === true}
            onPress={props.branch.onPress}
            testID={props.branch.testID}
          >
            <IconBranchOutline16 size={16} color={glyph} />
          </IconButton>
        )}
        {props.copy === undefined ? null : (
          <CopyActionButton
            label={props.copy.label}
            disabled={props.copy.disabled === true}
            onPress={props.copy.onPress}
            testID={props.copy.testID}
          />
        )}
        {props.readAloud}
        {props.usage}
        {props.regenerate === undefined ? null : (
          <IconButton
            size="xs"
            accessibilityLabel={props.regenerate.label}
            disabled={props.regenerate.disabled === true}
            onPress={props.regenerate.onPress}
            testID={props.regenerate.testID}
          >
            <IconRefreshOutline16 size={16} color={glyph} />
          </IconButton>
        )}
        {props.feedback === undefined ? null : (
          <IconButton
            size="xs"
            accessibilityLabel={props.feedback.label}
            disabled={props.feedback.disabled === true}
            onPress={props.feedback.onPress}
            testID={props.feedback.testID}
          >
            <IconFeedbackOutline16 size={16} color={glyph} />
          </IconButton>
        )}
      </View>
      {props.continueButton === undefined ? null : (
        <View style={styles.continueButton}>
          <Button
            variant="secondary"
            size="s"
            label={props.continueButton.label}
            disabled={props.continueButton.disabled === true}
            onPress={props.continueButton.onPress}
            testID={props.continueButton.testID}
          />
        </View>
      )}
    </View>
  )
}

/* ══════════════════════════════════════════════════════════════════════════
 * thinking.markdown.css 的排版口径（供注入的 markdown 渲染器取同一套值）
 * ══════════════════════════════════════════════════════════════════════════ */

export interface ThinkingMarkdownTokens {
  /** `.ds-think-content .ds-markdown`（`:1-3`）：`--dsw-font-markdown-small` = 14/24，色 `label-secondary` */
  readonly text: { readonly fontSize: number; readonly lineHeight: number; readonly color: string }
  /** 标题（`:14-21`）：`--dsw-font-markdown-small-strong` = 14/24/600 */
  readonly heading: { readonly fontSize: number; readonly lineHeight: number; readonly fontWeight: '600'; readonly color: string }
  /** `code`（`:23-25`）：`--dsw-font-markdown-code-block` = 13/22 等宽 */
  readonly code: { readonly fontSize: number; readonly lineHeight: number }
  /** h1-h6 与段落（`:5-13`）：`margin: 12px 0` */
  readonly blockMargin: number
  /** `hr`（`:27-29`）：`margin: 28px 0` */
  readonly hrMargin: number
  /** `blockquote`（`:31-33`）：`margin: 12px 0 0` */
  readonly quoteMarginTop: number
  /** `ul, ol`（`:35-38`）：`margin: 12px 0` */
  readonly listMargin: number
  /** 标题紧跟列表（`:47-56`）：`margin-top: 4px` */
  readonly headingBeforeListMargin: number
  /** 段落紧跟列表（`:70-73`）：`margin-top: 4px` */
  readonly paragraphBeforeListMargin: number
  /** 标题在列表前（`:60-69`）：`margin-bottom: 4px` */
  readonly headingBeforeListBottom: number
  /** 段落在有序列数前（`:75-77`）：`margin-bottom: 4px` */
  readonly paragraphBeforeListBottom: number
  /** `li > ul/ol`（`:79-82`）：`margin-top: 2px` */
  readonly nestedListMarginTop: number
  /** `li > .ds-markdown-paragraph`（`:83-85`）：`margin: 2px 0` */
  readonly listParagraphMargin: number
  /** `li:not(:first-child)`（`:86-88`）：`margin-top: 2px` */
  readonly listItemGap: number
  /** `.ds-markdown-cite`（`:93-98`）：`margin: 0 2px`，相邻引用左边距归零 */
  readonly citeMargin: number
}

/**
 * 把 `thinking.markdown.css` 的排版口径算成 RN 值。
 *
 * 注意 `--dsw-font-markdown-small` 是**阅读设置**驱动的一组变量（`theme.css:260-261` →
 * `reading.css:29-30`），默认档 14/24；用户把字号调到别的档时，调用方应改用
 * `resolveReading({size, weight, line})` 的 `small` / `smallStrong` 覆盖这两个字段。
 */
export const resolveThinkingMarkdown = (tokens: Tokens): ThinkingMarkdownTokens => ({
  text: { fontSize: tokens.type.small.fontSize, lineHeight: tokens.type.small.lineHeight, color: tokens.color.textSecondary },
  heading: {
    fontSize: tokens.type.smallStrong.fontSize,
    lineHeight: tokens.type.smallStrong.lineHeight,
    fontWeight: '600',
    color: tokens.color.textSecondary,
  },
  code: { fontSize: tokens.type.mono.fontSize, lineHeight: tokens.type.mono.lineHeight },
  blockMargin: 12,
  hrMargin: 28,
  quoteMarginTop: 12,
  listMargin: 12,
  headingBeforeListMargin: 4,
  paragraphBeforeListMargin: 4,
  headingBeforeListBottom: 4,
  paragraphBeforeListBottom: 4,
  nestedListMarginTop: 2,
  listParagraphMargin: 2,
  listItemGap: 2,
  citeMargin: 2,
})

/* ══════════════════════════════════════════════════════════════════════════
 * 静态几何：数值全部逐条抄旧版 CSS，颜色留到渲染时从 tokens 取。
 * ══════════════════════════════════════════════════════════════════════════ */

const styles = StyleSheet.create({
  /* ── ReplyArea.module.css ─────────────────────────────────────────────── */

  /** `ReplyArea.module.css:1-3` `.area { margin-bottom: 10px }` */
  area: { marginBottom: metrics.space.gap },

  /** `:5-18` `.title { display:flex; align-items:center; height:34px; margin-bottom:2px }`（color 逐档取 token） */
  title: { flexDirection: 'row', alignItems: 'center', height: 34, marginBottom: metrics.space.xxs },

  /** `:20-24` `.titleIcon { display:flex; margin-right:6px }`（color = brand-primary / stoppedIcon = label-tertiary） */
  titleIcon: { flexDirection: 'row', marginRight: metrics.space.half },

  /** `:30-33` `.titleText { margin-right:6px; font: --dsw-font-markdown-base }` —— 16/28 由 token 铺 */
  titleText: { marginRight: metrics.space.half, fontSize: metrics.type.body.fontSize, lineHeight: 28, fontWeight: '400' },

  /**
   * `:59-70` `.withLine, .content::after`
   * `position:absolute; left:7.5px; top:31px; width:1px; height:calc(100% - 24px)`。
   * `height: calc(100% - 24px)` 在 RN 用 `top:31 / bottom:-7` 表达（31 + H − 7 = H + 24... 见下）：
   * 绝对定位下 `height = 父高 − top − bottom`，要 `H − 24` 就得 `bottom = −7`。
   */
  stepLine: { position: 'absolute', left: 7.5, top: 31, width: 1, bottom: -7 },

  /** `:79-81` `.content.lastItem::after { height: calc(100% - 32px) }` → `bottom: 1` */
  stepLineLast: { bottom: 1 },

  /** `:72-74` `.content { position:relative; padding: 5px 0 5px 22px }` */
  content: { position: 'relative', paddingTop: metrics.space.tiny, paddingBottom: metrics.space.tiny, paddingLeft: metrics.space.wide },

  /** `:76-78` `.content.lastItem { padding-bottom: 0 }` */
  contentLast: { paddingBottom: 0 },

  /** `:85-94` `.dot { position:absolute; top:9px; left:0; width:16px; height:16px; 居中 }` */
  dot: { position: 'absolute', top: 9, left: 0, width: 16, height: 16, alignItems: 'center', justifyContent: 'center' },

  /** `:96-107` `.dotInner { width:5px; height:5px; border-radius:50% }`（色取 brand-primary / 不活跃 label-tertiary） */
  dotInner: { width: 5, height: 5, borderRadius: 2.5 },

  /** `:127-137` `.rowIcon { display:flex; flex-shrink:0; margin-right:6px; padding:1px }`（内部 svg 14×14） */
  rowIcon: { flexDirection: 'row', flexShrink: 0, marginRight: metrics.space.half, padding: 1 },

  /** `:139-151` `.row { position:relative; display:flex; align-items:center; max-width:100%; height:34px }` */
  row: { position: 'relative', flexDirection: 'row', alignItems: 'center', maxWidth: '100%', height: 34 },

  /**
   * `:153-166` `.row.clickable::before / .row.active::before`
   * `position:absolute; z-index:-1; left:-10px; width:calc(100% + 20px); height:calc(100% - 6px);
   * border-radius:100px`。`width:calc(100% + 20px)` → `left:-10 / right:-10`；
   * `height:calc(100% - 6px)` 且 `top:auto`（flex 绝对子元素的静态位置按 `align-items:center` 居中）
   * → `top:3 / bottom:3`。
   */
  rowPill: { position: 'absolute', left: -10, right: -10, top: 3, bottom: 3, borderRadius: 100 },

  /** `:193-199` `.query { margin-left:6px; overflow:hidden; white-space:nowrap; text-overflow:ellipsis }` */
  query: { marginLeft: metrics.space.half, flexShrink: 1, fontSize: metrics.type.ui.fontSize, lineHeight: 24, fontWeight: '400' },

  /** `:187-191` `.prefix, .summary { flex-shrink:0; font-variant:tabular-nums }`（font 由 `.row` 的 markdown-small 继承） */
  prefix: { flexShrink: 0, fontSize: metrics.type.ui.fontSize, lineHeight: 24, fontWeight: '400' },
  /** 同上 `.summary`（搜索行里的整句文案；与下面来源胶囊的 `.summary` 同名不同物，这里加 row 前缀区分） */
  rowSummary: { flexShrink: 0, fontSize: metrics.type.ui.fontSize, lineHeight: 24, fontWeight: '400' },

  /** `:207-214` `.tool { position:relative; display:flex; max-width:100%; padding:5px 0 }` */
  tool: { position: 'relative', flexDirection: 'row', maxWidth: '100%', paddingTop: metrics.space.tiny, paddingBottom: metrics.space.tiny },

  /** `:216-218` `.toolIcon { margin-top: 4px }` */
  toolIcon: { marginTop: metrics.space.xs },

  /**
   * `:220-227` `.toolBody { display:flex; flex-wrap:wrap; align-items:center; row-gap:6px;
   * width: calc(100% - 30px); overflow:hidden }`。
   * RN 没有 `calc()`：`flex:1` 已经让出图标列的 22px（14 + 1×2 + 6），再补 `paddingRight: 8`
   * 即精确等于 `100% - 30px`。
   */
  toolBody: { flexGrow: 1, flexShrink: 1, flexBasis: 0, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', rowGap: 6, paddingRight: metrics.space.sm },

  /** `:229-233` `.intro { display:inline-block; margin-right:6px; font-variant:tabular-nums }` */
  intro: { marginRight: metrics.space.half, fontSize: metrics.type.ui.fontSize, lineHeight: 24, fontWeight: '400' },

  /** 工具行里的纯文字（失败文案）：沿用 `.tool` 的 markdown-small */
  toolText: { fontSize: metrics.type.ui.fontSize, lineHeight: 24, fontWeight: '400' },

  /** `:235-241` `.page { display:inline-flex; align-items:center; max-width:100%; margin-right:6px; white-space:nowrap }` */
  page: { flexDirection: 'row', alignItems: 'center', maxWidth: '100%', marginRight: metrics.space.half },

  /**
   * `:243-255` `.pageText`：`font: --dsw-font-xs-13`（13/20）、下划线 dotted、
   * 下划线色 `label-caption`、`text-underline-offset: 4px`（RN 无此属性 → gaps）。
   */
  pageText: {
    flexShrink: 1,
    fontSize: metrics.type.caption.fontSize,
    lineHeight: 20,
    fontWeight: '400',
    textDecorationLine: 'underline',
    textDecorationStyle: 'dotted',
  },

  /** `:257-261` `.pageIcon { position:relative; bottom:1px; display:flex }` → translateY(-1) */
  pageIcon: { flexDirection: 'row', transform: [{ translateY: -1 }] },

  /**
   * `:280-295` `.chip { display:inline-flex; align-items:center; box-sizing:border-box;
   * min-width:0; max-width:540px; height:20px; margin-right:4px; padding:0 5px;
   * border-radius:6px; font: --dsw-font-xs-13; line-height:20px }`（底 = markdown-tag）
   */
  chip: { flexDirection: 'row', alignItems: 'center', minWidth: 0, maxWidth: 540, height: 20, marginRight: metrics.space.xs, paddingHorizontal: metrics.space.tiny, borderRadius: 6 },

  /** `:302-310` `.chipIcon { display:flex; margin-right:2px }` + `svg { 12×12 }` */
  chipIcon: { flexDirection: 'row', marginRight: metrics.space.xxs },

  /** `:312-316` `.chipText { overflow:hidden; text-overflow:ellipsis; white-space:nowrap }` */
  chipText: { flexShrink: 1, fontSize: metrics.type.caption.fontSize, lineHeight: 20, fontWeight: '400' },

  /** `thinking.markdown.css:1-3` 思考正文（`--dsw-font-markdown-small`，14/24，色 label-secondary） */
  thinkText: { fontSize: metrics.type.ui.fontSize, lineHeight: 24, fontWeight: '400' },

  /* ── AssistantMessage.module.css ─────────────────────────────────────── */

  /**
   * `:14-22` `.waiting { display:flex; align-items:center; flex-wrap:wrap; min-height:34px;
   * column-gap:6px; row-gap:2px }` —— 第二行（30s/60s 追加行）不会被裁，所以用 minHeight。
   */
  waiting: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', minHeight: 34, columnGap: 6, rowGap: 2 },

  /** `:24-28` `.waitingDots { display:flex; align-items:center; gap:4px }` */
  waitingDots: { flexDirection: 'row', alignItems: 'center', gap: 4 },

  /** `:31-35` `.waitingText { font-size:13px; line-height:20px }`（色 label-secondary） */
  waitingText: { fontSize: metrics.type.caption.fontSize, lineHeight: 20, fontWeight: '400' },

  /** `:38-43` `.waitingElapsed { 13px/20px; font-variant-numeric: tabular-nums }` */
  waitingElapsed: { fontSize: metrics.type.caption.fontSize, lineHeight: 20, fontWeight: '400', fontVariant: ['tabular-nums'] },

  /** `:46-52` `.waitingTier { flex-basis:100%; font-size:12px; line-height:18px; opacity:0.85 }` */
  waitingTier: { flexBasis: '100%', fontSize: metrics.type.micro.fontSize, lineHeight: 18, fontWeight: '400', opacity: 0.85 },

  /** `:69-74` `.waitingDot { width:6px; height:6px; border-radius:50% }`（底 label-dimmed + fading 动效） */
  waitingDot: { width: 6, height: 6, borderRadius: 3 },

  /** `:97-104` `.notice { display:flex; align-items:flex-start; gap:6px; margin-top:8px; font-size:14px; line-height:22px }` */
  notice: { flexDirection: 'row', alignItems: 'flex-start', gap: 6, marginTop: metrics.space.sm },

  /** `:106-109` `.notice > svg { flex-shrink:0; margin-top:4px }` */
  noticeIcon: { flexShrink: 0, marginTop: metrics.space.xs },

  /** `:102-103` `.notice` 的正文字号 14/22（色按 tone 三档） */
  noticeText: { flexShrink: 1, fontSize: metrics.type.ui.fontSize, lineHeight: 22, fontWeight: '400' },

  /** `:135-145` `.noticeBody { display:flex; flex-direction:column; min-width:0 }` */
  noticeBody: { flexDirection: 'column', flexShrink: 1, minWidth: 0 },

  /**
   * `:154-176` `.noticeAction { min-width:44px; min-height:44px; padding:0 4px }` —— 触控下限 44×44。
   * 旧版是**行内** baseline 文字链接；RN 的文本流里设不了盒子高度，所以动作另起一行排（见 gaps）。
   */
  noticeActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 8 },

  /** 同上：`.noticeAction` 的盒子（44 命中区 + 水平 padding 4） */
  noticeAction: { minWidth: 44, minHeight: 44, paddingHorizontal: metrics.space.xs, justifyContent: 'center' },

  /** 同上：文字本体 14/22（`font: inherit`）+ 品牌色 */
  noticeActionText: { fontSize: metrics.type.ui.fontSize, lineHeight: 22, fontWeight: '400' },

  /** `:185-202` `.noticeUpstream { margin-top:2px; font-size:12px; line-height:18px }` + `> summary` 命中区 */
  noticeUpstreamToggle: { minHeight: 44, paddingHorizontal: metrics.space.xs, justifyContent: 'center', alignSelf: 'flex-start' },

  /** 同上：`<summary>` 的文字（12/18 + brand-text） */
  noticeUpstreamToggleText: { fontSize: metrics.type.micro.fontSize, lineHeight: 18, fontWeight: '400' },

  /**
   * `:210-223` `.noticeUpstreamText { margin:0 0 4px; padding:6px 8px; max-height:180px;
   * background: --dsw-alias-bg-skeleton; font-size:12px; line-height:18px;
   * white-space:pre-wrap; overflow-wrap:anywhere }`
   */
  noticeUpstreamText: { marginBottom: metrics.space.xs, paddingHorizontal: metrics.space.sm, paddingVertical: metrics.space.half, maxHeight: 180, fontSize: metrics.type.micro.fontSize, lineHeight: 18, fontWeight: '400' },

  /** 底部动作行：收紧顶部内距让图标贴近正文，仍保留 IconButton 自身 28px 点击区 */
  bottom: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginLeft: -6, paddingTop: metrics.space.xxs, paddingBottom: metrics.space.xs },

  /** `:236-242` `.actions { display:flex; align-items:center; gap:10px; opacity:0 }`（RN 无 hover → 常显；360px 窄屏允许折行） */
  actions: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', flexShrink: 1, gap: 10 },

  /** `:248-250` `.continueButton { margin-left: auto }` */
  continueButton: { marginLeft: 'auto' },

  /**
   * `:252-266` `.summary { display:flex; align-items:center; width:fit-content; margin-top:16px;
   * padding:4px 10px 4px 4px; border-radius:100px; transition:background-color .3s }`。
   * `width: fit-content` → `alignSelf: 'flex-start'`。
   */
  summary: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', marginTop: metrics.space.lg, paddingTop: metrics.space.xs, paddingRight: metrics.space.gap, paddingBottom: metrics.space.xs, paddingLeft: metrics.space.xs, borderRadius: 100 },

  /** 同上：胶囊底（`interactive-bg-hover` / 展开态 `interactive-bg-active`） */
  summaryFill: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, borderRadius: 100 },

  /** `:268-270` `> span:first-child { margin-left: 0 }` —— 缩略图槽贴左（无额外左距） */
  summaryThumbs: { flexDirection: 'row', marginLeft: 0 },

  /** `:272-274` `> span:last-child { margin-left: 6px }` + `--dsw-font-markdown-small`（14/24） */
  summaryText: { marginLeft: metrics.space.half, fontSize: metrics.type.ui.fontSize, lineHeight: 24, fontWeight: '400' },
})
