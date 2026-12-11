/**
 * 「旧版鲸落备份导入」的文案表（本工作包内的本地片段）。
 *
 * 为什么不是 `src/i18n/fragments/w19-*.ts`：那是并行工作包正在改的热文件，而且
 * `apps/mobile/**` 用相对路径去摸 `src/**` 会给 `MONO-CROSS-PKG-REL` 添一条新边
 * （该基线**只许降不许升**，红线）。做法与 `presentation/wallet/walletCopy.ts` 一致 ——
 * 新文案就近放在自己的边界内，键名沿用 `legacyImport*` 形态，将来并入 i18n 只需把
 * 这两张表拷过去，不改任何调用点。这两张表已在 `scripts/check-i18n.mjs` 的
 * `LOCAL_COPY_TABLES` 登记，因此同样受 R1（zh/en 同键）与 R2（占位符对齐）约束，
 * 不是「不在全局表里就没人管」。
 *
 * 三条纪律（写错了就是功能写错了，不只是文案）：
 * 1. **没有假百分比**：任何一句都不许出现「%」，也不许拿「已完成 0 条」冒充「还在读」——
 *    条数只有上游真给了数字才显示（见 `importProgress.ts` 的 `completed` / `total`）。
 * 2. **阶段必须说人话且是真实阶段**：读取 / 解包 / 核对清单 / 比对已有数据 / 提交（写入+核验）。
 *    提交阶段与准备阶段要分开说：提交不可取消，说成「可取消」就是骗人。
 * 3. **失败 / 取消都给下一步**：不只是一句「失败」，要写清「没写入任何数据」和「可以重选」。
 */

export const ZH = {
  /** 区块标题 */
  legacyImportTitle: '导入旧版鲸落备份',
  /** 区块说明（原文来自本组件的硬编码中英两行，这里收成 key） */
  legacyImportDescription:
    '请同时选择同一份旧版鲸落备份的清单和主 ZIP；如有附件 ZIP，也请一并选择。先校验并预览，确认后只合并，不覆盖现有会话；有冲突的会话会导入为副本。',
  legacyImportPick: '选择备份文件',
  legacyImportPreviewTitle: '备份预览（尚未导入）',
  legacyImportPreviewCounts: '{sessions} 个会话，{messages} 条消息，{attachments} 个附件。',
  legacyImportMerge: '确认合并',
  legacyImportCancel: '取消',
  /** 提交阶段（写入 + 回读核验在同一个事务里，拆不开也不谎报）的按钮文案 */
  legacyImportCommitBusy: '正在核验/提交…',
  legacyImportMerged: '合并完成：新增 {added} 个会话，保留 {merged} 个冲突副本，跳过 {skipped} 个。',
  legacyImportInvalid: '无法校验这组旧版鲸落备份文件。请选择同一份完整备份的受支持文件。',
  legacyImportMergeFailed: '未能完成合并。请重新选择备份文件后再试。',
  /** 用户取消准备阶段的结论：说清「一个字都没写」 */
  legacyImportCancelledNotice: '已取消准备，没有写入任何数据。可重新选择备份文件。',
  /** 本页另一项导入（分享链接）正在跑 */
  legacyImportBusyNotice: '另一项导入正在进行，请等它结束后再试。',
  /** 准备阶段提示：说明「大包慢是正常的」+「可以取消」，压住重复点击 */
  legacyImportPrepareHint: '大备份读取需要时间；请勿重复点击，准备阶段可以随时取消。',
  legacyImportCancelPrepare: '取消准备',
  legacyImportStageReading: '正在读取备份文件…',
  legacyImportStageUnpacking: '正在解包备份归档…',
  legacyImportStageVerifyingManifest: '正在核对备份清单…',
  legacyImportStageComparing: '正在比对本机已有数据…',
  legacyImportStageCommitting: '正在写入并核验（提交阶段不能取消）',
  /** 宿主没接进度源时只说「正在处理」：不假装知道现在是哪个阶段 */
  legacyImportStageUnknown: '正在处理…',
  /** 已用时长：不给剩余时间估计，只说「无法预估」（没数据就不编） */
  legacyImportElapsed: '已用 {seconds} 秒，剩余时间无法预估',
  /** 上游真给了条数/字节时用这一句（`{done}` / `{total}` 都是真实计数） */
  legacyImportProgressCounts: '已完成 {done}/{total}',
} as const

export const EN: Record<keyof typeof ZH, string> = {
  legacyImportTitle: 'Import an older Jingluo backup',
  legacyImportDescription:
    'Select the manifest and main ZIP from the same older Jingluo backup, along with its attachments ZIP if present. Review the validated preview before merging. Conflicting conversations are imported as copies, without overwriting existing conversations.',
  legacyImportPick: 'Choose backup files',
  legacyImportPreviewTitle: 'Backup preview (not yet imported)',
  legacyImportPreviewCounts: '{sessions} conversations, {messages} messages, {attachments} attachments.',
  legacyImportMerge: 'Confirm merge',
  legacyImportCancel: 'Cancel',
  legacyImportCommitBusy: 'Verifying / committing…',
  legacyImportMerged: 'Merge complete: {added} added, {merged} imported as conflict copies, {skipped} skipped.',
  legacyImportInvalid:
    'Could not validate these older Jingluo backup files. Select supported files from the same complete backup.',
  legacyImportMergeFailed: 'Could not complete the merge. Select the backup files again to retry.',
  legacyImportCancelledNotice: 'Preparation cancelled. Nothing was written; you can choose the backup files again.',
  legacyImportBusyNotice: 'Another import is already running. Try again once it finishes.',
  legacyImportPrepareHint:
    'Large backups take a while to read. Do not press again — you can cancel at any time while preparing.',
  legacyImportCancelPrepare: 'Cancel preparation',
  legacyImportStageReading: 'Reading the backup files…',
  legacyImportStageUnpacking: 'Unpacking the backup archive…',
  legacyImportStageVerifyingManifest: 'Checking the backup manifest…',
  legacyImportStageComparing: 'Comparing with the data already on this device…',
  legacyImportStageCommitting: 'Writing and verifying (cannot be cancelled now)',
  legacyImportStageUnknown: 'Working…',
  legacyImportElapsed: '{seconds}s elapsed — remaining time cannot be estimated',
  legacyImportProgressCounts: '{done}/{total} done',
}