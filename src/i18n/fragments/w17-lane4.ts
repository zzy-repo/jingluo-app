/**
 * W17-Lane4 的文案片段：导入/导出域的限额提示（导入与导出 Lane 4）。
 *
 * 为什么是独立片段而不往 `zh.ts` / `en.ts` 里塞：那两个是热文件，谁先提交谁把别人的 key 冲掉；
 * 接线（合并进 `src/i18n/index.ts`）由合并步统一做 —— 本包**不改** `src/i18n/index.ts`。
 *
 * 用法：`dataManagementRuntime.describeArchiveError` 直接取 `zh`（移动端设置页的同类文案
 * 一直写在这里，不是满仓 i18n 表）。`en` 用 `Record<keyof typeof zh, string>` 钉住
 * 「zh 有、en 必须也有」，缺一个 tsc 就红。
 *
 * 文案纪律：说清「多大、上限多少、下一步能做什么」，并明确「本机数据没有被改动」——
 * 限额拒绝发生在任何写入之前，这句话是真的。
 */

/** 中文（唯一真源：`en` 的键集合由它派生） */
export const zh = {
  // ── 导入：包体本身超过 200MiB 上限 ──
  'import.archiveTooLarge':
    '这个备份包有 {actual}，超过 {size} 的上限，已停止导入；本机数据没有被改动。请换一个更小的备份包，或先在原机拆分导出。',
} as const

export const en: Record<keyof typeof zh, string> = {
  'import.archiveTooLarge':
    'This backup is {actual}, over the {size} limit, so the import was stopped and nothing on this device was changed. Use a smaller backup, or export in parts on the original device.',
}
