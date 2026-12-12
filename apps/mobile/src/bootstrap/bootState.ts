/** Mutually exclusive four-state boot projection (`ready` / `blocked` / `version-too-new` / `recovering`). */
import type { RescueBackupCapability } from '../shell/adapters/bootPorts.js'
import type { StartupRescueEvidence } from '../shell/startupRescueEvidence.js'
import type { AssemblyGap } from '../shell/featureWiring.js'
import type { BootstrapOutcome, BootPhase } from '../shell/bootstrap.js'

export const BOOT_STATE_KINDS = ['ready', 'blocked', 'version-too-new', 'recovering'] as const
export type BootStateKind = (typeof BOOT_STATE_KINDS)[number]

export type BlockedBootState = {
  readonly kind: 'blocked'
  readonly code: string
  readonly subStage?: string | null
  readonly reason: string
  readonly gaps: readonly AssemblyGap[]
  readonly rescueEvidence?: StartupRescueEvidence
  readonly backupRestore?: RescueBackupCapability
}

export type ReadyBootState = { readonly kind: 'ready'; readonly reason: string; readonly boot: BootstrapOutcome }

export type VersionTooNewBootState = {
  readonly kind: 'version-too-new'
  readonly reason: string
  readonly foundVersion: number | null
  readonly supportedVersion: number
}

export type RecoveringBootState = {
  readonly kind: 'recovering'
  readonly reason: string
  readonly phase: BootPhase
  readonly subStage?: string | null
  readonly recoveryOptions: readonly string[]
  readonly failure: { readonly code: string; readonly message: string } | null
}

export type BootState = ReadyBootState | BlockedBootState | VersionTooNewBootState | RecoveringBootState

/** Only `ready` may mount the main UI; single source of truth for the shell guard. */
export const mayRenderMainUi = (state: BootState): state is ReadyBootState => state.kind === 'ready'

export type BootStateSummary = {
  readonly kind: BootStateKind
  readonly title: string
  readonly detail: string
  readonly showsRecovery: boolean
}

export const describeBootState = (state: BootState): BootStateSummary => {
  switch (state.kind) {
    case 'ready': return { kind: 'ready', title: '已就绪', detail: state.reason, showsRecovery: false }
    case 'blocked': return { kind: 'blocked', title: '本机装配失败', detail: state.reason, showsRecovery: false }
    case 'version-too-new': return { kind: 'version-too-new', title: '数据版本比本应用新', detail: state.reason, showsRecovery: true }
    case 'recovering': return { kind: 'recovering', title: '进入恢复模式', detail: state.reason, showsRecovery: true }
  }
}

export const recoveringFromBoot = (boot: BootstrapOutcome): RecoveringBootState => ({
  kind: 'recovering',
  reason: boot.phase === 'migration-failed'
    ? '上次迁移未完成或失败；数据保持原样，请从恢复入口重试或导出'
    : `启动落在 ${boot.phase}：状态不可信或需要人工处理，先给恢复入口，不进应用`,
  phase: boot.phase,
  recoveryOptions: boot.recoveryOptions,
  failure: boot.failure ?? null,
})

export const readyOrRecovering = (boot: BootstrapOutcome): BootState =>
  boot.phase === 'normal'
    ? { kind: 'ready', reason: '装配完成、持久化已读、迁移稳态，进入主界面', boot }
    : recoveringFromBoot(boot)
