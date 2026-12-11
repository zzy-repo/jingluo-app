/**
 * F14 更新：类型与端口。
 *
 * 本层不解析清单、不判渠道、不挑版本 —— 那些规则的**真源**在 `services/updateManifest.ts`
 * （`parseManifest` / `selectUpdate` / `readUpdateChannel`）。这里只把它们编排成
 * check → evaluate → openUpdate 三步，并在安装前**再跑一次完整性闸门**。
 *
 * 「生产不可绕过校验」在类型上就成立：
 *   · `openUpdate` 的安装器端口只接受 `VerifiedRelease`（sha256 / size / versionCode /
 *     artifactVariant / buildType 全部就位），拿不到这个类型就没法调用安装器；
 *   · 调用方传进来的 `decision` 只是一个**提示**，本层会把 release 与它逐字段比对，
 *     再独立重跑闸门 —— 伪造一个 `{ok:true}` 判定不会让安装器被调用。
 */
import type {
  ArtifactVariant,
  ManifestFetch,
  UpdateChannel,
  UpdateRelease,
  UpdateSelection,
} from '../../services/updateManifest.js'

/** 本机的更新身份：版本号 + 变体（变体错了原生侧会 VARIANT_MISMATCH，所以这里先拦）。 */
export type InstalledInfo = {
  versionCode: number
  artifactVariant: ArtifactVariant
}

/** 通过完整性闸门之后的 release：字段全部就位，可以直接交给安装器。 */
export type VerifiedRelease = UpdateRelease & {
  sha256: string
  size: number
  artifactVariant: ArtifactVariant
  buildType: UpdateChannel
}

export type UpdateDecision =
  | { ok: true; release: UpdateRelease; selection: UpdateSelection }
  | {
      ok: false
      reason: 'up-to-date' | 'no-installable-variant' | 'integrity' | 'policy-error'
      detail: string
      selection: UpdateSelection | null
    }

export type CheckOutcome =
  | { ok: true; rows: readonly UpdateRelease[]; base: string }
  | { ok: false; reason: 'network' | 'manifest' | 'aborted'; detail: string }

export type OpenUpdateOutcome =
  | { ok: true; status: string }
  | { ok: false; reason: 'not-evaluated' | 'integrity' | 'installer-failed'; detail: string }

/** 清单端口：生产 = `updateManifest.fetchManifest(signal)`（含新旧分发机的回退与脏清单重试）。 */
export interface UpdateManifestPort {
  fetch(signal: AbortSignal): Promise<ManifestFetch>
}

export type InstallRequest = { release: VerifiedRelease }

/** 安装器端口：生产 = `appUpdate.nativeUpdate`（下载 → 校验 SHA256 → 交给系统安装器）。 */
export interface UpdateInstallerPort {
  install(request: InstallRequest): Promise<{ status: string }>
}
