/**
 * F04 models —— 来源事实的「形状」，**只描述、不持有**。
 *
 * 为什么这里没有任何渠道常量：D06 要求端点 / 身份 / 上限 / 能力矩阵各有唯一来源。
 * 现状的真源是 `src/services/api/providers.ts` 的 ProviderSpec（渠道、协议、鉴权、能力位）
 * 与 `config/`（端点、身份、兼容基线）。本模块只负责「读这些事实 + 选择策略」。
 *
 * 一旦在这里再写一份 `caps` 表，就会出现 #297 那类事故：能力位在两处各写一遍，
 * 界面上的开关和请求体里的字段各自为政。同理，能力位的**键名**也不在本模块枚举 ——
 * 有哪几个能力位，由提供事实的一方决定，本模块只按名字读。
 */

/** 来源 id（渠道 id）。取值由目录决定，本模块不认识任何具体值 */
export type SourceId = string

/** 一份来源事实。字段语义全部由提供事实的一方定义，本模块不解释、不改写 */
export type SourceFacts = {
  readonly sourceId: SourceId
  /** 线上协议标识（anthropic / openai / …）：本模块只回传，不做分支判断 */
  readonly protocol: string
  /** 鉴权方式标识（x-api-key / bearer / …）：本模块只回传 */
  readonly auth: string
  /**
   * 用户必须自己填的字段名（baseUrl / apiKey / model / …）。
   * 不在列表里的字段只从 defaults 取：给不在列表里的字段赋值会被拒绝（见 select.ts）。
   */
  readonly userFields: readonly string[]
  /** 内置缺省值：内置地址/模型的渠道只靠它，用户存过的值不参与 */
  readonly defaults: { readonly baseUrl?: string; readonly model?: string }
  /** 能力矩阵：键名与取值都由提供事实的一方决定，本模块原样回传 */
  readonly capabilities: Readonly<Record<string, boolean>>
  /** 地址与模型被内置值钉死：用户给值一律拒绝，避免「界面上没有却写进去了」 */
  readonly locked: boolean
}

/**
 * 「当前用哪个来源的哪个模型」——这份事实**只属于 models**。
 * settings 不得再存一份（F10 契约：模型设置交 F04），否则切来源时会出现两个当前值。
 */
export type ModelSelection = {
  readonly sourceId: SourceId
  readonly baseUrl: string
  readonly model: string
  /** true = 用户在可自填来源里选的值；false = 取内置缺省 */
  readonly explicitModel: boolean
}
