/**
 * F14 更新：版本策略的唯一出口。
 *
 * 铁律：**不在这里重新实现「哪个版本该装」**。渠道过滤、变体相等、预发布剔除、同号歧义
 * 全部由 `updateManifest.selectUpdate` 判定；本文件只做两件它不做的事：
 *   1. 把 `selectUpdate` 的抛错（AMBIGUOUS_RELEASE / INVALID_CURRENT_VERSION）转成可解释结果，
 *      而不是让异常穿透到界面；
 *   2. 在给出结论后再跑一道**完整性闸门**（sha256 形态、体积上限、变体、渠道、URL 白名单）——
 *      因为「清单字段齐全」才是能装的前提，缺 SHA256 的包交给原生侧只会失败或装上没校验的字节。
 */
import { MAX_APK_BYTES, releaseUrl, selectUpdate } from '../../services/updateManifest.js'
import type { UpdateChannel, UpdateRelease } from '../../services/updateManifest.js'
import type { InstalledInfo, UpdateDecision, VerifiedRelease } from './types.js'

const SHA256_HEX = /^[a-f0-9]{64}$/

export type VerifyReleaseResult =
  | { ok: true; release: VerifiedRelease }
  | { ok: false; problem: string }

/**
 * 完整性闸门。任何一条不过都返回原因（不抛错：这是**判定**，不是异常路径）。
 * 顺序刻意从「最致命」排到「最容易被忽略」：没有 SHA256 的包等于没法校验，先拦。
 */
export const verifyRelease = (
  release: UpdateRelease,
  installed: InstalledInfo,
  channel: UpdateChannel
): VerifyReleaseResult => {
  // 先把可选字段取到局部再逐个判 undefined：可选属性上的 `!== 某个值` 不会被 TS 收窄，
  // 直接在 return 里拼 VerifiedRelease 会留下 `undefined`（等于把校验当摆设）。
  const sha256 = release.sha256
  const size = release.size
  const variant = release.artifactVariant
  const buildType = release.buildType
  if (typeof release.version !== 'string' || release.version.trim() === '') {
    return { ok: false, problem: 'version 为空' }
  }
  if (typeof sha256 !== 'string' || !SHA256_HEX.test(sha256)) {
    return { ok: false, problem: '缺 sha256（或不是 64 位小写十六进制）：原生侧无法校验，拒绝安装' }
  }
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_APK_BYTES) {
    return { ok: false, problem: `size 不在 (0, ${MAX_APK_BYTES}] 内` }
  }
  if (!Number.isSafeInteger(release.versionCode) || release.versionCode <= installed.versionCode) {
    return { ok: false, problem: 'versionCode 不高于本机：不是升级包' }
  }
  if (variant === undefined) {
    return { ok: false, problem: '缺 artifactVariant：变体未知，不能装' }
  }
  if (variant !== installed.artifactVariant) {
    return { ok: false, problem: 'artifactVariant 与本机不一致：跨变体安装会被原生侧拒绝' }
  }
  if (buildType === undefined) {
    return { ok: false, problem: '缺 buildType：渠道不可判定' }
  }
  if (channel === 'stable' && buildType !== 'stable') {
    return { ok: false, problem: '当前渠道只接受稳定版，但这条是预发布' }
  }
  // URL 白名单与路径形态由真源判定（抛 INVALID_APK_URL 即视为不完整）。
  try {
    releaseUrl(release.file)
  } catch {
    return { ok: false, problem: 'file 不是合法的 apk 相对路径' }
  }
  return { ok: true, release: { ...release, sha256, size, artifactVariant: variant, buildType } }
}

/**
 * 评估：把真源的选择结果翻译成「装 / 不装 / 为什么不装」。
 *
 * 不装时 `reason` 必须是能行动的一句话来源：
 *   · `up-to-date` → 真的没有更高版本；
 *   · `no-installable-variant` → 有更高版本但本渠道/本变体没发包（含 `selectUpdate` 的
 *     `incomplete`：字段缺失）；界面给「手动下载正式版 / 切渠道」，不许说「已是最新」；
 *   · `integrity` → 选中了但字段不齐（理论上 `selectUpdate` 已过滤，这里是第二道）；
 *   · `policy-error` → 策略本身抛错（同号歧义 / 当前版本非法），同样不能当「已是最新」。
 */
export const evaluateUpdate = (input: {
  rows: readonly UpdateRelease[]
  installed: InstalledInfo
  channel: UpdateChannel
}): UpdateDecision => {
  let selection
  try {
    selection = selectUpdate([...input.rows], input.installed.versionCode, input.installed.artifactVariant, input.channel)
  } catch (err) {
    return {
      ok: false,
      reason: 'policy-error',
      detail: `版本策略拒绝判定：${String(err).slice(0, 160)}`,
      selection: null,
    }
  }
  if (!selection.release) {
    const upToDate = selection.incomplete === 0 && selection.reason === 'up-to-date'
    return {
      ok: false,
      reason: upToDate ? 'up-to-date' : 'no-installable-variant',
      detail: upToDate
        ? '本渠道没有比当前更高的版本'
        : `没有可装的记录（incomplete=${selection.incomplete}, reason=${selection.reason ?? 'unspecified'}）`,
      selection,
    }
  }
  const verified = verifyRelease(selection.release, input.installed, input.channel)
  if (!verified.ok) {
    return { ok: false, reason: 'integrity', detail: verified.problem, selection }
  }
  return { ok: true, release: selection.release, selection }
}
