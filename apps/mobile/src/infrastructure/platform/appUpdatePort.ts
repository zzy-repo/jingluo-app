/** AppUpdatePort contract & single candidate-gate source (channel, URL, sha256, anti-downgrade, runtimeVersion, signature). */
import { BUILD_TYPES, type BuildType } from '../../../../../shared/build-types.mjs'
import type { Capability } from '@jingluo/contracts/capability'

export const APP_UPDATE_PORT = 'appUpdatePort'
export type UpdateChannelName = BuildType | 'internal'
export type InstalledAppInfo = { readonly version: string; readonly versionCode: number }

export type UpdateCandidate = {
  readonly channel: UpdateChannelName
  readonly version: string
  readonly versionCode: number
  readonly url: string
  readonly sha256: string
  readonly size: number
  readonly signature?: string
  readonly runtimeVersion?: string
}

export type UpdateCheckResult =
  | { readonly kind: 'up-to-date'; readonly installed: InstalledAppInfo }
  | { readonly kind: 'available'; readonly installed: InstalledAppInfo; readonly candidate: UpdateCandidate }
  | { readonly kind: 'notice-only'; readonly installed: InstalledAppInfo; readonly noticeUrl: string; readonly reason: string }

export type AppUpdateErrorKind =
  | 'blocked' | 'channel-not-allowed' | 'invalid-candidate' | 'signature-required' | 'signature-invalid' | 'install-failed'

export class AppUpdateError extends Error {
  readonly kind: AppUpdateErrorKind
  constructor(kind: AppUpdateErrorKind, message: string, cause?: unknown) {
    super(message)
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause
    this.name = 'AppUpdateError'
    this.kind = kind
  }
}

export type AppUpdatePolicy = {
  readonly allowedChannels: readonly UpdateChannelName[]
  readonly requiresSignature: boolean
  readonly runtimeVersion?: string
  readonly allowInsecureDistribution?: boolean
  readonly noticeUrl?: string
}

export type SignatureVerifier = (candidate: UpdateCandidate) => Promise<boolean>
export type ApplyResult = { readonly installed: true; readonly versionCode: number }
export type UpdateProgressPhase = 'downloading' | 'verifying' | 'installing' | 'ready'

export type UpdateApplyProgress = {
  readonly phase: UpdateProgressPhase
  readonly progress: number | null
  readonly receivedBytes: number
  readonly totalBytes: number | null
}

export type ApplyOptions = { readonly onProgress?: (progress: UpdateApplyProgress) => void }

export interface AppUpdatePort {
  capability(): Capability
  installed(): Promise<InstalledAppInfo>
  check(input: { channel: UpdateChannelName }): Promise<UpdateCheckResult>
  apply(candidate: UpdateCandidate, options?: ApplyOptions): Promise<ApplyResult>
}

export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/
export const DEFAULT_UPDATE_POLICY: AppUpdatePolicy = { allowedChannels: BUILD_TYPES, requiresSignature: true }

export const validateCandidate = (
  candidate: UpdateCandidate,
  installed: InstalledAppInfo,
  policy: AppUpdatePolicy,
): void => {
  if (!policy.allowedChannels.includes(candidate.channel)) {
    throw new AppUpdateError('channel-not-allowed', `渠道 ${candidate.channel} 不在允许列表内（${policy.allowedChannels.join('/')}）`)
  }
  let url: URL
  try { url = new URL(candidate.url) } catch {
    throw new AppUpdateError('invalid-candidate', `安装包地址不是合法 URL: ${candidate.url}`)
  }
  if (url.protocol !== 'https:') {
    if (policy.allowInsecureDistribution !== true) {
      throw new AppUpdateError('invalid-candidate', `安装包地址必须是 https（当前 ${url.protocol}）`)
    }
    if (url.protocol !== 'http:') {
      throw new AppUpdateError('invalid-candidate', `安装包地址协议不在允许范围（当前 ${url.protocol}）`)
    }
  }
  if (!SHA256_HEX_PATTERN.test(candidate.sha256)) {
    throw new AppUpdateError('invalid-candidate', 'sha256 必须是 64 位小写十六进制')
  }
  if (!Number.isInteger(candidate.size) || candidate.size <= 0) {
    throw new AppUpdateError('invalid-candidate', `安装包大小非法: ${String(candidate.size)}`)
  }
  if (!Number.isInteger(candidate.versionCode) || candidate.versionCode <= installed.versionCode) {
    throw new AppUpdateError('invalid-candidate', `候选版本 ${String(candidate.versionCode)} 不高于已安装 ${String(installed.versionCode)}`)
  }
  if (policy.runtimeVersion !== undefined && candidate.runtimeVersion !== policy.runtimeVersion) {
    throw new AppUpdateError('invalid-candidate', `runtimeVersion 不兼容：候选 ${candidate.runtimeVersion ?? '(空)'}，当前 ${policy.runtimeVersion}`)
  }
}

export const enforceCandidateGates = async (
  candidate: UpdateCandidate,
  installed: InstalledAppInfo,
  policy: AppUpdatePolicy,
  verifySignature: SignatureVerifier | null,
): Promise<void> => {
  validateCandidate(candidate, installed, policy)
  if (!policy.requiresSignature) return
  if (verifySignature === null) {
    throw new AppUpdateError('signature-required', '策略要求验签，但没有注入验签实现：拒绝安装')
  }
  let accepted: boolean
  try { accepted = await verifySignature(candidate) } catch (error) {
    throw new AppUpdateError('signature-invalid', `安装包验签过程失败: ${String(error)}`, error)
  }
  if (!accepted) throw new AppUpdateError('signature-invalid', '安装包签名与渠道公钥不匹配')
}

export const APP_UPDATE_PORT_METHODS: readonly string[] = ['capability', 'installed', 'check', 'apply']
