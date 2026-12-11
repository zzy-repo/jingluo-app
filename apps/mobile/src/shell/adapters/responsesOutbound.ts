/**
 * 出站「基础项」的纯判定：模型与工具声明。
 *
 * 为什么单独拎出来：默认 transport（OpenAI / Anthropic 两套 payload）与 Responses 路径
 * 必须用**同一份**判定，否则同一个开关在两条路径上会表现不同。这些判定都是纯函数，
 * 不 import 任何东西 —— 没有 I/O、没有环境、没有第二份真源。
 */

/** File references can identify an image by the current flag or an older MIME-only record. */
export const isOutboundImage = (file: { readonly isImage?: boolean; readonly mimeType?: string }): boolean =>
  file.isImage === true || (file.mimeType ?? '').startsWith('image/')

/**
 * 出站模型：端点显式配了 `model` 就用它，否则回落到本轮开关里的模型。
 *
 * 空白字符串按「没配」处理（`'  '` 也算没配），与原实现
 * `(endpoint?.model ?? '').trim() !== '' ? endpoint.model : request.switches.model` 等价。
 */
export const outboundModelOf = (
  endpointModel: string | null | undefined,
  fallback: string | null,
): string | null => {
  const trimmed = (endpointModel ?? '').trim()
  return trimmed !== '' ? (endpointModel as string) : fallback
}

/**
 * 出站工具声明：只有「本轮开了 search」**且**「渠道支持 search」才带，且必须**惰性取**。
 *
 * 收 thunk 而不是值：原实现只在条件成立时才调 `serverTools(true)`，提前求值会改变行为
 * （多算一次声明、且把这个顺序依赖变成隐式的）。`serverTools` 自己也可能返回 undefined，
 * 所以出参保留 undefined —— 调用方用条件展开，不要塞 `[]`（那是另一种语义）。
 */
export const outboundToolsOf = <T>(
  enabled: boolean,
  make: () => readonly T[] | undefined,
): readonly T[] | undefined => (enabled ? make() : undefined)
