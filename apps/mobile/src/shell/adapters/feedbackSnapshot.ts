/**
 * 反馈导出载荷的**快照组装器**（Issue #153 = `#151` 缺口一）。
 *
 * 为什么需要它：`LogSnapshot = Omit<FeedbackPayload, 'feedback' | 'screenshot'>`，
 * 不是只给 `logs` 就行——还要 `app` / `device` / `client` 三段。`#151` 缺口二落的
 * `mobileLogBuffer` 只有日志，缺这三段就没法调 `buildFeedbackExport`。
 *
 * 取值原则（**不用常量占位**）：
 *   · `app.version` / `versionCode` / `buildType` 由装配点从构建期常量传入（真值）；
 *   · `device` 能从平台取到的都取真的（`Platform.Version`、屏幕尺寸、locale、UA、像素比、核数）；
 *   · 取不到的（如 RN 壳没有 WebView 内核）**按类型契约写 `'unknown'`**——
 *     `DeviceInfo.model` 的注释原文就是「拿不到写 unknown」，这是规范写法，不是糊数据；
 *   · `clientId` 落 `StorageLike`（Web = localStorage，真机 = 调用方注入的实现），跨启动稳定；
 *     `sessionId` 每次装配新生成，用于区分「这是哪一次运行」。
 */
import { Dimensions, PixelRatio, Platform } from 'react-native'
import {
  FEEDBACK_SCHEMA_VERSION,
  type LogEntry,
  type LogSnapshot,
  type SystemInfo,
} from '../logging.js'
import type { StorageLike } from './storage.js'

const CLIENT_ID_KEY = 'jingluo.feedback.clientId'

export type SnapshotAssemblerInput = {
  readonly storage: StorageLike
  readonly appVersion: string
  readonly versionCode: number
  readonly buildType: string
  readonly now?: () => number
  readonly randomId?: () => string
}

const fallbackRandomId = (): string => {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (typeof c?.randomUUID === 'function') {
    return c.randomUUID()
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

const readModel = (): string => {
  const constants = (Platform as unknown as { constants?: { Model?: unknown; Brand?: unknown } }).constants
  const model = constants?.Model
  if (typeof model === 'string' && model.trim() !== '') {
    return model.trim()
  }
  return 'unknown'
}

const readUserAgent = (): string | undefined => {
  const ua = (globalThis as unknown as { navigator?: { userAgent?: unknown } }).navigator?.userAgent
  return typeof ua === 'string' && ua !== '' ? ua.slice(0, 200) : undefined
}

const readNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

/** `Platform.constants` 里的字符串字段；缺 / 空 → undefined（调用方据此**不写**该键，而不是写 unknown 糊过去） */
const readConstant = (name: 'Brand' | 'Manufacturer'): string | undefined => {
  const value = (Platform as unknown as { constants?: Record<string, unknown> }).constants?.[name]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * 基准 `device.system`（#153 复验：缺整块）。只放**本机此刻确实读得到**的字段：
 *   · 版本：`appVersionName` / `appVersionCode`（构建期真值；0 = 没有，不写）；
 *   · 网络：`online` ← `navigator.onLine`、`networkType` ← `navigator.connection.effectiveType`（两者只有 Web 宿主有；
 *     原生端没有同步读口，**不写**，不编 `wifi`）；
 *   · 屏幕：`density` ← `PixelRatio.get()`、`fontScale` ← `PixelRatio.getFontScale()`；
 *   · Android：`androidSdk` ← `Platform.Version`、`brand` / `manufacturer` ← `Platform.constants`。
 * 基准里的 `capabilities / nativeCapabilities / polyfilled / webviewPackage` 是 WebView 内核探针，RN 壳不存在，整体不写。
 */
/** 屏幕密度 / 字体缩放：任一项读不到（旧运行时 / 测试替身没有该 API）就**不写**这一项，采集不许因此失败 */
const pixelFacts = (): { density?: number; fontScale?: number } => {
  const read = (fn: unknown): number | undefined => {
    try {
      const value = typeof fn === 'function' ? (fn as () => unknown)() : undefined
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined
    } catch {
      return undefined
    }
  }
  const density = read(PixelRatio.get)
  const fontScale = read(PixelRatio.getFontScale)
  return { ...(density === undefined ? {} : { density }), ...(fontScale === undefined ? {} : { fontScale }) }
}

const readSystemInfo = (input: { readonly appVersion: string; readonly versionCode: number }): SystemInfo => {
  const nav = (globalThis as unknown as { navigator?: { onLine?: unknown; connection?: { effectiveType?: unknown } } }).navigator
  const effectiveType = nav?.connection?.effectiveType
  const sdk = Platform.OS === 'android' && typeof Platform.Version === 'number' ? Platform.Version : undefined
  const brand = readConstant('Brand')
  const manufacturer = readConstant('Manufacturer')
  return {
    ...(input.appVersion === 'unknown' ? {} : { appVersionName: input.appVersion }),
    ...(input.versionCode > 0 ? { appVersionCode: input.versionCode } : {}),
    ...(typeof nav?.onLine === 'boolean' ? { online: nav.onLine } : {}),
    ...(typeof effectiveType === 'string' && effectiveType !== '' ? { networkType: effectiveType } : {}),
    ...pixelFacts(),
    ...(sdk === undefined ? {} : { androidSdk: sdk }),
    ...(brand === undefined ? {} : { brand }),
    ...(manufacturer === undefined ? {} : { manufacturer }),
  }
}

export const assembleFeedbackSnapshot = async (
  input: SnapshotAssemblerInput,
  logs: readonly LogEntry[],
): Promise<LogSnapshot> => {
  const randomId = input.randomId ?? fallbackRandomId
  /** `StorageLike` 是同步的 getItem / setItem（见 `storage.ts:11-15`） */
  let clientId = input.storage.getItem(CLIENT_ID_KEY)
  if (clientId === null || clientId.trim() === '') {
    clientId = randomId()
    input.storage.setItem(CLIENT_ID_KEY, clientId)
  }
  const window = Dimensions.get('window')
  const nav = (globalThis as unknown as { navigator?: Record<string, unknown> }).navigator
  const locale =
    typeof (globalThis as unknown as { Intl?: { DateTimeFormat?: () => { resolvedOptions?: () => { locale?: unknown } } } })
      .Intl?.DateTimeFormat === 'function'
      ? String(
          new Intl.DateTimeFormat().resolvedOptions().locale ?? 'unknown',
        )
      : 'unknown'

  return {
    schemaVersion: FEEDBACK_SCHEMA_VERSION,
    app: {
      version: input.appVersion,
      versionCode: input.versionCode,
      buildType: input.buildType,
      platform: Platform.OS,
    },
    device: {
      model: readModel(),
      /** Android 上是 API level；其它平台没有这个概念，按契约写 unknown */
      androidVersion: Platform.OS === 'android' ? String(Platform.Version) : 'unknown',
      /** RN 壳不使用 WebView，这一项恒为 unknown（不是没取到，是结构上不存在） */
      webviewVersion: 'unknown',
      screen: `${Math.round(window.width)}x${Math.round(window.height)}`,
      locale,
      ...(readUserAgent() === undefined ? {} : { userAgent: readUserAgent() }),
      ...(readNumber((globalThis as unknown as { devicePixelRatio?: unknown }).devicePixelRatio) === undefined
        ? {}
        : { pixelRatio: readNumber((globalThis as unknown as { devicePixelRatio?: unknown }).devicePixelRatio) }),
      ...(readNumber(nav?.hardwareConcurrency) === undefined
        ? {}
        : { hardwareConcurrency: readNumber(nav?.hardwareConcurrency) }),
      ...(readNumber(nav?.deviceMemory) === undefined ? {} : { deviceMemory: readNumber(nav?.deviceMemory) }),
      system: readSystemInfo({ appVersion: input.appVersion, versionCode: input.versionCode }),
    },
    client: {
      clientId,
      sessionId: randomId(),
    },
    logs: logs.map((entry) => ({ ...entry })),
  }
}
