/**
 * W10-04：活动账号 scope 的**来源端口**，以及「取不到就退化成设备全局」的显式记录。
 *
 * 本仓库当前**没有账号体系**（这是客观状态，不是"忘了接线"）：快照 manifest 的 `scopeId`、恢复判定、
 * 删除墓碑都要回答「现在是谁」，而系统里没有任何可信答案。三条路里选第三条：
 *   1. 一律拒绝 —— 单账号设备上用户永远恢复不了自己的快照，等于把功能关掉；
 *   2. 静默用设备全局 —— 违反"失败关闭 / 不静默降级"，将来接入账号后没人说得清历史数据归谁；
 *   3. **显式退化**：先用注入的端口问账号层，取不到就用 `device-global`，并把这次退化写进诊断
 *      （谁、为什么、在哪条链路），返回值同时带上 `degraded: true` 供上层展示与审计。
 *
 * 退化**不等于放行**：`DEVICE_SCOPE_ID` 同时是"没有账号体系"的占位符，恢复侧对带占位符的旧归档走
 * 显式归属迁移（W9-03），一旦认领给某个账号，之后换账号恢复仍然 `scope-mismatch`；
 * 墓碑则按写入时的 scope 生效，退化口径下写的是设备全局，账号化之后需要按账号重写墓碑来源。
 *
 * 本模块不读时钟、不碰存储：端口由调用方注册 / 注入，取不到就是取不到（不猜）。
 */

import { normalizeScopeId } from './scopeIsolation.js'

/**
 * 单账号设备的真实归属，同时是"还没有账号体系"的占位符。
 *
 * 定义放在这里（而不是 `idbAdapter`）是因为 `idbAdapter` 与恢复入口都要用它，而 `idbAdapter`
 * 需要 import 本模块的解析函数 —— 常量留在 `idbAdapter` 里会形成环（ARCH-CYCLE）。
 * `idbAdapter.DEVICE_SCOPE_ID` 继续 re-export，既有 import 点一个都不用改。
 */
export const DEVICE_SCOPE_ID = 'device-global'

/**
 * 账号层要实现的端口：只回答"当前活动账号 scope 是什么"，不回答"能不能恢复"。
 * 返回未知（`undefined` / `null` / 空串 / 非字符串）与抛错都由本模块统一折成退化，并留诊断痕迹。
 */
export type ActiveScopePort = {
  currentScopeId(): unknown | Promise<unknown>
}

/**
 * 退化诊断的注入点（Phase 4）。
 *
 * 原实现直接 import `services/diagnostics/collector.js` 的 `recordEvent` —— 那是应用层文件，
 * core 不得反向依赖。所以这里只声明一个 sink，由装配方（`src/services/chat/protection/activeScope.ts`
 * 门面）注入 `recordEvent`。缺省值是空实现：纯逻辑测试不需要日志，也不该因为没日志而报错。
 */
export type ActiveScopeDiagnosticSink = (message: string, fields: Record<string, unknown>) => void

const silentDiagnosticSink: ActiveScopeDiagnosticSink = () => {}

/** `account-state` = 账号端口给了可信答案；`device-global-fallback` = 退化（必有诊断记录）。 */
export type ActiveScopeSource = 'account-state' | 'device-global-fallback'

export type ActiveScopeResolution = {
  scopeId: string
  source: ActiveScopeSource
  /** `true` ⇒ 上面那个 `scopeId` 是退化值，不是账号层给的。 */
  degraded: boolean
  /** 退化原因（`degraded` 时必有）：写进诊断，也写进报告。 */
  reason?: string
}

/**
 * 进程级注册点：账号层落地后调一次 `configureActiveScopePort(port)` 即可让备份 / 恢复 / 快照
 * 都按真实账号写入与判定；`null` = 注销端口（回到退化口径）。没有账号层时它就是 `null`。
 */
let registered: ActiveScopePort | null = null

export const configureActiveScopePort = (port: ActiveScopePort | null): void => {
  registered = port
}

export const activeScopePort = (): ActiveScopePort | null => registered

/** 端口返回值的诊断描述：只描述形状，不回显内容（scope 串本身也算账号标识）。 */
const shapeOf = (raw: unknown): string => {
  if (raw === undefined) {
    return 'undefined'
  }
  if (raw === null) {
    return 'null'
  }
  if (typeof raw !== 'string') {
    return typeof raw
  }
  return raw.trim() === '' ? 'empty-string' : 'non-empty-string'
}

/**
 * 解析当前活动 scope；**永远**返回一个可用的 scope 字符串（退化时是 `DEVICE_SCOPE_ID`）。
 *
 * `context` 只进诊断（`restore` / `snapshot-capture` …），让读日志的人知道是哪条链路退化的。
 * 退化时必须写一条 `warning`：这是"不许静默降级"的机械保证 —— 报告与日志里都能查到这次决定。
 */
export const resolveActiveScope = async (
  port?: ActiveScopePort | null,
  context = 'unknown',
  sink: ActiveScopeDiagnosticSink = silentDiagnosticSink
): Promise<ActiveScopeResolution> => {
  const from = port ?? registered
  let reason: string
  if (from === null) {
    reason = 'no-account-scope-port'
  } else {
    try {
      const raw = await from.currentScopeId()
      const scope = normalizeScopeId(raw)
      if (scope !== null) {
        return { scopeId: scope, source: 'account-state', degraded: false }
      }
      reason = `account-scope-${shapeOf(raw)}`
    } catch {
      // 端口故障与"没账号"一样：拿不到就是拿不到。原因码分开记，便于区分是接线问题还是数据问题。
      reason = 'account-scope-port-failed'
    }
  }
  sink(`active account scope unavailable (${context}); degrading to device-global`, {
    flow: 'app',
    status: 'degraded',
    reason,
  })
  return { scopeId: DEVICE_SCOPE_ID, source: 'device-global-fallback', degraded: true, reason }
}
