/** Recompute the six runtime capabilities from actual slot wiring and port reports (never promotes blocked to available). */
import type { CapabilityReport, CapabilityStatus, MobileCapability, MobilePlatform, PlatformCapabilityReport } from '../shell/composeRoot.js'
import type { PortRegistry, PortSlot } from '../shell/featureWiring.js'
import type { CapabilityStatus as PortCapabilityStatus } from '../infrastructure/platform/contracts.js'
import { describeAssembly } from '../shell/featureWiring.js'

export type CapabilitySource = {
  readonly slot: PortSlot
  readonly member: string | null
  readonly adapter: 'clipboardAudio' | 'appUpdate' | null
  readonly purpose: string
}

export const CAPABILITY_SOURCES: Readonly<Record<MobileCapability, CapabilitySource>> = {
  'sqlite-main-store': { slot: 'sqlite', member: 'target', adapter: null, purpose: '主库：会话 / 消息 / 附件的真实落盘（迁移目标库 + 第二见证人）' },
  'secure-credentials': { slot: 'host-ports', member: 'secureStore', adapter: null, purpose: '凭据安全存储：登录 token 与模型 Key（Keystore / Keychain）' },
  'files-and-originals': { slot: 'host-ports', member: 'files', adapter: null, purpose: '原件文件：附件字节的读写与删除' },
  'archive-share': { slot: 'native-adapters', member: 'adapters', adapter: null, purpose: '归档导出与系统分享入口（平台适配器组）' },
  speech: { slot: 'native-adapters', member: 'adapters', adapter: 'clipboardAudio', purpose: '语音朗读 / 音频播放（剪贴板音频端口自报能力）' },
  'in-app-update': { slot: 'native-adapters', member: 'adapters', adapter: 'appUpdate', purpose: '应用内更新：预下载与分段进度 → SHA-256/签名验真 → 交系统安装器（仅签名 Android 包）' },
}

export type CapabilityAssessment = { readonly status: CapabilityStatus; readonly reason: string }
export type CapabilityTable = Readonly<Record<MobileCapability, CapabilityAssessment>>

export type DeriveCapabilitiesInput = {
  readonly platform: MobilePlatform
  readonly registry: PortRegistry
  readonly adapterCapabilities?: PlatformCapabilityReport
}

const blockedToUnavailable = (status: PortCapabilityStatus): CapabilityStatus =>
  status === 'blocked' ? 'unavailable' : status

const adapterStatus = (report: PlatformCapabilityReport, key: 'clipboardAudio' | 'appUpdate'): CapabilityAssessment => {
  const capability = key === 'appUpdate' ? report.appUpdate : report.clipboardAudio.audio
  return { status: blockedToUnavailable(capability.status), reason: capability.detail || capability.status }
}

/** Order: missing slot -> adapter self-report -> platform baseline. */
export const deriveCapabilityTable = (input: DeriveCapabilitiesInput): CapabilityTable => {
  const bySlot = new Map(describeAssembly(input.registry).map((row) => [row.slot, row]))
  const table = {} as Record<MobileCapability, CapabilityAssessment>
  for (const capability of Object.keys(CAPABILITY_SOURCES) as MobileCapability[]) {
    const source = CAPABILITY_SOURCES[capability]
    const row = bySlot.get(source.slot)
    if (row === undefined || !row.wired) {
      table[capability] = { status: 'unavailable', reason: `${source.purpose}：${row?.waitingFor ?? `槽位 ${source.slot} 未注册`}` }
      continue
    }
    if (source.adapter !== null && input.adapterCapabilities !== undefined) {
      const reported = adapterStatus(input.adapterCapabilities, source.adapter)
      const webAvailable = reported.status === 'available' && input.platform === 'web'
      table[capability] = {
        status: webAvailable ? 'degraded' : reported.status,
        reason: webAvailable ? `${source.purpose}：Web 介质与目标基线不同` : `${source.purpose}：${reported.reason}`,
      }
      continue
    }
    table[capability] = input.platform === 'web'
      ? { status: 'degraded', reason: `${source.purpose}：Web 介质与目标基线不同（非原生 Keystore / 文件系统）` }
      : { status: 'available', reason: `${source.purpose}：槽位 ${source.slot} 已装配` }
  }
  return table
}

export const toCapabilityReport = (table: CapabilityTable): CapabilityReport => ({
  'sqlite-main-store': table['sqlite-main-store'].status,
  'secure-credentials': table['secure-credentials'].status,
  'files-and-originals': table['files-and-originals'].status,
  'archive-share': table['archive-share'].status,
  speech: table.speech.status,
  'in-app-update': table['in-app-update'].status,
})

export type CapabilityRow = CapabilityAssessment & { readonly capability: MobileCapability; readonly slot: PortSlot }

export const describeCapabilities = (input: DeriveCapabilitiesInput): readonly CapabilityRow[] => {
  const table = deriveCapabilityTable(input)
  return (Object.keys(CAPABILITY_SOURCES) as MobileCapability[]).map((capability) => ({
    capability, slot: CAPABILITY_SOURCES[capability].slot, ...table[capability],
  }))
}
