/**
 * F08 附件的失败口径：**每一种拒绝都有独立机器码**，调用方据此给出文案 / 重试 / 降级，
 * 不允许把「原件缺失」「体积超限」「摘要不符」折叠成同一个泛化错误 —— 折叠之后界面只能
 * 说一句「上传失败」，用户点不出原因（这正是 E10「不静默丢失、现有文本可读」要防的形态）。
 *
 * 纪律：本模块的失败一律**失败关闭**（抛出），不做「尽力而为」的部分写入。
 */

export type AttachmentErrorCode =
  /** 原件 0 字节：不是「空文本」，是坏数据，收下来会把界面变成空附件 */
  | 'attachmentEmpty'
  /** 名称为空：缺原件时界面只剩名称可显示，名称为空等于无法降级展示 */
  | 'attachmentNameMissing'
  /** 单份原件超过上限：整份拒绝，不截断（截断后的摘要与原件不一致，导入会二次拒绝） */
  | 'attachmentTooLarge'
  /** 同一摘要（同一 id）已存在但字节数不同：摘要不可信，拒绝而不是覆盖 */
  | 'attachmentHashCollision'
  /** 引用了一个既没有元数据也没有原件的附件 id：无法降级展示，只能报错 */
  | 'attachmentUnresolvable'
  /** 原件字节与登记的 sha256 不符：按损坏处理，绝不把坏字节当正文解析 */
  | 'attachmentCorrupt'
  /** 解析 / 上传需要原件，但原件已缺失（合法状态，必须显式告知） */
  | 'attachmentOriginalMissing'
  /** 解析产出的文本超过上限：拒绝，不静默截断 */
  | 'attachmentParseTooLong'
  /** 上传请求失败（含被渠道拒绝）；是否可重试由调用方按 retryable 判断 */
  | 'attachmentUploadFailed'
  /** 引用坐标不合法（会话 / 消息 id 为空）：引用计数会记到错误的对象上 */
  | 'attachmentReferenceInvalid'

export type AttachmentErrorDetail = Readonly<Record<string, string | number>>

/** 与 HistoryError 同一形状，便于上层统一「按 code 分支、按 detail 展示」。 */
export class AttachmentError extends Error {
  readonly code: AttachmentErrorCode
  readonly detail: AttachmentErrorDetail | undefined

  constructor(code: AttachmentErrorCode, detail?: AttachmentErrorDetail) {
    super(code)
    this.name = 'AttachmentError'
    this.code = code
    this.detail = detail === undefined ? undefined : Object.freeze({ ...detail })
  }
}

/**
 * 抛错并返回 `never`。
 *
 * 写成**函数声明**而不是箭头常量是有原因的：只有带显式返回类型注解的函数声明
 * 才会参与 TypeScript 的控制流分析，`if (x === undefined) { attachmentFail(...) }`
 * 之后 `x` 才会被收窄。写成箭头常量时 TS 不会收窄，调用方只能补一堆非空断言
 * （而本仓库禁止 non-null assertion）。
 */
export function attachmentFail(code: AttachmentErrorCode, detail?: AttachmentErrorDetail): never {
  throw new AttachmentError(code, detail)
}

/** 判断「是不是本模块定义的失败」，避免上层用 instanceof 时的原型链意外（跨 realm 时不算）。 */
export const isAttachmentError = (error: unknown): error is AttachmentError =>
  typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AttachmentError'
