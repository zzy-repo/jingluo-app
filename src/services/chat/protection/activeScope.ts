/**
 * Phase 4 门面：活动账号 scope 的真源已迁到 `packages/core/src/data-protection/policy/activeScope.ts`。
 *
 * 唯一的**注入点**：退化到 `device-global` 时必须留一条 warning 诊断，而 `recordEvent` 住在应用层的
 * `services/diagnostics/collector.js`（core 不许反向依赖），所以 core 侧只声明 sink，本文件把
 * `recordEvent` 接进去 —— 判定逻辑一行都不在这里。
 */
import { recordEvent } from '../../diagnostics/collector.js'
import {
  resolveActiveScope as resolveActiveScopeWithSink,
  type ActiveScopePort,
  type ActiveScopeResolution,
} from '../../../../packages/core/src/data-protection/policy/activeScope.js'

export * from '../../../../packages/core/src/data-protection/policy/activeScope.js'

export const resolveActiveScope = (
  port?: ActiveScopePort | null,
  context = 'unknown'
): Promise<ActiveScopeResolution> =>
  resolveActiveScopeWithSink(port, context, (message, fields) =>
    recordEvent('warning', message, fields as Parameters<typeof recordEvent>[2])
  )
