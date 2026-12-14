/**
 * F14 更新：check / evaluate / openUpdate。
 *
 * 三段各自可以单独失败，且失败都不会被说成成功：
 *   · check 失败（断网 / 清单脏）→ `ok:false` + 原因；**不**返回空清单冒充「已是最新」；
 *   · evaluate 失败 → 见 `policy.ts` 的四类原因；
 *   · openUpdate 失败 → 安装器没被调用，或调用后失败，`ok:false` 带原因。
 *
 * 「生产不可绕过校验」落在 `openUpdate`：
 *   1. 必须有 `decision.ok === true`，且它指的 release 与要装的那份逐字段一致
 *      （防「用 A 的判定装 B 的包」）；
 *   2. 独立**重跑**完整性闸门（不信调用方说"验过了"）；
 *   3. 只有 `VerifiedRelease` 这个类型才进得了安装器端口 —— 少一个字段就编译不过。
 */
import {
  readUpdateChannel,
  type StorageLike,
  type UpdateChannel,
  type UpdateRelease,
} from '../../services/updateManifest.js'
import { record, recordError } from '../../services/diagnostics/collector.js'
import { buildMeta } from '../../services/diagnostics/fields.js'
import { REASON, type LogReason } from '../../services/diagnostics/reasons.js'
import { verifyRelease } from './policy.js'
import type {
  CheckOutcome,
  InstalledInfo,
  OpenUpdateOutcome,
  UpdateDecision,
  UpdateInstallerPort,
  UpdateManifestPort,
} from './types.js'

export { evaluateUpdate, verifyRelease } from './policy.js'
// 清单层的两个**类型**（产物品类 / 渠道）在这里转出：移动壳需要它们标注签名，
// 但为了两个类型再单独伸手进 `src/services/updateManifest.js` 会在 `check:mono` 里
// 单记一条跨包相对边（`MONO-CROSS-PKG-REL` 按说明符出现次数记账）。走桶与走源是同一条边界。
export { releaseUrl } from '../../services/updateManifest.js'
export type { ArtifactVariant, UpdateChannel } from '../../services/updateManifest.js'
export * from './types.js'
// 启动检查 + 更新闸门（上游 updateGate 的判定顺序）与强制更新的只读模式。
export * from './startupGate.js'
export * from './readOnlyMode.js'
// 强制更新版本门槛的纯比较（requiredVersionCode 与本机 versionCode）。
export * from './requiredVersion.js'

export type CheckDeps = {
  port: UpdateManifestPort
  signal: AbortSignal
}

/**
 * 埋点出口不许把业务拖下水：采集层任何异常都在这里吞掉。
 *
 * 这不是「防御性编程洁癖」：`checkForUpdate` 的 catch 会把**任何**异常翻成「检查失败」，
 * 所以在 try 里写日志，一次写日志失败就会被报成网络问题 —— 又变回「失败被记成别的失败」。
 * 更新链路的返回值语义只能由业务事实决定。
 */
const logSafely = (run: () => void): void => {
  try {
    run()
  } catch {
    // 忽略：诊断写入失败不影响更新判定
  }
}

/**
 * 安装失败的机器可读分类（#311 安装节点）。
 * 认不出来就返回 `undefined` —— 宁可不写 reason，也不用一个猜的值冒充分类。
 */
const classifyInstallerFailure = (error: unknown): LogReason | undefined => {
  const text = String(error)
  if (/permission|EACCES|EPERM/i.test(text)) {
    return REASON.installPermission
  }
  if (/ENOSPC|no space|storage|insufficient/i.test(text)) {
    return REASON.storageInsufficient
  }
  if (/sha-?256|hash/i.test(text)) {
    return REASON.packageHashMismatch
  }
  if (/signature/i.test(text)) {
    return REASON.packageSignatureMismatch
  }
  if (/size/i.test(text)) {
    return REASON.packageSizeMismatch
  }
  if (/cancel/i.test(text)) {
    return REASON.cancelled
  }
  return undefined
}

/** 取清单：`aborted` 单独一类，因为「用户取消」和「网络坏了」对用户是两件事。 */
export const checkForUpdate = async (deps: CheckDeps): Promise<CheckOutcome> => {
  const startedAt = Date.now()
  let outcome: CheckOutcome
  try {
    const result = await deps.port.fetch(deps.signal)
    outcome = { ok: true, rows: result.rows, base: result.base }
  } catch (err) {
    if (deps.signal.aborted) {
      outcome = { ok: false, reason: 'aborted', detail: '请求已取消' }
    } else {
      const detail = String(err).slice(0, 200)
      // 真源抛 INVALID_MANIFEST / INVALID_RELEASE 表示「拿到了字节但清单不可信」，
      // 与连不上要分开说：前者要人去看发布机，后者等网络。
      const manifestFault = /INVALID_MANIFEST|INVALID_RELEASE|MANIFEST_TOO_LARGE/.test(detail)
      outcome = { ok: false, reason: manifestFault ? 'manifest' : 'network', detail }
    }
  }
  // #311 检查节点（设置页「检查更新」这条真实入口）：拿到清单 / 失败各记一条。
  // 渠道与本机版本比较不在本函数记 —— 端口只收 signal，这里拿不到 channel，
  // 不编一个假字段出来；带渠道 / 本机 versionCode / 档位的那条在启动路径
  // `apps/mobile/src/shell/updateGateRuntime.ts` 记。
  logSafely(() => {
    const durationMs = Date.now() - startedAt
    if (outcome.ok) {
      record('nav', 'info', 'update: update.check.manifest', {
        ...buildMeta({ flow: 'update', stage: 'update.check.manifest', attempt: 1, status: 'ok', durationMs }),
        count: outcome.rows.length,
      })
      return
    }
    const failedReason = outcome.reason
    recordError(`update: update check failed (${failedReason})`, {
      ...buildMeta({
        flow: 'update',
        stage: 'update.check.manifest',
        attempt: 1,
        status: failedReason === 'aborted' ? 'aborted' : 'error',
        ...(failedReason === 'aborted'
          ? { reason: REASON.cancelled, retryable: true }
          : failedReason === 'manifest'
            ? { reason: REASON.manifestParse, retryable: false }
            : { reason: REASON.network, retryable: true }),
        durationMs,
      }),
      result: failedReason,
    })
  })
  return outcome
}

/** 渠道只从真源读（脏值回落调用方给的默认值），本层不自己判断 stable/prerelease。 */
export const resolveUpdateChannel = (fallback: UpdateChannel, storage?: StorageLike | null): UpdateChannel =>
  readUpdateChannel(fallback, storage)

export type OpenUpdateDeps = {
  /** 上一步 evaluate 的结论；`null` = 没评估过。 */
  decision: UpdateDecision | null
  /** 准备安装的那份清单记录（界面从 decision 里拿到的同一份）。 */
  release: UpdateRelease
  installed: InstalledInfo
  channel: UpdateChannel
  installer: UpdateInstallerPort
}

const refuse = (reason: 'not-evaluated' | 'integrity' | 'installer-failed', detail: string): OpenUpdateOutcome => ({
  ok: false,
  reason,
  detail,
})

export const openUpdate = async (deps: OpenUpdateDeps): Promise<OpenUpdateOutcome> => {
  const { decision } = deps
  if (!decision || !decision.ok) {
    return refuse('not-evaluated', '没有通过的评估结论：先 evaluate，再装')
  }
  const chosen = decision.release
  if (
    chosen.versionCode !== deps.release.versionCode ||
    chosen.sha256 !== deps.release.sha256 ||
    chosen.file !== deps.release.file
  ) {
    return refuse('not-evaluated', '评估结论与要安装的包不是同一份（versionCode / sha256 / file 不一致）')
  }
  const verified = verifyRelease(deps.release, deps.installed, deps.channel)
  if (!verified.ok) {
    // #311：完整性闸门拒装也是链路的终态 —— 只留在返回值的字符串里，线上就看不出「停在哪一步」
    logSafely(() =>
      recordError('update: update install refused by integrity gate', {
        ...buildMeta({
          flow: 'update',
          stage: 'update.check.select',
          attempt: 1,
          status: 'rejected',
          reason: REASON.releaseIncomplete,
          retryable: false,
        }),
        buildType: deps.channel,
        versionCode: deps.release.versionCode,
        target: deps.release.version,
        result: 'integrity',
      })
    )
    return refuse('integrity', verified.problem)
  }
  const release = verified.release
  const startedAt = Date.now()
  // 下载 + SHA256 校验 + 调起系统安装器都在安装器端口里完成（生产 = `appUpdateNative`）：
  // 端口只回 `status`，报不出「已下载多少字节」，所以这里记的是**整段**的起止与耗时，
  // 不拿清单里的 size 冒充 bytes（那会把「没下完」说成「下完了」）。
  logSafely(() =>
    record('nav', 'info', 'update: update download requested', {
      ...buildMeta({ flow: 'update', stage: 'update.download', attempt: 1, totalBytes: release.size }),
      buildType: deps.channel,
      versionCode: release.versionCode,
      target: release.version,
    })
  )
  try {
    const result = await deps.installer.install({ release })
    // 安装器只有真的被拉起才算成功：`cancelled` / 其它 status 一律不记 ok（「假装成功」是本仓库重点防治项）
    const opened = result.status === 'installer-opened'
    logSafely(() =>
      opened
        ? record('nav', 'info', 'update: update.install done', {
            ...buildMeta({
              flow: 'update',
              stage: 'update.install',
              attempt: 1,
              status: 'ok',
              durationMs: Date.now() - startedAt,
              totalBytes: release.size,
            }),
            buildType: deps.channel,
            versionCode: release.versionCode,
            target: release.version,
            result: result.status,
          })
        : record('warning', 'warn', 'update: update install not opened', {
            ...buildMeta({
              flow: 'update',
              stage: 'update.install',
              attempt: 1,
              status: 'aborted',
              reason: REASON.cancelled,
              durationMs: Date.now() - startedAt,
              retryable: true,
            }),
            buildType: deps.channel,
            versionCode: release.versionCode,
            target: release.version,
            result: result.status,
          })
    )
    return { ok: true, status: result.status }
  } catch (err) {
    const failureReason = classifyInstallerFailure(err)
    logSafely(() =>
      recordError(
        'update: update install failed',
        {
          ...buildMeta({
            flow: 'update',
            stage: 'update.install',
            attempt: 1,
            status: 'error',
            ...(failureReason === undefined ? {} : { reason: failureReason }),
            durationMs: Date.now() - startedAt,
          }),
          buildType: deps.channel,
          versionCode: release.versionCode,
          target: release.version,
          result: 'installer-failed',
        },
        err
      )
    )
    return refuse('installer-failed', String(err).slice(0, 200))
  }
}
