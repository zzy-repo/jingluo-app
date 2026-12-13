/**
 * 代码块卡片 + 工具条（W14-04 子项 A；本轮逐属性复刻旧版两份 CSS：
 * `markdown/markdown.css:328-398` 的 `.md-code-block` 系列 + `markdown/CodeBlock.module.css:1-63`）。
 *
 * 工具条四件：语言标签、**行号开关（默认关）**、**换行开关（默认开）**、复制、下载。
 *
 * 三条渲染口径（每条都有对应的纯层断言，见 `apps/mobile/.../chatRichViewModel.ts` 与
 * `tests/unit/w14-04-chat-vm.test.mjs`）：
 *   1. **续行不编号**：`lines[i].no === null` 表示这一行是软换行的续行 —— 渲染时
 *      行号列留空（`codeGutterId` 那个格子空着）而**不是**跳过，「空着」才能让代码列对齐；
 *   2. **复制给源码原文**：本组件不拼行号，`onCopy` 由调用方按 ViewModel 的 `copyText` 触发；
 *   3. **换行关掉时单行省略**：`numberOfLines={1}`，行号列仍然在，横向滚动由 ScrollView 承担
 *      （旧版是 `.md-code-block[data-wrap='false'] > pre { white-space: pre }` + `pre { overflow: auto }`）。
 *
 * 本组件不持有开关状态（受控）：状态在 ViewModel，组件只画 —— 否则「界面上是开、实际按关渲染」
 * 这类错位只能靠肉眼发现。复制成功后的 1.5s 打勾态同理由调用方（Toast / 剪贴板结果）负责。
 *
 * 为什么这里用原生 `<Text>` 而不是 `AppText`：语言名是 12px/18px 等宽、按钮文字是 13px/20px，
 * 这两档不在 `AppText` 的 5 档枚举里；公开 API 不许改，样式直接从 `tokens.type` 取，
 * 字号行高仍然单一真源。
 */
import { memo, useEffect, useRef, useState, type ReactNode } from 'react'
import { Pressable, ScrollView, StyleSheet, Text as RNText, View } from 'react-native'

import { IconCheckOutline16, IconCopyOutline16, IconDownloadOutline16 } from '../icons/index.js'
import { liquidGlassRimStyle } from '../components/GlassSurface.js'
import { useTokens } from '../theme/useTokens.js'
import { useUiTheme } from '../theme/useTokens.js'
import { CHAT_TOOL_IDS, codeGutterId, codeLineId } from './chatToolIds.js'

import { pickTokens } from '../theme/tokens.js'
import { monoFontFamily } from '../theme/fontFamily.js'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

/** 一行待渲染的代码；`no === null` = 软换行的续行（不显示数字，占住行号列）。 */
export interface CodeBlockLine {
  readonly no: number | null
  readonly text: string
}

export interface CodeBlockLabels {
  readonly lineNumbers: string
  readonly wrap: string
  readonly copy: string
  readonly download: string
}

export interface CodeBlockCardProps {
  /** 语言标签，例如 `ts` / `纯文本`（来自 ViewModel，组件不做语言归一） */
  readonly languageLabel: string
  readonly lines: readonly CodeBlockLine[]
  /** 行号列宽度（字符数）；`0` = 不开行号，不渲染行号列 */
  readonly gutterWidth: number
  readonly showLineNumbers: boolean
  readonly wrap: boolean
  readonly labels: CodeBlockLabels
  readonly onToggleLineNumbers: () => void
  readonly onToggleWrap: () => void
  readonly onCopy: () => void
  readonly onDownload: () => void
  readonly testID?: string
}

/**
 * 等宽字体的近似字符宽：RN 拿不到字体的实际度量（要等布局回调，逐行算会掉帧），
 * 用字号的一个比例估。偏大只是多留一点空隙，偏小会让三位数行号挤到代码上 —— 所以取 0.65 而不是 0.5。
 */
const MONO_CHAR_RATIO = 0.65

/** 头部条内边距 6（`CodeBlock.module.css:1-7` `.container { padding: 6px }`） */
const BANNER_PADDING_PX = 6
/** 语言名左边距 8（`CodeBlock.module.css:9-20` `.name { margin-left: 8px }`） */
const NAME_MARGIN_LEFT_PX = 8
/** 右侧动作区相邻间距 2（`CodeBlock.module.css:29-31` `.actions > * + * { margin-left: 2px }`） */
const ACTION_GAP_PX = 2
/** 按钮高 28 / 左右内边距 10 / 圆角 8 / 图标与文字间距 3（`CodeBlock.module.css:33-63` `.button`） */
const BUTTON_HEIGHT_PX = 28
const BUTTON_PADDING_HORIZONTAL_PX = 10
const BUTTON_RADIUS_PX = 8
const BUTTON_CONTENT_GAP_PX = 3
/** 按钮内 svg 14×14（`CodeBlock.module.css:59-62` `svg { width: 14px; height: 14px }`） */
const BUTTON_ICON_PX = 14
/** 代码区 padding 16（`markdown.css:356-362` `.md-code-block > pre { padding: 16px }`） */
const CODE_PADDING_PX = 16

/** 工具条按钮（旧版 `.button`）：文字按钮或「图标 + 文字」按钮，按下态给 `interactive-bg-hover`。 */
function ToolbarButton(props: {
  readonly label: string
  readonly testID: string
  readonly onPress: () => void
  /** 开关类入口的开 / 关（读屏走 `accessibilityState.selected`，旧版的 `aria-pressed`） */
  readonly selected?: boolean
  /** 按钮里的 14px 图标：下载是纯图标、复制是「图标 + 文字」（旧版 `CodeBlock.tsx:111-128`） */
  readonly icon?: 'copy' | 'check' | 'download'
  /** 仅图标按钮（下载）：图标代替文字，文案只进无障碍标签 */
  readonly iconOnly?: boolean
}): ReactNode {
  const tokens = useTokens()
  const icon =
    props.icon === 'download' ? (
      <IconDownloadOutline16 size={BUTTON_ICON_PX} color={tokens.color.textSecondary} />
    ) : props.icon === 'check' ? (
      <IconCheckOutline16 size={BUTTON_ICON_PX} color={tokens.uiTheme === 'liquid-glass' ? tokens.color.text : tokens.color.accent} />
    ) : props.icon === 'copy' ? (
      <IconCopyOutline16 size={BUTTON_ICON_PX} color={tokens.color.textSecondary} />
    ) : null
  return (
    <Pressable
      testID={props.testID}
      onPress={props.onPress}
      hitSlop={tokens.control.hitSlop}
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={props.selected === undefined ? undefined : { selected: props.selected }}
      style={({ pressed }) => [
        styles.button,
        {
          // 对应旧版 CodeBlock.module.css:33-57：`&:active` / `@media (hover: hover) &:hover`
          // 都是 `background-color: var(--dsw-alias-interactive-bg-hover)`
          backgroundColor: pressed ? tokens.color.interactiveHover : 'transparent',
        },
      ]}
    >
      {icon}
      {props.iconOnly === true ? null : (
        <RNText style={[styles.buttonLabel, { color: tokens.color.textSecondary }]}>{props.label}</RNText>
      )}
    </Pressable>
  )
}

export const CodeBlockCard = memo(function CodeBlockCard(props: CodeBlockCardProps): ReactNode {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    }
  }, [])
  const handleCopy = (): void => {
    props.onCopy()
    setCopied(true)
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null
      setCopied(false)
    }, 1500)
  }
  // 等宽族：与 AppText 的 mono 档同一口径（`tokens.type.fontFamily.mono`）
  const mono = monoFontFamily
  // 代码字号：13px/22px（`theme.css:268` `--dsw-font-markdown-code-block`）
  const code = tokens.type.mono
  /**
   * 行号槽宽度：旧版是 `--md-code-gutter-width: (digits + 1)ch`（`CodeBlock.tsx:190-194`，
   * digits 至少按 2 算），CSS 侧 fallback 4ch。这里换算成 px：字符数 × 字号 × 近似字符宽。
   * `+1`ch 是旧版给「数字右对齐后剩下的半个字符 + 与代码列的空隙」。
   */
  const gutterChars = props.gutterWidth > 0 ? Math.max(2, props.gutterWidth) + 1 : 0
  const gutterWidth = gutterChars > 0 ? Math.ceil(gutterChars * code.fontSize * MONO_CHAR_RATIO) : 0

  const renderLine = (line: CodeBlockLine, index: number): ReactNode => (
    <View
      // 行没有稳定 id（同一份代码重排后行序会变），用下标是这里唯一正确的 key
      key={index}
      style={styles.line}
    >
      {gutterWidth > 0 ? (
        // 对应旧版 markdown.css:388-398 `.md-code-block-lineno`：
        // width: 4ch / padding-right: .5em / text-align: right / color: label-caption
        <View testID={codeGutterId(index)} style={styles.gutter}>
          <RNText
            style={[
              styles.lineno,
              {
                width: gutterWidth,
                paddingRight: code.fontSize * 0.5,
                fontSize: code.fontSize,
                lineHeight: code.lineHeight,
                fontFamily: mono,
                color: tokens.color.labelCaption,
              },
            ]}
          >
            {/* 续行（`no === null`）留空 —— 不重复上一行的号，也不另起一号 */}
            {line.no === null ? '' : String(line.no)}
          </RNText>
        </View>
      ) : null}
      <RNText
        testID={codeLineId(index)}
        selectable
        numberOfLines={props.wrap ? undefined : 1}
        style={[
          styles.codeText,
          props.wrap ? null : styles.codeTextUnwrapped,
          {
            fontSize: code.fontSize,
            lineHeight: code.lineHeight,
            fontFamily: mono,
            color: tokens.color.text,
          },
        ]}
      >
        {line.text === '' ? ' ' : line.text}
      </RNText>
    </View>
  )

  return (
    <View
      testID={props.testID ?? CHAT_TOOL_IDS.codeToolbar}
      style={[
        styles.card,
        {
          // 对应旧版 markdown.css:332-341 `.md-code-block`：
          // background: markdown-code-block / border-radius: 12px（无描边）
          ...(isLiquidGlass ? { backgroundColor: tokens.scheme === 'dark' ? 'rgba(36, 36, 38, 0.76)' : 'rgba(250, 250, 250, 0.88)', ...liquidGlassRimStyle(tokens.scheme === 'dark', 'card') } : { backgroundColor: tokens.color.markdownCodeBlock }),
          borderRadius: tokens.radius.panel,
        },
      ]}
    >
      {/* 对应旧版 markdown.css:347-354 `.md-code-block-banner`：
          background: banner / display:flex / justify-content: space-between / 字号 xs-13 */}
      <View style={[styles.banner, { backgroundColor: tokens.color.markdownCodeBlockBanner }]}>
        <RNText numberOfLines={1} style={[styles.name, { fontFamily: mono, color: tokens.color.text }]}>
          {props.languageLabel}
        </RNText>
        <View style={styles.actions}>
          <ToolbarButton
            testID={CHAT_TOOL_IDS.codeLineNumbers}
            label={props.labels.lineNumbers}
            selected={props.showLineNumbers}
            onPress={props.onToggleLineNumbers}
          />
          <ToolbarButton
            testID={CHAT_TOOL_IDS.codeWrap}
            label={props.labels.wrap}
            selected={props.wrap}
            onPress={props.onToggleWrap}
          />
          <ToolbarButton
            testID={CHAT_TOOL_IDS.codeDownload}
            label={props.labels.download}
            icon="download"
            iconOnly
            onPress={props.onDownload}
          />
          <ToolbarButton
            testID={CHAT_TOOL_IDS.codeCopy}
            label={props.labels.copy}
            icon={copied ? 'check' : 'copy'}
            onPress={handleCopy}
          />
        </View>
      </View>
      {props.wrap ? (
        // 对应旧版 markdown.css:356-362 `.md-code-block > pre`：padding 16、white-space: pre-wrap
        <View style={styles.body}>{props.lines.map(renderLine)}</View>
      ) : (
        // 换行关掉时旧版切成 `white-space: pre` + `pre { overflow: auto }`（markdown.css:205-209 / :377-380），
        // RN 用横向 ScrollView 承担同一条「横向滚动」
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.body}>
          {props.lines.map(renderLine)}
        </ScrollView>
      )}
    </View>
  )
})

const styles = StyleSheet.create({
  card: { overflow: 'hidden' },
  // CodeBlock.module.css:1-7 `.container`
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: BANNER_PADDING_PX,
  },
  // CodeBlock.module.css:9-20 `.name`：12px/18px 等宽、单行省略（窄屏不把按钮挤出去）
  name: { marginLeft: NAME_MARGIN_LEFT_PX, fontSize: metrics.type.micro.fontSize, lineHeight: 18, flexShrink: 1 },
  // CodeBlock.module.css:23-31 `.actions`
  actions: { flexDirection: 'row', alignItems: 'center', gap: ACTION_GAP_PX, flexShrink: 0 },
  // CodeBlock.module.css:33-63 `.button`
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: BUTTON_CONTENT_GAP_PX,
    height: BUTTON_HEIGHT_PX,
    paddingHorizontal: BUTTON_PADDING_HORIZONTAL_PX,
    borderRadius: BUTTON_RADIUS_PX,
  },
  buttonLabel: { fontSize: metrics.type.caption.fontSize, lineHeight: 20 },
  // markdown.css:356-362 `.md-code-block > pre`
  body: { padding: CODE_PADDING_PX, flexDirection: 'column' },
  // markdown.css:382-386 `.md-code-block-line`
  line: { flexDirection: 'row', alignItems: 'flex-start' },
  gutter: { alignItems: 'flex-end' },
  codeText: { flex: 1 },
  // 换行关闭：代码列按内容宽铺开（旧版 white-space: pre）
  codeTextUnwrapped: { flexGrow: 0, flexShrink: 0 },
  lineno: { textAlign: 'right' },
})
