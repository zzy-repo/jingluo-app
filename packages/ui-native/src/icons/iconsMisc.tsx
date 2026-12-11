/**
 * `iconsMisc`：旧版里没有尺寸后缀的图标（`NewChatIcon`，16px 视框）。
 *
 * 每个图标的 `size` 默认值 = 旧版 `width`（非方形视框另有说明），`color` 默认见 `./types.ts` 的 `DEFAULT_ICON_COLOR`。
 *
 * 复刻来源：旧版 `src/components/base/icons.tsx`（Web / SVG 真源，只读）。
 * 转换规则：`<svg>`→`<Svg>`、`<path>`→`<Path>`、`<circle>`→`<Circle>`、`<rect>`→`<Rect>`、
 * `<g>`→`<G>`、`<defs>`→`<Defs>`、`<clipPath>`→`<ClipPath>`；`fill/stroke="currentColor"`→`{color}`。
 * `viewBox`、`strokeWidth`、`fillRule`/`clipRule`、`strokeLinejoin`/`strokeLinecap`、坐标数值全部逐字照抄，未做任何简化。
 */

import type { ReactElement } from 'react'
import { Svg, Path } from 'react-native-svg'
import { DEFAULT_ICON_COLOR, type IconProps } from './types.js'

/**
 * 对应旧版 src/components/base/icons.tsx:487 `NewChatIcon`（16×16 视框，viewBox="0 0 16 16"）
 */
export function NewChatIcon(props: IconProps): ReactElement {
  const { size = 16, color = DEFAULT_ICON_COLOR, style } = props
  return (
    <Svg width={size} height={size} viewBox="0 0 16 16" fill="none" style={style}>
          <Path
            d="M8 0.599609C3.91309 0.599609 0.599609 3.91309 0.599609 8C0.599609 9.13376 0.855461 10.2098 1.3125 11.1719L1.5918 11.7588L2.76562 11.2012L2.48633 10.6143C2.11034 9.82278 1.90039 8.93675 1.90039 8C1.90039 4.63106 4.63106 1.90039 8 1.90039C11.3689 1.90039 14.0996 4.63106 14.0996 8C14.0996 11.3689 11.3689 14.0996 8 14.0996C7.31041 14.0996 6.80528 14.0514 6.35742 13.9277C5.91623 13.8059 5.49768 13.6021 4.99707 13.2529C4.26492 12.7422 3.21611 12.5616 2.35156 13.1074L2.33789 13.1162L2.32422 13.126L1.58789 13.6436L2.01953 14.9297L3.0459 14.207C3.36351 14.0065 3.83838 14.0294 4.25293 14.3184C4.84547 14.7317 5.39743 15.011 6.01172 15.1807C6.61947 15.3485 7.25549 15.4004 8 15.4004C12.0869 15.4004 15.4004 12.0869 15.4004 8C15.4004 3.91309 12.0869 0.599609 8 0.599609ZM7.34473 4.93945V7.34961H4.93945V8.65039H7.34473V11.0605H8.64551V8.65039H11.0605V7.34961H8.64551V4.93945H7.34473Z"
            fill={color}
          />
    </Svg>
  )
}
