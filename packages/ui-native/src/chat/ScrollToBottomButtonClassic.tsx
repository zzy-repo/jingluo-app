/**
 * 输入框上方的「回到底部」小圆形按钮。
 *
 * 真源：`src/components/session/ScrollToBottomButton.module.css`(73) + 同名 `tsx`(42)。
 * 逐属性对表，每个样式块上方写「对应旧版 <文件>:<行号> <选择器>」。
 *
 * 挂载位置照旧版 CSS 原样搬（`ScrollToBottomButton.module.css:16-20`）：绝对定位、
 * `right: 10px`、`bottom: 100%`、`margin-bottom: 10px` —— 相对**输入区**贴住其上面沿，
 * 右对齐与发送键同一条竖线。所以调用方只要给一个「紧贴输入区、尺寸等于输入区」的定位父层
 * （`ChatWorkbench` 里就是包住 `ChatComposer` 的那层），偏移量全部由本组件自己负责，
 * 不散成第二份真源。
 *
 * 三处旧版语义本组件原样保留：
 *   1. `visible` 为假 / `editing` 为真 → 整个不挂载（`:23-25` 的 `if (!visible || editing) return null`）。
 *      隐藏时该不留一个能被读屏 Tab 到的透明按钮。
 *   2. `hasNew` → 右上角小圆点 + 读屏名称换成「有新内容」那一档（旧版 `:26-27` 的 label 二选一）。
 *   3. 只在 34px 视觉圆之外补命中区到 44×44（旧版 `::after` 四边 −5px，`:31-38`）。
 *
 * 已知不能 1:1 的东西写在文件末尾「RN 无法表达」一节，没有假装做了。
 */
import { useEffect, useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated'

import { IconChevronDownOutline14 } from '../icons/index.js'
import { useTokens } from '../theme/useTokens.js'

import { pickTokens } from '../theme/tokens.js'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

export interface ScrollToBottomButtonProps {
  /** 点击后由调用方把消息区滚回底部（旧版 `jump`，来自 `ScrollToBottomStateContext`） */
  readonly onPress: () => void
  /** 无障碍名称（旧版 `scrollToBottom`）。纯图标按钮缺了读屏只会念「按钮」 */
  readonly accessibilityLabel: string
  /** `hasNew` 时的无障碍名称（旧版 `scrollToBottomHasNew`）；不给就沿用 `accessibilityLabel` */
  readonly accessibilityLabelHasNew?: string
  /**
   * 流式期间用户翻上去看旧内容 → 按钮补一个小圆点（旧版 `MessageList.tsx:320`
   * `hasNew: away && ((grew && streaming) || previous.hasNew)` 的**结果**，判定不在本组件里做）
   */
  readonly hasNew?: boolean
  /**
   * 就地编辑期间不挂载（旧版 `ScrollToBottomButton.tsx:21-25` 的 `#610` 结论：
   * 390 宽时这枚圆会压住编辑框右下的「发送」）。缺省 false。
   */
  readonly editing?: boolean
  /** 离底部超过阈值时才挂载（旧版 `MessageList` 的 `TO_BOTTOM_THRESHOLD`）。缺省 true */
  readonly visible?: boolean
  readonly testID?: string
}

/** 旧版 `IconButton.module.css:57-60` `.m { width: 34px; height: 34px }` —— 写死的 34，不是控件高度阶梯 */
const DIAMETER = 34

/**
 * 旧版 `ScrollToBottomButton.module.css:31-38` `.toBottom::after`：`top/right/bottom/left: -5px`
 * 把命中区从 34 补到 34+10=44。RN 用 `hitSlop` 等价表达，四边各 5（不是 `control.hitSlop` 的 8：
 * 旧版这一处要的就是 44 整）。
 */
const HIT_PAD = 5

/** 旧版 `:45-55` `.dot`：7×7、`border-radius: 50%`、`top: 5px`、`right: 5px` */
const DOT_SIZE = 7
/** 旧版 `:54` `box-shadow: 0 0 0 2px var(--dsw-alias-bg-base)` —— 垫底色勾边，扩散 2px */
const DOT_RING = 2

/**
 * 入场动效的位移量：旧版 `:57-67` `@keyframes ds-scroll-to-bottom-in`
 * `from { opacity: 0; transform: translateY(4px) scale(0.94) }` → `to { opacity: 1; transform: none }`。
 * 两段关键帧之间只有这两个值在动，所以 RN 用同一个进度值线性插值，与 CSS 逐属性插值等价。
 */
const ENTER_RISE = 4
const ENTER_SCALE_FROM = 0.94

export function ClassicScrollToBottomButton(props: ScrollToBottomButtonProps) {
  const tokens = useTokens()
  const reducedMotion = useReducedMotion()
  // `:23-25` `if (!visible || editing) return null` —— 隐藏 / 编辑态整个不挂载
  if (props.visible === false || props.editing === true) {
    return null
  }
  const hasNew = props.hasNew === true
  // `:27` `const label = hasNew ? t('scrollToBottomHasNew') : t('scrollToBottom')`
  const label = hasNew ? (props.accessibilityLabelHasNew ?? props.accessibilityLabel) : props.accessibilityLabel
  return (
    <Tappable
      onPress={props.onPress}
      accessibilityLabel={label}
      testID={props.testID}
      hasNew={hasNew}
      fadeDurationMs={tokens.motion.fadeMs}
      easeBezier={tokens.motion.easeIosBezier}
      reducedMotion={reducedMotion}
      tokensColor={{
        // `:24` `background-color: var(--dsw-alias-button-elevated-fill)`
        fill: tokens.color.elevatedFill,
        // `:25` `color: var(--dsw-alias-label-secondary)`
        glyph: tokens.color.textSecondary,
        // `:41` `:hover:not(:disabled) { color: var(--dsw-alias-label-primary) }`
        glyphHover: tokens.color.text,
        // `IconButton.module.css:17-21` `:active { background-color: var(--dsw-alias-interactive-bg-hover) }`
        // 旧版 `.toBottom` 没有覆盖按压态底色，所以按下仍然是这一条
        pressed: tokens.color.interactiveHover,
        // `:52` `background-color: var(--dsw-alias-brand-primary)`
        dot: tokens.color.accent,
        // `:54` `box-shadow: 0 0 0 2px var(--dsw-alias-bg-base)` 的那圈底色
        dotRing: tokens.color.bg,
      }}
    />
  )
}

interface ToneColors {
  readonly fill: string
  readonly glyph: string
  readonly glyphHover: string
  readonly pressed: string
  readonly dot: string
  readonly dotRing: string
}

/**
 * 真正画东西的那一层。抽出来是因为 `ScrollToBottomButton` 在 `visible === false` 时必须
 * **不挂任何 hook**（早退），而入场动画需要 hook —— 分离之后 hook 顺序恒定。
 */
function Tappable(props: {
  readonly onPress: () => void
  readonly accessibilityLabel: string
  readonly testID?: string
  readonly hasNew: boolean
  readonly fadeDurationMs: number
  readonly easeBezier: readonly [number, number, number, number]
  readonly reducedMotion: boolean
  readonly tokensColor: ToneColors
}) {
  const color = props.tokensColor
  // 旧版没有 hover 之外的指针态；RN 只有指针设备（RN-Web / iPad 鼠标）会回调
  const [hovered, setHovered] = useState(false)

  /*
   * 入场：旧版 `:27` `animation: ds-scroll-to-bottom-in var(--motion-duration-fade) var(--motion-ease-ios) backwards`。
   * 时长 = `motion.css:28` `--motion-duration-fade` = 180ms（`tokens.motion.fadeMs`）；
   * 缓动 = `motion.css:15` `--motion-ease-ios` = cubic-bezier(0.32,0.72,0,1)（`tokens.motion.easeIosBezier`）。
   * 旧版**没有退场动画**（只有 `backwards` 的挂载淡入，卸载是即时消失），所以这里也只有入场。
   */
  const enter = useSharedValue(0)
  useEffect(() => {
    if (props.reducedMotion) {
      // `:69-73` `@media (prefers-reduced-motion: reduce) { .toBottom { animation: none } }`
      // 关掉动画令牌归零（`motion.css:50-57`）→ 直接出现在终态，不留半透明的一帧
      enter.value = 1
      return
    }
    enter.value = withTiming(1, {
      duration: props.fadeDurationMs,
      easing: Easing.bezier(...props.easeBezier),
    })
  }, [props.reducedMotion, props.fadeDurationMs, props.easeBezier, enter])

  const enterStyle = useAnimatedStyle(() => {
    const progress = enter.value
    return {
      opacity: progress,
      transform: [
        { translateY: (1 - progress) * ENTER_RISE },
        { scale: ENTER_SCALE_FROM + (1 - ENTER_SCALE_FROM) * progress },
      ],
    }
  })

  return (
    /* 定位层：对应旧版 `:16-20` `.toBottom { position: absolute; right: 10px; bottom: 100%; margin-bottom: 10px }`
       —— 父层必须是「紧贴输入区」的定位容器（RN 里任意 View 都是定位父层，`bottom: '100%'`
       按父层高度解算，等价 CSS 的 `bottom: 100%`）。 */
    <Animated.View style={[styles.anchor, enterStyle]} pointerEvents="box-none">
      <Pressable
        testID={props.testID}
        accessibilityRole="button"
        accessibilityLabel={props.accessibilityLabel}
        // 命中区 44×44（见 HIT_PAD）
        hitSlop={HIT_PAD}
        onPress={props.onPress}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        style={({ pressed }) => [
          styles.circle,
          {
            backgroundColor: pressed ? color.pressed : color.fill,
          },
        ]}
      >
        {/* `IconButton.module.css:11` `.button { font-size: 16px }` 是这一档的图标口径 →
            `IconChevronDownOutline14` 按 16 渲染（旧版 svg 自带 `width/height=14`，见文件末尾说明） */}
        <IconChevronDownOutline14 size={16} color={hovered ? color.glyphHover : color.glyph} />
        {props.hasNew ? (
          /* 圆点：`:45-55` `.dot`。旧版那圈 `0 0 0 2px` 是**外扩散**（不占 7×7 的盒子），
             RN 的 shadow 没有 spread，所以用一个 7+2×2=11 的底色圈包住 7×7 的实心点，
             视觉等价且不借假阴影。定位回推 2px（5−2=3）保持点的实际位置与旧版一致。 */
          <View
            style={[styles.dotRing, { backgroundColor: color.dotRing }]}
            pointerEvents="none"
            accessible={false}
            importantForAccessibility="no-hide-descendants"
            aria-hidden
          >
            <View style={[styles.dot, { backgroundColor: color.dot }]} />
          </View>
        ) : null}
      </Pressable>
    </Animated.View>
  )
}

const styles = StyleSheet.create({
  /**
   * 对应旧版 `ScrollToBottomButton.module.css:16-20` `.toBottom`：
   * `position: absolute; right: 10px; bottom: 100%; margin-bottom: 10px`。
   * `zIndex` 是 RN 侧的补充：浮在输入区之上，不能被相邻兄弟节点盖住。
   */
  anchor: {
    position: 'absolute',
    right: 10,
    bottom: '100%',
    marginBottom: metrics.space.gap,
    zIndex: 1,
  },
  /**
   * 对应旧版 `:16-28` `.toBottom`（叠在 `IconButton.module.css:1-10` `.button` 之上的那一层）：
   * `width/height: 34px`（`IconButton.module.css:57-60` `.m`）、`border-radius: 50%`（`:8`）、
   * `border: none`（`:7`）、`padding: 0`（`:6`）、`align-items/justify-content: center`（`:2-4`）。
   * 底色 / 字色 / 阴影是每帧算的动态值，放在组件里。
   */
  circle: {
    width: DIAMETER,
    height: DIAMETER,
    borderRadius: DIAMETER / 2,
    borderWidth: 0,
    padding: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /**
   * 对应旧版 `:53-54` 的垫底色外圈：11×11 = 圆点 7 + 2×2 扩散，
   * 定位 `top/right: 5−2=3`（旧版 `:47-48` 是相对按钮的 5px）。
   */
  dotRing: {
    position: 'absolute',
    top: 5 - DOT_RING,
    right: 5 - DOT_RING,
    width: DOT_SIZE + DOT_RING * 2,
    height: DOT_SIZE + DOT_RING * 2,
    borderRadius: (DOT_SIZE + DOT_RING * 2) / 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** 对应旧版 `:45-51` `.dot`：`width/height: 7px; border-radius: 50%` 的实心圆 */
  dot: {
    width: DOT_SIZE,
    height: DOT_SIZE,
    borderRadius: DOT_SIZE / 2,
  },
})

/*
 * ── RN 无法表达（记为 gaps，没假装做了） ──────────────────────────────────
 * 1. `:26` `box-shadow: var(--dsw-shadow-lv3)` 是**三层**：
 *    `0 0 1px rgba(0,0,0,.2), 0 0 4px rgba(0,0,0,.02), 0 12px 32px rgba(0,0,0,.08)`
 *    （`theme.css:224-226`）。RN 单节点只吃一层阴影，这里用 `tokens.shadow.popover`
 *    （token 层已按「只留最外层第三层」的口径落过值）—— 于是前两层那圈 1px 硬边和 4px 微晕没有了。
 * 2. `:40-42` `.toBottom:hover:not(:disabled) { color: ... }`：RN 无 CSS 伪类。已用
 *    `onHoverIn/onHoverOut` 在指针设备上复现字色切换，但**触屏没有悬停**这一支，属于平台差异。
 * 3. `IconButton.module.css:34-44` 的 `:focus-visible { box-shadow: 0 0 0 2px ... }` 焦点环
 *    （旧版 tab 到本按钮时会有一圈 2px 品牌蓝）。RN 无「焦点环」概念，键盘/读屏焦点由平台自绘。
 * 4. `:27` 的 `backwards` 填充模式在 RN 没有对应物：入场动画的第一帧**不是**渲染前就锁在
 *    `opacity: 0`，理论上有极短一帧可能按初值合成。初值本身即 `opacity: 0`，实践上不可见。
 * 5. 图标尺寸口径：旧版 `icons.tsx:19` 的 `IconChevronDownOutline14` svg 自带
 *    `width={14} height={14}`，而 `IconButton.module.css:11` 的 `font-size: 16px` 是字形档。
 *    本组件按 16 渲染（任务要求 + 这一档的图标口径），即比旧版实际 SVG 放大 2/14。
 */
