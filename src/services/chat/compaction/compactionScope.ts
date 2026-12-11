/**
 * 删会话时清理压缩派生数据 + 读当前账号作用域 —— `db.ts` 只需要这两件事。
 *
 * 为什么单独成一个文件：`db.ts` 是聊天存储的根模块，几乎所有聊天相关的测试与页面都会加载它。
 * 如果它直接 import `webCompaction.ts`，整套压缩引擎（core/context、providers/compaction、
 * 端点解析……）就会被拖进每一条加载链，而那些链路既不需要压缩，也不一定配好了 `@jingluo/*`
 * 包名解析。这里只保留删会话与作用域两项，依赖面压到最小。
 */
import { DEFAULT_CONTEXT_ENHANCEMENT_MODE } from '../../../../packages/contracts/src/contextMode.js'

/**
 * 删会话链路的派生清理口（**按作用域显式调用**）。
 *
 * 为什么不走引擎单例：删会话那一刻必须用「当时的作用域」去删（切号后单例可能已经换库），
 * 所以这里按入参作用域现建一个 IDB 存储、用完关掉 —— `dropBySession` 会先做跨作用域断言，
 * 传错作用域会抛 `cross-scope` 而不是删掉别人的派生。
 */
export const dropCompactionBySession = async (scopeId: string, sessionId: string): Promise<number> => {
  // V1（window-only）：派生库压根没建过，这里也就没有东西可删 —— 直接 0 条返回，
  // **不**临时建一个 IDB 句柄去跑一次空删（那正是「关掉了却还在读盘」的一种）。
  // 本函数是模块级导出（拿不到引擎实例的 `options.mode`），所以只认契约缺省值这一个真源。
  if (DEFAULT_CONTEXT_ENHANCEMENT_MODE === 'window-only') {
    return 0
  }
  const { createIdbCompactionStore } = await import('../../../../packages/infrastructure/src/storage/idb/compactionStore.js')
  const store = createIdbCompactionStore({ scopeId })
  try {
    return await store.dropBySession(scopeId, sessionId)
  } finally {
    await store.close()
  }
}

/**
 * 当前账号作用域（同步口径留给 IDB 仓储的 `readScopeId` 端口）。
 *
 * 解析失败时返回 `undefined` —— 仓储据此**拒绝**清理（`scope-required`），
 * 绝不退化到「不带 scope 的全表删」：那正是 `cross-scope` 防护要防的事。
 */
export const currentCompactionScopeId = async (): Promise<string | undefined> => {
  try {
    const { resolveActiveScope } = await import('../protection/activeScope.js')
    const resolution = await resolveActiveScope(undefined, 'context-compaction')
    return resolution.scopeId === '' ? undefined : resolution.scopeId
  } catch {
    return undefined
  }
}
