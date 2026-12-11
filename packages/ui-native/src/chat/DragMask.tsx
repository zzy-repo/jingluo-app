/**
 * 拖拽上传遮罩。真源：旧版 `src/components/chatInput/DragMask.tsx`(149) +
 * `DragMask.module.css`(42)，逐属性对表；每个样式块上方写「对应旧版 <文件>:<行号> <选择器>」。
 *
 * 旧版结构（`DragMask.tsx:59-75`）：`createPortal(<DragMaskContent/>, document.body)` ——
 * 一块**盖住整页**的半透明遮罩，中间竖排「插画 + 20px 标题 + 14px 说明」。
 *   · `.mask`（`DragMask.module.css:1-17`）：`position: fixed; inset: 0; z-index: 1000`、
 *     横竖都居中、`cursor: copy`、`pointer-events: none`、`-webkit-backdrop-filter/backdrop-filter:
 *     blur(10px)`；底色两套 —— 浅色 `rgba(255,255,255,.7)`（`:10`），深色
 *     `[data-ds-dark-theme] &` → `rgba(39,39,48,.7)`（`:14-16`）；
 *   · `.wrap`（`:19-29`）：竖排、水平居中、`width: 100%`、`margin-top: -3%`、`padding: 0 40px`、
 *     `color: label-primary`、`text-align: center`；
 *   · `.title`（`:31-35`）：`margin-top: 16px`、20px/28px；
 *   · `.desc`（`:37-42`）：`margin-top: 16px`、14px/22px、`color: label-tertiary`。
 *
 * 为什么用 RN `Modal`：旧版是把节点 portal 到 `body`，等同「脱离任何父级裁剪、盖住整个窗口」。
 * RN 里唯一等价物就是 `Modal`（`transparent` + 全屏内容），所以在 `ChatComposer` 里挂载也能真的
 * 盖住屏幕，而不是只盖住输入区那一条（`position: absolute` 会被父层裁剪）。
 *
 * ── RN 无法表达（见 gaps） ─────────────────────────────────────────────
 *   · `backdrop-filter: blur(10px)`（`:11-12`）：RN 没有毛玻璃滤镜，本机也没装 `expo-blur`
 *     （不允许新增依赖），所以遮罩只有半透明底色、**没有 10px 模糊**。
 *   · `pointer-events: none`（`:9`）：`Modal` 的内容层一旦挂上就吃掉触摸，无法像旧版那样
 *     「只是画一层、下面照常可点」。
 *   · `cursor: copy`（`:8`）：RN 无光标。
 *   · `useFileDrop()`（`DragMask.tsx:12-57`）：它监听 `document` 的 dragenter/dragleave/
 *     dragover/drop —— RN 没有 DOM 拖放事件，这一段整块不复刻；显示与否由调用方给信号
 *     （`ChatComposer` 的 `dragActive`）。
 *   · 插画里 `fill="#9CE5ED"`（`DragMask.tsx:93`）在 palette 里没有对应梯级，取最近一档
 *     `blue200`（色相偏蓝一点），逐字保留原始 rgba 见 gaps。
 */
import type { ReactElement } from 'react'
import { Modal, StyleSheet, Text, View, useWindowDimensions } from 'react-native'
import { Circle, ClipPath, Defs, G, Path, Rect, Svg } from 'react-native-svg'

import { useTokens } from '../theme/useTokens.js'

export interface DragMaskProps {
  /** 旧版由 `dragging ? <DragMask/> : null`（`ChatInput.tsx:627`）控制挂载；这里留一个显式开关 */
  readonly visible?: boolean
  /** 标题（旧版 i18n key `dragFileToUpload`） */
  readonly title: string
  /** 说明（旧版 i18n key `dragFileDesc`，带件数上限与单件大小）；不给就不渲染这一行 */
  readonly description?: string
  readonly testID?: string
}

/** `DragMask.module.css:10` `background-color: rgba(255, 255, 255, 0.7)` */
const MASK_OPACITY = 0.7
/** `DragMask.module.css:26` `padding: 0 40px`（组件写死的 40，没有对应 spacing 令牌） */
const WRAP_PADDING_HORIZONTAL = 40
/** `DragMask.module.css:25` `margin-top: -3%`（CSS 百分比外边距按**包含块宽度**解析） */
const WRAP_MARGIN_TOP_RATIO = -0.03
/** `DragMask.module.css:32` `.title { margin-top: 16px; font-size: 20px; line-height: 28px }`
 *  （20/28 与 `tokens.type.greetingCompact` 同字号但字重不同 —— 旧版这一处是继承的 400） */
const TITLE_MARGIN_TOP = 16
const TITLE_FONT_SIZE = 20
const TITLE_LINE_HEIGHT = 28
/** `DragMask.module.css:38` `.desc { margin-top: 16px }`（字号行高走 `tokens.type.ui` = 14/22） */
const DESC_MARGIN_TOP = 16
/** 旧版插画尺寸：`DragMask.tsx:80-81` `width="115" height="84" viewBox="0 0 115 84"` */
const ILLUSTRATION_WIDTH = 115
const ILLUSTRATION_HEIGHT = 84

export function DragMask(props: DragMaskProps): ReactElement {
  const tokens = useTokens()
  const { width: windowWidth } = useWindowDimensions()
  /**
   * `.mask` 底色两套（`DragMask.module.css:10` / `:14-16`）：
   *   浅色 `rgba(255,255,255,.7)` → `palette.bluish00` + opacity .7；
   *   深色 `rgba(39,39,48,.7)` → 最接近的 `palette.bluish850`（rgb(44,44,46)，`theme.css:63`）+ opacity .7
   *   （原始值是组件写死的 `rgba(39,39,48,.7)`，palette 里没有这个梯级，见 gaps）。
   * 透明度单独挂在一层纯色 View 上，避免把 0.7 一起作用到标题/说明上。
   */
  const maskFill = tokens.scheme === 'dark' ? tokens.palette.bluish850 : tokens.palette.bluish00

  return (
    <Modal
      visible={props.visible ?? true}
      transparent
      animationType="none"
      statusBarTranslucent
      // Android 返回键：遮罩本身不承载交互（旧版 `pointer-events: none`），直接忽略
      onRequestClose={() => undefined}
      testID={props.testID}
    >
      {/* `.mask`（`DragMask.module.css:1-9`）：铺满全屏、横竖居中；`z-index: 1000` 由 Modal 天然居顶承担 */}
      <View style={styles.mask}>
        <View
          style={[styles.maskFill, { backgroundColor: maskFill, opacity: MASK_OPACITY }]}
          pointerEvents="none"
        />
        {/* `.wrap`（`:19-29`）：竖排 / 水平居中 / 宽 100% / `margin-top: -3%` / `padding: 0 40px` */}
        <View
          style={[
            styles.wrap,
            {
              marginTop: windowWidth * WRAP_MARGIN_TOP_RATIO,
              paddingHorizontal: WRAP_PADDING_HORIZONTAL,
            },
          ]}
          pointerEvents="none"
        >
          <UploadIcon />
          {/* `.title`（`:31-35`）：`color: label-primary`（`:27` 继承）+ 20px/28px */}
          <Text
            style={[
              styles.title,
              {
                marginTop: TITLE_MARGIN_TOP,
                fontSize: TITLE_FONT_SIZE,
                lineHeight: TITLE_LINE_HEIGHT,
                color: tokens.color.text,
              },
            ]}
          >
            {props.title}
          </Text>
          {props.description === undefined || props.description === '' ? null : (
            /* `.desc`（`:37-42`）：14px/22px、`color: label-tertiary` */
            <Text
              style={[
                tokens.type.ui,
                styles.desc,
                { marginTop: DESC_MARGIN_TOP, color: tokens.color.textMuted },
              ]}
            >
              {props.description}
            </Text>
          )}
        </View>
      </View>
    </Modal>
  )
}

/**
 * 旧版内联插画（`DragMask.tsx:77-149`），115×84。坐标、圆角、旋转角度、描边宽度逐字照抄；
 * 颜色全部换成 palette 梯级：
 *   `#679EFE`（`:102` / `#111`）→ `palette.blue400`、
 *   `#3964FE`（`:127`）→ `palette.blue500`、
 *   `white`（`:115` / `:131` / `:139`）→ `palette.bluish00`、
 *   `#9CE5ED`（`:93`）→ 无对应梯级，取最近一档 `palette.blue200`（见文件头 gaps）。
 * 旧版 `:104-112` 那张蓝卡画了**两遍**（完全同一组属性），这里只画一遍。
 */
function UploadIcon(): ReactElement {
  const tokens = useTokens()
  const ink = tokens.palette.bluish00
  return (
    <Svg width={ILLUSTRATION_WIDTH} height={ILLUSTRATION_HEIGHT} viewBox="0 0 115 84" fill="none">
      <G clipPath="url(#dragMaskUploadClip)">
        <Rect
          y={17.0742}
          width={44.1832}
          height={43.6431}
          rx={12}
          transform="rotate(-22.7338 0 17.0742)"
          fill={tokens.palette.blue200}
        />
        <Rect
          x={73.4043}
          y={8.54297}
          width={43.7267}
          height={50.5284}
          rx={8}
          transform="rotate(17.403 73.4043 8.54297)"
          fill={tokens.palette.blue400}
        />
        <Path
          d="M30.4917 28.1369L40.8865 33.4564L37.2232 34.9524L29.5302 31.0159L26.7919 39.2122L23.1285 40.7082L26.8287 29.6338L16.8967 24.5516L20.5601 23.0556L27.7902 26.7549L30.3639 19.052L34.0273 17.556L30.4917 28.1369Z"
          fill={ink}
        />
        <Path d="M77.5088 26.3047L101.057 33.7966" stroke={ink} strokeWidth={3} />
        <Path d="M72.2646 42.7871L86.3938 47.2823" stroke={ink} strokeWidth={3} />
        <Path d="M74.8867 34.5469L98.4353 42.0388" stroke={ink} strokeWidth={3} />
        <Rect
          x={31.583}
          y={38.6641}
          width={44.9157}
          height={44.3666}
          rx={12}
          transform="rotate(-0.134233 31.583 38.6641)"
          fill={tokens.palette.blue500}
        />
        <Path
          d="M38.9521 73.0337C39.6129 71.7086 41.7113 66.0937 43.5113 61.1663C44.1607 59.3885 46.7484 59.3923 47.4591 61.1465C48.9728 64.8828 50.7969 68.6922 51.9988 69.1925C54.2946 70.1482 57.9854 59.3573 68.0064 70.1801"
          stroke={ink}
          strokeWidth={3}
        />
        <Circle
          cx={60.6157}
          cy={52.247}
          r={4.38794}
          transform="rotate(22.5996 60.6157 52.247)"
          fill={ink}
        />
      </G>
      <Defs>
        <ClipPath id="dragMaskUploadClip">
          <Rect width={ILLUSTRATION_WIDTH} height={ILLUSTRATION_HEIGHT} fill={ink} />
        </ClipPath>
      </Defs>
    </Svg>
  )
}

const styles = StyleSheet.create({
  // 对应旧版 `DragMask.module.css:1-9` `.mask`：铺满 + 横竖居中（`inset: 0` 由 Modal 全屏内容承担）
  mask: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  // 对应旧版 `DragMask.module.css:10-16` `.mask` 的底色层（单独一层，才能只让底色带 0.7 透明度）
  maskFill: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
  // 对应旧版 `DragMask.module.css:19-25` `.wrap`：竖排 / 水平居中 / `width: 100%`
  wrap: { width: '100%', flexDirection: 'column', alignItems: 'center' },
  // 对应旧版 `DragMask.module.css:31-35` `.title` + `:28` `text-align: center`
  title: { textAlign: 'center' },
  // 对应旧版 `DragMask.module.css:37-42` `.desc` + `:28` `text-align: center`
  desc: { textAlign: 'center' },
})
