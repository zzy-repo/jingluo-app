/**
 * 取消作用域（C3）：把契约里只读的 `CompactionCancellation` 扩成「带信号」的本地类型。
 *
 * 职责与边界：
 *   · **唯一**产出 `AdapterCancellation`（= `CompactionCancellation & { signal: AbortSignal }`）的地方。
 *     契约**故意不含** `signal`（理由写在 `@jingluo/contracts/context` 的 `CompactionCancellation`
 *     注释里：纯内核不该为了一个类型被迫引入 `lib.dom`），所以「凭什么能撤在途 HTTP」只在这里定义；
 *   · 作用域必须比单次请求活得久：双轨调度要能「一键取消全部在途」（账号切换 / 删会话 / 退到后台），
 *     那就需要一个比单次 `compact()` 更长寿的持有者 —— 就是它。任务从作用域取信号，上层只调一次 `cancel()`；
 *   · 不做的事：不发请求、不管去重、不认识账号与会话（那些在装配层与 `compactionDeps.ts`）。
 *
 * `reason` 为什么必须真的被读：`cancel('account-switch')` 传进来的原因若只写不读，降级文案与日志里
 * 就只剩「取消」两个字，排查时分不清「用户切号」与「会话被删」—— 那正是 TS6133 报出来的那个死变量。
 * 现在它是 `AdapterCancellation.reason`，被 `httpTransport` / `backendAdapter` 原样透进 message 与日志。
 */
import type { CompactionCancellation } from '@jingluo/contracts/context'

/** 适配器侧取消句柄：契约形状 + 可喂给 `fetchJson(request, { signal })` 的真实信号 + 撤掉时的原因 */
export interface AdapterCancellation extends CompactionCancellation {
  readonly signal: AbortSignal
  /** `cancel(reason)` 传入的原因；未取消时为 `undefined`（不写成可选属性，免得读取处再分「缺字段」与「空值」） */
  readonly reason: string | undefined
}

/**
 * 一次可复用的取消作用域。
 *
 * 为什么不是每次 `compact()` 自己 new 一个 `AbortController`：`AbortController` 一旦 abort 就报废，
 * 而调度器要在「撤掉上一批」之后继续服务新账号 —— 所以 `reset()` 换一枚新纪元，旧在途全部就地 abort。
 */
export interface CompactionCancellationScope {
  readonly cancellation: AdapterCancellation
  readonly cancelled: boolean
  /** 撤掉当前纪元：全部在途请求立刻 abort（账号切换 / 删会话 / 退到后台） */
  cancel(reason?: string): void
  /** 换一枚新纪元：下一次任务用新信号（`cancel()` 之后才能继续发） */
  reset(): AdapterCancellation
}

export const createCancellationScope = (): CompactionCancellationScope => {
  let controller = new AbortController()
  let reason: string | undefined

  const makeCancellation = (): AdapterCancellation => ({
    get cancelled() {
      return controller.signal.aborted
    },
    get signal() {
      return controller.signal
    },
    get reason() {
      return reason
    },
    onCancel: (listener) => {
      if (controller.signal.aborted) {
        listener()
        return () => undefined
      }
      controller.signal.addEventListener('abort', listener, { once: true })
      return () => controller.signal.removeEventListener('abort', listener)
    },
  })

  const cancellation = makeCancellation()

  return {
    cancellation,
    get cancelled() {
      return controller.signal.aborted
    },
    cancel: (why) => {
      reason = why
      controller.abort(why)
    },
    reset: () => {
      if (controller.signal.aborted) {
        controller = new AbortController()
        reason = undefined
      }
      return makeCancellation()
    },
  }
}
