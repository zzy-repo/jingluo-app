/**
 * F08 contextBuilder：发送前把「附件正文」变成一份**确定的注入计划**（W13-04 子项 A）。
 *
 * 三十秒版本：给定「本次会话的附件列表 + 每份已解析正文 + token 预算」，产出一份计划：
 * 哪些进上下文、每个截到多少、哪些没进去以及**为什么**。
 *
 * 三条硬要求，以及不做会怎样：
 *   1. **取舍必须可见**。预算不够时静默丢弃是最坏形态：用户看着自己刚上传的 30 页 PDF 提问，
 *      模型却一个字都没看到，回答看起来「就是胡说」——没有任何地方能看出是被丢掉了。
 *      所以每一个没进去的附件都进 `dropped[]` 并带机器码原因，被截断的都进 `injected[]`
 *      且带 `omittedChars`，`notices[]` 汇总成一条能给用户看的话。
 *   2. **同一份内容不重复注入**。历史消息里的附件会随着上下文一起重放；同一份原件在
 *      多轮里被重复塞全文，等于用同一段文字把预算吃掉两遍（预算被吃光后别的附件就进不去了）。
 *      去重按**内容**（`sha256`）优先、退回 `attachmentId`（id 本身就是 `att:<sha256>`）。
 *   3. **解析中的附件不注入，但必须露头**。没解析完就当不存在，会让「刚上传就发送」变成一个
 *      静默失败；计划里把它放进 `pending[]`，界面才有机会说「还有 1 个附件正在解析」。
 *
 * 本文件是**纯函数**：不读存储、不看时钟、不摸随机数。同样入参永远得到同一份计划
 * （可断言、可存档、可重放），IO 全部由调用方在调用前后自己做。
 */

/**
 * 附件在注入视角下的状态（与 `parse.ts` 的解析结果对齐，但**不复用**它：
 * 这个联合描述的是「上下文能不能用」，不是「解析走到了哪一步」）。
 *  · `parsed`          —— 有正文，可以注入（`text` 为空串也是合法结果：空文件）；
 *  · `parsing`         —— 解析中，本轮不注入，标 pending；
 *  · `missing-original`—— 原件缺失（E10 的合法状态），不注入且**不可恢复**，标为丢弃；
 *  · `failed`          —— 解析失败（加密 / 损坏 / 超限 / 无能力），同上。
 */
export type ContextAttachmentStatus = 'parsed' | 'parsing' | 'missing-original' | 'failed'

export type ContextAttachment = {
  readonly attachmentId: string
  /** 给人看的文件名（进提示文案；允许为空，空时用兜底文案） */
  readonly name: string
  readonly status: ContextAttachmentStatus
  /** 已解析正文；`status === 'parsed'` 时使用（缺省按空串处理 —— 空文件是合法输入） */
  readonly text?: string
  /** 内容摘要。给了就按它去重（同一份原件换个名字也算同一份） */
  readonly sha256?: string
  /**
   * 本会话更早的轮次里已经注入过全文。
   * 由调用方判定（它才知道历史里有什么），这里只负责「不再重复注入」并把它记进计划。
   */
  readonly alreadyInjected?: boolean
}

export type ContextBudget = {
  /** 本次可用 token 预算（>= 0；负数按 0 处理，不抛错 —— 预算由上游算，拒收只会变成崩溃） */
  readonly availableTokens: number
  /** 单个附件最多占多少 token；缺省不设单份上限（只受总预算约束） */
  readonly perAttachmentMaxTokens?: number
  /** 是否允许把一份附件截断后注入（默认允许）；false 时放不下的整份丢弃 */
  readonly allowTruncation?: boolean
}

/** 没进上下文的原因（机器码；文案由界面映射，见 `notices[].label` 的兜底话术）。 */
export type ContextDropReason =
  /** 同一份内容在本次列表里出现了多次（只注入第一份） */
  | 'duplicate'
  /** 更早的轮次已经注入过全文（按引用去重） */
  | 'already-injected'
  /** 原件缺失 / 解析失败：正文拿不到（不可恢复，界面应显示为不可用） */
  | 'unavailable'
  /** 正文是空的（空文件 / 解析出 0 字符）：注入没有意义，但也不能假装它不存在 */
  | 'empty-text'
  /** 预算用尽 */
  | 'budget-exhausted'

export type ContextDropReasonCode = 'duplicate' | 'already-injected' | 'unavailable' | 'empty-text' | 'budget-exhausted'

/** 进入上下文的一条：`kind` 区分「全文」与「截断后」——截断是**可见**状态，不是普通成功。 */
export type ContextInjectedItem = {
  readonly attachmentId: string
  readonly name: string
  readonly kind: 'full' | 'truncated'
  /** 真正要拼进上下文的文本（截断时已追加省略标记） */
  readonly text: string
  /** 这条实际占用的 token（估算） */
  readonly tokens: number
  /** 原文一共多少 token（截断时 = 注入 + 丢弃） */
  readonly fullTokens: number
  /** 被截掉的字符数（`kind === 'full'` 时恒为 0） */
  readonly omittedChars: number
  /** 被截掉的 token 数（`kind === 'full'` 时恒为 0） */
  readonly omittedTokens: number
}

export type ContextPendingItem = {
  readonly attachmentId: string
  readonly name: string
}

export type ContextDroppedItem = {
  readonly attachmentId: string
  readonly name: string
  readonly reason: ContextDropReason
  /** 补充说明（预算类会写「需要 N token，剩余 M」这样的可核对数字） */
  readonly detail: string
  /** 这份附件本来要多少 token（拿不到正文时为 0） */
  readonly tokens: number
}

/**
 * 给用户看的一句话（兜底文案，**不是** i18n 键）。
 * 为什么在这里就给出中文兜底：本模块不许改 `src/i18n/**`，但「静默丢弃」是必须防的事故，
 * 所以兜底话术先落地；界面应按 `code` 换成自己的 i18n 文案（README 里写清了映射关系）。
 */
export type ContextNotice = {
  readonly code: 'truncated' | 'budget-exhausted' | 'parsing' | 'unavailable' | 'duplicate'
  readonly attachmentIds: readonly string[]
  readonly label: string
}

export type ContextInjectionPlan = {
  readonly injected: readonly ContextInjectedItem[]
  readonly pending: readonly ContextPendingItem[]
  readonly dropped: readonly ContextDroppedItem[]
  readonly notices: readonly ContextNotice[]
  /** 实际占用的 token 合计 */
  readonly usedTokens: number
  readonly budgetTokens: number
  /** 有任意一条被截断（界面据此提示「部分内容已省略」） */
  readonly truncated: boolean
}

const FALLBACK_NAME = '未命名附件'

const displayNameOf = (attachment: ContextAttachment): string =>
  attachment.name === '' ? FALLBACK_NAME : attachment.name

/**
 * token 估算（**确定性近似**，不依赖任何 tokenizer 库）。
 *
 * 口径：CJK / 全角区（U+2E80 及以上，含假名、全角标点、CJK 扩展）按 1 字符 ≈ 1 token；
 * 其余按 1 token ≈ 4 字符。这个近似对「预算够不够」的判断足够，而且**稳定**：
 * 同样的文本在任何机器上算出同一个数，计划才能被逐字节断言（换成真 tokenizer 后，
 * 只需替换这一个函数，计划结构不变）。
 */
export const estimateTokens = (text: string): number => {
  let cjk = 0
  let other = 0
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0
    if (codePoint >= 0x2e80) {
      cjk += 1
    } else {
      other += 1
    }
  }
  return Math.ceil(cjk + other / 4)
}

/** 省略标记：截断必须**看得见**（正文里凭空少一半比多一行标记危险得多）。 */
export const TRUNCATION_MARKER = '…（后文已省略）'

/**
 * 按 token 预算截断正文，返回前缀 + 省略标记。
 *
 * 按**码点**切，绝不按 UTF-16 索引切：后者会把代理对（emoji / 部分古文字）劈成两半，
 * 拼进上下文后是一个孤立代理，模型看到的是乱码。
 */
export const truncateToTokens = (
  text: string,
  maxTokens: number
): { readonly text: string; readonly tokens: number; readonly omittedChars: number } => {
  const safeMax = Math.max(0, Math.floor(maxTokens))
  if (estimateTokens(text) <= safeMax) {
    return { text, tokens: estimateTokens(text), omittedChars: 0 }
  }
  let cost = 0
  let usedChars = 0
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0
    const next = cost + (codePoint >= 0x2e80 ? 1 : 0.25)
    if (Math.ceil(next) > safeMax) {
      break
    }
    cost = next
    usedChars += char.length
  }
  const head = text.slice(0, usedChars)
  // 一个 token 都放不下：返回空正文 + 标记，由调用方按 `kind === 'truncated'` 提示（不冒充全文）
  return { text: head + TRUNCATION_MARKER, tokens: safeMax, omittedChars: text.length - usedChars }
}

/** 去重键：内容摘要优先（同一份原件换名字仍是同一份），退回附件 id。 */
const dedupeKeyOf = (attachment: ContextAttachment): string =>
  attachment.sha256 === undefined || attachment.sha256 === '' ? attachment.attachmentId : attachment.sha256

/**
 * 生成注入计划。**纯函数**：输入相同 → 输出逐字节相同（无时钟、无随机、无 IO）。
 *
 * 顺序即优先级：按入参顺序分配预算（用户在草稿里看到的顺序，就是它被优先保留的顺序）。
 */
export const buildContextPlan = (
  input: {
    readonly attachments: readonly ContextAttachment[]
    readonly budget: ContextBudget
  }
): ContextInjectionPlan => {
  const budgetTokens = Math.max(0, Math.floor(input.budget.availableTokens))
  const perAttachmentMax =
    input.budget.perAttachmentMaxTokens === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(0, Math.floor(input.budget.perAttachmentMaxTokens))
  const allowTruncation = input.budget.allowTruncation !== false

  const injected: ContextInjectedItem[] = []
  const pending: ContextPendingItem[] = []
  const dropped: ContextDroppedItem[] = []
  const notices: ContextNotice[] = []
  const seen = new Map<string, string>() // 去重键 → 首次出现的 attachmentId
  const duplicateIds: string[] = []
  const alreadyIds: string[] = []
  const budgetIds: string[] = []
  const unavailableIds: string[] = []
  const truncatedIds: string[] = []

  let usedTokens = 0

  for (const attachment of input.attachments) {
    const name = displayNameOf(attachment)

    // 1) 同内容去重：先于状态判断 —— 同一份原件重复出现时，第二份连「解析中」都不该再提示一次
    const key = dedupeKeyOf(attachment)
    const firstId = seen.get(key)
    if (firstId !== undefined) {
      dropped.push({
        attachmentId: attachment.attachmentId,
        name,
        reason: 'duplicate',
        detail: `与 ${firstId} 是同一份内容（${key}），本轮只注入一次`,
        tokens: 0,
      })
      duplicateIds.push(attachment.attachmentId)
      continue
    }
    seen.set(key, attachment.attachmentId)

    // 2) 更早轮次已注入全文：按引用去重
    if (attachment.alreadyInjected === true) {
      dropped.push({
        attachmentId: attachment.attachmentId,
        name,
        reason: 'already-injected',
        detail: '本会话更早的轮次已注入过全文，本轮不重复注入',
        tokens: 0,
      })
      alreadyIds.push(attachment.attachmentId)
      continue
    }

    // 3) 解析中：不参与，但必须露头
    if (attachment.status === 'parsing') {
      pending.push({ attachmentId: attachment.attachmentId, name })
      continue
    }

    // 4) 拿不到正文（缺原件 / 解析失败）：不可恢复，标为不可用
    if (attachment.status === 'missing-original' || attachment.status === 'failed') {
      dropped.push({
        attachmentId: attachment.attachmentId,
        name,
        reason: 'unavailable',
        detail:
          attachment.status === 'missing-original'
            ? '原件缺失，正文不可用'
            : '解析失败（加密 / 损坏 / 超限 / 当前构建不支持），正文不可用',
        tokens: 0,
      })
      unavailableIds.push(attachment.attachmentId)
      continue
    }

    // 5) 解析完成但正文为空（含纯空白）：注入没有意义，但也不能假装它不存在
    const text = attachment.text ?? ''
    if (text.trim() === '') {
      dropped.push({
        attachmentId: attachment.attachmentId,
        name,
        reason: 'empty-text',
        detail: '正文为空（0 字符），没有可注入的内容',
        tokens: 0,
      })
      continue
    }

    // 6) 预算分配：单份上限 + 剩余总预算取小
    const fullTokens = estimateTokens(text)
    const remaining = budgetTokens - usedTokens
    const allowance = Math.min(remaining, perAttachmentMax)

    if (fullTokens <= allowance) {
      injected.push({
        attachmentId: attachment.attachmentId,
        name,
        kind: 'full',
        text,
        tokens: fullTokens,
        fullTokens,
        omittedChars: 0,
        omittedTokens: 0,
      })
      usedTokens += fullTokens
      continue
    }

    if (allowTruncation && allowance > 0) {
      const cut = truncateToTokens(text, allowance)
      const tokens = Math.min(allowance, cut.tokens)
      injected.push({
        attachmentId: attachment.attachmentId,
        name,
        kind: 'truncated',
        text: cut.text,
        tokens,
        fullTokens,
        omittedChars: cut.omittedChars,
        omittedTokens: Math.max(0, fullTokens - tokens),
      })
      usedTokens += tokens
      truncatedIds.push(attachment.attachmentId)
      continue
    }

    dropped.push({
      attachmentId: attachment.attachmentId,
      name,
      reason: 'budget-exhausted',
      detail: `需要 ${fullTokens} token，本次只剩余 ${Math.max(0, remaining)} token`,
      tokens: fullTokens,
    })
    budgetIds.push(attachment.attachmentId)
  }

  if (truncatedIds.length > 0) {
    notices.push({
      code: 'truncated',
      attachmentIds: truncatedIds,
      label: `有 ${truncatedIds.length} 个附件超出预算，只注入了前一部分内容（正文中已标注省略）`,
    })
  }
  if (budgetIds.length > 0) {
    notices.push({
      code: 'budget-exhausted',
      attachmentIds: budgetIds,
      label: `有 ${budgetIds.length} 个附件因预算不足未注入，模型本轮看不到它们的内容`,
    })
  }
  if (pending.length > 0) {
    notices.push({
      code: 'parsing',
      attachmentIds: pending.map((item) => item.attachmentId),
      label: `有 ${pending.length} 个附件正在解析，本轮未注入`,
    })
  }
  if (unavailableIds.length > 0) {
    notices.push({
      code: 'unavailable',
      attachmentIds: unavailableIds,
      label: `有 ${unavailableIds.length} 个附件正文不可用（原件缺失或解析失败），本轮未注入`,
    })
  }
  if (duplicateIds.length > 0 || alreadyIds.length > 0) {
    notices.push({
      code: 'duplicate',
      attachmentIds: [...duplicateIds, ...alreadyIds],
      label: `有 ${duplicateIds.length + alreadyIds.length} 个附件已注入过，本轮按引用去重跳过`,
    })
  }

  return {
    injected,
    pending,
    dropped,
    notices,
    usedTokens,
    budgetTokens,
    truncated: truncatedIds.length > 0,
  }
}

/**
 * 把计划拼成一段可注入的上下文文本（`label` 行 + 正文）。
 *
 * 为什么每份附件都带文件名：模型需要知道「这段文字来自哪份文件」，否则多份文档混在一起时
 * 它无法回答「第二份的第 3 节写了什么」。
 */
export const renderContextText = (plan: ContextInjectionPlan): string =>
  plan.injected
    .map((item) => {
      if (item.kind !== 'truncated') {
        return `【附件：${item.name}】\n${item.text}`
      }
      const shownChars = item.text.endsWith(TRUNCATION_MARKER)
        ? item.text.length - TRUNCATION_MARKER.length
        : item.text.length
      const totalChars = shownChars + item.omittedChars
      return `【附件：${item.name}，已截断 ${item.omittedChars} 字符】\n${item.text}\n[文档因长度限制已截断，仅展示前 ${shownChars} 字 / 共 ${totalChars} 字]`
    })
    .join('\n\n')
