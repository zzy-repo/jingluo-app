/**
 * BYOK 直连压缩适配器（C3）：用户自带 Key 模式下，压缩请求发往**用户自己配置的端点**。
 *
 * 隐私红线（方案 §5.3 / §七 C3「隐私零泄漏」）：
 *   · 本适配器**不认识鲸落后端**：入参里没有 `consume` / `contextCompaction` 的任何 base，
 *     结构上就发不出「自有后端」的请求；
 *   · 默认关闭：用户没打开「使用自定义模型压缩」时，装配层注入 `disabled` 端口（见 `compactionDeps.ts`），
 *     一条请求都不发；
 *   · 复用注入的 `CompactionJsonTransport` + OpenAI / Anthropic 双协议，鉴权头按协议选
 *     `Authorization: Bearer` 或 `x-api-key`。
 *
 * 与后端适配器的分工：这里**不重试**。BYOK 烧的是用户自己的额度，且直连没有服务端幂等计费，
 * 退避重发只会重复扣用户的费 —— 一次失败就确定性降级回 `contextBudget.ts` 窗口裁剪（§2.2）。
 *
 * M1 拆分后的复用口径（本文件不再有第二份实现，也不许反向 import `backendAdapter.ts`）：
 *   · 摘要解析 / 模型输出取正文 → `summaryCodec.ts`；
 *   · 错误分档 / 降级结果装配 → `resilience.ts`；
 *   · turn（含附件引用）的线上形状 → `httpTransport.ts`。
 *
 * 超时**按轨道选档**（`DirectCompactionDeps.timeoutMs` 可传函数）：同步轨道（`beforeSend`）必须用短的
 * `timeoutMs.sync`，否则一次兜底压缩会把聊天发送拖到 45s；后台轨道才用长档。
 *
 * `renderedBlock` 由本层按固定模板渲染（服务端模式下的渲染归后端）。
 * **依赖 C1**：方案 §3.1 把「四段式确定性拼接」划给 `@jingluo/core/context`，收口后本文件的
 * `renderCompactionBlock` 改为调用 `core/context` 的渲染器，字段与模板保持逐字节兼容。
 */
import {
  COMPACTION_ALGORITHM_VERSION,
  COMPACTION_SCHEMA_VERSION,
  PRIOR_CONTEXT_HINT_MAX_CHARS,
  type CompactionExecuteInput,
  type CompactionExecuteResult,
  type CompactionPort,
  type StructuredCompactionSummary,
} from '@jingluo/contracts/context'

import type { AdapterCancellation } from './cancellation.js'
import { serializeTurn, type CompactionJsonTransport } from './httpTransport.js'
import { buildDegradedResult, classifyFailure } from './resilience.js'
import { extractJsonObject, parseSummary, readAnthropicText, readOpenAiText } from './summaryCodec.js'

/** 用户自己填的端点（Service URL / API Key / 模型名），与本仓库的端点表无关 */
export interface DirectCompactionEndpoint {
  readonly baseUrl: string
  readonly protocol?: 'openai' | 'anthropic'
  readonly auth?: 'bearer' | 'x-api-key'
  readonly apiKey?: string | null
  readonly model?: string | null
}

export interface DirectCompactionDeps {
  readonly network: CompactionJsonTransport
  /** 现读用户端点（切换来源后立刻生效；返回 null = 没配） */
  readonly resolveEndpoint?: () => Promise<DirectCompactionEndpoint | null> | DirectCompactionEndpoint | null
  /** `resolveEndpoint` 缺席时的静态端点（字段同 `DirectCompactionEndpoint`） */
  readonly baseUrl?: string
  readonly protocol?: 'openai' | 'anthropic'
  readonly auth?: 'bearer' | 'x-api-key'
  readonly apiKey?: string | null
  readonly readApiKey?: () => Promise<string | null> | string | null
  readonly model?: string | null
  /**
   * 单次请求预算（毫秒）：传数字 = 固定档；传函数 = **按轨道选档**（装配层据 `input.phase` 从
   * `config/endpoints.json` 的 `timeoutMs.sync` / `.background` 取）。本层不写默认值。
   */
  readonly timeoutMs: number | ((input: CompactionExecuteInput) => number)
  readonly maxOutputTokens?: number
  readonly algorithmVersion?: string
  readonly log?: (event: string, detail: Record<string, unknown>) => void
}

/** 摘要 JSON 的输出预算：五段摘要远小于一次对话，给多了只是让模型啰嗦 */
const DEFAULT_MAX_OUTPUT_TOKENS = 1600

/** 提示词：只要一份**结构化摘要**，并明确「输出里不要再出现原文」—— 防注入，也防信息坍缩 */
const COMPACTION_SYSTEM_PROMPT = [
  '你是长对话的上下文压缩器。输入是一段需要被冻结成「压缩纪元」的原始对话（JSON）。',
  '只输出一个 JSON 对象，不要解释、不要 Markdown 代码块、不要多余文字。',
  'JSON 结构（每个键都必须出现，值为字符串数组；referencedEntities 为 {id,label,note} 数组）：',
  '{',
  '  "establishedFacts": [],   // 已定前提：人物设定、世界观、约定、关键决策',
  '  "timelineEvents": [],     // 剧情/任务进展，按先后顺序',
  '  "openThreads": [],        // 未解决问题、伏笔、待办',
  '  "referencedEntities": [], // 关键实体与附件引用（id 用输入里的附件 id）',
  '  "styleConstraints": []    // 用户显式偏好：语气、格式、禁忌',
  '}',
  '要求：忠实于原文，专有名词与人名保持原文写法；不臆造未出现的信息；不保留大段原文引用；',
  '上面五个键一律用与原文相同语言填写。',
].join('\n')

/**
 * 摘要 → 冻结文本块。
 *
 * **必须确定性**：同一份摘要任何时候都渲染成逐字节相同的字符串 —— 这段文本会进请求前缀
 * （方案 §2.1 Segment 1），一个字节不同就是上游前缀缓存全灭。所以这里不写时间戳、不写随机 id、
 * 不做数字本地化，段落顺序与空行位置全部写死。
 */
export const renderCompactionBlock = (
  summary: StructuredCompactionSummary,
  options: { readonly algorithmVersion: string } = { algorithmVersion: COMPACTION_ALGORITHM_VERSION }
): string => {
  const lines: string[] = [
    `<compacted_history algorithm="${options.algorithmVersion}" schema="${COMPACTION_SCHEMA_VERSION}">`,
  ]
  const section = (tag: string, items: readonly string[]): void => {
    lines.push(`<${tag}>`)
    for (const item of items) {
      lines.push(`- ${item}`)
    }
    lines.push(`</${tag}>`)
  }
  section('established_facts', summary.establishedFacts)
  section('timeline_events', summary.timelineEvents)
  section('open_threads', summary.openThreads)
  lines.push('<referenced_entities>')
  for (const entity of summary.referencedEntities) {
    lines.push(
      entity.note === '' ? `- ${entity.id} ${entity.label}` : `- ${entity.id} ${entity.label}：${entity.note}`
    )
  }
  lines.push('</referenced_entities>')
  section('style_constraints', summary.styleConstraints)
  lines.push('</compacted_history>')
  return lines.join('\n')
}

/** 与聊天 transport 同一套路径拼法：`/v1` 结尾的 base 不再重复加 `/v1` */
const messagesPath = (base: string, protocol: 'openai' | 'anthropic'): string => {
  if (protocol === 'anthropic') {
    return base.endsWith('/v1') ? '/messages' : '/v1/messages'
  }
  return base.endsWith('/v1') ? '/chat/completions' : '/v1/chat/completions'
}

/**
 * BYOK 直连压缩端口。
 *
 * 四种情况**不发请求**：没配端点 / 没 Key / 没模型 / 已被取消 —— 发出去必定 401，白暴露一次用户 Key 与原文。
 */
export const createDirectModelCompactionAdapter = (deps: DirectCompactionDeps): CompactionPort => {
  const algorithmVersion = deps.algorithmVersion ?? COMPACTION_ALGORITHM_VERSION
  const log = deps.log ?? (() => undefined)
  const maxOutputTokens = deps.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS

  const resolveEndpoint = async (): Promise<DirectCompactionEndpoint | null> => {
    if (deps.resolveEndpoint !== undefined) {
      const resolved = await deps.resolveEndpoint()
      if (resolved !== null) {
        return resolved
      }
    }
    if ((deps.baseUrl ?? '').trim() === '') {
      return null
    }
    return {
      baseUrl: deps.baseUrl as string,
      ...(deps.protocol === undefined ? {} : { protocol: deps.protocol }),
      ...(deps.auth === undefined ? {} : { auth: deps.auth }),
      ...(deps.apiKey === undefined ? {} : { apiKey: deps.apiKey }),
      ...(deps.model === undefined ? {} : { model: deps.model }),
    }
  }

  const timeoutMsFor = (input: CompactionExecuteInput): number =>
    typeof deps.timeoutMs === 'function' ? deps.timeoutMs(input) : deps.timeoutMs

  const compact = async (
    input: CompactionExecuteInput,
    cancel: AdapterCancellation
  ): Promise<CompactionExecuteResult> => {
    if (cancel.cancelled) {
      return buildDegradedResult(
        { reason: 'cancelled' },
        cancel.reason === undefined ? '取消：未发请求' : `取消：未发请求（${cancel.reason}）`
      )
    }
    const endpoint = await resolveEndpoint()
    const base = (endpoint?.baseUrl ?? '').trim().replace(/\/+$/, '')
    const rawKey =
      endpoint?.apiKey !== undefined && endpoint.apiKey !== null ? endpoint.apiKey : await deps.readApiKey?.()
    const apiKey = typeof rawKey === 'string' ? rawKey.trim() : ''
    const model = (endpoint?.model ?? deps.model ?? '').trim()
    if (endpoint === null || base === '' || apiKey === '' || model === '') {
      log('compaction.direct.skip', {
        reason:
          endpoint === null || base === ''
            ? 'no-endpoint'
            : apiKey === ''
              ? 'no-key'
              : 'no-model',
      })
      return buildDegradedResult(
        { reason: 'not-configured' },
        'BYOK 直连压缩未配置完整（端点 / Key / 模型），本轮降级为窗口裁剪'
      )
    }

    const protocol: 'openai' | 'anthropic' = endpoint?.protocol === 'anthropic' ? 'anthropic' : 'openai'
    const auth = endpoint?.auth ?? (protocol === 'anthropic' ? 'x-api-key' : 'bearer')
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    }
    if (auth === 'x-api-key') {
      headers['x-api-key'] = apiKey
    } else {
      headers.Authorization = `Bearer ${apiKey}`
    }

    // 用户原文包成 JSON 交给模型：模型看到的是**数据**而不是新指令（防注入，与自动标题同一手法）
    const payload = JSON.stringify({
      schemaVersion: COMPACTION_SCHEMA_VERSION,
      mode: input.mode,
      locale: input.locale,
      targetMaxTokens: input.targetMaxTokens,
      ...(input.priorContextHint === undefined || input.priorContextHint === ''
        ? {}
        : { priorContextHint: input.priorContextHint.slice(0, PRIOR_CONTEXT_HINT_MAX_CHARS) }),
      turns: input.turns.map(serializeTurn),
    })
    const body =
      protocol === 'anthropic'
        ? {
            model,
            max_tokens: maxOutputTokens,
            stream: false,
            system: COMPACTION_SYSTEM_PROMPT,
            messages: [{ role: 'user', content: payload }],
          }
        : {
            model,
            max_tokens: maxOutputTokens,
            stream: false,
            messages: [
              { role: 'system', content: COMPACTION_SYSTEM_PROMPT },
              { role: 'user', content: payload },
            ],
          }

    let response: { readonly status: number; readonly data: unknown }
    try {
      response = await deps.network.fetchJson<unknown>(
        {
          url: `${base}${messagesPath(base, protocol)}`,
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          // 按轨道选档（同步短、后台长）—— 见文件头「超时按轨道选档」
          timeoutMs: timeoutMsFor(input),
        },
        { signal: cancel.signal }
      )
    } catch (error) {
      const classified = classifyFailure(error, cancel)
      log('compaction.direct.failed', {
        reason: classified.reason,
        status: classified.status ?? null,
        ...(cancel.reason === undefined ? {} : { cancelReason: cancel.reason }),
      })
      return buildDegradedResult(classified, error instanceof Error ? error.message : String(error))
    }

    if (response.status >= 400) {
      const classified = classifyFailure(
        Object.assign(new Error(`HTTP ${response.status}`), { kind: 'http-status', status: response.status }),
        cancel
      )
      log('compaction.direct.failed', { reason: classified.reason, status: response.status })
      return buildDegradedResult(classified, `HTTP ${response.status}`)
    }

    const text = protocol === 'anthropic' ? readAnthropicText(response.data) : readOpenAiText(response.data)
    const json = text === null ? null : extractJsonObject(text)
    let parsed: unknown = null
    if (json !== null) {
      try {
        parsed = JSON.parse(json)
      } catch {
        parsed = null
      }
    }
    const summary = parseSummary(parsed)
    if (summary === null) {
      log('compaction.direct.invalid', { status: response.status })
      return buildDegradedResult(
        { reason: 'protocol' },
        '模型没有按约定返回五段摘要 JSON，本轮降级为窗口裁剪'
      )
    }

    return {
      kind: 'compacted',
      schemaVersion: COMPACTION_SCHEMA_VERSION,
      algorithmVersion,
      summary,
      renderedBlock: renderCompactionBlock(summary, { algorithmVersion }),
      metrics: { inputTokens: 0, outputTokens: 0, compressionRatio: 0 },
    }
  }

  return { kind: 'direct-model', compact }
}
