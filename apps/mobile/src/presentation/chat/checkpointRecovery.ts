export type InterruptedCheckpointView = {
  readonly messageId: string
  readonly sessionId: string

  readonly replyStatus: string

  readonly savedChars: number
  readonly savedAt: number
}

export type CheckpointRecoveryPort = {
  recoverInterruptedCheckpoints(): Promise<readonly InterruptedCheckpointView[]>
}

export type RecoveryState =

  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  /** 端口没接：不知道有没有未提交的回复 —— 因此什么都不能声称 */
  | { readonly kind: 'unwired'; readonly reason: string }
  /** 查过、盘上没有未提交的检查点 */
  | { readonly kind: 'clear'; readonly checkedAtMs: number }
  /** 查到了：这些回复已按中断态恢复，`unsavedChars` 是磁盘上确有的字数合计 */
  | {
      readonly kind: 'interrupted'
      readonly checkedAtMs: number
      readonly unsavedChars: number
      readonly items: readonly InterruptedCheckpointView[]
    }
  /** 读不出来（端口抛错 / 返回形状不对）：同样不许当成「没有未保存内容」 */
  | { readonly kind: 'failed'; readonly detail: string }

export const IDLE_RECOVERY: RecoveryState = Object.freeze({ kind: 'idle' })

export const unsavedCharsOf = (items: readonly InterruptedCheckpointView[]): number =>
  items.reduce((sum, item) => sum + (Number.isFinite(item.savedChars) && item.savedChars > 0 ? item.savedChars : 0), 0)

const isCheckpointList = (value: unknown): value is readonly InterruptedCheckpointView[] =>
  Array.isArray(value) &&
  value.every(
    (item) =>
      item !== null &&
      typeof item === 'object' &&
      typeof (item as { messageId?: unknown }).messageId === 'string' &&
      typeof (item as { savedChars?: unknown }).savedChars === 'number'
  )

export type CheckpointRecoveryTelemetry = (
  event: string,
  detail: Readonly<Record<string, unknown>>,
) => void

export const readInterruptedCheckpoints = async (
  port: CheckpointRecoveryPort | undefined,
  nowMs: number,
  onTelemetry?: CheckpointRecoveryTelemetry,
): Promise<RecoveryState> => {
  if (port === undefined) {
    return {
      kind: 'unwired',
      reason: '中断检查点端口（recoverInterruptedCheckpoints）没有注入：无法确认上次流式中断的正文是否落盘',
    }
  }
  let read: unknown
  try {
    read = await port.recoverInterruptedCheckpoints()
  } catch (error) {
    return { kind: 'failed', detail: error instanceof Error ? error.message : String(error) }
  }
  if (!isCheckpointList(read)) {
    return { kind: 'failed', detail: 'recoverInterruptedCheckpoints 返回的不是检查点数组（端口违约，不当成没有未保存内容）' }
  }
  if (read.length === 0) {
    return { kind: 'clear', checkedAtMs: nowMs }
  }
  const savedChars = unsavedCharsOf(read)
  const emptyCount = read.filter((item) => !Number.isFinite(item.savedChars) || item.savedChars <= 0).length
  const sessionCount = new Set(read.map((item) => item.sessionId)).size
  try {
    onTelemetry?.('chat.recovery.interrupted', {
      count: read.length,
      savedChars,
      emptyCount,
      hasEmptyCheckpoint: emptyCount > 0,
      sessionCount,
    })
  } catch {
    // Telemetry must never break recovery state calculation.
  }
  return { kind: 'interrupted', checkedAtMs: nowMs, unsavedChars: savedChars, items: read }
}

export const interruptedCharsOf = (state: RecoveryState, messageId: string): number | null => {
  if (state.kind !== 'interrupted') {
    return null
  }
  const found = state.items.find((item) => item.messageId === messageId)
  return found === undefined ? null : found.savedChars
}

export type RecoveryTone = 'danger' | 'warning' | 'info' | 'success'

export type RecoveryBanner = {
  readonly tone: RecoveryTone
  readonly title: string
  readonly detail: string

  readonly claimsSaved: boolean
}

export const recoveryBanner = (state: RecoveryState): RecoveryBanner => {
  switch (state.kind) {
    case 'interrupted':
      return {
        tone: 'warning',
        title: `上次流式中断：未保存 ${state.unsavedChars} 字只存在于检查点`,
        detail: `${state.items.length} 条回复已按中断态（stopped）恢复；字数只认盘上那条检查点，不补估、不当成完整回答。`,
        claimsSaved: false,
      }
    case 'clear':
      return {
        tone: 'info',
        title: '没有未提交的中断检查点',
        detail: '上次退出时没有正在落盘的回复；这只说明「没有残留」，不构成对历史内容的校验。',
        claimsSaved: false,
      }
    case 'unwired':
      return {
        tone: 'danger',
        title: '本机装配未完成',
        detail: `${state.reason}。因此本次会话不显示任何保存结论。`,
        claimsSaved: false,
      }
    case 'failed':
      return {
        tone: 'danger',
        title: '读不出中断检查点',
        detail: `原因：${state.detail}。读不出来 ≠ 没有未提交内容，因此本次会话不显示任何保存结论。`,
        claimsSaved: false,
      }
    case 'loading':
      return { tone: 'info', title: '正在检查上次中断的回复…', detail: '读取检查点，不改动任何数据。', claimsSaved: false }
    case 'idle':
    default:
      return { tone: 'info', title: '尚未检查中断检查点', detail: '启动检查还没跑，这条不是「没有未保存内容」的结论。', claimsSaved: false }
  }
}
