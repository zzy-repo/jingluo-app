/**
 * 旧库只读读取（`legacyIdbReadOnly` 的三态）→ 首启闸门探测端口（`LegacyIdbProbePort`）的适配层。
 *
 * 为什么要这一层：两边是**两套词表**，谁都不该为对方改口。
 *   · 读取器只回答三件事：`found` / `absent` / `unknown`（`absent` 的全部证据是「所有已知位置
 *     都真的检查过且为空」）；
 *   · 闸门要知道的是 `ok` / `not-found` / `unreadable` / `version-unknown` / `capability-blocked` /
 *     `probe-failed` 这六档，因为它要据此决定「迁移 / 建空库 / 保留原状再试」。
 *
 * **这张映射表是数据安全口径，不是格式转换**：`not-found` 会让闸门去建一个空库，所以只有
 * `absent` 配得上它。`unknown` 里的每一个 reason 都不许被折成 `not-found` —— 特别是
 * `db-would-be-created`：它听起来像「库里没东西」，但它同样会在「origin 认错、打开的是另一个
 * 空库」时出现，那正是这套能力要消灭的假结论。宁可让用户点一次「重试」，也不许静默开空库。
 *
 * 只读一次：闸门触发的那次读取结论被缓存下来，`found` 时迁移直接复用（见 {@link LegacyReadProbePort.outcome}）。
 * 不缓存的代价是 WebView 要开两遍，而两次读取在理论上可以给出不同结论（第一次读到、第二次超时），
 * 那会让「按 A 的结论进了迁移、却按 B 的数据迁移」这种错配成为可能。
 */
import type { LegacyIdbProbePort, LegacyIdbProbeResult, LegacyIdbProbeStatus } from './legacyIdbProbe.js'
import type {
  LegacyIdbReadOnlyAccess,
  LegacyReadOnlyResult,
  LegacyReadOnlySource,
  LegacyReadOnlyUnknownReason,
} from './legacyIdbReadOnly.js'

/**
 * 每个 `unknown` 原因对应的闸门口径。**表里没有 `not-found`，一行都不许加** ——
 * 唯一能给出 `not-found` 的路径是读取器自己判定的 `absent`（见 {@link toProbeResult}）。
 */
const UNKNOWN_PROBE_STATUS: Readonly<Record<LegacyReadOnlyUnknownReason, LegacyIdbProbeStatus>> =
  Object.freeze({
    // 能力本身没有：这台机器上就没有读取通道（原生模块缺 `legacyIdbRead`、或没给 origin）。
    // 这是**已知事实**，不是「没有旧数据」——闸门见到它会走「保留原状」，不会建库。
    'capability-blocked': 'capability-blocked',
    'host-unavailable': 'capability-blocked',
    // 读取动作本身失败：超时 / 页面装载失败 / 消息不合契约 / 并发 / 已关闭。
    timeout: 'probe-failed',
    'webview-load-failed': 'probe-failed',
    'payload-not-json': 'probe-failed',
    'read-failed': 'probe-failed',
    'concurrent-read': 'probe-failed',
    closed: 'probe-failed',
    // 读到了东西但结构不对：这不是「没有」，是「读不懂」，一律按 unreadable。
    'payload-shape': 'unreadable',
    'db-name-mismatch': 'unreadable',
    'missing-required-store': 'unreadable',
    'attachment-batch-incomplete': 'unreadable',
    'attachment-memory-cap': 'unreadable',
    'attachment-too-large': 'unreadable',
    // 版本读不懂：闸门有单独一档，别混进 unreadable（两者的下一步动作不同）。
    'unknown-schema-version': 'version-unknown',
    // ⚠️ 这三条都能被「读错了地方」触发，全都**不许**折成 `not-found`。
    'db-would-be-created': 'unreadable',
    'db-not-observed': 'unreadable',
    'identity-uncertain': 'unreadable',
    'location-not-inspected': 'unreadable',
  })

/** `sessions` 表的行数 —— 闸门用它避免「版本对、表对、但是空的」被当成读到了东西。 */
const sessionRowCount = (source: LegacyReadOnlySource): number => {
  const sessions = source.stores.find((store) => store.name === 'sessions')
  return sessions === undefined ? 0 : sessions.rows.length
}

const toProbeResult = (result: LegacyReadOnlyResult): LegacyIdbProbeResult => {
  if (result.state === 'found') {
    return {
      status: 'ok',
      version: result.source.schemaVersion,
      recordCount: sessionRowCount(result.source),
      reason: result.reason,
    }
  }
  if (result.state === 'absent') {
    // 唯一的 `not-found` 来源。`checkedLocationIds` 是它的全部证据，原样带上便于日志核对。
    return { status: 'not-found', reason: result.reason }
  }
  return { status: UNKNOWN_PROBE_STATUS[result.reason], reason: result.reason }
}

/**
 * 旧壳包名（`config/appIdentity.json` 的 `applicationId`）不在这里再读一次：那份 JSON 的唯一
 * 读取点已经在 `productionPorts.ts` 的 `readApplicationId`（本文件若也 `require` 一份，
 * 跨包相对依赖会平白多一条，`MONO-CROSS-PKG-REL` 会如实记一笔）。装配处直接从那里取。
 */
export type LegacyReadProbePort = LegacyIdbProbePort & {
  /**
   * 这一次读取的完整三态结论；闸门还没触发过读取时为 `null`。
   *
   * 迁移必须读它而不是自己再调一次 `read()`：`found` 时它带着**数据源本体**
   * （行、附件字节、设置），直接喂给迁移端口。
   */
  readonly outcome: () => LegacyReadOnlyResult | null
}

/**
 * 把只读读取器包成闸门要的探测端口，并缓存那一次读取。
 *
 * 本函数**不抛**：`access.read()` 自己不抛（失败折成 `unknown`），`capability()` 也不抛。
 * 因此「读不到」永远走 `unknown` 通道，不会从装配层炸出去把用户丢进一个没有解释的崩溃页。
 */
export const withSealedOversizeProbe = (probe: LegacyReadProbePort, prepare: () => Promise<{
  version: number; recordCount: number
} | undefined>): LegacyReadProbePort => ({
  ...probe,
  async probe() {
    const result = await probe.probe()
    if (result.status !== 'probe-failed' && !(result.status === 'unreadable' &&
      (result.reason === 'attachment-too-large' || result.reason === 'attachment-memory-cap'))) return result
    try {
      const sealed = await prepare()
      if (sealed) return { status: 'ok', version: sealed.version, recordCount: sealed.recordCount, reason: 'sealed-staged-source' }
    } catch { /* retain the original fail-closed outcome */ }
    return result
  },
})

export const createLegacyReadProbePort = (access: LegacyIdbReadOnlyAccess): LegacyReadProbePort => {
  let cached: LegacyReadOnlyResult | null = null

  const readOnce = async (): Promise<LegacyReadOnlyResult> => {
    if (cached === null) {
      cached = await access.read()
    }
    return cached
  }

  return {
    capability: () => {
      const capability = access.capability()
      return {
        status: capability.status,
        reason: capability.reason,
        detail: capability.detail,
      }
    },
    probe: async () => toProbeResult(await readOnce()),
    outcome: () => cached,
  }
}
