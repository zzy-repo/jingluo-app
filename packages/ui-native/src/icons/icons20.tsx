/**
 * `icons20`：20px 档图标（名字以 `20` 结尾）。旧版 viewBox 一律 `0 0 20 20`。
 *
 * 每个图标的 `size` 默认值 = 旧版 `width`（非方形视框另有说明），`color` 默认见 `./types.ts` 的 `DEFAULT_ICON_COLOR`。
 *
 * 复刻来源：旧版 `src/components/base/icons.tsx`（Web / SVG 真源，只读）。
 * 转换规则：`<svg>`→`<Svg>`、`<path>`→`<Path>`、`<circle>`→`<Circle>`、`<rect>`→`<Rect>`、
 * `<g>`→`<G>`、`<defs>`→`<Defs>`、`<clipPath>`→`<ClipPath>`；`fill/stroke="currentColor"`→`{color}`。
 * `viewBox`、`strokeWidth`、`fillRule`/`clipRule`、`strokeLinejoin`/`strokeLinecap`、坐标数值全部逐字照抄，未做任何简化。
 */

import type { ReactElement } from 'react'
import { Svg, Path, Circle } from 'react-native-svg'
import { DEFAULT_ICON_COLOR, type IconProps } from './types.js'

/**
 * 对应旧版 src/components/base/icons.tsx:202 `IconMenuOutline20`（20×20 视框，viewBox="0 0 20 20"）
 */
export function IconMenuOutline20(props: IconProps): ReactElement {
  const { size = 20, color = DEFAULT_ICON_COLOR, style } = props
  return (
    <Svg width={size} height={size} viewBox="0 0 20 20" fill="none" style={style}>
        <Path d="M17.2027 4.90034V6.43655H2.79724V4.90034H17.2027Z" fill={color} />
        <Path d="M10.9603 13.0634V14.5996H2.79724V13.0634H10.9603Z" fill={color} />
    </Svg>
  )
}

/**
 * 对应旧版 src/components/base/icons.tsx:209 `IconNewChatOutline20`（20×20 视框，viewBox="0 0 20 20"）
 */
export function IconNewChatOutline20(props: IconProps): ReactElement {
  const { size = 20, color = DEFAULT_ICON_COLOR, style } = props
  return (
    <Svg width={size} height={size} viewBox="0 0 20 20" fill="none" style={style}>
        <Path
          d="M9.99994 1.22943C5.15598 1.22943 1.22937 5.15604 1.22937 10C1.22937 11.3437 1.5319 12.6189 2.07359 13.7592L2.40673 14.4596L3.8065 13.7942L3.4743 13.0939L3.31625 12.7371C2.97051 11.8938 2.77962 10.97 2.77962 10C2.77962 6.01243 6.01237 2.77968 9.99994 2.77968C13.9875 2.77968 17.2203 6.01243 17.2203 10C17.2203 13.9876 13.9875 17.2203 9.99994 17.2203C9.18334 17.2203 8.5858 17.1622 8.05597 17.0159C7.53397 16.8717 7.03885 16.6305 6.44609 16.2171C5.57744 15.6112 4.33224 15.3975 3.30584 16.0458L3.28975 16.0562L3.27366 16.0676L2.59034 16.5484L3.10425 18.0825L4.14438 17.35C4.51831 17.1207 5.07296 17.1507 5.55834 17.4891C6.26058 17.9789 6.91499 18.3092 7.64333 18.5103C8.3639 18.7093 9.11779 18.7706 9.99994 18.7706C14.8439 18.7706 18.7705 14.844 18.7705 10C18.7705 5.15604 14.8439 1.22943 9.99994 1.22943ZM9.21913 6.36949V9.22487H6.36943V10.7751H9.21913V13.6305H10.7694V10.7751H13.6304V9.22487H10.7694V6.36949H9.21913Z"
          fill={color}
        />
    </Svg>
  )
}

/**
 * 对应旧版 src/components/base/icons.tsx:557 `IconPhotoErrorFill20`（20×20 视框，viewBox="0 0 20 20"）
 */
export function IconPhotoErrorFill20(props: IconProps): ReactElement {
  const { size = 20, color = DEFAULT_ICON_COLOR, style } = props
  return (
    <Svg width={size} height={size} viewBox="0 0 20 20" fill="none" style={style}>
        <Path
          d="M15.6779 1.54347C16.4878 1.63939 17.1934 1.83691 17.8097 2.28468C18.1832 2.55605 18.512 2.88484 18.7833 3.25832C19.2473 3.89713 19.4425 4.63159 19.5343 5.47902C19.6243 6.30991 19.6232 7.35182 19.6232 8.64406V11.356C19.6232 12.6479 19.6243 13.6893 19.5343 14.52C19.4425 15.3677 19.2474 16.1028 18.7833 16.7417C18.512 17.1152 18.1832 17.444 17.8097 17.7153C17.1707 18.1796 16.4358 18.3755 15.588 18.4673C14.7571 18.5573 13.7152 18.5552 12.423 18.5552H7.5763C7.27438 18.5552 6.98614 18.5552 6.71106 18.5542L10.5812 11.2124L17.6398 14.9556C17.6825 14.7787 17.7186 14.5725 17.7452 14.3267C17.8223 13.6153 17.8234 12.6882 17.8234 11.356V8.64406C17.8234 7.31181 17.8223 6.38478 17.7452 5.67336C17.67 4.97876 17.5305 4.59695 17.3263 4.31593C17.166 4.09533 16.9717 3.90104 16.7511 3.74074C16.4702 3.53673 16.0888 3.39801 15.3947 3.32277C15.2018 3.30188 14.9931 3.28711 14.7648 3.2759L15.6779 1.54347ZM13.0177 1.44386L12.0685 3.24465H7.5763C6.24398 3.24465 5.31703 3.2457 4.60559 3.32277C3.91097 3.39803 3.52919 3.53656 3.24817 3.74074C3.02747 3.9011 2.83333 4.09523 2.67297 4.31593C2.46882 4.59695 2.33026 4.97876 2.25501 5.67336C2.17794 6.38478 2.17688 7.31178 2.17688 8.64406V11.647C2.2472 11.5791 2.33529 11.4992 2.47083 11.3775L2.96008 10.938C3.9972 10.0064 4.51573 9.54028 5.12708 9.34426C5.48622 9.22914 5.86404 9.18272 6.24036 9.20754C6.83273 9.24667 7.40373 9.52966 8.46008 10.0884L4.06751 18.4214C3.36338 18.3148 2.74138 18.1155 2.19055 17.7153C1.81703 17.444 1.4883 17.1152 1.21692 16.7417C0.752707 16.1027 0.556817 15.3678 0.464967 14.52C0.375004 13.6893 0.376099 12.6479 0.376099 11.356V8.64406C0.376099 7.35182 0.374951 6.30991 0.464967 5.47902C0.556824 4.63147 0.75282 3.89719 1.21692 3.25832C1.4883 2.88479 1.81703 2.55607 2.19055 2.28468C2.82944 1.82056 3.56369 1.62459 4.41126 1.53273C5.24215 1.44271 6.28403 1.44386 7.5763 1.44386H13.0177ZM14.3282 5.89211C15.4251 5.89211 16.3146 6.7816 16.3146 7.87844C16.3144 8.9751 15.425 9.86379 14.3282 9.86379C13.2317 9.86365 12.3431 8.97501 12.3429 7.87844C12.3429 6.78168 13.2315 5.89225 14.3282 5.89211Z"
          fill={color}
        />
    </Svg>
  )
}

/**
 * 「滑杆」图标：两根轨道 + 两个旋钮（聊天设置入口，Issue #140）。
 *
 * 真源：旧版 `src/components/session/ChatSettings.tsx:48-63` 的私有内联 SVG `SlidersIcon` ——
 * 它**不在**旧版 `base/icons.tsx` 那 51 个图标里（就地写在 `ChatSettings.tsx`），所以本文件其余
 * 图标都能写「对应旧版 icons.tsx:NNN」，这一颗只能写它在 `ChatSettings.tsx` 的行号。
 * 命名按同一口径补齐：`Outline`（描边）+ `20`（20×20 视框，旧版 `width/height="20"`）。
 *
 * 逐属性照抄：`viewBox="0 0 20 20"`、`fill: none`、`stroke-width: 1.5`、`stroke-linecap: round`，
 * `stroke="currentColor"` → `stroke={color}`（RN 没有 currentColor 继承，见 `./types.ts`）；
 * path 的 `h` 相对指令与两个 `circle` 的坐标数值原样保留，未做任何简化。
 *
 * 为什么不能拿 `IconSettingsOutline16` 顶替（#140 的 P1）：齿轮的语义是「应用设置」，
 * 这颗是「聊天设置」；图标与落点不符时，用户会以为点开的是全局设置。
 */
export function IconSlidersOutline20(props: IconProps): ReactElement {
  const { size = 20, color = DEFAULT_ICON_COLOR, style } = props
  return (
    <Svg width={size} height={size} viewBox="0 0 20 20" fill="none" style={style}>
        <Path
          d="M2.6 6.2h5.1M12.3 6.2h5.1M2.6 13.8h3.4M10.4 13.8h7"
          stroke={color}
          strokeWidth="1.5"
          strokeLinecap="round"
        />
        <Circle cx="10" cy="6.2" r="2.1" stroke={color} strokeWidth="1.5" />
        <Circle cx="8.1" cy="13.8" r="2.1" stroke={color} strokeWidth="1.5" />
    </Svg>
  )
}
