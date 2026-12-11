// 「假 fetch + 脚本化 SSE 回答」的替身（只给测试用，不含断言）。
//
// 为什么抽出来：`w10-03-store-checkpoint-e2e` 与 `w9-02-stream-checkpoint-wiring` 的编排器层用例，
// 各抄一份逐字相同的 `sseData` + `scriptedReply` + 假 fetch 骨架（23 行，check:test-duplication R1 抓到）。
// 两份的差别**只在剧本怎么排** —— 那是用例自己的事：什么时候推一块、什么时候等时钟、什么时候让流出错。
//
//   const scripted = createScriptedFetch()
//   globalThis.fetch = scripted.fetch          // 装在 import 之后、用例之前
//   scripted.script([{ data: chunk1 }, { wait: gate.promise }, { data: chunk2 }])
//
// 剧本步骤：
//   { data }  推一条 SSE 事件（`data: {...}\n\n`）
//   { wait }  等一个 promise（用例用它把「时钟走 1 秒」插在两次 chunk 之间）
//   { error } 让流报错（模拟连接中断）
//   { close } / 剧本用完 → 正常关闭

const encoder = new TextEncoder()

/** 一条 SSE 事件的线上字节（`data: {...}\n\n`） */
export const sseData = (payload) => encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)

/** 脚本化回答：按 `steps` 逐项推进的 `text/event-stream` 响应 */
export const scriptedReply = (steps) =>
  new Response(
    new ReadableStream({
      async pull(controller) {
        const step = steps.shift()
        if (!step) {
          controller.close()
          return
        }
        if (step.wait) {
          await step.wait
        }
        if (step.error) {
          controller.error(step.error)
          return
        }
        if (step.data) {
          controller.enqueue(sseData(step.data))
        }
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
  )

/**
 * 假 fetch 骨架 + 待发货脚本队列。
 *
 * 自动标题（很小的 `max_tokens`）一律回 `{}`，不参与断言；问答请求按 `script(steps)` 排的那一轮回放。
 * 剧本用完返回 500 —— 「本文件没排这一轮」当场可见，比一个空响应流更难误判。
 */
export const createScriptedFetch = () => {
  let pendingScript = []
  return {
    /** 排下一轮问答请求要回放的剧本（每次问答请求取一个） */
    script(steps) {
      pendingScript = [steps]
    },
    fetch: async (_url, init) => {
      let body = {}
      try {
        body = JSON.parse(init?.body ?? '{}')
      } catch {
        body = {}
      }
      if (typeof body.max_tokens === 'number' && body.max_tokens <= 64) {
        return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      const script = pendingScript.shift()
      if (!script) {
        return new Response('{}', { status: 500, headers: { 'Content-Type': 'application/json' } })
      }
      return scriptedReply(script)
    },
  }
}
