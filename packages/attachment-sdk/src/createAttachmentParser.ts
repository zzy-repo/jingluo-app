/**
 * 唯一工厂：`createAttachmentParser()`。
 *
 * 它做的事只有三件：选路（`adapters/select.ts` 给扁平表）、建组合路由表（`internal/routeTable.ts`）、
 * 按路由表建内部注册表（`internal/routedRegistry.ts`）并把结果包成 `AttachmentParseResult`
 * （多带一个 `via`，让调用方/验收能说清「这次正文是谁产出的」）。
 *
 * 公共面一个字段都没变：工厂签名、`AttachmentParserOptions`、`ParserPort`、客户端调用点全都不动。
 * 路由发生在**包内部**，注入点是既有的 `options.host` / `options.fallback` —— 没有新增公共参数，
 * 所以也没有「调用方要跟着改」这件事。
 *
 * 它**不**做的事：读文件（调用方读）、落库（调用方落）、拼消息、认识 Message/Session。
 * 与 Responses 彻底无关 —— 两个 SDK 之间没有任何 import，串联只发生在客户端装配层。
 */
import type { ParserInput } from '@jingluo/contracts/attachments'

import { selectParsers } from './adapters/select.js'
import { createFallbackParserPorts } from './adapters/wasm-or-js.js'
import { buildRouteTable, isSilentCrossEngine } from './internal/routeTable.js'
import { createRoutedParserRegistry } from './internal/routedRegistry.js'
import type {
  AttachmentParseResult,
  AttachmentParser,
  AttachmentParserEngine,
  AttachmentParserOptions,
} from './types.js'

export const createAttachmentParser = (
  options: AttachmentParserOptions = {},
): AttachmentParser => {
  const selection = selectParsers(options)
  // 共用件：只在显式给了才写进 options —— 默认值（内存缓存 / 缺省预算）由注册表自己决定，
  // 这里塞 `undefined` 会让「谁提供了什么」变得不可读。
  const shared = {
    ...(options.cache === undefined ? {} : { cache: options.cache }),
    ...(options.hash === undefined ? {} : { hash: options.hash }),
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  }

  const routeTable = buildRouteTable({
    // Selection is authoritative: explicit fallback must not inspect or invoke a registered native host.
    host: selection.mode === 'native' ? options.host ?? null : null,
    fallbackPorts: createFallbackParserPorts(options.fallback),
  })
  const routed = createRoutedParserRegistry({
    ...shared,
    table: routeTable,
    legacyParsers: selection.parsers,
  })
  // 原生身份的权威来源：路由表里那些真的归原生的端口 id（可能是 `calamine-xlsx`，也可能是 `xberg-pdf`）
  const nativePortIds = new Set(
    routeTable.routes.filter((route) => route.engine === 'native').map((route) => route.parserId),
  )

  return {
    mode: selection.mode,
    engineVersion: selection.engineVersion,
    parsers: selection.parsers,
    parse: async (input: ParserInput): Promise<AttachmentParseResult> => {
      const result = await routed.parse(input)
      const route = result.route
      if (route !== undefined && isSilentCrossEngine(route, result.document.parserId)) {
        // 路由说归原生、正文却出自降级端口 —— 不许静默（单端口路由下这是防御性断言，
        // 正常路径不该发生；一旦发生必须能在日志里看见）
        options.onDiagnostic?.({
          event: 'fallback-used',
          mode: 'fallback',
          detail: {
            format: route.format,
            routedEngine: route.engine,
            producedBy: result.document.parserId,
            expectedParserVersion: route.expectedParserVersion,
            reason: 'cross-engine',
          },
        })
      }
      return {
        document: result.document,
        cached: result.cached,
        cacheKey: result.cacheKey,
        // 按产出者判定，不按请求模式判定：auto 模式下也可能某一格式落到了降级端口。
        // 路由命中就用路由的裁决；没命中（未声明格式，走旧扁平表）就按原生端口 id 集合精确判，
        // 不用 `xberg-` 前缀嗅探 —— 那会把 Calamine / builtin-text 判成非原生。
        via: (route === undefined
          ? nativePortIds.has(result.document.parserId)
            ? 'native'
            : 'fallback'
          : route.engine) as AttachmentParserEngine,
      }
    },
  }
}
