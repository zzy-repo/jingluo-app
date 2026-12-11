/**
 * W14-05 文案片段：设置页 13 个区块 / 数据保护页 / 存储与迁移状态。
 *
 * 为什么单独成一个片段文件：`src/i18n/index.ts` 的合并点属于合并步（本包写集不含它），
 * 而本包的文案要能被单测逐条核对（「明确不支持」的原因、三级空间提示、「不可撤销」的确认文案
 * 都是**行为**，写错了就是功能错了）。所以文案在这里以纯数据形式给出：
 *
 *   · `w14_05_zh` / `w14_05_en` 两份**键集必须完全一致**（用例逐字比对，缺一个就是漏翻）；
 *   · 键名只用 `settings.` / `protection.` 前缀（与本包的两个屏幕一一对应）；
 *   · 不带占位符语法糖：需要插值的地方由调用方拼（例如尾号），文案里只写 `{tail}` 这种说明性占位，
 *     本包不引第三方格式化库。
 *
 * 三条口径写在文案里，不是写在注释里（用户看到的就是这几句）：
 *   1. 「本版不支持」必须带**具体缺什么**，不许出现「暂不可用 / 未知错误」这类不说话的词；
 *   2. 空间未知且负载大时说「无法确认空间是否足够」，**绝不**说「空间不足」（后者会让用户去删文件）；
 *   3. 危险动作的确认正文必须写明**不可撤销**。
 */

export type W14_05Message = string

export const w14_05_zh = Object.freeze({
  // ───────────────────────── 设置页：通用 ─────────────────────────
  'settings.title': '设置',
  'settings.badge.wired': '已接',
  'settings.badge.unsupported': '本版不支持',
  'settings.badge.wiredHint': '该区块已接到真实实现，改动立即生效',
  'settings.badge.unsupportedHint': '该区块本版不提供，原因写在下面',
  /*
   * T8（新增 key，必要）：`(main)` 分组的整屏页补了返回入口，返回键需要一个读屏标签。
   * 旧版这四页（设置 / 钱包 / 模型 / 数据保护）都是可点遮罩关闭的弹层，迁移成整屏路由后
   * 没有返回入口；主词典里没有「返回上一页 / 返回聊天」这类通用 key，而本次写域只含
   * `src/i18n/fragments/*`，所以放在这里。前缀沿用本片段约定的 `settings.`（片段用例要求
   * 键名只用 `settings.` / `protection.` 前缀，见 tests/unit/w14-05-settings-vm.test.mjs）。
   */
  'settings.action.openProtection': '打开数据保护',
  'settings.action.openStorage': '查看存储与迁移状态',
  'settings.action.resetPreferences': '恢复默认设置（重置本机偏好）',
  'settings.credential.tail': '尾号 {tail}',
  'settings.credential.none': '未填写',
  'settings.credential.neverShown': '出于安全考虑，界面只显示尾号，永远不显示全文',
  'settings.preference.theme.system': '跟随系统',
  'settings.preference.theme.light': '浅色',
  'settings.preference.theme.dark': '深色',

  // ───────────────────────── 设置页：12 个区块的标题 ─────────────────────────
  'settings.block.models.label': '模型与 API Key',
  'settings.block.accounts.label': '账号认领',
  'settings.block.redeem.label': '卡密兑换',
  'settings.block.ledger.label': '钱包额度与流水',
  'settings.block.orders.label': '订单流水',
  'settings.block.updates.label': '检查更新',
  'settings.block.feedback.label': '意见反馈与诊断',
  'settings.block.appearance.label': '外观主题',
  'settings.block.dataProtection.label': '数据保护与备份',
  'settings.block.storage.label': '存储与迁移状态',
  'settings.block.history.label': '聊天历史',
  'settings.block.sessions.label': '本地会话',

  // ───────────────────────── 设置页：9 条「本版不支持」的原因（按缺的能力写） ─────────────────────────
  'settings.reason.modelsNotWired':
    '本版不提供：密钥托管槽与模型探活传输都还没装配。Key 不能安全落盘，因此模型来源、探活、选用全部不可用。',
  'settings.reason.accountsNotWired':
    '本版不提供：账号网关还没装配（手机号 / 第三方身份校验缺服务端）。认领会把身份写进没有校验的地方，所以不做。',
  'settings.reason.walletNotWired':
    '本版不提供：额度服务还没装配。读不到服务端权威值，就只能显示缓存投影，而缓存值不能当余额用。',
  'settings.reason.idsNotWired':
    '本版不提供：幂等键来源还没装配。没有它，「重试」和「第二次兑换」会变成同一件事，服务端会二次扣减。',
  'settings.reason.feedbackNotWired':
    '本版不提供：诊断采集与上传还没装配。没有渲染前的脱敏预览就不许提交，所以整块不做。',
  'settings.reason.purchasesNotWired':
    '本版不提供：购买服务还没装配。订单快照读不到本地台账，显示空列表会被误读成「没有订单」。',
  'settings.reason.appUpdateNotWired':
    '本版不提供：更新清单与验签还没装配。没有验签就无法区分「可更新」和「被篡改的清单」，只能不做。',
  'settings.reason.historyStoreNotWired': '本版不提供：聊天历史存储不可用。',
  'settings.reason.sessionsStoreNotWired': '本版不提供：本地会话存储不可用。',
  'settings.reason.multipleNotWired': '本版不提供：该区块依赖的能力都还没装配（见下方清单）。',
  'settings.reason.missingLabel': '缺少的能力：',

  // ───────────────────────── 设置页：危险动作的二次确认 ─────────────────────────
  'settings.danger.resetKey.label': '重置 API Key',
  'settings.danger.resetKey.title': '确认重置 API Key？',
  'settings.danger.resetKey.body': '这会抹掉本机保存的 Key，不可撤销：旧 Key 无法从本机恢复（只能去服务商重新签发）。',
  'settings.danger.resetPreferences.label': '恢复默认设置',
  'settings.danger.resetPreferences.title': '确认恢复默认设置？',
  'settings.danger.resetPreferences.body': '这会把主题写回出厂值，你的本机偏好设置不可撤销。',
  'settings.danger.irreversible': '不可撤销：确认后没有撤销入口，也不会留下可回滚的副本。',
  'settings.danger.acknowledge': '我已了解此操作不可撤销',
  'settings.danger.confirm': '确认执行',
  'settings.danger.cancel': '取消',
  'settings.danger.unavailableHint': '该动作本版不支持，确认门已就位但执行入口不可用。',
  'settings.danger.rejected.notArmed': '要先发起该动作，弹窗确认才会出现（不能跳过确认直接执行）。',
  'settings.danger.rejected.ackRequired': '必须先勾选「不可撤销」确认，才能执行。',

  // ───────────────────────── 设置页：存储与迁移状态（子项 C） ─────────────────────────
  'settings.storage.title': '存储与迁移状态',
  'settings.storage.row.dbVersion': '数据库版本',
  'settings.storage.row.targetVersion': '目标版本',
  'settings.storage.row.lastMigration': '上次迁移',
  'settings.storage.version.unknown': '读不到（升级 App 后重试）',
  'settings.storage.migration.succeeded': '成功',
  'settings.storage.migration.failed': '失败',
  'settings.storage.migration.running': '中断（正在执行时被关闭）',
  'settings.storage.migration.none': '未执行',
  'settings.storage.migration.detail': '原因代码：{code}（迁移失败不会删除你的数据，失败前会先落一份可校验快照）',
  'settings.storage.blocked.title': '存储被占用，未开始写入',
  'settings.storage.blocked.body':
    '另一个标签页或窗口正占着同一份本地存储。请关闭其他标签页后重启 App；如果刚崩溃过，重启一次即可恢复。',
  'settings.storage.versionTooNew.title': '数据来自更新版本的 App',
  'settings.storage.versionTooNew.body':
    '这份数据是更高版本的 App 写的，当前版本不认识它。请把 App 升级到最新版本后再打开。',
  'settings.storage.dataNotLost': '数据没有丢失：以上两种情况都只是拒绝写入，不会删除或覆盖任何已有数据。',
  'settings.storage.readOnly.banner': '需更新后才能继续发送：当前处于只读模式，读会话 / 导出 / 打开设置仍可用。',
  'settings.storage.readOnly.requiredVersion': '请升级到版本号 {code} 及以上。',

  // ───────────────────────── 数据保护页：保护状态卡 ─────────────────────────

  // ───────────────────────── 数据保护页：备份结果 ─────────────────────────
  // 备份动作本身在移动端由 `DiagnosticsPanel` 的按钮承担（文案取 `protection.restore.*` 与
  // `wallet.*`），这里只留「失败」这一条结果文案 —— `now` / `busy` / `done` / `toPrivateDir`
  // 四个键在 R4 里长期零引用（全仓 grep 无任何 t() 取词），已按死 key 删除。

  // ───────────────────────── 数据保护页：三级空间提示（含「无法确认」） ─────────────────────────

  // ───────────────────────── 数据保护页：恢复点列表 ─────────────────────────

  // ───────────────────────── 数据保护页：恢复流程 ─────────────────────────

  // ───────────────────────── 数据保护页：导入归档 ─────────────────────────
  // 移动端只保留「校验 / 导入结果」这条链路（`protectionRuntime.ts` 取 `.import.hint`、
  // `.import.ok`）。「导出加密归档」按钮与「导入归档」按钮的 label/hint 在移动端零引用
  // （导出走 Web 壳自己的文案，且不取这两条 key），故 `protection.archive.export`、
  // `.export.hint`、`.archive.import` 三条按死 key 删除。
  'protection.archive.import.ok': '校验通过：{entries} 个条目，清单在最前面。',

  // 六类导入错误：逐类给文案，不许合并成「导入失败」
})

export const w14_05_en = Object.freeze({
  'settings.title': 'Settings',
  'settings.badge.wired': 'Connected',
  'settings.badge.unsupported': 'Not in this build',
  'settings.badge.wiredHint': 'This block is connected to a real implementation; changes apply immediately',
  'settings.badge.unsupportedHint': 'This block is not provided in this build; the reason is shown below',
  // T8：返回入口的读屏标签（中文见上，两语必须同键集）
  'settings.action.openProtection': 'Open data protection',
  'settings.action.openStorage': 'View storage & migration status',
  'settings.action.resetPreferences': 'Restore defaults (reset local preferences)',
  'settings.credential.tail': 'ends with {tail}',
  'settings.credential.none': 'not set',
  'settings.credential.neverShown': 'For safety the UI only shows the last digits, never the full value',
  'settings.preference.theme.system': 'Follow system',
  'settings.preference.theme.light': 'Light',
  'settings.preference.theme.dark': 'Dark',

  'settings.block.models.label': 'Models & API key',
  'settings.block.accounts.label': 'Account claim',
  'settings.block.redeem.label': 'Card redemption',
  'settings.block.ledger.label': 'Wallet balance & usage',
  'settings.block.orders.label': 'Order history',
  'settings.block.updates.label': 'Check for updates',
  'settings.block.feedback.label': 'Feedback & diagnostics',
  'settings.block.appearance.label': 'Appearance',
  'settings.block.dataProtection.label': 'Data protection & backup',
  'settings.block.storage.label': 'Storage & migration status',
  'settings.block.history.label': 'Chat history',
  'settings.block.sessions.label': 'Local conversations',

  'settings.reason.modelsNotWired':
    'Not provided in this build: neither the key vault slot nor the model probe transport is wired. A key cannot be stored safely, so model sources, probing and selection are all unavailable.',
  'settings.reason.accountsNotWired':
    'Not provided in this build: the account gateway is not wired (no server side for phone / third-party verification). Claiming would write an identity nobody verified, so we do not do it.',
  'settings.reason.walletNotWired':
    'Not provided in this build: the wallet service is not wired. Without the authoritative server value we could only show a cached projection, and a cached value is not a balance.',
  'settings.reason.idsNotWired':
    'Not provided in this build: the idempotency-key source is not wired. Without it a retry and a second redemption become the same request and the server double-charges.',
  'settings.reason.feedbackNotWired':
    'Not provided in this build: diagnostics collection and upload are not wired. Nothing may be submitted without a redaction preview, so the whole block stays off.',
  'settings.reason.purchasesNotWired':
    'Not provided in this build: the purchases service is not wired. Without the local ledger snapshot an empty list would be misread as "no orders".',
  'settings.reason.appUpdateNotWired':
    'Not provided in this build: the update manifest and its signature check are not wired. Without verification we cannot tell "available" from a tampered manifest.',
  'settings.reason.historyStoreNotWired': 'Chat history is currently unavailable.',
  'settings.reason.sessionsStoreNotWired': 'Local conversations are currently unavailable.',
  'settings.reason.multipleNotWired': 'Not provided in this build: none of the capabilities this block needs is wired (see the list below).',
  'settings.reason.missingLabel': 'Missing capabilities:',

  'settings.danger.resetKey.label': 'Reset API key',
  'settings.danger.resetKey.title': 'Reset the API key?',
  'settings.danger.resetKey.body':
    'This wipes the key stored on this device. It cannot be undone: the old key cannot be restored locally (only reissued by the provider).',
  'settings.danger.resetPreferences.label': 'Restore defaults',
  'settings.danger.resetPreferences.title': 'Restore default settings?',
  'settings.danger.resetPreferences.body':
    'This writes the theme back to its factory value; your local preferences cannot be undone.',
  'settings.danger.irreversible': 'Irreversible: there is no undo entry and no rollback copy is kept.',
  'settings.danger.acknowledge': 'I understand this cannot be undone',
  'settings.danger.confirm': 'Confirm',
  'settings.danger.cancel': 'Cancel',
  'settings.danger.unavailableHint': 'Not provided in this build: the confirmation gate exists but the action itself cannot run.',
  'settings.danger.rejected.notArmed': 'Start the action first; the dialog only appears for an action you initiated.',
  'settings.danger.rejected.ackRequired': 'You must tick the "cannot be undone" confirmation before running it.',

  'settings.storage.title': 'Storage & migration status',
  'settings.storage.row.dbVersion': 'Database version',
  'settings.storage.row.targetVersion': 'Target version',
  'settings.storage.row.lastMigration': 'Last migration',
  'settings.storage.version.unknown': 'unreadable (retry after updating the app)',
  'settings.storage.migration.succeeded': 'succeeded',
  'settings.storage.migration.failed': 'failed',
  'settings.storage.migration.running': 'interrupted (app closed while running)',
  'settings.storage.migration.none': 'not executed',
  'settings.storage.migration.detail':
    'Reason code: {code} (a failed migration never deletes your data; a verifiable snapshot is taken first)',
  'settings.storage.blocked.title': 'Storage is held by another tab, nothing written yet',
  'settings.storage.blocked.body':
    'Another tab or window holds the same local storage. Close the other tabs and restart the app; if it just crashed, one restart is enough.',
  'settings.storage.versionTooNew.title': 'Data comes from a newer app version',
  'settings.storage.versionTooNew.body':
    'This data was written by a newer version than this build understands. Please update the app and open it again.',
  'settings.storage.dataNotLost':
    'No data was lost: both cases only refuse to write; nothing existing is deleted or overwritten.',
  'settings.storage.readOnly.banner':
    'Update required before sending: read-only mode. Reading sessions, exporting and opening settings still work.',
  'settings.storage.readOnly.requiredVersion': 'Please update to version code {code} or later.',






  'protection.archive.import.ok': 'Validated: {entries} entries, manifest first.',

})

/** 两份片段的键集必须一致（用例逐字比对）。这里直接给出便于调用方断言。 */
export const W14_05_KEYS: readonly string[] = Object.freeze(Object.keys(w14_05_zh))
