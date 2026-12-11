/**
 * 「我的邀请」面板的**容器**：把 `InviteAffPort` 的结论搬成 `InvitePanel` 的五态，再挂给页面。
 *
 * 分工（刻意这么切）：
 *   · 数据 / 状态映射全在 `InviteAffPort.ts`（纯函数，node:test 直接加载）；
 *   · 本文件只管 React 那点事：发一次请求、保住结论、给重试、给复制；
 *   · 渲染一律交给已写好的 `InvitePanel`（不重写组件的任何一条样式）。
 *
 * 两条「不作假」的底线：
 *   1. 未登录**不发请求**（`GET /user/aff` 要 JWT，打了只会 401），直接 `hidden`；
 *   2. 端口缺省（`null`）落 `blocked/unwired` → `failed`，**不拿假数据点亮面板**。
 */
import type { ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'

import { useShellRuntime } from '../../shell/providers.js'
import { shareContent } from '../../shell/appShare.js'
import { useAuthFlags } from '../accounts/authFlags.js'
import { InvitePanel, type InvitePanelState } from './InvitePanel.js'
import { InviteBindView } from './InviteBindView.js'
import { initialInviteTransferState, reduceInviteTransfer, runTransfer } from './inviteTransferModel.js'
import {
  initialInviteBindState,
  inviteBindMode,
  reduceInviteBind,
  runBindInviter,
} from './inviteBindModel.js'
import {
  ACCOUNT_CONSUME_INVITE_COPY_TEST_ID,
  ACCOUNT_CONSUME_INVITE_TEST_ID,
  resolveInviteAffPort,
  toInvitePanelState,
  type InviteAffDetail,
  type InviteAffLoad,
  type InviteAffPort,
} from './InviteAffPort.js'

/** 一次读的入口（页面只给「端口 + 登录态 + t」这三样）。 */
export type InviteAffPanelInput = {
  /** `null` = 装配层没给端口（如实落 `blocked/unwired`） */
  readonly port: InviteAffPort | null
  /** 只有 `true` 才发请求 */
  readonly signedIn: boolean | null
  readonly t: (key: string) => string
}

/**
 * 读一次「我的邀请」并守住结论。`retry()` 是失败态的那个「重试」（会真的再发一次请求）。
 *
 * 初始态恒为 `idle`（= `hidden`，一个 `invite-*` 节点都没有）—— 基准
 * `initialInviteState()` 同一条：**第一帧不许出现空壳面板**，等结论回来一次落定。
 */
export const useInviteAffPanelState = (
  input: InviteAffPanelInput,
): {
  readonly state: InvitePanelState
  readonly retry: () => void
  /** 这一次 `GET /user/aff` 的数据（只有 `available` 才有；「是否已绑定」看它的 `inviterId`） */
  readonly detail: InviteAffDetail | null
  /** 静默重拉：**不**把面板退回 `loading`（绑定成功后刷新 `inviter_id`，基准 #830 同一条：不引入「先有后无」） */
  readonly refresh: () => void
} => {
  const { port, signedIn, t } = input
  const [load, setLoad] = useState<InviteAffLoad>({ kind: 'idle' })
  const [attempt, setAttempt] = useState(0)
  const [silentAttempt, setSilentAttempt] = useState(0)
  /** 本轮 effect 是不是静默重拉（静默时不先写 `loading`） */
  const silent = useRef(false)

  useEffect(() => {
    if (signedIn !== true) {
      setLoad({ kind: 'idle' })
      return
    }
    if (port === null) {
      setLoad({
        kind: 'done',
        result: {
          status: 'blocked',
          reason: 'unwired',
          detail: '未接线：container.features.accounts.inviteAff 不存在（装配层没有提供 GET /api/v1/user/aff 通道）',
        },
      })
      return
    }
    let alive = true
    if (!silent.current) {
      setLoad({ kind: 'loading' })
    }
    silent.current = false
    port
      .fetchDetail()
      .then((result) => {
        if (alive) {
          setLoad({ kind: 'done', result })
        }
      })
      .catch(() => {
        // 端口契约是「失败不抛」；真抛了也不能当成「没有邀请码」，按可重试的网络失败如实报。
        if (alive) {
          setLoad({ kind: 'done', result: { status: 'degraded', reason: 'network', detail: '端口抛错' } })
        }
      })
    return () => {
      alive = false
    }
  }, [port, signedIn, attempt, silentAttempt])

  const retry = useCallback(() => {
    setAttempt((prev) => prev + 1)
  }, [])

  const refresh = useCallback(() => {
    silent.current = true
    setSilentAttempt((prev) => prev + 1)
  }, [])

  // 划转返利（基准 `invitePanelModel.ts` 的 `runTransfer`）：同步闩防连点；成功后静默重拉 `GET /user/aff`
  const [transfer, dispatchTransfer] = useReducer(reduceInviteTransfer, undefined, initialInviteTransferState)
  const transferBusy = useRef(false)
  const onTransfer = useCallback(() => {
    if (transferBusy.current || port === null) {
      return
    }
    transferBusy.current = true
    dispatchTransfer({ type: 'submit' })
    void runTransfer(port.transfer)
      .catch((): { kind: 'failed'; key: 'inviteTransferFailed' } => ({ kind: 'failed', key: 'inviteTransferFailed' }))
      .then((outcome) => {
        transferBusy.current = false
        dispatchTransfer({ type: 'outcome', outcome })
        if (outcome.kind === 'done') {
          refresh()
        }
        return undefined
      })
  }, [port, refresh])

  const state = useMemo(
    () => toInvitePanelState({ signedIn, load, t, onRetry: retry, transfer: { state: transfer, onTransfer } }),
    [signedIn, load, t, retry, transfer, onTransfer],
  )
  const detail = load.kind === 'done' && load.result.status === 'available' ? load.result.detail : null
  return { state, retry, detail, refresh }
}

export type AccountInviteSectionProps = {
  readonly t: (key: string) => string
  /** 挂载条件由调用方把关（`signedIn === true` 才挂）；这里再兜一层，未登录一个节点都不画 */
  readonly signedIn: boolean
  /** 缺省用本组件自己的 `account-consume-invite`（基准字面量对外契约） */
  readonly testID?: string
}

/**
 * 账号 L2 页的「我的邀请」区块（基准 `AccountConsumePage.tsx:953-965` 的挂载位）。
 *
 * 复制：收口到 `src/shell/appShare.tsx` 的 `shareContent`（RN `Share` 的唯一落点）——
 * 原生给系统分享面板（面板里自带「复制」）；DOM 宿主（桌面浏览器没有 `navigator.share`）降级为
 * 「写进真剪贴板 + 一句轻提示（`<AppShareToastHost />` 渲染）」，不再像改造前那样
 * `.catch(() => undefined)` 把 reject 吞掉、点了一点反应都没有。
 *
 * 「已复制」只在**真的复制进了剪贴板**时点亮（`outcome.kind === 'copied'`）；原生走系统面板
 * （`shared`）不点亮 —— 面板里按没按「复制」我们拿不到回执，不假装。
 */
export function AccountInviteSection(props: AccountInviteSectionProps): ReactNode {
  const runtime = useShellRuntime()
  const port = useMemo(() => resolveInviteAffPort(runtime.container), [runtime.container])
  const { state, detail, refresh } = useInviteAffPanelState({ port, signedIn: props.signedIn, t: props.t })

  // 「填写邀请人」（基准 `InvitePanel.tsx` 的 `bindSlot`，#183）：是否已绑定只认 `GET /user/aff` 的 `inviter_id`。
  // 只有面板进入 `ready`（有邀请码 = 有账号上下文）才给这个区块。
  const [bind, dispatchBind] = useReducer(reduceInviteBind, undefined, initialInviteBindState)
  const { flags } = useAuthFlags()
  const mode = inviteBindMode({
    detail: state.kind === 'ready' ? detail : null,
    bound: bind.bound,
    affiliateClosed: flags.affiliateDisabled,
  })
  const busyRef = useRef(false)
  const onSubmit = useCallback(() => {
    // 同步闩：提交中再点不再发第二次（写操作不重试、不重复）
    if (busyRef.current || port === null) {
      return
    }
    busyRef.current = true
    dispatchBind({ type: 'submit' })
    void runBindInviter(port.bind, bind.draft)
      .catch((): { kind: 'failed'; key: 'inviteBindErrFailed' } => ({ kind: 'failed', key: 'inviteBindErrFailed' }))
      .then((outcome) => {
        busyRef.current = false
        dispatchBind({ type: 'outcome', outcome })
        if (outcome.kind === 'bound') {
          // 成功与 409 都重拉一次 `GET /user/aff`；重拉失败不推翻「已绑定」（本地 `bound` 已落）
          refresh()
        }
        return undefined
      })
  }, [port, bind.draft, refresh])

  // 复制结果：只有真的写进剪贴板（DOM 降级成功）才把按钮字换成「已复制」；原生系统面板拿不到回执，不点亮
  const [copied, setCopied] = useState(false)

  const onCopy = useCallback(() => {
    if (state.kind !== 'ready') {
      return
    }
    void shareContent(
      { message: state.code },
      { copiedMessage: props.t('copied'), failedMessage: props.t('copyFailed') },
    ).then((outcome) => {
      setCopied(outcome.kind === 'copied')
    })
  }, [state, props.t])

  if (state.kind === 'hidden') {
    return null
  }
  return (
    <InvitePanel
      t={props.t}
      state={state}
      copyTestID={ACCOUNT_CONSUME_INVITE_COPY_TEST_ID}
      copied={copied}
      onCopy={onCopy}
      testID={props.testID ?? ACCOUNT_CONSUME_INVITE_TEST_ID}
      bindSlot={
        mode === 'hidden' ? undefined : (
          <InviteBindView
            t={props.t}
            mode={mode}
            state={bind}
            onDraft={(value) => dispatchBind({ type: 'draft', value })}
            onSubmit={onSubmit}
          />
        )
      }
    />
  )
}
