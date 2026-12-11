/**
 * F14 updates 的接线（W14-01 子项 B）。
 *
 * 清单拉取已经是现成实现：`src/services/updateManifest.ts` 的 `fetchManifest( signal )` ——
 * 主备两台发布机、首个「能解析」的成功即生效、404/502 与「连不上」分开报、
 * 脏清单不冒充好清单。本文件只把它包成 feature 侧的 `UpdateManifestPort`
 * （`{ fetch(signal) }`），不重写任何一段解析或选版逻辑。
 *
 * 注意：`updateManifest.ts` 顶层读发布期注入的 `__ENDPOINTS__`（打包时由 DefinePlugin 换成常量）。
 * 单测与 CI 由 `tests/helpers/injected.mjs` 预置这个全局；真机由打包注入。缺了就当场炸，
 * 不要在这里塞一个假 base —— 假 base 会让「检查更新」永远说「已是最新」。
 */
import { fetchManifest } from '../../../../../src/services/updateManifest.js'
import type { UpdateManifestPort } from '../../../../../src/features/updates/index.js'

export const createReleaseManifestPort = (): UpdateManifestPort => ({
  fetch: (signal) => fetchManifest(signal),
})
