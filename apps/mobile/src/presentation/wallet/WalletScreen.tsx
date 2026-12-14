// WhaleFall UI V1: historical CSS coordinates in comments are provenance, not the new visual contract.
/**
 * WalletScreen：钱包整页（**样式真源** `src/components/consume/AccountConsume.module.css`，1323 行）。
 *
 * 复刻口径：把旧 CSS 每个属性值逐个搬进下面的 StyleSheet，颜色一律追到 `tokens`（alias 优先，
 * alias 里没有的落 `tokens.palette` 原始梯级）；每个样式块都标了「对应旧版 <文件>:<行号> <选择器>」。
 *
 * 版式来源（旧版是**内嵌在设置弹层里**的一页，所以行内距走 `.embedded` 那组覆盖）：
 *   · 页首一行 = 余额卡 + 付款入口（`.walletHead:783`，卡片底色/圆角由 `Settings.module.css:75-88` 的 `.card` 给）；
 *   · 卡密兑换 = 卡密列表（`.list:118` / `.item:128` / `.tail:147`）+ 输入与按钮（`.form:187` / `.input:194`）；
 *   · 反馈条 = `.feedback:221` 四档（`:232` ok / `:237` warn / `:242` error）；
 *   · 套餐 = `.plans:256` / `.plan:265` / `.planText:277` / `.planName:284` / `.planMeta:291` / `.hint:298`；
 *   · 邀请 = `.section:76` / `.sectionTitle:83` + 状态块（`.state:92` / `.stateText:102`）；
 *   · 消费记录 = `.rows:362` / `.rec:891` / `.recMain:898` / `.recName:902` / `.recTime:908` / `.recAmount:915`
 *     + `.divider:432` + 空态（`.empty:925` / `.emptyMain:934` / `.emptySub:940`）；
 *   · 订单状态标签 = `.chip:155` / `.chipUsed:165`（配色与 `.feedbackOk/Warn/Error` 同一组 token）。
 *
 * 四条结构上的保证（改动前后都不许破）：
 *   1. **不要求用户点兑现**：`redeem.kind === 'crediting'` 是「已经自动跑起来了」的样子
 *      （转圈 + 文案），界面上没有「开始兑现」按钮 —— 没有可点的入口，也就不会因为漏点而丢钱。
 *   2. **三态各有出路**：已到账给 `¥X` 轻提示；处理中给「处理中，稍后到账」+「去兑换」；
 *      失败给「去兑换」。任何一支都没有「自动重试」，重试必须由用户点。
 *      「去兑换」的行为是**把光标送进下面的兑换输入框**。
 *   3. **卡密只有遮罩形态**：屏幕渲染的是 `view.cardText`（`****3456`），原文根本进不来
 *      （VM 里已丢弃）。兑换输入框里用户自己敲的字只活在本地 `useState`，不落盘、不进日志；
 *      只在用户按下「兑换」时随 `onGoRedeem(cardInput)` 交给路由层提交，服务端受理后立刻清空。
 *   4. **订单区只有一个入口**：旧版的「消费记录」就长在本页底部，所以这里不另开弹层；
 *      标题旁的「刷新」重新拉一次余额与订单。
 *
 * 端口未接线（`redeemWired === false`）时，兑换按钮置灰并如实写出原因 —— 不伪造到账、不伪造处理中。
 *
 * ── D-014：「购买」是**独立的一屏**，不是卡密页里的一段 ────────────────────────────────
 *
 * 基准（`src/components/consume/BuyTab.tsx` + `AccountConsumePage.tsx:852-862`+`walletPayFlow.ts:20`）：
 *
 * ```
 * 我的钱包 L3 ──去支付 ›──▶ 购买 L4 ──前往购买──▶ 联动小铺收款页（外链）
 *   └ 我的卡密（兑换卡密 + 我的卡密列表）不是购买入口，页内没有「购买」区块
 * ```
 *
 * 购买页整屏只有三样东西，逐字对齐基准：
 *   ① 说明「将在新标签页打开联动小铺收款页；付款后切回本页，会自动查单并兑换卡密。」
 *      （原生端换 `oursPayHint`：App 内打开、关掉页面就回到这里）；
 *   ② 灰底 `state` 块里一句「套餐列表已下架，点「前往购买」到联动小铺页面选购即可。」；
 *   ③ 一颗**恒定存在**的主按钮 `前往购买`（`data-testid=account-consume-buy-open`）。
 *
 * 关键点：**套餐下架是正常态**（基准 #331 之后原产品不再请求 `/api/plans`），所以这颗按钮
 * 的下发条件只有「这一屏在渲染」，唯一禁用条件是「正在取收款页」（`payBusy`）——
 * 不许再挂在「有没有套餐行」上（那正是 D-014：文案在指路、控件永不出现）。
 * 自造「暂无套餐」这类文案一律不写：下架态基准给的就是上面那句。
 */
import { presentation } from '@jingluo/design-tokens/presentation'
import type { ComponentRef, ReactNode } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'

import { Button, contentColumnStyle, IconChevronRightOutline14, IconDataOutline16, IconDocumentOutline16, isDomHost, liquidGlassRimStyle, testId, useGlassControlSheen, useTokens, useUiTheme } from '@jingluo/ui-native'
import type { Tokens } from '@jingluo/ui-native'

import { useSettingsSheetScrollBinding } from '@jingluo/ui-native/settings'
import { SettingsPageFrame } from '../settings/SettingsPageFrame.js'
import { WALLET_IDS, walletCopyCardId, walletOrderRowId } from '@jingluo/ui-native/testIDs'
import {
  hasWalletDiagnostic,
  type OrderStatusTone,
  type PayReturnPollingState,
  type RedeemUiState,
  type WalletDiagnosticPayload,
  type WalletScreenView,
} from './walletViewModel.js'
import { HistoryView, type HistoryState } from './HistoryView.js'
import { SourceSheet } from './SourceSheet.js'

import { pickTokens } from '@jingluo/ui-native'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

/**
 * 卡片圆角 13 / 横向内距 16：**不在本模块文件里**，出处是设置面板的卡片本体
 * `src/components/settings/Settings.module.css:75-82` `.card`
 * （`padding: 0 16px; border-radius: 13px; background-color: var(--dsw-alias-bg-layer-2)`）。
 * 旧版这一页是内嵌在设置弹层里渲染的，卡片就由设置面板给，`.balance:753` 自己只留 `padding: 16px 0`。
 */
const CARD_RADIUS = presentation.cardRadius

/** `.item:128` / `.plan:265` / `.state:92` 等的 10px 圆角：`tokens.radius.md`（=10） */
const RADIUS_10 = 10

/**
 * 状态标签 / 反馈条的配色：**四档，全部取旧版同一组 token**
 *   · neutral → `.chip:155`（底 interactive-bg-hover / 字 label-secondary）
 *   · ok      → `.chipUsed:165` + `.feedbackOk:232`（`--dsw-static-green-100` / `-green-900`）
 *   · warn    → `.feedbackWarn:237`（`--dsw-static-amber-100` / `-amber-900`）
 *   · danger  → `.feedbackError:242`（底 interactive-bg-hover-danger / 字 state-error-primary）
 */
const toneLook = (tokens: Tokens, tone: OrderStatusTone): { readonly bg: string; readonly fg: string } => {
  const isLiquid = tokens.uiTheme === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  if (isLiquid) {
    switch (tone) {
      case 'ok':
        return {
          bg: isDark ? 'rgba(78, 209, 126, 0.14)' : 'rgba(34, 197, 94, 0.10)',
          fg: tokens.color.ok,
        }
      case 'warn':
        return {
          bg: isDark ? 'rgba(247, 173, 49, 0.14)' : 'rgba(221, 134, 41, 0.10)',
          fg: tokens.color.warning,
        }
      case 'danger':
        return {
          bg: isDark ? 'rgba(242, 90, 90, 0.14)' : 'rgba(229, 57, 53, 0.09)',
          fg: tokens.color.danger,
        }
      case 'neutral':
      default:
        return {
          bg: isDark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.045)',
          fg: tokens.color.textSecondary,
        }
    }
  }
  switch (tone) {
    case 'ok':
      return { bg: tokens.palette.green100, fg: tokens.palette.green900 }
    case 'warn':
      return { bg: tokens.palette.amber100, fg: tokens.palette.amber900 }
    case 'danger':
      return { bg: tokens.color.hoverDanger, fg: tokens.color.danger }
    case 'neutral':
    default:
      return { bg: tokens.color.interactiveHover, fg: tokens.color.textSecondary }
  }
}

/**
 * 兑现区块：三态各说各的话，且都给出路。
 *
 * 形态照旧版四个 `.feedback` 档（`:221` / `:232` / `:237` / `:242`）——
 * 到账是绿底、处理中是中性底、失败是浅红底，出路按钮放在 `.feedbackActions:247`（`margin-top: 8px`）。
 */
const RedeemBlock = (props: {
  readonly redeem: RedeemUiState
  readonly t: (key: string) => string
  readonly redeemWired: boolean
  /** 「去兑换」：把光标送进下面的兑换输入框（旧版也是回到同一个输入框重填） */
  readonly onFocusRedeemInput: () => void
  readonly onDiagnosticAction?: (diag: WalletDiagnosticPayload) => void
  readonly hasFeedbackCallback?: boolean
}): ReactNode => {
  const tokens = useTokens()
  const { redeem, t } = props
  if (redeem.kind === 'idle') {
    return null
  }
  const needManual = redeem.kind === 'processing' || redeem.kind === 'error' || redeem.kind === 'needs-manual-confirm'
  const diag: WalletDiagnosticPayload | null =
    redeem.kind === 'error' || redeem.kind === 'needs-manual-confirm'
      ? {
          requestId: redeem.requestId ?? null,
          orderId: redeem.orderId ?? null,
          errorKind: redeem.errorKind ?? null,
        }
      : null
  const showDiagnostic =
    diag !== null &&
    props.onDiagnosticAction !== undefined &&
    (hasWalletDiagnostic(diag) || (redeem.kind === 'needs-manual-confirm' && props.hasFeedbackCallback === true))
  const look = toneLook(
    tokens,
    redeem.kind === 'credited' ? 'ok' : redeem.kind === 'processing' ? 'warn' : 'danger',
  )
  return (
    <View
      testID={WALLET_IDS.redeemBlock}
      style={[styles.feedback, { borderRadius: RADIUS_10, backgroundColor: look.bg }]}
    >
      <Text testID={WALLET_IDS.redeemNotice} selectable style={[styles.feedbackText, { color: look.fg }]}>
        {redeem.kind === 'credited'
          ? t(redeem.noticeKey).replace('{amount}', redeem.amountText ?? '')
          : t(redeem.noticeKey)}
      </Text>
      {needManual ? (
        <View style={styles.feedbackActions}>
          <Button
            testID={WALLET_IDS.goRedeem}
            label={t('wallet.goRedeem')}
            variant="secondary"
            size="m"
            disabled={!props.redeemWired}
            accessibilityHint={props.redeemWired ? undefined : t('wallet.redeemUnwired')}
            onPress={props.onFocusRedeemInput}
          />
          {showDiagnostic && diag !== null ? (
            <Button
              testID={WALLET_IDS.redeemDiagnostic}
              label={props.hasFeedbackCallback === true ? t('wallet.reportProblem') : t('wallet.copyDiagnostic')}
              variant="secondary"
              size="m"
              onPress={() => props.onDiagnosticAction?.(diag)}
            />
          ) : null}
        </View>
      ) : null}
      {props.redeemWired ? null : (
        <Text selectable style={[styles.hint, styles.hintSpaced, { color: tokens.color.textMuted }]}>
          {t('wallet.redeemUnwired')}
        </Text>
      )}
    </View>
  )
}

const PayReturnStatusBlock = (props: {
  readonly reconcile: PayReturnPollingState
  readonly t: (key: string) => string
  readonly onRefresh: () => void
  readonly onDiagnosticAction?: (diag: WalletDiagnosticPayload) => void
  readonly hasFeedbackCallback?: boolean
}): ReactNode => {
  const tokens = useTokens()
  const { reconcile, t } = props
  const tone: OrderStatusTone =
    reconcile.status === 'settled'
      ? reconcile.outcome === 'paid'
        ? 'ok'
        : 'danger'
      : 'warn'
  const look = toneLook(tokens, tone)

  let message = ''
  if (reconcile.status === 'checking') {
    message = t('wallet.payReturnChecking')
      .replace('{attempt}', String(reconcile.attempt))
      .replace('{max}', String(reconcile.maxAttempts))
  } else if (reconcile.status === 'settled') {
    message = reconcile.outcome === 'paid' ? t('wallet.payReturnConfirmed') : t('wallet.payReturnFailed')
  } else {
    message = t('wallet.payReturnStillPending')
  }

  const diag: WalletDiagnosticPayload | null =
    reconcile.status === 'still-pending'
      ? {
          requestId: reconcile.requestId ?? null,
          orderId: reconcile.orderId ?? null,
          errorKind: reconcile.errorKind ?? 'pay_return_still_pending',
        }
      : reconcile.status === 'settled' && reconcile.outcome === 'failed'
        ? {
            orderId: reconcile.orderId ?? null,
            errorKind: 'pay_return_failed',
          }
        : null

  const showDiagnostic =
    diag !== null &&
    props.onDiagnosticAction !== undefined &&
    (props.hasFeedbackCallback === true || hasWalletDiagnostic(diag))
  const showRefresh = reconcile.status === 'still-pending'

  return (
    <View
      testID={WALLET_IDS.payReturnStatus}
      accessibilityRole="alert"
      style={[styles.feedback, { borderRadius: RADIUS_10, backgroundColor: look.bg }]}
    >
      <Text selectable style={[styles.feedbackText, { color: look.fg }]}>
        {message}
      </Text>
      {showRefresh || showDiagnostic ? (
        <View style={styles.feedbackActions}>
          {showRefresh ? (
            <Button
              testID={WALLET_IDS.payReturnRefresh}
              label={t('wallet.refresh')}
              variant="secondary"
              size="m"
              onPress={props.onRefresh}
            />
          ) : null}
          {showDiagnostic && diag !== null ? (
            <Button
              testID={WALLET_IDS.payReturnDiagnostic}
              label={props.hasFeedbackCallback === true ? t('wallet.reportProblem') : t('wallet.copyDiagnostic')}
              variant="secondary"
              size="m"
              onPress={() => props.onDiagnosticAction?.(diag)}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  )
}

/** 订单状态标签：`.chip:155`（中性）/ `.chipUsed:165`（已到账） */
const OrderChip = (props: {
  readonly text: string
  readonly tone: OrderStatusTone
}): ReactNode => {
  const tokens = useTokens()
  const look = toneLook(tokens, props.tone)
  return (
    <View style={[styles.chip, { borderRadius: tokens.radius.pill, backgroundColor: look.bg }]}>
      <Text style={[styles.chipText, { color: look.fg }]} numberOfLines={1}>
        {props.text}
      </Text>
    </View>
  )
}

export interface WalletScreenProps {
  readonly view: WalletScreenView
  /** i18n 取值函数：文案真源在 `src/i18n/fragments/w14-03.ts` + `src/i18n/zh.ts` 的 `ours*` 段 */
  readonly t: (key: string) => string
  readonly onRecharge: () => void
  /** 订单区「刷新」：重新拉一次余额与订单（旧版的消费记录就长在本页底部，没有第二个入口） */
  readonly onOpenTransactions: () => void
  /**
   * 提交用户刚敲的卡密 —— **参数就是输入框里的原文**（trim 由路由层做）。
   * 返回 `true` = 服务端已受理 → 清空输入框；`false` = 没受理 → 卡密留在框里可改可重试。
   */
  readonly onGoRedeem: (cardNo: string) => Promise<boolean>
  readonly onDismissToast: () => void
  /** 兑换请求进行中：输入框与按钮一起禁用，防止连点开出两笔 */
  readonly redeemBusy: boolean
  /** 兑换网关是否接线 */
  readonly redeemWired: boolean
  /**
   * 卡密区「去登录」出口（基准 `MyCardsTab.tsx:306` 的 `onNeedLogin`）。
   * 卡密列表走 JWT，未登录时**唯一的出路是去登录，不是重试**；不给这个回调就不画那颗按钮。
   */
  readonly onRequestLogin?: () => void
  /**
   * 正在取收款页地址 / 正在打开收款页：购买页那颗「前往购买」按基准换成「正在获取收款页…」并禁用
   * （基准 `BuyTab.tsx:186,197`：`payBusy` 是这条按钮**唯一**的禁用条件）。
   * 省略 = 没有付款在飞（`dev/preview` 这类孤立挂载点不必为它补参数）。
   */
  readonly payBusy?: boolean
  /**
   * 余额显示 `—` 时的原因说明（未登录 / 服务未接通）。`null` = 无需说明
   * （余额读到了，或读不到登录态而不猜）。不给这一句的话，用户对着横杠只能猜。
   */
  readonly balanceHint?: string | null
  /**
   * 「历史消费」页的状态（基准 `src/components/consume/HistoryView.tsx` 的四态：
   * loading / failed / empty / rows）。
   *
   * 省略 = **空态**（不是「没有这一页」）：没有数据就画空态，绝不画 `¥0.00` /
   * `undefined` / `NaN`。空态两行文案来自 `accountConsumeHistoryEmpty` /
   * `accountConsumeHistoryEmptyHint`（基准 `HistoryView.tsx` 同一对 key）。
   *
   * 数据装配在路由层（`app/(screen)/wallet.tsx`），本屏只渲染 —— 与 `QuotaPanel`
   * 「只做 UI，接业务是路由层的事」同一分层纪律。
   */
  /**
   * 「模型来源」sheet（基准 `src/components/consume/SourceSheet.tsx`，四档渠道选择）。
   *
   * 端口未接线（`sourceWired === false`）时入口行不渲染——不伪造一个点了没反应的入口。
   * `onSourceConfigured` 由路由层给：关 sheet + 跑一次连通性测试（与设置页同一个出口）。
   */
  readonly onOpenSourceSheet?: () => void
  /**
   * 当前登录态（由路由层注入，传给 SourceSheet；未提供则视为未登录）。
   * 与 presentation 层「不直接访问 service 层」约定一致。
   */
  readonly authenticated?: boolean
  readonly historyState?: HistoryState
  /** 点击某条购卡记录的「复制卡密」按钮（按 orderId 由路由层从内存读取原文复制，绝不进 ViewModel） */
  readonly onCopyCardOrder?: (orderId: string) => void
  /** 点「我的卡密」子页时通知路由层执行一次只读回查（刷新购卡记录与余额，零自动兑换） */
  readonly onOpenCards?: () => void
  /** 诊断导出出口：复制脱敏诊断摘要或唤起外部反馈弹窗 */
  readonly onDiagnosticAction?: (diag: WalletDiagnosticPayload) => void
  /** 外部是否注入了反馈打开回调（决定按钮文案显示「反馈问题」还是「复制诊断码」） */
  readonly hasFeedbackCallback?: boolean
  readonly headerNotice?: ReactNode
}

const WalletSheetScrollView = (props: {
  readonly page: string
  readonly testID: string
  readonly children: ReactNode
}): ReactNode => {
  const sheetScroll = useSettingsSheetScrollBinding()
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const bg = isLiquidGlass ? 'transparent' : tokens.color.sidebarFill
  return (
    <ScrollView
      key={props.page}
      testID={props.testID}
      style={sheetScroll.fitContent ? { flexGrow: 0, flexShrink: 1, backgroundColor: bg } : { flex: 1, backgroundColor: bg }}
      scrollEnabled={sheetScroll.scrollEnabled}
      overScrollMode={sheetScroll.overScrollMode}
      bounces={sheetScroll.bounces}
      nestedScrollEnabled
      scrollEventThrottle={sheetScroll.scrollEventThrottle}
      onLayout={sheetScroll.onLayout}
      onContentSizeChange={sheetScroll.onContentSizeChange}
      onScroll={sheetScroll.onScroll}
      contentContainerStyle={[styles.page, contentColumnStyle, props.page !== 'home' && { gap: 12 }]}
      keyboardShouldPersistTaps="handled"
    >
      {props.children}
    </ScrollView>
  )
}

export const WalletScreen = (props: WalletScreenProps): ReactNode => {
  const { view, t } = props
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const paySheen = useGlassControlSheen(isDark, 'tinted')
  const cardRadius = isLiquidGlass ? 24 : CARD_RADIUS
  const cardSurface = isLiquidGlass ? { backgroundColor: isDark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(255, 255, 255, 0.94)', ...liquidGlassRimStyle(isDark, 'card') } : { backgroundColor: tokens.color.bgElevated }
  /** 兑换输入框：只活在本次页面里，不落盘、不进日志；按下「兑换」才交给路由层提交 */
  const [page, setPage] = useState<'home' | 'cards' | 'history' | 'pay'>('home')
  const [focusRedeem, setFocusRedeem] = useState(false)
  const backToHome = useCallback(() => setPage('home'), [])
  const [cardInput, setCardInput] = useState('')
  /** `.input:focus`（`:207`）的 2px 焦点环：RN 没有 `:focus`，用 onFocus/onBlur 记一个布尔 */
  const [inputFocused, setInputFocused] = useState(false)
  /** 「模型来源」sheet 的开关（基准 `AccountConsumePage.tsx:SourceSheet` 同一控制位） */
  const [sourceSheetOpen, setSourceSheetOpen] = useState(false)
  /** 「去兑换」要能把光标送进输入框：输入框自己是唯一持有 ref 的地方 */
  const redeemInputRef = useRef<ComponentRef<typeof TextInput>>(null)
  useEffect(() => {
    if (page === 'cards' && focusRedeem) {
      redeemInputRef.current?.focus()
      setFocusRedeem(false)
    }
  }, [page, focusRedeem])
  const canRedeem = props.redeemWired && cardInput.trim() !== '' && !props.redeemBusy
  /** 购买页那颗按钮的唯一禁用条件（基准 `BuyTab.tsx:186`）；省略参数 = 没有付款在飞 */
  const payBusy = props.payBusy === true

  /**
   * 三个下级页的标题（与行文案同一批词条，不新写中文）：购买页用基准的 `oursPayTitle`（`购买`）。
   * 基准里这一层只有「‹ 返回」+ 副标题，标题由设置容器居中给。
   */
  const titleKey =
    page === 'home'
      ? 'wallet.title'
      : page === 'cards'
        ? 'wallet.myCards'
        : page === 'history'
          ? 'wallet.transactions'
          : 'oursPayTitle'

  return (
    /*
     * 钱包屏挂在 `(main)` 的透明蒙版栈里（`apps/mobile/app/(main)/_layout.tsx`），底色走
     * `SettingsPageFrame` 的缺省归属 `transparent` —— 自己不铺不透明底，否则会把外层的蒙版和
     * 背后的聊天页一起盖死（Issue #195）。
     * 基准同形：`92b87a24:src/components/consume/AccountConsumePage.tsx:730-736` 是设置弹层里的 L2 页，
     * 文件头第 1 条「不自带外壳：没有 `Modal`、没有遮罩」。
     */
    <SettingsPageFrame contentKey={page} contentDirection={page === 'home' ? -1 : 1} title={t(titleKey)} onLocalBack={page === 'home' ? undefined : backToHome}>
    <WalletSheetScrollView page={page} testID={WALLET_IDS.screen}>
      {props.headerNotice}
      {page === 'home' ? <>

      {/* ── 页首一行：余额卡 + 付款入口（`.walletHead:783`；卡片本体来自设置面板 `.card`） ── */}
      <View style={[styles.card, { borderRadius: cardRadius, ...cardSurface }]}>
        <View style={styles.walletHead}>
          {/* 余额：`.balance:753`（`padding: 16px 0`、透明底、无圆角）+ `.balanceKey:760` + `.balanceValue:766` */}
          <View testID={WALLET_IDS.balanceCard} style={styles.balance}>
            <Text style={[styles.balanceKey, { color: tokens.color.textSecondary }]}>{t('wallet.balance')}</Text>
            <View style={styles.balanceRow}>
              <Text testID={WALLET_IDS.balanceAmount} accessibilityLabel={`${view.balance.amountText} ${t(view.balance.unitKey)}`} style={[styles.balanceValue, { color: tokens.color.text }]}>
                {view.balance.amountText}
              </Text>
            </View>
            {/* 余额横杠下面**不再有说明文字**（#144 验收第 4 条）：基准 `walletHeaderView.ts:49-57`
                的三态只有 `…` / `—` / `¥x.xx`，未登录时静默显示 `—`。原来那句
                「余额需要登录后才能读取：去设置›账户与消费›账号 登录，再回来刷新」是未经授权新增。
                `balanceHint` 这个 prop 仍留在接口上：路由 `app/(screen)/wallet.tsx:204` 还在传它，
                而那个文件不在本单的写入范围 —— 接口先不动，只停掉渲染。 */}
          </View>

          {/* 付款入口：`.walletPay:800`（轻量「蓝字 + ›」，40px 触控高、贴右、12px 圆角）
              D-014：点它**只换页**到「购买」L4（基准 `walletPayFlow.ts:20` 的 `WALLET_PAY_ENTRY_PAGE = 'buy'`），
              真正取收款页地址 + 打开外链的是那一页里的「前往购买」，不是这里。 */}
          <Pressable
            testID={WALLET_IDS.recharge}
            accessibilityRole="button"
            onPress={() => setPage('pay')}
            style={({ pressed }) => [
              styles.walletPay,
              isLiquidGlass
                ? [
                    {
                      borderRadius: tokens.radius.pill,
                      minHeight: 38,
                      paddingHorizontal: 14,
                      overflow: 'hidden',
                      backgroundColor: pressed
                        ? (isDark ? 'rgba(255, 255, 255, 0.20)' : 'rgba(0, 0, 0, 0.12)')
                        : (isDark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(0, 0, 0, 0.072)'),
                    },
                    liquidGlassRimStyle(isDark, 'active'),
                  ]
                : [
                    { borderRadius: tokens.radius.panel },
                    pressed ? { backgroundColor: tokens.color.interactiveHover } : null,
                  ],
            ]}
          >
            {isLiquidGlass ? paySheen : null}
            <Text style={[styles.walletPayText, { color: isLiquidGlass ? tokens.color.text : tokens.color.brandText, fontWeight: isLiquidGlass ? '600' : '400' }]}>
              {t(view.balance.rechargeKey)}
            </Text>
            {/* `.walletPayChevron:823`：箭头是 `margin-left: 4px` 的一个字符，不是图标 */}
            <Text style={[styles.walletPayChevron, { color: isLiquidGlass ? tokens.color.textSecondary : tokens.color.brandText }]}>›</Text>
          </Pressable>
        </View>
      </View>

      <View style={[styles.card, { borderRadius: cardRadius, ...cardSurface }]}>
        {(['cards', 'history'] as const).map((target, index) => (
          <Pressable key={target} testID={target === 'cards' ? WALLET_IDS.openCards : WALLET_IDS.historyEntry} accessibilityRole="button"
            onPress={() => {
              setPage(target)
              if (target === 'cards') props.onOpenCards?.()
              if (target === 'history') props.onOpenTransactions()
            }}
            style={({ pressed }) => [styles.menuRow, pressed && { opacity: 0.65 }]}>
            {index === 0 ? <IconDocumentOutline16 size={20} color={tokens.color.textSecondary} /> : <IconDataOutline16 size={20} color={tokens.color.textSecondary} />}
            <View style={styles.menuBody}>
              {index === 0 ? null : <View style={[styles.menuDivider, { backgroundColor: tokens.color.borderSoft }]} />}
              <Text style={[styles.menuLabel, { color: tokens.color.text }]}>{t(target === 'cards' ? 'wallet.myCards' : 'wallet.transactions')}</Text>
              <IconChevronRightOutline14 size={14} color={tokens.color.labelCaption} />
            </View>
          </Pressable>
        ))}
        {props.onOpenSourceSheet ? (
          <>
            <View style={[styles.menuDivider, { backgroundColor: tokens.color.borderSoft }]} />
            <Pressable
              accessibilityRole="button"
              onPress={() => setSourceSheetOpen(true)}
              style={({ pressed }) => [styles.menuRow, pressed && { opacity: 0.65 }]}
            >
              <View style={styles.menuBody}>
                <Text style={[styles.menuLabel, { color: tokens.color.text }]}>{t('accountConsumeGroupSource')}</Text>
                <IconChevronRightOutline14 size={14} color={tokens.color.labelCaption} />
              </View>
            </Pressable>
          </>
        ) : null}
      </View>
      </> : null}

      <SourceSheet
        visible={sourceSheetOpen}
        onClose={() => setSourceSheetOpen(false)}
        onConfigured={() => { setSourceSheetOpen(false); props.onOpenSourceSheet?.() }}
        onNeedLogin={() => { props.onRequestLogin?.() }}
        authenticated={props.authenticated}
        t={t}
      />

      {/* 支付回跳对账状态条：核验中 / 已更新 / 超时提示（含刷新与诊断出口） */}
      {view.payReturnReconcile === null || view.payReturnReconcile === undefined || page === 'pay' ? null : (
        <PayReturnStatusBlock
          reconcile={view.payReturnReconcile}
          t={t}
          onRefresh={props.onOpenTransactions}
          onDiagnosticAction={props.onDiagnosticAction}
          hasFeedbackCallback={props.hasFeedbackCallback}
        />
      )}

      {/* 兑现状态与到账提示只属于「卡密 / 历史 / 钱包首页」那几屏；购买页（D-014）没有兑换语义，
          基准 `BuyTab` 里也没有这两块，所以这一屏不渲染它们 */}
      {page === 'pay' ? null : (
        <RedeemBlock
          redeem={view.redeem}
          t={t}
          redeemWired={props.redeemWired}
          onDiagnosticAction={props.onDiagnosticAction}
          hasFeedbackCallback={props.hasFeedbackCallback}
          onFocusRedeemInput={() => {
            if (page === 'cards') {
              redeemInputRef.current?.focus()
            } else {
              setFocusRedeem(true)
              setPage('cards')
              props.onOpenCards?.()
            }
          }}
        />
      )}

      {/* 到账轻提示：`.feedbackOk:232`（绿底绿字），点一下关掉 */}
      {view.toast === null || page === 'pay' ? null : (
        <Pressable
          testID={WALLET_IDS.toast}
          accessibilityRole="alert"
          onPress={props.onDismissToast}
          style={[
            styles.feedback,
            isLiquidGlass
              ? [
                  {
                    borderRadius: 18,
                    backgroundColor:
                      view.toast.kind === 'credited'
                        ? (isDark ? 'rgba(78, 209, 126, 0.14)' : 'rgba(34, 197, 94, 0.10)')
                        : (isDark ? 'rgba(255, 255, 255, 0.065)' : 'rgba(255, 255, 255, 0.94)'),
                  },
                  liquidGlassRimStyle(isDark, 'card'),
                ]
              : { borderRadius: RADIUS_10, backgroundColor: tokens.palette.green100 },
          ]}
        >
          <Text
            style={[
              styles.feedbackText,
              {
                color: isLiquidGlass
                  ? (view.toast.kind === 'credited' ? tokens.color.ok : tokens.color.textSecondary)
                  : tokens.palette.green900,
              },
            ]}
          >
            {view.toast.kind === 'credited'
              ? t(view.toast.textKey).replace('{amount}', view.toast.amountText)
              : t(view.toast.textKey)}
          </Text>
        </Pressable>
      )}

      {page === 'cards' ? <>
      {/* ── 卡密兑换：`.section:76` 标题 + `.list:118` 卡密列表 + `.form:187` 输入与按钮 ── */}
      <View style={[styles.card, { borderRadius: cardRadius, ...cardSurface }]}>
        <View style={styles.cardBody}>
          {/* 小标题：基准是 `t('consumeRedeemTitle')` =「兑换卡密」（`MyCardsTab.tsx:252`）。
              本屏原先取的是 `oursRedeemTitle`（=「卡密兑换」），词序与基准相反 —— 按基准逐字改。
              i18n 里两条键都在（`consumeRedeemTitle` 是基准同名键，全文逐字一致），所以只换引用，不新造文案。 */}
          <Text style={[styles.sectionTitle, { color: tokens.color.textSecondary }]}>{t('consumeRedeemTitle')}</Text>

          {/* 加载失败态（#144 差异 c）：基准 `MyCardsTab.tsx:296-313` 的同一块 —— 灰底圆角块 +
              一句 `t(error.i18nKey)` + `重试`（**只在 `error.retryable` 时**出现）。
              块内样式与基准 `.state:92-100` / `.stateText:102-108` / `.stateActions:110-115` 对齐；
              重试 id 沿用基准字面量 `account-consume-cards-retry`（改一个字母就失去双侧对照）。 */}
          {view.cardsError === null ? null : (
            <View
              testID={WALLET_IDS.cardsError}
              style={[styles.state, isLiquidGlass ? { borderRadius: 16, backgroundColor: isDark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(0, 0, 0, 0.035)', ...liquidGlassRimStyle(isDark, 'control') } : { borderRadius: RADIUS_10, backgroundColor: tokens.color.interactiveHover }]}
            >
              <Text
                testID={WALLET_IDS.cardsErrorText}
                selectable
                style={[styles.stateText, { color: tokens.color.textSecondary }]}
              >
                {t(view.cardsError.key)}
              </Text>
              {view.cardsError.retryable ||
              (view.cardsError.key === 'consumeErrUnauthorized' && props.onRequestLogin !== undefined) ? (
                <View style={styles.stateActions}>
                  {view.cardsError.retryable ? (
                    <Button
                      testID={WALLET_IDS.cardsRetry}
                      label={t('oursPurchasesRetry')}
                      variant="secondary"
                      size="m"
                      onPress={props.onOpenTransactions}
                    />
                  ) : null}
                  {/* 基准 `MyCardsTab.tsx:306-310`：`needLogin && onNeedLogin` 才画；
                      数据源是登录态，未登录时重试只会再拿一次 401。 */}
                  {view.cardsError.key === 'consumeErrUnauthorized' && props.onRequestLogin !== undefined ? (
                    <Button
                      testID={WALLET_IDS.cardsLogin}
                      label={t('sub2authLogin')}
                      variant="secondary"
                      size="m"
                      onPress={props.onRequestLogin}
                    />
                  ) : null}
                </View>
              ) : null}
            </View>
          )}

          {/* 卡密列表：旧版一行一张卡（`.item:128` 10/12 内距 + 1px border-l2 + 10px 圆角）。
              没有卡密时**什么都不画**（#144 差异 e）：这里原先自己加了一块灰底块回显
              `oursRedeemPlaceholder`（「输入卡密」），基准这一格是「订单列表的加载/错误/空态」，
              没有这种「把 placeholder 再说一遍」的空块。 */}
          {view.cardsError !== null || view.cardText === null ? null : (
            <View style={styles.list}>
              <View
                testID={WALLET_IDS.cardMasked}
                style={[styles.item, isLiquidGlass ? { borderRadius: 16, backgroundColor: isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.038)', ...liquidGlassRimStyle(isDark, 'control') } : { borderColor: tokens.color.border, borderRadius: RADIUS_10 }]}
              >
                {/* `.itemTop:138`：`flex-wrap` + `justify-content: space-between`，基线对齐 */}
                <View style={styles.itemTop}>
                  <Text selectable style={[styles.tail, { color: tokens.color.text }]}>
                    {view.cardText}
                  </Text>
                  <OrderChip text={t('wallet.cardMasked')} tone="neutral" />
                </View>
              </View>
            </View>
          )}

          {/* `.form:187`：`display:flex; flex-wrap:wrap; gap:8px`；输入框 `flex: 1 1 180px`。
              输入框的 placeholder / aria-label 取基准同名键（`MyCardsTab.tsx:263-264`）：
              基准是「请输入卡密」，本屏原先用 `oursRedeemPlaceholder`（=「输入卡密」），少了一个「请」。 */}
          <View style={styles.form}>
            <TextInput
              ref={redeemInputRef}
              testID={testId('wallet', 'redeemInput')}
              value={cardInput}
              onChangeText={setCardInput}
              onFocus={() => setInputFocused(true)}
              onBlur={() => setInputFocused(false)}
              editable={!props.redeemBusy}
              placeholder={t('consumeRedeemPlaceholder')}
              placeholderTextColor={tokens.color.textMuted}
              autoCapitalize="none"
              accessibilityLabel={t('consumeRedeemTitle')}
              style={[
                styles.input,
                {
                  minHeight: presentation.fieldHeight,
                  borderRadius: isLiquidGlass ? 16 : tokens.radius.item,
                  ...(isLiquidGlass
                    ? liquidGlassRimStyle(isDark, 'field', { focused: inputFocused })
                    : {
                        borderWidth: 1,
                        borderColor: inputFocused ? tokens.color.accent : 'transparent',
                        boxShadow: inputFocused ? `0 0 0 2px ${tokens.color.hoverAccent}` : undefined,
                      }),
                  backgroundColor: isLiquidGlass
                    ? (inputFocused
                        ? (isDark ? 'rgba(255, 255, 255, 0.098)' : '#ffffff')
                        : (isDark ? 'rgba(255, 255, 255, 0.065)' : 'rgba(0, 0, 0, 0.042)'))
                    : tokens.color.inputFill,
                  color: tokens.color.text,
                  fontSize: tokens.type.ui.fontSize,
                  lineHeight: tokens.type.ui.lineHeight,
                },
              ]}
            />
            {/* 旧版这里是一个 `Button size="m"`（36px，`theme.css:10-12` 的 `--ds-control-height-m`） */}
            <Button
              testID={testId('wallet', 'redeemSubmit')}
              label={t('oursRedeemAction')}
              busyLabel={t('oursRedeemBusy')}
              variant="primary"
              size="m"
              disabled={!canRedeem}
              busy={props.redeemBusy}
              accessibilityHint={props.redeemWired ? undefined : t('wallet.redeemUnwired')}
              onPress={() => {
                // 必须把 cardInput 交出去：不带参数的话，用户敲的卡密会被直接丢弃
                void props
                  .onGoRedeem(cardInput)
                  .then((accepted) => {
                    if (accepted) {
                      setCardInput('')
                    }
                  })
                  .catch(() => {
                    // 路由层已把失败文案放进提示条；这里不再重复弹错，卡密留在框里可重试
                  })
              }}
            />
          </View>

          {props.redeemWired ? null : (
            <Text selectable style={[styles.hint, { color: tokens.color.textMuted }]}>
              {t('wallet.redeemUnwired')}
            </Text>
          )}
        </View>
      </View>

      {/* 邀请返利区块已删除（#144 差异 d）：基准的卡密页**没有这一块**。
          基准的邀请面板只挂在「账号」L2 页（`AccountConsumePage.tsx:964` 的
          `data-testid="account-consume-invite"`，且 `signedIn === true` 才渲染）与
          `AccountPanel.tsx:189`；「填写邀请人」是那边的真功能（`inviteBindModel.ts`，#842），
          **不是**这一屏的东西。本屏原先那块「先领取凭据，再显示你的邀请码 + 绑定邀请码(disabled)」
          是我方塞进来的未授权新增，且按钮无端口、点了什么都不会发生 —— 按基准删掉，不搬去别处。 */}

      </> : null}
      {page === 'pay' ? <>
      {/* ── 购买 L4（基准 `BuyTab.tsx:188-201`：`.body:68` 里「说明」+「灰底 state 块 + 前往购买」） ──
          整屏只有这三样：说明（按平台取词）/ 下架态那一句 / 一颗恒定存在的 `前往购买`。
          **没有套餐网格**：基准 #331 之后原产品不再请求 `/api/plans`，下架就是正常态。 */}
      <View style={[styles.card, { borderRadius: cardRadius, ...cardSurface }]}>
        <View style={styles.payBody}>
          {/* `.hint:298`：12/18 label-tertiary。两端「在哪儿打开」不同：原生 App 内、Web 新标签页。
              判据是**宿主能力**（`isDomHost()`：宿主是不是浏览器 / RNW）而不是平台身份 ——
              浏览器里伪装成 `android` 身份的宿主同样在新标签页打开；真实 Web 构建仍走 Web 文案。 */}
          <Text selectable style={[styles.hint, { color: tokens.color.textMuted }]}>
            {t(isDomHost() ? view.buy.hintKeyWeb : view.buy.hintKeyNative)}
          </Text>
          {/* `.state:92`：灰底 10px 圆角块，`align-items: flex-start`；按钮在 `.stateActions:110` */}
          <View style={[styles.state, isLiquidGlass ? { borderRadius: 16, backgroundColor: isDark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(0, 0, 0, 0.035)', ...liquidGlassRimStyle(isDark, 'control') } : { borderRadius: RADIUS_10, backgroundColor: tokens.color.interactiveHover }]}>
            <Text selectable style={[styles.stateText, { color: tokens.color.textSecondary }]}>
              {t(view.buy.emptyKey)}
            </Text>
            <View style={styles.stateActions}>
              {/*
                基准 `BuyTab.tsx:197`：唯一禁用条件是 `payBusy`；点它 → 取收款页地址 → 打开外链。
                未登录时路由层的付款通道会如实回一句「去支付需要先登录…」（底部提示条），不静默禁用。
              */}
              <Button
                testID={WALLET_IDS.buyOpen}
                label={payBusy ? t(view.buy.busyKey) : t(view.buy.actionKey)}
                variant="primary"
                size="m"
                busy={payBusy}
                disabled={payBusy}
                onPress={props.onRecharge}
              />
            </View>
          </View>
        </View>
      </View>
      </> : null}
      {page === 'cards' ? <>
      {/* ── 购卡历史（基准口径：订单与卡密同属「我的卡密」这一层 `consume/MyCardsTab.tsx`） ── */}
      {view.orders.length > 0 ? (
        <View testID={WALLET_IDS.orderList} style={styles.list}>
          {view.orders.map((order) => (
            <View
              key={order.orderId}
              testID={walletOrderRowId(order.orderId)}
              style={[
                styles.item,
                isLiquidGlass
                  ? [
                      {
                        borderRadius: 16,
                        backgroundColor: isDark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(0, 0, 0, 0.038)',
                      },
                      liquidGlassRimStyle(isDark, 'control'),
                    ]
                  : {
                      borderRadius: RADIUS_10,
                      borderColor: tokens.color.border,
                    },
              ]}
            >
              <View style={styles.itemTop}>
                <Text selectable style={[styles.tail, { color: tokens.color.text }]}>
                  {order.cardTailText ?? `${t('wallet.orderId')} ${order.orderId}`}
                </Text>
                <OrderChip text={t(order.statusKey)} tone={order.tone} />
              </View>
              <Text style={[styles.recTime, { color: tokens.color.textSecondary }]}>
                {order.timeText ? `${order.payAmountText}   ${order.timeText}` : order.payAmountText}
              </Text>
              {order.canCopyCard && props.onCopyCardOrder !== undefined ? (
                <View style={styles.feedbackActions}>
                  <Button
                    testID={walletCopyCardId(order.orderId)}
                    label={t('oursPayRecordsCopyCard')}
                    variant="secondary"
                    size="s"
                    onPress={() => props.onCopyCardOrder?.(order.orderId)}
                  />
                </View>
              ) : null}
            </View>
          ))}
        </View>
      ) : (
        <View style={[styles.card, { borderRadius: cardRadius, ...cardSurface }]}>
          <View style={styles.cardBody}>
            <View testID={WALLET_IDS.emptyState} style={styles.empty}>
              <Text style={[styles.emptyMain, { color: tokens.color.text }]}>{t('wallet.empty')}</Text>
            </View>
          </View>
        </View>
      )}
      </> : null}
      {page === 'history' ? (
        /*
         * ── 历史消费 ────────────────────────────────────────────────────────────
         * 基准 `consume/AccountConsumePage.tsx:865-870`：`page === 'history'` 时渲染
         * `<HistoryView consume={consume} signedIn={...}/>` —— **同一屏内换页**，不引入新路由。
         * 这里照抄这个形态：接线前它是零引用的孤儿文件（`grep HistoryView` 在 base
         * `b9c0218` 上 0 命中），接线后由路由层喂四态进来。
         */
        <View
          testID={WALLET_IDS.historyPage}
          style={[styles.card, { borderRadius: cardRadius, ...cardSurface }]}
        >
          <View style={styles.cardBody}>
            <View style={styles.sectionHead}>
              <Text style={[styles.sectionTitle, { color: tokens.color.textSecondary }]}>{t('wallet.transactions')}</Text>
              <Button
                testID={testId('wallet', 'historyRefresh')}
                label={t('oursPurchasesRefresh')}
                variant="secondary"
                size="s"
                onPress={props.onOpenTransactions}
              />
            </View>
            <HistoryView t={t} state={props.historyState ?? { kind: 'empty' }} />
          </View>
        </View>
      ) : null}
    </WalletSheetScrollView>
    </SettingsPageFrame>
  )
}

const styles = StyleSheet.create({
  /**
   * 页面容器：对应旧版 `.main:322-338`（`padding: 0 0 8px`、列向）+ `.page:344-350`。
   * 卡片之间的 14px 来自设置面板 `Settings.module.css:84-86` `.pageBody > .card + .card { margin-top: 14px }`；
   * 横向 24px 是设置弹层自己的内边距（`.embedded` 注释 `:446-448`），本页内嵌时沿用。
   */
  page: { flexDirection: 'column', paddingHorizontal: presentation.sheetWalletGutter, paddingTop: 0, paddingBottom: metrics.space.xl, gap: 0 },
  /** 卡片本体（`Settings.module.css:75-82` `.card`：`padding: 0 16px` / radius 13 / bg-layer-2） */
  card: { paddingHorizontal: metrics.space.lg, overflow: 'hidden' },
  /** 卡片内容区纵向呼吸：`.body:68` 顶 12 + `.viewBody:957` 底 12 */
  cardBody: { paddingTop: metrics.space.md, paddingBottom: metrics.space.md, flexDirection: 'column', gap: 8 },
  /**
   * 购买页的正文容器：基准 `.body:68`（`display:flex; flex-direction:column; gap:12px;
   * min-width:0; padding: 12px 2px 4px`）—— 顶部 12、底部 4、块间 12，与 `.cardBody` 的 8 不同。
   */
  payBody: { paddingTop: metrics.space.md, paddingBottom: metrics.space.xs, flexDirection: 'column', gap: 12, minWidth: 0 },

  /** `.walletHead:783`：`flex-wrap: wrap; align-items: center; gap: 8px 12px; margin: 8px 0 4px` */
  walletHead: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: 12,
    rowGap: 8,
    marginTop: metrics.space.sm,
    marginBottom: metrics.space.xs,
  },
  /** `.balance:753` + `.walletHead .balance:792`（`flex: 1 1 auto; min-width: min-content; padding: 16px 0`） */
  balance: { flexGrow: 1, flexShrink: 1, flexBasis: 'auto', minWidth: 0, paddingVertical: metrics.space.lg },
  /** `.balanceKey:760`：`font-size: 13px; line-height: 18px`，色 label-secondary */
  balanceKey: { fontSize: metrics.type.caption.fontSize, lineHeight: 18 },
  /** 金额与单位同一基线（旧版 `.balanceValue:766` 是一整块，这里把单位后缀并进同一行） */
  balanceRow: { flexDirection: 'row', alignItems: 'baseline' },
  /** `.balanceValue:766`：`margin-top: 2px; font-size: 26px; font-weight: 600; line-height: 32px` + tabular-nums */
  balanceValue: { marginTop: metrics.space.xxs, fontSize: 26, fontWeight: '600', lineHeight: 34, fontVariant: ['tabular-nums'] },
  /** 单位后缀（不属于旧版结构，见 `.balanceValue` 注释）：比金额低两档，13/18 */
  menuRow: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: presentation.settingsRowHeight },
  menuBody: { flex: 1, alignItems: 'center', flexDirection: 'row', minHeight: presentation.settingsRowHeight, paddingVertical: metrics.space.gap, gap: 8 },
  menuLabel: { flex: 1, fontSize: metrics.type.body.fontSize, lineHeight: 22 },
  menuDivider: { position: 'absolute', top: 0, left: 0, right: 0, height: StyleSheet.hairlineWidth },
  /**
   * `.walletPay:800`：`flex: 0 0 auto; margin-left: auto; padding: 0 12px; min-height: 40px;
   * border: 0; border-radius: 12px; background: transparent; color: brand-text; font-size: 15px; line-height: 20px`
   */
  walletPay: { flexGrow: 0, flexShrink: 0, flexBasis: 'auto', marginLeft: 'auto', flexDirection: 'row', alignItems: 'center', minHeight: 44, paddingHorizontal: metrics.space.md },
  /** `.walletPay:800` 的字号档：`font-size: 15px; line-height: 20px; white-space: nowrap` */
  walletPayText: { fontSize: metrics.type.table.fontSize, lineHeight: 20 },
  /** `.walletPayChevron:823`：`margin-left: 4px; font-style: normal`（字号继承 15/20） */
  walletPayChevron: { marginLeft: metrics.space.xs, fontSize: metrics.type.table.fontSize, lineHeight: 20 },

  /** `.section:76`：`display:flex; flex-direction: column; min-width: 0` */
  section: { flexDirection: 'column', gap: 8, minWidth: 0 },
  /** `.sectionTitle:83`：`font-size: 13px; font-weight: 600`，色 label-secondary（行高取同档惯例 18） */
  sectionTitle: { fontSize: metrics.type.caption.fontSize, lineHeight: 18, fontWeight: '600' },
  /** 订单区标题行与小按钮并排：`justify-content: space-between` + `align-items: center` */
  sectionHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },

  /**
   * `.list:118`：`display:flex; flex-direction: column; gap: 8px; margin:0; padding:0; list-style:none`
   */
  list: { flexDirection: 'column', gap: 8, minWidth: 0 },
  /** `.item:128`：`flex-direction: column; gap: 6px; padding: 10px 12px; border: 1px solid border-l2; radius 10` */
  item: { flexDirection: 'column', gap: 6, minWidth: 0, paddingVertical: metrics.space.gap, paddingHorizontal: metrics.space.md, borderWidth: 1 },
  /** `.itemTop:138`：`flex-wrap: wrap; gap: 6px 8px; align-items: baseline; justify-content: space-between` */
  itemTop: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 8, rowGap: 6, alignItems: 'baseline', justifyContent: 'space-between', minWidth: 0 },
  /** `.tail:147`：等宽字体 / `font-size: 15px` / `letter-spacing: 0.04em`（15px × 0.04 = 0.6） */
  tail: { fontSize: metrics.type.table.fontSize, lineHeight: 22, letterSpacing: 0.6 },

  /** `.chip:155`：`padding: 2px 8px; border-radius: 999px; font-size: 12px; line-height: 18px` */
  chip: { flexGrow: 0, flexShrink: 0, flexBasis: 'auto', paddingVertical: metrics.space.xxs, paddingHorizontal: metrics.space.sm },
  /** `.chip:155` 的字号档：`font-size: 12px; line-height: 18px` */
  chipText: { fontSize: metrics.type.micro.fontSize, lineHeight: 18 },
  /** 订单行里的标签排（旧版没有这一格：`.rec:891` 只有「名称/时间/金额」三列，标签是新信息，贴左成一行） */
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: metrics.space.half },

  /** `.form:187`：`display:flex; flex-wrap: wrap; gap: 8px; min-width: 0` */
  form: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, minWidth: 0, alignItems: 'center' },
  /**
   * `.input:194`：`flex: 1 1 180px; min-width: 0; height: var(--ds-control-height-m); padding: 0 10px;
   * border: 1px solid border-l2; border-radius: 8px; background: bg-base; font-size: 14px`
   */
  input: { flexGrow: 1, flexShrink: 1, flexBasis: 180, minWidth: 0, paddingHorizontal: metrics.space.gap, borderWidth: 1 },

  /** `.feedback:221`：`padding: 10px 12px; border-radius: 10px; font-size: 14px; line-height: 22px` */
  feedback: { paddingVertical: metrics.space.gap, paddingHorizontal: metrics.space.md },
  /** `.feedback:221` 的字号档：`font-size: 14px; line-height: 22px` + `overflow-wrap: anywhere` */
  feedbackText: { fontSize: metrics.type.ui.fontSize, lineHeight: 22 },
  /** `.feedbackActions:247`：`display:flex; flex-wrap: wrap; gap: 8px; margin-top: 8px` */
  feedbackActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: metrics.space.sm },

  /**
   * `.plans:256` / `.plan:265` / `.planText:277` / `.planName:284` / `.planMeta:291` 已随 D-014 一并删除：
   * 基准的购买页（`BuyTab.tsx`）没有任何套餐网格 —— `#861` 起原产品不再请求 `/api/plans`，
   * 下架态只给一句「套餐列表已下架，点「前往购买」…」+ 一颗按钮。留着这几档样式等于留着
   * 「等端口接上就把 rows 填满」的旧思路，正是这颗按钮永不出现的由来。
   */
  /** `.hint:298`：`font-size: 12px; line-height: 18px`，色 label-tertiary */
  hint: { fontSize: metrics.type.micro.fontSize, lineHeight: 18 },
  /** `.hint` 在反馈条里的第二段（`.feedback` 内无 margin，这里补 8px 与 `.feedbackActions` 同档） */
  hintSpaced: { marginTop: metrics.space.sm },

  /** `.state:92`：`flex-direction: column; gap: 8px; align-items: flex-start; padding: 12px 14px; radius 10` */
  state: { flexDirection: 'column', gap: 8, alignItems: 'flex-start', paddingVertical: metrics.space.md, paddingHorizontal: metrics.space.tight },
  /** `.stateText:102`：`font-size: 14px; line-height: 22px`，色 label-secondary */
  stateText: { fontSize: metrics.type.ui.fontSize, lineHeight: 22 },
  /** `.stateActions:110`：`display:flex; flex-wrap: wrap; gap: 8px` */
  stateActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },

  /** `.rows:362`：`display:flex; flex-direction: column` */
  rows: { flexDirection: 'column' },
  /**
   * `.rec:891`：`display:flex; align-items: center; justify-content: space-between; padding: 13px 20px`。
   * `20px` 左右在 `.embedded` 语境下被收掉（`:448-460` 只管 row/ghead/divider，`.rec` 自带 20px 由卡片 16px 承接），
   * 这里按「卡片已给 16px 横向内距」取 0，纵向保留 13px。
   */
  rec: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 13 },
  /** `.recMain:898`：`min-width: 0`（可缩，长订单号允许断行） */
  recMain: { flexGrow: 1, flexShrink: 1, flexBasis: 'auto', minWidth: 0 },
  /** `.recName:902`：`font-size: 16px; line-height: 22px` + `overflow-wrap: anywhere` */
  recName: { fontSize: metrics.type.body.fontSize, lineHeight: 22 },
  /** `.recTime:908`：`margin-top: 2px; font-size: 13px; line-height: 18px`，色 label-secondary */
  recTime: { marginTop: metrics.space.xxs, fontSize: metrics.type.caption.fontSize, lineHeight: 18 },
  /** `.recAmount:915`：`flex-shrink: 0; margin-left: 10px; font-size: 16px; font-weight: 500; line-height: 22px` */
  recAmount: { flexShrink: 0, marginLeft: metrics.space.gap, fontSize: metrics.type.body.fontSize, lineHeight: 22, fontWeight: '500' },
  /** `.divider:432`：`height: 1px; margin-left: 20px`，色 border-l1（`.embedded:456` 把左缩进收成 0） */
  divider: { height: StyleSheet.hairlineWidth, marginLeft: 0 },

  /** `.empty:925`：`flex-direction: column; align-items: center; justify-content: center; padding: 48px 24px` */
  empty: { flexDirection: 'column', alignItems: 'center', justifyContent: 'center', paddingVertical: 48 },
  /** `.emptyMain:934`：`font-size: 15px; font-weight: 500; line-height: 22px` */
  emptyMain: { fontSize: metrics.type.table.fontSize, fontWeight: '500', lineHeight: 22, textAlign: 'center' },
  /** `.emptySub:940`：`margin-top: 6px; font-size: 13px; line-height: 18px`，色 label-secondary */
  emptySub: { marginTop: metrics.space.half, fontSize: metrics.type.caption.fontSize, lineHeight: 18, textAlign: 'center' },
})
