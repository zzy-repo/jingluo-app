/**
 * AppUpdatePort 的 fake 实现：脚本化的清单 + 可切换的验签结论。
 *
 * 合同测试用它证明三件事都能被拦住：渠道越界、签名缺失、签名不符。
 * `setSignatureDecision(false)` 复现「包不是我们签的」，`dropVerifier()` 复现
 * 「策略要求验签但宿主没有验签实现」—— 两条都必须抛，不允许降级成「先装上再说」。
 */
import {
  APP_UPDATE_PORT,
  AppUpdateError,
  DEFAULT_UPDATE_POLICY,
  validateCandidate,
  type AppUpdatePolicy,
  type AppUpdatePort,
  type ApplyResult,
  type InstalledAppInfo,
  type SignatureVerifier,
  type UpdateCandidate,
  type UpdateChannelName,
  type UpdateCheckResult,
} from '../../../apps/mobile/src/infrastructure/platform/appUpdatePort.js'
import {
  capabilityAvailable,
  capabilityDegraded,
  requireCapability,
  type Capability,
} from '@jingluo/contracts/capability'

export type FakeAppUpdateOptions = {
  installed?: InstalledAppInfo
  /** 每个渠道一份候选；缺的渠道视为没有更新 */
  candidates?: Partial<Record<UpdateChannelName, UpdateCandidate>>
  policy?: AppUpdatePolicy
  /** false = 宿主没有安装能力（Web 现场） */
  bridgeAvailable?: boolean
  /** 验签结论；undefined = 全部通过 */
  signatureDecision?: boolean
}

export type FakeAppUpdatePort = AppUpdatePort & {
  setCandidate(channel: UpdateChannelName, candidate: UpdateCandidate | null): void
  setSignatureDecision(decision: boolean): void
  /** 复现「没有验签实现」 */
  dropVerifier(): void
  /** 复现「下载 / 安装失败」 */
  failInstall(): void
  /** 记录装过什么（断言 apply 没被绕过） */
  readonly installedVersions: readonly number[]
}

export const createFakeAppUpdatePort = (options: FakeAppUpdateOptions = {}): FakeAppUpdatePort => {
  let installed: InstalledAppInfo = options.installed ?? { version: '1.0.0', versionCode: 100 }
  const candidates = new Map<UpdateChannelName, UpdateCandidate>(
    Object.entries(options.candidates ?? {}).flatMap(([channel, candidate]) =>
      // `null` = 这个渠道没有更新（与「没给这个渠道」同义），不能塞进 Map 当成一份空清单
      candidate === undefined || candidate === null
        ? []
        : [[channel as UpdateChannelName, candidate] as const]
    )
  )
  const policy = options.policy ?? DEFAULT_UPDATE_POLICY
  const bridgeAvailable = options.bridgeAvailable !== false
  let signatureDecision = options.signatureDecision ?? true
  let verifierDropped = false
  let installBroken = false
  const installedVersions: number[] = []
  const capability = (): Capability => {
    if (!bridgeAvailable) {
      return capabilityDegraded('notice-only', 'fake: 宿主不能安装，只能提示新版本')
    }
    if (policy.requiresSignature && verifierDropped) {
      return capabilityDegraded('missing-bridge', 'fake: 没有验签实现')
    }
    return capabilityAvailable()
  }
  const verify = async (candidate: UpdateCandidate): Promise<void> => {
    if (!policy.requiresSignature) {
      return
    }
    if (verifierDropped) {
      throw new AppUpdateError('signature-required', '策略要求验签，但没有注入验签实现：拒绝安装')
    }
    const verifier: SignatureVerifier = async () => signatureDecision
    if (!(await verifier(candidate))) {
      throw new AppUpdateError('signature-invalid', 'fake: 安装包签名与渠道公钥不匹配')
    }
  }
  const port: FakeAppUpdatePort = {
    capability,
    installed: async () => installed,
    async check(input): Promise<UpdateCheckResult> {
      if (!bridgeAvailable) {
        return {
          kind: 'notice-only',
          installed,
          noticeUrl: policy.noticeUrl ?? '',
          reason: 'fake: 当前宿主不能代为安装更新，请到发行页面获取新版本',
        }
      }
      requireCapability(APP_UPDATE_PORT, capability())
      const candidate = candidates.get(input.channel)
      if (candidate === undefined) {
        return { kind: 'up-to-date', installed }
      }
      validateCandidate(candidate, installed, policy)
      return { kind: 'available', installed, candidate }
    },
    async apply(candidate): Promise<ApplyResult> {
      requireCapability(APP_UPDATE_PORT, capability())
      if (!bridgeAvailable) {
        throw new AppUpdateError('blocked', 'fake: 宿主不能安装更新')
      }
      validateCandidate(candidate, installed, policy)
      await verify(candidate)
      if (installBroken) {
        throw new AppUpdateError('install-failed', 'fake: 安装失败')
      }
      installed = { version: candidate.version, versionCode: candidate.versionCode }
      installedVersions.push(candidate.versionCode)
      return { installed: true, versionCode: candidate.versionCode }
    },
    setCandidate(channel, candidate) {
      if (candidate === null) {
        candidates.delete(channel)
        return
      }
      candidates.set(channel, candidate)
    },
    setSignatureDecision(decision) {
      signatureDecision = decision
    },
    dropVerifier() {
      verifierDropped = true
    },
    failInstall() {
      installBroken = true
    },
    get installedVersions() {
      return installedVersions
    },
  }
  return port
}
