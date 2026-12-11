// P3-c：可编程的 fake SSE 流 + 具名 fixture 语料（只给测试用，不含断言）。
//   - 切片：任意字节边界 / 全部两段切法 / 逐字节 / 确定性伪随机
//   - 流脚本：chunk、延时、出错、挂起（不再产出）、正常关闭；记录 cancel 与拉取次数
//   - fixture：每条自带 bytes 与「按规范应得的事件」，供 sse.ts 合同与 fake NetworkPort 回放共用
const encoder = new TextEncoder()

/** 字符串 → UTF-8 字节 */
export const utf8 = (text) => encoder.encode(text)

/** 拼接若干字节片 */
export const concatBytes = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

/** 在给定字节下标处切开（下标可乱序/重复/越界，自动规整） */
export const sliceAt = (bytes, cuts) => {
  const points = [...new Set([0, ...cuts, bytes.length])]
    .filter((n) => n >= 0 && n <= bytes.length)
    .sort((a, b) => a - b)
  const out = []
  for (let i = 1; i < points.length; i += 1) {
    out.push(bytes.slice(points[i - 1], points[i]))
  }
  return out
}

/** 每 size 字节一片（最后一片可短） */
export const sliceEvery = (bytes, size) => {
  const cuts = []
  for (let at = size; at < bytes.length; at += size) {
    cuts.push(at)
  }
  return sliceAt(bytes, cuts)
}

/** 确定性伪随机切片（LCG，同 seed 同结果，不依赖 Math.random） */
export const sliceSeeded = (bytes, seed, maxSize = 7) => {
  let state = seed >>> 0
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state
  }
  const cuts = []
  let at = 0
  while (at < bytes.length) {
    at += 1 + (next() % maxSize)
    cuts.push(at)
  }
  return sliceAt(bytes, cuts)
}

/** 生成「恰好一处切开」的全部切法：[0,n] 之间每个下标一种 */
export const everyTwoWaySplit = (bytes) =>
  Array.from({ length: bytes.length + 1 }, (_, at) => sliceAt(bytes, [at]))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 可编程的字节流。steps 逐项消费：
 *   Uint8Array | string      → 产出一片
 *   { delay: ms }            → 等待后继续
 *   { error: Error }         → 流出错（模拟连接中途断开）
 *   { hang: true }           → 不再产出，直到被 cancel（模拟空闲 / 慢上游）
 *   { close: true }          → 正常结束（steps 用完同理）
 * 返回 { stream, state }：state 记录拉取次数、是否被 cancel、cancel 原因。
 */
export const makeFakeStream = (steps) => {
  const state = { pulls: 0, delivered: 0, cancelled: false, cancelReason: undefined }
  let index = 0
  let wake
  const stream = new ReadableStream(
    {
      async pull(controller) {
        state.pulls += 1
        for (;;) {
          if (state.cancelled) {
            return
          }
          if (index >= steps.length) {
            controller.close()
            return
          }
          const step = steps[index]
          index += 1
          if (step instanceof Uint8Array || typeof step === 'string') {
            controller.enqueue(typeof step === 'string' ? utf8(step) : step)
            state.delivered += 1
            return
          }
          if ('delay' in step) {
            await sleep(step.delay)
          } else if ('error' in step) {
            controller.error(step.error)
            return
          } else if ('hang' in step) {
            await new Promise((resolve) => {
              wake = resolve
            })
            return
          } else {
            controller.close()
            return
          }
        }
      },
      cancel(reason) {
        state.cancelled = true
        state.cancelReason = reason
        wake?.()
      },
    },
    { highWaterMark: 0 }
  )
  return { stream, state }
}

/** 把异步生成器收成 { items, error }：出错时保留出错之前已产出的项 */
export const collect = async (iterable) => {
  const items = []
  try {
    for await (const item of iterable) {
      items.push(item)
    }
    return { items, error: undefined }
  } catch (error) {
    return { items, error }
  }
}

const ev = (data, event = 'message', lastEventId = '') => ({ event, data, lastEventId })

/** 一次性生成一个具名 fixture：bytes 是线上字节，expected 是按 WHATWG 规范应得的事件序列 */
const fx = (name, text, expected) => ({ name, bytes: typeof text === 'string' ? utf8(text) : text, expected })

/**
 * 具名语料。expected 是人工按规范写出的字面量，不是拿被测代码算的（避免循环论证）。
 * 任何切片方式（见 slice*）下，sse.ts 与 fake NetworkPort 回放出的事件都必须与它一致。
 */
export const FIXTURES = [
  fx('lf', 'data: a\n\ndata: b\n\n', [ev('a'), ev('b')]),
  fx('crlf', 'data: a\r\n\r\ndata: b\r\n\r\n', [ev('a'), ev('b')]),
  fx('cr-only', 'data: a\r\rdata: b\r\r', [ev('a'), ev('b')]),
  fx('mixed-eol', 'data: a\r\n\ndata: b\n\r\n', [ev('a'), ev('b')]),
  fx('multi-line-data', 'data: l1\ndata: l2\n\n', [ev('l1\nl2')]),
  fx('comments-keepalive', ': keep-alive\n\ndata: x\n\n: ping\n', [ev('x')]),
  fx('empty-events', '\n\n\ndata: x\n\n\n\n', [ev('x')]),
  fx('event-and-id', 'event: ping\nid: 7\ndata: p\n\ndata: q\n\n', [ev('p', 'ping', '7'), ev('q', 'message', '7')]),
  fx('no-space-after-colon', 'data:x\n\ndata:  y\n\n', [ev('x'), ev(' y')]),
  fx('empty-data', 'data\n\ndata:\n\n', [ev(''), ev('')]),
  fx('done-marker', 'data: {"a":1}\n\ndata: [DONE]\n\n', [ev('{"a":1}'), ev('[DONE]')]),
  fx('utf8-multibyte', 'data: 你好🙂é\n\n', [ev('你好🙂é')]),
  fx('bom-prefix', '\uFEFFdata: x\n\n', [ev('x')]),
  fx('trailing-incomplete', 'data: a\n\ndata: half', [ev('a')]),
  fx('cr-terminated-at-eof', 'data: a\n\r', [ev('a')]),
  fx('ignored-fields', 'retry: 100\nfoo: bar\ndata: x\n\n', [ev('x')]),
  fx('id-with-nul-ignored', 'id: a\u0000b\ndata: x\n\n', [ev('x')]),
  fx('long-single-line', `data: ${'x'.repeat(200000)}\n\n`, [ev('x'.repeat(200000))]),
]

/** 取具名 fixture（找不到直接抛，避免测试拼错名字变成空跑） */
export const fixture = (name) => {
  const found = FIXTURES.find((item) => item.name === name)
  if (!found) {
    throw new Error(`unknown SSE fixture: ${name}`)
  }
  return found
}
