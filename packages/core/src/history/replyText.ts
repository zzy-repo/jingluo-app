/** Join the assistant's visible text blocks in their original order. */
export const getReplyText = (reply: {
  readonly blocks: readonly { readonly type: string; readonly text?: string }[]
}): string => reply.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')
