/**
 * 平台无关的 Design Tokens（03 §2.1 设计系统 / 04 §3 跨平台 / 11 §7.2）。
 *
 * 为什么要有这一层：Web 侧的视觉参数现在只以 CSS 自定义属性的形式存在
 * （`src/app/theme.css` / `src/styles/reading.css` / `src/app/motion.css`）。
 * CSS 自定义属性只能在浏览器里求值，React Native 拿不到；而 RN 侧如果「另抄一套数」，
 * 两个月后深浅色、字号档、动效时长必然两边各说一套。
 *
 * 这里的口径：
 *   - **数值就是最终值**，不做 `var()` 间接层：颜色是解析完的字面色串，长度是 px 数值，
 *     时长是 ms 数值。RN 侧可以直接把数值塞进 style；Web 侧由 `webVars.ts` 变回同名 CSS 变量。
 *   - **语义优先于色相**：token 名字描述用途（foreground / border / accent），不描述
 *     「蓝色 500」这类调色板事实，这样换主题只改值、不改消费方。
 *   - **深浅两套**：`lightTokens` / `darkTokens` 的键集必须完全一致
 *     （tests/unit/w8-15-design-tokens-ast.test.mjs 断言 structure 相同）。
 *
 * 文件里没有 DOM / React / 平台 API，也没有 `var()` 字符串拼接。
 */

/** 主题档位。Web 侧对应 `body[data-ds-dark-theme]`，RN 侧对应自己的主题上下文。 */
export type ThemeMode = 'light' | 'dark'

/**
 * 语义色。
 *
 * 命名与前缀 `--dsw-alias-*` / `--dsw-specific-*` 一一对应（见 webVars.ts 的 `colorVariables`），
 * 但不出现「layer-2」「l3」这种只有 CSS 语义的词：RN 侧不存在层叠上下文。
 */
export interface SemanticColors {
  /** 页面底色 */
  readonly background: string
  /** 抬升一层的底色（卡片 / 消息块） */
  readonly backgroundRaised: string
  /** 再抬一层（浮层 / 菜单） */
  readonly backgroundOverlay: string
  /** 正文前景色 */
  readonly foreground: string
  /** 次级前景色（说明文字、时间戳旁注） */
  readonly foregroundMuted: string
  /** 最弱前景色（占位、禁用） */
  readonly foregroundSubtle: string
  /** 最弱描边（分隔线） */
  readonly borderSubtle: string
  /** 常规描边 */
  readonly border: string
  /** 强调描边 */
  readonly borderStrong: string
  /** 品牌强调色（按钮填充、链接下划线） */
  readonly accent: string
  /** 强调色的文字形态（在底色上直接当文字用） */
  readonly accentText: string
  /**
   * 选中态浅色底（分段切换选中药丸、侧栏选中项）。
   * 浅色取 `--dsw-static-blue-100`；暗色是低亮度的同色半透明（`Welcome.module.css:125`
   * `--mode-switch-selected-bg: rgba(77,107,254,0.24)`）—— 两套不是同一族的取法，所以只给语义名。
   */
  readonly accentSoft: string
  /** 危险态 */
  readonly danger: string
  /** 危险态的浅底（错误块 / 危险提示条底） */
  readonly dangerBackground: string
  /** 开关轨道底（`Welcome.module.css:48` 浅色 / `:120` 暗色，旧版只有组件兜底值） */
  readonly switchTrack: string
  /** 开关选中项的文字/图标（`Welcome.module.css` 旧版基准实测浅色 rgb(77,107,254)） */
  readonly switchSelectedLabel: string
  /** 代码块底 */
  readonly codeBlockBackground: string
  /** 行内代码底 */
  readonly inlineCodeBackground: string
  /** 用户气泡底 */
  readonly userBubbleBackground: string
}

/**
 * 一条排版样式。
 *
 * 只放「会随阅读设置变化」的三件套：字号 / 行高 / 字重。
 * 字体族不在这里 —— 它属于 `TypographyTokens`，因为代码块要换族但字号行高另有其值。
 */
export interface TextStyle {
  /** px，与 CSS 的 `16px` 同值 */
  readonly fontSize: number
  /** px，绝对行高（不是倍率；倍率只在 Web 侧 `--ds-reading-line-scale` 上乘） */
  readonly lineHeight: number
  /** 400 / 500 / 600 / 700 */
  readonly fontWeight: number
}

/** 字体族 + 各档排版。数值全部取自 reading.css 的默认档（= 改造前现状）。 */
export interface TypographyTokens {
  readonly fontFamily: string
  readonly codeFontFamily: string
  /** 消息正文 */
  readonly body: TextStyle
  /** 正文里的加粗（`--ds-reading-weight-strong`）：不跟标题走，标题另有其重 */
  readonly strongFontWeight: number
  /** 标题字重（`--ds-reading-weight-heading`） */
  readonly headingFontWeight: number
  /** 次级正文（思考块、说明） */
  readonly secondary: TextStyle
  /** 表格单元格 */
  readonly table: TextStyle
  /** 表头（与单元格同字号，只换字重） */
  readonly tableHead: TextStyle
  readonly heading1: TextStyle
  readonly heading2: TextStyle
  readonly heading3: TextStyle
  readonly heading4: TextStyle
  /** 用户气泡行高：比助手正文紧一点，所以不能复用 body.lineHeight */
  readonly userBubbleLineHeight: number
  /** 行内代码 */
  readonly inlineCode: TextStyle
  /** 代码块 */
  readonly codeBlock: TextStyle
  /** 界面基础字号（设置面板 / 输入框，不跟阅读设置缩放） */
  readonly uiFontSize: number
}

/** 控件高度档（按钮 / 输入框 / 列表项）。RN 侧直接当 minHeight 用。 */
export interface ControlHeights {
  readonly xl: number
  readonly l: number
  readonly m: number
  readonly s: number
  readonly xs: number
}

/**
 * 间距刻度（px，4 的倍数）。
 *
 * 注意：Web 侧目前没有间距 token（各 CSS 模块各写各的 padding），所以这批值
 * **没有** 对应的既有 CSS 变量名，webVars.ts 用新前缀 `--ds-space-*` 生成，
 * 不会覆盖任何既有声明 —— 也就不会改变现有观感。
 */
export interface SpacingScale {
  readonly xxs: number
  readonly xs: number
  readonly s: number
  readonly m: number
  readonly l: number
  readonly xl: number
  readonly xxl: number
  readonly xxxl: number
}

/** 圆角刻度（px）。同区间距：Web 侧无既有变量，生成到新前缀 `--ds-radius-*`。 */
export interface RadiusScale {
  readonly xs: number
  readonly s: number
  readonly m: number
  readonly l: number
  /** 胶囊 / 圆形：给一个足够大的数而不是 `50%`，RN 侧 borderRadius 语义里 50% 不等于圆 */
  readonly round: number
}

/** 动效令牌。时长单位统一 ms；`easings` 直接是 CSS 的 cubic-bezier 字面量（RN 侧可用 bezier 库解析）。 */
export interface MotionTokens {
  /** 按压反馈 */
  readonly pressMs: number
  /** 主题切换淡入 */
  readonly fadeMs: number
  /** 抽屉 / 弹窗进出场 */
  readonly drawerMs: number
  readonly baseMs: number
  readonly slowMs: number
  /** 通用过渡（`--ds-transition-duration`） */
  readonly transitionMs: number
  readonly transitionSlowMs: number
  /** 标准缓动（`--ds-ease-in-out`） */
  readonly easeInOut: string
  /** 抽屉缓动（`--motion-ease-drawer`） */
  readonly easeDrawer: string
  /** 按压缓动（`--motion-ease-ios`） */
  readonly easePress: string
}

/** 一个主题下完整的 token 集。 */
export interface DesignTokens {
  readonly mode: ThemeMode
  readonly color: SemanticColors
  readonly typography: TypographyTokens
  readonly controlHeight: ControlHeights
  readonly spacing: SpacingScale
  readonly radius: RadiusScale
  readonly motion: MotionTokens
}

/*
 * 主题无关的部分（排版 / 控件高度 / 刻度 / 动效）。
 *
 * 为什么抽成常量：深浅两套只有颜色不同，把其余字段抄两遍就是下一次「改了浅色忘了深色」的源头。
 * 下面的对象在 light / dark 里被同一个引用共享，`structure` 断言也因此天然一致。
 */
const TYPOGRAPHY: TypographyTokens = {
  fontFamily:
    "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, 'Open Sans', 'Helvetica Neue', sans-serif",
  codeFontFamily:
    "Menlo, Monaco, Consolas, 'Cascadia Mono', 'Ubuntu Mono', 'DejaVu Sans Mono', 'Liberation Mono', 'JetBrains Mono', 'Fira Code', Cousine, 'Roboto Mono', 'Courier New', Courier, sans-serif, system-ui",
  body: { fontSize: 16, lineHeight: 28, fontWeight: 400 },
  strongFontWeight: 600,
  headingFontWeight: 700,
  secondary: { fontSize: 14, lineHeight: 24, fontWeight: 400 },
  table: { fontSize: 15, lineHeight: 25, fontWeight: 400 },
  tableHead: { fontSize: 15, lineHeight: 25, fontWeight: 500 },
  heading1: { fontSize: 24, lineHeight: 34, fontWeight: 700 },
  heading2: { fontSize: 22, lineHeight: 32, fontWeight: 700 },
  heading3: { fontSize: 20, lineHeight: 30, fontWeight: 700 },
  heading4: { fontSize: 16, lineHeight: 28, fontWeight: 600 },
  userBubbleLineHeight: 24,
  inlineCode: { fontSize: 14, lineHeight: 22, fontWeight: 400 },
  codeBlock: { fontSize: 13, lineHeight: 22, fontWeight: 400 },
  uiFontSize: 14,
}

const CONTROL_HEIGHT: ControlHeights = { xl: 44, l: 40, m: 36, s: 32, xs: 28 }

const SPACING: SpacingScale = { xxs: 2, xs: 4, s: 8, m: 12, l: 16, xl: 20, xxl: 24, xxxl: 32 }

const RADIUS: RadiusScale = { xs: 4, s: 8, m: 12, l: 16, round: 9999 }

const MOTION: MotionTokens = {
  pressMs: 110,
  fadeMs: 180,
  drawerMs: 240,
  baseMs: 240,
  slowMs: 240,
  transitionMs: 200,
  transitionSlowMs: 300,
  easeInOut: 'cubic-bezier(0.4, 0, 0.2, 1)',
  easeDrawer: 'cubic-bezier(0.25, 0.46, 0.15, 1)',
  easePress: 'cubic-bezier(0.32, 0.72, 0, 1)',
}

/**
 * 浅色语义色。
 *
 * 值 = `src/app/theme.css` 的 `body { --dsw-alias-* }` 那一批经过 var() 链解析后的字面色，
 * 逐值相等由 tests/unit/w8-15-design-tokens-ast.test.mjs 对着真 CSS 文件比对
 * （不是抄一遍就说「一致」）。
 */
const LIGHT_COLOR: SemanticColors = {
  background: 'rgb(255, 255, 255)',
  backgroundRaised: 'rgb(255, 255, 255)',
  backgroundOverlay: 'rgb(255, 255, 255)',
  foreground: 'rgb(15, 17, 21)',
  foregroundMuted: 'rgb(97, 102, 107)',
  foregroundSubtle: 'rgb(173, 178, 184)',
  borderSubtle: 'rgba(0, 0, 0, 0.04)',
  border: 'rgba(0, 0, 0, 0.1)',
  borderStrong: 'rgba(0, 0, 0, 0.12)',
  accent: 'rgb(57, 100, 254)',
  accentText: 'rgb(57, 100, 254)',
  accentSoft: 'rgb(228, 237, 253)',
  danger: 'rgb(236, 19, 19)',
  dangerBackground: 'rgb(253, 236, 236)',
  switchTrack: 'rgb(242, 242, 245)',
  switchSelectedLabel: 'rgb(77, 107, 254)',
  codeBlockBackground: 'rgb(249, 250, 251)',
  inlineCodeBackground: 'rgb(235, 238, 242)',
  userBubbleBackground: 'rgb(237, 243, 254)',
}

/** 深色语义色。值 = `body[data-ds-dark-theme]` 那一批的解析结果。 */
const DARK_COLOR: SemanticColors = {
  background: 'rgb(21, 21, 23)',
  backgroundRaised: 'rgb(44, 44, 46)',
  backgroundOverlay: 'rgb(53, 54, 56)',
  foreground: 'rgb(249, 250, 251)',
  foregroundMuted: 'rgb(207, 211, 214)',
  foregroundSubtle: 'rgb(129, 133, 140)',
  borderSubtle: 'rgba(255, 255, 255, 0.06)',
  border: 'rgba(255, 255, 255, 0.12)',
  borderStrong: 'rgba(255, 255, 255, 0.16)',
  accent: 'rgb(86, 134, 254)',
  accentText: 'rgb(103, 158, 254)',
  accentSoft: 'rgba(77, 107, 254, 0.24)',
  danger: 'rgb(242, 90, 90)',
  dangerBackground: 'rgb(58, 31, 33)',
  switchTrack: 'rgba(255, 255, 255, 0.08)',
  switchSelectedLabel: 'rgb(138, 180, 255)',
  codeBlockBackground: 'rgb(27, 27, 28)',
  inlineCodeBackground: 'rgb(44, 44, 46)',
  userBubbleBackground: 'rgb(44, 44, 46)',
}

export const lightTokens: DesignTokens = {
  mode: 'light',
  color: LIGHT_COLOR,
  typography: TYPOGRAPHY,
  controlHeight: CONTROL_HEIGHT,
  spacing: SPACING,
  radius: RADIUS,
  motion: MOTION,
}

export const darkTokens: DesignTokens = {
  mode: 'dark',
  color: DARK_COLOR,
  typography: TYPOGRAPHY,
  controlHeight: CONTROL_HEIGHT,
  spacing: SPACING,
  radius: RADIUS,
  motion: MOTION,
}

/** 按档位取 token。`Record` 而不是 if/else，少一条「新增档位忘了加分支」的路。 */
export const tokensByMode: Readonly<Record<ThemeMode, DesignTokens>> = {
  light: lightTokens,
  dark: darkTokens,
}
