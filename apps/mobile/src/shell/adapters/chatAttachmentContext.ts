/**
 * 附件正文的「请求时注入」（提问落盘只存用户文字，附件正文不进消息内容）。
 *
 * 旧版口径（只读对照）：`UserMessage.content` 只有用户输入，附件靠 `files` 带，
 * 请求要用到正文时按附件 id 取（`src/services/chat/drafts.ts` 的 `serverId` / 本地原件）。
 * 移动端没有上传通道，改成：发送前把解析出的正文存进附件库（`attachment_texts`，
 * 经 `AttachmentPorts.saveParseProgress`，`done: true`），组装请求时按 `files[].id` 取回再拼进去。
 *
 * 注入格式不变（`【附件：名称】\n正文\n\n用户文字`），所以模型看到的与此前一致。
 *
 * 取不到正文（附件记录丢了 / 没解析完）不抛错：该附件跳过，只发文字，并经 `onMissing` 留一条 warn。
 */
import {
  buildContextPlan,
  renderContextText,
  type ContextAttachment,
  type ContextBudget,
  type ContextInjectionPlan,
} from '@jingluo/core/assets'
import { DEFAULT_PARSE_PROGRESS_VERSION } from '@jingluo/core/assets'
import type { AttachmentPorts } from '@jingluo/core/assets'
import { acquireInFlightAttachment } from '@jingluo/infrastructure/storage/sqlite/repository'
import { isOutboundImage } from './responsesOutbound.js'
import {
  attachmentCasCache,
  buildAttachmentCasPayload,
  compressGzipPayload,
  lookupUploadedAttachmentCas,
  registerUploadedAttachmentCas,
  type AttachmentCasCache,
} from './responsesImages.js'

export {
  acquireInFlightAttachment,
  attachmentCasCache,
  buildAttachmentCasPayload,
  compressGzipPayload,
  lookupUploadedAttachmentCas,
  registerUploadedAttachmentCas,
  type AttachmentCasCache,
}

/** 超过该长度的文档正文在命中会话内 CAS 缓存时以轻量 sha256 元数据复用，避免每轮重复注入整篇正文。 */
export const DEFAULT_CAS_DOCUMENT_MIN_CHARS = 4096

/** 默认单轮文档注入预算（token 估算口径，60k 约合 6 万中文字符，安全落在 120k 总窗口内）。 */
export const DEFAULT_ATTACHMENT_TOKEN_BUDGET = 60_000

/** 默认多轮累计文档附件预算（按「近优远汰」优先保障当前轮与最近历史轮次）。 */
export const DEFAULT_SESSION_ATTACHMENT_TOKEN_BUDGET = 72_000

/** 旧数据：正文已经被拼进 `content` 的提问，以此开头；不再注入第二遍。 */
export const LEGACY_ATTACHMENT_PREFIX = '【附件：'

/** 附件 id 的口径是 `att:<sha256>`；反推摘要只用于去重，反推不出来就空串。 */
const shaOfAttachmentId = (id: string): string => (id.startsWith('att:') ? id.slice(4) : '')

export type AttachmentTextReader = Pick<AttachmentPorts, 'readParseProgress'>

export type AttachmentTextWriter = Pick<AttachmentPorts, 'readMeta' | 'writeMeta' | 'saveParseProgress'>

export type PersistableAttachment = {
  readonly id: string
  readonly name: string
  readonly mimeType: string
  readonly size: number
  readonly sha256: string
  readonly text: string
  /**
   * 这段正文是哪个解析器版本产出的（`parse-progress@<版本>` 里的 `<版本>`）。
   * 缺省落 `DEFAULT_PARSE_PROGRESS_VERSION`：换解析器时把版本传进来，新旧正文各占一行，
   * 切回旧实现才读得到旧正文（拆分前这里恒写同一个常量，新解析器会原地覆盖旧正文）。
   */
  readonly parserVersion?: string
}

/**
 * 发送前把解析正文存进附件库。元数据行先查后写：`writeMeta` 是 `INSERT OR REPLACE`，
 * 对已被别的消息引用的行会撞外键（`message_attachments` RESTRICT），所以已存在就绝不再写。
 */
export const persistAttachmentTexts = async (
  port: AttachmentTextWriter,
  items: readonly PersistableAttachment[]
): Promise<void> => {
  for (const item of items) {
    if ((await port.readMeta(item.id)) === undefined) {
      await port.writeMeta({
        id: item.id,
        name: item.name,
        mimeType: item.mimeType,
        size: item.size,
        sha256: item.sha256,
      })
    }
    await port.saveParseProgress(
      {
        attachmentId: item.id,
        cursor: item.size,
        text: item.text,
        carryHex: '',
        done: true,
      },
      item.parserVersion ?? DEFAULT_PARSE_PROGRESS_VERSION
    )
  }
}

export type ComposeInput = {
  readonly content: string
  readonly files: readonly { readonly id: string; readonly name: string; readonly parserVersion?: string; readonly isImage?: boolean; readonly mimeType?: string }[] | null | undefined
  readonly reader: AttachmentTextReader | undefined
  readonly budget?: ContextBudget
  /** 某个附件取不到正文时回调（调用方负责打 warn；这里不抛） */
  readonly onMissing?: (detail: { readonly attachmentId: string; readonly name: string; readonly reason: string }) => void
  readonly accountScope?: string
  readonly reuseCas?: boolean
  readonly casCache?: AttachmentCasCache
  readonly casLargeMinChars?: number
  readonly onCasReused?: (detail: { readonly attachmentId: string; readonly name: string; readonly sha256: string }) => void
}

/** 构造可复用的文档片段二进制/Gzip 载荷：命中 CAS 时仅携带 sha256 元数据，否则对文本做可选 Gzip 压缩。 */
export const buildDocumentCasPayload = async (input: {
  readonly accountScope: string
  readonly sha256: string
  readonly name: string
  readonly text: string
  readonly mimeType?: string
  readonly gzip?: boolean
  readonly casCache?: AttachmentCasCache
}) => {
  const bytes = new TextEncoder().encode(input.text)
  return await buildAttachmentCasPayload({
    accountScope: input.accountScope,
    sha256: input.sha256,
    mimeType: input.mimeType ?? 'text/plain; charset=utf-8',
    size: bytes.byteLength,
    kind: 'document',
    bytes,
    ...(input.gzip === undefined ? {} : { gzip: input.gzip }),
    ...(input.casCache === undefined ? {} : { casCache: input.casCache }),
  })
}

export type AttachmentPlanComposition = {
  readonly composedText: string
  readonly contextText: string
  readonly plan: ContextInjectionPlan
  readonly usedTokens: number
  readonly totalParsedChars: number
  readonly fileDetails: readonly { readonly name: string; readonly chars: number }[]
}

const isUsableDocumentCasHit = (
  casHit: ReturnType<typeof lookupUploadedAttachmentCas>,
  casMinChars: number,
): casHit is NonNullable<ReturnType<typeof lookupUploadedAttachmentCas>> =>
  casHit !== undefined &&
  casHit.kind === 'document' &&
  casHit.size >= casMinChars &&
  typeof casHit.casRef === 'string' &&
  casHit.casRef.trim() !== ''

export const composeUserTextWithAttachmentPlan = async (
  input: ComposeInput,
): Promise<AttachmentPlanComposition> => {
  const files = input.files ?? []
  const emptyPlan: ContextInjectionPlan = {
    injected: [],
    pending: [],
    dropped: [],
    notices: [],
    usedTokens: 0,
    budgetTokens: Math.max(0, Math.floor(input.budget?.availableTokens ?? DEFAULT_ATTACHMENT_TOKEN_BUDGET)),
    truncated: false,
  }
  if (files.length === 0 || input.content.startsWith(LEGACY_ATTACHMENT_PREFIX)) {
    return { composedText: input.content, contextText: '', plan: emptyPlan, usedTokens: 0, totalParsedChars: 0, fileDetails: [] }
  }
  const casMinChars = input.casLargeMinChars ?? DEFAULT_CAS_DOCUMENT_MIN_CHARS
  const attachments: ContextAttachment[] = []
  const fileDetails: { readonly name: string; readonly chars: number }[] = []
  let totalParsedChars = 0
  for (const file of files) {
    if (isOutboundImage(file)) continue
    const sha256 = shaOfAttachmentId(file.id)
    if (input.reuseCas === true && input.accountScope !== undefined && input.accountScope.trim() !== '' && sha256 !== '') {
      const casHit = lookupUploadedAttachmentCas(input.accountScope, sha256, input.casCache)
      if (isUsableDocumentCasHit(casHit, casMinChars)) {
        input.onCasReused?.({ attachmentId: file.id, name: file.name, sha256: casHit.sha256 })
        const summaryText = `[CAS复用摘要 sha256:${casHit.sha256} size:${casHit.size}]`
        attachments.push({
          attachmentId: file.id,
          name: file.name,
          status: 'parsed',
          text: summaryText,
          sha256: casHit.sha256,
        })
        fileDetails.push({ name: file.name, chars: summaryText.length })
        totalParsedChars += summaryText.length
        continue
      }
    }
    let text: string | undefined
    let reason = 'no-reader'
    if (input.reader !== undefined) {
      try {
        // 按消息自己记的版本读**那一版**的正文行：
        //   · 有版本 → 精确读，绝不跨槽（同一附件 A/B 两个解析器版本各读各的，不串）；
        //   · 没版本（版本槽之前落的消息 / 归档往返丢了字段）→ 读默认槽，并显式认领历史槽，
        //     旧消息里已经跑完的正文仍然发得出去（兼容路径，不放宽成「任选一行」）。
        const parserVersion = file.parserVersion
        const progress = await input.reader.readParseProgress(
          file.id,
          parserVersion ?? DEFAULT_PARSE_PROGRESS_VERSION,
          parserVersion === undefined ? { claimLegacySlot: true } : {}
        )
        if (progress === undefined) {
          reason = 'record-missing'
        } else if (!progress.done) {
          reason = 'not-finished'
        } else if (progress.text.trim() === '') {
          reason = 'empty-text'
        } else {
          text = progress.text
        }
      } catch (error) {
        reason = `read-failed: ${error instanceof Error ? error.message : String(error)}`
      }
    }
    if (text === undefined) {
      input.onMissing?.({ attachmentId: file.id, name: file.name, reason })
      continue
    }
    attachments.push({
      attachmentId: file.id,
      name: file.name,
      status: 'parsed',
      text,
      sha256,
    })
    fileDetails.push({ name: file.name, chars: text.length })
    totalParsedChars += text.length
  }
  if (attachments.length === 0) {
    return { composedText: input.content, contextText: '', plan: emptyPlan, usedTokens: 0, totalParsedChars, fileDetails }
  }
  const plan = buildContextPlan({
    attachments,
    budget: input.budget ?? { availableTokens: DEFAULT_ATTACHMENT_TOKEN_BUDGET },
  })
  for (const dropped of plan.dropped) {
    if (dropped.reason === 'budget-exhausted' || dropped.reason === 'empty-text') {
      input.onMissing?.({ attachmentId: dropped.attachmentId, name: dropped.name, reason: dropped.reason })
    }
  }
  const contextText = renderContextText(plan)
  if (contextText === '') {
    return { composedText: input.content, contextText: '', plan, usedTokens: 0, totalParsedChars, fileDetails }
  }
  const composedText = input.content.trim() === '' ? contextText : `${contextText}\n\n${input.content}`
  return { composedText, contextText, plan, usedTokens: plan.usedTokens, totalParsedChars, fileDetails }
}

/** 历史轮次文档超出总附件预算时折叠成简洁摘要，优先保障当前最新轮次的完整文档正文。 */
export const formatFoldedHistoryAttachmentNotice = (
  content: string,
  files: readonly { readonly name: string; readonly chars?: number }[],
): string => {
  if (files.length === 0) return content
  const header = files
    .map((file) => {
      const sizeHint = typeof file.chars === 'number' && file.chars > 0 ? `，共 ${file.chars} 字` : ''
      return `【历史附件已折叠：${file.name}（为优先保障当前最新文档上下文，更早轮次原文已省略${sizeHint}）】`
    })
    .join('\n')
  return content.trim() === '' ? header : `${header}\n\n${content}`
}

/**
 * 一条提问发给模型的文本：用户文字 + 按 `files` 取回的附件正文（格式与此前一致）。
 * 没有附件 / 旧格式（content 已拼好）/ 一份正文都取不到 → 原样返回 `content`。
 */
export const composeUserTextWithAttachments = async (input: ComposeInput): Promise<string> =>
  (await composeUserTextWithAttachmentPlan(input)).composedText

type LoadedDoc = {
  readonly attachmentId: string
  readonly name: string
  readonly sha256: string
  readonly text: string
}

/**
 * 多轮会话「近优远汰（Recency-first）」附件正文编排：
 * 1. 先全额满足当前最新 `question`（优先保障最新上传的文档不因历史累计超限被裁空）；
 * 2. 将 `sessionBudgetTokens` 剩余预算从最近一轮历史倒序分给更早轮次；
 * 3. 超出历史剩余预算的更早轮次文档折叠为显式摘要，保留用户的原始提问文本。
 */
export const composeRecencyAttachmentTexts = async (input: {
  readonly history: readonly {
    readonly id: string
    readonly role: string
    readonly content?: string
    readonly files?: ComposeInput['files']
  }[]
  readonly question: {
    readonly content: string
    readonly files?: ComposeInput['files']
  }
  readonly reader: AttachmentTextReader | undefined
  readonly budgetTokens?: number
  readonly sessionBudgetTokens?: number
  readonly onMissing?: ComposeInput['onMissing']
  readonly accountScope?: string
  readonly reuseCas?: boolean
  readonly casCache?: AttachmentCasCache
  readonly casLargeMinChars?: number
  readonly onCasReused?: ComposeInput['onCasReused']
}): Promise<{
  readonly historyUserTexts: ReadonlyMap<string, string>
  readonly questionText: string
  readonly questionPlan: ContextInjectionPlan
}> => {
  const perTurnBudget = Math.max(0, Math.floor(input.budgetTokens ?? DEFAULT_ATTACHMENT_TOKEN_BUDGET))
  const sessionBudget = Math.max(perTurnBudget, Math.floor(input.sessionBudgetTokens ?? DEFAULT_SESSION_ATTACHMENT_TOKEN_BUDGET))
  const casMinChars = input.casLargeMinChars ?? DEFAULT_CAS_DOCUMENT_MIN_CHARS
  const readCache = new Map<string, Promise<string | { readonly errorReason: string }>>()

  const readFileText = (
    file: NonNullable<ComposeInput['files']>[number],
  ): Promise<string | { readonly errorReason: string }> => {
    const sha256 = shaOfAttachmentId(file.id)
    if (input.reuseCas === true && input.accountScope !== undefined && input.accountScope.trim() !== '' && sha256 !== '') {
      const casHit = lookupUploadedAttachmentCas(input.accountScope, sha256, input.casCache)
      if (isUsableDocumentCasHit(casHit, casMinChars)) {
        input.onCasReused?.({ attachmentId: file.id, name: file.name, sha256: casHit.sha256 })
        return Promise.resolve(`[CAS复用摘要 sha256:${casHit.sha256} size:${casHit.size}]`)
      }
    }
    if (input.reader === undefined) {
      return Promise.resolve({ errorReason: 'no-reader' })
    }
    const cacheKey = `${file.id}|${file.parserVersion ?? ''}`
    let pending = readCache.get(cacheKey)
    if (pending === undefined) {
      pending = (async () => {
        try {
          const parserVersion = file.parserVersion
          const progress = await input.reader!.readParseProgress(
            file.id,
            parserVersion ?? DEFAULT_PARSE_PROGRESS_VERSION,
            parserVersion === undefined ? { claimLegacySlot: true } : {},
          )
          if (progress === undefined) return { errorReason: 'record-missing' }
          if (!progress.done) return { errorReason: 'not-finished' }
          if (progress.text.trim() === '') return { errorReason: 'empty-text' }
          return progress.text
        } catch (error) {
          return { errorReason: `read-failed: ${error instanceof Error ? error.message : String(error)}` }
        }
      })()
      readCache.set(cacheKey, pending)
    }
    return pending
  }

  const loadDocs = async (files: ComposeInput['files']): Promise<readonly LoadedDoc[]> => {
    const docs: LoadedDoc[] = []
    for (const file of files ?? []) {
      if (isOutboundImage(file)) continue
      const loaded = await readFileText(file)
      if (typeof loaded !== 'string') {
        input.onMissing?.({ attachmentId: file.id, name: file.name, reason: loaded.errorReason })
        continue
      }
      docs.push({
        attachmentId: file.id,
        name: file.name,
        sha256: shaOfAttachmentId(file.id),
        text: loaded,
      })
    }
    return docs
  }

  // 并行预加载本轮与全部历史用户消息关联的文档正文（按附件+版本去重）
  const questionFiles = input.question.files ?? []
  const historyLoadPromises = new Map<string, Promise<readonly LoadedDoc[]>>()
  for (const msg of input.history) {
    if (msg.role !== 'user') continue
    const files = msg.files ?? []
    const content = msg.content ?? ''
    if (files.length === 0 || content.startsWith(LEGACY_ATTACHMENT_PREFIX)) continue
    historyLoadPromises.set(msg.id, loadDocs(files))
  }
  const questionDocsPromise =
    questionFiles.length === 0 || input.question.content.startsWith(LEGACY_ATTACHMENT_PREFIX)
      ? Promise.resolve([] as readonly LoadedDoc[])
      : loadDocs(questionFiles)

  const [questionDocs, resolvedHistoryEntries] = await Promise.all([
    questionDocsPromise,
    Promise.all(
      [...historyLoadPromises.entries()].map(async ([id, promise]) => [id, await promise] as const),
    ),
  ])
  const historyDocsById = new Map<string, readonly LoadedDoc[]>(resolvedHistoryEntries)

  // 1) 优先分配当前最新 question（不与历史抢预算）
  const emptyQuestionPlan: ContextInjectionPlan = {
    injected: [],
    pending: [],
    dropped: [],
    notices: [],
    usedTokens: 0,
    budgetTokens: perTurnBudget,
    truncated: false,
  }
  let questionText = input.question.content
  let questionPlan = emptyQuestionPlan
  if (questionDocs.length > 0) {
    questionPlan = buildContextPlan({
      attachments: questionDocs.map((doc) => ({ ...doc, status: 'parsed' as const })),
      budget: { availableTokens: perTurnBudget },
    })
    for (const dropped of questionPlan.dropped) {
      if (dropped.reason === 'budget-exhausted' || dropped.reason === 'empty-text') {
        input.onMissing?.({ attachmentId: dropped.attachmentId, name: dropped.name, reason: dropped.reason })
      }
    }
    const rendered = renderContextText(questionPlan)
    if (rendered !== '') {
      questionText = input.question.content.trim() === '' ? rendered : `${rendered}\n\n${input.question.content}`
    }
  }

  // 2) 剩余预算从最近一轮历史倒序分配；超限的更早历史附件折叠为显式摘要
  let remainingHistoryTokens = Math.max(0, sessionBudget - questionPlan.usedTokens)
  const historyUserTexts = new Map<string, string>()
  for (let i = input.history.length - 1; i >= 0; i -= 1) {
    const msg = input.history[i]
    if (msg === undefined || msg.role !== 'user') continue
    const content = msg.content ?? ''
    const docs = historyDocsById.get(msg.id)
    if (docs === undefined || docs.length === 0) {
      historyUserTexts.set(msg.id, content)
      continue
    }
    if (remainingHistoryTokens <= 0) {
      historyUserTexts.set(
        msg.id,
        formatFoldedHistoryAttachmentNotice(
          content,
          docs.map((doc) => ({ name: doc.name, chars: doc.text.length })),
        ),
      )
      continue
    }
    const turnBudget = Math.min(perTurnBudget, remainingHistoryTokens)
    const plan = buildContextPlan({
      attachments: docs.map((doc) => ({ ...doc, status: 'parsed' as const })),
      budget: { availableTokens: turnBudget },
    })
    remainingHistoryTokens = Math.max(0, remainingHistoryTokens - plan.usedTokens)
    const parts: string[] = []
    const rendered = renderContextText(plan)
    if (rendered !== '') parts.push(rendered)
    const foldedDocs = plan.dropped
      .filter((item) => item.reason === 'budget-exhausted')
      .map((item) => {
        const doc = docs.find((candidate) => candidate.attachmentId === item.attachmentId)
        return { name: item.name, ...(doc === undefined ? {} : { chars: doc.text.length }) }
      })
    const combinedContext =
      foldedDocs.length > 0
        ? formatFoldedHistoryAttachmentNotice(parts.join('\n\n'), foldedDocs)
        : parts.join('\n\n')
    if (combinedContext === '') {
      historyUserTexts.set(msg.id, content)
    } else {
      historyUserTexts.set(
        msg.id,
        content.trim() === '' ? combinedContext : `${combinedContext}\n\n${content}`,
      )
    }
  }

  return { historyUserTexts, questionText, questionPlan }
}
