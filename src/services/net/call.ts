/**
 * NetworkPort 适配器共用的「一次调用」逻辑：预算计时器、abort 合成、错误归一、正文包装。
 * Web 适配器与 fake 适配器都走这里，所以两者对 timeout / aborted / http-status 的口径天然一致。
 */
import { BODY_PREVIEW_LIMIT, NetworkError } from './port.js'
import type {
  NetworkJsonResponse,
  NetworkRequest,
  NetworkStreamResponse,
} from './port.js'

export type CallGuard = {
  /** 交给底层（fetch / 脚本）的信号：调用方取消或预算到点时中止 */
  readonly signal: AbortSignal
  /** 撤掉预算计时器（响应头已到）；调用方取消的监听保留，继续管正文读取 */
  clearBudget(): void
  /** 撤掉计时器与监听 */
  release(): void
  /** 主动断开底层（正文被 cancel） */
  abort(): void
  /** 把底层抛出的任何东西归一成 NetworkError：先看超时，再看调用方取消，其余算 network */
  classify(error: unknown): NetworkError
}

export const beginCall = (request: NetworkRequest, caller?: AbortSignal): CallGuard => {
  if (caller?.aborted) {
    throw new NetworkError('aborted', 'request aborted before start', { original: caller.reason })
  }
  const controller = new AbortController()
  let timedOut = false
  const onCallerAbort = () => controller.abort(caller?.reason)
  caller?.addEventListener('abort', onCallerAbort, { once: true })
  const budget = request.timeoutMs !== undefined && request.timeoutMs > 0 ? request.timeoutMs : 0
  let timer: ReturnType<typeof setTimeout> | undefined = budget
    ? setTimeout(() => {
        timedOut = true
        controller.abort()
      }, budget)
    : undefined
  const clearBudget = () => {
    clearTimeout(timer)
    timer = undefined
  }
  return {
    signal: controller.signal,
    clearBudget,
    release: () => {
      clearBudget()
      caller?.removeEventListener('abort', onCallerAbort)
    },
    abort: () => controller.abort(),
    classify: (error) => {
      if (timedOut) {
        return new NetworkError('timeout', `no response within ${budget}ms`, { original: error })
      }
      if (caller?.aborted) {
        return new NetworkError('aborted', 'request aborted', { original: error })
      }
      if (error instanceof NetworkError) {
        return error
      }
      const message = error instanceof Error ? error.message : String(error)
      return new NetworkError('network', message, { original: error })
    },
  }
}

/**
 * 包装底层正文流：
 *  - 读取失败统一成 NetworkError（调用方取消 → aborted，预算到点 → timeout，其余 network）
 *  - 调用方取消 / 预算到点时主动让挂起的 read 失败（不依赖底层流自己响应 signal）
 *  - cancel 断开底层连接，之后读取视为结束
 */
export const wrapBody = (source: ReadableStream<Uint8Array>, guard: CallGuard): ReadableStream<Uint8Array> => {
  const reader = source.getReader()
  let settled = false
  let onAbort: (() => void) | undefined
  const finish = () => {
    settled = true
    if (onAbort) {
      guard.signal.removeEventListener('abort', onAbort)
    }
    guard.release()
  }
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        onAbort = () => {
          if (!settled) {
            finish()
            controller.error(guard.classify(guard.signal.reason))
            reader.cancel(guard.signal.reason).catch(() => {})
          }
        }
        guard.signal.addEventListener('abort', onAbort, { once: true })
      },
      async pull(controller) {
        try {
          const { done, value } = await reader.read()
          if (settled) {
            return
          }
          if (done) {
            finish()
            controller.close()
          } else {
            controller.enqueue(value)
          }
        } catch (error) {
          if (!settled) {
            finish()
            controller.error(guard.classify(error))
          }
        }
      },
      async cancel(reason) {
        if (!settled) {
          finish()
          guard.abort()
        }
        await reader.cancel(reason).catch(() => {})
      },
    },
    { highWaterMark: 0 }
  )
}

/** 读正文前 limit 字节后取消剩余；读取出错就用已读到的部分（错误页预览是尽力而为） */
const readPreview = async (body: ReadableStream<Uint8Array>, limit: number): Promise<string> => {
  const reader = body.getReader()
  const parts: Uint8Array[] = []
  let total = 0
  try {
    while (total < limit) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      if (value === undefined) {
        continue
      }
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBufferLike)
      parts.push(chunk)
      total += chunk.length
    }
  } catch {
    // 预览读不到不影响主错误
  }
  await reader.cancel().catch(() => {})
  const bytes = new Uint8Array(total)
  let at = 0
  for (const part of parts) {
    bytes.set(part, at)
    at += part.length
  }
  return new TextDecoder().decode(bytes.subarray(0, limit))
}

export type RawResponse = {
  status: number
  headers: Record<string, string>
  body: ReadableStream<Uint8Array> | null
}

const emptyBody = (): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close()
    },
  })

/** 小写化响应头键 */
export const headersToRecord = (headers: { forEach(cb: (value: string, key: string) => void): void }) => {
  const out: Record<string, string> = {}
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value
  })
  return out
}

/** 从小写化的响应头中读取服务端回显的请求 ID（优先 x-request-id，其次 x-client-request-id） */
export const readServerRequestId = (headers: Record<string, string>): string | undefined => {
  const raw = headers['x-request-id'] ?? headers['x-client-request-id']
  if (typeof raw !== 'string') {
    return undefined
  }
  const trimmed = raw.trim()
  return trimmed === '' ? undefined : trimmed
}

export type SettleMeta = {
  readonly clientRequestId?: string
}

/**
 * 拿到响应头之后的统一收口：非 2xx 抛 http-status（带正文预览），2xx 撤预算并返回包装后的流。
 *
 * `hadBody` 记的是**底层到底有没有正文**（`raw.body !== null`），而不是包装后的流：
 * 下面这一行会把 null 归一成空流（`raw.body ?? emptyBody()`），只看 `body` 就分不出
 * 「上游给了 200 却没有正文」与「正文是空的」（T4 链路 4 / G4）。这条信息只有适配器这一层
 * 还看得见，所以必须跟着响应一起往上传。
 */
export const settleStream = async (
  guard: CallGuard,
  raw: RawResponse,
  keepBudget = false,
  meta?: SettleMeta
): Promise<NetworkStreamResponse> => {
  const hadBody = raw.body !== null
  const body = wrapBody(raw.body ?? emptyBody(), guard)
  const serverRequestId = readServerRequestId(raw.headers)
  const clientRequestId = meta?.clientRequestId
  if (raw.status < 200 || raw.status > 299) {
    const bodyText = await readPreview(body, BODY_PREVIEW_LIMIT)
    throw new NetworkError('http-status', `HTTP ${raw.status}`, {
      status: raw.status,
      headers: raw.headers,
      bodyText,
      ...(clientRequestId === undefined ? {} : { clientRequestId }),
      ...(serverRequestId === undefined ? {} : { serverRequestId }),
    })
  }
  if (!keepBudget) {
    guard.clearBudget()
  }
  return {
    status: raw.status,
    headers: raw.headers,
    body,
    hadBody,
    ...(clientRequestId === undefined ? {} : { clientRequestId }),
    ...(serverRequestId === undefined ? {} : { serverRequestId }),
  }
}

/** 同 settleStream，但把 2xx 正文读完（预算覆盖到读完）并解析 JSON */
export const settleJson = async <T>(
  guard: CallGuard,
  raw: RawResponse,
  meta?: SettleMeta
): Promise<NetworkJsonResponse<T>> => {
  const { status, headers, body, clientRequestId, serverRequestId } = await settleStream(guard, raw, true, meta)
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    text += decoder.decode(value, { stream: true })
  }
  text += decoder.decode()
  // 个别宿主的 TextDecoder 不剥 UTF-8 BOM，带 BOM 的静态文件会让 JSON.parse 直接抛（标准实现会剥，两边都安全）
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1)
  }
  if (text.trim() === '') {
    return {
      status,
      headers,
      data: null,
      ...(clientRequestId === undefined ? {} : { clientRequestId }),
      ...(serverRequestId === undefined ? {} : { serverRequestId }),
    }
  }
  try {
    return {
      status,
      headers,
      data: JSON.parse(text) as T,
      ...(clientRequestId === undefined ? {} : { clientRequestId }),
      ...(serverRequestId === undefined ? {} : { serverRequestId }),
    }
  } catch (error) {
    throw new NetworkError('protocol', 'response body is not valid JSON', {
      status,
      headers,
      ...(clientRequestId === undefined ? {} : { clientRequestId }),
      ...(serverRequestId === undefined ? {} : { serverRequestId }),
      original: error,
    })
  }
}
