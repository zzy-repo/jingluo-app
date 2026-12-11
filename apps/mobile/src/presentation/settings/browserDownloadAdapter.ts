/**
 * 浏览器宿主的「文件落点 / 读回」：Blob + `<a download>` 真下载，`fetch(blobUrl)` 真读回。
 *
 * 为什么存在（#171 Web 功能回归）：基准 92b87a24 的 Web「导出所有历史对话」是浏览器直接下载 zip。
 * v1 的导出落点是「写应用缓存目录 → 系统分享面板」，Web 上 `expo-file-system` 不可用
 * （内部异常 `this.validatePath is not a function` 直接上屏），分享面板也不存在，导出就坏了。
 * 本文件只给 **Web 宿主**一条真落点；原生宿主不走这里（`isBrowserHost()` 为 false）。
 *
 * 纪律：
 *   · 这是 *Adapter* 文件（`check:ui-layers`）：平台调用（document / URL.createObjectURL / fetch）只在这里；
 *   · **如实返回**：下载没能触发就 `{ ok: false, reason }`，绝不返回假成功；
 *   · 只搬字节，**不碰加密**：调用方交进来的是什么就下载什么（加密归档在交付之前已经是密文，
 *     本文件既不加密也不解密，更不会把密文落成明文）；
 *   · 浏览器没有「保存对话框确认」事件，`ok: true` 只表示「已触发下载」，不表示用户一定保存了。
 */

export type BrowserDownloadResult =
  | { readonly ok: true; readonly uri: string }
  | { readonly ok: false; readonly reason: string }

/** 注入点：生产用全局，单测换替身（不依赖 jsdom）。 */
export interface BrowserDownloadEnv {
  readonly document?: {
    createElement: (tag: string) => {
      href: string
      download: string
      style?: { display: string }
      click?: () => void
      remove?: () => void
    }
    body: { appendChild: (node: unknown) => unknown }
  }
  readonly createObjectURL?: (blob: Blob) => string
  readonly revokeObjectURL?: (url: string) => void
  readonly setTimeout?: (fn: () => void, ms: number) => unknown
  readonly fetch?: (url: string) => Promise<Response>
}

const globalEnv = (): BrowserDownloadEnv => {
  const g = globalThis as unknown as {
    document?: BrowserDownloadEnv['document']
    URL?: { createObjectURL?: (blob: Blob) => string; revokeObjectURL?: (url: string) => void }
    fetch?: (url: string) => Promise<Response>
  }
  return {
    ...(g.document === undefined ? {} : { document: g.document }),
    ...(typeof g.URL?.createObjectURL === 'function' ? { createObjectURL: (blob: Blob) => g.URL!.createObjectURL!(blob) } : {}),
    ...(typeof g.URL?.revokeObjectURL === 'function' ? { revokeObjectURL: (url: string) => g.URL!.revokeObjectURL!(url) } : {}),
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    ...(typeof g.fetch === 'function' ? { fetch: (url: string) => g.fetch!(url) } : {}),
  }
}

/** 当前宿主是不是浏览器（有 DOM 且能造 blob URL）。原生 Hermes 上恒为 false。 */
export const isBrowserHost = (env: BrowserDownloadEnv = globalEnv()): boolean =>
  env.document !== undefined && typeof env.document.createElement === 'function' && env.createObjectURL !== undefined

/** 文件名只留安全字符。 */
const safeName = (name: string): string => name.replace(/[^\w.\-]+/g, '_')

/** blob URL 的回收延迟：立刻 revoke 会让部分浏览器（Firefox / Safari）取消刚触发的下载。 */
const REVOKE_DELAY_MS = 30_000

/** 触发一次浏览器下载。 */
export const downloadBytesInBrowser = (
  bytes: Uint8Array,
  fileName: string,
  mimeType: string,
  env: BrowserDownloadEnv = globalEnv(),
): BrowserDownloadResult => {
  if (!isBrowserHost(env) || env.document === undefined || env.createObjectURL === undefined) {
    return { ok: false, reason: '当前环境不是浏览器，无法触发下载' }
  }
  const name = safeName(fileName)
  try {
    // 拷一份：调用方的缓冲可能是共享视图，且 Blob 构造会引用它
    const own = new Uint8Array(bytes.byteLength)
    own.set(bytes)
    const url = env.createObjectURL(new Blob([own], { type: mimeType }))
    const anchor = env.document.createElement('a')
    anchor.href = url
    anchor.download = name
    if (anchor.style !== undefined) {
      anchor.style.display = 'none'
    }
    env.document.body.appendChild(anchor)
    anchor.click?.()
    anchor.remove?.()
    env.setTimeout?.(() => env.revokeObjectURL?.(url), REVOKE_DELAY_MS)
    return { ok: true, uri: name }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 读回浏览器里选中的文件字节（DocumentPicker 在 Web 上给的是 `blob:` / `data:` URI）。
 * 读不出来就抛（调用方统一翻成「导入失败」），不返回空字节冒充成功。
 */
export const readBrowserFileBytes = async (uri: string, env: BrowserDownloadEnv = globalEnv()): Promise<Uint8Array> => {
  if (env.fetch === undefined) {
    throw new Error('当前环境没有 fetch，无法读取所选文件')
  }
  const response = await env.fetch(uri)
  if (!response.ok) {
    throw new Error(`读取所选文件失败（HTTP ${String(response.status)}）`)
  }
  return new Uint8Array(await response.arrayBuffer())
}
