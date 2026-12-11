// P3-f：恢复侧公共装配（懒加载，模块未实现时抛错 = 红）。
import { backends, DEVICE_SCOPE_ID, guardFor, snapshotKeyRing, webCryptoSha256 } from './p3f-env.mjs'

const P = '../../src/services/chat/protection/'
export const loadRestore = async () => ({
  ...(await import(`${P}restoreList.ts`)),
  ...(await import(`${P}restorePreview.ts`)),
  ...(await import(`${P}restoreSnapshot.ts`)),
  ...(await import(`${P}restoreIdb.ts`)),
})

/**
 * W9-03：恢复入口的默认判定上下文。
 *
 * 三样都是**显式给出**的（不是漏传）：归属 = `DEVICE_SCOPE_ID`（本仓库单账号，设备全局就是当前归属）、
 * 墓碑集 = `[]`（本仓库尚无墓碑落盘后端，空集 = 声明"本机没有永久删除记录"）、密钥环 = 共享 fake
 * SecureStore（W9-03 之前这条路径根本没有密钥端口，判定会 `key-ring-unreadable` 拒绝）。
 * 想验墓碑 / 擦除 / 跨账号的用例自己传 `protection` 覆盖。
 */
export const defaultProtection = async (catalog) => ({
  activeScopeId: DEVICE_SCOPE_ID,
  tombstones: [],
  scopeClaims: { readScopeClaim: catalog.readScopeClaim, writeScopeClaim: catalog.writeScopeClaim },
  keyRing: await snapshotKeyRing(),
})

/** 打开真实 IDB 的 catalog / target / live；wrap 可以包一层注入故障。close() 全部关闭。 */
export const openDeps = async (wrap = {}) => {
  const m = await loadRestore()
  const catalog = await m.openIdbSnapshotCatalog()
  const target = await m.openIdbRestoreTarget()
  const live = await backends.openIdbLiveSource()
  return {
    catalog: wrap.catalog ? wrap.catalog(catalog) : catalog,
    target: wrap.target ? wrap.target(target) : target,
    live,
    hash: webCryptoSha256,
    close: () => { catalog.close(); target.close(); live.close() },
  }
}

/** 先做一次快照（操作名 clear-history），得到一代已提交的点。 */
export const takeSnapshot = (operation = 'clear-history') => retentionGuard(operation)(async () => {})
/** 旧 guard（DP-2 存储，不落操作名）。 */
export const takeLegacySnapshot = (operation = 'clear-history') => guardFor(operation)(async () => {})

/** 保护点感知的 guard（restoreIdb.openRetentionGuardBackends）：恢复时源快照被临时标记保护，不会被回滚点的剪枝淘汰。 */
export const retentionGuard = (operation) =>
  guardFor(operation, { open: async () => (await loadRestore()).openRetentionGuardBackends() })

export const restoreWith = async (snapshotId, { wrap, guard = retentionGuard('pre-restore'), protection } = {}) => {
  const m = await loadRestore()
  const d = await openDeps(wrap)
  try {
    return await m.restoreSnapshot(snapshotId, {
      guard,
      catalog: d.catalog,
      target: d.target,
      hash: d.hash,
      live: d.live,
      protection: protection ?? (await defaultProtection(d.catalog)),
    })
  } finally { d.close() }
}

export const withDeps = async (fn, wrap) => {
  const d = await openDeps(wrap)
  try { return await fn(d, await loadRestore()) } finally { d.close() }
}
