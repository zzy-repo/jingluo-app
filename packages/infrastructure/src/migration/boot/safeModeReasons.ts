/**
 * F15 启动判定用到的**保护层 reason 码**（与恢复安全模式同一套字面量）。
 *
 * 为什么本切片里有一份：`boot/launch.ts` 的判定结果会把这几个 reason 直接交给 UI/日志，
 * 而它们的字面量真源在 `src/services/chat/protection/restoreSafeMode.ts`（`SAFE_MODE_REASONS`）。
 * 搬进 `packages/infrastructure` 之后不能再用相对路径去够根 `src/`（跨包逃逸被 MONO-CROSS-PKG-REL 拦死），
 * 也不能反向依赖 `packages/core`（MONO-INFRA-NO-DOMAIN），所以这里**逐字复制**同一张表。
 *
 * 口径与风险（遗留项，Phase 5 收口）：理由是「同一份用户可见事实在两侧都必须叫同一个名字」，
 * 而这张表是判定结果的输出 vocabulary，改一处必须改另一处，否则日志/UI 会把同一种故障显示成两种。
 * 正确终局是把 reason vocabulary 下沉到 `@jingluo/contracts`（零依赖），保护层与迁移切片共用一份。
 * 在那之前 `tests/unit/p4m-migration-ports.test.mjs` 钉住「两份表的字面量逐字相等」。
 */
export const SAFE_MODE_REASONS = {
  stateCorruptMetaCommitted: 'state-file-corrupt-and-sqlite-meta-committed',
  stateCorruptSqliteUnreadable: 'state-file-corrupt-and-sqlite-unreadable',
  stateMissingSqliteUnreadable: 'state-file-missing-and-sqlite-unreadable',
  committedMetaMissing: 'state-file-committed-but-sqlite-meta-missing',
  sqliteUnavailableAfterCommit: 'sqlite-unavailable-after-commit',
  summaryWithoutSession: 'summary-without-session',
} as const
