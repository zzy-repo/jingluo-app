/**
 * 组合路由表：**（平台 × 格式）→ 由哪个引擎产出正文**。
 *
 * 为什么需要一张表：`adapters/select.ts` 给出的是一张**扁平**顺序表（原生在前、降级在后），
 * 「某份 pdf 在 iOS 上到底归谁」这件事只能靠各端口 `accepts()` 的启发式去碰，事后无法枚举、
 * 也无法断言。表把这件事变成可读、可枚举、可测的裁决。
 *
 * 三条不可动摇的规则（有测试钉住）：
 *   1. **平台优先，格式级回落**：宿主声明了某格式 = 该平台有原生实现 ⇒ 这个格式归原生；
 *      宿主没声明 ⇒ 才轮到降级端口。按格式裁决，不按顺序碰运气。
 *   2. **失败不跨引擎**：`crossEngineOnFailure` 恒 `false`。原生抽失败就如实失败（
 *      `packages/infrastructure/src/parsers` 的注册表 loop 里**没有** try/catch，实测不会
 *      悄悄换下一个端口）；这里把它写成显式裁决，避免以后有人加个 catch 就变成静默降级。
 *   3. **缓存键只认端口自己的 `parserVersion`**：键 = `sha256@<产出端口 parserVersion>`。
 *      原生 = `nativeParserVersionOf(format, host.engineVersion)`（含引擎版本，引擎升级即失效）；
 *      降级 = 该端口自己的 `parserVersion`。`engineVersion`（`repo-js@1` / `xberg-*`）**不进键**，
 *      它只是诊断字段 —— 混进键会让「换实现但版本没变」的旧缓存张冠李戴。
 *
 * 本文件是纯函数：不读文件、不发请求、不认识 Responses。
 */
import type { ParserInput, ParserPort } from '@jingluo/contracts/attachments'

import { createNativeParserPorts, nativeParserIdOf, nativeParserVersionOf } from '../adapters/native.js'
import { requireEngineVersionOf } from './engineVersion.js'
import { ALL_NATIVE_FORMATS } from './formatMap.js'
import type { NativeAttachmentFormat, NativeAttachmentHost } from '../ports/nativeAttachmentHost.js'

/** 格式全集的唯一真源在 `formatMap.ts`；这里重新导出，历史上是从本文件 import 的。 */
export { ALL_NATIVE_FORMATS } from './formatMap.js'

/** 平台口径：只看「有没有原生实现」这件事，不猜具体架构。 */
export type RoutePlatform = 'ios' | 'android' | 'web' | 'node' | 'unknown'

export type RouteEngine = 'native' | 'fallback'

export type RouteDecision = {
  readonly format: NativeAttachmentFormat
  readonly platform: RoutePlatform
  readonly engine: RouteEngine
  /** 真正会产出正文的端口 id */
  readonly parserId: string
  /** 真正会产出正文的端口本体。路由成立后才解析，一个格式只挂一个端口 = 失败没有第二个可换 */
  readonly port: ParserPort
  /** 该路由**预期**的 `parserVersion`（也就是缓存键里的那一段） */
  readonly expectedParserVersion: string
  /**
   * 原生失败后是否允许换降级引擎接手。**恒为 false**：允许它 = 允许静默跨引擎，
   * 那会让「我最坏也只是慢一点」变成「我可能悄悄用了另一个引擎却不自知」。
   */
  readonly crossEngineOnFailure: false
}

export type RouteTable = {
  readonly platform: RoutePlatform
  /** 有路由的格式（宿主声明 或 有降级端口接受） */
  readonly routes: readonly RouteDecision[]
  /** 两边都接不了的格式：如实列出，不兜底成 txt */
  readonly unsupported: readonly NativeAttachmentFormat[]
  /** 宿主声明的格式（原生可用），顺序即宿主声明顺序 */
  readonly nativeFormats: readonly NativeAttachmentFormat[]
}

/** 每种格式造一个同步探针，用来问降级端口「你接不接」。 */
const probeOf = (format: NativeAttachmentFormat): ParserInput => {
  const name = `probe.${format}`
  const mime: Record<string, string> = {
    pdf: 'application/pdf',
    txt: 'text/plain',
    md: 'text/markdown',
    html: 'text/html',
  }
  return {
    bytes: new Uint8Array(0),
    name,
    mimeType: mime[format] ?? 'application/octet-stream',
  } as ParserInput
}

/**
 * 建表。裁决顺序：宿主声明 > 降级端口接受 > 不支持。
 *
 * 注意 `fallbackPort` 是**按格式挑出来的那一个**端口（取降级顺序里第一个 `accepts` 的），
 * 这份顺序本身来自 `adapters/select.ts` —— 所以「降级内部谁先谁后」仍然只有一个真源，
 * 这里只把它翻译成「格式 → 端口」的显式映射。
 */
export type RouteTableInput = {
  /** 缺省 `'unknown'`：装配层目前拿不到可靠的平台来源，就如实记 unknown，不猜。 */
  readonly platform?: RoutePlatform
  /** 单平台宿主（工厂走的这条） */
  readonly host?: NativeAttachmentHost | null
  /** 多平台能力表：同一套装配可以同时登记 iOS / Android 各自的原生能力，按 `platform` 取其中一张。 */
  readonly hosts?: Partial<Record<RoutePlatform, NativeAttachmentHost | null>>
  /** 原生端口本体；缺省按 `host` 现造。测试注入 fake 用（不必造一份真宿主）。 */
  readonly nativePorts?: readonly ParserPort[]
  readonly fallbackPorts: readonly ParserPort[]
}

export const buildRouteTable = (input: RouteTableInput): RouteTable => {
  const platform = input.platform ?? 'unknown'
  const host = input.hosts === undefined ? (input.host ?? null) : (input.hosts[platform] ?? null)
  const fallbackPorts = input.fallbackPorts
  const nativePorts = input.nativePorts ?? (host === null ? [] : createNativeParserPorts(host))
  const nativeFormats = host === null ? [] : [...host.formats]
  const routes: RouteDecision[] = []
  const unsupported: NativeAttachmentFormat[] = []

  for (const format of ALL_NATIVE_FORMATS) {
    if (nativeFormats.includes(format) && host !== null) {
      // 端口 id 与版本都按**该格式自己的引擎**算（xlsx=calamine → `calamine-xlsx`），
      // 不再统一贴 `xberg-`：那是把 Calamine 记成 Xberg。
      const engineVersion = requireEngineVersionOf(host.engineVersion, format)
      const parserId = nativeParserIdOf(format, engineVersion)
      const nativePort = nativePorts.find((candidate) => candidate.parserId === parserId)
      if (nativePort === undefined) {
        // 宿主声明了某格式却造不出对应端口 = 装配矛盾。宁可炸，也不悄悄改判给降级。
        throw new Error(
          `attachment-sdk: 宿主声明了 ${format}，但没有生成 ${parserId} 端口 —— 能力声明和端口表对不上。`,
        )
      }
      routes.push({
        format,
        platform,
        engine: 'native',
        parserId,
        port: nativePort,
        expectedParserVersion: nativeParserVersionOf(format, engineVersion),
        crossEngineOnFailure: false,
      })
      continue
    }
    const port = fallbackPorts.find((candidate) => candidate.accepts(probeOf(format)))
    if (port === undefined) {
      unsupported.push(format)
      continue
    }
    routes.push({
      format,
      platform,
      engine: 'fallback',
      parserId: port.parserId,
      port,
      expectedParserVersion: port.parserVersion,
      crossEngineOnFailure: false,
    })
  }

  return { platform, routes, unsupported, nativeFormats }
}

/** 取某个格式的裁决（没有 = 这个平台这套装配接不了它，如实返回 undefined）。 */
export const routeOf = (
  table: RouteTable,
  format: NativeAttachmentFormat,
): RouteDecision | undefined => table.routes.find((route) => route.format === format)

/**
 * 这次解析是不是**没走路由说的那个端口**（跨了引擎）。
 *
 * 判据是**精确比较** `route.parserId`，不做前缀嗅探：`xberg-` 这种前缀只对 xberg 一族成立，
 * 拿它判 Calamine 会把 `calamine-xlsx` 误判成「非原生」，反过来也会把别的引擎漏看。
 *
 * 只做判定，不抛不吞 —— 调用方（工厂）据此发一条诊断，让「没走预期端口」在日志里可查。
 */
export const isSilentCrossEngine = (route: RouteDecision, producedParserId: string): boolean =>
  producedParserId !== route.parserId
