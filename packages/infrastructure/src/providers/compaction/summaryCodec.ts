/**
 * 摘要编解码（C3）：**全仓唯一一份**「响应体 ⇄ 结构化摘要」的解析与合并。
 *
 * 为什么必须收在一处：后端适配器与 BYOK 直连适配器原来各写了一份 `isRecord` / `readStringArray` /
 * `readEntityRefs` / `parseSummary`（逐字节相同的四份代码）。两份解析器最大的风险不是重复，
 * 而是「一边加了校验、另一边没加」—— 那样同一个响应在两条链路上会得到两种结果，而这段摘要一旦
 * 落成纪元就**不可再改**（`CompactionEpoch` 的字节不变性），错的那一份会永久留在前缀里。
 *
 * 职责与边界：
 *   · 只做解码/编码的纯函数：不读配置、不发请求、不判断重试与降级；
 *   · 五段缺一段就整份不认（返回 null）：宁可降级，也不要把半份摘要冻结进有字节不变性要求的前缀；
 *   · 合并（413 二分的两半）也在这里：段落按半段顺序拼接，指标累加，计费取并。
 */
import {
  COMPACTION_ALGORITHM_VERSION,
  COMPACTION_SCHEMA_VERSION,
  type CompactionBilling,
  type CompactionCompactedResult,
  type CompactionEntityRef,
  type CompactionMetrics,
  type StructuredCompactionSummary,
} from '@jingluo/contracts/context'

/** 宽松对象判定：`null` / 数组都不算（响应里这两者出现时一律当结构不符） */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 有序字符串数组：出现非字符串成员就整份不认（不静默过滤，过滤等于悄悄改摘要） */
export const readStringArray = (value: unknown): readonly string[] | null => {
  if (!Array.isArray(value)) {
    return null
  }
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') {
      return null
    }
    out.push(item)
  }
  return out
}

/** 实体引用数组：`id` / `label` 必填，`note` 缺省补空串（空串在渲染时走「只有 id + label」的分支） */
export const readEntityRefs = (value: unknown): readonly CompactionEntityRef[] | null => {
  if (!Array.isArray(value)) {
    return null
  }
  const out: CompactionEntityRef[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.label !== 'string') {
      return null
    }
    out.push({ id: item.id, label: item.label, note: typeof item.note === 'string' ? item.note : '' })
  }
  return out
}

/** 五段摘要校验：任一段不是「字符串数组」就整份作废 */
export const parseSummary = (value: unknown): StructuredCompactionSummary | null => {
  if (!isRecord(value)) {
    return null
  }
  const establishedFacts = readStringArray(value.establishedFacts)
  const timelineEvents = readStringArray(value.timelineEvents)
  const openThreads = readStringArray(value.openThreads)
  const referencedEntities = readEntityRefs(value.referencedEntities)
  const styleConstraints = readStringArray(value.styleConstraints)
  if (
    establishedFacts === null ||
    timelineEvents === null ||
    openThreads === null ||
    referencedEntities === null ||
    styleConstraints === null
  ) {
    return null
  }
  return { establishedFacts, timelineEvents, openThreads, referencedEntities, styleConstraints }
}

const readNumber = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

/**
 * 指标解码：权威计数缺失时补 0，**不拿本地估算冒充**（两者的口径写在契约 `CompactionMetrics` 注释里，
 * 混用会让水位忽高忽低）。本地估算字段原样透传，缺了就不出这个键。
 */
const parseMetrics = (value: unknown): CompactionMetrics => {
  const record = isRecord(value) ? value : {}
  return {
    inputTokens: readNumber(record.inputTokens, 0),
    outputTokens: readNumber(record.outputTokens, 0),
    compressionRatio: readNumber(record.compressionRatio, 0),
    ...(typeof record.sourceTokensEst === 'number' ? { sourceTokensEst: record.sourceTokensEst } : {}),
    ...(typeof record.compressedTokensEst === 'number' ? { compressedTokensEst: record.compressedTokensEst } : {}),
  }
}

const parseBilling = (value: unknown): CompactionBilling | undefined => {
  if (!isRecord(value)) {
    return undefined
  }
  return {
    charged: value.charged === true,
    ...(typeof value.costCredits === 'number' ? { costCredits: value.costCredits } : {}),
    ...(typeof value.requestId === 'string' ? { requestId: value.requestId } : {}),
  }
}

/**
 * 后端 200 响应 → `CompactionCompactedResult`（`null` = 结构不符，调用方按 `protocol` 降级）。
 * `renderedBlock` 由服务端渲染，客户端**逐字节透传**：这里一个字符都不改。
 */
export const parseCompactedResult = (data: unknown): CompactionCompactedResult | null => {
  if (!isRecord(data)) {
    return null
  }
  const summary = parseSummary(data.summary)
  const renderedBlock = typeof data.renderedBlock === 'string' ? data.renderedBlock : ''
  const algorithmVersion = typeof data.algorithmVersion === 'string' ? data.algorithmVersion : ''
  if (summary === null || renderedBlock.trim() === '' || algorithmVersion === '') {
    return null
  }
  const billing = parseBilling(data.billing)
  return {
    kind: 'compacted',
    schemaVersion: readNumber(data.schemaVersion, COMPACTION_SCHEMA_VERSION),
    algorithmVersion,
    summary,
    renderedBlock,
    metrics: parseMetrics(data.metrics),
    ...(billing === undefined ? {} : { billing }),
  }
}

/** 413 二分后的合并：五段按半段顺序拼接（分段顺序 = 时间顺序），文本块按序换行拼，指标累加 */
export const mergeCompactedResults = (
  parts: readonly CompactionCompactedResult[]
): CompactionCompactedResult => {
  const summary: StructuredCompactionSummary = {
    establishedFacts: parts.flatMap((part) => part.summary.establishedFacts),
    timelineEvents: parts.flatMap((part) => part.summary.timelineEvents),
    openThreads: parts.flatMap((part) => part.summary.openThreads),
    referencedEntities: parts.flatMap((part) => part.summary.referencedEntities),
    styleConstraints: parts.flatMap((part) => part.summary.styleConstraints),
  }
  const inputTokens = parts.reduce((sum, part) => sum + part.metrics.inputTokens, 0)
  const outputTokens = parts.reduce((sum, part) => sum + part.metrics.outputTokens, 0)
  const charged = parts.some((part) => part.billing?.charged === true)
  const costCredits = parts.reduce((sum, part) => sum + (part.billing?.costCredits ?? 0), 0)
  const requestIds = parts
    .map((part) => part.billing?.requestId)
    .filter((id): id is string => typeof id === 'string' && id !== '')
  return {
    kind: 'compacted',
    schemaVersion: parts[0]?.schemaVersion ?? COMPACTION_SCHEMA_VERSION,
    algorithmVersion: parts[0]?.algorithmVersion ?? COMPACTION_ALGORITHM_VERSION,
    summary,
    renderedBlock: parts.map((part) => part.renderedBlock).join('\n'),
    metrics: {
      inputTokens,
      outputTokens,
      compressionRatio: inputTokens > 0 ? outputTokens / inputTokens : 0,
    },
    billing: {
      charged,
      ...(costCredits > 0 ? { costCredits } : {}),
      ...(requestIds.length > 0 ? { requestId: requestIds.join(',') } : {}),
    },
    bisected: true,
  }
}

/** 模型常把 JSON 包在 ```json 里，或在前后加一句话：只截第一个 `{` 到最后一个 `}` */
export const extractJsonObject = (text: string): string | null => {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) {
    return null
  }
  return text.slice(start, end + 1)
}

/** OpenAI 形响应取正文：`finish_reason` 非 stop 或给了 tool_calls 一律当失败（与自动标题同口径） */
export const readOpenAiText = (data: unknown): string | null => {
  if (!isRecord(data)) {
    return null
  }
  const choices = data.choices
  if (!Array.isArray(choices) || choices.length === 0) {
    return null
  }
  const choice = choices[0]
  if (!isRecord(choice)) {
    return null
  }
  const message = isRecord(choice.message) ? choice.message : {}
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    return null
  }
  if (typeof choice.finish_reason === 'string' && choice.finish_reason !== 'stop') {
    return null
  }
  const content = message.content
  if (typeof content === 'string') {
    return content
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => (isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
      .join('')
  }
  return null
}

/** Anthropic 形响应取正文：带 tool_use 或 max_tokens 截断都算失败 */
export const readAnthropicText = (data: unknown): string | null => {
  if (!isRecord(data)) {
    return null
  }
  const blocks = Array.isArray(data.content) ? data.content : []
  if (blocks.some((block) => isRecord(block) && block.type === 'tool_use')) {
    return null
  }
  if (data.stop_reason === 'max_tokens') {
    return null
  }
  return blocks
    .map((block) => (isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .join('')
}
