export type ImagePreview =
  | { readonly state: 'ready'; readonly uri: string; readonly release: () => void; readonly openOriginal?: () => Promise<ImagePreview> }
  | { readonly state: 'unavailable'; readonly label: string }

export type ResolveImagePreview = (attachmentId: string) => Promise<ImagePreview>

/** A mounted thumbnail owns its handle. Late results from recycled/unmounted cells are released, not rendered. */
export const watchImagePreview = (
  id: string,
  resolve: ResolveImagePreview,
  publish: (result: ImagePreview) => void,
): (() => void) => {
  let active = true
  let release: (() => void) | undefined
  void Promise.resolve().then(async () => {
    if (!active) return
    let result: ImagePreview
    try {
      result = await resolve(id)
    } catch {
      result = { state: 'unavailable', label: '图片原件不可用' }
    }
    if (result.state === 'ready') {
      if (!active) {
        result.release()
        return
      }
      release = result.release
    }
    if (active) publish(result)
  })
  return () => {
    if (!active) return
    active = false
    release?.()
    release = undefined
  }
}
