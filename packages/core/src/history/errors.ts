/**
 * F09 history 的失败口径。
 *
 * 与附件侧同一形状（`code` + `detail`），理由也一样：归档导入失败的原因必须能落到
 * 一句可诊断的提示上（「路径越界」「超限」「格式版本不支持」「摘要不符」「未受保护」），
 * 而不是统一折叠成「导入失败」（B21 要求错误可诊断）。
 */

export type HistoryErrorCode =
  /** 首个条目不是 manifest：这不是本 App 的归档，或者被重新打包过 */
  | 'archiveManifestNotFirst'
  /** 格式版本更高，或声明了本版不认识的必需能力（C05） */
  | 'archiveFormatUnsupported'
  /** 结构读不出来 / JSON 不合法 / 缺少必需条目 */
  | 'archiveUnreadable'
  /** 同一路径出现两次：解压会互相覆盖 */
  | 'archiveEntryDuplicated'
  /** 路径越界（`..` / 绝对路径 / 反斜杠 / 盘符 / 控制字符）—— 即 Zip Slip */
  | 'archivePathUnsafe'
  /** 条目数超限 */
  | 'archiveTooManyEntries'
  /** 单条目体积超限（先拒绝，不先读进内存） */
  | 'archiveEntryTooLarge'
  /** 总体积超限 */
  | 'archiveTooLarge'
  /** 会话数超限 */
  | 'archiveTooManySessions'
  /** 会话 / 消息树结构不合法（父指针悬空、id 重复、角色非法） */
  | 'archiveSessionInvalid'
  /** 附件声明的原件路径与附件 id 不对应 */
  | 'archiveAttachmentReferenceInvalid'
  /** 目标库已有同 id 但内容不同的原件：绝不静默覆盖 */
  | 'historyAttachmentConflict'
  /** 原件字节与期望摘要不符 */
  | 'historyOriginalHashMismatch'
  /** 没有拿到保护点（快照守卫）授权就想写库 —— 失败关闭 */
  | 'historyImportUnprotected'
  /** 计划与归档/原件不一致（计划被改过，或原件在计划之后变了） */
  | 'historyImportPlanInvalid'
  /** 事务提交失败（已回滚） */
  | 'historyTransactionFailed'

export type HistoryErrorDetail = Readonly<Record<string, string | number>>

export class HistoryError extends Error {
  readonly code: HistoryErrorCode
  readonly detail: HistoryErrorDetail | undefined

  constructor(code: HistoryErrorCode, detail?: HistoryErrorDetail) {
    super(code)
    this.name = 'HistoryError'
    this.code = code
    this.detail = detail === undefined ? undefined : Object.freeze({ ...detail })
  }
}

/** 与附件侧同因：函数声明才会参与控制流收窄（见 attachments/errors.ts）。 */
export function historyFail(code: HistoryErrorCode, detail?: HistoryErrorDetail): never {
  throw new HistoryError(code, detail)
}

export const isHistoryError = (error: unknown): error is HistoryError =>
  typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'HistoryError'
