/** Native adapter for shared design tokens. Historical native-only aliases, palette and
 * user-selectable reading presets remain compatible. Common semantic colors and presentation
 * metrics are sourced from packages/design-tokens; this file handles RN shape/format conversion.
 */
import { lightTokens, darkTokens } from '@jingluo/design-tokens/tokens'
import { darkPalette, lightPalette, type PaletteColors } from '@jingluo/design-tokens/palette'
import { presentation, presentationColors } from '@jingluo/design-tokens/presentation'
import { getUiTheme, type UiTheme } from './uiThemePreference.js'

// Shared colors are expressed as CSS rgb strings; retain the native hex representation.
const nativeColor = (value: string): string => value.replace(/^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/, (_, r: string, g: string, b: string) =>
  `#${[r, g, b].map((channel) => Number(channel).toString(16).padStart(2, '0')).join('')}`)

/**
 * 调色板梯级：**值唯一真源在 `packages/design-tokens/palette.ts`**（写成 CSS 的 `rgb()` 字面式）。
 * 这里只做 rgb → hex 的格式换算，不再持有任何色值 —— 手抄一份 42 行 hex 表就是第二份真源。
 * 放在文件顶部（而不是原来 871 行处）是因为 `shadowLight` 的 `shadowColor` 也要读它。
 */
type NativePalette = Record<keyof PaletteColors, string>

const toNativePalette = (source: PaletteColors): PaletteTokens => {
  const native = {} as NativePalette
  for (const key of Object.keys(source) as (keyof PaletteColors)[]) {
    native[key] = nativeColor(source[key])
  }
  return Object.freeze(native)
}

const paletteLight: PaletteTokens = toNativePalette(lightPalette)
const paletteDark: PaletteTokens = toNativePalette(darkPalette)

export type ColorScheme = 'light' | 'dark'

export interface ColorTokens {
  /** 页面底色：`--dsw-alias-bg-base` = bluish-00（theme.css:119 / theme.css:49） */
  readonly bg: string
  /**
   * 卡片 / 气泡等浮起面：`--dsw-alias-bg-layer-2`（浅色 `theme.css:120`、暗色 `theme.css:173`）。
   * 浅色这里原来写的是 bluish-50（#f9fafb），那是**侧栏色** `--dsw-specific-sidebar-fill`
   * （`theme.css:166`）的值；浮起面在旧版是纯白 bluish-00，所以改回 #ffffff，
   * 侧栏另开 `sidebarFill` 承接 bluish-50。
   */
  readonly bgElevated: string
  /** 输入框等下沉面：`--dsw-static-neutral-bluish-60`（theme.css:58） */
  readonly bgSunken: string
  /** 侧栏底色：`--dsw-specific-sidebar-fill`（浅色 `theme.css:166` bluish-50 / 暗色 `theme.css:219`） */
  readonly sidebarFill: string
  /** 第三层浮起面，菜单面板用：`--dsw-alias-bg-layer-3`（浅色 `theme.css:121` / 暗色 `theme.css:174`） */
  readonly bgLayer3: string
  /** 按压态底色：`--dsw-static-neutral-bluish-100`（theme.css:51） */
  readonly bgPressed: string
  /**
   * 描边：`--dsw-alias-border-l2`（浅色 `theme.css:128` / 暗色 `theme.css:181`）。
   * 旧值 #e1e5ee 取的是调色板 bluish-200（`theme.css:53`），比旧版真源重一大截：
   * 旧版 #47「无边设计」把描边类 token 收到「极淡」，只留能看见的分隔。
   */
  readonly border: string
  /** 强描边：`--dsw-alias-border-l3`（浅色 `theme.css:129` / 暗色 `theme.css:182`；旧值 bluish-300 同样过重） */
  readonly borderStrong: string
  /**
   * 极淡描边：`--dsw-alias-border-l1`（浅色 `theme.css:126` / 暗色 `theme.css:179`）。
   * 旧版注释写的是「必须留线的地方（表格行、列表分隔）统一收到极淡」，所以比 `border` 还浅一档。
   */
  readonly borderSoft: string
  /** 主文字：`--dsw-static-neutral-bluish-1000`（theme.css:50） */
  readonly text: string
  /** 次级文字：`--dsw-static-neutral-bluish-700`（theme.css:59） */
  readonly textSecondary: string
  /** 三级文字：`--dsw-static-neutral-bluish-600`（theme.css:57） */
  readonly textMuted: string
  /**
   * 最小说明文字（比 `textMuted` 再浅一档，用于「附件缺失」这类脚注）：
   * `--dsw-alias-label-caption`（浅色 `theme.css:144` → bluish-400 / 暗色 `theme.css:197`）。
   */
  readonly labelCaption: string
  /**
   * 品牌主色：`--dsw-alias-brand-primary` = `--dsw-static-blue-500` = rgb(57,100,254)
   * （theme.css:129 → theme.css:39）。
   */
  readonly accent: string
  /** 选中态浅蓝底：`--dsw-static-blue-100` = rgb(228,237,253)（theme.css:34） */
  readonly accentSoft: string
  /**
   * 品牌**文字**色：`--dsw-alias-brand-text`（浅色 `theme.css:132` → blue-500 /
   * 暗色 `theme.css:185` → blue-400）。和 `accent`（`--dsw-alias-brand-primary`）分开，
   * 因为暗色下两者不是同一个蓝（primary 用 blue-450，text 用更亮的 blue-400）。
   */
  readonly brandText: string
  /** 输入卡底色：`--dsw-specific-input-major`（浅色 = bluish-00，theme.css:159） */
  readonly inputBg: string
  /** 用户消息气泡底色：`--dsw-specific-bubble` = blue-50（theme.css:158 → theme.css:40） */
  readonly bubbleMine: string
  /**
   * 输入条 / 附件占位底：`--dsw-alias-bg-skeleton`（浅色 `theme.css:122` /
   * 暗色 `theme.css:175`），旧版消费点 `ChatInput.module.css:12-14`。
   */
  readonly inputFill: string
  /** 分段切换选中药丸底（旧版基准实测 `rgb(232,237,255)` = `#e8edff`） */
  readonly switchSelectedFill: string
  /** 分段切换选中文字与图标（旧版基准实测 `rgb(77,107,254)` = `#4d6bfe`） */
  readonly switchSelectedLabel: string
  /** 设置页分组标题（旧版基准实测 ≈ `rgb(104,116,161)`，带蓝味的中性灰） */
  readonly groupTitle: string
  /**
   * 可点击列表项 hover 底：`--dsw-alias-interactive-bg-hover`
   * （浅色 `theme.css:142` rgba(38,49,72,.06) / 暗色 `theme.css:195` rgba(255,255,255,.08)）。
   */
  readonly interactiveHover: string
  /**
   * ghost 按钮「已选中」底：`--dsw-alias-button-ghost-active-fill`
   * （浅色 `theme.css:136` → blue-50 / 暗色 `theme.css:189` → blue-900 rgb(40,49,66)）。
   */
  readonly ghostActiveFill: string
  /**
   * 分段切换的轨道底色。
   * 旧版 **没有**把它提炼成令牌，只有组件的兜底值：`Welcome.module.css:48`
   * `background-color: var(--mode-switch-track, #f2f2f5)`（浅色）/
   * `Welcome.module.css:120` `--mode-switch-track: rgba(255, 255, 255, 0.08)`（暗色）。
   */
  readonly switchTrack: string
  /** 主色之上的文字：`--dsw-alias-label-primary-foreground` = bluish-00（theme.css:144） */
  readonly onAccent: string
  /** 错误色：`--dsw-alias-state-error-primary` = red-600（theme.css:155 → theme.css:70） */
  readonly danger: string
  /**
   * ⚠️ 旧版**没有**红色浅底令牌：错误态只用红字 + 红边
   * （`--dsw-alias-state-error-primary` theme.css:155 / 暗色 theme.css:206），
   * 旧版唯一的红色浅底是 hover 态 `--dsw-alias-interactive-bg-hover-danger`
   * （浅色 rgba(236,19,19,.05) theme.css:139 / 暗色 rgba(242,90,90,.15) theme.css:190），
   * 与"错误块底色"不是同一用途。
   *
   * 保留原因（不是无出处令牌被漏删）：RN 侧现有 9 个消费点
   * `packages/ui-native/src/components/{Button.tsx:39,ErrorState.tsx:37,Toast.tsx:39}` +
   * `apps/mobile/src/presentation/**`（LoginScreen:81 / PasswordResetScreen:115 /
   * RegisterScreen:128 / TwoFactorScreen:62 / ChatWorkbench:162 / DataProtectionScreen:61），
   * 删键会直接编译失败，而改组件不在本工作包写域内。
   * 移交项：待组件层按旧版改成"红字 + 红边、无红底"后，这个键整体删除。
   */
  readonly dangerBg: string
  /** 警告色：`--dsw-static-amber-600` = rgb(221,134,41)（theme.css:32） */
  readonly warning: string
  /** 警告浅底：`--dsw-static-amber-100`（theme.css:29） */
  readonly warningBg: string
  /** 成功色：`--dsw-static-green-500` = rgb(34,197,94)（theme.css:46） */
  readonly ok: string
  /** 成功浅底：`--dsw-static-green-100`（theme.css:44） */
  readonly okBg: string
  /**
   * Markdown 行内代码底：`--dsw-alias-markdown-inline-code`
   * （浅色 `theme.css:154` → bluish-100 / 暗色 `theme.css:207` → bluish-850）。
   */
  readonly markdownInlineCode: string
  /** Markdown 代码块底：`--dsw-alias-markdown-code-block`（浅色 `theme.css:153` / 暗色 `theme.css:206`） */
  readonly markdownCodeBlock: string
  /**
   * Markdown 代码块顶部语言条：`--dsw-alias-markdown-code-block-banner`
   * （浅色 `theme.css:152` → bluish-50 / 暗色 `theme.css:205` → bluish-850）。
   */
  readonly markdownCodeBlockBanner: string
  /** Markdown 标签片：`--dsw-alias-markdown-tag`（浅色 `theme.css:156` → bluish-75 / 暗色 `theme.css:209`） */
  readonly markdownTag: string
  /**
   * Markdown 引用块（citation）底：`--dsw-alias-markdown-citation`
   * （浅色 `theme.css:151` → bluish-100 / 暗色 `theme.css:204` → bluish-800）。
   */
  readonly markdownCitation: string
  /**
   * 遮罩层（Modal 背景）：`--overlay-opacity: 0.36`（`Modal.module.css:2`；
   * 暗色覆盖 0.6 见 `Modal.module.css:11`）。
   */
  readonly overlay: string
  /** Toast 底色：`--dsw-alias-toast-bg` = bluish-800（theme.css:157 → theme.css:62） */
  readonly toastBg: string
  /** Toast 文字：`--dsw-static-neutral-100` = rgb(245,245,245)（theme.css:66）；消费点 `Toast.module.css:19` */
  readonly toastText: string
  /** 流式光标：`--dsw-alias-brand-text` = blue-500（theme.css:132 → theme.css:39） */
  readonly cursor: string

  /*
   * ── 第二轮对表补齐的 alias 档 ──────────────────────────────────────────────
   * 旧版 `theme.css:118-169`（浅色）/ `theme.css:171-222`（暗色）里每一条 alias 现在都在
   * 这里有一行；谁缺了能一眼看出来。下面八条旧的键也一并按真源行号修正了出处。
   */
  /** 主按钮 hover 底：`--dsw-alias-button-primary-hover`（浅色 `theme.css:139` → blue-450 / 暗色 `theme.css:192` → blue-500） */
  readonly primaryHover: string
  /** 高对比按钮底：`--dsw-alias-button-contrast-fill`（浅色 `theme.css:133` → bluish-700 / 暗色 `theme.css:186` → bluish-50） */
  readonly contrastFill: string
  /** 浮起按钮底：`--dsw-alias-button-elevated-fill`（浅色 `theme.css:134` → bluish-00 / 暗色 `theme.css:187` → bluish-750） */
  readonly elevatedFill: string
  /** ghost 按钮选中描边：`--dsw-alias-button-ghost-active-border`（浅色 `theme.css:135` → blue-300 / 暗色 `theme.css:188` → blue-600） */
  readonly ghostActiveBorder: string
  /** ghost 按钮选中 hover 底：`--dsw-alias-button-ghost-active-hover`（浅色 `theme.css:137` → blue-100 / 暗色 `theme.css:190` → blue-800） */
  readonly ghostActiveHover: string
  /** 危险操作 hover 底：`--dsw-alias-interactive-bg-hover-danger`（浅色 `theme.css:141` rgba(236,19,19,.05) / 暗色 `theme.css:194` rgba(242,90,90,.15)） */
  readonly hoverDanger: string
  /** 强调项 hover 底（比 `interactiveHover` 重一档）：`--dsw-alias-interactive-bg-hover-accent`（浅色 `theme.css:143` rgba(38,49,72,.14) / 暗色 `theme.css:196` rgba(255,255,255,.24)） */
  readonly hoverAccent: string
  /** 反色描边：`--dsw-alias-border-inverted`（浅色 `theme.css:123` 全透明 / 暗色 `theme.css:176` rgba(255,255,255,.06)） */
  readonly borderInverted: string
  /** 暗色专用细描边：`--dsw-alias-border-l2-darkmode-thin`（浅色 `theme.css:127` rgba(0,0,0,.1) / 暗色 `theme.css:180` rgba(255,255,255,.06)） */
  readonly borderThin: string
  /** 更弱的文字（比 `labelCaption` 再淡，用于禁用态）：`--dsw-alias-label-dimmed`（浅色 `theme.css:145` → bluish-200 / 暗色 `theme.css:198` → bluish-750） */
  readonly labelDimmed: string
  /** 反色面上的文字：`--dsw-alias-label-primary-inverted`（浅色 `theme.css:147` → bluish-00 / 暗色 `theme.css:200` → bluish-800） */
  readonly labelPrimaryInverted: string
  /** 次级错误色（错误描边 / 图标）：`--dsw-alias-state-error-secondary`（浅色 `theme.css:158` → red-400 / 暗色 `theme.css:211` → red-400） */
  readonly errorSecondary: string
  /** 登录页输入底：`--dsw-specific-login-input`（浅色 `theme.css:162` → bluish-50 / 暗色 `theme.css:215` → bluish-900） */
  readonly loginInput: string
  /** 选择器（Select 触发器）底：`--dsw-specific-selector`（浅色 `theme.css:165` → bluish-75 / 暗色 `theme.css:218` → bluish-750） */
  readonly selectorFill: string
  /** Tooltip 底：`--dsw-alias-tooltip-bg`（浅色 `theme.css:164` → bluish-850 / 暗色 `theme.css:217` → bluish-750） */
  readonly tooltipBg: string
  /** 侧栏选中项的强调底：`--dsw-specific-sidebar-nav-item-active-accent`（浅色 `theme.css:167` → blue-100 / 暗色 `theme.css:220` → bluish-800） */
  readonly sidebarNavActiveAccent: string
  /** 侧栏导航项 hover 底：`--dsw-specific-sidebar-nav-item-hover`（浅色 `theme.css:168` → bluish-75 / 暗色 `theme.css:221` → bluish-850） */
  readonly sidebarNavItemHover: string
  /** Markdown 占位（空段落 / 输入提示）：`--dsw-alias-markdown-placeholder`（浅色 `theme.css:155` → bluish-60 / 暗色 `theme.css:208` → bluish-850） */
  readonly markdownPlaceholder: string
}

export interface SpaceTokens {
  readonly xxs: number
  readonly xs: number
  /** 5：旧的「比 xs 再细一点」半档（Issue #14 实测 6 处） */
  readonly tiny: number
  /** 6：旧的「xs 与 sm 之间」半档（Issue #14 实测 39 处，是 4px 网格外最高频的一档） */
  readonly half: number
  readonly sm: number
  /** 10：旧版最常用的 gap 档（`UserMessage.module.css:21/58/66` `gap: 10px`、
   *  `ChatInput.module.css` `.attachments` `gap: 10px`） */
  readonly gap: number
  readonly md: number
  /** 14：选择器水平内边距（`Select.module.css:12` `padding: 0 42px 0 14px`、
   *  `Select.module.css:9` 同族）与 Modal 默认行高间距档 */
  readonly tight: number
  readonly lg: number
  /** 18：Toast 水平内边距（`Toast.module.css:11` `padding: 12px 18px`） */
  readonly snug: number
  /** 20：欢迎页模式切换底部间距（`Welcome.module.css:45` `margin-bottom: 20px`） */
  readonly roomy: number
  /** 22：弹窗内边距（`Modal.module.css:48` `padding: 22px 24px`） */
  readonly wide: number
  readonly xl: number
  readonly xxl: number
}

export interface RadiusTokens {
  readonly sm: number
  /** 8：菜单项 / 列表项（`Menu.module.css:24` `border-radius: 8px`） */
  readonly item: number
  readonly md: number
  /** 12：菜单面板（`Menu.module.css:11`）、Toast（`Toast.module.css:12`）、
   *  下拉面板（`Select.module.css:84`） */
  readonly panel: number
  readonly lg: number
  /** 18：输入条内胶囊按钮（`ChatInput.module.css:271`）、选择器触发器
   *  （`Select.module.css:12` `border-radius: 18px`） */
  readonly capsule: number
  /** 输入卡 / 弹窗圆角：旧版 `border-radius: 24px`（`ChatInput.module.css:11`、`Modal.module.css:49`） */
  readonly card: number
  /** 消息气泡圆角：旧版 `UserMessage.module.css` 的 `border-radius: 22px` */
  readonly bubble: number
  /** 胶囊（按钮 / 输入框），与 Web 的 border-radius: 4096px 同形 */
  readonly pill: number
}

export interface TypeToken {
  readonly fontSize: number
  readonly lineHeight: number
  /** 补 '700'：旧版标题档（`reading.css:26` `--ds-reading-weight-heading: 700`）需要它 */
  readonly fontWeight: '400' | '500' | '600' | '700'
}

export interface TypographyTokens {
  readonly caption: TypeToken
  /** 正文：16px/28px（`reading.css:22-23` `--ds-reading-size-body: 16px` / `--ds-reading-line-body: 28px`） */
  readonly body: TypeToken
  /** 正文加粗：16px/28px、字重 600（`reading.css:22-23` + `reading.css:25` `--ds-reading-weight-strong: 600`） */
  readonly bodyStrong: TypeToken
  /**
   * 标题：17px/24px/500。旧版两处同观感写法：
   * `Settings.module.css:786-788`（17px/24px/500，设置面板主按钮）、
   * `Modal.module.css:110-112`（16px/24px/500，弹窗标题）。
   */
  readonly title: TypeToken
  /** 胶囊开关 / 分段切换的文字：旧版 13px/20px（`theme.css:268` `--dsw-font-xs-13: 13px/20px`） */
  readonly chip: TypeToken
  /** 胶囊文字加粗档：13px/20px/500（同 `theme.css:272` `--dsw-font-xs-13`，旧版组件用 `font-weight: 500` 叠加） */
  readonly chipStrong: TypeToken
  /**
   * 欢迎页问候语：24px/32px/600（`Welcome.module.css:31-33`）。
   * 窄屏（≤439px）另有一档 20px/28px/500，见 `greetingCompact`。
   */
  readonly greeting: TypeToken
  /** 问候语窄屏档：20px/28px/500（`Welcome.module.css:130-134` `@media (max-width: 439px)` 内的 `.greeting` 覆盖） */
  readonly greetingCompact: TypeToken
  /** 等宽：13px/22px（`theme.css:264` `--dsw-font-markdown-code-block: 13px/22px`） */
  readonly mono: TypeToken
  /**
   * ── 消息区字号阶梯 ──────────────────────────────────────────
   * 旧版四档标题由 `theme.css:236-246` 的 `--dsw-font-markdown-h1..h4` 组合
   * `reading.css:35-42` 的 size/line 与 `reading.css:26`（weight-heading=700）/
   * `reading.css:25`（weight-strong=600）得来，这里逐档拆成 TypeToken。
   */
  /** h1：24px/34px/700（`reading.css:35-36` + `reading.css:26`） */
  readonly h1: TypeToken
  /** h2：22px/32px/700（`reading.css:37-38` + `reading.css:26`） */
  readonly h2: TypeToken
  /** h3：20px/30px/700（`reading.css:39-40` + `reading.css:26`） */
  readonly h3: TypeToken
  /** h4：16px/28px/600（`reading.css:41-42` + `reading.css:25` weight-strong） */
  readonly h4: TypeToken
  /** 常规 UI 文字：14px/22px（`theme.css:15` `--ds-font-size-m: 14px`，行高取 `theme.css:270` 的 14px/22px 组合） */
  readonly ui: TypeToken
  /** UI 文字加粗：14px/22px/500（`theme.css:270` `--dsw-font-s-strong-14: 500 14px/22px`） */
  readonly uiStrong: TypeToken
  /** 表格正文：15px/25px（`reading.css:32-33` `--ds-reading-size-table` / `--ds-reading-line-table`） */
  readonly table: TypeToken
  /** 表格表头：15px/25px/500（`reading.css:27` `--ds-reading-weight-table-head: 500`） */
  readonly tableHead: TypeToken
  /**
   * 用户气泡：16px 字号 / 24px 行高 / 400（`reading.css:45` `--ds-reading-line-bubble: 24px`）。
   * 注意别和 `body` 混用：正文行高是 28px，气泡比正文紧一点。
   */
  readonly bubble: TypeToken
  /** 极小字（附件缺失提示等）：12px/18px，与 `caption` 同值但语义独立，避免「caption 改了两处一起动」 */
  readonly micro: TypeToken
  /**
   * 次级正文（思考正文等「比正文小一档」的面）：14px/24px/400。
   * 旧版是 `--dsw-font-markdown-small`（`theme.css:260-261`）组合
   * `reading.css:29-30`（secondary 14px / 24px）+ `reading.css:24`（weight-body 400）。
   */
  readonly small: TypeToken
  /** 次级正文加粗：14px/24px/600（`theme.css:263-264` `--dsw-font-markdown-small-strong` → weight-strong） */
  readonly smallStrong: TypeToken
  /**
   * 行内等宽：14px/22px/400（`theme.css:266` `--dsw-font-markdown-code: 14px/22px`）。
   * 和 `mono`（13px/22px，代码块）分开：旧版行内与代码块是两个令牌，字差不该被抹平。
   */
  readonly monoInline: TypeToken
  /** RN 的字体族按平台分开声明；不给就回落系统字体（不许在组件里写平台判断） */
  readonly fontFamily: {
    /** 等宽：`--ds-font-family-code` 栈（`theme.css:19-22`，首个可用族 Menlo）。
     *  `web` 是**完整 CSS 栈**（直接来自 `design-tokens` 的 `typography.codeFontFamily`）：
     *  R-N-Web 会把 `fontFamily` 原样写进 CSS，所以 Web 上不该只给一个族名。 */
    readonly mono: { readonly ios: string; readonly android: string; readonly web: string }
    /** 正文字体：`--dsw-font-family` 系统栈（`theme.css:2-4` system-ui 起） */
    readonly sans: { readonly ios: string; readonly android: string; readonly web: string }
  }
}

/** 控件高度阶梯：`--ds-control-height-*`（theme.css:9-13） */
export interface ControlHeightTokens {
  /** 44（theme.css:9 `--ds-control-height-xl`） */
  readonly xl: number
  /** 40（theme.css:10 `--ds-control-height-l`） */
  readonly l: number
  /** 36（theme.css:11 `--ds-control-height-m`） */
  readonly m: number
  /** 32（theme.css:12 `--ds-control-height-s`） */
  readonly s: number
  /** 28（theme.css:13 `--ds-control-height-xs`） */
  readonly xs: number
}

export interface ControlTokens {
  /** 触控目标最小高度：iOS HIG 44 / Android 48，取 44 为下界，组件不许更小 */
  readonly minTouchTarget: number
  /**
   * 输入框最小高度 60 = 行高 24 × 2 + 上内边距 12。
   * 出处 `ChatInput.module.css:2-3`（`--line-height: 24px` / `--input-padding-top: 12px`）
   * → `ChatInput.module.css:176` `min-height: calc(var(--line-height) * 2 + var(--input-padding-top))`。
   */
  readonly inputMinHeight: number
  readonly hitSlop: number
  readonly hairlineFallback: number
  /** 控件高度阶梯（theme.css:9-13） */
  readonly height: ControlHeightTokens
}

/**
 * 单层阴影。RN 不能像 CSS 那样一条 `box-shadow` 写多个图层，只能表达一层：
 * 每处都取 CSS 里**最外层（位移/模糊最大）的那一层**当主阴影，原始三重值写在注释里备查。
 * 换算：`shadowRadius ≈ CSS 模糊半径 / 2`，`shadowOpacity` 直接取该层 alpha，
 * `shadowOffset` 取该层的 x/y 偏移。Android 只认 `elevation`，是按偏移量级给的粗略对应值。
 */
export interface ShadowToken {
  readonly shadowColor: string
  readonly shadowOffset: { readonly width: number; readonly height: number }
  readonly shadowOpacity: number
  readonly shadowRadius: number
  readonly elevation: number
}

export interface ShadowTokens {
  /** 首页输入卡（`ChatInput.module.css:34-40` `.home`） */
  readonly inputHome: ShadowToken
  /** 会话内输入卡（`ChatInput.module.css:25-32` `.session`） */
  readonly inputSession: ShadowToken
  /** 弹层：菜单 / 下拉 / 弹窗（`theme.css:224-226` `--dsw-shadow-lv3`） */
  readonly popover: ShadowToken
  /** 液态玻璃悬浮大胶囊漫反射阴影（深浅模式均保持悬浮空间感） */
  readonly glassCapsule: ShadowToken
  /** 液态玻璃水滴透镜 / 悬浮球紧凑阴影 */
  readonly glassLens: ShadowToken
  /** 无阴影：暗色输入卡 `box-shadow: none`（`ChatInput.module.css:29-31`） */
  readonly none: ShadowToken
}

export interface SpringConfig {
  readonly mass: number
  readonly stiffness: number
  readonly damping: number
}

export type GlassVariant = 'capsule' | 'control' | 'popup' | 'dialog' | 'toast'
export type GlassMaterial = 'clear' | 'regular' | 'tinted'

export interface GlassLensOptics {
  /** 实时高斯模糊半径（dp，低半径可保留边缘折射细节） */
  readonly blurDp: number
  /** 透镜边缘折射厚度带宽度（dp） */
  readonly bevelDp: number
  /** 边缘最大向内折叠折射位移（dp） */
  readonly refractionDp: number
  /** RGB 三通道微色散系数（0 ~ 0.25） */
  readonly dispersion: number
  /** 背景色彩饱和度提亮倍率（抵消模糊发灰，1.65 ~ 1.85） */
  readonly saturation: number
  /** 双对角菲涅尔镜面亮环强度 */
  readonly rimIntensity: number
}

export interface GlassSurfacePalette {
  /** Tier 1（无实时模糊时）半透明光学冰霜底色 */
  readonly tier1Bg: string
  /** Tier 1 抽屉/弹窗大面板冰霜底色 */
  readonly tier1SheetBg: string
  /** Tier 1 Toast 深色磨砂底色 */
  readonly tier1ToastBg: string
  /** Clear 高透水晶透镜叠层色（顶栏悬浮岛、水滴滑块、回底球） */
  readonly clearTint: string
  /** Regular 常规浮层玻璃叠层色（输入主舱、设置浮层、抽屉） */
  readonly tier2Tint: string
  /** Tinted 着色宝石蓝玻璃胶囊底色（选中态深度思考 / 智能搜索） */
  readonly tintedChipTint: string
  /** Tinted 主行动宝石蓝玻璃球底色（发送 / 停止球） */
  readonly tintedOrbTint: string
  /** Tier 2 Toast 实时模糊叠层底色 */
  readonly tier2ToastTint: string
  /** 左上迎光侧镜面渐变起始色 */
  readonly specularTop: string
  /** 右下背光内反射渐变结束色 */
  readonly specularBottom: string
  /** 玻璃基础柔边色 */
  readonly border: string
  /** 左上迎光 45° 锐利镜面亮边色 */
  readonly borderTopHighlight: string
  /** 右下内反射 45° 次级亮边色 */
  readonly borderBottomHighlight: string
  /** 侧向过渡柔边色 */
  readonly borderSideMuted: string
  /** 宝石蓝着色玻璃专属高光边色 */
  readonly tintedBorderHighlight: string
  /** 凹陷轨道底色（用于分段控制器外槽与内嵌搜索槽） */
  readonly recessedTrackBg: string
  /** 首页默认极简弥散光晕主色 */
  readonly ambientOrbPrimary: string
  /** 首页默认极简弥散光晕辅色 */
  readonly ambientOrbSecondary: string
}

export interface GlassTokens {
  /** 独立相邻玻璃控件防粘连最小间距 8px（Liquid Glass 规范 >= 8px） */
  readonly minControlGap: number
  /** 各浮层/容器对应 Liquid Glass 圆角阶梯 */
  readonly radius: {
    readonly toast: number
    readonly popup: number
    readonly popover: number
    readonly card: number
    readonly dialog: number
    readonly pill: number
  }
  /** Tier 2 expo-blur 兜底强度档位（压低模糊强度以避免洗灰） */
  readonly blurIntensity: {
    readonly control: number
    readonly capsule: number
    readonly popup: number
    readonly toast: number
  }
  /** Tier 3 / 原生 RenderNode 光学透镜物理参数 */
  readonly optics: {
    readonly clear: GlassLensOptics
    readonly regular: GlassLensOptics
    readonly tinted: GlassLensOptics
  }
  readonly surface: GlassSurfacePalette
}

export interface MotionTokens {
  /** Liquid Glass 按压弹簧（omega: 16, zeta: 0.6, mass: 1 等效） */
  readonly springPress: SpringConfig
  /** Liquid Glass 滑动透镜弹簧（omega: 14, zeta: 0.75, mass: 1 等效） */
  readonly springSlide: SpringConfig
  /** Liquid Glass 水滴膨胀与融合高响应弹簧 */
  readonly springLiquid: SpringConfig
  /** Liquid Glass Toast 入场弹簧（mass: 1, stiffness: 256, damping: 19.2） */
  readonly springToast: SpringConfig
  /** 普通扁平按钮按压微缩倍率 0.97 */
  readonly pressScale: number
  /** 液态玻璃控件按压凝胶鼓起倍率 1.05（对标原站 Press Swell） */
  readonly pressSwellScale: number
  /** Dialog 入场初始缩放 0.92 / 退场目标缩放 0.97 / 退场时长 150ms */
  readonly dialogEnterScale: number
  readonly dialogExitScale: number
  readonly dialogExitMs: number
  /** Toast 入场初始缩放 0.8 / 退场目标缩放 1.03 / 退场时长 150ms */
  readonly toastEnterScale: number
  readonly toastExitScale: number
  readonly toastExitMs: number
  /** 按压反馈 110ms（`motion.css:27` `--motion-duration-press`）；与 `pressMs` 同值，保留旧名给既有消费点 */
  readonly pressDurationMs: number
  /** 按压反馈 110ms（`motion.css:27` `--motion-duration-press`） */
  readonly pressMs: number
  /** 淡入淡出 180ms（`motion.css:28` `--motion-duration-fade`） */
  readonly fadeMs: number
  /** 抽屉 / 弹窗进出场 240ms（`motion.css:30` `--motion-duration-drawer`；`:31-32` base/slow 同为 240ms） */
  readonly drawerMs: number
  /** 通用过渡 200ms（`theme.css:24` `--ds-transition-duration: 0.2s`） */
  readonly transitionMs: number
  /** 慢速过渡 300ms（`theme.css:25` `--ds-transition-duration-slow: 0.3s`） */
  readonly transitionSlowMs: number
  /** 标准缓动（`theme.css:17` `--ds-ease-in-out: cubic-bezier(0.4, 0, 0.2, 1)`） */
  readonly easeStandard: string
  /** iOS 风格缓动（`motion.css:15` `--motion-ease-ios`） */
  readonly easeIos: string
  /** 抽屉 / 弹窗专用缓动（`motion.css:26` `--motion-ease-drawer`） */
  readonly easeDrawer: string
  /** 流式光标呼吸周期：**RN 侧新增，旧版无对应令牌**（旧版是 CSS animation，没有时长令牌） */
  readonly cursorPulseMs: number
  /** Toast 自动消失时长：**RN 侧新增，旧版无对应令牌**（由 ViewModel 计时，组件只读这个值） */
  readonly toastVisibleMs: number
  /**
   * 系统「减弱动态效果」时的过渡时长 1ms（≈旧版 0.01ms）。
   * 对应旧版 `motion.css:50-62` `@media (prefers-reduced-motion: reduce)` 把
   * `--motion-duration-press/fade/drawer/base/slow` 全降到 `0.01ms` 并停掉
   * `html.ds-theme-fade #root` 的动画。RN 用 `AccessibilityInfo.isReduceMotionEnabled()`
   * 拿到开关后，把时长换成这个值即可（取 1 而不是 0：0 会让部分 RN 动画直接不触发完成回调）。
   */
  readonly reducedMs: number
  /** 通用动效基线 240ms（`motion.css:31` `--motion-duration-base`） */
  readonly baseMs: number
  /** 慢速动效 240ms（`motion.css:32` `--motion-duration-slow`；旧版与 base 同为 240ms，不是笔误） */
  readonly slowMs: number
  /**
   * 主题切换时整壳淡入的**起始**不透明度 0.82（`motion.css:36-38` 给 `#root` 挂
   * `ds-motion-fade-in`，`:40-48` 的 `@keyframes` 是 `from { opacity: 0.82 }` → `to { opacity: 1 }`）。
   */
  readonly themeFadeFromOpacity: number
  /**
   * 标准缓动的四个控制点：给 RN `Easing.bezier(a, b, c, d)` 用（`theme.css:17` `--ds-ease-in-out`）。
   * 为什么同时留字符串：字符串给人看 / 给测试对表，控制点给运行期算插值，两者同源不会漂。
   */
  readonly easeStandardBezier: readonly [number, number, number, number]
  /** iOS 曲线控制点（`motion.css:15` `--motion-ease-ios`） */
  readonly easeIosBezier: readonly [number, number, number, number]
  /** 抽屉 / 弹窗曲线控制点（`motion.css:26` `--motion-ease-drawer`） */
  readonly easeDrawerBezier: readonly [number, number, number, number]
}

/**
 * 旧版调色板原始梯级（`--dsw-static-*`）：**不做语义命名，按 CSS 里的梯级名一一对应**。
 *
 * 为什么要有这一层：旧版组件 CSS 里有大量 `var(--dsw-static-blue-200)` 这种**直接引调色板**
 * 的写法（不是 alias），要逐个复刻就绕不开"那个梯级的原值"。没有这层，组件只能写字面 hex
 * （违反"颜色一律来自 tokens"），或者把同一档蓝散成七八个语义名。
 * 用法：优先用上面的语义 alias（`color.*`）；alias 里确实没有的（组件直接引 palette 的），
 * 才落这一层，并在组件注释里写清是旧版哪一行引的哪个梯级。
 *
 * 唯一需要按方案取值的梯级是 bluish-60：浅色 `theme.css:58` 是 rgb(245,246,247)，
 * 暗色 `theme.css:103` 被覆写成 rgb(249,250,251)（= 浅色的 bluish-50）。其余梯级两套完全同值。
 */
export interface PaletteTokens {
  /** amber-100 rgb(254,245,231)（`theme.css:29`） */
  readonly amber100: string
  /** amber-400 rgb(247,173,49)（`theme.css:30`） */
  readonly amber400: string
  /** amber-500 rgb(245,158,11)（`theme.css:31`） */
  readonly amber500: string
  /** amber-600 rgb(221,134,41)（`theme.css:32`） */
  readonly amber600: string
  /** amber-900 rgb(39,36,31)（`theme.css:33`） */
  readonly amber900: string
  /** blue-50 rgb(237,243,254)（`theme.css:40`） */
  readonly blue50: string
  /** blue-100 rgb(228,237,253)（`theme.css:34`） */
  readonly blue100: string
  /** blue-200 rgb(211,226,255)（`theme.css:35`） */
  readonly blue200: string
  /** blue-300 rgb(183,200,254)（`theme.css:36`） */
  readonly blue300: string
  /** blue-400 rgb(103,158,254)（`theme.css:37`） */
  readonly blue400: string
  /** blue-450 rgb(86,134,254)（`theme.css:38`） */
  readonly blue450: string
  /** blue-500 rgb(57,100,254)（`theme.css:39`）—— 品牌主色 */
  readonly blue500: string
  /** blue-600 rgb(72,104,178)（`theme.css:41`） */
  readonly blue600: string
  /** blue-800 rgb(52,65,91)（`theme.css:42`） */
  readonly blue800: string
  /** blue-900 rgb(40,49,66)（`theme.css:43`） */
  readonly blue900: string
  /** green-100 rgb(230,250,237)（`theme.css:44`） */
  readonly green100: string
  /** green-400 rgb(78,209,126)（`theme.css:45`） */
  readonly green400: string
  /** green-500 rgb(34,197,94)（`theme.css:46`） */
  readonly green500: string
  /** green-900 rgb(35,60,44)（`theme.css:47`） */
  readonly green900: string
  /** neutral-100 rgb(245,245,245)（`theme.css:66`） */
  readonly neutral100: string
  /** neutral-300 rgb(212,212,212)（`theme.css:67`） */
  readonly neutral300: string
  /** neutral-550 rgb(101,103,107)（`theme.css:68`） */
  readonly neutral550: string
  /** neutral-850 rgb(33,33,35)（`theme.css:48`） */
  readonly neutral850: string
  /** bluish-00 rgb(255,255,255)（`theme.css:49`） */
  readonly bluish00: string
  /** bluish-50 rgb(249,250,251)（`theme.css:56`） */
  readonly bluish50: string
  /** bluish-60：浅色 rgb(245,246,247)（`theme.css:58`）/ 暗色 rgb(249,250,251)（`theme.css:103`） */
  readonly bluish60: string
  /** bluish-75 rgb(241,243,245)（`theme.css:61`） */
  readonly bluish75: string
  /** bluish-100 rgb(235,238,242)（`theme.css:51`） */
  readonly bluish100: string
  /** bluish-150 rgb(233,236,242)（`theme.css:52`） */
  readonly bluish150: string
  /** bluish-200 rgb(225,229,238)（`theme.css:53`） */
  readonly bluish200: string
  /** bluish-300 rgb(207,211,214)（`theme.css:54`） */
  readonly bluish300: string
  /** bluish-400 rgb(173,178,184)（`theme.css:55`） */
  readonly bluish400: string
  /** bluish-600 rgb(129,133,140)（`theme.css:57`） */
  readonly bluish600: string
  /** bluish-700 rgb(97,102,107)（`theme.css:59`） */
  readonly bluish700: string
  /** bluish-750 rgb(67,69,74)（`theme.css:60`） */
  readonly bluish750: string
  /** bluish-800 rgb(53,54,56)（`theme.css:62`） */
  readonly bluish800: string
  /** bluish-850 rgb(44,44,46)（`theme.css:63`） */
  readonly bluish850: string
  /** bluish-900 rgb(27,27,28)（`theme.css:64`） */
  readonly bluish900: string
  /** bluish-950 rgb(21,21,23)（`theme.css:65`） */
  readonly bluish950: string
  /** bluish-1000 rgb(15,17,21)（`theme.css:50`） */
  readonly bluish1000: string
  /** red-400 rgb(242,90,90)（`theme.css:69`） */
  readonly red400: string
  /** red-600 rgb(236,19,19)（`theme.css:70`） */
  readonly red600: string
  /** 纯黑 rgba(0,0,0)（`theme.css` 无对应梯级）：只给 `shadowColor` 用，不是任何一档底色 */
  readonly black: string
}

/** 消息区阅读设置：字号六档（`reading.css:52-158`） */
export type ReadingSizeName = 'xsmall' | 'small' | 'standard' | 'large' | 'xlarge' | 'xxlarge'
/** 消息区阅读设置：字重三档（`reading.css:161-182`） */
export type ReadingWeightName = 'regular' | 'medium' | 'bold'
/** 消息区阅读设置：行高三档，是**倍率**不是 px（`reading.css:185-195`） */
export type ReadingLineName = 'compact' | 'standard' | 'relaxed'

/**
 * 一档字号里全部 size/line 对。旧版每档都成对声明（`--ds-reading-size-*` + `--ds-reading-line-*`），
 * 所以这里也成对存，不给"只改字号忘了行高"留缝。
 * 行高是**该档自带**的行高，除正文/次级正文外**不乘**行高倍率（`reading.css:197-208` 的消费点
 * 只有 `main .ds-markdown` 与 `main .ds-think-content .ds-markdown` 两处）。
 */
export interface ReadingSizeTokens {
  /** 正文 `--ds-reading-size-body` */
  readonly body: number
  /** 正文行高 `--ds-reading-line-body`（会被行高倍率乘） */
  readonly bodyLine: number
  /** 次级正文 `--ds-reading-size-secondary` */
  readonly secondary: number
  /** 次级行高 `--ds-reading-line-secondary`（会被行高倍率乘） */
  readonly secondaryLine: number
  /** 表格 `--ds-reading-size-table` */
  readonly table: number
  /** 表格行高 `--ds-reading-line-table`（不乘倍率） */
  readonly tableLine: number
  readonly h1: number
  readonly h1Line: number
  readonly h2: number
  readonly h2Line: number
  readonly h3: number
  readonly h3Line: number
  readonly h4: number
  readonly h4Line: number
  /** 用户气泡行高 `--ds-reading-line-bubble`（气泡字号跟正文走，行高单独一档，不乘倍率） */
  readonly bubbleLine: number
}

/** 一档字重：旧版四类文字的 weight 各自取值（`reading.css:161-182`） */
export interface ReadingWeightTokens {
  /** `--ds-reading-weight-body`（regular 400 / medium 500 / bold 600） */
  readonly body: TypeToken['fontWeight']
  /** `--ds-reading-weight-strong`（句中 `<strong>`、h4：600 / 600 / 700） */
  readonly strong: TypeToken['fontWeight']
  /** `--ds-reading-weight-heading`（h1-h3：三档都是 700） */
  readonly heading: TypeToken['fontWeight']
  /** `--ds-reading-weight-table-head`（表头：500 / 500 / 600） */
  readonly tableHead: TypeToken['fontWeight']
}

/** 阅读设置全集：设置页要能列出全部档位，消费方要能按选中档组合出 TypeToken */
export interface ReadingTokens {
  /** 六档字号（`reading.css:52-158`） */
  readonly sizes: Readonly<Record<ReadingSizeName, ReadingSizeTokens>>
  /** 三档字重（`reading.css:161-182`） */
  readonly weights: Readonly<Record<ReadingWeightName, ReadingWeightTokens>>
  /** 三档行高**倍率**（`reading.css:185-195`：0.85 / 1 / 1.2） */
  readonly lines: Readonly<Record<ReadingLineName, number>>
  /** 旧版无设置时的落点：`size=standard / weight=regular / line=standard`（`reading.css:20-49`） */
  readonly defaults: ReadingSelection
}

/** 一次阅读设置的选择 */
export interface ReadingSelection {
  readonly size: ReadingSizeName
  readonly weight: ReadingWeightName
  readonly line: ReadingLineName
}

/**
 * 按一次阅读设置组合出来的完整字号表：消费方拿到就是可以直接铺进 StyleSheet 的 TypeToken，
 * 不需要自己做 `line × scale` 的乘法（那一步是旧版 CSS 的 `calc()`，在 RN 只能算好再给）。
 */
export interface ReadingTypeSet {
  readonly body: TypeToken
  readonly bodyStrong: TypeToken
  readonly small: TypeToken
  readonly smallStrong: TypeToken
  readonly table: TypeToken
  readonly tableHead: TypeToken
  readonly h1: TypeToken
  readonly h2: TypeToken
  readonly h3: TypeToken
  readonly h4: TypeToken
  /** 用户气泡：字号跟正文，行高取该档 `--ds-reading-line-bubble`（`reading.css:45`） */
  readonly bubble: TypeToken
  /** 行内代码：14px/22px，**不跟阅读设置缩放**（`theme.css:266`） */
  readonly inlineCode: TypeToken
  /** 代码块：13px/22px，**不跟阅读设置缩放**（`theme.css:268`） */
  readonly codeBlock: TypeToken
}

export interface Tokens {
  readonly scheme: ColorScheme
  readonly uiTheme: UiTheme
  readonly color: ColorTokens
  /** 原始调色板梯级（旧版 `--dsw-static-*`），只在 alias 里没有对应语义时才用 */
  readonly palette: PaletteTokens
  readonly space: SpaceTokens
  /** 消息列版式（`--message-list-padding-horizontal` 44/36），跨模块唯一真源 */
  readonly layout: LayoutTokens
  readonly radius: RadiusTokens
  readonly type: TypographyTokens
  /** 消息区阅读设置全档（`reading.css`），默认档 = `type` 里那套静态值 */
  readonly reading: ReadingTokens
  readonly control: ControlTokens
  readonly shadow: ShadowTokens
  readonly motion: MotionTokens
  readonly glass: GlassTokens
}

/**
 * 消息列的版式常量（不是间距阶梯里的一档，故单独成组）。
 *
 * 对应旧版 `src/app/global.css:1-4` 的 `:root`：
 *   `--message-list-max-width: 840px;` / `--message-list-padding-horizontal: 44px;`
 * 与窄屏覆盖 `global.css:7-12`（`@media (max-width: 1023px)`）：
 *   `--message-list-max-width: 712px;` / `--message-list-padding-horizontal: 36px;`
 *
 * **这是消息列左右行内 padding 的唯一真源**：`ChatBubble` 的
 * `max-width: calc(100% - 88px)` 换算要用它（列内容宽 = 屏宽 − 2 × 该值），
 * `ChatWorkbench` 渲染每条消息时给的行内边距也读它。任何一侧再写死 16 / 44 / 36
 * 都会造出第二个真源（L1 的 56px 偏差就是这么来的）。
 */
export interface LayoutTokens {
  /** 宽屏消息列左右 padding 44（`src/app/global.css:3`） */
  readonly messageListPaddingHorizontal: number
  /** 窄屏消息列左右 padding 36（`src/app/global.css:9`，断点 `:7` `max-width: 1023px`） */
  readonly messageListPaddingHorizontalNarrow: number
  /** 上面那条窄屏断点（含边界：旧版是 `max-width: 1023px`，即 ≤ 1023 生效） */
  readonly messageListNarrowMaxWidth: number
}

const layout: LayoutTokens = Object.freeze({
  messageListPaddingHorizontal: presentation.wideMessageGutter,
  messageListPaddingHorizontalNarrow: presentation.compactMessageGutter,
  messageListNarrowMaxWidth: 1023,
})

/**
 * 间距阶梯：原 2/4/8/12/16/24/32 保留（键名不动，已有多处消费），
 * 另补旧版组件实际用到的 10 / 14 / 18 / 20 / 22 五档。
 *
 * `tiny: 5` / `half: 6` 是 Issue #14 按实测频次补的两档：这两个值在 ui-native + presentation
 * 里分别出现 6 次和 39 次（4 像素网格之外的半档），不收进阶梯的话「改一处」就永远覆盖不到
 * 那 45 个点。命名不用数字而用语义（比 `xs` 再细的半档 / 五像素档），是为了让 `space.half`
 * 在代码里读起来仍然是「一个间距」而不是「某个魔法数」。
 */
const space: SpaceTokens = Object.freeze({
  xxs: lightTokens.spacing.xxs,
  xs: lightTokens.spacing.xs,
  tiny: 5,
  half: 6,
  sm: lightTokens.spacing.s,
  gap: 10,
  md: lightTokens.spacing.m,
  tight: 14,
  lg: lightTokens.spacing.l,
  snug: 18,
  roomy: lightTokens.spacing.xl,
  wide: 22,
  xl: lightTokens.spacing.xxl,
  xxl: lightTokens.spacing.xxxl,
})

/** 圆角：原 6/10/16/24/22/4096 保留，补旧版实际用到的 8 / 12 / 18 */
const radius: RadiusTokens = Object.freeze({
  sm: 6,
  item: 8,
  md: 10,
  panel: presentation.fieldRadius,
  lg: 16,
  capsule: 18,
  card: presentation.sheetRadius,
  bubble: 22,
  pill: 4096,
})

const type: TypographyTokens = Object.freeze({
  caption: Object.freeze({ fontSize: 13, lineHeight: 20, fontWeight: '400' as const }),
  // 正文 16px/28px：reading.css:22-23（--ds-reading-size-body / --ds-reading-line-body）。
  // 行高原来是 26（≈1.6），是 RN 侧自己估的；旧版真源是 28。
  body: Object.freeze({ ...lightTokens.typography.body, fontWeight: '400' as const }),
  // 加粗正文：同 16px/28px，字重 600（reading.css:25 --ds-reading-weight-strong）。
  bodyStrong: Object.freeze({ fontSize: 16, lineHeight: 28, fontWeight: '600' as const }),
  // 17px/24px/**500**：Settings.module.css:786-788（设置面板）、Modal.module.css:110-112（弹窗标题）。
  title: Object.freeze({ fontSize: 18, lineHeight: 26, fontWeight: '600' as const }),
  // 13px/20px：theme.css:272 --dsw-font-xs-13。**字重 400**：该令牌只声明 size/line，
  // 没有声明 weight（旧版组件需要加粗时才自己叠 500，走下面的 chipStrong）。
  chip: Object.freeze({ fontSize: 13, lineHeight: 20, fontWeight: '400' as const }),
  // 13px/20px/500：同 theme.css:272，旧版组件显式叠 font-weight 的那档。
  chipStrong: Object.freeze({ fontSize: 13, lineHeight: 20, fontWeight: '500' as const }),
  // 24px/32px/600：Welcome.module.css:31-33。
  greeting: Object.freeze({ fontSize: 24, lineHeight: 32, fontWeight: '600' as const }),
  // 20px/28px/500：Welcome.module.css:130-134（@media max-width:439px 的 .greeting 覆盖）。
  greetingCompact: Object.freeze({ fontSize: 20, lineHeight: 28, fontWeight: '500' as const }),
  // 13px/22px：theme.css:264 --dsw-font-markdown-code-block。
  mono: Object.freeze({ fontSize: 13, lineHeight: 22, fontWeight: '400' as const }),
  // ── 消息区字号阶梯（旧版 theme.css:236-266 组合 reading.css:29-42 / :45） ──
  // 24px/34px/700：reading.css:35-36 + reading.css:26 --ds-reading-weight-heading。
  h1: Object.freeze({ fontSize: 24, lineHeight: 34, fontWeight: '700' as const }),
  // 22px/32px/700：reading.css:37-38 + reading.css:26。
  h2: Object.freeze({ fontSize: 22, lineHeight: 32, fontWeight: '700' as const }),
  // 20px/30px/700：reading.css:39-40 + reading.css:26。
  h3: Object.freeze({ fontSize: 20, lineHeight: 30, fontWeight: '700' as const }),
  // 16px/28px/600：reading.css:41-42 + reading.css:25 --ds-reading-weight-strong。
  h4: Object.freeze({ fontSize: 16, lineHeight: 28, fontWeight: '600' as const }),
  // 14px/22px：theme.css:15 --ds-font-size-m: 14px（行高跟 theme.css:270 的 14px/22px 组合一致）。
  ui: Object.freeze({ fontSize: 14, lineHeight: 22, fontWeight: '400' as const }),
  // 14px/22px/500：theme.css:270 --dsw-font-s-strong-14: 500 14px/22px。
  uiStrong: Object.freeze({ fontSize: 14, lineHeight: 22, fontWeight: '500' as const }),
  // 15px/25px：reading.css:32-33 --ds-reading-size-table / --ds-reading-line-table。
  table: Object.freeze({ fontSize: 15, lineHeight: 25, fontWeight: '400' as const }),
  // 15px/25px/500：reading.css:32-33 + reading.css:27 --ds-reading-weight-table-head。
  tableHead: Object.freeze({ fontSize: 15, lineHeight: 25, fontWeight: '500' as const }),
  // 16px/**24px**/400：reading.css:45 --ds-reading-line-bubble（比正文 28 紧）。
  bubble: Object.freeze({ fontSize: 16, lineHeight: 24, fontWeight: '400' as const }),
  // 12px/18px：与 caption 同值；旧版无独立令牌，取 theme.css:272 xs-13 之下的最小一档。
  micro: Object.freeze({ fontSize: 12, lineHeight: 18, fontWeight: '400' as const }),
  // 14px/24px/400：theme.css:260-261 --dsw-font-markdown-small（reading.css:29-30 secondary + :24 weight-body）。
  small: Object.freeze({ fontSize: 14, lineHeight: 24, fontWeight: '400' as const }),
  // 14px/24px/600：theme.css:263-264 --dsw-font-markdown-small-strong（+ reading.css:25 weight-strong）。
  smallStrong: Object.freeze({ fontSize: 14, lineHeight: 24, fontWeight: '600' as const }),
  // 14px/22px/400：theme.css:266 --dsw-font-markdown-code（行内等宽，比代码块大一档）。
  monoInline: Object.freeze({ fontSize: 14, lineHeight: 22, fontWeight: '400' as const }),
  fontFamily: Object.freeze({
    // theme.css:19-22 --ds-font-family-code：原生只能给首个可用族，Web 给整条栈。
    mono: Object.freeze({
      ios: 'Menlo',
      android: 'monospace',
      web: lightTokens.typography.codeFontFamily,
    }),
    // theme.css:2-4 --dsw-font-family：system-ui 起头，RN 里就是各平台系统字体。
    sans: Object.freeze({
      ios: 'System',
      android: 'sans-serif',
      web: lightTokens.typography.fontFamily,
    }),
  }),
})

const control: ControlTokens = Object.freeze({
  minTouchTarget: presentation.touchTarget,
  // 60 = 24 × 2 + 12（ChatInput.module.css:2-3 → :176），不是 44。
  inputMinHeight: 60,
  hitSlop: 8,
  hairlineFallback: 1,
  // theme.css:9-13 --ds-control-height-xl/l/m/s/xs
  height: Object.freeze({ ...lightTokens.controlHeight }),
})

/** 浅色：旧版三组 box-shadow 都是浅色侧定义的（暗色只在 inputHome 上改成 none）。 */
const shadowLight: ShadowTokens = Object.freeze({
  /**
   * 首页输入卡 `.home`（`src/components/chatInput/ChatInput.module.css:34-40`，阴影在 `:35`）：
   *   浅色 `box-shadow: 0 8px 24px rgba(0, 0, 0, 0.04)`；
   *   暗色 `box-shadow: none`（`:37-39`，走 `shadowDark.inputHome`）。
   * 旧版这一支已经是**单层**（改版时把原来的三重叠影合成一层），所以四参数逐个照抄、不做近似：
   *   x=0 / y=8 / blur 24 / alpha 0.04，色取 rgba(0,0,0) → `#000000`
   *   blur → `shadowRadius` 按仓库既有换算折半（`shadowRadius = blur / 2`，见 `elevation.ts:46-49`
   *   与 `popover` 的 `32 → 16`），所以 blur 24 要写 **12**（Issue #82 实测：写 24 时
   *   react-native-web 输出 `box-shadow: rgba(0,0,0,.04) 0px 8px 48px`，旧版运行值是 `24px`）。
   *   `elevation` 按 Android 档位给 6。
   */
  inputHome: Object.freeze({
    shadowColor: nativeColor(paletteLight.black),
    shadowOffset: Object.freeze({ width: 0, height: 8 }),
    shadowOpacity: 0.04,
    shadowRadius: 12,
    elevation: 6,
  }),
  /**
   * 会话内输入卡 `.session`（`src/components/chatInput/ChatInput.module.css:25-32`，阴影在 `:27`）：
   *   浅色 `box-shadow: 0 2px 10px rgba(0, 0, 0, 0.035)`；
   *   暗色 `box-shadow: none`（`:29-31`，暗色沿用浅色值由 `shadowDark` 决定）。
   * 同为单层，四参数照抄：x=0 / y=2 / blur 10 → `shadowRadius` **5**（blur/2，同 `inputHome` 的折算）
   * / alpha 0.035，色 rgba(0,0,0) → `#000000`，`elevation` 2。
   */
  inputSession: Object.freeze({
    shadowColor: nativeColor(paletteLight.black),
    shadowOffset: Object.freeze({ width: 0, height: 2 }),
    shadowOpacity: 0.035,
    shadowRadius: 5,
    elevation: 2,
  }),
  /**
   * 弹层 `--dsw-shadow-lv3`（`theme.css:224-226`，`body` 级、暗色不覆盖），原始三重值：
   *   `0 0 1px 0 rgba(0,0,0,.2), 0 0 4px 0 rgba(0,0,0,.02), 0 12px 32px 0 rgba(0,0,0,.08)`
   * RN 单层近似：取第 3 层（最外层）→ y=12 / blur 32→radius 16 / alpha .08。
   */
  popover: Object.freeze({
    shadowColor: nativeColor(paletteLight.black),
    shadowOffset: Object.freeze({ width: 0, height: 12 }),
    shadowOpacity: 0.08,
    shadowRadius: 16,
    elevation: 12,
  }),
  glassCapsule: Object.freeze({
    shadowColor: '#000000',
    shadowOffset: Object.freeze({ width: 0, height: 8 }),
    shadowOpacity: 0.06,
    shadowRadius: 20,
    elevation: 0,
  }),
  glassLens: Object.freeze({
    shadowColor: '#000000',
    shadowOffset: Object.freeze({ width: 0, height: 2 }),
    shadowOpacity: 0.055,
    shadowRadius: 10,
    elevation: 0,
  }),
  /** 无阴影：暗色输入卡 `box-shadow: none`（`ChatInput.module.css:29-31`）用这个 */
  none: Object.freeze({
    shadowColor: nativeColor(paletteLight.black),
    shadowOffset: Object.freeze({ width: 0, height: 0 }),
    shadowOpacity: 0,
    shadowRadius: 0,
    elevation: 0,
  }),
})

const shadowDark: ShadowTokens = Object.freeze({
  /** 暗色下首页输入卡是 `box-shadow: none`（`ChatInput.module.css:37-39`）→ 用 shadowLight.none 的形状 */
  inputHome: shadowLight.none,
  /** `.session` 暗色块也是 `box-shadow: none`（`ChatInput.module.css:29-31`），沿用浅色值由组件按 scheme 选 none */
  inputSession: shadowLight.inputSession,
  /** `--dsw-shadow-lv3` 定义在 `body` 上，暗色块（theme.css:169-218）没有覆盖它，沿用浅色值 */
  popover: shadowLight.popover,
  glassCapsule: Object.freeze({
    shadowColor: '#000000',
    shadowOffset: Object.freeze({ width: 0, height: 12 }),
    shadowOpacity: 0.42,
    shadowRadius: 22,
    elevation: 0,
  }),
  glassLens: Object.freeze({
    shadowColor: '#000000',
    shadowOffset: Object.freeze({ width: 0, height: 6 }),
    shadowOpacity: 0.36,
    shadowRadius: 12,
    elevation: 0,
  }),
  none: shadowLight.none,
})

const motion: MotionTokens = Object.freeze({
  springPress: Object.freeze({ mass: 1, stiffness: 256, damping: 19.2 }),
  springSlide: Object.freeze({ mass: 1, stiffness: 196, damping: 21 }),
  springLiquid: Object.freeze({ mass: 0.9, stiffness: 280, damping: 18 }),
  springToast: Object.freeze({ mass: 1, stiffness: 256, damping: 19.2 }),
  pressScale: 0.97,
  pressSwellScale: 1.05,
  dialogEnterScale: 0.92,
  dialogExitScale: 0.97,
  dialogExitMs: 150,
  toastEnterScale: 0.8,
  toastExitScale: 1.03,
  toastExitMs: 150,
  // motion.css:27 --motion-duration-press: 110ms
  pressDurationMs: 110,
  // motion.css:27 --motion-duration-press: 110ms
  pressMs: 110,
  // motion.css:28 --motion-duration-fade: 180ms
  fadeMs: 180,
  // motion.css:30 --motion-duration-drawer: 240ms（:31-32 base/slow 同为 240ms）
  drawerMs: 280,
  // theme.css:24 --ds-transition-duration: 0.2s
  transitionMs: 200,
  // theme.css:25 --ds-transition-duration-slow: 0.3s
  transitionSlowMs: 300,
  // theme.css:17 --ds-ease-in-out
  easeStandard: 'cubic-bezier(0.4,0,0.2,1)',
  // motion.css:15 --motion-ease-ios
  easeIos: 'cubic-bezier(0.32,0.72,0,1)',
  // motion.css:26 --motion-ease-drawer
  easeDrawer: 'cubic-bezier(0.22,1,0.36,1)',
  // RN 侧新增，旧版无对应令牌（旧版靠 CSS animation，没有时长令牌可引）
  cursorPulseMs: 900,
  // RN 侧新增，旧版无对应令牌（Toast 时长由 ViewModel 计时）
  toastVisibleMs: 2400,
  // motion.css:50-62：prefers-reduced-motion 下所有时长降到 0.01ms → 这里取 1ms
  reducedMs: 1,
  // motion.css:31 --motion-duration-base: 240ms
  baseMs: 240,
  // motion.css:32 --motion-duration-slow: 240ms（与 base 同值，旧版就是重复声明）
  slowMs: 240,
  // motion.css:40-48 @keyframes ds-motion-fade-in：from { opacity: 0.82 } → to { opacity: 1 }
  themeFadeFromOpacity: 0.82,
  // theme.css:17 --ds-ease-in-out 的四点展开
  easeStandardBezier: Object.freeze([0.4, 0, 0.2, 1] as const),
  // motion.css:15 --motion-ease-ios 的四点展开
  easeIosBezier: Object.freeze([0.32, 0.72, 0, 1] as const),
  // motion.css:26 --motion-ease-drawer 的四点展开
  easeDrawerBezier: Object.freeze([0.22, 1, 0.36, 1] as const),
})

const glassRadius = Object.freeze({
  toast: 22,
  popup: 24,
  popover: 26,
  card: 28,
  dialog: 38,
  pill: 4096,
})

const glassBlurIntensity = Object.freeze({
  control: 18,
  capsule: 26,
  popup: 34,
  toast: 30,
})

const glassOptics = Object.freeze({
  clear: Object.freeze({
    blurDp: 11,
    bevelDp: 18,
    refractionDp: 24,
    dispersion: 0.085,
    saturation: 1.78,
    rimIntensity: 0.96,
  }),
  regular: Object.freeze({
    blurDp: 14,
    bevelDp: 20,
    refractionDp: 17,
    dispersion: 0.06,
    saturation: 1.72,
    rimIntensity: 0.88,
  }),
  tinted: Object.freeze({
    blurDp: 7.5,
    bevelDp: 16,
    refractionDp: 16,
    dispersion: 0.065,
    saturation: 1.75,
    rimIntensity: 0.92,
  }),
})

const glassLight: GlassTokens = Object.freeze({
  minControlGap: 8,
  radius: glassRadius,
  blurIntensity: glassBlurIntensity,
  optics: glassOptics,
  surface: Object.freeze({
    tier1Bg: 'rgba(255, 255, 255, 0.86)',
    tier1SheetBg: 'rgba(248, 248, 248, 0.92)',
    tier1ToastBg: 'rgba(38, 38, 40, 0.88)',
    clearTint: 'rgba(255, 255, 255, 0.78)',
    tier2Tint: 'rgba(255, 255, 255, 0.86)',
    tintedChipTint: 'rgba(0, 0, 0, 0.055)',
    tintedOrbTint: 'rgba(57, 100, 254, 0.92)',
    tier2ToastTint: 'rgba(34, 34, 36, 0.78)',
    specularTop: 'rgba(255, 255, 255, 0)',
    specularBottom: 'rgba(255, 255, 255, 0)',
    border: 'rgba(0, 0, 0, 0.055)',
    borderTopHighlight: 'rgba(255, 255, 255, 0.88)',
    borderBottomHighlight: 'rgba(0, 0, 0, 0.05)',
    borderSideMuted: 'rgba(0, 0, 0, 0.045)',
    tintedBorderHighlight: 'rgba(0, 0, 0, 0.12)',
    recessedTrackBg: 'rgba(0, 0, 0, 0.045)',
    ambientOrbPrimary: 'rgba(0, 0, 0, 0)',
    ambientOrbSecondary: 'rgba(0, 0, 0, 0)',
  }),
})

const glassDark: GlassTokens = Object.freeze({
  minControlGap: 8,
  radius: glassRadius,
  blurIntensity: glassBlurIntensity,
  optics: glassOptics,
  surface: Object.freeze({
    tier1Bg: 'rgba(38, 38, 38, 0.84)',
    tier1SheetBg: 'rgba(30, 30, 30, 0.92)',
    tier1ToastBg: 'rgba(46, 46, 48, 0.90)',
    clearTint: 'rgba(38, 38, 38, 0.76)',
    tier2Tint: 'rgba(34, 34, 34, 0.84)',
    tintedChipTint: 'rgba(255, 255, 255, 0.12)',
    tintedOrbTint: 'rgba(86, 134, 254, 0.90)',
    tier2ToastTint: 'rgba(42, 42, 44, 0.82)',
    specularTop: 'rgba(255, 255, 255, 0)',
    specularBottom: 'rgba(255, 255, 255, 0)',
    border: 'rgba(255, 255, 255, 0.12)',
    borderTopHighlight: 'rgba(255, 255, 255, 0.14)',
    borderBottomHighlight: 'rgba(255, 255, 255, 0.08)',
    borderSideMuted: 'rgba(255, 255, 255, 0.08)',
    tintedBorderHighlight: 'rgba(255, 255, 255, 0.20)',
    recessedTrackBg: 'rgba(255, 255, 255, 0.07)',
    ambientOrbPrimary: 'rgba(0, 0, 0, 0)',
    ambientOrbSecondary: 'rgba(0, 0, 0, 0)',
  }),
})


/**
 * 阅读设置：六档字号（`reading.css:52-158`，每档 17 个值全部逐条抄）。
 *
 * 旧版这六块是同一组变量在 `:root[data-ds-reading-size='…']` 下的覆写，这里按档位拆成六个对象，
 * 设置页拿 `reading.sizes` 就能列出全部档位，消费方用 `resolveReading()` 组合成 TypeToken。
 */
const readingSizes: Readonly<Record<ReadingSizeName, ReadingSizeTokens>> = Object.freeze({
  // reading.css:52-68
  xsmall: Object.freeze({
    body: 12,
    bodyLine: 21,
    secondary: 11,
    secondaryLine: 19,
    table: 12,
    tableLine: 20,
    h1: 18,
    h1Line: 26,
    h2: 17,
    h2Line: 25,
    h3: 15,
    h3Line: 23,
    h4: 12,
    h4Line: 21,
    bubbleLine: 18,
  }),
  // reading.css:70-86
  small: Object.freeze({
    body: 14,
    bodyLine: 24,
    secondary: 13,
    secondaryLine: 22,
    table: 13,
    tableLine: 22,
    h1: 21,
    h1Line: 30,
    h2: 20,
    h2Line: 28,
    h3: 18,
    h3Line: 26,
    h4: 14,
    h4Line: 24,
    bubbleLine: 21,
  }),
  // reading.css:88-104（默认档，逐值等于改造前写死的观感）
  standard: Object.freeze({
    body: 16,
    bodyLine: 28,
    secondary: 14,
    secondaryLine: 24,
    table: 15,
    tableLine: 25,
    h1: 24,
    h1Line: 34,
    h2: 22,
    h2Line: 32,
    h3: 20,
    h3Line: 30,
    h4: 16,
    h4Line: 28,
    bubbleLine: 24,
  }),
  // reading.css:106-122
  large: Object.freeze({
    body: 18,
    bodyLine: 31,
    secondary: 16,
    secondaryLine: 27,
    table: 17,
    tableLine: 28,
    h1: 27,
    h1Line: 38,
    h2: 25,
    h2Line: 35,
    h3: 22,
    h3Line: 31,
    h4: 18,
    h4Line: 31,
    bubbleLine: 27,
  }),
  // reading.css:124-140
  xlarge: Object.freeze({
    body: 20,
    bodyLine: 34,
    secondary: 18,
    secondaryLine: 30,
    table: 19,
    tableLine: 31,
    h1: 30,
    h1Line: 42,
    h2: 28,
    h2Line: 40,
    h3: 25,
    h3Line: 35,
    h4: 20,
    h4Line: 34,
    bubbleLine: 30,
  }),
  // reading.css:142-158
  xxlarge: Object.freeze({
    body: 22,
    bodyLine: 37,
    secondary: 20,
    secondaryLine: 33,
    table: 21,
    tableLine: 34,
    h1: 33,
    h1Line: 46,
    h2: 31,
    h2Line: 44,
    h3: 28,
    h3Line: 39,
    h4: 22,
    h4Line: 37,
    bubbleLine: 33,
  }),
})

/**
 * 阅读设置：三档字重（`reading.css:161-182`）。
 * 旧版四类文字各有一个变量，三档的组合**不是**同一条缩放曲线，所以逐档抄表格而不是算出来：
 * regular 400/600/700/500 → medium 500/600/700/500 → bold 600/700/700/600。
 */
const readingWeights: Readonly<Record<ReadingWeightName, ReadingWeightTokens>> = Object.freeze({
  // reading.css:161-166
  regular: Object.freeze({ body: '400', strong: '600', heading: '700', tableHead: '500' }),
  // reading.css:169-174：正文加半档，粗体与标题不动
  medium: Object.freeze({ body: '500', strong: '600', heading: '700', tableHead: '500' }),
  // reading.css:177-182：正文 600，粗体与表头各加一档
  bold: Object.freeze({ body: '600', strong: '700', heading: '700', tableHead: '600' }),
})

/** 阅读设置：三档行高**倍率**（`reading.css:185-195`：compact .85 / standard 1 / relaxed 1.2） */
const readingLines: Readonly<Record<ReadingLineName, number>> = Object.freeze({
  compact: 0.85, // reading.css:185-187
  standard: 1, // reading.css:189-191
  relaxed: 1.2, // reading.css:193-195
})

/** 阅读设置全档（方案无关：字号只跟用户设置走，不跟深浅色走） */
const reading: ReadingTokens = Object.freeze({
  sizes: readingSizes,
  weights: readingWeights,
  lines: readingLines,
  // reading.css:20-49 / :88-104：没设置时就是 standard + regular + standard
  defaults: Object.freeze({ size: 'standard', weight: 'regular', line: 'standard' }),
})

/** 行内代码字体：14px/22px（`theme.css:266` `--dsw-font-markdown-code`），**不跟阅读缩放**（`reading.css:17`） */
const readingInlineCode: TypeToken = Object.freeze({
  fontSize: 14,
  lineHeight: 22,
  fontWeight: '400',
})

/** 代码块字体：13px/22px（`theme.css:268` `--dsw-font-markdown-code-block`），**不跟阅读缩放**（`reading.css:17`） */
const readingCodeBlock: TypeToken = Object.freeze({
  fontSize: 13,
  lineHeight: 22,
  fontWeight: '400',
})

/**
 * 一次阅读设置 → 可直接铺进 StyleSheet 的 TypeToken 集合。
 *
 * 只做旧版 CSS 真做过的两件事，不额外发挥：
 *   1. 行高倍率**只乘**正文（`reading.css:202-204`）与次级正文（`reading.css:206-208`）——
 *      标题、表格、气泡保持该档自带行高（`:200` 注释写明"只管正文行距"）。
 *   2. 行内代码 / 代码块不参与缩放（`reading.css:17`）。
 *
 * 故意**不取整**：CSS 里 `calc(28px * 0.85)` 就是 23.8px，浏览器不四舍五入；
 * RN 的 `lineHeight` 接受小数，取整反而会和旧版差半个像素并在多行文本里累积。
 */
export const resolveReading = (selection: ReadingSelection): ReadingTypeSet => {
  const size = reading.sizes[selection.size]
  const weight = reading.weights[selection.weight]
  const scale = reading.lines[selection.line]
  // 正文 / 次级正文的行高是唯一被乘的两处（reading.css:202-208 的 calc()）
  const bodyLine = size.bodyLine * scale
  const secondaryLine = size.secondaryLine * scale
  return Object.freeze({
    body: Object.freeze({ fontSize: size.body, lineHeight: bodyLine, fontWeight: weight.body }),
    bodyStrong: Object.freeze({ fontSize: size.body, lineHeight: bodyLine, fontWeight: weight.strong }),
    small: Object.freeze({
      fontSize: size.secondary,
      lineHeight: secondaryLine,
      fontWeight: weight.body,
    }),
    smallStrong: Object.freeze({
      fontSize: size.secondary,
      lineHeight: secondaryLine,
      fontWeight: weight.strong,
    }),
    // 表格 / 标题 / 气泡：行高取该档原值，不乘倍率（reading.css:200）
    table: Object.freeze({ fontSize: size.table, lineHeight: size.tableLine, fontWeight: weight.body }),
    tableHead: Object.freeze({
      fontSize: size.table,
      lineHeight: size.tableLine,
      fontWeight: weight.tableHead,
    }),
    h1: Object.freeze({ fontSize: size.h1, lineHeight: size.h1Line, fontWeight: weight.heading }),
    h2: Object.freeze({ fontSize: size.h2, lineHeight: size.h2Line, fontWeight: weight.heading }),
    h3: Object.freeze({ fontSize: size.h3, lineHeight: size.h3Line, fontWeight: weight.heading }),
    // h4 用 strong 而不是 heading（theme.css:245 --dsw-font-markdown-h4 读的是 weight-strong）
    h4: Object.freeze({ fontSize: size.h4, lineHeight: size.h4Line, fontWeight: weight.strong }),
    bubble: Object.freeze({ fontSize: size.body, lineHeight: size.bubbleLine, fontWeight: weight.body }),
    inlineCode: readingInlineCode,
    codeBlock: readingCodeBlock,
  })
}

/**
 * 浅色：取值逐条对齐 `src/app/theme.css` 的 `--dsw-static-*` / `--dsw-alias-*`。
 * 键名与旧版一一对应写在注释里，方便下次对表；**不许在组件里写死十六进制**，要加色就先加这里。
 */
const lightColor: ColorTokens = Object.freeze({
  /** `--dsw-alias-bg-base` = `--dsw-static-neutral-bluish-00`（theme.css:119 / theme.css:49） */
  bg: nativeColor(lightTokens.color.background),
  /**
   * `--dsw-alias-bg-layer-2` = bluish-00 = #ffffff（theme.css:120）。
   * 原来写成 #f9fafb（bluish-50）是错的 —— 那是**侧栏**色 `--dsw-specific-sidebar-fill`
   * （theme.css:166）；旧版浮起面（卡片 / 气泡 / 菜单外层）就是纯白。
   */
  bgElevated: nativeColor(lightTokens.color.backgroundRaised),
  /** 侧栏底色：`--dsw-specific-sidebar-fill` = bluish-50 = rgb(249,250,251)（theme.css:166） */
  sidebarFill: presentationColors.light.surface,
  /** 第三层浮起面 / 菜单面板：`--dsw-alias-bg-layer-3` = bluish-00 = #ffffff（theme.css:121）。`--dsw-specific-menu`（theme.css:163）就等于它 */
  bgLayer3: nativeColor(lightTokens.color.backgroundOverlay),
  /** `--dsw-static-neutral-bluish-60` = rgb(245,246,247)（theme.css:58） */
  bgSunken: presentationColors.light.fieldFocused,
  /**
   * 按压 / 选中底：`--dsw-alias-interactive-bg-active` = rgba(38,49,72,0.1)（theme.css:140）。
   * 旧值是调色板 bluish-100（#ebeef2）—— 那是 `--dsw-alias-markdown-inline-code`
   * 用的档（theme.css:154），当按压底比旧版重一档，且暗色侧本来就取的是 active 这条
   * （`theme.css:193` rgba(255,255,255,.14)），两套方案不同源。
   */
  bgPressed: 'rgba(38, 49, 72, 0.10)',
  /**
   * `--dsw-alias-border-l2` = rgba(0,0,0,0.08)（theme.css:128）。
   * 旧值 #e1e5ee 是调色板 bluish-200，旧版 #47「无边设计」已经不用它做描边。
   */
  border: 'rgba(0, 0, 0, 0.08)',
  /** `--dsw-alias-border-l3` = rgba(0,0,0,0.12)（theme.css:129；旧值 bluish-300 #cfd3d6 过重） */
  borderStrong: 'rgba(0, 0, 0, 0.12)',
  /** `--dsw-alias-border-l1` = rgba(0,0,0,0.04)（theme.css:126）：表格行 / 列表分隔用的极淡线 */
  borderSoft: 'rgba(0, 0, 0, 0.04)',
  /**
   * `--dsw-alias-border-l2-darkmode-thin` = rgba(0,0,0,0.1)（theme.css:127）。
   * 名字里带 darkmode，但**浅色也有值**：暗色下这类细线只到 0.06（theme.css:180），
   * 所以组件在暗色该用它、不该用 `border` 之外的近似值。
   */
  borderThin: 'rgba(0, 0, 0, 0.1)',
  /** `--dsw-alias-border-inverted` = rgba(0,0,0,0)（theme.css:123）：浅色下"反色描边"就是没有线 */
  borderInverted: 'rgba(0, 0, 0, 0)',
  /** `--dsw-static-neutral-bluish-1000` = rgb(15,17,21)（theme.css:50，`--dsw-alias-label-primary` theme.css:148） */
  text: nativeColor(lightTokens.color.foreground),
  /** `--dsw-static-neutral-bluish-700` = rgb(97,102,107)（theme.css:59，`--dsw-alias-label-secondary` theme.css:149） */
  textSecondary: nativeColor(lightTokens.color.foregroundMuted),
  /** `--dsw-static-neutral-bluish-600` = rgb(129,133,140)（theme.css:57，`--dsw-alias-label-tertiary` theme.css:150） */
  textMuted: presentationColors.light.muted,
  /** `--dsw-alias-label-caption` = `--dsw-static-neutral-bluish-400` = rgb(173,178,184)（theme.css:144 → theme.css:55） */
  labelCaption: nativeColor(lightTokens.color.foregroundSubtle),
  /** `--dsw-alias-label-dimmed` = `--dsw-static-neutral-bluish-200` = rgb(225,229,238)（theme.css:145 → theme.css:53） */
  labelDimmed: nativeColor(paletteLight.bluish200),
  /** `--dsw-alias-label-primary-inverted` = bluish-00 = #ffffff（theme.css:147） */
  labelPrimaryInverted: nativeColor(paletteLight.bluish00),
  /** `--dsw-alias-brand-primary` = `--dsw-static-blue-500` = rgb(57,100,254)（theme.css:131 → theme.css:39） */
  accent: nativeColor(lightTokens.color.accent),
  /** `--dsw-static-blue-100` = rgb(228,237,253)（theme.css:34）：选中态浅蓝底。同值 alias：`--dsw-alias-button-ghost-active-hover`（theme.css:137） */
  accentSoft: nativeColor(lightTokens.color.accentSoft),
  /** `--dsw-alias-brand-text` = `--dsw-static-blue-500` = rgb(57,100,254)（theme.css:132 → theme.css:39） */
  brandText: nativeColor(lightTokens.color.accentText),
  /** `--dsw-alias-button-primary-hover` = `--dsw-static-blue-450` = rgb(86,134,254)（theme.css:139 → theme.css:38） */
  primaryHover: nativeColor(paletteLight.blue450),
  /** `--dsw-alias-button-contrast-fill` = `--dsw-static-neutral-bluish-700` = rgb(97,102,107)（theme.css:133 → theme.css:59） */
  contrastFill: nativeColor(paletteLight.bluish700),
  /** `--dsw-alias-button-elevated-fill` = bluish-00 = #ffffff（theme.css:134） */
  elevatedFill: nativeColor(paletteLight.bluish00),
  /** `--dsw-alias-button-ghost-active-border` = `--dsw-static-blue-300` = rgb(183,200,254)（theme.css:135 → theme.css:36） */
  ghostActiveBorder: nativeColor(paletteLight.blue300),
  /** `--dsw-alias-button-ghost-active-fill` = `--dsw-static-blue-50` = rgb(237,243,254)（theme.css:136 → theme.css:40） */
  ghostActiveFill: nativeColor(paletteLight.blue50),
  /** `--dsw-alias-button-ghost-active-hover` = `--dsw-static-blue-100` = rgb(228,237,253)（theme.css:137 → theme.css:34） */
  ghostActiveHover: nativeColor(paletteLight.blue100),
  /** `--dsw-alias-label-primary-foreground` = bluish-00 = #ffffff（theme.css:146） */
  onAccent: nativeColor(paletteLight.bluish00),
  /** `--dsw-specific-input-major` = bluish-00（theme.css:161） */
  inputBg: nativeColor(paletteLight.bluish00),
  /** `--dsw-specific-login-input` = `--dsw-static-neutral-bluish-50` = rgb(249,250,251)（theme.css:162 → theme.css:56） */
  loginInput: presentationColors.light.field,
  /** `--dsw-specific-selector` = `--dsw-static-neutral-bluish-75` = rgb(241,243,245)（theme.css:165 → theme.css:61） */
  selectorFill: nativeColor(paletteLight.bluish75),
  /** `--dsw-specific-bubble` = `--dsw-static-blue-50` = rgb(237,243,254)（theme.css:160 → theme.css:40） */
  bubbleMine: nativeColor(lightTokens.color.userBubbleBackground),
  /** `--dsw-alias-bg-skeleton` = rgba(0,0,0,0.04)（theme.css:122；旧版消费点 ChatInput.module.css:12-14） */
  /**
   * 输入卡常态底。旧版基准实测填充 `rgb(233,234,236)` = `#e9eaec`
   * （= `rgba(38,49,72,0.10)` 叠白底，即 `--dsw-alias-interactive-bg-active`）。
   * 原先取 `rgba(0,0,0,0.04)` 渲染成 `#f5f5f5`，比旧版浅 12 级。
   */
  inputFill: presentationColors.light.field,
  switchSelectedFill: presentationColors.light.selected,
  switchSelectedLabel: nativeColor(lightTokens.color.switchSelectedLabel),
  groupTitle: presentationColors.light.groupLabel,
  /** `--dsw-alias-interactive-bg-hover` = rgba(38,49,72,0.06)（theme.css:142） */
  interactiveHover: 'rgba(38, 49, 72, 0.06)',
  /** `--dsw-alias-interactive-bg-hover-accent` = rgba(38,49,72,0.14)（theme.css:143） */
  hoverAccent: 'rgba(38, 49, 72, 0.14)',
  /** `--dsw-alias-interactive-bg-hover-danger` = rgba(236,19,19,0.05)（theme.css:141） */
  hoverDanger: 'rgba(236, 19, 19, 0.05)',
  /** 旧版未提炼为令牌，只有组件兜底值：`Welcome.module.css:48`（暗色见 `:120`） */
  switchTrack: lightTokens.color.switchTrack,
  /** `--dsw-alias-tooltip-bg` = `--dsw-static-neutral-bluish-850` = rgb(44,44,46)（theme.css:164 → theme.css:63） */
  tooltipBg: nativeColor(paletteLight.bluish850),
  /** `--dsw-specific-sidebar-nav-item-active-accent` = `--dsw-static-blue-100` = rgb(228,237,253)（theme.css:167 → theme.css:34） */
  sidebarNavActiveAccent: nativeColor(paletteLight.blue100),
  /** `--dsw-specific-sidebar-nav-item-hover` = `--dsw-static-neutral-bluish-75` = rgb(241,243,245)（theme.css:168 → theme.css:61） */
  sidebarNavItemHover: nativeColor(paletteLight.bluish75),
  /** `--dsw-alias-state-error-primary` = `--dsw-static-red-600` = rgb(236,19,19)（theme.css:157 → theme.css:70） */
  danger: nativeColor(lightTokens.color.danger),
  /** ⚠️ 旧版无此令牌（错误态只用红字红边）；RN 侧 9 处在消费，迁就编译先保留，详见接口注释 */
  dangerBg: nativeColor(lightTokens.color.dangerBackground),
  /** `--dsw-alias-state-error-secondary` = `--dsw-static-red-400` = rgb(242,90,90)（theme.css:158 → theme.css:69） */
  errorSecondary: nativeColor(paletteLight.red400),
  /** `--dsw-static-amber-600` = rgb(221,134,41)（theme.css:32） */
  warning: nativeColor(paletteLight.amber600),
  /** `--dsw-static-amber-100` = rgb(254,245,231)（theme.css:29） */
  warningBg: nativeColor(paletteLight.amber100),
  /** `--dsw-static-green-500` = rgb(34,197,94)（theme.css:46） */
  ok: nativeColor(paletteLight.green500),
  /** `--dsw-static-green-100` = rgb(230,250,237)（theme.css:44） */
  okBg: nativeColor(paletteLight.green100),
  /** `--dsw-alias-markdown-inline-code` = `--dsw-static-neutral-bluish-100` = rgb(235,238,242)（theme.css:154 → theme.css:51） */
  markdownInlineCode: nativeColor(lightTokens.color.inlineCodeBackground),
  /** `--dsw-alias-markdown-code-block` = `--dsw-static-neutral-bluish-50` = rgb(249,250,251)（theme.css:153 → theme.css:56） */
  markdownCodeBlock: nativeColor(lightTokens.color.codeBlockBackground),
  /** `--dsw-alias-markdown-code-block-banner` = `--dsw-static-neutral-bluish-50` = rgb(249,250,251)（theme.css:152 → theme.css:56） */
  markdownCodeBlockBanner: nativeColor(paletteLight.bluish50),
  /** `--dsw-alias-markdown-tag` = `--dsw-static-neutral-bluish-75` = rgb(241,243,245)（theme.css:156 → theme.css:61） */
  markdownTag: nativeColor(paletteLight.bluish75),
  /** `--dsw-alias-markdown-citation` = `--dsw-static-neutral-bluish-100` = rgb(235,238,242)（theme.css:151 → theme.css:51） */
  markdownCitation: nativeColor(paletteLight.bluish100),
  /** `--dsw-alias-markdown-placeholder` = `--dsw-static-neutral-bluish-60` = rgb(245,246,247)（theme.css:155 → theme.css:58） */
  markdownPlaceholder: nativeColor(paletteLight.bluish60),
  /** Modal 遮罩：`--overlay-opacity: 0.36`（Modal.module.css:2） */
  overlay: 'rgba(0, 0, 0, 0.36)',
  /** `--dsw-alias-toast-bg` = `--dsw-static-neutral-bluish-800` = rgb(53,54,56)（theme.css:159 → theme.css:62） */
  toastBg: nativeColor(paletteLight.bluish800),
  /** `--dsw-static-neutral-100` = rgb(245,245,245)（theme.css:66；消费点 Toast.module.css:19） */
  toastText: nativeColor(paletteLight.neutral100),
  /** `--dsw-alias-brand-text` = `--dsw-static-blue-500` = rgb(57,100,254)（theme.css:132 → theme.css:39） */
  cursor: nativeColor(lightTokens.color.accentText),
})

/**
 * 深色：底色/面板取 `body[data-ds-dark-theme]` 的 alias 值，品牌色换成 `--dsw-static-blue-450`
 * （深色下 `--dsw-alias-brand-primary` 就是它），浅蓝选中底按旧版换成低亮度半透明。
 */
const darkColor: ColorTokens = Object.freeze({
  /** `--dsw-alias-bg-base` = `--dsw-static-neutral-bluish-950` = rgb(21,21,23)（theme.css:172 → theme.css:65） */
  bg: nativeColor(darkTokens.color.background),
  /** `--dsw-alias-bg-layer-2` = `--dsw-static-neutral-bluish-850` = rgb(44,44,46)（theme.css:173 → theme.css:63/108） */
  bgElevated: nativeColor(darkTokens.color.backgroundRaised),
  /**
   * 侧栏底色：`--dsw-specific-sidebar-fill` = `--dsw-static-neutral-bluish-900` = rgb(27,27,28)
   * （theme.css:219 → theme.css:64）。
   * 旧值写成 #2c2c2e（bluish-850）是"从浮起面借色"的近似，暗色下侧栏比卡片**暗一档**才是旧版真源
   * （浅色侧栏 bluish-50 也比卡片 bluish-00 暗一档，两套方案对称）。
   */
  sidebarFill: presentationColors.dark.surface,
  /** 第三层浮起面 / 菜单面板：`--dsw-alias-bg-layer-3` = `--dsw-static-neutral-bluish-800` = rgb(53,54,56)（theme.css:174 → theme.css:62） */
  bgLayer3: nativeColor(darkTokens.color.backgroundOverlay),
  /** `--dsw-specific-input-major` = `--dsw-static-neutral-bluish-850` = rgb(44,44,46)（theme.css:214） */
  bgSunken: presentationColors.dark.fieldFocused,
  /** `--dsw-alias-interactive-bg-active` = rgba(255,255,255,0.14)（theme.css:193） */
  bgPressed: 'rgba(255, 255, 255, 0.14)',
  /** `--dsw-alias-border-l2` = rgba(255,255,255,0.08)（theme.css:181；旧值 0.12 是 l3 的值，收窄了） */
  border: 'rgba(255, 255, 255, 0.08)',
  /** `--dsw-alias-border-l3` = rgba(255,255,255,0.12)（theme.css:182；旧值 0.16 已不存在于旧版） */
  borderStrong: 'rgba(255, 255, 255, 0.12)',
  /** `--dsw-alias-border-l1` = rgba(255,255,255,0.06)（theme.css:179） */
  borderSoft: 'rgba(255, 255, 255, 0.06)',
  /** `--dsw-alias-border-l2-darkmode-thin` = rgba(255,255,255,0.06)（theme.css:180） */
  borderThin: 'rgba(255, 255, 255, 0.06)',
  /** `--dsw-alias-border-inverted` = rgba(255,255,255,0.06)（theme.css:176） */
  borderInverted: 'rgba(255, 255, 255, 0.06)',
  /** `--dsw-alias-label-primary` = `--dsw-static-neutral-bluish-50` = rgb(249,250,251)（theme.css:201 → theme.css:101） */
  text: nativeColor(darkTokens.color.foreground),
  /** `--dsw-alias-label-secondary` = `--dsw-static-neutral-bluish-300` = rgb(207,211,214)（theme.css:202 → theme.css:99） */
  textSecondary: nativeColor(darkTokens.color.foregroundMuted),
  /** `--dsw-alias-label-tertiary` = `--dsw-static-neutral-bluish-400` = rgb(173,178,184)（theme.css:203 → theme.css:100） */
  textMuted: presentationColors.dark.muted,
  /**
   * `--dsw-alias-label-caption` = `--dsw-static-neutral-bluish-600` = rgb(129,133,140)（theme.css:197 → theme.css:102）。
   * 旧值 #6b6f76 不在调色板任何一档上（是手调的近似色），已按真源改回。
   */
  labelCaption: nativeColor(darkTokens.color.foregroundSubtle),
  /** `--dsw-alias-label-dimmed` = `--dsw-static-neutral-bluish-750` = rgb(67,69,74)（theme.css:198 → theme.css:105） */
  labelDimmed: nativeColor(paletteDark.bluish750),
  /** `--dsw-alias-label-primary-inverted` = `--dsw-static-neutral-bluish-800` = rgb(53,54,56)（theme.css:200 → theme.css:107） */
  labelPrimaryInverted: nativeColor(paletteDark.bluish800),
  /** `--dsw-alias-brand-primary` = `--dsw-static-blue-450` = rgb(86,134,254)（theme.css:184 → theme.css:38） */
  accent: nativeColor(darkTokens.color.accent),
  /** 旧版未提炼为令牌：`Welcome.module.css:125` `--mode-switch-selected-bg: rgba(77,107,254,0.24)` */
  accentSoft: darkTokens.color.accentSoft,
  /** `--dsw-alias-brand-text` = `--dsw-static-blue-400` = rgb(103,158,254)（theme.css:185 → theme.css:82） */
  brandText: nativeColor(darkTokens.color.accentText),
  /** `--dsw-alias-button-primary-hover` = `--dsw-static-blue-500` = rgb(57,100,254)（theme.css:192 → theme.css:84） */
  primaryHover: nativeColor(paletteDark.blue500),
  /** `--dsw-alias-button-contrast-fill` = `--dsw-static-neutral-bluish-50` = rgb(249,250,251)（theme.css:186 → theme.css:101） */
  contrastFill: nativeColor(paletteDark.bluish50),
  /** `--dsw-alias-button-elevated-fill` = `--dsw-static-neutral-bluish-750` = rgb(67,69,74)（theme.css:187 → theme.css:105） */
  elevatedFill: nativeColor(paletteDark.bluish750),
  /** `--dsw-alias-button-ghost-active-border` = `--dsw-static-blue-600` = rgb(72,104,178)（theme.css:188 → theme.css:86） */
  ghostActiveBorder: nativeColor(paletteDark.blue600),
  /** `--dsw-alias-button-ghost-active-fill` = `--dsw-static-blue-900` = rgb(40,49,66)（theme.css:189 → theme.css:43/88） */
  ghostActiveFill: nativeColor(paletteDark.blue900),
  /** `--dsw-alias-button-ghost-active-hover` = `--dsw-static-blue-800` = rgb(52,65,91)（theme.css:190 → theme.css:42/87） */
  ghostActiveHover: nativeColor(paletteDark.blue800),
  /** `--dsw-alias-label-primary-foreground` = bluish-00 = #ffffff（theme.css:199） */
  onAccent: nativeColor(paletteDark.bluish00),
  /** `--dsw-specific-input-major` = `--dsw-static-neutral-bluish-850` = rgb(44,44,46)（theme.css:214） */
  inputBg: nativeColor(paletteDark.bluish850),
  /** `--dsw-specific-login-input` = `--dsw-static-neutral-bluish-900` = rgb(27,27,28)（theme.css:215 → theme.css:109） */
  loginInput: presentationColors.dark.field,
  /** `--dsw-specific-selector` = `--dsw-static-neutral-bluish-750` = rgb(67,69,74)（theme.css:218 → theme.css:105） */
  selectorFill: nativeColor(paletteDark.bluish750),
  /** `--dsw-specific-bubble` = `--dsw-static-neutral-bluish-850` = rgb(44,44,46)（theme.css:213） */
  bubbleMine: nativeColor(darkTokens.color.userBubbleBackground),
  /** `--dsw-alias-bg-skeleton` = rgba(255,255,255,0.08)（theme.css:175） */
  inputFill: presentationColors.dark.field,
  // 暗色未取到旧版基准（旧版基准截图只在浅色下抓过），按同源比例推，待暗色基准补齐后校准
  switchSelectedFill: presentationColors.dark.selected,
  switchSelectedLabel: nativeColor(darkTokens.color.switchSelectedLabel),
  // 暗色未取到旧版基准，按浅色同一蓝味比例推
  groupTitle: presentationColors.dark.groupLabel,
  /** `--dsw-alias-interactive-bg-hover` = rgba(255,255,255,0.08)（theme.css:195） */
  interactiveHover: 'rgba(255, 255, 255, 0.08)',
  /** `--dsw-alias-interactive-bg-hover-accent` = rgba(255,255,255,0.24)（theme.css:196） */
  hoverAccent: 'rgba(255, 255, 255, 0.24)',
  /** `--dsw-alias-interactive-bg-hover-danger` = rgba(242,90,90,0.15)（theme.css:194） */
  hoverDanger: 'rgba(242, 90, 90, 0.15)',
  /** 旧版未提炼为令牌，只有组件兜底值：`Welcome.module.css:120` */
  switchTrack: darkTokens.color.switchTrack,
  /** `--dsw-alias-tooltip-bg` = `--dsw-static-neutral-bluish-750` = rgb(67,69,74)（theme.css:217 → theme.css:105） */
  tooltipBg: nativeColor(paletteDark.bluish750),
  /** `--dsw-specific-sidebar-nav-item-active-accent` = `--dsw-static-neutral-bluish-800` = rgb(53,54,56)（theme.css:220 → theme.css:107） */
  sidebarNavActiveAccent: nativeColor(paletteDark.bluish800),
  /** `--dsw-specific-sidebar-nav-item-hover` = `--dsw-static-neutral-bluish-850` = rgb(44,44,46)（theme.css:221 → theme.css:108） */
  sidebarNavItemHover: nativeColor(paletteDark.bluish850),
  /** `--dsw-alias-state-error-primary` = `--dsw-static-red-400` = rgb(242,90,90)（theme.css:210 → theme.css:114） */
  danger: nativeColor(darkTokens.color.danger),
  /** ⚠️ 旧版无此令牌；RN 侧 9 处在消费，迁就编译先保留，详见接口注释 */
  dangerBg: nativeColor(darkTokens.color.dangerBackground),
  /** `--dsw-alias-state-error-secondary` = `--dsw-static-red-400` = rgb(242,90,90)（theme.css:211 → theme.css:114） */
  errorSecondary: nativeColor(paletteDark.red400),
  /** `--dsw-static-amber-400` = rgb(247,173,49)（theme.css:75） */
  warning: nativeColor(paletteDark.amber400),
  /** `--dsw-static-amber-900` = rgb(39,36,31)（theme.css:78） */
  warningBg: nativeColor(paletteDark.amber900),
  /** `--dsw-static-green-400` = rgb(78,209,126)（theme.css:90） */
  ok: nativeColor(paletteDark.green400),
  /** `--dsw-static-green-900` = rgb(35,60,44)（theme.css:92） */
  okBg: nativeColor(paletteDark.green900),
  /** `--dsw-alias-markdown-inline-code` = `--dsw-static-neutral-bluish-850` = rgb(44,44,46)（theme.css:207 → theme.css:108） */
  markdownInlineCode: nativeColor(darkTokens.color.inlineCodeBackground),
  /** `--dsw-alias-markdown-code-block` = `--dsw-static-neutral-bluish-900` = rgb(27,27,28)（theme.css:206 → theme.css:109） */
  markdownCodeBlock: nativeColor(darkTokens.color.codeBlockBackground),
  /** `--dsw-alias-markdown-code-block-banner` = `--dsw-static-neutral-bluish-850` = rgb(44,44,46)（theme.css:205 → theme.css:108） */
  markdownCodeBlockBanner: nativeColor(paletteDark.bluish850),
  /** `--dsw-alias-markdown-tag` = `--dsw-static-neutral-bluish-850` = rgb(44,44,46)（theme.css:209 → theme.css:108） */
  markdownTag: nativeColor(paletteDark.bluish850),
  /** `--dsw-alias-markdown-citation` = `--dsw-static-neutral-bluish-800` = rgb(53,54,56)（theme.css:204 → theme.css:107） */
  markdownCitation: nativeColor(paletteDark.bluish800),
  /** `--dsw-alias-markdown-placeholder` = `--dsw-static-neutral-bluish-850` = rgb(44,44,46)（theme.css:208 → theme.css:108） */
  markdownPlaceholder: nativeColor(paletteDark.bluish850),
  /** Modal 遮罩暗色覆盖：`--overlay-opacity: 0.6`（Modal.module.css:11） */
  overlay: 'rgba(0, 0, 0, 0.6)',
  /** `--dsw-alias-toast-bg` = `--dsw-static-neutral-bluish-750` = rgb(67,69,74)（theme.css:212 → theme.css:105） */
  toastBg: nativeColor(paletteDark.bluish750),
  /** `--dsw-static-neutral-100` = rgb(245,245,245)（theme.css:111；消费点 Toast.module.css:19，深浅同值） */
  toastText: nativeColor(paletteDark.neutral100),
  /** `--dsw-alias-brand-text` = `--dsw-static-blue-400` = rgb(103,158,254)（theme.css:185 → theme.css:82） */
  cursor: nativeColor(darkTokens.color.accentText),
})

const classicMotion: MotionTokens = Object.freeze({
  ...motion,
  drawerMs: 240,
  easeDrawer: 'cubic-bezier(0.25,0.46,0.15,1)',
  easeDrawerBezier: Object.freeze([0.25, 0.46, 0.15, 1] as const),
})

const CLASSIC_LIGHT: Tokens = Object.freeze({
  scheme: 'light' as const,
  uiTheme: 'classic' as const,
  color: lightColor,
  palette: paletteLight,
  space,
  layout,
  radius,
  type,
  reading,
  control,
  shadow: shadowLight,
  motion: classicMotion,
  glass: glassLight,
})
const CLASSIC_DARK: Tokens = Object.freeze({
  scheme: 'dark' as const,
  uiTheme: 'classic' as const,
  color: darkColor,
  palette: paletteDark,
  space,
  layout,
  radius,
  type,
  reading,
  control,
  shadow: shadowDark,
  motion: classicMotion,
  glass: glassDark,
})
const LIQUID_LIGHT: Tokens = Object.freeze({
  scheme: 'light' as const,
  uiTheme: 'liquid-glass' as const,
  color: lightColor,
  palette: paletteLight,
  space,
  layout,
  radius,
  type,
  reading,
  control,
  shadow: shadowLight,
  motion,
  glass: glassLight,
})
const LIQUID_DARK: Tokens = Object.freeze({
  scheme: 'dark' as const,
  uiTheme: 'liquid-glass' as const,
  color: darkColor,
  palette: paletteDark,
  space,
  layout,
  radius,
  type,
  reading,
  control,
  shadow: shadowDark,
  motion,
  glass: glassDark,
})

/**
 * 阅读设置 → token 的**组合缓存**。
 *
 * 为什么要缓存而不是每次现拼：`useTokens()` 的返回值会进到几乎所有组件的 `useMemo` / 依赖数组里，
 * 每次返回新对象等于每次都是「token 变了」，整棵树会跟着重渲染。所以同一个
 * `(scheme, size, weight, line)` 必须永远拿到**同一个**对象（下面 `Object.freeze` 保证不被误改）。
 * 档位组合是有限的（2 × 6 × 3 × 3 = 108 个），缓存不会无限增长。
 */
const readingTokenCache = new Map<string, Tokens>()

/**
 * 把一次阅读设置铺进 token。
 *
 * 覆盖的只有**消息区那几档字号**（`type.body` / `bodyStrong` / `small` / `smallStrong` /
 * `table` / `tableHead` / `h1..h4` / `bubble`）—— 旧版 `reading.css:197-208` 的消费点就是这四处
 * 语义：正文、思考正文、表格、用户气泡。`type.caption` / `ui` / `title` / `chip` / `mono` 等 UI 档
 * **不跟着变**（旧版 `reading.css` 的选择器只挂在 `main` 里的 markdown 容器上）。
 *
 * 行内代码 / 代码块（`monoInline` / `mono`）也不变：`reading.css:17` 明写两者不参与缩放。
 */
const withReading = (base: Tokens, selection: ReadingSelection, uiTheme: UiTheme): Tokens => {
  const key = `${uiTheme}|${base.scheme}|${selection.size}|${selection.weight}|${selection.line}`
  const cached = readingTokenCache.get(key)
  if (cached !== undefined) {
    return cached
  }
  const set = resolveReading(selection)
  const next: Tokens = Object.freeze({
    ...base,
    type: Object.freeze({
      ...base.type,
      body: set.body,
      bodyStrong: set.bodyStrong,
      small: set.small,
      smallStrong: set.smallStrong,
      table: set.table,
      tableHead: set.tableHead,
      h1: set.h1,
      h2: set.h2,
      h3: set.h3,
      h4: set.h4,
      bubble: set.bubble,
    }),
  })
  readingTokenCache.set(key, next)
  return next
}

/**
 * 方案 → token。纯函数：同一入参永远同一对象（对象被 freeze，误改会抛 TypeError 而不是静默漂移）。
 * `useTokens()` 只是它的一层 `useColorScheme()` 包装，逻辑全在这里，所以能被 node:test 直接覆盖。
 *
 * 第二个入参是用户的阅读设置：**不给就是旧口径**（`reading` 默认档 = `type` 里那套静态值），
 * 所以模块级 `pickTokens('light')` 的既有调用点行为一字未变。
 */
export const pickTokens = (
  scheme: ColorScheme,
  reading?: ReadingSelection,
  uiTheme: UiTheme = getUiTheme(),
): Tokens => {
  const isLiquid = uiTheme === 'liquid-glass'
  const base = scheme === 'dark'
    ? (isLiquid ? LIQUID_DARK : CLASSIC_DARK)
    : (isLiquid ? LIQUID_LIGHT : CLASSIC_LIGHT)
  return reading === undefined ? base : withReading(base, reading, uiTheme)
}

/** 系统 `useColorScheme()` 可能返回 null；null 必须按浅色处理（与系统默认外观一致，不许崩） */
export const normalizeScheme = (scheme: ColorScheme | null | undefined): ColorScheme =>
  scheme === 'dark' ? 'dark' : 'light'
