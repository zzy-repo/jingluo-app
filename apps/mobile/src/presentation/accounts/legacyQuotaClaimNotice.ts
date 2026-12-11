/** 登录后历史额度认领最小纯函数（供账号会话与单测使用）。 */
export type LegacyQuotaClaimStatusLike = 'idle' | 'disabled' | 'superseded' | 'claimed' | 'empty' | 'failed'
import { formatYuan } from './accountStatusViewModel.js'

export interface ClaimSnapshotLike {
  readonly status: LegacyQuotaClaimStatusLike
  readonly quotaYuan: number | null
  readonly claimEpoch: number
  readonly message: string | null
}

export interface QuotaNotice {
  readonly visible: boolean
  readonly amountYuan: number | null
  readonly messageKey: string
  readonly params: Record<string, string | number>
  readonly dismissKey: string
}

export const HIDDEN_QUOTA_NOTICE: QuotaNotice = Object.freeze({
  visible: false,
  amountYuan: null,
  messageKey: '',
  params: {},
  dismissKey: 'auth.quota.dismiss',
})

export const toQuotaNotice = (snapshot: ClaimSnapshotLike | null): QuotaNotice => {
  if (snapshot === null || snapshot.status !== 'claimed') return HIDDEN_QUOTA_NOTICE
  const amount = snapshot.quotaYuan
  if (amount === null || !Number.isFinite(amount) || amount <= 0) return HIDDEN_QUOTA_NOTICE
  const text = formatYuan(amount)
  if (text === null) return HIDDEN_QUOTA_NOTICE
  return { visible: true, amountYuan: amount, messageKey: 'auth.quota.claimed', params: { amount: text }, dismissKey: 'auth.quota.dismiss' }
}

export const dismissQuotaNotice = (_notice?: QuotaNotice): QuotaNotice => {
  void _notice
  return HIDDEN_QUOTA_NOTICE
}

export interface PostLoginClaimResult {
  readonly status: LegacyQuotaClaimStatusLike
  readonly quotaYuan: number | null
  readonly deviceFpWritten: boolean
  readonly steps: readonly string[]
  readonly claimEpoch: number
  readonly notice: QuotaNotice
}

export interface PostLoginClaimDeps {
  readonly enabled: boolean
  readonly writeDeviceFingerprint: () => Promise<string | null>
  readonly claimRequest: (
    deviceFp: string | null,
  ) => Promise<{ readonly ok: true; readonly quotaYuan: number | null } | { readonly ok: false; readonly message: string }>
  readonly getSessionEpoch: () => number
  readonly nowMs?: () => number
}

export interface PostLoginClaim {
  run(): Promise<PostLoginClaimResult>
}

export const createPostLoginClaim = (deps: PostLoginClaimDeps): PostLoginClaim => {
  let running: Promise<PostLoginClaimResult> | null = null
  const emptyResult = (
    status: LegacyQuotaClaimStatusLike,
    claimEpoch: number,
    steps: readonly string[] = [],
    deviceFpWritten = false,
  ): PostLoginClaimResult => ({ status, quotaYuan: null, deviceFpWritten, steps, claimEpoch, notice: HIDDEN_QUOTA_NOTICE })

  const execute = async (): Promise<PostLoginClaimResult> => {
    const claimEpoch = deps.getSessionEpoch()
    const epochChanged = (): boolean => deps.getSessionEpoch() !== claimEpoch
    if (!deps.enabled) return emptyResult('disabled', claimEpoch)

    const steps = ['fingerprint']
    let deviceFp: string | null = null
    try {
      deviceFp = await deps.writeDeviceFingerprint()
    } catch {
      deviceFp = null
    }
    if (epochChanged()) return emptyResult('superseded', claimEpoch, steps, deviceFp !== null)

    steps.push('claim')
    let response: Awaited<ReturnType<PostLoginClaimDeps['claimRequest']>>
    try {
      response = await deps.claimRequest(deviceFp)
    } catch {
      return emptyResult('failed', claimEpoch, steps, deviceFp !== null)
    }
    if (epochChanged()) return emptyResult('superseded', claimEpoch, steps, deviceFp !== null)

    steps.push('state')
    if (!response.ok) return emptyResult('failed', claimEpoch, steps, deviceFp !== null)

    const amount = response.quotaYuan
    const positive = amount !== null && Number.isFinite(amount) && amount > 0
    const snapshot: ClaimSnapshotLike = { status: positive ? 'claimed' : 'empty', quotaYuan: amount, claimEpoch, message: null }
    return { status: snapshot.status, quotaYuan: amount, deviceFpWritten: deviceFp !== null, steps, claimEpoch, notice: toQuotaNotice(snapshot) }
  }

  return {
    run(): Promise<PostLoginClaimResult> {
      running ??= execute().finally(() => { running = null })
      return running
    },
  }
}
