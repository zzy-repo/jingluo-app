/**
 * 「导入分享会话」的**网络落点**（`*Adapter.ts` 是 `check:ui-layers` UI-PRES-LEAK 认的豁免形状：
 * presentation 不许裸 `fetch(`）。
 *
 * 基准 `deepseekShare.ts:readDeepSeekShare`：只有原生端走这条（`CapacitorHttp.get`，系统网络栈不受 CORS 限制）；
 * RN 的 `fetch` 同样没有 CORS，所以原生端直接 `fetch`。网页端入口整块不渲染（`isNativeRuntime()`），
 * 这里再兜一道：DOM 宿主调用直接抛错，不去发一个注定被 CORS 拦下的请求。
 *
 * 超时 / 不跟随重定向与基准一致（connect 10s + read 20s ≈ 30s；`disableRedirects`）。
 */
import { isNativeRuntime } from './hostCapabilityAdapter.js'
import { SHARE_API_PATH, type ShareFetchResponse } from './shareLinkImport.js'

const ORIGIN = 'https://chat.deepseek.com'
const TIMEOUT_MS = 30_000

export const fetchDeepSeekShare = async (shareId: string): Promise<ShareFetchResponse> => {
  if (!isNativeRuntime()) {
    throw new Error('share-import-native-only')
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const response = await fetch(`${ORIGIN}${SHARE_API_PATH}?share_id=${encodeURIComponent(shareId)}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: controller.signal,
    })
    const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
    console.info('[share-import] response', response.status,
      contentType.includes('json') ? 'json' : contentType.includes('html') ? 'html' : 'other')
    let body: unknown = null
    if (response.status === 200) {
      try {
        body = (await response.json()) as unknown
      } catch (error) {
        console.info('[share-import] body-read', error instanceof SyntaxError ? 'invalid-json' : 'failed')
        if (!(error instanceof SyntaxError)) {
          throw error
        }
      }
    }
    return { status: response.status, body }
  } catch (error) {
    console.info('[share-import] request', controller.signal.aborted ? 'timeout' : 'failed')
    throw error
  } finally {
    clearTimeout(timer)
  }
}
