import { isKeyFormatInvalid } from '../../../../../src/services/api/keyFailure.js'
import { PROVIDER_SPECS, type ProviderSpec } from '../../../../../src/services/api/providers.js'

import type { ChatErrorExit } from './chatErrorText.js'
import { messages } from './chatI18n.js'

export type SendBlockCode =
  | 'base_url_empty'
  | 'base_url_no_protocol'
  | 'base_url_endpoint_path'
  | 'model_empty'
  | 'model_space'

export type SendGuardCode =
  | 'update_required'
  | 'no_credentials'
  | 'no_api_key'
  | 'api_key_format'
  | 'protocol_unsupported'
  | 'model_unavailable'
  | SendBlockCode

export type SendGuardAction = ChatErrorExit | null

export type SendGuardVerdict =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly code: SendGuardCode
      readonly telemetryCode?: string

      readonly message: string

      readonly actionLabel: string | null
      readonly action: SendGuardAction
    }

export type SendGuardInput = {
  readonly updateRequired: boolean

  readonly authenticated: boolean

  readonly apiKey: string

  readonly baseUrl: string

  readonly model: string

  readonly spec: ProviderSpec

  readonly managedSource?: boolean

  /** 托管渠道服务端最新上架模型清单（`status === 'ready'` 时提供；缺失/null 表示未获取或拉取失败，不误杀） */
  readonly managedAvailableModels?: readonly string[] | null

  readonly unsupportedProtocol?: boolean
}

const zh = messages.zh

export const SEND_GUARD_COPY = {
  sendBlockedUpdateRequired: zh['mobileChat.sendGuard.updateRequired'],
  sendBlockedNoCredentials: zh['mobileChat.sendGuard.noCredentials'],
  sendBlockedNoApiKey: zh['mobileChat.sendGuard.noApiKey'],
  sendBlockedManagedKeyMissing: zh['mobileChat.sendGuard.managedKeyMissing'],
  settingsApiKeyFormatBlocked: zh['mobileChat.sendGuard.apiKeyFormatBlocked'],
  sendBlockedProtocolUnsupported: zh['mobileChat.sendGuard.protocolUnsupported'],
  sendBlockedBaseUrlEmpty: zh['mobileChat.sendGuard.baseUrlEmpty'],
  sendBlockedBaseUrlNoProtocol: zh['mobileChat.sendGuard.baseUrlNoProtocol'],
  sendBlockedBaseUrlEndpointPath: zh['mobileChat.sendGuard.baseUrlEndpointPath'],
  sendBlockedModelEmpty: zh['mobileChat.sendGuard.modelEmpty'],
  sendBlockedModelSpace: zh['mobileChat.sendGuard.modelSpace'],
  sendBlockedOpenModels: zh['mobileChat.sendGuard.openModels'],
} as const

const CONFIG_COPY: Record<SendBlockCode, string> = {
  base_url_empty: SEND_GUARD_COPY.sendBlockedBaseUrlEmpty,
  base_url_no_protocol: SEND_GUARD_COPY.sendBlockedBaseUrlNoProtocol,
  base_url_endpoint_path: SEND_GUARD_COPY.sendBlockedBaseUrlEndpointPath,
  model_empty: SEND_GUARD_COPY.sendBlockedModelEmpty,
  model_space: SEND_GUARD_COPY.sendBlockedModelSpace,
}

const block = (
  code: SendGuardCode,
  message: string,
  actionLabel: string | null,
  action: SendGuardAction
): SendGuardVerdict => ({ ok: false, code, message, actionLabel, action })

export const hasUsableKey = (apiKey: string): boolean =>
  apiKey.trim() !== '' && !isKeyFormatInvalid(apiKey)

export const updateRequiredVerdict = (): SendGuardVerdict =>
  block('update_required', SEND_GUARD_COPY.sendBlockedUpdateRequired, null, null)

// ============================================================

// ============================================================

const ENDPOINT_PATHS_OF = (spec: ProviderSpec): string[] => [
  spec.paths.messages,
  spec.paths.models,
  ...(spec.paths.files ? [spec.paths.files] : []),
]

const endpointTailsOf = (path: string): string[] => {
  const segments = path.split('/').filter(Boolean)
  if (segments.length === 0) {
    return []
  }
  const tails = [`/${segments.join('/')}`, `/${segments[segments.length - 1]}`]
  if (segments.length >= 2) {
    tails.push(`/${segments.slice(-2).join('/')}`)
  }
  return tails
}

const tailsOfSpec = (spec: ProviderSpec): string[] => {
  const tails: string[] = []
  for (const path of ENDPOINT_PATHS_OF(spec)) {
    if (!path) {
      continue
    }
    for (const tail of endpointTailsOf(path)) {
      tails.push(tail.toLowerCase())
    }
  }
  return tails
}

const ENDPOINT_TAILS: readonly string[] = (() => {
  const unique = new Set(endpointTailsOf('/v1/responses'))
  for (const spec of PROVIDER_SPECS) {
    for (const tail of tailsOfSpec(spec)) {
      unique.add(tail)
    }
  }
  return Array.from(unique)
})()

const pathnameOf = (url: string): string | null => {
  try {
    return new URL(url).pathname.replace(/\/+$/, '')
  } catch {
    return null
  }
}

const hasEndpointPath = (url: string, spec: ProviderSpec): boolean => {
  const pathname = pathnameOf(url)
  if (!pathname) {
    return false
  }
  const lower = pathname.toLowerCase()
  // 当前渠道自己的接口先判（命中就是「本渠道的接口填进了地址」，最常见），再判其它渠道的
  for (const tail of tailsOfSpec(spec)) {
    if (lower.endsWith(tail)) {
      return true
    }
  }
  for (const tail of ENDPOINT_TAILS) {
    if (lower.endsWith(tail)) {
      return true
    }
  }
  return false
}

const checkConfig = (input: {
  readonly spec: ProviderSpec
  readonly baseUrl: string
  readonly model: string
}): SendBlockCode | null => {
  const baseUrl = input.baseUrl.trim()
  const model = input.model
  if (baseUrl === '') {
    return 'base_url_empty'
  }
  if (!/^https?:\/\//i.test(baseUrl)) {
    return 'base_url_no_protocol'
  }
  if (hasEndpointPath(baseUrl, input.spec)) {
    return 'base_url_endpoint_path'
  }
  if (model.trim() === '') {
    return 'model_empty'
  }
  // 首尾空格 + 中间空格 + 换行 / 制表符：模型名必须是连续的一串，上游对带空白的名字一律 400
  if (/\s/.test(model)) {
    return 'model_space'
  }
  return null
}

export const checkSendGuard = (input: SendGuardInput): SendGuardVerdict => {
  if (input.updateRequired) {
    return updateRequiredVerdict()
  }

  //    判据是**合取**：已登录就放行（Key 缺失由门 2 用「去填 Key」的口径说），
  //    未登录但有一把能用的 Key 也放行（自填渠道本来就是拿自己的 Key 直接发）。
  if (!input.authenticated && !hasUsableKey(input.apiKey)) {
    return block(
      'no_credentials',
      SEND_GUARD_COPY.sendBlockedNoCredentials,
      SEND_GUARD_COPY.sendBlockedOpenModels,
      'models'
    )
  }

  // ── 门 2：Key 本身（有身份但这一路没有 Key）。缺失与格式分开说：用户手上明明
  //    「有一把 Key」时，笼统说「没有 Key」只会让他以为 Key 被删了。
  if (input.apiKey.trim() === '') {
    // 托管来源（内置 / 自有后端）没有「让用户自己填 Key」这回事：Key 由账号服务发下来。
    // 所以这一档只说「去模型来源重新获取」，不说「去选择渠道」——
    // 渠道本来就是选好的，把人送回那里只会原地打转（真机表现：模型来源写着「内置服务 当前使用」，
    // 发送却报「还没有可用的 API Key」，用户找不到任何能按的东西）。
    return input.managedSource === true
      ? block(
          'no_api_key',
          SEND_GUARD_COPY.sendBlockedManagedKeyMissing,
          SEND_GUARD_COPY.sendBlockedOpenModels,
          'models'
        )
      : block(
          'no_api_key',
          SEND_GUARD_COPY.sendBlockedNoApiKey,
          SEND_GUARD_COPY.sendBlockedOpenModels,
          'models'
        )
  }
  if (isKeyFormatInvalid(input.apiKey)) {
    return block(
      'api_key_format',
      SEND_GUARD_COPY.settingsApiKeyFormatBlocked,
      SEND_GUARD_COPY.sendBlockedOpenModels,
      'models'
    )
  }

  if (input.unsupportedProtocol === true) {
    return block(
      'protocol_unsupported',
      SEND_GUARD_COPY.sendBlockedProtocolUnsupported,
      SEND_GUARD_COPY.sendBlockedOpenModels,
      'models'
    )
  }
  const configCode = checkConfig({ spec: input.spec, baseUrl: input.baseUrl, model: input.model })
  if (configCode !== null) {
    return block(
      configCode,
      CONFIG_COPY[configCode],
      SEND_GUARD_COPY.sendBlockedOpenModels,
      'models'
    )
  }

  // 托管来源下架拦截：服务端最新 /v1/models 已不含当前模型时，立即关闭调用并引导重新选择模型
  if (input.managedSource === true && Array.isArray(input.managedAvailableModels)) {
    const targetModel = input.model.trim()
    if (!input.managedAvailableModels.includes(targetModel)) {
      const message =
        input.managedAvailableModels.length === 0
          ? '当前暂无可用模型，请稍后再试。'
          : '当前模型已下架或不可用，请重新选择可用模型。'
      return block('model_unavailable', message, '选择其他模型', 'modelPicker')
    }
  }

  return { ok: true }
}
