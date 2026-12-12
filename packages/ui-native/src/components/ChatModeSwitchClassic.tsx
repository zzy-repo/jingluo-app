/**
 * 欢迎页的「快速 / 专家」分段切换 + 主聊天工作台的**纯视觉偏好**状态（WP-E）。
 *
 * 视觉真源：旧版 `src/components/session/Welcome.module.css` 的 `.modeSwitch` / `.modeOption`：
 *   · 轨道：宽 `min(280px, 68vw)`、高 40、内边距 4、圆角 999、底色 `#f2f2f5`
 *     （`Welcome.module.css:39-49`，暗色覆盖 `:119-122`）→ `tokens.color.switchTrack` / `tokens.radius.pill`；
 *   · 选项：等分、圆角 999、**13px/20px/500**（`Welcome.module.css:51-70`）→ `tokens.type.chip`；
 *   · 选中：底色 `tokens.color.accentSoft`（= `--dsw-static-blue-100`，`Welcome.module.css:103`
 *     的组件兜底值 `#e8edff` 已过期，见 `theme.css:34`）、文字 `tokens.color.accent`
 *     （= `--dsw-static-blue-500` = `#3964fe`，`Welcome.module.css:104` 的 `#4d6bfe` 同样是过期快照，
 *     `theme.css:39`）、字重 600（`Welcome.module.css:105`）；按压反馈只动 scale（0.98）。
 *   · 图标：旧版是 **16×16、strokeWidth 1.6 的描边 SVG**（`Welcome.tsx:12-50`
 *     `IconBoltOutline24` / `IconGemOutline24`，`stroke="currentColor"`），这里用纯 View 拼（见 `BoltGlyph`）。
 *
 * 为什么状态放在这里而不是 `ChatWorkbench.tsx`：
 *   1. 快速/专家在当前阶段是**界面偏好**（连到输入区的「深度思考」胶囊），不是消息状态机的一份
 *      副本 —— 状态机只认 `ViewModel` 的 `blockedReason` / `streaming`；
 *   2. 它是欢迎页切换器与输入区胶囊**共用的一份**状态，只能放在两者共同的父层，所以做成 hook；
 *   3. `tests/unit/w11-06` 的静态守卫要求 `ChatWorkbench.tsx` 里不出现 `useState(`（那条守卫守的是
 *      「UI 不许另存一份**业务**状态」）。纯视觉偏好由本 hook 承载，既满足守卫，又只有一处真源。
 */
import { useCallback, useState } from 'react'
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native'

import { useTokens } from '../theme/useTokens.js'

import { pickTokens } from '../theme/tokens.js'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

/** 快速（不吃思考预算）/ 专家（开思考）——与旧版 `settings.chatMode` 的取值同义 */
export type ChatMode = 'fast' | 'expert'

/** 图标方框 16×16（旧版 `Welcome.tsx:15-16` `width={16} height={16}`） */
const GLYPH_BOX = 16

/**
 * 描边宽度：旧版 `strokeWidth={1.6}` 画在 `viewBox="0 0 24 24"` 里、渲染尺寸 16 → 1.6 × 16/24 ≈ 1.07。
 * 取 1.2 是为了在高 DPR 屏上肉眼可见（1.07 常被抹成 1 个物理像素的浅灰）。
 */
const STROKE = 1.2

/** 钻石边长：旧版菱形对角线 `16.4 × 17.8`（path `M12 3.1L20.2 11.5L12 20.9L3.8 11.5Z`）× 16/24 ≈ 11，`11/√2 ≈ 8` */
const GEM_SIDE = 8

/**
 * 闪电的 6 段描边折线：旧版 path `M13 2.8L4.7 13.6H10.6L9.4 21.2L17.9 10.4H11.8L13 2.8Z`
 * （`Welcome.tsx:22-28`）的每个顶点 × 16/24 后，逐边换算成「中点 + 长度 + 旋转角」的细长 View。
 * 为什么逐边摆位而不是用 2 段折线近似：16pt 下 2 段近似会丢掉中段横肩，
 * 看起来像「斜杠」而不是闪电；逐边摆位等于用 View 复刻一条 stroke 路径。
 */
const BOLT_SEGMENTS: readonly {
  readonly key: string
  readonly x: number
  readonly y: number
  readonly length: number
  readonly angle: string
}[] = [
  // A(13,2.8) → B(4.7,13.6)：左上长斜边
  { key: 'ab', x: 5.9, y: 5.4667, length: 9.0832, angle: '-52.5deg' },
  // B → C(10.6,13.6)：横肩
  { key: 'bc', x: 5.1, y: 9.0667, length: 3.9334, angle: '0deg' },
  // C → D(9.4,21.2)：右下短竖尾
  { key: 'cd', x: 6.6667, y: 11.6, length: 5.1293, angle: '-81.03deg' },
  // D → E(17.9,10.4)：右下长斜边
  { key: 'de', x: 9.1, y: 10.5333, length: 9.1636, angle: '-51.79deg' },
  // E → F(11.8,10.4)：上肩
  { key: 'ef', x: 9.9, y: 6.9333, length: 4.0666, angle: '0deg' },
  // F → A：右上短竖
  { key: 'fa', x: 8.2667, y: 4.4, length: 5.1293, angle: '-81.03deg' },
]

/** 闪电：9 条边里的 6 条描边折线（纯 View 拼，RN 侧没有 `react-native-svg`，也不许加依赖） */
function BoltGlyph(props: { readonly color: string }) {
  return (
    <View style={styles.glyphBox}>
      {BOLT_SEGMENTS.map((segment) => (
        <View
          key={segment.key}
          style={{
            position: 'absolute',
            // 两端各外扩半个线宽，让相邻边的圆头在顶点处交叠（旧版是 strokeLinejoin="round"）
            left: segment.x - (segment.length + STROKE) / 2,
            top: segment.y - STROKE / 2,
            width: segment.length + STROKE,
            height: STROKE,
            borderRadius: STROKE / 2,
            backgroundColor: props.color,
            transform: [{ rotate: segment.angle }],
          }}
        />
      ))}
    </View>
  )
}

/** 钻石：旧版菱形是「45° 旋转正方形的描边」，一个 8×8、1.2pt 描边的方块旋转 45° 即同形（对角线 11.3pt） */
function GemGlyph(props: { readonly color: string }) {
  return (
    <View style={styles.glyphBox}>
      <View
        style={{
          position: 'absolute',
          left: (GLYPH_BOX - GEM_SIDE) / 2,
          top: (GLYPH_BOX - GEM_SIDE) / 2,
          width: GEM_SIDE,
          height: GEM_SIDE,
          borderWidth: STROKE,
          borderColor: props.color,
          // 旧版 strokeLinejoin="round"：给一点圆角，免得 16pt 下四个尖角显得脏
          borderRadius: 1,
          transform: [{ rotate: '45deg' }],
        }}
      />
    </View>
  )
}

/** 图标按档位分发：快速 = 闪电、专家 = 钻石（旧版 `Welcome.tsx:66-69` 的同一个映射） */
function ModeGlyph(props: { readonly mode: ChatMode; readonly color: string }) {
  return props.mode === 'fast' ? <BoltGlyph color={props.color} /> : <GemGlyph color={props.color} />
}

export interface ChatPreferences {
  readonly mode: ChatMode
  readonly setMode: (mode: ChatMode) => void
  /** 输入区「智能搜索」胶囊的开关（当前仅界面偏好，未接请求侧） */
  readonly searchOn: boolean
  readonly setSearchOn: (on: boolean) => void
  /**
   * 输入区「深度思考」胶囊的开关。
   *
   * 旧版基准实测：分段控件停在「快速模式」时，「深度思考」胶囊同时是选中态 ——
   * 两者不是互斥映射，深度思考有自己的状态，默认开。
   */
  readonly thinkingOn: boolean
  readonly setThinkingOn: (on: boolean) => void
  /** 输入区的一行轻提示（例如「附件能力未接入」）；null = 不显示 */
  readonly notice: string | null
  readonly showNotice: (text: string | null) => void
}

/**
 * 主聊天工作台的界面偏好。调用方（`ChatWorkbench`）只读、只改，不解释任何业务含义。
 * 默认档是 `fast`（旧版 `settings.chatMode` 的默认值）。
 */
export const useChatPreferences = (): ChatPreferences => {
  const [mode, setModeState] = useState<ChatMode>('expert')
  // 基准 `92b87a2` `settings.ts:236` / `:287`：默认「专家」模式、深度思考开、智能搜索**关**。
  // 这里是首帧渲染取的那一套初值，必须与 `chatRequestPreferences.ts` 的
  // `DEFAULT_CHAT_REQUEST_PREFERENCES` 一致；两套不一致就会出现「代码默认对、界面首帧反」。
  const [searchOn, setSearchOnState] = useState(false)
  const [thinkingOn, setThinkingOnState] = useState(true)
  const [notice, setNotice] = useState<string | null>(null)
  const setMode = useCallback((next: ChatMode) => {
    setModeState(next)
  }, [])
  const setSearchOn = useCallback((on: boolean) => {
    setSearchOnState(on)
  }, [])
  const setThinkingOn = useCallback((on: boolean) => {
    setThinkingOnState(on)
  }, [])
  const showNotice = useCallback((text: string | null) => {
    setNotice(text)
  }, [])
  return { mode, setMode, searchOn, setSearchOn, thinkingOn, setThinkingOn, notice, showNotice }
}

export interface ChatModeSwitchProps {
  readonly value: ChatMode
  readonly onChange: (mode: ChatMode) => void
  readonly fastLabel: string
  readonly expertLabel: string
  /** 分组语义（读屏用），例如「回答模式」 */
  readonly accessibilityLabel?: string
  readonly testID?: string
  /** 每个选项的 testID（由调用方用 `testId()` 派生，本组件不拼字符串） */
  readonly optionTestID?: (mode: ChatMode) => string
}

export function ClassicChatModeSwitch(props: ChatModeSwitchProps) {
  const tokens = useTokens()
  const { width } = useWindowDimensions()
  // 旧版 `width: min(280px, 68vw)`：窄屏按比例缩，宽屏封顶 280
  const trackWidth = Math.min(280, Math.round(width * 0.68))
  const options: readonly ChatMode[] = ['fast', 'expert']
  const labelOf = (mode: ChatMode): string => (mode === 'fast' ? props.fastLabel : props.expertLabel)
  return (
    <View
      testID={props.testID}
      accessibilityRole="radiogroup"
      accessibilityLabel={props.accessibilityLabel}
      style={[
        styles.track,
        {
          width: trackWidth,
          backgroundColor: tokens.color.switchTrack,
          borderRadius: tokens.radius.pill,
        },
      ]}
    >
      {options.map((mode) => {
        const selected = props.value === mode
        /**
         * 图标颜色：选中 = 品牌蓝（旧版 `.modeOptionSelected` 的 `color: #4d6bfe` → 真源是
         * `--dsw-static-blue-500` = `#3964fe`）；未选中 = 次级灰 `tokens.color.textSecondary`。
         * ⚠️ 严格照旧版的话图标是 `currentColor`、与文字同色（`.modeOption` 的
         * `color: var(--mode-switch-label, #17171b)`，`Welcome.module.css:63`），即未选中应等于
         * `tokens.color.text`；这里按"灰色描边"的观感要求取 `textSecondary`。
         */
        const glyphColor = selected ? tokens.color.switchSelectedLabel : tokens.color.text
        return (
          <Pressable
            key={mode}
            testID={props.optionTestID?.(mode)}
            accessibilityRole="radio"
            accessibilityState={{ selected }}
            accessibilityLabel={labelOf(mode)}
            onPress={() => props.onChange(mode)}
            style={({ pressed }) => [
              styles.option,
              {
                borderRadius: tokens.radius.pill,
                backgroundColor: selected ? tokens.color.switchSelectedFill : 'transparent',
                opacity: pressed ? 0.85 : 1,
                transform: [{ scale: pressed ? 0.98 : 1 }],
              },
            ]}
          >
            <ModeGlyph mode={mode} color={glyphColor} />
            <Text
              numberOfLines={1}
              style={[
                // 旧版 13px/20px（`Welcome.module.css:65-67`、`theme.css:268` 的 chip 档）= tokens.type.chip
                tokens.type.chip,
                {
                  fontWeight: selected ? '600' : '500',
                  color: selected ? tokens.color.switchSelectedLabel : tokens.color.text,
                },
              ]}
            >
              {labelOf(mode)}
            </Text>
          </Pressable>
        )
      })}
    </View>
  )
}

const styles = StyleSheet.create({
  track: {
    flexDirection: 'row',
    alignItems: 'stretch',
    height: 40,
    padding: metrics.space.xs,
  },
  option: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: metrics.space.sm,
  },
  /** 图标画布：与旧版 `width={16} height={16}` 对齐，内部子 View 一律绝对定位 */
  glyphBox: {
    width: GLYPH_BOX,
    height: GLYPH_BOX,
  },
})
