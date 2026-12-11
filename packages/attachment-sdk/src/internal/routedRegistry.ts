/**
 * 内部解析路由：**按格式选一个端口，只跑那一个**。
 *
 * 与 `@jingluo/infrastructure/parsers` 那张扁平注册表的区别只有两点，但都是要点：
 *   1. **选谁**由路由表决定（格式 × 平台 → 引擎），不是「按注册顺序碰第一个 `accepts` 的」；
 *   2. 每个格式的注册表里**只放一个端口**，所以根本没有「失败再试下一个」这条路径 ——
 *      失败不静默跨引擎是结构性的，不是靠纪律。
 *
 * 未声明的格式（路由表里 `unsupported`）**保持既有行为**：原样交给旧的扁平表，
 * 谁接谁上、错误语义一律不变 —— 升级路由不许顺手改变「今天线上怎么失败」。
 *
 * 缓存：每个格式各自的单端口注册表算键，键 = `sha256@<该端口 parserVersion>`；
 * 原生端口的版本自带引擎版本（`xberg-pdf@xberg-1.5.5`），所以引擎升级天然换键。
 *
 * 本文件不读文件、不发请求、不认识 Responses。
 */
import type { ParserInput, ParsedDocument, ParserPort } from '@jingluo/contracts/attachments'
import { createParserRegistry, type ParserRegistry, type ParserRegistryOptions } from '@jingluo/infrastructure/parsers'

import { formatOf } from './formatMap.js'
import { routeOf, type RouteDecision, type RouteTable } from './routeTable.js'

/** 注册表共用件（缓存 / 摘要 / 预算）。与 `ParserRegistryOptions` 同源，只是不含 `parsers`。 */
export type RoutedSharedOptions = Omit<ParserRegistryOptions, 'parsers'>

export type RoutedParseResult = {
  readonly document: ParsedDocument
  readonly cached: boolean
  readonly cacheKey: string
  /** 命中的路由；`undefined` = 这个格式没有路由，走了既有扁平表 */
  readonly route: RouteDecision | undefined
}

export type RoutedParserRegistry = {
  readonly routes: readonly RouteDecision[]
  readonly parse: (input: ParserInput) => Promise<RoutedParseResult>
}

export type RoutedRegistryOptions = RoutedSharedOptions & {
  readonly table: RouteTable
  /** 未声明格式的既有行为：原样用这张扁平表，一个字节都不改 */
  readonly legacyParsers: readonly ParserPort[]
}

export const createRoutedParserRegistry = (options: RoutedRegistryOptions): RoutedParserRegistry => {
  const shared: RoutedSharedOptions = {
    ...(options.cache === undefined ? {} : { cache: options.cache }),
    ...(options.hash === undefined ? {} : { hash: options.hash }),
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  }
  // 每个端口一张单端口注册表（缓存实例仍共用调用方给的那一个，键在端口版本上分开）
  const byPortId = new Map<string, ParserRegistry>()
  const registryFor = (port: ParserPort): ParserRegistry => {
    const hit = byPortId.get(port.parserId)
    if (hit !== undefined) return hit
    const created = createParserRegistry({ ...shared, parsers: [port] })
    byPortId.set(port.parserId, created)
    return created
  }
  let legacy: ParserRegistry | undefined
  const legacyRegistry = (): ParserRegistry => {
    legacy ??= createParserRegistry({ ...shared, parsers: options.legacyParsers })
    return legacy
  }

  const parse = async (input: ParserInput): Promise<RoutedParseResult> => {
    const format = formatOf(input)
    const route = format === null ? undefined : routeOf(options.table, format)
    if (route === undefined) {
      const result = await legacyRegistry().parse(input)
      return { ...result, route: undefined }
    }
    if (!route.port.accepts({ name: input.name, mimeType: input.mimeType })) {
      // 表说归它、它说不接 = 装配矛盾。如实炸，绝不改判给别的端口。
      throw new Error(
        `attachment-sdk: ${format} 的路由指向 ${route.parserId}，但该端口不接收这个文件（${input.name} / ${input.mimeType}）。` +
          '路由与端口能力矛盾，不允许静默换端口。',
      )
    }
    const result = await registryFor(route.port).parse(input)
    return { ...result, route }
  }

  return { routes: options.table.routes, parse }
}
