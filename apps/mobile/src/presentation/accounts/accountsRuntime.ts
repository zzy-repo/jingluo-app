/** 账号界面装配点：对接 `@jingluo/account` 的 `AccountsService` 与 `Sub2ApiAuthGateway`。 */
import { useMemo } from 'react'

import {
  createCancelScope,
  type AccountErrorBody,
  type GatewayOutcome,
  type Sub2ApiAuthGateway,
} from '@jingluo/account'

import { createAccountSession, type AccountSession, type AccountsServiceLike } from './accountSession.js'
import type { AccountProfileSource } from './accountStatusViewModel.js'

/** 壳容器的最小结构（不 import `src/shell/**`） */
export interface AccountsContainerLike {
  readonly features: {
    readonly accounts: {
      readonly service: AccountsServiceLike
      readonly gateway?: Sub2ApiAuthGateway
    }
  }
  readonly ports?: {
    readonly features?: {
      readonly accounts?: {
        readonly gateway?: unknown
      }
    }
    readonly adapters?: {
      readonly clipboardAudio?: {
        readonly writeText?: (text: string) => Promise<void>
        readonly copyText?: (text: string) => Promise<unknown>
      }
    }
  }
}

export type AuthOperationOutcome = {
  readonly ok: boolean
  readonly i18nKey?: string
  readonly error?: AccountErrorBody
}

/** 网关扩展面；未接线时 `extras` 为 `null`，界面走 unsupported 分支 */
export interface AuthExtras {
  readonly sendVerifyCode: (
    email: string,
    purpose?: 'register' | 'reset_password',
  ) => Promise<AuthOperationOutcome>
  readonly loginWithTwoFactor: (input: {
    readonly email?: string
    readonly code: string
    readonly challengeToken?: string
  }) => Promise<AuthOperationOutcome>
  readonly forgotPassword: (email: string) => Promise<AuthOperationOutcome>
  readonly resetPassword: (
    code: string,
    newPassword: string,
    email?: string,
  ) => Promise<AuthOperationOutcome>
  readonly revokeAllSessions: () => Promise<AuthOperationOutcome>
  readonly fetchProfile: () => Promise<
    | { readonly ok: true; readonly profile: AccountProfileSource }
    | { readonly ok: false; readonly i18nKey?: string; readonly error?: AccountErrorBody }
  >
}

export interface AccountScreenDeps {
  readonly session: AccountSession
  /** 网关扩展面；`null` = 网关未提供扩展方法 */
  readonly extras: AuthExtras | null
  /** 账号资料读取（`GET /api/v1/user/profile`）；未接网关时为 `null` */
  readonly fetchProfile?: (() => Promise<AccountProfileSource | null>) | null
  /** 复制诊断码到剪贴板（由容器端口注入或回落宿主剪贴板） */
  readonly copyText?: ((text: string) => Promise<boolean>) | null
}

/** 安全复制诊断文本：优先走容器 clipboardAudio 端口，回落宿主 navigator.clipboard */
export const copyAccountDiagnosticText = async (
  container: AccountsContainerLike | null | undefined,
  text: string,
): Promise<boolean> => {
  const trimmed = text.trim()
  if (trimmed === '') {
    return false
  }
  const clipboard = container?.ports?.adapters?.clipboardAudio
  if (typeof clipboard?.writeText === 'function') {
    try {
      await clipboard.writeText(trimmed)
      return true
    } catch {
      return false
    }
  }
  if (typeof clipboard?.copyText === 'function') {
    try {
      await clipboard.copyText(trimmed)
      return true
    } catch {
      return false
    }
  }
  const nav = (
    globalThis as {
      readonly navigator?: { readonly clipboard?: { readonly writeText?: (value: string) => Promise<void> } }
    }
  ).navigator
  if (typeof nav?.clipboard?.writeText === 'function') {
    try {
      await nav.clipboard.writeText(trimmed)
      return true
    } catch {
      return false
    }
  }
  return false
}

/** `extras === null` 时的能力判断 */
export const authExtrasMissing = (deps: AccountScreenDeps): boolean => deps.extras === null

const isSub2ApiAuthGateway = (candidate: unknown): candidate is Sub2ApiAuthGateway => {
  if (typeof candidate !== 'object' || candidate === null) {
    return false
  }
  const record = candidate as Record<string, unknown>
  return (
    typeof record.sendVerifyCode === 'function' &&
    typeof record.loginTwoFactor === 'function' &&
    typeof record.forgotPassword === 'function' &&
    typeof record.resetPassword === 'function' &&
    typeof record.revokeAllSessions === 'function' &&
    typeof record.getProfile === 'function'
  )
}

const resolveGateway = (container: AccountsContainerLike): Sub2ApiAuthGateway | null => {
  const direct = container.features.accounts.gateway
  if (isSub2ApiAuthGateway(direct)) {
    return direct
  }
  const fromPorts = container.ports?.features?.accounts?.gateway
  if (isSub2ApiAuthGateway(fromPorts)) {
    return fromPorts
  }
  return null
}

const outcomeFailure = (
  outcome: Exclude<GatewayOutcome<unknown>, { readonly kind: 'ok' }>,
): AuthOperationOutcome => {
  if (outcome.kind === 'cancelled') {
    const error: AccountErrorBody = { kind: 'staleResult', i18nKey: 'consumeErrCancelled' }
    return { ok: false, i18nKey: error.i18nKey, error }
  }
  return { ok: false, i18nKey: outcome.error.i18nKey, error: outcome.error }
}

/**
 * 从壳容器造出账号会话与扩展依赖。容器为 `null` 时返回 `null`（失败关闭）。
 */
export const createAccountScreenDeps = (
  container: AccountsContainerLike | null,
): AccountScreenDeps | null => {
  if (container === null) {
    return null
  }
  const service = container.features.accounts.service
  const gateway = resolveGateway(container)

  const session = createAccountSession({
    accounts: service,
    nowMs: () => Date.now(),
  })

  const copyText = (text: string): Promise<boolean> => copyAccountDiagnosticText(container, text)

  if (gateway === null) {
    return { session, extras: null, fetchProfile: null, copyText }
  }

  const extras: AuthExtras = {
    async sendVerifyCode(email: string): Promise<AuthOperationOutcome> {
      const scope = createCancelScope()
      const outcome = await gateway.sendVerifyCode(email, scope)
      if (outcome.kind === 'ok') {
        return { ok: true }
      }
      return outcomeFailure(outcome)
    },

    async loginWithTwoFactor(input: {
      readonly email?: string
      readonly code: string
      readonly challengeToken?: string
    }): Promise<AuthOperationOutcome> {
      const res = await session.signInWithTwoFactor({
        challengeToken: input.challengeToken ?? '',
        code: input.code,
      })
      if (res.result.ok) {
        return { ok: true }
      }
      throw res.result.error
    },

    async forgotPassword(email: string): Promise<AuthOperationOutcome> {
      const scope = createCancelScope()
      const outcome = await gateway.forgotPassword(email, scope)
      if (outcome.kind === 'ok') {
        return { ok: true }
      }
      return outcomeFailure(outcome)
    },

    async resetPassword(
      code: string,
      newPassword: string,
      email?: string,
    ): Promise<AuthOperationOutcome> {
      const scope = createCancelScope()
      const outcome = await gateway.resetPassword(
        { email: (email ?? '').trim(), code, newPassword },
        scope,
      )
      if (outcome.kind === 'ok') {
        return { ok: true }
      }
      return outcomeFailure(outcome)
    },

    async revokeAllSessions(): Promise<AuthOperationOutcome> {
      const outcome = await session.signOutAllDevices()
      return outcome.remoteRevoked
        ? { ok: true }
        : { ok: false, i18nKey: outcome.i18nKey ?? 'consumeErrUnknown' }
    },

    async fetchProfile() {
      const scope = createCancelScope()
      const outcome = await gateway.getProfile(scope)
      if (outcome.kind === 'ok') {
        return {
          ok: true as const,
          profile: {
            email: outcome.value.email,
            emailVerified: null,
            balanceUsd: outcome.value.balanceUsd,
          },
        }
      }
      const failed = outcomeFailure(outcome)
      return {
        ok: false as const,
        ...(failed.i18nKey === undefined ? {} : { i18nKey: failed.i18nKey }),
        ...(failed.error === undefined ? {} : { error: failed.error }),
      }
    },
  }

  const fetchProfile = async (): Promise<AccountProfileSource | null> => {
    const res = await extras.fetchProfile()
    return res.ok ? res.profile : null
  }

  return { session, extras, fetchProfile, copyText }
}

/** 路由层用的 hook：容器变化才重建 */
export const useAccountScreenDeps = (
  container: AccountsContainerLike | null,
): AccountScreenDeps | null => useMemo(() => createAccountScreenDeps(container), [container])
