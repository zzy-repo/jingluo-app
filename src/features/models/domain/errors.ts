/**
 * F04 的错误码：每一条都是「明确拒绝」的理由。
 *
 * 为什么用错误码而不是只抛 message：调用方（设置页 / 对话编排）要按情况决定文案与下一步
 * （提示重填 Key / 换模型 / 换来源），匹配 message 字符串会在下次改文案时静默失效。
 * 这些码全部是 fail-closed 的产物：宁可报错，也不发明一个「看起来能用」的来源或空 Key。
 */
export type ModelsErrorCode =
  /** 目录里没有这个来源（拼写错误 / 老配置残留 / 渠道已下线） */
  | 'source-unknown'
  /** 该来源自己的安全槽是空的：不回落到别的槽，也不发明空 Key（凭证串槽 = 拿 A 的 Key 打 B） */
  | 'credential-missing'
  /** 给这个来源设置了它不接受的自填字段（内置地址/模型的渠道） */
  | 'field-not-allowed'
  /** 该来源要求用户填的字段既没有值也没有内置缺省 */
  | 'field-required'

export class ModelsError extends Error {
  readonly code: ModelsErrorCode

  constructor(code: ModelsErrorCode, message: string) {
    super(message)
    this.name = 'ModelsError'
    this.code = code
  }
}
