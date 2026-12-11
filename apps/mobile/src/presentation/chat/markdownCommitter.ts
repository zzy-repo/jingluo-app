export const MARKDOWN_PARSE_WINDOW_MS = 120

export function createMarkdownCommitter(
  initial: string,
  commit: (text: string) => void,
  schedule: (callback: () => void, delay: number) => () => void,
  windowMs = MARKDOWN_PARSE_WINDOW_MS,
) {
  let displayed = initial
  let latest = initial
  let cancel: (() => void) | undefined
  const flush = () => {
    cancel?.()
    cancel = undefined
    if (displayed !== latest) {
      displayed = latest
      commit(displayed)
    }
  }
  return {
    update(text: string, streaming = true) {
      const appendOnly = text.startsWith(latest)
      const firstText = latest === '' && text !== ''
      latest = text
      if (!streaming || !appendOnly || firstText) {
        flush()
        if (streaming && firstText) cancel = schedule(flush, windowMs)
      } else if (displayed !== latest && cancel === undefined) {
        cancel = schedule(flush, windowMs)
      }
    },
    settle(text: string) {
      cancel?.()
      cancel = undefined
      latest = text
      displayed = text
    },
    dispose() {
      cancel?.()
      cancel = undefined
      latest = displayed
    },
  }
}
