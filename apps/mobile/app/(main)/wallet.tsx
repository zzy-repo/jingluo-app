/** 移动端「钱包」路由：对接 `@jingluo/billing` 的 `WalletService` 与 `PurchasesService`。 */
import type { ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react'
import { AppState, Pressable, StyleSheet, Text, View } from 'react-native'

import {
  WalletScreen,
  WALLET_IDS,
  createWalletRuntimeDeps,
  createWalletState,
  formatBalanceYuanWithSymbol,
  hasWalletDiagnostic,
  isRedeemWired,
  reduceWallet,
  resolveSignedIn,
  subscribeWalletAccount,
  runWalletPayReturnWithBackoff,
  runWalletStartup,
  walletBuyLoginGateOf,
  walletCopy,
  walletScreenView,
  type PayReturnBackoffSignal,
  type WalletContainerLike,
  type WalletDiagnosticPayload,
  type WalletOrderInput,
  type WalletRuntimeDeps,
} from '../../src/presentation/wallet/index.js'
import type { HistoryGroupView, HistoryState } from '../../src/presentation/wallet/HistoryView.js'
import { runWalletPendingRedeemReconcile } from '../../src/presentation/wallet/walletRuntime.js'
import { Modal, useTokens } from '@jingluo/ui-native'
import { useRouter } from 'expo-router'
import { FeedbackSheet } from '../../src/presentation/settings/FeedbackSheet.js'
import { ForcedUpdateSessionBanner } from '../../src/presentation/chat/ForcedUpdatePrompt.js'
import { requestForcedUpdatePrompt } from '../../src/shell/forcedUpdatePrompt.js'
import { useShellRuntime } from '../../src/shell/providers.js'
import { isTranslationKey, translateUntrusted } from '../../../../src/i18n/index.js'
import { useSettings } from '../../../../src/services/settings.js'

/** 取词口径：`walletCopy` → i18n 公开入口 → 原样返回 key。 */
const useWalletT = (): ((key: string) => string) => {
  const locale = useSettings((state) => state.locale)
  return useMemo(
    () =>
      (key: string): string => {
        const local = walletCopy(key, locale)
        if (local !== null) {
          return local
        }
        return isTranslationKey(key) ? translateUntrusted(key) : key
      },
    [locale]
  )
}

const pad2 = (value: number): string => String(value).padStart(2, '0')

const formatTimestamp = (ms: number | null): string => {
  if (ms === null || !Number.isFinite(ms) || ms < 0) {
    return ''
  }
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) {
    return ''
  }
  return `${String(date.getFullYear())}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(
    date.getHours(),
  )}:${pad2(date.getMinutes())}`
}

const useOptionalForcedUpdate = (): boolean => {
  try {
    return useShellRuntime().updateGate.forced
  } catch {
    return false
  }
}

const useOptionalWalletContainer = (): WalletContainerLike | null => {
  try {
    const runtime = useShellRuntime()
    return (runtime.container ?? null) as WalletContainerLike | null
  } catch {
    return null
  }
}

export interface WalletRouteProps {
  readonly deps?: WalletRuntimeDeps
  /** 网页支付回跳信号（非空时触发退避对账刷新，0 次自动兑换） */
  readonly payReturnQuery?: string | null
  readonly payReturnNonce?: number
  /** 可选外部问题反馈入口；未注入时回退一键复制脱敏诊断摘要 */
  readonly onOpenFeedback?: (diagnostic: WalletDiagnosticPayload) => void
}

export default function WalletRoute(props: WalletRouteProps = {}): ReactNode {
  const router = useRouter()
  const t = useWalletT()
  const tokens = useTokens()
  const container = useOptionalWalletContainer()
  const forcedUpdate = useOptionalForcedUpdate()
  // 登录态：余额 `—` 要能区分「未登录」与「服务没接通」，这件事的权威在账号服务快照里。
  // 除此之外本页不从容器自取任何服务（余额/订单/兑换都走下面的 `createWalletRuntimeDeps`）。
  const subscribeAccount = useCallback((listener: () => void) => subscribeWalletAccount(container, listener), [container])
  const readSignedIn = useCallback(() => resolveSignedIn(container), [container])
  const signedIn = useSyncExternalStore(subscribeAccount, readSignedIn, readSignedIn)

  const deps = useMemo<WalletRuntimeDeps>(
    () => props.deps ?? createWalletRuntimeDeps(container),
    [container, props.deps],
  )

  const [state, dispatch] = useReducer(reduceWallet, undefined, () => {
    const initial = deps.readInitialBalance?.()
    return initial === null || initial === undefined
      ? createWalletState()
      : createWalletState({
          balanceUsd: initial.balanceUsd,
          balanceUpdatedAtMs: initial.balanceUpdatedAtMs,
        })
  })
  const view = walletScreenView(state, formatTimestamp)
  const redeemWired = isRedeemWired(deps)

  const [openingPay, setOpeningPay] = useState(false)
  const [payNotice, setPayNotice] = useState<string | null>(null)
  const [loginGate, setLoginGate] = useState(false)
  const loginGateCopy = useMemo(() => walletBuyLoginGateOf(), [])
  const [redeeming, setRedeeming] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyErrorKey, setHistoryErrorKey] = useState<string | null>(null)
  const [historyErrorDiag, setHistoryErrorDiag] = useState<WalletDiagnosticPayload | null>(null)
  const [feedbackDiag, setFeedbackDiag] = useState<WalletDiagnosticPayload | null>(null)
  /** 用户点「去支付」打开外部收银台后置位；切回前台自动触发退避只读对账刷新（零自动兑换） */
  const awaitingPayReturnRef = useRef(false)
  const leftForegroundForPayRef = useRef(false)
  const payBaselineOrdersRef = useRef<readonly WalletOrderInput[]>([])
  const cancelPayReturnBackoffRef = useRef<(() => void) | null>(null)

  const cancelActivePayReturnBackoff = useCallback((): void => {
    const cancel = cancelPayReturnBackoffRef.current
    cancelPayReturnBackoffRef.current = null
    if (cancel !== null) {
      cancel()
    }
  }, [])

  useEffect(() => () => {
    cancelActivePayReturnBackoff()
  }, [cancelActivePayReturnBackoff])

  const startPayReturnBackoff = useCallback(
    (query?: string | null): void => {
      cancelActivePayReturnBackoff()
      let cancelled = false
      const listeners = new Set<() => void>()
      const signal: PayReturnBackoffSignal = {
        get cancelled(): boolean {
          return cancelled
        },
        onCancel(listener: () => void): () => void {
          if (cancelled) {
            listener()
            return () => undefined
          }
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
      }
      cancelPayReturnBackoffRef.current = () => {
        if (cancelled) {
          return
        }
        cancelled = true
        for (const listener of Array.from(listeners)) {
          listener()
        }
        listeners.clear()
      }
      void runWalletPayReturnWithBackoff(dispatch, deps, {
        signal,
        baselineOrders: payBaselineOrdersRef.current,
        payReturnQuery: query ?? null,
      })
    },
    [cancelActivePayReturnBackoff, deps],
  )

  const copyTextSafely = useCallback(
    (text: string): void => {
      const clipboard = (
        container as {
          readonly ports?: {
            readonly adapters?: {
              readonly clipboardAudio?: {
                readonly writeText?: (value: string) => Promise<void>
                readonly copyText?: (value: string) => Promise<unknown>
              }
            }
          }
        } | null
      )?.ports?.adapters?.clipboardAudio
      if (typeof clipboard?.writeText === 'function') {
        void clipboard.writeText(text).then(
          () => setPayNotice(t('copied')),
          () => undefined,
        )
        return
      }
      if (typeof clipboard?.copyText === 'function') {
        void clipboard.copyText(text).then(
          () => setPayNotice(t('copied')),
          () => undefined,
        )
        return
      }
      const nav = (
        globalThis as {
          readonly navigator?: { readonly clipboard?: { readonly writeText?: (value: string) => Promise<void> } }
        }
      ).navigator
      if (typeof nav?.clipboard?.writeText === 'function') {
        void nav.clipboard.writeText(text).then(
          () => setPayNotice(t('copied')),
          () => undefined,
        )
      }
    },
    [container, t],
  )

  const onDiagnosticAction = useCallback(
    (diagnostic: WalletDiagnosticPayload): void => {
      if (typeof props.onOpenFeedback === 'function') {
        props.onOpenFeedback(diagnostic)
        return
      }
      setFeedbackDiag(diagnostic)
    },
    [props],
  )

  const refreshAll = useCallback(async (): Promise<void> => {
    setHistoryLoading(true)
    setHistoryErrorKey(null)
    setHistoryErrorDiag(null)
    try {
      const outcome = await runWalletStartup(dispatch, deps)
      const effectiveErrorKey = outcome.usageErrorKey ?? (outcome.loaded ? null : outcome.errorKey) ?? outcome.errorKey
      if (effectiveErrorKey !== null && effectiveErrorKey !== undefined) {
        setHistoryErrorKey(effectiveErrorKey)
        const requestId = outcome.usageErrorRequestId ?? outcome.errorRequestId ?? null
        const errorKind = outcome.usageErrorKind ?? outcome.errorKind ?? null
        setHistoryErrorDiag(
          requestId !== null || errorKind !== null ? { requestId, errorKind } : null,
        )
      }
    } finally {
      setHistoryLoading(false)
    }
  }, [deps])

  // 挂载：余额优先抢先显示，并与订单、/api/v1/usage 对话扣费明细并发拉取，绝不触发自动兑换
  useEffect(() => {
    let cancelled = false
    const safeDispatch: typeof dispatch = (event) => {
      if (!cancelled) {
        dispatch(event)
      }
    }
    setHistoryLoading(true)
    setHistoryErrorKey(null)
    setHistoryErrorDiag(null)
    void runWalletStartup(safeDispatch, deps).then((outcome) => {
      if (cancelled) {
        return
      }
      const effectiveErrorKey = outcome.usageErrorKey ?? (outcome.loaded ? null : outcome.errorKey) ?? outcome.errorKey
      if (effectiveErrorKey !== null && effectiveErrorKey !== undefined) {
        setHistoryErrorKey(effectiveErrorKey)
        const requestId = outcome.usageErrorRequestId ?? outcome.errorRequestId ?? null
        const errorKind = outcome.usageErrorKind ?? outcome.errorKind ?? null
        setHistoryErrorDiag(
          requestId !== null || errorKind !== null ? { requestId, errorKind } : null,
        )
      }
      setHistoryLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [deps])

  // 钱包-03：上一次兑换遗留的 pending 记录，在这里收敛一次「已到账 / 仍在确认中」。
  // 没有 pending 时控制器内部一次请求都不发；结果只影响兑换提示条，不阻断首屏。
  useEffect(() => {
    void runWalletPendingRedeemReconcile(dispatch, deps)
  }, [deps])

  // 网页支付回跳：启动退避只读对账（0ms -> 2000ms -> 5000ms -> 10000ms），0 次自动兑换
  const payReturnQuery = props.payReturnQuery ?? null
  const payReturnNonce = props.payReturnNonce ?? 0
  useEffect(() => {
    if (payReturnQuery === null || payReturnQuery.trim() === '') {
      return
    }
    startPayReturnBackoff(payReturnQuery)
  }, [payReturnNonce, payReturnQuery, startPayReturnBackoff])

  // 外部收银台切回前台：自动执行退避只读订单与余额对账刷新（0 次自动兑换）
  useEffect(() => {
    const triggerPayReturn = (): void => {
      if (!awaitingPayReturnRef.current) {
        return
      }
      awaitingPayReturnRef.current = false
      leftForegroundForPayRef.current = false
      startPayReturnBackoff(null)
    }

    const appSub = AppState.addEventListener('change', (nextState) => {
      if (!awaitingPayReturnRef.current) {
        return
      }
      if (nextState !== 'active') {
        leftForegroundForPayRef.current = true
        return
      }
      if (leftForegroundForPayRef.current) {
        triggerPayReturn()
      }
    })

    const doc = (
      globalThis as {
        readonly document?: {
          readonly visibilityState?: string
          readonly addEventListener?: (type: string, listener: () => void) => void
          readonly removeEventListener?: (type: string, listener: () => void) => void
        }
      }
    ).document
    const onVisibilityChange = (): void => {
      if (doc?.visibilityState === 'visible') {
        triggerPayReturn()
      }
    }
    doc?.addEventListener?.('visibilitychange', onVisibilityChange)

    return () => {
      appSub.remove()
      doc?.removeEventListener?.('visibilitychange', onVisibilityChange)
    }
  }, [startPayReturnBackoff])

  const onOpenCards = useCallback(() => {
    void refreshAll()
  }, [refreshAll])

  const onOpenTransactions = useCallback(() => {
    void refreshAll()
  }, [refreshAll])

  const hasFeedbackCallback = true

  const historyState = useMemo<HistoryState>(() => {
    if (historyLoading && view.usageGroups.length === 0) {
      return { kind: 'loading' }
    }
    if (historyErrorKey !== null && view.usageGroups.length === 0) {
      const canShowDiagnostic =
        hasFeedbackCallback || (historyErrorDiag !== null && hasWalletDiagnostic(historyErrorDiag))
      return {
        kind: 'failed',
        error: {
          text: t(historyErrorKey),
          needLogin: historyErrorKey === 'consumeErrUnauthorized',
          retry: {
            testID: WALLET_IDS.transactions,
            onPress: onOpenTransactions,
          },
          ...(canShowDiagnostic
            ? {
                diagnosticAction: {
                  testID: WALLET_IDS.historyDiagnostic,
                  hasFeedback: hasFeedbackCallback,
                  onPress: () => onDiagnosticAction(historyErrorDiag ?? { errorKind: historyErrorKey }),
                },
              }
            : {}),
        },
      }
    }
    if (view.usageGroups.length === 0) {
      return { kind: 'empty' }
    }
    const groups: HistoryGroupView[] = view.usageGroups.map((group) => ({
      day: group.dateKey,
      rows: group.rows.map((row) => ({
        id: row.id,
        name: row.model,
        time: row.timeText,
        amount: row.costText,
      })),
    }))
    return { kind: 'rows', groups }
  }, [hasFeedbackCallback, historyErrorDiag, historyErrorKey, historyLoading, onDiagnosticAction, onOpenTransactions, t, view.usageGroups])

  const onRecharge = useCallback(async () => {
    if (openingPay) {
      return
    }
    if (forcedUpdate) {
      setPayNotice('需要更新到最新版本后才能充值或购买')
      requestForcedUpdatePrompt()
      return
    }
    if (readSignedIn() === false) {
      setPayNotice(null)
      setLoginGate(true)
      return
    }
    if (typeof deps.startCheckout !== 'function') {
      setPayNotice(t('wallet.payUnwired'))
      return
    }
    cancelActivePayReturnBackoff()
    dispatch({ type: 'pay-return-reconcile', reconcile: null })
    setPayNotice(null)
    setOpeningPay(true)
    try {
      const outcome = await deps.startCheckout()
      if (!outcome.ok) {
        setPayNotice(t(outcome.error.i18nKey))
        return
      }
      if (!outcome.data.opened) {
        setPayNotice(t('consumeErrServerUnavailable'))
        return
      }
      payBaselineOrdersRef.current = state.orders
      awaitingPayReturnRef.current = true
      leftForegroundForPayRef.current = AppState.currentState === 'background' || AppState.currentState === 'inactive'
      setPayNotice(t('wallet.payOpened'))
    } finally {
      setOpeningPay(false)
    }
  }, [cancelActivePayReturnBackoff, deps, forcedUpdate, openingPay, readSignedIn, state.orders, t])

  const onGoRedeem = useCallback(
    async (cardNo: string): Promise<boolean> => {
      const card = cardNo.trim()
      if (redeeming) {
        return false
      }
      if (forcedUpdate) {
        setPayNotice('需要更新到最新版本后才能兑换或支付')
        requestForcedUpdatePrompt()
        return false
      }
      if (card === '') {
        setPayNotice(t('oursErrCardMissing'))
        return false
      }
      if (typeof deps.redeemCard !== 'function') {
        setPayNotice(t('wallet.redeemUnwired'))
        return false
      }
      setPayNotice(null)
      setRedeeming(true)
      try {
        const res = await deps.redeemCard(card)
        if (!res.ok) {
          dispatch({
            type: 'redeem-feedback',
            redeem: {
              kind: 'error',
              noticeKey: res.error.i18nKey,
              requestId: res.error.requestId ?? null,
              errorKind: res.error.kind,
            },
            toast: null,
          })
          return false
        }
        const value = res.data
        if (value.status === 'credited' || value.status === 'reconciled_credited') {
          // 钱包-04：只认**本次面额**（`addedUsd`）。缺面额时不许回落成 `balanceUsd`
          //（那会把账户总余额当「这次到账多少」报出去，余额 100、卡密 5 就会说「已到账 ¥100.00」）。
          const added = value.addedUsd
          const amountText =
            typeof added === 'number' && Number.isFinite(added)
              ? formatBalanceYuanWithSymbol(added)
              : null
          dispatch({
            type: 'redeem-feedback',
            redeem: {
              kind: 'credited',
              noticeKey: amountText === null ? 'wallet.noticeCreditedNoAmount' : 'wallet.noticeCredited',
              amountText,
            },
            toast: null,
          })
          await refreshAll()
          return true
        }
        if (value.status === 'processing') {
          dispatch({
            type: 'redeem-feedback',
            redeem: { kind: 'processing', noticeKey: 'consumeRedeemProcessing' },
            toast: null,
          })
          return true
        }
        dispatch({
          type: 'redeem-feedback',
          redeem: {
            kind: 'needs-manual-confirm',
            noticeKey: 'consumeRedeemConfirming',
            orderId: value.localKey,
            requestId: res.requestId ?? null,
            errorKind: 'redeem_confirming',
          },
          toast: null,
        })
        await refreshAll()
        return true
      } finally {
        setRedeeming(false)
      }
    },
    [deps, forcedUpdate, redeeming, refreshAll, t],
  )

  const onCopyCardOrder = useCallback(
    (orderId: string) => {
      const code = deps.readOrderCardCode?.(orderId) ?? null
      if (code === null || code.trim() === '') {
        return
      }
      copyTextSafely(code)
    },
    [copyTextSafely, deps],
  )

  return (
    <View style={styles.root}>
      <WalletScreen
        headerNotice={
          forcedUpdate ? (
            <ForcedUpdateSessionBanner
              state={{
                title: '当前版本需更新后继续操作',
                subtitle: '请升级至最新版本后再购买或兑换',
                actionLabel: '立即更新',
                onPressUpdate: requestForcedUpdatePrompt,
              }}
            />
          ) : null
        }
        view={view}
        redeemWired={redeemWired}
        redeemBusy={redeeming}
        payBusy={openingPay}
        historyState={historyState}
        t={t}
        onRecharge={() => {
          void onRecharge()
        }}
        onOpenCards={onOpenCards}
        onOpenTransactions={onOpenTransactions}
        onGoRedeem={onGoRedeem}
        onCopyCardOrder={onCopyCardOrder}
        onDiagnosticAction={onDiagnosticAction}
        hasFeedbackCallback={hasFeedbackCallback}
        authenticated={signedIn === true}
        onDismissToast={() => dispatch({ type: 'dismiss-toast' })}
        onRequestLogin={() => router.push('/login?from=/wallet')}
      />
      {payNotice !== null && (
        <Pressable
          testID="wallet-pay-notice"
          accessibilityRole="button"
          onPress={() => setPayNotice(null)}
          style={styles.notice}
        >
          <Text style={styles.noticeText}>{payNotice}</Text>
        </Pressable>
      )}
      <Modal
        visible={loginGate && signedIn !== true}
        onRequestClose={() => setLoginGate(false)}
        title={t(loginGateCopy.titleKey)}
        cancelLabel={t(loginGateCopy.cancelKey)}
        confirmLabel={t(loginGateCopy.actionKey)}
        onConfirm={() => {
          setLoginGate(false)
          router.push('/login?from=/wallet')
        }}
        testID="wallet-buy-login-gate"
      >
        <Text style={[styles.gateBody, { color: tokens.color.textSecondary }]}>
          {t(loginGateCopy.bodyKey)}
        </Text>
      </Modal>
      <FeedbackSheet
        visible={feedbackDiag !== null}
        onClose={() => setFeedbackDiag(null)}
        context={
          feedbackDiag === null
            ? null
            : {
                requestId: feedbackDiag.requestId ?? null,
                errorCode: feedbackDiag.errorKind ?? null,
                upstreamSummary: feedbackDiag.orderId ? `orderId=${feedbackDiag.orderId}` : null,
              }
        }
      />
    </View>
  )
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  notice: {
    position: 'absolute',
    left: 16,
    right: 16,
    bottom: 20,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: 'rgba(17, 24, 39, 0.92)',
  },
  noticeText: {
    color: '#ffffff',
    fontSize: 13,
    lineHeight: 18,
  },
  gateBody: {
    fontSize: 14,
    lineHeight: 20,
    marginBottom: 16,
  },
  gateActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
  },
})
