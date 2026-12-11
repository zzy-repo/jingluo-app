export const CHAT_HISTORY_PAGE_SIZE = 40

export const chatHistoryStart = (
  messages: readonly { readonly id: string }[],
  firstLoadedId: string | null | undefined,
): number => {
  if (firstLoadedId === null) return 0
  const preservedIndex = firstLoadedId === undefined ? -1 : messages.findIndex(({ id }) => id === firstLoadedId)
  return preservedIndex >= 0 ? preservedIndex : Math.max(0, messages.length - CHAT_HISTORY_PAGE_SIZE)
}
