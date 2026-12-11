/**
 * F10 settings —— 一条设置的三种状态，**必须一直分得开**。
 *
 * 为什么不是「一个值 + 一个 optional 标记」：把「用户没动过（取缺省）」和「用户显式存成
 * 与缺省相同的值」压成同一个值之后，有两件事会立刻出错：
 * 1. 「恢复默认」变得没有意义 —— 没动过的键也会被回写一遍，键的集合越用越大；
 * 2. 产品配置要求区分「功能被显式关掉」与「跟随缺省」，压缩后这个区别就没了。
 *
 * `corrupt` 是第三种状态而不是降级成缺省：存储里有值但解不出来时，静默给缺省等于**悄悄改用户设置**，
 * 用户下次打开会以为自己的设置丢了。宁可把问题暴露给上层去提示 / 修复。
 */
export type SettingKey = string

/** 这条事实归谁：不是 `settings` 的键，本模块拒绝写入（F10 契约：模型交 F04，账户交 F05） */
export type SettingOwner = 'settings' | 'models' | 'accounts'

export type SettingState<T> =
  | { readonly status: 'explicit'; readonly value: T }
  | { readonly status: 'default'; readonly value: T }
  | { readonly status: 'corrupt'; readonly raw: string }

export type SettingCodec<T> = {
  readonly encode: (value: T) => string
  readonly decode: (raw: string) => { readonly ok: true; readonly value: T } | { readonly ok: false }
}

export type SettingSpec<T> = {
  readonly key: SettingKey
  readonly defaultValue: T
  readonly codec: SettingCodec<T>
  readonly owner: SettingOwner
}

export type SettingsErrorCode =
  /** 试图用 settings 写别的模块拥有的键（模型设置 / 账户）——写下去就会有两份真值 */
  | 'not-owned'
  /** 存储里的值解不出来：拒绝拿缺省顶替，由上层决定提示与修复方式 */
  | 'corrupt-value'

export class SettingsError extends Error {
  readonly code: SettingsErrorCode

  constructor(code: SettingsErrorCode, message: string) {
    super(message)
    this.name = 'SettingsError'
    this.code = code
  }
}

/** JSON 编解码：设置里本来就同时有布尔 / 数字 / 字符串 / 对象，逐个写编解码只会多出几份重复代码 */
export const jsonCodec = <T>(): SettingCodec<T> => ({
  encode: (value) => JSON.stringify(value),
  decode: (raw) => {
    try {
      // JSON.parse 的返回值是不可信的 unknown；这里按调用方声明的 T 收下，
      // 字段级校验属于各 spec 的 decode（需要更严时自己实现，不要改这里）。
      return { ok: true, value: JSON.parse(raw) as T }
    } catch {
      return { ok: false }
    }
  },
})
