/**
 * F08 providerCapabilityGate：发送前的「渠道能力闸门」+ 历史附件缺失时的降级视图（W13-04 子项 B）。
 *
 * 两条上游口径决定了这个文件的形状：
 *
 * 1. **#813 / #978 —— 官方渠道不提供文档附件能力。**
 *    不是「发送时才报错」，而是**界面上按钮结构上就不出现**；闸门这一侧负责两件事：
 *      · 出 `blocked[]`（机器码 + 涉及哪几个附件），让调用方不必自己猜「为什么不能发」；
 *      · 出 `recovery: 'remove'` 与 `removableIds`。这一条是重点：草稿里的历史附件（比如
 *        上一次用第三方渠道时留下的 PDF）在切到官方渠道后**必须有一条出路** ——
 *        只拦住发送、不给移除动作，用户就卡在「发不出去也删不掉」的死角里。
 *
 * 2. **#955 —— 历史附件读不出来，不得拖死整条消息。**
 *    原件缺失 / 解析失败是合法状态（E10 / `resolve.ts` 的 `missing` 分支），
 *    它不能让整条消息渲染失败，也不该拦住发送：正文照常显示，附件位置显示
 *    「<文件名>（附件不可用）」。所以这类问题进 `degraded[]`（**仅降级**），
 *    永远不进 `blocked[]` —— 一条 6 个月前的消息不该因为一张图丢了就再也打不开。
 *
 * 纯函数、零 IO：渠道能力是配置事实，草稿是入参，没有时钟也没有存储。
 */

/**
 * 渠道能力类别（**不是** `services/api/providers.ts` 的 `ProviderKind`：
 * 那里是「哪家 API」，这里是「这个渠道的附件能力属于哪一档」）。
 *  · `official`    —— 官方渠道：图片可以，**文档不行**（#813 / #978）；
 *  · `third-party` —— 第三方 / 自建中转：文档与图片都可以；
 *  · `internal`    —— 内部构建（自建网关）：文档走版面解析上传，可以；
 *  · `unknown`     —— 认不出来：**失败关闭**（按「文档不行」处理），不能靠乐观默认把文档发出去。
 */
export type ChannelKind = 'official' | 'third-party' | 'internal' | 'unknown'

/** 草稿里的附件类别。只有 `document` 受渠道能力限制；图片各渠道都支持。 */
export type DraftAttachmentKind = 'document' | 'image'

export type DraftAttachment = {
  readonly attachmentId: string
  readonly name: string
  readonly kind: DraftAttachmentKind
  /**
   * 本地是否还能读到原件 / 解析结果。
   * `false` 只影响展示降级（#955），**不**影响闸门放行 —— 见文件头的第 2 条。
   * 缺省视为可读（保存草稿时不必为每个附件都补这个字段）。
   */
  readonly readable?: boolean
}

/** 闸门给的机器码原因。界面按 code 出文案（label 是兜底中文，不改 i18n 也能显示）。 */
export type GateReasonCode =
  /** #813 / #978：官方渠道不提供文档附件能力 */
  | 'official-no-document-attachment'
  /** 渠道认不出来：失败关闭，按「不支持文档」处理 */
  | 'unknown-channel-no-document-attachment'
  /** #955：附件读不出来（仅降级，不拦截） */
  | 'attachment-unavailable'

export type GateReason = {
  readonly code: GateReasonCode
  /** 兜底文案（永不为空）；界面应优先用 code 映射自己的 i18n 文案 */
  readonly label: string
  /** 涉及哪几个附件（稳定顺序 = 入参顺序）；`blocked` 的即「可以移除的那些」 */
  readonly attachmentIds: readonly string[]
}

export type GateInput = {
  /**
   * 渠道标识。既接受 `services/api/providers.ts` 的原始 `ProviderKind`
   * （`'deepseek' | 'anthropic' | 'openai' | 'ours'`），也接受本模块的 `ChannelKind`
   * （测试与装配层可以不经过 providers 直接给能力档位）。
   */
  readonly providerKind: string
  readonly drafts: readonly DraftAttachment[]
}

export type GateResult = {
  /** 能不能发（`blocked` 非空即 false） */
  readonly allowed: boolean
  /** 拦截原因（非空即不能发） */
  readonly blocked: readonly GateReason[]
  /**
   * 出路。`'remove'` = 有可移除的附件，界面必须给出「移除这些附件并发送」的动作；
   * `'none'` = 没有拦截，无需任何恢复动作。
   * 只要 `blocked` 非空就一定是 `'remove'` —— 本模块**不产生**「拦住了但无出路」的结果。
   */
  readonly recovery: 'remove' | 'none'
  /** 可以直接移除的附件 id（`recovery === 'remove'` 时非空，与 `blocked[].attachmentIds` 并集一致） */
  readonly removableIds: readonly string[]
  /** 仅降级、不拦截的原因（#955）：这些附件照常发送，展示时标「不可用」 */
  readonly degraded: readonly GateReason[]
}

const NAME_FALLBACK = '未命名附件'

const nameOf = (attachment: DraftAttachment): string =>
  attachment.name === '' ? NAME_FALLBACK : attachment.name

/**
 * 渠道标识 → 能力档位。
 *
 * 认不出来的一律 `unknown`（失败关闭）：把未知渠道默认成「支持文档」意味着某天新增一个
 * 渠道时，用户的 PDF 会被发到一个对它无能为力的后端，然后「上传成功但模型没看到」。
 */
export const channelKindOf = (providerKind: string): ChannelKind => {
  switch (providerKind.trim().toLowerCase()) {
    case 'deepseek':
    case 'official':
      return 'official'
    case 'anthropic':
    case 'openai':
    case 'third-party':
      return 'third-party'
    case 'ours':
    case 'internal':
      return 'internal'
    default:
      return 'unknown'
  }
}

/** 该档位是否支持文档附件。**能力表只有这一处**，闸门与界面共用同一个判断。 */
export const supportsDocumentAttachments = (kind: ChannelKind): boolean =>
  kind === 'third-party' || kind === 'internal'

const describeBlock = (kind: ChannelKind, names: readonly string[]): string =>
  kind === 'official'
    ? `当前官方渠道不支持文档附件（${names.join('、')}），需先移除这些附件再发送`
    : `无法确认当前渠道是否支持文档附件（${names.join('、')}），按保守口径拦下；请移除后发送或在设置里确认渠道`

/**
 * 发送前的闸门。
 *
 * 判定顺序（先能力、后可用性）：**能力不支持 → 拦截（可移除）**；能力支持但附件读不出来 →
 * 只降级。这两件事混在一起判会导致「一张旧图丢了 → 整条消息发不出去」（#955 的原始事故形态）。
 */
export const gateAttachmentSend = (input: GateInput): GateResult => {
  const kind = channelKindOf(input.providerKind)
  const documents = input.drafts.filter((draft) => draft.kind === 'document')
  const blocked: GateReason[] = []

  if (documents.length > 0 && !supportsDocumentAttachments(kind)) {
    blocked.push({
      code: kind === 'official' ? 'official-no-document-attachment' : 'unknown-channel-no-document-attachment',
      label: describeBlock(
        kind,
        documents.map((draft) => nameOf(draft))
      ),
      attachmentIds: documents.map((draft) => draft.attachmentId),
    })
  }

  // #955：读不出来的附件只降级 —— 不并入 blocked（那会把一条老消息彻底冻住）
  const unreadable = input.drafts.filter((draft) => draft.readable === false)
  const degraded: GateReason[] =
    unreadable.length === 0
      ? []
      : [
          {
            code: 'attachment-unavailable',
            label: `有 ${unreadable.length} 个附件读不出来，将以「附件不可用」显示，正文照常发送`,
            attachmentIds: unreadable.map((draft) => draft.attachmentId),
          },
        ]

  const removableIds = blocked.flatMap((reason) => [...reason.attachmentIds])

  return {
    allowed: blocked.length === 0,
    blocked,
    // 拦截必有出路：blocked 里的附件都是「文档」，移除它们就等于恢复可发送
    recovery: blocked.length === 0 ? 'none' : 'remove',
    removableIds,
    degraded,
  }
}

/**
 * 移除指定附件后**剩下**的草稿列表（供「移除并发送」按钮直接使用）。
 *
 * 为什么放在这里而不是让界面自己 filter：`recovery` 的语义是「有出路」，出路必须有一个
 * 确定的、可测试的实现；只给 id 不给动作，界面很容易「点了没反应」。
 */
export const removeBlockedAttachments = (
  drafts: readonly DraftAttachment[],
  gate: GateResult
): readonly DraftAttachment[] => {
  const drop = new Set(gate.removableIds)
  return drafts.filter((draft) => !drop.has(draft.attachmentId))
}

/** 渲染用附件项：`available` 正常显示，`unavailable` 显示「<文件名>（附件不可用）」。 */
export type DegradedAttachmentItem = {
  readonly attachmentId: string
  readonly name: string
  readonly state: 'available' | 'unavailable'
  /** 直接可显示的文案（`unavailable` 时带不可用说明；永不为空） */
  readonly label: string
}

export type DegradedMessageView = {
  /** 正文**原样**返回（#955：附件读不出来不得拖死整条消息） */
  readonly text: string
  readonly attachments: readonly DegradedAttachmentItem[]
  readonly unavailableIds: readonly string[]
  /** 是否有任何一个附件被降级（界面据此决定要不要显示提示条） */
  readonly degraded: boolean
}

/**
 * 历史消息的降级视图（#955）。
 *
 * `availableIds` 由调用方给出（它才知道哪些原件还在 / 哪些解析成功了）；不在其中的附件
 * 一律标 `unavailable`。**不抛错、不吞正文**：附件坏掉只影响它自己那一行。
 */
export const degradeUnavailable = (input: {
  readonly attachments: readonly {
    readonly attachmentId: string
    readonly name: string
    readonly readable?: boolean
  }[]
  readonly availableIds: readonly string[]
  /** 消息正文；缺省空串 */
  readonly text?: string
}): DegradedMessageView => {
  const available = new Set(input.availableIds)
  const unavailableIds: string[] = []
  const attachments = input.attachments.map((attachment): DegradedAttachmentItem => {
    const name = attachment.name === '' ? NAME_FALLBACK : attachment.name
    const state: DegradedAttachmentItem['state'] =
      attachment.readable === false || !available.has(attachment.attachmentId) ? 'unavailable' : 'available'
    if (state === 'unavailable') {
      unavailableIds.push(attachment.attachmentId)
    }
    return { attachmentId: attachment.attachmentId, name, state, label: state === 'unavailable' ? `${name}（附件不可用）` : name }
  })
  return {
    text: input.text ?? '',
    attachments,
    unavailableIds,
    degraded: unavailableIds.length > 0,
  }
}
