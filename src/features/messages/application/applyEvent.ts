import { applyEvent as applyEventImpl } from '../../../services/chat/pure/reply.js'
import type { MessageStreamEvent } from '../../../services/contracts/api.js'
import type { AssistantMessage } from '../../../services/contracts/chat.js'
import type { MessageClock } from '../ports/clock.js'

/**
 * 用例：把一条流式事件合并进回复（内容块累积 / 思考块收尾 / 结束原因与用量）。
 *
 * **实现复用** `services/chat/reply.ts` 的 `applyEvent`：块索引映射、被跳过的客户端工具块、
 * 续写追加的规则已经有一套并在线上跑着，重写就是造第二个真源。这里只做一件事 ——
 * 把它的 `now` 从调用方传进来（业务层不读时钟）。
 *
 * 已知遗留（W8-06 记录、不在本包修）：那份实现还没下沉到 `pure/`，所以本模块的
 * import 图会连带 `latestReminder → i18n` 的值依赖；下沉之后这里改成指向 `pure/` 即可，
 * 用例签名不变。
 */
export const applyEvent = (
  ports: { clock: MessageClock },
  input: {
    reply: AssistantMessage
    event: MessageStreamEvent
    /** 本次请求的临时块序号 → 回复里真实块下标的映射（跨事件复用同一个 Map） */
    blockIndexes: Map<number, number>
  }
): AssistantMessage => applyEventImpl(input.reply, input.event, ports.clock.now(), input.blockIndexes)
