/**
 * 原始调色板梯级（旧版 `--dsw-static-*`）—— **颜色真源的最后一层**。
 *
 * 为什么这层必须存在且在 `design-tokens` 里：旧版组件 CSS 里有大量
 * `var(--dsw-static-blue-200)` 这种**直接引调色板**的写法（不是 alias）。要复刻就绕不开
 * 「那个梯级的原值」。过去这份值是**手抄在 `packages/ui-native/src/theme/tokens.ts`
 * 里的一份 42 行 hex 表**（每行注释 `theme.css:29`），于是同一档蓝在仓库里有两份真源：
 * 改 `theme.css` 或改 `design-tokens` 都不会让另一份跟着变。现在挪到这里，
 * ui-native 只做格式转换（`rgb()` → RN 侧 hex），不再持有任何色值。
 *
 * 口径：
 *   - 值一律写 CSS 的 `rgb(r, g, b)` / `rgba(...)` 字面式 —— 与 `theme.css` 的写法同形，
 *     便于逐字比对；RN 侧需要 hex 时由 `nativeColor()` 换算（见 ui-native adapter）。
 *   - **命名不做语义化**：这一层就是「色板事实」，语义名在上面 `tokens.ts` 的
 *     `SemanticColors` 里。组件优先取语义色，语义色里确实没有的才落到这层。
 *   - 深浅两套只有 `bluish-60` 不同（`theme.css:58` 浅色 rgb(245,246,247)，
 *     `theme.css:103` 暗色被覆写成 rgb(249,250,251)），其余梯级旧版两套本来就同值。
 */
export interface PaletteColors {
  readonly amber100: string
  readonly amber400: string
  readonly amber500: string
  readonly amber600: string
  readonly amber900: string
  readonly blue50: string
  readonly blue100: string
  readonly blue200: string
  readonly blue300: string
  readonly blue400: string
  readonly blue450: string
  /** 品牌主色 */
  readonly blue500: string
  readonly blue600: string
  readonly blue800: string
  readonly blue900: string
  readonly green100: string
  readonly green400: string
  readonly green500: string
  readonly green900: string
  readonly neutral100: string
  readonly neutral300: string
  readonly neutral550: string
  readonly neutral850: string
  readonly bluish00: string
  readonly bluish50: string
  /** 浅色 rgb(245,246,247) / 暗色 rgb(249,250,251)（`theme.css:58` / `theme.css:103`） */
  readonly bluish60: string
  readonly bluish75: string
  readonly bluish100: string
  readonly bluish150: string
  readonly bluish200: string
  readonly bluish300: string
  readonly bluish400: string
  readonly bluish600: string
  readonly bluish700: string
  readonly bluish750: string
  readonly bluish800: string
  readonly bluish850: string
  readonly bluish900: string
  readonly bluish950: string
  readonly bluish1000: string
  readonly red400: string
  readonly red600: string
  /** 纯黑：只用作阴影色（`shadowColor`），不是任何一档底色 */
  readonly black: string
}

/** 浅色调色板：`src/app/theme.css` 的 `body` 块（`:28-71`）逐条取值。 */
export const lightPalette: PaletteColors = Object.freeze({
  amber100: 'rgb(254, 245, 231)',
  amber400: 'rgb(247, 173, 49)',
  amber500: 'rgb(245, 158, 11)',
  amber600: 'rgb(221, 134, 41)',
  amber900: 'rgb(39, 36, 31)',
  blue50: 'rgb(237, 243, 254)',
  blue100: 'rgb(228, 237, 253)',
  blue200: 'rgb(211, 226, 255)',
  blue300: 'rgb(183, 200, 254)',
  blue400: 'rgb(103, 158, 254)',
  blue450: 'rgb(86, 134, 254)',
  blue500: 'rgb(57, 100, 254)',
  blue600: 'rgb(72, 104, 178)',
  blue800: 'rgb(52, 65, 91)',
  blue900: 'rgb(40, 49, 66)',
  green100: 'rgb(230, 250, 237)',
  green400: 'rgb(78, 209, 126)',
  green500: 'rgb(34, 197, 94)',
  green900: 'rgb(35, 60, 44)',
  neutral100: 'rgb(245, 245, 245)',
  neutral300: 'rgb(212, 212, 212)',
  neutral550: 'rgb(101, 103, 107)',
  neutral850: 'rgb(33, 33, 35)',
  bluish00: 'rgb(255, 255, 255)',
  bluish50: 'rgb(249, 250, 251)',
  bluish60: 'rgb(245, 246, 247)',
  bluish75: 'rgb(241, 243, 245)',
  bluish100: 'rgb(235, 238, 242)',
  bluish150: 'rgb(233, 236, 242)',
  bluish200: 'rgb(225, 229, 238)',
  bluish300: 'rgb(207, 211, 214)',
  bluish400: 'rgb(173, 178, 184)',
  bluish600: 'rgb(129, 133, 140)',
  bluish700: 'rgb(97, 102, 107)',
  bluish750: 'rgb(67, 69, 74)',
  bluish800: 'rgb(53, 54, 56)',
  bluish850: 'rgb(44, 44, 46)',
  bluish900: 'rgb(27, 27, 28)',
  bluish950: 'rgb(21, 21, 23)',
  bluish1000: 'rgb(15, 17, 21)',
  red400: 'rgb(242, 90, 90)',
  red600: 'rgb(236, 19, 19)',
  black: 'rgb(0, 0, 0)',
})

/**
 * 暗色调色板：`theme.css:73-116` 的 `body[data-ds-dark-theme]` 块**重抄了同一套值**，
 * 唯一不同的一条是 bluish-60 被覆写成 rgb(249,250,251)（`theme.css:103`）。
 * 所以这里只覆盖那一档 —— 不是偷懒，是旧版两套调色板本来就同值。
 */
export const darkPalette: PaletteColors = Object.freeze({
  ...lightPalette,
  bluish60: 'rgb(249, 250, 251)',
})

/** 按配色取调色板：与 `tokensByMode` 同一个口径，避免调用方自己写 `scheme === 'dark' ? ...`。 */
export const paletteByMode = (mode: 'light' | 'dark'): PaletteColors =>
  mode === 'dark' ? darkPalette : lightPalette
