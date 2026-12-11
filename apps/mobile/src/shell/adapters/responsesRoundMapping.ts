/** Map the four locally assembled context segments onto a stateless Responses request. */
import type {
  ResponsesInputItem,
  ResponsesMessageItem,
  ResponsesRequest,
  ResponsesTool,
  ResponsesToolChoice,
} from '../../../../../src/services/api/responses/index.js'

/** 与 `ContextAssemblyMessage` 结构一致（本地结构化声明：本文件不依赖 core 的运行时）。 */
export type AssembledMessage = {
  readonly role: string
  readonly content: string
}

/** 与 `ContextAssemblyResult.segments` 结构一致（只取映射用得到的四段）。 */
export type AssembledPayload = {
  readonly segments: {
    readonly system: readonly AssembledMessage[]
    readonly epochs: readonly AssembledMessage[]
    readonly hotWindow: readonly AssembledMessage[]
    readonly input: readonly AssembledMessage[]
  }
}

const toItem = (message: AssembledMessage): ResponsesMessageItem => ({
  role: message.role as ResponsesMessageItem['role'],
  content: message.content,
})

/** 段 0 + 段 1 → `instructions`（丢弃空串、`\n\n` 连接）。 */
export const instructionsOf = (assembled: AssembledPayload): string | undefined => {
  const text = [...assembled.segments.system, ...assembled.segments.epochs]
    .map((message) => message.content)
    .filter((content) => content !== '')
    .join('\n\n')
  return text === '' ? undefined : text
}

/** 段 2 + 段 3 → `input`（顺序不动，`role` 原样）。 */
export const inputItemsOf = (assembled: AssembledPayload): readonly ResponsesInputItem[] => [
  ...assembled.segments.hotWindow,
  ...assembled.segments.input,
].map(toItem)

type FullRequestInput = {
  readonly assembled: AssembledPayload
  readonly model: string
  readonly tools?: readonly ResponsesTool[]
  readonly toolChoice?: ResponsesToolChoice
  readonly temperature?: number
  readonly reasoning?: ResponsesRequest['reasoning']
  /** Prevalidated stateless items, in the same order as the assembled window and input. */
  readonly multimodalItems?: readonly ResponsesInputItem[]
}

const fullRequestOf = (input: FullRequestInput): ResponsesRequest => {
  const instructions = instructionsOf(input.assembled)
  return {
    model: input.model,
    input: input.multimodalItems ?? inputItemsOf(input.assembled),
    ...(instructions === undefined ? {} : { instructions }),
    ...(input.tools === undefined ? {} : { tools: input.tools }),
    ...(input.toolChoice === undefined ? {} : { tool_choice: input.toolChoice }),
    ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
    ...(input.reasoning === undefined ? {} : { reasoning: input.reasoning }),
    stream: true,
  }
}

/** Production sends the entire locally assembled context, never a server-side reference. */
export const mapStatelessRoundRequest = (input: FullRequestInput): ResponsesRequest => ({
  ...fullRequestOf(input),
  store: false,
})
