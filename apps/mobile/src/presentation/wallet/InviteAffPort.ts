/**
 * 「我的邀请」的**数据端口**（`GET /api/v1/user/aff`，JWT，用户维度）+ 纯状态映射。
 *
 * 契约真源（只读基准 `wt-rel@92b87a2`）：`src/services/consume/aff.ts`
 *   · `getAffiliate(http)` → `GET /api/v1/user/aff`，`timeout: 'read'`，带 JWT；
 *   · `ConsumeAffiliate` 字段：`aff_code` / `aff_count` / `aff_quota`（元）/ `aff_frozen_quota`（元）/
 *     `aff_history_quota`（元）/ `inviter_id`（**是否已绑定以重拉本接口的 `inviter_id` 为准**）/
 *     `effective_rebate_rate_percent` / `invite_remaining`（`0` = 已满、`-1` = 不限、缺省不带）；
 *   · 返利**按比例**结算，金额单位是**元**（不是积分）。
 *
 * 三个必须分清的东西（#72 里只有第一个是本文件的事）：
 *   1. `src/services/invite/api.ts` + `bind.ts` = **领额度时填写邀请码**，设备维度（带 `deviceId`）—— 与本文件无关；
 *   2. `GET /api/v1/user/aff` = **我的邀请**，用户维度（JWT）—— 本文件就是它；
 *   3. `InvitePanel.tsx` = 已写好的纯渲染组件（五态联合），本文件只负责把数据映射成它的 `state`。
 *
 * 词汇（三层，语义不同，不许混用）：
 *   · `available` —— 这一次真的拿到了 `GET /user/aff` 的 2xx 响应体；
 *   · `degraded`  —— **通道在，这次没拿到**（401 / 非 2xx / 断网 / 超时 / 正文读不懂）。界面落 `failed`；
 *   · `blocked`   —— **根本没有通道**（没有 JWT 的 `signed-out`，或装配层没给端口 `unwired`）。
 *     `blocked` **不是**「服务端说没有邀请码」，那是 `available` + `affCode === ''`
 *     （基准 `invitePanelModel.ts:214` 的 `hasInviteCode` → `hidden`）。
 */

import type { InvitePanelState } from './InvitePanel.js'
import type { InviteBindResult, InviteTransferResult } from './inviteBindTypes.js'
import {
  canShowTransfer,
  isInviteFull,
  type InviteTransferState,
} from './inviteTransferModel.js'
import { formatYuanWithSymbol } from './walletViewModel.js'

/* ── 数据形状（基准 `ConsumeAffiliate` 里界面用得上的那几个，snake_case 已归一）────────── */

/** 我的邀请（`ConsumeAffiliate`）。三个金额字段单位都是**元**。 */
export type InviteAffDetail = {
  readonly affCode: string
  /** 已邀请人数 */
  readonly affCount: number
  /** 已结算返利（元） */
  readonly affQuota: number
  /** 冻结中的返利（元） */
  readonly affFrozenQuota: number
  /** 历史累计返利（元） */
  readonly affHistoryQuota: number
  /** 已绑定的邀请人 id；**只用于判「已绑定」，不上屏**。缺省 = 服务端没给 */
  readonly inviterId?: number
  /** 生效返利比例（百分数，`10` = 10%）；服务端没给就不编一个 */
  readonly effectiveRebateRatePercent?: number
  /** 剩余邀请名额：`0` = 已满、`-1` = 不限；服务端没给就不带，**不在客户端推算上限** */
  readonly inviteRemaining?: number
}

/**
 * `degraded` 的五档原因（对应基准 `ConsumeCallResult.ok === false` 的 `kind`）：
 * `session` → `unauthorized`、`http` → `http-status`、`parse` → `protocol`，其余照抄。
 * 界面**只**用它选文案与「要不要给重试」，不展示服务端原文（基准 `generatePanelError` 同一口径）。
 */
export type InviteAffDegradedReason =
  | 'unauthorized'
  | 'http-status'
  | 'network'
  | 'timeout'
  | 'aborted'
  | 'protocol'

/** `blocked` 的两档原因：`signed-out` = 没有 JWT（不发请求）；`unwired` = 装配层没给端口。 */
export type InviteAffBlockedReason = 'signed-out' | 'unwired'

/** 一次「读我的邀请」的结论。`detail` 是**技术原因**（如 `HTTP 503`），不当用户文案用。 */
export type InviteAffResult =
  | { readonly status: 'available'; readonly detail: InviteAffDetail }
  | { readonly status: 'degraded'; readonly reason: InviteAffDegradedReason; readonly detail?: string }
  | { readonly status: 'blocked'; readonly reason: InviteAffBlockedReason; readonly detail?: string }

/**
 * 端口：读 + 绑。失败**不抛**，一律回过三种 status（界面的五态映射只认这一份）。
 *
 * `bind(code)` = 登录后填写邀请人（`POST /api/v1/user/aff/bind`，body `{aff_code}`，#183）：
 * 写操作、不自动重试；成功 = 2xx 且 `data.bound === true`；失败只回归一后的 `reason`。
 */
export interface InviteAffPort {
  fetchDetail(): Promise<InviteAffResult>
  bind(code: string): Promise<InviteBindResult>
  /** 划转返利到余额（`POST /api/v1/user/aff/transfer`，无请求体，基准 `aff.ts:114`）：写操作、不自动重试 */
  transfer(): Promise<InviteTransferResult>
}

/* ── 上屏 testID（基准字面量，对外契约，别改成 w8.* 命名）──────────────────────────── */

/** 挂载点（基准 `AccountConsumePage.tsx:961-965` 的 `data-testid="account-consume-invite"`） */
export const ACCOUNT_CONSUME_INVITE_TEST_ID = 'account-consume-invite'
/** 复制邀请码 */
export const ACCOUNT_CONSUME_INVITE_COPY_TEST_ID = 'account-consume-invite-copy'
/** 失败态的重试 */
export const ACCOUNT_CONSUME_INVITE_RETRY_TEST_ID = 'account-consume-invite-retry'
/** 划转返利到余额（基准 `invite-transfer`） */
export const ACCOUNT_CONSUME_INVITE_TRANSFER_TEST_ID = 'invite-transfer'

/* ── 状态映射（纯函数，无时钟 / 无请求 / 无存储 —— 可被 node:test 直接加载）───────────── */

/** 界面这一侧的一次「读」：`idle` = 还没发（也没结论）、`loading` = 在飞、`done` = 有结论。 */
export type InviteAffLoad =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'done'; readonly result: InviteAffResult }

export type InvitePanelMapInput = {
  /** 登录态：`true/false` 来自账号服务快照；`null` = 读不到。**只有 `true` 才发请求** */
  readonly signedIn: boolean | null
  readonly load: InviteAffLoad
  /** i18n 取值函数（只取本仓词表里**已有**的 key，不在这里发明新 key） */
  readonly t: (key: string) => string
  /** 重试回调：给了才在可重试的失败态上画「重试」按钮 */
  readonly onRetry?: () => void
  /** 划转：状态 + 点击回调；不给就不画划转区块（基准 `props.transfer` 同一口径） */
  readonly transfer?: { readonly state: InviteTransferState; readonly onTransfer: () => void }
}

/**
 * 邀请码算不算「有东西可展示」：**只有非空白字符串才算**（基准 `hasInviteCode`，
 * `invitePanelModel.ts:212-213`）。空串 / 只有空白 = 服务端没有给出邀请码 → 不摆空壳面板。
 */
export const hasInviteCode = (code: string | null | undefined): boolean =>
  typeof code === 'string' && code.trim() !== ''

/**
 * 失败块的标题文案。只用本仓词表**已有**的 key（`consumeErr*` 六档，`src/i18n/zh.ts:1133-1138`）。
 * 401 不给「重试」（重试也还是 401，基准 `inviteBindErrUnauthorized` 是「登录已过期」那一档）。
 */
const DEGRADED_TEXT_KEYS: Readonly<Record<InviteAffDegradedReason, string>> = {
  unauthorized: 'consumeErrUnauthorized',
  'http-status': 'consumeErrServerUnavailable',
  network: 'consumeErrNetwork',
  timeout: 'consumeErrTimeout',
  aborted: 'consumeErrUnknown',
  protocol: 'consumeErrInvalidResponse',
}

/** `blocked`（没有通道）的标题：与 `OursServicesScreen` 原来那条硬编码失败态同一句，不发明新词。 */
const BLOCKED_TEXT = '邀请数据读取失败'

/**
 * `InviteAffLoad` + 登录态 → `InvitePanelState`。五态的**触发条件**（逐条对着基准写死，不许猜）：
 *
 * | 状态      | 触发条件                                                                 | 基准依据 |
 * |-----------|--------------------------------------------------------------------------|----------|
 * | `hidden`  | 未登录（`signedIn !== true`）→ 整块不渲染；或 `idle`（还没结论）；或 `available` 且 `affCode` 是空串 | `AccountConsumePage.tsx:961-965`（未登录整块不渲染）/ `invitePanelModel.ts:214-216`（没有 `aff_code` → `hidden`，不摆「—」空壳） |
 * | `loading` | 已登录且请求在飞                                                          | `invitePanelModel.ts:163`（骨架仍在类型与视图里） |
 * | `ready`   | `available` 且 `affCode` 非空                                             | `invitePanelModel.ts:217`（`panelReady`） |
 * | `failed`  | `degraded`（可重试的给重试）/ `blocked/unwired`（没通道，不给重试）        | `invitePanelModel.ts:204-206`（失败 → `failed` + 重试，**不猜**有还是没有） |
 * | `guide`   | **本挂载点不可达**（见下）                                                | 基准的引导块是**未登录**引导（`phase === 'signedOut'`，`invitePanelModel.ts:228-244`），不是「还没有邀请资格」 |
 *
 * `guide` 的唯一来源是基准的 `signedOut`（`inviteNeedLoginTitle` / `inviteNeedLoginBody` +
 * `accountSignInCta`，「没登录 = 引导，不是错误」#608）。而本挂载点条件就是 `signedIn === true`，
 * 所以这里**永远不会**产出 `guide`：未登录一律 `hidden`（基准
 * `AccountConsumePage.tsx:961-965` 对未登录就是整块不渲染，不是渲染引导块）。
 * `aff.ts` 里也没有任何「还没有邀请资格」的字段或分支 —— 那句话在基准里不存在。
 */
export const toInvitePanelState = (input: InvitePanelMapInput): InvitePanelState => {
  const { signedIn, load, t, onRetry } = input
  if (signedIn !== true) {
    return { kind: 'hidden' }
  }
  if (load.kind === 'idle') {
    return { kind: 'hidden' }
  }
  if (load.kind === 'loading') {
    return { kind: 'loading' }
  }
  const result = load.result
  if (result.status === 'available') {
    const detail = result.detail
    if (!hasInviteCode(detail.affCode)) {
      return { kind: 'hidden' }
    }
    return {
      kind: 'ready',
      // 基准 `invitePanelModel.ts:262`：`code === '' ? '—' : code`。上面已经把空串拦成 `hidden`，
      // 这里的兜底只为「口径与基准逐字一致」，不是为了摆一个空壳。
      code: detail.affCode.trim() === '' ? '—' : detail.affCode,
      stats: [
        { label: t('inviteCount'), value: String(detail.affCount) },
        { label: t('inviteRebateBalance'), value: formatYuanWithSymbol(detail.affQuota) },
      ],
      // 说明行（基准 `invitePanelModel.ts:276-290`）：冻结金额 > 0 → 「其中 ¥x 冻结中」；
      // 服务端明确给 `invite_remaining === 0` → 「邀请名额已满…」（上限数字不写：后台设置，随时会变）。
      // `InvitePanel` 的 `t` 只收 key，`{amount}` 在这里替换，绝不把占位符上屏。
      hints: [
        ...(detail.affFrozenQuota > 0
          ? [t('inviteRebateFrozen').replace('{amount}', formatYuanWithSymbol(detail.affFrozenQuota))]
          : []),
        ...(isInviteFull(detail.inviteRemaining) ? [t('inviteFull')] : []),
      ],
      // 划转区块（基准 `:291-318`）：按钮只在返利余额 > 0 时出现；成功 / 失败各一句
      ...(input.transfer === undefined
        ? {}
        : {
            transfer: {
              ...(canShowTransfer(detail.affQuota)
                ? {
                    action: {
                      label: t(input.transfer.state.busy ? 'inviteTransferring' : 'inviteTransfer'),
                      testID: ACCOUNT_CONSUME_INVITE_TRANSFER_TEST_ID,
                      onPress: input.transfer.onTransfer,
                      disabled: input.transfer.state.busy,
                    },
                  }
                : {}),
              ...(input.transfer.state.done ? { doneText: t('inviteTransferDone') } : {}),
              ...(input.transfer.state.errorKey === null
                ? {}
                : { error: { text: t(input.transfer.state.errorKey) } }),
            },
          }),
    }
  }
  if (result.status === 'blocked') {
    return {
      kind: 'failed',
      error: {
        text: BLOCKED_TEXT,
        detail:
          result.detail ??
          (result.reason === 'unwired'
            ? '未接线：装配层没有提供 GET /api/v1/user/aff 通道'
            : '未登录：这条接口要 JWT，没有 token 时不发请求'),
      },
    }
  }
  const retryable = result.reason !== 'unauthorized' && result.reason !== 'aborted'
  return {
    kind: 'failed',
    error: {
      text: t(DEGRADED_TEXT_KEYS[result.reason]),
      ...(result.detail === undefined ? {} : { detail: result.detail }),
      ...(retryable && onRetry !== undefined
        ? { retry: { testID: ACCOUNT_CONSUME_INVITE_RETRY_TEST_ID, onPress: onRetry } }
        : {}),
    },
  }
}

/**
 * 容器 → `InviteAffPort`。
 *
 * 端口挂在**账号容器**上（`container.features.accounts.inviteAff`）：`GET /user/aff` 是用户维度
 * （JWT）的数据，与账号服务同源。`null` = 装配层没给（单测 / 未接线）—— 调用方必须如实落
 * `blocked/unwired`，**不许**拿假数据点亮面板。
 *
 * 参数是 `unknown`（而不是写死某个容器接口）：钱包页拿到的 `WalletContainerLike` 里没有 `accounts`，
 * 账号页拿到的 `RootContainer` 里有 —— 同一份解析要能被两种容器调用，靠鸭子类型读，不靠
 * 「结构上有没有公共属性」（弱类型的全可选接口会因此拒收）。
 */
const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

export const resolveInviteAffPort = (container: unknown): InviteAffPort | null => {
  const features = asRecord(asRecord(container)?.features)
  const accounts = asRecord(features?.accounts)
  const candidate = accounts === null ? undefined : accounts.inviteAff
  const port = asRecord(candidate)
  if (port === null || typeof port.fetchDetail !== 'function') {
    return null
  }
  return candidate as InviteAffPort
}

/* ── Fake（测试用；生产装配不许用它）──────────────────────────────────────────────── */

export type FakeInviteAffPort = InviteAffPort & {
  /** 已经被调了几次（用来断言「未登录一次都不发」） */
  readonly calls: () => number
  /** 已经提交了几次绑定、以及提交的原文（用来断言「格式不合格不发请求」） */
  readonly bindCalls: () => readonly string[]
  /** 已经提交了几次划转 */
  readonly transferCalls: () => number
}

/**
 * Fake 端口：`script` 可以是固定结果，也可以是「第 n 次调用给什么」的函数（默认无限次）。
 * 它**不做任何解析**：喂什么回什么 —— 状态映射的正确性靠它来验，不靠真后端（后端不可达）。
 */
export const createFakeInviteAffPort = (
  script: InviteAffResult | ((call: number) => InviteAffResult),
  bindScript: InviteBindResult | ((code: string) => InviteBindResult) = { ok: true },
  transferScript: InviteTransferResult = { ok: true, balance: 0 },
): FakeInviteAffPort => {
  let calls = 0
  const bound: string[] = []
  let transfers = 0
  return {
    calls: () => calls,
    bindCalls: () => bound,
    transfer: async (): Promise<InviteTransferResult> => {
      transfers += 1
      return transferScript
    },
    transferCalls: () => transfers,
    bind: async (code: string): Promise<InviteBindResult> => {
      bound.push(code)
      return typeof bindScript === 'function' ? bindScript(code) : bindScript
    },
    fetchDetail: async (): Promise<InviteAffResult> => {
      calls += 1
      return typeof script === 'function' ? script(calls - 1) : script
    },
  }
}
