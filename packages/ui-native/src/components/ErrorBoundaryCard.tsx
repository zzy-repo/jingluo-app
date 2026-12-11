/**
 * 全局错误页卡片（复刻旧版 `src/app/ErrorBoundary.tsx:102-135` + `ErrorBoundary.module.css` 108 行）。
 *
 * 旧版结构照搬，一行不少：
 *   `.screen`（`:7-17`，铺满整屏、居中一张卡、可整屏滚动）
 *     └ `.card`（`:19-30`，宽 100% 上限 480、padding 24、1px 边、圆角 16、层 2 底色）
 *         ├ `.title`（`:32-36`）       「应用出错了」这类一句人话
 *         ├ `.description`（`:38-43`）  一段说明
 *         ├ `.detail`（`:45-61`）       原始报错，等宽 12/18，限高 96 内部滚动
 *         ├ `.actions`（`:63-68`）      两个动作：重载（primary）+ 复制诊断信息（outlined，= 本库 `secondary`）
 *         └ `.hint`（`:70-75`）         底部小字
 *
 * 只是"渲染卡片"：错误对象怎么变成标题 / 详情、复制成不成功后的文案切换，都由调用方
 * （旧版是 `ErrorScreen` 的 `copyState`）决定 —— 本组件不持业务状态，也不知道 i18n。
 *
 * 断点：旧版 `@media (max-width: 400px)`（`:77-95`）把屏内边距收到 16/12、卡片内边距收到 20/16、
 * 两个动作改成上下排（`gap: 10px`、各占 100% 宽）。这里用 `useWindowDimensions()` 判同一断点。
 *
 * 颜色全部走 tokens（`--dsw-alias-*` → `tokens.color.*`），不写任何字面 hex。
 */
import { ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native'

import { useTokens } from '../theme/useTokens.js'
import { Button } from './Button.js'
import type { Tokens } from '../theme/tokens.js'

import { pickTokens } from '../theme/tokens.js'
import { monoFontFamily } from '../theme/fontFamily.js'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

/**
 * 旧版 testID 原样保留（`ErrorBoundary.tsx:103` / `:107` / `:113` / `:121`），
 * E2E 与排障脚本靠这几串定位，改名等于断掉既有的排障路径。
 */
const ERROR_BOUNDARY_IDS = {
  screen: 'error-boundary',
  detail: 'error-boundary-detail',
  reload: 'error-boundary-reload',
  copy: 'error-boundary-copy',
} as const

/** 卡片宽度上限 480（`ErrorBoundary.module.css:22` `max-width: 480px`） */
const CARD_MAX_WIDTH = 480
/** 详情区最大高度 96（`:48` `max-height: 96px`） */
const DETAIL_MAX_HEIGHT = 96
/** 窄屏断点：`:77` `@media (max-width: 400px)`（含边界） */
const NARROW_MAX_WIDTH = 400

export interface ErrorBoundaryCardProps {
  readonly title: string
  readonly description?: string
  /** 原始报错（旧版只取 `name: message` 一行，见 `ErrorBoundary.tsx:88`） */
  readonly detail?: string
  readonly hint?: string
  /** 旧版 `.actions` 第一个按钮：`<Button size="m">`（primary 档），`ErrorBoundary.tsx:111-117` */
  readonly reload: { readonly label: string; readonly onPress: () => void }
  /** 旧版 `.actions` 第二个按钮：`<Button variant="outlined" size="m">`，`ErrorBoundary.tsx:118-131` */
  readonly copy: { readonly label: string; readonly onPress: () => void }
  /** 整屏测试 id，默认 `error-boundary` */
  readonly testID?: string
}

/** 标题 16px/24px/600：`ErrorBoundary.module.css:32-36`（`--ds-font-size-l` 在 theme.css 里没有定义，落 16px 兜底值） */
const titleType = { fontSize: metrics.type.body.fontSize, lineHeight: 24, fontWeight: '600' as const }

/** 说明 14px/22px：`--ds-font-size-m`（`theme.css:15`）+ `line-height: 22px`（`:41`）→ `tokens.type.ui` 同值 */
const descriptionType = (tokens: Tokens) => tokens.type.ui

/** 详情 / 提示 12px/18px：`ErrorBoundary.module.css:56-57`、`:73-74` → `tokens.type.micro` 同值 */
const microType = (tokens: Tokens) => tokens.type.micro

export function ErrorBoundaryCard(props: ErrorBoundaryCardProps) {
  const tokens = useTokens()
  const { width } = useWindowDimensions()
  const narrow = width <= NARROW_MAX_WIDTH
  return (
    /*
     * `.screen`（`ErrorBoundary.module.css:7-17`）：
     * `position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
     *  padding: 24px 20px; overflow-y: auto; background-color: --dsw-alias-bg-base;
     *  color: --dsw-alias-label-primary`。
     * RN 没有 `position: absolute; inset: 0` 的整屏语义（挂到哪一层由调用方决定，本组件只 `flex: 1`），
     * 整屏滚动用 ScrollView 的 `flexGrow: 1` 内容容器 + 居中实现同一效果。
     */
    <ScrollView
      testID={props.testID ?? ERROR_BOUNDARY_IDS.screen}
      accessibilityRole="alert"
      style={[styles.screen, { backgroundColor: tokens.color.bg }]}
      contentContainerStyle={[styles.screenContent, narrow ? styles.screenContentNarrow : null]}
    >
      {/*
       * `.card`（`:19-30`）：`box-sizing: border-box; width: 100%; max-width: 480px; padding: 24px;
       *  border: 1px solid --dsw-alias-border-l2; border-radius: 16px; background-color: --dsw-alias-bg-layer-2;
       *  overflow-wrap: anywhere; word-break: break-word`。
       * 窄屏（`:82-84`）`padding: 20px 16px`。
       */}
      <View
        style={[
          styles.card,
          narrow ? styles.cardNarrow : null,
          {
            borderColor: tokens.color.border,
            borderRadius: tokens.radius.lg,
            backgroundColor: tokens.color.bgElevated,
          },
        ]}
      >
        {/* `.title`（`:32-36`）16px/24px/600，颜色继承 `.screen` 的 label-primary */}
        <Text
          accessibilityRole="header"
          style={[titleType, { color: tokens.color.text }]}
        >
          {props.title}
        </Text>

        {/* `.description`（`:38-43`）：`margin-top: 8px`，label-secondary */}
        {props.description === undefined ? null : (
          <Text
            style={[
              descriptionType(tokens),
              styles.description,
              { color: tokens.color.textSecondary },
            ]}
          >
            {props.description}
          </Text>
        )}

        {/*
         * `.detail`（`:45-61`）：`display: block; max-height: 96px; margin-top: 16px; padding: 10px 12px;
         *  overflow: auto; border-radius: 8px; background-color: --dsw-alias-markdown-inline-code;
         *  color: --dsw-alias-label-tertiary; font-family: --ds-font-family-code; font-size: 12px;
         *  line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word`。
         * 「限高 + 内部滚动」在 RN 就是 maxHeight 的 ScrollView（`nestedScrollEnabled` 让 Android 内层
         * 也能滚，不被外层整屏滚动吃掉手势）。`white-space: pre-wrap` = 保留换行。
         */}
        {props.detail === undefined ? null : (
          <ScrollView
            testID={ERROR_BOUNDARY_IDS.detail}
            nestedScrollEnabled
            style={[
              styles.detail,
              {
                borderRadius: tokens.radius.item,
                backgroundColor: tokens.color.markdownInlineCode,
              },
            ]}
          >
            <Text
              selectable
              style={[
                microType(tokens),
                {
                  color: tokens.color.textMuted,
                  // `--ds-font-family-code`（`theme.css:19-22`）：RN 各平台只能给首个可用族
                  fontFamily: monoFontFamily,
                },
              ]}
            >
              {props.detail}
            </Text>
          </ScrollView>
        )}

        {/*
         * `.actions`（`:63-68`）：`display: flex; flex-wrap: wrap; gap: 12px; margin-top: 16px`。
         * 窄屏（`:86-94`）改上下排：`flex-direction: column; gap: 10px` + 每个按钮 `width: 100%`
         * （`Button` 的 `fullWidth`）。旧版两颗按钮都是 `size="m"`（36pt 视觉高度）。
         */}
        <View
          style={[
            styles.actions,
            narrow ? styles.actionsNarrow : null,
            { marginTop: tokens.space.lg },
          ]}
        >
          <Button
            testID={ERROR_BOUNDARY_IDS.reload}
            label={props.reload.label}
            size="m"
            fullWidth={narrow}
            onPress={props.reload.onPress}
          />
          <Button
            testID={ERROR_BOUNDARY_IDS.copy}
            label={props.copy.label}
            // 旧版 `variant="outlined"`（`Button.module.css:83-94`）= 本库的 `secondary`
            variant="secondary"
            size="m"
            fullWidth={narrow}
            onPress={props.copy.onPress}
          />
        </View>

        {/* `.hint`（`:70-75`）：`margin-top: 12px`，`--dsw-alias-label-caption`，12px/18px */}
        {props.hint === undefined ? null : (
          <Text
            style={[microType(tokens), styles.hint, { color: tokens.color.labelCaption }]}
          >
            {props.hint}
          </Text>
        )}
      </View>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  /** `.screen` 的盒子（`ErrorBoundary.module.css:8-14`；背景与文字色在渲染处按 tokens 给） */
  screen: { flex: 1 },
  /**
   * `.screen` 的居中与内边距（`:10-13`）：`align-items: center; justify-content: center; padding: 24px 20px`。
   * `flexGrow: 1` 是 ScrollView 里还原 `justify-content: center` 的必要条件。
   */
  screenContent: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: metrics.space.xl,
    paddingHorizontal: metrics.space.roomy,
  },
  /** 窄屏（`:77-80`）`padding: 16px 12px` */
  screenContentNarrow: { paddingVertical: metrics.space.lg, paddingHorizontal: metrics.space.md },
  /** `.card`（`:20-25`）：`width: 100%; max-width: 480px; padding: 24px; border: 1px solid` */
  card: {
    width: '100%',
    maxWidth: CARD_MAX_WIDTH,
    padding: metrics.space.xl,
    borderWidth: 1,
  },
  /** 窄屏（`:82-84`）`padding: 20px 16px` */
  cardNarrow: { paddingVertical: metrics.space.roomy, paddingHorizontal: metrics.space.lg },
  /** `.description`（`:39`）`margin-top: 8px` */
  description: { marginTop: metrics.space.sm },
  /** `.detail`（`:46-52`）：`max-height: 96px; margin-top: 16px; padding: 10px 12px;` */
  detail: {
    maxHeight: DETAIL_MAX_HEIGHT,
    marginTop: metrics.space.lg,
    paddingVertical: metrics.space.gap,
    paddingHorizontal: metrics.space.md,
  },
  /** `.detail` 的 `white-space: pre-wrap`（`:58`）在 RN 是 `<Text>` 的默认行为（保留换行），无需样式 */
  /** `.actions`（`:64-66`）：`flex-wrap: wrap; gap: 12px`（`margin-top` 在渲染处按 tokens 给） */
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  /** 窄屏（`:87-90`）：`flex-direction: column; gap: 10px` */
  actionsNarrow: { flexDirection: 'column', gap: 10 },
  /** `.hint`（`:71`）`margin-top: 12px` */
  hint: { marginTop: metrics.space.md },
})
