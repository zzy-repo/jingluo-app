/**
 * W8-12：桥接迁移的两类错误（拒绝执行 / 执行失败）。
 *
 * 为什么分成两种而不是一个 Error：
 *  · `BridgeRefusedError` = **还没动任何数据**就拒绝（版本不支持、旧库损坏、journal 读不懂）。
 *    调用方应当把旧数据原样留着，不要重试到死，也不要清库。
 *  · `BridgeFailedError` = 已经在 staging 写过东西，失败已记进 journal，可以重试（重放是幂等的）。
 * 上层要区分「重试」和「找人来修」，所以这个区别必须是类型上的，不能靠读 message。
 */
import type { BridgeFailureCode } from './types.js'

export class BridgeRefusedError extends Error {
  readonly code: BridgeFailureCode

  constructor(code: BridgeFailureCode, message: string) {
    super(message)
    this.name = 'BridgeRefusedError'
    this.code = code
  }
}

export class BridgeFailedError extends Error {
  readonly code: BridgeFailureCode
  readonly attemptId: string

  constructor(code: BridgeFailureCode, attemptId: string, message: string) {
    super(message)
    this.name = 'BridgeFailedError'
    this.code = code
    this.attemptId = attemptId
  }
}

/** 错误 → 一句人可读的话（日志与 journal 共用，不吞类型名）。 */
export const messageOf = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error)
