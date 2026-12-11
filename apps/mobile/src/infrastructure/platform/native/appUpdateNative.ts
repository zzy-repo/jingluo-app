/** Android AppUpdatePort adapter: delegates gate checks to `enforceCandidateGates` and verifies native download/install. */
import {
  APP_UPDATE_PORT, AppUpdateError, DEFAULT_UPDATE_POLICY, enforceCandidateGates, validateCandidate,
  type AppUpdateErrorKind, type AppUpdatePolicy, type AppUpdatePort, type ApplyOptions, type ApplyResult,
  type InstalledAppInfo, type SignatureVerifier, type UpdateApplyProgress, type UpdateCandidate, type UpdateChannelName, type UpdateCheckResult,
} from '../appUpdatePort.js'
import { capabilityAvailable, capabilityDegraded, capabilityBlocked, requireCapability, type Capability } from '@jingluo/contracts/capability'

export type NativeUpdateDownloadInput = { readonly id: string; readonly url: string; readonly sha256: string; readonly size: number; readonly versionCode: number }
export type NativeUpdateInstallInput = { readonly sha256: string; readonly size: number; readonly versionCode: number }

export type AppUpdateModule = {
  installed?(): Promise<unknown>
  latest?(channel: UpdateChannelName): Promise<unknown>
  download?(input: NativeUpdateDownloadInput): Promise<unknown>
  install?(input: NativeUpdateInstallInput): Promise<unknown>
  verifySignature?(input: { readonly url: string; readonly sha256: string; readonly signature?: string }): Promise<unknown>
  cancel?(id: string): Promise<unknown>
  onDownloadProgress?(listener: (frame: unknown) => void): (() => void) | { readonly remove?: () => void }
}
export type NativeAppUpdateOptions = { module: AppUpdateModule | null; policy?: AppUpdatePolicy }

const REQUIRED_ABILITIES = [
  ['installed', '读已安装版本（installed）'], ['download', '下载并逐字节校验 APK（download）'],
  ['install', 'FileProvider 拉起系统安装器（install）'], ['verifySignature', '安装包签名证书比对（verifySignature）'],
] as const satisfies readonly (readonly [keyof AppUpdateModule, string])[]

const NATIVE_FAILURE_KINDS: Readonly<Record<string, AppUpdateErrorKind>> = {
  HASH_MISMATCH: 'invalid-candidate', SIZE_MISMATCH: 'invalid-candidate', INVALID_HASH: 'invalid-candidate',
  INVALID_URL: 'invalid-candidate', INVALID_SIZE: 'invalid-candidate', PACKAGE_MISMATCH: 'invalid-candidate',
  VARIANT_MISMATCH: 'invalid-candidate', VERSION_MISMATCH: 'invalid-candidate',
  SIGNATURE_MISMATCH: 'signature-invalid', CANCELLED: 'install-failed',
}

const nativeFailure = (error: unknown, what: string): AppUpdateError => {
  const code = typeof error === 'string' ? error.trim() : error instanceof Error ? error.message.trim() : ''
  return new AppUpdateError(NATIVE_FAILURE_KINDS[code] ?? 'install-failed', `${what}：${code || '原生侧没有给出错误码'}`, error)
}
const recordOf = (raw: unknown): Record<string, unknown> => (raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {})

const installedInfoOf = (raw: unknown): InstalledAppInfo => {
  const { version, versionCode } = recordOf(raw)
  if (typeof version !== 'string' || typeof versionCode !== 'number' || !Number.isInteger(versionCode)) {
    throw new AppUpdateError('blocked', '原生 installed() 的返回缺 version / 整数 versionCode：读不到已安装版本')
  }
  return { version, versionCode }
}

const candidateOf = (raw: unknown): UpdateCandidate => {
  const r = recordOf(raw)
  const { channel, url, sha256, version, versionCode, size } = r
  if (typeof channel !== 'string' || typeof version !== 'string' || typeof url !== 'string' ||
      typeof sha256 !== 'string' || typeof versionCode !== 'number' || typeof size !== 'number') {
    throw new AppUpdateError('invalid-candidate', '原生 latest() 的候选字段不全（channel / version / versionCode / url / sha256 / size）')
  }
  return {
    channel: channel as UpdateChannelName, version, versionCode, url, sha256, size,
    ...(typeof r.signature === 'string' ? { signature: r.signature } : {}),
    ...(typeof r.runtimeVersion === 'string' ? { runtimeVersion: r.runtimeVersion } : {}),
  }
}

const finiteNonNegative = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null)

const normalizeProgressFrame = (raw: unknown, allowedIds: ReadonlySet<string>): UpdateApplyProgress | null => {
  const r = recordOf(raw)
  if (typeof r.id !== 'string' || !allowedIds.has(r.id)) return null
  const receivedBytes = finiteNonNegative(r.received) ?? 0
  const rawTotal = finiteNonNegative(r.total)
  const totalBytes = rawTotal !== null && rawTotal > 0 ? rawTotal : null
  const phase: UpdateApplyProgress['phase'] =
    r.phase === 'ready' ? 'verifying' : r.phase === 'verifying' || r.phase === 'downloading' ? r.phase : totalBytes !== null && receivedBytes >= totalBytes ? 'verifying' : 'downloading'
  const rawProgress = typeof r.progress === 'number' && Number.isFinite(r.progress) ? r.progress : null
  const progress = phase === 'verifying'
    ? Math.min(0.99, Math.max(0.9, rawProgress !== null && rawProgress >= 0.9 ? rawProgress : totalBytes !== null ? 0.9 + 0.08 * Math.min(1, receivedBytes / totalBytes) : 0.9))
    : rawProgress !== null && rawProgress >= 0 ? Math.min(0.8999, Math.max(0, rawProgress))
      : totalBytes !== null ? Math.min(0.8999, Math.max(0, 0.9 * (receivedBytes / totalBytes))) : null
  return { phase, progress, receivedBytes, totalBytes }
}

export const createNativeAppUpdatePort = (options: NativeAppUpdateOptions): AppUpdatePort => {
  const module = options.module
  const policy = options.policy ?? DEFAULT_UPDATE_POLICY
  let sequence = 0
  const capability = (): Capability => {
    if (module === null) return capabilityBlocked('missing-bridge', '没有注入 AppUpdate 原生模块：本适配器只在 Android 侧可用')
    const missing = REQUIRED_ABILITIES.filter(([key]) => typeof module[key] !== 'function').map(([, label]) => label)
    return missing.length > 0
      ? capabilityDegraded('missing-bridge', `原生更新模块缺少能力：${missing.join('、')}。检查更新仍可用，但安装一律拒绝`)
      : capabilityAvailable()
  }
  const requireModule = (): AppUpdateModule => {
    requireCapability(APP_UPDATE_PORT, capability())
    if (module === null) throw new AppUpdateError('blocked', '没有注入 AppUpdate 原生模块')
    return module
  }
  const verifierOf = (native: AppUpdateModule): SignatureVerifier | null =>
    native.verifySignature === undefined ? null : async (c) =>
      (await native.verifySignature!({ url: c.url, sha256: c.sha256, signature: c.signature })) === true
  const readInstalled = async (): Promise<InstalledAppInfo> => {
    const installed = requireModule().installed
    if (installed === undefined) throw new AppUpdateError('blocked', '原生模块没有 installed()：读不到已安装版本')
    return installedInfoOf(await installed())
  }
  return {
    capability,
    installed: readInstalled,
    async check(input): Promise<UpdateCheckResult> {
      const installed = await readInstalled()
      const latest = requireModule().latest
      if (latest === undefined) throw new AppUpdateError('blocked', '原生模块没有 latest(channel)：拿不到候选版本')
      const raw = await latest(input.channel)
      if (raw === null || raw === undefined) return { kind: 'up-to-date', installed }
      const candidate = candidateOf(raw)
      validateCandidate(candidate, installed, policy)
      return { kind: 'available', installed, candidate }
    },
    async apply(candidate, options?: ApplyOptions): Promise<ApplyResult> {
      const native = requireModule()
      const installed = await readInstalled()
      const id = `app-update-${++sequence}`
      const allowedIds = new Set(['verify', id])
      let highWater = 0
      const emitProgress = (event: UpdateApplyProgress): void => {
        if (!options?.onProgress) return
        const progress = event.progress !== null ? (highWater = Math.max(highWater, event.progress)) : null
        try { options.onProgress({ ...event, progress }) } catch { /* ignore observer error */ }
      }
      const unsub = options?.onProgress && typeof native.onDownloadProgress === 'function'
        ? native.onDownloadProgress((frame) => { const n = normalizeProgressFrame(frame, allowedIds); if (n) emitProgress(n) })
        : undefined
      try {
        await enforceCandidateGates(candidate, installed, policy, verifierOf(native))
        if (!native.download || !native.install) throw new AppUpdateError('blocked', '原生模块缺少 download() / install()')
        let downloaded: unknown
        try {
          downloaded = await native.download({ id, url: candidate.url, sha256: candidate.sha256, size: candidate.size, versionCode: candidate.versionCode })
        } catch (error) { throw nativeFailure(error, '下载或校验失败') }
        const rawDigest = recordOf(downloaded).sha256
        if (typeof rawDigest !== 'string') throw new AppUpdateError('invalid-candidate', '原生 download() 没有交回它实际校验过的 sha256：拒绝继续')
        const digest = rawDigest.trim().toLowerCase()
        if (digest !== candidate.sha256) throw new AppUpdateError('invalid-candidate', `下载回来的包摘要与候选不符（${digest} ≠ ${candidate.sha256}）：拒绝安装`)
        emitProgress({ phase: 'installing', progress: Math.max(highWater, 0.99), receivedBytes: candidate.size, totalBytes: candidate.size })
        let installedRaw: unknown
        try {
          installedRaw = await native.install({ sha256: candidate.sha256, size: candidate.size, versionCode: candidate.versionCode })
        } catch (error) { throw nativeFailure(error, '打开系统安装器失败') }
        const status = typeof recordOf(installedRaw).status === 'string' ? (recordOf(installedRaw).status as string) : ''
        if (status === 'permission-required') throw new AppUpdateError('blocked', '需要用户允许「安装未知来源应用」：授权之后也必须由用户再次点安装，不能自动装')
        if (status !== 'installer-opened') throw new AppUpdateError('install-failed', `系统安装器未拉起（原生返回 status=${status || '(空)'}）`)
        emitProgress({ phase: 'ready', progress: 1, receivedBytes: candidate.size, totalBytes: candidate.size })
        return { installed: true, versionCode: candidate.versionCode }
      } finally {
        if (typeof unsub === 'function') unsub()
        else unsub?.remove?.()
      }
    },
  }
}
