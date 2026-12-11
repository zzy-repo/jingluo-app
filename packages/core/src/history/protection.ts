/**
 * F09 protection：导入入口的保护点协议（**纯端口，不含守卫实现**）。
 *
 * 为什么只有协议：覆盖导入是破坏性操作（09 §5.3 要求「变更前有可验证快照」），而快照守卫要读宿主
 * 存储、跑 WebCrypto、开 IndexedDB —— 那是数据保护切片的事（过渡期在
 * `src/services/chat/protection/guard.ts`，收口后是 `@jingluo/core/data-protection`）。
 * 本包是纯业务：MONO-CORE-PURE 禁止 import 根 `src/`，MONO-CROSS-PKG-REL 禁止用相对路径跳出包根，
 * 所以守卫**由装配方注入**，组合根留在 `src/features/history/protection.ts`（对外形状与迁移前一致）。
 *
 * 凭据（`ProtectionReceipt`）只可能由「守卫放行之后」的那个回调产生：
 * 没有快照也想过，就只能自己伪造 `verified: true`；而 `commitImport` 会再核对
 * `verified === true` 且 `operation === 'import-overwrite'`，本模块不给人留第二条路。
 */

import type { ProtectionPort, ProtectionReceipt } from './types.js'

/** 导入的破坏性操作名（与 dp-2 / backup.ts 的既有取值一致；恢复点列表按它认操作）。 */
export const IMPORT_PROTECTION_OPERATION = 'import-overwrite'

/** 快照守卫的形状：先「捕获 → 独立对账 → 提交快照」，全部通过才执行 run。 */
export type HistoryCommitGuard = <T>(run: () => Promise<T>) => Promise<T>

/**
 * 把守卫接成 `ProtectionPort`：run 的入参是**守卫放行后**才发出的凭据。
 * 守卫自己不在这里实现，也不在这里挑选密钥 / 后端 —— 那些都是组合根的决定。
 */
export const createImportProtection = (guard: HistoryCommitGuard): ProtectionPort => ({
  run: <T>(run: (receipt: ProtectionReceipt) => Promise<T>): Promise<T> =>
    guard(async () => {
      const receipt: ProtectionReceipt = { operation: IMPORT_PROTECTION_OPERATION, verified: true }
      return run(Object.freeze(receipt))
    }),
})
